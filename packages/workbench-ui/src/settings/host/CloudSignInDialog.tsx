// Reusable 1-click Ramulus Account sign-in surface, direct OAuth trigger helper,
// guided Sign-In modal (`.dlg.wiz`), and post-bind Remote Reachability prompt (Local-First informed consent).
// Strictly optional: zero forced sign-in walls anywhere in the Workbench.
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "./ramulus-account.css";
import { type CloudClient, createCloudClient, savePendingOAuthPkce } from "@ramulus/client";
import {
  type CloudHostDirectoryEntry,
  type CloudOAuthProvider,
  type CloudProvidersDiscovery,
  type CloudSessionTokens,
  DEFAULT_CLOUD_CONTROL_PLANE_URL,
  parseCloudHostRoutes,
  type RemoteAccessStatus,
  ramulusSiteUrl,
} from "@ramulus/core";
import { type FormEvent, type MouseEvent as RMouseEvent, useCallback, useEffect, useMemo, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { hasCloudRoute, recheckCloudHost } from "../../host/cloud-host-setup.ts";
import { useCloudHostName } from "../../host/display-names.ts";
import { useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import {
  bindLocalHostToCloudOnce,
  broadcastCloudAuthUpdated,
  getCloudAccountSnapshot,
  oauthRedirectUriForPlatform,
  refreshCloudDirectoryAndHeal,
  setCloudHostStatusSnapshot,
  useCloudAccountState,
} from "../../model/use-cloud-account.ts";
import { isRemoteOnlyPlatform } from "../../platform.ts";
import { openExternalUrl } from "../../platform-io.ts";
import type { ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { getDefaultDeviceName, useDeviceEnvironment } from "../../shell/environment.ts";
import {
  WizardDone,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
} from "../../ui/Wizard.tsx";

import { CommandLine } from "../controls.tsx";
import { GitHubMark, GoogleMark } from "./cloud-signin-lazy.tsx";

import { canOfferDefaultRelay, hasRelayRoute, primeRemoteAccessStatus } from "./remote-access-resource.ts";

export { GitHubMark, GoogleMark };

export function CloudHostBadge({
  entry,
  connected = false,
  needsSetup = false,
}: {
  entry: CloudHostDirectoryEntry;
  connected?: boolean;
  needsSetup?: boolean;
}) {
  const t = useT();
  const live = connected || entry.online;
  const pending = !connected && entry.online && needsSetup;
  return (
    <span className={`rm-acct-badge ${pending ? "is-warn" : live ? "is-live" : ""}`}>
      {pending ? null : <span className={`rm-acct-dot ${live ? "is-online" : ""}`} aria-hidden="true" />}
      {connected
        ? t("cloudAccount.hostConnected")
        : pending
          ? t("cloudAccount.setupNeeded")
          : entry.online
            ? t("cloudAccount.hostOnline")
            : entry.offlineReason === "sleep"
              ? t("cloudAccount.hostSleeping")
              : t("cloudAccount.hostOffline")}
    </span>
  );
}

export function CloudHostSetupHint({ entry }: { entry: CloudHostDirectoryEntry }) {
  const t = useT();
  const { platform } = useShell();
  const nightly = entry.version ? entry.version.includes("-nightly.") : platform.distribution === "nightly";
  return (
    <>
      <span className="rm-acct-setup-hint">
        {t(entry.online ? "cloudAccount.setupOther" : "cloudAccount.wakeOther")}
      </span>
      {entry.online && entry.platform === "linux" && entry.managedKind !== "cloud_sandbox" ? (
        <>
          <span className="rm-acct-setup-hint">{t("cloudAccount.setupLinux")}</span>
          <CommandLine command={nightly ? "./ramulus-host-nightly connect" : "./ramulus-host connect"} />
        </>
      ) : null}
    </>
  );
}

/**
 * Directly initiates 1-click PKCE OAuth sign-in from any Workbench surface (Avatar menu, Onboarding,
 * Settings, Empty State, or Sign-In Dialog) without requiring extra navigation detours.
 */
export async function startCloudOAuthProvider(
  api: ShellApi,
  provider: CloudOAuthProvider,
  options: { cloudClient?: CloudClient | undefined; controlPlaneUrl?: string | null | undefined } = {},
): Promise<void> {
  const cloud =
    options.cloudClient ??
    createCloudClient({
      controlPlaneUrl: options.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL,
      ...(api.platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
    });
  const redirectUri = oauthRedirectUriForPlatform(api.platform.kind, api.platform.distribution);
  const clientKind = api.platform.kind === "desktop" ? "desktop" : api.platform.kind === "mobile" ? "mobile" : "web";
  const pkce = await cloud.prepareOAuthPkce(provider, redirectUri, clientKind);
  savePendingOAuthPkce({
    provider,
    codeVerifier: pkce.codeVerifier,
    state: pkce.state,
    redirectUri: pkce.redirectUri,
  });
  if (api.platform.kind === "web" && typeof window !== "undefined") {
    window.location.assign(pkce.authorizeUrl);
  } else {
    openExternalUrl(pkce.authorizeUrl, api.platform);
  }
}

export interface CloudSignInMethodsProps {
  /** Compact mode hides secondary legal links and tightens button padding (for Onboarding / Popover). */
  compact?: boolean | undefined;
  /** Override visibility of the secondary legal link strip (defaults to `!compact`). */
  showLegal?: boolean | undefined;
  /** Open Email OTP form immediately on mount. */
  initialEmailOpen?: boolean | undefined;
  /** Optional injected CloudClient for deterministic unit tests. */
  cloudClient?: CloudClient | undefined;
  /** Optional pre-discovered providers; fetched lazily when omitted. */
  providers?: CloudProvidersDiscovery | null | undefined;
  /** Called immediately after Email OTP sign-in completes and local Host bind settles. */
  onSignedIn?: ((session: CloudSessionTokens) => void | Promise<void>) | undefined;
  /** Called right before navigating away to an external OAuth provider. */
  onOAuthStarted?: ((provider: CloudOAuthProvider) => void) | undefined;
}

export function CloudSignInMethods({
  compact = false,
  showLegal,
  initialEmailOpen = false,
  cloudClient: injectedClient,
  providers: initialProviders,
  onSignedIn,
  onOAuthStarted,
}: CloudSignInMethodsProps) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const locale = useLocale();
  const acct = useCloudAccountState();
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const hasHostBindingApi = !isRemoteOnly && typeof api.host.client.bindCloudAccount === "function";

  const [providers, setProviders] = useState<CloudProvidersDiscovery | null>(initialProviders ?? null);
  const [showEmailForm, setShowEmailForm] = useState(initialEmailOpen);
  const [emailInput, setEmailInput] = useState("");
  const [otpChallengeId, setOtpChallengeId] = useState<string | null>(null);
  const [otpEmail, setOtpEmail] = useState("");
  const [otpCode, setOtpCode] = useState("");
  const [otpBusy, setOtpBusy] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [busyProvider, setBusyProvider] = useState<CloudOAuthProvider | null>(null);
  const [error, setError] = useState<string | null>(null);

  const controlPlaneUrl =
    acct.hostStatus?.controlPlaneUrl ?? providers?.controlPlaneUrl ?? DEFAULT_CLOUD_CONTROL_PLANE_URL;
  const cloud = useMemo(
    () =>
      injectedClient ??
      createCloudClient({
        controlPlaneUrl,
        ...(api.platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
      }),
    [api.platform.distribution, injectedClient, controlPlaneUrl],
  );

  useEffect(() => {
    if (initialProviders) {
      setProviders(initialProviders);
      return;
    }
    if (acct.hostStatus && !acct.hostStatus.enabled) return;
    let alive = true;
    const load =
      hasHostBindingApi && api.host.client.getCloudAccountProviders
        ? api.host.client.getCloudAccountProviders()
        : cloud.getProviders();
    void load
      .then((res) => {
        if (alive) setProviders(res);
      })
      .catch(() => {
        // Offline or unreachable — stay calm and local-first
      });
    return () => {
      alive = false;
    };
  }, [acct.hostStatus, api.host.client, cloud, hasHostBindingApi, initialProviders]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const id = setInterval(() => {
      setResendCooldown((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(id);
  }, [resendCooldown]);

  const handleOAuth = async (provider: CloudOAuthProvider) => {
    setError(null);
    setBusyProvider(provider);
    try {
      onOAuthStarted?.(provider);
      await startCloudOAuthProvider(api, provider, { cloudClient: cloud, controlPlaneUrl });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusyProvider(null);
    }
  };

  const handleSendOtp = async (ev: FormEvent) => {
    ev.preventDefault();
    const email = emailInput.trim();
    if (!email) return;
    setError(null);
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

  const handleVerifyOtp = async (ev: FormEvent) => {
    ev.preventDefault();
    if (!otpChallengeId || !otpEmail || otpCode.trim().length < 6) return;
    setError(null);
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
      setShowEmailForm(false);
      setOtpChallengeId(null);
      setOtpCode("");
      if (hasHostBindingApi && api.host.client.bindCloudAccount) {
        try {
          await bindLocalHostToCloudOnce(api.host.client, nextSession, cloud.controlPlaneUrl);
        } catch {
          // User can still bind explicitly later
        }
      }
      await refreshCloudDirectoryAndHeal(api.host, { cloudClient: cloud, alsoProbeVault: true });
      await onSignedIn?.(nextSession);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setOtpBusy(false);
    }
  };

  const githubEnabled = providers ? providers.providers.github : true;
  const googleEnabled = providers ? providers.providers.google : true;
  const emailEnabled = providers ? providers.providers.email : true;
  const privacyUrl = providers?.legal.privacyUrl ?? ramulusSiteUrl("/privacy/", locale);
  const termsUrl = providers?.legal.termsUrl ?? ramulusSiteUrl("/terms/", locale);
  const cloudOverviewUrl = ramulusSiteUrl("/cloud/", locale);

  const handleExternal = (url: string) => (ev: RMouseEvent<HTMLAnchorElement>) => {
    if (api.platform.openExternal) {
      ev.preventDefault();
      openExternalUrl(url, api.platform);
    }
  };

  return (
    <div className={`rm-signin-block${compact ? " is-compact" : ""}`}>
      {error ? (
        <div className="rm-acct-alert" role="alert">
          {error}
        </div>
      ) : null}

      <div className="rm-acct-providers">
        <button
          type="button"
          className={`rm-acct-provider-btn ${!githubEnabled ? "has-tag" : ""}`}
          data-cloud-provider="github"
          disabled={!githubEnabled || busyProvider !== null || otpBusy}
          onClick={() => void handleOAuth("github")}
        >
          <span className="rm-acct-provider-lead">
            {busyProvider === "github" ? <span className="spin" aria-hidden="true" /> : <GitHubMark />}
            <span>{t("cloudAccount.continueGithub")}</span>
          </span>
          {!githubEnabled ? <span className="rm-acct-provider-tag">{t("cloudAccount.notConfigured")}</span> : null}
        </button>

        <button
          type="button"
          className={`rm-acct-provider-btn ${!googleEnabled ? "has-tag" : ""}`}
          data-cloud-provider="google"
          disabled={!googleEnabled || busyProvider !== null || otpBusy}
          onClick={() => void handleOAuth("google")}
        >
          <span className="rm-acct-provider-lead">
            {busyProvider === "google" ? <span className="spin" aria-hidden="true" /> : <GoogleMark />}
            <span>{t("cloudAccount.continueGoogle")}</span>
          </span>
          {!googleEnabled ? <span className="rm-acct-provider-tag">{t("cloudAccount.notConfigured")}</span> : null}
        </button>

        <button
          type="button"
          className={`rm-acct-provider-btn ${showEmailForm ? "is-active" : ""} ${!emailEnabled ? "has-tag" : ""}`}
          data-cloud-provider="email"
          aria-expanded={showEmailForm}
          disabled={!emailEnabled || busyProvider !== null || otpBusy}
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
            <form className="rm-acct-form-row" onSubmit={(e) => void handleSendOtp(e)}>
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
              <form className="rm-acct-form-row" onSubmit={(e) => void handleVerifyOtp(e)}>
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

      {(showLegal ?? !compact) ? (
        <div className="rm-acct-legal-strip">
          <a
            className="rm-official-pill"
            href={cloudOverviewUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternal(cloudOverviewUrl)}
          >
            <Icon name="sparkles" cls="xs" />
            <span>{t("cloudAccount.cloudOverview")}</span>
          </a>
          <a
            className="rm-official-pill"
            href={privacyUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternal(privacyUrl)}
          >
            <Icon name="shield" cls="xs" />
            <span>{t("cloudAccount.privacy")}</span>
          </a>
          <a
            className="rm-official-pill"
            href={termsUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={handleExternal(termsUrl)}
          >
            <Icon name="file" cls="xs" />
            <span>{t("cloudAccount.terms")}</span>
          </a>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Checks whether the bound local Host currently has zero reachable remote routes (Relay off, LAN off, no Tailscale),
 * and opens a calm 1-step Local-First informed-consent guide to enable Official Encrypted Relay or LAN so the user's
 * phone / `ramulus.app` can actually 1-click connect without hitting `503 no_routes`.
 */
function hasReachableRemoteChannel(status: {
  config: { relayMode: string; lanEnabled: boolean; tailscaleOrigin?: string | null | undefined };
  relay?: { connected: boolean } | undefined;
  lan: { lanActive?: boolean | undefined };
  tailscale: { httpsServeActive: boolean };
}): boolean {
  const hasRelay = status.config.relayMode !== "off" && Boolean(status.relay?.connected);
  const hasLan = status.config.lanEnabled || Boolean(status.lan.lanActive);
  const hasTailscale = Boolean(status.config.tailscaleOrigin || status.tailscale.httpsServeActive);
  return hasRelay || hasLan || hasTailscale;
}

function reachabilitySetup(api: ShellApi, status: RemoteAccessStatus) {
  if (hasReachableRemoteChannel(status) || status.config.relayConfigured) return null;
  const pending = canOfferDefaultRelay(api.host, status);
  // An explicit off choice must survive later sign-ins. Legacy Hosts keep explicit setup.
  if (status.relaySetupPending === false && status.officialRelayAvailable !== false && !status.envLocked.relay)
    return null;
  const offerRelay =
    pending ||
    (status.relaySetupPending === undefined &&
      status.config.relayMode === "off" &&
      !status.config.relayUrl &&
      !status.envLocked.relay &&
      status.officialRelayAvailable !== false &&
      Boolean(api.host.client.provisionRelay));
  return { pending, offerRelay };
}

type ReachabilitySetup = NonNullable<ReturnType<typeof reachabilitySetup>>;

export async function maybePromptPostBindReachability(api: ShellApi): Promise<boolean> {
  if (isRemoteOnlyPlatform(api.platform) || !api.host.client.getRemoteAccess) return false;
  try {
    const status = await api.host.client.getRemoteAccess();
    const setup = reachabilitySetup(api, status);
    if (!setup) return false;
    openPostBindReachabilityDialog(api, setup);
    return true;
  } catch {
    return false;
  }
}

// Enrollment and publication are separate. A connecting Relay may need a moment to register.
export async function confirmPublishedRoute(
  api: ShellApi,
  kind: "relay" | "lan",
  status: RemoteAccessStatus,
  cloudClient?: CloudClient,
): Promise<boolean> {
  const host = api.host;
  const id = host.getState().host?.id;
  if (!id) return false;
  let current = status;
  let synced = false;
  for (const delay of [0, 1200, 2500]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (host.getState().host?.id !== id) return false;
    if (kind === "relay") {
      if (delay && host.client.getRemoteAccess) {
        current = await host.client.getRemoteAccess(undefined, { fresh: true });
        primeRemoteAccessStatus(host, current);
      }
      if (!hasRelayRoute(current)) return false;
      if (current.relay && !current.relay.connected) continue;
    } else if (!current.config.lanEnabled) return false;
    if (!synced) {
      const binding = await host.client.refreshCloudAccount?.();
      if (binding) {
        setCloudHostStatusSnapshot(binding);
        if (binding.heartbeatFailure || !binding.bound) return false;
      }
      synced = true;
    }
    const hosts = await refreshCloudDirectoryAndHeal(host, { cloudClient });
    if (host.getState().host?.id !== id || getCloudAccountSnapshot().lastHostsError) return false;
    const entry = hosts.find((h) => h.hostId === id);
    if (entry?.online && parseCloudHostRoutes(entry.routes).some((route) => route.kind === kind)) return true;
  }
  return false;
}

function PostBindReachabilityFlow({ close, setup }: { close: () => void; setup: ReachabilitySetup }) {
  const api = useShell();
  const t = useT();
  const [choice, setChoice] = useState<"relay" | "lan" | "later">(setup.offerRelay ? "relay" : "lan");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<"relay" | "lan" | null>(null);
  const [doneKind, setDoneKind] = useState<"relay" | "lan" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleApply = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const client = api.host.client;
      if (choice === "later") {
        if (setup.pending && client.updateRemoteAccess) {
          primeRemoteAccessStatus(api.host, await client.updateRemoteAccess({ declineRelaySetup: true }));
        }
        close();
        return;
      }
      // Once settings were accepted, retries only read them and refresh the directory.
      const next = saved
        ? await client.getRemoteAccess?.(undefined, { fresh: true })
        : choice === "relay"
          ? await client.provisionRelay?.({
              relayMode: "official",
              ...(setup.pending ? { onlyIfPending: true } : {}),
            })
          : await client.updateRemoteAccess?.({
              lanEnabled: true,
              ...(setup.pending ? { declineRelaySetup: true } : {}),
            });
      if (next) primeRemoteAccessStatus(api.host, next);
      setSaved(choice);
      if (!next || (choice === "relay" && (next.config.relayMode !== "official" || !hasRelayRoute(next)))) {
        setError(t(choice === "relay" ? "remoteAccess.relayStatusError" : "cloudAccount.routePending"));
        return;
      }
      if (!(await confirmPublishedRoute(api, choice, next))) {
        setError(t("cloudAccount.routePending"));
        return;
      }
      setDoneKind(choice);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  if (saved && !doneKind) {
    return (
      <div className="wiz-form">
        <WizardStep stepKey="check-publication">
          <WizardHead
            title={t(saved === "relay" ? "cloudAccount.reachabilityRelayTitle" : "cloudAccount.reachabilityLanTitle")}
          />
          {busy ? <p role="status">{t("cloudAccount.checkingHost")}</p> : null}
          {error ? (
            <div className="rm-acct-alert" role="alert">
              {error}
            </div>
          ) : null}
        </WizardStep>
        <WizardFooter
          cancelLabel={t("set.host")}
          cancelDisabled={busy}
          onCancel={() => {
            close();
            api.openSettings("host");
          }}
          primaryLabel={t(busy ? "cloudAccount.checkingHost" : "cloudAccount.checkHost")}
          primaryType="button"
          primaryDisabled={busy}
          onPrimary={() => void handleApply()}
        />
      </div>
    );
  }

  if (doneKind) {
    return (
      <WizardDone
        icon="check"
        title={t(doneKind === "relay" ? "cloudAccount.reachabilityDoneRelay" : "cloudAccount.reachabilityDoneLan")}
        sub={t("cloudAccount.reachabilityDoneBody")}
        actions={
          <>
            <button
              type="button"
              className="btn ghost"
              onClick={() => {
                close();
                api.openSettings("host");
              }}
            >
              {t("set.host")}
            </button>
            <button type="button" className="btn primary" onClick={close}>
              {t("wizard.done")}
            </button>
          </>
        }
      />
    );
  }

  return (
    <div className="wiz-form">
      <WizardStep stepKey="reachability">
        <WizardHead title={t("cloudAccount.reachabilityTitle")} sub={t("cloudAccount.reachabilitySub")} />
        {error ? (
          <div className="rm-acct-alert" role="alert">
            {error}
          </div>
        ) : null}
        <WizardOptionGroup label={t("cloudAccount.reachabilityTitle")}>
          {setup.offerRelay ? (
            <WizardOptionCard
              icon="globe"
              title={t("cloudAccount.reachabilityRelayTitle")}
              description={t("cloudAccount.reachabilityRelayDesc")}
              badge={t("cloudAccount.recommendedBadge")}
              selected={choice === "relay"}
              disabled={busy}
              onSelect={() => setChoice("relay")}
            />
          ) : null}
          <WizardOptionCard
            icon="server"
            title={t("cloudAccount.reachabilityLanTitle")}
            description={t("cloudAccount.reachabilityLanDesc")}
            selected={choice === "lan"}
            disabled={busy}
            onSelect={() => setChoice("lan")}
          />
          <WizardOptionCard
            icon="lock"
            title={t("cloudAccount.reachabilityLaterTitle")}
            description={t("cloudAccount.reachabilityLaterDesc")}
            selected={choice === "later"}
            disabled={busy}
            onSelect={() => setChoice("later")}
          />
        </WizardOptionGroup>
      </WizardStep>
      <WizardFooter
        cancelLabel={t("common.cancel")}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={
          choice === "later"
            ? t("wizard.done")
            : busy
              ? t("cloudAccount.enablingChannel")
              : t("cloudAccount.reachabilityEnableCta")
        }
        primaryType="button"
        primaryDisabled={busy}
        onPrimary={() => void handleApply()}
      />
    </div>
  );
}

function openPostBindReachabilityDialog(api: ShellApi, setup: ReachabilitySetup): void {
  api.overlays.dialog((close) => <PostBindReachabilityFlow close={close} setup={setup} />, {
    title: api.t("cloudAccount.title"),
    cls: "wiz",
  });
}

function CloudSignInDialogBody({
  close,
  initialEmailOpen,
  onSignedIn,
  onPaired,
}: {
  close: () => void;
  initialEmailOpen?: boolean | undefined;
  onSignedIn?: ((session: CloudSessionTokens) => void) | undefined;
  onPaired?: ((hostId: string) => void) | undefined;
}) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const locale = useLocale();
  const acct = useCloudAccountState();
  const sources = useHostTree((s) => s.hostSources);
  const localHostId = useHostTree((s) => s.host?.id ?? null);
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const cloudOverviewUrl = ramulusSiteUrl("/cloud/", locale);
  const privacyUrl = ramulusSiteUrl("/privacy/", locale);
  const termsUrl = ramulusSiteUrl("/terms/", locale);
  const handleExternal = (url: string) => (ev: RMouseEvent<HTMLAnchorElement>) => {
    if (api.platform.openExternal) {
      ev.preventDefault();
      openExternalUrl(url, api.platform);
    }
  };

  const [phase, setPhase] = useState<"signin" | "hosts">("signin");
  const [setup, setSetup] = useState<ReachabilitySetup | null>(null);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  const cloudName = useCloudHostName(acct.hosts, sources);
  const connectedIds = useMemo(() => new Set((sources ?? []).map((s) => s.host?.id ?? s.key)), [sources]);
  const connectableHosts = useMemo(
    () => acct.hosts.filter((h) => h.hostId !== localHostId && !connectedIds.has(h.hostId)),
    [acct.hosts, connectedIds, localHostId],
  );

  const handleSignedIn = useCallback(
    async (session: CloudSessionTokens) => {
      onSignedIn?.(session);
      if (!isRemoteOnly && api.host.client.getRemoteAccess) {
        try {
          const st = await api.host.client.getRemoteAccess();
          const next = reachabilitySetup(api, st);
          if (next) {
            setSetup(next);
            return;
          }
        } catch {
          // ignore
        }
      }
      if (isRemoteOnly && api.platform.remoteHosts?.pairCloudHost) {
        setPhase("hosts");
        return;
      }
      api.overlays.toast(t("cloudAccount.signedInToast", { name: session.user.displayName }), { kind: "ok" });
      close();
    },
    [api, close, isRemoteOnly, onSignedIn, t],
  );

  const handleConnectHost = async (entry: CloudHostDirectoryEntry) => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost || !acct.session || connectingId) return;
    setConnectError(null);
    setConnectingId(entry.hostId);
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry);
      const key = await pairCloudHost(entry, acct.session.accessToken, getDefaultDeviceName(env.os, env.formFactor));
      onPaired?.(key);
      api.overlays.toast(t("cloudAccount.connectedHostToast", { name: cloudName(entry) }), { kind: "ok" });
      if (connectableHosts.length <= 1) close();
    } catch (err) {
      setConnectError(formatUserError(err, t));
    } finally {
      setConnectingId(null);
    }
  };

  if (setup) {
    return <PostBindReachabilityFlow close={close} setup={setup} />;
  }

  if (phase === "hosts") {
    return (
      <div className="wiz-form">
        <WizardStep stepKey="cloud-hosts">
          <WizardHead title={t("cloudAccount.yourHosts")} sub={t("cloudAccount.pickHostSub")} />
          {connectError ? (
            <div className="rm-acct-alert" role="alert">
              {connectError}
            </div>
          ) : null}
          {acct.loadingHosts && connectableHosts.length === 0 ? (
            <div className="rm-acct-sub" style={{ padding: "12px 0" }}>
              <SurfacePending variant="lines" />
            </div>
          ) : connectableHosts.length === 0 ? (
            <p className="rm-acct-sub">{t("cloudAccount.noHosts")}</p>
          ) : (
            <div className="rm-acct-host-list">
              {connectableHosts.map((entry) => {
                const needsSetup = !hasCloudRoute(entry);
                return (
                  <div key={entry.hostId} className="rm-acct-host-item">
                    <div className="rm-acct-host-meta">
                      <div className="rm-acct-host-name-row">
                        <span className="rm-acct-host-label">{cloudName(entry)}</span>
                        <CloudHostBadge entry={entry} needsSetup={needsSetup} />
                      </div>
                      {needsSetup ? <CloudHostSetupHint entry={entry} /> : null}
                    </div>
                    <button
                      type="button"
                      className={needsSetup ? "btn sm" : "btn sm primary"}
                      disabled={connectingId !== null || (needsSetup && acct.loadingHosts)}
                      onClick={() => void handleConnectHost(entry)}
                    >
                      <Icon name={needsSetup ? "reload" : "bolt"} cls="xs" />
                      <span>
                        {connectingId === entry.hostId
                          ? t(needsSetup ? "cloudAccount.checkingHost" : "cloudAccount.hostConnecting")
                          : t(needsSetup ? "cloudAccount.checkHost" : "cloudAccount.hostConnect")}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </WizardStep>
        <WizardFooter
          cancelLabel={t("set.account")}
          onCancel={() => {
            close();
            api.openSettings("account");
          }}
          primaryLabel={t("wizard.done")}
          primaryType="button"
          onPrimary={close}
        />
      </div>
    );
  }

  return (
    <div className="wiz-form">
      <WizardStep stepKey="signin">
        <WizardHead title={t("cloudAccount.signInDialogTitle")} sub={t("cloudAccount.signInDialogSub")} />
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
        <CloudSignInMethods
          showLegal={false}
          initialEmailOpen={initialEmailOpen}
          onSignedIn={handleSignedIn}
          onOAuthStarted={() => {
            if (api.platform.kind !== "web") close();
          }}
        />
      </WizardStep>
      <WizardFooter
        left={
          <div className="rm-signin-foot-links">
            <a
              href={cloudOverviewUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleExternal(cloudOverviewUrl)}
            >
              {t("cloudAccount.cloudOverview")}
            </a>
            <span aria-hidden="true">·</span>
            <a href={privacyUrl} target="_blank" rel="noopener noreferrer" onClick={handleExternal(privacyUrl)}>
              {t("cloudAccount.privacy")}
            </a>
            <span aria-hidden="true">·</span>
            <a href={termsUrl} target="_blank" rel="noopener noreferrer" onClick={handleExternal(termsUrl)}>
              {t("cloudAccount.terms")}
            </a>
          </div>
        }
        cancelLabel={t("cloudAccount.continueLocalOnly")}
        onCancel={close}
      />
    </div>
  );
}

/**
 * Opens a calm, optional 1-click Ramulus Account sign-in modal right in place.
 * Users can sign in immediately with GitHub, Google, or Email OTP, or dismiss to stay 100% local.
 */
export function openCloudSignInDialog(
  api: ShellApi,
  options: {
    initialEmailOpen?: boolean | undefined;
    onSignedIn?: ((session: CloudSessionTokens) => void) | undefined;
    onPaired?: ((hostId: string) => void) | undefined;
  } = {},
): void {
  api.overlays.dialog(
    (close) => (
      <CloudSignInDialogBody
        close={close}
        initialEmailOpen={options.initialEmailOpen}
        onSignedIn={options.onSignedIn}
        onPaired={options.onPaired}
      />
    ),
    {
      title: `${api.t("cloudAccount.title")} · ${api.t("cloudAccount.optionalBadge")}`,
      cls: "wiz",
    },
  );
}
