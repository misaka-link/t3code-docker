import { spawn, type ChildProcess } from "node:child_process";
import type {
  ConnectReachability,
  ConnectState,
  ConnectStatus,
  GatewayEnv,
} from "@t3-docker/shared";
import { ConnectReachabilitySchema } from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import {
  parseJsonFromCliStdout,
  resolveT3Binary,
  runWorkerCommand,
  wrapPrivilegeDrop,
} from "../utils/cli-runner.js";

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_ESCAPE_RE, "");
}

export function parseDeviceCodeOutput(rawText: string): {
  verificationUrl: string | null;
  userCode: string | null;
  expiresInSeconds: number | null;
  authorized: boolean;
  identity: string | null;
  installingRelayClient: boolean;
} {
  const clean = stripAnsi(rawText);

  const urlMatch =
    /(https:\/\/accounts\.t3\.codes\/\S+)/i.exec(clean) ??
    /(https:\/\/app\.t3\.codes\/\S+)/i.exec(clean) ??
    /Open (?:this URL )?on [^\r\n]*:\s*\r?\n\s*(https?:\/\/\S+)/i.exec(clean);

  const codeMatch =
    /^\s*Code:\s*([A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9-]{4,20})\s*$/im.exec(clean) ??
    /Confirm this code when asked:\s*([A-Z0-9-]{4,20})/i.exec(clean) ??
    /[?&]user_code=([A-Z0-9-]{4,20})/i.exec(clean);

  const minMatch = /expires in (\d+) min/i.exec(clean);
  const authorized =
    /✓\s*Authorized/i.test(clean) ||
    /Authorized as /i.test(clean) ||
    /T3 Connect linked/i.test(clean);
  const idMatch = /Authorized as ([^\r\n]+)/i.exec(clean);

  const verificationUrl = urlMatch?.[1]?.trim() ?? null;
  const userCode = codeMatch?.[1]?.trim() ?? null;
  const installingRelayClient =
    !userCode &&
    (/Relay client:/i.test(clean) || /relay client is required/i.test(clean));

  const mins = minMatch?.[1] ? Number(minMatch[1]) : NaN;
  return {
    verificationUrl,
    userCode,
    expiresInSeconds: Number.isFinite(mins) && mins > 0 ? mins * 60 : null,
    authorized,
    identity: idMatch?.[1]?.trim() || null,
    installingRelayClient,
  };
}

export class T3ConnectService {
  private authProc: ChildProcess | null = null;
  private authBuffer = "";
  private authError: string | null = null;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
  ) {}

  public async getStatus(upstreamCookieHeader?: string): Promise<ConnectStatus> {
    const bin = await resolveT3Binary(this.gatewayEnv);
    const [statusRes, liveState, devices] = await Promise.all([
      runWorkerCommand({
        command: bin,
        args: ["connect", "status", "--base-dir", this.gatewayEnv.T3CODE_HOME, "--json"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 10_000,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" })),
      this.readLivePreferences(upstreamCookieHeader),
      this.listDevices(),
    ]);

    const rawJson = parseJsonFromCliStdout<Record<string, unknown>>(statusRes.stdout) ?? {};
    const desired = rawJson.desired === true;
    const authenticated = rawJson.authenticated === true;
    const revoked = rawJson.revoked === true;
    const linked = rawJson.linked === true && !revoked;

    let state: ConnectState = linked
      ? "on"
      : !desired
        ? "off"
        : revoked || !authenticated
          ? "signin"
          : "pending";

    if (this.authProc) {
      state = "authorizing";
    }

    let relayHost: string | null = null;
    if (typeof rawJson.relayUrl === "string") {
      try {
        relayHost = new URL(rawJson.relayUrl).host;
      } catch {
        relayHost = null;
      }
    }

    const parsedAuth =
      this.authProc || this.authBuffer || this.authError
        ? parseDeviceCodeOutput(this.authBuffer)
        : null;

    return {
      state,
      desired,
      authenticated,
      linked,
      revoked,
      relayHost,
      ...(liveState?.publicHostname !== undefined
        ? { publicHostname: liveState.publicHostname }
        : {}),
      publishAgentActivity:
        liveState?.publishAgentActivity ?? (rawJson.publishAgentActivity === true),
      holdWebhooksWhileOffline: liveState?.holdWebhooksWhileOffline ?? null,
      ...(liveState?.reachability !== undefined ? { reachability: liveState.reachability } : {}),
      deviceAuth: parsedAuth
        ? {
            verificationUrl: parsedAuth.verificationUrl,
            userCode: parsedAuth.userCode,
            expiresInSeconds: parsedAuth.expiresInSeconds,
            identity: parsedAuth.identity,
            installingRelayClient: Boolean(this.authProc) && parsedAuth.installingRelayClient,
            error: this.authError,
          }
        : null,
      devices,
    };
  }

  /**
   * Triggers upstream `POST /api/connect/reachability` to diagnose live tunnel reachability
   * (including QUIC vs HTTP/2 transport protocol and ready connection count).
   */
  public async checkReachability(upstreamCookieHeader?: string): Promise<ConnectReachability> {
    const checkedAt = new Date().toISOString();
    if (this.supervisor.getState() !== "healthy") {
      return {
        status: "unreachable",
        checkedAt,
        cause: "origin_unreachable",
        reason: "T3 Code Server is not currently running.",
        hint: null,
        fix: "Start T3 Code Server from the Overview tab and retry.",
      };
    }

    try {
      const headers: Record<string, string> = {};
      if (upstreamCookieHeader) {
        headers.cookie = upstreamCookieHeader;
      }
      const res = await fetch(`${this.supervisor.upstreamUrl}/api/connect/reachability`, {
        method: "POST",
        headers,
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        const raw: unknown = await res.json();
        const parsed = ConnectReachabilitySchema.safeParse(raw);
        if (parsed.success) {
          return parsed.data;
        }
        return {
          status: "unreachable",
          checkedAt,
          cause: "unexpected_response",
          reason: "Upstream reachability response did not match the expected schema.",
          hint: null,
          fix: "Check T3 Code Server version compatibility or inspect server logs.",
        };
      }
      if (res.status === 401 || res.status === 403) {
        return {
          status: "unreachable",
          checkedAt,
          cause: "unexpected_response",
          reason: `Upstream T3 server requires an active WebUI session (HTTP ${res.status}).`,
          hint: "Open the T3 Code workspace once in this browser so a native session cookie is present.",
          fix: "Visit the T3 Code workspace tab, then run the reachability check again.",
        };
      }
      if (res.status === 404) {
        return {
          status: "unreachable",
          checkedAt,
          cause: "unexpected_response",
          reason: "The active T3 Code version does not expose /api/connect/reachability yet.",
          hint: "Upgrade to the latest T3 Code Nightly or Stable release (>= 0.1.14).",
          fix: "Update T3 Code in the Versions tab.",
        };
      }
      return {
        status: "unreachable",
        checkedAt,
        cause: "unexpected_response",
        reason: `Upstream reachability probe returned HTTP ${res.status}.`,
        hint: null,
        fix: "Check T3 Server logs in the Overview tab.",
      };
    } catch (err) {
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      const isParseError = err instanceof SyntaxError;
      return {
        status: "unreachable",
        checkedAt,
        cause: isTimeout ? "timeout" : isParseError ? "unexpected_response" : "origin_unreachable",
        reason: err instanceof Error ? err.message : "Failed to query tunnel reachability.",
        hint: null,
        fix: "Ensure T3 Code Server is healthy and retry.",
      };
    }
  }

  /**
   * Controls T3 Connect master switch from the Admin Console:
   * - Turning OFF runs `t3 connect unlink` (retains stored credentials so turning back ON needs no re-login!)
   * - Turning ON reuses stored credentials via `t3 connect link`, or launches headless Device-Code flow when unauthenticated.
   */
  public async toggle(
    enabled: boolean,
    restartImmediately = true,
    upstreamCookieHeader?: string,
  ): Promise<ConnectStatus> {
    const bin = await resolveT3Binary(this.gatewayEnv);

    if (!enabled) {
      const before = await this.getStatus(upstreamCookieHeader);
      this.cancelDeviceAuth();
      if (before.desired || before.linked) {
        await runWorkerCommand({
          command: bin,
          args: ["connect", "unlink", "--base-dir", this.gatewayEnv.T3CODE_HOME],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 15_000,
        });
        if (
          restartImmediately &&
          before.linked &&
          this.supervisor.getState() === "healthy" &&
          !this.supervisor.isRemoteUpdateInFlight()
        ) {
          await this.supervisor.restart();
        }
      }
      return this.getStatus(upstreamCookieHeader);
    }

    const current = await this.getStatus(upstreamCookieHeader);
    if (current.authenticated && !current.revoked) {
      await this.runConnectSubcommandWithConfirm(bin, [
        "connect",
        "link",
        "--base-dir",
        this.gatewayEnv.T3CODE_HOME,
      ]);
      if (
        restartImmediately &&
        this.supervisor.getState() === "healthy" &&
        !this.supervisor.isRemoteUpdateInFlight()
      ) {
        await this.supervisor.restart();
      }
      return this.getStatus(upstreamCookieHeader);
    }

    await this.startHeadlessDeviceCodeFlow(bin, restartImmediately);
    return this.getStatus(upstreamCookieHeader);
  }

  public async updatePreferences(
    input: {
      readonly publishAgentActivity?: boolean;
      readonly holdWebhooksWhileOffline?: boolean;
    },
    upstreamCookieHeader?: string,
  ): Promise<ConnectStatus> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(upstreamCookieHeader ? { cookie: upstreamCookieHeader } : {}),
    };

    let updatedViaHttp = false;
    let prefHttpStatus: number | null = null;
    if (this.supervisor.getState() === "healthy") {
      try {
        const res = await fetch(`${this.supervisor.upstreamUrl}/api/connect/preferences`, {
          method: "POST",
          headers,
          body: JSON.stringify(input),
          signal: AbortSignal.timeout(10_000),
        });
        prefHttpStatus = res.status;
        updatedViaHttp = res.ok;
      } catch {
        updatedViaHttp = false;
      }
    }

    if (!updatedViaHttp && typeof input.publishAgentActivity === "boolean") {
      // Only fall back to upstream >= 0.1.14 dedicated live-activity-preference endpoint on 404/405
      let updatedLiveActivity = false;
      if (
        this.supervisor.getState() === "healthy" &&
        (prefHttpStatus === 404 || prefHttpStatus === 405)
      ) {
        try {
          const res = await fetch(
            `${this.supervisor.upstreamUrl}/api/connect/live-activity-preference`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ liveActivitiesEnabled: input.publishAgentActivity }),
              signal: AbortSignal.timeout(10_000),
            },
          );
          updatedLiveActivity = res.ok;
        } catch {
          updatedLiveActivity = false;
        }
      }

      if (!updatedLiveActivity) {
        const bin = await resolveT3Binary(this.gatewayEnv);
        const cliRes = await runWorkerCommand({
          command: bin,
          args: [
            "connect",
            "publish",
            input.publishAgentActivity ? "on" : "off",
            "--base-dir",
            this.gatewayEnv.T3CODE_HOME,
          ],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 10_000,
        }).catch(() => ({ code: 1, stdout: "", stderr: "Failed to run t3 connect publish" }));
        if (cliRes.code !== 0 && input.holdWebhooksWhileOffline === undefined) {
          throw new Error(
            stripAnsi(cliRes.stderr).trim() ||
              `Failed to update Live Activities preference (HTTP ${prefHttpStatus ?? "unreachable"})`,
          );
        }
      }
    } else if (!updatedViaHttp && input.holdWebhooksWhileOffline !== undefined) {
      throw new Error(
        `Failed to update webhook offline-hold preference (upstream HTTP ${prefHttpStatus ?? "unreachable"}).`,
      );
    }

    return this.getStatus(upstreamCookieHeader);
  }

  public async manageDevice(
    code: string,
    action: "approve" | "revoke",
    upstreamCookieHeader?: string,
  ): Promise<ConnectStatus> {
    const bin = await resolveT3Binary(this.gatewayEnv);
    await runWorkerCommand({
      command: bin,
      args: [
        "auth",
        "connect-device",
        action,
        code,
        "--base-dir",
        this.gatewayEnv.T3CODE_HOME,
      ],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      timeoutMs: 15_000,
    });
    return this.getStatus(upstreamCookieHeader);
  }

  public async logout(upstreamCookieHeader?: string): Promise<ConnectStatus> {
    this.cancelDeviceAuth();
    const bin = await resolveT3Binary(this.gatewayEnv);
    await runWorkerCommand({
      command: bin,
      args: ["connect", "logout", "--base-dir", this.gatewayEnv.T3CODE_HOME],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      timeoutMs: 15_000,
    });
    if (this.supervisor.getState() === "healthy" && !this.supervisor.isRemoteUpdateInFlight()) {
      await this.supervisor.restart();
    }
    return this.getStatus(upstreamCookieHeader);
  }

  private async runConnectSubcommandWithConfirm(
    bin: string,
    args: readonly string[],
  ): Promise<void> {
    const cleanEnv = buildCleanWorkerEnv({
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
    });
    const wrapped = wrapPrivilegeDrop(bin, args, this.gatewayEnv.CODER_USER);

    await new Promise<void>((resolve, reject) => {
      const child = spawn(wrapped.cmd, wrapped.args, {
        cwd: this.gatewayEnv.T3_WORKSPACE,
        env: cleanEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin?.write("y\ny\n");
      child.stdin?.end();

      let stderr = "";
      child.stderr?.on("data", (d: Buffer) => {
        if (stderr.length < 4096) stderr += d.toString("utf8");
      });

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Timed out running T3 Connect command"));
      }, 90_000);

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(stripAnsi(stderr).trim() || `t3 connect exited with code ${code ?? 1}`));
      });
    });
  }

  private async startHeadlessDeviceCodeFlow(
    bin: string,
    restartOnSuccess: boolean,
  ): Promise<void> {
    if (this.authProc) return;
    this.authBuffer = "";
    this.authError = null;

    const cleanEnv = buildCleanWorkerEnv({
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
    });
    const wrapped = wrapPrivilegeDrop(
      bin,
      ["connect", "link", "--headless", "--base-dir", this.gatewayEnv.T3CODE_HOME],
      this.gatewayEnv.CODER_USER,
    );

    const proc = spawn(wrapped.cmd, wrapped.args, {
      cwd: this.gatewayEnv.T3_WORKSPACE,
      env: cleanEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.authProc = proc;

    let answeredRelayPrompt = false;
    const onChunk = (chunk: Buffer) => {
      const str = chunk.toString("utf8");
      this.authBuffer += str;
      // Auto-accept T3's first-run cloudflared relay client installation prompt (`(y/N)`)
      if (!answeredRelayPrompt && /\(y\/N\)/i.test(stripAnsi(this.authBuffer))) {
        answeredRelayPrompt = true;
        try {
          proc.stdin?.write("y\n");
        } catch {
          // Ignore broken pipe
        }
      }
    };
    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);

    proc.on("close", (code) => {
      if (this.authProc === proc) {
        this.authProc = null;
      }
      const parsed = parseDeviceCodeOutput(this.authBuffer);
      if (code === 0 || parsed.authorized) {
        this.authBuffer = "";
        this.authError = null;
        if (
          restartOnSuccess &&
          this.supervisor.getState() === "healthy" &&
          !this.supervisor.isRemoteUpdateInFlight()
        ) {
          void this.supervisor.restart().catch(() => undefined);
        }
      } else {
        const cleanTail = stripAnsi(this.authBuffer).trim().split(/\r?\n/).slice(-3).join(" ");
        this.authError = cleanTail || `Authorization exited with code ${code ?? 1}`;
      }
    });

    // Wait briefly so cached cloudflared setups return the 8-char code immediately;
    // if cloudflared is downloading for the first time, return `state: "authorizing"` promptly
    // while `ConnectAccessTab` polls every 1.5s until the code arrives.
    const deadline = Date.now() + 3_500;
    while (Date.now() < deadline && this.authProc) {
      const parsed = parseDeviceCodeOutput(this.authBuffer);
      if (parsed.verificationUrl && parsed.userCode) break;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private cancelDeviceAuth(): void {
    if (this.authProc) {
      this.authProc.kill("SIGTERM");
      this.authProc = null;
    }
    this.authBuffer = "";
    this.authError = null;
  }

  private async readLivePreferences(upstreamCookieHeader?: string): Promise<{
    publishAgentActivity?: boolean;
    holdWebhooksWhileOffline?: boolean | null;
    publicHostname?: string | null;
    reachability?: ConnectReachability | null;
  } | null> {
    if (this.supervisor.getState() !== "healthy") {
      return null;
    }
    try {
      const headers: Record<string, string> = {};
      if (upstreamCookieHeader) {
        headers.cookie = upstreamCookieHeader;
      }
      const res = await fetch(`${this.supervisor.upstreamUrl}/api/connect/link-state`, {
        headers,
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as Record<string, unknown>;
      const parsedReachability = ConnectReachabilitySchema.safeParse(data.reachability);
      return {
        ...(typeof data.publishAgentActivity === "boolean"
          ? { publishAgentActivity: data.publishAgentActivity }
          : typeof data.liveActivitiesEnabled === "boolean"
            ? { publishAgentActivity: data.liveActivitiesEnabled }
            : {}),
        holdWebhooksWhileOffline:
          typeof data.holdWebhooksWhileOffline === "boolean"
            ? data.holdWebhooksWhileOffline
            : null,
        ...(typeof data.publicHostname === "string" || data.publicHostname === null
          ? { publicHostname: data.publicHostname }
          : {}),
        ...(parsedReachability.success ? { reachability: parsedReachability.data } : {}),
      };
    } catch {
      return null;
    }
  }

  private async listDevices(): Promise<ConnectStatus["devices"]> {
    try {
      const bin = await resolveT3Binary(this.gatewayEnv);
      const res = await runWorkerCommand({
        command: bin,
        args: ["auth", "connect-device", "list", "--base-dir", this.gatewayEnv.T3CODE_HOME, "--json"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 8_000,
      });
      if (res.code !== 0) return [];
      const parsed = parseJsonFromCliStdout<unknown>(res.stdout);
      const mapItems = (items: unknown[], defaultStatus: "pending" | "approved") =>
        items.flatMap((raw) => {
          if (!raw || typeof raw !== "object") return [];
          const d = raw as Record<string, unknown>;
          const id = String(d.id ?? d.pairingLinkId ?? d.proofKeyThumbprint ?? d.code ?? "");
          if (!id) return [];
          const code = typeof d.code === "string" ? d.code : undefined;
          const createdAt = typeof d.createdAt === "string" ? d.createdAt : undefined;
          const status: "pending" | "approved" =
            d.status === "pending"
              ? "pending"
              : d.status === "approved"
                ? "approved"
                : defaultStatus;
          return [
            {
              id,
              ...(code ? { code } : {}),
              label: typeof d.label === "string" ? d.label : id,
              status,
              ...(createdAt ? { createdAt } : {}),
            },
          ];
        });

      if (Array.isArray(parsed)) {
        return mapItems(parsed, "approved");
      }
      if (parsed && typeof parsed === "object") {
        const obj = parsed as {
          devices?: unknown;
          waiting?: unknown;
          trusted?: unknown;
        };
        if (Array.isArray(obj.devices)) {
          return mapItems(obj.devices, "approved");
        }
        return [
          ...(Array.isArray(obj.waiting) ? mapItems(obj.waiting, "pending") : []),
          ...(Array.isArray(obj.trusted) ? mapItems(obj.trusted, "approved") : []),
        ];
      }
      return [];
    } catch {
      return [];
    }
  }
}
