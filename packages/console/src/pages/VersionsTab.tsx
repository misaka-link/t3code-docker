import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Loader2, RefreshCw, RotateCcw, Terminal, Trash2 } from "lucide-react";
import type { PreSwitchSnapshotMode, VersionsOverview } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button, Select } from "../components/ui";

const RETENTION_PRESETS = [1, 2, 3, 5, 10, 0] as const;

function formatMb(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function VersionsTab(props: { readonly onVersionChanged: () => Promise<void> }) {
  const { onVersionChanged } = props;
  const { t } = useUiPreferences();
  const {
    activeTask,
    trackTask,
    attachToTaskById,
    getRunningTaskForDomain,
    drawerExpanded,
    setDrawerExpanded,
    setVersionSwitchProgress,
    showToast,
    confirm,
  } = useGlobalTasks();

  const [data, setData] = useState<VersionsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [channelBusy, setChannelBusy] = useState(false);
  const [linkedPolicyBusy, setLinkedPolicyBusy] = useState(false);
  const [retentionBusy, setRetentionBusy] = useState(false);
  const [pruningInactive, setPruningInactive] = useState(false);
  const [removingVer, setRemovingVer] = useState<string | null>(null);
  const [switchingVer, setSwitchingVer] = useState<string | null>(null);
  const [pendingSwitchTarget, setPendingSwitchTarget] = useState<{
    readonly version: string;
    readonly installed: boolean;
  } | null>(null);
  const [snapshotMode, setSnapshotMode] = useState<PreSwitchSnapshotMode>("none");
  const [error, setError] = useState<string | null>(null);
  const wasSwitchingRef = useRef(false);
  const targetVerRef = useRef<string | null>(null);
  const trackedTaskIdRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const activeLoadsRef = useRef(0);
  const progressRef = useRef<HTMLElement | null>(null);
  const taskHelpersRef = useRef({
    activeTask,
    getRunningTaskForDomain,
    trackTask,
  });
  taskHelpersRef.current = {
    activeTask,
    getRunningTaskForDomain,
    trackTask,
  };

  const applyOverview = useCallback(
    (next: VersionsOverview) => {
      setData(next);
      if (next.activeTask?.status === "running") {
        trackedTaskIdRef.current = next.activeTask.id;
        if (
          taskHelpersRef.current.getRunningTaskForDomain("versions")?.id !== next.activeTask.id
        ) {
          taskHelpersRef.current.trackTask(next.activeTask, { autoExpand: false });
        }
      }
      if (next.switching && next.switchProgress) {
        setSwitchingVer(next.switchProgress.targetVersion);
        targetVerRef.current = next.switchProgress.targetVersion;
        setVersionSwitchProgress(next.switchProgress);
      } else {
        setVersionSwitchProgress(null);
        if (next.lastOperationError) {
          setError(next.lastOperationError);
        }
      }
    },
    [setVersionSwitchProgress],
  );

  const load = useCallback(
    async (refresh = false) => {
      const seq = ++requestSeqRef.current;
      activeLoadsRef.current += 1;
      setLoading(true);
      setError(null);
      try {
        const next = await gatewayApi.getVersions(refresh);
        if (seq !== requestSeqRef.current) return;
        applyOverview(next);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(err instanceof Error ? err.message : t.common.error);
      } finally {
        activeLoadsRef.current = Math.max(0, activeLoadsRef.current - 1);
        if (activeLoadsRef.current === 0) {
          setLoading(false);
        }
      }
    },
    [applyOverview, t.common.error],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    if (!pendingSwitchTarget) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setPendingSwitchTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingSwitchTarget]);

  useEffect(() => {
    const isSwitching = Boolean(data?.switching);
    if (isSwitching) {
      wasSwitchingRef.current = true;
      if (data?.switchProgress) {
        setVersionSwitchProgress(data.switchProgress);
        targetVerRef.current = data.switchProgress.targetVersion;
      }
    }
    if (!isSwitching) {
      return undefined;
    }

    let cancelled = false;
    let inFlight = false;
    let pollFailures = 0;

    const timer = setInterval(() => {
      if (cancelled || inFlight) return;
      inFlight = true;
      void (async () => {
        const seq = ++requestSeqRef.current;
        try {
          const latest = await gatewayApi.getVersions(false);
          if (cancelled || seq !== requestSeqRef.current) return;
          pollFailures = 0;
          setData(latest);

          if (latest.activeTask?.status === "running") {
            trackedTaskIdRef.current = latest.activeTask.id;
            if (
              taskHelpersRef.current.getRunningTaskForDomain("versions")?.id !==
              latest.activeTask.id
            ) {
              taskHelpersRef.current.trackTask(latest.activeTask, { autoExpand: false });
            }
          }

          if (latest.switching) {
            if (latest.switchProgress) {
              setVersionSwitchProgress(latest.switchProgress);
              targetVerRef.current = latest.switchProgress.targetVersion;
            }
          } else {
            setSwitchingVer(null);
            setVersionSwitchProgress(null);
            const finalVer = latest.activeVersion ?? targetVerRef.current ?? "";
            const currentFocused = taskHelpersRef.current.activeTask;
            const runningVersionsTask =
              taskHelpersRef.current.getRunningTaskForDomain("versions");
            const handledByTaskDrawer = Boolean(
              runningVersionsTask ||
                (trackedTaskIdRef.current &&
                  (latest.lastTask?.id === trackedTaskIdRef.current ||
                    currentFocused?.id === trackedTaskIdRef.current)) ||
                (finalVer &&
                  latest.lastTask?.target?.id === finalVer &&
                  currentFocused?.id === latest.lastTask?.id),
            );
            trackedTaskIdRef.current = null;

            if (latest.lastOperationError) {
              setError(latest.lastOperationError);
              if (!handledByTaskDrawer) {
                showToast({ tone: "error", title: latest.lastOperationError });
              }
              wasSwitchingRef.current = false;
            } else if (wasSwitchingRef.current) {
              wasSwitchingRef.current = false;
              if (finalVer && !handledByTaskDrawer) {
                showToast({
                  tone: "success",
                  title: t.versions.switchSuccessNotice.replace("{version}", finalVer),
                });
              }
              await onVersionChanged();
            }
          }
        } catch {
          if (cancelled || seq !== requestSeqRef.current) return;
          pollFailures += 1;
          if (pollFailures >= 8 && !cancelled) {
            cancelled = true;
            clearInterval(timer);
            requestSeqRef.current += 1;
            setSwitchingVer(null);
            setVersionSwitchProgress(null);
            setData((prev) => (prev ? { ...prev, switching: false, switchProgress: null } : prev));
            setError(t.versions.pollFailedError);
            showToast({ tone: "error", title: t.versions.pollFailedError });
          }
        } finally {
          inFlight = false;
        }
      })();
    }, 1000);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    data?.switching,
    onVersionChanged,
    setVersionSwitchProgress,
    showToast,
    t.versions.pollFailedError,
    t.versions.switchSuccessNotice,
  ]);

  const handleChannelChange = async (channel: "stable" | "nightly") => {
    setChannelBusy(true);
    setError(null);
    try {
      await gatewayApi.updateGatewaySettings({ releaseChannel: channel, revokeAllSessions: false });
      await load(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setChannelBusy(false);
    }
  };

  const handleConflictError = async (err: ApiError) => {
    if (err.activeTaskId) {
      trackedTaskIdRef.current = err.activeTaskId;
      await attachToTaskById(err.activeTaskId, { autoExpand: true });
      showToast({ tone: "info", title: t.tasks.taskConflictHint });
    } else {
      const msg = err.message || t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    }
    void load(false);
  };

  const handleLinkedPolicyChange = async (mode: PreSwitchSnapshotMode) => {
    setLinkedPolicyBusy(true);
    setError(null);
    try {
      await gatewayApi.updateGatewaySettings({
        linkedUpdateSnapshotMode: mode,
        revokeAllSessions: false,
      });
      requestSeqRef.current += 1;
      setData((prev) => (prev ? { ...prev, linkedUpdateSnapshotMode: mode } : prev));
      showToast({ tone: "success", title: t.versions.linkedSnapshotPolicySaved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setLinkedPolicyBusy(false);
    }
  };

  const handleRetentionChange = async (nextLimit: number) => {
    if (!Number.isInteger(nextLimit) || nextLimit < 0) return;
    if (nextLimit > 0 && data && data.installedVersions.length > nextLimit) {
      const excessCount = data.installedVersions.length - nextLimit;
      const ok = await confirm({
        title: t.versions.confirmRetentionTrimTitle,
        description: t.versions.confirmRetentionTrimDesc
          .replace("{limit}", String(nextLimit))
          .replace("{count}", String(excessCount)),
        confirmLabel: t.common.confirm,
        tone: "danger",
      });
      if (!ok) return;
    }

    setRetentionBusy(true);
    setError(null);
    try {
      await gatewayApi.updateGatewaySettings({
        maxRetainedVersions: nextLimit,
        revokeAllSessions: false,
      });
      const seq = ++requestSeqRef.current;
      const refreshed = await gatewayApi.getVersions(false);
      if (seq === requestSeqRef.current) {
        applyOverview(refreshed);
      }
      showToast({ tone: "success", title: t.versions.retentionPolicySaved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setRetentionBusy(false);
    }
  };

  const openSwitchPrompt = (version: string, installed: boolean) => {
    setSnapshotMode("none");
    setPendingSwitchTarget({ version, installed });
  };

  const handleInstallSwitch = async (
    version: string,
    selectedSnapshotMode: PreSwitchSnapshotMode,
  ) => {
    setSwitchingVer(version);
    targetVerRef.current = version;
    setError(null);
    wasSwitchingRef.current = true;
    let trackedViaDrawer = false;
    try {
      const next = await gatewayApi.installVersion({
        version,
        snapshotMode: selectedSnapshotMode,
        createSnapshotBeforeSwitch: selectedSnapshotMode !== "none",
        async: true,
      });
      requestSeqRef.current += 1;
      setData(next);
      if (next.activeTask) {
        trackedTaskIdRef.current = next.activeTask.id;
        trackedViaDrawer = true;
        trackTask(next.activeTask, { autoExpand: true });
      } else if (next.lastTask && next.lastTask.target?.id === version) {
        trackedTaskIdRef.current = next.lastTask.id;
        trackedViaDrawer = true;
        trackTask(next.lastTask, { autoExpand: true });
      }
      if (next.switching && next.switchProgress) {
        setVersionSwitchProgress(next.switchProgress);
        requestAnimationFrame(() => {
          progressRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
        });
      } else {
        setSwitchingVer(null);
        setVersionSwitchProgress(null);
        if (next.lastOperationError) {
          setError(next.lastOperationError);
          if (!trackedViaDrawer) {
            showToast({ tone: "error", title: next.lastOperationError });
          }
        } else {
          if (!trackedViaDrawer) {
            showToast({
              tone: "success",
              title: t.versions.switchSuccessNotice.replace(
                "{version}",
                next.activeVersion ?? version,
              ),
            });
          }
          await onVersionChanged();
        }
      }
    } catch (err) {
      setSwitchingVer(null);
      setVersionSwitchProgress(null);
      wasSwitchingRef.current = false;
      if (err instanceof ApiError && err.status === 409) {
        await handleConflictError(err);
      } else {
        const msg = err instanceof Error ? err.message : t.common.error;
        setError(msg);
        showToast({ tone: "error", title: msg });
      }
    }
  };

  const handleRemove = async (version: string) => {
    const ok = await confirm({
      title: t.versions.confirmDeleteTitle,
      description: t.versions.confirmDeleteDesc.replace("{version}", version),
      confirmLabel: t.common.delete,
      tone: "danger",
    });
    if (!ok) return;

    setRemovingVer(version);
    setError(null);
    try {
      const next = await gatewayApi.deleteVersion(version);
      requestSeqRef.current += 1;
      setData(next);
      showToast({ tone: "success", title: `${t.common.delete} v${version}` });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await handleConflictError(err);
      } else {
        const msg = err instanceof Error ? err.message : t.common.error;
        setError(msg);
        showToast({ tone: "error", title: msg });
      }
    } finally {
      setRemovingVer(null);
    }
  };

  const inactiveVersions = (data?.installedVersions ?? []).filter((v) => !v.active);
  const inactiveTotalMb = inactiveVersions.reduce((sum, v) => sum + v.sizeMb, 0);
  const currentRetentionLimit = data?.maxRetainedVersions ?? 3;
  const hasCustomRetentionLimit = !RETENTION_PRESETS.some((preset) => preset === currentRetentionLimit);

  const formatRetentionOption = (limit: number) => {
    if (limit === 0) return t.versions.retentionOptionUnlimited;
    if (limit === 1) return t.versions.retentionOptionOnlyActive;
    if (limit === 3) return t.versions.retentionOptionDefaultN.replace("{count}", "3");
    return t.versions.retentionOptionKeepN.replace("{count}", String(limit));
  };

  const handlePruneInactive = async () => {
    if (inactiveVersions.length === 0) return;
    const ok = await confirm({
      title: t.versions.confirmPruneInactiveTitle,
      description: t.versions.confirmPruneInactiveDesc
        .replace("{count}", String(inactiveVersions.length))
        .replace("{sizeMb}", formatMb(inactiveTotalMb))
        .replace("{active}", data?.activeVersion ? `v${data.activeVersion}` : "—"),
      confirmLabel: t.versions.confirmPruneInactiveBtn,
      tone: "danger",
    });
    if (!ok) return;

    setPruningInactive(true);
    setError(null);
    try {
      const res = await gatewayApi.pruneInactiveVersions();
      requestSeqRef.current += 1;
      setData(res.overview);
      if (res.deletedVersions.length > 0) {
        showToast({
          tone: "success",
          title: t.versions.pruneInactiveSuccess
            .replace("{count}", String(res.deletedVersions.length))
            .replace("{sizeMb}", formatMb(res.freedMb)),
        });
      } else {
        showToast({
          tone: "info",
          title: t.versions.pruneInactiveEmpty,
        });
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        await handleConflictError(err);
      } else {
        const msg = err instanceof Error ? err.message : t.common.error;
        setError(msg);
        showToast({ tone: "error", title: msg });
      }
    } finally {
      setPruningInactive(false);
    }
  };

  const isBusy =
    loading ||
    Boolean(data?.switching) ||
    switchingVer !== null ||
    channelBusy ||
    linkedPolicyBusy ||
    retentionBusy ||
    pruningInactive ||
    removingVer !== null;
  const prog = data?.switchProgress ?? null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{t.versions.title}</h2>
          <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.versions.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <Select
            aria-label={t.versions.channelLabel}
            value={data?.channel ?? "stable"}
            disabled={!data || isBusy}
            onChange={(e) => void handleChannelChange(e.target.value as "stable" | "nightly")}
          >
            <option value="stable">{t.versions.stable}</option>
            <option value="nightly">{t.versions.nightly}</option>
          </Select>
          <Button size="sm" onClick={() => void load(true)} disabled={loading || isBusy}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            {t.versions.checkUpdates}
          </Button>
        </div>
      </div>

      {error && !data?.switching && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
          {error}
        </div>
      )}

      {(Boolean(data?.switching) || switchingVer !== null) && (
        <section
          ref={progressRef}
          className="t3-card p-4 space-y-2.5 border border-blue-500/30 bg-blue-500/5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400 shrink-0" />
              <span className="font-mono font-semibold">
                {prog?.targetVersion ?? switchingVer}
              </span>
              <span className="text-[var(--muted-foreground)]">
                {prog ? t.versions.progressPhases[prog.phase] : t.versions.switchingBtn}
              </span>
            </div>
            <div className="flex items-center gap-2 text-[11px] font-mono text-[var(--muted-foreground)]">
              {prog && prog.attempt > 1 && (
                <Badge tone="warning">
                  {t.versions.resumeBadge}
                  {prog.attempt}
                </Badge>
              )}
              {prog?.phase === "downloading" && prog.downloadedMb != null && (
                <span>
                  {prog.downloadedMb.toFixed(1)}
                  {prog.totalMb != null ? ` / ${prog.totalMb.toFixed(1)} MB` : " MB"}
                  {prog.percent != null ? ` (${prog.percent}%)` : ""}
                </span>
              )}
              <Button
                size="sm"
                variant="secondary"
                aria-pressed={drawerExpanded}
                onClick={() => {
                  const nextExpanded = !drawerExpanded;
                  if (
                    nextExpanded &&
                    data?.activeTask &&
                    activeTask?.id !== data.activeTask.id
                  ) {
                    trackTask(data.activeTask, { autoExpand: true });
                  } else {
                    setDrawerExpanded(nextExpanded);
                  }
                }}
              >
                <Terminal className="h-3.5 w-3.5" />
                <span className="font-sans">{t.versions.viewLiveLogsBtn}</span>
              </Button>
            </div>
          </div>

          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]">
            {prog?.percent != null ? (
              <div
                className="h-full rounded-full bg-blue-500 transition-all duration-300"
                style={{ width: `${Math.max(3, prog.percent)}%` }}
              />
            ) : (
              <div className="h-full w-1/3 rounded-full bg-blue-500 animate-pulse" />
            )}
          </div>
        </section>
      )}

      <section className="t3-card divide-y divide-[var(--border)]">
        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="text-xs font-medium">{t.versions.linkedSnapshotPolicyTitle}</div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {t.versions.linkedSnapshotPolicyDesc}
            </p>
          </div>
          <Select
            aria-label={t.versions.linkedSnapshotPolicyTitle}
            value={data?.linkedUpdateSnapshotMode ?? "none"}
            disabled={!data || isBusy}
            onChange={(e) =>
              void handleLinkedPolicyChange(e.target.value as PreSwitchSnapshotMode)
            }
          >
            <option value="none">{t.versions.confirmSwitchOptionNoneTitle}</option>
            <option value="config">{t.versions.confirmSwitchOptionConfigTitle}</option>
            <option value="full">{t.versions.confirmSwitchOptionFullTitle}</option>
          </Select>
        </div>

        <div className="p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="text-xs font-medium">{t.versions.retentionPolicyTitle}</div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {t.versions.retentionPolicyDesc}
            </p>
          </div>
          <Select
            aria-label={t.versions.retentionPolicyTitle}
            value={String(currentRetentionLimit)}
            disabled={!data || isBusy}
            onChange={(e) => void handleRetentionChange(Number(e.target.value))}
          >
            {RETENTION_PRESETS.map((limit) => (
              <option key={limit} value={String(limit)}>
                {formatRetentionOption(limit)}
              </option>
            ))}
            {hasCustomRetentionLimit && (
              <option value={String(currentRetentionLimit)}>
                {formatRetentionOption(currentRetentionLimit)}
              </option>
            )}
          </Select>
        </div>
      </section>

      <section className="t3-card p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
              {t.versions.installedSection}
            </h3>
            {data && data.installedVersions.length > 0 && (
              <Badge tone="neutral">
                <span className="font-mono">
                  {currentRetentionLimit > 0
                    ? `${data.installedVersions.length}/${currentRetentionLimit}`
                    : String(data.installedVersions.length)}
                </span>
              </Badge>
            )}
          </div>
          <Button
            size="sm"
            variant="danger"
            disabled={!data || inactiveVersions.length === 0 || isBusy}
            onClick={() => void handlePruneInactive()}
          >
            {pruningInactive ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>
              {pruningInactive
                ? t.versions.pruningInactiveBtn
                : inactiveVersions.length > 0
                  ? t.versions.pruneInactiveBtnWithStats
                      .replace("{count}", String(inactiveVersions.length))
                      .replace("{sizeMb}", formatMb(inactiveTotalMb))
                  : t.versions.pruneInactiveBtn}
            </span>
          </Button>
        </div>
        {loading && !data ? (
          <div className="py-4 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t.common.loading}</span>
          </div>
        ) : !data || data.installedVersions.length === 0 ? (
          <div className="text-xs text-[var(--muted-foreground)] py-2">{t.versions.noInstalled}</div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {data.installedVersions.map((item) => {
              const isSwitchingThis =
                (prog?.targetVersion ?? switchingVer) === item.version &&
                (Boolean(data?.switching) || switchingVer !== null);
              const isRemovingThis = removingVer === item.version;

              return (
                <div key={item.version} className="py-2.5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <span className="text-xs font-mono font-semibold">{item.version}</span>
                    <span className="text-[11px] text-[var(--muted-foreground)] font-mono">
                      {item.sizeMb} MB
                    </span>
                    {item.active && <Badge tone="success">{t.common.active}</Badge>}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!item.active && (
                      <>
                        <Button
                          size="sm"
                          disabled={isBusy}
                          onClick={() => openSwitchPrompt(item.version, true)}
                        >
                          {isSwitchingThis ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <RotateCcw className="h-3 w-3" />
                          )}
                          <span>
                            {isSwitchingThis ? t.versions.switchingBtn : t.versions.switchBtn}
                          </span>
                        </Button>
                        <Button
                          size="sm"
                          variant="danger"
                          aria-label={`${t.versions.deleteVersionAria} ${item.version}`}
                          title={t.versions.deleteVersionAria}
                          disabled={isBusy}
                          onClick={() => void handleRemove(item.version)}
                        >
                          {isRemovingThis ? (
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

      <section className="t3-card p-5 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
          {t.versions.remoteSection}
        </h3>

        {data?.remoteFetchError && (
          <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-300 break-words">
            {t.versions.remoteFetchFailedPrefix}
            {data.remoteFetchError}
          </div>
        )}

        {loading && !data ? (
          <div className="py-4 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t.common.loading}</span>
          </div>
        ) : (data?.remoteReleases ?? []).length === 0 ? (
          <div className="text-xs text-[var(--muted-foreground)] py-2">{t.versions.remoteEmpty}</div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {(data?.remoteReleases ?? []).map((rel) => {
              const isSwitchingThis =
                (prog?.targetVersion ?? switchingVer) === rel.version &&
                (Boolean(data?.switching) || switchingVer !== null);

              return (
                <div key={rel.tagName} className="py-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-semibold">{rel.version}</span>
                      <Badge tone={rel.channel === "stable" ? "info" : "warning"}>
                        {rel.channel}
                      </Badge>
                      {rel.assetSizeMb != null && (
                        <span className="text-[11px] font-mono text-[var(--muted-foreground)]">
                          {rel.assetSizeMb} MB
                        </span>
                      )}
                      {rel.active && <Badge tone="success">{t.common.active}</Badge>}
                    </div>

                    {!rel.active && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isBusy}
                        onClick={() => openSwitchPrompt(rel.version, rel.installed)}
                      >
                        {isSwitchingThis ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        <span>
                          {isSwitchingThis
                            ? t.versions.switchingBtn
                            : rel.installed
                              ? t.versions.switchBtn
                              : t.versions.installSwitchBtn}
                        </span>
                      </Button>
                    )}
                  </div>
                  {rel.notesSummary && (
                    <p className="text-[11px] text-[var(--muted-foreground)] line-clamp-3 whitespace-pre-line">
                      {rel.notesSummary}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {pendingSwitchTarget && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="t3gw-switch-version-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-[2px]"
          onClick={() => setPendingSwitchTarget(null)}
        >
          <div
            className="t3-card w-full max-w-md p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3 id="t3gw-switch-version-title" className="text-sm font-semibold tracking-tight">
                {t.versions.confirmSwitchTitle.replace("{version}", pendingSwitchTarget.version)}
              </h3>
              <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">
                {(pendingSwitchTarget.installed
                  ? t.versions.confirmSwitchDescLocal
                  : t.versions.confirmSwitchDescRemote
                )
                  .replace("{current}", data?.activeVersion ? `v${data.activeVersion}` : "—")
                  .replace("{version}", pendingSwitchTarget.version)}
              </p>
            </div>

            <div className="space-y-2" role="radiogroup" aria-label={t.versions.confirmSwitchBackupSectionLabel}>
              <div className="text-[11px] font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                {t.versions.confirmSwitchBackupSectionLabel}
              </div>
              {(
                [
                  {
                    mode: "none" as const,
                    title: t.versions.confirmSwitchOptionNoneTitle,
                    desc: t.versions.confirmSwitchOptionNoneDesc,
                  },
                  {
                    mode: "config" as const,
                    title: t.versions.confirmSwitchOptionConfigTitle,
                    desc: t.versions.confirmSwitchOptionConfigDesc,
                  },
                  {
                    mode: "full" as const,
                    title: t.versions.confirmSwitchOptionFullTitle,
                    desc: t.versions.confirmSwitchOptionFullDesc,
                  },
                ] as const
              ).map((opt) => {
                const selected = snapshotMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setSnapshotMode(opt.mode)}
                    className={`w-full text-left rounded-lg border p-3 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/60 ${
                      selected
                        ? "border-[var(--accent)] bg-[var(--accent)]/10"
                        : "border-[var(--border)] bg-[var(--muted)]/35 hover:bg-[var(--sidebar-row-hover)]"
                    }`}
                  >
                    <div className="flex items-start gap-2.5">
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                          selected
                            ? "border-[var(--accent)] bg-[var(--accent)]"
                            : "border-[var(--muted-foreground)]/60"
                        }`}
                      >
                        {selected && <span className="h-1.5 w-1.5 rounded-full bg-white" />}
                      </span>
                      <div className="space-y-0.5 min-w-0">
                        <div className="text-xs font-medium">{opt.title}</div>
                        <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                          {opt.desc}
                        </p>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button size="sm" onClick={() => setPendingSwitchTarget(null)}>
                {t.common.cancel}
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={isBusy}
                autoFocus
                onClick={() => {
                  const chosen = pendingSwitchTarget;
                  const chosenMode = snapshotMode;
                  setPendingSwitchTarget(null);
                  void handleInstallSwitch(chosen.version, chosenMode);
                }}
              >
                {snapshotMode === "full"
                  ? t.versions.confirmSwitchFullBackupBtn
                  : snapshotMode === "config"
                    ? t.versions.confirmSwitchConfigBackupBtn
                    : t.versions.confirmSwitchNowBtn}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
