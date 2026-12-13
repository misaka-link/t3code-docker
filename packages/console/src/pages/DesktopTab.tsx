import { memo, useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  Check,
  Chrome,
  ExternalLink,
  Loader2,
  Monitor,
  Play,
  RotateCw,
  Square,
} from "lucide-react";
import {
  CHROMIUM_SUPPORTED_LOCALES,
  DESKTOP_RESOLUTION_PRESETS,
  type BrowserEngineMode,
  type DesktopConfig,
  type DesktopStatus,
} from "@t3-docker/shared";
import { syncBrowserT3ClientLanguage, useUiPreferences } from "../i18n/context";
import { gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { BrowserModeSelector } from "../components/BrowserModeSelector";
import { Badge, Button, Input, Select, StatusDot } from "../components/ui";

const IDLE_PRESETS = [0, 5, 15, 30, 60] as const;

const LOCALE_DISPLAY_NAMES: Record<string, string> = {
  "zh-CN": "简体中文 (zh-CN)",
  "zh-TW": "繁體中文 (zh-TW)",
  "en-US": "English (en-US)",
  "en-GB": "English (en-GB)",
  ja: "日本語 (ja)",
  ko: "한국어 (ko)",
  es: "Español (es)",
  fr: "Français (fr)",
  de: "Deutsch (de)",
  ru: "Русский (ru)",
  "pt-BR": "Português (pt-BR)",
  pl: "Polski (pl)",
  sv: "Svenska (sv)",
};

function formatSleepCountdown(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

interface DesktopSettingsFormProps {
  readonly loaded: boolean;
  readonly syncedRevision: number;
  readonly initialWidth: number;
  readonly initialHeight: number;
  readonly initialIdleMinutes: number;
  readonly initialLangOverride: string;
  readonly saving: boolean;
  readonly savedNotice: boolean;
  readonly formError: string | null;
  readonly onSave: (patch: Partial<DesktopConfig>) => Promise<void>;
}

/**
 * Memoized form isolated from 5s status polling so open `<select>` dropdowns
 * and half-typed inputs never reset or re-render while background status updates.
 */
const DesktopSettingsForm = memo(function DesktopSettingsForm(props: DesktopSettingsFormProps) {
  const { t, locale } = useUiPreferences();
  const [resolutionKey, setResolutionKey] = useState(
    `${props.initialWidth}x${props.initialHeight}`,
  );
  const [idleInput, setIdleInput] = useState(String(props.initialIdleMinutes));
  const [langOverride, setLangOverride] = useState(props.initialLangOverride);

  useEffect(() => {
    setResolutionKey(`${props.initialWidth}x${props.initialHeight}`);
    setIdleInput(String(props.initialIdleMinutes));
    setLangOverride(props.initialLangOverride);
  }, [
    props.syncedRevision,
    props.initialWidth,
    props.initialHeight,
    props.initialIdleMinutes,
    props.initialLangOverride,
  ]);

  const parsedIdle = Number.parseInt(idleInput.trim(), 10);
  const effectiveIdle = Number.isFinite(parsedIdle)
    ? Math.min(1440, Math.max(0, parsedIdle))
    : props.initialIdleMinutes;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!props.loaded || props.saving) return;
    const [wStr, hStr] = resolutionKey.split("x");
    setIdleInput(String(effectiveIdle));
    void props.onSave({
      width: Number(wStr) || 1920,
      height: Number(hStr) || 1080,
      idleTimeoutMinutes: effectiveIdle,
      languageOverride: langOverride,
    });
  };

  return (
    <form onSubmit={handleSubmit} className="t3-card p-5 space-y-4">
      <h3 className="text-sm font-semibold">{t.desktop.settingsTitle}</h3>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
        <div className="space-y-1.5">
          <label htmlFor="desktop-res" className="block text-xs font-medium">
            {t.desktop.resolutionLabel}
          </label>
          <Select
            id="desktop-res"
            className="w-full"
            disabled={!props.loaded || props.saving}
            value={resolutionKey}
            onChange={(e) => setResolutionKey(e.target.value)}
          >
            {DESKTOP_RESOLUTION_PRESETS.map((p) => (
              <option key={`${p.width}x${p.height}`} value={`${p.width}x${p.height}`}>
                {p.label}
              </option>
            ))}
          </Select>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="desktop-idle" className="block text-xs font-medium">
            {t.desktop.idleTimeoutLabel}
          </label>
          <Input
            id="desktop-idle"
            type="number"
            min={0}
            max={1440}
            inputMode="numeric"
            disabled={!props.loaded || props.saving}
            value={idleInput}
            onChange={(e) => setIdleInput(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            <span className="text-[11px] text-[var(--muted-foreground)] mr-0.5">
              {t.desktop.sleepPresetsLabel}
            </span>
            {IDLE_PRESETS.map((mins) => {
              const active = idleInput.trim() !== "" && effectiveIdle === mins;
              return (
                <button
                  key={mins}
                  type="button"
                  disabled={!props.loaded || props.saving}
                  onClick={() => setIdleInput(String(mins))}
                  className={`px-1.5 py-0.5 rounded text-[11px] border transition-colors cursor-pointer disabled:opacity-45 ${
                    active
                      ? "bg-[var(--primary)] text-[var(--primary-foreground)] border-transparent font-medium"
                      : "bg-[var(--muted)]/60 text-[var(--muted-foreground)] border-[var(--border)] hover:text-[var(--foreground)]"
                  }`}
                >
                  {mins === 0 ? t.desktop.presetNever : `${mins}${t.desktop.presetMinutes}`}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="desktop-lang" className="block text-xs font-medium">
            {t.desktop.langOverrideLabel}
          </label>
          <Select
            id="desktop-lang"
            className="w-full"
            disabled={!props.loaded || props.saving}
            value={langOverride}
            onChange={(e) => setLangOverride(e.target.value)}
          >
            <option value="">
              {t.desktop.followGlobalLocale} ({LOCALE_DISPLAY_NAMES[locale] ?? locale})
            </option>
            {CHROMIUM_SUPPORTED_LOCALES.map((loc) => (
              <option key={loc} value={loc}>
                {LOCALE_DISPLAY_NAMES[loc] ?? loc}
              </option>
            ))}
          </Select>
        </div>
      </div>

      {props.formError && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
          {props.formError}
        </div>
      )}

      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" disabled={!props.loaded || props.saving}>
          {props.saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{props.saving ? t.common.saving : t.common.save}</span>
        </Button>
        {props.savedNotice && (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
            <Check className="h-3.5 w-3.5" />
            {t.common.saved}
          </span>
        )}
      </div>
    </form>
  );
});

export function DesktopTab(props: { readonly vncPath: string }) {
  const { t } = useUiPreferences();
  const { showToast, confirm } = useGlobalTasks();
  const [status, setStatus] = useState<DesktopStatus | null>(null);
  const [formConfig, setFormConfig] = useState<DesktopConfig | null>(null);
  const [syncedRevision, setSyncedRevision] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [pendingBrowserMode, setPendingBrowserMode] = useState<BrowserEngineMode | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const initializedFormRef = useRef(false);
  const pollInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    };
  }, []);

  const fetchStatus = useCallback(
    async (opts?: { readonly skipIfHidden?: boolean }) => {
      if (opts?.skipIfHidden && typeof document !== "undefined" && document.hidden) return;
      if (pollInFlightRef.current) return;
      pollInFlightRef.current = true;
      try {
        const st = await gatewayApi.getDesktopStatus();
        if (!mountedRef.current) return;
        setStatus(st);
        setError(null);
        if (!initializedFormRef.current) {
          initializedFormRef.current = true;
          setFormConfig(st.config);
          setSyncedRevision((r) => r + 1);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : t.common.error);
      } finally {
        pollInFlightRef.current = false;
      }
    },
    [t.common.error],
  );

  useEffect(() => {
    void fetchStatus();
    const timer = setInterval(() => void fetchStatus({ skipIfHidden: true }), 5000);
    return () => clearInterval(timer);
  }, [fetchStatus]);

  const runAction = async (
    action: "start" | "stop" | "restart" | "launch-t3-desktop" | "launch-chromium",
  ) => {
    if (action === "stop" && (status?.activeConnections ?? 0) > 0) {
      const ok = await confirm({
        title: t.desktop.confirmHibernateTitle,
        description: t.desktop.confirmHibernateDesc.replace(
          "{count}",
          String(status?.activeConnections ?? 0),
        ),
        confirmLabel: t.desktop.stopDesktop,
        tone: "danger",
      });
      if (!ok) return;
    }

    setBusy(action);
    setError(null);
    setActionNotice(null);
    try {
      const next = await gatewayApi.desktopAction(action);
      if (!mountedRef.current) return;
      setStatus(next);
      if (action === "launch-t3-desktop") {
        setActionNotice(t.desktop.launchedT3Notice);
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setActionNotice(null), 2800);
      } else if (action === "launch-chromium") {
        setActionNotice(t.desktop.launchedChromeNotice);
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = setTimeout(() => setActionNotice(null), 2800);
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleSaveConfig = useCallback(
    async (patch: Partial<DesktopConfig>) => {
      setBusy("save");
      setFormError(null);
      try {
        const next = await gatewayApi.updateDesktopConfig(patch);
        if (!mountedRef.current) return;
        setStatus(next);
        setFormConfig(next.config);
        setSyncedRevision((r) => r + 1);
        syncBrowserT3ClientLanguage(next.config.languageOverride || next.activeLocale);
        setSavedNotice(true);
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => setSavedNotice(false), 2500);
        showToast({ tone: "success", title: t.common.saved });
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message : t.common.error;
        setFormError(msg);
        showToast({ tone: "error", title: msg });
      } finally {
        if (mountedRef.current) setBusy(null);
      }
    },
    [showToast, t.common.error, t.common.saved],
  );

  const handleBrowserModeChange = async (nextMode: BrowserEngineMode) => {
    setBusy("browser-mode");
    setPendingBrowserMode(nextMode);
    setError(null);
    try {
      await gatewayApi.setBrowserMode(nextMode);
      const fresh = await gatewayApi.getDesktopStatus();
      if (!mountedRef.current) return;
      setStatus(fresh);
      showToast({ tone: "success", title: t.providers.browserModeSwitchedNotice });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : t.common.error;
      setError(msg);
      showToast({ tone: "error", title: msg });
    } finally {
      if (mountedRef.current) {
        setBusy(null);
        setPendingBrowserMode(null);
      }
    }
  };

  const isTransitioning =
    !status || status.state === "waking" || status.state === "stopping";

  const dotTone =
    status?.state === "running"
      ? "green"
      : status?.state === "waking" || status?.state === "stopping"
        ? "amber"
        : status?.state === "degraded"
          ? "red"
          : "gray";

  const sleepDisplay = (() => {
    if (!status || status.state !== "running") return "—";
    if (status.config.idleTimeoutMinutes <= 0) return t.desktop.stayAwake;
    if (status.activeConnections > 0) return t.desktop.inUseCountdown;
    if (status.autoSleepRemainingSeconds != null) {
      return formatSleepCountdown(status.autoSleepRemainingSeconds);
    }
    return "—";
  })();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{t.desktop.title}</h2>
          <p className="text-xs text-[var(--muted-foreground)] mt-0.5">{t.desktop.subtitle}</p>
        </div>

        <a
          href={props.vncPath}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-[var(--control-radius)] bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium"
        >
          <span>{t.brand.openVnc}</span>
          <ExternalLink className="h-3.5 w-3.5" />
        </a>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
          {error}
        </div>
      )}

      <section className="t3-card p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <StatusDot tone={dotTone} />
            <span className="text-sm font-medium">{t.desktop.statusCard}</span>
            {status ? (
              <Badge
                tone={
                  status.state === "running"
                    ? "success"
                    : status.state === "degraded"
                      ? "error"
                      : status.state === "waking" || status.state === "stopping"
                        ? "warning"
                        : "neutral"
                }
              >
                {t.desktop.states[status.state]}
              </Badge>
            ) : (
              <Badge tone="neutral">{t.common.loading}</Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null || isTransitioning || status?.state === "running"}
              onClick={() => void runAction("start")}
            >
              {busy === "start" || status?.state === "waking" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              <span>
                {busy === "start" || status?.state === "waking"
                  ? t.desktop.startingDesktop
                  : t.desktop.startDesktop}
              </span>
            </Button>
            <Button
              size="sm"
              disabled={busy !== null || isTransitioning || status?.state !== "running"}
              onClick={() => void runAction("restart")}
            >
              {busy === "restart" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RotateCw className="h-3.5 w-3.5" />
              )}
              <span>
                {busy === "restart" ? t.desktop.restartingDesktop : t.desktop.restartDesktop}
              </span>
            </Button>
            <Button
              size="sm"
              disabled={busy !== null || isTransitioning || status?.state === "hibernated"}
              onClick={() => void runAction("stop")}
            >
              {busy === "stop" || status?.state === "stopping" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Square className="h-3.5 w-3.5" />
              )}
              <span>
                {busy === "stop" || status?.state === "stopping"
                  ? t.desktop.stoppingDesktop
                  : t.desktop.stopDesktop}
              </span>
            </Button>
          </div>
        </div>

        {status?.lastError && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400 break-words">
            <span className="font-semibold mr-1">{t.desktop.lastErrorLabel}</span>
            <span className="font-mono">{status.lastError}</span>
          </div>
        )}

        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.desktop.activeConns}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {status?.activeConnections ?? 0}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.desktop.autoSleepIn}</div>
            <div className="text-xs font-mono font-semibold mt-1">{sleepDisplay}</div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.desktop.t3AppCard}</div>
            <div className="text-xs font-medium mt-1">
              {status?.t3DesktopRunning ? t.desktop.states.running : t.common.disabled}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.desktop.chromiumCard}</div>
            <div className="text-xs font-medium mt-1">
              {status?.chromiumRunning ? t.desktop.states.running : t.common.disabled}
            </div>
          </div>
          <div className="col-span-2 md:col-span-1 rounded-lg bg-[var(--muted)]/50 border border-[var(--border)] p-3">
            <div className="text-[11px] text-[var(--muted-foreground)]">{t.desktop.localeCard}</div>
            <div className="text-xs font-mono font-semibold mt-1">
              {status?.activeLocale ?? "—"}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-[var(--border)]">
          <Button
            size="sm"
            disabled={busy !== null || isTransitioning}
            onClick={() => void runAction("launch-t3-desktop")}
          >
            {busy === "launch-t3-desktop" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Monitor className="h-3.5 w-3.5" />
            )}
            <span>
              {busy === "launch-t3-desktop" ? t.desktop.launchingT3App : t.desktop.launchT3App}
            </span>
          </Button>
          <Button
            size="sm"
            disabled={busy !== null || isTransitioning}
            onClick={() => void runAction("launch-chromium")}
          >
            {busy === "launch-chromium" ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Chrome className="h-3.5 w-3.5" />
            )}
            <span>
              {busy === "launch-chromium" ? t.desktop.launchingChrome : t.desktop.launchChrome}
            </span>
          </Button>
          {actionNotice && (
            <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
              <Check className="h-3.5 w-3.5" />
              {actionNotice}
            </span>
          )}
        </div>
        <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
          {t.desktop.shortcutHint}
        </p>
      </section>

      <BrowserModeSelector
        mode={(status?.config.browserMode ?? "native") as BrowserEngineMode}
        desktopSupported={status?.supported ?? true}
        disabled={!status || busy !== null}
        pendingMode={pendingBrowserMode}
        onChange={(nextMode) => void handleBrowserModeChange(nextMode)}
      />

      <DesktopSettingsForm
        loaded={formConfig !== null}
        syncedRevision={syncedRevision}
        initialWidth={formConfig?.width ?? 1920}
        initialHeight={formConfig?.height ?? 1080}
        initialIdleMinutes={formConfig?.idleTimeoutMinutes ?? 30}
        initialLangOverride={formConfig?.languageOverride ?? ""}
        saving={busy === "save"}
        savedNotice={savedNotice}
        formError={formError}
        onSave={handleSaveConfig}
      />
    </div>
  );
}
