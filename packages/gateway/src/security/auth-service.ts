import * as crypto from "node:crypto";
import * as path from "node:path";
import { z } from "zod";
import { DEFAULT_TRUSTED_PROXY_CIDRS } from "@t3-docker/shared";
import { readJsonWithSchema, writeFileAtomic } from "../utils/atomic-fs.js";
import { resolveRealClientIp } from "./client-ip.js";

export const GATEWAY_SESSION_COOKIE = "t3gw_session";
const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days

const StoredCredentialsSchema = z.object({
  saltHex: z.string().min(16),
  hashHex: z.string().min(32),
  sessionSecretHex: z.string().min(64),
  sessionEpoch: z.number().int().nonnegative().default(1),
  updatedAt: z.string(),
});
type StoredCredentials = z.infer<typeof StoredCredentialsSchema>;

export interface VerifiedGatewaySession {
  readonly sessionId: string;
  readonly epoch: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

interface RateBucket {
  failures: number[];
  lockedUntil: number;
}

export class GatewayAuthService {
  private readonly credentialsPath: string;
  private credentials: StoredCredentials | null = null;
  private fallbackSessionSecretHex: string = crypto.randomBytes(32).toString("hex");
  private readonly rateBuckets = new Map<string, RateBucket>();

  public constructor(
    dataDir: string,
    private readonly maxFailures = 8,
    private readonly windowMs = 5 * 60_000,
    private readonly lockoutMs = 5 * 60_000,
  ) {
    this.credentialsPath = path.join(dataDir, "credentials.json");
  }

  public async init(secrets?: {
    readonly initialAuthToken?: string;
    readonly initialSessionSecret?: string;
  }): Promise<void> {
    if (secrets?.initialSessionSecret) {
      this.fallbackSessionSecretHex = crypto
        .createHash("sha256")
        .update(secrets.initialSessionSecret)
        .digest("hex");
    }

    const existing = await readJsonWithSchema(this.credentialsPath, StoredCredentialsSchema).catch(
      () => null,
    );
    if (existing) {
      this.credentials = existing;
    }

    if (secrets?.initialAuthToken) {
      await this.setPassword(secrets.initialAuthToken, false);
    }
  }

  public isSetupRequired(): boolean {
    return this.credentials === null;
  }

  public async setPassword(plainPassword: string, bumpEpoch: boolean): Promise<void> {
    const salt = crypto.randomBytes(16);
    const derived = await this.deriveScrypt(plainPassword, salt);
    const nextEpoch = bumpEpoch ? (this.credentials?.sessionEpoch ?? 1) + 1 : (this.credentials?.sessionEpoch ?? 1);
    const sessionSecretHex =
      this.credentials?.sessionSecretHex ?? this.fallbackSessionSecretHex;

    const next: StoredCredentials = {
      saltHex: salt.toString("hex"),
      hashHex: derived.toString("hex"),
      sessionSecretHex,
      sessionEpoch: nextEpoch,
      updatedAt: new Date().toISOString(),
    };
    this.credentials = next;
    await writeFileAtomic(this.credentialsPath, `${JSON.stringify(next, null, 2)}\n`, 0o600);
  }

  public async verifyPassword(plainPassword: string): Promise<boolean> {
    if (!this.credentials) return false;
    const salt = Buffer.from(this.credentials.saltHex, "hex");
    const expected = Buffer.from(this.credentials.hashHex, "hex");
    const actual = await this.deriveScrypt(plainPassword, salt);
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  }

  public issueSessionToken(): { token: string; session: VerifiedGatewaySession; maxAgeSeconds: number } {
    const epoch = this.credentials?.sessionEpoch ?? 1;
    const secret = this.credentials?.sessionSecretHex ?? this.fallbackSessionSecretHex;
    const now = Math.floor(Date.now() / 1000);
    const session: VerifiedGatewaySession = {
      sessionId: crypto.randomBytes(16).toString("hex"),
      epoch,
      issuedAt: now,
      expiresAt: now + SESSION_TTL_SECONDS,
    };
    const payloadB64 = Buffer.from(JSON.stringify(session), "utf8").toString("base64url");
    const sigB64 = crypto
      .createHmac("sha256", Buffer.from(secret, "hex"))
      .update(payloadB64)
      .digest("base64url");
    return {
      token: `${payloadB64}.${sigB64}`,
      session,
      maxAgeSeconds: SESSION_TTL_SECONDS,
    };
  }

  public verifySessionToken(rawToken: string | undefined): VerifiedGatewaySession | null {
    if (!rawToken || !this.credentials) return null;
    const dotIndex = rawToken.indexOf(".");
    if (dotIndex <= 0) return null;
    const payloadB64 = rawToken.slice(0, dotIndex);
    const sigB64 = rawToken.slice(dotIndex + 1);

    const expectedSig = crypto
      .createHmac("sha256", Buffer.from(this.credentials.sessionSecretHex, "hex"))
      .update(payloadB64)
      .digest();
    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(sigB64, "base64url");
    } catch {
      return null;
    }
    if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
      return null;
    }

    try {
      const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as VerifiedGatewaySession;
      const now = Math.floor(Date.now() / 1000);
      if (parsed.epoch !== this.credentials.sessionEpoch) return null;
      if (typeof parsed.expiresAt !== "number" || parsed.expiresAt <= now) return null;
      if (typeof parsed.sessionId !== "string" || parsed.sessionId.length < 8) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  public checkRateLimit(clientIp: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const bucket = this.rateBuckets.get(clientIp);
    if (!bucket) return { allowed: true, retryAfterSeconds: 0 };
    if (bucket.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((bucket.lockedUntil - now) / 1000)),
      };
    }
    bucket.failures = bucket.failures.filter((ts) => now - ts < this.windowMs);
    if (bucket.failures.length === 0) {
      this.rateBuckets.delete(clientIp);
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  public recordAuthAttempt(clientIp: string, success: boolean): void {
    if (success) {
      this.rateBuckets.delete(clientIp);
      return;
    }
    const now = Date.now();
    const bucket = this.rateBuckets.get(clientIp) ?? { failures: [], lockedUntil: 0 };
    bucket.failures = bucket.failures.filter((ts) => now - ts < this.windowMs);
    bucket.failures.push(now);
    if (bucket.failures.length >= this.maxFailures) {
      bucket.lockedUntil = now + this.lockoutMs;
    }
    this.rateBuckets.set(clientIp, bucket);
  }

  private deriveScrypt(password: string, salt: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      crypto.scrypt(password, salt, 64, { N: 16384, r: 8, p: 1 }, (err, key) => {
        if (err) reject(err);
        else resolve(key);
      });
    });
  }
}

export function resolveClientIp(
  remoteAddress: string | undefined,
  xffHeader: string | string[] | undefined,
  trustProxy: boolean,
): string {
  const resolved = resolveRealClientIp({
    remoteAddress,
    headers: xffHeader !== undefined ? { "x-forwarded-for": xffHeader } : {},
    trustProxy,
    clientIpHeader: "x-forwarded-for",
    trustedProxies: DEFAULT_TRUSTED_PROXY_CIDRS,
  });
  return resolved.ip || "unknown";
}

function normalizeHostForProtocol(rawHost: string, protocol: string): string {
  const lower = rawHost.trim().toLowerCase();
  if (protocol === "https:" && lower.endsWith(":443")) {
    return lower.slice(0, -4);
  }
  if (protocol === "http:" && lower.endsWith(":80")) {
    return lower.slice(0, -3);
  }
  return lower;
}

export function verifyWebSocketOrigin(input: {
  readonly originHeader: string | undefined;
  readonly hostHeader: string | undefined;
  readonly publicUrl?: string;
  readonly forwardedHost?: string | null | undefined;
}): boolean {
  if (!input.originHeader) return true;
  try {
    const originUrl = new URL(input.originHeader);
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") {
      return false;
    }
    const originHost = originUrl.host.toLowerCase();
    if (
      input.hostHeader &&
      originHost === normalizeHostForProtocol(input.hostHeader, originUrl.protocol)
    ) {
      return true;
    }
    if (
      input.forwardedHost &&
      originHost === normalizeHostForProtocol(input.forwardedHost, originUrl.protocol)
    ) {
      return true;
    }
    if (input.publicUrl) {
      const pub = new URL(input.publicUrl);
      if (
        (pub.protocol === "http:" || pub.protocol === "https:") &&
        originUrl.origin.toLowerCase() === pub.origin.toLowerCase()
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function verifyNativeClientWebSocketOrigin(params: {
  readonly originHeader?: string | undefined;
  readonly hostHeader?: string | undefined;
  readonly publicUrl?: string | undefined;
  readonly forwardedHost?: string | null | undefined;
}): { readonly allowed: boolean; readonly stripCookies: boolean } {
  // Unauthenticated WebSocket passthrough MUST ALWAYS strip cookies (even when Origin is
  // absent or same-origin) so ambient `t3_session_*` cookies can never authenticate a WS
  // session without a valid gateway cookie.
  if (!params.originHeader) {
    return { allowed: true, stripCookies: true };
  }

  if (
    verifyWebSocketOrigin({
      originHeader: params.originHeader,
      hostHeader: params.hostHeader,
      ...(params.publicUrl !== undefined ? { publicUrl: params.publicUrl } : {}),
      ...(params.forwardedHost !== undefined ? { forwardedHost: params.forwardedHost } : {}),
    })
  ) {
    return { allowed: true, stripCookies: true };
  }

  const trimmed = params.originHeader.trim();
  if (trimmed === "null") {
    return { allowed: true, stripCookies: true };
  }

  try {
    const originUrl = new URL(trimmed);
    const protocol = originUrl.protocol.toLowerCase();
    const hostname = originUrl.hostname.toLowerCase();

    // Official hosted T3 Web App
    if (protocol === "https:" && hostname === "app.t3.codes" && originUrl.port === "") {
      return { allowed: true, stripCookies: true };
    }

    // Electron / native app schemes (always strip cookies to block CSWSH)
    if (protocol === "t3code:" || protocol === "app:" || protocol === "file:") {
      return { allowed: true, stripCookies: true };
    }
    if (protocol === "capacitor:" && hostname === "localhost") {
      return { allowed: true, stripCookies: true };
    }

    // Localhost dev / Capacitor HTTP origins (always strip cookies)
    if (
      protocol === "http:" &&
      (hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "[::1]" ||
        hostname === "::1")
    ) {
      return { allowed: true, stripCookies: true };
    }

    return { allowed: false, stripCookies: true };
  } catch {
    return { allowed: false, stripCookies: true };
  }
}

/**
 * Strips `GATEWAY_SESSION_COOKIE` (`t3gw_session`) from an incoming HTTP Cookie header
 * so the privileged gateway admin session cookie is never forwarded to unprivileged
 * worker processes (`t3 serve` or `noVNC`).
 */
export function stripGatewaySessionCookie(
  cookieHeader: string | undefined,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (name === GATEWAY_SESSION_COOKIE) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}

const GUEST_ONLY_COOKIE_RE = /^t3_guest_[A-Za-z0-9_-]+=/;

/**
 * Allowlist-only cookie extractor for unauthenticated same-origin guest-sharing HTTP requests
 * (`allowGuestSharing`). Keeps ONLY cookies matching `t3_guest_*=` and strips `t3gw_session`,
 * `t3_session*`, and all other ambient cookies.
 */
export function filterGuestOnlyCookies(
  cookieHeader: string | undefined,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (GUEST_ONLY_COOKIE_RE.test(trimmed)) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/**
 * Allowlist-only cookie extractor for gateway -> loopback `t3 serve` API requests
 * (`/api/connect/*`). Forwards ONLY the native T3 session cookie (`t3_session*`)
 * and never forwards `t3gw_session` or unrelated cookies.
 */
export function extractUpstreamT3SessionCookies(
  cookieHeader: string | undefined,
  expectedCookieName?: string | null,
): string | undefined {
  if (!cookieHeader) return undefined;
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const name = trimmed.slice(0, eq).trim();
    if (name === GATEWAY_SESSION_COOKIE) continue;
    if (
      (expectedCookieName && name === expectedCookieName) ||
      name === "t3_session" ||
      name.startsWith("t3_session_")
    ) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join("; ") : undefined;
}
