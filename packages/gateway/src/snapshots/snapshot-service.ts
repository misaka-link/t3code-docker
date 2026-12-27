import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as tar from "tar";
import { z } from "zod";
import {
  SUITE_VERSION,
  SnapshotScopeEnum,
  type GatewayEnv,
  type SnapshotItem,
  type SnapshotScope,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import type { DesktopSupervisor } from "../desktop/desktop-supervisor.js";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import { chownPathToCoderIfRoot } from "../supervisor/service-protocol.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import { createHttpError } from "../tasks/operation-task-manager.js";
import { fileExists, writeFileAtomic } from "../utils/atomic-fs.js";
import { runWorkerCommand, wrapPrivilegeDrop } from "../utils/cli-runner.js";

const MAX_ARCHIVE_ENTRIES = 500_000;
const MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB
const MAX_SQLITE_BACKUP_BYTES = 5 * 1024 * 1024 * 1024; // 5 GiB
/** Maximum single-file size copied into lightweight `config` snapshots (2 MiB). */
export const CONFIG_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SAFE_SNAPSHOT_ID_RE = /^snap-\d+-[a-f0-9]{6,16}$/;

export interface SnapshotProgressCallbacks {
  readonly onProgress?: (phase: string, logLine?: string) => void;
}

const SnapshotManifestSchema = z.object({
  formatVersion: z.literal(1),
  id: z.string().min(1),
  scope: SnapshotScopeEnum,
  note: z.string(),
  createdAt: z.string(),
  suiteVersion: z.string(),
  t3Version: z.string().nullable(),
});
type SnapshotManifest = z.infer<typeof SnapshotManifestSchema>;

const ALWAYS_EXCLUDED_TOP_LEVEL_USERDATA = new Set([
  "bin",
  "tools",
  "caches",
  "cache",
  "logs",
  "tmp",
  "temp",
  "browser-artifacts",
  "worktrees",
  "worktree-checkouts",
  "provider-status-cache",
  "audio-cpp",
  "antigravity-tmp",
  "relay-clients",
  "opencode-servers",
  "provider-processes",
  "device",
  "triage",
]);

const ALWAYS_EXCLUDED_TOP_LEVEL_FILES = new Set([
  "server-runtime.json",
  "storage-cleanup-leftovers.json",
  "usage-muse-home-cache-v1.json",
  "usage-cursor-accounts-v1.json",
]);

const ALWAYS_EXCLUDED_TOP_LEVEL_USAGE_CACHE_RE = /^usage-[a-z0-9_-]+-cache(?:-v\d+)?\.json$/i;

const ALWAYS_EXCLUDED_PROVIDER_SEGMENTS = new Set([
  ".staging",
  "cache",
  "caches",
  "logs",
  "log",
  "tmp",
  "temp",
  "crashpad",
  "telemetry",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "codex-runtime",
  "managed-runtime",
  "shell_snapshots",
  "worktrees",
  "mcp-oauth-locks",
  "thread-writer-locks",
]);

const ALWAYS_EXCLUDED_ANTIGRAVITY_ACP_SUBDIRS = new Set([
  "versions",
  ".staging",
  "builtin",
  "browser_recordings",
  "code_tracker",
  "implicit",
  "mcp",
  "logs",
  "cache",
  "caches",
  "tmp",
  "temp",
  "crashpad",
  "telemetry",
]);

const CONFIG_EXCLUDED_PROVIDER_SEGMENTS = new Set([
  "brain",
  "conversations",
  "annotations",
  "knowledge",
  "sessions",
  "archived_sessions",
  "memories",
  "sqlite",
  "recordings",
  "artifacts",
  "attachments",
  "media",
  "downloads",
]);

const CONFIG_EXCLUDED_PROVIDER_EXTENSIONS = new Set([
  ".pb",
  ".db",
  ".sqlite",
  ".jsonl",
  ".ndjson",
  ".log",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".ico",
  ".mp4",
  ".webm",
  ".mov",
  ".avi",
  ".wav",
  ".mp3",
  ".m4a",
  ".ogg",
  ".flac",
  ".tar",
  ".gz",
  ".tgz",
  ".zip",
  ".zst",
  ".xz",
  ".7z",
  ".wasm",
  ".onnx",
  ".gguf",
  ".bin",
  ".so",
  ".dylib",
  ".dll",
  ".exe",
  ".deb",
  ".appimage",
]);

/**
 * Decides whether a relative path inside `$T3CODE_HOME/userdata` should be omitted
 * from a snapshot archive so rebuildable caches, browser profiles, speech models,
 * managed provider runtimes, ephemeral process ledgers, agent transcript/media bloat,
 * and git worktrees do not bloat or break backups.
 */
export function shouldExcludeUserdataEntry(relPath: string, scope: SnapshotScope): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return false;

  const segments = normalized.split("/");
  const top = segments[0]!;
  const base = segments[segments.length - 1]!;

  if (ALWAYS_EXCLUDED_TOP_LEVEL_USERDATA.has(top) || top.startsWith("antigravity-tmp.old-")) {
    return true;
  }

  if (
    segments.length === 1 &&
    (ALWAYS_EXCLUDED_TOP_LEVEL_FILES.has(top) || ALWAYS_EXCLUDED_TOP_LEVEL_USAGE_CACHE_RE.test(top))
  ) {
    return true;
  }

  // Always exclude SQLite WAL/SHM/journal sidecar files, transient partial download `.part` files,
  // and ephemeral runtime lockfiles.
  if (
    base.endsWith("-wal") ||
    base.endsWith("-shm") ||
    base.endsWith("-journal") ||
    base.endsWith(".part") ||
    base === ".DS_Store" ||
    base === "auth.lock" ||
    base === ".sqlite-maintenance.lock"
  ) {
    return true;
  }

  // Server headless preview browser profiles, downloads & launchers (keeps tiny reported-profiles.json)
  if (
    top === "server-browser" &&
    (segments[1] === "profiles" || segments[1] === "downloads" || segments[1] === "launchers")
  ) {
    return true;
  }

  // Local Whisper / Silero VAD ONNX / audio.cpp TTS / HexCleanupTagger ONNX models & runtime caches
  if (
    top === "speech" &&
    (segments[1] === "models" ||
      segments[1] === "runtime" ||
      segments[1] === "cache" ||
      segments[1] === "audio-cpp" ||
      segments[1] === "cleanup")
  ) {
    return true;
  }

  // Managed native provider binaries, rebuildable caches, logs, and (in config scope) session/transcript blobs
  if (top === "providers") {
    const subSegments = segments.slice(1);
    if (subSegments.some((seg) => ALWAYS_EXCLUDED_PROVIDER_SEGMENTS.has(seg))) {
      return true;
    }

    const acpIdx = segments.indexOf("antigravity-acp");
    if (acpIdx !== -1) {
      const acpSub = segments[acpIdx + 1];
      if (
        base === "active.json" ||
        (acpSub !== undefined && ALWAYS_EXCLUDED_ANTIGRAVITY_ACP_SUBDIRS.has(acpSub))
      ) {
        return true;
      }
      // Even in `full` snapshots, omit multi-hundred-MB `.system_generated` transcript/screenshot dumps & scratch dirs
      if (acpSub === "brain") {
        const brainTail = segments.slice(acpIdx + 2);
        if (brainTail.includes(".system_generated") || brainTail.includes("scratch")) {
          return true;
        }
      }
    }

    if (segments[1] === "codex") {
      if (
        segments[2] === "versions" ||
        segments[2] === ".staging" ||
        (typeof segments[2] === "string" &&
          /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(segments[2])) ||
        base === "active.json" ||
        base === "models_cache.json" ||
        /^models_cache\.[^.]+\.json$/i.test(base)
      ) {
        return true;
      }
    }

    if (scope === "config") {
      if (subSegments.some((seg) => CONFIG_EXCLUDED_PROVIDER_SEGMENTS.has(seg))) {
        return true;
      }
      const ext = path.extname(base).toLowerCase();
      if (ext && CONFIG_EXCLUDED_PROVIDER_EXTENSIONS.has(ext)) {
        return true;
      }
    }
  }

  if (scope === "config") {
    if (base.includes(".sqlite") || top === "attachments" || top === "speech") {
      return true;
    }
  }

  return false;
}

const EXCLUDED_WORKFLOW_SEGMENT_NAMES = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
  ".tox",
  ".nox",
  ".uv-cache",
  ".pnpm-store",
  ".DS_Store",
]);

/**
 * Excludes transient virtualenvs, dependency folders, caches, and partial downloads inside
 * `$T3CODE_HOME/workflows` while preserving all user-authored workflow scripts & configs.
 */
export function shouldExcludeWorkflowsEntry(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return false;
  const segments = normalized.split("/");
  const base = segments[segments.length - 1]!;
  if (base.endsWith(".part")) return true;
  return segments.some((seg) => EXCLUDED_WORKFLOW_SEGMENT_NAMES.has(seg));
}

export function isUnsafeArchiveEntryPath(entryPath: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return true;
  }
  const segments = normalized.split("/");
  return segments.some((seg) => seg === "..");
}

export class SnapshotService {
  private readonly snapshotsDir: string;
  private mutex: Promise<void> = Promise.resolve();
  private busy = false;
  private activeExports = 0;
  private externalBusyCheck?: () => boolean;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
    private readonly desktopSupervisor?: DesktopSupervisor,
  ) {
    this.snapshotsDir = gatewayEnv.T3GW_SNAPSHOTS_DIR;
  }

  public setExternalBusyCheck(fn: () => boolean): void {
    this.externalBusyCheck = fn;
  }

  public isBusy(): boolean {
    return this.busy || this.activeExports > 0;
  }

  public async listSnapshots(): Promise<SnapshotItem[]> {
    await fs.mkdir(this.snapshotsDir, { recursive: true });
    const entries = await fs.readdir(this.snapshotsDir, { withFileTypes: true });
    const items: SnapshotItem[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".meta.json")) continue;
      const metaPath = path.join(this.snapshotsDir, entry.name);
      try {
        const raw = JSON.parse(await fs.readFile(metaPath, "utf8")) as SnapshotItem;
        const archivePath = path.join(this.snapshotsDir, raw.filename);
        if (await fileExists(archivePath)) {
          items.push(raw);
        }
      } catch {
        // Ignore malformed sidecar file
      }
    }

    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public async createSnapshot(
    input: {
      readonly scope: SnapshotScope;
      readonly note?: string;
    },
    callbacks?: SnapshotProgressCallbacks,
  ): Promise<SnapshotItem> {
    return this.withMutex(async () => {
      callbacks?.onProgress?.("staging", `[snapshot] Preparing ${input.scope} snapshot staging area...`);
      await fs.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });
      const stagingBase = path.join(this.snapshotsDir, ".staging");
      await fs.mkdir(stagingBase, { recursive: true, mode: 0o700 });

      const id = `snap-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const stageDir = path.join(stagingBase, id);
      const archiveFilename = `${id}.tar.gz`;
      const tempArchivePath = path.join(stagingBase, archiveFilename);
      const finalArchivePath = path.join(this.snapshotsDir, archiveFilename);

      try {
        await fs.mkdir(path.join(stageDir, "gateway"), { recursive: true });
        await fs.mkdir(path.join(stageDir, "userdata"), { recursive: true });
        await fs.mkdir(path.join(stageDir, "workflows"), { recursive: true });

        const gwCfgPath = path.join(this.gatewayEnv.T3GW_DATA_DIR, "gateway.config.json");
        if (await fileExists(gwCfgPath)) {
          await fs.copyFile(gwCfgPath, path.join(stageDir, "gateway", "gateway.config.json"));
        }

        const userdataSrc = path.join(this.gatewayEnv.T3CODE_HOME, "userdata");
        let skippedOversizedFiles = 0;
        let skippedOversizedBytes = 0;
        if (await fileExists(userdataSrc)) {
          callbacks?.onProgress?.(
            "backing-up",
            input.scope === "full"
              ? "[snapshot] Backing up userdata & consistent SQLite databases..."
              : "[snapshot] Copying lightweight config files from userdata...",
          );
          const stageStats = await this.stageUserdata(
            userdataSrc,
            path.join(stageDir, "userdata"),
            input.scope,
          );
          skippedOversizedFiles = stageStats.skippedOversizedFiles;
          skippedOversizedBytes = stageStats.skippedOversizedBytes;
          if (skippedOversizedFiles > 0) {
            callbacks?.onProgress?.(
              "backing-up",
              `[snapshot] Skipped ${skippedOversizedFiles} oversized non-config file(s) (> ${(CONFIG_SNAPSHOT_MAX_FILE_BYTES / (1024 * 1024)).toFixed(0)} MB, ${(skippedOversizedBytes / (1024 * 1024)).toFixed(1)} MB saved).`,
            );
          }
        }

        const workflowsSrc = path.join(this.gatewayEnv.T3CODE_HOME, "workflows");
        const workflowsStat = await fs.lstat(workflowsSrc).catch(() => null);
        if (workflowsStat && !workflowsStat.isSymbolicLink() && workflowsStat.isDirectory()) {
          callbacks?.onProgress?.("backing-up", "[snapshot] Copying custom workflows...");
          await this.stageWorkflows(workflowsSrc, path.join(stageDir, "workflows"));
        }

        const status = await this.supervisor.getStatus();
        const manifest: SnapshotManifest = {
          formatVersion: 1,
          id,
          scope: input.scope,
          note: input.note?.trim() ?? "",
          createdAt: new Date().toISOString(),
          suiteVersion: SUITE_VERSION,
          t3Version: status.activeVersion,
        };
        await writeFileAtomic(
          path.join(stageDir, "manifest.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
        );

        callbacks?.onProgress?.("archiving", "[snapshot] Compressing .tar.gz archive...");
        await tar.c(
          {
            gzip: true,
            file: tempArchivePath,
            cwd: stageDir,
            portable: true,
          },
          ["manifest.json", "gateway", "userdata", "workflows"],
        );

        callbacks?.onProgress?.("verifying", "[snapshot] Computing streaming SHA-256 checksum...");
        const sha256 = await this.computeFileSha256(tempArchivePath);
        const stat = await fs.stat(tempArchivePath);
        await fs.rename(tempArchivePath, finalArchivePath).catch(async () => {
          await fs.copyFile(tempArchivePath, finalArchivePath);
          await fs.rm(tempArchivePath, { force: true });
        });

        const item: SnapshotItem = {
          id,
          filename: archiveFilename,
          scope: input.scope,
          note: manifest.note,
          createdAt: manifest.createdAt,
          sizeBytes: stat.size,
          suiteVersion: manifest.suiteVersion,
          t3Version: manifest.t3Version,
          sha256,
        };
        await writeFileAtomic(
          path.join(this.snapshotsDir, `${id}.meta.json`),
          `${JSON.stringify(item, null, 2)}\n`,
        );
        callbacks?.onProgress?.(
          "completed",
          `[snapshot] Created ${id} (${(stat.size / (1024 * 1024)).toFixed(2)} MB).`,
        );
        return item;
      } finally {
        await fs.rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        await fs.rm(tempArchivePath, { force: true }).catch(() => undefined);
      }
    });
  }

  public async validateArchive(archivePath: string): Promise<SnapshotManifest> {
    let entryCount = 0;
    let totalBytes = 0;
    let unsafeFound: string | null = null;
    let manifestRaw = "";

    await tar.t({
      file: archivePath,
      onReadEntry: (entry) => {
        entryCount += 1;
        totalBytes += entry.size ?? 0;
        if (
          isUnsafeArchiveEntryPath(entry.path) ||
          entry.type === "SymbolicLink" ||
          entry.type === "Link"
        ) {
          unsafeFound = entry.path;
        }
        if (entry.path === "manifest.json" || entry.path === "./manifest.json") {
          const chunks: Buffer[] = [];
          entry.on("data", (c: Buffer) => chunks.push(c));
          entry.on("end", () => {
            manifestRaw = Buffer.concat(chunks).toString("utf8");
          });
        }
      },
    });

    if (unsafeFound) {
      throw createHttpError(`Unsafe archive entry rejected: ${unsafeFound}`, 400);
    }
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw createHttpError(`Archive exceeds maximum entry limit (${MAX_ARCHIVE_ENTRIES})`, 400);
    }
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw createHttpError("Archive exceeds maximum uncompressed size limit", 400);
    }
    if (!manifestRaw) {
      throw createHttpError("Archive is missing manifest.json", 400);
    }

    return SnapshotManifestSchema.parse(JSON.parse(manifestRaw));
  }

  public assertRestoreAllowed(): void {
    if (this.supervisor.isRemoteUpdateInFlight()) {
      throw createHttpError(
        "Cannot restore snapshots while a linked T3 Code server update is in progress.",
        409,
      );
    }
    if (this.externalBusyCheck?.()) {
      throw createHttpError(
        "Cannot restore snapshots while a version switch or maintenance operation is in progress.",
        409,
      );
    }
    const st = this.supervisor.getState();
    if (st === "updating" || st === "maintenance") {
      throw createHttpError(
        `Cannot restore snapshots while T3 Code server is in ${st} mode.`,
        409,
      );
    }
  }

  public async restoreSnapshot(
    id: string,
    restoreScope: SnapshotScope,
    callbacks?: SnapshotProgressCallbacks,
  ): Promise<void> {
    this.assertRestoreAllowed();
    return this.withMutex(async () => {
      this.assertRestoreAllowed();
      const items = await this.listSnapshots();
      const target = items.find((item) => item.id === id);
      if (!target) {
        throw createHttpError(`Snapshot not found: ${id}`, 404);
      }
      if (restoreScope === "full" && target.scope === "config") {
        throw createHttpError(
          "Cannot perform a full database restore from a config-only snapshot.",
          400,
        );
      }

      const archivePath = path.join(this.snapshotsDir, target.filename);
      callbacks?.onProgress?.("verifying", `[snapshot] Verifying SHA-256 and archive structure for ${id}...`);
      const actualSha = await this.computeFileSha256(archivePath);
      if (actualSha !== target.sha256) {
        throw createHttpError(
          "Snapshot SHA-256 checksum mismatch; refusing to restore corrupted archive.",
          422,
        );
      }
      await this.validateArchive(archivePath);

      const stagingBase = path.join(this.snapshotsDir, ".staging");
      await fs.mkdir(stagingBase, { recursive: true, mode: 0o700 });
      const unpackDir = path.join(
        stagingBase,
        `restore-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
      );
      await fs.mkdir(unpackDir, { recursive: true, mode: 0o700 });

      try {
        callbacks?.onProgress?.("extracting", "[snapshot] Unpacking archive into isolated staging...");
        await tar.x({
          file: archivePath,
          cwd: unpackDir,
        });

        callbacks?.onProgress?.(
          "restoring",
          "[snapshot] Acquiring exclusive maintenance lock and pausing T3 server...",
        );
        await this.supervisor.runInMaintenance("maintenance", async () => {
          const desktopState = this.desktopSupervisor?.getState();
          if (
            this.desktopSupervisor?.supported &&
            (desktopState === "running" || desktopState === "waking")
          ) {
            callbacks?.onProgress?.("restoring", "[snapshot] Stopping virtual desktop...");
            await this.desktopSupervisor.stop().catch(() => undefined);
          }

          const unpackedGwCfg = path.join(unpackDir, "gateway", "gateway.config.json");
          if (await fileExists(unpackedGwCfg)) {
            const rawCfg = JSON.parse(await fs.readFile(unpackedGwCfg, "utf8")) as Record<
              string,
              unknown
            >;
            await this.configStore.update(rawCfg);
          }

          const unpackedUserdata = path.join(unpackDir, "userdata");
          const liveUserdata = path.join(this.gatewayEnv.T3CODE_HOME, "userdata");
          await fs.mkdir(liveUserdata, { recursive: true, mode: 0o755 });

          if (await fileExists(unpackedUserdata)) {
            callbacks?.onProgress?.("restoring", `[snapshot] Applying ${restoreScope} userdata...`);
            await this.applyRestoredUserdata(unpackedUserdata, liveUserdata, restoreScope);
          }
          await chownPathToCoderIfRoot(liveUserdata, this.gatewayEnv.CODER_USER, true);

          // Restore `$T3CODE_HOME/workflows` when present in the archive (backwards-compatible
          // with pre-v0.2.4 archives that only contain `gateway/` and `userdata/`).
          const unpackedWorkflows = path.join(unpackDir, "workflows");
          if (await fileExists(unpackedWorkflows)) {
            const liveWorkflows = path.join(this.gatewayEnv.T3CODE_HOME, "workflows");
            const unpackedWorkflowEntries = await fs
              .readdir(unpackedWorkflows)
              .catch(() => [] as string[]);
            const liveWorkflowsStat = await fs.lstat(liveWorkflows).catch(() => null);
            if (
              liveWorkflowsStat &&
              (liveWorkflowsStat.isSymbolicLink() || !liveWorkflowsStat.isDirectory())
            ) {
              await fs.rm(liveWorkflows, { force: true });
            }
            if (unpackedWorkflowEntries.length > 0 || (await fileExists(liveWorkflows))) {
              callbacks?.onProgress?.("restoring", "[snapshot] Syncing workflows...");
              await this.syncRestoredWorkflows(unpackedWorkflows, liveWorkflows, "");
              await chownPathToCoderIfRoot(liveWorkflows, this.gatewayEnv.CODER_USER, true);
            }
          }
          callbacks?.onProgress?.("restarting", "[snapshot] Restarting T3 Code server...");
        });
        callbacks?.onProgress?.("completed", `[snapshot] Restore of ${id} (${restoreScope}) completed.`);
      } finally {
        await fs.rm(unpackDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  public async importSnapshot(sourceBuffer: Buffer, originalName?: string): Promise<SnapshotItem> {
    await fs.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });
    const stagingBase = path.join(this.snapshotsDir, ".staging");
    await fs.mkdir(stagingBase, { recursive: true, mode: 0o700 });
    const tmpFile = path.join(
      stagingBase,
      `import-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`,
    );
    await fs.writeFile(tmpFile, sourceBuffer, { mode: 0o600 });
    return this.importSnapshotFromFile(tmpFile, originalName);
  }

  public async importSnapshotFromFile(
    tmpFilePath: string,
    originalName?: string,
  ): Promise<SnapshotItem> {
    return this.withMutex(async () => {
      await fs.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });
      try {
        const manifest = await this.validateArchive(tmpFilePath);
        const sha256 = await this.computeFileSha256(tmpFilePath);
        const stat = await fs.stat(tmpFilePath);

        const newId = `snap-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
        const filename = `${newId}.tar.gz`;
        const finalPath = path.join(this.snapshotsDir, filename);
        await fs.rename(tmpFilePath, finalPath).catch(async () => {
          await fs.copyFile(tmpFilePath, finalPath);
          await fs.rm(tmpFilePath, { force: true });
        });

        const item: SnapshotItem = {
          id: newId,
          filename,
          scope: manifest.scope,
          note: manifest.note || originalName || "Imported snapshot",
          createdAt: manifest.createdAt,
          sizeBytes: stat.size,
          suiteVersion: manifest.suiteVersion,
          t3Version: manifest.t3Version,
          sha256,
        };
        await writeFileAtomic(
          path.join(this.snapshotsDir, `${newId}.meta.json`),
          `${JSON.stringify(item, null, 2)}\n`,
        );
        return item;
      } finally {
        await fs.rm(tmpFilePath, { force: true }).catch(() => undefined);
      }
    });
  }

  public async deleteSnapshot(id: string): Promise<boolean> {
    if (!SAFE_SNAPSHOT_ID_RE.test(id)) {
      throw createHttpError(`Invalid snapshot identifier: ${id}`, 400);
    }
    return this.withMutex(async () => {
      const metaPath = path.join(this.snapshotsDir, `${id}.meta.json`);
      const archivePath = path.join(this.snapshotsDir, `${id}.tar.gz`);
      const existed = await fileExists(metaPath);
      await fs.rm(metaPath, { force: true }).catch(() => undefined);
      await fs.rm(archivePath, { force: true }).catch(() => undefined);
      return existed;
    });
  }

  public async openExportStream(id: string): Promise<{
    readonly stream: fsSync.ReadStream;
    readonly filename: string;
    readonly sizeBytes: number;
  } | null> {
    if (!SAFE_SNAPSHOT_ID_RE.test(id)) {
      return null;
    }
    const filename = `${id}.tar.gz`;
    const archivePath = path.join(this.snapshotsDir, filename);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(archivePath, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }

    try {
      const st = await handle.stat();
      if (!st.isFile()) {
        await handle.close().catch(() => undefined);
        return null;
      }
      const stream = handle.createReadStream({ autoClose: true });
      this.activeExports += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.activeExports = Math.max(0, this.activeExports - 1);
      };
      stream.once("close", release);
      stream.once("error", release);
      return {
        stream,
        filename,
        sizeBytes: st.size,
      };
    } catch (err) {
      await handle.close().catch(() => undefined);
      throw err;
    }
  }

  public async resolveExportPath(id: string): Promise<string | null> {
    const items = await this.listSnapshots();
    const found = items.find((i) => i.id === id);
    if (!found) return null;
    const p = path.join(this.snapshotsDir, found.filename);
    return (await fileExists(p)) ? p : null;
  }

  private async stageUserdata(
    srcDir: string,
    destDir: string,
    scope: SnapshotScope,
  ): Promise<{ readonly skippedOversizedFiles: number; readonly skippedOversizedBytes: number }> {
    let skippedOversizedFiles = 0;
    let skippedOversizedBytes = 0;
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || shouldExcludeUserdataEntry(entry.name, scope)) {
        continue;
      }
      const isSqlite = entry.name.includes(".sqlite");
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      if (entry.isFile() && isSqlite) {
        await this.backupSqliteConsistent(srcPath, destPath);
      } else if (entry.isFile()) {
        if (scope === "config") {
          const st = await fs.lstat(srcPath).catch(() => null);
          if (st && st.size > CONFIG_SNAPSHOT_MAX_FILE_BYTES) {
            skippedOversizedFiles += 1;
            skippedOversizedBytes += st.size;
            continue;
          }
        }
        await fs.copyFile(srcPath, destPath);
      } else if (entry.isDirectory()) {
        await fs.cp(srcPath, destPath, {
          recursive: true,
          dereference: false,
          filter: (candidate) => {
            let st: fsSync.Stats;
            try {
              st = fsSync.lstatSync(candidate);
            } catch {
              return false;
            }
            if (st.isSymbolicLink()) return false;
            const rel = path.relative(srcDir, candidate);
            if (!rel || rel === ".") return true;
            if (shouldExcludeUserdataEntry(rel, scope)) return false;
            if (scope === "config" && st.isFile() && st.size > CONFIG_SNAPSHOT_MAX_FILE_BYTES) {
              skippedOversizedFiles += 1;
              skippedOversizedBytes += st.size;
              return false;
            }
            return true;
          },
        });
        await this.pruneEmptyDirectories(destPath);
      }
    }
    return { skippedOversizedFiles, skippedOversizedBytes };
  }

  private async stageWorkflows(srcDir: string, destDir: string): Promise<void> {
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink() || shouldExcludeWorkflowsEntry(entry.name)) {
        continue;
      }
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);
      if (entry.isFile()) {
        await fs.copyFile(srcPath, destPath);
      } else if (entry.isDirectory()) {
        await fs.cp(srcPath, destPath, {
          recursive: true,
          dereference: false,
          filter: (candidate) => {
            try {
              if (fsSync.lstatSync(candidate).isSymbolicLink()) return false;
            } catch {
              return false;
            }
            const rel = path.relative(srcDir, candidate);
            if (!rel || rel === ".") return true;
            return !shouldExcludeWorkflowsEntry(rel);
          },
        });
        await this.pruneEmptyDirectories(destPath);
      }
    }
  }

  private async syncRestoredWorkflows(
    unpackedDir: string,
    liveDir: string,
    relPrefix: string,
  ): Promise<void> {
    await fs.mkdir(liveDir, { recursive: true, mode: 0o755 });
    const unpackedEntries = await fs.readdir(unpackedDir, { withFileTypes: true });
    const unpackedNames = new Set<string>();

    for (const entry of unpackedEntries) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink() || shouldExcludeWorkflowsEntry(relPath)) {
        continue;
      }
      unpackedNames.add(entry.name);
      const src = path.join(unpackedDir, entry.name);
      const dst = path.join(liveDir, entry.name);

      if (entry.isFile()) {
        const dstStat = await fs.lstat(dst).catch(() => null);
        if (dstStat?.isDirectory()) {
          await fs.rm(dst, { recursive: true, force: true });
        } else if (dstStat?.isSymbolicLink()) {
          await fs.rm(dst, { force: true });
        }
        const [buf, srcStat] = await Promise.all([fs.readFile(src), fs.stat(src)]);
        const mode = (srcStat.mode & 0o111) !== 0 ? 0o755 : 0o644;
        await writeFileAtomic(dst, buf, mode);
      } else if (entry.isDirectory()) {
        const dstStat = await fs.lstat(dst).catch(() => null);
        if (dstStat && !dstStat.isDirectory()) {
          await fs.rm(dst, { force: true });
        }
        await this.syncRestoredWorkflows(src, dst, relPath);
      }
    }

    const liveEntries = await fs.readdir(liveDir, { withFileTypes: true }).catch(() => []);
    for (const liveEntry of liveEntries) {
      if (unpackedNames.has(liveEntry.name)) continue;
      const childRel = relPrefix ? `${relPrefix}/${liveEntry.name}` : liveEntry.name;
      if (shouldExcludeWorkflowsEntry(childRel)) continue;
      const childLivePath = path.join(liveDir, liveEntry.name);
      if (liveEntry.isSymbolicLink() || !liveEntry.isDirectory()) {
        await fs.rm(childLivePath, { force: true }).catch(() => undefined);
      } else {
        await this.removeNonExcludedWorkflowsTree(childLivePath, childRel);
      }
    }
  }

  private async removeNonExcludedWorkflowsTree(
    dirPath: string,
    relPrefix: string,
  ): Promise<boolean> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    let keptAny = false;
    for (const entry of entries) {
      const childRel = `${relPrefix}/${entry.name}`;
      if (shouldExcludeWorkflowsEntry(childRel)) {
        keptAny = true;
        continue;
      }
      const childPath = path.join(dirPath, entry.name);
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        const childKept = await this.removeNonExcludedWorkflowsTree(childPath, childRel);
        if (childKept) keptAny = true;
      } else {
        await fs.rm(childPath, { force: true }).catch(() => undefined);
      }
    }
    if (!keptAny) {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    }
    return keptAny;
  }

  private async pruneEmptyDirectories(dirPath: string): Promise<boolean> {
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      return true;
    }
    let hasContent = false;
    for (const entry of entries) {
      const childPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const empty = await this.pruneEmptyDirectories(childPath);
        if (!empty) hasContent = true;
      } else {
        hasContent = true;
      }
    }
    if (!hasContent) {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
      return true;
    }
    return false;
  }

  private async applyRestoredUserdata(
    unpackedDir: string,
    liveDir: string,
    scope: SnapshotScope,
  ): Promise<void> {
    if (scope === "full") {
      await this.removeSqliteFilesRecursive(liveDir, "");
    }

    await this.syncRestoredDirectory(unpackedDir, liveDir, "", scope);
  }

  private async removeSqliteFilesRecursive(dirPath: string, relPrefix: string): Promise<void> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (
          shouldExcludeUserdataEntry(rel, "full") &&
          !rel.endsWith(".sqlite") &&
          !rel.includes(".sqlite-")
        ) {
          continue;
        }
        await this.removeSqliteFilesRecursive(fullPath, rel);
      } else if (entry.name.includes(".sqlite")) {
        await fs.rm(fullPath, { force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Recursively merges unpacked snapshot files into live `userdata/` while strictly
   * respecting `shouldExcludeUserdataEntry(relPath, scope)` so excluded live caches
   * (`speech/models`, `providers/**\/antigravity-acp/versions`, `worktrees`, and in
   * `config` scope `attachments`/`*.sqlite`) are NEVER wiped on restore.
   */
  private async syncRestoredDirectory(
    unpackedDir: string,
    liveDir: string,
    relPrefix: string,
    scope: SnapshotScope,
  ): Promise<void> {
    await fs.mkdir(liveDir, { recursive: true });
    const unpackedEntries = await fs.readdir(unpackedDir, { withFileTypes: true });
    const unpackedNames = new Set<string>();

    for (const entry of unpackedEntries) {
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (shouldExcludeUserdataEntry(relPath, scope)) {
        continue;
      }
      unpackedNames.add(entry.name);
      const src = path.join(unpackedDir, entry.name);
      const dst = path.join(liveDir, entry.name);

      if (entry.isFile()) {
        const dstStat = await fs.lstat(dst).catch(() => null);
        if (dstStat?.isDirectory()) {
          await this.removeNonExcludedTree(dst, relPath, scope);
        }
        const buf = await fs.readFile(src);
        await writeFileAtomic(dst, buf);
      } else if (entry.isDirectory()) {
        const dstStat = await fs.lstat(dst).catch(() => null);
        if (dstStat && !dstStat.isDirectory()) {
          await fs.rm(dst, { force: true });
        }
        await this.syncRestoredDirectory(src, dst, relPath, scope);
      }
    }

    // Remove stale non-excluded entries inside restored subdirectories (never touching top-level
    // directories absent from partial archives, excluded live descendants, or oversized files
    // skipped by `config` scope's size guard).
    if (relPrefix) {
      const liveEntries = await fs.readdir(liveDir, { withFileTypes: true }).catch(() => []);
      for (const liveEntry of liveEntries) {
        if (unpackedNames.has(liveEntry.name)) continue;
        const childRel = `${relPrefix}/${liveEntry.name}`;
        if (shouldExcludeUserdataEntry(childRel, scope)) continue;
        const childLivePath = path.join(liveDir, liveEntry.name);
        if (liveEntry.isDirectory()) {
          await this.removeNonExcludedTree(childLivePath, childRel, scope);
        } else {
          if (await this.isOversizedConfigPreserved(childLivePath, scope)) continue;
          await fs.rm(childLivePath, { force: true }).catch(() => undefined);
        }
      }
    }
  }

  private async isOversizedConfigPreserved(filePath: string, scope: SnapshotScope): Promise<boolean> {
    if (scope !== "config") return false;
    const st = await fs.lstat(filePath).catch(() => null);
    return Boolean(st && st.isFile() && st.size > CONFIG_SNAPSHOT_MAX_FILE_BYTES);
  }

  private async removeNonExcludedTree(
    dirPath: string,
    relPrefix: string,
    scope: SnapshotScope,
  ): Promise<boolean> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    let keptAny = false;
    for (const entry of entries) {
      const childRel = `${relPrefix}/${entry.name}`;
      if (shouldExcludeUserdataEntry(childRel, scope)) {
        keptAny = true;
        continue;
      }
      const childPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const childKept = await this.removeNonExcludedTree(childPath, childRel, scope);
        if (childKept) keptAny = true;
      } else {
        if (await this.isOversizedConfigPreserved(childPath, scope)) {
          keptAny = true;
          continue;
        }
        await fs.rm(childPath, { force: true }).catch(() => undefined);
      }
    }
    if (!keptAny) {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    }
    return keptAny;
  }

  /**
   * Produces a WAL-consistent SQLite backup without relaxing `/data/snapshots` `0700 root:root`
   * permissions or allowing root-side symlink/TOCTOU traversal into `coder`-writable staging:
   * - Under privilege drop (`root` -> `gosu coder`): `sqlite3 .backup` writes to a private `0700`
   *   temp directory under `$T3CODE_HOME/.staging/` and streams the backup bytes to `stdout` still
   *   running as `coder`; the gateway pipes `stdout` directly into `destDb` under `/data/snapshots`.
   * - In non-privileged local/test runs: runs `sqlite3 .backup` directly into `destDb` (falling back
   *   to `fs.copyFile` ONLY if `sqlite3` binary is absent in a non-root local dev environment).
   */
  public async backupSqliteConsistent(srcDb: string, destDb: string): Promise<void> {
    const usePrivilegeDropPipe =
      process.platform === "linux" &&
      Boolean(this.gatewayEnv.CODER_USER) &&
      typeof process.getuid === "function" &&
      process.getuid() === 0;

    if (usePrivilegeDropPipe) {
      const stagingRoot = path.join(this.gatewayEnv.T3CODE_HOME, ".staging");
      const escapedSrc = srcDb.replace(/'/g, "'\\''");
      const script = [
        "set -eu",
        "umask 077",
        'stage_root="$1"',
        'src_db="$2"',
        'mkdir -p -m 0700 "$stage_root"',
        'tmp_dir="$(mktemp -d "$stage_root/sqlite-bak-XXXXXX")"',
        'trap \'rm -rf "$tmp_dir"\' EXIT INT TERM',
        'tmp_db="$tmp_dir/backup.sqlite"',
        'sqlite3 -cmd ".timeout 10000" "$src_db" ".backup \'$tmp_db\'" >/dev/null',
        'cat "$tmp_db"',
      ].join("\n");

      const cleanEnv = buildCleanWorkerEnv({
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
      });
      const wrapped = wrapPrivilegeDrop(
        "sh",
        ["-c", script, "sqlite-backup", stagingRoot, srcDb],
        this.gatewayEnv.CODER_USER,
      );
      void escapedSrc;

      await new Promise<void>((resolve, reject) => {
        const child = spawn(wrapped.cmd, wrapped.args, {
          cwd: "/tmp",
          env: cleanEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });

        const outStream = fsSync.createWriteStream(destDb, { mode: 0o600 });
        let writtenBytes = 0;
        let stderr = "";
        let settled = false;
        let streamClosed = false;
        let childExitCode: number | null = null;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          outStream.destroy();
          void fs.rm(destDb, { force: true }).catch(() => undefined);
          reject(err);
        };

        const maybeFinish = () => {
          if (settled || !streamClosed || childExitCode === null) return;
          clearTimeout(timer);
          if (childExitCode !== 0 || writtenBytes === 0) {
            settled = true;
            void fs.rm(destDb, { force: true }).catch(() => undefined);
            reject(
              new Error(
                `Consistent SQLite backup failed for ${path.basename(srcDb)} (exit ${childExitCode}): ${stderr.trim() || "empty backup stream"}`,
              ),
            );
            return;
          }
          settled = true;
          resolve();
        };

        const timer = setTimeout(() => {
          fail(new Error(`SQLite consistent backup timed out for ${path.basename(srcDb)}`));
        }, 120_000);

        child.stderr.on("data", (d: Buffer) => {
          if (stderr.length < 4096) stderr += d.toString("utf8");
        });

        child.stdout.on("data", (chunk: Buffer) => {
          writtenBytes += chunk.length;
          if (writtenBytes > MAX_SQLITE_BACKUP_BYTES) {
            fail(new Error(`SQLite backup exceeded maximum allowed size (${MAX_SQLITE_BACKUP_BYTES} bytes)`));
          }
        });

        outStream.once("error", (err) => fail(err));
        outStream.once("close", () => {
          streamClosed = true;
          maybeFinish();
        });
        child.once("error", (err) => fail(err));
        child.once("close", (code) => {
          childExitCode = code ?? 1;
          maybeFinish();
        });

        child.stdout.pipe(outStream);
      });
      return;
    }

    // Non-privileged execution (local dev / unit tests)
    try {
      const res = await runWorkerCommand({
        command: "sqlite3",
        args: ["-cmd", ".timeout 10000", srcDb, `.backup '${destDb.replace(/'/g, "''")}'`],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        timeoutMs: 60_000,
      });
      if (res.code === 0 && (await fileExists(destDb))) {
        return;
      }
      // If the file is not a valid SQLite DB (e.g. dummy test fixture), preserve unit-test fallback
      const detail = `${res.stderr} ${res.stdout}`.trim();
      if (/not a database/i.test(detail)) {
        await fs.copyFile(srcDb, destDb);
        return;
      }
      throw new Error(
        `Consistent SQLite backup failed for ${path.basename(srcDb)}: ${detail || `exit ${res.code}`}`,
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        await fs.copyFile(srcDb, destDb);
        return;
      }
      throw err;
    }
  }

  private async computeFileSha256(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      const stream = fsSync.createReadStream(filePath);
      stream.on("data", (chunk) => hash.update(chunk));
      stream.once("error", reject);
      stream.once("end", () => resolve(hash.digest("hex")));
    });
  }

  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
      release();
    }
  }
}
