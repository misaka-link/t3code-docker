import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Archive,
  ArrowLeft,
  Cpu,
  HardDrive,
  Layers,
  Loader2,
  LogOut,
  Monitor,
  RefreshCw,
  Shield,
  Terminal,
} from "lucide-react";
import type { BootstrapResponse, SupervisorStatus } from "@t3-docker/shared";
import { UiPreferencesProvider, useUiPreferences } from "./i18n/context";
import { gatewayApi, setUnauthorizedHandler } from "./lib/api";
import { GlobalTasksProvider, useGlobalTasks } from "./lib/global-tasks";
import { Badge, Button, StatusDot, TopLocaleThemeControls } from "./components/ui";
import { TaskDrawer } from "./components/TaskDrawer";
import { SetupView } from "./pages/SetupView";
import { LoginView } from "./pages/LoginView";
import { VncWakeView } from "./pages/VncWakeView";
import { OverviewTab } from "./pages/OverviewTab";
import { VersionsTab } from "./pages/VersionsTab";
import { ConnectAccessTab } from "./pages/ConnectAccessTab";
import { DesktopTab } from "./pages/DesktopTab";
import { ProvidersTab } from "./pages/ProvidersTab";
import { SnapshotsTab } from "./pages/SnapshotsTab";
import { StorageTab } from "./pages/StorageTab";

type TabId = "overview" | "versions" | "connect" | "desktop" | "providers" | "snapshots" | "storage";

function isSafeRelativeNextUrl(nextUrl: string | null): nextUrl is string {
  if (!nextUrl) return false;
  if (!nextUrl.startsWith("/") || nextUrl.startsWith("//") || nextUrl.startsWith("/\\")) {
    return false;
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(nextUrl)) return false;
  return true;
}

function ConsoleShellInner(props: {
  readonly bootstrap: BootstrapResponse;
  readonly onRefreshBootstrap: () => Promise<void>;
}) {
  const { t } = useUiPreferences();
  const { showToast } = useGlobalTasks();
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [supervisor, setSupervisor] = useState<SupervisorStatus | null>(null);
  const [routes, setRoutes] = useState(props.bootstrap.routes);
  const [loggingOut, setLoggingOut] = useState(false);
  const scrollPaneRef = useRef<HTMLDivElement | null>(null);
  const prefSeqRef = useRef(0);

  useEffect(() => {
    setRoutes(props.bootstrap.routes);
  }, [props.bootstrap.routes.adminPath, props.bootstrap.routes.vncPath]);

  useEffect(() => {
    scrollPaneRef.current?.scrollTo({ top: 0 });
  }, [activeTab]);

  const refreshSupervisor = useCallback(async () => {
    if (typeof document !== "undefined" && document.hidden) return;
    try {
      setSupervisor(await gatewayApi.getSupervisorStatus());
    } catch {
      // 401 is handled globally via unauthorizedHandler; transient network glitches retry next tick
    }
  }, []);

  const handleRoutesChanged = useCallback((nextAdmin: string, nextVnc: string) => {
    setRoutes({ adminPath: nextAdmin, vncPath: nextVnc });
  }, []);

  useEffect(() => {
    if (!props.bootstrap.authenticated || props.bootstrap.setupRequired) return undefined;
    void refreshSupervisor();
    const timer = setInterval(() => void refreshSupervisor(), 5000);
    return () => clearInterval(timer);
  }, [props.bootstrap.authenticated, props.bootstrap.setupRequired, refreshSupervisor]);

  const handleAuthComplete = async () => {
    const params = new URLSearchParams(window.location.search);
    const nextUrl = params.get("next");
    if (isSafeRelativeNextUrl(nextUrl)) {
      window.location.replace(nextUrl);
      return;
    }
    await props.onRefreshBootstrap();
  };

  if (props.bootstrap.setupRequired) {
    return <SetupView onCompleted={handleAuthComplete} />;
  }

  if (!props.bootstrap.authenticated) {
    return <LoginView onLoggedIn={handleAuthComplete} />;
  }

  // If browser navigated directly to `vncPath` while desktop was hibernated, show waking transition
  if (
    props.bootstrap.capabilities.desktopSupported &&
    (window.location.pathname === routes.vncPath ||
      window.location.pathname.startsWith(`${routes.vncPath}/`))
  ) {
    return <VncWakeView vncPath={routes.vncPath} adminPath={routes.adminPath} />;
  }

  const navItems: Array<{ id: TabId; label: string; icon: typeof Activity; hidden?: boolean }> = [
    { id: "overview", label: t.nav.overview, icon: Activity },
    { id: "versions", label: t.nav.versions, icon: Layers },
    { id: "connect", label: t.nav.connect, icon: Shield },
    {
      id: "desktop",
      label: t.nav.desktop,
      icon: Monitor,
      hidden: !props.bootstrap.capabilities.desktopSupported,
    },
    { id: "providers", label: t.nav.providers, icon: Cpu },
    { id: "snapshots", label: t.nav.snapshots, icon: Archive },
    { id: "storage", label: t.nav.storage, icon: HardDrive },
  ];

  const persistPref = (patch: {
    locale?: "zh-CN" | "en-US";
    theme?: "dark" | "light" | "system";
  }) => {
    const seq = ++prefSeqRef.current;
    void gatewayApi
      .updateGatewaySettings({ ...patch, revokeAllSessions: false })
      .then(async () => {
        if (prefSeqRef.current === seq) {
          await props.onRefreshBootstrap();
        }
      })
      .catch((err) => {
        showToast({
          tone: "error",
          title: err instanceof Error ? err.message : t.common.error,
        });
      });
  };

  const handleLogout = async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await gatewayApi.logout();
      await props.onRefreshBootstrap();
    } catch (err) {
      showToast({
        tone: "error",
        title: err instanceof Error ? err.message : t.common.error,
      });
    } finally {
      setLoggingOut(false);
    }
  };

  const headerDotTone =
    supervisor?.state === "healthy"
      ? "green"
      : supervisor?.state === "degraded"
        ? "red"
        : supervisor?.state === "stopped" || !supervisor
          ? "gray"
          : "amber";

  return (
    <div className="h-dvh overflow-hidden flex flex-col md:flex-row bg-[var(--background)] text-[var(--foreground)]">
      {/* T3 Settings-styled Sidebar */}
      <aside
        data-slot="sidebar"
        className="w-full md:w-60 md:h-full shrink-0 bg-[var(--sidebar)] border-b md:border-b-0 md:border-r border-[var(--sidebar-border)] flex flex-col"
      >
        <div className="h-[52px] shrink-0 px-3.5 flex items-center justify-between border-b border-[var(--sidebar-border)]">
          <a
            href="/"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--sidebar-foreground)] hover:opacity-80"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>{t.brand.backToWorkspace}</span>
          </a>
          <Badge tone="neutral">v{props.bootstrap.suiteVersion}</Badge>
        </div>

        <nav
          aria-label={t.brand.title}
          className="p-2 flex md:flex-col md:flex-1 md:min-h-0 gap-1 overflow-x-auto md:overflow-y-auto"
        >
          {navItems
            .filter((item) => !item.hidden)
            .map((item) => {
              const Icon = item.icon;
              const selected = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={selected ? "page" : undefined}
                  onClick={() => setActiveTab(item.id)}
                  className={`flex items-center gap-2.5 px-2.5 py-2 rounded-[var(--control-radius)] text-xs font-medium whitespace-nowrap transition-colors cursor-pointer ${
                    selected
                      ? "bg-[var(--sidebar-row-selected)] text-[var(--foreground)]"
                      : "text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-row-hover)] hover:text-[var(--sidebar-foreground)]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
        </nav>

        <div className="hidden md:flex shrink-0 mt-auto p-3 border-t border-[var(--sidebar-border)] items-center justify-between">
          <div className="flex items-center gap-2 text-xs text-[var(--sidebar-muted)]">
            <Terminal className="h-3.5 w-3.5" />
            <span className="font-mono">{props.bootstrap.variant}</span>
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={loggingOut}
            onClick={() => void handleLogout()}
          >
            {loggingOut ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <LogOut className="h-3.5 w-3.5" />
            )}
            <span>{t.brand.logout}</span>
          </Button>
        </div>
      </aside>

      {/* Main Content Workspace + Bottom Collapsible Task Drawer */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <div
          ref={scrollPaneRef}
          data-settings-page-scroll
          className="flex-1 min-w-0 min-h-0 flex flex-col overflow-y-auto"
        >
          <header className="h-[52px] shrink-0 px-4 md:px-5 border-b border-[var(--border)] t3-surface-glass sticky top-0 z-20 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <StatusDot tone={headerDotTone} />
              <span className="text-xs font-medium truncate">{t.brand.title}</span>
              {supervisor?.activeVersion && (
                <Badge tone="info">T3 {supervisor.activeVersion}</Badge>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <TopLocaleThemeControls onPersistPreference={persistPref} />
              <Button
                variant="ghost"
                size="sm"
                className="md:hidden"
                disabled={loggingOut}
                title={t.brand.logout}
                aria-label={t.brand.logout}
                onClick={() => void handleLogout()}
              >
                {loggingOut ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <LogOut className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </header>

          <main className="flex-1 p-5 md:p-7 max-w-4xl w-full mx-auto">
            {activeTab === "overview" && (
              <OverviewTab status={supervisor} onRefreshStatus={refreshSupervisor} />
            )}
            {activeTab === "versions" && (
              <VersionsTab onVersionChanged={refreshSupervisor} />
            )}
            {activeTab === "connect" && (
              <ConnectAccessTab onRoutesChanged={handleRoutesChanged} />
            )}
            {activeTab === "desktop" && props.bootstrap.capabilities.desktopSupported && (
              <DesktopTab vncPath={routes.vncPath} />
            )}
            {activeTab === "providers" && (
              <ProvidersTab desktopSupported={props.bootstrap.capabilities.desktopSupported} />
            )}
            {activeTab === "snapshots" && (
              <SnapshotsTab
                onRefreshStatus={refreshSupervisor}
                onRefreshBootstrap={props.onRefreshBootstrap}
              />
            )}
            {activeTab === "storage" && <StorageTab onRefreshStatus={refreshSupervisor} />}
          </main>
        </div>

        <TaskDrawer activeTab={activeTab} onNavigateTab={setActiveTab} />
      </div>
    </div>
  );
}

function ConsoleShell(props: {
  readonly bootstrap: BootstrapResponse;
  readonly onRefreshBootstrap: () => Promise<void>;
}) {
  const { t } = useUiPreferences();
  const unauthorizedPendingRef = useRef(false);

  const handleUnauthorized = useCallback(() => {
    if (unauthorizedPendingRef.current) return;
    unauthorizedPendingRef.current = true;
    void props.onRefreshBootstrap().finally(() => {
      unauthorizedPendingRef.current = false;
    });
  }, [props]);

  useEffect(() => {
    if (!props.bootstrap.authenticated || props.bootstrap.setupRequired) {
      setUnauthorizedHandler(null);
      return;
    }
    setUnauthorizedHandler(handleUnauthorized);
    return () => setUnauthorizedHandler(null);
  }, [props.bootstrap.authenticated, props.bootstrap.setupRequired, handleUnauthorized]);

  // Clear unused `t` warning cleanly while keeping provider order
  void t;

  return (
    <GlobalTasksProvider
      authenticated={props.bootstrap.authenticated && !props.bootstrap.setupRequired}
      onUnauthorized={handleUnauthorized}
    >
      <ConsoleShellInner
        bootstrap={props.bootstrap}
        onRefreshBootstrap={props.onRefreshBootstrap}
      />
    </GlobalTasksProvider>
  );
}

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const loadBootstrap = useCallback(async () => {
    setRetrying(true);
    try {
      const data = await gatewayApi.getBootstrap();
      setBootstrap(data);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to reach gateway");
    } finally {
      setRetrying(false);
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center p-4 bg-[var(--background)] text-[var(--foreground)]">
        <div className="t3-card max-w-md w-full p-6 space-y-4 text-center">
          <div className="text-xs font-mono text-red-400 break-words">
            Gateway connection error: {loadError}
          </div>
          <Button
            variant="primary"
            size="sm"
            disabled={retrying}
            onClick={() => void loadBootstrap()}
          >
            {retrying ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>Retry / 重试</span>
          </Button>
        </div>
      </div>
    );
  }

  if (!bootstrap) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[var(--background)] text-[var(--muted-foreground)]">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  return (
    <UiPreferencesProvider
      initialLocale={bootstrap.locale}
      effectiveAppLocale={bootstrap.effectiveAppLocale}
      setupRequired={bootstrap.setupRequired}
      initialTheme={bootstrap.theme}
    >
      <ConsoleShell bootstrap={bootstrap} onRefreshBootstrap={loadBootstrap} />
    </UiPreferencesProvider>
  );
}
