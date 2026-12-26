// Shared React hook over HostStore.resources (ResourceCache):
// synchronous frame-0 peek(), single-flight dedupe, silent SWR revalidation,
// HostEvent invalidation subscriptions, and clean AbortController cancellation.
import { type HostStore, isTransientHostReadError, type ResourceEntry } from "@ramulus/client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { classifyUserError } from "../errors.ts";

export interface UseHostResourceOptions<T = unknown> {
  sizeOf?: (data: T) => number;
  staleTimeMs?: number;
  gcTimeMs?: number;
  tags?: readonly string[];
  enabled?: boolean;
  /** Keep the last resolved value visible while a new `key` loads instead of dropping `data` to `null`. */
  keepPreviousData?: boolean;
}

export interface HostResourceState<T> {
  data: T | null;
  loading: boolean;
  refreshing: boolean;
  /** True when `data` is a retained value from a previous key while the current key is loading. */
  isPreviousData: boolean;
  error: string | null;
  retryable?: boolean;
  refresh: (force?: boolean) => Promise<boolean>;
}

interface FetchStatus {
  host: HostStore;
  key: string | null;
  inFlight: boolean;
  refreshing: boolean;
  error: string | null;
  retryable?: boolean;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof DOMException && err.name === "AbortError") return true;
  return err instanceof Error && err.name === "AbortError";
}

function isEntryStale<T>(entry: ResourceEntry<T> | null, staleTimeMs?: number): boolean {
  if (!entry) return true;
  // Delegate positive staleness windows to ResourceCache (`entry.stale`), which scales them
  // by `staleMultiplier` (e.g. 2.5x on Relay/constrained links) to prevent SWR thrash.
  if (entry.stale) return true;
  if (staleTimeMs === 0) return true;
  return false;
}

export function useHostResource<T>(
  host: HostStore,
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options?: UseHostResourceOptions<T>,
): HostResourceState<T> {
  const enabled = options?.enabled ?? true;
  const keepPreviousData = options?.keepPreviousData ?? false;
  const staleTimeMs = options?.staleTimeMs;
  const gcTimeMs = options?.gcTimeMs;
  const sizeOf = options?.sizeOf;
  const tagsKey = options?.tags?.join("\0") ?? "";

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const tagsRef = useRef(options?.tags);
  tagsRef.current = options?.tags;
  const sizeOfRef = useRef(sizeOf);
  sizeOfRef.current = sizeOf;

  const revRef = useRef(0);
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!key || !host.resources) return () => {};
      return host.resources.subscribe(key, () => {
        revRef.current += 1;
        onStoreChange();
      });
    },
    [host, key],
  );

  const getSnapshot = useCallback(() => {
    const entry = key ? (host.resources?.peek(key) ?? null) : null;
    return `${revRef.current}:${entry ? `${entry.updatedAt}:${entry.stale ? 1 : 0}` : "none"}`;
  }, [host, key]);

  const cacheSnap = useSyncExternalStore(subscribe, getSnapshot, () => "0:none");

  // Synchronous cache read during render ensures frame-0 data with zero loading flash.
  const cached: ResourceEntry<T> | null = key ? (host.resources?.peek<T>(key) ?? null) : null;
  const lastResolvedRef = useRef<T | null>(null);
  if (cached !== null) {
    lastResolvedRef.current = cached.data;
  } else if (!keepPreviousData || !enabled || !key) {
    lastResolvedRef.current = null;
  }

  const [refreshReq, setRefreshReq] = useState<{ seq: number; force: boolean }>({ seq: 0, force: false });
  const consumedRefreshSeq = useRef(0);
  const nextRefreshSeqRef = useRef(0);
  const pendingRefreshRef = useRef<{ seq: number; resolve: (ok: boolean) => void } | null>(null);

  const [status, setStatus] = useState<FetchStatus>({
    host,
    key,
    inFlight: false,
    refreshing: false,
    error: null,
  });

  useEffect(
    () => () => {
      if (pendingRefreshRef.current) {
        pendingRefreshRef.current.resolve(false);
        pendingRefreshRef.current = null;
      }
    },
    [],
  );

  const refresh = useCallback((force?: boolean): Promise<boolean> => {
    const shouldForce = force !== false;
    if (pendingRefreshRef.current) {
      pendingRefreshRef.current.resolve(false);
      pendingRefreshRef.current = null;
    }
    const seq = ++nextRefreshSeqRef.current;
    return new Promise<boolean>((resolve) => {
      pendingRefreshRef.current = { seq, resolve };
      setRefreshReq({ seq, force: shouldForce });
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cacheSnap triggers SWR revalidation on ResourceCache updates and tagsKey tracks options.tags by value
  useEffect(() => {
    const isManual = refreshReq.seq !== consumedRefreshSeq.current;
    const manualSeq = isManual ? refreshReq.seq : null;
    const force = isManual ? refreshReq.force : false;
    if (isManual) consumedRefreshSeq.current = refreshReq.seq;

    const settleManual = (ok: boolean) => {
      if (manualSeq === null) return;
      const pending = pendingRefreshRef.current;
      if (pending && pending.seq === manualSeq) {
        pendingRefreshRef.current = null;
        pending.resolve(ok);
      }
    };

    if (!enabled || !key || !host.resources) {
      settleManual(false);
      setStatus((prev) =>
        prev.host === host && prev.key === key && !prev.inFlight && !prev.refreshing && prev.error === null
          ? prev
          : { host, key, inFlight: false, refreshing: false, error: null },
      );
      return;
    }

    const current = host.resources.peek<T>(key);
    const stale = isEntryStale(current, staleTimeMs);
    if (!force && current && !stale) {
      settleManual(true);
      setStatus((prev) =>
        prev.host === host && prev.key === key && !prev.inFlight && !prev.refreshing && prev.error === null
          ? prev
          : { host, key, inFlight: false, refreshing: false, error: null },
      );
      return;
    }

    const controller = new AbortController();
    let active = true;
    const hadData = current !== null;
    let ranFetcher = false;

    setStatus({ host, key, inFlight: true, refreshing: hadData, error: null });

    const onFailure = (err: unknown) => {
      if (!active) return;
      settleManual(false);
      if (isAbortError(err, controller.signal)) {
        setStatus((prev) =>
          prev.host === host && prev.key === key ? { ...prev, inFlight: false, refreshing: false } : prev,
        );
        return;
      }
      const keepCached = !isManual && isTransientHostReadError(err) && host.resources?.peek(key) != null;
      const problem = classifyUserError(err);
      setStatus({
        host,
        key,
        inFlight: false,
        refreshing: false,
        error: keepCached ? null : problem.message,
        retryable: problem.retryable,
      });
    };

    const runFetch = (signal: AbortSignal): Promise<T> => {
      ranFetcher = true;
      const fetcher = fetcherRef.current;
      // A cold reader can disappear during the same commit (including StrictMode
      // effect replay). Check the shared flight, since another pane may still need it.
      const rawPromise =
        isManual || hadData
          ? fetcher(signal)
          : Promise.resolve().then(() => {
              signal.throwIfAborted();
              return fetcher(signal);
            });
      // Settle manual refresh promises before ResourceCache writes & notifies `cacheSnap` subscribers
      // (which otherwise trigger effect cleanup before the outer `readPromise.then` callback runs).
      const promise = isManual
        ? rawPromise.then(
            (value) => {
              if (active) settleManual(true);
              return value;
            },
            (err: unknown) => {
              if (active) settleManual(false);
              throw err;
            },
          )
        : rawPromise;
      if (hadData && !force) {
        // Track detached SWR background completion so `refreshing` clears on both success and failure.
        void promise.then(() => {
          if (!active) return;
          settleManual(true);
          setStatus((prev) =>
            prev.host === host && prev.key === key
              ? { host, key, inFlight: false, refreshing: false, error: null }
              : prev,
          );
        }, onFailure);
      }
      return promise;
    };

    const sizeOfFn = sizeOfRef.current;
    const readPromise = host.resources.read<T>(key, runFetch, {
      ...(sizeOfFn ? { sizeOf: sizeOfFn } : {}),
      ...(staleTimeMs !== undefined ? { staleTimeMs } : {}),
      ...(gcTimeMs !== undefined ? { gcTimeMs } : {}),
      ...(tagsRef.current ? { tags: tagsRef.current } : {}),
      ...(force ? { force: true } : {}),
      signal: controller.signal,
    });

    void readPromise.then(() => {
      if (!active) return;
      // For stale SWR where we started the detached flight, runFetch settles `refreshing` when the refresh finishes.
      if (hadData && !force && ranFetcher) return;
      settleManual(true);
      setStatus({ host, key, inFlight: false, refreshing: false, error: null });
    }, onFailure);

    return () => {
      active = false;
      settleManual(false);
      controller.abort();
    };
  }, [cacheSnap, enabled, gcTimeMs, host, key, refreshReq, staleTimeMs, tagsKey]);

  const sameKey = status.host === host && status.key === key;
  const hasCached = cached !== null;
  const error = sameKey ? status.error : null;
  const showingPrevious = Boolean(
    keepPreviousData &&
      enabled &&
      key &&
      host.resources &&
      !hasCached &&
      error === null &&
      lastResolvedRef.current !== null,
  );
  const data = hasCached ? cached.data : showingPrevious ? lastResolvedRef.current : null;
  const loading = Boolean(enabled && key && host.resources && !hasCached && !showingPrevious && error === null);
  const refreshing = Boolean(enabled && key && ((hasCached && sameKey && status.refreshing) || showingPrevious));

  return {
    data,
    loading,
    refreshing,
    isPreviousData: showingPrevious,
    error,
    retryable: sameKey && status.retryable === true,
    refresh,
  };
}
