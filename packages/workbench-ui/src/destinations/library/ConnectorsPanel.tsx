// Shared Composio Managed Connectors surface reused by Library → Connectors and Companion → Market → Connectors.
// Default path: zero-API-key 1-click MCP OAuth 2.1 + PKCE + DCR via https://connect.composio.dev/mcp
// Advanced path: collapsible Vault-encrypted BYO Composio API Key
// Per-app Connect Link: 1-click Gmail / Google Calendar / Drive / Slack / GitHub / Notion / Linear / 1,000+ apps
import "../../styles/connectors.css";
import type {
  ComposioStatus,
  ComposioToolkitCategory,
  ComposioToolkitItem,
  ExecutorId,
  LibraryTarget,
  NativeSyncStatus,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostStore, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { copyClientText, openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { useUi } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { ServiceBrandIcon } from "../../ui/ServiceBrandIcon.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import { WizardDone, WizardHead, WizardStep } from "../../ui/Wizard.tsx";
import { type ConnectorLogin, readConnectorLogin } from "./connector-login.ts";
import { useLibraryScope } from "./shared.tsx";

import { TargetSelection, useTargetCatalog } from "./TargetSelection.tsx";
import { targetEligibility } from "./target-catalog.ts";

export type ConnectorsScope =
  | {
      kind: "library";
      targetExecutors: readonly ExecutorId[];
      nativeStatus?: NativeSyncStatus | null | undefined;
    }
  | {
      kind: "companion";
      companionId: string;
      companionName: string;
      companionTarget: "host_shared" | "companion_scoped";
      onChangeCompanionTarget?: ((next: "host_shared" | "companion_scoped") => void) | undefined;
    };

const APP_CATEGORIES: ReadonlyArray<ComposioToolkitCategory | "all"> = [
  "all",
  "google",
  "communication",
  "productivity",
  "dev",
  "design",
  "crm",
];

const HERO_PREVIEW_BRANDS = ["gmail", "google-calendar", "google-drive", "slack", "notion", "github"] as const;

function sanitizeSlugInput(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "");
}

export function ComposioLoginWizard({
  scope,
  pendingApp,
  initialShowApiKey,
  autoStartOAuth = false,
  onConnected,
  close,
}: {
  scope: ConnectorsScope;
  pendingApp?: { slug: string; name: string } | null | undefined;
  initialShowApiKey?: boolean | undefined;
  autoStartOAuth?: boolean | undefined;
  onConnected: (status: ComposioStatus, triggerToolkit?: string | null) => void;
  close: () => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const oauthEvent = useHostTree((s) => s.mcpOAuthEvent);
  const startSeqRef = useRef(oauthSeq);
  const autoStartedRef = useRef(false);
  const finishedRef = useRef(false);

  const [step, setStep] = useState<"ready" | "waiting" | "done">(
    autoStartOAuth && !initialShowApiKey ? "waiting" : "ready",
  );
  const [showApiKey, setShowApiKey] = useState(Boolean(initialShowApiKey));
  const [busy, setBusy] = useState(Boolean(autoStartOAuth && !initialShowApiKey));
  const [error, setError] = useState<string | null>(null);
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [login, setLogin] = useState<ConnectorLogin | null>(null);
  const activeLogin = useRef<ConnectorLogin | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [apiKey, setApiKey] = useState("");
  const [userId, setUserId] = useState("");
  const [doneStatus, setDoneStatus] = useState<ComposioStatus | null>(null);

  const native = scope.kind === "library" ? scope.nativeStatus : null;
  const libraryScope = useLibraryScope();
  const filter = useUi((s) => s.filter["library:agentFilter"]);
  const [workspaceId] = useState(scope.kind === "library" ? libraryScope.scopeWorkspaceId : null);
  const [scopeName] = useState(libraryScope.isGlobal ? t("library.scope.global") : libraryScope.workspace?.name);
  const catalog = useTargetCatalog(native, workspaceId);
  const [selected, setSelected] = useState<string[]>(() =>
    scope.kind === "library" && filter && catalog.has(filter) ? [filter] : [],
  );
  const targetsForConnection = useMemo(
    () =>
      selected.filter(
        (id) =>
          !targetEligibility(catalog.get(id), { kind: "mcp", server: { transport: "http" } }, workspaceId, native),
      ),
    [catalog, selected, workspaceId, native],
  );
  const buildConnectPayload = useCallback(() => {
    if (scope.kind === "companion") {
      return {
        companionId: scope.companionId,
        companionTarget: scope.companionTarget,
      };
    }
    const targets: LibraryTarget[] = targetsForConnection.map((executor) => ({
      workspaceId,
      executor,
      mode: "enable" as const,
    }));
    // Reconnecting is additive. Existing bindings can be managed from the MCP row.
    return { targets, companionTarget: "none" as const };
  }, [scope, targetsForConnection, workspaceId]);

  const finishWithStatus = useCallback(
    (status: ComposioStatus) => {
      if (finishedRef.current) return;
      finishedRef.current = true;
      setDoneStatus(status);
      setError(null);
      if (pendingApp) {
        // Zero extra clicks: immediately close login modal and chain straight into the requested app!
        api.overlays.toast(t("library.connectors.chainingAppToast", { app: pendingApp.name }), { kind: "ok" });
        close();
        onConnectedRef.current(status, pendingApp.slug);
        return;
      }
      setStep("done");
      onConnectedRef.current(status, null);
    },
    [api.overlays, close, pendingApp, t],
  );
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const finishWithStatusRef = useRef(finishWithStatus);
  finishWithStatusRef.current = finishWithStatus;

  const checkLogin = useCallback(
    async (manual = false) => {
      if (!login || activeLogin.current !== login || finishedRef.current) return;
      const event =
        oauthSeq > startSeqRef.current && oauthEvent?.entryId === login.entryId ? oauthEvent.status : undefined;
      if (manual) setBusy(true);
      try {
        const result = await readConnectorLogin(host.client, login, event);
        if (!mounted.current || activeLogin.current !== login) return;
        if (result === "waiting") {
          if (manual) api.overlays.toast(t("library.connectors.stillWaiting"), { kind: "info" });
          return;
        }
        activeLogin.current = null;
        setLogin(null);
        setAuthUrl(null);
        if (result === "failed") {
          setError(t("library.connectors.oauthFailed"));
          setStep("ready");
        } else finishWithStatusRef.current(result);
      } catch (err) {
        if (!mounted.current || activeLogin.current !== login) return;
        if (Date.now() >= login.expiresAt) {
          activeLogin.current = null;
          setLogin(null);
          setAuthUrl(null);
          setStep("ready");
          setError(t("library.connectors.oauthFailed"));
        } else if (manual) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (manual && mounted.current) setBusy(false);
      }
    },
    [api.overlays, host.client, login, oauthEvent, oauthSeq, t],
  );

  useEffect(() => {
    if (step !== "waiting" || !login) return;
    if (oauthSeq > startSeqRef.current && oauthEvent?.entryId === login.entryId) void checkLogin();
    if (!login.flowId) return;
    let reading = false;
    const poll = async () => {
      if (reading) return;
      reading = true;
      try {
        await checkLogin();
      } finally {
        reading = false;
      }
    };
    const timer = setInterval(poll, 3000);
    window.addEventListener("focus", poll);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", poll);
    };
  }, [checkLogin, login, oauthEvent, oauthSeq, step]);

  const startOAuth = useCallback(async () => {
    if (!host.client.libraryComposioConnectOAuth) return;
    setBusy(true);
    setError(null);
    startSeqRef.current = oauthSeq;
    try {
      const flow = await host.client.libraryComposioConnectOAuth(buildConnectPayload());
      if (!mounted.current) {
        if (flow.flowId) await host.client.libraryMcpOAuthCancel?.(flow.entryId, flow.flowId);
        return;
      }
      activeLogin.current = flow;
      setLogin(flow);
      setAuthUrl(flow.authUrl);
      setStep("waiting");
      openExternalUrl(flow.authUrl, api.platform);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStep("ready");
    } finally {
      setBusy(false);
    }
  }, [api.platform, buildConnectPayload, host.client, oauthSeq]);

  // True 1-click OAuth: immediately start flow & open browser on mount when requested
  useEffect(() => {
    if (!autoStartOAuth || initialShowApiKey || autoStartedRef.current) return;
    autoStartedRef.current = true;
    void startOAuth();
  }, [autoStartOAuth, initialShowApiKey, startOAuth]);

  const connectWithApiKey = async () => {
    if (!host.client.libraryComposioConnectApiKey || !apiKey.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const st = await host.client.libraryComposioConnectApiKey({
        apiKey: apiKey.trim(),
        ...(userId.trim() ? { userId: userId.trim() } : {}),
        ...buildConnectPayload(),
      });
      finishWithStatus(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const switchToApiKey = async () => {
    if (busy || !login) return;
    setBusy(true);
    try {
      if (login.flowId) {
        const result = await host.client.libraryMcpOAuthCancel?.(login.entryId, login.flowId);
        if (!result?.cancelled) {
          await checkLogin(true);
          return;
        }
      }
      activeLogin.current = null;
      setLogin(null);
      setAuthUrl(null);
      setShowApiKey(true);
      setStep("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-form conn-wiz">
      {step === "ready" ? (
        <>
          <WizardStep stepKey="ready">
            <WizardHead
              title={t("library.connectors.wizardTitle")}
              sub={
                pendingApp
                  ? t("library.connectors.wizardSubForApp", { app: pendingApp.name })
                  : scope.kind === "companion"
                    ? t("library.connectors.wizardSubCompanion", { companion: scope.companionName })
                    : t("library.connectors.wizardSub")
              }
            />

            {scope.kind === "library" ? (
              <div className="lib-initial-targets">
                <span className="lbl">
                  {scopeName} ·{" "}
                  {targetsForConnection.length ? t("library.market.enableFor") : t("library.market.unassigned")}
                </span>
                <TargetSelection
                  workspaceId={workspaceId}
                  executors={scope.targetExecutors.filter((id) => catalog.has(id))}
                  selected={targetsForConnection}
                  label={t("library.market.enableFor")}
                  onChange={setSelected}
                  resource={{ kind: "mcp", server: { transport: "http" } }}
                  nativeStatus={native}
                  disabled={busy}
                />
              </div>
            ) : null}
            <div className="conn-wiz-card">
              <div className="conn-wiz-card-top">
                <ServiceBrandIcon name="composio" size={44} />
                <div className="conn-wiz-card-copy">
                  <strong>{t("library.connectors.zeroConfigTitle")}</strong>
                  <span>{t("library.connectors.zeroConfigDesc")}</span>
                </div>
                <span className="orch-pill is-run">{t("library.connectors.recommended")}</span>
              </div>

              <div className="conn-wiz-highlights">
                <span>
                  <Icon name="shield" cls="xs" />
                  {t("library.connectors.oauthHighlight1")}
                </span>
                <span>
                  <Icon name="spark" cls="xs" />
                  {t("library.connectors.oauthHighlight2")}
                </span>
              </div>

              {error ? (
                <div role="alert" className="notice err">
                  {error}
                </div>
              ) : null}

              <div className="conn-wiz-primary-row">
                <button type="button" className="btn primary" disabled={busy} onClick={() => void startOAuth()}>
                  {busy ? <span className="spin" /> : <Icon name="externalLink" cls="xs" />}
                  <span>{t("library.connectors.continueInBrowser")}</span>
                </button>
              </div>
            </div>

            <Disclosure
              variant="card"
              open={showApiKey}
              onToggle={setShowApiKey}
              summary={t("library.connectors.useApiKey")}
              trailing={<span className="dim">{t("library.connectors.advanced")}</span>}
            >
              <form
                className="conn-apikey-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void connectWithApiKey();
                }}
              >
                <p className="dim conn-apikey-hint">{t("library.connectors.apiKeyHint")}</p>
                <label className="field">
                  <span className="lbl">{t("library.connectors.apiKeyLabel")}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    className="input mono"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder="ak_..."
                  />
                </label>
                <label className="field">
                  <span className="lbl">{t("library.connectors.userIdLabel")}</span>
                  <input
                    type="text"
                    className="input mono"
                    value={userId}
                    onChange={(e) => setUserId(e.target.value)}
                    placeholder={t("library.connectors.userIdPlaceholder")}
                  />
                </label>
                <div className="conn-apikey-foot">
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => openExternalUrl("https://app.composio.dev/settings", api.platform)}
                  >
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("library.connectors.getApiKey")}</span>
                  </button>
                  <button type="submit" className="btn sm primary" disabled={busy || !apiKey.trim()}>
                    {busy ? <span className="spin" /> : <Icon name="shield" cls="xs" />}
                    <span>{t("library.connectors.saveApiKey")}</span>
                  </button>
                </div>
              </form>
            </Disclosure>
          </WizardStep>

          <div className="dlg-f wiz-f">
            <span className="sp" />
            <button type="button" className="btn ghost" onClick={close}>
              {t("common.cancel")}
            </button>
          </div>
        </>
      ) : step === "waiting" ? (
        <>
          <WizardStep stepKey="waiting">
            <div className="conn-waiting-stage">
              <div className="conn-waiting-halo" aria-hidden="true">
                <ServiceBrandIcon name={pendingApp?.slug ?? "composio"} size={52} />
              </div>
              <h4>
                {busy && !authUrl ? t("library.connectors.openingBrowser") : t("library.connectors.waitingTitle")}
              </h4>
              <p className="dim">
                {pendingApp
                  ? t("library.connectors.waitingDescForApp", { app: pendingApp.name })
                  : t("library.connectors.waitingDesc")}
              </p>
              {error ? (
                <div role="alert" className="notice err">
                  {error}
                </div>
              ) : null}
              <div className="conn-waiting-actions">
                {authUrl ? (
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => openExternalUrl(authUrl, api.platform)}
                  >
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("library.connectors.openAgain")}</span>
                  </button>
                ) : null}
                {authUrl ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={async () => {
                      await copyClientText(authUrl, api.platform);
                      api.overlays.toast(t("library.connectors.linkCopied"), { kind: "ok" });
                    }}
                  >
                    <Icon name="copy" cls="xs" />
                    <span>{t("library.connectors.copyLink")}</span>
                  </button>
                ) : null}
                <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void checkLogin(true)}>
                  {busy ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{t("library.connectors.checkStatus")}</span>
                </button>
              </div>
            </div>
          </WizardStep>

          <div className="dlg-f wiz-f">
            <button type="button" className="btn ghost" disabled={busy || !login} onClick={() => void switchToApiKey()}>
              <span>{t("library.connectors.switchToApiKey")}</span>
            </button>
            <span className="sp" />
            <button type="button" className="btn ghost" onClick={close}>
              {t("common.close")}
            </button>
          </div>
        </>
      ) : (
        <WizardStep stepKey="done">
          <WizardDone
            icon="check"
            title={t("library.connectors.connectedTitle")}
            sub={
              doneStatus?.accountEmail || doneStatus?.accountLabel
                ? t("library.connectors.connectedAs", {
                    account: doneStatus.accountEmail || doneStatus.accountLabel || "Composio",
                  })
                : t("library.connectors.connectedSub")
            }
            detail={
              <div className="conn-done-pills">
                <span className="orch-pill is-run">
                  {doneStatus?.mode === "api_key" ? t("library.connectors.modeApiKey") : "OAuth 2.1"}
                </span>
                <span className="orch-pill is-muted">
                  {scope.kind === "library"
                    ? t("library.connectors.gatewayBadge")
                    : scope.companionTarget === "companion_scoped"
                      ? scope.companionName
                      : t("companion.scope.targetAllCompanions")}
                </span>
                {doneStatus && doneStatus.toolCount > 0 ? (
                  <span className="orch-pill is-muted num">
                    {t("library.connectors.toolsReady", { count: doneStatus.toolCount })}
                  </span>
                ) : null}
              </div>
            }
            actions={
              <button type="button" className="btn primary" onClick={close}>
                <span>{t("library.connectors.browseApps")}</span>
              </button>
            }
          />
        </WizardStep>
      )}
    </div>
  );
}

/**
 * Reusable Composio Connectors panel for both Library and Companion Marketplace.
 */
export function ConnectorsPanel({
  scope,
  compact = false,
  onChanged,
  onOpenTalk,
}: {
  scope: ConnectorsScope;
  compact?: boolean | undefined;
  onChanged?: (() => void) | undefined;
  onOpenTalk?: (() => void) | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const companionDefaults = useHostTree((s) => s.companionDefaults);
  const companionConfigs = useHostTree((s) => s.companionConfigs);

  const statusRes = useHostResource<ComposioStatus>(
    host,
    host.client.libraryComposioStatus ? "library:composioStatus" : null,
    (signal) =>
      host.client.libraryComposioStatus
        ? host.client.libraryComposioStatus({ refresh: false, signal })
        : Promise.reject(new Error("libraryComposioStatus unavailable")),
    { staleTimeMs: 30_000, tags: ["library:composioStatus", "library:native"] },
  );
  const [statusOverride, setStatusOverride] = useState<ComposioStatus | null>(null);
  const [manualLoadError, setManualLoadError] = useState<string | null>(null);
  const status = statusOverride ?? statusRes.data;
  const setStatus = useCallback(
    (next: ComposioStatus) => {
      setStatusOverride(next);
      setManualLoadError(null);
      host.resources?.prime("library:composioStatus", next, { staleTimeMs: 30_000, tags: ["library:composioStatus"] });
    },
    [host.resources],
  );
  const loadError = manualLoadError ?? statusRes.error ?? null;
  const loading = Boolean(host.client.libraryComposioStatus && !status && statusRes.loading);
  const showSkeletons = useDelayedPending(loading, 150);
  const [refreshing, setRefreshing] = useState(false);
  const [connectingSlug, setConnectingSlug] = useState<string | null>(null);
  const [bindingToCompanion, setBindingToCompanion] = useState(false);
  const [category, setCategory] = useState<ComposioToolkitCategory | "all" | "connected">("all");
  const [search, setSearch] = useState("");
  const [activeConnectLink, setActiveConnectLink] = useState<{
    slug: string;
    name: string;
    url: string;
  } | null>(null);

  const loadStatus = useCallback(
    async (refresh = false) => {
      if (!host.client.libraryComposioStatus) return;
      if (refresh) setRefreshing(true);
      setManualLoadError(null);
      try {
        const next = await host.client.libraryComposioStatus({ refresh });
        setStatus(next);
        if (refresh) host.resources?.invalidate("library:composioStatus", { exact: true });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setManualLoadError(msg);
        if (refresh) {
          api.overlays.toast(msg, { kind: "err" });
        }
      } finally {
        setRefreshing(false);
      }
    },
    [api.overlays, host.client, host.resources, setStatus],
  );

  const prevOauthSeqRef = useRef(oauthSeq);
  useEffect(() => {
    if (prevOauthSeqRef.current === oauthSeq) return;
    prevOauthSeqRef.current = oauthSeq;
    void loadStatus(true);
  }, [loadStatus, oauthSeq]);

  const onChangedRef = useRef(onChanged);
  onChangedRef.current = onChanged;
  // Auto-refresh pending Connect Link when the user returns to the window after authorizing
  useEffect(() => {
    if (!activeConnectLink || !host.client.libraryComposioAppRefresh) return;
    let active = true;
    let inFlight = false;
    const onFocus = () => {
      if (inFlight) return;
      inFlight = true;
      void host.client
        .libraryComposioAppRefresh?.({ toolkits: [activeConnectLink.slug] })
        .then((next) => {
          if (!active) return;
          setStatus(next);
          host.resources?.invalidate("library:composioStatus", { exact: true });
          const item = next.toolkits.find((tk) => tk.slug === activeConnectLink.slug);
          if (item?.status === "connected") {
            setActiveConnectLink(null);
            api.overlays.toast(t("library.connectors.appConnectedToast", { app: activeConnectLink.name }), {
              kind: "ok",
            });
            onChangedRef.current?.();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [activeConnectLink, api.overlays, host.client, host.resources, setStatus, t]);

  // Check if Composio is already bound to the active Companion (when in Companion scope)
  const isBoundForCompanion = useMemo(() => {
    if (scope.kind !== "companion" || !status?.entryId) return true;
    const shared = companionDefaults?.libraryBindings ?? [];
    const scoped = companionConfigs?.[scope.companionId]?.libraryBindings ?? [];
    const merged = new Map<string, "enable" | "disable">();
    for (const b of shared) merged.set(b.entryId, b.mode);
    for (const b of scoped) merged.set(b.entryId, b.mode);
    return merged.get(status.entryId) === "enable";
  }, [companionConfigs, companionDefaults?.libraryBindings, scope, status?.entryId]);

  const enableForCompanionNow = async () => {
    if (scope.kind !== "companion" || bindingToCompanion || !status?.entryId) return;
    setBindingToCompanion(true);
    try {
      const entryId = status.entryId;
      if (scope.companionTarget === "host_shared") {
        const cur = companionDefaults?.libraryBindings ?? [];
        const next = [
          ...cur.filter((b) => b.entryId !== entryId),
          { entryId, mode: "enable" as const, pinnedRevision: null },
        ];
        await runCommand(host, "companion.defaults.update", { patch: { libraryBindings: next } });
      } else {
        const cur = companionConfigs?.[scope.companionId]?.libraryBindings ?? [];
        const next = [
          ...cur.filter((b) => b.entryId !== entryId),
          { entryId, mode: "enable" as const, pinnedRevision: null },
        ];
        await runCommand(host, "companion.configure", {
          companionId: scope.companionId,
          patch: { libraryBindings: next },
        });
      }
      api.overlays.toast(
        scope.companionTarget === "host_shared"
          ? t("library.connectors.enabledAllCompanions")
          : t("library.connectors.enabledForCompanion", { companion: scope.companionName }),
        { kind: "ok" },
      );
      onChanged?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBindingToCompanion(false);
    }
  };

  const handleConnectApp = useCallback(
    async (slug: string, displayName: string) => {
      if (!host.client.libraryComposioAppConnect) return;
      setConnectingSlug(slug);
      try {
        // If user is in Companion scope and Composio wasn't bound to this Companion yet, auto-bind silently so it just works!
        if (scope.kind === "companion" && !isBoundForCompanion && status?.entryId) {
          const entryId = status.entryId;
          if (scope.companionTarget === "host_shared") {
            const cur = companionDefaults?.libraryBindings ?? [];
            const next = [
              ...cur.filter((b) => b.entryId !== entryId),
              { entryId, mode: "enable" as const, pinnedRevision: null },
            ];
            await runCommand(host, "companion.defaults.update", { patch: { libraryBindings: next } }).catch(
              () => undefined,
            );
          } else {
            const cur = companionConfigs?.[scope.companionId]?.libraryBindings ?? [];
            const next = [
              ...cur.filter((b) => b.entryId !== entryId),
              { entryId, mode: "enable" as const, pinnedRevision: null },
            ];
            await runCommand(host, "companion.configure", {
              companionId: scope.companionId,
              patch: { libraryBindings: next },
            }).catch(() => undefined);
          }
        }
        const res = await host.client.libraryComposioAppConnect({ toolkit: slug });
        if (res.status === "connected") {
          api.overlays.toast(t("library.connectors.appConnectedToast", { app: displayName }), { kind: "ok" });
          await loadStatus(false);
          host.resources?.invalidate("library:composioStatus", { exact: true });
          onChanged?.();
          return;
        }
        if (res.redirectUrl) {
          setActiveConnectLink({ slug, name: displayName, url: res.redirectUrl });
          openExternalUrl(res.redirectUrl, api.platform);
          await loadStatus(false);
        } else {
          api.overlays.toast(res.message || t("library.connectors.openComposioHint"), { kind: "info" });
        }
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      } finally {
        setConnectingSlug(null);
      }
    },
    [
      api.overlays,
      api.platform,
      companionConfigs,
      companionDefaults?.libraryBindings,
      host,
      isBoundForCompanion,
      loadStatus,
      onChanged,
      scope,
      status?.entryId,
      t,
    ],
  );

  const openLoginWizard = useCallback(
    (opts?: { pendingApp?: { slug: string; name: string } | null; showApiKey?: boolean; autoStart?: boolean }) => {
      const autoStart = scope.kind === "companion" && (opts?.autoStart ?? !opts?.showApiKey);
      overlays.dialog(
        (close) => (
          <ComposioLoginWizard
            scope={scope}
            pendingApp={opts?.pendingApp}
            initialShowApiKey={opts?.showApiKey}
            autoStartOAuth={autoStart}
            onConnected={(nextStatus, triggerToolkit) => {
              setStatus(nextStatus);
              host.resources?.invalidate("library:composioStatus", { exact: true });
              onChanged?.();
              if (triggerToolkit) {
                const name = opts?.pendingApp?.name || triggerToolkit;
                void handleConnectApp(triggerToolkit, name);
              }
            }}
            close={close}
          />
        ),
        {
          title: t("library.connectors.composioTitle"),
          cls: "wiz conn-login-dialog",
        },
      );
    },
    [handleConnectApp, host.resources, onChanged, overlays, scope, setStatus, t],
  );

  const handleDisconnect = async () => {
    if (!host.client.libraryComposioDisconnect) return;
    const confirmed = await overlays.confirm({
      title: t("library.connectors.disconnectTitle"),
      body: t("library.connectors.disconnectConfirm"),
      ok: t("library.connectors.disconnect"),
      danger: true,
    });
    if (!confirmed) return;
    try {
      const next = await host.client.libraryComposioDisconnect({});
      setStatus(next);
      host.resources?.invalidate("library:composioStatus", { exact: true });
      setActiveConnectLink(null);
      api.overlays.toast(t("library.connectors.disconnectedToast"), { kind: "ok" });
      onChanged?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const handleRefreshApps = async (toolkits?: string[]) => {
    if (!host.client.libraryComposioAppRefresh) {
      await loadStatus(true);
      return;
    }
    setRefreshing(true);
    try {
      const next = await host.client.libraryComposioAppRefresh(toolkits?.length ? { toolkits } : {});
      setStatus(next);
      host.resources?.invalidate("library:composioStatus", { exact: true });
      if (activeConnectLink) {
        const matched = next.toolkits.find((tk) => tk.slug === activeConnectLink.slug);
        if (matched?.status === "connected") {
          setActiveConnectLink(null);
          api.overlays.toast(t("library.connectors.appConnectedToast", { app: activeConnectLink.name }), {
            kind: "ok",
          });
        }
      }
      onChanged?.();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setRefreshing(false);
    }
  };

  const toolkits = status?.toolkits ?? [];
  const connectedCount = status?.connectedCount ?? 0;
  const filteredToolkits = useMemo<ComposioToolkitItem[]>(() => {
    const q = search.trim().toLowerCase();
    const list = toolkits.filter((tk) => {
      if (!q) {
        if (category === "connected") return tk.status === "connected" || tk.status === "pending";
        if (category !== "all" && tk.category !== category) return false;
        return true;
      }
      return `${tk.name} ${tk.slug} ${tk.description} ${tk.descriptionZh}`.toLowerCase().includes(q);
    });
    if (category === "all" && !q) {
      const rank = (s: ComposioToolkitItem["status"]) => (s === "connected" ? 0 : s === "pending" ? 1 : 2);
      return [...list].sort((a, b) => rank(a.status) - rank(b.status));
    }
    return list;
  }, [category, search, toolkits]);

  const customSlug = useMemo(() => {
    const clean = sanitizeSlugInput(search);
    if (clean.length < 2) return null;
    if (toolkits.some((tk) => tk.slug === clean)) return null;
    return clean;
  }, [search, toolkits]);

  const connected = Boolean(status?.connected);
  const showEmptySearch = !loading && !loadError && filteredToolkits.length === 0 && !customSlug;
  const openMcpTools = useCallback(() => {
    api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "mcp" } }));
  }, [api.ui]);
  const openMcpMarket = useCallback(() => {
    api.ui.getState().set((s) => ({
      filter: { ...s.filter, "library:sec": "market", "library:marketKind": "mcp" },
    }));
  }, [api.ui]);

  return (
    <div className={`conn-panel${compact ? " is-compact" : ""}`}>
      {/* Concentric Composio Hub Hero */}
      <section
        className={`conn-hero${connected ? " is-connected" : ""}`}
        aria-label={t("library.connectors.composioTitle")}
      >
        <div className="conn-hero-main">
          <ServiceBrandIcon name="composio" size={48} className="conn-hero-icon" />
          <div className="conn-hero-copy">
            <div className="conn-hero-title-row">
              <h3>{t("library.connectors.composioTitle")}</h3>
              {scope.kind === "library" ? (
                <span className="orch-pill is-accent">{t("library.connectors.gatewayBadge")}</span>
              ) : null}
              {connected ? (
                <span className="conn-status-pill is-ok">
                  <span className="conn-status-dot" aria-hidden="true" />
                  <span>{t("library.connectors.connected")}</span>
                </span>
              ) : (
                <span className="conn-status-pill">{t("library.connectors.zeroKeyBadge")}</span>
              )}
            </div>
            <p className="conn-hero-desc">
              {connected
                ? status?.accountEmail || status?.accountLabel || t("library.connectors.connectedSub")
                : scope.kind === "companion"
                  ? t("library.connectors.heroDescCompanion", { companion: scope.companionName })
                  : t("library.connectors.heroDesc")}
            </p>
            {scope.kind === "library" ? (
              <p className="conn-gateway-relation">{t("library.connectors.gatewayRelation")}</p>
            ) : null}
            {connected ? (
              <div className="conn-hero-meta">
                <span className="orch-chip">
                  {status?.mode === "api_key" ? t("library.connectors.modeApiKey") : "OAuth 2.1"}
                </span>
                <span className="orch-chip">
                  {scope.kind === "library"
                    ? t("library.connectors.gatewayBadge")
                    : scope.companionTarget === "companion_scoped"
                      ? scope.companionName
                      : t("companion.scope.targetAllCompanions")}
                </span>
                {status && status.toolCount > 0 ? (
                  <span className="orch-chip num">
                    {t("library.connectors.toolsReady", { count: status.toolCount })}
                  </span>
                ) : null}
                {status && status.connectedCount > 0 ? (
                  <span className="orch-chip num">
                    {t("library.connectors.appsLinked", { count: status.connectedCount })}
                  </span>
                ) : null}
                {scope.kind === "library" ? (
                  <button type="button" className="conn-view-mcp-btn" onClick={openMcpTools}>
                    <Icon name="server" cls="xs" />
                    <span>{t("library.connectors.viewInMcp")} →</span>
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="conn-hero-preview" aria-hidden="true">
                {HERO_PREVIEW_BRANDS.map((brand) => (
                  <ServiceBrandIcon key={brand} name={brand} size={24} className="conn-mini-tile" />
                ))}
                <span className="conn-hero-more">+1,000</span>
              </div>
            )}
          </div>
        </div>

        <div className="conn-hero-right">
          {scope.kind === "companion" && scope.onChangeCompanionTarget ? (
            <fieldset className="conn-companion-scope" aria-label={t("companion.scope.installScope")}>
              <button
                type="button"
                aria-pressed={scope.companionTarget === "companion_scoped"}
                className={`conn-pill${scope.companionTarget === "companion_scoped" ? " is-on" : ""}`}
                onClick={() => scope.onChangeCompanionTarget?.("companion_scoped")}
              >
                {t("companion.scope.targetThisCompanion", { name: scope.companionName })}
              </button>
              <button
                type="button"
                aria-pressed={scope.companionTarget === "host_shared"}
                className={`conn-pill${scope.companionTarget === "host_shared" ? " is-on" : ""}`}
                onClick={() => scope.onChangeCompanionTarget?.("host_shared")}
              >
                {t("companion.scope.targetAllCompanions")}
              </button>
            </fieldset>
          ) : null}

          <div className="conn-hero-acts">
            {!connected ? (
              <>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={loading}
                  onClick={() => openLoginWizard({ autoStart: true })}
                >
                  <Icon name="link" cls="xs" />
                  <span>{t("library.connectors.connectCta")}</span>
                </button>
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={loading}
                  onClick={() => openLoginWizard({ showApiKey: true, autoStart: false })}
                >
                  <span>{t("library.connectors.apiKeyShort")}</span>
                </button>
              </>
            ) : (
              <>
                {scope.kind === "companion" && !isBoundForCompanion ? (
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={bindingToCompanion}
                    onClick={() => void enableForCompanionNow()}
                  >
                    {bindingToCompanion ? <span className="spin" /> : <Icon name="plus" cls="xs" />}
                    <span>
                      {scope.companionTarget === "host_shared"
                        ? t("library.connectors.enableAllCompanions")
                        : t("library.connectors.enableForCompanion", { companion: scope.companionName })}
                    </span>
                  </button>
                ) : scope.kind === "companion" && onOpenTalk && connectedCount > 0 ? (
                  <button type="button" className="btn sm primary" onClick={onOpenTalk}>
                    <Icon name="companion" cls="xs" />
                    <span>{t("companion.scope.chatWithCompanion", { companion: scope.companionName })}</span>
                  </button>
                ) : null}
                <button type="button" className="btn sm" disabled={refreshing} onClick={() => void handleRefreshApps()}>
                  {refreshing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{t("library.connectors.refresh")}</span>
                </button>
                <button type="button" className="btn sm ghost" onClick={() => openLoginWizard({ autoStart: false })}>
                  <span>{t("library.connectors.reconnect")}</span>
                </button>
                <button type="button" className="btn sm ghost" onClick={() => void handleDisconnect()}>
                  <span>{t("library.connectors.disconnect")}</span>
                </button>
              </>
            )}
          </div>
        </div>
      </section>

      {/* Active Per-App Connect Link Handoff Strip */}
      {activeConnectLink ? (
        <div className="conn-handoff-bar" role="status">
          <ServiceBrandIcon name={activeConnectLink.slug} size={32} />
          <div className="conn-handoff-copy">
            <strong>{t("library.connectors.handoffTitle", { app: activeConnectLink.name })}</strong>
            <span className="dim">{t("library.connectors.handoffSub")}</span>
          </div>
          <div className="conn-handoff-acts">
            <button
              type="button"
              className="btn xs primary"
              onClick={() => openExternalUrl(activeConnectLink.url, api.platform)}
            >
              <Icon name="externalLink" cls="xs" />
              <span>{t("library.connectors.openAgain")}</span>
            </button>
            <button
              type="button"
              className="btn xs"
              onClick={async () => {
                await copyClientText(activeConnectLink.url, api.platform);
                api.overlays.toast(t("library.connectors.linkCopied"), { kind: "ok" });
              }}
            >
              <Icon name="copy" cls="xs" />
              <span>{t("library.connectors.copyLink")}</span>
            </button>
            <button
              type="button"
              className="btn xs"
              disabled={refreshing}
              onClick={() => void handleRefreshApps([activeConnectLink.slug])}
            >
              {refreshing ? <span className="spin" /> : <Icon name="check" cls="xs" />}
              <span>{t("library.connectors.doneRefresh")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* Inline load error banner when status already loaded */}
      {loadError && toolkits.length > 0 ? (
        <div className="notice err conn-error-bar" role="alert">
          <span>{t("library.connectors.loadError")}</span>
          <button type="button" className="btn xs" disabled={refreshing} onClick={() => void loadStatus(true)}>
            {refreshing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
            <span>{t("library.market.retry")}</span>
          </button>
        </div>
      ) : null}

      {/* App Directory Controls */}
      <div className="conn-toolbar">
        <div className="conn-cats" role="tablist" aria-label={t("library.connectors.appsLabel")}>
          {connectedCount > 0 ? (
            <button
              type="button"
              role="tab"
              aria-selected={category === "connected"}
              className={`conn-cat-btn${category === "connected" ? " is-active" : ""}`}
              onClick={() => setCategory("connected")}
            >
              {t("library.connectors.connected")} ({connectedCount})
            </button>
          ) : null}
          {APP_CATEGORIES.map((cat) => (
            <button
              key={cat}
              type="button"
              role="tab"
              aria-selected={category === cat}
              className={`conn-cat-btn${category === cat ? " is-active" : ""}`}
              onClick={() => setCategory(cat)}
            >
              {t(`library.connectors.cat.${cat}` as "library.connectors.cat.all")}
            </button>
          ))}
        </div>

        <div className="conn-search">
          <Icon name="search" cls="xs" />
          <input
            type="search"
            aria-label={t("library.connectors.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("library.connectors.searchPlaceholder")}
          />
          {search ? (
            <button
              type="button"
              className="lib-search-clear"
              aria-label={t("right.clearFilter")}
              onClick={() => setSearch("")}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>

      {/* SaaS App Cards Grid / Error / Empty */}
      {loadError && toolkits.length === 0 ? (
        <EmptyState
          surface="section"
          scene="error"
          tone="error"
          role="alert"
          title={t("library.connectors.loadError")}
          body={loadError}
          actions={
            <button
              type="button"
              className="btn sm primary"
              disabled={refreshing}
              onClick={() => void loadStatus(true)}
            >
              {refreshing ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
              <span>{t("library.market.retry")}</span>
            </button>
          }
        />
      ) : showEmptySearch ? (
        <EmptyState
          surface="section"
          scene="search"
          title={t("library.connectors.emptyTitle")}
          actions={
            search || category !== "all" ? (
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  setSearch("");
                  setCategory("all");
                }}
              >
                {t("right.clearFilter")}
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="conn-grid">
          {loading && toolkits.length === 0
            ? showSkeletons
              ? ["c1", "c2", "c3", "c4", "c5", "c6"].map((k) => <div key={k} className="lib-mkt-card is-skeleton" />)
              : null
            : filteredToolkits.map((app) => {
                const busy = connectingSlug === app.slug;
                const isLinked = app.status === "connected";
                const isPending = app.status === "pending";
                const desc = locale === "zh-CN" && app.descriptionZh ? app.descriptionZh : app.description;
                return (
                  <article key={app.slug} className={`conn-app-card${isLinked ? " is-linked" : ""}`}>
                    <div className="conn-app-top">
                      <ServiceBrandIcon name={app.iconRef || app.slug} size={40} />
                      <div className="conn-app-titles">
                        <strong className="ell">{app.name}</strong>
                        <span className="conn-app-cat">
                          {t(`library.connectors.cat.${app.category}` as "library.connectors.cat.all")}
                        </span>
                      </div>
                      {isLinked ? (
                        <span className="conn-status-pill is-ok">
                          <Icon name="check" cls="xs" />
                          <span>{t("library.connectors.connected")}</span>
                        </span>
                      ) : isPending ? (
                        <span className="conn-status-pill is-pending">{t("library.connectors.pending")}</span>
                      ) : null}
                    </div>
                    <p className="conn-app-desc">{desc}</p>
                    <div className="conn-app-foot">
                      <span className="conn-app-foot-meta dim">
                        {isLinked
                          ? t("library.connectors.connected")
                          : isPending
                            ? t("library.connectors.pending")
                            : ""}
                      </span>
                      {isLinked ? (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={busy}
                          onClick={() => void handleConnectApp(app.slug, app.name)}
                        >
                          {busy ? <span className="spin" /> : null}
                          <span>{t("library.connectors.manageApp")}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={`btn xs${isPending ? "" : " lib-soft-btn"}`}
                          disabled={busy}
                          onClick={() => {
                            if (!connected) {
                              openLoginWizard({ pendingApp: { slug: app.slug, name: app.name } });
                            } else {
                              void handleConnectApp(app.slug, app.name);
                            }
                          }}
                        >
                          {busy ? <span className="spin" /> : <Icon name="link" cls="xs" />}
                          <span>
                            {isPending ? t("library.connectors.retryConnect") : t("library.connectors.connectApp")}
                          </span>
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}

          {/* Custom 1,000+ app slug fallback when searching */}
          {customSlug ? (
            <article className="conn-app-card is-custom">
              <div className="conn-app-top">
                <ServiceBrandIcon name={customSlug} fallbackIcon="globe" size={40} />
                <div className="conn-app-titles">
                  <strong className="mono ell">{customSlug}</strong>
                  <span className="conn-app-cat">{t("library.connectors.customApp")}</span>
                </div>
              </div>
              <p className="conn-app-desc">{t("library.connectors.customAppDesc", { slug: customSlug })}</p>
              <div className="conn-app-foot">
                <span className="dim">composio.dev</span>
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={connectingSlug === customSlug}
                  onClick={() => {
                    if (!connected) {
                      openLoginWizard({ pendingApp: { slug: customSlug, name: customSlug } });
                    } else {
                      void handleConnectApp(customSlug, customSlug);
                    }
                  }}
                >
                  {connectingSlug === customSlug ? <span className="spin" /> : <Icon name="link" cls="xs" />}
                  <span>{t("library.connectors.connectApp")}</span>
                </button>
              </div>
            </article>
          ) : null}
        </div>
      )}

      {scope.kind === "library" ? (
        <footer className="conn-direct-footer">
          <div className="conn-direct-footer-copy">
            <Icon name="server" cls="xs" />
            <span>{t("library.connectors.directMcpHint")}</span>
          </div>
          <button type="button" className="btn xs" onClick={openMcpMarket}>
            <Icon name="globe" cls="xs" />
            <span>{t("library.market.browseCta")} →</span>
          </button>
        </footer>
      ) : null}
    </div>
  );
}
