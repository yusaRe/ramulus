// Full-window studio onboarding across desktop, tablet, and phone.
// Every setting writes directly to persisted UI preferences or authoritative Host commands.
import "./onboarding.css";
import "../workbench/new-agent-orchestration.css";
import { type HostSourceSummary, newCommandId } from "@ramulus/client";
import { COMPANION_SPECIES, defaultPersonaForSpecies, getCompanionSpecies } from "@ramulus/companion";
import {
  type CapabilityRoutingSettings,
  type CloudUser,
  type CompanionAppearance,
  DEFAULT_LIBRARY_SETTINGS,
  type DiscoveredLocalService,
  type ExecutorId,
  type ExecutorInfo,
  type RoleArchetype,
  type Workspace,
} from "@ramulus/core";
import type { Locale, MessageKey } from "@ramulus/i18n";
import { getLocaleMeta } from "@ramulus/i18n/runtime";
import {
  type FormEvent,
  type RefObject,
  type PointerEvent as RPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import {
  useCompanionActions,
  useCompanionSummary,
  usePatReaction,
  useSelectedCompanionConfig,
} from "../companion/use-companion.ts";
import { extractPairingCode } from "../connection.tsx";
import { EXECUTOR_NAMES } from "../destinations/library/shared.tsx";
import { formatUserError } from "../errors.ts";
import { RemoteStartSurface } from "../host/RemoteStartSurface.tsx";
import { sourceDisplayName } from "../host/use-connection-state.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useSystemLocale, useT } from "../i18n.tsx";
import { BrandMark, ExecLogo, Icon, type IconName, Kbd, ProviderLogo } from "../icons.tsx";
import { activeCloudUser, cloudUserInitials, useCloudAccountState } from "../model/use-cloud-account.ts";
import { usePrefersReducedTransparency, useResolvedTheme } from "../model/use-resolved-theme.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { openAddCredentialDialog } from "../settings/accounts/AccountsPage.tsx";
import { openAuthWizard } from "../settings/agents/AuthWizard.tsx";
import { statusChip } from "../settings/agents/readiness.ts";
import { canManageAgentAuth } from "../settings/agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../settings/agents/use-step-up.ts";
import { openCloudSignInDialog } from "../settings/host/CloudSignInDialog.tsx";
import { HostNetworkGuide, HostQrCameraViewfinder, PairHostFlow } from "../settings/host/HostConnections.tsx";
import { useCssZoom, useFormTier, useShell, useViewport } from "../shell/context.ts";
import {
  buildDeviceEnvironment,
  DeviceEnvironmentContext,
  triggerHaptic,
  useDeviceEnvironment,
} from "../shell/environment.ts";
import { useKeyboardValue } from "../shell/keyboard.ts";
import { useWindowTrafficLights } from "../shell/window-actions.ts";
import { preloadAllBundledFonts } from "../state/font-loader.ts";
import {
  type Appearance,
  applyRailPreset,
  applyTypographyPresetToPrefs,
  countVisibleRailEntries,
  defaultRailPrefs,
  detectRailPreset,
  detectTypographyPreset,
  isRailCustomized,
  type Palette,
  type Prefs,
  RAIL_PRESETS,
  type RailDest,
  type RailPresetId,
  TEXT_SCALE_FACTOR,
  TEXT_SCALES,
  TYPOGRAPHY_PRESETS,
  type TypographyPresetId,
  type UiDensity,
  useShortcutChord,
  useUi,
} from "../state/ui-store.ts";
import { glassPatch, glassPreset } from "../theme-chrome.ts";
import { resolveThemeSelection, type ThemeTransitionPatch, transitionThemePrefs } from "../theme-transition.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { buildLanguageMenuItems, LanguagePickerTrigger } from "../ui/LanguagePicker.tsx";
import { canUseBrowserCameraQrScanner, decodeQrFromVideoFrame } from "../ui/qr-decode.ts";
import { RangeSlider } from "../ui/RangeSlider.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { archetypeIcon, archetypeLabel, openLibrarySection, ROLE_ARCHETYPES } from "../workbench/DraftOrchPickers.tsx";
import { useExecutorInventory } from "../workbench/use-executor-catalog.ts";
import { useListScrollFade } from "../workbench/use-list-scroll-fade.ts";
import {
  AtmospherePreview,
  CompanionSanctuaryArt,
  HostBridgeArt,
  type OnboardingProfile,
  RailLayoutPreview,
  ReadyBloomArt,
  TypographyPreviewArt,
  WelcomeHeroArt,
} from "./OnboardingArt.tsx";

type StepId = "welcome" | "connect" | "look" | "typography" | "layout" | "ready";

interface StepDef {
  id: StepId;
  label: MessageKey;
}

const DESKTOP_STEPS: readonly StepDef[] = [
  { id: "welcome", label: "ob.step.welcome" },
  { id: "look", label: "ob.step.look" },
  { id: "typography", label: "ob.step.typography" },
  { id: "layout", label: "ob.step.layout" },
  { id: "ready", label: "ob.step.ready" },
];

const TABLET_STEPS: readonly StepDef[] = [
  { id: "welcome", label: "ob.step.welcome" },
  { id: "connect", label: "ob.step.connect" },
  { id: "look", label: "ob.step.look" },
  { id: "typography", label: "ob.step.typography" },
  { id: "layout", label: "ob.step.layout" },
  { id: "ready", label: "ob.step.ready" },
];

const PHONE_STEPS: readonly StepDef[] = [
  { id: "welcome", label: "ob.step.welcome" },
  { id: "connect", label: "ob.step.connect" },
  { id: "look", label: "ob.step.look" },
  { id: "typography", label: "ob.step.typography" },
  { id: "ready", label: "ob.step.ready" },
];

/** Present Ramulus's default crisp neutral palette first in onboarding. */
const OB_PALETTES: readonly Palette[] = ["neutral", "ramulus", "paper", "rose", "iris", "slate"];
const GLASS_STOPS = [
  ["solid", "ob.atmo.solid"],
  ["soft", "ob.atmo.soft"],
  ["airy", "ob.atmo.clear"],
] as const;
const FEATURED_SPECIES = ["ramulus", "shiba", "cat", "bunny", "panda", "capybara"];
const OB_ZOOMS = [0.9, 1, 1.1, 1.25] as const;

function sortExecutorsForWelcome(executors: readonly ExecutorInfo[]): ExecutorInfo[] {
  const rank = (e: ExecutorInfo): number => {
    const st = e.readiness.status;
    if (st === "ready") return 0;
    if (st === "partial") return 1;
    if (st === "needs-login") return 2;
    if (st === "probing") return 3;
    return 4;
  };
  return executors.filter((e) => e.kind !== "builtin" && e.id !== "ramulus").sort((a, b) => rank(a) - rank(b));
}

export function Onboarding() {
  const api = useShell();
  const t = useT();
  const ctxEnv = useContext(DeviceEnvironmentContext);
  const fallbackEnv = useDeviceEnvironment();
  const tier = useFormTier();
  const prefs = useUi((s) => s.prefs);
  const selection = resolveThemeSelection(prefs, useResolvedTheme().appearance);
  const host = useHostTree((s) => s.host);
  const hostStore = useHostStore();
  const librarySettings = useHostTree((s) => s.librarySettings);
  const hostSources = useHostTree((s) => s.hostSources);
  const connection = useHostTree((s) => s.connection);
  const workspaces = useHostTree((s) => s.workspaces);
  const executors = useHostTree((s) => s.executors);
  useExecutorInventory(true, executors[0]?.id);

  const activeHostSource: HostSourceSummary | undefined = useMemo(() => {
    if (!hostSources?.length) return undefined;
    return (
      hostSources.find(
        (s) =>
          s.enabled &&
          s.connection === "live" &&
          (!s.capabilities || s.capabilities.includes("admin")) &&
          (!s.authorization || s.authorization.scope === "full"),
      ) ??
      hostSources.find((s) => s.enabled && s.connection === "live") ??
      hostSources[0]
    );
  }, [hostSources]);
  const connected = activeHostSource
    ? activeHostSource.enabled && activeHostSource.connection === "live"
    : connection === "live";
  const targetHostKey = activeHostSource?.key ?? "local";
  const targetClient =
    (activeHostSource?.key && api.host.directory?.clientForHost?.(activeHostSource.key)) || api.host.client;
  const targetHostKind = activeHostSource ? (activeHostSource.local ? "local" : "remote") : host?.kind;
  const targetRemote = activeHostSource ? !activeHostSource.local : host?.kind === "remote";
  const webStepUp = useWebStepUpStatus(targetClient, api.platform.kind, connected && !targetRemote);
  const canAuth = canManageAgentAuth(
    api.platform.kind,
    targetHostKind,
    targetClient.baseUrl,
    activeHostSource,
    webStepUp.elevated,
  );
  const vaultCredentials = useHostTree((s) => s.vaultCredentials);
  const [localServices, setLocalServices] = useState<DiscoveredLocalService[]>([]);
  const [adoptingLocalId, setAdoptingLocalId] = useState<string | null>(null);
  useEffect(() => {
    if (!connected || !canAuth || !targetClient.vault) {
      setLocalServices([]);
      return;
    }
    let cancelled = false;
    void targetClient.vault
      .status()
      .then((st) => {
        if (!cancelled) setLocalServices(st.localServices.filter((s) => s.healthy && !s.requiresAuth));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [canAuth, connected, targetClient]);
  const pendingLocalServices = useMemo(() => {
    const existing = new Set((vaultCredentials ?? []).map((c) => c.baseUrl?.trim().replace(/\/+$/, "").toLowerCase()));
    return localServices.filter((s) => !existing.has(s.baseUrl.trim().replace(/\/+$/, "").toLowerCase()));
  }, [localServices, vaultCredentials]);

  const env = useMemo(
    () => ctxEnv ?? buildDeviceEnvironment(tier, api.platform.kind, fallbackEnv.input, fallbackEnv.os),
    [ctxEnv, tier, api.platform.kind, fallbackEnv.input, fallbackEnv.os],
  );
  const profile: OnboardingProfile = useMemo(() => {
    if (env.formFactor === "phone") return "phone";
    if (env.formFactor === "tablet") return "tablet";
    return env.runtime === "electron" ? "desktop" : "web-desktop";
  }, [env.formFactor, env.runtime]);

  const isPhone = profile === "phone";
  const isTablet = profile === "tablet";
  const isTouchProfile = isPhone || isTablet;
  const isDesktopApp = profile === "desktop";
  const hasHardwareKeyboard = env.input.keyboardMode === "hardware";
  const hasTrafficLights = !!api.platform.window?.trafficLights;
  const needsTrafficLightClearance = useWindowTrafficLights(api.platform.window);
  const hasTranslucency = !!api.platform.window?.translucency;
  const isHostConnected = connected && Boolean(sourceDisplayName(activeHostSource) || host?.name);
  const hasRemoteHosts = Boolean(api.platform.remoteHosts);
  const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
  const isMobileRemote = isRemoteOnly || (isTouchProfile && !isHostConnected);
  const cssZoom = useCssZoom();
  const kbOpen = useKeyboardValue(env.keyboardAware, cssZoom, (kb) => kb.open);

  const steps = isPhone ? PHONE_STEPS : isTablet || isRemoteOnly ? TABLET_STEPS : DESKTOP_STEPS;
  const hasConnectStep = steps.some((s) => s.id === "connect");

  const resolvedLocale = useLocale();
  const systemLocale = useSystemLocale();
  const companionSummary = useCompanionSummary(null);
  const { config: loadedCompanionConfig } = useSelectedCompanionConfig(
    companionSummary.primaryCompanion?.companionId ?? null,
  );
  const companionPersona = loadedCompanionConfig?.persona ?? companionSummary.config?.persona;
  const { configure, createCompanion, pauseCompanion, resumeCompanion } = useCompanionActions();
  const creatingCompanionRef = useRef(false);

  const initialStepPref = useUi((s) => s.onboardingStep);
  const resolvedInitialStep: StepId =
    initialStepPref === "connect" && steps.some((s) => s.id === "connect") ? "connect" : "welcome";

  const [activeStepId, setActiveStepId] = useState<StepId>(resolvedInitialStep);
  const [seenSteps, setSeenSteps] = useState<ReadonlySet<StepId>>(
    () => new Set<StepId>(["welcome", resolvedInitialStep]),
  );
  const [closing, setClosing] = useState(false);

  // Inline remote Host pairing state (Connect step on Phone & Tablet)
  const [connectShowForm, setConnectShowForm] = useState(false);
  const [inviteInput, setInviteInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [pairSuccess, setPairSuccess] = useState<string | null>(null);
  const [webCamOpen, setWebCamOpen] = useState(false);
  const webCamVideoRef = useRef<HTMLVideoElement>(null);
  const webCamStreamRef = useRef<MediaStream | null>(null);
  const webCamTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Local companion customization draft synced to Host via `companion.configure`
  const [companionConfiguredInFlow, setCompanionConfiguredInFlow] = useState(companionSummary.configured);
  const [companionEnabled, setCompanionEnabled] = useState(companionSummary.enabled);
  const [speciesId, setSpeciesId] = useState(companionSummary.appearance.speciesId);
  const [colorwayId, setColorwayId] = useState(companionSummary.appearance.colorwayId);
  const [companionName, setCompanionName] = useState(companionSummary.name);
  const [showAllSpecies, setShowAllSpecies] = useState(false);
  const [companionSyncState, setCompanionSyncState] = useState<"idle" | "saving" | "saved">("idle");
  const [refreshingExec, setRefreshingExec] = useState(false);
  const companionReady = companionSummary.configured || companionConfiguredInFlow;

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const swipeRef = useRef<{ id: number; x: number; y: number } | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const companionDirtyRef = useRef(false);
  const commitCompanionDefaultsRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (companionSummary.configured) setCompanionConfiguredInFlow(true);
    if (companionDirtyRef.current) return;
    setCompanionEnabled(companionSummary.enabled);
    setSpeciesId(companionSummary.appearance.speciesId);
    setColorwayId(companionSummary.appearance.colorwayId);
    setCompanionName(companionPersona?.name ?? companionSummary.name);
  }, [
    companionSummary.configured,
    companionSummary.enabled,
    companionSummary.appearance.speciesId,
    companionSummary.appearance.colorwayId,
    companionSummary.name,
    companionPersona?.name,
  ]);

  const foundStepIndex = steps.findIndex((s) => s.id === activeStepId);
  const stepIndex = Math.max(foundStepIndex, 0);
  const step = steps[stepIndex] ?? (steps[0] as StepDef);
  const lastIndex = steps.length - 1;

  const selectedSpecies = getCompanionSpecies(speciesId);
  const previewAppearance: CompanionAppearance = useMemo(
    () => ({
      ...companionSummary.appearance,
      speciesId: selectedSpecies.id,
      colorwayId,
      accessoryId:
        selectedSpecies.id === companionSummary.appearance.speciesId
          ? companionSummary.appearance.accessoryId
          : selectedSpecies.defaultAccessoryId,
      customCoatColor: null,
      customImage:
        selectedSpecies.id === companionSummary.appearance.speciesId ? companionSummary.appearance.customImage : null,
      customImageKind:
        selectedSpecies.id === companionSummary.appearance.speciesId
          ? companionSummary.appearance.customImageKind
          : null,
    }),
    [colorwayId, companionSummary.appearance, selectedSpecies],
  );
  const resolvedCompanionName = companionName.trim() || selectedSpecies.defaultPersona[companionSummary.locale].name;
  const { patted, bubble, pat } = usePatReaction(selectedSpecies.id, companionSummary.locale);

  const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archived && w.role !== "companion"), [workspaces]);
  const welcomeExecutors = useMemo(() => sortExecutorsForWelcome(executors), [executors]);
  const readyExecutorsCount = useMemo(
    () => welcomeExecutors.filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial").length,
    [welcomeExecutors],
  );

  const setPrefs = useCallback(
    (patch: Partial<Prefs>) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...patch } })),
    [api.ui],
  );

  const hapticSelection = useCallback(() => {
    triggerHaptic(api.platform, api.ui, "selection");
  }, [api.platform, api.ui]);

  const finish = useCallback(
    (then?: () => void) => {
      if (closing) return;
      const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;
      const commit = () => {
        api.closeOnboarding(true);
        then?.();
      };
      if (reduced) {
        commit();
        return;
      }
      setClosing(true);
      closeTimerRef.current = setTimeout(commit, 170);
    },
    [api, closing],
  );

  const go = useCallback(
    (next: number) => {
      if (closing) return;
      if (next > lastIndex) {
        finish();
        return;
      }
      const clamped = Math.max(0, Math.min(lastIndex, next));
      const target = steps[clamped];
      if (!target) return;
      if (clamped !== stepIndex) {
        if (step.id === "look" && clamped > stepIndex) {
          commitCompanionDefaultsRef.current();
        }
        triggerHaptic(api.platform, api.ui, "selection");
      }
      setActiveStepId(target.id);
      setSeenSteps((prev) => {
        if (prev.has(target.id)) return prev;
        const copy = new Set(prev);
        copy.add(target.id);
        return copy;
      });
    },
    [api.platform, api.ui, closing, finish, lastIndex, step.id, stepIndex, steps],
  );

  const prevStepScrollIdRef = useRef<StepId>(step.id);
  useLayoutEffect(() => {
    if (prevStepScrollIdRef.current === step.id) return;
    prevStepScrollIdRef.current = step.id;
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
    containerRef.current?.querySelector<HTMLElement>(".ob-scroll h1")?.focus({ preventScroll: true });
  }, [step.id]);

  const goToStep = useCallback(
    (id: StepId, opts?: { openPairForm?: boolean }) => {
      if (opts?.openPairForm) setConnectShowForm(true);
      const idx = steps.findIndex((s) => s.id === id);
      if (idx >= 0) go(idx);
    },
    [go, steps],
  );

  useEffect(() => {
    mountedRef.current = true;
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    requestAnimationFrame(() => {
      containerRef.current?.querySelector<HTMLElement>(".ob-scroll h1")?.focus({ preventScroll: true });
    });
    return () => {
      mountedRef.current = false;
      if (savedTimerRef.current) {
        clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      const opener = returnFocusRef.current;
      if (opener && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || api.overlays.hasOverlay()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        finish();
        return;
      }
      const target = e.target as Element | null;
      if (target?.closest?.("input, textarea, select, [contenteditable='true'], [role='slider']")) return;
      if (target?.closest?.("[role='radiogroup']")) return;
      if (e.key === "ArrowRight" && stepIndex < lastIndex) {
        e.preventDefault();
        go(stepIndex + 1);
      } else if (e.key === "ArrowLeft" && stepIndex > 0) {
        e.preventDefault();
        go(stepIndex - 1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [api.overlays, finish, go, lastIndex, stepIndex]);

  const redeemBrowserPairing = useCallback(
    async (rawInput: string) => {
      const trimmed = rawInput.trim();
      if (!trimmed || pairBusy) return;
      setPairBusy(true);
      setPairError(null);
      setPairSuccess(null);
      try {
        const pairCode = extractPairingCode(trimmed);
        if (!pairCode) {
          setPairError(t("err.invalidInput"));
          triggerHaptic(api.platform, api.ui, "error");
          return;
        }
        await api.host.client.pair(pairCode);
        if (api.host.getState().connection === "unauthorized") {
          api.host.stop();
          api.host.start();
        }
        if (api.host.directory) {
          await api.host.directory.recheck(undefined, { reason: "manual" });
        } else {
          await api.host.recheck?.();
        }
        if (!mountedRef.current) return;
        setInviteInput("");
        setConnectShowForm(false);
        setPairSuccess(t("host.registered"));
        triggerHaptic(api.platform, api.ui, "success");
      } catch (err) {
        if (!mountedRef.current) return;
        setPairError(formatUserError(err, t));
        triggerHaptic(api.platform, api.ui, "error");
      } finally {
        if (mountedRef.current) setPairBusy(false);
      }
    },
    [api.host, api.platform, api.ui, pairBusy, t],
  );

  const stopWebCam = useCallback(() => {
    if (webCamTimerRef.current !== null) {
      clearInterval(webCamTimerRef.current);
      webCamTimerRef.current = null;
    }
    if (webCamStreamRef.current) {
      for (const track of webCamStreamRef.current.getTracks()) track.stop();
      webCamStreamRef.current = null;
    }
    if (webCamVideoRef.current) {
      webCamVideoRef.current.srcObject = null;
    }
    setWebCamOpen(false);
  }, []);

  useEffect(() => {
    if (step.id !== "connect" && webCamOpen) stopWebCam();
  }, [step.id, stopWebCam, webCamOpen]);

  useEffect(() => () => stopWebCam(), [stopWebCam]);

  const handleScanQr = useCallback(async () => {
    if (pairBusy) return;
    setPairError(null);
    setPairSuccess(null);
    const scanQrCode = api.platform.device?.scanQrCode;
    if (scanQrCode) {
      try {
        const scanned = await scanQrCode();
        if (!mountedRef.current) return;
        if (scanned?.trim()) {
          setInviteInput(scanned);
          await redeemBrowserPairing(scanned);
          return;
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (
          (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        if (!canUseBrowserCameraQrScanner()) {
          setPairError(formatUserError(err, t));
          triggerHaptic(api.platform, api.ui, "error");
          return;
        }
      }
    }
    if (!canUseBrowserCameraQrScanner()) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      if (!mountedRef.current) {
        for (const tr of stream.getTracks()) tr.stop();
        return;
      }
      webCamStreamRef.current = stream;
      setWebCamOpen(true);
      requestAnimationFrame(() => {
        const video = webCamVideoRef.current;
        if (!video) return;
        video.srcObject = stream;
        void video.play().catch(() => {});
      });
      webCamTimerRef.current = setInterval(() => {
        const video = webCamVideoRef.current;
        if (!video || video.readyState < 2) return;
        void decodeQrFromVideoFrame(video)
          .then((rawValue) => {
            if (!rawValue || !mountedRef.current) return;
            stopWebCam();
            setInviteInput(rawValue);
            void redeemBrowserPairing(rawValue);
          })
          .catch(() => {});
      }, 280);
    } catch (err) {
      stopWebCam();
      if (!mountedRef.current) return;
      setPairError(formatUserError(err, t));
      triggerHaptic(api.platform, api.ui, "error");
    }
  }, [api.platform, api.ui, pairBusy, redeemBrowserPairing, stopWebCam, t]);

  useEffect(() => {
    if (!isTouchProfile) return;
    const onDeepLink = (ev: Event) => {
      const detail = (ev as CustomEvent<{ invite?: string; pairCode?: string }>).detail;
      const incoming = detail?.invite ?? detail?.pairCode;
      if (!incoming) return;
      setInviteInput(incoming);
      goToStep("connect", { openPairForm: true });
    };
    window.addEventListener("ramulus:deep-link", onDeepLink);
    return () => window.removeEventListener("ramulus:deep-link", onDeepLink);
  }, [goToStep, isTouchProfile]);

  const syncCompanion = useCallback(
    async (next: { enabled: boolean; species: string; colorway: string; name: string }) => {
      if (!connected) return;
      const sp = getCompanionSpecies(next.species);
      const basePersona = defaultPersonaForSpecies(sp.id, companionSummary.locale);
      const cleanName = next.name.trim() || basePersona.name;
      const targetCompanionId =
        companionSummary.primaryCompanion?.companionId ?? companionSummary.companion?.companionId;
      if (!targetCompanionId) {
        if (!next.enabled || creatingCompanionRef.current) return;
        creatingCompanionRef.current = true;
        setCompanionSyncState("saving");
        try {
          const created = await createCompanion(
            {
              name: cleanName,
              isPrimary: true,
              pinned: true,
              appearance: {
                speciesId: sp.id,
                colorwayId: next.colorway,
                accessoryId: sp.defaultAccessoryId,
                customCoatColor: null,
                customImage: null,
                customImageKind: null,
              },
              persona: {
                name: cleanName,
                tone: basePersona.tone,
                greeting: basePersona.greeting.replace(basePersona.name, cleanName),
                rules: basePersona.rules,
              },
            },
            { silent: true },
          );
          if (!mountedRef.current) return;
          if (!created.error) {
            setCompanionSyncState("saved");
            if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
            savedTimerRef.current = setTimeout(() => {
              savedTimerRef.current = null;
              if (mountedRef.current) setCompanionSyncState("idle");
            }, 1800);
          } else {
            setCompanionSyncState("idle");
          }
        } finally {
          creatingCompanionRef.current = false;
        }
        return;
      }
      setCompanionSyncState("saving");
      const outcome = await configure(targetCompanionId, {
        configured: true,
        appearance: {
          speciesId: sp.id,
          colorwayId: next.colorway,
          accessoryId:
            sp.id === companionSummary.appearance.speciesId
              ? companionSummary.appearance.accessoryId
              : sp.defaultAccessoryId,
          customCoatColor: null,
          customImage: sp.id === companionSummary.appearance.speciesId ? companionSummary.appearance.customImage : null,
          customImageKind:
            sp.id === companionSummary.appearance.speciesId ? companionSummary.appearance.customImageKind : null,
        },
        persona: {
          name: cleanName,
          tone: companionPersona?.tone || basePersona.tone,
          greeting: basePersona.greeting.replace(basePersona.name, cleanName),
          rules: companionPersona?.rules.length ? companionPersona.rules : basePersona.rules,
        },
      });
      if (!outcome.error && next.enabled !== companionSummary.enabled) {
        await (next.enabled ? resumeCompanion(targetCompanionId) : pauseCompanion(targetCompanionId));
      }
      if (!mountedRef.current) return;
      if (!outcome.error) {
        setCompanionSyncState("saved");
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
        savedTimerRef.current = setTimeout(() => {
          savedTimerRef.current = null;
          if (mountedRef.current) setCompanionSyncState("idle");
        }, 1800);
      } else {
        setCompanionSyncState("idle");
      }
    },
    [
      configure,
      connected,
      createCompanion,
      pauseCompanion,
      companionPersona,
      companionSummary.appearance,
      companionSummary.enabled,
      companionSummary.locale,
      companionSummary.companion?.companionId,
      companionSummary.primaryCompanion?.companionId,
      resumeCompanion,
    ],
  );

  commitCompanionDefaultsRef.current = () => {
    if (!companionEnabled) return;
    setCompanionConfiguredInFlow(true);
    if (!companionSummary.configured && !companionDirtyRef.current) {
      companionDirtyRef.current = true;
      void syncCompanion({ enabled: companionEnabled, species: speciesId, colorway: colorwayId, name: companionName });
    }
  };

  const selectSpecies = (nextSpeciesId: string) => {
    if (nextSpeciesId === speciesId && companionEnabled && companionReady) return;
    companionDirtyRef.current = true;
    setCompanionConfiguredInFlow(true);
    hapticSelection();
    const sp = getCompanionSpecies(nextSpeciesId);
    const nextColorway = sp.defaultColorwayId;
    const prevDefault = getCompanionSpecies(speciesId).defaultPersona[companionSummary.locale].name;
    const nextName =
      !companionName.trim() || companionName.trim() === prevDefault
        ? sp.defaultPersona[companionSummary.locale].name
        : companionName;
    setSpeciesId(sp.id);
    setColorwayId(nextColorway);
    setCompanionName(nextName);
    setCompanionEnabled(true);
    void syncCompanion({ enabled: true, species: sp.id, colorway: nextColorway, name: nextName });
  };

  const selectColorway = (nextColorwayId: string) => {
    if (nextColorwayId === colorwayId && companionEnabled && companionReady) return;
    companionDirtyRef.current = true;
    setCompanionConfiguredInFlow(true);
    hapticSelection();
    setColorwayId(nextColorwayId);
    setCompanionEnabled(true);
    void syncCompanion({ enabled: true, species: speciesId, colorway: nextColorwayId, name: companionName });
  };

  const toggleCompanionEnabled = () => {
    companionDirtyRef.current = true;
    hapticSelection();
    const next = !companionEnabled;
    if (next) setCompanionConfiguredInFlow(true);
    setCompanionEnabled(next);
    void syncCompanion({ enabled: next, species: speciesId, colorway: colorwayId, name: companionName });
  };

  const handleCompanionNameChange = (value: string) => {
    companionDirtyRef.current = true;
    setCompanionName(value);
  };

  const commitCompanionName = () => {
    companionDirtyRef.current = true;
    setCompanionConfiguredInFlow(true);
    void syncCompanion({ enabled: companionEnabled, species: speciesId, colorway: colorwayId, name: companionName });
  };

  const refreshExecutors = async () => {
    if (refreshingExec) return;
    setRefreshingExec(true);
    try {
      await api.host.client.refreshExecutors();
    } catch {
      // Host store surfaces connection/error details cleanly
    } finally {
      if (mountedRef.current) setRefreshingExec(false);
    }
  };

  const onPointerDownStage = (e: RPointerEvent<HTMLElement>) => {
    if (e.pointerType !== "touch") return;
    if (swipeRef.current || !e.isPrimary) {
      swipeRef.current = null;
      return;
    }
    const target = e.target as Element | null;
    if (
      target?.closest?.(
        "button, a, input, textarea, select, [contenteditable], [role='slider'], .ob-ai-list, .ob-species-grid, .rdir, .ob-connect-form, .host-pair-flow, .ob-rpv-frame, .ob-foot",
      )
    ) {
      return;
    }
    swipeRef.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
  };
  const onPointerUpStage = (e: RPointerEvent<HTMLElement>) => {
    const start = swipeRef.current;
    swipeRef.current = null;
    if (!start || start.id !== e.pointerId) return;
    const dx = e.clientX - start.x;
    const dy = Math.abs(e.clientY - start.y);
    if (Math.abs(dx) > 68 && Math.abs(dx) > dy * 1.4) {
      if (dx < 0 && stepIndex < lastIndex) go(stepIndex + 1);
      else if (dx > 0 && stepIndex > 0) go(stepIndex - 1);
    }
  };
  const onPointerCancelStage = (e: RPointerEvent<HTMLElement>) => {
    if (swipeRef.current?.id === e.pointerId) {
      swipeRef.current = null;
    }
  };
  const onTouchCancelStage = () => {
    swipeRef.current = null;
  };

  const platformBadge = isPhone
    ? t("ob.platform.mobile")
    : isTablet
      ? t("ob.platform.tablet")
      : isDesktopApp
        ? t("ob.platform.desktop")
        : isRemoteOnly && !isHostConnected
          ? t("ob.platform.webRemote")
          : t("ob.platform.web");
  const platformIcon: IconName = isPhone ? "phone" : isTablet ? "tablet" : isDesktopApp ? "monitor" : "globe";
  const hostDisplayName =
    sourceDisplayName(activeHostSource) ||
    host?.name ||
    (isMobileRemote && !isHostConnected ? t("ob.connect.remoteHostFallback") : t("ob.ws.hostFallback"));

  const companionSummaryLabel = !companionReady
    ? t("rail.companion")
    : companionEnabled
      ? t("ob.companion.sumOn", { name: resolvedCompanionName, species: selectedSpecies.name[companionSummary.locale] })
      : t("ob.companion.sumOff");

  const railPreset = detectRailPreset(prefs.rail);
  const railEntryCount = countVisibleRailEntries(prefs.rail);
  const layoutSummary = !prefs.rail.visible
    ? t("ob.layout.sumOff")
    : railPreset === "full"
      ? t("ob.layout.sumFull", { n: railEntryCount })
      : railPreset === "focused"
        ? t("ob.layout.sumFocused", { n: railEntryCount })
        : t("ob.layout.sumCustom", { n: railEntryCount });

  const typoPreset = detectTypographyPreset(
    prefs.typography,
    prefs.textScale,
    prefs.editor.fontSize,
    prefs.terminal.fontSize,
  );
  const typoPresetLabel =
    typoPreset === "custom" ? t("set.typo.presetCustom") : t(`set.typo.preset.${typoPreset}` as MessageKey);
  const densityLabel =
    prefs.typography.density === "compact"
      ? t("set.appearance.densityCompact")
      : prefs.typography.density === "comfortable"
        ? t("set.appearance.densityComfortable")
        : t("set.appearance.densityStandard");

  const summaries: Partial<Record<StepId, string>> = {
    welcome: isMobileRemote
      ? isHostConnected
        ? t("ob.connect.connected", { name: hostDisplayName })
        : t("ob.welcome.mobileStatusUnpaired")
      : t("ob.welcome.aiReady", { n: readyExecutorsCount }),
    connect: isHostConnected ? t("ob.connect.connected", { name: hostDisplayName }) : t("ob.connect.skip"),
    look: t("ob.look.sum", {
      palette: selection.custom?.name ?? t(`appearance.palette.${selection.palette}`),
      mode: t(`appearance.${prefs.appearance}`),
      companion: companionSummaryLabel,
    }),
    typography: t("ob.typo.sum", {
      preset: typoPresetLabel,
      size: prefs.typography.proseSize,
      density: densityLabel,
    }),
    layout: layoutSummary,
  };

  const handleStartChatting = () => {
    finish(() => {
      if (activeWorkspaces.length > 0) api.actions.newAgent();
    });
  };

  const handleConfigureProviders = () => {
    if (canAuth && targetClient.vault) {
      openAddCredentialDialog(api, { client: targetClient, isRemote: targetRemote });
    } else {
      finish(() => api.openSettings("providers"));
    }
  };

  const handleSignInExecutor = (exec: ExecutorInfo) => {
    if (canAuth) {
      openAuthWizard(api, { executor: exec, hostKey: targetHostKey, remoteHost: targetRemote });
    } else {
      finish(() => api.openSettings("agents"));
    }
  };

  return (
    <div
      ref={containerRef}
      className={`ob${closing ? " is-closing" : ""}`}
      data-tier={env.tier}
      data-profile={profile}
      data-form-factor={env.formFactor}
      data-platform={api.platform.kind}
      data-lights={needsTrafficLightClearance ? "on" : "off"}
      data-drag={api.platform.window?.draggableTitleBar ? "on" : "off"}
      data-step={step.id}
      data-kb-open={kbOpen ? "true" : undefined}
      role="dialog"
      aria-modal="true"
      aria-label={t("ob.dialogLabel")}
    >
      <header className="ob-top">
        <div className="ob-top-brand">
          <span className="ob-top-mark" aria-hidden="true">
            <BrandMark size={22} nightly={api.platform.distribution === "nightly"} />
          </span>
          <b className="ob-top-name">Ramulus</b>
          <span className="ob-top-plat">
            <Icon name={platformIcon} cls="xs" />
            <span>{platformBadge}</span>
          </span>
        </div>

        <div className="ob-stepper" role="tablist" aria-label={t("ob.stepsNav")}>
          {steps.map((s, idx) => {
            const cur = idx === stepIndex;
            const done = !cur && (seenSteps.has(s.id) || idx < stepIndex);
            const state = cur ? "cur" : done ? "done" : "todo";
            return (
              <button
                key={s.id}
                type="button"
                role="tab"
                className="ob-step-pill"
                aria-selected={cur}
                aria-label={t(s.label)}
                data-st={state}
                onClick={() => go(idx)}
              >
                <span className="ob-step-idx num" aria-hidden="true">
                  {done ? <Icon name="check" cls="xs" /> : idx + 1}
                </span>
                <span className="ob-step-lbl">{t(s.label)}</span>
              </button>
            );
          })}
          <span className="ob-top-mobile-meta" aria-hidden="true">
            <span className="ob-top-step-label">{t(step.label)}</span>
            <span className="ob-top-count num">{t("ob.stepCounter", { cur: stepIndex + 1, total: steps.length })}</span>
          </span>
        </div>

        <div className="ob-top-actions">
          <button
            type="button"
            className="btn ghost sm ob-lang-pill"
            aria-label={t("ob.atmo.lang")}
            aria-haspopup="menu"
            onClick={(e) => {
              hapticSelection();
              api.overlays.menu(
                e.currentTarget,
                buildLanguageMenuItems({
                  pref: prefs.locale,
                  systemLocale,
                  t,
                  onSelect: (next) => {
                    hapticSelection();
                    setPrefs({ locale: next });
                  },
                }),
                { align: "end", cls: "lang-menu" },
              );
            }}
          >
            <Icon name="globe" cls="xs" />
            <span lang={resolvedLocale}>{getLocaleMeta(resolvedLocale).shortLabel}</span>
            <Icon name="down" cls="xs" />
          </button>
        </div>
      </header>

      {/* Main Centered Architectural Stage */}
      <main
        className="ob-stage"
        onPointerDown={onPointerDownStage}
        onPointerUp={onPointerUpStage}
        onPointerCancel={onPointerCancelStage}
        onTouchStart={(e) => {
          if (e.touches.length > 1) swipeRef.current = null;
        }}
        onTouchCancel={onTouchCancelStage}
      >
        <div className="ob-sheet">
          <div className="ob-scroll ob-body" ref={scrollRef}>
            <div className={`ob-step ob-step-${step.id}`} key={step.id}>
              {step.id === "welcome" ? (
                <WelcomeStep
                  profile={profile}
                  isMobileRemote={isMobileRemote}
                  isHostConnected={isHostConnected}
                  hostName={hostDisplayName}
                  canManageProviders={canAuth && connected}
                  executors={welcomeExecutors}
                  readyCount={readyExecutorsCount}
                  refreshing={refreshingExec}
                  compact={isPhone}
                  railVisible={prefs.rail.visible}
                  onRefresh={() => void refreshExecutors()}
                  onSignInExecutor={handleSignInExecutor}
                  pendingLocalServices={pendingLocalServices}
                  adoptingLocalId={adoptingLocalId}
                  onAdoptLocalService={async (svc) => {
                    if (!targetClient.vault || adoptingLocalId) return;
                    setAdoptingLocalId(svc.id);
                    try {
                      const created = await targetClient.vault.create({
                        label: svc.name,
                        kind: "custom_gateway",
                        provider: svc.kind,
                        secrets: { apiKey: "local" },
                        baseUrl: svc.baseUrl,
                      });
                      await targetClient.vault.verify(created.id).catch(() => {});
                      api.overlays.toast(t("ob.welcome.localServicesAdopted", { name: svc.name }), { kind: "ok" });
                    } catch (err) {
                      api.overlays.toast(formatUserError(err, t), { kind: "err" });
                    } finally {
                      setAdoptingLocalId(null);
                    }
                  }}
                />
              ) : null}

              {step.id === "connect" ? (
                <ConnectStep
                  profile={profile}
                  platformKind={api.platform.kind}
                  hostName={hostDisplayName}
                  connected={connected}
                  isHostConnected={isHostConnected}
                  hostKey={activeHostSource?.key}
                  workspaces={activeWorkspaces}
                  hasRemoteHosts={hasRemoteHosts}
                  canScanQr={typeof api.platform.device?.scanQrCode === "function" || canUseBrowserCameraQrScanner()}
                  webCamOpen={webCamOpen}
                  webCamVideoRef={webCamVideoRef}
                  onCloseWebCam={stopWebCam}
                  showPairForm={connectShowForm}
                  inviteInput={inviteInput}
                  pairBusy={pairBusy}
                  pairError={pairError}
                  pairSuccess={pairSuccess}
                  onTogglePairForm={() => {
                    hapticSelection();
                    setConnectShowForm((v) => !v);
                    setPairError(null);
                    setPairSuccess(null);
                  }}
                  onInviteChange={(val) => {
                    setInviteInput(val);
                    if (pairError) setPairError(null);
                    if (pairSuccess) setPairSuccess(null);
                  }}
                  onSubmitInvite={() => void redeemBrowserPairing(inviteInput)}
                  onScanQr={() => void handleScanQr()}
                  onRemotePaired={() => {
                    setInviteInput("");
                    setPairSuccess(t("host.registered"));
                  }}
                />
              ) : null}

              {step.id === "look" ? (
                <LookAndCompanionStep
                  profile={profile}
                  locale={companionSummary.locale}
                  prefs={prefs}
                  setPrefs={setPrefs}
                  hasTranslucency={hasTranslucency}
                  hasTrafficLights={hasTrafficLights}
                  appearance={previewAppearance}
                  speciesId={speciesId}
                  colorwayId={colorwayId}
                  companionName={companionName}
                  resolvedCompanionName={resolvedCompanionName}
                  companionEnabled={companionEnabled}
                  showAllSpecies={showAllSpecies}
                  syncState={companionSyncState}
                  connected={connected}
                  patted={patted}
                  bubble={bubble}
                  compact={isPhone}
                  onHapticSelect={hapticSelection}
                  onThemeChange={(patch, ev) => {
                    hapticSelection();
                    transitionThemePrefs(api.ui, patch, ev, {
                      setWindowAppearance: api.platform.window?.setAppearance,
                    });
                  }}
                  onPat={pat}
                  onToggleShowAll={() => setShowAllSpecies((v) => !v)}
                  onSelectSpecies={selectSpecies}
                  onSelectColorway={selectColorway}
                  onNameChange={handleCompanionNameChange}
                  onNameCommit={commitCompanionName}
                  onToggleEnabled={toggleCompanionEnabled}
                  onJumpToConnect={hasConnectStep ? () => goToStep("connect", { openPairForm: true }) : undefined}
                />
              ) : null}

              {step.id === "typography" ? (
                <TypographyStep
                  profile={profile}
                  prefs={prefs}
                  setPrefs={setPrefs}
                  onApplyPreset={(id) => {
                    hapticSelection();
                    api.ui.getState().set((s) => ({ prefs: applyTypographyPresetToPrefs(s.prefs, id) }));
                  }}
                  onHapticSelect={hapticSelection}
                />
              ) : null}

              {step.id === "layout" ? (
                <WorkspaceLayoutStep
                  profile={profile}
                  prefs={prefs}
                  setPrefs={setPrefs}
                  dests={api.dests}
                  companionAppearance={previewAppearance}
                  companionReady={companionReady}
                  companionEnabled={companionEnabled}
                  companionName={resolvedCompanionName}
                  hasTrafficLights={hasTrafficLights}
                  hasHardwareKeyboard={hasHardwareKeyboard}
                  onHapticSelect={hapticSelection}
                />
              ) : null}

              {step.id === "ready" ? (
                <ReadyStep
                  profile={profile}
                  isMobileRemote={isMobileRemote}
                  isHostConnected={isHostConnected}
                  hasHardwareKeyboard={hasHardwareKeyboard}
                  steps={steps}
                  appearance={previewAppearance}
                  showCompanion={companionReady && companionEnabled}
                  companionName={resolvedCompanionName}
                  patted={patted}
                  onPat={pat}
                  summaries={summaries}
                  executors={executors}
                  readyExecutorsCount={readyExecutorsCount}
                  connected={connected}
                  librarySettings={librarySettings ?? DEFAULT_LIBRARY_SETTINGS}
                  recommendRouting={targetClient.deviceGrant ? undefined : targetClient.recommendCapabilityRouting}
                  onAdoptRouting={async (nextRouting) => {
                    const baseSettings = librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
                    const res = await runCommand(
                      hostStore,
                      "library.settings.update",
                      { settings: { ...baseSettings, capabilityRouting: nextRouting } },
                      newCommandId(),
                    );
                    if (res.error) {
                      api.overlays.toast(res.error, { kind: "err" });
                      return false;
                    }
                    api.overlays.toast(t("ob.ready.routing.adoptedToast"), { kind: "ok" });
                    return true;
                  }}
                  onExploreSuites={() => finish(() => openLibrarySection(api, "suites"))}
                  onHapticTap={() => triggerHaptic(api.platform, api.ui, "light")}
                  onJump={(idx) => go(idx)}
                  agentSetup={
                    !isMobileRemote || (isHostConnected && canAuth)
                      ? {
                          configureKey: handleConfigureProviders,
                          manageAgents: () => finish(() => api.openSettings("agents")),
                        }
                      : undefined
                  }
                  onAddFolder={() => finish(() => api.actions.addWorkspace())}
                  onPairDevice={() => {
                    if (hasConnectStep) {
                      goToStep("connect", { openPairForm: true });
                    } else {
                      finish(() => api.openSettings("peers"));
                    }
                  }}
                  onGoCompanion={() => api.requestCompanionPreview(() => finish(() => api.go("companion")))}
                  onOpenCliAndSkills={
                    !isTouchProfile ? () => finish(() => api.openSettings("system", "sys.cli.section")) : undefined
                  }
                />
              ) : null}
            </div>
          </div>
          <footer className="ob-foot" inert={closing}>
            <button type="button" className="btn ghost ob-later" data-act="ob-skip" onClick={() => finish()}>
              <span>{stepIndex === lastIndex ? t("ob.close") : t("ob.skip")}</span>
              {!isPhone && hasHardwareKeyboard ? <Kbd k="Esc" size="sm" /> : null}
            </button>
            {stepIndex > 0 ? (
              <button
                type="button"
                className="btn ghost ob-foot-back"
                aria-label={t("ob.back")}
                onClick={() => go(stepIndex - 1)}
              >
                <Icon name="back" cls="sm" />
                <span>{t("ob.back")}</span>
              </button>
            ) : null}
            <button
              type="button"
              className="btn primary ob-foot-pri"
              onClick={step.id === "ready" ? handleStartChatting : () => go(stepIndex + 1)}
            >
              <span>
                {t(
                  step.id === "welcome"
                    ? "ob.welcome.start"
                    : step.id === "connect" && !isHostConnected
                      ? "ob.connect.skip"
                      : step.id === "ready"
                        ? isMobileRemote && !isHostConnected
                          ? "ob.ready.enter"
                          : "ob.ready.startChatting"
                        : "ob.next",
                )}
              </span>
              <Icon name={step.id === "ready" ? "check" : "arrowR"} cls="sm" />
            </button>
          </footer>
        </div>
      </main>
    </div>
  );
}

/* ── Step 1: Welcome + Connect AI ────────────────────────────────────────────── */

function OnboardingAccountIdentity({ user }: { user: CloudUser }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const { avatarUrl, displayName, plan } = user;
  return (
    <div className="ob-account-identity">
      <span className="rm-acct-avatar is-sm" aria-hidden="true">
        {avatarUrl && avatarUrl !== failedUrl ? (
          <img src={avatarUrl} alt="" referrerPolicy="no-referrer" onError={() => setFailedUrl(avatarUrl)} />
        ) : (
          cloudUserInitials(displayName)
        )}
      </span>
      <b className="ell" title={displayName}>
        {displayName}
      </b>
      <span className="rm-acct-badge">{plan.toUpperCase()}</span>
    </div>
  );
}

function WelcomeAccount() {
  const api = useShell();
  const t = useT();
  const account = useCloudAccountState();
  if (account.hostStatus?.enabled === false) return null;
  const user = activeCloudUser(account);

  return (
    <div className="ob-welcome-account">
      {user ? (
        <OnboardingAccountIdentity user={user} />
      ) : (
        <>
          <button type="button" className="btn" aria-haspopup="dialog" onClick={() => openCloudSignInDialog(api)}>
            <Icon name="user" cls="sm" />
            <span>{t("cloudAccount.signInCta")}</span>
          </button>
          <span>{t("cloudAccount.optionalBadge")}</span>
        </>
      )}
    </div>
  );
}

function WelcomeStep({
  profile,
  isMobileRemote,
  isHostConnected,
  hostName,
  canManageProviders,
  executors,
  readyCount,
  refreshing,
  compact,
  railVisible,
  onRefresh,
  onSignInExecutor,
  pendingLocalServices,
  adoptingLocalId,
  onAdoptLocalService,
}: {
  profile: OnboardingProfile;
  isMobileRemote: boolean;
  isHostConnected: boolean;
  hostName: string;
  canManageProviders: boolean;
  executors: ExecutorInfo[];
  readyCount: number;
  refreshing: boolean;
  compact: boolean;
  railVisible: boolean;
  onRefresh: () => void;
  onSignInExecutor: (exec: ExecutorInfo) => void;
  pendingLocalServices: readonly DiscoveredLocalService[];
  adoptingLocalId: string | null;
  onAdoptLocalService: (svc: DiscoveredLocalService) => void | Promise<void>;
}) {
  const t = useT();
  const nightly = useShell().platform.distribution === "nightly";
  const checking = refreshing || executors.some((e) => e.readiness.status === "probing");
  const listRef = useRef<HTMLDivElement>(null);
  const { fade, onScroll } = useListScrollFade(
    listRef,
    `${isHostConnected}:${executors.length}:${pendingLocalServices.length}`,
  );

  return (
    <div className="ob-welcome-grid">
      <div className="ob-welcome-copy">
        <span className="ob-eyebrow">
          {t(
            isMobileRemote
              ? profile === "phone" || profile === "tablet"
                ? "ob.welcome.mobileEyebrow"
                : "ob.welcome.remoteEyebrow"
              : "ob.welcome.eyebrow",
          )}
        </span>
        <h1 tabIndex={-1}>{t(nightly ? "nightly.firstRun.title" : "ob.welcome.title")}</h1>
        <p className="ob-lead">{t(isMobileRemote ? "ob.welcome.mobileLead" : "ob.welcome.lead")}</p>
        <WelcomeAccount />

        {isMobileRemote && !isHostConnected ? (
          <section
            className="ob-mobile-welcome-card"
            aria-label={t(
              profile === "phone" || profile === "tablet" ? "ob.welcome.mobileCardTitle" : "ob.welcome.remoteCardTitle",
            )}
          >
            <div className="ob-ai-head">
              <b>
                {t(
                  profile === "phone" || profile === "tablet"
                    ? "ob.welcome.mobileCardTitle"
                    : "ob.welcome.remoteCardTitle",
                )}
              </b>
              <span className="tag att">{t("ob.welcome.mobileStatusUnpaired")}</span>
            </div>
            <ul className="ob-mobile-pillars">
              <li className="ob-mobile-pillar">
                <span className="ob-mobile-pillar-ic" aria-hidden="true">
                  <Icon name="monitor" cls="sm" />
                </span>
                <div className="ob-mobile-pillar-copy">
                  <b>{t("ob.welcome.mobileP1Title")}</b>
                  <small>{t("ob.welcome.mobileP1Desc")}</small>
                </div>
              </li>
              <li className="ob-mobile-pillar">
                <span className="ob-mobile-pillar-ic" aria-hidden="true">
                  <Icon name="globe" cls="sm" />
                </span>
                <div className="ob-mobile-pillar-copy">
                  <b>{t("ob.welcome.mobileP2Title")}</b>
                  <small>{t("ob.welcome.mobileP2Desc")}</small>
                </div>
              </li>
              <li className="ob-mobile-pillar">
                <span className="ob-mobile-pillar-ic" aria-hidden="true">
                  <Icon name="sparkles" cls="sm" />
                </span>
                <div className="ob-mobile-pillar-copy">
                  <b>{t("ob.welcome.mobileP3Title")}</b>
                  <small>{t("ob.welcome.mobileP3Desc")}</small>
                </div>
              </li>
            </ul>
          </section>
        ) : (
          <section className="ob-ai-card" aria-label={t("set.agents")}>
            <div className="ob-ai-head">
              <b>{isMobileRemote ? t("ob.connect.connected", { name: hostName }) : t("set.agents")}</b>
              {isMobileRemote ? (
                <span className="tag ok">{t("conn.live")}</span>
              ) : checking && !readyCount ? (
                <SurfacePending variant="inline" labelKey="agents.store.probing" />
              ) : executors.length > 0 ? (
                <span className={`tag${readyCount > 0 ? " ok" : " att"}`}>
                  {t("ob.agents.readyCount", { ready: readyCount, total: executors.length })}
                </span>
              ) : null}
              <button
                type="button"
                className="btn ghost xs ob-ai-refresh"
                disabled={refreshing}
                aria-label={t("ob.agents.refresh")}
                onClick={onRefresh}
              >
                <Icon name="reload" cls="xs" />
              </button>
            </div>

            {isMobileRemote ? (
              <p className="ob-ai-empty">{t("ob.welcome.mobileConnectedHint", { name: hostName })}</p>
            ) : null}

            {executors.length > 0 || pendingLocalServices.length > 0 ? (
              <div
                className="ob-ai-list"
                ref={listRef}
                tabIndex={fade.top || fade.bottom ? 0 : undefined}
                data-fade-top={fade.top}
                data-fade-bottom={fade.bottom}
                onScroll={onScroll}
              >
                {executors.length > 0 ? (
                  <ul aria-label={t("ob.agents.detected")}>
                    {executors.map((exec) => {
                      const [chipLabel, chipTone] = statusChip(t, exec);
                      const needsLogin = exec.readiness.status === "needs-login";
                      return (
                        <li key={exec.id} className="ob-ai-row">
                          <span className="ob-exec-ic" aria-hidden="true">
                            <ExecLogo executor={exec.id} />
                          </span>
                          <span className="ob-row-t">
                            <b>
                              <span className="ell">{exec.name}</span>
                            </b>
                          </span>
                          {needsLogin && (!isMobileRemote || canManageProviders) ? (
                            <button type="button" className="btn xs" onClick={() => onSignInExecutor(exec)}>
                              {t("agents.store.pill.signIn")}
                            </button>
                          ) : exec.readiness.status === "probing" ? (
                            <SurfacePending variant="value" labelKey="agents.store.probing" />
                          ) : (
                            <span className={`set-status ${chipTone}`}>{chipLabel}</span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {pendingLocalServices.map((svc) => (
                  <div key={svc.id} className="ob-ai-row ob-ai-row-disc">
                    <span className="ob-exec-ic" aria-hidden="true">
                      <ProviderLogo provider={svc.kind} kind="custom_gateway" />
                    </span>
                    <span className="ob-row-t">
                      <b className="ob-disc-title">
                        {t("ob.welcome.localServicesBanner", { name: svc.name, count: svc.models.length })}
                      </b>
                    </span>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={adoptingLocalId !== null}
                      onClick={() => void onAdoptLocalService(svc)}
                    >
                      {t("ob.welcome.localServicesAdopt")}
                    </button>
                  </div>
                ))}
              </div>
            ) : !checking ? (
              <p className="ob-ai-empty">{t("ob.agents.empty")}</p>
            ) : null}
          </section>
        )}
      </div>

      <div className="ob-welcome-art">
        <WelcomeHeroArt profile={profile} executors={executors} compact={compact} railVisible={railVisible} />
      </div>
    </div>
  );
}

/* ── Step 2 (Phone & Tablet): Inline Remote Host Connect ─────────────────────── */

function ConnectStep({
  profile,
  platformKind,
  hostName,
  connected,
  isHostConnected,
  hostKey,
  workspaces,
  hasRemoteHosts,
  canScanQr,
  webCamOpen,
  webCamVideoRef,
  onCloseWebCam,
  showPairForm,
  inviteInput,
  pairBusy,
  pairError,
  pairSuccess,
  onTogglePairForm,
  onInviteChange,
  onSubmitInvite,
  onScanQr,
  onRemotePaired,
}: {
  profile: OnboardingProfile;
  platformKind: "desktop" | "web" | "mobile";
  hostName: string;
  connected: boolean;
  isHostConnected: boolean;
  hostKey: string | undefined;
  workspaces: readonly Workspace[];
  hasRemoteHosts: boolean;
  canScanQr: boolean;
  webCamOpen: boolean;
  webCamVideoRef: RefObject<HTMLVideoElement | null>;
  onCloseWebCam: () => void;
  showPairForm: boolean;
  inviteInput: string;
  pairBusy: boolean;
  pairError: string | null;
  pairSuccess: string | null;
  onTogglePairForm: () => void;
  onInviteChange: (value: string) => void;
  onSubmitInvite: () => void;
  onScanQr: () => void;
  onRemotePaired: (key: string) => void;
}) {
  const t = useT();
  const inviteId = useId();
  const showInlinePairing = !isHostConnected || showPairForm;
  const [remotePairing, setRemotePairing] = useState(false);
  const { directory } = useHostStore();
  const agents = useHostTree((s) => s.agents);
  const bridgeAgents = useMemo(() => {
    if (!connected) return [];
    const workspaceIds = new Set(
      workspaces.filter((ws) => !hostKey || directory?.sourceForWorkspace(ws.id)?.key === hostKey).map((ws) => ws.id),
    );
    return agents.filter((agent) => !agent.archived && workspaceIds.has(agent.workspaceId));
  }, [agents, connected, directory, hostKey, workspaces]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmitInvite();
  };

  return (
    <div className="ob-split ob-connect-split">
      <div className="ob-main">
        <h1 tabIndex={-1}>{t("ob.connect.title")}</h1>
        <p className="ob-lead">{t(hasRemoteHosts ? "ob.connect.sub" : "ob.connect.webSub")}</p>

        <div className="ob-connect-stack">
          {isHostConnected ? (
            <div className="ob-connect-card is-connected">
              <div className="ob-connect-head">
                <span className="ob-connect-ic is-ok" aria-hidden="true">
                  <Icon name="check" cls="sm" />
                </span>
                <div className="ob-connect-copy">
                  <div className="ob-connect-title-row">
                    <b>{t("ob.connect.connected", { name: hostName })}</b>
                    <span className="tag ok ob-connect-badge">{t("conn.live")}</span>
                  </div>
                  <small>{t("ob.connect.connectedSub")}</small>
                </div>
              </div>
              {hasRemoteHosts ? (
                <div className="ob-connect-card-acts">
                  <button type="button" className="btn sm ghost" onClick={onTogglePairForm}>
                    <Icon name={showPairForm ? "x" : "plus"} cls="xs" />
                    <span>{showPairForm ? t("common.cancel") : t("host.addRemote")}</span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {pairSuccess && !hasRemoteHosts ? (
            <div className="notice ok" role="status">
              <Icon name="check" cls="sm" />
              <span>{pairSuccess}</span>
            </div>
          ) : null}

          {showInlinePairing ? (
            hasRemoteHosts ? (
              <PairHostFlow
                mode="embedded"
                initialInvite={inviteInput || undefined}
                onPairingChange={setRemotePairing}
                onPaired={onRemotePaired}
              />
            ) : (
              <>
                {canScanQr ? (
                  <button
                    type="button"
                    className="host-scan-hero ob-connect-scan"
                    disabled={pairBusy}
                    onClick={onScanQr}
                  >
                    <span className="host-scan-hero-ic" aria-hidden="true">
                      {pairBusy ? <span className="spin" /> : <Icon name="camera" cls="md" />}
                    </span>
                    <span className="host-scan-hero-copy">
                      <b>{t("ob.connect.scanQr")}</b>
                      <small>{t("ob.connect.scanQrSub")}</small>
                    </span>
                    <span className="host-scan-hero-go" aria-hidden="true">
                      <Icon name="arrowR" cls="sm" />
                    </span>
                  </button>
                ) : null}

                {webCamOpen ? <HostQrCameraViewfinder videoRef={webCamVideoRef} onCancel={onCloseWebCam} /> : null}

                <div className="ob-connect-card ob-connect-paste">
                  <form className="ob-connect-form" onSubmit={handleSubmit}>
                    <label className="ob-label" htmlFor={inviteId}>
                      {t("ob.connect.webPasteLabel")}
                    </label>
                    <div className="ob-connect-input-row">
                      <input
                        id={inviteId}
                        className="input mono"
                        value={inviteInput}
                        placeholder={t("ob.connect.webPlaceholder")}
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        enterKeyHint="go"
                        disabled={pairBusy}
                        onChange={(e) => onInviteChange(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="btn primary ob-connect-submit"
                        disabled={pairBusy || !inviteInput.trim()}
                      >
                        {pairBusy ? <span className="spin" aria-hidden="true" /> : null}
                        <span>{t("ob.connect.pairNow")}</span>
                      </button>
                    </div>
                    {pairError ? (
                      <div className="notice err" role="alert">
                        <Icon name="info" cls="sm" />
                        <span>{pairError}</span>
                      </div>
                    ) : null}
                  </form>
                </div>
              </>
            )
          ) : null}

          <Disclosure variant="card" className="ob-net-guide-disc" summary={t("ob.connect.networkGuideSummary")}>
            <HostNetworkGuide defaultTab="tailscale" variant="inline" />
          </Disclosure>

          {!isHostConnected ? (
            <Disclosure variant="card" className="ob-net-guide-disc" summary={t("remoteStart.onboardingNoHostToggle")}>
              <RemoteStartSurface variant="onboarding" />
            </Disclosure>
          ) : null}
        </div>
      </div>

      <aside className="ob-pv ob-connect-pv" aria-label={t("ob.ws.hostCardTitle")}>
        <HostBridgeArt
          platformKind={platformKind}
          profile={profile}
          compact={profile === "phone"}
          hostName={hostName}
          connected={connected}
          pairing={pairBusy || remotePairing}
          agents={bridgeAgents}
        />
      </aside>
    </div>
  );
}

/* ── Step 2/3: Appearance, Material & Companion ─────────────────────────────── */

function LookAndCompanionStep({
  profile,
  locale,
  prefs,
  setPrefs,
  hasTranslucency,
  hasTrafficLights,
  appearance,
  speciesId,
  colorwayId,
  companionName,
  resolvedCompanionName,
  companionEnabled,
  showAllSpecies,
  syncState,
  connected,
  patted,
  bubble,
  compact,
  onHapticSelect,
  onThemeChange,
  onPat,
  onToggleShowAll,
  onSelectSpecies,
  onSelectColorway,
  onNameChange,
  onNameCommit,
  onToggleEnabled,
  onJumpToConnect,
}: {
  profile: OnboardingProfile;
  locale: Locale;
  prefs: Prefs;
  setPrefs: (p: Partial<Prefs>) => void;
  hasTranslucency: boolean;
  hasTrafficLights: boolean;
  appearance: CompanionAppearance;
  speciesId: string;
  colorwayId: string;
  companionName: string;
  resolvedCompanionName: string;
  companionEnabled: boolean;
  showAllSpecies: boolean;
  syncState: "idle" | "saving" | "saved";
  connected: boolean;
  patted: boolean;
  bubble: string | null;
  compact: boolean;
  onHapticSelect: () => void;
  onThemeChange: (patch: ThemeTransitionPatch, origin?: { x: number; y: number } | HTMLElement | null) => void;
  onPat: () => void;
  onToggleShowAll: () => void;
  onSelectSpecies: (id: string) => void;
  onSelectColorway: (id: string) => void;
  onNameChange: (val: string) => void;
  onNameCommit: () => void;
  onToggleEnabled: () => void;
  onJumpToConnect?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const systemLocale = useSystemLocale();
  const { appearance: resolvedAppearance } = useResolvedTheme();
  const dark = resolvedAppearance === "dark";
  const previewGlass = dark ? prefs.darkGlass : prefs.glass;
  const reduced = usePrefersReducedTransparency();
  const selection = resolveThemeSelection(prefs, resolvedAppearance);
  const paletteGroup = useId();
  const nameId = useId();
  const cardPointer = useRef<{ palette: Palette; x: number; y: number } | null>(null);
  const isTouchProfile = profile === "phone" || profile === "tablet";
  const glassLabel = t(hasTranslucency ? "ob.atmo.glass" : "appearance.glass");

  const setGlass = (value: number) => setPrefs(glassPatch(dark, compact, { frame: value, stage: null }));
  const canApplySample = !hasTranslucency && (prefs.backdrop === "none" || prefs.backdrop === "aurora");
  const sampleActive = prefs.backdrop === "aurora";
  const sampleLabel = t("ob.atmo.useSample", { name: t("appearance.backdrop.aurora") });
  // Follow the onboarding sheet’s single column breakpoint so the preview
  // stays next to the palette controls in both reading and keyboard order.
  const inlineMaterial = useViewport().w <= 1020 || compact;
  const stageOverride = compact ? null : dark ? prefs.darkStageGlass : prefs.stageGlass;
  const material = (
    <section className="ob-material" aria-label={glassLabel} data-aurora-preview="">
      <AtmospherePreview
        profile={profile}
        zoom={isTouchProfile ? TEXT_SCALE_FACTOR[prefs.textScale] : prefs.zoom}
        trafficLights={hasTrafficLights}
        rail={prefs.rail}
      />
      {reduced ? (
        <p className="ob-plat-note">{t("set.appearance.reducedTransparency")}</p>
      ) : (
        <div className="ob-material-controls">
          <div className="ob-material-head">
            <span className="ob-label">{glassLabel}</span>
            <fieldset className="ob-seg" aria-label={glassLabel}>
              {GLASS_STOPS.map(([name, key]) => {
                const preset = glassPreset(name, dark, compact);
                return (
                  <button
                    type="button"
                    key={name}
                    aria-pressed={
                      previewGlass === preset.frame &&
                      (stageOverride === preset.stage || (name === "solid" && stageOverride === 0))
                    }
                    data-level={preset.frame}
                    onClick={() => {
                      onHapticSelect();
                      setPrefs(glassPatch(dark, compact, preset));
                    }}
                  >
                    <span className="ob-material-dot" aria-hidden="true" />
                    {t(key)}
                  </button>
                );
              })}
            </fieldset>
          </div>
          <RangeSlider
            label={glassLabel}
            value={previewGlass}
            min={0}
            max={100}
            step={5}
            unit="%"
            onChange={setGlass}
          />
          {canApplySample ? (
            <label className="ob-material-sample">
              <span className="ob-material-swatch" aria-hidden="true" />
              <span>{sampleLabel}</span>
              <button
                className="switch"
                type="button"
                role="switch"
                aria-checked={sampleActive}
                aria-label={sampleLabel}
                disabled={!sampleActive && !previewGlass && !stageOverride}
                onClick={() => {
                  onHapticSelect();
                  setPrefs({ backdrop: sampleActive ? "none" : "aurora" });
                }}
              />
            </label>
          ) : null}
        </div>
      )}
    </section>
  );

  const modes: [Appearance, IconName, MessageKey][] = [
    ["system", "monitor", "appearance.system"],
    ["light", "sun", "appearance.light"],
    ["dark", "moon", "appearance.dark"],
  ];

  const currentSpecies = getCompanionSpecies(speciesId);
  const visibleSpecies = showAllSpecies
    ? COMPANION_SPECIES
    : COMPANION_SPECIES.filter((s) => FEATURED_SPECIES.includes(s.id) || s.id === speciesId);

  return (
    <div className="ob-split ob-look-split">
      <div className="ob-main">
        <div className="ob-h-row">
          <h1 tabIndex={-1}>{t("ob.look.title")}</h1>
          {syncState !== "idle" ? (
            <span className={`tag${syncState === "saved" ? " ok" : " run"}`} role="status" aria-live="polite">
              {t(syncState === "saved" ? "ob.companion.saved" : "ob.companion.saving")}
            </span>
          ) : null}
        </div>
        <p className="ob-lead">{t("ob.look.lead")}</p>

        {/* Language & Appearance */}
        <div className="ob-look-row-pair">
          <div className="ob-field">
            <span className="ob-label">{t("ob.atmo.mode")}</span>
            <fieldset className="ob-seg" aria-label={t("ob.atmo.mode")}>
              {modes.map(([mode, icon, label]) => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={prefs.appearance === mode}
                  onClick={(e) => onThemeChange({ appearance: mode }, e.currentTarget)}
                >
                  <Icon name={icon} cls="xs" />
                  <span>{t(label)}</span>
                </button>
              ))}
            </fieldset>
          </div>

          <div className="ob-field ob-look-lang-field">
            <span className="ob-label">{t("ob.atmo.lang")}</span>
            <LanguagePickerTrigger
              pref={prefs.locale}
              resolvedLocale={locale}
              label={t("ob.atmo.lang")}
              block
              hasPopup="menu"
              onClick={(e) => {
                onHapticSelect();
                api.overlays.menu(
                  e.currentTarget,
                  buildLanguageMenuItems({
                    pref: prefs.locale,
                    systemLocale,
                    t,
                    onSelect: (next) => {
                      if (prefs.locale === next) return;
                      onHapticSelect();
                      setPrefs({ locale: next });
                    },
                  }),
                  { align: "start", cls: "lang-menu" },
                );
              }}
            />
          </div>
        </div>

        {/* 6 Curated Palettes */}
        <div className="ob-field">
          <span className="ob-label">{t("ob.atmo.palette")}</span>
          <div className="ob-themes" role="radiogroup" aria-label={t("ob.atmo.palette")}>
            {OB_PALETTES.map((v) => (
              <label
                key={v}
                className="theme-card ob-theme-card"
                onPointerDown={(e) => {
                  cardPointer.current = { palette: v, x: e.clientX, y: e.clientY };
                }}
              >
                <input
                  type="radio"
                  name={paletteGroup}
                  checked={!selection.custom && selection.palette === v}
                  onChange={(e) => {
                    const pt = cardPointer.current?.palette === v ? cardPointer.current : null;
                    cardPointer.current = null;
                    onThemeChange(
                      selection.selectPalette(v),
                      pt ? { x: pt.x, y: pt.y } : e.currentTarget.closest("label"),
                    );
                  }}
                />
                <span className="theme-prev" data-tv={v} aria-hidden="true">
                  <span className="tp-sb" />
                  <span className="tp-main">
                    <em />
                    <u />
                    <u />
                  </span>
                </span>
                <span className="theme-card-foot">
                  <b>{t(`appearance.palette.${v}`)}</b>
                  <span className="theme-check" aria-hidden="true">
                    <Icon name="check" cls="xs" />
                  </span>
                </span>
              </label>
            ))}
          </div>
        </div>

        {inlineMaterial ? <div className="ob-mobile-inline-pv">{material}</div> : null}

        {/* Compact Companion Selector Card */}
        <section className="ob-companion-panel" aria-label={t("ob.look.companionSec")}>
          <div className="ob-sec-h">
            <span>{t("ob.look.companionSec")}</span>
            <div className="ob-sec-acts">
              <button type="button" className="link-btn" onClick={onToggleShowAll}>
                {showAllSpecies
                  ? t("ob.companion.lessSpecies")
                  : t("ob.companion.moreSpecies", { n: COMPANION_SPECIES.length })}
              </button>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={companionEnabled}
                aria-label={t("ob.companion.enable")}
                onClick={onToggleEnabled}
              />
            </div>
          </div>

          {!connected ? (
            <div className="ob-plat-note ob-companion-offline-row">
              <Icon name="info" cls="sm" />
              <span className="ob-companion-offline-text">{t("ob.companion.offlineNote")}</span>
              {onJumpToConnect ? (
                <button type="button" className="btn xs primary ob-companion-connect-btn" onClick={onJumpToConnect}>
                  <span>{t("ob.companion.connectFirstBtn")}</span>
                  <Icon name="arrowR" cls="xs" />
                </button>
              ) : null}
            </div>
          ) : null}

          {compact ? (
            <CompanionSanctuaryArt
              appearance={appearance}
              enabled={companionEnabled}
              patted={patted}
              bubble={bubble}
              onPat={onPat}
              compact
              companionName={resolvedCompanionName}
              speciesName={currentSpecies.name[locale]}
            />
          ) : null}

          <fieldset className="ob-species-grid" aria-label={t("ob.companion.species")}>
            {visibleSpecies.map((sp) => {
              const active = sp.id === speciesId;
              return (
                <button
                  key={sp.id}
                  type="button"
                  className="ob-species-card"
                  aria-pressed={active}
                  onClick={() => onSelectSpecies(sp.id)}
                >
                  <CompanionAvatar
                    appearance={{
                      speciesId: sp.id,
                      colorwayId: active ? colorwayId : sp.defaultColorwayId,
                      accessoryId: sp.defaultAccessoryId,
                      customCoatColor: null,
                      customImage: null,
                      customImageKind: null,
                    }}
                    state={active ? "wave" : "idle"}
                    size={32}
                  />
                  <span className="ob-species-name ell">{sp.name[locale]}</span>
                </button>
              );
            })}
          </fieldset>

          <div className="ob-look-companion-meta">
            <div className="ob-field ob-companion-name-field">
              <label className="ob-label" htmlFor={nameId}>
                {t("ob.companion.name")}
              </label>
              <input
                id={nameId}
                className="input ob-name-input"
                value={companionName}
                maxLength={32}
                placeholder={t("ob.companion.namePlaceholder")}
                onChange={(e) => onNameChange(e.target.value)}
                onBlur={onNameCommit}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.currentTarget.blur();
                  }
                }}
              />
            </div>

            <div className="ob-field">
              <span className="ob-label">{t("ob.companion.colorway")}</span>
              <fieldset className="ob-swatches" aria-label={t("ob.companion.colorway")}>
                {currentSpecies.colorways.map((cw) => (
                  <button
                    key={cw.id}
                    type="button"
                    className="ob-swatch"
                    aria-pressed={cw.id === colorwayId}
                    aria-label={cw.name[locale]}
                    data-tip={cw.name[locale]}
                    onClick={() => onSelectColorway(cw.id)}
                  >
                    <span
                      className="ob-swatch-dot"
                      style={{ background: `linear-gradient(135deg, ${cw.swatch[0]} 50%, ${cw.swatch[1]} 50%)` }}
                    />
                  </button>
                ))}
              </fieldset>
            </div>
          </div>
        </section>
      </div>

      {!compact ? (
        <aside className="ob-pv ob-look-pv" aria-label={t("ob.step.look")}>
          {inlineMaterial ? null : material}
          <CompanionSanctuaryArt
            appearance={appearance}
            enabled={companionEnabled}
            patted={patted}
            bubble={bubble}
            onPat={onPat}
            compact={false}
            companionName={resolvedCompanionName}
            speciesName={currentSpecies.name[locale]}
          />
        </aside>
      ) : null}
    </div>
  );
}

/* ── Step 3/4: Typography & Reading Comfort ──────────────────────────────────── */

function TypographyStep({
  profile,
  prefs,
  setPrefs,
  onApplyPreset,
  onHapticSelect,
}: {
  profile: OnboardingProfile;
  prefs: Prefs;
  setPrefs: (p: Partial<Prefs>) => void;
  onApplyPreset: (id: TypographyPresetId) => void;
  onHapticSelect: () => void;
}) {
  const t = useT();
  const presetGroup = useId();
  const isTouchProfile = profile === "phone" || profile === "tablet";
  const typography = prefs.typography;

  useEffect(() => {
    void preloadAllBundledFonts();
  }, []);

  const activePreset = detectTypographyPreset(
    typography,
    prefs.textScale,
    prefs.editor.fontSize,
    prefs.terminal.fontSize,
  );
  const presetLabel =
    activePreset === "custom" ? t("set.typo.presetCustom") : t(`set.typo.preset.${activePreset}` as MessageKey);

  const patchTypo = (patch: Partial<Prefs["typography"]>) => {
    onHapticSelect();
    setPrefs({ typography: { ...typography, ...patch } });
  };

  const isPhone = profile === "phone";

  return (
    <div className="ob-split ob-typo-split">
      <div className="ob-main">
        <div className="ob-h-row">
          <h1 tabIndex={-1}>{t("ob.typo.title")}</h1>
        </div>
        <p className="ob-lead">{t("ob.typo.lead")}</p>

        {isPhone ? (
          <aside className="ob-mobile-typo-pv" aria-label={t("ob.typo.previewHeading")}>
            <TypographyPreviewArt
              typography={typography}
              textScale={prefs.textScale}
              presetLabel={presetLabel}
              compact
            />
          </aside>
        ) : null}

        {/* Aligned hole-free vertical specimen list */}
        <div className="ob-field">
          <span className="ob-label">{t("ob.typo.presetLabel")}</span>
          <div className="ob-typo-presets" role="radiogroup" aria-label={t("ob.typo.presetLabel")}>
            {TYPOGRAPHY_PRESETS.map((preset) => {
              const active = activePreset === preset.id;
              return (
                <label key={preset.id} className={`ob-typo-card${active ? " is-active" : ""}`}>
                  <input type="radio" name={presetGroup} checked={active} onChange={() => onApplyPreset(preset.id)} />
                  <span className="ob-typo-glyph" style={{ fontFamily: preset.previewProseStack }} aria-hidden="true">
                    {t(`set.typo.presetSpecimen.${preset.id}` as MessageKey)}
                  </span>
                  <span className="ob-typo-card-copy">
                    <b>{t(`set.typo.preset.${preset.id}` as MessageKey)}</b>
                    <small>{t(`set.typo.preset.${preset.id}Desc` as MessageKey)}</small>
                  </span>
                  <span className="ob-typo-check" aria-hidden="true">
                    {active ? <Icon name="check" cls="xs" /> : null}
                  </span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="ob-field">
          <span className="ob-label">{t("set.textScale")}</span>
          <fieldset className="ob-seg is-scales" aria-label={t("set.textScale")}>
            {TEXT_SCALES.map((scale) => (
              <button
                key={scale}
                type="button"
                aria-pressed={prefs.textScale === scale}
                onClick={() => {
                  if (prefs.textScale === scale) return;
                  onHapticSelect();
                  setPrefs({ textScale: scale });
                }}
              >
                {t(`set.textScale.${scale}` as MessageKey)}
              </button>
            ))}
          </fieldset>
        </div>

        <div className="ob-typo-controls-row">
          <div className="ob-field ob-typo-size-field">
            <span className="ob-label">{t("ob.typo.proseSize")}</span>
            <div className="ob-typo-stepper">
              <span className="nstep pstep">
                <button
                  type="button"
                  className="nstep-b"
                  aria-label={`${t("ob.typo.proseSize")} −`}
                  disabled={typography.proseSize <= 13}
                  onClick={() => patchTypo({ proseSize: Math.max(13, typography.proseSize - 1) })}
                >
                  <Icon name="minus" cls="sm" />
                </button>
                <span className="nstep-v">
                  <output className="num" aria-live="polite">
                    {typography.proseSize}px
                  </output>
                </span>
                <button
                  type="button"
                  className="nstep-b"
                  aria-label={`${t("ob.typo.proseSize")} +`}
                  disabled={typography.proseSize >= 22}
                  onClick={() => patchTypo({ proseSize: Math.min(22, typography.proseSize + 1) })}
                >
                  <Icon name="plus" cls="sm" />
                </button>
              </span>
            </div>
          </div>

          <div className="ob-field">
            <span className="ob-label">{t("ob.typo.densityLabel")}</span>
            <fieldset className="ob-seg" aria-label={t("ob.typo.densityLabel")}>
              {(
                [
                  ["compact", "set.appearance.densityCompact"],
                  ["standard", "set.appearance.densityStandard"],
                  ["comfortable", "set.appearance.densityComfortable"],
                ] as readonly [UiDensity, MessageKey][]
              ).map(([d, labelKey]) => (
                <button
                  key={d}
                  type="button"
                  aria-pressed={typography.density === d}
                  onClick={() => {
                    if (typography.density === d) return;
                    patchTypo({ density: d });
                  }}
                >
                  {t(labelKey)}
                </button>
              ))}
            </fieldset>
          </div>

          {!isTouchProfile ? (
            <div className="ob-field ob-typo-zoom-field">
              <span className="ob-label">{t("ob.atmo.zoom")}</span>
              <fieldset className="ob-seg" aria-label={t("ob.atmo.zoom")}>
                {OB_ZOOMS.map((z) => (
                  <button
                    key={z}
                    type="button"
                    aria-pressed={prefs.zoom === z}
                    onClick={() => {
                      if (prefs.zoom === z) return;
                      onHapticSelect();
                      setPrefs({ zoom: z });
                    }}
                  >
                    {Math.round(z * 100)}%
                  </button>
                ))}
              </fieldset>
            </div>
          ) : null}
        </div>
        {isPhone ? (
          <div className="ob-plat-note">
            <Icon name="type" cls="sm" />
            <span>{t("ob.typo.moreHint")}</span>
          </div>
        ) : null}
      </div>

      {!isPhone ? (
        <aside className="ob-pv ob-typo-pv" aria-label={t("ob.typo.previewHeading")}>
          <TypographyPreviewArt
            typography={typography}
            textScale={prefs.textScale}
            presetLabel={presetLabel}
            compact={false}
          />
          <div className="ob-plat-note">
            <Icon name="type" cls="sm" />
            <span>{t("ob.typo.moreHint")}</span>
          </div>
        </aside>
      ) : null}
    </div>
  );
}

/* ── Step 4/5 (Desktop & Tablet): Navigation & Rail Layout Showcase ─────────── */

function WorkspaceLayoutStep({
  profile,
  prefs,
  setPrefs,
  dests,
  companionAppearance,
  companionReady,
  companionEnabled,
  companionName,
  hasTrafficLights,
  hasHardwareKeyboard,
  onHapticSelect,
}: {
  profile: OnboardingProfile;
  prefs: Prefs;
  setPrefs: (p: Partial<Prefs>) => void;
  dests: ReturnType<typeof useShell>["dests"];
  companionAppearance: CompanionAppearance;
  companionReady: boolean;
  companionEnabled: boolean;
  companionName: string;
  hasTrafficLights: boolean;
  hasHardwareKeyboard: boolean;
  onHapticSelect: () => void;
}) {
  const t = useT();
  const { appearance: resolvedAppearance } = useResolvedTheme();
  const previewGlass = resolvedAppearance === "dark" ? prefs.darkGlass : prefs.glass;
  const presetGroup = useId();
  const rail = prefs.rail;
  const preset = detectRailPreset(rail);
  const customized = isRailCustomized(rail);
  const entryCount = countVisibleRailEntries(rail);
  const paletteKbd = useShortcutChord("command-palette") ?? "⌘K";

  const selectPreset = (next: RailPresetId) => {
    onHapticSelect();
    setPrefs({ rail: applyRailPreset(next, rail) });
  };

  const toggleVisible = () => {
    onHapticSelect();
    setPrefs({ rail: { ...rail, visible: !rail.visible } });
  };

  const toggleCompanion = () => {
    onHapticSelect();
    setPrefs({ rail: { ...rail, showCompanion: !rail.showCompanion } });
  };

  const toggleGuide = () => {
    onHapticSelect();
    setPrefs({ rail: { ...rail, showGuide: !rail.showGuide } });
  };

  const toggleDest = (dest: RailDest) => {
    if (dest === "workbench") return;
    onHapticSelect();
    const isHidden = rail.hidden.includes(dest);
    const hidden = isHidden ? rail.hidden.filter((d) => d !== dest) : [...rail.hidden, dest];
    setPrefs({ rail: { ...rail, hidden } });
  };

  return (
    <div className="ob-split ob-layout-split">
      <div className="ob-main">
        <div className="ob-h-row">
          <h1 tabIndex={-1}>{t("ob.layout.title")}</h1>
        </div>
        <p className="ob-lead">{t("ob.layout.lead")}</p>

        <div className="ob-sec-h">
          <span>{t("ob.layout.modeLabel")}</span>
          <div className="ob-sec-acts">
            {customized ? (
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  onHapticSelect();
                  setPrefs({ rail: defaultRailPrefs() });
                }}
              >
                {t("set.rail.reset")}
              </button>
            ) : null}
            <label className="ob-inline-switch">
              <span>{t("ob.layout.showRail")}</span>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={rail.visible}
                aria-label={t("ob.layout.showRail")}
                onClick={toggleVisible}
              />
            </label>
          </div>
        </div>

        <div className="ob-rail-presets" role="radiogroup" aria-label={t("set.rail.presets")}>
          {RAIL_PRESETS.map((id) => {
            const active = preset === id;
            return (
              <label key={id} className={`ob-rail-preset-card${active ? " is-active" : ""}`} data-preset={id}>
                <input type="radio" name={presetGroup} checked={active} onChange={() => selectPreset(id)} />
                <span className={`ob-rp-thumb is-${id}`} aria-hidden="true">
                  <span className="ob-rp-rail">
                    <i className="ob-rp-dot on" />
                    <i className="ob-rp-dot" />
                    <i className="ob-rp-dot" />
                    <i className="ob-rp-dot extra" />
                    <i className="ob-rp-dot extra" />
                  </span>
                  <span className="ob-rp-body">
                    <span className="ob-rp-top">
                      <i className="ob-rp-pill" />
                      <i className="ob-rp-av" />
                    </span>
                    <span className="ob-rp-work">
                      <span className="ob-rp-sb" />
                      <span className="ob-rp-stage" />
                    </span>
                  </span>
                </span>
                <span className="ob-rp-copy">
                  <span className="ob-rp-title-row">
                    <b>{t(`set.rail.preset.${id}`)}</b>
                    <span className="ob-rp-check" aria-hidden="true">
                      <Icon name="check" cls="xs" />
                    </span>
                  </span>
                  <small>{t(`set.rail.preset.${id}Desc`)}</small>
                </span>
              </label>
            );
          })}
        </div>

        {rail.visible ? (
          <>
            <div className="ob-sec-h ob-layout-items-head">
              <span>{t("ob.layout.itemsTitle")}</span>
              <span className="tag ok">{t("ob.layout.itemsCount", { n: entryCount })}</span>
            </div>

            <fieldset className="ob-rail-chips" aria-label={t("ob.layout.itemsTitle")}>
              <button
                type="button"
                className={`ob-rail-chip${rail.showCompanion ? " is-on" : ""}`}
                data-rail-item="companion"
                aria-pressed={rail.showCompanion}
                onClick={toggleCompanion}
              >
                <span className="ob-rail-chip-ic" aria-hidden="true">
                  {companionReady ? (
                    <CompanionAvatar
                      appearance={companionAppearance}
                      state={companionEnabled ? "idle" : "sleeping"}
                      size={18}
                    />
                  ) : (
                    <Icon name="companion" cls="xs" />
                  )}
                </span>
                <span className="ob-rail-chip-lbl ell">{companionName}</span>
                <span className="ob-rail-chip-mark" aria-hidden="true">
                  {rail.showCompanion ? <Icon name="check" cls="xs" /> : <Icon name="plus" cls="xs" />}
                </span>
              </button>

              {rail.order.map((destId) => {
                const def = dests[destId];
                if (!def) return null;
                const pinned = destId === "workbench";
                const shown = pinned || !rail.hidden.includes(destId);
                return (
                  <button
                    key={destId}
                    type="button"
                    className={`ob-rail-chip${shown ? " is-on" : ""}${pinned ? " is-pinned" : ""}`}
                    data-rail-item={destId}
                    aria-pressed={shown}
                    disabled={pinned}
                    onClick={() => toggleDest(destId)}
                  >
                    <span className="ob-rail-chip-ic" aria-hidden="true">
                      <Icon name={def.icon} cls="xs" />
                    </span>
                    <span className="ob-rail-chip-lbl ell">{t(def.label)}</span>
                    {pinned ? (
                      <span className="ob-rail-chip-pin">{t("ob.layout.pinned")}</span>
                    ) : (
                      <span className="ob-rail-chip-mark" aria-hidden="true">
                        {shown ? <Icon name="check" cls="xs" /> : <Icon name="plus" cls="xs" />}
                      </span>
                    )}
                  </button>
                );
              })}
            </fieldset>

            <div className="ob-layout-guide-row">
              <span className="ob-layout-guide-copy">
                <Icon name="sparkles" cls="sm" />
                <span>{t("ob.layout.showGuide")}</span>
              </span>
              <button
                type="button"
                className="switch"
                role="switch"
                aria-checked={rail.showGuide}
                aria-label={t("ob.layout.showGuide")}
                onClick={toggleGuide}
              />
            </div>
          </>
        ) : (
          <div className="ob-norail-card">
            <div className="ob-norail-head">
              <span className="ob-norail-ic" aria-hidden="true">
                <Icon name="focusOn" cls="sm" />
              </span>
              <b>{t("ob.layout.noRailTitle")}</b>
            </div>
            <ul className="ob-norail-tips">
              <li>
                <Icon name="companion" cls="xs" />
                <span>{t("ob.layout.noRailTip1")}</span>
              </li>
              <li>
                <Icon name="user" cls="xs" />
                <span>{t("ob.layout.noRailTip2")}</span>
              </li>
              {hasHardwareKeyboard ? (
                <li>
                  <Kbd k={paletteKbd} size="sm" />
                  <span>{t("ob.layout.noRailTip3")}</span>
                </li>
              ) : null}
            </ul>
            <div className="ob-norail-foot">
              <button type="button" className="btn sm" onClick={toggleVisible}>
                <Icon name="panelL" cls="xs" />
                <span>{t("ob.layout.restoreRail")}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      <aside className="ob-pv ob-layout-pv" aria-label={t("ob.step.layout")}>
        <RailLayoutPreview
          profile={profile}
          rail={rail}
          dests={dests}
          companionAppearance={companionAppearance}
          companionReady={companionReady}
          companionEnabled={companionEnabled}
          companionName={companionName}
          glass={previewGlass}
          trafficLights={hasTrafficLights}
        />
      </aside>
    </div>
  );
}

/* ── Final Step: Ready Dashboard ─────────────────────────────────────────────── */

interface GestureCardDef {
  id: string;
  icon: IconName;
  title: MessageKey;
  desc: MessageKey;
}

const PHONE_GESTURE_CARDS: readonly GestureCardDef[] = [
  { id: "back", icon: "arrowR", title: "ob.gestures.phone.back", desc: "ob.gestures.phone.backDesc" },
  { id: "longPress", icon: "hand", title: "ob.gestures.phone.longPress", desc: "ob.gestures.phone.longPressDesc" },
  { id: "sheet", icon: "panelR", title: "ob.gestures.phone.sheet", desc: "ob.gestures.phone.sheetDesc" },
  { id: "swipeRow", icon: "panels", title: "ob.gestures.phone.swipeRow", desc: "ob.gestures.phone.swipeRowDesc" },
];

const TABLET_GESTURE_CARDS: readonly GestureCardDef[] = [
  { id: "edge", icon: "panelL", title: "ob.gestures.tablet.edge", desc: "ob.gestures.tablet.edgeDesc" },
  { id: "longPress", icon: "hand", title: "ob.gestures.phone.longPress", desc: "ob.gestures.phone.longPressDesc" },
  { id: "keyboard", icon: "keyboard", title: "ob.gestures.tablet.keyboard", desc: "ob.gestures.tablet.keyboardDesc" },
];

function computeLocalRecommendedRouting(
  executors: readonly ExecutorInfo[],
  existing?: CapabilityRoutingSettings,
): CapabilityRoutingSettings {
  const readyIds = executors
    .filter((e) => e.readiness.status === "ready" || e.readiness.status === "partial")
    .map((e) => e.id);
  const pick = (preferred: ExecutorId[], exclude?: Set<ExecutorId>): ExecutorId | null => {
    for (const id of preferred) {
      if (readyIds.includes(id) && !exclude?.has(id)) return id;
    }
    return readyIds.find((id) => !exclude?.has(id)) ?? readyIds[0] ?? null;
  };
  const builder = pick(["codex", "claude", "opencode", "pi", "agy"]);
  const planner = pick(["claude", "codex", "agy", "pi"]);
  const scout = pick(["gemini", "claude", "pi", "codex"]);
  const critic = pick(
    ["claude", "codex", "gemini", "agy", "pi"],
    builder && readyIds.length > 1 ? new Set([builder]) : undefined,
  );
  const chronicler = pick(["claude", "gemini", "codex"]);
  const suggested: Record<RoleArchetype, ExecutorId | null> = {
    planner,
    scout,
    builder,
    critic,
    chronicler,
  };
  const slots: CapabilityRoutingSettings["slots"] = {};
  for (const arch of ROLE_ARCHETYPES) {
    const cur = existing?.slots?.[arch];
    slots[arch] = cur?.executor ? cur : { executor: suggested[arch], model: null, effort: null, fallback: "inherit" };
  }
  return {
    enabled: true,
    preferHeterogeneousReview: readyIds.length > 1,
    slots,
    suiteOverrides: existing?.suiteOverrides ?? {},
  };
}

function ReadyStep({
  profile,
  isMobileRemote,
  isHostConnected,
  hasHardwareKeyboard,
  steps,
  appearance,
  showCompanion,
  companionName,
  patted,
  onPat,
  summaries,
  executors,
  readyExecutorsCount,
  connected,
  librarySettings,
  recommendRouting,
  onAdoptRouting,
  onExploreSuites,
  onHapticTap,
  onJump,
  agentSetup,
  onAddFolder,
  onPairDevice,
  onGoCompanion,
  onOpenCliAndSkills,
}: {
  profile: OnboardingProfile;
  isMobileRemote: boolean;
  isHostConnected: boolean;
  hasHardwareKeyboard: boolean;
  steps: readonly StepDef[];
  appearance: CompanionAppearance;
  showCompanion: boolean;
  companionName: string;
  patted: boolean;
  onPat: () => void;
  summaries: Partial<Record<StepId, string>>;
  executors: readonly ExecutorInfo[];
  readyExecutorsCount: number;
  connected: boolean;
  librarySettings: typeof DEFAULT_LIBRARY_SETTINGS;
  recommendRouting?:
    | ((
        options?: { overwriteExisting?: boolean },
        signal?: AbortSignal,
      ) => Promise<{ recommended: CapabilityRoutingSettings }>)
    | undefined;
  onAdoptRouting: (nextRouting: CapabilityRoutingSettings) => Promise<boolean>;
  onExploreSuites: () => void;
  onHapticTap: () => void;
  onJump: (idx: number) => void;
  agentSetup: { configureKey: () => void; manageAgents: () => void } | undefined;
  onAddFolder: () => void;
  onPairDevice: () => void;
  onGoCompanion: () => void;
  onOpenCliAndSkills?: (() => void) | undefined;
}) {
  const api = useShell();
  const t = useT();
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const cloudDisabled = Boolean(cloudAcct.hostStatus && !cloudAcct.hostStatus.enabled);
  const [triedIds, setTriedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [remoteRecommended, setRemoteRecommended] = useState<CapabilityRoutingSettings | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [adopted, setAdopted] = useState(false);
  const newAgentKbd = useShortcutChord("new-agent") ?? "⌘T";
  const paletteKbd = useShortcutChord("command-palette") ?? "⌘K";
  const quickOpenKbd = useShortcutChord("quick-open") ?? "⌘P";
  const settingsKbd = useShortcutChord("open-settings") ?? "⌘,";

  const showMultiRouting = readyExecutorsCount >= 2;
  const fallbackRecommended = useMemo(
    () => (showMultiRouting ? computeLocalRecommendedRouting(executors, librarySettings.capabilityRouting) : null),
    [showMultiRouting, executors, librarySettings.capabilityRouting],
  );

  useEffect(() => {
    if (readyExecutorsCount < 2 || !recommendRouting) {
      setRemoteRecommended(null);
      return;
    }
    const controller = new AbortController();
    void recommendRouting({ overwriteExisting: false }, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setRemoteRecommended(res.recommended);
      })
      .catch(() => {
        if (!controller.signal.aborted) setRemoteRecommended(null);
      });
    return () => controller.abort();
  }, [readyExecutorsCount, recommendRouting]);

  const effectiveRecommended = remoteRecommended ?? fallbackRecommended;

  const reviewRows = useMemo(
    () => steps.map((s, idx) => ({ idx, id: s.id, label: s.label })).filter((row) => row.id !== "ready"),
    [steps],
  );

  const desktopKeys: [string, MessageKey][] = [
    [newAgentKbd, "wb.newAgent"],
    [paletteKbd, "keys.palette"],
    [quickOpenKbd, "keys.files"],
    [settingsKbd, "avatar.settings"],
    ["?", "keys.cheatsheet.title"],
  ];

  const tabletHardwareKeys: [string, MessageKey][] = [
    [paletteKbd, "keys.palette"],
    [newAgentKbd, "wb.newAgent"],
    [quickOpenKbd, "keys.files"],
  ];

  const isPhone = profile === "phone";
  const isTablet = profile === "tablet";
  const gestureCards = isPhone ? PHONE_GESTURE_CARDS : isTablet ? TABLET_GESTURE_CARDS : null;

  const toggleTried = (id: string) => {
    onHapticTap();
    setTriedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="ob-ready">
      <div className="ob-ready-head">
        <ReadyBloomArt appearance={appearance} showCompanion={showCompanion} patted={patted} onPat={onPat} />
        <div className="ob-ready-head-copy">
          <span className="ob-eyebrow">{t("ob.ready.eyebrow")}</span>
          <h1 tabIndex={-1}>{t("ob.ready.title")}</h1>
          <p className="ob-lead">
            {t(isMobileRemote && !isHostConnected ? "ob.ready.mobileUnpairedLead" : "ob.ready.lead")}
          </p>
        </div>
      </div>

      <div className="ob-ready-grid">
        <div className="ob-ready-col">
          <div className="ob-list ob-sum">
            {reviewRows.map((row) => (
              <button key={row.id} type="button" className="ob-row ob-sum-r" onClick={() => onJump(row.idx)}>
                <span className="ob-sum-k">{t(row.label)}</span>
                <span className="ob-sum-v ell">{summaries[row.id] ?? "—"}</span>
                <Icon name="chev" cls="sm" />
              </button>
            ))}
          </div>

          <div className="ob-ready-later">
            <span className="ob-ready-later-lbl">{t("ob.ready.laterTitle")}</span>
            <div className="ob-ready-later-links">
              {!isMobileRemote || isHostConnected ? (
                <button type="button" className="btn ghost sm" onClick={onAddFolder}>
                  <Icon name="folder" cls="xs" />
                  <span>{t("ob.ready.addFolder")}</span>
                </button>
              ) : null}
              <button
                type="button"
                className={`btn sm${isMobileRemote && !isHostConnected ? " primary" : " ghost"}`}
                onClick={onPairDevice}
              >
                <Icon name="phone" cls="xs" />
                <span>
                  {isMobileRemote && !isHostConnected ? t("ob.ready.connectHostCta") : t("ob.ready.pairDevice")}
                </span>
              </button>
              <button type="button" className="btn ghost sm" onClick={onGoCompanion}>
                <Icon name="companion" cls="xs" />
                <span>{showCompanion ? t("ob.ready.goCompanion", { name: companionName }) : t("rail.companion")}</span>
              </button>
              {agentSetup ? (
                <>
                  <button type="button" className="btn ghost sm" onClick={agentSetup.configureKey}>
                    <Icon name="key" cls="xs" />
                    <span>{t("ob.welcome.configureKey")}</span>
                  </button>
                  <button type="button" className="btn ghost sm" onClick={agentSetup.manageAgents}>
                    <Icon name="agent" cls="xs" />
                    <span>{t("ob.welcome.manageAgents")}</span>
                  </button>
                </>
              ) : null}
              {onOpenCliAndSkills ? (
                <button type="button" className="btn ghost sm" onClick={onOpenCliAndSkills}>
                  <Icon name="term" cls="xs" />
                  <span>{t("ob.ready.cliAndSkills")}</span>
                </button>
              ) : null}
            </div>
          </div>

          {!cloudDisabled && cloudUser ? (
            <div className="ob-ready-cloud-card">
              <div className="ob-ready-cloud-copy">
                <OnboardingAccountIdentity user={cloudUser} />
                <p>{t(cloudAcct.syncState === "locked" ? "cloudSync.unlockSub" : "cloudAccount.obReadySignedInSub")}</p>
              </div>
              <div className="ob-ready-cloud-acts">
                {cloudAcct.syncState === "locked" ? (
                  <button
                    type="button"
                    className="btn xs primary"
                    onClick={() => {
                      api.closeOnboarding(true);
                      api.openSettings("data", "cloudSync.title");
                    }}
                  >
                    <Icon name="unlock" cls="xs" />
                    <span>{t("cloudSync.unlockCta")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => {
                      api.closeOnboarding(true);
                      api.openSettings("account");
                    }}
                  >
                    <span>{t("cloudAccount.manageAccount")}</span>
                  </button>
                )}
              </div>
            </div>
          ) : null}
        </div>

        <div className="ob-ready-col">
          {showMultiRouting && effectiveRecommended ? (
            <section className="ob-routing-card" aria-label={t("ob.ready.routing.title")}>
              <div className="ob-routing-head">
                <b>{t("ob.ready.routing.title")}</b>
                <div className="ob-routing-badges">
                  <span className="tag ok">{t("ob.ready.routing.readyCount", { count: readyExecutorsCount })}</span>
                  {effectiveRecommended.preferHeterogeneousReview ? (
                    <span className="orch-pill is-ok">{t("ob.ready.routing.heteroHint")}</span>
                  ) : null}
                </div>
              </div>
              <p className="ob-routing-sub">{t("ob.ready.routing.sub", { count: readyExecutorsCount })}</p>
              <div className="ob-routing-grid">
                {ROLE_ARCHETYPES.map((arch) => {
                  const slotExec = effectiveRecommended.slots?.[arch]?.executor ?? null;
                  const execInfo = slotExec ? executors.find((e) => e.id === slotExec) : undefined;
                  return (
                    <div key={arch} className="ob-routing-slot">
                      <span className="ob-routing-ic" data-archetype={arch} aria-hidden="true">
                        <Icon name={archetypeIcon(arch)} cls="xs" />
                      </span>
                      <div className="ob-routing-copy">
                        <b className="ell">{archetypeLabel(t, arch)}</b>
                        {slotExec ? (
                          <span className="ob-routing-exec">
                            <ExecLogo executor={slotExec} />
                            <span className="ell">{EXECUTOR_NAMES[slotExec] ?? execInfo?.name ?? slotExec}</span>
                          </span>
                        ) : (
                          <small className="ell">{t("library.routing.followInherit")}</small>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="ob-routing-acts">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={adopting || adopted || !connected}
                  onClick={async () => {
                    onHapticTap();
                    setAdopting(true);
                    const ok = await onAdoptRouting(effectiveRecommended);
                    setAdopting(false);
                    if (ok) setAdopted(true);
                  }}
                >
                  <Icon name={adopted ? "check" : "sparkles"} cls="xs" />
                  <span>
                    {adopting
                      ? t("ob.ready.routing.adopting")
                      : adopted
                        ? t("ob.ready.routing.adoptedToast")
                        : t("ob.ready.routing.adoptCta")}
                  </span>
                </button>
                <button type="button" className="btn sm ghost" onClick={onExploreSuites}>
                  <Icon name="suites" cls="xs" />
                  <span>{t("ob.ready.routing.exploreSuitesCta")}</span>
                </button>
              </div>
            </section>
          ) : null}

          {gestureCards ? (
            <div className="ob-ready-guide">
              <div className="ob-sec-h">{t("ob.gestures.title")}</div>
              <div className="ob-gestures-grid" data-gesture-profile={profile}>
                {gestureCards.map((card) => {
                  const tried = triedIds.has(card.id);
                  return (
                    <button
                      key={card.id}
                      type="button"
                      className="ob-gesture-card"
                      aria-pressed={tried}
                      data-tried={tried ? "true" : undefined}
                      onClick={() => toggleTried(card.id)}
                    >
                      <span className="ob-gesture-card-head">
                        <span className="ob-gesture-ic" aria-hidden="true">
                          <Icon name={card.icon} cls="sm" />
                        </span>
                        <b className="ob-gesture-title">{t(card.title)}</b>
                        {tried ? (
                          <span className="ob-gesture-check" aria-hidden="true">
                            <Icon name="check" cls="xs" />
                          </span>
                        ) : null}
                      </span>
                      <small className="ob-gesture-desc">{t(card.desc)}</small>
                    </button>
                  );
                })}
              </div>

              {isTablet && hasHardwareKeyboard ? (
                <div className="ob-keys ob-tablet-keys">
                  {tabletHardwareKeys.map(([chord, label]) => (
                    <span key={label} className="ob-key-chip">
                      <Kbd k={chord} size="sm" />
                      <span>{t(label)}</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ) : (
            <div className="ob-ready-guide">
              <div className="ob-sec-h">{t("ob.ready.keysTitle")}</div>
              <div className="ob-keys">
                {desktopKeys.map(([chord, label]) => (
                  <span key={label} className="ob-key-chip">
                    <Kbd k={chord} size="sm" />
                    <span>{t(label)}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="ob-ready-extra">
        <span className="ob-retrigger-note">
          <span>{t(isPhone ? "ob.ready.gestureReopen" : "ob.ready.retriggerNote")}</span>
        </span>
      </div>
    </div>
  );
}
