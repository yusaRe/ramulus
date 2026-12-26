// Settings › System Permissions (macOS Permissions): unified one-stop view to inspect,
// request, test and refresh OS privacy & notification grants on Desktop.
import type { ComputerStatus, HostSourceSummary } from "@ramulus/client";
import type { LocalHostStatus } from "@ramulus/host-service";
import type { MessageKey } from "@ramulus/i18n";
import { formatList } from "@ramulus/i18n/runtime";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import type {
  LocalNetworkTestResult,
  SystemPermissionEntry,
  SystemPermissionId,
  SystemPermissionStatus,
  SystemPermissionsSnapshot,
} from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { PageHead, SetSection } from "./controls.tsx";
import { PermissionGuideLiveStrip, useNativePermissionGuide } from "./PermissionGuideBanner.tsx";
import { reconcileSystemPermissions } from "./permission-reconcile.ts";

const PRIVACY_IDS: readonly SystemPermissionId[] = [
  "microphone",
  "camera",
  "screen_recording",
  "accessibility",
  "full_disk_access",
  "automation",
  "local_network",
] as const;

const PERM_ICON: Record<SystemPermissionId, IconName> = {
  microphone: "mic",
  camera: "camera",
  screen_recording: "monitor",
  accessibility: "hand",
  full_disk_access: "folder",
  automation: "puzzle",
  local_network: "globe",
  notifications: "bell",
};

const LOCAL_NET_ERR_KEYS: Readonly<Record<string, MessageKey>> = {
  non_lan_target: "sysPerm.localNet.err.non_lan_target",
  loopback_disallowed: "sysPerm.localNet.err.loopback_disallowed",
  port_required: "sysPerm.localNet.err.port_required",
  invalid_port: "sysPerm.localNet.err.invalid_port",
  invalid_target: "sysPerm.localNet.err.invalid_target",
  mdns_no_reply: "sysPerm.localNet.err.mdns_no_reply",
  local_network_blocked: "sysPerm.localNet.err.local_network_blocked",
};

function statusTone(status: SystemPermissionStatus): "ok" | "att" | "err" | "" {
  switch (status) {
    case "granted":
      return "ok";
    case "not_determined":
      return "att";
    case "denied":
    case "restricted":
      return "err";
    case "check_manually":
    case "managed_by_os":
    case "unsupported":
      return "";
  }
}

function defaultLanCandidateFromSources(hostSources: readonly HostSourceSummary[] | undefined): string {
  for (const src of hostSources ?? []) {
    for (const route of src.routeEndpoints ?? []) {
      if (route.kind !== "lan" && route.kind !== "tailscale") continue;
      const parsed = URL.parse(route.origin);
      if (!parsed?.hostname) continue;
      const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
      return `${parsed.hostname}:${port}`;
    }
  }
  return "";
}

const SNAPSHOT_CACHE = new WeakMap<
  NonNullable<ReturnType<typeof useShell>["platform"]["systemPermissions"]>,
  SystemPermissionsSnapshot
>();

export function SystemPermissionsPage({
  target,
  onConsumeTarget,
}: {
  target?: string | undefined;
  onConsumeTarget?: (() => void) | undefined;
} = {}) {
  const api = useShell();
  const locale = useLocale();
  const t = useT();
  const adapter = api.platform.systemPermissions;
  const hostSources = useHostTree((s) => s.hostSources);
  const connection = useHostTree((s) => s.connection);

  const [snapshot, setSnapshot] = useState<SystemPermissionsSnapshot | null>(() =>
    adapter ? (SNAPSHOT_CACHE.get(adapter) ?? null) : null,
  );
  const [computerStatus, setComputerStatus] = useState<ComputerStatus | null>(null);
  const [localHostStatus, setLocalHostStatus] = useState<LocalHostStatus | null>(null);
  const [loading, setLoading] = useState(() => !snapshot);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<SystemPermissionId | null>(null);
  const [resettingBatch, setResettingBatch] = useState(false);
  const [restartingComputer, setRestartingComputer] = useState(false);
  const [relaunchSuggested, setRelaunchSuggested] = useState(false);

  // Automation & Local Network inline feedback
  const [automationFeedback, setAutomationFeedback] = useState<"ok" | "denied" | null>(null);
  const [localNetTarget, setLocalNetTarget] = useState(() => defaultLanCandidateFromSources(hostSources));
  const [localNetTesting, setLocalNetTesting] = useState(false);
  const [localNetLiveResult, setLocalNetLiveResult] = useState<LocalNetworkTestResult | null>(null);

  // Guided one-click sequential setup state
  const cancelledGuide = useRef(false);
  const [guidedQueue, setGuidedQueue] = useState<SystemPermissionId[]>([]);
  const [guidedIdx, setGuidedIdx] = useState(0);
  const [guidedPhase, setGuidedPhase] = useState<"idle" | "prompting" | "waiting">("idle");

  const nativeGuide = useNativePermissionGuide(adapter);

  const mountedRef = useRef(true);
  const lastRefreshAtRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadAll = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!adapter) {
        setLoading(false);
        return;
      }
      if (refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      const seq = ++loadSeqRef.current;
      lastRefreshAtRef.current = Date.now();
      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      try {
        const [nextSnap, nextHost, nextComp] = await Promise.all([
          adapter.inspect(),
          api.platform.localHost?.status?.().catch(() => null) ?? Promise.resolve(null),
          connection === "live" && typeof api.host.client.computer?.status === "function"
            ? api.host.client.computer.status(undefined, { fresh: true }).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setSnapshot((prev) => {
          const prevTest = prev?.lastLocalNetworkTest ?? null;
          const nextTest = nextSnap.lastLocalNetworkTest ?? null;
          const invalidatedByUpdate = Boolean(
            nextSnap.signature?.changedSinceLastLaunch || nextSnap.signature?.appVersionChanged,
          );
          const mergedTest =
            !invalidatedByUpdate && prevTest && (!nextTest || prevTest.checkedAt > nextTest.checkedAt)
              ? prevTest
              : nextTest;
          const merged: SystemPermissionsSnapshot = { ...nextSnap, lastLocalNetworkTest: mergedTest };
          SNAPSHOT_CACHE.set(adapter, merged);
          return merged;
        });
        setLocalHostStatus(nextHost);
        setComputerStatus(nextComp);
        setError(null);
        const autoEntry = nextSnap.permissions.find((p) => p.id === "automation");
        if (autoEntry?.detail === "system_events_ok") {
          setAutomationFeedback("ok");
        } else if (autoEntry?.detail === "system_events_denied") {
          setAutomationFeedback("denied");
        } else {
          setAutomationFeedback(null);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(formatUserError(err, t));
      } finally {
        refreshInFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [adapter, api.host.client.computer, api.platform.localHost, connection, t],
  );

  useEffect(() => {
    void loadAll({ silent: Boolean(adapter && SNAPSHOT_CACHE.get(adapter)) });
  }, [adapter, loadAll]);

  // Once async permission rows render, fulfill any pending Settings search jump & highlight.
  useEffect(() => {
    if (!target || !snapshot) return;
    const el = document.querySelector<HTMLElement>(`[data-setting="${CSS.escape(target)}"]`);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView?.({ block: "center", behavior: "smooth" });
    el.classList.remove("flash");
    void el.offsetWidth;
    el.classList.add("flash");
    onConsumeTarget?.();
    const timer = window.setTimeout(() => el.classList.remove("flash"), 1600);
    return () => {
      window.clearTimeout(timer);
      el.classList.remove("flash");
    };
  }, [onConsumeTarget, snapshot, target]);

  // Auto-refresh immediately when returning from macOS System Settings, and apply live TCC pushes
  // streamed while the native floating drag guide is open.
  useEffect(() => {
    if (!adapter) return;
    const onReturn = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (Date.now() - lastRefreshAtRef.current < 350) return;
      void loadAll({ silent: true });
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    const unsubPush =
      typeof adapter.onPermissionsChanged === "function"
        ? adapter.onPermissionsChanged((nextSnap) => {
            if (!mountedRef.current) return;
            setSnapshot((prev) => {
              const prevTest = prev?.lastLocalNetworkTest ?? null;
              const nextTest = nextSnap.lastLocalNetworkTest ?? null;
              const mergedTest =
                prevTest && (!nextTest || prevTest.checkedAt > nextTest.checkedAt) ? prevTest : nextTest;
              const merged: SystemPermissionsSnapshot = { ...nextSnap, lastLocalNetworkTest: mergedTest };
              SNAPSHOT_CACHE.set(adapter, merged);
              return merged;
            });
          })
        : undefined;
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
      unsubPush?.();
    };
  }, [adapter, loadAll]);

  const isMac = snapshot ? snapshot.platform === "darwin" : true;
  const isLocalManagedHost = localHostStatus?.instance ? localHostStatus.instance.managed : true;
  const reconciled = useMemo(
    () => reconcileSystemPermissions(snapshot, computerStatus, { isLocalManagedHost }),
    [computerStatus, isLocalManagedHost, snapshot],
  );
  const entriesById = reconciled.entriesById;
  const dragTarget = isMac ? (snapshot?.dragTarget ?? null) : null;
  const dragSupportedSet = useMemo(
    () => new Set<SystemPermissionId>(dragTarget?.supportedPermissions ?? []),
    [dragTarget],
  );
  const canLaunchNativeGuide = Boolean(dragTarget && typeof adapter?.openDragGuide === "function");
  const missingDragPanes = useMemo(
    () =>
      (dragTarget?.supportedPermissions ?? []).filter((id) => {
        const st = entriesById.get(id)?.status;
        return st !== undefined && st !== "granted" && st !== "unsupported";
      }),
    [dragTarget, entriesById],
  );

  const privacyEntries = useMemo(
    () => PRIVACY_IDS.map((id) => entriesById.get(id)).filter((item): item is SystemPermissionEntry => Boolean(item)),
    [entriesById],
  );
  const notificationEntry = entriesById.get("notifications") ?? null;

  const verifiableStats = useMemo(
    () => ({
      total: reconciled.verifiableTotal,
      granted: reconciled.verifiableGranted,
      missing: reconciled.verifiableMissing,
    }),
    [reconciled.verifiableGranted, reconciled.verifiableMissing, reconciled.verifiableTotal],
  );

  const computerRestartNeeded = Boolean(
    reconciled.computerRestartNeeded && typeof api.platform.refreshComputerRuntime === "function",
  );

  const signature = isMac ? (snapshot?.signature ?? null) : null;
  const resettableStaleIds = useMemo(() => {
    if (!isMac || !adapter?.resetPermission) return [] as SystemPermissionId[];
    const lostSet = new Set(signature?.lostAfterUpdate ?? []);
    return verifiableStats.missing.filter((id) => {
      const entry = entriesById.get(id);
      if (!entry?.canReset) return false;
      return Boolean(signature?.changedSinceLastLaunch || lostSet.has(id) || entry.status === "denied");
    });
  }, [
    adapter?.resetPermission,
    entriesById,
    isMac,
    signature?.changedSinceLastLaunch,
    signature?.lostAfterUpdate,
    verifiableStats.missing,
  ]);

  const driftBanner = useMemo(() => {
    if (!isMac || !signature) return null;
    if (signature.kind === "ad_hoc" || signature.kind === "unsigned") {
      return {
        kind: "ad_hoc" as const,
        message: t("sysPerm.drift.adHoc"),
      };
    }
    if (signature.changedSinceLastLaunch && verifiableStats.missing.length > 0) {
      const prevLabel = signature.previousAuthority || signature.previousKind || "";
      const currLabel = signature.authority || signature.kind || "";
      return {
        kind: "signature_changed" as const,
        message:
          prevLabel && currLabel && prevLabel !== currLabel
            ? t("sysPerm.drift.signatureChangedDetail", { previous: prevLabel, current: currLabel })
            : t("sysPerm.drift.signatureChanged"),
      };
    }
    if ((signature.lostAfterUpdate?.length ?? 0) > 0 && verifiableStats.missing.length > 0) {
      return {
        kind: "lost_after_update" as const,
        message:
          signature.previousAppVersion && signature.currentAppVersion
            ? t("sysPerm.drift.lostAfterUpdateVersion", {
                previous: signature.previousAppVersion,
                current: signature.currentAppVersion,
              })
            : t("sysPerm.drift.lostAfterUpdate"),
      };
    }
    return null;
  }, [isMac, signature, t, verifiableStats.missing.length]);

  const activeGuidedId = guidedPhase !== "idle" ? (guidedQueue[guidedIdx] ?? null) : null;
  const activeGuidedEntry = activeGuidedId ? (entriesById.get(activeGuidedId) ?? null) : null;
  const activeGuidedGranted = activeGuidedEntry?.status === "granted";

  const prevGuideActiveRef = useRef(false);

  // Keep guided target highlighted & scrolled into view when advancing steps.
  useEffect(() => {
    if (!activeGuidedId) return;
    const el = document.querySelector<HTMLElement>(`[data-setting="sysPerm.${activeGuidedId}"]`);
    el?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, [activeGuidedId]);

  // Keep guided step synchronized with pane switches inside the native floating panel, and clear
  // the guided sequence when the user closes the floating panel after completing drag steps.
  useEffect(() => {
    const active = nativeGuide.guideState.active;
    const prevActive = prevGuideActiveRef.current;
    prevGuideActiveRef.current = active;
    if (active && nativeGuide.guideState.pane && guidedQueue.length > 0) {
      const idx = guidedQueue.indexOf(nativeGuide.guideState.pane);
      if (idx >= 0 && idx !== guidedIdx) {
        setGuidedIdx(idx);
      }
      return;
    }
    if (prevActive && !active && activeGuidedId && dragSupportedSet.has(activeGuidedId)) {
      setGuidedQueue([]);
      setGuidedIdx(0);
      setGuidedPhase("idle");
      if (verifiableStats.missing.length === 0) {
        api.overlays.toast(t("sysPerm.guideDone"), { kind: "ok" });
      }
    }
  }, [
    activeGuidedId,
    api.overlays,
    dragSupportedSet,
    guidedIdx,
    guidedQueue,
    nativeGuide.guideState.active,
    nativeGuide.guideState.pane,
    t,
    verifiableStats.missing.length,
  ]);

  const launchDragGuideForPane = useCallback(
    async (paneId: SystemPermissionId, explicitQueue?: readonly SystemPermissionId[]) => {
      if (paneId === "full_disk_access" || paneId === "screen_recording") {
        setRelaunchSuggested(true);
      }
      const queue =
        explicitQueue && explicitQueue.length > 0
          ? explicitQueue
          : missingDragPanes.includes(paneId)
            ? missingDragPanes
            : (dragTarget?.supportedPermissions ?? [paneId]);
      return nativeGuide.launchGuide(paneId, queue);
    },
    [dragTarget?.supportedPermissions, missingDragPanes, nativeGuide],
  );

  const runPermissionAction = useCallback(
    async (id: SystemPermissionId, mode: "request" | "open_settings") => {
      if (!adapter || busyId) return null;
      setBusyId(id);
      setError(null);
      try {
        if (mode === "open_settings") {
          const opened = await adapter.openSettings(id);
          if (!mountedRef.current) return null;
          if (id === "full_disk_access" || id === "screen_recording") {
            setRelaunchSuggested(true);
          }
          triggerHaptic(api.platform, api.ui, "selection");
          return {
            id,
            action: "open_settings" as const,
            triggered: opened,
            status: entriesById.get(id)?.status ?? "not_determined",
          };
        }
        const res = await adapter.request(id);
        if (!mountedRef.current) return null;
        if (id === "full_disk_access" || (id === "screen_recording" && res.action === "open_settings")) {
          setRelaunchSuggested(true);
        }
        if (id === "automation") {
          if (res.message === "system_events_ok") {
            setAutomationFeedback("ok");
            api.overlays.toast(t("sysPerm.item.automation.ok"), { kind: "ok" });
          } else if (res.message === "system_events_denied") {
            setAutomationFeedback("denied");
          }
        } else if (id === "local_network") {
          if (res.triggered) {
            api.overlays.toast(t("sysPerm.localNet.probeSent"), { kind: "ok" });
          } else if (res.message === "local_network_blocked") {
            api.overlays.toast(t("sysPerm.localNet.err.local_network_blocked"), { kind: "err" });
          } else {
            api.overlays.toast(t("err.generic"), { kind: "err" });
          }
        } else if (id === "notifications" && res.triggered) {
          api.overlays.toast(t("sysPerm.item.notifications.sent"), { kind: "ok" });
        }
        triggerHaptic(api.platform, api.ui, "selection");
        await loadAll({ silent: true });
        return res;
      } catch (err) {
        if (!mountedRef.current) return null;
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
        return null;
      } finally {
        if (mountedRef.current) setBusyId(null);
      }
    },
    [adapter, api.overlays, api.platform, api.ui, busyId, entriesById, loadAll, t],
  );

  const runGuidedStep = useCallback(
    async (queue: SystemPermissionId[], idx: number) => {
      const targetId = queue[idx];
      if (!targetId) {
        setGuidedQueue([]);
        setGuidedIdx(0);
        setGuidedPhase("idle");
        api.overlays.toast(t("sysPerm.guideDone"), { kind: "ok" });
        return;
      }
      setGuidedIdx(idx);
      const entry = entriesById.get(targetId);
      const willPromptDirectly =
        (targetId === "microphone" ||
          targetId === "camera" ||
          targetId === "automation" ||
          targetId === "local_network") &&
        entry?.canRequest === true;
      setGuidedPhase(willPromptDirectly ? "prompting" : "waiting");
      if (!willPromptDirectly && canLaunchNativeGuide && dragSupportedSet.has(targetId)) {
        const remainingDrag = queue.slice(idx).filter((item) => dragSupportedSet.has(item));
        await launchDragGuideForPane(targetId, remainingDrag);
        if (mountedRef.current) setGuidedPhase("waiting");
        return;
      }
      const mode: "request" | "open_settings" = targetId === "full_disk_access" ? "open_settings" : "request";
      const res = await runPermissionAction(targetId, mode);
      if (!mountedRef.current || cancelledGuide.current) return;
      // A successful LAN request only means the probe was sent. macOS owns the decision.
      if (willPromptDirectly && (targetId === "local_network" ? res?.triggered : res?.status === "granted")) {
        await runGuidedStep(queue, idx + 1);
      } else {
        setGuidedPhase("waiting");
      }
    },
    [api.overlays, canLaunchNativeGuide, dragSupportedSet, entriesById, launchDragGuideForPane, runPermissionAction, t],
  );

  const startGuidedSetup = () => {
    const queue = reconciled.guidedPending;
    if (queue.length === 0) return;
    cancelledGuide.current = false;
    setGuidedQueue(queue);
    void runGuidedStep(queue, 0);
  };

  const advanceGuidedStep = () => {
    const nextIdx = guidedIdx + 1;
    if (nextIdx >= guidedQueue.length) {
      setGuidedQueue([]);
      setGuidedIdx(0);
      setGuidedPhase("idle");
      if (nativeGuide.guideState.active) {
        void nativeGuide.closeGuide();
      }
      api.overlays.toast(t("sysPerm.guideDone"), { kind: "ok" });
      return;
    }
    void runGuidedStep(guidedQueue, nextIdx);
  };

  const closeGuided = () => {
    cancelledGuide.current = true;
    setGuidedQueue([]);
    setGuidedIdx(0);
    setGuidedPhase("idle");
  };

  const handleRestartComputerRuntime = async () => {
    const restart = api.platform.refreshComputerRuntime;
    if (!restart || restartingComputer) return;
    setRestartingComputer(true);
    try {
      await restart();
      if (!mountedRef.current) return;
      api.overlays.toast(t("sysPerm.computerRestartDone"), { kind: "ok" });
      await loadAll({ silent: true });
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (mountedRef.current) setRestartingComputer(false);
    }
  };

  const handleResetPermissions = useCallback(
    async (ids: readonly SystemPermissionId[]) => {
      const resetFn = adapter?.resetPermission;
      if (!resetFn || ids.length === 0 || busyId || resettingBatch) return;
      const names = formatList(
        ids.map((id) => t(`sysPerm.item.${id}` as MessageKey)),
        locale,
      );
      const ok = await api.overlays.confirm({
        title: t("sysPerm.resetConfirmTitle"),
        body: t("sysPerm.resetConfirmBody", { names }),
        ok: t("sysPerm.act.resetConfirm"),
      });
      if (!ok || !mountedRef.current) return;
      if (ids.length === 1 && ids[0]) {
        setBusyId(ids[0]);
      } else {
        setResettingBatch(true);
      }
      try {
        let succeeded = 0;
        let lastError: string | null = null;
        for (const id of ids) {
          const res = await resetFn(id);
          if (res.ok) {
            succeeded += 1;
          } else if (res.message) {
            lastError = res.message;
          }
        }
        if (!mountedRef.current) return;
        if (succeeded > 0) {
          api.overlays.toast(t("sysPerm.resetDone"), { kind: "ok" });
          triggerHaptic(api.platform, api.ui, "selection");
        } else {
          api.overlays.toast(lastError || t("err.generic"), { kind: "err" });
        }
        await loadAll({ silent: true });
      } catch (err) {
        if (!mountedRef.current) return;
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        if (mountedRef.current) {
          setBusyId(null);
          setResettingBatch(false);
        }
      }
    },
    [adapter?.resetPermission, api.overlays, api.platform, api.ui, busyId, loadAll, locale, resettingBatch, t],
  );

  const handleRelaunchApp = async () => {
    if (!adapter?.relaunchApp) return;
    const ok = await api.overlays.confirm({
      title: t("sysPerm.relaunchConfirmTitle"),
      body: t("sysPerm.relaunchConfirmBody"),
      ok: t("sysPerm.act.relaunch"),
    });
    if (!ok) return;
    await adapter.relaunchApp();
  };

  const handleRunLocalNetworkTest = async (e: FormEvent) => {
    e.preventDefault();
    if (!adapter || localNetTesting) return;
    setLocalNetTesting(true);
    try {
      const res = await adapter.testLocalNetwork(localNetTarget.trim() || null);
      if (!mountedRef.current) return;
      setLocalNetLiveResult(res);
      if (res.ok) {
        setSnapshot((prev) => {
          if (!prev) return prev;
          const next = { ...prev, lastLocalNetworkTest: res };
          SNAPSHOT_CACHE.set(adapter, next);
          return next;
        });
        triggerHaptic(api.platform, api.ui, "selection");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setLocalNetLiveResult({
        ok: false,
        target: localNetTarget.trim() || "mDNS",
        latencyMs: null,
        checkedAt: Date.now(),
        message: formatUserError(err, t),
      });
    } finally {
      if (mountedRef.current) setLocalNetTesting(false);
    }
  };

  const formatStatusLabel = (entry: SystemPermissionEntry): string => {
    if (entry.id === "full_disk_access" && entry.status === "granted") {
      return entry.detail === "restart_required" ? t("sysPerm.status.granted") : t("sysPerm.status.appGranted");
    }
    if (entry.id === "automation" && entry.status === "granted") {
      return t("sysPerm.status.systemEventsGranted");
    }
    if (entry.status === "managed_by_os") {
      return t(isMac ? "sysPerm.status.managed_by_os" : "sysPerm.status.managed_by_os_generic");
    }
    return t(`sysPerm.status.${entry.status}` as MessageKey);
  };

  const formatLocalNetError = (res: LocalNetworkTestResult): string => {
    const key = res.message ? LOCAL_NET_ERR_KEYS[res.message] : undefined;
    if (key) return t(key);
    return t("sysPerm.localNet.err", {
      target: res.target || "LAN",
      reason: res.message || t("err.generic"),
    });
  };

  if (!adapter) {
    return (
      <>
        <PageHead title={t("set.sysPerms")} lead={t("sysPerm.leadGeneric")} />
        <div className="set-group">
          <div className="set-empty-card">{t("sysPerm.status.unsupported")}</div>
        </div>
      </>
    );
  }

  const lastSavedTest = snapshot?.lastLocalNetworkTest ?? null;
  const pct = verifiableStats.total > 0 ? Math.round((verifiableStats.granted / verifiableStats.total) * 100) : 100;
  const showRelaunchBanner = Boolean(
    isMac && snapshot?.canRelaunch && (relaunchSuggested || reconciled.appRestartNeeded),
  );

  const renderPermissionRow = (entry: SystemPermissionEntry) => {
    const tone = statusTone(entry.status);
    const isBusy = busyId === entry.id;
    const isGuided = activeGuidedId === entry.id;
    const titleKey = `sysPerm.item.${entry.id}` as MessageKey;
    const descKey = `sysPerm.item.${entry.id}.desc` as MessageKey;

    const canOfferRowReset = Boolean(
      isMac &&
        adapter?.resetPermission &&
        entry.canReset &&
        entry.status !== "granted" &&
        (entry.status === "denied" ||
          signature?.changedSinceLastLaunch ||
          signature?.lostAfterUpdate?.includes(entry.id)),
    );

    const renderResetBtn = () =>
      canOfferRowReset ? (
        <button
          type="button"
          className="btn sm ghost"
          disabled={busyId !== null || resettingBatch}
          onClick={() => void handleResetPermissions([entry.id])}
        >
          <span>{t("sysPerm.act.resetSingle")}</span>
        </button>
      ) : null;

    const renderActions = () => {
      if (entry.id === "local_network") {
        return (
          <div className="ctl sysperm-ctl">
            <button
              type="button"
              className="btn sm"
              disabled={busyId !== null || resettingBatch}
              aria-busy={isBusy || undefined}
              onClick={() => void runPermissionAction("local_network", "request")}
            >
              {isBusy ? <span className="spin" aria-hidden="true" /> : <Icon name="externalLink" cls="xs" />}
              <span>{t("sysPerm.act.requestAccess")}</span>
            </button>
            {entry.canOpenSettings ? (
              <button
                type="button"
                className="btn sm ghost"
                disabled={busyId !== null || resettingBatch}
                onClick={() => void runPermissionAction("local_network", "open_settings")}
              >
                <span>{t("sysPerm.act.openSystemSettings")}</span>
              </button>
            ) : null}
          </div>
        );
      }

      if (entry.id === "automation") {
        return (
          <div className="ctl sysperm-ctl">
            <button
              type="button"
              className="btn sm"
              disabled={busyId !== null || resettingBatch}
              aria-busy={isBusy || undefined}
              onClick={() => void runPermissionAction("automation", "request")}
            >
              {isBusy ? <span className="spin" aria-hidden="true" /> : <Icon name="externalLink" cls="xs" />}
              <span>{t("sysPerm.act.triggerPrompt")}</span>
            </button>
            {entry.canOpenSettings ? (
              <button
                type="button"
                className="btn sm ghost"
                disabled={busyId !== null || resettingBatch}
                onClick={() => void runPermissionAction("automation", "open_settings")}
              >
                <span>{t("sysPerm.act.openSettings")}</span>
              </button>
            ) : null}
            {renderResetBtn()}
          </div>
        );
      }

      if (entry.id === "notifications") {
        return (
          <div className="ctl sysperm-ctl">
            {entry.canRequest ? (
              <button
                type="button"
                className="btn sm"
                disabled={busyId !== null || resettingBatch}
                aria-busy={isBusy || undefined}
                onClick={() => void runPermissionAction("notifications", "request")}
              >
                {isBusy ? <span className="spin" aria-hidden="true" /> : <Icon name="bell" cls="xs" />}
                <span>{t("sysPerm.act.sendTest")}</span>
              </button>
            ) : null}
            {entry.canOpenSettings ? (
              <button
                type="button"
                className="btn sm ghost"
                disabled={busyId !== null || resettingBatch}
                onClick={() => void runPermissionAction("notifications", "open_settings")}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("sysPerm.act.openSettings")}</span>
              </button>
            ) : null}
          </div>
        );
      }

      if (entry.id === "full_disk_access") {
        const useGuide = canLaunchNativeGuide && dragSupportedSet.has("full_disk_access") && entry.status !== "granted";
        const busyRow = isBusy || nativeGuide.launchingPane === "full_disk_access";
        return (
          <div className="ctl sysperm-ctl">
            {entry.canOpenSettings ? (
              <button
                type="button"
                className={`btn sm${entry.status === "granted" ? " ghost" : ""}`}
                disabled={busyId !== null || resettingBatch || nativeGuide.launchingPane !== null}
                aria-busy={busyRow || undefined}
                data-tip={useGuide && dragTarget ? t("sysPerm.drag.rowTip", { app: dragTarget.bundleName }) : undefined}
                onClick={() =>
                  void (useGuide
                    ? launchDragGuideForPane("full_disk_access")
                    : runPermissionAction("full_disk_access", "open_settings"))
                }
              >
                {busyRow ? <span className="spin" aria-hidden="true" /> : <Icon name="externalLink" cls="xs" />}
                <span>{t(useGuide ? "sysPerm.act.request" : "sysPerm.act.openSettings")}</span>
              </button>
            ) : null}
            {renderResetBtn()}
          </div>
        );
      }

      if (entry.id === "screen_recording") {
        const useGuide = canLaunchNativeGuide && dragSupportedSet.has("screen_recording") && entry.status !== "granted";
        const busyRow = isBusy || nativeGuide.launchingPane === "screen_recording";
        return (
          <div className="ctl sysperm-ctl">
            <button
              type="button"
              className={`btn sm${entry.status === "granted" ? " ghost" : ""}`}
              disabled={busyId !== null || resettingBatch || nativeGuide.launchingPane !== null}
              aria-busy={busyRow || undefined}
              data-tip={useGuide && dragTarget ? t("sysPerm.drag.rowTip", { app: dragTarget.bundleName }) : undefined}
              onClick={() =>
                void (useGuide
                  ? launchDragGuideForPane("screen_recording")
                  : runPermissionAction("screen_recording", entry.status === "granted" ? "open_settings" : "request"))
              }
            >
              {busyRow ? <span className="spin" aria-hidden="true" /> : <Icon name="externalLink" cls="xs" />}
              <span>{t(useGuide ? "sysPerm.act.request" : "sysPerm.act.openSettings")}</span>
            </button>
            {renderResetBtn()}
          </div>
        );
      }

      // Microphone, Camera, Accessibility
      const isDirectRequest = entry.status !== "granted" && entry.canRequest;
      const isGranted = entry.status === "granted";
      const useAccessibilityGuide =
        entry.id === "accessibility" &&
        canLaunchNativeGuide &&
        dragSupportedSet.has("accessibility") &&
        entry.status !== "granted";
      const busyRow = isBusy || nativeGuide.launchingPane === entry.id;
      const label = useAccessibilityGuide
        ? t("sysPerm.act.request")
        : entry.status === "denied" || entry.status === "restricted"
          ? t("sysPerm.act.openSettings")
          : isGranted && isMac && !entry.canRequest
            ? t("sysPerm.act.openSettings")
            : isDirectRequest || entry.id === "accessibility"
              ? t("sysPerm.act.request")
              : t("sysPerm.act.openSettings");

      return (
        <div className="ctl sysperm-ctl">
          {entry.canRequest || entry.canOpenSettings ? (
            <button
              type="button"
              className={`btn sm${isGranted ? " ghost" : ""}`}
              disabled={busyId !== null || resettingBatch || nativeGuide.launchingPane !== null}
              aria-busy={busyRow || undefined}
              data-tip={
                useAccessibilityGuide && dragTarget
                  ? t("sysPerm.drag.rowTip", { app: dragTarget.bundleName })
                  : undefined
              }
              onClick={() =>
                void (useAccessibilityGuide
                  ? launchDragGuideForPane("accessibility")
                  : runPermissionAction(entry.id, isDirectRequest ? "request" : "open_settings"))
              }
            >
              {busyRow ? <span className="spin" aria-hidden="true" /> : <Icon name="externalLink" cls="xs" />}
              <span>{label}</span>
            </button>
          ) : null}
          {renderResetBtn()}
        </div>
      );
    };

    const showRowRestartBadge =
      (entry.status === "granted" && (entry.detail === "restart_required" || entry.restartRecommended === true)) ||
      (computerRestartNeeded && (entry.id === "screen_recording" || entry.id === "accessibility"));

    return (
      <div
        key={entry.id}
        className="sysperm-item"
        data-setting={`sysPerm.${entry.id}`}
        data-perm-id={entry.id}
        data-status={entry.status}
        data-guided={isGuided ? "true" : undefined}
        tabIndex={-1}
      >
        <div className="set-row sys-rt-row sysperm-row">
          <span className="sys-rt-tile" data-tone={tone} aria-hidden="true">
            <Icon name={PERM_ICON[entry.id]} cls="sm" />
          </span>
          <div className="rt">
            <div className="rt-title">
              <b>{t(titleKey)}</b>
              <span className={`set-status ${tone}`}>{formatStatusLabel(entry)}</span>
              {showRowRestartBadge ? <span className="set-status att">{t("sysPerm.status.restartNeeded")}</span> : null}
            </div>
            <span className="set-sub">{t(descKey)}</span>

            {entry.id === "full_disk_access" && localHostStatus?.instance ? (
              <div className="sysperm-meta">
                <span>
                  {localHostStatus.instance.managed
                    ? t("sysPerm.item.full_disk_access.hostManaged")
                    : t("sysPerm.item.full_disk_access.hostExternal")}
                </span>
              </div>
            ) : null}

            {entry.id === "automation" && automationFeedback ? (
              <div className={`sys-rt-msg ${automationFeedback === "ok" ? "ok" : "err"}`} role="status">
                {automationFeedback === "ok" ? t("sysPerm.item.automation.ok") : t("sysPerm.item.automation.denied")}
              </div>
            ) : null}
          </div>
          {renderActions()}
        </div>

        {entry.id === "local_network" ? (
          <div className="sysperm-localnet">
            <Disclosure
              variant="section"
              className="set-disc-in-group"
              summary={t("sysPerm.localNet.toggle")}
              trailing={
                <span className="set-sub num">
                  {lastSavedTest
                    ? t("sysPerm.localNet.lastSaved", {
                        target: lastSavedTest.target,
                        ms: lastSavedTest.latencyMs ?? 1,
                      })
                    : t("sysPerm.localNet.noSaved")}
                </span>
              }
            >
              <form className="sysperm-localnet-body" onSubmit={(e) => void handleRunLocalNetworkTest(e)}>
                <div className="sysperm-localnet-form">
                  <input
                    type="text"
                    className="input mono"
                    value={localNetTarget}
                    placeholder={t("sysPerm.localNet.placeholder")}
                    aria-label={t("sysPerm.localNet.toggle")}
                    disabled={localNetTesting}
                    onChange={(e) => setLocalNetTarget(e.currentTarget.value)}
                  />
                  <button
                    type="submit"
                    className="btn sm primary"
                    disabled={localNetTesting}
                    aria-busy={localNetTesting || undefined}
                  >
                    {localNetTesting ? <span className="spin" aria-hidden="true" /> : <Icon name="bolt" cls="xs" />}
                    <span>{localNetTesting ? t("sysPerm.localNet.testing") : t("sysPerm.localNet.runTest")}</span>
                  </button>
                </div>
                {localNetLiveResult ? (
                  <div
                    className={`sys-rt-msg num ${localNetLiveResult.ok ? "ok" : "err"}`}
                    role="status"
                    aria-live="polite"
                  >
                    {localNetLiveResult.ok
                      ? t("sysPerm.localNet.ok", {
                          target: localNetLiveResult.target,
                          ms: localNetLiveResult.latencyMs ?? 1,
                        })
                      : formatLocalNetError(localNetLiveResult)}
                  </div>
                ) : null}
              </form>
            </Disclosure>
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <div className="sysperm-page">
      <PageHead
        title={t(isMac ? "set.sysPerms.macTitle" : "set.sysPerms")}
        lead={t(isMac ? "sysPerm.lead" : "sysPerm.leadGeneric")}
        actions={
          <div className="sysperm-head-acts">
            <button
              type="button"
              className="btn sm"
              disabled={loading || refreshing}
              aria-busy={refreshing || undefined}
              onClick={() => void loadAll({ silent: true })}
            >
              {refreshing ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
              <span>{t("sysPerm.refresh")}</span>
            </button>
          </div>
        }
      />

      {error ? (
        <div className="set-note err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      {/* Unified Privacy Envelope & Readiness Card — single primary CTA + inline live guide strip */}
      {snapshot ? (
        <div className="set-group sysperm-envelope">
          <div className="sysperm-env-head">
            <span
              className="sys-rt-tile"
              data-tone={verifiableStats.total > 0 && verifiableStats.missing.length === 0 ? "ok" : ""}
              aria-hidden="true"
            >
              <Icon name="checks" cls="sm" />
            </span>
            <div className="sysperm-env-copy">
              <div className="sysperm-env-title-row">
                <b>{t("sysPerm.envelopeTitle")}</b>
                {verifiableStats.total > 0 ? (
                  <span
                    className={`set-status num ${verifiableStats.missing.length === 0 ? "ok" : "att"}`}
                    aria-live="polite"
                  >
                    {verifiableStats.missing.length === 0
                      ? t("sysPerm.allCoreReady")
                      : t("sysPerm.progressSummary", {
                          granted: verifiableStats.granted,
                          total: verifiableStats.total,
                        })}
                  </span>
                ) : null}
              </div>
              <span>{t("sysPerm.envelopeDesc")}</span>
            </div>
            {reconciled.guidedPending.length > 0 && guidedPhase === "idle" && !nativeGuide.guideState.active ? (
              <div className="sysperm-env-cta">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={loading || busyId !== null || nativeGuide.launchingPane !== null}
                  aria-busy={nativeGuide.launchingPane !== null || undefined}
                  onClick={startGuidedSetup}
                >
                  {nativeGuide.launchingPane !== null ? (
                    <span className="spin" aria-hidden="true" />
                  ) : (
                    <Icon name="sparkles" cls="xs" />
                  )}
                  <span>{t("sysPerm.setupRemaining", { count: reconciled.guidedPending.length })}</span>
                </button>
              </div>
            ) : null}
          </div>

          {verifiableStats.total > 0 ? (
            <div className="sysperm-bar-track" aria-hidden="true">
              <span
                className="sysperm-bar-fill"
                data-complete={verifiableStats.missing.length === 0 ? "true" : undefined}
                style={{ width: `${pct}%` }}
              />
            </div>
          ) : null}

          {nativeGuide.guideState.active && dragTarget ? (
            <PermissionGuideLiveStrip
              adapter={adapter}
              dragTarget={dragTarget}
              guide={nativeGuide}
              eyebrow={
                activeGuidedId ? t("sysPerm.guideTitle", { step: guidedIdx + 1, total: guidedQueue.length }) : null
              }
              phaseOverride={activeGuidedId && activeGuidedGranted ? "granted" : null}
              advanceLabel={
                activeGuidedId && activeGuidedGranted
                  ? guidedIdx + 1 >= guidedQueue.length
                    ? t("sysPerm.guideFinish")
                    : t("sysPerm.guideNext")
                  : null
              }
              onAdvance={activeGuidedId && activeGuidedGranted ? advanceGuidedStep : undefined}
              disabled={busyId !== null}
              onDismiss={closeGuided}
            />
          ) : activeGuidedId ? (
            <div className="sysperm-guide-bar" role="status" aria-live="polite">
              <div className="sysperm-guide-copy">
                <span className="sysperm-guide-eyebrow num">
                  {t("sysPerm.guideTitle", { step: guidedIdx + 1, total: guidedQueue.length })}
                </span>
                <span>
                  {activeGuidedGranted
                    ? t("sysPerm.guideCurrentGranted", { name: t(`sysPerm.item.${activeGuidedId}` as MessageKey) })
                    : guidedPhase === "prompting"
                      ? t("sysPerm.guidePrompting", { name: t(`sysPerm.item.${activeGuidedId}` as MessageKey) })
                      : t("sysPerm.guideWaiting", { name: t(`sysPerm.item.${activeGuidedId}` as MessageKey) })}
                </span>
              </div>
              <div className="sysperm-guide-acts">
                <button
                  type="button"
                  className={`btn sm${activeGuidedGranted ? " primary" : ""}`}
                  disabled={busyId !== null}
                  onClick={advanceGuidedStep}
                >
                  <span>
                    {guidedIdx + 1 >= guidedQueue.length
                      ? t("sysPerm.guideFinish")
                      : activeGuidedGranted
                        ? t("sysPerm.guideNext")
                        : t("sysPerm.guideSkip")}
                  </span>
                </button>
                <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={closeGuided}>
                  <Icon name="x" cls="xs" />
                </button>
              </div>
            </div>
          ) : null}

          {canLaunchNativeGuide && dragTarget && missingDragPanes.length === 0 && !nativeGuide.guideState.active ? (
            <div className="sysperm-reauth-foot">
              <span>{t("sysPerm.drag.reauthorizeHint", { app: dragTarget.bundleName })}</span>
              <button
                type="button"
                className="btn xs ghost"
                disabled={nativeGuide.launchingPane !== null}
                onClick={() =>
                  void launchDragGuideForPane(
                    dragTarget.supportedPermissions[0] ?? "accessibility",
                    dragTarget.supportedPermissions,
                  )
                }
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("sysPerm.drag.reauthorizeAction")}</span>
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {driftBanner ? (
        <div className="set-note warn sysperm-action-note" role="status" data-drift-kind={driftBanner.kind}>
          <Icon name="shield" cls="sm" />
          <span className="grow2">{driftBanner.message}</span>
          {resettableStaleIds.length > 0 ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={busyId !== null || resettingBatch}
              aria-busy={resettingBatch || undefined}
              onClick={() => void handleResetPermissions(resettableStaleIds)}
            >
              {resettingBatch ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
              <span>{t("sysPerm.act.resetStale")}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {computerRestartNeeded ? (
        <div className="set-note warn sysperm-action-note" role="status">
          <Icon name="info" cls="sm" />
          <span className="grow2">{t("sysPerm.computerRestartNote")}</span>
          <button
            type="button"
            className="btn sm primary"
            disabled={restartingComputer}
            aria-busy={restartingComputer || undefined}
            onClick={() => void handleRestartComputerRuntime()}
          >
            {restartingComputer ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
            <span>{t("sysPerm.act.restartComputer")}</span>
          </button>
        </div>
      ) : null}

      {showRelaunchBanner ? (
        <div className="set-note sysperm-action-note" role="status">
          <Icon name="info" cls="sm" />
          <span className="grow2">
            {t(reconciled.appRestartNeeded ? "sysPerm.appRelaunchNote" : "sysPerm.fdaRelaunchNote")}
          </span>
          <button
            type="button"
            className={`btn sm${reconciled.appRestartNeeded ? " primary" : ""}`}
            onClick={() => void handleRelaunchApp()}
          >
            <Icon name="reload" cls="xs" />
            <span>{t("sysPerm.act.relaunch")}</span>
          </button>
        </div>
      ) : null}

      {loading && !snapshot ? (
        <DelayedSysPermLoading label={t("computer.wizard.permChecking")} />
      ) : (
        <>
          {privacyEntries.length > 0 ? (
            <SetSection title={t(isMac ? "sysPerm.sectionPrivacy" : "sysPerm.sectionPrivacyGeneric")}>
              {privacyEntries.map((entry) => renderPermissionRow(entry))}
            </SetSection>
          ) : null}

          {notificationEntry ? (
            <SetSection title={t("sysPerm.sectionNotifications")}>{renderPermissionRow(notificationEntry)}</SetSection>
          ) : null}
        </>
      )}
    </div>
  );
}

function DelayedSysPermLoading({ label }: { label: string }) {
  const show = useDelayedPending(true, 150);
  if (!show) return null;
  return (
    <div className="set-group sysperm-loading">
      <span className="spin" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}
