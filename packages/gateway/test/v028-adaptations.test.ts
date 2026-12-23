import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import {
  GATEWAY_API_PREFIX,
  GatewayEnvSchema,
  InstallVersionRequestSchema,
  SUITE_VERSION,
  SYNCABLE_WEB_EXTRA_KEYS,
  resolvePreSwitchSnapshotScope,
} from "@t3-docker/shared";
import { buildGatewayApp } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import { GatewayAuthService } from "../src/security/auth-service.js";
import {
  CONFIG_SNAPSHOT_MAX_FILE_BYTES,
  SnapshotService,
  shouldExcludeUserdataEntry,
} from "../src/snapshots/snapshot-service.js";
import {
  backupDatabaseForTrial,
  checkDatabaseBackupSpace,
  databaseBackupDir,
  databaseBackupRootDir,
  decodeServiceLauncherChildMessage,
  isSafeUpdateId,
  parseServiceState,
  readPersistedServiceState,
  restoreDatabaseFromTrialBackup,
  retainDatabaseTrialBackup,
  serviceStateMirrorPath,
  tryLockDatabaseExclusive,
  validateSafeCoderDatabasePath,
} from "../src/supervisor/service-protocol.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { OperationTaskManager } from "../src/tasks/operation-task-manager.js";
import { fileExists } from "../src/utils/atomic-fs.js";
import { VersionHubService } from "../src/versions/version-hub.js";

async function getEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

async function writeMockT3Slot(params: {
  readonly t3Home: string;
  readonly version: string;
  readonly mode?: "normal" | "slow-migrating-trial" | "mutate-db-and-crash";
}): Promise<string> {
  const slotDir = path.join(params.t3Home, "runtime", "versions", params.version);
  await fs.mkdir(slotDir, { recursive: true });
  const mode = params.mode ?? "normal";

  const script = `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");

const VERSION = ${JSON.stringify(params.version)};
const MODE = ${JSON.stringify(mode)};
const args = process.argv.slice(2);

if (args.includes("--version")) {
  process.stdout.write("t3 v" + VERSION + "\\n");
  process.exit(0);
}

const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3773;
const rawCtx = process.env.T3_SERVICE_LAUNCHER_CONTEXT;
const ctx = rawCtx ? JSON.parse(rawCtx) : null;

if (ctx && ctx.childVersion !== VERSION) {
  process.stderr.write("ServiceLauncherClientError: version-mismatch\\n");
  process.exit(1);
}

if (ctx && ctx.update && ctx.update.status === "pending" && MODE === "mutate-db-and-crash") {
  fs.writeFileSync(ctx.update.dbPath, "CORRUPTED_BY_FAILED_TRIAL_" + VERSION);
  process.exit(1);
}

let isCommitted = !(ctx && ctx.update && ctx.update.status === "pending");

const server = http.createServer((req, res) => {
  if (req.url === "/.well-known/t3/environment") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      environmentId: "env-v028-test",
      version: VERSION,
      committed: isCommitted,
      auth: { sessionCookieName: "t3_session_test" },
    }));
    return;
  }
  if (req.url === "/__test/request-update" && req.method === "POST") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const payload = JSON.parse(body || "{}");
      const onReply = (msg) => {
        if (msg && (msg.type === "update-accepted" || msg.type === "update-rejected")) {
          process.off("message", onReply);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(msg));
        }
      };
      process.on("message", onReply);
      process.send({
        type: "request-update",
        targetVersion: payload.targetVersion,
        dbPath: payload.dbPath,
      });
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: true, version: VERSION }));
});

process.on("message", (msg) => {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "committed") {
    isCommitted = true;
  } else if (msg.type === "stop") {
    server.close(() => process.exit(0));
  }
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
});

server.listen(port, "127.0.0.1", () => {
  if (ctx && ctx.update && ctx.update.status === "pending" && typeof process.send === "function") {
    const updateId = ctx.update.id;
    if (MODE === "slow-migrating-trial") {
      // Prepared timeout in test is 220ms; send 4 migrating heartbeats every 110ms (total ~480ms > 2x deadline!)
      let count = 0;
      const hb = setInterval(() => {
        count += 1;
        if (count <= 4) {
          process.send({ type: "migrating", updateId });
        } else {
          clearInterval(hb);
          process.send({ type: "prepared", updateId });
        }
      }, 110);
    } else {
      setTimeout(() => {
        process.send({ type: "prepared", updateId });
      }, 25);
    }
  }
});
`;

  const binPath = path.join(slotDir, "t3");
  await fs.writeFile(binPath, script, { mode: 0o755 });
  await fs.chmod(binPath, 0o755);
  await fs.writeFile(path.join(slotDir, ".install-complete"), `${params.version}\n`, {
    mode: 0o644,
  });
  return slotDir;
}

describe("v0.2.8 Adaptations: migrating Heartbeat, Concurrent node:sqlite Rollback, .retained Backups & Version Hub SSE Streaming", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) {
        await fn().catch(() => undefined);
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it("1. decodes migrating child IPC heartbeats, renews preparedTimeout past 2x deadline, and streams linked-update logs", async () => {
    expect(SUITE_VERSION).toBe("0.2.10");
    expect(decodeServiceLauncherChildMessage({ type: "migrating", updateId: "u-123" })).toEqual({
      type: "migrating",
      updateId: "u-123",
    });
    expect(decodeServiceLauncherChildMessage({ type: "migrating" })).toBeUndefined();

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v028-mig-"));
    tempDirs.push(tmp);
    const upstreamPort = await getEphemeralPort();

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3_UPSTREAM_PORT: upstreamPort,
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    await fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "userdata"), { recursive: true });

    const v17Slot = await writeMockT3Slot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: "0.1.17",
    });
    await writeMockT3Slot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: "0.1.18-nightly.20261219.6465",
      mode: "slow-migrating-trial",
    });
    await fs.symlink(v17Slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

    const dbPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite");
    await fs.writeFile(dbPath, "SQLITE_DUMMY_FOR_MIGRATING_HEARTBEAT");

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
      handoffDelayMs: 30,
      preparedTimeoutMs: 220, // Trial takes ~480ms (> 2x deadline!) and only survives via 110ms `migrating` heartbeats
      backupSpaceCheck: async () => undefined,
    });
    closers.push(() => supervisor.stop());

    const taskManager = new OperationTaskManager();
    const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
    const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);
    versionHub.setTaskManager(taskManager);
    await versionHub.initRuntimeSlots();

    await supervisor.start();
    expect(await supervisor.waitForHealthy(8_000)).toBe(true);

    let sawMigratingPhase = false;
    const phaseSampler = setInterval(() => {
      void versionHub.getOverview(false, { cachedRemoteOnly: true }).then((ov) => {
        if (ov.switchProgress?.phase === "migrating") {
          sawMigratingPhase = true;
        }
      });
    }, 35);
    closers.push(async () => clearInterval(phaseSampler));

    const accept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
      method: "POST",
      body: JSON.stringify({
        targetVersion: "0.1.18-nightly.20261219.6465",
        dbPath,
      }),
    }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
    expect(accept.type).toBe("update-accepted");

    await waitUntil(async () => {
      const st = await readPersistedServiceState(
        gatewayEnv.T3CODE_HOME,
        gatewayEnv.T3GW_DATA_DIR,
      );
      return (
        st?.update?.id === accept.updateId &&
        st.update.status === "committed" &&
        supervisor.getState() === "healthy"
      );
    }, 10_000);

    clearInterval(phaseSampler);
    expect(sawMigratingPhase).toBe(true);
    expect(supervisor.getActiveVersion()).toBe("0.1.18-nightly.20261219.6465");

    const latestTask = taskManager.getLatestTask("versions");
    expect(latestTask).not.toBeNull();
    expect(latestTask?.action).toBe("versions:linked-update");
    expect(latestTask?.status).toBe("succeeded");
    const taskLogs = (taskManager.getTaskLogs(latestTask!.id, 0, 200) ?? [])
      .map((l) => l.line)
      .join("\n");
    expect(taskLogs).toContain("SQLite schema migrations");
  });

  it("2. excludes -shm on trial backup, blocks -journal symlinks, retains .retained backup on rollback, and sweeps it on next update", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v028-retain-"));
    tempDirs.push(tmp);

    const t3Home = path.join(tmp, "t3");
    const gwData = path.join(tmp, "gw");
    const userdata = path.join(t3Home, "userdata");
    await fs.mkdir(userdata, { recursive: true });

    // 0. Security guards: reject path traversal updateIds and strip untrusted mirror `update` records
    expect(isSafeUpdateId("upd-123_ok")).toBe(true);
    expect(isSafeUpdateId("../../auth.json")).toBe(false);
    expect(isSafeUpdateId("foo.staging.1")).toBe(false);
    expect(isSafeUpdateId("foo.retained")).toBe(false);
    expect(() => databaseBackupDir(gwData, "../../auth.json")).toThrow(/Unsafe update identifier/);
    expect(
      parseServiceState(
        JSON.stringify({
          protocol: 4,
          activeVersion: "0.1.18",
          update: {
            id: "../../auth.json",
            fromVersion: "0.1.17",
            targetVersion: "0.1.18",
            status: "committed",
          },
        }),
      ),
    ).toBeUndefined();

    await fs.mkdir(path.join(t3Home, "runtime"), { recursive: true });
    await fs.writeFile(
      serviceStateMirrorPath(t3Home),
      JSON.stringify({
        protocol: 4,
        activeVersion: "0.1.17",
        update: {
          id: "untrusted-mirror-id",
          fromVersion: "0.1.16",
          targetVersion: "0.1.17",
          status: "committed",
        },
      }),
    );
    const mirrorOnlyState = await readPersistedServiceState(t3Home, gwData);
    expect(mirrorOnlyState).toEqual({ protocol: 4, activeVersion: "0.1.17" });
    expect(mirrorOnlyState?.update).toBeUndefined();
    await fs.rm(serviceStateMirrorPath(t3Home), { force: true });

    const dbPath = path.join(userdata, "statev2.sqlite");
    await fs.writeFile(dbPath, "MAIN_DB");
    await fs.writeFile(`${dbPath}-wal`, "WAL_DB");
    await fs.writeFile(`${dbPath}-shm`, "SHM_STALE_INDEX");

    // 1. Symlink at -journal MUST be rejected by validateSafeCoderDatabasePath
    const evilTarget = path.join(tmp, "outside-secret.txt");
    await fs.writeFile(evilTarget, "SECRET");
    await fs.symlink(evilTarget, `${dbPath}-journal`);
    await expect(validateSafeCoderDatabasePath(t3Home, dbPath)).rejects.toThrow(/not a regular file/);
    await fs.rm(`${dbPath}-journal`, { force: true });

    // 2. backupDatabaseForTrial copies main and -wal, NEVER -shm
    await backupDatabaseForTrial(
      t3Home,
      {
        id: "upd-no-shm",
        fromVersion: "0.1.17",
        targetVersion: "0.1.18",
        dbPath,
        status: "pending",
      },
      gwData,
    );
    const bDir = databaseBackupDir(gwData, "upd-no-shm");
    expect(await fileExists(path.join(bDir, "database"))).toBe(true);
    expect(await fileExists(path.join(bDir, "database-wal"))).toBe(true);
    expect(await fileExists(path.join(bDir, "database-shm"))).toBe(false);

    // 3. retainDatabaseTrialBackup moves <id> -> <id>.retained and writes .retained-reason
    await retainDatabaseTrialBackup(t3Home, "upd-no-shm", "candidate-exited:1", gwData);
    expect(await fileExists(bDir)).toBe(false);
    expect(await fileExists(`${bDir}.retained`)).toBe(true);
    expect(await fs.readFile(path.join(`${bDir}.retained`, ".retained-reason"), "utf8")).toContain(
      "candidate-exited:1",
    );

    // 4. End-to-end supervisor rollback keeps `<updateId>.retained` until next update check sweeps it
    const upstreamPort = await getEphemeralPort();
    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3_UPSTREAM_PORT: upstreamPort,
      T3GW_DATA_DIR: gwData,
      T3CODE_HOME: t3Home,
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    const v17 = await writeMockT3Slot({ t3Home, version: "0.1.17" });
    await writeMockT3Slot({ t3Home, version: "0.1.18", mode: "mutate-db-and-crash" });
    await fs.symlink(v17, path.join(t3Home, "runtime", "current"), "dir");

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
      handoffDelayMs: 30,
      preparedTimeoutMs: 2_000,
    });
    closers.push(() => supervisor.stop());
    const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
    const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);
    await versionHub.initRuntimeSlots();

    await supervisor.start();
    expect(await supervisor.waitForHealthy(8_000)).toBe(true);

    // checkDatabaseBackupSpace inside handleUpdateRequest sweeps the previous `upd-no-shm.retained`!
    const acc = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
      method: "POST",
      body: JSON.stringify({ targetVersion: "0.1.18", dbPath }),
    }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
    expect(acc.type).toBe("update-accepted");
    expect(await fileExists(`${bDir}.retained`)).toBe(false);

    await waitUntil(async () => {
      const st = await readPersistedServiceState(t3Home, gwData);
      return (
        st?.update?.id === acc.updateId &&
        st.update.status === "rolled-back" &&
        supervisor.getState() === "healthy"
      );
    }, 8_000);

    // The rolled-back update's backup MUST be preserved as `<updateId>.retained`!
    const rolledBackRetained = `${databaseBackupDir(gwData, acc.updateId)}.retained`;
    expect(await fileExists(rolledBackRetained)).toBe(true);
    expect(await fs.readFile(dbPath, "utf8")).toBe("MAIN_DB");

    // Next checkDatabaseBackupSpace sweeps it cleanly
    await checkDatabaseBackupSpace(t3Home, dbPath, 0, gwData);
    expect(await fs.readdir(databaseBackupRootDir(gwData))).toEqual([]);
  });

  it("3. safely restores real node:sqlite WAL databases both in-place (unlocked) and via WAL-folded atomic rename when another process holds the DB open", async () => {
    const NodeSqlite = (await import("node:sqlite").catch(() => null)) as {
      DatabaseSync: new (p: string) => {
        exec(sql: string): void;
        prepare(sql: string): {
          get(...args: unknown[]): Record<string, unknown> | undefined;
          all(...args: unknown[]): Array<Record<string, unknown>>;
        };
        close(): void;
      };
    } | null;
    expect(NodeSqlite).not.toBeNull();
    const DatabaseSync = NodeSqlite!.DatabaseSync;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v028-sqlite-"));
    tempDirs.push(tmp);

    const t3Home = path.join(tmp, "t3");
    const gwData = path.join(tmp, "gw");
    const userdata = path.join(t3Home, "userdata");
    await fs.mkdir(userdata, { recursive: true });

    // 0. Security guards: reject path traversal updateIds and strip untrusted mirror `update` records
    expect(isSafeUpdateId("upd-123_ok")).toBe(true);
    expect(isSafeUpdateId("../../auth.json")).toBe(false);
    expect(isSafeUpdateId("foo.staging.1")).toBe(false);
    expect(isSafeUpdateId("foo.retained")).toBe(false);
    expect(() => databaseBackupDir(gwData, "../../auth.json")).toThrow(/Unsafe update identifier/);
    expect(
      parseServiceState(
        JSON.stringify({
          protocol: 4,
          activeVersion: "0.1.18",
          update: {
            id: "../../auth.json",
            fromVersion: "0.1.17",
            targetVersion: "0.1.18",
            status: "committed",
          },
        }),
      ),
    ).toBeUndefined();

    await fs.mkdir(path.join(t3Home, "runtime"), { recursive: true });
    await fs.writeFile(
      serviceStateMirrorPath(t3Home),
      JSON.stringify({
        protocol: 4,
        activeVersion: "0.1.17",
        update: {
          id: "untrusted-mirror-id",
          fromVersion: "0.1.16",
          targetVersion: "0.1.17",
          status: "committed",
        },
      }),
    );
    const mirrorOnlyState = await readPersistedServiceState(t3Home, gwData);
    expect(mirrorOnlyState).toEqual({ protocol: 4, activeVersion: "0.1.17" });
    expect(mirrorOnlyState?.update).toBeUndefined();
    await fs.rm(serviceStateMirrorPath(t3Home), { force: true });

    const realDbPath = path.join(userdata, "real-statev2.sqlite");
    const symlinkDbPath = path.join(userdata, "statev2.sqlite");
    await fs.symlink(realDbPath, symlinkDbPath);

    // 1. Seed a genuine WAL-mode SQLite database with uncommitted-to-main WAL frames
    const writer = new DatabaseSync(realDbPath);
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("PRAGMA wal_autocheckpoint = 0;");
    writer.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);");
    writer.exec("INSERT INTO items (id, label) VALUES (1, 'before-trial-main');");
    writer.exec("INSERT INTO items (id, label) VALUES (2, 'before-trial-in-wal');");

    // Take trial backup while WAL frames exist beside realDbPath
    const pending1 = {
      id: "upd-sqlite-1",
      fromVersion: "0.1.17",
      targetVersion: "0.1.18",
      dbPath: symlinkDbPath,
      status: "pending" as const,
    };
    const pending2 = {
      id: "upd-sqlite-2",
      fromVersion: "0.1.17",
      targetVersion: "0.1.18",
      dbPath: symlinkDbPath,
      status: "pending" as const,
    };
    await backupDatabaseForTrial(t3Home, pending1, gwData);
    await backupDatabaseForTrial(t3Home, pending2, gwData);

    // Mutate DB as if a failing trial ran destructive migrations
    writer.exec("DELETE FROM items;");
    writer.exec("INSERT INTO items (id, label) VALUES (999, 'corrupted-by-trial');");
    writer.close();

    // 2. Branch A (no concurrent holder): tryLockDatabaseExclusive acquires lock and restores in-place
    await restoreDatabaseFromTrialBackup(t3Home, pending1, undefined, gwData);
    expect((await fs.lstat(symlinkDbPath)).isSymbolicLink()).toBe(true);

    const verifyA = new DatabaseSync(symlinkDbPath);
    const rowsA = verifyA.prepare("SELECT id, label FROM items ORDER BY id ASC").all();
    expect(rowsA).toEqual([
      { id: 1, label: "before-trial-main" },
      { id: 2, label: "before-trial-in-wal" },
    ]);

    // 3. Mutate DB again AND keep a concurrent SQLite connection open holding a read/write lock!
    verifyA.exec("PRAGMA journal_mode = WAL;");
    verifyA.exec("DELETE FROM items; INSERT INTO items (id, label) VALUES (888, 'trial-dirty');");
    verifyA.close();

    const concurrentHolder = new DatabaseSync(realDbPath);
    closers.push(async () => {
      try {
        concurrentHolder.close();
      } catch {
        // already closed
      }
    });
    // Hold an active SHARED/RESERVED lock so tryLockDatabaseExclusive cannot switch journal_mode = DELETE!
    concurrentHolder.exec("BEGIN IMMEDIATE;");
    concurrentHolder.exec("INSERT INTO items (id, label) VALUES (777, 'concurrent-uncommitted');");

    const fastBusyProbe = (p: string) => tryLockDatabaseExclusive(p, 200);
    expect(await fastBusyProbe(realDbPath)).toBe("busy");

    const origInode = (await fs.stat(realDbPath)).ino;

    // Restore while concurrentHolder still holds realDbPath open -> MUST take Branch B (WAL fold + atomic rename)!
    await restoreDatabaseFromTrialBackup(t3Home, pending2, undefined, gwData, {
      lockProbe: fastBusyProbe,
    });

    const newInode = (await fs.stat(realDbPath)).ino;
    expect(newInode).not.toBe(origInode);
    expect((await fs.lstat(symlinkDbPath)).isSymbolicLink()).toBe(true);
    expect(await fileExists(`${realDbPath}-wal`)).toBe(false);

    // Even when the old concurrent holder commits/closes on its old unlinked inode, the restored DB stays 100% intact!
    try {
      concurrentHolder.exec("COMMIT;");
    } catch {
      // ignore if SQLite rejects commit on moved path
    }
    concurrentHolder.close();

    const verifyB = new DatabaseSync(symlinkDbPath);
    const rowsB = verifyB.prepare("SELECT id, label FROM items ORDER BY id ASC").all();
    verifyB.close();
    expect(rowsB).toEqual([
      { id: 1, label: "before-trial-main" },
      { id: 2, label: "before-trial-in-wal" },
    ]);
  });

  it("4. streams live SSE task logs on WebUI Version Hub install/switch and syncs new t3code:voice-* & script web extra keys", async () => {
    for (const k of [
      "t3code:voice-cleanup-grant:v1",
      "t3code:voice-raw-audio:v1",
      "t3code:last-invoked-script-by-project",
    ] as const) {
      expect(SYNCABLE_WEB_EXTRA_KEYS).toContain(k);
    }

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v028-stream-"));
    tempDirs.push(tmp);
    const upstreamPort = await getEphemeralPort();
    const targetVer = "0.1.18";
    const normArch = process.arch === "arm64" ? "arm64" : "x64";
    const tarName = `t3-${targetVer}-linux-${normArch}.tar.gz`;

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3_UPSTREAM_PORT: upstreamPort,
      VERSIONS_MIN_FREE_MB: 128,
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });

    const v17Slot = await writeMockT3Slot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: "0.1.17",
    });
    await fs.symlink(v17Slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

    // Build an authentic `.tar.gz` archive containing a working v0.1.18 mock binary + SHA256SUMS
    const pkgBuildRoot = path.join(tmp, "pkg-build");
    const pkgStem = path.join(pkgBuildRoot, `t3-${targetVer}-linux-${normArch}`);
    await fs.mkdir(pkgStem, { recursive: true });
    const templateSlot = await writeMockT3Slot({
      t3Home: path.join(tmp, "tpl"),
      version: targetVer,
    });
    await fs.copyFile(path.join(templateSlot, "t3"), path.join(pkgStem, "t3"));
    await fs.chmod(path.join(pkgStem, "t3"), 0o755);

    const archivePath = path.join(tmp, tarName);
    await tar.c(
      {
        gzip: true,
        file: archivePath,
        cwd: pkgBuildRoot,
      },
      [`t3-${targetVer}-linux-${normArch}`],
    );
    const archiveBuf = await fs.readFile(archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBuf).digest("hex");

    const mirrorServer = http.createServer((req, res) => {
      if (req.url === `/v${targetVer}/SHA256SUMS`) {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${sha256}  ${tarName}\n`);
        return;
      }
      if (req.url === `/v${targetVer}/${tarName}`) {
        res.writeHead(200, {
          "Content-Type": "application/gzip",
          "Content-Length": String(archiveBuf.length),
        });
        res.end(archiveBuf);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => mirrorServer.listen(0, "127.0.0.1", resolve));
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          mirrorServer.closeAllConnections?.();
          mirrorServer.close(() => resolve());
        }),
    );
    const mirrorPort = (mirrorServer.address() as { port: number }).port;

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    await configStore.update({ releaseBaseUrl: `http://127.0.0.1:${mirrorPort}` });

    const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
    await authService.init({});
    await authService.setPassword("strong-pass-028", false);
    const issued = authService.issueSessionToken();
    const cookie = `t3gw_session=${issued.token}`;

    const authBridge = new T3AuthBridge(gatewayEnv, configStore);
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    closers.push(() => supervisor.stop());
    const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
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
    const taskManager = new OperationTaskManager();
    const providerService = new ProviderToolchainService(
      gatewayEnv,
      configStore,
      supervisor,
      desktopSupervisor,
      taskManager,
    );
    const connectService = new T3ConnectService(gatewayEnv, configStore, supervisor);
    const clientSyncService = new ClientSyncService(
      gatewayEnv,
      configStore,
      supervisor,
      desktopSupervisor,
    );

    await versionHub.initRuntimeSlots();
    await supervisor.start();
    expect(await supervisor.waitForHealthy(8_000)).toBe(true);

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
      clientSyncService,
      taskManager,
    });
    const addr = await app.listen({ port: 0, host: "127.0.0.1" });
    closers.push(() => app.close());

    // 1. Verify new SYNCABLE_WEB_EXTRA_KEYS round-trip cleanly
    const syncPush = await fetch(`${addr}${GATEWAY_API_PREFIX}/sync/push`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        origin: addr,
      },
      body: JSON.stringify({
        webExtras: {
          "t3code:voice-cleanup-grant:v1": "granted",
          "t3code:voice-raw-audio:v1": "false",
          "t3code:last-invoked-script-by-project": '{"proj1":"dev"}',
        },
      }),
    });
    expect(syncPush.status).toBe(200);
    const syncBody = (await syncPush.json()) as { webExtras: Record<string, string> };
    expect(syncBody.webExtras["t3code:voice-cleanup-grant:v1"]).toBe("granted");
    expect(syncBody.webExtras["t3code:voice-raw-audio:v1"]).toBe("false");
    expect(syncBody.webExtras["t3code:last-invoked-script-by-project"]).toBe('{"proj1":"dev"}');

    // 2. Trigger async WebUI version install/switch and attach to SSE `/tasks/:id/stream`!
    const installRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/versions/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        origin: addr,
      },
      body: JSON.stringify({
        version: targetVer,
        createSnapshotBeforeSwitch: true,
        async: true,
      }),
    });
    expect(installRes.status).toBe(200);
    const overview = (await installRes.json()) as {
      activeTask?: { id: string; domain: string; action: string } | null;
    };
    expect(overview.activeTask).toBeTruthy();
    expect(overview.activeTask?.domain).toBe("versions");
    expect(overview.activeTask?.action).toBe("versions:switch");

    const taskId = overview.activeTask!.id;
    const sseRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/tasks/${taskId}/stream`, {
      headers: { cookie },
    });
    expect(sseRes.status).toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: log");
    expect(sseText).toContain("[versions]");
    expect(sseText).toContain("event: done");

    await waitUntil(() => supervisor.getActiveVersion() === targetVer && supervisor.getState() === "healthy", 10_000);
    const taskDetail = taskManager.getTask(taskId);
    expect(taskDetail?.status).toBe("succeeded");

    // 3. Omitting `createSnapshotBeforeSwitch` defaults to false (no new snapshot archive created)
    const snapshotsBeforeDefaultSwitch = await snapshotService.listSnapshots();
    const defaultSwitchRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/versions/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        origin: addr,
      },
      body: JSON.stringify({
        version: "0.1.17",
        async: true,
      }),
    });
    expect(defaultSwitchRes.status).toBe(200);
    const defaultOverview = (await defaultSwitchRes.json()) as {
      activeTask?: { id: string } | null;
    };
    const defaultTaskId = defaultOverview.activeTask!.id;
    const defaultSse = await fetch(`${addr}${GATEWAY_API_PREFIX}/tasks/${defaultTaskId}/stream`, {
      headers: { cookie },
    });
    const defaultSseText = await defaultSse.text();
    expect(defaultSseText).toContain("Pre-switch snapshot skipped");
    await waitUntil(
      () => supervisor.getActiveVersion() === "0.1.17" && supervisor.getState() === "healthy",
      10_000,
    );
    const snapshotsAfterDefaultSwitch = await snapshotService.listSnapshots();
    expect(snapshotsAfterDefaultSwitch.length).toBe(snapshotsBeforeDefaultSwitch.length);

    // 4. Explicit `snapshotMode: "full"` creates a `full` snapshot before switching!
    const fullSwitchRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/versions/install`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        cookie,
        origin: addr,
      },
      body: JSON.stringify({
        version: targetVer,
        snapshotMode: "full",
        async: true,
      }),
    });
    expect(fullSwitchRes.status).toBe(200);
    const fullOverview = (await fullSwitchRes.json()) as {
      activeTask?: { id: string } | null;
    };
    const fullSse = await fetch(`${addr}${GATEWAY_API_PREFIX}/tasks/${fullOverview.activeTask!.id}/stream`, {
      headers: { cookie },
    });
    const fullSseText = await fullSse.text();
    expect(fullSseText).toContain("Creating pre-switch full snapshot");
    await waitUntil(
      () => supervisor.getActiveVersion() === targetVer && supervisor.getState() === "healthy",
      10_000,
    );
    const snapshotsAfterFullSwitch = await snapshotService.listSnapshots();
    expect(snapshotsAfterFullSwitch.length).toBe(snapshotsAfterDefaultSwitch.length + 1);
    expect(snapshotsAfterFullSwitch[0]?.scope).toBe("full");
    expect(snapshotsAfterFullSwitch[0]?.note).toBe(`auto-pre-switch-full-to-${targetVer}`);

    // 5. Linked self-update snapshot policy (`linkedUpdateSnapshotMode`) hot-saves via PUT /settings & drives prepareVariantSlot
    const initialVersionsRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/versions`, {
      headers: { cookie },
    });
    expect(initialVersionsRes.status).toBe(200);
    const initialVersions = (await initialVersionsRes.json()) as {
      linkedUpdateSnapshotMode?: string;
    };
    expect(initialVersions.linkedUpdateSnapshotMode).toBe("none");

    // Mode "none" (default) -> prepareVariantSlot creates 0 new snapshot archives
    const beforeLinkedNone = await snapshotService.listSnapshots();
    await versionHub.prepareVariantSlot(
      {
        id: "upd-linked-none",
        fromVersion: "0.1.17",
        targetVersion: targetVer,
        dbPath: path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite"),
        status: "pending",
      },
      new AbortController().signal,
    );
    expect((await snapshotService.listSnapshots()).length).toBe(beforeLinkedNone.length);

    // Hot-switch policy to "config" via PUT /settings -> GET /versions reflects it and prepareVariantSlot creates a config archive
    const setConfigRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie, origin: addr },
      body: JSON.stringify({ linkedUpdateSnapshotMode: "config", revokeAllSessions: false }),
    });
    expect(setConfigRes.status).toBe(200);
    const versionsAfterConfig = (await (
      await fetch(`${addr}${GATEWAY_API_PREFIX}/versions`, { headers: { cookie } })
    ).json()) as { linkedUpdateSnapshotMode?: string };
    expect(versionsAfterConfig.linkedUpdateSnapshotMode).toBe("config");

    await versionHub.prepareVariantSlot(
      {
        id: "upd-linked-config",
        fromVersion: "0.1.17",
        targetVersion: targetVer,
        dbPath: path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite"),
        status: "pending",
      },
      new AbortController().signal,
    );
    const afterLinkedConfig = await snapshotService.listSnapshots();
    expect(afterLinkedConfig.length).toBe(beforeLinkedNone.length + 1);
    expect(afterLinkedConfig[0]?.scope).toBe("config");
    expect(afterLinkedConfig[0]?.note).toBe(`auto-pre-linked-update-config-to-${targetVer}`);

    // Hot-switch policy to "full" -> prepareVariantSlot creates a full archive
    const setFullRes = await fetch(`${addr}${GATEWAY_API_PREFIX}/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", cookie, origin: addr },
      body: JSON.stringify({ linkedUpdateSnapshotMode: "full", revokeAllSessions: false }),
    });
    expect(setFullRes.status).toBe(200);
    await versionHub.prepareVariantSlot(
      {
        id: "upd-linked-full",
        fromVersion: "0.1.17",
        targetVersion: targetVer,
        dbPath: path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite"),
        status: "pending",
      },
      new AbortController().signal,
    );
    const afterLinkedFull = await snapshotService.listSnapshots();
    expect(afterLinkedFull.length).toBe(afterLinkedConfig.length + 1);
    expect(afterLinkedFull[0]?.scope).toBe("full");
    expect(afterLinkedFull[0]?.note).toBe(`auto-pre-linked-update-full-to-${targetVer}`);

    // Verify LINKED_UPDATE_SNAPSHOT_MODE env seeds first-boot config cleanly
    const seededTmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v029-envseed-"));
    tempDirs.push(seededTmp);
    const seededEnv = GatewayEnvSchema.parse({
      T3GW_DATA_DIR: path.join(seededTmp, "gw"),
      LINKED_UPDATE_SNAPSHOT_MODE: "config",
    });
    const seededStore = new ConfigStore(seededEnv);
    const seededCfg = await seededStore.init();
    expect(seededCfg.linkedUpdateSnapshotMode).toBe("config");
  });

  it("5. Defaults version switches to no backup, supports none/config/full selection, and slims snapshots with non-destructive 2 MiB guard", async () => {
    // 1. 3-way snapshotMode resolution defaults to null (no backup) and preserves legacy boolean compatibility
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17" }))).toBeNull();
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17", snapshotMode: "none" }))).toBeNull();
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17", snapshotMode: "config" }))).toBe("config");
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17", snapshotMode: "full" }))).toBe("full");
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17", createSnapshotBeforeSwitch: true }))).toBe("config");
    expect(resolvePreSwitchSnapshotScope(InstallVersionRequestSchema.parse({ version: "0.1.17", snapshotMode: "none", createSnapshotBeforeSwitch: true }))).toBeNull();

    // 2. Always-excluded browser profiles, ephemeral ledgers, device/triage & agent caches
    expect(shouldExcludeUserdataEntry("server-browser/profiles/default/Cache/data_0", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("server-browser/downloads/archive.zip", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("server-browser/launchers/chrome", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("server-browser/reported-profiles.json", "full")).toBe(false);
    expect(shouldExcludeUserdataEntry("server-browser/reported-profiles.json", "config")).toBe(false);
    expect(shouldExcludeUserdataEntry("relay-clients/1234.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("opencode-servers/5678.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("provider-processes/abc.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("device/hub/daemon.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("triage/2026-12-20/context.md", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("server-runtime.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("storage-cleanup-leftovers.json", "full")).toBe(true);

    // Antigravity rebuildable assets & `.system_generated` / `scratch` omitted in both full and config
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/builtin/skills/foo.md",
        "full",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/browser_recordings/clip.webm",
        "full",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/brain/conv-1/.system_generated/logs/transcript_full.jsonl",
        "full",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/brain/conv-1/scratch/big.png",
        "full",
      ),
    ).toBe(true);

    // History/conversation state excluded in `config`, kept in `full`
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/brain/conv-1/plan.md",
        "config",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/brain/conv-1/plan.md",
        "full",
      ),
    ).toBe(false);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/conversations/c1.pb",
        "config",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/codex/codex-2/shadow/sessions/s1.jsonl",
        "config",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry(
        "providers/codex/codex-2/shadow/models_cache.codex.json",
        "full",
      ),
    ).toBe(true);
    expect(
      shouldExcludeUserdataEntry("providers/codex/codex-2/shadow/auth.lock", "full"),
    ).toBe(true);

    // Core provider auth & settings MUST be preserved in both `config` and `full`
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/acp_token.json",
        "config",
      ),
    ).toBe(false);
    expect(
      shouldExcludeUserdataEntry(
        "providers/antigravity/hash1/antigravity-acp/settings.json",
        "config",
      ),
    ).toBe(false);
    expect(
      shouldExcludeUserdataEntry("providers/codex/codex-2/shadow/auth.json", "config"),
    ).toBe(false);
    expect(
      shouldExcludeUserdataEntry("providers/codex/codex-2/shadow/config.toml", "config"),
    ).toBe(false);
    expect(
      shouldExcludeUserdataEntry("provider-auth/cursor/cursor.json", "config"),
    ).toBe(false);

    // 3. End-to-end slimming + >2 MiB non-config file skip + non-destructive config restore
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v028-slim-"));
    tempDirs.push(tmp);
    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);

    const userdata = path.join(gatewayEnv.T3CODE_HOME, "userdata");
    const agyAcp = path.join(userdata, "providers", "antigravity", "hash1", "antigravity-acp");
    const agySysGen = path.join(agyAcp, "brain", "conv-1", ".system_generated", "logs");
    const agyConvs = path.join(agyAcp, "conversations");
    const codexShadow = path.join(userdata, "providers", "codex", "c2", "shadow");
    const browserProfile = path.join(userdata, "server-browser", "profiles", "default", "Cache");
    const customDir = path.join(userdata, "custom-plugin");
    for (const d of [agySysGen, agyConvs, codexShadow, browserProfile, customDir]) {
      await fs.mkdir(d, { recursive: true });
    }

    await fs.writeFile(path.join(userdata, "settings.json"), '{"theme":"before-restore"}\n');
    await fs.writeFile(path.join(agyAcp, "acp_token.json"), '{"token":"keep-me"}\n');
    await fs.writeFile(path.join(codexShadow, "auth.json"), '{"apiKey":"keep-codex"}\n');
    await fs.writeFile(path.join(customDir, "plugin.json"), '{"enabled":true}\n');

    // Seed multi-MB bloat (incompressible random data so archive size proves exclusion!)
    const bigChunk = crypto.randomBytes(CONFIG_SNAPSHOT_MAX_FILE_BYTES + 256 * 1024);
    await fs.writeFile(path.join(browserProfile, "data_0"), bigChunk);
    await fs.writeFile(path.join(agySysGen, "transcript_full.jsonl"), bigChunk);
    await fs.writeFile(path.join(agyConvs, "c1.pb"), bigChunk);
    await fs.writeFile(path.join(customDir, "unexpected-large-model.dat"), bigChunk);

    const progressLogs: string[] = [];
    const slimSnap = await snapshotService.createSnapshot(
      { scope: "config", note: "slim-check" },
      { onProgress: (_phase, line) => { if (line) progressLogs.push(line); } },
    );

    // Archive MUST be tiny (< 64 KiB despite ~9 MiB of random bloat in userdata!)
    expect(slimSnap.sizeBytes).toBeLessThan(64 * 1024);
    expect(progressLogs.some((l) => l.includes("Skipped 1 oversized non-config file"))).toBe(true);

    const archivedEntries: string[] = [];
    await tar.t({
      file: path.join(gatewayEnv.T3GW_SNAPSHOTS_DIR, slimSnap.filename),
      onReadEntry: (e) => archivedEntries.push(e.path),
    });
    expect(archivedEntries.some((p) => p.endsWith("userdata/settings.json"))).toBe(true);
    expect(archivedEntries.some((p) => p.endsWith("antigravity-acp/acp_token.json"))).toBe(true);
    expect(archivedEntries.some((p) => p.endsWith("shadow/auth.json"))).toBe(true);
    expect(archivedEntries.some((p) => p.endsWith("custom-plugin/plugin.json"))).toBe(true);
    expect(archivedEntries.some((p) => p.includes("server-browser/profiles"))).toBe(false);
    expect(archivedEntries.some((p) => p.includes("transcript_full.jsonl"))).toBe(false);
    expect(archivedEntries.some((p) => p.includes("conversations/c1.pb"))).toBe(false);
    expect(archivedEntries.some((p) => p.includes("unexpected-large-model.dat"))).toBe(false);

    // Mutate config and restore -> restores settings & plugin.json while preserving live bloat/oversized files untouched!
    await fs.writeFile(path.join(userdata, "settings.json"), '{"theme":"mutated"}\n');
    await fs.writeFile(path.join(customDir, "plugin.json"), '{"enabled":false}\n');
    await snapshotService.restoreSnapshot(slimSnap.id, "config");

    expect(await fs.readFile(path.join(userdata, "settings.json"), "utf8")).toBe('{"theme":"before-restore"}\n');
    expect(await fs.readFile(path.join(customDir, "plugin.json"), "utf8")).toBe('{"enabled":true}\n');
    expect((await fs.stat(path.join(customDir, "unexpected-large-model.dat"))).size).toBe(bigChunk.length);
    expect((await fs.stat(path.join(browserProfile, "data_0"))).size).toBe(bigChunk.length);
    expect((await fs.stat(path.join(agyConvs, "c1.pb"))).size).toBe(bigChunk.length);
  });
});
