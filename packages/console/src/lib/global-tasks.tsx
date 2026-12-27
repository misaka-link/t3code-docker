import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AlertCircle, Check, Info, X } from "lucide-react";
import {
  GATEWAY_API_PREFIX,
  VersionSwitchPhaseEnum,
  type BackgroundTaskDomain,
  type BackgroundTaskSummary,
  type TaskLogEntry,
  type VersionSwitchPhase,
  type VersionSwitchProgress,
} from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { gatewayApi } from "./api";
import { Button } from "../components/ui";
import type { StreamConnectionState } from "../components/LogStreamView";

export interface ToastItem {
  readonly id: string;
  readonly tone: "success" | "info" | "warning" | "error";
  readonly title: string;
  readonly detail?: string;
}

export interface ConfirmOptions {
  readonly title: string;
  readonly description: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly tone?: "danger" | "primary";
}

interface GlobalTasksContextValue {
  readonly activeTask: BackgroundTaskSummary | null;
  readonly logs: readonly TaskLogEntry[];
  readonly streamState: StreamConnectionState;
  readonly drawerExpanded: boolean;
  readonly setDrawerExpanded: (expanded: boolean) => void;
  readonly dismissTask: () => void;
  readonly clearTaskLogs: () => void;
  readonly trackTask: (
    task: BackgroundTaskSummary,
    opts?: { readonly autoExpand?: boolean },
  ) => void;
  readonly attachToTaskById: (
    taskId: string,
    opts?: { readonly autoExpand?: boolean },
  ) => Promise<void>;
  readonly refreshTasks: () => Promise<void>;
  readonly getRunningTaskForDomain: (domain: BackgroundTaskDomain) => BackgroundTaskSummary | null;
  readonly completedRevision: Readonly<Record<BackgroundTaskDomain, number>>;
  readonly versionSwitchProgress: VersionSwitchProgress | null;
  readonly setVersionSwitchProgress: (progress: VersionSwitchProgress | null) => void;
  readonly showToast: (toast: Omit<ToastItem, "id">) => void;
  readonly confirm: (opts: ConfirmOptions) => Promise<boolean>;
}

const GlobalTasksContext = createContext<GlobalTasksContextValue | null>(null);
const MAX_DRAWER_LOGS = 1000;

export function GlobalTasksProvider(props: {
  readonly authenticated: boolean;
  readonly onUnauthorized: () => void;
  readonly children: ReactNode;
}) {
  const { t } = useUiPreferences();
  const [tasksByDomain, setTasksByDomain] = useState<
    Partial<Record<BackgroundTaskDomain, BackgroundTaskSummary>>
  >({});
  const [focusedTask, setFocusedTask] = useState<BackgroundTaskSummary | null>(null);
  const [logs, setLogs] = useState<TaskLogEntry[]>([]);
  const [streamState, setStreamState] = useState<StreamConnectionState>("idle");
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [versionSwitchProgress, setVersionSwitchProgress] =
    useState<VersionSwitchProgress | null>(null);
  const [completedRevision, setCompletedRevision] = useState<
    Record<BackgroundTaskDomain, number>
  >({
    packages: 0,
    doctor: 0,
    snapshot: 0,
    versions: 0,
    connect: 0,
    desktop: 0,
    storage: 0,
  });

  // Toast state
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Confirm dialog state
  const [confirmState, setConfirmState] = useState<{
    readonly opts: ConfirmOptions;
    readonly resolve: (accepted: boolean) => void;
  } | null>(null);

  // Batch SSE log updates via rAF to prevent UI jank on noisy npm/mise output
  const focusedTaskIdRef = useRef<string | null>(null);
  const pendingLogsRef = useRef<TaskLogEntry[]>([]);
  const seenLogIdsRef = useRef<Set<number>>(new Set());
  const lastLogIdRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const esRef = useRef<EventSource | null>(null);
  const fallbackPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const completedTaskIdsRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((toast: Omit<ToastItem, "id">) => {
    const id = `toast-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    setToasts((prev) => [...prev.slice(-3), { ...toast, id }]);
    const duration = toast.tone === "error" ? 6500 : 3800;
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, duration);
    toastTimersRef.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const confirm = useCallback((opts: ConfirmOptions): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      setConfirmState((prev) => {
        if (prev) prev.resolve(false);
        return { opts, resolve };
      });
    });
  }, []);

  const settleConfirm = useCallback((accepted: boolean) => {
    setConfirmState((prev) => {
      if (prev) prev.resolve(accepted);
      return null;
    });
  }, []);

  useEffect(() => {
    if (!confirmState) return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        settleConfirm(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmState, settleConfirm]);

  const flushPendingLogs = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const batch = pendingLogsRef.current;
    if (batch.length === 0) return;
    pendingLogsRef.current = [];
    setLogs((prev) => {
      const next = [...prev, ...batch];
      return next.length > MAX_DRAWER_LOGS ? next.slice(next.length - MAX_DRAWER_LOGS) : next;
    });
  }, []);

  const resetLogBuffer = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    seenLogIdsRef.current.clear();
    lastLogIdRef.current = 0;
    pendingLogsRef.current = [];
    setLogs([]);
  }, []);

  const enqueueLogEntry = useCallback(
    (entry: TaskLogEntry) => {
      if (seenLogIdsRef.current.has(entry.id)) return;
      seenLogIdsRef.current.add(entry.id);
      if (entry.id > lastLogIdRef.current) {
        lastLogIdRef.current = entry.id;
      }
      pendingLogsRef.current.push(entry);
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(flushPendingLogs);
      }
    },
    [flushPendingLogs],
  );

  const closeActiveStream = useCallback(() => {
    if (esRef.current) {
      esRef.current.close();
      esRef.current = null;
    }
    if (fallbackPollRef.current) {
      clearInterval(fallbackPollRef.current);
      fallbackPollRef.current = null;
    }
  }, []);

  const syncCrossTabVersionProgress = useCallback((task: BackgroundTaskSummary) => {
    if (task.domain !== "versions" || task.status !== "running") return;
    const parsedPhase = task.phase ? VersionSwitchPhaseEnum.safeParse(task.phase) : null;
    setVersionSwitchProgress((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        ...(parsedPhase?.success ? { phase: parsedPhase.data as VersionSwitchPhase } : {}),
        ...(task.percent !== undefined ? { percent: task.percent } : {}),
      };
    });
  }, []);

  const handleTaskFinished = useCallback(
    (task: BackgroundTaskSummary) => {
      flushPendingLogs();
      setFocusedTask((prev) => (prev && prev.id === task.id ? task : prev));
      setTasksByDomain((prev) => ({ ...prev, [task.domain]: task }));
      if (task.domain === "versions") {
        setVersionSwitchProgress(null);
      }
      setStreamState("closed");
      closeActiveStream();

      if (completedTaskIdsRef.current.has(task.id)) return;
      completedTaskIdsRef.current.add(task.id);

      setCompletedRevision((prev) => ({
        ...prev,
        [task.domain]: prev[task.domain] + 1,
      }));

      if (task.status === "succeeded") {
        showToast({
          tone: "success",
          title: `${task.title} · ${t.tasks.succeeded}`,
        });
      } else if (task.status === "failed") {
        setDrawerExpanded(true);
        showToast({
          tone: "error",
          title: `${task.title} · ${t.tasks.failed}`,
          ...(task.error ? { detail: task.error.slice(0, 180) } : {}),
        });
      } else if (task.status === "cancelled") {
        showToast({
          tone: "warning",
          title: `${task.title} · ${t.tasks.cancelled}`,
        });
      }
    },
    [
      closeActiveStream,
      flushPendingLogs,
      showToast,
      t.tasks.cancelled,
      t.tasks.failed,
      t.tasks.succeeded,
    ],
  );

  const subscribeRunningTask = useCallback(
    (taskId: string) => {
      closeActiveStream();
      setStreamState("connecting");
      let consecutiveErrors = 0;

      const startFallbackPolling = () => {
        if (fallbackPollRef.current || focusedTaskIdRef.current !== taskId) return;
        let inFlight = false;
        fallbackPollRef.current = setInterval(() => {
          if (inFlight || focusedTaskIdRef.current !== taskId) return;
          inFlight = true;
          void gatewayApi
            .getTask(taskId, lastLogIdRef.current, 250)
            .then((res) => {
              if (focusedTaskIdRef.current !== taskId) return;
              for (const entry of res.logs) {
                enqueueLogEntry(entry);
              }
              setFocusedTask(res.task);
              setTasksByDomain((prev) => ({ ...prev, [res.task.domain]: res.task }));
              syncCrossTabVersionProgress(res.task);
              if (res.task.status !== "running") {
                handleTaskFinished(res.task);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              inFlight = false;
            });
        }, 1500);
      };

      const qs = lastLogIdRef.current > 0 ? `?sinceId=${lastLogIdRef.current}` : "";
      const es = new EventSource(
        `${GATEWAY_API_PREFIX}/tasks/${encodeURIComponent(taskId)}/stream${qs}`,
        { withCredentials: true },
      );
      esRef.current = es;

      es.onopen = () => {
        if (esRef.current !== es || focusedTaskIdRef.current !== taskId) return;
        consecutiveErrors = 0;
        setStreamState("live");
      };

      es.addEventListener("log", (ev) => {
        if (esRef.current !== es || focusedTaskIdRef.current !== taskId) return;
        try {
          const entry = JSON.parse((ev as MessageEvent<string>).data) as TaskLogEntry;
          enqueueLogEntry(entry);
        } catch {
          // Ignore malformed frame
        }
      });

      es.addEventListener("status", (ev) => {
        if (esRef.current !== es || focusedTaskIdRef.current !== taskId) return;
        try {
          const nextTask = JSON.parse((ev as MessageEvent<string>).data) as BackgroundTaskSummary;
          setFocusedTask(nextTask);
          setTasksByDomain((prev) => ({ ...prev, [nextTask.domain]: nextTask }));
          syncCrossTabVersionProgress(nextTask);
        } catch {
          // Ignore malformed frame
        }
      });

      es.addEventListener("done", (ev) => {
        if (esRef.current !== es || focusedTaskIdRef.current !== taskId) return;
        try {
          const finalTask = JSON.parse((ev as MessageEvent<string>).data) as BackgroundTaskSummary;
          handleTaskFinished(finalTask);
        } catch {
          flushPendingLogs();
          closeActiveStream();
          setStreamState("closed");
        }
      });

      es.addEventListener("unauthorized", () => {
        if (esRef.current !== es) return;
        closeActiveStream();
        setStreamState("closed");
        props.onUnauthorized();
      });

      es.onerror = () => {
        if (esRef.current !== es || focusedTaskIdRef.current !== taskId) return;
        consecutiveErrors += 1;
        setStreamState("reconnecting");
        if (consecutiveErrors >= 2) {
          es.close();
          esRef.current = null;
          startFallbackPolling();
        }
      };
    },
    [
      closeActiveStream,
      enqueueLogEntry,
      flushPendingLogs,
      handleTaskFinished,
      props,
      syncCrossTabVersionProgress,
    ],
  );

  const trackTask = useCallback(
    (task: BackgroundTaskSummary, opts?: { readonly autoExpand?: boolean }) => {
      setTasksByDomain((prev) => ({ ...prev, [task.domain]: task }));
      if (focusedTaskIdRef.current !== task.id) {
        closeActiveStream();
        focusedTaskIdRef.current = task.id;
        resetLogBuffer();
      }
      setFocusedTask(task);
      if (opts?.autoExpand !== undefined) {
        setDrawerExpanded(opts.autoExpand);
      }
      if (task.status === "running") {
        subscribeRunningTask(task.id);
      } else {
        closeActiveStream();
        setStreamState("closed");
        const targetId = task.id;
        void gatewayApi
          .getTask(targetId, lastLogIdRef.current, 250)
          .then((res) => {
            if (focusedTaskIdRef.current !== targetId) return;
            for (const entry of res.logs) {
              enqueueLogEntry(entry);
            }
            flushPendingLogs();
          })
          .catch(() => undefined);
      }
    },
    [closeActiveStream, enqueueLogEntry, flushPendingLogs, resetLogBuffer, subscribeRunningTask],
  );

  const attachToTaskById = useCallback(
    async (taskId: string, opts?: { readonly autoExpand?: boolean }) => {
      closeActiveStream();
      focusedTaskIdRef.current = taskId;
      resetLogBuffer();
      try {
        const res = await gatewayApi.getTask(taskId, 0, 250);
        if (focusedTaskIdRef.current !== taskId) return;
        for (const entry of res.logs) {
          enqueueLogEntry(entry);
        }
        flushPendingLogs();
        setFocusedTask(res.task);
        setTasksByDomain((prev) => ({ ...prev, [res.task.domain]: res.task }));
        if (opts?.autoExpand !== undefined) {
          setDrawerExpanded(opts.autoExpand);
        }
        if (res.task.status === "running") {
          subscribeRunningTask(res.task.id);
        } else {
          setStreamState("closed");
        }
      } catch {
        // Ignore if task no longer exists
      }
    },
    [closeActiveStream, enqueueLogEntry, flushPendingLogs, resetLogBuffer, subscribeRunningTask],
  );

  const refreshTasks = useCallback(async () => {
    if (!props.authenticated) return;
    try {
      const res = await gatewayApi.listTasks(undefined, 15);
      const nextByDomain: Partial<Record<BackgroundTaskDomain, BackgroundTaskSummary>> = {};
      let firstRunning: BackgroundTaskSummary | null = null;
      for (const task of res.tasks) {
        if (!nextByDomain[task.domain]) {
          nextByDomain[task.domain] = task;
        }
        if (!firstRunning && task.status === "running") {
          firstRunning = task;
        }
      }
      setTasksByDomain(nextByDomain);
      if (firstRunning && (!focusedTask || focusedTask.status !== "running")) {
        // Recover running task cleanly on page load/refresh as a gentle collapsed 36px bar
        trackTask(firstRunning, { autoExpand: false });
      }
    } catch {
      // Ignore initial task probe errors
    }
  }, [focusedTask, props.authenticated, trackTask]);

  useEffect(() => {
    if (!props.authenticated) {
      closeActiveStream();
      focusedTaskIdRef.current = null;
      setFocusedTask(null);
      setTasksByDomain({});
      resetLogBuffer();
      setStreamState("idle");
      return;
    }
    void refreshTasks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.authenticated]);

  useEffect(() => {
    return () => {
      closeActiveStream();
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      for (const timer of toastTimersRef.current.values()) {
        clearTimeout(timer);
      }
      toastTimersRef.current.clear();
    };
  }, [closeActiveStream]);

  const dismissTask = useCallback(() => {
    if (focusedTask?.status === "running") {
      setDrawerExpanded(false);
      return;
    }
    closeActiveStream();
    focusedTaskIdRef.current = null;
    setFocusedTask(null);
    resetLogBuffer();
    setStreamState("idle");
    setDrawerExpanded(false);
  }, [closeActiveStream, focusedTask?.status, resetLogBuffer]);

  const clearTaskLogs = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    pendingLogsRef.current = [];
    setLogs([]);
  }, []);

  const getRunningTaskForDomain = useCallback(
    (domain: BackgroundTaskDomain): BackgroundTaskSummary | null => {
      if (focusedTask && focusedTask.domain === domain && focusedTask.status === "running") {
        return focusedTask;
      }
      const tracked = tasksByDomain[domain];
      return tracked && tracked.status === "running" ? tracked : null;
    },
    [focusedTask, tasksByDomain],
  );

  return (
    <GlobalTasksContext.Provider
      value={{
        activeTask: focusedTask,
        logs,
        streamState,
        drawerExpanded,
        setDrawerExpanded,
        dismissTask,
        clearTaskLogs,
        trackTask,
        attachToTaskById,
        refreshTasks,
        getRunningTaskForDomain,
        completedRevision,
        versionSwitchProgress,
        setVersionSwitchProgress,
        showToast,
        confirm,
      }}
    >
      {props.children}

      {/* Lightweight Toast Viewport */}
      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="fixed top-3 right-3 left-3 sm:left-auto sm:w-96 z-50 flex flex-col gap-2 pointer-events-none"
        >
          {toasts.map((item) => (
            <div
              key={item.id}
              role="status"
              className={`pointer-events-auto rounded-lg border px-3.5 py-2.5 shadow-lg backdrop-blur-md text-xs flex items-start gap-2.5 ${
                item.tone === "success"
                  ? "bg-emerald-950/90 border-emerald-500/40 text-emerald-100"
                  : item.tone === "error"
                    ? "bg-red-950/92 border-red-500/45 text-red-100"
                    : item.tone === "warning"
                      ? "bg-amber-950/90 border-amber-500/40 text-amber-100"
                      : "bg-[var(--popover)]/95 border-[var(--border)] text-[var(--foreground)]"
              }`}
            >
              {item.tone === "success" ? (
                <Check className="h-4 w-4 shrink-0 mt-0.5 text-emerald-400" />
              ) : item.tone === "error" || item.tone === "warning" ? (
                <AlertCircle
                  className={`h-4 w-4 shrink-0 mt-0.5 ${
                    item.tone === "error" ? "text-red-400" : "text-amber-400"
                  }`}
                />
              ) : (
                <Info className="h-4 w-4 shrink-0 mt-0.5 text-blue-400" />
              )}
              <div className="flex-1 min-w-0">
                <div className="font-medium leading-snug break-words">{item.title}</div>
                {item.detail && (
                  <div className="text-[11px] opacity-85 mt-0.5 break-words">{item.detail}</div>
                )}
              </div>
              <button
                type="button"
                aria-label={t.common.close}
                onClick={() => dismissToast(item.id)}
                className="opacity-70 hover:opacity-100 cursor-pointer p-0.5"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* T3-styled Zero-Dep Confirmation Dialog */}
      {confirmState && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="t3gw-confirm-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55 backdrop-blur-[2px]"
          onClick={() => settleConfirm(false)}
        >
          <div
            className="t3-card w-full max-w-md p-5 space-y-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3 id="t3gw-confirm-title" className="text-sm font-semibold tracking-tight">
                {confirmState.opts.title}
              </h3>
              <p className="text-xs text-[var(--muted-foreground)] leading-relaxed whitespace-pre-line">
                {confirmState.opts.description}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <Button size="sm" onClick={() => settleConfirm(false)}>
                {confirmState.opts.cancelLabel ?? t.common.cancel}
              </Button>
              <Button
                size="sm"
                variant={confirmState.opts.tone === "danger" ? "danger" : "primary"}
                autoFocus
                onClick={() => settleConfirm(true)}
              >
                {confirmState.opts.confirmLabel ?? t.common.confirm}
              </Button>
            </div>
          </div>
        </div>
      )}
    </GlobalTasksContext.Provider>
  );
}

export function useGlobalTasks(): GlobalTasksContextValue {
  const ctx = useContext(GlobalTasksContext);
  if (!ctx) {
    throw new Error("useGlobalTasks must be used within GlobalTasksProvider");
  }
  return ctx;
}
