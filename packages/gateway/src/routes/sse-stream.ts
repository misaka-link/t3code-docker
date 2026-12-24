import type { FastifyReply, FastifyRequest } from "fastify";
import type { ClientIpHeaderMode } from "@t3-docker/shared";
import {
  GATEWAY_SESSION_COOKIE,
  verifyWebSocketOrigin,
  type GatewayAuthService,
} from "../security/auth-service.js";
import { resolveRealClientIp } from "../security/client-ip.js";

const MAX_CONCURRENT_SSE_CONNECTIONS = 24;
const MAX_BACKPRESSURE_BYTES = 512 * 1024;
const HEARTBEAT_INTERVAL_MS = 15_000;

interface TrackedSseClient {
  readonly raw: FastifyReply["raw"];
  readonly token: string | undefined;
  readonly close: (reasonEvent?: string) => void;
}

export class SseConnectionTracker {
  private readonly clients = new Set<TrackedSseClient>();

  public constructor(private readonly maxConnections = MAX_CONCURRENT_SSE_CONNECTIONS) {}

  public get size(): number {
    return this.clients.size;
  }

  public hasCapacity(): boolean {
    return this.clients.size < this.maxConnections;
  }

  public add(client: TrackedSseClient): void {
    this.clients.add(client);
  }

  public delete(client: TrackedSseClient): void {
    this.clients.delete(client);
  }

  /**
   * Immediately closes any open SSE streams whose gateway session has been revoked or expired.
   */
  public disconnectRevokedSessions(authService: GatewayAuthService): void {
    for (const client of Array.from(this.clients)) {
      if (!authService.verifySessionToken(client.token)) {
        client.close("unauthorized");
      }
    }
  }

  /**
   * Gracefully closes all active SSE streams so Fastify `app.close()` completes immediately on SIGTERM.
   */
  public shutdownAll(): void {
    for (const client of Array.from(this.clients)) {
      client.close("shutdown");
    }
  }
}

export interface SseStreamHandle {
  readonly send: (opts: {
    readonly id?: string | number;
    readonly event?: string;
    readonly data: unknown;
  }) => boolean;
  readonly close: (reasonEvent?: string) => void;
  readonly isClosed: () => boolean;
  readonly onClose: (fn: () => void) => void;
}

export function parseLastEventId(req: FastifyRequest): number {
  const headerVal = req.headers["last-event-id"];
  const rawHeader = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  const query = req.query as { sinceId?: string; afterId?: string } | undefined;
  const candidate = query?.sinceId ?? query?.afterId ?? rawHeader ?? "";
  const parsed = Number.parseInt(String(candidate).trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Opens a hardened, reverse-proxy-safe SSE stream with:
 * - Cross-site `Sec-Fetch-Site` & `Origin` defense-in-depth check
 * - Global concurrency cap (HTTP 429 when exceeded)
 * - `reply.hijack()` + `X-Accel-Buffering: no` + `Cache-Control: no-cache, no-store, no-transform`
 * - `flushHeaders()` + immediate `retry: 3000` / `: connected` prelude
 * - 15s heartbeat with periodic `verifySessionToken` re-validation
 * - 512 KiB slow-client backpressure disconnect guard
 * - Idempotent cleanup on request/response close/abort/error and gateway shutdown
 */
export function openSseStream(opts: {
  readonly req: FastifyRequest;
  readonly reply: FastifyReply;
  readonly tracker: SseConnectionTracker;
  readonly authService: GatewayAuthService;
  readonly publicUrl?: string;
  readonly trustProxy?: boolean;
  readonly clientIpHeader?: ClientIpHeaderMode;
  readonly trustedProxies?: readonly string[];
}): SseStreamHandle | null {
  const {
    req,
    reply,
    tracker,
    authService,
    publicUrl,
    trustProxy = false,
    clientIpHeader,
    trustedProxies,
  } = opts;

  const secFetchSite = req.headers["sec-fetch-site"];
  if (typeof secFetchSite === "string" && secFetchSite.toLowerCase() === "cross-site") {
    void reply.code(403).send({
      ok: false,
      code: "CSRF_ORIGIN_MISMATCH",
      error: "Cross-site event stream request rejected.",
    });
    return null;
  }

  if (req.headers.origin) {
    const realClient = resolveRealClientIp({
      remoteAddress: req.socket?.remoteAddress,
      headers: req.headers,
      trustProxy,
      clientIpHeader,
      trustedProxies,
    });
    const originOk = verifyWebSocketOrigin({
      originHeader: req.headers.origin,
      hostHeader: req.headers.host,
      ...(publicUrl ? { publicUrl } : {}),
      forwardedHost: realClient.xForwardedHost,
    });
    if (!originOk) {
      void reply.code(403).send({
        ok: false,
        code: "CSRF_ORIGIN_MISMATCH",
        error: "Invalid request origin.",
      });
      return null;
    }
  }

  if (!tracker.hasCapacity()) {
    void reply.code(429).send({
      ok: false,
      code: "TOO_MANY_STREAMS",
      error: "Too many active live log streams. Close unused console tabs and retry.",
    });
    return null;
  }

  const sessionToken = req.cookies[GATEWAY_SESSION_COOKIE];
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  reply.raw.flushHeaders?.();

  let closed = false;
  const closeCallbacks: Array<() => void> = [];

  const safeWrite = (payload: string): boolean => {
    if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
      return false;
    }
    if (reply.raw.writableLength > MAX_BACKPRESSURE_BYTES) {
      close();
      return false;
    }
    try {
      reply.raw.write(payload);
      return true;
    } catch {
      close();
      return false;
    }
  };

  const close = (reasonEvent?: string) => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    tracker.delete(tracked);

    if (reasonEvent && !reply.raw.destroyed && !reply.raw.writableEnded) {
      try {
        reply.raw.write(`event: ${reasonEvent}\ndata: {}\n\n`);
      } catch {
        // Ignore write errors during shutdown
      }
    }
    if (!reply.raw.destroyed && !reply.raw.writableEnded) {
      try {
        reply.raw.end();
      } catch {
        // Ignore end errors
      }
    }
    if (reasonEvent === "shutdown" || reasonEvent === "unauthorized") {
      reply.raw.socket?.end();
    }

    for (const cb of closeCallbacks) {
      try {
        cb();
      } catch {
        // Ignore cleanup listener errors
      }
    }
    closeCallbacks.length = 0;
  };

  const tracked: TrackedSseClient = {
    raw: reply.raw,
    token: sessionToken,
    close,
  };
  tracker.add(tracked);

  const heartbeat = setInterval(() => {
    if (closed) return;
    if (!authService.verifySessionToken(sessionToken)) {
      close("unauthorized");
      return;
    }
    safeWrite(": ping\n\n");
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();

  const onTransportClose = () => close();
  req.raw.once("close", onTransportClose);
  req.raw.once("aborted", onTransportClose);
  reply.raw.once("close", onTransportClose);
  reply.raw.once("error", onTransportClose);

  safeWrite("retry: 3000\n: connected\n\n");

  return {
    send: ({ id, event, data }) => {
      let frame = "";
      if (id !== undefined) frame += `id: ${id}\n`;
      if (event) frame += `event: ${event}\n`;
      frame += `data: ${JSON.stringify(data)}\n\n`;
      return safeWrite(frame);
    },
    close,
    isClosed: () => closed,
    onClose: (fn) => {
      if (closed) {
        fn();
      } else {
        closeCallbacks.push(fn);
      }
    },
  };
}
