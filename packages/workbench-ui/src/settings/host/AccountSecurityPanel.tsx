// Modular Cloud Account security, linked sign-in methods, active Cloud sessions,
// and Cross-Device Web Push / Email Digest sections.
// Reused across Settings › Ramulus Account, Settings › Notifications, and Settings › Device pairing.
import { type CloudClient, createCloudClient } from "@ramulus/client";
import type {
  CloudAccountPreferences,
  CloudActiveSession,
  CloudIdentitiesResponse,
  CloudOAuthProvider,
  CloudPushSubscriptionSummary,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { browserPushRegistration, supportsBrowserPush } from "../../model/browser-push.ts";
import {
  ensureFreshCloudSession,
  oauthRedirectUriForPlatform,
  useCloudAccountState,
} from "../../model/use-cloud-account.ts";
import { openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { Row, SetSection } from "../controls.tsx";
import { openCloudSignInDialog } from "./CloudSignInDialog.tsx";

function useResolvedCloudAccess(
  injectedCloud?: CloudClient,
  injectedEnsureToken?: () => Promise<string | null>,
  distribution?: "nightly",
): { cloud: CloudClient; ensureAccessToken: () => Promise<string | null>; signedIn: boolean; isPaidPlan: boolean } {
  const acct = useCloudAccountState();
  const controlPlaneUrl = acct.hostStatus?.controlPlaneUrl ?? undefined;
  const cloud = useMemo(
    () =>
      injectedCloud ??
      createCloudClient({ ...(controlPlaneUrl ? { controlPlaneUrl } : {}), ...(distribution ? { distribution } : {}) }),
    [controlPlaneUrl, distribution, injectedCloud],
  );
  const injectedTokenRef = useRef(injectedEnsureToken);
  injectedTokenRef.current = injectedEnsureToken;
  const ensureAccessToken = useCallback(async () => {
    if (injectedTokenRef.current) return injectedTokenRef.current();
    const fresh = await ensureFreshCloudSession(cloud);
    return fresh?.accessToken ?? null;
  }, [cloud]);
  const plan = acct.session?.user.plan ?? acct.hostStatus?.user?.plan ?? "free";
  return { cloud, ensureAccessToken, signedIn: Boolean(acct.session), isPaidPlan: plan !== "free" };
}

/**
 * Cross-Device Cloud Web Push (VAPID) & Email Alerts/Digests section.
 * Mounted directly inside Settings › Notifications so all notification preferences live in one place.
 */
export function CloudPushAndEmailSection({
  cloud: injectedCloud,
  ensureAccessToken: injectedEnsureToken,
  asSetSection = true,
}: {
  cloud?: CloudClient | undefined;
  ensureAccessToken?: (() => Promise<string | null>) | undefined;
  asSetSection?: boolean | undefined;
} = {}) {
  const api = useShell();
  const t = useT();
  const { cloud, ensureAccessToken, signedIn, isPaidPlan } = useResolvedCloudAccess(
    injectedCloud,
    injectedEnsureToken,
    api.platform.distribution === "nightly" ? "nightly" : undefined,
  );
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prefs, setPrefs] = useState<CloudAccountPreferences>({ emailSecurityAlerts: true, emailTaskDigest: false });
  const [pushSubs, setPushSubs] = useState<CloudPushSubscriptionSummary[]>([]);
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);

  const loadPushState = useCallback(async () => {
    if (!signedIn) return;
    setLoading(true);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const [prefRes, subList, vapidRes] = await Promise.all([
        cloud.getAccountPreferences(token).catch(() => ({ emailSecurityAlerts: true, emailTaskDigest: false })),
        cloud.listPushSubscriptions(token).catch(() => []),
        cloud.getPushVapidKey().catch(() => ({ configured: false, publicKey: null })),
      ]);
      setPrefs(prefRes);
      setPushSubs(subList);
      setVapidPublicKey(vapidRes.configured ? vapidRes.publicKey : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [cloud, ensureAccessToken, signedIn]);

  useEffect(() => {
    void loadPushState();
  }, [loadPushState]);

  const handleTogglePref = async (key: keyof CloudAccountPreferences) => {
    setBusy(key);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const next = await cloud.updateAccountPreferences(token, { [key]: !prefs[key] });
      setPrefs(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleEnableBrowserPush = async () => {
    setBusy("push");
    setError(null);
    try {
      if (!supportsBrowserPush()) {
        throw new Error(t("cloudAccount.pushUnsupported"));
      }
      if (!vapidPublicKey) {
        throw new Error(t("cloudAccount.pushUnavailable"));
      }
      const registration = await browserPushRegistration(vapidPublicKey, api.platform.kind);
      if (!registration)
        throw new Error(
          t(Notification.permission === "granted" ? "cloudAccount.pushUnavailable" : "cloudAccount.pushDenied"),
        );
      const token = await ensureAccessToken();
      if (!token) return;
      const result = await cloud.registerPushSubscription(token, registration);
      if (!result.ok) throw new Error(t("cloudAccount.pushUnavailable"));
      api.overlays.toast(t("cloudAccount.pushEnabledToast"), { kind: "ok" });
      await loadPushState();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleTestPush = async () => {
    setBusy("push-test");
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const res = await cloud.dispatchPushNotification(token, {
        kind: "test",
        title: t("cloudAccount.pushTestTitle"),
        body: t("cloudAccount.pushTestBody"),
      });
      api.overlays.toast(t("cloudAccount.pushTestSent", { count: res.sentPush }), { kind: "ok" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleDeletePushSub = async (id: string) => {
    setBusy(`push-del-${id}`);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      await cloud.deletePushSubscription(token, id);
      setPushSubs((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const browserPushSupported = supportsBrowserPush();

  if (!signedIn) {
    const signedOutRow = (
      <Row title={t("cloudAccount.pushSignedOutTitle")} sub={t("cloudAccount.pushSignedOutSub")}>
        <button type="button" className="btn sm primary" onClick={() => openCloudSignInDialog(api)}>
          <Icon name="user" cls="xs" />
          <span>{t("cloudAccount.signInShort")}</span>
        </button>
      </Row>
    );
    if (!asSetSection) return signedOutRow;
    return (
      <SetSection setting="cloudAccount.pushSectionTitle" title={t("cloudAccount.pushSectionTitle")}>
        {signedOutRow}
      </SetSection>
    );
  }

  const rows = (
    <>
      {error ? (
        <div className="set-note err set-inline-alert" role="alert">
          {error}
        </div>
      ) : null}

      <Row
        title={
          <span className="set-title-inline">
            <span>{t("cloudAccount.pushBrowserTitle")}</span>
            {pushSubs.length > 0 ? <span className="tag ok num">{pushSubs.length}</span> : null}
          </span>
        }
        sub={api.platform.kind === "mobile" ? t("cloudAccount.pushMobileNativeHint") : t("cloudAccount.pushBrowserSub")}
        extra={
          pushSubs.length > 0 ? (
            <div className="set-push-sub-list">
              {pushSubs.map((sub) => (
                <div key={sub.id} className="set-push-sub-row">
                  <div className="set-push-sub-meta">
                    <span className="set-push-sub-name">{sub.deviceLabel}</span>
                    <span className="tag">{sub.platform}</span>
                    <span className="set-push-sub-origin mono ell">{sub.endpointOrigin}</span>
                  </div>
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={busy !== null}
                    aria-label={t("cloudAccount.pushRemoveSub")}
                    onClick={() => void handleDeletePushSub(sub.id)}
                  >
                    <Icon name="trash" cls="xs" />
                  </button>
                </div>
              ))}
            </div>
          ) : null
        }
      >
        {(browserPushSupported && vapidPublicKey && api.platform.kind !== "mobile") || pushSubs.length > 0 ? (
          <div className="set-row-acts">
            {browserPushSupported && vapidPublicKey && api.platform.kind !== "mobile" ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={busy !== null}
                onClick={() => void handleEnableBrowserPush()}
              >
                <Icon name="bell" cls="xs" />
                <span>{t("cloudAccount.pushEnableCta")}</span>
              </button>
            ) : null}
            {pushSubs.length > 0 ? (
              <button
                type="button"
                className="btn xs ghost"
                disabled={busy !== null}
                onClick={() => void handleTestPush()}
              >
                {t("cloudAccount.pushTestCta")}
              </button>
            ) : null}
          </div>
        ) : null}
      </Row>

      <Row title={t("cloudAccount.emailSecurityAlertsTitle")} sub={t("cloudAccount.emailSecurityAlertsSub")}>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={prefs.emailSecurityAlerts}
          aria-label={t("cloudAccount.emailSecurityAlertsTitle")}
          disabled={busy !== null || loading}
          onClick={() => void handleTogglePref("emailSecurityAlerts")}
        />
      </Row>

      <Row
        title={
          <span className="set-title-inline">
            <span>{t("cloudAccount.emailTaskDigestTitle")}</span>
            {!isPaidPlan ? <span className="tag">Pro</span> : null}
          </span>
        }
        sub={isPaidPlan ? t("cloudAccount.emailTaskDigestSub") : t("cloudAccount.emailTaskDigestProSub")}
      >
        <button
          type="button"
          className="switch"
          role="switch"
          aria-checked={isPaidPlan && prefs.emailTaskDigest}
          aria-label={t("cloudAccount.emailTaskDigestTitle")}
          disabled={!isPaidPlan || busy !== null || loading}
          onClick={() => void handleTogglePref("emailTaskDigest")}
        />
      </Row>
    </>
  );

  if (!asSetSection) return rows;

  return (
    <SetSection
      setting="cloudAccount.pushSectionTitle"
      title={t("cloudAccount.pushSectionTitle")}
      actions={loading ? <SurfacePending variant="inline" /> : undefined}
    >
      {rows}
    </SetSection>
  );
}

/**
 * Linked Sign-In Methods (GitHub / Google) section for Settings › Ramulus Account.
 */
export function CloudLinkedProvidersSection({
  cloud: injectedCloud,
  ensureAccessToken: injectedEnsureToken,
  providers = { github: true, google: true, email: true },
}: {
  cloud?: CloudClient | undefined;
  ensureAccessToken?: (() => Promise<string | null>) | undefined;
  providers?: { github: boolean; google: boolean; email: boolean } | undefined;
}) {
  const api = useShell();
  const t = useT();
  const { cloud, ensureAccessToken, signedIn } = useResolvedCloudAccess(
    injectedCloud,
    injectedEnsureToken,
    api.platform.distribution === "nightly" ? "nightly" : undefined,
  );
  const [identities, setIdentities] = useState<CloudIdentitiesResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadIdentities = useCallback(async () => {
    if (!signedIn) return;
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      setIdentities(await cloud.listIdentities(token));
    } catch {
      // Non-fatal
    }
  }, [cloud, ensureAccessToken, signedIn]);

  useEffect(() => {
    void loadIdentities();
  }, [loadIdentities]);

  if (!signedIn) return null;

  const handleLinkProvider = async (provider: CloudOAuthProvider) => {
    setBusy(`link-${provider}`);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      const redirectUri = oauthRedirectUriForPlatform(api.platform.kind, api.platform.distribution);
      const { authorizeUrl } = await cloud.startOAuthLink(token, provider, redirectUri);
      if (api.platform.kind === "web") {
        window.location.assign(authorizeUrl);
      } else {
        openExternalUrl(authorizeUrl, api.platform);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const handleUnlinkProvider = async (provider: CloudOAuthProvider) => {
    setBusy(`unlink-${provider}`);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      await cloud.unlinkIdentity(token, provider);
      await loadIdentities();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const linkedSet = new Set((identities?.identities ?? []).map((i) => i.provider));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-setting="cloudAccount.linkedProvidersTitle">
      <div className="rm-acct-section-label">
        <span>{t("cloudAccount.linkedProvidersTitle")}</span>
      </div>
      {error ? (
        <div className="rm-acct-alert" role="alert">
          {error}
        </div>
      ) : null}
      {(["github", "google"] as const).map((prov) => {
        const isLinked = linkedSet.has(prov);
        const matched = identities?.identities.find((i) => i.provider === prov);
        const configured = providers[prov];
        return (
          <div key={prov} className="rm-acct-host-item">
            <div className="rm-acct-host-meta">
              <div className="rm-acct-host-name-row">
                <span>{prov === "github" ? "GitHub" : "Google"}</span>
                {isLinked ? <span className="rm-acct-badge is-live">{t("cloudAccount.providerLinked")}</span> : null}
              </div>
              {matched?.username || matched?.email ? (
                <span className="rm-acct-host-bind-sub">{matched.username || matched.email}</span>
              ) : null}
            </div>
            <div className="rm-acct-acts">
              {isLinked ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={busy !== null}
                  onClick={() => void handleUnlinkProvider(prov)}
                >
                  {t("cloudAccount.providerUnlink")}
                </button>
              ) : configured ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={busy !== null}
                  onClick={() => void handleLinkProvider(prov)}
                >
                  <Icon name="link" cls="xs" />
                  <span>{t("cloudAccount.providerLink")}</span>
                </button>
              ) : null}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Active Ramulus Account Sessions section (reused in Settings › Account and Settings › Device pairing).
 */
export function CloudSessionsSection({
  cloud: injectedCloud,
  ensureAccessToken: injectedEnsureToken,
  asSetSection = false,
}: {
  cloud?: CloudClient | undefined;
  ensureAccessToken?: (() => Promise<string | null>) | undefined;
  asSetSection?: boolean | undefined;
} = {}) {
  const api = useShell();
  const t = useT();
  const { cloud, ensureAccessToken, signedIn } = useResolvedCloudAccess(
    injectedCloud,
    injectedEnsureToken,
    api.platform.distribution === "nightly" ? "nightly" : undefined,
  );
  const [sessions, setSessions] = useState<CloudActiveSession[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSessions = useCallback(async () => {
    setLoadFailed(false);
    if (!signedIn) {
      setSessions(null);
      return;
    }
    try {
      const token = await ensureAccessToken();
      if (token) setSessions(await cloud.listSessions(token));
      else setLoadFailed(true);
    } catch {
      setLoadFailed(true);
    }
  }, [cloud, ensureAccessToken, signedIn]);

  useEffect(() => {
    void loadSessions();
  }, [loadSessions]);

  if (!signedIn) return null;

  const handleRevokeSession = async (sessionId: string) => {
    setBusy(`sess-${sessionId}`);
    setError(null);
    try {
      const token = await ensureAccessToken();
      if (!token) return;
      await cloud.revokeSession(token, sessionId);
      setSessions((prev) => prev?.filter((s) => s.id !== sessionId) ?? null);
      api.overlays.toast(t("cloudAccount.sessionRevoked"), { kind: "ok" });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const count = sessions ? (
    <span className={asSetSection ? "tag num" : undefined}>{sessions.length}</span>
  ) : loadFailed ? null : (
    <SurfacePending variant="value" />
  );
  const body = (
    <div
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
      data-setting={!asSetSection ? "cloudAccount.sessionsTitle" : undefined}
    >
      {!asSetSection ? (
        <div className="rm-acct-section-label">
          <span>{t("cloudAccount.sessionsTitle")}</span>
          {count}
        </div>
      ) : null}
      {error ? (
        <div className="rm-acct-alert" role="alert">
          {error}
        </div>
      ) : null}
      {loadFailed ? (
        <div className="rm-acct-alert" role="alert">
          {t("changes.refreshFailed")}
          <button type="button" className="btn xs ghost" onClick={() => void loadSessions()}>
            {t("common.retry")}
          </button>
        </div>
      ) : sessions?.length === 0 ? (
        <span className="rm-acct-host-bind-sub">{t("cloudAccount.noSessions")}</span>
      ) : null}
      {sessions?.map((s) => (
        <div key={s.id} className="rm-acct-host-item">
          <div className="rm-acct-host-meta">
            <div className="rm-acct-host-name-row">
              <span>{s.deviceName}</span>
              <span className="rm-acct-provider-tag">{s.clientKind}</span>
              {s.isCurrent ? <span className="rm-acct-badge is-live">{t("cloudAccount.sessionCurrent")}</span> : null}
            </div>
            <span className="rm-acct-host-bind-sub">
              {t("cloudAccount.sessionLastUsed", { time: new Date(s.lastUsedAt).toLocaleString() })}
            </span>
          </div>
          {!s.isCurrent ? (
            <button
              type="button"
              className="btn xs ghost"
              style={{ color: "var(--status-error)" }}
              disabled={busy !== null}
              onClick={() => void handleRevokeSession(s.id)}
            >
              {t("cloudAccount.sessionRevoke")}
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );

  if (!asSetSection) return body;

  return (
    <SetSection setting="cloudAccount.sessionsTitle" title={t("cloudAccount.sessionsTitle")} actions={count}>
      <div style={{ padding: "12px 16px 14px" }}>
        <p className="rm-acct-sub" style={{ marginBottom: 10 }}>
          {t("cloudAccount.sessionsPeersLead")}
        </p>
        {body}
      </div>
    </SetSection>
  );
}

export interface AccountSecurityPanelProps {
  cloud: CloudClient;
  ensureAccessToken: () => Promise<string | null>;
  providers: { github: boolean; google: boolean; email: boolean };
  /** Show expanded inline inside Account page instead of hiding behind a collapsed disclosure. */
  defaultOpen?: boolean | undefined;
  /** Hide Push & Email inside Account page since NotificationsPage now owns them (with cross-link). */
  hidePush?: boolean | undefined;
}

export function AccountSecurityPanel({
  cloud,
  ensureAccessToken,
  providers,
  defaultOpen = false,
  hidePush = false,
}: AccountSecurityPanelProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);

  return (
    <Disclosure summary={t("cloudAccount.securityPanelTitle")} open={open} onToggle={setOpen}>
      {open ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 14, paddingTop: 10 }}>
          {!hidePush ? (
            <CloudPushAndEmailSection cloud={cloud} ensureAccessToken={ensureAccessToken} asSetSection={false} />
          ) : null}
          <CloudLinkedProvidersSection cloud={cloud} ensureAccessToken={ensureAccessToken} providers={providers} />
          <CloudSessionsSection cloud={cloud} ensureAccessToken={ensureAccessToken} asSetSection={false} />
        </div>
      ) : null}
    </Disclosure>
  );
}
