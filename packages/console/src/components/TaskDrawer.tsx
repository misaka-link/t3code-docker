import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Loader2,
  Terminal,
  X,
} from "lucide-react";
import type { DiskCleanupCategoryId } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import type { TranslationDict } from "../i18n/zh-CN";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button } from "./ui";
import { LogStreamView } from "./LogStreamView";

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

function formatElapsed(startedAtIso: string, finishedAtIso: string | null, nowMs: number): string {
  const start = Date.parse(startedAtIso);
  if (!Number.isFinite(start)) return "00:00";
  const end = finishedAtIso ? Date.parse(finishedAtIso) : nowMs;
  const totalSec = Math.max(0, Math.floor((end - start) / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function TaskDrawer(props: {
  readonly activeTab: string;
  readonly onNavigateTab: (tab: "versions") => void;
}) {
  const { t } = useUiPreferences();
  const {
    activeTask,
    logs,
    streamState,
    drawerExpanded,
    setDrawerExpanded,
    dismissTask,
    clearTaskLogs,
    versionSwitchProgress,
  } = useGlobalTasks();

  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (activeTask?.status !== "running") return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeTask?.id, activeTask?.status]);

  const showVersionCrossTabBar =
    Boolean(versionSwitchProgress) && props.activeTab !== "versions";

  if (!activeTask && !showVersionCrossTabBar) {
    return null;
  }

  const phaseLabel = formatTaskPhaseLabel(activeTask?.phase, t);

  const statusTone =
    activeTask?.status === "succeeded"
      ? "success"
      : activeTask?.status === "failed"
        ? "error"
        : activeTask?.status === "cancelled"
          ? "warning"
          : "info";

  const statusText = activeTask
    ? t.tasks[activeTask.status]
    : "";

  return (
    <div className="shrink-0 border-t border-[var(--border)] t3-surface-glass z-20">
      {/* Cross-tab Version Switch summary strip when user navigated away from VersionsTab */}
      {showVersionCrossTabBar && versionSwitchProgress && (
        <div className="px-4 py-2 border-b border-[var(--border)] bg-blue-500/8 flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400 shrink-0" />
            <span className="font-medium truncate">
              {t.tasks.versionSwitchBar} v{versionSwitchProgress.targetVersion}
            </span>
            <span className="text-[11px] text-[var(--muted-foreground)] hidden sm:inline truncate">
              {t.versions.progressPhases[versionSwitchProgress.phase]}
            </span>
            {versionSwitchProgress.percent != null && (
              <Badge tone="info">{versionSwitchProgress.percent}%</Badge>
            )}
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => props.onNavigateTab("versions")}
          >
            <span>{t.tasks.viewProgress}</span>
            <ExternalLink className="h-3 w-3" />
          </Button>
        </div>
      )}

      {/* Active Background Task Drawer (Packages / Doctor / Snapshots / Storage) */}
      {activeTask && (
        <div>
          <div
            role="button"
            tabIndex={0}
            onClick={() => setDrawerExpanded(!drawerExpanded)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setDrawerExpanded(!drawerExpanded);
              }
            }}
            className="w-full px-4 py-2 flex items-center justify-between gap-3 text-xs cursor-pointer hover:bg-[var(--sidebar-row-hover)] transition-colors"
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {activeTask.status === "running" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400 shrink-0" />
              ) : activeTask.status === "succeeded" ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500 shrink-0" />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 text-red-400 shrink-0" />
              )}
              <Terminal className="h-3.5 w-3.5 text-[var(--muted-foreground)] hidden sm:block shrink-0" />
              <span className="font-medium truncate">{activeTask.title}</span>
              <Badge tone={statusTone}>{statusText}</Badge>
              {activeTask.status === "running" && activeTask.percent != null && (
                <Badge tone="info">
                  <span className="font-mono">{Math.round(activeTask.percent)}%</span>
                </Badge>
              )}
              {phaseLabel && activeTask.status === "running" && (
                <span className="text-[11px] text-[var(--muted-foreground)] hidden md:inline truncate">
                  {phaseLabel}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0" onClick={(e) => e.stopPropagation()}>
              <span className="text-[11px] font-mono text-[var(--muted-foreground)]">
                {formatElapsed(activeTask.startedAt, activeTask.finishedAt, nowMs)}
              </span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDrawerExpanded(!drawerExpanded)}
              >
                {drawerExpanded ? (
                  <>
                    <ChevronDown className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t.tasks.collapseLogs}</span>
                  </>
                ) : (
                  <>
                    <ChevronUp className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t.tasks.expandLogs}</span>
                  </>
                )}
              </Button>
              {activeTask.status !== "running" && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t.common.close}
                  title={t.common.close}
                  onClick={dismissTask}
                >
                  <X className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>

          {drawerExpanded && (
            <div className="px-4 pb-3 pt-1 space-y-2 max-h-[45dvh] overflow-y-auto border-t border-[var(--border)]/60">
              {activeTask.status === "failed" && activeTask.error && (
                <div className="rounded-lg border border-red-500/35 bg-red-500/10 px-3 py-2 text-xs text-red-400 break-words">
                  {activeTask.error}
                </div>
              )}
              <LogStreamView
                logs={logs}
                streamState={streamState}
                heightClass="h-44 sm:h-52"
                emptyText={t.tasks.waitingOutput}
                onClear={clearTaskLogs}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
