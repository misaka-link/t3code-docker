import * as fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import * as net from "node:net";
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
  type GatewayPersistedConfig,
} from "@t3-docker/shared";
import {
  GATEWAY_SESSION_COOKIE,
  stripGatewaySessionCookie,
  verifyWebSocketOrigin,
} from "./security/auth-service.js";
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

/**
 * Determines whether a request pathname may bypass the gateway cookie gate when
 * the administrator has explicitly enabled public webhooks, guest thread sharing,
 * or external agent MCP OAuth 2.1 / Streamable HTTP passthrough.
 * Always rejects path traversal, fragments (`#`), encoded slashes (`%2f`), double-encoding
 * (`%25*`), repeated slashes (`//`), and never matches gateway/admin/VNC routes.
 */
export function isPublicPassthroughPath(
  pathname: string,
  cfg: Pick<GatewayPersistedConfig, "allowPublicWebhooks" | "allowGuestSharing"> & {
    readonly allowExternalMcp?: GatewayPersistedConfig["allowExternalMcp"] | undefined;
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

  if (cfg.allowGuestSharing) {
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

  return false;
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

function isValidPortSuffix(portStr: string): boolean {
  if (!/^\d{1,5}$/.test(portStr)) return false;
  const port = Number.parseInt(portStr, 10);
  return port >= 1 && port <= 65535;
}

function normalizeIpLiteral(raw: string | undefined): string | null {
  if (!raw) return null;
  let candidate = raw.trim();
  if (!candidate) return null;

  // Support `[IPv6]` and `[IPv6]:port` emitted by Envoy / Azure App Gateway / IIS ARR
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx <= 1) return null;
    const suffix = candidate.slice(closeIdx + 1);
    if (suffix !== "") {
      if (!suffix.startsWith(":") || !isValidPortSuffix(suffix.slice(1))) {
        return null;
      }
    }
    candidate = candidate.slice(1, closeIdx).trim();
  } else {
    // Support single-colon `IPv4:port` without touching unbracketed multi-colon IPv6
    const firstColon = candidate.indexOf(":");
    if (firstColon > 0 && firstColon === candidate.lastIndexOf(":")) {
      const hostPart = candidate.slice(0, firstColon);
      const portPart = candidate.slice(firstColon + 1);
      if (net.isIPv4(hostPart) && isValidPortSuffix(portPart)) {
        candidate = hostPart;
      }
    }
  }

  const zoneIdx = candidate.indexOf("%");
  if (zoneIdx > 0) {
    candidate = candidate.slice(0, zoneIdx);
  }
  if (/^::ffff:/i.test(candidate)) {
    const v4Candidate = candidate.slice(7);
    if (net.isIPv4(v4Candidate)) {
      return v4Candidate;
    }
  }
  return net.isIP(candidate) !== 0 ? candidate : null;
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
  if (hostname === "localhost" || hostname.endsWith(".localhost") || hostname === "::1") {
    return true;
  }
  return net.isIPv4(hostname) && hostname.startsWith("127.");
}

function isPureLoopbackIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    return ip.startsWith("127.");
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower === "::1" || lower === "0:0:0:0:0:0:0:1";
  }
  return false;
}

function isTailnetIpv6(ipLower: string): boolean {
  return ipLower.startsWith("fd7a:115c:a1e0:");
}

function isLoopbackOrPrivateBridgeIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
    const a = parts[0] ?? -1;
    const b = parts[1] ?? -1;
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "0:0:0:0:0:0:0:1") return true;
    if (isTailnetIpv6(lower)) return false;
    if (lower.startsWith(":")) return false;
    const firstChunk = lower.split(":")[0] ?? "";
    const firstHextet = Number.parseInt(firstChunk, 16);
    if (!Number.isFinite(firstHextet)) return false;
    // RFC 4193 Unique Local (`fc00::/7`, e.g. Docker IPv6 bridge) or Link-Local (`fe80::/10`)
    return (firstHextet & 0xfe00) === 0xfc00 || (firstHextet & 0xffc0) === 0xfe80;
  }
  return false;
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
}): UpstreamT3ForwardedHeaders {
  const peerIp = normalizeIpLiteral(input.remoteAddress) ?? "127.0.0.1";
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
  const cfConnectingIp = normalizeIpLiteral(firstHeaderValue(input.headers["cf-connecting-ip"]));
  const hasCloudflareTunnel =
    input.headers["cf-ray"] !== undefined || input.headers["cf-connecting-ip"] !== undefined;

  const nonDirectFallbackForPeer = (ip: string): string => {
    if (hasCloudflareTunnel && cfConnectingIp !== null && !isPureLoopbackIp(cfConnectingIp)) {
      return cfConnectingIp;
    }
    // Under `--network=host`, a local reverse proxy / tunnel connecting from `127.0.0.1` with a
    // non-loopback `Host` (e.g. `t3.example.com`) must not emit `X-Forwarded-For: 127.0.0.1`,
    // which upstream `isDirectRouteRequest` (host-agnostic) would misclassify as direct loopback.
    return isPureLoopbackIp(ip) ? "0.0.0.0" : ip;
  };

  if (!input.trustProxy) {
    const isDockerHostLoopback =
      !hasCloudflareTunnel &&
      isLoopbackHostHeader(hostHeader) &&
      isLoopbackOrPrivateBridgeIp(peerIp);
    const effectiveHost = (hostHeader ?? "").toLowerCase().replace(/:443$/, "");
    const xForwardedProto: "http" | "https" =
      httpsPublicUrlHost !== null && httpsPublicUrlHost === effectiveHost ? "https" : "http";
    return {
      xForwardedFor: isDockerHostLoopback ? null : nonDirectFallbackForPeer(peerIp),
      xForwardedProto,
      xForwardedHost: hostHeader ?? null,
    };
  }

  const rawProto = firstHeaderValue(input.headers["x-forwarded-proto"])
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const rawForwardedHost = firstHeaderValue(input.headers["x-forwarded-host"])
    ?.split(",")[0]
    ?.trim();
  const forwardedHost = rawForwardedHost || hostHeader || null;
  const effectiveHost = (forwardedHost ?? hostHeader ?? "").toLowerCase().replace(/:443$/, "");
  const xForwardedProto: "http" | "https" =
    rawProto === "https" ||
    rawProto === "wss" ||
    (httpsPublicUrlHost !== null && httpsPublicUrlHost === effectiveHost)
      ? "https"
      : "http";

  const rawXff = Array.isArray(input.headers["x-forwarded-for"])
    ? input.headers["x-forwarded-for"].join(",")
    : input.headers["x-forwarded-for"];

  let candidateChain: string[] = [];
  let hadMalformedXff = false;
  if (typeof rawXff === "string" && rawXff.trim()) {
    const parts = rawXff.split(",").map((p) => p.trim()).filter(Boolean);
    const rightmostValid = parts.length > 0 ? normalizeIpLiteral(parts[parts.length - 1]) : null;
    // Never accept an X-Forwarded-For header whose rightmost token is malformed: otherwise stripping
    // trailing garbage could promote an attacker-controlled leftmost token, and falling through to
    // client-supplied X-Real-IP / X-Forwarded-Host could spoof direct-route classification.
    if (rightmostValid !== null) {
      candidateChain = parts
        .map((p) => normalizeIpLiteral(p))
        .filter((ip): ip is string => ip !== null);
    } else {
      hadMalformedXff = true;
    }
  }

  if (candidateChain.length === 0 && !hadMalformedXff) {
    const realIp = normalizeIpLiteral(firstHeaderValue(input.headers["x-real-ip"]));
    if (realIp !== null) {
      candidateChain = [realIp];
    }
  }

  const hasConsistentLoopbackHost =
    isLoopbackHostHeader(hostHeader) &&
    (!rawForwardedHost || isLoopbackHostHeader(rawForwardedHost));

  if (candidateChain.length > 0) {
    const isLocalLoopbackChain =
      !hasCloudflareTunnel &&
      !hadMalformedXff &&
      hasConsistentLoopbackHost &&
      candidateChain.every((ip) => isLoopbackOrPrivateBridgeIp(ip));
    if (isLocalLoopbackChain) {
      return {
        xForwardedFor: null,
        xForwardedProto,
        xForwardedHost: forwardedHost,
      };
    }
    const lastIdx = candidateChain.length - 1;
    const rightmost = candidateChain[lastIdx]!;
    if (isPureLoopbackIp(rightmost) && (!hasConsistentLoopbackHost || hasCloudflareTunnel)) {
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
    !hadMalformedXff &&
    hasConsistentLoopbackHost &&
    isLoopbackOrPrivateBridgeIp(peerIp);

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

  const t3Proxy = httpProxy.createProxyServer({
    target: services.supervisor.upstreamUrl,
    ws: true,
    xfwd: false,
  });

  const vncProxy = httpProxy.createProxyServer({
    target: services.desktopSupervisor.novncUpstreamUrl,
    ws: true,
    xfwd: true,
  });

  // Never leak `t3gw_session` to unprivileged workers, and set explicit verified X-Forwarded-* headers
  const prepareT3ProxyReq = (
    proxyReq: {
      getHeader: (name: string) => unknown;
      setHeader: (name: string, value: string) => void;
      removeHeader: (name: string) => void;
    },
    rawReq: IncomingMessage,
  ) => {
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

    const cfg = services.configStore.get();
    const fwd = computeUpstreamT3ForwardedHeaders({
      remoteAddress: rawReq.socket?.remoteAddress,
      headers: rawReq.headers,
      trustProxy: cfg.trustProxy,
      publicUrl: cfg.publicUrl,
    });
    proxyReq.removeHeader("forwarded");
    if (!cfg.trustProxy) {
      proxyReq.removeHeader("x-real-ip");
    }
    if (fwd.xForwardedFor !== null) {
      proxyReq.setHeader("x-forwarded-for", fwd.xForwardedFor);
    } else {
      proxyReq.removeHeader("x-forwarded-for");
    }
    proxyReq.setHeader("x-forwarded-proto", fwd.xForwardedProto);
    if (fwd.xForwardedHost !== null) {
      proxyReq.setHeader("x-forwarded-host", fwd.xForwardedHost);
    } else {
      proxyReq.removeHeader("x-forwarded-host");
    }
  };
  t3Proxy.on("proxyReq", prepareT3ProxyReq);
  t3Proxy.on("proxyReqWs", prepareT3ProxyReq);

  const dropCookiesOnVncProxyReq = (proxyReq: { removeHeader: (name: string) => void }) => {
    proxyReq.removeHeader("cookie");
  };
  vncProxy.on("proxyReq", dropCookiesOnVncProxyReq);
  vncProxy.on("proxyReqWs", dropCookiesOnVncProxyReq);

  t3Proxy.on("error", (_err, req, res) => {
    if (res && "writeHead" in res && !res.headersSent) {
      const acceptsHtml = (req?.headers?.accept ?? "").includes("text/html");
      if (!acceptsHtml) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "T3 Code upstream not ready yet." }));
        return;
      }
      const cfg = services.configStore.get();
      const cookies = parseCookiesFromHeader(req?.headers?.cookie);
      const hasGwSession =
        services.authService.verifySessionToken(cookies[GATEWAY_SESSION_COOKIE]) !== null;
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
    const rawUrl = req.raw.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";

    // 1. Let Fastify handle internal `/_t3gw/*` routes & static assets normally
    if (pathname === GATEWAY_INTERNAL_PREFIX || pathname.startsWith(`${GATEWAY_INTERNAL_PREFIX}/`)) {
      return;
    }

    const cfg = services.configStore.get();

    // 2. Dynamic Admin Console SPA (`adminPath` & subroutes)
    if (pathname === cfg.adminPath || pathname.startsWith(`${cfg.adminPath}/`)) {
      return serveConsoleIndexHtml(reply);
    }

    // 3. Enforce Gateway Setup / Authentication Gate before VNC or T3 WebUI
    // Optional opt-in passthrough for upstream self-authenticated public routes
    // (Scheduled Task Webhooks `/api/hooks/:hookId/:token`, Guest Sharing `/api/guest/*`,
    // and External Agent MCP OAuth 2.1 / Streamable HTTP `/mcp`, `/oauth/mcp/*`),
    // only active after initial gateway setup is completed.
    const gwSession = services.authService.verifySessionToken(req.cookies[GATEWAY_SESSION_COOKIE]);
    const acceptsHtml = (req.headers.accept ?? "").includes("text/html");
    const setupRequired = services.authService.isSetupRequired();
    const allowPassthrough = !setupRequired && isPublicPassthroughPath(pathname, cfg, req.method);

    if (setupRequired || (!gwSession && !allowPassthrough)) {
      if (req.method === "GET" && acceptsHtml) {
        return reply.redirect(`${cfg.adminPath}?next=${encodeURIComponent(rawUrl)}`);
      }
      return reply.code(401).send({ ok: false, code: "UNAUTHORIZED", error: "Gateway authentication required." });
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
      const proto =
        cfg.trustProxy && typeof req.headers["x-forwarded-proto"] === "string"
          ? req.headers["x-forwarded-proto"].split(",")[0]!.trim()
          : "http";
      const host = req.headers.host ?? `localhost:${services.gatewayEnv.PROXY_PORT}`;
      const publicOrigin = cfg.publicUrl ? cfg.publicUrl.replace(/\/$/, "") : `${proto}://${host}`;

      const bridgeRes = await services.authBridge
        .getOrMintWebPairingRedirect(gwSession.sessionId, publicOrigin)
        .catch(() => null);
      if (bridgeRes && "redirectUrl" in bridgeRes) {
        return reply.redirect(bridgeRes.redirectUrl);
      }
    }

    reply.hijack();
    t3Proxy.web(req.raw, reply.raw);
  });

  app.setNotFoundHandler(async (_req, reply) => {
    return reply.code(404).send({ ok: false, error: "Not found" });
  });

  // Raw HTTP Server Upgrade handler for both VNC Websockify & T3 Code WebUI WebSockets
  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const cfg = services.configStore.get();
    const originOk = verifyWebSocketOrigin({
      originHeader: req.headers.origin,
      hostHeader: req.headers.host,
      ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
    });
    if (!originOk) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const cookies = parseCookiesFromHeader(req.headers.cookie);
    const gwSession = services.authService.verifySessionToken(cookies[GATEWAY_SESSION_COOKIE]);
    if (services.authService.isSetupRequired() || !gwSession) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";

    if (pathname === cfg.vncPath || pathname.startsWith(`${cfg.vncPath}/`)) {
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
      vncProxy.ws(req, socket, head);
      return;
    }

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
