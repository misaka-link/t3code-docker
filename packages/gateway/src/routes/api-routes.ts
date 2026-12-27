import * as crypto from "node:crypto";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  BackgroundTaskDomainEnum,
  BulkRevokeSessionsRequestSchema,
  ClientSyncPushRequestSchema,
  ConnectDeviceActionSchema,
  ConnectHostEnrollRequestSchema,
  ConnectPreferencesRequestSchema,
  ConnectToggleRequestSchema,
  CreateSnapshotRequestSchema,
  DesktopActionRequestSchema,
  DesktopConfigSchema,
  DiskCleanupRunRequestSchema,
  DiskCleanupScanOptionsSchema,
  GATEWAY_API_PREFIX,
  InstallVersionRequestSchema,
  LoginRequestSchema,
  PackageMutationRequestSchema,
  PruneIdleSessionsRequestSchema,
  RestoreSnapshotRequestSchema,
  SUITE_VERSION,
  SetupRequestSchema,
  SupervisorActionRequestSchema,
  UpdateBrowserModeRequestSchema,
  UpdateGatewaySettingsRequestSchema,
  UpdateWorkerEnvRequestSchema,
  isLoopbackIp,
  resolveEffectiveBrowserMode,
  type BackgroundTaskDomain,
  type GatewayEnv,
  type GatewayPersistedConfig,
} from "@t3-docker/shared";
import { isSafeSessionId, type T3AuthBridge } from "../auth-bridge/t3-auth-bridge.js";
import type { ConfigStore } from "../config/config-store.js";
import type { T3ConnectService } from "../connect/t3-connect-service.js";
import type { DesktopSupervisor } from "../desktop/desktop-supervisor.js";
import type { ProviderToolchainService } from "../providers/provider-service.js";
import {
  GATEWAY_SESSION_COOKIE,
  extractUpstreamT3SessionCookies,
  verifyWebSocketOrigin,
  type GatewayAuthService,
  type VerifiedGatewaySession,
} from "../security/auth-service.js";
import {
  buildClientNetworkDiagnostics,
  evaluateIpAccessControl,
  firstHeaderValue,
  resolveRealClientIp,
} from "../security/client-ip.js";
import type { SnapshotService } from "../snapshots/snapshot-service.js";
import { DiskCleanupService } from "../storage/disk-cleanup-service.js";
import type { T3ProcessSupervisor } from "../supervisor/t3-supervisor.js";
import { ClientSyncService } from "../sync/client-sync-service.js";
import { createHttpError, type OperationTaskManager } from "../tasks/operation-task-manager.js";
import type { VersionHubService } from "../versions/version-hub.js";
import { SseConnectionTracker, openSseStream, parseLastEventId } from "./sse-stream.js";

export interface GatewayServices {
  readonly gatewayEnv: GatewayEnv;
  readonly configStore: ConfigStore;
  readonly authService: GatewayAuthService;
  readonly authBridge: T3AuthBridge;
  readonly supervisor: T3ProcessSupervisor;
  readonly versionHub: VersionHubService;
  readonly desktopSupervisor: DesktopSupervisor;
  readonly connectService: T3ConnectService;
  readonly providerService: ProviderToolchainService;
  readonly snapshotService: SnapshotService;
  readonly diskCleanupService?: DiskCleanupService;
  readonly clientSyncService?: ClientSyncService;
  readonly taskManager?: OperationTaskManager;
  readonly sseTracker?: SseConnectionTracker;
}

function resolvePublicOrigin(req: FastifyRequest, services: GatewayServices): string {
  const cfg = services.configStore.get();
  if (cfg.publicUrl) {
    return cfg.publicUrl.replace(/\/$/, "");
  }
  const realClient = resolveRealClientIp({
    remoteAddress: req.socket?.remoteAddress,
    headers: req.headers,
    trustProxy: cfg.trustProxy,
    clientIpHeader: cfg.clientIpHeader,
    trustedProxies: cfg.trustedProxies,
  });
  const proto = realClient.xForwardedProto ?? (req.protocol === "https" ? "https" : "http");
  const host =
    realClient.xForwardedHost ??
    firstHeaderValue(req.headers.host)?.trim() ??
    `localhost:${services.gatewayEnv.PROXY_PORT}`;
  return `${proto === "https" ? "https" : "http"}://${host}`;
}

export function isSecureRequest(
  req: FastifyRequest,
  trustProxyOrCfg:
    | boolean
    | Pick<GatewayPersistedConfig, "trustProxy" | "clientIpHeader" | "trustedProxies" | "publicUrl">,
): boolean {
  const trustProxy =
    typeof trustProxyOrCfg === "boolean" ? trustProxyOrCfg : trustProxyOrCfg.trustProxy;
  const clientIpHeader =
    typeof trustProxyOrCfg === "boolean" ? undefined : trustProxyOrCfg.clientIpHeader;
  const trustedProxies =
    typeof trustProxyOrCfg === "boolean" ? undefined : trustProxyOrCfg.trustedProxies;
  const publicUrl =
    typeof trustProxyOrCfg === "boolean" ? undefined : trustProxyOrCfg.publicUrl;

  const realClient = resolveRealClientIp({
    remoteAddress: req.socket?.remoteAddress,
    headers: req.headers,
    trustProxy,
    clientIpHeader,
    trustedProxies,
  });
  if (realClient.xForwardedProto === "https") {
    return true;
  }

  if (publicUrl) {
    try {
      const parsedPublicUrl = new URL(publicUrl);
      if (parsedPublicUrl.protocol === "https:" && parsedPublicUrl.host) {
        const expectedHost = parsedPublicUrl.host.toLowerCase();
        const candidateHost = (
          realClient.xForwardedHost ??
          firstHeaderValue(req.headers.host)?.trim() ??
          ""
        )
          .toLowerCase()
          .replace(/:443$/, "");
        if (candidateHost && candidateHost === expectedHost) {
          return true;
        }
      }
    } catch {
      // Ignore malformed publicUrl
    }
  }

  return req.protocol === "https";
}

class SelfLockoutError extends Error {
  public readonly statusCode = 400;
  public readonly code = "SELF_LOCKOUT_PREVENTED";

  public constructor(
    public readonly resolvedIp: string,
    public readonly reason: "denylist" | "allowlist" | undefined,
  ) {
    super(
      `Refusing to save IP policy because your current client IP (${resolvedIp || "unknown"}) would be blocked (${reason ?? "policy"}).`,
    );
    this.name = "SelfLockoutError";
  }
}

export function registerGatewayApiRoutes(
  app: FastifyInstance,
  services: GatewayServices,
): { readonly sseTracker: SseConnectionTracker; readonly taskManager: OperationTaskManager } {
  const {
    gatewayEnv,
    configStore,
    authService,
    authBridge,
    supervisor,
    versionHub,
    desktopSupervisor,
    connectService,
    providerService,
    snapshotService,
  } = services;
  const clientSyncService =
    services.clientSyncService ??
    new ClientSyncService(gatewayEnv, configStore, supervisor, desktopSupervisor);
  const taskManager = services.taskManager ?? providerService.getTaskManager();
  versionHub.setTaskManager(taskManager);
  const diskCleanupService =
    services.diskCleanupService ??
    new DiskCleanupService({
      gatewayEnv,
      configStore,
      supervisor,
      snapshotService,
      versionHub,
      desktopSupervisor,
      taskManager,
    });
  diskCleanupService.setTaskManager(taskManager);
  const sseTracker = services.sseTracker ?? new SseConnectionTracker();

  // Wire cross-module maintenance lock coordination
  snapshotService.setExternalBusyCheck(() => versionHub.isBusy() || diskCleanupService.isBusy());
  providerService.setExternalBusyCheck(() => diskCleanupService.isBusy());
  supervisor.setMaintenanceHooks({
    beforeMaintenanceStopDesktop: async () => {
      const desktopState = desktopSupervisor.getState();
      if (desktopSupervisor.supported && (desktopState === "running" || desktopState === "waking")) {
        await desktopSupervisor.stop();
      }
    },
    isExternalBusy: () => versionHub.isBusy() || snapshotService.isBusy(),
  });

  const requireAdmin = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<VerifiedGatewaySession | null> => {
    if (authService.isSetupRequired()) {
      void reply.code(403).send({ ok: false, code: "SETUP_REQUIRED", error: "Initial setup required." });
      return null;
    }
    const token = req.cookies[GATEWAY_SESSION_COOKIE];
    const session = authService.verifySessionToken(token);
    if (!session) {
      void reply.code(401).send({ ok: false, code: "UNAUTHORIZED", error: "Authentication required." });
      return null;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      const cfg = configStore.get();
      const realClient = resolveRealClientIp({
        remoteAddress: req.socket?.remoteAddress,
        headers: req.headers,
        trustProxy: cfg.trustProxy,
        clientIpHeader: cfg.clientIpHeader,
        trustedProxies: cfg.trustedProxies,
      });
      const originOk = verifyWebSocketOrigin({
        originHeader: req.headers.origin,
        hostHeader: req.headers.host,
        ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
        forwardedHost: realClient.xForwardedHost,
      });
      if (!originOk) {
        void reply.code(403).send({ ok: false, code: "CSRF_ORIGIN_MISMATCH", error: "Invalid request origin." });
        return null;
      }
    }
    return session;
  };

  // Healthcheck endpoint for Docker HEALTHCHECK
  app.get("/_t3gw/healthz", async () => ({
    ok: true,
    suiteVersion: SUITE_VERSION,
    upstreamState: supervisor.getState(),
    desktopState: desktopSupervisor.getState(),
  }));

  const isGenuineDirectLoopbackRequest = (req: FastifyRequest): boolean => {
    const cfg = configStore.get();
    const realClient = resolveRealClientIp({
      remoteAddress: req.raw.socket?.remoteAddress,
      headers: req.headers,
      trustProxy: cfg.trustProxy,
      clientIpHeader: cfg.clientIpHeader,
      trustedProxies: cfg.trustedProxies,
    });
    return (
      !realClient.hasProxyHeaders &&
      !realClient.malformedHeader &&
      isLoopbackIp(realClient.peerIp) &&
      isLoopbackIp(realClient.ip)
    );
  };

  // Loopback-only internal wake endpoint for `@t3-docker/desktop-browser-mcp`
  app.post("/_t3gw/internal/desktop-wake", async (req, reply) => {
    if (!isGenuineDirectLoopbackRequest(req)) {
      return reply.code(403).send({ ok: false, error: "Loopback only" });
    }
    const token = req.headers["x-t3gw-wake-token"];
    if (typeof token !== "string" || !providerService.verifyDesktopWakeToken(token)) {
      return reply.code(401).send({ ok: false, error: "Invalid wake token" });
    }
    if (!desktopSupervisor.supported) {
      return reply.code(403).send({ ok: false, error: "CAPABILITY_UNAVAILABLE" });
    }
    const supState = supervisor.getState();
    if (supState === "updating" || supState === "maintenance") {
      return reply.code(409).send({ ok: false, error: "Server maintenance in progress" });
    }
    await desktopSupervisor.start();
    await desktopSupervisor.launchChromiumBrowser().catch(() => undefined);
    return { ok: true, status: desktopSupervisor.getStatus() };
  });

  // Loopback-only internal launcher endpoint for VNC desktop icons, taskbar & right-click menu
  app.post("/_t3gw/internal/desktop-launch", async (req, reply) => {
    if (!isGenuineDirectLoopbackRequest(req)) {
      return reply.code(403).send({ ok: false, error: "Loopback only" });
    }
    const token = req.headers["x-t3gw-wake-token"];
    if (typeof token !== "string" || !providerService.verifyDesktopWakeToken(token)) {
      return reply.code(401).send({ ok: false, error: "Invalid wake token" });
    }
    if (!desktopSupervisor.supported) {
      return reply.code(403).send({ ok: false, error: "CAPABILITY_UNAVAILABLE" });
    }
    const supState = supervisor.getState();
    if (supState === "updating" || supState === "maintenance") {
      return reply.code(409).send({ ok: false, error: "Server maintenance in progress" });
    }
    const target = (req.body as { target?: string } | undefined)?.target;
    if (target === "chromium") {
      await desktopSupervisor.launchChromiumBrowser(true);
    } else {
      await desktopSupervisor.launchT3DesktopApp();
    }
    return { ok: true, status: desktopSupervisor.getStatus() };
  });

  // Public bootstrap metadata for Setup / Login / Console UI
  app.get(`${GATEWAY_API_PREFIX}/bootstrap`, async (req) => {
    const cfg = configStore.get();
    const session = authService.verifySessionToken(req.cookies[GATEWAY_SESSION_COOKIE]);
    return {
      suiteVersion: SUITE_VERSION,
      variant: gatewayEnv.T3GW_VARIANT,
      capabilities: {
        desktopSupported: desktopSupervisor.supported,
      },
      setupRequired: authService.isSetupRequired(),
      authenticated: session !== null,
      locale: cfg.locale,
      effectiveAppLocale: cfg.desktop.languageOverride || cfg.locale,
      theme: cfg.theme,
      routes: {
        adminPath: cfg.adminPath,
        vncPath: cfg.vncPath,
      },
    };
  });

  // First-boot setup wizard
  app.post(`${GATEWAY_API_PREFIX}/auth/setup`, async (req, reply) => {
    if (!authService.isSetupRequired()) {
      return reply.code(409).send({ ok: false, error: "Gateway is already initialized." });
    }
    const body = SetupRequestSchema.parse(req.body);
    await authService.setPassword(body.password, false);
    let prevEnvLabel = configStore.get().workerEnv.environmentLabel;
    if (body.locale || body.theme || body.environmentLabel !== undefined) {
      await configStore.update((prev) => {
        prevEnvLabel = prev.workerEnv.environmentLabel;
        return {
          ...(body.locale ? { locale: body.locale } : {}),
          ...(body.theme ? { theme: body.theme } : {}),
          ...(body.environmentLabel !== undefined
            ? {
                workerEnv: {
                  ...prev.workerEnv,
                  environmentLabel: body.environmentLabel,
                },
              }
            : {}),
        };
      });
    }
    if (
      body.environmentLabel !== undefined &&
      body.environmentLabel !== prevEnvLabel &&
      supervisor.getState() === "healthy" &&
      !supervisor.isRemoteUpdateInFlight()
    ) {
      await supervisor.restart();
      await desktopSupervisor.syncEnvironmentLabel().catch(() => undefined);
    }
    await desktopSupervisor.syncLocaleFromGateway(configStore.get().locale);
    const issued = authService.issueSessionToken();
    reply.setCookie(GATEWAY_SESSION_COOKIE, issued.token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req, configStore.get()),
      maxAge: issued.maxAgeSeconds,
    });
    return { ok: true };
  });

  // Password login with IP brute-force rate limit
  app.post(`${GATEWAY_API_PREFIX}/auth/login`, async (req, reply) => {
    const capturedRemoteAddress = req.raw.socket?.remoteAddress;
    if (authService.isSetupRequired()) {
      return reply.code(403).send({ ok: false, code: "SETUP_REQUIRED", error: "Complete setup first." });
    }
    const cfg = configStore.get();
    const clientIp =
      resolveRealClientIp({
        remoteAddress: capturedRemoteAddress,
        headers: req.headers,
        trustProxy: cfg.trustProxy,
        clientIpHeader: cfg.clientIpHeader,
        trustedProxies: cfg.trustedProxies,
      }).ip || "unknown";
    const limit = authService.checkRateLimit(clientIp);
    if (!limit.allowed) {
      return reply.code(429).send({
        ok: false,
        code: "RATE_LIMITED",
        retryAfterSeconds: limit.retryAfterSeconds,
        error: `Too many failed attempts. Try again in ${limit.retryAfterSeconds}s.`,
      });
    }

    const body = LoginRequestSchema.parse(req.body);
    const valid = await authService.verifyPassword(body.password);
    authService.recordAuthAttempt(clientIp, valid);

    if (!valid) {
      return reply.code(401).send({ ok: false, code: "INVALID_PASSWORD", error: "Invalid access code." });
    }

    const issued = authService.issueSessionToken();
    reply.setCookie(GATEWAY_SESSION_COOKIE, issued.token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureRequest(req, cfg),
      maxAge: issued.maxAgeSeconds,
    });
    return { ok: true };
  });

  app.post(`${GATEWAY_API_PREFIX}/auth/logout`, async (_req, reply) => {
    reply.clearCookie(GATEWAY_SESSION_COOKIE, { path: "/" });
    const t3CookieName = supervisor.getSessionCookieName();
    if (t3CookieName) {
      reply.clearCookie(t3CookieName, { path: "/" });
    }
    return { ok: true };
  });

  // Supervisor status, actions & SSE live logs
  app.get(`${GATEWAY_API_PREFIX}/supervisor/status`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return supervisor.getStatus();
  });

  app.post(`${GATEWAY_API_PREFIX}/supervisor/action`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { action, async: runAsync } = SupervisorActionRequestSchema.parse(req.body);
    if (action === "start") {
      await supervisor.start();
    } else if (action === "stop") {
      await supervisor.stop();
    } else if (action === "restart") {
      await supervisor.restart();
    } else if (action === "doctor") {
      const { task, promise } = taskManager.startTask({
        domain: "doctor",
        action: "doctor:fix",
        title: "Database Doctor (--fix)",
        target: { kind: "supervisor", id: "doctor", action: "doctor" },
        initialPhase: "running",
        cancellable: false,
        guard: () => supervisor.assertReadyForMaintenance(),
        run: async (ctx) => {
          const doctorRes = await supervisor.runDoctorFix({
            onLine: (stream, line) => ctx.log(stream, line),
            signal: ctx.signal,
          });
          if (!doctorRes.ok) {
            throw new Error(doctorRes.output || "t3 doctor --fix exited with a non-zero status.");
          }
          return doctorRes;
        },
      });
      if (runAsync) {
        return reply.code(202).send({
          ok: true,
          accepted: true,
          task,
          status: await supervisor.getStatus(),
        });
      }
      try {
        const doctorRes = await promise;
        return { ok: doctorRes.ok, output: doctorRes.output, status: await supervisor.getStatus() };
      } catch (err) {
        const output = err instanceof Error ? err.message : String(err);
        return { ok: false, output, status: await supervisor.getStatus() };
      }
    }
    return { ok: true, status: await supervisor.getStatus() };
  });

  app.get(`${GATEWAY_API_PREFIX}/supervisor/logs`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const query = req.query as { stream?: string; sinceId?: string };
    const afterId = parseLastEventId(req);
    if (query.stream !== "1") {
      return {
        entries:
          afterId > 0 ? supervisor.logs.snapshotSince(afterId, 300) : supervisor.logs.snapshot(300),
      };
    }

    const cfg = configStore.get();
    const stream = openSseStream({
      req,
      reply,
      tracker: sseTracker,
      authService,
      ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
      trustProxy: cfg.trustProxy,
      clientIpHeader: cfg.clientIpHeader,
      trustedProxies: cfg.trustedProxies,
    });
    if (!stream) return;

    const initialEntries =
      afterId > 0 ? supervisor.logs.snapshotSince(afterId, 300) : supervisor.logs.snapshot(150);
    for (const entry of initialEntries) {
      if (!stream.send({ id: entry.id, data: entry })) return;
    }

    const unsubscribe = supervisor.logs.subscribe((entry) => {
      stream.send({ id: entry.id, data: entry });
    });
    stream.onClose(unsubscribe);
    return;
  });

  // Unified background task inspection & live SSE streaming
  app.get(`${GATEWAY_API_PREFIX}/tasks`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const query = req.query as { domain?: string; limit?: string };
    let domain: BackgroundTaskDomain | undefined;
    if (query.domain) {
      domain = BackgroundTaskDomainEnum.parse(query.domain);
    }
    const rawLimit = query.limit ? Number.parseInt(query.limit, 10) : 20;
    const limit = Number.isFinite(rawLimit) ? Math.min(50, Math.max(1, rawLimit)) : 20;
    return { tasks: taskManager.listTasks(domain, limit) };
  });

  app.get(`${GATEWAY_API_PREFIX}/tasks/:id`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const query = req.query as { sinceId?: string; tail?: string };
    const task = taskManager.getTask(id);
    if (!task) {
      return reply.code(404).send({ ok: false, code: "TASK_NOT_FOUND", error: `Task not found: ${id}` });
    }
    const sinceId = query.sinceId ? Math.max(0, Number.parseInt(query.sinceId, 10) || 0) : 0;
    const rawTail = query.tail ? Number.parseInt(query.tail, 10) : 250;
    const tail = Number.isFinite(rawTail) ? Math.min(1000, Math.max(1, rawTail)) : 250;
    const logs = taskManager.getTaskLogs(id, sinceId, tail) ?? [];
    return { task, logs };
  });

  app.get(`${GATEWAY_API_PREFIX}/tasks/:id/stream`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const task = taskManager.getTask(id);
    if (!task) {
      return reply.code(404).send({ ok: false, code: "TASK_NOT_FOUND", error: `Task not found: ${id}` });
    }

    const cfg = configStore.get();
    const stream = openSseStream({
      req,
      reply,
      tracker: sseTracker,
      authService,
      ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
      trustProxy: cfg.trustProxy,
      clientIpHeader: cfg.clientIpHeader,
      trustedProxies: cfg.trustedProxies,
    });
    if (!stream) return;

    const afterId = parseLastEventId(req);
    const replayLogs = taskManager.getTaskLogs(id, afterId, 500) ?? [];
    let lastSentLogId = afterId;
    for (const entry of replayLogs) {
      if (!stream.send({ id: entry.id, event: "log", data: entry })) return;
      lastSentLogId = Math.max(lastSentLogId, entry.id);
    }

    const latestNow = taskManager.getTask(id) ?? task;
    if (!stream.send({ event: "status", data: latestNow })) return;

    if (latestNow.status !== "running") {
      stream.send({ event: "done", data: latestNow });
      stream.close();
      return;
    }

    const unsubscribe = taskManager.subscribeTask(id, (ev) => {
      if (ev.type === "log") {
        if (ev.entry.id <= lastSentLogId) return;
        lastSentLogId = ev.entry.id;
        stream.send({ id: ev.entry.id, event: "log", data: ev.entry });
      } else if (ev.type === "status") {
        stream.send({ event: "status", data: ev.task });
      } else if (ev.type === "done") {
        stream.send({ event: "done", data: ev.task });
        stream.close();
      }
    });
    if (unsubscribe) {
      stream.onClose(unsubscribe);
    }
    return;
  });

  app.post(`${GATEWAY_API_PREFIX}/tasks/:id/cancel`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const task = taskManager.cancelTask(id);
    return { ok: true, task };
  });

  // Version Hub
  app.get(`${GATEWAY_API_PREFIX}/versions`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const refresh = (req.query as { refresh?: string }).refresh === "1";
    return versionHub.getOverview(refresh);
  });

  app.post(`${GATEWAY_API_PREFIX}/versions/install`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = InstallVersionRequestSchema.parse(req.body);
    versionHub.assertNotBusy();
    if (body.channel) {
      await configStore.update({ releaseChannel: body.channel });
    }
    if (body.async) {
      return versionHub.startInstallAndSwitchVersion({
        version: body.version,
        ...(body.createSnapshotBeforeSwitch !== undefined
          ? { createSnapshotBeforeSwitch: body.createSnapshotBeforeSwitch }
          : {}),
        ...(body.snapshotMode !== undefined ? { snapshotMode: body.snapshotMode } : {}),
      });
    }
    return versionHub.installAndSwitchVersion({
      version: body.version,
      ...(body.createSnapshotBeforeSwitch !== undefined
        ? { createSnapshotBeforeSwitch: body.createSnapshotBeforeSwitch }
        : {}),
      ...(body.snapshotMode !== undefined ? { snapshotMode: body.snapshotMode } : {}),
    });
  });

  app.post(`${GATEWAY_API_PREFIX}/versions/prune`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return versionHub.pruneInactiveVersions();
  });

  app.delete(`${GATEWAY_API_PREFIX}/versions/:version`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { version } = req.params as { version: string };
    return versionHub.removeInstalledVersion(version);
  });

  // T3 Connect & Access / Pairing
  const extractConnectCookie = (req: FastifyRequest): string | undefined =>
    extractUpstreamT3SessionCookies(req.headers.cookie, supervisor.getSessionCookieName());

  app.get(`${GATEWAY_API_PREFIX}/connect/status`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return connectService.getStatus(extractConnectCookie(req));
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/reachability`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return connectService.checkReachability(extractConnectCookie(req));
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/toggle`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = ConnectToggleRequestSchema.parse(req.body);
    return connectService.toggle(body.enabled, body.restartImmediately, extractConnectCookie(req));
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/preferences`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = ConnectPreferencesRequestSchema.parse(req.body);
    return connectService.updatePreferences(
      {
        ...(body.publishAgentActivity !== undefined
          ? { publishAgentActivity: body.publishAgentActivity }
          : {}),
        ...(body.holdWebhooksWhileOffline !== undefined
          ? { holdWebhooksWhileOffline: body.holdWebhooksWhileOffline }
          : {}),
      },
      extractConnectCookie(req),
    );
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/devices/:code`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { code } = req.params as { code: string };
    const { action } = ConnectDeviceActionSchema.parse(req.body);
    return connectService.manageDevice(code, action, extractConnectCookie(req));
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/logout`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return connectService.logout(extractConnectCookie(req));
  });

  app.post(`${GATEWAY_API_PREFIX}/connect/host-request`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = ConnectHostEnrollRequestSchema.parse(req.body);
    return connectService.requestHostEnrollment(body.email, extractConnectCookie(req));
  });

  app.delete(`${GATEWAY_API_PREFIX}/connect/host-request`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return connectService.cancelHostEnrollment(extractConnectCookie(req));
  });

  app.get(`${GATEWAY_API_PREFIX}/access/sessions`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const [sessions, pairings] = await Promise.all([
      supervisor.getState() === "healthy"
        ? authBridge.listSessionsStrict()
        : authBridge.listSessions(),
      authBridge.listPairings(),
    ]);
    const settings = configStore.get();
    return {
      sessions,
      pairings,
      settings,
      clientNetwork: buildClientNetworkDiagnostics(req.raw, settings),
      serverTimeMs: Date.now(),
    };
  });

  app.post(`${GATEWAY_API_PREFIX}/access/pairings`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const force = Boolean((req.body as { regenerate?: boolean } | undefined)?.regenerate);
    const origin = resolvePublicOrigin(req, services);
    return authBridge.getOrCreateManualPairing(origin, force);
  });

  app.delete(`${GATEWAY_API_PREFIX}/access/sessions/:id`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    if (!isSafeSessionId(id)) {
      return reply.code(400).send({
        ok: false,
        code: "INVALID_SESSION_ID",
        error: "Invalid session identifier.",
      });
    }
    const ok = await authBridge.revokeSession(id);
    return { ok };
  });

  app.post(`${GATEWAY_API_PREFIX}/access/sessions/revoke-batch`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = BulkRevokeSessionsRequestSchema.parse(req.body);
    if (body.sessionIds.some((id) => !isSafeSessionId(id))) {
      return reply.code(400).send({
        ok: false,
        code: "INVALID_SESSION_ID",
        error: "One or more session identifiers are invalid.",
      });
    }
    return authBridge.revokeSessionsBatch(body.sessionIds);
  });

  app.post(`${GATEWAY_API_PREFIX}/access/sessions/prune-idle`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    if (supervisor.getState() !== "healthy") {
      return reply.code(503).send({
        ok: false,
        code: "UPSTREAM_UNAVAILABLE",
        error: "T3 Code server is not ready; cannot inspect live session status.",
      });
    }
    const body = PruneIdleSessionsRequestSchema.parse(req.body);
    const desktopState = desktopSupervisor.getState();
    return authBridge.pruneIdleSessions({
      idleDays: body.idleDays,
      includeCloudConnect: body.includeCloudConnect,
      protectVncDesktop: desktopState === "waking" || desktopState === "running",
      strict: true,
      maxBatch: 50,
      timeBudgetMs: 20_000,
      log: (line) => supervisor.logs.push("system", line),
    });
  });

  // Desktop <-> Web Client Settings & Direct-Environment Synchronizer
  app.get(`${GATEWAY_API_PREFIX}/sync/state`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return clientSyncService.getSyncState();
  });

  app.post(`${GATEWAY_API_PREFIX}/sync/push`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = ClientSyncPushRequestSchema.parse(req.body);
    return clientSyncService.pushFromBrowser(body);
  });

  app.get(`${GATEWAY_API_PREFIX}/settings`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const cfg = configStore.get();
    return {
      ...cfg,
      diskCleanup: cfg.diskCleanup,
    };
  });

  app.put(`${GATEWAY_API_PREFIX}/settings`, async (req, reply) => {
    const capturedRemoteAddress = req.raw.socket?.remoteAddress;
    if (!(await requireAdmin(req, reply))) return;
    const body = UpdateGatewaySettingsRequestSchema.parse(req.body);

    let prevEnvLabel = "";
    let prevReleaseBaseUrl = "";
    let prevSessionAutoPruneDays = 0;
    let updated: GatewayPersistedConfig;
    try {
      updated = await configStore.update((prev) => {
        prevEnvLabel = prev.workerEnv.environmentLabel;
        prevReleaseBaseUrl = prev.releaseBaseUrl;
        prevSessionAutoPruneDays = prev.sessionAutoPruneDays;

        // Server-side Anti-Lockout Guard inside atomic writeQueue (zero TOCTOU race)
        const nextTrustProxy = body.trustProxy ?? prev.trustProxy;
        const nextClientIpHeader = body.clientIpHeader ?? prev.clientIpHeader;
        const nextTrustedProxies = body.trustedProxies ?? prev.trustedProxies;
        const nextIpAccessControl = {
          ...prev.ipAccessControl,
          ...(body.ipAccessControl?.enabled !== undefined
            ? { enabled: body.ipAccessControl.enabled }
            : {}),
          ...(body.ipAccessControl?.whitelistScope !== undefined
            ? { whitelistScope: body.ipAccessControl.whitelistScope }
            : {}),
          ...(body.ipAccessControl?.alwaysAllowLoopback !== undefined
            ? { alwaysAllowLoopback: body.ipAccessControl.alwaysAllowLoopback }
            : {}),
          ...(body.ipAccessControl?.allowlist !== undefined
            ? { allowlist: body.ipAccessControl.allowlist }
            : {}),
          ...(body.ipAccessControl?.denylist !== undefined
            ? { denylist: body.ipAccessControl.denylist }
            : {}),
        };

        const simIp = resolveRealClientIp({
          remoteAddress: capturedRemoteAddress,
          headers: req.headers,
          trustProxy: nextTrustProxy,
          clientIpHeader: nextClientIpHeader,
          trustedProxies: nextTrustedProxies,
        });
        const simAcl = evaluateIpAccessControl({
          resolvedIp: simIp.ip,
          peerIp: simIp.peerIp,
          source: simIp.source,
          hasProxyHeaders: simIp.hasProxyHeaders,
          malformedHeader: simIp.malformedHeader,
          config: nextIpAccessControl,
          isAuthenticatedGatewaySession: true,
          isPassthroughRoute: false,
        });
        if (!simAcl.allowed) {
          throw new SelfLockoutError(simIp.ip || "unknown", simAcl.reason);
        }

        return {
          ...(body.adminPath ? { adminPath: body.adminPath } : {}),
          ...(body.vncPath ? { vncPath: body.vncPath } : {}),
          ...(body.locale ? { locale: body.locale } : {}),
          ...(body.theme ? { theme: body.theme } : {}),
          ...(body.trustProxy !== undefined ? { trustProxy: body.trustProxy } : {}),
          ...(body.publicUrl !== undefined ? { publicUrl: body.publicUrl } : {}),
          ...(body.allowPublicWebhooks !== undefined
            ? { allowPublicWebhooks: body.allowPublicWebhooks }
            : {}),
          ...(body.allowGuestSharing !== undefined
            ? { allowGuestSharing: body.allowGuestSharing }
            : {}),
          ...(body.allowExternalMcp !== undefined
            ? { allowExternalMcp: body.allowExternalMcp }
            : {}),
          ...(body.allowNativeClientPassthrough !== undefined
            ? { allowNativeClientPassthrough: body.allowNativeClientPassthrough }
            : {}),
          ...(body.clientIpHeader !== undefined ? { clientIpHeader: body.clientIpHeader } : {}),
          ...(body.trustedProxies !== undefined ? { trustedProxies: body.trustedProxies } : {}),
          ...(body.ipAccessControl !== undefined ? { ipAccessControl: body.ipAccessControl } : {}),
          ...(body.releaseChannel ? { releaseChannel: body.releaseChannel } : {}),
          ...(body.releaseBaseUrl !== undefined ? { releaseBaseUrl: body.releaseBaseUrl } : {}),
          ...(body.linkedUpdateSnapshotMode !== undefined
            ? { linkedUpdateSnapshotMode: body.linkedUpdateSnapshotMode }
            : {}),
          ...(body.maxRetainedVersions !== undefined
            ? { maxRetainedVersions: body.maxRetainedVersions }
            : {}),
          ...(body.sessionAutoPruneDays !== undefined
            ? { sessionAutoPruneDays: body.sessionAutoPruneDays }
            : {}),
          ...(body.diskCleanup !== undefined ? { diskCleanup: body.diskCleanup } : {}),
          ...(body.environmentLabel !== undefined
            ? {
                workerEnv: {
                  ...prev.workerEnv,
                  environmentLabel: body.environmentLabel,
                },
              }
            : {}),
        };
      });
    } catch (err) {
      if (err instanceof SelfLockoutError) {
        return reply.code(400).send({
          ok: false,
          code: err.code,
          error: err.message,
          resolvedIp: err.resolvedIp,
        });
      }
      throw err;
    }

    if (body.maxRetainedVersions !== undefined && body.maxRetainedVersions > 0) {
      await versionHub.enforceVersionRetention().catch(() => undefined);
    }

    const labelChanged = body.environmentLabel !== undefined && body.environmentLabel !== prevEnvLabel;
    const releaseMirrorChanged =
      body.releaseBaseUrl !== undefined && body.releaseBaseUrl !== prevReleaseBaseUrl;

    if (body.locale) {
      // Sync client-settings language before any environmentLabel desktop restart to avoid restarting desktop twice
      await desktopSupervisor.syncLocaleFromGateway(body.locale, { skipRestart: labelChanged });
    }

    if (labelChanged || releaseMirrorChanged) {
      if (supervisor.getState() === "healthy" && !supervisor.isRemoteUpdateInFlight()) {
        await supervisor.restart();
      }
      if (labelChanged) {
        await desktopSupervisor.syncEnvironmentLabel().catch(() => undefined);
      } else if (releaseMirrorChanged) {
        await desktopSupervisor.reloadRunningT3DesktopApp().catch(() => undefined);
      }
    }

    if (body.newPassword) {
      await authService.setPassword(body.newPassword, body.revokeAllSessions);
      if (body.revokeAllSessions) {
        sseTracker.disconnectRevokedSessions(authService);
        try {
          await authBridge.revokeAllTokensAndSessions({
            log: (line) => supervisor.logs.push("system", line),
          });
        } catch (err) {
          req.log.warn(
            { err },
            "Failed to revoke upstream T3 sessions during gateway password rotation",
          );
        }
      }
      const fresh = authService.issueSessionToken();
      reply.setCookie(GATEWAY_SESSION_COOKIE, fresh.token, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureRequest(req, updated),
        maxAge: fresh.maxAgeSeconds,
      });
    }

    let immediateSessionPrune:
      | {
          readonly revokedCount: number;
          readonly failedCount: number;
          readonly remainingAsync: boolean;
        }
      | undefined;

    if (
      body.sessionAutoPruneDays !== undefined &&
      updated.sessionAutoPruneDays > 0 &&
      (prevSessionAutoPruneDays === 0 ||
        updated.sessionAutoPruneDays < prevSessionAutoPruneDays) &&
      !(body.newPassword && body.revokeAllSessions) &&
      supervisor.getState() === "healthy" &&
      !versionHub.isBusy() &&
      !snapshotService.isBusy() &&
      !supervisor.isRemoteUpdateInFlight()
    ) {
      const bgAutoPruneOptions = {
        shouldRun: () =>
          supervisor.getState() === "healthy" &&
          !supervisor.isRemoteUpdateInFlight() &&
          !versionHub.isBusy() &&
          !snapshotService.isBusy(),
        log: (line: string) => supervisor.logs.push("system", line),
      };
      try {
        const pruneRes = await authBridge.pruneIdleSessions({
          idleDays: updated.sessionAutoPruneDays,
          includeCloudConnect: false,
          protectVncDesktop: true,
          maxBatch: 20,
          timeBudgetMs: 8_000,
          shouldContinue: () =>
            configStore.get().sessionAutoPruneDays > 0 &&
            supervisor.getState() === "healthy" &&
            !supervisor.isRemoteUpdateInFlight() &&
            !versionHub.isBusy() &&
            !snapshotService.isBusy(),
          log: bgAutoPruneOptions.log,
        });
        const remainingAsync = (pruneRes.remainingCount ?? 0) > 0;
        if (remainingAsync) {
          authBridge.triggerBackgroundAutoPrune(bgAutoPruneOptions);
        }
        immediateSessionPrune = {
          revokedCount: pruneRes.revokedIds.length,
          failedCount: pruneRes.failedIds.length,
          remainingAsync,
        };
      } catch (err) {
        const statusCode =
          err && typeof err === "object" && "statusCode" in err
            ? (err as { statusCode?: unknown }).statusCode
            : undefined;
        if (statusCode === 409) {
          authBridge.triggerBackgroundAutoPrune(bgAutoPruneOptions);
          immediateSessionPrune = {
            revokedCount: 0,
            failedCount: 0,
            remainingAsync: true,
          };
        }
      }
    }

    return {
      ok: true,
      config: updated,
      clientNetwork: buildClientNetworkDiagnostics(req.raw, updated, capturedRemoteAddress),
      serverTimeMs: Date.now(),
      ...(immediateSessionPrune ? { immediateSessionPrune } : {}),
    };
  });

  // Virtual Desktop Control
  app.get(`${GATEWAY_API_PREFIX}/desktop/status`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return desktopSupervisor.getStatus();
  });

  app.post(`${GATEWAY_API_PREFIX}/desktop/action`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    if (!desktopSupervisor.supported) {
      return reply.code(403).send({ ok: false, code: "CAPABILITY_UNAVAILABLE", error: "Desktop not supported in headless variant." });
    }
    const { action, async: runAsync } = DesktopActionRequestSchema.parse(req.body);
    if (action === "start") {
      if (runAsync) {
        void desktopSupervisor.start().catch(() => undefined);
        return reply.code(202).send(desktopSupervisor.getStatus());
      }
      return desktopSupervisor.start();
    }
    if (action === "stop") return desktopSupervisor.stop();
    if (action === "restart") {
      if (runAsync) {
        void desktopSupervisor.restart().catch(() => undefined);
        return reply.code(202).send(desktopSupervisor.getStatus());
      }
      return desktopSupervisor.restart();
    }
    if (action === "launch-t3-desktop") {
      await desktopSupervisor.launchT3DesktopApp();
      return desktopSupervisor.getStatus();
    }
    await desktopSupervisor.launchChromiumBrowser();
    return desktopSupervisor.getStatus();
  });

  app.put(`${GATEWAY_API_PREFIX}/desktop/config`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    if (!desktopSupervisor.supported) {
      return reply.code(403).send({ ok: false, code: "CAPABILITY_UNAVAILABLE", error: "Desktop not supported in headless variant." });
    }
    const rawPatch = DesktopConfigSchema.partial().parse(req.body);
    const normalizedPatch =
      rawPatch.browserMode !== undefined
        ? (() => {
            const effectiveMode = resolveEffectiveBrowserMode(
              rawPatch.browserMode,
              desktopSupervisor.supported,
            );
            return {
              ...rawPatch,
              browserMode: effectiveMode,
              enableDesktopBrowserMcp: effectiveMode === "desktop",
              enableHeadlessPlaywrightMcp: effectiveMode === "headless",
            };
          })()
        : rawPatch;
    const status = await desktopSupervisor.updateConfig(normalizedPatch);
    if (normalizedPatch.browserMode !== undefined || normalizedPatch.cdpPort !== undefined) {
      await providerService.resyncBrowserMcpForActiveVersion().catch(() => undefined);
    }
    return status;
  });

  // Providers, Browser MCP & Mise Toolchains
  app.get(`${GATEWAY_API_PREFIX}/providers`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return providerService.getOverview();
  });

  app.post(`${GATEWAY_API_PREFIX}/providers/packages`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = PackageMutationRequestSchema.parse(req.body);
    if (body.async) {
      const { task } = providerService.startPackageMutation({
        kind: body.kind,
        id: body.id,
        action: body.action,
        source: "manual",
      });
      return reply.code(202).send({ ok: true, accepted: true, task });
    }
    return providerService.mutatePackage({
      kind: body.kind,
      id: body.id,
      action: body.action,
    });
  });

  app.put(`${GATEWAY_API_PREFIX}/providers/env`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const parsed = UpdateWorkerEnvRequestSchema.parse(req.body ?? {});
    return providerService.updateWorkerEnv(parsed.workerEnv, parsed.restartServer !== false);
  });

  app.post(`${GATEWAY_API_PREFIX}/providers/browser-mcp`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = UpdateBrowserModeRequestSchema.parse(req.body ?? {});
    if (body.mode !== undefined) {
      return providerService.setBrowserMode(body.mode);
    }
    return providerService.syncBrowserMcpRegistrations(
      Boolean(body.desktopBrowserMcp),
      Boolean(body.headlessPlaywrightMcp),
    );
  });

  // Snapshots & Restore
  app.get(`${GATEWAY_API_PREFIX}/snapshots`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    return { snapshots: await snapshotService.listSnapshots() };
  });

  app.post(`${GATEWAY_API_PREFIX}/snapshots`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const body = CreateSnapshotRequestSchema.parse(req.body);
    if (body.async) {
      const { task } = taskManager.startTask({
        domain: "snapshot",
        action: `snapshot:create:${body.scope}`,
        title: body.scope === "full" ? "Create Full Snapshot" : "Create Config Snapshot",
        target: { kind: "snapshot", action: "create", id: body.scope },
        initialPhase: "staging",
        cancellable: false,
        run: async (ctx) =>
          snapshotService.createSnapshot(
            { scope: body.scope, note: body.note },
            {
              onProgress: (phase, logLine) => {
                ctx.setProgress({ phase });
                if (logLine) ctx.log("system", logLine);
              },
            },
          ),
      });
      return reply.code(202).send({ ok: true, accepted: true, task });
    }
    const created = await snapshotService.createSnapshot(body);
    return { ok: true, snapshot: created };
  });

  app.post(`${GATEWAY_API_PREFIX}/snapshots/:id/restore`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const body = RestoreSnapshotRequestSchema.parse(req.body);
    if (body.async) {
      const { task } = taskManager.startTask({
        domain: "snapshot",
        action: `snapshot:restore:${body.scope}`,
        title: `Restore Snapshot (${body.scope})`,
        target: { kind: "snapshot", action: "restore", id },
        initialPhase: "verifying",
        cancellable: false,
        guard: () => snapshotService.assertRestoreAllowed(),
        run: async (ctx) => {
          await snapshotService.restoreSnapshot(id, body.scope, {
            onProgress: (phase, logLine) => {
              ctx.setProgress({ phase });
              if (logLine) ctx.log("system", logLine);
            },
          });
          return { ok: true, id, scope: body.scope };
        },
      });
      return reply.code(202).send({ ok: true, accepted: true, task });
    }
    await snapshotService.restoreSnapshot(id, body.scope);
    return { ok: true };
  });

  app.delete(`${GATEWAY_API_PREFIX}/snapshots/:id`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const deleted = await snapshotService.deleteSnapshot(id);
    return { ok: deleted };
  });

  app.get(`${GATEWAY_API_PREFIX}/snapshots/:id/export`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const { id } = req.params as { id: string };
    const opened = await snapshotService.openExportStream(id);
    if (!opened) {
      return reply.code(404).send({ ok: false, error: "Snapshot archive not found." });
    }
    reply.header("Content-Type", "application/gzip");
    reply.header("Content-Disposition", `attachment; filename="${opened.filename}"`);
    reply.header("Content-Length", String(opened.sizeBytes));
    return reply.send(opened.stream);
  });

  app.post(`${GATEWAY_API_PREFIX}/snapshots/import`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const file = await req.file();
    if (!file) {
      return reply.code(400).send({ ok: false, error: "No archive file uploaded." });
    }
    const stagingBase = path.join(gatewayEnv.T3GW_SNAPSHOTS_DIR, ".staging");
    await fs.mkdir(stagingBase, { recursive: true, mode: 0o700 });
    const tmpUploadPath = path.join(
      stagingBase,
      `upload-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tar.gz`,
    );
    try {
      await pipeline(file.file, fsSync.createWriteStream(tmpUploadPath, { mode: 0o600 }));
      if (file.file.truncated) {
        await fs.rm(tmpUploadPath, { force: true }).catch(() => undefined);
        return reply
          .code(413)
          .send({ ok: false, error: "Snapshot archive exceeds the 512 MiB upload limit." });
      }
      const imported = await snapshotService.importSnapshotFromFile(tmpUploadPath, file.filename);
      return { ok: true, snapshot: imported };
    } catch (err) {
      await fs.rm(tmpUploadPath, { force: true }).catch(() => undefined);
      throw err;
    }
  });

  // Storage Inspection & Disk Cleanup
  app.get(`${GATEWAY_API_PREFIX}/storage/scan`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const rawQuery = (req.query ?? {}) as Record<string, unknown>;
    const cfgDisk = configStore.get().diskCleanup;
    const cleanQueryVal = (v: unknown): unknown =>
      typeof v === "string" && v.trim() === "" ? undefined : v;
    const scanOpts = DiskCleanupScanOptionsSchema.parse({
      snapshotKeepCount: cleanQueryVal(rawQuery.snapshotKeepCount) ?? cfgDisk.snapshotKeepCount,
      scratchMinAgeDays: cleanQueryVal(rawQuery.scratchMinAgeDays) ?? cfgDisk.scratchMinAgeDays,
      logMinAgeDays: cleanQueryVal(rawQuery.logMinAgeDays) ?? cfgDisk.logMinAgeDays,
    });
    return diskCleanupService.scan(scanOpts);
  });

  app.post(`${GATEWAY_API_PREFIX}/storage/cleanup`, async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return;
    const cfgDisk = configStore.get().diskCleanup;
    const bodyObj =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const parsed = DiskCleanupRunRequestSchema.parse(
      bodyObj
        ? {
            ...bodyObj,
            snapshotKeepCount: bodyObj.snapshotKeepCount ?? cfgDisk.snapshotKeepCount,
            scratchMinAgeDays: bodyObj.scratchMinAgeDays ?? cfgDisk.scratchMinAgeDays,
            logMinAgeDays: bodyObj.logMinAgeDays ?? cfgDisk.logMinAgeDays,
          }
        : req.body,
    );

    if (parsed.async && taskManager) {
      const { task } = taskManager.startTask({
        domain: "storage",
        action: "storage:cleanup",
        title: "Disk Cleanup",
        target: { kind: "storage", action: "cleanup" },
        initialPhase: "scanning",
        cancellable: false,
        guard: () => {
          if (!taskManager.getActiveTask("storage") && diskCleanupService.isBusy()) {
            throw createHttpError("A disk cleanup task is already running.", 409, {
              code: "STORAGE_CLEANUP_IN_PROGRESS",
            });
          }
        },
        run: async (ctx) => {
          const result = await diskCleanupService.runCleanup(parsed, {
            onProgress: (phase, percent, logLine) => {
              ctx.setProgress({
                phase,
                ...(percent !== undefined ? { percent } : {}),
              });
              if (logLine) {
                ctx.log("system", logLine);
              }
            },
            onLog: (stream, line) => {
              ctx.log(stream, line);
            },
            signal: ctx.signal,
          });

          if (result.totalFailedCount > 0 && result.totalDeletedCount === 0) {
            const firstError =
              result.categories.flatMap((c) => c.errors)[0] ?? "unknown deletion error";
            throw new Error(
              `Disk cleanup failed for all ${result.totalFailedCount} item(s): ${firstError}`,
            );
          }

          if (result.totalFailedCount > 0 && result.totalDeletedCount > 0) {
            ctx.log(
              "stderr",
              `[storage] Warning: completed with partial failures (${result.totalDeletedCount} removed, ${result.totalFailedCount} failed).`,
            );
          }

          return result;
        },
      });
      return reply.code(202).send({ ok: true, accepted: true, task });
    }

    const activeStorageTask = taskManager?.getActiveTask("storage");
    if (activeStorageTask) {
      throw createHttpError("A disk cleanup task is already running.", 409, {
        code: "TASK_CONFLICT",
        activeTaskId: activeStorageTask.id,
      });
    }
    const result = await diskCleanupService.runCleanup(parsed);
    const report = await diskCleanupService.scan({
      snapshotKeepCount: parsed.snapshotKeepCount,
      scratchMinAgeDays: parsed.scratchMinAgeDays,
      logMinAgeDays: parsed.logMinAgeDays,
    });
    return { ok: true, result, report };
  });

  return { sseTracker, taskManager };
}
