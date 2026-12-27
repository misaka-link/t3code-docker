import { z } from "zod";
import {
  BROWSER_ENGINE_MODES,
  DEFAULT_LOCALE,
  IMAGE_VARIANTS,
  PRE_SWITCH_SNAPSHOT_MODES,
  RELEASE_CHANNELS,
  RESERVED_ROUTE_PREFIXES,
  SUPPORTED_LOCALES,
  THEME_MODES,
  type BrowserEngineMode,
} from "./constants.js";
import {
  canonicalizeIpOrCidr,
  isValidIpOrCidr,
  parseIpOrCidrListInput,
} from "./ip-utils.js";

export function normalizeRoutePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withLeading === "/") return "/";
  return withLeading.replace(/\/+$/, "");
}

export function isReservedRoutePath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  for (const reserved of RESERVED_ROUTE_PREFIXES) {
    const r = reserved.toLowerCase();
    if (r === "/") {
      if (lower === "/") return true;
      continue;
    }
    if (lower === r || lower.startsWith(`${r}/`)) {
      return true;
    }
  }
  return false;
}

export const CustomRoutePathSchema = z
  .string()
  .transform(normalizeRoutePath)
  .refine((val) => /^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(val), {
    message: "Path must start with '/' and contain only letters, digits, '-' or '_'.",
  })
  .refine((val) => !isReservedRoutePath(val), {
    message: "Path collides with a reserved T3 Code or gateway internal route.",
  });

export const DesktopConfigSchema = z.object({
  width: z.number().int().min(800).max(3840).default(1920),
  height: z.number().int().min(600).max(2160).default(1080),
  idleTimeoutMinutes: z.number().int().min(0).max(1440).default(30),
  autoStartT3Desktop: z.boolean().default(true),
  browserMode: z.enum(BROWSER_ENGINE_MODES).default("native"),
  enableDesktopBrowserMcp: z.boolean().default(false),
  enableHeadlessPlaywrightMcp: z.boolean().default(false),
  cdpPort: z.number().int().min(1024).max(65535).default(9222),
  languageOverride: z.string().default(""),
});
export type DesktopConfig = z.infer<typeof DesktopConfigSchema>;

export function resolveEffectiveBrowserMode(
  mode: BrowserEngineMode,
  desktopSupported = true,
): BrowserEngineMode {
  return mode === "desktop" && !desktopSupported ? "native" : mode;
}

export const WorkerEnvConfigSchema = z.object({
  environmentLabel: z.string().trim().max(80).default(""),
  disableT3Telemetry: z.boolean().default(true),
  disableAntigravityTelemetry: z.boolean().default(true),
  httpProxy: z.string().default(""),
  httpsProxy: z.string().default(""),
  allProxy: z.string().default(""),
  noProxy: z.string().default("localhost,127.0.0.1,::1"),
  customVars: z
    .record(
      z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "Invalid environment variable name"),
      z.string(),
    )
    .default({}),
});
export type WorkerEnvConfig = z.infer<typeof WorkerEnvConfigSchema>;

export const ReleaseBaseUrlSchema = z
  .string()
  .trim()
  .max(2048, "Release base URL must be at most 2048 characters")
  .refine(
    (val) => {
      if (val === "") return true;
      try {
        const parsed = new URL(val);
        return parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "Release base URL must be empty or a valid http(s) URL." },
  );

export const ClientIpHeaderModeSchema = z.enum([
  "auto",
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
]);
export type ClientIpHeaderMode = z.infer<typeof ClientIpHeaderModeSchema>;

export const IpAccessScopeSchema = z.enum(["all", "passthrough"]);
export type IpAccessScope = z.infer<typeof IpAccessScopeSchema>;

export const IpOrCidrSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((v) => isValidIpOrCidr(v), "Must be a valid IPv4/IPv6 address or CIDR range")
  .transform((v) => canonicalizeIpOrCidr(v) ?? v);

export const IpAccessControlConfigSchema = z.object({
  enabled: z.boolean().default(false),
  whitelistScope: IpAccessScopeSchema.default("all"),
  alwaysAllowLoopback: z.boolean().default(true),
  allowlist: z.array(IpOrCidrSchema).max(256).default([]),
  denylist: z.array(IpOrCidrSchema).max(256).default([]),
});
export type IpAccessControlConfig = z.infer<typeof IpAccessControlConfigSchema>;

export const DiskAutoCleanupConfigSchema = z.object({
  enabled: z.boolean().default(false),
  intervalHours: z.number().int().min(6).max(720).default(24),
  snapshotKeepCount: z.number().int().min(1).max(50).default(2),
  scratchMinAgeDays: z.number().int().min(1).max(365).default(1),
  logMinAgeDays: z.number().int().min(1).max(365).default(7),
  includeOldSnapshots: z.boolean().default(false),
});
export type DiskAutoCleanupConfig = z.infer<typeof DiskAutoCleanupConfigSchema>;

const BaseGatewayPersistedConfigSchema = z.object({
  adminPath: CustomRoutePathSchema.default("/admin"),
  vncPath: CustomRoutePathSchema.default("/vnc"),
  locale: z.enum(SUPPORTED_LOCALES).default(DEFAULT_LOCALE),
  theme: z.enum(THEME_MODES).default("dark"),
  trustProxy: z.boolean().default(false),
  publicUrl: z.string().default(""),
  allowPublicWebhooks: z.boolean().default(false),
  allowGuestSharing: z.boolean().default(false),
  allowExternalMcp: z.boolean().default(false),
  allowNativeClientPassthrough: z.boolean().default(false),
  clientIpHeader: ClientIpHeaderModeSchema.default("auto"),
  trustedProxies: z.array(IpOrCidrSchema).max(64).default([]),
  ipAccessControl: IpAccessControlConfigSchema.default({}),
  releaseChannel: z.enum(RELEASE_CHANNELS).default("stable"),
  releaseBaseUrl: ReleaseBaseUrlSchema.default(""),
  linkedUpdateSnapshotMode: z.enum(PRE_SWITCH_SNAPSHOT_MODES).default("none"),
  maxRetainedVersions: z.number().int().min(0).max(50).default(3),
  sessionAutoPruneDays: z.number().int().min(0).max(365).default(0),
  diskCleanup: DiskAutoCleanupConfigSchema.default({}),
  autoSyncClientConfig: z.boolean().default(true),
  desktop: DesktopConfigSchema.default({}),
  workerEnv: WorkerEnvConfigSchema.default({}),
});

export const GatewayPersistedConfigSchema = BaseGatewayPersistedConfigSchema.refine(
  (cfg) => {
    const a = cfg.adminPath.toLowerCase();
    const v = cfg.vncPath.toLowerCase();
    return a !== v && !a.startsWith(`${v}/`) && !v.startsWith(`${a}/`);
  },
  {
    message: "adminPath and vncPath must not be identical or nested within each other.",
    path: ["vncPath"],
  },
);
export type GatewayPersistedConfig = z.infer<typeof GatewayPersistedConfigSchema>;

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess(
    (val) => (typeof val === "string" && val.trim() === "" ? undefined : val),
    schema.optional(),
  );

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((val) => {
    if (typeof val === "boolean") return val;
    if (!val) return undefined;
    const norm = val.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(norm)) return true;
    if (["0", "false", "no", "off"].includes(norm)) return false;
    return undefined;
  });

const ipOrCidrListFromEnv = (envName: string, maxItems: number) =>
  emptyToUndefined(
    z.string().superRefine((val, ctx) => {
      const parsed = parseIpOrCidrListInput(val);
      if (parsed.invalid.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} contains invalid IP/CIDR entries: ${parsed.invalid.slice(0, 5).join(", ")}`,
        });
      }
      if (parsed.valid.length > maxItems) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `${envName} exceeds maximum of ${maxItems} entries (got ${parsed.valid.length}).`,
        });
      }
    }),
  );

export const GatewayEnvSchema = z.object({
  PROXY_PORT: z.coerce.number().int().min(1).max(65535).default(3080),
  PROXY_HOST: z.string().default("0.0.0.0"),
  T3_UPSTREAM_HOST: z.string().default("127.0.0.1"),
  T3_UPSTREAM_PORT: z.coerce.number().int().min(1).max(65535).default(3773),
  NOVNC_UPSTREAM_PORT: z.coerce.number().int().min(1).max(65535).default(6080),
  AUTH_TOKEN: emptyToUndefined(z.string()),
  SESSION_SECRET: emptyToUndefined(z.string()),
  ADMIN_PATH: emptyToUndefined(CustomRoutePathSchema),
  VNC_PATH: emptyToUndefined(CustomRoutePathSchema),
  ENVIRONMENT_LABEL: emptyToUndefined(z.string().trim().max(80)),
  T3CODE_ENVIRONMENT_LABEL: emptyToUndefined(z.string().trim().max(80)),
  DEFAULT_LOCALE: emptyToUndefined(z.enum(SUPPORTED_LOCALES)),
  RELEASE_CHANNEL: emptyToUndefined(z.enum(RELEASE_CHANNELS)),
  RELEASE_BASE_URL: emptyToUndefined(ReleaseBaseUrlSchema),
  T3CODE_RELEASE_BASE_URL: emptyToUndefined(ReleaseBaseUrlSchema),
  LINKED_UPDATE_SNAPSHOT_MODE: emptyToUndefined(z.enum(PRE_SWITCH_SNAPSHOT_MODES)),
  MAX_RETAINED_VERSIONS: emptyToUndefined(z.coerce.number().int().min(0).max(50)),
  SESSION_AUTO_PRUNE_DAYS: emptyToUndefined(z.coerce.number().int().min(0).max(365)),
  DISK_AUTO_CLEANUP_ENABLED: booleanFromEnv,
  DISK_AUTO_CLEANUP_INTERVAL_HOURS: emptyToUndefined(z.coerce.number().int().min(6).max(720)),
  DISK_SNAPSHOT_KEEP_COUNT: emptyToUndefined(z.coerce.number().int().min(1).max(50)),
  DISK_SCRATCH_MIN_AGE_DAYS: emptyToUndefined(z.coerce.number().int().min(1).max(365)),
  DISK_LOG_MIN_AGE_DAYS: emptyToUndefined(z.coerce.number().int().min(1).max(365)),
  DISK_AUTO_CLEANUP_SNAPSHOTS: booleanFromEnv,
  TRUST_PROXY: booleanFromEnv,
  PUBLIC_URL: emptyToUndefined(z.string()),
  ALLOW_PUBLIC_WEBHOOKS: booleanFromEnv,
  ALLOW_GUEST_SHARING: booleanFromEnv,
  ALLOW_EXTERNAL_MCP: booleanFromEnv,
  ALLOW_NATIVE_CLIENT_PASSTHROUGH: booleanFromEnv,
  CLIENT_IP_HEADER: emptyToUndefined(ClientIpHeaderModeSchema),
  TRUSTED_PROXIES: ipOrCidrListFromEnv("TRUSTED_PROXIES", 64),
  IP_ACCESS_ENABLED: booleanFromEnv,
  IP_WHITELIST_SCOPE: emptyToUndefined(IpAccessScopeSchema),
  IP_ALLOWLIST: ipOrCidrListFromEnv("IP_ALLOWLIST", 256),
  IP_DENYLIST: ipOrCidrListFromEnv("IP_DENYLIST", 256),
  T3GW_VARIANT: z.enum(IMAGE_VARIANTS).default("full"),
  T3GW_DATA_DIR: z.string().default("/data/gateway"),
  T3CODE_HOME: z.string().default("/data/t3"),
  T3GW_PROVIDERS_DIR: z.string().default("/data/providers"),
  T3GW_SNAPSHOTS_DIR: z.string().default("/data/snapshots"),
  T3_WORKSPACE: z.string().default("/workspace"),
  CODER_HOME: z.string().default("/home/coder"),
  CODER_USER: z.string().default(""),
  T3_BIN_PATH: z.string().default(""),
  T3_DESKTOP_BIN_PATH: z.string().default(""),
  CONSOLE_DIST_DIR: z.string().default(""),
  VERSIONS_MIN_FREE_MB: z.coerce.number().int().min(128).default(1536),
  T3_PREINSTALL: z.enum(["core", "all", "none"]).default("core"),
  DESKTOP_WIDTH: emptyToUndefined(z.coerce.number().int().min(800).max(3840)),
  DESKTOP_HEIGHT: emptyToUndefined(z.coerce.number().int().min(600).max(2160)),
  DESKTOP_IDLE_MINUTES: emptyToUndefined(z.coerce.number().int().min(0).max(1440)),
  DISABLE_TELEMETRY: booleanFromEnv,
  DISABLE_T3_TELEMETRY: booleanFromEnv,
  DISABLE_ANTIGRAVITY_TELEMETRY: booleanFromEnv,
  HTTP_PROXY: emptyToUndefined(z.string()),
  HTTPS_PROXY: emptyToUndefined(z.string()),
  ALL_PROXY: emptyToUndefined(z.string()),
  NO_PROXY: emptyToUndefined(z.string()),
});
export type GatewayEnv = z.infer<typeof GatewayEnvSchema>;
