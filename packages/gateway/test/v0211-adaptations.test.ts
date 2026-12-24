import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayEnvSchema, SUITE_VERSION } from "@t3-docker/shared";
import {
  buildGatewayApp,
  computeUpstreamT3ForwardedHeaders,
  isNativeClientWebSocketPath,
  isPublicPassthroughPath,
} from "../src/app.js";
import { T3AuthBridge, isSafeSessionId, type CommandExecutor } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import { T3ConnectService } from "../src/connect/t3-connect-service.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import {
  GatewayAuthService,
  verifyNativeClientWebSocketOrigin,
} from "../src/security/auth-service.js";
import {
  evaluateIpAccessControl,
  resolveRealClientIp,
} from "../src/security/client-ip.js";
import { SnapshotService } from "../src/snapshots/snapshot-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  writePersistedServiceState,
} from "../src/supervisor/service-protocol.js";
import { VersionHubService, selectVersionsToPrune } from "../src/versions/version-hub.js";

function performRawWsUpgrade(options: {
  readonly port: number;
  readonly path: string;
  readonly headers?: Record<string, string>;
}): Promise<{ readonly statusCode: number; readonly rawHead: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: options.port }, () => {
      const wsKey = crypto.randomBytes(16).toString("base64");
      const headerLines = [
        `GET ${options.path} HTTP/1.1`,
        `Host: 127.0.0.1:${options.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${wsKey}`,
        "Sec-WebSocket-Version: 13",
        ...Object.entries(options.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
        "",
        "",
      ];
      socket.write(headerLines.join("\r\n"));
    });

    let buf = "";
    let settled = false;
    const finish = (head: string) => {
      if (settled) return;
      settled = true;
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})/.exec(head);
      const statusCode = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : 0;
      socket.destroy();
      resolve({ statusCode, rawHead: head });
    };

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) {
        finish(buf);
      }
    });
    socket.on("end", () => finish(buf));
    socket.on("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

describe("v0.2.11 Adaptations: Unified Real Client IP, Gateway IP Allowlist/Denylist & T3 Native Client Direct Passthrough", () => {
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

  async function createTestGateway(options?: {
    readonly envOverrides?: Record<string, unknown>;
    readonly variant?: "headless" | "full";
    readonly authExecutor?: CommandExecutor;
  }) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v0211-"));
    tempDirs.push(tmp);

    let lastUpstreamHttpHeaders: http.IncomingHttpHeaders = {};
    let lastUpstreamHttpUrl = "";
    let lastUpstreamWsHeaders: http.IncomingHttpHeaders = {};
    let lastUpstreamWsUrl = "";

    const mockUpstream = http.createServer((req, res) => {
      lastUpstreamHttpHeaders = { ...req.headers };
      lastUpstreamHttpUrl = req.url ?? "";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          path: req.url,
          receivedCookie: req.headers.cookie ?? null,
          receivedXff: req.headers["x-forwarded-for"] ?? null,
        }),
      );
    });
    mockUpstream.on("upgrade", (req, socket) => {
      lastUpstreamWsHeaders = { ...req.headers };
      lastUpstreamWsUrl = req.url ?? "";
      const key = req.headers["sec-websocket-key"] ?? "";
      const accept = crypto
        .createHash("sha1")
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "",
          "",
        ].join("\r\n"),
      );
      socket.end();
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
    const upstreamPort = (mockUpstream.address() as AddressInfo).port;
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          mockUpstream.close(() => resolve());
        }),
    );

    const gatewayEnv = GatewayEnvSchema.parse({
      T3GW_VARIANT: options?.variant ?? "headless",
      CODER_USER: "",
      T3_UPSTREAM_HOST: "127.0.0.1",
      T3_UPSTREAM_PORT: upstreamPort,
      T3GW_DATA_DIR: path.join(tmp, "gw"),
      T3CODE_HOME: path.join(tmp, "t3"),
      T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
      T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
      T3_WORKSPACE: path.join(tmp, "workspace"),
      CODER_HOME: path.join(tmp, "coder"),
      ...(options?.envOverrides ?? {}),
    });
    await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
    await fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "userdata"), { recursive: true });

    const configStore = new ConfigStore(gatewayEnv);
    await configStore.init();
    const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
    await authService.init({});
    const defaultAuthExecutor: CommandExecutor = {
      async runT3Auth() {
        return { code: 0, stdout: "[]", stderr: "" };
      },
    };
    const authBridge = new T3AuthBridge(
      gatewayEnv,
      configStore,
      options?.authExecutor ?? defaultAuthExecutor,
    );
    const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
    // Mark supervisor healthy without spawning a real t3 binary
    (supervisor as unknown as { state: string }).state = "healthy";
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
      supervisor,
      desktopSupervisor,
      authBridge,
      connectService,
      versionHub,
      providerService,
      snapshotService,
      clientSyncService,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const port = (app.server.address() as AddressInfo).port;
    closers.push(() => app.close());

    // Complete initial gateway setup and extract session cookie
    const setupRes = await fetch(`http://127.0.0.1:${port}/_t3gw/api/v1/auth/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        password: "SuperStrongPassword123!",
        locale: "zh-CN",
      }),
    });
    expect(setupRes.status).toBe(200);
    const setCookie = setupRes.headers.get("set-cookie") ?? "";
    const sessionCookie = setCookie.split(";")[0] ?? "";
    expect(sessionCookie).toContain("t3gw_session=");

    return {
      tmp,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      sessionCookie,
      gatewayEnv,
      configStore,
      supervisor,
      versionHub,
      getLastUpstreamHttp: () => ({ url: lastUpstreamHttpUrl, headers: lastUpstreamHttpHeaders }),
      getLastUpstreamWs: () => ({ url: lastUpstreamWsUrl, headers: lastUpstreamWsHeaders }),
    };
  }

  it("1. Resolves real client IP anti-spoof safely across all proxy modes and fixes trustProxy=false CF-Connecting-IP spoof", () => {
    expect(SUITE_VERSION).toBe("0.2.11");

    // trustProxy=false strictly uses raw socket IP and ignores all forwarded headers
    expect(
      resolveRealClientIp({
        remoteAddress: "::ffff:192.168.1.50",
        headers: {
          "x-forwarded-for": "10.0.0.1",
          "x-real-ip": "127.0.0.1",
          "cf-connecting-ip": "100.64.0.1",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "evil.example",
        },
        trustProxy: false,
      }),
    ).toMatchObject({
      ip: "192.168.1.50",
      peerIp: "192.168.1.50",
      source: "socket",
      trustedPeer: false,
      xForwardedProto: null,
      xForwardedHost: null,
    });

    // trustProxy=true rejects spoofed headers from untrusted public TCP peer
    expect(
      resolveRealClientIp({
        remoteAddress: "203.0.113.9",
        headers: {
          "x-forwarded-for": "127.0.0.1, 192.168.1.10",
          "cf-connecting-ip": "192.168.1.10",
        },
        trustProxy: true,
        clientIpHeader: "cf-connecting-ip",
      }),
    ).toMatchObject({
      ip: "203.0.113.9",
      source: "socket-untrusted-peer",
      trustedPeer: false,
    });

    // trustProxy=true + auto mode picks rightmost XFF (immune to leftmost spoof & spoofed CF-Connecting-IP)
    expect(
      resolveRealClientIp({
        remoteAddress: "172.17.0.1",
        headers: {
          "x-forwarded-for": ["127.0.0.1", "10.0.0.9, 198.51.100.42"],
          "cf-connecting-ip": "192.168.1.2",
        },
        trustProxy: true,
        clientIpHeader: "auto",
      }),
    ).toMatchObject({
      ip: "198.51.100.42",
      source: "x-forwarded-for",
      trustedPeer: true,
    });

    // Malformed rightmost XFF never falls back to leftmost XFF or X-Real-IP
    expect(
      resolveRealClientIp({
        remoteAddress: "172.17.0.1",
        headers: {
          "x-forwarded-for": "192.168.1.10, garbage-tail",
          "x-real-ip": "192.168.1.10",
        },
        trustProxy: true,
        clientIpHeader: "auto",
      }),
    ).toMatchObject({
      ip: "172.17.0.1",
      source: "socket",
      malformedXff: true,
    });

    // Multi-hop right-to-left peeling with explicit trustedProxies
    expect(
      resolveRealClientIp({
        remoteAddress: "172.17.0.1",
        headers: {
          "x-forwarded-for": "1.2.3.4, 203.0.113.77, 10.0.0.5",
        },
        trustProxy: true,
        clientIpHeader: "x-forwarded-for",
        trustedProxies: ["172.17.0.1/32", "10.0.0.5/32"],
      }),
    ).toMatchObject({
      ip: "203.0.113.77",
      source: "x-forwarded-for",
      trustedPeer: true,
    });

    // Explicit cf-connecting-ip mode from trusted proxy honors CF-Connecting-IP
    expect(
      resolveRealClientIp({
        remoteAddress: "172.17.0.1",
        headers: {
          "x-forwarded-for": "172.70.10.2",
          "cf-connecting-ip": "203.0.113.88",
        },
        trustProxy: true,
        clientIpHeader: "cf-connecting-ip",
      }),
    ).toMatchObject({
      ip: "203.0.113.88",
      source: "cf-connecting-ip",
      trustedPeer: true,
    });

    // Security fix: trustProxy=false must NEVER allow spoofed CF-Connecting-IP: 100.64.0.1 (Tailnet) to bypass 50MB direct-route cap
    const spoofedTailnet = computeUpstreamT3ForwardedHeaders({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "localhost:3080",
        "cf-connecting-ip": "100.64.0.1",
      },
      trustProxy: false,
    });
    expect(spoofedTailnet.xForwardedFor).toBe("0.0.0.0");

    const spoofedLoopback = computeUpstreamT3ForwardedHeaders({
      remoteAddress: "127.0.0.1",
      headers: {
        host: "localhost:3080",
        "cf-connecting-ip": "127.0.0.1",
      },
      trustProxy: false,
    });
    expect(spoofedLoopback.xForwardedFor).toBe("0.0.0.0");
  });

  it("2. Enforces IP Allowlist & Denylist (deny-first, scopes, dual-loopback guard) across HTTP, WebSocket, and login throttling", async () => {
    // Unit-level ACL checks
    const aclCfg = {
      enabled: true,
      whitelistScope: "all" as const,
      alwaysAllowLoopback: true,
      allowlist: ["192.168.1.0/24", "100.64.0.0/10"],
      denylist: ["192.168.1.99"],
    };
    // Denylist wins over allowlist
    expect(
      evaluateIpAccessControl({
        resolvedIp: "192.168.1.99",
        peerIp: "172.17.0.1",
        config: aclCfg,
        isAuthenticatedGatewaySession: true,
        isGatewayAuthOrAdminRoute: true,
      }),
    ).toEqual({ allowed: false, reason: "denylist", matchedRule: "192.168.1.99" });

    // Dual-loopback guard: proxied external IP through 127.0.0.1 Nginx MUST NOT bypass ACL!
    expect(
      evaluateIpAccessControl({
        resolvedIp: "203.0.113.55",
        peerIp: "127.0.0.1",
        config: aclCfg,
        isAuthenticatedGatewaySession: false,
        isGatewayAuthOrAdminRoute: false,
      }),
    ).toEqual({ allowed: false, reason: "allowlist" });

    // Genuine local loopback (both peer & resolved are loopback) allowed when alwaysAllowLoopback=true
    expect(
      evaluateIpAccessControl({
        resolvedIp: "127.0.0.1",
        peerIp: "127.0.0.1",
        config: aclCfg,
        isAuthenticatedGatewaySession: false,
        isGatewayAuthOrAdminRoute: false,
      }),
    ).toEqual({ allowed: true });

    // End-to-end gateway test with trustProxy=true + IP ACL + passthrough scope
    const gw = await createTestGateway();
    const saveRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({
        trustProxy: true,
        allowNativeClientPassthrough: true,
        ipAccessControl: {
          enabled: true,
          whitelistScope: "passthrough",
          alwaysAllowLoopback: true,
          allowlist: ["192.168.1.0/24", "100.64.0.0/10"],
          denylist: ["192.168.1.99", "203.0.113.200"],
        },
      }),
    });
    expect(saveRes.status).toBe(200);

    // 1. Allowed LAN IP reaches native passthrough HTTP & WS
    const lanDesc = await fetch(`${gw.baseUrl}/.well-known/t3/environment`, {
      headers: { "X-Forwarded-For": "192.168.1.42" },
    });
    expect(lanDesc.status).toBe(200);

    const lanWs = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws",
      headers: { "X-Forwarded-For": "192.168.1.42" },
    });
    expect(lanWs.statusCode).toBe(101);

    // 2. Denylisted LAN IP (even though inside 192.168.1.0/24 allowlist!) is blocked 403 on HTTP & WS & Admin
    const deniedHttp = await fetch(`${gw.baseUrl}/.well-known/t3/environment`, {
      headers: { "X-Forwarded-For": "192.168.1.99" },
    });
    expect(deniedHttp.status).toBe(403);
    const deniedBody = (await deniedHttp.json()) as { code?: string };
    expect(deniedBody.code).toBe("IP_ACCESS_DENIED");

    const deniedWs = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws",
      headers: { "X-Forwarded-For": "192.168.1.99" },
    });
    expect(deniedWs.statusCode).toBe(403);

    const deniedAdmin = await fetch(`${gw.baseUrl}/_t3gw/api/v1/bootstrap`, {
      headers: { "X-Forwarded-For": "203.0.113.200" },
    });
    expect(deniedAdmin.status).toBe(403);

    // 3. Public IP not in allowlist: blocked on unauthenticated passthrough HTTP & WS,
    //    but ALLOWED on admin bootstrap/login because whitelistScope="passthrough"!
    const pubPassthrough = await fetch(`${gw.baseUrl}/.well-known/t3/environment`, {
      headers: { "X-Forwarded-For": "203.0.113.77" },
    });
    expect(pubPassthrough.status).toBe(403);

    const pubWs = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws",
      headers: { "X-Forwarded-For": "203.0.113.77" },
    });
    expect(pubWs.statusCode).toBe(403);

    const pubBootstrap = await fetch(`${gw.baseUrl}/_t3gw/api/v1/bootstrap`, {
      headers: { "X-Forwarded-For": "203.0.113.77" },
    });
    expect(pubBootstrap.status).toBe(200);

    // 4. Raw loopback /_t3gw/healthz stays reachable even when whitelistScope="all" & alwaysAllowLoopback=false
    const saveAllRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({
        ipAccessControl: {
          enabled: true,
          whitelistScope: "all",
          alwaysAllowLoopback: false,
          allowlist: ["127.0.0.1/32"],
          denylist: ["203.0.113.200"],
        },
      }),
    });
    expect(saveAllRes.status).toBe(200);

    // Healthz from genuine loopback succeeds (200), whereas external proxied IP on /_t3gw/api/v1/bootstrap is 403
    const healthz = await fetch(`${gw.baseUrl}/_t3gw/healthz`);
    expect(healthz.status).toBe(200);
    const blockedAll = await fetch(`${gw.baseUrl}/_t3gw/api/v1/bootstrap`, {
      headers: { "X-Forwarded-For": "203.0.113.77" },
    });
    expect(blockedAll.status).toBe(403);

    // 5. Login brute-force rate limiter uses rightmost XFF so spoofing leftmost IP cannot bypass 8-attempt lockout
    const gwLogin = await createTestGateway({ envOverrides: { TRUST_PROXY: "true" } });
    for (let i = 0; i < 8; i += 1) {
      const res = await fetch(`${gwLogin.baseUrl}/_t3gw/api/v1/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": `198.51.100.${i + 1}, 203.0.113.99`,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      expect(res.status).toBe(401);
    }
    const lockedRes = await fetch(`${gwLogin.baseUrl}/_t3gw/api/v1/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "198.51.100.250, 203.0.113.99",
      },
      body: JSON.stringify({ password: "SuperStrongPassword123!" }),
    });
    expect(lockedRes.status).toBe(429);
  });

  it("3. Enforces server-side SELF_LOCKOUT_PREVENTED guard, exposes clientNetwork diagnostics, and persists partial ConfigStore/env overrides", async () => {
    const gw = await createTestGateway({
      envOverrides: {
        TRUST_PROXY: "true",
        ALLOW_NATIVE_CLIENT_PASSTHROUGH: "false",
        CLIENT_IP_HEADER: "auto",
        IP_ACCESS_ENABLED: "false",
        IP_WHITELIST_SCOPE: "passthrough",
        IP_ALLOWLIST: "192.168.1.0/24, 100.64.0.0/10",
        IP_DENYLIST: "198.51.100.10",
      },
    });

    // Verify env overrides hydrated ConfigStore cleanly
    const initialCfg = gw.configStore.get();
    expect(initialCfg.allowNativeClientPassthrough).toBe(false);
    expect(initialCfg.ipAccessControl).toEqual({
      enabled: false,
      whitelistScope: "passthrough",
      alwaysAllowLoopback: true,
      allowlist: ["192.168.1.0/24", "100.64.0.0/10"],
      denylist: ["198.51.100.10"],
    });

    // Partial update preserves existing allowlist/denylist
    await gw.configStore.update({ ipAccessControl: { enabled: true } });
    expect(gw.configStore.get().ipAccessControl.allowlist).toEqual([
      "192.168.1.0/24",
      "100.64.0.0/10",
    ]);
    expect(gw.configStore.get().ipAccessControl.denylist).toEqual(["198.51.100.10"]);
    await gw.configStore.update({ ipAccessControl: { enabled: false } });

    // GET /access/sessions includes live clientNetwork diagnostics
    const sessRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions`, {
      headers: {
        Cookie: gw.sessionCookie,
        "X-Forwarded-For": "192.168.1.50",
        "CF-Connecting-IP": "203.0.113.12",
      },
    });
    expect(sessRes.status).toBe(200);
    const sessJson = (await sessRes.json()) as {
      clientNetwork: {
        resolvedIp: string;
        peerIp: string;
        source: string;
        cfConnectingIp: string | null;
      };
    };
    expect(sessJson.clientNetwork).toMatchObject({
      resolvedIp: "192.168.1.50",
      peerIp: "127.0.0.1",
      source: "x-forwarded-for",
      cfConnectingIp: "203.0.113.12",
    });

    // Anti-lockout guard #1: admin tries to denylist their own IP -> 400 SELF_LOCKOUT_PREVENTED
    const denySelf = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
        "X-Forwarded-For": "203.0.113.50",
      },
      body: JSON.stringify({
        ipAccessControl: {
          enabled: true,
          denylist: ["203.0.113.0/24"],
        },
      }),
    });
    expect(denySelf.status).toBe(400);
    const denySelfJson = (await denySelf.json()) as { code?: string; resolvedIp?: string };
    expect(denySelfJson.code).toBe("SELF_LOCKOUT_PREVENTED");
    expect(denySelfJson.resolvedIp).toBe("203.0.113.50");
    expect(gw.configStore.get().ipAccessControl.enabled).toBe(false);

    // Anti-lockout guard #2: admin sets whitelistScope="all" excluding their own IP -> 400 SELF_LOCKOUT_PREVENTED
    const lockAllSelf = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
        "X-Forwarded-For": "203.0.113.50",
      },
      body: JSON.stringify({
        ipAccessControl: {
          enabled: true,
          whitelistScope: "all",
          allowlist: ["10.0.0.0/8"],
        },
      }),
    });
    expect(lockAllSelf.status).toBe(400);
    expect(((await lockAllSelf.json()) as { code?: string }).code).toBe("SELF_LOCKOUT_PREVENTED");

    // Anti-lockout guard #3: whitelistScope="passthrough" IS allowed even when admin's IP is outside allowlist!
    const passthroughSave = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
        "X-Forwarded-For": "203.0.113.50",
      },
      body: JSON.stringify({
        ipAccessControl: {
          enabled: true,
          whitelistScope: "passthrough",
          allowlist: ["192.168.1.0/24"],
        },
      }),
    });
    expect(passthroughSave.status).toBe(200);
    expect(gw.configStore.get().ipAccessControl.enabled).toBe(true);
  });

  it("4. Gates T3 Native Client & Linked Environment Direct Passthrough (default OFF) cleanly across HTTP & WebSocket with CSWSH cookie stripping", async () => {
    // Path matcher checks (orthogonality & traversal safety)
    const nativeOnly = {
      allowPublicWebhooks: false,
      allowGuestSharing: false,
      allowExternalMcp: false,
      allowNativeClientPassthrough: true,
    };
    expect(isPublicPassthroughPath("/.well-known/t3/environment", nativeOnly, "GET")).toBe(true);
    expect(isPublicPassthroughPath("/oauth/token", nativeOnly, "POST")).toBe(true);
    expect(isPublicPassthroughPath("/oauth/mcp/decision", nativeOnly, "POST")).toBe(true);
    expect(isPublicPassthroughPath("/mcp", nativeOnly, "POST")).toBe(true);
    expect(isPublicPassthroughPath("/api/auth/session", nativeOnly, "GET")).toBe(true);
    expect(isPublicPassthroughPath("/api/attachments/upload/tok.sig", nativeOnly, "PUT")).toBe(true);
    expect(isPublicPassthroughPath("/api/links/thread/stream", nativeOnly, "GET")).toBe(true);
    // Orthogonality: hooks, guest, root HTML, admin, VNC remain BLOCKED when only native passthrough is enabled!
    expect(isPublicPassthroughPath("/api/hooks/abc/tok", nativeOnly, "POST")).toBe(false);
    expect(isPublicPassthroughPath("/api/guest/session", nativeOnly, "GET")).toBe(false);
    expect(isPublicPassthroughPath("/guest/abc", nativeOnly, "GET")).toBe(false);
    expect(isPublicPassthroughPath("/", nativeOnly, "GET")).toBe(false);
    expect(isPublicPassthroughPath("/_t3gw/api/v1/settings", nativeOnly, "GET")).toBe(false);
    expect(isPublicPassthroughPath("/api/hooks%2fabc", nativeOnly, "POST")).toBe(false);
    expect(isPublicPassthroughPath("/api/../_t3gw/api/v1/settings", nativeOnly, "GET")).toBe(false);

    // WebSocket matcher & Origin policy
    expect(isNativeClientWebSocketPath("/ws")).toBe(true);
    expect(isNativeClientWebSocketPath("/ws/voice")).toBe(true);
    expect(isNativeClientWebSocketPath("/api/preview/tunnel")).toBe(true);
    expect(isNativeClientWebSocketPath("/api/preview-stream/ws")).toBe(true);
    expect(isNativeClientWebSocketPath("/_t3gw/ws")).toBe(false);
    expect(isNativeClientWebSocketPath("/desktop/websockify")).toBe(false);
    expect(isNativeClientWebSocketPath("/ws/../admin")).toBe(false);

    expect(
      verifyNativeClientWebSocketOrigin({
        originHeader: undefined,
        hostHeader: "192.168.1.10:3080",
      }),
    ).toEqual({ allowed: true, stripCookies: true });
    expect(
      verifyNativeClientWebSocketOrigin({
        originHeader: "https://app.t3.codes",
        hostHeader: "t3.example.com",
      }),
    ).toEqual({ allowed: true, stripCookies: true });
    expect(
      verifyNativeClientWebSocketOrigin({
        originHeader: "t3code://app",
        hostHeader: "192.168.1.10:3080",
      }),
    ).toEqual({ allowed: true, stripCookies: true });
    expect(
      verifyNativeClientWebSocketOrigin({
        originHeader: "https://evil.example",
        hostHeader: "192.168.1.10:3080",
      }),
    ).toEqual({ allowed: false, stripCookies: true });

    // End-to-end HTTP + WS verification on live Fastify gateway
    const gw = await createTestGateway({ variant: "full" });
    expect(gw.configStore.get().allowNativeClientPassthrough).toBe(false);

    // Default OFF: native endpoints & /ws return 401 without t3gw_session
    expect((await fetch(`${gw.baseUrl}/.well-known/t3/environment`)).status).toBe(401);
    expect((await fetch(`${gw.baseUrl}/oauth/token`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${gw.baseUrl}/api/auth/session`)).status).toBe(401);
    expect((await performRawWsUpgrade({ port: gw.port, path: "/ws" })).statusCode).toBe(401);

    // Toggle allowNativeClientPassthrough=true via API
    const enableRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({ allowNativeClientPassthrough: true }),
    });
    expect(enableRes.status).toBe(200);

    // Native HTTP endpoints pass through without t3gw_session
    const descRes = await fetch(`${gw.baseUrl}/.well-known/t3/environment`);
    expect(descRes.status).toBe(200);

    const tokenRes = await fetch(`${gw.baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code" }),
    });
    expect(tokenRes.status).toBe(200);

    // Cross-origin HTTP passthrough strips ambient browser cookies!
    const crossOriginHttp = await fetch(`${gw.baseUrl}/api/auth/session`, {
      headers: {
        Origin: "https://app.t3.codes",
        Cookie: "t3_session_abc=secret-browser-cookie",
      },
    });
    expect(crossOriginHttp.status).toBe(200);
    const crossOriginBody = (await crossOriginHttp.json()) as { receivedCookie: string | null };
    expect(crossOriginBody.receivedCookie).toBeNull();

    // Hooks, Guest, Admin API, VNC, and Root HTML remain strictly gated!
    expect((await fetch(`${gw.baseUrl}/api/hooks/h1/t1`, { method: "POST" })).status).toBe(401);
    expect((await fetch(`${gw.baseUrl}/api/guest/session`)).status).toBe(401);
    expect((await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions`)).status).toBe(401);
    expect(
      (
        await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ allowPublicWebhooks: true }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await fetch(`${gw.baseUrl}${gw.configStore.get().vncPath}`, { redirect: "manual" })).status,
    ).toBe(401);
    const rootHtml = await fetch(`${gw.baseUrl}/`, {
      headers: { Accept: "text/html" },
      redirect: "manual",
    });
    expect(rootHtml.status).toBe(302);

    // WebSockets: originless (Desktop/Mobile) succeeds
    const wsNative = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws?protocol=2",
      headers: { Authorization: "Bearer test-dpop-token" },
    });
    expect(wsNative.statusCode).toBe(101);
    expect(gw.getLastUpstreamWs().url).toBe("/ws?protocol=2");

    // WebSocket from official hosted app (https://app.t3.codes) succeeds AND strips ambient cookies (blocks CSWSH!)
    const wsHosted = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws/voice",
      headers: {
        Origin: "https://app.t3.codes",
        Cookie: "t3_session_abc=ambient-cookie-must-be-stripped",
      },
    });
    expect(wsHosted.statusCode).toBe(101);
    expect(gw.getLastUpstreamWs().headers.cookie).toBeUndefined();

    // Preview tunnel & stream WS also work
    expect(
      (await performRawWsUpgrade({ port: gw.port, path: "/api/preview/tunnel" })).statusCode,
    ).toBe(101);
    expect(
      (await performRawWsUpgrade({ port: gw.port, path: "/api/preview-stream/ws" })).statusCode,
    ).toBe(101);

    // Untrusted web Origin on /ws is rejected 403!
    const wsEvil = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws",
      headers: { Origin: "https://evil.example" },
    });
    expect(wsEvil.statusCode).toBe(403);

    // VNC WebSocket remains strictly 401 without t3gw_session even when allowNativeClientPassthrough=true!
    const wsVnc = await performRawWsUpgrade({
      port: gw.port,
      path: `${gw.configStore.get().vncPath}/websockify`,
    });
    expect(wsVnc.statusCode).toBe(401);
  });

  it("5. Hardens Expect: 100-continue proxy sanitization, unconditional passthrough cookie stripping, proxied loopback bypass, fail-fast env CIDRs & corrupt config recovery", async () => {
    // 1. Fail-fast env validation rejects space-separated / invalid CIDRs instead of silently collapsing to []
    expect(GatewayEnvSchema.safeParse({ IP_ALLOWLIST: "10.0.0.1 192.168.1.1" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ IP_DENYLIST: "203.0.113.10/33" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ TRUSTED_PROXIES: "not-an-ip" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ IP_ALLOWLIST: "10.0.0.1, 192.168.1.0/24" }).success).toBe(
      true,
    );

    // 2. Remote Tailscale IPv6 peer (fd7a:115c:a1e0::1) is NEVER trusted as a default proxy, and
    //    malformed intermediate XFF hops fail closed rather than skipping over them
    expect(
      resolveRealClientIp({
        remoteAddress: "fd7a:115c:a1e0::1",
        headers: { "x-forwarded-for": "127.0.0.1" },
        trustProxy: true,
      }),
    ).toMatchObject({
      ip: "fd7a:115c:a1e0::1",
      source: "socket-untrusted-peer",
      trustedPeer: false,
    });

    expect(
      resolveRealClientIp({
        remoteAddress: "172.17.0.1",
        headers: { "x-forwarded-for": "192.168.1.50, unknown, 10.0.0.2" },
        trustProxy: true,
        trustedProxies: ["172.17.0.1/32", "10.0.0.2/32"],
      }),
    ).toMatchObject({
      ip: "172.17.0.1",
      malformedXff: true,
    });

    // 3. Case-insensitive /api/hooks and /api/guest exclusions in isPublicPassthroughPath
    const nativeOnly = {
      allowPublicWebhooks: false,
      allowGuestSharing: false,
      allowExternalMcp: false,
      allowNativeClientPassthrough: true,
    };
    expect(isPublicPassthroughPath("/api/Hooks/h1/t1", nativeOnly, "POST")).toBe(false);
    expect(isPublicPassthroughPath("/api/Guest/session", nativeOnly, "GET")).toBe(false);

    // 4. End-to-end tests: Expect: 100-continue pre-sanitization, unconditional cookie stripping,
    //    proxied loopback protection, and whitelistScope="passthrough" GET / redirect
    const gw = await createTestGateway();
    const setupSettings = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({
        trustProxy: false,
        allowNativeClientPassthrough: true,
      }),
    });
    expect(setupSettings.status).toBe(200);

    // 4a. Expect: 100-continue MUST still sanitize t3gw_session and forged X-Forwarded-For!
    const expectResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: gw.port,
          path: "/api/auth/session",
          method: "POST",
          headers: {
            Expect: "100-continue",
            Cookie: `${gw.sessionCookie}; t3_session_abc=user-session`,
            "X-Forwarded-For": "100.64.0.1",
            "Content-Length": "2",
          },
        },
        (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        },
      );
      req.on("error", reject);
      req.end("{}");
    });
    expect(expectResult.status).toBe(200);
    const expectBody = JSON.parse(expectResult.body) as {
      receivedCookie: string | null;
      receivedXff: string | null;
    };
    // Authenticated gateway session strips t3gw_session (keeps t3_session_abc) and drops forged XFF!
    expect(expectBody.receivedCookie).toBe("t3_session_abc=user-session");
    expect(expectBody.receivedXff).toBeNull();

    // 4b. Unauthenticated native passthrough strips ALL cookies even with NO Origin or same-origin Origin!
    const originlessRes = await fetch(`${gw.baseUrl}/api/auth/session`, {
      headers: { Cookie: "t3_session_abc=stale-browser-cookie" },
    });
    expect(originlessRes.status).toBe(200);
    expect(((await originlessRes.json()) as { receivedCookie: string | null }).receivedCookie).toBeNull();

    const sameOriginRes = await fetch(`${gw.baseUrl}/api/auth/session`, {
      headers: {
        Origin: `http://127.0.0.1:${gw.port}`,
        Cookie: "t3_session_abc=stale-browser-cookie",
      },
    });
    expect(sameOriginRes.status).toBe(200);
    expect(((await sameOriginRes.json()) as { receivedCookie: string | null }).receivedCookie).toBeNull();

    const originlessWs = await performRawWsUpgrade({
      port: gw.port,
      path: "/ws",
      headers: { Cookie: "t3_session_abc=stale-ws-cookie" },
    });
    expect(originlessWs.statusCode).toBe(101);
    expect(gw.getLastUpstreamWs().headers.cookie).toBeUndefined();

    // 4c. Enable trustProxy + IP ACL (passthrough scope):
    //     unauthenticated GET / from public IP redirects 302 to admin login (not 403!),
    //     while passthrough route /.well-known/t3/environment is blocked 403,
    //     AND proxied /_t3gw/healthz from denylisted IP is blocked 403 (not loopback-exempt)!
    const aclSave = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({
        trustProxy: true,
        ipAccessControl: {
          enabled: true,
          whitelistScope: "passthrough",
          alwaysAllowLoopback: true,
          allowlist: ["192.168.1.0/24"],
          denylist: ["203.0.113.55"],
        },
      }),
    });
    expect(aclSave.status).toBe(200);

    const rootFromPublic = await fetch(`${gw.baseUrl}/`, {
      headers: { Accept: "text/html", "X-Forwarded-For": "203.0.113.77" },
      redirect: "manual",
    });
    expect(rootFromPublic.status).toBe(302);

    const passthroughFromPublic = await fetch(`${gw.baseUrl}/.well-known/t3/environment`, {
      headers: { "X-Forwarded-For": "203.0.113.77" },
    });
    expect(passthroughFromPublic.status).toBe(403);

    const proxiedHealthzDenied = await fetch(`${gw.baseUrl}/_t3gw/healthz`, {
      headers: { "X-Forwarded-For": "203.0.113.55" },
    });
    expect(proxiedHealthzDenied.status).toBe(403);

    // Direct loopback healthz (no proxy headers) stays 200
    expect((await fetch(`${gw.baseUrl}/_t3gw/healthz`)).status).toBe(200);

    // Malformed XFF behind 127.0.0.1 proxy MUST NOT receive alwaysAllowLoopback exemption under whitelistScope="all"!
    const allScopeSave = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Cookie: gw.sessionCookie,
      },
      body: JSON.stringify({
        ipAccessControl: {
          enabled: true,
          whitelistScope: "all",
          alwaysAllowLoopback: true,
          allowlist: ["192.168.1.0/24"],
          denylist: [],
        },
      }),
    });
    expect(allScopeSave.status).toBe(200);

    const malformedBypassAttempt = await fetch(`${gw.baseUrl}/_t3gw/api/v1/bootstrap`, {
      headers: { "X-Forwarded-For": "invalid-tail" },
    });
    expect(malformedBypassAttempt.status).toBe(403);

    // 5. Corrupt gateway.config.json fails closed and creates backup instead of wiping IP ACL
    const corruptDir = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-corrupt-cfg-"));
    tempDirs.push(corruptDir);
    await fs.writeFile(path.join(corruptDir, "gateway.config.json"), "{broken json", "utf8");
    const corruptEnv = GatewayEnvSchema.parse({ T3GW_DATA_DIR: corruptDir });
    const corruptStore = new ConfigStore(corruptEnv);
    await expect(corruptStore.init()).rejects.toThrow();
    const files = await fs.readdir(corruptDir);
    expect(files.some((f) => f.startsWith("gateway.config.json.corrupt."))).toBe(true);
  });

  it("6. Retains newest N versions automatically (default 3) and supports one-click prune of all inactive versions with safety guards", async () => {
    // 1. Unit tests for pure selectVersionsToPrune helper
    const sample = [
      { version: "0.1.14", installedAt: "2026-12-10T00:00:00.000Z", sizeMb: 120 },
      { version: "0.1.15", installedAt: "2026-12-11T00:00:00.000Z", sizeMb: 130 },
      { version: "0.1.16", installedAt: "2026-12-12T00:00:00.000Z", sizeMb: 140 },
      { version: "0.1.17", installedAt: "2026-12-13T00:00:00.000Z", sizeMb: 150 },
      { version: "0.1.18-nightly.20261223.6670", installedAt: "2026-12-23T00:00:00.000Z", sizeMb: 160 },
    ];

    // Default 3 keeps 3 newest semver versions when newest is active
    expect(
      selectVersionsToPrune({
        installed: sample,
        activeVersion: "0.1.18-nightly.20261223.6670",
        maxRetainedVersions: 3,
      }).map((v) => v.version),
    ).toEqual(["0.1.15", "0.1.14"]);

    // When active version is older than top 3, active version is ALWAYS protected + 2 newest others kept
    expect(
      selectVersionsToPrune({
        installed: sample,
        activeVersion: "0.1.14",
        maxRetainedVersions: 3,
      }).map((v) => v.version),
    ).toEqual(["0.1.16", "0.1.15"]);

    // Protected pending update versions are never pruned
    expect(
      selectVersionsToPrune({
        installed: sample,
        activeVersion: "0.1.18-nightly.20261223.6670",
        maxRetainedVersions: 2,
        protectedVersions: new Set(["0.1.15"]),
      }).map((v) => v.version),
    ).toEqual(["0.1.17", "0.1.16", "0.1.14"]);

    // 0 = unlimited -> prunes nothing
    expect(
      selectVersionsToPrune({
        installed: sample,
        activeVersion: "0.1.18-nightly.20261223.6670",
        maxRetainedVersions: 0,
      }),
    ).toEqual([]);

    // 1 = keep only active
    expect(
      selectVersionsToPrune({
        installed: sample,
        activeVersion: "0.1.16",
        maxRetainedVersions: 1,
      }).map((v) => v.version),
    ).toEqual(["0.1.18-nightly.20261223.6670", "0.1.17", "0.1.15", "0.1.14"]);

    // 2. End-to-end API test: auto-prune on lowering maxRetainedVersions & POST /versions/prune
    const gw = await createTestGateway({
      envOverrides: { MAX_RETAINED_VERSIONS: "0" },
    });
    expect(gw.configStore.get().maxRetainedVersions).toBe(0);

    const versionsDir = path.join(gw.gatewayEnv.T3CODE_HOME, "runtime", "versions");
    await fs.mkdir(versionsDir, { recursive: true });
    const installedVers = ["0.1.14", "0.1.15", "0.1.16", "0.1.17", "0.1.18"];
    for (const ver of installedVers) {
      const slot = path.join(versionsDir, ver);
      await fs.mkdir(slot, { recursive: true });
      await fs.writeFile(path.join(slot, ".install-complete"), `${ver}\n`, "utf8");
      await fs.writeFile(path.join(slot, "t3"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    }
    await fs.symlink(
      path.join(versionsDir, "0.1.18"),
      path.join(gw.gatewayEnv.T3CODE_HOME, "runtime", "current"),
      "dir",
    );
    await gw.versionHub.syncInstalledRuntimePins();

    // Lower maxRetainedVersions from 0 -> 3 via PUT /settings -> immediately auto-prunes 0.1.14 & 0.1.15
    const setRetentionRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
      body: JSON.stringify({ maxRetainedVersions: 3 }),
    });
    expect(setRetentionRes.status).toBe(200);
    expect(gw.configStore.get().maxRetainedVersions).toBe(3);

    const remainingAfterRetention = (await fs.readdir(versionsDir)).sort();
    expect(remainingAfterRetention).toEqual(["0.1.16", "0.1.17", "0.1.18"]);

    const pinsAfterRetention = (
      await fs.readdir(path.join(gw.gatewayEnv.T3CODE_HOME, "runtime", ".gateway-pins"))
    ).sort();
    expect(pinsAfterRetention).toEqual(["0.1.16", "0.1.17", "0.1.18"]);

    // Overview returns maxRetainedVersions=3 and newest-first semver ordering
    const overview = await gw.versionHub.getOverview(false, { cachedRemoteOnly: true });
    expect(overview.maxRetainedVersions).toBe(3);
    expect(overview.installedVersions.map((v) => v.version)).toEqual(["0.1.18", "0.1.17", "0.1.16"]);

    // Pending linked self-update blocks one-click prune with 409 Conflict!
    await writePersistedServiceState(
      gw.gatewayEnv.T3CODE_HOME,
      {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.1.18",
        update: {
          id: "pending-test-1",
          fromVersion: "0.1.18",
          targetVersion: "0.1.19",
          dbPath: path.join(gw.gatewayEnv.T3CODE_HOME, "userdata", "statev2.sqlite"),
          status: "pending",
        },
      },
      undefined,
      gw.gatewayEnv.T3GW_DATA_DIR,
    );
    const blockedPrune = await fetch(`${gw.baseUrl}/_t3gw/api/v1/versions/prune`, {
      method: "POST",
      headers: { Cookie: gw.sessionCookie },
    });
    expect(blockedPrune.status).toBe(409);

    // Clear pending state, then run POST /_t3gw/api/v1/versions/prune (one-click clean inactive)
    await writePersistedServiceState(
      gw.gatewayEnv.T3CODE_HOME,
      {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.1.18",
      },
      undefined,
      gw.gatewayEnv.T3GW_DATA_DIR,
    );
    const pruneRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/versions/prune`, {
      method: "POST",
      headers: { Cookie: gw.sessionCookie },
    });
    expect(pruneRes.status).toBe(200);
    const pruneJson = (await pruneRes.json()) as {
      ok: boolean;
      deletedVersions: string[];
      freedMb: number;
      overview: { installedVersions: Array<{ version: string; active: boolean }> };
    };
    expect(pruneJson.ok).toBe(true);
    expect(pruneJson.deletedVersions.sort()).toEqual(["0.1.16", "0.1.17"]);
    expect(pruneJson.freedMb).toBeGreaterThanOrEqual(2);
    expect(pruneJson.overview.installedVersions.map((v) => v.version)).toEqual(["0.1.18"]);
    expect(pruneJson.overview.installedVersions[0]?.active).toBe(true);

    // Disk & pins contain ONLY active 0.1.18
    expect(await fs.readdir(versionsDir)).toEqual(["0.1.18"]);
    expect(
      await fs.readdir(path.join(gw.gatewayEnv.T3CODE_HOME, "runtime", ".gateway-pins")),
    ).toEqual(["0.1.18"]);

    // 3. [C1] Symlinked runtime/launchers pointing to a secret file NEVER discloses its content!
    const secretFile = path.join(gw.gatewayEnv.T3GW_DATA_DIR, "secret-canary.json");
    await fs.writeFile(secretFile, '{"sessionSecret":"SUPER_SECRET_CANARY"}\n', { mode: 0o600 });
    const launchersPath = path.join(gw.gatewayEnv.T3CODE_HOME, "runtime", "launchers");
    await fs.rm(launchersPath, { force: true });
    await fs.symlink(secretFile, launchersPath, "file");
    await gw.versionHub.syncInstalledRuntimePins();
    const launchersAfter = await fs.readFile(launchersPath, "utf8");
    expect(launchersAfter).not.toContain("SUPER_SECRET_CANARY");
    expect((await fs.lstat(launchersPath)).isSymbolicLink()).toBe(false);

    // 4. [H2] Explicit MAX_RETAINED_VERSIONS env var overrides existing persisted gateway.config.json
    const envOverrideStore = new ConfigStore(
      GatewayEnvSchema.parse({
        T3GW_DATA_DIR: gw.gatewayEnv.T3GW_DATA_DIR,
        MAX_RETAINED_VERSIONS: "0",
      }),
    );
    const reloadedCfg = await envOverrideStore.init();
    expect(reloadedCfg.maxRetainedVersions).toBe(0);

    // 5. [M1] On full variant, pruneInactiveVersions cleans obsolete CLI-only slots (< active)
    //    while preserving a newer staged CLI-only slot (> active) for background .deb upgrade
    const gwFull = await createTestGateway({ variant: "full" });
    const fullVersionsDir = path.join(gwFull.gatewayEnv.T3CODE_HOME, "runtime", "versions");
    await fs.mkdir(fullVersionsDir, { recursive: true });
    // Active complete full slot 0.1.18
    const activeFullSlot = path.join(fullVersionsDir, "0.1.18");
    await fs.mkdir(activeFullSlot, { recursive: true });
    await fs.writeFile(path.join(activeFullSlot, ".install-complete"), "0.1.18\n", "utf8");
    await fs.writeFile(path.join(activeFullSlot, "t3-server-launcher"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.writeFile(path.join(activeFullSlot, "t3"), "#!/bin/sh\n", { mode: 0o755 });
    await fs.symlink(activeFullSlot, path.join(gwFull.gatewayEnv.T3CODE_HOME, "runtime", "current"), "dir");
    // Obsolete CLI-only slot 0.1.15 (< active, no t3-server-launcher)
    const oldCliSlot = path.join(fullVersionsDir, "0.1.15");
    await fs.mkdir(oldCliSlot, { recursive: true });
    await fs.writeFile(path.join(oldCliSlot, ".install-complete"), "0.1.15\n", "utf8");
    await fs.writeFile(path.join(oldCliSlot, "t3"), "#!/bin/sh\n", { mode: 0o755 });
    // Newer upstream staged CLI-only slot 0.1.19 (> active, no t3-server-launcher yet)
    const stagedNewSlot = path.join(fullVersionsDir, "0.1.19");
    await fs.mkdir(stagedNewSlot, { recursive: true });
    await fs.writeFile(path.join(stagedNewSlot, ".install-complete"), "0.1.19\n", "utf8");
    await fs.writeFile(path.join(stagedNewSlot, "t3"), "#!/bin/sh\n", { mode: 0o755 });

    const fullPruneRes = await gwFull.versionHub.pruneInactiveVersions();
    expect(fullPruneRes.deletedVersions).toEqual(["0.1.15"]);
    expect((await fs.readdir(fullVersionsDir)).sort()).toEqual(["0.1.18", "0.1.19"]);
  });

  it("7. Exposes session idle metadata, supports multi-select bulk revoke, one-click idle pruning, and automatic idle session pruning", async () => {
    expect(isSafeSessionId("fde85fb0-1da6-4295-aae9-528d7a2dae51")).toBe(true);
    expect(isSafeSessionId("--force")).toBe(false);
    expect(isSafeSessionId("-v")).toBe(false);
    expect(isSafeSessionId("foo/bar")).toBe(false);

    const nowMs = Date.now();
    const isoAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();
    let mockSessions: Array<Record<string, unknown>> = [
      {
        sessionId: "sess-stale-web-1",
        method: "browser-session-cookie",
        subject: "one-time-token",
        connected: false,
        issuedAt: isoAgo(20),
        lastConnectedAt: isoAgo(12),
        expiresAt: isoAgo(-10),
        client: { label: "gw-web:11111111", ipAddress: "10.0.0.5", os: "Android", browser: "Edge" },
      },
      {
        sessionId: "sess-online-now",
        method: "browser-session-cookie",
        subject: "one-time-token",
        connected: true,
        issuedAt: isoAgo(15),
        lastConnectedAt: isoAgo(10),
        expiresAt: isoAgo(-15),
        client: { label: "gw-web:22222222", ipAddress: "192.168.1.10", os: "Windows", browser: "Chrome" },
      },
      {
        sessionId: "sess-fresh-never",
        method: "dpop-access-token",
        subject: "one-time-token",
        connected: false,
        issuedAt: new Date(nowMs - 60_000).toISOString(),
        lastConnectedAt: null,
        expiresAt: isoAgo(-29),
        client: { label: "gw-manual-qr", ipAddress: "192.168.1.20", os: "macOS", browser: "Electron" },
      },
      {
        sessionId: "sess-cloud-old",
        method: "dpop-access-token",
        subject: "cloud-connect",
        connected: false,
        issuedAt: isoAgo(14),
        lastConnectedAt: isoAgo(14),
        expiresAt: isoAgo(-1),
        client: { label: "T3 Connect", ipAddress: "188.253.5.53", os: "Windows", browser: "Electron" },
      },
      {
        sessionId: "sess-vnc-old",
        method: "dpop-access-token",
        subject: "one-time-token",
        connected: false,
        issuedAt: isoAgo(20),
        lastConnectedAt: isoAgo(15),
        expiresAt: isoAgo(-10),
        client: { label: "gw-vnc-desktop", ipAddress: "127.0.0.1", os: "Linux", browser: "Electron" },
      },
      {
        sessionId: "sess-stale-web-2",
        method: "browser-session-cookie",
        subject: "one-time-token",
        connected: false,
        issuedAt: isoAgo(18),
        lastConnectedAt: null,
        expiresAt: isoAgo(-12),
        client: { label: "gw-web:33333333", ipAddress: "10.0.0.8" },
      },
      {
        // Legacy T3 version omitting connected & lastConnectedAt -> MUST fail closed (never pruned!)
        sessionId: "sess-legacy-no-telemetry",
        method: "browser-session-cookie",
        subject: "one-time-token",
        issuedAt: isoAgo(25),
        expiresAt: isoAgo(-5),
        client: { label: "gw-web:legacy" },
      },
    ];

    const revokedCalls: string[] = [];
    const mockExecutor: CommandExecutor = {
      async runT3Auth(args) {
        if (args[0] === "session" && args[1] === "list") {
          return { code: 0, stdout: JSON.stringify(mockSessions), stderr: "" };
        }
        if (args[0] === "pairing" && args[1] === "list") {
          return { code: 0, stdout: "[]", stderr: "" };
        }
        if (args[0] === "session" && args[1] === "revoke") {
          const targetId = args[2] ?? "";
          revokedCalls.push(targetId);
          mockSessions = mockSessions.filter((s) => s.sessionId !== targetId);
          return { code: 0, stdout: "{}", stderr: "" };
        }
        return { code: 1, stdout: "", stderr: "unexpected command" };
      },
    };

    const gw = await createTestGateway({ authExecutor: mockExecutor });

    // 1. GET /access/sessions returns enriched metadata sorted online-first then most-recent activity
    const listRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions`, {
      headers: { Cookie: gw.sessionCookie },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      sessions: Array<{ id: string; connected?: boolean; lastConnectedAt?: string | null; client?: { ipAddress?: string } }>;
      settings: { sessionAutoPruneDays: number };
    };
    expect(listJson.settings.sessionAutoPruneDays).toBe(0);
    expect(listJson.sessions[0]?.id).toBe("sess-online-now");
    expect(listJson.sessions[0]?.connected).toBe(true);
    expect(listJson.sessions[1]?.id).toBe("sess-fresh-never");
    expect(listJson.sessions[1]?.lastConnectedAt).toBeNull();
    expect(listJson.sessions[0]?.client?.ipAddress).toBe("192.168.1.10");

    // 2. CLI flag-like session ID is rejected 400 on single & batch revoke
    expect(
      (
        await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions/--force`, {
          method: "DELETE",
          headers: { Cookie: gw.sessionCookie },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions/revoke-batch`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
          body: JSON.stringify({ sessionIds: ["--force"] }),
        })
      ).status,
    ).toBe(400);

    // 3. Enabling sessionAutoPruneDays=7 via PUT /settings protects online, cloud-connect & gw-vnc-desktop,
    //    and immediately prunes stale gw-web sessions!
    const autoSaveRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
      body: JSON.stringify({ sessionAutoPruneDays: 7 }),
    });
    expect(autoSaveRes.status).toBe(200);
    const autoSaveJson = (await autoSaveRes.json()) as {
      serverTimeMs?: number;
      immediateSessionPrune?: { revokedCount: number; failedCount: number; remainingAsync: boolean };
    };
    expect(typeof autoSaveJson.serverTimeMs).toBe("number");
    expect(autoSaveJson.immediateSessionPrune).toEqual({
      revokedCount: 2,
      failedCount: 0,
      remainingAsync: false,
    });
    expect(gw.configStore.get().sessionAutoPruneDays).toBe(7);
    expect(revokedCalls.sort()).toEqual(["sess-stale-web-1", "sess-stale-web-2"]);
    expect(mockSessions.map((s) => s.sessionId).sort()).toEqual([
      "sess-cloud-old",
      "sess-fresh-never",
      "sess-legacy-no-telemetry",
      "sess-online-now",
      "sess-vnc-old",
    ]);

    // 4. Manual POST /access/sessions/prune-idle (idleDays=7) cleans sess-vnc-old while keeping online, fresh, cloud-connect & legacy no-telemetry!
    const manualPruneRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions/prune-idle`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
      body: JSON.stringify({ idleDays: 7 }),
    });
    expect(manualPruneRes.status).toBe(200);
    const manualPruneJson = (await manualPruneRes.json()) as {
      ok: boolean;
      revokedIds: string[];
      skippedCount: number;
      remainingCount?: number;
      serverTimeMs?: number;
      sessions: Array<{ id: string }>;
    };
    expect(manualPruneJson.ok).toBe(true);
    expect(manualPruneJson.revokedIds).toEqual(["sess-vnc-old"]);
    expect(manualPruneJson.skippedCount).toBe(3); // online + cloud-connect + legacy missing telemetry
    expect(manualPruneJson.remainingCount).toBe(0);
    expect(typeof manualPruneJson.serverTimeMs).toBe("number");
    expect(manualPruneJson.sessions.map((s) => s.id).sort()).toEqual([
      "sess-cloud-old",
      "sess-fresh-never",
      "sess-legacy-no-telemetry",
      "sess-online-now",
    ]);

    // 5. Multi-select POST /access/sessions/revoke-batch revokes explicitly chosen IDs cleanly (including dedup)
    const batchRes = await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions/revoke-batch`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
      body: JSON.stringify({
        sessionIds: ["sess-fresh-never", "sess-cloud-old", "sess-fresh-never"],
      }),
    });
    expect(batchRes.status).toBe(200);
    const batchJson = (await batchRes.json()) as {
      ok: boolean;
      revokedIds: string[];
      sessions: Array<{ id: string }>;
    };
    expect(batchJson.ok).toBe(true);
    expect(batchJson.revokedIds.sort()).toEqual(["sess-cloud-old", "sess-fresh-never"]);
    expect(batchJson.sessions.map((s) => s.id).sort()).toEqual([
      "sess-legacy-no-telemetry",
      "sess-online-now",
    ]);

    // 5b. Unhealthy supervisor rejects POST /access/sessions/prune-idle with 503 UPSTREAM_UNAVAILABLE
    (gw.supervisor as unknown as { state: string }).state = "starting";
    const unhealthyPrune = await fetch(`${gw.baseUrl}/_t3gw/api/v1/access/sessions/prune-idle`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: gw.sessionCookie },
      body: JSON.stringify({ idleDays: 7 }),
    });
    expect(unhealthyPrune.status).toBe(503);
    (gw.supervisor as unknown as { state: string }).state = "healthy";

    // 6. SESSION_AUTO_PRUNE_DAYS env var overrides existing persisted config cleanly
    const envStore = new ConfigStore(
      GatewayEnvSchema.parse({
        T3GW_DATA_DIR: gw.gatewayEnv.T3GW_DATA_DIR,
        SESSION_AUTO_PRUNE_DAYS: "30",
      }),
    );
    expect((await envStore.init()).sessionAutoPruneDays).toBe(30);
  });
});
