import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as tar from "tar";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayEnvSchema } from "@t3-docker/shared";
import { buildGatewayApp, isPublicPassthroughPath } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import {
  GATEWAY_SESSION_COOKIE,
  GatewayAuthService,
  extractUpstreamT3SessionCookies,
  stripGatewaySessionCookie,
} from "../src/security/auth-service.js";
import {
  SnapshotService,
  shouldExcludeUserdataEntry,
} from "../src/snapshots/snapshot-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { VersionHubService } from "../src/versions/version-hub.js";

const tempDirs: string[] = [];
const activeServers: http.Server[] = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Upstream T3 Code dev/nightly adaptations (v0.2.1)", () => {
  describe("Public passthrough gate & cookie isolation", () => {
    it("strictly validates webhook and guest paths and blocks traversal, fragments, encoded slashes, and double-encoding", () => {
      const bothOff = { allowPublicWebhooks: false, allowGuestSharing: false };
      const webhooksOn = { allowPublicWebhooks: true, allowGuestSharing: false };
      const guestOn = { allowPublicWebhooks: false, allowGuestSharing: true };

      expect(isPublicPassthroughPath("/api/hooks/hook123/secretTok", bothOff, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/guest/session", bothOff, "GET")).toBe(false);

      // Webhooks: exact 2 non-empty segments, no trailing/double slash, no encoded delimiters
      expect(isPublicPassthroughPath("/api/hooks/hook123/secretTok", webhooksOn, "POST")).toBe(true);
      expect(isPublicPassthroughPath("/api/hooks/hook123/secretTok", webhooksOn, "DELETE")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/onlyone", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/a/b/extra", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/a/b/", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks//a//b", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/id/tok%2Fextra", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/a/..#", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/../auth/session", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/%2e%2e/secret", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/%252e%252e/secret", webhooksOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/hooks/a\\b/c", webhooksOn, "POST")).toBe(false);

      // Guest sharing: requires non-empty subpath, allows read-only /assets/*, blocks bare prefixes & traversal
      expect(isPublicPassthroughPath("/api/guest", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/guest", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/share", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/api/guest/session", guestOn, "GET")).toBe(true);
      expect(isPublicPassthroughPath("/api/guest/stream", guestOn, "GET")).toBe(true);
      expect(isPublicPassthroughPath("/guest/abc123", guestOn, "GET")).toBe(true);
      expect(isPublicPassthroughPath("/share/abc123", guestOn, "GET")).toBe(true);
      expect(isPublicPassthroughPath("/assets/app-123.js", guestOn, "GET")).toBe(true);
      expect(isPublicPassthroughPath("/assets/app-123.js", guestOn, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/api/auth/session", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/_t3gw/api/v1/bootstrap", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/guest/..#", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/guest/..%2fadmin", guestOn, "GET")).toBe(false);
      expect(isPublicPassthroughPath("/api/guest/%252e%252e/auth/session", guestOn, "GET")).toBe(false);
    });

    it("strips t3gw_session from upstream cookies and allowlists only t3_session* for Connect APIs", () => {
      const mixed = `${GATEWAY_SESSION_COOKIE}=secret-admin-tok; t3_session_3773_abc=native-tok; other=1`;
      expect(stripGatewaySessionCookie(mixed)).toBe("t3_session_3773_abc=native-tok; other=1");
      expect(stripGatewaySessionCookie(`${GATEWAY_SESSION_COOKIE}=only-admin`)).toBeUndefined();
      expect(extractUpstreamT3SessionCookies(mixed, "t3_session_3773_abc")).toBe(
        "t3_session_3773_abc=native-tok",
      );
      expect(extractUpstreamT3SessionCookies(`${GATEWAY_SESSION_COOKIE}=secret; foo=bar`)).toBeUndefined();
    });

    it("enforces setup gate, strips t3gw_session when proxying, and proxies enabled webhook/guest routes", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-pass-"));
      tempDirs.push(tmp);

      const received: Array<{ url: string; cookie: string | undefined }> = [];
      const mockUpstream = http.createServer((req, res) => {
        received.push({ url: req.url ?? "", cookie: req.headers.cookie });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ proxied: req.url }));
      });
      await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
      activeServers.push(mockUpstream);
      const upstreamPort = (mockUpstream.address() as { port: number }).port;

      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_VARIANT: "headless",
        T3_UPSTREAM_PORT: upstreamPort,
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "home"),
        ALLOW_PUBLIC_WEBHOOKS: "1",
        ALLOW_GUEST_SHARING: "1",
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
      await authService.init({});
      const authBridge = new T3AuthBridge(gatewayEnv, configStore);
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const desktopSupervisor = new DesktopSupervisor(gatewayEnv, configStore, authBridge);
      const providerService = new ProviderToolchainService(
        gatewayEnv,
        configStore,
        supervisor,
        desktopSupervisor,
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
      });

      try {
        // 1. Before initial setup completes, even enabled passthrough routes MUST stay blocked
        const preSetupRes = await app.inject({
          method: "POST",
          url: "/api/hooks/hook1/tok1",
        });
        expect(preSetupRes.statusCode).toBe(401);

        // 2. Complete initial setup
        await authService.setPassword("strong-secret-pass", false);

        // 3. Unauthenticated regular API stays blocked
        const blockedApi = await app.inject({ method: "GET", url: "/api/projects" });
        expect(blockedApi.statusCode).toBe(401);

        // 4. Listen on ephemeral port to verify full http-proxy streaming & cookie stripping
        const addr = await app.listen({ port: 0, host: "127.0.0.1" });
        const hookRes = await fetch(`${addr}/api/hooks/hook1/tok1`, { method: "POST" });
        expect(hookRes.status).toBe(200);
        expect(await hookRes.json()).toEqual({ proxied: "/api/hooks/hook1/tok1" });

        const guestRes = await fetch(`${addr}/api/guest/session?share=abc`, {
          headers: {
            cookie: `${GATEWAY_SESSION_COOKIE}=leaked-attempt; t3_session_abc=leaked-admin; t3_guest_tok=ok`,
          },
        });
        expect(guestRes.status).toBe(200);
        expect(await guestRes.json()).toEqual({ proxied: "/api/guest/session?share=abc" });

        expect(received[0]?.url).toBe("/api/hooks/hook1/tok1");
        expect(received[1]?.url).toBe("/api/guest/session?share=abc");
        expect(received[1]?.cookie).toBe("t3_guest_tok=ok");
        expect(received[1]?.cookie).not.toContain(GATEWAY_SESSION_COOKIE);
        expect(received[1]?.cookie).not.toContain("t3_session_abc");
      } finally {
        await app.close();
      }
    });
  });

  describe("Snapshot exclusions & non-destructive restore for caches, speech models & managed runtimes", () => {
    it("excludes rebuildable caches on backup and preserves live excluded directories across both full and config restores", async () => {
      expect(shouldExcludeUserdataEntry("speech/models/whisper.onnx", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("worktrees/repo-1/file.ts", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("worktree-checkouts/abc", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("provider-status-cache/npm", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("state.sqlite-journal", "full")).toBe(true);
      expect(
        shouldExcludeUserdataEntry(
          "providers/antigravity/default/antigravity-acp/versions/1.0/antigravity",
          "full",
        ),
      ).toBe(true);
      expect(
        shouldExcludeUserdataEntry(
          "providers/antigravity/default/antigravity-acp/active.json",
          "full",
        ),
      ).toBe(true);
      expect(
        shouldExcludeUserdataEntry(
          "providers/antigravity/default/antigravity-cli/settings.json",
          "full",
        ),
      ).toBe(false);
      expect(shouldExcludeUserdataEntry("attachments/img.png", "full")).toBe(false);
      expect(shouldExcludeUserdataEntry("attachments/img.png", "config")).toBe(true);
      expect(shouldExcludeUserdataEntry("speech/custom.json", "config")).toBe(true);

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-snap-"));
      tempDirs.push(tmp);

      const t3Home = path.join(tmp, "t3");
      const userdata = path.join(t3Home, "userdata");
      await fs.mkdir(path.join(userdata, "speech", "models"), { recursive: true });
      await fs.mkdir(path.join(userdata, "worktrees", "wt1"), { recursive: true });
      await fs.mkdir(path.join(userdata, "provider-status-cache"), { recursive: true });
      await fs.mkdir(
        path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "versions", "1.2.3"),
        { recursive: true },
      );
      await fs.mkdir(
        path.join(userdata, "providers", "antigravity", "default", "antigravity-cli"),
        { recursive: true },
      );
      await fs.mkdir(path.join(userdata, "attachments"), { recursive: true });

      await fs.writeFile(path.join(userdata, "settings.json"), '{"v":"snap-v1"}\n');
      await fs.writeFile(path.join(userdata, "speech", "custom.json"), '{"words":["t3"]}\n');
      await fs.writeFile(path.join(userdata, "speech", "models", "big.onnx"), "LIVE_ONNX_MODEL");
      await fs.writeFile(path.join(userdata, "worktrees", "wt1", "a.txt"), "LIVE_WORKTREE");
      await fs.writeFile(path.join(userdata, "provider-status-cache", "cache.json"), '{"live":1}');
      await fs.writeFile(
        path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "active.json"),
        '{"releaseId":"1.2.3"}',
      );
      await fs.writeFile(
        path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "versions", "1.2.3", "antigravity"),
        "LIVE_AGY_BIN",
      );
      await fs.writeFile(
        path.join(userdata, "providers", "antigravity", "default", "antigravity-cli", "settings.json"),
        '{"showFeedbackSurvey":false}\n',
      );
      await fs.writeFile(path.join(userdata, "attachments", "photo.png"), "SNAP_PNG");
      // Also create a symlink inside providers/ to confirm stageUserdata skips symlinks cleanly
      await fs.symlink(
        path.join(userdata, "settings.json"),
        path.join(userdata, "providers", "dangling-link.json"),
      );

      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_VARIANT: "headless",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: t3Home,
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        CODER_HOME: path.join(tmp, "home"),
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const snapshotService = new SnapshotService(gatewayEnv, configStore, supervisor);

      const fullSnap = await snapshotService.createSnapshot({ scope: "full", note: "full test" });
      const fullPaths: string[] = [];
      await tar.t({
        file: path.join(gatewayEnv.T3GW_SNAPSHOTS_DIR, fullSnap.filename),
        onReadEntry: (e) => fullPaths.push(e.path),
      });
      expect(fullPaths.some((p) => p.endsWith("userdata/settings.json"))).toBe(true);
      expect(fullPaths.some((p) => p.endsWith("antigravity-cli/settings.json"))).toBe(true);
      expect(fullPaths.some((p) => p.endsWith("attachments/photo.png"))).toBe(true);
      expect(fullPaths.some((p) => p.includes("speech/models"))).toBe(false);
      expect(fullPaths.some((p) => p.includes("worktrees"))).toBe(false);
      expect(fullPaths.some((p) => p.includes("provider-status-cache"))).toBe(false);
      expect(fullPaths.some((p) => p.includes("antigravity-acp/versions"))).toBe(false);
      expect(fullPaths.some((p) => p.includes("antigravity-acp/active.json"))).toBe(false);
      expect(fullPaths.some((p) => p.includes("dangling-link.json"))).toBe(false);

      // Mutate live files before testing restores
      await fs.writeFile(path.join(userdata, "settings.json"), '{"v":"live-mutated"}\n');
      await fs.writeFile(path.join(userdata, "attachments", "photo.png"), "LIVE_NEW_PNG");

      // 1. Restore full snapshot in "config" mode -> restores settings.json, preserves live attachments & all excluded caches!
      await snapshotService.restoreSnapshot(fullSnap.id, "config");
      expect(await fs.readFile(path.join(userdata, "settings.json"), "utf8")).toBe('{"v":"snap-v1"}\n');
      expect(await fs.readFile(path.join(userdata, "attachments", "photo.png"), "utf8")).toBe("LIVE_NEW_PNG");
      expect(await fs.readFile(path.join(userdata, "speech", "models", "big.onnx"), "utf8")).toBe("LIVE_ONNX_MODEL");
      expect(
        await fs.readFile(
          path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "versions", "1.2.3", "antigravity"),
          "utf8",
        ),
      ).toBe("LIVE_AGY_BIN");

      // 2. Restore full snapshot in "full" mode -> restores attachments too, STILL preserves live speech/models, worktrees & antigravity-acp/versions!
      await snapshotService.restoreSnapshot(fullSnap.id, "full");
      expect(await fs.readFile(path.join(userdata, "attachments", "photo.png"), "utf8")).toBe("SNAP_PNG");
      expect(await fs.readFile(path.join(userdata, "speech", "models", "big.onnx"), "utf8")).toBe("LIVE_ONNX_MODEL");
      expect(await fs.readFile(path.join(userdata, "worktrees", "wt1", "a.txt"), "utf8")).toBe("LIVE_WORKTREE");
      expect(
        await fs.readFile(
          path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "versions", "1.2.3", "antigravity"),
          "utf8",
        ),
      ).toBe("LIVE_AGY_BIN");
      expect(
        await fs.readFile(
          path.join(userdata, "providers", "antigravity", "default", "antigravity-acp", "active.json"),
          "utf8",
        ),
      ).toBe('{"releaseId":"1.2.3"}');
    });
  });

  describe("Managed Antigravity detection & ~/.gemini MCP hygiene", () => {
    it("detects $T3CODE_HOME/tools/antigravity-acp layout, rejects stale active.json, and removes empty ~/.gemini/config/mcp_config.json", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-agy-"));
      tempDirs.push(tmp);

      const t3Home = path.join(tmp, "t3");
      const coderHome = path.join(tmp, "home");

      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_VARIANT: "full",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: t3Home,
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        CODER_HOME: coderHome,
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const providerService = new ProviderToolchainService(gatewayEnv, configStore, supervisor);

      // 1. Stale active.json with missing binary must NOT report installed
      const toolsAcpDir = path.join(t3Home, "tools", "antigravity-acp", "linux-x64");
      await fs.mkdir(toolsAcpDir, { recursive: true });
      await fs.writeFile(
        path.join(toolsAcpDir, "active.json"),
        JSON.stringify({ releaseId: "2.4.1", version: "2.4.1" }),
      );
      expect(await providerService.probeManagedAntigravityVersion()).toBeNull();

      // 2. Executable binary present under tools/antigravity-acp/linux-x64/versions/2.4.1/antigravity -> detected
      const binDir = path.join(toolsAcpDir, "versions", "2.4.1");
      await fs.mkdir(binDir, { recursive: true });
      const binFile = path.join(binDir, "antigravity");
      await fs.writeFile(binFile, "#!/bin/sh\necho 2.4.1\n", { mode: 0o755 });
      await fs.chmod(binFile, 0o755);
      expect(await providerService.probeManagedAntigravityVersion()).toBe("2.4.1 (managed)");

      // 3. Switching browser mode must NOT create ~/.gemini/config/mcp_config.json when absent
      const geminiMcpPath = path.join(coderHome, ".gemini", "config", "mcp_config.json");
      await providerService.setBrowserMode("desktop");
      await expect(fs.access(geminiMcpPath)).rejects.toThrow();

      // 4. If ~/.gemini/config/mcp_config.json only contained managed browser keys, delete the file cleanly
      await fs.mkdir(path.dirname(geminiMcpPath), { recursive: true });
      await fs.writeFile(
        geminiMcpPath,
        JSON.stringify({ mcpServers: { "t3-desktop-browser": { command: "node" } } }),
      );
      await providerService.resyncBrowserMcpForActiveVersion("0.1.14-nightly.20261203.5651");
      await expect(fs.access(geminiMcpPath)).rejects.toThrow();

      // 5. If ~/.gemini/config/mcp_config.json also has user servers, keep them (in legacy mode too)
      await fs.writeFile(
        geminiMcpPath,
        JSON.stringify({
          mcpServers: {
            "playwright-headless": { command: "npx" },
            "user-custom-gemini": { serverUrl: "https://mcp.example.com" },
          },
        }),
      );
      await providerService.resyncBrowserMcpForActiveVersion("0.1.13");
      const cleaned = JSON.parse(await fs.readFile(geminiMcpPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(cleaned.mcpServers["playwright-headless"]).toBeUndefined();
      expect(cleaned.mcpServers["user-custom-gemini"]).toBeDefined();
    });
  });

  describe("T3 Connect reachability & live-activity-preference fallback", () => {
    it("queries /api/connect/reachability, handles schema mismatch/401/404, and falls back to /api/connect/live-activity-preference on 404", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-conn-"));
      tempDirs.push(tmp);

      let receivedCookie: string | undefined;
      let liveActivityBody: unknown = null;
      let reachabilityMode: "ok" | "bad-schema" | "401" | "404" = "ok";

      const mockUpstream = http.createServer((req, res) => {
        receivedCookie = req.headers.cookie;
        if (req.url === "/api/connect/reachability" && req.method === "POST") {
          if (reachabilityMode === "401") {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          if (reachabilityMode === "404") {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "not found" }));
            return;
          }
          if (reachabilityMode === "bad-schema") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ unexpected: true }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "reachable",
              checkedAt: "2026-12-03T12:00:00Z",
              readyConnections: 4,
              protocol: "http2",
            }),
          );
          return;
        }
        if (req.url === "/api/connect/preferences" && req.method === "POST") {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "not found" }));
          return;
        }
        if (req.url === "/api/connect/live-activity-preference" && req.method === "POST") {
          let body = "";
          req.on("data", (c) => (body += c.toString()));
          req.on("end", () => {
            liveActivityBody = JSON.parse(body);
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        if (req.url === "/api/connect/link-state") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              publishAgentActivity: true,
              holdWebhooksWhileOffline: true,
              publicHostname: "demo-tunnel.t3.codes",
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
      activeServers.push(mockUpstream);
      const upstreamPort = (mockUpstream.address() as { port: number }).port;

      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_VARIANT: "headless",
        T3_UPSTREAM_PORT: upstreamPort,
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        CODER_HOME: path.join(tmp, "home"),
      });
      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      (supervisor as unknown as { state: string }).state = "healthy";

      const connectService = new T3ConnectService(gatewayEnv, configStore, supervisor);

      const safeCookie = extractUpstreamT3SessionCookies(
        `${GATEWAY_SESSION_COOKIE}=admin-secret; t3_session_3773_abc=xyz`,
        "t3_session_3773_abc",
      );
      const reach = await connectService.checkReachability(safeCookie);
      expect(receivedCookie).toBe("t3_session_3773_abc=xyz");
      expect(reach.status).toBe("reachable");
      if (reach.status === "reachable") {
        expect(reach.protocol).toBe("http2");
        expect(reach.readyConnections).toBe(4);
      }

      reachabilityMode = "bad-schema";
      const badSchema = await connectService.checkReachability(safeCookie);
      expect(badSchema.status).toBe("unreachable");
      if (badSchema.status === "unreachable") {
        expect(badSchema.cause).toBe("unexpected_response");
        expect(badSchema.reason).toContain("schema");
      }

      reachabilityMode = "401";
      const unauth = await connectService.checkReachability(safeCookie);
      expect(unauth.status).toBe("unreachable");
      if (unauth.status === "unreachable") {
        expect(unauth.reason).toContain("401");
      }

      reachabilityMode = "404";
      const notFound = await connectService.checkReachability(safeCookie);
      expect(notFound.status).toBe("unreachable");
      if (notFound.status === "unreachable") {
        expect(notFound.reason).toContain("/api/connect/reachability");
      }

      await connectService.updatePreferences({ publishAgentActivity: true }, safeCookie);
      expect(liveActivityBody).toEqual({ liveActivitiesEnabled: true });
    });
  });
});
