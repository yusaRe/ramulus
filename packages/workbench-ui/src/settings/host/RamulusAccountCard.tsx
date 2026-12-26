// Optional Ramulus Account card (GitHub OAuth, Google OAuth, Email 6-digit OTP, Device Code Flow,
// Host binding, Layer 1 Host Directory with 1-click zero-QR Connect & Repair, and App Store-compliant Account Deletion).
// Also exports `<CloudHostFleetBanner>` for Settings › Host & connections so Hosts are never duplicated across cards.
// Strictly optional & Local-first: zero forced sign-in popups when signed out.
import "./ramulus-account.css";
import { type CloudClient, createCloudClient, loadStoredCloudSession, saveStoredSyncKey } from "@ramulus/client";
import {
  type CloudBindingStatus,
  type CloudDeviceFlowStart,
  type CloudHostDirectoryEntry,
  type CloudOAuthProvider,
  type CloudProvidersDiscovery,
  type CloudSessionTokens,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  ramulusSiteUrl,
} from "@ramulus/core";
import {
  type FormEvent,
  type MouseEvent as RMouseEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../../errors.ts";
import { CloudSandboxCard } from "../../host/CloudSandboxCard.tsx";
import { hasCloudRoute, recheckCloudHost } from "../../host/cloud-host-setup.ts";
import { useCloudHostName } from "../../host/display-names.ts";
import { useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import {
  activeCloudUser,
  bindLocalHostToCloudOnce,
  broadcastCloudAuthUpdated,
  clearPendingCloudAuthNotices,
  cloudUserInitials,
  ensureFreshCloudSession,
  getCloudAccountSnapshot,
  getRecentCloudDirectoryHosts,
  refreshCloudDirectoryAndHeal,
  setCloudHostStatusSnapshot,
  signOutCloudAccount,
  unlockedCloudSyncLabel,
  useCloudAccountState,
} from "../../model/use-cloud-account.ts";
import { isRemoteOnlyPlatform } from "../../platform.ts";
import { openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { getDefaultDeviceName, useDeviceEnvironment } from "../../shell/environment.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import type { SettingPageId } from "../registry.ts";
import { AccountSecurityPanel, CloudLinkedProvidersSection, CloudSessionsSection } from "./AccountSecurityPanel.tsx";
import { BillingPlanPanel } from "./BillingPlanPanel.tsx";
import {
  CloudHostBadge,
  CloudHostSetupHint,
  confirmPublishedRoute,
  GitHubMark,
  GoogleMark,
  maybePromptPostBindReachability,
  openCloudSignInDialog,
  startCloudOAuthProvider,
} from "./CloudSignInDialog.tsx";
import { canOfferDefaultRelay, primeRemoteAccessStatus } from "./remote-access-resource.ts";

function hostPlatformName(platform: string) {
  if (platform === "darwin") return getDefaultDeviceName("macos");
  if (platform === "win32") return getDefaultDeviceName("windows");
  if (platform === "linux") return getDefaultDeviceName("linux");
  return platform;
}

function directoryTime(timestamp: number, locale: string) {
  return new Date(timestamp).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
}

function readPendingDeviceCode(): string {
  try {
    return globalThis.sessionStorage?.getItem("ramulus.cloud.pendingDeviceCode") ?? "";
  } catch {
    return "";
  }
}

function readPendingAuthError(): string | null {
  try {
    const val = globalThis.sessionStorage?.getItem("ramulus.cloud.authError");
    if (val) globalThis.sessionStorage?.removeItem("ramulus.cloud.authError");
    return val;
  } catch {
    return null;
  }
}

function LocalHostSetup({ cloudClient }: { cloudClient?: CloudClient }) {
  const api = useShell();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [review, setReview] = useState(false);
  const openSettings = () => api.openSettings("host", "remoteAccess.title");

  async function enable() {
    if (busy) return;
    const client = api.host.client;
    setBusy(true);
    setMessage(null);
    try {
      // A stale directory must never overwrite an opt-out, custom Relay or another operator's setup.
      const status = await client.getRemoteAccess?.(undefined, { fresh: true });
      if (!client.provisionRelay || !canOfferDefaultRelay(api.host, status ?? null)) {
        if (status?.config.relayConfigured && (await confirmPublishedRoute(api, "relay", status, cloudClient))) return;
        openSettings();
        return;
      }
      const next = await client.provisionRelay({ relayMode: "official", onlyIfPending: true });
      primeRemoteAccessStatus(api.host, next);
      if (next.config.relayMode !== "official" || !(await confirmPublishedRoute(api, "relay", next, cloudClient))) {
        setMessage(t("cloudAccount.routePending"));
        setReview(true);
        return;
      }
      api.overlays.toast(t("cloudAccount.reachabilityDoneRelay"), { kind: "ok" });
    } catch (err) {
      setMessage(formatUserError(err, t));
      setReview(true);
    } finally {
      setBusy(false);
    }
  }

  const manual = review || !api.host.client.provisionRelay || !api.host.client.getRemoteAccess;
  return (
    <div className="rm-fleet-reach-tip" role="status">
      <div className="rm-acct-copy">
        <strong className="rm-acct-title rm-fleet-reach-title">{t("cloudAccount.noRoutesBannerTitle")}</strong>
        <p className="rm-acct-sub">{message ?? t("cloudAccount.noRoutesBannerSub")}</p>
      </div>
      <button type="button" className="btn sm primary" disabled={busy} onClick={manual ? openSettings : enable}>
        <Icon name="globe" cls="xs" />
        <span>
          {busy
            ? t("cloudAccount.enablingChannel")
            : t(manual ? "remoteAccess.title" : "cloudAccount.enableRelayQuickCta")}
        </span>
      </button>
    </div>
  );
}

export interface RamulusAccountCardProps {
  /** `"account"` renders the dedicated Account Page layout (with quick links & inline security); `"full"` keeps the compact all-in-one card. */
  mode?: "full" | "account" | undefined;
  onPaired?: ((hostId: string) => void) | undefined;
  onNavigate?: ((page: SettingPageId, key?: string) => void) | undefined;
  /** Optional injected CloudClient for deterministic tests. */
  cloudClient?: CloudClient | undefined;
}

export function RamulusAccountCard({
  mode = "full",
  onPaired,
  onNavigate,
  cloudClient: injectedClient,
}: RamulusAccountCardProps) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const locale = useLocale();
  const acct = useCloudAccountState();
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const sources = useHostTree((s) => s.hostSources);
  const localHostId = useHostTree((s) => (isRemoteOnly ? null : (s.host?.id ?? null)));
  const localLive = useHostTree((s) => s.connection === "live");
  const hasHostBindingApi = !isRemoteOnly && typeof api.host.client.getCloudAccount === "function";

  const [hostStatus, setHostStatus] = useState<CloudBindingStatus | null>(() => acct.hostStatus);
  const [session, setSession] = useState<CloudSessionTokens | null>(() => loadStoredCloudSession());
  const [providers, setProviders] = useState<CloudProvidersDiscovery | null>(null);
  const [hosts, setHosts] = useState<CloudHostDirectoryEntry[]>(() => [...acct.hosts]);
  const cloudName = useCloudHostName(hosts, sources);
  const [loadingHosts, setLoadingHosts] = useState(Boolean(session || hostStatus?.bound));
  const refreshingHosts = loadingHosts || acct.loadingHosts;
  const waitingForHosts = hosts.length === 0 && refreshingHosts;
  const hostsUnavailable = hosts.length === 0 && Boolean(acct.lastHostsError);

  // Email 6-digit OTP inline state
  const [showEmailForm, setShowEmailForm] = useState(false);
  const [emailInput, setEmailInput] = useState("");
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpEmail, setOtpEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);

  // Device Code flow state (both Host-side initiation & Client-side approval)
  const [deviceFlow, setDeviceFlow] = useState<(CloudDeviceFlowStart & { deadline: number }) | null>(null);
  const [deviceApproveInput, setDeviceApproveInput] = useState(() => readPendingDeviceCode());
  const [deviceApproveOpen, setDeviceApproveOpen] = useState(() => Boolean(readPendingDeviceCode()));
  const [deviceBusy, setDeviceBusy] = useState(false);
  const [approvedAt, setApprovedAt] = useState(0);
  const panelVisible = usePanelVisible();

  // Delete account confirmation state (App Store compliant)
  const [showDeleteBox, setShowDeleteBox] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState("");

  // Action busy / feedback state
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(() => readPendingAuthError() ?? acct.pendingAuthError);
  const [notice, setNotice] = useState<string | null>(null);

  const controlPlaneUrl = hostStatus?.controlPlaneUrl ?? providers?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const cloud = useMemo(
    () =>
      injectedClient ??
      createCloudClient({
        controlPlaneUrl,
        ...(api.platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
      }),
    [api.platform.distribution, injectedClient, controlPlaneUrl],
  );

  const deviceRequest = useRef<AbortController | null>(null);
  useEffect(() => () => deviceRequest.current?.abort(), []);

  // Clear pending sessionStorage auth banner once displayed
  useEffect(() => {
    if (acct.pendingAuthError || acct.pendingAuthLinked) {
      clearPendingCloudAuthNotices();
    }
  }, [acct.pendingAuthError, acct.pendingAuthLinked]);

  // Resend OTP cooldown countdown
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const id = setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [resendCooldown]);

  const ensureValidSession = useCallback(async (): Promise<CloudSessionTokens | null> => {
    if (!session) return null;
    const fresh = await ensureFreshCloudSession(cloud);
    if (fresh && fresh !== session) {
      setSession(fresh);
    }
    return fresh;
  }, [cloud, session]);

  const ensureValidAccessToken = useCallback(
    async (): Promise<string | null> => (await ensureValidSession())?.accessToken ?? null,
    [ensureValidSession],
  );
  const resolvedProviderFlags = useMemo(
    () => providers?.providers ?? { github: true, google: true, email: true },
    [providers?.providers],
  );

  const loadHostStatus = useCallback(async () => {
    if (!hasHostBindingApi || !api.host.client.getCloudAccount) return;
    try {
      const st = await api.host.client.getCloudAccount();
      setHostStatus(st);
      setCloudHostStatusSnapshot(st);
    } catch {
      // Host may be starting up or older version
    }
  }, [api.host.client, hasHostBindingApi]);

  const hostEnabled = hostStatus ? hostStatus.enabled : true;
  const loadProviders = useCallback(async () => {
    if (!hostEnabled) return;
    try {
      const discovered =
        hasHostBindingApi && api.host.client.getCloudAccountProviders
          ? await api.host.client.getCloudAccountProviders()
          : await cloud.getProviders();
      setProviders(discovered);
    } catch {
      // Offline or unreachable control plane — stay calm and local-first
    }
  }, [api.host.client, cloud, hasHostBindingApi, hostEnabled]);

  const loadDirectoryHosts = useCallback(async () => {
    if (!session && !hostStatus?.bound) {
      setHosts([]);
      setLoadingHosts(false);
      return;
    }
    setLoadingHosts(true);
    try {
      const list = await refreshCloudDirectoryAndHeal(api.host, {
        cloudClient: cloud,
        alsoProbeVault: getCloudAccountSnapshot().vaultConfigured === null && !getRecentCloudDirectoryHosts(),
        ...(api.platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
      });
      setHosts(list);
    } catch {
      // Keep cached hosts cleanly on transient offline errors
    } finally {
      setLoadingHosts(false);
    }
  }, [api.host, api.platform.distribution, cloud, hostStatus?.bound, session]);

  useEffect(() => {
    void loadHostStatus();
  }, [loadHostStatus]);

  useEffect(() => {
    setHosts([...acct.hosts]);
  }, [acct.hosts]);
  useEffect(() => {
    if (hasHostBindingApi) setHostStatus(acct.hostStatus);
  }, [acct.hostStatus, hasHostBindingApi]);
  useEffect(() => {
    if (!hasHostBindingApi || !hostStatus?.bound) return;
    const check = () => {
      if (document.visibilityState !== "hidden") void loadHostStatus();
    };
    const timer = setInterval(check, hostStatus.heartbeatFailure === "network" ? 30_000 : 120_000);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [hasHostBindingApi, hostStatus?.bound, hostStatus?.heartbeatFailure, loadHostStatus]);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  useEffect(() => {
    if (!getRecentCloudDirectoryHosts(2500)) void loadDirectoryHosts();
  }, [loadDirectoryHosts]);

  // Listen for OAuth callback completion & /device?code= deep-link events
  useEffect(() => {
    const onAuthUpdated = (ev: Event) => {
      const detail = (ev as CustomEvent<{ session?: CloudSessionTokens | null; error?: string }>).detail;
      if (detail?.error) {
        setError(detail.error);
        return;
      }
      const next = detail?.session !== undefined ? detail.session : loadStoredCloudSession();
      setSession(next);
      setError(null);
      if (next && hasHostBindingApi && api.host.client.bindCloudAccount) {
        void bindLocalHostToCloudOnce(api.host.client, next, cloud.controlPlaneUrl)
          .then((st) => {
            if (st) setHostStatus(st);
            void loadDirectoryHosts();
          })
          .catch(() => {});
      } else if (!next) {
        setHosts([]);
      }
    };
    const onDeviceCode = (ev: Event) => {
      const code = (ev as CustomEvent<{ code?: string }>).detail?.code;
      if (code) {
        setNotice(null);
        setError(null);
        setDeviceApproveInput(code);
        setDeviceApproveOpen(true);
      }
    };
    window.addEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
    window.addEventListener("ramulus:cloud-device-code", onDeviceCode);
    return () => {
      window.removeEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
      window.removeEventListener("ramulus:cloud-device-code", onDeviceCode);
    };
  }, [api.host.client, cloud.controlPlaneUrl, hasHostBindingApi, loadDirectoryHosts]);

  const activeUser = session?.user ?? hostStatus?.user ?? null;
  const activePlan = activeUser?.plan ?? "free";
  const isSignedIn = Boolean(activeUser);
  const sourceByHostId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof sources>[number]>();
    for (const s of sources ?? []) {
      const id = s.host?.id ?? s.key;
      if (id) map.set(id, s);
    }
    return map;
  }, [sources]);

  const startOAuth = async (provider: CloudOAuthProvider) => {
    setError(null);
    setNotice(null);
    setBusyAction(`oauth:${provider}`);
    try {
      await startCloudOAuthProvider(api, provider, { cloudClient: cloud, controlPlaneUrl });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendEmailOtp = async (ev: FormEvent) => {
    ev.preventDefault();
    const email = emailInput.trim();
    if (!email) return;
    setError(null);
    setNotice(null);
    setOtpBusy(true);
    try {
      const res = await cloud.startEmailOtp(email);
      setOtpChallengeId(res.challengeId);
      setOtpEmail(res.email);
      setOtpCode("");
      setResendCooldown(res.cooldownSec || 45);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleVerifyEmailOtp = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!otpChallengeId || !otpEmail || otpCode.trim().length < 6) return;
    setError(null);
    setNotice(null);
    setOtpBusy(true);
    try {
      const nextSession = await cloud.verifyEmailOtp({
        challengeId: otpChallengeId,
        email: otpEmail,
        code: otpCode.trim(),
        deviceName: getDefaultDeviceName(env.os, env.formFactor),
        clientKind: api.platform.kind === "desktop" ? "desktop" : api.platform.kind === "mobile" ? "mobile" : "web",
      });
      broadcastCloudAuthUpdated({ session: nextSession });
      setSession(nextSession);
      setShowEmailForm(false);
      setOtpChallengeId(null);
      setOtpCode("");
      if (hasHostBindingApi && api.host.client.bindCloudAccount) {
        try {
          const st = await bindLocalHostToCloudOnce(api.host.client, nextSession, cloud.controlPlaneUrl);
          if (st) setHostStatus(st);
          void maybePromptPostBindReachability(api);
        } catch {
          // User can retry binding explicitly via "Bind this Host"
        }
      }
      await loadDirectoryHosts();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleBindThisHost = async () => {
    if (!api.host.client.bindCloudAccount) return;
    setError(null);
    setNotice(null);
    setBusyAction("bind");
    try {
      const fresh = await ensureValidSession();
      if (!fresh) throw new Error("Sign in first to bind this Host");
      const st = await bindLocalHostToCloudOnce(api.host.client, fresh, cloud.controlPlaneUrl);
      if (st) setHostStatus(st);
      await loadDirectoryHosts();
      void maybePromptPostBindReachability(api);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnbindThisHost = async () => {
    if (!api.host.client.unbindCloudAccount) return;
    setError(null);
    setNotice(null);
    setBusyAction("unbind");
    try {
      const st = await api.host.client.unbindCloudAccount({ revokeRemote: true });
      setHostStatus(st);
      setCloudHostStatusSnapshot(st);
      await loadDirectoryHosts();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncNow = async () => {
    setError(null);
    setNotice(null);
    setBusyAction("sync");
    try {
      if (hasHostBindingApi && hostStatus?.bound && api.host.client.refreshCloudAccount) {
        const st = await api.host.client.refreshCloudAccount();
        setHostStatus(st);
        setCloudHostStatusSnapshot(st);
      }
      await loadDirectoryHosts();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleHostMesh = async (entry: CloudHostDirectoryEntry) => {
    setError(null);
    setBusyAction(`mesh:${entry.hostId}`);
    try {
      const next = !entry.meshOptIn;
      if (session) {
        const fresh = await ensureValidSession();
        if (!fresh) return;
        await cloud.setHostMeshOptIn(fresh.accessToken, entry.hostId, next);
      } else if (entry.hostId === localHostId && api.host.client.setCloudMeshOptIn) {
        await api.host.client.setCloudMeshOptIn(next);
      } else {
        return;
      }
      setHosts((prev) => prev.map((h) => (h.hostId === entry.hostId ? { ...h, meshOptIn: next } : h)));
      api.overlays.toast(
        t(next ? "cloudAccount.meshEnabledToast" : "cloudAccount.meshDisabledToast", { name: cloudName(entry) }),
        { kind: "ok" },
      );
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncMeshPeers = async () => {
    if (!api.host.client.syncCloudMeshPeers || busyAction !== null) return;
    setError(null);
    setBusyAction("mesh-sync");
    try {
      const res = await api.host.client.syncCloudMeshPeers();
      if (res.failed.length > 0 && res.added.length === 0) {
        setError(res.failed.map((f) => `${f.name}: ${f.error}`).join(" · "));
      } else {
        api.overlays.toast(
          t("cloudAccount.meshSyncSummary", {
            added: res.added.length,
            skipped: res.skipped.length,
            failed: res.failed.length,
          }),
          { kind: res.failed.length > 0 ? "info" : "ok" },
        );
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStartHostDeviceFlow = async () => {
    if (deviceBusy || !api.host.client.startCloudDeviceAuth || !api.host.client.pollCloudDeviceAuth) return;
    setError(null);
    setNotice(null);
    const controller = new AbortController();
    deviceRequest.current?.abort();
    deviceRequest.current = controller;
    setDeviceBusy(true);
    try {
      const started = await api.host.client.startCloudDeviceAuth(controller.signal);
      if (!controller.signal.aborted) setDeviceFlow({ ...started, deadline: Date.now() + started.expiresIn * 1000 });
    } catch (err) {
      if (!controller.signal.aborted) setError(formatUserError(err, t));
    } finally {
      if (!controller.signal.aborted) setDeviceBusy(false);
    }
  };

  useEffect(() => {
    const poll = api.host.client.pollCloudDeviceAuth;
    if (!deviceFlow || !poll || session) return;
    const controller = new AbortController();
    const interval = Math.max(3, deviceFlow.interval) * 1000;
    const until = deviceFlow.deadline;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await poll(deviceFlow.deviceCode, controller.signal);
        if (controller.signal.aborted) return;
        if (result.poll.status === "approved") {
          setDeviceFlow(null);
          setNotice(null);
          setHostStatus(result.status);
          setCloudHostStatusSnapshot(result.status);
          broadcastCloudAuthUpdated({ session: result.poll.session });
          setSession(result.poll.session);
          void maybePromptPostBindReachability(api);
          return;
        }
        if (result.poll.status === "denied" || result.poll.status === "expired") {
          setDeviceFlow(null);
          setNotice(t(result.poll.status === "denied" ? "cloudAccount.deviceDenied" : "auth.deviceCodeExpired"));
          return;
        }
        setNotice(null);
      } catch {
        if (controller.signal.aborted) return;
        setNotice(t("cloudAccount.deviceRetry"));
      }
      timer = setTimeout(check, Math.min(interval, Math.max(0, until - Date.now())));
    };
    timer = setTimeout(check, interval);
    const expiry = setTimeout(
      () => {
        controller.abort();
        clearTimeout(timer);
        setDeviceFlow(null);
        setNotice(t("auth.deviceCodeExpired"));
      },
      Math.max(0, until - Date.now()),
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(expiry);
    };
  }, [api, deviceFlow, session, t]);

  // A headless Host may take a device-code poll and a heartbeat to appear.
  // Keep checks bounded even if the session rotates, and never start a pairing.
  const waitingForRoute = hosts.some(
    (entry) =>
      entry.online && !hasCloudRoute(entry) && (entry.hostId === localHostId || !sourceByHostId.has(entry.hostId)),
  );
  const refreshPending = useEffectEvent(() => {
    if (!document.hidden && !getRecentCloudDirectoryHosts(1500)) void loadDirectoryHosts();
  });
  const accountId = activeUser?.id;
  useEffect(() => {
    if (!panelVisible || !accountId || (!waitingForRoute && (!approvedAt || Date.now() - approvedAt > 30000))) return;
    const timers = [3500, 8500, 18000, 30000].map((ms) => setTimeout(refreshPending, ms));
    const onVisible = () => refreshPending();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      timers.forEach(clearTimeout);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [accountId, approvedAt, panelVisible, waitingForRoute]);

  const clearDeviceCode = () => {
    setDeviceApproveInput("");
    setDeviceApproveOpen(false);
    try {
      globalThis.sessionStorage?.removeItem("ramulus.cloud.pendingDeviceCode");
    } catch {
      // The local state is sufficient when session storage is disabled.
    }
  };

  const handleApproveDeviceCode = async (decision: "approved" | "deny") => {
    const code = deviceApproveInput.trim();
    if (!code || deviceBusy) return;
    const pending = readPendingDeviceCode();
    setError(null);
    setNotice(null);
    setDeviceBusy(true);
    try {
      const fresh = await ensureValidSession();
      if (!fresh) return setError(t("cloudAccount.signInCta"));
      if (readPendingDeviceCode() !== pending) return;
      await cloud.approveDeviceCode(fresh.accessToken, code, decision);
      // Preserve another request that arrived while this decision was in flight.
      if (readPendingDeviceCode() !== pending) return;
      clearDeviceCode();
      setNotice(t(decision === "approved" ? "cloudAccount.deviceApproved" : "cloudAccount.deviceDenied"));
      if (decision === "approved") setApprovedAt(Date.now());
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setDeviceBusy(false);
    }
  };

  const handleConnectCloudHost = async (entry: CloudHostDirectoryEntry) => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost || connectingHostId) return;
    setError(null);
    setNotice(null);
    setConnectingHostId(entry.hostId);
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry, cloud);
      const fresh = await ensureValidSession();
      if (!fresh) {
        openCloudSignInDialog(api, { onPaired });
        return;
      }
      const pairedHostId = await pairCloudHost(entry, fresh.accessToken, getDefaultDeviceName(env.os, env.formFactor));
      onPaired?.(pairedHostId);
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: cloudName(entry) }), { kind: "ok" });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setConnectingHostId(null);
    }
  };

  const handleRemoveDirectoryHost = async (entry: CloudHostDirectoryEntry) => {
    const ok = await api.overlays.confirm({
      title: t("cloudAccount.hostRemoveConfirmTitle"),
      body: t("cloudAccount.hostRemoveConfirmBody", { name: cloudName(entry) }),
      ok: t("cloudAccount.hostRemove"),
      danger: true,
    });
    if (!ok) return;
    setError(null);
    setBusyAction(`rm:${entry.hostId}`);
    try {
      const fresh = await ensureValidSession();
      if (!fresh) return;
      await cloud.unbindHost(fresh.accessToken, entry.hostId);
      setHosts((prev) => prev.filter((h) => h.hostId !== entry.hostId));
      if (entry.hostId === localHostId && api.host.client.unbindCloudAccount) {
        const st = await api.host.client.unbindCloudAccount({ revokeRemote: false });
        setHostStatus(st);
        setCloudHostStatusSnapshot(st);
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  const handleSignOut = async () => {
    setError(null);
    setNotice(null);
    setBusyAction("signout");
    try {
      await signOutCloudAccount(hasHostBindingApi ? api.host.client : undefined, {
        revokeRemoteHost: true,
        cloudClient: cloud,
        ...(api.platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
      });
      setSession(null);
      setHosts([]);
      if (hostStatus?.bound) {
        setHostStatus((prev) => (prev ? { ...prev, bound: false, user: null, entitlements: null } : prev));
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteAccount = async () => {
    if (deleteConfirmText.trim() !== "DELETE") return;
    setError(null);
    setNotice(null);
    setBusyAction("delete");
    try {
      const fresh = await ensureValidSession();
      if (!fresh) throw new Error("Sign in again to delete your account");
      await cloud.deleteAccount(fresh.accessToken);
      saveStoredSyncKey(
        fresh.user.id,
        null,
        api.platform.distribution === "nightly" ? { distribution: "nightly" } : undefined,
      );
      if (hostStatus?.bound && api.host.client.unbindCloudAccount) {
        const st = await api.host.client.unbindCloudAccount({ revokeRemote: false }).catch(() => null);
        if (st) {
          setHostStatus(st);
          setCloudHostStatusSnapshot(st);
        }
      }
      broadcastCloudAuthUpdated({ session: null });
      setSession(null);
      setHosts([]);
      setShowDeleteBox(false);
      setDeleteConfirmText("");
      setNotice(t("cloudAccount.deleted"));
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyAction(null);
    }
  };

  // Explicit air-gapped OSS mode (`RAMULUS_CLOUD_URL=off`)
  if (hostStatus && !hostStatus.enabled) {
    return (
      <section className="rm-acct-card" data-ramulus-cloud-account="disabled">
        <div className="rm-acct-head">
          <div className="rm-acct-ident">
            <span className="rm-acct-avatar" aria-hidden="true">
              <Icon name="user" cls="sm" />
            </span>
            <div className="rm-acct-copy">
              <div className="rm-acct-title-row">
                <h3 className="rm-acct-title">{t("cloudAccount.title")}</h3>
                <span className="rm-acct-badge">{t("cloudAccount.optionalBadge")}</span>
              </div>
              <p className="rm-acct-sub">{t("cloudAccount.disabledNote")}</p>
            </div>
          </div>
        </div>
      </section>
    );
  }

  const githubEnabled = providers ? providers.providers.github : true;
  const googleEnabled = providers ? providers.providers.google : true;
  const emailEnabled = providers ? providers.providers.email : true;
  const planLabel = t(`cloudBilling.plan.${activePlan}`);
  const isPaidPlan = activePlan !== "free";
  const cloudOverviewUrl = ramulusSiteUrl("/cloud/", locale);
  const securityUrl = ramulusSiteUrl("/security/", locale);
  const privacyUrl = providers?.legal.privacyUrl ?? ramulusSiteUrl("/privacy/", locale);
  const termsUrl = providers?.legal.termsUrl ?? ramulusSiteUrl("/terms/", locale);
  const handleExternalLinkClick = (url: string) => (ev: RMouseEvent<HTMLAnchorElement>) => {
    if (api.platform.openExternal) {
      ev.preventDefault();
      openExternalUrl(url, api.platform);
    }
  };

  const syncBadgeLabel =
    acct.syncState === "unlocked"
      ? t(unlockedCloudSyncLabel(acct))
      : acct.syncState === "locked"
        ? t("cloudSync.lockedBadge")
        : acct.syncState === "error"
          ? t("cloudSync.errorBadge")
          : t("cloudSync.notConfiguredBadge");

  return (
    <section
      className="rm-acct-card"
      aria-label={t("cloudAccount.title")}
      data-ramulus-cloud-account={isSignedIn ? "signed-in" : "signed-out"}
    >
      <div className="rm-acct-head">
        <div className="rm-acct-ident">
          <span className="rm-acct-avatar" aria-hidden="true">
            {activeUser?.avatarUrl ? (
              <img src={activeUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : activeUser ? (
              cloudUserInitials(activeUser.displayName)
            ) : (
              <Icon name="user" cls="sm" />
            )}
          </span>
          <div className="rm-acct-copy">
            <div className="rm-acct-title-row">
              <h3 className="rm-acct-title">{activeUser ? activeUser.displayName : t("cloudAccount.title")}</h3>
              {isSignedIn ? (
                <span className={`rm-acct-badge ${isPaidPlan ? "is-pro" : ""}`}>{planLabel}</span>
              ) : (
                <span className="rm-acct-badge">{t("cloudAccount.optionalBadge")}</span>
              )}
            </div>
            <p className="rm-acct-sub">{activeUser?.email ?? t("cloudAccount.lead")}</p>
          </div>
        </div>

        {isSignedIn ? (
          <div className="rm-acct-acts">
            <button
              type="button"
              className="btn sm ghost"
              disabled={busyAction !== null}
              aria-busy={busyAction === "sync"}
              onClick={() => void handleSyncNow()}
            >
              {busyAction === "sync" ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
              <span>{t("cloudAccount.syncNow")}</span>
            </button>
            <button
              type="button"
              className="btn sm ghost"
              disabled={busyAction !== null}
              onClick={() => void handleSignOut()}
            >
              <span>{t("cloudAccount.signOut")}</span>
            </button>
          </div>
        ) : null}
      </div>

      {error ? (
        <div className="rm-acct-alert" role="alert">
          {error}
        </div>
      ) : null}

      {notice ? (
        <div className="rm-acct-notice" role="status">
          {notice}
        </div>
      ) : null}

      {session ? (
        <Disclosure
          summary={t("cloudAccount.deviceApproveToggle")}
          open={deviceApproveOpen}
          onToggle={setDeviceApproveOpen}
        >
          <div className="rm-acct-approval">
            <p className="rm-acct-setup-hint">{t("cloudAccount.deviceReview")}</p>
            <div className="rm-acct-form-row">
              <input
                type="text"
                aria-label={t("cloudAccount.deviceApproveToggle")}
                autoComplete="off"
                spellCheck={false}
                className="input"
                inputMode="text"
                autoCapitalize="characters"
                placeholder={t("cloudAccount.deviceCodePlaceholder")}
                value={deviceApproveInput}
                onChange={(e) => setDeviceApproveInput(e.target.value.toUpperCase())}
                disabled={deviceBusy}
              />
              <div className="rm-acct-acts">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={deviceBusy || deviceApproveInput.trim().length < 8}
                  onClick={() => void handleApproveDeviceCode("approved")}
                >
                  {t("cloudAccount.deviceApprove")}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={deviceBusy || deviceApproveInput.trim().length < 8}
                  onClick={() => void handleApproveDeviceCode("deny")}
                >
                  {t("cloudAccount.deviceDeny")}
                </button>
              </div>
            </div>
          </div>
        </Disclosure>
      ) : null}

      {!session && deviceApproveOpen && deviceApproveInput ? (
        <div className="rm-acct-device-code" role="status">
          <div className="rm-acct-copy">
            <strong>{t("cloudAccount.deviceApproveToggle")}</strong>
            <p className="rm-acct-setup-hint">{t("cloudAccount.deviceSignIn")}</p>
          </div>
          <div className="rm-acct-acts">
            <code>{deviceApproveInput}</code>
            <button type="button" className="btn sm ghost" onClick={clearDeviceCode}>
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {!isSignedIn ? (
        <>
          {!deviceApproveOpen ? (
            <div className="rm-signin-perks">
              <span className="rm-signin-perk">
                <Icon name="bolt" cls="xs" />
                <span>{t("cloudAccount.perkZeroQr")}</span>
              </span>
              <span className="rm-signin-perk">
                <Icon name="shield" cls="xs" />
                <span>{t("cloudAccount.perkE2eeSync")}</span>
              </span>
              <span className="rm-signin-perk">
                <Icon name="bell" cls="xs" />
                <span>{t("cloudAccount.perkPushShare")}</span>
              </span>
            </div>
          ) : null}

          <div className="rm-acct-providers">
            <button
              type="button"
              className={`rm-acct-provider-btn ${!githubEnabled ? "has-tag" : ""}`}
              data-cloud-provider="github"
              disabled={!githubEnabled || busyAction !== null}
              onClick={() => void startOAuth("github")}
            >
              <span className="rm-acct-provider-lead">
                <GitHubMark />
                <span>{t("cloudAccount.continueGithub")}</span>
              </span>
              {!githubEnabled ? <span className="rm-acct-provider-tag">{t("cloudAccount.notConfigured")}</span> : null}
            </button>

            <button
              type="button"
              className={`rm-acct-provider-btn ${!googleEnabled ? "has-tag" : ""}`}
              data-cloud-provider="google"
              disabled={!googleEnabled || busyAction !== null}
              onClick={() => void startOAuth("google")}
            >
              <span className="rm-acct-provider-lead">
                <GoogleMark />
                <span>{t("cloudAccount.continueGoogle")}</span>
              </span>
              {!googleEnabled ? <span className="rm-acct-provider-tag">{t("cloudAccount.notConfigured")}</span> : null}
            </button>

            <button
              type="button"
              className={`rm-acct-provider-btn ${showEmailForm ? "is-active" : ""} ${!emailEnabled ? "has-tag" : ""}`}
              data-cloud-provider="email"
              aria-expanded={showEmailForm}
              disabled={!emailEnabled || busyAction !== null}
              onClick={() => {
                setShowEmailForm((prev) => !prev);
                setError(null);
              }}
            >
              <span className="rm-acct-provider-lead">
                <Icon name="at" cls="xs" />
                <span>{t("cloudAccount.continueEmail")}</span>
              </span>
              {!emailEnabled ? <span className="rm-acct-provider-tag">{t("cloudAccount.notConfigured")}</span> : null}
            </button>
          </div>

          {showEmailForm && emailEnabled ? (
            <div className="rm-acct-email-panel">
              {!otpChallengeId ? (
                <form className="rm-acct-form-row" onSubmit={(e) => void handleSendEmailOtp(e)}>
                  <input
                    type="email"
                    className="input"
                    required
                    autoComplete="email"
                    aria-label={t("cloudAccount.emailLabel")}
                    placeholder={t("cloudAccount.emailPlaceholder")}
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    disabled={otpBusy}
                  />
                  <button type="submit" className="btn sm primary" disabled={otpBusy || !emailInput.trim()}>
                    {otpBusy ? t("cloudAccount.sendingCode") : t("cloudAccount.sendCode")}
                  </button>
                </form>
              ) : (
                <>
                  <div className="rm-acct-section-label">
                    <span>{t("cloudAccount.codeSentTo", { email: otpEmail })}</span>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={otpBusy}
                      onClick={() => {
                        setOtpChallengeId(null);
                        setOtpCode("");
                      }}
                    >
                      {t("cloudAccount.changeEmail")}
                    </button>
                  </div>
                  <form className="rm-acct-form-row" onSubmit={(e) => void handleVerifyEmailOtp(e)}>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      maxLength={6}
                      required
                      autoComplete="one-time-code"
                      aria-label={t("cloudAccount.codeLabel")}
                      placeholder={t("cloudAccount.codePlaceholder")}
                      className="input rm-acct-otp-input"
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      disabled={otpBusy}
                    />
                    <button type="submit" className="btn sm primary" disabled={otpBusy || otpCode.length !== 6}>
                      {otpBusy ? t("cloudAccount.verifying") : t("cloudAccount.verifySignIn")}
                    </button>
                    {resendCooldown > 0 ? (
                      <span className="rm-acct-sub">{t("cloudAccount.resendIn", { sec: resendCooldown })}</span>
                    ) : (
                      <button
                        type="button"
                        className="btn sm ghost"
                        disabled={otpBusy}
                        onClick={() => {
                          setEmailInput(otpEmail);
                          void cloud
                            .startEmailOtp(otpEmail)
                            .then((res) => {
                              setOtpChallengeId(res.challengeId);
                              setResendCooldown(res.cooldownSec || 45);
                            })
                            .catch((err) => setError(formatUserError(err, t)));
                        }}
                      >
                        {t("cloudAccount.sendCode")}
                      </button>
                    )}
                  </form>
                </>
              )}
            </div>
          ) : null}

          {hasHostBindingApi &&
          api.host.client.startCloudDeviceAuth &&
          api.host.client.pollCloudDeviceAuth &&
          !deviceApproveOpen ? (
            <Disclosure summary={t("cloudAccount.deviceCodeToggle")}>
              <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 8 }}>
                {deviceFlow ? (
                  <div className="rm-acct-device-code">
                    <div>
                      <code>{deviceFlow.userCode}</code>
                      <div className="rm-acct-host-bind-sub">{t("cloudAccount.deviceWaiting")}</div>
                    </div>
                    <div className="rm-acct-acts">
                      <button
                        type="button"
                        className="btn xs ghost"
                        aria-label={t("common.copy")}
                        onClick={async () =>
                          api.overlays.toast(
                            t((await writeClipboardText(deviceFlow.userCode)) ? "msg.copied" : "common.copyFailed"),
                          )
                        }
                      >
                        <Icon name="copy" cls="xs" />
                      </button>
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => {
                          setDeviceFlow(null);
                          setNotice(null);
                        }}
                      >
                        {t("common.cancel")}
                      </button>
                      <button
                        type="button"
                        className="btn xs primary"
                        onClick={() => openExternalUrl(deviceFlow.verificationUriComplete, api.platform)}
                      >
                        <Icon name="externalLink" cls="xs" />
                        <span>{deviceFlow.verificationUri.replace(/^https?:\/\//, "")}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={deviceBusy}
                      onClick={() => void handleStartHostDeviceFlow()}
                    >
                      <Icon name="key" cls="xs" />
                      <span>{t(deviceBusy ? "common.loading" : "cloudAccount.deviceStart")}</span>
                    </button>
                  </div>
                )}
              </div>
            </Disclosure>
          ) : null}
        </>
      ) : (
        <>
          {hostStatus?.bound &&
          hasHostBindingApi &&
          hostStatus.user?.id === activeUser?.id &&
          !acct.lastHostsError &&
          !hostStatus.heartbeatFailure &&
          hosts.some((entry) => entry.hostId === localHostId && !hasCloudRoute(entry)) ? (
            <LocalHostSetup cloudClient={cloud} />
          ) : null}
          {hasHostBindingApi ? (
            <div className="rm-acct-host-bind">
              <div className="rm-acct-host-bind-copy">
                <span className="rm-acct-host-bind-title">
                  <span className={`rm-acct-dot ${hostStatus?.bound ? "is-online" : ""}`} aria-hidden="true" />
                  <span>{t(hostStatus?.bound ? "cloudAccount.hostBound" : "cloudAccount.hostNotBound")}</span>
                </span>
                {hostStatus?.bound ? (
                  <span className="rm-acct-host-bind-sub">
                    {hostStatus.entitlementsSource === "verified"
                      ? t("cloudAccount.entitlementsVerified")
                      : hostStatus.entitlementsSource === "grace"
                        ? t("cloudAccount.entitlementsGrace")
                        : hostStatus.controlPlaneUrl}
                  </span>
                ) : null}
              </div>
              <div className="rm-acct-acts">
                {hostStatus?.bound ? (
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={busyAction !== null}
                    onClick={() => void handleUnbindThisHost()}
                  >
                    {t("cloudAccount.hostUnbind")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={busyAction !== null}
                    onClick={() => void handleBindThisHost()}
                  >
                    <Icon name="link" cls="xs" />
                    <span>{busyAction === "bind" ? t("cloudAccount.hostBinding") : t("cloudAccount.hostBind")}</span>
                  </button>
                )}
              </div>
            </div>
          ) : null}

          {hasHostBindingApi && hostStatus?.bound && hostStatus.heartbeatFailure ? (
            <div className="rm-acct-health" role="status" data-reason={hostStatus.heartbeatFailure}>
              <Icon name="info" cls="sm" />
              <div>
                <span>{t(`cloudAccount.heartbeat.${hostStatus.heartbeatFailure}`)}</span>
                {hostStatus.lastHeartbeatAt ? (
                  <small>
                    {t("cloudAccount.directoryUpdated", { time: directoryTime(hostStatus.lastHeartbeatAt, locale) })}
                  </small>
                ) : null}
              </div>
              {hostStatus.heartbeatFailure === "sign_in" ? (
                <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api)}>
                  {t("cloudAccount.signInShort")}
                </button>
              ) : null}
            </div>
          ) : null}

          {!session && hostStatus?.bound && hostStatus.heartbeatFailure !== "sign_in" ? (
            <div className="rm-acct-host-bind">
              <div className="rm-acct-host-bind-copy">
                <span className="rm-acct-host-bind-title">{t("cloudAccount.browserSessionMissingTitle")}</span>
                <span className="rm-acct-host-bind-sub">{t("cloudAccount.browserSessionMissingSub")}</span>
              </div>
              <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api)}>
                <Icon name="user" cls="xs" />
                <span>{t("cloudAccount.signInShort")}</span>
              </button>
            </div>
          ) : null}

          <div className="rm-acct-hosts">
            <div className="rm-acct-section-label">
              <span>{t("cloudAccount.yourHosts")}</span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                {hostStatus?.bound &&
                api.host.client.syncCloudMeshPeers &&
                hosts.some((h) => h.meshOptIn && h.hostId !== localHostId) ? (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={busyAction !== null}
                    onClick={() => void handleSyncMeshPeers()}
                  >
                    <Icon name="link" cls="xs" />
                    <span>
                      {busyAction === "mesh-sync" ? t("cloudAccount.meshSyncing") : t("cloudAccount.meshSyncCta")}
                    </span>
                  </button>
                ) : null}
                {waitingForHosts ? (
                  <SurfacePending variant="value" />
                ) : !hostsUnavailable ? (
                  <span>{hosts.length}</span>
                ) : null}
              </div>
            </div>
            {acct.lastHostsError && !refreshingHosts && !hostStatus?.heartbeatFailure ? (
              <div className="rm-acct-health" role="status">
                <Icon name="info" cls="sm" />
                {t("cloudAccount.directoryFailed")}
              </div>
            ) : null}
            {waitingForHosts || hostsUnavailable ? null : hosts.length === 0 ? (
              <p className="rm-acct-sub">{t("cloudAccount.noHosts")}</p>
            ) : (
              <div className="rm-acct-host-list">
                {hosts.map((entry) => {
                  const isThisHost = entry.hostId === localHostId;
                  const source = sourceByHostId.get(entry.hostId);
                  const pairedSource =
                    (source?.publicKey && source.publicKey !== entry.hostPublicKey) ||
                    (source?.host?.dataEpoch && source.host.dataEpoch !== entry.dataEpoch)
                      ? undefined
                      : source;
                  const isPaired = Boolean(pairedSource);
                  const isUnauthorized = pairedSource?.connection === "unauthorized";
                  const isLiveConnected = pairedSource
                    ? pairedSource.enabled && pairedSource.connection === "live"
                    : !source && isThisHost && localLive;
                  const isPaused = isPaired && pairedSource?.enabled === false;
                  const canOneClickConnect =
                    ((!isThisHost && !isPaired) || isUnauthorized) && Boolean(api.platform.remoteHosts?.pairCloudHost);
                  // The active device session can be newer than the last directory heartbeat.
                  const recentlyOnline = entry.online && !acct.lastHostsError;
                  const needsSetup = !isThisHost && (!isPaired || isUnauthorized) && !hasCloudRoute(entry);
                  const delayed = Boolean(acct.lastHostsError) || (isLiveConnected && !recentlyOnline);
                  const activePath =
                    isLiveConnected && !isThisHost
                      ? pairedSource?.directState === "active"
                        ? "direct"
                        : pairedSource?.path
                      : null;
                  const routeKinds =
                    pairedSource && !pairedSource.local && isLiveConnected
                      ? pairedSource.paths
                      : [...new Set(entry.routes.map((r) => r.kind))];
                  return (
                    <div
                      key={entry.hostId}
                      className="rm-acct-host-item rm-acct-directory-row"
                      data-connected={isLiveConnected || undefined}
                      data-setup={(needsSetup && recentlyOnline) || undefined}
                      data-cloud-host-id={entry.hostId}
                    >
                      <div className="rm-acct-host-meta">
                        <div className="rm-acct-host-name-row">
                          <b className="rm-acct-host-label">{cloudName(entry)}</b>
                          {isThisHost ? (
                            <span className="rm-acct-provider-tag">{t("cloudAccount.thisComputer")}</span>
                          ) : null}
                          {entry.platform && cloudName(entry) !== hostPlatformName(entry.platform) ? (
                            <span className="rm-acct-platform">{hostPlatformName(entry.platform)}</span>
                          ) : null}
                          {isLiveConnected || !acct.lastHostsError ? (
                            <CloudHostBadge entry={entry} connected={isLiveConnected} needsSetup={needsSetup} />
                          ) : null}
                          {recentlyOnline && (entry.activeAgentCount ?? 0) > 0 ? (
                            <span className="rm-acct-provider-tag">
                              {t("cloudAccount.hostActiveAgents", { count: entry.activeAgentCount ?? 0 })}
                            </span>
                          ) : null}
                          {recentlyOnline && (entry.pendingApprovalCount ?? 0) > 0 ? (
                            <span
                              className="rm-acct-badge"
                              style={{
                                borderColor: "color-mix(in oklab, var(--status-attention) 45%, var(--border))",
                                color: "var(--status-attention)",
                              }}
                            >
                              {t("cloudAccount.hostPendingApprovals", { count: entry.pendingApprovalCount ?? 0 })}
                            </span>
                          ) : null}
                          {entry.meshOptIn && !session && !isThisHost ? (
                            <span className="rm-acct-provider-tag">{t("cloudAccount.meshBadge")}</span>
                          ) : null}
                        </div>
                        {needsSetup && !acct.lastHostsError ? <CloudHostSetupHint entry={entry} /> : null}
                        {activePath || (!needsSetup && routeKinds.length > 0) ? (
                          <div className="rm-acct-route-tags">
                            {activePath ? (
                              <span className="rm-acct-route-pill is-current">
                                <Icon name="check" cls="xs" />
                                {t(`host.path.${activePath}`)}
                                {typeof pairedSource?.rttMs === "number" ? (
                                  <span className="num">
                                    {Math.round(pairedSource.rttMs).toLocaleString(locale)} ms
                                  </span>
                                ) : null}
                              </span>
                            ) : null}
                            {routeKinds
                              .filter((kind) => kind !== activePath)
                              .map((kind) => (
                                <span key={kind} className="rm-acct-route-pill">
                                  {t(`host.path.${kind}`)}
                                </span>
                              ))}
                            {recentlyOnline && entry.relayEdge ? (
                              <span className="rm-acct-platform">{entry.relayEdge}</span>
                            ) : null}
                          </div>
                        ) : null}
                        {delayed && entry.lastSeenAt > 0 && !(isThisHost && hostStatus?.heartbeatFailure) ? (
                          <span className="rm-acct-directory-time">
                            <Icon name="clock" cls="xs" />
                            {t("cloudAccount.directoryUpdated", { time: directoryTime(entry.lastSeenAt, locale) })}
                          </span>
                        ) : null}
                      </div>

                      <div className="rm-acct-acts">
                        {session || (isThisHost && api.host.client.setCloudMeshOptIn) ? (
                          <button
                            type="button"
                            className={`btn xs ${entry.meshOptIn ? "primary" : "ghost"}`}
                            disabled={busyAction !== null}
                            aria-pressed={entry.meshOptIn === true}
                            title={t("cloudAccount.meshToggleHint")}
                            onClick={() => void handleToggleHostMesh(entry)}
                          >
                            <Icon name="link" cls="xs" />
                            <span>{t("cloudAccount.meshToggle")}</span>
                          </button>
                        ) : null}
                        {isLiveConnected ? null : canOneClickConnect ? (
                          <button
                            type="button"
                            className={needsSetup ? "btn sm" : "btn sm primary"}
                            disabled={connectingHostId !== null || (needsSetup && acct.loadingHosts)}
                            aria-busy={connectingHostId === entry.hostId}
                            onClick={() => void handleConnectCloudHost(entry)}
                          >
                            <Icon name={needsSetup || isUnauthorized ? "reload" : "bolt"} cls="xs" />
                            <span>
                              {connectingHostId === entry.hostId
                                ? t(needsSetup ? "cloudAccount.checkingHost" : "cloudAccount.hostConnecting")
                                : needsSetup
                                  ? t("cloudAccount.checkHost")
                                  : t(isUnauthorized ? "cloudAccount.hostRepairCta" : "cloudAccount.hostConnect")}
                            </span>
                          </button>
                        ) : isPaused ? (
                          <span className="rm-acct-badge">{t("conn.paused")}</span>
                        ) : isPaired ? (
                          <span className="rm-acct-badge">{t("conn.reconnecting")}</span>
                        ) : null}
                        {session ? (
                          <button
                            type="button"
                            className="btn xs ghost"
                            aria-label={t("cloudAccount.hostRemove")}
                            disabled={busyAction !== null}
                            onClick={() => void handleRemoveDirectoryHost(entry)}
                          >
                            <Icon name="trash" cls="xs" />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Quick cross-navigation tiles in dedicated Account Page mode */}
          {mode === "account" && onNavigate ? (
            <div className="rm-acct-quick-grid">
              <button type="button" className="rm-acct-quick-tile" onClick={() => onNavigate("host")}>
                <span className="rm-acct-quick-ic">
                  <Icon name="server" cls="sm" />
                </span>
                <span className="rm-acct-quick-copy">
                  <b>{t(isRemoteOnly ? "set.myHosts" : "set.host")}</b>
                  {waitingForHosts ? (
                    <SurfacePending variant="value" />
                  ) : !hostsUnavailable ? (
                    <small>{t("cloudAccount.quickHostsCount", { count: hosts.length })}</small>
                  ) : null}
                </span>
                <Icon name="chev" cls="xs" />
              </button>

              <button
                type="button"
                className="rm-acct-quick-tile"
                onClick={() => onNavigate("data", "cloudSync.title")}
              >
                <span className="rm-acct-quick-ic">
                  <Icon name={acct.syncState === "unlocked" ? "shield" : "lock"} cls="sm" />
                </span>
                <span className="rm-acct-quick-copy">
                  <b>{t("cloudSync.title")}</b>
                  <small>{syncBadgeLabel}</small>
                </span>
                <Icon name="chev" cls="xs" />
              </button>

              <button
                type="button"
                className="rm-acct-quick-tile"
                onClick={() => onNavigate("notifications", "cloudAccount.pushSectionTitle")}
              >
                <span className="rm-acct-quick-ic">
                  <Icon name="bell" cls="sm" />
                </span>
                <span className="rm-acct-quick-copy">
                  <b>{t("set.notifications")}</b>
                  <small>{t("cloudAccount.quickPushSub")}</small>
                </span>
                <Icon name="chev" cls="xs" />
              </button>

              {!isRemoteOnly ? (
                <button type="button" className="rm-acct-quick-tile" onClick={() => onNavigate("peers")}>
                  <span className="rm-acct-quick-ic">
                    <Icon name="link" cls="sm" />
                  </span>
                  <span className="rm-acct-quick-copy">
                    <b>{t("set.peers")}</b>
                    <small>{t("cloudAccount.quickPeersSub")}</small>
                  </span>
                  <Icon name="chev" cls="xs" />
                </button>
              ) : null}
            </div>
          ) : null}

          <CloudSandboxCard compact cloudClient={cloud} skipProbe={!injectedClient && Boolean(api.synthetic)} />

          {session ? (
            <BillingPlanPanel
              cloud={cloud}
              ensureAccessToken={ensureValidAccessToken}
              initialPlan={session.user.plan}
            />
          ) : null}

          {session ? (
            mode === "account" ? (
              <div className="rm-acct-security-inline">
                <CloudLinkedProvidersSection
                  cloud={cloud}
                  ensureAccessToken={ensureValidAccessToken}
                  providers={resolvedProviderFlags}
                />
                <CloudSessionsSection cloud={cloud} ensureAccessToken={ensureValidAccessToken} />
              </div>
            ) : (
              <AccountSecurityPanel
                cloud={cloud}
                ensureAccessToken={ensureValidAccessToken}
                providers={resolvedProviderFlags}
                hidePush={false}
              />
            )
          ) : null}

          {showDeleteBox ? (
            <div className="rm-acct-delete-box">
              <strong>{t("cloudAccount.deleteTitle")}</strong>
              <p>{t("cloudAccount.deleteBody")}</p>
              <div className="rm-acct-form-row">
                <input
                  type="text"
                  className="input"
                  placeholder={t("cloudAccount.deletePlaceholder")}
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  disabled={busyAction === "delete"}
                />
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={busyAction === "delete" || deleteConfirmText.trim() !== "DELETE"}
                  onClick={() => void handleDeleteAccount()}
                >
                  {t("cloudAccount.deleteConfirm")}
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={busyAction === "delete"}
                  onClick={() => {
                    setShowDeleteBox(false);
                    setDeleteConfirmText("");
                  }}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
          ) : null}
        </>
      )}

      <div className="rm-acct-foot">
        <span>{t("cloudAccount.localFirstNote")}</span>
        <div className="rm-acct-legal">
          <a
            className="rm-official-pill"
            href={cloudOverviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternalLinkClick(cloudOverviewUrl)}
          >
            <Icon name="sparkles" cls="xs" />
            <span>{t("cloudAccount.cloudOverview")}</span>
          </a>
          <a
            className="rm-official-pill"
            href={securityUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternalLinkClick(securityUrl)}
          >
            <Icon name="shield" cls="xs" />
            <span>{t("about.security")}</span>
          </a>
          <a
            className="rm-official-pill"
            href={privacyUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternalLinkClick(privacyUrl)}
          >
            <Icon name="lock" cls="xs" />
            <span>{t("cloudAccount.privacy")}</span>
          </a>
          <a
            className="rm-official-pill"
            href={termsUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternalLinkClick(termsUrl)}
          >
            <Icon name="file" cls="xs" />
            <span>{t("cloudAccount.terms")}</span>
          </a>
          {isSignedIn && session && !showDeleteBox ? (
            <button
              type="button"
              className="btn xs ghost"
              style={{ color: "var(--status-error)" }}
              onClick={() => setShowDeleteBox(true)}
            >
              {t("cloudAccount.deleteAccount")}
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/**
 * Compact, deduplicated Cloud Host Fleet Banner for `Settings › Host & connections`.
 * - Signed out: calm 1-click optional sign-in strip (GitHub / Google / Sign in).
 * - Signed in: shows ONLY unconnected Cloud Hosts & 1-click Repairable Hosts (never duplicates already-connected
 *   Hosts from `HostConnections`), plus a 1-click "Enable Encrypted Relay" tip when the bound local Host has 0 routes.
 */
export function CloudHostFleetBanner({ onPaired }: { onPaired?: ((hostId: string) => void) | undefined }) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const acct = useCloudAccountState();
  const user = activeCloudUser(acct);
  const sources = useHostTree((s) => s.hostSources);
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const localHostId = useHostTree((s) => (isRemoteOnly ? null : (s.host?.id ?? null)));

  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [connectingAll, setConnectingAll] = useState(false);
  const [busyProvider, setBusyProvider] = useState<CloudOAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sourceByHostId = useMemo(() => {
    const map = new Map<string, NonNullable<typeof sources>[number]>();
    for (const s of sources ?? []) {
      const id = s.host?.id ?? s.key;
      if (id) map.set(id, s);
    }
    return map;
  }, [sources]);

  const cloudName = useCloudHostName(acct.hosts, sources);
  const actionableCloudHosts = useMemo(() => {
    return acct.hosts.filter((entry) => {
      if (entry.hostId === localHostId) return false;
      const paired = sourceByHostId.get(entry.hostId);
      if (!paired) return true;
      return paired.connection === "unauthorized";
    });
  }, [acct.hosts, localHostId, sourceByHostId]);

  const onlineConnectable = useMemo(
    () => actionableCloudHosts.filter((h) => h.online && hasCloudRoute(h) && !sourceByHostId.has(h.hostId)),
    [actionableCloudHosts, sourceByHostId],
  );

  const localEntry = useMemo(
    () => (localHostId ? acct.hosts.find((h) => h.hostId === localHostId) : undefined),
    [acct.hosts, localHostId],
  );
  const localNeedsRemoteRoute = Boolean(
    !isRemoteOnly &&
      acct.hostStatus?.bound &&
      !acct.hostStatus.heartbeatFailure &&
      acct.hostStatus.user?.id === user?.id &&
      localEntry &&
      !hasCloudRoute(localEntry),
  );

  // Air-gapped mode (`RAMULUS_CLOUD_URL=off`): stay completely invisible
  if (acct.hostStatus && !acct.hostStatus.enabled) return null;

  const handleQuickOAuth = async (provider: CloudOAuthProvider) => {
    setError(null);
    setBusyProvider(provider);
    try {
      await startCloudOAuthProvider(api, provider, { controlPlaneUrl: acct.hostStatus?.controlPlaneUrl });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleConnect = async (entry: CloudHostDirectoryEntry) => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost) return;
    setError(null);
    setConnectingId(entry.hostId);
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry);
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api, { onPaired });
        return;
      }
      const key = await pairCloudHost(entry, fresh.accessToken, getDefaultDeviceName(env.os, env.formFactor));
      onPaired?.(key);
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: cloudName(entry) }), { kind: "ok" });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setConnectingId(null);
    }
  };

  const handleConnectAll = async () => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost || onlineConnectable.length === 0) return;
    setError(null);
    setConnectingAll(true);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) return;
      let lastKey: string | null = null;
      for (const entry of onlineConnectable) {
        try {
          lastKey = await pairCloudHost(entry, fresh.accessToken, getDefaultDeviceName(env.os, env.formFactor));
        } catch (err) {
          setError(formatUserError(err, t));
        }
      }
      if (lastKey) onPaired?.(lastKey);
    } finally {
      setConnectingAll(false);
    }
  };

  if (!user) {
    return (
      <section
        className="rm-fleet-banner is-signed-out"
        aria-label={t("cloudAccount.title")}
        data-ramulus-cloud-fleet="signed-out"
      >
        <div className="rm-fleet-banner-lead">
          <span className="rm-acct-avatar is-sm" aria-hidden="true">
            <Icon name="user" cls="sm" />
          </span>
          <div className="rm-acct-copy">
            <div className="rm-acct-title-row">
              <strong className="rm-acct-title">{t("cloudAccount.fleetSignedOutTitle")}</strong>
              <span className="rm-acct-badge">{t("cloudAccount.optionalBadge")}</span>
            </div>
            <p className="rm-acct-sub">{t("cloudAccount.fleetSignedOutSub")}</p>
          </div>
        </div>
        {error ? (
          <div className="rm-acct-alert" role="alert">
            {error}
          </div>
        ) : null}
        <div className="rm-fleet-banner-acts">
          <button
            type="button"
            className="btn sm"
            disabled={busyProvider !== null}
            onClick={() => void handleQuickOAuth("github")}
          >
            {busyProvider === "github" ? <span className="spin" aria-hidden="true" /> : <GitHubMark size={14} />}
            <span>GitHub</span>
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={busyProvider !== null}
            onClick={() => void handleQuickOAuth("google")}
          >
            {busyProvider === "google" ? <span className="spin" aria-hidden="true" /> : <GoogleMark size={14} />}
            <span>Google</span>
          </button>
          <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api, { onPaired })}>
            <Icon name="at" cls="xs" />
            <span>{t("cloudAccount.signInShort")}</span>
          </button>
        </div>
      </section>
    );
  }

  return (
    <section
      className="rm-fleet-banner is-signed-in"
      aria-label={t("cloudAccount.title")}
      data-ramulus-cloud-fleet="signed-in"
    >
      <div className="rm-fleet-banner-top">
        <button type="button" className="rm-fleet-user-chip" onClick={() => api.openSettings("account")}>
          <span className="rm-acct-avatar is-xs" aria-hidden="true">
            {user.avatarUrl ? (
              <img src={user.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : (
              cloudUserInitials(user.displayName)
            )}
          </span>
          <span className="ell">{user.displayName}</span>
          <span className={`rm-acct-badge ${user.plan !== "free" ? "is-pro" : ""}`}>{user.plan.toUpperCase()}</span>
        </button>

        <div className="rm-acct-acts">
          {onlineConnectable.length >= 2 && api.platform.remoteHosts?.pairCloudHost ? (
            <button
              type="button"
              className="btn xs primary"
              disabled={connectingAll || connectingId !== null}
              onClick={() => void handleConnectAll()}
            >
              <Icon name="bolt" cls="xs" />
              <span>
                {connectingAll
                  ? t("cloudAccount.hostConnecting")
                  : t("cloudAccount.connectAllOnline", { count: onlineConnectable.length })}
              </span>
            </button>
          ) : null}
          <button
            type="button"
            className="btn xs ghost"
            disabled={acct.loadingHosts}
            onClick={() => void refreshCloudDirectoryAndHeal(api.host)}
          >
            <Icon name="reload" cls="xs" />
            <span>{t("cloudAccount.syncNow")}</span>
          </button>
          <button type="button" className="btn xs ghost" onClick={() => api.openSettings("account")}>
            <span>{t("cloudAccount.manageAccount")}</span>
            <Icon name="chev" cls="xs" />
          </button>
        </div>
      </div>

      {error ? (
        <div className="rm-acct-alert" role="alert">
          {error}
        </div>
      ) : null}

      {localNeedsRemoteRoute && !acct.lastHostsError ? <LocalHostSetup /> : null}

      {actionableCloudHosts.length > 0 ? (
        <div className="rm-acct-hosts">
          <div className="rm-acct-section-label">
            <span>{t("cloudAccount.availableToConnect")}</span>
            <span>{String(actionableCloudHosts.length)}</span>
          </div>
          <div className="rm-acct-host-list">
            {actionableCloudHosts.map((entry) => {
              const needsSetup = !hasCloudRoute(entry);
              const needsRepair = sourceByHostId.get(entry.hostId)?.connection === "unauthorized";
              const routeKinds = [...new Set(entry.routes.map((r) => r.kind))];
              return (
                <div key={entry.hostId} className="rm-acct-host-item" data-cloud-host-id={entry.hostId}>
                  <div className="rm-acct-host-meta">
                    <div className="rm-acct-host-name-row">
                      <span className="rm-acct-host-label">{cloudName(entry)}</span>
                      {entry.platform && cloudName(entry) !== hostPlatformName(entry.platform) ? (
                        <span className="rm-acct-platform">{hostPlatformName(entry.platform)}</span>
                      ) : null}
                      <CloudHostBadge entry={entry} needsSetup={needsSetup} />
                      {(entry.activeAgentCount ?? 0) > 0 ? (
                        <span className="rm-acct-provider-tag">
                          {t("cloudAccount.hostActiveAgents", { count: entry.activeAgentCount ?? 0 })}
                        </span>
                      ) : null}
                      {(entry.pendingApprovalCount ?? 0) > 0 ? (
                        <span
                          className="rm-acct-badge"
                          style={{
                            borderColor: "color-mix(in oklab, var(--status-attention) 45%, var(--border))",
                            color: "var(--status-attention)",
                          }}
                        >
                          {t("cloudAccount.hostPendingApprovals", { count: entry.pendingApprovalCount ?? 0 })}
                        </span>
                      ) : null}
                    </div>
                    {needsSetup ? (
                      <CloudHostSetupHint entry={entry} />
                    ) : routeKinds.length > 0 || entry.relayEdge ? (
                      <div className="rm-acct-route-tags">
                        {routeKinds.map((kind) => (
                          <span key={kind} className="rm-acct-route-pill">
                            {t(`host.path.${kind}`)}
                          </span>
                        ))}
                        {entry.relayEdge ? <span className="rm-acct-route-pill">{entry.relayEdge}</span> : null}
                      </div>
                    ) : null}
                  </div>
                  {api.platform.remoteHosts?.pairCloudHost ? (
                    <button
                      type="button"
                      className={needsSetup ? "btn sm" : "btn sm primary"}
                      disabled={connectingId !== null || connectingAll || (needsSetup && acct.loadingHosts)}
                      onClick={() => void handleConnect(entry)}
                    >
                      <Icon name={needsSetup || needsRepair ? "reload" : "bolt"} cls="xs" />
                      <span>
                        {connectingId === entry.hostId
                          ? t(needsSetup ? "cloudAccount.checkingHost" : "cloudAccount.hostConnecting")
                          : needsSetup
                            ? t("cloudAccount.checkHost")
                            : needsRepair
                              ? t("cloudAccount.hostRepairCta")
                              : t("cloudAccount.hostConnect")}
                      </span>
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}
