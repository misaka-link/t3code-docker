import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_PROVIDER_CATALOG,
  CHROMIUM_SUPPORTED_LOCALES,
  GATEWAY_API_PREFIX,
  GatewayEnvSchema,
} from "@t3-docker/shared";
import { buildGatewayApp } from "../src/app.js";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import {
  T3ConnectService,
  supportsHostEnrollment,
} from "../src/connect/t3-connect-service.js";
import {
  buildBrowserLocaleBundle,
  normalizeBrowserLocale,
  toT3ClientLanguage,
} from "../src/desktop/browser-locale.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import { ProviderToolchainService } from "../src/providers/provider-service.js";
import {
  GATEWAY_SESSION_COOKIE,
  GatewayAuthService,
} from "../src/security/auth-service.js";
import {
  SnapshotService,
  shouldExcludeUserdataEntry,
} from "../src/snapshots/snapshot-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import { ClientSyncService } from "../src/sync/client-sync-service.js";
import { VersionHubService } from "../src/versions/version-hub.js";

describe("v0.2.3 Upstream T3 Code 0.1.15 / 0.1.16-nightly Adaptations", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  describe("Adaptation 1: T3 Connect Email Host Enrollment (`t3 connect --for`) & `connect publish` CLI flags", () => {
    it("evaluates supportsHostEnrollment accurately across T3 versions", () => {
      expect(supportsHostEnrollment(null)).toBe(true);
      expect(supportsHostEnrollment("0.1.15")).toBe(true);
      expect(supportsHostEnrollment("v0.1.15")).toBe(true);
      expect(supportsHostEnrollment("0.1.16-nightly.20261208.5927")).toBe(true);
      expect(supportsHostEnrollment("0.2.0")).toBe(true);
      expect(supportsHostEnrollment("1.0.0")).toBe(true);
      expect(supportsHostEnrollment("0.1.14")).toBe(false);
      expect(supportsHostEnrollment("0.1.14-nightly.20261201.1")).toBe(false);
      expect(supportsHostEnrollment("0.1.13")).toBe(false);
    });

    it("creates, polls, cancels email host enrollment via Fastify API and uses `--disable` for `connect publish`", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v023-connect-"));
      tempDirs.push(tmp);

      const mockBin = path.join(tmp, "mock-t3.mjs");
      const mockStateFile = path.join(tmp, "mock-connect-state.json");
      const mockPublishLog = path.join(tmp, "mock-publish-args.json");

      await fs.writeFile(
        mockBin,
        [
          `#!${process.execPath}`,
          "import fs from 'node:fs';",
          `const stateFile = ${JSON.stringify(mockStateFile)};`,
          `const publishLog = ${JSON.stringify(mockPublishLog)};`,
          "const args = process.argv.slice(2);",
          "function readState() {",
          "  try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { linked: false, hostReq: null, version: '0.1.15' }; }",
          "}",
          "function writeState(s) { fs.writeFileSync(stateFile, JSON.stringify(s, null, 2)); }",
          "const st = readState();",
          "if (args[0] === '--version') {",
          "  console.log(st.version);",
          "  process.exit(0);",
          "}",
          "if (args[0] === 'connect' && args[1] === 'status') {",
          "  console.log(JSON.stringify({ desired: st.linked, authenticated: st.linked, linked: st.linked, revoked: false, publishAgentActivity: Boolean(st.publish) }));",
          "  process.exit(0);",
          "}",
          "if (args[0] === 'auth' && args[1] === 'connect-device' && args[2] === 'list') {",
          "  console.log('[]');",
          "  process.exit(0);",
          "}",
          "if (args[0] === 'connect' && args[1] === 'link' && args.includes('--headless')) {",
          "  console.log('Open this URL on any browser:\\nhttps://accounts.t3.codes/device\\nCode: WXYZ-9999');",
          "  setTimeout(() => process.exit(1), 5000);",
          "} else {",
          "  if (args[0] === 'connect' && args.includes('--for')) {",
          "    const idx = args.indexOf('--for');",
          "    const email = args[idx + 1] || '';",
          "    if (email === 'refused@example.com') {",
          "      console.error('No T3 account matches that email.');",
          "      process.exit(1);",
          "    }",
          "    if (email === 'revoked-link@example.com') {",
          "      console.log(JSON.stringify({ status: 'already_linked', message: 'This machine is already linked to T3 Connect. Nothing changed.' }));",
          "      process.exit(0);",
          "    }",
          "    const masked = email[0] + '***@' + email.split('@')[1];",
          "    st.hostReq = {",
          "      requestId: 'req-0115-abc',",
          "      status: 'pending',",
          "      code: 'K9M2-P4X7',",
          "      for: masked,",
          "      expiresAt: '2026-12-09T03:00:00.000Z',",
          "      lastError: null,",
          "    };",
          "    writeState(st);",
          "    console.log(JSON.stringify(st.hostReq));",
          "    process.exit(0);",
          "  }",
          "  if (args[0] === 'connect' && args[1] === 'request' && args[2] === 'status') {",
          "    if (!st.hostReq) {",
          "      console.error('No T3 Connect request on this machine.');",
          "      process.exit(1);",
          "    }",
          "    console.log(JSON.stringify(st.hostReq));",
          "    process.exit(0);",
          "  }",
          "  if (args[0] === 'connect' && args[1] === 'request' && args[2] === 'cancel') {",
          "    if (!st.hostReq) {",
          "      console.error('No active T3 Connect request on this machine.');",
          "      process.exit(1);",
          "    }",
          "    st.hostReq = { ...st.hostReq, status: 'canceled' };",
          "    writeState(st);",
          "    console.log(JSON.stringify(st.hostReq));",
          "    process.exit(0);",
          "  }",
          "  if (args[0] === 'connect' && args[1] === 'publish') {",
          "    let prev = [];",
          "    try { prev = JSON.parse(fs.readFileSync(publishLog, 'utf8')); } catch {}",
          "    prev.push(args);",
          "    fs.writeFileSync(publishLog, JSON.stringify(prev));",
          "    st.publish = !args.includes('--disable');",
          "    writeState(st);",
          "    process.exit(0);",
          "  }",
          "  process.exit(0);",
          "}",
        ].join("\n"),
        { mode: 0o755 },
      );

      const gatewayEnv = GatewayEnvSchema.parse({
        PROXY_PORT: 3080,
        T3_UPSTREAM_PORT: 13773,
        T3GW_VARIANT: "headless",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
        CODER_USER: "",
        T3_BIN_PATH: mockBin,
      });

      const configStore = new ConfigStore(gatewayEnv);
      await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
      await configStore.init();
      const authService = new GatewayAuthService(gatewayEnv.T3GW_DATA_DIR);
      await authService.init();
      await authService.setPassword("admin123456", false);
      const token = authService.issueSessionToken().token;

      const authBridge = new T3AuthBridge(gatewayEnv, configStore);
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      await supervisor.detectInstalledVersion();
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

      const headers = {
        cookie: `${GATEWAY_SESSION_COOKIE}=${token}`,
        host: "localhost:3080",
        origin: "http://localhost:3080",
      };

      try {
        // 1. Initial status reports hostRequestSupported: true, hostRequest: null
        const initialRes = await app.inject({
          method: "GET",
          url: `${GATEWAY_API_PREFIX}/connect/status`,
          headers,
        });
        expect(initialRes.statusCode).toBe(200);
        const initialBody = initialRes.json() as {
          hostRequestSupported?: boolean;
          hostRequest?: unknown;
        };
        expect(initialBody.hostRequestSupported).toBe(true);
        expect(initialBody.hostRequest).toBeNull();

        // 1b. Idempotent cancel when no host request exists yet
        const emptyCancelRes = await app.inject({
          method: "DELETE",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
        });
        expect(emptyCancelRes.statusCode).toBe(200);

        // 2. Rejects malformed email with HTTP 400 VALIDATION_ERROR
        const invalidRes = await app.inject({
          method: "POST",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
          payload: { email: "not-an-email" },
        });
        expect(invalidRes.statusCode).toBe(400);

        // 3. Rejects CLI refusal cleanly with HTTP 400
        const refusedRes = await app.inject({
          method: "POST",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
          payload: { email: "refused@example.com" },
        });
        expect(refusedRes.statusCode).toBe(400);
        expect((refusedRes.json() as { error: string }).error).toContain(
          "No T3 account matches that email.",
        );

        // 4. Start headless Device-Code flow, then supersede with email host enrollment -> must NOT poison deviceAuth.error
        const toggleOnRes = await app.inject({
          method: "POST",
          url: `${GATEWAY_API_PREFIX}/connect/toggle`,
          headers,
          payload: { enabled: true, restartImmediately: false },
        });
        expect(toggleOnRes.statusCode).toBe(200);
        expect((toggleOnRes.json() as { state: string }).state).toBe("authorizing");

        // Creates pending host enrollment request and returns verification code (without deviceAuth error)
        const createRes = await app.inject({
          method: "POST",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
          payload: { email: "misaka@example.com" },
        });
        expect(createRes.statusCode).toBe(200);
        await new Promise((r) => setTimeout(r, 80));
        const polledStatusRes = await app.inject({
          method: "GET",
          url: `${GATEWAY_API_PREFIX}/connect/status`,
          headers,
        });
        const createdStatus = polledStatusRes.json() as {
          deviceAuth?: { error?: string | null } | null;
          hostRequest?: {
            requestId: string;
            status: string;
            code: string;
            forAddress: string;
          } | null;
        };
        expect(createdStatus.deviceAuth).toBeNull();
        expect(createdStatus.hostRequest).toMatchObject({
          requestId: "req-0115-abc",
          status: "pending",
          code: "K9M2-P4X7",
          forAddress: "m***@example.com",
        });

        // 4b. `already_linked` exit-0 while not actually linked (e.g. revoked) surfaces HTTP 400
        const staleLinkRes = await app.inject({
          method: "POST",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
          payload: { email: "revoked-link@example.com" },
        });
        expect(staleLinkRes.statusCode).toBe(400);

        // 5. Cancels active request cleanly (normalizing US `canceled` -> `cancelled`) and idempotently handles empty cancel
        const cancelRes = await app.inject({
          method: "DELETE",
          url: `${GATEWAY_API_PREFIX}/connect/host-request`,
          headers,
        });
        expect(cancelRes.statusCode).toBe(200);
        expect(
          (cancelRes.json() as { hostRequest?: { status: string } | null }).hostRequest?.status,
        ).toBe("cancelled");

        // 6. Verify `t3 connect publish` CLI fallback passes boolean `--disable` instead of positional `on`/`off`
        await connectService.updatePreferences({ publishAgentActivity: true });
        await connectService.updatePreferences({ publishAgentActivity: false });
        const recordedPublishCalls = JSON.parse(
          await fs.readFile(mockPublishLog, "utf8"),
        ) as string[][];
        expect(recordedPublishCalls).toHaveLength(2);
        expect(recordedPublishCalls[0]).toEqual([
          "connect",
          "publish",
          "--base-dir",
          gatewayEnv.T3CODE_HOME,
        ]);
        expect(recordedPublishCalls[1]).toEqual([
          "connect",
          "publish",
          "--disable",
          "--base-dir",
          gatewayEnv.T3CODE_HOME,
        ]);

        // 7. When active T3 version is < 0.1.15, disables hostRequestSupported and returns 400 on POST
        await fs.mkdir(path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.14"), {
          recursive: true,
        });
        await fs.writeFile(
          path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.14", ".install-complete"),
          "0.1.14\n",
        );
        await fs.symlink(
          path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", "0.1.14"),
          path.join(gatewayEnv.T3CODE_HOME, "runtime", "current"),
          "dir",
        );
        // Simulate supervisor activeVersion updated to 0.1.14
        await fs.writeFile(
          mockStateFile,
          JSON.stringify({ linked: false, hostReq: null, version: "0.1.14" }),
        );
        const oldSupervisor = new T3ProcessSupervisor(
          GatewayEnvSchema.parse({ ...gatewayEnv, T3_BIN_PATH: "" }),
          configStore,
        );
        await oldSupervisor.detectInstalledVersion();
        const oldConnect = new T3ConnectService(gatewayEnv, configStore, oldSupervisor);
        const oldStatus = await oldConnect.getStatus();
        expect(oldStatus.hostRequestSupported).toBe(false);
        expect(oldStatus.hostRequest).toBeNull();
        await expect(oldConnect.requestHostEnrollment("misaka@example.com")).rejects.toThrow(
          /requires >= 0\.1\.15/,
        );
      } finally {
        await app.close();
      }
    });
  });

  describe("Adaptation 2: Provider Catalog (`Cursor`, removed `Grok`) & Managed Codex Runtime", () => {
    it("replaces deprecated Grok CLI with built-in Cursor in AGENT_PROVIDER_CATALOG", () => {
      const ids = AGENT_PROVIDER_CATALOG.map((p) => p.id);
      expect(ids).toContain("cursor");
      expect(ids).not.toContain("grok");
      const cursorItem = AGENT_PROVIDER_CATALOG.find((p) => p.id === "cursor");
      expect(cursorItem?.managedByT3).toBe(true);
    });

    it("detects T3-managed Codex (`$T3CODE_HOME/tools/codex`) and built-in Cursor SDK while guarding against path traversal", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v023-providers-"));
      tempDirs.push(tmp);

      const gatewayEnv = GatewayEnvSchema.parse({
        PROXY_PORT: 3080,
        T3GW_VARIANT: "headless",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
        CODER_USER: "",
      });

      const configStore = new ConfigStore(gatewayEnv);
      await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const providerService = new ProviderToolchainService(gatewayEnv, configStore, supervisor);

      expect(await providerService.probeManagedCodexVersion()).toBeNull();

      const codexRoot = path.join(gatewayEnv.T3CODE_HOME, "tools", "codex");
      await fs.mkdir(codexRoot, { recursive: true });

      // Path traversal in active.json must be rejected
      await fs.writeFile(
        path.join(codexRoot, "active.json"),
        JSON.stringify({ version: "../evil" }),
      );
      expect(await providerService.probeManagedCodexVersion()).toBeNull();

      // Seed valid T3 CodexInstallation layout (`0.166.0/bin/codex`, `codex-package.json`, `.install-complete.json`)
      const v166Dir = path.join(codexRoot, "0.166.0");
      await fs.mkdir(path.join(v166Dir, "bin"), { recursive: true });
      const codexBin = path.join(v166Dir, "bin", "codex");
      await fs.writeFile(codexBin, "#!/bin/sh\necho 'codex 0.166.0'\n", { mode: 0o755 });
      await fs.writeFile(
        path.join(v166Dir, "codex-package.json"),
        JSON.stringify({
          layoutVersion: 1,
          version: "0.166.0",
          target: "x86_64-unknown-linux-musl",
          entrypoint: "bin/codex",
        }),
      );
      await fs.writeFile(
        path.join(v166Dir, ".install-complete.json"),
        JSON.stringify({
          version: "0.166.0",
          target: "x86_64-unknown-linux-musl",
          sha256: "deadbeef",
        }),
      );
      await fs.writeFile(
        path.join(codexRoot, "active.json"),
        JSON.stringify({ version: "0.166.0" }),
      );

      expect(await providerService.probeManagedCodexVersion()).toBe("0.166.0 (managed)");

      // Fallback directory scan still detects completed install when active.json is missing
      await fs.rm(path.join(codexRoot, "active.json"), { force: true });
      expect(await providerService.probeManagedCodexVersion()).toBe("0.166.0 (managed)");

      // Symlinked binary escaping codexRoot must be rejected
      await fs.rm(codexBin, { force: true });
      await fs.symlink("/bin/sh", codexBin);
      expect(await providerService.probeManagedCodexVersion()).toBeNull();
      await fs.rm(codexBin, { force: true });
      await fs.writeFile(codexBin, "#!/bin/sh\necho 'codex 0.166.0'\n", { mode: 0o755 });
      expect(await providerService.probeManagedCodexVersion()).toBe("0.166.0 (managed)");

      // Missing or mismatched `.install-complete.json` version must be rejected
      await fs.writeFile(
        path.join(v166Dir, ".install-complete.json"),
        JSON.stringify({
          version: "0.165.0",
          target: "x86_64-unknown-linux-musl",
          sha256: "deadbeef",
        }),
      );
      expect(await providerService.probeManagedCodexVersion()).toBeNull();
      await fs.rm(path.join(v166Dir, ".install-complete.json"), { force: true });
      expect(await providerService.probeManagedCodexVersion()).toBeNull();

      // Built-in Cursor SDK version gating (>= 0.1.14 -> "built-in SDK", 0.1.13 -> null when no CLI on PATH)
      const runtimeVersions = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions");
      const v15Slot = path.join(runtimeVersions, "0.1.15");
      const v13Slot = path.join(runtimeVersions, "0.1.13");
      const currentLink = path.join(gatewayEnv.T3CODE_HOME, "runtime", "current");
      await fs.mkdir(v15Slot, { recursive: true });
      await fs.mkdir(v13Slot, { recursive: true });
      await fs.symlink(v15Slot, currentLink, "dir");

      const overview015 = await providerService.getOverview();
      const cursor015 = overview015.agents.find((a) => a.id === "cursor");
      expect(cursor015?.installed).toBe(true);

      await fs.rm(currentLink, { force: true });
      await fs.symlink(v13Slot, currentLink, "dir");
      const overview013 = await providerService.getOverview();
      const cursor013 = overview013.agents.find((a) => a.id === "cursor");
      if (cursor013?.version === "built-in SDK") {
        throw new Error("Cursor built-in SDK must not be reported for T3 0.1.13");
      }
    });
  });

  describe("Adaptation 3 & 5: Snapshot Exclusions (`.part`, TTS/Codex Caches) & Client Sync Allowlist", () => {
    it("excludes partial `.part` downloads, TTS runtime/model caches, and managed Codex artifacts from snapshots", () => {
      expect(
        shouldExcludeUserdataEntry(
          "speech/models/kokoro-v1.gguf.9a8b7c6d-1234.part",
          "full",
        ),
      ).toBe(true);
      expect(shouldExcludeUserdataEntry("downloads/archive.tar.gz.abcd.part", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("speech/runtime/libggml-vulkan.so", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("speech/cache/utterance-1.wav", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("audio-cpp/libaudiocpp.so.0.1.0", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("caches/codex-local-probe.json", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("providers/codex/versions/0.166.0/bin/codex", "full")).toBe(
        true,
      );
      expect(shouldExcludeUserdataEntry("providers/codex/0.166.0/codex-package.json", "full")).toBe(
        true,
      );
      expect(
        shouldExcludeUserdataEntry("providers/codex/0.166.0/.install-complete.json", "full"),
      ).toBe(true);
      expect(shouldExcludeUserdataEntry("providers/codex/0.166.0/bin/codex", "full")).toBe(true);
      expect(shouldExcludeUserdataEntry("providers/codex/active.json", "full")).toBe(true);

      // User configs & credentials remain preserved
      expect(shouldExcludeUserdataEntry("settings.json", "full")).toBe(false);
      expect(shouldExcludeUserdataEntry("client-settings.json", "config")).toBe(false);
      expect(shouldExcludeUserdataEntry("speech/preferences.json", "full")).toBe(false);
    });

    it("syncs newly audited safe `t3code:*` UI/layout keys while blocking auth/runtime keys", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-v023-sync-"));
      tempDirs.push(tmp);

      const gatewayEnv = GatewayEnvSchema.parse({
        PROXY_PORT: 3080,
        T3GW_VARIANT: "headless",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
        CODER_USER: "",
      });
      const configStore = new ConfigStore(gatewayEnv);
      await fs.mkdir(gatewayEnv.T3_WORKSPACE, { recursive: true });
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
          "t3code:sidebar:collapsed-groups": '["archived"]',
          "t3code:diff-file-tree-width": "280",
          "t3code:diff-panel-state:v1": '{"split":true}',
          "t3code:preview-panel-width": "520",
          "t3code:issue-panel-width": "420",
          "t3code:pull-request-panel-width": "460",
          "t3code:pull-request-comment-filter:v1": '"unresolved"',
          "t3code:usage-page-preferences:v1": '{"range":"30d"}',
          "t3code:prompt-stash:v2": "{}" ,
          "t3code:prompt-link-opener": '"cursor"',
          "t3code:last-editor": '"vscode"',
          "t3code:connect-onboarding-opt-out:v1": "true",
          "t3code:cloud-auth": "MUST_NOT_SYNC",
          "t3code:connection-runtime": "MUST_NOT_SYNC",
        },
      });

      expect(state.webExtras["t3code:sidebar:collapsed-groups"]).toBe('["archived"]');
      expect(state.webExtras["t3code:diff-panel-state:v1"]).toBe('{"split":true}');
      expect(state.webExtras["t3code:usage-page-preferences:v1"]).toBe('{"range":"30d"}');
      expect(state.webExtras["t3code:prompt-stash:v2"]).toBe("{}");
      expect(state.webExtras["t3code:connect-onboarding-opt-out:v1"]).toBe("true");
      expect(state.webExtras["t3code:cloud-auth"]).toBeUndefined();
      expect(state.webExtras["t3code:connection-runtime"]).toBeUndefined();
    });
  });

  describe("Adaptation 4: Swedish (`sv` / `sv_SE.UTF-8`) Desktop & Chromium Locale Parity", () => {
    it("normalizes Swedish locale variants and generates `sv_SE.UTF-8` POSIX environment", () => {
      expect(CHROMIUM_SUPPORTED_LOCALES).toContain("sv");
      expect(normalizeBrowserLocale("sv")).toBe("sv");
      expect(normalizeBrowserLocale("sv-SE")).toBe("sv");
      expect(normalizeBrowserLocale("sv_SE.UTF-8")).toBe("sv");
      expect(normalizeBrowserLocale("sv-FI")).toBe("sv");
      expect(toT3ClientLanguage("sv")).toBe("sv");
      expect(toT3ClientLanguage("sv-SE")).toBe("sv");

      const bundle = buildBrowserLocaleBundle("sv");
      expect(bundle).toEqual({
        bcp47: "sv",
        chromiumArgs: ["--lang=sv", "--accept-lang=sv"],
        envOverrides: {
          LANG: "sv_SE.UTF-8",
          LANGUAGE: "sv_SE:sv",
        },
      });
    });
  });
});
