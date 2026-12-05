import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayEnvSchema } from "@t3-docker/shared";
import { ConfigStore } from "../src/config/config-store.js";
import { buildCleanWorkerEnv } from "../src/security/env-sanitizer.js";
import { SnapshotService } from "../src/snapshots/snapshot-service.js";
import {
  SERVICE_LAUNCHER_CONTEXT_ENV,
  SERVICE_LAUNCHER_PROTOCOL,
  authoritativeServiceStatePath,
  compareExactServiceVersions,
  decodeServiceLauncherContext,
  isExactServiceVersion,
  parseServiceState,
  readPersistedServiceState,
  serviceStopMarkerPath,
  validateSafeCoderDatabasePath,
} from "../src/supervisor/service-protocol.js";
import {
  T3ProcessSupervisor,
  supportsServiceLauncherProtocol4,
} from "../src/supervisor/t3-supervisor.js";
import { fileExists } from "../src/utils/atomic-fs.js";
import {
  VersionHubService,
  buildReleaseAssetUrl,
  parseElectronBuilderSha512,
  parseElectronBuilderSize,
  redactUrlForDiagnostics,
} from "../src/versions/version-hub.js";

const tempDirs: string[] = [];
const activeSupervisors: T3ProcessSupervisor[] = [];
const activeHttpServers: http.Server[] = [];

function hasCommand(cmd: string): boolean {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function getEphemeralPort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

/**
 * Writes an executable Node script acting as an upstream T3 Code server speaking Protocol 4 IPC.
 */
async function writeMockT3Slot(params: {
  readonly t3Home: string;
  readonly version: string;
  readonly mode?: "healthy" | "mutate-db-and-crash" | "hang-never-prepared";
  readonly alsoWriteDebLauncher?: boolean;
}): Promise<string> {
  const slotDir = path.join(params.t3Home, "runtime", "versions", params.version);
  await fs.mkdir(slotDir, { recursive: true });
  const mode = params.mode ?? "healthy";

  const script = `#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const VERSION = ${JSON.stringify(params.version)};
const MODE = ${JSON.stringify(mode)};

if (process.argv.includes("--version")) {
  process.stdout.write(VERSION + "\\n");
  process.exit(0);
}

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const host = getArg("--host", "127.0.0.1");
const port = Number(getArg("--port", "3773"));
const baseDir = getArg("--base-dir", process.env.T3CODE_HOME || "");

const rawCtx = process.connected ? process.env.T3_SERVICE_LAUNCHER_CONTEXT : undefined;
const ctx = rawCtx ? JSON.parse(rawCtx) : null;
if (ctx && ctx.childVersion !== VERSION) {
  console.error("version-mismatch:", ctx.childVersion, "!==", VERSION);
  process.exit(2);
}

if (MODE === "mutate-db-and-crash") {
  const dbPath = (ctx && ctx.update && ctx.update.dbPath) || path.join(baseDir, "userdata", "statev2.sqlite");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.writeFileSync(dbPath, "CORRUPTED_BY_FAILED_TRIAL_MIGRATION");
  fs.writeFileSync(dbPath + "-wal", "UNCOMMITTED_TRIAL_WAL");
  process.exit(1);
}

let updateOutcome = ctx && ctx.update && ctx.update.status !== "pending" ? ctx.update : null;

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); }
    });
  });
}

function sendIpcExchange(msg, acceptFn) {
  return new Promise((resolve, reject) => {
    if (!process.connected || typeof process.send !== "function") {
      reject(new Error("unmanaged"));
      return;
    }
    const timer = setTimeout(() => {
      process.off("message", onMsg);
      reject(new Error("ipc-timeout"));
    }, 5000);
    const onMsg = (reply) => {
      if (acceptFn(reply)) {
        clearTimeout(timer);
        process.off("message", onMsg);
        resolve(reply);
      }
    };
    process.on("message", onMsg);
    process.send(msg);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url === "/.well-known/t3/environment") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      environmentId: "env-mock-t3",
      serverVersion: VERSION,
      managed: Boolean(ctx),
      protocol: ctx ? ctx.protocol : null,
      selfUpdate: ctx ? "boot-service" : null,
      releaseBaseUrl: process.env.T3CODE_RELEASE_BASE_URL || null,
      updateOutcome,
      auth: { sessionCookieName: "t3_session_mock" },
    }));
    return;
  }

  if (req.url === "/__test/request-update" && req.method === "POST") {
    const body = await readJsonBody(req);
    try {
      const reply = await sendIpcExchange(
        { type: "request-update", targetVersion: body.targetVersion, dbPath: body.dbPath },
        (m) => m && (m.type === "update-accepted" || m.type === "update-rejected")
      );
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(err.message || err) }));
    }
    return;
  }

  res.writeHead(404);
  res.end();
});

server.listen(port, host, async () => {
  if (MODE === "hang-never-prepared") {
    return;
  }
  if (ctx && ctx.update && ctx.update.status === "pending") {
    try {
      const reply = await sendIpcExchange(
        { type: "prepared", updateId: ctx.update.id },
        (m) => m && m.type === "committed" && m.updateId === ctx.update.id
      );
      updateOutcome = {
        id: reply.updateId,
        fromVersion: ctx.update.fromVersion,
        targetVersion: ctx.update.targetVersion,
        status: "committed",
      };
    } catch (err) {
      console.error("prepareTrial failed:", err);
      process.exit(3);
    }
  }
});

process.on("SIGTERM", () => {
  const stopMarker = path.join(baseDir, "runtime", ".service-stopping");
  const sawStopMarker = fs.existsSync(stopMarker);
  try {
    fs.writeFileSync(path.join(baseDir, "runtime", ".last-exit-stop-marker-" + VERSION), String(sawStopMarker));
  } catch {}
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 50);
});
`;

  await fs.writeFile(path.join(slotDir, "t3"), script, { mode: 0o755 });
  if (params.alsoWriteDebLauncher) {
    const appDir = path.join(slotDir, "opt", "T3 Code");
    const binMjsDir = path.join(appDir, "resources", "app.asar", "apps", "server", "dist");
    await fs.mkdir(binMjsDir, { recursive: true });
    await fs.writeFile(
      path.join(appDir, "t3code"),
      `#!/bin/sh\nif [ "$ELECTRON_RUN_AS_NODE" = "1" ]; then exec "${process.execPath}" "$@"; fi\nexit 0\n`,
      { mode: 0o755 },
    );
    await fs.writeFile(
      path.join(binMjsDir, "bin.mjs"),
      `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${script.replace(/^#!.*\n/, "")}`,
      { mode: 0o644 },
    );
    await fs.writeFile(path.join(slotDir, "t3-server-launcher"), script, { mode: 0o755 });
  }
  await fs.writeFile(path.join(slotDir, ".install-complete"), `${params.version}\n`, "utf8");
  return slotDir;
}

afterEach(async () => {
  while (activeSupervisors.length > 0) {
    const sup = activeSupervisors.pop()!;
    await sup.stop().catch(() => undefined);
  }
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Linked Self-Update (Service Launcher Protocol 4) Adaptation", () => {
  describe("Protocol 4 codecs, DAC validation, YAML blockmap boundaries & env sanitization", () => {
    it("compares exact semver and nightly prerelease versions identically to upstream", () => {
      expect(isExactServiceVersion("0.1.13")).toBe(true);
      expect(isExactServiceVersion("0.1.14-nightly.20261203.5677")).toBe(true);
      expect(isExactServiceVersion("0.1.14+build.42")).toBe(true);
      expect(isExactServiceVersion("v0.1.13")).toBe(false);
      expect(isExactServiceVersion("01.1.13")).toBe(false);
      expect(isExactServiceVersion("0.1.14-nightly..bad")).toBe(false);

      expect(compareExactServiceVersions("0.1.14", "0.1.13")).toBe(1);
      expect(compareExactServiceVersions("0.1.14", "0.1.14-nightly.20261203.5677")).toBe(1);
      expect(
        compareExactServiceVersions(
          "0.1.14-nightly.20261203.5677",
          "0.1.14-nightly.20261203.5664",
        ),
      ).toBe(1);
      expect(
        compareExactServiceVersions("0.1.14-nightly.20261203.100", "0.1.14-nightly.20261203.99"),
      ).toBe(1);

      expect(supportsServiceLauncherProtocol4("0.1.12")).toBe(false);
      expect(supportsServiceLauncherProtocol4("0.1.13-nightly.20261125.1")).toBe(false);
      expect(supportsServiceLauncherProtocol4("0.1.13")).toBe(true);
      expect(supportsServiceLauncherProtocol4("0.1.14-nightly.20261203.5677")).toBe(true);
    });

    it("enforces ServiceState invariants and prevents .deb.blockmap YAML collisions", () => {
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.1.13",
        update: {
          id: "upd-1",
          fromVersion: "0.1.13",
          targetVersion: "0.1.14-nightly.20261203.5677",
          dbPath: "/data/t3/userdata/statev2.sqlite",
          status: "pending",
        },
      });
      expect(parseServiceState(pendingState)?.update?.status).toBe("pending");
      expect(parseServiceState(JSON.stringify({ protocol: 2, activeVersion: "0.1.13" }))).toEqual({
        protocol: 4,
        activeVersion: "0.1.13",
      });

      expect(
        parseServiceState(
          JSON.stringify({
            protocol: 4,
            activeVersion: "0.1.14-nightly.20261203.5677",
            update: {
              id: "upd-1",
              fromVersion: "0.1.13",
              targetVersion: "0.1.14-nightly.20261203.5677",
              dbPath: "/data/t3/userdata/statev2.sqlite",
              status: "pending",
            },
          }),
        ),
      ).toBeUndefined();

      const trialCtx = decodeServiceLauncherContext(
        JSON.stringify({
          protocol: 4,
          childVersion: "0.1.14-nightly.20261203.5677",
          update: {
            id: "upd-1",
            fromVersion: "0.1.13",
            targetVersion: "0.1.14-nightly.20261203.5677",
            dbPath: "/data/t3/userdata/statev2.sqlite",
            status: "pending",
          },
        }),
      );
      expect(trialCtx?.childVersion).toBe("0.1.14-nightly.20261203.5677");

      // Verify .deb.blockmap listed BEFORE .deb does NOT poison sha512 or size extraction
      const ymlWithBlockmapFirst = [
        "version: 0.1.14",
        "files:",
        "  - url: T3-Code-0.1.14-amd64.deb.blockmap",
        "    sha512: QkxPQ0tNQVBUZXN0SGFzaA==",
        "    size: 12345",
        "  - url: T3-Code-0.1.14-amd64.deb",
        "    sha512: UkVBTGRlYkhhc2hPaz09",
        "    size: 145000000",
      ].join("\n");
      expect(parseElectronBuilderSha512(ymlWithBlockmapFirst, "T3-Code-0.1.14-amd64.deb")).toBe(
        "UkVBTGRlYkhhc2hPaz09",
      );
      expect(parseElectronBuilderSize(ymlWithBlockmapFirst, "T3-Code-0.1.14-amd64.deb")).toBe(
        145000000,
      );
    });

    it("preserves signed query tokens on releaseBaseUrl, redacts query secrets in diagnostics, and blocks dbPath DAC escapes", async () => {
      const signed = buildReleaseAssetUrl(
        "https://mirror.corp.example/t3/releases?token=secret-jwt&org=1",
        "v0.1.14",
        "T3-Code-0.1.14-amd64.deb",
      );
      expect(signed).toBe(
        "https://mirror.corp.example/t3/releases/v0.1.14/T3-Code-0.1.14-amd64.deb?token=secret-jwt&org=1",
      );
      expect(redactUrlForDiagnostics(signed)).toBe(
        "https://mirror.corp.example/t3/releases/v0.1.14/T3-Code-0.1.14-amd64.deb?[redacted]",
      );

      const gatewayEnv = GatewayEnvSchema.parse({});
      const env = buildCleanWorkerEnv({
        baseEnv: {
          PATH: "/usr/bin",
          [SERVICE_LAUNCHER_CONTEXT_ENV]: '{"leaked":true}',
          RELEASE_BASE_URL: "https://stale.example/releases",
        },
        gatewayEnv,
        workerEnv: {
          customVars: {
            [SERVICE_LAUNCHER_CONTEXT_ENV]: "blocked",
          },
          disableT3Telemetry: true,
          disableAntigravityTelemetry: true,
        },
        releaseBaseUrl: "",
      });
      expect(env[SERVICE_LAUNCHER_CONTEXT_ENV]).toBeUndefined();
      expect(env.RELEASE_BASE_URL).toBeUndefined();
      expect(env.T3CODE_RELEASE_BASE_URL).toBeUndefined();

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-dac-"));
      tempDirs.push(tmp);
      const t3Home = path.join(tmp, "t3");
      const gwSecretFile = path.join(tmp, "gw", "auth.json");
      await fs.mkdir(path.join(t3Home, "userdata"), { recursive: true });
      await fs.mkdir(path.dirname(gwSecretFile), { recursive: true });
      await fs.writeFile(gwSecretFile, '{"secret":"root-only"}');

      await expect(validateSafeCoderDatabasePath(t3Home, gwSecretFile)).rejects.toThrow(
        /userdata/,
      );

      const evilSymlink = path.join(t3Home, "userdata", "statev2.sqlite");
      await fs.symlink(gwSecretFile, evilSymlink);
      await expect(validateSafeCoderDatabasePath(t3Home, evilSymlink)).rejects.toThrow(/escapes/);
    });
  });

  describe("Runtime pin management & stageOnly CLI slot filtering", () => {
    it("self-heals .deb `t3` entrypoints, hides stageOnly CLI slots in full variant, and cleans up pins on delete", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-pins-"));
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
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
      const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);

      const v13Dir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.13");
      const v14Dir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.14");
      const v15StageOnlyCliDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.15");
      await fs.mkdir(v13Dir, { recursive: true });
      await fs.mkdir(v14Dir, { recursive: true });
      await fs.mkdir(v15StageOnlyCliDir, { recursive: true });
      await fs.writeFile(path.join(v13Dir, "t3-server-launcher"), "#!/bin/sh\necho 0.1.13\n", { mode: 0o755 });
      await fs.writeFile(path.join(v13Dir, ".install-complete"), "0.1.13\n");
      await fs.writeFile(path.join(v14Dir, "t3-server-launcher"), "#!/bin/sh\necho 0.1.14\n", { mode: 0o755 });
      await fs.writeFile(path.join(v14Dir, ".install-complete"), "0.1.14\n");
      // CLI-only staged dir (no t3-server-launcher) in `full` variant
      await fs.writeFile(path.join(v15StageOnlyCliDir, "t3"), "#!/bin/sh\necho 0.1.15\n", { mode: 0o755 });
      await fs.writeFile(path.join(v15StageOnlyCliDir, ".install-complete"), "0.1.15\n");
      await fs.symlink(v14Dir, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

      const launchersFile = path.join(gatewayEnv.T3CODE_HOME, "runtime", "launchers");
      await fs.writeFile(launchersFile, "/custom/external/bin/t3\n", "utf8");

      await versionHub.initRuntimeSlots();

      expect(await fileExists(path.join(v13Dir, "t3"))).toBe(true);
      expect(await fileExists(path.join(v14Dir, "t3"))).toBe(true);

      const launchersText = await fs.readFile(launchersFile, "utf8");
      expect(launchersText).toContain("/custom/external/bin/t3");
      expect(launchersText).toContain(path.join(gatewayEnv.T3CODE_HOME, "runtime", ".gateway-pins", "0.1.13"));
      expect(launchersText).toContain(path.join(gatewayEnv.T3CODE_HOME, "runtime", ".gateway-pins", "0.1.14"));
      expect(launchersText).not.toContain("0.1.15");

      await versionHub.removeInstalledVersion("0.1.13");
      const afterRemove = await fs.readFile(launchersFile, "utf8");
      expect(afterRemove).not.toContain("0.1.13");
      expect(afterRemove).toContain("0.1.14");
    });
  });

  describe("End-to-end IPC Protocol 4 handoff, commit, rollback, timeout & full .deb staging", () => {
    it("commits headless update, supports /admin manual downgrade <-> remote update, and enforces disk/dbPath guards", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-p4-headless-"));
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
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      await configStore.update({ releaseBaseUrl: "https://mirror.example.test/downloads" });

      const v13Slot = await writeMockT3Slot({
        t3Home: gatewayEnv.T3CODE_HOME,
        version: "0.1.13",
      });
      await fs.symlink(v13Slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

      const dbPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite");
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.writeFile(dbPath, "SQLITE_V13_INITIAL_DATA");

      let simulateFullDisk = false;
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
        handoffDelayMs: 50,
        preparedTimeoutMs: 5_000,
        backupSpaceCheck: async () =>
          simulateFullDisk ? "Not enough free disk space before updating" : undefined,
      });
      activeSupervisors.push(supervisor);
      const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
      const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);
      await versionHub.initRuntimeSlots();

      await supervisor.start();
      expect(await supervisor.waitForHealthy(8_000)).toBe(true);

      // Verify ~/.local/bin/t3 symlink was also synced
      expect(await fileExists(path.join(gatewayEnv.CODER_HOME, ".local", "bin", "t3"))).toBe(true);

      // 1. Reject out-of-userdata dbPath attempt
      const badDbReply = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({
          targetVersion: "0.1.14",
          dbPath: path.join(gatewayEnv.T3GW_DATA_DIR, "auth.json"),
        }),
      }).then((r) => r.json() as Promise<{ type: string; reason?: string }>);
      expect(badDbReply.type).toBe("update-rejected");
      expect(badDbReply.reason).toContain("userdata");

      // 2. Stage target CLI runtime & verify disk space blocker refuses cleanly without stopping server
      const targetVer = "0.1.14-nightly.20261203.5677";
      await writeMockT3Slot({
        t3Home: gatewayEnv.T3CODE_HOME,
        version: targetVer,
      });

      simulateFullDisk = true;
      const diskBlocked = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({ targetVersion: targetVer, dbPath }),
      }).then((r) => r.json() as Promise<{ type: string; reason?: string }>);
      expect(diskBlocked.type).toBe("update-rejected");
      expect(diskBlocked.reason).toContain("Not enough free disk space");
      simulateFullDisk = false;

      // 3. Accept & commit linked update
      const acceptReply = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({ targetVersion: targetVer, dbPath }),
      }).then((r) => r.json() as Promise<{ type: string; updateId?: string }>);
      expect(acceptReply.type).toBe("update-accepted");

      await waitUntil(async () => {
        if (supervisor.getState() !== "healthy") return false;
        const st = await supervisor.getStatus();
        return st.activeVersion === targetVer;
      }, 8_000);

      // Authoritative state lives inside T3GW_DATA_DIR/supervisor/service-state.json
      expect(await fileExists(authoritativeServiceStatePath(gatewayEnv.T3GW_DATA_DIR))).toBe(true);
      const persistedState = await readPersistedServiceState(
        gatewayEnv.T3CODE_HOME,
        gatewayEnv.T3GW_DATA_DIR,
      );
      expect(persistedState?.activeVersion).toBe(targetVer);
      expect(persistedState?.update?.status).toBe("committed");
      expect(configStore.get().releaseChannel).toBe("nightly");

      // 4. Manual /admin downgrade back to 0.1.13 clears update metadata cleanly so another Protocol 4 update works!
      await versionHub.installAndSwitchVersion({
        version: "0.1.13",
        createSnapshotBeforeSwitch: false,
      });
      expect((await supervisor.getStatus()).activeVersion).toBe("0.1.13");

      const secondAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({ targetVersion: targetVer, dbPath }),
      }).then((r) => r.json() as Promise<{ type: string }>);
      expect(secondAccept.type).toBe("update-accepted");

      await waitUntil(async () => {
        return supervisor.getState() === "healthy" && (await supervisor.getStatus()).activeVersion === targetVer;
      }, 8_000);

      await supervisor.stop();
      expect(await fileExists(serviceStopMarkerPath(gatewayEnv.T3CODE_HOME))).toBe(true);
    });

    it("rolls back on both trial crash AND preparedTimeout, preserving symlinked DBs and stop() recovery", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-p4-rollback-"));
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
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();

      const v13Slot = await writeMockT3Slot({
        t3Home: gatewayEnv.T3CODE_HOME,
        version: "0.1.13",
      });
      await fs.symlink(v13Slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

      // Use a symlinked database inside userdata (`statev2.sqlite -> sub/real.sqlite`) to verify symlink preservation
      const realDbPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "sub", "real.sqlite");
      const dbLinkPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite");
      await fs.mkdir(path.dirname(realDbPath), { recursive: true });
      await fs.writeFile(realDbPath, "PRISTINE_PRE_UPDATE_SQLITE_DB");
      await fs.symlink(realDbPath, dbLinkPath);

      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
        handoffDelayMs: 40,
        preparedTimeoutMs: 250,
        backupSpaceCheck: async () => undefined,
      });
      activeSupervisors.push(supervisor);
      const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
      const versionHub = new VersionHubService(gatewayEnv, configStore, supervisor, snapshotService);
      await versionHub.initRuntimeSlots();

      await supervisor.start();
      expect(await supervisor.waitForHealthy(8_000)).toBe(true);

      // 1. Trial crash rollback
      await writeMockT3Slot({
        t3Home: gatewayEnv.T3CODE_HOME,
        version: "0.1.15",
        mode: "mutate-db-and-crash",
      });

      const crashAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({ targetVersion: "0.1.15", dbPath: dbLinkPath }),
      }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
      expect(crashAccept.type).toBe("update-accepted");

      await waitUntil(async () => {
        const st = await readPersistedServiceState(
          gatewayEnv.T3CODE_HOME,
          gatewayEnv.T3GW_DATA_DIR,
        );
        return st?.update?.id === crashAccept.updateId && st.update.status === "rolled-back" && supervisor.getState() === "healthy";
      }, 8_000);

      expect((await fs.lstat(dbLinkPath)).isSymbolicLink()).toBe(true);
      expect(await fs.readFile(realDbPath, "utf8")).toBe("PRISTINE_PRE_UPDATE_SQLITE_DB");
      expect(await fileExists(`${realDbPath}-wal`)).toBe(false);

      // 2. Prepared timeout rollback (`hang-never-prepared` with 250ms timeout)
      await writeMockT3Slot({
        t3Home: gatewayEnv.T3CODE_HOME,
        version: "0.1.16",
        mode: "hang-never-prepared",
      });

      const timeoutAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
        method: "POST",
        body: JSON.stringify({ targetVersion: "0.1.16", dbPath: dbLinkPath }),
      }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
      expect(timeoutAccept.type).toBe("update-accepted");

      await waitUntil(async () => {
        const st = await readPersistedServiceState(
          gatewayEnv.T3CODE_HOME,
          gatewayEnv.T3GW_DATA_DIR,
        );
        return (
          st?.update?.id === timeoutAccept.updateId &&
          st.update.status === "rolled-back" &&
          st.update.reason === "prepared-timeout" &&
          supervisor.getState() === "healthy"
        );
      }, 8_000);
    });

    it(
      "stages full .deb, handles .deb failure cleanly, skips download when pre-cached, and resumes VNC Desktop only AFTER server is healthy",
      async () => {
        if (process.platform !== "linux" || !hasCommand("dpkg-deb")) return;

        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-p4-full-deb-"));
        tempDirs.push(tmp);
        const upstreamPort = await getEphemeralPort();
        const targetVer = "0.1.14-nightly.20261205.5700";
        const debArch = process.arch === "arm64" ? "arm64" : "amd64";
        const ymlName = process.arch === "arm64" ? "nightly-linux-arm64.yml" : "nightly-linux.yml";
        const debFileName = `T3-Code-${targetVer}-${debArch}.deb`;

        const debPkgRoot = path.join(tmp, "deb-pkg");
        const appRoot = path.join(debPkgRoot, "opt", "T3 Code (Nightly)");
        const binMjsDir = path.join(appRoot, "resources", "app.asar", "apps", "server", "dist");
        await fs.mkdir(path.join(debPkgRoot, "DEBIAN"), { recursive: true });
        await fs.mkdir(binMjsDir, { recursive: true });
        await fs.writeFile(
          path.join(debPkgRoot, "DEBIAN", "control"),
          `Package: t3-code-nightly\nVersion: ${targetVer}\nArchitecture: ${debArch}\nMaintainer: test\nDescription: Mock T3 Desktop deb\n`,
        );
        await fs.writeFile(
          path.join(appRoot, "t3-code-nightly"),
          `#!/bin/sh\nif [ "$ELECTRON_RUN_AS_NODE" = "1" ]; then exec "${process.execPath}" "$@"; fi\nexit 0\n`,
          { mode: 0o755 },
        );

        const tempSlot = await writeMockT3Slot({
          t3Home: path.join(tmp, "template"),
          version: targetVer,
        });
        const serverScriptBody = await fs.readFile(path.join(tempSlot, "t3"), "utf8");
        await fs.writeFile(
          path.join(binMjsDir, "bin.mjs"),
          `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\n${serverScriptBody.replace(/^#!.*\n/, "")}`,
          { mode: 0o644 },
        );

        const builtDebPath = path.join(tmp, debFileName);
        execFileSync("dpkg-deb", ["--root-owner-group", "--build", debPkgRoot, builtDebPath]);
        const debBytes = await fs.readFile(builtDebPath);
        const sha512 = crypto.createHash("sha512").update(debBytes).digest("base64");
        const ymlBody = [
          `version: ${targetVer}`,
          "files:",
          `  - url: ${debFileName}.blockmap`,
          "    sha512: DUMMY_BLOCKMAP_HASH==",
          "    size: 999",
          `  - url: ${debFileName}`,
          `    sha512: ${sha512}`,
          `    size: ${debBytes.length}`,
          `path: ${debFileName}`,
          `sha512: ${sha512}`,
          "",
        ].join("\n");

        let serveCorruptDeb = false;
        let debDownloadHits = 0;
        let sawTokenQuery = false;
        const mirrorSrv = http.createServer((req, res) => {
          const u = new URL(req.url ?? "/", "http://127.0.0.1");
          if (u.searchParams.get("token") === "signed-mirror-ok") {
            sawTokenQuery = true;
          }
          if (u.pathname.endsWith(`/${ymlName}`)) {
            res.writeHead(200, { "Content-Type": "text/yaml" });
            res.end(ymlBody);
            return;
          }
          if (u.pathname.endsWith(`/${debFileName}`)) {
            debDownloadHits += 1;
            const payload = serveCorruptDeb ? Buffer.alloc(debBytes.length, 0xff) : debBytes;
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(payload.length),
            });
            res.end(payload);
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((resolve) => mirrorSrv.listen(0, "127.0.0.1", resolve));
        activeHttpServers.push(mirrorSrv);
        const mirrorPort = (mirrorSrv.address() as { port: number }).port;

        const gatewayEnv = GatewayEnvSchema.parse({
          T3GW_VARIANT: "full",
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
        const configStore = new ConfigStore(gatewayEnv);
        await configStore.init();
        await configStore.update({
          releaseBaseUrl: `http://127.0.0.1:${mirrorPort}/releases?token=signed-mirror-ok`,
        });

        const v13Slot = await writeMockT3Slot({
          t3Home: gatewayEnv.T3CODE_HOME,
          version: "0.1.13",
          alsoWriteDebLauncher: true,
        });
        await fs.symlink(v13Slot, path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");

        const dbPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite");
        await fs.mkdir(path.dirname(dbPath), { recursive: true });
        await fs.writeFile(dbPath, "FULL_VARIANT_DB");

        let desktopState: "running" | "hibernated" = "running";
        let desktopStopCalls = 0;
        let desktopStartCalls = 0;
        let upstreamHealthyDuringDesktopStart = false;
        const mockDesktopSupervisor = {
          supported: true,
          getState: () => desktopState,
          stop: async () => {
            desktopStopCalls += 1;
            desktopState = "hibernated";
          },
          start: async () => {
            desktopStartCalls += 1;
            // Assert upstream server is ALREADY reachable on port 3773 when VNC Desktop starts!
            const probe = await fetch(`http://127.0.0.1:${upstreamPort}/.well-known/t3/environment`).catch(
              () => null,
            );
            upstreamHealthyDuringDesktopStart = Boolean(probe?.ok);
            desktopState = "running";
          },
          restart: async () => {
            desktopStopCalls += 1;
            desktopStartCalls += 1;
            desktopState = "running";
          },
        };

        const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore, {
          handoffDelayMs: 50,
          preparedTimeoutMs: 8_000,
          backupSpaceCheck: async () => undefined,
        });
        activeSupervisors.push(supervisor);
        const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);
        const versionHub = new VersionHubService(
          gatewayEnv,
          configStore,
          supervisor,
          snapshotService,
          mockDesktopSupervisor as never,
        );
        await versionHub.initRuntimeSlots();

        await supervisor.start();
        expect(await supervisor.waitForHealthy(8_000)).toBe(true);

        // Phase A: Corrupt .deb fails cleanly BEFORE stopping VNC Desktop, removes CLI-only slot, and reports `failed`
        serveCorruptDeb = true;
        await writeMockT3Slot({
          t3Home: gatewayEnv.T3CODE_HOME,
          version: targetVer,
          alsoWriteDebLauncher: false,
        });
        const failAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
          method: "POST",
          body: JSON.stringify({ targetVersion: targetVer, dbPath }),
        }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
        expect(failAccept.type).toBe("update-accepted");

        await waitUntil(async () => {
          const st = await readPersistedServiceState(
            gatewayEnv.T3CODE_HOME,
            gatewayEnv.T3GW_DATA_DIR,
          );
          return st?.update?.id === failAccept.updateId && st.update.status === "failed" && supervisor.getState() === "healthy";
        }, 10_000);
        expect(desktopStopCalls).toBe(0);
        expect(
          await fileExists(path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", targetVer)),
        ).toBe(false);

        // Phase B: Valid .deb succeeds, unpacks opt/, commits trial, and resumes VNC Desktop AFTER upstream is healthy
        serveCorruptDeb = false;
        debDownloadHits = 0;
        await writeMockT3Slot({
          t3Home: gatewayEnv.T3CODE_HOME,
          version: targetVer,
          alsoWriteDebLauncher: false,
        });

        const okAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
          method: "POST",
          body: JSON.stringify({ targetVersion: targetVer, dbPath }),
        }).then((r) => r.json() as Promise<{ type: string; updateId: string }>);
        expect(okAccept.type).toBe("update-accepted");

        await waitUntil(async () => {
          return (
            supervisor.getState() === "healthy" &&
            (await supervisor.getStatus()).activeVersion === targetVer &&
            desktopStartCalls === 1
          );
        }, 15_000);

        expect(sawTokenQuery).toBe(true);
        expect(debDownloadHits).toBe(1);
        expect(desktopStopCalls).toBe(1);
        expect(upstreamHealthyDuringDesktopStart).toBe(true);
        expect(desktopState).toBe("running");

        const finalTargetDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", targetVer);
        expect(await fileExists(path.join(finalTargetDir, "t3-server-launcher"))).toBe(true);
        expect(await fileExists(path.join(finalTargetDir, "t3"))).toBe(true);
        expect(
          await fileExists(path.join(finalTargetDir, "opt", "T3 Code (Nightly)", "t3-code-nightly")),
        ).toBe(true);

        // Phase C: Downgrade via /admin to 0.1.13, then trigger remote update to already-cached .deb -> ZERO downloads!
        await versionHub.installAndSwitchVersion({
          version: "0.1.13",
          createSnapshotBeforeSwitch: false,
        });
        debDownloadHits = 0;
        const cachedAccept = await fetch(`http://127.0.0.1:${upstreamPort}/__test/request-update`, {
          method: "POST",
          body: JSON.stringify({ targetVersion: targetVer, dbPath }),
        }).then((r) => r.json() as Promise<{ type: string }>);
        expect(cachedAccept.type).toBe("update-accepted");

        await waitUntil(async () => {
          return (
            supervisor.getState() === "healthy" &&
            (await supervisor.getStatus()).activeVersion === targetVer
          );
        }, 10_000);
        expect(debDownloadHits).toBe(0);
      },
      30_000,
    );
  });
});
