// Companion v2.0 state projections, multi-Host switcher, virtualized stream/outbox/draft hooks,
// Inspector data hooks (Run, Radar, Files, Capabilities), Memory/Compaction, Triggers, Market, Media & Voice.
import {
  type CompanionConversationState,
  type CompanionDelegationTarget,
  type CompanionFilesResult,
  type CompanionLocalDraft,
  type CompanionOutboxItem,
  type CompanionTriggerPreviewResult,
  type CompanionTurnTracePage,
  type CompanionUpload,
  type ConnectionStatus,
  cacheScopeKey,
  type HostSourceSummary,
  type HostStore,
  type MediaPriority,
} from "@ramulus/client";
import { type CompanionLocale, getCompanionColorway, getCompanionSpecies, pickPatLine } from "@ramulus/companion";
import {
  type CommandInput,
  type CommandType,
  type CompanionAppearance,
  type CompanionArtifact,
  type CompanionConfigurePatch,
  type CompanionDelegation,
  type CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryFileContent,
  type CompanionMemoryOverview,
  type CompanionMemoryRun,
  type CompanionMemoryTier,
  type CompanionNotificationDelivery,
  type CompanionNotificationRule,
  type CompanionPendingPermission,
  type CompanionPublicMessage,
  type CompanionRef,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTraceEntry,
  type CompanionTriggerRule,
  type CompanionTriggerRuleInput,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  companionFsWorkspaceId,
  DEFAULT_COMPANION_APPEARANCE,
  type ExecutorInfo,
  type HostCapacitySnapshot,
  type HostCompanionDefaults,
  type HostCompanionDefaultsPatch,
  type RouteKind,
  type VoiceTranscribeResult,
} from "@ramulus/core";
import { type MessageKey, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { formatUserError } from "../errors.ts";
import { type HostDotState, sourceDotState } from "../host/use-connection-state.ts";
import { type CommandOutcome, runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { isWorkbenchPerformanceFlagEnabled } from "../perf-instrumentation.ts";

function companionLocalMsg(key: MessageKey): string {
  const loc = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  return translateLoaded(loc, key);
}

import type { OpenBesideOption } from "../shell/api.ts";
import { useShell, useTabHidden } from "../shell/context.ts";
import { paneOfKey } from "../state/layout.ts";
import { type CompanionViewId, useUi } from "../state/ui-store.ts";
import { openWorkspaceFile } from "../workbench/model/file-navigation.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import {
  primeVoiceConfig,
  speakEntryMarkdown,
  stopSpeechIfActive,
  useActiveSpeechState,
} from "../workbench/voice-player.ts";
import type { CompanionPoseState } from "./CompanionAvatar.tsx";
import { companionTurnKey, openCompanionViewTab } from "./keys.ts";

/** Tabs of the Companion right sidebar (stored in the shell's `rtab.companion`). */
export type CompanionPanelTab = "overview" | "workspaces" | "work" | "capabilities" | "memory" | "files";

const EMPTY_COMPANIONS: readonly CompanionSummary[] = [];
const EMPTY_MESSAGES: readonly CompanionPublicMessage[] = [];
const EMPTY_OUTBOX: readonly CompanionOutboxItem[] = [];
const EMPTY_MATTERS: readonly CompanionMatter[] = [];
const EMPTY_WORKERS: readonly CompanionWorkerSession[] = [];
const EMPTY_DELEGATIONS: readonly CompanionDelegation[] = [];
const EMPTY_TURNS: readonly CompanionTurn[] = [];
const EMPTY_PERMISSIONS: readonly CompanionPendingPermission[] = [];
const EMPTY_ARTIFACTS: readonly CompanionArtifact[] = [];
const EMPTY_LIVE_TRACE: readonly CompanionTraceEntry[] = [];
const EMPTY_TRIGGERS: readonly CompanionTriggerRule[] = [];
const EMPTY_TRIGGER_RUNS: readonly CompanionTriggerRun[] = [];
const EMPTY_MEMORY_RUNS: readonly CompanionMemoryRun[] = [];
const EMPTY_DELIVERIES: readonly CompanionNotificationDelivery[] = [];
const EMPTY_HOSTS: readonly HostSourceSummary[] = [];

const COMPANION_CONFIG_TTL_MS = 15_000;
const COMPANION_MATTERS_TTL_MS = 15_000;
const COMPANION_WORKERS_TTL_MS = 15_000;
const COMPANION_MESSAGES_TTL_MS = 5_000;

const dedupCache = new WeakMap<HostStore, { pending: Map<string, Promise<unknown>>; fetchedAt: Map<string, number> }>();
const MAX_COMPANION_READ_TIMESTAMPS = 256;

function runDedupedLoad<T>(
  hostStore: HostStore,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  force = false,
): Promise<T | undefined> {
  let cache = dedupCache.get(hostStore);
  if (!cache) {
    cache = { pending: new Map(), fetchedAt: new Map() };
    dedupCache.set(hostStore, cache);
  }
  const { pending, fetchedAt } = cache;
  if (!force) {
    const running = pending.get(key);
    if (running) return running as Promise<T>;
    const lastRead = fetchedAt.get(key);
    if (lastRead !== undefined && Date.now() - lastRead < ttlMs) return Promise.resolve(undefined);
  }
  const p = Promise.resolve()
    .then(fn)
    .then((res) => {
      if (pending.get(key) === p) {
        fetchedAt.delete(key);
        fetchedAt.set(key, Date.now());
        if (fetchedAt.size > MAX_COMPANION_READ_TIMESTAMPS) {
          const oldest = fetchedAt.keys().next();
          if (!oldest.done) fetchedAt.delete(oldest.value);
        }
      }
      return res;
    })
    .finally(() => {
      if (pending.get(key) === p) pending.delete(key);
    });
  pending.set(key, p);
  return p;
}

function isUsableExecutor(info: ExecutorInfo): boolean {
  return info.readiness.status === "ready" || info.readiness.status === "partial";
}

import {
  computeCompanionPose,
  rawCompanionId,
  resolveCompanionFromList,
  sameCompanionRef,
  toCompanionRef,
  useCompanionPhase,
  useCompanionSlice,
} from "./companion-ref.ts";
import { foregroundCompanionTurn } from "./display-status.ts";

export {
  computeCompanionPose,
  rawCompanionId,
  resolveCompanionFromList,
  sameCompanionRef,
  toCompanionRef,
  useCompanionSlice,
};

function isHostWithinQuietHours(defaults: HostCompanionDefaults | null, now = new Date()): boolean {
  if (!defaults?.quietHours?.enabled) return false;
  const { start, end, timeZone } = defaults.quietHours;
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.format(now).split(":");
    const hh = Number.parseInt(parts[0] ?? "0", 10);
    const mm = Number.parseInt(parts[1] ?? "0", 10);
    const curMin = hh * 60 + mm;
    const [sh, sm] = start.split(":").map((n) => Number.parseInt(n, 10));
    const [eh, em] = end.split(":").map((n) => Number.parseInt(n, 10));
    const startMin = (sh ?? 0) * 60 + (sm ?? 0);
    const endMin = (eh ?? 0) * 60 + (em ?? 0);
    if (startMin === endMin) return false;
    return startMin < endMin ? curMin >= startMin && curMin < endMin : curMin >= startMin || curMin < endMin;
  } catch {
    return false;
  }
}

async function runCompanionCommand<T extends CommandType>(
  hostStore: HostStore,
  type: T,
  input: CommandInput<T>,
  targetHostId?: string | null,
): Promise<CommandOutcome> {
  if (targetHostId && hostStore.directory?.commandOn) {
    const sources = hostStore.getState().hostSources ?? [];
    const matched = sources.find((s) => s.host?.id === targetHostId || s.key === targetHostId);
    if (matched) {
      try {
        const receipt = await hostStore.directory.commandOn(matched.key, type, input);
        return {
          receipt,
          error: receipt.status === "rejected" ? formatUserError(receipt.error ?? receipt.status) : null,
          transportUnknown: false,
        };
      } catch (err) {
        return {
          receipt: null,
          error: formatUserError(err),
          transportUnknown: err instanceof Error && err.name === "CommandOutcomeUnknownError",
        };
      }
    }
  }
  return runCommand(hostStore, type, input);
}

/** Light summary hook used by MobileShell, EmptyArt, NewAgent, and Onboarding. */
export interface CompanionSummaryView {
  companion: CompanionSummary | null;
  primaryCompanion: CompanionSummary | null;
  allCompanions: readonly CompanionSummary[];
  config: CompanionInstanceConfig | null;
  defaults: HostCompanionDefaults | null;
  configured: boolean;
  enabled: boolean;
  quiet: boolean;
  name: string;
  appearance: CompanionAppearance;
  hostName: string;
  localConnection: ConnectionStatus;
  localLive: boolean;
  locale: CompanionLocale;
  species: ReturnType<typeof getCompanionSpecies>;
  colorway: ReturnType<typeof getCompanionColorway>;
  pose: CompanionPoseState;
  phase: CompanionStreamPhase | null;
  activeWorkerCount: number;
  activeDelegationCount: number;
  unreadCount: number;
  blockingCount: number;
  executors: ExecutorInfo[];
  readyExecutors: ExecutorInfo[];
  defaultExecutor: ExecutorInfo | null;
}

export function useCompanionSummary(targetRef?: CompanionRef | null): CompanionSummaryView {
  const hostStore = useHostStore();
  const host = useHostTree((s) => s.host);
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const defaults = useHostTree((s) => s.companionDefaults);
  const hostSources = useHostTree((s) => s.hostSources);
  const localConnection = useHostTree((s) => s.hostSources?.find((source) => source.local)?.connection ?? s.connection);
  const rawExecutors = useHostTree((s) => s.executors);
  const directoryExecutorsTick = useHostTree((s) => s.hostSources?.length ?? 0);
  const executors = useMemo(() => {
    void directoryExecutorsTick;
    return hostStore.directory ? hostStore.directory.executors("local") : rawExecutors;
  }, [hostStore, rawExecutors, directoryExecutorsTick]);
  const selectedRef = useUi((s) => s.selectedCompanionRef);
  const locale: CompanionLocale = useLocale();

  const primaryCompanion = useMemo(
    () => resolveCompanionFromList(allCompanions, null, primaryCompanionId),
    [allCompanions, primaryCompanionId],
  );
  const effectiveCompanion = useMemo(() => {
    const activeCompanion =
      targetRef !== undefined
        ? resolveCompanionFromList(allCompanions, targetRef, primaryCompanionId)
        : primaryCompanion;
    return (
      activeCompanion ?? resolveCompanionFromList(allCompanions, selectedRef, primaryCompanionId) ?? primaryCompanion
    );
  }, [allCompanions, primaryCompanion, primaryCompanionId, selectedRef, targetRef]);

  const effectiveCompanionId = effectiveCompanion?.companionId ?? null;
  const config = useCompanionSlice(effectiveCompanionId, (s) =>
    effectiveCompanionId ? (s.companionConfigs?.[effectiveCompanionId] ?? null) : null,
  );
  const livePhase = useCompanionPhase(effectiveCompanionId);

  return useMemo(() => {
    const appearance = effectiveCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE;
    const enabled = effectiveCompanion
      ? effectiveCompanion.status !== "paused" && effectiveCompanion.status !== "archived"
      : false;
    const quiet = Boolean(config?.quiet);
    const configured = Boolean(
      effectiveCompanion &&
        (effectiveCompanion.configured !== false || effectiveCompanion.name !== "Ramulus" || config?.configured),
    );
    const species = getCompanionSpecies(appearance.speciesId);
    const colorway = getCompanionColorway(appearance.speciesId, appearance.colorwayId);
    const pose = computeCompanionPose(effectiveCompanion, livePhase, quiet);

    const owningSource = effectiveCompanion
      ? hostSources?.find((s) => s.host?.id === effectiveCompanion.hostId)
      : hostSources?.find((s) => s.local);
    const hostName = owningSource?.alias ?? owningSource?.name ?? host?.name ?? "";

    const readyExecutors = executors.filter(isUsableExecutor);
    const preferredExecId =
      config?.mainExec.mode === "override" ? config.mainExec.executor : (defaults?.mainExecutor ?? null);
    const preferredExec = preferredExecId
      ? executors.find(
          (e) => (e.id === preferredExecId || rawCompanionId(e.id) === preferredExecId) && isUsableExecutor(e),
        )
      : null;
    const defaultExecutor = preferredExec ?? readyExecutors[0] ?? executors[0] ?? null;

    return {
      companion: effectiveCompanion,
      primaryCompanion,
      allCompanions,
      config,
      defaults,
      configured,
      enabled,
      quiet,
      name: effectiveCompanion?.name || "Ramulus",
      appearance,
      hostName,
      localConnection,
      localLive: localConnection === "live",
      locale,
      species,
      colorway,
      pose,
      phase: livePhase,
      activeWorkerCount: effectiveCompanion?.activeWorkerCount ?? 0,
      activeDelegationCount: effectiveCompanion?.activeDelegationCount ?? 0,
      unreadCount: effectiveCompanion?.unreadCount ?? 0,
      blockingCount: effectiveCompanion?.blockingCount ?? 0,
      executors,
      readyExecutors,
      defaultExecutor,
    };
  }, [
    allCompanions,
    config,
    defaults,
    effectiveCompanion,
    executors,
    host?.name,
    hostSources,
    livePhase,
    localConnection,
    locale,
    primaryCompanion,
  ]);
}

export interface CompanionHostConnection {
  connection: HostDotState;
  silentReconnectGrace?: boolean;
}

export interface HostCompanionGroup extends CompanionHostConnection {
  hostId: string;
  hostKey: string;
  hostName: string;
  local: boolean;
  route: RouteKind | null;
  rttMs: number | null;
  capacity: HostCapacitySnapshot | null;
  companions: readonly CompanionSummary[];
}

export interface CompanionsDirectoryView {
  allCompanions: readonly CompanionSummary[];
  companionsByHost: Readonly<Record<string, readonly CompanionSummary[]>>;
  hostGroups: readonly HostCompanionGroup[];
  primaryCompanion: CompanionSummary | null;
  selectedCompanion: CompanionSummary | null;
  selectedCompanionRef: CompanionRef | null;
  selectCompanion: (ref: CompanionRef | null) => void;
  hostSources: readonly HostSourceSummary[];
  capacityByHost: Readonly<Record<string, HostCapacitySnapshot | null>>;
  hostDefaults: HostCompanionDefaults | null;
  routeForHost: (hostId: string) => RouteKind | null;
  connectionForHost: (hostId: string) => CompanionHostConnection;
  refreshCapacity: () => Promise<void>;
}

/** Multi-Host Companion directory, switcher state, Host capacity & transport routes (`LAN / Tailscale / Relay`). */
export function useCompanionsDirectory(): CompanionsDirectoryView {
  const api = useShell();
  const hostStore = useHostStore();
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const companionsByHostState = useHostTree((s) => s.companionsByHost);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const hostSources = useHostTree((s) => s.hostSources ?? EMPTY_HOSTS);
  const capacity = useHostTree((s) => s.capacity ?? null);
  const capacityByHostState = useHostTree((s) => s.capacityByHost);
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const silentReconnectGrace = useHostTree((s) => Boolean(s.silentReconnectGrace));
  const hostDefaults = useHostTree((s) => s.companionDefaults);
  const selectedCompanionRef = useUi((s) => s.selectedCompanionRef);

  const selectCompanion = useCallback(
    (ref: CompanionRef | null) => {
      api.ui.getState().set((s) => ({
        selectedCompanionRef: ref,
        companionPeekRunId: sameCompanionRef(s.selectedCompanionRef, ref) ? s.companionPeekRunId : null,
      }));
    },
    [api.ui],
  );

  const refreshCapacity = useCallback(async () => {
    await hostStore.directory?.refreshCapacity?.();
  }, [hostStore.directory]);

  return useMemo(() => {
    const companionsByHost: Record<string, readonly CompanionSummary[]> = companionsByHostState
      ? { ...companionsByHostState }
      : host?.id
        ? { [host.id]: allCompanions }
        : {};

    const capacityByHost: Record<string, HostCapacitySnapshot | null> = capacityByHostState
      ? { ...capacityByHostState }
      : host?.id
        ? { [host.id]: capacity }
        : {};

    const hostGroups: HostCompanionGroup[] = [];
    const seenHosts = new Set<string>();
    for (const src of hostSources) {
      const hid = src.host?.id ?? src.key;
      seenHosts.add(hid);
      hostGroups.push({
        hostId: hid,
        hostKey: src.key,
        hostName: src.alias ?? src.name ?? src.host?.name ?? src.key,
        local: src.local,
        connection: sourceDotState(src, connection),
        silentReconnectGrace: Boolean(src.silentReconnectGrace),
        route: src.path,
        rttMs: src.rttMs ?? null,
        capacity: capacityByHost[hid] ?? null,
        companions: companionsByHost[hid] ?? EMPTY_COMPANIONS,
      });
    }
    if (host?.id && !seenHosts.has(host.id)) {
      hostGroups.push({
        hostId: host.id,
        hostKey: "local",
        hostName: host.name,
        local: host.kind === "local",
        connection,
        silentReconnectGrace,
        route: null,
        rttMs: null,
        capacity: capacityByHost[host.id] ?? capacity,
        companions: companionsByHost[host.id] ?? allCompanions,
      });
    }

    const primaryCompanion = resolveCompanionFromList(allCompanions, null, primaryCompanionId);
    const selectedCompanion = resolveCompanionFromList(allCompanions, selectedCompanionRef, primaryCompanionId);

    const routeForHost = (hostId: string): RouteKind | null =>
      hostSources.find((s) => s.host?.id === hostId || s.key === hostId)?.path ?? null;

    const connectionForHost = (hostId: string): CompanionHostConnection =>
      hostGroups.find((group) => group.hostId === hostId || group.hostKey === hostId) ?? { connection: "reconnecting" };

    return {
      allCompanions,
      companionsByHost,
      hostGroups,
      primaryCompanion,
      selectedCompanion,
      selectedCompanionRef,
      selectCompanion,
      hostSources,
      capacityByHost,
      hostDefaults,
      routeForHost,
      connectionForHost,
      refreshCapacity,
    };
  }, [
    allCompanions,
    capacity,
    capacityByHostState,
    connection,
    silentReconnectGrace,
    host?.id,
    host?.kind,
    host?.name,
    hostDefaults,
    hostSources,
    companionsByHostState,
    primaryCompanionId,
    refreshCapacity,
    selectCompanion,
    selectedCompanionRef,
  ]);
}

/** Loads and returns the full `CompanionInstanceConfig` and `HostCompanionDefaults` for the given Companion. */
export function useSelectedCompanionConfig(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const t = useT();
  const hostDefaults = useHostTree((s) => s.companionDefaults);
  const config = useSyncExternalStore(
    useCallback(
      (l) => {
        if (!companionId) return () => {};
        return hostStore.subscribeCompanion
          ? hostStore.subscribeCompanion(companionId, l, false)
          : hostStore.subscribe(l);
      },
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionConfigs?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionConfigs?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      if (!companionId) return null;
      const hasCached = Boolean(hostStore.getState().companionConfigs?.[companionId]);
      if (!hasCached) setLoading(true);
      setError(null);
      try {
        const res = await runDedupedLoad(
          hostStore,
          `config:${companionId}`,
          hasCached ? COMPANION_CONFIG_TTL_MS : 0,
          async () => (await hostStore.loadCompanionConfig?.(companionId)) ?? null,
          force,
        );
        const loaded = res ?? hostStore.getState().companionConfigs?.[companionId] ?? null;
        if (!loaded) setError(t("err.hostResourceMissing"));
        return loaded;
      } catch (err) {
        setError(formatUserError(err));
        return null;
      } finally {
        setLoading(false);
      }
    },
    [hostStore, companionId, t],
  );

  useEffect(() => {
    if (!companionId) return;
    void refresh(false);
  }, [companionId, refresh]);

  return { config, hostDefaults, loading, error, refresh: () => refresh(true) };
}

/** Granular Companion stream hook: virtualized public messages, phase bar, Outbox, local draft, and silent reconnect state. */
export function useCompanionStream(
  companionId: string | null | undefined,
  matterId?: string | null,
  options?: { includeDraft?: boolean },
) {
  const includeDraft = options?.includeDraft ?? true;
  const hostStore = useHostStore();
  const hidden = useTabHidden();
  const disconnectNoticeVisible = useHostTree((s) => Boolean(s.disconnectNoticeVisible));
  const silentReconnectGrace = useHostTree((s) => Boolean(s.silentReconnectGrace));

  const subscribe = useCallback(
    (l: () => void) => {
      if (!companionId || hidden) return () => {};
      if (hostStore.subscribeCompanion) return hostStore.subscribeCompanion(companionId, l);
      return hostStore.subscribe(l);
    },
    [hidden, hostStore, companionId],
  );

  const conv: CompanionConversationState | undefined = useSyncExternalStore(
    subscribe,
    useCallback(
      () =>
        companionId
          ? (hostStore.getCompanionConversation?.(companionId) ??
            hostStore.getState().companionConversations?.[companionId])
          : undefined,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getCompanionConversation?.(companionId) ??
            hostStore.getState().companionConversations?.[companionId])
          : undefined,
      [hostStore, companionId],
    ),
  );

  const outbox: readonly CompanionOutboxItem[] = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (companionId ? (hostStore.getState().companionOutbox?.[companionId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionOutbox?.[companionId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, companionId],
    ),
  );

  const draft: CompanionLocalDraft | null = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (includeDraft && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
      [hostStore, includeDraft, companionId],
    ),
    useCallback(
      () => (includeDraft && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
      [hostStore, includeDraft, companionId],
    ),
  );

  useEffect(() => {
    if (!companionId || hidden) return;
    const convNow =
      hostStore.getCompanionConversation?.(companionId) ?? hostStore.getState().companionConversations?.[companionId];
    const hasFreshMessages = Boolean(
      convNow?.status === "ready" && !convNow.cached && (convNow.matterId ?? null) === (matterId ?? null),
    );
    void runDedupedLoad(
      hostStore,
      `messages:${companionId}:${matterId ?? ""}`,
      hasFreshMessages ? COMPANION_MESSAGES_TTL_MS : 0,
      async () =>
        hostStore.loadCompanionMessages?.(companionId, {
          ...(matterId !== undefined ? { matterId } : {}),
        }),
      false,
    );
  }, [hidden, hostStore, matterId, companionId]);

  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushPendingDraft = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: flush the previous companion before changing draft owners.
  useEffect(
    () => () => {
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
        flushPendingDraft.current?.();
      }
    },
    [companionId],
  );

  const loadOlder = useCallback(
    async (limit?: number) => {
      if (!companionId) return;
      await hostStore.loadOlderCompanionMessages?.(companionId, limit);
    },
    [hostStore, companionId],
  );

  const loadNewer = useCallback(
    async (limit?: number) => {
      if (!companionId) return;
      await hostStore.loadNewerCompanionMessages?.(companionId, limit);
    },
    [hostStore, companionId],
  );

  const reload = useCallback(
    async (forceTail = true) => {
      if (!companionId) return;
      await runDedupedLoad(
        hostStore,
        `messages:${companionId}:${matterId ?? ""}`,
        0,
        async () =>
          hostStore.loadCompanionMessages?.(companionId, {
            forceTail,
            ...(matterId !== undefined ? { matterId } : {}),
          }),
        true,
      );
    },
    [hostStore, matterId, companionId],
  );

  const setScrollAnchorSeq = useCallback(
    (seq: number | null) => {
      if (!companionId) return;
      hostStore.setCompanionScrollAnchor?.(companionId, seq);
    },
    [hostStore, companionId],
  );

  const scrollAnchorSeq = companionId ? (hostStore.getCompanionScrollAnchor?.(companionId) ?? null) : null;

  const setDraft = useCallback(
    (text: string, opts?: { matterId?: string | null; mode?: "queue" | "steer"; immediate?: boolean }) => {
      if (!companionId) return;
      if (draftTimerRef.current) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      const flush = () => {
        void hostStore.saveCompanionDraft?.(companionId, {
          text,
          matterId: opts?.matterId !== undefined ? opts.matterId : (matterId ?? null),
          mode: opts?.mode ?? "queue",
        });
      };
      if (opts?.immediate) flush();
      else {
        flushPendingDraft.current = flush;
        draftTimerRef.current = setTimeout(() => {
          draftTimerRef.current = null;
          flush();
        }, 250);
      }
    },
    [hostStore, matterId, companionId],
  );

  const clearDraft = useCallback(async () => {
    if (!companionId) return;
    if (draftTimerRef.current) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    await hostStore.clearCompanionDraft?.(companionId);
  }, [hostStore, companionId]);

  const sendMessage = useCallback(
    async (
      input: Omit<CommandInput<"companion.send">, "companionId">,
      commandId?: string,
      upload?: CompanionUpload,
    ): Promise<CompanionOutboxItem | null> => {
      if (!companionId) return null;
      return hostStore.sendCompanionOutbox
        ? hostStore.sendCompanionOutbox(companionId, input, commandId, upload)
        : runCommand(
            hostStore,
            "companion.send",
            { companionId, ...input, ...(upload ? { attachments: await upload.prepare() } : {}) },
            commandId,
          ).then(() => null);
    },
    [hostStore, companionId],
  );

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.choice.answer", {
        companionId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, companionId],
  );

  const cancelTurn = useCallback(
    async (turnId?: string, opts?: { withdrawMessage?: boolean }): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const resolvedTurnId =
        turnId ?? foregroundCompanionTurn(hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS)?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: companionLocalMsg("companion.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "companion.turn.cancel", {
        companionId,
        turnId: resolvedTurnId,
        ...(opts?.withdrawMessage ? { withdrawMessage: true } : {}),
      });
    },
    [hostStore, companionId],
  );

  const retryTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.turn.retry", { companionId, turnId });
    },
    [hostStore, companionId],
  );

  const checkTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.turn.check", { companionId, turnId });
    },
    [hostStore, companionId],
  );

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny"): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.permission.answer", { companionId, turnId, requestId, decision });
    },
    [hostStore, companionId],
  );

  const markRead = useCallback(
    async (lastReadSeq: number): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.markRead", { companionId, lastReadSeq });
    },
    [hostStore, companionId],
  );

  const reconcileOutbox = useCallback(
    async (commandId?: string) => {
      if (!companionId) return [];
      return (await hostStore.reconcileCompanionOutbox?.(companionId, commandId)) ?? [];
    },
    [hostStore, companionId],
  );

  const retryOutbox = useCallback(
    async (commandId: string) => {
      if (!companionId) return null;
      return (await hostStore.retryCompanionOutboxItem?.(companionId, commandId, { resubmitRejected: true })) ?? null;
    },
    [hostStore, companionId],
  );

  const dismissOutbox = useCallback(
    async (commandId: string) => {
      if (!companionId) return;
      await hostStore.dismissCompanionOutboxItem?.(companionId, commandId);
    },
    [hostStore, companionId],
  );

  const messages = useMemo(() => {
    const raw = conv?.messages ?? EMPTY_MESSAGES;
    if (!matterId) return raw;
    return raw.filter((m) => m.matterId === matterId);
  }, [conv?.messages, matterId]);

  return {
    messages,
    status: conv?.status ?? "loading",
    error: conv?.error ?? null,
    cached: conv?.cached ?? false,
    hasOlder: conv?.hasMore ?? false,
    hasMore: conv?.hasMore ?? false,
    hasNewer: conv?.hasNewer ?? false,
    loadingOlder: conv?.loadingOlder ?? false,
    loadingNewer: conv?.loadingNewer ?? false,
    loadOlder,
    loadNewer,
    reload,
    scrollAnchorSeq,
    setScrollAnchorSeq,
    outbox,
    draft,
    setDraft,
    clearDraft,
    sendMessage,
    answerChoice,
    cancelTurn,
    retryTurn,
    checkTurn,
    answerPermission,
    markRead,
    reconcileOutbox,
    retryOutbox,
    dismissOutbox,
    disconnectNoticeVisible,
    silentReconnectGrace,
  };
}

const NOOP_COMPANION_UNSUB = () => {};

function subscribeCompanionOrNoop(
  hostStore: ReturnType<typeof useHostStore>,
  companionId: string | null | undefined,
  l: () => void,
  enabled = true,
) {
  if (!enabled || !companionId) return NOOP_COMPANION_UNSUB;
  return hostStore.subscribeCompanion ? hostStore.subscribeCompanion(companionId, l, false) : hostStore.subscribe(l);
}

/** Narrow local draft subscription for CompanionComposer so typing never re-renders CompanionTalkView or CompanionStream. */
export function useCompanionDraft(companionId: string | null | undefined, enabled = true): CompanionLocalDraft | null {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        enabled && (!tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork")),
      ),
    [enabled, hostStore, companionId, tabHidden],
  );
  const read = useCallback(
    () => (enabled && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
    [enabled, hostStore, companionId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

const EMPTY_PENDING_QUESTIONS: readonly CompanionPublicMessage[] = [];

function isUnansweredQuestion(m: CompanionPublicMessage): boolean {
  return m.role === "companion" && m.intent === "question" && m.choices.length > 0 && !m.choices.some((c) => c.chosen);
}

/**
 * Lightweight selector for unanswered Companion questions (used by CompanionPanel without subscribing to
 * streaming message deltas, phase ticks, outbox, or draft edits).
 */
export function useCompanionPendingQuestions(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const prevRef = useRef<readonly CompanionPublicMessage[]>(EMPTY_PENDING_QUESTIONS);

  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
      ),
    [hostStore, companionId, tabHidden],
  );
  const read = useCallback((): readonly CompanionPublicMessage[] => {
    if (!companionId) return EMPTY_PENDING_QUESTIONS;
    const conv =
      hostStore.getCompanionConversation?.(companionId) ?? hostStore.getState().companionConversations?.[companionId];
    const msgs = conv?.messages;
    if (!msgs || msgs.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    const next = msgs.filter(isUnansweredQuestion);
    const prev = prevRef.current;
    if (next.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    if (next.length === prev.length && next.every((m, idx) => m === prev[idx])) {
      return prev;
    }
    prevRef.current = next;
    return next;
  }, [hostStore, companionId]);

  const questions = useSyncExternalStore(subscribe, read, read);

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.choice.answer", {
        companionId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, companionId],
  );

  return { questions, answerChoice };
}

/** Companion Matters hook (`active`, `blocked`, `resolved`, `archived`) + CRUD commands. */
export function useCompanionMatters(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const dest = useUi((s) => s.dest);
  const companionView = useUi((s) => s.companionView);
  const primary = useHostTree((s) => s.primaryCompanionId);
  const companionActiveMatterSlug = useUi((s) => {
    if (!companionId) return null;
    const targets = s.companionTalkTargets;
    return targets[companionId] !== undefined
      ? targets[companionId]
      : companionId === primary
        ? (targets["-"] ?? null)
        : null;
  });
  const companionPanelTab = useUi((s) => s.rtab.companion ?? "activity");
  const rightOpen = useUi((s) => s.right);
  const matters = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionMatters?.[companionId] ?? EMPTY_MATTERS) : EMPTY_MATTERS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionMatters?.[companionId] ?? EMPTY_MATTERS) : EMPTY_MATTERS),
      [hostStore, companionId],
    ),
  );

  const loadMatters = useCallback(
    async (force = false) => {
      if (!companionId) return [];
      const hasCached = hostStore.getState().companionMatters?.[companionId] !== undefined;
      const res = await runDedupedLoad(
        hostStore,
        `matters:${companionId}`,
        hasCached ? COMPANION_MATTERS_TTL_MS : 0,
        async () => (await hostStore.loadCompanionMatters?.(companionId)) ?? [],
        force,
      );
      return res ?? hostStore.getState().companionMatters?.[companionId] ?? [];
    },
    [hostStore, companionId],
  );

  const refresh = useCallback(() => loadMatters(true), [loadMatters]);

  // Defer eager `/matters` fetch when switching Companions in Talk view unless Matters/Activity/active matter is visible.
  const shouldAutoFetch =
    !tabHidden &&
    dest === "companion" &&
    (companionView !== "talk" ||
      companionActiveMatterSlug !== null ||
      (rightOpen && (companionPanelTab === "activity" || companionPanelTab === "work")));

  useEffect(() => {
    if (!companionId || !shouldAutoFetch) return;
    void loadMatters(false);
  }, [loadMatters, companionId, shouldAutoFetch]);

  const activeMatters = useMemo(() => matters.filter((m) => m.status !== "archived"), [matters]);
  const archivedMatters = useMemo(() => matters.filter((m) => m.status === "archived"), [matters]);

  const createMatter = useCallback(
    async (input: Omit<CommandInput<"companion.matter.create">, "companionId">) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.create", { companionId, ...input });
    },
    [hostStore, companionId],
  );

  const updateMatter = useCallback(
    async (matterId: string, patch: Omit<CommandInput<"companion.matter.update">, "companionId" | "matterId">) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.update", { companionId, matterId, ...patch });
    },
    [hostStore, companionId],
  );

  const resolveMatter = useCallback(
    async (matterId: string, summary?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.resolve", {
        companionId,
        matterId,
        ...(summary ? { summary } : {}),
      });
    },
    [hostStore, companionId],
  );

  const archiveMatter = useCallback(
    async (matterId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.archive", { companionId, matterId });
    },
    [hostStore, companionId],
  );

  return {
    matters,
    activeMatters,
    companionActiveMatterSlug,
    archivedMatters,
    refresh,
    createMatter,
    updateMatter,
    resolveMatter,
    archiveMatter,
  };
}

/** Companion Workers hook + start/send/stop/archive commands. */
export function useCompanionWorkers(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const workers = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionWorkers?.[companionId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionWorkers?.[companionId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, companionId],
    ),
  );

  const loadWorkers = useCallback(
    async (force = false) => {
      if (!companionId) return [];
      const cached = hostStore.getState().companionWorkers?.[companionId];
      return (
        (await runDedupedLoad(
          hostStore,
          `workers:${companionId}`,
          cached ? COMPANION_WORKERS_TTL_MS : 0,
          async () => hostStore.loadCompanionWorkers?.(companionId),
          force,
        )) ??
        cached ??
        []
      );
    },
    [hostStore, companionId],
  );
  const refresh = useCallback(() => loadWorkers(true), [loadWorkers]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    // Keep the last projection usable while the Host is unreachable.
    void loadWorkers().catch(() => {});
  }, [companionId, loadWorkers, tabHidden]);

  const activeWorkers = useMemo(
    () => workers.filter((w) => w.status === "queued" || w.status === "running"),
    [workers],
  );

  const startWorker = useCallback(
    async (input: Omit<CommandInput<"companion.worker.start">, "companionId">) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.start", { companionId, ...input });
    },
    [hostStore, companionId],
  );

  const sendWorker = useCallback(
    async (workerId: string, text: string, commandId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.send", { companionId, workerId, text }, commandId);
    },
    [hostStore, companionId],
  );

  const stopWorker = useCallback(
    async (workerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.stop", { companionId, workerId });
    },
    [hostStore, companionId],
  );

  const archiveWorker = useCallback(
    async (workerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.archive", { companionId, workerId });
    },
    [hostStore, companionId],
  );

  return { workers, activeWorkers, refresh, startWorker, sendWorker, stopWorker, archiveWorker };
}

/** Companion Delegations hook (`local`, `peer_direct`, `client_relay`, `reply`, `cancel`, `targets`). */
export function useCompanionDelegations(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const delegations = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionDelegations?.[companionId] ?? EMPTY_DELEGATIONS)
          : EMPTY_DELEGATIONS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionDelegations?.[companionId] ?? EMPTY_DELEGATIONS)
          : EMPTY_DELEGATIONS,
      [hostStore, companionId],
    ),
  );

  const [targets, setTargets] = useState<CompanionDelegationTarget[]>([]);
  const [loadingTargets, setLoadingTargets] = useState(false);

  const refresh = useCallback(async () => {
    if (!companionId) return [];
    return (
      (await runDedupedLoad(hostStore, `delegations:${companionId}`, 0, async () =>
        hostStore.loadCompanionDelegations?.(companionId),
      )) ?? []
    );
  }, [hostStore, companionId]);

  const refreshTargets = useCallback(async () => {
    if (!hostStore.client.companion) return [];
    setLoadingTargets(true);
    try {
      const state = hostStore.getState();
      const originHostId = companionId
        ? (state.allCompanions ?? state.companions ?? []).find(
            (c) => c.companionId === companionId || rawCompanionId(c.companionId) === rawCompanionId(companionId),
          )?.hostId
        : undefined;
      const list = originHostId
        ? await hostStore.client.companion.delegationTargets(originHostId)
        : await hostStore.client.companion.delegationTargets();
      setTargets(list);
      return list;
    } catch {
      return [];
    } finally {
      setLoadingTargets(false);
    }
  }, [companionId, hostStore]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  const hasRemoteDelegation = delegations.some((d) => d.transportMode !== "local");
  const fetchedTargetsForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!companionId || tabHidden || !hasRemoteDelegation || fetchedTargetsForRef.current === companionId) return;
    fetchedTargetsForRef.current = companionId;
    void refreshTargets();
  }, [companionId, hasRemoteDelegation, refreshTargets, tabHidden]);

  const startDelegation = useCallback(
    async (input: Omit<CommandInput<"companion.delegate.start">, "fromCompanionId">) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.start", { fromCompanionId: companionId, ...input });
    },
    [hostStore, companionId],
  );

  const replyDelegation = useCallback(
    async (delegationId: string, text: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.reply", { companionId, delegationId, text });
    },
    [hostStore, companionId],
  );

  const cancelDelegation = useCallback(
    async (delegationId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.cancel", { companionId, delegationId });
    },
    [hostStore, companionId],
  );

  return {
    delegations,
    targets,
    loadingTargets,
    refresh,
    refreshTargets,
    startDelegation,
    replyDelegation,
    cancelDelegation,
  };
}

/** Companion Turns hook for L2 Run Inspector & cancellation. */
export function useCompanionTurns(companionId: string | null | undefined, limit = 40) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const turns = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return [];
    return (await hostStore.loadCompanionTurns?.(companionId, limit)) ?? [];
  }, [hostStore, limit, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  const activeTurn = useMemo(() => foregroundCompanionTurn(turns), [turns]);

  const cancelTurn = useCallback(
    async (turnId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const resolvedTurnId = turnId ?? activeTurn?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: companionLocalMsg("companion.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "companion.turn.cancel", { companionId, turnId: resolvedTurnId });
    },
    [hostStore, companionId, activeTurn],
  );

  return { turns, activeTurn, refresh, cancelTurn };
}

/** Pending native permission requests for a Companion (live SSE + initial snapshot/read). */
export function useCompanionPermissions(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const permissions = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionPermissions?.[companionId] ?? EMPTY_PERMISSIONS)
          : EMPTY_PERMISSIONS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionPermissions?.[companionId] ?? EMPTY_PERMISSIONS)
          : EMPTY_PERMISSIONS,
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return EMPTY_PERMISSIONS;
    return (await hostStore.loadCompanionPermissions?.(companionId)) ?? EMPTY_PERMISSIONS;
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.permission.answer", { companionId, turnId, requestId, decision });
    },
    [hostStore, companionId],
  );

  return { permissions, refresh, answerPermission };
}

/** Published & shared Companion artifacts index (powers the Files -> Published Artifacts sub-tab). */
export function useCompanionArtifacts(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const [loading, setLoading] = useState(false);

  const artifacts = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId ? (hostStore.getState().companionArtifacts?.[companionId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId ? (hostStore.getState().companionArtifacts?.[companionId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS,
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return EMPTY_ARTIFACTS;
    setLoading(true);
    try {
      return (await hostStore.loadCompanionArtifacts?.(companionId)) ?? EMPTY_ARTIFACTS;
    } finally {
      setLoading(false);
    }
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  return { artifacts, loading, refresh };
}

/** Live SSE trace entries streamed for a running Companion turn. */
export function useCompanionLiveTrace(companionId: string | null | undefined, turnId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  return useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (turnId ? (hostStore.getState().companionLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
    useCallback(
      () => (turnId ? (hostStore.getState().companionLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
  );
}

/** L3 `TurnDetailView` paginated private trace reader with server-side `filter`. */
export function useCompanionTurnTrace(
  companionId: string | null | undefined,
  turnId: string | null | undefined,
  options?: { filter?: string; pageSize?: number },
) {
  const hostStore = useHostStore();
  const pageSize = options?.pageSize ?? 50;
  const filter = options?.filter ?? "";
  const [entries, setEntries] = useState<Record<string, unknown>[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [pending, setPending] = useState<"refresh" | "more" | null>(null);
  const request = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const offsetRef = useRef(0);

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (!companionId || !turnId || !hostStore.client.companion) return null;
      const offset = reset ? 0 : offsetRef.current;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setPending(reset ? "refresh" : "more");
      setError(null);
      try {
        // Skip a first read superseded during the same commit, including Strict Mode remounts.
        if (reset) {
          await Promise.resolve();
          if (signal.aborted) return null;
        }
        const page: CompanionTurnTracePage = await hostStore.client.companion.turnTrace(companionId, turnId, {
          signal,
          offset,
          limit: pageSize,
          ...(filter.trim() ? { filter: filter.trim() } : {}),
        });
        if (signal.aborted) return null;
        setEntries((prev) => (reset ? page.entries : [...prev, ...page.entries]));
        offsetRef.current = offset + page.entries.length;
        setTotal(page.total);
        setHasMore(page.hasMore);
        return page;
      } catch (err) {
        if (!signal.aborted) setError(formatUserError(err));
        return null;
      } finally {
        if (!signal.aborted) {
          request.current = null;
          setPending(null);
        }
      }
    },
    [filter, hostStore, pageSize, companionId, turnId],
  );

  useEffect(() => {
    offsetRef.current = 0;
    setEntries([]);
    setTotal(0);
    setHasMore(false);
    if (companionId && turnId) {
      void fetchPage(true);
    } else {
      setPending(null);
    }
    return () => request.current?.abort();
  }, [fetchPage, companionId, turnId]);

  const loadMore = useCallback(() => fetchPage(false), [fetchPage]);
  const refresh = useCallback(() => fetchPage(true), [fetchPage]);

  return {
    entries,
    total,
    hasMore,
    loading: pending !== null,
    loadingMore: pending === "more",
    error,
    loadMore,
    refresh,
  };
}

/** Strictly private three-tier Companion Memory (`MEMORY.md`, `memory/<topic>.md`, `memory/.archive/`) + silent run history & rollback hook. */
export function useCompanionMemory(companionId: string | null | undefined, options?: { tier?: CompanionMemoryTier }) {
  const hostStore = useHostStore();
  const tier = options?.tier;
  const tabHidden = useTabHidden();

  const memoryRuns = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionMemoryRuns?.[companionId] ?? EMPTY_MEMORY_RUNS)
          : EMPTY_MEMORY_RUNS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionMemoryRuns?.[companionId] ?? EMPTY_MEMORY_RUNS)
          : EMPTY_MEMORY_RUNS,
      [hostStore, companionId],
    ),
  );

  const cachedHot = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionHotMemory?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionHotMemory?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
  );

  const [overview, setOverview] = useState<CompanionMemoryOverview | null>(cachedHot?.overview ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!companionId || !hostStore.client.companion) return null;
    setLoading(true);
    setError(null);
    try {
      const [ov] = await Promise.all([
        hostStore.client.companion.memory(companionId, tier ? { tier } : undefined),
        ...(tier ? [] : [hostStore.loadCompanionHotMemory?.(companionId)]),
      ]);
      setOverview(ov);
      return ov;
    } catch (err) {
      setError(formatUserError(err));
      const hotFallback = hostStore.getState().companionHotMemory?.[companionId] ?? null;
      if (hotFallback?.overview) {
        setOverview(hotFallback.overview);
      }
      return null;
    } finally {
      setLoading(false);
    }
  }, [hostStore, companionId, tier]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  const readMemoryFile = useCallback(
    async (relPath: string): Promise<CompanionMemoryFileContent | null> => {
      if (!companionId || !hostStore.client.companion) return null;
      const file = await hostStore.client.companion.memoryFile(companionId, relPath);
      void refresh();
      return file;
    },
    [hostStore, companionId, refresh],
  );

  const writeMemory = useCallback(
    async (input: {
      tier: "hot" | "warm";
      topic?: string;
      relPath?: string;
      title?: string;
      content: string;
      mode?: "replace" | "append";
      pinned?: boolean;
      expires?: string | null;
      indexSummary?: string;
      indexKeywords?: string[];
    }) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.write", {
        companionId,
        tier: input.tier,
        ...(input.topic ? { topic: input.topic } : {}),
        ...(input.relPath ? { relPath: input.relPath } : {}),
        ...(input.title !== undefined ? { title: input.title } : {}),
        content: input.content,
        mode: input.mode ?? "replace",
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.expires !== undefined ? { expires: input.expires } : {}),
        ...(input.indexSummary ? { indexSummary: input.indexSummary } : {}),
        ...(input.indexKeywords?.length ? { indexKeywords: input.indexKeywords } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const pinMemory = useCallback(
    async (relPath: string, pinned: boolean) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.pin", { companionId, relPath, pinned });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const archiveMemory = useCallback(
    async (relPath: string, reason?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.archive", {
        companionId,
        relPath,
        ...(reason ? { reason } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const deleteMemory = useCallback(
    async (relPath: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.delete", { companionId, relPath });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const organizeMemory = useCallback(
    async (mode: "sweep" | "extract" = "extract", force = false) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.organize", { companionId, mode, force });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const rollbackMemoryRun = useCallback(
    async (runId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.rollback", { companionId, runId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const resolveMemoryConflict = useCallback(
    async (runId: string, conflictId: string, decision: "keep_existing" | "accept_proposed" | "dismiss") => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.memory.resolve_conflict", {
        companionId,
        runId,
        conflictId,
        decision,
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  return {
    overview,
    files: overview?.files ?? [],
    hotMemory: cachedHot,
    runs: memoryRuns.length > 0 ? memoryRuns : (overview?.recentRuns ?? EMPTY_MEMORY_RUNS),
    pendingConflicts: overview?.pendingConflicts ?? [],
    loading,
    error,
    refresh,
    readMemoryFile,
    writeMemory,
    pinMemory,
    archiveMemory,
    deleteMemory,
    organizeMemory,
    rollbackMemoryRun,
    resolveMemoryConflict,
  };
}

/** Triggers, TriggerRun anti-storm audit log, dry-run preview, test & public hook rotation. */
export function useCompanionTriggers(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
      ),
    [hostStore, companionId, tabHidden],
  );

  const triggers = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (companionId ? (hostStore.getState().companionTriggers?.[companionId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTriggers?.[companionId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, companionId],
    ),
  );

  const runs = useSyncExternalStore(
    subscribe,
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionTriggerRuns?.[companionId] ?? EMPTY_TRIGGER_RUNS)
          : EMPTY_TRIGGER_RUNS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionTriggerRuns?.[companionId] ?? EMPTY_TRIGGER_RUNS)
          : EMPTY_TRIGGER_RUNS,
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return;
    await Promise.all([
      hostStore.loadCompanionTriggers?.(companionId),
      hostStore.loadCompanionTriggerRuns?.(companionId, { limit: 100 }),
    ]);
  }, [hostStore, companionId]);

  const refreshRuns = useCallback(
    async (triggerId?: string, limit = 100) => {
      if (!companionId) return [];
      return (
        (await hostStore.loadCompanionTriggerRuns?.(companionId, { ...(triggerId ? { triggerId } : {}), limit })) ?? []
      );
    },
    [hostStore, companionId],
  );

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  const upsertTrigger = useCallback(
    async (trigger: CompanionTriggerRuleInput) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.trigger.upsert", { companionId, trigger });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const enableTrigger = useCallback(
    async (triggerId: string, enabled: boolean) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.trigger.enable", { companionId, triggerId, enabled });
    },
    [hostStore, companionId],
  );

  const removeTrigger = useCallback(
    async (triggerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.trigger.remove", { companionId, triggerId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const testTrigger = useCallback(
    async (triggerId: string, payload?: Record<string, unknown>) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.trigger.test", {
        companionId,
        triggerId,
        ...(payload ? { payload } : {}),
      });
      if (!res.error) void refreshRuns(triggerId);
      return res;
    },
    [hostStore, companionId, refreshRuns],
  );

  const previewTrigger = useCallback(
    async (
      triggerId: string,
      payload?: Record<string, unknown>,
      eventId?: string,
    ): Promise<CompanionTriggerPreviewResult | null> => {
      if (!companionId || !hostStore.client.companion) return null;
      return hostStore.client.companion.triggerPreview(
        companionId,
        triggerId,
        payload,
        eventId ? { eventId } : undefined,
      );
    },
    [hostStore, companionId],
  );

  const rotatePublicHook = useCallback(
    async (triggerId: string, enable?: boolean) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.webhook.rotatePublicHook", {
        companionId,
        triggerId,
        ...(enable !== undefined ? { enable } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  return {
    triggers,
    runs,
    refresh,
    refreshRuns,
    upsertTrigger,
    enableTrigger,
    removeTrigger,
    testTrigger,
    previewTrigger,
    rotatePublicHook,
  };
}

/** Notification rules (`CompanionNotificationRule`) and delivery receipts (`CompanionNotificationDelivery`). */
export function useCompanionNotifications(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const deliveries = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionNotifications?.[companionId] ?? EMPTY_DELIVERIES)
          : EMPTY_DELIVERIES,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionNotifications?.[companionId] ?? EMPTY_DELIVERIES)
          : EMPTY_DELIVERIES,
      [hostStore, companionId],
    ),
  );

  const [rules, setRules] = useState<CompanionNotificationRule[]>([]);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    if (!companionId || !hostStore.client.companion) return;
    setLoading(true);
    try {
      const [nextRules] = await Promise.all([
        hostStore.client.companion.notificationRules(companionId),
        hostStore.loadCompanionNotificationDeliveries?.(companionId, 100),
      ]);
      setRules(nextRules);
    } finally {
      setLoading(false);
    }
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!companionId) return;
    void refresh();
  }, [companionId, refresh]);

  const updateRule = useCallback(
    async (input: CommandInput<"companion.notify.rule.update">) => {
      const res = await runCommand(hostStore, "companion.notify.rule.update", input);
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, refresh],
  );

  const testWebhook = useCallback(
    async (input: CommandInput<"companion.notify.webhook.test">) => {
      const res = await runCommand(hostStore, "companion.notify.webhook.test", input);
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, refresh],
  );

  return { rules, deliveries, loading, refresh, updateRule, testWebhook };
}

/** Companion directory file & content inspection hook (`GET /api/companions/:companionId/files`). */
export function useCompanionFiles(companionId: string | null | undefined, path = "") {
  const hostStore = useHostStore();
  const [read, setRead] = useState<{ owner: string; result?: CompanionFilesResult; error?: string }>({ owner: "" });
  const seq = useRef(0);
  const owner = JSON.stringify([companionId, path]);
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const refresh = useCallback(async () => {
    if (currentOwner.current !== owner || !companionId || !path || !hostStore.client.companion) return;
    const ticket = ++seq.current;
    setRead({ owner });
    try {
      const result = await hostStore.client.companion.files(companionId, path);
      if (seq.current === ticket && result.path === path) setRead({ owner, result });
    } catch (err) {
      if (seq.current === ticket) setRead({ owner, error: formatUserError(err) });
    }
  }, [hostStore, path, companionId, owner]);
  useEffect(() => {
    void refresh();
    return () => {
      seq.current++;
    };
  }, [refresh]);
  return {
    result: read.owner === owner ? read.result : null,
    error: read.owner === owner ? read.error : null,
    refresh,
  };
}

// Reuse the dimensions decoded by the draft thumbnail before upload finishes.
export const draftImageRatios = new WeakMap<File, number>();

function artifactCacheKeys(host: HostStore, companionId: string, artifactId: string, variant: "thumb" | "full") {
  const scope = host.scopeForResource?.(companionId) ?? null;
  const scopeKey = scope ? cacheScopeKey(scope) : "anon";
  return { scope, scopeKey, poolKey: `companion-art:${companionId}:${artifactId}:${variant}` };
}

/** The modal owns its own URL, but can reuse the immutable bytes held by the message. */
export function visibleArtifactBlob(host: HostStore, companionId: string, artifactId: string) {
  const { scopeKey, poolKey } = artifactCacheKeys(host, companionId, artifactId, "full");
  const url = mediaUrlPool.peek(scopeKey, poolKey);
  return url ? mediaUrlPool.leasedBlob(url) : undefined;
}

/** Fetches and pools a Companion artifact via the owning Host's media scheduler. */
export function useCompanionArtifactUrl(
  companionId: string | null | undefined,
  artifactId: string | null | undefined,
  options?: { variant?: "thumb" | "full"; priority?: MediaPriority; enabled?: boolean },
) {
  const hostStore = useHostStore();
  const variant = options?.variant ?? "thumb";
  const priority: MediaPriority = options?.priority ?? (variant === "thumb" ? 2 : 0);
  const enabled = options?.enabled ?? true;
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const retry = useCallback(() => setRetrySeq((n) => n + 1), []);

  useLayoutEffect(() => {
    if (!enabled || !companionId || !artifactId || !hostStore.client.companion) {
      setUrl(null);
      setLoading(false);
      setError(null);
      return;
    }
    const { scope, scopeKey, poolKey } = artifactCacheKeys(hostStore, companionId, artifactId, variant);
    if (retrySeq === 0) {
      const retained = mediaUrlPool.retain(scopeKey, poolKey);
      if (retained) {
        setUrl(retained);
        setLoading(false);
        setError(null);
        return () => {
          mediaUrlPool.release(retained);
        };
      }
    }

    setUrl(null);
    const controller = new AbortController();
    let acquired: string | null = null;
    setLoading(true);
    setError(null);
    const scheduler = hostStore.mediaSchedulerForResource?.(companionId) ?? hostStore.mediaScheduler;
    const client = hostStore.client.companion;
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void client
        .artifact(companionId, artifactId, {
          variant,
          signal: controller.signal,
          ...(scheduler ? { scheduler } : {}),
          scope,
          priority,
        })
        .then((blob) => {
          if (controller.signal.aborted) return;
          const nextUrl = mediaUrlPool.acquire(scopeKey, poolKey, blob);
          acquired = nextUrl;
          setUrl(nextUrl);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setError(formatUserError(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    });

    return () => {
      controller.abort();
      if (acquired) mediaUrlPool.release(acquired);
    };
  }, [artifactId, enabled, hostStore, companionId, priority, retrySeq, variant]);

  return { url, blob: url ? mediaUrlPool.leasedBlob(url) : undefined, loading, error, retry };
}

/** Voice STT/TTS helpers honoring `HostCompanionDefaults.voice`, `CompanionInstanceConfig.voiceOverride`, and quiet hours. */
export function useCompanionVoice(config?: CompanionInstanceConfig | null, defaults?: HostCompanionDefaults | null) {
  const hostStore = useHostStore();
  const api = useShell();
  const t = useT();
  const [transcribing, setTranscribing] = useState(false);
  const activeSpeech = useActiveSpeechState();
  const entry = useRef<string | null>(null);
  const speakingMessageId =
    activeSpeech.id === entry.current && entry.current?.startsWith("companion:")
      ? entry.current.slice("companion:".length)
      : null;
  const stopSpeaking = useCallback(() => {
    if (entry.current) stopSpeechIfActive(entry.current);
  }, []);
  useEffect(() => {
    void primeVoiceConfig(hostStore.client);
    return stopSpeaking;
  }, [hostStore, stopSpeaking]);

  const inQuietHours = useMemo(() => {
    if (config?.quietHoursOverride === "off") return false;
    if (config?.quietHoursOverride === "on") return true;
    return isHostWithinQuietHours(defaults ?? null);
  }, [config?.quietHoursOverride, defaults]);

  const sttEnabled = defaults?.voice?.sttEnabled ?? true;
  const ttsEnabled = defaults?.voice?.ttsEnabled ?? false;
  const voiceId = config?.voiceOverride?.voiceId ?? defaults?.voice?.defaultVoiceId ?? null;
  const autoReadSetting =
    config?.voiceOverride?.autoRead === "on"
      ? true
      : config?.voiceOverride?.autoRead === "off"
        ? false
        : (defaults?.voice?.autoReadReplies ?? false);
  const autoReadReplies = autoReadSetting && ttsEnabled && !inQuietHours;

  const transcribe = useCallback(
    async (input: {
      audioBase64: string;
      mime: string;
      fileName?: string;
      language?: string;
    }): Promise<VoiceTranscribeResult | null> => {
      if (!hostStore.client.transcribeVoiceAudio) return null;
      setTranscribing(true);
      try {
        return await hostStore.client.transcribeVoiceAudio(input);
      } finally {
        setTranscribing(false);
      }
    },
    [hostStore],
  );

  const speak = useCallback(
    (messageId: string, text: string) => {
      entry.current = `companion:${messageId}`;
      void speakEntryMarkdown({
        entryId: entry.current,
        markdown: text,
        client: hostStore.client,
        voiceOverride: voiceId,
        onUnsupported: () => api.overlays.toast(t("chat.ttsUnsupported"), { kind: "info" }),
        onError: (error) => api.overlays.toast(formatUserError(error, t), { kind: "err" }),
      });
    },
    [api.overlays, hostStore, t, voiceId],
  );

  return useMemo(
    () => ({
      sttEnabled,
      ttsEnabled,
      autoReadReplies,
      voiceId,
      inQuietHours,
      transcribing,
      speakingMessageId,
      transcribe,
      speak,
      stopSpeaking,
    }),
    [
      sttEnabled,
      ttsEnabled,
      autoReadReplies,
      voiceId,
      inQuietHours,
      transcribing,
      speakingMessageId,
      transcribe,
      speak,
      stopSpeaking,
    ],
  );
}

/** Comprehensive v2.0 Companion command actions for Views, Onboarding, Switcher, Settings & Wizards. */
export function useCompanionActions() {
  const api = useShell();
  const t = useT();

  const isAnyHostLive = useCallback(() => {
    const s = api.host.getState();
    return s.connection === "live" || Boolean(s.hostSources?.some((src) => src.connection === "live"));
  }, [api.host]);

  const toastOffline = useCallback(() => {
    api.overlays.toast(t("companion.actionRequiresHost"), {
      kind: "err",
      action: { label: t("host.openSettings"), run: () => api.openSettings("host") },
    });
  }, [api, t]);

  const exec = useCallback(
    async <T extends CommandType>(
      type: T,
      input: CommandInput<T>,
      options?: { silent?: boolean; hostId?: string | null; successToast?: string },
    ): Promise<CommandOutcome> => {
      if (!isAnyHostLive()) {
        const message = t("companion.actionRequiresHost");
        if (!options?.silent) toastOffline();
        return { receipt: null, error: message, transportUnknown: false };
      }
      const outcome = await runCompanionCommand(api.host, type, input, options?.hostId);
      if (outcome.error && !options?.silent) {
        api.overlays.toast(formatUserError(outcome.error, t), { kind: "err" });
      } else if (!outcome.error && options?.successToast) {
        api.overlays.toast(options.successToast, { kind: "ok" });
      }
      return outcome;
    },
    [api.host, api.overlays, isAnyHostLive, t, toastOffline],
  );

  const resolveActiveCompanionId = useCallback(
    (explicitCompanionId?: string | null): string | null => {
      if (explicitCompanionId) return explicitCompanionId;
      const uiCompanionId = api.ui.getState().selectedCompanionRef?.companionId;
      if (uiCompanionId) return uiCompanionId;
      const hs = api.host.getState();
      const list = hs.allCompanions ?? hs.companions ?? [];
      return list.find((p) => p.companionId === hs.primaryCompanionId)?.companionId ?? list[0]?.companionId ?? null;
    },
    [api.host, api.ui],
  );

  const setView = useCallback(
    (
      companionView: CompanionViewId,
      opts?: { companionId?: string | null; beside?: OpenBesideOption; matterSlug?: string | null },
    ) => {
      openCompanionViewTab(api, companionView, opts);
    },
    [api],
  );

  const openStudio = useCallback(
    (companionId?: string | null, opts?: { beside?: OpenBesideOption }) => {
      openCompanionViewTab(api, "studio", {
        ...(companionId !== undefined ? { companionId } : {}),
        ...(opts?.beside !== undefined ? { beside: opts.beside } : {}),
      });
    },
    [api],
  );

  const openFile = useCallback(
    (
      path: string,
      opts?: {
        companionId?: string | null;
        workspaceId?: string;
        line?: number;
        endLine?: number;
        beside?: OpenBesideOption;
      },
    ) => {
      const targetWs =
        opts?.workspaceId ??
        (() => {
          const targetCompanionId = resolveActiveCompanionId(opts?.companionId);
          return targetCompanionId ? companionFsWorkspaceId(targetCompanionId) : null;
        })();
      if (!targetWs) return;
      openWorkspaceFile(api, {
        workspaceId: targetWs,
        path,
        ...(opts?.line !== undefined ? { line: opts.line } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        beside: opts?.beside ?? true,
      });
    },
    [api, resolveActiveCompanionId],
  );

  const selectCompanion = useCallback(
    (ref: CompanionRef | null) => {
      api.ui.getState().set((s) => ({
        selectedCompanionRef: ref,
        companionPeekRunId: sameCompanionRef(s.selectedCompanionRef, ref) ? s.companionPeekRunId : null,
      }));
    },
    [api.ui],
  );

  /** Opens the Companion right sidebar on a tab (docked or as a sheet, per layout tier). */
  const openPanel = useCallback((tab: CompanionPanelTab) => api.setRtab(tab), [api]);

  /** Trace views follow the same opening preference as other Companion links. */
  const peekRun = useCallback(
    (companionPeekRunId: string | null, companionId?: string | null) => {
      api.ui.getState().set(() => ({ companionPeekRunId }));
      if (companionPeekRunId) {
        const targetCompanionId = resolveActiveCompanionId(companionId);
        if (targetCompanionId) {
          const key = companionTurnKey(targetCompanionId, companionPeekRunId);
          // A progress tab may already be behind the chat in this pane.
          const existing = paneOfKey(api.group(api.ui.getState(), "companion"), key);
          api.openTab(key, { dest: "companion", beside: !existing });
        }
      }
    },
    [api, resolveActiveCompanionId],
  );

  const openMatter = useCallback(
    (slug: string | null, owner?: string | null) => {
      const id = resolveActiveCompanionId(owner);
      if (!id) return;
      api.ui.getState().set((s) => ({ companionTalkTargets: { ...s.companionTalkTargets, [id]: slug } }));
    },
    [api.ui, resolveActiveCompanionId],
  );

  const configure = useCallback(
    async (
      companionIdOrPatch: string | CompanionConfigurePatch,
      patchOrOpts?: CompanionConfigurePatch | { silent?: boolean; hostId?: string | null },
      maybeOpts?: { silent?: boolean; hostId?: string | null },
    ): Promise<CommandOutcome> => {
      const s = api.host.getState();
      const targetCompanionId =
        typeof companionIdOrPatch === "string"
          ? companionIdOrPatch
          : (api.ui.getState().selectedCompanionRef?.companionId ??
            s.primaryCompanionId ??
            s.companions[0]?.companionId ??
            "");
      const patch =
        typeof companionIdOrPatch === "string" ? (patchOrOpts as CompanionConfigurePatch) : companionIdOrPatch;
      const options =
        typeof companionIdOrPatch === "string"
          ? maybeOpts
          : (patchOrOpts as { silent?: boolean; hostId?: string | null } | undefined);
      if (!targetCompanionId) {
        return { receipt: null, error: t("companion.switcher.empty"), transportUnknown: false };
      }
      return exec("companion.configure", { companionId: targetCompanionId, patch }, options);
    },
    [api.host, api.ui, exec, t],
  );

  const createCompanion = useCallback(
    (input: CommandInput<"companion.create">, options?: { hostId?: string | null; silent?: boolean }) =>
      exec("companion.create", input, options),
    [exec],
  );

  const setPrimary = useCallback(
    (companionId: string, options?: { silent?: boolean; successToast?: string }) =>
      exec("companion.setPrimary", { companionId }, options),
    [exec],
  );

  const togglePin = useCallback(
    (companionId: string, pinned: boolean) =>
      exec("companion.configure", { companionId, patch: { pinned } }, { silent: true }),
    [exec],
  );

  const resetSession = useCallback(
    (companionId: string, reason?: string) =>
      exec(
        "companion.session.reset",
        { companionId, ...(reason ? { reason } : {}) },
        { successToast: t("companion.session.resetDone") },
      ),
    [exec, t],
  );

  const markRead = useCallback(
    (companionId: string, lastReadSeq: number) =>
      exec("companion.markRead", { companionId, lastReadSeq }, { silent: true }),
    [exec],
  );

  const retryTurn = useCallback(
    (companionId: string, turnId: string) => exec("companion.turn.retry", { companionId, turnId }),
    [exec],
  );
  const checkTurn = useCallback(
    (companionId: string, turnId: string) => exec("companion.turn.check", { companionId, turnId }),
    [exec],
  );
  const answerPermission = useCallback(
    (companionId: string, turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") =>
      exec("companion.permission.answer", { companionId, turnId, requestId, decision }),
    [exec],
  );

  const pauseCompanion = useCallback((companionId: string) => exec("companion.pause", { companionId }), [exec]);
  const resumeCompanion = useCallback((companionId: string) => exec("companion.resume", { companionId }), [exec]);
  const archiveCompanion = useCallback(
    (companionId: string, archived = true) => exec("companion.archive", { companionId, archived }),
    [exec],
  );
  const deleteCompanion = useCallback(
    async (companionId: string, deleteFiles = false, options?: { successToast?: string }) => {
      const outcome = await exec("companion.delete", { companionId, deleteFiles }, options);
      if (!outcome.error) {
        const hs = api.host.getState();
        const remaining = (hs.allCompanions ?? hs.companions ?? []).filter((p) => p.companionId !== companionId);
        const nextPrimaryId =
          (outcome.receipt?.result as { nextPrimaryCompanionId?: string } | undefined)?.nextPrimaryCompanionId ?? null;
        const fallback =
          (nextPrimaryId
            ? remaining.find(
                (p) =>
                  p.companionId === nextPrimaryId || rawCompanionId(p.companionId) === rawCompanionId(nextPrimaryId),
              )
            : null) ??
          remaining.find((p) => p.companionId === hs.primaryCompanionId && p.status !== "archived") ??
          remaining.find((p) => p.isPrimary && p.status !== "archived") ??
          remaining.find((p) => p.status !== "archived") ??
          remaining[0] ??
          null;
        api.ui.getState().set((s) => {
          const scopeKey = `companion@${companionId}`;
          const hasGroup = scopeKey in s.groups;
          const isSelected =
            s.selectedCompanionRef?.companionId === companionId ||
            (fallback === null && s.selectedCompanionRef !== null);
          if (!hasGroup && !isSelected) return {};
          const nextGroups = hasGroup
            ? Object.fromEntries(Object.entries(s.groups).filter(([k]) => k !== scopeKey))
            : s.groups;
          return {
            ...(hasGroup ? { groups: nextGroups } : {}),
            ...(isSelected
              ? { selectedCompanionRef: fallback ? toCompanionRef(fallback) : null, companionPeekRunId: null }
              : {}),
          };
        });
      }
      return outcome;
    },
    [api.host, api.ui, exec],
  );

  const bindDirectory = useCallback(
    (companionId: string, path: string, initializeIfMissing = true) =>
      exec(
        "companion.bindDirectory",
        { companionId, path, initializeIfMissing },
        { successToast: t("companion.dir.bound") },
      ),
    [exec, t],
  );

  const unbindDirectory = useCallback(
    (companionId: string) =>
      exec("companion.unbindDirectory", { companionId }, { successToast: t("companion.dir.unbound") }),
    [exec, t],
  );

  const grantWorkspace = useCallback(
    (
      companionId: string,
      input: Omit<CommandInput<"companion.grant.workspace">, "companionId">,
      opts?: { hostId?: string | null },
    ) => exec("companion.grant.workspace", { companionId, ...input }, opts),
    [exec],
  );

  const updateHostDefaults = useCallback(
    (patch: HostCompanionDefaultsPatch, hostId?: string | null) =>
      exec("companion.defaults.update", { patch }, hostId !== undefined ? { hostId } : undefined),
    [exec],
  );

  return {
    setView,
    openStudio,
    openFile,
    selectCompanion,
    openPanel,
    peekRun,
    openMatter,
    configure,
    createCompanion,
    setPrimary,
    togglePin,
    resetSession,
    markRead,
    retryTurn,
    checkTurn,
    answerPermission,
    pauseCompanion,
    resumeCompanion,
    archiveCompanion,
    deleteCompanion,
    bindDirectory,
    unbindDirectory,
    grantWorkspace,
    updateHostDefaults,
    exec,
  };
}

export function usePatReaction(
  speciesId: string,
  locale: CompanionLocale,
  customLines?: readonly string[] | undefined,
) {
  const [patted, setPatted] = useState(false);
  const [patTier, setPatTier] = useState<"gentle" | "delighted" | "cozy">("gentle");
  const [squished, setSquished] = useState(false);
  const [bubble, setBubble] = useState<string | null>(null);
  const countRef = useRef(0);
  const comboRef = useRef(0);
  const lastPatAtRef = useRef(0);
  const holdTriggeredRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patFrame = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    },
    [],
  );

  const triggerReaction = useCallback(
    (kind: "tap" | "hold") => {
      const now = Date.now();
      countRef.current += 1;
      if (kind === "tap") {
        comboRef.current = now - lastPatAtRef.current < 2400 ? comboRef.current + 1 : 1;
        lastPatAtRef.current = now;
      } else {
        comboRef.current = 1;
        lastPatAtRef.current = now;
      }
      const nextTier: "gentle" | "delighted" | "cozy" =
        kind === "hold" ? "cozy" : comboRef.current >= 3 ? "delighted" : "gentle";
      setPatTier(nextTier);
      setPatted(false);
      // Only the latest tap may restart the pose. A hidden tab can suspend
      // the frame until after the reaction has already expired.
      if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
      patFrame.current = requestAnimationFrame(() => {
        patFrame.current = null;
        setPatted(true);
      });
      setBubble(
        pickPatLine(speciesId, locale, countRef.current, {
          combo: comboRef.current,
          kind,
          customLines,
        }),
      );
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      timerRef.current = setTimeout(
        () => {
          if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
          patFrame.current = null;
          setPatted(false);
        },
        nextTier === "delighted" ? 900 : 760,
      );
      bubbleRef.current = setTimeout(() => setBubble(null), 2600);
    },
    [customLines, locale, speciesId],
  );

  const pat = useCallback(() => {
    if (holdTriggeredRef.current) {
      holdTriggeredRef.current = false;
      return;
    }
    triggerReaction("tap");
  }, [triggerReaction]);

  const onPointerDown = useCallback(() => {
    holdTriggeredRef.current = false;
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      holdTriggeredRef.current = true;
      setSquished(true);
    }, 240);
  }, []);

  const releaseHold = useCallback(
    (triggerCozy: boolean) => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdTriggeredRef.current) {
        setSquished(false);
        if (triggerCozy) triggerReaction("hold");
        else holdTriggeredRef.current = false;
      }
    },
    [triggerReaction],
  );

  const pressHandlers = useMemo(
    () => ({
      onPointerDown,
      onPointerUp: () => releaseHold(true),
      onPointerLeave: () => releaseHold(false),
      onPointerCancel: () => releaseHold(false),
    }),
    [onPointerDown, releaseHold],
  );

  return { patted, patTier, squished, bubble, pat, pressHandlers };
}

export type { CompanionDelegationTarget, CompanionOutboxItem };
