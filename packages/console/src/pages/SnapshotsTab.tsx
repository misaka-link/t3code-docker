import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Archive, Download, Loader2, RotateCcw, Trash2, Upload } from "lucide-react";
import { GATEWAY_API_PREFIX, type SnapshotItem, type SnapshotScope } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button, Input, Select } from "../components/ui";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SnapshotsTab(props: {
  readonly onRefreshStatus?: () => Promise<void>;
  readonly onRefreshBootstrap?: () => Promise<void>;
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

  const [items, setItems] = useState<SnapshotItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<SnapshotScope>("full");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const lastActionKindRef = useRef<"create" | "restore" | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await gatewayApi.getSnapshots();
      setItems(res.snapshots);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    } finally {
      setLoading(false);
    }
  }, [t.common.error]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (completedRevision.snapshot > 0) {
      void load();
      if (lastActionKindRef.current === "restore") {
        lastActionKindRef.current = null;
        void props.onRefreshBootstrap?.();
        void props.onRefreshStatus?.();
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completedRevision.snapshot]);

  const runningSnapTask = getRunningTaskForDomain("snapshot");
  const isBusy = submitting !== null || Boolean(runningSnapTask);

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    if (isBusy) return;
    setSubmitting("create");
    setError(null);
    lastActionKindRef.current = "create";
    try {
      const res = await gatewayApi.createSnapshotAsync(scope, note);
      setNote("");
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
      setSubmitting(null);
    }
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || isBusy) return;
    setSubmitting("import");
    setUploadPercent(0);
    setError(null);
    try {
      await gatewayApi.importSnapshot(file, (pct) => setUploadPercent(pct));
      await load();
      showToast({ tone: "success", title: t.snapshots.importedNotice });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setSubmitting(null);
      setUploadPercent(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const handleRestore = async (id: string, targetScope: SnapshotScope) => {
    if (isBusy) return;
    const ok = await confirm({
      title:
        targetScope === "full"
          ? t.snapshots.confirmRestoreFullTitle
          : t.snapshots.confirmRestoreConfigTitle,
      description:
        targetScope === "full"
          ? t.snapshots.confirmRestoreFullDesc
          : t.snapshots.confirmRestoreConfigDesc,
      confirmLabel:
        targetScope === "full" ? t.snapshots.restoreFullBtn : t.snapshots.restoreConfigBtn,
      tone: targetScope === "full" ? "danger" : "primary",
    });
    if (!ok) return;

    setSubmitting(`restore:${id}:${targetScope}`);
    setError(null);
    lastActionKindRef.current = "restore";
    try {
      const res = await gatewayApi.restoreSnapshotAsync(id, targetScope);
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
      setSubmitting(null);
    }
  };

  const handleDelete = async (id: string) => {
    if (isBusy) return;
    const ok = await confirm({
      title: t.snapshots.confirmDeleteTitle.replace("{id}", id),
      description: t.snapshots.confirmDeleteDesc,
      confirmLabel: t.common.delete,
      tone: "danger",
    });
    if (!ok) return;

    setSubmitting(`delete:${id}`);
    setError(null);
    try {
      await gatewayApi.deleteSnapshot(id);
      await load();
      showToast({ tone: "success", title: t.snapshots.deletedNotice });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setSubmitting(null);
    }
  };

  const isCreating =
    submitting === "create" ||
    (runningSnapTask?.target?.action === "create");

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{t.snapshots.title}</h2>
          <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.snapshots.subtitle}</p>
        </div>

        <div>
          <input
            ref={fileRef}
            type="file"
            accept=".tar.gz,.tgz"
            className="hidden"
            onChange={(e) => void handleImportFile(e)}
          />
          <Button size="sm" disabled={isBusy} onClick={() => fileRef.current?.click()}>
            {submitting === "import" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Upload className="h-3.5 w-3.5" />
            )}
            <span>
              {submitting === "import" ? t.snapshots.importingBtn : t.snapshots.importBtn}
            </span>
          </Button>
        </div>
      </div>

      {uploadPercent !== null && (
        <section className="t3-card p-4 space-y-2 border border-blue-500/30 bg-blue-500/5">
          <div className="flex items-center justify-between text-xs">
            <span className="inline-flex items-center gap-2 font-medium">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
              {t.snapshots.importProgressLabel}
            </span>
            <span className="font-mono text-[11px] text-[var(--muted-foreground)]">
              {uploadPercent}%
            </span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--border)]">
            <div
              className="h-full rounded-full bg-blue-500 transition-all duration-200"
              style={{ width: `${Math.max(4, uploadPercent)}%` }}
            />
          </div>
        </section>
      )}

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
          {error}
        </div>
      )}

      <form onSubmit={handleCreate} className="t3-card p-5 space-y-3.5">
        <h3 className="text-sm font-semibold">{t.snapshots.createTitle}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Select
            aria-label={t.snapshots.createTitle}
            disabled={isBusy}
            value={scope}
            onChange={(e) => setScope(e.target.value as SnapshotScope)}
          >
            <option value="full">{t.snapshots.scopeFull}</option>
            <option value="config">{t.snapshots.scopeConfig}</option>
          </Select>
          <Input
            disabled={isBusy}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={t.snapshots.notePlaceholder}
          />
        </div>
        <Button type="submit" variant="primary" size="sm" disabled={isBusy}>
          {isCreating ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <Archive className="h-3.5 w-3.5" />
          )}
          <span>{isCreating ? t.snapshots.creatingBtn : t.snapshots.createBtn}</span>
        </Button>
      </form>

      <section className="t3-card p-5 space-y-3">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
          {t.snapshots.listTitle}
        </h3>
        {loading ? (
          <div className="py-4 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{t.common.loading}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="text-xs text-[var(--muted-foreground)] py-2">{t.snapshots.emptyList}</div>
        ) : (
          <div className="divide-y divide-[var(--border)]">
            {items.map((item) => {
              const restoringConfig =
                submitting === `restore:${item.id}:config` ||
                (runningSnapTask?.action === "snapshot:restore:config" &&
                  runningSnapTask.target?.id === item.id);
              const restoringFull =
                submitting === `restore:${item.id}:full` ||
                (runningSnapTask?.action === "snapshot:restore:full" &&
                  runningSnapTask.target?.id === item.id);
              const deletingThis = submitting === `delete:${item.id}`;

              return (
                <div
                  key={item.id}
                  className="py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-mono font-semibold">{item.id}</span>
                      <Badge tone={item.scope === "full" ? "info" : "neutral"}>{item.scope}</Badge>
                      <span className="text-[11px] font-mono text-[var(--muted-foreground)]">
                        {formatBytes(item.sizeBytes)}
                      </span>
                    </div>
                    <div className="text-[11px] text-[var(--muted-foreground)]">
                      {new Date(item.createdAt).toLocaleString()} {item.note ? `· ${item.note}` : ""}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <a
                      href={`${GATEWAY_API_PREFIX}/snapshots/${encodeURIComponent(item.id)}/export`}
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-[var(--control-radius)] bg-[var(--muted)] border border-[var(--border)] text-xs hover:bg-[var(--sidebar-row-hover)]"
                    >
                      <Download className="h-3 w-3" />
                      {t.snapshots.exportBtn}
                    </a>
                    <Button
                      size="sm"
                      disabled={isBusy}
                      onClick={() => void handleRestore(item.id, "config")}
                    >
                      {restoringConfig ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3 w-3" />
                      )}
                      <span>
                        {restoringConfig ? t.snapshots.restoringBtn : t.snapshots.restoreConfigBtn}
                      </span>
                    </Button>
                    {item.scope === "full" && (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={isBusy}
                        onClick={() => void handleRestore(item.id, "full")}
                      >
                        {restoringFull && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>
                          {restoringFull ? t.snapshots.restoringBtn : t.snapshots.restoreFullBtn}
                        </span>
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="danger"
                      aria-label={`${t.snapshots.deleteSnapshotAria} ${item.id}`}
                      title={t.snapshots.deleteSnapshotAria}
                      disabled={isBusy}
                      onClick={() => void handleDelete(item.id)}
                    >
                      {deletingThis ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Trash2 className="h-3 w-3" />
                      )}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
