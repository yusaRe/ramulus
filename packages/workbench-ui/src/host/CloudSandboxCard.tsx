// Cloud Hosted Sandbox Host closed-loop reservation & live launcher.
// Queries `GET /v1/sandboxes/availability` when signed in (or on remote-only web entry);
// gracefully shows an honest "Coming soon" reservation when the Control Plane has not enabled
// hosted sandboxes yet, and switches seamlessly to 1-click launch + `pairCloudHost` once live.
import "./remote-start.css";
import { type CloudClient, createCloudClient } from "@ramulus/client";
import { type CloudSandboxAvailability, type CloudSandboxHost, RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import {
  activeCloudUser,
  ensureFreshCloudSession,
  refreshCloudDirectoryAndHeal,
  useCloudAccountState,
} from "../model/use-cloud-account.ts";
import { openExternalUrl } from "../platform-io.ts";
import { openCloudSignInDialog } from "../settings/host/cloud-signin-lazy.tsx";
import { useShell } from "../shell/context.ts";
import { getDefaultDeviceName, triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { RemoteStartIcon } from "./RemoteStartIcon.tsx";

const AVAILABILITY_CACHE_TTL_MS = 60_000;

interface CachedAvailability {
  key: string;
  fetchedAt: number;
  value: CloudSandboxAvailability;
}

let availabilityCache: CachedAvailability | null = null;

/** Resets in-memory availability cache (used in tests). */
export function resetCloudSandboxAvailabilityCache(): void {
  availabilityCache = null;
}

const DEFAULT_RESERVATION: CloudSandboxAvailability = {
  available: false,
  reason: "coming_soon",
  waitlistUrl: RAMULUS_URLS.waitlist,
};

export interface CloudSandboxCardProps {
  /** Optional injected CloudClient for deterministic tests. */
  cloudClient?: CloudClient | undefined;
  /** Compact layout for Settings › Account or Onboarding disclosure. */
  compact?: boolean;
  /** Skip live network probe (e.g. offline/tests) and render the clean reservation state unless `initialAvailability` is given. */
  skipProbe?: boolean;
  /** Optional pre-seeded availability for deterministic rendering/tests. */
  initialAvailability?: CloudSandboxAvailability | undefined;
  /** Called after a live Cloud Sandbox Host is paired into the current Workbench. */
  onConnected?: (() => void) | undefined;
}

export function CloudSandboxCard({
  cloudClient: injectedClient,
  compact = false,
  skipProbe = false,
  initialAvailability,
  onConnected,
}: CloudSandboxCardProps) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const t = useT();
  const locale = useLocale();
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const canPairCloud = Boolean(api.platform.remoteHosts?.pairCloudHost);
  const cloud = useMemo(() => injectedClient ?? createCloudClient(), [injectedClient]);

  const cacheKey = `${cloud.controlPlaneUrl}|${cloudUser?.id ?? "anon"}`;
  const [availability, setAvailability] = useState<CloudSandboxAvailability>(() => {
    if (initialAvailability) return initialAvailability;
    if (
      availabilityCache &&
      availabilityCache.key === cacheKey &&
      Date.now() - availabilityCache.fetchedAt < AVAILABILITY_CACHE_TTL_MS
    ) {
      return availabilityCache.value;
    }
    return DEFAULT_RESERVATION;
  });
  const [launching, setLaunching] = useState(false);
  const [busySandboxId, setBusySandboxId] = useState<string | null>(null);

  useEffect(() => {
    if (initialAvailability) {
      setAvailability(initialAvailability);
      return;
    }
    if (skipProbe) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    // Strictly optional & Local-first: zero outbound probes when signed out on non-ramulus.app origins
    // or in synthetic/test environments unless a CloudClient was explicitly injected.
    const isHostedWebOrigin = typeof window !== "undefined" && /(?:^|\.)ramulus\.app$/i.test(window.location.hostname);
    if (!injectedClient && (api.synthetic || (!cloudUser && !isHostedWebOrigin))) return;
    if (typeof cloud.getSandboxAvailability !== "function") return;
    if (
      availabilityCache &&
      availabilityCache.key === cacheKey &&
      Date.now() - availabilityCache.fetchedAt < AVAILABILITY_CACHE_TTL_MS
    ) {
      setAvailability(availabilityCache.value);
      return;
    }
    const ctrl = new AbortController();
    void (async () => {
      try {
        const session = cloudUser ? await ensureFreshCloudSession(cloud, ctrl.signal).catch(() => null) : null;
        const next = await cloud.getSandboxAvailability(session?.accessToken, ctrl.signal);
        if (ctrl.signal.aborted) return;
        availabilityCache = { key: cacheKey, fetchedAt: Date.now(), value: next };
        setAvailability(next);
      } catch {
        // Offline or unreachable control plane — stay calmly on the reservation state with zero error noise.
      }
    })();
    return () => {
      ctrl.abort();
    };
  }, [api.synthetic, cacheKey, cloud, cloudUser, initialAvailability, injectedClient, skipProbe]);

  const activeSandboxes = availability.activeSandboxes ?? [];
  const isAvailable = availability.available;

  const replaceSandbox = (updated: CloudSandboxHost) => {
    setAvailability((prev) => ({
      ...prev,
      activeSandboxes: (prev.activeSandboxes ?? []).map((item) =>
        item.sandboxId === updated.sandboxId ? updated : item,
      ),
    }));
  };

  const connectSandboxEntry = async (sandbox: CloudSandboxHost, accessToken: string) => {
    const pairCloudHost = api.platform.remoteHosts?.pairCloudHost;
    if (!pairCloudHost || !sandbox.hostEntry) {
      api.overlays.toast(t("cloudSandbox.pendingToast"), { kind: "info" });
      return;
    }
    await pairCloudHost(sandbox.hostEntry, accessToken, getDefaultDeviceName(env.os, env.formFactor));
    api.overlays.toast(t("cloudSandbox.launchedToast", { name: sandbox.name }), { kind: "ok" });
    onConnected?.();
  };

  const handleWakeAndConnect = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    replaceSandbox({ ...sandbox, status: "waking" });
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        replaceSandbox(sandbox);
        openCloudSignInDialog(api);
        return;
      }
      let current = await cloud.wakeSandbox(fresh.accessToken, sandbox.sandboxId);
      replaceSandbox(current);
      if (!current.hostEntry && typeof cloud.getSandbox === "function") {
        for (let attempt = 0; attempt < 3 && !current.hostEntry; attempt += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, 200));
          const polled = await cloud.getSandbox(fresh.accessToken, sandbox.sandboxId);
          if (!polled) break;
          current = polled;
          replaceSandbox(current);
          if (current.status === "error" || current.status === "stopped") break;
        }
      }
      if (current.hostEntry && canPairCloud) {
        await connectSandboxEntry(current, fresh.accessToken);
      } else {
        api.overlays.toast(t("cloudSandbox.wakingToast"), { kind: "info" });
        void refreshCloudDirectoryAndHeal(api.host);
      }
    } catch (err) {
      replaceSandbox(sandbox);
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const handleSleepExisting = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      const slept = await cloud.sleepSandbox(fresh.accessToken, sandbox.sandboxId);
      replaceSandbox(slept);
      api.overlays.toast(t("cloudSandbox.sleepingToast", { name: sandbox.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const handleSnapshotExisting = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      await cloud.createSandboxCheckpoint(fresh.accessToken, sandbox.sandboxId);
      replaceSandbox({ ...sandbox, checkpointsCount: (sandbox.checkpointsCount ?? 0) + 1 });
      api.overlays.toast(t("cloudSandbox.snapshotCreatedToast", { name: sandbox.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const handleSharePreview = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      const targetPort = sandbox.previewUrls?.[0]?.port ?? 3000;
      const created = await cloud.createSandboxPreviewShare(fresh.accessToken, sandbox.sandboxId, {
        port: targetPort,
      });
      const merged = [created, ...(sandbox.previewUrls ?? []).filter((p) => p.port !== created.port)];
      replaceSandbox({ ...sandbox, previewUrls: merged });
      openExternalUrl(created.url, api.platform);
      api.overlays.toast(t("cloudSandbox.previewCreatedToast", { port: String(created.port) }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const handleLaunch = async () => {
    if (launching) return;
    triggerHaptic(api.platform, api.ui, "selection");
    if (!cloudUser) {
      openCloudSignInDialog(api);
      return;
    }
    setLaunching(true);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      const created = await cloud.createSandbox(fresh.accessToken, { region: "auto", template: "starter" });
      setAvailability((prev) => ({
        ...prev,
        activeSandboxes: [created, ...(prev.activeSandboxes ?? []).filter((s) => s.sandboxId !== created.sandboxId)],
      }));
      if (created.hostEntry && canPairCloud) {
        await connectSandboxEntry(created, fresh.accessToken);
      } else {
        api.overlays.toast(t("cloudSandbox.pendingToast"), { kind: "info" });
        void refreshCloudDirectoryAndHeal(api.host);
      }
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setLaunching(false);
    }
  };

  const handleConnectExisting = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) {
        openCloudSignInDialog(api);
        return;
      }
      await connectSandboxEntry(sandbox, fresh.accessToken);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const handleStopExisting = async (sandbox: CloudSandboxHost) => {
    if (busySandboxId) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setBusySandboxId(sandbox.sandboxId);
    try {
      const fresh = await ensureFreshCloudSession();
      if (!fresh) return;
      await cloud.stopSandbox(fresh.accessToken, sandbox.sandboxId);
      setAvailability((prev) => ({
        ...prev,
        activeSandboxes: (prev.activeSandboxes ?? []).filter((s) => s.sandboxId !== sandbox.sandboxId),
      }));
      api.overlays.toast(t("cloudSandbox.stoppedToast"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBusySandboxId(null);
    }
  };

  const waitlistUrl =
    availability.waitlistUrl && availability.waitlistUrl !== RAMULUS_URLS.waitlist
      ? availability.waitlistUrl
      : ramulusSiteUrl("/pricing/#pricing-waitlist", locale);
  const cloudDocsUrl = ramulusSiteUrl("/cloud/", locale);

  const actions = (
    <div className="rs-cloud-acts">
      {isAvailable ? (
        <button
          type="button"
          className="btn sm primary"
          data-act="cloud-sandbox-launch"
          disabled={launching}
          onClick={() => void handleLaunch()}
        >
          {launching ? <span className="spin" aria-hidden="true" /> : <Icon name="bolt" cls="xs" />}
          <span>
            {launching
              ? t("cloudSandbox.launching")
              : cloudUser
                ? t("cloudSandbox.launchCta")
                : t("cloudAccount.signInCta")}
          </span>
        </button>
      ) : (
        <>
          <button
            type="button"
            className="btn sm"
            data-act="cloud-sandbox-waitlist"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openExternalUrl(waitlistUrl, api.platform);
            }}
          >
            <Icon name="sparkles" cls="xs" />
            <span>{t("cloudSandbox.joinWaitlist")}</span>
          </button>
          <button
            type="button"
            className="btn sm ghost"
            data-act="cloud-sandbox-learn"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              openExternalUrl(cloudDocsUrl, api.platform);
            }}
          >
            <Icon name="externalLink" cls="xs" />
            <span>{t("cloudSandbox.learnMore")}</span>
          </button>
        </>
      )}
    </div>
  );

  if (!compact && !isAvailable) {
    return (
      <section data-cloud-sandbox="reserved" aria-label={t("cloudSandbox.title")}>
        <Disclosure
          className="rs-reservation"
          summary={
            <>
              <span className="rs-tile is-cloud">
                <RemoteStartIcon name="cloud" />
              </span>
              <span className="rs-reservation-title">
                <span>{t("cloudSandbox.title")}</span>
                <span className="tag">{t("cloudSandbox.badgeSoon")}</span>
              </span>
            </>
          }
        >
          <p className="rs-cloud-sub">{t("cloudSandbox.subSoon")}</p>
          {actions}
        </Disclosure>
      </section>
    );
  }

  return (
    <section
      className={`rs-cloud-card${compact ? " is-compact" : ""}`}
      data-cloud-sandbox={isAvailable ? "available" : "reserved"}
      aria-label={t("cloudSandbox.title")}
    >
      <div className="rs-cloud-head">
        <span className="rs-tile is-cloud" aria-hidden="true">
          <RemoteStartIcon name="cloud" />
        </span>
        <div className="rs-cloud-copy">
          <div className="rs-cloud-title-row">
            <b>{t("cloudSandbox.title")}</b>
            <span
              className={`tag${
                isAvailable && !activeSandboxes.every((s) => s.status === "sleeping" || s.status === "waking")
                  ? " ok"
                  : ""
              }`}
            >
              {t(
                isAvailable
                  ? activeSandboxes.some((s) => s.status === "running")
                    ? "cloudSandbox.badgeRunning"
                    : activeSandboxes.some((s) => s.status === "waking")
                      ? "cloudSandbox.badgeWaking"
                      : activeSandboxes.some((s) => s.status === "sleeping")
                        ? "cloudSandbox.badgeSleeping"
                        : "cloudSandbox.badgeReady"
                  : "cloudSandbox.badgeSoon",
              )}
            </span>
          </div>
          <p className="rs-cloud-sub">
            {t(isAvailable ? (cloudUser ? "cloudSandbox.subReady" : "cloudSandbox.subSignIn") : "cloudSandbox.subSoon")}
          </p>
        </div>
      </div>

      {isAvailable && activeSandboxes.length > 0 ? (
        <div className="rs-cloud-list">
          {activeSandboxes.slice(0, 3).map((sb) => {
            const isSleeping = sb.status === "sleeping" || sb.status === "stopped";
            const isWaking = sb.status === "waking";
            const isRunning = sb.status === "running";
            const dotState = isRunning ? " is-live" : isWaking ? " is-waking" : isSleeping ? " is-sleeping" : "";
            return (
              <div key={sb.sandboxId} className="rs-cloud-row" data-sandbox-id={sb.sandboxId}>
                <span className={`rs-dot${dotState}`} aria-hidden="true" />
                <span className="rs-cloud-row-name ell">{sb.name}</span>
                <span className="tag">{sb.template}</span>
                {sb.status === "sleeping" ? (
                  <span className="tag" data-sandbox-status="sleeping">
                    {t("cloudSandbox.badgeSleeping")}
                  </span>
                ) : sb.status === "waking" ? (
                  <span className="tag" data-sandbox-status="waking">
                    {t("cloudSandbox.badgeWaking")}
                  </span>
                ) : null}
                {sb.previewUrls?.slice(0, 2).map((preview) => (
                  <button
                    key={`${preview.port}:${preview.url}`}
                    type="button"
                    className="rs-cloud-preview-pill"
                    data-act="cloud-sandbox-preview"
                    title={preview.url}
                    onClick={() => {
                      triggerHaptic(api.platform, api.ui, "selection");
                      openExternalUrl(preview.url, api.platform);
                    }}
                  >
                    <Icon name="globe" cls="xs" />
                    <span>{preview.label?.trim() || `:${preview.port}`}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ))}
                <div className="rs-cloud-row-acts">
                  {isSleeping && typeof cloud.wakeSandbox === "function" ? (
                    <button
                      type="button"
                      className="btn xs primary"
                      data-act="cloud-sandbox-wake"
                      disabled={busySandboxId !== null}
                      onClick={() => void handleWakeAndConnect(sb)}
                    >
                      <Icon name="bolt" cls="xs" />
                      <span>{t("cloudSandbox.wakeConnectCta")}</span>
                    </button>
                  ) : isWaking ? (
                    <button type="button" className="btn xs primary" data-act="cloud-sandbox-waking" disabled>
                      <span className="spin" aria-hidden="true" />
                      <span>{t("cloudSandbox.waking")}</span>
                    </button>
                  ) : sb.hostEntry && canPairCloud ? (
                    <button
                      type="button"
                      className="btn xs primary"
                      data-act="cloud-sandbox-connect"
                      disabled={busySandboxId !== null}
                      onClick={() => void handleConnectExisting(sb)}
                    >
                      <Icon name="bolt" cls="xs" />
                      <span>{t("cloudSandbox.connectCta")}</span>
                    </button>
                  ) : null}
                  {isRunning && typeof cloud.createSandboxPreviewShare === "function" ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      data-act="cloud-sandbox-share-preview"
                      disabled={busySandboxId !== null}
                      onClick={() => void handleSharePreview(sb)}
                    >
                      <Icon name="globe" cls="xs" />
                      <span>{t("cloudSandbox.sharePreviewCta")}</span>
                    </button>
                  ) : null}
                  {isRunning && typeof cloud.createSandboxCheckpoint === "function" ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      data-act="cloud-sandbox-snapshot"
                      disabled={busySandboxId !== null}
                      onClick={() => void handleSnapshotExisting(sb)}
                    >
                      <Icon name="camera" cls="xs" />
                      <span>{t("cloudSandbox.snapshotCta")}</span>
                    </button>
                  ) : null}
                  {isRunning && sb.mode === "hibernating" && typeof cloud.sleepSandbox === "function" ? (
                    <button
                      type="button"
                      className="btn xs ghost"
                      data-act="cloud-sandbox-sleep"
                      disabled={busySandboxId !== null}
                      onClick={() => void handleSleepExisting(sb)}
                    >
                      <Icon name="moon" cls="xs" />
                      <span>{t("cloudSandbox.sleepCta")}</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn xs ghost"
                    data-act="cloud-sandbox-stop"
                    disabled={busySandboxId !== null}
                    onClick={() => void handleStopExisting(sb)}
                  >
                    <span>{t("cloudSandbox.stopCta")}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {actions}
    </section>
  );
}
