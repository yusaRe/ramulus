// Shared reactive Ramulus Cloud Account & Layer 1 Host Directory store for the Workbench.
// Strictly optional & Local-first: zero outbound network traffic when signed out and unbound.
import {
  type CloudClient,
  createCloudClient,
  type HostClient,
  type HostStore,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  saveStoredCloudSession,
  saveStoredSyncKey,
} from "@ramulus/client";
import {
  type CloudBindingStatus,
  type CloudHostDirectoryEntry,
  type CloudSessionTokens,
  type CloudUser,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  RAMULUS_URLS,
} from "@ramulus/core";
import { useEffect, useSyncExternalStore } from "react";

export type CloudSyncOverviewState = "signed_out" | "not_configured" | "locked" | "unlocked" | "error";

export interface CloudAccountSnapshot {
  session: CloudSessionTokens | null;
  hostStatus: CloudBindingStatus | null;
  hosts: readonly CloudHostDirectoryEntry[];
  loadingHosts: boolean;
  lastHostsError: string | null;
  vaultConfigured: boolean | null;
  syncState: CloudSyncOverviewState;
  syncLastAt: number | null;
  syncMode: "paused" | "pull" | "twoWay" | null;
  syncError: string | null;
  pendingAuthError: string | null;
  pendingAuthLinked: string | null;
}

const DIRECTORY_REFRESH_PERIOD_MS = 10 * 60_000;
const DIRECTORY_VISIBILITY_MIN_GAP_MS = 60_000;

function readSessionStorageOnce(key: string, remove = false): string | null {
  try {
    const val = globalThis.sessionStorage?.getItem(key) ?? null;
    if (val && remove) globalThis.sessionStorage?.removeItem(key);
    return val;
  } catch {
    return null;
  }
}

// Each Workbench window runs a single distribution. Scope its reactive summary
// to the same local consent and cursors as the sync worker.
let nightlyAccount = false;

function computeSyncDerived(
  session: CloudSessionTokens | null,
  vaultConfigured: boolean | null,
  syncError: string | null,
): Pick<CloudAccountSnapshot, "syncState" | "syncLastAt" | "syncMode"> {
  if (!session) {
    return { syncState: "signed_out", syncLastAt: null, syncMode: null };
  }
  const accountId = session.user.id;
  const stateOptions = nightlyAccount ? { distribution: "nightly" as const } : undefined;
  const keyRec = loadStoredSyncKey(accountId, stateOptions);
  const localState = loadLocalSyncState(accountId, stateOptions);
  const syncLastAt = localState.lastSyncedAt ?? null;
  const syncMode = !nightlyAccount
    ? null
    : !localState.syncEnabled
      ? "paused"
      : localState.pushEnabled
        ? "twoWay"
        : "pull";
  if (syncError) {
    return { syncState: "error", syncLastAt, syncMode };
  }
  if (keyRec) {
    return { syncState: "unlocked", syncLastAt, syncMode };
  }
  if (vaultConfigured === true) {
    return { syncState: "locked", syncLastAt, syncMode };
  }
  return { syncState: "not_configured", syncLastAt, syncMode };
}

export function unlockedCloudSyncLabel(snapshot: Pick<CloudAccountSnapshot, "syncMode">) {
  switch (snapshot.syncMode) {
    case "paused":
      return "cloudSync.nightlyStatusStopped";
    case "pull":
      return "cloudSync.nightlyStatusPullOnly";
    case "twoWay":
      return "cloudSync.nightlyStatusTwoWay";
    default:
      return "cloudSync.unlockedBadge";
  }
}

function createInitialSnapshot(): CloudAccountSnapshot {
  const session = loadStoredCloudSession();
  const sync = computeSyncDerived(session, null, null);
  return {
    session,
    hostStatus: null,
    hosts: [],
    loadingHosts: false,
    lastHostsError: null,
    vaultConfigured: null,
    ...sync,
    syncError: null,
    pendingAuthError: readSessionStorageOnce("ramulus.cloud.authError", false),
    pendingAuthLinked: readSessionStorageOnce("ramulus.cloud.authLinked", false),
  };
}

let snapshot: CloudAccountSnapshot = createInitialSnapshot();
const listeners = new Set<() => void>();
let localSessionHost: HostClient | undefined;
let hostBindInFlight: Promise<CloudBindingStatus | null> | null = null;
let directoryRefreshInFlight: Promise<CloudHostDirectoryEntry[]> | null = null;
let lastDirectoryRefreshAt = 0;

function emitChange(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors
    }
  }
}

function setSnapshot(updater: (prev: CloudAccountSnapshot) => CloudAccountSnapshot): void {
  const next = updater(snapshot);
  if (next === snapshot) return;
  snapshot = next;
  emitChange();
}

export function getCloudAccountSnapshot(): CloudAccountSnapshot {
  return snapshot;
}

/** Returns cached Cloud Host Directory entries if refreshed within `maxAgeMs`, avoiding duplicate `listHosts` RTTs. */
export function getRecentCloudDirectoryHosts(maxAgeMs = 30_000): readonly CloudHostDirectoryEntry[] | null {
  if (lastDirectoryRefreshAt > 0 && Date.now() - lastDirectoryRefreshAt <= maxAgeMs) {
    return snapshot.hosts;
  }
  return null;
}

export function subscribeCloudAccount(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Reactive hook exposing current Ramulus Account session, Host binding, Cloud Host Directory, and E2EE Sync status. */
export function useCloudAccountState(): CloudAccountSnapshot {
  return useSyncExternalStore(subscribeCloudAccount, getCloudAccountSnapshot, getCloudAccountSnapshot);
}

/** Returns the effective signed-in user from either the browser/client session or the bound local Host. */
export function activeCloudUser(snap: Pick<CloudAccountSnapshot, "session" | "hostStatus">): CloudUser | null {
  return snap.session?.user ?? snap.hostStatus?.user ?? null;
}

/** Initials helper shared across Avatar button, Avatar menu, Settings sidebar, and Account page. */
export function cloudUserInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return "R";
  const parts = clean.split(/\s+/);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

/** Platform-matched OAuth 2.1 PKCE redirect URI. */
export function oauthRedirectUriForPlatform(platformKind: "web" | "desktop" | "mobile", distribution?: string): string {
  if (platformKind === "desktop" || platformKind === "mobile") {
    return distribution === "nightly" ? "ramulus-nightly://auth/callback" : "ramulus://auth/callback";
  }
  if (typeof window !== "undefined" && window.location?.origin) {
    return `${window.location.origin}/auth/callback`;
  }
  return `${distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp}/auth/callback`;
}

/**
 * Returns `true` when E2EE Cloud Sync is actively managing portable preferences on this device,
 * so legacy Host-pinned preference sync automatically yields and avoids dual-write echo loops.
 */
export function isCloudE2eePreferencesActive(nightly = false): boolean {
  const session = loadStoredCloudSession();
  if (!session) return false;
  // Locking the vault does not transfer an authorized category back to a Host.
  if (!nightly && !loadStoredSyncKey(session.user.id)) return false;
  const localState = loadLocalSyncState(session.user.id, nightly ? { distribution: "nightly" } : undefined);
  return localState.syncEnabled && localState.enabledNamespaces.preferences !== false;
}

export interface BroadcastCloudAuthDetail {
  session?: CloudSessionTokens | null | undefined;
  error?: string | undefined;
  linked?: string | undefined;
  /** Internal flag to avoid double-dispatching when called from a window event listener. */
  silentEvent?: boolean | undefined;
}

/**
 * Updates stored Cloud session (when `session` is explicitly passed), refreshes reactive Workbench state,
 * and broadcasts `ramulus:cloud-auth-updated` so every mounted surface stays strictly in sync.
 */
export function broadcastCloudAuthUpdated(detail: BroadcastCloudAuthDetail = {}): void {
  if (detail.session !== undefined) {
    saveStoredCloudSession(detail.session);
  }
  const nextSession = detail.session !== undefined ? detail.session : loadStoredCloudSession();
  setSnapshot((prev) => {
    const accountChanged = prev.session?.user.id !== nextSession?.user.id;
    if (accountChanged) lastDirectoryRefreshAt = 0;
    const vaultConfigured = !nextSession ? null : accountChanged ? null : prev.vaultConfigured;
    const syncError = !nextSession ? null : accountChanged ? null : prev.syncError;
    const sync = computeSyncDerived(nextSession, vaultConfigured, syncError);
    return {
      ...prev,
      session: nextSession,
      hosts: accountChanged || (!nextSession && !prev.hostStatus?.bound) ? [] : prev.hosts,
      vaultConfigured,
      ...sync,
      syncError,
      pendingAuthError: detail.error !== undefined ? detail.error : prev.pendingAuthError,
      pendingAuthLinked: detail.linked !== undefined ? detail.linked : prev.pendingAuthLinked,
    };
  });
  if (!detail.silentEvent && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ramulus:cloud-auth-updated", { detail }));
  }
}

export function clearPendingCloudAuthNotices(): void {
  try {
    globalThis.sessionStorage?.removeItem("ramulus.cloud.authError");
    globalThis.sessionStorage?.removeItem("ramulus.cloud.authLinked");
  } catch {
    // ignore
  }
  setSnapshot((prev) => {
    if (!prev.pendingAuthError && !prev.pendingAuthLinked) return prev;
    return { ...prev, pendingAuthError: null, pendingAuthLinked: null };
  });
}

export function setCloudHostStatusSnapshot(hostStatus: CloudBindingStatus | null): void {
  if (hostStatus && !hostStatus.bound && loadStoredCloudSession()?.hostManaged) {
    broadcastCloudAuthUpdated({ session: null });
  }
  setSnapshot((prev) => {
    if (
      prev.hostStatus === hostStatus ||
      (prev.hostStatus &&
        hostStatus &&
        prev.hostStatus.enabled === hostStatus.enabled &&
        prev.hostStatus.bound === hostStatus.bound &&
        prev.hostStatus.controlPlaneUrl === hostStatus.controlPlaneUrl &&
        prev.hostStatus.user?.id === hostStatus.user?.id &&
        prev.hostStatus.user?.plan === hostStatus.user?.plan &&
        prev.hostStatus.lastHeartbeatAt === hostStatus.lastHeartbeatAt &&
        prev.hostStatus.heartbeatFailure === hostStatus.heartbeatFailure &&
        prev.hostStatus.lastError === hostStatus.lastError)
    ) {
      return prev;
    }
    return {
      ...prev,
      hostStatus,
      hosts: !prev.session && !hostStatus?.bound ? [] : prev.hosts,
    };
  });
}

export function setCloudDirectoryHostsSnapshot(
  hosts: readonly CloudHostDirectoryEntry[],
  error: string | null = null,
): void {
  setSnapshot((prev) => {
    if (!prev.loadingHosts && prev.lastHostsError === error && prev.hosts.length === 0 && hosts.length === 0) {
      return prev;
    }
    return {
      ...prev,
      hosts,
      loadingHosts: false,
      lastHostsError: error,
    };
  });
}

export function setCloudSyncSnapshot(patch: {
  vaultConfigured?: boolean | null | undefined;
  syncError?: string | null | undefined;
}): void {
  setSnapshot((prev) => {
    const session = loadStoredCloudSession();
    const vaultConfigured = patch.vaultConfigured !== undefined ? patch.vaultConfigured : prev.vaultConfigured;
    const syncError = patch.syncError !== undefined ? patch.syncError : prev.syncError;
    const sync = computeSyncDerived(session, vaultConfigured, syncError);
    return {
      ...prev,
      session,
      vaultConfigured,
      ...sync,
      syncError,
    };
  });
}

/** Ensures a valid access token for the stored Cloud session, refreshing & broadcasting if expiring soon. */
export async function ensureFreshCloudSession(
  cloudClient?: CloudClient,
  signal?: AbortSignal,
): Promise<CloudSessionTokens | null> {
  const cur = loadStoredCloudSession();
  if (!cur) return null;
  if (cur.expiresAt > Date.now() + 60_000) return cur;
  const controlPlaneUrl = snapshot.hostStatus?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const cloud =
    cloudClient ??
    createCloudClient({
      controlPlaneUrl,
      ...(nightlyAccount ? { distribution: "nightly" as const } : {}),
    });
  try {
    // Bound Desktop and its Host share one rotating login. Only the Host may spend
    // its refresh token. An unrelated browser / mobile login rotates independently.
    const local = localSessionHost?.localCloudAccess;
    const access =
      cur.sessionId && local
        ? await local(
            {
              accountId: cur.user.id,
              sessionId: cur.sessionId,
              refreshToken: cur.refreshToken,
              controlPlaneUrl: cloud.controlPlaneUrl,
            },
            signal,
          )
        : null;
    if (!access && cur.hostManaged) return null;
    if (access && access.sessionId !== cur.sessionId) return null;
    const refreshed = access
      ? { ...access, refreshToken: cur.refreshToken, hostManaged: true as const }
      : await cloud.refreshSession(cur.refreshToken, signal);
    const latest = loadStoredCloudSession();
    if (!latest || latest.user.id !== cur.user.id || refreshed.user.id !== cur.user.id) return null;
    // The SDK may already have persisted its own successful rotation.
    if (latest.refreshToken !== cur.refreshToken && latest.refreshToken !== refreshed.refreshToken) {
      return cur.sessionId && cur.sessionId === latest.sessionId && latest.expiresAt > Date.now() ? latest : null;
    }
    broadcastCloudAuthUpdated({ session: refreshed, silentEvent: true });
    return refreshed;
  } catch (error) {
    const latest = loadStoredCloudSession();
    if (!latest || latest.user.id !== cur.user.id) return null;
    if (latest.refreshToken !== cur.refreshToken) {
      return cur.sessionId && cur.sessionId === latest.sessionId && latest.expiresAt > Date.now() ? latest : null;
    }
    if (error instanceof Error && "status" in error && error.status === 401) {
      if ("code" in error && error.code === "unauthorized" && localSessionHost?.localCloudAccess) return null;
      broadcastCloudAuthUpdated({ session: null });
      return null;
    }
    return latest.expiresAt > Date.now() ? latest : null;
  }
}

/**
 * Single-flight deduplicated helper to bind the local Host to a signed-in Ramulus Account.
 * Eliminates duplicate bind races between OAuth deep-link handlers and Settings cards.
 */
export async function bindLocalHostToCloudOnce(
  hostClient: Pick<HostClient, "bindCloudAccount" | "localCloudAccess">,
  session: CloudSessionTokens,
  controlPlaneUrl?: string | null,
): Promise<CloudBindingStatus | null> {
  if (!hostClient.bindCloudAccount) return null;
  if (hostBindInFlight) return hostBindInFlight;
  const stored = loadStoredCloudSession();
  if (stored?.hostManaged && stored.refreshToken === session.refreshToken) return snapshot.hostStatus;
  const origin = controlPlaneUrl ?? snapshot.hostStatus?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  hostBindInFlight = hostClient
    .bindCloudAccount({
      controlPlaneUrl: origin,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      expiresAt: session.expiresAt,
      user: session.user,
      entitlements: session.entitlements,
      entitlementsJwt: session.entitlementsJwt,
    })
    .then((status) => {
      const latest = loadStoredCloudSession();
      if (
        status.bound &&
        hostClient.localCloudAccess &&
        session.sessionId &&
        latest?.refreshToken === session.refreshToken
      ) {
        saveStoredCloudSession({ ...latest, hostManaged: true });
      }
      setCloudHostStatusSnapshot(status);
      return status;
    })
    .finally(() => {
      hostBindInFlight = null;
    });
  return hostBindInFlight;
}

/**
 * Fetches the Layer 1 Cloud Host Directory and immediately auto-heals paired Host routes
 * (zero-trust verified by Ed25519 `hostPublicKey` + `dataEpoch`). Works completely independently
 * of Layer 2 E2EE Sync.
 */
export async function refreshCloudDirectoryAndHeal(
  hostStore: HostStore,
  options: {
    cloudClient?: CloudClient | undefined;
    signal?: AbortSignal | undefined;
    alsoProbeVault?: boolean | undefined;
    distribution?: "nightly" | undefined;
  } = {},
): Promise<CloudHostDirectoryEntry[]> {
  if (directoryRefreshInFlight) return directoryRefreshInFlight;
  const curSession = loadStoredCloudSession();
  const boundOnHost = Boolean(snapshot.hostStatus?.bound);
  if (!curSession && !boundOnHost) {
    setCloudDirectoryHostsSnapshot([], null);
    return [];
  }

  const controlPlaneUrl = snapshot.hostStatus?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const distribution = options.distribution ?? (nightlyAccount ? "nightly" : undefined);
  const cloud =
    options.cloudClient ?? createCloudClient({ controlPlaneUrl, ...(distribution ? { distribution } : {}) });

  setSnapshot((prev) => ({ ...prev, loadingHosts: true }));
  directoryRefreshInFlight = (async () => {
    try {
      let list: CloudHostDirectoryEntry[] | null = null;
      if (curSession) {
        const fresh = await ensureFreshCloudSession(cloud, options.signal);
        if (fresh) {
          list = await cloud.listHosts(fresh.accessToken, options.signal);
          if (
            options.alsoProbeVault &&
            !loadStoredSyncKey(fresh.user.id, distribution ? { distribution } : undefined)
          ) {
            void cloud
              .getSyncVault(fresh.accessToken, options.signal)
              .then((st) => {
                if (loadStoredCloudSession()?.user.id === fresh.user.id)
                  setCloudSyncSnapshot({ vaultConfigured: Boolean(st.configured && st.vault) });
              })
              .catch(() => {});
          }
        }
      }
      if (!list && boundOnHost && hostStore.client.listCloudAccountHosts) {
        list = await hostStore.client.listCloudAccountHosts(options.signal);
      }
      if (curSession?.user.id !== loadStoredCloudSession()?.user.id) {
        setSnapshot((prev) => ({ ...prev, loadingHosts: false }));
        return [];
      }
      const resolved = list ?? [];
      lastDirectoryRefreshAt = Date.now();
      setCloudDirectoryHostsSnapshot(resolved, null);
      if (resolved.length > 0) {
        void hostStore.directory?.reconcileCloudHostRoutes?.(resolved).catch(() => {});
      }
      return resolved;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setSnapshot((prev) => ({ ...prev, loadingHosts: false, lastHostsError: msg }));
      return [...snapshot.hosts];
    } finally {
      directoryRefreshInFlight = null;
    }
  })();
  return directoryRefreshInFlight;
}

/** Signs out of Ramulus Cloud on this device, clearing sync key + revoking cloud session + optionally unbinding local Host. */
export async function signOutCloudAccount(
  hostClient?: Pick<HostClient, "unbindCloudAccount">,
  options: {
    revokeRemoteHost?: boolean | undefined;
    cloudClient?: CloudClient | undefined;
    distribution?: "nightly" | undefined;
  } = {},
): Promise<void> {
  const cur = loadStoredCloudSession();
  const controlPlaneUrl = snapshot.hostStatus?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const distribution = options.distribution ?? (nightlyAccount ? "nightly" : undefined);
  const cloud =
    options.cloudClient ?? createCloudClient({ controlPlaneUrl, ...(distribution ? { distribution } : {}) });
  if (cur) {
    saveStoredSyncKey(cur.user.id, null, distribution ? { distribution } : undefined);
    await cloud.logout(cur.accessToken, cur.hostManaged ? undefined : cur.refreshToken).catch(() => {});
  }
  if (snapshot.hostStatus?.bound && hostClient?.unbindCloudAccount) {
    const st = await hostClient
      .unbindCloudAccount({ revokeRemote: options.revokeRemoteHost ?? true })
      .catch(() => null);
    if (st) setCloudHostStatusSnapshot(st);
  }
  broadcastCloudAuthUpdated({ session: null });
}

/**
 * Mounted once in `<Workbench>`:
 * 1. Hydrates local Host Cloud binding status (so CLI-bound Hosts show up immediately in Avatar/Settings).
 * 2. Runs independent Layer 1 Cloud Host Directory refresh & route auto-healing (even when Layer 2 E2EE Sync is off).
 * 3. Keeps reactive store synced across cross-tab `storage` events and `ramulus:cloud-auth-updated` / `ramulus:cloud-sync-updated`.
 * Strictly zero outbound traffic when signed out and unbound.
 */
export function useCloudDirectoryRouteHealing(hostStore: HostStore, isRemoteOnly: boolean, nightly = false): void {
  useEffect(() => {
    if (nightlyAccount !== nightly) {
      nightlyAccount = nightly;
      setCloudSyncSnapshot({});
    }
    let disposed = false;
    if (!isRemoteOnly) localSessionHost = hostStore.client;

    const hydrateHostBinding = async () => {
      if (isRemoteOnly || !hostStore.client.getCloudAccount) return;
      try {
        const st = await hostStore.client.getCloudAccount();
        if (!disposed) {
          setCloudHostStatusSnapshot(st);
          if (st.bound || loadStoredCloudSession()) {
            void refreshCloudDirectoryAndHeal(hostStore, {
              alsoProbeVault: true,
              ...(nightly ? { distribution: "nightly" as const } : {}),
            });
          }
        }
      } catch {
        // Local Host may still be booting
      }
    };

    const maybeRefreshDirectory = (force = false) => {
      if (disposed) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!loadStoredCloudSession() && !snapshot.hostStatus?.bound) return;
      if (!force && Date.now() - lastDirectoryRefreshAt < DIRECTORY_VISIBILITY_MIN_GAP_MS) return;
      void refreshCloudDirectoryAndHeal(hostStore, {
        alsoProbeVault: force,
        ...(nightly ? { distribution: "nightly" as const } : {}),
      });
    };

    const bootTimer = setTimeout(() => {
      if (disposed) return;
      void hydrateHostBinding();
      if (isRemoteOnly && loadStoredCloudSession()) {
        // Opening Account from a device link may finish both reads before the deferred boot.
        if (
          getRecentCloudDirectoryHosts(2500) &&
          !snapshot.lastHostsError &&
          (snapshot.vaultConfigured !== null || snapshot.syncState === "unlocked")
        )
          return;
        void refreshCloudDirectoryAndHeal(hostStore, {
          alsoProbeVault: true,
          ...(nightly ? { distribution: "nightly" as const } : {}),
        });
      }
    }, 1_600);

    const periodicTimer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      maybeRefreshDirectory(false);
    }, DIRECTORY_REFRESH_PERIOD_MS);

    const onAuthUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<BroadcastCloudAuthDetail>).detail ?? {};
      broadcastCloudAuthUpdated({ ...detail, silentEvent: true });
      if (loadStoredCloudSession() || snapshot.hostStatus?.bound) {
        void refreshCloudDirectoryAndHeal(hostStore, {
          alsoProbeVault: true,
          ...(nightly ? { distribution: "nightly" as const } : {}),
        });
      }
    };

    const onSyncUpdated = () => {
      setCloudSyncSnapshot({ syncError: null });
    };

    const onStorage = (ev: StorageEvent) => {
      if (!ev.key || ev.key.startsWith("ramulus.cloud.")) {
        broadcastCloudAuthUpdated({ session: loadStoredCloudSession(), silentEvent: true });
      }
    };

    const onOnline = () => maybeRefreshDirectory(true);
    const onVisibility = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        maybeRefreshDirectory(false);
      }
    };

    window.addEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
    window.addEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
    window.addEventListener("storage", onStorage);
    window.addEventListener("online", onOnline);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return () => {
      disposed = true;
      if (localSessionHost === hostStore.client) localSessionHost = undefined;
      clearTimeout(bootTimer);
      clearInterval(periodicTimer);
      window.removeEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
      window.removeEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
  }, [hostStore, isRemoteOnly, nightly]);
}

/** Test-only helper to reset module state cleanly between vitest cases. */
export function resetCloudAccountStateForTest(): void {
  nightlyAccount = false;
  localSessionHost = undefined;
  hostBindInFlight = null;
  directoryRefreshInFlight = null;
  lastDirectoryRefreshAt = 0;
  snapshot = createInitialSnapshot();
  emitChange();
}
