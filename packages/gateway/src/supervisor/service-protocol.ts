import { execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileExists } from "../utils/atomic-fs.js";

export const SERVICE_LAUNCHER_PROTOCOL = 4 as const;
export type SupportedLauncherProtocol = 3 | typeof SERVICE_LAUNCHER_PROTOCOL;

export const SERVICE_LAUNCHER_CONTEXT_ENV = "T3_SERVICE_LAUNCHER_CONTEXT";
export const SERVICE_STATE_FILE = "service-state.json";
export const SERVICE_STOP_MARKER_FILE = ".service-stopping";

export interface PendingServiceUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  readonly status: "pending";
}

export interface TerminalServiceUpdateOutcome {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly status: "committed" | "rolled-back" | "failed";
  readonly reason?: string;
}

export type ServiceUpdateRecord = PendingServiceUpdate | TerminalServiceUpdateOutcome;

export interface ServiceState {
  readonly protocol: typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly activeVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export interface ServiceLauncherContext {
  readonly protocol: SupportedLauncherProtocol;
  readonly childVersion: string;
  readonly update?: ServiceUpdateRecord;
  readonly waitsForMigrations?: boolean;
}

export type ServiceLauncherChildMessage =
  | {
      readonly type: "request-update";
      readonly targetVersion: string;
      readonly dbPath: string;
    }
  | {
      readonly type: "prepared";
      readonly updateId: string;
    }
  | {
      readonly type: "migrating";
      readonly updateId: string;
    };

export type ServiceLauncherParentMessage =
  | {
      readonly type: "update-accepted";
      readonly updateId: string;
    }
  | {
      readonly type: "update-rejected";
      readonly reason: string;
    }
  | {
      readonly type: "committed";
      readonly updateId: string;
    }
  | {
      readonly type: "stop";
    };

const SEMVER_NUMBER = "(?:0|[1-9]\\d*)";
const SEMVER_PRERELEASE = `(?:${SEMVER_NUMBER}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const EXACT_SERVICE_VERSION = new RegExp(
  `^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(?:-${SEMVER_PRERELEASE}(?:\\.${SEMVER_PRERELEASE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export function isSupportedLauncherProtocol(
  protocol: unknown,
): protocol is SupportedLauncherProtocol {
  return protocol === 3 || protocol === SERVICE_LAUNCHER_PROTOCOL;
}

export function isExactServiceVersion(version: string): boolean {
  return EXACT_SERVICE_VERSION.test(version);
}

export function compareExactServiceVersions(left: string, right: string): number {
  const parse = (version: string) => {
    const withoutBuild = version.split("+", 1)[0] ?? version;
    const separator = withoutBuild.indexOf("-");
    const core = separator === -1 ? withoutBuild : withoutBuild.slice(0, separator);
    const prerelease = separator === -1 ? undefined : withoutBuild.slice(separator + 1);
    const [major = "0", minor = "0", patch = "0"] = core.split(".");
    return {
      core: [BigInt(major), BigInt(minor), BigInt(patch)] as const,
      prerelease: prerelease?.split(".") ?? [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    const x = a.core[index] ?? 0n;
    const y = b.core[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  const count = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < count; index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) < BigInt(y) ? -1 : 1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const SAFE_UPDATE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeUpdateId(id: string): boolean {
  return (
    SAFE_UPDATE_ID_RE.test(id) &&
    !id.includes("..") &&
    !id.includes(".staging") &&
    !id.endsWith(".retained")
  );
}

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    !isSafeUpdateId(id) ||
    typeof fromVersion !== "string" ||
    !isExactServiceVersion(fromVersion) ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion)
  ) {
    return undefined;
  }
  if (status === "pending") {
    return typeof value.dbPath === "string" && value.dbPath.trim() !== ""
      ? { id, fromVersion, targetVersion, dbPath: value.dbPath, status }
      : undefined;
  }
  if (
    (status === "committed" || status === "rolled-back" || status === "failed") &&
    (value.reason === undefined || (typeof value.reason === "string" && value.reason.trim() !== ""))
  ) {
    return {
      id,
      fromVersion,
      targetVersion,
      status,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  return undefined;
}

export function parseServiceState(raw: string): ServiceState | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return undefined;
    // Adopt legacy protocol-2 state cleanly (activeVersion only)
    if (
      Object.keys(value).length === 2 &&
      value.protocol === 2 &&
      typeof value.activeVersion === "string" &&
      isExactServiceVersion(value.activeVersion)
    ) {
      return {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: value.activeVersion,
      };
    }
    const update = value.update === undefined ? undefined : decodeServiceUpdate(value.update);
    if (
      !isSupportedLauncherProtocol(value.protocol) ||
      typeof value.activeVersion !== "string" ||
      !isExactServiceVersion(value.activeVersion) ||
      (value.update !== undefined && update === undefined) ||
      (update !== undefined &&
        compareExactServiceVersions(update.targetVersion, update.fromVersion) <= 0) ||
      (update?.status === "pending" && update.fromVersion !== value.activeVersion) ||
      (update?.status === "committed" && update.targetVersion !== value.activeVersion) ||
      ((update?.status === "rolled-back" || update?.status === "failed") &&
        update.fromVersion !== value.activeVersion)
    ) {
      return undefined;
    }
    return {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: value.activeVersion,
      ...(update === undefined ? {} : { update }),
    };
  } catch {
    return undefined;
  }
}

export function decodeServiceLauncherContext(raw: string): ServiceLauncherContext | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      !isSupportedLauncherProtocol(parsed.protocol) ||
      typeof parsed.childVersion !== "string" ||
      !isExactServiceVersion(parsed.childVersion)
    ) {
      return undefined;
    }
    const update = parsed.update === undefined ? undefined : decodeServiceUpdate(parsed.update);
    if (parsed.update !== undefined && update === undefined) return undefined;
    const selectedVersion =
      update?.status === "pending" || update?.status === "committed"
        ? update.targetVersion
        : update === undefined
          ? parsed.childVersion
          : update.fromVersion;
    if (parsed.childVersion !== selectedVersion) {
      return undefined;
    }
    return {
      protocol: parsed.protocol,
      childVersion: parsed.childVersion,
      ...(update === undefined ? {} : { update }),
      ...(parsed.waitsForMigrations === true ? { waitsForMigrations: true } : {}),
    };
  } catch {
    return undefined;
  }
}

export function encodeServiceLauncherContext(ctx: ServiceLauncherContext): string {
  return JSON.stringify(ctx);
}

export function decodeServiceLauncherChildMessage(
  value: unknown,
): ServiceLauncherChildMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "request-update" &&
    typeof value.targetVersion === "string" &&
    typeof value.dbPath === "string"
  ) {
    return { type: value.type, targetVersion: value.targetVersion, dbPath: value.dbPath };
  }
  return (value.type === "prepared" || value.type === "migrating") &&
    typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const BACKUP_DB_SUFFIXES = ["", "-wal"] as const;
const LIVE_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;
const RESTORE_MARKER = ".restore-pending";
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 * 1024;
const GIB = 1024 ** 3;

interface MinimalDatabaseSyncOptions {
  readonly readOnly?: boolean;
}

interface MinimalDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): { get(): Record<string, unknown> | undefined };
  close(): void;
}

type MinimalDatabaseSyncCtor = new (
  location: string,
  options?: MinimalDatabaseSyncOptions,
) => MinimalDatabaseSync;

interface MinimalNodeSqliteModule {
  readonly DatabaseSync?: MinimalDatabaseSyncCtor;
}

async function loadNodeSqlite(): Promise<MinimalDatabaseSyncCtor | undefined> {
  const specifier: string = "node:sqlite";
  const mod = (await import(specifier).catch(() => undefined)) as
    | MinimalNodeSqliteModule
    | undefined;
  return typeof mod?.DatabaseSync === "function" ? mod.DatabaseSync : undefined;
}

function minimalHelperEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
  };
}

function isSqliteBusyError(err: unknown): boolean {
  const code = (err as { errcode?: unknown } | null)?.errcode;
  if (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

function shouldDropToCoder(coderUser?: string): coderUser is string {
  return (
    process.platform === "linux" &&
    Boolean(coderUser) &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  );
}

let cachedCoderIds: { user: string; uid: number; gid: number } | null = null;

async function resolveCoderIds(
  coderUser?: string,
): Promise<{ uid: number; gid: number } | null> {
  if (!shouldDropToCoder(coderUser)) return null;
  if (cachedCoderIds && cachedCoderIds.user === coderUser) {
    return { uid: cachedCoderIds.uid, gid: cachedCoderIds.gid };
  }
  const readId = (flag: "-u" | "-g") =>
    new Promise<number | null>((resolve) => {
      execFile("id", [flag, coderUser], (err, stdout) => {
        if (err) return resolve(null);
        const parsed = Number.parseInt(stdout.trim(), 10);
        resolve(Number.isFinite(parsed) && parsed >= 0 ? parsed : null);
      });
    });
  const [uid, gid] = await Promise.all([readId("-u"), readId("-g")]);
  if (uid === null || gid === null) return null;
  cachedCoderIds = { user: coderUser, uid, gid };
  return { uid, gid };
}

async function tryLockDatabaseExclusiveAsCoder(
  dbPath: string,
  coderUser: string,
  waitMs: number,
): Promise<(() => void) | "busy" | undefined> {
  const script = `
const fs = require("node:fs");
const dbPath = process.argv[1];
const waitMs = Number(process.argv[2]) || 0;
if (!fs.existsSync(dbPath)) { process.stdout.write("NONE\\n"); process.exit(0); }
(async () => {
  const mod = await import("node:sqlite").catch(() => null);
  if (!mod || typeof mod.DatabaseSync !== "function") { process.stdout.write("NONE\\n"); process.exit(0); }
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    let db;
    try {
      db = new mod.DatabaseSync(dbPath);
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      const row = db.prepare("PRAGMA journal_mode = DELETE").get();
      if (String((row && row.journal_mode) || "").toLowerCase() === "delete") {
        db.exec("BEGIN EXCLUSIVE");
        process.stdout.write("LOCKED\\n");
        const clean = () => { try { db.close(); } catch {} process.exit(0); };
        process.stdin.resume();
        process.stdin.once("end", clean);
        process.stdin.once("close", clean);
        process.once("SIGTERM", clean);
        return;
      }
      db.close();
    } catch (err) {
      try { if (db) db.close(); } catch {}
      const code = err && err.errcode;
      const msg = err && err.message ? err.message : String(err);
      const busy = (typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6)) || /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(msg);
      if (!busy) { process.stdout.write("NONE\\n"); process.exit(0); }
    }
    if (Date.now() >= deadline) { process.stdout.write("BUSY\\n"); process.exit(0); }
    await new Promise((r) => setTimeout(r, Math.min(100, Math.max(1, deadline - Date.now()))));
  }
})().catch(() => { process.stdout.write("NONE\\n"); process.exit(0); });
`;
  return new Promise((resolve) => {
    const child = spawn(
      "gosu",
      [coderUser, process.execPath, "-e", script, dbPath, String(waitMs)],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    child.stdin?.on("error", () => undefined);
    let settled = false;
    let buf = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve(undefined);
    }, Math.max(5_000, waitMs + 4_000));

    const finish = (outcome: (() => void) | "busy" | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const token = buf.slice(0, nl).trim();
      if (token === "LOCKED") {
        let closed = false;
        finish(() => {
          if (closed) return;
          closed = true;
          try {
            child.stdin?.end();
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        });
      } else if (token === "BUSY") {
        finish("busy");
      } else {
        finish(undefined);
      }
    });
    child.once("error", () => finish(undefined));
    child.once("close", () => finish(undefined));
  });
}

export async function tryLockDatabaseExclusive(
  dbPath: string,
  waitMs = 2_500,
  coderUser?: string,
): Promise<(() => void) | "busy" | undefined> {
  if (shouldDropToCoder(coderUser)) {
    return tryLockDatabaseExclusiveAsCoder(dbPath, coderUser, waitMs);
  }
  if (!(await fileExists(dbPath))) {
    return undefined;
  }
  const DatabaseSync = await loadNodeSqlite();
  if (!DatabaseSync) {
    return undefined;
  }

  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    let db: MinimalDatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA locking_mode = EXCLUSIVE");
      const row = db.prepare("PRAGMA journal_mode = DELETE").get();
      if (String(row?.journal_mode ?? "").toLowerCase() === "delete") {
        db.exec("BEGIN EXCLUSIVE");
        const lockedDb = db;
        db = undefined;
        let closed = false;
        return () => {
          if (closed) return;
          closed = true;
          try {
            lockedDb.close();
          } catch {
            // ignore close errors
          }
        };
      }
      db.close();
      db = undefined;
    } catch (err) {
      try {
        db?.close();
      } catch {
        // ignore close errors
      }
      db = undefined;
      if (!isSqliteBusyError(err)) {
        return undefined;
      }
    }

    if (Date.now() >= deadline) {
      return "busy";
    }
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(100, Math.max(1, deadline - Date.now()))),
    );
  }
}

export function serviceStateMirrorPath(t3HomeDir: string): string {
  return path.join(t3HomeDir, "runtime", SERVICE_STATE_FILE);
}

export function authoritativeServiceStatePath(gatewayDataDir: string): string {
  return path.join(gatewayDataDir, "supervisor", SERVICE_STATE_FILE);
}

export function serviceStopMarkerPath(t3HomeDir: string): string {
  return path.join(t3HomeDir, "runtime", SERVICE_STOP_MARKER_FILE);
}

export function databaseBackupRootDir(gatewayDataDir: string): string {
  return path.join(gatewayDataDir, "supervisor", "db-backup");
}

export function databaseBackupDir(gatewayDataDir: string, updateId: string): string {
  if (!isSafeUpdateId(updateId)) {
    throw new Error(`Unsafe update identifier for database backup path: ${updateId}`);
  }
  const root = databaseBackupRootDir(gatewayDataDir);
  const resolved = path.join(root, updateId);
  if (!isStrictlyInsideDirectory(root, resolved)) {
    throw new Error(`Database backup directory escapes backup root: ${resolved}`);
  }
  return resolved;
}

function resolveSafeBackupDir(
  t3HomeDir: string,
  updateId: string,
  gatewayDataDir?: string,
): string {
  if (gatewayDataDir) {
    return databaseBackupDir(gatewayDataDir, updateId);
  }
  if (!isSafeUpdateId(updateId)) {
    throw new Error(`Unsafe update identifier for database backup path: ${updateId}`);
  }
  const root = path.join(t3HomeDir, "runtime", "db-backup");
  const resolved = path.join(root, updateId);
  if (!isStrictlyInsideDirectory(root, resolved)) {
    throw new Error(`Database backup directory escapes backup root: ${resolved}`);
  }
  return resolved;
}

function databaseBackupFile(backupDir: string, suffix: (typeof DB_FILE_SUFFIXES)[number]): string {
  return path.join(backupDir, suffix === "" ? "database" : `database${suffix}`);
}

export async function chownPathToCoderIfRoot(
  targetPath: string,
  coderUser?: string,
  recursive = false,
): Promise<void> {
  if (
    process.platform !== "linux" ||
    !coderUser ||
    typeof process.getuid !== "function" ||
    process.getuid() !== 0
  ) {
    return;
  }
  await new Promise<void>((resolve) => {
    const args = recursive
      ? ["-RP", `${coderUser}:${coderUser}`, targetPath]
      : ["-h", `${coderUser}:${coderUser}`, targetPath];
    const child = spawn("chown", args, { stdio: "ignore" });
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
}

async function syncFile(filePath: string): Promise<void> {
  const flags =
    fsSync.constants.O_RDONLY |
    (fsSync.constants.O_NOFOLLOW ?? 0) |
    (fsSync.constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(filePath, flags);
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing to sync non-regular file: ${filePath}`);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(dirPath: string): Promise<void> {
  if (process.platform === "win32") return;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(dirPath, "r");
    await handle.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EINVAL") throw err;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeDurableFile(
  filePath: string,
  contents: string | Uint8Array,
  mode: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}`,
  );
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tempPath, "wx", mode);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(tempPath, filePath);
    await syncDirectory(dir);
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Ensures `runtimeDir` (`$T3CODE_HOME/runtime`) is a real directory inside `$T3CODE_HOME`
 * (rejecting symlinks planted by unprivileged processes) before mirroring status files.
 */
async function ensureSafeRuntimeDir(t3HomeDir: string, coderUser?: string): Promise<string> {
  await fs.mkdir(t3HomeDir, { recursive: true, mode: 0o755 });
  const homeStat = await fs.lstat(t3HomeDir);
  if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
    throw new Error(`Unsafe T3CODE_HOME directory: ${t3HomeDir}`);
  }
  const runtimeDir = path.join(t3HomeDir, "runtime");
  const existing = await fs.lstat(runtimeDir).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw new Error(`Refusing to follow symlinked or non-directory runtime path: ${runtimeDir}`);
  }
  if (!existing) {
    await fs.mkdir(runtimeDir, { mode: 0o755 });
    await chownPathToCoderIfRoot(runtimeDir, coderUser, false);
  }
  return runtimeDir;
}

async function writeSafeCoderMirrorFile(
  t3HomeDir: string,
  fileName: string,
  contents: string,
  coderUser?: string,
): Promise<void> {
  const runtimeDir = await ensureSafeRuntimeDir(t3HomeDir, coderUser);
  const target = path.join(runtimeDir, fileName);
  const targetStat = await fs.lstat(target).catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  });
  if (targetStat && (targetStat.isSymbolicLink() || targetStat.isDirectory())) {
    await fs.rm(target, { recursive: true, force: true });
  }
  const tempPath = path.join(runtimeDir, `.${fileName}.${process.pid}.${crypto.randomUUID()}`);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tempPath, "wx", 0o644);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chownPathToCoderIfRoot(tempPath, coderUser, false);
    await fs.rename(tempPath, target);
    await syncDirectory(runtimeDir);
  } finally {
    await handle?.close().catch(() => undefined);
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Resolves symlink hops step-by-step even when the final target file is temporarily missing
 * (matching upstream `restoreTarget` in `serviceLauncher.ts`).
 */
export async function resolveRestoreTarget(filePath: string): Promise<string> {
  let current = path.resolve(filePath);
  for (let hops = 0; hops < 40; hops += 1) {
    try {
      return await fs.realpath(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    const link = await fs.readlink(current).catch((err: unknown) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw err;
    });
    if (link === undefined) return current;
    const parentReal = await fs.realpath(path.dirname(current));
    current = path.isAbsolute(link) ? link : path.join(parentReal, link);
  }
  throw new Error(`Too many symbolic links resolving ${filePath}.`);
}

function isStrictlyInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Validates that `dbPath` and its resolved target reside strictly within `$T3CODE_HOME/userdata`
 * so root backup/restore logic can never read, overwrite, chmod, chown, or delete files outside
 * the unprivileged `userdata` boundary.
 */
export async function validateSafeCoderDatabasePath(
  t3HomeDir: string,
  dbPath: string,
): Promise<{ readonly requestedPath: string; readonly resolvedTarget: string; readonly userdataReal: string }> {
  if (!path.isAbsolute(dbPath)) {
    throw new Error("The requested database path is not absolute.");
  }
  await fs.mkdir(path.join(t3HomeDir, "userdata"), { recursive: true, mode: 0o755 });
  const homeStat = await fs.lstat(t3HomeDir);
  if (homeStat.isSymbolicLink()) {
    throw new Error("Unsafe symlinked T3CODE_HOME.");
  }
  const userdataDir = path.join(t3HomeDir, "userdata");
  const userdataStat = await fs.lstat(userdataDir);
  if (userdataStat.isSymbolicLink() || !userdataStat.isDirectory()) {
    throw new Error("Unsafe symlinked userdata directory.");
  }
  const userdataReal = await fs.realpath(userdataDir);
  const requestedPath = path.resolve(dbPath);
  const parentReal = await fs.realpath(path.dirname(requestedPath)).catch(() => null);
  if (
    !parentReal ||
    (parentReal !== userdataReal && !isStrictlyInsideDirectory(userdataReal, parentReal))
  ) {
    throw new Error("Database path must reside within $T3CODE_HOME/userdata.");
  }
  const normalizedRequested = path.join(parentReal, path.basename(requestedPath));
  if (!isStrictlyInsideDirectory(userdataReal, normalizedRequested)) {
    throw new Error("Database path must reside within $T3CODE_HOME/userdata.");
  }

  const resolvedTarget = await resolveRestoreTarget(normalizedRequested);
  if (!isStrictlyInsideDirectory(userdataReal, resolvedTarget)) {
    throw new Error("Database symlink target escapes $T3CODE_HOME/userdata.");
  }

  for (const suffix of [...DB_FILE_SUFFIXES, "-journal"] as const) {
    const checkPath = suffix === "" ? resolvedTarget : `${resolvedTarget}${suffix}`;
    const st = await fs.lstat(checkPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      throw new Error(`Database target ${checkPath} is not a regular file.`);
    }
  }
  if (normalizedRequested !== resolvedTarget) {
    for (const suffix of LIVE_SIDECAR_SUFFIXES) {
      const checkSidecar = `${normalizedRequested}${suffix}`;
      const st = await fs.lstat(checkSidecar).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new Error(`Database target ${checkSidecar} is not a regular file.`);
      }
    }
  }

  return { requestedPath: normalizedRequested, resolvedTarget, userdataReal };
}

export async function readPersistedServiceState(
  t3HomeDir: string,
  gatewayDataDir?: string,
): Promise<ServiceState | undefined> {
  if (gatewayDataDir) {
    try {
      const rawAuth = await fs.readFile(authoritativeServiceStatePath(gatewayDataDir), "utf8");
      const parsedAuth = parseServiceState(rawAuth);
      if (parsedAuth) return parsedAuth;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return undefined;
      }
    }
    // Never trust `update` records from coder-writable mirror (only adopt activeVersion)
    try {
      const rawMirror = await fs.readFile(serviceStateMirrorPath(t3HomeDir), "utf8");
      const parsedMirror = parseServiceState(rawMirror);
      if (parsedMirror && parsedMirror.update?.status !== "pending") {
        return {
          protocol: parsedMirror.protocol,
          activeVersion: parsedMirror.activeVersion,
        };
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  try {
    const raw = await fs.readFile(serviceStateMirrorPath(t3HomeDir), "utf8");
    return parseServiceState(raw);
  } catch {
    return undefined;
  }
}

export async function writePersistedServiceState(
  t3HomeDir: string,
  state: ServiceState,
  coderUser?: string,
  gatewayDataDir?: string,
): Promise<void> {
  const serialized = `${JSON.stringify(state, null, 2)}\n`;
  if (gatewayDataDir) {
    await writeDurableFile(authoritativeServiceStatePath(gatewayDataDir), serialized, 0o600);
  }
  await writeSafeCoderMirrorFile(t3HomeDir, SERVICE_STATE_FILE, serialized, coderUser);
}

export async function writeServiceStopMarker(
  t3HomeDir: string,
  coderUser?: string,
): Promise<void> {
  await writeSafeCoderMirrorFile(t3HomeDir, SERVICE_STOP_MARKER_FILE, "", coderUser);
}

export async function clearServiceStopMarker(t3HomeDir: string): Promise<void> {
  const marker = serviceStopMarkerPath(t3HomeDir);
  const st = await fs.lstat(marker).catch(() => null);
  if (st && !st.isDirectory()) {
    await fs.rm(marker, { force: true }).catch(() => undefined);
  }
}

async function runCpReflink(source: string, destination: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  return new Promise((resolve) => {
    execFile("cp", ["--reflink=auto", source, destination], (error) => resolve(error === null));
  });
}

async function copyFilePreferReflink(source: string, destination: string): Promise<void> {
  if (await runCpReflink(source, destination)) return;
  await fs.copyFile(source, destination);
}

async function statDatabaseFilesBytes(t3HomeDir: string, dbPath: string): Promise<number> {
  const { resolvedTarget } = await validateSafeCoderDatabasePath(t3HomeDir, dbPath);
  let total = 0;
  for (const suffix of DB_FILE_SUFFIXES) {
    const candidate = suffix === "" ? resolvedTarget : `${resolvedTarget}${suffix}`;
    const st = await fs.stat(candidate).catch((err: unknown) => {
      if (suffix !== "" && (err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    });
    if (st) total += st.size;
  }
  return total;
}

export async function checkDatabaseBackupSpace(
  t3HomeDir: string,
  dbPath: string,
  extraRequiredBytes = 0,
  gatewayDataDir?: string,
): Promise<string | undefined> {
  const backupRoot = gatewayDataDir
    ? databaseBackupRootDir(gatewayDataDir)
    : path.join(t3HomeDir, "runtime", "db-backup");
  await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });

  const entries = await fs.readdir(backupRoot).catch(() => []);
  for (const entry of entries) {
    if (entry.includes(".staging") || entry.endsWith(".retained")) {
      await fs.rm(path.join(backupRoot, entry), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const [dbSizeBytes, backupStats, homeStats] = await Promise.all([
    statDatabaseFilesBytes(t3HomeDir, dbPath),
    fs.statfs(backupRoot),
    fs.statfs(t3HomeDir),
  ]);
  const freeBackupBytes = Number(backupStats.bavail) * Number(backupStats.bsize);
  const freeHomeBytes = Number(homeStats.bavail) * Number(homeStats.bsize);
  const neededBackupBytes = Math.ceil(dbSizeBytes * 1.05) + ONLINE_BACKUP_WAL_HEADROOM_BYTES;
  const neededHomeBytes = neededBackupBytes + Math.max(0, extraRequiredBytes);

  if (freeBackupBytes >= neededBackupBytes && freeHomeBytes >= neededHomeBytes) {
    return undefined;
  }
  const gb = (bytes: number) => (bytes / GIB).toFixed(1);
  const needed = freeBackupBytes < neededBackupBytes ? neededBackupBytes : neededHomeBytes;
  const free = freeBackupBytes < neededBackupBytes ? freeBackupBytes : freeHomeBytes;
  return `Not enough free disk space before updating: ${gb(needed)} GB needed, ${gb(free)} GB free. Free up disk space and try again. The server was not stopped.`;
}

async function assertOpenFdInsideDirectory(
  handle: fs.FileHandle,
  rootReal: string,
  options?: { readonly verifyCoderOwner?: string | undefined },
): Promise<void> {
  const st = await handle.stat();
  if (!st.isFile()) {
    throw new Error("Opened database descriptor is not a regular file.");
  }
  if (process.platform === "linux") {
    const fdPath = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => null);
    if (!fdPath) {
      throw new Error("Unable to verify opened database descriptor path via /proc/self/fd.");
    }
    const cleanPath = fdPath.replace(/ \(deleted\)$/, "");
    if (!isStrictlyInsideDirectory(rootReal, cleanPath)) {
      throw new Error(`Opened database descriptor escaped userdata boundary: ${cleanPath}`);
    }
  }
  if (shouldDropToCoder(options?.verifyCoderOwner)) {
    const coderIds = await resolveCoderIds(options.verifyCoderOwner);
    if (!coderIds) {
      throw new Error(`Could not resolve UID for coder user "${options.verifyCoderOwner}".`);
    }
    if (st.uid !== coderIds.uid) {
      throw new Error(
        `Opened database descriptor owner UID ${st.uid} does not match expected coder UID ${coderIds.uid}.`,
      );
    }
  }
}

async function copyBetweenFileHandles(
  srcHandle: fs.FileHandle,
  dstHandle: fs.FileHandle,
  signal?: AbortSignal,
): Promise<void> {
  const buf = Buffer.allocUnsafe(256 * 1024);
  let position = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await srcHandle.read(buf, 0, buf.length, position);
    if (bytesRead <= 0) break;
    let offset = 0;
    while (offset < bytesRead) {
      signal?.throwIfAborted();
      const { bytesWritten } = await dstHandle.write(buf, offset, bytesRead - offset);
      offset += bytesWritten;
    }
    position += bytesRead;
  }
}

async function copyUserdataSourceNoFollow(
  sourcePath: string,
  destBackupPath: string,
  userdataReal: string,
  signal?: AbortSignal,
  coderUser?: string,
): Promise<void> {
  signal?.throwIfAborted();
  const readFlags =
    fsSync.constants.O_RDONLY |
    (fsSync.constants.O_NOFOLLOW ?? 0) |
    (fsSync.constants.O_NONBLOCK ?? 0);
  const srcHandle = await fs.open(sourcePath, readFlags);
  let dstHandle: fs.FileHandle | undefined;
  let createdDest = false;
  try {
    await assertOpenFdInsideDirectory(srcHandle, userdataReal, {
      verifyCoderOwner: coderUser,
    });
    signal?.throwIfAborted();
    dstHandle = await fs.open(destBackupPath, "wx", 0o600);
    createdDest = true;
    await copyBetweenFileHandles(srcHandle, dstHandle, signal);
    signal?.throwIfAborted();
    await dstHandle.sync();
  } catch (err) {
    await dstHandle?.close().catch(() => undefined);
    dstHandle = undefined;
    if (createdDest) {
      await fs.rm(destBackupPath, { force: true }).catch(() => undefined);
    }
    throw err;
  } finally {
    await dstHandle?.close().catch(() => undefined);
    await srcHandle.close().catch(() => undefined);
  }
}

export interface StartOnlineDatabaseBackupOptions {
  readonly t3HomeDir: string;
  readonly pending: PendingServiceUpdate;
  readonly signal: AbortSignal;
  readonly coderUser?: string | undefined;
  readonly gatewayDataDir?: string | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

export interface OnlineDatabaseBackupHandle {
  finalize(): Promise<boolean>;
  abort(): Promise<void>;
}

interface OnlineSnapshotHolder {
  readonly pagesBytes: number;
  isAlive(): boolean;
  release(): Promise<void>;
}

interface SqliteHeadFingerprint {
  readonly pageCount: number;
  readonly freelistCount: number;
  readonly schemaVersion: number;
  readonly schemaCount: number;
  readonly hasEvents: boolean;
  readonly maxSeq: string | null;
}

async function acquireOnlineWalSnapshotAsCoder(
  dbPath: string,
  coderUser: string,
  signal: AbortSignal,
): Promise<OnlineSnapshotHolder | undefined> {
  if (signal.aborted) return undefined;
  const script = `
const dbPath = process.argv[1];
(async () => {
  const mod = await import("node:sqlite").catch(() => null);
  if (!mod || typeof mod.DatabaseSync !== "function") {
    process.stdout.write("UNAVAILABLE\\n");
    process.exit(0);
  }
  let db;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;");
    const jm = db.prepare("PRAGMA journal_mode").get();
    if (String((jm && jm.journal_mode) || "").toLowerCase() !== "wal") {
      db.close();
      process.stdout.write("NOT_WAL\\n");
      process.exit(0);
    }
    db.exec("BEGIN");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    const pcRow = db.prepare("SELECT page_count FROM pragma_page_count").get();
    const psRow = db.prepare("SELECT page_size FROM pragma_page_size").get();
    const pc = Number(pcRow && pcRow.page_count);
    const ps = Number(psRow && psRow.page_size);
    if (!Number.isFinite(pc) || pc <= 0 || !Number.isFinite(ps) || ps <= 0) {
      db.close();
      process.stdout.write("INVALID\\n");
      process.exit(1);
    }
    process.stdout.write("READY " + String(pc * ps) + "\\n");
    let cleaned = false;
    const clean = () => {
      if (cleaned) return;
      cleaned = true;
      try { db.exec("ROLLBACK"); } catch {}
      try { db.close(); } catch {}
      process.exit(0);
    };
    const safetyTimer = setTimeout(clean, 30 * 60_000);
    if (safetyTimer.unref) safetyTimer.unref();
    process.stdin.resume();
    process.stdin.once("end", clean);
    process.stdin.once("close", clean);
    process.once("SIGTERM", clean);
    process.once("SIGINT", clean);
  } catch {
    try { if (db) db.close(); } catch {}
    process.stdout.write("ERR\\n");
    process.exit(1);
  }
})().catch(() => process.exit(1));
`;

  return new Promise((resolve) => {
    const child = spawn(
      "gosu",
      [coderUser, process.execPath, "-e", script, dbPath],
      {
        stdio: ["pipe", "pipe", "ignore"],
        env: minimalHelperEnv(),
      },
    );
    child.stdin?.on("error", () => undefined);
    let settled = false;
    let buf = "";
    let releasing = false;
    let releasePromise: Promise<void> | undefined;

    const killImmediate = () => {
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    };

    const onStartupAbort = () => {
      if (settled) return;
      killImmediate();
      finish(undefined);
    };

    const startupTimer = setTimeout(() => {
      if (settled) return;
      killImmediate();
      finish(undefined);
    }, 10_000);

    const finish = (outcome: OnlineSnapshotHolder | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(startupTimer);
      signal.removeEventListener("abort", onStartupAbort);
      resolve(outcome);
    };

    signal.addEventListener("abort", onStartupAbort, { once: true });

    const release = (): Promise<void> => {
      releasing = true;
      if (releasePromise) return releasePromise;
      releasePromise = new Promise<void>((res) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          res();
          return;
        }
        let done = false;
        let termTimer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        const doneFn = () => {
          if (done) return;
          done = true;
          if (termTimer) clearTimeout(termTimer);
          if (killTimer) clearTimeout(killTimer);
          res();
        };
        child.once("close", doneFn);
        child.once("error", doneFn);
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        termTimer = setTimeout(() => {
          if (!done && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGTERM");
            } catch {
              // ignore
            }
          }
        }, 2_000);
        killTimer = setTimeout(() => {
          if (!done && child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
          }
        }, 5_000);
      });
      return releasePromise;
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (settled) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const line = buf.slice(0, nl).trim();
      if (line.startsWith("READY ")) {
        const pagesBytes = Number(line.slice("READY ".length).trim());
        if (Number.isFinite(pagesBytes) && pagesBytes > 0) {
          finish({
            pagesBytes,
            isAlive: () => !releasing && child.exitCode === null && child.signalCode === null,
            release,
          });
          return;
        }
      }
      void release();
      finish(undefined);
    });
    child.once("error", () => finish(undefined));
    child.once("close", () => finish(undefined));
  });
}

async function acquireOnlineWalSnapshotInProcess(
  dbPath: string,
  signal: AbortSignal,
): Promise<OnlineSnapshotHolder | undefined> {
  if (signal.aborted) return undefined;
  const DatabaseSync = await loadNodeSqlite();
  if (!DatabaseSync) return undefined;

  let db: MinimalDatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;");
    const jmRow = db.prepare("PRAGMA journal_mode").get();
    if (String(jmRow?.journal_mode ?? "").toLowerCase() !== "wal") {
      db.close();
      return undefined;
    }
    db.exec("BEGIN");
    db.prepare("SELECT count(*) FROM sqlite_schema").get();
    const pcRow = db.prepare("SELECT page_count FROM pragma_page_count").get();
    const psRow = db.prepare("SELECT page_size FROM pragma_page_size").get();
    const pageCount = Number(pcRow?.page_count);
    const pageSize = Number(psRow?.page_size);
    if (!Number.isFinite(pageCount) || pageCount <= 0 || !Number.isFinite(pageSize) || pageSize <= 0) {
      db.close();
      return undefined;
    }
    const lockedDb = db;
    db = undefined;
    let closed = false;
    return {
      pagesBytes: pageCount * pageSize,
      isAlive: () => !closed,
      release: async () => {
        if (closed) return;
        closed = true;
        try {
          lockedDb.exec("ROLLBACK");
        } catch {
          // ignore
        }
        try {
          lockedDb.close();
        } catch {
          // ignore
        }
      },
    };
  } catch {
    try {
      db?.close();
    } catch {
      // ignore
    }
    return undefined;
  }
}

async function acquireOnlineWalSnapshot(
  dbPath: string,
  coderUser: string | undefined,
  signal: AbortSignal,
): Promise<OnlineSnapshotHolder | undefined> {
  if (shouldDropToCoder(coderUser)) {
    return acquireOnlineWalSnapshotAsCoder(dbPath, coderUser, signal);
  }
  return acquireOnlineWalSnapshotInProcess(dbPath, signal);
}

/**
 * Probes SQLite head metadata in an isolated short-lived subprocess with `trusted_schema = OFF`,
 * `query_only = ON`, `busy_timeout = 3000`, virtual-table exclusion, and a hard 15s timeout so
 * untrusted or multi-GB WAL recovery can never block the gateway event loop.
 */
async function probeSqliteHeadSubprocess(
  dbPath: string,
  coderUser: string | undefined,
  signal: AbortSignal,
): Promise<SqliteHeadFingerprint | undefined> {
  if (signal.aborted) return undefined;
  const script = `
const dbPath = process.argv[1];
(async () => {
  const mod = await import("node:sqlite").catch(() => null);
  if (!mod || typeof mod.DatabaseSync !== "function") process.exit(1);
  let db;
  try {
    db = new mod.DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;");
    const pageCount = Number(db.prepare("SELECT page_count FROM pragma_page_count").get()?.page_count);
    const freelistCount = Number(db.prepare("SELECT freelist_count FROM pragma_freelist_count").get()?.freelist_count);
    const schemaVersion = Number(db.prepare("PRAGMA schema_version").get()?.schema_version);
    const schemaCount = Number(db.prepare("SELECT count(*) AS count FROM sqlite_schema").get()?.count);
    const hasEvents = Boolean(
      db.prepare(
        "SELECT 1 AS present FROM sqlite_schema WHERE type = 'table' AND name = 'orchestration_events' AND (sql IS NULL OR lower(sql) NOT LIKE 'create virtual table%')"
      ).get()
    );
    let maxSeq = null;
    if (hasEvents) {
      const cols = db.prepare("PRAGMA table_info('orchestration_events')").all();
      const hasSeqCol = Array.isArray(cols) && cols.some((col) => col && col.name === "sequence");
      if (hasSeqCol) {
        const row = db.prepare("SELECT MAX(sequence) AS max_seq FROM orchestration_events").get();
        maxSeq = row && row.max_seq !== null && row.max_seq !== undefined ? String(row.max_seq) : null;
      }
    }
    db.close();
    db = undefined;
    if (
      !Number.isFinite(pageCount) ||
      !Number.isFinite(freelistCount) ||
      !Number.isFinite(schemaVersion) ||
      !Number.isFinite(schemaCount)
    ) {
      process.exit(1);
    }
    process.stdout.write(
      JSON.stringify({ pageCount, freelistCount, schemaVersion, schemaCount, hasEvents, maxSeq }) + "\\n"
    );
  } catch {
    try { if (db) db.close(); } catch {}
    process.exit(1);
  }
})().catch(() => process.exit(1));
`;

  const dropToCoder = shouldDropToCoder(coderUser);
  const cmd = dropToCoder ? "gosu" : process.execPath;
  const args = dropToCoder
    ? [coderUser, process.execPath, "-e", script, dbPath]
    : ["-e", script, dbPath];

  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      stdio: ["ignore", "pipe", "ignore"],
      env: minimalHelperEnv(),
    });
    let settled = false;
    let stdout = "";

    const finish = (res: SqliteHeadFingerprint | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(res);
    };

    const onAbort = () => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(undefined);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish(undefined);
    }, 15_000);

    signal.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    child.once("error", () => finish(undefined));
    child.once("close", (code) => {
      if (code !== 0) {
        finish(undefined);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout.trim());
        if (
          isRecord(parsed) &&
          typeof parsed.pageCount === "number" &&
          Number.isFinite(parsed.pageCount) &&
          typeof parsed.freelistCount === "number" &&
          Number.isFinite(parsed.freelistCount) &&
          typeof parsed.schemaVersion === "number" &&
          Number.isFinite(parsed.schemaVersion) &&
          typeof parsed.schemaCount === "number" &&
          Number.isFinite(parsed.schemaCount) &&
          typeof parsed.hasEvents === "boolean" &&
          (parsed.maxSeq === null || typeof parsed.maxSeq === "string")
        ) {
          finish({
            pageCount: parsed.pageCount,
            freelistCount: parsed.freelistCount,
            schemaVersion: parsed.schemaVersion,
            schemaCount: parsed.schemaCount,
            hasEvents: parsed.hasEvents,
            maxSeq: parsed.maxSeq,
          });
          return;
        }
      } catch {
        // ignore
      }
      finish(undefined);
    });
  });
}

/**
 * Performs a two-phase zero-downtime online SQLite WAL pre-backup while the old server stays online:
 * - Phase 1 (`startOnlineDatabaseBackup`): pins a WAL read snapshot (via `gosu coder` when root)
 *   and streams the main DB file into a `0700` staging directory with `O_NOFOLLOW` + fd validation.
 * - Phase 2 (`handle.finalize()`): after the old server exits, copies `-wal`, releases the read
 *   snapshot, verifies size and head consistency (`page_count`, `schema_count`, `orchestration_events`
 *   `MAX(sequence)`), removes stray `-shm`, and atomically commits `stagingDir -> backupDir`.
 *
 * Returns `undefined` if online backup is skipped/failed in Phase 1 (caller falls back to offline
 * `backupDatabaseForTrial`). `finalize()` returns `true` if committed, or `false` on safe fallback.
 */
export async function startOnlineDatabaseBackup(
  options: StartOnlineDatabaseBackupOptions,
): Promise<OnlineDatabaseBackupHandle | undefined> {
  const { t3HomeDir, pending, signal, coderUser, gatewayDataDir, log } = options;
  if (signal.aborted) return undefined;

  let stagingDir: string | undefined;
  let holder: OnlineSnapshotHolder | undefined;

  try {
    const { resolvedTarget, userdataReal } = await validateSafeCoderDatabasePath(
      t3HomeDir,
      pending.dbPath,
    );
    const backupDir = resolveSafeBackupDir(t3HomeDir, pending.id, gatewayDataDir);
    if (await fileExists(backupDir)) {
      return undefined;
    }

    await fs.mkdir(path.dirname(backupDir), { recursive: true, mode: 0o700 });
    stagingDir = `${backupDir}.staging.${crypto.randomBytes(6).toString("hex")}`;
    await fs.mkdir(stagingDir, { mode: 0o700 });

    holder = await acquireOnlineWalSnapshot(resolvedTarget, coderUser, signal);
    if (!holder) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      return undefined;
    }

    const liveStat = await fs.lstat(resolvedTarget);
    if (liveStat.isSymbolicLink() || !liveStat.isFile()) {
      throw new Error(`Primary database ${resolvedTarget} is not a regular file.`);
    }
    const snapshotSize = Math.min(liveStat.size, holder.pagesBytes);

    log?.("[supervisor] Backing up database online while server keeps running...");
    const copyStartedAt = Date.now();
    const mainCopy = databaseBackupFile(stagingDir, "");
    await copyUserdataSourceNoFollow(resolvedTarget, mainCopy, userdataReal, signal, coderUser);

    if (!holder.isAlive()) {
      throw new Error("WAL snapshot holder exited before online copy completed.");
    }

    const elapsedSec = ((Date.now() - copyStartedAt) / 1000).toFixed(1);
    log?.(
      `[supervisor] Online database copy finished in ${elapsedSec}s; stopping server to finalize update.`,
    );

    const activeHolder = holder;
    const activeStagingDir = stagingDir;
    holder = undefined;
    stagingDir = undefined;

    let state: "holding" | "finalizing" | "done" = "holding";
    let abortPromise: Promise<void> | undefined;
    let finalizePromise: Promise<boolean> | undefined;

    const abort = async (): Promise<void> => {
      if (abortPromise) return abortPromise;
      if (state === "finalizing" && finalizePromise) {
        await finalizePromise.catch(() => undefined);
        return;
      }
      if (state === "done") return;
      state = "done";
      signal.removeEventListener("abort", onSignalAbort);
      abortPromise = (async () => {
        await activeHolder.release().catch(() => undefined);
        await fs.rm(activeStagingDir, { recursive: true, force: true }).catch(() => undefined);
      })();
      await abortPromise;
    };

    const onSignalAbort = () => {
      if (state === "holding") {
        void abort();
      }
    };

    if (signal.aborted) {
      await abort();
      return undefined;
    }
    signal.addEventListener("abort", onSignalAbort, { once: true });

    const finalize = async (): Promise<boolean> => {
      if (finalizePromise) return finalizePromise;
      if (signal.aborted || state !== "holding") {
        await abort();
        return false;
      }
      state = "finalizing";
      signal.removeEventListener("abort", onSignalAbort);

      finalizePromise = (async (): Promise<boolean> => {
        try {
          if (!activeHolder.isAlive()) {
            throw new Error("WAL snapshot holder exited before finalization.");
          }
          signal.throwIfAborted();

          const walSource = `${resolvedTarget}-wal`;
          const walCopy = databaseBackupFile(activeStagingDir, "-wal");
          try {
            await copyUserdataSourceNoFollow(walSource, walCopy, userdataReal, signal, coderUser);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              await fs.rm(walCopy, { force: true }).catch(() => undefined);
            } else {
              throw err;
            }
          }

          if (!activeHolder.isAlive()) {
            throw new Error("WAL snapshot holder exited while copying WAL.");
          }
          await activeHolder.release();

          signal.throwIfAborted();
          const mainCopyStat = await fs.stat(mainCopy);
          if (mainCopyStat.size < snapshotSize) {
            throw new Error(
              `Online database backup size mismatch (${mainCopyStat.size} < ${snapshotSize}).`,
            );
          }

          const [liveHead, copyHead] = await Promise.all([
            probeSqliteHeadSubprocess(resolvedTarget, coderUser, signal),
            probeSqliteHeadSubprocess(mainCopy, undefined, signal),
          ]);
          signal.throwIfAborted();

          if (
            !liveHead ||
            !copyHead ||
            liveHead.pageCount !== copyHead.pageCount ||
            liveHead.freelistCount !== copyHead.freelistCount ||
            liveHead.schemaVersion !== copyHead.schemaVersion ||
            liveHead.schemaCount !== copyHead.schemaCount ||
            liveHead.hasEvents !== copyHead.hasEvents ||
            liveHead.maxSeq !== copyHead.maxSeq
          ) {
            throw new Error(
              `Online database backup head consistency mismatch (live=${JSON.stringify(liveHead)}, copy=${JSON.stringify(copyHead)}).`,
            );
          }

          await fs.rm(databaseBackupFile(activeStagingDir, "-shm"), { force: true });
          await syncDirectory(activeStagingDir);

          signal.throwIfAborted();
          if (await fileExists(backupDir)) {
            throw new Error("Target backup directory already exists.");
          }
          await fs.rename(activeStagingDir, backupDir);
          await syncDirectory(path.dirname(backupDir));
          state = "done";
          return true;
        } catch (err) {
          await activeHolder.release().catch(() => undefined);
          await fs.rm(activeStagingDir, { recursive: true, force: true }).catch(() => undefined);
          state = "done";
          if (!signal.aborted) {
            const msg = err instanceof Error ? err.message : String(err);
            log?.(
              `[supervisor] Online database backup finalization failed (${msg}); falling back to offline backup.`,
            );
          }
          return false;
        }
      })();
      return finalizePromise;
    };

    return { finalize, abort };
  } catch (err) {
    if (holder) {
      await holder.release().catch(() => undefined);
    }
    if (stagingDir) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!signal.aborted) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.(
        `[supervisor] Online database pre-backup failed (${msg}); falling back to offline backup.`,
      );
    }
    return undefined;
  }
}

async function writeBackupIntoUserdataNoFollow(params: {
  readonly backupSourcePath: string;
  readonly targetPath: string;
  readonly userdataReal: string;
  readonly coderUser?: string | undefined;
  readonly exclusive: boolean;
}): Promise<void> {
  if (!isStrictlyInsideDirectory(params.userdataReal, params.targetPath)) {
    throw new Error(`Refusing to write database file outside userdata: ${params.targetPath}`);
  }
  const writeFlags =
    fsSync.constants.O_WRONLY |
    fsSync.constants.O_CREAT |
    (params.exclusive ? fsSync.constants.O_EXCL : fsSync.constants.O_TRUNC) |
    (fsSync.constants.O_NOFOLLOW ?? 0);

  const srcHandle = await fs.open(params.backupSourcePath, fsSync.constants.O_RDONLY);
  let dstHandle: fs.FileHandle | undefined;
  try {
    dstHandle = await fs.open(params.targetPath, writeFlags, 0o600);
    await assertOpenFdInsideDirectory(dstHandle, params.userdataReal);
    await copyBetweenFileHandles(srcHandle, dstHandle);
    await dstHandle.chmod(0o600);
    const coderIds = await resolveCoderIds(params.coderUser);
    if (coderIds) {
      await dstHandle.chown(coderIds.uid, coderIds.gid);
    }
    await dstHandle.sync();
  } finally {
    await dstHandle?.close().catch(() => undefined);
    await srcHandle.close().catch(() => undefined);
  }
}

async function ensureSafeUserdataSubdir(
  userdataReal: string,
  targetDir: string,
  coderUser?: string,
): Promise<void> {
  if (targetDir === userdataReal) return;
  if (!isStrictlyInsideDirectory(userdataReal, targetDir)) {
    throw new Error(`Database directory escapes userdata boundary: ${targetDir}`);
  }
  const rel = path.relative(userdataReal, targetDir);
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = userdataReal;
  for (const seg of parts) {
    cursor = path.join(cursor, seg);
    const st = await fs.lstat(cursor).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (!st) {
      await fs.mkdir(cursor, { mode: 0o755 });
      await chownPathToCoderIfRoot(cursor, coderUser, false);
    } else if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Unsafe non-directory component in database path: ${cursor}`);
    }
  }
}

export async function backupDatabaseForTrial(
  t3HomeDir: string,
  pending: PendingServiceUpdate,
  gatewayDataDir?: string,
  coderUser?: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const { resolvedTarget, userdataReal } = await validateSafeCoderDatabasePath(
    t3HomeDir,
    pending.dbPath,
  );
  const backupDir = resolveSafeBackupDir(t3HomeDir, pending.id, gatewayDataDir);
  if (await fileExists(backupDir)) return;

  const stagingDir = `${backupDir}.staging.${crypto.randomBytes(4).toString("hex")}`;
  await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });

  try {
    for (const suffix of BACKUP_DB_SUFFIXES) {
      signal?.throwIfAborted();
      const source = suffix === "" ? resolvedTarget : `${resolvedTarget}${suffix}`;
      if (suffix === "") {
        const st = await fs.lstat(source);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Primary database ${source} is not a regular file.`);
        }
      } else {
        const st = await fs.lstat(source).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw err;
        });
        if (!st) continue;
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`Database sidecar ${source} is not a regular file.`);
        }
      }
      const dest = databaseBackupFile(stagingDir, suffix);
      try {
        await copyUserdataSourceNoFollow(source, dest, userdataReal, signal, coderUser);
      } catch (err) {
        if (suffix !== "" && (err as NodeJS.ErrnoException).code === "ENOENT") {
          await fs.rm(dest, { force: true }).catch(() => undefined);
          continue;
        }
        throw err;
      }
    }
    signal?.throwIfAborted();
    await fs.rename(stagingDir, backupDir);
    await syncDirectory(path.dirname(backupDir));
  } catch (err) {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

export async function isDatabaseRestorePending(
  t3HomeDir: string,
  updateId: string,
  gatewayDataDir?: string,
): Promise<boolean> {
  const dir = resolveSafeBackupDir(t3HomeDir, updateId, gatewayDataDir);
  return fileExists(path.join(dir, RESTORE_MARKER));
}

export interface RestoreDatabaseOptions {
  readonly lockProbe?: (dbPath: string) => Promise<(() => void) | "busy" | undefined>;
}

export async function restoreDatabaseFromTrialBackup(
  t3HomeDir: string,
  pending: PendingServiceUpdate,
  coderUser?: string,
  gatewayDataDir?: string,
  options?: RestoreDatabaseOptions,
): Promise<void> {
  const dir = resolveSafeBackupDir(t3HomeDir, pending.id, gatewayDataDir);
  if (!(await fileExists(dir))) return;

  const mainBackup = databaseBackupFile(dir, "");
  if (!(await fileExists(mainBackup))) {
    throw new Error(`Trial database backup ${dir} is missing primary database file.`);
  }
  const walBackup = databaseBackupFile(dir, "-wal");

  const { requestedPath, resolvedTarget, userdataReal } = await validateSafeCoderDatabasePath(
    t3HomeDir,
    pending.dbPath,
  );
  if (!isStrictlyInsideDirectory(userdataReal, resolvedTarget)) {
    throw new Error(`Refusing to restore database file outside userdata: ${resolvedTarget}`);
  }

  const markerPath = path.join(dir, RESTORE_MARKER);
  if (!(await fileExists(markerPath))) {
    await writeDurableFile(markerPath, "1\n", 0o600);
  }

  const targetDir = path.dirname(resolvedTarget);
  await ensureSafeUserdataSubdir(userdataReal, targetDir, coderUser);
  const dirsToSync = new Set<string>([path.dirname(requestedPath), targetDir]);

  const unlinkSafeNonDir = async (candidate: string): Promise<void> => {
    if (!isStrictlyInsideDirectory(userdataReal, candidate)) return;
    const st = await fs.lstat(candidate).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (!st) return;
    if (st.isDirectory()) {
      throw new Error(`Refusing to unlink directory at database sidecar path: ${candidate}`);
    }
    await fs.unlink(candidate).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    });
  };

  const removeLiveSidecars = async (): Promise<void> => {
    for (const suffix of LIVE_SIDECAR_SUFFIXES) {
      await unlinkSafeNonDir(`${resolvedTarget}${suffix}`);
      if (resolvedTarget !== requestedPath) {
        await unlinkSafeNonDir(`${requestedPath}${suffix}`);
      }
    }
  };

  const lockProbe =
    options?.lockProbe ?? ((p: string) => tryLockDatabaseExclusive(p, 2_500, coderUser));
  const lock = process.platform === "win32" ? undefined : await lockProbe(resolvedTarget);

  if (lock !== "busy") {
    try {
      await removeLiveSidecars();

      const existingMain = await fs.lstat(resolvedTarget).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (existingMain && (existingMain.isSymbolicLink() || existingMain.isDirectory())) {
        throw new Error(`Refusing to overwrite non-regular file at ${resolvedTarget}`);
      }
      await writeBackupIntoUserdataNoFollow({
        backupSourcePath: mainBackup,
        targetPath: resolvedTarget,
        userdataReal,
        coderUser,
        exclusive: false,
      });

      if (await fileExists(walBackup)) {
        const targetWal = `${resolvedTarget}-wal`;
        const existingWal = await fs.lstat(targetWal).catch((err: unknown) => {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw err;
        });
        if (existingWal && (existingWal.isSymbolicLink() || existingWal.isDirectory())) {
          throw new Error(`Refusing to overwrite non-regular file at ${targetWal}`);
        }
        await writeBackupIntoUserdataNoFollow({
          backupSourcePath: walBackup,
          targetPath: targetWal,
          userdataReal,
          coderUser,
          exclusive: false,
        });
        dirsToSync.add(path.dirname(targetWal));
      }
    } finally {
      if (typeof lock === "function") {
        lock();
      }
    }

    await syncFile(resolvedTarget);
    for (const syncDir of dirsToSync) {
      await syncDirectory(syncDir);
    }
    return;
  }

  // Concurrent holder still has resolvedTarget open:
  // 1. Fold mainBackup + walBackup inside private 0700 backup directory (never inside coder-writable userdata!).
  const foldDir = `${dir}.fold.${crypto.randomBytes(6).toString("hex")}`;
  await fs.rm(foldDir, { recursive: true, force: true }).catch(() => undefined);
  await fs.mkdir(foldDir, { recursive: true, mode: 0o700 });

  const safeId = pending.id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const staged = `${resolvedTarget}.restore-${safeId}.${crypto.randomBytes(4).toString("hex")}`;
  if (!isStrictlyInsideDirectory(userdataReal, staged)) {
    await fs.rm(foldDir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(`Refusing to stage database restore outside userdata: ${staged}`);
  }

  const removeStaged = async (): Promise<void> => {
    for (const suffix of ["", ...LIVE_SIDECAR_SUFFIXES] as const) {
      await unlinkSafeNonDir(`${staged}${suffix}`).catch(() => undefined);
    }
  };

  try {
    const foldedMain = path.join(foldDir, "database");
    await copyFilePreferReflink(mainBackup, foldedMain);
    await fs.chmod(foldedMain, 0o600);

    if (await fileExists(walBackup)) {
      const foldedWal = `${foldedMain}-wal`;
      await copyFilePreferReflink(walBackup, foldedWal);
      await fs.chmod(foldedWal, 0o600);

      const DatabaseSync = await loadNodeSqlite();
      if (!DatabaseSync) {
        throw new Error(
          "Cannot fold WAL backup during concurrent database restore: node:sqlite is unavailable.",
        );
      }
      let db: MinimalDatabaseSync | undefined;
      try {
        db = new DatabaseSync(foldedMain);
        const res = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (Number(res?.busy ?? 0) !== 0) {
          throw new Error(`WAL checkpoint on folded restore ${foldedMain} reported busy.`);
        }
      } finally {
        try {
          db?.close();
        } catch {
          // ignore close errors
        }
      }

      const walStat = await fs.lstat(foldedWal).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (walStat && walStat.size !== 0) {
        throw new Error(
          `WAL checkpoint on folded restore ${foldedMain} left ${walStat.size} uncheckpointed bytes.`,
        );
      }
      await fs.rm(foldedWal, { force: true });
      await fs.rm(`${foldedMain}-shm`, { force: true });
    }

    // 2. Write folded single-file DB into userdata with O_EXCL | O_NOFOLLOW + /proc/self/fd validation + fchown.
    await removeStaged();
    await writeBackupIntoUserdataNoFollow({
      backupSourcePath: foldedMain,
      targetPath: staged,
      userdataReal,
      coderUser,
      exclusive: true,
    });

    const unlockStaged = await lockProbe(staged);
    if (unlockStaged === "busy") {
      throw new Error(`Could not lock staged restore ${staged}`);
    }
    try {
      const stagedStat = await fs.lstat(staged);
      if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
        throw new Error(`Staged database restore ${staged} was tampered with.`);
      }
      const existingTarget = await fs.lstat(resolvedTarget).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (existingTarget && (existingTarget.isSymbolicLink() || existingTarget.isDirectory())) {
        throw new Error(`Refusing to overwrite non-regular file at ${resolvedTarget}`);
      }
      await fs.rename(staged, resolvedTarget);
      await removeLiveSidecars();
    } finally {
      if (typeof unlockStaged === "function") {
        unlockStaged();
      }
    }

    for (const suffix of LIVE_SIDECAR_SUFFIXES) {
      await unlinkSafeNonDir(`${staged}${suffix}`).catch(() => undefined);
    }
    await syncFile(resolvedTarget);
  } catch (err) {
    await removeStaged().catch(() => undefined);
    throw err;
  } finally {
    await fs.rm(foldDir, { recursive: true, force: true }).catch(() => undefined);
  }

  for (const syncDir of dirsToSync) {
    await syncDirectory(syncDir);
  }
}

export async function retainDatabaseTrialBackup(
  t3HomeDir: string,
  updateId: string,
  reason?: string,
  gatewayDataDir?: string,
): Promise<void> {
  const dir = resolveSafeBackupDir(t3HomeDir, updateId, gatewayDataDir);
  const existing = await fs.lstat(dir).catch(() => null);
  if (!existing) return;

  const retainedDir = `${dir}.retained`;
  const existingRetained = await fs.lstat(retainedDir).catch(() => null);
  if (existingRetained) {
    const stagingDir = `${retainedDir}.staging.${crypto.randomBytes(4).toString("hex")}`;
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    const renamed = await fs
      .rename(retainedDir, stagingDir)
      .then(() => true)
      .catch(() => false);
    if (renamed) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    } else {
      await fs.rm(retainedDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  await fs.rename(dir, retainedDir);
  await fs
    .writeFile(path.join(retainedDir, ".retained-reason"), `${reason ?? "rollback"}\n`, {
      mode: 0o600,
    })
    .catch(() => undefined);
  await syncDirectory(path.dirname(dir)).catch(() => undefined);
}

export async function discardDatabaseTrialBackup(
  t3HomeDir: string,
  updateId: string,
  gatewayDataDir?: string,
  rmFn: typeof fs.rm = fs.rm,
): Promise<void> {
  const dir = resolveSafeBackupDir(t3HomeDir, updateId, gatewayDataDir);
  const existing = await fs.lstat(dir).catch(() => null);
  if (!existing) return;

  const stagingDir = `${dir}.staging.${crypto.randomBytes(4).toString("hex")}`;
  await rmFn(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  const renamed = await fs
    .rename(dir, stagingDir)
    .then(() => true)
    .catch(() => false);
  if (!renamed) {
    await rmFn(dir, { recursive: true, force: true }).catch(() => undefined);
    return;
  }
  await syncDirectory(path.dirname(dir)).catch(() => undefined);
  await rmFn(stagingDir, { recursive: true, force: true }).catch(() => undefined);
}
