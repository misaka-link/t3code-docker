import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MonitorPlay, RefreshCw } from "lucide-react";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { Button } from "../components/ui";

export function VncWakeView(props: {
  readonly vncPath: string;
  readonly adminPath: string;
}) {
  const { t } = useUiPreferences();
  const [error, setError] = useState<string | null>(null);
  const [hibernatedStalled, setHibernatedStalled] = useState(false);
  const [wakingManually, setWakingManually] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hibernatedPollsRef = useRef(0);
  const activeRef = useRef(true);

  const scheduleNext = useCallback((fn: () => void, delayMs: number) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      if (activeRef.current) fn();
    }, delayMs);
  }, []);

  const poll = useCallback(async () => {
    try {
      const status = await gatewayApi.getDesktopStatus();
      if (!activeRef.current) return;
      setError(null);

      if (status.state === "running") {
        const clean = props.vncPath.replace(/^\//, "");
        window.location.replace(
          `${props.vncPath}/vnc.html?autoconnect=true&resize=scale&path=${encodeURIComponent(`${clean}/websockify`)}`,
        );
        return;
      }

      if (status.state === "degraded") {
        setError(status.lastError || t.vncWake.failedDefault);
        return;
      }

      if (status.state === "unsupported") {
        setError(t.desktop.states.unsupported);
        return;
      }

      if (status.state === "hibernated") {
        hibernatedPollsRef.current += 1;
        if (hibernatedPollsRef.current >= 4) {
          setHibernatedStalled(true);
          return;
        }
      } else {
        hibernatedPollsRef.current = 0;
        setHibernatedStalled(false);
      }

      scheduleNext(() => void poll(), 900);
    } catch (err) {
      if (!activeRef.current) return;
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
        setError(err.message);
        return;
      }
      setError(err instanceof Error ? err.message : t.vncWake.failedDefault);
      scheduleNext(() => void poll(), 2500);
    }
  }, [props.vncPath, scheduleNext, t.desktop.states.unsupported, t.vncWake.failedDefault]);

  useEffect(() => {
    activeRef.current = true;
    hibernatedPollsRef.current = 0;
    void poll();
    return () => {
      activeRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [poll]);

  const handleRetryWake = async () => {
    setWakingManually(true);
    setError(null);
    setHibernatedStalled(false);
    hibernatedPollsRef.current = 0;
    try {
      await gatewayApi.desktopAction("start", { async: true });
      void poll();
    } catch (err) {
      setError(err instanceof Error ? err.message : t.vncWake.failedDefault);
    } finally {
      setWakingManually(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-[var(--background)] text-[var(--foreground)]">
      <div className="t3-card max-w-md w-full p-6 text-center space-y-4">
        <div className="mx-auto h-10 w-10 rounded-xl bg-blue-500/15 text-blue-400 flex items-center justify-center">
          <MonitorPlay className="h-5 w-5 animate-pulse" />
        </div>
        <h1 className="text-base font-semibold">{t.vncWake.title}</h1>
        <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">
          {t.vncWake.description}
        </p>
        {hibernatedStalled && !error && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-300 leading-relaxed">
            {t.vncWake.hibernatedHint}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 font-mono break-words">
            {error}
          </div>
        )}
        <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
          {(hibernatedStalled || error) && (
            <Button
              variant="primary"
              disabled={wakingManually}
              onClick={() => void handleRetryWake()}
            >
              {wakingManually ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span>{wakingManually ? t.vncWake.wakingBtn : t.vncWake.retryWakeBtn}</span>
            </Button>
          )}
          <Button onClick={() => window.location.assign(props.adminPath)}>
            {t.vncWake.backAdmin}
          </Button>
        </div>
      </div>
    </div>
  );
}
