import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Info,
  Loader2,
  Network,
  RefreshCw,
  Shield,
  ShieldAlert,
} from "lucide-react";
import {
  LAN_PRESET_CIDRS,
  TAILSCALE_PRESET_CIDRS,
  evaluateIpAccessPreview,
  ipMatchesAnyRule,
  parseIpOrCidrListInput,
  simulateClientIpFromHeaders,
  type ClientIpHeaderMode,
  type ClientIpSource,
  type ClientNetworkDiagnostics,
  type GatewayPersistedConfig,
  type IpAccessControlConfig,
  type IpAccessScope,
  type UpdateGatewaySettingsRequest,
} from "@t3-docker/shared";
import { useUiPreferences } from "../i18n/context";
import { ApiError, gatewayApi } from "../lib/api";
import { useGlobalTasks } from "../lib/global-tasks";
import { Badge, Button, Select, Switch, Textarea } from "./ui";

const MAX_TRUSTED_PROXIES = 64;
const MAX_ACL_RULES = 256;

export interface GatewayIpAccessCardProps {
  readonly settingsLoaded: boolean;
  readonly trustProxy: boolean;
  readonly clientIpHeader: ClientIpHeaderMode;
  readonly trustedProxies: readonly string[];
  readonly ipAccessControl: IpAccessControlConfig;
  readonly clientNetwork: ClientNetworkDiagnostics | null;
  readonly onRefreshDiagnostics?: () => Promise<void>;
  readonly onUpdated: (
    config: GatewayPersistedConfig,
    clientNetwork?: ClientNetworkDiagnostics,
  ) => void;
}

function appendCidrsToTextarea(currentText: string, additions: readonly string[]): string {
  const existingValid = new Set(parseIpOrCidrListInput(currentText).valid);
  const toAppend: string[] = [];

  for (const raw of additions) {
    const parsed = parseIpOrCidrListInput(raw).valid;
    for (const canonical of parsed) {
      if (!existingValid.has(canonical)) {
        existingValid.add(canonical);
        toAppend.push(canonical);
      }
    }
  }

  if (toAppend.length === 0) return currentText;
  const trimmedEnd = currentText.replace(/\s+$/, "");
  return trimmedEnd ? `${trimmedEnd}\n${toAppend.join("\n")}` : toAppend.join("\n");
}

function sourceBadgeTone(source: ClientIpSource): "neutral" | "warning" | "info" {
  if (source === "socket-untrusted-peer") return "warning";
  if (source === "socket") return "neutral";
  return "info";
}

export function GatewayIpAccessCard(props: GatewayIpAccessCardProps) {
  const { t } = useUiPreferences();
  const { showToast } = useGlobalTasks();
  const copy = t.connect.ipAccess;

  const trustedProxiesKey = props.trustedProxies.join("\n");
  const allowlistKey = props.ipAccessControl.allowlist.join("\n");
  const denylistKey = props.ipAccessControl.denylist.join("\n");

  const [trustProxyDraft, setTrustProxyDraft] = useState(props.trustProxy);
  const [clientIpHeaderDraft, setClientIpHeaderDraft] = useState<ClientIpHeaderMode>(
    props.clientIpHeader,
  );
  const [trustedProxiesText, setTrustedProxiesText] = useState(trustedProxiesKey);

  const [aclEnabled, setAclEnabled] = useState(props.ipAccessControl.enabled);
  const [whitelistScope, setWhitelistScope] = useState<IpAccessScope>(
    props.ipAccessControl.whitelistScope,
  );
  const [alwaysAllowLoopback, setAlwaysAllowLoopback] = useState(
    props.ipAccessControl.alwaysAllowLoopback,
  );
  const [allowlistText, setAllowlistText] = useState(allowlistKey);
  const [denylistText, setDenylistText] = useState(denylistKey);

  const [saving, setSaving] = useState(false);
  const [refreshingDiag, setRefreshingDiag] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lockoutErrorMsg, setLockoutErrorMsg] = useState<string | null>(null);
  const savedNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setTrustProxyDraft(props.trustProxy);
    setClientIpHeaderDraft(props.clientIpHeader);
    setTrustedProxiesText(trustedProxiesKey);
    setAclEnabled(props.ipAccessControl.enabled);
    setWhitelistScope(props.ipAccessControl.whitelistScope);
    setAlwaysAllowLoopback(props.ipAccessControl.alwaysAllowLoopback);
    setAllowlistText(allowlistKey);
    setDenylistText(denylistKey);
  }, [
    props.settingsLoaded,
    props.trustProxy,
    props.clientIpHeader,
    trustedProxiesKey,
    props.ipAccessControl.enabled,
    props.ipAccessControl.whitelistScope,
    props.ipAccessControl.alwaysAllowLoopback,
    allowlistKey,
    denylistKey,
  ]);

  useEffect(() => {
    setErrorMsg(null);
    setLockoutErrorMsg(null);
  }, [
    trustProxyDraft,
    clientIpHeaderDraft,
    trustedProxiesText,
    aclEnabled,
    whitelistScope,
    alwaysAllowLoopback,
    allowlistText,
    denylistText,
  ]);

  useEffect(() => {
    return () => {
      if (savedNoticeTimerRef.current) clearTimeout(savedNoticeTimerRef.current);
    };
  }, []);

  const trustedProxiesParsed = useMemo(
    () => parseIpOrCidrListInput(trustedProxiesText),
    [trustedProxiesText],
  );
  const allowlistParsed = useMemo(() => parseIpOrCidrListInput(allowlistText), [allowlistText]);
  const denylistParsed = useMemo(() => parseIpOrCidrListInput(denylistText), [denylistText]);

  const trustedProxiesInvalid = trustProxyDraft && trustedProxiesParsed.invalid.length > 0;
  const trustedProxiesTooMany =
    trustProxyDraft && trustedProxiesParsed.valid.length > MAX_TRUSTED_PROXIES;
  const allowlistInvalid = allowlistParsed.invalid.length > 0;
  const allowlistTooMany = allowlistParsed.valid.length > MAX_ACL_RULES;
  const denylistInvalid = denylistParsed.invalid.length > 0;
  const denylistTooMany = denylistParsed.valid.length > MAX_ACL_RULES;

  const hasValidationError =
    trustedProxiesInvalid ||
    trustedProxiesTooMany ||
    allowlistInvalid ||
    allowlistTooMany ||
    denylistInvalid ||
    denylistTooMany;

  const diag = props.clientNetwork;

  const draftSim = useMemo(() => {
    if (!diag) return null;
    return simulateClientIpFromHeaders({
      peerIp: diag.peerIp,
      trustProxy: trustProxyDraft,
      clientIpHeader: clientIpHeaderDraft,
      trustedProxies: trustedProxiesParsed.valid,
      xForwardedFor: diag.xForwardedFor,
      xRealIp: diag.xRealIp,
      cfConnectingIp: diag.cfConnectingIp,
      trueClientIp: diag.trueClientIp,
      hasOtherProxyHeaders: Boolean(diag.xForwardedProto || diag.xForwardedHost),
    });
  }, [diag, trustProxyDraft, clientIpHeaderDraft, trustedProxiesParsed.valid]);

  const effectiveCurrentIp = draftSim?.ip || diag?.resolvedIp || "";

  const observedHeaders = useMemo(() => {
    if (!diag) return [] as Array<{ readonly name: string; readonly value: string }>;
    const list: Array<{ readonly name: string; readonly value: string }> = [];
    if (diag.xForwardedFor) list.push({ name: "X-Forwarded-For", value: diag.xForwardedFor });
    if (diag.xRealIp) list.push({ name: "X-Real-IP", value: diag.xRealIp });
    if (diag.cfConnectingIp) list.push({ name: "CF-Connecting-IP", value: diag.cfConnectingIp });
    if (diag.trueClientIp) list.push({ name: "True-Client-IP", value: diag.trueClientIp });
    if (diag.xForwardedProto) {
      list.push({ name: "X-Forwarded-Proto", value: diag.xForwardedProto });
    }
    if (diag.xForwardedHost) list.push({ name: "X-Forwarded-Host", value: diag.xForwardedHost });
    return list;
  }, [diag]);

  const hasAnyClientIpHeader = Boolean(
    diag && (diag.xForwardedFor || diag.xRealIp || diag.cfConnectingIp || diag.trueClientIp),
  );

  const showCloudflareTip = Boolean(
    diag?.cfConnectingIp && trustProxyDraft && clientIpHeaderDraft === "auto",
  );
  const showEnableTrustProxyTip = Boolean(!trustProxyDraft && hasAnyClientIpHeader);
  const showUntrustedPeerTip = Boolean(
    diag &&
      trustProxyDraft &&
      draftSim?.source === "socket-untrusted-peer" &&
      !ipMatchesAnyRule(diag.peerIp, trustedProxiesParsed.valid),
  );

  const proxySettingsChanged =
    trustProxyDraft !== props.trustProxy ||
    clientIpHeaderDraft !== props.clientIpHeader ||
    trustedProxiesParsed.valid.join("\n") !== trustedProxiesKey;

  const selfLockoutReason = useMemo<"denylisted" | "not-in-allowlist" | null>(() => {
    if (!aclEnabled || !diag || !draftSim || !effectiveCurrentIp) return null;
    const evaluation = evaluateIpAccessPreview({
      resolvedIp: effectiveCurrentIp,
      peerIp: draftSim.peerIp,
      source: draftSim.source,
      hasProxyHeaders: draftSim.hasProxyHeaders,
      malformedHeader: draftSim.malformedHeader,
      enabled: aclEnabled,
      whitelistScope,
      alwaysAllowLoopback,
      allowlist: allowlistParsed.valid,
      denylist: denylistParsed.valid,
      isAuthenticatedGatewaySession: true,
      isPassthroughRoute: false,
    });
    if (evaluation.allowed) return null;
    return evaluation.reason === "denylist" ? "denylisted" : "not-in-allowlist";
  }, [
    aclEnabled,
    diag,
    draftSim,
    effectiveCurrentIp,
    whitelistScope,
    alwaysAllowLoopback,
    allowlistParsed.valid,
    denylistParsed.valid,
  ]);

  const handleRefreshDiagnostics = async () => {
    if (!props.onRefreshDiagnostics || refreshingDiag) return;
    setErrorMsg(null);
    setLockoutErrorMsg(null);
    setRefreshingDiag(true);
    try {
      await props.onRefreshDiagnostics();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t.common.error;
      showToast({ tone: "error", title: msg });
    } finally {
      setRefreshingDiag(false);
    }
  };

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!props.settingsLoaded || saving || hasValidationError) return;

    setErrorMsg(null);
    setLockoutErrorMsg(null);
    setSaving(true);
    try {
      const includeTrustedProxies =
        trustProxyDraft ||
        (trustedProxiesParsed.invalid.length === 0 &&
          trustedProxiesParsed.valid.length <= MAX_TRUSTED_PROXIES);

      const payload: UpdateGatewaySettingsRequest = {
        trustProxy: trustProxyDraft,
        clientIpHeader: clientIpHeaderDraft,
        ...(includeTrustedProxies ? { trustedProxies: trustedProxiesParsed.valid } : {}),
        ipAccessControl: {
          enabled: aclEnabled,
          whitelistScope,
          alwaysAllowLoopback,
          allowlist: allowlistParsed.valid,
          denylist: denylistParsed.valid,
        },
        revokeAllSessions: false,
      };

      const res = await gatewayApi.updateGatewaySettings(payload);

      setTrustedProxiesText(res.config.trustedProxies.join("\n"));
      setAllowlistText(res.config.ipAccessControl.allowlist.join("\n"));
      setDenylistText(res.config.ipAccessControl.denylist.join("\n"));
      props.onUpdated(res.config, res.clientNetwork);

      setSavedNotice(true);
      if (savedNoticeTimerRef.current) clearTimeout(savedNoticeTimerRef.current);
      savedNoticeTimerRef.current = setTimeout(() => setSavedNotice(false), 2500);
      showToast({ tone: "success", title: t.common.saved });
    } catch (err) {
      if (err instanceof ApiError && err.code === "SELF_LOCKOUT_PREVENTED") {
        setLockoutErrorMsg(err.message);
        showToast({ tone: "error", title: copy.selfLockoutBlockedHeading });
      } else {
        const msg = err instanceof Error ? err.message : t.common.error;
        setErrorMsg(msg);
        showToast({ tone: "error", title: msg });
      }
    } finally {
      setSaving(false);
    }
  };

  const canQuickAddCurrentIp = Boolean(
    effectiveCurrentIp &&
      parseIpOrCidrListInput(effectiveCurrentIp).valid.length > 0 &&
      !ipMatchesAnyRule(effectiveCurrentIp, allowlistParsed.valid),
  );

  return (
    <form onSubmit={(e) => void handleSave(e)} className="t3-card p-5 space-y-5">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--primary)]" />
            <h3 className="text-sm font-semibold">{copy.title}</h3>
            <Badge tone={aclEnabled ? "success" : "neutral"}>
              {aclEnabled ? t.common.enabled : t.common.disabled}
            </Badge>
          </div>
          <p className="text-xs text-[var(--muted-foreground)] leading-relaxed">{copy.subtitle}</p>
        </div>
        {!props.settingsLoaded && (
          <span className="inline-flex items-center gap-1.5 text-[11px] text-[var(--muted-foreground)]">
            <Loader2 className="h-3 w-3 animate-spin" />
            <span>{t.common.loading}</span>
          </span>
        )}
      </div>

      {/* Section A: Live Client IP Diagnostics Strip */}
      <div className="rounded-lg border border-[var(--border)] bg-[var(--muted)]/30 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-semibold">
            <Network className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>{copy.diagnosticsTitle}</span>
          </div>
          {props.onRefreshDiagnostics && (
            <Button
              size="sm"
              variant="ghost"
              disabled={refreshingDiag || saving}
              onClick={() => void handleRefreshDiagnostics()}
            >
              {refreshingDiag ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <RefreshCw className="h-3 w-3" />
              )}
              <span>{copy.refreshDiagnosticsBtn}</span>
            </Button>
          )}
        </div>

        {!diag ? (
          <div className="flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>{copy.diagnosticsUnavailable}</span>
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="rounded-md border border-[var(--border)] bg-[var(--background)]/70 p-2.5 space-y-1">
                <div className="text-[11px] text-[var(--muted-foreground)]">
                  {copy.detectedIpLabel}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-sm font-mono font-bold text-[var(--foreground)] break-all">
                    {diag.resolvedIp}
                  </code>
                  <Badge tone={sourceBadgeTone(diag.source)}>{copy.sources[diag.source]}</Badge>
                  {draftSim && draftSim.ip && draftSim.ip !== diag.resolvedIp && (
                    <Badge tone="info">
                      <span>{copy.draftPreviewBadge.replace("{ip}", draftSim.ip)}</span>
                    </Badge>
                  )}
                </div>
              </div>

              <div className="rounded-md border border-[var(--border)] bg-[var(--background)]/70 p-2.5 space-y-1">
                <div className="text-[11px] text-[var(--muted-foreground)]">{copy.peerIpLabel}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="text-xs font-mono font-medium text-[var(--foreground)] break-all">
                    {diag.peerIp}
                  </code>
                  {diag.trustProxy && (
                    <Badge tone={diag.trustedPeer ? "success" : "warning"}>
                      {diag.trustedPeer ? copy.trustedPeerBadge : copy.untrustedPeerBadge}
                    </Badge>
                  )}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-[var(--muted-foreground)]">
                {copy.observedHeadersLabel}
              </div>
              {observedHeaders.length === 0 ? (
                <div className="text-[11px] text-[var(--muted-foreground)]">
                  {copy.noProxyHeadersHint}
                </div>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {observedHeaders.map((hdr) => (
                    <div
                      key={hdr.name}
                      className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-[var(--border)] bg-[var(--code-bg)] px-2 py-1 text-[11px] font-mono"
                    >
                      <span className="text-[var(--muted-foreground)] shrink-0">{hdr.name}:</span>
                      <span className="text-[var(--foreground)] break-all">{hdr.value}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {showCloudflareTip && (
              <div className="rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 flex items-start gap-2 text-[11px] text-[var(--foreground)]/90 leading-relaxed">
                <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-blue-500" />
                <span>{copy.cloudflareHint}</span>
              </div>
            )}

            {showEnableTrustProxyTip && (
              <div className="rounded-md border border-blue-500/30 bg-blue-500/10 px-3 py-2 flex items-start gap-2 text-[11px] text-[var(--foreground)]/90 leading-relaxed">
                <Info className="h-3.5 w-3.5 shrink-0 mt-0.5 text-blue-500" />
                <span>{copy.enableTrustProxyHint}</span>
              </div>
            )}

            {showUntrustedPeerTip && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] text-[var(--foreground)]/90 leading-relaxed">
                <div className="flex items-start gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5 text-amber-500" />
                  <span>{copy.untrustedPeerHint.replace("{peerIp}", diag.peerIp)}</span>
                </div>
                <Button
                  size="sm"
                  className="shrink-0"
                  disabled={!props.settingsLoaded || saving}
                  onClick={() =>
                    setTrustedProxiesText((prev) => appendCidrsToTextarea(prev, [diag.peerIp]))
                  }
                >
                  <span>{copy.addPeerToTrustedBtn.replace("{peerIp}", diag.peerIp)}</span>
                </Button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Section B: Reverse Proxy Real IP Settings */}
      <div className="space-y-3 pt-1 border-t border-[var(--border)]">
        <div className="text-xs font-semibold text-[var(--foreground)] pt-2">
          {copy.proxySectionTitle}
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-xs font-medium">{t.connect.trustProxyLabel}</div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {copy.trustProxyDesc}
            </p>
          </div>
          <Switch
            ariaLabel={t.connect.trustProxyLabel}
            disabled={!props.settingsLoaded || saving}
            checked={trustProxyDraft}
            onChange={setTrustProxyDraft}
          />
        </div>

        {trustProxyDraft && (
          <div className="space-y-3.5 pl-3 border-l-2 border-[var(--border)]">
            <div className="space-y-1.5">
              <label htmlFor="gw-client-ip-header" className="block text-xs font-medium">
                {copy.clientIpHeaderLabel}
              </label>
              <Select
                id="gw-client-ip-header"
                className="w-full sm:w-80"
                disabled={!props.settingsLoaded || saving}
                value={clientIpHeaderDraft}
                onChange={(e) => setClientIpHeaderDraft(e.target.value as ClientIpHeaderMode)}
              >
                <option value="auto">{copy.headerOptions.auto}</option>
                <option value="x-forwarded-for">{copy.headerOptions["x-forwarded-for"]}</option>
                <option value="x-real-ip">{copy.headerOptions["x-real-ip"]}</option>
                <option value="cf-connecting-ip">{copy.headerOptions["cf-connecting-ip"]}</option>
                <option value="true-client-ip">{copy.headerOptions["true-client-ip"]}</option>
              </Select>
              <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
                {copy.clientIpHeaderHint}
              </p>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="gw-trusted-proxies" className="text-xs font-medium">
                  {copy.trustedProxiesLabel}
                </label>
                {trustedProxiesParsed.valid.length > 0 && (
                  <Badge tone={trustedProxiesTooMany ? "error" : "neutral"}>
                    {copy.ruleCountBadge.replace(
                      "{count}",
                      String(trustedProxiesParsed.valid.length),
                    )}
                  </Badge>
                )}
              </div>
              <Textarea
                id="gw-trusted-proxies"
                rows={3}
                disabled={!props.settingsLoaded || saving}
                value={trustedProxiesText}
                onChange={(e) => setTrustedProxiesText(e.target.value)}
                placeholder={copy.trustedProxiesPlaceholder}
              />
              {trustedProxiesInvalid && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-red-400">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>{copy.invalidTokensLabel}</span>
                  <code className="font-mono break-all">
                    {trustedProxiesParsed.invalid.join(", ")}
                  </code>
                </div>
              )}
              {trustedProxiesTooMany && (
                <div className="flex items-center gap-1.5 text-[11px] text-red-400">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {copy.maxRulesError
                      .replace("{max}", String(MAX_TRUSTED_PROXIES))
                      .replace("{count}", String(trustedProxiesParsed.valid.length))}
                  </span>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Section C: IP Allowlist & Denylist */}
      <div className="space-y-3.5 pt-1 border-t border-[var(--border)]">
        <div className="text-xs font-semibold text-[var(--foreground)] pt-2">
          {copy.aclSectionTitle}
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium">{copy.aclEnabledLabel}</span>
              <Badge tone={aclEnabled ? "success" : "neutral"}>
                {aclEnabled ? t.common.enabled : t.common.disabled}
              </Badge>
            </div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {copy.aclEnabledDesc}
            </p>
          </div>
          <Switch
            ariaLabel={copy.aclEnabledLabel}
            disabled={!props.settingsLoaded || saving}
            checked={aclEnabled}
            onChange={setAclEnabled}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="gw-ip-whitelist-scope" className="block text-xs font-medium">
            {copy.whitelistScopeLabel}
          </label>
          <Select
            id="gw-ip-whitelist-scope"
            className="w-full"
            disabled={!props.settingsLoaded || saving}
            value={whitelistScope}
            onChange={(e) => setWhitelistScope(e.target.value as IpAccessScope)}
          >
            <option value="all">{copy.whitelistScopeAll}</option>
            <option value="passthrough">{copy.whitelistScopePassthrough}</option>
          </Select>
          <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
            {copy.whitelistScopeHint}
          </p>
        </div>

        <div className="flex items-start justify-between gap-4">
          <div className="space-y-0.5">
            <div className="text-xs font-medium">{copy.alwaysAllowLoopbackLabel}</div>
            <p className="text-[11px] text-[var(--muted-foreground)] leading-relaxed">
              {copy.alwaysAllowLoopbackDesc}
            </p>
          </div>
          <Switch
            ariaLabel={copy.alwaysAllowLoopbackLabel}
            disabled={!props.settingsLoaded || saving}
            checked={alwaysAllowLoopback}
            onChange={setAlwaysAllowLoopback}
          />
        </div>

        {/* IP Allowlist */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="gw-ip-allowlist" className="text-xs font-medium">
              {copy.allowlistLabel}
            </label>
            {allowlistParsed.valid.length > 0 && (
              <Badge tone={allowlistTooMany ? "error" : "info"}>
                {copy.ruleCountBadge.replace("{count}", String(allowlistParsed.valid.length))}
              </Badge>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              disabled={!props.settingsLoaded || saving || !effectiveCurrentIp}
              onClick={() => {
                if (effectiveCurrentIp) {
                  setAllowlistText((prev) => appendCidrsToTextarea(prev, [effectiveCurrentIp]));
                }
              }}
            >
              <span>
                {effectiveCurrentIp
                  ? `${copy.quickAddCurrentIp} (${effectiveCurrentIp})`
                  : copy.quickAddCurrentIp}
              </span>
            </Button>
            <Button
              size="sm"
              disabled={!props.settingsLoaded || saving}
              onClick={() =>
                setAllowlistText((prev) => appendCidrsToTextarea(prev, LAN_PRESET_CIDRS))
              }
            >
              <span>{copy.quickAddLan}</span>
            </Button>
            <Button
              size="sm"
              disabled={!props.settingsLoaded || saving}
              onClick={() =>
                setAllowlistText((prev) => appendCidrsToTextarea(prev, TAILSCALE_PRESET_CIDRS))
              }
            >
              <span>{copy.quickAddTailscale}</span>
            </Button>
          </div>

          <Textarea
            id="gw-ip-allowlist"
            rows={4}
            disabled={!props.settingsLoaded || saving}
            value={allowlistText}
            onChange={(e) => setAllowlistText(e.target.value)}
            placeholder={copy.allowlistPlaceholder}
          />

          {allowlistInvalid && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-red-400">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{copy.invalidTokensLabel}</span>
              <code className="font-mono break-all">{allowlistParsed.invalid.join(", ")}</code>
            </div>
          )}
          {allowlistTooMany && (
            <div className="flex items-center gap-1.5 text-[11px] text-red-400">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {copy.maxRulesError
                  .replace("{max}", String(MAX_ACL_RULES))
                  .replace("{count}", String(allowlistParsed.valid.length))}
              </span>
            </div>
          )}
        </div>

        {/* IP Denylist */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="gw-ip-denylist" className="text-xs font-medium">
              {copy.denylistLabel}
            </label>
            {denylistParsed.valid.length > 0 && (
              <Badge tone={denylistTooMany ? "error" : "warning"}>
                {copy.ruleCountBadge.replace("{count}", String(denylistParsed.valid.length))}
              </Badge>
            )}
          </div>

          <Textarea
            id="gw-ip-denylist"
            rows={3}
            disabled={!props.settingsLoaded || saving}
            value={denylistText}
            onChange={(e) => setDenylistText(e.target.value)}
            placeholder={copy.denylistPlaceholder}
          />

          {denylistInvalid && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-red-400">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{copy.invalidTokensLabel}</span>
              <code className="font-mono break-all">{denylistParsed.invalid.join(", ")}</code>
            </div>
          )}
          {denylistTooMany && (
            <div className="flex items-center gap-1.5 text-[11px] text-red-400">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>
                {copy.maxRulesError
                  .replace("{max}", String(MAX_ACL_RULES))
                  .replace("{count}", String(denylistParsed.valid.length))}
              </span>
            </div>
          )}
        </div>

        {/* Live Self-Lockout Preview Warning Banner */}
        {selfLockoutReason && effectiveCurrentIp && (
          <div
            role="alert"
            className="rounded-lg border border-red-500/40 bg-red-500/10 p-3.5 space-y-2 text-xs"
          >
            <div className="flex items-start gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-red-500 mt-0.5" />
              <div className="space-y-1 flex-1">
                <div className="font-semibold text-red-500">
                  {copy.selfLockoutWarningTitle.replace("{ip}", effectiveCurrentIp)}
                </div>
                <p className="text-[11px] text-[var(--foreground)]/90 leading-relaxed">
                  {(selfLockoutReason === "denylisted"
                    ? copy.selfLockoutWarningDenylisted
                    : copy.selfLockoutWarningNotAllowed
                  ).replace("{ip}", effectiveCurrentIp)}
                </p>
                {proxySettingsChanged && (
                  <p className="text-[11px] text-amber-500 leading-relaxed">
                    {copy.selfLockoutProxyChangedNote}
                  </p>
                )}
              </div>
            </div>
            {selfLockoutReason === "not-in-allowlist" && canQuickAddCurrentIp && (
              <div className="pl-6">
                <Button
                  size="sm"
                  disabled={saving}
                  onClick={() =>
                    setAllowlistText((prev) => appendCidrsToTextarea(prev, [effectiveCurrentIp]))
                  }
                >
                  <span>{`${copy.quickAddCurrentIp} (${effectiveCurrentIp})`}</span>
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Server-side SELF_LOCKOUT_PREVENTED error */}
      {lockoutErrorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 space-y-1 text-xs"
        >
          <div className="flex items-center gap-1.5 font-semibold text-red-500">
            <ShieldAlert className="h-4 w-4 shrink-0" />
            <span>{copy.selfLockoutBlockedHeading}</span>
          </div>
          <p className="text-[11px] text-[var(--foreground)]/90 break-words pl-5">
            {lockoutErrorMsg}
          </p>
        </div>
      )}

      {/* Generic Save Error */}
      {errorMsg && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-2.5 text-xs text-red-400 break-words">
          {errorMsg}
        </div>
      )}

      {/* Save Row */}
      <div className="flex items-center gap-3 pt-1">
        <Button
          type="submit"
          variant="primary"
          disabled={!props.settingsLoaded || saving || hasValidationError}
        >
          {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>{saving ? t.common.saving : copy.saveBtn}</span>
        </Button>
        {savedNotice && (
          <span className="inline-flex items-center gap-1 text-xs text-emerald-500">
            <Check className="h-3.5 w-3.5" />
            {t.common.saved}
          </span>
        )}
      </div>
    </form>
  );
}
