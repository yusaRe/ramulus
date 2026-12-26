// HostStore binding. The Workbench reads Host state only through these hooks and writes only through
// store.command(). Selectors must return values that are stable between store updates.

import {
  CommandOutcomeUnknownError,
  type ConversationState,
  conversationChangeHint,
  conversationLayout,
  type HostState,
  type HostStore,
} from "@ramulus/client";
import type { CommandInput, CommandType, Item, Receipt } from "@ramulus/core";
import {
  type Context,
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { projectDeviceStore, usesDeviceLibrary } from "./device-management/projection.ts";
import { formatUserError } from "./errors.ts";
import { useTabHidden } from "./shell/context.ts";
import { useStreamHidden } from "./workbench/use-now.ts";

const HOST_CTX_KEY = Symbol.for("@ramulus/workbench-ui/HostContext");
const g = globalThis as Record<symbol, Context<HostStore | null> | undefined>;
if (!g[HOST_CTX_KEY]) {
  g[HOST_CTX_KEY] = createContext<HostStore | null>(null);
}
export const HostContext: Context<HostStore | null> = g[HOST_CTX_KEY];

export function HostProvider({ store, children }: { store: HostStore; children: ReactNode }) {
  // Only a directory can change its source list. A single Host has a fixed client identity.
  const watchSources = store.directory && !store.client?.deviceGrant;
  const remote = useSyncExternalStore(
    watchSources ? (store.subscribeTree ?? store.subscribe) : noopSubscribe,
    () => usesDeviceLibrary(store),
    () => usesDeviceLibrary(store),
  );
  const projection = useMemo(() => (remote ? projectDeviceStore(store) : store), [store, remote]);
  return <HostContext.Provider value={projection}>{children}</HostContext.Provider>;
}

export function useOptionalHostStore(): HostStore | null {
  return useContext(HostContext);
}

export function useHostStore(): HostStore {
  const store = useContext(HostContext);
  if (!store) throw new Error("HostProvider missing");
  return store;
}

export function useHost<T>(selector: (s: HostState) => T): T {
  const store = useHostStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

const noopSubscribe = () => () => {};

const identityHostState = (s: HostState) => s;

/**
 * Granular Host tree subscription (workspaces, agents, runs, connection, executors, etc.).
 * Does NOT fire on streaming conversation text deltas so Sidebar/Header/Tabs stay zero-re-render.
 */
export function useHostTree(): HostState;
export function useHostTree<T>(selector: (s: HostState) => T): T;
export function useHostTree<T = HostState>(
  selector: (s: HostState) => T = identityHostState as (s: HostState) => T,
): T {
  const store = useHostStore();
  const sub = store.subscribeTree ?? store.subscribe;
  return useSyncExternalStore(
    sub,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}

/**
 * Like `useHostTree`, but pauses subscriptions and returns the last snapshot while the surrounding
 * keep-alive tab is hidden (`useTabHidden() === true`). Resumes and catches up immediately on reveal.
 */
export function useVisibleHostTree<T>(selector: (s: HostState) => T): T {
  const store = useHostStore();
  const hidden = useTabHidden();
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const frozenRef = useRef<{ store: HostStore; value: T } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (hidden) return noopUnsub;
      return (store.subscribeTree ?? store.subscribe)(listener);
    },
    [hidden, store],
  );
  const getSnapshot = useCallback(() => {
    const frozen = frozenRef.current;
    if (hidden && frozen && frozen.store === store) return frozen.value;
    const next = selectorRef.current(store.getState());
    if (!frozen || frozen.store !== store || !Object.is(frozen.value, next)) {
      frozenRef.current = { store, value: next };
    }
    return next;
  }, [hidden, store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Like `useHostTree`, returning `fallback` when rendered outside `HostProvider` (e.g. isolated previews/tests). */
export function useOptionalHostTree<T>(selector: (s: HostState) => T, fallback: T): T {
  const store = useContext(HostContext);
  const sub =
    store && typeof store.getState === "function" && typeof (store.subscribeTree ?? store.subscribe) === "function"
      ? (store.subscribeTree ?? store.subscribe)
      : noopSubscribe;
  const read = () => (store && typeof store.getState === "function" ? selector(store.getState()) : fallback);
  return useSyncExternalStore(sub, read, read);
}

const noopUnsub = () => {};

/**
 * Per-conversation granular subscription. Fires ONLY when `agentId`'s conversation changes.
 * Non-active panes and sibling conversations never re-render during high-rate streaming.
 */
function useConversationSnapshot<T>(
  store: HostStore | null,
  agentId: string | null | undefined,
  select: (conversation: ConversationState | undefined) => T,
  hidden: boolean,
): T {
  const frozenRef = useRef<{ store: HostStore | null; agentId: typeof agentId; value: T } | null>(null);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!agentId || !store || hidden) return noopUnsub;
      if (store.subscribeConversation) return store.subscribeConversation(agentId, listener);
      return store.subscribe(listener);
    },
    [agentId, hidden, store],
  );
  const getSnapshot = useCallback(() => {
    const frozen = frozenRef.current;
    const sameConversation = frozen && frozen.store === store && frozen.agentId === agentId;
    if (hidden && sameConversation) return frozen.value;
    const next = select(
      agentId && store ? (store.getConversation?.(agentId) ?? store.getState().conversations[agentId]) : undefined,
    );
    if (!sameConversation || !Object.is(frozen.value, next)) frozenRef.current = { store, agentId, value: next };
    return next;
  }, [agentId, hidden, select, store]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useConversation(agentId: string | null | undefined, layoutOnly = false): ConversationState | undefined {
  const store = useHostStore();
  const select = useCallback(
    (conversation: ConversationState | undefined) =>
      conversation && layoutOnly ? conversationLayout(conversation) : conversation,
    [layoutOnly],
  );
  return useConversationSnapshot(store, agentId, select, useTabHidden());
}

/** Selects one conversation item while ignoring unrelated item deltas. */
export function useConversationItem(
  agentId: string | null | undefined,
  itemId: string | null | undefined,
): Item | undefined {
  const store = useHostStore();
  const selectedRef = useRef<{
    itemId: string | null | undefined;
    item: Item | undefined;
    initialized: boolean;
  }>({
    itemId,
    item: undefined,
    initialized: false,
  });
  const select = useCallback(
    (conversation: ConversationState | undefined) => {
      if (selectedRef.current.itemId !== itemId) {
        selectedRef.current = { itemId, item: undefined, initialized: false };
      }
      if (!itemId) {
        selectedRef.current = { itemId, item: undefined, initialized: true };
        return undefined;
      }
      if (!conversation) {
        selectedRef.current = { itemId, item: undefined, initialized: false };
        return undefined;
      }
      const hint = conversationChangeHint(conversation);
      if (hint?.itemIds && !hint.itemIds.includes(itemId) && selectedRef.current.initialized) {
        return selectedRef.current.item;
      }
      if (hint?.itemId && hint.itemId !== itemId && selectedRef.current.initialized) {
        return selectedRef.current.item;
      }
      let next: Item | undefined;
      if (hint?.itemId === itemId && hint.itemIndex !== undefined && hint.itemIndex >= 0) {
        const indexed = conversation.items[hint.itemIndex];
        next = indexed?.id === itemId ? indexed : undefined;
      }
      if (!next) next = conversation.items.findLast((candidate) => candidate.id === itemId);
      selectedRef.current.item = next;
      selectedRef.current.initialized = true;
      return next;
    },
    [itemId],
  );
  return useConversationSnapshot(store, agentId, select, useTabHidden());
}

/** Subscribe a live row to its own text or output without invalidating the thread layout. */
export function useStreamingItem<T extends Item | undefined>(item: T, active: boolean): T {
  const store = useContext(HostContext);
  const position = useRef(-1);
  const select = useCallback(
    (conversation: ConversationState | undefined): T => {
      if (!active || !item || !conversation) return item;
      // The layout item can predate many deltas, and the last change hint
      // can belong to a sibling. Read this row from the current snapshot.
      // Only cache its position, validating it after prepends and reorders.
      const { items } = conversation;
      if (items[position.current]?.id !== item.id) {
        const hint = conversationChangeHint(conversation);
        const index = hint?.itemId === item.id ? hint.itemIndex : undefined;
        position.current =
          index !== undefined && items[index]?.id === item.id
            ? index
            : items.findLastIndex((candidate) => candidate.id === item.id);
      }
      const live = items[position.current];
      return live?.kind === item.kind ? (live as T) : item;
    },
    [active, item],
  );
  return useConversationSnapshot(store, active ? item?.agentId : undefined, select, useStreamHidden(active && !!item));
}

/**
 * Lazily hydrates full executor model catalogs (`GET /api/executors/models`) when `enabled` is true
 * and any executor still has `readiness.modelsOmitted` from a compact snapshot. Safe outside `HostProvider`.
 */
export function useEnsureExecutorModels(enabled = true, executor?: string): void {
  const store = useOptionalHostStore();
  const pending = useOptionalHostTree((s) => {
    if (!enabled) return "";
    if (executor === undefined) return s.executors.some((e) => e.readiness.modelsOmitted) ? "all" : "";
    const current = s.executors.find((e) => e.id === executor)?.readiness;
    return current?.modelsOmitted ? (current.modelRevision ?? "pending") : "";
  }, "");
  useEffect(() => {
    if (!pending || !store?.ensureExecutorModels) return;
    void store.ensureExecutorModels(executor).catch(() => {});
  }, [executor, pending, store]);
}

/**
 * Lazily hydrates deferred secondary snapshot slices (`library`, `reports`, `runs`, `specs`,
 * `vaultCredentials`, `agentProfiles`, `executorBindings`, `notifications`) on demand when `enabled` is true.
 */
export function useEnsureDeferredSnapshot(enabled = true): void {
  const store = useOptionalHostStore();
  const needsHydration = useOptionalHostTree((s) => s.deferredSlicesHydrated === false, false);
  useEffect(() => {
    if (!enabled || !needsHydration || !store?.ensureDeferredSnapshot) return;
    void store.ensureDeferredSnapshot().catch(() => {});
  }, [enabled, needsHydration, store]);
}

export interface CommandOutcome {
  receipt: Receipt | null;
  /** User-language error when rejected or when the request failed. */
  error: string | null;
  transportUnknown: boolean;
}

/** Sends a command; network failures become a friendly user-facing error string instead of throwing. */
export async function runCommand<T extends CommandType>(
  store: Pick<HostStore, "command">,
  type: T,
  input: CommandInput<T>,
  commandId?: string,
): Promise<CommandOutcome> {
  try {
    const receipt = await store.command(type, input, commandId);
    return {
      receipt,
      error: receipt.status === "rejected" ? formatUserError(receipt.error ?? receipt.status) : null,
      transportUnknown: false,
    };
  } catch (err) {
    return {
      receipt: null,
      error: formatUserError(err),
      transportUnknown: err instanceof CommandOutcomeUnknownError,
    };
  }
}
