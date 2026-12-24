import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { GatewayEnv, SupervisorState, SupervisorStatus } from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import type { SecretServiceSessionProvider } from "../desktop/secret-service-supervisor.js";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import { extractRuntimeSecrets, sanitizeLogLine } from "../security/log-sanitizer.js";
import { fileExists } from "../utils/atomic-fs.js";
import {
  getFreeDiskMb,
  resolveT3Binary,
  resolveT3SlotBinary,
  runWorkerCommand,
  runWorkerCommandStreaming,
  syncT3CliBinShim,
  wrapPrivilegeDrop,
} from "../utils/cli-runner.js";
import { createHttpError } from "../tasks/operation-task-manager.js";
import { LogRingBuffer } from "./ring-buffer.js";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  backupDatabaseForTrial,
  checkDatabaseBackupSpace,
  clearServiceStopMarker,
  compareExactServiceVersions,
  decodeServiceLauncherChildMessage,
  discardDatabaseTrialBackup,
  encodeServiceLauncherContext,
  isDatabaseRestorePending,
  isExactServiceVersion,
  readPersistedServiceState,
  restoreDatabaseFromTrialBackup,
  retainDatabaseTrialBackup,
  startOnlineDatabaseBackup,
  validateSafeCoderDatabasePath,
  writePersistedServiceState,
  writeServiceStopMarker,
  type OnlineDatabaseBackupHandle,
  type PendingServiceUpdate,
  type ServiceLauncherChildMessage,
  type ServiceLauncherContext,
  type ServiceLauncherParentMessage,
  type ServiceUpdateRecord,
  type TerminalServiceUpdateOutcome,
} from "./service-protocol.js";

const DEFAULT_HANDOFF_DELAY_MS = 2_000;
const DEFAULT_PREPARED_TIMEOUT_MS = 30 * 60_000;
const STATE_DIR_OWNED_EXIT_CODE = 78;

export interface RemoteSelfUpdateCoordinator {
  tryReserveRemoteUpdate(): boolean;
  waitForBackgroundPrestageSettled?(): Promise<void>;
  releaseRemoteUpdateReservation(): void;
  getExtraRequiredFreeBytes(targetVersion: string): Promise<number>;
  onUpdateAccepted(pending: PendingServiceUpdate): void;
  onLinkedUpdateLog?(line: string): void;
  prepareVariantSlot(pending: PendingServiceUpdate, signal: AbortSignal): Promise<void>;
  beforeTrialActivate(pending: PendingServiceUpdate): Promise<void>;
  onTrialMigrating?(pending: PendingServiceUpdate): void;
  onTrialCommitted(committed: TerminalServiceUpdateOutcome): Promise<boolean>;
  onTrialReverted(outcome: TerminalServiceUpdateOutcome): Promise<boolean>;
  resumeDesktopAfterRemoteUpdate(): Promise<void>;
  onRemoteUpdatePausedByStop(): Promise<void> | void;
}

export interface T3SupervisorOptions {
  readonly handoffDelayMs?: number;
  readonly preparedTimeoutMs?: number;
  readonly enableLauncherProtocol?: boolean;
  readonly secretService?: SecretServiceSessionProvider;
  readonly backupSpaceCheck?: (
    t3HomeDir: string,
    dbPath: string,
    extraRequiredBytes: number,
    gatewayDataDir?: string,
  ) => Promise<string | undefined>;
}

interface ManagedChildHandle {
  readonly process: ChildProcess;
  readonly version: string | null;
  role: "active" | "trial";
  readonly managedProtocol: boolean;
  recentStderr: string;
  exitHandledByCommit?: boolean;
}

export function supportsServiceLauncherProtocol4(version: string | null): boolean {
  if (!version || !isExactServiceVersion(version)) {
    return false;
  }
  return compareExactServiceVersions(version, "0.1.13") >= 0;
}

function expectedVersionForUpdateRecord(record: ServiceUpdateRecord): string {
  return record.status === "pending" || record.status === "committed"
    ? record.targetVersion
    : record.fromVersion;
}

async function hasExecutableHeadlessShell(dir: string, maxDepth: number): Promise<boolean> {
  if (maxDepth < 0) return false;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (
        entry.isFile() &&
        (entry.name === "chrome-headless-shell" || entry.name === "chrome-headless-shell.exe")
      ) {
        return true;
      }
      if (entry.isDirectory() && (await hasExecutableHeadlessShell(fullPath, maxDepth - 1))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Checks whether T3's managed `chrome-headless-shell` binary has been downloaded under
 * `$T3CODE_HOME/tools/chrome-headless-shell` (current T3 layout) or `$T3CODE_HOME/userdata/tools/chrome-headless-shell` (legacy layout).
 */
export async function detectHeadlessBrowserInstalled(t3HomeDir: string): Promise<boolean> {
  const candidateRoots = [
    path.join(t3HomeDir, "tools", "chrome-headless-shell"),
    path.join(t3HomeDir, "userdata", "tools", "chrome-headless-shell"),
  ];
  for (const root of candidateRoots) {
    if (!(await fileExists(root))) continue;
    if (await hasExecutableHeadlessShell(root, 3)) {
      return true;
    }
  }
  return false;
}

export function mergeDefaultT3ServerSettings(
  existing: Readonly<Record<string, unknown>>,
  workspaceDir: string,
): { next: Record<string, unknown>; changed: boolean } {
  const currentBase =
    typeof existing.addProjectBaseDirectory === "string"
      ? existing.addProjectBaseDirectory.trim()
      : "";
  const normalizedWorkspace = workspaceDir.trim();
  if (currentBase.length > 0 || normalizedWorkspace.length === 0) {
    return { next: { ...existing }, changed: false };
  }
  return {
    next: {
      ...existing,
      addProjectBaseDirectory: normalizedWorkspace,
    },
    changed: true,
  };
}

interface EnvironmentDescriptor {
  readonly environmentId?: string;
  readonly auth?: {
    readonly sessionCookieName?: string;
  };
  readonly sessionCookieName?: string;
}

export class T3ProcessSupervisor {
  public readonly logs = new LogRingBuffer(2000);
  private state: SupervisorState = "stopped";
  private child: ChildProcess | null = null;
  private managedChild: ManagedChildHandle | null = null;
  private startedAtMs: number | null = null;
  private desiredRunning = false;
  private restartCount = 0;
  private consecutiveCrashes = 0;
  private lastError: string | null = null;
  private environmentId: string | null = null;
  private sessionCookieName: string | null = null;
  private activeVersion: string | null = null;
  private pendingUpdate: PendingServiceUpdate | null = null;
  private handoffAbort: AbortController | null = null;
  private activeOnlineBackupStart: Promise<OnlineDatabaseBackupHandle | undefined> | null = null;
  private activeOnlineBackup: OnlineDatabaseBackupHandle | null = null;
  private coordinator: RemoteSelfUpdateCoordinator | null = null;
  private readonly protocolUnsupportedVersions = new Set<string>();
  private restartTimer: NodeJS.Timeout | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  private handoffTimer: NodeJS.Timeout | null = null;
  private preparedTimer: NodeJS.Timeout | null = null;
  private migratingHeartbeatQueued = false;
  private lastMigratingLogUpdateId: string | null = null;
  private lastMigratingLogAtMs = 0;
  private lockPromise: Promise<void> = Promise.resolve();
  private beforeMaintenanceHook?: () => Promise<void>;
  private externalBusyCheck?: () => boolean;

  private readonly handoffDelayMs: number;
  private readonly preparedTimeoutMs: number;
  private readonly enableLauncherProtocol: boolean;
  private readonly secretService: SecretServiceSessionProvider | null;
  private readonly backupSpaceCheck: (
    t3HomeDir: string,
    dbPath: string,
    extraRequiredBytes: number,
    gatewayDataDir?: string,
  ) => Promise<string | undefined>;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    options?: T3SupervisorOptions,
  ) {
    this.handoffDelayMs = options?.handoffDelayMs ?? DEFAULT_HANDOFF_DELAY_MS;
    this.preparedTimeoutMs = options?.preparedTimeoutMs ?? DEFAULT_PREPARED_TIMEOUT_MS;
    this.enableLauncherProtocol = options?.enableLauncherProtocol ?? true;
    this.secretService = options?.secretService ?? null;
    this.backupSpaceCheck = options?.backupSpaceCheck ?? checkDatabaseBackupSpace;
    this.logs.setSanitizer((raw) =>
      sanitizeLogLine(raw, extractRuntimeSecrets(this.configStore.get())),
    );
  }

  public setMaintenanceHooks(hooks: {
    readonly beforeMaintenanceStopDesktop?: () => Promise<void>;
    readonly isExternalBusy?: () => boolean;
  }): void {
    this.beforeMaintenanceHook = hooks.beforeMaintenanceStopDesktop;
    this.externalBusyCheck = hooks.isExternalBusy;
  }

  public setRemoteUpdateCoordinator(coordinator: RemoteSelfUpdateCoordinator): void {
    this.coordinator = coordinator;
  }

  public isRemoteUpdateInFlight(): boolean {
    return this.pendingUpdate !== null;
  }

  public get upstreamUrl(): string {
    return `http://${this.gatewayEnv.T3_UPSTREAM_HOST}:${this.gatewayEnv.T3_UPSTREAM_PORT}`;
  }

  public getState(): SupervisorState {
    return this.state;
  }

  public getActiveVersion(): string | null {
    return this.activeVersion;
  }

  public getUptimeSeconds(): number {
    return this.startedAtMs && (this.state === "healthy" || this.state === "starting")
      ? Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000))
      : 0;
  }

  public getSessionCookieName(): string | null {
    return this.sessionCookieName;
  }

  public getEnvironmentId(): string | null {
    return this.environmentId;
  }

  public async getStatus(): Promise<SupervisorStatus> {
    const [freeDiskMb, headlessBrowserInstalled] = await Promise.all([
      getFreeDiskMb(this.gatewayEnv.T3CODE_HOME),
      detectHeadlessBrowserInstalled(this.gatewayEnv.T3CODE_HOME),
    ]);
    const mem = process.memoryUsage();

    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      uptimeSeconds: this.getUptimeSeconds(),
      upstreamUrl: this.upstreamUrl,
      activeVersion: this.activeVersion,
      environmentId: this.environmentId,
      sessionCookieName: this.sessionCookieName,
      restartCount: this.restartCount,
      lastError: this.lastError,
      system: {
        platform: process.platform,
        arch: process.arch,
        memoryRssMb: Math.round(mem.rss / (1024 * 1024)),
        freeDiskMb,
        headlessBrowserInstalled,
      },
    };
  }

  public async start(): Promise<void> {
    return this.withExclusiveLock(async () => {
      this.desiredRunning = true;
      await clearServiceStopMarker(this.gatewayEnv.T3CODE_HOME);
      if (
        this.child &&
        (this.state === "healthy" || this.state === "starting" || this.state === "updating")
      ) {
        return;
      }
      await this.recoverOrSpawnProcess();
    });
  }

  public async stop(): Promise<void> {
    this.handoffAbort?.abort();
    await writeServiceStopMarker(
      this.gatewayEnv.T3CODE_HOME,
      this.gatewayEnv.CODER_USER,
    ).catch(() => undefined);

    return this.withExclusiveLock(async () => {
      this.desiredRunning = false;
      this.clearTimers();
      await writeServiceStopMarker(
        this.gatewayEnv.T3CODE_HOME,
        this.gatewayEnv.CODER_USER,
      ).catch(() => undefined);
      await this.terminateChild();
      await this.abortActiveHandoffBackup();
      if (this.pendingUpdate) {
        this.pendingUpdate = null;
        this.handoffAbort = null;
        await this.coordinator?.onRemoteUpdatePausedByStop();
      } else {
        this.handoffAbort = null;
      }
      this.state = "stopped";
      this.logs.push("system", "[supervisor] T3 Code server stopped.");
    });
  }

  public async restart(): Promise<void> {
    return this.withExclusiveLock(async () => {
      this.assertNoActiveRemoteUpdate();
      await this.revertPausedPendingUpdateBeforeMaintenance("aborted-by-restart");
      this.desiredRunning = true;
      this.state = "restarting";
      this.clearTimers();
      await clearServiceStopMarker(this.gatewayEnv.T3CODE_HOME);
      await this.terminateChild();
      this.restartCount += 1;
      await this.spawnActiveProcess();
    });
  }

  /**
   * Acquires an exclusive lifecycle lock (e.g. for `updating` or `maintenance`),
   * stops `t3 serve` cleanly, executes the callback, and optionally restarts afterwards.
   */
  public async runInMaintenance<T>(
    mode: "updating" | "maintenance",
    fn: () => Promise<T>,
    restartAfter = true,
  ): Promise<T> {
    return this.withExclusiveLock(async () => {
      this.assertNoActiveRemoteUpdate();
      await this.revertPausedPendingUpdateBeforeMaintenance(`aborted-by-${mode}`);
      const wasDesired = this.desiredRunning;
      this.desiredRunning = false;
      this.clearTimers();
      this.state = mode;
      this.logs.push("system", `[supervisor] Entering ${mode} mode; stopping T3 server...`);
      await this.terminateChild();

      try {
        return await fn();
      } finally {
        if (restartAfter && wasDesired) {
          this.desiredRunning = true;
          await clearServiceStopMarker(this.gatewayEnv.T3CODE_HOME);
          await this.spawnActiveProcess();
        } else {
          this.state = "stopped";
        }
      }
    });
  }

  public assertReadyForMaintenance(): void {
    this.assertNoActiveRemoteUpdate();
    if (this.state === "updating" || this.state === "maintenance") {
      throw createHttpError(
        `T3 Code server is already busy in ${this.state} mode.`,
        409,
      );
    }
    if (this.externalBusyCheck?.()) {
      throw createHttpError(
        "Another version switch or snapshot maintenance operation is currently in progress.",
        409,
      );
    }
  }

  public async runDoctorFix(opts?: {
    readonly onLine?: (stream: "stdout" | "stderr" | "system", line: string) => void;
    readonly signal?: AbortSignal;
  }): Promise<{ ok: boolean; output: string }> {
    this.assertReadyForMaintenance();
    return this.runInMaintenance("maintenance", async () => {
      if (this.beforeMaintenanceHook) {
        opts?.onLine?.("system", "[supervisor] Stopping virtual desktop before maintenance...");
        await this.beforeMaintenanceHook().catch(() => undefined);
      }
      const bin = await resolveT3Binary(this.gatewayEnv);
      const startMsg = "[supervisor] Running `t3 doctor --fix`...";
      this.logs.push("system", startMsg);
      opts?.onLine?.("system", startMsg);

      const res = await runWorkerCommandStreaming({
        command: bin,
        args: ["doctor", "--base-dir", this.gatewayEnv.T3CODE_HOME, "--fix"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        releaseBaseUrl: this.configStore.get().releaseBaseUrl,
        extraEnv: { NO_COLOR: "1", TERM: "dumb" },
        timeoutMs: 10 * 60_000,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        onLine: (stream, line) => {
          this.logs.pushLine(stream, line);
          opts?.onLine?.(stream, line);
        },
      });
      const secrets = extractRuntimeSecrets(this.configStore.get());
      const combined = sanitizeLogLine(
        [res.stdout, res.stderr].filter(Boolean).join("\n").trim(),
        secrets,
        32 * 1024,
      );
      const endMsg = `[supervisor] t3 doctor exited with code ${res.code}`;
      this.logs.push("system", endMsg);
      opts?.onLine?.("system", endMsg);
      return { ok: res.code === 0, output: combined };
    });
  }

  public setActiveVersionHint(version: string | null): void {
    this.activeVersion = version;
  }

  /**
   * Synchronizes `service-state.json` when an administrator manually switches or rolls back
   * versions through the Gateway `/admin` console (including downgrades across any version).
   */
  public async syncManualVersionSelection(version: string | null): Promise<void> {
    this.activeVersion = version;
    if (version && isExactServiceVersion(version)) {
      await writePersistedServiceState(
        this.gatewayEnv.T3CODE_HOME,
        {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: version,
        },
        this.gatewayEnv.CODER_USER,
        this.gatewayEnv.T3GW_DATA_DIR,
      );
    }
  }

  public async detectInstalledVersion(): Promise<string | null> {
    try {
      if (!this.gatewayEnv.T3_BIN_PATH) {
        const sentinelPath = path.join(
          this.gatewayEnv.T3CODE_HOME,
          "runtime",
          "current",
          ".install-complete",
        );
        if (await fileExists(sentinelPath)) {
          const sentinelVer = (await fs.readFile(sentinelPath, "utf8")).trim();
          if (isExactServiceVersion(sentinelVer)) {
            this.activeVersion = sentinelVer;
            return sentinelVer;
          }
        }
      }

      const bin = await resolveT3Binary(this.gatewayEnv);
      const res = await runWorkerCommand({
        command: bin,
        args: ["--version"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        releaseBaseUrl: this.configStore.get().releaseBaseUrl,
        timeoutMs: 8_000,
      });
      if (res.code === 0) {
        const match = /(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?)/.exec(res.stdout);
        const ver = match?.[1] ?? (res.stdout.trim() || null);
        this.activeVersion = ver;
        return ver;
      }
    } catch {
      // Binary may not be present during local unit tests
    }
    return this.activeVersion;
  }

  private assertNoActiveRemoteUpdate(): void {
    if (this.pendingUpdate) {
      const err = new Error(
        "A linked T3 Code server self-update is currently in progress; wait for it to finish.",
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }
  }

  private async revertPausedPendingUpdateBeforeMaintenance(reason: string): Promise<void> {
    const persisted = await readPersistedServiceState(
      this.gatewayEnv.T3CODE_HOME,
      this.gatewayEnv.T3GW_DATA_DIR,
    );
    if (persisted?.update?.status !== "pending") return;

    const pending = persisted.update;
    const prevDesired = this.desiredRunning;
    this.desiredRunning = false;
    try {
      await this.revertUpdateAndRespawnPrevious(pending, "failed", reason);
    } finally {
      this.desiredRunning = prevDesired;
    }
  }

  private async hasRuntimeSlotInstalled(version: string): Promise<boolean> {
    const slotDir = path.join(this.gatewayEnv.T3CODE_HOME, "runtime", "versions", version);
    const sentinelPath = path.join(slotDir, ".install-complete");
    try {
      const sentinel = (await fs.readFile(sentinelPath, "utf8")).trim();
      if (sentinel !== version) return false;
      const bin = await resolveT3SlotBinary(this.gatewayEnv, version);
      return bin !== null;
    } catch {
      return false;
    }
  }

  private async ensureDefaultServerSettings(): Promise<void> {
    const settingsPath = path.join(this.gatewayEnv.T3CODE_HOME, "userdata", "settings.json");
    let existing: Record<string, unknown> = {};
    try {
      const raw = await fs.readFile(settingsPath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }

    const { next, changed } = mergeDefaultT3ServerSettings(existing, this.gatewayEnv.T3_WORKSPACE);
    if (!changed) return;

    const payload = `${JSON.stringify(next, null, 2)}\n`;
    await runWorkerCommand({
      command: process.execPath,
      args: [
        "-e",
        "const fs=require('node:fs'),path=require('node:path'),p=process.argv[1],dir=path.dirname(p),tmp=p+'.tmp';fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(tmp,process.argv[2],{mode:0o600});fs.renameSync(tmp,p);",
        settingsPath,
        payload,
      ],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      cwd: this.gatewayEnv.T3CODE_HOME,
      timeoutMs: 5_000,
    }).catch(() => undefined);
  }

  private async recoverOrSpawnProcess(): Promise<void> {
    const persisted = await readPersistedServiceState(
      this.gatewayEnv.T3CODE_HOME,
      this.gatewayEnv.T3GW_DATA_DIR,
    );
    if (persisted?.update?.status === "pending") {
      const pending = persisted.update;
      this.pendingUpdate = pending;

      if (
        await isDatabaseRestorePending(
          this.gatewayEnv.T3CODE_HOME,
          pending.id,
          this.gatewayEnv.T3GW_DATA_DIR,
        )
      ) {
        this.logs.push(
          "system",
          `[supervisor] Completing interrupted database rollback to v${pending.fromVersion}...`,
        );
        await this.revertUpdateAndRespawnPrevious(pending, "failed", "rollback-interrupted");
        return;
      }

      const targetReady = await this.hasRuntimeSlotInstalled(pending.targetVersion);
      const fullDebOk =
        this.gatewayEnv.T3GW_VARIANT !== "full" ||
        (await fileExists(
          path.join(
            this.gatewayEnv.T3CODE_HOME,
            "runtime",
            "versions",
            pending.targetVersion,
            "t3-server-launcher",
          ),
        ));

      if (!targetReady || !fullDebOk) {
        this.logs.push(
          "system",
          `[supervisor] Pending target runtime v${pending.targetVersion} is missing or incomplete; reverting to v${pending.fromVersion}.`,
        );
        await this.revertUpdateAndRespawnPrevious(pending, "failed", "target-runtime-missing");
        return;
      }

      this.state = "updating";
      this.coordinator?.onUpdateAccepted(pending);
      try {
        await backupDatabaseForTrial(
          this.gatewayEnv.T3CODE_HOME,
          pending,
          this.gatewayEnv.T3GW_DATA_DIR,
          this.gatewayEnv.CODER_USER || undefined,
        );
        await this.coordinator?.beforeTrialActivate(pending);
        await this.spawnProcessInternal({
          role: "trial",
          explicitVersion: pending.targetVersion,
          updateRecord: pending,
        });
        this.armPreparedTimeout(pending.id);
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.revertUpdateAndRespawnPrevious(pending, "failed", msg);
        return;
      }
    }

    if (persisted?.update) {
      if (persisted.update.status === "committed") {
        await discardDatabaseTrialBackup(
          this.gatewayEnv.T3CODE_HOME,
          persisted.update.id,
          this.gatewayEnv.T3GW_DATA_DIR,
        ).catch(() => undefined);
      } else if (
        persisted.update.status === "rolled-back" ||
        persisted.update.status === "failed"
      ) {
        await retainDatabaseTrialBackup(
          this.gatewayEnv.T3CODE_HOME,
          persisted.update.id,
          persisted.update.reason ?? persisted.update.status,
          this.gatewayEnv.T3GW_DATA_DIR,
        ).catch(() => undefined);
      }
    }

    await this.spawnActiveProcess();
  }

  private async spawnActiveProcess(explicitOutcome?: ServiceUpdateRecord): Promise<void> {
    await this.detectInstalledVersion();
    const persisted =
      explicitOutcome === undefined
        ? await readPersistedServiceState(
            this.gatewayEnv.T3CODE_HOME,
            this.gatewayEnv.T3GW_DATA_DIR,
          )
        : undefined;

    let updateRecord: ServiceUpdateRecord | undefined = explicitOutcome;
    if (
      !updateRecord &&
      persisted?.update &&
      persisted.update.status !== "pending" &&
      persisted.activeVersion === this.activeVersion
    ) {
      updateRecord = persisted.update;
    }

    if (updateRecord && expectedVersionForUpdateRecord(updateRecord) !== this.activeVersion) {
      updateRecord = undefined;
    }

    if (
      this.enableLauncherProtocol &&
      this.activeVersion &&
      this.canUseProtocol4ForVersion(this.activeVersion) &&
      (!persisted ||
        persisted.activeVersion !== this.activeVersion ||
        persisted.update?.status === "pending")
    ) {
      await writePersistedServiceState(
        this.gatewayEnv.T3CODE_HOME,
        {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: this.activeVersion,
          ...(updateRecord && updateRecord.status !== "pending" ? { update: updateRecord } : {}),
        },
        this.gatewayEnv.CODER_USER,
        this.gatewayEnv.T3GW_DATA_DIR,
      ).catch(() => undefined);
    }

    await this.spawnProcessInternal({
      role: "active",
      explicitVersion: this.activeVersion,
      ...(updateRecord ? { updateRecord } : {}),
    });
  }

  private canUseProtocol4ForVersion(version: string | null): boolean {
    if (!this.enableLauncherProtocol || !version) return false;
    if (this.gatewayEnv.T3_BIN_PATH) return false;
    if (this.protocolUnsupportedVersions.has(version)) return false;
    return supportsServiceLauncherProtocol4(version);
  }

  private async spawnProcessInternal(params: {
    readonly role: "active" | "trial";
    readonly explicitVersion: string | null;
    readonly updateRecord?: ServiceUpdateRecord;
  }): Promise<void> {
    this.clearProbeAndRestartTimers();
    this.state = params.role === "trial" ? "updating" : "starting";
    this.lastError = null;

    await this.ensureDefaultServerSettings();
    await syncT3CliBinShim(this.gatewayEnv, this.configStore.get().workerEnv).catch(
      () => undefined,
    );

    const version = params.explicitVersion ?? (await this.detectInstalledVersion());
    if (params.role === "active") {
      this.activeVersion = version;
    }

    let bin: string | null = null;
    if (!this.gatewayEnv.T3_BIN_PATH && version && isExactServiceVersion(version)) {
      bin = await resolveT3SlotBinary(this.gatewayEnv, version);
    }
    if (!bin) {
      bin = await resolveT3Binary(this.gatewayEnv);
    }

    const useProtocol4 = this.canUseProtocol4ForVersion(version);
    const validUpdateRecord =
      params.updateRecord &&
      version &&
      expectedVersionForUpdateRecord(params.updateRecord) === version
        ? params.updateRecord
        : undefined;

    const launcherContext: ServiceLauncherContext | undefined =
      useProtocol4 && version
        ? {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            childVersion: version,
            waitsForMigrations: true,
            ...(validUpdateRecord ? { update: validUpdateRecord } : {}),
          }
        : undefined;

    const args = [
      "--mode",
      "web",
      "--host",
      this.gatewayEnv.T3_UPSTREAM_HOST,
      "--port",
      String(this.gatewayEnv.T3_UPSTREAM_PORT),
      "--base-dir",
      this.gatewayEnv.T3CODE_HOME,
      "--no-browser",
      "--auto-bootstrap-project-from-cwd",
      this.gatewayEnv.T3_WORKSPACE,
    ];

    const cfg = this.configStore.get();
    const secretSessionEnv = this.secretService?.getSessionEnv() ?? {};
    const extraEnv: Record<string, string> = {
      ...secretSessionEnv,
      ...(launcherContext
        ? {
            [SERVICE_LAUNCHER_CONTEXT_ENV]: encodeServiceLauncherContext(launcherContext),
          }
        : {}),
    };
    const cleanEnv = buildCleanWorkerEnv({
      gatewayEnv: this.gatewayEnv,
      workerEnv: cfg.workerEnv,
      releaseBaseUrl: cfg.releaseBaseUrl,
      ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
    });
    const wrapped = wrapPrivilegeDrop(bin, args, this.gatewayEnv.CODER_USER);

    this.logs.push(
      "system",
      `[supervisor] Spawning (${params.role}${useProtocol4 ? ", ipc=v4" : ""}): ${wrapped.cmd} ${wrapped.args.join(" ")}`,
    );
    const spawnStartedAt = Date.now();
    const child = spawn(wrapped.cmd, wrapped.args, {
      cwd: this.gatewayEnv.T3_WORKSPACE,
      env: cleanEnv,
      stdio: useProtocol4 ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    });

    const handle: ManagedChildHandle = {
      process: child,
      version,
      role: params.role,
      managedProtocol: useProtocol4,
      recentStderr: "",
    };

    this.child = child;
    this.managedChild = handle;
    this.startedAtMs = spawnStartedAt;

    child.stdout?.on("data", (chunk: Buffer) => {
      this.logs.push("stdout", chunk.toString("utf8"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (handle.recentStderr.length < 4096) {
        handle.recentStderr = (handle.recentStderr + text).slice(-4096);
      }
      this.logs.push("stderr", text);
    });

    if (useProtocol4) {
      child.on("message", (raw: unknown) => {
        const decoded = decodeServiceLauncherChildMessage(raw);
        if (!decoded) return;
        if (decoded.type === "migrating") {
          if (this.migratingHeartbeatQueued) return;
          this.migratingHeartbeatQueued = true;
        }
        this.enqueueExclusive(async () => {
          if (decoded.type === "migrating") {
            this.migratingHeartbeatQueued = false;
          }
          await this.handleChildIpcMessage(handle, decoded);
        });
      });
    }

    child.on("error", (err) => {
      this.lastError = err.message;
      this.logs.push("system", `[supervisor] Process spawn error: ${err.message}`);
    });

    let exited = false;
    let ipcDisconnected = !handle.managedProtocol;
    let terminationHandled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let ipcDrainTimer: NodeJS.Timeout | null = null;

    const handleProcessTerminated = () => {
      if (terminationHandled || !exited || !ipcDisconnected) return;
      terminationHandled = true;
      if (ipcDrainTimer) {
        clearTimeout(ipcDrainTimer);
        ipcDrainTimer = null;
      }

      if (handle.exitHandledByCommit) {
        return;
      }

      // Automatic fallback if an older custom runtime rejected T3_SERVICE_LAUNCHER_CONTEXT
      if (
        handle.managedProtocol &&
        handle.role === "active" &&
        handle.version &&
        Date.now() - spawnStartedAt < 10_000 &&
        (handle.recentStderr.includes("invalid startup context") ||
          handle.recentStderr.includes("ServiceLauncherClientError"))
      ) {
        this.protocolUnsupportedVersions.add(handle.version);
        this.logs.push(
          "system",
          `[supervisor] Runtime v${handle.version} does not accept launcher protocol context; respawning in unmanaged mode.`,
        );
        if (this.desiredRunning && !this.pendingUpdate) {
          this.enqueueExclusive(async () => {
            if (!this.desiredRunning || this.child || this.pendingUpdate) return;
            await this.spawnActiveProcess();
          });
          return;
        }
      }

      // Exit code 78 (STATE_DIR_OWNED): another T3 instance holds userdata/server-owner.sqlite.
      // Never overwrite the live database over another active owner!
      if (exitCode === STATE_DIR_OWNED_EXIT_CODE && this.desiredRunning) {
        this.enqueueExclusive(async () => {
          if (!this.desiredRunning || this.child) return;
          if (this.pendingUpdate) {
            const pending = this.pendingUpdate;
            this.clearTimers();
            await this.abortActiveHandoffBackup();
            await discardDatabaseTrialBackup(
              this.gatewayEnv.T3CODE_HOME,
              pending.id,
              this.gatewayEnv.T3GW_DATA_DIR,
            ).catch(() => undefined);
            const outcome: TerminalServiceUpdateOutcome = {
              id: pending.id,
              fromVersion: pending.fromVersion,
              targetVersion: pending.targetVersion,
              status: "failed",
              reason: "state-dir-owned",
            };
            await writePersistedServiceState(
              this.gatewayEnv.T3CODE_HOME,
              {
                protocol: SERVICE_LAUNCHER_PROTOCOL,
                activeVersion: pending.fromVersion,
                update: outcome,
              },
              this.gatewayEnv.CODER_USER,
              this.gatewayEnv.T3GW_DATA_DIR,
            ).catch(() => undefined);
            this.pendingUpdate = null;
            this.handoffAbort = null;
            this.activeVersion = pending.fromVersion;
            const shouldResume = await this.coordinator?.onTrialReverted(outcome).catch(() => false);
            if (shouldResume) {
              this.scheduleDesktopResumeWhenHealthy();
            }
          }
          this.state = "degraded";
          this.lastError = "Another T3 Code process currently owns userdata; retrying in 15s.";
          this.scheduleAutoRestart(15_000);
        });
        return;
      }

      if (this.desiredRunning && handle.role === "trial" && this.pendingUpdate) {
        const pending = this.pendingUpdate;
        const exitReason = `candidate-exited:${String(exitCode ?? exitSignal ?? "unknown")}`;
        this.enqueueExclusive(async () => {
          if (
            handle.exitHandledByCommit ||
            !this.desiredRunning ||
            this.pendingUpdate?.id !== pending.id
          ) {
            return;
          }
          await this.revertUpdateAndRespawnPrevious(pending, "rolled-back", exitReason);
        });
        return;
      }

      if (
        this.desiredRunning &&
        !this.pendingUpdate &&
        this.state !== "updating" &&
        this.state !== "maintenance"
      ) {
        this.consecutiveCrashes += 1;
        this.state = "degraded";
        this.lastError = `Process exited unexpectedly (code=${exitCode ?? "null"})`;
        const delayMs = Math.min(10_000, 1000 * 2 ** Math.min(4, this.consecutiveCrashes - 1));
        this.scheduleAutoRestart(delayMs);
      }
    };

    if (useProtocol4) {
      child.on("disconnect", () => {
        ipcDisconnected = true;
        handleProcessTerminated();
      });
    }

    child.on("exit", (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (this.child === child) {
        this.child = null;
        this.managedChild = null;
        this.startedAtMs = null;
      }
      this.logs.push(
        "system",
        `[supervisor] Process exited (role=${handle.role}, code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );

      // For Protocol 4 children, wait for the IPC channel to drain (`disconnect`) before deciding
      // whether a trial crashed, so a final `prepared` IPC frame sent right before exit is never lost.
      if (!handle.managedProtocol || ipcDisconnected || !child.connected) {
        ipcDisconnected = true;
        handleProcessTerminated();
      } else {
        ipcDrainTimer = setTimeout(() => {
          ipcDisconnected = true;
          handleProcessTerminated();
        }, 2_000);
        ipcDrainTimer.unref?.();
      }
    });

    this.startReadinessLoop(handle);
  }

  private scheduleAutoRestart(delayMs: number): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.logs.push("system", `[supervisor] Scheduling auto-restart in ${delayMs}ms...`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.enqueueExclusive(async () => {
        if (!this.desiredRunning || this.child || this.pendingUpdate) return;
        try {
          await this.spawnActiveProcess();
        } catch (err) {
          this.consecutiveCrashes += 1;
          this.state = "degraded";
          this.lastError = err instanceof Error ? err.message : String(err);
          this.scheduleAutoRestart(10_000);
        }
      });
    }, delayMs);
  }

  private scheduleDesktopResumeWhenHealthy(): void {
    if (!this.coordinator) return;
    void (async () => {
      const healthy = await this.waitForHealthy(30_000);
      if (healthy && this.desiredRunning) {
        await this.coordinator?.resumeDesktopAfterRemoteUpdate();
      }
    })().catch((err: unknown) => {
      this.logs.push(
        "system",
        `[supervisor] Warning resuming VNC desktop after update: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private enqueueExclusive(fn: () => Promise<void>): void {
    void this.withExclusiveLock(fn).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      this.logs.push("system", `[supervisor] Background lifecycle error: ${msg}`);
    });
  }

  private async abortActiveHandoffBackup(): Promise<void> {
    this.handoffAbort?.abort();
    if (this.activeOnlineBackupStart) {
      const started = await this.activeOnlineBackupStart.catch(() => undefined);
      if (started) {
        await started.abort().catch(() => undefined);
      }
    }
    if (this.activeOnlineBackup) {
      const backup = this.activeOnlineBackup;
      this.activeOnlineBackup = null;
      await backup.abort().catch(() => undefined);
    }
  }

  private async sendIpcMessage(
    proc: ChildProcess,
    message: ServiceLauncherParentMessage,
    timeoutMs = 5_000,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      if (
        !proc.connected ||
        proc.exitCode !== null ||
        proc.signalCode !== null ||
        typeof proc.send !== "function"
      ) {
        reject(new Error("Child IPC channel is disconnected."));
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        finishReject(
          new Error(`Timed out delivering IPC message (${message.type}) after ${timeoutMs}ms.`),
        );
      }, timeoutMs);
      timer.unref?.();
      const cleanup = () => {
        clearTimeout(timer);
        proc.off("disconnect", onDisconnect);
        proc.off("exit", onDisconnect);
      };
      const finishResolve = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onDisconnect = () => {
        finishReject(new Error("Child IPC channel disconnected while sending message."));
      };
      proc.once("disconnect", onDisconnect);
      proc.once("exit", onDisconnect);
      try {
        proc.send(message, (err) => {
          if (err) finishReject(err);
          else finishResolve();
        });
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async handleChildIpcMessage(
    handle: ManagedChildHandle,
    message: ServiceLauncherChildMessage,
  ): Promise<void> {
    if (!this.desiredRunning) {
      return;
    }
    const isExitedTrialPrepared =
      message.type === "prepared" &&
      this.managedChild === null &&
      handle.role === "trial" &&
      this.pendingUpdate?.id === message.updateId &&
      this.pendingUpdate.targetVersion === handle.version;
    if (this.managedChild !== handle && !isExitedTrialPrepared) {
      return;
    }
    if (message.type === "request-update") {
      await this.handleUpdateRequest(handle, message);
      return;
    }
    if (message.type === "migrating") {
      if (
        handle.role === "trial" &&
        this.pendingUpdate?.status === "pending" &&
        this.pendingUpdate.id === message.updateId &&
        this.pendingUpdate.targetVersion === handle.version
      ) {
        this.armPreparedTimeout(this.pendingUpdate.id);
        const now = Date.now();
        const isFirstForUpdate = this.lastMigratingLogUpdateId !== this.pendingUpdate.id;
        if (isFirstForUpdate || now - this.lastMigratingLogAtMs >= 30_000) {
          this.lastMigratingLogUpdateId = this.pendingUpdate.id;
          this.lastMigratingLogAtMs = now;
          this.coordinator?.onTrialMigrating?.(this.pendingUpdate);
          this.logs.push(
            "system",
            `[supervisor] Trial v${this.pendingUpdate.targetVersion} reported active database migration; extended prepared deadline.`,
          );
        }
      }
      return;
    }
    await this.handleTrialPrepared(handle, message.updateId);
  }

  private async handleUpdateRequest(
    handle: ManagedChildHandle,
    message: Extract<ServiceLauncherChildMessage, { readonly type: "request-update" }>,
  ): Promise<void> {
    let reservedCoordinator = false;
    const reject = async (reason: string) => {
      if (reservedCoordinator) {
        this.coordinator?.releaseRemoteUpdateReservation();
        reservedCoordinator = false;
      }
      this.logs.push("system", `[supervisor] Rejected linked update request: ${reason}`);
      await this.sendIpcMessage(handle.process, { type: "update-rejected", reason }).catch(
        (err: unknown) => {
          this.logs.push(
            "system",
            `[supervisor] Warning delivering update-rejected IPC ack: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
    };

    if (handle.role !== "active" || !handle.version) {
      await reject("Only the active server can request an update.");
      return;
    }
    if (handle.version !== this.activeVersion) {
      await reject("The requesting server is not the selected active version.");
      return;
    }
    if (this.gatewayEnv.T3_BIN_PATH) {
      await reject("Remote self-updates are disabled when T3_BIN_PATH is pinned.");
      return;
    }
    if (this.pendingUpdate) {
      await reject("Another server update is already pending.");
      return;
    }
    if (this.coordinator && !this.coordinator.tryReserveRemoteUpdate()) {
      await reject("Another version switch operation is already in progress.");
      return;
    }
    reservedCoordinator = Boolean(this.coordinator);
    await this.coordinator?.waitForBackgroundPrestageSettled?.().catch(() => undefined);

    if (!isExactServiceVersion(message.targetVersion)) {
      await reject("The requested target is not an exact version.");
      return;
    }
    if (compareExactServiceVersions(message.targetVersion, handle.version) <= 0) {
      await reject("Remote updates must select a newer server version.");
      return;
    }

    let validatedDbPath: string;
    try {
      const dbValidation = await validateSafeCoderDatabasePath(
        this.gatewayEnv.T3CODE_HOME,
        message.dbPath,
      );
      validatedDbPath = dbValidation.requestedPath;
    } catch (err) {
      await reject(err instanceof Error ? err.message : String(err));
      return;
    }

    if (!(await this.hasRuntimeSlotInstalled(message.targetVersion))) {
      await reject("The requested target runtime is missing or incomplete.");
      return;
    }

    const persisted = await readPersistedServiceState(
      this.gatewayEnv.T3CODE_HOME,
      this.gatewayEnv.T3GW_DATA_DIR,
    );
    if (
      persisted &&
      (persisted.activeVersion !== handle.version || persisted.update?.status === "pending")
    ) {
      await reject("Service selection changed. Restart the server before updating.");
      return;
    }

    const extraBytes =
      (await this.coordinator
        ?.getExtraRequiredFreeBytes(message.targetVersion)
        .catch(() => 0)) ?? 0;
    const backupBlocker = await this.backupSpaceCheck(
      this.gatewayEnv.T3CODE_HOME,
      validatedDbPath,
      extraBytes,
      this.gatewayEnv.T3GW_DATA_DIR,
    ).catch(
      (err: unknown) =>
        `Could not check disk space before updating: ${err instanceof Error ? err.message : String(err)}. The server was not stopped.`,
    );
    if (!handle.process.connected || this.managedChild !== handle || !this.desiredRunning) {
      if (reservedCoordinator) {
        this.coordinator?.releaseRemoteUpdateReservation();
      }
      return;
    }
    if (backupBlocker !== undefined) {
      await reject(backupBlocker);
      return;
    }

    const pending: PendingServiceUpdate = {
      id: crypto.randomUUID(),
      fromVersion: handle.version,
      targetVersion: message.targetVersion,
      dbPath: validatedDbPath,
      status: "pending",
    };

    try {
      await writePersistedServiceState(
        this.gatewayEnv.T3CODE_HOME,
        {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: handle.version,
          update: pending,
        },
        this.gatewayEnv.CODER_USER,
        this.gatewayEnv.T3GW_DATA_DIR,
      );
    } catch (err) {
      await reject(err instanceof Error ? err.message : String(err));
      return;
    }

    this.pendingUpdate = pending;
    this.handoffAbort = new AbortController();
    const signal = this.handoffAbort.signal;
    this.coordinator?.onUpdateAccepted(pending);
    reservedCoordinator = false;

    try {
      await this.sendIpcMessage(handle.process, {
        type: "update-accepted",
        updateId: pending.id,
      });
    } catch (err) {
      this.logs.push(
        "system",
        `[supervisor] Warning delivering update-accepted IPC ack (${err instanceof Error ? err.message : String(err)}); reverting pending update.`,
      );
      await this.revertUpdateAndRespawnPrevious(
        pending,
        "failed",
        "accept-ipc-disconnected",
        handle.process,
      );
      return;
    }

    this.logs.push(
      "system",
      `[supervisor] Accepted linked self-update v${pending.fromVersion} -> v${pending.targetVersion} (id=${pending.id}).`,
    );

    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null;
      void this.executeRemoteUpdateHandoff(handle, pending, signal).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.lastError = msg;
        this.logs.push("system", `[supervisor] Handoff execution error: ${msg}`);
      });
    }, this.handoffDelayMs);
  }

  private async executeRemoteUpdateHandoff(
    activeHandle: ManagedChildHandle,
    pending: PendingServiceUpdate,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
      return;
    }

    // Stage variant-specific assets (.deb on full) and pre-switch config snapshot OUTSIDE supervisor lock
    try {
      await this.coordinator?.prepareVariantSlot(pending, signal);
    } catch (err) {
      if (signal.aborted || !this.desiredRunning) return;
      const reason = err instanceof Error ? err.message : String(err);
      await this.withExclusiveLock(async () => {
        if (!this.desiredRunning || this.pendingUpdate?.id !== pending.id) return;
        await this.revertUpdateAndRespawnPrevious(
          pending,
          "failed",
          reason,
          activeHandle.process,
        );
      });
      return;
    }

    if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
      return;
    }

    const emitLinkedLog = (line: string) => {
      this.logs.push("system", line);
      this.coordinator?.onLinkedUpdateLog?.(line);
    };

    // Perform Phase 1 zero-downtime SQLite WAL pre-backup while old server stays online
    const startBackupPromise = startOnlineDatabaseBackup({
      t3HomeDir: this.gatewayEnv.T3CODE_HOME,
      pending,
      signal,
      coderUser: this.gatewayEnv.CODER_USER || undefined,
      gatewayDataDir: this.gatewayEnv.T3GW_DATA_DIR,
      log: emitLinkedLog,
    }).catch((err: unknown) => {
      if (!signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        emitLinkedLog(
          `[supervisor] Online database pre-backup skipped (${msg}); will back up after stopping server.`,
        );
      }
      return undefined;
    });
    this.activeOnlineBackupStart = startBackupPromise;
    let onlineBackup: OnlineDatabaseBackupHandle | undefined;
    try {
      onlineBackup = await startBackupPromise;
    } finally {
      if (this.activeOnlineBackupStart === startBackupPromise) {
        this.activeOnlineBackupStart = null;
      }
    }

    if (onlineBackup) {
      this.activeOnlineBackup = onlineBackup;
    }

    let onlineBackupSettled = false;
    const abortOnlineBackup = async () => {
      if (!onlineBackup || onlineBackupSettled) return;
      onlineBackupSettled = true;
      if (this.activeOnlineBackup === onlineBackup) {
        this.activeOnlineBackup = null;
      }
      await onlineBackup.abort().catch(() => undefined);
    };

    if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
      await abortOnlineBackup();
      return;
    }

    try {
      await this.withExclusiveLock(async () => {
        if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
          await abortOnlineBackup();
          return;
        }

        this.clearProbeAndRestartTimers();
        this.state = "updating";
        this.logs.push(
          "system",
          `[supervisor] Stopping v${pending.fromVersion} and starting trial v${pending.targetVersion}...`,
        );

        await this.terminateChild();

        if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
          await abortOnlineBackup();
          return;
        }

        let committedOnline = false;
        if (onlineBackup) {
          onlineBackupSettled = true;
          if (this.activeOnlineBackup === onlineBackup) {
            this.activeOnlineBackup = null;
          }
          committedOnline = await onlineBackup.finalize().catch(() => false);
          if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
            return;
          }
        }

        if (!committedOnline) {
          try {
            await backupDatabaseForTrial(
              this.gatewayEnv.T3CODE_HOME,
              pending,
              this.gatewayEnv.T3GW_DATA_DIR,
              this.gatewayEnv.CODER_USER || undefined,
              signal,
            );
          } catch (err) {
            if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
              return;
            }
            const msg = err instanceof Error ? err.message : String(err);
            this.logs.push("system", `[supervisor] Database backup before trial failed: ${msg}`);
            await this.revertUpdateAndRespawnPrevious(pending, "failed", "db-backup-failed");
            return;
          }
          if (signal.aborted || !this.desiredRunning || this.pendingUpdate?.id !== pending.id) {
            return;
          }
        }

        try {
          await this.coordinator?.beforeTrialActivate(pending);
          await this.spawnProcessInternal({
            role: "trial",
            explicitVersion: pending.targetVersion,
            updateRecord: pending,
          });
          this.armPreparedTimeout(pending.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await this.revertUpdateAndRespawnPrevious(
            pending,
            "failed",
            `candidate-start-failed:${msg}`,
          );
        }
      });
    } finally {
      await abortOnlineBackup();
    }
  }

  private armPreparedTimeout(updateId: string): void {
    if (this.preparedTimer) clearTimeout(this.preparedTimer);
    this.preparedTimer = setTimeout(() => {
      this.preparedTimer = null;
      this.enqueueExclusive(async () => {
        if (
          !this.desiredRunning ||
          !this.pendingUpdate ||
          this.pendingUpdate.id !== updateId ||
          this.managedChild?.role !== "trial"
        ) {
          return;
        }
        await this.revertUpdateAndRespawnPrevious(
          this.pendingUpdate,
          "rolled-back",
          "prepared-timeout",
          this.managedChild.process,
        );
      });
    }, this.preparedTimeoutMs);
  }

  private async handleTrialPrepared(
    handle: ManagedChildHandle,
    updateId: string,
  ): Promise<void> {
    const pending = this.pendingUpdate;
    if (
      handle.role !== "trial" ||
      !pending ||
      pending.id !== updateId ||
      pending.targetVersion !== handle.version
    ) {
      if (handle.role === "trial" && pending) {
        await this.revertUpdateAndRespawnPrevious(
          pending,
          "rolled-back",
          "invalid-prepared",
          handle.process,
        );
      }
      return;
    }

    if (this.preparedTimer) {
      clearTimeout(this.preparedTimer);
      this.preparedTimer = null;
    }

    const committed: TerminalServiceUpdateOutcome = {
      id: pending.id,
      fromVersion: pending.fromVersion,
      targetVersion: pending.targetVersion,
      status: "committed",
    };

    try {
      await writePersistedServiceState(
        this.gatewayEnv.T3CODE_HOME,
        {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: pending.targetVersion,
          update: committed,
        },
        this.gatewayEnv.CODER_USER,
        this.gatewayEnv.T3GW_DATA_DIR,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.revertUpdateAndRespawnPrevious(
        pending,
        "failed",
        `commit-state-write-failed:${msg}`,
        handle.process,
      );
      return;
    }

    handle.role = "active";
    this.state = "starting";
    this.activeVersion = pending.targetVersion;
    this.pendingUpdate = null;
    this.handoffAbort = null;

    let shouldResumeDesktop = false;
    try {
      await this.sendIpcMessage(handle.process, {
        type: "committed",
        updateId: committed.id,
      }).catch((err: unknown) => {
        this.logs.push(
          "system",
          `[supervisor] Warning delivering committed IPC ack: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    } finally {
      await discardDatabaseTrialBackup(
        this.gatewayEnv.T3CODE_HOME,
        committed.id,
        this.gatewayEnv.T3GW_DATA_DIR,
      ).catch(() => undefined);
      shouldResumeDesktop =
        (await this.coordinator?.onTrialCommitted(committed).catch((err: unknown) => {
          this.logs.push(
            "system",
            `[supervisor] Post-commit hook warning: ${err instanceof Error ? err.message : String(err)}`,
          );
          return false;
        })) ?? false;
    }

    this.logs.push(
      "system",
      `[supervisor] Linked self-update committed: v${committed.fromVersion} -> v${committed.targetVersion}.`,
    );
    if (this.child === handle.process) {
      await this.probeOnce(handle);
    } else if (!this.child && this.desiredRunning) {
      handle.exitHandledByCommit = true;
      this.state = "degraded";
      if (!this.restartTimer) {
        this.scheduleAutoRestart(1_000);
      }
    }
    if (shouldResumeDesktop) {
      this.scheduleDesktopResumeWhenHealthy();
    }
  }

  private async revertUpdateAndRespawnPrevious(
    pending: PendingServiceUpdate,
    status: "rolled-back" | "failed",
    reason: string,
    childToStop?: ChildProcess,
  ): Promise<void> {
    this.clearTimers();
    await this.abortActiveHandoffBackup();
    this.state = this.desiredRunning ? "restarting" : "stopped";
    this.logs.push(
      "system",
      `[supervisor] Reverting linked update v${pending.fromVersion} -> v${pending.targetVersion} (${status}: ${reason})...`,
    );

    if (childToStop && this.child === childToStop) {
      await this.terminateChild();
    } else if (childToStop) {
      await this.terminateSpecificProcess(childToStop);
    } else if (this.child) {
      await this.terminateChild();
    }

    let restoreError: string | null = null;
    try {
      await restoreDatabaseFromTrialBackup(
        this.gatewayEnv.T3CODE_HOME,
        pending,
        this.gatewayEnv.CODER_USER,
        this.gatewayEnv.T3GW_DATA_DIR,
      );
    } catch (err) {
      restoreError = err instanceof Error ? err.message : String(err);
      this.logs.push(
        "stderr",
        `[supervisor] Critical error restoring trial database backup (preserving raw backup for recovery): ${restoreError}`,
      );
    }

    const effectiveReason = restoreError ? `${reason} (restore-error: ${restoreError})` : reason;
    const outcome: TerminalServiceUpdateOutcome = {
      id: pending.id,
      fromVersion: pending.fromVersion,
      targetVersion: pending.targetVersion,
      status: restoreError ? "failed" : status,
      reason: effectiveReason,
    };

    if (!restoreError) {
      try {
        await writePersistedServiceState(
          this.gatewayEnv.T3CODE_HOME,
          {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: pending.fromVersion,
            update: outcome,
          },
          this.gatewayEnv.CODER_USER,
          this.gatewayEnv.T3GW_DATA_DIR,
        );
        await retainDatabaseTrialBackup(
          this.gatewayEnv.T3CODE_HOME,
          pending.id,
          effectiveReason,
          this.gatewayEnv.T3GW_DATA_DIR,
        ).catch(() => undefined);
      } catch (err) {
        restoreError = err instanceof Error ? err.message : String(err);
        this.logs.push(
          "stderr",
          `[supervisor] Warning persisting rollback state: ${restoreError}`,
        );
      }
    }

    this.pendingUpdate = null;
    this.handoffAbort = null;
    this.activeVersion = pending.fromVersion;
    this.lastError = `Update to v${pending.targetVersion} ${outcome.status}: ${effectiveReason}`;

    const shouldResumeDesktop =
      (await this.coordinator?.onTrialReverted(outcome).catch(() => false)) ?? false;

    if (restoreError) {
      this.state = "degraded";
      return;
    }

    if (this.desiredRunning) {
      try {
        await this.spawnProcessInternal({
          role: "active",
          explicitVersion: pending.fromVersion,
          updateRecord: outcome,
        });
        if (shouldResumeDesktop) {
          this.scheduleDesktopResumeWhenHealthy();
        }
      } catch (err) {
        this.state = "degraded";
        this.lastError = err instanceof Error ? err.message : String(err);
        this.scheduleAutoRestart(5_000);
      }
    } else {
      this.state = "stopped";
    }
  }

  public async waitForHealthy(timeoutMs = 30_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.state === "healthy") return true;
      if (this.state === "stopped" || (this.state === "degraded" && this.consecutiveCrashes >= 3)) {
        return false;
      }
      const ok = await this.probeOnce();
      if (ok) return true;
      await new Promise((r) => setTimeout(r, 350));
    }
    return false;
  }

  private startReadinessLoop(targetHandle: ManagedChildHandle): void {
    const tick = async () => {
      if (
        !this.desiredRunning ||
        !this.child ||
        this.managedChild !== targetHandle ||
        this.child !== targetHandle.process
      ) {
        return;
      }
      await this.probeOnce(targetHandle);
      if (
        !this.desiredRunning ||
        !this.child ||
        this.managedChild !== targetHandle ||
        this.child !== targetHandle.process
      ) {
        return;
      }
      this.probeTimer = setTimeout(() => void tick(), this.state === "healthy" ? 5_000 : 500);
    };
    this.probeTimer = setTimeout(() => void tick(), 400);
  }

  private async probeOnce(expectedHandle?: ManagedChildHandle): Promise<boolean> {
    const target = expectedHandle ?? this.managedChild;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_000);
      const res = await fetch(`${this.upstreamUrl}/.well-known/t3/environment`, {
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (!res.ok) return false;
      const body = (await res.json().catch(() => ({}))) as EnvironmentDescriptor;
      if (typeof body.environmentId === "string") {
        this.environmentId = body.environmentId;
      }
      const cookieName = body.auth?.sessionCookieName ?? body.sessionCookieName;
      if (typeof cookieName === "string" && cookieName.length > 0) {
        this.sessionCookieName = cookieName;
      } else if (!this.sessionCookieName) {
        const authRes = await fetch(`${this.upstreamUrl}/api/auth/session`).catch(() => null);
        if (authRes?.ok) {
          const authBody = (await authRes.json().catch(() => ({}))) as EnvironmentDescriptor;
          const resolvedCookie = authBody.auth?.sessionCookieName ?? authBody.sessionCookieName;
          if (typeof resolvedCookie === "string" && resolvedCookie.length > 0) {
            this.sessionCookieName = resolvedCookie;
          }
        }
      }

      if (!this.desiredRunning || !this.child) {
        return false;
      }
      if (target && (this.managedChild !== target || this.child !== target.process)) {
        return false;
      }

      // While a trial child has not yet sent `prepared` over IPC, keep state in `updating`
      if (this.managedChild?.role === "trial") {
        return false;
      }

      if (this.state !== "healthy") {
        this.state = "healthy";
        this.consecutiveCrashes = 0;
        this.lastError = null;
        this.logs.push(
          "system",
          `[supervisor] T3 server is healthy at ${this.upstreamUrl} (cookie=${this.sessionCookieName ?? "auto"})`,
        );
      }
      return true;
    } catch {
      return false;
    }
  }

  private async terminateChild(): Promise<void> {
    const proc = this.child;
    if (!proc) return;
    this.child = null;
    this.managedChild = null;
    this.startedAtMs = null;
    await this.terminateSpecificProcess(proc);
  }

  private async terminateSpecificProcess(proc: ChildProcess): Promise<void> {
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      let finished = false;
      let killTimer: NodeJS.Timeout | null = null;
      const done = () => {
        if (!finished) {
          finished = true;
          if (killTimer) clearTimeout(killTimer);
          resolve();
        }
      };
      proc.once("exit", done);
      proc.kill("SIGTERM");
      killTimer = setTimeout(() => {
        killTimer = null;
        if (!finished && proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, 6_000);
    });
  }

  private clearProbeAndRestartTimers(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearProbeAndRestartTimers();
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
    if (this.preparedTimer) {
      clearTimeout(this.preparedTimer);
      this.preparedTimer = null;
    }
  }

  private async withExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockPromise;
    let release!: () => void;
    this.lockPromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
