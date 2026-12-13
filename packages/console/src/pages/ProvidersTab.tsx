import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  Cpu,
  Download,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
} from "lucide-react";
import type { BrowserEngineMode, ProvidersOverview } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { BrowserModeSelector } from "../components/BrowserModeSelector";
import { Badge, Button, Input, Switch } from "../components/ui";

export function ProvidersTab(props: { readonly desktopSupported: boolean }) {
  const { t } = useUiPreferences();
  const {
    trackTask,
    attachToTaskById,
    getRunningTaskForDomain,
    setDrawerExpanded,
    completedRevision,
    showToast,
    confirm,
  } = useGlobalTasks();

  const [data, setData] = useState<ProvidersOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pendingBrowserMode, setPendingBrowserMode] = useState<BrowserEngineMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [proxySaved, setProxySaved] = useState(false);

  // Outbound proxy form (initialized once on first load or after explicit save)
  const [httpProxy, setHttpProxy] = useState("");
  const [httpsProxy, setHttpsProxy] = useState("");
  const [noProxy, setNoProxy] = useState("localhost,127.0.0.1,::1");
  const proxyInitializedRef = useRef(false);
  const proxySavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (proxySavedTimerRef.current) clearTimeout(proxySavedTimerRef.current);
    };
  }, []);

  const load = useCallback(
    async (opts?: { readonly silent?: boolean; readonly syncProxyForm?: boolean }) => {
      if (!opts?.silent) {
        setRefreshing(true);
      }
      try {
        const res = await gatewayApi.getProviders();
        setData(res);
        setError(null);
        if (!proxyInitializedRef.current || opts?.syncProxyForm) {
          proxyInitializedRef.current = true;
          setHttpProxy(res.workerEnv.httpProxy);
          setHttpsProxy(res.workerEnv.httpsProxy);
          setNoProxy(res.workerEnv.noProxy);
        }
        if (res.activeTask && res.activeTask.status === "running") {
          const alreadyTracking = getRunningTaskForDomain("packages");
          if (!alreadyTracking || alreadyTracking.id !== res.activeTask.id) {
            trackTask(res.activeTask, { autoExpand: false });
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : t.common.error);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [getRunningTaskForDomain, t.common.error, trackTask],
  );

  useEffect(() => {
    void load({ silent: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (completedRevision.packages > 0) {
      void load({ silent: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completedRevision.packages]);

  const runningPkgTask =
    getRunningTaskForDomain("packages") ??
    (data?.activeTask?.status === "running" ? data.activeTask : null);

  const isTargetRunning = (kind: "agent" | "toolchain", id: string) =>
    Boolean(
      runningPkgTask &&
        runningPkgTask.target?.kind === kind &&
        runningPkgTask.target?.id === id,
    );

  const getRunningActionLabel = (action: string | undefined) => {
    if (action === "upgrade") return t.providers.upgradingBtn;
    if (action === "uninstall") return t.providers.uninstallingBtn;
    return t.providers.installingBtn;
  };

  const handleMutate = async (
    kind: "agent" | "toolchain",
    id: string,
    name: string,
    action: "install" | "upgrade" | "uninstall",
  ) => {
    if (action === "uninstall") {
      const titleTpl =
        kind === "agent"
          ? t.providers.confirmUninstallAgentTitle
          : t.providers.confirmUninstallToolTitle;
      const desc =
        kind === "agent"
          ? t.providers.confirmUninstallAgentDesc
          : t.providers.confirmUninstallToolDesc;
      const ok = await confirm({
        title: titleTpl.replace("{name}", name),
        description: desc,
        confirmLabel: t.providers.uninstallBtn,
        tone: "danger",
      });
      if (!ok) return;
    }

    setBusyId(`${kind}:${id}:${action}`);
    setError(null);
    try {
      const res = await gatewayApi.mutatePackageAsync({ kind, id, action });
      trackTask(res.task, { autoExpand: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.activeTaskId) {
        await attachToTaskById(err.activeTaskId, { autoExpand: true });
        showToast({ tone: "info", title: t.tasks.taskConflictHint });
      } else {
        const msg = err instanceof Error ? err.message : t.common.error;
        setError(msg);
        showToast({ tone: "error", title: msg });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleTelemetry = async (
    field: "disableT3Telemetry" | "disableAntigravityTelemetry",
    val: boolean,
  ) => {
    if (!data) return;
    setBusyId(`telemetry:${field}`);
    setError(null);
    try {
      const res = await gatewayApi.updateWorkerEnv({ [field]: val }, true);
      setData(res);
      showToast({ tone: "success", title: t.providers.telemetrySavedNotice });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setBusyId(null);
    }
  };

  const handleBrowserModeChange = async (nextMode: BrowserEngineMode) => {
    if (!data) return;
    setBusyId("browser-mode");
    setPendingBrowserMode(nextMode);
    setError(null);
    try {
      const res = await gatewayApi.setBrowserMode(nextMode);
      setData(res);
      showToast({ tone: "success", title: t.providers.browserModeSwitchedNotice });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setBusyId(null);
      setPendingBrowserMode(null);
    }
  };

  const handleSaveProxy = async (e: FormEvent) => {
    e.preventDefault();
    if (!data || busyId !== null || runningPkgTask) return;
    setBusyId("proxy");
    setProxyError(null);
    setProxySaved(false);
    try {
      const res = await gatewayApi.updateWorkerEnv(
        {
          httpProxy,
          httpsProxy,
          noProxy,
        },
        true,
      );
      setData(res);
      setHttpProxy(res.workerEnv.httpProxy);
      setHttpsProxy(res.workerEnv.httpsProxy);
      setNoProxy(res.workerEnv.noProxy);
      setProxySaved(true);
      if (proxySavedTimerRef.current) clearTimeout(proxySavedTimerRef.current);
      proxySavedTimerRef.current = setTimeout(() => setProxySaved(false), 3000);
      showToast({ tone: "success", title: t.providers.proxySavedNotice });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setProxyError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setBusyId(null);
    }
  };

  const pkgButtonsDisabled = !data || busyId !== null || Boolean(runningPkgTask);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{t.providers.title}</h2>
          <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.providers.subtitle}</p>
        </div>
        <Button
          size="sm"
          disabled={refreshing || loading}
          onClick={() => void load({ silent: false })}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          <span>{t.providers.refreshDetectBtn}</span>
        </Button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
          {error}
        </div>
      )}

      {runningPkgTask && (
        <div className="rounded-lg border border-blue-500/35 bg-blue-500/10 p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2.5 min-w-0">
            <Loader2 className="h-4 w-4 animate-spin text-blue-400 shrink-0" />
            <div className="min-w-0">
              <div className="font-medium text-blue-300 truncate">{runningPkgTask.title}</div>
              {runningPkgTask.title.startsWith("Preinstall ") && (
                <div className="text-[11px] text-[var(--muted-foreground)] mt-0.5">
                  {t.tasks.preinstallRunningHint}
                </div>
              )}
            </div>
          </div>
          <Button size="sm" onClick={() => setDrawerExpanded(true)}>
            <Terminal className="h-3.5 w-3.5" />
            <span>{t.tasks.expandLogs}</span>
          </Button>
        </div>
      )}

      {/* 0. Privacy & Telemetry Controls (T3 Code & Antigravity) */}
      <section className="t3-card p-5 space-y-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-[var(--muted-foreground)]" />
            <h3 className="text-sm font-semibold">{t.providers.telemetryTitle}</h3>
          </div>
          {busyId?.startsWith("telemetry:") && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-blue-400">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{t.common.saving}</span>
            </span>
          )}
        </div>

        <div className="flex items-center justify-between gap-4">
          <span className="text-xs text-[var(--muted-foreground)] leading-relaxed">
            {t.providers.disableT3TelemetryLabel}
          </span>
          <Switch
            ariaLabel={t.providers.disableT3TelemetryLabel}
            checked={data ? data.workerEnv.disableT3Telemetry : true}
            disabled={!data || busyId !== null}
            onChange={(val) => void handleToggleTelemetry("disableT3Telemetry", val)}
          />
        </div>

        <div className="flex items-center justify-between gap-4 pt-2 border-t border-[var(--border)]">
          <span className="text-xs text-[var(--muted-foreground)] leading-relaxed">
            {t.providers.disableAgyTelemetryLabel}
          </span>
          <Switch
            ariaLabel={t.providers.disableAgyTelemetryLabel}
            checked={data ? data.workerEnv.disableAntigravityTelemetry : true}
            disabled={!data || busyId !== null}
            onChange={(val) => void handleToggleTelemetry("disableAntigravityTelemetry", val)}
          />
        </div>

        <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed pt-1">
          {t.providers.agyAccountTelemetryHint}
        </p>
      </section>

      {/* 1. AI Browser Engine Mode Switch */}
      <BrowserModeSelector
        mode={(data?.browserMode ?? "native") as BrowserEngineMode}
        desktopSupported={props.desktopSupported}
        disabled={!data || busyId !== null}
        pendingMode={pendingBrowserMode}
        onChange={(nextMode) => void handleBrowserModeChange(nextMode)}
      />

      {/* 2. Coding Agent CLIs */}
      <section className="t3-card p-5 space-y-3">
        <div className="flex items-center gap-2">
          <Cpu className="h-4 w-4 text-[var(--muted-foreground)]" />
          <h3 className="text-sm font-semibold">{t.providers.agentsTitle}</h3>
        </div>

        {loading && !data ? (
          <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t.providers.probingHint}</span>
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {(data?.agents ?? []).map((agent) => {
              const running = isTargetRunning("agent", agent.id);
              const runningAction = running ? runningPkgTask?.target?.action : undefined;
              const submittingAction =
                busyId?.startsWith(`agent:${agent.id}:`) ? busyId.split(":")[2] : undefined;
              const activeAction = runningAction ?? submittingAction;

              return (
                <div
                  key={agent.id}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold">{agent.name}</span>
                      <code className="text-[11px] font-mono text-[var(--muted-foreground)]">
                        {agent.binary}
                      </code>
                      {agent.managedByT3 && (
                        <Badge tone="info">{t.providers.managedByT3Badge}</Badge>
                      )}
                      <Badge tone={agent.installed ? "success" : "neutral"}>
                        {agent.installed
                          ? (agent.version ?? t.common.installed)
                          : t.common.notInstalled}
                      </Badge>
                    </div>
                    <div className="text-[11px] text-[var(--muted-foreground)] mt-0.5 font-mono">
                      {agent.installHint}
                    </div>
                  </div>

                  {agent.npmPackage && (
                    <div className="flex items-center gap-1.5">
                      {!agent.installed ? (
                        <Button
                          size="sm"
                          variant="primary"
                          disabled={pkgButtonsDisabled}
                          onClick={() =>
                            void handleMutate("agent", agent.id, agent.name, "install")
                          }
                        >
                          {activeAction === "install" ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          <span>
                            {activeAction === "install"
                              ? t.providers.installingBtn
                              : t.providers.installBtn}
                          </span>
                        </Button>
                      ) : (
                        <>
                          <Button
                            size="sm"
                            disabled={pkgButtonsDisabled}
                            onClick={() =>
                              void handleMutate("agent", agent.id, agent.name, "upgrade")
                            }
                          >
                            {activeAction === "upgrade" ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <RefreshCw className="h-3 w-3" />
                            )}
                            <span>
                              {activeAction === "upgrade"
                                ? t.providers.upgradingBtn
                                : t.providers.upgradeBtn}
                            </span>
                          </Button>
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={`${t.providers.uninstallBtn} ${agent.name}`}
                            title={t.providers.uninstallBtn}
                            disabled={pkgButtonsDisabled}
                            onClick={() =>
                              void handleMutate("agent", agent.id, agent.name, "uninstall")
                            }
                          >
                            {activeAction === "uninstall" ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                          </Button>
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. Mise Toolchains */}
      <section className="t3-card p-5 space-y-3">
        <h3 className="text-sm font-semibold">{t.providers.toolchainsTitle}</h3>
        {loading && !data ? (
          <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{t.providers.probingHint}</span>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {(data?.toolchains ?? []).map((tool) => {
              const running = isTargetRunning("toolchain", tool.id);
              const runningAction = running ? runningPkgTask?.target?.action : undefined;
              const submittingAction =
                busyId?.startsWith(`toolchain:${tool.id}:`) ? busyId.split(":")[2] : undefined;
              const activeAction = runningAction ?? submittingAction;

              return (
                <div
                  key={tool.id}
                  className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/35 p-3 flex items-center justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium truncate">{tool.name}</div>
                    <div className="text-[11px] font-mono text-[var(--muted-foreground)] truncate">
                      {tool.installed ? (tool.version ?? t.common.installed) : t.common.notInstalled}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    {!tool.installed ? (
                      <Button
                        size="sm"
                        variant={activeAction ? "primary" : "secondary"}
                        disabled={pkgButtonsDisabled}
                        onClick={() =>
                          void handleMutate("toolchain", tool.id, tool.name, "install")
                        }
                      >
                        {activeAction ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3" />
                        )}
                        <span>
                          {activeAction
                            ? getRunningActionLabel(activeAction)
                            : t.providers.installBtn}
                        </span>
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={pkgButtonsDisabled}
                          onClick={() =>
                            void handleMutate("toolchain", tool.id, tool.name, "upgrade")
                          }
                        >
                          {activeAction === "upgrade" ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3 w-3" />
                          )}
                          <span>
                            {activeAction === "upgrade"
                              ? t.providers.upgradingBtn
                              : t.providers.upgradeBtn}
                          </span>
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={`${t.providers.uninstallBtn} ${tool.name}`}
                          title={t.providers.uninstallBtn}
                          disabled={pkgButtonsDisabled}
                          onClick={() =>
                            void handleMutate("toolchain", tool.id, tool.name, "uninstall")
                          }
                        >
                          {activeAction === "uninstall" ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Trash2 className="h-3 w-3" />
                          )}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 4. Worker Outbound Proxy */}
      <form onSubmit={handleSaveProxy} className="t3-card p-5 space-y-3.5">
        <div className="space-y-1">
          <h3 className="text-sm font-semibold">{t.providers.proxySectionTitle}</h3>
          <p className="text-[11px] text-[var(--muted-foreground)]">
            {t.providers.restartingOnSaveHint}
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="space-y-1">
            <label
              htmlFor="t3-http-proxy"
              className="block text-[11px] font-mono text-[var(--muted-foreground)]"
            >
              {t.providers.httpProxyLabel}
            </label>
            <Input
              id="t3-http-proxy"
              disabled={!data || busyId !== null}
              value={httpProxy}
              onChange={(e) => setHttpProxy(e.target.value)}
              placeholder="http://host.docker.internal:7890"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor="t3-https-proxy"
              className="block text-[11px] font-mono text-[var(--muted-foreground)]"
            >
              {t.providers.httpsProxyLabel}
            </label>
            <Input
              id="t3-https-proxy"
              disabled={!data || busyId !== null}
              value={httpsProxy}
              onChange={(e) => setHttpsProxy(e.target.value)}
              placeholder="http://host.docker.internal:7890"
              className="font-mono"
            />
          </div>
          <div className="space-y-1">
            <label
              htmlFor="t3-no-proxy"
              className="block text-[11px] font-mono text-[var(--muted-foreground)]"
            >
              {t.providers.noProxyLabel}
            </label>
            <Input
              id="t3-no-proxy"
              disabled={!data || busyId !== null}
              value={noProxy}
              onChange={(e) => setNoProxy(e.target.value)}
              className="font-mono"
            />
          </div>
        </div>
        {proxyError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
            {proxyError}
          </div>
        )}
        <div className="flex items-center gap-3">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={!data || busyId !== null || Boolean(runningPkgTask)}
          >
            {busyId === "proxy" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{busyId === "proxy" ? t.common.saving : t.common.save}</span>
          </Button>
          {proxySaved && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
              <Check className="h-3.5 w-3.5" />
              {t.common.saved}
            </span>
          )}
        </div>
      </form>
    </div>
  );
}
