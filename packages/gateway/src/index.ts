import { GatewayEnvSchema } from "@t3-docker/shared";
import { buildGatewayApp } from "./app.js";
import { T3AuthBridge } from "./auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "./config/config-store.js";
import { T3ConnectService } from "./connect/t3-connect-service.js";
import { DesktopSupervisor } from "./desktop/desktop-supervisor.js";
import { SecretServiceSupervisor } from "./desktop/secret-service-supervisor.js";
import { ProviderToolchainService } from "./providers/provider-service.js";
import { GatewayAuthService } from "./security/auth-service.js";
import { consumeAndScrubProcessSecrets } from "./security/env-sanitizer.js";
import { extractRuntimeSecrets } from "./security/log-sanitizer.js";
import { SnapshotService } from "./snapshots/snapshot-service.js";
import { DiskCleanupService } from "./storage/disk-cleanup-service.js";
import { T3ProcessSupervisor } from "./supervisor/t3-supervisor.js";
import { ClientSyncService } from "./sync/client-sync-service.js";
import { OperationTaskManager } from "./tasks/operation-task-manager.js";
import { VersionHubService } from "./versions/version-hub.js";

async function bootstrap(): Promise<void> {
  // 1. Consume & immediately scrub sensitive secrets from process.env before spawning anything
  const secrets = consumeAndScrubProcessSecrets(process.env);
  const gatewayEnv = GatewayEnvSchema.parse(process.env);

  // 2. Initialize persisted configuration & authentication stores
  const configStore = new ConfigStore(gatewayEnv);
  await configStore.init();

  const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
  await authService.init(secrets);

  // 3. Assemble domain services
  const authBridge = new T3AuthBridge(gatewayEnv, configStore);
  let supervisorRef: T3ProcessSupervisor | null = null;
  const secretService = new SecretServiceSupervisor(gatewayEnv, configStore, {
    log: (line) => supervisorRef?.logs.push("system", line),
  });
  const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, { secretService });
  supervisorRef = supervisor;
  const desktopSupervisor = new DesktopSupervisor(
    gatewayEnv,
    configStore,
    authBridge,
    secretService,
  );
  const snapshotService = new SnapshotService(
    gatewayEnv,
    configStore,
    supervisor,
    desktopSupervisor,
  );
  const versionHub = new VersionHubService(
    gatewayEnv,
    configStore,
    supervisor,
    snapshotService,
    desktopSupervisor,
  );
  const connectService = new T3ConnectService(gatewayEnv, configStore, supervisor);
  const taskManager = new OperationTaskManager({
    getRuntimeSecrets: () => extractRuntimeSecrets(configStore.get()),
    mirrorSystemLog: (line) => supervisor.logs.push("system", line),
  });
  const providerService = new ProviderToolchainService(
    gatewayEnv,
    configStore,
    supervisor,
    desktopSupervisor,
    taskManager,
  );
  versionHub.setOnVersionSwitched(async (version) => {
    await providerService.resyncBrowserMcpForActiveVersion(version);
  });
  await versionHub.initRuntimeSlots();
  const clientSyncService = new ClientSyncService(
    gatewayEnv,
    configStore,
    supervisor,
    desktopSupervisor,
  );
  const diskCleanupService = new DiskCleanupService({
    gatewayEnv,
    configStore,
    supervisor,
    snapshotService,
    versionHub,
    desktopSupervisor,
    taskManager,
  });
  await providerService.init();
  await desktopSupervisor.syncLocaleFromGateway(configStore.get().locale).catch(() => undefined);

  // 4. Build and listen on unified gateway port
  const app = await buildGatewayApp({
    gatewayEnv,
    configStore,
    authService,
    authBridge,
    supervisor,
    versionHub,
    desktopSupervisor,
    connectService,
    providerService,
    snapshotService,
    diskCleanupService,
    clientSyncService,
    taskManager,
  });

  await app.listen({
    host: gatewayEnv.PROXY_HOST,
    port: gatewayEnv.PROXY_PORT,
  });

  const cfg = configStore.get();
  process.stdout.write(
    `[t3-gateway] Listening on http://${gatewayEnv.PROXY_HOST}:${gatewayEnv.PROXY_PORT} (admin=${cfg.adminPath}, vnc=${cfg.vncPath}, variant=${gatewayEnv.T3GW_VARIANT})\n`,
  );

  // 5. Start shared Secret Service session (full variant), upstream `t3 serve`, and optional first-boot Agent CLI preinstall
  await secretService.start().catch((err) => {
    supervisor.logs.push(
      "system",
      `[secret-service] Failed to start shared session bus: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  await supervisor.start();
  versionHub.startBackgroundPrestageLoop();
  authBridge.startSessionAutoPruneLoop({
    shouldRun: () =>
      supervisor.getState() === "healthy" &&
      supervisor.getUptimeSeconds() >= 90 &&
      !supervisor.isRemoteUpdateInFlight() &&
      !versionHub.isBusy() &&
      !snapshotService.isBusy(),
    log: (line) => supervisor.logs.push("system", line),
  });
  diskCleanupService.startAutoCleanupLoop({
    shouldRun: () =>
      supervisor.getState() === "healthy" &&
      supervisor.getUptimeSeconds() >= 90 &&
      !supervisor.isRemoteUpdateInFlight() &&
      !versionHub.isBusy() &&
      !snapshotService.isBusy() &&
      !taskManager.getActiveTask("packages") &&
      !taskManager.getActiveTask("snapshot"),
    log: (line) => supervisor.logs.push("system", line),
  });
  providerService.startBackgroundPreinstallIfNeeded();

  // 6. Graceful shutdown on SIGTERM / SIGINT
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[t3-gateway] Received ${signal}; shutting down gracefully...\n`);
    versionHub.stopBackgroundPrestageLoop();
    authBridge.stopSessionAutoPruneLoop();
    diskCleanupService.stopAutoCleanupLoop();
    taskManager.cancelAllOnShutdown();
    await Promise.allSettled([
      app.close(),
      desktopSupervisor.shutdown(),
      supervisor.stop(),
    ]);
    await secretService.shutdown().catch(() => undefined);
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void bootstrap().catch((err) => {
  process.stderr.write(`[t3-gateway] Fatal startup error: ${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});

export * from "./app.js";
