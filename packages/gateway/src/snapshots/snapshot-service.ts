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
import { chownPathToCoderIfRoot } from "../supervisor/service-protocol.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import { fileExists, writeFileAtomic } from "../utils/atomic-fs.js";
import { runWorkerCommand } from "../utils/cli-runner.js";

const MAX_ARCHIVE_ENTRIES = 500_000;
const MAX_UNCOMPRESSED_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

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
  "tools",
  "caches",
  "logs",
  "browser-artifacts",
  "worktrees",
  "worktree-checkouts",
  "provider-status-cache",
  "audio-cpp",
  "antigravity-tmp",
]);

/**
 * Decides whether a relative path inside `$T3CODE_HOME/userdata` should be omitted
 * from a snapshot archive so rebuildable caches, speech models, managed provider
 * binaries, and git worktrees do not bloat or break backups.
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

  // Always exclude SQLite WAL/SHM/journal sidecar files & transient partial download `.part` files
  if (
    base.endsWith("-wal") ||
    base.endsWith("-shm") ||
    base.endsWith("-journal") ||
    base.endsWith(".part")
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

  // Managed native provider binary caches under userdata/providers/**
  if (top === "providers") {
    if (
      segments.includes("antigravity-acp") &&
      (segments.includes("versions") ||
        segments.includes(".staging") ||
        base === "active.json")
    ) {
      return true;
    }
    if (
      segments[1] === "codex" &&
      (segments[2] === "versions" ||
        segments[2] === ".staging" ||
        (typeof segments[2] === "string" &&
          /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(segments[2])) ||
        base === "active.json")
    ) {
      return true;
    }
    if (segments.includes("codex-runtime") || segments.includes("managed-runtime")) {
      return true;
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

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly supervisor: T3ProcessSupervisor,
    private readonly desktopSupervisor?: DesktopSupervisor,
  ) {
    this.snapshotsDir = gatewayEnv.T3GW_SNAPSHOTS_DIR;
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

  public async createSnapshot(input: {
    readonly scope: SnapshotScope;
    readonly note?: string;
  }): Promise<SnapshotItem> {
    return this.withMutex(async () => {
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
        if (await fileExists(userdataSrc)) {
          await this.stageUserdata(userdataSrc, path.join(stageDir, "userdata"), input.scope);
        }

        const workflowsSrc = path.join(this.gatewayEnv.T3CODE_HOME, "workflows");
        const workflowsStat = await fs.lstat(workflowsSrc).catch(() => null);
        if (workflowsStat && !workflowsStat.isSymbolicLink() && workflowsStat.isDirectory()) {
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

        await tar.c(
          {
            gzip: true,
            file: tempArchivePath,
            cwd: stageDir,
            portable: true,
          },
          ["manifest.json", "gateway", "userdata", "workflows"],
        );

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
      throw new Error(`Unsafe archive entry rejected: ${unsafeFound}`);
    }
    if (entryCount > MAX_ARCHIVE_ENTRIES) {
      throw new Error(`Archive exceeds maximum entry limit (${MAX_ARCHIVE_ENTRIES})`);
    }
    if (totalBytes > MAX_UNCOMPRESSED_BYTES) {
      throw new Error("Archive exceeds maximum uncompressed size limit");
    }
    if (!manifestRaw) {
      throw new Error("Archive is missing manifest.json");
    }

    return SnapshotManifestSchema.parse(JSON.parse(manifestRaw));
  }

  public async restoreSnapshot(id: string, restoreScope: SnapshotScope): Promise<void> {
    if (this.supervisor.isRemoteUpdateInFlight()) {
      const err = new Error(
        "Cannot restore snapshots while a linked T3 Code server update is in progress.",
      ) as Error & { statusCode?: number };
      err.statusCode = 409;
      throw err;
    }
    return this.withMutex(async () => {
      if (this.supervisor.isRemoteUpdateInFlight()) {
        const err = new Error(
          "Cannot restore snapshots while a linked T3 Code server update is in progress.",
        ) as Error & { statusCode?: number };
        err.statusCode = 409;
        throw err;
      }
      const items = await this.listSnapshots();
      const target = items.find((item) => item.id === id);
      if (!target) {
        throw new Error(`Snapshot not found: ${id}`);
      }
      if (restoreScope === "full" && target.scope === "config") {
        throw new Error("Cannot perform a full database restore from a config-only snapshot.");
      }

      const archivePath = path.join(this.snapshotsDir, target.filename);
      const actualSha = await this.computeFileSha256(archivePath);
      if (actualSha !== target.sha256) {
        throw new Error("Snapshot SHA-256 checksum mismatch; refusing to restore corrupted archive.");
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
        await tar.x({
          file: archivePath,
          cwd: unpackDir,
        });

        await this.supervisor.runInMaintenance("maintenance", async () => {
          const desktopState = this.desktopSupervisor?.getState();
          if (
            this.desktopSupervisor?.supported &&
            (desktopState === "running" || desktopState === "waking")
          ) {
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
              await this.syncRestoredWorkflows(unpackedWorkflows, liveWorkflows, "");
              await chownPathToCoderIfRoot(liveWorkflows, this.gatewayEnv.CODER_USER, true);
            }
          }
        });
      } finally {
        await fs.rm(unpackDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });
  }

  public async importSnapshot(sourceBuffer: Buffer, originalName?: string): Promise<SnapshotItem> {
    return this.withMutex(async () => {
      await fs.mkdir(this.snapshotsDir, { recursive: true, mode: 0o700 });
      const stagingBase = path.join(this.snapshotsDir, ".staging");
      await fs.mkdir(stagingBase, { recursive: true, mode: 0o700 });
      const tmpFile = path.join(
        stagingBase,
        `import-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`,
      );

      try {
        await fs.writeFile(tmpFile, sourceBuffer);
        const manifest = await this.validateArchive(tmpFile);
        const sha256 = await this.computeFileSha256(tmpFile);
        const stat = await fs.stat(tmpFile);

        const newId = `snap-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
        const filename = `${newId}.tar.gz`;
        const finalPath = path.join(this.snapshotsDir, filename);
        await fs.rename(tmpFile, finalPath).catch(async () => {
          await fs.copyFile(tmpFile, finalPath);
          await fs.rm(tmpFile, { force: true });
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
        await fs.rm(tmpFile, { force: true }).catch(() => undefined);
      }
    });
  }

  public async deleteSnapshot(id: string): Promise<boolean> {
    const metaPath = path.join(this.snapshotsDir, `${id}.meta.json`);
    const archivePath = path.join(this.snapshotsDir, `${id}.tar.gz`);
    const existed = await fileExists(metaPath);
    await fs.rm(metaPath, { force: true }).catch(() => undefined);
    await fs.rm(archivePath, { force: true }).catch(() => undefined);
    return existed;
  }

  public async resolveExportPath(id: string): Promise<string | null> {
    const items = await this.listSnapshots();
    const found = items.find((i) => i.id === id);
    if (!found) return null;
    const p = path.join(this.snapshotsDir, found.filename);
    return (await fileExists(p)) ? p : null;
  }

  private async stageUserdata(srcDir: string, destDir: string, scope: SnapshotScope): Promise<void> {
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
            return !shouldExcludeUserdataEntry(rel, scope);
          },
        });
        await this.pruneEmptyDirectories(destPath);
      }
    }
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
    // directories absent from partial archives or any excluded live descendants).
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
          await fs.rm(childLivePath, { force: true }).catch(() => undefined);
        }
      }
    }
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
        await fs.rm(childPath, { force: true }).catch(() => undefined);
      }
    }
    if (!keptAny) {
      await fs.rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
    }
    return keptAny;
  }

  private async backupSqliteConsistent(srcDb: string, destDb: string): Promise<void> {
    const res = await runWorkerCommand({
      command: "sqlite3",
      args: [srcDb, `.backup '${destDb.replace(/'/g, "''")}'`],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      timeoutMs: 60_000,
    }).catch(() => ({ code: 1, stdout: "", stderr: "" }));

    if (res.code !== 0 || !(await fileExists(destDb))) {
      await fs.copyFile(srcDb, destDb);
    }
  }

  private async computeFileSha256(filePath: string): Promise<string> {
    const buf = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(buf).digest("hex");
  }

  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.mutex;
    let release!: () => void;
    this.mutex = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}
