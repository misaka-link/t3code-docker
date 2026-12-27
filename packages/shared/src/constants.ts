export const SUITE_VERSION = "0.2.12";

export const GATEWAY_INTERNAL_PREFIX = "/_t3gw" as const;
export const GATEWAY_API_PREFIX = "/_t3gw/api/v1" as const;
export const GATEWAY_ASSETS_PREFIX = "/_t3gw/assets" as const;

/**
 * Upstream T3 Code WebUI & Gateway internal reserved path prefixes.
 * Custom adminPath and vncPath must never collide with or nest under these.
 */
export const RESERVED_ROUTE_PREFIXES = [
  "/",
  "/pair",
  "/api",
  "/mcp",
  "/.well-known",
  "/assets",
  "/_t3gw",
  "/ws",
  "/oauth",
  "/settings",
  "/guest",
  "/share",
  "/connect",
  "/connect-agent",
  "/approve-agent",
  "/welcome",
  "/wrapped",
  "/threads",
  "/projects",
  "/workflows",
  "/issues",
  "/pull-requests",
  "/usage",
  "/draft",
  "/linked",
  "/new",
] as const;

export const SUPPORTED_LOCALES = ["zh-CN", "en-US"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: SupportedLocale = "zh-CN";

export const THEME_MODES = ["dark", "light", "system"] as const;
export type ThemeMode = (typeof THEME_MODES)[number];

export const RELEASE_CHANNELS = ["stable", "nightly"] as const;
export type ReleaseChannel = (typeof RELEASE_CHANNELS)[number];

export const PRE_SWITCH_SNAPSHOT_MODES = ["none", "config", "full"] as const;
export type PreSwitchSnapshotMode = (typeof PRE_SWITCH_SNAPSHOT_MODES)[number];

export const IMAGE_VARIANTS = ["full", "headless"] as const;
export type ImageVariant = (typeof IMAGE_VARIANTS)[number];

export const BROWSER_ENGINE_MODES = ["native", "desktop", "headless"] as const;
export type BrowserEngineMode = (typeof BROWSER_ENGINE_MODES)[number];

export const CHROMIUM_SUPPORTED_LOCALES = [
  "zh-CN",
  "zh-TW",
  "en-US",
  "en-GB",
  "ja",
  "ko",
  "es",
  "fr",
  "de",
  "ru",
  "pt-BR",
  "pl",
  "sv",
] as const;

export const SYNCABLE_WEB_EXTRA_KEYS = [
  "t3code:theme",
  "t3code:theme-appearance-mode",
  "t3code:theme-follow-system",
  "t3code:theme-halves:v1",
  "t3code:themes:v1",
  "t3code:environment-themes:v1",
  "t3code:typography-advanced",
  "t3code:ui-state:v1",
  "t3code:host-pressure-dismissals",
  "t3code:last-enabled-project-grouping-mode",
  "t3code:sidebar:working-expanded",
  "t3code:sidebar:settled-expanded",
  "t3code:sidebar:snoozed-expanded",
  "t3code:sidebar:collapsed-groups",
  "t3code:right-panel-state:v2",
  "t3code:diff-file-tree-width",
  "t3code:diff-panel-state:v1",
  "t3code:preview-panel-width",
  "t3code:issue-panel-width",
  "t3code:pull-request-panel-width",
  "t3code:pull-request-comment-filter:v1",
  "t3code:usage-page-preferences:v1",
  "t3code:prompt-stash:v2",
  "t3code:prompt-link-opener",
  "t3code:last-editor",
  "t3code:connect-onboarding-opt-out:v1",
  "t3code:terminal-state:v1",
  "t3code:thread-search-history:v1",
  "t3code:worktree-repository-choices:v1",
  "t3code:closed-views:v2",
  "t3code:voice-cleanup-grant:v1",
  "t3code:voice-raw-audio:v1",
  "t3code:last-invoked-script-by-project",
] as const;

export const DESKTOP_RESOLUTION_PRESETS = [
  { label: "1080p (1920 × 1080)", width: 1920, height: 1080 },
  { label: "2K QHD (2560 × 1440)", width: 2560, height: 1440 },
  { label: "HD+ (1600 × 900)", width: 1600, height: 900 },
  { label: "WXGA (1366 × 768)", width: 1366, height: 768 },
] as const;

export interface AgentProviderCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly binary: string;
  readonly alternateBinaries?: readonly string[];
  readonly npmPackage?: string;
  readonly managedByT3?: boolean;
  readonly installHint: string;
  readonly defaultPreinstall: boolean;
}

export const AGENT_PROVIDER_CATALOG: readonly AgentProviderCatalogItem[] = [
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    npmPackage: "@anthropic-ai/claude-code",
    installHint: "claude auth login",
    defaultPreinstall: true,
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    binary: "codex",
    npmPackage: "@openai/codex",
    installHint: "codex login",
    defaultPreinstall: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    binary: "opencode",
    npmPackage: "opencode-ai",
    installHint: "opencode auth login",
    defaultPreinstall: true,
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    binary: "antigravity",
    alternateBinaries: ["agy"],
    managedByT3: true,
    installHint: "Managed natively by T3 Code (Settings → Providers → Antigravity)",
    defaultPreinstall: false,
  },
  {
    id: "cursor",
    name: "Cursor",
    binary: "cursor-agent",
    alternateBinaries: ["agent"],
    managedByT3: true,
    installHint: "Built into T3 Code (Settings → Providers → Cursor)",
    defaultPreinstall: false,
  },
  {
    id: "copilot",
    name: "GitHub Copilot",
    binary: "copilot",
    npmPackage: "@github/copilot",
    installHint: "Settings → Providers → GitHub Copilot (or `copilot login`)",
    defaultPreinstall: false,
  },
  {
    id: "acpRegistry",
    name: "ACP Registry (Kimi / Devin / …)",
    binary: "acp-registry",
    managedByT3: true,
    installHint: "Built into T3 Code >= 0.1.16 (Settings → Providers → ACP Registry)",
    defaultPreinstall: false,
  },
  {
    id: "pi",
    name: "Pi Coding Agent",
    binary: "pi",
    npmPackage: "@mariozechner/pi-coding-agent",
    installHint: "pi login",
    defaultPreinstall: false,
  },
  {
    id: "kiro",
    name: "Kiro CLI",
    binary: "kiro-cli",
    installHint: "curl -fsSL https://cli.kiro.dev/install | bash",
    defaultPreinstall: false,
  },
  {
    id: "muse",
    name: "Muse Code",
    binary: "muse",
    installHint: "Install Muse Code CLI & run `muse login`",
    defaultPreinstall: false,
  },
  {
    id: "fx",
    name: "fx Agent",
    binary: "fx",
    installHint: "Install fx CLI (https://fx.sh)",
    defaultPreinstall: false,
  },
] as const;

export interface MiseToolCatalogItem {
  readonly id: string;
  readonly name: string;
  readonly category: "language" | "forge" | "secret";
  readonly miseSpec: string;
  readonly binary: string;
  readonly versionArgs?: readonly string[];
  readonly fallbackVersionArgs?: readonly (readonly string[])[];
}

export const MISE_TOOL_CATALOG: readonly MiseToolCatalogItem[] = [
  {
    id: "go",
    name: "Go",
    category: "language",
    miseSpec: "go@latest",
    binary: "go",
    versionArgs: ["version"],
  },
  { id: "rust", name: "Rust", category: "language", miseSpec: "rust@latest", binary: "rustc" },
  { id: "bun", name: "Bun", category: "language", miseSpec: "bun@latest", binary: "bun" },
  { id: "deno", name: "Deno", category: "language", miseSpec: "deno@latest", binary: "deno" },
  {
    id: "glab",
    name: "GitLab CLI (glab)",
    category: "forge",
    miseSpec: "gitlab:gitlab-org/cli@latest",
    binary: "glab",
    versionArgs: ["--version"],
    fallbackVersionArgs: [["version"]],
  },
  {
    id: "fj",
    name: "Forgejo CLI (fj)",
    category: "forge",
    miseSpec: "forgejo:forgejo-contrib/forgejo-cli@latest",
    binary: "fj",
    versionArgs: ["version"],
    fallbackVersionArgs: [["--version"]],
  },
  {
    id: "gt",
    name: "Gitea CLI (gt)",
    category: "forge",
    miseSpec: "forgejo:gitea/cli[api_url=https://gitea.com/api/v1,rename_exe=gt]@latest",
    binary: "gt",
    versionArgs: ["version"],
    fallbackVersionArgs: [["--version"]],
  },
  {
    id: "1password",
    name: "1Password CLI (op)",
    category: "secret",
    miseSpec: "1password-cli@latest",
    binary: "op",
  },
] as const;
