// Settings › Sync & data · Zero-Knowledge E2EE Cloud Sync Card.
// Derives AES-256-GCM Sync Master Key locally from a user passphrase or 24-character Recovery Key
// via PBKDF2-SHA256 (310,000 rounds); Ramulus Cloud never receives plaintext or key material.
import "./cloud-sync.css";
import {
  buildEmergencyKitHtml,
  type CloudClient,
  createCloudClient,
  createEmptyLocalSyncState,
  createHandoffKeyPair,
  DEFAULT_SYNC_KDF_ITERATIONS,
  deriveSyncKeyMaterial,
  generateSyncRecoveryKey,
  generateSyncSalt,
  type LocalSyncState,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  openSealedSyncKeyHandoff,
  saveLocalSyncState,
  saveStoredSyncKey,
  sealSyncKeyForHandoff,
} from "@ramulus/client";
import { ALL_CLOUD_SYNC_NAMESPACES, type CloudSyncNamespace, type CloudSyncVaultStatus } from "@ramulus/core";
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ensureFreshCloudSession, setCloudSyncSnapshot } from "../model/use-cloud-account.ts";
import {
  clearPortableSyncSnapshot,
  isNightlyDistribution,
  runWorkbenchCloudE2eeSync,
  VISIBLE_CLOUD_SYNC_NAMESPACES,
} from "../model/use-cloud-e2ee-sync.ts";
import { saveClientFile } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { EncryptedSharesPanel } from "./EncryptedSharesPanel.tsx";
import { openCloudSignInDialog } from "./host/CloudSignInDialog.tsx";
import { PortableAssetsPanel } from "./PortableAssetsPanel.tsx";

const CLOUD_SYNC_STATE_NIGHTLY = { distribution: "nightly" } as const;

type PendingCloudConflict = {
  namespace: CloudSyncNamespace;
  syncId: string;
  remoteVersion: number;
  localDigest: string;
};

export interface CloudSyncCardProps {
  /** Optional injected CloudClient for deterministic unit tests. */
  cloudClient?: CloudClient | undefined;
  /** Optional lower KDF iteration count strictly for fast unit tests. */
  kdfIterationsOverride?: number | undefined;
}

export function CloudSyncCard({ cloudClient: injectedClient, kdfIterationsOverride }: CloudSyncCardProps) {
  const api = useShell();
  const t = useT();
  const nightly = isNightlyDistribution(api.platform);
  const syncStateOptions = nightly ? CLOUD_SYNC_STATE_NIGHTLY : undefined;
  const [session, setSession] = useState(() => loadStoredCloudSession());
  const accountId = session?.user.id ?? null;

  const [vaultStatus, setVaultStatus] = useState<CloudSyncVaultStatus | null>(null);
  const [loadingVault, setLoadingVault] = useState(Boolean(accountId));
  const [unlockedKey, setUnlockedKey] = useState(() =>
    accountId ? loadStoredSyncKey(accountId, syncStateOptions) : null,
  );
  const [localState, setLocalState] = useState<LocalSyncState>(() =>
    accountId ? loadLocalSyncState(accountId, syncStateOptions) : loadLocalSyncState("_anon", syncStateOptions),
  );
  const [showDeferred, setShowDeferred] = useState(false);
  useEffect(() => {
    if (!accountId) return;
    const refresh = () => setLocalState(loadLocalSyncState(accountId, syncStateOptions));
    window.addEventListener("ramulus:cloud-settings", refresh);
    return () => window.removeEventListener("ramulus:cloud-settings", refresh);
  }, [accountId, syncStateOptions]);
  const activeConflicts = localState.pendingConflicts.filter((item) => localState.enabledNamespaces[item.namespace]);
  const pendingConflicts: PendingCloudConflict[] = activeConflicts
    .filter((item) => !item.deferredAt || showDeferred)
    .map((conflict) => ({
      namespace: conflict.namespace,
      syncId: conflict.syncId,
      remoteVersion: conflict.remote.version,
      localDigest: conflict.localDigest,
    }));

  // Setup state (when cloud vault not configured yet)
  const [setupMode, setSetupMode] = useState<"recovery" | "passphrase">("recovery");
  const [recoveryKey, setRecoveryKey] = useState(() => generateSyncRecoveryKey());
  const [recoveryAck, setRecoveryAck] = useState(false);
  const [passphrase, setPassphrase] = useState("");
  const [confirmPassphrase, setConfirmPassphrase] = useState("");
  const [forceResetVault, setForceResetVault] = useState(false);

  // Unlock state (when cloud vault exists on another device)
  const [unlockInput, setUnlockInput] = useState("");
  const [showSecrets, setShowSecrets] = useState(false);
  // Zero-passphrase ECDH device key handoff state
  const [handoffWaiting, setHandoffWaiting] = useState<{ code: string; expiresAt: number } | null>(null);
  const [handoffNow, setHandoffNow] = useState(() => Date.now());
  const [approveOpen, setApproveOpen] = useState(false);
  const [approveCodeInput, setApproveCodeInput] = useState("");
  const handoffTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const handoffPollingRef = useRef(false);

  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cloud = useMemo(
    () => injectedClient ?? createCloudClient(nightly ? { distribution: "nightly" } : undefined),
    [injectedClient, nightly],
  );
  const effectiveIterations = kdfIterationsOverride ?? DEFAULT_SYNC_KDF_ITERATIONS;

  const ensureAccessToken = useCallback(async (): Promise<string | null> => {
    const current = await ensureFreshCloudSession(cloud);
    if (!current || current.user.id !== accountId) return null;
    setSession(current);
    return current.accessToken;
  }, [accountId, cloud]);

  const refreshVaultStatus = useCallback(async () => {
    if (!accountId) {
      setVaultStatus(null);
      setUnlockedKey(null);
      return;
    }
    setLoadingVault(true);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const st = await cloud.getSyncVault(token);
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      setVaultStatus(st);
      const cached = loadStoredSyncKey(accountId, syncStateOptions);
      if (
        cached &&
        (!st.vault || cached.keyCheck !== st.vault.keyCheck || cached.vaultVersion !== st.vault.vaultVersion)
      ) {
        if (nightly) saveLocalSyncState(accountId, null, syncStateOptions);
        saveStoredSyncKey(accountId, null, syncStateOptions);
        setUnlockedKey(null);
      } else {
        setUnlockedKey(cached);
      }
      setCloudSyncSnapshot({ vaultConfigured: Boolean(st.configured && st.vault), syncError: null });
      setLocalState(loadLocalSyncState(accountId, syncStateOptions));
    } catch {
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      // Offline — keep cached unlocked key & local state usable
      setUnlockedKey(loadStoredSyncKey(accountId, syncStateOptions));
      setLocalState(loadLocalSyncState(accountId, syncStateOptions));
    } finally {
      setLoadingVault(false);
    }
  }, [accountId, cloud, ensureAccessToken, nightly, syncStateOptions]);

  useEffect(() => {
    void refreshVaultStatus();
  }, [refreshVaultStatus]);

  useEffect(() => {
    const onAuth = () => {
      const next = loadStoredCloudSession();
      if (next?.user.id !== accountId) {
        setVaultStatus(null);
        setLoadingVault(Boolean(next));
      }
      setSession(next);
      setUnlockedKey(next ? loadStoredSyncKey(next.user.id, syncStateOptions) : null);
      if (next) setLocalState(loadLocalSyncState(next.user.id, syncStateOptions));
    };
    const onSyncUpdated = () => {
      if (accountId) setLocalState(loadLocalSyncState(accountId, syncStateOptions));
    };
    const onExternalChange = (event: StorageEvent) => {
      if (nightly && (!event.key || event.key.startsWith("ramulus.cloud."))) onAuth();
    };
    window.addEventListener("storage", onExternalChange);
    window.addEventListener("ramulus:cloud-auth-updated", onAuth);
    window.addEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
    return () => {
      window.removeEventListener("storage", onExternalChange);
      window.removeEventListener("ramulus:cloud-auth-updated", onAuth);
      window.removeEventListener("ramulus:cloud-sync-updated", onSyncUpdated);
    };
  }, [accountId, syncStateOptions, nightly]);

  const handleEnableSync = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!accountId || busy) return;
    setError(null);
    const secret = setupMode === "recovery" ? recoveryKey : passphrase.trim();
    if (setupMode === "passphrase") {
      if (secret.length < 8) {
        setError(t("cloudSync.passphrasePlaceholder"));
        return;
      }
      if (secret !== confirmPassphrase.trim()) {
        setError(t("cloudSync.passphraseMismatch"));
        return;
      }
    } else if (!recoveryAck) {
      return;
    }

    setBusy(true);
    try {
      const token = await ensureAccessToken();
      if (!token) throw new Error("Sign in first");
      const salt = generateSyncSalt();
      const derived = await deriveSyncKeyMaterial(secret, salt, effectiveIterations);
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      const updatedVault = await cloud.putSyncVault(token, {
        kdfSalt: derived.kdfSalt,
        kdfIterations: derived.kdfIterations,
        keyCheck: derived.keyCheck,
        resetRecords: forceResetVault,
        ...(forceResetVault && vaultStatus?.vault ? { vaultVersion: vaultStatus.vault.vaultVersion } : {}),
      });
      if (!updatedVault.vault) throw new Error("Vault initialization failed");
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      if (nightly) saveLocalSyncState(accountId, null, syncStateOptions);

      const storedRec = {
        rawKeyB64: derived.rawKeyB64,
        kdfSalt: derived.kdfSalt,
        kdfIterations: derived.kdfIterations,
        keyCheck: derived.keyCheck,
        vaultVersion: updatedVault.vault.vaultVersion,
        unlockedAt: Date.now(),
      };
      saveStoredSyncKey(accountId, storedRec, syncStateOptions);
      setVaultStatus(updatedVault);
      setUnlockedKey(storedRec);
      setForceResetVault(false);
      setPassphrase("");
      setConfirmPassphrase("");

      const syncRes = await runWorkbenchCloudE2eeSync(api.host, api.ui, {
        cloudClient: cloud,
        vaultMetaOverride: updatedVault.vault,
        platform: api.platform,
      });
      if (syncRes) {
        setLocalState(syncRes.state);
        if (!syncRes.conflicts?.length && !syncRes.decryptFailures)
          api.overlays.toast(t("cloudSync.syncDone", { pulled: syncRes.pulled, pushed: syncRes.pushed }), {
            kind: "ok",
          });
      }
      await refreshVaultStatus();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!accountId || !vaultStatus?.vault || busy) return;
    setError(null);
    setBusy(true);
    try {
      const vault = vaultStatus.vault;
      const derived = await deriveSyncKeyMaterial(unlockInput.trim(), vault.kdfSalt, vault.kdfIterations);
      if (derived.keyCheck !== vault.keyCheck) {
        setError(t("cloudSync.wrongPassphrase"));
        return;
      }
      const storedRec = {
        rawKeyB64: derived.rawKeyB64,
        kdfSalt: vault.kdfSalt,
        kdfIterations: vault.kdfIterations,
        keyCheck: vault.keyCheck,
        vaultVersion: vault.vaultVersion,
        unlockedAt: Date.now(),
      };
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      if (nightly && localState.vaultVersion !== vault.vaultVersion)
        saveLocalSyncState(accountId, null, syncStateOptions);
      saveStoredSyncKey(accountId, storedRec, syncStateOptions);
      setUnlockedKey(storedRec);
      setUnlockInput("");

      const syncRes = await runWorkbenchCloudE2eeSync(api.host, api.ui, {
        cloudClient: cloud,
        vaultMetaOverride: vault,
        platform: api.platform,
      });
      if (syncRes) {
        setLocalState(syncRes.state);
        if (!syncRes.conflicts?.length && !syncRes.decryptFailures)
          api.overlays.toast(t("cloudSync.syncDone", { pulled: syncRes.pulled, pushed: syncRes.pushed }), {
            kind: "ok",
          });
      }
      await refreshVaultStatus();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async (
    conflictResolutions?: readonly {
      namespace: CloudSyncNamespace;
      syncId: string;
      remoteVersion: number;
      localDigest: string;
      resolution: "local" | "remote" | "defer";
    }[],
    allowWhenDisabled = false,
  ) => {
    if (!accountId || syncing || (nightly && !localState.syncEnabled && !allowWhenDisabled && !conflictResolutions))
      return;
    setError(null);
    setSyncing(true);
    try {
      const res = await runWorkbenchCloudE2eeSync(api.host, api.ui, {
        cloudClient: cloud,
        reconcileRoutes: true,
        platform: api.platform,
        ...(conflictResolutions ? { conflictResolutions } : {}),
      });
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      if (res) {
        setLocalState(res.state);
        if (res.decryptFailures) {
          setError(t("cloudSync.wrongPassphrase"));
        } else if (res.conflicts?.length) {
          api.overlays.toast(t("cloudSync.nightlyConflictPending", { count: res.conflicts.length }), { kind: "info" });
        } else {
          api.overlays.toast(t("cloudSync.syncDone", { pulled: res.pulled, pushed: res.pushed }), { kind: "ok" });
        }
      }
      await refreshVaultStatus();
    } catch (err) {
      if (nightly && err instanceof Error && err.name === "AbortError") return;
      setError(formatUserError(err, t));
    } finally {
      setSyncing(false);
    }
  };

  const updateConsent = (next: LocalSyncState): boolean => {
    if (!accountId || loadStoredCloudSession()?.user.id !== accountId) return false;
    const current = loadLocalSyncState(accountId, syncStateOptions);
    // A confirmation belongs to the exact choices visible when the dialog opened.
    if (
      nightly &&
      (current.pushEnabled !== localState.pushEnabled ||
        current.syncEnabled !== localState.syncEnabled ||
        VISIBLE_CLOUD_SYNC_NAMESPACES.some((ns) => localState.enabledNamespaces[ns] !== current.enabledNamespaces[ns]))
    ) {
      setLocalState(current);
      return false;
    }
    const updated = {
      ...current,
      enabledNamespaces: next.enabledNamespaces,
      syncEnabled: next.syncEnabled,
      pushEnabled: next.pushEnabled,
      lastSyncedAt: next.lastSyncedAt === null ? null : current.lastSyncedAt,
    };
    saveLocalSyncState(accountId, updated, syncStateOptions);
    setLocalState(updated);
    if (nightly) setCloudSyncSnapshot({});
    return true;
  };

  const handleToggleNamespace = (ns: CloudSyncNamespace) => {
    if (!accountId) return;
    const enablesNamespace = nightly
      ? localState.enabledNamespaces[ns] !== true
      : localState.enabledNamespaces[ns] === false;
    const next: LocalSyncState = {
      ...localState,
      enabledNamespaces: {
        ...localState.enabledNamespaces,
        [ns]: enablesNamespace,
      },
    };
    if (nightly && enablesNamespace) {
      next.syncEnabled = false;
      next.pushEnabled = false;
      next.lastSyncedAt = null;
    }
    if (nightly && !VISIBLE_CLOUD_SYNC_NAMESPACES.some((category) => next.enabledNamespaces[category] === true)) {
      next.syncEnabled = false;
      next.pushEnabled = false;
    }
    updateConsent(next);
  };

  const handleEnableNightlyPull = async () => {
    if (!nightly || !accountId || syncing) return;
    const selected = VISIBLE_CLOUD_SYNC_NAMESPACES.filter((ns) => localState.enabledNamespaces[ns] === true);
    if (selected.length === 0) {
      setError(t("cloudSync.nightlySelectCategory"));
      return;
    }
    const confirmed = await api.overlays.confirm({
      title: t("cloudSync.nightlyPullConfirmTitle"),
      body: t("cloudSync.nightlyPullConfirmBody", { count: selected.length }),
      ok: t("cloudSync.nightlyPullCta"),
    });
    if (!confirmed) return;
    const next = { ...localState, syncEnabled: true, pushEnabled: false, lastSyncedAt: null };
    if (!updateConsent(next)) return;
    await handleSyncNow(undefined, true);
  };

  const handleEnableNightlyPush = async () => {
    if (!nightly || !accountId || syncing) return;
    const confirmed = await api.overlays.confirm({
      title: t("cloudSync.nightlyPushConfirmTitle"),
      body: t("cloudSync.nightlyPushConfirmBody"),
      ok: t("cloudSync.nightlyPushCta"),
    });
    if (!confirmed) return;
    const next = { ...localState, syncEnabled: true, pushEnabled: true };
    if (!updateConsent(next)) return;
    await handleSyncNow(undefined, true);
  };

  const handlePauseNightlySync = () => {
    if (!nightly || !accountId || busy) return;
    const next = { ...localState, syncEnabled: false, pushEnabled: false };
    updateConsent(next);
  };

  const handleResolveConflict = async (conflict: PendingCloudConflict, resolution: "local" | "remote" | "defer") => {
    if (!accountId || syncing || !localState.syncEnabled || !localState.enabledNamespaces[conflict.namespace]) return;
    if (resolution === "defer") {
      const current = loadLocalSyncState(accountId, syncStateOptions);
      if (loadStoredCloudSession()?.user.id !== accountId || !current.syncEnabled) return;
      const pending = current.pendingConflicts.find(
        (item) =>
          item.namespace === conflict.namespace &&
          item.syncId === conflict.syncId &&
          item.remote.version === conflict.remoteVersion &&
          item.localDigest === conflict.localDigest,
      );
      if (!pending) return;
      pending.deferredAt = Date.now();
      saveLocalSyncState(accountId, current, syncStateOptions);
      setLocalState(current);
      setShowDeferred(false);
      return;
    }
    await handleSyncNow([{ ...conflict, resolution }]);
  };

  const handleLockOnDevice = () => {
    if (!accountId) return;
    saveStoredSyncKey(accountId, null, syncStateOptions);
    setUnlockedKey(null);
    setCloudSyncSnapshot({ vaultConfigured: Boolean(vaultStatus?.configured && vaultStatus.vault), syncError: null });
  };

  const stopHandoffPoll = useCallback(() => {
    if (handoffTimerRef.current) {
      clearInterval(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
    handoffPollingRef.current = false;
  }, []);

  useEffect(() => () => stopHandoffPoll(), [stopHandoffPoll]);

  useEffect(() => {
    if (!handoffWaiting) return;
    setHandoffNow(Date.now());
    const id = setInterval(() => setHandoffNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [handoffWaiting]);

  const handleOpenEmergencyKit = (keyStr: string) => {
    const html = buildEmergencyKitHtml({
      accountEmail: session?.user.email || session?.user.displayName || "Ramulus Account",
      recoveryKey: keyStr,
      vaultVersion: vaultStatus?.vault?.vaultVersion ?? 1,
    });
    void saveClientFile(
      {
        filename: "ramulus-e2ee-emergency-kit.html",
        text: html,
        mimeType: "text/html;charset=utf-8",
      },
      api.platform,
    )
      .then(() => {
        api.overlays.toast(t("cloudSync.emergencyKitReady"), { kind: "ok" });
      })
      .catch((err) => {
        setError(formatUserError(err, t));
      });
  };

  const handleStartDeviceHandoff = async () => {
    if (!accountId || busy) return;
    setError(null);
    setBusy(true);
    stopHandoffPoll();
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const pair = await createHandoffKeyPair();
      const started = await cloud.startVaultHandoff(token, pair.publicJwk);
      setHandoffWaiting({ code: started.code, expiresAt: started.expiresAt });
      handoffTimerRef.current = setInterval(() => {
        if (handoffPollingRef.current) return;
        handoffPollingRef.current = true;
        void (async () => {
          try {
            const freshToken = await ensureAccessToken();
            if (!freshToken) return;
            const poll = await cloud.pollVaultHandoff(freshToken, started.handoffId);
            if (poll.status === "approved") {
              stopHandoffPoll();
              const unwrapped = await openSealedSyncKeyHandoff(pair.privateKey, poll.sealedPayload);
              if (loadStoredCloudSession()?.user.id !== accountId) return;
              if (nightly && localState.vaultVersion !== unwrapped.vaultVersion)
                saveLocalSyncState(accountId, null, syncStateOptions);
              saveStoredSyncKey(accountId, unwrapped, syncStateOptions);
              setUnlockedKey(unwrapped);
              setCloudSyncSnapshot({ vaultConfigured: true, syncError: null });
              setHandoffWaiting(null);
              const syncRes = await runWorkbenchCloudE2eeSync(api.host, api.ui, {
                cloudClient: cloud,
                platform: api.platform,
              });
              if (syncRes) {
                setLocalState(syncRes.state);
                api.overlays.toast(t("cloudSync.handoffUnlocked"), { kind: "ok" });
              }
              await refreshVaultStatus();
            } else if (poll.status === "expired") {
              stopHandoffPoll();
              setHandoffWaiting(null);
              api.overlays.toast(t("cloudSync.handoffExpired"), { kind: "info" });
            }
          } catch {
            // Keep polling until expiry
          } finally {
            handoffPollingRef.current = false;
          }
        })();
      }, 2_000);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleApproveDeviceHandoff = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!accountId || !unlockedKey || busy) return;
    const digits = approveCodeInput.replace(/[^0-9]/g, "");
    if (digits.length !== 6) return;
    const confirmed = await api.overlays.confirm({
      title: t("cloudSync.handoffApproveConfirmTitle"),
      body: t("cloudSync.handoffApproveConfirmBody", { code: `${digits.slice(0, 3)}-${digits.slice(3)}` }),
      ok: t("cloudSync.handoffApproveSubmit"),
    });
    if (!confirmed) return;
    setError(null);
    setBusy(true);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const looked = await cloud.lookupVaultHandoff(token, digits);
      const sealed = await sealSyncKeyForHandoff(looked.initiatorPubJwk, unlockedKey);
      await cloud.approveVaultHandoff(token, digits, sealed);
      setApproveCodeInput("");
      setApproveOpen(false);
      api.overlays.toast(t("cloudSync.handoffApproved"), { kind: "ok" });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestResetVault = async () => {
    const confirmed = await api.overlays.confirm({
      title: t(nightly ? "cloudSync.nightlyResetVaultConfirmTitle" : "cloudSync.resetVaultConfirmTitle"),
      body: t(nightly ? "cloudSync.nightlyResetVaultConfirmBody" : "cloudSync.resetVaultConfirmBody"),
      ok: t(nightly ? "cloudSync.nightlyResetVaultCta" : "cloudSync.resetVaultCta"),
      danger: true,
    });
    if (confirmed) setForceResetVault(true);
  };

  const handleWipeCloud = async () => {
    if (!accountId) return;
    const ok = await api.overlays.confirm({
      title: t(nightly ? "cloudSync.nightlyWipeConfirmTitle" : "cloudSync.wipeConfirmTitle"),
      body: t(nightly ? "cloudSync.nightlyWipeConfirmBody" : "cloudSync.wipeConfirmBody"),
      ok: t(nightly ? "cloudSync.nightlyWipeCloud" : "cloudSync.wipeCloud"),
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setBusy(true);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      await cloud.clearSync(token, false, undefined, vaultStatus?.vault?.vaultVersion);
      if (loadStoredCloudSession()?.user.id !== accountId) return;
      const resetState: LocalSyncState = nightly
        ? createEmptyLocalSyncState(syncStateOptions)
        : {
            ...localState,
            cursor: 0,
            versions: {},
            digests: {},
            tombstones: {},
            namespaceCursors: {},
            pendingConflicts: [],
            lastSyncedAt: null,
          };
      saveLocalSyncState(accountId, resetState, syncStateOptions);
      if (!nightly) clearPortableSyncSnapshot(api.platform);
      setLocalState(resetState);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("ramulus:cloud-sync-updated"));
      }
      api.overlays.toast(t("cloudSync.wipeDone"), { kind: "ok" });
      await refreshVaultStatus();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  const totalCloudRecords = useMemo(() => {
    if (!vaultStatus?.recordCounts) return 0;
    return ALL_CLOUD_SYNC_NAMESPACES.reduce((sum, ns) => sum + (vaultStatus.recordCounts[ns] ?? 0), 0);
  }, [vaultStatus]);

  const isConfigured = Boolean(vaultStatus?.configured && vaultStatus.vault);
  const isUnlocked = Boolean(
    accountId &&
      unlockedKey &&
      (!isConfigured ||
        (unlockedKey.keyCheck === vaultStatus?.vault?.keyCheck &&
          unlockedKey.vaultVersion === vaultStatus.vault.vaultVersion)),
  );
  const isLocked = Boolean(accountId && isConfigured && !isUnlocked);
  const nightlyHasSelectedCategories = VISIBLE_CLOUD_SYNC_NAMESPACES.some(
    (ns) => localState.enabledNamespaces[ns] === true,
  );
  const nightlySyncActive = localState.syncEnabled && nightlyHasSelectedCategories;
  const handoffRemainSec = handoffWaiting ? Math.max(0, Math.ceil((handoffWaiting.expiresAt - handoffNow) / 1000)) : 0;
  const handoffRemainLabel = `${Math.floor(handoffRemainSec / 60)}:${String(handoffRemainSec % 60).padStart(2, "0")}`;

  return (
    <section
      className="rm-sync-card"
      aria-label={t("cloudSync.title")}
      data-setting="cloudSync.title"
      data-ramulus-cloud-sync={!accountId ? "signed-out" : isUnlocked ? "unlocked" : isConfigured ? "locked" : "setup"}
    >
      <div className="rm-sync-head">
        <div className="rm-sync-ident">
          <span className="rm-sync-ic" aria-hidden="true">
            <Icon name={isUnlocked ? "shield" : "lock"} cls="sm" />
          </span>
          <div className="rm-sync-copy">
            <div className="rm-sync-title-row">
              <h3 className="rm-sync-title">{t("cloudSync.title")}</h3>
              <span
                className={`rm-sync-badge ${isUnlocked && (!nightly || nightlySyncActive) ? "is-live" : isLocked || (nightly && isUnlocked) ? "is-warn" : ""}`}
              >
                {isUnlocked
                  ? nightly
                    ? nightlySyncActive
                      ? localState.pushEnabled
                        ? t("cloudSync.nightlyStatusTwoWay")
                        : t("cloudSync.nightlyStatusPullOnly")
                      : t("cloudSync.nightlyStatusStopped")
                    : t("cloudSync.unlockedBadge")
                  : isLocked
                    ? t("cloudSync.lockedBadge")
                    : t("cloudSync.badge")}
              </span>
            </div>
            <p className="rm-sync-sub">{t("cloudSync.lead")}</p>
          </div>
        </div>

        {isUnlocked ? (
          <div className="rm-sync-acts">
            <button
              type="button"
              className="btn sm primary"
              disabled={syncing || busy || (nightly && localState.syncEnabled && !nightlyHasSelectedCategories)}
              onClick={() => void (nightly && !localState.syncEnabled ? handleEnableNightlyPull() : handleSyncNow())}
            >
              <Icon name="reload" cls="xs" />
              <span>
                {syncing
                  ? t("cloudSync.syncing")
                  : nightly
                    ? localState.syncEnabled
                      ? localState.pushEnabled
                        ? t("cloudSync.nightlySyncNow")
                        : t("cloudSync.nightlyPullNow")
                      : t("cloudSync.nightlyPullCta")
                    : t("cloudSync.syncNow")}
              </span>
            </button>
          </div>
        ) : null}
      </div>

      {nightly && accountId ? <div className="rm-sync-nightly-note">{t("cloudSync.nightlyIntro")}</div> : null}

      {error ? (
        <div className="rm-sync-alert" role="alert">
          {error}
        </div>
      ) : null}

      {!accountId ? (
        <div className="rm-sync-panel">
          <div className="rm-sync-panel-row">
            <div className="rm-sync-ns-copy">
              <span className="rm-sync-ns-title">{t("cloudSync.signedOutTitle")}</span>
              <span className="rm-sync-ns-sub">{t("cloudSync.signedOutBody")}</span>
            </div>
            <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api)}>
              <Icon name="user" cls="xs" />
              <span>{t("cloudAccount.signInCta")}</span>
            </button>
          </div>
        </div>
      ) : loadingVault && !vaultStatus && !unlockedKey ? (
        <div className="rm-sync-panel">
          <SurfacePending variant="lines" />
        </div>
      ) : !isConfigured || forceResetVault ? (
        <form className="rm-sync-panel" onSubmit={(e) => void handleEnableSync(e)}>
          <div className="rm-sync-ns-copy">
            <span className="rm-sync-ns-title">{t("cloudSync.setupTitle")}</span>
            <span className="rm-sync-ns-sub">{t("cloudSync.setupSub")}</span>
          </div>

          <div className="rm-sync-acts">
            <button
              type="button"
              className={`btn xs ${setupMode === "recovery" ? "primary" : "ghost"}`}
              onClick={() => {
                setSetupMode("recovery");
                setError(null);
              }}
            >
              {t("cloudSync.modeRecovery")}
            </button>
            <button
              type="button"
              className={`btn xs ${setupMode === "passphrase" ? "primary" : "ghost"}`}
              onClick={() => {
                setSetupMode("passphrase");
                setError(null);
              }}
            >
              {t("cloudSync.modePassphrase")}
            </button>
          </div>

          {setupMode === "recovery" ? (
            <>
              <div className="rm-sync-recovery-box">
                <code>{recoveryKey}</code>
                <div className="rm-sync-acts">
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => {
                      void writeClipboardText(recoveryKey);
                      api.overlays.toast(t("set.copied"), { kind: "ok" });
                    }}
                  >
                    <Icon name="copy" cls="xs" />
                    <span>{t("cloudSync.copyRecoveryKey")}</span>
                  </button>
                  <button type="button" className="btn xs ghost" onClick={() => handleOpenEmergencyKit(recoveryKey)}>
                    <Icon name="download" cls="xs" />
                    <span>{t("cloudSync.emergencyKitCta")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-label={t("cloudSync.modeRecovery")}
                    onClick={() => {
                      setRecoveryKey(generateSyncRecoveryKey());
                      setRecoveryAck(false);
                    }}
                  >
                    <Icon name="reload" cls="xs" />
                  </button>
                </div>
              </div>
              <label className="rm-sync-ack">
                <input type="checkbox" checked={recoveryAck} onChange={(e) => setRecoveryAck(e.target.checked)} />
                <span>{t("cloudSync.recoverySavedAck")}</span>
              </label>
            </>
          ) : (
            <div className="rm-sync-form-row">
              <input
                type={showSecrets ? "text" : "password"}
                className="input"
                minLength={8}
                required
                autoComplete="new-password"
                placeholder={t("cloudSync.passphrasePlaceholder")}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                disabled={busy}
              />
              <input
                type={showSecrets ? "text" : "password"}
                className="input"
                minLength={8}
                required
                autoComplete="new-password"
                placeholder={t("cloudSync.confirmPassphrasePlaceholder")}
                value={confirmPassphrase}
                onChange={(e) => setConfirmPassphrase(e.target.value)}
                disabled={busy}
              />
              <button type="button" className="btn xs ghost" onClick={() => setShowSecrets((v) => !v)}>
                <Icon name={showSecrets ? "focusOff" : "inspect"} cls="xs" />
              </button>
            </div>
          )}

          <div className="rm-sync-acts">
            <button
              type="submit"
              className="btn sm primary"
              disabled={busy || (setupMode === "recovery" ? !recoveryAck : passphrase.trim().length < 8)}
            >
              <Icon name="shield" cls="xs" />
              <span>{busy ? t("cloudSync.enabling") : t("cloudSync.enableCta")}</span>
            </button>
            {forceResetVault ? (
              <button type="button" className="btn sm ghost" disabled={busy} onClick={() => setForceResetVault(false)}>
                {t("common.cancel")}
              </button>
            ) : null}
          </div>
        </form>
      ) : !isUnlocked ? (
        <form className="rm-sync-panel" onSubmit={(e) => void handleUnlock(e)}>
          <div className="rm-sync-ns-copy">
            <span className="rm-sync-ns-title">{t("cloudSync.unlockTitle")}</span>
            <span className="rm-sync-ns-sub">{t("cloudSync.unlockSub")}</span>
          </div>
          <div className="rm-sync-form-row">
            <input
              type={showSecrets ? "text" : "password"}
              className="input"
              required
              autoComplete="current-password"
              placeholder={t("cloudSync.unlockInputPlaceholder")}
              value={unlockInput}
              onChange={(e) => setUnlockInput(e.target.value)}
              disabled={busy}
            />
            <button type="button" className="btn xs ghost" onClick={() => setShowSecrets((v) => !v)}>
              <Icon name={showSecrets ? "focusOff" : "inspect"} cls="xs" />
            </button>
            <button type="submit" className="btn sm primary" disabled={busy || unlockInput.trim().length < 8}>
              <Icon name="unlock" cls="xs" />
              <span>{busy ? t("cloudSync.unlocking") : t("cloudSync.unlockCta")}</span>
            </button>
          </div>
          <div className="rm-sync-acts">
            <button
              type="button"
              className="btn xs ghost"
              disabled={busy}
              onClick={() => void handleStartDeviceHandoff()}
            >
              <Icon name="key" cls="xs" />
              <span>{t("cloudSync.handoffStartCta")}</span>
            </button>
            <button
              type="button"
              className="btn xs ghost"
              style={{ color: "var(--status-error)" }}
              onClick={() => void handleRequestResetVault()}
            >
              {t(nightly ? "cloudSync.nightlyResetVaultCta" : "cloudSync.resetVaultCta")}
            </button>
          </div>
          {handoffWaiting ? (
            <div className="rm-sync-recovery-box">
              <div>
                <div className="rm-sync-ns-sub">
                  {t("cloudSync.handoffWaitingHint")} · <span className="num">{handoffRemainLabel}</span>
                </div>
                <code>{handoffWaiting.code}</code>
              </div>
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  stopHandoffPoll();
                  setHandoffWaiting(null);
                }}
              >
                {t("common.cancel")}
              </button>
            </div>
          ) : null}
        </form>
      ) : (
        <>
          <div className="rm-sync-ns-list">
            {VISIBLE_CLOUD_SYNC_NAMESPACES.map((ns) => {
              const checked = nightly
                ? localState.enabledNamespaces[ns] === true
                : localState.enabledNamespaces[ns] !== false;
              return (
                <div key={ns} className="rm-sync-ns-row">
                  <div className="rm-sync-ns-copy">
                    <span className="rm-sync-ns-title">{t(`cloudSync.ns.${ns}`)}</span>
                    <span className="rm-sync-ns-sub">{t(`cloudSync.ns.${ns}Sub`)}</span>
                  </div>
                  <button
                    type="button"
                    className="switch"
                    role="switch"
                    aria-checked={checked}
                    aria-label={t(`cloudSync.ns.${ns}`)}
                    disabled={nightly && (syncing || busy)}
                    onClick={() => handleToggleNamespace(ns)}
                  />
                </div>
              );
            })}
          </div>

          {localState.syncEnabled && activeConflicts.length > 0 ? (
            <div className="rm-sync-conflicts" role="status">
              <span>{t("cloudSync.nightlyConflictPending", { count: activeConflicts.length })}</span>
              {pendingConflicts.length < activeConflicts.length ? (
                <button className="btn xs ghost" type="button" onClick={() => setShowDeferred(true)}>
                  {t("cloudSync.nightlyConflictReviewCta")}
                </button>
              ) : null}
              {pendingConflicts.length ? <span>{t("cloudSync.conflictChoicesSub")}</span> : null}
              <div className="rm-sync-conflict-list">
                {pendingConflicts.map((conflict) => (
                  <div key={`${conflict.namespace}:${conflict.syncId}:${conflict.remoteVersion}`}>
                    <span>{t(`cloudSync.ns.${conflict.namespace}`)}</span>
                    {" · "}
                    <code>{conflict.syncId}</code>
                    {" · "}
                    {t("cloudSync.nightlyConflictRevision", { version: conflict.remoteVersion })}
                    <div className="rm-sync-acts">
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={busy || syncing}
                        onClick={() => void handleResolveConflict(conflict, "local")}
                      >
                        {t("cloudSync.conflictKeepLocalCta")}
                      </button>
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={busy || syncing}
                        onClick={() => void handleResolveConflict(conflict, "remote")}
                      >
                        {t("cloudSync.conflictKeepRemoteCta")}
                      </button>
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={busy || syncing}
                        onClick={() => void handleResolveConflict(conflict, "defer")}
                      >
                        {t("cloudSync.conflictDeferCta")}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="rm-sync-panel-row">
            <span className="rm-sync-sub">
              {t("cloudSync.statsLine", {
                cursor: Math.max(localState.cursor, vaultStatus?.lastCursor ?? 0),
                count: totalCloudRecords,
              })}
              {" · "}
              {localState.lastSyncedAt
                ? new Date(localState.lastSyncedAt).toLocaleTimeString()
                : t("cloudSync.neverSynced")}
            </span>
            <div className="rm-sync-acts">
              <button
                type="button"
                className="btn xs ghost"
                disabled={busy}
                onClick={() => setApproveOpen((prev) => !prev)}
              >
                <Icon name="key" cls="xs" />
                <span>{t("cloudSync.handoffApproveCta")}</span>
              </button>
              {nightly ? (
                <>
                  {localState.syncEnabled ? (
                    <button type="button" className="btn xs ghost" disabled={busy} onClick={handlePauseNightlySync}>
                      <Icon name="pause" cls="xs" />
                      <span>{t("cloudSync.nightlyPauseCta")}</span>
                    </button>
                  ) : null}
                  {localState.syncEnabled && localState.lastSyncedAt && !localState.pushEnabled ? (
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={busy || syncing}
                      onClick={() => void handleEnableNightlyPush()}
                    >
                      <Icon name="arrowUp" cls="xs" />
                      <span>{t("cloudSync.nightlyPushCta")}</span>
                    </button>
                  ) : null}
                  {localState.syncEnabled && localState.pushEnabled ? (
                    <span className="rm-sync-sub">{t("cloudSync.nightlyPushEnabled")}</span>
                  ) : null}
                </>
              ) : null}
              <button
                type="button"
                className="btn xs ghost"
                style={{ color: "var(--status-error)" }}
                disabled={busy}
                onClick={() => void handleWipeCloud()}
              >
                <Icon name="trash" cls="xs" />
                <span>{t(nightly ? "cloudSync.nightlyWipeCloud" : "cloudSync.wipeCloud")}</span>
              </button>
              <button type="button" className="btn xs ghost" disabled={busy} onClick={handleLockOnDevice}>
                <Icon name="lock" cls="xs" />
                <span>{t("cloudSync.lockDevice")}</span>
              </button>
            </div>
          </div>

          {approveOpen ? (
            <form className="rm-sync-panel" onSubmit={(e) => void handleApproveDeviceHandoff(e)}>
              <div className="rm-sync-ns-copy">
                <span className="rm-sync-ns-title">{t("cloudSync.handoffApproveTitle")}</span>
                <span className="rm-sync-ns-sub">{t("cloudSync.handoffApproveSub")}</span>
              </div>
              <div className="rm-sync-form-row">
                <input
                  type="text"
                  className="input"
                  style={{ maxWidth: 180, letterSpacing: "0.14em" }}
                  placeholder="123-456"
                  value={approveCodeInput}
                  onChange={(e) => setApproveCodeInput(e.target.value)}
                  disabled={busy}
                />
                <button
                  type="submit"
                  className="btn sm primary"
                  disabled={busy || approveCodeInput.replace(/[^0-9]/g, "").length !== 6}
                >
                  {t("cloudSync.handoffApproveSubmit")}
                </button>
              </div>
            </form>
          ) : null}

          <PortableAssetsPanel />
        </>
      )}

      {accountId ? <EncryptedSharesPanel cloud={cloud} ensureAccessToken={ensureAccessToken} /> : null}

      <div className="rm-sync-foot">
        <span>{t("cloudSync.privacyFoot")}</span>
      </div>
    </section>
  );
}
