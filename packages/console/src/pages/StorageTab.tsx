import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  HardDrive,
  Info,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
} from "lucide-react";
import type {
  DiskAutoCleanupConfig,
  DiskCleanupCategoryId,
  DiskCleanupCategoryReport,
  DiskCleanupGroup,
  DiskCleanupReportResponse,
  DiskCleanupScanOptions,
  DiskVolumeUsage,
} from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import type { TranslationDict } from "../i18n/zh-CN";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button, Select, Switch } from "../components/ui";

const SNAPSHOT_KEEP_PRESETS = [0, 1, 2, 3, 5, 10] as const;
const AUTO_SNAPSHOT_KEEP_PRESETS = [1, 2, 3, 5, 10] as const;
const AGE_DAY_PRESETS = [1, 3, 7, 14, 30] as const;
const AUTO_INTERVAL_PRESETS = [6, 12, 24, 72, 168] as const;

const GROUP_ORDER: readonly DiskCleanupGroup[] = ["caches", "snapshots", "logs_and_temp"];

const CATEGORY_ORDER_BY_GROUP: Readonly<Record<DiskCleanupGroup, readonly DiskCleanupCategoryId[]>> =
  {
    caches: [
      "pkg_caches",
      "updater_and_temp",
      "codex_tmp_backups",
      "old_managed_tools",
      "v8_browser_caches",
    ],
    snapshots: ["old_snapshots"],
    logs_and_temp: ["antigravity_scratch", "rotated_logs"],
  };

const DEFAULT_SCAN_OPTIONS: DiskCleanupScanOptions = {
  snapshotKeepCount: 2,
  scratchMinAgeDays: 1,
  logMinAgeDays: 7,
};

const DEFAULT_AUTO_CLEANUP: DiskAutoCleanupConfig = {
  enabled: false,
  intervalHours: 24,
  snapshotKeepCount: 2,
  scratchMinAgeDays: 1,
  logMinAgeDays: 7,
  includeOldSnapshots: false,
};

function formatBytes(rawBytes: number): string {
  const bytes = Number.isFinite(rawBytes) && rawBytes > 0 ? rawBytes : 0;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    const mb = bytes / (1024 * 1024);
    return `${mb.toFixed(mb >= 100 ? 1 : 2)} MB`;
  }
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb < 1024) {
    return `${gb.toFixed(gb >= 100 ? 1 : 2)} GB`;
  }
  return `${(gb / 1024).toFixed(2)} TB`;
}

function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function formatShortTimestamp(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTaskPhaseLabel(
  phase: string | null | undefined,
  t: TranslationDict,
): string {
  if (!phase) return "";
  if (phase.startsWith("cleaning:")) {
    const catId = phase.slice("cleaning:".length);
    const categories = t.storage.categories as Partial<
      Record<DiskCleanupCategoryId, { readonly title: string }>
    >;
    const catTitle =
      catId && Object.prototype.hasOwnProperty.call(categories, catId)
        ? categories[catId as DiskCleanupCategoryId]?.title
        : undefined;
    return `${t.tasks.phases.cleaning} · ${catTitle ?? catId}`;
  }
  const phases = t.tasks.phases as Record<string, string>;
  return Object.prototype.hasOwnProperty.call(phases, phase) ? phases[phase]! : phase;
}

function scanOptionsEqual(
  a: DiskCleanupScanOptions,
  b: DiskCleanupScanOptions,
): boolean {
  return (
    a.snapshotKeepCount === b.snapshotKeepCount &&
    a.scratchMinAgeDays === b.scratchMinAgeDays &&
    a.logMinAgeDays === b.logMinAgeDays
  );
}

function selectRecommendedIds(
  categories: readonly DiskCleanupCategoryReport[],
): Set<DiskCleanupCategoryId> {
  return new Set(
    categories
      .filter(
        (cat) =>
          cat.defaultSelected &&
          cat.blockedReason === null &&
          cat.itemCount > 0,
      )
      .map((cat) => cat.id),
  );
}

function getOrderedGroupCategories(
  categories: readonly DiskCleanupCategoryReport[],
  group: DiskCleanupGroup,
): DiskCleanupCategoryReport[] {
  const order = CATEGORY_ORDER_BY_GROUP[group];
  const inGroup = categories.filter((c) => c.group === group);
  return [...inGroup].sort((a, b) => {
    const idxA = order.indexOf(a.id);
    const idxB = order.indexOf(b.id);
    const normA = idxA === -1 ? Number.MAX_SAFE_INTEGER : idxA;
    const normB = idxB === -1 ? Number.MAX_SAFE_INTEGER : idxB;
    return normA - normB;
  });
}

function getVolumeBarClass(usedPercent: number): string {
  if (usedPercent >= 90) return "bg-red-500";
  if (usedPercent >= 75) return "bg-amber-500";
  return "bg-blue-500";
}

function getVolumeBadgeTone(usedPercent: number): "error" | "warning" | "info" {
  if (usedPercent >= 90) return "error";
  if (usedPercent >= 75) return "warning";
  return "info";
}

export function StorageTab(props: { readonly onRefreshStatus?: () => Promise<void> }) {
  const { onRefreshStatus } = props;
  const { t, locale } = useUiPreferences();
  const {
    activeTask,
    trackTask,
    attachToTaskById,
    getRunningTaskForDomain,
    drawerExpanded,
    setDrawerExpanded,
    completedRevision,
    showToast,
    confirm,
  } = useGlobalTasks();

  const [report, setReport] = useState<DiskCleanupReportResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [submittingCleanup, setSubmittingCleanup] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [scanOptions, setScanOptions] = useState<DiskCleanupScanOptions>(DEFAULT_SCAN_OPTIONS);
  const [selectedIds, setSelectedIds] = useState<Set<DiskCleanupCategoryId>>(() => new Set());
  const [expandedSamples, setExpandedSamples] = useState<
    Partial<Record<DiskCleanupCategoryId, boolean>>
  >({});

  // Scheduled auto-cleanup policy form state
  const [policy, setPolicy] = useState<DiskAutoCleanupConfig>(DEFAULT_AUTO_CLEANUP);
  const [policyLoaded, setPolicyLoaded] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policySaved, setPolicySaved] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);

  const scanEpochRef = useRef(0);
  const mountedRef = useRef(true);
  const hasReportRef = useRef(false);
  const reportRef = useRef<DiskCleanupReportResponse | null>(null);
  const scanOptionsRef = useRef<DiskCleanupScanOptions>(DEFAULT_SCAN_OPTIONS);
  const policyDirtyRef = useRef(false);
  const policySavedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCompletedStorageRevRef = useRef(completedRevision.storage);

  reportRef.current = report;
  scanOptionsRef.current = scanOptions;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (policySavedTimerRef.current) clearTimeout(policySavedTimerRef.current);
    };
  }, []);

  const runScan = useCallback(
    async (
      opts: Partial<DiskCleanupScanOptions> | undefined,
      mode: "initial" | "rescan" | "after-cleanup",
      extra?: { readonly notifyOnError?: boolean },
    ) => {
      const epoch = ++scanEpochRef.current;
      setScanning(true);
      if (!hasReportRef.current) {
        setLoading(true);
      }
      setError(null);

      try {
        const next = await gatewayApi.scanStorage(opts);
        if (!mountedRef.current || epoch !== scanEpochRef.current) return;

        hasReportRef.current = true;
        reportRef.current = next;
        setReport(next);
        setScanOptions(next.options);
        if (!policyDirtyRef.current) {
          setPolicy(next.autoCleanup);
        }
        setPolicyLoaded(true);

        if (mode === "initial" || mode === "after-cleanup") {
          setSelectedIds(selectRecommendedIds(next.categories));
        } else {
          const selectableSet = new Set(
            next.categories
              .filter((cat) => cat.blockedReason === null && cat.itemCount > 0)
              .map((cat) => cat.id),
          );
          setSelectedIds((prev) => {
            const pruned = new Set<DiskCleanupCategoryId>();
            for (const id of prev) {
              if (selectableSet.has(id)) pruned.add(id);
            }
            return pruned;
          });
        }
      } catch (err) {
        if (!mountedRef.current || epoch !== scanEpochRef.current) return;
        const msg = err instanceof Error ? err.message : t.common.error;
        setError(msg);
        if (reportRef.current) {
          setScanOptions(reportRef.current.options);
        }
        if (extra?.notifyOnError) {
          showToast({ tone: "error", title: msg });
        }
      } finally {
        if (mountedRef.current && epoch === scanEpochRef.current) {
          setScanning(false);
          setLoading(false);
        }
      }
    },
    [showToast, t.common.error],
  );

  useEffect(() => {
    void runScan(undefined, "initial");
  }, [runScan]);

  useEffect(() => {
    if (completedRevision.storage > lastCompletedStorageRevRef.current) {
      lastCompletedStorageRevRef.current = completedRevision.storage;
      void runScan(reportRef.current?.options ?? scanOptionsRef.current, "after-cleanup");
      void onRefreshStatus?.();
    }
  }, [completedRevision.storage, onRefreshStatus, runScan]);

  const runningStorageTask = getRunningTaskForDomain("storage");
  const isCleaning = submittingCleanup || Boolean(runningStorageTask);
  const isViewingStorageLogs = Boolean(
    runningStorageTask && drawerExpanded && activeTask?.id === runningStorageTask.id,
  );

  const groupedVolumes = useMemo(() => {
    const all = report?.volumes ?? [];
    if (all.length === 0) {
      return {
        primary: [] as Array<{
          readonly volume: DiskVolumeUsage;
          readonly sharedAliases: readonly {
            readonly mountPath: string;
            readonly targetMountPath: string;
          }[];
        }>,
        orphanAliases: [] as Array<{
          readonly mountPath: string;
          readonly targetMountPath: string;
        }>,
      };
    }

    const primaryRaw = all.filter((v) => !v.sameDeviceAs);
    if (primaryRaw.length === 0) {
      return {
        primary: all.map((volume) => ({ volume, sharedAliases: [] })),
        orphanAliases: [],
      };
    }

    const aliasMap = new Map<
      string,
      Array<{ readonly mountPath: string; readonly targetMountPath: string }>
    >();
    const orphanAliases: Array<{
      readonly mountPath: string;
      readonly targetMountPath: string;
    }> = [];

    for (const vol of all) {
      if (!vol.sameDeviceAs) continue;
      const target = primaryRaw.find(
        (p) => p.id === vol.sameDeviceAs || p.mountPath === vol.sameDeviceAs,
      );
      if (target) {
        const list = aliasMap.get(target.id) ?? [];
        list.push({ mountPath: vol.mountPath, targetMountPath: target.mountPath });
        aliasMap.set(target.id, list);
      } else {
        orphanAliases.push({ mountPath: vol.mountPath, targetMountPath: vol.sameDeviceAs });
      }
    }

    return {
      primary: primaryRaw.map((volume) => ({
        volume,
        sharedAliases: aliasMap.get(volume.id) ?? [],
      })),
      orphanAliases,
    };
  }, [report?.volumes]);

  const maxBreakdownBytes = useMemo(() => {
    const items = report?.breakdown ?? [];
    return items.reduce((max, item) => (item.sizeBytes > max ? item.sizeBytes : max), 0);
  }, [report?.breakdown]);

  const scanOptionsMismatch = useMemo(
    () => Boolean(report && !scanOptionsEqual(scanOptions, report.options)),
    [report, scanOptions],
  );

  const selectedCategories = useMemo(() => {
    const cats = report?.categories ?? [];
    return cats.filter(
      (cat) => selectedIds.has(cat.id) && cat.blockedReason === null && cat.itemCount > 0,
    );
  }, [report?.categories, selectedIds]);

  const selectedReclaimableBytes = useMemo(
    () => selectedCategories.reduce((sum, cat) => sum + cat.reclaimableBytes, 0),
    [selectedCategories],
  );

  const selectedItemCount = useMemo(
    () => selectedCategories.reduce((sum, cat) => sum + cat.itemCount, 0),
    [selectedCategories],
  );

  const toggleCategory = (id: DiskCleanupCategoryId) => {
    const cat = report?.categories.find((c) => c.id === id);
    if (!cat || cat.blockedReason !== null || cat.itemCount <= 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleSelectRecommended = () => {
    if (!report) return;
    setSelectedIds(selectRecommendedIds(report.categories));
  };

  const handleSelectAll = () => {
    if (!report) return;
    setSelectedIds(
      new Set(
        report.categories
          .filter((cat) => cat.blockedReason === null && cat.itemCount > 0)
          .map((cat) => cat.id),
      ),
    );
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleScanOptionChange = (patch: Partial<DiskCleanupScanOptions>) => {
    const nextOpts: DiskCleanupScanOptions = {
      ...scanOptions,
      ...patch,
    };
    setScanOptions(nextOpts);
    void runScan(nextOpts, "rescan", { notifyOnError: true });
  };

  const toggleSamples = (id: DiskCleanupCategoryId) => {
    setExpandedSamples((prev) => ({
      ...prev,
      [id]: !prev[id],
    }));
  };

  const handleRunCleanup = async () => {
    if (
      !report ||
      isCleaning ||
      scanning ||
      scanOptionsMismatch ||
      selectedItemCount === 0 ||
      selectedCategories.length === 0
    ) {
      return;
    }

    const effectiveOptions = report.options;
    const hasV8Selected = selectedCategories.some((c) => c.id === "v8_browser_caches");
    const hasDeleteAllSnapshots =
      selectedCategories.some((c) => c.id === "old_snapshots") &&
      effectiveOptions.snapshotKeepCount === 0;

    const lines: string[] = [
      t.storage.confirmSummaryHeader.replace("{size}", formatBytes(selectedReclaimableBytes)),
      ...selectedCategories.map(
        (cat) => `• ${t.storage.categories[cat.id].title} (${formatBytes(cat.reclaimableBytes)})`,
      ),
    ];

    if (hasV8Selected) {
      lines.push("", t.storage.confirmV8Warning);
    }
    if (hasDeleteAllSnapshots) {
      lines.push("", t.storage.confirmDeleteAllSnapshotsWarning);
    }

    const ok = await confirm({
      title: t.storage.confirmTitle.replace("{count}", String(selectedCategories.length)),
      description: lines.join("\n"),
      confirmLabel: t.storage.confirmActionBtn,
      tone: hasV8Selected || hasDeleteAllSnapshots ? "danger" : "primary",
    });
    if (!ok) return;

    setSubmittingCleanup(true);
    setError(null);
    try {
      const res = await gatewayApi.runDiskCleanupAsync({
        categories: selectedCategories.map((c) => c.id),
        snapshotKeepCount: effectiveOptions.snapshotKeepCount,
        scratchMinAgeDays: effectiveOptions.scratchMinAgeDays,
        logMinAgeDays: effectiveOptions.logMinAgeDays,
      });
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
      if (mountedRef.current) {
        setSubmittingCleanup(false);
      }
    }
  };

  const updatePolicyDraft = (patch: Partial<DiskAutoCleanupConfig>) => {
    policyDirtyRef.current = true;
    setPolicySaved(false);
    setPolicyError(null);
    setPolicy((prev) => ({ ...prev, ...patch }));
  };

  const handleSavePolicy = async (e: FormEvent) => {
    e.preventDefault();
    if (!policyLoaded || savingPolicy) return;
    setSavingPolicy(true);
    setPolicyError(null);
    setPolicySaved(false);

    const payload: DiskAutoCleanupConfig = {
      enabled: policy.enabled,
      intervalHours: Math.min(720, Math.max(6, Math.round(policy.intervalHours))),
      snapshotKeepCount: Math.min(50, Math.max(1, Math.round(policy.snapshotKeepCount))),
      scratchMinAgeDays: Math.min(365, Math.max(1, Math.round(policy.scratchMinAgeDays))),
      logMinAgeDays: Math.min(365, Math.max(1, Math.round(policy.logMinAgeDays))),
      includeOldSnapshots: policy.includeOldSnapshots,
    };

    try {
      const res = await gatewayApi.updateGatewaySettings({
        diskCleanup: payload,
        revokeAllSessions: false,
      });
      if (!mountedRef.current) return;
      const persisted = res.config.diskCleanup ?? payload;
      policyDirtyRef.current = false;
      setPolicy(persisted);
      setReport((prev) => (prev ? { ...prev, autoCleanup: persisted } : prev));
      setPolicySaved(true);
      if (policySavedTimerRef.current) clearTimeout(policySavedTimerRef.current);
      policySavedTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setPolicySaved(false);
      }, 2800);
      showToast({ tone: "success", title: t.storage.policySavedNotice });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : t.common.error;
      setPolicyError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      if (mountedRef.current) {
        setSavingPolicy(false);
      }
    }
  };

  const formatIntervalOption = (hours: number): string => {
    if (hours === 24) return t.storage.policyIntervalDaily;
    if (hours === 72) return t.storage.policyInterval3Days;
    if (hours === 168) return t.storage.policyIntervalWeekly;
    return t.storage.policyIntervalHours.replace("{hours}", String(hours));
  };

  const resolveBreakdownLabel = (id: string, path: string): string => {
    const map = t.storage.breakdownLabels as Record<string, string>;
    if (Object.prototype.hasOwnProperty.call(map, id) && map[id]) {
      return map[id]!;
    }
    if (path === "/data/t3") return map.t3_home ?? map.t3 ?? id;
    if (path === "/data/providers") return map.providers ?? id;
    if (path === "/data/snapshots") return map.snapshots ?? id;
    if (path === "/home/coder") return map.coder_home ?? id;
    if (path === "/data/gateway") return map.gateway ?? id;
    if (path === "/workspace") return map.workspace ?? id;
    return id;
  };

  const resolveBlockedReason = (reason: string | null): string => {
    if (!reason) return t.storage.blockedLabel;
    const map = t.storage.blockedReasons as Record<string, string>;
    if (Object.prototype.hasOwnProperty.call(map, reason) && map[reason]) {
      return map[reason]!;
    }
    return t.storage.blockedLabel;
  };

  const scannedTimeFormatted = useMemo(() => {
    if (!report?.scannedAt) return null;
    const ms = Date.parse(report.scannedAt);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toLocaleTimeString(locale);
  }, [locale, report?.scannedAt]);

  const runningPhaseLabel = formatTaskPhaseLabel(runningStorageTask?.phase, t);

  const hasCustomScanSnapshotKeep = !SNAPSHOT_KEEP_PRESETS.some(
    (v) => v === scanOptions.snapshotKeepCount,
  );
  const hasCustomScanScratchDays = !AGE_DAY_PRESETS.some(
    (v) => v === scanOptions.scratchMinAgeDays,
  );
  const hasCustomScanLogDays = !AGE_DAY_PRESETS.some((v) => v === scanOptions.logMinAgeDays);

  const hasCustomPolicyInterval = !AUTO_INTERVAL_PRESETS.some((v) => v === policy.intervalHours);
  const hasCustomPolicyScratchDays = !AGE_DAY_PRESETS.some(
    (v) => v === policy.scratchMinAgeDays,
  );
  const hasCustomPolicyLogDays = !AGE_DAY_PRESETS.some((v) => v === policy.logMinAgeDays);
  const hasCustomPolicySnapshotKeep = !AUTO_SNAPSHOT_KEEP_PRESETS.some(
    (v) => v === policy.snapshotKeepCount,
  );

  return (
    <div className="space-y-5">
      {/* Header & Rescan */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{t.storage.title}</h2>
          <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.storage.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          {report && scannedTimeFormatted && (
            <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--muted-foreground)]">
              <Clock className="h-3 w-3 shrink-0" />
              {t.storage.scannedMeta
                .replace("{time}", scannedTimeFormatted)
                .replace("{duration}", formatDurationMs(report.durationMs))}
            </span>
          )}
          <Button
            size="sm"
            disabled={scanning || isCleaning}
            onClick={() =>
              void runScan(
                hasReportRef.current ? scanOptions : undefined,
                hasReportRef.current ? "rescan" : "initial",
              )
            }
          >
            <RefreshCw className={`h-3.5 w-3.5 ${scanning ? "animate-spin" : ""}`} />
            <span>{scanning ? t.storage.scanningBtn : t.storage.rescanBtn}</span>
          </Button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 flex flex-wrap items-center justify-between gap-2 text-xs text-red-400">
          <span className="break-words">{error}</span>
          <Button
            size="sm"
            variant="danger"
            disabled={scanning}
            onClick={() => void runScan(hasReportRef.current ? scanOptions : undefined, hasReportRef.current ? "rescan" : "initial")}
          >
            <RefreshCw className={`h-3 w-3 ${scanning ? "animate-spin" : ""}`} />
            <span>{t.common.retry}</span>
          </Button>
        </div>
      )}

      {/* Active Storage Cleanup Progress Banner */}
      {runningStorageTask && (
        <section className="t3-card p-4 space-y-2.5 border border-blue-500/30 bg-blue-500/5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium min-w-0">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400 shrink-0" />
              <span className="truncate">{runningStorageTask.title || t.storage.runningTaskTitle}</span>
              {runningPhaseLabel && (
                <span className="text-[var(--muted-foreground)] truncate">{runningPhaseLabel}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {runningStorageTask.percent != null && (
                <Badge tone="info">
                  <span className="font-mono">{Math.round(runningStorageTask.percent)}%</span>
                </Badge>
              )}
              <Button
                size="sm"
                variant="secondary"
                aria-pressed={isViewingStorageLogs}
                onClick={() => {
                  if (activeTask?.id !== runningStorageTask.id) {
                    trackTask(runningStorageTask, { autoExpand: true });
                  } else {
                    setDrawerExpanded(!drawerExpanded);
                  }
                }}
              >
                <Terminal className="h-3.5 w-3.5" />
                <span>{t.storage.viewLiveLogsBtn}</span>
              </Button>
            </div>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]">
            {runningStorageTask.percent != null ? (
              <div
                className="h-full rounded-full bg-blue-500 transition-all duration-300"
                style={{ width: `${Math.max(3, runningStorageTask.percent)}%` }}
              />
            ) : (
              <div className="h-full w-1/3 rounded-full bg-blue-500 animate-pulse" />
            )}
          </div>
        </section>
      )}

      {/* Initial Loading State */}
      {loading && !report ? (
        <section className="t3-card p-8 flex items-center justify-center gap-2.5 text-xs text-[var(--muted-foreground)]">
          <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
          <span>{t.storage.scanningHint}</span>
        </section>
      ) : (
        <>
          {/* Card 1: Disk Usage & Directory Breakdown */}
          <section className="t3-card p-5 space-y-4">
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4 text-[var(--muted-foreground)]" />
              <h3 className="text-sm font-semibold">{t.storage.diskSectionTitle}</h3>
            </div>

            {/* Deduplicated Volume Cards */}
            {groupedVolumes.primary.length === 0 ? (
              <div className="text-xs text-[var(--muted-foreground)]">{t.storage.noVolumesHint}</div>
            ) : (
              <div
                className={`grid grid-cols-1 ${
                  groupedVolumes.primary.length > 1 ? "md:grid-cols-2" : ""
                } gap-3`}
              >
                {groupedVolumes.primary.map(({ volume, sharedAliases }) => {
                  const pct = Math.min(100, Math.max(0, Math.round(volume.usedPercent)));
                  const barCls = getVolumeBarClass(pct);
                  const badgeTone = getVolumeBadgeTone(pct);

                  return (
                    <div
                      key={`${volume.id}-${volume.mountPath}`}
                      className="rounded-lg bg-[var(--muted)]/45 border border-[var(--border)] p-3.5 space-y-2.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-xs font-semibold truncate">
                            {t.storage.volumes[volume.id]}
                          </span>
                          <span className="text-[11px] font-mono text-[var(--muted-foreground)] truncate">
                            {volume.mountPath}
                          </span>
                        </div>
                        <Badge tone={badgeTone}>
                          <span className="font-mono">{pct}%</span>
                        </Badge>
                      </div>

                      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--border)]">
                        <div
                          className={`h-full rounded-full transition-all duration-300 ${barCls}`}
                          style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] font-mono">
                        <span className="font-medium text-[var(--foreground)]">
                          {t.storage.usedOfTotal
                            .replace("{used}", formatBytes(volume.usedBytes))
                            .replace("{total}", formatBytes(volume.totalBytes))}
                        </span>
                        <span className="text-[var(--muted-foreground)]">
                          {t.storage.availableSummary
                            .replace("{free}", formatBytes(volume.freeBytes))
                            .replace("{percent}", String(pct))}
                        </span>
                      </div>

                      {sharedAliases.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--border)]/60">
                          {sharedAliases.map((alias) => (
                            <Badge key={alias.mountPath} tone="neutral">
                              <span className="font-mono">{alias.mountPath}</span>
                              <span className="opacity-60">·</span>
                              <span>
                                {t.storage.sameDeviceBadge.replace(
                                  "{target}",
                                  alias.targetMountPath,
                                )}
                              </span>
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {groupedVolumes.orphanAliases.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5">
                {groupedVolumes.orphanAliases.map((alias) => (
                  <Badge key={alias.mountPath} tone="neutral">
                    <span className="font-mono">{alias.mountPath}</span>
                    <span className="opacity-60">·</span>
                    <span>
                      {t.storage.sameDeviceBadge.replace("{target}", alias.targetMountPath)}
                    </span>
                  </Badge>
                ))}
              </div>
            )}

            {/* Directory Breakdown Grid */}
            <div className="space-y-2.5 pt-1 border-t border-[var(--border)]">
              <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                <FolderOpen className="h-3.5 w-3.5" />
                <span>{t.storage.breakdownSectionTitle}</span>
              </div>

              {!report || report.breakdown.length === 0 ? (
                <div className="text-xs text-[var(--muted-foreground)]">
                  {t.storage.noBreakdownHint}
                </div>
              ) : (
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {report.breakdown.map((dir) => {
                    const sharePct =
                      dir.sizeBytes > 0 && maxBreakdownBytes > 0
                        ? Math.max(3, Math.round((dir.sizeBytes / maxBreakdownBytes) * 100))
                        : 0;
                    return (
                      <div
                        key={`${dir.id}-${dir.path}`}
                        className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3 space-y-1.5"
                      >
                        <div className="text-[11px] font-medium truncate">
                          {resolveBreakdownLabel(dir.id, dir.path)}
                        </div>
                        <div className="text-xs font-mono font-semibold">
                          {formatBytes(dir.sizeBytes)}
                        </div>
                        <div className="text-[10px] font-mono text-[var(--muted-foreground)] truncate">
                          {dir.path}
                        </div>
                        <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--border)]">
                          <div
                            className="h-full rounded-full bg-[var(--accent)]/75"
                            style={{ width: `${sharePct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Card 2: Interactive Cleanup Workbench */}
          <section className="t3-card">
            {/* Sticky Top Action Bar */}
            <div className="sticky top-[52px] z-10 rounded-t-[var(--radius)] bg-[var(--card)]/95 backdrop-blur-md border-b border-[var(--border)] px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  <h3 className="text-sm font-semibold">{t.storage.workbenchTitle}</h3>
                  {report && (
                    <Badge tone={report.totalReclaimableBytes > 0 ? "info" : "neutral"}>
                      <span>{t.storage.totalReclaimableLabel}:</span>
                      <span className="font-mono font-semibold">
                        {formatBytes(report.totalReclaimableBytes)}
                      </span>
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    disabled={!report || isCleaning}
                    onClick={handleSelectRecommended}
                  >
                    {t.storage.selectRecommendedBtn}
                  </Button>
                  <Button size="sm" disabled={!report || isCleaning} onClick={handleSelectAll}>
                    {t.storage.selectAllBtn}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!report || isCleaning || selectedCategories.length === 0}
                    onClick={handleClearSelection}
                  >
                    {t.storage.clearSelectionBtn}
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <div className="text-right">
                  <div className="text-[11px] text-[var(--muted-foreground)]">
                    {t.storage.selectedCountLabel.replace(
                      "{count}",
                      String(selectedCategories.length),
                    )}
                    {selectedItemCount > 0 && (
                      <>
                        {" · "}
                        {t.storage.itemsCount.replace("{count}", String(selectedItemCount))}
                      </>
                    )}
                    {" · "}
                    {t.storage.estimatedReclaimLabel}
                  </div>
                  <div className="text-sm font-mono font-semibold text-[var(--foreground)]">
                    {formatBytes(selectedReclaimableBytes)}
                  </div>
                </div>

                <Button
                  variant="primary"
                  size="md"
                  disabled={
                    !report ||
                    isCleaning ||
                    scanning ||
                    scanOptionsMismatch ||
                    selectedItemCount === 0 ||
                    selectedCategories.length === 0
                  }
                  onClick={() => void handleRunCleanup()}
                >
                  {isCleaning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  <span>{isCleaning ? t.storage.cleaningBtn : t.storage.cleanSelectedBtn}</span>
                </Button>
              </div>
            </div>

            {/* 3 Grouped Cleanup Category Sections */}
            <div className="divide-y divide-[var(--border)]">
              {GROUP_ORDER.map((group) => {
                const groupCats = getOrderedGroupCategories(report?.categories ?? [], group);
                if (groupCats.length === 0) return null;
                const groupInfo = t.storage.groups[group];

                return (
                  <div key={group} className="p-5 space-y-3">
                    <div className="space-y-0.5">
                      <h4 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                        {groupInfo.title}
                      </h4>
                      <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                        {groupInfo.subtitle}
                      </p>
                    </div>

                    <div className="divide-y divide-[var(--border)]/70 rounded-lg border border-[var(--border)] bg-[var(--muted)]/20">
                      {groupCats.map((cat) => {
                        const catText = t.storage.categories[cat.id];
                        const isBlocked = cat.blockedReason !== null;
                        const isEmpty = !isBlocked && cat.itemCount === 0;
                        const isChecked = !isBlocked && !isEmpty && selectedIds.has(cat.id);
                        const isExpanded = Boolean(expandedSamples[cat.id]);
                        const checkboxId = `storage-cleanup-cat-${cat.id}`;

                        return (
                          <div key={cat.id} className="p-3.5 space-y-2.5">
                            <div className="flex items-start gap-3">
                              <input
                                id={checkboxId}
                                type="checkbox"
                                checked={isChecked}
                                disabled={isBlocked || isEmpty || isCleaning}
                                onChange={() => toggleCategory(cat.id)}
                                className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--border)] accent-[var(--accent)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                              />

                              <div className="flex-1 min-w-0 space-y-1.5">
                                <div className="flex flex-wrap items-start justify-between gap-2">
                                  <div className="space-y-1 min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <label
                                        htmlFor={checkboxId}
                                        className={`text-xs font-medium leading-snug ${
                                          isBlocked || isEmpty
                                            ? "text-[var(--muted-foreground)] cursor-not-allowed"
                                            : "cursor-pointer"
                                        }`}
                                      >
                                        {catText.title}
                                      </label>
                                      <Badge tone={cat.risk === "safe" ? "success" : "warning"}>
                                        {cat.risk === "safe"
                                          ? t.storage.riskSafe
                                          : t.storage.riskCaution}
                                      </Badge>
                                      {isBlocked && (
                                        <Badge tone="error">
                                          <Lock className="h-3 w-3" />
                                          <span>{resolveBlockedReason(cat.blockedReason)}</span>
                                        </Badge>
                                      )}
                                      {isEmpty && (
                                        <Badge tone="neutral">
                                          <span>{t.storage.noCleanupNeededBadge}</span>
                                        </Badge>
                                      )}
                                    </div>
                                    <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                                      {catText.description}
                                    </p>
                                  </div>

                                  <div className="text-right shrink-0 space-y-0.5">
                                    <div
                                      className={`text-xs sm:text-sm font-mono font-semibold ${
                                        cat.reclaimableBytes > 0
                                          ? "text-[var(--foreground)]"
                                          : "text-[var(--muted-foreground)]"
                                      }`}
                                    >
                                      {formatBytes(cat.reclaimableBytes)}
                                    </div>
                                    <div className="text-[11px] text-[var(--muted-foreground)] font-mono">
                                      {cat.itemCount > 0
                                        ? t.storage.itemsCount.replace(
                                            "{count}",
                                            String(cat.itemCount),
                                          )
                                        : t.storage.emptyCategoryHint}
                                    </div>
                                    {cat.skippedCount > 0 && (
                                      <div className="text-[10px] text-amber-500/90 font-mono">
                                        {t.storage.skippedCount.replace(
                                          "{count}",
                                          String(cat.skippedCount),
                                        )}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                {/* Inline Option Selectors & Protected Note & Details Toggle */}
                                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                                  {cat.id === "old_snapshots" && (
                                    <div className="inline-flex items-center gap-1.5">
                                      <label
                                        htmlFor="storage-opt-snapshot-keep"
                                        className="text-[11px] text-[var(--muted-foreground)]"
                                      >
                                        {t.storage.snapshotKeepLabel}:
                                      </label>
                                      <Select
                                        id="storage-opt-snapshot-keep"
                                        aria-label={t.storage.snapshotKeepLabel}
                                        className="h-7 text-[11px]"
                                        disabled={isCleaning}
                                        value={String(scanOptions.snapshotKeepCount)}
                                        onChange={(e) =>
                                          handleScanOptionChange({
                                            snapshotKeepCount: Number(e.target.value),
                                          })
                                        }
                                      >
                                        {SNAPSHOT_KEEP_PRESETS.map((n) => (
                                          <option key={n} value={String(n)}>
                                            {n === 0
                                              ? t.storage.snapshotKeepZero
                                              : t.storage.snapshotKeepN.replace(
                                                  "{count}",
                                                  String(n),
                                                )}
                                          </option>
                                        ))}
                                        {hasCustomScanSnapshotKeep && (
                                          <option value={String(scanOptions.snapshotKeepCount)}>
                                            {t.storage.snapshotKeepN.replace(
                                              "{count}",
                                              String(scanOptions.snapshotKeepCount),
                                            )}
                                          </option>
                                        )}
                                      </Select>
                                    </div>
                                  )}

                                  {cat.id === "antigravity_scratch" && (
                                    <div className="inline-flex items-center gap-1.5">
                                      <label
                                        htmlFor="storage-opt-scratch-age"
                                        className="text-[11px] text-[var(--muted-foreground)]"
                                      >
                                        {t.storage.scratchAgeLabel}:
                                      </label>
                                      <Select
                                        id="storage-opt-scratch-age"
                                        aria-label={t.storage.scratchAgeLabel}
                                        className="h-7 text-[11px]"
                                        disabled={isCleaning}
                                        value={String(scanOptions.scratchMinAgeDays)}
                                        onChange={(e) =>
                                          handleScanOptionChange({
                                            scratchMinAgeDays: Number(e.target.value),
                                          })
                                        }
                                      >
                                        {AGE_DAY_PRESETS.map((d) => (
                                          <option key={d} value={String(d)}>
                                            {t.storage.scratchAgeN.replace("{days}", String(d))}
                                          </option>
                                        ))}
                                        {hasCustomScanScratchDays && (
                                          <option value={String(scanOptions.scratchMinAgeDays)}>
                                            {t.storage.scratchAgeN.replace(
                                              "{days}",
                                              String(scanOptions.scratchMinAgeDays),
                                            )}
                                          </option>
                                        )}
                                      </Select>
                                    </div>
                                  )}

                                  {cat.id === "rotated_logs" && (
                                    <div className="inline-flex items-center gap-1.5">
                                      <label
                                        htmlFor="storage-opt-log-age"
                                        className="text-[11px] text-[var(--muted-foreground)]"
                                      >
                                        {t.storage.logAgeLabel}:
                                      </label>
                                      <Select
                                        id="storage-opt-log-age"
                                        aria-label={t.storage.logAgeLabel}
                                        className="h-7 text-[11px]"
                                        disabled={isCleaning}
                                        value={String(scanOptions.logMinAgeDays)}
                                        onChange={(e) =>
                                          handleScanOptionChange({
                                            logMinAgeDays: Number(e.target.value),
                                          })
                                        }
                                      >
                                        {AGE_DAY_PRESETS.map((d) => (
                                          <option key={d} value={String(d)}>
                                            {t.storage.logAgeN.replace("{days}", String(d))}
                                          </option>
                                        ))}
                                        {hasCustomScanLogDays && (
                                          <option value={String(scanOptions.logMinAgeDays)}>
                                            {t.storage.logAgeN.replace(
                                              "{days}",
                                              String(scanOptions.logMinAgeDays),
                                            )}
                                          </option>
                                        )}
                                      </Select>
                                    </div>
                                  )}

                                  {cat.protectedNote && (
                                    <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--muted)]/60 px-2 py-0.5 text-[11px] text-[var(--muted-foreground)]">
                                      <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-500" />
                                      <span className="break-words">{cat.protectedNote}</span>
                                    </span>
                                  )}

                                  {cat.samples.length > 0 && (
                                    <button
                                      type="button"
                                      aria-expanded={isExpanded}
                                      onClick={() => toggleSamples(cat.id)}
                                      className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--sidebar-row-hover)] transition-colors cursor-pointer"
                                    >
                                      {isExpanded ? (
                                        <ChevronDown className="h-3 w-3" />
                                      ) : (
                                        <ChevronRight className="h-3 w-3" />
                                      )}
                                      <span>
                                        {isExpanded
                                          ? t.storage.hideDetailsBtn
                                          : t.storage.viewDetailsBtn.replace(
                                              "{count}",
                                              String(cat.samples.length),
                                            )}
                                      </span>
                                    </button>
                                  )}
                                </div>

                                {/* Delete-All-Snapshots Inline Warning */}
                                {cat.id === "old_snapshots" &&
                                  isChecked &&
                                  (report?.options.snapshotKeepCount ??
                                    scanOptions.snapshotKeepCount) === 0 && (
                                    <div className="rounded-md border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-400 flex items-center gap-1.5">
                                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                                      <span>{t.storage.confirmDeleteAllSnapshotsWarning}</span>
                                    </div>
                                  )}

                                {/* Collapsible Sample Path List */}
                                {isExpanded && cat.samples.length > 0 && (
                                  <div className="rounded-lg bg-[var(--code-bg)] border border-[var(--border)] overflow-hidden">
                                    <div className="max-h-56 overflow-y-auto divide-y divide-[var(--border)]/60">
                                      {cat.samples.map((sample, idx) => {
                                        const mtimeFmt = formatShortTimestamp(
                                          sample.mtimeIso,
                                          locale,
                                        );
                                        return (
                                          <div
                                            key={`${sample.path}-${idx}`}
                                            className="px-3 py-1.5 flex items-center justify-between gap-3 text-[11px] font-mono"
                                          >
                                            <span
                                              className="truncate text-[var(--foreground)]/90"
                                              title={sample.path}
                                            >
                                              {sample.path}
                                            </span>
                                            <div className="flex items-center gap-2.5 shrink-0">
                                              {mtimeFmt && (
                                                <span className="text-[10px] text-[var(--muted-foreground)] hidden sm:inline">
                                                  {mtimeFmt}
                                                </span>
                                              )}
                                              <span className="font-semibold text-[var(--foreground)]">
                                                {formatBytes(sample.sizeBytes)}
                                              </span>
                                            </div>
                                          </div>
                                        );
                                      })}
                                    </div>
                                    {cat.itemCount > cat.samples.length && (
                                      <div className="px-3 py-1.5 border-t border-[var(--border)]/60 bg-[var(--muted)]/35 text-[10px] text-[var(--muted-foreground)]">
                                        {t.storage.samplesTruncatedHint
                                          .replace("{shown}", String(cat.samples.length))
                                          .replace("{total}", String(cat.itemCount))}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Card 3: Scheduled Auto-Cleanup Policy */}
          <form onSubmit={handleSavePolicy} className="t3-card p-5 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold">{t.storage.policyTitle}</h3>
                  <Badge tone={policy.enabled ? "success" : "neutral"}>
                    {policy.enabled ? t.common.enabled : t.common.disabled}
                  </Badge>
                </div>
                <p className="text-xs text-[var(--muted-foreground)]">
                  {t.storage.policySubtitle}
                </p>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-xs font-medium">{t.storage.policyEnabledLabel}</span>
                <Switch
                  checked={policy.enabled}
                  disabled={!policyLoaded || savingPolicy}
                  ariaLabel={t.storage.policyEnabledLabel}
                  onChange={(next) => updatePolicyDraft({ enabled: next })}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
              <div className="space-y-1.5">
                <label htmlFor="policy-interval" className="block text-xs font-medium">
                  {t.storage.policyIntervalLabel}
                </label>
                <Select
                  id="policy-interval"
                  className="w-full"
                  disabled={!policyLoaded || savingPolicy}
                  value={String(policy.intervalHours)}
                  onChange={(e) =>
                    updatePolicyDraft({ intervalHours: Number(e.target.value) })
                  }
                >
                  {AUTO_INTERVAL_PRESETS.map((h) => (
                    <option key={h} value={String(h)}>
                      {formatIntervalOption(h)}
                    </option>
                  ))}
                  {hasCustomPolicyInterval && (
                    <option value={String(policy.intervalHours)}>
                      {formatIntervalOption(policy.intervalHours)}
                    </option>
                  )}
                </Select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="policy-scratch-days" className="block text-xs font-medium">
                  {t.storage.policyScratchAgeLabel}
                </label>
                <Select
                  id="policy-scratch-days"
                  className="w-full"
                  disabled={!policyLoaded || savingPolicy}
                  value={String(policy.scratchMinAgeDays)}
                  onChange={(e) =>
                    updatePolicyDraft({ scratchMinAgeDays: Number(e.target.value) })
                  }
                >
                  {AGE_DAY_PRESETS.map((d) => (
                    <option key={d} value={String(d)}>
                      {t.storage.policyDaysOption.replace("{days}", String(d))}
                    </option>
                  ))}
                  {hasCustomPolicyScratchDays && (
                    <option value={String(policy.scratchMinAgeDays)}>
                      {t.storage.policyDaysOption.replace(
                        "{days}",
                        String(policy.scratchMinAgeDays),
                      )}
                    </option>
                  )}
                </Select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="policy-log-days" className="block text-xs font-medium">
                  {t.storage.policyLogAgeLabel}
                </label>
                <Select
                  id="policy-log-days"
                  className="w-full"
                  disabled={!policyLoaded || savingPolicy}
                  value={String(policy.logMinAgeDays)}
                  onChange={(e) =>
                    updatePolicyDraft({ logMinAgeDays: Number(e.target.value) })
                  }
                >
                  {AGE_DAY_PRESETS.map((d) => (
                    <option key={d} value={String(d)}>
                      {t.storage.policyDaysOption.replace("{days}", String(d))}
                    </option>
                  ))}
                  {hasCustomPolicyLogDays && (
                    <option value={String(policy.logMinAgeDays)}>
                      {t.storage.policyDaysOption.replace("{days}", String(policy.logMinAgeDays))}
                    </option>
                  )}
                </Select>
              </div>
            </div>

            {/* Optional Old Snapshots Auto-Pruning */}
            <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/35 p-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0 flex-1">
                <input
                  id="policy-include-snapshots"
                  type="checkbox"
                  checked={policy.includeOldSnapshots}
                  disabled={!policyLoaded || savingPolicy}
                  onChange={(e) =>
                    updatePolicyDraft({ includeOldSnapshots: e.target.checked })
                  }
                  className="mt-0.5 h-4 w-4 shrink-0 rounded border-[var(--border)] accent-[var(--accent)] cursor-pointer disabled:cursor-not-allowed disabled:opacity-45"
                />
                <div className="space-y-0.5 min-w-0">
                  <label
                    htmlFor="policy-include-snapshots"
                    className="block text-xs font-medium cursor-pointer"
                  >
                    {t.storage.policyIncludeSnapshotsLabel}
                  </label>
                  <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                    {t.storage.policyIncludeSnapshotsDesc}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <label
                  htmlFor="policy-snapshot-keep"
                  className="text-[11px] text-[var(--muted-foreground)]"
                >
                  {t.storage.policySnapshotKeepLabel}:
                </label>
                <Select
                  id="policy-snapshot-keep"
                  aria-label={t.storage.policySnapshotKeepLabel}
                  disabled={!policyLoaded || savingPolicy || !policy.includeOldSnapshots}
                  value={String(Math.max(1, policy.snapshotKeepCount))}
                  onChange={(e) =>
                    updatePolicyDraft({
                      snapshotKeepCount: Math.max(1, Number(e.target.value)),
                    })
                  }
                >
                  {AUTO_SNAPSHOT_KEEP_PRESETS.map((n) => (
                    <option key={n} value={String(n)}>
                      {t.storage.policySnapshotKeepN.replace("{count}", String(n))}
                    </option>
                  ))}
                  {hasCustomPolicySnapshotKeep && policy.snapshotKeepCount >= 1 && (
                    <option value={String(policy.snapshotKeepCount)}>
                      {t.storage.policySnapshotKeepN.replace(
                        "{count}",
                        String(policy.snapshotKeepCount),
                      )}
                    </option>
                  )}
                </Select>
              </div>
            </div>

            {/* Auto-Cleanup Safety Info Box */}
            <div className="rounded-lg border border-blue-500/25 bg-blue-500/5 p-3 flex items-start gap-2 text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-blue-400" />
              <span>{t.storage.policySafetyNote}</span>
            </div>

            {policyError && (
              <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
                {policyError}
              </div>
            )}

            <div className="flex items-center gap-3">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={!policyLoaded || savingPolicy}
              >
                {savingPolicy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>{savingPolicy ? t.common.saving : t.storage.savePolicyBtn}</span>
              </Button>
              {policySaved && (
                <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
                  <Check className="h-3.5 w-3.5" />
                  {t.common.saved}
                </span>
              )}
            </div>
          </form>
        </>
      )}
    </div>
  );
}
