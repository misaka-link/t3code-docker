import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GATEWAY_API_PREFIX,
  GatewayEnvSchema,
  MISE_TOOL_CATALOG,
  SUITE_VERSION,
} from "@t3-docker/shared";
import { buildGatewayApp } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import {
  ProviderToolchainService,
  extractMiseToolKey,
} from "../src/providers/provider-service.js";
import { isSecureRequest } from "../src/routes/api-routes.js";
import { SseConnectionTracker } from "../src/routes/sse-stream.js";
import { GatewayAuthService } from "../src/security/auth-service.js";
import { buildCleanWorkerEnv } from "../src/security/env-sanitizer.js";
import {
  extractRuntimeSecrets,
  sanitizeLogLine,
  stripAnsiAndOsc,
} from "../src/security/log-sanitizer.js";
import { SnapshotService } from "../src/snapshots/snapshot-service.js";
import { LogRingBuffer } from "../src/supervisor/ring-buffer.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { OperationTaskManager } from "../src/tasks/operation-task-manager.js";
import { runWorkerCommand, runWorkerCommandStreaming } from "../src/utils/cli-runner.js";
import { VersionHubService } from "../src/versions/version-hub.js";

describe("v0.2.5 WebUI Streaming Tasks, Toolchain Fixes & Security Hardening", () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const fn = serversToClose.pop();
      if (fn) await fn().catch(() => undefined);
    }
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    tempDirs.length = 0;
  });

  async function buildTestFixture(opts?: { readonly maxSse?: number }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v025-"));
    tempDirs.push(tmp);
    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
      CODER_USER: "",
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    await fs.mkdir(gatewayEnv.CODER_HOME, { recursive: true });
    await fs.mkdir(gatewayEnv.T3GW_PROVIDERS_DIR, { recursive: true });

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
    await authService.init({ initialAuthToken: "super-secret-pass" });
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
    const sseTracker = new SseConnectionTracker(opts?.maxSse ?? 24);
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
      clientSyncService,
      taskManager,
      sseTracker,
    });
    serversToClose.push(async () => {
      await app.close();
    });
    const listenAddr = await app.listen({ host: "127.0.0.1", port: 0 });
    const issued = authService.issueSessionToken();

    return {
      tmp,
      gatewayEnv,
      configStore,
      authService,
      supervisor,
      desktopSupervisor,
      snapshotService,
      providerService,
      versionHub,
      taskManager,
      sseTracker,
      app,
      listenAddr,
      cookie: `t3gw_session=${issued.token}`,
      origin: listenAddr,
    };
  }

  describe("1. Log sanitization, ANSI/OSC stripping, CR folding & streaming decoder", () => {
    it("redacts proxy credentials, auth headers, signed query tokens, customVars secrets, and strips ANSI/OSC", async () => {
      expect(SUITE_VERSION).toBe("0.2.11");

      const dirty =
        "\x1b]8;;https://example.com\x07\x1b[32mFetching\x1b[0m http://alice:s3cr3tPass@proxy.local:8080 " +
        "url=https://mirror.local/pkg.tgz?X-Amz-Signature=deadbeef1234&token=abc999 " +
        "Authorization: Bearer tok_live_987654321 ghp_1234567890abcdef1234 MY_VAL=superSecretApiKey42";

      const cleaned = sanitizeLogLine(dirty, ["superSecretApiKey42", "s3cr3tPass"]);
      expect(cleaned).not.toContain("\x1b");
      expect(cleaned).not.toContain("s3cr3tPass");
      expect(cleaned).not.toContain("alice:s3cr3tPass");
      expect(cleaned).toContain("http://***:***@proxy.local:8080");
      expect(cleaned).not.toContain("deadbeef1234");
      expect(cleaned).not.toContain("abc999");
      expect(cleaned).not.toContain("tok_live_987654321");
      expect(cleaned).not.toContain("ghp_1234567890abcdef1234");
      expect(cleaned).not.toContain("superSecretApiKey42");

      // CR overwrite folding keeps only final visible progress frame
      expect(sanitizeLogLine("10% downloading\r50% downloading\r100% done")).toBe("100% done");
      // Line truncation cap
      const huge = "x".repeat(6000);
      const truncated = sanitizeLogLine(huge);
      expect(truncated.length).toBeLessThan(4200);
      expect(truncated).toContain("[truncated]");
      expect(stripAnsiAndOsc("\x1b]0;Window Title\x1b\\\x1b[31merr\x1b[0m")).toBe("err");

      // LogRingBuffer snapshotSince returns strictly newer entries without duplicates
      const buf = new LogRingBuffer(100);
      buf.push("stdout", "line-1\nline-2\nline-3");
      const all = buf.snapshot(10);
      expect(all).toHaveLength(3);
      const afterFirst = buf.snapshotSince(all[0]!.id, 10);
      expect(afterFirst.map((e) => e.line)).toEqual(["line-2", "line-3"]);
    });

    it("streams multi-byte UTF-8 chunks and normalizes carriage returns in runWorkerCommandStreaming", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-stream-"));
      tempDirs.push(tmp);
      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: tmp,
        CODER_HOME: tmp,
        CODER_USER: "",
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();

      const lines: Array<{ stream: string; line: string }> = [];
      const res = await runWorkerCommandStreaming({
        command: process.execPath,
        args: [
          "-e",
          // Split a 3-byte Chinese character across two Buffer writes + emit ANSI and CR progress
          "const b = Buffer.from('安装完成\\n', 'utf8'); process.stdout.write(b.subarray(0, 2)); setTimeout(() => { process.stdout.write(b.subarray(2)); process.stderr.write('\\x1b[33mstep1\\rstep2\\x1b[0m\\n'); }, 20);",
        ],
        gatewayEnv,
        workerEnv: configStore.get().workerEnv,
        cwd: tmp,
        onLine: (stream, line) => lines.push({ stream, line }),
      });

      expect(res.code).toBe(0);
      expect(lines.some((l) => l.stream === "stdout" && l.line === "安装完成")).toBe(true);
      expect(lines.some((l) => l.stream === "stderr" && l.line === "step2")).toBe(true);
    });
  });

  describe("2. Hardened SSE endpoints (headers, Last-Event-ID, 429 cap, revocation & fast shutdown)", () => {
    it("enforces auth, proxy headers, cross-site check, Last-Event-ID dedup, 429 cap, password revocation disconnect, and <1s app.close()", async () => {
      const fx = await buildTestFixture({ maxSse: 2 });

      // 401 unauthenticated
      const unauth = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/supervisor/logs?stream=1`);
      expect(unauth.status).toBe(401);

      // 403 cross-site Sec-Fetch-Site
      const crossSite = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/supervisor/logs?stream=1`,
        {
          headers: {
            Cookie: fx.cookie,
            "Sec-Fetch-Site": "cross-site",
          },
        },
      );
      expect(crossSite.status).toBe(403);

      // Push 2 log entries before connecting
      fx.supervisor.logs.push("system", "hello-before-1");
      fx.supervisor.logs.push("system", "hello-before-2");
      const snap = fx.supervisor.logs.snapshot(10);
      const firstId = snap[0]!.id;

      // Open stream #1 with Last-Event-ID = firstId -> must NOT replay hello-before-1
      const url = new URL(`${fx.listenAddr}${GATEWAY_API_PREFIX}/supervisor/logs?stream=1`);
      const openRawSse = (extraHeaders: Record<string, string> = {}) =>
        new Promise<{
          res: http.IncomingMessage;
          req: http.ClientRequest;
          chunks: string[];
          closedPromise: Promise<void>;
        }>((resolve, reject) => {
          const chunks: string[] = [];
          const req = http.get(
            {
              host: url.hostname,
              port: Number(url.port),
              path: url.pathname + url.search,
              headers: {
                Cookie: fx.cookie,
                ...extraHeaders,
              },
            },
            (res) => {
              const closedPromise = new Promise<void>((resClose) => {
                res.on("end", () => resClose());
                res.on("close", () => resClose());
              });
              res.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));
              resolve({ res, req, chunks, closedPromise });
            },
          );
          req.on("error", reject);
        });

      const s1 = await openRawSse({ "Last-Event-ID": String(firstId) });
      expect(s1.res.statusCode).toBe(200);
      expect(s1.res.headers["x-accel-buffering"]).toBe("no");
      expect(s1.res.headers["cache-control"]).toContain("no-transform");
      expect(s1.res.headers["content-type"]).toContain("text/event-stream");

      await new Promise((r) => setTimeout(r, 80));
      const text1 = s1.chunks.join("");
      expect(text1).not.toContain("hello-before-1");
      expect(text1).toContain("hello-before-2");

      // Open stream #2 (reaches maxSse=2)
      const s2 = await openRawSse();
      expect(s2.res.statusCode).toBe(200);
      expect(fx.sseTracker.size).toBe(2);

      // Stream #3 exceeds maxSse -> HTTP 429
      const overCap = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/supervisor/logs?stream=1`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(overCap.status).toBe(429);

      // Revoking all sessions via password update disconnects open SSE streams immediately!
      const pwdRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/settings`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          newPassword: "new-super-secret-pass",
          revokeAllSessions: true,
        }),
      });
      expect(pwdRes.status).toBe(200);
      await Promise.race([
        Promise.all([s1.closedPromise, s2.closedPromise]),
        new Promise((_, rej) => setTimeout(() => rej(new Error("SSE did not close on revoke")), 1500)),
      ]);
      expect(s1.chunks.join("")).toContain("event: unauthorized");
      expect(fx.sseTracker.size).toBe(0);

      // Verify app.close() completes in < 1s even while an active SSE connection is open
      const freshToken = fx.authService.issueSessionToken().token;
      const s3 = await openRawSse({ Cookie: `t3gw_session=${freshToken}` });
      expect(s3.res.statusCode).toBe(200);
      expect(fx.sseTracker.size).toBe(1);

      const closeStart = Date.now();
      await fx.app.close();
      expect(Date.now() - closeStart).toBeLessThan(1_000);
      expect(fx.sseTracker.size).toBe(0);
      s3.req.destroy();
    });
  });

  describe("3. Toolchain probe fixes, Rust persistence, async streaming package tasks & narrow workerEnv patch", () => {
    it("fixes go versionArgs, mise tool key stripping, and persists CARGO_HOME/RUSTUP_HOME in PATH", () => {
      const goTool = MISE_TOOL_CATALOG.find((t) => t.id === "go");
      expect(goTool?.versionArgs).toEqual(["version"]);

      expect(extractMiseToolKey("go@latest")).toBe("go");
      expect(extractMiseToolKey("gitlab:gitlab-org/cli@latest")).toBe("gitlab:gitlab-org/cli");
      expect(
        extractMiseToolKey(
          "forgejo:gitea/cli[api_url=https://gitea.com/api/v1,rename_exe=gt]@latest",
        ),
      ).toBe("forgejo:gitea/cli");

      const env = buildCleanWorkerEnv({
        gatewayEnv: GatewayEnvSchema.parse({ T3GW_PROVIDERS_DIR: "/data/providers" }),
        workerEnv: {
          environmentLabel: "",
          disableT3Telemetry: true,
          disableAntigravityTelemetry: true,
          httpProxy: "",
          httpsProxy: "",
          allProxy: "",
          noProxy: "localhost,127.0.0.1,::1",
          customVars: {},
        },
      });
      expect(env.CARGO_HOME).toBe("/data/providers/cargo");
      expect(env.RUSTUP_HOME).toBe("/data/providers/rustup");
      expect(env.MISE_CARGO_HOME).toBe("/data/providers/cargo");
      expect(env.MISE_RUSTUP_HOME).toBe("/data/providers/rustup");
      expect(env.PATH).toContain("/data/providers/cargo/bin");
    });

    it("streams async package tasks via /tasks/:id/stream, returns 409 with activeTaskId on conflict, and merges partial PUT /providers/env safely", async () => {
      const fx = await buildTestFixture();

      // Seed workerEnv with environmentLabel & customVars, then send narrow proxy-only patch
      await fx.configStore.update({
        workerEnv: {
          ...fx.configStore.get().workerEnv,
          environmentLabel: "My Production Box",
          customVars: { MY_KEEP_VAR: "keep-me" },
        },
      });

      const envPatchRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/providers/env`, {
        method: "PUT",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workerEnv: { httpProxy: "http://proxy.internal:7890" },
          restartServer: false,
        }),
      });
      expect(envPatchRes.status).toBe(200);
      const updatedEnv = fx.configStore.get().workerEnv;
      expect(updatedEnv.httpProxy).toBe("http://proxy.internal:7890");
      expect(updatedEnv.environmentLabel).toBe("My Production Box");
      expect(updatedEnv.customVars).toEqual({ MY_KEEP_VAR: "keep-me" });

      // Invalid non-npm agent returns HTTP 400 cleanly
      const badPkgRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/providers/packages`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind: "agent", id: "acpRegistry", action: "install", async: true }),
      });
      expect(badPkgRes.status).toBe(400);

      // Start an async task in the `packages` domain directly via taskManager, verify 409 conflict & SSE stream!
      const started = fx.taskManager.startTask({
        domain: "packages",
        action: "install:toolchain:go",
        title: "Install Go",
        target: { kind: "toolchain", id: "go", action: "install" },
        run: async (ctx) => {
          ctx.log("stdout", "downloading go from http://user:secret@proxy:8080");
          await new Promise((r) => setTimeout(r, 120));
          ctx.setProgress({ phase: "reshimming" });
          ctx.log("system", "reshim done");
          return { ok: true };
        },
      });

      // Concurrent POST /providers/packages returns HTTP 409 with activeTaskId
      const conflictRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/providers/packages`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind: "toolchain", id: "bun", action: "install", async: true }),
      });
      expect(conflictRes.status).toBe(409);
      const conflictBody = (await conflictRes.json()) as { code?: string; activeTaskId?: string };
      expect(conflictBody.code).toBe("TASK_CONFLICT");
      expect(conflictBody.activeTaskId).toBe(started.task.id);

      // Stream task SSE until server closes stream after `event: done`
      const streamRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(started.task.id)}/stream`,
        { headers: { Cookie: fx.cookie } },
      );
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers.get("x-accel-buffering")).toBe("no");
      const streamText = await streamRes.text();
      expect(streamText).toContain("event: log");
      expect(streamText).toContain("http://***:***@proxy:8080");
      expect(streamText).not.toContain("user:secret");
      expect(streamText).toContain("event: done");
      expect(streamText).toContain('"status":"succeeded"');
      await started.promise;
    });
  });

  describe("4. Snapshot path traversal guard, WAL-consistent SQLite backup, async tasks & cross-module 409", () => {
    it("blocks ../ traversal in deleteSnapshot, backs up WAL SQLite consistently, and runs async snapshot tasks", async () => {
      const fx = await buildTestFixture();

      // Path traversal rejected with 400
      const badDelRes = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots/${encodeURIComponent("..%2Fgateway")}`,
        {
          method: "DELETE",
          headers: { Cookie: fx.cookie, Origin: fx.origin },
        },
      );
      expect(badDelRes.status).toBe(400);
      await expect(fx.snapshotService.deleteSnapshot("../evil")).rejects.toThrow(
        /Invalid snapshot identifier/,
      );

      // Create a real WAL-mode SQLite DB in userdata/ and verify consistent backup preserves WAL rows
      const userdataDir = path.join(fx.gatewayEnv.T3CODE_HOME, "userdata");
      await fs.mkdir(userdataDir, { recursive: true });
      const dbPath = path.join(userdataDir, "state.sqlite");
      const initDb = await runWorkerCommand({
        command: "sqlite3",
        args: [
          dbPath,
          "PRAGMA journal_mode=WAL; CREATE TABLE notes(k TEXT PRIMARY KEY, v TEXT); INSERT INTO notes VALUES('k1','committed-in-wal');",
        ],
        gatewayEnv: fx.gatewayEnv,
        workerEnv: fx.configStore.get().workerEnv,
      }).catch(() => ({ code: 127, stdout: "", stderr: "" }));

      if (initDb.code === 0) {
        const destDb = path.join(fx.tmp, "consistent-copy.sqlite");
        await fx.snapshotService.backupSqliteConsistent(dbPath, destDb);
        const verify = await runWorkerCommand({
          command: "sqlite3",
          args: [destDb, "SELECT v FROM notes WHERE k='k1';"],
          gatewayEnv: fx.gatewayEnv,
          workerEnv: fx.configStore.get().workerEnv,
        });
        expect(verify.code).toBe(0);
        expect(verify.stdout.trim()).toBe("committed-in-wal");
      }

      // Async snapshot create returns HTTP 202 + streams to completion
      const createRes = await fetch(`${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots`, {
        method: "POST",
        headers: {
          Cookie: fx.cookie,
          Origin: fx.origin,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scope: "config", note: "async-snap-test", async: true }),
      });
      expect(createRes.status).toBe(202);
      const createBody = (await createRes.json()) as {
        accepted: boolean;
        task: { id: string };
      };
      expect(createBody.accepted).toBe(true);

      const snapStream = await fetch(
        `${fx.listenAddr}${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(createBody.task.id)}/stream`,
        { headers: { Cookie: fx.cookie } },
      );
      const snapSse = await snapStream.text();
      expect(snapSse).toContain("event: done");
      expect(snapSse).toContain('"status":"succeeded"');

      const listAfter = await fx.snapshotService.listSnapshots();
      expect(listAfter.some((s) => s.note === "async-snap-test")).toBe(true);
      const createdId = listAfter.find((s) => s.note === "async-snap-test")!.id;

      // Cross-module 409: reserve versionHub.switching and verify restoreSnapshot rejects with 409
      expect(fx.versionHub.tryReserveRemoteUpdate()).toBe(true);
      try {
        const restoreConflict = await fetch(
          `${fx.listenAddr}${GATEWAY_API_PREFIX}/snapshots/${encodeURIComponent(createdId)}/restore`,
          {
            method: "POST",
            headers: {
              Cookie: fx.cookie,
              Origin: fx.origin,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ scope: "config", async: true }),
          },
        );
        expect(restoreConflict.status).toBe(409);
      } finally {
        fx.versionHub.releaseRemoteUpdateReservation();
      }
    });
  });

  describe("5. ConfigStore write serialization & multi-hop isSecureRequest", () => {
    it("serializes concurrent ConfigStore.update() calls without losing fields and parses multi-hop X-Forwarded-Proto", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-cfg-"));
      tempDirs.push(tmp);
      const gatewayEnv = GatewayEnvSchema.parse({ T3GW_DATA_DIR: tmp });
      const store = new ConfigStore(gatewayEnv);
      await store.init();

      await Promise.all([
        store.update({ publicUrl: "https://a.example.com" }),
        store.update({ trustProxy: true }),
        store.update({ allowGuestSharing: true }),
        store.update({ allowPublicWebhooks: true }),
      ]);

      const cfg = store.get();
      expect(cfg.publicUrl).toBe("https://a.example.com");
      expect(cfg.trustProxy).toBe(true);
      expect(cfg.allowGuestSharing).toBe(true);
      expect(cfg.allowPublicWebhooks).toBe(true);

      const disk = JSON.parse(await fs.readFile(path.join(tmp, "gateway.config.json"), "utf8")) as {
        publicUrl: string;
        trustProxy: boolean;
        allowGuestSharing: boolean;
        allowPublicWebhooks: boolean;
      };
      expect(disk.publicUrl).toBe("https://a.example.com");
      expect(disk.trustProxy).toBe(true);
      expect(disk.allowGuestSharing).toBe(true);
      expect(disk.allowPublicWebhooks).toBe(true);

      // Multi-hop comma-separated and uppercase X-Forwarded-Proto (rightmost trusted proxy hop wins)
      const mkReq = (protoHeader: string | undefined, protocol = "http") =>
        ({
          headers: protoHeader ? { "x-forwarded-proto": protoHeader } : {},
          protocol,
          socket: { remoteAddress: "127.0.0.1" },
        }) as unknown as import("fastify").FastifyRequest;

      expect(isSecureRequest(mkReq("http, https"), true)).toBe(true);
      expect(isSecureRequest(mkReq("HTTPS"), true)).toBe(true);
      expect(isSecureRequest(mkReq("https, http"), true)).toBe(false);
      expect(isSecureRequest(mkReq("https"), false)).toBe(false);
      expect(isSecureRequest(mkReq(undefined, "https"), false)).toBe(true);
    });
  });
});
