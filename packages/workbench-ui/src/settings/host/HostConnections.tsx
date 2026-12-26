import "./host-connections.css";
import {
  claimHostInvitationByShortCode,
  encodeHostInvitation,
  encodeHostInvitationDeepLink,
  encodeHostInvitationWebLink,
  type HostSourceSummary,
  type InspectedInvitation,
  type LowBandwidthMode,
  loadStoredCloudSession,
  parseHostInviteInput,
  type RouteObservation,
  resolveCandidateHostOrigins,
} from "@ramulus/client";
import {
  type CloudHostDirectoryEntry,
  type DeviceAccessScope,
  type DeviceCapability,
  type DeviceGrant,
  formatShortInviteCodeInput,
  type HostInvitation,
  HostRoute,
  type InvitePreview,
  type ManagementDomain,
  mayTrustDevice,
  normalizeShortInviteCode,
  type RemoteAccessStatus,
  type RouteKind,
  type Workspace,
} from "@ramulus/core";
import { formatNumber } from "@ramulus/i18n/runtime";
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { AccessButton } from "../../device-management/DevicePanel.tsx";
import { OwnerReview } from "../../device-management/OwnerReview.tsx";
import { formatRelayRuntimeError, formatUserError } from "../../errors.ts";
import { DirectRetryTime } from "../../host/ConnectionHealth.tsx";
import { hasCloudRoute, recheckCloudHost } from "../../host/cloud-host-setup.ts";
import { useCloudHostName, useHostLabels } from "../../host/display-names.ts";
import { connectionPath, missingLanRoute, rttQuality } from "../../host/use-connection-state.ts";
import { useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { Icon, type IconName } from "../../icons.tsx";
import {
  activeCloudUser,
  ensureFreshCloudSession,
  refreshCloudDirectoryAndHeal,
  useCloudAccountState,
} from "../../model/use-cloud-account.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { isRemoteOnlyPlatform, type WorkbenchPlatform } from "../../platform.ts";
import { canReadClientClipboard, openExternalUrl, readClientText } from "../../platform-io.ts";
import type { ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { getDefaultDeviceName, triggerHaptic, useDeviceEnvironment } from "../../shell/environment.ts";
import { useWebAppInstallation } from "../../shell/window-actions.ts";
import { useUi } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { QrCode } from "../../ui/QrCode.tsx";
import {
  canUseBrowserCameraQrScanner,
  decodeQrFromFile,
  decodeQrFromVideoFrame,
  readQrOrTextFromClipboard,
} from "../../ui/qr-decode.ts";
import { usePresence } from "../../ui/use-presence.ts";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardSection,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { writeClipboardText } from "../../workbench/actions.tsx";
import { formatRouteLabel, formatRttMs } from "../../workbench/HostChip.tsx";
import { Row, SetSection } from "../controls.tsx";
import { GitHubMark, GoogleMark, openCloudSignInDialog, startCloudOAuthProvider } from "./CloudSignInDialog.tsx";
import { HostMaintenanceCard } from "./HostMaintenanceCard.tsx";
import {
  buildRelayRoutesJson,
  canOfferDefaultRelay,
  generateRelayTokenPair,
  hasRelayRoute,
  isValidRelayEndpointUrl,
  isValidRelayToken,
  peekRemoteAccessStatus,
  primeRemoteAccessStatus,
  useLocalHostLive,
} from "./remote-access-resource.ts";

type PeerHostsWithInspect = NonNullable<ShellApi["host"]["client"]["peerHosts"]> & {
  inspect?: (invitation: string, signal?: AbortSignal) => Promise<InvitePreview>;
};

// ── Public key fingerprint & route formatting helpers ────────────────────────

const ED25519_SPKI_PREFIX = "MCowBQYDK2VwAyEA";
const ROUTE_ORDER: readonly RouteKind[] = ["lan", "tailscale", "relay"];

/** Formats a Host Ed25519 SPKI public key into a concise, human-verifiable 4×4 fingerprint. */
export function formatPublicKeyFingerprint(publicKey: string): string {
  const trimmed = publicKey.trim();
  if (!trimmed) return "—";
  const body =
    trimmed.startsWith(ED25519_SPKI_PREFIX) && trimmed.length > ED25519_SPKI_PREFIX.length
      ? trimmed.slice(ED25519_SPKI_PREFIX.length)
      : trimmed;
  const clean = body.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!clean) return "—";
  const head = clean.slice(0, 16);
  const chunks = head.match(/.{1,4}/g) ?? [head];
  return chunks.join(" · ");
}

function safeRouteOrigin(origin: string): string {
  try {
    const u = new URL(origin);
    return u.host || origin;
  } catch {
    return origin;
  }
}

function formatInvitationRoutes(routes: readonly HostRoute[], t: ReturnType<typeof useT>): string {
  return [...routes]
    .sort((a, b) => ROUTE_ORDER.indexOf(a.kind) - ROUTE_ORDER.indexOf(b.kind))
    .map((route) => {
      const label = t(`host.path.${route.kind}`);
      const host = safeRouteOrigin(route.origin);
      return host ? `${label} (${host})` : label;
    })
    .join(" · ");
}

function formatCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

// ── Shared capability metadata & Invite presets ──────────────────────────────

const CAP_ICONS: Record<DeviceCapability, IconName> = {
  read: "read",
  operate: "play",
  computer: "monitor",
  admin: "key",
  dispatch: "arrowR",
};

const EDITABLE_DEVICE_CAPS: readonly Exclude<DeviceCapability, "read">[] = ["operate", "computer", "dispatch", "admin"];

type InvitePresetId = "phoneFull" | "coding" | "monitor" | "custom";

const INVITE_PRESET_CAPS: Record<Exclude<InvitePresetId, "custom">, readonly DeviceCapability[]> = {
  phoneFull: ["read", "operate", "computer", "dispatch"],
  coding: ["read", "operate", "dispatch"],
  monitor: ["read"],
};

const PHONE_FULL_WITH_ADMIN: readonly DeviceCapability[] = ["read", "operate", "computer", "admin", "dispatch"];

function presetCapsForScope(
  preset: Exclude<InvitePresetId, "custom">,
  scopeMode: DeviceAccessScope,
): readonly DeviceCapability[] {
  if (preset === "phoneFull" && scopeMode === "full") return PHONE_FULL_WITH_ADMIN;
  return INVITE_PRESET_CAPS[preset];
}

function detectInvitePreset(caps: readonly DeviceCapability[], scopeMode?: DeviceAccessScope): InvitePresetId {
  const set = new Set(caps);
  for (const id of ["phoneFull", "coding", "monitor"] as const) {
    if (id === "phoneFull") {
      const targets = scopeMode
        ? [presetCapsForScope("phoneFull", scopeMode)]
        : [INVITE_PRESET_CAPS.phoneFull, PHONE_FULL_WITH_ADMIN];
      if (targets.some((target) => set.size === target.length && target.every((c) => set.has(c)))) return id;
      continue;
    }
    const target = INVITE_PRESET_CAPS[id];
    if (set.size === target.length && target.every((c) => set.has(c))) return id;
  }
  return "custom";
}

function capLabel(t: ReturnType<typeof useT>, cap: DeviceCapability): string {
  return t(`host.cap.${cap}`);
}

function capDescription(t: ReturnType<typeof useT>, cap: DeviceCapability): string {
  return t(`host.cap.${cap}.desc`);
}

function deviceIcon(name: string): IconName {
  if (/iphone|phone|android|pixel|xiaomi|huawei|oppo|vivo|oneplus|\u624b\u673a/i.test(name)) return "phone";
  if (/ipad|tablet|pad|\u5e73\u677f/i.test(name)) return "tablet";
  return "monitor";
}

function presetTitle(t: ReturnType<typeof useT>, preset: Exclude<InvitePresetId, "custom">): string {
  switch (preset) {
    case "phoneFull":
      return t("host.invite.presetPhoneFull");
    case "monitor":
      return t("host.invite.presetMonitor");
    case "coding":
      return t("host.invite.presetCoding");
  }
}

function formatGrantCapabilities(caps: readonly DeviceCapability[], t: ReturnType<typeof useT>): string {
  const preset = detectInvitePreset(caps);
  if (preset !== "custom") {
    return t("host.invite.summaryCaps", { preset: presetTitle(t, preset), n: caps.length });
  }
  if (caps.length <= 4) return caps.map((cap) => capLabel(t, cap)).join(" · ");
  const head = caps
    .slice(0, 3)
    .map((cap) => capLabel(t, cap))
    .join(" · ");
  return `${head} · ${t("host.deviceMoreCaps", { n: caps.length - 3 })}`;
}

function message(error: unknown) {
  return formatUserError(error);
}

// ── Reusable Storage Corruption Banner ───────────────────────────────────────

export function StorageCorruptedNotice({
  remote,
  onReset,
}: {
  remote: NonNullable<WorkbenchPlatform["remoteHosts"]>;
  onReset?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const [resetting, setResetting] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const status = remote.storageStatus?.();
  if (!status?.error || dismissed) return null;

  const handleReset = async () => {
    if (!remote.resetCorruptedStorage || resetting) return;
    const ok = await api.overlays.confirm({
      title: t("host.pair.storageResetConfirmTitle"),
      body: t("host.pair.storageResetConfirmBody"),
      ok: t("host.pair.storageResetBtn"),
      danger: true,
    });
    if (!ok) return;
    setResetting(true);
    try {
      await remote.resetCorruptedStorage();
      setDismissed(true);
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("host.pair.storageResetDone"), { kind: "ok" });
      onReset?.();
    } catch (err) {
      api.overlays.toast(message(err), { kind: "err" });
    } finally {
      setResetting(false);
    }
  };

  return (
    <div className="host-storage-alert" role="alert">
      <div className="host-storage-alert-head">
        <Icon name="shield" cls="sm" />
        <div className="host-storage-alert-copy">
          <b>{t("host.pair.storageCorruptedTitle")}</b>
          <span>{t("host.pair.storageCorruptedBody", { error: formatUserError(status.error, t) })}</span>
        </div>
      </div>
      {remote.resetCorruptedStorage ? (
        <button type="button" className="btn sm danger" disabled={resetting} onClick={() => void handleReset()}>
          {resetting ? <span className="spin" aria-hidden="true" /> : <Icon name="reset" cls="xs" />}
          <span>{t("host.pair.storageResetBtn")}</span>
        </button>
      ) : null}
    </div>
  );
}

// ── Unified Pair & Import Flow (shared by .dlg.wiz modal AND Onboarding) ─────

export interface PairHostFlowProps {
  mode?: "dialog" | "embedded";
  initialInvite?: string | undefined;
  repairHostKey?: string | undefined;
  repairHostName?: string | undefined;
  onPairingChange?: (pairing: boolean) => void;
  onPaired?: ((key: string) => void) | undefined;
  onClose?: (() => void) | undefined;
  onSkip?: (() => void) | undefined;
  confirmationNotice?: string | undefined;
}

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";

export type HostNetworkGuideTab = "tailscale" | "lan" | "relay";

/**
 * Shared mobile/tablet remote connection guide explaining Tailscale (recommended for cellular/remote),
 * direct local Wi-Fi (LAN), and 1-click temporary Relay tunnel in Ramulus's concentric visual grammar.
 */
export function HostNetworkGuide({
  defaultTab = "tailscale",
  variant = "card",
}: {
  defaultTab?: HostNetworkGuideTab;
  variant?: "card" | "inline";
}) {
  const api = useShell();
  const t = useT();
  const [tab, setTab] = useState<HostNetworkGuideTab>(defaultTab);

  const selectTab = (next: HostNetworkGuideTab) => {
    if (next === tab) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setTab(next);
  };

  const openTailscale = () => {
    triggerHaptic(api.platform, api.ui, "selection");
    openExternalUrl(TAILSCALE_DOWNLOAD_URL, api.platform);
  };

  return (
    <section className={`host-net-guide is-${variant}`} aria-label={t("ob.connect.netGuideTitle")} data-net-tab={tab}>
      {variant === "card" ? (
        <div className="host-net-head">
          <span className="host-net-ic" aria-hidden="true">
            <Icon name="globe" cls="sm" />
          </span>
          <div className="host-net-head-copy">
            <b>{t("ob.connect.netGuideTitle")}</b>
            <small>{t("ob.connect.netGuideSub")}</small>
          </div>
        </div>
      ) : null}

      <div className="host-net-tabs" role="tablist" aria-label={t("ob.connect.netGuideTitle")}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "tailscale"}
          className="host-net-tab"
          onClick={() => selectTab("tailscale")}
        >
          <span>{t("ob.connect.netTabTailscale")}</span>
          <span className="host-net-rec">{t("ob.connect.netTabRecommended")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "lan"}
          className="host-net-tab"
          onClick={() => selectTab("lan")}
        >
          <span>{t("ob.connect.netTabLan")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "relay"}
          className="host-net-tab"
          onClick={() => selectTab("relay")}
        >
          <span>{t("ob.connect.netTabRelay")}</span>
        </button>
      </div>

      {tab === "tailscale" ? (
        <div className="host-net-panel" role="tabpanel">
          <p className="host-net-lead">{t("ob.connect.tsLead")}</p>
          <ol className="host-net-steps">
            <li>
              <span className="host-net-num num" aria-hidden="true">
                1
              </span>
              <span>{t("ob.connect.tsStep1")}</span>
            </li>
            <li>
              <span className="host-net-num num" aria-hidden="true">
                2
              </span>
              <span>{t("ob.connect.tsStep2")}</span>
            </li>
            <li>
              <span className="host-net-num num" aria-hidden="true">
                3
              </span>
              <span>{t("ob.connect.tsStep3")}</span>
            </li>
          </ol>
          <div className="host-net-acts">
            <button type="button" className="btn sm host-net-ext" onClick={openTailscale}>
              <Icon name="externalLink" cls="xs" />
              <span>{t("ob.connect.tsDownload")}</span>
            </button>
          </div>
        </div>
      ) : tab === "lan" ? (
        <div className="host-net-panel" role="tabpanel">
          <p className="host-net-lead">{t("ob.connect.lanLead")}</p>
          <ol className="host-net-steps">
            <li>
              <span className="host-net-num num" aria-hidden="true">
                1
              </span>
              <span>{t("ob.connect.lanStep1")}</span>
            </li>
            <li>
              <span className="host-net-num num" aria-hidden="true">
                2
              </span>
              <span>{t("ob.connect.lanStep2")}</span>
            </li>
            <li>
              <span className="host-net-num num" aria-hidden="true">
                3
              </span>
              <span>{t("ob.connect.lanStep3")}</span>
            </li>
          </ol>
        </div>
      ) : (
        <div className="host-net-panel" role="tabpanel">
          <p className="host-net-lead">{t("ob.connect.relayLead")}</p>
          <ol className="host-net-steps">
            <li>
              <span className="host-net-num num" aria-hidden="true">
                1
              </span>
              <span>{t("ob.connect.relayStep1")}</span>
            </li>
            <li>
              <span className="host-net-num num" aria-hidden="true">
                2
              </span>
              <span>{t("ob.connect.relayStep2")}</span>
            </li>
          </ol>
        </div>
      )}
    </section>
  );
}

/** Framed inline camera QR scanner with concentric corner reticle and photo-picker fallback. */
export function HostQrCameraViewfinder({
  videoRef,
  onCancel,
  onPickPhoto,
}: {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  onCancel: () => void;
  onPickPhoto?: (() => void) | undefined;
}) {
  const t = useT();
  return (
    <section className="host-cam-box" aria-label={t("host.pair.cameraScanTitle")}>
      <div className="host-cam-head">
        <span className="host-cam-title">
          <Icon name="camera" cls="xs" />
          <b>{t("host.pair.cameraScanTitle")}</b>
        </span>
        <button type="button" className="btn xs ghost" onClick={onCancel}>
          <Icon name="x" cls="xs" />
          <span>{t("common.cancel")}</span>
        </button>
      </div>
      <div className="host-cam-stage">
        <video ref={videoRef} className="host-cam-video" playsInline muted autoPlay />
        <div className="host-cam-overlay" aria-hidden="true">
          <div className="host-cam-reticle">
            <span className="host-cam-corner is-tl" />
            <span className="host-cam-corner is-tr" />
            <span className="host-cam-corner is-br" />
            <span className="host-cam-corner is-bl" />
            <span className="host-cam-beam" />
          </div>
        </div>
      </div>
      <div className="host-cam-foot">
        <span className="help">{t("host.pair.cameraScanHint")}</span>
        {onPickPhoto ? (
          <button type="button" className="btn xs" onClick={onPickPhoto}>
            <Icon name="frame" cls="xs" />
            <span>{t("host.pair.cameraPickPhoto")}</span>
          </button>
        ) : null}
      </div>
    </section>
  );
}

const QUICK_CLI_CMD = "ramulus host invite --quick";
const RELAY_CLI_CMD = "ramulus host invite --quick --relay";

export function PairHostFlow({
  mode = "dialog",
  initialInvite,
  repairHostKey,
  repairHostName,
  onPaired,
  onPairingChange,
  onClose,
  onSkip,
  confirmationNotice,
}: PairHostFlowProps) {
  const api = useShell();
  const remote = api.platform.remoteHosts;
  const labels = useHostLabels();
  const hostSources = useHostTree((s) => s.hostSources);
  const env = useDeviceEnvironment();
  const t = useT();
  const locale = useLocale();
  const inputId = useId();
  const installation = useWebAppInstallation(mode === "dialog" ? onClose : undefined);
  const addressId = useId();
  const shortCodeId = useId();
  const aliasId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const shortCodeInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const photoInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const camStreamRef = useRef<MediaStream | null>(null);
  const camTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  const initialHandledRef = useRef<string | null>(null);

  const isTouchFirst = api.platform.kind === "mobile" || env.formFactor === "phone" || env.formFactor === "tablet";

  const [entryMode, setEntryMode] = useState<"quick" | "invite">(initialInvite?.trim() ? "invite" : "quick");
  const [hostAddress, setHostAddress] = useState("");
  const [shortCode, setShortCode] = useState("");
  const [invite, setInvite] = useState(() => initialInvite?.trim() ?? "");
  const [name, setName] = useState(() => getDefaultDeviceName(env.os, env.formFactor));
  const [alias, setAlias] = useState("");
  const [inspected, setInspected] = useState<InspectedInvitation>();
  const [pairedResult, setPairedResult] = useState<{ key: string; name: string } | null>(null);
  const [operation, setOperation] = useState<"inspect" | "pair" | "decode" | "discard" | null>(null);
  const busy = operation !== null;
  useEffect(() => {
    if (operation !== "pair" || !onPairingChange) return;
    onPairingChange(true);
    return () => onPairingChange(false);
  }, [operation, onPairingChange]);
  const [scanning, setScanning] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [clipboardSuggestion, setClipboardSuggestion] = useState<string | null>(null);
  const [manualOpen, setManualOpen] = useState(() => Boolean(initialInvite?.trim()));
  const [howTab, setHowTab] = useState<"desktop" | "cli">("desktop");
  const [dragging, setDragging] = useState(false);
  const [cloudConnectingId, setCloudConnectingId] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [, forceRefresh] = useState(0);

  const pending = remote?.pending();
  const nativeScanQr = api.platform.device?.scanQrCode;
  const hasWebCameraScan = useMemo(() => canUseBrowserCameraQrScanner(), []);
  const canScanQr = Boolean(nativeScanQr || hasWebCameraScan);

  const parsedInput = useMemo(() => parseHostInviteInput(invite), [invite]);
  const normalizedShortCode = useMemo(() => normalizeShortInviteCode(shortCode), [shortCode]);
  const validAddressOrigins = useMemo(() => resolveCandidateHostOrigins(hostAddress), [hostAddress]);

  const steps = useMemo(
    () => [
      { id: "invite", label: t(isTouchFirst ? "host.pair.stepInviteMobile" : "host.pair.stepInvite") },
      { id: "confirm", label: t("host.pair.stepConfirm") },
      { id: "done", label: t("host.pair.stepDone") },
    ],
    [isTouchFirst, t],
  );

  // Reset scroll position of parent dialog/onboarding scroller whenever wizard step changes.
  const visualStepKey = pending ? "pending" : pairedResult ? "done" : inspected ? "confirm" : "invite";
  useLayoutEffect(() => {
    void visualStepKey;
    const scroller = formRef.current?.closest<HTMLElement>(".dlg-b, .ob-scroll");
    if (scroller) scroller.scrollTop = 0;
  }, [visualStepKey]);

  useLayoutEffect(() => {
    if (!error || env.runtime !== "capacitor-android") return;
    const notice = errorRef.current;
    const scroller = notice?.closest<HTMLElement>(".dlg-b, .ob-scroll");
    if (!notice || !scroller) return;
    // A sticky footer can hide an alert that is already inside the scrollport.
    const footer = formRef.current?.querySelector(":scope > .wiz-f");
    const bounds = scroller.getBoundingClientRect();
    const bottom = Math.min(bounds.bottom, footer?.getBoundingClientRect().top ?? bounds.bottom);
    const rect = notice.getBoundingClientRect();
    const offset = Math.min(rect.bottom - bottom, rect.top - bounds.top);
    if (offset > 0) scroller.scrollTop += offset;
  }, [error, env.runtime]);

  const stopCamera = useCallback(() => {
    if (camTimerRef.current !== null) {
      clearInterval(camTimerRef.current);
      camTimerRef.current = null;
    }
    if (camStreamRef.current) {
      for (const track of camStreamRef.current.getTracks()) track.stop();
      camStreamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraOpen(false);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCamera();
    };
  }, [stopCamera]);

  const inspectRawInvitation = useCallback(
    async (raw: string) => {
      if (!remote || busy) return;
      const parsed = parseHostInviteInput(raw);
      if (parsed.kind === "empty") return;
      if (parsed.kind === "browser_pair_link" || parsed.kind === "bare_url") {
        // Inline amber guidance card handles these cleanly without a duplicate red error.
        setError("");
        setManualOpen(true);
        return;
      }
      if (parsed.kind === "invalid") {
        setError(t("err.invalidInput"));
        triggerHaptic(api.platform, api.ui, "error");
        return;
      }
      setOperation("inspect");
      setError("");
      try {
        const result = await remote.inspect(parsed.invitation);
        if (!mountedRef.current) return;
        setInspected(result);
        setClipboardSuggestion(null);
        triggerHaptic(api.platform, api.ui, "success");
      } catch (err) {
        if (!mountedRef.current) return;
        setError(formatUserError(err, t));
        triggerHaptic(api.platform, api.ui, "error");
      } finally {
        if (mountedRef.current) setOperation(null);
      }
    },
    [api.platform, api.ui, busy, remote, t],
  );

  const inspectByShortCode = useCallback(
    async (addr: string, code: string) => {
      if (!remote || busy) return;
      const normalized = normalizeShortInviteCode(code);
      if (!normalized) {
        setError(t("err.invalidShortCode"));
        return;
      }
      if (!resolveCandidateHostOrigins(addr).length) {
        setError(t("err.invalidHostAddress"));
        return;
      }
      setOperation("inspect");
      setError("");
      try {
        const result = remote.claimByShortCode
          ? await remote.claimByShortCode(addr, normalized)
          : await claimHostInvitationByShortCode(addr, normalized).then(({ invitation }) => remote.inspect(invitation));
        if (!mountedRef.current) return;
        setInspected(result);
        setClipboardSuggestion(null);
        triggerHaptic(api.platform, api.ui, "success");
      } catch (err) {
        if (!mountedRef.current) return;
        setError(formatUserError(err, t));
        triggerHaptic(api.platform, api.ui, "error");
      } finally {
        if (mountedRef.current) setOperation(null);
      }
    },
    [api.platform, api.ui, busy, remote, t],
  );

  const handleImportedText = useCallback(
    async (raw: string, autoInspect: boolean) => {
      const cleaned = raw.trim();
      if (!cleaned) return;
      setInvite(cleaned);
      setError("");
      setClipboardSuggestion(null);
      const parsed = parseHostInviteInput(cleaned);
      if (parsed.kind === "browser_pair_link" || parsed.kind === "bare_url") {
        setEntryMode("invite");
        setManualOpen(true);
        return;
      }
      if (!autoInspect) return;
      if (parsed.kind === "invitation") {
        await inspectRawInvitation(cleaned);
      } else {
        setEntryMode("invite");
        setManualOpen(true);
      }
    },
    [inspectRawInvitation],
  );

  // Auto-inspect initialInvite once (e.g. opened via ramulus://invite#... deep link).
  useEffect(() => {
    const trimmed = initialInvite?.trim();
    if (!trimmed || !remote || pending || initialHandledRef.current === trimmed) return;
    initialHandledRef.current = trimmed;
    setInvite(trimmed);
    setEntryMode("invite");
    setManualOpen(true);
    const parsed = parseHostInviteInput(trimmed);
    if (parsed.kind === "invitation") {
      void inspectRawInvitation(trimmed);
    }
  }, [initialInvite, inspectRawInvitation, pending, remote]);

  // Gentle opt-in clipboard detection on mount when a native device clipboard bridge exists.
  useEffect(() => {
    const readNative = api.platform.device?.readClipboardText;
    if (!readNative || initialInvite?.trim() || invite.trim() || pending || inspected || pairedResult) return;
    let cancelled = false;
    void readNative()
      .then((text) => {
        if (cancelled || !mountedRef.current || !text?.trim()) return;
        const parsed = parseHostInviteInput(text);
        if (parsed.kind === "invitation") {
          setClipboardSuggestion(text.trim());
        }
      })
      .catch(() => {
        // Ignore clipboard unavailability silently
      });
    return () => {
      cancelled = true;
    };
  }, [api.platform.device?.readClipboardText, initialInvite, inspected, invite, pairedResult, pending]);

  // If signed in to Ramulus Account, surface unconnected Hosts for 1-click zero-QR pairing right inside the wizard.
  useEffect(() => {
    if (!remote?.pairCloudHost || pending || inspected || pairedResult) return;
    if (loadStoredCloudSession()) void refreshCloudDirectoryAndHeal(api.host);
  }, [api.host, inspected, pairedResult, pending, remote?.pairCloudHost]);

  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const cloudName = useCloudHostName(cloudAcct.hosts, hostSources);
  const unconnectedCloudHosts = useMemo(() => {
    const existingIds = new Set((hostSources ?? []).map((s) => s.host?.id ?? s.key));
    return cloudAcct.hosts.filter((h) => !existingIds.has(h.hostId) || (repairHostKey && h.hostId === repairHostKey));
  }, [cloudAcct.hosts, hostSources, repairHostKey]);

  const connectFromCloud = async (entry: CloudHostDirectoryEntry) => {
    if (!remote?.pairCloudHost || busy || cloudConnectingId) return;
    const stored = loadStoredCloudSession();
    if (!stored) return setError(t("cloudAccount.signInCta"));
    setError("");
    setCloudConnectingId(entry.hostId);
    setOperation("pair");
    try {
      if (!hasCloudRoute(entry)) return await recheckCloudHost(api, entry);
      const active = await ensureFreshCloudSession();
      if (!active || active.user.id !== stored.user.id) {
        if (mountedRef.current) setError(t("cloudAccount.signInCta"));
        return;
      }
      const key = await remote.pairCloudHost(
        entry,
        active.accessToken,
        name.trim() || getDefaultDeviceName(env.os, env.formFactor),
      );
      if (!mountedRef.current) return;
      onPaired?.(key);
      setPairedResult({ key, name: cloudName(entry) });
      triggerHaptic(api.platform, api.ui, "success");
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    } finally {
      if (mountedRef.current) {
        setOperation(null);
        setCloudConnectingId(null);
      }
    }
  };

  if (!remote) return null;

  const startWebCameraScan = async () => {
    if (!canUseBrowserCameraQrScanner()) {
      photoInputRef.current?.click();
      return;
    }
    setError("");
    setScanning(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      if (!mountedRef.current) {
        for (const tr of stream.getTracks()) tr.stop();
        return;
      }
      camStreamRef.current = stream;
      setCameraOpen(true);
      setScanning(false);
      requestAnimationFrame(() => {
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play().catch(() => {});
      });
      camTimerRef.current = setInterval(() => {
        const video = videoRef.current;
        if (!video || video.readyState < 2) return;
        void decodeQrFromVideoFrame(video)
          .then((rawValue) => {
            if (!rawValue || !mountedRef.current) return;
            stopCamera();
            triggerHaptic(api.platform, api.ui, "selection");
            void handleImportedText(rawValue, true);
          })
          .catch(() => {});
      }, 280);
    } catch (err) {
      stopCamera();
      setScanning(false);
      setError(formatUserError(err, t));
    }
  };

  const handleScanQr = async () => {
    if (busy || scanning) return;
    if (nativeScanQr) {
      setScanning(true);
      setError("");
      let fellBack = false;
      try {
        const scanned = await nativeScanQr();
        if (!mountedRef.current) return;
        if (scanned?.trim()) {
          triggerHaptic(api.platform, api.ui, "selection");
          await handleImportedText(scanned, true);
          return;
        }
        fellBack = true;
      } catch (err) {
        if (!mountedRef.current) return;
        if (isAbortError(err)) {
          return;
        }
        if (hasWebCameraScan) {
          fellBack = true;
        } else {
          setError(formatUserError(err, t));
          return;
        }
      } finally {
        if (mountedRef.current) setScanning(false);
      }
      if (!fellBack) return;
    }
    if (hasWebCameraScan) {
      await startWebCameraScan();
    } else {
      photoInputRef.current?.click();
    }
  };

  const handlePasteClipboard = async () => {
    if (busy) return;
    setError("");
    const hasClipboardBridge = canReadClientClipboard(api.platform);
    if (!hasClipboardBridge) {
      setManualOpen(true);
      setEntryMode("invite");
      setError(t("host.pair.clipboardDenied"));
      return;
    }
    try {
      const text = await readQrOrTextFromClipboard(api.platform.device?.readClipboardText);
      if (!mountedRef.current) return;
      if (!text?.trim()) {
        setError(t("host.pair.clipboardEmpty"));
        return;
      }
      triggerHaptic(api.platform, api.ui, "selection");
      await handleImportedText(text, true);
    } catch {
      if (mountedRef.current) {
        setManualOpen(true);
        setEntryMode("invite");
        setError(t("host.pair.clipboardDenied"));
      }
    }
  };

  const decodeSelectedQrPhoto = async (file: File) => {
    setOperation("decode");
    setError("");
    try {
      const result = await decodeQrFromFile(file);
      if (!mountedRef.current) return;
      if (!result.ok) {
        setError(t(result.reason === "unsupported" ? "host.pair.qrPhotoUnsupported" : "host.pair.qrPhotoNotFound"));
        triggerHaptic(api.platform, api.ui, "error");
        return;
      }
      setOperation(null);
      triggerHaptic(api.platform, api.ui, "selection");
      await handleImportedText(result.value, true);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(formatUserError(err, t));
      triggerHaptic(api.platform, api.ui, "error");
    } finally {
      if (mountedRef.current) setOperation(null);
    }
  };

  const handlePickQrPhoto = async () => {
    if (busy) return;
    setError("");
    if (api.platform.device?.pickMedia) {
      try {
        const files = await api.platform.device.pickMedia("photos");
        const first = files[0];
        if (!mountedRef.current) return;
        if (first) {
          await decodeSelectedQrPhoto(first);
          return;
        }
      } catch (err) {
        if (mountedRef.current) setError(formatUserError(err, t));
        return;
      }
    }
    photoInputRef.current?.click();
  };

  const handlePhotoFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void decodeSelectedQrPhoto(file);
  };

  const handleImportFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError("");
    try {
      const text = await file.text();
      if (!mountedRef.current) return;
      triggerHaptic(api.platform, api.ui, "selection");
      await handleImportedText(text, true);
    } catch (err) {
      if (mountedRef.current) setError(formatUserError(err, t));
    }
  };

  const handleFormPaste = (event: ClipboardEvent<HTMLFormElement>) => {
    if (inspected || pending || pairedResult || busy) return;
    const items = event.clipboardData?.items;
    if (items) {
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const imgFile = item.getAsFile();
          if (imgFile) {
            event.preventDefault();
            void decodeSelectedQrPhoto(imgFile);
            return;
          }
        }
      }
    }
    const text = event.clipboardData?.getData("text")?.trim();
    if (!text) return;
    const parsed = parseHostInviteInput(text);
    if (parsed.kind === "invitation") {
      event.preventDefault();
      void handleImportedText(text, true);
    }
  };

  const handleFormDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (inspected || pending || pairedResult) return;
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      if (!dragging) setDragging(true);
    }
  };

  const handleFormDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const handleFormDrop = (event: DragEvent<HTMLFormElement>) => {
    setDragging(false);
    if (inspected || pending || pairedResult || busy) return;
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    event.preventDefault();
    if (file.type.startsWith("image/")) {
      void decodeSelectedQrPhoto(file);
      return;
    }
    void file
      .text()
      .then((text) => {
        if (mountedRef.current) void handleImportedText(text, true);
      })
      .catch((err) => {
        if (mountedRef.current) setError(formatUserError(err, t));
      });
  };

  const copyCommand = async (cmd: string) => {
    const ok = await writeClipboardText(cmd);
    if (!mountedRef.current) return;
    if (ok) {
      setCopiedCmd(cmd);
      triggerHaptic(api.platform, api.ui, "selection");
      setTimeout(() => {
        if (mountedRef.current) setCopiedCmd((cur) => (cur === cmd ? null : cur));
      }, 1800);
    } else {
      api.overlays.toast(t("host.invite.copyFailed"), { kind: "err" });
    }
  };

  const handleCompletePairing = async (key: string, hostLabel: string) => {
    onPaired?.(key);
    triggerHaptic(api.platform, api.ui, "success");
    if (api.host.directory) {
      void api.host.directory.recheck(key, { reason: "manual" }).catch(() => {});
    }
    setPairedResult({ key, name: hostLabel });
    setInspected(undefined);
    setInvite("");
    setShortCode("");
    setAlias("");
    setError("");
  };

  const askAiSharing =
    remote.aiSharing &&
    remote.aiSharing.decision() === undefined &&
    inspected?.preview.capabilities.some((cap) => cap !== "read");
  const submit = async (shareWithAi = false) => {
    if (busy) return;
    if (pending) {
      setOperation("pair");
      setError("");
      try {
        const key = await remote.resume();
        if (!mountedRef.current) return;
        await handleCompletePairing(key, pending.name);
      } catch (err) {
        if (mountedRef.current) setError(formatUserError(err, t));
      } finally {
        if (mountedRef.current) setOperation(null);
      }
      return;
    }
    if (inspected) {
      setOperation("pair");
      setError("");
      try {
        const reviewed =
          inspected.allowNatTraversal === undefined && matchingExistingHost?.allowNatTraversal === false
            ? { ...inspected, allowNatTraversal: false }
            : inspected;
        const key = askAiSharing ? await remote.pair(reviewed, name, shareWithAi) : await remote.pair(reviewed, name);
        if (!mountedRef.current) return;
        const trimmedAlias = alias.trim();
        if (trimmedAlias) {
          try {
            if (api.host.directory?.setAlias) {
              await api.host.directory.setAlias(key, trimmedAlias);
            } else if (remote.setAlias) {
              await remote.setAlias(key, trimmedAlias);
            }
          } catch {
            // Alias persistence is non-fatal after successful pairing.
          }
        }
        await handleCompletePairing(key, trimmedAlias || inspected.preview.name);
      } catch (err) {
        if (mountedRef.current) setError(formatUserError(err, t));
      } finally {
        if (mountedRef.current) setOperation(null);
      }
      return;
    }
    if (entryMode === "quick") {
      await inspectByShortCode(hostAddress, shortCode);
      return;
    }
    await inspectRawInvitation(invite);
  };

  const resetForAnotherHost = () => {
    setPairedResult(null);
    setInspected(undefined);
    setInvite("");
    setShortCode("");
    setAlias("");
    setError("");
    initialHandledRef.current = null;
  };

  // Durable pending redemption recovery view
  if (pending) {
    return (
      <form
        ref={formRef}
        className={`wiz-form host-pair-flow is-${mode}`}
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <WizardHead title={t("host.pair.pendingTitle")} sub={t("host.registrationPending", { name: pending.name })} />
        <div className="wiz-body">
          <StorageCorruptedNotice remote={remote} onReset={() => forceRefresh((n) => n + 1)} />
          <WizardFacts
            items={[
              { label: t("host.pair.pendingHostLabel"), value: pending.name },
              { label: t("host.pair.pendingDeviceLabel"), value: pending.input.name },
              {
                label: t("host.publicKey"),
                value: formatPublicKeyFingerprint(pending.invitation.publicKey),
                mono: true,
              },
            ]}
          />
          <div className="notice att">
            <Icon name="info" cls="sm" />
            <span>{t("host.registrationPending", { name: pending.name })}</span>
          </div>
          {error ? (
            <div ref={errorRef} className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
        </div>
        <WizardFooter
          left={
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => {
                void api.overlays
                  .confirm({
                    title: t("host.discardRegistration"),
                    body: t("host.discardRegistrationBody"),
                    ok: t("host.discardRegistration"),
                    danger: true,
                  })
                  .then(async (ok) => {
                    if (!ok) return;
                    setOperation("discard");
                    try {
                      await remote.discardPending();
                      setInspected(undefined);
                      setInvite("");
                      setError("");
                      forceRefresh((n) => n + 1);
                    } catch (err) {
                      setError(formatUserError(err, t));
                    } finally {
                      setOperation(null);
                    }
                  });
              }}
            >
              {t("host.discardRegistration")}
            </button>
          }
          onCancel={onClose ?? onSkip}
          cancelLabel={mode === "embedded" && onSkip ? t("ob.connect.skip") : undefined}
          cancelDisabled={busy}
          primaryLabel={t("host.retryPair")}
          primaryDisabled={busy}
        />
      </form>
    );
  }

  // Step 3 · Connected completion view
  if (pairedResult) {
    const installLabel = api.platform.kind === "web" && isRemoteOnlyPlatform(api.platform) && installation.offerLabel;
    const liveSource = hostSources?.find((s) => s.key === pairedResult.key);
    const liveConnected = liveSource
      ? liveSource.enabled && liveSource.connection === "live"
      : isRemoteOnlyPlatform(api.platform);
    const statusLabel = liveSource
      ? liveSource.enabled
        ? t(`conn.${liveSource.connection}`)
        : t("host.disconnected")
      : liveConnected
        ? t("conn.live")
        : t("host.pair.doneSubReady");
    const routeText = formatRouteLabel(t, connectionPath(liveSource));
    const rttText = formatRttMs(liveSource?.rttMs);

    return (
      <div className={`wiz-form host-pair-flow is-${mode}`}>
        <WizardRail steps={steps} current={2} highest={2} disabled />
        <WizardDone
          icon="check"
          title={t("host.pair.doneTitle", { name: pairedResult.name })}
          sub={t(
            liveConnected || isRemoteOnlyPlatform(api.platform)
              ? "host.pair.doneSubConnected"
              : "host.pair.doneSubReady",
          )}
          detail={
            <>
              <WizardFacts
                items={[
                  { label: t("host.fact.host"), value: liveSource ? labels.name(liveSource) : pairedResult.name },
                  { label: t("host.runStatus"), value: [statusLabel, routeText, rttText].filter(Boolean).join(" · ") },
                ]}
              />
              {installLabel && (
                <button
                  type="button"
                  className="btn host-pair-install"
                  data-act="install-web-app"
                  disabled={installation.state === "prompting"}
                  onClick={installation.install}
                >
                  <Icon name="download" cls="sm" />
                  <span>{installLabel}</span>
                </button>
              )}
            </>
          }
          actions={
            <>
              <button type="button" className="btn ghost" onClick={resetForAnotherHost}>
                <Icon name="plus" cls="xs" />
                <span>{t("host.pair.addAnother")}</span>
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  if (onClose) onClose();
                  else onSkip?.();
                }}
              >
                <span>{t("host.pair.startWorking")}</span>
                <Icon name="arrowR" cls="xs" />
              </button>
            </>
          }
        />
      </div>
    );
  }

  const currentStep = inspected ? 1 : 0;
  const matchingExistingHost = inspected
    ? hostSources?.find(
        (s) =>
          !s.local &&
          (s.key === repairHostKey ||
            s.host?.id === inspected.invitation.hostId ||
            s.key === inspected.invitation.hostId ||
            Boolean(s.reference?.includes(inspected.invitation.hostId))),
      )
    : undefined;

  const canSubmitStep1 =
    entryMode === "quick"
      ? validAddressOrigins.length > 0 && Boolean(normalizedShortCode)
      : parsedInput.kind === "invitation";
  const isEmbedded = mode === "embedded";
  const showEmbeddedActions =
    !isTouchFirst ||
    inspected ||
    Boolean(onSkip) ||
    (entryMode === "quick" ? Boolean(hostAddress.trim() || shortCode.trim()) : Boolean(invite.trim()));

  const inspectedLanOnly =
    inspected !== undefined && inspected.preview.paths.length === 1 && inspected.preview.paths[0] === "lan";

  const entryModeTabs = (
    <div
      className={`seg host-mode-tabs${isTouchFirst ? " is-compact" : ""}`}
      role="tablist"
      aria-label={t("host.connectRemote")}
    >
      <button
        type="button"
        role="tab"
        aria-selected={entryMode === "quick"}
        className="host-mode-tab"
        onClick={() => {
          setEntryMode("quick");
          setError("");
        }}
      >
        <span>{t("host.pair.modeQuick")}</span>
        {!isTouchFirst ? <span className="host-net-rec">{t("host.pair.modeQuickBadge")}</span> : null}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={entryMode === "invite"}
        className="host-mode-tab"
        onClick={() => {
          setEntryMode("invite");
          setError("");
        }}
      >
        <span>{t("host.pair.modeInvite")}</span>
      </button>
    </div>
  );

  const quickFields = (
    <div className="host-quick-panel">
      <div className="host-quick-grid">
        <div className="field">
          <label htmlFor={addressId}>{t("host.pair.addressLabel")}</label>
          <input
            id={addressId}
            className="input mono"
            value={hostAddress}
            placeholder={t("host.pair.addressPlaceholder")}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => {
              setHostAddress(event.target.value);
              if (error) setError("");
            }}
          />
          <span className="help">{t("host.pair.addressHint")}</span>
        </div>
        <div className="field">
          <label htmlFor={shortCodeId}>{t("host.pair.shortCodeLabel")}</label>
          <input
            ref={shortCodeInputRef}
            id={shortCodeId}
            className="input mono host-shortcode-input"
            value={shortCode}
            placeholder={t("host.pair.shortCodePlaceholder")}
            maxLength={9}
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            onChange={(event) => {
              const formatted = formatShortInviteCodeInput(event.target.value);
              setShortCode(formatted);
              if (error) setError("");
            }}
          />
        </div>
      </div>

      <div className="host-cli-strip">
        <span className="help">{t("host.pair.shortCodeHint")}</span>
        <div className="host-cli-cmd-row">
          <code className="host-cli-cmd mono">{QUICK_CLI_CMD}</code>
          <button type="button" className="btn xs" onClick={() => void copyCommand(QUICK_CLI_CMD)}>
            <Icon name={copiedCmd === QUICK_CLI_CMD ? "check" : "copy"} cls="xs" />
            <span>{copiedCmd === QUICK_CLI_CMD ? t("host.invite.copiedBtn") : t("common.copy")}</span>
          </button>
        </div>
      </div>
    </div>
  );

  const inviteGuidanceNotice =
    parsedInput.kind === "browser_pair_link" ? (
      <div className="notice att host-guidance-notice" role="status">
        <Icon name="info" cls="sm" />
        <div className="host-guidance-copy">
          <span>{t("host.pair.browserLinkNotice")}</span>
          {parsedInput.url && /^https?:\/\//i.test(parsedInput.url) && api.platform.openExternal ? (
            <button
              type="button"
              className="btn xs"
              onClick={() => {
                if (parsedInput.url) api.platform.openExternal?.(parsedInput.url);
              }}
            >
              <Icon name="externalLink" cls="xs" />
              <span>{t("host.pair.openInBrowser")}</span>
            </button>
          ) : null}
        </div>
      </div>
    ) : parsedInput.kind === "bare_url" ? (
      <div className="notice att host-guidance-notice" role="status">
        <Icon name="info" cls="sm" />
        <span>{t("host.pair.bareUrlNotice")}</span>
      </div>
    ) : null;

  return (
    <form
      ref={formRef}
      className={`wiz-form host-pair-flow is-${mode}${isTouchFirst ? " is-touch-flow" : " is-desktop-flow"}${dragging ? " is-dragging" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onPaste={handleFormPaste}
      onDragOver={handleFormDragOver}
      onDragLeave={handleFormDragLeave}
      onDrop={handleFormDrop}
    >
      {!isEmbedded || inspected ? (
        <WizardRail
          steps={steps}
          current={currentStep}
          highest={currentStep}
          disabled={busy}
          onSelect={(index) => {
            if (index === 0) {
              setInspected(undefined);
              setError("");
            }
          }}
        />
      ) : null}

      {inspected ? (
        <WizardStep stepKey="confirm">
          <WizardHead title={t("host.pair.stepConfirmTitle")} sub={t("host.pair.stepConfirmSub")} />

          {matchingExistingHost ? (
            <div className="notice att" role="status">
              <Icon name="reset" cls="sm" />
              <span>{t("host.pair.existingHostNotice")}</span>
            </div>
          ) : null}

          <WizardFacts
            items={[
              { label: t("host.fact.host"), value: inspected.preview.name },
              {
                label: t("host.detail.fingerprint"),
                value: formatPublicKeyFingerprint(inspected.invitation.publicKey),
                mono: true,
              },
              {
                label: t("host.pair.routesLabel"),
                value:
                  inspected.invitation.routes.length > 0
                    ? formatInvitationRoutes(inspected.invitation.routes, t)
                    : inspected.preview.paths.map((path) => t(`host.path.${path}`)).join(" · "),
              },
              {
                label: t("host.accessScope"),
                value:
                  inspected.preview.scope === "full"
                    ? t("host.fullAccess")
                    : inspected.preview.scope === "all_workspaces"
                      ? t("host.allWorkspaces")
                      : inspected.preview.workspaceIds
                          .map(
                            (id) => inspected.preview.workspaces?.find((workspace) => workspace.id === id)?.name ?? id,
                          )
                          .join(" · ") || "—",
              },
              {
                label: t("host.expiration"),
                value: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
                  inspected.preview.expiresAt,
                ),
              },
              ...(inspected.preview.capabilities.includes("dispatch")
                ? [
                    {
                      label: t("host.dispatchWorkspaces"),
                      value: inspected.preview.agentDispatchWorkspaceIds?.length
                        ? inspected.preview.agentDispatchWorkspaceIds
                            .map(
                              (id) =>
                                inspected.preview.workspaces?.find((workspace) => workspace.id === id)?.name ?? id,
                            )
                            .join(" · ")
                        : t("host.dispatchFollowScope"),
                    },
                  ]
                : []),
            ]}
          />

          <div className="field">
            <span className="lbl">{t("host.permissionScope")}</span>
            <div className="wiz-caps">
              {inspected.preview.capabilities.map((cap) => (
                <span key={cap} className="wiz-cap-chip">
                  <Icon name="check" cls="xs" />
                  <span>{capLabel(t, cap)}</span>
                </span>
              ))}
            </div>
          </div>
          {confirmationNotice ? (
            <div className="notice att" role="alert">
              <Icon name="info" cls="sm" />
              <span>{confirmationNotice}</span>
            </div>
          ) : null}

          {inspected.invitation.routes.some((route) => route.kind === "relay") ? (
            <WizardToggleList>
              <WizardToggleRow
                title={t("remoteAccess.natTraversal")}
                description={t("host.path.directHint")}
                checked={inspected.allowNatTraversal ?? matchingExistingHost?.allowNatTraversal ?? true}
                disabled={busy}
                onChange={(allowNatTraversal) => setInspected({ ...inspected, allowNatTraversal })}
              />
            </WizardToggleList>
          ) : null}
          {isTouchFirst && inspectedLanOnly ? (
            <div className="notice att" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("host.pair.lanOnlyMobileNote")}</span>
            </div>
          ) : null}

          {!isTouchFirst && !isRemoteOnlyPlatform(api.platform) ? (
            <div className="notice" role="status">
              <Icon name="sparkles" cls="sm" />
              <span>{t("host.pair.desktopSyncNote")}</span>
            </div>
          ) : null}

          <div className="host-confirm-names">
            <div className="field">
              <label htmlFor={aliasId}>{t("host.pair.aliasOptional")}</label>
              <input
                id={aliasId}
                className="input"
                value={alias}
                placeholder={t("host.detail.aliasPlaceholder")}
                onChange={(event) => setAlias(event.target.value)}
                maxLength={80}
              />
              <span className="help">{t("host.pair.aliasOptionalHint")}</span>
            </div>
            <div className="field">
              <label htmlFor={inputId}>{t("host.deviceName")}</label>
              <input
                id={inputId}
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={120}
                required
              />
            </div>
          </div>
        </WizardStep>
      ) : (
        <WizardStep stepKey="invite">
          {!isEmbedded ? (
            <WizardHead
              title={t(
                isTouchFirst
                  ? "host.pair.stepInviteTitleMobile"
                  : entryMode === "quick"
                    ? "host.pair.stepQuickTitleDesktop"
                    : "host.pair.stepInviteTitleDesktop",
              )}
              sub={t(
                isTouchFirst
                  ? "host.pair.stepInviteSubMobile"
                  : entryMode === "quick"
                    ? "host.pair.stepQuickSubDesktop"
                    : "host.pair.stepInviteSub",
              )}
            />
          ) : null}

          <StorageCorruptedNotice remote={remote} onReset={() => forceRefresh((n) => n + 1)} />

          {repairHostName ? (
            <div className="notice att" role="status">
              <Icon name="key" cls="sm" />
              <span>{t("host.pair.repairBanner", { name: repairHostName })}</span>
            </div>
          ) : null}

          {clipboardSuggestion ? (
            <button
              type="button"
              className="host-clip-pill"
              disabled={busy}
              onClick={() => void handleImportedText(clipboardSuggestion, true)}
            >
              <Icon name="sparkles" cls="xs" />
              <span>{t("host.pair.clipboardQuickBtn")}</span>
              <Icon name="arrowR" cls="xs" />
            </button>
          ) : null}

          <input
            ref={photoInputRef}
            type="file"
            accept="image/*"
            className="host-hidden-input"
            aria-hidden="true"
            tabIndex={-1}
            onChange={handlePhotoFileChange}
          />
          <input
            ref={fileInputRef}
            type="file"
            accept=".ramulus-invite,.json,.txt,text/plain,application/json"
            className="host-hidden-input"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => void handleImportFileChange(event)}
          />

          {unconnectedCloudHosts.length > 0 ? (
            <div className="host-nearby-strip" aria-live="polite" data-cloud-quick-connect="1">
              <span className="host-nearby-strip-lbl">
                <Icon name="bolt" cls="xs" />
                <span>{repairHostKey ? t("cloudAccount.hostRepairCta") : t("cloudAccount.yourHosts")}</span>
              </span>
              <div className="host-nearby-chips">
                {unconnectedCloudHosts.map((entry) => (
                  <button
                    key={entry.hostId}
                    type="button"
                    className="host-nearby-chip"
                    disabled={busy || cloudConnectingId !== null}
                    onClick={() => void connectFromCloud(entry)}
                  >
                    <Icon name="server" cls="xs" />
                    <span className="ell">{cloudName(entry)}</span>
                    <span className="mono host-nearby-chip-addr">
                      {cloudConnectingId === entry.hostId
                        ? t(hasCloudRoute(entry) ? "cloudAccount.hostConnecting" : "cloudAccount.checkingHost")
                        : !hasCloudRoute(entry)
                          ? t("cloudAccount.checkHost")
                          : entry.relayEdge || t(entry.online ? "cloudAccount.hostOnline" : "cloudAccount.hostOffline")}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ) : !cloudUser && remote?.pairCloudHost ? (
            <div className="host-cloud-signin-strip" data-cloud-pair-signin="1">
              <div className="host-cloud-signin-copy">
                <span className="host-cloud-signin-title">
                  <Icon name="bolt" cls="xs" />
                  <span>{t("cloudAccount.pairSignInTitle")}</span>
                  <span className="rm-acct-badge">{t("cloudAccount.optionalBadge")}</span>
                </span>
                <small>{t("cloudAccount.pairSignInSub")}</small>
              </div>
              <div className="host-cloud-signin-acts">
                <button
                  type="button"
                  className="btn xs"
                  disabled={busy}
                  onClick={() =>
                    void startCloudOAuthProvider(api, "github").catch((e) => setError(formatUserError(e, t)))
                  }
                >
                  <GitHubMark size={13} />
                  <span>GitHub</span>
                </button>
                <button
                  type="button"
                  className="btn xs"
                  disabled={busy}
                  onClick={() =>
                    void startCloudOAuthProvider(api, "google").catch((e) => setError(formatUserError(e, t)))
                  }
                >
                  <GoogleMark size={13} />
                  <span>Google</span>
                </button>
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={busy}
                  onClick={() => openCloudSignInDialog(api, { onPaired })}
                >
                  <Icon name="at" cls="xs" />
                  <span>{t("cloudAccount.signInShort")}</span>
                </button>
              </div>
            </div>
          ) : null}

          {isTouchFirst ? (
            <>
              {canScanQr ? (
                <button
                  type="button"
                  className="host-scan-hero"
                  aria-label={t("qr.scan")}
                  disabled={busy || scanning}
                  onClick={() => void handleScanQr()}
                >
                  <span className="host-scan-hero-ic" aria-hidden="true">
                    {scanning ? <span className="spin" /> : <Icon name="camera" cls="md" />}
                  </span>
                  <span className="host-scan-hero-copy">
                    <b>{t("qr.scan")}</b>
                    <small>{t("host.pair.scanHeroSub")}</small>
                  </span>
                  <span className="host-scan-hero-go" aria-hidden="true">
                    <Icon name="arrowR" cls="sm" />
                  </span>
                </button>
              ) : (
                <div className="notice" role="status">
                  <Icon name="info" cls="sm" />
                  <span>{t("host.pair.httpCameraHint")}</span>
                </div>
              )}

              {cameraOpen ? (
                <HostQrCameraViewfinder
                  videoRef={videoRef}
                  onCancel={stopCamera}
                  onPickPhoto={() => {
                    stopCamera();
                    void handlePickQrPhoto();
                  }}
                />
              ) : null}

              <fieldset className="host-touch-secondary" aria-label={t("host.pair.otherMethods")}>
                <button
                  type="button"
                  className={`btn${canScanQr ? "" : " primary"} host-import-pill`}
                  disabled={busy}
                  onClick={() => void handlePickQrPhoto()}
                >
                  <Icon name="frame" cls="xs" />
                  <span className="ell">{t("host.pair.pickQrPhotoShort")}</span>
                </button>
                <button
                  type="button"
                  className="btn host-import-pill"
                  disabled={busy}
                  onClick={() => void handlePasteClipboard()}
                >
                  <Icon name="copy" cls="xs" />
                  <span className="ell">{t("host.pair.pasteInviteShort")}</span>
                </button>
              </fieldset>

              <Disclosure
                summary={t("host.pair.manualInputToggle")}
                variant="pill"
                className="host-manual-disc"
                open={manualOpen}
                onToggle={setManualOpen}
              >
                {entryModeTabs}

                {entryMode === "quick" ? (
                  quickFields
                ) : (
                  <div className="host-manual-invite-box">
                    <div className="field host-invite-field">
                      <label htmlFor={inputId}>{t("host.invitation")}</label>
                      <textarea
                        id={inputId}
                        className={`input mono host-invite-text${isEmbedded ? " is-compact" : ""}`}
                        placeholder={t("host.pair.dropPlaceholderDesktop")}
                        value={invite}
                        onChange={(event) => {
                          setInvite(event.target.value);
                          if (error) setError("");
                        }}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                      />
                    </div>
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Icon name="importData" cls="xs" />
                      <span>{t("host.pair.importFile")}</span>
                    </button>
                    {inviteGuidanceNotice}
                  </div>
                )}
              </Disclosure>

              {!isEmbedded ? (
                <Disclosure summary={t("ob.connect.netGuideTitle")} variant="card" className="host-net-disclosure">
                  <HostNetworkGuide variant="inline" />
                </Disclosure>
              ) : null}
            </>
          ) : (
            <>
              {entryModeTabs}

              {entryMode === "quick" ? (
                <>
                  {quickFields}
                  <p className="help host-quick-drop-note">{t("host.pair.quickDropNote")}</p>
                </>
              ) : (
                <>
                  <div className="field host-invite-field host-dropzone">
                    <label htmlFor={inputId}>{t("host.invitation")}</label>
                    <textarea
                      id={inputId}
                      className={`input mono host-invite-text${isEmbedded ? " is-compact" : ""}`}
                      placeholder={t("host.pair.dropPlaceholderDesktop")}
                      value={invite}
                      onChange={(event) => {
                        setInvite(event.target.value);
                        if (error) setError("");
                      }}
                      autoComplete="off"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                    />
                    <span className="help">{t("host.pair.dropHintDesktop")}</span>
                  </div>

                  <fieldset className="host-import-secondary" aria-label={t("host.pair.otherMethods")}>
                    <button
                      type="button"
                      className="btn host-import-pill"
                      disabled={busy}
                      onClick={() => void handlePasteClipboard()}
                    >
                      <Icon name="copy" cls="xs" />
                      <span className="ell">{t("host.pair.pasteBtn")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn host-import-pill"
                      disabled={busy}
                      onClick={() => void handlePickQrPhoto()}
                    >
                      <Icon name="frame" cls="xs" />
                      <span className="ell">{t("host.pair.qrPhoto")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn host-import-pill"
                      disabled={busy}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Icon name="importData" cls="xs" />
                      <span className="ell">{t("host.pair.importFile")}</span>
                    </button>
                  </fieldset>

                  {inviteGuidanceNotice}

                  {!isEmbedded ? (
                    <Disclosure summary={t("host.pair.howToGetTitle")} variant="card" className="host-net-disclosure">
                      <div className="host-how-guide">
                        <div className="host-net-tabs" role="tablist">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={howTab === "desktop"}
                            className="host-net-tab"
                            onClick={() => setHowTab("desktop")}
                          >
                            {t("host.pair.howTabDesktop")}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={howTab === "cli"}
                            className="host-net-tab"
                            onClick={() => setHowTab("cli")}
                          >
                            {t("host.pair.howTabCli")}
                          </button>
                        </div>
                        {howTab === "desktop" ? (
                          <ol className="host-net-steps">
                            <li>
                              <span className="host-net-num num" aria-hidden="true">
                                1
                              </span>
                              <span>{t("host.pair.howDesktopStep1")}</span>
                            </li>
                            <li>
                              <span className="host-net-num num" aria-hidden="true">
                                2
                              </span>
                              <span>{t("host.pair.howDesktopStep2")}</span>
                            </li>
                            <li>
                              <span className="host-net-num num" aria-hidden="true">
                                3
                              </span>
                              <span>{t("host.pair.howDesktopStep3")}</span>
                            </li>
                          </ol>
                        ) : (
                          <div className="host-cli-strip">
                            <span className="help">{t("host.pair.howCliLead")}</span>
                            <div className="host-cli-cmd-row">
                              <code className="host-cli-cmd mono">{RELAY_CLI_CMD}</code>
                              <button type="button" className="btn xs" onClick={() => void copyCommand(RELAY_CLI_CMD)}>
                                <Icon name={copiedCmd === RELAY_CLI_CMD ? "check" : "copy"} cls="xs" />
                                <span>
                                  {copiedCmd === RELAY_CLI_CMD ? t("host.invite.copiedBtn") : t("common.copy")}
                                </span>
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </Disclosure>
                  ) : null}
                </>
              )}
            </>
          )}
        </WizardStep>
      )}

      {error ? (
        <div ref={errorRef} className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      {askAiSharing ? (
        <WizardFooter
          left={<span className="host-pair-ai-note">{t("mobile.aiConsent.pair")}</span>}
          onBack={() => {
            setInspected(undefined);
            setError("");
          }}
          backDisabled={busy}
          cancelLabel={t("mobile.aiConsent.only")}
          onCancel={() => formRef.current?.requestSubmit()}
          cancelDisabled={busy}
          primaryLabel={t("mobile.aiConsent.allow")}
          primaryType="button"
          onPrimary={() => {
            if (formRef.current?.reportValidity()) void submit(true);
          }}
          primaryDisabled={busy}
        />
      ) : isEmbedded ? (
        showEmbeddedActions ? (
          <div className="host-pair-embedded-acts">
            {inspected ? (
              <button
                type="button"
                className="btn ghost"
                disabled={busy}
                onClick={() => {
                  setInspected(undefined);
                  setError("");
                }}
              >
                <Icon name="back" cls="xs" />
                <span>{t("wizard.back")}</span>
              </button>
            ) : onSkip ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={onSkip}>
                {t("ob.connect.skip")}
              </button>
            ) : (
              <span />
            )}
            <button type="submit" className="btn primary" disabled={busy || (!inspected && !canSubmitStep1)}>
              {busy ? <span className="spin" aria-hidden="true" /> : null}
              <span>
                {inspected
                  ? t("host.confirmPair")
                  : entryMode === "quick"
                    ? t("host.pair.shortCodeSubmit")
                    : t("host.inspect")}
              </span>
              {!inspected ? <Icon name="arrowR" cls="xs" /> : <Icon name="check" cls="xs" />}
            </button>
          </div>
        ) : null
      ) : (
        <WizardFooter
          onBack={
            inspected
              ? () => {
                  setInspected(undefined);
                  setError("");
                }
              : undefined
          }
          backDisabled={busy}
          stepLabel={t("wizard.stepOf", { current: currentStep + 1, total: steps.length })}
          onCancel={onClose ?? onSkip}
          cancelLabel={undefined}
          cancelDisabled={busy}
          primaryLabel={
            inspected
              ? t("host.confirmPair")
              : entryMode === "quick"
                ? t("host.pair.shortCodeSubmit")
                : t("host.inspect")
          }
          primaryArrow={!inspected}
          primaryDisabled={busy || (!inspected && !canSubmitStep1)}
        />
      )}
    </form>
  );
}

export interface PairRemoteHostDialogOptions {
  onPaired?: (key: string) => void;
  initialInvite?: string;
  repairHostKey?: string;
  repairHostName?: string;
  confirmationNotice?: string;
}

export function openPairRemoteHostDialog(
  api: ShellApi,
  onPairedOrOptions?: ((key: string) => void) | PairRemoteHostDialogOptions,
): void {
  if (!api.platform.remoteHosts) {
    api.openSettings("host");
    return;
  }
  const opts: PairRemoteHostDialogOptions =
    typeof onPairedOrOptions === "function" ? { onPaired: onPairedOrOptions } : (onPairedOrOptions ?? {});

  api.overlays.dialog(
    (close) => (
      <PairHostFlow
        mode="dialog"
        initialInvite={opts.initialInvite}
        repairHostKey={opts.repairHostKey}
        repairHostName={opts.repairHostName}
        confirmationNotice={opts.confirmationNotice}
        onPaired={(key) => opts.onPaired?.(key)}
        onClose={close}
      />
    ),
    {
      title: opts.repairHostName ? api.t("conn.repairHost") : api.t("host.connectRemote"),
      cls: "wiz",
    },
  );
}

export function confirmForgetHost(api: ShellApi, name: string): Promise<boolean> {
  return api.overlays.confirm({
    title: api.t("host.forgetNamed", { name }),
    body: api.t("host.forgetBody"),
    ok: api.t("host.forget"),
    danger: true,
  });
}

// ── Host Detail Sheet (Tier-3 .set-sheet) ────────────────────────────────────

function hostStatusBadge(
  source: HostSourceSummary,
  t: ReturnType<typeof useT>,
): { label: string; tone: string; dot: string } {
  if (!source.enabled) {
    return { label: t("conn.paused"), tone: "", dot: "offline" };
  }
  switch (source.connection) {
    case "live":
      return { label: t("conn.live"), tone: "ok", dot: "live" };
    case "unauthorized":
      return { label: t("conn.authExpired"), tone: "err", dot: "unauthorized" };
    case "connecting":
      return { label: t("conn.connecting"), tone: "att", dot: "connecting" };
    default:
      return {
        label: source.error ? t("conn.unreachable") : t("conn.reconnecting"),
        tone: source.error ? "err" : "att",
        dot: "reconnecting",
      };
  }
}

function MissingRouteCard({ kind, status, hint }: { kind: "lan" | "tailscale"; status: string; hint: string }) {
  const t = useT();
  return (
    <div className="host-route-card" data-route={kind} data-status="missing">
      <Disclosure
        variant="card"
        summary={
          <span className="host-route-card-top">
            <span className="host-chip-route" data-route={kind}>
              {t(`host.path.${kind}`)}
            </span>
            <span className="set-status">{status}</span>
          </span>
        }
        bodyClassName="host-route-details"
      >
        <div className="host-route-guidance">
          <Icon name="info" cls="sm" />
          <span>{hint}</span>
        </div>
      </Disclosure>
    </div>
  );
}

interface RouteMatrixRow {
  kind: RouteKind;
  origins: string[];
  active: boolean;
  observation: RouteObservation | null;
}

function buildRouteDiagnostics(source: HostSourceSummary): RouteMatrixRow[] {
  const endpointMap = new Map<RouteKind, string[]>();
  for (const ep of source.routeEndpoints ?? []) {
    const list = endpointMap.get(ep.kind) ?? [];
    if (!list.includes(ep.origin)) list.push(ep.origin);
    endpointMap.set(ep.kind, list);
  }
  const obsRank = (status: RouteObservation["status"]): number =>
    status === "reachable" ? 3 : status === "rejected" ? 2 : 1;
  const obsMap = new Map<RouteKind, RouteObservation>();
  for (const obs of source.observations) {
    const prev = obsMap.get(obs.kind);
    if (!prev) {
      obsMap.set(obs.kind, obs);
      continue;
    }
    const prevRank = obsRank(prev.status);
    const nextRank = obsRank(obs.status);
    if (nextRank > prevRank) {
      obsMap.set(obs.kind, obs);
    } else if (nextRank === prevRank) {
      if (obs.status === "reachable") {
        const prevRtt = typeof prev.rttMs === "number" ? prev.rttMs : Number.POSITIVE_INFINITY;
        const nextRtt = typeof obs.rttMs === "number" ? obs.rttMs : Number.POSITIVE_INFINITY;
        if (nextRtt < prevRtt || (nextRtt === prevRtt && obs.checkedAt > prev.checkedAt)) {
          obsMap.set(obs.kind, obs);
        }
      } else if (obs.checkedAt > prev.checkedAt) {
        obsMap.set(obs.kind, obs);
      }
    }
  }
  const kindSet = new Set<RouteKind>([
    ...source.paths,
    ...endpointMap.keys(),
    ...obsMap.keys(),
    ...(source.path ? [source.path] : []),
  ]);
  return [...kindSet]
    .sort((a, b) => ROUTE_ORDER.indexOf(a) - ROUTE_ORDER.indexOf(b))
    .map((kind) => ({
      kind,
      origins: endpointMap.get(kind) ?? [],
      active: source.enabled && source.directState !== "active" && source.path === kind,
      observation: obsMap.get(kind) ?? null,
    }));
}

function HostNetcheckStrip({ source }: { source: HostSourceSummary }) {
  const api = useShell();
  const t = useT();
  const lowBandwidthMode = useUi((s) => s.prefs.lowBandwidthMode);
  const lq = source.linkQuality;
  const dDiag = source.directDiagnostics;
  const natProfile = dDiag?.natProfile;
  const jitterMs = dDiag?.jitterMs ?? lq?.jitterMs ?? null;
  const locale = useLocale();
  const lossPct =
    lq && (lq.jitterMs != null || lq.lossRate > 0) ? formatNumber(lq.lossRate, locale, { style: "percent" }) : "—";
  const hedgedCount = dDiag?.hedgedFallbackCount ?? lq?.hedgedFallbacks ?? 0;

  if (!source.enabled || (source.connection !== "live" && !natProfile && !lq)) return null;

  return (
    <section className="host-netcheck-card" aria-label={t("conn.netcheck.title")}>
      <div className="host-netcheck-grid">
        {(source.path === "relay" || Boolean(natProfile)) &&
        source.paths.includes("relay") &&
        source.allowNatTraversal !== false ? (
          <div className="host-netcheck-cell">
            <small>{t("conn.natProfile.label")}</small>
            <b data-nat={natProfile ?? "unknown"}>{t(`conn.natProfile.${natProfile ?? "unknown"}`)}</b>
          </div>
        ) : null}
        <div className="host-netcheck-cell">
          <small>
            {t("conn.netcheck.jitter")} / {t("conn.requestFailures")}
          </small>
          <b className="num">
            {jitterMs !== null ? `±${jitterMs}ms` : "—"} · {lossPct}
          </b>
        </div>
        <div className="host-netcheck-cell host-netcheck-bw">
          <small>{t("conn.lowBandwidth")}</small>
          <div className="host-netcheck-bw-pills">
            {(["auto", "on", "off"] as const).map((bwMode: LowBandwidthMode) => (
              <button
                key={bwMode}
                type="button"
                className={`conn-pop-mode-pill${lowBandwidthMode === bwMode ? " is-active" : ""}`}
                aria-pressed={lowBandwidthMode === bwMode}
                onClick={() =>
                  api.ui.getState().set((s) => ({
                    prefs: { ...s.prefs, lowBandwidthMode: bwMode },
                  }))
                }
              >
                {t(`conn.lowBandwidth.${bwMode}`)}
              </button>
            ))}
          </div>
        </div>
      </div>
      {hedgedCount > 0 ? (
        <div className="host-netcheck-foot">
          <Icon name="shield" cls="xs" />
          <span>{t("conn.netcheck.hedged", { count: hedgedCount })}</span>
        </div>
      ) : null}
    </section>
  );
}

function HostDetailSheet({
  source,
  sources,
  open,
  closing,
  working,
  runForHost,
  onSelectHost,
  onClose,
}: {
  source: HostSourceSummary;
  sources: HostSourceSummary[];
  open: boolean;
  closing: boolean;
  working: boolean;
  runForHost: (hostKey: string, action: () => Promise<void>) => void;
  onSelectHost: (key: string) => void;
  onClose: () => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const workspaces = useHostTree((s) => s.workspaces);
  const dir = api.host.directory;
  const setNatTraversal = dir?.setNatTraversal;
  const remote = api.platform.remoteHosts;
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const aliasInputId = useId();
  const [aliasDraft, setAliasDraft] = useState(source.alias ?? "");
  const [pendingScope, setPendingScope] = useState<string | null>(null);
  const [savingAlias, setSavingAlias] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const prevAliasSourceRef = useRef({ key: source.key, alias: source.alias });
  useEffect(() => {
    if (prevAliasSourceRef.current.key === source.key && prevAliasSourceRef.current.alias === source.alias) return;
    prevAliasSourceRef.current = { key: source.key, alias: source.alias };
    setAliasDraft(source.alias ?? "");
  }, [source.key, source.alias]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  // Capture-phase Escape & ramulus:settings-back so Back closes Detail Sheet BEFORE Settings root!
  useEffect(() => {
    if (!open) return;
    closeBtnRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    const onSettingsBack = (e: Event) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack, true);
    };
  }, [api.overlays, onClose, open]);

  const badge = hostStatusBadge(source, t);
  const displayName = useHostLabels().name(source);
  const repairRoutes = () =>
    openPairRemoteHostDialog(api, {
      repairHostKey: source.key,
      repairHostName: displayName,
      onPaired: onSelectHost,
    });
  const canSetAlias = Boolean(dir?.setAlias || remote?.setAlias);
  const routes = useMemo(() => buildRouteDiagnostics(source), [source]);
  const missingLan = missingLanRoute(source, t);

  const hostWorkspaces = useMemo(
    () => workspaces.filter((w) => !w.archived && dir?.sourceForWorkspace(w.id)?.key === source.key),
    [dir, source.key, workspaces],
  );
  const wsCount = hostWorkspaces.length || source.authorization?.workspaces || 0;
  const hasAlias = Boolean(source.alias?.trim() && source.name && source.alias.trim() !== source.name);
  const versionStr = api.platform.kind === "web" ? "" : source.host?.version?.trim() || "";
  const headerSub = useMemo(() => {
    if (hasAlias) {
      return [source.name, versionStr ? `v${versionStr}` : null].filter(Boolean).join(" · ");
    }
    return [versionStr ? `v${versionStr}` : null, source.authorization?.device ?? null].filter(Boolean).join(" · ");
  }, [hasAlias, source.authorization?.device, source.name, versionStr]);

  const copyValue = (key: string, value: string) => {
    void writeClipboardText(value).then((ok) => {
      if (!ok) {
        api.overlays.toast(t("common.copyFailed"), { kind: "err" });
        return;
      }
      triggerHaptic(api.platform, api.ui, "selection");
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
        copyTimerRef.current = null;
      }, 1600);
      api.overlays.toast(t("msg.copied"), { kind: "ok" });
    });
  };

  const saveAlias = async (nextRaw: string | null) => {
    const clean = nextRaw?.trim() || null;
    if (!canSetAlias || savingAlias) return;
    setSavingAlias(true);
    try {
      if (dir?.setAlias) {
        await dir.setAlias(source.key, clean);
      } else if (remote?.setAlias) {
        await remote.setAlias(source.key, clean);
      }
      setAliasDraft(clean ?? "");
      triggerHaptic(api.platform, api.ui, "selection");
      api.overlays.toast(t(clean ? "host.detail.aliasSaved" : "host.detail.aliasCleared"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(message(err), { kind: "err" });
    } finally {
      setSavingAlias(false);
    }
  };

  const pendingRot = remote?.pendingRotation() === source.key;
  const hostIdValue = source.host?.id ?? source.key;
  const fingerprintValue = source.publicKey ? formatPublicKeyFingerprint(source.publicKey) : null;
  const aliasDirty = aliasDraft.trim() !== (source.alias ?? "").trim();
  const activeRttMs =
    source.enabled && source.connection === "live" && typeof source.rttMs === "number" && Number.isFinite(source.rttMs)
      ? Math.max(0, Math.round(source.rttMs))
      : null;

  const grantExpiryInfo = useMemo(() => {
    if (!source.authorization) return null;
    const exp = source.authorization.expiresAt;
    const msLeft = exp - Date.now();
    const dateStr = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(exp);
    if (msLeft <= 0) {
      return { text: t("host.grantExpired", { date: dateStr }), tone: "err" as const };
    }
    const days = Math.max(1, Math.ceil(msLeft / 86_400_000));
    if (days <= 5) {
      return { text: t("host.grantExpiringSoon", { date: dateStr, days }), tone: "att" as const };
    }
    return { text: t("host.grantExpires", { date: dateStr, days }), tone: "ok" as const };
  }, [locale, source.authorization, t]);

  const maintenanceScope = source.reference ?? source.key;
  const reconnecting =
    source.enabled &&
    source.connection !== "live" &&
    source.connection !== "unauthorized" &&
    pendingScope === maintenanceScope;
  const showDegradedAlert =
    !reconnecting &&
    source.enabled &&
    source.connection !== "live" &&
    (Boolean(source.error) || source.connection === "unauthorized");

  return (
    <>
      <div
        className="set-sheet-backdrop"
        data-state={closing ? "closing" : undefined}
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        className="set-sheet wide host-detail-sheet"
        data-state={closing ? "closing" : undefined}
        {...(closing ? { "aria-hidden": true as const } : { role: "dialog", "aria-label": displayName })}
      >
        {/* 1. Header */}
        <div className="sheet-h host-sheet-h">
          <span className="host-fleet-tile is-lg" aria-hidden="true">
            <Icon name="server" cls="sm" />
            <span className="host-chip-dot host-tile-dot" data-conn={badge.dot} />
          </span>
          <div className="grow2">
            <div className="sheet-h-title">
              <b className="ell">{displayName}</b>
              <span className={`set-status ${reconnecting ? "att" : badge.tone}`}>
                {reconnecting ? t("conn.reconnecting") : badge.label}
              </span>
            </div>
            {headerSub ? <span className="set-sub ell">{headerSub}</span> : null}
          </div>
          <div className="host-sheet-h-acts">
            {source.connection === "unauthorized" && remote ? (
              <button type="button" className="btn xs primary" disabled={working} onClick={repairRoutes}>
                <Icon name="key" cls="xs" />
                <span>{t("host.repairShort")}</span>
              </button>
            ) : dir && !source.enabled ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={working}
                aria-busy={working || undefined}
                onClick={() => runForHost(source.key, () => dir.connect(source.key, true))}
              >
                {working ? <span className="spin" aria-hidden="true" /> : null}
                <span>{t("host.connect")}</span>
              </button>
            ) : dir ? (
              <button
                type="button"
                className="btn xs host-sheet-disconnect"
                disabled={working}
                aria-busy={working || undefined}
                onClick={() => runForHost(source.key, () => dir.connect(source.key, false))}
              >
                {working ? <span className="spin" aria-hidden="true" /> : null}
                <span>{t("host.disconnect")}</span>
              </button>
            ) : null}
            <button
              ref={closeBtnRef}
              type="button"
              className="ibtn host-sheet-close"
              data-sheet-close
              aria-label={t("common.close")}
              onClick={onClose}
            >
              <Icon name="x" />
            </button>
          </div>
        </div>

        <div className="sheet-b">
          {/* Live Degraded / Error Banner */}
          {showDegradedAlert ? (
            <div
              className={`set-note host-sheet-alert ${source.connection === "unauthorized" || source.error ? "err" : "warn"}`}
              role="status"
            >
              <Icon name="info" cls="sm" />
              <span>{source.error ? formatUserError(source.error, t) : t("conn.authExpired")}</span>
              {source.connection !== "unauthorized" && dir ? (
                <button
                  type="button"
                  className="btn xs"
                  disabled={working}
                  aria-busy={working || undefined}
                  onClick={() => runForHost(source.key, () => dir.recheck(source.key, { reason: "manual" }))}
                >
                  {working ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                  <span>{t("common.retry")}</span>
                </button>
              ) : null}
            </div>
          ) : null}

          {/* 2. At-a-Glance Live Telemetry Strip */}
          <div className="host-sheet-metrics">
            <div className="host-sheet-metric">
              <small>{t("host.path")}</small>
              {source.enabled && source.path ? (
                <span className="host-metric-val">
                  <span className="host-metric-dot" data-route={connectionPath(source)} aria-hidden="true" />
                  <b className="ell">{formatRouteLabel(t, connectionPath(source))}</b>
                </span>
              ) : (
                <b className="is-muted">—</b>
              )}
            </div>
            <div className="host-sheet-metric">
              <small>{t("host.detail.latency")}</small>
              {activeRttMs !== null ? (
                <span className="host-metric-val host-metric-rtt num" data-quality={rttQuality(activeRttMs)}>
                  <b>{activeRttMs}</b>
                  <span className="host-metric-unit">ms</span>
                </span>
              ) : (
                <b className="is-muted">—</b>
              )}
              {source.linkQuality && activeRttMs !== null ? (
                <span className="host-metric-sub num" data-quality={source.linkQuality.grade}>
                  {source.linkQuality.jitterMs != null && source.linkQuality.jitterMs >= 15
                    ? `±${source.linkQuality.jitterMs}ms · `
                    : ""}
                  {t(`conn.quality.${source.linkQuality.grade}`)}
                </span>
              ) : null}
            </div>
            <div className="host-sheet-metric">
              <small>{t("project.workspaces")}</small>
              <b className="num">{wsCount}</b>
            </div>
          </div>

          {api.platform.kind === "web" && (
            <HostMaintenanceCard
              key={maintenanceScope}
              scope={maintenanceScope}
              onPendingChange={setPendingScope}
              request={dir?.clientForHost?.(source.key)?.maintenance}
              enabled={source.enabled && open}
              live={source.connection === "live"}
              name={displayName}
              version={source.host?.version}
            />
          )}

          {!source.local ? <AccessButton hostId={source.key} /> : null}
          {/* 3. Route Control & Live Diagnostics Matrix */}
          <div className="set-section host-sheet-sec">
            <div className="sec-h">
              <span>{t("host.detail.routesSection")}</span>
              {dir ? (
                <span className="sec-act">
                  <button
                    type="button"
                    className="btn xs"
                    disabled={working || !source.enabled}
                    aria-busy={working || undefined}
                    onClick={() => runForHost(source.key, () => dir.recheck(source.key, { reason: "manual" }))}
                  >
                    {working ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                    <span>{t("host.detail.testAllRoutes")}</span>
                  </button>
                </span>
              ) : null}
            </div>

            {dir ? (
              <div className="host-route-mode-wrap">
                <fieldset className="seg host-route-seg" aria-label={t("host.path")}>
                  <button
                    type="button"
                    aria-pressed={source.mode === "auto"}
                    disabled={working}
                    onClick={() => runForHost(source.key, () => dir.setMode(source.key, "auto"))}
                  >
                    {t("host.path.auto")}
                  </button>
                  {missingLan ? (
                    <button
                      className="host-route-missing"
                      type="button"
                      aria-pressed={false}
                      disabled
                      title={missingLan.status}
                    >
                      <Icon name={source.lanAccess === "not_granted" ? "lock" : "info"} cls="xs" />
                      {t("host.path.lan")}
                    </button>
                  ) : null}
                  {source.paths.map((path: RouteKind) => (
                    <button
                      key={path}
                      type="button"
                      aria-pressed={source.mode === path}
                      disabled={working}
                      onClick={() => runForHost(source.key, () => dir.setMode(source.key, path))}
                    >
                      {t(`host.path.${path}`)}
                    </button>
                  ))}
                </fieldset>
                {source.mode === "auto" && source.allowNatTraversal !== undefined && setNatTraversal ? (
                  <div className="set-group" style={{ marginTop: 10 }}>
                    <Row
                      title={t("remoteAccess.natTraversal")}
                      sub={t("host.path.directHint")}
                      extra={
                        source.directState && source.directState !== "active" ? (
                          <span className="set-sub" role="status">
                            {t(`host.direct.${source.directState}`)}
                          </span>
                        ) : null
                      }
                    >
                      <button
                        className="switch"
                        type="button"
                        role="switch"
                        aria-label={t("remoteAccess.natTraversal")}
                        aria-checked={source.allowNatTraversal}
                        disabled={working}
                        onClick={() =>
                          runForHost(source.key, () => setNatTraversal(source.key, !source.allowNatTraversal))
                        }
                      />
                    </Row>
                  </div>
                ) : null}
              </div>
            ) : null}

            <HostNetcheckStrip source={source} />
            <div className="host-route-matrix">
              {source.paths.includes("relay") && source.allowNatTraversal !== false && source.directState
                ? (() => {
                    const dState = source.directState;
                    const dDiag = source.directDiagnostics;
                    const directActive = source.enabled && dState === "active";
                    const directRtt =
                      typeof dDiag?.directRttMs === "number"
                        ? Math.round(dDiag.directRttMs)
                        : directActive && typeof source.rttMs === "number" && Number.isFinite(source.rttMs)
                          ? Math.round(source.rttMs)
                          : null;
                    const directStatusInfo =
                      dState === "active"
                        ? {
                            label: t(
                              dDiag?.transportMode === "dtls-bound"
                                ? "conn.directActiveFast"
                                : "host.detail.routeActiveBadge",
                            ),
                            tone: "ok",
                          }
                        : dState === "checking"
                          ? { label: t("conn.directChecking"), tone: "att" }
                          : { label: t("conn.directRetrying"), tone: "" };
                    const directSummary = (
                      <span className="host-route-card-top">
                        <span className="host-route-badges">
                          <span className="host-chip-route" data-route="direct">
                            {t("host.path.direct")}
                          </span>
                          {directActive ? (
                            <span className="set-status ok host-route-active-pill">
                              <span className="host-route-live-dot" aria-hidden="true" />
                              <span>{directStatusInfo.label}</span>
                            </span>
                          ) : null}
                        </span>
                        <span className="host-route-right">
                          {directRtt !== null ? (
                            <span className="host-chip-rtt num" data-quality={rttQuality(directRtt)}>
                              {directRtt}ms
                            </span>
                          ) : null}
                          {!directActive ? (
                            <span className={`set-status ${directStatusInfo.tone}`}>{directStatusInfo.label}</span>
                          ) : null}
                        </span>
                      </span>
                    );
                    const hasDirectDetails = Boolean(
                      dDiag?.reason ||
                        typeof dDiag?.relayRttMs === "number" ||
                        (dState !== "active" && dir?.retryDirect),
                    );
                    return (
                      <div
                        className={`host-route-card${directActive ? " is-active" : ""}`}
                        data-route="direct"
                        data-status={dState}
                      >
                        {hasDirectDetails ? (
                          <Disclosure
                            variant="card"
                            summary={directSummary}
                            open={directActive || dState === "unavailable" || dState === "retrying"}
                            bodyClassName="host-route-details"
                          >
                            {dDiag?.reason && dState !== "checking" ? (
                              <div className="host-route-meta">
                                <span>{t(`conn.directReason.${dDiag.reason}`)}</span>
                              </div>
                            ) : null}
                            {typeof dDiag?.directRttMs === "number" && typeof dDiag?.relayRttMs === "number" ? (
                              <div className="host-route-meta num">
                                <span>
                                  {t("host.path.direct")}: {Math.round(dDiag.directRttMs)}ms · {t("host.path.relay")}:{" "}
                                  {Math.round(dDiag.relayRttMs)}ms
                                </span>
                              </div>
                            ) : null}
                            {dState === "retrying" && dDiag?.retryAt ? <DirectRetryTime at={dDiag.retryAt} /> : null}
                            {dState !== "active" &&
                            dState !== "checking" &&
                            dir?.retryDirect &&
                            dDiag?.reason !== "webrtc_unavailable" &&
                            dDiag?.reason !== "host_unsupported" ? (
                              <div className="host-route-meta">
                                <button
                                  type="button"
                                  className="btn xs ghost"
                                  disabled={working}
                                  onClick={() =>
                                    runForHost(source.key, async () => {
                                      await dir.retryDirect?.(source.key);
                                    })
                                  }
                                >
                                  <Icon name="reload" cls="xs" />
                                  <span>{t("conn.directRetryNow")}</span>
                                </button>
                              </div>
                            ) : null}
                          </Disclosure>
                        ) : (
                          directSummary
                        )}
                      </div>
                    );
                  })()
                : null}
              {missingLan && dir ? <MissingRouteCard kind="lan" {...missingLan} /> : null}
              {routes.map((row) => {
                const obs = row.observation;
                const rttText = obs ? formatRttMs(obs.rttMs) : null;
                const isStandbyRelay =
                  row.kind === "relay" && source.enabled && source.directState === "active" && source.path === "relay";
                const statusInfo = !obs
                  ? { label: t("host.detail.routeStatusUntested"), tone: "" }
                  : obs.localNetworkDenied
                    ? { label: t("sysPerm.status.denied"), tone: "att" }
                    : obs.status === "reachable"
                      ? { label: t("host.detail.routeStatusReachable"), tone: "ok" }
                      : obs.status === "rejected"
                        ? { label: t("host.detail.routeStatusRejected"), tone: "err" }
                        : { label: t("host.detail.routeStatusUnavailable"), tone: "att" };
                const summary = (
                  <span className="host-route-card-top">
                    <span className="host-route-badges">
                      <span className="host-chip-route" data-route={row.kind}>
                        {t(`host.path.${row.kind}`)}
                      </span>
                      {row.active ? (
                        <span className="set-status ok host-route-active-pill">
                          <span className="host-route-live-dot" aria-hidden="true" />
                          <span>{t("host.detail.routeActiveBadge")}</span>
                        </span>
                      ) : isStandbyRelay ? (
                        <span className="set-status host-route-standby-pill">{t("conn.routeStandby")}</span>
                      ) : null}
                    </span>
                    <span className="host-route-right">
                      {rttText && typeof obs?.rttMs === "number" ? (
                        <span className="host-chip-rtt num" data-quality={rttQuality(obs.rttMs)}>
                          {rttText}
                        </span>
                      ) : null}
                      {(!row.active || obs?.status !== "reachable") && !isStandbyRelay ? (
                        <span className={`set-status ${statusInfo.tone}`}>{statusInfo.label}</span>
                      ) : null}
                    </span>
                  </span>
                );
                return (
                  <div
                    key={row.kind}
                    className={`host-route-card${row.active ? " is-active" : ""}`}
                    data-route={row.kind}
                    data-status={obs?.status ?? "untested"}
                  >
                    {obs || row.origins.length ? (
                      <Disclosure variant="card" summary={summary} open={row.active} bodyClassName="host-route-details">
                        {row.origins.length > 0 ? (
                          <div className="host-route-origins">
                            {row.origins.map((origin) => {
                              const copyId = `origin:${row.kind}:${origin}`;
                              const isCopied = copiedKey === copyId;
                              return (
                                <div key={origin} className="host-route-origin-row">
                                  <span className="host-route-origin mono" title={origin}>
                                    {origin}
                                  </span>
                                  <button
                                    type="button"
                                    className="host-inline-copy"
                                    data-copied={isCopied ? "true" : undefined}
                                    aria-label={`${t("common.copy")} ${origin}`}
                                    title={t("common.copy")}
                                    onClick={() => copyValue(copyId, origin)}
                                  >
                                    <Icon name={isCopied ? "check" : "copy"} cls="xs" />
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        ) : null}
                        {obs ? (
                          <div className="host-route-meta">
                            <time className="host-obs-time" dateTime={new Date(obs.checkedAt).toISOString()}>
                              {t("host.detail.routeCheckedAt", {
                                time: new Date(obs.checkedAt).toLocaleTimeString(locale),
                              })}
                            </time>
                          </div>
                        ) : null}
                        {row.kind === "lan" && obs?.status === "unavailable" ? (
                          <div className="host-route-guidance">
                            <Icon name="info" cls="sm" />
                            <span>
                              {t(obs.localNetworkDenied ? "mobile.localNetworkDenied" : "host.detail.lanUnreachable")}
                            </span>
                          </div>
                        ) : obs?.error ? (
                          <div className="host-route-err">{formatUserError(obs.error, t)}</div>
                        ) : null}
                      </Disclosure>
                    ) : (
                      summary
                    )}
                  </div>
                );
              })}
              {remote &&
              dir &&
              source.connection === "live" &&
              !source.local &&
              !routes.some((row) => row.kind === "tailscale") ? (
                <MissingRouteCard
                  kind="tailscale"
                  status={t("host.detail.routeMissing")}
                  hint={t("host.detail.addTailscale")}
                />
              ) : null}
            </div>
          </div>

          {/* 4. Authorization & Security */}
          <div className="set-section host-sheet-sec">
            <div className="sec-h">{t("host.detail.authSection")}</div>
            <div className="set-group">
              {source.authorization ? (
                <>
                  <div className="set-row host-auth-device-row">
                    <span className="host-auth-device-tile" aria-hidden="true">
                      <Icon name={deviceIcon(source.authorization.device)} cls="sm" />
                    </span>
                    <div className="rt">
                      <b className="ell">{source.authorization.device}</b>
                      {grantExpiryInfo ? (
                        <span className={`host-grant-exp is-${grantExpiryInfo.tone}`}>{grantExpiryInfo.text}</span>
                      ) : null}
                    </div>
                    {grantExpiryInfo && grantExpiryInfo.tone !== "ok" ? (
                      <span className={`set-status ${grantExpiryInfo.tone}`}>
                        {t(grantExpiryInfo.tone === "err" ? "host.expired" : "conn.authExpired")}
                      </span>
                    ) : null}
                  </div>
                  <dl className="set-facts host-sheet-facts">
                    <div>
                      <dt>{t("host.detail.grantedWorkspaces")}</dt>
                      <dd>
                        {source.authorization.scope === "full"
                          ? hostWorkspaces.length > 0
                            ? `${t("host.fullAccess")} (${t("host.invite.scopeAllMeta", { n: hostWorkspaces.length })})`
                            : t("host.fullAccess")
                          : source.authorization.scope === "all_workspaces"
                            ? hostWorkspaces.length > 0
                              ? `${t("host.allWorkspaces")} (${t("host.invite.scopeAllMeta", { n: hostWorkspaces.length })})`
                              : t("host.allWorkspaces")
                            : hostWorkspaces.length > 0
                              ? hostWorkspaces.map((w) => w.name).join(" · ")
                              : t("host.workspaceCount", { n: source.authorization.workspaces })}
                      </dd>
                    </div>
                  </dl>
                </>
              ) : null}

              {source.capabilities?.length ? (
                <div className="host-sheet-caps">
                  <span className="lbl">{t("host.permissionScope")}</span>
                  <div className="host-cap-list">
                    {source.capabilities.map((cap) => (
                      <span key={cap} className="host-cap-pill">
                        <Icon name={CAP_ICONS[cap]} cls="xs" />
                        <span>{capLabel(t, cap)}</span>
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}

              {remote ? (
                <div className="set-row host-security-acts">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={working || (source.connection !== "live" && !pendingRot)}
                    onClick={() => {
                      void api.overlays
                        .confirm({
                          title: t("host.rotate"),
                          body: t("host.rotateBody"),
                          ok: t("host.rotate"),
                        })
                        .then((ok) => {
                          if (!ok) return;
                          runForHost(source.key, async () => {
                            await remote.rotate(source.key);
                            api.overlays.toast(t("host.rotated"), { kind: "ok" });
                          });
                        });
                    }}
                  >
                    <Icon name="key" cls="xs" />
                    <span>{t(pendingRot ? "host.resumeRotation" : "host.rotate")}</span>
                  </button>
                  <button type="button" className="btn sm ghost" disabled={working} onClick={repairRoutes}>
                    <Icon name="reset" cls="xs" />
                    <span>{t("host.detail.repairAction")}</span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>

          {/* 5. Identity & Custom Alias */}
          <div className="set-section host-sheet-sec">
            <div className="sec-h">{t("host.detail.identitySection")}</div>
            <div className="set-group">
              {canSetAlias ? (
                <div className="set-row host-alias-row">
                  <div className="rt">
                    <label htmlFor={aliasInputId} className="host-alias-lbl">
                      {t("host.detail.aliasLabel")}
                    </label>
                    <div className="host-alias-controls">
                      <input
                        id={aliasInputId}
                        className="input"
                        value={aliasDraft}
                        maxLength={80}
                        placeholder={t("host.detail.aliasPlaceholder")}
                        disabled={savingAlias}
                        onChange={(e) => setAliasDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void saveAlias(aliasDraft);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={`btn sm ${aliasDirty ? "primary" : ""}`}
                        disabled={savingAlias || !aliasDirty}
                        onClick={() => void saveAlias(aliasDraft)}
                      >
                        {t("common.save")}
                      </button>
                      {source.alias?.trim() ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={savingAlias}
                          onClick={() => void saveAlias(null)}
                        >
                          {t("common.clear")}
                        </button>
                      ) : null}
                    </div>
                  </div>
                </div>
              ) : null}
              <dl className="set-facts host-sheet-facts">
                <div>
                  <dt>{t("host.detail.canonicalName")}</dt>
                  <dd>{source.name ?? "—"}</dd>
                </div>
                <div>
                  <dt>{t("host.version")}</dt>
                  <dd className="mono">{source.host?.version ?? "—"}</dd>
                </div>
                {fingerprintValue ? (
                  <div>
                    <dt>{t("host.detail.fingerprint")}</dt>
                    <dd className="host-fact-copyable">
                      <span className="mono">{fingerprintValue}</span>
                      <button
                        type="button"
                        className="host-inline-copy"
                        data-copied={copiedKey === "fingerprint" ? "true" : undefined}
                        aria-label={t("common.copy")}
                        title={t("common.copy")}
                        onClick={() => copyValue("fingerprint", fingerprintValue)}
                      >
                        <Icon name={copiedKey === "fingerprint" ? "check" : "copy"} cls="xs" />
                      </button>
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt>{t("host.detail.hostId")}</dt>
                  <dd className="host-fact-copyable">
                    <span className="mono">{hostIdValue}</span>
                    <button
                      type="button"
                      className="host-inline-copy"
                      data-copied={copiedKey === "hostId" ? "true" : undefined}
                      aria-label={t("host.copyId")}
                      title={t("host.copyId")}
                      onClick={() => copyValue("hostId", hostIdValue)}
                    >
                      <Icon name={copiedKey === "hostId" ? "check" : "copy"} cls="xs" />
                    </button>
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          {/* 6. Danger Zone */}
          {dir ? (
            <div className="set-section host-sheet-sec">
              <div className="sec-h">{t("host.detail.dangerSection")}</div>
              <div className="host-danger-zone">
                <p>{t("host.detail.forgetHint")}</p>
                <button
                  type="button"
                  className="btn sm danger host-forget-btn"
                  disabled={working}
                  onClick={() => {
                    void confirmForgetHost(api, displayName).then((ok) => {
                      if (!ok) return;
                      runForHost(source.key, async () => {
                        await dir.remove(source.key);
                        onClose();
                        const nextSource = sources.find((s) => s.key !== source.key);
                        onSelectHost(nextSource?.key ?? "");
                      });
                    });
                  }}
                >
                  <Icon name="trash" cls="xs" />
                  <span>{t("host.forget")}</span>
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </>
  );
}

// ── Redesigned Host Fleet Cards Section ──────────────────────────────────────

export function HostConnections({
  active: _active,
  sources,
  select,
  initialDetailKey,
  onDetailKeyConsumed,
}: {
  active: HostSourceSummary | undefined;
  sources: HostSourceSummary[];
  select: (key: string) => void;
  initialDetailKey?: string | null | undefined;
  onDetailKeyConsumed?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const peerHosts = useHostTree((s) => s.peerHosts) ?? [];
  const { effectiveLive: localLive } = useLocalHostLive();
  const dir = api.host.directory;
  const remote = api.platform.remoteHosts;
  const peerApi = api.host.client.peerHosts;
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const anchorRef = useRef<HTMLDivElement>(null);

  const [workingHosts, setWorkingHosts] = useState<Set<string>>(() => new Set());
  const [testingPeer, setTestingPeer] = useState<string | null>(null);
  const [recheckingAll, setRecheckingAll] = useState(false);
  const [savingSharing, setSavingSharing] = useState(false);
  const sharing = remote?.aiSharing;
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [, forceRefresh] = useState(0);

  const labels = useHostLabels();
  const remoteSources = useMemo(() => sources.filter((s) => !s.local), [sources]);

  const peerByHostId = useMemo(() => {
    const map = new Map<string, (typeof peerHosts)[number]>();
    for (const p of peerHosts) map.set(p.hostId, p);
    return map;
  }, [peerHosts]);

  const standalonePeers = useMemo(() => {
    if (isRemoteOnly || !peerApi || !localLive) return [];
    const pairedIds = new Set<string>();
    for (const src of remoteSources) {
      pairedIds.add(src.key);
      if (src.host?.id) pairedIds.add(src.host.id);
    }
    return peerHosts.filter((p) => !p.paired && !pairedIds.has(p.hostId));
  }, [isRemoteOnly, localLive, peerApi, peerHosts, remoteSources]);

  // Auto-open Host Detail Sheet when Settings › Host is opened with a target source.key.
  useEffect(() => {
    if (!initialDetailKey) return;
    const match = remoteSources.find((s) => s.key === initialDetailKey);
    if (match) {
      setDetailKey(match.key);
      select(match.key);
      onDetailKeyConsumed?.();
    }
  }, [initialDetailKey, onDetailKeyConsumed, remoteSources, select]);

  const detailSource = detailKey ? (remoteSources.find((s) => s.key === detailKey) ?? null) : null;
  const lastDetailSourceRef = useRef<HostSourceSummary | null>(null);
  if (detailSource) lastDetailSourceRef.current = detailSource;
  const detailPresence = usePresence(Boolean(detailSource), 160);
  const renderedDetailSource = detailSource ?? (detailPresence.mounted ? lastDetailSourceRef.current : null);

  const canManagePeers = !isRemoteOnly && Boolean(peerApi) && localLive;
  if (!dir && !canManagePeers) return null;

  const isWorking = (hostKey: string) => workingHosts.has(hostKey);
  const runForHost = (hostKey: string, action: () => Promise<void>) => {
    if (workingHosts.has(hostKey)) return;
    setError("");
    setWorkingHosts((prev) => new Set(prev).add(hostKey));
    void action()
      .catch((err: unknown) => setError(formatUserError(err, t)))
      .finally(() => {
        setWorkingHosts((prev) => {
          const next = new Set(prev);
          next.delete(hostKey);
          return next;
        });
      });
  };

  const refreshPeers = async () => {
    if (!peerApi || !localLive) return;
    try {
      await peerApi.list();
    } catch {
      // Keep current peer state on transient refresh failure.
    }
  };

  const runTestPeer = async (hostId: string) => {
    if (!peerApi || testingPeer === hostId) return;
    setTestingPeer(hostId);
    try {
      const res = await peerApi.test(hostId);
      if (res.ok) {
        const cap = res.capacity;
        const toastMsg = t("peers.testOkActive", {
          ms: res.latencyMs,
          active: cap?.slots.hostUsed ?? 0,
        });
        api.overlays.toast(toastMsg, { kind: "ok" });
      } else {
        api.overlays.toast(t("peers.testFail", { error: res.error ?? "offline" }), { kind: "err" });
      }
      await refreshPeers();
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setTestingPeer(null);
    }
  };

  const runRecheckAll = async () => {
    if (recheckingAll) return;
    setError("");
    setRecheckingAll(true);
    try {
      if (dir) await dir.recheck(undefined, { reason: "manual" });
      await refreshPeers();
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setRecheckingAll(false);
    }
  };

  const openAdd = () => openPairRemoteHostDialog(api, { onPaired: select });

  const openAddDispatchPeer = () => {
    if (!peerApi) return;
    api.overlays.dialog(
      (close) => (
        <AddPeerWizardBody
          close={close}
          onAdded={() => {
            void refreshPeers();
          }}
        />
      ),
      { title: t("peers.wizard.title"), cls: "wiz" },
    );
  };

  const storageStatus = remote?.storageStatus?.();
  const showFallbackPill =
    api.platform.kind === "mobile" && storageStatus?.backend === "localStorage" && !storageStatus.error;
  const showWebStoragePill = api.platform.kind === "web" && isRemoteOnly;

  const sheetHost =
    renderedDetailSource && detailPresence.mounted && typeof document !== "undefined"
      ? (anchorRef.current?.closest(".set-stage") ?? document.body)
      : null;

  const hasAnyRemoteEntry = remoteSources.length > 0 || standalonePeers.length > 0;

  return (
    <div ref={anchorRef} className="host-fleet-anchor">
      <SetSection
        setting="host.connections"
        title={t("host.connections")}
        {...(!isRemoteOnly ? { tip: t("host.connectionsLead") } : {})}
        actions={
          <div className="host-action-row">
            {hasAnyRemoteEntry ? (
              <button
                type="button"
                className="btn sm ghost"
                disabled={recheckingAll}
                aria-busy={recheckingAll || undefined}
                onClick={() => void runRecheckAll()}
              >
                {recheckingAll ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                <span>{t("host.recheckAll")}</span>
              </button>
            ) : null}
            {remote ? (
              <button type="button" className="btn sm primary" onClick={openAdd}>
                <Icon name={api.platform.device?.scanQrCode ? "camera" : "plus"} cls="xs" />
                <span>{t(isRemoteOnly ? "mob.addHost" : "host.connectRemote")}</span>
              </button>
            ) : null}
          </div>
        }
      >
        {remote ? <StorageCorruptedNotice remote={remote} onReset={() => forceRefresh((n) => n + 1)} /> : null}

        {showFallbackPill ? (
          <div className="host-fallback-pill" role="status">
            <Icon name="info" cls="xs" />
            <span>{t("host.pair.storageFallbackNote")}</span>
          </div>
        ) : showWebStoragePill ? (
          <div className="host-fallback-pill" role="status">
            <Icon name="info" cls="xs" />
            <span>{t("host.webStorageNote")}</span>
          </div>
        ) : null}

        {hasAnyRemoteEntry ? (
          <div className="host-fleet-list">
            {remoteSources.map((source) => {
              const badge = hostStatusBadge(source, t);
              const rowWorking = isWorking(source.key);
              const displayName = labels.name(source);
              const hasAlias = Boolean(source.alias?.trim() && source.name && source.alias.trim() !== source.name);
              const matchedPeer = peerByHostId.get(source.host?.id ?? source.key) ?? peerByHostId.get(source.key);
              const canDispatch = Boolean(source.capabilities?.includes("dispatch") || matchedPeer);

              const openDetail = () => {
                triggerHaptic(api.platform, api.ui, "selection");
                select(source.key);
                setDetailKey(source.key);
              };

              return (
                <article
                  key={source.key}
                  className="host-fleet-card"
                  data-conn={badge.dot}
                  data-selected={detailKey === source.key ? "true" : undefined}
                >
                  <button
                    type="button"
                    className="host-fleet-main"
                    aria-label={t("host.detail.open", { name: displayName })}
                    onClick={openDetail}
                  >
                    <span className="host-fleet-tile" aria-hidden="true">
                      <Icon name="server" cls="sm" />
                      <span className="host-chip-dot host-tile-dot" data-conn={badge.dot} />
                    </span>
                    <span className="host-fleet-copy">
                      <span className="host-fleet-head">
                        <b className="ell">{displayName}</b>
                        <span className={`set-status ${badge.tone}`}>{badge.label}</span>
                        {(() => {
                          const fleetPath =
                            source.enabled && source.connection === "live" ? connectionPath(source) : null;
                          return fleetPath ? (
                            <span className="host-chip-route" data-route={fleetPath}>
                              {t(`host.path.${fleetPath}`)}
                            </span>
                          ) : null;
                        })()}
                        {!isRemoteOnly ? <span className="host-role-tag">{t("host.roleWorkbench")}</span> : null}
                        {!isRemoteOnly && canDispatch ? (
                          <span className="host-role-tag is-dispatch">{t("host.roleDispatch")}</span>
                        ) : null}
                      </span>
                      {hasAlias ? <span className="host-fleet-orig ell">{source.name}</span> : null}
                    </span>
                  </button>

                  <div className="host-fleet-actions">
                    {matchedPeer && peerApi && localLive && source.enabled ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={testingPeer === matchedPeer.hostId}
                        onClick={() => void runTestPeer(matchedPeer.hostId)}
                      >
                        {t(testingPeer === matchedPeer.hostId ? "peers.testing" : "peers.test")}
                      </button>
                    ) : null}
                    {source.connection === "unauthorized" && remote ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={rowWorking}
                        onClick={() =>
                          openPairRemoteHostDialog(api, {
                            repairHostKey: source.key,
                            repairHostName: displayName,
                            onPaired: select,
                          })
                        }
                      >
                        <Icon name="key" cls="xs" />
                        <span>{t("host.repairShort")}</span>
                      </button>
                    ) : !source.enabled ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={rowWorking}
                        aria-busy={rowWorking || undefined}
                        onClick={() => runForHost(source.key, async () => dir?.connect(source.key, true))}
                      >
                        {rowWorking ? <span className="spin" aria-hidden="true" /> : null}
                        <span>{t("host.connect")}</span>
                      </button>
                    ) : source.connection !== "live" ? (
                      <button
                        type="button"
                        className="btn xs"
                        disabled={rowWorking}
                        aria-busy={rowWorking || undefined}
                        onClick={() =>
                          runForHost(source.key, async () => dir?.recheck(source.key, { reason: "manual" }))
                        }
                      >
                        {rowWorking ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
                        <span>{t("common.retry")}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={rowWorking}
                        aria-busy={rowWorking || undefined}
                        onClick={() => runForHost(source.key, async () => dir?.connect(source.key, false))}
                      >
                        {rowWorking ? <span className="spin" aria-hidden="true" /> : null}
                        <span>{t("host.disconnect")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="ibtn sm host-fleet-chev"
                      aria-label={t("host.detail.open", { name: displayName })}
                      onClick={openDetail}
                    >
                      <Icon name="chev" cls="sm" />
                    </button>
                  </div>
                </article>
              );
            })}

            {standalonePeers.map((peer) => {
              const online = peer.enabled && peer.connection === "live";
              const tone = !peer.enabled ? "" : online ? "ok" : "att";
              const dot = !peer.enabled ? "offline" : online ? "live" : "reconnecting";
              const activitySub = peer.capacity
                ? `${t("plans.capacityActive", { used: peer.capacity.slots.hostUsed })} · ${peer.capacity.platform.os}/${peer.capacity.platform.arch}`
                : (peer.error ?? peer.activeRoute ?? peer.paths.join(", "));
              return (
                <article key={`peer:${peer.hostId}`} className="host-fleet-card" data-conn={dot}>
                  <div className="host-fleet-main is-static">
                    <span className="host-fleet-tile" aria-hidden="true">
                      <Icon name="server" cls="sm" />
                      <span className="host-chip-dot host-tile-dot" data-conn={dot} />
                    </span>
                    <span className="host-fleet-copy">
                      <span className="host-fleet-head">
                        <b className="ell">{peer.alias || peer.name}</b>
                        <span className={`set-status ${tone}`}>
                          {!peer.enabled ? t("peers.disable") : online ? t("conn.live") : t("conn.reconnecting")}
                        </span>
                        <span className="host-role-tag is-dispatch">{t("host.roleDispatchOnly")}</span>
                      </span>
                      {peer.alias && peer.alias !== peer.name ? (
                        <span className="host-fleet-orig ell">{peer.name}</span>
                      ) : null}
                      {activitySub ? (
                        <span className="host-fleet-meta">
                          <span className="host-fleet-ws ell">{activitySub}</span>
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <div className="host-fleet-actions">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={testingPeer === peer.hostId}
                      onClick={() => void runTestPeer(peer.hostId)}
                    >
                      {t(testingPeer === peer.hostId ? "peers.testing" : "peers.test")}
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() =>
                        void peerApi
                          ?.setEnabled(peer.hostId, !peer.enabled)
                          .then(() => refreshPeers())
                          .catch((err) => setError(formatUserError(err, t)))
                      }
                    >
                      {t(peer.enabled ? "peers.disable" : "peers.enable")}
                    </button>
                    <button
                      type="button"
                      className="btn xs danger"
                      onClick={() => {
                        void api.overlays
                          .confirm({
                            title: t("peers.remove"),
                            body: t("peers.removeBody", { name: peer.name }),
                            ok: t("peers.remove"),
                            danger: true,
                          })
                          .then(async (ok) => {
                            if (!ok || !peerApi) return;
                            try {
                              await peerApi.remove(peer.hostId);
                              await refreshPeers();
                            } catch (err) {
                              setError(formatUserError(err, t));
                            }
                          });
                      }}
                    >
                      {t("common.delete")}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        ) : (
          <div className="set-empty-card">{t(remote ? "host.noRemote" : "peers.empty")}</div>
        )}

        {sharing ? (
          <WizardToggleRow
            title={t("mobile.aiConsent.title")}
            description={t("mobile.aiConsent.body")}
            checked={sharing.decision() === true}
            disabled={savingSharing}
            onChange={(enabled) => {
              setError("");
              setSavingSharing(true);
              void sharing
                .setEnabled(enabled)
                .catch((err: unknown) => setError(formatUserError(err, t)))
                .finally(() => setSavingSharing(false));
            }}
          />
        ) : null}

        {!isRemoteOnly && peerApi && localLive ? (
          <div className="host-fleet-foot">
            <span className="set-sub">{t("host.peerSummaryHint")}</span>
            <button type="button" className="btn xs ghost" onClick={openAddDispatchPeer}>
              <Icon name="plus" cls="xs" />
              <span>{t("host.addDispatchOnlyPeer")}</span>
            </button>
          </div>
        ) : null}

        {error ? (
          <div className="set-note err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </SetSection>

      {renderedDetailSource && detailPresence.mounted && sheetHost
        ? createPortal(
            <HostDetailSheet
              source={renderedDetailSource}
              sources={sources}
              open={Boolean(detailSource)}
              closing={detailPresence.state === "closing"}
              working={isWorking(renderedDetailSource.key)}
              runForHost={runForHost}
              onSelectHost={select}
              onClose={() => setDetailKey(null)}
            />,
            sheetHost,
          )
        : null}
    </div>
  );
}

// ── Host-Side Device Invitation Wizard (Access Scope + Presets + Adaptive Routes + 1-Click Relay) ──

type InviteTargetKind = "phone" | "desktop" | "guest";

function InviteBody({ close, initialTarget = "phone" }: { close: () => void; initialTarget?: InviteTargetKind }) {
  const api = useShell();
  const t = useT();
  const id = useId();
  const customOriginId = useId();
  const relayUrlId = useId();
  const relayEnrollId = useId();
  const relayRegId = useId();
  const relayAccessId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const workspaces = useHostTree((s) => s.workspaces);
  const [step, setStep] = useState(0);
  const [highest, setHighest] = useState(0);
  const [target, setTarget] = useState<InviteTargetKind>(initialTarget);
  const [scopeMode, setScopeMode] = useState<DeviceAccessScope>(() =>
    initialTarget === "guest" ? "all_workspaces" : "full",
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>(() =>
    initialTarget === "desktop"
      ? [...INVITE_PRESET_CAPS.coding]
      : initialTarget === "guest"
        ? [...INVITE_PRESET_CAPS.monitor]
        : [...PHONE_FULL_WITH_ADMIN],
  );
  const [narrowDispatch, setNarrowDispatch] = useState(false);
  const [dispatchWorkspaceIds, setDispatchWorkspaceIds] = useState<string[]>([]);
  const [capsTouched, setCapsTouched] = useState(false);
  const [capsExpanded, setCapsExpanded] = useState(false);
  const [routesExpanded, setRoutesExpanded] = useState(false);
  const [includeRelay, setIncludeRelay] = useState(true);
  const [allowCrossNetwork, setAllowCrossNetwork] = useState(true);
  const [loadingRoutes, setLoadingRoutes] = useState(Boolean(api.host.client.getRemoteAccess));
  const [remoteStatus, setRemoteStatus] = useState<RemoteAccessStatus | null>(() => peekRemoteAccessStatus(api.host));
  const [enablingLan, setEnablingLan] = useState(false);
  const [enablingTs, setEnablingTs] = useState(false);
  const [relaySetupOpen, setRelaySetupOpen] = useState(false);
  const [relayUrlDraft, setRelayUrlDraft] = useState("");
  const [relayEnrollDraft, setRelayEnrollDraft] = useState("");
  const [relayStaticMode, setRelayStaticMode] = useState(() => !api.host.client.provisionRelay);
  const [relayManualTokens, setRelayManualTokens] = useState(false);
  const [relayAutoPair, setRelayAutoPair] = useState<{ registrationToken: string; accessToken: string }>(() =>
    generateRelayTokenPair(),
  );
  const [relayRegDraft, setRelayRegDraft] = useState("");
  const [relayAccessDraft, setRelayAccessDraft] = useState("");
  const [savingRelay, setSavingRelay] = useState(false);
  const [relaySetupError, setRelaySetupError] = useState("");
  const [relaySavedSnippet, setRelaySavedSnippet] = useState<{
    hostId: string;
    relayUrl: string;
    json: string;
  } | null>(null);
  const [customOrigins, setCustomOrigins] = useState<string[]>([]);
  const [customOpen, setCustomOpen] = useState(false);
  const [customOriginInput, setCustomOriginInput] = useState("");
  const [invite, setInvite] = useState<HostInvitation>();
  const [qrMode, setQrMode] = useState<"universal" | "app">("universal");
  const [copiedKind, setCopiedKind] = useState<
    "shortCode" | "token" | "deepLink" | "webLink" | "relayJson" | "relayHostId" | null
  >(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relaySetupRef = useRef<HTMLDivElement | null>(null);
  const relayUrlInputRef = useRef<HTMLInputElement | null>(null);
  const customOriginBoxRef = useRef<HTMLDivElement | null>(null);
  const customOriginInputRef = useRef<HTMLInputElement | null>(null);
  const access = api.host.client.deviceAccess;

  // Reset modal body scroll position when advancing between Step 1 and Step 2 so WizardRail is never clipped.
  useLayoutEffect(() => {
    void step;
    const scroller = formRef.current?.closest<HTMLElement>(".dlg-b");
    if (scroller) scroller.scrollTop = 0;
  }, [step]);
  const owned = useMemo(
    () => workspaces.filter((workspace) => !workspace.archived && (api.host.isLocalWorkspace?.(workspace.id) ?? true)),
    [api.host, workspaces],
  );
  const dispatchTargets = owned.filter(
    (workspace) => scopeMode !== "selected_workspaces" || selected.includes(workspace.id),
  );
  const steps = useMemo(
    () => [
      { id: "perms", label: t("host.invite.stepPerms") },
      { id: "share", label: t("host.invite.stepShare") },
    ],
    [t],
  );

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const getRemoteAccess = api.host.client.getRemoteAccess;
    if (!getRemoteAccess) return;
    const ac = new AbortController();
    void getRemoteAccess(ac.signal)
      .then((next) => {
        if (ac.signal.aborted) return;
        primeRemoteAccessStatus(api.host, next);
        setRemoteStatus(next);
      })
      .catch(() => {
        // Optional route metadata; Host still validates on issue.
        if (!ac.signal.aborted) setRemoteStatus(null);
      })
      .finally(() => {
        if (!ac.signal.aborted) setLoadingRoutes(false);
      });
    return () => ac.abort();
  }, [api.host]);

  useEffect(() => {
    if (!invite) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [invite]);

  const lanHostLoopback = (host: string) => {
    const h = host.trim().toLowerCase();
    return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
  };
  const lanActive = remoteStatus
    ? (remoteStatus.lan.lanActive ?? !lanHostLoopback(remoteStatus.lan.listenHost))
    : false;

  const { lanOrigins, tailscaleOrigins } = useMemo(() => {
    if (!remoteStatus) return { lanOrigins: [] as string[], tailscaleOrigins: [] as string[] };
    const lanList: string[] = [];
    const tsList: string[] = [];
    const seen = new Set<string>();
    const classifyAndPush = (raw: string | null | undefined, forcedKind?: "lan" | "tailscale") => {
      const clean = raw?.trim().replace(/\/+$/, "");
      if (!clean || seen.has(clean)) return;
      let hostname = "";
      try {
        hostname = new URL(clean).hostname.toLowerCase();
      } catch {
        return;
      }
      if (
        hostname.startsWith("198.18.") ||
        hostname.startsWith("198.19.") ||
        hostname.startsWith("169.254.") ||
        hostname.startsWith("0.")
      ) {
        return;
      }
      const isTsHost = hostname.endsWith(".ts.net") || /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(hostname);
      const kind: "lan" | "tailscale" = forcedKind ?? (isTsHost ? "tailscale" : "lan");
      if (!HostRoute.safeParse({ kind, origin: clean }).success) return;
      seen.add(clean);
      if (kind === "tailscale") tsList.push(clean);
      else lanList.push(clean);
    };
    classifyAndPush(remoteStatus.config.lanOrigin, "lan");
    classifyAndPush(remoteStatus.config.tailscaleOrigin, "tailscale");
    if (remoteStatus.config.lanEnabled && lanActive) {
      for (const u of remoteStatus.lan.suggestedHttpUrls) classifyAndPush(u);
    }
    return { lanOrigins: lanList.slice(0, 3), tailscaleOrigins: tsList.slice(0, 2) };
  }, [lanActive, remoteStatus]);

  const normalizedCustomOrigin = customOriginInput.trim().replace(/\/+$/, "");
  const customOriginValid = normalizedCustomOrigin
    ? HostRoute.safeParse({ kind: "lan", origin: normalizedCustomOrigin }).success
    : false;
  const relayConfigured = Boolean(remoteStatus?.config.relayConfigured);
  const relayState = remoteStatus?.relay?.state ?? (relayConfigured ? "connecting" : "off");
  const relayErrorText = remoteStatus?.relay?.error ? formatRelayRuntimeError(remoteStatus.relay.error, t) : null;
  const relayHostLabel = remoteStatus?.config.relayUrl ? safeRouteOrigin(remoteStatus.config.relayUrl) : null;
  const relayLocked = Boolean(remoteStatus?.envLocked.relay);
  const canAutoProvisionRelay = Boolean(api.host.client.provisionRelay);
  const tsDiscovery = remoteStatus?.tailscale ?? null;
  const canEnableTailscale = Boolean(
    tailscaleOrigins.length === 0 &&
      tsDiscovery?.running &&
      tsDiscovery.suggestedOrigin &&
      !remoteStatus?.envLocked.tailscaleOrigin &&
      api.host.client.updateRemoteAccess,
  );
  const canEnableTailscaleServe = Boolean(
    tailscaleOrigins.length === 0 &&
      tsDiscovery?.running &&
      tsDiscovery.dnsName &&
      !tsDiscovery.httpsServeActive &&
      !remoteStatus?.envLocked.tailscaleOrigin &&
      api.host.client.enableTailscaleServe,
  );
  const tailscaleNeedsServe = Boolean(
    tailscaleOrigins.length === 0 && tsDiscovery?.running && tsDiscovery.dnsName && !tsDiscovery.httpsServeActive,
  );

  const offerDefaultRelay = target === "phone" && canOfferDefaultRelay(api.host, remoteStatus);
  const setupOnSubmit = offerDefaultRelay && allowCrossNetwork && !relaySetupOpen;

  // Live-poll Relay status while transitioning so 1-click setup reflects Connected immediately.
  const pollRouteStatus = relayConfigured && relayState === "connecting";
  useEffect(() => {
    const getRemoteAccess = api.host.client.getRemoteAccess;
    if (!getRemoteAccess || step !== 1 || !pollRouteStatus) return;
    const ac = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      timer = setTimeout(() => {
        timer = null;
        if (ac.signal.aborted) return;
        void getRemoteAccess(ac.signal)
          .then((next) => {
            if (ac.signal.aborted) return;
            primeRemoteAccessStatus(api.host, next);
            setRemoteStatus(next);
            if (next.relay?.state === "connecting") schedule();
          })
          .catch(() => {
            if (!ac.signal.aborted) schedule();
          });
      }, 1200);
    };
    schedule();
    return () => {
      if (timer !== null) clearTimeout(timer);
      ac.abort();
    };
  }, [api.host, pollRouteStatus, step]);

  // Smoothly bring the inline Relay setup / routes.json snippet into view when opened or saved.
  useEffect(() => {
    if (!relaySetupOpen) return;
    const raf = requestAnimationFrame(() => {
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const el = relaySetupRef.current;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "end" });
      }
      if (!relaySavedSnippet) {
        relayUrlInputRef.current?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [relaySetupOpen, relaySavedSnippet]);

  useEffect(() => {
    if (!customOpen) return;
    const raf = requestAnimationFrame(() => {
      const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      const el = customOriginBoxRef.current;
      if (el && typeof el.scrollIntoView === "function") {
        el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "end" });
      }
      customOriginInputRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(raf);
  }, [customOpen]);

  const retryRelay = includeRelay && relayConfigured && remoteStatus !== null && !hasRelayRoute(remoteStatus);
  const effectiveRelayEnabled = relayConfigured && includeRelay && !retryRelay;
  const activeRouteCount =
    lanOrigins.length + tailscaleOrigins.length + customOrigins.length + (effectiveRelayEnabled ? 1 : 0);
  const noUsableRoutes = remoteStatus !== null && activeRouteCount === 0 && !setupOnSubmit;
  const cannotIssue =
    busy ||
    loadingRoutes ||
    enablingLan ||
    enablingTs ||
    savingRelay ||
    (noUsableRoutes && !customOriginValid && !retryRelay);

  const enableLanDirect = async () => {
    const updateRemoteAccess = api.host.client.updateRemoteAccess;
    if (!updateRemoteAccess || enablingLan) return;
    setEnablingLan(true);
    setRoutesExpanded(true);
    setError("");
    try {
      const next = await updateRemoteAccess({ lanEnabled: true });
      primeRemoteAccessStatus(api.host, next);
      setRemoteStatus(next);
      const nextLanActive = next.lan.lanActive ?? !lanHostLoopback(next.lan.listenHost);
      if (!next.config.lanOrigin && (!nextLanActive || next.lan.lanIps.length === 0)) {
        setError(t("host.invite.lanNoInterface"));
      } else {
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t("remoteAccess.saved"), { kind: "ok" });
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setEnablingLan(false);
    }
  };

  const enableTailscaleDirect = async () => {
    const updateRemoteAccess = api.host.client.updateRemoteAccess;
    const enableServe = api.host.client.enableTailscaleServe;
    const suggested = tsDiscovery?.suggestedOrigin;
    if (enablingTs) return;
    if (suggested && updateRemoteAccess) {
      setEnablingTs(true);
      setRoutesExpanded(true);
      setError("");
      try {
        const next = await updateRemoteAccess({ tailscaleOrigin: suggested });
        primeRemoteAccessStatus(api.host, next);
        setRemoteStatus(next);
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t("remoteAccess.saved"), { kind: "ok" });
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setEnablingTs(false);
      }
      return;
    }
    if (enableServe && tailscaleNeedsServe) {
      setEnablingTs(true);
      setRoutesExpanded(true);
      setError("");
      try {
        const next = await enableServe();
        primeRemoteAccessStatus(api.host, next);
        setRemoteStatus(next);
        triggerHaptic(api.platform, api.ui, "success");
        api.overlays.toast(t("remoteAccess.tailscaleServeEnabledToast"), { kind: "ok" });
      } catch (err) {
        setError(formatUserError(err, t));
      } finally {
        setEnablingTs(false);
      }
    }
  };

  const openRelaySetup = () => {
    setRelayUrlDraft((prev) => prev || remoteStatus?.config.relayUrl || "");
    setRelayEnrollDraft("");
    setRelayStaticMode(!api.host.client.provisionRelay);
    setRelayAutoPair(generateRelayTokenPair());
    setRelayManualTokens(false);
    setRelayRegDraft("");
    setRelayAccessDraft("");
    setRelaySetupError("");
    setRelaySavedSnippet(null);
    setRelaySetupOpen(true);
    if (error) setError("");
  };

  const autoProvisionInlineRelay = async (mode: "official" | "self_hosted") => {
    const provisionRelay = api.host.client.provisionRelay;
    if (!provisionRelay || savingRelay) return;
    if (mode === "self_hosted" && !relayUrlValid) {
      setRelaySetupError(t("host.invite.relaySetupUrlInvalid"));
      return;
    }
    setSavingRelay(true);
    setRelaySetupError("");
    setError("");
    try {
      const next = await provisionRelay({
        relayMode: mode,
        ...(mode === "self_hosted" ? { relayUrl: trimmedRelayUrl } : {}),
        ...(relayEnrollDraft.trim() ? { enrollmentKey: relayEnrollDraft.trim() } : {}),
      });
      primeRemoteAccessStatus(api.host, next);
      setRemoteStatus(next);
      setIncludeRelay(true);
      setRelaySavedSnippet(null);
      setRelaySetupOpen(false);
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.relayProvisionSuccess"), { kind: "ok" });
    } catch (err) {
      setRelaySetupError(formatUserError(err, t));
    } finally {
      setSavingRelay(false);
    }
  };

  const trimmedRelayUrl = relayUrlDraft.trim().replace(/\/+$/, "");
  const relayUrlValid = isValidRelayEndpointUrl(trimmedRelayUrl);
  const relayManualReg = relayRegDraft.trim();
  const relayManualAcc = relayAccessDraft.trim();
  const relayManualValid =
    !relayManualTokens ||
    (isValidRelayToken(relayManualReg) && isValidRelayToken(relayManualAcc) && relayManualReg !== relayManualAcc);

  const saveInlineRelaySetup = async () => {
    const updateRemoteAccess = api.host.client.updateRemoteAccess;
    if (!updateRemoteAccess || savingRelay) return;
    if (!relayUrlValid) {
      setRelaySetupError(t("host.invite.relaySetupUrlInvalid"));
      return;
    }
    if (!relayManualValid) {
      setRelaySetupError(t("remoteAccess.relayTokenFormatError"));
      return;
    }
    const regToken = relayManualTokens ? relayManualReg : relayAutoPair.registrationToken;
    const accToken = relayManualTokens ? relayManualAcc : relayAutoPair.accessToken;
    setSavingRelay(true);
    setRelaySetupError("");
    setError("");
    try {
      const next = await updateRemoteAccess({
        relayMode: "self_hosted",
        relayUrl: trimmedRelayUrl,
        relayRegistrationToken: regToken,
        relayAccessToken: accToken,
      });
      primeRemoteAccessStatus(api.host, next);
      setRemoteStatus(next);
      setIncludeRelay(true);
      const hostId = next.relay?.hostId || api.host.getState().host?.id || "host";
      setRelaySavedSnippet({
        hostId,
        relayUrl: trimmedRelayUrl,
        json: buildRelayRoutesJson(hostId, regToken, accToken),
      });
      triggerHaptic(api.platform, api.ui, "success");
      api.overlays.toast(t("remoteAccess.saved"), { kind: "ok" });
    } catch (err) {
      setRelaySetupError(formatUserError(err, t));
    } finally {
      setSavingRelay(false);
    }
  };

  const addCustomOrigin = () => {
    if (!customOriginValid) return;
    setCustomOrigins((prev) => (prev.includes(normalizedCustomOrigin) ? prev : [...prev, normalizedCustomOrigin]));
    setCustomOriginInput("");
    setCustomOpen(false);
    if (error) setError("");
  };

  const removeCustomOrigin = (origin: string) => {
    setCustomOrigins((prev) => prev.filter((item) => item !== origin));
  };

  const openRemoteAccessSettings = () => {
    close();
    api.ui.setState({ settings: "host" });
  };

  const link = invite ? encodeHostInvitation(invite) : undefined;
  const deepLink = invite ? encodeHostInvitationDeepLink(invite) : undefined;
  const webInviteBase = remoteStatus?.relay?.webAppUrl ?? null;
  const webInviteLink = useMemo(() => {
    if (!invite || !webInviteBase) return undefined;
    if (!invite.routes.some((route) => route.kind === "relay")) return undefined;
    try {
      return encodeHostInvitationWebLink(invite, webInviteBase);
    } catch {
      return undefined;
    }
  }, [invite, webInviteBase]);
  const allOwnedSelected = owned.length > 0 && owned.every((workspace) => selected.includes(workspace.id));
  const activePreset = detectInvitePreset(capabilities, scopeMode);

  const selectScope = (nextScope: DeviceAccessScope) => {
    setScopeMode(nextScope);
    if (nextScope === "full") {
      if (!capsTouched) {
        setCapabilities([...PHONE_FULL_WITH_ADMIN]);
      }
    } else {
      setCapabilities((prev) =>
        !capsTouched ? [...INVITE_PRESET_CAPS.coding] : prev.filter((item) => item !== "admin"),
      );
    }
    if (error) setError("");
  };

  const toggleWorkspace = (workspaceId: string) => {
    setSelected((prev) =>
      prev.includes(workspaceId) ? prev.filter((item) => item !== workspaceId) : [...prev, workspaceId],
    );
    if (error) setError("");
  };

  const toggleAllWorkspaces = () => {
    setSelected(allOwnedSelected ? [] : owned.map((workspace) => workspace.id));
    if (error) setError("");
  };

  const toggleCapability = (cap: DeviceCapability, next: boolean) => {
    if (cap === "read" || (cap === "admin" && scopeMode !== "full")) return;
    setCapsTouched(true);
    setCapabilities((prev) =>
      next ? (prev.includes(cap) ? prev : [...prev, cap]) : prev.filter((item) => item !== cap),
    );
    if (error) setError("");
  };

  const applyTargetDevice = (nextTarget: InviteTargetKind) => {
    setTarget(nextTarget);
    setCapsTouched(true);
    if (nextTarget === "phone") {
      setScopeMode("full");
      setCapabilities([...PHONE_FULL_WITH_ADMIN]);
    } else if (nextTarget === "desktop") {
      setScopeMode("full");
      setCapabilities([...INVITE_PRESET_CAPS.coding]);
    } else {
      setScopeMode("all_workspaces");
      setCapabilities([...INVITE_PRESET_CAPS.monitor]);
    }
    if (error) setError("");
  };

  const upgradeToFullForAdmin = () => {
    setScopeMode("full");
    setCapsTouched(true);
    setCapabilities((prev) => (prev.includes("admin") ? prev : [...prev, "admin"]));
    if (error) setError("");
  };

  const issueInvite = async () => {
    if (cannotIssue || !access) return;
    if (scopeMode === "selected_workspaces" && !selected.length) {
      setError(t("host.noScope"));
      return;
    }
    if (customOriginInput.trim() && !customOriginValid) {
      setError(t("host.invite.customAddressInvalid"));
      return;
    }
    const extraOrigins = [...customOrigins];
    if (customOriginValid && !extraOrigins.includes(normalizedCustomOrigin)) {
      extraOrigins.push(normalizedCustomOrigin);
    }
    setBusy(true);
    setError("");
    setCopiedKind(null);
    try {
      const client = api.host.client;
      if (setupOnSubmit || retryRelay) {
        // Check the saved route on retry. Registering again would conflict with the saved choice.
        const next = retryRelay
          ? await client.getRemoteAccess?.()
          : await client.provisionRelay?.({ relayMode: "official", onlyIfPending: true });
        if (next) {
          primeRemoteAccessStatus(api.host, next);
          setRemoteStatus(next);
        }
        const sameRoute = retryRelay
          ? next?.config.relayMode === remoteStatus?.config.relayMode &&
            next?.config.relayUrl === remoteStatus?.config.relayUrl
          : next?.config.relayMode === "official";
        if (!next || !sameRoute || !hasRelayRoute(next)) {
          setError(
            next?.relay?.error ? formatRelayRuntimeError(next.relay.error, t) : t("remoteAccess.relayStatusError"),
          );
          setRoutesExpanded(true);
          return;
        }
      } else if (offerDefaultRelay && !allowCrossNetwork && client.updateRemoteAccess) {
        const next = await client.updateRemoteAccess({ declineRelaySetup: true });
        primeRemoteAccessStatus(api.host, next);
        setRemoteStatus(next);
      }
      const effectiveCapabilities = scopeMode === "full" ? capabilities : capabilities.filter((cap) => cap !== "admin");
      const narrowedIds =
        effectiveCapabilities.includes("dispatch") && narrowDispatch
          ? dispatchWorkspaceIds.filter((id) => dispatchTargets.some((workspace) => workspace.id === id))
          : [];
      const created = await access.invite({
        scope: scopeMode,
        workspaceIds: scopeMode === "selected_workspaces" ? selected : [],
        capabilities: effectiveCapabilities,
        ...(narrowedIds.length ? { agentDispatchWorkspaceIds: narrowedIds } : {}),
        relay: effectiveRelayEnabled || setupOnSubmit || retryRelay,
        ...(extraOrigins.length ? { extraOrigins } : {}),
      });
      setInvite(created);
      setNow(Date.now());
      setStep(1);
      setHighest(1);
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !access) return;
    if (step === 0) {
      await issueInvite();
    }
  }

  const flashCopied = (kind: "shortCode" | "token" | "deepLink" | "webLink" | "relayJson" | "relayHostId") => {
    setCopiedKind(kind);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedKind(null), 1800);
  };

  const copyText = (
    value: string | undefined,
    kind: "shortCode" | "token" | "deepLink" | "webLink" | "relayJson" | "relayHostId",
    toastKey:
      | "host.invite.shortCodeCopied"
      | "host.linkCopied"
      | "host.invite.deepLinkCopied"
      | "host.invite.webLinkCopied"
      | "host.invite.relaySetupJsonCopied"
      | "remoteAccess.relayHostIdCopied",
  ) => {
    if (!value) return;
    void writeClipboardText(value).then((ok) => {
      if (ok) {
        setError("");
        flashCopied(kind);
        triggerHaptic(api.platform, api.ui, "selection");
        api.overlays.toast(t(toastKey), { kind: "ok" });
      } else {
        setError(t("host.invite.copyFailed"));
      }
    });
  };

  const copyShortCode = () => copyText(invite?.shortCode, "shortCode", "host.invite.shortCodeCopied");
  const copyInviteToken = () => copyText(link, "token", "host.linkCopied");
  const copyDeepLink = () => copyText(deepLink, "deepLink", "host.invite.deepLinkCopied");
  const copyWebLink = () => copyText(webInviteLink, "webLink", "host.invite.webLinkCopied");

  const nativeShare =
    api.platform.device?.share ??
    (typeof navigator !== "undefined" && typeof navigator.share === "function"
      ? (data: { title?: string; text?: string; url?: string }) => navigator.share(data)
      : undefined);

  const shareInvite = () => {
    if (!nativeShare || !deepLink) return;
    void nativeShare({
      title: t("host.invite.shareTitle"),
      ...(link ? { text: link } : {}),
      url: deepLink,
    }).catch(() => {
      // User cancelled OS share sheet
    });
  };

  const remainingMs = invite ? Math.max(0, invite.expiresAt - now) : 0;
  const inviteExpired = Boolean(invite && remainingMs <= 0);
  const scopeSummary =
    scopeMode === "full"
      ? t("host.fullAccess")
      : scopeMode === "all_workspaces"
        ? t("host.allWorkspaces")
        : selected.map((wsId) => owned.find((w) => w.id === wsId)?.name ?? wsId).join(" · ");

  const inviteRouteKinds = invite ? [...new Set(invite.routes.map((route) => route.kind))] : [];
  const inviteAdaptiveFact =
    invite && inviteRouteKinds.length > 1
      ? t("host.invite.adaptiveSummaryFact", {
          paths: inviteRouteKinds.map((kind) => t(`host.path.${kind}`)).join(" → "),
        })
      : null;
  const inviteEndpointsSummary = invite
    ? invite.routes
        .map((route) =>
          route.kind === "relay" && inviteRouteKinds.length === 1
            ? `${t("host.invite.routeChipRelay")} (${safeRouteOrigin(route.origin)})`
            : safeRouteOrigin(route.origin),
        )
        .join(" · ")
    : "";

  const relayStatusPill = !relayConfigured ? (
    <span className="set-status">{t("host.invite.routeOff")}</span>
  ) : relayState === "connected" ? (
    <span className="set-status ok">{t("remoteAccess.relayStatusConnected")}</span>
  ) : relayState === "error" ? (
    <span className="set-status err">{t("remoteAccess.relayStatusError")}</span>
  ) : (
    <span className="set-status att">{t("remoteAccess.relayStatusConnecting")}</span>
  );

  const readyRouteLabels = [
    lanOrigins.length > 0 ? t("host.invite.routeChipLan") : null,
    tailscaleOrigins.length > 0 ? t("host.invite.routeChipTailscale") : null,
    effectiveRelayEnabled ? t("host.invite.routeChipRelay") : null,
    customOrigins.length > 0 ? t("host.invite.customAddress") : null,
  ].filter(Boolean) as string[];
  const showFullRouteLadder =
    routesExpanded ||
    retryRelay ||
    noUsableRoutes ||
    (!loadingRoutes && remoteStatus === null) ||
    relaySetupOpen ||
    customOpen;

  const directInviteAddresses = invite
    ? invite.routes.filter((r) => r.kind !== "relay").map((r) => safeRouteOrigin(r.origin))
    : [];

  return (
    <form ref={formRef} className="wiz-form" onSubmit={(event) => void submit(event)}>
      <WizardRail
        steps={steps}
        current={step}
        highest={highest}
        disabled={busy || !!invite}
        onSelect={(index) => {
          if (invite) return;
          setError("");
          setStep(index);
        }}
      />

      {step === 0 ? (
        <WizardStep stepKey="perms">
          <WizardHead
            title={t("host.invite.stepPermsTitle")}
            sub={t("host.invite.stepPermsSub")}
            badge={
              scopeMode === "full"
                ? t("host.fullAccess")
                : scopeMode === "all_workspaces"
                  ? t("host.allWorkspaces")
                  : selected.length > 0
                    ? t("wizard.selectedCount", { n: selected.length })
                    : undefined
            }
          />

          <div className="field">
            <span className="lbl">{t("host.invite.targetTitle")}</span>
            <WizardOptionGroup mode="radio" layout="stack" label={t("host.invite.targetTitle")}>
              <WizardOptionCard
                compact
                icon="phone"
                title={t("host.invite.targetPhone")}
                badge={t("host.invite.scopeFullBadge")}
                description={t("host.invite.targetPhoneDesc")}
                selected={target === "phone" && activePreset === "phoneFull"}
                disabled={busy}
                onSelect={() => applyTargetDevice("phone")}
              />
              <WizardOptionCard
                compact
                icon="monitor"
                title={t("host.invite.targetDesktop")}
                description={t("host.invite.targetDesktopDesc")}
                selected={target === "desktop"}
                disabled={busy}
                onSelect={() => applyTargetDevice("desktop")}
              />
              <WizardOptionCard
                compact
                icon="read"
                title={t("host.invite.targetGuest")}
                description={t("host.invite.targetGuestDesc")}
                selected={target === "guest"}
                disabled={busy}
                onSelect={() => applyTargetDevice("guest")}
              />
            </WizardOptionGroup>
          </div>

          {offerDefaultRelay && !relaySetupOpen ? (
            <WizardToggleList>
              <WizardToggleRow
                icon="globe"
                title={t("host.invite.crossNetwork")}
                description={t("host.invite.crossNetworkHint")}
                checked={allowCrossNetwork}
                disabled={busy || savingRelay || loadingRoutes}
                onChange={(next) => {
                  setAllowCrossNetwork(next);
                  setError("");
                }}
              />
            </WizardToggleList>
          ) : null}

          <div className="field">
            <span className="lbl">{t("host.accessScope")}</span>
            <fieldset className="seg" aria-label={t("host.accessScope")}>
              <button type="button" aria-pressed={scopeMode === "full"} onClick={() => selectScope("full")}>
                {t("host.invite.scopeFullShort")}
              </button>
              <button
                type="button"
                aria-pressed={scopeMode === "all_workspaces"}
                onClick={() => selectScope("all_workspaces")}
              >
                {t("host.invite.scopeAllShort")}
              </button>
              <button
                type="button"
                aria-pressed={scopeMode === "selected_workspaces"}
                onClick={() => selectScope("selected_workspaces")}
              >
                {t("host.invite.scopeSelectedShort")}
              </button>
            </fieldset>
          </div>

          {scopeMode === "selected_workspaces" ? (
            owned.length > 0 ? (
              <WizardSection
                title={t("host.workspaceScope")}
                aside={
                  owned.length > 1 ? (
                    <button type="button" className="link-btn" onClick={toggleAllWorkspaces}>
                      {allOwnedSelected ? t("host.invite.clearSelection") : t("host.invite.selectAll")}
                    </button>
                  ) : undefined
                }
              >
                <div className="wiz-scroll">
                  <WizardOptionGroup mode="check" label={t("host.workspaceScope")}>
                    {owned.map((workspace) => (
                      <WizardOptionCard
                        key={workspace.id}
                        mode="check"
                        compact
                        icon="folder"
                        title={workspace.name}
                        description={
                          <span className="mono ell" title={workspace.path}>
                            {workspace.path}
                          </span>
                        }
                        selected={selected.includes(workspace.id)}
                        onSelect={() => toggleWorkspace(workspace.id)}
                      />
                    ))}
                  </WizardOptionGroup>
                </div>
              </WizardSection>
            ) : (
              <div className="notice">
                <Icon name="info" cls="sm" />
                <span>{t("host.invite.noWorkspaces")}</span>
              </div>
            )
          ) : null}

          <div className={`host-caps-disclosure${capsExpanded ? " is-open" : ""}`}>
            <button
              type="button"
              className="host-caps-toggle"
              aria-expanded={capsExpanded}
              onClick={() => setCapsExpanded((prev) => !prev)}
            >
              <span className="host-caps-toggle-left">
                <Icon name="sliders" cls="xs" />
                <b>{t("host.invite.fineGrainedTitle")}</b>
                {activePreset === "custom" ? <span className="wiz-badge">{t("host.invite.presetCustom")}</span> : null}
              </span>
              <span className="host-caps-toggle-right">
                <span className="host-caps-count num">
                  {t("host.invite.capsCountSummary", {
                    n: capabilities.filter((c) => c !== "read").length,
                  })}
                </span>
                <span className="host-caps-toggle-label">
                  {capsExpanded ? t("host.invite.fineGrainedCollapse") : t("host.invite.fineGrainedExpand")}
                </span>
                <Icon name="chev" cls="xs host-caps-chev" />
              </span>
            </button>
            {capsExpanded ? (
              <div className="host-caps-panel">
                <WizardToggleList>
                  {EDITABLE_DEVICE_CAPS.map((cap) => {
                    const adminLocked = cap === "admin" && scopeMode !== "full";
                    return (
                      <WizardToggleRow
                        key={cap}
                        icon={CAP_ICONS[cap]}
                        title={capLabel(t, cap)}
                        description={
                          adminLocked ? (
                            <span className="host-cap-upgrade-inline">
                              <span>{t("host.cap.admin.requiresFull")}</span>
                              <button type="button" className="link-btn" onClick={upgradeToFullForAdmin}>
                                {t("host.invite.switchToFullBtn")}
                              </button>
                            </span>
                          ) : (
                            capDescription(t, cap)
                          )
                        }
                        checked={!adminLocked && capabilities.includes(cap)}
                        disabled={adminLocked}
                        onChange={(next) => toggleCapability(cap, next)}
                      />
                    );
                  })}
                  {capabilities.includes("dispatch") && dispatchTargets.length > 0 ? (
                    <WizardToggleRow
                      icon="folder"
                      title={t("host.dispatchNarrowTitle")}
                      description={t("host.dispatchNarrowDesc")}
                      checked={narrowDispatch}
                      onChange={(next) => {
                        setNarrowDispatch(next);
                        if (!next) setDispatchWorkspaceIds([]);
                      }}
                    />
                  ) : null}
                </WizardToggleList>
                {capabilities.includes("dispatch") && narrowDispatch && dispatchTargets.length > 0 ? (
                  <div style={{ marginTop: 8 }}>
                    <DispatchWorkspaceToggles
                      workspaces={dispatchTargets}
                      selected={dispatchWorkspaceIds}
                      change={setDispatchWorkspaceIds}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <WizardSection
            cls="host-adaptive-card"
            title={t("host.invite.routesTitle")}
            aside={
              remoteStatus !== null ? (
                <div className="host-adaptive-aside">
                  {!setupOnSubmit || activeRouteCount > 0 ? (
                    <span className={`host-adaptive-badge${activeRouteCount > 0 ? " is-ok" : " is-att"}`}>
                      {activeRouteCount > 0
                        ? t("host.invite.adaptiveBadge", { n: activeRouteCount })
                        : t("host.invite.adaptiveBadgeEmpty")}
                    </span>
                  ) : null}
                  {activeRouteCount > 0 || setupOnSubmit ? (
                    <button type="button" className="link-btn" onClick={() => setRoutesExpanded((prev) => !prev)}>
                      {showFullRouteLadder ? t("host.invite.routesHide") : t("host.invite.routesAdjust")}
                    </button>
                  ) : null}
                </div>
              ) : undefined
            }
          >
            {!showFullRouteLadder ? (
              activeRouteCount > 0 ? (
                <div className="host-routes-compact-strip">
                  <Icon name="check" cls="xs" />
                  <span>
                    {t("host.invite.routesReadySummary", {
                      n: activeRouteCount,
                      paths: readyRouteLabels.join(" · "),
                    })}
                  </span>
                </div>
              ) : null
            ) : (
              <>
                <p className="host-adaptive-hint">{t("host.invite.adaptiveHint")}</p>
                <div className="host-route-ladder">
                  {/* Tier 1: LAN direct (all detected local interfaces auto-bundled) */}
                  <div className={`host-ladder-row${lanOrigins.length > 0 ? " is-ready" : ""}`}>
                    <span className="host-ladder-ic" aria-hidden="true">
                      <Icon name="server" cls="sm" />
                    </span>
                    <div className="host-ladder-body">
                      <div className="host-ladder-head">
                        <b>{t("host.invite.routeLanTitle")}</b>
                        <span className={`set-status${lanOrigins.length > 0 ? " ok" : ""}`}>
                          {lanOrigins.length > 0 ? t("host.invite.routeReady") : t("host.invite.routeOff")}
                        </span>
                      </div>
                      {lanOrigins.length > 0 ? (
                        <div className="host-ladder-origins">
                          {lanOrigins.map((origin) => (
                            <span key={origin} className="host-origin-chip mono" title={origin}>
                              {safeRouteOrigin(origin)}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="host-ladder-sub">{t("host.invite.routeLanSubOff")}</span>
                      )}
                    </div>
                    {lanOrigins.length === 0 && api.host.client.updateRemoteAccess ? (
                      <div className="host-ladder-ctl">
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={enablingLan || busy}
                          aria-busy={enablingLan || undefined}
                          onClick={() => void enableLanDirect()}
                        >
                          {enablingLan ? (
                            <span className="spin" aria-hidden="true" />
                          ) : (
                            <Icon name="sparkles" cls="xs" />
                          )}
                          <span>
                            {enablingLan ? t("host.invite.enablingLan") : t("host.invite.routeLanEnableOneClick")}
                          </span>
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* Tier 2: Tailscale (HTTPS Serve + CGNAT 100.x auto-bundled) */}
                  <div
                    className={`host-ladder-row${tailscaleOrigins.length > 0 ? " is-ready" : canEnableTailscale || tailscaleNeedsServe ? "" : " is-muted"}`}
                  >
                    <span className="host-ladder-ic" aria-hidden="true">
                      <Icon name="link" cls="sm" />
                    </span>
                    <div className="host-ladder-body">
                      <div className="host-ladder-head">
                        <b>{t("host.invite.routeTsTitle")}</b>
                        <span className={`set-status${tailscaleOrigins.length > 0 ? " ok" : ""}`}>
                          {tailscaleOrigins.length > 0
                            ? t("host.invite.routeReady")
                            : canEnableTailscale || tailscaleNeedsServe
                              ? t("host.invite.routeOff")
                              : t("host.invite.routeNotDetected")}
                        </span>
                      </div>
                      {tailscaleOrigins.length > 0 ? (
                        <div className="host-ladder-origins">
                          {tailscaleOrigins.map((origin) => (
                            <span key={origin} className="host-origin-chip mono" title={origin}>
                              {safeRouteOrigin(origin)}
                            </span>
                          ))}
                        </div>
                      ) : canEnableTailscale && tsDiscovery?.dnsName ? (
                        <span className="host-ladder-sub">
                          {t("host.invite.routeTsSubDetected", { dnsName: tsDiscovery.dnsName })}
                        </span>
                      ) : tailscaleNeedsServe && tsDiscovery?.dnsName ? (
                        <span className="host-ladder-sub">
                          {t("host.invite.routeTsSubNeedServe", { dnsName: tsDiscovery.dnsName })}
                        </span>
                      ) : (
                        <span className="host-ladder-sub">{t("host.invite.routeTsSubNone")}</span>
                      )}
                    </div>
                    {canEnableTailscale || canEnableTailscaleServe ? (
                      <div className="host-ladder-ctl">
                        <button
                          type="button"
                          className="btn xs"
                          disabled={enablingTs || busy}
                          aria-busy={enablingTs || undefined}
                          onClick={() => void enableTailscaleDirect()}
                        >
                          {enablingTs ? (
                            <span className="spin" aria-hidden="true" />
                          ) : (
                            <Icon name="sparkles" cls="xs" />
                          )}
                          <span>
                            {enablingTs
                              ? t("host.invite.routeTsEnabling")
                              : canEnableTailscale
                                ? t("host.invite.routeTsEnableOneClick")
                                : t("host.invite.routeTsEnableServe")}
                          </span>
                        </button>
                      </div>
                    ) : null}
                  </div>

                  {/* Tier 3: Relay encrypted tunnel with inline 1-click setup */}
                  <div
                    className={`host-ladder-row host-ladder-relay${effectiveRelayEnabled ? " is-ready" : ""}${relaySetupOpen ? " is-expanded" : ""}`}
                  >
                    <div className="host-ladder-relay-main">
                      <span className="host-ladder-ic" aria-hidden="true">
                        <Icon name="globe" cls="sm" />
                      </span>
                      <div className="host-ladder-body">
                        <div className="host-ladder-head">
                          <b>{t("host.invite.routeRelayTitle")}</b>
                          {relayStatusPill}
                        </div>
                        {relayConfigured ? (
                          <div className="host-ladder-origins">
                            {relayHostLabel ? (
                              <span
                                className="host-origin-chip mono"
                                title={remoteStatus?.config.relayUrl ?? undefined}
                              >
                                {relayHostLabel}
                              </span>
                            ) : null}
                            {remoteStatus?.relay?.connected && remoteStatus.relay.edgeRegion ? (
                              <span className="host-origin-chip">
                                {t("remoteAccess.heroEdgeBadge", { region: remoteStatus.relay.edgeRegion })}
                                {remoteStatus.relay.edgeRttMs != null ? ` · ${remoteStatus.relay.edgeRttMs}ms` : ""}
                              </span>
                            ) : null}
                            {relayState === "error" && relayErrorText ? (
                              <span className="host-ladder-err">{relayErrorText}</span>
                            ) : null}
                          </div>
                        ) : (
                          <span className="host-ladder-sub">{t("host.invite.routeRelaySubUnconfigured")}</span>
                        )}
                      </div>
                      <div className="host-ladder-ctl">
                        {relayConfigured ? (
                          <>
                            {!relayLocked && api.host.client.updateRemoteAccess ? (
                              <button
                                type="button"
                                className="btn xs ghost"
                                disabled={busy || savingRelay}
                                onClick={() => {
                                  if (relaySetupOpen) {
                                    setRelaySetupOpen(false);
                                  } else {
                                    openRelaySetup();
                                  }
                                }}
                              >
                                {relaySetupOpen
                                  ? t("host.invite.fineGrainedCollapse")
                                  : t("host.invite.routeRelayEditBtn")}
                              </button>
                            ) : null}
                            <button
                              type="button"
                              role="switch"
                              className="switch"
                              aria-checked={includeRelay}
                              aria-label={t("host.allowRelay")}
                              disabled={busy}
                              onClick={() => {
                                setIncludeRelay((prev) => !prev);
                                if (error) setError("");
                              }}
                            />
                          </>
                        ) : relayLocked ? (
                          <span className="set-status att">{t("remoteAccess.envLocked")}</span>
                        ) : api.host.client.updateRemoteAccess ? (
                          <>
                            {!offerDefaultRelay &&
                            canAutoProvisionRelay &&
                            remoteStatus?.officialRelayAvailable !== false &&
                            !relaySetupOpen ? (
                              <button
                                type="button"
                                className="btn xs primary"
                                disabled={busy || savingRelay}
                                aria-busy={savingRelay || undefined}
                                onClick={() => void autoProvisionInlineRelay("official")}
                              >
                                {savingRelay ? (
                                  <span className="spin" aria-hidden="true" />
                                ) : (
                                  <Icon name="sparkles" cls="xs" />
                                )}
                                <span>
                                  {savingRelay
                                    ? t("remoteAccess.relayProvisioning")
                                    : t("host.invite.routeRelayEnableOfficial")}
                                </span>
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className={`btn xs${
                                relaySetupOpen ||
                                (canAutoProvisionRelay && remoteStatus?.officialRelayAvailable !== false)
                                  ? " ghost"
                                  : " primary"
                              }`}
                              disabled={busy || savingRelay}
                              onClick={() => {
                                if (relaySetupOpen) {
                                  setRelaySetupOpen(false);
                                } else {
                                  openRelaySetup();
                                }
                              }}
                            >
                              {relaySetupOpen ||
                              (canAutoProvisionRelay && remoteStatus?.officialRelayAvailable !== false) ? null : (
                                <Icon name="sparkles" cls="xs" />
                              )}
                              <span>
                                {relaySetupOpen
                                  ? t("host.invite.fineGrainedCollapse")
                                  : canAutoProvisionRelay && remoteStatus?.officialRelayAvailable !== false
                                    ? t("host.invite.routeRelaySelfHostedLink")
                                    : t("host.invite.routeRelaySetupBtn")}
                              </span>
                            </button>
                          </>
                        ) : (
                          <button type="button" className="btn xs ghost" onClick={openRemoteAccessSettings}>
                            {t("host.invite.openRemoteSettings")}
                          </button>
                        )}
                      </div>
                    </div>

                    {relaySetupOpen ? (
                      <div ref={relaySetupRef} className="host-relay-setup">
                        {relaySavedSnippet ? (
                          <div className="host-relay-snippet">
                            <div className="host-relay-setup-head">
                              <span className="host-relay-done-title">
                                <Icon name="check" cls="xs" />
                                <b>{t("host.invite.relaySetupDoneTitle")}</b>
                              </span>
                            </div>
                            <p className="set-sub">{t("host.invite.relaySetupSnippetHint")}</p>
                            <section aria-label="relay-routes.json">
                              <pre className="host-relay-code mono">{relaySavedSnippet.json}</pre>
                            </section>
                            <div className="host-relay-setup-acts">
                              <button
                                type="button"
                                className="btn xs primary"
                                onClick={() =>
                                  copyText(relaySavedSnippet.json, "relayJson", "host.invite.relaySetupJsonCopied")
                                }
                              >
                                <Icon name={copiedKind === "relayJson" ? "check" : "copy"} cls="xs" />
                                <span>
                                  {copiedKind === "relayJson"
                                    ? t("host.invite.copiedBtn")
                                    : t("host.invite.relaySetupCopyJson")}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="btn xs"
                                onClick={() =>
                                  copyText(relaySavedSnippet.hostId, "relayHostId", "remoteAccess.relayHostIdCopied")
                                }
                              >
                                <Icon name={copiedKind === "relayHostId" ? "check" : "copy"} cls="xs" />
                                <span>
                                  {copiedKind === "relayHostId"
                                    ? t("host.invite.copiedBtn")
                                    : t("host.fact.hostId", { id: `${relaySavedSnippet.hostId.slice(0, 10)}…` })}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() => {
                                  setRelaySavedSnippet(null);
                                  setRelayAutoPair(generateRelayTokenPair());
                                }}
                              >
                                {t("host.invite.relaySetupReconfigure")}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <div className="host-relay-setup-head">
                              <b>{t("host.invite.relaySetupTitle")}</b>
                              <button type="button" className="link-btn" onClick={openRemoteAccessSettings}>
                                {t("host.invite.openRemoteSettings")}
                              </button>
                            </div>
                            <p className="set-sub">
                              {t(
                                canAutoProvisionRelay && !relayStaticMode
                                  ? "host.invite.relaySetupAutoSub"
                                  : "host.invite.relaySetupSub",
                              )}
                            </p>
                            <div className="field">
                              <label htmlFor={relayUrlId}>{t("host.invite.relaySetupUrlLabel")}</label>
                              <input
                                ref={relayUrlInputRef}
                                id={relayUrlId}
                                className="input mono"
                                type="url"
                                value={relayUrlDraft}
                                placeholder={t("remoteAccess.relayUrlPlaceholder")}
                                spellCheck={false}
                                disabled={savingRelay}
                                onChange={(event) => {
                                  setRelayUrlDraft(event.target.value);
                                  if (relaySetupError) setRelaySetupError("");
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                                    event.preventDefault();
                                    if (canAutoProvisionRelay && !relayStaticMode) {
                                      void autoProvisionInlineRelay("self_hosted");
                                    } else {
                                      void saveInlineRelaySetup();
                                    }
                                  }
                                }}
                              />
                              {trimmedRelayUrl && !relayUrlValid ? (
                                <span className="host-invite-custom-err" role="alert">
                                  {t("host.invite.relaySetupUrlInvalid")}
                                </span>
                              ) : null}
                            </div>

                            {canAutoProvisionRelay && !relayStaticMode ? (
                              <>
                                <div className="field">
                                  <label htmlFor={relayEnrollId}>{t("remoteAccess.relayEnrollmentKey")}</label>
                                  <input
                                    id={relayEnrollId}
                                    className="input mono"
                                    type="password"
                                    value={relayEnrollDraft}
                                    placeholder={t("remoteAccess.relayEnrollmentKeyPlaceholder")}
                                    disabled={savingRelay}
                                    onChange={(event) => {
                                      setRelayEnrollDraft(event.target.value);
                                      if (relaySetupError) setRelaySetupError("");
                                    }}
                                  />
                                </div>
                                {relaySetupError ? (
                                  <span className="host-invite-custom-err" role="alert">
                                    {relaySetupError}
                                  </span>
                                ) : null}
                                <div className="host-relay-setup-acts">
                                  <button
                                    type="button"
                                    className="btn xs primary"
                                    disabled={savingRelay || !relayUrlValid}
                                    aria-busy={savingRelay || undefined}
                                    onClick={() => void autoProvisionInlineRelay("self_hosted")}
                                  >
                                    {savingRelay ? (
                                      <span className="spin" aria-hidden="true" />
                                    ) : (
                                      <Icon name="sparkles" cls="xs" />
                                    )}
                                    <span>
                                      {savingRelay
                                        ? t("remoteAccess.relayProvisioning")
                                        : t("host.invite.relaySetupAutoSubmit")}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn xs ghost"
                                    disabled={savingRelay}
                                    onClick={() => {
                                      setRelayStaticMode(true);
                                      setRelaySetupError("");
                                    }}
                                  >
                                    {t("remoteAccess.relayManualToggle")}
                                  </button>
                                </div>
                              </>
                            ) : (
                              <>
                                {relayManualTokens ? (
                                  <div className="host-relay-manual-grid">
                                    <div className="field">
                                      <label htmlFor={relayRegId}>{t("remoteAccess.relayRegToken")}</label>
                                      <input
                                        id={relayRegId}
                                        className="input mono"
                                        type="password"
                                        value={relayRegDraft}
                                        placeholder={t("remoteAccess.relayRegTokenPlaceholder")}
                                        disabled={savingRelay}
                                        onChange={(event) => {
                                          setRelayRegDraft(event.target.value);
                                          if (relaySetupError) setRelaySetupError("");
                                        }}
                                      />
                                    </div>
                                    <div className="field">
                                      <label htmlFor={relayAccessId}>{t("remoteAccess.relayAccessToken")}</label>
                                      <input
                                        id={relayAccessId}
                                        className="input mono"
                                        type="password"
                                        value={relayAccessDraft}
                                        placeholder={t("remoteAccess.relayAccessTokenPlaceholder")}
                                        disabled={savingRelay}
                                        onChange={(event) => {
                                          setRelayAccessDraft(event.target.value);
                                          if (relaySetupError) setRelaySetupError("");
                                        }}
                                      />
                                    </div>
                                  </div>
                                ) : null}

                                {relaySetupError ? (
                                  <span className="host-invite-custom-err" role="alert">
                                    {relaySetupError}
                                  </span>
                                ) : null}

                                <div className="host-relay-setup-acts">
                                  <button
                                    type="button"
                                    className="btn xs primary"
                                    disabled={savingRelay || !relayUrlValid || !relayManualValid}
                                    aria-busy={savingRelay || undefined}
                                    onClick={() => void saveInlineRelaySetup()}
                                  >
                                    {savingRelay ? (
                                      <span className="spin" aria-hidden="true" />
                                    ) : (
                                      <Icon name="sparkles" cls="xs" />
                                    )}
                                    <span>
                                      {savingRelay
                                        ? t("host.invite.relaySetupSaving")
                                        : relayManualTokens
                                          ? t("host.invite.relaySetupSubmitCustom")
                                          : t("host.invite.relaySetupSubmit")}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn xs ghost"
                                    disabled={savingRelay}
                                    onClick={() => {
                                      setRelayManualTokens((prev) => !prev);
                                      setRelaySetupError("");
                                    }}
                                  >
                                    {relayManualTokens
                                      ? t("host.invite.relaySetupManualHide")
                                      : t("host.invite.relaySetupManualToggle")}
                                  </button>
                                  {canAutoProvisionRelay ? (
                                    <button
                                      type="button"
                                      className="btn xs ghost"
                                      disabled={savingRelay}
                                      onClick={() => {
                                        setRelayStaticMode(false);
                                        setRelaySetupError("");
                                      }}
                                    >
                                      {t("remoteAccess.relayManualHide")}
                                    </button>
                                  ) : null}
                                </div>
                              </>
                            )}
                          </>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                {/* Optional custom origins appended into the adaptive route pool */}
                <div className="host-adaptive-custom">
                  {customOrigins.length > 0 ? (
                    <div className="host-custom-chips">
                      {customOrigins.map((origin) => (
                        <span key={origin} className="host-custom-chip">
                          <code className="mono">{origin}</code>
                          <button
                            type="button"
                            className="host-custom-chip-rm"
                            aria-label={t("host.invite.removeCustomOrigin", { origin })}
                            onClick={() => removeCustomOrigin(origin)}
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {customOpen ? (
                    <div ref={customOriginBoxRef} className="host-invite-custom-field">
                      <div className="host-custom-input-row">
                        <input
                          ref={customOriginInputRef}
                          id={customOriginId}
                          className="input mono"
                          type="url"
                          value={customOriginInput}
                          placeholder={t("host.invite.customAddressPlaceholder")}
                          aria-label={t("host.invite.customAddress")}
                          spellCheck={false}
                          onChange={(event) => {
                            setCustomOriginInput(event.target.value);
                            if (error) setError("");
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              addCustomOrigin();
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="btn xs primary"
                          disabled={!customOriginValid}
                          onClick={addCustomOrigin}
                        >
                          {t("host.invite.addCustomOriginBtn")}
                        </button>
                        <button
                          type="button"
                          className="btn xs ghost"
                          onClick={() => {
                            setCustomOpen(false);
                            setCustomOriginInput("");
                          }}
                        >
                          {t("common.cancel")}
                        </button>
                      </div>
                      {normalizedCustomOrigin && !customOriginValid ? (
                        <span className="host-invite-custom-err" role="alert">
                          {t("host.invite.customAddressInvalid")}
                        </span>
                      ) : null}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="host-add-origin-btn"
                      onClick={() => {
                        setCustomOpen(true);
                        if (error) setError("");
                      }}
                    >
                      <Icon name="plus" cls="xs" />
                      <span>{t("host.invite.addCustomOrigin")}</span>
                    </button>
                  )}
                </div>
              </>
            )}
          </WizardSection>
        </WizardStep>
      ) : invite && link && deepLink ? (
        <WizardStep stepKey="share">
          <WizardHead
            title={t(target === "desktop" ? "host.invite.desktopShareTitle" : "host.invite.stepShareTitle")}
            sub={t(target === "desktop" ? "host.invite.desktopShareSub" : "host.invite.stepShareSub")}
            badge={
              remainingMs > 0 ? (
                <span className="num">{t("host.invite.remainingTtl", { time: formatCountdown(remainingMs) })}</span>
              ) : (
                t("host.invite.expiredBadge")
              )
            }
          />

          {target === "desktop" ? (
            <>
              {invite.shortCode ? (
                <section className={`host-shortcode-hero${inviteExpired ? " is-expired" : ""}`}>
                  <div className="host-shortcode-hero-head">
                    <span className="host-shortcode-lbl">{t("host.invite.shortCodeCardLabel")}</span>
                    <button type="button" className="btn xs primary" disabled={inviteExpired} onClick={copyShortCode}>
                      <Icon name={copiedKind === "shortCode" ? "check" : "copy"} cls="xs" />
                      <span>
                        {copiedKind === "shortCode" ? t("host.invite.copiedBtn") : t("host.invite.shortCodeCopy")}
                      </span>
                    </button>
                  </div>
                  <div className="host-shortcode-big mono">{invite.shortCode}</div>
                  {directInviteAddresses.length > 0 ? (
                    <div className="host-shortcode-meta">
                      <span>{t("host.invite.shortCodeAddressLabel")}:</span>
                      <code className="mono">{directInviteAddresses[0]}</code>
                    </div>
                  ) : null}
                  <div className="host-shortcode-meta">
                    <span>{t("host.detail.fingerprint")}:</span>
                    <code className="mono">{formatPublicKeyFingerprint(invite.publicKey)}</code>
                  </div>
                  <p className="host-shortcode-hint">{t("host.invite.shortCodeStepHint")}</p>
                </section>
              ) : null}

              <div className="host-share-actions">
                <button
                  type="button"
                  className={`btn sm${invite.shortCode ? "" : " primary"}`}
                  disabled={inviteExpired}
                  onClick={copyInviteToken}
                >
                  <Icon name={copiedKind === "token" ? "check" : "copy"} cls="xs" />
                  <span>{copiedKind === "token" ? t("host.invite.copiedBtn") : t("host.copyInvite")}</span>
                </button>
                <button type="button" className="btn sm" disabled={inviteExpired} onClick={copyDeepLink}>
                  <Icon name={copiedKind === "deepLink" ? "check" : "link"} cls="xs" />
                  <span>{copiedKind === "deepLink" ? t("host.invite.copiedBtn") : t("host.invite.copyDeepLink")}</span>
                </button>
                {webInviteLink ? (
                  <button type="button" className="btn sm" disabled={inviteExpired} onClick={copyWebLink}>
                    <Icon name={copiedKind === "webLink" ? "check" : "globe"} cls="xs" />
                    <span>{copiedKind === "webLink" ? t("host.invite.copiedBtn") : t("host.invite.copyWebLink")}</span>
                  </button>
                ) : null}
                {nativeShare ? (
                  <button type="button" className="btn sm ghost" disabled={inviteExpired} onClick={shareInvite}>
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("host.invite.share")}</span>
                  </button>
                ) : null}
              </div>

              <Disclosure variant="pill" summary={t("host.invite.showQrToggle")}>
                <div className={`remote-qr-plate host-invite-qr${inviteExpired ? " is-expired" : ""}`}>
                  <div className="remote-qr-frame">
                    <QrCode
                      value={webInviteLink && qrMode === "universal" ? webInviteLink : link}
                      size={168}
                      label={t("qr.caption")}
                    />
                  </div>
                  <span className="qr-caption">{t("qr.caption")}</span>
                </div>
              </Disclosure>
            </>
          ) : (
            <>
              {webInviteLink ? (
                <div className="host-qr-mode-bar">
                  <fieldset className="seg" aria-label={t("host.invite.qrModeUniversal")}>
                    <button type="button" aria-pressed={qrMode === "universal"} onClick={() => setQrMode("universal")}>
                      {t("host.invite.qrModeUniversal")}
                    </button>
                    <button type="button" aria-pressed={qrMode === "app"} onClick={() => setQrMode("app")}>
                      {t("host.invite.qrModeApp")}
                    </button>
                  </fieldset>
                </div>
              ) : null}
              <div className={`remote-qr-plate host-invite-qr${inviteExpired ? " is-expired" : ""}`}>
                <div className="remote-qr-frame">
                  <QrCode
                    value={webInviteLink && qrMode === "universal" ? webInviteLink : link}
                    size={184}
                    label={
                      webInviteLink && qrMode === "universal" ? t("host.invite.qrUniversalCaption") : t("qr.caption")
                    }
                  />
                  {inviteExpired ? (
                    <div className="remote-qr-expired-veil">
                      <span className="set-status err">{t("host.invite.expiredBadge")}</span>
                    </div>
                  ) : null}
                </div>
                <span className="qr-caption">
                  {webInviteLink && qrMode === "universal" ? t("host.invite.qrUniversalCaption") : t("qr.caption")}
                </span>
              </div>
              {invite.shortCode ? (
                <div className="host-shortcode-inline">
                  <span className="host-shortcode-inline-lbl">{t("host.invite.shortCodeCardLabel")}</span>
                  <code className="mono host-shortcode-inline-code">{invite.shortCode}</code>
                  <button type="button" className="btn xs ghost" disabled={inviteExpired} onClick={copyShortCode}>
                    <Icon name={copiedKind === "shortCode" ? "check" : "copy"} cls="xs" />
                    <span>
                      {copiedKind === "shortCode" ? t("host.invite.copiedBtn") : t("host.invite.shortCodeCopy")}
                    </span>
                  </button>
                </div>
              ) : null}
              <div className="host-share-actions">
                {webInviteLink ? (
                  <button type="button" className="btn sm primary" disabled={inviteExpired} onClick={copyWebLink}>
                    <Icon name={copiedKind === "webLink" ? "check" : "globe"} cls="xs" />
                    <span>{copiedKind === "webLink" ? t("host.invite.copiedBtn") : t("host.invite.copyWebLink")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`btn sm${webInviteLink ? "" : " primary"}`}
                  disabled={inviteExpired}
                  onClick={copyInviteToken}
                >
                  <Icon name={copiedKind === "token" ? "check" : "copy"} cls="xs" />
                  <span>{copiedKind === "token" ? t("host.invite.copiedBtn") : t("host.copyInvite")}</span>
                </button>
                <button type="button" className="btn sm" disabled={inviteExpired} onClick={copyDeepLink}>
                  <Icon name={copiedKind === "deepLink" ? "check" : "link"} cls="xs" />
                  <span>{copiedKind === "deepLink" ? t("host.invite.copiedBtn") : t("host.invite.copyDeepLink")}</span>
                </button>
                {nativeShare ? (
                  <button type="button" className="btn sm ghost" disabled={inviteExpired} onClick={shareInvite}>
                    <Icon name="externalLink" cls="xs" />
                    <span>{t("host.invite.share")}</span>
                  </button>
                ) : null}
              </div>
            </>
          )}
          <WizardFacts
            items={[
              {
                label: t("host.accessScope"),
                value: scopeSummary,
              },
              {
                label: t("host.permissionScope"),
                value: formatGrantCapabilities(capabilities, t),
              },
              ...(inviteAdaptiveFact
                ? [
                    {
                      label: t("host.invite.routesTitle"),
                      value: inviteAdaptiveFact,
                    },
                  ]
                : []),
              {
                label: t("host.invite.addressFact"),
                value: inviteEndpointsSummary,
                mono: true,
              },
            ]}
          />
          <Disclosure variant="pill" summary={t("host.invite.rawTokenToggle")}>
            <textarea
              id={id}
              className="input mono host-invite-text"
              aria-label={t("host.invitation")}
              value={link}
              readOnly
              onFocus={(event) => event.currentTarget.select()}
            />
          </Disclosure>
        </WizardStep>
      ) : null}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      {invite && link ? (
        inviteExpired ? (
          <WizardFooter
            onCancel={close}
            cancelLabel={t("wizard.done")}
            primaryType="button"
            primaryLabel={t("host.invite.regenerate")}
            primaryDisabled={busy}
            onPrimary={() => void issueInvite()}
          />
        ) : (
          <WizardFooter primaryType="button" primaryLabel={t("wizard.done")} onPrimary={close} />
        )
      ) : (
        <WizardFooter
          stepLabel={t("wizard.stepOf", { current: step + 1, total: steps.length })}
          onCancel={close}
          cancelDisabled={busy}
          primaryLabel={busy && setupOnSubmit ? t("remoteAccess.relayProvisioning") : t("host.createInvite")}
          primaryDisabled={cannotIssue}
        />
      )}
    </form>
  );
}

export function openCreateDeviceInviteDialog(
  api: ShellApi,
  options?: { initialTarget?: InviteTargetKind; onClosed?: () => void },
): void {
  api.overlays.dialog(
    (close) => (
      <InviteBody
        initialTarget={options?.initialTarget ?? "phone"}
        close={() => {
          close();
          options?.onClosed?.();
        }}
      />
    ),
    { title: api.t("host.createInvite"), cls: "wiz" },
  );
}

// ── Authorized Devices Section (Local Host Operator) ─────────────────────────

function DispatchWorkspaceToggles({
  workspaces,
  selected,
  change,
}: {
  workspaces: readonly Workspace[];
  selected: readonly string[];
  change: (ids: string[]) => void;
}) {
  return (
    <div className="wiz-scroll">
      <WizardToggleList>
        {workspaces.map((workspace) => (
          <WizardToggleRow
            key={workspace.id}
            icon="folder"
            title={workspace.name}
            checked={selected.includes(workspace.id)}
            onChange={(enabled) =>
              change(enabled ? [...selected, workspace.id] : selected.filter((id) => id !== workspace.id))
            }
          />
        ))}
      </WizardToggleList>
    </div>
  );
}

function EditDeviceGrant({ grant, close, saved }: { grant: DeviceGrant; close: () => void; saved: () => void }) {
  const api = useShell();
  const t = useT();
  const workspaces = useHostTree((s) => s.workspaces);
  const [capabilities, setCapabilities] = useState<DeviceCapability[]>(grant.capabilities);
  const [maintenance, setMaintenance] = useState(grant.hostMaintenance === true);
  const [domains, setDomains] = useState<ManagementDomain[]>(() =>
    grant.management && grant.management.expiresAt > Date.now() ? grant.management.domains : [],
  );
  const eligible = mayTrustDevice(grant.scope, capabilities);
  useEffect(() => {
    if (!eligible) setDomains([]);
  }, [eligible]);
  const [addTailscale, setAddTailscale] = useState(false);
  const [narrowDispatch, setNarrowDispatch] = useState(() => Boolean(grant.agentDispatchWorkspaceIds?.length));
  const [dispatch, setDispatch] = useState(grant.agentDispatchWorkspaceIds ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const access = api.host.client.deviceAccess;
  const targets = workspaces.filter(
    (workspace) =>
      !workspace.archived &&
      (api.host.isLocalWorkspace?.(workspace.id) ?? true) &&
      (grant.scope !== "selected_workspaces" || grant.workspaceIds.includes(workspace.id)),
  );
  const activePreset = detectInvitePreset(capabilities, grant.scope);
  return (
    <form
      className="wiz-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !access?.update) return;
        setBusy(true);
        setError("");
        const effectiveCaps = grant.scope === "full" ? capabilities : capabilities.filter((cap) => cap !== "admin");
        const nextDispatch =
          effectiveCaps.includes("dispatch") && narrowDispatch
            ? dispatch.filter((id) => targets.some((workspace) => workspace.id === id))
            : [];
        void access
          .update(grant.id, {
            capabilities: effectiveCaps,
            ...(grant.management !== undefined && {
              management: { domains: eligible ? domains : [], expectedRevision: grant.management?.revision ?? null },
            }),
            ...(addTailscale && { addTailscale: true as const }),
            ...(grant.hostMaintenance !== undefined
              ? { hostMaintenance: maintenance && effectiveCaps.includes("admin") }
              : {}),
            agentDispatchWorkspaceIds: nextDispatch,
          })
          .then(() => {
            close();
            saved();
          })
          .catch((failure) => setError(formatUserError(failure, t)))
          .finally(() => setBusy(false));
      }}
    >
      <WizardStep stepKey="device-permissions">
        <WizardHead title={grant.name} />
        <div className="field">
          <span className="lbl">{t("host.invite.presetTitle")}</span>
          <WizardOptionGroup mode="radio" layout="stack" label={t("host.invite.presetTitle")}>
            <WizardOptionCard
              compact
              icon="phone"
              title={t("host.invite.presetPhoneFull")}
              description={t("host.invite.presetPhoneFullDesc")}
              selected={activePreset === "phoneFull"}
              onSelect={() => setCapabilities([...presetCapsForScope("phoneFull", grant.scope)])}
            />
            <WizardOptionCard
              compact
              icon="code"
              title={t("host.invite.presetCoding")}
              description={t("host.invite.presetCodingDesc")}
              selected={activePreset === "coding"}
              onSelect={() => setCapabilities([...presetCapsForScope("coding", grant.scope)])}
            />
            <WizardOptionCard
              compact
              icon="read"
              title={t("host.invite.presetMonitor")}
              description={t("host.invite.presetMonitorDesc")}
              selected={activePreset === "monitor"}
              onSelect={() => setCapabilities([...presetCapsForScope("monitor", grant.scope)])}
            />
          </WizardOptionGroup>
        </div>
        <WizardToggleList>
          {EDITABLE_DEVICE_CAPS.filter((cap) => cap !== "admin" || grant.scope === "full").map((cap) => (
            <WizardToggleRow
              key={cap}
              icon={CAP_ICONS[cap]}
              title={capLabel(t, cap)}
              description={capDescription(t, cap)}
              checked={capabilities.includes(cap)}
              disabled={busy}
              onChange={(enabled) => {
                if (!enabled && cap === "admin") setMaintenance(false);
                setCapabilities((current) =>
                  enabled
                    ? current.includes(cap)
                      ? current
                      : [...current, cap]
                    : current.filter((item) => item !== cap),
                );
              }}
            />
          ))}
          {grant.canAddTailscale && !grant.paths.includes("tailscale") && (
            <WizardToggleRow
              icon="link"
              title={t("remoteAccess.tailscaleUseHttps")}
              description={t("host.detail.allowTailscale")}
              checked={addTailscale}
              disabled={busy}
              onChange={setAddTailscale}
            />
          )}
          {grant.hostMaintenance !== undefined && grant.scope === "full" && capabilities.includes("admin") && (
            <WizardToggleRow
              icon="reload"
              title={t("maintenance.permission")}
              description={t("maintenance.permissionHint")}
              checked={maintenance}
              disabled={busy}
              onChange={setMaintenance}
            />
          )}
          {capabilities.includes("dispatch") && targets.length > 0 ? (
            <WizardToggleRow
              icon="folder"
              title={t("host.dispatchNarrowTitle")}
              description={t("host.dispatchNarrowDesc")}
              checked={narrowDispatch}
              disabled={busy}
              onChange={(enabled) => {
                setNarrowDispatch(enabled);
                if (!enabled) setDispatch([]);
              }}
            />
          ) : null}
        </WizardToggleList>
        <OwnerReview grant={grant} domains={domains} change={setDomains} eligible={eligible} busy={busy} />
        {capabilities.includes("dispatch") && narrowDispatch && targets.length > 0 && (
          <WizardSection title={t("host.dispatchWorkspaces")}>
            <DispatchWorkspaceToggles workspaces={targets} selected={dispatch} change={setDispatch} />
          </WizardSection>
        )}
        {error && (
          <p className="set-note err" role="alert">
            {error}
          </p>
        )}
      </WizardStep>
      <WizardFooter onCancel={close} cancelDisabled={busy} primaryLabel={t("common.save")} primaryDisabled={busy} />
    </form>
  );
}

export function AuthorizedDevices() {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const access = api.host.client.deviceAccess;
  const { live, effectiveLive, connecting } = useLocalHostLive();
  const [actionError, setActionError] = useState("");
  const devicesRes = useHostResource<DeviceGrant[]>(
    api.host,
    access ? "host:authorizedDevices" : null,
    (signal) => (access ? access.list(signal) : Promise.reject(new Error("deviceAccess unavailable"))),
    { staleTimeMs: 15_000, tags: ["host:devices"], enabled: Boolean(access && live) },
  );
  const rows = devicesRes.data?.filter((row) => row.revokedAt === null) ?? undefined;
  const error = actionError || devicesRes.error || "";
  const refresh = useCallback(() => {
    setActionError("");
    void devicesRes.refresh(true);
  }, [devicesRes.refresh]);
  const openInviteDialog = useCallback(() => {
    api.overlays.dialog(
      (close) => (
        <InviteBody
          close={() => {
            close();
            refresh();
          }}
        />
      ),
      { title: t("host.createInvite"), cls: "wiz" },
    );
  }, [api.overlays, refresh, t]);
  if (!access) return null;
  const showDisconnectedCard = !effectiveLive && !connecting && rows === undefined;
  const showLoadingSkeleton = (effectiveLive || connecting) && rows === undefined && !error;
  const showEmpty = rows !== undefined && rows.length === 0;
  const showList = rows !== undefined && rows.length > 0;
  const showOfflineBadge = !effectiveLive && !connecting && rows !== undefined;
  return (
    <SetSection
      title={t("host.authorizedDevices")}
      actions={
        <div className="host-action-row">
          {showOfflineBadge ? <span className="set-status att">{t("host.disconnected")}</span> : null}
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("right.refresh")}
            data-tip={t("right.refresh")}
            aria-busy={devicesRes.refreshing || undefined}
            disabled={!effectiveLive}
            onClick={refresh}
          >
            {devicesRes.refreshing ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="sm" />}
          </button>
          <button type="button" className="btn sm ghost" disabled={!effectiveLive} onClick={openInviteDialog}>
            <Icon name="plus" cls="xs" />
            <span>{t("host.createInvite")}</span>
          </button>
        </div>
      }
    >
      {showDisconnectedCard ? <div className="set-empty-card">{t("host.disconnected")}</div> : null}
      {showLoadingSkeleton ? (
        <div className="peer-dev-skel" role="status" aria-label={t("conn.connecting")}>
          <span className="peer-dev-skel-tile" aria-hidden="true" />
          <div className="peer-dev-skel-body" aria-hidden="true">
            <span className="peer-dev-skel-bar is-title" />
            <span className="peer-dev-skel-bar is-sub" />
          </div>
        </div>
      ) : null}
      {showEmpty ? (
        <div className="peer-empty">
          <div className="peer-empty-halo" aria-hidden="true">
            <span className="peer-empty-ic">
              <Icon name="phone" />
            </span>
          </div>
          <b>{t("host.noDevices")}</b>
          <p>{t("host.noDevicesSub")}</p>
        </div>
      ) : null}
      {showList ? (
        <div className="peer-dev-list">
          {rows.map((row) => {
            const expired = row.expiresAt <= Date.now();
            const tone = row.revokedAt ? "err" : expired ? "att" : "ok";
            const statusText = row.revokedAt ? t("host.revoked") : expired ? t("host.expired") : t("host.deviceReady");
            const scopeLabel =
              row.scope === "full"
                ? t("host.fullAccess")
                : row.scope === "all_workspaces"
                  ? t("host.allWorkspaces")
                  : t("host.workspaceCount", { n: row.workspaceIds.length });
            const expiryText = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(row.expiresAt);
            return (
              <div key={row.id} className={`peer-dev-row${row.revokedAt ? " is-revoked" : ""}`}>
                <span className="peer-dev-tile" aria-hidden="true">
                  <Icon name={deviceIcon(row.name)} cls="sm" />
                  <span className={`peer-dev-dot is-${tone}`} />
                </span>
                <div className="peer-dev-body">
                  <div className="peer-dev-head">
                    <b>{row.name}</b>
                    <span className={`set-status ${tone}`}>{statusText}</span>
                  </div>
                  <div className="peer-dev-meta">
                    <span
                      className={`peer-scope-chip${row.scope === "full" ? " is-full" : row.scope === "all_workspaces" ? " is-all" : ""}`}
                    >
                      {scopeLabel}
                    </span>
                    {row.origin === "cloud" ? (
                      <span className="peer-meta-chip is-cloud">
                        <Icon name="bolt" cls="xs" />
                        <span>{t("host.originCloud")}</span>
                      </span>
                    ) : null}
                    {row.paths.map((path) => (
                      <span key={path} className="peer-meta-chip">
                        {t(`host.path.${path}`)}
                      </span>
                    ))}
                    <span className="peer-dev-exp num">{t("host.deviceValidUntil", { date: expiryText })}</span>
                  </div>
                  <span className="set-sub">
                    {formatGrantCapabilities(row.capabilities, t)}
                    {row.hostMaintenance && ` · ${t("maintenance.permission")}`}
                  </span>
                </div>
                {!row.revokedAt ? (
                  <div className="peer-dev-acts">
                    {access.update && !expired && (
                      <button
                        type="button"
                        className="btn xs"
                        disabled={!effectiveLive}
                        onClick={() =>
                          api.overlays.dialog(
                            (close) => <EditDeviceGrant grant={row} close={close} saved={refresh} />,
                            {
                              title: t("host.editDevicePermissions"),
                              cls: "wiz",
                            },
                          )
                        }
                      >
                        {t("host.editDevicePermissions")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn xs danger"
                      disabled={!effectiveLive}
                      onClick={() => {
                        void api.overlays
                          .confirm({
                            title: t("host.revoke"),
                            body: t("host.revokeBody"),
                            ok: t("host.revoke"),
                            danger: true,
                          })
                          .then(async (ok) => {
                            if (!ok) return;
                            try {
                              await access.revoke(row.id);
                              refresh();
                            } catch (err) {
                              setActionError(message(err));
                            }
                          });
                      }}
                    >
                      {t("host.revoke")}
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {error && (
        <div className="set-note err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      )}
    </SetSection>
  );
}

// ── 2-Step Peer Host Pairing Wizard ──────────────────────────────────────────

function AddPeerWizardBody({ close, onAdded }: { close: () => void; onAdded: () => void }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const fileRef = useRef<HTMLInputElement>(null);
  const [rawInvite, setRawInvite] = useState("");
  const [alias, setAlias] = useState("");
  const [step, setStep] = useState<0 | 1>(0);
  const [parsedInvite, setParsedInvite] = useState<HostInvitation | null>(null);
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const peerApi = api.host.client.peerHosts as PeerHostsWithInspect | undefined;
  const parsed = useMemo(() => parseHostInviteInput(rawInvite), [rawInvite]);

  const steps = useMemo(
    () => [
      { id: "invite", label: t("peers.wizard.stepInvite") },
      { id: "review", label: t("peers.wizard.stepReview") },
    ],
    [t],
  );

  const advanceToReview = async (inputRaw: string) => {
    const res = parseHostInviteInput(inputRaw);
    if (res.kind !== "invitation") {
      if (res.kind === "invalid") setError(t("err.invalidInput"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const canonical = encodeHostInvitation(res.invitation);
      const inspectedPreview = peerApi?.inspect ? await peerApi.inspect(canonical).catch(() => null) : null;
      setParsedInvite(res.invitation);
      setPreview(inspectedPreview);
      setStep(1);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePaste = async () => {
    try {
      const text = await readClientText(api.platform);
      if (!text?.trim()) {
        setError(t("host.pair.clipboardEmpty"));
        return;
      }
      setRawInvite(text.trim());
      setError(null);
    } catch {
      setError(t("host.pair.clipboardDenied"));
    }
  };

  const handleFileImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      setRawInvite(text.trim());
      setError(null);
    } catch (err) {
      setError(message(err));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!peerApi || busy) return;
    if (step === 0) {
      await advanceToReview(rawInvite);
      return;
    }
    if (!parsedInvite) return;
    setBusy(true);
    setError(null);
    try {
      await peerApi.add({
        invitation: encodeHostInvitation(parsedInvite),
        ...(alias.trim() ? { alias: alias.trim() } : {}),
      });
      onAdded();
      close();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="wiz-form" onSubmit={(e) => void submit(e)}>
      <WizardRail
        steps={steps}
        current={step}
        highest={step}
        disabled={busy}
        onSelect={(idx) => {
          if (idx === 0) {
            setStep(0);
            setError(null);
          }
        }}
      />

      {step === 0 ? (
        <WizardStep stepKey="peer-invite">
          <WizardHead title={t("peers.wizard.title")} sub={t("peers.sub")} />
          <fieldset className="host-touch-secondary" aria-label={t("host.pair.otherMethods")}>
            <button type="button" className="btn host-import-pill" disabled={busy} onClick={() => void handlePaste()}>
              <Icon name="copy" cls="xs" />
              <span className="ell">{t("host.pair.pasteBtn")}</span>
            </button>
            <button
              type="button"
              className="btn host-import-pill"
              disabled={busy}
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="importData" cls="xs" />
              <span className="ell">{t("host.pair.importFile")}</span>
            </button>
          </fieldset>
          <input
            ref={fileRef}
            type="file"
            accept=".ramulus-invite,.json,.txt,text/plain,application/json"
            className="host-hidden-input"
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => void handleFileImport(e)}
          />
          <label className="field">
            <span className="lbl">{t("peers.wizard.inviteLabel")}</span>
            <textarea
              className="input mono host-invite-text"
              rows={4}
              required
              placeholder={t("peers.wizard.invitePlaceholder")}
              value={rawInvite}
              onChange={(e) => {
                setRawInvite(e.target.value);
                if (error) setError(null);
              }}
              spellCheck={false}
            />
          </label>
          {parsed.kind === "browser_pair_link" ? (
            <div className="notice att" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("host.pair.browserLinkNotice")}</span>
            </div>
          ) : parsed.kind === "bare_url" ? (
            <div className="notice att" role="status">
              <Icon name="info" cls="sm" />
              <span>{t("host.pair.bareUrlNotice")}</span>
            </div>
          ) : null}
        </WizardStep>
      ) : parsedInvite ? (
        <WizardStep stepKey="peer-review">
          <WizardHead title={t("peers.wizard.reviewTitle")} sub={t("peers.wizard.reviewSub")} />
          <WizardFacts
            items={[
              { label: t("host.fact.host"), value: preview?.name ?? parsedInvite.hostId },
              {
                label: t("host.detail.fingerprint"),
                value: formatPublicKeyFingerprint(parsedInvite.publicKey),
                mono: true,
              },
              {
                label: t("host.pair.routesLabel"),
                value: formatInvitationRoutes(parsedInvite.routes, t) || "—",
              },
              ...(preview
                ? [
                    {
                      label: t("host.accessScope"),
                      value:
                        preview.scope === "full"
                          ? t("host.fullAccess")
                          : preview.scope === "all_workspaces"
                            ? t("host.allWorkspaces")
                            : preview.workspaceIds
                                .map((wsId) => preview.workspaces?.find((w) => w.id === wsId)?.name ?? wsId)
                                .join(" · ") || "—",
                    },
                  ]
                : []),
              {
                label: t("host.expiration"),
                value: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
                  preview?.expiresAt ?? parsedInvite.expiresAt,
                ),
              },
            ]}
          />
          {preview?.capabilities?.length ? (
            <div className="field">
              <span className="lbl">{t("host.permissionScope")}</span>
              <div className="wiz-caps">
                {preview.capabilities.map((cap) => (
                  <span key={cap} className="wiz-cap-chip">
                    <Icon name="check" cls="xs" />
                    <span>{capLabel(t, cap)}</span>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          <label className="field">
            <span className="lbl">{t("peers.wizard.aliasLabel")}</span>
            <input
              type="text"
              className="input"
              value={alias}
              maxLength={80}
              placeholder={t("host.detail.aliasPlaceholder")}
              onChange={(e) => setAlias(e.target.value)}
            />
          </label>
        </WizardStep>
      ) : null}

      {error ? (
        <div className="notice err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      ) : null}

      <WizardFooter
        onBack={
          step === 1
            ? () => {
                setStep(0);
                setError(null);
              }
            : undefined
        }
        backDisabled={busy}
        stepLabel={t("wizard.stepOf", { current: step + 1, total: steps.length })}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={step === 0 ? t("wizard.next") : t("peers.wizard.submit")}
        primaryArrow={step === 0}
        primaryDisabled={busy || (step === 0 && parsed.kind !== "invitation")}
      />
    </form>
  );
}

// ── Peer Hosts Section (Local Host Operator) ─────────────────────────────────

export function PeerHostsSection() {
  const api = useShell();
  const t = useT();
  const { effectiveLive: live } = useLocalHostLive();
  // Read HostStore.peerHosts directly so SSE peer.upserted / peer.removed updates reflect immediately without local shadowing.
  const list = useHostTree((s) => s.peerHosts) ?? [];
  const peerApi = api.host.client.peerHosts;
  const [testing, setTesting] = useState<string | null>(null);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!peerApi || !live) return;
    try {
      await peerApi.list();
      setError("");
    } catch (err) {
      setError(message(err));
    }
  }, [live, peerApi]);

  if (!peerApi) return null;

  return (
    <SetSection
      title={t("peers.title")}
      tip={t("peers.sub")}
      actions={
        <div className="host-action-row">
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("right.refresh")}
            data-tip={t("right.refresh")}
            disabled={!live}
            onClick={() => void refresh()}
          >
            <Icon name="reset" cls="sm" />
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!live}
            onClick={() =>
              api.overlays.dialog(
                (close) => (
                  <AddPeerWizardBody
                    close={close}
                    onAdded={() => {
                      void refresh();
                    }}
                  />
                ),
                { title: t("peers.wizard.title"), cls: "wiz" },
              )
            }
          >
            <Icon name="plus" cls="xs" />
            <span>{t("peers.add")}</span>
          </button>
        </div>
      }
    >
      {!live && <div className="set-empty-card">{t("host.disconnected")}</div>}
      {live && !list.length && <div className="set-empty-card">{t("peers.empty")}</div>}
      {live &&
        list.map((peer) => {
          const online = peer.enabled && peer.connection === "live";
          const tone = !peer.enabled ? "" : online ? "ok" : "att";
          const activitySub = peer.capacity
            ? `${t("plans.capacityActive", { used: peer.capacity.slots.hostUsed })} · ${peer.capacity.platform.os}/${peer.capacity.platform.arch}`
            : (peer.error ?? peer.activeRoute ?? peer.paths.join(", "));
          return (
            <Row
              key={peer.hostId}
              title={peer.name}
              sub={[peer.alias, peer.activeRoute, activitySub].filter(Boolean).join(" · ")}
            >
              <div className="host-action-row">
                <span className={`set-status ${tone}`}>
                  {!peer.enabled ? t("peers.disable") : online ? t("conn.live") : t("conn.reconnecting")}
                </span>
                <button
                  type="button"
                  className="btn xs"
                  disabled={testing === peer.hostId}
                  onClick={async () => {
                    setTesting(peer.hostId);
                    try {
                      const res = await peerApi.test(peer.hostId);
                      if (res.ok) {
                        const cap = res.capacity;
                        const toastMsg = t("peers.testOkActive", {
                          ms: res.latencyMs,
                          active: cap?.slots.hostUsed ?? 0,
                        });
                        api.overlays.toast(toastMsg, { kind: "ok" });
                      } else {
                        api.overlays.toast(t("peers.testFail", { error: res.error ?? "offline" }), { kind: "err" });
                      }
                      await refresh();
                    } catch (err) {
                      api.overlays.toast(message(err), { kind: "err" });
                    } finally {
                      setTesting(null);
                    }
                  }}
                >
                  {t(testing === peer.hostId ? "peers.testing" : "peers.test")}
                </button>
                {peer.paired ? null : (
                  <>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() =>
                        void peerApi
                          .setEnabled(peer.hostId, !peer.enabled)
                          .then(() => refresh())
                          .catch((err) => setError(message(err)))
                      }
                    >
                      {t(peer.enabled ? "peers.disable" : "peers.enable")}
                    </button>
                    <button
                      type="button"
                      className="btn xs danger"
                      onClick={() => {
                        void api.overlays
                          .confirm({
                            title: t("peers.remove"),
                            body: t("peers.removeBody", { name: peer.name }),
                            ok: t("peers.remove"),
                            danger: true,
                          })
                          .then(async (ok) => {
                            if (!ok) return;
                            try {
                              await peerApi.remove(peer.hostId);
                              await refresh();
                            } catch (err) {
                              setError(message(err));
                            }
                          });
                      }}
                    >
                      {t("common.delete")}
                    </button>
                  </>
                )}
              </div>
            </Row>
          );
        })}
      {error && (
        <div className="set-note err" role="alert">
          <Icon name="info" cls="sm" />
          <span>{error}</span>
        </div>
      )}
    </SetSection>
  );
}
