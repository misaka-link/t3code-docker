import { spawn } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
  DISK_CLEANUP_AUTO_SAFE_CATEGORIES,
  DiskCleanupRunRequestSchema,
  DiskCleanupScanOptionsSchema,
  type DiskCleanupCategoryId,
  type DiskCleanupCategoryReport,
  type DiskCleanupCategoryResult,
  type DiskCleanupGroup,
  type DiskCleanupReportResponse,
  type DiskCleanupRisk,
  type DiskCleanupRunRequest,
  type DiskCleanupRunResult,
  type DiskCleanupSampleItem,
  type DiskCleanupScanOptions,
  type DiskDirectoryBreakdown,
  type DiskVolumeUsage,
  type GatewayEnv,
} from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import type { DesktopSupervisor } from "../desktop/desktop-supervisor.js";
import type { SnapshotService } from "../snapshots/snapshot-service.js";
import {
  compareExactServiceVersions,
  isExactServiceVersion,
} from "../supervisor/service-protocol.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import { createHttpError, type OperationTaskManager } from "../tasks/operation-task-manager.js";
import type { VersionHubService } from "../versions/version-hub.js";

const MAX_WALK_ENTRIES = 250_000;
const MAX_ACTIVITY_WALK_ENTRIES = 10_000;
const WALK_YIELD_EVERY = 500;
const MAX_SAMPLES_PER_CATEGORY = 15;
const MAX_ERRORS_PER_CATEGORY = 50;
const MAX_LOGGED_FAILURE_LINES = 20;
const MAX_ACTIVE_JSON_BYTES = 64 * 1024;
const MAX_PROC_FDS_PER_PID = 512;
const GOSU_REMOVE_TIMEOUT_MS = 120_000;
const GOSU_KILL_GRACE_MS = 2_000;

const TEN_MINUTES_MS = 10 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;

const AUTO_CLEANUP_INITIAL_DELAY_MS = 5 * 60_000;
const AUTO_CLEANUP_CHECK_INTERVAL_MS = 60 * 60_000;

const KEYRING_DIR_RE = /^keyring-[A-Za-z0-9_-]+$/;
const CODEX_TMP_BACKUP_RE = /^plugins-(?:backup|clone)-.+/;
const ROTATED_TRACE_LOG_RE = /^server\.trace\.ndjson\.(\d+)$/;
const PROVIDER_EVENT_LOG_RE = /^events\..+\.log(?:\.\d+)?$/;
const ACP_LOG_RE = /^acp-.+\.log$/;
const VERSIONED_SUBDIR_RE = /^(?:v|[a-z][a-z0-9_-]*-)?\d+(?:[._-]\d+)*(?:-[A-Za-z0-9.-]+)?$/i;

const PKG_CACHE_DIRECT_REL_PATHS: readonly string[] = [
  ".npm/_cacache",
  ".npm/_npx",
  ".npm/_logs",
  ".cache/mise",
  ".cache/pnpm",
  ".cache/uv",
  ".cache/pip",
  ".cache/go-build",
  ".cache/yarn",
  ".cache/bun",
];

const V8_ALWAYS_CACHE_REL_PATHS: readonly string[] = [
  ".cache/t3code/compile-cache",
  ".cache/chromium-headless",
];

const V8_DESKTOP_ONLY_CACHE_REL_PATHS: readonly string[] = [
  ".cache/t3-chromium",
  ".cache/mesa_shader_cache",
  ".cache/mesa_shader_cache_db",
];

export interface ActiveProcessEvidence {
  readonly activePaths: ReadonlySet<string>;
  readonly activeCmdlineStrings: readonly string[];
}

export interface DiskCleanupServiceHooks {
  readonly now?: () => number;
  readonly getActiveProcessEvidence?: () => Promise<ActiveProcessEvidence>;
  readonly getActiveUnixSockets?: () => Promise<ReadonlySet<string> | null>;
  readonly xdgRuntimeDir?: string;
  readonly maxWalkEntries?: number;
}

export interface DiskCleanupServiceDeps extends DiskCleanupServiceHooks {
  readonly gatewayEnv: GatewayEnv;
  readonly configStore: ConfigStore;
  readonly supervisor: Pick<T3ProcessSupervisor, "isRemoteUpdateInFlight">;
  readonly snapshotService: Pick<SnapshotService, "listSnapshots" | "deleteSnapshot" | "isBusy">;
  readonly versionHub: Pick<VersionHubService, "isBusy"> &
    Partial<Pick<VersionHubService, "isBackgroundPrestaging">>;
  readonly desktopSupervisor: Pick<DesktopSupervisor, "getState">;
  readonly taskManager?: OperationTaskManager;
}

export interface DiskCleanupRunCallbacks {
  readonly onProgress?: (phase: string, percent?: number | null, logLine?: string) => void;
  readonly onLog?: (stream: "stdout" | "stderr" | "system", line: string) => void;
  readonly signal?: AbortSignal;
}

export interface AutoCleanupLoopOptions {
  readonly shouldRun: () => boolean;
  readonly log?: (line: string) => void;
  readonly initialDelayMs?: number;
  readonly checkIntervalMs?: number;
}

interface CleanupCandidate {
  readonly path: string;
  readonly allowedRoot: string;
  readonly sizeBytes: number;
  readonly mtimeIso: string | null;
  readonly snapshotId?: string;
  readonly desktopOnly?: boolean;
  readonly runtimeStaging?: boolean;
}

interface ScannedCategoryData {
  readonly report: DiskCleanupCategoryReport;
  readonly candidates: readonly CleanupCandidate[];
}

interface ContainedEntry {
  readonly canonicalPath: string;
  readonly realRoot: string;
  readonly stat: fsSync.Stats;
}

interface TreeMeasureResult {
  readonly sizeBytes: number;
  readonly maxMtimeMs: number;
  readonly entriesVisited: number;
  readonly truncated: boolean;
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function formatBytesMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isStrictlyInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function stringReferencesPath(haystack: string, needlePath: string): boolean {
  if (!needlePath) return false;
  let startIdx = 0;
  while (startIdx < haystack.length) {
    const idx = haystack.indexOf(needlePath, startIdx);
    if (idx === -1) return false;
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const after = haystack[idx + needlePath.length];
    const beforeOk =
      before === undefined || before === "=" || before === ":" || /\s|['"]/.test(before);
    const afterOk =
      after === undefined || after === "/" || after === path.sep || /\s|['":,]/.test(after);
    if (beforeOk && afterOk) return true;
    startIdx = idx + 1;
  }
  return false;
}

function tokenReferencesId(token: string, id: string): boolean {
  if (!id) return false;
  let startIdx = 0;
  while (startIdx < token.length) {
    const idx = token.indexOf(id, startIdx);
    if (idx === -1) return false;
    const before = idx > 0 ? token[idx - 1] : undefined;
    const after = token[idx + id.length];
    const beforeOk = before === undefined || !/[A-Za-z0-9_-]/.test(before);
    const afterOk = after === undefined || !/[A-Za-z0-9_-]/.test(after);
    if (beforeOk && afterOk) return true;
    startIdx = idx + 1;
  }
  return false;
}

function isDirReferencedByProcesses(
  dirPaths: readonly string[],
  evidence: ActiveProcessEvidence,
): boolean {
  for (const rawDir of dirPaths) {
    if (!rawDir) continue;
    const dir = path.resolve(rawDir);
    const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    for (const rawActivePath of evidence.activePaths) {
      if (!rawActivePath) continue;
      const activePath = path.resolve(rawActivePath);
      if (activePath === dir || activePath.startsWith(prefix)) {
        return true;
      }
    }
    for (const token of evidence.activeCmdlineStrings) {
      if (token === dir || token.startsWith(prefix) || stringReferencesPath(token, dir)) {
        return true;
      }
    }
  }
  return false;
}

function isFileReferencedByActivePaths(
  filePaths: readonly string[],
  evidence: ActiveProcessEvidence,
): boolean {
  if (evidence.activePaths.size === 0) return false;
  const targets = new Set(filePaths.filter(Boolean).map((p) => path.resolve(p)));
  for (const rawActive of evidence.activePaths) {
    if (!rawActive) continue;
    if (targets.has(path.resolve(rawActive))) {
      return true;
    }
  }
  return false;
}

function isDirProtectedByUnixSockets(
  dirPaths: readonly string[],
  activeSockets: ReadonlySet<string>,
): boolean {
  if (activeSockets.size === 0) return false;
  for (const rawDir of dirPaths) {
    if (!rawDir) continue;
    const dir = path.resolve(rawDir);
    const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
    const controlPath = path.join(dir, "control");
    for (const rawSock of activeSockets) {
      if (!rawSock) continue;
      const sock = path.resolve(rawSock);
      if (sock === controlPath || sock.startsWith(prefix)) {
        return true;
      }
    }
  }
  return false;
}

function compareDotNumericDesc(
  a: { readonly name: string; readonly mtimeMs: number },
  b: { readonly name: string; readonly mtimeMs: number },
): number {
  const parseParts = (raw: string): number[] | null => {
    const stripped = raw.startsWith("v") || raw.startsWith("V") ? raw.slice(1) : raw;
    const platformMatch = /^[a-z][a-z0-9_]*-(\d+(?:\.\d+)*)(?:[-+].*)?$/i.exec(stripped);
    const core = platformMatch
      ? platformMatch[1]!
      : (stripped.split(/[-+]/, 1)[0] ?? "");
    if (!/^\d+(?:\.\d+)*$/.test(core)) return null;
    return core.split(".").map((segment) => Number.parseInt(segment, 10));
  };

  const partsA = parseParts(a.name);
  const partsB = parseParts(b.name);
  if (partsA && partsB) {
    const len = Math.max(partsA.length, partsB.length);
    for (let i = 0; i < len; i += 1) {
      const va = partsA[i] ?? 0;
      const vb = partsB[i] ?? 0;
      if (va !== vb) return vb - va;
    }
  } else if (partsA && !partsB) {
    return -1;
  } else if (!partsA && partsB) {
    return 1;
  }

  if (a.mtimeMs !== b.mtimeMs) {
    return b.mtimeMs - a.mtimeMs;
  }
  return b.name.localeCompare(a.name);
}

function compareToolSemverDesc(
  a: { readonly name: string; readonly mtimeMs: number },
  b: { readonly name: string; readonly mtimeMs: number },
): number {
  const normA = a.name.startsWith("v") ? a.name.slice(1) : a.name;
  const normB = b.name.startsWith("v") ? b.name.slice(1) : b.name;
  if (isExactServiceVersion(normA) && isExactServiceVersion(normB)) {
    const cmp = compareExactServiceVersions(normB, normA);
    if (cmp !== 0) return cmp;
    if (a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return b.name.localeCompare(a.name);
  }
  return compareDotNumericDesc(a, b);
}

async function readJsonFileNoFollowBounded(
  filePath: string,
  maxBytes = MAX_ACTIVE_JSON_BYTES,
): Promise<unknown | null> {
  let handle: fs.FileHandle | undefined;
  try {
    const flags =
      fsSync.constants.O_RDONLY |
      (typeof fsSync.constants.O_NOFOLLOW === "number" ? fsSync.constants.O_NOFOLLOW : 0) |
      (typeof fsSync.constants.O_NONBLOCK === "number" ? fsSync.constants.O_NONBLOCK : 0);
    handle = await fs.open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) {
      return null;
    }
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const { bytesRead } = await handle.read(buf, offset, st.size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return JSON.parse(buf.subarray(0, offset).toString("utf8")) as unknown;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export async function collectActiveProcessEvidence(): Promise<ActiveProcessEvidence> {
  const activePaths = new Set<string>();
  const activeCmdlineStrings: string[] = [];

  if (process.platform !== "linux") {
    return { activePaths, activeCmdlineStrings };
  }

  let procEntries: string[];
  try {
    procEntries = await fs.readdir("/proc");
  } catch {
    return { activePaths, activeCmdlineStrings };
  }

  let processed = 0;
  for (const name of procEntries) {
    if (!/^\d+$/.test(name)) continue;
    processed += 1;
    if (processed % WALK_YIELD_EVERY === 0) {
      await yieldEventLoop();
    }

    const exeLink = await fs.readlink(`/proc/${name}/exe`).catch(() => null);
    if (exeLink) {
      const cleaned = exeLink.endsWith(" (deleted)")
        ? exeLink.slice(0, -" (deleted)".length)
        : exeLink;
      if (cleaned.startsWith("/")) {
        activePaths.add(path.resolve(cleaned));
      }
    }

    const cmdlineRaw = await fs.readFile(`/proc/${name}/cmdline`, "utf8").catch(() => null);
    if (cmdlineRaw) {
      const tokens = cmdlineRaw.split("\0").filter((t) => t.length > 0);
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        activeCmdlineStrings.push(tok);
        if (i === 0 && tok.startsWith("/")) {
          activePaths.add(path.resolve(tok));
        }
        if (tok === "--log-file" && i + 1 < tokens.length) {
          const nextTok = tokens[i + 1]!;
          if (nextTok.startsWith("/")) {
            activePaths.add(path.resolve(nextTok));
          }
        } else if (tok.startsWith("--log-file=")) {
          const logVal = tok.slice("--log-file=".length);
          if (logVal.startsWith("/")) {
            activePaths.add(path.resolve(logVal));
          }
        }
      }
    }

    // Inspect open file descriptors (bounded per PID) so live open logs/files are never unlinked.
    const fdEntries = await fs.readdir(`/proc/${name}/fd`).catch(() => null);
    if (fdEntries) {
      const fdLimit = Math.min(fdEntries.length, MAX_PROC_FDS_PER_PID);
      for (let i = 0; i < fdLimit; i += 1) {
        const fdName = fdEntries[i]!;
        const fdTarget = await fs.readlink(`/proc/${name}/fd/${fdName}`).catch(() => null);
        if (!fdTarget) continue;
        if (
          !fdTarget.startsWith("/") ||
          fdTarget.startsWith("/dev/") ||
          fdTarget.startsWith("/proc/") ||
          fdTarget.startsWith("/sys/") ||
          fdTarget.startsWith("socket:") ||
          fdTarget.startsWith("pipe:") ||
          fdTarget.startsWith("anon_inode:")
        ) {
          continue;
        }
        const cleaned = fdTarget.endsWith(" (deleted)")
          ? fdTarget.slice(0, -" (deleted)".length)
          : fdTarget;
        if (cleaned.startsWith("/")) {
          activePaths.add(path.resolve(cleaned));
        }
      }
    }
  }

  return { activePaths, activeCmdlineStrings };
}

export async function collectActiveUnixSockets(): Promise<ReadonlySet<string> | null> {
  const sockets = new Set<string>();
  if (process.platform !== "linux") {
    return sockets;
  }

  let content: string;
  try {
    content = await fs.readFile("/proc/net/unix", "utf8");
  } catch {
    return null;
  }

  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const match = /^\S+:\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(.+)$/.exec(line);
    const rawPath = match?.[1]?.trim();
    if (rawPath && rawPath.startsWith("/")) {
      sockets.add(path.resolve(rawPath));
    }
  }

  return sockets;
}

async function measurePathTree(
  startPath: string,
  maxEntries = MAX_WALK_ENTRIES,
): Promise<TreeMeasureResult> {
  const seenInodes = new Set<string>();
  let sizeBytes = 0;
  let maxMtimeMs = 0;
  let entriesVisited = 0;
  let truncated = false;

  let rootStat: fsSync.Stats;
  try {
    rootStat = await fs.lstat(startPath);
  } catch {
    return { sizeBytes: 0, maxMtimeMs: 0, entriesVisited: 0, truncated: false };
  }

  maxMtimeMs = rootStat.mtimeMs;
  entriesVisited = 1;

  if (rootStat.isSymbolicLink()) {
    return { sizeBytes: 0, maxMtimeMs, entriesVisited, truncated: false };
  }
  if (rootStat.isFile()) {
    return {
      sizeBytes: Math.max(0, rootStat.size),
      maxMtimeMs,
      entriesVisited,
      truncated: false,
    };
  }
  if (!rootStat.isDirectory()) {
    return { sizeBytes: 0, maxMtimeMs, entriesVisited, truncated: false };
  }

  const stack: string[] = [startPath];
  while (stack.length > 0) {
    const currentDir = stack.pop()!;
    let names: string[];
    try {
      names = await fs.readdir(currentDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        truncated = true;
      }
      continue;
    }

    for (const name of names) {
      if (entriesVisited >= maxEntries) {
        truncated = true;
        return { sizeBytes, maxMtimeMs, entriesVisited, truncated };
      }
      entriesVisited += 1;
      if (entriesVisited % WALK_YIELD_EVERY === 0) {
        await yieldEventLoop();
      }

      const childPath = path.join(currentDir, name);
      let st: fsSync.Stats;
      try {
        st = await fs.lstat(childPath);
      } catch {
        continue;
      }

      if (st.mtimeMs > maxMtimeMs) {
        maxMtimeMs = st.mtimeMs;
      }

      if (st.isSymbolicLink()) {
        // Never traverse or follow symlinks
        continue;
      }
      if (st.isDirectory()) {
        stack.push(childPath);
      } else if (st.isFile()) {
        if (st.nlink > 1) {
          const inodeKey = `${st.dev}:${st.ino}`;
          if (seenInodes.has(inodeKey)) {
            continue;
          }
          seenInodes.add(inodeKey);
        }
        sizeBytes += Math.max(0, st.size);
      }
    }
  }

  return { sizeBytes, maxMtimeMs, entriesVisited, truncated };
}

const GOSU_REMOVE_INLINE_SCRIPT = [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  "const target = process.argv[1];",
  "const root = process.argv[2];",
  "if (!target || !path.isAbsolute(target)) {",
  '  process.stderr.write("Invalid removal target\\n");',
  "  process.exit(2);",
  "}",
  "if (root) {",
  "  const rel = path.relative(root, target);",
  '  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {',
  '    process.stderr.write("Target outside allowed root\\n");',
  "    process.exit(2);",
  "  }",
  "  const segs = rel.split(path.sep).filter(Boolean);",
  "  let cur = root;",
  "  for (let i = 0; i < segs.length - 1; i += 1) {",
  "    cur = path.join(cur, segs[i]);",
  "    let ast;",
  "    try {",
  "      ast = fs.lstatSync(cur);",
  "    } catch (err) {",
  '      if (err && err.code === "ENOENT") process.exit(0);',
  "      throw err;",
  "    }",
  "    if (ast.isSymbolicLink() || !ast.isDirectory()) {",
  '      process.stderr.write("Refusing to traverse symlink or non-directory ancestor: " + cur + "\\n");',
  "      process.exit(2);",
  "    }",
  "  }",
  "}",
  "let st;",
  "try {",
  "  st = fs.lstatSync(target);",
  "} catch (err) {",
  '  if (err && err.code === "ENOENT") process.exit(0);',
  "  throw err;",
  "}",
  "if (st.isSymbolicLink()) {",
  "  try {",
  "    fs.unlinkSync(target);",
  "  } catch (err) {",
  '    if (!err || err.code !== "ENOENT") throw err;',
  "  }",
  "  process.exit(0);",
  "}",
  "if (st.isDirectory()) {",
  "  const stack = [target];",
  "  while (stack.length > 0) {",
  "    const dir = stack.pop();",
  "    let dirStat;",
  "    try {",
  "      dirStat = fs.lstatSync(dir);",
  "    } catch (err) {",
  '      if (err && err.code === "ENOENT") continue;',
  "      throw err;",
  "    }",
  "    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;",
  "    if ((dirStat.mode & 0o700) !== 0o700) {",
  "      try {",
  "        fs.chmodSync(dir, 0o700);",
  "      } catch (err) {",
  '        if (err && err.code === "ENOENT") continue;',
  "        throw err;",
  "      }",
  "    }",
  "    let entries;",
  "    try {",
  "      entries = fs.readdirSync(dir);",
  "    } catch (err) {",
  '      if (err && err.code === "ENOENT") continue;',
  "      throw err;",
  "    }",
  "    for (const name of entries) {",
  "      const child = path.join(dir, name);",
  "      let childStat;",
  "      try {",
  "        childStat = fs.lstatSync(child);",
  "      } catch (err) {",
  '        if (err && err.code === "ENOENT") continue;',
  "        throw err;",
  "      }",
  "      if (!childStat.isSymbolicLink() && childStat.isDirectory()) {",
  "        stack.push(child);",
  "      }",
  "    }",
  "  }",
  "  fs.rmSync(target, { recursive: true, force: true });",
  "  process.exit(0);",
  "}",
  "try {",
  "  fs.unlinkSync(target);",
  "} catch (err) {",
  '  if (!err || err.code !== "ENOENT") throw err;',
  "}",
].join("\n");

function killProcessGroup(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited
    }
  }
}

async function makeDirectoriesWritableNoFollow(
  rootDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const stack: string[] = [rootDir];
  let visited = 0;

  while (stack.length > 0) {
    if (signal?.aborted) {
      throw new Error(`Aborted removing ${rootDir}`);
    }
    const dir = stack.pop()!;
    let dirStat: fsSync.Stats;
    try {
      dirStat = await fs.lstat(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    if ((dirStat.mode & 0o700) !== 0o700) {
      try {
        await fs.chmod(dir, 0o700);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
    }

    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }

    for (const name of entries) {
      visited += 1;
      if (visited % WALK_YIELD_EVERY === 0) {
        await yieldEventLoop();
      }
      if (signal?.aborted) {
        throw new Error(`Aborted removing ${rootDir}`);
      }
      const child = path.join(dir, name);
      let childStat: fsSync.Stats;
      try {
        childStat = await fs.lstat(child);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw err;
      }
      if (!childStat.isSymbolicLink() && childStat.isDirectory()) {
        stack.push(child);
      }
    }
  }
}

function runGosuRemove(
  coderUser: string,
  canonicalTarget: string,
  realRoot?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(`Aborted removing ${canonicalTarget}`));
  }

  return new Promise<void>((resolve, reject) => {
    const minimalEnv: Record<string, string> = {
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
    };
    const args = [
      coderUser,
      process.execPath,
      "-e",
      GOSU_REMOVE_INLINE_SCRIPT,
      "--",
      canonicalTarget,
      ...(realRoot ? [realRoot] : []),
    ];
    const child = spawn("gosu", args, {
      cwd: "/",
      env: minimalEnv,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let killGraceTimer: NodeJS.Timeout | null = null;
    let failsafeTimer: NodeJS.Timeout | null = null;
    let pendingTerminationErr: Error | null = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (killGraceTimer) {
        clearTimeout(killGraceTimer);
        killGraceTimer = null;
      }
      if (failsafeTimer) {
        clearTimeout(failsafeTimer);
        failsafeTimer = null;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const settleResolve = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const terminateGroup = (terminationErr: Error) => {
      if (settled) return;
      if (!pendingTerminationErr) {
        pendingTerminationErr = terminationErr;
      }
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", onAbort);

      killProcessGroup(child.pid, "SIGTERM");
      if (!killGraceTimer) {
        killGraceTimer = setTimeout(() => {
          killGraceTimer = null;
          killProcessGroup(child.pid, "SIGKILL");
        }, GOSU_KILL_GRACE_MS);
        killGraceTimer.unref?.();
      }
      if (!failsafeTimer) {
        failsafeTimer = setTimeout(() => {
          failsafeTimer = null;
          killProcessGroup(child.pid, "SIGKILL");
          settleReject(pendingTerminationErr ?? terminationErr);
        }, GOSU_KILL_GRACE_MS + 500);
        failsafeTimer.unref?.();
      }
    };

    const onAbort = () => {
      terminateGroup(new Error(`Aborted removing ${canonicalTarget}`));
    };

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString("utf8");
      }
    });

    child.once("error", (err) => {
      settleReject(pendingTerminationErr ?? err);
    });

    child.once("close", (code, sig) => {
      if (pendingTerminationErr) {
        settleReject(pendingTerminationErr);
        return;
      }
      if (code === 0) {
        settleResolve();
      } else {
        const detail =
          stderr.trim() || (sig ? `killed by ${sig}` : `exit code ${code ?? "unknown"}`);
        settleReject(new Error(`gosu remove failed for ${canonicalTarget}: ${detail}`));
      }
    });

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    timer = setTimeout(() => {
      timer = null;
      terminateGroup(new Error(`Timed out removing ${canonicalTarget}`));
    }, GOSU_REMOVE_TIMEOUT_MS);
    timer.unref?.();
  });
}

function buildCategoryReport(params: {
  readonly id: DiskCleanupCategoryId;
  readonly group: DiskCleanupGroup;
  readonly risk: DiskCleanupRisk;
  readonly defaultSelected: boolean;
  readonly candidates: readonly CleanupCandidate[];
  readonly skippedCount: number;
  readonly blockedReason: string | null;
  readonly protectedNote?: string | null;
}): ScannedCategoryData {
  const sortedCandidates = [...params.candidates].sort((a, b) => {
    if (b.sizeBytes !== a.sizeBytes) return b.sizeBytes - a.sizeBytes;
    return a.path.localeCompare(b.path);
  });

  const reclaimableBytes = sortedCandidates.reduce((sum, item) => sum + item.sizeBytes, 0);
  const samples: DiskCleanupSampleItem[] = sortedCandidates
    .slice(0, MAX_SAMPLES_PER_CATEGORY)
    .map((item) => ({
      path: item.path,
      sizeBytes: item.sizeBytes,
      mtimeIso: item.mtimeIso,
    }));

  return {
    report: {
      id: params.id,
      group: params.group,
      risk: params.risk,
      defaultSelected: params.defaultSelected,
      reclaimableBytes,
      itemCount: sortedCandidates.length,
      skippedCount: params.skippedCount,
      blockedReason: params.blockedReason,
      ...(params.protectedNote ? { protectedNote: params.protectedNote } : {}),
      samples,
    },
    candidates: sortedCandidates,
  };
}

export class DiskCleanupService {
  private readonly gatewayEnv: GatewayEnv;
  private readonly configStore: ConfigStore;
  private readonly supervisor: Pick<T3ProcessSupervisor, "isRemoteUpdateInFlight">;
  private readonly snapshotService: Pick<
    SnapshotService,
    "listSnapshots" | "deleteSnapshot" | "isBusy"
  >;
  private readonly versionHub: Pick<VersionHubService, "isBusy"> &
    Partial<Pick<VersionHubService, "isBackgroundPrestaging">>;
  private readonly desktopSupervisor: Pick<DesktopSupervisor, "getState">;
  private taskManager?: OperationTaskManager;

  private readonly now: () => number;
  private readonly getActiveProcessEvidenceHook: () => Promise<ActiveProcessEvidence>;
  private readonly getActiveUnixSocketsHook: () => Promise<ReadonlySet<string> | null>;
  private readonly xdgRuntimeDirOverride?: string;
  private readonly maxWalkEntries: number;

  private busy = false;

  // Auto-cleanup background loop state
  private autoLoopStopped = true;
  private autoPassRunning = false;
  private lastAutoRunAtMs: number | null = null;
  private autoLoopOpts: AutoCleanupLoopOptions | null = null;
  private autoLoopAbort: AbortController | null = null;
  private autoRunAbort: AbortController | null = null;
  private autoInitialTimer: NodeJS.Timeout | null = null;
  private autoIntervalTimer: NodeJS.Timeout | null = null;
  private autoConfigTriggerTimer: NodeJS.Timeout | null = null;
  private unsubConfigChange: (() => void) | null = null;

  public constructor(deps: DiskCleanupServiceDeps) {
    this.gatewayEnv = deps.gatewayEnv;
    this.configStore = deps.configStore;
    this.supervisor = deps.supervisor;
    this.snapshotService = deps.snapshotService;
    this.versionHub = deps.versionHub;
    this.desktopSupervisor = deps.desktopSupervisor;
    this.taskManager = deps.taskManager;

    this.now = deps.now ?? (() => Date.now());
    this.getActiveProcessEvidenceHook =
      deps.getActiveProcessEvidence ?? collectActiveProcessEvidence;
    this.getActiveUnixSocketsHook = deps.getActiveUnixSockets ?? collectActiveUnixSockets;
    this.xdgRuntimeDirOverride = deps.xdgRuntimeDir;
    this.maxWalkEntries = deps.maxWalkEntries ?? MAX_WALK_ENTRIES;
  }

  public setTaskManager(taskManager: OperationTaskManager): void {
    this.taskManager = taskManager;
  }

  public isBusy(): boolean {
    return this.busy;
  }

  public async scan(
    opts?: Partial<DiskCleanupScanOptions>,
  ): Promise<DiskCleanupReportResponse> {
    const startPerf = performance.now();
    const resolvedOptions = this.resolveScanOptions(opts);
    const [volumes, breakdown, categoryScan] = await Promise.all([
      this.measureVolumes(),
      this.measureBreakdown(),
      this.scanCategories(resolvedOptions),
    ]);

    const categories = categoryScan.ordered.map((entry) => entry.report);
    const totalReclaimableBytes = categories.reduce((sum, cat) => sum + cat.reclaimableBytes, 0);
    const defaultSelectedReclaimableBytes = categories.reduce(
      (sum, cat) => sum + (cat.defaultSelected && cat.blockedReason === null ? cat.reclaimableBytes : 0),
      0,
    );

    return {
      scannedAt: new Date(this.now()).toISOString(),
      durationMs: Math.max(0, Math.round(performance.now() - startPerf)),
      options: resolvedOptions,
      volumes,
      breakdown,
      totalReclaimableBytes,
      defaultSelectedReclaimableBytes,
      categories,
      autoCleanup: { ...this.configStore.get().diskCleanup },
    };
  }

  public async runCleanup(
    req: DiskCleanupRunRequest,
    callbacks?: DiskCleanupRunCallbacks,
  ): Promise<DiskCleanupRunResult> {
    const parsed = DiskCleanupRunRequestSchema.parse(req);
    if (this.busy) {
      throw createHttpError("A disk cleanup task is already running.", 409, {
        code: "STORAGE_CLEANUP_IN_PROGRESS",
      });
    }

    this.busy = true;
    const startedAt = new Date(this.now()).toISOString();
    const categoryResults: DiskCleanupCategoryResult[] = [];
    let totalFreedBytes = 0;
    let totalDeletedCount = 0;
    let totalFailedCount = 0;

    try {
      const selectedIds: DiskCleanupCategoryId[] = [];
      const seenIds = new Set<DiskCleanupCategoryId>();
      for (const id of parsed.categories) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          selectedIds.push(id);
        }
      }

      callbacks?.onProgress?.(
        "scanning",
        5,
        `[storage] Scanning ${selectedIds.length} selected category(ies) before cleanup...`,
      );

      if (callbacks?.signal?.aborted) {
        callbacks?.onProgress?.("cancelled", 100, "[storage] Cleanup cancelled before scan.");
        return {
          startedAt,
          finishedAt: new Date(this.now()).toISOString(),
          totalFreedBytes: 0,
          totalDeletedCount: 0,
          totalFailedCount: 0,
          categories: [],
        };
      }

      // Always re-scan fresh immediately before deleting (never trust stale UI scans).
      const freshScan = await this.scanCategories(
        {
          snapshotKeepCount: parsed.snapshotKeepCount,
          scratchMinAgeDays: parsed.scratchMinAgeDays,
          logMinAgeDays: parsed.logMinAgeDays,
        },
        new Set(selectedIds),
      );
      const protectedPaths = await this.buildProtectedPathSet();
      const protectedSubtreeRoots = await this.buildProtectedSubtreeRoots();
      let loggedFailureLines = 0;

      for (let i = 0; i < selectedIds.length; i += 1) {
        if (callbacks?.signal?.aborted) {
          callbacks?.onProgress?.("cancelled", null, "[storage] Cleanup stopped due to cancellation.");
          break;
        }

        const catId = selectedIds[i]!;
        const catData = freshScan.byId.get(catId);
        const startPercent = Math.round(10 + (i / Math.max(1, selectedIds.length)) * 85);

        if (!catData) {
          categoryResults.push({
            id: catId,
            deletedCount: 0,
            skippedCount: 0,
            failedCount: 0,
            freedBytes: 0,
            errors: [],
          });
          continue;
        }

        if (catData.report.blockedReason !== null) {
          const blockedSkipped = catData.candidates.length;
          callbacks?.onProgress?.(
            `cleaning:${catId}`,
            startPercent,
            `[storage] Skipping ${catId}: blocked (${catData.report.blockedReason}).`,
          );
          categoryResults.push({
            id: catId,
            deletedCount: 0,
            skippedCount: blockedSkipped,
            failedCount: 0,
            freedBytes: 0,
            errors: [],
          });
          continue;
        }

        callbacks?.onProgress?.(
          `cleaning:${catId}`,
          startPercent,
          `[storage] Cleaning ${catId}: ${catData.candidates.length} item(s) (${formatBytesMb(catData.report.reclaimableBytes)})...`,
        );

        let deletedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        let freedBytes = 0;
        const errors: string[] = [];

        for (const cand of catData.candidates) {
          if (callbacks?.signal?.aborted) {
            skippedCount += 1;
            continue;
          }

          try {
            if (catId === "old_snapshots") {
              if (this.isSnapshotMaintenanceBusy() || !cand.snapshotId) {
                skippedCount += 1;
                continue;
              }
              const deleted = await this.snapshotService.deleteSnapshot(cand.snapshotId);
              if (deleted) {
                deletedCount += 1;
                freedBytes += cand.sizeBytes;
              } else {
                skippedCount += 1;
              }
              continue;
            }

            if (catId === "pkg_caches" && this.isPackagesTaskBusy()) {
              skippedCount += 1;
              continue;
            }

            if (cand.desktopOnly && !this.isDesktopInactive()) {
              skippedCount += 1;
              continue;
            }
            if (cand.runtimeStaging && this.isRuntimeStagingBusy()) {
              skippedCount += 1;
              continue;
            }

            const outcome = await this.safeRemoveTarget({
              targetPath: cand.path,
              allowedRoot: cand.allowedRoot,
              protectedPaths,
              protectedSubtreeRoots,
              ...(callbacks?.signal ? { signal: callbacks.signal } : {}),
            });
            if (outcome === "removed") {
              deletedCount += 1;
              freedBytes += cand.sizeBytes;
            } else {
              skippedCount += 1;
            }
          } catch (err) {
            if (callbacks?.signal?.aborted) {
              skippedCount += 1;
              continue;
            }
            failedCount += 1;
            const detail = err instanceof Error ? err.message : String(err);
            if (errors.length < MAX_ERRORS_PER_CATEGORY) {
              errors.push(`${cand.path}: ${detail}`);
            }
            if (loggedFailureLines < MAX_LOGGED_FAILURE_LINES) {
              loggedFailureLines += 1;
              callbacks?.onLog?.("stderr", `[storage] Failed to remove ${cand.path}: ${detail}`);
            }
          }
        }

        totalFreedBytes += freedBytes;
        totalDeletedCount += deletedCount;
        totalFailedCount += failedCount;

        categoryResults.push({
          id: catId,
          deletedCount,
          skippedCount,
          failedCount,
          freedBytes,
          errors,
        });

        const endPercent = Math.round(10 + ((i + 1) / Math.max(1, selectedIds.length)) * 85);
        const skippedSuffix = skippedCount > 0 ? `, skipped ${skippedCount}` : "";
        const failedSuffix = failedCount > 0 ? `, failed ${failedCount}` : "";
        callbacks?.onProgress?.(
          `cleaning:${catId}`,
          endPercent,
          `[storage] Cleaning ${catId}: removed ${deletedCount} item(s) (${formatBytesMb(freedBytes)})${skippedSuffix}${failedSuffix}.`,
        );
      }

      const finishedAt = new Date(this.now()).toISOString();
      const failSummary = totalFailedCount > 0 ? ` (${totalFailedCount} failed)` : "";
      callbacks?.onProgress?.(
        callbacks?.signal?.aborted ? "cancelled" : "completed",
        100,
        `[storage] Done: freed ${formatBytesMb(totalFreedBytes)} across ${totalDeletedCount} item(s)${failSummary}.`,
      );

      return {
        startedAt,
        finishedAt,
        totalFreedBytes,
        totalDeletedCount,
        totalFailedCount,
        categories: categoryResults,
      };
    } finally {
      this.busy = false;
    }
  }

  public async safeRemoveTarget(input: {
    readonly targetPath: string;
    readonly allowedRoot: string;
    readonly signal?: AbortSignal;
    readonly protectedPaths?: ReadonlySet<string>;
    readonly protectedSubtreeRoots?: readonly string[];
  }): Promise<"removed" | "missing"> {
    const { targetPath, allowedRoot } = input;
    if (input.signal?.aborted) {
      throw new Error(`Aborted removing ${targetPath}`);
    }
    if (
      !targetPath ||
      !allowedRoot ||
      targetPath.includes("\0") ||
      allowedRoot.includes("\0") ||
      !path.isAbsolute(targetPath) ||
      !path.isAbsolute(allowedRoot)
    ) {
      throw new Error(`Invalid removal target or allowed root: ${targetPath}`);
    }

    const realRoot = await fs.realpath(allowedRoot);
    const resolvedAllowedRoot = path.resolve(allowedRoot);
    const resolvedTarget = path.resolve(targetPath);

    let rel: string;
    if (isStrictlyInsideDirectory(resolvedAllowedRoot, resolvedTarget)) {
      rel = path.relative(resolvedAllowedRoot, resolvedTarget);
    } else if (isStrictlyInsideDirectory(realRoot, resolvedTarget)) {
      rel = path.relative(realRoot, resolvedTarget);
    } else {
      throw new Error(`Refusing to remove path outside allowed root: ${targetPath}`);
    }

    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
      throw new Error(`Refusing to remove invalid relative target: ${targetPath}`);
    }

    const canonicalTarget = path.join(realRoot, ...segments);
    if (!isStrictlyInsideDirectory(realRoot, canonicalTarget)) {
      throw new Error(`Resolved target escapes allowed root: ${canonicalTarget}`);
    }

    const protectedPaths = input.protectedPaths ?? (await this.buildProtectedPathSet());
    const protectedSubtreeRoots =
      input.protectedSubtreeRoots ?? (await this.buildProtectedSubtreeRoots());
    const isProtectedSubtreeTarget = (candidate: string): boolean => {
      for (const root of protectedSubtreeRoots) {
        if (candidate === root || isStrictlyInsideDirectory(root, candidate)) {
          return true;
        }
      }
      return false;
    };
    if (
      protectedPaths.has(resolvedTarget) ||
      protectedPaths.has(canonicalTarget) ||
      isProtectedSubtreeTarget(resolvedTarget) ||
      isProtectedSubtreeTarget(canonicalTarget) ||
      canonicalTarget === realRoot ||
      resolvedTarget === resolvedAllowedRoot
    ) {
      throw new Error(`Refusing to remove protected path: ${targetPath}`);
    }

    // Walk every ancestor from realRoot down to parent(canonicalTarget) confirming NO symlink exists.
    let current = realRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = path.join(current, segments[i]!);
      let ancestorStat: fsSync.Stats;
      try {
        ancestorStat = await fs.lstat(current);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return "missing";
        }
        throw err;
      }
      if (ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
        throw new Error(`Refusing to traverse symlink or non-directory ancestor: ${current}`);
      }
    }

    let targetStat: fsSync.Stats;
    try {
      targetStat = await fs.lstat(canonicalTarget);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return "missing";
      }
      throw err;
    }

    const isLinuxRoot =
      process.platform === "linux" &&
      typeof process.getuid === "function" &&
      process.getuid() === 0;
    const coderUser = this.gatewayEnv.CODER_USER.trim();

    // Unconditionally drop privileges when running as Linux root with a configured CODER_USER,
    // including for symlinks and regardless of targetStat.uid (eliminates root TOCTOU symlink races).
    if (isLinuxRoot && coderUser.length > 0) {
      await runGosuRemove(coderUser, canonicalTarget, realRoot, input.signal);
      return "removed";
    }

    // Non-root or CODER_USER === "": perform identical non-following removal in-process.
    if (targetStat.isSymbolicLink()) {
      try {
        await fs.unlink(canonicalTarget);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return "missing";
        }
        throw err;
      }
      return "removed";
    }

    if (targetStat.isDirectory()) {
      await makeDirectoriesWritableNoFollow(canonicalTarget, input.signal);
      await fs.rm(canonicalTarget, { recursive: true, force: true });
      return "removed";
    }

    try {
      await fs.unlink(canonicalTarget);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return "missing";
      }
      throw err;
    }
    return "removed";
  }

  public startAutoCleanupLoop(opts: AutoCleanupLoopOptions): void {
    this.stopAutoCleanupLoop();
    this.autoLoopStopped = false;
    this.autoLoopOpts = opts;
    this.autoLoopAbort = new AbortController();

    const initialDelayMs = opts.initialDelayMs ?? AUTO_CLEANUP_INITIAL_DELAY_MS;
    const checkIntervalMs = opts.checkIntervalMs ?? AUTO_CLEANUP_CHECK_INTERVAL_MS;

    const initialTimer = setTimeout(() => {
      this.autoInitialTimer = null;
      void this.runAutoCleanupPass();
    }, initialDelayMs);
    initialTimer.unref?.();
    this.autoInitialTimer = initialTimer;

    const intervalTimer = setInterval(() => {
      if (this.autoLoopStopped) return;
      void this.runAutoCleanupPass();
    }, checkIntervalMs);
    intervalTimer.unref?.();
    this.autoIntervalTimer = intervalTimer;

    this.unsubConfigChange = this.configStore.onChange((next, prev) => {
      if (this.autoLoopStopped) return;
      const wasEnabled = prev.diskCleanup.enabled;
      const isEnabled = next.diskCleanup.enabled;

      if (wasEnabled && !isEnabled) {
        this.autoRunAbort?.abort();
        if (this.autoConfigTriggerTimer) {
          clearTimeout(this.autoConfigTriggerTimer);
          this.autoConfigTriggerTimer = null;
        }
        return;
      }

      if (!isEnabled) return;

      const turnedOn = !wasEnabled && isEnabled;
      const intervalShortened = next.diskCleanup.intervalHours < prev.diskCleanup.intervalHours;
      if (turnedOn || intervalShortened) {
        const triggerDelay = Math.min(initialDelayMs, 5_000);
        if (this.autoConfigTriggerTimer) {
          clearTimeout(this.autoConfigTriggerTimer);
        }
        const timer = setTimeout(() => {
          this.autoConfigTriggerTimer = null;
          void this.runAutoCleanupPass();
        }, triggerDelay);
        timer.unref?.();
        this.autoConfigTriggerTimer = timer;
      }
    });
  }

  public stopAutoCleanupLoop(): void {
    this.autoLoopStopped = true;
    this.autoLoopOpts = null;

    if (this.autoInitialTimer) {
      clearTimeout(this.autoInitialTimer);
      this.autoInitialTimer = null;
    }
    if (this.autoIntervalTimer) {
      clearInterval(this.autoIntervalTimer);
      this.autoIntervalTimer = null;
    }
    if (this.autoConfigTriggerTimer) {
      clearTimeout(this.autoConfigTriggerTimer);
      this.autoConfigTriggerTimer = null;
    }
    if (this.unsubConfigChange) {
      this.unsubConfigChange();
      this.unsubConfigChange = null;
    }
    this.autoRunAbort?.abort();
    this.autoRunAbort = null;
    this.autoLoopAbort?.abort();
    this.autoLoopAbort = null;
  }

  private async runAutoCleanupPass(): Promise<void> {
    if (this.autoLoopStopped || this.autoPassRunning) {
      return;
    }
    const opts = this.autoLoopOpts;
    if (!opts) return;

    const cfg = this.configStore.get().diskCleanup;
    if (!cfg.enabled) {
      return;
    }

    const intervalMs = cfg.intervalHours * ONE_HOUR_MS;
    if (this.lastAutoRunAtMs !== null && this.now() - this.lastAutoRunAtMs < intervalMs) {
      return;
    }

    if (!opts.shouldRun()) {
      return;
    }
    if (this.isBusy() || this.taskManager?.getActiveTask("storage")) {
      return;
    }

    this.autoPassRunning = true;
    const runAbort = new AbortController();
    this.autoRunAbort = runAbort;

    const loopSignal = this.autoLoopAbort?.signal;
    const onLoopAbort = () => runAbort.abort();
    if (loopSignal) {
      if (loopSignal.aborted) {
        runAbort.abort();
      } else {
        loopSignal.addEventListener("abort", onLoopAbort, { once: true });
      }
    }

    try {
      const categories: DiskCleanupCategoryId[] = [
        ...DISK_CLEANUP_AUTO_SAFE_CATEGORIES,
        ...(cfg.includeOldSnapshots ? (["old_snapshots"] as const) : []),
      ];

      const result = await this.runCleanup(
        {
          categories,
          snapshotKeepCount: cfg.snapshotKeepCount,
          scratchMinAgeDays: cfg.scratchMinAgeDays,
          logMinAgeDays: cfg.logMinAgeDays,
        },
        { signal: runAbort.signal },
      );

      if (!runAbort.signal.aborted) {
        this.lastAutoRunAtMs = this.now();
        if (result.totalDeletedCount > 0 || result.totalFailedCount > 0) {
          const failNote =
            result.totalFailedCount > 0 ? ` (${result.totalFailedCount} failed)` : "";
          opts.log?.(
            `[storage] Auto-cleanup freed ${formatBytesMb(result.totalFreedBytes)} across ${result.totalDeletedCount} item(s)${failNote}.`,
          );
        }
      }
    } catch (err) {
      const statusCode =
        err && typeof err === "object" && "statusCode" in err
          ? (err as { statusCode?: unknown }).statusCode
          : undefined;
      if (statusCode !== 409 && !runAbort.signal.aborted) {
        const detail = err instanceof Error ? err.message : String(err);
        opts.log?.(`[storage] Auto-cleanup failed: ${detail}`);
      }
    } finally {
      if (loopSignal) {
        loopSignal.removeEventListener("abort", onLoopAbort);
      }
      if (this.autoRunAbort === runAbort) {
        this.autoRunAbort = null;
      }
      this.autoPassRunning = false;
    }
  }

  private resolveScanOptions(opts?: Partial<DiskCleanupScanOptions>): DiskCleanupScanOptions {
    const cfgCleanup = this.configStore.get().diskCleanup;
    return DiskCleanupScanOptionsSchema.parse({
      snapshotKeepCount: opts?.snapshotKeepCount ?? cfgCleanup.snapshotKeepCount,
      scratchMinAgeDays: opts?.scratchMinAgeDays ?? cfgCleanup.scratchMinAgeDays,
      logMinAgeDays: opts?.logMinAgeDays ?? cfgCleanup.logMinAgeDays,
    });
  }

  private isDesktopInactive(): boolean {
    const state = this.desktopSupervisor.getState();
    return state === "hibernated" || state === "unsupported";
  }

  private isPackagesTaskBusy(): boolean {
    return Boolean(this.taskManager?.getActiveTask("packages"));
  }

  private isRuntimeStagingBusy(): boolean {
    return (
      this.versionHub.isBusy() ||
      Boolean(this.versionHub.isBackgroundPrestaging?.()) ||
      this.supervisor.isRemoteUpdateInFlight()
    );
  }

  private isSnapshotMaintenanceBusy(): boolean {
    return (
      this.snapshotService.isBusy() ||
      this.versionHub.isBusy() ||
      this.supervisor.isRemoteUpdateInFlight() ||
      Boolean(this.taskManager?.getActiveTask("snapshot"))
    );
  }

  private async buildProtectedPathSet(): Promise<Set<string>> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const snapshotsDir = path.resolve(this.gatewayEnv.T3GW_SNAPSHOTS_DIR);
    const dataDir = path.resolve(this.gatewayEnv.T3GW_DATA_DIR);
    const workspaceDir = path.resolve(this.gatewayEnv.T3_WORKSPACE);

    const coderRoots = new Set<string>([coderHome]);
    const realCoder = await fs.realpath(coderHome).catch(() => null);
    if (realCoder) coderRoots.add(realCoder);

    const t3Roots = new Set<string>([t3Home]);
    const realT3 = await fs.realpath(t3Home).catch(() => null);
    if (realT3) t3Roots.add(realT3);

    const out = new Set<string>(["/", snapshotsDir, dataDir, workspaceDir]);
    for (const extraRoot of [snapshotsDir, dataDir, workspaceDir]) {
      const real = await fs.realpath(extraRoot).catch(() => null);
      if (real) out.add(real);
    }

    const protectedCoderRels = [
      "",
      ".cache",
      ".cache/node",
      ".cache/node/corepack",
      ".cache/t3code",
      ".cache/t3code-updater",
      ".cache/t3code-updater/pending",
      ".npm",
      ".codex",
      ".codex/.tmp",
      ".codex/.tmp/plugins",
      ".codex/.tmp/.staging",
    ];
    for (const root of coderRoots) {
      for (const rel of protectedCoderRels) {
        out.add(rel ? path.join(root, rel) : root);
      }
    }

    const protectedT3Rels = [
      "",
      "userdata",
      "userdata/logs",
      "userdata/logs/provider",
      "userdata/providers",
      "userdata/providers/antigravity",
      "userdata/antigravity-tmp",
      "tools",
      "tools/cloudflared",
      "tools/antigravity-acp",
      "tools/codex",
      "tools/chrome-headless-shell",
      "runtime",
      "runtime/versions",
      "runtime/current",
    ];
    for (const root of t3Roots) {
      for (const rel of protectedT3Rels) {
        out.add(rel ? path.join(root, rel) : root);
      }
    }

    return out;
  }

  private async buildProtectedSubtreeRoots(): Promise<string[]> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const realCoder = await fs.realpath(coderHome).catch(() => null);
    const realT3 = await fs.realpath(t3Home).catch(() => null);

    const roots = new Set<string>();
    const addSubtree = async (base: string, realBase: string | null, rel: string) => {
      const logical = path.join(base, rel);
      roots.add(logical);
      if (realBase) {
        roots.add(path.join(realBase, rel));
      }
      const realSubtree = await fs.realpath(logical).catch(() => null);
      if (realSubtree) {
        roots.add(realSubtree);
      }
    };

    await Promise.all([
      addSubtree(coderHome, realCoder, path.join(".cache", "node", "corepack")),
      addSubtree(coderHome, realCoder, path.join(".codex", ".tmp", "plugins")),
      addSubtree(t3Home, realT3, path.join("runtime", "current")),
    ]);

    return [...roots];
  }

  private async verifyContainedEntry(
    targetPath: string,
    allowedRoot: string,
  ): Promise<ContainedEntry | null> {
    if (
      !targetPath ||
      !allowedRoot ||
      targetPath.includes("\0") ||
      allowedRoot.includes("\0") ||
      !path.isAbsolute(targetPath) ||
      !path.isAbsolute(allowedRoot)
    ) {
      return null;
    }

    const realRoot = await fs.realpath(allowedRoot).catch(() => null);
    if (!realRoot) return null;

    const resolvedAllowedRoot = path.resolve(allowedRoot);
    const resolvedTarget = path.resolve(targetPath);

    let rel: string;
    if (isStrictlyInsideDirectory(resolvedAllowedRoot, resolvedTarget)) {
      rel = path.relative(resolvedAllowedRoot, resolvedTarget);
    } else if (isStrictlyInsideDirectory(realRoot, resolvedTarget)) {
      rel = path.relative(realRoot, resolvedTarget);
    } else {
      return null;
    }

    const segments = rel.split(path.sep).filter(Boolean);
    if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
      return null;
    }

    let current = realRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      current = path.join(current, segments[i]!);
      const ancestorStat = await fs.lstat(current).catch(() => null);
      if (!ancestorStat || ancestorStat.isSymbolicLink() || !ancestorStat.isDirectory()) {
        return null;
      }
    }

    const canonicalPath = path.join(realRoot, ...segments);
    const stat = await fs.lstat(canonicalPath).catch(() => null);
    if (!stat) return null;

    return { canonicalPath, realRoot, stat };
  }

  private async measureVolumes(): Promise<DiskVolumeUsage[]> {
    const targets: ReadonlyArray<{
      readonly id: DiskVolumeUsage["id"];
      readonly path: string;
    }> = [
      { id: "data", path: this.gatewayEnv.T3CODE_HOME },
      { id: "home", path: this.gatewayEnv.CODER_HOME },
      { id: "workspace", path: this.gatewayEnv.T3_WORKSPACE },
      { id: "root", path: "/" },
    ];

    const volumes: DiskVolumeUsage[] = [];
    const seenDevices = new Map<number, DiskVolumeUsage["id"]>();

    for (const target of targets) {
      try {
        const [st, stfs] = await Promise.all([fs.stat(target.path), fs.statfs(target.path)]);
        const bsize = Number(stfs.bsize);
        const blocks = Number(stfs.blocks);
        const bfree = Number(stfs.bfree);
        const bavail = Number(stfs.bavail);

        const totalBytes = Math.max(0, bsize * blocks);
        const freeBytes = Math.max(0, bsize * bavail);
        const usedBytes = Math.max(0, totalBytes - bsize * bfree);
        const usedPercent =
          totalBytes > 0
            ? Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 1000) / 10))
            : 0;

        const existingId = seenDevices.get(st.dev);
        if (existingId === undefined) {
          seenDevices.set(st.dev, target.id);
        }

        volumes.push({
          id: target.id,
          mountPath: target.path,
          totalBytes,
          usedBytes,
          freeBytes,
          usedPercent,
          ...(existingId !== undefined ? { sameDeviceAs: existingId } : {}),
        });
      } catch {
        // Gracefully skip missing or unreadable volume mount points
      }
    }

    return volumes;
  }

  private async measureBreakdown(): Promise<DiskDirectoryBreakdown[]> {
    const targets: ReadonlyArray<{ readonly id: string; readonly path: string }> = [
      { id: "t3_home", path: this.gatewayEnv.T3CODE_HOME },
      { id: "snapshots", path: this.gatewayEnv.T3GW_SNAPSHOTS_DIR },
      { id: "providers", path: this.gatewayEnv.T3GW_PROVIDERS_DIR },
      { id: "coder_home", path: this.gatewayEnv.CODER_HOME },
    ];

    const out: DiskDirectoryBreakdown[] = [];
    for (const target of targets) {
      const measured = await measurePathTree(target.path, this.maxWalkEntries);
      out.push({
        id: target.id,
        path: target.path,
        sizeBytes: measured.sizeBytes,
      });
    }
    return out;
  }

  private async scanCategories(
    options: DiskCleanupScanOptions,
    filterIds?: ReadonlySet<DiskCleanupCategoryId>,
  ): Promise<{
    readonly ordered: readonly ScannedCategoryData[];
    readonly byId: ReadonlyMap<DiskCleanupCategoryId, ScannedCategoryData>;
  }> {
    const nowMs = this.now();
    const needsProc =
      !filterIds ||
      filterIds.has("old_managed_tools") ||
      filterIds.has("antigravity_scratch") ||
      filterIds.has("rotated_logs");
    const needsSockets = !filterIds || filterIds.has("updater_and_temp");

    const [evidence, activeSockets] = await Promise.all([
      needsProc
        ? this.getActiveProcessEvidenceHook().catch(
            (): ActiveProcessEvidence => ({
              activePaths: new Set<string>(),
              activeCmdlineStrings: [],
            }),
          )
        : Promise.resolve<ActiveProcessEvidence>({
            activePaths: new Set<string>(),
            activeCmdlineStrings: [],
          }),
      needsSockets
        ? this.getActiveUnixSocketsHook().catch(() => null)
        : Promise.resolve<ReadonlySet<string> | null>(new Set<string>()),
    ]);

    const ordered: ScannedCategoryData[] = [];
    const byId = new Map<DiskCleanupCategoryId, ScannedCategoryData>();

    const runIfIncluded = async (
      id: DiskCleanupCategoryId,
      scanner: () => Promise<ScannedCategoryData>,
    ): Promise<void> => {
      if (filterIds && !filterIds.has(id)) return;
      const data = await scanner();
      ordered.push(data);
      byId.set(id, data);
    };

    await runIfIncluded("pkg_caches", () => this.scanPkgCaches());
    await runIfIncluded("updater_and_temp", () =>
      this.scanUpdaterAndTemp(nowMs, activeSockets),
    );
    await runIfIncluded("codex_tmp_backups", () => this.scanCodexTmpBackups(nowMs));
    await runIfIncluded("old_managed_tools", () => this.scanOldManagedTools(evidence));
    await runIfIncluded("old_snapshots", () => this.scanOldSnapshots(options));
    await runIfIncluded("antigravity_scratch", () =>
      this.scanAntigravityScratch(nowMs, options, evidence),
    );
    await runIfIncluded("rotated_logs", () =>
      this.scanRotatedLogs(nowMs, options, evidence),
    );
    await runIfIncluded("v8_browser_caches", () => this.scanV8BrowserCaches());

    return { ordered, byId };
  }

  private async scanPkgCaches(): Promise<ScannedCategoryData> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    const notes: string[] = [];
    const packagesBusy = this.isPackagesTaskBusy();

    for (const rel of PKG_CACHE_DIRECT_REL_PATHS) {
      const targetPath = path.join(coderHome, rel);
      const entry = await this.verifyContainedEntry(targetPath, coderHome);
      if (!entry) continue;
      if (entry.stat.isSymbolicLink()) {
        skippedCount += 1;
        continue;
      }
      const tree = await measurePathTree(entry.canonicalPath, this.maxWalkEntries);
      candidates.push({
        path: targetPath,
        allowedRoot: coderHome,
        sizeBytes: tree.sizeBytes,
        mtimeIso: new Date(Math.max(entry.stat.mtimeMs, tree.maxMtimeMs)).toISOString(),
      });
    }

    // `.cache/node`: inspect direct children and ALWAYS skip `corepack`.
    const nodeCachePath = path.join(coderHome, ".cache", "node");
    const nodeCacheEntry = await this.verifyContainedEntry(nodeCachePath, coderHome);
    if (
      nodeCacheEntry &&
      !nodeCacheEntry.stat.isSymbolicLink() &&
      nodeCacheEntry.stat.isDirectory()
    ) {
      const children = await fs.readdir(nodeCacheEntry.canonicalPath).catch(() => [] as string[]);
      for (const childName of children) {
        if (childName === "corepack") {
          skippedCount += 1;
          notes.push("Preserved ~/.cache/node/corepack");
          continue;
        }
        const childPath = path.join(nodeCachePath, childName);
        const childEntry = await this.verifyContainedEntry(childPath, coderHome);
        if (!childEntry) continue;
        if (childEntry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
        candidates.push({
          path: childPath,
          allowedRoot: coderHome,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs)).toISOString(),
        });
      }
    }

    if (packagesBusy) {
      notes.unshift("Package or provider installation is currently in progress");
    }

    return buildCategoryReport({
      id: "pkg_caches",
      group: "caches",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount: packagesBusy ? skippedCount + candidates.length : skippedCount,
      blockedReason: packagesBusy ? "busy" : null,
      protectedNote: notes.length > 0 ? notes.join("; ") : null,
    });
  }

  private async scanUpdaterAndTemp(
    nowMs: number,
    activeSockets: ReadonlySet<string> | null,
  ): Promise<ScannedCategoryData> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    const notes: string[] = [];

    const tenMinCutoff = nowMs - TEN_MINUTES_MS;
    const oneHourCutoff = nowMs - ONE_HOUR_MS;
    const oneDayCutoff = nowMs - ONE_DAY_MS;

    // 1. CODER_HOME/.cache/t3code-updater/pending (children older than 10 min, deep mtime check)
    const pendingDir = path.join(coderHome, ".cache", "t3code-updater", "pending");
    const pendingEntry = await this.verifyContainedEntry(pendingDir, coderHome);
    if (pendingEntry && !pendingEntry.stat.isSymbolicLink() && pendingEntry.stat.isDirectory()) {
      const children = await fs.readdir(pendingEntry.canonicalPath).catch(() => [] as string[]);
      for (const name of children) {
        const childPath = path.join(pendingDir, name);
        const childEntry = await this.verifyContainedEntry(childPath, coderHome);
        if (!childEntry) continue;
        if (childEntry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        if (childEntry.stat.mtimeMs > tenMinCutoff) {
          skippedCount += 1;
          continue;
        }
        const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
        if (tree.truncated) {
          skippedCount += 1;
          continue;
        }
        const latestMtimeMs = Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs);
        if (latestMtimeMs > tenMinCutoff) {
          skippedCount += 1;
          continue;
        }
        candidates.push({
          path: childPath,
          allowedRoot: coderHome,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(latestMtimeMs).toISOString(),
        });
      }
    }

    // 2. CODER_HOME/.cache/keyring-* (not active Unix socket, not XDG_RUNTIME_DIR, older than 10 min)
    const cacheDir = path.join(coderHome, ".cache");
    const cacheEntry = await this.verifyContainedEntry(cacheDir, coderHome);
    if (cacheEntry && !cacheEntry.stat.isSymbolicLink() && cacheEntry.stat.isDirectory()) {
      const cacheChildren = await fs.readdir(cacheEntry.canonicalPath).catch(() => [] as string[]);

      if (activeSockets === null) {
        let skippedUnreadableKeyrings = 0;
        for (const name of cacheChildren) {
          if (!KEYRING_DIR_RE.test(name)) continue;
          const keyringPath = path.join(cacheDir, name);
          const keyringEntry = await this.verifyContainedEntry(keyringPath, coderHome);
          if (!keyringEntry) continue;
          skippedCount += 1;
          skippedUnreadableKeyrings += 1;
        }
        if (skippedUnreadableKeyrings > 0) {
          notes.push("Skipped keyring cleanup (/proc/net/unix unreadable)");
        }
      } else {
        const rawXdgRuntime = (
          this.xdgRuntimeDirOverride ??
          process.env.XDG_RUNTIME_DIR ??
          ""
        ).trim();
        const xdgPaths = new Set<string>();
        if (rawXdgRuntime && path.isAbsolute(rawXdgRuntime)) {
          xdgPaths.add(path.resolve(rawXdgRuntime));
          const realXdg = await fs.realpath(rawXdgRuntime).catch(() => null);
          if (realXdg) xdgPaths.add(realXdg);
        }

        let protectedKeyrings = 0;
        for (const name of cacheChildren) {
          if (!KEYRING_DIR_RE.test(name)) continue;
          const keyringPath = path.join(cacheDir, name);
          const keyringEntry = await this.verifyContainedEntry(keyringPath, coderHome);
          if (!keyringEntry) continue;
          if (keyringEntry.stat.isSymbolicLink() || !keyringEntry.stat.isDirectory()) {
            skippedCount += 1;
            continue;
          }

          const dirVariants = [keyringPath, keyringEntry.canonicalPath];
          const isActiveSocket = isDirProtectedByUnixSockets(dirVariants, activeSockets);
          const isXdgMatch = dirVariants.some((p) => xdgPaths.has(path.resolve(p)));

          if (isActiveSocket || isXdgMatch || keyringEntry.stat.mtimeMs > tenMinCutoff) {
            skippedCount += 1;
            if (isActiveSocket || isXdgMatch) {
              protectedKeyrings += 1;
            }
            continue;
          }

          const tree = await measurePathTree(keyringEntry.canonicalPath, this.maxWalkEntries);
          if (tree.truncated) {
            skippedCount += 1;
            continue;
          }
          const latestMtimeMs = Math.max(keyringEntry.stat.mtimeMs, tree.maxMtimeMs);
          if (latestMtimeMs > tenMinCutoff) {
            skippedCount += 1;
            continue;
          }
          candidates.push({
            path: keyringPath,
            allowedRoot: coderHome,
            sizeBytes: tree.sizeBytes,
            mtimeIso: new Date(latestMtimeMs).toISOString(),
          });
        }

        if (protectedKeyrings > 0) {
          notes.push(`Protected ${protectedKeyrings} active keyring directory(ies)`);
        }
      }
    }

    // 3. T3CODE_HOME/userdata/antigravity-tmp (direct children older than 24 hours, deep mtime check)
    const agTmpDir = path.join(t3Home, "userdata", "antigravity-tmp");
    const agTmpEntry = await this.verifyContainedEntry(agTmpDir, t3Home);
    if (agTmpEntry && !agTmpEntry.stat.isSymbolicLink() && agTmpEntry.stat.isDirectory()) {
      const children = await fs.readdir(agTmpEntry.canonicalPath).catch(() => [] as string[]);
      for (const name of children) {
        const childPath = path.join(agTmpDir, name);
        const childEntry = await this.verifyContainedEntry(childPath, t3Home);
        if (!childEntry) continue;
        if (childEntry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        if (childEntry.stat.mtimeMs > oneDayCutoff) {
          skippedCount += 1;
          continue;
        }
        const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
        if (tree.truncated) {
          skippedCount += 1;
          continue;
        }
        const latestMtimeMs = Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs);
        if (latestMtimeMs > oneDayCutoff) {
          skippedCount += 1;
          continue;
        }
        candidates.push({
          path: childPath,
          allowedRoot: t3Home,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(latestMtimeMs).toISOString(),
        });
      }
    }

    // 4. T3CODE_HOME/runtime/versions (orphan *.part or .staging-* when not busy and older than 1 hour)
    const runtimeVersionsDir = path.join(t3Home, "runtime", "versions");
    const rvEntry = await this.verifyContainedEntry(runtimeVersionsDir, t3Home);
    if (rvEntry && !rvEntry.stat.isSymbolicLink() && rvEntry.stat.isDirectory()) {
      const runtimeBusy = this.isRuntimeStagingBusy();
      const children = await fs.readdir(rvEntry.canonicalPath).catch(() => [] as string[]);
      let skippedBecauseBusy = 0;

      for (const name of children) {
        const isPart = name.endsWith(".part");
        const isStaging = name.startsWith(".staging-");
        if (!isPart && !isStaging) continue;

        const childPath = path.join(runtimeVersionsDir, name);
        const childEntry = await this.verifyContainedEntry(childPath, t3Home);
        if (!childEntry) continue;
        if (childEntry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        if (isPart && !childEntry.stat.isFile()) {
          continue;
        }

        if (runtimeBusy) {
          skippedCount += 1;
          skippedBecauseBusy += 1;
          continue;
        }

        if (childEntry.stat.mtimeMs > oneHourCutoff) {
          skippedCount += 1;
          continue;
        }

        const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
        if (tree.truncated) {
          skippedCount += 1;
          continue;
        }
        const latestMtimeMs = Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs);
        if (latestMtimeMs > oneHourCutoff) {
          skippedCount += 1;
          continue;
        }

        candidates.push({
          path: childPath,
          allowedRoot: t3Home,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(latestMtimeMs).toISOString(),
          runtimeStaging: true,
        });
      }

      if (skippedBecauseBusy > 0) {
        notes.push("Skipped runtime staging/part files while version update is busy");
      }
    }

    return buildCategoryReport({
      id: "updater_and_temp",
      group: "caches",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote: notes.length > 0 ? notes.join("; ") : null,
    });
  }

  private async scanCodexTmpBackups(nowMs: number): Promise<ScannedCategoryData> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    let protectedNote: string | null = null;

    const tenMinCutoff = nowMs - TEN_MINUTES_MS;
    const oneHourCutoff = nowMs - ONE_HOUR_MS;

    const codexTmpDir = path.join(coderHome, ".codex", ".tmp");
    const codexTmpEntry = await this.verifyContainedEntry(codexTmpDir, coderHome);
    if (
      codexTmpEntry &&
      !codexTmpEntry.stat.isSymbolicLink() &&
      codexTmpEntry.stat.isDirectory()
    ) {
      const pluginsStat = await fs
        .lstat(path.join(codexTmpEntry.canonicalPath, "plugins"))
        .catch(() => null);
      if (pluginsStat) {
        protectedNote = "Protected active ~/.codex/.tmp/plugins and sync locks";
      }

      const entries = await fs.readdir(codexTmpEntry.canonicalPath).catch(() => [] as string[]);
      for (const name of entries) {
        if (!CODEX_TMP_BACKUP_RE.test(name)) continue;
        const childPath = path.join(codexTmpDir, name);
        const childEntry = await this.verifyContainedEntry(childPath, coderHome);
        if (!childEntry) continue;
        if (childEntry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        if (childEntry.stat.mtimeMs > tenMinCutoff) {
          skippedCount += 1;
          continue;
        }
        const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
        if (tree.truncated) {
          skippedCount += 1;
          continue;
        }
        const latestMtimeMs = Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs);
        if (latestMtimeMs > tenMinCutoff) {
          skippedCount += 1;
          continue;
        }
        candidates.push({
          path: childPath,
          allowedRoot: coderHome,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(latestMtimeMs).toISOString(),
        });
      }

      // Direct children inside `.codex/.tmp/.staging` older than 1 hour (deep mtime check)
      const stagingDir = path.join(codexTmpDir, ".staging");
      const stagingEntry = await this.verifyContainedEntry(stagingDir, coderHome);
      if (stagingEntry && !stagingEntry.stat.isSymbolicLink() && stagingEntry.stat.isDirectory()) {
        const stagingChildren = await fs
          .readdir(stagingEntry.canonicalPath)
          .catch(() => [] as string[]);
        for (const name of stagingChildren) {
          const childPath = path.join(stagingDir, name);
          const childEntry = await this.verifyContainedEntry(childPath, coderHome);
          if (!childEntry) continue;
          if (childEntry.stat.isSymbolicLink()) {
            skippedCount += 1;
            continue;
          }
          if (childEntry.stat.mtimeMs > oneHourCutoff) {
            skippedCount += 1;
            continue;
          }
          const tree = await measurePathTree(childEntry.canonicalPath, this.maxWalkEntries);
          if (tree.truncated) {
            skippedCount += 1;
            continue;
          }
          const latestMtimeMs = Math.max(childEntry.stat.mtimeMs, tree.maxMtimeMs);
          if (latestMtimeMs > oneHourCutoff) {
            skippedCount += 1;
            continue;
          }
          candidates.push({
            path: childPath,
            allowedRoot: coderHome,
            sizeBytes: tree.sizeBytes,
            mtimeIso: new Date(latestMtimeMs).toISOString(),
          });
        }
      }
    }

    return buildCategoryReport({
      id: "codex_tmp_backups",
      group: "caches",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote,
    });
  }

  private async scanOldManagedTools(
    evidence: ActiveProcessEvidence,
  ): Promise<ScannedCategoryData> {
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    const keptNotes: string[] = [];

    const listRealSubdirs = async (
      parentDir: string,
    ): Promise<Array<{ name: string; path: string; canonicalPath: string; mtimeMs: number }>> => {
      const parentEntry = await this.verifyContainedEntry(parentDir, t3Home);
      if (!parentEntry || parentEntry.stat.isSymbolicLink() || !parentEntry.stat.isDirectory()) {
        return [];
      }
      const names = await fs.readdir(parentEntry.canonicalPath).catch(() => [] as string[]);
      const dirs: Array<{ name: string; path: string; canonicalPath: string; mtimeMs: number }> =
        [];
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const childPath = path.join(parentDir, name);
        const childEntry = await this.verifyContainedEntry(childPath, t3Home);
        if (!childEntry || childEntry.stat.isSymbolicLink() || !childEntry.stat.isDirectory()) {
          continue;
        }
        dirs.push({
          name,
          path: childPath,
          canonicalPath: childEntry.canonicalPath,
          mtimeMs: childEntry.stat.mtimeMs,
        });
      }
      return dirs;
    };

    // 1. T3CODE_HOME/tools/cloudflared/<ver> (only versioned subdirs; skip non-version helper dirs)
    {
      const allDirs = await listRealSubdirs(path.join(t3Home, "tools", "cloudflared"));
      const dirs = allDirs.filter((d) => VERSIONED_SUBDIR_RE.test(d.name));
      const nonVersionCount = allDirs.length - dirs.length;
      if (nonVersionCount > 0) {
        skippedCount += nonVersionCount;
      }
      dirs.sort(compareDotNumericDesc);
      const keptVersions: string[] = [];
      for (let i = 0; i < dirs.length; i += 1) {
        const dir = dirs[i]!;
        const isNewest = i === 0;
        const isActiveProc = isDirReferencedByProcesses([dir.path, dir.canonicalPath], evidence);
        if (isNewest || isActiveProc || dirs.length <= 1) {
          keptVersions.push(dir.name);
          if (!isNewest && isActiveProc) {
            skippedCount += 1;
          }
          continue;
        }
        const tree = await measurePathTree(dir.canonicalPath, this.maxWalkEntries);
        candidates.push({
          path: dir.path,
          allowedRoot: t3Home,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(Math.max(dir.mtimeMs, tree.maxMtimeMs)).toISOString(),
        });
      }
      if (keptVersions.length > 0) {
        keptNotes.push(`cloudflared ${keptVersions.join("/")}`);
      }
    }

    // 2. T3CODE_HOME/tools/antigravity-acp/<arch>/versions/<releaseId>
    {
      const acpRoot = path.join(t3Home, "tools", "antigravity-acp");
      const archDirs = await listRealSubdirs(acpRoot);
      const keptReleases: string[] = [];
      for (const archDir of archDirs) {
        const activeJsonPath = path.join(archDir.path, "active.json");
        const activeJsonRawStat = await fs.lstat(activeJsonPath).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
          return "error" as const;
        });

        const versionsDir = path.join(archDir.path, "versions");
        const releaseDirs = await listRealSubdirs(versionsDir);

        let activeReleaseId: string | null = null;
        if (activeJsonRawStat !== null) {
          let validActiveJson = false;
          if (activeJsonRawStat !== "error") {
            const activeJsonEntry = await this.verifyContainedEntry(activeJsonPath, t3Home);
            if (
              activeJsonEntry &&
              !activeJsonEntry.stat.isSymbolicLink() &&
              activeJsonEntry.stat.isFile()
            ) {
              const parsed = await readJsonFileNoFollowBounded(activeJsonEntry.canonicalPath);
              if (
                parsed &&
                typeof parsed === "object" &&
                "releaseId" in parsed &&
                typeof (parsed as { releaseId?: unknown }).releaseId === "string"
              ) {
                const rid = (parsed as { releaseId: string }).releaseId.trim();
                if (rid) {
                  activeReleaseId = rid;
                  validActiveJson = true;
                }
              }
            }
          }
          if (!validActiveJson) {
            // Fail closed: active.json exists (or could not be stat'd safely) but failed validation.
            skippedCount += Math.max(1, releaseDirs.length);
            keptNotes.push(`antigravity-acp/${archDir.name} (skipped: invalid active.json)`);
            continue;
          }
        }

        releaseDirs.sort((a, b) => {
          if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
          return b.name.localeCompare(a.name);
        });

        for (let i = 0; i < releaseDirs.length; i += 1) {
          const dir = releaseDirs[i]!;
          const isNewest = i === 0;
          const isActiveJson = activeReleaseId !== null && dir.name === activeReleaseId;
          const isActiveProc =
            isDirReferencedByProcesses([dir.path, dir.canonicalPath], evidence) ||
            evidence.activeCmdlineStrings.some(
              (tok) => tok.includes("antigravity-acp") && tokenReferencesId(tok, dir.name),
            );
          if (isNewest || isActiveJson || isActiveProc || releaseDirs.length <= 1) {
            keptReleases.push(dir.name);
            if (!isNewest && (isActiveJson || isActiveProc)) {
              skippedCount += 1;
            }
            continue;
          }
          const tree = await measurePathTree(dir.canonicalPath, this.maxWalkEntries);
          candidates.push({
            path: dir.path,
            allowedRoot: t3Home,
            sizeBytes: tree.sizeBytes,
            mtimeIso: new Date(Math.max(dir.mtimeMs, tree.maxMtimeMs)).toISOString(),
          });
        }
      }
      if (keptReleases.length > 0) {
        keptNotes.push(`antigravity-acp ${keptReleases.join("/")}`);
      }
    }

    // 3. T3CODE_HOME/tools/codex/<ver> (only versioned subdirs; skip non-version helper dirs)
    {
      const codexDir = path.join(t3Home, "tools", "codex");
      const codexEntry = await this.verifyContainedEntry(codexDir, t3Home);
      if (codexEntry && !codexEntry.stat.isSymbolicLink() && codexEntry.stat.isDirectory()) {
        const allDirs = await listRealSubdirs(codexDir);
        const dirs = allDirs.filter((d) => VERSIONED_SUBDIR_RE.test(d.name));
        const nonVersionCount = allDirs.length - dirs.length;
        if (nonVersionCount > 0) {
          skippedCount += nonVersionCount;
        }

        const activeJsonPath = path.join(codexDir, "active.json");
        const activeJsonRawStat = await fs
          .lstat(path.join(codexEntry.canonicalPath, "active.json"))
          .catch((err: unknown) => {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
            return "error" as const;
          });

        let activeVersion: string | null = null;
        let codexFailedClosed = false;
        if (activeJsonRawStat !== null) {
          let validActiveJson = false;
          if (activeJsonRawStat !== "error") {
            const activeJsonEntry = await this.verifyContainedEntry(activeJsonPath, t3Home);
            if (
              activeJsonEntry &&
              !activeJsonEntry.stat.isSymbolicLink() &&
              activeJsonEntry.stat.isFile()
            ) {
              const parsed = await readJsonFileNoFollowBounded(activeJsonEntry.canonicalPath);
              if (
                parsed &&
                typeof parsed === "object" &&
                "version" in parsed &&
                typeof (parsed as { version?: unknown }).version === "string"
              ) {
                const ver = (parsed as { version: string }).version.trim();
                if (ver) {
                  activeVersion = ver;
                  validActiveJson = true;
                }
              }
            }
          }
          if (!validActiveJson) {
            // Fail closed: active.json exists (or could not be stat'd safely) but failed validation.
            skippedCount += Math.max(1, dirs.length);
            keptNotes.push("codex (skipped: invalid active.json)");
            codexFailedClosed = true;
          }
        }

        if (!codexFailedClosed) {
          const dirsWithComplete = await Promise.all(
            dirs.map(async (d) => {
              const completeEntry = await this.verifyContainedEntry(
                path.join(d.path, ".install-complete.json"),
                t3Home,
              );
              const hasInstallComplete = Boolean(
                completeEntry &&
                  !completeEntry.stat.isSymbolicLink() &&
                  completeEntry.stat.isFile(),
              );
              return { ...d, hasInstallComplete };
            }),
          );
          const anyHasInstallComplete = dirsWithComplete.some((d) => d.hasInstallComplete);
          dirsWithComplete.sort((a, b) => {
            if (anyHasInstallComplete && a.hasInstallComplete !== b.hasInstallComplete) {
              return a.hasInstallComplete ? -1 : 1;
            }
            return compareToolSemverDesc(a, b);
          });

          const keptVersions: string[] = [];
          for (let i = 0; i < dirsWithComplete.length; i += 1) {
            const dir = dirsWithComplete[i]!;
            const isNewest = i === 0;
            const isActiveJson = activeVersion !== null && dir.name === activeVersion;
            const isActiveProc = isDirReferencedByProcesses([dir.path, dir.canonicalPath], evidence);
            if (isNewest || isActiveJson || isActiveProc || dirsWithComplete.length <= 1) {
              keptVersions.push(dir.name);
              if (!isNewest && (isActiveJson || isActiveProc)) {
                skippedCount += 1;
              }
              continue;
            }
            const tree = await measurePathTree(dir.canonicalPath, this.maxWalkEntries);
            candidates.push({
              path: dir.path,
              allowedRoot: t3Home,
              sizeBytes: tree.sizeBytes,
              mtimeIso: new Date(Math.max(dir.mtimeMs, tree.maxMtimeMs)).toISOString(),
            });
          }
          if (keptVersions.length > 0) {
            keptNotes.push(`codex ${keptVersions.join("/")}`);
          }
        }
      }
    }

    // 4. T3CODE_HOME/tools/chrome-headless-shell/<platform>/<ver>
    {
      const chromeRoot = path.join(t3Home, "tools", "chrome-headless-shell");
      const platformDirs = await listRealSubdirs(chromeRoot);
      const keptVersions: string[] = [];
      for (const platformDir of platformDirs) {
        // Never treat a direct unpacked browser dir as a parent of versioned subdirs.
        const directBin = await fs
          .lstat(path.join(platformDir.canonicalPath, "chrome-headless-shell"))
          .catch(() => null);
        const directExe = await fs
          .lstat(path.join(platformDir.canonicalPath, "chrome-headless-shell.exe"))
          .catch(() => null);
        if (directBin || directExe) {
          keptVersions.push(platformDir.name);
          continue;
        }

        const subdirs = (await listRealSubdirs(platformDir.path)).filter((d) =>
          VERSIONED_SUBDIR_RE.test(d.name),
        );
        if (subdirs.length === 0) continue;
        subdirs.sort(compareToolSemverDesc);
        if (subdirs.length < 2) {
          keptVersions.push(subdirs[0]!.name);
          continue;
        }

        for (let i = 0; i < subdirs.length; i += 1) {
          const dir = subdirs[i]!;
          const isNewest = i === 0;
          const isActiveProc = isDirReferencedByProcesses([dir.path, dir.canonicalPath], evidence);
          if (isNewest || isActiveProc) {
            keptVersions.push(dir.name);
            if (!isNewest && isActiveProc) {
              skippedCount += 1;
            }
            continue;
          }
          const tree = await measurePathTree(dir.canonicalPath, this.maxWalkEntries);
          candidates.push({
            path: dir.path,
            allowedRoot: t3Home,
            sizeBytes: tree.sizeBytes,
            mtimeIso: new Date(Math.max(dir.mtimeMs, tree.maxMtimeMs)).toISOString(),
          });
        }
      }
      if (keptVersions.length > 0) {
        keptNotes.push(`chrome-headless-shell ${keptVersions.join("/")}`);
      }
    }

    return buildCategoryReport({
      id: "old_managed_tools",
      group: "caches",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote: keptNotes.length > 0 ? keptNotes.join(", ") : null,
    });
  }

  private async scanOldSnapshots(options: DiskCleanupScanOptions): Promise<ScannedCategoryData> {
    const snapshots = await this.snapshotService.listSnapshots().catch(() => []);
    const snapshotsDir = path.resolve(this.gatewayEnv.T3GW_SNAPSHOTS_DIR);
    const keepCount = Math.max(0, options.snapshotKeepCount);
    const kept = snapshots.slice(0, keepCount);
    const older = snapshots.slice(keepCount);
    const busy = this.isSnapshotMaintenanceBusy();

    const candidates: CleanupCandidate[] = older.map((snap) => ({
      path: path.join(snapshotsDir, snap.filename || `${snap.id}.tar.gz`),
      allowedRoot: snapshotsDir,
      sizeBytes: Math.max(0, snap.sizeBytes),
      mtimeIso: snap.createdAt ?? null,
      snapshotId: snap.id,
    }));

    let protectedNote: string | null = null;
    if (busy) {
      protectedNote = "Snapshot or runtime update operation is currently in progress";
    } else if (kept.length > 0) {
      protectedNote = `Keeping newest ${kept.length} snapshot(s)`;
    }

    return buildCategoryReport({
      id: "old_snapshots",
      group: "snapshots",
      risk: "caution",
      defaultSelected: false,
      candidates,
      skippedCount: busy ? candidates.length : 0,
      blockedReason: busy ? "busy" : null,
      protectedNote,
    });
  }

  private async hasRecentActivityInDir(
    targetDir: string,
    allowedRoot: string,
    cutoffMs: number,
    maxDepth: number,
    skipTopNames?: ReadonlySet<string>,
  ): Promise<boolean> {
    const rootEntry = await this.verifyContainedEntry(targetDir, allowedRoot);
    if (!rootEntry || rootEntry.stat.isSymbolicLink()) {
      return false;
    }
    if (rootEntry.stat.mtimeMs > cutoffMs) {
      return true;
    }
    if (!rootEntry.stat.isDirectory() || maxDepth <= 0) {
      return false;
    }

    const maxEntries = Math.min(this.maxWalkEntries, MAX_ACTIVITY_WALK_ENTRIES);
    const stack: Array<{ readonly dir: string; readonly depth: number }> = [
      { dir: rootEntry.canonicalPath, depth: 0 },
    ];
    let visited = 0;

    while (stack.length > 0) {
      const current = stack.pop()!;
      let names: string[];
      try {
        names = await fs.readdir(current.dir);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        // Fail closed on unexpected read errors (e.g. EACCES) to avoid deleting active session scratch.
        return true;
      }

      for (const name of names) {
        if (current.depth === 0 && skipTopNames?.has(name)) {
          continue;
        }
        visited += 1;
        if (visited > maxEntries) {
          // Fail closed when directory exceeds bounded inspection budget.
          return true;
        }
        if (visited % WALK_YIELD_EVERY === 0) {
          await yieldEventLoop();
        }
        const childPath = path.join(current.dir, name);
        let st: fsSync.Stats;
        try {
          st = await fs.lstat(childPath);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          continue;
        }
        if (st.mtimeMs > cutoffMs) {
          return true;
        }
        if (st.isDirectory() && current.depth + 1 < maxDepth) {
          stack.push({ dir: childPath, depth: current.depth + 1 });
        }
      }
    }

    return false;
  }

  private async scanAntigravityScratch(
    nowMs: number,
    options: DiskCleanupScanOptions,
    evidence: ActiveProcessEvidence,
  ): Promise<ScannedCategoryData> {
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    let protectedConversations = 0;
    const cutoffMs = nowMs - options.scratchMinAgeDays * ONE_DAY_MS;
    const skipConvDirectNames = new Set<string>(["scratch", ".system_generated"]);

    const agRoot = path.join(t3Home, "userdata", "providers", "antigravity");
    const agRootEntry = await this.verifyContainedEntry(agRoot, t3Home);
    if (!agRootEntry || agRootEntry.stat.isSymbolicLink() || !agRootEntry.stat.isDirectory()) {
      return buildCategoryReport({
        id: "antigravity_scratch",
        group: "logs_and_temp",
        risk: "safe",
        defaultSelected: true,
        candidates,
        skippedCount,
        blockedReason: null,
        protectedNote: null,
      });
    }

    const accountHashes = await fs.readdir(agRootEntry.canonicalPath).catch(() => [] as string[]);
    for (const accountHash of accountHashes) {
      if (accountHash.startsWith(".")) continue;
      const acpDir = path.join(agRoot, accountHash, "antigravity-acp");
      const brainDir = path.join(acpDir, "brain");
      const brainEntry = await this.verifyContainedEntry(brainDir, t3Home);
      if (!brainEntry || brainEntry.stat.isSymbolicLink() || !brainEntry.stat.isDirectory()) {
        continue;
      }

      const convIds = await fs.readdir(brainEntry.canonicalPath).catch(() => [] as string[]);
      for (const convId of convIds) {
        if (convId.startsWith(".")) continue;
        const convDir = path.join(brainDir, convId);
        const convEntry = await this.verifyContainedEntry(convDir, t3Home);
        if (!convEntry || convEntry.stat.isSymbolicLink() || !convEntry.stat.isDirectory()) {
          continue;
        }

        const scratchDir = path.join(convDir, "scratch");
        const scratchEntry = await this.verifyContainedEntry(scratchDir, t3Home);
        if (!scratchEntry) continue;
        if (scratchEntry.stat.isSymbolicLink() || !scratchEntry.stat.isDirectory()) {
          skippedCount += 1;
          continue;
        }

        const convPbPath = path.join(acpDir, "conversations", `${convId}.pb`);
        const convPbEntry = await this.verifyContainedEntry(convPbPath, t3Home);

        // Protection check 1: active conversation ID, open dir/scratch paths, or open .pb file in /proc
        const isActiveInProc =
          evidence.activeCmdlineStrings.some((tok) => tokenReferencesId(tok, convId)) ||
          isDirReferencedByProcesses(
            [convDir, convEntry.canonicalPath, scratchDir, scratchEntry.canonicalPath],
            evidence,
          ) ||
          Boolean(
            convPbEntry &&
              isFileReferencedByActivePaths([convPbPath, convPbEntry.canonicalPath], evidence),
          );
        if (isActiveInProc) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }

        // Protection check 2: brain/<convId> dir mtime & direct files inside brain/<convId> (e.g. *.md updated in-place)
        if (
          await this.hasRecentActivityInDir(convDir, t3Home, cutoffMs, 1, skipConvDirectNames)
        ) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }

        // Protection check 3: <acpDir>/conversations/<convId>.pb
        if (convPbEntry && !convPbEntry.stat.isSymbolicLink() && convPbEntry.stat.mtimeMs > cutoffMs) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }

        // Protection check 4: .system_generated dir, logs (all direct files incl. transcript.jsonl & transcript_full.jsonl),
        // steps, and messages (dir + recent child mtimes).
        const sysGenDir = path.join(convDir, ".system_generated");
        const sysGenActive =
          (await this.hasRecentActivityInDir(sysGenDir, t3Home, cutoffMs, 1)) ||
          (await this.hasRecentActivityInDir(path.join(sysGenDir, "logs"), t3Home, cutoffMs, 1)) ||
          (await this.hasRecentActivityInDir(path.join(sysGenDir, "steps"), t3Home, cutoffMs, 2)) ||
          (await this.hasRecentActivityInDir(
            path.join(sysGenDir, "messages"),
            t3Home,
            cutoffMs,
            2,
          ));
        if (sysGenActive) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }

        // Protection check 5: scratch dir itself or any entry inside scratch has mtime > cutoffMs (fail-closed if truncated)
        const tree = await measurePathTree(scratchEntry.canonicalPath, this.maxWalkEntries);
        if (tree.truncated) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }
        const latestScratchMtime = Math.max(scratchEntry.stat.mtimeMs, tree.maxMtimeMs);
        if (latestScratchMtime > cutoffMs) {
          skippedCount += 1;
          protectedConversations += 1;
          continue;
        }

        candidates.push({
          path: scratchDir,
          allowedRoot: t3Home,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(latestScratchMtime).toISOString(),
        });
      }
    }

    return buildCategoryReport({
      id: "antigravity_scratch",
      group: "logs_and_temp",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote:
        protectedConversations > 0
          ? `Protected ${protectedConversations} active/recent conversation scratch dir(s)`
          : null,
    });
  }

  private async scanRotatedLogs(
    nowMs: number,
    options: DiskCleanupScanOptions,
    evidence: ActiveProcessEvidence,
  ): Promise<ScannedCategoryData> {
    const t3Home = path.resolve(this.gatewayEnv.T3CODE_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    let protectedActiveLogs = 0;
    const cutoffMs = nowMs - options.logMinAgeDays * ONE_DAY_MS;

    // 1. T3CODE_HOME/userdata/logs: server.trace.ndjson.<n> where n >= 2
    const logsDir = path.join(t3Home, "userdata", "logs");
    const logsEntry = await this.verifyContainedEntry(logsDir, t3Home);
    if (logsEntry && !logsEntry.stat.isSymbolicLink() && logsEntry.stat.isDirectory()) {
      const files = await fs.readdir(logsEntry.canonicalPath).catch(() => [] as string[]);
      for (const name of files) {
        const match = ROTATED_TRACE_LOG_RE.exec(name);
        if (!match) continue;
        const seqNum = Number.parseInt(match[1]!, 10);
        if (!Number.isFinite(seqNum) || seqNum < 2) continue;

        const filePath = path.join(logsDir, name);
        const fileEntry = await this.verifyContainedEntry(filePath, t3Home);
        if (!fileEntry) continue;
        if (fileEntry.stat.isSymbolicLink() || !fileEntry.stat.isFile()) {
          skippedCount += 1;
          continue;
        }
        if (isFileReferencedByActivePaths([filePath, fileEntry.canonicalPath], evidence)) {
          skippedCount += 1;
          protectedActiveLogs += 1;
          continue;
        }
        candidates.push({
          path: filePath,
          allowedRoot: t3Home,
          sizeBytes: Math.max(0, fileEntry.stat.size),
          mtimeIso: fileEntry.stat.mtime.toISOString(),
        });
      }
    }

    // 2. T3CODE_HOME/userdata/logs/provider: events.<x>.log[.<n>] older than logMinAgeDays
    const providerLogsDir = path.join(logsDir, "provider");
    const providerLogsEntry = await this.verifyContainedEntry(providerLogsDir, t3Home);
    if (
      providerLogsEntry &&
      !providerLogsEntry.stat.isSymbolicLink() &&
      providerLogsEntry.stat.isDirectory()
    ) {
      const files = await fs.readdir(providerLogsEntry.canonicalPath).catch(() => [] as string[]);
      for (const name of files) {
        if (!PROVIDER_EVENT_LOG_RE.test(name)) continue;
        const filePath = path.join(providerLogsDir, name);
        const fileEntry = await this.verifyContainedEntry(filePath, t3Home);
        if (!fileEntry) continue;
        if (fileEntry.stat.isSymbolicLink() || !fileEntry.stat.isFile()) {
          skippedCount += 1;
          continue;
        }
        if (isFileReferencedByActivePaths([filePath, fileEntry.canonicalPath], evidence)) {
          skippedCount += 1;
          protectedActiveLogs += 1;
          continue;
        }
        if (fileEntry.stat.mtimeMs > cutoffMs) {
          skippedCount += 1;
          continue;
        }
        candidates.push({
          path: filePath,
          allowedRoot: t3Home,
          sizeBytes: Math.max(0, fileEntry.stat.size),
          mtimeIso: fileEntry.stat.mtime.toISOString(),
        });
      }
    }

    // 3. T3CODE_HOME/userdata/providers/antigravity/<accountHash>/antigravity-acp/log: acp-*.log
    const agRoot = path.join(t3Home, "userdata", "providers", "antigravity");
    const agRootEntry = await this.verifyContainedEntry(agRoot, t3Home);
    if (agRootEntry && !agRootEntry.stat.isSymbolicLink() && agRootEntry.stat.isDirectory()) {
      const accountHashes = await fs.readdir(agRootEntry.canonicalPath).catch(() => [] as string[]);
      for (const accountHash of accountHashes) {
        if (accountHash.startsWith(".")) continue;
        const acpLogDir = path.join(agRoot, accountHash, "antigravity-acp", "log");
        const acpLogEntry = await this.verifyContainedEntry(acpLogDir, t3Home);
        if (!acpLogEntry || acpLogEntry.stat.isSymbolicLink() || !acpLogEntry.stat.isDirectory()) {
          continue;
        }
        const files = await fs.readdir(acpLogEntry.canonicalPath).catch(() => [] as string[]);
        for (const name of files) {
          if (!ACP_LOG_RE.test(name)) continue;
          const filePath = path.join(acpLogDir, name);
          const fileEntry = await this.verifyContainedEntry(filePath, t3Home);
          if (!fileEntry) continue;
          if (fileEntry.stat.isSymbolicLink() || !fileEntry.stat.isFile()) {
            skippedCount += 1;
            continue;
          }
          if (isFileReferencedByActivePaths([filePath, fileEntry.canonicalPath], evidence)) {
            skippedCount += 1;
            protectedActiveLogs += 1;
            continue;
          }
          if (fileEntry.stat.mtimeMs > cutoffMs) {
            skippedCount += 1;
            continue;
          }
          candidates.push({
            path: filePath,
            allowedRoot: t3Home,
            sizeBytes: Math.max(0, fileEntry.stat.size),
            mtimeIso: fileEntry.stat.mtime.toISOString(),
          });
        }
      }
    }

    return buildCategoryReport({
      id: "rotated_logs",
      group: "logs_and_temp",
      risk: "safe",
      defaultSelected: true,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote:
        protectedActiveLogs > 0
          ? `Protected ${protectedActiveLogs} active log file(s)`
          : null,
    });
  }

  private async scanV8BrowserCaches(): Promise<ScannedCategoryData> {
    const coderHome = path.resolve(this.gatewayEnv.CODER_HOME);
    const candidates: CleanupCandidate[] = [];
    let skippedCount = 0;
    let protectedNote: string | null = null;

    for (const rel of V8_ALWAYS_CACHE_REL_PATHS) {
      const targetPath = path.join(coderHome, rel);
      const entry = await this.verifyContainedEntry(targetPath, coderHome);
      if (!entry) continue;
      if (entry.stat.isSymbolicLink()) {
        skippedCount += 1;
        continue;
      }
      const tree = await measurePathTree(entry.canonicalPath, this.maxWalkEntries);
      candidates.push({
        path: targetPath,
        allowedRoot: coderHome,
        sizeBytes: tree.sizeBytes,
        mtimeIso: new Date(Math.max(entry.stat.mtimeMs, tree.maxMtimeMs)).toISOString(),
      });
    }

    const desktopState = this.desktopSupervisor.getState();
    const desktopInactive = this.isDesktopInactive();

    if (desktopInactive) {
      for (const rel of V8_DESKTOP_ONLY_CACHE_REL_PATHS) {
        const targetPath = path.join(coderHome, rel);
        const entry = await this.verifyContainedEntry(targetPath, coderHome);
        if (!entry) continue;
        if (entry.stat.isSymbolicLink()) {
          skippedCount += 1;
          continue;
        }
        const tree = await measurePathTree(entry.canonicalPath, this.maxWalkEntries);
        candidates.push({
          path: targetPath,
          allowedRoot: coderHome,
          sizeBytes: tree.sizeBytes,
          mtimeIso: new Date(Math.max(entry.stat.mtimeMs, tree.maxMtimeMs)).toISOString(),
          desktopOnly: true,
        });
      }
    } else {
      for (const rel of V8_DESKTOP_ONLY_CACHE_REL_PATHS) {
        const targetPath = path.join(coderHome, rel);
        const entry = await this.verifyContainedEntry(targetPath, coderHome);
        if (entry) {
          skippedCount += 1;
        }
      }
      protectedNote = `Desktop is ${desktopState}; skipped t3-chromium and Mesa shader caches`;
    }

    return buildCategoryReport({
      id: "v8_browser_caches",
      group: "caches",
      risk: "caution",
      defaultSelected: false,
      candidates,
      skippedCount,
      blockedReason: null,
      protectedNote,
    });
  }
}
