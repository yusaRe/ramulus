import { type HostClient, HostRequestError } from "@ramulus/client";
import type { DeviceGrant } from "@ramulus/core";
import { useMemo, useSyncExternalStore } from "react";
import { useOptionalHostStore, useOptionalHostTree } from "../host.tsx";

type GrantState =
  | { state: "loading" | "offline" | "denied" }
  | { state: "unsupported"; grant?: DeviceGrant }
  | { state: "ready"; grant: DeviceGrant };
const pending: GrantState = { state: "loading" };
const offline: GrantState = { state: "offline" };
const unsupported: GrantState = { state: "unsupported" };
const denied: GrantState = { state: "denied" };
const noop = () => () => {};
const probes = new WeakMap<HostClient, ReturnType<typeof createProbe>>();

/** Share the small, live grant across subscribers. Sensitive data is never written to SWR or disk. */
function createProbe(client: HostClient) {
  let snapshot: GrantState = pending;
  let abort: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const emit = (value: GrantState) => {
    if (JSON.stringify(value) === JSON.stringify(snapshot)) return;
    snapshot = value;
    for (const listener of listeners) listener();
  };
  const stop = () => {
    abort?.abort();
    clearTimeout(timer);
    emit(pending);
  };
  const refresh = async () => {
    abort?.abort();
    clearTimeout(timer);
    if (!listeners.size || !client.deviceGrant) return;
    const controller = new AbortController();
    abort = controller;
    try {
      const grant = await client.deviceGrant(controller.signal);
      if (controller.signal.aborted) return;
      emit(grant.management === undefined ? { state: "unsupported", grant } : { state: "ready", grant });
      if (grant.management)
        timer = setTimeout(
          () => {
            stop();
            void refresh();
          },
          Math.min(2_147_483_647, Math.max(1000, grant.management.expiresAt - Date.now())),
        );
    } catch (error) {
      if (!controller.signal.aborted)
        emit(
          error instanceof HostRequestError && [404, 405, 501].includes(error.status)
            ? unsupported
            : error instanceof HostRequestError && [401, 403, 409, 410].includes(error.status)
              ? denied
              : offline,
        );
    }
  };
  const visibility = () => {
    if (document.hidden) stop();
    else void refresh();
  };
  return {
    refresh,
    get: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        document.addEventListener("visibilitychange", visibility);
        void refresh();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          document.removeEventListener("visibilitychange", visibility);
          stop();
        }
      };
    },
  };
}

export function useTarget(hostId?: string | null) {
  const store = useOptionalHostStore();
  const source = useOptionalHostTree(
    (s) =>
      s.hostSources?.find((h) => (hostId ? h.key === hostId || h.host?.id === hostId : h.host?.id === s.host?.id)) ??
      (!hostId ? (s.hostSources?.find((h) => h.local) ?? s.hostSources?.find((h) => h.enabled)) : undefined),
    undefined,
  );
  const connected = useOptionalHostTree((s) => s.connection === "live", false);
  const client = source
    ? (store?.directory?.clientForHost?.(source.key) ?? (source.local ? store?.client : undefined))
    : hostId
      ? undefined
      : store?.client;
  const remote = source ? !source.local : !!client?.deviceGrant;
  const live = source ? source.enabled && source.connection === "live" : !hostId && connected;
  const hostName = useOptionalHostTree((s) => s.host?.name, undefined);
  return { client, remote, live, source, name: source?.name ?? source?.host?.name ?? hostName ?? "" };
}

export function useDeviceAccess(hostId?: string | null) {
  const target = useTarget(hostId);
  const { remote, client, live } = target;
  const probe = useMemo(() => {
    if (!remote || !client?.deviceGrant || !live) return;
    let item = probes.get(client);
    if (!item) {
      item = createProbe(client);
      probes.set(client, item);
    }
    return item;
  }, [remote, client, live]);
  const state = useSyncExternalStore(probe?.subscribe ?? noop, probe?.get ?? (() => (!live ? offline : unsupported)));
  const grant = "grant" in state ? (state.grant ?? null) : null;
  const trust = grant?.management;
  const scoped =
    trust &&
    trust.expiresAt > Date.now() &&
    (!target.source?.host ||
      (target.source.host.id === trust.hostId && target.source.host.dataEpoch === trust.dataEpoch));
  return { ...target, state: state.state, grant, trust: scoped ? trust : null, refresh: probe?.refresh };
}
