import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GatewayEnvSchema, SUITE_VERSION } from "@t3-docker/shared";
import {
  buildGatewayApp,
  computeUpstreamT3ForwardedHeaders,
  isPublicPassthroughPath,
} from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import { GatewayAuthService } from "../src/security/auth-service.js";
import {
  SnapshotService,
  shouldExcludeUserdataEntry,
} from "../src/snapshots/snapshot-service.js";
import {
  backupDatabaseForTrial,
  checkDatabaseBackupSpace,
  databaseBackupDir,
  databaseBackupRootDir,
  discardDatabaseTrialBackup,
} from "../src/supervisor/service-protocol.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { OperationTaskManager } from "../src/tasks/operation-task-manager.js";
import { fileExists } from "../src/utils/atomic-fs.js";
import { VersionHubService } from "../src/versions/version-hub.js";

function hasCommand(cmd: string): boolean {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function rawHttpRequest(opts: {
  readonly port: number;
  readonly method: string;
  readonly reqPath: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly text: string;
}> {
  return new Promise((resolve, reject) => {
    const bodyBuf = opts.body ? Buffer.from(opts.body, "utf8") : undefined;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.reqPath,
        headers: {
          ...opts.headers,
          ...(bodyBuf ? { "Content-Length": String(bodyBuf.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

describe("v0.2.6 Adaptations for Upstream T3 Code v0.1.17-nightly", () => {
  const tempDirs: string[] = [];
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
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

  describe("Adaptation 1: External Agent Remote MCP OAuth 2.1 / Bearer Passthrough & HTTPS publicUrl Issuer Alignment", () => {
    it("strictly scopes allowExternalMcp to machine-to-machine OAuth 2.1 & /mcp routes while keeping human approval behind t3gw_session", () => {
      expect(SUITE_VERSION).toBe("0.2.11");

      const disabledCfg = {
        allowPublicWebhooks: false,
        allowGuestSharing: false,
        allowExternalMcp: false,
      };
      const enabledCfg = {
        allowPublicWebhooks: false,
        allowGuestSharing: false,
        allowExternalMcp: true,
      };

      // 1. Disabled by default: every MCP / OAuth discovery endpoint requires Gateway auth
      for (const p of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-authorization-server",
        "/oauth/mcp/authorize",
        "/oauth/mcp/register",
        "/oauth/mcp/token",
        "/oauth/mcp/revoke",
        "/mcp",
        "/mcp/up/custom",
      ]) {
        expect(isPublicPassthroughPath(p, disabledCfg, "GET")).toBe(false);
        expect(isPublicPassthroughPath(p, disabledCfg, "POST")).toBe(false);
      }

      // 2. Enabled: read-only OAuth discovery + authorize entrypoint allow GET / HEAD / OPTIONS only
      for (const p of [
        "/.well-known/oauth-protected-resource",
        "/.well-known/oauth-protected-resource/mcp",
        "/.well-known/oauth-authorization-server",
        "/oauth/mcp/authorize",
      ]) {
        expect(isPublicPassthroughPath(p, enabledCfg, "GET")).toBe(true);
        expect(isPublicPassthroughPath(p, enabledCfg, "HEAD")).toBe(true);
        expect(isPublicPassthroughPath(p, enabledCfg, "OPTIONS")).toBe(true);
        expect(isPublicPassthroughPath(p, enabledCfg, "POST")).toBe(false);
        expect(isPublicPassthroughPath(p, enabledCfg, "DELETE")).toBe(false);
      }

      // 3. Enabled: OAuth client registration, token exchange, and revocation allow POST / OPTIONS only
      for (const p of ["/oauth/mcp/register", "/oauth/mcp/token", "/oauth/mcp/revoke"]) {
        expect(isPublicPassthroughPath(p, enabledCfg, "POST")).toBe(true);
        expect(isPublicPassthroughPath(p, enabledCfg, "OPTIONS")).toBe(true);
        expect(isPublicPassthroughPath(p, enabledCfg, "GET")).toBe(false);
        expect(isPublicPassthroughPath(p, enabledCfg, "DELETE")).toBe(false);
      }

      // 4. Enabled: Streamable HTTP /mcp and /mcp/up/<subpath> allow GET / POST / DELETE / HEAD / OPTIONS
      for (const m of ["GET", "POST", "DELETE", "HEAD", "OPTIONS"]) {
        expect(isPublicPassthroughPath("/mcp", enabledCfg, m)).toBe(true);
        expect(isPublicPassthroughPath("/mcp/up/srv-alpha", enabledCfg, m)).toBe(true);
      }
      expect(isPublicPassthroughPath("/mcp", enabledCfg, "PUT")).toBe(false);
      expect(isPublicPassthroughPath("/mcp/up/", enabledCfg, "POST")).toBe(false);
      expect(isPublicPassthroughPath("/mcp/other", enabledCfg, "POST")).toBe(false);

      // 5. Human approval pages & internal token endpoints MUST NEVER bypass t3gw_session
      for (const forbidden of [
        "/connect-agent",
        "/approve-agent",
        "/oauth/mcp/approval",
        "/oauth/mcp/decision",
        "/oauth/token",
        "/mcp/../connect-agent",
        "/mcp/up/..%2f..%2fconnect-agent",
        "//mcp",
        "/oauth/mcp/authorize%2f..%2fapproval",
      ]) {
        expect(isPublicPassthroughPath(forbidden, enabledCfg, "GET")).toBe(false);
        expect(isPublicPassthroughPath(forbidden, enabledCfg, "POST")).toBe(false);
      }
    });

    it("promotes X-Forwarded-Proto to https when https:// publicUrl matches the incoming Host header", () => {
      // Reverse proxy omitted X-Forwarded-Proto (or trustProxy=false), but admin configured https://t3.example.com
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "172.17.0.1",
          headers: { host: "t3.example.com" },
          trustProxy: false,
          publicUrl: "https://t3.example.com",
        }).xForwardedProto,
      ).toBe("https");

      // Explicit :443 default port in Host header also matches https://t3.example.com
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "172.17.0.1",
          headers: { host: "T3.EXAMPLE.COM:443" },
          trustProxy: true,
          publicUrl: "https://t3.example.com",
        }).xForwardedProto,
      ).toBe("https");

      // Different host or non-443 port does NOT falsely force https
      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "172.17.0.1",
          headers: { host: "localhost:3080" },
          trustProxy: false,
          publicUrl: "https://t3.example.com",
        }).xForwardedProto,
      ).toBe("http");

      expect(
        computeUpstreamT3ForwardedHeaders({
          remoteAddress: "172.17.0.1",
          headers: { host: "t3.example.com:8443" },
          trustProxy: false,
          publicUrl: "https://t3.example.com",
        }).xForwardedProto,
      ).toBe("http");
    });

    it("enforces setup-first gating, live settings toggle, and OAuth 2.1 passthrough end-to-end through buildGatewayApp", async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v026-mcp-"));
      tempDirs.push(root);

      const seenUpstream: Array<{
        readonly method: string;
        readonly url: string;
        readonly proto: string | undefined;
        readonly host: string | undefined;
      }> = [];

      const upstreamSrv = http.createServer((req, res) => {
        const proto =
          typeof req.headers["x-forwarded-proto"] === "string"
            ? req.headers["x-forwarded-proto"]
            : "http";
        const host = req.headers.host ?? "127.0.0.1";
        seenUpstream.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          proto,
          host,
        });

        const baseOrigin = `${proto}://${host}`;
        if (req.url?.startsWith("/.well-known/oauth-protected-resource")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              resource: `${baseOrigin}/mcp`,
              authorization_servers: [baseOrigin],
            }),
          );
          return;
        }
        if (req.url === "/mcp" || req.url?.startsWith("/mcp/up/")) {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": `Bearer resource_metadata="${baseOrigin}/.well-known/oauth-protected-resource/mcp"`,
          });
          res.end(JSON.stringify({ error: "invalid_token" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url, proto }));
      });
      await new Promise<void>((r) => upstreamSrv.listen(0, "127.0.0.1", r));
      closers.push(
        () => new Promise<void>((r) => upstreamSrv.close(() => r())),
      );
      const upstreamPort = (upstreamSrv.address() as AddressInfo).port;

      const env = GatewayEnvSchema.parse({
        T3_UPSTREAM_PORT: upstreamPort,
        T3GW_DATA_DIR: path.join(root, "gw"),
        T3CODE_HOME: path.join(root, "t3"),
        T3GW_PROVIDERS_DIR: path.join(root, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(root, "snapshots"),
        T3_WORKSPACE: path.join(root, "workspace"),
        CODER_HOME: path.join(root, "coder"),
        ALLOW_EXTERNAL_MCP: "true",
      });
      await fs.mkdir(env.T3_WORKSPACE, { recursive: true });

      const configStore = new ConfigStore(env);
      await configStore.init();
      expect(configStore.get().allowExternalMcp).toBe(true);

      const authService = new GatewayAuthService(env.T3GW_DATA_DIR);
      await authService.init({});
      const authBridge = new T3AuthBridge(env, configStore, {
        runT3Auth: async () => ({ code: 0, stdout: "[]", stderr: "" }),
      });
      const supervisor = new T3ProcessSupervisor(env, configStore);
      const desktopSupervisor = new DesktopSupervisor(env, configStore, authBridge);
      const connectService = new T3ConnectService(env, configStore, supervisor);
      const snapshotService = new SnapshotService(env, configStore, supervisor, desktopSupervisor);
      const taskManager = new OperationTaskManager();
      const providerService = new ProviderToolchainService(
        env,
        configStore,
        supervisor,
        desktopSupervisor,
        taskManager,
      );
      const versionHub = new VersionHubService(
        env,
        configStore,
        supervisor,
        snapshotService,
        desktopSupervisor,
      );
      const clientSyncService = new ClientSyncService(
        env,
        configStore,
        supervisor,
        desktopSupervisor,
      );

      const app = await buildGatewayApp({
        gatewayEnv: env,
        configStore,
        authService,
        supervisor,
        desktopSupervisor,
        versionHub,
        authBridge,
        connectService,
        providerService,
        snapshotService,
        clientSyncService,
        taskManager,
      });
      const listenAddr = await app.listen({ host: "127.0.0.1", port: 0 });
      closers.push(() => app.close());
      const gwPort = Number(new URL(listenAddr).port);

      // Phase A: Before initial admin password setup, even ALLOW_EXTERNAL_MCP=true MUST NOT expose upstream!
      const preSetupMcp = await fetch(`${listenAddr}/mcp`, { method: "POST" });
      expect(preSetupMcp.status).toBe(401);
      expect(seenUpstream.length).toBe(0);

      // Complete setup, then disable allowExternalMcp via settings API
      const setupRes = await fetch(`${listenAddr}/_t3gw/api/v1/auth/setup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: listenAddr },
        body: JSON.stringify({ password: "McpTestPassword123!" }),
      });
      expect(setupRes.status).toBe(200);
      const cookie = (setupRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const authHeaders = {
        "Content-Type": "application/json",
        Cookie: cookie,
        Origin: listenAddr,
      };

      const disableRes = await fetch(`${listenAddr}/_t3gw/api/v1/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          allowExternalMcp: false,
          publicUrl: "https://t3.example.com",
          revokeAllSessions: false,
        }),
      });
      expect(disableRes.status).toBe(200);

      // Phase B: With allowExternalMcp=false, unauthenticated /mcp is blocked by Gateway (401)
      const gatedMcp = await fetch(`${listenAddr}/mcp`, { method: "POST" });
      expect(gatedMcp.status).toBe(401);
      expect(seenUpstream.length).toBe(0);

      // Phase C: Enable allowExternalMcp=true -> machine-to-machine OAuth 2.1 & /mcp pass through with https issuer!
      const enableRes = await fetch(`${listenAddr}/_t3gw/api/v1/settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          allowExternalMcp: true,
          revokeAllSessions: false,
        }),
      });
      expect(enableRes.status).toBe(200);

      const wkRes = await rawHttpRequest({
        port: gwPort,
        method: "GET",
        reqPath: "/.well-known/oauth-protected-resource",
        headers: { Host: "t3.example.com" },
      });
      expect(wkRes.status).toBe(200);
      expect(JSON.parse(wkRes.text)).toEqual({
        resource: "https://t3.example.com/mcp",
        authorization_servers: ["https://t3.example.com"],
      });

      const mcpChallenge = await rawHttpRequest({
        port: gwPort,
        method: "POST",
        reqPath: "/mcp",
        headers: {
          Host: "t3.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });
      expect(mcpChallenge.status).toBe(401);
      expect(mcpChallenge.headers["www-authenticate"]).toContain(
        'resource_metadata="https://t3.example.com/.well-known/oauth-protected-resource/mcp"',
      );

      const regRes = await rawHttpRequest({
        port: gwPort,
        method: "POST",
        reqPath: "/oauth/mcp/register",
        headers: {
          Host: "t3.example.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ client_name: "Claude Code" }),
      });
      expect(regRes.status).toBe(200);

      // Phase D: Human browser approval page `/connect-agent` & decision RPC `/oauth/mcp/approval` remain strictly protected!
      const humanPage = await fetch(`${listenAddr}/connect-agent?request=req_abc`, {
        redirect: "manual",
        headers: { Accept: "text/html" },
      });
      expect(humanPage.status).toBe(302);
      expect(humanPage.headers.get("location")).toContain("/admin?next=");

      const humanRpc = await fetch(`${listenAddr}/oauth/mcp/approval`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ requestId: "req_abc" }),
      });
      expect(humanRpc.status).toBe(401);
    });
  });

  describe("Adaptation 2: Full Variant Background .deb Pre-Staging for Upstream stageLatest()", () => {
    it.skipIf(!hasCommand("dpkg-deb"))(
      "silently upgrades upstream stageLatest() CLI-only slots into full .deb slots, preserves CLI slots on error, and aborts cleanly on foreground activity",
      async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v026-prestage-"));
        tempDirs.push(tmp);

        const activeVer = "0.1.16";
        const failStagedVer = "0.1.17-nightly.20261216.6302";
        const okStagedVer = "0.1.17-nightly.20261216.6303";
        const slowStagedVer = "0.1.17-nightly.20261216.6304";
        const debArch = process.arch === "arm64" ? "arm64" : "amd64";
        const ymlName = process.arch === "arm64" ? "nightly-linux-arm64.yml" : "nightly-linux.yml";

        async function buildMockDeb(ver: string): Promise<{
          readonly debFileName: string;
          readonly debBytes: Buffer;
          readonly ymlBody: string;
        }> {
          const debFileName = `T3-Code-${ver}-${debArch}.deb`;
          const pkgRoot = path.join(tmp, `pkg-${ver}`);
          const appRoot = path.join(pkgRoot, "opt", "T3 Code (Nightly)");
          const binMjsDir = path.join(appRoot, "resources", "app.asar", "apps", "server", "dist");
          await fs.mkdir(path.join(pkgRoot, "DEBIAN"), { recursive: true });
          await fs.mkdir(binMjsDir, { recursive: true });
          await fs.writeFile(
            path.join(pkgRoot, "DEBIAN", "control"),
            `Package: t3-code-nightly\nVersion: ${ver}\nArchitecture: ${debArch}\nMaintainer: test\nDescription: Test\n`,
          );
          await fs.writeFile(
            path.join(appRoot, "t3-code-nightly"),
            `#!/bin/sh\nif [ "$ELECTRON_RUN_AS_NODE" = "1" ]; then exec "${process.execPath}" "$@"; fi\nexit 0\n`,
            { mode: 0o755 },
          );
          await fs.writeFile(
            path.join(binMjsDir, "bin.mjs"),
            `process.stdout.write(${JSON.stringify(ver)} + "\\n");\n`,
          );
          const outDeb = path.join(tmp, debFileName);
          execFileSync("dpkg-deb", ["--root-owner-group", "--build", pkgRoot, outDeb]);
          const debBytes = await fs.readFile(outDeb);
          const sha512 = crypto.createHash("sha512").update(debBytes).digest("base64");
          const ymlBody = [
            `version: ${ver}`,
            "files:",
            `  - url: ${debFileName}`,
            `    sha512: ${sha512}`,
            `    size: ${debBytes.length}`,
            `path: ${debFileName}`,
            `sha512: ${sha512}`,
            "",
          ].join("\n");
          return { debFileName, debBytes, ymlBody };
        }

        const failPkg = await buildMockDeb(failStagedVer);
        const okPkg = await buildMockDeb(okStagedVer);
        const slowPkg = await buildMockDeb(slowStagedVer);

        let slowDownloadStartedResolve: (() => void) | null = null;
        const slowDownloadStarted = new Promise<void>((resolve) => {
          slowDownloadStartedResolve = resolve;
        });

        const mirrorSrv = http.createServer((req, res) => {
          const u = new URL(req.url ?? "/", "http://127.0.0.1");
          if (u.pathname.includes(`/v${failStagedVer}/${ymlName}`)) {
            res.writeHead(200, { "Content-Type": "text/yaml" });
            res.end(failPkg.ymlBody);
            return;
          }
          if (u.pathname.endsWith(`/${failPkg.debFileName}`)) {
            // Return corrupt bytes so SHA-512 verification fails
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(failPkg.debBytes.length),
            });
            res.end(Buffer.alloc(failPkg.debBytes.length, 0xaa));
            return;
          }
          if (u.pathname.includes(`/v${okStagedVer}/${ymlName}`)) {
            res.writeHead(200, { "Content-Type": "text/yaml" });
            res.end(okPkg.ymlBody);
            return;
          }
          if (u.pathname.endsWith(`/${okPkg.debFileName}`)) {
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(okPkg.debBytes.length),
            });
            res.end(okPkg.debBytes);
            return;
          }
          if (u.pathname.includes(`/v${slowStagedVer}/${ymlName}`)) {
            res.writeHead(200, { "Content-Type": "text/yaml" });
            res.end(slowPkg.ymlBody);
            return;
          }
          if (u.pathname.endsWith(`/${slowPkg.debFileName}`)) {
            res.writeHead(200, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(slowPkg.debBytes.length),
            });
            res.write(slowPkg.debBytes.subarray(0, 64));
            slowDownloadStartedResolve?.();
            // Hold stream open until client aborts
            req.on("close", () => {
              res.destroy();
            });
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) => mirrorSrv.listen(0, "127.0.0.1", r));
        closers.push(
          () =>
            new Promise<void>((r) => {
              mirrorSrv.closeAllConnections?.();
              mirrorSrv.close(() => r());
            }),
        );
        const mirrorPort = (mirrorSrv.address() as AddressInfo).port;

        // 1. Headless variant is always a no-op
        const headlessEnv = GatewayEnvSchema.parse({
          T3GW_VARIANT: "headless",
          CODER_USER: "",
          T3GW_DATA_DIR: path.join(tmp, "hl-gw"),
          T3CODE_HOME: path.join(tmp, "hl-t3"),
          T3GW_PROVIDERS_DIR: path.join(tmp, "hl-prov"),
          T3GW_SNAPSHOTS_DIR: path.join(tmp, "hl-snap"),
          T3_WORKSPACE: path.join(tmp, "hl-ws"),
          CODER_HOME: path.join(tmp, "hl-coder"),
        });
        await fs.mkdir(headlessEnv.T3_WORKSPACE, { recursive: true });
        const hlCfg = new ConfigStore(headlessEnv);
        await hlCfg.init();
        const hlSup = new T3ProcessSupervisor(headlessEnv, hlCfg);
        const hlSnap = new SnapshotService(headlessEnv, hlCfg, hlSup);
        const hlHub = new VersionHubService(headlessEnv, hlCfg, hlSup, hlSnap);
        expect(await hlHub.reconcileBackgroundStagedFullDebSlots()).toEqual([]);

        // 2. Full variant upgrades CLI-only staged slots silently without touching switchProgress
        const fullEnv = GatewayEnvSchema.parse({
          T3GW_VARIANT: "full",
          CODER_USER: "",
          VERSIONS_MIN_FREE_MB: 128,
          T3GW_DATA_DIR: path.join(tmp, "full-gw"),
          T3CODE_HOME: path.join(tmp, "full-t3"),
          T3GW_PROVIDERS_DIR: path.join(tmp, "full-prov"),
          T3GW_SNAPSHOTS_DIR: path.join(tmp, "full-snap"),
          T3_WORKSPACE: path.join(tmp, "full-ws"),
          CODER_HOME: path.join(tmp, "full-coder"),
        });
        await fs.mkdir(fullEnv.T3_WORKSPACE, { recursive: true });
        const fullCfg = new ConfigStore(fullEnv);
        await fullCfg.init();
        await fullCfg.update({
          releaseBaseUrl: `http://127.0.0.1:${mirrorPort}/releases`,
        });

        const versionsRoot = path.join(fullEnv.T3CODE_HOME, "runtime", "versions");
        const activeSlot = path.join(versionsRoot, activeVer);
        await fs.mkdir(path.join(activeSlot, "opt", "T3 Code"), { recursive: true });
        await fs.writeFile(path.join(activeSlot, "t3"), "#!/bin/sh\n", { mode: 0o755 });
        await fs.writeFile(path.join(activeSlot, "t3-server-launcher"), "#!/bin/sh\n", {
          mode: 0o755,
        });
        await fs.writeFile(path.join(activeSlot, ".install-complete"), `${activeVer}\n`);
        await fs.symlink(activeSlot, path.join(fullEnv.T3CODE_HOME, "runtime", "current"), "dir");

        // Simulate upstream stageLatest() creating CLI-only slots for failStagedVer and okStagedVer
        for (const v of [failStagedVer, okStagedVer]) {
          const dir = path.join(versionsRoot, v);
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, "t3"), `#!/bin/sh\necho "CLI_${v}"\n`, {
            mode: 0o755,
          });
          await fs.writeFile(path.join(dir, ".install-complete"), `${v}\n`);
        }

        const fullSup = new T3ProcessSupervisor(fullEnv, fullCfg);
        const fullSnap = new SnapshotService(fullEnv, fullCfg, fullSup);
        const fullHub = new VersionHubService(fullEnv, fullCfg, fullSup, fullSnap);

        expect(await fullHub.getExtraRequiredFreeBytes(okStagedVer)).toBeGreaterThan(0);

        const upgraded = await fullHub.reconcileBackgroundStagedFullDebSlots();
        expect(upgraded).toEqual([okStagedVer]);

        // okStagedVer is now a complete unpacked .deb slot requiring 0 extra bytes on commit!
        const okDir = path.join(versionsRoot, okStagedVer);
        expect(await fileExists(path.join(okDir, "t3-server-launcher"))).toBe(true);
        expect(await fileExists(path.join(okDir, "opt", "T3 Code (Nightly)", "t3-code-nightly"))).toBe(
          true,
        );
        expect(await fullHub.getExtraRequiredFreeBytes(okStagedVer)).toBe(0);

        // failStagedVer preserved its upstream CLI-only `t3` binary & `.install-complete` untouched!
        const failCliContent = await fs.readFile(
          path.join(versionsRoot, failStagedVer, "t3"),
          "utf8",
        );
        expect(failCliContent).toContain(`CLI_${failStagedVer}`);
        expect(
          await fileExists(path.join(versionsRoot, failStagedVer, "t3-server-launcher")),
        ).toBe(false);

        // Foreground UI state was never polluted
        expect(fullHub.isSwitching()).toBe(false);
        const overview = await fullHub.getOverview(false);
        expect(overview.switchProgress).toBeNull();
        expect(overview.lastOperationError).toBeNull();

        // 3. Foreground preemption: slow in-flight background prestage aborts immediately when remote update starts
        const slowDir = path.join(versionsRoot, slowStagedVer);
        await fs.mkdir(slowDir, { recursive: true });
        await fs.writeFile(path.join(slowDir, "t3"), `#!/bin/sh\necho "CLI_${slowStagedVer}"\n`, {
          mode: 0o755,
        });
        await fs.writeFile(path.join(slowDir, ".install-complete"), `${slowStagedVer}\n`);

        const bgTask = fullHub.reconcileBackgroundStagedFullDebSlots();
        await slowDownloadStarted;
        expect(fullHub.tryReserveRemoteUpdate()).toBe(true);
        await fullHub.waitForBackgroundPrestageSettled();
        const abortedResult = await bgTask;
        expect(abortedResult).toEqual([]);
        fullHub.releaseRemoteUpdateReservation();

        // Original CLI-only slot for slowStagedVer remained completely intact after preemption!
        expect(await fs.readFile(path.join(slowDir, "t3"), "utf8")).toContain(
          `CLI_${slowStagedVer}`,
        );
      },
    );
  });

  describe("Adaptation 3: Atomic Trial Database Backup Discard Matching Upstream PR #54316", () => {
    it("atomically unpublishes db-backup/<id> via rename to .staging before recursive removal and cleans residual .staging dirs", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v026-dbdiscard-"));
      tempDirs.push(tmp);

      const t3Home = path.join(tmp, "t3");
      const gwData = path.join(tmp, "gw");
      const dbPath = path.join(t3Home, "userdata", "statev2.sqlite");
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      await fs.writeFile(dbPath, "SQLITE_LIVE_DB_PAYLOAD");
      await fs.writeFile(`${dbPath}-wal`, "SQLITE_WAL_PAYLOAD");

      // 1. Normal discard removes backup cleanly and is idempotent when called again
      await backupDatabaseForTrial(
        t3Home,
        {
          id: "upd-normal",
          fromVersion: "0.1.16",
          targetVersion: "0.1.17-nightly.20261216.6303",
          dbPath,
          status: "pending",
        },
        gwData,
      );
      const normalDir = databaseBackupDir(gwData, "upd-normal");
      expect(await fileExists(normalDir)).toBe(true);

      await discardDatabaseTrialBackup(t3Home, "upd-normal", gwData);
      expect(await fileExists(normalDir)).toBe(false);
      await expect(
        discardDatabaseTrialBackup(t3Home, "upd-normal", gwData),
      ).resolves.toBeUndefined();

      const remainingAfterNormal = await fs.readdir(databaseBackupRootDir(gwData));
      expect(remainingAfterNormal).toEqual([]);

      // 2. Simulate interrupted recursive rm after atomic rename: published `upd-crash` dir MUST already be gone!
      await backupDatabaseForTrial(
        t3Home,
        {
          id: "upd-crash",
          fromVersion: "0.1.16",
          targetVersion: "0.1.17-nightly.20261216.6303",
          dbPath,
          status: "pending",
        },
        gwData,
      );
      const crashDir = databaseBackupDir(gwData, "upd-crash");
      expect(await fileExists(crashDir)).toBe(true);

      const failingRm: typeof fs.rm = async (target, options) => {
        if (String(target).includes("upd-crash.staging.")) {
          // Simulate power loss / SIGKILL mid-rm by failing before deleting the renamed staging dir
          throw new Error("simulated interrupted rm");
        }
        return fs.rm(target, options);
      };

      await discardDatabaseTrialBackup(t3Home, "upd-crash", gwData, failingRm);

      // The published `db-backup/upd-crash` path is ALREADY unpublished (atomic rename happened first!)
      expect(await fileExists(crashDir)).toBe(false);
      const entriesAfterInterruptedRm = await fs.readdir(databaseBackupRootDir(gwData));
      expect(entriesAfterInterruptedRm.some((e) => e.startsWith("upd-crash.staging."))).toBe(true);

      // Next `checkDatabaseBackupSpace` automatically sweeps the orphaned `.staging.*` directory
      await checkDatabaseBackupSpace(t3Home, dbPath, 0, gwData);
      expect(await fs.readdir(databaseBackupRootDir(gwData))).toEqual([]);
    });
  });

  describe("Adaptation 4: Snapshot Exclusion of userdata/bin Ephemeral Terminal Browser Shim", () => {
    it("excludes userdata/bin/t3-browser from config & full snapshots while preserving live shims across restore", async () => {
      expect(shouldExcludeUserdataEntry("bin", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("bin/t3-browser", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("bin/t3-browser", "config")).toBe(true);

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v026-snap-bin-"));
      tempDirs.push(tmp);

      const env = GatewayEnvSchema.parse({
        CODER_USER: "",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
      });
      await fs.mkdir(env.T3_WORKSPACE, { recursive: true });
      await fs.mkdir(path.join(env.T3CODE_HOME, "userdata", "bin"), { recursive: true });
      await fs.writeFile(
        path.join(env.T3CODE_HOME, "userdata", "settings.json"),
        JSON.stringify({ theme: "dark", version: 1 }),
      );
      const shimPath = path.join(env.T3CODE_HOME, "userdata", "bin", "t3-browser");
      await fs.writeFile(
        shimPath,
        "#!/bin/sh\nexec /data/t3/runtime/versions/0.1.16/t3 browser \"$@\"\n",
        { mode: 0o755 },
      );

      const configStore = new ConfigStore(env);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(env, configStore);
      const snapshotService = new SnapshotService(env, configStore, supervisor);

      const snap = await snapshotService.createSnapshot({
        scope: "config",
        note: "v026-exclude-userdata-bin",
      });

      // Simulate upgrading T3 to 0.1.17-nightly (which regenerates userdata/bin/t3-browser) and mutating settings.json
      await fs.writeFile(
        shimPath,
        "#!/bin/sh\nexec /data/t3/runtime/versions/0.1.17-nightly.20261216.6303/t3 browser \"$@\"\n",
        { mode: 0o755 },
      );
      await fs.writeFile(
        path.join(env.T3CODE_HOME, "userdata", "settings.json"),
        JSON.stringify({ theme: "light", version: 2 }),
      );

      await snapshotService.restoreSnapshot(snap.id, "config");

      // settings.json rolled back to v1, while live 0.1.17-nightly userdata/bin/t3-browser shim was NOT clobbered!
      const restoredSettings = JSON.parse(
        await fs.readFile(path.join(env.T3CODE_HOME, "userdata", "settings.json"), "utf8"),
      ) as { theme: string; version: number };
      expect(restoredSettings).toEqual({ theme: "dark", version: 1 });

      const preservedShim = await fs.readFile(shimPath, "utf8");
      expect(preservedShim).toContain("0.1.17-nightly.20261216.6303");
    });
  });
});
