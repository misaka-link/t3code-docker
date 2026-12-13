import type { GatewayPersistedConfig } from "@t3-docker/shared";

// Strips ANSI CSI, OSC (`ESC ] ... BEL/ST`), and other ECMA-48 escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
// eslint-disable-next-line no-control-regex
const ANSI_CSI_AND_ESC_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
// eslint-disable-next-line no-control-regex
const OTHER_CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const URL_USERINFO_RE = /((?:https?|socks5h?|socks4a?|ftp):\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const SENSITIVE_QUERY_RE =
  /([?&](?:token|sig|signature|key|secret|auth|password|passwd|access_token|api_key|apikey|x-amz-[a-z-]+)=)[^&\s'"#]+/gi;
const AUTH_HEADER_RE =
  /((?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s'",;]+/gi;
const KNOWN_TOKEN_PREFIX_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{12,}|glpat-[A-Za-z0-9_-]{12,}|op_[A-Za-z0-9_-]{12,})\b/g;

const SENSITIVE_ENV_KEY_RE = /(TOKEN|SECRET|KEY|PASS|AUTH|CREDENTIAL|COOKIE)/i;
export const MAX_LOG_LINE_LENGTH = 4096;

export function stripAnsiAndOsc(input: string): string {
  return input
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_AND_ESC_RE, "")
    .replace(OTHER_CONTROL_CHARS_RE, "");
}

/**
 * Resolves carriage-return (`\r`) progress overwrite sequences on a single line,
 * keeping only the final visible segment (or the last non-empty segment if trailing `\r`).
 */
export function normalizeCarriageReturns(input: string): string {
  if (!input.includes("\r")) return input;
  const segments = input.split("\r");
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (seg.length > 0) return seg;
  }
  return "";
}

/**
 * Extracts runtime secret literals (proxy passwords, signed release URL query tokens,
 * and sensitive `workerEnv.customVars` values) for literal redaction from logs and errors.
 */
export function extractRuntimeSecrets(cfg: GatewayPersistedConfig): string[] {
  const secrets = new Set<string>();

  const collectFromUrl = (rawUrl: string | undefined) => {
    const trimmed = rawUrl?.trim();
    if (!trimmed) return;
    try {
      const parsed = new URL(trimmed);
      if (parsed.password && parsed.password.length >= 4) {
        secrets.add(parsed.password);
        try {
          const decoded = decodeURIComponent(parsed.password);
          if (decoded.length >= 4) secrets.add(decoded);
        } catch {
          // Ignore malformed percent-encoding
        }
      }
      for (const [k, v] of parsed.searchParams.entries()) {
        if (v.length >= 6 && SENSITIVE_ENV_KEY_RE.test(k)) {
          secrets.add(v);
        }
      }
    } catch {
      // Ignore unparseable URL
    }
  };

  collectFromUrl(cfg.workerEnv.httpProxy);
  collectFromUrl(cfg.workerEnv.httpsProxy);
  collectFromUrl(cfg.workerEnv.allProxy);
  collectFromUrl(cfg.releaseBaseUrl);

  for (const [k, v] of Object.entries(cfg.workerEnv.customVars ?? {})) {
    if (v.length >= 6 && SENSITIVE_ENV_KEY_RE.test(k)) {
      secrets.add(v);
    }
  }

  return Array.from(secrets).sort((a, b) => b.length - a.length);
}

/**
 * Sanitizes a log line or diagnostic error string before entering ring buffers, SSE streams,
 * or API error payloads. Strips ANSI/OSC escapes, normalizes `\r`, redacts proxy credentials,
 * auth headers, signed URL parameters, known secret token prefixes, and dynamic runtime secrets.
 */
export function sanitizeLogLine(
  raw: string,
  runtimeSecrets?: readonly string[],
  maxLength = MAX_LOG_LINE_LENGTH,
): string {
  let text = normalizeCarriageReturns(stripAnsiAndOsc(raw));
  text = text.replace(URL_USERINFO_RE, "$1***:***@");
  text = text.replace(SENSITIVE_QUERY_RE, "$1[REDACTED]");
  text = text.replace(AUTH_HEADER_RE, "$1[REDACTED]");
  text = text.replace(KNOWN_TOKEN_PREFIX_RE, "[REDACTED]");

  if (runtimeSecrets && runtimeSecrets.length > 0) {
    for (const secret of runtimeSecrets) {
      if (secret.length >= 4 && text.includes(secret)) {
        text = text.split(secret).join("[REDACTED]");
      }
    }
  }

  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength)} … [truncated]`;
  }
  return text;
}
