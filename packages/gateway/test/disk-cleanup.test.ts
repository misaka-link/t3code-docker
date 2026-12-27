import { execFileSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DISK_CLEANUP_AUTO_SAFE_CATEGORIES,
  DiskCleanupReportResponseSchema,
  DiskCleanupRunResultSchema,
  GATEWAY_API_PREFIX,
  GatewayEnvSchema,
  type DesktopState,
} from "@t3-docker/shared";
import { buildGatewayApp } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import { SseConnectionTracker } from "../src/routes/sse-stream.js";
import { GatewayAuthService } from "../src/security/auth-service.js";
import { extractRuntimeSecrets } from "../src/security/log-sanitizer.js";
import { SnapshotService } from "../src/snapshots/snapshot-service.js";
import {
  DiskCleanupService,
  collectActiveProcessEvidence,
  type ActiveProcessEvidence,
} from "../src/storage/disk-cleanup-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { OperationTaskManager } from "../src/tasks/operation-task-manager.js";
import { VersionHubService } from "../src/versions/version-hub.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FIXED_NOW = Date.UTC(2026, 6, 15, 12, 0, 0);

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function setMtime(targetPath: string, mtimeMs: number): Promise<void> {
  const dt = new Date(mtimeMs);
  await fs.utimes(targetPath, dt, dt);
}

async function writeSizedFile(
  filePath: string,
  sizeBytes: number,
  mtimeMs?: number,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, Buffer.alloc(sizeBytes, 0x61));
  if (mtimeMs !== undefined) {
    await setMtime(filePath, mtimeMs);
  }
}

/**
 * Sets mtime recursively bottom-up so parent directory mtimes are not
 * bumped back to wall-clock "now" after mutating children.
 */
async function setTreeMtime(rootPath: string, mtimeMs: number): Promise<void> {
  const st = await fs.lstat(rootPath);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    const entries = await fs.readdir(rootPath);
    for (const entry of entries) {
      await setTreeMtime(path.join(rootPath, entry), mtimeMs);
    }
  }
  await setMtime(rootPath, mtimeMs);
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Storage Inspection & Disk Cleanup", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn().catch(() => undefined);
    }
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    tempDirs.length = 0;
  });

  async function createUnitFixture(options?: {
    readonly nowMs?: number;
    readonly desktopState?: DesktopState;
    readonly xdgRuntimeDir?: string;
    readonly envOverrides?: Record<string, unknown>;
    readonly maxWalkEntries?: number;
    readonly taskManager?: OperationTaskManager;
  }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-disk-cleanup-"));
    tempDirs.push(tmp);

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "full",
      CODER_USER: "",
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
      ...(options?.envOverrides ?? {}),
    });

    await Promise.all([
      fs.mkdir(gatewayEnv.T3GW_DATA_DIR, { recursive: true }),
      fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "userdata"), { recursive: true }),
      fs.mkdir(gatewayEnv.T3GW_PROVIDERS_DIR, { recursive: true }),
      fs.mkdir(gatewayEnv.T3GW_SNAPSHOTS_DIR, { recursive: true }),
      fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true }),
      fs.mkdir(gatewayEnv.CODER_HOME, { recursive: true }),
    ]);

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();

    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    const authBridge = new T3AuthBridge(gatewayEnv, configStore, {
      runT3Auth: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    });
    const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
    const realSnapshotService = new SnapshotService(
      gatewayEnv,
      configStore,
      supervisor,
      desktopSupervisor,
    );

    const state = {
      nowMs: options?.nowMs ?? FIXED_NOW,
      remoteUpdateInFlight: false,
      versionHubBusy: false,
      versionHubBackgroundPrestaging: false,
      snapshotBusy: false,
      desktopState: (options?.desktopState ?? "hibernated") as DesktopState,
      activeProcessEvidence: {
        activePaths: new Set<string>(),
        activeCmdlineStrings: [] as string[],
      } as ActiveProcessEvidence,
      activeUnixSockets: new Set<string>() as ReadonlySet<string> | null,
    };

    const service = new DiskCleanupService({
      gatewayEnv,
      configStore,
      supervisor: {
        isRemoteUpdateInFlight: () => state.remoteUpdateInFlight,
      },
      snapshotService: {
        listSnapshots: () => realSnapshotService.listSnapshots(),
        deleteSnapshot: (id) => realSnapshotService.deleteSnapshot(id),
        isBusy: () => state.snapshotBusy || realSnapshotService.isBusy(),
      },
      versionHub: {
        isBusy: () => state.versionHubBusy,
        isBackgroundPrestaging: () => state.versionHubBackgroundPrestaging,
      },
      desktopSupervisor: {
        getState: () => state.desktopState,
      },
      ...(options?.taskManager ? { taskManager: options.taskManager } : {}),
      now: () => state.nowMs,
      getActiveProcessEvidence: async () => state.activeProcessEvidence,
      getActiveUnixSockets: async () => state.activeUnixSockets,
      ...(options?.xdgRuntimeDir !== undefined ? { xdgRuntimeDir: options.xdgRuntimeDir } : {}),
      ...(options?.maxWalkEntries !== undefined ? { maxWalkEntries: options.maxWalkEntries } : {}),
    });

    closers.push(async () => {
      service.stopAutoCleanupLoop();
    });

    return {
      tmp,
      gatewayEnv,
      configStore,
      realSnapshotService,
      service,
      state,
    };
  }

  async function createGatewayFixture(options?: {
    readonly envOverrides?: Record<string, unknown>;
    readonly variant?: "headless" | "full";
    readonly createDiskCleanupService?: (deps: {
      readonly gatewayEnv: ReturnType<typeof GatewayEnvSchema.parse>;
      readonly configStore: ConfigStore;
      readonly supervisor: T3ProcessSupervisor;
      readonly snapshotService: SnapshotService;
      readonly versionHub: VersionHubService;
      readonly desktopSupervisor: DesktopSupervisor;
      readonly taskManager: OperationTaskManager;
    }) => DiskCleanupService;
  }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-storage-api-"));
    tempDirs.push(tmp);

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: options?.variant ?? "full",
      CODER_USER: "",
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
      ...(options?.envOverrides ?? {}),
    });

    await Promise.all([
      fs.mkdir(gatewayEnv.T3GW_DATA_DIR, { recursive: true }),
      fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "userdata"), { recursive: true }),
      fs.mkdir(gatewayEnv.T3GW_PROVIDERS_DIR, { recursive: true }),
      fs.mkdir(gatewayEnv.T3GW_SNAPSHOTS_DIR, { recursive: true }),
      fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true }),
      fs.mkdir(gatewayEnv.CODER_HOME, { recursive: true }),
    ]);

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();

    const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
    await authService.init({ initialAuthToken: "storage-test-password-123" });

    const authBridge = new T3AuthBridge(gatewayEnv, configStore, {
      runT3Auth: async () => ({ code: 0, stdout: "[]", stderr: "" }),
    });
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
    const snapshotService = new SnapshotService(
      gatewayEnv,
      configStore,
      supervisor,
      desktopSupervisor,
    );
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
    const versionHub = new VersionHubService(
      gatewayEnv,
      configStore,
      supervisor,
      snapshotService,
      desktopSupervisor,
    );
    const connectService = new T3ConnectService(gatewayEnv, configStore, supervisor);
    const clientSyncService = new ClientSyncService(
      gatewayEnv,
      configStore,
      supervisor,
      desktopSupervisor,
    );
    const sseTracker = new SseConnectionTracker(24);
    const injectedDiskCleanupService = options?.createDiskCleanupService?.({
      gatewayEnv,
      configStore,
      supervisor,
      snapshotService,
      versionHub,
      desktopSupervisor,
      taskManager,
    });

    const app = await buildGatewayApp({
      gatewayEnv,
      configStore,
      authService,
      authBridge,
      supervisor,
      desktopSupervisor,
      versionHub,
      connectService,
      providerService,
      snapshotService,
      ...(injectedDiskCleanupService ? { diskCleanupService: injectedDiskCleanupService } : {}),
      clientSyncService,
      taskManager,
      sseTracker,
    });
    closers.push(async () => {
      await app.close();
    });

    const listenAddr = await app.listen({ host: "127.0.0.1", port: 0 });
    const issued = authService.issueSessionToken();

    return {
      tmp,
      gatewayEnv,
      configStore,
      snapshotService,
      providerService,
      taskManager,
      versionHub,
      diskCleanupService: injectedDiskCleanupService,
      app,
      listenAddr,
      cookie: `t3gw_session=${issued.token}`,
      origin: listenAddr,
    };
  }

  it("1. pkg_caches cleans npm/cache dirs and non-corepack .cache/node children while strictly preserving .cache/node/corepack", async () => {
    const fx = await createUnitFixture();
    const coderHome = fx.gatewayEnv.CODER_HOME;

    const directRelDirs = [
      ".npm/_cacache",
      ".npm/_npx",
      ".npm/_logs",
      ".cache/mise",
      ".cache/pnpm",
      ".cache/uv",
      ".cache/pip",
      ".cache/go-build",
      ".cache/yarn",
      ".cache/bun",
    ];

    let expectedCleanableBytes = 0;
    for (let i = 0; i < directRelDirs.length; i += 1) {
      const size = 1024 + i * 100;
      expectedCleanableBytes += size;
      await writeSizedFile(path.join(coderHome, directRelDirs[i]!, "payload.bin"), size);
    }

    const nodeGypsFile = path.join(coderHome, ".cache/node/gyps/node-gyp.dat");
    const nodeOtherFile = path.join(coderHome, ".cache/node/compile-cache/v8.dat");
    const corepackFile = path.join(coderHome, ".cache/node/corepack/pnpm/9.15.9/pnpm.cjs");
    await writeSizedFile(nodeGypsFile, 2048);
    await writeSizedFile(nodeOtherFile, 3072);
    await fs.mkdir(path.dirname(corepackFile), { recursive: true });
    await fs.writeFile(corepackFile, "// corepack-shim-must-survive\n", "utf8");
    expectedCleanableBytes += 2048 + 3072;

    const report = await fx.service.scan();
    const pkgCat = report.categories.find((c) => c.id === "pkg_caches")!;
    expect(pkgCat).toMatchObject({
      id: "pkg_caches",
      group: "caches",
      risk: "safe",
      defaultSelected: true,
      itemCount: 12,
      skippedCount: 1,
      blockedReason: null,
      reclaimableBytes: expectedCleanableBytes,
    });
    expect(pkgCat.protectedNote).toContain("corepack");
    expect(pkgCat.samples.some((s) => s.path.includes("corepack"))).toBe(false);

    const runResult = await fx.service.runCleanup({
      categories: ["pkg_caches"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(runResult.totalDeletedCount).toBe(12);
    expect(runResult.totalFailedCount).toBe(0);
    expect(runResult.totalFreedBytes).toBe(expectedCleanableBytes);

    for (const rel of directRelDirs) {
      expect(await pathExists(path.join(coderHome, rel))).toBe(false);
    }
    expect(await pathExists(path.join(coderHome, ".cache/node/gyps"))).toBe(false);
    expect(await pathExists(path.join(coderHome, ".cache/node/compile-cache"))).toBe(false);

    // Corepack MUST survive completely untouched
    expect(await pathExists(corepackFile)).toBe(true);
    expect(await fs.readFile(corepackFile, "utf8")).toBe("// corepack-shim-must-survive\n");

    // Direct safeRemoveTarget on corepack MUST be refused
    await expect(
      fx.service.safeRemoveTarget({
        targetPath: path.join(coderHome, ".cache/node/corepack"),
        allowedRoot: coderHome,
      }),
    ).rejects.toThrow(/Refusing to remove protected path/);
    expect(await pathExists(corepackFile)).toBe(true);
  });

  it("2. updater_and_temp protects recent pending files, active keyrings (Unix socket, XDG_RUNTIME_DIR, recent), recent antigravity-tmp, and busy runtime staging", async () => {
    const tmpXdgPlaceholder = "keyring-xdg-active";
    const fx = await createUnitFixture();
    const coderHome = fx.gatewayEnv.CODER_HOME;
    const t3Home = fx.gatewayEnv.T3CODE_HOME;

    // Re-create service with explicit xdgRuntimeDir pointing to coderHome/.cache/keyring-xdg-active
    const xdgKeyringDir = path.join(coderHome, ".cache", tmpXdgPlaceholder);
    const activeSocketKeyringDir = path.join(coderHome, ".cache", "keyring-sock-active");
    const staleKeyringDir = path.join(coderHome, ".cache", "keyring-stale-old");
    const recentKeyringDir = path.join(coderHome, ".cache", "keyring-recent");

    const serviceWithXdg = new DiskCleanupService({
      gatewayEnv: fx.gatewayEnv,
      configStore: fx.configStore,
      supervisor: {
        isRemoteUpdateInFlight: () => fx.state.remoteUpdateInFlight,
      },
      snapshotService: {
        listSnapshots: () => fx.realSnapshotService.listSnapshots(),
        deleteSnapshot: (id) => fx.realSnapshotService.deleteSnapshot(id),
        isBusy: () => fx.state.snapshotBusy,
      },
      versionHub: {
        isBusy: () => fx.state.versionHubBusy,
      },
      desktopSupervisor: {
        getState: () => fx.state.desktopState,
      },
      now: () => fx.state.nowMs,
      getActiveProcessEvidence: async () => fx.state.activeProcessEvidence,
      getActiveUnixSockets: async () =>
        new Set<string>([path.join(activeSocketKeyringDir, "control")]),
      xdgRuntimeDir: xdgKeyringDir,
    });

    // 1. .cache/t3code-updater/pending
    const oldPending = path.join(coderHome, ".cache/t3code-updater/pending/old-release.AppImage");
    const recentPending = path.join(
      coderHome,
      ".cache/t3code-updater/pending/recent-release.AppImage",
    );
    await writeSizedFile(oldPending, 4096, FIXED_NOW - 30 * MINUTE_MS);
    await writeSizedFile(recentPending, 4096, FIXED_NOW - 3 * MINUTE_MS);

    // 2. .cache/keyring-*
    await writeSizedFile(path.join(staleKeyringDir, "control"), 128);
    await setTreeMtime(staleKeyringDir, FIXED_NOW - 30 * MINUTE_MS);

    await writeSizedFile(path.join(activeSocketKeyringDir, "control"), 128);
    await setTreeMtime(activeSocketKeyringDir, FIXED_NOW - 30 * MINUTE_MS);

    await writeSizedFile(path.join(xdgKeyringDir, "control"), 128);
    await setTreeMtime(xdgKeyringDir, FIXED_NOW - 30 * MINUTE_MS);

    await writeSizedFile(path.join(recentKeyringDir, "control"), 128);
    await setTreeMtime(recentKeyringDir, FIXED_NOW - 2 * MINUTE_MS);

    // 3. userdata/antigravity-tmp
    const oldAgTmpDir = path.join(t3Home, "userdata/antigravity-tmp/stale-extract");
    const oldAgTmpFile = path.join(t3Home, "userdata/antigravity-tmp/old.tmp");
    const recentAgTmpFile = path.join(t3Home, "userdata/antigravity-tmp/recent.tmp");
    await writeSizedFile(path.join(oldAgTmpDir, "blob.bin"), 2048);
    await setTreeMtime(oldAgTmpDir, FIXED_NOW - 30 * HOUR_MS);
    await writeSizedFile(oldAgTmpFile, 1024, FIXED_NOW - 48 * HOUR_MS);
    await writeSizedFile(recentAgTmpFile, 1024, FIXED_NOW - 4 * HOUR_MS);

    // 4. runtime/versions/*.part & .staging-*
    const oldPartFile = path.join(t3Home, "runtime/versions/0.2.11.tar.gz.part");
    const oldStagingDir = path.join(t3Home, "runtime/versions/.staging-0.2.12");
    const recentPartFile = path.join(t3Home, "runtime/versions/0.2.13.tar.gz.part");
    const installedVersionDir = path.join(t3Home, "runtime/versions/0.2.10");
    await writeSizedFile(oldPartFile, 8192, FIXED_NOW - 2 * HOUR_MS);
    await writeSizedFile(path.join(oldStagingDir, "bin/t3"), 4096);
    await setTreeMtime(oldStagingDir, FIXED_NOW - 2 * HOUR_MS);
    await writeSizedFile(recentPartFile, 8192, FIXED_NOW - 20 * MINUTE_MS);
    await writeSizedFile(path.join(installedVersionDir, "bin/t3"), 4096);
    await setTreeMtime(installedVersionDir, FIXED_NOW - 10 * DAY_MS);

    // When versionHub is busy, runtime .part / .staging-* must be skipped during both scan & cleanup
    fx.state.versionHubBusy = true;
    const busyVhReport = await serviceWithXdg.scan();
    const busyVhCat = busyVhReport.categories.find((c) => c.id === "updater_and_temp")!;
    expect(busyVhCat.itemCount).toBe(4);
    expect(busyVhCat.samples.some((s) => s.path.includes("runtime/versions"))).toBe(false);
    expect(busyVhCat.protectedNote).toContain("version update is busy");

    // When supervisor remote update is in flight, runtime .part / .staging-* must ALSO be skipped
    fx.state.versionHubBusy = false;
    fx.state.remoteUpdateInFlight = true;
    const busySupReport = await serviceWithXdg.scan();
    const busySupCat = busySupReport.categories.find((c) => c.id === "updater_and_temp")!;
    expect(busySupCat.itemCount).toBe(4);
    expect(busySupCat.samples.some((s) => s.path.includes("runtime/versions"))).toBe(false);

    // Running cleanup while remote update is in flight cleans only non-runtime stale items and preserves .part / .staging-*
    const busyCleanupRes = await serviceWithXdg.runCleanup({
      categories: ["updater_and_temp"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(busyCleanupRes.totalDeletedCount).toBe(4);
    expect(busyCleanupRes.totalFailedCount).toBe(0);
    expect(await pathExists(oldPartFile)).toBe(true);
    expect(await pathExists(oldStagingDir)).toBe(true);

    // When idle, the 2 orphan runtime items become eligible and are cleaned while protected/recent ones survive
    fx.state.remoteUpdateInFlight = false;
    const idleReport = await serviceWithXdg.scan();
    const idleCat = idleReport.categories.find((c) => c.id === "updater_and_temp")!;
    expect(idleCat.itemCount).toBe(2);
    expect(idleCat.protectedNote).toContain("active keyring");

    const result = await serviceWithXdg.runCleanup({
      categories: ["updater_and_temp"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(result.totalDeletedCount).toBe(2);
    expect(result.totalFailedCount).toBe(0);

    // Removed
    expect(await pathExists(oldPending)).toBe(false);
    expect(await pathExists(staleKeyringDir)).toBe(false);
    expect(await pathExists(oldAgTmpDir)).toBe(false);
    expect(await pathExists(oldAgTmpFile)).toBe(false);
    expect(await pathExists(oldPartFile)).toBe(false);
    expect(await pathExists(oldStagingDir)).toBe(false);

    // Strictly preserved
    expect(await pathExists(recentPending)).toBe(true);
    expect(await pathExists(activeSocketKeyringDir)).toBe(true);
    expect(await pathExists(xdgKeyringDir)).toBe(true);
    expect(await pathExists(recentKeyringDir)).toBe(true);
    expect(await pathExists(recentAgTmpFile)).toBe(true);
    expect(await pathExists(recentPartFile)).toBe(true);
    expect(await pathExists(installedVersionDir)).toBe(true);
  });

  it("3. codex_tmp_backups cleans old plugins-backup-*, plugins-clone-*, and .staging/* while preserving active plugins, locks, auth.json, and state_5.sqlite", async () => {
    const fx = await createUnitFixture();
    const codexDir = path.join(fx.gatewayEnv.CODER_HOME, ".codex");
    const codexTmpDir = path.join(codexDir, ".tmp");

    // Protected Codex files & active plugins
    const authJson = path.join(codexDir, "auth.json");
    const stateSqlite = path.join(codexDir, "state_5.sqlite");
    const activePluginsDir = path.join(codexTmpDir, "plugins");
    const pluginsSha = path.join(codexTmpDir, "plugins.sha");
    const pluginsLock = path.join(codexTmpDir, "plugins.sync.lock");

    await writeSizedFile(authJson, 256, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(stateSqlite, 4096, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(path.join(activePluginsDir, "index.json"), 512);
    await setTreeMtime(activePluginsDir, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(pluginsSha, 64, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(pluginsLock, 32, FIXED_NOW - 5 * DAY_MS);

    // Cleanable old backups/clones/staging
    const oldBackupDir = path.join(codexTmpDir, "plugins-backup-20260701");
    const oldCloneDir = path.join(codexTmpDir, "plugins-clone-deadbeef");
    const oldStagingChild = path.join(codexTmpDir, ".staging/stale-download");
    await writeSizedFile(path.join(oldBackupDir, "plugin.js"), 2048);
    await setTreeMtime(oldBackupDir, FIXED_NOW - 30 * MINUTE_MS);
    await writeSizedFile(path.join(oldCloneDir, "pack.bin"), 3072);
    await setTreeMtime(oldCloneDir, FIXED_NOW - 30 * MINUTE_MS);
    await writeSizedFile(path.join(oldStagingChild, "tmp.tgz"), 4096);
    await setTreeMtime(oldStagingChild, FIXED_NOW - 2 * HOUR_MS);

    // Recent backups/staging that must be skipped
    const recentBackupDir = path.join(codexTmpDir, "plugins-backup-recent");
    const recentStagingChild = path.join(codexTmpDir, ".staging/active-download");
    await writeSizedFile(path.join(recentBackupDir, "plugin.js"), 1024);
    await setTreeMtime(recentBackupDir, FIXED_NOW - 2 * MINUTE_MS);
    await writeSizedFile(path.join(recentStagingChild, "tmp.tgz"), 1024);
    await setTreeMtime(recentStagingChild, FIXED_NOW - 20 * MINUTE_MS);

    const report = await fx.service.scan();
    const codexCat = report.categories.find((c) => c.id === "codex_tmp_backups")!;
    expect(codexCat.itemCount).toBe(3);
    expect(codexCat.reclaimableBytes).toBe(2048 + 3072 + 4096);
    expect(codexCat.skippedCount).toBe(2);
    expect(codexCat.protectedNote).toContain("plugins");

    const res = await fx.service.runCleanup({
      categories: ["codex_tmp_backups"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(res.totalDeletedCount).toBe(3);
    expect(res.totalFailedCount).toBe(0);
    expect(res.totalFreedBytes).toBe(2048 + 3072 + 4096);

    // Deleted
    expect(await pathExists(oldBackupDir)).toBe(false);
    expect(await pathExists(oldCloneDir)).toBe(false);
    expect(await pathExists(oldStagingChild)).toBe(false);

    // Strictly preserved
    expect(await pathExists(authJson)).toBe(true);
    expect(await pathExists(stateSqlite)).toBe(true);
    expect(await pathExists(path.join(activePluginsDir, "index.json"))).toBe(true);
    expect(await pathExists(pluginsSha)).toBe(true);
    expect(await pathExists(pluginsLock)).toBe(true);
    expect(await pathExists(path.join(codexTmpDir, ".staging"))).toBe(true);
    expect(await pathExists(recentBackupDir)).toBe(true);
    expect(await pathExists(recentStagingChild)).toBe(true);
  });

  it("4. old_managed_tools protects active /proc, active.json, highest/newest versions and never deletes the last remaining version", async () => {
    const fx = await createUnitFixture();
    const toolsDir = path.join(fx.gatewayEnv.T3CODE_HOME, "tools");

    // 4a. cloudflared: 2026.2.9 (lexicographically > 2026.12.5, numerically oldest),
    //     2026.10.4 (unused old), 2026.12.2 (active in /proc), 2026.12.5 (highest)
    const cfOldestNumeric = path.join(toolsDir, "cloudflared/2026.2.9");
    const cfOld = path.join(toolsDir, "cloudflared/2026.10.4");
    const cfActive = path.join(toolsDir, "cloudflared/2026.12.2");
    const cfNewest = path.join(toolsDir, "cloudflared/2026.12.5");
    await writeSizedFile(path.join(cfOldestNumeric, "cloudflared"), 4900);
    await writeSizedFile(path.join(cfOld, "cloudflared"), 5000);
    await writeSizedFile(path.join(cfActive, "cloudflared"), 5100);
    await writeSizedFile(path.join(cfNewest, "cloudflared"), 5200);

    // 4b. antigravity-acp/<arch>/versions/<releaseId>
    const acpArchDir = path.join(toolsDir, "antigravity-acp/linux-x64");
    const acpVersionsDir = path.join(acpArchDir, "versions");
    const acpActiveJson = path.join(acpArchDir, "active.json");
    const acpNewest = path.join(acpVersionsDir, "rel-newest");
    const acpFromJson = path.join(acpVersionsDir, "rel-from-active-json");
    const acpFromProc = path.join(acpVersionsDir, "rel-from-proc");
    const acpUnusedOld = path.join(acpVersionsDir, "rel-unused-old");

    await fs.mkdir(acpVersionsDir, { recursive: true });
    await fs.writeFile(
      acpActiveJson,
      JSON.stringify({ releaseId: "rel-from-active-json" }),
      "utf8",
    );
    await writeSizedFile(path.join(acpNewest, "acp-bin"), 6000);
    await setTreeMtime(acpNewest, FIXED_NOW - 1 * HOUR_MS);
    await writeSizedFile(path.join(acpFromJson, "acp-bin"), 6100);
    await setTreeMtime(acpFromJson, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(path.join(acpFromProc, "acp-bin"), 6200);
    await setTreeMtime(acpFromProc, FIXED_NOW - 10 * DAY_MS);
    await writeSizedFile(path.join(acpUnusedOld, "acp-bin"), 6300);
    await setTreeMtime(acpUnusedOld, FIXED_NOW - 20 * DAY_MS);

    // 4c. codex/<ver>: 0.116.0 (unused), 0.118.0 (active in /proc), 0.119.0 (unused), 0.120.2 (highest semver)
    const codex116 = path.join(toolsDir, "codex/0.116.0");
    const codex118 = path.join(toolsDir, "codex/0.118.0");
    const codex119 = path.join(toolsDir, "codex/0.119.0");
    const codex120 = path.join(toolsDir, "codex/0.120.2");
    // Give 0.116.0 a newer mtime to confirm semver ordering wins over mtime
    await writeSizedFile(path.join(codex116, "codex"), 7000);
    await setTreeMtime(codex116, FIXED_NOW - 10 * MINUTE_MS);
    await writeSizedFile(path.join(codex118, "codex"), 7100);
    await setTreeMtime(codex118, FIXED_NOW - 5 * DAY_MS);
    await writeSizedFile(path.join(codex119, "codex"), 7200);
    await setTreeMtime(codex119, FIXED_NOW - 4 * DAY_MS);
    await writeSizedFile(path.join(codex120, "codex"), 7300);
    await setTreeMtime(codex120, FIXED_NOW - 3 * DAY_MS);

    fx.state.activeProcessEvidence = {
      activePaths: new Set<string>([
        path.join(cfActive, "cloudflared"),
        path.join(codex118, "codex"),
      ]),
      activeCmdlineStrings: [
        path.join(acpFromProc, "acp-bin"),
        "--serve",
      ],
    };

    const report = await fx.service.scan();
    const toolsCat = report.categories.find((c) => c.id === "old_managed_tools")!;
    expect(toolsCat.itemCount).toBe(5); // cfOldestNumeric, cfOld, acpUnusedOld, codex116, codex119
    expect(toolsCat.reclaimableBytes).toBe(4900 + 5000 + 6300 + 7000 + 7200);
    expect(toolsCat.skippedCount).toBe(4); // cfActive, acpFromJson, acpFromProc, codex118

    const res = await fx.service.runCleanup({
      categories: ["old_managed_tools"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(res.totalDeletedCount).toBe(5);
    expect(res.totalFailedCount).toBe(0);

    // Unused older versions deleted
    expect(await pathExists(cfOldestNumeric)).toBe(false);
    expect(await pathExists(cfOld)).toBe(false);
    expect(await pathExists(acpUnusedOld)).toBe(false);
    expect(await pathExists(codex116)).toBe(false);
    expect(await pathExists(codex119)).toBe(false);

    // Protected versions preserved
    expect(await pathExists(cfActive)).toBe(true);
    expect(await pathExists(cfNewest)).toBe(true);
    expect(await pathExists(acpActiveJson)).toBe(true);
    expect(await pathExists(acpNewest)).toBe(true);
    expect(await pathExists(acpFromJson)).toBe(true);
    expect(await pathExists(acpFromProc)).toBe(true);
    expect(await pathExists(codex118)).toBe(true);
    expect(await pathExists(codex120)).toBe(true);

    // Clear active processes -> cfActive & codex118 can now be cleaned, leaving ONLY single highest version
    fx.state.activeProcessEvidence = {
      activePaths: new Set<string>(),
      activeCmdlineStrings: [],
    };
    const secondRun = await fx.service.runCleanup({
      categories: ["old_managed_tools"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(secondRun.totalDeletedCount).toBe(3); // cfActive, acpFromProc, codex118
    expect(await pathExists(cfNewest)).toBe(true);
    expect(await pathExists(codex120)).toBe(true);
    expect(await pathExists(acpNewest)).toBe(true);
    expect(await pathExists(acpFromJson)).toBe(true);

    // With only one cloudflared and one codex version remaining, scan MUST report 0 candidates and never delete them
    const finalScan = await fx.service.scan();
    const finalToolsCat = finalScan.categories.find((c) => c.id === "old_managed_tools")!;
    expect(finalToolsCat.itemCount).toBe(0);
    expect(await pathExists(cfNewest)).toBe(true);
    expect(await pathExists(codex120)).toBe(true);
  });

  it("5. old_snapshots keeps newest snapshotKeepCount, deletes older real snapshots, and blocks with blockedReason='busy' when any maintenance is active", async () => {
    const fx = await createUnitFixture();

    // Seed small config data so snapshots have non-zero size
    await writeSizedFile(
      path.join(fx.gatewayEnv.T3CODE_HOME, "userdata/settings.json"),
      512,
    );

    const createdIds: string[] = [];
    for (let i = 1; i <= 4; i += 1) {
      const snap = await fx.realSnapshotService.createSnapshot({
        scope: "config",
        note: `snap-${i}`,
      });
      createdIds.push(snap.id);
      // Small delay guarantees distinct strictly increasing createdAt ISO timestamps
      await new Promise((r) => setTimeout(r, 15));
    }

    const beforeList = await fx.realSnapshotService.listSnapshots();
    expect(beforeList).toHaveLength(4);
    // listSnapshots returns newest-first: snap-4, snap-3, snap-2, snap-1
    expect(beforeList.map((s) => s.note)).toEqual(["snap-4", "snap-3", "snap-2", "snap-1"]);

    // Verify all 3 busy guards mark blockedReason="busy" and skip deletion
    for (const busyFlag of ["snapshotBusy", "versionHubBusy", "remoteUpdateInFlight"] as const) {
      fx.state.snapshotBusy = false;
      fx.state.versionHubBusy = false;
      fx.state.remoteUpdateInFlight = false;
      fx.state[busyFlag] = true;

      const busyReport = await fx.service.scan({ snapshotKeepCount: 2 });
      const snapCat = busyReport.categories.find((c) => c.id === "old_snapshots")!;
      expect(snapCat.blockedReason).toBe("busy");
      expect(snapCat.itemCount).toBe(2);
      expect(snapCat.skippedCount).toBe(2);

      const busyRun = await fx.service.runCleanup({
        categories: ["old_snapshots"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(busyRun.totalDeletedCount).toBe(0);
      expect(busyRun.categories[0]?.skippedCount).toBe(2);
      expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(4);
    }

    // Clear busy flags and run real cleanup keeping newest 2
    fx.state.snapshotBusy = false;
    fx.state.versionHubBusy = false;
    fx.state.remoteUpdateInFlight = false;

    const readyReport = await fx.service.scan({ snapshotKeepCount: 2 });
    const readySnapCat = readyReport.categories.find((c) => c.id === "old_snapshots")!;
    expect(readySnapCat.risk).toBe("caution");
    expect(readySnapCat.defaultSelected).toBe(false);
    expect(readySnapCat.blockedReason).toBeNull();
    expect(readySnapCat.itemCount).toBe(2);
    expect(readySnapCat.reclaimableBytes).toBeGreaterThan(0);
    expect(readyReport.defaultSelectedReclaimableBytes).toBe(0);

    const runRes = await fx.service.runCleanup({
      categories: ["old_snapshots"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(runRes.totalDeletedCount).toBe(2);
    expect(runRes.totalFailedCount).toBe(0);
    expect(runRes.totalFreedBytes).toBeGreaterThan(0);

    const afterList = await fx.realSnapshotService.listSnapshots();
    expect(afterList).toHaveLength(2);
    expect(afterList.map((s) => s.note)).toEqual(["snap-4", "snap-3"]);

    // Verify deleted archives & sidecar meta files are actually gone from T3GW_SNAPSHOTS_DIR
    expect(await pathExists(path.join(fx.gatewayEnv.T3GW_SNAPSHOTS_DIR, `${createdIds[0]}.tar.gz`))).toBe(false);
    expect(await pathExists(path.join(fx.gatewayEnv.T3GW_SNAPSHOTS_DIR, `${createdIds[0]}.meta.json`))).toBe(false);
    expect(await pathExists(path.join(fx.gatewayEnv.T3GW_SNAPSHOTS_DIR, `${createdIds[1]}.tar.gz`))).toBe(false);
    expect(await pathExists(path.join(fx.gatewayEnv.T3GW_SNAPSHOTS_DIR, `${createdIds[2]}.tar.gz`))).toBe(true);
    expect(await pathExists(path.join(fx.gatewayEnv.T3GW_SNAPSHOTS_DIR, `${createdIds[3]}.tar.gz`))).toBe(true);

    // Manual cleanup with snapshotKeepCount: 0 deletes all remaining snapshots
    const zeroKeepScan = await fx.service.scan({ snapshotKeepCount: 0 });
    expect(zeroKeepScan.categories.find((c) => c.id === "old_snapshots")?.itemCount).toBe(2);
    const zeroKeepRes = await fx.service.runCleanup({
      categories: ["old_snapshots"],
      snapshotKeepCount: 0,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(zeroKeepRes.totalDeletedCount).toBe(2);
    expect(zeroKeepRes.totalFailedCount).toBe(0);
    expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(0);
  });

  it("6. antigravity_scratch cleans old scratch dirs while preserving artifacts, transcripts, conversations/*.pb, recent scratch, and active conversations", async () => {
    const fx = await createUnitFixture();
    const acpRoot = path.join(
      fx.gatewayEnv.T3CODE_HOME,
      "userdata/providers/antigravity/accthash01/antigravity-acp",
    );
    const brainRoot = path.join(acpRoot, "brain");

    const oldTime = FIXED_NOW - 5 * DAY_MS;
    const recentTime = FIXED_NOW - 6 * HOUR_MS;

    // Conversations protobuf (must NEVER be touched)
    const convPb = path.join(acpRoot, "conversations/old.pb");
    await writeSizedFile(convPb, 2048, oldTime);

    // Case A: Fully stale conversation -> scratch cleaned, plan.md & transcript.jsonl preserved
    const oldConvDir = path.join(brainRoot, "conv-stale-001");
    const oldConvPlan = path.join(oldConvDir, "plan.md");
    const oldConvTranscript = path.join(oldConvDir, ".system_generated/logs/transcript.jsonl");
    const oldConvScratch = path.join(oldConvDir, "scratch");
    await writeSizedFile(oldConvPlan, 512);
    await writeSizedFile(oldConvTranscript, 1024);
    await writeSizedFile(path.join(oldConvScratch, "temp-dump.bin"), 4096);
    await setTreeMtime(oldConvDir, oldTime);

    // Case B: Recent scratch file within scratchMinAgeDays -> protected
    const recentConvDir = path.join(brainRoot, "conv-recent-002");
    const recentConvScratch = path.join(recentConvDir, "scratch");
    await writeSizedFile(path.join(recentConvScratch, "working.bin"), 2048);
    await setTreeMtime(recentConvDir, oldTime);
    await setTreeMtime(recentConvScratch, recentTime);

    // Case C: Old scratch file, but brain/<activeConv> dir mtime was recently updated -> protected
    const activeByDirConv = path.join(brainRoot, "conv-active-dir-003");
    const activeByDirScratch = path.join(activeByDirConv, "scratch");
    await writeSizedFile(path.join(activeByDirScratch, "old.bin"), 2048);
    await writeSizedFile(
      path.join(activeByDirConv, ".system_generated/logs/transcript.jsonl"),
      256,
    );
    await setTreeMtime(activeByDirConv, oldTime);
    await setMtime(activeByDirConv, recentTime);

    // Case D: Old scratch file & old conv dir, but transcript.jsonl was recently modified -> protected
    const activeByTranscriptConv = path.join(brainRoot, "conv-active-tx-004");
    const activeByTranscriptScratch = path.join(activeByTranscriptConv, "scratch");
    const activeTranscriptFile = path.join(
      activeByTranscriptConv,
      ".system_generated/logs/transcript.jsonl",
    );
    await writeSizedFile(path.join(activeByTranscriptScratch, "old.bin"), 2048);
    await writeSizedFile(activeTranscriptFile, 512);
    await setTreeMtime(activeByTranscriptConv, oldTime);
    await setMtime(activeTranscriptFile, recentTime);

    // Case E: All files & dirs old, but conversation ID appears in active /proc cmdline -> protected
    const activeByProcConv = path.join(brainRoot, "conv-active-proc-005");
    const activeByProcScratch = path.join(activeByProcConv, "scratch");
    await writeSizedFile(path.join(activeByProcScratch, "old.bin"), 2048);
    await setTreeMtime(activeByProcConv, oldTime);

    fx.state.activeProcessEvidence = {
      activePaths: new Set<string>(),
      activeCmdlineStrings: ["antigravity-acp", "--conversation=conv-active-proc-005"],
    };

    const report = await fx.service.scan({ scratchMinAgeDays: 2 });
    const scratchCat = report.categories.find((c) => c.id === "antigravity_scratch")!;
    expect(scratchCat.itemCount).toBe(1);
    expect(scratchCat.reclaimableBytes).toBe(4096);
    expect(scratchCat.skippedCount).toBe(4);
    expect(scratchCat.samples[0]?.path).toBe(oldConvScratch);

    const res = await fx.service.runCleanup({
      categories: ["antigravity_scratch"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 2,
      logMinAgeDays: 7,
    });
    expect(res.totalDeletedCount).toBe(1);
    expect(res.totalFailedCount).toBe(0);
    expect(res.totalFreedBytes).toBe(4096);

    // Deleted
    expect(await pathExists(oldConvScratch)).toBe(false);

    // Strictly preserved artifacts, logs, conversations, recent & active scratch dirs
    expect(await pathExists(oldConvPlan)).toBe(true);
    expect(await pathExists(oldConvTranscript)).toBe(true);
    expect(await pathExists(convPb)).toBe(true);
    expect(await pathExists(recentConvScratch)).toBe(true);
    expect(await pathExists(activeByDirScratch)).toBe(true);
    expect(await pathExists(activeByTranscriptScratch)).toBe(true);
    expect(await pathExists(activeByProcScratch)).toBe(true);
  });

  it("7. rotated_logs cleans trace .2/.9/.10, old provider event logs, and old acp-*.log while protecting trace current/.1, recent logs, and active --log-file", async () => {
    const fx = await createUnitFixture();
    const t3Home = fx.gatewayEnv.T3CODE_HOME;
    const logsDir = path.join(t3Home, "userdata/logs");
    const providerLogsDir = path.join(logsDir, "provider");
    const acpLogsDir = path.join(
      t3Home,
      "userdata/providers/antigravity/acct01/antigravity-acp/log",
    );

    const oldLogTime = FIXED_NOW - 10 * DAY_MS;
    const recentLogTime = FIXED_NOW - 2 * DAY_MS;

    // 1. server.trace.ndjson*
    const traceCurrent = path.join(logsDir, "server.trace.ndjson");
    const trace1 = path.join(logsDir, "server.trace.ndjson.1");
    const trace2 = path.join(logsDir, "server.trace.ndjson.2");
    const trace9 = path.join(logsDir, "server.trace.ndjson.9");
    const trace10 = path.join(logsDir, "server.trace.ndjson.10");
    await writeSizedFile(traceCurrent, 1000, oldLogTime);
    await writeSizedFile(trace1, 1000, oldLogTime);
    await writeSizedFile(trace2, 1100, recentLogTime);
    await writeSizedFile(trace9, 1200, oldLogTime);
    await writeSizedFile(trace10, 1300, oldLogTime);

    // 2. logs/provider/events.*.log
    const providerOld = path.join(providerLogsDir, "events.claude.log");
    const providerOldRotated = path.join(providerLogsDir, "events.codex.log.1");
    const providerRecent = path.join(providerLogsDir, "events.gemini.log");
    await writeSizedFile(providerOld, 1400, oldLogTime);
    await writeSizedFile(providerOldRotated, 1500, oldLogTime);
    await writeSizedFile(providerRecent, 1600, recentLogTime);

    // 3. antigravity-acp/log/acp-*.log
    const acpOldStale = path.join(acpLogsDir, "acp-2026-07-01.log");
    const acpOldActive = path.join(acpLogsDir, "acp-2026-07-02-active.log");
    const acpRecent = path.join(acpLogsDir, "acp-2026-07-14.log");
    await writeSizedFile(acpOldStale, 1700, oldLogTime);
    await writeSizedFile(acpOldActive, 1800, oldLogTime);
    await writeSizedFile(acpRecent, 1900, recentLogTime);

    // Protect acpOldActive via activePaths (from --log-file)
    fx.state.activeProcessEvidence = {
      activePaths: new Set<string>([acpOldActive]),
      activeCmdlineStrings: ["antigravity-acp", "--log-file", acpOldActive],
    };

    const report = await fx.service.scan({ logMinAgeDays: 7 });
    const logsCat = report.categories.find((c) => c.id === "rotated_logs")!;
    expect(logsCat.itemCount).toBe(6);
    expect(logsCat.reclaimableBytes).toBe(1100 + 1200 + 1300 + 1400 + 1500 + 1700);
    expect(logsCat.protectedNote).toContain("active log");

    const res = await fx.service.runCleanup({
      categories: ["rotated_logs"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(res.totalDeletedCount).toBe(6);
    expect(res.totalFailedCount).toBe(0);

    // Cleaned
    expect(await pathExists(trace2)).toBe(false);
    expect(await pathExists(trace9)).toBe(false);
    expect(await pathExists(trace10)).toBe(false);
    expect(await pathExists(providerOld)).toBe(false);
    expect(await pathExists(providerOldRotated)).toBe(false);
    expect(await pathExists(acpOldStale)).toBe(false);

    // Strictly preserved
    expect(await pathExists(traceCurrent)).toBe(true);
    expect(await pathExists(trace1)).toBe(true);
    expect(await pathExists(providerRecent)).toBe(true);
    expect(await pathExists(acpOldActive)).toBe(true);
    expect(await pathExists(acpRecent)).toBe(true);
  });

  it("8. v8_browser_caches has defaultSelected=false and risk='caution', protects desktop caches when desktop is running, and cleans all when hibernated", async () => {
    const fx = await createUnitFixture({ desktopState: "running" });
    const coderHome = fx.gatewayEnv.CODER_HOME;

    const compileCache = path.join(coderHome, ".cache/t3code/compile-cache");
    const headlessCache = path.join(coderHome, ".cache/chromium-headless");
    const desktopChromium = path.join(coderHome, ".cache/t3-chromium");
    const mesaCache = path.join(coderHome, ".cache/mesa_shader_cache");
    const mesaDbCache = path.join(coderHome, ".cache/mesa_shader_cache_db");

    await writeSizedFile(path.join(compileCache, "v8.bin"), 2000);
    await writeSizedFile(path.join(headlessCache, "cache.bin"), 3000);
    await writeSizedFile(path.join(desktopChromium, "Cache/data_0"), 4000);
    await writeSizedFile(path.join(mesaCache, "shader.bin"), 5000);
    await writeSizedFile(path.join(mesaDbCache, "index.db"), 6000);

    // Desktop running -> only compile-cache & chromium-headless are cleanable; desktop caches protected
    const runningReport = await fx.service.scan();
    const runningV8 = runningReport.categories.find((c) => c.id === "v8_browser_caches")!;
    expect(runningV8).toMatchObject({
      id: "v8_browser_caches",
      group: "caches",
      risk: "caution",
      defaultSelected: false,
      itemCount: 2,
      skippedCount: 3,
      reclaimableBytes: 5000,
    });
    expect(runningV8.protectedNote).toContain("running");
    expect(runningReport.defaultSelectedReclaimableBytes).toBe(0);
    expect(runningReport.totalReclaimableBytes).toBe(5000);

    const runningRun = await fx.service.runCleanup({
      categories: ["v8_browser_caches"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(runningRun.totalDeletedCount).toBe(2);
    expect(runningRun.totalFreedBytes).toBe(5000);
    expect(await pathExists(compileCache)).toBe(false);
    expect(await pathExists(headlessCache)).toBe(false);
    expect(await pathExists(desktopChromium)).toBe(true);
    expect(await pathExists(mesaCache)).toBe(true);
    expect(await pathExists(mesaDbCache)).toBe(true);

    // Desktop hibernated -> now desktop caches are also cleaned
    await writeSizedFile(path.join(compileCache, "v8.bin"), 2000);
    await writeSizedFile(path.join(headlessCache, "cache.bin"), 3000);
    fx.state.desktopState = "hibernated";

    const hibernatedReport = await fx.service.scan();
    const hibernatedV8 = hibernatedReport.categories.find((c) => c.id === "v8_browser_caches")!;
    expect(hibernatedV8).toMatchObject({
      defaultSelected: false,
      risk: "caution",
      itemCount: 5,
      skippedCount: 0,
      reclaimableBytes: 20000,
    });

    const hibernatedRun = await fx.service.runCleanup({
      categories: ["v8_browser_caches"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(hibernatedRun.totalDeletedCount).toBe(5);
    expect(hibernatedRun.totalFailedCount).toBe(0);
    expect(hibernatedRun.totalFreedBytes).toBe(20000);
    expect(await pathExists(compileCache)).toBe(false);
    expect(await pathExists(headlessCache)).toBe(false);
    expect(await pathExists(desktopChromium)).toBe(false);
    expect(await pathExists(mesaCache)).toBe(false);
    expect(await pathExists(mesaDbCache)).toBe(false);
  });

  it("9. symlink escape defense skips symlinked ~/.cache and symlinked entries and never deletes external sentinel files", async () => {
    const fx = await createUnitFixture();
    const coderHome = fx.gatewayEnv.CODER_HOME;
    const t3Home = fx.gatewayEnv.T3CODE_HOME;

    // External sentinel directory completely outside CODER_HOME & T3CODE_HOME
    const outsideDir = path.join(fx.tmp, "outside-secret");
    const externalCacheDir = path.join(outsideDir, "cache-target");
    const externalCacheSentinel = path.join(externalCacheDir, "uv/sentinel.txt");
    const externalEntryDir = path.join(outsideDir, "entry-target");
    const externalEntrySentinel = path.join(externalEntryDir, "sentinel-entry.txt");
    const externalLogSentinel = path.join(outsideDir, "sentinel-log.txt");

    await fs.mkdir(path.dirname(externalCacheSentinel), { recursive: true });
    await fs.writeFile(externalCacheSentinel, "DO_NOT_DELETE_CACHE_SENTINEL", "utf8");
    await fs.mkdir(externalEntryDir, { recursive: true });
    await fs.writeFile(externalEntrySentinel, "DO_NOT_DELETE_ENTRY_SENTINEL", "utf8");
    await fs.writeFile(externalLogSentinel, "DO_NOT_DELETE_LOG_SENTINEL", "utf8");

    // Scenario A: Entire ~/.cache is a symlink to external directory
    const cacheLinkPath = path.join(coderHome, ".cache");
    await fs.symlink(externalCacheDir, cacheLinkPath, "dir");

    const scanA = await fx.service.scan();
    expect(scanA.categories.find((c) => c.id === "pkg_caches")!.itemCount).toBe(0);

    const cleanA = await fx.service.runCleanup({
      categories: ["pkg_caches"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(cleanA.totalDeletedCount).toBe(0);
    expect(await pathExists(externalCacheSentinel)).toBe(true);

    // Direct safeRemoveTarget traversing symlinked ~/.cache MUST reject
    await expect(
      fx.service.safeRemoveTarget({
        targetPath: path.join(coderHome, ".cache/uv"),
        allowedRoot: coderHome,
      }),
    ).rejects.toThrow(/Refusing to traverse symlink/);
    expect(await pathExists(externalCacheSentinel)).toBe(true);

    // Scenario B: Real ~/.cache with symlinked entry ~/.cache/uv -> externalEntryDir
    // and symlinked rotated log -> externalLogSentinel
    await fs.unlink(cacheLinkPath);
    await fs.mkdir(cacheLinkPath, { recursive: true });
    const uvSymlink = path.join(cacheLinkPath, "uv");
    await fs.symlink(externalEntryDir, uvSymlink, "dir");

    const logsDir = path.join(t3Home, "userdata/logs");
    await fs.mkdir(logsDir, { recursive: true });
    const logSymlink = path.join(logsDir, "server.trace.ndjson.5");
    await fs.symlink(externalLogSentinel, logSymlink, "file");

    const scanB = await fx.service.scan();
    const pkgB = scanB.categories.find((c) => c.id === "pkg_caches")!;
    const logsB = scanB.categories.find((c) => c.id === "rotated_logs")!;
    expect(pkgB.itemCount).toBe(0);
    expect(pkgB.skippedCount).toBeGreaterThanOrEqual(1);
    expect(logsB.itemCount).toBe(0);
    expect(logsB.skippedCount).toBeGreaterThanOrEqual(1);

    const cleanB = await fx.service.runCleanup({
      categories: ["pkg_caches", "rotated_logs"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(cleanB.totalDeletedCount).toBe(0);
    expect(await pathExists(externalEntrySentinel)).toBe(true);
    expect(await pathExists(externalLogSentinel)).toBe(true);

    // safeRemoveTarget MUST refuse paths traversing through uvSymlink or escaping allowedRoot
    await expect(
      fx.service.safeRemoveTarget({
        targetPath: path.join(uvSymlink, "sentinel-entry.txt"),
        allowedRoot: coderHome,
      }),
    ).rejects.toThrow(/Refusing to traverse symlink/);
    await expect(
      fx.service.safeRemoveTarget({
        targetPath: externalLogSentinel,
        allowedRoot: t3Home,
      }),
    ).rejects.toThrow(/outside allowed root/);
    await expect(
      fx.service.safeRemoveTarget({
        targetPath: path.join(coderHome, ".cache/../../outside-secret/sentinel-log.txt"),
        allowedRoot: coderHome,
      }),
    ).rejects.toThrow(/outside allowed root/);

    // Even if safeRemoveTarget is called directly on the symlink entry itself,
    // it unlinks ONLY the symlink and NEVER deletes the external target or sentinel!
    const symlinkOutcome = await fx.service.safeRemoveTarget({
      targetPath: uvSymlink,
      allowedRoot: coderHome,
    });
    expect(symlinkOutcome).toBe("removed");
    expect(await pathExists(uvSymlink)).toBe(false);
    expect(await pathExists(externalEntrySentinel)).toBe(true);
    expect(await fs.readFile(externalEntrySentinel, "utf8")).toBe("DO_NOT_DELETE_ENTRY_SENTINEL");
    expect(await fs.readFile(externalLogSentinel, "utf8")).toBe("DO_NOT_DELETE_LOG_SENTINEL");
  });

  describe("10. Fastify API, Async SSE Streaming, PUT /settings diskCleanup, ConfigStore env & Auto-Cleanup Loop", () => {
    it("10a. gates unauthenticated requests (401), validates GET /storage/scan query params, streams async POST /storage/cleanup SSE logs, and persists PUT /settings diskCleanup", async () => {
      const fx = await createGatewayFixture();
      const now = Date.now();

      // Seed cleanable & protected fixtures on disk
      const npmCacheFile = path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/item.bin");
      const corepackFile = path.join(
        fx.gatewayEnv.CODER_HOME,
        ".cache/node/corepack/pnpm/pnpm.cjs",
      );
      const scratchDir3d = path.join(
        fx.gatewayEnv.T3CODE_HOME,
        "userdata/providers/antigravity/acct-api/antigravity-acp/brain/conv-3d/scratch",
      );
      const convDir3d = path.dirname(scratchDir3d);
      const providerLog10d = path.join(
        fx.gatewayEnv.T3CODE_HOME,
        "userdata/logs/provider/events.api-test.log",
      );

      await writeSizedFile(npmCacheFile, 4096);
      await writeSizedFile(corepackFile, 256);
      await writeSizedFile(path.join(scratchDir3d, "temp.bin"), 3072);
      await setTreeMtime(convDir3d, now - 3 * DAY_MS);
      await writeSizedFile(providerLog10d, 2048, now - 10 * DAY_MS);

      // Create 3 real snapshots
      for (let i = 1; i <= 3; i += 1) {
        await fx.snapshotService.createSnapshot({ scope: "config", note: `api-snap-${i}` });
        await new Promise((r) => setTimeout(r, 15));
      }

      // 1. Unauthenticated requests MUST return 401
      const unauthScan = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan`);
      expect(unauthScan.status).toBe(401);

      const unauthCleanup = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
      });
      expect(unauthCleanup.status).toBe(401);

      // 2. Authenticated GET /storage/scan validates against schema & honors query params
      const strictScanRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan?snapshotKeepCount=1&scratchMinAgeDays=5&logMinAgeDays=14`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(strictScanRes.status).toBe(200);
      const strictReport = DiskCleanupReportResponseSchema.parse(await strictScanRes.json());
      expect(strictReport.options).toEqual({
        snapshotKeepCount: 1,
        scratchMinAgeDays: 5,
        logMinAgeDays: 14,
      });
      expect(strictReport.categories.find((c) => c.id === "old_snapshots")?.itemCount).toBe(2);
      expect(strictReport.categories.find((c) => c.id === "antigravity_scratch")?.itemCount).toBe(
        0,
      );
      expect(strictReport.categories.find((c) => c.id === "rotated_logs")?.itemCount).toBe(0);

      const looseScanRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan?snapshotKeepCount=2&scratchMinAgeDays=1&logMinAgeDays=7`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(looseScanRes.status).toBe(200);
      const looseReport = DiskCleanupReportResponseSchema.parse(await looseScanRes.json());
      expect(looseReport.options).toEqual({
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(looseReport.categories.find((c) => c.id === "old_snapshots")?.itemCount).toBe(1);
      expect(looseReport.categories.find((c) => c.id === "antigravity_scratch")?.itemCount).toBe(1);
      expect(looseReport.categories.find((c) => c.id === "rotated_logs")?.itemCount).toBe(1);

      // 3. Authenticated async POST /storage/cleanup returns 202 + streams SSE logs to completion
      const cleanupRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          categories: ["pkg_caches", "rotated_logs"],
          logMinAgeDays: 7,
          async: true,
        }),
      });
      expect(cleanupRes.status).toBe(202);
      const cleanupBody = (await cleanupRes.json()) as {
        ok: boolean;
        accepted: boolean;
        task: { id: string; domain: string; action: string };
      };
      expect(cleanupBody.ok).toBe(true);
      expect(cleanupBody.accepted).toBe(true);
      expect(cleanupBody.task.domain).toBe("storage");
      expect(cleanupBody.task.action).toBe("storage:cleanup");

      const streamRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(cleanupBody.task.id)}/stream`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
      expect(streamRes.headers.get("x-accel-buffering")).toBe("no");
      const ssePayload = await streamRes.text();
      expect(ssePayload).toContain("event: log");
      expect(ssePayload).toContain("[storage]");
      expect(ssePayload).toContain("event: status");
      expect(ssePayload).toContain("event: done");
      expect(ssePayload).toContain('"status":"succeeded"');

      // Inspect completed task details & result contract
      const taskDetailRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(cleanupBody.task.id)}`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(taskDetailRes.status).toBe(200);
      const taskDetail = (await taskDetailRes.json()) as {
        task: { status: string; result: unknown };
      };
      expect(taskDetail.task.status).toBe("succeeded");
      const parsedRunResult = DiskCleanupRunResultSchema.parse(taskDetail.task.result);
      expect(parsedRunResult.totalDeletedCount).toBe(2);
      expect(parsedRunResult.totalFailedCount).toBe(0);
      expect(parsedRunResult.totalFreedBytes).toBe(4096 + 2048);

      // Verify target files were genuinely freed while protected files survived
      expect(await pathExists(path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache"))).toBe(false);
      expect(await pathExists(providerLog10d)).toBe(false);
      expect(await pathExists(corepackFile)).toBe(true);

      // 3b. Synchronous POST /storage/cleanup returns result + updated report and frees antigravity_scratch
      const syncCleanupRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          categories: ["antigravity_scratch"],
          scratchMinAgeDays: 1,
          async: false,
        }),
      });
      expect(syncCleanupRes.status).toBe(200);
      const syncBody = (await syncCleanupRes.json()) as {
        ok: boolean;
        result: unknown;
        report: unknown;
      };
      expect(syncBody.ok).toBe(true);
      const syncResult = DiskCleanupRunResultSchema.parse(syncBody.result);
      expect(syncResult.totalDeletedCount).toBe(1);
      expect(syncResult.totalFreedBytes).toBe(3072);
      const syncReport = DiskCleanupReportResponseSchema.parse(syncBody.report);
      expect(syncReport.categories.find((c) => c.id === "antigravity_scratch")?.itemCount).toBe(0);
      expect(await pathExists(scratchDir3d)).toBe(false);

      // 3c. Concurrent storage task conflict returns 409
      let releaseBlocker!: () => void;
      const blockerPromise = new Promise<void>((resolve) => {
        releaseBlocker = resolve;
      });
      const blockerTask = fx.taskManager.startTask({
        domain: "storage",
        action: "storage:cleanup",
        title: "Blocker Cleanup",
        target: { kind: "storage", action: "cleanup" },
        run: async () => {
          await blockerPromise;
          return { ok: true };
        },
      });
      try {
        const conflictRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
        });
        expect(conflictRes.status).toBe(409);
      } finally {
        releaseBlocker();
        await blockerTask.promise;
      }

      // 4. PUT /settings persists diskCleanup and GET /settings returns it (including partial merge)
      const putRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          diskCleanup: {
            enabled: true,
            intervalHours: 12,
            snapshotKeepCount: 4,
            scratchMinAgeDays: 3,
            logMinAgeDays: 14,
            includeOldSnapshots: true,
          },
        }),
      });
      expect(putRes.status).toBe(200);

      const getSettingsRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        headers: { Cookie: fx.cookie },
      });
      expect(getSettingsRes.status).toBe(200);
      const settingsJson = (await getSettingsRes.json()) as {
        diskCleanup: Record<string, unknown>;
      };
      expect(settingsJson.diskCleanup).toEqual({
        enabled: true,
        intervalHours: 12,
        snapshotKeepCount: 4,
        scratchMinAgeDays: 3,
        logMinAgeDays: 14,
        includeOldSnapshots: true,
      });

      // Partial diskCleanup patch preserves untouched fields and writes to gateway.config.json
      const patchRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          diskCleanup: { enabled: false },
        }),
      });
      expect(patchRes.status).toBe(200);

      const onDisk = JSON.parse(
        await fs.readFile(path.join(fx.gatewayEnv.T3GW_DATA_DIR, "gateway.config.json"), "utf8"),
      ) as { diskCleanup: Record<string, unknown> };
      expect(onDisk.diskCleanup).toEqual({
        enabled: false,
        intervalHours: 12,
        snapshotKeepCount: 4,
        scratchMinAgeDays: 3,
        logMinAgeDays: 14,
        includeOldSnapshots: true,
      });
    });

    it("10b. ConfigStore.init() honors DISK_AUTO_CLEANUP_* and DISK_* retention environment variables", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-disk-env-"));
      tempDirs.push(tmp);

      const env = GatewayEnvSchema.parse({
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        DISK_AUTO_CLEANUP_ENABLED: "true",
        DISK_AUTO_CLEANUP_INTERVAL_HOURS: "48",
        DISK_SNAPSHOT_KEEP_COUNT: "5",
        DISK_SCRATCH_MIN_AGE_DAYS: "4",
        DISK_LOG_MIN_AGE_DAYS: "21",
        DISK_AUTO_CLEANUP_SNAPSHOTS: "true",
      });

      const store = new ConfigStore(env);
      const cfg = await store.init();
      expect(cfg.diskCleanup).toEqual({
        enabled: true,
        intervalHours: 48,
        snapshotKeepCount: 5,
        scratchMinAgeDays: 4,
        logMinAgeDays: 21,
        includeOldSnapshots: true,
      });

      const persisted = JSON.parse(
        await fs.readFile(path.join(env.T3GW_DATA_DIR, "gateway.config.json"), "utf8"),
      ) as { diskCleanup: Record<string, unknown> };
      expect(persisted.diskCleanup).toEqual(cfg.diskCleanup);
    });

    it("10c. auto-cleanup loop skips when shouldRun() is false and runs only DISK_CLEANUP_AUTO_SAFE_CATEGORIES (never v8_browser_caches)", async () => {
      expect(DISK_CLEANUP_AUTO_SAFE_CATEGORIES).not.toContain("v8_browser_caches");
      expect(DISK_CLEANUP_AUTO_SAFE_CATEGORIES).not.toContain("old_snapshots");

      const fx = await createUnitFixture({
        desktopState: "hibernated",
        envOverrides: {
          DISK_AUTO_CLEANUP_ENABLED: "true",
          DISK_AUTO_CLEANUP_INTERVAL_HOURS: "24",
          DISK_SNAPSHOT_KEEP_COUNT: "1",
          DISK_AUTO_CLEANUP_SNAPSHOTS: "false",
        },
      });

      const npmCache = path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/auto.bin");
      const rotatedTrace = path.join(
        fx.gatewayEnv.T3CODE_HOME,
        "userdata/logs/server.trace.ndjson.3",
      );
      const v8CompileCache = path.join(
        fx.gatewayEnv.CODER_HOME,
        ".cache/t3code/compile-cache/v8.bin",
      );
      const v8DesktopChromium = path.join(
        fx.gatewayEnv.CODER_HOME,
        ".cache/t3-chromium/Cache/data_0",
      );

      await writeSizedFile(npmCache, 2048);
      await writeSizedFile(rotatedTrace, 1024);
      await writeSizedFile(v8CompileCache, 4096);
      await writeSizedFile(v8DesktopChromium, 4096);

      // Create 3 real snapshots (must be untouched while includeOldSnapshots=false)
      for (let i = 1; i <= 3; i += 1) {
        await fx.realSnapshotService.createSnapshot({ scope: "config", note: `auto-snap-${i}` });
        await new Promise((r) => setTimeout(r, 15));
      }

      let allowRun = false;
      let shouldRunChecks = 0;
      const logs: string[] = [];

      fx.service.startAutoCleanupLoop({
        shouldRun: () => {
          shouldRunChecks += 1;
          return allowRun;
        },
        log: (line) => logs.push(line),
        initialDelayMs: 15,
        checkIntervalMs: 25,
      });

      // Wait until multiple ticks have checked shouldRun() while false
      await waitForCondition(() => shouldRunChecks >= 3);
      expect(logs).toHaveLength(0);
      expect(await pathExists(npmCache)).toBe(true);
      expect(await pathExists(rotatedTrace)).toBe(true);
      expect(await pathExists(v8CompileCache)).toBe(true);
      expect(await pathExists(v8DesktopChromium)).toBe(true);
      expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(3);

      // Now permit auto-cleanup to run
      allowRun = true;
      await waitForCondition(() => logs.some((l) => l.includes("Auto-cleanup freed")));

      // Safe categories cleaned
      expect(await pathExists(path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache"))).toBe(false);
      expect(await pathExists(rotatedTrace)).toBe(false);

      // v8_browser_caches NEVER auto-cleaned (even when desktop is hibernated!)
      expect(await pathExists(v8CompileCache)).toBe(true);
      expect(await pathExists(v8DesktopChromium)).toBe(true);

      // old_snapshots preserved because includeOldSnapshots=false
      expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(3);

      fx.service.stopAutoCleanupLoop();

      // Verify includeOldSnapshots=true prunes old snapshots on auto-cleanup while STILL never touching v8_browser_caches
      await fx.configStore.update({
        diskCleanup: { includeOldSnapshots: true, snapshotKeepCount: 1 },
      });
      // Advance mocked clock beyond intervalHours so next auto pass is eligible
      fx.state.nowMs += 25 * HOUR_MS;

      const logsWithSnaps: string[] = [];
      fx.service.startAutoCleanupLoop({
        shouldRun: () => true,
        log: (line) => logsWithSnaps.push(line),
        initialDelayMs: 15,
        checkIntervalMs: 25,
      });

      await waitForCondition(() => logsWithSnaps.some((l) => l.includes("Auto-cleanup freed")));
      expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(1);
      expect(await pathExists(v8CompileCache)).toBe(true);
      expect(await pathExists(v8DesktopChromium)).toBe(true);
      fx.service.stopAutoCleanupLoop();
    });
  });

  describe("11. Security Hardening Regressions (C1, H1, H2, H3, H4, M1, M2, M3, M4, L2)", () => {
    it("11a. [H1 + C1] cleanly removes 0500 read-only antigravity-acp release dirs with 0400 files without following internal symlinks (both in-process and under real gosu non-root when Linux root)", async () => {
      // Part 1: In-process removal (CODER_USER === "")
      const fx = await createUnitFixture();
      const t3Home = fx.gatewayEnv.T3CODE_HOME;
      const acpArchDir = path.join(t3Home, "tools/antigravity-acp/linux-x64");
      const acpVersionsDir = path.join(acpArchDir, "versions");
      const activeRel = path.join(acpVersionsDir, "rel-active");
      const roOldRel = path.join(acpVersionsDir, "rel-readonly-old");
      const roNestedDir = path.join(roOldRel, "nested-ro");
      const roFile = path.join(roNestedDir, "acp-bin");

      const outsideDir = path.join(fx.tmp, "outside-ro-sentinel");
      const outsideFile = path.join(outsideDir, "sentinel.txt");
      await fs.mkdir(outsideDir, { recursive: true });
      await fs.writeFile(outsideFile, "MUST_STAY_INTACT", "utf8");
      await fs.chmod(outsideDir, 0o500);

      await fs.mkdir(acpVersionsDir, { recursive: true });
      await fs.writeFile(
        path.join(acpArchDir, "active.json"),
        JSON.stringify({ releaseId: "rel-active" }),
        "utf8",
      );
      await writeSizedFile(path.join(activeRel, "acp-bin"), 1024);
      await setTreeMtime(activeRel, FIXED_NOW - 1 * HOUR_MS);

      await writeSizedFile(roFile, 2048);
      await fs.symlink(outsideDir, path.join(roOldRel, "ext-link"), "dir");
      await setTreeMtime(roOldRel, FIXED_NOW - 10 * DAY_MS);

      // Lock permissions bottom-up (0400 file inside 0500 nested dir inside 0500 release dir)
      await fs.chmod(roFile, 0o400);
      await fs.chmod(roNestedDir, 0o500);
      await fs.chmod(roOldRel, 0o500);

      try {
        const res = await fx.service.runCleanup({
          categories: ["old_managed_tools"],
          snapshotKeepCount: 2,
          scratchMinAgeDays: 1,
          logMinAgeDays: 7,
        });
        expect(res.totalDeletedCount).toBe(1);
        expect(res.totalFailedCount).toBe(0);
        expect(await pathExists(roOldRel)).toBe(false);
        expect(await pathExists(activeRel)).toBe(true);
        // External symlink target MUST remain untouched and retain its 0500 mode
        expect(await pathExists(outsideFile)).toBe(true);
        expect((await fs.lstat(outsideDir)).mode & 0o777).toBe(0o500);
      } finally {
        await fs.chmod(roOldRel, 0o700).catch(() => undefined);
        await fs.chmod(roNestedDir, 0o700).catch(() => undefined);
        await fs.chmod(outsideDir, 0o700).catch(() => undefined);
      }

      // Part 2: Real privilege-dropped gosu removal when running as Linux root with gosu + nobody
      const isLinuxRoot =
        process.platform === "linux" &&
        typeof process.getuid === "function" &&
        process.getuid() === 0;
      const hasGosu = fsSync.existsSync("/usr/sbin/gosu") || fsSync.existsSync("/usr/bin/gosu");

      if (isLinuxRoot && hasGosu) {
        const gosuFx = await createUnitFixture({
          envOverrides: { CODER_USER: "nobody" },
        });
        const nobodyUid = 65534;
        const nobodyGid = 65534;

        // Allow nobody to traverse the temporary fixture root
        await fs.chmod(gosuFx.tmp, 0o755);
        await fs.chmod(gosuFx.gatewayEnv.T3CODE_HOME, 0o755);
        await fs.chmod(gosuFx.gatewayEnv.CODER_HOME, 0o755);

        const gosuAcpArch = path.join(
          gosuFx.gatewayEnv.T3CODE_HOME,
          "tools/antigravity-acp/linux-x64",
        );
        const gosuVersionsDir = path.join(gosuAcpArch, "versions");
        const gosuActiveRel = path.join(gosuVersionsDir, "rel-active");
        const gosuRoRel = path.join(gosuVersionsDir, "rel-ro-nobody");
        const gosuRoSub = path.join(gosuRoRel, "sub");
        const gosuRoBin = path.join(gosuRoSub, "binary");

        await fs.mkdir(gosuVersionsDir, { recursive: true });
        await fs.writeFile(
          path.join(gosuAcpArch, "active.json"),
          JSON.stringify({ releaseId: "rel-active" }),
          "utf8",
        );
        await writeSizedFile(path.join(gosuActiveRel, "binary"), 512);
        await setTreeMtime(gosuActiveRel, FIXED_NOW - 1 * HOUR_MS);
        await writeSizedFile(gosuRoBin, 1024);
        await setTreeMtime(gosuRoRel, FIXED_NOW - 5 * DAY_MS);

        // Chown to nobody:nobody and set 0500 dirs + 0400 file (real non-root EACCES without chmod 0700)
        for (const p of [
          path.join(gosuFx.gatewayEnv.T3CODE_HOME, "tools"),
          path.join(gosuFx.gatewayEnv.T3CODE_HOME, "tools/antigravity-acp"),
          gosuAcpArch,
          gosuVersionsDir,
          gosuRoRel,
          gosuRoSub,
          gosuRoBin,
        ]) {
          await fs.chown(p, nobodyUid, nobodyGid);
        }
        await fs.chmod(gosuRoBin, 0o400);
        await fs.chmod(gosuRoSub, 0o500);
        await fs.chmod(gosuRoRel, 0o500);

        const gosuRes = await gosuFx.service.runCleanup({
          categories: ["old_managed_tools"],
          snapshotKeepCount: 2,
          scratchMinAgeDays: 1,
          logMinAgeDays: 7,
        });
        expect(gosuRes.totalDeletedCount).toBe(1);
        expect(gosuRes.totalFailedCount).toBe(0);
        expect(await pathExists(gosuRoRel)).toBe(false);
        expect(await pathExists(gosuActiveRel)).toBe(true);

        // C1: Even a root-owned non-empty dir under CODER_HOME MUST NOT fall back to root fs.rm
        const coderCacheDir = path.join(gosuFx.gatewayEnv.CODER_HOME, ".cache");
        const rootOwnedTarget = path.join(coderCacheDir, "pip");
        await writeSizedFile(path.join(rootOwnedTarget, "root-secret.dat"), 256);
        await fs.chown(coderCacheDir, nobodyUid, nobodyGid);
        await fs.chmod(rootOwnedTarget, 0o755);
        await expect(
          gosuFx.service.safeRemoveTarget({
            targetPath: rootOwnedTarget,
            allowedRoot: gosuFx.gatewayEnv.CODER_HOME,
          }),
        ).rejects.toThrow(/gosu remove failed/i);
        expect(await pathExists(path.join(rootOwnedTarget, "root-secret.dat"))).toBe(true);

        // C1: Symlink removal under CODER_HOME runs via gosu nobody and leaves external sentinel untouched
        const extTarget = path.join(gosuFx.tmp, "root-ext-sentinel.txt");
        await fs.writeFile(extTarget, "ROOT_SENTINEL", "utf8");
        const linkUnderCoder = path.join(coderCacheDir, "uv");
        await fs.symlink(extTarget, linkUnderCoder);
        await fs.lchown(linkUnderCoder, nobodyUid, nobodyGid);
        const linkOutcome = await gosuFx.service.safeRemoveTarget({
          targetPath: linkUnderCoder,
          allowedRoot: gosuFx.gatewayEnv.CODER_HOME,
        });
        expect(linkOutcome).toBe("removed");
        expect(await pathExists(linkUnderCoder)).toBe(false);
        expect(await pathExists(extTarget)).toBe(true);
      }
    });

    it("11b. [H2] blocks pkg_caches when a packages task is active, blocks runtime staging during background prestaging, and blocks old_snapshots during active snapshot task", async () => {
      const taskManager = new OperationTaskManager();
      const fx = await createUnitFixture({ taskManager });
      const coderHome = fx.gatewayEnv.CODER_HOME;
      const t3Home = fx.gatewayEnv.T3CODE_HOME;

      // Seed pkg cache, runtime staging/part, and 3 snapshots
      const npmCacheFile = path.join(coderHome, ".npm/_cacache/pkg.bin");
      const oldPart = path.join(t3Home, "runtime/versions/0.2.20.tar.gz.part");
      const oldStaging = path.join(t3Home, "runtime/versions/.staging-0.2.20/payload.bin");
      await writeSizedFile(npmCacheFile, 2048);
      await writeSizedFile(oldPart, 4096, FIXED_NOW - 2 * HOUR_MS);
      await writeSizedFile(oldStaging, 4096);
      await setTreeMtime(path.dirname(oldStaging), FIXED_NOW - 2 * HOUR_MS);

      await writeSizedFile(path.join(t3Home, "userdata/settings.json"), 128);
      for (let i = 1; i <= 3; i += 1) {
        await fx.realSnapshotService.createSnapshot({ scope: "config", note: `h2-snap-${i}` });
        await new Promise((r) => setTimeout(r, 15));
      }

      // 1. Active "packages" task blocks pkg_caches in both scan() and runCleanup()
      let releasePkgTask!: () => void;
      const pkgTask = taskManager.startTask({
        domain: "packages",
        action: "packages:install",
        title: "Install Provider",
        run: async () => {
          await new Promise<void>((resolve) => {
            releasePkgTask = resolve;
          });
        },
      });

      try {
        const scanDuringPkg = await fx.service.scan();
        const pkgCat = scanDuringPkg.categories.find((c) => c.id === "pkg_caches")!;
        expect(pkgCat.blockedReason).toBe("busy");
        expect(pkgCat.protectedNote).toMatch(/package|provider/i);

        const cleanupDuringPkg = await fx.service.runCleanup({
          categories: ["pkg_caches"],
          snapshotKeepCount: 2,
          scratchMinAgeDays: 1,
          logMinAgeDays: 7,
        });
        expect(cleanupDuringPkg.totalDeletedCount).toBe(0);
        expect(await pathExists(npmCacheFile)).toBe(true);
      } finally {
        releasePkgTask();
        await pkgTask.promise;
      }

      // After packages task completes, pkg_caches unblocks and cleans
      const scanAfterPkg = await fx.service.scan();
      expect(scanAfterPkg.categories.find((c) => c.id === "pkg_caches")?.blockedReason).toBeNull();
      const cleanAfterPkg = await fx.service.runCleanup({
        categories: ["pkg_caches"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(cleanAfterPkg.totalDeletedCount).toBe(1);
      expect(await pathExists(npmCacheFile)).toBe(false);

      // 2. versionHub.isBackgroundPrestaging() blocks runtime staging/part even when isBusy() is false
      fx.state.versionHubBusy = false;
      fx.state.versionHubBackgroundPrestaging = true;

      const prestageScan = await fx.service.scan();
      const updaterCat = prestageScan.categories.find((c) => c.id === "updater_and_temp")!;
      expect(updaterCat.itemCount).toBe(0);
      expect(updaterCat.protectedNote).toContain("version update is busy");

      const prestageClean = await fx.service.runCleanup({
        categories: ["updater_and_temp"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(prestageClean.totalDeletedCount).toBe(0);
      expect(await pathExists(oldPart)).toBe(true);
      expect(await pathExists(path.dirname(oldStaging))).toBe(true);

      // Once background prestaging stops, runtime staging/part items become cleanable
      fx.state.versionHubBackgroundPrestaging = false;
      const idleClean = await fx.service.runCleanup({
        categories: ["updater_and_temp"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(idleClean.totalDeletedCount).toBe(2);
      expect(await pathExists(oldPart)).toBe(false);
      expect(await pathExists(path.dirname(oldStaging))).toBe(false);

      // 3. Active "snapshot" task in OperationTaskManager blocks old_snapshots
      let releaseSnapTask!: () => void;
      const snapTask = taskManager.startTask({
        domain: "snapshot",
        action: "snapshot:create:config",
        title: "Create Snapshot",
        run: async () => {
          await new Promise<void>((resolve) => {
            releaseSnapTask = resolve;
          });
        },
      });
      try {
        const snapBusyScan = await fx.service.scan({ snapshotKeepCount: 1 });
        expect(snapBusyScan.categories.find((c) => c.id === "old_snapshots")?.blockedReason).toBe(
          "busy",
        );
        const snapBusyClean = await fx.service.runCleanup({
          categories: ["old_snapshots"],
          snapshotKeepCount: 1,
          scratchMinAgeDays: 1,
          logMinAgeDays: 7,
        });
        expect(snapBusyClean.totalDeletedCount).toBe(0);
        expect(await fx.realSnapshotService.listSnapshots()).toHaveLength(3);
      } finally {
        releaseSnapTask();
        await snapTask.promise;
      }
    });

    it("11c. [H3] streams stderr error lines and marks async task failed when all deletions fail (and logs warning on partial failure)", async () => {
      const fx = await createGatewayFixture({
        createDiskCleanupService: (deps) => new DiskCleanupService(deps),
      });
      const service = fx.diskCleanupService!;
      const npmCacheFile = path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/item.bin");
      const pipCacheFile = path.join(fx.gatewayEnv.CODER_HOME, ".cache/pip/wheel.bin");
      await writeSizedFile(npmCacheFile, 2048);
      await writeSizedFile(pipCacheFile, 1024);

      // Case 1: All deletions fail -> task status MUST be "failed" with stderr failure log lines
      const allFailSpy = vi
        .spyOn(service, "safeRemoveTarget")
        .mockRejectedValue(new Error("EACCES: permission denied simulated"));

      const failReq = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
      });
      expect(failReq.status).toBe(202);
      const { task: failedTaskStart } = (await failReq.json()) as { task: { id: string } };

      await waitForCondition(() => {
        const t = fx.taskManager.getTask(failedTaskStart.id);
        return Boolean(t && t.status !== "running");
      });

      const failedDetailRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(failedTaskStart.id)}`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(failedDetailRes.status).toBe(200);
      const failedDetail = (await failedDetailRes.json()) as {
        task: { status: string; error: string | null };
        logs: Array<{ stream: string; line: string }>;
      };
      expect(failedDetail.task.status).toBe("failed");
      expect(failedDetail.task.error).toContain("EACCES: permission denied simulated");
      const stderrLines = failedDetail.logs.filter((l) => l.stream === "stderr").map((l) => l.line);
      expect(
        stderrLines.some(
          (line) =>
            line.includes("[storage] Failed to remove") &&
            line.includes("EACCES: permission denied simulated"),
        ),
      ).toBe(true);

      // Case 2: Partial failure (1 deleted, 1 failed) -> succeeds with stderr failure & warning summary
      allFailSpy.mockRestore();
      const originalRemove = service.safeRemoveTarget.bind(service);
      const partialSpy = vi
        .spyOn(service, "safeRemoveTarget")
        .mockImplementation(async (input) => {
          if (input.targetPath.includes(".cache/pip")) {
            throw new Error("EBUSY: simulated partial failure");
          }
          return originalRemove(input);
        });

      try {
        const partialReq = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
        });
        expect(partialReq.status).toBe(202);
        const { task: partialTaskStart } = (await partialReq.json()) as { task: { id: string } };

        await waitForCondition(() => {
          const t = fx.taskManager.getTask(partialTaskStart.id);
          return Boolean(t && t.status !== "running");
        });

        const partialDetailRes = await fetch(
          `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(partialTaskStart.id)}`,
          { headers: { Cookie: fx.cookie } },
        );
        const partialDetail = (await partialDetailRes.json()) as {
          task: { status: string; result: { totalDeletedCount: number; totalFailedCount: number } };
          logs: Array<{ stream: string; line: string }>;
        };
        expect(partialDetail.task.status).toBe("succeeded");
        expect(partialDetail.task.result.totalDeletedCount).toBe(1);
        expect(partialDetail.task.result.totalFailedCount).toBe(1);
        const partialStderr = partialDetail.logs
          .filter((l) => l.stream === "stderr")
          .map((l) => l.line);
        expect(partialStderr.some((l) => l.includes("EBUSY: simulated partial failure"))).toBe(true);
        expect(partialStderr.some((l) => l.includes("partial failures"))).toBe(true);
      } finally {
        partialSpy.mockRestore();
      }
    });

    it("11d. [H4 + L2] returns 409 TASK_CONFLICT with activeTaskId on real concurrent async/sync POST /storage/cleanup and wires setTaskManager on injected service", async () => {
      let releaseCleanup!: () => void;
      let reachedRemove!: () => void;
      const reachedRemovePromise = new Promise<void>((resolve) => {
        reachedRemove = resolve;
      });

      const fx = await createGatewayFixture({
        createDiskCleanupService: (deps) => {
          // Deliberately omit taskManager here to verify api-routes wires setTaskManager(taskManager) (L2)
          const svc = new DiskCleanupService({
            gatewayEnv: deps.gatewayEnv,
            configStore: deps.configStore,
            supervisor: deps.supervisor,
            snapshotService: deps.snapshotService,
            versionHub: deps.versionHub,
            desktopSupervisor: deps.desktopSupervisor,
          });
          const origRemove = svc.safeRemoveTarget.bind(svc);
          vi.spyOn(svc, "safeRemoveTarget").mockImplementation(async (input) => {
            reachedRemove();
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
            return origRemove(input);
          });
          return svc;
        },
      });

      const npmCacheFile = path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/slow.bin");
      await writeSizedFile(npmCacheFile, 2048);

      // L2: Verify setTaskManager was wired on the injected DiskCleanupService by checking active packages task
      let releasePkg!: () => void;
      const pkgTask = fx.taskManager.startTask({
        domain: "packages",
        action: "packages:install",
        title: "L2 Wiring Check",
        run: async () => {
          await new Promise<void>((resolve) => {
            releasePkg = resolve;
          });
        },
      });
      try {
        const scanDuringPkg = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan`, {
          headers: { Cookie: fx.cookie },
        });
        expect(scanDuringPkg.status).toBe(200);
        const scanReport = DiskCleanupReportResponseSchema.parse(await scanDuringPkg.json());
        expect(scanReport.categories.find((c) => c.id === "pkg_caches")?.blockedReason).toBe(
          "busy",
        );
      } finally {
        releasePkg();
        await pkgTask.promise;
      }

      // H4: Start a real async cleanup so BOTH diskCleanupService.isBusy() AND taskManager.getActiveTask("storage") are active
      const firstRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
      });
      expect(firstRes.status).toBe(202);
      const { task: firstTask } = (await firstRes.json()) as { task: { id: string } };

      await reachedRemovePromise;
      expect(fx.diskCleanupService!.isBusy()).toBe(true);

      try {
        // Concurrent async POST MUST return 409 TASK_CONFLICT with activeTaskId (not preempted by guard)
        const secondAsyncRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
        });
        expect(secondAsyncRes.status).toBe(409);
        const secondAsyncBody = (await secondAsyncRes.json()) as {
          code?: string;
          activeTaskId?: string;
        };
        expect(secondAsyncBody.code).toBe("TASK_CONFLICT");
        expect(secondAsyncBody.activeTaskId).toBe(firstTask.id);

        // Concurrent sync POST MUST also return 409 TASK_CONFLICT with activeTaskId
        const secondSyncRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: false }),
        });
        expect(secondSyncRes.status).toBe(409);
        const secondSyncBody = (await secondSyncRes.json()) as {
          code?: string;
          activeTaskId?: string;
        };
        expect(secondSyncBody.code).toBe("TASK_CONFLICT");
        expect(secondSyncBody.activeTaskId).toBe(firstTask.id);
      } finally {
        releaseCleanup();
        await waitForCondition(() => {
          const t = fx.taskManager.getTask(firstTask.id);
          return Boolean(t && t.status !== "running");
        });
      }
    });

    it("11e. [M1] checks deep mtimes in temp/staging dirs, fails closed on tree.truncated, and protects active Antigravity sessions via .pb, transcript_full.jsonl, notes.md, steps, and messages", async () => {
      const fx = await createUnitFixture();
      const coderHome = fx.gatewayEnv.CODER_HOME;
      const t3Home = fx.gatewayEnv.T3CODE_HOME;
      const oldTime = FIXED_NOW - 5 * DAY_MS;
      const recentTime = FIXED_NOW - 2 * MINUTE_MS;

      // 1. Deep mtime checks: parent dir is OLD, nested child file is RECENT
      const agTmpSub = path.join(t3Home, "userdata/antigravity-tmp/deep-active");
      const agTmpNested = path.join(agTmpSub, "nested/active.dat");
      await writeSizedFile(agTmpNested, 512);
      await setTreeMtime(agTmpSub, oldTime);
      await setMtime(agTmpNested, recentTime);

      const codexBackup = path.join(coderHome, ".codex/.tmp/plugins-backup-deep");
      const codexBackupNested = path.join(codexBackup, "sub/file.js");
      await writeSizedFile(codexBackupNested, 512);
      await setTreeMtime(codexBackup, oldTime);
      await setMtime(codexBackupNested, recentTime);

      const pendingSub = path.join(coderHome, ".cache/t3code-updater/pending/nested-pkg");
      const pendingNested = path.join(pendingSub, "chunk.bin");
      await writeSizedFile(pendingNested, 512);
      await setTreeMtime(pendingSub, oldTime);
      await setMtime(pendingNested, recentTime);

      const runtimeStagingSub = path.join(t3Home, "runtime/versions/.staging-deep");
      const runtimeStagingNested = path.join(runtimeStagingSub, "bin/t3");
      await writeSizedFile(runtimeStagingNested, 512);
      await setTreeMtime(runtimeStagingSub, oldTime);
      await setMtime(runtimeStagingNested, recentTime);

      // 2. Full Antigravity active-session guards
      const acpRoot = path.join(
        t3Home,
        "userdata/providers/antigravity/acct-m1/antigravity-acp",
      );
      const brainRoot = path.join(acpRoot, "brain");

      // 2a. Protected via conversations/<convId>.pb
      const convPbDir = path.join(brainRoot, "conv-pb-active");
      await writeSizedFile(path.join(convPbDir, "scratch/tmp.bin"), 1024);
      await setTreeMtime(convPbDir, oldTime);
      await writeSizedFile(path.join(acpRoot, "conversations/conv-pb-active.pb"), 256, recentTime);

      // 2b. Protected via .system_generated/logs/transcript_full.jsonl
      const convTxFullDir = path.join(brainRoot, "conv-txfull-active");
      const txFullPath = path.join(convTxFullDir, ".system_generated/logs/transcript_full.jsonl");
      await writeSizedFile(path.join(convTxFullDir, "scratch/tmp.bin"), 1024);
      await writeSizedFile(txFullPath, 256);
      await setTreeMtime(convTxFullDir, oldTime);
      await setMtime(txFullPath, recentTime);

      // 2c. Protected via direct file brain/<convId>/notes.md modified in-place (dir mtime stays old!)
      const convNotesDir = path.join(brainRoot, "conv-notes-active");
      const notesPath = path.join(convNotesDir, "notes.md");
      await writeSizedFile(path.join(convNotesDir, "scratch/tmp.bin"), 1024);
      await writeSizedFile(notesPath, 256);
      await setTreeMtime(convNotesDir, oldTime);
      await setMtime(notesPath, recentTime);

      // 2d. Protected via .system_generated/steps/<step>/output.txt
      const convStepsDir = path.join(brainRoot, "conv-steps-active");
      const stepFile = path.join(convStepsDir, ".system_generated/steps/001/output.txt");
      await writeSizedFile(path.join(convStepsDir, "scratch/tmp.bin"), 1024);
      await writeSizedFile(stepFile, 256);
      await setTreeMtime(convStepsDir, oldTime);
      await setMtime(stepFile, recentTime);

      // 2e. Protected via .system_generated/messages/<msg>.json
      const convMsgDir = path.join(brainRoot, "conv-msg-active");
      const msgFile = path.join(convMsgDir, ".system_generated/messages/m1.json");
      await writeSizedFile(path.join(convMsgDir, "scratch/tmp.bin"), 1024);
      await writeSizedFile(msgFile, 256);
      await setTreeMtime(convMsgDir, oldTime);
      await setMtime(msgFile, recentTime);

      // 2f. Control: genuinely stale conversation IS still eligible
      const convStaleDir = path.join(brainRoot, "conv-truly-stale");
      await writeSizedFile(path.join(convStaleDir, "notes.md"), 128);
      await writeSizedFile(path.join(convStaleDir, "scratch/old.bin"), 2048);
      await setTreeMtime(convStaleDir, oldTime);
      await writeSizedFile(path.join(acpRoot, "conversations/conv-truly-stale.pb"), 128, oldTime);

      const report = await fx.service.scan({ scratchMinAgeDays: 1 });
      expect(report.categories.find((c) => c.id === "updater_and_temp")?.itemCount).toBe(0);
      expect(report.categories.find((c) => c.id === "codex_tmp_backups")?.itemCount).toBe(0);

      const scratchCat = report.categories.find((c) => c.id === "antigravity_scratch")!;
      expect(scratchCat.itemCount).toBe(1);
      expect(scratchCat.skippedCount).toBe(5);
      expect(scratchCat.samples[0]?.path).toBe(path.join(convStaleDir, "scratch"));

      // 3. Fail-closed on tree.truncated (using low maxWalkEntries)
      const truncFx = await createUnitFixture({ maxWalkEntries: 2 });
      const truncScratch = path.join(
        truncFx.gatewayEnv.T3CODE_HOME,
        "userdata/providers/antigravity/acct-tr/antigravity-acp/brain/conv-huge/scratch",
      );
      await writeSizedFile(path.join(truncScratch, "a.bin"), 64);
      await writeSizedFile(path.join(truncScratch, "b.bin"), 64);
      await writeSizedFile(path.join(truncScratch, "c.bin"), 64);
      await setTreeMtime(path.dirname(truncScratch), oldTime);

      const truncAgTmp = path.join(
        truncFx.gatewayEnv.T3CODE_HOME,
        "userdata/antigravity-tmp/huge-dir",
      );
      await writeSizedFile(path.join(truncAgTmp, "1.bin"), 64);
      await writeSizedFile(path.join(truncAgTmp, "2.bin"), 64);
      await writeSizedFile(path.join(truncAgTmp, "3.bin"), 64);
      await setTreeMtime(truncAgTmp, oldTime);

      const truncReport = await truncFx.service.scan({ scratchMinAgeDays: 1 });
      expect(truncReport.categories.find((c) => c.id === "antigravity_scratch")?.itemCount).toBe(0);
      expect(
        truncReport.categories.find((c) => c.id === "antigravity_scratch")?.skippedCount,
      ).toBe(1);
      expect(truncReport.categories.find((c) => c.id === "updater_and_temp")?.itemCount).toBe(0);
      expect(truncReport.categories.find((c) => c.id === "updater_and_temp")?.skippedCount).toBe(1);
    });

    it("11f. [M2 + M3] inspects open /proc/<pid>/fd paths, fails closed on corrupt/FIFO active.json and unreadable /proc/net/unix, and skips non-version tool helper dirs", async () => {
      const fx = await createUnitFixture();
      const coderHome = fx.gatewayEnv.CODER_HOME;
      const t3Home = fx.gatewayEnv.T3CODE_HOME;

      // M2: Real Linux /proc/<pid>/fd open-file detection
      if (process.platform === "linux") {
        const openLogPath = path.join(t3Home, "userdata/logs/provider/events.open-fd-test.log");
        await writeSizedFile(openLogPath, 512, FIXED_NOW - 20 * DAY_MS);
        const fh = await fs.open(openLogPath, "r");
        try {
          const evidence = await collectActiveProcessEvidence();
          const realLogPath = await fs.realpath(openLogPath);
          expect(evidence.activePaths.has(realLogPath)).toBe(true);
        } finally {
          await fh.close();
        }
      }

      // M3a: Corrupt active.json fails closed (skips entire arch dir!)
      const corruptArch = path.join(t3Home, "tools/antigravity-acp/linux-x64");
      const corruptRel1 = path.join(corruptArch, "versions/rel-1");
      const corruptRel2 = path.join(corruptArch, "versions/rel-2");
      await writeSizedFile(path.join(corruptRel1, "bin"), 1024);
      await setTreeMtime(corruptRel1, FIXED_NOW - 10 * DAY_MS);
      await writeSizedFile(path.join(corruptRel2, "bin"), 1024);
      await setTreeMtime(corruptRel2, FIXED_NOW - 1 * HOUR_MS);
      await fs.writeFile(path.join(corruptArch, "active.json"), "{ not-valid-json", "utf8");

      // M3b: FIFO active.json does NOT hang and fails closed (Linux/POSIX mkfifo)
      const fifoArch = path.join(t3Home, "tools/antigravity-acp/linux-arm64");
      const fifoRel1 = path.join(fifoArch, "versions/rel-a");
      const fifoRel2 = path.join(fifoArch, "versions/rel-b");
      await writeSizedFile(path.join(fifoRel1, "bin"), 1024);
      await setTreeMtime(fifoRel1, FIXED_NOW - 10 * DAY_MS);
      await writeSizedFile(path.join(fifoRel2, "bin"), 1024);
      await setTreeMtime(fifoRel2, FIXED_NOW - 1 * HOUR_MS);
      if (process.platform === "linux") {
        execFileSync("mkfifo", [path.join(fifoArch, "active.json")]);
      } else {
        await fs.writeFile(path.join(fifoArch, "active.json"), JSON.stringify({ releaseId: "" }));
      }

      // M3c: Non-version helper dirs under tools/cloudflared and tools/codex are skipped & protected
      const cfHelper = path.join(t3Home, "tools/cloudflared/helper");
      const cfOld = path.join(t3Home, "tools/cloudflared/2026.1.1");
      const cfNew = path.join(t3Home, "tools/cloudflared/2026.5.0");
      await writeSizedFile(path.join(cfHelper, "script.sh"), 256);
      await writeSizedFile(path.join(cfOld, "cloudflared"), 2048);
      await writeSizedFile(path.join(cfNew, "cloudflared"), 2048);

      const codexShared = path.join(t3Home, "tools/codex/shared");
      const codexOld = path.join(t3Home, "tools/codex/0.110.0");
      const codexNew = path.join(t3Home, "tools/codex/0.120.0");
      await writeSizedFile(path.join(codexShared, "config.toml"), 256);
      await writeSizedFile(path.join(codexOld, "codex"), 2048);
      await writeSizedFile(path.join(codexNew, "codex"), 2048);

      // M3d: Unreadable /proc/net/unix (null) fails closed and skips ALL keyring-* cleanup
      const staleKeyring = path.join(coderHome, ".cache/keyring-stale-unreadable");
      await writeSizedFile(path.join(staleKeyring, "control"), 128);
      await setTreeMtime(staleKeyring, FIXED_NOW - 2 * HOUR_MS);
      fx.state.activeUnixSockets = null;

      const report = await fx.service.scan();

      const updaterCat = report.categories.find((c) => c.id === "updater_and_temp")!;
      expect(updaterCat.itemCount).toBe(0);
      expect(updaterCat.skippedCount).toBe(1);
      expect(updaterCat.protectedNote).toContain("/proc/net/unix unreadable");

      const toolsCat = report.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat.itemCount).toBe(2); // ONLY cfOld and codexOld
      expect(toolsCat.samples.map((s) => s.path).sort()).toEqual([cfOld, codexOld].sort());
      expect(toolsCat.protectedNote).toContain("invalid active.json");

      const cleanRes = await fx.service.runCleanup({
        categories: ["updater_and_temp", "old_managed_tools"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(cleanRes.totalDeletedCount).toBe(2);
      expect(cleanRes.totalFailedCount).toBe(0);

      // Old versioned tools removed
      expect(await pathExists(cfOld)).toBe(false);
      expect(await pathExists(codexOld)).toBe(false);

      // Protected items strictly intact
      expect(await pathExists(cfHelper)).toBe(true);
      expect(await pathExists(cfNew)).toBe(true);
      expect(await pathExists(codexShared)).toBe(true);
      expect(await pathExists(codexNew)).toBe(true);
      expect(await pathExists(corruptRel1)).toBe(true);
      expect(await pathExists(corruptRel2)).toBe(true);
      expect(await pathExists(fifoRel1)).toBe(true);
      expect(await pathExists(fifoRel2)).toBe(true);
      expect(await pathExists(staleKeyring)).toBe(true);
    });

    it("11g. [M-2] tools/codex/active.json pins older version, prefers .install-complete.json, and fails closed on corrupt/symlink/FIFO active.json", async () => {
      // Case 1: valid active.json pins older version 0.118.0 alongside newest 0.120.2
      const fx1 = await createUnitFixture();
      const codexDir1 = path.join(fx1.gatewayEnv.T3CODE_HOME, "tools/codex");
      const v116 = path.join(codexDir1, "0.116.0");
      const v118 = path.join(codexDir1, "0.118.0");
      const v120 = path.join(codexDir1, "0.120.2");
      for (const [ver, dir] of [
        ["0.116.0", v116],
        ["0.118.0", v118],
        ["0.120.2", v120],
      ] as const) {
        await writeSizedFile(path.join(dir, "codex"), 4096);
        await fs.writeFile(
          path.join(dir, ".install-complete.json"),
          JSON.stringify({ version: ver }),
          "utf8",
        );
      }
      await fs.writeFile(
        path.join(codexDir1, "active.json"),
        JSON.stringify({ version: "0.118.0" }),
        "utf8",
      );

      const scan1 = await fx1.service.scan();
      const toolsCat1 = scan1.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat1.itemCount).toBe(1);
      expect(toolsCat1.samples.map((s) => s.path)).toEqual([v116]);
      expect(toolsCat1.skippedCount).toBe(1); // pinned 0.118.0

      const clean1 = await fx1.service.runCleanup({
        categories: ["old_managed_tools"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(clean1.totalDeletedCount).toBe(1);
      expect(await pathExists(v116)).toBe(false);
      expect(await pathExists(v118)).toBe(true);
      expect(await pathExists(v120)).toBe(true);

      // Case 2: prefers .install-complete.json when higher version is incomplete
      const fx2 = await createUnitFixture();
      const codexDir2 = path.join(fx2.gatewayEnv.T3CODE_HOME, "tools/codex");
      const c117 = path.join(codexDir2, "0.117.0");
      const c119 = path.join(codexDir2, "0.119.0");
      const c121Incomplete = path.join(codexDir2, "0.121.0");
      await writeSizedFile(path.join(c117, "codex"), 2048);
      await fs.writeFile(
        path.join(c117, ".install-complete.json"),
        JSON.stringify({ version: "0.117.0" }),
        "utf8",
      );
      await writeSizedFile(path.join(c119, "codex"), 2048);
      await fs.writeFile(
        path.join(c119, ".install-complete.json"),
        JSON.stringify({ version: "0.119.0" }),
        "utf8",
      );
      await writeSizedFile(path.join(c121Incomplete, "codex"), 2048);

      const scan2 = await fx2.service.scan();
      const toolsCat2 = scan2.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat2.samples.map((s) => s.path)).not.toContain(c119);
      expect(toolsCat2.protectedNote).toContain("codex 0.119.0");

      // Case 3: corrupt active.json fails closed (skips ALL tools/codex cleanup)
      const fx3 = await createUnitFixture();
      const codexDir3 = path.join(fx3.gatewayEnv.T3CODE_HOME, "tools/codex");
      const badOld = path.join(codexDir3, "0.110.0");
      const badNew = path.join(codexDir3, "0.120.0");
      await writeSizedFile(path.join(badOld, "codex"), 2048);
      await writeSizedFile(path.join(badNew, "codex"), 2048);
      await fs.writeFile(path.join(codexDir3, "active.json"), "{ invalid-json", "utf8");

      const scan3 = await fx3.service.scan();
      const toolsCat3 = scan3.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat3.itemCount).toBe(0);
      expect(toolsCat3.skippedCount).toBe(2);
      expect(toolsCat3.protectedNote).toContain("codex (skipped: invalid active.json)");

      const clean3 = await fx3.service.runCleanup({
        categories: ["old_managed_tools"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(clean3.totalDeletedCount).toBe(0);
      expect(await pathExists(badOld)).toBe(true);
      expect(await pathExists(badNew)).toBe(true);

      // Case 4: symlinked active.json fails closed
      const extActiveTarget = path.join(fx3.tmp, "ext-active.json");
      await fs.writeFile(extActiveTarget, JSON.stringify({ version: "0.120.0" }), "utf8");
      await fs.rm(path.join(codexDir3, "active.json"));
      await fs.symlink(extActiveTarget, path.join(codexDir3, "active.json"));

      const scan4 = await fx3.service.scan();
      const toolsCat4 = scan4.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat4.itemCount).toBe(0);
      expect(toolsCat4.skippedCount).toBe(2);
      expect(toolsCat4.protectedNote).toContain("codex (skipped: invalid active.json)");

      // Case 5: FIFO active.json does not hang and fails closed (Linux)
      if (process.platform === "linux") {
        await fs.unlink(path.join(codexDir3, "active.json"));
        execFileSync("mkfifo", [path.join(codexDir3, "active.json")]);
        const scan5 = await fx3.service.scan();
        const toolsCat5 = scan5.categories.find((c) => c.id === "old_managed_tools")!;
        expect(toolsCat5.itemCount).toBe(0);
        expect(toolsCat5.protectedNote).toContain("codex (skipped: invalid active.json)");
      }
    });

    it("11h. [M-1] ProviderToolchainService returns 409 STORAGE_CLEANUP_IN_PROGRESS while diskCleanupService.isBusy()", async () => {
      let releaseCleanup!: () => void;
      let reachedRemove!: () => void;
      const reachedRemovePromise = new Promise<void>((resolve) => {
        reachedRemove = resolve;
      });

      const fx = await createGatewayFixture({
        createDiskCleanupService: (deps) => {
          const svc = new DiskCleanupService(deps);
          const origRemove = svc.safeRemoveTarget.bind(svc);
          vi.spyOn(svc, "safeRemoveTarget").mockImplementation(async (input) => {
            reachedRemove();
            await new Promise<void>((resolve) => {
              releaseCleanup = resolve;
            });
            return origRemove(input);
          });
          return svc;
        },
      });

      const npmCacheFile = path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/m1-hold.bin");
      await writeSizedFile(npmCacheFile, 2048);

      const cleanupPromise = fx.diskCleanupService!.runCleanup({
        categories: ["pkg_caches"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });

      await reachedRemovePromise;
      expect(fx.diskCleanupService!.isBusy()).toBe(true);

      try {
        // HTTP POST /providers/packages MUST reject with 409 STORAGE_CLEANUP_IN_PROGRESS
        const pkgRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/providers/packages`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            kind: "agent",
            id: "codex",
            action: "install",
            async: true,
          }),
        });
        expect(pkgRes.status).toBe(409);
        const pkgBody = (await pkgRes.json()) as { code?: string; error?: string };
        expect(pkgBody.code).toBe("STORAGE_CLEANUP_IN_PROGRESS");

        // Direct startPackageMutation MUST also throw 409 STORAGE_CLEANUP_IN_PROGRESS
        let thrown: unknown = null;
        try {
          fx.providerService.startPackageMutation({
            kind: "agent",
            id: "codex",
            action: "install",
          });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeTruthy();
        expect((thrown as { statusCode?: number }).statusCode).toBe(409);
        expect((thrown as { code?: string }).code).toBe("STORAGE_CLEANUP_IN_PROGRESS");
      } finally {
        releaseCleanup();
        await cleanupPromise;
      }

      expect(fx.diskCleanupService!.isBusy()).toBe(false);
    });

    it("11i. [M-3] GET /snapshots/:id/export uses safe fd open with Content-Length and protects active exports from old_snapshots cleanup", async () => {
      const fx = await createGatewayFixture();
      await writeSizedFile(
        path.join(fx.gatewayEnv.T3CODE_HOME, "userdata/settings.json"),
        512,
      );
      const snap = await fx.snapshotService.createSnapshot({
        scope: "config",
        note: "export-guard-test",
      });

      // 1. Real HTTP GET /snapshots/:id/export returns Content-Type, Content-Disposition, Content-Length and exact bytes
      const exportRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots/${encodeURIComponent(snap.id)}/export`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(exportRes.status).toBe(200);
      expect(exportRes.headers.get("content-type")).toBe("application/gzip");
      expect(exportRes.headers.get("content-disposition")).toContain(`${snap.id}.tar.gz`);
      expect(exportRes.headers.get("content-length")).toBe(String(snap.sizeBytes));
      const downloadedBuf = Buffer.from(await exportRes.arrayBuffer());
      expect(downloadedBuf.length).toBe(snap.sizeBytes);

      // Missing and invalid snapshot IDs return 404
      const missingRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots/snap-999999-abcdef12/export`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(missingRes.status).toBe(404);

      const badIdRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots/not-a-valid-snap-id/export`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(badIdRes.status).toBe(404);

      // 2. While an export stream is open, snapshotService.isBusy() is true and old_snapshots cleanup is blocked
      const opened = await fx.snapshotService.openExportStream(snap.id);
      expect(opened).not.toBeNull();
      expect(opened!.filename).toBe(`${snap.id}.tar.gz`);
      expect(opened!.sizeBytes).toBe(snap.sizeBytes);
      expect(fx.snapshotService.isBusy()).toBe(true);

      try {
        const busyScanRes = await fetch(
          `${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan?snapshotKeepCount=0`,
          { headers: { Cookie: fx.cookie } },
        );
        expect(busyScanRes.status).toBe(200);
        const busyReport = DiskCleanupReportResponseSchema.parse(await busyScanRes.json());
        expect(busyReport.categories.find((c) => c.id === "old_snapshots")?.blockedReason).toBe(
          "busy",
        );

        const busyCleanRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            categories: ["old_snapshots"],
            snapshotKeepCount: 0,
            async: false,
          }),
        });
        expect(busyCleanRes.status).toBe(200);
        const busyCleanBody = (await busyCleanRes.json()) as {
          result: { totalDeletedCount: number };
        };
        expect(busyCleanBody.result.totalDeletedCount).toBe(0);
        expect(await fx.snapshotService.listSnapshots()).toHaveLength(1);
      } finally {
        const closedPromise = new Promise<void>((resolve) => {
          opened!.stream.once("close", () => resolve());
        });
        opened!.stream.destroy();
        await closedPromise;
      }

      // After stream closes, activeExports drops to 0 and snapshotService is no longer busy
      expect(fx.snapshotService.isBusy()).toBe(false);
      const idleScanRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/scan?snapshotKeepCount=0`,
        { headers: { Cookie: fx.cookie } },
      );
      const idleReport = DiskCleanupReportResponseSchema.parse(await idleScanRes.json());
      expect(idleReport.categories.find((c) => c.id === "old_snapshots")?.blockedReason).toBeNull();
    });

    it("11j. [M4] auto-cleanup configStore.onChange reacts to enable/disable and aborts in-flight auto-cleanup when disabled", async () => {
      // Part 1: starts disabled -> configStore.update enables it -> triggers promptly
      const fx1 = await createUnitFixture({
        envOverrides: {
          DISK_AUTO_CLEANUP_ENABLED: "false",
        },
      });
      const npmCache1 = path.join(fx1.gatewayEnv.CODER_HOME, ".npm/_cacache/on-change.bin");
      await writeSizedFile(npmCache1, 2048);

      const logs1: string[] = [];
      fx1.service.startAutoCleanupLoop({
        shouldRun: () => true,
        log: (line) => logs1.push(line),
        initialDelayMs: 20,
        checkIntervalMs: 60_000,
      });

      await new Promise((r) => setTimeout(r, 60));
      expect(await pathExists(npmCache1)).toBe(true);
      expect(logs1).toHaveLength(0);

      await fx1.configStore.update({ diskCleanup: { enabled: true } });
      await waitForCondition(() => logs1.some((l) => l.includes("Auto-cleanup freed")));
      expect(await pathExists(path.join(fx1.gatewayEnv.CODER_HOME, ".npm/_cacache"))).toBe(false);
      fx1.service.stopAutoCleanupLoop();

      // Part 2: disabling auto-cleanup while a pass is in flight aborts the run signal and skips remaining targets
      const fx2 = await createUnitFixture({
        envOverrides: {
          DISK_AUTO_CLEANUP_ENABLED: "true",
        },
      });
      const cacheA = path.join(fx2.gatewayEnv.CODER_HOME, ".npm/_cacache/a.bin");
      const cacheB = path.join(fx2.gatewayEnv.CODER_HOME, ".cache/pip/b.bin");
      await writeSizedFile(cacheA, 4096);
      await writeSizedFile(cacheB, 2048);

      let reachedFirst!: () => void;
      const reachedFirstPromise = new Promise<void>((resolve) => {
        reachedFirst = resolve;
      });
      let releaseFirst!: () => void;
      let observedSignal: AbortSignal | undefined;
      const origRemove = fx2.service.safeRemoveTarget.bind(fx2.service);
      vi.spyOn(fx2.service, "safeRemoveTarget").mockImplementation(async (input) => {
        if (!observedSignal) {
          observedSignal = input.signal;
          reachedFirst();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return origRemove(input);
      });

      const logs2: string[] = [];
      fx2.service.startAutoCleanupLoop({
        shouldRun: () => true,
        log: (line) => logs2.push(line),
        initialDelayMs: 15,
        checkIntervalMs: 60_000,
      });

      await reachedFirstPromise;
      expect(observedSignal?.aborted).toBe(false);

      // Disable auto-cleanup via configStore while pass is in flight
      await fx2.configStore.update({ diskCleanup: { enabled: false } });
      expect(observedSignal?.aborted).toBe(true);

      releaseFirst();
      await waitForCondition(() => !fx2.service.isBusy());

      // Aborted pass must NOT remove the second cache target and must NOT log normal completion
      expect(await pathExists(cacheB)).toBe(true);
      expect(logs2.some((l) => l.includes("Auto-cleanup freed"))).toBe(false);
      fx2.service.stopAutoCleanupLoop();
    });

    it("11k. [old_managed_tools] prunes old chrome-headless-shell/<platform>/<ver> while protecting newest, active /proc, and direct unpacked binaries", async () => {
      const fx = await createUnitFixture();
      const chromeRoot = path.join(fx.gatewayEnv.T3CODE_HOME, "tools/chrome-headless-shell");

      // Versioned layout: linux64/<ver>
      const verOld = path.join(chromeRoot, "linux64/130.0.6723.58");
      const verActive = path.join(chromeRoot, "linux64/131.0.6778.85");
      const verNewest = path.join(chromeRoot, "linux64/132.0.6834.83");
      await writeSizedFile(path.join(verOld, "chrome-headless-shell"), 3000);
      await writeSizedFile(path.join(verActive, "chrome-headless-shell"), 3100);
      await writeSizedFile(path.join(verNewest, "chrome-headless-shell"), 3200);

      // Direct unpacked layout: linux-x64/chrome-headless-shell (must NOT prune nested version-like dirs)
      const directPlatform = path.join(chromeRoot, "linux-x64");
      const directBin = path.join(directPlatform, "chrome-headless-shell");
      const directSub1 = path.join(directPlatform, "130.0.0.1/data.pak");
      const directSub2 = path.join(directPlatform, "131.0.0.1/data.pak");
      await writeSizedFile(directBin, 4096);
      await writeSizedFile(directSub1, 1024);
      await writeSizedFile(directSub2, 1024);

      fx.state.activeProcessEvidence = {
        activePaths: new Set<string>([path.join(verActive, "chrome-headless-shell")]),
        activeCmdlineStrings: [],
      };

      const report = await fx.service.scan();
      const toolsCat = report.categories.find((c) => c.id === "old_managed_tools")!;
      expect(toolsCat.itemCount).toBe(1);
      expect(toolsCat.samples.map((s) => s.path)).toEqual([verOld]);
      expect(toolsCat.skippedCount).toBe(1); // verActive
      expect(toolsCat.protectedNote).toContain("chrome-headless-shell");

      const cleanRes = await fx.service.runCleanup({
        categories: ["old_managed_tools"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      expect(cleanRes.totalDeletedCount).toBe(1);
      expect(cleanRes.totalFailedCount).toBe(0);
      expect(await pathExists(verOld)).toBe(false);
      expect(await pathExists(verActive)).toBe(true);
      expect(await pathExists(verNewest)).toBe(true);
      expect(await pathExists(directBin)).toBe(true);
      expect(await pathExists(directSub1)).toBe(true);
      expect(await pathExists(directSub2)).toBe(true);
    });

    it("11l. [API + L-1 + L-5] enforces 400 VALIDATION_ERROR on empty categories, 409 STORAGE_CLEANUP_IN_PROGRESS without tracked task, antigravity /proc path guards, and protectedSubtreeRoots", async () => {
      let releaseCleanup!: () => void;
      let reachedRemove!: () => void;
      const reachedRemovePromise = new Promise<void>((resolve) => {
        reachedRemove = resolve;
      });

      const fx = await createGatewayFixture({
        createDiskCleanupService: (deps) => {
          const svc = new DiskCleanupService(deps);
          const origRemove = svc.safeRemoveTarget.bind(svc);
          vi.spyOn(svc, "safeRemoveTarget").mockImplementation(async (input) => {
            if (input.targetPath.includes(".npm/_cacache")) {
              reachedRemove();
              await new Promise<void>((resolve) => {
                releaseCleanup = resolve;
              });
            }
            return origRemove(input);
          });
          return svc;
        },
      });

      // 1. Empty categories -> HTTP 400 VALIDATION_ERROR
      const emptyRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ categories: [] }),
      });
      expect(emptyRes.status).toBe(400);
      const emptyBody = (await emptyRes.json()) as { code?: string };
      expect(emptyBody.code).toBe("VALIDATION_ERROR");

      // 2. Direct runCleanup() without a tracked OperationTaskManager storage task -> HTTP 409 STORAGE_CLEANUP_IN_PROGRESS
      await writeSizedFile(path.join(fx.gatewayEnv.CODER_HOME, ".npm/_cacache/untracked.bin"), 1024);
      const untrackedRun = fx.diskCleanupService!.runCleanup({
        categories: ["pkg_caches"],
        snapshotKeepCount: 2,
        scratchMinAgeDays: 1,
        logMinAgeDays: 7,
      });
      await reachedRemovePromise;
      expect(fx.taskManager.getActiveTask("storage")).toBeNull();
      expect(fx.diskCleanupService!.isBusy()).toBe(true);

      try {
        const asyncConflict = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: true }),
        });
        expect(asyncConflict.status).toBe(409);
        expect(((await asyncConflict.json()) as { code?: string }).code).toBe(
          "STORAGE_CLEANUP_IN_PROGRESS",
        );

        const syncConflict = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/storage/cleanup`, {
          method: "POST",
          headers: {
            Cookie: fx.cookie,
            Origin: fx.origin,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ categories: ["pkg_caches"], async: false }),
        });
        expect(syncConflict.status).toBe(409);
        expect(((await syncConflict.json()) as { code?: string }).code).toBe(
          "STORAGE_CLEANUP_IN_PROGRESS",
        );
      } finally {
        releaseCleanup();
        await untrackedRun;
      }

      // 3. [L-5] protectedSubtreeRoots rejects descendants inside corepack, codex plugins, and runtime/current
      const unitFx = await createUnitFixture();
      const corepackChild = path.join(
        unitFx.gatewayEnv.CODER_HOME,
        ".cache/node/corepack/pnpm/9.15.9/pnpm.cjs",
      );
      const pluginsChild = path.join(
        unitFx.gatewayEnv.CODER_HOME,
        ".codex/.tmp/plugins/official/index.js",
      );
      const runtimeVerBin = path.join(
        unitFx.gatewayEnv.T3CODE_HOME,
        "runtime/versions/0.2.12/bin/t3",
      );
      await writeSizedFile(corepackChild, 64);
      await writeSizedFile(pluginsChild, 64);
      await writeSizedFile(runtimeVerBin, 64);
      await fs.symlink(
        path.join(unitFx.gatewayEnv.T3CODE_HOME, "runtime/versions/0.2.12"),
        path.join(unitFx.gatewayEnv.T3CODE_HOME, "runtime/current"),
        "dir",
      );

      await expect(
        unitFx.service.safeRemoveTarget({
          targetPath: corepackChild,
          allowedRoot: unitFx.gatewayEnv.CODER_HOME,
        }),
      ).rejects.toThrow(/Refusing to remove protected path/);
      await expect(
        unitFx.service.safeRemoveTarget({
          targetPath: pluginsChild,
          allowedRoot: unitFx.gatewayEnv.CODER_HOME,
        }),
      ).rejects.toThrow(/Refusing to remove protected path/);
      await expect(
        unitFx.service.safeRemoveTarget({
          targetPath: runtimeVerBin,
          allowedRoot: unitFx.gatewayEnv.T3CODE_HOME,
        }),
      ).rejects.toThrow(/Refusing to remove protected path/);

      // 4. [L-1] antigravity_scratch protects scratch when activePaths references convDir/scratchDir or conversations/<convId>.pb
      const acpRoot = path.join(
        unitFx.gatewayEnv.T3CODE_HOME,
        "userdata/providers/antigravity/acct-l1/antigravity-acp",
      );
      const oldTime = FIXED_NOW - 10 * DAY_MS;
      const convOpenScratch = path.join(acpRoot, "brain/conv-open-fd");
      const convOpenPb = path.join(acpRoot, "brain/conv-open-pb");
      const openScratchFile = path.join(convOpenScratch, "scratch/active.tmp");
      const openPbFile = path.join(acpRoot, "conversations/conv-open-pb.pb");

      await writeSizedFile(openScratchFile, 1024);
      await setTreeMtime(convOpenScratch, oldTime);
      await writeSizedFile(path.join(convOpenPb, "scratch/old.tmp"), 1024);
      await setTreeMtime(convOpenPb, oldTime);
      await writeSizedFile(openPbFile, 256, oldTime);

      unitFx.state.activeProcessEvidence = {
        activePaths: new Set<string>([openScratchFile, openPbFile]),
        activeCmdlineStrings: [],
      };

      const l1Report = await unitFx.service.scan({ scratchMinAgeDays: 1 });
      const l1Scratch = l1Report.categories.find((c) => c.id === "antigravity_scratch")!;
      expect(l1Scratch.itemCount).toBe(0);
      expect(l1Scratch.skippedCount).toBe(2);
    });

    it("11m. [v0.1.18 / v0.1.19-nightly] probes stub copilot binary, enforces T3_PREINSTALL core vs all, accepts copilot package mutation, and rejects /wrapped routes in PUT /settings", async () => {
      const fx = await createGatewayFixture();

      // 1. Stub `copilot` binary in CODER_HOME/.local/bin -> getOverview() reports installed + version
      const localBinDir = path.join(fx.gatewayEnv.CODER_HOME, ".local/bin");
      await fs.mkdir(localBinDir, { recursive: true });
      const copilotBin = path.join(localBinDir, "copilot");
      await fs.writeFile(
        copilotBin,
        "#!/bin/sh\necho 'GitHub Copilot CLI 1.4.2'\n",
        { mode: 0o755 },
      );

      const overview = await fx.providerService.getOverview();
      const copilotAgent = overview.agents.find((a) => a.id === "copilot");
      expect(copilotAgent).toMatchObject({
        id: "copilot",
        binary: "copilot",
        npmPackage: "@github/copilot",
        installed: true,
        version: "1.4.2",
      });

      // 2. POST /providers/packages accepts id: "copilot" and installs @github/copilot@latest via npm
      const npmStub = path.join(localBinDir, "npm");
      await fs.writeFile(
        npmStub,
        "#!/bin/sh\necho \"stub-npm $*\"\nexit 0\n",
        { mode: 0o755 },
      );

      const pkgRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/providers/packages`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          kind: "agent",
          id: "copilot",
          action: "install",
          async: true,
        }),
      });
      expect(pkgRes.status).toBe(202);
      const pkgBody = (await pkgRes.json()) as {
        ok: boolean;
        task: { id: string; target?: { id?: string } };
      };
      expect(pkgBody.ok).toBe(true);
      expect(pkgBody.task.target?.id).toBe("copilot");

      await waitForCondition(() => {
        const t = fx.taskManager.getTask(pkgBody.task.id);
        return Boolean(t && t.status !== "running");
      });
      const completedPkgTask = fx.taskManager.getTask(pkgBody.task.id)!;
      expect(completedPkgTask.status).toBe("succeeded");
      const pkgLogs = (fx.taskManager.getTaskLogs(pkgBody.task.id) ?? []).map((l) => l.line);
      expect(pkgLogs.some((l) => l.includes("@github/copilot@latest"))).toBe(true);

      // 3. T3_PREINSTALL=core excludes copilot while T3_PREINSTALL=all includes copilot
      for (const mode of ["core", "all"] as const) {
        const preTmp = await fs.mkdtemp(path.join(os.tmpdir(), `t3gw-preinstall-${mode}-`));
        tempDirs.push(preTmp);
        const preEnv = GatewayEnvSchema.parse({
          T3GW_VARIANT: "headless",
          CODER_USER: "",
          T3_PREINSTALL: mode,
          T3GW_DATA_DIR: path.join(preTmp, "gw"),
          T3CODE_HOME: path.join(preTmp, "t3"),
          T3GW_PROVIDERS_DIR: path.join(preTmp, "providers"),
          T3GW_SNAPSHOTS_DIR: path.join(preTmp, "snapshots"),
          T3_WORKSPACE: path.join(preTmp, "workspace"),
          CODER_HOME: path.join(preTmp, "coder"),
        });
        await Promise.all([
          fs.mkdir(preEnv.T3GW_DATA_DIR, { recursive: true }),
          fs.mkdir(preEnv.T3GW_PROVIDERS_DIR, { recursive: true }),
          fs.mkdir(preEnv.CODER_HOME, { recursive: true }),
        ]);
        const preCfg = new ConfigStore(preEnv);
        await preCfg.init();
        const preSup = new T3ProcessSupervisor(preEnv, preCfg);
        const preSvc = new ProviderToolchainService(preEnv, preCfg, preSup);

        vi.spyOn(
          preSvc as unknown as { probeAgentVersion: () => Promise<string | null> },
          "probeAgentVersion",
        ).mockResolvedValue(null);

        const attemptedIds: string[] = [];
        vi.spyOn(preSvc, "startPackageMutation").mockImplementation((input) => {
          attemptedIds.push(input.id);
          return {
            task: {
              id: `stub-${input.id}`,
              domain: "packages",
              action: `install:agent:${input.id}`,
              title: `Preinstall ${input.id}`,
              status: "succeeded",
              phase: "completed",
              percent: 100,
              cancellable: false,
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              finishedAt: new Date().toISOString(),
              exitCode: 0,
              error: null,
              logCount: 0,
            },
            promise: Promise.resolve(overview),
          };
        });

        preSvc.startBackgroundPreinstallIfNeeded();
        const stampPath = path.join(preEnv.T3GW_PROVIDERS_DIR, ".preinstall-done");
        await waitForCondition(() => pathExists(stampPath));

        if (mode === "core") {
          expect(attemptedIds).not.toContain("copilot");
          expect(attemptedIds).toEqual(expect.arrayContaining(["claude", "codex", "opencode"]));
        } else {
          expect(attemptedIds).toContain("copilot");
        }
      }

      // 4. PUT /_t3gw/api/v1/settings returns 400 for reserved /wrapped and /wrapped/2026 paths
      const wrappedAdminRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ adminPath: "/wrapped" }),
      });
      expect(wrappedAdminRes.status).toBe(400);
      expect(((await wrappedAdminRes.json()) as { code?: string }).code).toBe("VALIDATION_ERROR");

      const wrappedVncRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ vncPath: "/wrapped/2026" }),
      });
      expect(wrappedVncRes.status).toBe(400);
      expect(((await wrappedVncRes.json()) as { code?: string }).code).toBe("VALIDATION_ERROR");
    });
  });
});
