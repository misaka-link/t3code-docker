import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayEnvSchema } from "@t3-docker/shared";
import { T3AuthBridge } from "../src/auth-bridge/t3-auth-bridge.js";
import { ConfigStore } from "../src/config/config-store.js";
import {
  buildBrowserLocaleBundle,
  normalizeBrowserLocale,
  toT3ClientLanguage,
} from "../src/desktop/browser-locale.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import {
  ProviderToolchainService,
  supportsNativeT3McpServers,
} from "../src/providers/provider-service.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";
import {
  ClientSyncService,
  applyChromiumLevelDbLogBuffer,
} from "../src/sync/client-sync-service.js";
import {
  filterAndClassifyRelease,
  type GithubReleasePayload,
} from "../src/versions/version-hub.js";

describe("Upstream T3 Code 0.1.14-nightly Adaptations", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  describe("Adaptation 1: filterAndClassifyRelease", () => {
    const baseRelease = (overrides: Partial<GithubReleasePayload>): GithubReleasePayload => ({
      tag_name: "v0.1.13",
      prerelease: false,
      draft: false,
      published_at: "2026-11-30T00:00:00Z",
      body: "Release notes",
      assets: [
        {
          name: "T3-Code-0.1.13-amd64.deb",
          size: 150 * 1024 * 1024,
          browser_download_url: "https://example.invalid/T3-Code-0.1.13-amd64.deb",
        },
        {
          name: "t3-0.1.13-linux-x64.tar.gz",
          size: 40 * 1024 * 1024,
          browser_download_url: "https://example.invalid/t3-0.1.13-linux-x64.tar.gz",
        },
      ],
      ...overrides,
    });

    it("rejects mobile android-beta tags, drafts, previews, and non-nightly prereleases", () => {
      const androidBeta = baseRelease({
        tag_name: "android-beta-831",
        prerelease: false,
        assets: [
          {
            name: "t3-android-beta-831.apk",
            size: 25 * 1024 * 1024,
            browser_download_url: "https://example.invalid/app.apk",
          },
        ],
      });
      expect(filterAndClassifyRelease(androidBeta, "stable", "full", "x64")).toBeNull();
      expect(filterAndClassifyRelease(androidBeta, "nightly", "full", "x64")).toBeNull();

      const draftRel = baseRelease({ draft: true });
      expect(filterAndClassifyRelease(draftRel, "stable", "full", "x64")).toBeNull();

      const previewRel = baseRelease({
        tag_name: "v0.1.14-preview.123",
        prerelease: true,
        assets: [],
      });
      expect(filterAndClassifyRelease(previewRel, "stable", "full", "x64")).toBeNull();
      expect(filterAndClassifyRelease(previewRel, "nightly", "full", "x64")).toBeNull();

      const rcRel = baseRelease({
        tag_name: "v0.1.14-rc.1",
        prerelease: true,
        assets: [
          {
            name: "T3-Code-0.1.14-rc.1-amd64.deb",
            size: 100 * 1024 * 1024,
            browser_download_url: "https://example.invalid/rc.deb",
          },
        ],
      });
      expect(filterAndClassifyRelease(rcRel, "stable", "full", "x64")).toBeNull();
      expect(filterAndClassifyRelease(rcRel, "nightly", "full", "x64")).toBeNull();

      const prereleaseFlagOnly = baseRelease({
        tag_name: "v0.1.14",
        prerelease: true,
        assets: [
          {
            name: "T3-Code-0.1.14-amd64.deb",
            size: 100 * 1024 * 1024,
            browser_download_url: "https://example.invalid/0114.deb",
          },
        ],
      });
      expect(filterAndClassifyRelease(prereleaseFlagOnly, "stable", "full", "x64")).toBeNull();
      expect(filterAndClassifyRelease(prereleaseFlagOnly, "nightly", "full", "x64")).toBeNull();
    });

    it("accepts valid stable and nightly releases and verifies platform asset availability", () => {
      const stableRel = baseRelease({});
      const fullStable = filterAndClassifyRelease(stableRel, "stable", "full", "x64");
      expect(fullStable).toEqual({
        version: "0.1.13",
        tagName: "v0.1.13",
        channel: "stable",
        publishedAt: "2026-11-30T00:00:00Z",
        notesSummary: "Release notes",
        assetName: "T3-Code-0.1.13-amd64.deb",
        assetSizeMb: 150,
      });
      expect(filterAndClassifyRelease(stableRel, "nightly", "full", "x64")).toBeNull();
      // arm64 asset is missing from assets list -> skipped
      expect(filterAndClassifyRelease(stableRel, "stable", "full", "arm64")).toBeNull();

      const headlessStable = filterAndClassifyRelease(stableRel, "stable", "headless", "x64");
      expect(headlessStable?.assetName).toBe("t3-0.1.13-linux-x64.tar.gz");
      expect(headlessStable?.assetSizeMb).toBe(40);

      const nightlyRel = baseRelease({
        tag_name: "v0.1.14-nightly.20261130.5465",
        prerelease: true,
        assets: [
          {
            name: "T3-Code-0.1.14-nightly.20261130.5465-amd64.deb",
            size: 210 * 1024 * 1024,
            browser_download_url: "https://example.invalid/nightly.deb",
          },
        ],
      });
      expect(filterAndClassifyRelease(nightlyRel, "stable", "full", "x64")).toBeNull();
      const fullNightly = filterAndClassifyRelease(nightlyRel, "nightly", "full", "x64");
      expect(fullNightly?.version).toBe("0.1.14-nightly.20261130.5465");
      expect(fullNightly?.channel).toBe("nightly");
      expect(fullNightly?.assetName).toBe("T3-Code-0.1.14-nightly.20261130.5465-amd64.deb");
      expect(fullNightly?.assetSizeMb).toBe(210);
      // headless asset not in nightlyRel.assets -> skipped
      expect(filterAndClassifyRelease(nightlyRel, "nightly", "headless", "x64")).toBeNull();

      const hyphenatedNightly = baseRelease({
        tag_name: "v0.1.14-nightly.20261130-1",
        prerelease: true,
        assets: [],
      });
      expect(filterAndClassifyRelease(hyphenatedNightly, "nightly", "full", "x64")?.version).toBe(
        "0.1.14-nightly.20261130-1",
      );

      const traversalTag = baseRelease({
        tag_name: "v0.1.14-nightly..evil",
        prerelease: true,
        assets: [],
      });
      expect(filterAndClassifyRelease(traversalTag, "nightly", "full", "x64")).toBeNull();
    });
  });

  describe("Adaptation 3: Native T3 0.1.14+ settings.json mcpServers wiring", () => {
    it("evaluates supportsNativeT3McpServers accurately across versions", () => {
      expect(supportsNativeT3McpServers(null)).toBe(true);
      expect(supportsNativeT3McpServers("0.1.14-nightly.20261130.5465")).toBe(true);
      expect(supportsNativeT3McpServers("v0.1.14")).toBe(true);
      expect(supportsNativeT3McpServers("0.1.15")).toBe(true);
      expect(supportsNativeT3McpServers("0.2.0")).toBe(true);
      expect(supportsNativeT3McpServers("1.0.0")).toBe(true);
      expect(supportsNativeT3McpServers("0.1.13")).toBe(false);
      expect(supportsNativeT3McpServers("0.1.13-nightly.20261125.1")).toBe(false);
      expect(supportsNativeT3McpServers("v0.1.12")).toBe(false);
      expect(supportsNativeT3McpServers("0.0.9")).toBe(false);
    });

    it("defaults to native browserMode (zero external MCP) and switches cleanly across native, desktop, and headless modes", async () => {
      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-mcp-"));
      tempDirs.push(tmp);

      const gatewayEnv = GatewayEnvSchema.parse({
        PROXY_PORT: 3080,
        T3GW_VARIANT: "full",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        T3GW_PROVIDERS_DIR: path.join(tmp, "providers"),
        T3GW_SNAPSHOTS_DIR: path.join(tmp, "snapshots"),
        T3_WORKSPACE: path.join(tmp, "workspace"),
        CODER_HOME: path.join(tmp, "coder"),
      });

      const runtimeVersionsDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions");
      const v14Dir = path.join(runtimeVersionsDir, "0.1.14-nightly.20261130.5465");
      const v13Dir = path.join(runtimeVersionsDir, "0.1.13");
      const currentLink = path.join(gatewayEnv.T3CODE_HOME, "runtime", "current");
      await fs.mkdir(v14Dir, { recursive: true });
      await fs.mkdir(v13Dir, { recursive: true });
      await fs.symlink(v14Dir, currentLink, "dir");

      // Pre-populate stale managed entries alongside user-owned MCP servers in both files
      const settingsPath = path.join(gatewayEnv.T3CODE_HOME, "userdata", "settings.json");
      const claudeJsonPath = path.join(gatewayEnv.CODER_HOME, ".claude.json");
      await fs.mkdir(path.dirname(settingsPath), { recursive: true });
      await fs.mkdir(path.dirname(claudeJsonPath), { recursive: true });

      await fs.writeFile(
        settingsPath,
        JSON.stringify({
          addProjectBaseDirectory: "/workspace",
          mcpServers: {
            "t3-desktop-browser": {
              enabled: true,
              transport: { type: "stdio", command: "stale", args: [], env: [] },
            },
            "user-custom-server": {
              enabled: true,
              transport: { type: "stdio", command: "my-mcp", args: [], env: [] },
            },
          },
        }),
        "utf8",
      );
      await fs.writeFile(
        claudeJsonPath,
        JSON.stringify({
          theme: "dark",
          mcpServers: {
            "t3-desktop-browser": { command: "old-node", args: [] },
            "playwright-headless": { command: "old-npx", args: [] },
            "user-claude-mcp": { command: "custom-claude-tool", args: ["--flag"] },
          },
        }),
        "utf8",
      );

      const configStore = new ConfigStore(gatewayEnv);
      await configStore.init();
      const supervisor = new T3ProcessSupervisor(gatewayEnv, configStore);
      const providerService = new ProviderToolchainService(gatewayEnv, configStore, supervisor);
      await providerService.init();

      // 1. Default mode is "native": cleans stale managed browser MCP entries from both files while preserving user servers
      expect(configStore.get().desktop.browserMode).toBe("native");
      const settingsAfterInit = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
        addProjectBaseDirectory: string;
        mcpServers: Record<string, unknown>;
      };
      expect(settingsAfterInit.addProjectBaseDirectory).toBe("/workspace");
      expect(settingsAfterInit.mcpServers["user-custom-server"]).toBeDefined();
      expect(settingsAfterInit.mcpServers["t3-desktop-browser"]).toBeUndefined();
      expect(settingsAfterInit.mcpServers["playwright-headless"]).toBeUndefined();

      const claudeAfterInit = JSON.parse(await fs.readFile(claudeJsonPath, "utf8")) as {
        theme: string;
        mcpServers: Record<string, unknown>;
      };
      expect(claudeAfterInit.theme).toBe("dark");
      expect(claudeAfterInit.mcpServers["user-claude-mcp"]).toEqual({
        command: "custom-claude-tool",
        args: ["--flag"],
      });
      expect(claudeAfterInit.mcpServers["t3-desktop-browser"]).toBeUndefined();
      expect(claudeAfterInit.mcpServers["playwright-headless"]).toBeUndefined();

      // 2. Switch to "desktop" mode -> writes t3-desktop-browser to settings.json
      const desktopOverview = await providerService.setBrowserMode("desktop");
      expect(desktopOverview.browserMode).toBe("desktop");
      expect(desktopOverview.desktopBrowserMcpEnabled).toBe(true);
      expect(desktopOverview.headlessPlaywrightMcpEnabled).toBe(false);

      const settingsWithDesktop = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(settingsWithDesktop.mcpServers["t3-desktop-browser"]).toEqual({
        enabled: true,
        transport: {
          type: "stdio",
          command: "node",
          args: ["/opt/t3-gateway/packages/desktop-browser-mcp/dist/index.js"],
          env: [
            {
              name: "T3GW_WAKE_URL",
              value: "http://127.0.0.1:3080/_t3gw/internal/desktop-wake",
              sensitive: false,
            },
            {
              name: "T3GW_WAKE_TOKEN_FILE",
              value: path.join(gatewayEnv.T3CODE_HOME, ".desktop-mcp-token"),
              sensitive: false,
            },
            {
              name: "T3GW_CDP_PORT",
              value: "9222",
              sensitive: false,
            },
          ],
        },
      });
      expect(settingsWithDesktop.mcpServers["playwright-headless"]).toBeUndefined();

      // 3. Switch to "headless" mode -> mutually exclusive: removes t3-desktop-browser and writes playwright-headless
      const headlessOverview = await providerService.setBrowserMode("headless");
      expect(headlessOverview.browserMode).toBe("headless");
      expect(headlessOverview.desktopBrowserMcpEnabled).toBe(false);
      expect(headlessOverview.headlessPlaywrightMcpEnabled).toBe(true);

      const settingsWithHeadless = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(settingsWithHeadless.mcpServers["t3-desktop-browser"]).toBeUndefined();
      expect(settingsWithHeadless.mcpServers["playwright-headless"]).toEqual({
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--no-sandbox"],
          env: [],
        },
      });

      // Reload ConfigStore from disk to verify persisted browserMode
      const reloadedStore = new ConfigStore(gatewayEnv);
      await reloadedStore.init();
      expect(reloadedStore.get().desktop.browserMode).toBe("headless");
      expect(reloadedStore.get().desktop.enableDesktopBrowserMcp).toBe(false);
      expect(reloadedStore.get().desktop.enableHeadlessPlaywrightMcp).toBe(true);

      // 4. Downgrade to 0.1.13 -> falls back to .claude.json legacy format and cleans settings.json
      await providerService.resyncBrowserMcpForActiveVersion("0.1.13");

      const claudeLegacy = JSON.parse(await fs.readFile(claudeJsonPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(claudeLegacy.mcpServers["user-claude-mcp"]).toBeDefined();
      expect(claudeLegacy.mcpServers["t3-desktop-browser"]).toBeUndefined();
      expect(claudeLegacy.mcpServers["playwright-headless"]).toEqual({
        command: "npx",
        args: ["-y", "@playwright/mcp@latest", "--headless", "--isolated", "--no-sandbox"],
      });

      const settingsAfterDowngrade = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
        addProjectBaseDirectory: string;
        mcpServers: Record<string, unknown>;
      };
      expect(settingsAfterDowngrade.addProjectBaseDirectory).toBe("/workspace");
      expect(settingsAfterDowngrade.mcpServers["user-custom-server"]).toBeDefined();
      expect(settingsAfterDowngrade.mcpServers["t3-desktop-browser"]).toBeUndefined();
      expect(settingsAfterDowngrade.mcpServers["playwright-headless"]).toBeUndefined();

      // 5. Switch back to "native" -> removes all managed browser MCP entries cleanly
      const nativeOverview = await providerService.setBrowserMode("native");
      expect(nativeOverview.browserMode).toBe("native");
      const claudeAfterNative = JSON.parse(await fs.readFile(claudeJsonPath, "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(claudeAfterNative.mcpServers["playwright-headless"]).toBeUndefined();
      expect(claudeAfterNative.mcpServers["user-claude-mcp"]).toBeDefined();
    });
  });

  describe("Adaptation 4: New localStorage sync keys & Polish (pl) locale", () => {
    it("syncs host-pressure-dismissals, settled-expanded, and snoozed-expanded keys via LevelDB and ClientSyncService", async () => {
      function encodeVarint(n: number): Buffer {
        const bytes: number[] = [];
        let v = n >>> 0;
        while (v >= 0x80) {
          bytes.push((v & 0x7f) | 0x80);
          v >>>= 7;
        }
        bytes.push(v);
        return Buffer.from(bytes);
      }
      function makePutEntry(key: string, val: string): Buffer {
        const kBuf = Buffer.concat([
          Buffer.from("_t3code://app\x00", "latin1"),
          Buffer.from([0x01]),
          Buffer.from(key, "latin1"),
        ]);
        const vBuf = Buffer.concat([Buffer.from([0x01]), Buffer.from(val, "latin1")]);
        return Buffer.concat([
          Buffer.from([0x01]),
          encodeVarint(kBuf.length),
          kBuf,
          encodeVarint(vBuf.length),
          vBuf,
        ]);
      }

      const entriesBuf = Buffer.concat([
        makePutEntry("t3code:host-pressure-dismissals", '{"disk":1732924800000}'),
        makePutEntry("t3code:sidebar:settled-expanded", "true"),
        makePutEntry("t3code:sidebar:snoozed-expanded", "false"),
      ]);
      const batchHeader = Buffer.alloc(12);
      batchHeader.writeUInt32LE(3, 8);
      const batch = Buffer.concat([batchHeader, entriesBuf]);
      const recHeader = Buffer.alloc(7);
      recHeader.writeUInt16LE(batch.length, 4);
      recHeader[6] = 1;
      const logBuf = Buffer.concat([recHeader, batch]);

      const map = new Map<string, string>();
      applyChromiumLevelDbLogBuffer(logBuf, map);
      expect(map.get("t3code:host-pressure-dismissals")).toBe('{"disk":1732924800000}');
      expect(map.get("t3code:sidebar:settled-expanded")).toBe("true");
      expect(map.get("t3code:sidebar:snoozed-expanded")).toBe("false");

      const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "t3gw-sync-"));
      tempDirs.push(tmp);
      const gatewayEnv = GatewayEnvSchema.parse({
        T3GW_VARIANT: "headless",
        T3GW_DATA_DIR: path.join(tmp, "gw"),
        T3CODE_HOME: path.join(tmp, "t3"),
        CODER_HOME: path.join(tmp, "coder"),
      });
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
          "t3code:host-pressure-dismissals": '{"memory":1732924800000}',
          "t3code:sidebar:settled-expanded": "false",
          "t3code:sidebar:snoozed-expanded": "true",
        },
      });
      expect(state.webExtras["t3code:host-pressure-dismissals"]).toBe('{"memory":1732924800000}');
      expect(state.webExtras["t3code:sidebar:settled-expanded"]).toBe("false");
      expect(state.webExtras["t3code:sidebar:snoozed-expanded"]).toBe("true");
    });

    it("normalizes Polish (pl / pl_PL.UTF-8) locale bundle and T3 client language", () => {
      expect(normalizeBrowserLocale("pl")).toBe("pl");
      expect(normalizeBrowserLocale("pl-PL")).toBe("pl");
      expect(normalizeBrowserLocale("pl_PL.UTF-8")).toBe("pl");

      const plBundle = buildBrowserLocaleBundle("pl_PL.UTF-8");
      expect(plBundle.bcp47).toBe("pl");
      expect(plBundle.chromiumArgs).toEqual(["--lang=pl", "--accept-lang=pl"]);
      expect(plBundle.envOverrides).toEqual({
        LANG: "pl_PL.UTF-8",
        LANGUAGE: "pl_PL:pl",
      });

      expect(toT3ClientLanguage("pl")).toBe("pl");
      expect(toT3ClientLanguage("pl_PL.UTF-8")).toBe("pl");
    });
  });
});
