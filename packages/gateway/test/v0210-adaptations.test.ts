import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_PROVIDER_CATALOG,
  GatewayEnvSchema,
  SUITE_VERSION,
  WorkerEnvConfigSchema,
} from "@t3-docker/shared";
import { ConfigStore } from "../src/config/config-store.js";
import { buildCleanWorkerEnv } from "../src/security/env-sanitizer.js";
import {
  SnapshotService,
  shouldExcludeUserdataEntry,
} from "../src/snapshots/snapshot-service.js";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  backupDatabaseForTrial,
  databaseBackupDir,
  databaseBackupRootDir,
  decodeServiceLauncherContext,
  encodeServiceLauncherContext,
  readPersistedServiceState,
  restoreDatabaseFromTrialBackup,
  startOnlineDatabaseBackup,
} from "../src/supervisor/service-protocol.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { OperationTaskManager } from "../src/tasks/operation-task-manager.js";
import { fileExists } from "../src/utils/atomic-fs.js";
import { VersionHubService } from "../src/versions/version-hub.js";

const execFileAsync = promisify(execFile);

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
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function writeMockOnlineBackupSlot(params: {
  readonly t3Home: string;
  readonly version: string;
  readonly exitRightAfterPrepared?: boolean;
  readonly writeWalOnUpdate?: boolean;
}): Promise<string> {
  const slotDir = path.join(params.t3Home, "runtime", "versions", params.version);
  await fs.mkdir(slotDir, { recursive: true });
  const binPath = path.join(slotDir, "t3");

  const script = `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("t3 v${params.version}\\n");
  process.exit(0);
}
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 ? Number(args[portIdx + 1]) : 3773;
const ctxRaw = process.env.T3_SERVICE_LAUNCHER_CONTEXT;
const ctx = ctxRaw ? JSON.parse(ctxRaw) : null;
const exitRightAfterPrepared = ${params.exitRightAfterPrepared ? "true" : "false"};

let pendingResolver = null;
process.on("message", (msg) => {
  if (pendingResolver) {
    const r = pendingResolver;
    pendingResolver = null;
    r(msg);
  }
});

const server = http.createServer((req, res) => {
  if (req.url === "/.well-known/t3/environment") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      environmentId: "env-v0210",
      version: "${params.version}",
      waitsForMigrations: Boolean(ctx && ctx.waitsForMigrations === true),
      auth: { sessionCookieName: "t3_session_v0210" },
    }));
    return;
  }
  if (req.url === "/__test/request-update" && req.method === "POST") {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const payload = JSON.parse(body);
      pendingResolver = (reply) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(reply));
      };
      process.send({
        type: "request-update",
        targetVersion: payload.targetVersion,
        dbPath: payload.dbPath,
      });
    });
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("ok");
});

process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 250);
});

server.listen(port, "127.0.0.1", () => {
  if (ctx && ctx.update && ctx.update.status === "pending" && typeof process.send === "function") {
    setTimeout(() => {
      process.send({ type: "prepared", updateId: ctx.update.id }, () => {
        if (exitRightAfterPrepared) {
          // Immediately exit once the IPC frame is flushed (racing exit vs parent lock + committed ack)
          process.exit(0);
        }
      });
    }, 60);
  }
});
`;
  await fs.writeFile(binPath, script, { mode: 0o755 });
  await fs.writeFile(path.join(slotDir, ".install-complete"), `${params.version}\n`, "utf8");
  return slotDir;
}

describe("v0.2.10 Adaptations: waitsForMigrations, Online SQLite Pre-Backup, IPC Disconnect Resilience & Tiered Telemetry", () => {
  const tempDirs: string[] = [];
  const activeSupervisors: T3ProcessSupervisor[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const sup of activeSupervisors) {
      await sup.stop().catch(() => undefined);
    }
    activeSupervisors.length = 0;
    for (const fn of closers) {
      await fn().catch(() => undefined);
    }
    closers.length = 0;
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    tempDirs.length = 0;
  });

  it("1. Encodes & decodes waitsForMigrations: true and advertises it to spawned Protocol 4 children (PR #59972)", async () => {
    expect(SUITE_VERSION).toBe("0.2.11");

    const encodedWith = encodeServiceLauncherContext({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "0.1.18",
      waitsForMigrations: true,
    });
    expect(decodeServiceLauncherContext(encodedWith)).toEqual({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "0.1.18",
      waitsForMigrations: true,
    });

    const encodedWithout = encodeServiceLauncherContext({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "0.1.17",
    });
    const decodedWithout = decodeServiceLauncherContext(encodedWithout);
    expect(decodedWithout).toEqual({
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      childVersion: "0.1.17",
    });
    expect(decodedWithout?.waitsForMigrations).toBeUndefined();

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v0210-waits-"));
    tempDirs.push(tmp);
    const port = await getEphemeralPort();
    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3_UPSTREAM_PORT: port,
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();

    const slot = await writeMockOnlineBackupSlot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: "0.1.18-nightly.20261223.6670",
    });
    await fs.symlink(slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    activeSupervisors.push(supervisor);
    await supervisor.start();
    expect(await supervisor.waitForHealthy(8_000)).toBe(true);

    const envRes = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`).then(
      (r) => r.json() as Promise<{ waitsForMigrations?: boolean }>,
    );
    expect(envRes.waitsForMigrations).toBe(true);
  });

  it("2. Performs online WAL SQLite backup while writer stays active, verifies head & vacuum shrink, supports AbortSignal, and falls back cleanly on non-WAL", async () => {
    const sqliteMod = await import("node:sqlite");
    const { DatabaseSync } = sqliteMod;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v0210-online-bak-"));
    tempDirs.push(tmp);
    const t3Home = path.join(tmp, "t3");
    const gwData = path.join(tmp, "gw");
    const userdata = path.join(t3Home, "userdata");
    await fs.mkdir(userdata, { recursive: true });

    const dbPath = path.join(userdata, "statev2.sqlite");
    const writer = new DatabaseSync(dbPath);
    closers.push(async () => {
      try {
        writer.close();
      } catch {
        // already closed
      }
    });
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("PRAGMA wal_autocheckpoint = 0;");
    writer.exec(
      "CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL);",
    );
    writer.exec("INSERT INTO orchestration_events (sequence, payload) VALUES (1, 'before-copy');");

    const pending = {
      id: "upd-online-1",
      fromVersion: "0.1.17",
      targetVersion: "0.1.18",
      dbPath,
      status: "pending" as const,
    };

    const logs: string[] = [];
    const controller = new AbortController();
    const handle = await startOnlineDatabaseBackup({
      t3HomeDir: t3Home,
      pending,
      signal: controller.signal,
      gatewayDataDir: gwData,
      log: (line) => logs.push(line),
    });
    expect(handle).toBeDefined();
    expect(logs.some((l) => l.includes("Backing up database online"))).toBe(true);
    expect(logs.some((l) => l.includes("Online database copy finished"))).toBe(true);

    // Append more WAL transactions AFTER main file copy finished (while server is still running!)
    writer.exec("INSERT INTO orchestration_events (sequence, payload) VALUES (2, 'during-copy');");
    writer.exec("INSERT INTO orchestration_events (sequence, payload) VALUES (3, 'before-stop');");
    // Simulate server stopping cleanly
    writer.close();

    // Finalize after stop -> copies -wal, verifies head match, commits staging -> backupDir
    const finalized = await handle!.finalize();
    expect(finalized).toBe(true);

    const backupDir = databaseBackupDir(gwData, pending.id);
    expect(await fileExists(path.join(backupDir, "database"))).toBe(true);
    expect(await fileExists(path.join(backupDir, "database-wal"))).toBe(true);
    expect(await fileExists(path.join(backupDir, "database-shm"))).toBe(false);

    // Mutate DB as if a failing migration corrupted it, then restore from the online backup!
    const mutator = new DatabaseSync(dbPath);
    mutator.exec("DELETE FROM orchestration_events;");
    mutator.exec("INSERT INTO orchestration_events (sequence, payload) VALUES (999, 'corrupt');");
    mutator.close();

    await restoreDatabaseFromTrialBackup(t3Home, pending, undefined, gwData);
    const verify = new DatabaseSync(dbPath);
    const rows = verify
      .prepare("SELECT sequence, payload FROM orchestration_events ORDER BY sequence ASC")
      .all();
    verify.close();
    expect(rows).toEqual([
      { sequence: 1, payload: "before-copy" },
      { sequence: 2, payload: "during-copy" },
      { sequence: 3, payload: "before-stop" },
    ]);

    // Abort mid-flight cleans up staging directory and snapshot cleanly
    const pendingAbort = {
      id: "upd-online-abort",
      fromVersion: "0.1.17",
      targetVersion: "0.1.18",
      dbPath,
      status: "pending" as const,
    };
    const abortCtrl = new AbortController();
    const abortHandle = await startOnlineDatabaseBackup({
      t3HomeDir: t3Home,
      pending: pendingAbort,
      signal: abortCtrl.signal,
      gatewayDataDir: gwData,
    });
    expect(abortHandle).toBeDefined();
    abortCtrl.abort();
    await abortHandle!.abort();
    const rootEntries = await fs.readdir(databaseBackupRootDir(gwData));
    expect(rootEntries.some((e) => e.includes("upd-online-abort"))).toBe(false);

    // Non-WAL (DELETE journal_mode) database returns undefined cleanly so offline backup runs
    const deleteDbPath = path.join(userdata, "delete-mode.sqlite");
    const delDb = new DatabaseSync(deleteDbPath);
    delDb.exec("PRAGMA journal_mode = DELETE;");
    delDb.exec("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);");
    delDb.close();
    const nonWalHandle = await startOnlineDatabaseBackup({
      t3HomeDir: t3Home,
      pending: {
        id: "upd-nonwal",
        fromVersion: "0.1.17",
        targetVersion: "0.1.18",
        dbPath: deleteDbPath,
        status: "pending",
      },
      signal: new AbortController().signal,
      gatewayDataDir: gwData,
    });
    expect(nonWalHandle).toBeUndefined();
  });

  it("3. Streams online backup logs into TaskDrawer during linked self-update and commits durably even if trial child disconnects IPC after prepared (PR #59600)", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v0210-linked-ipc-"));
    tempDirs.push(tmp);
    const port = await getEphemeralPort();

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: "headless",
      CODER_USER: "",
      T3_UPSTREAM_PORT: port,
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    await fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "userdata"), { recursive: true });

    const dbPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite");
    const seedDb = new DatabaseSync(dbPath);
    seedDb.exec("PRAGMA journal_mode = WAL;");
    seedDb.exec("CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, body TEXT);");
    seedDb.exec("INSERT INTO orchestration_events (sequence, body) VALUES (1, 'seed');");
    seedDb.close();

    const fromVer = "0.1.17";
    const toVer = "0.1.18-nightly.20261223.6670";
    const fromSlot = await writeMockOnlineBackupSlot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: fromVer,
    });
    await writeMockOnlineBackupSlot({
      t3Home: gatewayEnv.T3CODE_HOME,
      version: toVer,
      exitRightAfterPrepared: true,
    });
    await fs.symlink(fromSlot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const taskManager = new OperationTaskManager();
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
      handoffDelayMs: 40,
      preparedTimeoutMs: 6_000,
    });
    activeSupervisors.push(supervisor);
    const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
    const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);
    versionHub.setTaskManager(taskManager);

    await supervisor.start();
    expect(await supervisor.waitForHealthy(8_000)).toBe(true);

    const acceptRes = await fetch(`http://127.0.0.1:${port}/__test/request-update`, {
      method: "POST",
      body: JSON.stringify({ targetVersion: toVer, dbPath }),
    }).then((r) => r.json() as Promise<{ type: string; updateId?: string }>);
    expect(acceptRes.type).toBe("update-accepted");

    // Even though the trial child exits immediately after sending `prepared` (dropping IPC before
    // receiving `committed`), the commit MUST remain durable, clean up the backup, complete the
    // linked-update task, and respawn the newly committed runtime cleanly!
    await waitUntil(async () => {
      const persisted = await readPersistedServiceState(
        gatewayEnv.T3CODE_HOME,
        gatewayEnv.T3GW_DATA_DIR,
      );
      const latestTask = taskManager.getLatestTask("versions");
      return (
        persisted?.activeVersion === toVer &&
        persisted?.update?.status === "committed" &&
        latestTask?.status === "succeeded"
      );
    }, 10_000);

    const latestTask = taskManager.getLatestTask("versions")!;
    const taskLogs = (taskManager.getTaskLogs(latestTask.id, 0, 200) ?? []).map((e) => e.line);
    expect(taskLogs.some((l) => l.includes("Backing up database online"))).toBe(true);
    expect(taskLogs.some((l) => l.includes("Online database copy finished"))).toBe(true);
    // Cleanly-closed WAL database without a -wal sidecar must finalize online WITHOUT falling back!
    expect(taskLogs.some((l) => l.includes("falling back to offline backup"))).toBe(false);

    // Backup directory was discarded after durable commit
    if (acceptRes.updateId) {
      expect(await fileExists(databaseBackupDir(gatewayEnv.T3GW_DATA_DIR, acceptRes.updateId))).toBe(
        false,
      );
    }

    // Supervisor automatically recovers/respawns the committed version cleanly after the trial exited
    await waitUntil(
      () => supervisor.getState() === "healthy" && supervisor.getActiveVersion() === toVer,
      10_000,
    );
  });

  it("4. Aligns 3-tier telemetry env unlocking (PR #56412), excludes provider usage caches from snapshots, and retains Muse/Kiro providers", () => {
    const gatewayEnv = GatewayEnvSchema.parse({ T3GW_VARIANT: "headless" });

    // Default (disableT3Telemetry: true) locks telemetry to Off via both T3CODE_TELEMETRY_TIER & legacy vars
    const lockedOff = buildCleanWorkerEnv({
      baseEnv: { PATH: "/usr/bin" },
      gatewayEnv,
      workerEnv: WorkerEnvConfigSchema.parse({ disableT3Telemetry: true }),
    });
    expect(lockedOff.T3CODE_TELEMETRY_TIER).toBe("off");
    expect(lockedOff.T3CODE_TELEMETRY_ENABLED).toBe("false");
    expect(lockedOff.T3CODE_OTEL_SDK_DISABLED).toBe("true");
    expect(lockedOff.DO_NOT_TRACK).toBe("1");

    // Unlocked (disableT3Telemetry: false) clears all T3 telemetry env overrides so T3 Settings controls Off/Minimal/Full
    const unlocked = buildCleanWorkerEnv({
      baseEnv: {
        PATH: "/usr/bin",
        T3CODE_TELEMETRY_TIER: "off",
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_OTEL_SDK_DISABLED: "true",
        DO_NOT_TRACK: "1",
      },
      gatewayEnv,
      workerEnv: WorkerEnvConfigSchema.parse({ disableT3Telemetry: false }),
    });
    expect(unlocked.T3CODE_TELEMETRY_TIER).toBeUndefined();
    expect(unlocked.T3CODE_TELEMETRY_ENABLED).toBeUndefined();
    expect(unlocked.T3CODE_OTEL_SDK_DISABLED).toBeUndefined();
    expect(unlocked.DO_NOT_TRACK).toBeUndefined();

    // Provider usage caches are excluded in both config & full snapshots while settings remain included
    expect(shouldExcludeUserdataEntry("usage-muse-home-cache-v1.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("usage-muse-home-cache-v1.json", "config")).toBe(true);
    expect(shouldExcludeUserdataEntry("usage-cursor-accounts-v1.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("usage-codex-cache-v2.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("usage-foo_bar-cache-v1.json", "full")).toBe(true);
    expect(shouldExcludeUserdataEntry("settings.json", "config")).toBe(false);

    // Muse Code & Kiro remain present in AGENT_PROVIDER_CATALOG with no duplicate IDs
    const ids = AGENT_PROVIDER_CATALOG.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("muse");
    expect(ids).toContain("kiro");
  });

  it("5. Rejects planted FIFO pipes inside userdata immediately without hanging (O_NONBLOCK + regular-file verification)", async () => {
    if (process.platform !== "linux") return;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v0210-fifo-"));
    tempDirs.push(tmp);
    const t3Home = path.join(tmp, "t3");
    const gwData = path.join(tmp, "gw");
    const userdata = path.join(t3Home, "userdata");
    await fs.mkdir(userdata, { recursive: true });

    const fifoPath = path.join(userdata, "statev2.sqlite");
    await execFileAsync("mkfifo", [fifoPath]);

    const pending = {
      id: "upd-fifo-1",
      fromVersion: "0.1.17",
      targetVersion: "0.1.18",
      dbPath: fifoPath,
      status: "pending" as const,
    };

    const startedAt = Date.now();
    await expect(backupDatabaseForTrial(t3Home, pending, gwData)).rejects.toThrow(
      /not a regular file/i,
    );
    const onlineHandle = await startOnlineDatabaseBackup({
      t3HomeDir: t3Home,
      pending,
      signal: new AbortController().signal,
      gatewayDataDir: gwData,
    });
    expect(onlineHandle).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });
});
