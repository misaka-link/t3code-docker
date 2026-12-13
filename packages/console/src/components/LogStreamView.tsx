import { useEffect, useRef, useState } from "react";
import { ArrowDown, Check, Copy, RefreshCw, Trash2 } from "lucide-react";
import { useUiPreferences } from "../i18n/context";
import { Button, StatusDot } from "./ui";

export interface StreamLogLine {
  readonly id: number;
  readonly timestamp: string;
  readonly stream: string;
  readonly line: string;
}

export type StreamConnectionState = "idle" | "connecting" | "live" | "reconnecting" | "closed";

// eslint-disable-next-line no-control-regex
const ANSI_STRIP_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

function cleanDisplayLine(raw: string): string {
  const noAnsi = raw.replace(ANSI_STRIP_RE, "");
  if (!noAnsi.includes("\r")) return noAnsi;
  const parts = noAnsi.split("\r");
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i]!.length > 0) return parts[i]!;
  }
  return "";
}

export function LogStreamView(props: {
  readonly logs: readonly StreamLogLine[];
  readonly emptyText?: string;
  readonly heightClass?: string;
  readonly streamState?: StreamConnectionState;
  readonly onClear?: () => void;
  readonly onReconnect?: () => void;
  readonly showHeaderControls?: boolean;
  readonly headerTitle?: string;
}) {
  const { t } = useUiPreferences();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const prevLenRef = useRef(0);
  const [unseenCount, setUnseenCount] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    const added = props.logs.length - prevLenRef.current;
    prevLenRef.current = props.logs.length;

    if (props.logs.length === 0) {
      stickToBottomRef.current = true;
      setUnseenCount(0);
      return;
    }

    if (stickToBottomRef.current) {
      const el = boxRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      if (unseenCount > 0) setUnseenCount(0);
    } else if (added > 0) {
      setUnseenCount((c) => c + added);
    }
  }, [props.logs, unseenCount]);

  const handleScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 28;
    stickToBottomRef.current = nearBottom;
    if (nearBottom && unseenCount > 0) {
      setUnseenCount(0);
    }
  };

  const jumpToBottom = () => {
    const el = boxRef.current;
    stickToBottomRef.current = true;
    setUnseenCount(0);
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  };

  const handleCopy = async () => {
    const text = props.logs
      .map((item) => `[${item.timestamp.slice(11, 19)}] ${cleanDisplayLine(item.line)}`)
      .join("\n");
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  };

  const statusMeta = (() => {
    switch (props.streamState) {
      case "live":
        return { tone: "green" as const, label: t.tasks.streamLive };
      case "connecting":
        return { tone: "amber" as const, label: t.tasks.streamConnecting };
      case "reconnecting":
        return { tone: "amber" as const, label: t.tasks.streamReconnecting };
      case "closed":
        return { tone: "gray" as const, label: t.tasks.streamClosed };
      default:
        return null;
    }
  })();

  return (
    <div className="space-y-2">
      {(props.showHeaderControls !== false || props.headerTitle) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {props.headerTitle && (
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--muted-foreground)]">
                {props.headerTitle}
              </h3>
            )}
            {statusMeta && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
                <StatusDot tone={statusMeta.tone} />
                <span>{statusMeta.label}</span>
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            {props.onReconnect &&
              (props.streamState === "reconnecting" || props.streamState === "closed") && (
                <Button size="sm" variant="ghost" onClick={props.onReconnect}>
                  <RefreshCw className="h-3 w-3" />
                  <span>{t.tasks.reconnect}</span>
                </Button>
              )}
            {props.logs.length > 0 && (
              <Button size="sm" variant="ghost" onClick={() => void handleCopy()}>
                {copied ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                <span>{copied ? t.common.copied : t.tasks.copyLogs}</span>
              </Button>
            )}
            {props.onClear && (
              <Button size="sm" variant="ghost" onClick={props.onClear}>
                <Trash2 className="h-3 w-3" />
                <span>{t.tasks.clearLogs}</span>
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="relative">
        <div
          ref={boxRef}
          role="log"
          aria-live="off"
          onScroll={handleScroll}
          className={`${props.heightClass ?? "h-72"} overflow-y-auto rounded-lg bg-[var(--code-bg)] border border-[var(--border)] p-3 font-mono text-[11px] leading-relaxed space-y-0.5 select-text`}
        >
          {props.logs.length === 0 ? (
            <div className="text-[var(--muted-foreground)]">
              {props.emptyText ?? t.tasks.waitingOutput}
            </div>
          ) : (
            props.logs.map((item) => (
              <div key={item.id} className="break-all whitespace-pre-wrap">
                <span className="text-[var(--muted-foreground)] mr-2 select-none">
                  {item.timestamp.slice(11, 19)}
                </span>
                <span
                  className={
                    item.stream === "stderr"
                      ? "text-amber-400"
                      : item.stream === "system"
                        ? "text-blue-400"
                        : "text-[var(--foreground)]"
                  }
                >
                  {cleanDisplayLine(item.line)}
                </span>
              </div>
            ))
          )}
        </div>

        {unseenCount > 0 && (
          <button
            type="button"
            onClick={jumpToBottom}
            className="absolute bottom-2.5 right-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--primary)] text-[var(--primary-foreground)] px-2.5 py-1 text-[11px] font-medium shadow-md hover:opacity-90 cursor-pointer"
          >
            <ArrowDown className="h-3 w-3" />
            <span>
              {t.tasks.jumpToBottom} ({unseenCount} {t.tasks.newLinesSuffix})
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
