import * as fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyMultipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import httpProxy from "http-proxy";
import { ZodError } from "zod";
import {
  GATEWAY_ASSETS_PREFIX,
  GATEWAY_INTERNAL_PREFIX,
  isLoopbackIp,
  isLoopbackOrPrivateBridgeIp,
  isTailnetOrCgnatIp,
  normalizeIpAddress,
  type ClientIpHeaderMode,
  type GatewayPersistedConfig,
} from "@t3-docker/shared";
import {
  GATEWAY_SESSION_COOKIE,
  filterGuestOnlyCookies,
  stripGatewaySessionCookie,
  verifyNativeClientWebSocketOrigin,
  verifyWebSocketOrigin,
} from "./security/auth-service.js";
import {
  evaluateIpAccessControl,
  firstHeaderValue,
  joinedHeaderValue,
  resolveRealClientIp,
} from "./security/client-ip.js";
import { registerGatewayApiRoutes, type GatewayServices } from "./routes/api-routes.js";
import { fileExists } from "./utils/atomic-fs.js";

function parseCookiesFromHeader(cookieHeader: string | undefined): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      // Ignore malformed percent-encoding instead of crashing the upgrade handler
      out[k] = v;
    }
  }
  return out;
}

function resolveConsoleDistDir(configuredDir: string): string {
  if (configuredDir) return path.resolve(configuredDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../console/dist");
}

function buildUpstreamStartingHtml(
  locale: "zh-CN" | "en-US",
  adminPath: string,
  showAdminLink = true,
): string {
  const isZh = locale === "zh-CN";
  const title = isZh ? "正在启动 T3 Code 服务…" : "Starting T3 Code Server…";
  const desc = isZh
    ? "核心引擎正在准备运行环境，就绪后将自动进入工作区。"
    : "The T3 Code backend is warming up and will open automatically once ready.";
  const btn = isZh ? "打开管理控制台" : "Open Admin Console";
  const actionHtml = showAdminLink ? `\n    <a href="${adminPath}">${btn}</a>` : "";

  return `<!DOCTYPE html>
<html lang="${locale}" class="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="2" />
  <title>${title}</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#fafafa;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif}
    .card{max-width:400px;padding:28px;border-radius:12px;background:#121215;border:1px solid rgba(255,255,255,0.08);text-align:center;box-shadow:0 16px 36px -18px rgba(0,0,0,0.8)}
    .dot{width:10px;height:10px;border-radius:50%;background:#3b82f6;display:inline-block;margin-bottom:14px;animation:p 1.4s infinite}
    @keyframes p{0%,100%{opacity:1}50%{opacity:.35}}
    h1{font-size:16px;font-weight:600;margin:0 0 8px}
    p{font-size:13px;color:#a1a1aa;line-height:1.5;margin:0 0 18px}
    a{display:inline-block;padding:7px 14px;font-size:12px;color:#e4e4e7;text-decoration:none;border:1px solid rgba(255,255,255,0.12);border-radius:8px}
    a:hover{background:rgba(255,255,255,0.05)}
  </style>
</head>
<body>
  <div class="card">
    <span class="dot"></span>
    <h1>${title}</h1>
    <p>${desc}</p>${actionHtml}
  </div>
</body>
</html>`;
}

// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_OR_DELIM_RE = /[\x00-\x1f\x7f\\#?]/;
const UNSAFE_ENCODED_SEQ_RE = /%(?:2f|5c|00|23|25)/i;
const STRICT_WEBHOOK_PATH_RE = /^\/api\/hooks\/[^/]+\/[^/]+$/;

function hasUnsafePathTraversal(rawPathname: string): boolean {
  if (
    !rawPathname.startsWith("/") ||
    rawPathname.includes("//") ||
    UNSAFE_CONTROL_OR_DELIM_RE.test(rawPathname) ||
    UNSAFE_ENCODED_SEQ_RE.test(rawPathname)
  ) {
    return true;
  }
  let decoded = rawPathname;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return true;
  }
  if (decoded.includes("//") || UNSAFE_CONTROL_OR_DELIM_RE.test(decoded)) {
    return true;
  }
  const segments = decoded.split("/");
  return segments.some((seg) => seg === ".." || seg === ".");
}

const NATIVE_CLIENT_WS_PATHS = new Set([
  "/ws",
  "/ws/voice",
  "/api/preview/tunnel",
  "/api/preview-stream/ws",
]);

const LOOPBACK_ACL_EXEMPT_PATHS = new Set([
  "/_t3gw/healthz",
  "/_t3gw/internal/desktop-wake",
  "/_t3gw/internal/desktop-launch",
]);

function isGuestSharingPath(pathname: string, method = "GET"): boolean {
  if (hasUnsafePathTraversal(pathname)) {
    return false;
  }
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const upperMethod = method.toUpperCase();
  const isGuestSubpath =
    (decoded.startsWith("/api/guest/") && decoded.length > "/api/guest/".length) ||
    (decoded.startsWith("/guest/") && decoded.length > "/guest/".length) ||
    (decoded.startsWith("/share/") && decoded.length > "/share/".length);
  if (isGuestSubpath) {
    return true;
  }
  // Allow read-only static Vite SPA bundles needed to render guest pages
  if (
    (upperMethod === "GET" || upperMethod === "HEAD") &&
    decoded.startsWith("/assets/") &&
    decoded.length > "/assets/".length
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether a request pathname may bypass the gateway cookie gate when
 * the administrator has explicitly enabled public webhooks, guest thread sharing,
 * external agent MCP OAuth 2.1 / Streamable HTTP passthrough, or native T3 client passthrough.
 * Always rejects path traversal, fragments (`#`), encoded slashes (`%2f`), double-encoding
 * (`%25*`), repeated slashes (`//`), and never matches gateway/admin/VNC routes.
 */
export function isPublicPassthroughPath(
  pathname: string,
  cfg: Pick<GatewayPersistedConfig, "allowPublicWebhooks" | "allowGuestSharing"> & {
    readonly allowExternalMcp?: GatewayPersistedConfig["allowExternalMcp"] | undefined;
    readonly allowNativeClientPassthrough?:
      | GatewayPersistedConfig["allowNativeClientPassthrough"]
      | undefined;
  },
  method = "GET",
): boolean {
  if (hasUnsafePathTraversal(pathname)) {
    return false;
  }

  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  const upperMethod = method.toUpperCase();

  if (cfg.allowPublicWebhooks) {
    // Upstream Scheduled Task webhook endpoint: /api/hooks/:hookId/:token
    if (
      STRICT_WEBHOOK_PATH_RE.test(decoded) &&
      ["GET", "POST", "PUT", "PATCH", "HEAD"].includes(upperMethod)
    ) {
      return true;
    }
  }

  if (cfg.allowGuestSharing && isGuestSharingPath(pathname, method)) {
    return true;
  }

  if (cfg.allowExternalMcp) {
    // Self-authenticated machine-to-machine OAuth 2.1 discovery & authorization entrypoint.
    // Human approval pages (`/connect-agent`, `/approve-agent`) and approval RPCs
    // (`/oauth/mcp/approval`, `/oauth/mcp/decision`, `/oauth/token`) remain behind `t3gw_session`.
    if (
      ["GET", "HEAD", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/.well-known/oauth-protected-resource" ||
        decoded === "/.well-known/oauth-protected-resource/mcp" ||
        decoded === "/.well-known/oauth-authorization-server" ||
        decoded === "/oauth/mcp/authorize")
    ) {
      return true;
    }

    if (
      ["POST", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/oauth/mcp/register" ||
        decoded === "/oauth/mcp/token" ||
        decoded === "/oauth/mcp/revoke")
    ) {
      return true;
    }

    if (
      ["GET", "POST", "DELETE", "HEAD", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/mcp" ||
        (decoded.startsWith("/mcp/up/") && decoded.length > "/mcp/up/".length))
    ) {
      return true;
    }
  }

  if (cfg.allowNativeClientPassthrough) {
    if (
      ["GET", "HEAD", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/.well-known/t3/environment" ||
        decoded === "/.well-known/oauth-protected-resource" ||
        decoded === "/.well-known/oauth-protected-resource/mcp" ||
        decoded === "/.well-known/oauth-authorization-server" ||
        decoded === "/oauth/mcp/authorize")
    ) {
      return true;
    }

    if (
      ["POST", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/oauth/token" ||
        decoded === "/oauth/mcp/register" ||
        decoded === "/oauth/mcp/approval" ||
        decoded === "/oauth/mcp/decision" ||
        decoded === "/oauth/mcp/token" ||
        decoded === "/oauth/mcp/revoke")
    ) {
      return true;
    }

    if (
      ["GET", "POST", "DELETE", "HEAD", "OPTIONS"].includes(upperMethod) &&
      (decoded === "/mcp" ||
        (decoded.startsWith("/mcp/up/") && decoded.length > "/mcp/up/".length))
    ) {
      return true;
    }

    const lowerDecoded = decoded.toLowerCase();
    if (
      ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(upperMethod) &&
      decoded.startsWith("/api/") &&
      decoded.length > "/api/".length &&
      lowerDecoded !== "/api/hooks" &&
      !lowerDecoded.startsWith("/api/hooks/") &&
      lowerDecoded !== "/api/guest" &&
      !lowerDecoded.startsWith("/api/guest/")
    ) {
      return true;
    }
  }

  return false;
}

export function isNativeClientWebSocketPath(pathname: string): boolean {
  if (hasUnsafePathTraversal(pathname)) {
    return false;
  }
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  return NATIVE_CLIENT_WS_PATHS.has(decoded);
}

function isValidPortSuffix(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535;
}

function extractHostnameFromHostHeader(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return "";
    const suffix = trimmed.slice(closeIdx + 1);
    if (suffix !== "" && (!suffix.startsWith(":") || !isValidPortSuffix(suffix.slice(1)))) {
      return "";
    }
    return trimmed.slice(1, closeIdx);
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon > 0 && firstColon === lastColon) {
    if (!isValidPortSuffix(trimmed.slice(firstColon + 1))) {
      return "";
    }
    return trimmed.slice(0, firstColon);
  }
  return trimmed;
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  const hostname = extractHostnameFromHostHeader(hostHeader);
  if (!hostname) return false;
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return true;
  }
  return isLoopbackIp(hostname);
}

function isDockerBridgeOrLoopback(ip: string): boolean {
  // Tailscale IPv6 (`fd7a:115c:a1e0::/48`) lies inside `fc00::/7` but is a remote Tailnet IP, not a Docker bridge.
  return isLoopbackOrPrivateBridgeIp(ip) && !isTailnetOrCgnatIp(ip);
}

export interface UpstreamT3ForwardedHeaders {
  readonly xForwardedFor: string | null;
  readonly xForwardedProto: "http" | "https";
  readonly xForwardedHost: string | null;
}

/**
 * Computes sanitized `X-Forwarded-*` headers for requests proxied to loopback `t3 serve` (`127.0.0.1:3773`).
 *
 * Why this matters for T3 Code >= 0.1.16 (2 GiB direct file attachments):
 * - Upstream `isDirectRouteRequest` checks `request.headers["x-forwarded-for"]?.split(",").at(-1)` when the
 *   TCP peer is `127.0.0.1`, allowing > 50 MB (up to 2 GiB) uploads only for loopback (`127.0.0.0/8`, `::1`)
 *   and Tailscale (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) while `cf-ray` is absent.
 * - Default `http-proxy` (`xfwd: true`) unconditionally appends the Docker bridge NAT IP (`172.17.0.1` /
 *   `192.168.65.1`), which both breaks 2 GiB uploads on `http://localhost:3080` AND overwrites `.at(-1)`
 *   behind Tailscale Serve (`100.x.y.z, 172.17.0.1` -> `172.17.0.1` -> HTTP 413).
 */
export function computeUpstreamT3ForwardedHeaders(input: {
  readonly remoteAddress: string | undefined;
  readonly headers: IncomingMessage["headers"];
  readonly trustProxy: boolean;
  readonly publicUrl?: string | undefined;
  readonly clientIpHeader?: ClientIpHeaderMode | undefined;
  readonly trustedProxies?: readonly string[] | undefined;
}): UpstreamT3ForwardedHeaders {
  const realClient = resolveRealClientIp({
    remoteAddress: input.remoteAddress,
    headers: input.headers,
    trustProxy: input.trustProxy,
    clientIpHeader: input.clientIpHeader,
    trustedProxies: input.trustedProxies,
  });
  const peerIp = realClient.peerIp;
  const hostHeader = firstHeaderValue(input.headers.host)?.trim() || undefined;
  let httpsPublicUrlHost: string | null = null;
  if (input.publicUrl) {
    try {
      const parsedPublicUrl = new URL(input.publicUrl);
      if (parsedPublicUrl.protocol === "https:" && parsedPublicUrl.host) {
        httpsPublicUrlHost = parsedPublicUrl.host.toLowerCase();
      }
    } catch {
      httpsPublicUrlHost = null;
    }
  }
  const rawCfConnectingIp = joinedHeaderValue(input.headers["cf-connecting-ip"]);
  const cfConnectingIp = rawCfConnectingIp
    ? normalizeIpAddress(
        rawCfConnectingIp
          .split(",")
          .map((token) => token.trim())
          .filter((token) => token.length > 0)
          .at(-1),
      )
    : null;
  const hasCloudflareTunnel =
    input.headers["cf-ray"] !== undefined || input.headers["cf-connecting-ip"] !== undefined;

  const nonDirectFallbackForPeer = (ip: string): string => {
    if (
      hasCloudflareTunnel &&
      cfConnectingIp !== null &&
      !isLoopbackIp(cfConnectingIp) &&
      !isTailnetOrCgnatIp(cfConnectingIp)
    ) {
      return cfConnectingIp;
    }
    // Under `--network=host`, a local reverse proxy / tunnel connecting from `127.0.0.1` with a
    // non-loopback `Host` (e.g. `t3.example.com`) must not emit `X-Forwarded-For: 127.0.0.1`,
    // which upstream `isDirectRouteRequest` (host-agnostic) would misclassify as direct loopback.
    // Also fail-closed to `0.0.0.0` when `ip` is empty (missing/unparseable peer socket).
    return !ip || isLoopbackIp(ip) ? "0.0.0.0" : ip;
  };

  // When trustProxy is off OR the TCP peer is not a trusted proxy, ignore all forwarded headers.
  if (!input.trustProxy || !realClient.trustedPeer) {
    const isDockerHostLoopback =
      !hasCloudflareTunnel &&
      isLoopbackHostHeader(hostHeader) &&
      isDockerBridgeOrLoopback(peerIp);
    const effectiveHost = (hostHeader ?? "").toLowerCase().replace(/:443$/, "");
    const xForwardedProto: "http" | "https" =
      httpsPublicUrlHost !== null && httpsPublicUrlHost === effectiveHost ? "https" : "http";
    return {
      xForwardedFor: isDockerHostLoopback ? null : nonDirectFallbackForPeer(peerIp),
      xForwardedProto,
      xForwardedHost: hostHeader ?? null,
    };
  }

  const rawForwardedHost = realClient.xForwardedHost;
  const forwardedHost = rawForwardedHost || hostHeader || null;
  const effectiveHost = (forwardedHost ?? hostHeader ?? "").toLowerCase().replace(/:443$/, "");
  const xForwardedProto: "http" | "https" =
    realClient.xForwardedProto === "https" ||
    (httpsPublicUrlHost !== null && httpsPublicUrlHost === effectiveHost)
      ? "https"
      : "http";

  const hasConsistentLoopbackHost =
    isLoopbackHostHeader(hostHeader) &&
    (!rawForwardedHost || isLoopbackHostHeader(rawForwardedHost));

  const mode: ClientIpHeaderMode = input.clientIpHeader ?? "auto";
  const hasExplicitTrustedProxies =
    input.trustedProxies !== undefined && input.trustedProxies.length > 0;
  const isExplicitSingleIpMode =
    mode === "cf-connecting-ip" || mode === "true-client-ip" || mode === "x-real-ip";

  let candidateChain: string[] = [];
  if (
    isExplicitSingleIpMode &&
    (realClient.source === "cf-connecting-ip" ||
      realClient.source === "true-client-ip" ||
      realClient.source === "x-real-ip")
  ) {
    candidateChain = [realClient.ip];
  } else if (hasExplicitTrustedProxies && realClient.source !== "socket") {
    candidateChain = [realClient.ip];
  } else if (realClient.xffChain.length > 0) {
    candidateChain = [...realClient.xffChain];
  } else if (realClient.source === "x-real-ip") {
    candidateChain = [realClient.ip];
  }

  if (candidateChain.length > 0) {
    const isLocalLoopbackChain =
      !hasCloudflareTunnel &&
      !realClient.malformedHeader &&
      hasConsistentLoopbackHost &&
      candidateChain.every((ip) => isDockerBridgeOrLoopback(ip));
    if (isLocalLoopbackChain) {
      return {
        xForwardedFor: null,
        xForwardedProto,
        xForwardedHost: forwardedHost,
      };
    }
    const lastIdx = candidateChain.length - 1;
    const rightmost = candidateChain[lastIdx]!;
    if (isLoopbackIp(rightmost) && (!hasConsistentLoopbackHost || hasCloudflareTunnel)) {
      candidateChain[lastIdx] = nonDirectFallbackForPeer(rightmost);
    }
    return {
      xForwardedFor: candidateChain.join(", "),
      xForwardedProto,
      xForwardedHost: forwardedHost,
    };
  }

  const isDirectFallbackLoopback =
    !hasCloudflareTunnel &&
    !realClient.malformedHeader &&
    hasConsistentLoopbackHost &&
    isDockerBridgeOrLoopback(peerIp);

  return {
    xForwardedFor: isDirectFallbackLoopback ? null : nonDirectFallbackForPeer(peerIp),
    xForwardedProto,
    xForwardedHost: forwardedHost,
  };
}

export async function buildGatewayApp(services: GatewayServices): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024 * 512, // 512 MiB for snapshot archive uploads
    keepAliveTimeout: 95_000, // Match upstream T3 Code (> Tailscale Serve / Cloudflare 90s idle reuse)
    requestTimeout: 0, // Do not time out multi-GiB streaming attachment uploads or SSE streams
    connectionTimeout: 0,
  });
  app.server.headersTimeout = 100_000;

  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, {
    limits: {
      fileSize: 1024 * 1024 * 512,
      files: 1,
    },
  });

  app.setErrorHandler((error: unknown, _req, reply) => {
    if (error instanceof ZodError) {
      const firstIssue = error.issues[0]?.message ?? "Validation error";
      return reply.code(400).send({
        ok: false,
        code: "VALIDATION_ERROR",
        error: firstIssue,
        issues: error.issues,
      });
    }
    const statusCode =
      error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : 500;
    const code =
      error && typeof error === "object" && "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    const activeTaskId =
      error &&
      typeof error === "object" &&
      "activeTaskId" in error &&
      typeof error.activeTaskId === "string"
        ? error.activeTaskId
        : undefined;
    const errMessage = error instanceof Error ? error.message : "Internal server error";
    return reply.code(statusCode >= 400 ? statusCode : 500).send({
      ok: false,
      ...(code ? { code } : {}),
      ...(activeTaskId ? { activeTaskId } : {}),
      error: errMessage,
    });
  });

  const consoleDistDir = resolveConsoleDistDir(services.gatewayEnv.CONSOLE_DIST_DIR);
  const assetsDir = path.join(consoleDistDir, "assets");
  if (await fileExists(assetsDir)) {
    await app.register(fastifyStatic, {
      root: assetsDir,
      prefix: `${GATEWAY_ASSETS_PREFIX}/`,
      decorateReply: false,
      immutable: true,
      maxAge: "30d",
    });
  }

  const { sseTracker, taskManager } = registerGatewayApiRoutes(app, services);

  type ProxyCookieMode = "strip-all" | "guest-only" | "strip-gateway-only";
  interface PrecomputedProxyHeaders {
    readonly cookie: string | undefined;
    readonly removeXRealIp: boolean;
    readonly xForwardedFor: string | null;
    readonly xForwardedProto: "http" | "https";
    readonly xForwardedHost: string | null;
  }

  const authenticatedGatewayRequests = new WeakSet<IncomingMessage>();
  const precomputedProxyHeaders = new WeakMap<IncomingMessage, PrecomputedProxyHeaders>();

  // Bounded per-IP ACL rejection log rate limiter (max 1024 entries, 30s window)
  // so scanner bursts cannot flood the 2000-line supervisor log ring buffer.
  const ACL_LOG_WINDOW_MS = 30_000;
  const ACL_LOG_MAX_ENTRIES = 1024;
  const aclLogBuckets = new Map<string, { lastLoggedAt: number; suppressed: number }>();
  const logAclBlock = (ipKey: string, message: string): void => {
    const now = Date.now();
    const existing = aclLogBuckets.get(ipKey);
    if (existing) {
      if (now - existing.lastLoggedAt < ACL_LOG_WINDOW_MS) {
        existing.suppressed += 1;
        return;
      }
      const suppressedCount = existing.suppressed;
      existing.lastLoggedAt = now;
      existing.suppressed = 0;
      aclLogBuckets.delete(ipKey);
      aclLogBuckets.set(ipKey, existing);
      const suffix = suppressedCount > 0 ? ` (suppressed ${suppressedCount} repeats)` : "";
      services.supervisor.logs.push("system", `${message}${suffix}`);
      return;
    }

    if (aclLogBuckets.size >= ACL_LOG_MAX_ENTRIES) {
      for (const [k, v] of aclLogBuckets) {
        if (now - v.lastLoggedAt >= ACL_LOG_WINDOW_MS) {
          aclLogBuckets.delete(k);
        }
        if (aclLogBuckets.size < ACL_LOG_MAX_ENTRIES) break;
      }
      if (aclLogBuckets.size >= ACL_LOG_MAX_ENTRIES) {
        const oldestKey = aclLogBuckets.keys().next().value;
        if (oldestKey !== undefined) {
          aclLogBuckets.delete(oldestKey);
        }
      }
    }

    aclLogBuckets.set(ipKey, { lastLoggedAt: now, suppressed: 0 });
    services.supervisor.logs.push("system", message);
  };

  /**
   * Synchronously sanitizes `Cookie`, `Forwarded`, `X-Real-IP`, and `X-Forwarded-*`
   * directly on `rawReq.headers` BEFORE `http-proxy` builds `outgoing.headers`.
   *
   * Critical defense against `http-proxy@1.18.1` skipping the `proxyReq` event when
   * `Expect: 100-continue` is present, and against `rawReq.socket?.remoteAddress`
   * turning `undefined` after async socket teardown.
   */
  const sanitizeProxyHeadersInPlace = (
    rawReq: IncomingMessage,
    mode: "t3" | "vnc",
    options: {
      readonly cfg: GatewayPersistedConfig;
      readonly capturedRemoteAddress: string | undefined;
      readonly cookieMode: ProxyCookieMode;
    },
  ): void => {
    const rawCookieHeader = rawReq.headers.cookie;
    const rawCookieStr = Array.isArray(rawCookieHeader)
      ? rawCookieHeader.join("; ")
      : rawCookieHeader;

    let nextCookie: string | undefined;
    if (mode === "vnc" || options.cookieMode === "strip-all") {
      nextCookie = undefined;
    } else if (options.cookieMode === "guest-only") {
      nextCookie = filterGuestOnlyCookies(rawCookieStr);
    } else {
      nextCookie = stripGatewaySessionCookie(rawCookieStr);
    }

    const realClient = resolveRealClientIp({
      remoteAddress: options.capturedRemoteAddress,
      headers: rawReq.headers,
      trustProxy: options.cfg.trustProxy,
      clientIpHeader: options.cfg.clientIpHeader,
      trustedProxies: options.cfg.trustedProxies,
    });

    let precomputed: PrecomputedProxyHeaders;
    if (mode === "t3") {
      const fwd = computeUpstreamT3ForwardedHeaders({
        remoteAddress: options.capturedRemoteAddress,
        headers: rawReq.headers,
        trustProxy: options.cfg.trustProxy,
        publicUrl: options.cfg.publicUrl,
        clientIpHeader: options.cfg.clientIpHeader,
        trustedProxies: options.cfg.trustedProxies,
      });
      precomputed = {
        cookie: nextCookie,
        removeXRealIp: !options.cfg.trustProxy || !realClient.trustedPeer || realClient.malformedHeader,
        xForwardedFor: fwd.xForwardedFor,
        xForwardedProto: fwd.xForwardedProto,
        xForwardedHost: fwd.xForwardedHost,
      };
    } else {
      precomputed = {
        cookie: undefined,
        removeXRealIp: true,
        xForwardedFor: realClient.ip || null,
        xForwardedProto: realClient.xForwardedProto ?? "http",
        xForwardedHost:
          realClient.xForwardedHost ?? firstHeaderValue(rawReq.headers.host)?.trim() ?? null,
      };
    }

    precomputedProxyHeaders.set(rawReq, precomputed);

    if (precomputed.cookie) {
      rawReq.headers.cookie = precomputed.cookie;
    } else {
      delete rawReq.headers.cookie;
    }
    delete rawReq.headers.forwarded;
    if (precomputed.removeXRealIp) {
      delete rawReq.headers["x-real-ip"];
    }
    if (precomputed.xForwardedFor !== null) {
      rawReq.headers["x-forwarded-for"] = precomputed.xForwardedFor;
    } else {
      delete rawReq.headers["x-forwarded-for"];
    }
    rawReq.headers["x-forwarded-proto"] = precomputed.xForwardedProto;
    if (precomputed.xForwardedHost !== null) {
      rawReq.headers["x-forwarded-host"] = precomputed.xForwardedHost;
    } else {
      delete rawReq.headers["x-forwarded-host"];
    }
  };

  const t3Proxy = httpProxy.createProxyServer({
    target: services.supervisor.upstreamUrl,
    ws: true,
    xfwd: false,
  });

  const vncProxy = httpProxy.createProxyServer({
    target: services.desktopSupervisor.novncUpstreamUrl,
    ws: true,
    xfwd: false,
  });

  // Secondary belt-and-suspenders enforcement using the precomputed WeakMap snapshot
  // (never re-reads mutated `rawReq.headers`, remains 100% idempotent).
  const applyPrecomputedProxyHeaders = (
    proxyReq: {
      getHeader: (name: string) => unknown;
      setHeader: (name: string, value: string) => void;
      removeHeader: (name: string) => void;
    },
    rawReq: IncomingMessage,
  ) => {
    const precomputed = precomputedProxyHeaders.get(rawReq);
    if (precomputed) {
      if (precomputed.cookie) {
        proxyReq.setHeader("cookie", precomputed.cookie);
      } else {
        proxyReq.removeHeader("cookie");
      }
      proxyReq.removeHeader("forwarded");
      if (precomputed.removeXRealIp) {
        proxyReq.removeHeader("x-real-ip");
      }
      if (precomputed.xForwardedFor !== null) {
        proxyReq.setHeader("x-forwarded-for", precomputed.xForwardedFor);
      } else {
        proxyReq.removeHeader("x-forwarded-for");
      }
      proxyReq.setHeader("x-forwarded-proto", precomputed.xForwardedProto);
      if (precomputed.xForwardedHost !== null) {
        proxyReq.setHeader("x-forwarded-host", precomputed.xForwardedHost);
      } else {
        proxyReq.removeHeader("x-forwarded-host");
      }
      return;
    }

    const rawCookie = proxyReq.getHeader("cookie");
    const cookieStr = Array.isArray(rawCookie)
      ? rawCookie.join("; ")
      : typeof rawCookie === "string"
        ? rawCookie
        : undefined;
    const filteredCookie = stripGatewaySessionCookie(cookieStr);
    if (filteredCookie) {
      proxyReq.setHeader("cookie", filteredCookie);
    } else {
      proxyReq.removeHeader("cookie");
    }
  };
  t3Proxy.on("proxyReq", applyPrecomputedProxyHeaders);
  t3Proxy.on("proxyReqWs", applyPrecomputedProxyHeaders);
  vncProxy.on("proxyReq", applyPrecomputedProxyHeaders);
  vncProxy.on("proxyReqWs", applyPrecomputedProxyHeaders);

  t3Proxy.on("error", (_err, req, res) => {
    if (res && "writeHead" in res && !res.headersSent) {
      const acceptsHtml = (req?.headers?.accept ?? "").includes("text/html");
      if (!acceptsHtml) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "T3 Code upstream not ready yet." }));
        return;
      }
      const cfg = services.configStore.get();
      const hasGwSession = req ? authenticatedGatewayRequests.has(req) : false;
      const html = buildUpstreamStartingHtml(cfg.locale, cfg.adminPath, hasGwSession);
      res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
    } else if (res && "destroy" in res && typeof res.destroy === "function") {
      res.destroy();
    }
  });

  vncProxy.on("error", (_err, _req, res) => {
    if (res && "writeHead" in res && !res.headersSent) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Desktop VNC upstream not ready yet." }));
    } else if (res && "destroy" in res && typeof res.destroy === "function") {
      res.destroy();
    }
  });

  const serveConsoleIndexHtml = async (reply: import("fastify").FastifyReply) => {
    const indexPath = path.join(consoleDistDir, "index.html");
    if (await fileExists(indexPath)) {
      const html = await fs.readFile(indexPath, "utf8");
      return reply
        .header("Cache-Control", "no-store")
        .type("text/html; charset=utf-8")
        .send(html);
    }
    return reply
      .type("text/html; charset=utf-8")
      .send("<!doctype html><html><body><h1>T3 Gateway Console (build console first)</h1></body></html>");
  };

  // Dispatch adminPath, vncPath, and T3 Code upstream in `onRequest` BEFORE Fastify parses `req.raw`
  // so POST/PUT bodies (`/api/auth/*`, `/oauth/token`, `/mcp`, uploads) stream intact to `t3Proxy`.
  app.addHook("onRequest", async (req, reply) => {
    const capturedRemoteAddress = req.raw.socket?.remoteAddress;
    const rawUrl = req.raw.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";
    const cfg = services.configStore.get();

    const realClient = resolveRealClientIp({
      remoteAddress: capturedRemoteAddress,
      headers: req.headers,
      trustProxy: cfg.trustProxy,
      clientIpHeader: cfg.clientIpHeader,
      trustedProxies: cfg.trustedProxies,
    });
    const gwSession = services.authService.verifySessionToken(req.cookies[GATEWAY_SESSION_COOKIE]);
    const setupRequired = services.authService.isSetupRequired();

    const isGatewayInternal =
      pathname === GATEWAY_INTERNAL_PREFIX || pathname.startsWith(`${GATEWAY_INTERNAL_PREFIX}/`);
    const isAdminRoute =
      pathname === cfg.adminPath || pathname.startsWith(`${cfg.adminPath}/`);
    const allowPassthrough =
      !isGatewayInternal &&
      !isAdminRoute &&
      !setupRequired &&
      isPublicPassthroughPath(pathname, cfg, req.method);

    // 0. Gateway IP Access Control (genuine direct loopback healthz & internal desktop hooks are exempt)
    const isLoopbackExempt =
      LOOPBACK_ACL_EXEMPT_PATHS.has(pathname) &&
      isLoopbackIp(realClient.peerIp) &&
      isLoopbackIp(realClient.ip) &&
      !realClient.hasProxyHeaders &&
      !realClient.malformedHeader;
    if (!isLoopbackExempt) {
      const acl = evaluateIpAccessControl({
        resolvedIp: realClient.ip,
        peerIp: realClient.peerIp,
        source: realClient.source,
        hasProxyHeaders: realClient.hasProxyHeaders,
        malformedHeader: realClient.malformedHeader,
        config: cfg.ipAccessControl,
        isAuthenticatedGatewaySession: gwSession !== null,
        isPassthroughRoute: allowPassthrough,
      });
      if (!acl.allowed) {
        const displayIp = realClient.ip || "unknown";
        const displayPeer = realClient.peerIp || "unknown";
        logAclBlock(
          displayIp,
          `[security] Blocked HTTP ${req.method} ${pathname} from ${displayIp} (peer=${displayPeer}, reason=${acl.reason})`,
        );
        return reply.code(403).send({
          ok: false,
          code: "IP_ACCESS_DENIED",
          error: "Access denied by gateway IP policy.",
        });
      }
    }

    // 1. Let Fastify handle internal `/_t3gw/*` routes & static assets normally
    if (isGatewayInternal) {
      return;
    }

    // 2. Dynamic Admin Console SPA (`adminPath` & subroutes)
    if (isAdminRoute) {
      return serveConsoleIndexHtml(reply);
    }

    // 3. Enforce Gateway Setup / Authentication Gate before VNC or T3 WebUI
    // Optional opt-in passthrough for upstream self-authenticated public routes
    // (Scheduled Task Webhooks `/api/hooks/:hookId/:token`, Guest Sharing `/api/guest/*`,
    // External Agent MCP OAuth 2.1 `/mcp`, `/oauth/mcp/*`, and Native T3 Client Passthrough),
    // only active after initial gateway setup is completed.
    const acceptsHtml = (req.headers.accept ?? "").includes("text/html");

    if (setupRequired || (!gwSession && !allowPassthrough)) {
      if (req.method === "GET" && acceptsHtml) {
        return reply.redirect(`${cfg.adminPath}?next=${encodeURIComponent(rawUrl)}`);
      }
      return reply.code(401).send({ ok: false, code: "UNAUTHORIZED", error: "Gateway authentication required." });
    }

    if (gwSession) {
      authenticatedGatewayRequests.add(req.raw);
    }

    // Determine cookie sanitization mode before proxying:
    // - Authenticated gateway session: strip only `t3gw_session`, preserve upstream T3 cookies.
    // - Unauthenticated same-origin guest-sharing route: allow ONLY `t3_guest_*` cookies.
    // - ALL other unauthenticated passthrough routes: strip ALL cookies unconditionally
    //   (prevents stale/ambient `t3_session_*` cookies from bypassing gateway auth!).
    let cookieMode: ProxyCookieMode = "strip-gateway-only";
    if (!gwSession && allowPassthrough) {
      const secFetchSite = firstHeaderValue(req.headers["sec-fetch-site"])?.trim().toLowerCase();
      const isCrossOrSameSite = secFetchSite === "cross-site" || secFetchSite === "same-site";
      const originMatchesSameOrigin =
        !req.headers.origin ||
        verifyWebSocketOrigin({
          originHeader: req.headers.origin,
          hostHeader: req.headers.host,
          ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
          forwardedHost: realClient.xForwardedHost,
        });
      const isSameOriginGuestRoute =
        cfg.allowGuestSharing &&
        isGuestSharingPath(pathname, req.method) &&
        !isCrossOrSameSite &&
        originMatchesSameOrigin;
      cookieMode = isSameOriginGuestRoute ? "guest-only" : "strip-all";
    }

    // 4. Dynamic On-Demand VNC Desktop (`vncPath`) — never bypassed by passthrough
    if (gwSession && (pathname === cfg.vncPath || pathname.startsWith(`${cfg.vncPath}/`))) {
      if (!services.desktopSupervisor.supported) {
        return reply.code(404).send({
          ok: false,
          code: "CAPABILITY_UNAVAILABLE",
          error: "Virtual desktop is not included in the headless image.",
        });
      }

      if (services.desktopSupervisor.getState() !== "running") {
        const supState = services.supervisor.getState();
        if (supState !== "updating" && supState !== "maintenance") {
          void services.desktopSupervisor.start().catch(() => undefined);
        }
        return serveConsoleIndexHtml(reply);
      }

      services.desktopSupervisor.touchActivity();
      if (pathname === cfg.vncPath || pathname === `${cfg.vncPath}/`) {
        const cleanPrefix = cfg.vncPath.slice(1);
        return reply.redirect(
          `${cfg.vncPath}/vnc.html?autoconnect=true&resize=scale&path=${encodeURIComponent(`${cleanPrefix}/websockify`)}`,
        );
      }

      reply.hijack();
      req.raw.url = rawUrl.slice(cfg.vncPath.length) || "/";
      sanitizeProxyHeadersInPlace(req.raw, "vnc", {
        cfg,
        capturedRemoteAddress,
        cookieMode: "strip-all",
      });
      vncProxy.web(req.raw, reply.raw);
      return;
    }

    // 5. T3 Code WebUI upstream readiness & idempotent zero-duplicate pairing bridge
    if (services.supervisor.getState() !== "healthy") {
      if (req.method === "GET" && acceptsHtml) {
        return reply
          .code(503)
          .type("text/html; charset=utf-8")
          .send(buildUpstreamStartingHtml(cfg.locale, cfg.adminPath, gwSession !== null));
      }
    } else if (
      gwSession &&
      req.method === "GET" &&
      pathname === "/" &&
      acceptsHtml &&
      !services.authBridge.hasNativeT3SessionCookie(
        req.headers.cookie,
        services.supervisor.getSessionCookieName(),
      )
    ) {
      const proto = realClient.xForwardedProto ?? "http";
      const host =
        realClient.xForwardedHost ??
        firstHeaderValue(req.headers.host)?.trim() ??
        `localhost:${services.gatewayEnv.PROXY_PORT}`;
      const publicOrigin = cfg.publicUrl ? cfg.publicUrl.replace(/\/$/, "") : `${proto}://${host}`;

      const bridgeRes = await services.authBridge
        .getOrMintWebPairingRedirect(gwSession.sessionId, publicOrigin)
        .catch(() => null);
      if (bridgeRes && "redirectUrl" in bridgeRes) {
        return reply.redirect(bridgeRes.redirectUrl);
      }
    }

    reply.hijack();
    sanitizeProxyHeadersInPlace(req.raw, "t3", {
      cfg,
      capturedRemoteAddress,
      cookieMode,
    });
    t3Proxy.web(req.raw, reply.raw);
  });

  app.setNotFoundHandler(async (_req, reply) => {
    return reply.code(404).send({ ok: false, error: "Not found" });
  });

  // Raw HTTP Server Upgrade handler for both VNC Websockify & T3 Code WebUI WebSockets
  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const capturedRemoteAddress = req.socket?.remoteAddress;
    const cfg = services.configStore.get();
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";

    const realClient = resolveRealClientIp({
      remoteAddress: capturedRemoteAddress,
      headers: req.headers,
      trustProxy: cfg.trustProxy,
      clientIpHeader: cfg.clientIpHeader,
      trustedProxies: cfg.trustedProxies,
    });

    const cookies = parseCookiesFromHeader(req.headers.cookie);
    const gwSession = services.authService.verifySessionToken(cookies[GATEWAY_SESSION_COOKIE]);
    const setupRequired = services.authService.isSetupRequired();
    const isVncRoute = pathname === cfg.vncPath || pathname.startsWith(`${cfg.vncPath}/`);
    const allowNativeWs =
      !setupRequired &&
      !isVncRoute &&
      cfg.allowNativeClientPassthrough &&
      isNativeClientWebSocketPath(pathname);

    // 1. Evaluate Gateway IP Access Control FIRST before auth / upgrade
    const acl = evaluateIpAccessControl({
      resolvedIp: realClient.ip,
      peerIp: realClient.peerIp,
      source: realClient.source,
      hasProxyHeaders: realClient.hasProxyHeaders,
      malformedHeader: realClient.malformedHeader,
      config: cfg.ipAccessControl,
      isAuthenticatedGatewaySession: gwSession !== null,
      isPassthroughRoute: allowNativeWs,
    });
    if (!acl.allowed) {
      const displayIp = realClient.ip || "unknown";
      const displayPeer = realClient.peerIp || "unknown";
      logAclBlock(
        displayIp,
        `[security] Blocked WS ${pathname} from ${displayIp} (peer=${displayPeer}, reason=${acl.reason})`,
      );
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    // 2. Enforce Gateway Auth (or opt-in native client WebSocket passthrough)
    if (setupRequired || (!gwSession && !allowNativeWs)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    if (gwSession) {
      authenticatedGatewayRequests.add(req);
    }

    // 3. Enforce Origin checks (strict same-origin for gwSession & VNC; CSWSH-safe check for native WS)
    let wsCookieMode: ProxyCookieMode = "strip-gateway-only";
    if (gwSession || isVncRoute) {
      const originOk = verifyWebSocketOrigin({
        originHeader: req.headers.origin,
        hostHeader: req.headers.host,
        ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
        forwardedHost: realClient.xForwardedHost,
      });
      if (!originOk) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
    } else {
      const nativeOrigin = verifyNativeClientWebSocketOrigin({
        originHeader: req.headers.origin,
        hostHeader: req.headers.host,
        ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
        forwardedHost: realClient.xForwardedHost,
      });
      if (!nativeOrigin.allowed) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      // Unauthenticated WS passthrough ALWAYS strips all cookies unconditionally
      wsCookieMode = "strip-all";
    }

    if (isVncRoute) {
      if (!services.desktopSupervisor.supported || services.desktopSupervisor.getState() !== "running") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      req.url = rawUrl.slice(cfg.vncPath.length) || "/";
      services.desktopSupervisor.onVncConnectionOpened();
      socket.once("close", () => {
        services.desktopSupervisor.onVncConnectionClosed();
      });
      sanitizeProxyHeadersInPlace(req, "vnc", {
        cfg,
        capturedRemoteAddress,
        cookieMode: "strip-all",
      });
      vncProxy.ws(req, socket, head);
      return;
    }

    sanitizeProxyHeadersInPlace(req, "t3", {
      cfg,
      capturedRemoteAddress,
      cookieMode: wsCookieMode,
    });
    t3Proxy.ws(req, socket, head);
  };

  app.server.on("upgrade", handleUpgrade);

  app.addHook("preClose", async () => {
    sseTracker.shutdownAll();
    taskManager.cancelAllOnShutdown();
  });

  app.addHook("onClose", async () => {
    app.server.off("upgrade", handleUpgrade);
    sseTracker.shutdownAll();
    taskManager.cancelAllOnShutdown();
    t3Proxy.close();
    vncProxy.close();
  });

  return app;
}
