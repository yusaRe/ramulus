// Shared ConnectionTag pill and ConnectionPopover / mobile bottom-sheet with truthful,
// non-jittering status and platform-aware pairing & recovery guidance.
import type { HostSourceSummary, LowBandwidthMode, RouteObservation } from "@ramulus/client";
import { type CloudHostDirectoryEntry, RAMULUS_URLS, type RouteKind } from "@ramulus/core";
import type { LocalHostRecoveryOption } from "@ramulus/host-service";
import { formatNumber, formatTime } from "@ramulus/i18n/runtime";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import { activeCloudUser, ensureFreshCloudSession, useCloudAccountState } from "../model/use-cloud-account.ts";
import { openExternalUrl } from "../platform-io.ts";
import { openCloudSignInDialog } from "../settings/host/cloud-signin-lazy.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { getDefaultDeviceName, useDeviceEnvironment } from "../shell/environment.ts";
import { panes } from "../state/layout.ts";
import {
  answerScope,
  checkAnswerReceipt,
  type OutboxAnswer,
  useAllOutboxAnswers,
  useAllOutboxMessages,
} from "../state/outbox-store.ts";
import { useUi } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { agentKey } from "../workbench/keys.ts";
import { ConnectionMetrics, DirectStatus } from "./ConnectionHealth.tsx";
import { hasCloudRoute, recheckCloudHost } from "./cloud-host-setup.ts";
import { useCloudHostName, useHostLabels } from "./display-names.ts";
import {
  buildConnectionGuidance,
  type ConnectionGuidance,
  type ConnectionPhase,
  connectionIssue,
  connectionPath,
  type HostDotState,
  isLoopbackUrl,
  missingLanRoute,
  routeLabelKey,
  rttQuality,
  sourceDotState,
  useConnectionOverview,
} from "./use-connection-state.ts";

type RouteChipStatus = "reachable" | "unavailable" | "rejected" | "untested";

function routeStatusLabelKey(
  status: RouteChipStatus,
):
  | "host.detail.routeStatusReachable"
  | "host.detail.routeStatusUnavailable"
  | "host.detail.routeStatusRejected"
  | "host.detail.routeStatusUntested" {
  switch (status) {
    case "reachable":
      return "host.detail.routeStatusReachable";
    case "unavailable":
      return "host.detail.routeStatusUnavailable";
    case "rejected":
      return "host.detail.routeStatusRejected";
    default:
      return "host.detail.routeStatusUntested";
  }
}

function summarizeRouteChips(
  paths: readonly RouteKind[],
  observations: readonly RouteObservation[],
  activePath: RouteKind | null,
  live: boolean,
): { kind: RouteKind; status: RouteChipStatus }[] {
  if (paths.length === 0 || observations.length === 0) return [];
  const chips: { kind: RouteKind; status: RouteChipStatus }[] = [];
  for (const kind of paths) {
    if (live && activePath === kind) {
      chips.push({ kind, status: "reachable" });
      continue;
    }
    const matching = observations.filter((obs) => obs.kind === kind);
    if (matching.length === 0) {
      chips.push({ kind, status: "untested" });
      continue;
    }
    const reachable = matching.find((obs) => obs.status === "reachable");
    if (reachable) {
      chips.push({ kind, status: "reachable" });
      continue;
    }
    const latest = matching.reduce((a, b) => (b.checkedAt > a.checkedAt ? b : a));
    chips.push({ kind, status: latest.status });
  }
  return chips;
}

export function openConnectionPopover(api: ShellApi, anchor: HTMLElement, opts?: { align?: "start" | "end" }): void {
  api.overlays.popover(anchor, (close) => <ConnectionPopover close={close} />, {
    align: opts?.align ?? "start",
    side: "bottom",
    cls: "conn-pop",
  });
}

export function ConnectionTag({ compact = false, inert = false }: { compact?: boolean; inert?: boolean }) {
  const api = useShell();
  const t = useT();
  const overview = useConnectionOverview();
  const {
    phase,
    dotState,
    displaySource,
    isMultiHost,
    isRemoteActive,
    isBusy,
    isDegraded,
    isWeakNet,
    linkQuality,
    lowBandwidthMode,
    pendingOutboxCount,
    graceElapsed,
    displayName,
    statusText,
    tipText,
  } = overview;

  // On compact mobile views, never float an overlay pill over the stage while connected & healthy.
  const hasSyncWarnings = overview.syncWarnings.length > 0;
  const knownHost = useHostTree((state) => Boolean(state.host));
  if (compact && !isDegraded) return null;
  const inlineStorageIssue =
    phase === "local_failed" && overview.localCtrl.status?.operation?.steps.some((step) => step.failure);
  const pending = phase === "connecting" || phase === "reconnecting";
  const quiet = pending && !overview.manualRetrying && !graceElapsed;
  const preparing = phase === "local_starting" || inlineStorageIssue || (phase === "connecting" && !knownHost) || quiet;
  // Keep an existing machine selector stable and usable throughout remote recovery.
  if (preparing && (compact || (!isMultiHost && !isRemoteActive))) return null;

  const shouldShow = (!compact && (isRemoteActive || isMultiHost || hasSyncWarnings)) || (isDegraded && !quiet);
  if (!shouldShow) return null;

  const isLocalDisplay = Boolean(displaySource?.local);
  const isRemoteDisplay = Boolean(displaySource && !displaySource.local);
  const showSeparateState = !preparing && phase !== "no_host" && (isRemoteActive || !!displaySource) && isDegraded;
  const calmSuffix =
    !compact && !showSeparateState && !preparing && phase !== "no_host"
      ? pendingOutboxCount > 0
        ? t("conn.outboxPendingBadge", { count: pendingOutboxCount })
        : isWeakNet
          ? t(lowBandwidthMode === "on" && linkQuality?.grade !== "poor" ? "conn.saverTag" : "conn.weakTag")
          : null
      : null;
  return (
    <button
      type="button"
      className={`host-chip conn-tag is-interactive${isDegraded ? " is-degraded" : ""}${isWeakNet ? " is-weak" : ""}`}
      data-conn={dotState}
      data-phase={phase}
      data-quality={phase === "live" ? linkQuality?.grade : undefined}
      data-weak={isWeakNet ? "true" : undefined}
      data-local={isLocalDisplay ? "true" : undefined}
      data-remote={isRemoteDisplay ? "true" : undefined}
      data-route={connectionPath(displaySource) ?? undefined}
      inert={inert}
      aria-haspopup="dialog"
      aria-label={
        phase === "no_host"
          ? statusText
          : showSeparateState || quiet || (!displaySource && isDegraded)
            ? [displayName, statusText].join(" · ")
            : calmSuffix
              ? [displayName, calmSuffix].join(" · ")
              : displayName
      }
      data-tip={tipText}
      onClick={(e) => openConnectionPopover(api, e.currentTarget, { align: compact ? "start" : "end" })}
    >
      {isBusy && !preparing ? (
        <span className="spin" aria-hidden="true" />
      ) : (
        <span
          className="host-chip-dot"
          data-conn={dotState}
          data-phase={phase}
          data-quality={phase === "live" ? linkQuality?.grade : undefined}
          aria-hidden="true"
        />
      )}
      <span className="host-chip-name ell">
        {phase === "no_host" ? statusText : isRemoteActive || displaySource ? displayName : statusText}
      </span>
      {showSeparateState ? (
        <>
          <span className="host-chip-sep" aria-hidden="true">
            ·
          </span>
          <span className="host-chip-state">{statusText}</span>
        </>
      ) : calmSuffix ? (
        <>
          <span className="host-chip-sep" aria-hidden="true">
            ·
          </span>
          <span className={`host-chip-state${pendingOutboxCount > 0 ? " is-outbox" : " is-weak"}`}>{calmSuffix}</span>
        </>
      ) : null}
    </button>
  );
}

function ConnectionPopover({ close }: { close: () => void }) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const locale = useLocale();
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const connectionError = useHostTree((s) => s.connectionError);
  const labels = useHostLabels();
  const capacityByHost = useHostTree((s) => s.capacityByHost);
  const localCapacity = useHostTree((s) => s.capacity);
  const agents = useStableAgents();
  const showTips = useUi((s) => s.prefs.showConnectionTips);
  const lowBandwidthMode = useUi((s) => s.prefs.lowBandwidthMode);
  const outboxByAgent = useAllOutboxMessages();
  const outboxAnswersByAgent = useAllOutboxAnswers();
  const overview = useConnectionOverview();
  const { phase, hostSources, isRemoteOnly, online, localCtrl, syncWarnings, fleetSummary } = overview;

  const pendingOutboxItems = useMemo(() => {
    const titleByAgent = new Map(agents.map((a) => [a.id, a.title || a.id]));
    const items: {
      id: string;
      agentId: string;
      agentTitle: string;
      preview: string;
      check?: OutboxAnswer;
      status: "queued" | "sending" | "failed" | "checking" | "unconfirmed";
      queuedAt: number;
    }[] = [];
    for (const [agentId, list] of Object.entries(outboxByAgent)) {
      const agentTitle = titleByAgent.get(agentId) ?? agentId;
      const scope = answerScope(api.host, agentId);
      for (const msg of list) {
        if (msg.scopeKey && msg.scopeKey !== scope) continue;
        items.push({
          id: `msg:${msg.id}`,
          agentId,
          agentTitle,
          preview: msg.text.trim() || "—",
          status: msg.status,
          queuedAt: msg.queuedAt,
        });
      }
    }
    for (const [agentId, list] of Object.entries(outboxAnswersByAgent)) {
      const agentTitle = titleByAgent.get(agentId) ?? agentId;
      const scope = answerScope(api.host, agentId);
      for (const ans of list) {
        if (ans.scopeKey && ans.scopeKey !== scope) continue;
        const manual = !!api.platform.desktop?.windows && (!ans.scopeKey || ans.receiptOnly);
        items.push({
          id: `ans:${ans.id}`,
          agentId,
          agentTitle,
          ...(manual ? { check: ans } : {}),
          preview: manual ? t("queue.checkReceipt") : ans.summaryLabel || "—",
          status: manual ? (ans.status === "sending" ? "checking" : "unconfirmed") : ans.status,
          queuedAt: ans.queuedAt,
        });
      }
    }
    items.sort((a, b) => a.queuedAt - b.queuedAt);
    return items;
  }, [agents, api.host, api.platform.desktop?.windows, outboxAnswersByAgent, outboxByAgent, t]);
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ key: string; message: string } | null>(null);
  const latchedGuideRef = useRef<{ phase: ConnectionPhase; guidance: ConnectionGuidance } | null>(null);
  const canPairRemote = Boolean(api.platform.remoteHosts);
  const canScanQr = typeof api.platform.device?.scanQrCode === "function";
  const localHostId = host?.id ?? null;

  const cloudName = useCloudHostName(cloudAcct.hosts, hostSources);
  const actionableCloudHosts = useMemo(() => {
    if (!cloudUser || !api.platform.remoteHosts?.pairCloudHost) return [];
    const byId = new Map((hostSources ?? []).map((s) => [s.host?.id ?? s.key, s]));
    return cloudAcct.hosts.filter((entry) => {
      if (entry.hostId === localHostId) return false;
      const existing = byId.get(entry.hostId);
      return !existing || existing.connection === "unauthorized";
    });
  }, [api.platform.remoteHosts?.pairCloudHost, cloudAcct.hosts, cloudUser, hostSources, localHostId]);

  const runCloudQuickConnect = async (entry: CloudHostDirectoryEntry) => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost || busyKey) return;
    setBusyKey(`cloud:${entry.hostId}`);
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry);
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        close();
        openCloudSignInDialog(api);
        return;
      }
      await pairCloudHost(entry, fresh.accessToken, getDefaultDeviceName(env.os, env.formFactor));
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: cloudName(entry) }), { kind: "ok" });
      close();
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  useEffect(() => {
    if (localCtrl.supported && !localCtrl.localLive) {
      localCtrl.refreshStatus(true);
    }
    void api.host.directory?.refreshCapacity?.(undefined, undefined, { minIntervalMs: 30_000 }).catch(() => {});
  }, [api.host.directory, localCtrl.localLive, localCtrl.refreshStatus, localCtrl.supported]);

  const runConnectionAction = async (token: string, key: string, perform: () => Promise<void>, failure?: string) => {
    if (busyKey || localCtrl.starting) return;
    setBusyKey(token);
    setActionError(null);
    try {
      await perform();
    } catch (error) {
      setActionError({ key, message: failure ?? formatUserError(error, t) });
    } finally {
      setBusyKey(null);
    }
  };

  const runRecheck = (key?: string) =>
    runConnectionAction(key ?? "__all__", key ?? "__all__", () => overview.retry(key));
  const runConnectHost = (key: string, enabled: boolean) =>
    runConnectionAction(key, key, async () => api.host.directory?.connect(key, enabled));
  const runConnectPausedAll = () => runConnectionAction("__connect_all__", "__all__", overview.connectPausedHosts);
  const runSetMode = (key: string, mode: HostSourceSummary["mode"]) =>
    runConnectionAction(
      `mode:${key}:${mode}`,
      key,
      async () => api.host.directory?.setMode(key, mode),
      t("conn.switchFailed"),
    );
  const runRetryDirect = (key: string) =>
    runConnectionAction(`direct:${key}`, key, async () => api.host.directory?.retryDirect?.(key));

  const runForgetHost = async (key: string, name: string) => {
    const directory = api.host.directory;
    if (!directory || busyKey || localCtrl.starting) return;
    const { confirmForgetHost } = await import("../settings/host/HostConnections.tsx");
    if (!(await confirmForgetHost(api, name))) return;
    setBusyKey(`forget:${key}`);
    try {
      await directory.remove(key);
      api.overlays.toast(t("host.forgotten", { name }), { kind: "ok" });
    } catch (error) {
      api.overlays.toast(formatUserError(error, t), { kind: "err" });
    } finally {
      setBusyKey(null);
    }
  };

  const openPair = (opts?: { repairHostKey?: string; repairHostName?: string }) => {
    close();
    void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api, opts));
  };

  const openHostDetail = (hostKey?: string) => {
    close();
    api.openSettings("host", hostKey ?? null);
  };

  const openGuide = () => {
    close();
    api.openOnboarding("connect");
  };

  const guidance = buildConnectionGuidance(overview, api.platform.kind, canPairRemote, t);
  const lowBandwidthPreference = (
    <fieldset className="conn-pop-bw" aria-label={t("conn.lowBandwidth")}>
      <span className="conn-pop-bw-lbl">
        <Icon name="bolt" cls="xs" />
        <span>{t("conn.lowBandwidth")}</span>
      </span>
      <div className="conn-pop-bw-seg">
        {(["auto", "on", "off"] as const).map((bwMode: LowBandwidthMode) => {
          const active = lowBandwidthMode === bwMode;
          return (
            <button
              key={bwMode}
              type="button"
              className={`conn-pop-mode-pill${active ? " is-active" : ""}`}
              aria-pressed={active}
              onClick={() =>
                api.ui.getState().set((s) => ({
                  prefs: { ...s.prefs, lowBandwidthMode: bwMode },
                }))
              }
            >
              {t(`conn.lowBandwidth.${bwMode}`)}
            </button>
          );
        })}
      </div>
      {lowBandwidthMode === "on" ||
      (lowBandwidthMode === "auto" &&
        overview.displaySource?.connection === "live" &&
        overview.linkQuality?.constrained &&
        overview.linkQuality.reason !== "relay_metered") ? (
        <small role="status" className="conn-bw-hint">
          {t("conn.saverLimited")}
        </small>
      ) : null}
    </fieldset>
  );

  const tipsPreference = (
    <label className="mi conn-pop-pref">
      <Icon name="info" cls="sm" />
      <span className="grow">{t("conn.showTips")}</span>
      <button
        type="button"
        className="switch"
        role="switch"
        aria-label={t("conn.showTips")}
        aria-checked={showTips}
        onClick={() =>
          api.ui.getState().set((s) => ({
            prefs: { ...s.prefs, showConnectionTips: !s.prefs.showConnectionTips },
          }))
        }
      />
    </label>
  );

  if (phase === "no_host") {
    return (
      <div className="conn-pop-body" data-phase="no_host">
        <div className="conn-pop-head">
          <b>{t("host.connections")}</b>
        </div>
        <div className="conn-pop-empty">
          <span className="conn-pop-empty-ic" aria-hidden="true">
            <Icon name="server" cls="sm" />
          </span>
          <div className="conn-pop-empty-copy">
            <b>{guidance?.title ?? t("conn.guide.noHostTitle")}</b>
            <small>{guidance?.body ?? t("conn.guide.noHostBody")}</small>
          </div>
        </div>
        {actionableCloudHosts.length > 0 ? (
          <div className="conn-pop-cloud-list">
            <div className="conn-pop-cloud-lbl">
              <Icon name="bolt" cls="xs" />
              <span>{t("cloudAccount.availableToConnect")}</span>
            </div>
            {actionableCloudHosts.slice(0, 4).map((entry) => (
              <button
                key={entry.hostId}
                type="button"
                className="mi conn-pop-cloud-row"
                disabled={busyKey !== null}
                onClick={() => void runCloudQuickConnect(entry)}
              >
                <span
                  className={`rm-acct-dot ${entry.online && hasCloudRoute(entry) ? "is-online" : ""}`}
                  aria-hidden="true"
                />
                <span className="grow ell">{cloudName(entry)}</span>
                <span className="r">
                  {busyKey === `cloud:${entry.hostId}`
                    ? t(hasCloudRoute(entry) ? "cloudAccount.hostConnecting" : "cloudAccount.checkingHost")
                    : !hasCloudRoute(entry)
                      ? t("cloudAccount.checkHost")
                      : t("cloudAccount.hostConnect")}
                </span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="conn-pop-quick">
          {!cloudUser && canPairRemote && (!cloudAcct.hostStatus || cloudAcct.hostStatus.enabled) ? (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                close();
                openCloudSignInDialog(api);
              }}
            >
              <Icon name="user" cls="xs" />
              <span>{t("cloudAccount.signInCta")}</span>
            </button>
          ) : null}
          {canPairRemote ? (
            <button type="button" className={`btn sm${cloudUser ? " primary" : ""}`} onClick={() => openPair()}>
              <Icon name={canScanQr ? "camera" : "plus"} cls="xs" />
              <span>{t(canScanQr ? "qr.scan" : "host.addRemote")}</span>
            </button>
          ) : null}
          <button type="button" className="btn sm ghost" onClick={openGuide}>
            <Icon name="sparkles" cls="xs" />
            <span>{t("conn.openGuide")}</span>
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => {
              close();
              openExternalUrl(RAMULUS_URLS.githubReleases, api.platform);
            }}
          >
            <Icon name="download" cls="xs" />
            <span>{t("remoteStart.downloadDesktop")}</span>
          </button>
          {api.platform.demoMode && !api.platform.demoMode.active ? (
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => {
                close();
                api.platform.demoMode?.enter();
              }}
            >
              <Icon name="play" cls="xs" />
              <span>{t("remoteStart.tryDemo")}</span>
            </button>
          ) : null}
        </div>
        <hr className="msep" />
        {tipsPreference}
        <button
          type="button"
          className="mi"
          onClick={() => {
            close();
            api.openSettings("host");
          }}
        >
          <Icon name="server" cls="sm" />
          <span className="grow ell">{t("set.host")}</span>
          <Icon name="chev" cls="xs" />
        </button>
      </div>
    );
  }

  const isLoopback = isLoopbackUrl(api.host.client.baseUrl);
  const rows: {
    key: string;
    local: boolean;
    enabled: boolean;
    name: string;
    status: HostDotState;
    path: RouteKind | "direct" | null;
    rttMs: number | null;
    subtitle: string;
    capacityMeta: string | null;
    routeChips: { kind: RouteKind; status: RouteChipStatus }[];
    canRetry: boolean;
    canConnect: boolean;
    source?: HostSourceSummary;
  }[] =
    hostSources && hostSources.length > 0
      ? hostSources.map((src) => {
          const hid = src.host?.id ?? src.key;
          const cap = capacityByHost?.[hid] ?? capacityByHost?.[src.key] ?? (src.local ? localCapacity : null) ?? null;
          const capacityMeta =
            cap && src.connection === "live"
              ? [
                  t("sb.hostLoad", { active: cap.slots.hostUsed }),
                  t("composer.exec.readyCount", { count: cap.executors.filter((e) => e.status === "ready").length }),
                  `${cap.platform.os}/${cap.platform.arch}`,
                ].join(" · ")
              : null;
          const status = sourceDotState(src, connection);
          const rowOfflineNet = !online && (!src.local || !isLoopback);
          const statusLabel =
            status === "live"
              ? t("conn.live")
              : !src.enabled
                ? t("conn.paused")
                : status === "unauthorized"
                  ? t("conn.authExpired")
                  : rowOfflineNet
                    ? t("conn.deviceOffline")
                    : phase === "unreachable" && (status === "reconnecting" || status === "connecting")
                      ? t("conn.unreachable")
                      : status === "connecting"
                        ? t("conn.connecting")
                        : status === "reconnecting"
                          ? t("conn.reconnecting")
                          : t("host.disconnected");
          const subtitle =
            status === "live" || !src.enabled || status === "unauthorized" || rowOfflineNet
              ? statusLabel
              : src.local && !overview.isRemoteDisplay && phase.startsWith("local_")
                ? overview.statusText
                : (connectionIssue(src.error, t, "popover") ?? statusLabel);
          return {
            key: src.key,
            local: src.local,
            enabled: src.enabled,
            name: labels.name(src) || (src.local ? t("host.localService") : src.key),
            status: rowOfflineNet && status !== "live" && status !== "unauthorized" ? "offline" : status,
            path: connectionPath(src),
            rttMs: typeof src.rttMs === "number" && Number.isFinite(src.rttMs) ? Math.round(src.rttMs) : null,
            subtitle,
            capacityMeta,
            routeChips:
              src.local || status === "unauthorized"
                ? []
                : summarizeRouteChips(
                    src.paths,
                    src.observations,
                    src.directState === "active" ? null : src.path,
                    status === "live",
                  ),
            canRetry: src.enabled && status !== "unauthorized",
            canConnect: !src.local && !src.enabled && Boolean(api.host.directory),
            source: src,
          };
        })
      : isRemoteOnly && (Array.isArray(hostSources) || !host)
        ? []
        : [
            {
              key: "local",
              local: true,
              enabled: true,
              name: host?.name || t("host.localService"),
              status: !online && !isLoopback && connection !== "live" ? "offline" : connection,
              path: null,
              rttMs: null,
              subtitle:
                phase === "connecting" || phase === "reconnecting" || phase === "unreachable"
                  ? (connectionIssue(connectionError, t, "popover") ?? overview.statusText)
                  : overview.statusText,
              canRetry: connection !== "unauthorized",
              capacityMeta:
                localCapacity && connection === "live"
                  ? [
                      t("sb.hostLoad", { active: localCapacity.slots.hostUsed }),
                      t("composer.exec.readyCount", {
                        count: localCapacity.executors.filter((e) => e.status === "ready").length,
                      }),
                      `${localCapacity.platform.os}/${localCapacity.platform.arch}`,
                    ].join(" · ")
                  : null,
              routeChips: [],
              canConnect: false,
            },
          ];

  const canQuickStart = localCtrl.canStart && phase !== "connecting" && phase !== "reconnecting";
  const startingLocal = localCtrl.starting || localCtrl.recovering;
  const startError = localCtrl.startError;
  const diagnostics = localCtrl.diagnostics;
  const recoveryOptions: LocalHostRecoveryOption[] =
    (phase === "local_blocked" || phase === "local_failed") && localCtrl.canRecover
      ? (diagnostics?.recoveryOptions ?? [])
      : [];
  const showHeaderRetry = rows.some((row) => row.canRetry);
  const isMultiHost = rows.length > 1;
  const isProtocolGuidance = Boolean(
    guidance && overview.rawError && /Host protocol decode failed|Unable to decode Host event/i.test(overview.rawError),
  );
  const wantsImmediateGuide = Boolean(
    guidance &&
      (showTips ||
        phase === "local_blocked" ||
        phase === "local_failed" ||
        phase === "local_stopped" ||
        isProtocolGuidance) &&
      phase !== "local_starting" &&
      (isProtocolGuidance || (phase !== "connecting" && phase !== "reconnecting")),
  );
  if (wantsImmediateGuide && guidance) {
    latchedGuideRef.current = { phase, guidance };
  } else if (
    phase === "live" ||
    phase === "local_starting" ||
    (!showTips &&
      !isProtocolGuidance &&
      phase !== "local_blocked" &&
      phase !== "local_failed" &&
      phase !== "local_stopped")
  ) {
    latchedGuideRef.current = null;
  }
  const holdingGuideDuringRetry = Boolean(
    !wantsImmediateGuide &&
      latchedGuideRef.current &&
      (phase === "connecting" || phase === "reconnecting" || busyKey !== null) &&
      (showTips ||
        latchedGuideRef.current.phase === "local_blocked" ||
        latchedGuideRef.current.phase === "local_failed" ||
        latchedGuideRef.current.phase === "local_stopped"),
  );
  const displayedGuidance = wantsImmediateGuide
    ? guidance
    : holdingGuideDuringRetry
      ? (latchedGuideRef.current?.guidance ?? null)
      : null;
  const displayedGuidePhase = wantsImmediateGuide
    ? phase
    : holdingGuideDuringRetry
      ? (latchedGuideRef.current?.phase ?? phase)
      : phase;
  const showGuidanceBox = Boolean(displayedGuidance);
  const anyRowLive = rows.some((row) => row.status === "live");
  const headerRetryPrimary =
    phase === "unreachable" || (holdingGuideDuringRetry && displayedGuidePhase === "unreachable");
  const showLocalToolRow = Boolean(
    localCtrl.supported &&
      !overview.isRemoteDisplay &&
      !localCtrl.localLive &&
      (phase === "local_failed" || phase === "local_blocked" || phase === "local_stopped" || phase === "unreachable") &&
      (localCtrl.canDiagnose || localCtrl.canRevealLog),
  );
  const totalSkippedCount = syncWarnings.reduce((sum, w) => sum + w.count, 0);

  const labelForRecovery = (opt: LocalHostRecoveryOption): string => {
    if (opt.strategy === "switch_port") {
      return opt.port ? t("host.diag.switchPort", { port: opt.port }) : t("host.diag.switchPortAuto");
    }
    if (opt.strategy === "takeover_port") {
      return t("host.diag.takeoverPort", { port: diagnostics?.port ?? 4317 });
    }
    return t("host.diag.resetAndStart");
  };

  const runRecovery = async (opt: LocalHostRecoveryOption) => {
    if (startingLocal) return;
    await localCtrl.recoverNow({
      strategy: opt.strategy,
      ...(opt.port !== undefined ? { port: opt.port } : {}),
      ...(opt.targetPid !== undefined ? { expectedPid: opt.targetPid } : {}),
    });
  };

  return (
    <div className="conn-pop-body" data-phase={phase}>
      <div className="conn-pop-head">
        <div className="conn-pop-head-title">
          <b>{t("host.connections")}</b>
          {isMultiHost ? (
            <span className="conn-pop-count num">
              {fleetSummary.online}/{fleetSummary.total}
            </span>
          ) : null}
        </div>
        {showHeaderRetry ? (
          <button
            type="button"
            className={`btn xs${headerRetryPrimary ? " primary" : " ghost"}`}
            disabled={busyKey !== null || startingLocal}
            aria-busy={busyKey === "__all__" || undefined}
            onClick={() => void runRecheck()}
          >
            {busyKey === "__all__" ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>
              {t(
                busyKey === "__all__"
                  ? phase === "live"
                    ? "peers.testing"
                    : "conn.retrying"
                  : phase === "live" && rows.some((row) => !row.local)
                    ? "host.detail.testAllRoutes"
                    : "common.retry",
              )}
            </span>
          </button>
        ) : null}
      </div>
      {actionError?.key === "__all__" ? (
        <span className="conn-pop-err" role="alert">
          {actionError.message}
        </span>
      ) : null}
      <div className="conn-pop-list">
        {rows.map((row) => {
          const rowRetrying = busyKey === row.key || (busyKey === "__all__" && row.canRetry && row.status !== "live");
          const liveRemote = row.status === "live" && !row.local && !!row.source;
          const missingLan = row.source ? missingLanRoute(row.source, t) : null;
          const remoteCard =
            !!api.host.directory &&
            !row.local &&
            row.enabled &&
            row.status !== "unauthorized" &&
            !!row.source &&
            (liveRemote || !isMultiHost);
          const actions = (
            <div className="conn-pop-row-acts">
              {row.status === "unauthorized" && !row.local && canPairRemote ? (
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={busyKey !== null || startingLocal}
                  onClick={() => openPair({ repairHostKey: row.key, repairHostName: row.name })}
                >
                  <Icon name="key" cls="xs" />
                  <span>{t("host.repairShort")}</span>
                </button>
              ) : row.canConnect ? (
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={busyKey !== null || startingLocal}
                  onClick={() => void runConnectHost(row.key, true)}
                >
                  {busyKey === row.key ? <span className="spin" /> : null}
                  <span>{t("host.connect")}</span>
                </button>
              ) : row.status === "live" ? (
                <>
                  {isMultiHost ? (
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={`${t("common.retry")} · ${row.name}`}
                      disabled={busyKey !== null || startingLocal}
                      onClick={() => void runRecheck(hostSources ? row.key : undefined)}
                    >
                      {busyKey === row.key ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                    </button>
                  ) : null}
                  {!row.local && api.host.directory ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={busyKey !== null || startingLocal}
                      onClick={() => void runConnectHost(row.key, false)}
                    >
                      <span>{t("host.disconnect")}</span>
                    </button>
                  ) : null}
                </>
              ) : row.canRetry && isMultiHost ? (
                <button
                  type="button"
                  className="ibtn sm"
                  aria-label={`${t("common.retry")} · ${row.name}`}
                  disabled={busyKey !== null || startingLocal}
                  onClick={() => void runRecheck(hostSources ? row.key : undefined)}
                >
                  {busyKey === row.key ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                </button>
              ) : null}
              {!row.local && api.host.directory ? (
                <button
                  type="button"
                  className={remoteCard ? "btn xs ghost conn-pop-forget" : "ibtn sm conn-pop-forget"}
                  aria-label={t("host.forgetNamed", { name: row.name })}
                  data-tip={t("host.forgetNamed", { name: row.name })}
                  disabled={busyKey !== null || startingLocal}
                  onClick={() => void runForgetHost(row.key, row.name)}
                >
                  {busyKey === `forget:${row.key}` ? <span className="spin" /> : <Icon name="trash" cls="xs" />}
                  {remoteCard ? t("host.forget") : null}
                </button>
              ) : null}
            </div>
          );
          const isRowActive = isMultiHost && overview.activeSource?.key === row.key;
          return (
            <div
              key={row.key}
              className="conn-pop-row"
              data-remote-card={remoteCard || liveRemote || undefined}
              data-conn={row.status}
              data-active={isRowActive ? "true" : undefined}
              data-retrying={rowRetrying ? "true" : undefined}
            >
              <button
                type="button"
                className="conn-pop-row-main"
                onClick={() => openHostDetail(row.local ? undefined : row.key)}
              >
                {liveRemote ? null : rowRetrying ? (
                  <span className="spin conn-pop-row-spin" aria-hidden="true" />
                ) : (
                  <span
                    className="host-chip-dot"
                    data-conn={row.status}
                    data-phase={row.local ? phase : undefined}
                    aria-hidden="true"
                  />
                )}
                <span className="conn-pop-title">
                  <b className="ell">{row.name}</b>
                  {liveRemote ? (
                    <span className="conn-live-path">
                      <span className="host-chip-dot" data-conn="live" aria-hidden="true" />
                      {row.subtitle}
                      {row.path ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="host-chip-route" data-route={row.path}>
                            {t(routeLabelKey(row.path))}
                          </span>
                        </>
                      ) : null}
                    </span>
                  ) : row.status === "live" && row.rttMs !== null ? (
                    <span className="host-chip-rtt num" data-quality={rttQuality(row.rttMs)}>
                      {row.rttMs}ms
                    </span>
                  ) : null}
                </span>
                {!row.local &&
                row.status === "live" &&
                (row.source?.linkQuality?.grade === "poor" ||
                  row.source?.linkQuality?.grade === "degraded" ||
                  lowBandwidthMode === "on") ? (
                  <span
                    className="conn-pop-quality-pill"
                    data-quality={row.source?.linkQuality?.grade ?? (lowBandwidthMode === "on" ? "degraded" : "good")}
                  >
                    {row.source?.linkQuality?.grade === "poor" || row.source?.linkQuality?.grade === "degraded"
                      ? t(`conn.quality.${row.source.linkQuality.grade}`)
                      : t("conn.saverTag")}
                  </span>
                ) : null}
                {remoteCard ? <Icon name="chev" cls="xs" /> : null}
              </button>
              {!remoteCard ? actions : null}
              <div className="conn-pop-copy">
                {liveRemote && row.source ? (
                  <>
                    <ConnectionMetrics source={row.source} />
                    <DirectStatus
                      retrying={busyKey === `direct:${row.key}`}
                      source={row.source}
                      disabled={busyKey !== null || startingLocal}
                      retry={api.host.directory?.retryDirect ? () => void runRetryDirect(row.key) : undefined}
                    />
                  </>
                ) : (
                  <small>
                    {!row.local &&
                    row.enabled &&
                    row.path &&
                    (row.status === "reconnecting" || row.status === "connecting") ? (
                      <>
                        <span className="host-chip-route" data-route={row.path}>
                          {t(routeLabelKey(row.path))}
                        </span>{" "}
                        ·{" "}
                      </>
                    ) : null}
                    {row.capacityMeta ? `${row.subtitle} · ${row.capacityMeta}` : row.subtitle}
                  </small>
                )}
                {remoteCard && !liveRemote && row.source?.lastSyncedAt ? (
                  <span className="conn-last-active">
                    {t("browserSessions.lastSeen", {
                      time: formatTime(row.source.lastSyncedAt, locale, {
                        hour: "numeric",
                        minute: "2-digit",
                        second: "2-digit",
                      }),
                    })}
                  </span>
                ) : null}
                {!row.local && row.source && (remoteCard || row.source.paths.length > 1) && api.host.directory ? (
                  <Disclosure
                    variant="pill"
                    className="conn-pop-route-disc"
                    summary={t(row.source.paths.length > 1 ? "conn.switchRoute" : "host.detail.routesSection")}
                    trailing={
                      row.source.paths.length > 1
                        ? t(row.source.mode === "auto" ? "host.path.auto" : routeLabelKey(row.source.mode))
                        : undefined
                    }
                  >
                    {row.source.paths.length > 1 ? (
                      <div className="conn-pop-route-modes">
                        {(["auto", ...row.source.paths] as HostSourceSummary["mode"][]).map((mode) => {
                          const activeMode = row.source?.mode === mode;
                          const obs = row.source?.observations.find((o) => o.kind === mode);
                          const activePath = liveRemote && row.path === mode;
                          const testing = busyKey === `mode:${row.key}:${mode}`;
                          return (
                            <button
                              key={mode}
                              type="button"
                              className={`conn-pop-mode-pill${activeMode ? " is-active" : ""}`}
                              aria-pressed={activeMode}
                              data-in-use={activePath || undefined}
                              aria-busy={testing || undefined}
                              disabled={busyKey !== null || startingLocal}
                              onClick={() => void runSetMode(row.key, mode)}
                            >
                              <span>{mode === "auto" ? t("host.path.auto") : t(routeLabelKey(mode))}</span>
                              {mode !== "auto" ? (
                                <small>
                                  {activePath
                                    ? t("host.detail.routeActiveBadge")
                                    : obs?.localNetworkDenied
                                      ? t("sysPerm.status.denied")
                                      : obs?.status === "reachable" && obs.rttMs != null
                                        ? `${formatNumber(Math.round(obs.rttMs), locale)}ms`
                                        : t(routeStatusLabelKey(obs?.status ?? "untested"))}
                                </small>
                              ) : null}
                              {testing ? <span className="spin" /> : activeMode ? <Icon name="check" cls="xs" /> : null}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    {missingLan ? (
                      <small className="conn-capacity">
                        {t("host.path.lan")} · {missingLan.status}
                        <br />
                        {missingLan.hint}
                      </small>
                    ) : null}
                    {liveRemote && row.capacityMeta ? (
                      <small className="conn-capacity">{row.capacityMeta}</small>
                    ) : null}
                    {remoteCard ? actions : null}
                  </Disclosure>
                ) : null}
                {actionError?.key === row.key ? (
                  <span className="conn-pop-err" role="alert">
                    {actionError.message}
                  </span>
                ) : null}
                {!row.local && row.status !== "live" && row.routeChips.length > 0 ? (
                  <div className="conn-pop-routes">
                    {row.routeChips.map((chip) => (
                      <span key={chip.kind} className="conn-pop-route-pill" data-status={chip.status}>
                        <span className="conn-pop-route-dot" aria-hidden="true" />
                        <span>{t(routeLabelKey(chip.kind))}</span>
                        <span className="conn-pop-route-sep" aria-hidden="true">
                          ·
                        </span>
                        <span>{t(routeStatusLabelKey(chip.status))}</span>
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {showTips &&
      api.platform.kind === "web" &&
      env.formFactor === "desktop" &&
      overview.activeSource?.path === "relay" &&
      overview.activeSource.directState !== "active" &&
      phase === "live" ? (
        <div className="conn-pop-relay-tip" role="note">
          <Icon name="info" cls="xs" />
          <span>{t("conn.relayWebTip")}</span>
        </div>
      ) : null}
      {actionableCloudHosts.length > 0 ? (
        <div className="conn-pop-cloud-list">
          <div className="conn-pop-cloud-lbl">
            <Icon name="bolt" cls="xs" />
            <span>{t("cloudAccount.availableToConnect")}</span>
          </div>
          {actionableCloudHosts.slice(0, 3).map((entry) => {
            const isRepair = (hostSources ?? []).some(
              (s) => (s.host?.id ?? s.key) === entry.hostId && s.connection === "unauthorized",
            );
            return (
              <button
                key={entry.hostId}
                type="button"
                className="mi conn-pop-cloud-row"
                disabled={busyKey !== null || startingLocal}
                onClick={() => void runCloudQuickConnect(entry)}
              >
                <span
                  className={`rm-acct-dot ${entry.online && hasCloudRoute(entry) ? "is-online" : ""}`}
                  aria-hidden="true"
                />
                <span className="grow ell">{cloudName(entry)}</span>
                <span className="r">
                  {busyKey === `cloud:${entry.hostId}`
                    ? t(hasCloudRoute(entry) ? "cloudAccount.hostConnecting" : "cloudAccount.checkingHost")
                    : !hasCloudRoute(entry)
                      ? t("cloudAccount.checkHost")
                      : isRepair
                        ? t("cloudAccount.hostRepairCta")
                        : t("cloudAccount.hostConnect")}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}
      {showGuidanceBox && displayedGuidance ? (
        <div
          className="conn-pop-guide"
          data-phase={displayedGuidePhase}
          data-retrying={holdingGuideDuringRetry ? "true" : undefined}
          role="status"
        >
          <Icon name="info" cls="xs" />
          <div className="conn-pop-guide-copy">
            <span>{displayedGuidance.body}</span>
            {displayedGuidance.note ? <small>{displayedGuidance.note}</small> : null}
          </div>
        </div>
      ) : null}
      {syncWarnings.length > 0 ? (
        <div
          className="conn-pop-guide"
          data-phase="sync_warn"
          data-secondary={showGuidanceBox ? "true" : undefined}
          role="status"
        >
          <Icon name="info" cls="xs" />
          <div className="conn-pop-guide-copy">
            <span>
              {t(anyRowLive ? "conn.syncWarn.summary" : "conn.syncWarn.summaryOffline", { count: totalSkippedCount })}
            </span>
            <small>{t(anyRowLive ? "conn.syncWarn.hint" : "conn.syncWarn.hintOffline")}</small>
            <Disclosure variant="pill" summary={t("conn.syncWarn.details")} className="conn-pop-sync-details">
              <div className="conn-pop-sync-list">
                {syncWarnings.slice(0, 6).map((w) => (
                  <div key={w.id} className="conn-pop-sync-item mono">
                    {w.slice}
                    {w.path && w.path !== "(root)" ? `.${w.path}` : ""}
                    {w.count > 1 ? ` (×${w.count})` : ""} — {w.message}
                  </div>
                ))}
              </div>
            </Disclosure>
            <div className="conn-pop-sync-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  close();
                  api.openSettings("system");
                }}
              >
                <Icon name="wrench" cls="xs" />
                <span>{t("conn.syncWarn.openDoctor")}</span>
              </button>
              {api.host.dismissSyncWarnings ? (
                <button type="button" className="btn xs ghost" onClick={() => api.host.dismissSyncWarnings?.()}>
                  <span>{t("conn.syncWarn.dismiss")}</span>
                </button>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {localCtrl.localLive &&
      diagnostics &&
      diagnostics.autoFallbackFromPort != null &&
      diagnostics.autoFallbackFromPort !== diagnostics.port ? (
        <div className="conn-pop-guide" data-phase="live" role="status">
          <Icon name="info" cls="xs" />
          <div className="conn-pop-guide-copy">
            <span>
              {t("host.diag.autoFallbackBanner", {
                from: diagnostics.autoFallbackFromPort,
                port: diagnostics.port,
              })}
            </span>
          </div>
        </div>
      ) : null}
      {phase === "local_blocked" || (phase === "local_failed" && recoveryOptions.length > 0) ? (
        <div className={`conn-pop-quick${recoveryOptions.length > 1 ? " is-stack" : ""}`}>
          {recoveryOptions.map((opt) => (
            <button
              key={`${opt.strategy}:${opt.port ?? opt.targetPid ?? "default"}`}
              type="button"
              className={`btn sm${opt.recommended ? " primary" : ""}`}
              disabled={startingLocal || localCtrl.diagnosing}
              aria-busy={localCtrl.recovering || undefined}
              onClick={() => void runRecovery(opt)}
            >
              {localCtrl.recovering ? (
                <span className="spin" />
              ) : (
                <Icon
                  name={opt.strategy === "switch_port" ? "play" : opt.strategy === "takeover_port" ? "shield" : "reset"}
                  cls="xs"
                />
              )}
              <span>{localCtrl.recovering ? t("host.diag.recovering") : labelForRecovery(opt)}</span>
            </button>
          ))}
          {recoveryOptions.length === 0 && localCtrl.canDiagnose ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={localCtrl.diagnosing || startingLocal}
              onClick={() => void localCtrl.diagnoseNow()}
            >
              {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="xs" />}
              <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.recheck")}</span>
            </button>
          ) : null}
        </div>
      ) : canQuickStart ? (
        <div className="conn-pop-quick">
          <button
            type="button"
            className="btn sm primary"
            disabled={startingLocal}
            aria-busy={startingLocal || undefined}
            onClick={() => void localCtrl.startNow()}
          >
            {startingLocal ? <span className="spin" /> : <Icon name="play" cls="xs" />}
            <span>
              {t(
                startingLocal
                  ? "host.quickStarting"
                  : phase === "local_failed"
                    ? "host.diag.restartHost"
                    : "host.quickStart",
              )}
            </span>
          </button>
        </div>
      ) : phase === "all_paused" && api.host.directory ? (
        <div className="conn-pop-quick">
          <button
            type="button"
            className="btn sm primary"
            disabled={busyKey !== null}
            onClick={() => void runConnectPausedAll()}
          >
            {busyKey === "__connect_all__" ? <span className="spin" /> : <Icon name="play" cls="xs" />}
            <span>{t("conn.connectNow")}</span>
          </button>
        </div>
      ) : phase === "unauthorized" && canPairRemote ? (
        <div className="conn-pop-quick">
          <button
            type="button"
            className="btn sm primary"
            onClick={() =>
              openPair(
                overview.displaySource && !overview.displaySource.local
                  ? { repairHostKey: overview.displaySource.key, repairHostName: overview.displayName }
                  : undefined,
              )
            }
          >
            <Icon name={canScanQr ? "camera" : "key"} cls="xs" />
            <span>{t("conn.repairHost")}</span>
          </button>
        </div>
      ) : null}
      {showLocalToolRow ? (
        <div className="conn-pop-tools">
          {localCtrl.canDiagnose ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={localCtrl.diagnosing || startingLocal}
              onClick={() => void localCtrl.diagnoseNow()}
            >
              {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="xs" />}
              <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.troubleshoot")}</span>
            </button>
          ) : null}
          {localCtrl.canRevealLog ? (
            <button type="button" className="btn xs ghost" onClick={() => void localCtrl.revealLog()}>
              <Icon name="folder" cls="xs" />
              <span>{t("host.diag.openLogFolder")}</span>
            </button>
          ) : null}
          {phase === "local_failed" || phase === "local_blocked" || phase === "unreachable" ? (
            <button type="button" className="btn xs ghost" onClick={() => void localCtrl.copyDiagnosticSummary()}>
              <Icon name="copy" cls="xs" />
              <span>{t("host.diag.copyReport")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
      {startError ? (
        <div className="conn-pop-err" role="alert">
          {startError}
        </div>
      ) : null}
      {pendingOutboxItems.length > 0 ? (
        <section className="conn-pop-outbox" aria-label={t("conn.outboxTitle", { count: pendingOutboxItems.length })}>
          <div className="conn-pop-outbox-head">
            <Icon name="clock" cls="xs" />
            <span>{t("conn.outboxTitle", { count: pendingOutboxItems.length })}</span>
          </div>
          <div className="conn-pop-outbox-list">
            {pendingOutboxItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="conn-pop-outbox-row"
                title={t(item.check ? "queue.checkReceipt" : "conn.outboxOpenAgent")}
                disabled={!!item.check && item.status === "checking"}
                onClick={() => {
                  if (item.check) {
                    const missing = t("host.receiptNotFound");
                    void checkAnswerReceipt(api.host, item.check, missing).then((result) => {
                      if (result !== true)
                        api.overlays.toast(result === "rejected" ? t("companion.outbox.rejected") : missing, {
                          kind: "info",
                        });
                    });
                    return;
                  }
                  close();
                  api.openTab(agentKey(item.agentId), { dest: "workbench" });
                }}
              >
                <span className="conn-pop-outbox-copy">
                  <b className="ell">{item.agentTitle}</b>
                  <small className="ell">{item.preview}</small>
                </span>
                <span className={`outbox-state is-${item.status}`}>
                  {t(
                    item.status === "unconfirmed"
                      ? "turn.unknownBadge"
                      : item.status === "checking"
                        ? "composer.checkingSend"
                        : item.status === "sending"
                          ? "outbox.statusSending"
                          : item.status === "failed"
                            ? "outbox.statusFailed"
                            : "outbox.statusQueued",
                  )}
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
      <hr className="msep" />
      {rows.some((row) => !row.local) ? lowBandwidthPreference : null}
      {tipsPreference}
      {canPairRemote && phase !== "unauthorized" ? (
        <button type="button" className="mi" onClick={() => openPair()}>
          <Icon name={canScanQr ? "camera" : "plus"} cls="sm" />
          <span className="grow ell">{t("host.addRemote")}</span>
          <Icon name="chev" cls="xs" />
        </button>
      ) : null}
      {guidance?.showGuideLink ? (
        <button type="button" className="mi" onClick={openGuide}>
          <Icon name="sparkles" cls="sm" />
          <span className="grow ell">{t("conn.openGuide")}</span>
          <Icon name="chev" cls="xs" />
        </button>
      ) : null}
      <button
        type="button"
        className="mi"
        onClick={() => {
          close();
          api.openSettings("host");
        }}
      >
        <Icon name="server" cls="sm" />
        <span className="grow ell">{t("set.host")}</span>
        <Icon name="chev" cls="xs" />
      </button>
    </div>
  );
}

/**
 * Reserve the floating recovery banner for confirmed service issues. An
 * inconclusive observation belongs in the Host control while reading.
 */
export function LocalHostRecoveryBanner() {
  const api = useShell();
  const t = useT();
  const overview = useConnectionOverview();
  const { phase, localCtrl, hasCachedContent } = overview;
  const hasStageContent = useUi((s) =>
    api.dests[s.dest].Single ? true : panes(api.group(s).root).some((p) => p.tabs.length > 0),
  );
  const hasTabStrip = useUi(
    (s) => !api.dests[s.dest].Single && panes(api.group(s).root).some((p) => p.tabs.length > 0),
  );
  const [dismissedSig, setDismissedSig] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  const incidentSig = `${phase}:${localCtrl.status?.operation?.id ?? ""}:${localCtrl.diagnostics?.issue ?? ""}:${localCtrl.status?.autoUpgrade?.failedRevision ?? ""}:${localCtrl.status?.state ?? ""}`;

  useEffect(() => {
    if (localCtrl.localLive) {
      setDismissedSig(null);
    }
  }, [localCtrl.localLive]);

  const applicable =
    localCtrl.supported &&
    !overview.isRemoteDisplay &&
    !localCtrl.localLive &&
    (hasStageContent || overview.fleetSummary.online > 0);

  const issue = localCtrl.diagnostics?.issue;
  const uncertain =
    localCtrl.status?.state === "unconfirmed" &&
    (!issue || issue === "none" || issue === "unresponsive" || issue === "stale_lock");
  const phaseShouldShow =
    phase === "local_failed" ||
    (phase === "local_blocked" && !(uncertain && hasCachedContent && !localCtrl.hasFailure)) ||
    (phase === "unreachable" && !hasCachedContent) ||
    (phase === "local_stopped" && localCtrl.status?.startup === "suppressed");
  const storageIssue = localCtrl.status?.operation?.steps.some((step) => step.failure);
  const visible = applicable && phaseShouldShow && dismissedSig !== incidentSig && !(storageIssue && hasCachedContent);
  if (!visible) return null;

  const diag = localCtrl.diagnostics;
  const occupantLine = localCtrl.describeOccupant();
  const statusLine = localCtrl.describeStatus(overview.rawError);
  const busy = localCtrl.starting || localCtrl.recovering || localCtrl.diagnosing || retrying;
  const recoveryOptions: LocalHostRecoveryOption[] =
    (phase === "local_blocked" || phase === "local_failed") && localCtrl.canRecover
      ? (diag?.recoveryOptions ?? [])
      : [];
  const recentLogs = diag?.recentLogs ?? [];

  const title =
    phase === "local_blocked"
      ? t("host.diag.stageBlockedTitle")
      : phase === "local_failed"
        ? localCtrl.isRuntimeMissing
          ? t("host.diag.stageRuntimeMissingTitle")
          : localCtrl.status?.operation?.outcome === "failed"
            ? t("host.diag.stageFailedTitle")
            : t("host.diag.stageCrashedTitle")
        : phase === "unreachable"
          ? t("host.diag.bannerUnreachableTitle")
          : t("host.diag.stageStoppedTitle");

  const labelForRecovery = (opt: LocalHostRecoveryOption): string => {
    if (opt.strategy === "switch_port") {
      return opt.port ? t("host.diag.switchPort", { port: opt.port }) : t("host.diag.switchPortAuto");
    }
    if (opt.strategy === "takeover_port") {
      return t("host.diag.takeoverPort", { port: diag?.port ?? 4317 });
    }
    return t("host.diag.resetAndStart");
  };

  const runRetry = async () => {
    if (busy) return;
    setRetrying(true);
    try {
      await overview.retry();
    } finally {
      setRetrying(false);
    }
  };

  const showUtils =
    phase === "local_failed" || phase === "local_blocked" || phase === "unreachable" || localCtrl.isRuntimeMissing;

  return (
    <section
      className="local-host-banner"
      data-phase={phase}
      data-offset={hasTabStrip ? "tabs" : undefined}
      role={phase === "local_failed" || phase === "local_blocked" ? "alert" : "status"}
      aria-live="polite"
      aria-label={title}
    >
      <span className="local-host-banner-ic" aria-hidden="true">
        {localCtrl.recovering ? (
          <span className="spin" />
        ) : (
          <Icon name={phase === "local_blocked" ? "wrench" : "server"} cls="sm" />
        )}
      </span>
      <div className="local-host-banner-body">
        <div className="local-host-banner-head">
          <b>{title}</b>
          <button
            type="button"
            className="ibtn sm local-host-banner-close"
            aria-label={t("common.close")}
            onClick={() => setDismissedSig(incidentSig)}
          >
            <Icon name="x" cls="xs" />
          </button>
        </div>
        <p className="local-host-banner-desc">{occupantLine ? `${statusLine} · ${occupantLine}` : statusLine}</p>
        {hasCachedContent ? <p className="local-host-banner-note">{t("conn.guide.cachedNote")}</p> : null}
        <div className="local-host-banner-acts">
          {recoveryOptions.length > 0 ? (
            recoveryOptions.map((opt) => (
              <button
                key={`${opt.strategy}:${opt.port ?? opt.targetPid ?? "default"}`}
                type="button"
                className={`btn sm${opt.recommended ? " primary" : ""}`}
                disabled={busy}
                aria-busy={localCtrl.recovering || undefined}
                onClick={() =>
                  void localCtrl.recoverNow({
                    strategy: opt.strategy,
                    ...(opt.port !== undefined ? { port: opt.port } : {}),
                    ...(opt.targetPid !== undefined ? { expectedPid: opt.targetPid } : {}),
                  })
                }
              >
                {localCtrl.recovering ? (
                  <span className="spin" />
                ) : (
                  <Icon
                    name={
                      opt.strategy === "switch_port" ? "play" : opt.strategy === "takeover_port" ? "shield" : "reset"
                    }
                    cls="xs"
                  />
                )}
                <span>{localCtrl.recovering ? t("host.diag.recovering") : labelForRecovery(opt)}</span>
              </button>
            ))
          ) : localCtrl.canStart ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busy}
              aria-busy={localCtrl.starting || undefined}
              onClick={() => void localCtrl.startNow()}
            >
              {localCtrl.starting ? <span className="spin" /> : <Icon name="play" cls="xs" />}
              <span>
                {t(
                  localCtrl.starting
                    ? "host.quickStarting"
                    : phase === "local_failed"
                      ? "host.diag.restartHost"
                      : "host.quickStart",
                )}
              </span>
            </button>
          ) : phase === "unreachable" ? (
            <button type="button" className="btn sm primary" disabled={busy} onClick={() => void runRetry()}>
              {retrying ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t(retrying ? "conn.retrying" : "common.retry")}</span>
            </button>
          ) : null}
          {showUtils && localCtrl.canDiagnose ? (
            <button
              type="button"
              className={
                recoveryOptions.length === 0 && !localCtrl.canStart && phase !== "unreachable"
                  ? "btn sm primary"
                  : "btn sm"
              }
              disabled={busy}
              onClick={() => void localCtrl.diagnoseNow()}
            >
              {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="xs" />}
              <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.troubleshoot")}</span>
            </button>
          ) : null}
          {showUtils && localCtrl.canRevealLog ? (
            <button type="button" className="btn sm ghost" onClick={() => void localCtrl.revealLog()}>
              <Icon name="folder" cls="xs" />
              <span>{t("host.diag.openLogFolder")}</span>
            </button>
          ) : null}
          {showUtils ? (
            <button type="button" className="btn sm ghost" onClick={() => void localCtrl.copyDiagnosticSummary()}>
              <Icon name="copy" cls="xs" />
              <span>{t("host.diag.copyReport")}</span>
            </button>
          ) : null}
          <button type="button" className="btn sm ghost" onClick={() => api.openSettings("host")}>
            <Icon name="server" cls="xs" />
            <span>{t("set.host")}</span>
          </button>
        </div>
        {recentLogs.length > 0 ? (
          <Disclosure
            variant="pill"
            className="local-host-banner-logs"
            summary={`${t("host.diag.recentLogs")} (${recentLogs.length})`}
          >
            <pre className="local-host-banner-pre">{recentLogs.slice(-12).join("\n")}</pre>
          </Disclosure>
        ) : null}
      </div>
    </section>
  );
}
