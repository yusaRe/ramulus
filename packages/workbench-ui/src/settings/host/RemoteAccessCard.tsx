// Visual Remote Access configuration, Web/H5 Step-Up Admin Unlock,
// and One-Click Web/LAN QR Pairing Card.
import type {
  BrowserSessionSummary,
  PairCode,
  RemoteAccessConfigUpdate,
  RemoteAccessStatus,
  StepUpPendingChallenge,
  StepUpStartResult,
  StepUpStatus,
} from "@ramulus/core";
import { formatCountdown as formatLocalizedCountdown, type Locale } from "@ramulus/i18n/runtime";
import { type FormEvent, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { formatRelayRuntimeError, formatUserError } from "../../errors.ts";
import { useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { QrCode } from "../../ui/QrCode.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import { broadcastStepUpStatus } from "../agents/use-step-up.ts";
import { CommandLine, Row, SetSection } from "../controls.tsx";
import { openCreateDeviceInviteDialog } from "./HostConnections.tsx";
import {
  buildRelayRoutesJson,
  generateRelayTokenPair,
  peekRemoteAccessStatus,
  primeRemoteAccessStatus,
  REMOTE_ACCESS_RESOURCE_KEY,
  REMOTE_ACCESS_RESOURCE_TAGS,
  REMOTE_ACCESS_STALE_MS,
  useLocalHostLive,
} from "./remote-access-resource.ts";

function formatCountdown(msRemaining: number, locale: Locale): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000));
  if (totalSec >= 3600) return formatLocalizedCountdown(msRemaining, locale);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

type CandidateOriginKind = "tailscale" | "lan" | "local" | "custom";

interface CandidateOrigin {
  url: string;
  kind: CandidateOriginKind;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "::1" || lower === "[::1]" || lower.startsWith("127.");
}

function isVirtualProxyHost(hostname: string): boolean {
  return (
    hostname.startsWith("198.18.") ||
    hostname.startsWith("198.19.") ||
    hostname.startsWith("169.254.") ||
    hostname.startsWith("0.")
  );
}

function classifyOrigin(url: string, status: RemoteAccessStatus | null): CandidateOriginKind {
  const cleanTs = status?.config.tailscaleOrigin?.trim().replace(/\/+$/, "");
  const cleanLan = status?.config.lanOrigin?.trim().replace(/\/+$/, "");
  if (cleanTs && url === cleanTs) return "tailscale";
  if (cleanLan && url === cleanLan) return "lan";
  try {
    const { hostname } = new URL(url);
    if (isLoopbackHost(hostname)) return "local";
    if (hostname.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(hostname)) {
      return "tailscale";
    }
    if (
      hostname.startsWith("192.168.") ||
      hostname.startsWith("10.") ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname) ||
      hostname.endsWith(".local")
    ) {
      return "lan";
    }
  } catch {
    // Fall through to custom
  }
  return "custom";
}

function collectCandidateOrigins(status: RemoteAccessStatus | null, baseUrl: string): CandidateOrigin[] {
  const seen = new Set<string>();
  const reachable: CandidateOrigin[] = [];
  const localFallbacks: CandidateOrigin[] = [];
  const push = (url: string | null | undefined) => {
    const clean = url?.trim().replace(/\/+$/, "");
    if (!clean || !/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    let hostname = "";
    try {
      hostname = new URL(clean).hostname;
    } catch {
      return;
    }
    if (isVirtualProxyHost(hostname)) return;
    seen.add(clean);
    const kind = classifyOrigin(clean, status);
    if (kind === "local") {
      localFallbacks.push({ url: clean, kind });
    } else {
      reachable.push({ url: clean, kind });
    }
  };
  if (status) {
    push(status.config.tailscaleOrigin);
    push(status.config.lanOrigin);
    for (const u of status.lan.suggestedHttpUrls) push(u);
  }
  push(baseUrl);
  if (
    reachable.length === 0 &&
    typeof window !== "undefined" &&
    typeof window.location?.origin === "string" &&
    /^https?:\/\//i.test(window.location.origin)
  ) {
    push(window.location.origin);
  }
  return reachable.length > 0 ? reachable : localFallbacks;
}

// ── Web/H5 Step-Up Admin Unlock Card ─────────────────────────────────────────

export function StepUpUnlockCard({ onUnlocked, inline = false }: { onUnlocked?: () => void; inline?: boolean }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const codeInputId = useId();
  const client = api.host.client;
  const isWeb = api.platform.kind === "web";

  const [status, setStatus] = useState<StepUpStatus | null>(null);
  const [challenge, setChallenge] = useState<StepUpStartResult | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState<"load" | "start" | "verify" | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadStatus = useCallback(async () => {
    if (!client.getStepUpStatus) return;
    setBusy("load");
    try {
      const next = await client.getStepUpStatus();
      if (mountedRef.current) setStatus(next);
    } catch {
      // Older Hosts without step-up endpoints stay quiet.
    } finally {
      if (mountedRef.current) setBusy((cur) => (cur === "load" ? null : cur));
    }
  }, [client]);

  useEffect(() => {
    if (!isWeb && !client.getStepUpStatus) return;
    if (!isWeb) return;
    void loadStatus();
  }, [client.getStepUpStatus, isWeb, loadStatus]);

  const statusRef = useRef(status);
  statusRef.current = status;
  const statusElevated = status?.elevated ?? false;
  const statusExpiresAt = status?.expiresAt ?? null;

  useEffect(() => {
    if (!statusElevated || !statusExpiresAt) return;
    setNow(Date.now());
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= statusExpiresAt) {
        const latest = statusRef.current;
        if (latest) {
          const next: StepUpStatus = { ...latest, elevated: false, expiresAt: null };
          setStatus(next);
          broadcastStepUpStatus(next);
        }
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [statusElevated, statusExpiresAt]);

  if (!isWeb || !status) return null;
  if (status.loopback && status.elevated && !status.expiresAt) return null;

  const startUnlock = async () => {
    if (!client.startStepUp || busy) return;
    setBusy("start");
    setError("");
    try {
      const started = await client.startStepUp();
      if (!mountedRef.current) return;
      setChallenge(started);
      setCode(started.code ?? "");
      triggerHaptic(api.platform, api.ui, "selection");
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const verifyUnlock = async (event: FormEvent) => {
    event.preventDefault();
    if (!client.verifyStepUp || busy) return;
    const trimmed = code.trim();
    if (trimmed.length < 6) {
      setError(t("stepUp.invalidCode"));
      return;
    }
    setBusy("verify");
    setError("");
    try {
      const next = await client.verifyStepUp({ code: trimmed });
      if (!mountedRef.current) return;
      setStatus(next);
      broadcastStepUpStatus(next);
      setChallenge(null);
      setCode("");
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("stepUp.successToast"), { kind: "ok" });
      onUnlocked?.();
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  if (status.elevated) {
    const remainingMs = status.expiresAt ? Math.max(0, status.expiresAt - now) : 0;
    const unlockedRow = (
      <Row title={t("stepUp.unlockedTitle")} sub={t("stepUp.unlockedSub")}>
        <span className="set-status ok num">
          {status.expiresAt
            ? t("stepUp.unlockedBadge", { time: formatCountdown(remainingMs, locale) })
            : t("host.deviceReady")}
        </span>
      </Row>
    );
    return inline ? unlockedRow : <SetSection title={t("stepUp.unlockedTitle")}>{unlockedRow}</SetSection>;
  }

  const card = (
    <div className="remote-stepup-card">
      <div className="remote-stepup-head">
        <span className="remote-stepup-ic" aria-hidden="true">
          <Icon name="shield" cls="sm" />
        </span>
        <div className="remote-stepup-copy">
          <b>{t("stepUp.title")}</b>
          <p className="set-sub">{t("stepUp.sub")}</p>
        </div>
      </div>

      {!challenge ? (
        <div className="remote-stepup-acts">
          <button
            type="button"
            className="btn sm primary"
            disabled={busy !== null}
            aria-busy={busy === "start" || undefined}
            onClick={() => void startUnlock()}
          >
            {busy === "start" ? <span className="spin" aria-hidden="true" /> : <Icon name="unlock" cls="xs" />}
            <span>{busy === "start" ? t("stepUp.starting") : t("stepUp.unlockBtn")}</span>
          </button>
        </div>
      ) : (
        <form className="remote-stepup-form" onSubmit={(e) => void verifyUnlock(e)}>
          <label htmlFor={codeInputId} className="lbl">
            {t("stepUp.codeLabel")}
          </label>
          <p className="set-sub">
            {challenge.code ? t("stepUp.codeLocalHint", { code: challenge.code }) : t("stepUp.codeCheckHostHint")}
          </p>
          <div className="remote-inline-row">
            <input
              id={codeInputId}
              className="input mono remote-code-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={16}
              placeholder={t("stepUp.codePlaceholder")}
              value={code}
              disabled={busy === "verify"}
              onChange={(e) => {
                setCode(e.currentTarget.value);
                if (error) setError("");
              }}
            />
            <button
              type="submit"
              className="btn sm primary"
              disabled={busy === "verify" || code.trim().length < 6}
              aria-busy={busy === "verify" || undefined}
            >
              {busy === "verify" ? <span className="spin" aria-hidden="true" /> : <Icon name="check" cls="xs" />}
              <span>{busy === "verify" ? t("stepUp.verifying") : t("stepUp.verifyBtn")}</span>
            </button>
            <button
              type="button"
              className="btn sm ghost"
              disabled={busy === "verify"}
              onClick={() => {
                setChallenge(null);
                setCode("");
                setError("");
              }}
            >
              {t("common.cancel")}
            </button>
          </div>
        </form>
      )}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="xs" />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );

  return inline ? card : <SetSection title={t("stepUp.title")}>{card}</SetSection>;
}

// ── Pending Browser Step-Up Codes (Local Desktop Operator Only) ──────────────

export function PendingStepUpCodesCard() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const client = api.host.client;
  const isDesktop = api.platform.kind === "desktop";
  const [items, setItems] = useState<StepUpPendingChallenge[]>([]);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isDesktop || !client.listPendingStepUpChallenges) return;
    let disposed = false;
    const load = async () => {
      try {
        const list = await client.listPendingStepUpChallenges?.();
        if (!disposed && list) setItems(list);
      } catch {
        // Ignore when host is offline or non-operator.
      }
    };
    void load();
    const poll = setInterval(() => void load(), 4_000);
    const tick = setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      disposed = true;
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [client, isDesktop]);

  const active = items.filter((c) => c.expiresAt > now);
  if (!isDesktop || active.length === 0) return null;

  return (
    <SetSection title={t("stepUp.pendingTitle")}>
      {active.map((ch) => (
        <Row
          key={ch.challengeId}
          title={
            <span className="num">
              {t("stepUp.pendingExpires", { time: formatCountdown(ch.expiresAt - now, locale) })}
            </span>
          }
          sub={t("stepUp.pendingSub")}
        >
          <div className="set-row-acts">
            <span className="stepup-pending-code">{ch.code}</span>
            <button
              type="button"
              className="btn xs primary"
              onClick={async () => {
                await writeClipboardText(ch.code);
                api.overlays.toast(t("stepUp.pendingCopied"), { kind: "ok" });
              }}
            >
              <Icon name="copy" cls="xs" />
              {t("stepUp.pendingCopy")}
            </button>
          </div>
        </Row>
      ))}
    </SetSection>
  );
}

// ── Paired Browser Sessions Management ───────────────────────────────────────

export function BrowserSessionsSection() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const client = api.host.client;
  const isWeb = api.platform.kind === "web";
  const sessionsRes = useHostResource<BrowserSessionSummary[] | null>(
    api.host,
    client.listBrowserSessions ? "host:browserSessions" : null,
    () => client.listBrowserSessions?.().catch(() => null) ?? Promise.resolve(null),
    { staleTimeMs: 15_000, tags: ["host:devices"], enabled: Boolean(client.listBrowserSessions) },
  );
  const sessions = sessionsRes.data ?? null;
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    await sessionsRes.refresh(true);
  }, [sessionsRes.refresh]);

  const revoke = async (s: BrowserSessionSummary) => {
    if (!client.revokeBrowserSession || busyId) return;
    const ok = await api.overlays.confirm({
      title: t("browserSessions.revokeConfirmTitle"),
      body: t("browserSessions.revokeConfirmBody", { label: s.label }),
      ok: t("browserSessions.revoke"),
      danger: true,
    });
    if (!ok) return;
    setBusyId(s.id);
    try {
      await client.revokeBrowserSession(s.id);
      api.overlays.toast(t("browserSessions.revoked"), { kind: "ok" });
      if (s.current && typeof window !== "undefined") {
        window.location.reload();
        return;
      }
      await load();
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusyId(null);
    }
  };

  const signOutSelf = async () => {
    if (!client.logoutBrowser || busyId) return;
    const ok = await api.overlays.confirm({
      title: t("browserSessions.signOutSelf"),
      body: t("browserSessions.signOutSelfConfirm"),
      ok: t("browserSessions.signOutSelf"),
      danger: true,
    });
    if (!ok) return;
    setBusyId("__self__");
    try {
      await client.logoutBrowser();
      if (typeof window !== "undefined") window.location.reload();
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusyId(null);
    }
  };

  if (sessions === null && !(isWeb && client.logoutBrowser)) return null;

  return (
    <SetSection
      title={t("browserSessions.title")}
      tip={t("browserSessions.sub")}
      actions={
        isWeb && client.logoutBrowser ? (
          <button type="button" className="btn xs danger" disabled={busyId !== null} onClick={() => void signOutSelf()}>
            {t("browserSessions.signOutSelf")}
          </button>
        ) : undefined
      }
    >
      {sessions && sessions.length > 0 ? (
        sessions.map((s) => (
          <Row
            key={s.id}
            title={s.label}
            sub={t("browserSessions.lastSeen", { time: new Date(s.lastSeenAt).toLocaleString(locale) })}
          >
            <div className="set-row-acts">
              {s.current ? <span className="set-status ok">{t("browserSessions.current")}</span> : null}
              {s.elevatedUntil ? <span className="set-status ok">{t("browserSessions.elevated")}</span> : null}
              {client.revokeBrowserSession ? (
                <button
                  type="button"
                  className="btn xs danger"
                  disabled={busyId === s.id}
                  onClick={() => void revoke(s)}
                >
                  {t("browserSessions.revoke")}
                </button>
              ) : null}
            </div>
          </Row>
        ))
      ) : sessions ? (
        <div className="set-row">
          <div className="rt">
            <span className="set-sub">{t("browserSessions.empty")}</span>
          </div>
        </div>
      ) : null}
    </SetSection>
  );
}

// ── One-Click Web/LAN QR Pairing Card (replaces CLI-only ramulus host pair) ──

export function WebLanQrPairCard() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const client = api.host.client;
  const { live, effectiveLive, connecting } = useLocalHostLive();
  const canFetchRemoteAccess = Boolean(client.getRemoteAccess);

  const remoteRes = useHostResource<RemoteAccessStatus>(
    api.host,
    canFetchRemoteAccess ? REMOTE_ACCESS_RESOURCE_KEY : null,
    (signal) =>
      client.getRemoteAccess
        ? client.getRemoteAccess(signal)
        : Promise.reject(new Error("getRemoteAccess unavailable")),
    {
      staleTimeMs: REMOTE_ACCESS_STALE_MS,
      tags: REMOTE_ACCESS_RESOURCE_TAGS,
      enabled: Boolean(canFetchRemoteAccess && live),
    },
  );
  const remoteStatus = remoteRes.data;
  const [selectedOrigin, setSelectedOrigin] = useState<string>("");
  const [pairCode, setPairCode] = useState<PairCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [enablingLan, setEnablingLan] = useState(false);
  const [error, setError] = useState("");
  const [copiedField, setCopiedField] = useState<"link" | "code" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [showCliFallback, setShowCliFallback] = useState(false);
  const hostVersion = useHostTree((state) => state.host?.version);
  const nightlyHost = hostVersion ? hostVersion.includes("-nightly.") : api.platform.distribution === "nightly";
  const mountedRef = useRef(true);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const origins = useMemo(() => collectCandidateOrigins(remoteStatus, client.baseUrl), [client.baseUrl, remoteStatus]);
  const hasReachableOrigin = origins.some((item) => item.kind !== "local");
  const awaitingRemoteStatus = Boolean(
    canFetchRemoteAccess &&
      remoteStatus === null &&
      !remoteRes.error &&
      (connecting || (effectiveLive && (remoteRes.loading || !live))),
  );
  const resolvingOrigins = awaitingRemoteStatus && !hasReachableOrigin;
  const onlyLocalOrigin =
    !awaitingRemoteStatus && effectiveLive && origins.length > 0 && origins.every((item) => item.kind === "local");

  useEffect(() => {
    const firstOrigin = origins[0];
    if (!firstOrigin) return;
    if (!selectedOrigin || !origins.some((item) => item.url === selectedOrigin)) {
      setSelectedOrigin(firstOrigin.url);
    }
  }, [origins, selectedOrigin]);

  useEffect(() => {
    if (!pairCode) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pairCode]);

  const generatePairCode = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    setCopiedField(null);
    try {
      const next = await client.createPairCode();
      if (!mountedRef.current) return;
      setShowCliFallback(false);
      setPairCode(next);
      setNow(Date.now());
      triggerHaptic(api.platform, api.ui, "success");
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUserError(err, t));
      setShowCliFallback(true);
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const activeOrigin = origins.some((item) => item.url === selectedOrigin) ? selectedOrigin : (origins[0]?.url ?? "");
  const pairUrl =
    pairCode && activeOrigin ? `${activeOrigin.replace(/\/+$/, "")}/pair#${encodeURIComponent(pairCode.code)}` : null;
  const remainingMs = pairCode ? Math.max(0, pairCode.expiresAt - now) : 0;
  const isExpired = Boolean(pairCode && remainingMs <= 0);
  const ttlTone = isExpired ? "err" : remainingMs < 60_000 ? "att" : "ok";

  const flashCopied = (field: "link" | "code") => {
    setCopiedField(field);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setCopiedField(null);
    }, 1800);
  };

  const copyPairText = (
    value: string | undefined,
    field: "link" | "code",
    toastKey: "pair.qr.linkCopied" | "pair.qr.codeCopied",
  ) => {
    if (!value) return;
    void writeClipboardText(value).then((ok) => {
      if (!mountedRef.current) return;
      if (ok) {
        setError("");
        flashCopied(field);
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t(toastKey), { kind: "ok" });
      } else {
        setError(t("pair.qr.copyFailed"));
      }
    });
  };

  const openHostSettings = () => {
    api.ui.setState({ settings: "host" });
  };

  const enableLanInPlace = async () => {
    if (!client.updateRemoteAccess || enablingLan) return;
    setEnablingLan(true);
    setError("");
    try {
      const next = await client.updateRemoteAccess({ lanEnabled: true });
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, next);
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.saved"), { kind: "ok" });
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) setEnablingLan(false);
    }
  };

  return (
    <SetSection setting="set.peers.cmd" title={t("pair.qr.title")}>
      <div className="remote-qr-pair-body">
        {resolvingOrigins ? (
          <div className="remote-origin-picker">
            <span className="lbl">{t("pair.qr.selectUrl")}</span>
            <div className="remote-origin-pills" aria-busy="true">
              <span className="pill remote-origin-pill is-loading">
                <SurfacePending variant="inline" labelKey="pair.qr.detectingOrigins" />
              </span>
            </div>
          </div>
        ) : origins.length > 0 ? (
          <div className="remote-origin-picker">
            <span className="lbl">{t("pair.qr.selectUrl")}</span>
            <fieldset className="remote-origin-pills" aria-label={t("pair.qr.selectUrl")}>
              {origins.map((origin) => {
                const selected = activeOrigin === origin.url;
                return (
                  <button
                    key={origin.url}
                    type="button"
                    aria-pressed={selected}
                    title={origin.url}
                    className={`pill remote-origin-pill${selected ? " is-selected" : ""}`}
                    onClick={() => setSelectedOrigin(origin.url)}
                  >
                    <span className={`remote-origin-kind is-${origin.kind}`} aria-hidden="true">
                      {t(`pair.qr.originKind.${origin.kind}`)}
                    </span>
                    <span className="mono">{origin.url}</span>
                  </button>
                );
              })}
            </fieldset>
          </div>
        ) : (
          <div className="notice remote-qr-origin-note">
            <Icon name="info" cls="xs" />
            <span>{t("pair.qr.noOrigin")}</span>
            <button type="button" className="btn xs ghost" onClick={openHostSettings}>
              {t("pair.qr.openHostSettings")}
            </button>
          </div>
        )}

        {onlyLocalOrigin ? (
          <div className="notice att remote-qr-origin-note">
            <Icon name="info" cls="xs" />
            <span>{t("pair.qr.localOnlyHint")}</span>
            {client.updateRemoteAccess ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={enablingLan}
                aria-busy={enablingLan || undefined}
                onClick={() => void enableLanInPlace()}
              >
                {enablingLan ? <span className="spin" aria-hidden="true" /> : <Icon name="sparkles" cls="xs" />}
                <span>{t(enablingLan ? "host.invite.enablingLan" : "host.invite.enableLanBtn")}</span>
              </button>
            ) : (
              <button type="button" className="btn xs ghost" onClick={openHostSettings}>
                {t("pair.qr.openHostSettings")}
              </button>
            )}
          </div>
        ) : null}

        {pairCode && pairUrl ? (
          <div className="remote-qr-stage">
            <div className={`remote-qr-plate${isExpired ? " is-expired" : ""}`}>
              <div className="remote-qr-frame">
                <QrCode value={pairUrl} size={172} label={t("pair.qr.caption")} />
                {isExpired ? (
                  <div className="remote-qr-expired-veil">
                    <span className="set-status err">{t("host.invite.expiredBadge")}</span>
                  </div>
                ) : null}
              </div>
              <span className="qr-caption">{t("pair.qr.caption")}</span>
            </div>
            <div className="remote-qr-meta">
              <div className="remote-qr-badges">
                <span className={`set-status ${ttlTone} num`}>
                  {isExpired ? t("pair.qr.expired") : t("pair.qr.ttl", { time: formatCountdown(remainingMs, locale) })}
                </span>
                {!isExpired ? <span className="remote-qr-tag">{t("pair.qr.singleUse")}</span> : null}
              </div>

              <div className="remote-qr-fields">
                <div className="remote-qr-field">
                  <span className="remote-qr-field-lbl">{t("pair.qr.codeLabel")}</span>
                  <div className="remote-qr-field-row">
                    <code className="remote-qr-code">{pairCode.code}</code>
                    <button
                      type="button"
                      className={`ibtn xs${copiedField === "code" ? " copied" : ""}`}
                      disabled={isExpired}
                      aria-label={t("pair.qr.copyCode")}
                      data-tip={copiedField === "code" ? t("pair.qr.copiedBtn") : t("pair.qr.copyCode")}
                      onClick={() => copyPairText(pairCode.code, "code", "pair.qr.codeCopied")}
                    >
                      <Icon name={copiedField === "code" ? "check" : "copy"} cls="xs" />
                    </button>
                  </div>
                </div>

                <div className="remote-qr-field">
                  <span className="remote-qr-field-lbl">{t("pair.qr.urlLabel")}</span>
                  <code className="remote-qr-url ell" title={pairUrl}>
                    {pairUrl}
                  </code>
                </div>
              </div>

              <div className="remote-qr-acts">
                <button
                  type="button"
                  className={`btn sm${isExpired ? "" : " primary"}`}
                  disabled={isExpired}
                  onClick={() => copyPairText(pairUrl, "link", "pair.qr.linkCopied")}
                >
                  <Icon name={copiedField === "link" ? "check" : "copy"} cls="xs" />
                  <span>{copiedField === "link" ? t("pair.qr.copiedBtn") : t("pair.qr.copyLink")}</span>
                </button>
                <button
                  type="button"
                  className={`btn sm${isExpired ? " primary" : ""}`}
                  disabled={busy || !effectiveLive}
                  aria-busy={busy || undefined}
                  onClick={() => void generatePairCode()}
                >
                  {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                  <span>{busy ? t("pair.qr.generating") : t("pair.qr.regenerate")}</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="remote-qr-ready">
            <span className="remote-qr-ready-ic" aria-hidden="true">
              <Icon name="link" cls="sm" />
            </span>
            <div className="remote-qr-ready-copy">
              <b>{t("pair.qr.readyTitle")}</b>
              <span className="set-sub">{t("pair.qr.readySub")}</span>
            </div>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || !effectiveLive || resolvingOrigins || origins.length === 0}
              aria-busy={busy || undefined}
              onClick={() => void generatePairCode()}
            >
              {busy ? <span className="spin" aria-hidden="true" /> : <Icon name="link" cls="xs" />}
              <span>{busy ? t("pair.qr.generating") : t("pair.qr.generate")}</span>
            </button>
          </div>
        )}

        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}

        {showCliFallback ? (
          <div className="remote-cli-fallback">
            <span className="set-sub">{t("pair.qr.cliHint")}</span>
            <CommandLine command={`${nightlyHost ? "ramulus-nightly" : "ramulus"} host pair`} />
          </div>
        ) : null}
      </div>
    </SetSection>
  );
}

// ── Main RemoteAccessCard (Settings › Host) ──────────────────────────────────

export function RemoteAccessCard() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const client = api.host.client;
  const { live, effectiveLive } = useLocalHostLive();

  const lanOriginId = useId();
  const tsOriginId = useId();
  const relayUrlId = useId();
  const relayEnrollId = useId();
  const relayRegId = useId();
  const relayAccessId = useId();

  const initialCached = useMemo(() => peekRemoteAccessStatus(api.host), [api.host]);
  const [status, setStatus] = useState<RemoteAccessStatus | null>(() => initialCached);
  const [loading, setLoading] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  // Editable form drafts
  const [lanOriginDraft, setLanOriginDraft] = useState(() => initialCached?.config.lanOrigin ?? "");
  const [tsOriginDraft, setTsOriginDraft] = useState(() => initialCached?.config.tailscaleOrigin ?? "");
  const [relayUrlDraft, setRelayUrlDraft] = useState(() => initialCached?.config.relayUrl ?? "");
  const [relayEnrollKeyDraft, setRelayEnrollKeyDraft] = useState("");
  const [relayManualMode, setRelayManualMode] = useState(() => !client.provisionRelay);
  const [relayRegTokenDraft, setRelayRegTokenDraft] = useState("");
  const [relayAccessTokenDraft, setRelayAccessTokenDraft] = useState("");
  const [relayTokenHint, setRelayTokenHint] = useState("");
  const [copiedHostId, setCopiedHostId] = useState(false);
  const [copiedRoutesJson, setCopiedRoutesJson] = useState(false);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncDraftsFromStatus = useCallback((next: RemoteAccessStatus) => {
    setLanOriginDraft(next.config.lanOrigin ?? "");
    setTsOriginDraft(next.config.tailscaleOrigin ?? "");
    setRelayUrlDraft(next.config.relayMode === "self_hosted" ? (next.config.relayUrl ?? "") : "");
  }, []);

  const statusPresentRef = useRef(Boolean(status));
  statusPresentRef.current = Boolean(status);

  const refresh = useCallback(
    async (silent = false) => {
      if (!client.getRemoteAccess) return;
      if (!silent) setLoading(true);
      setError("");
      try {
        const next = await client.getRemoteAccess();
        if (!mountedRef.current) return;
        primeRemoteAccessStatus(api.host, next);
        setStatus(next);
        syncDraftsFromStatus(next);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(t("remoteAccess.loadFailed", { message: formatUserError(err, t) }));
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    },
    [api.host, client, syncDraftsFromStatus, t],
  );

  useEffect(() => {
    if (!live || !client.getRemoteAccess) return;
    void refresh(statusPresentRef.current);
  }, [client.getRemoteAccess, live, refresh]);

  // Re-poll continuously while Relay is actively connecting so live Connected / Error state surfaces automatically.
  const relayState = status?.relay?.state;
  const pollActive = relayState === "connecting";
  useEffect(() => {
    if (!live || !client.getRemoteAccess || !pollActive) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      timer = setTimeout(() => {
        timer = null;
        if (!active || !mountedRef.current || !client.getRemoteAccess) return;
        void client
          .getRemoteAccess()
          .then((next) => {
            if (!active || !mountedRef.current) return;
            primeRemoteAccessStatus(api.host, next);
            setStatus(next);
            if (next.relay?.state === "connecting") schedule();
          })
          .catch(() => {
            if (active && mountedRef.current) schedule();
          });
      }, 1200);
    };
    schedule();
    return () => {
      active = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, [api.host, client, live, pollActive]);

  const handleProvisionRelay = async (mode: "official" | "self_hosted") => {
    if (!client.provisionRelay || savingKey) return;
    setSavingKey("relay-provision");
    setError("");
    try {
      const next = await client.provisionRelay({
        relayMode: mode,
        ...(mode === "self_hosted" ? { relayUrl: relayUrlDraft.trim() || null } : {}),
        ...(relayEnrollKeyDraft.trim() ? { enrollmentKey: relayEnrollKeyDraft.trim() } : {}),
      });
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, next);
      setStatus(next);
      syncDraftsFromStatus(next);
      setRelayEnrollKeyDraft("");
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.relayProvisionSuccess"), { kind: "ok" });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserError(err, t);
      setError(msg);
      api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const applyPatch = async (patch: RemoteAccessConfigUpdate, key: string, action: "change" | "save" = "change") => {
    if (!client.updateRemoteAccess || savingKey) return;
    setSavingKey(key);
    setError("");
    try {
      const next = await client.updateRemoteAccess(patch);
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, next);
      setStatus(next);
      syncDraftsFromStatus(next);
      if (key === "relay") {
        setRelayRegTokenDraft("");
        setRelayAccessTokenDraft("");
        setRelayTokenHint("");
      }
      triggerHaptic(api.platform, api.ui, "selection");
      if (action === "save") api.overlays.toast(t("remoteAccess.saved"), { kind: "ok" });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserError(err, t);
      setError(msg);
      api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const handleEnableTailscaleServe = async () => {
    if (!client.enableTailscaleServe || savingKey) return;
    setSavingKey("tailscale-serve");
    setError("");
    try {
      const next = await client.enableTailscaleServe();
      if (!mountedRef.current) return;
      primeRemoteAccessStatus(api.host, next);
      setStatus(next);
      syncDraftsFromStatus(next);
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.tailscaleServeEnabledToast"), { kind: "ok" });
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = formatUserError(err, t);
      setError(msg);
      api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current) setSavingKey(null);
    }
  };

  const cfg = status?.config;
  const locked = status?.envLocked;
  const ts = status?.tailscale;
  const lan = status?.lan;
  const relay = status?.relay;
  const officialRelayAvailable = status?.officialRelayAvailable !== false;
  const canAutoProvision = Boolean(client.provisionRelay);
  const lanListening = lan ? (lan.lanActive ?? !isLoopbackHost(lan.listenHost)) : false;
  const relayErrorMessage = relay?.error ? formatRelayRuntimeError(relay.error, t) : null;
  const isSelfHosted = cfg?.relayMode === "self_hosted";
  const isOfficial = cfg?.relayMode === "official";

  const relayStatusBadge = (() => {
    if (!cfg || cfg.relayMode === "off") return null;
    if (relay?.state === "connected") {
      return <span className="set-status ok">{t("remoteAccess.relayStatusConnected")}</span>;
    }
    if (relay?.state === "error") {
      return <span className="set-status err">{t("remoteAccess.relayStatusError")}</span>;
    }
    if (relay?.state === "connecting" || cfg.relayConfigured) {
      return <span className="set-status att">{t("remoteAccess.relayStatusConnecting")}</span>;
    }
    if (cfg.relayMode === "official" && !officialRelayAvailable) {
      return null;
    }
    return <span className="set-status att">{t("remoteAccess.relayStatusUnconfigured")}</span>;
  })();

  const handleGenerateRelayTokens = () => {
    const { registrationToken, accessToken } = generateRelayTokenPair();
    setRelayRegTokenDraft(registrationToken);
    setRelayAccessTokenDraft(accessToken);
    setRelayTokenHint(t("remoteAccess.relayGeneratedTokensHint"));
    setError("");
  };

  const copyRoutesJson = () => {
    const hostId = relay?.hostId || api.host.getState().host?.id;
    const reg = relayRegTokenDraft.trim();
    const acc = relayAccessTokenDraft.trim();
    if (!hostId || !reg || !acc) return;
    void writeClipboardText(buildRelayRoutesJson(hostId, reg, acc)).then((ok) => {
      if (!mountedRef.current || !ok) return;
      setCopiedRoutesJson(true);
      api.overlays.toast(t("remoteAccess.relayRoutesJsonCopied"), { kind: "ok" });
      setTimeout(() => {
        if (mountedRef.current) setCopiedRoutesJson(false);
      }, 1800);
    });
  };

  const copyHostId = (hostId: string) => {
    void writeClipboardText(hostId).then((ok) => {
      if (!mountedRef.current || !ok) return;
      setCopiedHostId(true);
      api.overlays.toast(t("remoteAccess.relayHostIdCopied"), { kind: "ok" });
      setTimeout(() => {
        if (mountedRef.current) setCopiedHostId(false);
      }, 1800);
    });
  };

  const quotaResetLabel = useMemo(() => {
    if (!relay?.quotaResetAt) return null;
    try {
      return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
        new Date(relay.quotaResetAt),
      );
    } catch {
      return null;
    }
  }, [locale, relay?.quotaResetAt]);

  const remoteSummaryLabel = (() => {
    if (relay?.quotaState === "limited") return t("remoteAccess.statusQuotaLimited");
    if (relay?.connected) {
      if (relay.edgeRegion && relay.edgeRttMs != null) return `${relay.edgeRegion} · ${relay.edgeRttMs}ms`;
      if (relay.edgeRegion) return relay.edgeRegion;
      return t("remoteAccess.statusConnected");
    }
    if (cfg && cfg.relayMode !== "off") {
      if (relay?.state === "error") return t("remoteAccess.relayStatusError");
      if (relay?.state === "connecting" || cfg.relayConfigured) return t("remoteAccess.relayStatusConnecting");
    }
    return t("remoteAccess.statusOff");
  })();

  const heroConnected = Boolean(cfg && cfg.relayMode !== "off" && cfg.relayConfigured && relay?.connected);
  const heroLimited = Boolean(relay?.quotaState === "limited" || relay?.quotaState === "near_limit");

  return (
    <>
      <StepUpUnlockCard onUnlocked={() => void refresh()} />

      {client.getRemoteAccess ? (
        <SetSection
          setting="remoteAccess.title"
          title={t("remoteAccess.title")}
          tip={t("remoteAccess.tip")}
          actions={
            <div className="remote-section-acts">
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("right.refresh")}
                data-tip={t("right.refresh")}
                disabled={loading || !effectiveLive}
                onClick={() => void refresh()}
              >
                {loading ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
              </button>
            </div>
          }
        >
          {error ? (
            <div className="set-note err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}

          {cfg && locked && ts && lan ? (
            <>
              {/* Lightweight 3-channel connectivity summary strip */}
              <div className="remote-summary-strip" role="status" aria-live="polite">
                <div className={`remote-sum-pill${lanListening ? " is-ok" : ""}`}>
                  <span className="remote-sum-dot" aria-hidden="true" />
                  <span className="remote-sum-k">{t("remoteAccess.summaryLan")}</span>
                  <b className="remote-sum-v">{t(lanListening ? "remoteAccess.statusOn" : "remoteAccess.statusOff")}</b>
                </div>
                <div
                  className={`remote-sum-pill${ts.httpsServeActive || cfg.tailscaleOrigin ? " is-ok" : ts.running ? " is-att" : ""}`}
                >
                  <span className="remote-sum-dot" aria-hidden="true" />
                  <span className="remote-sum-k">{t("remoteAccess.summaryTailscale")}</span>
                  <b className="remote-sum-v">
                    {t(
                      ts.httpsServeActive || cfg.tailscaleOrigin
                        ? "remoteAccess.statusOn"
                        : ts.running
                          ? "remoteAccess.tailscaleServeInactive"
                          : "remoteAccess.statusOff",
                    )}
                  </b>
                </div>
                <div
                  className={`remote-sum-pill${
                    relay?.quotaState === "limited" || relay?.state === "error"
                      ? " is-att"
                      : relay?.connected
                        ? " is-ok"
                        : cfg.relayMode !== "off"
                          ? " is-att"
                          : ""
                  }`}
                >
                  <span className="remote-sum-dot" aria-hidden="true" />
                  <span className="remote-sum-k">{t("remoteAccess.summaryRemote")}</span>
                  <b className="remote-sum-v num">{remoteSummaryLabel}</b>
                </div>
              </div>

              {/* Unified Encrypted Relay Card (Official Free Relay or active Self-Hosted Relay) */}
              <div
                className={`remote-relay-hero${heroConnected ? " is-connected" : ""}${heroLimited ? " is-limited" : ""}`}
              >
                <div className="remote-relay-hero-top">
                  <span className="remote-relay-hero-ic" aria-hidden="true">
                    <Icon name={heroConnected ? "shield" : "globe"} cls="sm" />
                  </span>
                  <div className="remote-relay-hero-copy">
                    <div className="remote-relay-hero-head">
                      <b>{t(isSelfHosted ? "remoteAccess.relaySelfHosted" : "remoteAccess.heroTitle")}</b>
                      {isSelfHosted ? (
                        relayStatusBadge
                      ) : officialRelayAvailable ? (
                        <span className="remote-edge-chip is-accent">{t("remoteAccess.heroE2eeBadge")}</span>
                      ) : (
                        <span className="set-status">{t("remoteAccess.relayOfficialComingSoonBadge")}</span>
                      )}
                      {!isSelfHosted && isOfficial && !heroConnected ? relayStatusBadge : null}
                      {heroConnected && !isSelfHosted && !relay?.edgeRegion ? relayStatusBadge : null}
                      {heroConnected && relay?.edgeRegion ? (
                        <span className="remote-edge-chip is-ok">
                          {t("remoteAccess.heroEdgeBadge", { region: relay.edgeRegion })}
                        </span>
                      ) : null}
                      {heroConnected && relay?.edgeRttMs != null ? (
                        <span className="remote-edge-chip num">{relay.edgeRttMs}ms</span>
                      ) : null}
                      {locked.relay ? <span className="set-status att">{t("remoteAccess.envLocked")}</span> : null}
                    </div>
                    <p>
                      {isSelfHosted
                        ? cfg.relayUrl || t("remoteAccess.selfHostedSub")
                        : heroConnected
                          ? t("remoteAccess.heroSubConnected")
                          : !officialRelayAvailable
                            ? t("remoteAccess.relayOfficialComingSoon")
                            : isOfficial
                              ? t("remoteAccess.relayOfficialSub")
                              : t("remoteAccess.heroSubOff")}
                    </p>
                  </div>
                </div>

                {relay?.quotaState === "limited" ? (
                  <div className="notice err" role="alert">
                    <Icon name="info" cls="xs" />
                    <span>
                      {quotaResetLabel
                        ? t("remoteAccess.quotaLimited", { time: quotaResetLabel })
                        : t("remoteAccess.quotaLimitedGeneric")}
                    </span>
                  </div>
                ) : relay?.quotaState === "near_limit" ? (
                  <div className="notice att" role="status">
                    <Icon name="info" cls="xs" />
                    <span>{t("remoteAccess.quotaNearLimit")}</span>
                  </div>
                ) : null}

                {isOfficial && !cfg.relayConfigured && officialRelayAvailable ? (
                  <div className="notice att" role="status">
                    <Icon name="info" cls="xs" />
                    <span>{t("remoteAccess.relayOfficialUnprovisioned")}</span>
                  </div>
                ) : null}

                {!isSelfHosted && relay?.state === "error" && relayErrorMessage ? (
                  <div className="notice err" role="alert">
                    <Icon name="info" cls="xs" />
                    <span>{t("remoteAccess.relayErrorDetail", { error: relayErrorMessage })}</span>
                  </div>
                ) : null}

                {cfg.relayMode !== "off" || (officialRelayAvailable && canAutoProvision && !locked.relay) ? (
                  <div className="remote-relay-hero-acts">
                    {cfg.relayMode === "off" && officialRelayAvailable && canAutoProvision && !locked.relay ? (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={savingKey !== null || !effectiveLive}
                        aria-busy={savingKey === "relay-provision" || undefined}
                        onClick={() => void handleProvisionRelay("official")}
                      >
                        {savingKey === "relay-provision" ? (
                          <span className="spin" aria-hidden="true" />
                        ) : (
                          <Icon name="sparkles" cls="xs" />
                        )}
                        <span>
                          {savingKey === "relay-provision"
                            ? t("remoteAccess.relayProvisioning")
                            : t("remoteAccess.heroEnableBtn")}
                        </span>
                      </button>
                    ) : null}

                    {isOfficial &&
                    (!cfg.relayConfigured || relay?.state === "error") &&
                    officialRelayAvailable &&
                    canAutoProvision &&
                    !locked.relay ? (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={savingKey !== null || !effectiveLive}
                        aria-busy={savingKey === "relay-provision" || undefined}
                        onClick={() => void handleProvisionRelay("official")}
                      >
                        {savingKey === "relay-provision" ? (
                          <span className="spin" aria-hidden="true" />
                        ) : (
                          <Icon name="sparkles" cls="xs" />
                        )}
                        <span>
                          {savingKey === "relay-provision"
                            ? t("remoteAccess.relayProvisioning")
                            : t("remoteAccess.relayOfficialProvisionBtn")}
                        </span>
                      </button>
                    ) : null}

                    {heroConnected ? (
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={!effectiveLive}
                        onClick={() => openCreateDeviceInviteDialog(api, { initialTarget: "phone" })}
                      >
                        <Icon name="phone" cls="xs" />
                        <span>{t("remoteAccess.heroPairBtn")}</span>
                      </button>
                    ) : null}

                    {cfg.relayMode !== "off" && !locked.relay ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        disabled={savingKey !== null || !effectiveLive}
                        onClick={() => void applyPatch({ relayMode: "off" }, "relay")}
                      >
                        {t("remoteAccess.heroDisableBtn")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {cfg.allowNatTraversal !== undefined ? (
                <Row title={t("remoteAccess.natTraversal")} sub={t("remoteAccess.natTraversalSub")}>
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={cfg.allowNatTraversal}
                    aria-label={t("remoteAccess.natTraversal")}
                    disabled={savingKey !== null || !effectiveLive}
                    onClick={() => void applyPatch({ allowNatTraversal: !cfg.allowNatTraversal }, "natTraversal")}
                  />
                </Row>
              ) : null}
              {/* LAN Connections toggle */}
              <Row title={t("remoteAccess.lanEnabled")} sub={t("remoteAccess.lanEnabledSub")}>
                <div className="set-row-acts">
                  <span className={`set-status ${lanListening ? "ok" : ""}`}>
                    {t(lanListening ? "remoteAccess.lanListening" : "remoteAccess.lanLoopbackOnly")}
                  </span>
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={cfg.lanEnabled}
                    aria-label={t("remoteAccess.lanEnabled")}
                    disabled={savingKey !== null || !effectiveLive}
                    onClick={() => void applyPatch({ lanEnabled: !cfg.lanEnabled }, "lanEnabled")}
                  />
                </div>
              </Row>

              {/* Advanced network: Tailscale, Self-Hosted Relay, and Custom LAN Origin (progressively disclosed) */}
              <Disclosure
                variant="section"
                className="set-disc-in-group"
                open={isSelfHosted ? true : undefined}
                summary={t("remoteAccess.advancedSummary")}
              >
                {/* Tailscale (unified detection, 1-click HTTPS Serve & custom origin) */}
                <Row
                  cls="is-remote-stack"
                  title={t("remoteAccess.tailscale")}
                  sub={
                    ts.running && ts.dnsName
                      ? t("remoteAccess.tailscaleDetected", { dnsName: ts.dnsName })
                      : ts.installed
                        ? t("remoteAccess.tailscaleNotRunning")
                        : t("remoteAccess.tailscaleNotInstalled")
                  }
                  extra={
                    ts.installed || cfg.tailscaleOrigin ? (
                      <div className="remote-field-stack">
                        {ts.suggestedOrigin && !locked.tailscaleOrigin && cfg.tailscaleOrigin !== ts.suggestedOrigin ? (
                          <div className="remote-quick-action">
                            <button
                              type="button"
                              className="btn xs"
                              disabled={savingKey !== null || !effectiveLive}
                              onClick={() => void applyPatch({ tailscaleOrigin: ts.suggestedOrigin }, "tailscale")}
                            >
                              <Icon name="sparkles" cls="xs" />
                              <span>{t("remoteAccess.tailscaleUseHttps")}</span>
                            </button>
                          </div>
                        ) : ts.running && ts.dnsName && !ts.httpsServeActive ? (
                          <div className="remote-ts-serve-guide">
                            {!locked.tailscaleOrigin && client.enableTailscaleServe ? (
                              <div className="remote-quick-action">
                                <button
                                  type="button"
                                  className="btn xs"
                                  disabled={savingKey !== null || !effectiveLive}
                                  aria-busy={savingKey === "tailscale-serve" || undefined}
                                  onClick={() => void handleEnableTailscaleServe()}
                                >
                                  {savingKey === "tailscale-serve" ? (
                                    <span className="spin" aria-hidden="true" />
                                  ) : (
                                    <Icon name="sparkles" cls="xs" />
                                  )}
                                  <span>
                                    {savingKey === "tailscale-serve"
                                      ? t("remoteAccess.tailscaleEnablingServe")
                                      : t("remoteAccess.tailscaleEnableServe")}
                                  </span>
                                </button>
                              </div>
                            ) : null}
                            {ts.recommendedServeCommand ? (
                              <div className="remote-ts-serve-cmd">
                                <span className="set-sub">{t("remoteAccess.tailscaleServeCmdHint")}</span>
                                <CommandLine command={ts.recommendedServeCommand} />
                              </div>
                            ) : null}
                          </div>
                        ) : null}
                        <div className="remote-inline-row">
                          <input
                            id={tsOriginId}
                            className="input mono"
                            type="url"
                            value={tsOriginDraft}
                            placeholder={ts.suggestedOrigin ?? t("remoteAccess.tailscaleOriginPlaceholder")}
                            aria-label={t("remoteAccess.tailscale")}
                            disabled={locked.tailscaleOrigin || savingKey !== null || !effectiveLive}
                            onChange={(e) => setTsOriginDraft(e.currentTarget.value)}
                          />
                          <button
                            type="button"
                            className="btn sm"
                            disabled={locked.tailscaleOrigin || savingKey !== null || !effectiveLive}
                            onClick={() =>
                              void applyPatch({ tailscaleOrigin: tsOriginDraft.trim() || null }, "tailscale", "save")
                            }
                          >
                            {t("remoteAccess.save")}
                          </button>
                        </div>
                      </div>
                    ) : undefined
                  }
                >
                  {locked.tailscaleOrigin ? (
                    <span className="set-status att">{t("remoteAccess.envLocked")}</span>
                  ) : ts.httpsServeActive ? (
                    <span className="set-status ok num">{t("remoteAccess.tailscaleServeActive")}</span>
                  ) : ts.running && ts.dnsName ? (
                    <span className="set-status att">{t("remoteAccess.tailscaleServeInactive")}</span>
                  ) : null}
                </Row>

                {/* Self-Hosted Relay */}
                <Row
                  cls="is-remote-stack"
                  title={t("remoteAccess.relaySelfHosted")}
                  sub={t("remoteAccess.selfHostedSub")}
                  extra={
                    isSelfHosted ? (
                      <div className="remote-field-stack remote-relay-fields">
                        <div className="field">
                          <label htmlFor={relayUrlId}>{t("remoteAccess.relayUrl")}</label>
                          <input
                            id={relayUrlId}
                            className="input mono"
                            type="url"
                            value={relayUrlDraft}
                            placeholder={t("remoteAccess.relayUrlPlaceholder")}
                            disabled={locked.relay || savingKey !== null || !effectiveLive}
                            onChange={(e) => setRelayUrlDraft(e.currentTarget.value)}
                          />
                        </div>

                        {canAutoProvision && !relayManualMode ? (
                          <>
                            <div className="field">
                              <label htmlFor={relayEnrollId}>{t("remoteAccess.relayEnrollmentKey")}</label>
                              <input
                                id={relayEnrollId}
                                className="input mono"
                                type="password"
                                value={relayEnrollKeyDraft}
                                placeholder={t("remoteAccess.relayEnrollmentKeyPlaceholder")}
                                disabled={locked.relay || savingKey !== null || !effectiveLive}
                                onChange={(e) => setRelayEnrollKeyDraft(e.currentTarget.value)}
                              />
                            </div>
                            <div className="remote-quick-action">
                              <button
                                type="button"
                                className="btn sm primary"
                                disabled={locked.relay || savingKey !== null || !effectiveLive || !relayUrlDraft.trim()}
                                aria-busy={savingKey === "relay-provision" || undefined}
                                onClick={() => void handleProvisionRelay("self_hosted")}
                              >
                                {savingKey === "relay-provision" ? (
                                  <span className="spin" aria-hidden="true" />
                                ) : (
                                  <Icon name="sparkles" cls="xs" />
                                )}
                                <span>
                                  {savingKey === "relay-provision"
                                    ? t("remoteAccess.relayProvisioning")
                                    : t("remoteAccess.relayAutoProvisionBtn")}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="btn sm ghost"
                                disabled={savingKey !== null}
                                onClick={() => setRelayManualMode(true)}
                              >
                                {t("remoteAccess.relayManualToggle")}
                              </button>
                              {cfg.relayConfigured && relay?.state !== "error" ? (
                                <span className="set-status ok num">{t("remoteAccess.relayConfigured")}</span>
                              ) : null}
                            </div>
                          </>
                        ) : (
                          <>
                            {relay?.hostId ? (
                              <div className="remote-hint-line remote-host-id-line">
                                <span className="set-sub">{t("remoteAccess.relayHostIdLabel")}:</span>
                                <code className="mono">{relay.hostId}</code>
                                <button
                                  type="button"
                                  className={`ibtn xs${copiedHostId ? " copied" : ""}`}
                                  aria-label={t("remoteAccess.relayHostIdLabel")}
                                  onClick={() => copyHostId(relay.hostId)}
                                >
                                  <Icon name={copiedHostId ? "check" : "copy"} cls="xs" />
                                </button>
                              </div>
                            ) : null}
                            <div className="field">
                              <label htmlFor={relayRegId}>{t("remoteAccess.relayRegToken")}</label>
                              <input
                                id={relayRegId}
                                className="input mono"
                                type="password"
                                value={relayRegTokenDraft}
                                placeholder={t("remoteAccess.relayRegTokenPlaceholder")}
                                disabled={locked.relay || savingKey !== null || !effectiveLive}
                                onChange={(e) => setRelayRegTokenDraft(e.currentTarget.value)}
                              />
                            </div>
                            <div className="field">
                              <label htmlFor={relayAccessId}>{t("remoteAccess.relayAccessToken")}</label>
                              <input
                                id={relayAccessId}
                                className="input mono"
                                type="password"
                                value={relayAccessTokenDraft}
                                placeholder={t("remoteAccess.relayAccessTokenPlaceholder")}
                                disabled={locked.relay || savingKey !== null || !effectiveLive}
                                onChange={(e) => setRelayAccessTokenDraft(e.currentTarget.value)}
                              />
                            </div>
                            <div className="remote-quick-action">
                              <button
                                type="button"
                                className="btn sm primary"
                                data-act="save-relay"
                                disabled={locked.relay || savingKey !== null || !effectiveLive}
                                onClick={() => {
                                  const trimmedReg = relayRegTokenDraft.trim();
                                  const trimmedAcc = relayAccessTokenDraft.trim();
                                  if (trimmedReg && trimmedAcc && trimmedReg === trimmedAcc) {
                                    setError(t("remoteAccess.relayTokenFormatError"));
                                    return;
                                  }
                                  void applyPatch(
                                    {
                                      relayMode: "self_hosted",
                                      relayUrl: relayUrlDraft.trim() || null,
                                      ...(trimmedReg ? { relayRegistrationToken: trimmedReg } : {}),
                                      ...(trimmedAcc ? { relayAccessToken: trimmedAcc } : {}),
                                    },
                                    "relay",
                                    "save",
                                  );
                                }}
                              >
                                {t("remoteAccess.save")}
                              </button>
                              {!locked.relay ? (
                                <button
                                  type="button"
                                  className="btn sm ghost"
                                  disabled={savingKey !== null || !effectiveLive}
                                  onClick={handleGenerateRelayTokens}
                                >
                                  <Icon name="sparkles" cls="xs" />
                                  <span>{t("remoteAccess.relayGenerateTokens")}</span>
                                </button>
                              ) : null}
                              {relay?.hostId && relayRegTokenDraft.trim() && relayAccessTokenDraft.trim() ? (
                                <button
                                  type="button"
                                  className="btn sm ghost"
                                  disabled={savingKey !== null}
                                  onClick={copyRoutesJson}
                                >
                                  <Icon name={copiedRoutesJson ? "check" : "copy"} cls="xs" />
                                  <span>
                                    {copiedRoutesJson
                                      ? t("host.invite.copiedBtn")
                                      : t("remoteAccess.relayCopyRoutesJson")}
                                  </span>
                                </button>
                              ) : null}
                              {canAutoProvision ? (
                                <button
                                  type="button"
                                  className="btn sm ghost"
                                  disabled={savingKey !== null}
                                  onClick={() => setRelayManualMode(false)}
                                >
                                  {t("remoteAccess.relayManualHide")}
                                </button>
                              ) : null}
                              {cfg.relayConfigured && relay?.state !== "error" ? (
                                <span className="set-status ok num">{t("remoteAccess.relayConfigured")}</span>
                              ) : null}
                            </div>
                            {relayTokenHint ? (
                              <div className="notice" role="status">
                                <Icon name="info" cls="xs" />
                                <span>{relayTokenHint}</span>
                              </div>
                            ) : null}
                            {!cfg.relayConfigured && relay?.state !== "error" ? (
                              <div className="notice" role="status">
                                <Icon name="info" cls="xs" />
                                <span>{t("remoteAccess.relaySelfHostedIncomplete")}</span>
                              </div>
                            ) : null}
                          </>
                        )}

                        {relay?.state === "error" && relayErrorMessage ? (
                          <div className="notice err" role="alert">
                            <Icon name="info" cls="xs" />
                            <span>{t("remoteAccess.relayErrorDetail", { error: relayErrorMessage })}</span>
                          </div>
                        ) : null}
                      </div>
                    ) : undefined
                  }
                >
                  <div className="remote-relay-ctl">
                    {locked.relay ? <span className="set-status att">{t("remoteAccess.envLocked")}</span> : null}
                    {isSelfHosted ? relayStatusBadge : null}
                    <button
                      type="button"
                      className="switch"
                      role="switch"
                      aria-checked={isSelfHosted}
                      aria-label={t("remoteAccess.relaySelfHosted")}
                      disabled={locked.relay || savingKey !== null || !effectiveLive}
                      onClick={() => void applyPatch({ relayMode: isSelfHosted ? "off" : "self_hosted" }, "relay")}
                    />
                  </div>
                </Row>

                {/* Custom LAN Origin picker & override */}
                {cfg.lanEnabled || cfg.lanOrigin ? (
                  <Row
                    cls="is-remote-stack"
                    title={t("remoteAccess.lanOrigin")}
                    sub={t("remoteAccess.lanOriginSub")}
                    extra={
                      <div className="remote-field-stack">
                        {lan.suggestedHttpUrls.length > 0 ? (
                          <div className="remote-origin-picker">
                            <span className="set-sub">{t("remoteAccess.suggestedUrls")}</span>
                            <fieldset className="remote-origin-pills" aria-label={t("remoteAccess.suggestedUrls")}>
                              {lan.suggestedHttpUrls
                                .filter((url) => {
                                  try {
                                    return !isVirtualProxyHost(new URL(url).hostname);
                                  } catch {
                                    return false;
                                  }
                                })
                                .map((url, idx) => {
                                  const kind = classifyOrigin(url, status);
                                  const selected =
                                    cfg.lanOrigin === url || (!cfg.lanOrigin && lanListening && idx === 0);
                                  return (
                                    <button
                                      key={url}
                                      type="button"
                                      aria-pressed={selected}
                                      disabled={locked.lanOrigin || savingKey !== null || !effectiveLive}
                                      title={url}
                                      className={`pill remote-origin-pill${selected ? " is-selected" : ""}`}
                                      onClick={() =>
                                        void applyPatch(
                                          {
                                            lanOrigin: url,
                                            ...(cfg.lanEnabled ? {} : { lanEnabled: true }),
                                          },
                                          "lanOrigin",
                                        )
                                      }
                                    >
                                      <span className={`remote-origin-kind is-${kind}`} aria-hidden="true">
                                        {t(`pair.qr.originKind.${kind}`)}
                                      </span>
                                      <span className="mono">{url}</span>
                                    </button>
                                  );
                                })}
                              {cfg.lanOrigin && !locked.lanOrigin ? (
                                <button
                                  type="button"
                                  disabled={savingKey !== null || !effectiveLive}
                                  className="pill remote-origin-pill"
                                  onClick={() => void applyPatch({ lanOrigin: null }, "lanOrigin")}
                                >
                                  <span>{t("remoteAccess.lanAuto")}</span>
                                </button>
                              ) : null}
                            </fieldset>
                          </div>
                        ) : null}
                        <div className="remote-inline-row">
                          <input
                            id={lanOriginId}
                            className="input mono"
                            type="url"
                            value={lanOriginDraft}
                            placeholder={t("remoteAccess.lanOriginPlaceholder")}
                            aria-label={t("remoteAccess.lanOrigin")}
                            disabled={locked.lanOrigin || savingKey !== null || !effectiveLive}
                            onChange={(e) => setLanOriginDraft(e.currentTarget.value)}
                          />
                          <button
                            type="button"
                            className="btn sm"
                            disabled={locked.lanOrigin || savingKey !== null || !effectiveLive}
                            onClick={() =>
                              void applyPatch({ lanOrigin: lanOriginDraft.trim() || null }, "lanOrigin", "save")
                            }
                          >
                            {t("remoteAccess.save")}
                          </button>
                        </div>
                      </div>
                    }
                  >
                    {locked.lanOrigin ? <span className="set-status att">{t("remoteAccess.envLocked")}</span> : null}
                  </Row>
                ) : null}
              </Disclosure>
            </>
          ) : !loading && !error ? (
            <div className="set-empty-card">{t("remoteAccess.unavailable")}</div>
          ) : null}
        </SetSection>
      ) : null}
    </>
  );
}
