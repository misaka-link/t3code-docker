#!/usr/bin/env node
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import { pathToFileURL } from "node:url";

export interface McpRawFrame {
  readonly raw: Buffer;
  readonly jsonText: string;
}

/**
 * Splits a streaming stdio buffer into complete MCP JSON-RPC frames.
 * Supports both newline-delimited JSON (MCP SDK v1+) and `Content-Length` headers.
 */
export function consumeMcpFrames(inputBuffer: Buffer): {
  readonly frames: McpRawFrame[];
  readonly rest: Buffer;
} {
  const frames: McpRawFrame[] = [];
  let cursor = inputBuffer;

  while (cursor.length > 0) {
    // Check for optional Content-Length header framing
    const prefix = cursor.subarray(0, Math.min(cursor.length, 32)).toString("latin1");
    if (/^content-length:/i.test(prefix)) {
      const crlfEnd = cursor.indexOf("\r\n\r\n");
      const lfEnd = cursor.indexOf("\n\n");
      let headerEnd = -1;
      let sepLen = 0;
      if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd < lfEnd)) {
        headerEnd = crlfEnd;
        sepLen = 4;
      } else if (lfEnd !== -1) {
        headerEnd = lfEnd;
        sepLen = 2;
      }
      if (headerEnd === -1) break;

      const headerStr = cursor.subarray(0, headerEnd).toString("latin1");
      const match = /content-length:\s*(\d+)/i.exec(headerStr);
      const bodyLen = match?.[1] ? Number.parseInt(match[1], 10) : NaN;
      if (!Number.isFinite(bodyLen) || bodyLen < 0) {
        // Malformed header: drop past separator to recover stream progress
        cursor = cursor.subarray(headerEnd + sepLen);
        continue;
      }

      const frameTotal = headerEnd + sepLen + bodyLen;
      if (cursor.length < frameTotal) break;

      const raw = cursor.subarray(0, frameTotal);
      const jsonText = cursor.subarray(headerEnd + sepLen, frameTotal).toString("utf8").trim();
      frames.push({ raw, jsonText });
      cursor = cursor.subarray(frameTotal);
      continue;
    }

    const nlIdx = cursor.indexOf(0x0a);
    if (nlIdx === -1) break;

    const raw = cursor.subarray(0, nlIdx + 1);
    const jsonText = cursor.subarray(0, nlIdx).toString("utf8").trim();
    frames.push({ raw, jsonText });
    cursor = cursor.subarray(nlIdx + 1);
  }

  return { frames, rest: cursor };
}

function isSingleToolCall(msg: unknown): boolean {
  return Boolean(
    msg &&
      typeof msg === "object" &&
      !Array.isArray(msg) &&
      (msg as { method?: unknown }).method === "tools/call",
  );
}

/**
 * Returns true only when an MCP JSON-RPC payload invokes `tools/call`.
 * Handshake (`initialize`), discovery (`tools/list`), and `ping` return false so
 * starting normal coding threads never wakes the hibernated VNC desktop.
 */
export function requiresDesktopWake(jsonText: string): boolean {
  if (!jsonText) return false;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    if (Array.isArray(parsed)) {
      return parsed.some(isSingleToolCall);
    }
    return isSingleToolCall(parsed);
  } catch {
    return false;
  }
}

async function wakeDesktopIfNeeded(wakeUrl: string, tokenFile: string): Promise<void> {
  try {
    const token = (await fs.readFile(tokenFile, "utf8")).trim();
    await fetch(wakeUrl, {
      method: "POST",
      headers: {
        "x-t3gw-wake-token": token,
      },
      signal: AbortSignal.timeout(12_000),
    });
  } catch {
    // Best-effort wake request
  }
}

async function isTcpPortOpen(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitForCdpEndpoint(port: number, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isTcpPortOpen(port)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Zero-injection lazy-waking MCP wrapper for the headed Chromium browser inside VNC.
 * - Spawns `@playwright/mcp --cdp-endpoint` immediately so `initialize` and `tools/list`
 *   respond in milliseconds with zero VNC/Xvfb/Chromium RAM usage.
 * - Intercepts `tools/call` frames to wake `DesktopSupervisor`, wait for CDP `127.0.0.1:<port>`,
 *   and refresh idle activity heartbeats only when browser tools are actually invoked.
 */
export async function main(): Promise<void> {
  const wakeUrl = process.env.T3GW_WAKE_URL ?? "http://127.0.0.1:3080/_t3gw/internal/desktop-wake";
  const tokenFile = process.env.T3GW_WAKE_TOKEN_FILE ?? "/data/t3/.desktop-mcp-token";
  const cdpPort = Number(process.env.T3GW_CDP_PORT ?? "9222");

  const child = spawn(
    "npx",
    ["-y", "@playwright/mcp@latest", "--cdp-endpoint", `http://127.0.0.1:${cdpPort}`],
    {
      stdio: ["pipe", "pipe", "inherit"],
      env: process.env,
    },
  );

  let pendingBuf: Buffer = Buffer.alloc(0);
  let forwardChain: Promise<void> = Promise.resolve();

  const writeToChild = (chunk: Buffer): Promise<void> =>
    new Promise((resolve) => {
      if (!child.stdin.writable) {
        resolve();
        return;
      }
      if (child.stdin.write(chunk)) {
        resolve();
      } else {
        child.stdin.once("drain", () => resolve());
      }
    });

  process.stdin.on("data", (chunk: Buffer) => {
    pendingBuf = pendingBuf.length === 0 ? chunk : Buffer.concat([pendingBuf, chunk]);
    const { frames, rest } = consumeMcpFrames(pendingBuf);
    pendingBuf = rest;

    for (const frame of frames) {
      const shouldWake = requiresDesktopWake(frame.jsonText);
      forwardChain = forwardChain
        .then(async () => {
          if (shouldWake) {
            await wakeDesktopIfNeeded(wakeUrl, tokenFile);
            await waitForCdpEndpoint(cdpPort, 15_000);
          }
          await writeToChild(frame.raw);
        })
        .catch(() => undefined);
    }
  });

  process.stdin.on("end", () => {
    forwardChain = forwardChain
      .then(async () => {
        if (pendingBuf.length > 0) {
          if (requiresDesktopWake(pendingBuf.toString("utf8").trim())) {
            await wakeDesktopIfNeeded(wakeUrl, tokenFile);
            await waitForCdpEndpoint(cdpPort, 15_000);
          }
          await writeToChild(pendingBuf);
          pendingBuf = Buffer.alloc(0);
        }
        if (child.stdin.writable) {
          child.stdin.end();
        }
      })
      .catch(() => undefined);
  });

  child.stdout.pipe(process.stdout);
  child.on("exit", (code) => {
    process.exit(code ?? 0);
  });
}

const isDirectExecution =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]!).href;

if (isDirectExecution) {
  void main();
}
