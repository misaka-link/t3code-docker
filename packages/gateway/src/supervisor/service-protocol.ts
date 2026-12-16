import { execFile, spawn } from "node:child_process";
import * as crypto from "node:crypto";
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

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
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
  return value.type === "prepared" && typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

const DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
const RESTORE_MARKER = ".restore-pending";
const ONLINE_BACKUP_WAL_HEADROOM_BYTES = 2 * 128 * 1024 * 1024;
const GIB = 1024 ** 3;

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
  return path.join(databaseBackupRootDir(gatewayDataDir), updateId);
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
  const handle = await fs.open(filePath, "r+");
  try {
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

  for (const suffix of DB_FILE_SUFFIXES) {
    const checkPath = suffix === "" ? resolvedTarget : `${resolvedTarget}${suffix}`;
    const st = await fs.lstat(checkPath).catch((err: unknown) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    });
    if (st && (st.isSymbolicLink() || !st.isFile())) {
      throw new Error(`Database target ${checkPath} is not a regular file.`);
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
    // Never fall back to coder-writable mirror for `pending` updates (which carry `dbPath`)
    try {
      const rawMirror = await fs.readFile(serviceStateMirrorPath(t3HomeDir), "utf8");
      const parsedMirror = parseServiceState(rawMirror);
      if (parsedMirror && parsedMirror.update?.status !== "pending") {
        return parsedMirror;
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
    if (entry.includes(".staging")) {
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

export async function backupDatabaseForTrial(
  t3HomeDir: string,
  pending: PendingServiceUpdate,
  gatewayDataDir?: string,
): Promise<void> {
  const { resolvedTarget } = await validateSafeCoderDatabasePath(t3HomeDir, pending.dbPath);
  const rootDir = gatewayDataDir ?? path.join(t3HomeDir, "runtime");
  const backupDir = gatewayDataDir
    ? databaseBackupDir(gatewayDataDir, pending.id)
    : path.join(rootDir, "db-backup", pending.id);
  if (await fileExists(backupDir)) return;

  const stagingDir = `${backupDir}.staging.${crypto.randomBytes(4).toString("hex")}`;
  await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });

  try {
    for (const suffix of DB_FILE_SUFFIXES) {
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
      await copyFilePreferReflink(source, dest);
      await syncFile(dest);
    }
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
  const dir = gatewayDataDir
    ? databaseBackupDir(gatewayDataDir, updateId)
    : path.join(t3HomeDir, "runtime", "db-backup", updateId);
  return fileExists(path.join(dir, RESTORE_MARKER));
}

export async function restoreDatabaseFromTrialBackup(
  t3HomeDir: string,
  pending: PendingServiceUpdate,
  coderUser?: string,
  gatewayDataDir?: string,
): Promise<void> {
  const dir = gatewayDataDir
    ? databaseBackupDir(gatewayDataDir, pending.id)
    : path.join(t3HomeDir, "runtime", "db-backup", pending.id);
  if (!(await fileExists(dir))) return;

  const mainBackup = databaseBackupFile(dir, "");
  if (!(await fileExists(mainBackup))) {
    throw new Error(`Trial database backup ${dir} is missing primary database file.`);
  }

  const { requestedPath, resolvedTarget, userdataReal } = await validateSafeCoderDatabasePath(
    t3HomeDir,
    pending.dbPath,
  );

  const markerPath = path.join(dir, RESTORE_MARKER);
  if (!(await fileExists(markerPath))) {
    await writeDurableFile(markerPath, "1\n", 0o600);
  }

  const targetDir = path.dirname(resolvedTarget);
  await fs.mkdir(targetDir, { recursive: true, mode: 0o755 });
  await chownPathToCoderIfRoot(targetDir, coderUser, false);
  const dirsToSync = new Set<string>([path.dirname(requestedPath), targetDir]);

  for (const suffix of DB_FILE_SUFFIXES) {
    const livePath = suffix === "" ? requestedPath : `${resolvedTarget}${suffix}`;
    if (livePath !== `${requestedPath}${suffix}`) {
      const straySidecar = `${requestedPath}${suffix}`;
      if (isStrictlyInsideDirectory(userdataReal, straySidecar)) {
        await fs.rm(straySidecar, { force: true });
      }
    }
    const backupSource = databaseBackupFile(dir, suffix);
    if (await fileExists(backupSource)) {
      const writeTarget = suffix === "" ? resolvedTarget : livePath;
      if (!isStrictlyInsideDirectory(userdataReal, writeTarget)) {
        throw new Error(`Refusing to restore database file outside userdata: ${writeTarget}`);
      }
      const existing = await fs.lstat(writeTarget).catch((err: unknown) => {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw err;
      });
      if (existing && (existing.isSymbolicLink() || existing.isDirectory())) {
        throw new Error(`Refusing to overwrite non-regular file at ${writeTarget}`);
      }
      await copyFilePreferReflink(backupSource, writeTarget);
      await fs.chmod(writeTarget, 0o600);
      await chownPathToCoderIfRoot(writeTarget, coderUser, false);
      await syncFile(writeTarget);
      dirsToSync.add(path.dirname(writeTarget));
    } else {
      await fs.rm(livePath, { force: true });
    }
  }

  for (const syncDir of dirsToSync) {
    await syncDirectory(syncDir);
  }
}

export async function discardDatabaseTrialBackup(
  t3HomeDir: string,
  updateId: string,
  gatewayDataDir?: string,
  rmFn: typeof fs.rm = fs.rm,
): Promise<void> {
  const dir = gatewayDataDir
    ? databaseBackupDir(gatewayDataDir, updateId)
    : path.join(t3HomeDir, "runtime", "db-backup", updateId);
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
