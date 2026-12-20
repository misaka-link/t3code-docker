import * as path from "node:path";
import {
  GatewayPersistedConfigSchema,
  type GatewayEnv,
  type GatewayPersistedConfig,
} from "@t3-docker/shared";
import { readJsonWithSchema, writeFileAtomic } from "../utils/atomic-fs.js";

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
    } catch {
      loaded = null;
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
      ...(!loaded && this.env.DEFAULT_LOCALE ? { locale: this.env.DEFAULT_LOCALE } : {}),
      ...(!loaded && this.env.RELEASE_CHANNEL ? { releaseChannel: this.env.RELEASE_CHANNEL } : {}),
      ...(!loaded && this.env.LINKED_UPDATE_SNAPSHOT_MODE
        ? { linkedUpdateSnapshotMode: this.env.LINKED_UPDATE_SNAPSHOT_MODE }
        : {}),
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
      | Partial<GatewayPersistedConfig>
      | ((prev: GatewayPersistedConfig) => GatewayPersistedConfig | Partial<GatewayPersistedConfig>),
  ): Promise<GatewayPersistedConfig> {
    const prevQueue = this.writeQueue;
    let release!: () => void;
    this.writeQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prevQueue;
    try {
      const prev = this.current;
      const patch = typeof updater === "function" ? updater(prev) : updater;
      const candidate = {
        ...prev,
        ...patch,
        desktop: {
          ...prev.desktop,
          ...(patch.desktop ?? {}),
        },
        workerEnv: {
          ...prev.workerEnv,
          ...(patch.workerEnv ?? {}),
        },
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
