import { z } from "zod";
import {
  BROWSER_ENGINE_MODES,
  IMAGE_VARIANTS,
  PRE_SWITCH_SNAPSHOT_MODES,
  RELEASE_CHANNELS,
  SUPPORTED_LOCALES,
  THEME_MODES,
  type PreSwitchSnapshotMode,
} from "./constants.js";
import {
  ClientIpHeaderModeSchema,
  CustomRoutePathSchema,
  DesktopConfigSchema,
  DiskAutoCleanupConfigSchema,
  IpAccessControlConfigSchema,
  IpOrCidrSchema,
  ReleaseBaseUrlSchema,
  WorkerEnvConfigSchema,
} from "./config.schema.js";

export const SupervisorStateEnum = z.enum([
  "stopped",
  "starting",
  "healthy",
  "restarting",
  "updating",
  "maintenance",
  "degraded",
]);
export type SupervisorState = z.infer<typeof SupervisorStateEnum>;

export const DesktopStateEnum = z.enum([
  "unsupported",
  "hibernated",
  "waking",
  "running",
  "stopping",
  "degraded",
]);
export type DesktopState = z.infer<typeof DesktopStateEnum>;

export const BootstrapResponseSchema = z.object({
  suiteVersion: z.string(),
  variant: z.enum(IMAGE_VARIANTS),
  capabilities: z.object({
    desktopSupported: z.boolean(),
  }),
  setupRequired: z.boolean(),
  authenticated: z.boolean(),
  locale: z.enum(SUPPORTED_LOCALES),
  effectiveAppLocale: z.string().optional(),
  theme: z.enum(THEME_MODES),
  routes: z.object({
    adminPath: z.string(),
    vncPath: z.string(),
  }),
});
export type BootstrapResponse = z.infer<typeof BootstrapResponseSchema>;

export const SetupRequestSchema = z.object({
  password: z.string().min(6, "Password must be at least 6 characters").max(128),
  locale: z.enum(SUPPORTED_LOCALES).optional(),
  theme: z.enum(THEME_MODES).optional(),
  environmentLabel: z.string().trim().max(80).optional(),
});
export type SetupRequest = z.infer<typeof SetupRequestSchema>;

export const LoginRequestSchema = z.object({
  password: z.string().min(1).max(128),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const SupervisorStatusSchema = z.object({
  state: SupervisorStateEnum,
  pid: z.number().nullable(),
  uptimeSeconds: z.number(),
  upstreamUrl: z.string(),
  activeVersion: z.string().nullable(),
  environmentId: z.string().nullable(),
  sessionCookieName: z.string().nullable(),
  restartCount: z.number(),
  lastError: z.string().nullable(),
  system: z.object({
    platform: z.string(),
    arch: z.string(),
    memoryRssMb: z.number(),
    freeDiskMb: z.number().nullable(),
    headlessBrowserInstalled: z.boolean(),
  }),
});
export type SupervisorStatus = z.infer<typeof SupervisorStatusSchema>;

export const SupervisorActionRequestSchema = z.object({
  action: z.enum(["start", "stop", "restart", "doctor"]),
  async: z.boolean().optional(),
});
export type SupervisorActionRequest = z.infer<typeof SupervisorActionRequestSchema>;

export const BackgroundTaskDomainEnum = z.enum([
  "packages",
  "doctor",
  "snapshot",
  "versions",
  "connect",
  "desktop",
  "storage",
]);
export type BackgroundTaskDomain = z.infer<typeof BackgroundTaskDomainEnum>;

export const BackgroundTaskStatusEnum = z.enum([
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);
export type BackgroundTaskStatus = z.infer<typeof BackgroundTaskStatusEnum>;

export const BackgroundTaskTargetSchema = z.object({
  kind: z.string().optional(),
  id: z.string().optional(),
  action: z.string().optional(),
  name: z.string().optional(),
});
export type BackgroundTaskTarget = z.infer<typeof BackgroundTaskTargetSchema>;

export const BackgroundTaskSummarySchema = z.object({
  id: z.string(),
  domain: BackgroundTaskDomainEnum,
  action: z.string(),
  title: z.string(),
  target: BackgroundTaskTargetSchema.optional(),
  status: BackgroundTaskStatusEnum,
  phase: z.string().nullable(),
  percent: z.number().min(0).max(100).nullable(),
  cancellable: z.boolean(),
  startedAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  error: z.string().nullable(),
  logCount: z.number().int().nonnegative(),
  result: z.unknown().optional(),
});
export type BackgroundTaskSummary = z.infer<typeof BackgroundTaskSummarySchema>;

export const TaskLogEntrySchema = z.object({
  id: z.number().int().positive(),
  timestamp: z.string(),
  stream: z.enum(["stdout", "stderr", "system"]),
  line: z.string(),
});
export type TaskLogEntry = z.infer<typeof TaskLogEntrySchema>;

export const ReleaseItemSchema = z.object({
  version: z.string(),
  tagName: z.string(),
  channel: z.enum(RELEASE_CHANNELS),
  publishedAt: z.string(),
  notesSummary: z.string(),
  assetName: z.string().nullable(),
  assetSizeMb: z.number().nullable(),
  installed: z.boolean(),
  active: z.boolean(),
});
export type ReleaseItem = z.infer<typeof ReleaseItemSchema>;

export const VersionSwitchPhaseEnum = z.enum([
  "downloading",
  "verifying",
  "extracting",
  "snapshotting",
  "activating",
  "migrating",
]);
export type VersionSwitchPhase = z.infer<typeof VersionSwitchPhaseEnum>;

export const VersionSwitchProgressSchema = z.object({
  targetVersion: z.string(),
  phase: VersionSwitchPhaseEnum,
  percent: z.number().min(0).max(100).nullable(),
  downloadedMb: z.number().nullable(),
  totalMb: z.number().nullable(),
  attempt: z.number().int().min(1),
});
export type VersionSwitchProgress = z.infer<typeof VersionSwitchProgressSchema>;

export const PreSwitchSnapshotModeEnum = z.enum(PRE_SWITCH_SNAPSHOT_MODES);

export const VersionsOverviewSchema = z.object({
  channel: z.enum(RELEASE_CHANNELS),
  linkedUpdateSnapshotMode: PreSwitchSnapshotModeEnum.default("none"),
  maxRetainedVersions: z.number().int().min(0).max(50).default(3),
  activeVersion: z.string().nullable(),
  installedVersions: z.array(
    z.object({
      version: z.string(),
      installedAt: z.string(),
      sizeMb: z.number(),
      active: z.boolean(),
    }),
  ),
  remoteReleases: z.array(ReleaseItemSchema),
  updateAvailable: z.string().nullable(),
  switching: z.boolean(),
  switchProgress: VersionSwitchProgressSchema.nullable().optional(),
  lastOperationError: z.string().nullable(),
  remoteFetchError: z.string().nullable().optional(),
  activeTask: BackgroundTaskSummarySchema.nullable().optional(),
  lastTask: BackgroundTaskSummarySchema.nullable().optional(),
});
export type VersionsOverview = z.infer<typeof VersionsOverviewSchema>;

export const InstallVersionRequestSchema = z.object({
  version: z.string().min(1).max(80),
  channel: z.enum(RELEASE_CHANNELS).optional(),
  createSnapshotBeforeSwitch: z.boolean().optional(),
  snapshotMode: PreSwitchSnapshotModeEnum.optional(),
  async: z.boolean().optional(),
});
export type InstallVersionRequest = z.infer<typeof InstallVersionRequestSchema>;

export const PruneVersionsResponseSchema = z.object({
  ok: z.boolean(),
  deletedVersions: z.array(z.string()),
  freedMb: z.number().nonnegative(),
  overview: VersionsOverviewSchema,
});
export type PruneVersionsResponse = z.infer<typeof PruneVersionsResponseSchema>;

/**
 * Resolves the effective pre-switch snapshot scope from either the explicit 3-way
 * `snapshotMode` (`"none" | "config" | "full"`) or legacy boolean `createSnapshotBeforeSwitch`.
 * Defaults to `null` (no snapshot) when neither is set.
 */
export function resolvePreSwitchSnapshotScope(input: {
  readonly snapshotMode?: PreSwitchSnapshotMode | undefined;
  readonly createSnapshotBeforeSwitch?: boolean | undefined;
}): SnapshotScope | null {
  if (input.snapshotMode === "config" || input.snapshotMode === "full") {
    return input.snapshotMode;
  }
  if (input.snapshotMode === "none") {
    return null;
  }
  return input.createSnapshotBeforeSwitch === true ? "config" : null;
}

export const ConnectStateEnum = z.enum(["off", "signin", "authorizing", "pending", "on"]);
export type ConnectState = z.infer<typeof ConnectStateEnum>;

export const ConnectReachabilitySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("reachable"),
    checkedAt: z.string(),
    readyConnections: z
      .number()
      .int()
      .nullish()
      .transform((v) => v ?? null),
    protocol: z
      .string()
      .nullish()
      .transform((v) => v ?? null),
  }),
  z.object({
    status: z.literal("unreachable"),
    checkedAt: z.string(),
    cause: z.string(),
    reason: z.string(),
    hint: z
      .string()
      .nullish()
      .transform((v) => v ?? null),
    fix: z.string(),
  }),
]);
export type ConnectReachability = z.infer<typeof ConnectReachabilitySchema>;

export const ConnectHostRequestStatusEnum = z.enum([
  "pending",
  "approved",
  "linked",
  "cancelled",
  "rejected",
  "expired",
  "failed",
]);
export type ConnectHostRequestStatus = z.infer<typeof ConnectHostRequestStatusEnum>;

export const ConnectHostRequestSchema = z.object({
  requestId: z.string(),
  status: ConnectHostRequestStatusEnum,
  code: z.string(),
  forAddress: z.string(),
  expiresAt: z.string(),
  lastError: z.string().nullable(),
});
export type ConnectHostRequest = z.infer<typeof ConnectHostRequestSchema>;

export const ConnectHostEnrollRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/u, "Enter a valid email address."),
});
export type ConnectHostEnrollRequest = z.infer<typeof ConnectHostEnrollRequestSchema>;

export const ConnectStatusSchema = z.object({
  state: ConnectStateEnum,
  desired: z.boolean(),
  authenticated: z.boolean(),
  linked: z.boolean(),
  revoked: z.boolean(),
  relayHost: z.string().nullable(),
  publicHostname: z.string().nullable().optional(),
  publishAgentActivity: z.boolean(),
  holdWebhooksWhileOffline: z.boolean().nullable(),
  reachability: ConnectReachabilitySchema.nullable().optional(),
  hostRequestSupported: z.boolean().optional(),
  hostRequest: ConnectHostRequestSchema.nullable().optional(),
  deviceAuth: z
    .object({
      verificationUrl: z.string().nullable(),
      userCode: z.string().nullable(),
      expiresInSeconds: z.number().nullable(),
      identity: z.string().nullable(),
      installingRelayClient: z.boolean().optional(),
      error: z.string().nullable(),
    })
    .nullable(),
  devices: z.array(
    z.object({
      id: z.string(),
      code: z.string().optional(),
      label: z.string(),
      status: z.enum(["pending", "approved"]),
      createdAt: z.string().optional(),
    }),
  ),
});
export type ConnectStatus = z.infer<typeof ConnectStatusSchema>;

export const ConnectToggleRequestSchema = z.object({
  enabled: z.boolean(),
  restartImmediately: z.boolean().default(true),
});
export type ConnectToggleRequest = z.infer<typeof ConnectToggleRequestSchema>;

export const ConnectPreferencesRequestSchema = z.object({
  publishAgentActivity: z.boolean().optional(),
  holdWebhooksWhileOffline: z.boolean().optional(),
});
export type ConnectPreferencesRequest = z.infer<typeof ConnectPreferencesRequestSchema>;

export const ConnectDeviceActionSchema = z.object({
  action: z.enum(["approve", "revoke"]),
});
export type ConnectDeviceAction = z.infer<typeof ConnectDeviceActionSchema>;

export const DesktopStatusSchema = z.object({
  supported: z.boolean(),
  state: DesktopStateEnum,
  pid: z.number().nullable(),
  activeConnections: z.number(),
  idleSeconds: z.number(),
  autoSleepRemainingSeconds: z.number().nullable(),
  activeLocale: z.string(),
  t3DesktopRunning: z.boolean(),
  chromiumRunning: z.boolean(),
  config: DesktopConfigSchema,
  lastError: z.string().nullable(),
});
export type DesktopStatus = z.infer<typeof DesktopStatusSchema>;

export const DesktopActionRequestSchema = z.object({
  action: z.enum(["start", "stop", "restart", "launch-t3-desktop", "launch-chromium"]),
  async: z.boolean().optional(),
});
export type DesktopActionRequest = z.infer<typeof DesktopActionRequestSchema>;

export const ProvidersOverviewSchema = z.object({
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      binary: z.string(),
      npmPackage: z.string().optional(),
      managedByT3: z.boolean().optional(),
      installed: z.boolean(),
      version: z.string().nullable(),
      installHint: z.string(),
    }),
  ),
  toolchains: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      category: z.enum(["language", "forge", "secret"]),
      binary: z.string(),
      installed: z.boolean(),
      version: z.string().nullable(),
    }),
  ),
  workerEnv: WorkerEnvConfigSchema,
  browserMode: z.enum(BROWSER_ENGINE_MODES),
  desktopBrowserMcpEnabled: z.boolean(),
  headlessPlaywrightMcpEnabled: z.boolean(),
  busyTask: z.string().nullable(),
  activeTask: BackgroundTaskSummarySchema.nullable().optional(),
  lastTask: BackgroundTaskSummarySchema.nullable().optional(),
});
export type ProvidersOverview = z.infer<typeof ProvidersOverviewSchema>;

export const UpdateBrowserModeRequestSchema = z.object({
  mode: z.enum(BROWSER_ENGINE_MODES).optional(),
  desktopBrowserMcp: z.boolean().optional(),
  headlessPlaywrightMcp: z.boolean().optional(),
});
export type UpdateBrowserModeRequest = z.infer<typeof UpdateBrowserModeRequestSchema>;

export const UpdateWorkerEnvRequestSchema = z.object({
  workerEnv: WorkerEnvConfigSchema.partial().default({}),
  restartServer: z.boolean().optional(),
});
export type UpdateWorkerEnvRequest = z.infer<typeof UpdateWorkerEnvRequestSchema>;

export const PackageMutationRequestSchema = z.object({
  kind: z.enum(["agent", "toolchain"]),
  id: z.string().min(1).max(64),
  action: z.enum(["install", "upgrade", "uninstall"]),
  async: z.boolean().optional(),
});
export type PackageMutationRequest = z.infer<typeof PackageMutationRequestSchema>;

export const SnapshotScopeEnum = z.enum(["config", "full"]);
export type SnapshotScope = z.infer<typeof SnapshotScopeEnum>;

export const SnapshotItemSchema = z.object({
  id: z.string(),
  filename: z.string(),
  scope: SnapshotScopeEnum,
  note: z.string(),
  createdAt: z.string(),
  sizeBytes: z.number(),
  suiteVersion: z.string(),
  t3Version: z.string().nullable(),
  sha256: z.string(),
});
export type SnapshotItem = z.infer<typeof SnapshotItemSchema>;

export const CreateSnapshotRequestSchema = z.object({
  scope: SnapshotScopeEnum.default("full"),
  note: z.string().max(120).default(""),
  async: z.boolean().optional(),
});
export type CreateSnapshotRequest = z.infer<typeof CreateSnapshotRequestSchema>;

export const RestoreSnapshotRequestSchema = z.object({
  scope: SnapshotScopeEnum.default("full"),
  async: z.boolean().optional(),
});
export type RestoreSnapshotRequest = z.infer<typeof RestoreSnapshotRequestSchema>;

export const ClientIpSourceSchema = z.enum([
  "socket",
  "socket-untrusted-peer",
  "x-forwarded-for",
  "x-real-ip",
  "cf-connecting-ip",
  "true-client-ip",
]);
export type ClientIpSource = z.infer<typeof ClientIpSourceSchema>;

export const T3ClientSessionSchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  subject: z.string().optional(),
  method: z.string().optional(),
  connected: z.boolean().optional(),
  createdAt: z.string().optional(),
  lastConnectedAt: z.string().nullable().optional(),
  expiresAt: z.string().optional(),
  client: z
    .object({
      ipAddress: z.string().optional(),
      deviceType: z.string().optional(),
      os: z.string().optional(),
      browser: z.string().optional(),
    })
    .optional(),
});
export type T3ClientSession = z.infer<typeof T3ClientSessionSchema>;

export const BulkRevokeSessionsRequestSchema = z.object({
  sessionIds: z.array(z.string().trim().min(1).max(128)).min(1).max(200),
});
export type BulkRevokeSessionsRequest = z.infer<typeof BulkRevokeSessionsRequestSchema>;

export const PruneIdleSessionsRequestSchema = z.object({
  idleDays: z.number().int().min(1).max(365),
  includeCloudConnect: z.boolean().default(false),
});
export type PruneIdleSessionsRequest = z.infer<typeof PruneIdleSessionsRequestSchema>;

export const RevokeSessionsResultSchema = z.object({
  ok: z.boolean(),
  revokedIds: z.array(z.string()),
  failedIds: z.array(z.string()),
  skippedCount: z.number().int().nonnegative(),
  remainingCount: z.number().int().nonnegative().optional(),
  serverTimeMs: z.number().int().nonnegative().optional(),
  sessions: z.array(T3ClientSessionSchema),
});
export type RevokeSessionsResult = z.infer<typeof RevokeSessionsResultSchema>;

export const SESSION_VNC_DESKTOP_LABEL = "gw-vnc-desktop";
const DAY_MS = 86_400_000;

/**
 * Returns the epoch millisecond timestamp of a session's last observed activity
 * (`Math.max(lastConnectedAt, createdAt)` when both are valid so clock skew never makes
 * last activity look older than issuance), or `null` if unknown.
 */
export function getSessionLastActivityMs(
  session: Pick<T3ClientSession, "lastConnectedAt" | "createdAt">,
): number | null {
  const parseIso = (val: string | null | undefined): number | null => {
    if (typeof val !== "string" || val.trim() === "") return null;
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : null;
  };
  const lastMs = parseIso(session.lastConnectedAt);
  const createdMs = parseIso(session.createdAt);
  if (lastMs !== null && createdMs !== null) {
    return Math.max(lastMs, createdMs);
  }
  return lastMs ?? createdMs;
}

/**
 * Shared deterministic selector for idle session pruning used by both Gateway backend and Console UI.
 * Fail-closed when presence/activity telemetry is absent (`connected !== false` or
 * `lastConnectedAt === undefined`, e.g. legacy T3 versions), never selecting online sessions.
 * Protects `subject === "cloud-connect"` (unless `includeCloudConnect: true`) because revoking a
 * T3 Connect device session also revokes that device's trust, and protects `gw-vnc-desktop` when
 * `protectVncDesktop: true`.
 */
export function selectIdleSessionsToPrune<
  T extends Pick<
    T3ClientSession,
    "id" | "label" | "subject" | "connected" | "lastConnectedAt" | "createdAt"
  >,
>(params: {
  readonly sessions: readonly T[];
  readonly idleDays: number;
  readonly nowMs?: number;
  readonly includeCloudConnect?: boolean;
  readonly protectVncDesktop?: boolean;
}): {
  readonly candidates: T[];
  readonly skippedOnlineCount: number;
  readonly skippedProtectedCount: number;
} {
  if (!Number.isFinite(params.idleDays) || params.idleDays <= 0) {
    return { candidates: [], skippedOnlineCount: 0, skippedProtectedCount: 0 };
  }
  const nowMs = params.nowMs ?? Date.now();
  const cutoffMs = nowMs - params.idleDays * DAY_MS;
  const candidates: T[] = [];
  let skippedOnlineCount = 0;
  let skippedProtectedCount = 0;

  for (const session of params.sessions) {
    if (session.connected === true) {
      skippedOnlineCount += 1;
      continue;
    }
    // Fail closed when presence/activity telemetry is missing (older T3 versions omit both fields)
    if (session.connected !== false || session.lastConnectedAt === undefined) {
      skippedProtectedCount += 1;
      continue;
    }
    if (!params.includeCloudConnect && session.subject === "cloud-connect") {
      skippedProtectedCount += 1;
      continue;
    }
    if (params.protectVncDesktop && session.label === SESSION_VNC_DESKTOP_LABEL) {
      skippedProtectedCount += 1;
      continue;
    }
    const lastMs = getSessionLastActivityMs(session);
    if (lastMs === null) {
      skippedProtectedCount += 1;
      continue;
    }
    if (lastMs <= cutoffMs) {
      candidates.push(session);
    }
  }

  return { candidates, skippedOnlineCount, skippedProtectedCount };
}

export const ClientNetworkDiagnosticsSchema = z.object({
  resolvedIp: z.string(),
  peerIp: z.string(),
  source: ClientIpSourceSchema,
  trustedPeer: z.boolean(),
  trustProxy: z.boolean(),
  clientIpHeader: ClientIpHeaderModeSchema,
  trustedProxiesCount: z.number().int().nonnegative(),
  xForwardedFor: z.string().nullable(),
  xRealIp: z.string().nullable(),
  cfConnectingIp: z.string().nullable(),
  trueClientIp: z.string().nullable(),
  xForwardedProto: z.string().nullable(),
  xForwardedHost: z.string().nullable(),
});
export type ClientNetworkDiagnostics = z.infer<typeof ClientNetworkDiagnosticsSchema>;

export const UpdateGatewaySettingsRequestSchema = z.object({
  adminPath: CustomRoutePathSchema.optional(),
  vncPath: CustomRoutePathSchema.optional(),
  environmentLabel: z.string().trim().max(80).optional(),
  locale: z.enum(SUPPORTED_LOCALES).optional(),
  theme: z.enum(THEME_MODES).optional(),
  trustProxy: z.boolean().optional(),
  publicUrl: z.string().max(256).optional(),
  allowPublicWebhooks: z.boolean().optional(),
  allowGuestSharing: z.boolean().optional(),
  allowExternalMcp: z.boolean().optional(),
  allowNativeClientPassthrough: z.boolean().optional(),
  clientIpHeader: ClientIpHeaderModeSchema.optional(),
  trustedProxies: z.array(IpOrCidrSchema).max(64).optional(),
  ipAccessControl: IpAccessControlConfigSchema.partial().optional(),
  releaseChannel: z.enum(RELEASE_CHANNELS).optional(),
  releaseBaseUrl: ReleaseBaseUrlSchema.optional(),
  linkedUpdateSnapshotMode: PreSwitchSnapshotModeEnum.optional(),
  maxRetainedVersions: z.number().int().min(0).max(50).optional(),
  sessionAutoPruneDays: z.number().int().min(0).max(365).optional(),
  diskCleanup: DiskAutoCleanupConfigSchema.partial().optional(),
  newPassword: z.string().min(6).max(128).optional(),
  revokeAllSessions: z.boolean().default(false),
});
export type UpdateGatewaySettingsRequest = z.infer<typeof UpdateGatewaySettingsRequestSchema>;

export const PortableEnvironmentBundleSchema = z.object({
  connectionId: z.string().min(1),
  environmentId: z.string().min(1),
  label: z.string(),
  httpBaseUrl: z.string().min(1),
  wsBaseUrl: z.string().min(1),
  bearerToken: z.string().min(1),
});
export type PortableEnvironmentBundle = z.infer<typeof PortableEnvironmentBundleSchema>;

export const ClientSyncStateSchema = z.object({
  localEnvironmentId: z.string().nullable(),
  autoSyncOnLogin: z.boolean(),
  clientSettings: z.record(z.string(), z.unknown()),
  webExtras: z.record(z.string(), z.string()),
  portableEnvironments: z.array(PortableEnvironmentBundleSchema),
  relayTargets: z.array(
    z.object({
      environmentId: z.string(),
      label: z.string(),
    }),
  ),
  updatedAt: z.string().nullable(),
});
export type ClientSyncState = z.infer<typeof ClientSyncStateSchema>;

export const ClientSyncPushRequestSchema = z.object({
  clientSettings: z.record(z.string(), z.unknown()).optional(),
  webExtras: z.record(z.string(), z.string()).optional(),
  portableEnvironments: z.array(PortableEnvironmentBundleSchema).optional(),
  autoSyncOnLogin: z.boolean().optional(),
});
export type ClientSyncPushRequest = z.infer<typeof ClientSyncPushRequestSchema>;

// ---------------------------------------------------------------------------
// Storage Inspection & Disk Cleanup Contracts
// ---------------------------------------------------------------------------

export const DiskCleanupCategoryIdEnum = z.enum([
  "pkg_caches",
  "updater_and_temp",
  "codex_tmp_backups",
  "old_managed_tools",
  "old_snapshots",
  "antigravity_scratch",
  "rotated_logs",
  "v8_browser_caches",
]);
export type DiskCleanupCategoryId = z.infer<typeof DiskCleanupCategoryIdEnum>;

export const DISK_CLEANUP_AUTO_SAFE_CATEGORIES: readonly DiskCleanupCategoryId[] = [
  "pkg_caches",
  "updater_and_temp",
  "codex_tmp_backups",
  "old_managed_tools",
  "antigravity_scratch",
  "rotated_logs",
];

export const DiskCleanupGroupEnum = z.enum(["caches", "snapshots", "logs_and_temp"]);
export type DiskCleanupGroup = z.infer<typeof DiskCleanupGroupEnum>;

export const DiskCleanupRiskEnum = z.enum(["safe", "caution"]);
export type DiskCleanupRisk = z.infer<typeof DiskCleanupRiskEnum>;

export const DiskCleanupScanOptionsSchema = z.object({
  snapshotKeepCount: z.coerce.number().int().min(0).max(50).default(2),
  scratchMinAgeDays: z.coerce.number().int().min(1).max(365).default(1),
  logMinAgeDays: z.coerce.number().int().min(1).max(365).default(7),
});
export type DiskCleanupScanOptions = z.infer<typeof DiskCleanupScanOptionsSchema>;

export const DiskVolumeUsageSchema = z.object({
  id: z.enum(["data", "home", "workspace", "root"]),
  mountPath: z.string(),
  totalBytes: z.number().nonnegative(),
  usedBytes: z.number().nonnegative(),
  freeBytes: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  sameDeviceAs: z.string().optional(),
});
export type DiskVolumeUsage = z.infer<typeof DiskVolumeUsageSchema>;

export const DiskDirectoryBreakdownSchema = z.object({
  id: z.string(),
  path: z.string(),
  sizeBytes: z.number().nonnegative(),
});
export type DiskDirectoryBreakdown = z.infer<typeof DiskDirectoryBreakdownSchema>;

export const DiskCleanupSampleItemSchema = z.object({
  path: z.string(),
  sizeBytes: z.number().nonnegative(),
  mtimeIso: z.string().nullable().optional(),
});
export type DiskCleanupSampleItem = z.infer<typeof DiskCleanupSampleItemSchema>;

export const DiskCleanupCategoryReportSchema = z.object({
  id: DiskCleanupCategoryIdEnum,
  group: DiskCleanupGroupEnum,
  risk: DiskCleanupRiskEnum,
  defaultSelected: z.boolean(),
  reclaimableBytes: z.number().nonnegative(),
  itemCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  blockedReason: z.string().nullable(),
  protectedNote: z.string().nullable().optional(),
  samples: z.array(DiskCleanupSampleItemSchema),
});
export type DiskCleanupCategoryReport = z.infer<typeof DiskCleanupCategoryReportSchema>;

export const DiskCleanupReportResponseSchema = z.object({
  scannedAt: z.string(),
  durationMs: z.number().nonnegative(),
  options: DiskCleanupScanOptionsSchema,
  volumes: z.array(DiskVolumeUsageSchema),
  breakdown: z.array(DiskDirectoryBreakdownSchema),
  totalReclaimableBytes: z.number().nonnegative(),
  defaultSelectedReclaimableBytes: z.number().nonnegative(),
  categories: z.array(DiskCleanupCategoryReportSchema),
  autoCleanup: DiskAutoCleanupConfigSchema,
});
export type DiskCleanupReportResponse = z.infer<typeof DiskCleanupReportResponseSchema>;

export const DiskCleanupRunRequestSchema = z.object({
  categories: z.array(DiskCleanupCategoryIdEnum).min(1).max(16),
  snapshotKeepCount: z.number().int().min(0).max(50).default(2),
  scratchMinAgeDays: z.number().int().min(1).max(365).default(1),
  logMinAgeDays: z.number().int().min(1).max(365).default(7),
  async: z.boolean().optional(),
});
export type DiskCleanupRunRequest = z.infer<typeof DiskCleanupRunRequestSchema>;

export const DiskCleanupCategoryResultSchema = z.object({
  id: DiskCleanupCategoryIdEnum,
  deletedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  freedBytes: z.number().nonnegative(),
  errors: z.array(z.string()),
});
export type DiskCleanupCategoryResult = z.infer<typeof DiskCleanupCategoryResultSchema>;

export const DiskCleanupRunResultSchema = z.object({
  startedAt: z.string(),
  finishedAt: z.string(),
  totalFreedBytes: z.number().nonnegative(),
  totalDeletedCount: z.number().int().nonnegative(),
  totalFailedCount: z.number().int().nonnegative(),
  categories: z.array(DiskCleanupCategoryResultSchema),
});
export type DiskCleanupRunResult = z.infer<typeof DiskCleanupRunResultSchema>;
