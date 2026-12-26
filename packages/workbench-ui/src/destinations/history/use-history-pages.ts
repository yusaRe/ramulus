import { cacheScopeKey, type HistorySearchQuery, type HistorySessionsQuery, HostRequestError } from "@ramulus/client";
import type { HistorySearchResponse, HistorySessionsResponse } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useTabHidden } from "../../shell/context.ts";
import { useOverlays } from "../../ui/overlays.tsx";

type Query = HistorySessionsQuery | HistorySearchQuery;
type Page = HistorySessionsResponse | HistorySearchResponse;
const NO_ITEMS: HistorySessionsResponse["items"] = [];
const NO_HITS: HistorySearchResponse["hits"] = [];
const NO_HOSTS: Page["hostStates"] = [];

function isDenied(error: unknown) {
  return error instanceof HostRequestError && (error.status === 401 || error.status === 403);
}

function appendUnique<T>(previous: T[], next: T[], key: (item: T) => string) {
  const seen = new Set(previous.map(key));
  const result = previous.slice();
  for (const item of next) {
    const id = key(item);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(item);
  }
  return result;
}

/** Keep committed pages and their cursor together. Hiding a tab only tears down the pending read. */
export function useHistoryPages(query: Query, refreshNonce: number, options: { picker?: boolean; revision?: string }) {
  const host = useHostStore();
  const api = host.client.history;
  const t = useT();
  const overlays = useOverlays();
  const hidden = useTabHidden() && !options.picker;
  const scope = useHostTree((s) => {
    if (s.connection === "unauthorized") return null;
    const local = host.scopeForResource?.(query.workspaceId ?? query.projectId);
    return JSON.stringify([
      local ? cacheScopeKey(local) : null,
      s.hostSources?.map((source) => [
        source.key,
        source.reference,
        source.enabled,
        source.capabilities,
        source.authorization,
        source.connection === "unauthorized",
      ]),
    ]);
  });
  const request = useMemo(
    () => ({ api, query, refreshNonce, revision: options.revision, scope }),
    [api, query, refreshNonce, options.revision, scope],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    first: Page | null;
    data: Page | null;
    error: string | null;
    denied?: boolean;
  } | null>(null);
  const current = result?.request === request ? result : null;
  const settled = current !== null;
  // Refresh the same filter in place. A scope or query change must never inherit the previous rows.
  const visible =
    result?.request.scope === scope && result.request.query === query && result.request.api === api ? result : null;
  const pending = useRef<{ request: typeof request; controller: AbortController } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // Only non-search picker reads are shared between openings. Never cache a query under an unknown grant.
  const pickerScope =
    scope && options.picker && !("q" in query) && host.scopeForResource?.(query.workspaceId ?? query.projectId);
  const pickerKey = pickerScope ? `history:picker:${JSON.stringify([scope, query])}` : null;
  const warm = !visible && pickerKey ? host.resources.peek<HistorySessionsResponse>(pickerKey) : null;
  const data = visible?.data ?? (warm && !warm.stale ? warm.data : null);
  useEffect(() => {
    if (!scope) {
      setResult(null);
      return;
    }
    if (!api || hidden || settled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      try {
        const first =
          "q" in query
            ? await api.search({ ...query, signal })
            : pickerKey
              ? await host.resources.read(pickerKey, (inner) => api.sessions({ ...query, signal: inner }), {
                  signal,
                  staleTimeMs: 15_000,
                  gcTimeMs: 15_000,
                  force: refreshNonce > 0 || Boolean(host.resources.peek(pickerKey)?.stale),
                })
              : await api.sessions({ ...query, signal });
        if (!signal.aborted) setResult({ request, first, data: first, error: null });
      } catch (error) {
        if (signal.aborted) return;
        if (pickerKey && isDenied(error)) {
          host.resources.invalidate(pickerKey, { hard: true, exact: true });
        }
        setResult({ request, first: null, data: null, error: formatUserError(error, t), denied: isDenied(error) });
      }
    };
    // A focus change or Strict Mode remount can retire this read in the same commit.
    queueMicrotask(() => {
      if (!signal.aborted) void read();
    });
    return () => controller.abort();
  }, [api, scope, hidden, settled, request, query, host, pickerKey, refreshNonce, t]);

  useEffect(() => {
    setLoadingMore(false);
    if (hidden) return;
    return () => {
      if (pending.current?.request !== request) return;
      pending.current.controller.abort();
      pending.current = null;
    };
  }, [request, hidden]);

  const loadMore = useCallback(async () => {
    if (!api || hidden || !current || !data?.nextCursor || pending.current) return;
    const controller = new AbortController();
    pending.current = { request, controller };
    setLoadingMore(true);
    const { signal } = controller;
    const cursor = data.nextCursor;
    try {
      if ("q" in query && "hits" in data) {
        const next = await api.search({ ...query, cursor, signal });
        if (!signal.aborted)
          setResult({
            ...current,
            data: {
              ...next,
              hits: appendUnique(data.hits, next.hits, (hit) => hit.session.key),
              truncated: data.truncated || next.truncated,
            },
          });
      } else if ("items" in data) {
        const next = await api.sessions({ ...query, cursor, signal });
        if (!signal.aborted)
          setResult({
            ...current,
            data: {
              ...next,
              items: appendUnique(data.items, next.items, (item) => item.key),
            },
          });
      }
    } catch (error) {
      if (signal.aborted) return;
      if (isDenied(error)) {
        if (pickerKey) host.resources.invalidate(pickerKey, { hard: true, exact: true });
        setResult({ request, first: null, data: null, error: formatUserError(error, t), denied: true });
      } else {
        overlays.toast(formatUserError(error, t), { kind: "err" });
      }
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setLoadingMore(false);
      }
    }
  }, [api, current, data, hidden, host, overlays, pickerKey, query, request, t]);

  const search = data && "hits" in data ? data : null;
  return {
    scope,
    denied: scope === null || current?.denied === true,
    first: visible?.first ?? (warm && !warm.stale ? warm.data : null),
    items: data && "items" in data ? data.items : NO_ITEMS,
    hits: search?.hits ?? NO_HITS,
    hostStates: data?.hostStates ?? NO_HOSTS,
    totalCount: search?.totalHits ?? data?.facets.total ?? 0,
    nextCursor: data?.nextCursor ?? null,
    hint: search?.truncated
      ? search.shortQueryFallback
        ? "history.shortQueryLimited"
        : "history.searchLimited"
      : search?.shortQueryFallback
        ? "history.shortQueryHint"
        : null,
    loading: Boolean(api && scope && !settled),
    loadingMore,
    loadMore,
    error: scope ? (current?.error ?? null) : t("err.forbidden"),
  } as const;
}
