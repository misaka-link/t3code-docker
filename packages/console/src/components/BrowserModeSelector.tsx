import { Globe, Loader2, Monitor, Terminal } from "lucide-react";
import type { BrowserEngineMode } from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { Badge } from "./ui";

export interface BrowserModeSelectorProps {
  readonly mode: BrowserEngineMode;
  readonly desktopSupported: boolean;
  readonly disabled?: boolean;
  readonly pendingMode?: BrowserEngineMode | null;
  readonly onChange: (next: BrowserEngineMode) => void;
}

export function BrowserModeSelector(props: BrowserModeSelectorProps) {
  const { t } = useUiPreferences();
  const { mode, desktopSupported, disabled = false, pendingMode = null, onChange } = props;

  const options: Array<{
    id: BrowserEngineMode;
    title: string;
    desc: string;
    recommended?: boolean;
    icon: typeof Globe;
  }> = [
    {
      id: "native",
      title: t.providers.browserModeNativeTitle,
      desc: t.providers.browserModeNativeDesc,
      recommended: true,
      icon: Globe,
    },
    ...(desktopSupported
      ? [
          {
            id: "desktop" as const,
            title: t.providers.browserModeDesktopTitle,
            desc: t.providers.browserModeDesktopDesc,
            icon: Monitor,
          },
        ]
      : []),
    {
      id: "headless",
      title: t.providers.browserModeHeadlessTitle,
      desc: t.providers.browserModeHeadlessDesc,
      icon: Terminal,
    },
  ];

  return (
    <section className="t3-card p-5 space-y-3.5">
      <div>
        <div className="flex items-center gap-2">
          <Globe className="h-4 w-4 text-[var(--muted-foreground)]" />
          <h3 className="text-sm font-semibold">{t.providers.browserMcpTitle}</h3>
        </div>
        <p className="text-xs text-[var(--muted-foreground)] mt-1 leading-relaxed">
          {t.providers.browserMcpSubtitle}
        </p>
      </div>

      <div
        role="radiogroup"
        aria-label={t.providers.browserMcpTitle}
        className="grid grid-cols-1 gap-2.5"
      >
        {options.map((opt) => {
          const selected = mode === opt.id;
          const isPending = pendingMode === opt.id;
          const Icon = opt.icon;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled || pendingMode !== null}
              onClick={() => {
                if (!selected) onChange(opt.id);
              }}
              className={`w-full text-left rounded-lg border p-3.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                selected || isPending
                  ? "border-[var(--accent)] bg-[var(--accent)]/8"
                  : "border-[var(--border)] bg-[var(--muted)]/30 hover:bg-[var(--sidebar-row-hover)]"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span
                    className={`inline-flex h-4 w-4 items-center justify-center rounded-full border ${
                      selected || isPending
                        ? "border-[var(--accent)] bg-[var(--accent)]"
                        : "border-[var(--muted-foreground)]/50"
                    }`}
                  >
                    {isPending ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin text-white" />
                    ) : (
                      selected && <span className="h-1.5 w-1.5 rounded-full bg-white" />
                    )}
                  </span>
                  <Icon className="h-3.5 w-3.5 text-[var(--muted-foreground)]" />
                  <span className="text-xs font-semibold text-[var(--foreground)]">
                    {opt.title}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  {opt.recommended && (
                    <Badge tone="info">{t.providers.browserModeRecommendedBadge}</Badge>
                  )}
                  {isPending ? (
                    <Badge tone="info">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t.providers.browserModeSwitchingBadge}
                    </Badge>
                  ) : (
                    selected && (
                      <Badge tone="success">{t.providers.browserModeActiveBadge}</Badge>
                    )
                  )}
                </div>
              </div>
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed mt-1.5 pl-6">
                {opt.desc}
              </p>
            </button>
          );
        })}
      </div>

      {mode !== "native" && (
        <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed pt-1 border-t border-[var(--border)]">
          {t.providers.browserModePromptHint}
        </p>
      )}
    </section>
  );
}
