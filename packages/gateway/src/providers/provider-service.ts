import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  AGENT_PROVIDER_CATALOG,
  MISE_TOOL_CATALOG,
  resolveEffectiveBrowserMode,
  type BackgroundTaskSummary,
  type BrowserEngineMode,
  type GatewayEnv,
  type ProvidersOverview,
  type WorkerEnvConfig,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import type { DesktopSupervisor } from "../desktop/desktop-supervisor.js";
import { extractRuntimeSecrets, sanitizeLogLine } from "../security/log-sanitizer.js";
import { chownPathToCoderIfRoot } from "../supervisor/service-protocol.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import {
  OperationTaskManager,
  createHttpError,
} from "../tasks/operation-task-manager.js";
import { fileExists, writeFileAtomic } from "../utils/atomic-fs.js";
import { runWorkerCommand, runWorkerCommandStreaming } from "../utils/cli-runner.js";

const MANAGED_BROWSER_MCP_KEYS = ["t3-desktop-browser", "playwright-headless"] as const;

export function extractMiseToolKey(miseSpec: string): string {
  return miseSpec
    .replace(/\[[^\]]*\]/g, "")
    .replace(/@[^@]+$/, "")
    .trim();
}

export function supportsNativeT3McpServers(version: string | null): boolean {
  if (version === null) return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  return major > 0 || minor > 1 || (minor === 1 && patch >= 14);
}

export function supportsAcpRegistry(version: string | null): boolean {
  if (version === null) return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  return major > 0 || minor > 1 || (minor === 1 && patch >= 16);
}

const RESERVED_NON_ACP_TOOL_DIRS = new Set([
  "codex",
  "antigravity-acp",
  "chrome-headless-shell",
  "cloudflared",
  ".staging",
]);
const SAFE_ACP_AGENT_ID_RE = /^[a-zA-Z0-9._-]+$/;
const ACP_TARGET_DIR_RE = /^(?:npm|python|(?:linux|darwin|windows)-[a-zA-Z0-9._-]+)$/;

export class ProviderToolchainService {
  private readonly desktopWakeTokenPath: string;
  private desktopWakeToken = "";
  private readonly taskManager: OperationTaskManager;
  private externalBusyCheck: (() => boolean) | null = null;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
    private readonly desktopSupervisor?: DesktopSupervisor,
    taskManager?: OperationTaskManager,
  ) {
    this.desktopWakeTokenPath = path.join(gatewayEnv.T3CODE_HOME, ".desktop-mcp-token");
    this.taskManager =
      taskManager ??
      new OperationTaskManager({
        getRuntimeSecrets: () => extractRuntimeSecrets(this.configStore.get()),
        mirrorSystemLog: (line) => this.supervisor.logs.push("system", line),
      });
  }

  public getTaskManager(): OperationTaskManager {
    return this.taskManager;
  }

  public setExternalBusyCheck(check: (() => boolean) | null): void {
    this.externalBusyCheck = check;
  }

  public async init(): Promise<void> {
    this.desktopWakeToken = crypto.randomBytes(24).toString("hex");
    await writeFileAtomic(this.desktopWakeTokenPath, `${this.desktopWakeToken}\n`, 0o644).catch(
      () => undefined,
    );
    const wEnv = this.configStore.get().workerEnv;
    await this.syncTelemetrySettings(
      wEnv.disableT3Telemetry,
      wEnv.disableAntigravityTelemetry,
    ).catch(() => undefined);
    await this.resyncBrowserMcpForActiveVersion().catch(() => undefined);
  }

  public verifyDesktopWakeToken(presented: string | undefined): boolean {
    if (!presented || !this.desktopWakeToken) return false;
    const a = Buffer.from(presented);
    const b = Buffer.from(this.desktopWakeToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  public startBackgroundPreinstallIfNeeded(): void {
    if (this.gatewayEnv.T3_PREINSTALL === "none") return;
    const stampPath = path.join(this.gatewayEnv.T3GW_PROVIDERS_DIR, ".preinstall-done");
    void (async () => {
      if (await fileExists(stampPath)) return;
      const targets =
        this.gatewayEnv.T3_PREINSTALL === "all"
          ? AGENT_PROVIDER_CATALOG
          : AGENT_PROVIDER_CATALOG.filter((a) => a.defaultPreinstall);

      let allSucceeded = true;
      for (const item of targets) {
        if (!item.npmPackage) continue;
        const already = await this.probeAgentVersion(item).catch(() => null);
        if (already) continue;

        let installed = false;
        // If a user manually starts a package install, back off and wait instead of skipping
        for (let waitAttempt = 0; waitAttempt < 120; waitAttempt += 1) {
          try {
            const { promise } = this.startPackageMutation({
              kind: "agent",
              id: item.id,
              action: "install",
              source: "preinstall",
            });
            await promise;
            installed = true;
            break;
          } catch (err) {
            const status =
              err && typeof err === "object" && "statusCode" in err
                ? (err as { statusCode?: unknown }).statusCode
                : undefined;
            if (status === 409) {
              await new Promise((r) => setTimeout(r, 3_000));
              continue;
            }
            installed = false;
            break;
          }
        }
        if (!installed) {
          allSucceeded = false;
        }
      }

      if (allSucceeded) {
        await writeFileAtomic(stampPath, `${new Date().toISOString()}\n`).catch(() => undefined);
      }
    })();
  }

  public async getOverview(): Promise<ProvidersOverview> {
    const cfg = this.configStore.get();
    const miseGlobalVersions = await this.probeMiseGlobalVersions().catch(() => new Map<string, string>());

    const agents = await Promise.all(
      AGENT_PROVIDER_CATALOG.map(async (item) => {
        const version = await this.probeAgentVersion(item);
        return {
          id: item.id,
          name: item.name,
          binary: item.binary,
          ...(item.npmPackage ? { npmPackage: item.npmPackage } : {}),
          ...(item.managedByT3 ? { managedByT3: item.managedByT3 } : {}),
          installed: version !== null,
          version,
          installHint: item.installHint,
        };
      }),
    );

    const toolchains = await Promise.all(
      MISE_TOOL_CATALOG.map(async (tool) => {
        const argCandidates: Array<readonly string[]> = [
          tool.versionArgs ?? ["--version"],
          ...(tool.fallbackVersionArgs ?? []),
        ];
        let version: string | null = null;
        for (const args of argCandidates) {
          version = await this.probeBinaryVersion(tool.binary, args);
          if (version) break;
        }
        if (!version) {
          const toolKey = extractMiseToolKey(tool.miseSpec);
          version = miseGlobalVersions.get(toolKey) ?? miseGlobalVersions.get(tool.id) ?? null;
        }
        return {
          id: tool.id,
          name: tool.name,
          category: tool.category,
          binary: tool.binary,
          installed: version !== null,
          version,
        };
      }),
    );

    const effectiveMode = resolveEffectiveBrowserMode(
      cfg.desktop.browserMode,
      this.gatewayEnv.T3GW_VARIANT === "full",
    );

    const activeTask = this.taskManager.getActiveTask("packages");
    const lastTask = this.taskManager.getLatestTask("packages");

    return {
      agents,
      toolchains,
      workerEnv: cfg.workerEnv,
      browserMode: effectiveMode,
      desktopBrowserMcpEnabled: effectiveMode === "desktop",
      headlessPlaywrightMcpEnabled: effectiveMode === "headless",
      busyTask: activeTask?.action ?? null,
      activeTask,
      lastTask,
    };
  }

  public startPackageMutation(input: {
    readonly kind: "agent" | "toolchain";
    readonly id: string;
    readonly action: "install" | "upgrade" | "uninstall";
    readonly source?: "manual" | "preinstall";
  }): { readonly task: BackgroundTaskSummary; readonly promise: Promise<ProvidersOverview> } {
    let displayName = input.id;
    let agentItem: (typeof AGENT_PROVIDER_CATALOG)[number] | undefined;
    let miseTool: (typeof MISE_TOOL_CATALOG)[number] | undefined;

    if (input.kind === "agent") {
      agentItem = AGENT_PROVIDER_CATALOG.find((a) => a.id === input.id);
      if (!agentItem?.npmPackage) {
        throw createHttpError(`Unsupported or non-npm agent package: ${input.id}`, 400);
      }
      displayName = agentItem.name;
    } else {
      miseTool = MISE_TOOL_CATALOG.find((t) => t.id === input.id);
      if (!miseTool) {
        throw createHttpError(`Unsupported mise toolchain: ${input.id}`, 400);
      }
      displayName = miseTool.name;
    }

    const label = `${input.action}:${input.kind}:${input.id}`;
    const actionPrefix =
      input.source === "preinstall"
        ? "Preinstall"
        : input.action === "install"
          ? "Install"
          : input.action === "upgrade"
            ? "Upgrade"
            : "Uninstall";

    return this.taskManager.startTask<ProvidersOverview>({
      domain: "packages",
      action: label,
      title: `${actionPrefix} ${displayName}`,
      target: {
        kind: input.kind,
        id: input.id,
        action: input.action,
        name: displayName,
      },
      initialPhase: input.action === "uninstall" ? "removing" : "installing",
      cancellable: false,
      guard: () => {
        if (this.externalBusyCheck?.()) {
          throw createHttpError(
            "A disk cleanup task is currently running. Please wait until it completes.",
            409,
            { code: "STORAGE_CLEANUP_IN_PROGRESS" },
          );
        }
      },
      run: async (ctx) => {
        const isolatedCwd = await this.resolveIsolatedWorkerCwd();
        const secrets = () => extractRuntimeSecrets(this.configStore.get());

        if (input.kind === "agent" && agentItem?.npmPackage) {
          const prefix = path.join(this.gatewayEnv.T3GW_PROVIDERS_DIR, "npm-global");
          await fs.mkdir(prefix, { recursive: true, mode: 0o755 });
          await chownPathToCoderIfRoot(prefix, this.gatewayEnv.CODER_USER, false).catch(
            () => undefined,
          );

          const npmArgs =
            input.action === "uninstall"
              ? ["uninstall", "-g", "--prefix", prefix, "--loglevel=info", agentItem.npmPackage]
              : [
                  "install",
                  "-g",
                  "--prefix",
                  prefix,
                  "--loglevel=info",
                  "--no-audit",
                  "--no-fund",
                  `${agentItem.npmPackage}@latest`,
                ];

          ctx.log("system", `$ npm ${npmArgs.join(" ")}`);
          const res = await runWorkerCommandStreaming({
            command: "npm",
            args: npmArgs,
            gatewayEnv: this.gatewayEnv,
            workerEnv: this.configStore.get().workerEnv,
            cwd: isolatedCwd,
            extraEnv: {
              NO_COLOR: "1",
              TERM: "dumb",
              NPM_CONFIG_PROGRESS: "false",
              CI: "1",
            },
            timeoutMs: 5 * 60_000,
            signal: ctx.signal,
            onLine: (stream, line) => ctx.log(stream, line),
          });
          if (res.code !== 0) {
            const rawDetail = (res.stderr || res.stdout).trim();
            const safeDetail = sanitizeLogLine(rawDetail, secrets(), 1500);
            throw new Error(
              `npm ${input.action} failed (exit ${res.code})${safeDetail ? `: ${safeDetail}` : ""}`,
            );
          }
        } else if (miseTool) {
          const toolKey = extractMiseToolKey(miseTool.miseSpec);
          const miseEnv: Record<string, string> = {
            MISE_YES: "1",
            NO_COLOR: "1",
            TERM: "dumb",
            MISE_LOG_LEVEL: "info",
            MISE_IGNORED_CONFIG_PATHS: this.gatewayEnv.T3_WORKSPACE,
          };

          const runMise = async (args: readonly string[], timeoutMs: number) => {
            ctx.log("system", `$ mise ${args.join(" ")}`);
            return runWorkerCommandStreaming({
              command: "mise",
              args,
              gatewayEnv: this.gatewayEnv,
              workerEnv: this.configStore.get().workerEnv,
              cwd: isolatedCwd,
              extraEnv: miseEnv,
              timeoutMs,
              signal: ctx.signal,
              onLine: (stream, line) => ctx.log(stream, line),
            });
          };

          if (input.action === "uninstall") {
            const res = await runMise(["--yes", "unuse", "--global", toolKey], 3 * 60_000);
            if (res.code !== 0) {
              const safeDetail = sanitizeLogLine((res.stderr || res.stdout).trim(), secrets(), 1500);
              throw new Error(
                `mise uninstall failed (exit ${res.code})${safeDetail ? `: ${safeDetail}` : ""}`,
              );
            }
          } else if (input.action === "upgrade") {
            let res = await runMise(["--yes", "upgrade", toolKey], 10 * 60_000);
            if (res.code !== 0) {
              ctx.log(
                "system",
                `[mise] upgrade exited with code ${res.code}; retrying with global use ${miseTool.miseSpec}...`,
              );
              res = await runMise(["--yes", "use", "--global", miseTool.miseSpec], 10 * 60_000);
            }
            if (res.code !== 0) {
              const safeDetail = sanitizeLogLine((res.stderr || res.stdout).trim(), secrets(), 1500);
              throw new Error(
                `mise upgrade failed (exit ${res.code})${safeDetail ? `: ${safeDetail}` : ""}`,
              );
            }
          } else {
            const res = await runMise(["--yes", "use", "--global", miseTool.miseSpec], 10 * 60_000);
            if (res.code !== 0) {
              const safeDetail = sanitizeLogLine((res.stderr || res.stdout).trim(), secrets(), 1500);
              throw new Error(
                `mise install failed (exit ${res.code})${safeDetail ? `: ${safeDetail}` : ""}`,
              );
            }
          }

          ctx.setProgress({ phase: "reshimming" });
          await runMise(["reshim"], 30_000).catch(() => undefined);
        }

        const desktopCfg = this.configStore.get().desktop;
        const supState = this.supervisor.getState();
        if (
          desktopCfg.browserMode !== "native" &&
          supState !== "maintenance" &&
          supState !== "updating"
        ) {
          ctx.setProgress({ phase: "syncing" });
          await this.resyncBrowserMcpForActiveVersion().catch(() => undefined);
        }

        ctx.setProgress({ phase: "verifying" });
        ctx.log("system", `[providers] Verifying ${displayName} status...`);
        return await this.getOverview();
      },
    });
  }

  public async mutatePackage(input: {
    readonly kind: "agent" | "toolchain";
    readonly id: string;
    readonly action: "install" | "upgrade" | "uninstall";
  }): Promise<ProvidersOverview> {
    const { promise } = this.startPackageMutation({ ...input, source: "manual" });
    await promise;
    // Re-read after taskManager clears activeByDomain so busyTask is guaranteed null
    return this.getOverview();
  }

  public async updateWorkerEnv(
    patch: Partial<WorkerEnvConfig>,
    restartServer: boolean,
  ): Promise<ProvidersOverview> {
    const prevEnv = this.configStore.get().workerEnv;
    const workerEnv: WorkerEnvConfig = {
      ...prevEnv,
      ...patch,
      ...(patch.customVars !== undefined ? { customVars: patch.customVars } : {}),
    };
    const telemetryChanged =
      prevEnv.disableT3Telemetry !== workerEnv.disableT3Telemetry ||
      prevEnv.disableAntigravityTelemetry !== workerEnv.disableAntigravityTelemetry;

    await this.configStore.update({ workerEnv });
    await this.syncTelemetrySettings(
      workerEnv.disableT3Telemetry,
      workerEnv.disableAntigravityTelemetry,
    ).catch(() => undefined);

    if (
      restartServer &&
      this.supervisor.getState() === "healthy" &&
      !this.supervisor.isRemoteUpdateInFlight()
    ) {
      await this.supervisor.restart();
    }
    if (
      telemetryChanged &&
      this.desktopSupervisor?.supported &&
      this.desktopSupervisor.getState() === "running"
    ) {
      await this.desktopSupervisor.restart().catch(() => undefined);
    }
    return this.getOverview();
  }

  /**
   * Synchronizes both T3 Code's Linux managed policy (`/etc/t3code/policy.json`, covering Server,
   * VNC Desktop, and connected WebUI browsers) and Antigravity CLI/ACP feedback survey settings.
   */
  public async syncTelemetrySettings(
    disableT3Telemetry: boolean,
    disableAntigravityTelemetry: boolean,
  ): Promise<void> {
    if (process.platform === "linux") {
      const policyDir = "/etc/t3code";
      const policyFile = "/etc/t3code/policy.json";
      try {
        if (disableT3Telemetry) {
          await fs.mkdir(policyDir, { recursive: true, mode: 0o755 });
          const policyDoc = {
            schemaVersion: 1,
            organization: "T3 Docker Gateway",
            limits: {
              telemetry: false,
            },
          };
          await writeFileAtomic(policyFile, `${JSON.stringify(policyDoc, null, 2)}\n`, 0o644);
        } else if (await fileExists(policyFile)) {
          const existingRaw = await fs.readFile(policyFile, "utf8").catch(() => "");
          if (existingRaw.includes('"T3 Docker Gateway"')) {
            await fs.rm(policyFile, { force: true });
          }
        }
      } catch {
        // Non-root test environments can safely ignore /etc/t3code write errors
      }
    }

    const script = [
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const disable = process.argv[1] === '1';",
      "const coderHome = process.argv[2];",
      "const t3Home = process.argv[3];",
      "const targets = [path.join(coderHome, '.gemini', 'antigravity-cli', 'settings.json')];",
      "const agyProfilesRoot = path.join(t3Home, 'userdata', 'providers', 'antigravity');",
      "try {",
      "  for (const entry of fs.readdirSync(agyProfilesRoot, { withFileTypes: true })) {",
      "    if (entry.isDirectory()) {",
      "      targets.push(path.join(agyProfilesRoot, entry.name, 'antigravity-cli', 'settings.json'));",
      "    }",
      "  }",
      "} catch {}",
      "for (const file of targets) {",
      "  try {",
      "    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });",
      "    let doc = {};",
      "    try { doc = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}",
      "    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) doc = {};",
      "    doc.showFeedbackSurvey = !disable;",
      "    const tmp = file + '.tmp';",
      "    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\\n', { mode: 0o600 });",
      "    fs.renameSync(tmp, file);",
      "  } catch {}",
      "}",
    ].join("\n");

    await runWorkerCommand({
      command: "node",
      args: [
        "-e",
        script,
        disableAntigravityTelemetry ? "1" : "0",
        this.gatewayEnv.CODER_HOME,
        this.gatewayEnv.T3CODE_HOME,
      ],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      timeoutMs: 5_000,
    }).catch(() => undefined);
  }

  /**
   * Re-synchronizes browser MCP registrations for the currently active T3 Code runtime version
   * (or an explicit `versionOverride`, e.g. during a version switch/rollback before `t3 serve` restarts).
   */
  public async resyncBrowserMcpForActiveVersion(versionOverride?: string | null): Promise<void> {
    const desktop = this.configStore.get().desktop;
    const effectiveMode = resolveEffectiveBrowserMode(
      desktop.browserMode,
      this.gatewayEnv.T3GW_VARIANT === "full",
    );
    await this.applyBrowserMcpConfig(
      effectiveMode === "desktop",
      effectiveMode === "headless",
      desktop.cdpPort,
      versionOverride,
    );
  }

  /**
   * Switches the active AI browser engine mode (`"native"` | `"desktop"` | `"headless"`),
   * persists it to `gateway-config.json`, and updates `userdata/settings.json` (or legacy `.claude.json`).
   */
  public async setBrowserMode(requestedMode: BrowserEngineMode): Promise<ProvidersOverview> {
    const effectiveMode = resolveEffectiveBrowserMode(
      requestedMode,
      this.gatewayEnv.T3GW_VARIANT === "full",
    );
    const cfg = await this.configStore.update({
      desktop: {
        ...this.configStore.get().desktop,
        browserMode: effectiveMode,
        enableDesktopBrowserMcp: effectiveMode === "desktop",
        enableHeadlessPlaywrightMcp: effectiveMode === "headless",
      },
    });

    await this.applyBrowserMcpConfig(
      effectiveMode === "desktop",
      effectiveMode === "headless",
      cfg.desktop.cdpPort,
    );

    return this.getOverview();
  }

  /**
   * Backwards-compatible boolean wrapper that maps legacy flags onto the 3-way `BrowserEngineMode`.
   */
  public async syncBrowserMcpRegistrations(
    enableDesktopBrowserMcp: boolean,
    enableHeadlessPlaywrightMcp: boolean,
  ): Promise<ProvidersOverview> {
    const derivedMode: BrowserEngineMode = enableDesktopBrowserMcp
      ? "desktop"
      : enableHeadlessPlaywrightMcp
        ? "headless"
        : "native";
    return this.setBrowserMode(derivedMode);
  }

  private async resolveActiveT3Version(versionOverride?: string | null): Promise<string | null> {
    if (versionOverride !== undefined) {
      return versionOverride;
    }
    const semverRe = /^v?\d+\.\d+\.\d+/;
    if (!this.gatewayEnv.T3_BIN_PATH) {
      try {
        const sentinelPath = path.join(
          this.gatewayEnv.T3CODE_HOME,
          "runtime",
          "current",
          ".install-complete",
        );
        const raw = (await fs.readFile(sentinelPath, "utf8")).trim();
        if (raw && semverRe.test(raw)) return raw;
      } catch {
        // Sentinel may not exist in dev/test environments
      }
      try {
        const linkTarget = await fs.readlink(
          path.join(this.gatewayEnv.T3CODE_HOME, "runtime", "current"),
        );
        const base = path.basename(linkTarget);
        if (base && semverRe.test(base)) return base;
      } catch {
        // Symlink may not exist in dev/test environments
      }
    }
    const cachedVersion = this.supervisor.getActiveVersion?.() ?? null;
    if (cachedVersion) {
      return cachedVersion;
    }
    const status = await this.supervisor.getStatus().catch(() => null);
    if (status?.activeVersion) {
      return status.activeVersion;
    }
    return (await this.supervisor.detectInstalledVersion().catch(() => null)) ?? null;
  }

  private async readJsonObject(
    filePath: string,
  ): Promise<{ exists: boolean; parseError?: boolean; doc: Record<string, unknown> }> {
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { exists: true, doc: parsed as Record<string, unknown> };
      }
      return { exists: true, parseError: true, doc: {} };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        return { exists: false, doc: {} };
      }
      return { exists: true, parseError: true, doc: {} };
    }
  }

  private async writeWorkerJsonFile(
    filePath: string,
    doc: Record<string, unknown>,
  ): Promise<void> {
    const payload = `${JSON.stringify(doc, null, 2)}\n`;
    if (
      process.platform === "linux" &&
      this.gatewayEnv.CODER_USER &&
      typeof process.getuid === "function" &&
      process.getuid() === 0
    ) {
      const res = await runWorkerCommand({
        command: process.execPath,
        args: [
          "-e",
          "const fs=require('node:fs'),path=require('node:path'),p=process.argv[1],dir=path.dirname(p),tmp=p+'.tmp.'+process.pid;fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(tmp,process.argv[2],{mode:0o600});fs.chmodSync(tmp,0o600);fs.renameSync(tmp,p);",
          filePath,
          payload,
        ],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        cwd: "/tmp",
        timeoutMs: 5_000,
      });
      if (res.code !== 0) {
        throw new Error(res.stderr.trim() || `Failed to write ${filePath} (exit ${res.code})`);
      }
      return;
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFileAtomic(filePath, payload, 0o600);
  }

  private async removeManagedMcpKeys(
    filePath: string,
    options?: { readonly removeFileIfEmpty?: boolean },
  ): Promise<void> {
    const state = await this.readJsonObject(filePath);
    if (
      !state.exists ||
      state.parseError ||
      !state.doc.mcpServers ||
      typeof state.doc.mcpServers !== "object" ||
      Array.isArray(state.doc.mcpServers)
    ) {
      return;
    }
    const mcpServers = { ...(state.doc.mcpServers as Record<string, unknown>) };
    let changed = false;
    for (const key of MANAGED_BROWSER_MCP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(mcpServers, key)) {
        delete mcpServers[key];
        changed = true;
      }
    }
    if (!changed) return;

    if (
      options?.removeFileIfEmpty &&
      Object.keys(mcpServers).length === 0 &&
      Object.keys(state.doc).every((k) => k === "mcpServers")
    ) {
      await fs.rm(filePath, { force: true }).catch(() => undefined);
      return;
    }

    state.doc.mcpServers = mcpServers;
    await this.writeWorkerJsonFile(filePath, state.doc).catch(() => undefined);
  }

  private async applyBrowserMcpConfig(
    enableDesktopBrowserMcp: boolean,
    enableHeadlessPlaywrightMcp: boolean,
    cdpPort: number,
    versionOverride?: string | null,
  ): Promise<void> {
    const activeVersion = await this.resolveActiveT3Version(versionOverride);
    const useNativeT3Mcp = supportsNativeT3McpServers(activeVersion);
    const wantDesktopMcp = enableDesktopBrowserMcp && this.gatewayEnv.T3GW_VARIANT === "full";
    const wantHeadlessMcp = enableHeadlessPlaywrightMcp;

    const settingsJsonPath = path.join(this.gatewayEnv.T3CODE_HOME, "userdata", "settings.json");
    const claudeJsonPath = path.join(this.gatewayEnv.CODER_HOME, ".claude.json");
    const geminiMcpConfigPath = path.join(
      this.gatewayEnv.CODER_HOME,
      ".gemini",
      "config",
      "mcp_config.json",
    );

    if (useNativeT3Mcp) {
      const settingsState = await this.readJsonObject(settingsJsonPath);
      if (settingsState.exists && settingsState.parseError) {
        return;
      }
      const mcpServers =
        settingsState.doc.mcpServers &&
        typeof settingsState.doc.mcpServers === "object" &&
        !Array.isArray(settingsState.doc.mcpServers)
          ? { ...(settingsState.doc.mcpServers as Record<string, unknown>) }
          : {};
      const hadManagedKey = MANAGED_BROWSER_MCP_KEYS.some((k) =>
        Object.prototype.hasOwnProperty.call(mcpServers, k),
      );

      if (wantDesktopMcp) {
        mcpServers["t3-desktop-browser"] = {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["/opt/t3-gateway/packages/desktop-browser-mcp/dist/index.js"],
            env: [
              {
                name: "T3GW_WAKE_URL",
                value: `http://127.0.0.1:${this.gatewayEnv.PROXY_PORT}/_t3gw/internal/desktop-wake`,
                sensitive: false,
              },
              {
                name: "T3GW_WAKE_TOKEN_FILE",
                value: this.desktopWakeTokenPath,
                sensitive: false,
              },
              {
                name: "T3GW_CDP_PORT",
                value: String(cdpPort),
                sensitive: false,
              },
            ],
          },
        };
      } else {
        delete mcpServers["t3-desktop-browser"];
      }

      if (wantHeadlessMcp) {
        mcpServers["playwright-headless"] = {
          enabled: true,
          transport: {
            type: "stdio",
            command: "npx",
            args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--no-sandbox"],
            env: [],
          },
        };
      } else {
        delete mcpServers["playwright-headless"];
      }

      if (wantDesktopMcp || wantHeadlessMcp || hadManagedKey) {
        settingsState.doc.mcpServers = mcpServers;
        await this.writeWorkerJsonFile(settingsJsonPath, settingsState.doc).catch(() => undefined);
      }

      await this.removeManagedMcpKeys(claudeJsonPath);
      // T3 Code >= 0.1.14 injects userdata/settings.json mcpServers into Antigravity directly;
      // clean up any stale managed keys from ~/.gemini/config/mcp_config.json only if present
      // and delete the file if empty (a non-empty mcp_config.json disables Antigravity's
      // built-in title/commit-message generation).
      await this.removeManagedMcpKeys(geminiMcpConfigPath, { removeFileIfEmpty: true });
      return;
    }

    const claudeState = await this.readJsonObject(claudeJsonPath);
    if (claudeState.exists && claudeState.parseError) {
      return;
    }
    const mcpServers =
      claudeState.doc.mcpServers &&
      typeof claudeState.doc.mcpServers === "object" &&
      !Array.isArray(claudeState.doc.mcpServers)
        ? { ...(claudeState.doc.mcpServers as Record<string, unknown>) }
        : {};
    const hadManagedKey = MANAGED_BROWSER_MCP_KEYS.some((k) =>
      Object.prototype.hasOwnProperty.call(mcpServers, k),
    );

    if (wantDesktopMcp) {
      mcpServers["t3-desktop-browser"] = {
        command: "node",
        args: ["/opt/t3-gateway/packages/desktop-browser-mcp/dist/index.js"],
        env: {
          T3GW_WAKE_URL: `http://127.0.0.1:${this.gatewayEnv.PROXY_PORT}/_t3gw/internal/desktop-wake`,
          T3GW_WAKE_TOKEN_FILE: this.desktopWakeTokenPath,
          T3GW_CDP_PORT: String(cdpPort),
        },
      };
    } else {
      delete mcpServers["t3-desktop-browser"];
    }

    if (wantHeadlessMcp) {
      mcpServers["playwright-headless"] = {
        command: "npx",
        args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--no-sandbox"],
      };
    } else {
      delete mcpServers["playwright-headless"];
    }

    if (wantDesktopMcp || wantHeadlessMcp || hadManagedKey) {
      claudeState.doc.mcpServers = mcpServers;
      await this.writeWorkerJsonFile(claudeJsonPath, claudeState.doc).catch(() => undefined);
    }

    await this.removeManagedMcpKeys(settingsJsonPath);
    await this.removeManagedMcpKeys(geminiMcpConfigPath, { removeFileIfEmpty: true });
  }

  private async probeAgentVersion(
    item: (typeof AGENT_PROVIDER_CATALOG)[number],
  ): Promise<string | null> {
    if (item.id === "acpRegistry") {
      return this.probeAcpRegistryStatus();
    }

    if (item.id === "antigravity") {
      const managedVer = await this.probeManagedAntigravityVersion();
      if (managedVer) {
        return managedVer;
      }
    }

    const candidates = [item.binary, ...(item.alternateBinaries ?? [])];
    for (const bin of candidates) {
      const ver = await this.probeBinaryVersion(bin);
      if (ver) {
        return ver;
      }
    }

    if (item.id === "codex") {
      const managedCodexVer = await this.probeManagedCodexVersion();
      if (managedCodexVer) {
        return managedCodexVer;
      }
    }

    if (item.id === "cursor") {
      const activeT3Version = await this.resolveActiveT3Version();
      if (supportsNativeT3McpServers(activeT3Version)) {
        return "built-in SDK";
      }
    }

    return null;
  }

  /**
   * Detects T3 Code >= 0.1.16's built-in `AcpRegistryDriver` (`@t3tools/provider-acp-registry`)
   * and counts installed ACP Registry agents across `npx`/`uvx` package receipts
   * (`$T3CODE_HOME/caches/acp-registry/package-installs/*.json`) and binary distributions
   * (`$T3CODE_HOME/tools/<agentId>/<version>/<platformTarget>/`).
   */
  public async probeAcpRegistryStatus(versionOverride?: string | null): Promise<string | null> {
    const activeT3Version = await this.resolveActiveT3Version(versionOverride);
    if (!supportsAcpRegistry(activeT3Version)) {
      return null;
    }

    const installedAgents = new Set<string>();
    const toolsRoots = [
      path.join(this.gatewayEnv.T3CODE_HOME, "tools"),
      path.join(this.gatewayEnv.T3CODE_HOME, "userdata", "tools"),
    ];
    const resolvedToolsRoots: string[] = [];
    for (const tr of toolsRoots) {
      try {
        const lst = await fs.lstat(tr);
        if (!lst.isSymbolicLink() && lst.isDirectory()) {
          resolvedToolsRoots.push(await fs.realpath(tr));
        }
      } catch {
        // Tools root may not exist yet
      }
    }

    const receiptDirs = [
      path.join(this.gatewayEnv.T3CODE_HOME, "caches", "acp-registry", "package-installs"),
      path.join(
        this.gatewayEnv.T3CODE_HOME,
        "userdata",
        "caches",
        "acp-registry",
        "package-installs",
      ),
    ];

    for (const receiptDir of receiptDirs) {
      let dirEntries: import("node:fs").Dirent[];
      try {
        const dirLst = await fs.lstat(receiptDir);
        if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) continue;
        dirEntries = await fs.readdir(receiptDir, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of dirEntries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".json")) continue;
        const receiptPath = path.join(receiptDir, entry.name);
        try {
          const lst = await fs.lstat(receiptPath);
          if (lst.isSymbolicLink() || !lst.isFile() || lst.size > 16_384) continue;
          const doc = JSON.parse(await fs.readFile(receiptPath, "utf8")) as {
            agentId?: unknown;
            executablePath?: unknown;
          };
          const agentId = typeof doc.agentId === "string" ? doc.agentId.trim() : "";
          if (
            !agentId ||
            agentId === "." ||
            agentId === ".." ||
            !SAFE_ACP_AGENT_ID_RE.test(agentId) ||
            RESERVED_NON_ACP_TOOL_DIRS.has(agentId)
          ) {
            continue;
          }

          let verifiedOnDisk = false;
          if (typeof doc.executablePath === "string" && doc.executablePath.trim()) {
            try {
              const exeReal = await fs.realpath(doc.executablePath.trim());
              const exeStat = await fs.stat(exeReal);
              if (
                exeStat.isFile() &&
                resolvedToolsRoots.some((root) =>
                  exeReal.startsWith(`${path.join(root, agentId)}${path.sep}`),
                )
              ) {
                verifiedOnDisk = true;
              }
            } catch {
              verifiedOnDisk = false;
            }
          }
          if (verifiedOnDisk) {
            installedAgents.add(agentId);
          }
        } catch {
          // Ignore malformed receipt
        }
      }
    }

    for (const toolsRoot of toolsRoots) {
      let agentEntries: import("node:fs").Dirent[];
      try {
        const rootLst = await fs.lstat(toolsRoot);
        if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) continue;
        agentEntries = await fs.readdir(toolsRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const agentEntry of agentEntries) {
        const agentId = agentEntry.name;
        if (
          agentEntry.isSymbolicLink() ||
          !agentEntry.isDirectory() ||
          agentId === "." ||
          agentId === ".." ||
          !SAFE_ACP_AGENT_ID_RE.test(agentId) ||
          RESERVED_NON_ACP_TOOL_DIRS.has(agentId) ||
          installedAgents.has(agentId)
        ) {
          continue;
        }

        const agentDir = path.join(toolsRoot, agentId);
        const versionEntries = await fs
          .readdir(agentDir, { withFileTypes: true })
          .catch(() => [] as import("node:fs").Dirent[]);
        let foundInstalledTarget = false;
        for (const verEntry of versionEntries) {
          if (
            verEntry.isSymbolicLink() ||
            !verEntry.isDirectory() ||
            verEntry.name === ".staging"
          ) {
            continue;
          }
          const verDir = path.join(agentDir, verEntry.name);
          const targetEntries = await fs
            .readdir(verDir, { withFileTypes: true })
            .catch(() => [] as import("node:fs").Dirent[]);
          for (const targetEntry of targetEntries) {
            if (
              targetEntry.isSymbolicLink() ||
              !targetEntry.isDirectory() ||
              !ACP_TARGET_DIR_RE.test(targetEntry.name)
            ) {
              continue;
            }
            const children = await fs
              .readdir(path.join(verDir, targetEntry.name))
              .catch(() => [] as string[]);
            if (children.length > 0) {
              foundInstalledTarget = true;
              break;
            }
          }
          if (foundInstalledTarget) break;
        }
        if (foundInstalledTarget) {
          installedAgents.add(agentId);
        }
      }
    }

    if (installedAgents.size > 0) {
      const noun = installedAgents.size === 1 ? "agent" : "agents";
      return `built-in (${installedAgents.size} ${noun})`;
    }
    return "built-in (npm + uv)";
  }

  private async isExecutableFile(targetPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(targetPath);
      if (!stat.isFile()) return false;
      if (process.platform !== "win32") {
        await fs.access(targetPath, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async findManagedAntigravityBinary(releaseDir: string): Promise<string | null> {
    for (const exe of ["antigravity", "agy", "agy.exe"]) {
      const candidate = path.join(releaseDir, exe);
      if (await this.isExecutableFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  private async isContainedExecutableFile(
    targetPath: string,
    containedRootRealPath: string,
  ): Promise<boolean> {
    try {
      const lst = await fs.lstat(targetPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return false;
      const realTarget = await fs.realpath(targetPath);
      if (!realTarget.startsWith(`${containedRootRealPath}${path.sep}`)) {
        return false;
      }
      if (process.platform !== "win32") {
        await fs.access(realTarget, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async findManagedCodexBinary(
    versionDir: string,
    expectedVersion: string,
    rootRealPath: string,
  ): Promise<string | null> {
    try {
      const dirLst = await fs.lstat(versionDir);
      if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return null;
      const dirReal = await fs.realpath(versionDir);
      if (!dirReal.startsWith(`${rootRealPath}${path.sep}`)) return null;

      const completePath = path.join(versionDir, ".install-complete.json");
      const completeLst = await fs.lstat(completePath);
      if (completeLst.isSymbolicLink() || !completeLst.isFile() || completeLst.size > 8192) {
        return null;
      }
      const completeRaw = await fs.readFile(completePath, "utf8");
      const completeDoc = JSON.parse(completeRaw) as { version?: unknown };
      if (typeof completeDoc.version !== "string" || completeDoc.version !== expectedVersion) {
        return null;
      }
    } catch {
      // Upstream CodexInstallation writes `.install-complete.json` only after extraction & verification succeed
      return null;
    }

    try {
      const pkgPath = path.join(versionDir, "codex-package.json");
      const pkgLst = await fs.lstat(pkgPath);
      if (!pkgLst.isSymbolicLink() && pkgLst.isFile() && pkgLst.size <= 8192) {
        const pkgRaw = await fs.readFile(pkgPath, "utf8");
        const pkgDoc = JSON.parse(pkgRaw) as { version?: unknown; entrypoint?: unknown };
        if (typeof pkgDoc.version === "string" && pkgDoc.version !== expectedVersion) {
          return null;
        }
        if (typeof pkgDoc.entrypoint === "string" && pkgDoc.entrypoint.trim()) {
          const relEntry = pkgDoc.entrypoint.trim();
          if (
            !path.isAbsolute(relEntry) &&
            !relEntry.split(/[\\/]/).some((seg) => seg === ".." || seg === "." || seg === "")
          ) {
            const entryCandidate = path.join(versionDir, relEntry);
            if (await this.isContainedExecutableFile(entryCandidate, rootRealPath)) {
              return entryCandidate;
            }
          }
        }
      }
    } catch {
      // Fallback to standard binary paths inside `<version>/`
    }

    for (const rel of ["bin/codex", "bin/codex.exe", "codex", "codex.exe"]) {
      const candidate = path.join(versionDir, rel);
      if (await this.isContainedExecutableFile(candidate, rootRealPath)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Detects T3 Code's native managed OpenAI Codex runtime installed under
   * `$T3CODE_HOME/tools/codex/` or `$T3CODE_HOME/userdata/tools/codex/` (`CodexInstallation.ts`).
   */
  public async probeManagedCodexVersion(): Promise<string | null> {
    const safeVersionRe = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
    const candidateRoots = [
      path.join(this.gatewayEnv.T3CODE_HOME, "tools", "codex"),
      path.join(this.gatewayEnv.T3CODE_HOME, "userdata", "tools", "codex"),
    ];

    for (const codexRoot of candidateRoots) {
      let rootRealPath: string;
      try {
        const rootLst = await fs.lstat(codexRoot);
        if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) continue;
        rootRealPath = await fs.realpath(codexRoot);
      } catch {
        continue;
      }

      const activeFile = path.join(codexRoot, "active.json");
      try {
        const activeLst = await fs.lstat(activeFile);
        if (!activeLst.isSymbolicLink() && activeLst.isFile() && activeLst.size <= 8192) {
          const raw = JSON.parse(await fs.readFile(activeFile, "utf8")) as { version?: unknown };
          const ver = typeof raw.version === "string" ? raw.version.trim() : "";
          if (safeVersionRe.test(ver) && !ver.includes("..")) {
            const versionDir = path.join(codexRoot, ver);
            if (await this.findManagedCodexBinary(versionDir, ver, rootRealPath)) {
              return `${ver} (managed)`;
            }
          }
        }
      } catch {
        // Fallback to scanning completed version directories
      }

      try {
        const entries = (await fs.readdir(codexRoot, { withFileTypes: true }))
          .filter(
            (e) =>
              e.isDirectory() &&
              !e.isSymbolicLink() &&
              safeVersionRe.test(e.name) &&
              !e.name.includes(".."),
          )
          .sort((a, b) =>
            b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" }),
          );
        for (const entry of entries) {
          const versionDir = path.join(codexRoot, entry.name);
          if (await this.findManagedCodexBinary(versionDir, entry.name, rootRealPath)) {
            return `${entry.name} (managed)`;
          }
        }
      } catch {
        // Ignore scan error
      }
    }

    return null;
  }

  /**
   * Detects T3 Code's native managed Antigravity CLI runtime installed under
   * `$T3CODE_HOME/tools/antigravity-acp/<platform>-<arch>/`, `$T3CODE_HOME/userdata/tools/antigravity-acp/`,
   * or `$T3CODE_HOME/userdata/providers/antigravity/<profile>/antigravity-acp/`.
   */
  public async probeManagedAntigravityVersion(): Promise<string | null> {
    const candidateAcpDirs: string[] = [];

    // 1. Current T3 Code tools layout: $T3CODE_HOME/tools/antigravity-acp[/<platform>-<arch>]
    for (const toolsRoot of [
      path.join(this.gatewayEnv.T3CODE_HOME, "tools", "antigravity-acp"),
      path.join(this.gatewayEnv.T3CODE_HOME, "userdata", "tools", "antigravity-acp"),
    ]) {
      candidateAcpDirs.push(toolsRoot);
      try {
        const entries = await fs.readdir(toolsRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name !== "versions" && entry.name !== ".staging") {
            candidateAcpDirs.push(path.join(toolsRoot, entry.name));
          }
        }
      } catch {
        // Root may not exist yet; continue checking other roots
      }
    }

    // 2. Profile-scoped layout: $T3CODE_HOME/userdata/providers/antigravity[/<profile>]/antigravity-acp
    const agyProvidersRoot = path.join(
      this.gatewayEnv.T3CODE_HOME,
      "userdata",
      "providers",
      "antigravity",
    );
    candidateAcpDirs.push(path.join(agyProvidersRoot, "antigravity-acp"));
    try {
      const entries = await fs.readdir(agyProvidersRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          candidateAcpDirs.push(path.join(agyProvidersRoot, entry.name, "antigravity-acp"));
        }
      }
    } catch {
      // Directory may not exist yet
    }

    for (const acpDir of candidateAcpDirs) {
      const activeFile = path.join(acpDir, "active.json");
      try {
        const raw = JSON.parse(await fs.readFile(activeFile, "utf8")) as {
          releaseId?: unknown;
          version?: unknown;
        };
        const releaseId = typeof raw.releaseId === "string" ? raw.releaseId.trim() : "";
        const isSafeReleaseId =
          Boolean(releaseId) &&
          releaseId !== "." &&
          releaseId !== ".." &&
          !releaseId.includes("/") &&
          !releaseId.includes("\\");

        if (isSafeReleaseId) {
          const releaseDir = path.join(acpDir, "versions", releaseId);
          const exePath = await this.findManagedAntigravityBinary(releaseDir);
          if (exePath) {
            if (typeof raw.version === "string" && raw.version.trim()) {
              return `${raw.version.trim()} (managed)`;
            }
            const verMatch = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)/.exec(releaseId);
            if (verMatch?.[1]) {
              return `${verMatch[1]} (managed)`;
            }
            const probed = await this.probeBinaryVersion(exePath);
            return probed ? `${probed} (managed)` : "managed";
          }
        }
      } catch {
        // Try fallback scan of versions/
      }

      const versionsDir = path.join(acpDir, "versions");
      try {
        const versionEntries = (await fs.readdir(versionsDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory())
          .sort((a, b) =>
            b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: "base" }),
          );
        for (const vEntry of versionEntries) {
          const dir = path.join(versionsDir, vEntry.name);
          const exePath = await this.findManagedAntigravityBinary(dir);
          if (exePath) {
            const verMatch = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.]+)?)/.exec(vEntry.name);
            if (verMatch?.[1]) {
              return `${verMatch[1]} (managed)`;
            }
            const probed = await this.probeBinaryVersion(exePath);
            return probed ? `${probed} (managed)` : "managed";
          }
        }
      } catch {
        // Ignore missing versions directory
      }
    }

    return null;
  }

  private async resolveIsolatedWorkerCwd(): Promise<string> {
    try {
      await fs.mkdir(this.gatewayEnv.T3GW_PROVIDERS_DIR, { recursive: true, mode: 0o755 });
      await chownPathToCoderIfRoot(
        this.gatewayEnv.T3GW_PROVIDERS_DIR,
        this.gatewayEnv.CODER_USER,
        false,
      ).catch(() => undefined);
      return this.gatewayEnv.T3GW_PROVIDERS_DIR;
    } catch {
      return "/tmp";
    }
  }

  private async probeMiseGlobalVersions(): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    try {
      const cwd = await this.resolveIsolatedWorkerCwd();
      const res = await runWorkerCommand({
        command: "mise",
        args: ["ls", "--global", "--json"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        cwd,
        extraEnv: {
          NO_COLOR: "1",
          MISE_IGNORED_CONFIG_PATHS: this.gatewayEnv.T3_WORKSPACE,
        },
        timeoutMs: 4_000,
      });
      if (res.code !== 0 || !res.stdout.trim()) return result;
      const parsed = JSON.parse(res.stdout) as Record<
        string,
        Array<{ version?: string; installed?: boolean; active?: boolean }>
      >;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
      for (const [toolKey, entries] of Object.entries(parsed)) {
        if (!Array.isArray(entries)) continue;
        const active =
          entries.find((e) => e.active && e.installed !== false && typeof e.version === "string") ??
          entries.find((e) => e.installed !== false && typeof e.version === "string");
        if (active?.version) {
          result.set(toolKey, active.version);
        }
      }
    } catch {
      // mise may not be installed in unit test environments
    }
    return result;
  }

  private async probeBinaryVersion(
    binary: string,
    versionArgs: readonly string[] = ["--version"],
  ): Promise<string | null> {
    try {
      const cwd = await this.resolveIsolatedWorkerCwd();
      const res = await runWorkerCommand({
        command: binary,
        args: versionArgs,
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        cwd,
        extraEnv: {
          NO_COLOR: "1",
          MISE_IGNORED_CONFIG_PATHS: this.gatewayEnv.T3_WORKSPACE,
        },
        timeoutMs: 4_000,
      });
      if (res.code !== 0) return null;
      const line = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.trim() ?? "";
      const semver = /(\d+\.\d+(?:\.\d+)?(?:-[a-zA-Z0-9.]+)?)/.exec(line);
      return semver?.[1] ?? (line.slice(0, 32) || "installed");
    } catch {
      return null;
    }
  }
}
