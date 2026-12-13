import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { GatewayEnv, WorkerEnvConfig } from "@t3-docker/shared";
import { buildCleanWorkerEnv } from "../security/env-sanitizer.js";
import { normalizeCarriageReturns, stripAnsiAndOsc } from "../security/log-sanitizer.js";
import { fileExists, writeFileAtomic } from "./atomic-fs.js";

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const MAX_CAPTURED_STREAM_CHARS = 256 * 1024;
const MAX_STREAMING_TAIL_CHARS = 64 * 1024;

function appendBounded(existing: string, addition: string, maxChars: number): string {
  if (!addition) return existing;
  const combined = existing + addition;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function killChildProcessGroup(
  child: import("node:child_process").ChildProcess,
  detached: boolean,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (detached && process.platform !== "win32") {
      process.kill(-pid, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Ignore already exited process
    }
  }
}

export function buildT3CliBinShim(t3HomeDir: string): string {
  const escapedHome = t3HomeDir.replace(/'/g, "'\\''");
  return [
    "#!/bin/sh",
    "# Managed by T3 Docker Gateway: dynamically delegates to active runtime/current slot.",
    `default_home='${escapedHome}'`,
    'home="${T3CODE_HOME:-$default_home}"',
    'export T3CODE_HOME="$home"',
    'if [ -x "$home/runtime/current/t3" ]; then',
    '  export T3CODE_CLI_PATH="$home/bin/t3"',
    '  exec "$home/runtime/current/t3" "$@"',
    "fi",
    'if [ -x "$home/runtime/current/t3-server-launcher" ]; then',
    '  exec "$home/runtime/current/t3-server-launcher" "$@"',
    "fi",
    'echo "Active T3 Code runtime not found under $home/runtime/current" >&2',
    "exit 127",
    "",
  ].join("\n");
}

/**
 * Ensures `$T3CODE_HOME/bin/t3` always delegates to `$T3CODE_HOME/runtime/current`
 * rather than a hardcoded `runtime/versions/<oldVer>` path written by T3 Desktop's shim.
 */
export async function syncT3CliBinShim(
  gatewayEnv: GatewayEnv,
  workerEnv: WorkerEnvConfig,
): Promise<string> {
  const binDir = path.join(gatewayEnv.T3CODE_HOME, "bin");
  const shimPath = path.join(binDir, "t3");
  const userLocalBinDir = path.join(gatewayEnv.CODER_HOME, ".local", "bin");
  const userLocalLinkPath = path.join(userLocalBinDir, "t3");
  const content = buildT3CliBinShim(gatewayEnv.T3CODE_HOME);

  if (
    process.platform === "linux" &&
    gatewayEnv.CODER_USER &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    await runWorkerCommand({
      command: process.execPath,
      args: [
        "-e",
        "const fs=require('node:fs'),path=require('node:path'),p=process.argv[1],body=process.argv[2],link=process.argv[3];fs.mkdirSync(path.dirname(p),{recursive:true,mode:0o755});const tmp=p+'.tmp.'+process.pid;fs.writeFileSync(tmp,body,{mode:0o755});fs.chmodSync(tmp,0o755);fs.renameSync(tmp,p);try{fs.mkdirSync(path.dirname(link),{recursive:true,mode:0o755});const ltmp=link+'.tmp.'+process.pid;try{fs.unlinkSync(ltmp);}catch{}fs.symlinkSync(p,ltmp);fs.renameSync(ltmp,link);}catch{}",
        shimPath,
        content,
        userLocalLinkPath,
      ],
      gatewayEnv,
      workerEnv,
      cwd: "/tmp",
      timeoutMs: 5_000,
    });
    return shimPath;
  }

  await fs.mkdir(binDir, { recursive: true, mode: 0o755 });
  await writeFileAtomic(shimPath, content, 0o755);
  try {
    await fs.mkdir(userLocalBinDir, { recursive: true, mode: 0o755 });
    const linkTmp = `${userLocalLinkPath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
    await fs.rm(linkTmp, { force: true }).catch(() => undefined);
    await fs.symlink(shimPath, linkTmp, "file");
    await fs.rename(linkTmp, userLocalLinkPath);
  } catch {
    // Non-fatal in local non-container environments where CODER_HOME (/home/coder) does not exist
  }
  return shimPath;
}

export async function resolveT3SlotBinary(
  gatewayEnv: GatewayEnv,
  version: string,
): Promise<string | null> {
  const slotDir = path.join(gatewayEnv.T3CODE_HOME, "runtime", "versions", version);
  const directBin = path.join(slotDir, "t3");
  if (await fileExists(directBin)) {
    return directBin;
  }
  const desktopLauncher = path.join(slotDir, "t3-server-launcher");
  if (await fileExists(desktopLauncher)) {
    return desktopLauncher;
  }
  return null;
}

export async function resolveT3Binary(gatewayEnv: GatewayEnv): Promise<string> {
  if (gatewayEnv.T3_BIN_PATH) {
    return gatewayEnv.T3_BIN_PATH;
  }
  const currentRuntimeBin = path.join(gatewayEnv.T3CODE_HOME, "runtime", "current", "t3");
  if (await fileExists(currentRuntimeBin)) {
    return currentRuntimeBin;
  }
  const currentDesktopWrapper = path.join(
    gatewayEnv.T3CODE_HOME,
    "runtime",
    "current",
    "t3-server-launcher",
  );
  if (await fileExists(currentDesktopWrapper)) {
    return currentDesktopWrapper;
  }
  return "t3";
}

export function wrapPrivilegeDrop(
  command: string,
  args: readonly string[],
  coderUser: string,
): { cmd: string; args: string[] } {
  if (
    process.platform === "linux" &&
    coderUser &&
    typeof process.getuid === "function" &&
    process.getuid() === 0
  ) {
    return {
      cmd: "gosu",
      args: [coderUser, command, ...args],
    };
  }
  return { cmd: command, args: [...args] };
}

export async function runWorkerCommand(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly gatewayEnv: GatewayEnv;
  readonly workerEnv: WorkerEnvConfig;
  readonly releaseBaseUrl?: string;
  readonly cwd?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}): Promise<CommandResult> {
  const cleanEnv = buildCleanWorkerEnv({
    gatewayEnv: input.gatewayEnv,
    workerEnv: input.workerEnv,
    ...(input.releaseBaseUrl !== undefined ? { releaseBaseUrl: input.releaseBaseUrl } : {}),
    ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
  });
  const wrapped = wrapPrivilegeDrop(input.command, input.args, input.gatewayEnv.CODER_USER);
  const timeoutMs = input.timeoutMs ?? 30_000;

  return new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(wrapped.cmd, wrapped.args, {
      cwd: input.cwd ?? input.gatewayEnv.T3_WORKSPACE,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${input.command}`));
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk.toString("utf8"), MAX_CAPTURED_STREAM_CHARS);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk.toString("utf8"), MAX_CAPTURED_STREAM_CHARS);
    });

    child.on("error", (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({
          code: code ?? 1,
          stdout,
          stderr,
        });
      }
    });
  });
}

export interface StreamingCommandResult extends CommandResult {
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

/**
 * Runs a worker command with real-time chunk-safe line streaming (UTF-8 `StringDecoder`,
 * ANSI/OSC stripping, `\r` progress throttling, bounded tail capture, and detached process-group
 * termination on timeout or AbortSignal so locks are never released before child exit).
 */
export async function runWorkerCommandStreaming(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly gatewayEnv: GatewayEnv;
  readonly workerEnv: WorkerEnvConfig;
  readonly releaseBaseUrl?: string;
  readonly cwd?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onLine?: (stream: "stdout" | "stderr", line: string) => void;
}): Promise<StreamingCommandResult> {
  const cleanEnv = buildCleanWorkerEnv({
    gatewayEnv: input.gatewayEnv,
    workerEnv: input.workerEnv,
    ...(input.releaseBaseUrl !== undefined ? { releaseBaseUrl: input.releaseBaseUrl } : {}),
    ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
  });
  const wrapped = wrapPrivilegeDrop(input.command, input.args, input.gatewayEnv.CODER_USER);
  const timeoutMs = input.timeoutMs ?? 10 * 60_000;
  const detached = process.platform !== "win32";

  return new Promise<StreamingCommandResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      resolve({ code: 130, stdout: "", stderr: "Aborted before start", timedOut: false, aborted: true });
      return;
    }

    const child = spawn(wrapped.cmd, wrapped.args, {
      cwd: input.cwd ?? input.gatewayEnv.T3_WORKSPACE,
      env: cleanEnv,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });

    let stdoutTail = "";
    let stderrTail = "";
    let exited = false;
    let timedOut = false;
    let aborted = false;
    let killEscalationTimer: NodeJS.Timeout | null = null;

    const terminateGroup = () => {
      if (exited) return;
      killChildProcessGroup(child, detached, "SIGTERM");
      if (!killEscalationTimer) {
        killEscalationTimer = setTimeout(() => {
          if (!exited) {
            killChildProcessGroup(child, detached, "SIGKILL");
          }
        }, 3_000);
        killEscalationTimer.unref?.();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateGroup();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateGroup();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const createStreamDecoder = (streamName: "stdout" | "stderr") => {
      const decoder = new StringDecoder("utf8");
      let remainder = "";
      let lastCrEmitMs = 0;
      let pendingCrLine: string | null = null;

      const emitCleanLine = (rawLine: string) => {
        const cleaned = normalizeCarriageReturns(stripAnsiAndOsc(rawLine)).trimEnd();
        if (!cleaned.trim()) return;
        if (streamName === "stdout") {
          stdoutTail = appendBounded(stdoutTail, `${cleaned}\n`, MAX_STREAMING_TAIL_CHARS);
        } else {
          stderrTail = appendBounded(stderrTail, `${cleaned}\n`, MAX_STREAMING_TAIL_CHARS);
        }
        input.onLine?.(streamName, cleaned);
      };

      const feed = (chunk: Buffer) => {
        const text = remainder + decoder.write(chunk);
        const normalized = text.replace(/\r\n/g, "\n");
        const parts = normalized.split("\n");
        remainder = parts.pop() ?? "";

        for (const line of parts) {
          pendingCrLine = null;
          emitCleanLine(line);
        }

        // Handle in-place `\r` progress updates with 250ms throttle so progress bars stay readable without flooding
        if (remainder.includes("\r")) {
          const crParts = remainder.split("\r");
          const latestVisible = crParts.reduceRight(
            (acc, seg) => (acc !== null ? acc : seg.trim() ? seg : null),
            null as string | null,
          );
          remainder = crParts[crParts.length - 1] ?? "";
          if (latestVisible) {
            const now = Date.now();
            if (now - lastCrEmitMs >= 250) {
              lastCrEmitMs = now;
              pendingCrLine = null;
              emitCleanLine(latestVisible);
            } else {
              pendingCrLine = latestVisible;
            }
          }
        }
      };

      const flush = () => {
        const tail = remainder + decoder.end();
        remainder = "";
        if (pendingCrLine && !tail.trim()) {
          emitCleanLine(pendingCrLine);
          pendingCrLine = null;
        }
        if (tail.trim()) {
          for (const line of tail.replace(/\r\n/g, "\n").split("\n")) {
            emitCleanLine(line);
          }
        }
      };

      return { feed, flush };
    };

    const stdoutDec = createStreamDecoder("stdout");
    const stderrDec = createStreamDecoder("stderr");

    child.stdout.on("data", (chunk: Buffer) => stdoutDec.feed(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrDec.feed(chunk));

    const cleanup = () => {
      clearTimeout(timer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      input.signal?.removeEventListener("abort", onAbort);
    };

    child.once("error", (err) => {
      if (exited) return;
      exited = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (exited) return;
      exited = true;
      cleanup();
      stdoutDec.flush();
      stderrDec.flush();
      if (timedOut) {
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${input.command}`));
        return;
      }
      resolve({
        code: aborted ? (code ?? 130) : (code ?? 1),
        stdout: stdoutTail,
        stderr: stderrTail,
        timedOut,
        aborted,
      });
    });
  });
}

/**
 * Extracts a trailing JSON object or array from CLI stdout that may contain leading banner text.
 */
export function parseJsonFromCliStdout<T = unknown>(stdout: string): T | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const lines = trimmed.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const firstChar = lines[i]?.trimStart()[0];
      if (firstChar === "{" || firstChar === "[") {
        const candidate = lines.slice(i).join("\n");
        try {
          return JSON.parse(candidate) as T;
        } catch {
          // Try next line
        }
      }
    }
    return null;
  }
}

export async function getFreeDiskMb(targetDir: string): Promise<number | null> {
  try {
    await fs.mkdir(targetDir, { recursive: true });
    const stats = await fs.statfs(targetDir);
    return Math.floor((Number(stats.bavail) * Number(stats.bsize)) / (1024 * 1024));
  } catch {
    return null;
  }
}
