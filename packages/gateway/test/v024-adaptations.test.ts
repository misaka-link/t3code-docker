import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_PROVIDER_CATALOG,
  CustomRoutePathSchema,
  GatewayEnvSchema,
  SUITE_VERSION,
} from "@t3-docker/shared";
import { buildGatewayApp, computeUpstreamT3ForwardedHeaders } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import {
  ProviderToolchainService,
  supportsAcpRegistry,
} from "../src/providers/provider-service.js";
import { GatewayAuthService } from "../src/security/auth-service.js";
import {
  SnapshotService,
  shouldExcludeUserdataEntry,
  shouldExcludeWorkflowsEntry,
} from "../src/snapshots/snapshot-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { VersionHubService } from "../src/versions/version-hub.js";

describe("v0.2.4 Adaptations for Upstream T3 Code v0.1.16", () => {
  const tempDirs: string[] = [];
  const serversToClose: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (serversToClose.length > 0) {
      const closeFn = serversToClose.pop();
      if (closeFn) {
        await closeFn().catch(() => undefined);
      }
    }
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    tempDirs.length = 0;
  });

  describe("Adaptation 1: Direct-route X-Forwarded-For & 95s keep-alive for 2 GiB attachments", () => {
    it("omits X-Forwarded-For for local Docker bridge requests to localhost while blocking Cloudflare and untrusted spoofs", () => {
      // 1. Docker host browser hitting http://localhost:3080 via Linux bridge (172.17.0.1) or Docker Desktop (192.168.65.1)
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "::ffff:172.17.0.1",
          headers: { host: "localhost:3080" },
          trustProxy: false,
        }),
      ).toEqual({
        xForwardedFor: null,
        xForwardedProto: "http",
        xForwardedHost: "localhost:3080",
      });

      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "192.168.65.1",
          headers: { host: "127.0.0.1:3080" },
          trustProxy: false,
        }).xForwardedFor,
      ).toBeNull();

      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "::1",
          headers: { host: "[::1]:3080" },
          trustProxy: false,
        }).xForwardedFor,
      ).toBeNull();

      // 2. cloudflared tunnel targeting http://localhost:3080 carries cf-ray -> NEVER normalized to direct loopback
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "172.17.0.1",
          headers: {
            host: "localhost:3080",
            "cf-ray": "8f1234567890abcd-SJC",
          },
          trustProxy: false,
        }).xForwardedFor,
      ).toBe("172.17.0.1");

      // 3. Untrusted external peer spoofing X-Forwarded-For: 127.0.0.1 and Host: localhost:3080
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "203.0.113.42",
          headers: {
            host: "localhost:3080",
            "x-forwarded-for": "127.0.0.1",
          },
          trustProxy: false,
        }).xForwardedFor,
      ).toBe("203.0.113.42");

      // 4. Direct Tailscale IPv4 (100.64.0.0/10) and IPv6 (fd7a:115c:a1e0::/48) peers keep their real Tailnet IPs
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "100.101.102.103",
          headers: { host: "devbox:3080" },
          trustProxy: false,
        }).xForwardedFor,
      ).toBe("100.101.102.103");

      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "fd7a:115c:a1e0::1234",
          headers: { host: "devbox:3080" },
          trustProxy: false,
        }).xForwardedFor,
      ).toBe("fd7a:115c:a1e0::1234");
    });

    it("preserves Tailscale Serve & Nginx rightmost forwarded IPs without appending Docker bridge NAT IP", () => {
      // 1. Tailscale Serve on host -> Docker bridge (172.17.0.1) with trustProxy=true
      const tsServe = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "::ffff:172.17.0.1",
        headers: {
          host: "devbox.tail1234.ts.net",
          "x-forwarded-for": "100.101.102.103",
          "x-forwarded-proto": "https",
        },
        trustProxy: true,
      });
      expect(tsServe).toEqual({
        xForwardedFor: "100.101.102.103",
        xForwardedProto: "https",
        xForwardedHost: "devbox.tail1234.ts.net",
      });

      // 2. Public Nginx where client spoofed 100.64.0.1 and Nginx appended real client IP 203.0.113.55
      const nginx = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "172.17.0.1",
        headers: {
          host: "t3.example.com",
          "x-forwarded-for": "100.64.0.1, 203.0.113.55",
          "x-forwarded-proto": "https",
        },
        trustProxy: true,
      });
      expect(nginx.xForwardedFor).toBe("100.64.0.1, 203.0.113.55");
      expect(nginx.xForwardedFor?.split(",").at(-1)?.trim()).toBe("203.0.113.55");

      // 3. Trailing malformed X-Forwarded-For token is rejected so attacker's leftmost 127.0.0.1 is never promoted,
      // AND it never falls through to client-supplied X-Real-IP or X-Forwarded-Host: localhost!
      const malformed = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "172.17.0.1",
        headers: {
          host: "t3.example.com",
          "x-forwarded-for": "127.0.0.1, invalid-token",
          "x-real-ip": "100.64.0.1",
          "x-forwarded-host": "localhost",
        },
        trustProxy: true,
      });
      expect(malformed.xForwardedFor).toBe("172.17.0.1");

      // 4. --network=host reverse proxy on 127.0.0.1 forwarding non-loopback Host never leaks 127.0.0.1
      const hostNetProxy = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "t3.example.com",
        },
        trustProxy: false,
      });
      expect(hostNetProxy.xForwardedFor).toBe("0.0.0.0");

      const cfHostNet = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "127.0.0.1",
        headers: {
          host: "localhost:3080",
          "cf-connecting-ip": "198.51.100.24",
        },
        trustProxy: false,
      });
      expect(cfHostNet.xForwardedFor).toBe("198.51.100.24");

      // 5. IPv4:port, [IPv6]:port, WebSocket X-Forwarded-Proto: wss, and malformed [::1]garbage Host
      const envoyPort = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "172.17.0.1",
        headers: {
          host: "t3.example.com",
          "x-forwarded-for": "203.0.113.42:54321, [fd7a:115c:a1e0::9]:443",
          "x-forwarded-proto": "wss",
        },
        trustProxy: true,
      });
      expect(envoyPort.xForwardedFor).toBe("203.0.113.42, fd7a:115c:a1e0::9");
      expect(envoyPort.xForwardedProto).toBe("https");

      const badBracketHost = computeUpstreamT3ForwardedHeaders({
        remoteAddress: "172.17.0.1",
        headers: {
          host: "[::1]evil.example.com",
        },
        trustProxy: false,
      });
      expect(badBracketHost.xForwardedFor).toBe("172.17.0.1");
    });

    it("configures 95s keep-alive / 100s headers timeout and forwards clean headers end-to-end via buildGatewayApp", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-proxy-v024-"));
      tempDirs.push(tmp);

      let capturedHeaders: http.IncomingHttpHeaders = {};
      let capturedWsHeaders: http.IncomingHttpHeaders = {};
      const mockUpstream = http.createServer((req, res) => {
        capturedHeaders = req.headers;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      mockUpstream.on("upgrade", (req, socket) => {
        capturedWsHeaders = req.headers;
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
        socket.end();
      });
      await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
      serversToClose.push(
        () => new Promise<void>((resolve) => mockUpstream.close(() => resolve())),
      );
      const upstreamPort = (mockUpstream.address() as AddressInfo).port;

      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
        CODER_USER: "",
        T3_UPSTREAM_PORT: upstreamPort,
      });
      await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });

      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
      await authService.init({ initialAuthToken: "secret-pass" });
      const authBridge = new T3AuthBridge(gatewayEnv, configStore);
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
      const snapshotService = new SnapshotService(
        gatewayEnv,
        configStore,
        supervisor,
        desktopSupervisor,
      );
      const providerService = new ProviderToolchainService(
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
      const clientSyncService = new ClientSyncService(
        gatewayEnv,
        configStore,
        supervisor,
        desktopSupervisor,
      );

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
      });
      serversToClose.push(async () => {
        await app.close();
      });

      expect(app.server.keepAliveTimeout).toBe(95_000);
      expect(app.server.headersTimeout).toBe(100_000);

      const listenAddr = await app.listen({ host: "127.0.0.1", port: 0 });
      const { token } = authService.issueSessionToken();

      // Localhost request: t3gw_session & spoofed Forwarded are stripped, and X-Forwarded-For is omitted
      const res1 = await fetch(`${listenAddr}/api/attachments/test-upload`, {
        method: "POST",
        headers: {
          Cookie: `t3gw_session=${token}; t3_session_abc=keepme`,
          Forwarded: "for=8.8.8.8",
          "X-Forwarded-For": "8.8.8.8",
        },
        body: "payload",
      });
      expect(res1.status).toBe(200);
      expect(capturedHeaders.cookie).toBe("t3_session_abc=keepme");
      expect(capturedHeaders.forwarded).toBeUndefined();
      expect(capturedHeaders["x-forwarded-for"]).toBeUndefined();

      // Enable trustProxy and simulate Tailscale Serve forwarding 100.101.102.103
      await configStore.update({ trustProxy: true });
      const res2 = await fetch(`${listenAddr}/api/attachments/test-upload`, {
        method: "POST",
        headers: {
          Cookie: `t3gw_session=${token}; t3_session_abc=keepme`,
          "X-Forwarded-For": "100.101.102.103",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-Host": "mybox.tailnet.ts.net",
        },
        body: "payload",
      });
      expect(res2.status).toBe(200);
      expect(capturedHeaders["x-forwarded-for"]).toBe("100.101.102.103");
      expect(capturedHeaders["x-forwarded-proto"]).toBe("https");
      expect(capturedHeaders["x-forwarded-host"]).toBe("mybox.tailnet.ts.net");

      // WebSocket upgrade (`proxyReqWs`) also strips t3gw_session, normalizes wss -> https, and preserves Tailscale IP
      const gwUrl = new URL(listenAddr);
      await new Promise<void>((resolve, reject) => {
        const wsReq = http.request({
          host: gwUrl.hostname,
          port: Number(gwUrl.port),
          path: "/ws",
          headers: {
            Connection: "Upgrade",
            Upgrade: "websocket",
            "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
            "Sec-WebSocket-Version": "13",
            Origin: `http://${gwUrl.host}`,
            Cookie: `t3gw_session=${token}; t3_session_abc=wskeep`,
            "X-Forwarded-For": "100.101.102.103:51234",
            "X-Forwarded-Proto": "wss",
          },
        });
        wsReq.on("upgrade", (_res, socket) => {
          socket.destroy();
          resolve();
        });
        wsReq.on("error", reject);
        wsReq.end();
      });
      expect(capturedWsHeaders.cookie).toBe("t3_session_abc=wskeep");
      expect(capturedWsHeaders["x-forwarded-for"]).toBe("100.101.102.103");
      expect(capturedWsHeaders["x-forwarded-proto"]).toBe("https");
    });
  });

  describe("Adaptation 2: Built-in ACP Registry provider detection", () => {
    it("gates ACP Registry on T3 Code >= 0.1.16 and counts valid npm/uv receipts and binary installs", async () => {
      expect(SUITE_VERSION).toMatch(/^\d+\.\d+\.\d+/);
      expect(AGENT_PROVIDER_CATALOG.some((p) => p.id === "acpRegistry")).toBe(true);

      expect(supportsAcpRegistry("0.1.15")).toBe(false);
      expect(supportsAcpRegistry("v0.1.15")).toBe(false);
      expect(supportsAcpRegistry("0.1.16")).toBe(true);
      expect(supportsAcpRegistry("0.1.16-nightly.20261212.6106")).toBe(true);
      expect(supportsAcpRegistry("0.2.0")).toBe(true);

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-acp-v024-"));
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
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const providerService = new ProviderToolchainService(gatewayEnv, configStore, supervisor);

      // Version < 0.1.16 returns null
      expect(await providerService.probeAcpRegistryStatus("0.1.15")).toBeNull();
      // Version >= 0.1.16 with 0 agents returns "built-in (npm + uv)"
      expect(await providerService.probeAcpRegistryStatus("0.1.16")).toBe("built-in (npm + uv)");

      // Add 1 npx receipt ("kimi") inside tools + 1 binary install ("github-copilot") + reserved "codex" + out-of-tree receipt
      const kimiBinDir = path.join(gatewayEnv.T3CODE_HOME, "tools", "kimi", "0.9.0", "npm", "bin");
      await fs.mkdir(kimiBinDir, { recursive: true });
      const kimiExe = path.join(kimiBinDir, "kimi-acp");
      await fs.writeFile(kimiExe, "#!/bin/sh\n", { mode: 0o755 });

      const receiptsDir = path.join(
        gatewayEnv.T3CODE_HOME,
        "caches",
        "acp-registry",
        "package-installs",
      );
      await fs.mkdir(receiptsDir, { recursive: true });
      await fs.writeFile(
        path.join(receiptsDir, "kimi.json"),
        JSON.stringify({
          agentId: "kimi",
          agentVersion: "0.9.0",
          distribution: "npx",
          executablePath: kimiExe,
        }),
      );
      await fs.writeFile(
        path.join(receiptsDir, "escaped.json"),
        JSON.stringify({
          agentId: "escaped-agent",
          executablePath: "/bin/sh",
        }),
      );

      expect(await providerService.probeAcpRegistryStatus("0.1.16")).toBe("built-in (1 agent)");

      const copilotDir = path.join(
        gatewayEnv.T3CODE_HOME,
        "tools",
        "github-copilot",
        "1.2.0",
        "linux-x86_64",
      );
      await fs.mkdir(copilotDir, { recursive: true });
      await fs.writeFile(path.join(copilotDir, "copilot-agent"), "#!/bin/sh\n", { mode: 0o755 });

      // Non-ACP reserved tool directories must never be counted as ACP Registry agents
      await fs.mkdir(
        path.join(gatewayEnv.T3CODE_HOME, "tools", "codex", "0.100.0", "linux-x86_64"),
        { recursive: true },
      );

      expect(await providerService.probeAcpRegistryStatus("0.1.16")).toBe("built-in (2 agents)");

      // Managed non-npm `acpRegistry` cleanly rejects mutatePackage without wedging busyTask
      await expect(
        providerService.mutatePackage({ kind: "agent", id: "acpRegistry", action: "install" }),
      ).rejects.toThrow(/Unsupported or non-npm agent package/);
      expect((await providerService.getOverview()).busyTask).toBeNull();
    });
  });

  describe("Adaptation 3: Snapshot exclusion of speech/cleanup & backup/restore of $T3CODE_HOME/workflows", () => {
    it("excludes HexCleanupTagger ONNX models while backing up and restoring user workflows", async () => {
      expect(
        shouldExcludeUserdataEntry(
          "speech/cleanup/tagger-3/cleanup_tagger_v3.int8.onnx",
          "full",
        ),
      ).toBe(true);
      expect(
        shouldExcludeUserdataEntry("antigravity-tmp/acp-registry/run-1/tmp.bin", "full"),
      ).toBe(true);
      expect(
        shouldExcludeUserdataEntry("antigravity-tmp.old-123/stale.bin", "full"),
      ).toBe(true);
      expect(shouldExcludeWorkflowsEntry("daily-triage/workflow.py")).toBe(false);
      expect(shouldExcludeWorkflowsEntry("daily-triage/.venv/bin/python")).toBe(true);
      expect(shouldExcludeWorkflowsEntry("daily-triage/node_modules/pkg/index.js")).toBe(true);

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-snap-v024-"));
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

      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);

      const userdataDir = path.join(gatewayEnv.T3CODE_HOME, "userdata");
      const cleanupModelPath = path.join(
        userdataDir,
        "speech",
        "cleanup",
        "tagger-3",
        "cleanup_tagger_v3.int8.onnx",
      );
      await fs.mkdir(path.dirname(cleanupModelPath), { recursive: true });
      await fs.writeFile(cleanupModelPath, "onnx-weights");
      await fs.writeFile(path.join(userdataDir, "settings.json"), '{"theme":"dark"}\n');

      const workflowsDir = path.join(gatewayEnv.T3CODE_HOME, "workflows");
      const wfScript = path.join(workflowsDir, "pr-review", "workflow.py");
      const wfVenvFile = path.join(workflowsDir, "pr-review", ".venv", "pyvenv.cfg");
      await fs.mkdir(path.dirname(wfVenvFile), { recursive: true });
      await fs.writeFile(wfScript, "#!/usr/bin/env python3\nprint('v1')\n", { mode: 0o755 });
      await fs.writeFile(wfVenvFile, "home = /usr/bin\n");

      const snap = await snapshotService.createSnapshot({ scope: "config", note: "v024-wf" });
      const archivePath = await snapshotService.resolveExportPath(snap.id);
      expect(archivePath).not.toBeNull();

      const archiveEntries: string[] = [];
      await tar.t({
        file: archivePath!,
        onReadEntry: (entry) => {
          archiveEntries.push(entry.path);
        },
      });
      expect(archiveEntries).toContain("workflows/pr-review/workflow.py");
      expect(archiveEntries.some((p) => p.includes(".venv"))).toBe(false);
      expect(archiveEntries.some((p) => p.includes("speech/cleanup"))).toBe(false);

      // Mutate workflow, replace a workflow file path with a directory containing `.venv`, add stale file, and restore
      await fs.rm(wfScript, { force: true });
      await fs.mkdir(path.join(wfScript, ".venv"), { recursive: true });
      await fs.writeFile(path.join(wfScript, ".venv", "collision"), "x");
      const staleWorkflow = path.join(workflowsDir, "added-later.py");
      await fs.writeFile(staleWorkflow, "print('stale')\n");

      await snapshotService.restoreSnapshot(snap.id, "config");

      expect(await fs.readFile(wfScript, "utf8")).toBe("#!/usr/bin/env python3\nprint('v1')\n");
      if (process.platform !== "win32") {
        expect((await fs.stat(wfScript)).mode & 0o111).not.toBe(0);
      }
      await expect(fs.access(staleWorkflow)).rejects.toThrow();
      // Excluded .venv and speech/cleanup model on disk remain intact
      expect(await fs.readFile(wfVenvFile, "utf8")).toBe("home = /usr/bin\n");
      expect(await fs.readFile(cleanupModelPath, "utf8")).toBe("onnx-weights");

      // Backwards-compatibility: importing & restoring a pre-v0.2.4 archive without `workflows/` preserves live workflows
      const legacyStage = path.join(tmp, "legacy-stage");
      await fs.mkdir(path.join(legacyStage, "gateway"), { recursive: true });
      await fs.mkdir(path.join(legacyStage, "userdata"), { recursive: true });
      await fs.writeFile(
        path.join(legacyStage, "manifest.json"),
        JSON.stringify({
          formatVersion: 1,
          id: "snap-legacy-v023",
          scope: "config",
          note: "legacy-no-workflows",
          createdAt: "2026-12-08T00:00:00.000Z",
          suiteVersion: "0.2.3",
          t3Version: "0.1.15",
        }),
      );
      await fs.writeFile(
        path.join(legacyStage, "userdata", "settings.json"),
        '{"theme":"light"}\n',
      );
      const legacyTarPath = path.join(tmp, "legacy.tar.gz");
      await tar.c(
        { gzip: true, file: legacyTarPath, cwd: legacyStage, portable: true },
        ["manifest.json", "gateway", "userdata"],
      );
      const importedLegacy = await snapshotService.importSnapshot(
        await fs.readFile(legacyTarPath),
        "legacy.tar.gz",
      );
      await snapshotService.restoreSnapshot(importedLegacy.id, "config");
      expect(await fs.readFile(wfScript, "utf8")).toBe("#!/usr/bin/env python3\nprint('v1')\n");
      expect(await fs.readFile(path.join(userdataDir, "settings.json"), "utf8")).toBe(
        '{"theme":"light"}\n',
      );
    });
  });

  describe("Adaptation 4 & 5: Reserved v0.1.16 WebUI routes & new ClientSyncService keys", () => {
    it("blocks custom adminPath/vncPath collisions with v0.1.16 routes while allowing /admin and /vnc", () => {
      for (const reserved of [
        "/threads",
        "/threads/sub",
        "/projects",
        "/workflows",
        "/connect",
        "/connect-agent",
        "/approve-agent",
        "/welcome",
        "/issues",
        "/pull-requests",
        "/usage",
        "/draft",
        "/linked",
        "/new",
      ]) {
        expect(CustomRoutePathSchema.safeParse(reserved).success).toBe(false);
      }
      expect(CustomRoutePathSchema.safeParse("/admin").success).toBe(true);
      expect(CustomRoutePathSchema.safeParse("/vnc").success).toBe(true);
      expect(CustomRoutePathSchema.safeParse("/ops-console").success).toBe(true);
    });

    it("syncs new v0.1.16 localStorage keys and rejects unapproved keys", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-sync-v024-"));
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
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const authBridge = new T3AuthBridge(gatewayEnv, configStore);
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
      const syncService = new ClientSyncService(
        gatewayEnv,
        configStore,
        supervisor,
        desktopSupervisor,
      );

      const state = await syncService.pushFromBrowser({
        webExtras: {
          "t3code:terminal-state:v1": '{"height":280}',
          "t3code:thread-search-history:v1": '["fix proxy"]',
          "t3code:worktree-repository-choices:v1": '{"proj":"main"}',
          "t3code:closed-views:v2": "[]",
          "t3code:unapproved-secret-key": "blocked",
        },
      });

      expect(state.webExtras["t3code:terminal-state:v1"]).toBe('{"height":280}');
      expect(state.webExtras["t3code:thread-search-history:v1"]).toBe('["fix proxy"]');
      expect(state.webExtras["t3code:worktree-repository-choices:v1"]).toBe('{"proj":"main"}');
      expect(state.webExtras["t3code:closed-views:v2"]).toBe("[]");
      expect(state.webExtras["t3code:unapproved-secret-key"]).toBeUndefined();
    });
  });
});
