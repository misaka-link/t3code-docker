import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Activity,
  AlertCircle,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  ExternalLink,
  Info,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  Mail,
  RefreshCw,
  Repeat,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  SESSION_VNC_DESKTOP_LABEL,
  getSessionLastActivityMs,
  selectIdleSessionsToPrune,
  type ClientIpHeaderMode,
  type ClientNetworkDiagnostics,
  type ClientSyncState,
  type ConnectReachability,
  type ConnectStatus,
  type GatewayPersistedConfig,
  type IpAccessControlConfig,
  type SupportedLocale,
  type T3ClientSession,
} from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import type { TranslationDict } from "../i18n/zh-CN";
import { gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { applySyncStateToBrowser, collectBrowserSyncPayload } from "../lib/client-sync";
import { Badge, Button, Input, Select, Switch } from "../components/ui";
import { GatewayIpAccessCard } from "../components/GatewayIpAccessCard";

const IDLE_PRUNE_PRESETS = [1, 3, 7, 14, 30] as const;
const SESSION_AUTO_PRUNE_PRESETS = [0, 1, 3, 7, 14, 30, 60, 90] as const;
const STALE_SESSION_MS = 7 * 86_400_000;
const BULK_REVOKE_CHUNK_SIZE = 200;

function formatExactTimestamp(
  iso: string | null | undefined,
  locale: SupportedLocale,
): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toLocaleString(locale);
}

function formatSessionIdleText(
  s: T3ClientSession,
  locale: SupportedLocale,
  t: TranslationDict,
  nowMs: number,
): {
  readonly label: string;
  readonly tone: "online" | "normal" | "stale" | "muted";
  readonly tooltip: string;
} {
  const tooltipParts: string[] = [];
  const lastActiveFmt = formatExactTimestamp(s.lastConnectedAt, locale);
  const createdFmt = formatExactTimestamp(s.createdAt, locale);
  const expiresFmt = formatExactTimestamp(s.expiresAt, locale);
  if (lastActiveFmt) tooltipParts.push(`${t.connect.sessionTooltipLastActive}: ${lastActiveFmt}`);
  if (createdFmt) tooltipParts.push(`${t.connect.sessionTooltipCreated}: ${createdFmt}`);
  if (expiresFmt) tooltipParts.push(`${t.connect.sessionTooltipExpires}: ${expiresFmt}`);
  const tooltip = tooltipParts.join("\n");

  if (s.connected === true) {
    return { label: t.connect.sessionOnlineNow, tone: "online", tooltip };
  }

  // Older T3 runtimes omit `lastConnectedAt` (`undefined`) instead of sending explicit `null`.
  // Never falsely display "Never connected" when activity telemetry is absent.
  if (s.lastConnectedAt === undefined) {
    return { label: t.connect.sessionIdleUnknown, tone: "muted", tooltip };
  }

  const isNeverConnected = s.lastConnectedAt === null;
  if (
    s.lastConnectedAt !== null &&
    (s.lastConnectedAt.trim().length === 0 || !Number.isFinite(Date.parse(s.lastConnectedAt)))
  ) {
    return { label: t.connect.sessionIdleUnknown, tone: "muted", tooltip };
  }

  const lastMs = getSessionLastActivityMs(s);
  if (lastMs === null) {
    return { label: t.connect.sessionIdleUnknown, tone: "muted", tooltip };
  }

  const diffMs = Math.max(0, nowMs - lastMs);
  const tone: "normal" | "stale" = diffMs >= STALE_SESSION_MS ? "stale" : "normal";

  if (diffMs < 60_000) {
    return {
      label: isNeverConnected
        ? t.connect.sessionNeverConnectedJustNow
        : t.connect.sessionIdleJustNow,
      tone,
      tooltip,
    };
  }
  if (diffMs < 3_600_000) {
    const mins = Math.max(1, Math.floor(diffMs / 60_000));
    return {
      label: (isNeverConnected
        ? t.connect.sessionNeverConnectedMinutes
        : t.connect.sessionIdleMinutes
      ).replace("{n}", String(mins)),
      tone,
      tooltip,
    };
  }
  if (diffMs < 86_400_000) {
    const hours = Math.max(1, Math.floor(diffMs / 3_600_000));
    return {
      label: (isNeverConnected
        ? t.connect.sessionNeverConnectedHours
        : t.connect.sessionIdleHours
      ).replace("{n}", String(hours)),
      tone,
      tooltip,
    };
  }
  const days = Math.max(1, Math.floor(diffMs / 86_400_000));
  return {
    label: (isNeverConnected
      ? t.connect.sessionNeverConnectedDays
      : t.connect.sessionIdleDays
    ).replace("{n}", String(days)),
    tone,
    tooltip,
  };
}

const DEFAULT_IP_ACCESS_CONTROL: IpAccessControlConfig = {
  enabled: false,
  whitelistScope: "all",
  alwaysAllowLoopback: true,
  allowlist: [],
  denylist: [],
};

interface SyncFeedbackBanner {
  readonly direction: "pull" | "push";
  readonly tone: "success" | "warning" | "error";
  readonly title: string;
  readonly detail?: string;
}

function formatSyncCounts(
  template: string,
  counts: { settings: number; extras: number; envs: number },
): string {
  return template
    .replace("{settings}", String(counts.settings))
    .replace("{extras}", String(counts.extras))
    .replace("{envs}", String(counts.envs));
}

export function ConnectAccessTab(props: {
  readonly onRoutesChanged: (adminPath: string, vncPath: string) => void;
}) {
  const { t, locale, setLocale } = useUiPreferences();
  const { showToast, confirm } = useGlobalTasks();
  const [connect, setConnect] = useState<ConnectStatus | null>(null);
  const [togglingConnect, setTogglingConnect] = useState(false);
  const [togglingTarget, setTogglingTarget] = useState<boolean | null>(null);
  const [reachability, setReachability] = useState<ConnectReachability | null>(null);
  const [checkingReachability, setCheckingReachability] = useState(false);
  const [connectBusyKey, setConnectBusyKey] = useState<string | null>(null);
  const [hostRequestEmail, setHostRequestEmail] = useState("");
  const reachabilityReqIdRef = useRef(0);
  const connectMutationEpochRef = useRef(0);
  const [syncState, setSyncState] = useState<ClientSyncState | null>(null);
  const [syncBusy, setSyncBusy] = useState<"pull" | "push" | null>(null);
  const [autoSyncBusy, setAutoSyncBusy] = useState(false);
  const [justSynced, setJustSynced] = useState<"pull" | "push" | null>(null);
  const [syncFeedback, setSyncFeedback] = useState<SyncFeedbackBanner | null>(null);
  const syncFeedbackRef = useRef<HTMLDivElement | null>(null);
  const syncNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncBadgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sessions, setSessions] = useState<T3ClientSession[]>([]);
  const sessionsRef = useRef<T3ClientSession[]>(sessions);
  sessionsRef.current = sessions;
  const sessionsEpochRef = useRef(0);
  const [selectedSessionIds, setSelectedSessionIds] = useState<string[]>([]);
  const [idlePruneDays, setIdlePruneDays] = useState<number>(7);
  const [sessionAutoPruneDays, setSessionAutoPruneDays] = useState<number>(0);
  const [sessionActionBusy, setSessionActionBusy] = useState<
    "bulk" | "prune-idle" | "auto-prune" | null
  >(null);
  const [refreshingSessions, setRefreshingSessions] = useState(false);
  const [sessionClockMs, setSessionClockMs] = useState<number>(() => Date.now());
  const [clockOffsetMs, setClockOffsetMs] = useState<number>(0);
  const clockOffsetMsRef = useRef<number>(0);
  const masterSessionCheckboxRef = useRef<HTMLInputElement | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [pairingLink, setPairingLink] = useState<string | null>(null);
  const [pairingBusy, setPairingBusy] = useState<"get" | "regen" | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  const connectBusyKeyRef = useRef<string | null>(connectBusyKey);
  connectBusyKeyRef.current = connectBusyKey;
  const sessionActionBusyRef = useRef<"bulk" | "prune-idle" | "auto-prune" | null>(
    sessionActionBusy,
  );
  sessionActionBusyRef.current = sessionActionBusy;
  const refreshingSessionsRef = useRef<boolean>(refreshingSessions);
  refreshingSessionsRef.current = refreshingSessions;
  const savingSettingsRef = useRef<boolean>(savingSettings);
  savingSettingsRef.current = savingSettings;

  const updateConnectBusyKey = (next: string | null) => {
    connectBusyKeyRef.current = next;
    setConnectBusyKey(next);
  };

  const updateSessionActionBusy = (next: "bulk" | "prune-idle" | "auto-prune" | null) => {
    sessionActionBusyRef.current = next;
    setSessionActionBusy(next);
  };

  const updateRefreshingSessions = (next: boolean) => {
    refreshingSessionsRef.current = next;
    setRefreshingSessions(next);
  };

  const updateSavingSettings = (next: boolean) => {
    savingSettingsRef.current = next;
    setSavingSettings(next);
  };

  const isSessionMutationBlocked = () =>
    connectBusyKeyRef.current !== null ||
    sessionActionBusyRef.current !== null ||
    refreshingSessionsRef.current;

  const syncServerClock = (serverTimeMs?: number) => {
    const localNow = Date.now();
    setSessionClockMs(localNow);
    if (typeof serverTimeMs === "number" && Number.isFinite(serverTimeMs)) {
      const nextOffset = serverTimeMs - localNow;
      clockOffsetMsRef.current = nextOffset;
      setClockOffsetMs(nextOffset);
    }
  };

  const [environmentLabel, setEnvironmentLabel] = useState("");
  const [defaultLocale, setDefaultLocale] = useState<SupportedLocale>(locale);
  const [adminPath, setAdminPath] = useState("/admin");
  const [vncPath, setVncPath] = useState("/vnc");
  const [publicUrl, setPublicUrl] = useState("");
  const [trustProxy, setTrustProxy] = useState(false);
  const [clientIpHeader, setClientIpHeader] = useState<ClientIpHeaderMode>("auto");
  const [trustedProxies, setTrustedProxies] = useState<string[]>([]);
  const [ipAccessControl, setIpAccessControl] = useState<IpAccessControlConfig>(
    DEFAULT_IP_ACCESS_CONTROL,
  );
  const [clientNetwork, setClientNetwork] = useState<ClientNetworkDiagnostics | null>(null);
  const [allowNativeClientPassthrough, setAllowNativeClientPassthrough] = useState(false);
  const [enablingNativePassthrough, setEnablingNativePassthrough] = useState(false);
  const [allowPublicWebhooks, setAllowPublicWebhooks] = useState(false);
  const [allowGuestSharing, setAllowGuestSharing] = useState(false);
  const [allowExternalMcp, setAllowExternalMcp] = useState(false);
  const [enablingMcp, setEnablingMcp] = useState(false);
  const [newPassword, setNewPassword] = useState("");
  const [revokeAll, setRevokeAll] = useState(true);

  const loadAll = async () => {
    const epochAtStart = connectMutationEpochRef.current;
    const sessionsEpochAtStart = sessionsEpochRef.current;
    try {
      const [c, acc, sync] = await Promise.all([
        gatewayApi.getConnectStatus(),
        gatewayApi.getAccessSessions(),
        gatewayApi.getSyncState(),
      ]);
      if (connectMutationEpochRef.current === epochAtStart) {
        setConnect(c);
        setReachability(c.linked ? (c.reachability ?? null) : null);
      }
      const sessionsStale = sessionsEpochRef.current !== sessionsEpochAtStart;
      if (!sessionsStale) {
        sessionsRef.current = acc.sessions;
        setSessions(acc.sessions);
      }
      syncServerClock(acc.serverTimeMs);
      setClientNetwork(acc.clientNetwork ?? null);
      setSyncState(sync);
      applySettingsForm(acc.settings, { skipSessionAutoPrune: sessionsStale });
      setSettingsLoaded(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    }
  };

  const refreshSessionsOnly = async (): Promise<void> => {
    const epochAtStart = sessionsEpochRef.current;
    const acc = await gatewayApi.getAccessSessions();
    syncServerClock(acc.serverTimeMs);
    if (acc.clientNetwork) {
      setClientNetwork(acc.clientNetwork);
    }
    if (sessionsEpochRef.current !== epochAtStart) {
      return;
    }
    sessionsRef.current = acc.sessions;
    setSessions(acc.sessions);
    setSessionAutoPruneDays(acc.settings.sessionAutoPruneDays ?? 0);
  };

  const applySettingsForm = (
    cfg: GatewayPersistedConfig,
    opts?: { readonly skipSessionAutoPrune?: boolean },
  ) => {
    setEnvironmentLabel(cfg.workerEnv.environmentLabel ?? "");
    setDefaultLocale(cfg.locale);
    setAdminPath(cfg.adminPath);
    setVncPath(cfg.vncPath);
    setPublicUrl(cfg.publicUrl);
    setTrustProxy(cfg.trustProxy);
    setClientIpHeader(cfg.clientIpHeader);
    setTrustedProxies(cfg.trustedProxies);
    setIpAccessControl(cfg.ipAccessControl);
    setAllowNativeClientPassthrough(cfg.allowNativeClientPassthrough);
    setAllowPublicWebhooks(cfg.allowPublicWebhooks);
    setAllowGuestSharing(cfg.allowGuestSharing);
    setAllowExternalMcp(cfg.allowExternalMcp);
    if (!opts?.skipSessionAutoPrune) {
      setSessionAutoPruneDays(cfg.sessionAutoPruneDays ?? 0);
    }
  };

  useEffect(() => {
    const validIds = new Set(sessions.map((s) => s.id));
    setSelectedSessionIds((prev) => {
      const filtered = prev.filter((id) => validIds.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [sessions]);

  useEffect(() => {
    if (sessions.length === 0) return undefined;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      setSessionClockMs(Date.now());
    }, 60_000);
    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && !document.hidden) {
        setSessionClockMs(Date.now());
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [sessions.length]);

  useEffect(() => {
    setDefaultLocale(locale);
  }, [locale]);

  useEffect(() => {
    void loadAll();
    return () => {
      if (syncNoticeTimerRef.current) clearTimeout(syncNoticeTimerRef.current);
      if (syncBadgeTimerRef.current) clearTimeout(syncBadgeTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (savedNoticeTimerRef.current) clearTimeout(savedNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const authorizing = connect?.state === "authorizing";
    const pendingLink = connect?.state === "pending";
    const waitingHostReq =
      !connect?.linked &&
      (connect?.hostRequest?.status === "pending" ||
        connect?.hostRequest?.status === "approved");
    if (!authorizing && !pendingLink && !waitingHostReq) return undefined;

    const intervalMs = authorizing ? 1500 : 2500;
    let cancelled = false;
    let inFlight = false;

    const timer = setInterval(() => {
      if (cancelled || inFlight) return;
      if (typeof document !== "undefined" && document.hidden) return;
      inFlight = true;
      const epochAtStart = connectMutationEpochRef.current;
      void gatewayApi
        .getConnectStatus()
        .then((next) => {
          if (cancelled || connectMutationEpochRef.current !== epochAtStart) return;
          setConnect(next);
          setReachability(next.linked ? (next.reachability ?? null) : null);
          if (next.deviceAuth?.error && next.state !== "authorizing") {
            setError(next.deviceAuth.error);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    }, intervalMs);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [connect?.state, connect?.linked, connect?.hostRequest?.status]);

  const copyText = async (key: string, val: string) => {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(val);
      } else {
        const ta = document.createElement("textarea");
        ta.value = val;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedKey(key);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    }
  };

  const handleToggleConnect = async (enabled: boolean) => {
    setError(null);
    connectMutationEpochRef.current += 1;
    reachabilityReqIdRef.current += 1;
    setReachability(null);
    setTogglingConnect(true);
    setTogglingTarget(enabled);
    try {
      const next = await gatewayApi.toggleConnect(enabled, true);
      connectMutationEpochRef.current += 1;
      setConnect(next);
      setReachability(next.linked ? (next.reachability ?? null) : null);
      if (next.deviceAuth?.error && next.state !== "authorizing") {
        setError(next.deviceAuth.error);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    } finally {
      setTogglingConnect(false);
      setTogglingTarget(null);
    }
  };

  const handleCheckReachability = async () => {
    setError(null);
    const reqId = ++reachabilityReqIdRef.current;
    setCheckingReachability(true);
    try {
      const res = await gatewayApi.checkConnectReachability();
      if (reachabilityReqIdRef.current === reqId) {
        setReachability(res);
      }
    } catch (err) {
      if (reachabilityReqIdRef.current === reqId) {
        setError(err instanceof Error ? err.message : t.common.error);
      }
    } finally {
      if (reachabilityReqIdRef.current === reqId) {
        setCheckingReachability(false);
      }
    }
  };

  const handleUpdateConnectPrefs = async (prefs: {
    publishAgentActivity?: boolean;
    holdWebhooksWhileOffline?: boolean;
  }) => {
    setError(null);
    connectMutationEpochRef.current += 1;
    updateConnectBusyKey("prefs");
    try {
      const next = await gatewayApi.updateConnectPreferences(prefs);
      connectMutationEpochRef.current += 1;
      setConnect(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const handleManageConnectDevice = async (code: string, action: "approve" | "revoke") => {
    if (action === "revoke") {
      const ok = await confirm({
        title: t.connect.confirmRevokeDeviceTitle,
        description: t.connect.confirmRevokeDeviceDesc.replace("{device}", code),
        confirmLabel: t.connect.revokeBtn,
        tone: "danger",
      });
      if (!ok) return;
    }
    setError(null);
    connectMutationEpochRef.current += 1;
    updateConnectBusyKey(`dev:${code}:${action}`);
    try {
      const next = await gatewayApi.manageConnectDevice(code, action);
      connectMutationEpochRef.current += 1;
      setConnect(next);
      showToast({ tone: "success", title: t.common.done });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const handleLogoutConnect = async () => {
    const ok = await confirm({
      title: t.connect.confirmLogoutConnectTitle,
      description: t.connect.confirmLogoutConnectDesc,
      confirmLabel: t.connect.logoutConnectBtn,
      tone: "danger",
    });
    if (!ok) return;

    setError(null);
    connectMutationEpochRef.current += 1;
    reachabilityReqIdRef.current += 1;
    setReachability(null);
    updateConnectBusyKey("logout");
    try {
      const next = await gatewayApi.logoutConnect();
      connectMutationEpochRef.current += 1;
      setConnect(next);
      showToast({ tone: "success", title: t.common.done });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const handleSubmitHostRequest = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = hostRequestEmail.trim();
    if (!trimmed) return;
    setError(null);
    connectMutationEpochRef.current += 1;
    updateConnectBusyKey("host-req-submit");
    try {
      const next = await gatewayApi.requestConnectHostEnrollment(trimmed);
      connectMutationEpochRef.current += 1;
      setConnect(next);
      setReachability(next.linked ? (next.reachability ?? null) : null);
      setHostRequestEmail("");
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const handleCancelHostRequest = async () => {
    setError(null);
    connectMutationEpochRef.current += 1;
    updateConnectBusyKey("host-req-cancel");
    try {
      const next = await gatewayApi.cancelConnectHostEnrollment();
      connectMutationEpochRef.current += 1;
      setConnect(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : t.common.error);
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const effectiveNowMs = sessionClockMs + clockOffsetMs;

  const manualIdlePreview = useMemo(
    () =>
      selectIdleSessionsToPrune({
        sessions,
        idleDays: idlePruneDays,
        nowMs: effectiveNowMs,
        includeCloudConnect: false,
        protectVncDesktop: false,
      }),
    [sessions, idlePruneDays, effectiveNowMs],
  );

  const selectedIdSet = useMemo(() => new Set(selectedSessionIds), [selectedSessionIds]);
  const selectedSessions = useMemo(
    () => sessions.filter((s) => selectedIdSet.has(s.id)),
    [sessions, selectedIdSet],
  );
  const allSessionsSelected =
    sessions.length > 0 && selectedSessions.length === sessions.length;
  const someSessionsSelected =
    selectedSessions.length > 0 && selectedSessions.length < sessions.length;

  useEffect(() => {
    if (masterSessionCheckboxRef.current) {
      masterSessionCheckboxRef.current.indeterminate = someSessionsSelected;
    }
  }, [someSessionsSelected]);

  const autoPruneOptions = useMemo(() => {
    const base: number[] = [...SESSION_AUTO_PRUNE_PRESETS];
    if (!base.includes(sessionAutoPruneDays)) {
      base.push(sessionAutoPruneDays);
      base.sort((a, b) => a - b);
    }
    return base;
  }, [sessionAutoPruneDays]);

  const handleToggleAllSessions = () => {
    if (allSessionsSelected) {
      setSelectedSessionIds([]);
    } else {
      setSelectedSessionIds(sessions.map((s) => s.id));
    }
  };

  const handleToggleSessionSelection = (id: string) => {
    setSelectedSessionIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const handleRefreshSessions = async () => {
    if (isSessionMutationBlocked()) return;
    setAccessError(null);
    updateRefreshingSessions(true);
    try {
      await refreshSessionsOnly();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateRefreshingSessions(false);
    }
  };

  const handleRevokeSession = async (id: string) => {
    if (isSessionMutationBlocked()) return;
    const target = sessionsRef.current.find((s) => s.id === id);
    const warnings: string[] = [];
    if (target?.connected === true) {
      warnings.push(t.connect.confirmRevokeSessionOnlineWarn);
    }
    if (target?.subject === "cloud-connect") {
      warnings.push(t.connect.confirmRevokeSessionCloudConnectWarn);
    }
    if (target?.label === SESSION_VNC_DESKTOP_LABEL) {
      warnings.push(t.connect.confirmRevokeSessionVncWarn);
    }
    const description =
      warnings.length > 0
        ? `${t.connect.confirmRevokeSessionDesc} ${warnings.join(" ")}`
        : t.connect.confirmRevokeSessionDesc;

    const ok = await confirm({
      title: t.connect.confirmRevokeSessionTitle,
      description,
      confirmLabel: t.connect.revokeBtn,
      tone: "danger",
    });
    if (!ok || isSessionMutationBlocked()) return;

    setAccessError(null);
    updateConnectBusyKey(`session:${id}`);
    try {
      const res = await gatewayApi.revokeSession(id);
      if (!res.ok) {
        throw new Error(t.common.error);
      }
      sessionsEpochRef.current += 1;
      const nextSessions = sessionsRef.current.filter((s) => s.id !== id);
      sessionsRef.current = nextSessions;
      setSessions(nextSessions);
      await refreshSessionsOnly().catch(() => undefined);
      showToast({ tone: "success", title: t.common.done });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateConnectBusyKey(null);
    }
  };

  const handleBulkRevokeSessions = async () => {
    if (selectedSessions.length === 0 || isSessionMutationBlocked()) return;
    const targets = selectedSessions;
    const requestedIds = targets.map((s) => s.id);
    const count = targets.length;
    const onlineCount = targets.filter((s) => s.connected === true).length;
    const cloudConnectCount = targets.filter((s) => s.subject === "cloud-connect").length;
    const vncCount = targets.filter((s) => s.label === SESSION_VNC_DESKTOP_LABEL).length;

    const warnings: string[] = [];
    if (onlineCount > 0) {
      warnings.push(
        t.connect.confirmBulkRevokeOnlineWarn.replace("{count}", String(onlineCount)),
      );
    }
    if (cloudConnectCount > 0) {
      warnings.push(
        t.connect.confirmBulkRevokeCloudConnectWarn.replace(
          "{count}",
          String(cloudConnectCount),
        ),
      );
    }
    if (vncCount > 0) {
      warnings.push(t.connect.confirmBulkRevokeVncWarn.replace("{count}", String(vncCount)));
    }

    const baseDesc = t.connect.confirmBulkRevokeDesc.replace("{count}", String(count));
    const description = warnings.length > 0 ? `${baseDesc} ${warnings.join(" ")}` : baseDesc;

    const ok = await confirm({
      title: t.connect.confirmBulkRevokeTitle.replace("{count}", String(count)),
      description,
      confirmLabel: t.connect.sessionBulkRevokeBtn.replace("{count}", String(count)),
      tone: "danger",
    });
    if (!ok || isSessionMutationBlocked()) return;

    const liveIds = new Set(sessionsRef.current.map((s) => s.id));
    const effectiveIds = requestedIds.filter((id) => liveIds.has(id));
    if (effectiveIds.length === 0) {
      setSelectedSessionIds([]);
      return;
    }

    setAccessError(null);
    updateSessionActionBusy("bulk");
    try {
      const aggregatedRevokedIds: string[] = [];
      const aggregatedFailedIds: string[] = [];
      let latestSessions: T3ClientSession[] | null = null;
      let latestServerTimeMs: number | undefined;
      let chunkError: unknown = null;

      for (let offset = 0; offset < effectiveIds.length; offset += BULK_REVOKE_CHUNK_SIZE) {
        const chunk = effectiveIds.slice(offset, offset + BULK_REVOKE_CHUNK_SIZE);
        try {
          const res = await gatewayApi.revokeSessionsBatch(chunk);
          aggregatedRevokedIds.push(...res.revokedIds);
          aggregatedFailedIds.push(...res.failedIds);
          latestSessions = res.sessions;
          if (res.serverTimeMs !== undefined) {
            latestServerTimeMs = res.serverTimeMs;
          }
        } catch (err) {
          chunkError = err;
          break;
        }
      }

      if (latestSessions !== null) {
        sessionsEpochRef.current += 1;
        sessionsRef.current = latestSessions;
        setSessions(latestSessions);
        syncServerClock(latestServerTimeMs);
      }

      if (chunkError !== null) {
        const remainingSet = new Set((latestSessions ?? sessionsRef.current).map((s) => s.id));
        const revokedSet = new Set(aggregatedRevokedIds);
        const stillToRetry = effectiveIds.filter(
          (id) => !revokedSet.has(id) && remainingSet.has(id),
        );
        setSelectedSessionIds(stillToRetry);
        const msg = chunkError instanceof Error ? chunkError.message : t.common.error;
        setAccessError(msg);
        showToast({ tone: "error", title: msg });
        return;
      }

      const remainingSet = new Set((latestSessions ?? []).map((s) => s.id));
      if (aggregatedFailedIds.length > 0) {
        const failedStillPresent = Array.from(
          new Set(aggregatedFailedIds.filter((id) => remainingSet.has(id))),
        );
        setSelectedSessionIds(failedStillPresent);
        const partialMsg = t.connect.sessionBulkRevokePartial
          .replace("{revoked}", String(aggregatedRevokedIds.length))
          .replace("{failed}", String(aggregatedFailedIds.length));
        setAccessError(partialMsg);
        showToast({
          tone: aggregatedRevokedIds.length === 0 ? "error" : "warning",
          title: partialMsg,
        });
      } else {
        setSelectedSessionIds([]);
        showToast({
          tone: "success",
          title: t.connect.sessionBulkRevokeSuccess.replace(
            "{count}",
            String(aggregatedRevokedIds.length),
          ),
        });
      }
    } finally {
      updateSessionActionBusy(null);
    }
  };

  const handlePruneIdleSessions = async () => {
    const candidateCount = manualIdlePreview.candidates.length;
    if (candidateCount === 0 || isSessionMutationBlocked()) return;
    const targetIdleDays = idlePruneDays;
    const includesVnc = manualIdlePreview.candidates.some(
      (s) => s.label === SESSION_VNC_DESKTOP_LABEL,
    );
    const baseDesc = t.connect.confirmPruneIdleDesc
      .replace("{count}", String(candidateCount))
      .replace("{days}", String(targetIdleDays));
    const description = includesVnc
      ? `${baseDesc} ${t.connect.confirmPruneIdleVncNote}`
      : baseDesc;

    const ok = await confirm({
      title: t.connect.confirmPruneIdleTitle.replace("{count}", String(candidateCount)),
      description,
      confirmLabel: t.connect.confirmPruneIdleBtn,
      tone: "danger",
    });
    if (!ok || isSessionMutationBlocked()) return;

    setAccessError(null);
    updateSessionActionBusy("prune-idle");
    try {
      const res = await gatewayApi.pruneIdleSessions(targetIdleDays, false);
      sessionsEpochRef.current += 1;
      sessionsRef.current = res.sessions;
      setSessions(res.sessions);
      syncServerClock(res.serverTimeMs);
      const remainingSet = new Set(res.sessions.map((s) => s.id));
      const remainingCount = res.remainingCount ?? 0;

      if (res.failedIds.length > 0) {
        const failedStillPresent = Array.from(
          new Set(res.failedIds.filter((id) => remainingSet.has(id))),
        );
        setSelectedSessionIds(failedStillPresent);
        const partialMsg = t.connect.sessionPruneIdlePartial
          .replace("{revoked}", String(res.revokedIds.length))
          .replace("{failed}", String(res.failedIds.length));
        const remainingNote =
          remainingCount > 0
            ? t.connect.sessionPruneIdleRemainingNote.replace(
                "{remaining}",
                String(remainingCount),
              )
            : undefined;
        setAccessError(remainingNote ? `${partialMsg} ${remainingNote}` : partialMsg);
        showToast({
          tone: res.revokedIds.length === 0 ? "error" : "warning",
          title: partialMsg,
          ...(remainingNote ? { detail: remainingNote } : {}),
        });
      } else {
        setSelectedSessionIds((prev) => prev.filter((id) => remainingSet.has(id)));
        if (remainingCount > 0) {
          showToast({
            tone: res.revokedIds.length > 0 ? "success" : "info",
            title: t.connect.sessionPruneIdleWithRemaining
              .replace("{count}", String(res.revokedIds.length))
              .replace("{remaining}", String(remainingCount)),
          });
        } else if (res.revokedIds.length === 0) {
          showToast({
            tone: "info",
            title: t.connect.sessionPruneIdleEmpty,
          });
        } else {
          showToast({
            tone: "success",
            title: t.connect.sessionPruneIdleSuccess.replace(
              "{count}",
              String(res.revokedIds.length),
            ),
          });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateSessionActionBusy(null);
    }
  };

  const handleSessionAutoPruneChange = async (nextDays: number) => {
    if (!Number.isInteger(nextDays) || nextDays < 0 || nextDays > 365) return;
    if (!settingsLoaded || isSessionMutationBlocked() || savingSettingsRef.current) return;
    if (nextDays === sessionAutoPruneDays) return;

    const isEnablingOrLowering =
      nextDays > 0 && (sessionAutoPruneDays === 0 || nextDays < sessionAutoPruneDays);

    setAccessError(null);
    updateSessionActionBusy("auto-prune");

    let previewSessions = sessionsRef.current;
    let refreshFailed = false;
    if (isEnablingOrLowering) {
      try {
        const epochAtStart = sessionsEpochRef.current;
        const fresh = await gatewayApi.getAccessSessions();
        syncServerClock(fresh.serverTimeMs);
        if (fresh.clientNetwork) {
          setClientNetwork(fresh.clientNetwork);
        }
        if (sessionsEpochRef.current === epochAtStart) {
          sessionsRef.current = fresh.sessions;
          setSessions(fresh.sessions);
          previewSessions = fresh.sessions;
        } else {
          previewSessions = sessionsRef.current;
        }
      } catch {
        refreshFailed = true;
        previewSessions = sessionsRef.current;
      }
    }

    const autoPreview = isEnablingOrLowering
      ? selectIdleSessionsToPrune({
          sessions: previewSessions,
          idleDays: nextDays,
          nowMs: Date.now() + clockOffsetMsRef.current,
          includeCloudConnect: false,
          protectVncDesktop: true,
        })
      : null;

    const needsConfirm =
      isEnablingOrLowering && ((autoPreview?.candidates.length ?? 0) > 0 || refreshFailed);

    if (needsConfirm) {
      updateSessionActionBusy(null);
      const count = autoPreview?.candidates.length ?? 0;
      const useFallbackCopy = refreshFailed || count === 0;
      const ok = await confirm({
        title: useFallbackCopy
          ? t.connect.confirmAutoPruneFallbackTitle.replace("{days}", String(nextDays))
          : t.connect.confirmAutoPruneTitle.replace("{count}", String(count)),
        description: useFallbackCopy
          ? t.connect.confirmAutoPruneFallbackDesc.replace("{days}", String(nextDays))
          : t.connect.confirmAutoPruneDesc
              .replace("{count}", String(count))
              .replace("{days}", String(nextDays)),
        confirmLabel: t.common.confirm,
        tone: "danger",
      });
      if (!ok || isSessionMutationBlocked() || savingSettingsRef.current) return;
      updateSessionActionBusy("auto-prune");
    }

    try {
      const res = await gatewayApi.updateGatewaySettings({
        sessionAutoPruneDays: nextDays,
        revokeAllSessions: false,
      });
      sessionsEpochRef.current += 1;
      setSessionAutoPruneDays(res.config.sessionAutoPruneDays ?? nextDays);
      syncServerClock(res.serverTimeMs);
      if (res.clientNetwork) {
        setClientNetwork(res.clientNetwork);
      }

      try {
        await refreshSessionsOnly();
      } catch {
        // Settings already saved; keep UI responsive even if follow-up refresh fails
      }

      const prune = res.immediateSessionPrune;
      if (prune && prune.failedCount > 0) {
        const msg = (
          prune.remainingAsync
            ? t.connect.sessionAutoPruneSavedPartialAsync
            : t.connect.sessionAutoPruneSavedPartial
        )
          .replace("{revoked}", String(prune.revokedCount))
          .replace("{failed}", String(prune.failedCount));
        setAccessError(msg);
        showToast({
          tone: prune.revokedCount === 0 ? "error" : "warning",
          title: msg,
        });
      } else if (prune && prune.remainingAsync) {
        showToast({
          tone: "success",
          title:
            prune.revokedCount > 0
              ? t.connect.sessionAutoPruneSavedPrunedAsync.replace(
                  "{count}",
                  String(prune.revokedCount),
                )
              : t.connect.sessionAutoPruneSavedAsyncOnly,
        });
      } else if (prune && prune.revokedCount > 0) {
        showToast({
          tone: "success",
          title: t.connect.sessionAutoPruneSavedAndPruned.replace(
            "{count}",
            String(prune.revokedCount),
          ),
        });
      } else {
        showToast({
          tone: "success",
          title: t.connect.sessionAutoPruneSaved,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateSessionActionBusy(null);
    }
  };

  const handleToggleAutoSync = async (autoSyncOnLogin: boolean) => {
    if (!syncState || autoSyncBusy) return;
    setError(null);
    setAutoSyncBusy(true);
    try {
      const next = await gatewayApi.pushSyncState({ autoSyncOnLogin });
      setSyncState(next);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setAutoSyncBusy(false);
    }
  };

  const showSyncFeedback = (banner: SyncFeedbackBanner, doneDirection?: "pull" | "push") => {
    if (syncNoticeTimerRef.current) {
      clearTimeout(syncNoticeTimerRef.current);
      syncNoticeTimerRef.current = null;
    }
    if (syncBadgeTimerRef.current) {
      clearTimeout(syncBadgeTimerRef.current);
      syncBadgeTimerRef.current = null;
    }

    setSyncFeedback(banner);
    if (doneDirection) {
      setJustSynced(doneDirection);
      syncBadgeTimerRef.current = setTimeout(() => {
        setJustSynced(null);
        syncBadgeTimerRef.current = null;
      }, 3_500);
    } else {
      setJustSynced(null);
    }

    if (banner.tone !== "error") {
      syncNoticeTimerRef.current = setTimeout(() => {
        setSyncFeedback(null);
        syncNoticeTimerRef.current = null;
      }, 10_000);
    }

    requestAnimationFrame(() => {
      syncFeedbackRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  };

  const handlePullFromDesktop = async () => {
    setError(null);
    if (syncNoticeTimerRef.current) {
      clearTimeout(syncNoticeTimerRef.current);
      syncNoticeTimerRef.current = null;
    }
    setSyncFeedback(null);
    setJustSynced(null);
    setSyncBusy("pull");
    const minSpin = new Promise<void>((r) => setTimeout(r, 220));
    try {
      const [latest] = await Promise.all([gatewayApi.getSyncState(), minSpin]);
      setSyncState(latest);
      const applied = await applySyncStateToBrowser(latest);
      const totalApplied =
        applied.settingsCount + applied.webExtrasCount + applied.environmentsCount;

      if (totalApplied === 0 && !applied.idbWarning) {
        showSyncFeedback({
          direction: "pull",
          tone: "warning",
          title: t.connect.syncPulledEmptyNotice,
        });
      } else {
        const detail = formatSyncCounts(t.connect.syncPulledDetail, {
          settings: applied.settingsCount,
          extras: applied.webExtrasCount,
          envs: applied.environmentsCount,
        });
        showSyncFeedback(
          {
            direction: "pull",
            tone: applied.idbWarning ? "warning" : "success",
            title: t.connect.syncPulledNotice,
            detail: applied.idbWarning ? `${detail} (${applied.idbWarning})` : detail,
          },
          "pull",
        );
      }
    } catch (err) {
      showSyncFeedback({
        direction: "pull",
        tone: "error",
        title: err instanceof Error ? err.message : t.common.error,
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handlePushToDesktop = async () => {
    setError(null);
    if (syncNoticeTimerRef.current) {
      clearTimeout(syncNoticeTimerRef.current);
      syncNoticeTimerRef.current = null;
    }
    setSyncFeedback(null);
    setJustSynced(null);
    setSyncBusy("push");
    const minSpin = new Promise<void>((r) => setTimeout(r, 220));
    try {
      const payload = await collectBrowserSyncPayload(syncState?.localEnvironmentId ?? null);
      const [updated] = await Promise.all([gatewayApi.pushSyncState(payload), minSpin]);
      setSyncState(updated);
      showSyncFeedback(
        {
          direction: "push",
          tone: "success",
          title: formatSyncCounts(t.connect.syncPushedNotice, {
            settings: Object.keys(payload.clientSettings ?? {}).length,
            extras: Object.keys(payload.webExtras ?? {}).length,
            envs: (payload.portableEnvironments ?? []).length,
          }),
        },
        "push",
      );
    } catch (err) {
      showSyncFeedback({
        direction: "push",
        tone: "error",
        title: err instanceof Error ? err.message : t.common.error,
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleMintPairing = async (regenerate: boolean) => {
    if (pairingBusy !== null) return;
    if (regenerate) {
      const ok = await confirm({
        title: t.connect.confirmRegeneratePairingTitle,
        description: t.connect.confirmRegeneratePairingDesc,
        confirmLabel: t.connect.regeneratePairingBtn,
        tone: "danger",
      });
      if (!ok) return;
    }

    setAccessError(null);
    setPairingBusy(regenerate ? "regen" : "get");
    try {
      const res = await gatewayApi.createPairingLink(regenerate);
      setPairingLink(res.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setPairingBusy(null);
    }
  };

  const handleQuickEnableNativePassthrough = async () => {
    if (!settingsLoaded || enablingNativePassthrough || savingSettingsRef.current) return;
    setAccessError(null);
    setEnablingNativePassthrough(true);
    try {
      const res = await gatewayApi.updateGatewaySettings({
        allowNativeClientPassthrough: true,
        revokeAllSessions: false,
      });
      setAllowNativeClientPassthrough(res.config.allowNativeClientPassthrough);
      syncServerClock(res.serverTimeMs);
      if (res.clientNetwork) {
        setClientNetwork(res.clientNetwork);
      }
      showToast({ tone: "success", title: t.common.saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setAccessError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setEnablingNativePassthrough(false);
    }
  };

  const handleQuickEnableExternalMcp = async () => {
    if (!settingsLoaded || enablingMcp || savingSettingsRef.current) return;
    setSettingsError(null);
    setEnablingMcp(true);
    try {
      const res = await gatewayApi.updateGatewaySettings({
        allowExternalMcp: true,
        revokeAllSessions: false,
      });
      setAllowExternalMcp(res.config.allowExternalMcp);
      syncServerClock(res.serverTimeMs);
      if (res.clientNetwork) {
        setClientNetwork(res.clientNetwork);
      }
      showToast({ tone: "success", title: t.common.saved });
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setSettingsError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      setEnablingMcp(false);
    }
  };

  const handleSaveGatewaySettings = async (e: FormEvent) => {
    e.preventDefault();
    if (
      !settingsLoaded ||
      savingSettingsRef.current ||
      enablingMcp ||
      enablingNativePassthrough ||
      sessionActionBusyRef.current === "auto-prune"
    ) {
      return;
    }
    setSettingsError(null);
    updateSavingSettings(true);
    try {
      const prevAdmin = window.location.pathname;
      const shouldRevoke = Boolean(newPassword && revokeAll);
      const res = await gatewayApi.updateGatewaySettings({
        environmentLabel,
        locale: defaultLocale,
        adminPath,
        vncPath,
        publicUrl,
        allowNativeClientPassthrough,
        allowPublicWebhooks,
        allowGuestSharing,
        allowExternalMcp,
        ...(newPassword ? { newPassword } : {}),
        revokeAllSessions: shouldRevoke,
      });
      sessionsEpochRef.current += 1;
      setEnvironmentLabel(res.config.workerEnv.environmentLabel ?? "");
      setDefaultLocale(res.config.locale);
      setAdminPath(res.config.adminPath);
      setVncPath(res.config.vncPath);
      setPublicUrl(res.config.publicUrl);
      setAllowNativeClientPassthrough(res.config.allowNativeClientPassthrough);
      setAllowPublicWebhooks(res.config.allowPublicWebhooks);
      setAllowGuestSharing(res.config.allowGuestSharing);
      setAllowExternalMcp(res.config.allowExternalMcp);
      if (sessionActionBusyRef.current === null) {
        setSessionAutoPruneDays(res.config.sessionAutoPruneDays ?? 0);
      }
      syncServerClock(res.serverTimeMs);
      if (res.clientNetwork) {
        setClientNetwork(res.clientNetwork);
      }
      setLocale(res.config.locale);
      setNewPassword("");
      setSavedNotice(true);
      if (savedNoticeTimerRef.current) clearTimeout(savedNoticeTimerRef.current);
      savedNoticeTimerRef.current = setTimeout(() => setSavedNotice(false), 2500);
      showToast({ tone: "success", title: t.common.saved });
      props.onRoutesChanged(res.config.adminPath, res.config.vncPath);
      if (res.config.adminPath !== prevAdmin && prevAdmin.startsWith("/")) {
        window.history.replaceState(null, "", res.config.adminPath);
      }
      if (shouldRevoke) {
        await refreshSessionsOnly().catch(() => undefined);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      setSettingsError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      updateSavingSettings(false);
    }
  };

  const isHostRequestActive =
    !connect?.linked &&
    (connect?.hostRequest?.status === "pending" ||
      connect?.hostRequest?.status === "approved");

  const isConnectSwitchOn =
    connect?.state === "on" ||
    connect?.state === "pending" ||
    connect?.state === "authorizing" ||
    isHostRequestActive;

  const connectBadge =
    connect?.state === "on"
      ? { tone: "success" as const, text: t.connect.stateOn }
      : connect?.state === "authorizing"
        ? { tone: "warning" as const, text: t.connect.stateAuthorizing }
        : isHostRequestActive
          ? {
              tone: "info" as const,
              text: t.connect.hostRequestStatuses[connect!.hostRequest!.status],
            }
          : connect?.state === "pending"
            ? { tone: "info" as const, text: t.connect.statePending }
            : connect?.state === "signin"
              ? { tone: "warning" as const, text: t.connect.stateSignin }
              : { tone: "neutral" as const, text: t.connect.stateOff };

  const SAFE_URL_HOST_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;
  const parseSafeHttpOrigin = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.host &&
        SAFE_URL_HOST_RE.test(parsed.host)
      ) {
        return parsed.origin;
      }
    } catch {
      return null;
    }
    return null;
  };
  const directOrigin =
    parseSafeHttpOrigin(publicUrl) ??
    (typeof window !== "undefined" ? parseSafeHttpOrigin(window.location.origin) : null) ??
    "http://localhost:3080";
  const directMcpUrl = `${directOrigin}/mcp`;
  const tunnelHost =
    connect?.linked && connect.publicHostname && SAFE_URL_HOST_RE.test(connect.publicHostname)
      ? connect.publicHostname
      : null;
  const tunnelMcpUrl = tunnelHost ? `https://${tunnelHost}/mcp` : null;
  const preferredMcpUrl = tunnelMcpUrl ?? directMcpUrl;
  const shellSafeMcpUrl =
    preferredMcpUrl.includes("[") || preferredMcpUrl.includes("]")
      ? `'${preferredMcpUrl}'`
      : preferredMcpUrl;
  const isMcpReachable = Boolean(tunnelMcpUrl) || allowExternalMcp || allowNativeClientPassthrough;
  const claudeMcpCmd = `claude mcp add --transport http t3 ${shellSafeMcpUrl}`;
  const codexMcpCmd = `codex mcp add t3 --url ${shellSafeMcpUrl}`;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-semibold tracking-tight">{t.connect.title}</h2>
        <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.connect.subtitle}</p>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
          {error}
        </div>
      )}

      {/* 1. T3 Connect Control Card */}
      <section className="t3-card p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold">{t.connect.t3ConnectTitle}</h3>
              <Badge tone={connectBadge.tone}>{connectBadge.text}</Badge>
            </div>
            <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">
              {t.connect.t3ConnectDesc}
            </p>
          </div>
          <div className="flex items-center gap-2">
            {(togglingConnect || !connect) && (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--muted-foreground)]" />
            )}
            <Switch
              ariaLabel={t.connect.masterSwitch}
              checked={isConnectSwitchOn}
              disabled={!connect || togglingConnect || connectBusyKey !== null}
              onChange={(next) => void handleToggleConnect(next)}
            />
          </div>
        </div>

        {(connect?.state === "authorizing" ||
          (togglingConnect && togglingTarget === true && !connect?.authenticated)) &&
          !connect?.deviceAuth?.userCode && (
          <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3.5 flex items-center gap-2.5 text-xs text-blue-300">
            <Loader2 className="h-4 w-4 animate-spin shrink-0 text-blue-400" />
            <span>{t.connect.preparingRelayClient}</span>
          </div>
        )}

        {connect?.state === "authorizing" && connect?.deviceAuth?.userCode && (
          <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-4 space-y-3">
            <div className="text-xs font-medium">{t.connect.deviceCodePrompt}</div>
            <div className="flex flex-wrap items-center gap-3">
              <code className="px-3 py-1.5 rounded-md bg-[var(--code-bg)] border border-[var(--border)] font-mono text-sm font-bold tracking-widest">
                {connect.deviceAuth.userCode}
              </code>
              <Button
                size="sm"
                onClick={() => void copyText("code", connect.deviceAuth!.userCode!)}
              >
                {copiedKey === "code" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                {copiedKey === "code" ? t.common.copied : t.common.copy}
              </Button>
              {connect.deviceAuth.verificationUrl && (
                <a
                  href={connect.deviceAuth.verificationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 h-7 px-3 rounded-[var(--control-radius)] bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium"
                >
                  <span>{t.connect.openAuthUrl}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>
        )}

        {connect &&
          !connect.linked &&
          connect.state !== "authorizing" &&
          connect.hostRequestSupported !== false && (
          <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/25 p-3.5 space-y-3">
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <Mail className="h-3.5 w-3.5 text-[var(--primary)]" />
                <span className="text-xs font-semibold">{t.connect.hostRequestTitle}</span>
              </div>
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                {t.connect.hostRequestDesc}
              </p>
            </div>

            {connect.hostRequest &&
            (connect.hostRequest.status === "pending" ||
              connect.hostRequest.status === "approved") ? (
              <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3.5 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      tone={connect.hostRequest.status === "approved" ? "success" : "info"}
                    >
                      {t.connect.hostRequestStatuses[connect.hostRequest.status]}
                    </Badge>
                    <span className="text-[11px] text-[var(--muted-foreground)]">
                      {t.connect.hostRequestForLabel}:{" "}
                      <code className="font-mono text-[var(--foreground)]">
                        {connect.hostRequest.forAddress}
                      </code>
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--muted-foreground)]">
                    {t.connect.hostRequestExpiresLabel}:{" "}
                    {Number.isNaN(Date.parse(connect.hostRequest.expiresAt))
                      ? connect.hostRequest.expiresAt
                      : new Date(connect.hostRequest.expiresAt).toLocaleTimeString()}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-[11px] text-[var(--muted-foreground)]">
                    {t.connect.hostRequestCodeLabel}:
                  </span>
                  <code className="px-3 py-1 rounded-md bg-[var(--code-bg)] border border-[var(--border)] font-mono text-sm font-bold tracking-widest">
                    {connect.hostRequest.code}
                  </code>
                  <Button
                    size="sm"
                    onClick={() =>
                      void copyText("host-req-code", connect.hostRequest!.code)
                    }
                  >
                    {copiedKey === "host-req-code" ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    {copiedKey === "host-req-code" ? t.common.copied : t.common.copy}
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={togglingConnect || connectBusyKey !== null}
                    onClick={() => void handleCancelHostRequest()}
                  >
                    {connectBusyKey === "host-req-cancel" && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    )}
                    <span>
                      {connectBusyKey === "host-req-cancel"
                        ? t.connect.hostRequestCancellingBtn
                        : t.connect.hostRequestCancelBtn}
                    </span>
                  </Button>
                </div>

                <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                  {t.connect.hostRequestWaitingHint}
                </p>

                {connect.hostRequest.lastError && (
                  <div className="text-[11px] text-amber-400 break-words">
                    {connect.hostRequest.lastError}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                {connect.hostRequest &&
                  connect.hostRequest.status !== "cancelled" &&
                  connect.hostRequest.status !== "linked" && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <Badge tone="warning">
                        {t.connect.hostRequestStatuses[connect.hostRequest.status]}
                      </Badge>
                      <span className="font-mono text-[var(--muted-foreground)]">
                        {connect.hostRequest.forAddress}
                      </span>
                      {connect.hostRequest.lastError && (
                        <span className="text-amber-400 break-words">
                          {connect.hostRequest.lastError}
                        </span>
                      )}
                    </div>
                  )}

                <form
                  onSubmit={(e) => void handleSubmitHostRequest(e)}
                  className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
                >
                  <Input
                    type="email"
                    required
                    placeholder={t.connect.hostRequestEmailPlaceholder}
                    value={hostRequestEmail}
                    disabled={togglingConnect || connectBusyKey !== null}
                    onChange={(e) => setHostRequestEmail(e.target.value)}
                    className="flex-1"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    disabled={
                      !hostRequestEmail.trim() || togglingConnect || connectBusyKey !== null
                    }
                  >
                    {connectBusyKey === "host-req-submit" ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Mail className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {connectBusyKey === "host-req-submit"
                        ? t.connect.hostRequestSubmittingBtn
                        : t.connect.hostRequestSubmitBtn}
                    </span>
                  </Button>
                </form>
              </div>
            )}
          </div>
        )}

        <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/40 p-3 space-y-2">
          <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
            {t.connect.webMultiEnvHint}
          </p>
          <div>
            <a
              href="https://app.t3.codes"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--primary)] hover:underline"
            >
              <span>{t.connect.openHostedWebBtn}</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        </div>

        {connect?.linked && (
          <div className="space-y-3 pt-2 border-t border-[var(--border)]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {connect.publicHostname && (
                  <span className="text-[11px] text-[var(--muted-foreground)]">
                    {t.connect.reachabilityHost}:{" "}
                    <code className="font-mono text-[var(--foreground)]">
                      {connect.publicHostname}
                    </code>
                  </span>
                )}
                {reachability && reachability.status === "reachable" && (
                  <Badge tone="success">
                    {t.connect.reachabilityReachable}
                    {reachability.protocol ? ` · ${reachability.protocol.toUpperCase()}` : ""}
                    {reachability.readyConnections !== null
                      ? ` · ${reachability.readyConnections} ${t.connect.reachabilityConns}`
                      : ""}
                  </Badge>
                )}
                {reachability && reachability.status === "unreachable" && (
                  <Badge tone="warning">{t.connect.reachabilityUnreachable}</Badge>
                )}
              </div>
              <Button
                size="sm"
                disabled={checkingReachability || togglingConnect || connectBusyKey !== null}
                onClick={() => void handleCheckReachability()}
              >
                {checkingReachability ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Activity className="h-3.5 w-3.5" />
                )}
                <span>
                  {checkingReachability
                    ? t.connect.checkingReachabilityBtn
                    : t.connect.checkReachabilityBtn}
                </span>
              </Button>
            </div>

            {reachability && reachability.status === "unreachable" && (
              <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-1 text-xs">
                <div className="font-medium text-amber-400">{reachability.reason}</div>
                {reachability.hint && (
                  <div className="text-[11px] text-[var(--muted-foreground)]">
                    {reachability.hint}
                  </div>
                )}
                {reachability.fix && (
                  <div className="text-[11px] text-[var(--foreground)]/80">{reachability.fix}</div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between gap-4">
              <span className="text-xs">{t.connect.publishActivity}</span>
              <Switch
                checked={connect.publishAgentActivity}
                disabled={togglingConnect || connectBusyKey !== null}
                onChange={(val) => void handleUpdateConnectPrefs({ publishAgentActivity: val })}
              />
            </div>
            {connect.holdWebhooksWhileOffline !== null && (
              <div className="flex items-center justify-between gap-4">
                <span className="text-xs">{t.connect.holdWebhooks}</span>
                <Switch
                  checked={Boolean(connect.holdWebhooksWhileOffline)}
                  disabled={togglingConnect || connectBusyKey !== null}
                  onChange={(val) =>
                    void handleUpdateConnectPrefs({ holdWebhooksWhileOffline: val })
                  }
                />
              </div>
            )}
          </div>
        )}

        {connect && connect.devices.length > 0 && (
          <div className="space-y-2 pt-2 border-t border-[var(--border)]">
            <div className="text-xs font-medium">{t.connect.pendingDevicesTitle}</div>
            {connect.devices.map((dev) => (
              <div key={dev.id} className="flex items-center justify-between py-1.5 text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-mono font-medium">{dev.code ?? dev.label}</span>
                  <Badge tone={dev.status === "pending" ? "warning" : "success"}>{dev.status}</Badge>
                </div>
                <div className="flex items-center gap-1.5">
                  {dev.status === "pending" && dev.code && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={togglingConnect || connectBusyKey !== null}
                      onClick={() => void handleManageConnectDevice(dev.code!, "approve")}
                    >
                      {connectBusyKey === `dev:${dev.code}:approve` && (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      )}
                      <span>
                        {connectBusyKey === `dev:${dev.code}:approve`
                          ? t.connect.approvingBtn
                          : t.connect.approveBtn}
                      </span>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={togglingConnect || connectBusyKey !== null}
                    onClick={() => void handleManageConnectDevice(dev.code ?? dev.id, "revoke")}
                  >
                    {connectBusyKey === `dev:${dev.code ?? dev.id}:revoke` && (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    )}
                    <span>
                      {connectBusyKey === `dev:${dev.code ?? dev.id}:revoke`
                        ? t.connect.revokingBtn
                        : t.connect.revokeBtn}
                    </span>
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {connect?.authenticated && (
          <div className="pt-2 border-t border-[var(--border)]">
            <Button
              size="sm"
              variant="danger"
              disabled={togglingConnect || connectBusyKey !== null}
              onClick={() => void handleLogoutConnect()}
            >
              {connectBusyKey === "logout" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <LogOut className="h-3.5 w-3.5" />
              )}
              <span>
                {connectBusyKey === "logout"
                  ? t.connect.loggingOutConnectBtn
                  : t.connect.logoutConnectBtn}
              </span>
            </Button>
          </div>
        )}
      </section>

      {/* 2. Desktop <-> Web Client Config & Direct-Environment Synchronizer */}
      <section className="t3-card p-5 space-y-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Repeat className="h-4 w-4 text-[var(--accent)]" />
            <h3 className="text-sm font-semibold">{t.connect.syncSectionTitle}</h3>
          </div>
          <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">
            {t.connect.syncSectionDesc}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">
              {t.connect.syncStatsSettings}
            </div>
            <div className="text-sm font-mono font-semibold mt-0.5">
              {syncState
                ? Object.keys(syncState.clientSettings).length +
                  Object.keys(syncState.webExtras).length
                : 0}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">
              {t.connect.syncStatsEnvs}
            </div>
            <div className="text-sm font-mono font-semibold mt-0.5">
              {syncState ? syncState.portableEnvironments.length : 0}
            </div>
          </div>
        </div>

        {syncState && syncState.portableEnvironments.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {syncState.portableEnvironments.map((env) => (
              <Badge key={env.connectionId} tone="success">
                {env.label} ({env.httpBaseUrl})
              </Badge>
            ))}
          </div>
        )}

        {syncState && syncState.relayTargets.length > 0 && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 space-y-1.5 text-xs">
            <div className="font-medium text-amber-400">
              {t.connect.syncRelayOnlyTitle}{" "}
              <span className="font-mono">
                {syncState.relayTargets.map((r) => r.label).join(", ")}
              </span>
            </div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {t.connect.syncRelayOnlyHint}
            </p>
          </div>
        )}

        <div className="flex items-center justify-between gap-4 pt-1">
          <span className="text-xs">{t.connect.syncAutoLabel}</span>
          <Switch
            ariaLabel={t.connect.syncAutoLabel}
            checked={syncState?.autoSyncOnLogin ?? true}
            disabled={!syncState || autoSyncBusy}
            onChange={(val) => void handleToggleAutoSync(val)}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <Button
            size="sm"
            variant="primary"
            disabled={syncBusy !== null}
            onClick={() => void handlePullFromDesktop()}
          >
            {syncBusy === "pull" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : justSynced === "pull" ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <ArrowDownToLine className="h-3.5 w-3.5" />
            )}
            <span>
              {justSynced === "pull" ? t.connect.syncPullDoneBtn : t.connect.syncPullBtn}
            </span>
          </Button>
          <Button
            size="sm"
            disabled={syncBusy !== null}
            onClick={() => void handlePushToDesktop()}
          >
            {syncBusy === "push" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : justSynced === "push" ? (
              <Check className="h-3.5 w-3.5" />
            ) : (
              <ArrowUpFromLine className="h-3.5 w-3.5" />
            )}
            <span>
              {justSynced === "push" ? t.connect.syncPushDoneBtn : t.connect.syncPushBtn}
            </span>
          </Button>
        </div>

        {syncFeedback && (
          <div
            ref={syncFeedbackRef}
            role="status"
            className={`rounded-lg border px-3.5 py-2.5 text-xs space-y-1.5 ${
              syncFeedback.tone === "success"
                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-400"
                : syncFeedback.tone === "warning"
                  ? "border-amber-500/35 bg-amber-500/10 text-amber-300"
                  : "border-red-500/35 bg-red-500/10 text-red-400"
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                {syncFeedback.tone === "success" ? (
                  <Check className="h-4 w-4 shrink-0 text-emerald-400" />
                ) : (
                  <AlertCircle className="h-4 w-4 shrink-0" />
                )}
                <span>{syncFeedback.title}</span>
              </div>
              {syncFeedback.direction === "pull" && syncFeedback.tone !== "error" && (
                <a
                  href="/"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-[var(--control-radius)] bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-300 font-medium transition-colors"
                >
                  <span>{t.connect.syncOpenWorkspaceBtn}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
            {syncFeedback.detail && (
              <p className="text-[11px] text-[var(--muted-foreground)] pl-6 leading-relaxed">
                {syncFeedback.detail}
              </p>
            )}
          </div>
        )}
      </section>

      {/* 3. Idempotent Direct Pairing & Sessions */}
      <section className="t3-card p-5 space-y-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold">{t.connect.qrSectionTitle}</h3>
            <Badge tone={allowNativeClientPassthrough ? "success" : "warning"}>
              {allowNativeClientPassthrough
                ? t.connect.nativePassthroughOpenBadge
                : t.connect.nativePassthroughClosedBadge}
            </Badge>
          </div>
          <p className="text-xs text-[var(--muted-foreground)]">{t.connect.qrSectionDesc}</p>
        </div>

        {!allowNativeClientPassthrough && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-start gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500 mt-0.5" />
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                {t.connect.nativePassthroughGateHint}
              </p>
            </div>
            <Button
              size="sm"
              variant="primary"
              className="shrink-0"
              disabled={!settingsLoaded || enablingNativePassthrough || savingSettings}
              onClick={() => void handleQuickEnableNativePassthrough()}
            >
              {enablingNativePassthrough && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>
                {enablingNativePassthrough
                  ? t.common.saving
                  : t.connect.nativePassthroughEnableNowBtn}
              </span>
            </Button>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="primary"
            disabled={pairingBusy !== null}
            onClick={() => void handleMintPairing(false)}
          >
            {pairingBusy === "get" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Link2 className="h-3.5 w-3.5" />
            )}
            <span>
              {pairingBusy === "get" ? t.connect.mintingPairingBtn : t.connect.getPairingBtn}
            </span>
          </Button>
          {pairingLink && (
            <Button
              size="sm"
              disabled={pairingBusy !== null}
              onClick={() => void handleMintPairing(true)}
            >
              {pairingBusy === "regen" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>
                {pairingBusy === "regen"
                  ? t.connect.regeneratingPairingBtn
                  : t.connect.regeneratePairingBtn}
              </span>
            </Button>
          )}
        </div>

        {accessError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
            {accessError}
          </div>
        )}

        {pairingLink && (
          <div className="flex items-center gap-2 rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-2.5">
            <code className="flex-1 text-[11px] font-mono break-all">{pairingLink}</code>
            <Button
              size="sm"
              aria-label={t.common.copy}
              title={t.common.copy}
              onClick={() => void copyText("pair", pairingLink)}
            >
              {copiedKey === "pair" ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </div>
        )}

        <div className="space-y-3 pt-2 border-t border-[var(--border)]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium">{t.connect.activeSessionsTitle}</span>
              {settingsLoaded && <Badge>{sessions.length}</Badge>}
            </div>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t.connect.refreshSessionsAria}
              title={t.connect.refreshSessionsAria}
              disabled={
                !settingsLoaded ||
                refreshingSessions ||
                sessionActionBusy !== null ||
                connectBusyKey !== null
              }
              onClick={() => void handleRefreshSessions()}
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${refreshingSessions ? "animate-spin" : ""}`}
              />
              <span>{t.common.refresh}</span>
            </Button>
          </div>

          {!settingsLoaded ? (
            <div className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              <span>{t.connect.loadingAccessHint}</span>
            </div>
          ) : sessions.length === 0 ? (
            <div className="text-xs text-[var(--muted-foreground)]">{t.connect.noSessions}</div>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 px-2.5 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
                    <input
                      ref={masterSessionCheckboxRef}
                      type="checkbox"
                      className="h-3.5 w-3.5 rounded border border-[var(--border)] accent-[var(--primary)] cursor-pointer"
                      checked={allSessionsSelected}
                      disabled={
                        sessionActionBusy !== null ||
                        refreshingSessions ||
                        connectBusyKey !== null
                      }
                      onChange={handleToggleAllSessions}
                    />
                    <span>{t.connect.sessionSelectAll}</span>
                  </label>
                  {selectedSessions.length > 0 && (
                    <>
                      <span className="text-[11px] text-[var(--muted-foreground)]">
                        {t.connect.sessionSelectedCount.replace(
                          "{count}",
                          String(selectedSessions.length),
                        )}
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={
                          sessionActionBusy !== null ||
                          refreshingSessions ||
                          connectBusyKey !== null
                        }
                        onClick={() => setSelectedSessionIds([])}
                      >
                        {t.connect.sessionClearSelection}
                      </Button>
                    </>
                  )}
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={
                      selectedSessions.length === 0 ||
                      sessionActionBusy !== null ||
                      refreshingSessions ||
                      connectBusyKey !== null
                    }
                    onClick={() => void handleBulkRevokeSessions()}
                  >
                    {sessionActionBusy === "bulk" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    <span>
                      {sessionActionBusy === "bulk"
                        ? t.connect.sessionBulkRevokingBtn
                        : t.connect.sessionBulkRevokeBtn.replace(
                            "{count}",
                            String(selectedSessions.length),
                          )}
                    </span>
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    aria-label={t.connect.sessionIdlePruneDaysAria}
                    className="h-7! text-xs"
                    value={String(idlePruneDays)}
                    disabled={
                      sessionActionBusy !== null ||
                      refreshingSessions ||
                      connectBusyKey !== null
                    }
                    onChange={(e) => setIdlePruneDays(Number(e.target.value))}
                  >
                    {IDLE_PRUNE_PRESETS.map((days) => (
                      <option key={days} value={days}>
                        {t.connect.sessionIdleDaysOption.replace("{days}", String(days))}
                      </option>
                    ))}
                  </Select>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={
                      manualIdlePreview.candidates.length === 0 ||
                      sessionActionBusy !== null ||
                      refreshingSessions ||
                      connectBusyKey !== null
                    }
                    onClick={() => void handlePruneIdleSessions()}
                  >
                    {sessionActionBusy === "prune-idle" ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Trash2 className="h-3 w-3" />
                    )}
                    <span>
                      {sessionActionBusy === "prune-idle"
                        ? t.connect.sessionPruningIdleBtn
                        : t.connect.sessionPruneIdleBtn.replace(
                            "{count}",
                            String(manualIdlePreview.candidates.length),
                          )}
                    </span>
                  </Button>
                </div>
              </div>

              <div className="divide-y divide-[var(--border)]">
                {sessions.map((s) => {
                  const idleInfo = formatSessionIdleText(s, locale, t, effectiveNowMs);
                  const clientMeta = [s.client?.browser, s.client?.os, s.client?.ipAddress]
                    .filter(Boolean)
                    .join(" · ");
                  const isSelected = selectedIdSet.has(s.id);
                  const idleToneCls =
                    idleInfo.tone === "online"
                      ? "text-emerald-500 font-medium"
                      : idleInfo.tone === "stale"
                        ? "text-amber-500 font-medium"
                        : idleInfo.tone === "muted"
                          ? "text-[var(--muted-foreground)]/75"
                          : "text-[var(--muted-foreground)]";

                  return (
                    <div
                      key={s.id}
                      className="py-2.5 flex items-center justify-between gap-2.5 text-xs"
                    >
                      <div className="flex items-start gap-2.5 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded border border-[var(--border)] accent-[var(--primary)] cursor-pointer"
                          aria-label={`${t.connect.sessionSelectRowAria} ${s.label || s.id}`}
                          checked={isSelected}
                          disabled={
                            sessionActionBusy !== null ||
                            refreshingSessions ||
                            connectBusyKey !== null
                          }
                          onChange={() => handleToggleSessionSelection(s.id)}
                        />
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium truncate">
                              {s.label || s.id.slice(0, 12)}
                            </span>
                            <span className="font-mono text-[11px] text-[var(--muted-foreground)]">
                              {s.id.slice(0, 10)}
                            </span>
                            {s.connected === true && (
                              <Badge tone="success">{t.connect.sessionOnlineBadge}</Badge>
                            )}
                            {s.subject === "cloud-connect" && (
                              <Badge tone="info">T3 Connect</Badge>
                            )}
                            {s.label === SESSION_VNC_DESKTOP_LABEL && (
                              <Badge>VNC Desktop</Badge>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                            <span
                              className={idleToneCls}
                              title={idleInfo.tooltip || undefined}
                            >
                              {idleInfo.label}
                            </span>
                            {clientMeta && (
                              <span className="text-[var(--muted-foreground)] truncate">
                                {clientMeta}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <Button
                        size="sm"
                        variant="danger"
                        className="shrink-0"
                        aria-label={`${t.connect.revokeSessionAria} ${s.label || s.id}`}
                        title={t.connect.revokeSessionAria}
                        disabled={
                          connectBusyKey !== null ||
                          sessionActionBusy !== null ||
                          refreshingSessions
                        }
                        onClick={() => void handleRevokeSession(s.id)}
                      >
                        {connectBusyKey === `session:${s.id}` ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Trash2 className="h-3 w-3" />
                        )}
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="pt-3 border-t border-[var(--border)] flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5 min-w-0 flex-1">
              <div className="text-xs font-medium">{t.connect.sessionAutoPruneTitle}</div>
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                {t.connect.sessionAutoPruneDesc}
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {sessionActionBusy === "auto-prune" && (
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--muted-foreground)]" />
              )}
              <Select
                aria-label={t.connect.sessionAutoPruneTitle}
                value={String(sessionAutoPruneDays)}
                disabled={
                  !settingsLoaded ||
                  sessionActionBusy !== null ||
                  refreshingSessions ||
                  connectBusyKey !== null ||
                  savingSettings
                }
                onChange={(e) => void handleSessionAutoPruneChange(Number(e.target.value))}
              >
                {autoPruneOptions.map((days) => (
                  <option key={days} value={days}>
                    {days === 0
                      ? t.connect.sessionAutoPruneOff
                      : t.connect.sessionAutoPruneOptionDays.replace("{days}", String(days))}
                  </option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      </section>

      {/* 4. External Agent Remote MCP (t3 mcp url) */}
      <section className="t3-card p-5 space-y-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Terminal className="h-4 w-4 text-[var(--primary)]" />
            <h3 className="text-sm font-semibold">{t.connect.mcpSectionTitle}</h3>
            <Badge tone={isMcpReachable ? "success" : "warning"}>
              {isMcpReachable ? t.connect.mcpReadyBadge : t.connect.mcpGateClosedBadge}
            </Badge>
            {allowNativeClientPassthrough && !allowExternalMcp && (
              <Badge tone="info">{t.connect.mcpOpenViaNativeBadge}</Badge>
            )}
          </div>
          <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">
            {t.connect.mcpSectionDesc}
          </p>
        </div>

        <div className="space-y-2.5">
          {tunnelMcpUrl && (
            <div className="space-y-1">
              <div className="text-[11px] font-medium text-[var(--muted-foreground)]">
                {t.connect.mcpTunnelUrlLabel}
              </div>
              <div className="flex items-center gap-2 rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-2.5">
                <code className="flex-1 text-[11px] font-mono break-all">{tunnelMcpUrl}</code>
                <Button
                  size="sm"
                  aria-label={t.common.copy}
                  title={t.common.copy}
                  onClick={() => void copyText("mcp-tunnel", tunnelMcpUrl)}
                >
                  {copiedKey === "mcp-tunnel" ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                </Button>
              </div>
            </div>
          )}

          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--muted-foreground)]">
              {t.connect.mcpDirectUrlLabel}
            </div>
            <div className="flex items-center gap-2 rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-2.5">
              <code className="flex-1 text-[11px] font-mono break-all">{directMcpUrl}</code>
              <Button
                size="sm"
                aria-label={t.common.copy}
                title={t.common.copy}
                onClick={() => void copyText("mcp-direct", directMcpUrl)}
              >
                {copiedKey === "mcp-direct" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-2.5 pt-1">
          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--muted-foreground)]">
              {t.connect.mcpClaudeCmdLabel}
            </div>
            <div className="flex items-center gap-2 rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-2.5">
              <code className="flex-1 text-[11px] font-mono break-all">{claudeMcpCmd}</code>
              <Button
                size="sm"
                aria-label={t.common.copy}
                title={t.common.copy}
                onClick={() => void copyText("mcp-claude", claudeMcpCmd)}
              >
                {copiedKey === "mcp-claude" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <div className="text-[11px] font-medium text-[var(--muted-foreground)]">
              {t.connect.mcpCodexCmdLabel}
            </div>
            <div className="flex items-center gap-2 rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-2.5">
              <code className="flex-1 text-[11px] font-mono break-all">{codexMcpCmd}</code>
              <Button
                size="sm"
                aria-label={t.common.copy}
                title={t.common.copy}
                onClick={() => void copyText("mcp-codex", codexMcpCmd)}
              >
                {copiedKey === "mcp-codex" ? (
                  <Check className="h-3.5 w-3.5" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
              </Button>
            </div>
          </div>
        </div>

        {allowNativeClientPassthrough && !allowExternalMcp ? (
          <div className="rounded-lg border border-blue-500/30 bg-blue-500/10 p-3 flex items-start gap-2">
            <Info className="h-3.5 w-3.5 shrink-0 text-blue-500 mt-0.5" />
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {t.connect.mcpOpenViaNativeHint}
            </p>
          </div>
        ) : !allowExternalMcp ? (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-start gap-2">
              <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-500 mt-0.5" />
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                {t.connect.mcpGateHint}
              </p>
            </div>
            <Button
              size="sm"
              variant="primary"
              className="shrink-0"
              disabled={!settingsLoaded || enablingMcp || savingSettings}
              onClick={() => void handleQuickEnableExternalMcp()}
            >
              {enablingMcp && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{enablingMcp ? t.common.saving : t.connect.mcpEnableNowBtn}</span>
            </Button>
          </div>
        ) : null}
      </section>

      {/* 5. Gateway Dynamic Paths & Password */}
      <form onSubmit={handleSaveGatewaySettings} className="t3-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--muted-foreground)]" />
            <h3 className="text-sm font-semibold">{t.connect.gatewaySettingsTitle}</h3>
          </div>
          {!settingsLoaded && (
            <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{t.common.loading}</span>
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <div className="space-y-1.5">
            <label htmlFor="gw-env-label" className="block text-xs font-medium">
              {t.connect.envLabelTitle}
            </label>
            <Input
              id="gw-env-label"
              disabled={!settingsLoaded || savingSettings}
              value={environmentLabel}
              onChange={(e) => setEnvironmentLabel(e.target.value)}
              placeholder={t.connect.envLabelPlaceholder}
              maxLength={80}
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="gw-default-locale" className="block text-xs font-medium">
              {t.connect.defaultLocaleLabel}
            </label>
            <Select
              id="gw-default-locale"
              className="w-full"
              disabled={!settingsLoaded || savingSettings}
              value={defaultLocale}
              onChange={(e) => setDefaultLocale(e.target.value as SupportedLocale)}
            >
              <option value="zh-CN">简体中文 (zh-CN)</option>
              <option value="en-US">English (en-US)</option>
            </Select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="gw-admin-path" className="block text-xs font-medium">
              {t.connect.adminPathLabel}
            </label>
            <Input
              id="gw-admin-path"
              disabled={!settingsLoaded || savingSettings}
              value={adminPath}
              onChange={(e) => setAdminPath(e.target.value)}
              className="font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="gw-vnc-path" className="block text-xs font-medium">
              {t.connect.vncPathLabel}
            </label>
            <Input
              id="gw-vnc-path"
              disabled={!settingsLoaded || savingSettings}
              value={vncPath}
              onChange={(e) => setVncPath(e.target.value)}
              className="font-mono"
            />
          </div>
          <div className="sm:col-span-2 space-y-1.5">
            <label htmlFor="gw-public-url" className="block text-xs font-medium">
              {t.connect.publicUrlLabel}
            </label>
            <Input
              id="gw-public-url"
              disabled={!settingsLoaded || savingSettings}
              value={publicUrl}
              onChange={(e) => setPublicUrl(e.target.value)}
              placeholder="https://t3.example.com"
              className="font-mono"
            />
          </div>
          <div className="sm:col-span-2 space-y-1.5">
            <label htmlFor="gw-new-password" className="block text-xs font-medium">
              {t.connect.newPasswordLabel}
            </label>
            <Input
              id="gw-new-password"
              type="password"
              disabled={!settingsLoaded || savingSettings}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="••••••••"
            />
          </div>
        </div>

        <div className="space-y-3 pt-2 border-t border-[var(--border)]">
          <div className="space-y-0.5">
            <div className="text-xs font-semibold text-[var(--foreground)]">
              {t.connect.passthroughGatesTitle}
            </div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {t.connect.passthroughGatesDesc}
            </p>
          </div>

          <div className="flex items-center justify-between gap-4">
            <span className="text-xs">{t.connect.allowNativeClientPassthroughLabel}</span>
            <Switch
              ariaLabel={t.connect.allowNativeClientPassthroughLabel}
              disabled={!settingsLoaded || savingSettings || enablingNativePassthrough}
              checked={allowNativeClientPassthrough}
              onChange={setAllowNativeClientPassthrough}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <span className="text-xs">{t.connect.allowPublicWebhooksLabel}</span>
            <Switch
              ariaLabel={t.connect.allowPublicWebhooksLabel}
              disabled={!settingsLoaded || savingSettings}
              checked={allowPublicWebhooks}
              onChange={setAllowPublicWebhooks}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <span className="text-xs">{t.connect.allowGuestSharingLabel}</span>
            <Switch
              ariaLabel={t.connect.allowGuestSharingLabel}
              disabled={!settingsLoaded || savingSettings}
              checked={allowGuestSharing}
              onChange={setAllowGuestSharing}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <span className="text-xs">{t.connect.allowExternalMcpLabel}</span>
            <Switch
              ariaLabel={t.connect.allowExternalMcpLabel}
              disabled={!settingsLoaded || savingSettings || enablingMcp}
              checked={allowExternalMcp}
              onChange={setAllowExternalMcp}
            />
          </div>
        </div>

        {newPassword.length > 0 && (
          <div className="flex items-center justify-between gap-4 pt-2 border-t border-[var(--border)]">
            <span className="text-xs">{t.connect.revokeAllOnPwdChange}</span>
            <Switch
              ariaLabel={t.connect.revokeAllOnPwdChange}
              disabled={!settingsLoaded || savingSettings}
              checked={revokeAll}
              onChange={setRevokeAll}
            />
          </div>
        )}

        {settingsError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
            {settingsError}
          </div>
        )}

        <div className="flex items-center gap-3 pt-1">
          <Button
            type="submit"
            variant="primary"
            disabled={
              !settingsLoaded ||
              savingSettings ||
              enablingMcp ||
              enablingNativePassthrough ||
              sessionActionBusy === "auto-prune"
            }
          >
            {savingSettings && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            <span>{savingSettings ? t.common.saving : t.common.save}</span>
          </Button>
          {savedNotice && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
              <Check className="h-3.5 w-3.5" />
              {t.common.saved}
            </span>
          )}
        </div>
      </form>

      {/* 6. Reverse Proxy Real IP Diagnostics & IP Access Control (Allowlist / Denylist) */}
      <GatewayIpAccessCard
        settingsLoaded={settingsLoaded}
        trustProxy={trustProxy}
        clientIpHeader={clientIpHeader}
        trustedProxies={trustedProxies}
        ipAccessControl={ipAccessControl}
        clientNetwork={clientNetwork}
        onRefreshDiagnostics={refreshSessionsOnly}
        onUpdated={(cfg, nextClientNetwork) => {
          setTrustProxy(cfg.trustProxy);
          setClientIpHeader(cfg.clientIpHeader);
          setTrustedProxies(cfg.trustedProxies);
          setIpAccessControl(cfg.ipAccessControl);
          if (nextClientNetwork) {
            setClientNetwork(nextClientNetwork);
          }
        }}
      />
    </div>
  );
}
