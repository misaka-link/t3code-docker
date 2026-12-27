import { describe, expect, it } from "vitest";
import {
  AGENT_PROVIDER_CATALOG,
  BackgroundTaskDomainEnum,
  CHROMIUM_SUPPORTED_LOCALES,
  ClientIpHeaderModeSchema,
  ClientIpSourceSchema,
  ClientNetworkDiagnosticsSchema,
  CustomRoutePathSchema,
  DEFAULT_TRUSTED_PROXY_CIDRS,
  DISK_CLEANUP_AUTO_SAFE_CATEGORIES,
  DesktopConfigSchema,
  DiskAutoCleanupConfigSchema,
  DiskCleanupCategoryIdEnum,
  DiskCleanupGroupEnum,
  DiskCleanupReportResponseSchema,
  DiskCleanupRiskEnum,
  DiskCleanupRunRequestSchema,
  DiskCleanupRunResultSchema,
  DiskCleanupScanOptionsSchema,
  GatewayEnvSchema,
  GatewayPersistedConfigSchema,
  IpAccessControlConfigSchema,
  IpAccessScopeSchema,
  IpOrCidrSchema,
  LAN_PRESET_CIDRS,
  MISE_TOOL_CATALOG,
  SESSION_VNC_DESKTOP_LABEL,
  SUITE_VERSION,
  TAILSCALE_PRESET_CIDRS,
  UpdateGatewaySettingsRequestSchema,
  canonicalizeIpOrCidr,
  getSessionLastActivityMs,
  ipMatchesAnyRule,
  ipMatchesRule,
  isLoopbackIp,
  isLoopbackOrPrivateBridgeIp,
  isPrivateLanIp,
  isReservedRoutePath,
  isTailnetOrCgnatIp,
  isValidIpOrCidr,
  normalizeIpAddress,
  normalizeRoutePath,
  parseIpOrCidr,
  parseIpOrCidrListInput,
  resolveEffectiveBrowserMode,
  selectIdleSessionsToPrune,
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
    expect(agentIds).toEqual(expect.arrayContaining(["kiro", "muse", "fx", "copilot"]));

    const copilot = AGENT_PROVIDER_CATALOG.find((item) => item.id === "copilot");
    expect(copilot?.binary).toBe("copilot");
    expect(copilot?.npmPackage).toBe("@github/copilot");
    expect(copilot?.defaultPreinstall).toBe(false);

    expect(isReservedRoutePath("/wrapped")).toBe(true);
    expect(isReservedRoutePath("/wrapped/2026")).toBe(true);
    expect(CustomRoutePathSchema.safeParse("/wrapped").success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ ADMIN_PATH: "/wrapped" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ VNC_PATH: "/wrapped/2026" }).success).toBe(false);
    expect(UpdateGatewaySettingsRequestSchema.safeParse({ adminPath: "/wrapped" }).success).toBe(
      false,
    );
    expect(
      UpdateGatewaySettingsRequestSchema.safeParse({ vncPath: "/wrapped/2026" }).success,
    ).toBe(false);

    const op = MISE_TOOL_CATALOG.find((item) => item.id === "1password");
    expect(op?.category).toBe("secret");
    expect(op?.binary).toBe("op");
    expect(op?.miseSpec).toBe("1password-cli@latest");
  });

  it("exposes v0.2.12 suite version and preset CIDR constants", () => {
    expect(SUITE_VERSION).toBe("0.2.12");
    expect(DEFAULT_TRUSTED_PROXY_CIDRS).toEqual([
      "127.0.0.0/8",
      "::1/128",
      "10.0.0.0/8",
      "172.16.0.0/12",
      "192.168.0.0/16",
      "fc00::/7",
    ]);
    expect(LAN_PRESET_CIDRS).toEqual(["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]);
    expect(TAILSCALE_PRESET_CIDRS).toEqual(["100.64.0.0/10", "fd7a:115c:a1e0::/48"]);
  });
});

describe("@t3-docker/shared ip-utils", () => {
  it("normalizes IPv4, IPv6, IPv4-mapped IPv6 (dotted & hex), ports, brackets, and zones", () => {
    // Plain IPv4 & IPv4:port
    expect(normalizeIpAddress("192.168.1.5")).toBe("192.168.1.5");
    expect(normalizeIpAddress("  0.0.0.0\t")).toBe("0.0.0.0");
    expect(normalizeIpAddress("255.255.255.255")).toBe("255.255.255.255");
    expect(normalizeIpAddress("192.168.1.5:8080")).toBe("192.168.1.5");
    expect(normalizeIpAddress("127.0.0.1:1")).toBe("127.0.0.1");
    expect(normalizeIpAddress("127.0.0.1:65535")).toBe("127.0.0.1");

    // Plain IPv6 & RFC 5952 compression
    expect(normalizeIpAddress("0:0:0:0:0:0:0:0")).toBe("::");
    expect(normalizeIpAddress("0:0:0:0:0:0:0:1")).toBe("::1");
    expect(normalizeIpAddress("FD7A:115C:A1E0:0000::0001")).toBe("fd7a:115c:a1e0::1");
    expect(normalizeIpAddress("2001:0db8:0000:0001:0001:0001:0001:0001")).toBe(
      "2001:db8:0:1:1:1:1:1",
    );
    expect(normalizeIpAddress("2001:0:0:1:0:0:0:1")).toBe("2001:0:0:1::1");
    expect(normalizeIpAddress("2001:db8:0:0:1:0:0:1")).toBe("2001:db8::1:0:0:1");
    expect(normalizeIpAddress("64:ff9b::192.0.2.33")).toBe("64:ff9b::c000:221");

    // Bracketed [IPv6], [IPv6]:port, and %zone
    expect(normalizeIpAddress("[::1]")).toBe("::1");
    expect(normalizeIpAddress("[::1]:3080")).toBe("::1");
    expect(normalizeIpAddress("[FD7A:115C:A1E0::1]:65535")).toBe("fd7a:115c:a1e0::1");
    expect(normalizeIpAddress("fe80::1%eth0")).toBe("fe80::1");
    expect(normalizeIpAddress("FE80:0000::0001%en0.10")).toBe("fe80::1");
    expect(normalizeIpAddress("[fe80::1%eth0]:8080")).toBe("fe80::1");

    // Unwrap dotted AND hex IPv4-mapped IPv6
    expect(normalizeIpAddress("::ffff:192.168.1.1")).toBe("192.168.1.1");
    expect(normalizeIpAddress("::FFFF:10.20.30.40")).toBe("10.20.30.40");
    expect(normalizeIpAddress("0:0:0:0:0:ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizeIpAddress("::ffff:c0a8:0101")).toBe("192.168.1.1");
    expect(normalizeIpAddress("::FFFF:7F00:0001")).toBe("127.0.0.1");
    expect(normalizeIpAddress("[::ffff:192.168.1.1]:8080")).toBe("192.168.1.1");
    expect(normalizeIpAddress("[::ffff:c0a8:0101]:443")).toBe("192.168.1.1");
  });

  it("rejects invalid IPs, leading zeros, bad ports, malformed IPv6, and control chars", () => {
    expect(normalizeIpAddress(undefined)).toBeNull();
    expect(normalizeIpAddress(null)).toBeNull();

    const invalidInputs = [
      "",
      "   ",
      "127.0.0.1\x00",
      "127.0.0.1\r\n",
      "127.0.0.1\n127.0.0.2",
      "127.0.0.1\x07",
      "127.0.0.1\x7f",
      "010.0.0.1",
      "192.168.01.1",
      "192.168.00.1",
      "192.168.1.256",
      "-1.0.0.1",
      "0x7f.0.0.1",
      "127.1",
      "127.0.0.1.1",
      "2130706433",
      "192.168.1.1:0",
      "192.168.1.1:65536",
      "192.168.1.1:080",
      "192.168.1.1:",
      "192.168.1.1:abc",
      "[192.168.1.1]",
      "[192.168.1.1]:80",
      "[::1]:0",
      "[::1]:65536",
      "[::1]:0443",
      "[::1]:",
      "[::1]extra",
      "[::1",
      "::1]",
      ":::",
      "1::2::3",
      ":1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7:8::",
      "12345::1",
      "gggg::1",
      "::ffff:192.168.01.1",
      "::192.168.1.1:1",
      "fe80::1%",
      "fe80::1%eth0:8080",
      "fe80::1%eth/0",
    ];
    for (const bad of invalidInputs) {
      expect(normalizeIpAddress(bad), `expected null for ${JSON.stringify(bad)}`).toBeNull();
    }
  });

  it("parses, masks, and canonicalizes IP and CIDR rules cleanly", () => {
    expect(parseIpOrCidr("192.168.1.5")).toEqual({
      family: 4,
      network: 0xc0a80105n,
      prefixLength: 32,
      canonical: "192.168.1.5",
    });
    expect(parseIpOrCidr("192.168.1.5/32")).toEqual({
      family: 4,
      network: 0xc0a80105n,
      prefixLength: 32,
      canonical: "192.168.1.5/32",
    });
    expect(parseIpOrCidr("192.168.1.42/24")).toEqual({
      family: 4,
      network: 0xc0a80100n,
      prefixLength: 24,
      canonical: "192.168.1.0/24",
    });
    expect(parseIpOrCidr("192.168.1.42/0")).toEqual({
      family: 4,
      network: 0n,
      prefixLength: 0,
      canonical: "0.0.0.0/0",
    });

    expect(parseIpOrCidr("0:0:0:0:0:0:0:1")).toEqual({
      family: 6,
      network: 1n,
      prefixLength: 128,
      canonical: "::1",
    });
    expect(parseIpOrCidr("0:0:0:0:0:0:0:1/128")).toEqual({
      family: 6,
      network: 1n,
      prefixLength: 128,
      canonical: "::1/128",
    });
    expect(parseIpOrCidr("FD7A:115C:A1E0:0001::5/48")).toEqual({
      family: 6,
      network: 0xfd7a115ca1e000000000000000000000n,
      prefixLength: 48,
      canonical: "fd7a:115c:a1e0::/48",
    });
    expect(parseIpOrCidr("::1/0")).toEqual({
      family: 6,
      network: 0n,
      prefixLength: 0,
      canonical: "::/0",
    });

    // IPv4-mapped IPv6 CIDRs with prefixLength >= 96 convert to IPv4 rules
    expect(parseIpOrCidr("::ffff:192.168.1.42/120")).toEqual({
      family: 4,
      network: 0xc0a80100n,
      prefixLength: 24,
      canonical: "192.168.1.0/24",
    });
    expect(parseIpOrCidr("::ffff:c0a8:012a/120")).toEqual({
      family: 4,
      network: 0xc0a80100n,
      prefixLength: 24,
      canonical: "192.168.1.0/24",
    });
    expect(parseIpOrCidr("::ffff:192.168.1.5/128")).toEqual({
      family: 4,
      network: 0xc0a80105n,
      prefixLength: 32,
      canonical: "192.168.1.5/32",
    });
    expect(parseIpOrCidr("::ffff:192.168.1.5")).toEqual({
      family: 4,
      network: 0xc0a80105n,
      prefixLength: 32,
      canonical: "192.168.1.5",
    });
    expect(parseIpOrCidr("::ffff:0:0/96")).toEqual({
      family: 4,
      network: 0n,
      prefixLength: 0,
      canonical: "0.0.0.0/0",
    });
    // Prefix < 96 stays IPv6
    expect(parseIpOrCidr("::ffff:192.168.1.0/64")).toEqual({
      family: 6,
      network: 0n,
      prefixLength: 64,
      canonical: "::/64",
    });

    // Invalid CIDRs
    const invalidCidrs = [
      "",
      "192.168.1.0/33",
      "192.168.1.0/-1",
      "192.168.1.0/08",
      "192.168.1.0/00",
      "192.168.1.0/abc",
      "192.168.1.0/",
      "/24",
      "192.168.1.0/24/16",
      "::1/129",
      "::1/064",
      "010.0.0.0/8",
      "192.168.1.5:8080",
      "[::1]:8080",
      "fe80::1%eth0/64",
      "192.168.1.0/24\r\n",
    ];
    for (const bad of invalidCidrs) {
      expect(isValidIpOrCidr(bad), `expected invalid for ${JSON.stringify(bad)}`).toBe(false);
      expect(canonicalizeIpOrCidr(bad)).toBeNull();
    }
  });

  it("parses multiline/comma IP & CIDR lists with comments and canonical deduplication", () => {
    const raw = [
      "# Office & Tailnet",
      "192.168.1.42/24, 10.0.0.0/8 # inline comment",
      "192.168.1.0/24, , ",
      "::ffff:192.168.1.99/120",
      "FD7A:115C:A1E0:0000::0001/48, bad-cidr/99, 010.0.0.1",
      "0:0:0:0:0:0:0:1, ::1",
    ].join("\r\n");

    const parsed = parseIpOrCidrListInput(raw);
    expect(parsed).toEqual({
      valid: ["192.168.1.0/24", "10.0.0.0/8", "fd7a:115c:a1e0::/48", "::1"],
      invalid: ["bad-cidr/99", "010.0.0.1"],
    });
  });

  it("matches IPs against string/parsed rules and classifies loopback, tailnet, and private LAN IPs", () => {
    const rule = parseIpOrCidr("192.168.1.0/24");
    expect(rule).not.toBeNull();

    expect(ipMatchesRule("192.168.1.55", rule!)).toBe(true);
    expect(ipMatchesRule("::ffff:192.168.1.55", rule!)).toBe(true);
    expect(ipMatchesRule("::ffff:c0a8:0137", "192.168.1.0/24")).toBe(true);
    expect(ipMatchesRule("192.168.1.55:443", "::ffff:192.168.1.0/120")).toBe(true);
    expect(ipMatchesRule("192.168.2.1", rule!)).toBe(false);
    expect(ipMatchesRule("192.168.1.55", "::/0")).toBe(false);
    expect(ipMatchesRule("::1", "0.0.0.0/0")).toBe(false);
    expect(ipMatchesRule("not-an-ip", "0.0.0.0/0")).toBe(false);
    expect(ipMatchesRule("127.0.0.1", "invalid-rule")).toBe(false);

    expect(ipMatchesAnyRule("fd7a:115c:a1e0::42", TAILSCALE_PRESET_CIDRS)).toBe(true);
    expect(ipMatchesAnyRule("100.100.100.100", TAILSCALE_PRESET_CIDRS)).toBe(true);
    expect(ipMatchesAnyRule("8.8.8.8", TAILSCALE_PRESET_CIDRS)).toBe(false);

    // Loopback
    expect(isLoopbackIp("127.0.0.1")).toBe(true);
    expect(isLoopbackIp("127.255.255.254")).toBe(true);
    expect(isLoopbackIp("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackIp("::1")).toBe(true);
    expect(isLoopbackIp("[::1]:3080")).toBe(true);
    expect(isLoopbackIp("192.168.1.1")).toBe(false);

    // Tailnet / CGNAT
    expect(isTailnetOrCgnatIp("100.64.0.1")).toBe(true);
    expect(isTailnetOrCgnatIp("100.127.255.254")).toBe(true);
    expect(isTailnetOrCgnatIp("100.63.255.255")).toBe(false);
    expect(isTailnetOrCgnatIp("100.128.0.0")).toBe(false);
    expect(isTailnetOrCgnatIp("fd7a:115c:a1e0::1")).toBe(true);
    expect(isTailnetOrCgnatIp("fd7a:115c:a1e1::1")).toBe(false);

    // Private LAN
    expect(isPrivateLanIp("10.0.0.1")).toBe(true);
    expect(isPrivateLanIp("172.16.0.1")).toBe(true);
    expect(isPrivateLanIp("172.31.255.255")).toBe(true);
    expect(isPrivateLanIp("172.15.255.255")).toBe(false);
    expect(isPrivateLanIp("172.32.0.0")).toBe(false);
    expect(isPrivateLanIp("192.168.1.1")).toBe(true);
    expect(isPrivateLanIp("fc00::1")).toBe(true);
    expect(isPrivateLanIp("fd12:3456::1")).toBe(true);
    expect(isPrivateLanIp("fe80::1%eth0")).toBe(true);
    expect(isPrivateLanIp("fec0::1")).toBe(false);
    expect(isPrivateLanIp("127.0.0.1")).toBe(false);
    expect(isPrivateLanIp("8.8.8.8")).toBe(false);

    // Loopback or private bridge
    expect(isLoopbackOrPrivateBridgeIp("127.0.0.1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("::1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("172.17.0.1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("192.168.65.1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("10.88.0.1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("fc00::1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("fe80::1")).toBe(true);
    expect(isLoopbackOrPrivateBridgeIp("100.64.0.1")).toBe(false);
    expect(isLoopbackOrPrivateBridgeIp("1.1.1.1")).toBe(false);
  });
});

describe("@t3-docker/shared v0.2.11 network & IP access schemas", () => {
  it("provides safe defaults and canonicalizes IP/CIDR arrays in GatewayPersistedConfigSchema", () => {
    const defaults = GatewayPersistedConfigSchema.parse({});
    expect(defaults.allowNativeClientPassthrough).toBe(false);
    expect(defaults.clientIpHeader).toBe("auto");
    expect(defaults.trustedProxies).toEqual([]);
    expect(defaults.ipAccessControl).toEqual({
      enabled: false,
      whitelistScope: "all",
      alwaysAllowLoopback: true,
      allowlist: [],
      denylist: [],
    });

    const configured = GatewayPersistedConfigSchema.parse({
      allowNativeClientPassthrough: true,
      clientIpHeader: "cf-connecting-ip",
      trustedProxies: ["192.168.1.99/24", "::ffff:10.0.0.5/104", "0:0:0:0:0:0:0:1"],
      ipAccessControl: {
        enabled: true,
        whitelistScope: "passthrough",
        alwaysAllowLoopback: false,
        allowlist: ["FD7A:115C:A1E0:0001::5/48", "100.64.5.1/10"],
        denylist: ["::ffff:203.0.113.5"],
      },
    });
    expect(configured.allowNativeClientPassthrough).toBe(true);
    expect(configured.clientIpHeader).toBe("cf-connecting-ip");
    expect(configured.trustedProxies).toEqual(["192.168.1.0/24", "10.0.0.0/8", "::1"]);
    expect(configured.ipAccessControl).toEqual({
      enabled: true,
      whitelistScope: "passthrough",
      alwaysAllowLoopback: false,
      allowlist: ["fd7a:115c:a1e0::/48", "100.64.0.0/10"],
      denylist: ["203.0.113.5"],
    });

    expect(IpOrCidrSchema.safeParse("192.168.1.1/33").success).toBe(false);
    expect(IpOrCidrSchema.safeParse("not-an-ip").success).toBe(false);
    expect(ClientIpHeaderModeSchema.safeParse("invalid-header").success).toBe(false);
    expect(IpAccessScopeSchema.safeParse("admin").success).toBe(false);
    expect(IpAccessControlConfigSchema.safeParse({ allowlist: ["999.1.1.1"] }).success).toBe(
      false,
    );
  });

  it("parses new GatewayEnvSchema network and IP access variables", () => {
    const emptyEnv = GatewayEnvSchema.parse({
      ALLOW_NATIVE_CLIENT_PASSTHROUGH: "",
      CLIENT_IP_HEADER: "",
      TRUSTED_PROXIES: "",
      IP_ACCESS_ENABLED: "",
      IP_WHITELIST_SCOPE: "",
      IP_ALLOWLIST: "",
      IP_DENYLIST: "",
    });
    expect(emptyEnv.ALLOW_NATIVE_CLIENT_PASSTHROUGH).toBeUndefined();
    expect(emptyEnv.CLIENT_IP_HEADER).toBeUndefined();
    expect(emptyEnv.TRUSTED_PROXIES).toBeUndefined();
    expect(emptyEnv.IP_ACCESS_ENABLED).toBeUndefined();
    expect(emptyEnv.IP_WHITELIST_SCOPE).toBeUndefined();
    expect(emptyEnv.IP_ALLOWLIST).toBeUndefined();
    expect(emptyEnv.IP_DENYLIST).toBeUndefined();

    const populatedEnv = GatewayEnvSchema.parse({
      ALLOW_NATIVE_CLIENT_PASSTHROUGH: "true",
      CLIENT_IP_HEADER: "x-real-ip",
      TRUSTED_PROXIES: "127.0.0.0/8,172.16.0.0/12",
      IP_ACCESS_ENABLED: "1",
      IP_WHITELIST_SCOPE: "passthrough",
      IP_ALLOWLIST: "100.64.0.0/10",
      IP_DENYLIST: "203.0.113.9",
    });
    expect(populatedEnv.ALLOW_NATIVE_CLIENT_PASSTHROUGH).toBe(true);
    expect(populatedEnv.CLIENT_IP_HEADER).toBe("x-real-ip");
    expect(populatedEnv.TRUSTED_PROXIES).toBe("127.0.0.0/8,172.16.0.0/12");
    expect(populatedEnv.IP_ACCESS_ENABLED).toBe(true);
    expect(populatedEnv.IP_WHITELIST_SCOPE).toBe("passthrough");
    expect(populatedEnv.IP_ALLOWLIST).toBe("100.64.0.0/10");
    expect(populatedEnv.IP_DENYLIST).toBe("203.0.113.9");
  });

  it("validates ClientNetworkDiagnosticsSchema and partial UpdateGatewaySettingsRequestSchema", () => {
    expect(ClientIpSourceSchema.parse("socket-untrusted-peer")).toBe("socket-untrusted-peer");

    const diag = ClientNetworkDiagnosticsSchema.parse({
      resolvedIp: "203.0.113.10",
      peerIp: "172.18.0.2",
      source: "x-forwarded-for",
      trustedPeer: true,
      trustProxy: true,
      clientIpHeader: "auto",
      trustedProxiesCount: 6,
      xForwardedFor: "203.0.113.10, 172.18.0.2",
      xRealIp: null,
      cfConnectingIp: null,
      trueClientIp: null,
      xForwardedProto: "https",
      xForwardedHost: "t3.example.com",
    });
    expect(diag.resolvedIp).toBe("203.0.113.10");
    expect(diag.trustedProxiesCount).toBe(6);

    const partialUpdate = UpdateGatewaySettingsRequestSchema.parse({
      allowNativeClientPassthrough: true,
      clientIpHeader: "true-client-ip",
      trustedProxies: ["10.0.0.1/8"],
      maxRetainedVersions: 5,
      ipAccessControl: {
        enabled: true,
        allowlist: ["100.64.0.1/10"],
      },
    });
    expect(partialUpdate.allowNativeClientPassthrough).toBe(true);
    expect(partialUpdate.clientIpHeader).toBe("true-client-ip");
    expect(partialUpdate.trustedProxies).toEqual(["10.0.0.0/8"]);
    expect(partialUpdate.maxRetainedVersions).toBe(5);
    expect(partialUpdate.ipAccessControl).toEqual({
      enabled: true,
      allowlist: ["100.64.0.0/10"],
    });
    expect(partialUpdate.ipAccessControl?.whitelistScope).toBeUndefined();
    expect(partialUpdate.ipAccessControl?.denylist).toBeUndefined();

    // Version retention defaults & bounds
    expect(GatewayPersistedConfigSchema.parse({}).maxRetainedVersions).toBe(3);
    expect(GatewayEnvSchema.parse({ MAX_RETAINED_VERSIONS: "" }).MAX_RETAINED_VERSIONS).toBeUndefined();
    expect(GatewayEnvSchema.parse({ MAX_RETAINED_VERSIONS: "0" }).MAX_RETAINED_VERSIONS).toBe(0);
    expect(GatewayEnvSchema.parse({ MAX_RETAINED_VERSIONS: "5" }).MAX_RETAINED_VERSIONS).toBe(5);
    expect(GatewayEnvSchema.safeParse({ MAX_RETAINED_VERSIONS: "-1" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ MAX_RETAINED_VERSIONS: "51" }).success).toBe(false);

    // Session auto-prune defaults, bounds & deterministic idle selection
    expect(GatewayPersistedConfigSchema.parse({}).sessionAutoPruneDays).toBe(0);
    expect(GatewayEnvSchema.parse({ SESSION_AUTO_PRUNE_DAYS: "" }).SESSION_AUTO_PRUNE_DAYS).toBeUndefined();
    expect(GatewayEnvSchema.parse({ SESSION_AUTO_PRUNE_DAYS: "14" }).SESSION_AUTO_PRUNE_DAYS).toBe(14);
    expect(GatewayEnvSchema.safeParse({ SESSION_AUTO_PRUNE_DAYS: "366" }).success).toBe(false);

    const nowMs = Date.parse("2026-12-24T12:00:00.000Z");
    const sessions = [
      {
        id: "online-old",
        label: "gw-web:1",
        subject: "one-time-token",
        connected: true,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastConnectedAt: "2026-12-02T00:00:00.000Z",
      },
      {
        id: "stale-web",
        label: "gw-web:2",
        subject: "one-time-token",
        connected: false,
        createdAt: "2026-12-01T00:00:00.000Z",
        lastConnectedAt: "2026-12-10T00:00:00.000Z",
      },
      {
        id: "fresh-never-connected",
        label: "gw-web:3",
        subject: "one-time-token",
        connected: false,
        createdAt: "2026-12-24T11:50:00.000Z",
        lastConnectedAt: null,
      },
      {
        id: "stale-never-connected",
        label: "gw-web:4",
        subject: "one-time-token",
        connected: false,
        createdAt: "2026-12-10T00:00:00.000Z",
        lastConnectedAt: null,
      },
      {
        id: "stale-cloud-connect",
        label: "T3 Connect",
        subject: "cloud-connect",
        connected: false,
        createdAt: "2026-12-05T00:00:00.000Z",
        lastConnectedAt: "2026-12-06T00:00:00.000Z",
      },
      {
        id: "stale-vnc",
        label: SESSION_VNC_DESKTOP_LABEL,
        subject: "one-time-token",
        connected: false,
        createdAt: "2026-12-05T00:00:00.000Z",
        lastConnectedAt: "2026-12-06T00:00:00.000Z",
      },
    ];
    expect(getSessionLastActivityMs(sessions[1]!)).toBe(Date.parse("2026-12-10T00:00:00.000Z"));
    expect(getSessionLastActivityMs(sessions[2]!)).toBe(Date.parse("2026-12-24T11:50:00.000Z"));

    const autoSel = selectIdleSessionsToPrune({
      sessions,
      idleDays: 7,
      nowMs,
      includeCloudConnect: false,
      protectVncDesktop: true,
    });
    expect(autoSel.candidates.map((s) => s.id)).toEqual(["stale-web", "stale-never-connected"]);
    expect(autoSel.skippedOnlineCount).toBe(1);
    expect(autoSel.skippedProtectedCount).toBe(2);

    const manualSel = selectIdleSessionsToPrune({
      sessions,
      idleDays: 7,
      nowMs,
      includeCloudConnect: false,
      protectVncDesktop: false,
    });
    expect(manualSel.candidates.map((s) => s.id)).toEqual([
      "stale-web",
      "stale-never-connected",
      "stale-vnc",
    ]);
  });
});

describe("@t3-docker/shared storage & disk cleanup schemas", () => {
  it("provides safe diskCleanup defaults and validates field bounds in persisted & update schemas", () => {
    const defaults = GatewayPersistedConfigSchema.parse({}).diskCleanup;
    expect(defaults).toEqual({
      enabled: false,
      intervalHours: 24,
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
      includeOldSnapshots: false,
    });

    // Boundary acceptance
    expect(
      DiskAutoCleanupConfigSchema.parse({
        enabled: true,
        intervalHours: 6,
        snapshotKeepCount: 1,
        scratchMinAgeDays: 1,
        logMinAgeDays: 1,
        includeOldSnapshots: true,
      }),
    ).toEqual({
      enabled: true,
      intervalHours: 6,
      snapshotKeepCount: 1,
      scratchMinAgeDays: 1,
      logMinAgeDays: 1,
      includeOldSnapshots: true,
    });

    expect(
      DiskAutoCleanupConfigSchema.parse({
        intervalHours: 720,
        snapshotKeepCount: 50,
        scratchMinAgeDays: 365,
        logMinAgeDays: 365,
      }),
    ).toEqual({
      enabled: false,
      intervalHours: 720,
      snapshotKeepCount: 50,
      scratchMinAgeDays: 365,
      logMinAgeDays: 365,
      includeOldSnapshots: false,
    });

    // Out-of-bounds & non-integer rejections
    expect(DiskAutoCleanupConfigSchema.safeParse({ intervalHours: 5 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ intervalHours: 721 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ intervalHours: 12.5 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ snapshotKeepCount: 0 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ snapshotKeepCount: 51 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ scratchMinAgeDays: 0 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ scratchMinAgeDays: 366 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ logMinAgeDays: 0 }).success).toBe(false);
    expect(DiskAutoCleanupConfigSchema.safeParse({ logMinAgeDays: 366 }).success).toBe(false);

    // Partial update preserves omitted fields as undefined
    const patch = UpdateGatewaySettingsRequestSchema.parse({
      diskCleanup: {
        enabled: true,
        intervalHours: 48,
        includeOldSnapshots: true,
      },
    });
    expect(patch.diskCleanup).toEqual({
      enabled: true,
      intervalHours: 48,
      includeOldSnapshots: true,
    });
    expect(patch.diskCleanup?.snapshotKeepCount).toBeUndefined();
    expect(patch.diskCleanup?.scratchMinAgeDays).toBeUndefined();
    expect(patch.diskCleanup?.logMinAgeDays).toBeUndefined();
  });

  it("parses and validates DISK_* environment variables in GatewayEnvSchema", () => {
    const emptyEnv = GatewayEnvSchema.parse({
      DISK_AUTO_CLEANUP_ENABLED: "",
      DISK_AUTO_CLEANUP_INTERVAL_HOURS: "",
      DISK_SNAPSHOT_KEEP_COUNT: "",
      DISK_SCRATCH_MIN_AGE_DAYS: "",
      DISK_LOG_MIN_AGE_DAYS: "",
      DISK_AUTO_CLEANUP_SNAPSHOTS: "",
    });
    expect(emptyEnv.DISK_AUTO_CLEANUP_ENABLED).toBeUndefined();
    expect(emptyEnv.DISK_AUTO_CLEANUP_INTERVAL_HOURS).toBeUndefined();
    expect(emptyEnv.DISK_SNAPSHOT_KEEP_COUNT).toBeUndefined();
    expect(emptyEnv.DISK_SCRATCH_MIN_AGE_DAYS).toBeUndefined();
    expect(emptyEnv.DISK_LOG_MIN_AGE_DAYS).toBeUndefined();
    expect(emptyEnv.DISK_AUTO_CLEANUP_SNAPSHOTS).toBeUndefined();

    const populatedEnv = GatewayEnvSchema.parse({
      DISK_AUTO_CLEANUP_ENABLED: "true",
      DISK_AUTO_CLEANUP_INTERVAL_HOURS: "12",
      DISK_SNAPSHOT_KEEP_COUNT: "5",
      DISK_SCRATCH_MIN_AGE_DAYS: "3",
      DISK_LOG_MIN_AGE_DAYS: "14",
      DISK_AUTO_CLEANUP_SNAPSHOTS: "1",
    });
    expect(populatedEnv.DISK_AUTO_CLEANUP_ENABLED).toBe(true);
    expect(populatedEnv.DISK_AUTO_CLEANUP_INTERVAL_HOURS).toBe(12);
    expect(populatedEnv.DISK_SNAPSHOT_KEEP_COUNT).toBe(5);
    expect(populatedEnv.DISK_SCRATCH_MIN_AGE_DAYS).toBe(3);
    expect(populatedEnv.DISK_LOG_MIN_AGE_DAYS).toBe(14);
    expect(populatedEnv.DISK_AUTO_CLEANUP_SNAPSHOTS).toBe(true);

    const disabledEnv = GatewayEnvSchema.parse({
      DISK_AUTO_CLEANUP_ENABLED: "0",
      DISK_AUTO_CLEANUP_SNAPSHOTS: "false",
    });
    expect(disabledEnv.DISK_AUTO_CLEANUP_ENABLED).toBe(false);
    expect(disabledEnv.DISK_AUTO_CLEANUP_SNAPSHOTS).toBe(false);

    // Bounds enforcement on env vars
    expect(GatewayEnvSchema.safeParse({ DISK_AUTO_CLEANUP_INTERVAL_HOURS: "5" }).success).toBe(
      false,
    );
    expect(GatewayEnvSchema.safeParse({ DISK_AUTO_CLEANUP_INTERVAL_HOURS: "721" }).success).toBe(
      false,
    );
    expect(GatewayEnvSchema.safeParse({ DISK_SNAPSHOT_KEEP_COUNT: "0" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ DISK_SNAPSHOT_KEEP_COUNT: "51" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ DISK_SCRATCH_MIN_AGE_DAYS: "0" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ DISK_SCRATCH_MIN_AGE_DAYS: "366" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ DISK_LOG_MIN_AGE_DAYS: "0" }).success).toBe(false);
    expect(GatewayEnvSchema.safeParse({ DISK_LOG_MIN_AGE_DAYS: "366" }).success).toBe(false);
  });

  it("validates DiskCleanupScanOptionsSchema, DiskCleanupRunRequestSchema, categories, and report/result contracts", () => {
    expect(BackgroundTaskDomainEnum.parse("storage")).toBe("storage");
    expect(DiskCleanupGroupEnum.options).toEqual(["caches", "snapshots", "logs_and_temp"]);
    expect(DiskCleanupRiskEnum.options).toEqual(["safe", "caution"]);
    expect(DiskCleanupCategoryIdEnum.options).toEqual([
      "pkg_caches",
      "updater_and_temp",
      "codex_tmp_backups",
      "old_managed_tools",
      "old_snapshots",
      "antigravity_scratch",
      "rotated_logs",
      "v8_browser_caches",
    ]);
    expect(DISK_CLEANUP_AUTO_SAFE_CATEGORIES).toEqual([
      "pkg_caches",
      "updater_and_temp",
      "codex_tmp_backups",
      "old_managed_tools",
      "antigravity_scratch",
      "rotated_logs",
    ]);
    expect(DISK_CLEANUP_AUTO_SAFE_CATEGORIES).not.toContain("old_snapshots");
    expect(DISK_CLEANUP_AUTO_SAFE_CATEGORIES).not.toContain("v8_browser_caches");

    // Scan options defaults, query coercion, and bounds (manual scan allows snapshotKeepCount = 0)
    expect(DiskCleanupScanOptionsSchema.parse({})).toEqual({
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
    });
    expect(
      DiskCleanupScanOptionsSchema.parse({
        snapshotKeepCount: "0",
        scratchMinAgeDays: "3",
        logMinAgeDays: "30",
      }),
    ).toEqual({
      snapshotKeepCount: 0,
      scratchMinAgeDays: 3,
      logMinAgeDays: 30,
    });
    expect(DiskCleanupScanOptionsSchema.safeParse({ snapshotKeepCount: -1 }).success).toBe(false);
    expect(DiskCleanupScanOptionsSchema.safeParse({ snapshotKeepCount: 51 }).success).toBe(false);
    expect(DiskCleanupScanOptionsSchema.safeParse({ scratchMinAgeDays: 0 }).success).toBe(false);
    expect(DiskCleanupScanOptionsSchema.safeParse({ scratchMinAgeDays: 366 }).success).toBe(false);
    expect(DiskCleanupScanOptionsSchema.safeParse({ logMinAgeDays: 0 }).success).toBe(false);
    expect(DiskCleanupScanOptionsSchema.safeParse({ logMinAgeDays: 366 }).success).toBe(false);

    // Cleanup run request defaults, validation, and rejections
    expect(
      DiskCleanupRunRequestSchema.parse({
        categories: ["pkg_caches", "rotated_logs"],
        async: true,
      }),
    ).toEqual({
      categories: ["pkg_caches", "rotated_logs"],
      snapshotKeepCount: 2,
      scratchMinAgeDays: 1,
      logMinAgeDays: 7,
      async: true,
    });
    expect(
      DiskCleanupRunRequestSchema.parse({
        categories: ["old_snapshots"],
        snapshotKeepCount: 0,
        scratchMinAgeDays: 365,
        logMinAgeDays: 365,
      }).snapshotKeepCount,
    ).toBe(0);
    expect(DiskCleanupRunRequestSchema.safeParse({ categories: [] }).success).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({ categories: ["nonexistent_category"] }).success,
    ).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({
        categories: Array.from({ length: 17 }, () => "pkg_caches"),
      }).success,
    ).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({
        categories: ["pkg_caches"],
        snapshotKeepCount: -1,
      }).success,
    ).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({
        categories: ["pkg_caches"],
        snapshotKeepCount: 51,
      }).success,
    ).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({
        categories: ["antigravity_scratch"],
        scratchMinAgeDays: 0,
      }).success,
    ).toBe(false);
    expect(
      DiskCleanupRunRequestSchema.safeParse({
        categories: ["rotated_logs"],
        logMinAgeDays: 366,
      }).success,
    ).toBe(false);

    // Report and result contract smoke checks
    const report = DiskCleanupReportResponseSchema.parse({
      scannedAt: "2026-12-24T12:00:00.000Z",
      durationMs: 42,
      options: {},
      volumes: [
        {
          id: "data",
          mountPath: "/data",
          totalBytes: 100_000_000_000,
          usedBytes: 40_000_000_000,
          freeBytes: 60_000_000_000,
          usedPercent: 40,
        },
      ],
      breakdown: [{ id: "t3_home", path: "/data/t3", sizeBytes: 1_500_000_000 }],
      totalReclaimableBytes: 512_000_000,
      defaultSelectedReclaimableBytes: 256_000_000,
      categories: [
        {
          id: "pkg_caches",
          group: "caches",
          risk: "safe",
          defaultSelected: true,
          reclaimableBytes: 256_000_000,
          itemCount: 4,
          skippedCount: 0,
          blockedReason: null,
          samples: [{ path: "/home/coder/.cache/uv", sizeBytes: 256_000_000, mtimeIso: null }],
        },
      ],
      autoCleanup: {},
    });
    expect(report.options.snapshotKeepCount).toBe(2);
    expect(report.autoCleanup.enabled).toBe(false);

    const runResult = DiskCleanupRunResultSchema.parse({
      startedAt: "2026-12-24T12:01:00.000Z",
      finishedAt: "2026-12-24T12:01:02.000Z",
      totalFreedBytes: 256_000_000,
      totalDeletedCount: 4,
      totalFailedCount: 0,
      categories: [
        {
          id: "pkg_caches",
          deletedCount: 4,
          skippedCount: 0,
          failedCount: 0,
          freedBytes: 256_000_000,
          errors: [],
        },
      ],
    });
    expect(runResult.totalFreedBytes).toBe(256_000_000);
  });
});
