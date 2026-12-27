import {
  GATEWAY_API_PREFIX,
  type BackgroundTaskDomain,
  type BackgroundTaskSummary,
  type BootstrapResponse,
  type BrowserEngineMode,
  type ClientNetworkDiagnostics,
  type ClientSyncPushRequest,
  type ClientSyncState,
  type ConnectReachability,
  type ConnectStatus,
  type DesktopConfig,
  type DesktopStatus,
  type DiskCleanupReportResponse,
  type DiskCleanupRunRequest,
  type DiskCleanupRunResult,
  type DiskCleanupScanOptions,
  type GatewayPersistedConfig,
  type ProvidersOverview,
  type PruneVersionsResponse,
  type RevokeSessionsResult,
  type SnapshotItem,
  type SnapshotScope,
  type SupervisorStatus,
  type T3ClientSession,
  type TaskLogEntry,
  type UpdateGatewaySettingsRequest,
  type VersionsOverview,
  type WorkerEnvConfig,
} from "@t3-docker/shared";

export class ApiError extends Error {
  public constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly activeTaskId?: string,
  ) {
    super(message);
  }
}

type UnauthorizedHandler = () => void;
let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

function notifyUnauthorizedIfNeeded(path: string, status: number): void {
  if (
    status === 401 &&
    unauthorizedHandler &&
    path !== "/auth/login" &&
    path !== "/auth/setup" &&
    path !== "/bootstrap"
  ) {
    unauthorizedHandler();
  }
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${GATEWAY_API_PREFIX}${path}`, {
    credentials: "same-origin",
    headers: {
      ...(init?.body && !(init.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  if (!res.ok) {
    let payload: { error?: string; code?: string; activeTaskId?: string } = {};
    try {
      payload = (await res.json()) as { error?: string; code?: string; activeTaskId?: string };
    } catch {
      // Ignore non-JSON error body
    }
    notifyUnauthorizedIfNeeded(path, res.status);
    throw new ApiError(
      payload.error || `HTTP ${res.status}`,
      res.status,
      payload.code,
      payload.activeTaskId,
    );
  }

  return (await res.json()) as T;
}

export interface AsyncTaskAcceptedResponse {
  readonly ok: boolean;
  readonly accepted: boolean;
  readonly task: BackgroundTaskSummary;
  readonly status?: SupervisorStatus;
}

export const gatewayApi = {
  getBootstrap: () => requestJson<BootstrapResponse>("/bootstrap"),

  completeSetup: (input: {
    password: string;
    locale?: "zh-CN" | "en-US";
    theme?: "dark" | "light" | "system";
    environmentLabel?: string;
  }) =>
    requestJson<{ ok: boolean }>("/auth/setup", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  login: (password: string) =>
    requestJson<{ ok: boolean }>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),

  logout: () => requestJson<{ ok: boolean }>("/auth/logout", { method: "POST" }),

  getSupervisorStatus: () => requestJson<SupervisorStatus>("/supervisor/status"),

  supervisorAction: (
    action: "start" | "stop" | "restart" | "doctor",
    opts?: { async?: boolean },
  ) =>
    requestJson<{
      ok: boolean;
      accepted?: boolean;
      task?: BackgroundTaskSummary;
      output?: string;
      status: SupervisorStatus;
    }>("/supervisor/action", {
      method: "POST",
      body: JSON.stringify({ action, ...(opts?.async ? { async: true } : {}) }),
    }),

  listTasks: (domain?: BackgroundTaskDomain, limit = 20) => {
    const qs = new URLSearchParams();
    if (domain) qs.set("domain", domain);
    qs.set("limit", String(limit));
    return requestJson<{ tasks: BackgroundTaskSummary[] }>(`/tasks?${qs.toString()}`);
  },

  getTask: (id: string, sinceId = 0, tail = 250) => {
    const qs = new URLSearchParams();
    if (sinceId > 0) qs.set("sinceId", String(sinceId));
    qs.set("tail", String(tail));
    return requestJson<{ task: BackgroundTaskSummary; logs: TaskLogEntry[] }>(
      `/tasks/${encodeURIComponent(id)}?${qs.toString()}`,
    );
  },

  cancelTask: (id: string) =>
    requestJson<{ ok: boolean; task: BackgroundTaskSummary }>(
      `/tasks/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
    ),

  getVersions: (refresh = false) =>
    requestJson<VersionsOverview>(`/versions${refresh ? "?refresh=1" : ""}`),

  installVersion: (input: {
    version: string;
    channel?: "stable" | "nightly";
    createSnapshotBeforeSwitch?: boolean;
    snapshotMode?: "none" | "config" | "full";
    async?: boolean;
  }) =>
    requestJson<VersionsOverview>("/versions/install", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  deleteVersion: (version: string) =>
    requestJson<VersionsOverview>(`/versions/${encodeURIComponent(version)}`, {
      method: "DELETE",
    }),

  pruneInactiveVersions: () =>
    requestJson<PruneVersionsResponse>("/versions/prune", {
      method: "POST",
    }),

  getConnectStatus: () => requestJson<ConnectStatus>("/connect/status"),

  checkConnectReachability: () =>
    requestJson<ConnectReachability>("/connect/reachability", {
      method: "POST",
    }),

  toggleConnect: (enabled: boolean, restartImmediately = true) =>
    requestJson<ConnectStatus>("/connect/toggle", {
      method: "POST",
      body: JSON.stringify({ enabled, restartImmediately }),
    }),

  updateConnectPreferences: (prefs: {
    publishAgentActivity?: boolean;
    holdWebhooksWhileOffline?: boolean;
  }) =>
    requestJson<ConnectStatus>("/connect/preferences", {
      method: "POST",
      body: JSON.stringify(prefs),
    }),

  manageConnectDevice: (code: string, action: "approve" | "revoke") =>
    requestJson<ConnectStatus>(`/connect/devices/${encodeURIComponent(code)}`, {
      method: "POST",
      body: JSON.stringify({ action }),
    }),

  logoutConnect: () => requestJson<ConnectStatus>("/connect/logout", { method: "POST" }),

  requestConnectHostEnrollment: (email: string) =>
    requestJson<ConnectStatus>("/connect/host-request", {
      method: "POST",
      body: JSON.stringify({ email }),
    }),

  cancelConnectHostEnrollment: () =>
    requestJson<ConnectStatus>("/connect/host-request", {
      method: "DELETE",
    }),

  getAccessSessions: () =>
    requestJson<{
      sessions: T3ClientSession[];
      pairings: Array<{ id: string; label?: string; expiresAt?: string }>;
      settings: GatewayPersistedConfig;
      clientNetwork?: ClientNetworkDiagnostics;
      serverTimeMs?: number;
    }>("/access/sessions"),

  createPairingLink: (regenerate = false) =>
    requestJson<{ url: string; expiresAtMs: number }>("/access/pairings", {
      method: "POST",
      body: JSON.stringify({ regenerate }),
    }),

  revokeSession: (id: string) =>
    requestJson<{ ok: boolean }>(`/access/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  revokeSessionsBatch: (sessionIds: string[]) =>
    requestJson<RevokeSessionsResult>("/access/sessions/revoke-batch", {
      method: "POST",
      body: JSON.stringify({ sessionIds }),
    }),

  pruneIdleSessions: (idleDays: number, includeCloudConnect = false) =>
    requestJson<RevokeSessionsResult>("/access/sessions/prune-idle", {
      method: "POST",
      body: JSON.stringify({ idleDays, includeCloudConnect }),
    }),

  getSyncState: () => requestJson<ClientSyncState>("/sync/state"),

  pushSyncState: (input: ClientSyncPushRequest) =>
    requestJson<ClientSyncState>("/sync/push", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  updateGatewaySettings: (input: UpdateGatewaySettingsRequest) =>
    requestJson<{
      ok: boolean;
      config: GatewayPersistedConfig;
      clientNetwork?: ClientNetworkDiagnostics;
      serverTimeMs?: number;
      immediateSessionPrune?: {
        revokedCount: number;
        failedCount: number;
        remainingAsync: boolean;
      };
    }>("/settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  getDesktopStatus: () => requestJson<DesktopStatus>("/desktop/status"),

  desktopAction: (
    action: "start" | "stop" | "restart" | "launch-t3-desktop" | "launch-chromium",
    opts?: { async?: boolean },
  ) =>
    requestJson<DesktopStatus>("/desktop/action", {
      method: "POST",
      body: JSON.stringify({ action, ...(opts?.async ? { async: true } : {}) }),
    }),

  updateDesktopConfig: (patch: Partial<DesktopConfig>) =>
    requestJson<DesktopStatus>("/desktop/config", {
      method: "PUT",
      body: JSON.stringify(patch),
    }),

  getProviders: () => requestJson<ProvidersOverview>("/providers"),

  mutatePackage: (input: {
    kind: "agent" | "toolchain";
    id: string;
    action: "install" | "upgrade" | "uninstall";
  }) =>
    requestJson<ProvidersOverview>("/providers/packages", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  mutatePackageAsync: (input: {
    kind: "agent" | "toolchain";
    id: string;
    action: "install" | "upgrade" | "uninstall";
  }) =>
    requestJson<AsyncTaskAcceptedResponse>("/providers/packages", {
      method: "POST",
      body: JSON.stringify({ ...input, async: true }),
    }),

  updateWorkerEnv: (workerEnv: Partial<WorkerEnvConfig>, restartServer = true) =>
    requestJson<ProvidersOverview>("/providers/env", {
      method: "PUT",
      body: JSON.stringify({ workerEnv, restartServer }),
    }),

  setBrowserMode: (mode: BrowserEngineMode) =>
    requestJson<ProvidersOverview>("/providers/browser-mcp", {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),

  syncBrowserMcp: (desktopBrowserMcp: boolean, headlessPlaywrightMcp: boolean) =>
    requestJson<ProvidersOverview>("/providers/browser-mcp", {
      method: "POST",
      body: JSON.stringify({ desktopBrowserMcp, headlessPlaywrightMcp }),
    }),

  getSnapshots: () => requestJson<{ snapshots: SnapshotItem[] }>("/snapshots"),

  createSnapshot: (scope: SnapshotScope, note: string) =>
    requestJson<{ ok: boolean; snapshot: SnapshotItem }>("/snapshots", {
      method: "POST",
      body: JSON.stringify({ scope, note }),
    }),

  createSnapshotAsync: (scope: SnapshotScope, note: string) =>
    requestJson<AsyncTaskAcceptedResponse>("/snapshots", {
      method: "POST",
      body: JSON.stringify({ scope, note, async: true }),
    }),

  restoreSnapshot: (id: string, scope: SnapshotScope) =>
    requestJson<{ ok: boolean }>(`/snapshots/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),

  restoreSnapshotAsync: (id: string, scope: SnapshotScope) =>
    requestJson<AsyncTaskAcceptedResponse>(`/snapshots/${encodeURIComponent(id)}/restore`, {
      method: "POST",
      body: JSON.stringify({ scope, async: true }),
    }),

  deleteSnapshot: (id: string) =>
    requestJson<{ ok: boolean }>(`/snapshots/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  importSnapshot: (file: File, onProgress?: (percent: number) => void) =>
    new Promise<{ ok: boolean; snapshot: SnapshotItem }>((resolve, reject) => {
      const fd = new FormData();
      fd.append("file", file);
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `${GATEWAY_API_PREFIX}/snapshots/import`);
      xhr.withCredentials = true;

      if (xhr.upload && onProgress) {
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            onProgress(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
          }
        };
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            onProgress?.(100);
            resolve(JSON.parse(xhr.responseText) as { ok: boolean; snapshot: SnapshotItem });
          } catch {
            reject(new ApiError("Invalid JSON response from server", xhr.status));
          }
          return;
        }
        let payload: { error?: string; code?: string } = {};
        try {
          payload = JSON.parse(xhr.responseText) as { error?: string; code?: string };
        } catch {
          // Ignore non-JSON body
        }
        notifyUnauthorizedIfNeeded("/snapshots/import", xhr.status);
        reject(new ApiError(payload.error || `HTTP ${xhr.status}`, xhr.status, payload.code));
      };
      xhr.onerror = () => reject(new ApiError("Network error during upload", 0));
      xhr.onabort = () => reject(new ApiError("Upload aborted", 0));
      xhr.send(fd);
    }),

  scanStorage: (opts?: Partial<DiskCleanupScanOptions>) => {
    const qs = new URLSearchParams();
    if (opts?.snapshotKeepCount !== undefined) {
      qs.set("snapshotKeepCount", String(opts.snapshotKeepCount));
    }
    if (opts?.scratchMinAgeDays !== undefined) {
      qs.set("scratchMinAgeDays", String(opts.scratchMinAgeDays));
    }
    if (opts?.logMinAgeDays !== undefined) {
      qs.set("logMinAgeDays", String(opts.logMinAgeDays));
    }
    const suffix = qs.toString();
    return requestJson<DiskCleanupReportResponse>(
      `/storage/scan${suffix ? `?${suffix}` : ""}`,
    );
  },

  runDiskCleanup: (input: DiskCleanupRunRequest) =>
    requestJson<{
      ok: boolean;
      result: DiskCleanupRunResult;
      report: DiskCleanupReportResponse;
    }>("/storage/cleanup", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  runDiskCleanupAsync: (input: Omit<DiskCleanupRunRequest, "async">) =>
    requestJson<AsyncTaskAcceptedResponse>("/storage/cleanup", {
      method: "POST",
      body: JSON.stringify({ ...input, async: true }),
    }),
};
