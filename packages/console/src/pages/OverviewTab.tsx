import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Play, RotateCw, Square, Stethoscope, X } from "lucide-react";
import { GATEWAY_API_PREFIX, type SupervisorStatus } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button, StatusDot } from "../components/ui";
import {
  LogStreamView,
  type StreamConnectionState,
  type StreamLogLine,
} from "../components/LogStreamView";

function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

export function OverviewTab(props: {
  readonly status: SupervisorStatus | null;
  readonly onRefreshStatus: () => Promise<void>;
}) {
  const { t } = useUiPreferences();
  const {
    trackTask,
    attachToTaskById,
    getRunningTaskForDomain,
    completedRevision,
    showToast,
    confirm,
  } = useGlobalTasks();

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [doctorOutput, setDoctorOutput] = useState<string | null>(null);
  const [logs, setLogs] = useState<StreamLogLine[]>([]);
  const [streamState, setStreamState] = useState<StreamConnectionState>("connecting");
  const [streamNonce, setStreamNonce] = useState(0);

  const pendingLogsRef = useRef<StreamLogLine[]>([]);
  const seenIdsRef = useRef<Set<number>>(new Set());
  const lastIdRef = useRef(0);
  const rafRef = useRef<number | null>(null);

  const flushLogs = useCallback(() => {
    rafRef.current = null;
    const batch = pendingLogsRef.current;
    if (batch.length === 0) return;
    pendingLogsRef.current = [];
    setLogs((prev) => {
      const next = [...prev, ...batch];
      return next.length > 500 ? next.slice(next.length - 500) : next;
    });
  }, []);

  useEffect(() => {
    setStreamState("connecting");
    const qs = lastIdRef.current > 0 ? `&sinceId=${lastIdRef.current}` : "";
    const es = new EventSource(`${GATEWAY_API_PREFIX}/supervisor/logs?stream=1${qs}`, {
      withCredentials: true,
    });

    es.onopen = () => {
      setStreamState("live");
    };

    es.onmessage = (ev) => {
      try {
        const entry = JSON.parse(ev.data) as StreamLogLine;
        if (seenIdsRef.current.has(entry.id)) return;
        seenIdsRef.current.add(entry.id);
        if (entry.id > lastIdRef.current) lastIdRef.current = entry.id;
        pendingLogsRef.current.push(entry);
        if (rafRef.current === null) {
          rafRef.current = requestAnimationFrame(flushLogs);
        }
      } catch {
        // Ignore malformed frame
      }
    };

    es.addEventListener("unauthorized", () => {
      setStreamState("closed");
      es.close();
    });

    es.onerror = () => {
      setStreamState("reconnecting");
    };

    return () => {
      es.close();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [flushLogs, streamNonce]);

  useEffect(() => {
    if (completedRevision.doctor > 0) {
      void props.onRefreshStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completedRevision.doctor]);

  const runningDoctor = getRunningTaskForDomain("doctor");

  const runAction = async (action: "start" | "stop" | "restart" | "doctor") => {
    if (action === "stop") {
      const ok = await confirm({
        title: t.overview.confirmStopTitle,
        description: t.overview.confirmStopDesc,
        confirmLabel: t.overview.stopBtn,
        tone: "danger",
      });
      if (!ok) return;
    }

    setBusy(action);
    setError(null);
    if (action === "doctor") {
      setDoctorOutput(null);
    }
    try {
      const res = await gatewayApi.supervisorAction(action, {
        async: action === "doctor",
      });
      if (action === "doctor" && res.task) {
        trackTask(res.task, { autoExpand: true });
      } else {
        if (action === "doctor" && res.output) {
          setDoctorOutput(res.output);
        }
        showToast({
          tone: "success",
          title: action === "doctor" ? t.overview.doctorDoneNotice : t.overview.actionDoneNotice,
        });
      }
      await props.onRefreshStatus();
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
      setBusy(null);
    }
  };

  const st = props.status;
  const isTransitioning =
    !st ||
    st.state === "starting" ||
    st.state === "restarting" ||
    st.state === "updating" ||
    st.state === "maintenance" ||
    Boolean(runningDoctor);

  const tone =
    st?.state === "healthy"
      ? "green"
      : st?.state === "starting" || st?.state === "restarting" || st?.state === "updating"
        ? "amber"
        : st?.state === "degraded"
          ? "red"
          : "gray";

  const handleClearLogs = () => {
    pendingLogsRef.current = [];
    setLogs([]);
  };

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-semibold tracking-tight">{t.overview.title}</h2>
        <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.overview.subtitle}</p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words flex items-start justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            aria-label={t.common.close}
            onClick={() => setError(null)}
            className="opacity-70 hover:opacity-100 cursor-pointer shrink-0"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <section className="t3-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <StatusDot tone={tone} />
            <span className="text-sm font-medium">{t.overview.engineCard}</span>
            {st ? (
              <Badge
                tone={
                  st.state === "healthy"
                    ? "success"
                    : st.state === "degraded"
                      ? "error"
                      : st.state === "stopped"
                        ? "neutral"
                        : "warning"
                }
              >
                {t.overview.states[st.state]}
              </Badge>
            ) : (
              <Badge tone="neutral">{t.common.loading}</Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || isTransitioning || st?.state === "healthy"}
              onClick={() => void runAction("start")}
            >
              {busy === "start" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>{busy === "start" ? t.overview.startingBtn : t.overview.startBtn}</span>
            </Button>
            <Button
              size="sm"
              disabled={busy !== null || isTransitioning}
              onClick={() => void runAction("restart")}
            >
              {busy === "restart" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCw className="h-3.5 w-3.5" />
              )}
              <span>{busy === "restart" ? t.overview.restartingBtn : t.overview.restartBtn}</span>
            </Button>
            <Button
              size="sm"
              disabled={busy !== null || isTransitioning || st?.state === "stopped"}
              onClick={() => void runAction("stop")}
            >
              {busy === "stop" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3.5 w-3.5" />
              )}
              <span>{busy === "stop" ? t.overview.stoppingBtn : t.overview.stopBtn}</span>
            </Button>
            <Button
              size="sm"
              disabled={busy !== null || isTransitioning}
              onClick={() => void runAction("doctor")}
            >
              {busy === "doctor" || runningDoctor ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Stethoscope className="h-3.5 w-3.5" />
              )}
              <span>
                {busy === "doctor" || runningDoctor
                  ? t.overview.doctorRunningBtn
                  : t.overview.doctorBtn}
              </span>
            </Button>
          </div>
        </div>

        {st?.lastError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
            <span className="font-semibold mr-1">{t.overview.lastErrorLabel}</span>
            <span className="font-mono">{st.lastError}</span>
          </div>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1">
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.overview.version}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {st?.activeVersion ?? "—"}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.overview.pid}</div>
            <div className="text-xs font-mono font-semibold mt-1">{st?.pid ?? "—"}</div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.overview.uptime}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {st ? formatDuration(st.uptimeSeconds) : "—"}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.overview.memory}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {st ? `${st.system.memoryRssMb} MB` : "—"}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.overview.freeDisk}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {st?.system.freeDiskMb != null ? `${st.system.freeDiskMb} MB` : "—"}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">
              {t.overview.headlessBrowser}
            </div>
            <div className="text-xs font-medium mt-1">
              {st?.system.headlessBrowserInstalled ? t.overview.ready : t.overview.onFirstUse}
            </div>
          </div>
        </div>

        {doctorOutput && (
          <div className="relative">
            <button
              type="button"
              aria-label={t.common.close}
              onClick={() => setDoctorOutput(null)}
              className="absolute top-2 right-2 p-1 rounded hover:bg-[var(--sidebar-row-hover)] text-[var(--muted-foreground)] cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <pre className="rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-3 pr-8 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap">
              {doctorOutput}
            </pre>
          </div>
        )}
      </section>

      <section className="t3-card p-5">
        <LogStreamView
          headerTitle={t.overview.logsTitle}
          logs={logs}
          streamState={streamState}
          emptyText={t.overview.waitingLogs}
          heightClass="h-72"
          onClear={handleClearLogs}
          onReconnect={() => setStreamNonce((n) => n + 1)}
        />
      </section>
    </div>
  );
}
