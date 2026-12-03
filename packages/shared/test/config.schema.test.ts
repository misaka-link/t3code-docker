import { describe, expect, it } from "vitest";
import {
  AGENT_PROVIDER_CATALOG,
  CHROMIUM_SUPPORTED_LOCALES,
  CustomRoutePathSchema,
  DesktopConfigSchema,
  GatewayEnvSchema,
  GatewayPersistedConfigSchema,
  MISE_TOOL_CATALOG,
  isReservedRoutePath,
  normalizeRoutePath,
  resolveEffectiveBrowserMode,
} from "../src/index.js";

describe("@t3-docker/shared route and config schemas", () => {
  it("normalizes leading and trailing slashes cleanly", () => {
    expect(normalizeRoutePath("admin/")).toBe("/admin");
    expect(normalizeRoutePath("/console///")).toBe("/console");
    expect(normalizeRoutePath("/")).toBe("/");
  });

  it("rejects reserved T3 Code and internal gateway routes", () => {
    for (const reserved of ["/", "/pair", "/pair/sub", "/api", "/mcp", "/.well-known", "/_t3gw", "/_t3gw/api"]) {
      expect(isReservedRoutePath(normalizeRoutePath(reserved))).toBe(true);
      expect(CustomRoutePathSchema.safeParse(reserved).success).toBe(false);
    }
  });

  it("accepts valid custom admin and vnc paths", () => {
    expect(CustomRoutePathSchema.parse("admin")).toBe("/admin");
    expect(CustomRoutePathSchema.parse("/t3-console/")).toBe("/t3-console");
    expect(CustomRoutePathSchema.parse("/remote_vnc")).toBe("/remote_vnc");
  });

  it("defaults locale to zh-CN and prevents adminPath/vncPath collision", () => {
    const defaults = GatewayPersistedConfigSchema.parse({});
    expect(defaults.locale).toBe("zh-CN");
    expect(defaults.adminPath).toBe("/admin");
    expect(defaults.vncPath).toBe("/vnc");

    const collided = GatewayPersistedConfigSchema.safeParse({
      adminPath: "/panel",
      vncPath: "/panel",
    });
    expect(collided.success).toBe(false);

    const nested = GatewayPersistedConfigSchema.safeParse({
      adminPath: "/panel",
      vncPath: "/panel/vnc",
    });
    expect(nested.success).toBe(false);
  });

  it("parses GatewayEnvSchema with safe defaults, empty-string inline Compose values, and boolean coercion", () => {
    const env = GatewayEnvSchema.parse({
      PROXY_PORT: "3080",
      TRUST_PROXY: "1",
      T3GW_VARIANT: "headless",
      AUTH_TOKEN: "",
      ADMIN_PATH: "",
      VNC_PATH: "",
      DEFAULT_LOCALE: "zh-CN",
      RELEASE_CHANNEL: "stable",
      DESKTOP_WIDTH: "1920",
      DESKTOP_HEIGHT: "1080",
      DESKTOP_IDLE_MINUTES: "30",
      HTTP_PROXY: "",
    });
    expect(env.PROXY_PORT).toBe(3080);
    expect(env.TRUST_PROXY).toBe(true);
    expect(env.T3GW_VARIANT).toBe("headless");
    expect(env.AUTH_TOKEN).toBeUndefined();
    expect(env.ADMIN_PATH).toBeUndefined();
    expect(env.VNC_PATH).toBeUndefined();
    expect(env.DEFAULT_LOCALE).toBe("zh-CN");
    expect(env.DESKTOP_WIDTH).toBe(1920);
    expect(env.HTTP_PROXY).toBeUndefined();
  });

  it("exposes upgraded forge CLIs (glab, fj, gt) without archived tea, Polish locale, and persisted headless MCP flag", () => {
    const ids = MISE_TOOL_CATALOG.map((item) => item.id);
    expect(ids).toContain("glab");
    expect(ids).toContain("fj");
    expect(ids).toContain("gt");
    expect(ids).not.toContain("tea");

    const glab = MISE_TOOL_CATALOG.find((item) => item.id === "glab");
    const fj = MISE_TOOL_CATALOG.find((item) => item.id === "fj");
    const gt = MISE_TOOL_CATALOG.find((item) => item.id === "gt");

    expect(glab?.miseSpec).toBe("gitlab:gitlab-org/cli@latest");
    expect(fj?.miseSpec).toBe("forgejo:forgejo-contrib/forgejo-cli@latest");
    expect(fj?.versionArgs).toEqual(["version"]);
    expect(gt?.miseSpec).toBe(
      "forgejo:gitea/cli[api_url=https://gitea.com/api/v1,rename_exe=gt]@latest",
    );
    expect(gt?.versionArgs).toEqual(["version"]);

    expect(CHROMIUM_SUPPORTED_LOCALES).toContain("pl");

    const desktopDefaults = DesktopConfigSchema.parse({});
    expect(desktopDefaults.browserMode).toBe("native");
    expect(desktopDefaults.enableDesktopBrowserMcp).toBe(false);
    expect(desktopDefaults.enableHeadlessPlaywrightMcp).toBe(false);

    expect(resolveEffectiveBrowserMode("native", true)).toBe("native");
    expect(resolveEffectiveBrowserMode("desktop", true)).toBe("desktop");
    expect(resolveEffectiveBrowserMode("desktop", false)).toBe("native");
    expect(resolveEffectiveBrowserMode("headless", false)).toBe("headless");
  });

  it("protects /guest and /share reserved routes, defaults passthrough flags closed, and updates provider & 1Password catalogs", () => {
    for (const reserved of ["/guest", "/guest/abc", "/share", "/share/xyz"]) {
      expect(isReservedRoutePath(normalizeRoutePath(reserved))).toBe(true);
      expect(CustomRoutePathSchema.safeParse(reserved).success).toBe(false);
    }

    const defaults = GatewayPersistedConfigSchema.parse({});
    expect(defaults.allowPublicWebhooks).toBe(false);
    expect(defaults.allowGuestSharing).toBe(false);

    const parsedEnv = GatewayEnvSchema.parse({
      ALLOW_PUBLIC_WEBHOOKS: "1",
      ALLOW_GUEST_SHARING: "true",
    });
    expect(parsedEnv.ALLOW_PUBLIC_WEBHOOKS).toBe(true);
    expect(parsedEnv.ALLOW_GUEST_SHARING).toBe(true);

    const agy = AGENT_PROVIDER_CATALOG.find((item) => item.id === "antigravity");
    expect(agy?.managedByT3).toBe(true);
    expect(agy?.npmPackage).toBeUndefined();
    expect(agy?.binary).toBe("antigravity");
    expect(agy?.alternateBinaries).toContain("agy");

    const agentIds = AGENT_PROVIDER_CATALOG.map((item) => item.id);
    expect(agentIds).toEqual(expect.arrayContaining(["kiro", "muse", "fx"]));

    const op = MISE_TOOL_CATALOG.find((item) => item.id === "1password");
    expect(op?.category).toBe("secret");
    expect(op?.binary).toBe("op");
    expect(op?.miseSpec).toBe("1password-cli@latest");
  });
});
