import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import {
  evaluateIpAccessPreview,
  normalizeIpAddress,
  simulateClientIpFromHeaders,
  type ClientIpHeaderMode,
  type ClientIpSource,
  type ClientNetworkDiagnostics,
  type GatewayPersistedConfig,
  type IpAccessControlConfig,
} from "@t3-docker/shared";

const MAX_OBSERVED_HEADER_LENGTH = 256;
// eslint-disable-next-line no-control-regex
const UNSAFE_FORWARDED_HOST_RE = /[\s\u0000-\u001f\u007f"'<>/\\@?#]/;
const RFC_HOSTNAME_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
const STRICT_PORT_RE = /^[1-9][0-9]{0,4}$/;

const PROXY_INDICATOR_HEADERS = [
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
  "x-forwarded-proto",
  "x-forwarded-host",
  "forwarded",
  "cf-ray",
] as const;

export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

export function joinedHeaderValue(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) {
    return value.join(", ");
  }
  return undefined;
}

function isHeaderPresent(value: string | string[] | undefined): boolean {
  return typeof value === "string" || (Array.isArray(value) && value.length > 0);
}

function rightmostHeaderToken(raw: string | string[] | undefined): string | null {
  const joined = joinedHeaderValue(raw);
  if (!joined) return null;
  const parts = joined
    .split(",")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  return parts.length > 0 ? parts[parts.length - 1]! : null;
}

function isValidPortNumber(portStr: string): boolean {
  if (!STRICT_PORT_RE.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseTrustedForwardedProto(raw: string | string[] | undefined): "http" | "https" | null {
  const rightmost = rightmostHeaderToken(raw)?.toLowerCase();
  if (rightmost === "https" || rightmost === "wss") return "https";
  if (rightmost === "http" || rightmost === "ws") return "http";
  return null;
}

function parseTrustedForwardedHost(raw: string | string[] | undefined): string | null {
  const candidate = rightmostHeaderToken(raw);
  if (!candidate || candidate.length > 255 || UNSAFE_FORWARDED_HOST_RE.test(candidate)) {
    return null;
  }

  // Bracketed [IPv6] or [IPv6]:port
  if (candidate.startsWith("[")) {
    const closeIdx = candidate.indexOf("]");
    if (closeIdx <= 1) return null;
    const inside = candidate.slice(1, closeIdx);
    const suffix = candidate.slice(closeIdx + 1);
    if (inside.includes("%") || !inside.includes(":")) return null;
    if (normalizeIpAddress(`[${inside}]`) === null) return null;
    if (suffix !== "") {
      if (!suffix.startsWith(":") || !isValidPortNumber(suffix.slice(1))) {
        return null;
      }
    }
    return candidate;
  }

  if (candidate.includes("[") || candidate.includes("]")) {
    return null;
  }

  let hostPart = candidate;
  const firstColon = candidate.indexOf(":");
  if (firstColon !== -1) {
    if (candidate.lastIndexOf(":") !== firstColon) return null;
    hostPart = candidate.slice(0, firstColon);
    const portPart = candidate.slice(firstColon + 1);
    if (!isValidPortNumber(portPart)) return null;
  }

  if (!hostPart || hostPart.length > 253) return null;

  if (/^[0-9.]+$/.test(hostPart)) {
    // Strictly validate dotted-quad IPv4 (reject shorthand like 127.1 or invalid octets)
    if (normalizeIpAddress(hostPart) === null) return null;
  } else if (!RFC_HOSTNAME_RE.test(hostPart)) {
    return null;
  }

  try {
    const parsed = new URL(`http://${candidate}`);
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
  } catch {
    return null;
  }

  return candidate;
}

function trimObservedHeader(raw: string | string[] | undefined): string | null {
  const joined = joinedHeaderValue(raw)?.trim();
  if (!joined) return null;
  return joined.length > MAX_OBSERVED_HEADER_LENGTH
    ? joined.slice(0, MAX_OBSERVED_HEADER_LENGTH)
    : joined;
}

export interface ResolveRealClientIpInput {
  readonly remoteAddress?: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly trustProxy: boolean;
  readonly clientIpHeader?: ClientIpHeaderMode | undefined;
  readonly trustedProxies?: readonly string[] | undefined;
}

export interface ResolvedRealClientIp {
  readonly ip: string;
  readonly peerIp: string;
  readonly source: ClientIpSource;
  readonly trustedPeer: boolean;
  readonly xffChain: string[];
  readonly malformedXff: boolean;
  readonly malformedHeader: boolean;
  readonly hasProxyHeaders: boolean;
  readonly xForwardedProto: "http" | "https" | null;
  readonly xForwardedHost: string | null;
}

export function resolveRealClientIp(input: ResolveRealClientIpInput): ResolvedRealClientIp {
  const hasOtherProxyHeaders = PROXY_INDICATOR_HEADERS.some((header) =>
    isHeaderPresent(input.headers[header]),
  );

  const sim = simulateClientIpFromHeaders({
    peerIp: input.remoteAddress,
    trustProxy: input.trustProxy,
    clientIpHeader: input.clientIpHeader,
    trustedProxies: input.trustedProxies,
    xForwardedFor: joinedHeaderValue(input.headers["x-forwarded-for"]),
    xRealIp: joinedHeaderValue(input.headers["x-real-ip"]),
    cfConnectingIp: joinedHeaderValue(input.headers["cf-connecting-ip"]),
    trueClientIp: joinedHeaderValue(input.headers["true-client-ip"]),
    hasOtherProxyHeaders,
  });

  const xForwardedProto = sim.trustedPeer
    ? parseTrustedForwardedProto(input.headers["x-forwarded-proto"])
    : null;
  const xForwardedHost = sim.trustedPeer
    ? parseTrustedForwardedHost(input.headers["x-forwarded-host"])
    : null;

  return {
    ip: sim.ip,
    peerIp: sim.peerIp,
    source: sim.source,
    trustedPeer: sim.trustedPeer,
    xffChain: sim.xffChain,
    malformedXff: sim.malformedXff,
    malformedHeader: sim.malformedHeader,
    hasProxyHeaders: sim.hasProxyHeaders,
    xForwardedProto,
    xForwardedHost,
  };
}

export function buildClientNetworkDiagnostics(
  req: Pick<IncomingMessage, "headers"> & {
    readonly socket?: { readonly remoteAddress?: string | undefined } | undefined;
  },
  cfg: Pick<GatewayPersistedConfig, "trustProxy" | "clientIpHeader" | "trustedProxies">,
  remoteAddressOverride?: string | undefined,
): ClientNetworkDiagnostics {
  const resolved = resolveRealClientIp({
    remoteAddress: remoteAddressOverride ?? req.socket?.remoteAddress,
    headers: req.headers,
    trustProxy: cfg.trustProxy,
    clientIpHeader: cfg.clientIpHeader,
    trustedProxies: cfg.trustedProxies,
  });

  return {
    resolvedIp: resolved.ip || "unknown",
    peerIp: resolved.peerIp || "unknown",
    source: resolved.source,
    trustedPeer: resolved.trustedPeer,
    trustProxy: cfg.trustProxy,
    clientIpHeader: cfg.clientIpHeader,
    trustedProxiesCount: cfg.trustedProxies.length,
    xForwardedFor: trimObservedHeader(req.headers["x-forwarded-for"]),
    xRealIp: trimObservedHeader(req.headers["x-real-ip"]),
    cfConnectingIp: trimObservedHeader(req.headers["cf-connecting-ip"]),
    trueClientIp: trimObservedHeader(req.headers["true-client-ip"]),
    xForwardedProto: trimObservedHeader(req.headers["x-forwarded-proto"]),
    xForwardedHost: trimObservedHeader(req.headers["x-forwarded-host"]),
  };
}

export interface EvaluateIpAccessControlInput {
  readonly resolvedIp: string;
  readonly peerIp: string;
  readonly source?: ClientIpSource | undefined;
  readonly hasProxyHeaders?: boolean | undefined;
  readonly malformedHeader?: boolean | undefined;
  readonly config: IpAccessControlConfig;
  readonly isAuthenticatedGatewaySession: boolean;
  readonly isPassthroughRoute?: boolean | undefined;
  /** @deprecated Prefer `isPassthroughRoute` directly. */
  readonly isGatewayAuthOrAdminRoute?: boolean | undefined;
}

export interface IpAccessControlEvaluation {
  readonly allowed: boolean;
  readonly reason?: "denylist" | "allowlist";
  readonly matchedRule?: string;
}

export function evaluateIpAccessControl(
  input: EvaluateIpAccessControlInput,
): IpAccessControlEvaluation {
  const isPassthroughRoute =
    input.isPassthroughRoute !== undefined
      ? input.isPassthroughRoute
      : input.isGatewayAuthOrAdminRoute !== undefined
        ? !input.isGatewayAuthOrAdminRoute
        : false;

  return evaluateIpAccessPreview({
    resolvedIp: input.resolvedIp,
    peerIp: input.peerIp,
    source: input.source,
    hasProxyHeaders: input.hasProxyHeaders,
    malformedHeader: input.malformedHeader,
    enabled: input.config.enabled,
    whitelistScope: input.config.whitelistScope,
    alwaysAllowLoopback: input.config.alwaysAllowLoopback,
    allowlist: input.config.allowlist,
    denylist: input.config.denylist,
    isAuthenticatedGatewaySession: input.isAuthenticatedGatewaySession,
    isPassthroughRoute,
  });
}
