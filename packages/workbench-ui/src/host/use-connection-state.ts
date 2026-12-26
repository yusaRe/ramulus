// Unified reactive connection state, bounded retry-spinner tracker, and platform-aware guidance
// shared by ConnectionTag, ConnectionPopover, MobileShell, Settings › Host, Companion and NewAgent.
import {
  type ConnectionStatus,
  type HostSourceSummary,
  type HostStore,
  type HostSyncWarning,
  type LinkQualitySummary,
  type LowBandwidthMode,
  SILENT_RECONNECT_GRACE_MS,
} from "@ramulus/client";
import type { RouteKind } from "@ramulus/core";
import { formatRelativeShort } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { companionIdOfTabKey } from "../companion/keys.ts";
import { getHostSourceForSession } from "../computer/host-helpers.ts";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { classifyUserError, formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { type T, useLocale, useT } from "../i18n.tsx";
import type { PlatformKind } from "../platform.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { activeKey as groupActiveKey } from "../state/layout.ts";
import { useOutboxTotalCount } from "../state/outbox-store.ts";
import { useUi } from "../state/ui-store.ts";
import { usePageHidden, useWindowInactive } from "../workbench/use-now.ts";
import { useHostLabels } from "./display-names.ts";
import { type LocalHostControlView, useLocalHostControl } from "./use-local-host.ts";

export const ACTIVE_RETRY_WINDOW_MS = 15_000;
const MANUAL_RETRY_WINDOW_MS = 10_000;

export type HostDotState = ConnectionStatus | "offline";

export type ConnectionPhase =
  | "live"
  | "no_host"
  | "all_paused"
  | "local_stopped"
  | "local_starting"
  | "local_failed"
  | "local_blocked"
  | "device_offline"
  | "unauthorized"
  | "connecting"
  | "reconnecting"
  | "unreachable";

// ── Shared reactive navigator.onLine store ───────────────────────────────────

const onlineListeners = new Set<() => void>();
let onlineAttached = false;
let onlineCached = typeof navigator === "undefined" ? true : navigator.onLine !== false;

function readOnline(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine !== false;
}

function subscribeOnline(listener: () => void): () => void {
  onlineListeners.add(listener);
  onlineCached = readOnline();
  if (!onlineAttached && typeof window !== "undefined") {
    onlineAttached = true;
    const onOnline = () => {
      onlineCached = true;
      for (const l of onlineListeners) l();
    };
    const onOffline = () => {
      onlineCached = false;
      for (const l of onlineListeners) l();
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
  }
  return () => {
    onlineListeners.delete(listener);
  };
}

export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribeOnline,
    () => {
      const current = readOnline();
      if (current !== onlineCached) onlineCached = current;
      return onlineCached;
    },
    () => true,
  );
}

// ── Per-HostStore continuous degraded-episode & manual-retry tracker ─────────
// Keeping degraded timing on the store (instead of component-local state) ensures
// switching tabs/views or toggling between `connecting` <-> `reconnecting` never
// unmounts the pill or restarts the active retry window.

interface ConnectionTracker {
  degradedSince: number | null;
  graceElapsed: boolean;
  stalled: boolean;
  recheckedLocalStatus: boolean;
  manualRetryUntil: number;
  graceTimer: ReturnType<typeof setTimeout> | null;
  stallTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  snapshot: ConnectionTrackerSnapshot;
  listeners: Set<() => void>;
}

interface ConnectionTrackerSnapshot {
  degradedSince: number | null;
  graceElapsed: boolean;
  stalled: boolean;
  manualRetrying: boolean;
}

const DEFAULT_TRACKER_KEY = "__default__";
const trackers = new WeakMap<HostStore, Map<string, ConnectionTracker>>();

function buildTrackerSnapshot(tr: ConnectionTracker): ConnectionTrackerSnapshot {
  return {
    degradedSince: tr.degradedSince,
    graceElapsed: tr.graceElapsed,
    stalled: tr.stalled,
    manualRetrying: tr.manualRetryUntil > Date.now(),
  };
}

function emitTracker(tr: ConnectionTracker): void {
  tr.snapshot = buildTrackerSnapshot(tr);
  for (const listener of tr.listeners) listener();
}

function clearTrackerTimers(tr: ConnectionTracker): void {
  if (tr.graceTimer !== null) {
    clearTimeout(tr.graceTimer);
    tr.graceTimer = null;
  }
  if (tr.stallTimer !== null) {
    clearTimeout(tr.stallTimer);
    tr.stallTimer = null;
  }
  if (tr.retryTimer !== null) {
    clearTimeout(tr.retryTimer);
    tr.retryTimer = null;
  }
}

function getTracker(store: HostStore, sourceKey = DEFAULT_TRACKER_KEY): ConnectionTracker {
  let bySource = trackers.get(store);
  if (!bySource) {
    bySource = new Map();
    trackers.set(store, bySource);
  }
  let tr = bySource.get(sourceKey);
  if (!tr) {
    tr = {
      degradedSince: null,
      graceElapsed: false,
      stalled: false,
      recheckedLocalStatus: false,
      manualRetryUntil: 0,
      graceTimer: null,
      stallTimer: null,
      retryTimer: null,
      snapshot: { degradedSince: null, graceElapsed: false, stalled: false, manualRetrying: false },
      listeners: new Set(),
    };
    bySource.set(sourceKey, tr);
  }
  return tr;
}

function syncTrackerDegraded(
  store: HostStore,
  sourceKey: string,
  tryingKind: "connecting" | "reconnecting" | null,
): void {
  const tr = getTracker(store, sourceKey);
  if (tryingKind === null) {
    if (tr.degradedSince !== null || tr.graceElapsed || tr.stalled || tr.manualRetryUntil > 0) {
      clearTrackerTimers(tr);
      tr.degradedSince = null;
      tr.graceElapsed = false;
      tr.stalled = false;
      tr.manualRetryUntil = 0;
      emitTracker(tr);
    }
    return;
  }

  // Already inside an active degraded episode: do NOT reset grace or stall timers when
  // `connecting` <-> `reconnecting` toggles — this eliminates pill flicker/jumping.
  if (tr.degradedSince !== null) return;

  tr.degradedSince = Date.now();
  tr.recheckedLocalStatus = false;
  tr.graceElapsed = false;
  tr.stalled = false;
  clearTrackerTimers(tr);

  tr.graceTimer = setTimeout(() => {
    tr.graceTimer = null;
    if (tr.degradedSince === null) return;
    tr.graceElapsed = true;
    emitTracker(tr);
  }, SILENT_RECONNECT_GRACE_MS);

  tr.stallTimer = setTimeout(() => {
    tr.stallTimer = null;
    if (tr.degradedSince === null) return;
    tr.stalled = true;
    emitTracker(tr);
  }, ACTIVE_RETRY_WINDOW_MS);

  emitTracker(tr);
}

/** Starts a fresh bounded active-retry spinner window (e.g. after user taps Retry or network returns). */
function markConnectionRetryStarted(
  store: HostStore,
  sourceKey = DEFAULT_TRACKER_KEY,
  durationMs = MANUAL_RETRY_WINDOW_MS,
): void {
  const tr = getTracker(store, sourceKey);
  const now = Date.now();
  tr.manualRetryUntil = now + durationMs;
  if (tr.retryTimer !== null) clearTimeout(tr.retryTimer);
  tr.retryTimer = setTimeout(() => {
    tr.retryTimer = null;
    tr.manualRetryUntil = 0;
    if (tr.degradedSince !== null) tr.stalled = true;
    emitTracker(tr);
  }, durationMs);
  emitTracker(tr);
}

/** Marks an explicit manual retry as finished cleanly (e.g. once recheck resolves still offline). */
function finishConnectionRetryEarly(store: HostStore, sourceKey: string, stillDegraded: boolean): void {
  const tr = getTracker(store, sourceKey);
  if (stillDegraded && tr.degradedSince !== null && Date.now() - tr.degradedSince >= ACTIVE_RETRY_WINDOW_MS) {
    if (tr.retryTimer !== null) {
      clearTimeout(tr.retryTimer);
      tr.retryTimer = null;
    }
    tr.manualRetryUntil = 0;
    tr.stalled = true;
    emitTracker(tr);
  }
}

function useConnectionTracker(
  store: HostStore,
  sourceKey: string,
  tryingKind: "connecting" | "reconnecting" | null,
): ConnectionTrackerSnapshot {
  const subscribe = useCallback(
    (listener: () => void) => {
      const tr = getTracker(store, sourceKey);
      tr.listeners.add(listener);
      return () => {
        tr.listeners.delete(listener);
      };
    },
    [sourceKey, store],
  );

  const snapshot = useSyncExternalStore(
    subscribe,
    () => getTracker(store, sourceKey).snapshot,
    () => getTracker(store, sourceKey).snapshot,
  );

  const pageHidden = usePageHidden();
  const windowInactive = useWindowInactive();
  useEffect(() => {
    // Native hide and document visibility can arrive in either order. Keep
    // existing outage timers running, but start a new one only on return.
    if (tryingKind && (pageHidden || windowInactive)) return;
    syncTrackerDegraded(store, sourceKey, tryingKind);
  }, [sourceKey, store, tryingKind, pageHidden, windowInactive]);

  return snapshot;
}

// ── Pure helpers & classification ────────────────────────────────────────────

export function connectionPath(source?: HostSourceSummary | null) {
  return source?.directState === "active" ? "direct" : (source?.path ?? null);
}

export function routeLabelKey(path: RouteKind | "direct") {
  return `host.path.${path}` as const;
}

export function rttQuality(rttMs: number): "good" | "slow" | "poor" {
  return rttMs > 300 ? "poor" : rttMs > 120 ? "slow" : "good";
}

export interface HostFleetSummary {
  total: number;
  online: number;
  degraded: number;
  paused: number;
  unauthorized: number;
}

export { sourceDisplayName } from "./display-names.ts";

export function computeHostFleetSummary(
  hostSources: readonly HostSourceSummary[] | undefined,
  fallbackConnection: ConnectionStatus,
): HostFleetSummary {
  if (hostSources) {
    let online = 0;
    let degraded = 0;
    let paused = 0;
    let unauthorized = 0;
    for (const s of hostSources) {
      if (!s.enabled) paused++;
      else if (s.connection === "live") online++;
      else if (s.connection === "unauthorized") unauthorized++;
      else degraded++;
    }
    return { total: hostSources.length, online, degraded, paused, unauthorized };
  }
  return {
    total: 1,
    online: fallbackConnection === "live" ? 1 : 0,
    degraded: fallbackConnection !== "live" && fallbackConnection !== "unauthorized" ? 1 : 0,
    paused: 0,
    unauthorized: fallbackConnection === "unauthorized" ? 1 : 0,
  };
}

export function missingLanRoute(source: HostSourceSummary, t: T) {
  if (source.local || source.paths.includes("lan") || source.path === "lan") return null;
  if (source.lanAccess === "not_granted") {
    return { status: t("host.detail.lanNotGranted"), hint: t("host.detail.lanPair") };
  }
  return {
    status: t(source.lanAccess === "disabled" ? "host.detail.lanOff" : "host.detail.routeMissing"),
    hint: t("host.detail.lanRefresh"),
  };
}

export function sourceDotState(source: HostSourceSummary | undefined, fallback: ConnectionStatus): HostDotState {
  if (!source) return fallback;
  if (!source.enabled) return "offline";
  return source.connection;
}

/** Keep the Host selector available without adding a retry action to every row. */
export function isQuietReconnect(source?: HostSourceSummary | null): boolean {
  return Boolean(
    source?.enabled &&
      (source.connection === "connecting" || source.connection === "reconnecting") &&
      (source.silentReconnectGrace || (source.connection === "connecting" && !source.error)),
  );
}

/** Keep timeouts out of the sidebar. Users can inspect the cause in the Host popover. */
export function connectionIssue(error: string | null, t: T, surface: "sidebar" | "popover"): string | null {
  if (!error) return null;
  const issue = classifyUserError(error, t);
  if (issue.kind === "timeout") return surface === "popover" ? issue.message : null;
  if (
    issue.retryable &&
    ["network", "relay_unavailable", "local_host_unavailable", "host_disconnected"].includes(issue.kind)
  )
    return null;
  if (
    /^(?:local_host_unavailable|host_disconnected|Host responded 50[0234]|SSE stream received no heartbeat)/i.test(
      error,
    )
  )
    return null;
  return issue.message;
}

export function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) {
    if (typeof location === "undefined") return false;
    return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
  }
  try {
    const parsed = new URL(url);
    return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export interface ClassifyConnectionInput {
  platformKind: PlatformKind;
  isRemoteOnly?: boolean;
  hostSources: HostSourceSummary[] | undefined;
  displaySource: HostSourceSummary | undefined;
  displayConn: HostDotState;
  isRemoteDisplay: boolean;
  online: boolean;
  isLoopbackHost: boolean;
  localSupported: boolean;
  localStarting: boolean;
  localBlocked?: boolean;
  localFailed?: boolean;
  localStoppedCleanly: boolean;
  stalled: boolean;
  manualRetrying: boolean;
}

export function classifyConnectionPhase(input: ClassifyConnectionInput): ConnectionPhase {
  const {
    platformKind,
    isRemoteOnly,
    hostSources,
    displaySource,
    displayConn,
    isRemoteDisplay,
    online,
    isLoopbackHost,
    localSupported,
    localStarting,
    localBlocked = false,
    localFailed = false,
    localStoppedCleanly,
    stalled,
    manualRetrying,
  } = input;

  if ((isRemoteOnly ?? platformKind === "mobile") && Array.isArray(hostSources) && hostSources.length === 0) {
    return "no_host";
  }

  if (hostSources && hostSources.length > 0 && hostSources.every((s) => !s.enabled)) {
    return "all_paused";
  }

  if (displaySource && !displaySource.enabled) {
    return "all_paused";
  }

  if (displayConn !== "live" && !isRemoteDisplay && localSupported) {
    if (localStarting) return "local_starting";
    if (localBlocked) return "local_blocked";
    if (localFailed) return "local_failed";
    if (localStoppedCleanly) return "local_stopped";
  }

  if (displayConn === "unauthorized") {
    return "unauthorized";
  }

  // A WebView can report no internet while this Host's LAN or VPN stream is live.
  // Use only the active source, just like its row in the connection popover.
  if (displayConn === "live") {
    return "live";
  }

  if (!online && (isRemoteDisplay || !isLoopbackHost)) {
    return "device_offline";
  }

  if (displayConn === "offline") {
    return "all_paused";
  }

  if (stalled && !manualRetrying && (displayConn === "reconnecting" || displayConn === "connecting")) {
    return "unreachable";
  }

  if (displayConn === "connecting") {
    return "connecting";
  }

  return "reconnecting";
}

export interface ConnectionGuidance {
  title: string;
  body: string;
  note?: string;
  primaryAction: "pair" | "connect_paused" | "start_local" | "retry" | "open_settings" | null;
  showGuideLink: boolean;
}

export function buildConnectionGuidance(
  overview: Pick<
    ConnectionOverview,
    "phase" | "displayName" | "displaySource" | "isRemoteDisplay" | "localCtrl" | "hasCachedContent"
  > & { isRemoteOnly?: boolean; rawError?: string | null; lastSyncedAge?: string | null },
  platformKind: PlatformKind,
  canPairRemote: boolean,
  t: T,
): ConnectionGuidance | null {
  const { phase, displayName, displaySource, isRemoteDisplay, localCtrl, hasCachedContent, rawError, lastSyncedAge } =
    overview;
  const cachedNote = hasCachedContent
    ? lastSyncedAge
      ? t("conn.cachedFreshness", { age: lastSyncedAge })
      : t("conn.guide.cachedNote")
    : undefined;

  if (
    rawError &&
    (phase === "unreachable" || phase === "reconnecting" || phase === "connecting") &&
    classifyUserError(rawError, t).kind === "protocol_mismatch"
  ) {
    return {
      title: t("conn.guide.protocolMismatchTitle", { name: displayName }),
      body: t("conn.guide.protocolMismatchBody"),
      ...(cachedNote ? { note: cachedNote } : {}),
      primaryAction: "retry",
      showGuideLink: false,
    };
  }

  switch (phase) {
    case "no_host":
      return {
        title: t("conn.guide.noHostTitle"),
        body: t("conn.guide.noHostBody"),
        primaryAction: canPairRemote ? "pair" : "open_settings",
        showGuideLink: true,
      };
    case "all_paused":
      return {
        title: t("conn.guide.pausedTitle"),
        body: t("conn.guide.pausedBody"),
        ...(cachedNote ? { note: cachedNote } : {}),
        primaryAction: "connect_paused",
        showGuideLink: false,
      };
    case "device_offline":
      return {
        title: t("conn.guide.offlineTitle"),
        body: t("conn.guide.offlineBody"),
        ...(cachedNote ? { note: cachedNote } : {}),
        primaryAction: "retry",
        showGuideLink: false,
      };
    case "unauthorized":
      return {
        title: t("conn.guide.unauthorizedTitle"),
        body: canPairRemote ? t("conn.guide.unauthorizedBody") : t("conn.guide.unauthorizedWebBody"),
        primaryAction: canPairRemote ? "pair" : "open_settings",
        showGuideLink: Boolean(overview.isRemoteOnly) || platformKind === "mobile",
      };
    case "unreachable": {
      let body: string;
      if (isRemoteDisplay || platformKind === "mobile") {
        const paths = displaySource?.paths ?? [];
        const hasOnlyLan = paths.length === 1 && paths[0] === "lan";
        const hasTailscaleOnly = paths.includes("tailscale") && !paths.includes("relay");
        body = hasOnlyLan
          ? t("conn.guide.unreachableLanOnly")
          : hasTailscaleOnly
            ? t("conn.guide.unreachableTailscale")
            : t("conn.guide.unreachableRemote");
      } else {
        body = t("conn.guide.unreachableWeb");
      }
      return {
        title: t("conn.guide.unreachableTitle", { name: displayName }),
        body,
        ...(cachedNote ? { note: cachedNote } : {}),
        primaryAction: "retry",
        showGuideLink: false,
      };
    }
    case "local_stopped":
      return {
        title: displayName,
        body: localCtrl.describeStatus(null),
        ...(cachedNote ? { note: cachedNote } : {}),
        primaryAction: localCtrl.canStart ? "start_local" : "open_settings",
        showGuideLink: false,
      };
    case "local_failed": {
      const occupantLine = localCtrl.describeOccupant();
      return {
        title: localCtrl.isRuntimeMissing
          ? t("host.diag.stageRuntimeMissingTitle")
          : localCtrl.status?.operation?.outcome === "failed"
            ? t("host.diag.stageFailedTitle")
            : t("host.diag.stageCrashedTitle"),
        body: localCtrl.describeStatus(rawError),
        ...(occupantLine ? { note: occupantLine } : cachedNote ? { note: cachedNote } : {}),
        primaryAction: localCtrl.canStart ? "start_local" : "open_settings",
        showGuideLink: false,
      };
    }
    case "local_blocked": {
      const occupantLine = localCtrl.describeOccupant();
      return {
        title: displayName,
        body: localCtrl.describeStatus(null),
        ...(occupantLine ? { note: occupantLine } : cachedNote ? { note: cachedNote } : {}),
        primaryAction: "open_settings",
        showGuideLink: false,
      };
    }
    default:
      return null;
  }
}

// ── Main Workbench hooks ─────────────────────────────────────────────────────

function useActiveHostSource(): {
  activeSource: HostSourceSummary | undefined;
  hostSources: HostSourceSummary[] | undefined;
  connection: ConnectionStatus;
  connectionError: string | null;
  hostName: string;
} {
  const api = useShell();
  const destId = useUi((s) => s.dest);
  const ws = useUi((s) => s.ws);
  const selectedCompanionId = useUi((s) =>
    s.dest === "companion" ? (s.selectedCompanionRef?.companionId ?? null) : null,
  );
  const key = useUi((s) => (api.dests[s.dest].Single ? null : groupActiveKey(api.group(s))));
  const compSessionId = useComputerDestStore((s) =>
    destId === "computer" && s.route.view === "session" ? s.route.sessionId : null,
  );
  const connection = useHostTree((s) => s.connection);
  const connectionError = useHostTree((s) => s.connectionError);
  const hostName = useHostTree((s) => s.host?.name ?? "");
  const hostSources = useHostTree((s) => s.hostSources);
  // Changing a draft target updates only the UI store. The tab key and Host tree stay unchanged.
  const draftWorkspace = useUi((s) => (key?.startsWith("new:") ? s.comp[key]?.workspaceId : undefined));
  const activeWsId = useHostTree((s) => {
    const dest = api.dests[destId];
    return draftWorkspace || (key && dest.tabs?.wsOf?.(key, s, api.ui.getState())) || ws;
  });
  const compSession = useHostTree((s) =>
    compSessionId ? (s.computerSessions?.find((x) => x.id === compSessionId) ?? null) : null,
  );
  const activeCompanionHostId = useHostTree((s) => {
    if (destId !== "companion") return null;
    const tabCompanionId = key ? companionIdOfTabKey(key) : null;
    const companions = s.allCompanions ?? s.companions ?? [];
    const targetId = tabCompanionId ?? selectedCompanionId ?? s.primaryCompanionId ?? null;
    const companion = (targetId ? companions.find((p) => p.companionId === targetId) : undefined) ?? companions[0];
    return companion?.hostId ?? null;
  });

  const activeSource = useMemo(() => {
    if (destId === "computer" && compSessionId) {
      const matched = getHostSourceForSession(api.host, compSession, compSessionId);
      if (matched) return matched;
    }
    if (destId === "companion" && activeCompanionHostId) {
      const matched = hostSources?.find((s) => s.host?.id === activeCompanionHostId);
      if (matched) return matched;
    }
    if (destId === "workbench" && key?.startsWith("project:")) {
      const matched = api.host.directory?.sourceForProject(key.slice(8));
      if (matched) return matched;
    }
    if (activeWsId) {
      const matched = api.host.directory?.sourceForWorkspace(activeWsId);
      if (matched) return matched;
    }
    return hostSources?.find((s) => s.local) ?? hostSources?.find((s) => s.enabled) ?? hostSources?.[0];
  }, [activeCompanionHostId, activeWsId, api.host, compSession, compSessionId, destId, hostSources, key]);

  return { activeSource, hostSources, connection, connectionError, hostName };
}

export interface ConnectionOverview {
  phase: ConnectionPhase;
  dotState: HostDotState;
  activeSource: HostSourceSummary | undefined;
  displaySource: HostSourceSummary | undefined;
  hostSources: HostSourceSummary[] | undefined;
  isMultiHost: boolean;
  isRemoteOnly: boolean;
  isRemoteActive: boolean;
  isRemoteDisplay: boolean;
  isBusy: boolean;
  isDegraded: boolean;
  graceElapsed: boolean;
  stalled: boolean;
  manualRetrying: boolean;
  online: boolean;
  displayName: string;
  statusText: string;
  tipText: string;
  rawError: string | null;
  syncWarnings: readonly HostSyncWarning[];
  rttMs: number | null;
  linkQuality: LinkQualitySummary | null;
  lastSyncedAt: number | null;
  lastSyncedAge: string | null;
  lowBandwidthMode: LowBandwidthMode;
  isWeakNet: boolean;
  pendingOutboxCount: number;
  fleetSummary: HostFleetSummary;
  hasCachedContent: boolean;
  localCtrl: LocalHostControlView;
  retry: (hostKey?: string) => Promise<void>;
  connectPausedHosts: () => Promise<void>;
}

export function useConnectionOverview(): ConnectionOverview {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const online = useOnlineStatus();
  const labels = useHostLabels();
  const { activeSource, hostSources, connection, connectionError, hostName } = useActiveHostSource();
  const storeSyncWarnings = useHostTree((s) => s.syncWarnings);
  const hasCachedContent = useHostTree((s) => s.workspaces.length > 0 || s.agents.length > 0);
  const lowBandwidthMode = useUi((s) => s.prefs.lowBandwidthMode);
  const pendingOutboxCount = useOutboxTotalCount();
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);

  const isMultiHost = labels.multiple;
  const isRemoteActive = !!activeSource && !activeSource.local;
  // A sibling outage belongs to that machine's row, never to the active workspace.
  const displaySource = activeSource;
  const displayConn = sourceDotState(activeSource, connection);
  const isRemoteDisplay = isRemoteOnly || (!!displaySource && !displaySource.local);

  const localStoppedOrDown =
    !isRemoteDisplay &&
    displayConn !== "live" &&
    displayConn !== "unauthorized" &&
    (!displaySource || displaySource.local);
  const localCtrl = useLocalHostControl({ enabled: localStoppedOrDown });
  // A single missed local observation can be reported as a stale lock when a
  // managed process exists. Keep checking while the SDK establishes the stream.
  const issue = localCtrl.diagnostics?.issue;
  const unconfirmed =
    localStoppedOrDown &&
    localCtrl.status?.state === "unconfirmed" &&
    !localCtrl.hasFailure &&
    (!issue || issue === "none" || issue === "unresponsive" || issue === "stale_lock");
  const localBlocked = Boolean(localStoppedOrDown && localCtrl.supported && localCtrl.isBlocked && !unconfirmed);
  const localFailed = Boolean(
    localStoppedOrDown && localCtrl.supported && !localCtrl.starting && !localBlocked && localCtrl.hasFailure,
  );
  const stopped = Boolean(
    localStoppedOrDown &&
      localCtrl.supported &&
      !localCtrl.starting &&
      !localBlocked &&
      !localFailed &&
      localCtrl.status &&
      (localCtrl.status.state === "closed" || localCtrl.status.state === "absent"),
  );
  // A warm window can observe the short gap between two Host processes.
  // Keep the normal reconnect window unless the user explicitly stopped it.
  const verifyingStop =
    stopped && localCtrl.status?.startup === "allowed" && Boolean(displaySource ? displaySource.host : hostName);

  // Only count as an active reconnect episode when a real Host is actually being retried.
  const isNoHost = isRemoteOnly && Array.isArray(hostSources) && hostSources.length === 0;
  const isAllPaused = Boolean(
    (hostSources && hostSources.length > 0 && hostSources.every((s) => !s.enabled)) ||
      (displaySource && !displaySource.enabled),
  );
  const isLoopbackHost = !isRemoteDisplay && isLoopbackUrl(api.host.client.baseUrl);
  const isDeviceOffline = !online && (isRemoteDisplay || !isLoopbackHost);
  const tryingKind: "connecting" | "reconnecting" | null =
    !isNoHost &&
    !isAllPaused &&
    !isDeviceOffline &&
    (!stopped || verifyingStop) &&
    !localFailed &&
    !localBlocked &&
    !localCtrl.starting &&
    !localCtrl.recovering &&
    (displayConn === "connecting" || displayConn === "reconnecting")
      ? displayConn
      : null;

  const trackerKey = displaySource?.key ?? DEFAULT_TRACKER_KEY;
  const tracker = useConnectionTracker(api.host, trackerKey, tryingKind);

  const { refreshStatus } = localCtrl;
  const recheckLocalStatus = (unconfirmed || verifyingStop) && tracker.graceElapsed && !tracker.stalled;
  useEffect(() => {
    if (!recheckLocalStatus) return;
    // The same Host can be displayed by multiple views during a single outage.
    const episode = getTracker(api.host, trackerKey);
    if (episode.recheckedLocalStatus) return;
    episode.recheckedLocalStatus = true;
    refreshStatus(true);
  }, [api.host, trackerKey, recheckLocalStatus, refreshStatus]);

  // Inform HostDirectory which Host is currently active so idle sibling Hosts can pause background DirectPath probing.
  const activeHostKey = activeSource?.key ?? null;
  useEffect(() => {
    if (!activeHostKey) return;
    api.host.directory?.setActiveHostKeys?.([activeHostKey]);
  }, [activeHostKey, api.host.directory]);

  // Synchronize weak-network data-saver preference into remote transports & HostStores.
  useEffect(() => {
    api.host.directory?.setLowBandwidthMode?.(lowBandwidthMode);
    api.host.setLowBandwidthMode?.(lowBandwidthMode);
  }, [api.host, lowBandwidthMode]);

  // Only start a fresh active-retry window when network actually recovers (offline -> online).
  const prevOnlineRef = useRef(online);
  useEffect(() => {
    const recovered = !prevOnlineRef.current && online;
    prevOnlineRef.current = online;
    if (recovered && tryingKind !== null) {
      markConnectionRetryStarted(api.host, trackerKey, MANUAL_RETRY_WINDOW_MS);
    }
  }, [api.host, online, trackerKey, tryingKind]);

  const phase = classifyConnectionPhase({
    platformKind: api.platform.kind,
    isRemoteOnly,
    hostSources,
    displaySource,
    displayConn,
    isRemoteDisplay,
    online,
    isLoopbackHost,
    localSupported: localCtrl.supported,
    localStarting: localCtrl.starting || localCtrl.recovering,
    localBlocked: localBlocked || (unconfirmed && tracker.stalled && !tracker.manualRetrying),
    localFailed,
    localStoppedCleanly: stopped && (!verifyingStop || (tracker.stalled && !tracker.manualRetrying)),
    stalled: tracker.stalled,
    manualRetrying: tracker.manualRetrying,
  });

  const isBusy = phase === "local_starting" || phase === "connecting" || phase === "reconnecting";
  const isDegraded = phase !== "live";

  const displayName =
    phase === "no_host"
      ? t("conn.noHost")
      : labels.name(displaySource) ||
        (displaySource?.local === false ? displaySource.key : hostName || t("host.localService"));

  const fleetSummary = useMemo(() => computeHostFleetSummary(hostSources, connection), [connection, hostSources]);

  const statusText = (() => {
    switch (phase) {
      case "live":
        return t("conn.live");
      case "no_host":
        return t("conn.noHost");
      case "all_paused":
        return t("conn.paused");
      case "local_starting":
        return localCtrl.recovering ? t("host.diag.recovering") : t("host.chipStarting");
      case "local_blocked": {
        const diag = localCtrl.diagnostics;
        if (diag && (diag.issue === "port_conflict_ramulus" || diag.issue === "port_conflict_foreign")) {
          return t("host.chipPortBusy", { port: diag.port });
        }
        return t("host.chipBlocked");
      }
      case "local_failed":
        return localCtrl.isRuntimeMissing
          ? t("host.chipRuntimeMissing")
          : localCtrl.status?.operation?.outcome === "failed"
            ? t("host.chipStartFailed")
            : t("host.chipCrashed");
      case "local_stopped":
        return t("host.chipStopped");
      case "device_offline":
        return t("conn.deviceOffline");
      case "unauthorized":
        return t("conn.authExpired");
      case "unreachable":
        return t("conn.unreachable");
      case "connecting":
        return t("conn.connecting");
      case "reconnecting":
        return t("conn.reconnecting");
    }
  })();

  const dotState: HostDotState = (() => {
    switch (phase) {
      case "live":
        return "live";
      case "no_host":
      case "all_paused":
      case "device_offline":
        return "offline";
      case "unauthorized":
        return "unauthorized";
      case "connecting":
      case "local_starting":
        return "connecting";
      case "reconnecting":
      case "unreachable":
      case "local_stopped":
      case "local_failed":
      case "local_blocked":
        return "reconnecting";
    }
  })();

  const rttMs =
    !displaySource?.local && (phase === "live" || displayConn === "live" || typeof displaySource?.rttMs === "number")
      ? typeof displaySource?.rttMs === "number" && Number.isFinite(displaySource.rttMs)
        ? Math.round(displaySource.rttMs)
        : null
      : null;

  const linkQuality: LinkQualitySummary | null = !displaySource?.local ? (displaySource?.linkQuality ?? null) : null;
  const lastSyncedAt: number | null = displaySource?.lastSyncedAt ?? displaySource?.observedAt ?? null;
  const lastSyncedAge: string | null =
    lastSyncedAt && phase !== "live" ? formatRelativeShort(lastSyncedAt, locale) : null;
  const isWeakNet = Boolean(
    phase === "live" && !displaySource?.local && (linkQuality?.grade === "poor" || lowBandwidthMode === "on"),
  );

  const syncWarnings: readonly HostSyncWarning[] = displaySource
    ? (displaySource.syncWarnings ?? [])
    : (storeSyncWarnings ?? []);

  const rawError =
    phase === "no_host" || phase === "all_paused" || phase === "live"
      ? null
      : displaySource
        ? displaySource.error
        : connectionError;
  const activeRoute = connectionPath(displaySource);
  const jitterNote = linkQuality?.jitterMs != null && linkQuality.jitterMs >= 30 ? `±${linkQuality.jitterMs}ms` : null;
  const liveRemoteTip =
    phase === "live" && isRemoteDisplay && activeRoute
      ? [
          displayName,
          t(routeLabelKey(activeRoute)),
          ...(rttMs !== null ? [`${rttMs}ms${jitterNote ? ` ${jitterNote}` : ""}`] : []),
          ...(linkQuality?.grade === "poor" || linkQuality?.grade === "degraded"
            ? [t(`conn.quality.${linkQuality.grade}`)]
            : []),
          ...(linkQuality?.constrained && linkQuality.reason !== "relay_metered" ? [t("conn.saverActive")] : []),
          ...(displaySource?.directState === "checking" ? [t("conn.directChecking")] : []),
          ...(pendingOutboxCount > 0 ? [t("conn.outboxPendingBadge", { count: pendingOutboxCount })] : []),
        ].join(" · ")
      : null;
  const tipText =
    phase === "no_host"
      ? t("conn.guide.noHostTitle")
      : phase === "connecting" || phase === "reconnecting" || phase === "unreachable"
        ? `${displayName} · ${statusText}`
        : localStoppedOrDown && localCtrl.supported
          ? `${displayName} · ${localCtrl.describeStatus(rawError)}`
          : phase === "device_offline"
            ? t("conn.guide.offlineTitle")
            : rawError
              ? `${displayName} · ${formatUserError(rawError, t)}`
              : (liveRemoteTip ?? `${displayName} · ${statusText}`);

  const retry = useCallback(
    async (hostKey?: string) => {
      const targetTrackerKey = hostKey ?? trackerKey;
      markConnectionRetryStarted(api.host, targetTrackerKey, MANUAL_RETRY_WINDOW_MS);
      try {
        if (api.host.directory) {
          await api.host.directory.recheck(hostKey, { reason: "manual" });
        } else {
          await api.host.recheck?.({ resetBackoff: true, force: true, waitForAttempt: true });
        }
        if (localCtrl.supported && (!hostKey || hostKey === "local")) {
          localCtrl.refreshStatus(true);
        }
      } finally {
        const nextState = api.host.getState();
        const stillDown = hostKey
          ? (nextState.hostSources?.find((s) => s.key === hostKey)?.connection ?? nextState.connection) !== "live"
          : nextState.connection !== "live";
        finishConnectionRetryEarly(api.host, targetTrackerKey, stillDown);
      }
    },
    [api.host, localCtrl, trackerKey],
  );

  const connectPausedHosts = useCallback(async () => {
    const dir = api.host.directory;
    if (!dir) return;
    const paused = (api.host.getState().hostSources ?? []).filter((s) => !s.local && !s.enabled);
    if (!paused.length) return;
    markConnectionRetryStarted(api.host, trackerKey, MANUAL_RETRY_WINDOW_MS);
    await Promise.all(paused.map((s) => dir.connect(s.key, true)));
  }, [api.host, trackerKey]);

  return {
    phase,
    dotState,
    activeSource,
    displaySource,
    hostSources,
    isMultiHost,
    isRemoteOnly,
    isRemoteActive,
    isRemoteDisplay,
    isBusy,
    isDegraded,
    graceElapsed: tracker.graceElapsed,
    stalled: tracker.stalled,
    manualRetrying: tracker.manualRetrying,
    online,
    displayName,
    statusText,
    tipText,
    rawError,
    syncWarnings,
    rttMs,
    linkQuality,
    lastSyncedAt,
    lastSyncedAge,
    lowBandwidthMode,
    isWeakNet,
    pendingOutboxCount,
    fleetSummary,
    hasCachedContent,
    localCtrl,
    retry,
    connectPausedHosts,
  };
}
