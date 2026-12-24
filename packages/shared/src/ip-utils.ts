/**
 * Pure-TypeScript IPv4 / IPv6 / CIDR parsing, normalization, and matching utilities.
 *
 * IMPORTANT: Zero `node:*` imports — `@t3-docker/shared` is bundled by Vite for the browser Console.
 */

export const DEFAULT_TRUSTED_PROXY_CIDRS: readonly string[] = [
  "127.0.0.0/8",
  "::1/128",
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "fc00::/7",
];

export const LAN_PRESET_CIDRS: readonly string[] = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
];

export const TAILSCALE_PRESET_CIDRS: readonly string[] = [
  "100.64.0.0/10",
  "fd7a:115c:a1e0::/48",
];

export interface ParsedCidrRule {
  readonly family: 4 | 6;
  readonly network: bigint;
  readonly prefixLength: number;
  readonly canonical: string;
}

interface ParsedIpAddress {
  readonly family: 4 | 6;
  readonly value: bigint;
}

const IPV4_MAPPED_PREFIX = 0xffffn;
const IPV4_OCTET_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const IPV6_HEXTET_RE = /^[0-9a-fA-F]{1,4}$/;
const PORT_RE = /^[1-9][0-9]{0,4}$/;
const PREFIX_LEN_RE = /^(?:0|[1-9][0-9]{0,2})$/;
const ZONE_ID_RE = /^[A-Za-z0-9._-]+$/;
// Reject ASCII control characters (except HTAB 0x09 before trim, which trim strips)
const RAW_CONTROL_CHAR_RE = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const ANY_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isValidPort(portStr: string): boolean {
  if (!PORT_RE.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function buildBitMask(totalBits: 32 | 128, prefixLength: number): bigint {
  if (prefixLength === 0) return 0n;
  return ((1n << BigInt(prefixLength)) - 1n) << BigInt(totalBits - prefixLength);
}

function parseIpv4ToBigInt(raw: string): bigint | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;

  let result = 0n;
  for (const part of parts) {
    if (!IPV4_OCTET_RE.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    result = (result << 8n) | BigInt(octet);
  }
  return result;
}

function formatIpv4FromBigInt(value: bigint): string {
  const a = Number((value >> 24n) & 0xffn);
  const b = Number((value >> 16n) & 0xffn);
  const c = Number((value >> 8n) & 0xffn);
  const d = Number(value & 0xffn);
  return `${a}.${b}.${c}.${d}`;
}

function parseIpv6Side(side: string, allowEmbeddedIpv4: boolean): number[] | null {
  if (side === "") return [];
  const tokens = side.split(":");
  const groups: number[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || token === "") return null;

    if (token.includes(".")) {
      if (!allowEmbeddedIpv4 || i !== tokens.length - 1) return null;
      const v4 = parseIpv4ToBigInt(token);
      if (v4 === null) return null;
      groups.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
    } else {
      if (!IPV6_HEXTET_RE.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
  }

  return groups;
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  if (!raw.includes(":") || raw.includes(":::")) return null;

  const halves = raw.split("::");
  if (halves.length > 2) return null;

  const hasCompression = halves.length === 2;
  const leftRaw = halves[0] ?? "";
  const rightRaw = hasCompression ? (halves[1] ?? "") : "";

  const leftGroups = parseIpv6Side(leftRaw, !hasCompression);
  if (leftGroups === null) return null;

  const rightGroups = hasCompression ? parseIpv6Side(rightRaw, true) : [];
  if (rightGroups === null) return null;

  let groups: number[];
  if (hasCompression) {
    const explicitCount = leftGroups.length + rightGroups.length;
    if (explicitCount >= 8) return null;
    const zeroCount = 8 - explicitCount;
    groups = [...leftGroups, ...Array<number>(zeroCount).fill(0), ...rightGroups];
  } else {
    if (leftGroups.length !== 8) return null;
    groups = leftGroups;
  }

  let result = 0n;
  for (const g of groups) {
    result = (result << 16n) | BigInt(g);
  }
  return result;
}

function formatIpv6FromBigInt(value: bigint): string {
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value >> shift) & 0xffffn));
  }

  // RFC 5952 Section 4.2: find the longest (and leftmost on tie) run of >= 2 zero hextets
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(":");
  }

  const left = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(":");
  const right = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(":");
  return `${left}::${right}`;
}

function isIpv4MappedIpv6(value: bigint): boolean {
  return (value >> 32n) === IPV4_MAPPED_PREFIX;
}

function stripIpv6Zone(raw: string): string | null {
  const pctIdx = raw.indexOf("%");
  if (pctIdx === -1) return raw;
  const addr = raw.slice(0, pctIdx);
  const zone = raw.slice(pctIdx + 1);
  if (!addr || !zone || !ZONE_ID_RE.test(zone)) return null;
  return addr;
}

function parseNormalizedAddress(raw: string | undefined | null): ParsedIpAddress | null {
  if (typeof raw !== "string") return null;
  if (RAW_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || ANY_CONTROL_CHAR_RE.test(trimmed)) return null;

  // Bracketed [IPv6] or [IPv6]:port
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const inside = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== "") {
      if (!rest.startsWith(":")) return null;
      if (!isValidPort(rest.slice(1))) return null;
    }
    const withoutZone = stripIpv6Zone(inside);
    if (withoutZone === null) return null;
    const v6 = parseIpv6ToBigInt(withoutZone);
    if (v6 === null) return null;
    if (isIpv4MappedIpv6(v6)) {
      return { family: 4, value: v6 & 0xffffffffn };
    }
    return { family: 6, value: v6 };
  }

  if (trimmed.includes("[") || trimmed.includes("]")) {
    return null;
  }

  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    const v4 = parseIpv4ToBigInt(trimmed);
    return v4 === null ? null : { family: 4, value: v4 };
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon === lastColon) {
    // Single colon: strictly IPv4:port
    const host = trimmed.slice(0, firstColon);
    const portStr = trimmed.slice(firstColon + 1);
    if (!isValidPort(portStr)) return null;
    const v4 = parseIpv4ToBigInt(host);
    return v4 === null ? null : { family: 4, value: v4 };
  }

  // Multiple colons: IPv6 (optionally with %zone)
  const withoutZone = stripIpv6Zone(trimmed);
  if (withoutZone === null) return null;
  const v6 = parseIpv6ToBigInt(withoutZone);
  if (v6 === null) return null;
  if (isIpv4MappedIpv6(v6)) {
    return { family: 4, value: v6 & 0xffffffffn };
  }
  return { family: 6, value: v6 };
}

export function normalizeIpAddress(raw: string | undefined | null): string | null {
  const parsed = parseNormalizedAddress(raw);
  if (!parsed) return null;
  return parsed.family === 4
    ? formatIpv4FromBigInt(parsed.value)
    : formatIpv6FromBigInt(parsed.value);
}

export function parseIpOrCidr(raw: string): ParsedCidrRule | null {
  if (typeof raw !== "string") return null;
  if (RAW_CONTROL_CHAR_RE.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed || ANY_CONTROL_CHAR_RE.test(trimmed)) return null;

  const slashIdx = trimmed.indexOf("/");
  const hasSlash = slashIdx !== -1;

  let addrPart = trimmed;
  let explicitPrefix: number | null = null;

  if (hasSlash) {
    if (trimmed.indexOf("/", slashIdx + 1) !== -1) return null;
    addrPart = trimmed.slice(0, slashIdx);
    const prefixPart = trimmed.slice(slashIdx + 1);
    if (!addrPart || !prefixPart || !PREFIX_LEN_RE.test(prefixPart)) return null;
    explicitPrefix = Number(prefixPart);
  }

  // Try IPv4 first (no colons)
  if (!addrPart.includes(":")) {
    const v4 = parseIpv4ToBigInt(addrPart);
    if (v4 === null) return null;
    const prefixLength = explicitPrefix ?? 32;
    if (prefixLength < 0 || prefixLength > 32) return null;
    const network = v4 & buildBitMask(32, prefixLength);
    const canonicalIp = formatIpv4FromBigInt(network);
    const canonical =
      !hasSlash && prefixLength === 32 ? canonicalIp : `${canonicalIp}/${prefixLength}`;
    return {
      family: 4,
      network,
      prefixLength,
      canonical,
    };
  }

  // Pure IPv6 address (no brackets, no ports, no %zone in CIDR rules)
  if (addrPart.includes("[") || addrPart.includes("]") || addrPart.includes("%")) {
    return null;
  }

  const v6 = parseIpv6ToBigInt(addrPart);
  if (v6 === null) return null;
  const prefixLength = explicitPrefix ?? 128;
  if (prefixLength < 0 || prefixLength > 128) return null;

  // Convert IPv4-mapped IPv6 rules with prefixLength >= 96 into canonical IPv4 rules
  if (isIpv4MappedIpv6(v6) && prefixLength >= 96) {
    const v4PrefixLength = prefixLength - 96;
    const v4Value = v6 & 0xffffffffn;
    const network = v4Value & buildBitMask(32, v4PrefixLength);
    const canonicalIp = formatIpv4FromBigInt(network);
    const canonical =
      !hasSlash && v4PrefixLength === 32 ? canonicalIp : `${canonicalIp}/${v4PrefixLength}`;
    return {
      family: 4,
      network,
      prefixLength: v4PrefixLength,
      canonical,
    };
  }

  const network = v6 & buildBitMask(128, prefixLength);
  const canonicalIp = formatIpv6FromBigInt(network);
  const canonical =
    !hasSlash && prefixLength === 128 ? canonicalIp : `${canonicalIp}/${prefixLength}`;
  return {
    family: 6,
    network,
    prefixLength,
    canonical,
  };
}

export function isValidIpOrCidr(raw: string): boolean {
  return parseIpOrCidr(raw) !== null;
}

export function canonicalizeIpOrCidr(raw: string): string | null {
  return parseIpOrCidr(raw)?.canonical ?? null;
}

export function parseIpOrCidrListInput(raw: string): {
  readonly valid: string[];
  readonly invalid: string[];
} {
  const valid: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();

  if (typeof raw !== "string") {
    return { valid, invalid };
  }

  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const hashIdx = line.indexOf("#");
    const withoutComment = hashIdx === -1 ? line : line.slice(0, hashIdx);
    const tokens = withoutComment.split(",");

    for (const token of tokens) {
      const trimmed = token.trim();
      if (!trimmed) continue;

      const parsed = parseIpOrCidr(trimmed);
      if (parsed === null) {
        invalid.push(trimmed);
      } else {
        const dedupKey = `${parsed.family}:${parsed.network}:${parsed.prefixLength}`;
        if (!seen.has(dedupKey)) {
          seen.add(dedupKey);
          valid.push(parsed.canonical);
        }
      }
    }
  }

  return { valid, invalid };
}

function parsedIpMatchesParsedRule(ip: ParsedIpAddress, rule: ParsedCidrRule): boolean {
  if (ip.family !== rule.family) return false;
  const totalBits = rule.family === 4 ? 32 : 128;
  const mask = buildBitMask(totalBits, rule.prefixLength);
  return (ip.value & mask) === (rule.network & mask);
}

export function ipMatchesRule(ip: string, rule: string | ParsedCidrRule): boolean {
  const parsedIp = parseNormalizedAddress(ip);
  if (!parsedIp) return false;
  const parsedRule = typeof rule === "string" ? parseIpOrCidr(rule) : rule;
  if (!parsedRule) return false;
  return parsedIpMatchesParsedRule(parsedIp, parsedRule);
}

export function ipMatchesAnyRule(ip: string, rules: readonly (string | ParsedCidrRule)[]): boolean {
  const parsedIp = parseNormalizedAddress(ip);
  if (!parsedIp) return false;
  for (const rule of rules) {
    const parsedRule = typeof rule === "string" ? parseIpOrCidr(rule) : rule;
    if (parsedRule && parsedIpMatchesParsedRule(parsedIp, parsedRule)) {
      return true;
    }
  }
  return false;
}

function mustParseCidr(raw: string): ParsedCidrRule {
  const parsed = parseIpOrCidr(raw);
  if (!parsed) {
    throw new Error(`Invalid built-in CIDR rule: ${raw}`);
  }
  return parsed;
}

const LOOPBACK_RULES: readonly ParsedCidrRule[] = [
  mustParseCidr("127.0.0.0/8"),
  mustParseCidr("::1/128"),
];

const TAILNET_OR_CGNAT_RULES: readonly ParsedCidrRule[] =
  TAILSCALE_PRESET_CIDRS.map(mustParseCidr);

const PRIVATE_LAN_RULES: readonly ParsedCidrRule[] = [
  mustParseCidr("10.0.0.0/8"),
  mustParseCidr("172.16.0.0/12"),
  mustParseCidr("192.168.0.0/16"),
  mustParseCidr("fc00::/7"),
  mustParseCidr("fe80::/10"),
];

const LOOPBACK_OR_PRIVATE_BRIDGE_RULES: readonly ParsedCidrRule[] = [
  ...LOOPBACK_RULES,
  ...PRIVATE_LAN_RULES,
];

export function isLoopbackIp(ip: string): boolean {
  return ipMatchesAnyRule(ip, LOOPBACK_RULES);
}

export function isTailnetOrCgnatIp(ip: string): boolean {
  return ipMatchesAnyRule(ip, TAILNET_OR_CGNAT_RULES);
}

export function isPrivateLanIp(ip: string): boolean {
  return ipMatchesAnyRule(ip, PRIVATE_LAN_RULES);
}

export function isLoopbackOrPrivateBridgeIp(ip: string): boolean {
  return ipMatchesAnyRule(ip, LOOPBACK_OR_PRIVATE_BRIDGE_RULES);
}

export type SharedClientIpHeaderMode =
  | "auto"
  | "x-forwarded-for"
  | "x-real-ip"
  | "cf-connecting-ip"
  | "true-client-ip";

export type SharedClientIpSource =
  | "socket"
  | "socket-untrusted-peer"
  | "x-forwarded-for"
  | "x-real-ip"
  | "cf-connecting-ip"
  | "true-client-ip";

export interface SimulateClientIpInput {
  readonly peerIp: string | null | undefined;
  readonly trustProxy: boolean;
  readonly clientIpHeader?: SharedClientIpHeaderMode | undefined;
  readonly trustedProxies?: readonly string[] | undefined;
  readonly xForwardedFor?: string | null | undefined;
  readonly xRealIp?: string | null | undefined;
  readonly cfConnectingIp?: string | null | undefined;
  readonly trueClientIp?: string | null | undefined;
  readonly hasOtherProxyHeaders?: boolean | undefined;
}

export interface SimulatedClientIpResult {
  readonly ip: string;
  readonly peerIp: string;
  readonly source: SharedClientIpSource;
  readonly trustedPeer: boolean;
  readonly xffChain: string[];
  readonly malformedXff: boolean;
  readonly malformedHeader: boolean;
  readonly hasProxyHeaders: boolean;
}

function parseRightmostSingleIpHeader(raw: string | null | undefined): {
  readonly present: boolean;
  readonly ip: string | null;
} {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { present: false, ip: null };
  }
  const parts = raw
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
  if (parts.length === 0) {
    return { present: false, ip: null };
  }
  return {
    present: true,
    ip: normalizeIpAddress(parts[parts.length - 1]),
  };
}

/**
 * Shared pure-TypeScript client IP resolution core used by both Gateway runtime and Console UI
 * self-lockout preview so draft simulations match server enforcement verbatim.
 */
export function simulateClientIpFromHeaders(
  input: SimulateClientIpInput,
): SimulatedClientIpResult {
  // Never fabricate "127.0.0.1" when peer IP is missing/unparseable (fail-closed sentinel "").
  const peerIp = normalizeIpAddress(input.peerIp) ?? "";
  const hasProxyHeaders = Boolean(
    input.hasOtherProxyHeaders ||
      (typeof input.xForwardedFor === "string" && input.xForwardedFor.trim() !== "") ||
      (typeof input.xRealIp === "string" && input.xRealIp.trim() !== "") ||
      (typeof input.cfConnectingIp === "string" && input.cfConnectingIp.trim() !== "") ||
      (typeof input.trueClientIp === "string" && input.trueClientIp.trim() !== ""),
  );

  if (!input.trustProxy || peerIp === "") {
    return {
      ip: peerIp,
      peerIp,
      source: "socket",
      trustedPeer: false,
      xffChain: [],
      malformedXff: false,
      malformedHeader: false,
      hasProxyHeaders,
    };
  }

  const explicitTrustedProxies =
    input.trustedProxies && input.trustedProxies.length > 0 ? input.trustedProxies : undefined;
  const trustedPeer = explicitTrustedProxies
    ? ipMatchesAnyRule(peerIp, explicitTrustedProxies)
    : ipMatchesAnyRule(peerIp, DEFAULT_TRUSTED_PROXY_CIDRS) && !isTailnetOrCgnatIp(peerIp);

  if (!trustedPeer) {
    return {
      ip: peerIp,
      peerIp,
      source: "socket-untrusted-peer",
      trustedPeer: false,
      xffChain: [],
      malformedXff: false,
      malformedHeader: false,
      hasProxyHeaders,
    };
  }

  // Walk raw XFF tokens right-to-left without silently dropping unparseable intermediate hops.
  const rawXff = typeof input.xForwardedFor === "string" ? input.xForwardedFor : "";
  const rawXffParts = rawXff
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  let malformedXff = false;
  let pickedXffIp: string | null = null;
  const xffChain: string[] = [];

  if (rawXffParts.length > 0) {
    if (explicitTrustedProxies) {
      let foundUntrusted = false;
      for (let i = rawXffParts.length - 1; i >= 0; i -= 1) {
        const parsed = normalizeIpAddress(rawXffParts[i]);
        if (parsed === null) {
          malformedXff = true;
          pickedXffIp = null;
          xffChain.length = 0;
          break;
        }
        xffChain.unshift(parsed);
        if (!ipMatchesAnyRule(parsed, explicitTrustedProxies)) {
          pickedXffIp = parsed;
          foundUntrusted = true;
          break;
        }
      }
      if (!malformedXff && !foundUntrusted && xffChain.length > 0) {
        pickedXffIp = xffChain[0]!;
      }
    } else {
      const rightmost = normalizeIpAddress(rawXffParts[rawXffParts.length - 1]);
      if (rightmost === null) {
        malformedXff = true;
        pickedXffIp = null;
      } else {
        pickedXffIp = rightmost;
        for (const token of rawXffParts) {
          const parsed = normalizeIpAddress(token);
          if (parsed !== null) xffChain.push(parsed);
        }
      }
    }
  }

  const cfHeader = parseRightmostSingleIpHeader(input.cfConnectingIp);
  const trueClientHeader = parseRightmostSingleIpHeader(input.trueClientIp);
  const realIpHeader = parseRightmostSingleIpHeader(input.xRealIp);

  const mode: SharedClientIpHeaderMode = input.clientIpHeader ?? "auto";
  let ip = peerIp;
  let source: SharedClientIpSource = "socket";
  let malformedHeader = malformedXff;

  const resolveExplicitSingleHeader = (
    header: { readonly present: boolean; readonly ip: string | null },
    headerSource: Exclude<SharedClientIpSource, "socket" | "socket-untrusted-peer" | "x-forwarded-for">,
  ) => {
    if (header.present) {
      if (header.ip !== null) {
        ip = header.ip;
        source = headerSource;
      } else {
        // Explicit configured header was present but malformed: fail closed (do NOT fall back to XFF)
        malformedHeader = true;
      }
    } else if (!malformedXff && pickedXffIp !== null) {
      ip = pickedXffIp;
      source = "x-forwarded-for";
    }
  };

  switch (mode) {
    case "cf-connecting-ip":
      resolveExplicitSingleHeader(cfHeader, "cf-connecting-ip");
      break;
    case "true-client-ip":
      resolveExplicitSingleHeader(trueClientHeader, "true-client-ip");
      break;
    case "x-real-ip":
      resolveExplicitSingleHeader(realIpHeader, "x-real-ip");
      break;
    case "x-forwarded-for":
      if (!malformedXff && pickedXffIp !== null) {
        ip = pickedXffIp;
        source = "x-forwarded-for";
      }
      break;
    case "auto":
    default:
      if (!malformedXff) {
        if (pickedXffIp !== null) {
          ip = pickedXffIp;
          source = "x-forwarded-for";
        } else if (realIpHeader.present) {
          if (realIpHeader.ip !== null) {
            ip = realIpHeader.ip;
            source = "x-real-ip";
          } else {
            malformedHeader = true;
          }
        }
      }
      break;
  }

  return {
    ip,
    peerIp,
    source,
    trustedPeer: true,
    xffChain,
    malformedXff,
    malformedHeader,
    hasProxyHeaders,
  };
}

export interface EvaluateIpAccessPreviewInput {
  readonly resolvedIp: string;
  readonly peerIp: string;
  readonly source?: SharedClientIpSource | undefined;
  readonly hasProxyHeaders?: boolean | undefined;
  readonly malformedHeader?: boolean | undefined;
  readonly enabled: boolean;
  readonly whitelistScope: "all" | "passthrough";
  readonly alwaysAllowLoopback: boolean;
  readonly allowlist: readonly string[];
  readonly denylist: readonly string[];
  readonly isAuthenticatedGatewaySession: boolean;
  readonly isPassthroughRoute: boolean;
}

export interface IpAccessPreviewEvaluation {
  readonly allowed: boolean;
  readonly reason?: "denylist" | "allowlist";
  readonly matchedRule?: string;
}

export function evaluateIpAccessPreview(
  input: EvaluateIpAccessPreviewInput,
): IpAccessPreviewEvaluation {
  if (!input.enabled) {
    return { allowed: true };
  }

  // Genuine local loopback exemption: requires BOTH peerIp & resolvedIp to be loopback,
  // AND no malformed/ambiguous proxy headers (prevents 127.0.0.1 reverse-proxy fallback bypass).
  const isGenuineDirectLoopback =
    input.alwaysAllowLoopback &&
    !input.malformedHeader &&
    !(input.hasProxyHeaders && input.source === "socket") &&
    isLoopbackIp(input.peerIp) &&
    isLoopbackIp(input.resolvedIp);

  if (isGenuineDirectLoopback) {
    return { allowed: true };
  }

  // Denylist ALWAYS wins and is enforced across ALL routes when enabled.
  if (input.denylist.length > 0) {
    for (const rule of input.denylist) {
      if (ipMatchesRule(input.resolvedIp, rule)) {
        return { allowed: false, reason: "denylist", matchedRule: rule };
      }
    }
  }

  // Allowlist enforcement according to whitelistScope.
  if (input.allowlist.length > 0) {
    if (input.whitelistScope === "all") {
      if (!ipMatchesAnyRule(input.resolvedIp, input.allowlist)) {
        return { allowed: false, reason: "allowlist" };
      }
    } else if (input.whitelistScope === "passthrough") {
      if (!input.isAuthenticatedGatewaySession && input.isPassthroughRoute) {
        if (!ipMatchesAnyRule(input.resolvedIp, input.allowlist)) {
          return { allowed: false, reason: "allowlist" };
        }
      }
    }
  }

  return { allowed: true };
}
