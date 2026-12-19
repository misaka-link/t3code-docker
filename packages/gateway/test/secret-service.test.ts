import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { GatewayEnvSchema } from "@t3-docker/shared";
import { ConfigStore } from "../src/config/config-store.js";
import { DesktopSupervisor } from "../src/desktop/desktop-supervisor.js";
import {
  buildPreseededKeyringIni,
  extractLibsecretFromKeyringIni,
  mergeDesktopKeyringIni,
} from "../src/desktop/keyring-ini.js";
import { SecretServiceSupervisor } from "../src/desktop/secret-service-supervisor.js";
import { T3ProcessSupervisor } from "../src/supervisor/t3-supervisor.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
const services: SecretServiceSupervisor[] = [];

async function makeHome(prefix: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(root);
  const env = GatewayEnvSchema.parse({
    T3GW_VARIANT: "full",
    T3GW_DATA_DIR: path.join(root, "gateway-data"),
    T3CODE_HOME: path.join(root, "t3-home"),
    CODER_HOME: path.join(root, "coder-home"),
    CODER_USER: "",
  });
  const store = new ConfigStore(env);
  await store.init();
  await fs.mkdir(env.T3CODE_HOME, { recursive: true });
  await fs.mkdir(env.CODER_HOME, { recursive: true });
  return { root, env, store };
}

async function makeService(root: string, env: ReturnType<typeof GatewayEnvSchema.parse>, store: ConfigStore,
  options: ConstructorParameters<typeof SecretServiceSupervisor>[2] = {}) {
  const service = new SecretServiceSupervisor(env, store, {
    runtimeDir: path.join(root, "runtime"), restartBaseDelayMs: 100,
    maxRestartDelayMs: 100, log: () => undefined, ...options,
  });
  services.push(service);
  return service;
}

async function hasBinary(name: string): Promise<boolean> {
  try { await execFileAsync("sh", ["-c", `command -v ${name}`]); return true; }
  catch { return false; }
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for condition");
}

async function processIdsContaining(fragment: string): Promise<number[]> {
  const dirs = await fs.readdir("/proc").catch(() => []);
  const ids: number[] = [];
  for (const name of dirs) {
    if (!/^\d+$/.test(name)) continue;
    const cmd = await fs.readFile(`/proc/${name}/cmdline`).catch(() => null);
    if (cmd?.toString().includes(fragment)) ids.push(Number(name));
  }
  return ids;
}

async function countProcessesWithEnv(fragment: string, envEntry: string): Promise<number> {
  const dirs = await fs.readdir("/proc").catch(() => []);
  let count = 0;
  for (const name of dirs) {
    if (!/^\d+$/.test(name)) continue;
    const [cmd, environment] = await Promise.all([
      fs.readFile(`/proc/${name}/cmdline`).catch(() => null),
      fs.readFile(`/proc/${name}/environ`).catch(() => null),
    ]);
    if (cmd?.toString().includes(fragment) && environment?.toString().includes(envEntry)) count += 1;
  }
  return count;
}

afterEach(async () => {
  for (const service of services.splice(0)) await service.shutdown().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("desktop keyring INI merge", () => {
  it.each([null, Buffer.from(""), Buffer.from(" \n\t ")])("preseeds missing or blank keyring", (raw) => {
    const secret = "a deterministic secret";
    const result = mergeDesktopKeyringIni(raw, secret);
    expect(result).toEqual({ action: "write", content: buildPreseededKeyringIni(secret), secret });
    expect(extractLibsecretFromKeyringIni(result.content!)).toBe(secret);
  });

  it("does not duplicate an existing schema even when attributes are ordered value first", () => {
    const ini = `[keyring]\ndisplay-name=login\n\n[7]\nsecret=existing\n\n[7:attribute0]\nvalue=chrome_libsecret_os_crypt_password_v2\nname=xdg:schema\n`;
    expect(mergeDesktopKeyringIni(Buffer.from(ini), "ignored")).toEqual({ action: "noop", secret: "existing" });
  });

  it("appends Chrome items beyond existing GitHub items without changing them", () => {
    const prefix = `[keyring]\ndisplay-name=login\n\n[7]\nsecret=github-token-seven\ndisplay-name=gh:github.com\n\n[7:attribute0]\nname=service\nvalue=gh:github.com\n\n[8]\nsecret=github-token-eight\ndisplay-name=gh:github.com\n`;
    const result = mergeDesktopKeyringIni(Buffer.from(prefix), "new-secret");
    expect(result.action).toBe("write");
    expect(result.content).toContain("[7]\nsecret=github-token-seven\ndisplay-name=gh:github.com");
    expect(result.content).toContain("[8]\nsecret=github-token-eight\ndisplay-name=gh:github.com");
    for (const id of [9, 10, 11, 12]) expect(result.content).toContain(`[${id}]`);
    expect(extractLibsecretFromKeyringIni(result.content!)).toBe("new-secret");
  });

  it("preserves indented CRLF section headers and allocates IDs above them", () => {
    const ini = "  [keyring]\r\ndisplay-name=login\r\n\r\n  [1]\r\nsecret=gh-indented-token\r\ndisplay-name=gh:github.com\r\n";
    const result = mergeDesktopKeyringIni(Buffer.from(ini), "chrome-secret");
    expect(result.action).toBe("write");
    expect(result.content).toContain("  [1]\r\nsecret=gh-indented-token");
    expect(result.content).not.toMatch(/^\[1\]$/m);
    for (const id of [2, 3, 4, 5]) expect(result.content).toContain(`[${id}]`);
    expect(extractLibsecretFromKeyringIni(result.content!)).toBe("chrome-secret");
  });

  it.each([Buffer.from("GnomeKeyring\n\r\0\nopaque"), Buffer.from("[keyring]\0ciphertext"), Buffer.from("not an ini")])(
    "skips unsupported keyring data", (raw) => {
      expect(mergeDesktopKeyringIni(raw, "secret")).toEqual({ action: "skip-unsupported", secret: null });
    },
  );
});

describe("SecretServiceSupervisor", () => {
  it("keeps the headless variant unsupported", async () => {
    const { env, store } = await makeHome("t3gw-secret-headless-");
    const service = new SecretServiceSupervisor({ ...env, T3GW_VARIANT: "headless" }, store);
    services.push(service);
    expect(service.supported).toBe(false);
    await service.start();
    expect(service.isReady()).toBe(false);
    expect(service.getSessionEnv()).toEqual({});
  });

  it("starts, unlocks, recovers and shuts down a live private D-Bus session", async () => {
    if (process.platform !== "linux" || !(await hasBinary("dbus-daemon")) || !(await hasBinary("dbus-send")) || !(await hasBinary("gnome-keyring-daemon"))) return;
    const { root, env, store } = await makeHome("t3gw-secret-live-");
    const keyringDir = path.join(env.T3CODE_HOME, ".keyrings");
    await fs.mkdir(keyringDir, { recursive: true });
    const existing = "[keyring]\ndisplay-name=login\n\n[7]\nsecret=github-token\ndisplay-name=gh:github.com\n";
    await fs.writeFile(path.join(keyringDir, "login.keyring"), existing);
    const service = await makeService(root, env, store);
    await service.start();
    const keyringPath = path.join(keyringDir, "login.keyring");
    const seeded = await fs.readFile(keyringPath, "utf8");
    expect(seeded).toContain(existing.trim());
    expect(seeded).toContain("chrome_libsecret_os_crypt_password_v2");
    expect(service.isReady()).toBe(true);
    expect(service.getSessionEnv()).toEqual({ DBUS_SESSION_BUS_ADDRESS: service.dbusAddress });
    const runtimeStat = await fs.stat(path.dirname(service.socketPath));
    expect(runtimeStat.mode & 0o777).toBe(0o700);
    expect((await fs.stat(service.socketPath)).isSocket()).toBe(true);

    expect(await service.ensureKeyringUnlocked()).toBe(true);
    expect(await service.ensureKeyringUnlocked()).toBe(true);
    const locked = await execFileAsync("dbus-send", ["--session", "--print-reply", "--dest=org.freedesktop.secrets", "/org/freedesktop/secrets/collection/login", "org.freedesktop.DBus.Properties.Get", "string:org.freedesktop.Secret.Collection", "string:Locked"], { env: { ...process.env, ...service.getSessionEnv() } });
    expect(locked.stdout).toContain("false");
    const busEnv = `DBUS_SESSION_BUS_ADDRESS=${service.dbusAddress}`;
    await waitFor(async () => (await countProcessesWithEnv("gnome-keyring-daemon", busEnv)) === 1);
    expect(await countProcessesWithEnv("gnome-keyring-daemon", busEnv)).toBe(1);
    const keyringSnapshot = await fs.readFile(keyringPath);
    expect(await service.ensureKeyringSecret()).toBeTruthy();
    expect(await fs.readFile(keyringPath)).toEqual(keyringSnapshot);

    const oldPid = (service as unknown as { child: { pid?: number } }).child.pid!;
    process.kill(oldPid, "SIGKILL");
    // Even during transient backoff recovery, the stable managed address remains exposed for workers.
    expect(service.getSessionEnv()).toEqual({ DBUS_SESSION_BUS_ADDRESS: service.dbusAddress });
    await waitFor(async () => service.isReady() && (service as unknown as { child: { pid?: number } }).child.pid !== oldPid);
    expect(service.socketPath).toBe(path.join(root, "runtime", "bus"));
    const liveDaemonIds = await processIdsContaining(service.socketPath);
    expect(liveDaemonIds.length).toBeGreaterThanOrEqual(1);

    // forceRefresh picks up keyring secret updates on disk and invalidates cache if replaced with unsupported data.
    const rotated = buildPreseededKeyringIni("rotated-secret");
    await fs.writeFile(keyringPath, rotated, { mode: 0o600 });
    expect(await service.ensureKeyringSecret({ forceRefresh: true })).toBe("rotated-secret");
    await fs.writeFile(keyringPath, Buffer.from("GnomeKeyring\n\r\0\nopaque"), { mode: 0o600 });
    expect(await service.ensureKeyringSecret({ forceRefresh: true })).toBeNull();
    expect(service.getKeyringSecret()).toBeNull();

    await service.shutdown();
    expect(service.isReady()).toBe(false);
    expect(service.getSessionEnv()).toEqual({});
    await expect(fs.stat(service.socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    await waitFor(async () => (await processIdsContaining(service.socketPath)).length === 0);
    // Activated keyring children are in the D-Bus process group and must also be gone.
    await waitFor(async () => (await countProcessesWithEnv("gnome-keyring-daemon", busEnv)) === 0);
  }, 20_000);

  it("adopts an existing live bus without mutating login.keyring and recovers if that bus dies", async () => {
    if (process.platform !== "linux" || !(await hasBinary("dbus-daemon"))) return;
    const { root, env, store } = await makeHome("t3gw-secret-adopt-");
    const keyringDir = path.join(env.T3CODE_HOME, ".keyrings");
    await fs.mkdir(keyringDir, { recursive: true, mode: 0o700 });
    const keyringPath = path.join(keyringDir, "login.keyring");
    const initialKeyring = "[keyring]\ndisplay-name=login\n\n[7]\nsecret=gh-only-token\n";
    await fs.writeFile(keyringPath, initialKeyring, { mode: 0o600 });

    // Start an external live D-Bus session at the exact runtime path before SecretServiceSupervisor starts.
    const runtimeDir = path.join(root, "runtime");
    await fs.mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    const socketPath = path.join(runtimeDir, "bus");
    const externalBus = spawn("dbus-daemon", ["--session", `--address=unix:path=${socketPath}`, "--nofork"], {
      detached: true,
      env: { PATH: process.env.PATH, HOME: env.CODER_HOME, XDG_RUNTIME_DIR: runtimeDir },
      stdio: "ignore",
    });
    try {
      await waitFor(async () => (await fs.stat(socketPath).then((s) => s.isSocket()).catch(() => false)));
      const service = await makeService(root, env, store, { adoptedHealthIntervalMs: 100 });
      await service.start();
      expect(service.isReady()).toBe(true);
      // Adopting a live bus must NOT rewrite login.keyring while its daemon may be active.
      expect(await fs.readFile(keyringPath, "utf8")).toBe(initialKeyring);

      // Kill the external adopted bus and verify the health monitor detects death and spawns a managed replacement.
      process.kill(-externalBus.pid!, "SIGKILL");
      await waitFor(async () => Boolean((service as unknown as { child: { pid?: number } | null }).child?.pid) && service.isReady(), 6_000);
      expect(service.isReady()).toBe(true);
      expect(await fs.readFile(keyringPath, "utf8")).toContain("gh-only-token");
      expect(await fs.readFile(keyringPath, "utf8")).toContain("chrome_libsecret_os_crypt_password_v2");
      await service.shutdown();
    } finally {
      if (externalBus.pid) {
        try { process.kill(-externalBus.pid, "SIGKILL"); } catch { /* already exited */ }
      }
    }
  }, 15_000);

  it("removes a stale socket path and refuses a symlinked runtime directory", async () => {
    if (process.platform !== "linux" || !(await hasBinary("dbus-daemon"))) return;
    const { root, env, store } = await makeHome("t3gw-secret-stale-");
    const runtime = path.join(root, "runtime");
    await fs.mkdir(runtime);
    await fs.writeFile(path.join(runtime, "bus"), "stale");
    const service = await makeService(root, env, store);
    await service.start();
    expect(service.isReady()).toBe(true);
    expect((await fs.stat(service.socketPath)).isSocket()).toBe(true);
    await service.shutdown();

    const target = path.join(root, "target-runtime");
    await fs.mkdir(target);
    await fs.rm(runtime, { recursive: true });
    await fs.symlink(target, runtime);
    const refused = await makeService(root, env, store);
    await expect(refused.start()).rejects.toThrow(/symlinked D-Bus runtime directory/);
  });
});

describe("desktop hibernation and packaging contract", () => {
  it("injects D-Bus only from a ready session provider into the T3 child", async () => {
    for (const address of ["unix:path=/tmp/ready-bus", undefined]) {
      const { root, env: baseEnv, store } = await makeHome("t3gw-child-env-");
      const env = GatewayEnvSchema.parse({
        ...baseEnv,
        T3_WORKSPACE: root,
        T3_BIN_PATH: path.join(root, "fake-t3"),
      });
      const outputFile = path.join(root, "child-env.txt");
      await fs.writeFile(
        env.T3_BIN_PATH,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "0.1.17"; exit 0; fi\nprintf '%s' "\${DBUS_SESSION_BUS_ADDRESS-unset}" > '${outputFile}'\n`,
        { mode: 0o755 },
      );
      const provider = { getSessionEnv: () => address ? { DBUS_SESSION_BUS_ADDRESS: address } : {} };
      const supervisor = new T3ProcessSupervisor(env, store, { secretService: provider, enableLauncherProtocol: false });
      try {
        await (supervisor as unknown as { spawnProcessInternal(options: { role: "active"; explicitVersion: null }): Promise<void> })
          .spawnProcessInternal({ role: "active", explicitVersion: null });
        await waitFor(async () => (await fs.readFile(outputFile, "utf8").catch(() => "")) !== "");
        expect(await fs.readFile(outputFile, "utf8")).toBe(address ?? "unset");
      } finally {
        await supervisor.stop();
      }
    }
  });

  it("keeps the shared secret-service alive while an active desktop stack hibernates and rejects wake after shutdown", async () => {
    if (process.platform !== "linux" || !(await hasBinary("dbus-daemon"))) return;
    const { root, env, store } = await makeHome("t3gw-desktop-hibernate-");
    const service = await makeService(root, env, store);
    await service.start();
    const originalBusPid = (service as unknown as { child: { pid?: number } }).child.pid!;
    const authBridge = {} as ConstructorParameters<typeof DesktopSupervisor>[2];
    const desktop = new DesktopSupervisor(env, store, authBridge, service);
    const internals = desktop as unknown as {
      state: string;
      procs: Map<string, ReturnType<typeof spawn>>;
      startSecretServiceSession(): Promise<void>;
    };
    const dummyGui = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    try {
      await internals.startSecretServiceSession();
      internals.procs.set("xvfb", dummyGui);
      internals.state = "running";

      await desktop.stop();
      expect(desktop.getState()).toBe("hibernated");
      expect(internals.procs.size).toBe(0);
      await waitFor(async () => {
        try { process.kill(dummyGui.pid!, 0); return false; } catch { return true; }
      });

      expect(service.isReady()).toBe(true);
      const busPidAfterHibernate = (service as unknown as { child: { pid?: number } }).child.pid!;
      expect(busPidAfterHibernate).toBe(originalBusPid);
      process.kill(originalBusPid, 0);
      expect((await fs.stat(service.socketPath)).isSocket()).toBe(true);

      await desktop.shutdown();
      await expect(desktop.start()).rejects.toThrow(/shutting down/i);
    } finally {
      if (dummyGui.pid) {
        try { process.kill(-dummyGui.pid, "SIGKILL"); } catch { /* already exited */ }
      }
      await desktop.shutdown().catch(() => undefined);
    }
  });

  it("keeps D-Bus packages and the address limited to the full image", async () => {
    const dockerfile = await fs.readFile(path.resolve("docker/Dockerfile"), "utf8");
    const entrypoint = await fs.readFile(path.resolve("docker/entrypoint.sh"), "utf8");
    const headless = dockerfile.split("# Stage 3A: headless")[1]!.split("# Stage 3B: full")[0]!;
    const full = dockerfile.split("# Stage 3B: full")[1]!;
    expect(full).toContain("dbus-daemon");
    expect(full).toContain("dbus-bin");
    expect(dockerfile).not.toContain("dbus-x11");
    expect(full).toContain("ENV DBUS_SESSION_BUS_ADDRESS=unix:path=/run/t3-dbus/bus");
    expect(headless).not.toMatch(/dbus-daemon|gnome-keyring|DBUS_SESSION_BUS_ADDRESS/);
    expect(entrypoint).toMatch(/DBUS_RUNTIME_DIR="\/run\/t3-dbus"/);
    expect(entrypoint).toMatch(/mkdir -p "\$DBUS_RUNTIME_DIR"[\s\S]*?chmod 0700 "\$DBUS_RUNTIME_DIR"/);
    expect(entrypoint).toMatch(/unset[^\n]*DBUS_SESSION_BUS_ADDRESS[\s\S]*exec node/);
  });
});
