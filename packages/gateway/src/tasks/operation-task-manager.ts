import * as crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type {
  BackgroundTaskDomain,
  BackgroundTaskSummary,
  BackgroundTaskTarget,
} from "@t3-docker/shared";
import { LogRingBuffer, type LogEntry } from "../supervisor/ring-buffer.js";
import { sanitizeLogLine } from "../security/log-sanitizer.js";

const MAX_HISTORY_TASKS = 20;
const PER_TASK_LOG_CAPACITY = 1000;
const MAX_ERROR_SUMMARY_CHARS = 2048;

export interface TaskConflictError extends Error {
  statusCode: number;
  code: string;
  activeTaskId: string;
}

export function createHttpError(
  message: string,
  statusCode: number,
  extra?: Readonly<Record<string, unknown>>,
): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode, ...(extra ?? {}) });
}

export interface TaskRunContext {
  readonly taskId: string;
  readonly signal: AbortSignal;
  readonly log: (stream: LogEntry["stream"], line: string) => void;
  readonly setProgress: (patch: { phase?: string | null; percent?: number | null }) => void;
}

export interface StartTaskSpec<TResult = unknown> {
  readonly domain: BackgroundTaskDomain;
  readonly action: string;
  readonly title: string;
  readonly target?: BackgroundTaskTarget;
  readonly initialPhase?: string | null;
  readonly cancellable?: boolean;
  /**
   * Optional synchronous pre-flight check executed BEFORE acquiring the domain lock.
   * Use for validating cross-module locks (e.g., maintenance/version switch) or invalid inputs.
   */
  readonly guard?: () => void;
  readonly run: (ctx: TaskRunContext) => Promise<TResult>;
}

export type TaskStreamEvent =
  | { readonly type: "log"; readonly entry: LogEntry }
  | { readonly type: "status"; readonly task: BackgroundTaskSummary }
  | { readonly type: "done"; readonly task: BackgroundTaskSummary };

interface ManagedTaskRecord {
  summary: BackgroundTaskSummary;
  readonly logs: LogRingBuffer;
  readonly emitter: EventEmitter;
  readonly abortController: AbortController;
  readonly completionPromise: Promise<unknown>;
}

export class OperationTaskManager {
  private readonly tasks = new Map<string, ManagedTaskRecord>();
  private readonly taskOrder: string[] = [];
  private readonly activeByDomain = new Map<BackgroundTaskDomain, string>();
  private readonly getSecrets: () => readonly string[];
  private readonly mirrorSystemLog?: (line: string) => void;

  public constructor(opts?: {
    readonly getRuntimeSecrets?: () => readonly string[];
    readonly mirrorSystemLog?: (line: string) => void;
  }) {
    this.getSecrets = opts?.getRuntimeSecrets ?? (() => []);
    this.mirrorSystemLog = opts?.mirrorSystemLog;
  }

  public sanitize(raw: string, maxLength?: number): string {
    return sanitizeLogLine(raw, this.getSecrets(), maxLength);
  }

  public getActiveTask(domain: BackgroundTaskDomain): BackgroundTaskSummary | null {
    const id = this.activeByDomain.get(domain);
    if (!id) return null;
    const rec = this.tasks.get(id);
    return rec ? { ...rec.summary } : null;
  }

  public getLatestTask(domain?: BackgroundTaskDomain): BackgroundTaskSummary | null {
    for (let i = this.taskOrder.length - 1; i >= 0; i -= 1) {
      const rec = this.tasks.get(this.taskOrder[i]!);
      if (!rec) continue;
      if (domain && rec.summary.domain !== domain) continue;
      return { ...rec.summary };
    }
    return null;
  }

  public listTasks(domain?: BackgroundTaskDomain, limit = 20): BackgroundTaskSummary[] {
    const out: BackgroundTaskSummary[] = [];
    for (let i = this.taskOrder.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const rec = this.tasks.get(this.taskOrder[i]!);
      if (!rec) continue;
      if (domain && rec.summary.domain !== domain) continue;
      out.push({ ...rec.summary });
    }
    return out;
  }

  public getTask(id: string): BackgroundTaskSummary | null {
    const rec = this.tasks.get(id);
    return rec ? { ...rec.summary } : null;
  }

  public getTaskLogs(id: string, sinceId = 0, tail = 200): LogEntry[] | null {
    const rec = this.tasks.get(id);
    if (!rec) return null;
    return sinceId > 0 ? rec.logs.snapshotSince(sinceId, tail) : rec.logs.snapshot(tail);
  }

  public subscribeTask(
    id: string,
    listener: (event: TaskStreamEvent) => void,
  ): (() => void) | null {
    const rec = this.tasks.get(id);
    if (!rec) return null;
    const unsubLog = rec.logs.subscribe((entry) => {
      listener({ type: "log", entry });
    });
    const onStatus = (task: BackgroundTaskSummary) => listener({ type: "status", task });
    const onDone = (task: BackgroundTaskSummary) => listener({ type: "done", task });
    rec.emitter.on("status", onStatus);
    rec.emitter.on("done", onDone);
    return () => {
      unsubLog();
      rec.emitter.off("status", onStatus);
      rec.emitter.off("done", onDone);
    };
  }

  public startTask<TResult = unknown>(spec: StartTaskSpec<TResult>): {
    readonly task: BackgroundTaskSummary;
    readonly promise: Promise<TResult>;
  } {
    spec.guard?.();

    const existingId = this.activeByDomain.get(spec.domain);
    if (existingId) {
      const existing = this.tasks.get(existingId);
      const err = createHttpError(
        `Another ${spec.domain} task is currently running: ${existing?.summary.action ?? existingId}`,
        409,
        { code: "TASK_CONFLICT", activeTaskId: existingId },
      ) as TaskConflictError;
      throw err;
    }

    const id = `task-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const nowIso = new Date().toISOString();
    const logs = new LogRingBuffer(PER_TASK_LOG_CAPACITY, (raw) => this.sanitize(raw));
    const emitter = new EventEmitter();
    emitter.setMaxListeners(100);
    const abortController = new AbortController();

    const summary: BackgroundTaskSummary = {
      id,
      domain: spec.domain,
      action: spec.action,
      title: spec.title,
      ...(spec.target ? { target: spec.target } : {}),
      status: "running",
      phase: spec.initialPhase ?? "running",
      percent: null,
      cancellable: spec.cancellable ?? false,
      startedAt: nowIso,
      updatedAt: nowIso,
      finishedAt: null,
      exitCode: null,
      error: null,
      logCount: 0,
    };

    this.activeByDomain.set(spec.domain, id);
    this.mirrorSystemLog?.(`[task:${spec.domain}] Started ${spec.action} (${id})`);

    const ctx: TaskRunContext = {
      taskId: id,
      signal: abortController.signal,
      log: (stream, rawLine) => {
        const entry = logs.pushLine(stream, rawLine);
        if (entry) {
          record.summary = {
            ...record.summary,
            logCount: record.summary.logCount + 1,
            updatedAt: entry.timestamp,
          };
        }
      },
      setProgress: (patch) => {
        if (record.summary.status !== "running") return;
        record.summary = {
          ...record.summary,
          ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
          ...(patch.percent !== undefined ? { percent: patch.percent } : {}),
          updatedAt: new Date().toISOString(),
        };
        emitter.emit("status", { ...record.summary });
      },
    };

    let resolveOuter!: (value: TResult) => void;
    let rejectOuter!: (reason?: unknown) => void;
    const completionPromise = new Promise<TResult>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });
    // Prevent unhandled rejection warnings when callers use `async: true` and don't await `promise`.
    completionPromise.catch(() => undefined);

    const record: ManagedTaskRecord = {
      summary,
      logs,
      emitter,
      abortController,
      completionPromise,
    };

    this.tasks.set(id, record);
    this.taskOrder.push(id);
    this.pruneOldTasks();

    void (async () => {
      try {
        const result = await spec.run(ctx);
        const finishedAt = new Date().toISOString();
        const wasAborted = abortController.signal.aborted;
        record.summary = {
          ...record.summary,
          status: wasAborted ? "cancelled" : "succeeded",
          phase: wasAborted ? "cancelled" : "completed",
          percent: wasAborted ? record.summary.percent : 100,
          updatedAt: finishedAt,
          finishedAt,
          exitCode: wasAborted ? 130 : 0,
          error: wasAborted ? "Task was cancelled." : null,
          ...(result !== undefined ? { result } : {}),
        };
        this.activeByDomain.delete(spec.domain);
        this.mirrorSystemLog?.(
          `[task:${spec.domain}] ${wasAborted ? "Cancelled" : "Completed"} ${spec.action} (${id})`,
        );
        emitter.emit("done", { ...record.summary });
        resolveOuter(result);
      } catch (err) {
        const finishedAt = new Date().toISOString();
        const wasAborted = abortController.signal.aborted;
        const rawErr = err instanceof Error ? err.message : String(err);
        const sanitizedErr = this.sanitize(rawErr, MAX_ERROR_SUMMARY_CHARS);
        const statusCode =
          err &&
          typeof err === "object" &&
          "statusCode" in err &&
          typeof (err as { statusCode?: unknown }).statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : undefined;
        const sanitizedErrorObj = createHttpError(sanitizedErr, statusCode ?? 500);
        record.logs.pushLine("stderr", `[error] ${sanitizedErr}`);
        record.summary = {
          ...record.summary,
          status: wasAborted ? "cancelled" : "failed",
          phase: wasAborted ? "cancelled" : "failed",
          updatedAt: finishedAt,
          finishedAt,
          exitCode: wasAborted ? 130 : 1,
          error: sanitizedErr,
          logCount: record.summary.logCount + 1,
        };
        this.activeByDomain.delete(spec.domain);
        this.mirrorSystemLog?.(
          `[task:${spec.domain}] ${wasAborted ? "Cancelled" : "Failed"} ${spec.action} (${id}): ${sanitizedErr.slice(0, 240)}`,
        );
        emitter.emit("done", { ...record.summary });
        rejectOuter(sanitizedErrorObj);
      } finally {
        this.pruneOldTasks();
      }
    })();

    return {
      task: { ...record.summary },
      promise: completionPromise,
    };
  }

  public cancelTask(id: string): BackgroundTaskSummary {
    const rec = this.tasks.get(id);
    if (!rec) {
      throw createHttpError(`Task not found: ${id}`, 404, { code: "TASK_NOT_FOUND" });
    }
    if (rec.summary.status !== "running") {
      throw createHttpError(`Task ${id} is no longer running (${rec.summary.status}).`, 409, {
        code: "TASK_NOT_RUNNING",
      });
    }
    if (!rec.summary.cancellable) {
      throw createHttpError(`Task ${id} (${rec.summary.action}) cannot be safely cancelled.`, 409, {
        code: "TASK_NOT_CANCELLABLE",
      });
    }
    rec.logs.pushLine("system", "[task] Cancellation requested; stopping process group...");
    rec.summary = {
      ...rec.summary,
      phase: "cancelling",
      updatedAt: new Date().toISOString(),
      logCount: rec.summary.logCount + 1,
    };
    rec.emitter.emit("status", { ...rec.summary });
    rec.abortController.abort();
    return { ...rec.summary };
  }

  /**
   * Aborts an in-flight system task (even non-user-cancellable ones like a linked update paused by `supervisor.stop()`)
   * so its outcome settles as `"cancelled"` rather than a false `"succeeded"` toast.
   */
  public abortTaskInternal(id: string, reason = "Task interrupted."): void {
    const rec = this.tasks.get(id);
    if (!rec || rec.summary.status !== "running") return;
    rec.logs.pushLine("system", `[task] ${reason}`);
    rec.summary = {
      ...rec.summary,
      phase: "cancelling",
      updatedAt: new Date().toISOString(),
      logCount: rec.summary.logCount + 1,
    };
    rec.emitter.emit("status", { ...rec.summary });
    rec.abortController.abort();
  }

  /**
   * Aborts all active tasks on graceful gateway shutdown so detached worker child groups exit cleanly.
   */
  public cancelAllOnShutdown(): void {
    for (const id of this.activeByDomain.values()) {
      const rec = this.tasks.get(id);
      if (rec && rec.summary.status === "running") {
        rec.abortController.abort();
      }
    }
  }

  private pruneOldTasks(): void {
    while (this.taskOrder.length > MAX_HISTORY_TASKS) {
      const oldestIdx = this.taskOrder.findIndex((id) => {
        const rec = this.tasks.get(id);
        return rec && rec.summary.status !== "running";
      });
      if (oldestIdx < 0) break;
      const [removedId] = this.taskOrder.splice(oldestIdx, 1);
      if (removedId) {
        this.tasks.delete(removedId);
      }
    }
  }
}
