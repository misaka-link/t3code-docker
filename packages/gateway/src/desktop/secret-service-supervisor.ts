import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { GatewayEnv } from "@t3-docker/shared";
import type { ConfigStore } from "../config/config-store.js";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import { writeFileAtomic } from "../utils/atomic-fs.js";
import { runWorkerCommand, wrapPrivilegeDrop } from "../utils/cli-runner.js";
import {
  extractLibsecretFromKeyringIni,
  isBinaryOrUnsupportedKeyring,
  mergeDesktopKeyringIni,
} from "./keyring-ini.js";

export const DEFAULT_DBUS_RUNTIME_DIR = "/run/t3-dbus";

export interface SecretServiceSessionProvider {
  getSessionEnv(): Readonly<Record<string, string>>;
}

export interface SecretServiceSupervisorOptions {
  readonly runtimeDir?: string;
  readonly fallbackRuntimeDir?: string;
  readonly dbusBinary?: string;
  readonly dbusSendBinary?: string;
  readonly restartBaseDelayMs?: number;
  readonly maxRestartDelayMs?: number;
  readonly readyTimeoutMs?: number;
  readonly adoptedHealthIntervalMs?: number;
  readonly log?: (line: string) => void;
}

function missingAsNull(err: NodeJS.ErrnoException): null {
  if (err.code === "ENOENT") return null;
  throw err;
}

function ignoreExisting(err: NodeJS.ErrnoException): void {
  if (err.code !== "EEXIST") throw err;
}

// runWorkerCommand has no stdin. Pass only the new INI entries in the worker's
// environment, keeping existing credentials and key material out of argv.
const KEYRING_WORKER = `
  const fs = require("node:fs");
  const path = require("node:path");
  const crypto = require("node:crypto");
  const [dir, link, digest] = process.argv.slice(1);
  const file = path.join(dir, "login.keyring");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.env.KEYRING_ENTRIES) {
    const raw = digest ? fs.readFileSync(file) : Buffer.alloc(0);
    if (digest ? crypto.createHash("sha256").update(raw).digest("hex") !== digest : fs.existsSync(file)) {
      throw new Error("Keyring changed during startup");
    }
    const tmp = file + "." + crypto.randomUUID() + ".tmp";
    try {
      const prefix = raw.toString("utf8").trim() ? raw : Buffer.alloc(0);
      const body = Buffer.concat([prefix, Buffer.from(process.env.KEYRING_ENTRIES)]);
      fs.writeFileSync(tmp, body, { flag: "wx", mode: 0o600, flush: true });
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  try {
    fs.writeFileSync(path.join(dir, "default"), "login", { flag: "wx", mode: 0o600 });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  fs.mkdirSync(path.dirname(link), { recursive: true, mode: 0o700 });
  try {
    fs.symlinkSync(dir, link);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
`;

async function terminateGroup(child: ChildProcess, graceMs: number): Promise<void> {
  const pid = child.pid;
  if (!pid) return;
  // The bus leader may have already exited while activated services remain.
  const signal = (sig: NodeJS.Signals | 0): boolean => {
    try {
      if (process.platform === "win32") return child.kill(sig);
      return process.kill(-pid, sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw err;
    }
  };
  if (!signal("SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  while (signal(0)) {
    if (Date.now() >= deadline) {
      if (signal("SIGKILL") && child.exitCode === null && child.signalCode === null) {
        await once(child, "exit");
      }
      break;
    }
    await delay(25);
  }
}

export class SecretServiceSupervisor implements SecretServiceSessionProvider {
  public readonly supported: boolean;
  private readonly configuredRuntimeDir: string;
  private activeRuntimeDir: string;
  private readonly dropPrivileges: boolean;
  private readonly log: (line: string) => void;
  private mutex: Promise<void> = Promise.resolve();
  private keyringSecret: string | null = null;
  private child: ChildProcess | null = null;
  private ready = false;
  private runtimeDirReady = false;
  private adoptedExisting = false;
  private desiredRunning = false;
  private consecutiveCrashes = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private adoptedHealthTimer: NodeJS.Timeout | null = null;

  public constructor(
    private readonly gatewayEnv: GatewayEnv,
    private readonly configStore: ConfigStore,
    private readonly options: SecretServiceSupervisorOptions = {},
  ) {
    this.supported = gatewayEnv.T3GW_VARIANT === "full";
    this.configuredRuntimeDir = options.runtimeDir ?? DEFAULT_DBUS_RUNTIME_DIR;
    this.activeRuntimeDir = this.configuredRuntimeDir;
    this.dropPrivileges =
      process.platform === "linux" && !!gatewayEnv.CODER_USER && process.getuid?.() === 0;
    this.log = options.log ?? ((line) => console.warn(`[secret-service] ${line}`));
  }

  public get socketPath(): string {
    return path.join(this.activeRuntimeDir, "bus");
  }

  public get dbusAddress(): string {
    return `unix:path=${this.socketPath}`;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public getSessionEnv(): Readonly<Record<string, string>> {
    return this.supported && (this.ready || (this.desiredRunning && this.runtimeDirReady))
      ? { DBUS_SESSION_BUS_ADDRESS: this.dbusAddress }
      : {};
  }

  public getKeyringSecret(): string | null {
    return this.keyringSecret;
  }

  public async ensureKeyringSecret(options?: { readonly forceRefresh?: boolean }): Promise<string | null> {
    return this.withMutex(() => this.ensureKeyringSecretLocked(options?.forceRefresh === true));
  }

  private async ensureKeyringSecretLocked(forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && this.keyringSecret !== null) return this.keyringSecret;
    const dir = path.join(this.gatewayEnv.T3CODE_HOME, ".keyrings");
    const file = path.join(dir, "login.keyring");
    const raw = await fs.readFile(file).catch(missingAsNull);
    if (this.ready || this.child !== null) {
      this.keyringSecret =
        raw && !isBinaryOrUnsupportedKeyring(raw)
          ? extractLibsecretFromKeyringIni(raw.toString("utf8"))
          : null;
      return this.keyringSecret;
    }

    const result = mergeDesktopKeyringIni(raw, crypto.randomBytes(16).toString("base64"));
    if (result.action === "skip-unsupported") {
      this.keyringSecret = null;
      this.log("Skipping binary or unsupported login.keyring. Existing contents will be preserved.");
      return null;
    }

    const link = path.join(this.gatewayEnv.CODER_HOME, ".local", "share", "keyrings");
    if (this.dropPrivileges) {
      const original = raw?.toString("utf8") ?? "";
      const entries = result.content?.slice(original.trim() ? original.length : 0) ?? "";
      const digest = raw ? crypto.createHash("sha256").update(raw).digest("hex") : "";
      const res = await runWorkerCommand({
        command: process.execPath,
        args: ["-e", KEYRING_WORKER, dir, link, digest],
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        extraEnv: { KEYRING_ENTRIES: entries },
        cwd: "/tmp",
        timeoutMs: 5_000,
      });
      if (res.code !== 0) throw new Error(`Keyring setup failed (worker exit ${res.code})`);
    } else {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (result.content !== undefined) await writeFileAtomic(file, result.content, 0o600);
      await fs
        .writeFile(path.join(dir, "default"), "login", { flag: "wx", mode: 0o600 })
        .catch(ignoreExisting);
      await fs.mkdir(path.dirname(link), { recursive: true, mode: 0o700 });
      await fs.symlink(dir, link, "dir").catch(ignoreExisting);
    }
    this.keyringSecret = result.secret;
    return this.keyringSecret;
  }

  public async start(): Promise<void> {
    if (!this.supported || (process.platform !== "linux" && !this.options.dbusBinary)) return;
    return this.withMutex(async () => {
      this.desiredRunning = true;
      this.clearRestart();
      await this.startLocked();
    });
  }

  private async startLocked(): Promise<void> {
    if (this.ready && (await this.probeSocket(this.socketPath))) return;
    this.ready = false;
    this.clearAdoptedHealthMonitor();
    if (this.child) {
      const child = this.child;
      this.child = null;
      await terminateGroup(child, 3_000);
    }

    const uid = await this.prepareRuntimeDir();
    this.runtimeDirReady = true;

    const socket = await fs.lstat(this.socketPath).catch(missingAsNull);
    if (socket) {
      if (socket.isSymbolicLink()) {
        throw new Error(`Refusing symlinked D-Bus socket: ${this.socketPath}`);
      }
      if (await this.probeSocket(this.socketPath)) {
        if (uid !== undefined && socket.uid !== uid) {
          throw new Error(`Unexpected owner for live D-Bus socket: ${this.socketPath}`);
        }
        this.adoptedExisting = true;
        this.ready = true;
        this.startAdoptedHealthMonitor();
        // Read-only extraction only after marking ready so we never mutate login.keyring while an adopted daemon is live.
        await this.ensureKeyringSecretLocked().catch((err: unknown) => {
          this.log(`Keyring read failed while adopting live bus: ${String(err)}`);
        });
        return;
      }
      await fs.rm(this.socketPath, { force: true });
    }

    this.adoptedExisting = false;
    await this.ensureKeyringSecretLocked().catch((err: unknown) => {
      this.log(`Keyring preparation failed: ${String(err)}`);
    });
    await this.spawnBus();
  }

  private async prepareRuntimeDir(): Promise<number | undefined> {
    let uid = process.getuid?.();
    let gid = process.getgid?.();
    if (this.dropPrivileges) {
      const id = async (flag: string) => {
        const { stdout } = await promisify(execFile)("/usr/bin/id", [
          flag, "--", this.gatewayEnv.CODER_USER,
        ]);
        return Number(stdout.trim());
      };
      [uid, gid] = await Promise.all([id("-u"), id("-g")]);
    }
    const prepare = async (dir: string) => {
      const stat = await fs.lstat(dir).catch(missingAsNull);
      if (stat?.isSymbolicLink()) {
        throw new Error(`Refusing symlinked D-Bus runtime directory: ${dir}`);
      }
      if (!stat) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const handle = await fs.open(
        dir,
        fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW,
      );
      try {
        const current = await handle.stat();
        if (uid !== undefined && gid !== undefined && (current.uid !== uid || current.gid !== gid)) {
          await handle.chown(uid, gid);
        }
        await handle.chmod(0o700);
      } finally {
        await handle.close();
      }
      this.activeRuntimeDir = dir;
    };
    try {
      await prepare(this.configuredRuntimeDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        this.configuredRuntimeDir !== DEFAULT_DBUS_RUNTIME_DIR ||
        (code !== "EACCES" && code !== "EROFS" && code !== "EPERM")
      ) {
        throw err;
      }
      await prepare(
        this.options.fallbackRuntimeDir ?? path.join(this.gatewayEnv.T3CODE_HOME, ".runtime-dbus"),
      );
    }
    return uid;
  }

  private async probeSocket(socketPath: string): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.createConnection(socketPath);
      const finish = (live: boolean) => {
        socket.destroy();
        resolve(live);
      };
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
      socket.setTimeout(250, () => finish(false));
    });
  }

  private async spawnBus(): Promise<void> {
    const wrapped = wrapPrivilegeDrop(
      this.options.dbusBinary ?? "dbus-daemon",
      ["--session", `--address=${this.dbusAddress}`, "--nofork"],
      this.gatewayEnv.CODER_USER,
    );
    const child = spawn(wrapped.cmd, wrapped.args, {
      env: buildCleanWorkerEnv({
        gatewayEnv: this.gatewayEnv,
        workerEnv: this.configStore.get().workerEnv,
        extraEnv: { XDG_RUNTIME_DIR: this.activeRuntimeDir },
      }),
      cwd: this.activeRuntimeDir,
      detached: process.platform !== "win32",
      stdio: ["ignore", "ignore", "pipe"],
    });
    this.child = child;
    child.stderr.on("data", (data: Buffer) => this.log(data.toString("utf8").trimEnd()));
    let startupError: Error | undefined;
    child.once("error", (err) => {
      startupError = err;
    });
    const deadline = Date.now() + (this.options.readyTimeoutMs ?? 5_000);
    try {
      while (true) {
        const live = await this.probeSocket(this.socketPath);
        if (startupError) throw startupError;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(
            `dbus-daemon exited before becoming ready (${child.signalCode ?? child.exitCode})`,
          );
        }
        if (live) break;
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for D-Bus at ${this.socketPath}`);
        }
        await delay(40);
      }
    } catch (err) {
      this.child = null;
      await terminateGroup(child, 500);
      await this.removeStaleSocket();
      if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") {
        this.desiredRunning = false;
      } else {
        this.scheduleRestart();
      }
      throw err;
    }

    this.ready = true;
    const startedAtMs = Date.now();
    child.once("exit", () => {
      if (this.child !== child) return;
      this.ready = false;
      const uptime = Date.now() - startedAtMs;
      void this.withMutex(async () => {
        if (this.child !== child) return;
        this.child = null;
        if (!this.desiredRunning) return;
        try {
          await terminateGroup(child, 500);
          await this.removeStaleSocket();
        } finally {
          this.scheduleRestart(uptime);
        }
      }).catch((err: unknown) => this.log(`D-Bus cleanup failed: ${String(err)}`));
    });
  }

  private async removeStaleSocket(): Promise<void> {
    if (!(await this.probeSocket(this.socketPath))) {
      await fs.rm(this.socketPath, { force: true });
    }
  }

  private scheduleRestart(uptime = 0): void {
    if (!this.desiredRunning) return;
    this.consecutiveCrashes = uptime >= 30_000 ? 0 : this.consecutiveCrashes + 1;
    const waitMs = Math.min(
      this.options.maxRestartDelayMs ?? 15_000,
      (this.options.restartBaseDelayMs ?? 500) * 2 ** Math.max(0, this.consecutiveCrashes - 1),
    );
    this.log(`D-Bus exited. Restarting in ${waitMs}ms.`);
    const timer = setTimeout(() => {
      void this.withMutex(async () => {
        if (!this.desiredRunning || this.restartTimer !== timer) return;
        this.restartTimer = null;
        await this.startLocked();
      }).catch((err: unknown) => {
        this.log(`D-Bus restart failed: ${String(err)}`);
        if (!this.restartTimer && !this.ready && this.desiredRunning) this.scheduleRestart();
      });
    }, waitMs);
    this.restartTimer = timer;
    timer.unref?.();
  }

  private clearRestart(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private startAdoptedHealthMonitor(): void {
    this.clearAdoptedHealthMonitor();
    const intervalMs = this.options.adoptedHealthIntervalMs ?? 5_000;
    const timer = setInterval(() => {
      if (!this.adoptedExisting || !this.ready || !this.desiredRunning) {
        this.clearAdoptedHealthMonitor();
        return;
      }
      void this.probeSocket(this.socketPath).then((live) => {
        if (live) return;
        void this.withMutex(async () => {
          if (!this.adoptedExisting || !this.ready || !this.desiredRunning || this.adoptedHealthTimer !== timer) {
            return;
          }
          if (await this.probeSocket(this.socketPath)) return;
          this.clearAdoptedHealthMonitor();
          this.ready = false;
          this.adoptedExisting = false;
          await this.removeStaleSocket();
          this.scheduleRestart();
        }).catch((err: unknown) => this.log(`Adopted D-Bus recovery check failed: ${String(err)}`));
      });
    }, intervalMs);
    this.adoptedHealthTimer = timer;
    timer.unref?.();
  }

  private clearAdoptedHealthMonitor(): void {
    if (this.adoptedHealthTimer) clearInterval(this.adoptedHealthTimer);
    this.adoptedHealthTimer = null;
  }

  public async ensureKeyringUnlocked(): Promise<boolean> {
    if (!this.supported || !this.ready) return false;
    // D-Bus activation keeps a single foreground daemon in the bus process group.
    const res = await runWorkerCommand({
      command: this.options.dbusSendBinary ?? "dbus-send",
      args: [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.secrets",
        "/org/freedesktop/secrets",
        "org.freedesktop.Secret.Service.Unlock",
        "array:objpath:/org/freedesktop/secrets/collection/login",
      ],
      gatewayEnv: this.gatewayEnv,
      workerEnv: this.configStore.get().workerEnv,
      extraEnv: { ...this.getSessionEnv(), XDG_RUNTIME_DIR: this.activeRuntimeDir },
      cwd: "/tmp",
      timeoutMs: 5_000,
    }).catch((err: unknown) => {
      this.log(`Keyring unlock failed: ${String(err)}`);
      return { code: 1 };
    });
    return res.code === 0;
  }

  public async shutdown(): Promise<void> {
    return this.withMutex(async () => {
      this.desiredRunning = false;
      this.runtimeDirReady = false;
      this.clearRestart();
      this.clearAdoptedHealthMonitor();
      this.ready = false;
      const wasAdopted = this.adoptedExisting;
      this.adoptedExisting = false;
      const child = this.child;
      this.child = null;
      if (child) {
        await terminateGroup(child, 3_000);
        if (!wasAdopted) await this.removeStaleSocket();
      }
    });
  }

  private async withMutex<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutex.then(fn);
    this.mutex = result.then(() => undefined, () => undefined);
    return result;
  }
}
