import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  GatewayPersistedConfigSchema,
  parseIpOrCidrListInput,
  type GatewayEnv,
  type GatewayPersistedConfig,
} from "@t3-docker/shared";
import { readJsonWithSchema, writeFileAtomic } from "../utils/atomic-fs.js";

export type GatewayPersistedConfigPatch = Omit<
  Partial<GatewayPersistedConfig>,
  "desktop" | "workerEnv" | "ipAccessControl" | "diskCleanup"
> & {
  readonly desktop?: Partial<GatewayPersistedConfig["desktop"]> | undefined;
  readonly workerEnv?: Partial<GatewayPersistedConfig["workerEnv"]> | undefined;
  readonly ipAccessControl?: Partial<GatewayPersistedConfig["ipAccessControl"]> | undefined;
  readonly diskCleanup?: Partial<GatewayPersistedConfig["diskCleanup"]> | undefined;
};

function mergeDefined<T extends Record<string, unknown>>(base: T, patch?: Partial<T>): T {
  if (!patch) return base;
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      (next as Record<string, unknown>)[key] = value;
    }
  }
  return next;
}

export type ConfigChangeListener = (
  next: GatewayPersistedConfig,
  prev: GatewayPersistedConfig,
) => void;

export class ConfigStore {
  private readonly configFilePath: string;
  private current: GatewayPersistedConfig;
  private readonly listeners = new Set<ConfigChangeListener>();
  private writeQueue: Promise<void> = Promise.resolve();

  public constructor(
    private readonly env: GatewayEnv,
    initial?: GatewayPersistedConfig,
  ) {
    this.configFilePath = path.join(env.T3GW_DATA_DIR, "gateway.config.json");
    this.current = initial ?? GatewayPersistedConfigSchema.parse({});
  }

  public async init(): Promise<GatewayPersistedConfig> {
    let loaded: GatewayPersistedConfig | null = null;
    try {
      loaded = await readJsonWithSchema(this.configFilePath, GatewayPersistedConfigSchema);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        loaded = null;
      } else {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backupPath = `${this.configFilePath}.corrupt.${stamp}`;
        await fs
          .copyFile(this.configFilePath, backupPath)
          .then(() => fs.chmod(backupPath, 0o600).catch(() => undefined))
          .catch(async () => {
            await fs.rename(this.configFilePath, backupPath).catch(() => undefined);
          });
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Refusing to start with corrupt persisted gateway config at ${this.configFilePath} (backed up to ${backupPath}): ${detail}`,
          { cause: err },
        );
      }
    }

    const base = loaded ?? GatewayPersistedConfigSchema.parse({});
    const merged = GatewayPersistedConfigSchema.parse({
      ...base,
      ...(this.env.ADMIN_PATH ? { adminPath: this.env.ADMIN_PATH } : {}),
      ...(this.env.VNC_PATH ? { vncPath: this.env.VNC_PATH } : {}),
      ...(this.env.TRUST_PROXY !== undefined ? { trustProxy: this.env.TRUST_PROXY } : {}),
      ...(this.env.PUBLIC_URL ? { publicUrl: this.env.PUBLIC_URL } : {}),
      ...(this.env.ALLOW_PUBLIC_WEBHOOKS !== undefined
        ? { allowPublicWebhooks: this.env.ALLOW_PUBLIC_WEBHOOKS }
        : {}),
      ...(this.env.ALLOW_GUEST_SHARING !== undefined
        ? { allowGuestSharing: this.env.ALLOW_GUEST_SHARING }
        : {}),
      ...(this.env.ALLOW_EXTERNAL_MCP !== undefined
        ? { allowExternalMcp: this.env.ALLOW_EXTERNAL_MCP }
        : {}),
      ...(this.env.ALLOW_NATIVE_CLIENT_PASSTHROUGH !== undefined
        ? { allowNativeClientPassthrough: this.env.ALLOW_NATIVE_CLIENT_PASSTHROUGH }
        : {}),
      ...(this.env.CLIENT_IP_HEADER !== undefined
        ? { clientIpHeader: this.env.CLIENT_IP_HEADER }
        : {}),
      ...(this.env.TRUSTED_PROXIES !== undefined
        ? { trustedProxies: parseIpOrCidrListInput(this.env.TRUSTED_PROXIES).valid }
        : {}),
      ipAccessControl: {
        ...base.ipAccessControl,
        ...(this.env.IP_ACCESS_ENABLED !== undefined
          ? { enabled: this.env.IP_ACCESS_ENABLED }
          : {}),
        ...(this.env.IP_WHITELIST_SCOPE !== undefined
          ? { whitelistScope: this.env.IP_WHITELIST_SCOPE }
          : {}),
        ...(this.env.IP_ALLOWLIST !== undefined
          ? { allowlist: parseIpOrCidrListInput(this.env.IP_ALLOWLIST).valid }
          : {}),
        ...(this.env.IP_DENYLIST !== undefined
          ? { denylist: parseIpOrCidrListInput(this.env.IP_DENYLIST).valid }
          : {}),
      },
      ...(!loaded && this.env.DEFAULT_LOCALE ? { locale: this.env.DEFAULT_LOCALE } : {}),
      ...(!loaded && this.env.RELEASE_CHANNEL ? { releaseChannel: this.env.RELEASE_CHANNEL } : {}),
      ...(!loaded && this.env.LINKED_UPDATE_SNAPSHOT_MODE
        ? { linkedUpdateSnapshotMode: this.env.LINKED_UPDATE_SNAPSHOT_MODE }
        : {}),
      ...(this.env.MAX_RETAINED_VERSIONS !== undefined
        ? { maxRetainedVersions: this.env.MAX_RETAINED_VERSIONS }
        : {}),
      ...(this.env.SESSION_AUTO_PRUNE_DAYS !== undefined
        ? { sessionAutoPruneDays: this.env.SESSION_AUTO_PRUNE_DAYS }
        : {}),
      diskCleanup: {
        ...base.diskCleanup,
        ...(this.env.DISK_AUTO_CLEANUP_ENABLED !== undefined
          ? { enabled: this.env.DISK_AUTO_CLEANUP_ENABLED }
          : {}),
        ...(this.env.DISK_AUTO_CLEANUP_INTERVAL_HOURS !== undefined
          ? { intervalHours: this.env.DISK_AUTO_CLEANUP_INTERVAL_HOURS }
          : {}),
        ...(this.env.DISK_SNAPSHOT_KEEP_COUNT !== undefined
          ? { snapshotKeepCount: this.env.DISK_SNAPSHOT_KEEP_COUNT }
          : {}),
        ...(this.env.DISK_SCRATCH_MIN_AGE_DAYS !== undefined
          ? { scratchMinAgeDays: this.env.DISK_SCRATCH_MIN_AGE_DAYS }
          : {}),
        ...(this.env.DISK_LOG_MIN_AGE_DAYS !== undefined
          ? { logMinAgeDays: this.env.DISK_LOG_MIN_AGE_DAYS }
          : {}),
        ...(this.env.DISK_AUTO_CLEANUP_SNAPSHOTS !== undefined
          ? { includeOldSnapshots: this.env.DISK_AUTO_CLEANUP_SNAPSHOTS }
          : {}),
      },
      ...(this.env.RELEASE_BASE_URL || this.env.T3CODE_RELEASE_BASE_URL
        ? { releaseBaseUrl: this.env.RELEASE_BASE_URL ?? this.env.T3CODE_RELEASE_BASE_URL ?? "" }
        : {}),
      desktop: {
        ...base.desktop,
        ...(this.env.DESKTOP_WIDTH !== undefined ? { width: this.env.DESKTOP_WIDTH } : {}),
        ...(this.env.DESKTOP_HEIGHT !== undefined ? { height: this.env.DESKTOP_HEIGHT } : {}),
        ...(this.env.DESKTOP_IDLE_MINUTES !== undefined
          ? { idleTimeoutMinutes: this.env.DESKTOP_IDLE_MINUTES }
          : {}),
      },
      workerEnv: {
        ...base.workerEnv,
        ...(!loaded && (this.env.ENVIRONMENT_LABEL || this.env.T3CODE_ENVIRONMENT_LABEL)
          ? {
              environmentLabel:
                this.env.ENVIRONMENT_LABEL ?? this.env.T3CODE_ENVIRONMENT_LABEL ?? "",
            }
          : {}),
        ...(this.env.DISABLE_TELEMETRY !== undefined
          ? {
              disableT3Telemetry: this.env.DISABLE_TELEMETRY,
              disableAntigravityTelemetry: this.env.DISABLE_TELEMETRY,
            }
          : {}),
        ...(this.env.DISABLE_T3_TELEMETRY !== undefined
          ? { disableT3Telemetry: this.env.DISABLE_T3_TELEMETRY }
          : {}),
        ...(this.env.DISABLE_ANTIGRAVITY_TELEMETRY !== undefined
          ? { disableAntigravityTelemetry: this.env.DISABLE_ANTIGRAVITY_TELEMETRY }
          : {}),
        ...(this.env.HTTP_PROXY ? { httpProxy: this.env.HTTP_PROXY } : {}),
        ...(this.env.HTTPS_PROXY ? { httpsProxy: this.env.HTTPS_PROXY } : {}),
        ...(this.env.ALL_PROXY ? { allProxy: this.env.ALL_PROXY } : {}),
        ...(this.env.NO_PROXY ? { noProxy: this.env.NO_PROXY } : {}),
      },
    });

    this.current = merged;
    await writeFileAtomic(this.configFilePath, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
    return this.current;
  }

  public get(): GatewayPersistedConfig {
    return this.current;
  }

  public async update(
    updater:
      | GatewayPersistedConfigPatch
      | ((
          prev: GatewayPersistedConfig,
        ) =>
          | GatewayPersistedConfig
          | GatewayPersistedConfigPatch
          | Promise<GatewayPersistedConfig | GatewayPersistedConfigPatch>),
  ): Promise<GatewayPersistedConfig> {
    const prevQueue = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prevQueue;
    try {
      const prev = this.current;
      const patch = typeof updater === "function" ? await updater(prev) : updater;
      const topMerged = mergeDefined(
        prev as unknown as Record<string, unknown>,
        patch as unknown as Partial<Record<string, unknown>>,
      ) as unknown as GatewayPersistedConfig;
      const candidate = {
        ...topMerged,
        desktop: mergeDefined(prev.desktop, patch.desktop),
        workerEnv: mergeDefined(prev.workerEnv, patch.workerEnv),
        ipAccessControl: mergeDefined(prev.ipAccessControl, patch.ipAccessControl),
        diskCleanup: mergeDefined(prev.diskCleanup, patch.diskCleanup),
      };

      const validated = GatewayPersistedConfigSchema.parse(candidate);
      this.current = validated;
      await writeFileAtomic(this.configFilePath, `${JSON.stringify(validated, null, 2)}\n`, 0o600);

      for (const listener of this.listeners) {
        try {
          listener(validated, prev);
        } catch {
          // Listener errors must never corrupt persisted config updates.
        }
      }
      return validated;
    } finally {
      release();
    }
  }

  public onChange(listener: ConfigChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
