import * as path from "node:path";
import {
  SESSION_VNC_DESKTOP_LABEL,
  getSessionLastActivityMs,
  selectIdleSessionsToPrune,
  type GatewayEnv,
  type RevokeSessionsResult,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import { fileExists } from "../utils/atomic-fs.js";
import {
  parseJsonFromCliStdout,
  resolveT3Binary,
  runWorkerCommand,
} from "../utils/cli-runner.js";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * Validates T3 session and pairing identifiers before passing them to CLI arguments.
 * Explicitly rejects leading `-` (CLI flag injection), whitespace, slashes, and overly long inputs.
 */
export function isSafeSessionId(id: string): boolean {
  return typeof id === "string" && SAFE_SESSION_ID_RE.test(id);
}

export interface T3PairingRecord {
  readonly id: string;
  readonly label?: string;
  readonly expiresAt?: string;
  readonly token?: string;
  readonly url?: string;
}

export interface T3SessionRecord {
  readonly id: string;
  readonly label?: string;
  readonly subject?: string;
  readonly method?: string;
  readonly scopes?: readonly string[];
  readonly connected?: boolean;
  readonly createdAt?: string;
  readonly lastConnectedAt?: string | null;
  readonly expiresAt?: string;
  readonly client?: {
    readonly ipAddress?: string;
    readonly deviceType?: string;
    readonly os?: string;
    readonly browser?: string;
  };
}

export const ALL_ADMIN_PAIRING_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "filesystem:read",
  "filesystem:write",
  "source-control:write",
  "access:read",
  "access:write",
  "relay:read",
  "relay:write",
  "relay:configure",
] as const;

function hasFullRelayConfigureScope(session: T3SessionRecord): boolean {
  if (!session.scopes) return true;
  return session.scopes.includes("relay:configure");
}

interface CachedPairingGrant {
  readonly id?: string;
  readonly pairingPathOrUrl: string;
  readonly expiresAtMs: number;
}

export interface CommandExecutor {
  runT3Auth(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

const WEB_PAIRING_TTL_MS = 110_000; // Slightly under 2m CLI TTL
const MANUAL_PAIRING_TTL_MS = 14 * 60_000; // Slightly under 15m CLI TTL
const REDIRECT_COOLDOWN_MS = 45_000;
const AUTO_PRUNE_INITIAL_DELAY_MS = 90_000;
const AUTO_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const DEFAULT_API_PRUNE_MAX_BATCH = 50;
const DEFAULT_API_PRUNE_TIME_BUDGET_MS = 20_000;
const AUTO_PRUNE_MAX_BATCH = 200;
const AUTO_PRUNE_TIME_BUDGET_MS = 60_000;
const AUTO_PRUNE_MAX_CHAINED_PASSES = 10;
const REVOKE_MAX_CONCURRENCY = 4;
export const VNC_DESKTOP_SESSION_LABEL = SESSION_VNC_DESKTOP_LABEL;
export const MANUAL_PAIRING_LABEL = "gw-manual-qr";

function createUpstreamUnavailableError(
  message: string,
): Error & { statusCode: number; code: string } {
  const err = new Error(message) as Error & { statusCode: number; code: string };
  err.statusCode = 503;
  err.code = "UPSTREAM_UNAVAILABLE";
  return err;
}

function createRevocationInProgressError(): Error & { statusCode: number; code: string } {
  const err = new Error(
    "Session revocation occurred while minting pairing credential; please retry.",
  ) as Error & { statusCode: number; code: string };
  err.statusCode = 503;
  err.code = "SESSION_REVOCATION_IN_PROGRESS";
  return err;
}

interface AutoPruneRunnerOptions {
  readonly shouldRun?: () => boolean;
  readonly log?: (line: string) => void;
}

/**
 * Central authority for T3 Code native pairing & session issuance.
 * Strictly enforces zero-duplicate issuance via:
 * 1. Native `t3_session_*` cookie presence detection before minting web tokens
 * 2. Per-gateway-session singleflight & unexpired pending token reuse + redirect loop circuit breaker
 * 3. Persistent `gw-vnc-desktop` session reconciliation for VNC T3 Desktop
 * 4. Manual QR pairing reuse & automatic revocation of superseded unused tokens
 */
export class T3AuthBridge {
  private readonly pendingWebTokens = new Map<string, CachedPairingGrant>();
  private readonly inflightWebMints = new Map<string, Promise<string>>();
  private readonly lastRedirectAt = new Map<string, number>();
  private cachedManualPairing: CachedPairingGrant | null = null;
  private inflightManualMint: Promise<CachedPairingGrant> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private revocationEpoch = 0;
  private revokingAllInProgress = false;
  private pruningIdleSessions = false;
  private autoPruneInitialTimer: NodeJS.Timeout | null = null;
  private autoPruneIntervalTimer: NodeJS.Timeout | null = null;
  private autoPruneAbort: AbortController | null = null;
  private autoPruneRunning = false;
  private autoPruneReschedule = false;
  private autoPruneLoopStopped = false;
  private autoPruneOptions: AutoPruneRunnerOptions = {};
  private pendingAutoPruneTriggerOptions: AutoPruneRunnerOptions | null = null;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly customExecutor?: CommandExecutor,
  ) {}

  private async withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /**
   * Checks whether the browser request already carries a T3 native session cookie.
   * When present, the gateway proxies straight through with ZERO token issuance.
   */
  public hasNativeT3SessionCookie(
    cookieHeader: string | undefined,
    expectedCookieName: string | null,
  ): boolean {
    if (!cookieHeader) return false;
    const cookies = cookieHeader.split(";").map((part) => part.trim());
    for (const entry of cookies) {
      const eqIdx = entry.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = entry.slice(0, eqIdx).trim();
      const val = entry.slice(eqIdx + 1).trim();
      if (!val) continue;
      if (expectedCookieName) {
        if (name === expectedCookieName) return true;
      } else if (name === "t3_session" || name.startsWith("t3_session_")) {
        return true;
      }
    }
    return false;
  }

  /**
   * Returns a `/pair#token=...` redirect target for an un-paired browser session,
   * or `null` if the redirect circuit breaker tripped within the cooldown window.
   */
  public async getOrMintWebPairingRedirect(
    gwSessionId: string,
    publicOrigin: string,
  ): Promise<{ redirectUrl: string } | { circuitBroken: true }> {
    if (this.revokingAllInProgress) {
      throw createRevocationInProgressError();
    }

    const now = Date.now();
    const existing = this.pendingWebTokens.get(gwSessionId);
    if (existing && existing.expiresAtMs > now) {
      const last = this.lastRedirectAt.get(gwSessionId) ?? 0;
      if (now - last < REDIRECT_COOLDOWN_MS) {
        return { circuitBroken: true };
      }
      this.lastRedirectAt.set(gwSessionId, now);
      return { redirectUrl: existing.pairingPathOrUrl };
    }

    const last = this.lastRedirectAt.get(gwSessionId) ?? 0;
    if (now - last < REDIRECT_COOLDOWN_MS) {
      return { circuitBroken: true };
    }

    const inflight = this.inflightWebMints.get(gwSessionId);
    if (inflight) {
      const url = await inflight;
      return { redirectUrl: url };
    }

    const mintPromise = (async () => {
      const epoch = this.revocationEpoch;
      const created = await this.createPairingCredential({
        label: `gw-web:${gwSessionId.slice(0, 8)}`,
        ttl: "2m",
        baseUrl: publicOrigin,
      });
      if (this.revocationEpoch !== epoch || this.revokingAllInProgress) {
        if (created.id) {
          void this.execRevokePairing(created.id).catch(() => undefined);
        }
        throw createRevocationInProgressError();
      }
      const grant: CachedPairingGrant = {
        ...(created.id ? { id: created.id } : {}),
        pairingPathOrUrl: created.redirectPath,
        expiresAtMs: Date.now() + WEB_PAIRING_TTL_MS,
      };
      this.pendingWebTokens.set(gwSessionId, grant);
      this.lastRedirectAt.set(gwSessionId, Date.now());
      return created.redirectPath;
    })();

    this.inflightWebMints.set(gwSessionId, mintPromise);
    try {
      const redirectUrl = await mintPromise;
      return { redirectUrl };
    } finally {
      if (this.inflightWebMints.get(gwSessionId) === mintPromise) {
        this.inflightWebMints.delete(gwSessionId);
      }
    }
  }

  /**
   * Ensures VNC T3 Desktop never accumulates duplicate sessions:
   * Returns `null` when an active `gw-vnc-desktop` session and saved environment file already exist,
   * so `DesktopSupervisor` launches `t3-code` directly with ZERO pairing issuance.
   */
  public async ensureVncDesktopPairingAppLink(
    loopbackUpstreamUrl: string,
  ): Promise<string | null> {
    return this.withMutationLock(async () => {
      const catalogPath = path.join(
        this.gatewayEnv.T3CODE_HOME,
        "userdata",
        "connection-catalog.json",
      );
      const savedEnvPath = path.join(
        this.gatewayEnv.T3CODE_HOME,
        "userdata",
        "saved-environments.json",
      );
      const hasSavedFile = (await fileExists(catalogPath)) || (await fileExists(savedEnvPath));
      const sessions = await this.listSessions();
      const activeDesktopSessions = sessions.filter((s) => s.label === VNC_DESKTOP_SESSION_LABEL);

      if (
        hasSavedFile &&
        activeDesktopSessions.length === 1 &&
        hasFullRelayConfigureScope(activeDesktopSessions[0]!)
      ) {
        return null;
      }

      // Deduplicate if multiple stale sessions exist or saved file was wiped
      for (const stale of activeDesktopSessions) {
        await this.execRevokeSession(stale.id).catch(() => undefined);
      }
      const pairings = await this.listPairings();
      for (const p of pairings) {
        if (p.label === VNC_DESKTOP_SESSION_LABEL) {
          await this.execRevokePairing(p.id).catch(() => undefined);
        }
      }

      const created = await this.createPairingCredential({
        label: VNC_DESKTOP_SESSION_LABEL,
        ttl: "10m",
        baseUrl: loopbackUpstreamUrl,
      });
      const fullUrl =
        created.fullUrl ?? `${loopbackUpstreamUrl.replace(/\/$/, "")}${created.redirectPath}`;
      return `t3code://pair?pairingUrl=${encodeURIComponent(fullUrl)}`;
    });
  }

  /**
   * Exchanges a freshly minted one-time pairing credential directly against loopback `/oauth/token`
   * (RFC 8693 form-urlencoded) so `DesktopSupervisor` can pre-seed an encrypted `connection-catalog.json`
   * before launching Electron — completely eliminating the interactive "Add the backend at ...?" modal.
   */
  public async bootstrapVncDesktopBearerSession(
    loopbackUpstreamUrl: string,
  ): Promise<
    | { readonly status: "reused" }
    | {
        readonly status: "minted";
        readonly environmentId: string;
        readonly label: string;
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly bearerToken: string;
      }
  > {
    return this.withMutationLock(async () => {
      const catalogPath = path.join(
        this.gatewayEnv.T3CODE_HOME,
        "userdata",
        "connection-catalog.json",
      );
      const savedEnvPath = path.join(
        this.gatewayEnv.T3CODE_HOME,
        "userdata",
        "saved-environments.json",
      );
      const hasSavedFile = (await fileExists(catalogPath)) || (await fileExists(savedEnvPath));
      const sessions = await this.listSessions();
      const activeDesktopSessions = sessions.filter((s) => s.label === VNC_DESKTOP_SESSION_LABEL);

      if (
        hasSavedFile &&
        activeDesktopSessions.length === 1 &&
        hasFullRelayConfigureScope(activeDesktopSessions[0]!)
      ) {
        return { status: "reused" };
      }

      for (const stale of activeDesktopSessions) {
        await this.execRevokeSession(stale.id).catch(() => undefined);
      }
      const pairings = await this.listPairings();
      for (const p of pairings) {
        if (p.label === VNC_DESKTOP_SESSION_LABEL) {
          await this.execRevokePairing(p.id).catch(() => undefined);
        }
      }

      const cleanHttpBase = loopbackUpstreamUrl.replace(/\/$/, "");
      const created = await this.createPairingCredential({
        label: VNC_DESKTOP_SESSION_LABEL,
        ttl: "10m",
        baseUrl: cleanHttpBase,
      });
      if (!created.rawToken) {
        throw new Error("Missing raw bootstrap token from `t3 auth pairing create`");
      }

      const descRes = await fetch(`${cleanHttpBase}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (!descRes.ok) {
        throw new Error(`Descriptor probe failed with HTTP ${descRes.status}`);
      }
      const desc = (await descRes.json()) as { environmentId?: string; label?: string };
      if (!desc.environmentId) {
        throw new Error("Descriptor missing environmentId");
      }

      const tokenForm = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: created.rawToken,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        client_label: VNC_DESKTOP_SESSION_LABEL,
        client_device_type: "desktop",
        client_os: "linux",
      });

      const tokenRes = await fetch(`${cleanHttpBase}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: tokenForm.toString(),
        signal: AbortSignal.timeout(8_000),
      });
      if (!tokenRes.ok) {
        throw new Error(`OAuth token exchange failed with HTTP ${tokenRes.status}`);
      }
      const tokenPayload = (await tokenRes.json()) as { access_token?: string };
      if (!tokenPayload.access_token) {
        throw new Error("OAuth token exchange response missing access_token");
      }

      const parsedBase = new URL(cleanHttpBase);
      const wsProtocol = parsedBase.protocol === "https:" ? "wss:" : "ws:";
      const wsBaseUrl = `${wsProtocol}//${parsedBase.host}${parsedBase.pathname === "/" ? "" : parsedBase.pathname}`;

      return {
        status: "minted",
        environmentId: desc.environmentId,
        label: desc.label || "Local Workspace",
        httpBaseUrl: cleanHttpBase,
        wsBaseUrl,
        bearerToken: tokenPayload.access_token,
      };
    });
  }

  /**
   * Idempotently returns an unexpired manual pairing link for mobile/external desktop QR scan,
   * revoking the previous unused token first when `forceRegenerate` is requested.
   */
  public async getOrCreateManualPairing(
    publicOrigin: string,
    forceRegenerate = false,
  ): Promise<{ url: string; expiresAtMs: number }> {
    if (this.revokingAllInProgress) {
      throw createRevocationInProgressError();
    }

    const now = Date.now();
    if (!forceRegenerate && this.cachedManualPairing && this.cachedManualPairing.expiresAtMs > now) {
      return {
        url: this.cachedManualPairing.pairingPathOrUrl,
        expiresAtMs: this.cachedManualPairing.expiresAtMs,
      };
    }

    if (!forceRegenerate && this.inflightManualMint) {
      const res = await this.inflightManualMint;
      return { url: res.pairingPathOrUrl, expiresAtMs: res.expiresAtMs };
    }

    const task = (async () => {
      const epoch = this.revocationEpoch;
      const activePairings = await this.listPairings();
      for (const p of activePairings) {
        if (p.label === MANUAL_PAIRING_LABEL) {
          await this.execRevokePairing(p.id).catch(() => undefined);
        }
      }
      if (this.revocationEpoch !== epoch || this.revokingAllInProgress) {
        throw createRevocationInProgressError();
      }

      const created = await this.createPairingCredential({
        label: MANUAL_PAIRING_LABEL,
        ttl: "15m",
        baseUrl: publicOrigin,
      });
      if (this.revocationEpoch !== epoch || this.revokingAllInProgress) {
        if (created.id) {
          void this.execRevokePairing(created.id).catch(() => undefined);
        }
        throw createRevocationInProgressError();
      }
      const fullUrl =
        created.fullUrl ?? `${publicOrigin.replace(/\/$/, "")}${created.redirectPath}`;
      const grant: CachedPairingGrant = {
        ...(created.id ? { id: created.id } : {}),
        pairingPathOrUrl: fullUrl,
        expiresAtMs: Date.now() + MANUAL_PAIRING_TTL_MS,
      };
      this.cachedManualPairing = grant;
      return grant;
    })();

    this.inflightManualMint = task;
    try {
      const grant = await task;
      return { url: grant.pairingPathOrUrl, expiresAtMs: grant.expiresAtMs };
    } finally {
      if (this.inflightManualMint === task) {
        this.inflightManualMint = null;
      }
    }
  }

  public async listSessionsStrict(): Promise<T3SessionRecord[]> {
    let res: { code: number; stdout: string; stderr: string };
    try {
      res = await this.execAuth([
        "session",
        "list",
        "--base-dir",
        this.gatewayEnv.T3CODE_HOME,
        "--json",
      ]);
    } catch (err) {
      const detail = err instanceof Error ? err.message.trim() : String(err).trim();
      throw createUpstreamUnavailableError(
        detail ? `Failed to list T3 sessions: ${detail}` : "Failed to list T3 sessions",
      );
    }

    if (res.code !== 0) {
      const detail = res.stderr.trim() || res.stdout.trim();
      throw createUpstreamUnavailableError(
        detail ? `Failed to list T3 sessions: ${detail}` : "Failed to list T3 sessions",
      );
    }

    const parsed = parseJsonFromCliStdout<unknown>(res.stdout);
    const items = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { sessions?: unknown }).sessions)
        ? (parsed as { sessions: unknown[] }).sessions
        : null;
    if (items === null) {
      throw createUpstreamUnavailableError(
        "Failed to parse JSON output from `t3 auth session list`.",
      );
    }

    const deduped: T3SessionRecord[] = [];
    const seenIds = new Set<string>();
    for (const item of items) {
      const normalized = normalizeSessionRecord(item);
      if (!normalized || seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      deduped.push(normalized);
    }

    return deduped.sort((a, b) => {
      const aOnline = a.connected === true ? 1 : 0;
      const bOnline = b.connected === true ? 1 : 0;
      if (aOnline !== bOnline) {
        return bOnline - aOnline;
      }
      const aMs = getSessionLastActivityMs(a);
      const bMs = getSessionLastActivityMs(b);
      if (aMs !== bMs) {
        if (aMs === null) return 1;
        if (bMs === null) return -1;
        return bMs - aMs;
      }
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });
  }

  public async listSessions(): Promise<T3SessionRecord[]> {
    return this.listSessionsStrict().catch(() => []);
  }

  public async listPairings(): Promise<T3PairingRecord[]> {
    try {
      const res = await this.execAuth([
        "pairing",
        "list",
        "--base-dir",
        this.gatewayEnv.T3CODE_HOME,
        "--json",
      ]);
      if (res.code !== 0) return [];
      const parsed = parseJsonFromCliStdout<unknown>(res.stdout);
      const items = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { pairings?: unknown }).pairings)
          ? (parsed as { pairings: unknown[] }).pairings
          : [];
      const deduped: T3PairingRecord[] = [];
      const seenIds = new Set<string>();
      for (const item of items) {
        const normalized = normalizePairingRecord(item);
        if (!normalized || seenIds.has(normalized.id)) continue;
        seenIds.add(normalized.id);
        deduped.push(normalized);
      }
      return deduped;
    } catch {
      return [];
    }
  }

  private async execRevokeSession(sessionId: string): Promise<boolean> {
    if (!isSafeSessionId(sessionId)) {
      return false;
    }
    const res = await this.execAuth([
      "session",
      "revoke",
      sessionId,
      "--base-dir",
      this.gatewayEnv.T3CODE_HOME,
    ]);
    return res.code === 0;
  }

  private async execRevokePairing(pairingId: string): Promise<boolean> {
    if (!isSafeSessionId(pairingId)) {
      return false;
    }
    const res = await this.execAuth([
      "pairing",
      "revoke",
      pairingId,
      "--base-dir",
      this.gatewayEnv.T3CODE_HOME,
    ]);
    return res.code === 0;
  }

  public async revokeSession(sessionId: string): Promise<boolean> {
    if (!isSafeSessionId(sessionId)) {
      return false;
    }
    return this.withMutationLock(() => this.execRevokeSession(sessionId));
  }

  public async revokePairing(pairingId: string): Promise<boolean> {
    if (!isSafeSessionId(pairingId)) {
      return false;
    }
    return this.withMutationLock(() => this.execRevokePairing(pairingId));
  }

  public async revokeSessionsBatch(
    sessionIds: readonly string[],
  ): Promise<RevokeSessionsResult> {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of sessionIds) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    return this.withMutationLock(async () => {
      const { revokedIds, failedIds } = await this.revokeIdsWithBoundedConcurrency(
        uniqueIds,
        REVOKE_MAX_CONCURRENCY,
      );
      const sessions = await this.listSessionsStrict();
      return {
        ok: failedIds.length === 0,
        revokedIds,
        failedIds,
        skippedCount: 0,
        remainingCount: 0,
        serverTimeMs: Date.now(),
        sessions,
      };
    });
  }

  public async pruneIdleSessions(options: {
    readonly idleDays: number;
    readonly includeCloudConnect?: boolean;
    readonly protectVncDesktop?: boolean;
    readonly maxBatch?: number;
    readonly timeBudgetMs?: number;
    readonly signal?: AbortSignal;
    readonly shouldContinue?: () => boolean;
    readonly strict?: boolean;
    readonly log?: (line: string) => void;
  }): Promise<RevokeSessionsResult> {
    if (this.pruningIdleSessions) {
      const err = new Error(
        "Another session cleanup operation is already in progress.",
      ) as Error & { statusCode: number; code: string };
      err.statusCode = 409;
      err.code = "SESSION_PRUNE_IN_PROGRESS";
      throw err;
    }

    const maxBatch = Math.max(1, Math.floor(options.maxBatch ?? DEFAULT_API_PRUNE_MAX_BATCH));
    const timeBudgetMs = options.timeBudgetMs ?? DEFAULT_API_PRUNE_TIME_BUDGET_MS;
    const strict = options.strict === true;

    this.pruningIdleSessions = true;
    try {
      return await this.withMutationLock(async () => {
        try {
          if (options.signal?.aborted || (options.shouldContinue && !options.shouldContinue())) {
            return {
              ok: true,
              revokedIds: [],
              failedIds: [],
              skippedCount: 0,
              remainingCount: 0,
              serverTimeMs: Date.now(),
              sessions: [],
            };
          }

          const sessions = strict ? await this.listSessionsStrict() : await this.listSessions();
          const { candidates, skippedOnlineCount, skippedProtectedCount } =
            selectIdleSessionsToPrune({
              sessions,
              idleDays: options.idleDays,
              nowMs: Date.now(),
              includeCloudConnect: options.includeCloudConnect ?? false,
              protectVncDesktop: options.protectVncDesktop ?? false,
            });
          const skippedCount = skippedOnlineCount + skippedProtectedCount;
          if (candidates.length === 0) {
            return {
              ok: true,
              revokedIds: [],
              failedIds: [],
              skippedCount,
              remainingCount: 0,
              serverTimeMs: Date.now(),
              sessions,
            };
          }

          const batchCandidates = candidates.slice(0, maxBatch);
          const deferredByBatchCount = Math.max(0, candidates.length - batchCandidates.length);

          const { revokedIds, failedIds, unattemptedCount } =
            await this.revokeIdsWithBoundedConcurrency(
              batchCandidates.map((c) => c.id),
              REVOKE_MAX_CONCURRENCY,
              {
                ...(timeBudgetMs > 0 ? { timeBudgetMs } : {}),
                ...(options.signal ? { signal: options.signal } : {}),
                ...(options.shouldContinue ? { shouldContinue: options.shouldContinue } : {}),
              },
            );
          const remainingCount = deferredByBatchCount + unattemptedCount;

          if (revokedIds.length > 0) {
            const remSuffix = remainingCount > 0 ? `, ${remainingCount} remaining` : "";
            options.log?.(
              `[auth-bridge] Pruned ${revokedIds.length} idle T3 session(s) inactive for >= ${options.idleDays}d (skipped ${skippedCount} online/protected${remSuffix}).`,
            );
          }

          let refreshedSessions: T3SessionRecord[];
          if (options.signal?.aborted) {
            const revokedSet = new Set(revokedIds);
            refreshedSessions = sessions.filter((s) => !revokedSet.has(s.id));
          } else {
            refreshedSessions = strict
              ? await this.listSessionsStrict()
              : await this.listSessions();
          }

          return {
            ok: failedIds.length === 0,
            revokedIds,
            failedIds,
            skippedCount,
            remainingCount,
            serverTimeMs: Date.now(),
            sessions: refreshedSessions,
          };
        } finally {
          this.pruningIdleSessions = false;
        }
      });
    } finally {
      this.pruningIdleSessions = false;
    }
  }

  public startSessionAutoPruneLoop(options?: {
    readonly initialDelayMs?: number;
    readonly intervalMs?: number;
    readonly shouldRun?: () => boolean;
    readonly log?: (line: string) => void;
  }): void {
    this.stopSessionAutoPruneLoop();
    this.autoPruneLoopStopped = false;
    this.autoPruneOptions = {
      ...(options?.shouldRun ? { shouldRun: options.shouldRun } : {}),
      ...(options?.log ? { log: options.log } : {}),
    };

    const initialTimer = setTimeout(() => {
      this.autoPruneInitialTimer = null;
      void this.runBackgroundAutoPrunePass();
    }, options?.initialDelayMs ?? AUTO_PRUNE_INITIAL_DELAY_MS);
    initialTimer.unref?.();
    this.autoPruneInitialTimer = initialTimer;

    const intervalTimer = setInterval(() => {
      if (!this.autoPruneIntervalTimer) return;
      void this.runBackgroundAutoPrunePass();
    }, options?.intervalMs ?? AUTO_PRUNE_INTERVAL_MS);
    intervalTimer.unref?.();
    this.autoPruneIntervalTimer = intervalTimer;
  }

  public stopSessionAutoPruneLoop(): void {
    this.autoPruneLoopStopped = true;
    this.autoPruneReschedule = false;
    this.pendingAutoPruneTriggerOptions = null;
    if (this.autoPruneInitialTimer) {
      clearTimeout(this.autoPruneInitialTimer);
      this.autoPruneInitialTimer = null;
    }
    if (this.autoPruneIntervalTimer) {
      clearInterval(this.autoPruneIntervalTimer);
      this.autoPruneIntervalTimer = null;
    }
    this.autoPruneAbort?.abort();
  }

  public triggerBackgroundAutoPrune(options?: AutoPruneRunnerOptions): void {
    if (this.autoPruneLoopStopped) {
      return;
    }
    const mergedOptions: AutoPruneRunnerOptions = {
      ...(options?.shouldRun
        ? { shouldRun: options.shouldRun }
        : this.autoPruneOptions.shouldRun
          ? { shouldRun: this.autoPruneOptions.shouldRun }
          : {}),
      ...(options?.log
        ? { log: options.log }
        : this.autoPruneOptions.log
          ? { log: this.autoPruneOptions.log }
          : {}),
    };
    if (this.autoPruneRunning) {
      this.autoPruneReschedule = true;
      this.pendingAutoPruneTriggerOptions = mergedOptions;
      return;
    }
    void this.runBackgroundAutoPrunePass(mergedOptions);
  }

  private async runBackgroundAutoPrunePass(
    overrideOptions?: AutoPruneRunnerOptions,
  ): Promise<void> {
    if (this.autoPruneRunning || this.autoPruneLoopStopped) {
      return;
    }
    this.autoPruneRunning = true;
    let activeOptions = overrideOptions ?? this.autoPruneOptions;

    try {
      let passCount = 0;
      do {
        this.autoPruneReschedule = false;
        passCount += 1;

        if (this.autoPruneLoopStopped) {
          break;
        }
        const days = this.configStore.get().sessionAutoPruneDays;
        if (days <= 0) {
          break;
        }
        if (activeOptions.shouldRun && !activeOptions.shouldRun()) {
          break;
        }

        if (this.pruningIdleSessions) {
          // Wait for an active non-loop prune (e.g. manual /prune-idle) to drain cleanly
          await this.mutationQueue.catch(() => undefined);
          if (this.autoPruneLoopStopped) break;
          if (this.configStore.get().sessionAutoPruneDays <= 0) break;
          if (activeOptions.shouldRun && !activeOptions.shouldRun()) break;
          if (this.pruningIdleSessions) break;
        }

        const effectiveDays = this.configStore.get().sessionAutoPruneDays;
        if (effectiveDays <= 0) {
          break;
        }

        const controller = new AbortController();
        this.autoPruneAbort = controller;
        let result: RevokeSessionsResult | null = null;
        try {
          result = await this.pruneIdleSessions({
            idleDays: effectiveDays,
            includeCloudConnect: false,
            protectVncDesktop: true,
            maxBatch: AUTO_PRUNE_MAX_BATCH,
            timeBudgetMs: AUTO_PRUNE_TIME_BUDGET_MS,
            signal: controller.signal,
            shouldContinue: () =>
              !controller.signal.aborted &&
              !this.autoPruneLoopStopped &&
              this.configStore.get().sessionAutoPruneDays > 0 &&
              (!activeOptions.shouldRun || activeOptions.shouldRun()),
            ...(activeOptions.log ? { log: activeOptions.log } : {}),
          });
        } catch {
          result = null;
        } finally {
          if (this.autoPruneAbort === controller) {
            this.autoPruneAbort = null;
          }
        }

        if (this.autoPruneReschedule) {
          if (this.pendingAutoPruneTriggerOptions) {
            activeOptions = this.pendingAutoPruneTriggerOptions;
            this.pendingAutoPruneTriggerOptions = null;
          }
          continue;
        }

        if (
          result &&
          (result.remainingCount ?? 0) > 0 &&
          result.revokedIds.length > 0 &&
          !controller.signal.aborted &&
          !this.autoPruneLoopStopped &&
          this.configStore.get().sessionAutoPruneDays > 0 &&
          (!activeOptions.shouldRun || activeOptions.shouldRun())
        ) {
          this.autoPruneReschedule = true;
        }
      } while (this.autoPruneReschedule && passCount < AUTO_PRUNE_MAX_CHAINED_PASSES);
    } finally {
      this.autoPruneReschedule = false;
      this.pendingAutoPruneTriggerOptions = null;
      this.autoPruneRunning = false;
    }
  }

  public async revokeAllTokensAndSessions(options?: {
    readonly log?: (line: string) => void;
  }): Promise<void> {
    this.revocationEpoch += 1;
    this.pendingWebTokens.clear();
    this.lastRedirectAt.clear();
    this.cachedManualPairing = null;
    this.autoPruneAbort?.abort();

    return this.withMutationLock(async () => {
      this.revokingAllInProgress = true;
      this.revocationEpoch += 1;
      this.pendingWebTokens.clear();
      this.lastRedirectAt.clear();
      this.cachedManualPairing = null;
      try {
        const [pairings, sessions] = await Promise.all([this.listPairings(), this.listSessions()]);
        const pairingResult = await this.revokeIdsWithBoundedConcurrency(
          pairings.map((p) => p.id),
          REVOKE_MAX_CONCURRENCY,
          { revokeFn: (id) => this.execRevokePairing(id) },
        );
        const sessionResult = await this.revokeIdsWithBoundedConcurrency(
          sessions.map((s) => s.id),
          REVOKE_MAX_CONCURRENCY,
          { revokeFn: (id) => this.execRevokeSession(id) },
        );
        if (pairingResult.failedIds.length > 0 || sessionResult.failedIds.length > 0) {
          const warnMsg = `[auth-bridge] Warning: revokeAllTokensAndSessions had partial failures (failedPairings=${pairingResult.failedIds.length}, failedSessions=${sessionResult.failedIds.length}).`;
          if (options?.log) {
            options.log(warnMsg);
          } else {
            console.warn(warnMsg);
          }
        }
      } finally {
        this.pendingWebTokens.clear();
        this.lastRedirectAt.clear();
        this.cachedManualPairing = null;
        this.revokingAllInProgress = false;
      }
    });
  }

  private async revokeIdsWithBoundedConcurrency(
    ids: readonly string[],
    maxConcurrency: number,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeBudgetMs?: number;
      readonly shouldContinue?: () => boolean;
      readonly revokeFn?: (id: string) => Promise<boolean>;
    },
  ): Promise<{
    readonly revokedIds: string[];
    readonly failedIds: string[];
    readonly unattemptedCount: number;
  }> {
    if (ids.length === 0) {
      return { revokedIds: [], failedIds: [], unattemptedCount: 0 };
    }
    const revokeFn = options?.revokeFn ?? ((id: string) => this.execRevokeSession(id));
    const deadlineMs =
      options?.timeBudgetMs !== undefined && options.timeBudgetMs > 0
        ? Date.now() + options.timeBudgetMs
        : null;
    const shouldStop = (): boolean => {
      if (options?.signal?.aborted) return true;
      if (deadlineMs !== null && Date.now() >= deadlineMs) return true;
      if (options?.shouldContinue && !options.shouldContinue()) return true;
      return false;
    };

    const outcomes = new Array<"revoked" | "failed" | "skipped">(ids.length).fill("skipped");
    let nextIndex = 0;
    const workerCount = Math.min(Math.max(1, maxConcurrency), ids.length);

    const runWorker = async (): Promise<void> => {
      while (true) {
        if (shouldStop()) return;
        const idx = nextIndex;
        if (idx >= ids.length) return;
        nextIndex += 1;
        const id = ids[idx]!;
        if (!isSafeSessionId(id)) {
          outcomes[idx] = "failed";
          continue;
        }
        try {
          outcomes[idx] = (await revokeFn(id)) ? "revoked" : "failed";
        } catch {
          outcomes[idx] = "failed";
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

    const revokedIds: string[] = [];
    const failedIds: string[] = [];
    let unattemptedCount = 0;
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      const outcome = outcomes[i];
      if (outcome === "revoked") {
        revokedIds.push(id);
      } else if (outcome === "failed") {
        failedIds.push(id);
      } else {
        unattemptedCount += 1;
      }
    }
    return { revokedIds, failedIds, unattemptedCount };
  }

  private async createPairingCredential(input: {
    readonly label: string;
    readonly ttl: string;
    readonly baseUrl: string;
  }): Promise<{ id?: string; redirectPath: string; fullUrl?: string; rawToken?: string }> {
    const scopeArgs = ALL_ADMIN_PAIRING_SCOPES.flatMap((s) => ["--scope", s]);
    const res = await this.execAuth([
      "pairing",
      "create",
      "--base-dir",
      this.gatewayEnv.T3CODE_HOME,
      "--label",
      input.label,
      "--ttl",
      input.ttl,
      "--base-url",
      input.baseUrl,
      ...scopeArgs,
      "--json",
    ]);
    if (res.code !== 0) {
      throw new Error(`Failed to create T3 pairing token: ${res.stderr || res.stdout}`);
    }

    const parsed = parseJsonFromCliStdout<Record<string, unknown>>(res.stdout);
    const id =
      (typeof parsed?.id === "string" && parsed.id) ||
      (typeof parsed?.pairingId === "string" && parsed.pairingId) ||
      (typeof parsed?.credentialId === "string" && parsed.credentialId) ||
      undefined;
    const rawUrl =
      (typeof parsed?.pairUrl === "string" && parsed.pairUrl) ||
      (typeof parsed?.url === "string" && parsed.url) ||
      (typeof parsed?.pairingUrl === "string" && parsed.pairingUrl) ||
      undefined;
    let rawToken =
      (typeof parsed?.credential === "string" && parsed.credential) ||
      (typeof parsed?.token === "string" && parsed.token) ||
      (typeof parsed?.secret === "string" && parsed.secret) ||
      undefined;

    if (rawUrl) {
      try {
        const u = new URL(rawUrl);
        if (!rawToken) {
          const hashParams = new URLSearchParams(u.hash.replace(/^#/, ""));
          rawToken =
            hashParams.get("token") ||
            u.searchParams.get("token") ||
            u.searchParams.get("pairingCode") ||
            undefined;
        }
        return {
          ...(id ? { id } : {}),
          redirectPath: `${u.pathname}${u.search}${u.hash}`,
          fullUrl: rawUrl,
          ...(rawToken ? { rawToken } : {}),
        };
      } catch {
        // Fallback below
      }
    }

    if (rawToken) {
      const redirectPath = `/pair#token=${encodeURIComponent(rawToken)}`;
      return {
        ...(id ? { id } : {}),
        redirectPath,
        fullUrl: `${input.baseUrl.replace(/\/$/, "")}${redirectPath}`,
        rawToken,
      };
    }

    throw new Error("Unexpected JSON response from `t3 auth pairing create`");
  }

  private async execAuth(
    subArgs: readonly string[],
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.customExecutor) {
      return this.customExecutor.runT3Auth(subArgs);
    }
    const bin = await resolveT3Binary(this.gatewayEnv);
    const cfg = this.configStore.get();
    return runWorkerCommand({
      command: bin,
      args: ["auth", ...subArgs],
      gatewayEnv: this.gatewayEnv,
      workerEnv: cfg.workerEnv,
      releaseBaseUrl: cfg.releaseBaseUrl,
      timeoutMs: 15_000,
    });
  }
}

function sanitizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeSessionRecord(raw: unknown): T3SessionRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = sanitizeOptionalString(obj.id) ?? sanitizeOptionalString(obj.sessionId);
  if (!id) return null;
  const rawClient =
    obj.client && typeof obj.client === "object"
      ? (obj.client as Record<string, unknown>)
      : undefined;
  const label =
    sanitizeOptionalString(obj.label) ?? sanitizeOptionalString(rawClient?.label);
  const subject = sanitizeOptionalString(obj.subject);
  const method = sanitizeOptionalString(obj.method);
  const scopes = Array.isArray(obj.scopes)
    ? obj.scopes.filter((s): s is string => typeof s === "string")
    : undefined;
  const connected = typeof obj.connected === "boolean" ? obj.connected : undefined;
  const createdAt =
    sanitizeOptionalString(obj.createdAt) ?? sanitizeOptionalString(obj.issuedAt);
  const lastConnectedAt =
    typeof obj.lastConnectedAt === "string"
      ? (sanitizeOptionalString(obj.lastConnectedAt) ?? null)
      : obj.lastConnectedAt === null
        ? null
        : undefined;
  const expiresAt = sanitizeOptionalString(obj.expiresAt);

  let client: T3SessionRecord["client"];
  if (rawClient) {
    const ipAddress = sanitizeOptionalString(rawClient.ipAddress);
    const deviceType = sanitizeOptionalString(rawClient.deviceType);
    const os = sanitizeOptionalString(rawClient.os);
    const browser = sanitizeOptionalString(rawClient.browser);
    if (ipAddress || deviceType || os || browser) {
      client = {
        ...(ipAddress ? { ipAddress } : {}),
        ...(deviceType ? { deviceType } : {}),
        ...(os ? { os } : {}),
        ...(browser ? { browser } : {}),
      };
    }
  }

  return {
    id,
    ...(label ? { label } : {}),
    ...(subject ? { subject } : {}),
    ...(method ? { method } : {}),
    ...(scopes ? { scopes } : {}),
    ...(connected !== undefined ? { connected } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(client ? { client } : {}),
  };
}

function normalizePairingRecord(raw: unknown): T3PairingRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id =
    sanitizeOptionalString(obj.id) ??
    sanitizeOptionalString(obj.pairingId) ??
    sanitizeOptionalString(obj.credentialId);
  if (!id) return null;
  const client =
    obj.client && typeof obj.client === "object"
      ? (obj.client as Record<string, unknown>)
      : undefined;
  const label =
    sanitizeOptionalString(obj.label) ?? sanitizeOptionalString(client?.label);
  const expiresAt = sanitizeOptionalString(obj.expiresAt);
  const token =
    sanitizeOptionalString(obj.token) ?? sanitizeOptionalString(obj.credential);
  const url =
    sanitizeOptionalString(obj.url) ??
    sanitizeOptionalString(obj.pairUrl) ??
    sanitizeOptionalString(obj.pairingUrl);
  return {
    id,
    ...(label ? { label } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(token ? { token } : {}),
    ...(url ? { url } : {}),
  };
}
