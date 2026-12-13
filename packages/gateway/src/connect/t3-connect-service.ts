import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  ConnectHostRequest,
  ConnectReachability,
  ConnectState,
  ConnectStatus,
  GatewayEnv,
} from "@t3-docker/shared";
import {
  ConnectHostEnrollRequestSchema,
  ConnectHostRequestSchema,
  ConnectReachabilitySchema,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import { extractRuntimeSecrets, sanitizeLogLine } from "../security/log-sanitizer.js";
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

/**
 * Returns whether the active T3 Code runtime supports email-based host enrollment
 * (`t3 connect --for <email>` / `t3 connect request status|cancel`, introduced in `v0.1.15`).
 */
export function supportsHostEnrollment(version: string | null): boolean {
  if (version === null) return true;
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const patch = Number.parseInt(match[3]!, 10);
  return major > 0 || minor > 1 || (minor === 1 && patch >= 15);
}

function createBadRequestError(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

function createGatewayTimeoutError(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 504 });
}

function extractCliErrorDetail(stdout: string, stderr: string, fallback: string): string {
  for (const raw of [stdout, stderr]) {
    const parsed = parseJsonFromCliStdout<Record<string, unknown>>(raw);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return stripAnsi(parsed.message).trim();
      }
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return stripAnsi(parsed.error).trim();
      }
    }
  }
  const cleanErr = stripAnsi(stderr).trim();
  if (cleanErr) return cleanErr;
  const cleanOut = stripAnsi(stdout).trim();
  if (cleanOut) return cleanOut;
  return fallback;
}

const SEMVER_PREFIX_RE = /^v?\d+\.\d+\.\d+/;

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
  private mutationMutex: Promise<void> = Promise.resolve();

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
  ) {}

  public async getStatus(upstreamCookieHeader?: string): Promise<ConnectStatus> {
    const [bin, activeVersion] = await Promise.all([
      resolveT3Binary(this.gatewayEnv),
      this.resolveActiveT3Version(),
    ]);
    const hostRequestSupported = supportsHostEnrollment(activeVersion);

    const [statusRes, liveState, devices, rawHostRequest] = await Promise.all([
      runWorkerCommand({
        command: bin,
        args: ["connect", "status", "--base-dir", this.gatewayEnv.T3CODE_HOME, "--json"],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 10_000,
      }).catch(() => ({ code: 1, stdout: "", stderr: "" })),
      this.readLivePreferences(upstreamCookieHeader),
      this.listDevices(),
      hostRequestSupported ? this.readHostRequestStatus(bin) : Promise.resolve(null),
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

    const hostRequest =
      linked || rawHostRequest?.status === "linked" ? null : rawHostRequest;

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
      hostRequestSupported,
      hostRequest,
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
    return this.withMutationMutex(async () => {
      const bin = await resolveT3Binary(this.gatewayEnv);

      if (!enabled) {
        const before = await this.getStatus(upstreamCookieHeader);
        this.cancelDeviceAuth();
        if (
          before.hostRequest &&
          (before.hostRequest.status === "pending" || before.hostRequest.status === "approved")
        ) {
          await runWorkerCommand({
            command: bin,
            args: [
              "connect",
              "request",
              "cancel",
              "--base-dir",
              this.gatewayEnv.T3CODE_HOME,
              "--json",
            ],
            gatewayEnv: this.gatewayEnv,
            workerEnv: this.configStore.get().workerEnv,
            timeoutMs: 10_000,
          }).catch(() => undefined);
        }
        if (before.desired || before.linked) {
          const unlinkRes = await runWorkerCommand({
            command: bin,
            args: ["connect", "unlink", "--base-dir", this.gatewayEnv.T3CODE_HOME],
            gatewayEnv: this.gatewayEnv,
            workerEnv: this.configStore.get().workerEnv,
            timeoutMs: 15_000,
          });
          if (unlinkRes.code !== 0) {
            throw new Error(
              extractCliErrorDetail(
                unlinkRes.stdout,
                unlinkRes.stderr,
                `Failed to unlink T3 Connect (exit ${unlinkRes.code}).`,
              ),
            );
          }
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
      if (
        current.hostRequest &&
        (current.hostRequest.status === "pending" || current.hostRequest.status === "approved")
      ) {
        await runWorkerCommand({
          command: bin,
          args: [
            "connect",
            "request",
            "cancel",
            "--base-dir",
            this.gatewayEnv.T3CODE_HOME,
            "--json",
          ],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 10_000,
        }).catch(() => undefined);
      }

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
    });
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
            ...(input.publishAgentActivity ? [] : ["--disable"]),
            "--base-dir",
            this.gatewayEnv.T3CODE_HOME,
          ],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 10_000,
        }).catch(() => ({ code: 1, stdout: "", stderr: "Failed to run t3 connect publish" }));
        if (cliRes.code !== 0) {
          throw new Error(
            extractCliErrorDetail(
              cliRes.stdout,
              cliRes.stderr,
              `Failed to update Live Activities preference (HTTP ${prefHttpStatus ?? "unreachable"})`,
            ),
          );
        }
      }
    }

    if (!updatedViaHttp && input.holdWebhooksWhileOffline !== undefined) {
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
    const res = await runWorkerCommand({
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
    if (res.code !== 0) {
      throw createBadRequestError(
        extractCliErrorDetail(
          res.stdout,
          res.stderr,
          `Failed to ${action} device ${code} (exit ${res.code}).`,
        ),
      );
    }
    return this.getStatus(upstreamCookieHeader);
  }

  /**
   * Files a zero-sign-in email host enrollment request (`t3 connect --for <email> --json`).
   * The running `t3` server polls `HostEnrollment` in the background and links automatically
   * once approved on a device signed in to that account, without ever storing account tokens here.
   */
  public async requestHostEnrollment(
    rawEmail: string,
    upstreamCookieHeader?: string,
  ): Promise<ConnectStatus> {
    const { email } = ConnectHostEnrollRequestSchema.parse({ email: rawEmail });
    return this.withMutationMutex(async () => {
      const activeVersion = await this.resolveActiveT3Version();
      if (!supportsHostEnrollment(activeVersion)) {
        throw createBadRequestError(
          `Active T3 Code version (${activeVersion ?? "unknown"}) does not support email host enrollment (requires >= 0.1.15).`,
        );
      }

      this.cancelDeviceAuth();
      const bin = await resolveT3Binary(this.gatewayEnv);
      let res: { code: number; stdout: string; stderr: string };
      try {
        res = await runWorkerCommand({
          command: bin,
          args: ["connect", "--for", email, "--base-dir", this.gatewayEnv.T3CODE_HOME, "--json"],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 60_000,
        });
      } catch (err) {
        if (err instanceof Error && /Command timed out/i.test(err.message)) {
          throw createGatewayTimeoutError(
            "Timed out talking to T3 Connect relay while requesting host enrollment.",
          );
        }
        throw err;
      }

      if (res.code !== 0) {
        throw createBadRequestError(
          extractCliErrorDetail(
            res.stdout,
            res.stderr,
            "Failed to create T3 Connect host enrollment request.",
          ),
        );
      }

      const outJson = parseJsonFromCliStdout<Record<string, unknown>>(res.stdout);
      if (this.supervisor.getState?.() === "stopped") {
        await this.supervisor.start?.().catch(() => undefined);
      }

      const nextStatus = await this.getStatus(upstreamCookieHeader);
      if (outJson?.status === "already_linked" && !nextStatus.linked) {
        const msg =
          typeof outJson.message === "string" && outJson.message.trim()
            ? outJson.message.trim()
            : "This machine already has a stored T3 Connect link record. Sign out first to enroll under another account.";
        throw createBadRequestError(msg);
      }

      return nextStatus;
    });
  }

  /**
   * Cancels an active email host enrollment request (`t3 connect request cancel --json`).
   */
  public async cancelHostEnrollment(upstreamCookieHeader?: string): Promise<ConnectStatus> {
    return this.withMutationMutex(async () => {
      const activeVersion = await this.resolveActiveT3Version();
      if (!supportsHostEnrollment(activeVersion)) {
        throw createBadRequestError(
          `Active T3 Code version (${activeVersion ?? "unknown"}) does not support email host enrollment (requires >= 0.1.15).`,
        );
      }

      const bin = await resolveT3Binary(this.gatewayEnv);
      let res: { code: number; stdout: string; stderr: string };
      try {
        res = await runWorkerCommand({
          command: bin,
          args: [
            "connect",
            "request",
            "cancel",
            "--base-dir",
            this.gatewayEnv.T3CODE_HOME,
            "--json",
          ],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 15_000,
        });
      } catch (err) {
        if (err instanceof Error && /Command timed out/i.test(err.message)) {
          throw createGatewayTimeoutError(
            "Timed out talking to T3 Connect relay while cancelling host enrollment.",
          );
        }
        throw err;
      }

      if (res.code !== 0) {
        const detail = extractCliErrorDetail(
          res.stdout,
          res.stderr,
          "Failed to cancel T3 Connect host enrollment request.",
        );
        if (!/No (?:active |pending )?T3 Connect request/i.test(detail)) {
          throw createBadRequestError(detail);
        }
      }

      return this.getStatus(upstreamCookieHeader);
    });
  }

  public async logout(upstreamCookieHeader?: string): Promise<ConnectStatus> {
    return this.withMutationMutex(async () => {
      this.cancelDeviceAuth();
      const [bin, activeVersion] = await Promise.all([
        resolveT3Binary(this.gatewayEnv),
        this.resolveActiveT3Version(),
      ]);
      if (supportsHostEnrollment(activeVersion)) {
        await runWorkerCommand({
          command: bin,
          args: [
            "connect",
            "request",
            "cancel",
            "--base-dir",
            this.gatewayEnv.T3CODE_HOME,
            "--json",
          ],
          gatewayEnv: this.gatewayEnv,
          workerEnv: this.configStore.get().workerEnv,
          timeoutMs: 10_000,
        }).catch(() => undefined);
      }
      const logoutRes = await runWorkerCommand({
        command: bin,
        args: ["connect", "logout", "--base-dir", this.gatewayEnv.T3CODE_HOME],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 15_000,
      });
      if (logoutRes.code !== 0) {
        throw new Error(
          extractCliErrorDetail(
            logoutRes.stdout,
            logoutRes.stderr,
            `Failed to sign out of T3 Connect (exit ${logoutRes.code}).`,
          ),
        );
      }
      if (this.supervisor.getState() === "healthy" && !this.supervisor.isRemoteUpdateInFlight()) {
        await this.supervisor.restart();
      }
      return this.getStatus(upstreamCookieHeader);
    });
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

      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d: Buffer) => {
        // Always drain stdout to prevent 64 KiB pipe backpressure deadlock
        const chunk = d.toString("utf8");
        if (stdout.length < 16_384) {
          stdout = (stdout + chunk).slice(-16_384);
        }
      });
      child.stderr?.on("data", (d: Buffer) => {
        const chunk = d.toString("utf8");
        stderr = (stderr + chunk).slice(-8192);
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
        else {
          const secrets = extractRuntimeSecrets(this.configStore.get());
          const detail = sanitizeLogLine(
            stripAnsi(stderr || stdout).trim() || `t3 connect exited with code ${code ?? 1}`,
            secrets,
            1024,
          );
          reject(new Error(detail));
        }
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

    const maxAuthTimer = setTimeout(() => {
      if (this.authProc === proc) {
        this.authError = "Device authorization timed out after 15 minutes.";
        proc.kill("SIGTERM");
        this.authProc = null;
      }
    }, 15 * 60_000);
    maxAuthTimer.unref?.();

    let answeredRelayPrompt = false;
    const onChunk = (chunk: Buffer) => {
      if (this.authProc !== proc) return;
      const str = chunk.toString("utf8");
      this.authBuffer = (this.authBuffer + str).slice(-65_536);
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

    proc.on("error", (err) => {
      clearTimeout(maxAuthTimer);
      if (this.authProc !== proc) return;
      this.authProc = null;
      const secrets = extractRuntimeSecrets(this.configStore.get());
      this.authError = sanitizeLogLine(err.message, secrets, 512);
    });

    proc.on("close", (code) => {
      clearTimeout(maxAuthTimer);
      // Ignore asynchronous close events from explicitly cancelled or superseded processes
      if (this.authProc !== proc) {
        return;
      }
      this.authProc = null;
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
        const secrets = extractRuntimeSecrets(this.configStore.get());
        const cleanTail = sanitizeLogLine(
          stripAnsi(this.authBuffer).trim().split(/\r?\n/).slice(-3).join(" "),
          secrets,
          512,
        );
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

  private async withMutationMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutationMutex;
    let release!: () => void;
    this.mutationMutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async resolveActiveT3Version(): Promise<string | null> {
    const cached = this.supervisor.getActiveVersion?.() ?? null;
    if (cached) return cached;
    if (!this.gatewayEnv.T3_BIN_PATH) {
      try {
        const sentinelPath = path.join(
          this.gatewayEnv.T3CODE_HOME,
          "runtime",
          "current",
          ".install-complete",
        );
        const raw = (await fs.readFile(sentinelPath, "utf8")).trim();
        if (raw && SEMVER_PREFIX_RE.test(raw)) return raw;
      } catch {
        // Sentinel may not exist
      }
      try {
        const linkTarget = await fs.readlink(
          path.join(this.gatewayEnv.T3CODE_HOME, "runtime", "current"),
        );
        const base = path.basename(linkTarget);
        if (base && SEMVER_PREFIX_RE.test(base)) return base;
      } catch {
        // Symlink may not exist in dev/test environments
      }
    }
    return (await this.supervisor.detectInstalledVersion?.().catch(() => null)) ?? null;
  }

  private parseHostRequestJson(raw: unknown): ConnectHostRequest | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const forAddress =
      typeof obj.for === "string"
        ? obj.for
        : typeof obj.forAddress === "string"
          ? obj.forAddress
          : null;
    const normalizedStatus = obj.status === "canceled" ? "cancelled" : obj.status;
    const parsed = ConnectHostRequestSchema.safeParse({
      requestId: obj.requestId,
      status: normalizedStatus,
      code: typeof obj.code === "string" ? obj.code : "",
      forAddress,
      expiresAt: typeof obj.expiresAt === "string" ? obj.expiresAt : "",
      lastError: typeof obj.lastError === "string" ? obj.lastError : null,
    });
    return parsed.success ? parsed.data : null;
  }

  private async readHostRequestStatus(bin: string): Promise<ConnectHostRequest | null> {
    try {
      const res = await runWorkerCommand({
        command: bin,
        args: [
          "connect",
          "request",
          "status",
          "--base-dir",
          this.gatewayEnv.T3CODE_HOME,
          "--json",
        ],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 8_000,
      });
      if (res.code !== 0) return null;
      return this.parseHostRequestJson(parseJsonFromCliStdout<unknown>(res.stdout));
    } catch {
      return null;
    }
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
