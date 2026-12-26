// <Workbench store platform />: the shared Workbench mounted by Desktop, Mobile and Web/H5.

import { consumePendingOAuthPkce, createCloudClient, type HostStore, loadStoredCloudSession } from "@ramulus/client";
import {
  type CompanionMessageRef,
  companionPreviewText,
  computeDndUntilPreset,
  isActiveNotification,
  isBlockingAttention,
  isDndActive,
  isUnreadNotification,
  isUrgentNotificationKind,
  isWithinQuietHours,
  type NotificationRecord,
  parseRamulusUri,
} from "@ramulus/core";
import { createLazyI18n, getLocaleMeta, type I18n, resolveLocalePreference } from "@ramulus/i18n/runtime";
import {
  memo,
  type ReactNode,
  type RefObject,
  StrictMode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { resolveCompanionFromList, toCompanionRef } from "./companion/companion-ref.ts";
import { openCompanionViewTab } from "./companion/keys.ts";
import { findDeepLinkAgent, openCompanionMessageRef } from "./companion/open-ref.ts";
import { pairCodeFromLocation, reconnectPairedHost } from "./connection-helpers.ts";
import { companionDestination } from "./destinations/companion.tsx";
import { computerDestination } from "./destinations/computer/index.tsx";
import { historyDestination } from "./destinations/history.tsx";
import { libraryDestination } from "./destinations/library.tsx";
import { plansDestination } from "./destinations/plans.tsx";
import { specDestination } from "./destinations/spec.tsx";
import { HostProvider, runCommand, useHostStore, useHostTree } from "./host.tsx";
import { I18nProvider, useResolvedLocale, useT } from "./i18n.tsx";
import { useStableAgents } from "./model/agent-projection.ts";
import { isVirtualFileRoot } from "./model/file-reference.ts";
import { purgeGitHubAvatars } from "./model/github-avatar.ts";
import { findDeepLinkCompanion, findDeepLinkSchedule, openRamulusUri } from "./model/ramulus-navigation.ts";
import { useSettingsControl } from "./model/settings-control.ts";
import {
  bindLocalHostToCloudOnce,
  broadcastCloudAuthUpdated,
  refreshCloudDirectoryAndHeal,
  useCloudDirectoryRouteHealing,
} from "./model/use-cloud-account.ts";
import { useCloudE2eeSync } from "./model/use-cloud-e2ee-sync.ts";
import { useAgentNotifications } from "./model/use-notifications.ts";
import { usePreferencesSync } from "./model/use-prefs-sync.ts";
import { usePrefersReducedTransparency, useResolvedTheme } from "./model/use-resolved-theme.ts";
import {
  type DesktopNotificationClickPayload,
  type DesktopOpenFilePayload,
  type DesktopQuickEntryPayload,
  type DesktopTrayAction,
  type DesktopTrayCustomPalette,
  type DesktopTrayItem,
  type DesktopTrayState,
  isRemoteOnlyPlatform,
  type WorkbenchPlatform,
} from "./platform.ts";
import { registerActivePlatform } from "./platform-io.ts";
import { SettingsPending } from "./settings/SettingsPending.tsx";
import { createShellApi, DRAFT_PREFIX, draftKey, observeArchivedAgentTabs, type ShellApi } from "./shell/api.ts";
import { resolveDisplayScale, ShellContext, setActiveCssZoom, syncViewportNow, useFormTier } from "./shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext, useInputModality } from "./shell/environment.ts";
import { Shell } from "./shell/Shell.tsx";
import type { DestDef } from "./shell/types.ts";
import { type DraftMaterial, draftBlobStore } from "./state/draft-store.ts";
import { ensureBundledFontsLoaded } from "./state/font-loader.ts";
import { activeKey, createGroup } from "./state/layout.ts";
import {
  answerScope,
  checkAnswerReceipt,
  OUTBOX_STORAGE_KEY,
  outboxStore,
  setOutboxStorageKey,
  useAllOutboxAnswers,
} from "./state/outbox-store.ts";
import {
  READING_WIDTH_VALUE,
  requiredBundledFonts,
  resolveCodeFontStack,
  resolveProseFontStack,
  resolveTerminalFontStack,
  resolveUiFontStack,
} from "./state/typography.ts";
import {
  createUiStore,
  type DestId,
  deriveCustomThemeTokens,
  newId,
  resolveActiveCustomThemePreset,
  syncCustomThemeBootCache,
  TEXT_SCALE_FACTOR,
  UiContext,
  useShortcutChord,
  useUi,
  useUiStore,
} from "./state/ui-store.ts";
import { openVideoStudio } from "./studio/entry.ts";
import { useStudioOutlet } from "./studio/float.ts";
import { PALETTE_CHROME_COLORS, resolveEffectiveGlass, resolveEffectiveStageGlass } from "./theme-chrome.ts";
import {
  applyCustomThemeToDocument,
  applyThemeAttributes,
  registerSystemChromeBridge,
  resolveEffectivePalette,
  syncSystemChromeColor,
} from "./theme-transition.ts";
import { BackdropPhoto } from "./ui/BackdropPhoto.tsx";
import { ErrorBoundary } from "./ui/errors.tsx";
import { deferredSurface } from "./ui/lazy-chunk.tsx";
import { OverlayLayer, OverlayProvider, useOverlays } from "./ui/overlays.tsx";
import { createWorkbenchActions, currentWs, openAgentDraftWithContext } from "./workbench/actions.tsx";
import { workbenchDest } from "./workbench/index.tsx";
import { openWorkspaceFile } from "./workbench/model/file-navigation.ts";
import { clearFileSessions } from "./workbench/model/file-sessions.ts";
import { ImageLightboxProvider } from "./workbench/rich/ImageLightbox.tsx";
import { MediaPreviewProvider } from "./workbench/rich/MediaPreviewOverlay.tsx";
import { mediaUrlPool } from "./workbench/rich/media-pool.ts";
import { isWindowInactive, subscribeWindowInactive } from "./workbench/use-now.ts";

export interface WorkbenchProps {
  store: HostStore;
  platform: WorkbenchPlatform;
  /** i18next instance; defaults to a fresh one following the saved language. */
  i18n?: I18n;
  /** localStorage key for UI preferences and layout; null keeps them in memory only. */
  storageKey?: string | null;
  /** Optional read-only localStorage key to inherit visual/locale preferences when `storageKey` is null (e.g. Demo Mode). */
  seedPrefsFromKey?: string | null;
  /** Marks the Host data as synthetic (fixture client) with a badge in the title bar. */
  synthetic?: boolean;
  /** Start and stop the store with the Workbench (default true). */
  manageStore?: boolean;
  /** Open the immersive onboarding walkthrough automatically when the user has not completed it yet (default false). */
  autoOnboard?: boolean;
}

const Onboarding = deferredSurface(
  () => import("./onboarding/Onboarding.tsx").then((m) => ({ default: m.Onboarding })),
  null,
);
// This only opens a dialog. A full-height Suspense fallback would push the shell below the viewport.
const NightlyFirstRun = deferredSurface(
  () => import("./onboarding/NightlyFirstRun.tsx").then((m) => ({ default: m.NightlyFirstRun })),
  null,
);
const PairingScreen = deferredSurface(() => import("./connection.tsx").then((m) => ({ default: m.PairingScreen })));
const PairRoute = deferredSurface(() => import("./connection.tsx").then((m) => ({ default: m.PairRoute })));
const Settings = deferredSurface(
  () => import("./settings/Settings.tsx").then((m) => ({ default: m.Settings })),
  <SettingsPending />,
);

/** Preloads lazy Onboarding surface (used for smooth first-run entry and synchronous test setup). */
export const preloadOnboarding = (): Promise<void> => Onboarding.preload();

/** Preloads lazy Settings dialog (used for hover prewarming and deterministic test setup). */
export const preloadSettings = (): Promise<void> => Settings.preload();

const destinations = {
  workbench: workbenchDest(),
  computer: computerDestination,
  companion: companionDestination,
  history: historyDestination,
  plans: plansDestination,
  spec: specDestination,
  library: libraryDestination,
} satisfies Record<DestId, DestDef>;

function contrastTextForHex(hex: string): string {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const toLin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const lum = 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
  return lum > 0.42 ? "#1b201d" : "#ffffff";
}

/** True when a custom hex accent is near-achromatic so links cannot rely on hue alone to stand out from prose. */
export function isAchromaticHex(hex: string): boolean {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  return Math.max(r, g, b) - Math.min(r, g, b) < 0.08;
}

function headerHeightForDensity(density: "compact" | "standard" | "comfortable"): number {
  return density === "compact" ? 40 : density === "comfortable" ? 48 : 44;
}

/** Applies palette, dual dark palette, accent tint, 4-role typography, density, display scale, reading width, and system chrome to :root. */
function ThemeSync({ platform, persistBootCache }: { platform: WorkbenchPlatform; persistBootCache: boolean }) {
  const prefs = useUi((s) => s.prefs);
  const theme = prefs.theme;
  const darkTheme = prefs.darkTheme;
  const customThemes = prefs.customThemes;
  const customThemeId = prefs.customThemeId;
  const darkCustomThemeId = prefs.darkCustomThemeId;
  const appearance = prefs.appearance;
  const accentColor = prefs.accentColor;
  const typography = prefs.typography;
  const editorFontSize = prefs.editor.fontSize;
  const editorLineHeight = prefs.editor.lineHeight;
  const glass = prefs.glass;
  const darkGlass = prefs.darkGlass;
  // Compact layouts have one slider. Keep desktop overrides saved, but don't
  // let a hidden override keep native blur or a photo active on a phone.
  const mobile = useFormTier() === "mobile";
  const stageGlass = mobile ? null : prefs.stageGlass;
  const darkStageGlass = mobile ? null : prefs.darkStageGlass;
  const setMica = platform.window?.setMica;
  const backdrop = prefs.backdrop === "mica" && !setMica ? "none" : prefs.backdrop;
  const stageScale = prefs.stageScale;
  const { appearance: observedAppearance } = useResolvedTheme();
  const resolvedAppearance: "light" | "dark" =
    appearance === "dark" || appearance === "light" ? appearance : observedAppearance;
  const effectiveGlass = resolveEffectiveGlass(glass, darkGlass, resolvedAppearance);
  const effectiveStageGlass = resolveEffectiveStageGlass(
    glass,
    darkGlass,
    stageGlass,
    darkStageGlass,
    resolvedAppearance,
  );
  const dualPalette = darkTheme !== null;
  const lightCustomPreset = useMemo(
    () => resolveActiveCustomThemePreset(customThemes, customThemeId, darkCustomThemeId, dualPalette, "light"),
    [customThemes, customThemeId, darkCustomThemeId, dualPalette],
  );
  const darkCustomPreset = useMemo(
    () => resolveActiveCustomThemePreset(customThemes, customThemeId, darkCustomThemeId, dualPalette, "dark"),
    [customThemes, customThemeId, darkCustomThemeId, dualPalette],
  );
  const activeCustomPreset = resolvedAppearance === "dark" ? darkCustomPreset : lightCustomPreset;
  const activeCustomTokens = useMemo(
    () =>
      activeCustomPreset
        ? deriveCustomThemeTokens(
            resolvedAppearance === "dark" ? activeCustomPreset.dark : activeCustomPreset.light,
            resolvedAppearance,
          )
        : null,
    [activeCustomPreset, resolvedAppearance],
  );
  const zoom = prefs.zoom;
  const textScale = prefs.textScale;
  const fontSmoothing = prefs.fontSmoothing;
  const locale = useResolvedLocale(prefs.locale);
  const density = typography.density;
  const translucency = !!platform.window?.translucency;
  const setWindowAppearance = platform.window?.setAppearance;
  const setWindowTranslucency = platform.window?.setTranslucency;
  const setWindowZoomFactor = platform.window?.setZoomFactor;
  const setSystemChrome = platform.window?.setSystemChrome;
  const reducedTransparency = usePrefersReducedTransparency();
  const lastTranslucencySyncRef = useRef<{ enabled: boolean; bgColor: string } | null>(null);

  useLayoutEffect(() => {
    registerActivePlatform(platform);
    registerSystemChromeBridge(setSystemChrome);
    return () => {
      registerSystemChromeBridge(undefined);
      registerActivePlatform(null);
    };
  }, [platform, setSystemChrome]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const { effectiveZoom, nativeZoom, cssZoom } = resolveDisplayScale(zoom, Boolean(setWindowZoomFactor));
    setActiveCssZoom(cssZoom);
    root.style.setProperty("--native-zoom", String(nativeZoom));
    root.style.setProperty("--css-zoom", String(cssZoom));
    if (setWindowZoomFactor) {
      root.style.zoom = "";
      setWindowZoomFactor(nativeZoom, headerHeightForDensity(density));
      syncViewportNow();
    } else {
      root.style.zoom = cssZoom === 1 ? "" : String(cssZoom);
    }
    window.dispatchEvent(
      new CustomEvent("ramulus:zoom-change", { detail: { zoom: effectiveZoom, nativeZoom, cssZoom } }),
    );
  }, [zoom, setWindowZoomFactor, density]);

  useEffect(
    () => () => {
      const root = document.documentElement;
      root.style.zoom = "";
      root.style.removeProperty("--native-zoom");
      root.style.removeProperty("--css-zoom");
      setActiveCssZoom(1);
    },
    [],
  );

  const surfaceGlass = reducedTransparency ? 0 : effectiveGlass / 100;
  const stageGlassUnit = reducedTransparency ? 0 : effectiveStageGlass / 100;
  const nativeActive = translucency && (surfaceGlass > 0 || stageGlassUnit > 0);
  const backdropActive =
    !reducedTransparency && !nativeActive && backdrop !== "none" && (surfaceGlass > 0 || stageGlassUnit > 0);
  const requestMica = backdropActive && backdrop === "mica";
  const windowBackground =
    activeCustomTokens?.sidebar ??
    PALETTE_CHROME_COLORS[resolveEffectivePalette(theme, darkTheme, resolvedAppearance)][resolvedAppearance].sidebar;

  // Keep the fallback canvas until DWM is ready. A late acknowledgement
  // must never reveal the desktop behind a different preset or an opaque frame.
  useLayoutEffect(() => {
    if (!setMica) return;
    const root = document.documentElement;
    let current = true;
    void setMica(requestMica, windowBackground).then(
      (active) => {
        if (current) root.toggleAttribute("data-mica", requestMica && active);
      },
      () => {
        if (current) root.removeAttribute("data-mica");
      },
    );
    return () => {
      current = false;
      root.removeAttribute("data-mica");
    };
  }, [setMica, requestMica, windowBackground]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.toggleAttribute("data-native-translucency", nativeActive);
    root.dataset.backdrop = backdrop;
    if (backdropActive) {
      root.dataset.backdropActive = "true";
    } else {
      delete root.dataset.backdropActive;
    }
    root.style.setProperty("--tl", String(nativeActive ? surfaceGlass : 0));
    root.style.setProperty("--glass-surface", String(surfaceGlass));
    root.style.setProperty("--stage-tl", String(stageGlassUnit));
    if (surfaceGlass <= 0) {
      root.dataset.glass = "off";
    } else {
      delete root.dataset.glass;
    }
    if (stageGlassUnit <= 0) {
      root.dataset.stageGlass = "off";
    } else {
      delete root.dataset.stageGlass;
    }
  }, [backdrop, backdropActive, nativeActive, surfaceGlass, stageGlassUnit]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    // Clear any pre-CSS inline canvas color injected by the boot script once styles are active.
    if (root.style.backgroundColor) root.style.removeProperty("background-color");
    const scale = TEXT_SCALE_FACTOR[textScale] ?? 1;
    root.style.setProperty("--text-scale", String(scale));
    root.style.setProperty("--stage-scale", String(stageScale));
    root.dataset.textScale = textScale;
    const uiStack = resolveUiFontStack(typography, locale);
    const proseStack = resolveProseFontStack(typography, locale);
    const codeStack = resolveCodeFontStack(typography, locale);
    const termStack = resolveTerminalFontStack(typography, locale);
    root.style.setProperty("--font-sans", uiStack);
    root.style.setProperty("--font-ui", uiStack);
    root.style.setProperty("--font-prose", proseStack);
    root.style.setProperty("--font-mono", codeStack);
    root.style.setProperty("--font-terminal", termStack);
    root.style.setProperty("--prose-size", `${typography.proseSize}px`);
    root.style.setProperty("--prose-leading", String(typography.proseLineHeight));
    root.style.setProperty("--mono-size", `${typography.monoSize}px`);
    root.style.setProperty("--editor-font-size", `${editorFontSize}px`);
    root.style.setProperty("--editor-line-height", String(editorLineHeight));
    root.style.setProperty("--reading-width", READING_WIDTH_VALUE[typography.readingWidth]);
    root.dataset.density = typography.density;
    root.dataset.readingWidth = typography.readingWidth;
    root.dataset.codeLigatures = typography.codeLigatures ? "on" : "off";
    root.dataset.fontSmoothing = fontSmoothing;
    if (activeCustomTokens) {
      delete root.dataset.accentCustom;
      root.style.removeProperty("--accent-custom");
      root.style.removeProperty("--accent-custom-text");
      if (activeCustomTokens.isAchromaticAccent) {
        root.dataset.accentMono = "true";
      } else {
        delete root.dataset.accentMono;
      }
    } else if (accentColor) {
      root.dataset.accentCustom = "true";
      if (isAchromaticHex(accentColor)) {
        root.dataset.accentMono = "true";
      } else {
        delete root.dataset.accentMono;
      }
      root.style.setProperty("--accent-custom", accentColor);
      root.style.setProperty("--accent-custom-text", contrastTextForHex(accentColor));
    } else {
      delete root.dataset.accentCustom;
      delete root.dataset.accentMono;
      root.style.removeProperty("--accent-custom");
      root.style.removeProperty("--accent-custom-text");
    }
  }, [
    textScale,
    stageScale,
    typography,
    locale,
    editorFontSize,
    editorLineHeight,
    fontSmoothing,
    accentColor,
    activeCustomTokens,
  ]);

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  useLayoutEffect(() => {
    const root = document.documentElement;
    const mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = (forceChrome = false) => {
      const nextResolved =
        appearance === "system" ? (mq?.matches ? "dark" : "light") : appearance === "dark" ? "dark" : "light";
      const customChrome = applyCustomThemeToDocument(root, prefsRef.current, nextResolved);
      applyThemeAttributes(
        root,
        theme,
        appearance,
        nextResolved,
        darkTheme,
        customChrome,
        forceChrome ? { force: true } : undefined,
      );
    };
    if (setWindowAppearance && appearance === "system") {
      if (root.dataset.appearance !== "light" && root.dataset.appearance !== "dark") {
        apply();
      } else {
        const curResolved = root.dataset.appearance === "dark" ? "dark" : "light";
        const effective = resolveEffectivePalette(theme, darkTheme, curResolved);
        if (root.dataset.theme !== effective) root.dataset.theme = effective;
        const customChrome = applyCustomThemeToDocument(root, prefsRef.current, curResolved);
        syncSystemChromeColor(root, effective, curResolved, customChrome);
      }
    } else {
      apply();
    }
    // Always force a fresh theme-color/color-scheme re-assert when the OS flips Light <-> Dark,
    // even when Ramulus is pinned to an explicit Light or Dark theme, so mobile browsers do not
    // revert the status/navigation bar to the OS polarity.
    const onSystemSchemeChange = () => apply(true);
    mq?.addEventListener?.("change", onSystemSchemeChange);
    return () => {
      mq?.removeEventListener?.("change", onSystemSchemeChange);
    };
  }, [theme, darkTheme, appearance, setWindowAppearance]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const customChrome = applyCustomThemeToDocument(root, prefsRef.current, resolvedAppearance);
    const effective = resolveEffectivePalette(theme, darkTheme, resolvedAppearance);
    syncSystemChromeColor(root, effective, resolvedAppearance, customChrome);
    if (persistBootCache) syncCustomThemeBootCache(lightCustomPreset, darkCustomPreset);
  }, [resolvedAppearance, lightCustomPreset, darkCustomPreset, theme, darkTheme, persistBootCache]);

  // Lazy-load only the bundled variable fonts actively selected in typography preferences.
  const bundledFontKey = requiredBundledFonts(typography).join(",");
  useEffect(() => {
    if (!bundledFontKey) return;
    void ensureBundledFontsLoaded(bundledFontKey.split(",") as ReturnType<typeof requiredBundledFonts>);
  }, [bundledFontKey]);

  // Request the matching native material in the same commit as the CSS tints.
  useLayoutEffect(() => {
    if (!setWindowTranslucency || !translucency) return;
    const bgColor = windowBackground;
    const prev = lastTranslucencySyncRef.current;
    if (prev && prev.enabled === nativeActive && prev.bgColor === bgColor) return;
    const request = { enabled: nativeActive, bgColor };
    lastTranslucencySyncRef.current = request;
    void Promise.resolve(setWindowTranslucency(nativeActive, bgColor)).catch(() => {
      if (lastTranslucencySyncRef.current === request) lastTranslucencySyncRef.current = null;
    });
  }, [setWindowTranslucency, translucency, nativeActive, windowBackground]);

  useEffect(() => {
    if (!setWindowAppearance) return;
    const root = document.documentElement;
    let canceled = false;
    void setWindowAppearance(appearance)
      .then((resolved) => {
        if (!canceled) {
          const cur = prefsRef.current;
          const customChrome = applyCustomThemeToDocument(root, cur, resolved);
          applyThemeAttributes(root, cur.theme, appearance, resolved, cur.darkTheme, customChrome, { force: true });
        }
      })
      .catch(() => {});
    return () => {
      canceled = true;
    };
  }, [appearance, setWindowAppearance]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const syncChrome = (force = false) => {
      const resolved = root.dataset.appearance === "dark" ? "dark" : "light";
      const cur = prefsRef.current;
      const customChrome = applyCustomThemeToDocument(root, cur, resolved);
      syncSystemChromeColor(
        root,
        resolveEffectivePalette(cur.theme, cur.darkTheme, resolved),
        resolved,
        customChrome,
        force ? { force: true } : undefined,
      );
    };
    const onTierChange = () => syncChrome(false);
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") syncChrome(true);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) syncChrome(true);
    };
    const onAppResume = () => syncChrome(true);
    window.addEventListener("ramulus:tier-change", onTierChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("ramulus:app-resume", onAppResume);
    if (root.dataset.tier) syncChrome(false);
    return () => {
      window.removeEventListener("ramulus:tier-change", onTierChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("ramulus:app-resume", onAppResume);
    };
  }, []);

  return (nativeActive || backdropActive) && backdrop === "custom" ? (
    <BackdropPhoto native={nativeActive} cacheBlur={platform.kind === "desktop" && !translucency} />
  ) : null;
}

type DeepLinkDetail = {
  url?: string;
  pairCode?: string;
  invite?: string;
  hostId?: string;
  agentId?: string;
  companionId?: string;
  scheduleId?: string;
  notificationId?: string;
  cloudAuthCode?: string;
  cloudAuthState?: string;
  cloudAuthError?: string;
  cloudAuthLinked?: string;
  cloudDeviceCode?: string;
};

export function normalizeDeepLink(detail: DeepLinkDetail): DeepLinkDetail {
  if (
    detail.invite ||
    detail.agentId ||
    detail.companionId ||
    detail.scheduleId ||
    detail.hostId ||
    detail.pairCode ||
    !detail.url
  ) {
    return detail;
  }
  const parsed = parseRamulusUri(detail.url);
  if (!parsed) return detail;
  switch (parsed.kind) {
    case "pair":
      return { ...detail, pairCode: parsed.code };
    case "invite":
      return { ...detail, invite: parsed.raw };
    case "agent":
      return {
        ...detail,
        agentId: parsed.agentId,
        ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
      };
    case "companion":
      return {
        ...detail,
        companionId: parsed.companionId,
        ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
      };
    case "plan":
      return {
        ...detail,
        scheduleId: parsed.scheduleId ?? "",
        ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
      };
    case "host":
      return {
        ...detail,
        hostId: parsed.hostId,
        ...(parsed.agentId ? { agentId: parsed.agentId } : {}),
        ...(parsed.companionId ? { companionId: parsed.companionId } : {}),
      };
    default:
      return detail;
  }
}

function normalizeFsPath(raw: string): string {
  const unified = raw.trim().replace(/\\/g, "/");
  return unified.length > 1 ? unified.replace(/\/+$/, "") : unified;
}

function isWindowsDrivePath(p: string): boolean {
  return /^[a-zA-Z]:\//.test(p);
}

function fsPathKey(raw: string): string {
  const norm = normalizeFsPath(raw);
  return isWindowsDrivePath(norm) ? norm.toLowerCase() : norm;
}

function basenameOfPath(raw: string): string {
  const norm = normalizeFsPath(raw);
  const idx = norm.lastIndexOf("/");
  return idx >= 0 ? norm.slice(idx + 1) || norm : norm;
}

function dirnameOfPath(raw: string): string {
  const norm = normalizeFsPath(raw);
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return "";
  return norm.slice(0, idx);
}

const WorkbenchEffects = memo(function WorkbenchEffects({
  platform,
  api,
  autoOnboard,
  pairCode,
  autoOnboardAttemptedRef,
  pendingAgentDeepLinkRef,
}: {
  platform: WorkbenchPlatform;
  api: ShellApi;
  autoOnboard: boolean;
  pairCode: string | null;
  autoOnboardAttemptedRef: RefObject<boolean>;
  pendingAgentDeepLinkRef: RefObject<{ agentId: string; hostId?: string } | null>;
}) {
  const store = useHostStore();
  const ui = useUiStore();
  const connection = useHostTree((s) => s.connection);
  const hostSources = useHostTree((s) => s.hostSources);
  const workspaces = useHostTree((s) => s.workspaces);
  const agents = useStableAgents();
  const lastBadgeRef = useRef<number | null>(null);
  const lastTrayFingerprintRef = useRef<string | null>(null);

  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; workspaceId?: string }>).detail;
      const workspace = detail?.workspaceId || ui.getState().ws;
      if (!workspace || !store.getState().workspaces.some((item) => item.id === workspace && !item.archived)) {
        api.overlays.toast(api.t("studio.noWorkspace"), { kind: "err" });
        return;
      }
      void openVideoStudio(api, workspace, null, undefined, detail?.id, true);
    };
    window.addEventListener("ramulus:studio-open", show);
    return () => window.removeEventListener("ramulus:studio-open", show);
  }, [api, store, ui]);

  // Complete a pending Agent deep link as soon as cached/live Agent snapshots hydrate.
  useEffect(() => {
    const check = () => {
      const pending = pendingAgentDeepLinkRef.current;
      if (!pending) return;
      const matched = findDeepLinkAgent(store, pending.agentId, pending.hostId);
      if (!matched) return;
      pendingAgentDeepLinkRef.current = null;
      api.openTab(`agent:${matched.id}`, { dest: "workbench" });
    };
    check();
    const sub = store.subscribeTree ?? store.subscribe;
    let lastAgents = store.getState().agents;
    return sub(() => {
      const nextAgents = store.getState().agents;
      if (nextAgents === lastAgents) return;
      lastAgents = nextAgents;
      check();
    });
  }, [api, pendingAgentDeepLinkRef, store]);

  // Desktop shows individual tray items. Only mobile and web publish an app icon count.
  const setBadge = platform.kind === "desktop" ? undefined : platform.notifications?.setBadgeCount;
  const updateTrayState = platform.desktop?.updateTrayState;
  const trayProjects = useHostTree((s) => (updateTrayState ? s.projects : undefined));
  const setDesktopLocale = platform.desktop?.setLocale;
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions);
  const companionPhases = useHostTree((s) => s.companionPhases);
  const companionPermissions = useHostTree((s) => s.companionPermissions);
  const companionTurns = useHostTree((s) => s.companionTurns);
  const notifications = useHostTree((s) => s.notifications);
  const host = useHostTree((s) => s.host);
  useSettingsControl(api);
  const localePref = useUi((s) => s.prefs.locale);
  const locale = useResolvedLocale(localePref);
  const notifPrefs = useUi((s) => s.prefs.notifications);
  const trayTheme = useUi((s) => s.prefs.theme);
  const trayDarkTheme = useUi((s) => s.prefs.darkTheme);
  const trayCustomThemes = useUi((s) => s.prefs.customThemes);
  const trayCustomThemeId = useUi((s) => s.prefs.customThemeId);
  const trayDarkCustomThemeId = useUi((s) => s.prefs.darkCustomThemeId);
  const trayGlass = useUi((s) => s.prefs.glass);
  const trayDarkGlass = useUi((s) => s.prefs.darkGlass);
  const trayVoiceShortcut = useShortcutChord("voice-dictate");

  useEffect(() => {
    if (!setDesktopLocale) return;
    void setDesktopLocale(locale).catch(() => {});
  }, [locale, setDesktopLocale]);

  const badgeMode = setBadge ? notifPrefs.badgeMode : "off";
  const badgeAndTray = useMemo(() => {
    // Webviews and synthetic shells without either notification or tray output
    // do not need the agent/Companion scan or tray palette derivation at all.
    if (!setBadge && !updateTrayState) return { badgeCount: 0, attentionCount: 0, trayState: null };

    const needsTray = Boolean(updateTrayState);
    const workspacesById = new Map(workspaces.map((w) => [w.id, w]));
    const agentsById = needsTray ? new Map(agents.map((a) => [a.id, a])) : null;
    const hostSourceByHostId = new Map<string, NonNullable<typeof hostSources>[number]>();
    for (const s of hostSources ?? []) {
      if (s.host?.id) hostSourceByHostId.set(s.host.id, s);
    }
    let agentAttentionCount = 0;
    let agentUnreadCount = 0;
    const runningAgents: Array<(typeof agents)[number]> = [];

    for (const a of agents) {
      const workspace = workspacesById.get(a.workspaceId);
      if (a.archived || !workspace || workspace.archived) continue;
      const conn = store.connectionForWorkspace?.(a.workspaceId) ?? connection;
      if (conn !== "live") continue;
      if (needsTray && a.state === "running") {
        runningAgents.push(a);
      }
      if (badgeMode === "off") continue;
      if (isBlockingAttention(a.attention) || a.state === "waiting") {
        agentAttentionCount += 1;
      } else if (a.unread) {
        agentUnreadCount += 1;
      }
    }

    let companionUnreadCount = 0;
    let companionBlockingCount = 0;
    const attentionCompanions: Array<{
      companion: (typeof allCompanions)[number];
      permCount: number;
      running: boolean;
    }> = [];
    const runningCompanions: Array<(typeof allCompanions)[number]> = [];
    for (const p of allCompanions) {
      if (p.status === "archived") continue;
      const src = p.hostId ? hostSourceByHostId.get(p.hostId) : undefined;
      const conn = src?.connection ?? connection;
      if (conn !== "live") continue;
      const permCount = companionPermissions?.[p.companionId]?.length ?? 0;
      const hasLivePhase = Boolean(companionPhases?.[p.companionId]);
      const hasRunningTurn = (companionTurns?.[p.companionId] ?? []).some((turn) => turn.status === "running");
      const companionRunning =
        hasLivePhase || hasRunningTurn || p.nativeSessionState === "starting" || (p.activeWorkerCount ?? 0) > 0;
      if (needsTray && companionRunning) {
        runningCompanions.push(p);
      }
      const unread = p.unreadCount ?? 0;
      const blocking = (p.blockingCount ?? 0) + permCount;
      if (badgeMode !== "off") {
        companionUnreadCount += unread;
        companionBlockingCount += blocking;
      }
      if (needsTray && (blocking > 0 || unread > 0)) {
        attentionCompanions.push({ companion: p, permCount, running: companionRunning });
      }
    }

    const activeNotifs: NotificationRecord[] = (notifications ?? []).filter((n) => isActiveNotification(n));
    const unreadNotifs = activeNotifs.filter((n) => isUnreadNotification(n));
    let attentionCount = 0;
    let badgeCount = 0;
    if (badgeMode !== "off") {
      const urgent = unreadNotifs.filter((n) => isUrgentNotificationKind(n.kind) || n.priority === "urgent");
      const blocking = agentAttentionCount + companionBlockingCount;
      attentionCount = Math.max(blocking, urgent.length);
      badgeCount =
        badgeMode === "all"
          ? Math.max(blocking + agentUnreadCount + companionUnreadCount, unreadNotifs.length)
          : attentionCount;
    }

    // Mobile/Web may need the compact badge count while Desktop alone needs
    // the expensive tray item and custom-palette projection.
    if (!updateTrayState) return { badgeCount, attentionCount, trayState: null };

    // Build top actionable items for the Desktop Tray Panel (max 8).
    const trayItems: DesktopTrayItem[] = [];
    const seenAgentIds = new Set<string>();
    const seenCompanionIds = new Set<string>();
    const projectNames = new Map(trayProjects?.map((project) => [project.id, project.name]));
    const projectContext = (workspaceId: string) => {
      const workspace = workspacesById.get(workspaceId);
      return workspace ? { projectName: projectNames.get(workspace.projectId) || workspace.name } : {};
    };
    const mapKind = (k: NotificationRecord["kind"]): DesktopTrayItem["kind"] => {
      switch (k) {
        case "agent.approval":
          return "approval";
        case "agent.question":
          return "question";
        case "agent.failed":
          return "failed";
        case "agent.completed":
          return "completed";
        case "companion.message":
          return "companion";
        case "plan.failed":
          return "plan";
        case "host.alert":
          return "failed";
      }
    };
    const prioritized = [...unreadNotifs].sort((a, b) => {
      const au = isUrgentNotificationKind(a.kind) || a.priority === "urgent" ? 0 : 1;
      const bu = isUrgentNotificationKind(b.kind) || b.priority === "urgent" ? 0 : 1;
      return au - bu || b.updatedAt - a.updatedAt;
    });
    for (const n of prioritized) {
      if (trayItems.length >= 8) break;
      const agent = n.agentId ? agentsById?.get(n.agentId) : undefined;
      const workspaceId = agent?.workspaceId ?? n.workspaceId;
      if (n.agentId) seenAgentIds.add(n.agentId);
      if (n.companionId) seenCompanionIds.add(n.companionId);
      trayItems.push({
        id: n.id,
        kind: mapKind(n.kind),
        title: n.title,
        ...(n.body ? { subtitle: n.body } : {}),
        ...(agent ? { executor: agent.executor } : {}),
        ...(workspaceId ? projectContext(workspaceId) : {}),
        ...(n.agentId ? { agentId: n.agentId } : {}),
        ...(n.companionId ? { companionId: n.companionId } : {}),
        ...(n.hostId ? { hostId: n.hostId } : {}),
        ...(n.scheduleId ? { scheduleId: n.scheduleId } : {}),
        ...(n.deepLink ? { deepLink: n.deepLink } : {}),
        notificationId: n.id,
        updatedAt: n.updatedAt,
        unread: true,
      });
    }
    const sortedAttentionCompanions = [...attentionCompanions].sort(
      (a, b) =>
        b.permCount + (b.companion.blockingCount ?? 0) - (a.permCount + (a.companion.blockingCount ?? 0)) ||
        (b.companion.latestActivityAt ?? b.companion.updatedAt) -
          (a.companion.latestActivityAt ?? a.companion.updatedAt),
    );
    for (const { companion: p, permCount } of sortedAttentionCompanions) {
      if (trayItems.length >= 8) break;
      if (seenCompanionIds.has(p.companionId)) continue;
      seenCompanionIds.add(p.companionId);
      const firstPermAction = permCount > 0 ? companionPermissions?.[p.companionId]?.[0]?.action : undefined;
      trayItems.push({
        id: `companion-att:${p.companionId}`,
        kind: "companion",
        title: p.name,
        ...(firstPermAction
          ? { subtitle: firstPermAction }
          : p.latestMessage?.text
            ? { subtitle: companionPreviewText(p.latestMessage.text) }
            : {}),
        companionId: p.companionId,
        hostId: p.hostId,
        updatedAt: p.latestActivityAt ?? p.updatedAt,
        unread: true,
      });
    }
    for (const p of runningCompanions) {
      if (trayItems.length >= 8) break;
      if (seenCompanionIds.has(p.companionId)) continue;
      seenCompanionIds.add(p.companionId);
      const liveTool = companionPhases?.[p.companionId]?.toolTitle;
      trayItems.push({
        id: `companion-run:${p.companionId}`,
        kind: "companion",
        title: p.name,
        ...(liveTool
          ? { subtitle: liveTool }
          : p.latestMessage?.text
            ? { subtitle: companionPreviewText(p.latestMessage.text) }
            : {}),
        companionId: p.companionId,
        hostId: p.hostId,
        updatedAt: p.latestActivityAt ?? p.updatedAt,
        unread: false,
      });
    }
    const sortedRunning = [...runningAgents].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const a of sortedRunning) {
      if (trayItems.length >= 8) break;
      if (seenAgentIds.has(a.id)) continue;
      trayItems.push({
        id: `run:${a.id}`,
        kind: "running",
        title: a.title || "Ramulus",
        executor: a.executor,
        ...projectContext(a.workspaceId),
        agentId: a.id,
        updatedAt: a.updatedAt,
        unread: false,
      });
    }

    const enabledSources = (hostSources ?? []).filter((s) => s.enabled);
    const onlineHosts = enabledSources.filter((s) => s.connection === "live").length;
    const dndActive = isDndActive(notifPrefs.dndUntil) || isWithinQuietHours(notifPrefs.quietHours);

    const dualTrayPalette = trayDarkTheme !== null;
    const lightTrayCustom = resolveActiveCustomThemePreset(
      trayCustomThemes,
      trayCustomThemeId,
      trayDarkCustomThemeId,
      dualTrayPalette,
      "light",
    );
    const darkTrayCustom = resolveActiveCustomThemePreset(
      trayCustomThemes,
      trayCustomThemeId,
      trayDarkCustomThemeId,
      dualTrayPalette,
      "dark",
    );
    const toTrayCustomPalette = (
      preset: NonNullable<typeof lightTrayCustom>,
      mode: "light" | "dark",
    ): DesktopTrayCustomPalette => {
      const tok = deriveCustomThemeTokens(mode === "dark" ? preset.dark : preset.light, mode);
      return {
        surface: tok.surface,
        raised: tok.raised,
        inset: tok.inset,
        text: tok.text,
        secondary: tok.secondary,
        muted: tok.textDim,
        border: tok.border,
        selection: tok.selection,
        accent: tok.brandAccent,
        button: tok.button,
        buttonText: tok.buttonText,
      };
    };
    const customPalette =
      lightTrayCustom || darkTrayCustom
        ? {
            ...(lightTrayCustom ? { light: toTrayCustomPalette(lightTrayCustom, "light") } : {}),
            ...(darkTrayCustom ? { dark: toTrayCustomPalette(darkTrayCustom, "dark") } : {}),
          }
        : undefined;

    const trayState: DesktopTrayState = {
      locale,
      connection,
      ...(host?.name ? { hostName: host.name } : {}),
      ...(enabledSources.length > 0 ? { onlineHosts, totalHosts: enabledSources.length } : {}),
      running: runningAgents.length > 0 || runningCompanions.length > 0,
      hasUnreadNotifications: unreadNotifs.length > 0,
      dndUntil: notifPrefs.dndUntil,
      dndActive,
      voiceDictateShortcut: trayVoiceShortcut ?? "",
      theme: trayTheme,
      ...(trayDarkTheme ? { darkTheme: trayDarkTheme } : {}),
      ...(customPalette ? { customPalette } : {}),
      glass: trayGlass,
      darkGlass: trayDarkGlass,
      items: trayItems,
    };

    return { badgeCount, attentionCount, trayState };
  }, [
    agents,
    allCompanions,
    connection,
    host?.name,
    hostSources,
    locale,
    badgeMode,
    notifPrefs.dndUntil,
    notifPrefs.quietHours,
    notifications,
    companionPermissions,
    companionPhases,
    companionTurns,
    store,
    trayCustomThemeId,
    trayCustomThemes,
    trayDarkCustomThemeId,
    trayDarkGlass,
    trayDarkTheme,
    trayGlass,
    trayProjects,
    trayTheme,
    trayVoiceShortcut,
    updateTrayState,
    setBadge,
    workspaces,
  ]);

  useEffect(() => {
    if (!setBadge) return;
    const { badgeCount, attentionCount } = badgeAndTray;
    const timer = setTimeout(() => {
      if (lastBadgeRef.current === badgeCount) return;
      lastBadgeRef.current = badgeCount;
      const opts = { urgent: attentionCount > 0 };
      void setBadge(badgeCount, opts).catch(() => {});
    }, 120);
    return () => clearTimeout(timer);
  }, [badgeAndTray, setBadge]);

  useEffect(() => {
    if (!updateTrayState || !badgeAndTray.trayState) return;
    const trayState = badgeAndTray.trayState;
    const fingerprint = JSON.stringify(trayState);
    if (lastTrayFingerprintRef.current === fingerprint) return;
    const timer = setTimeout(() => {
      if (lastTrayFingerprintRef.current === fingerprint) return;
      lastTrayFingerprintRef.current = fingerprint;
      void updateTrayState(trayState).catch(() => {});
    }, 150);
    return () => clearTimeout(timer);
  }, [badgeAndTray.trayState, updateTrayState]);

  useEffect(() => {
    if (!setBadge) return;
    return () => {
      lastBadgeRef.current = 0;
      void setBadge(0).catch(() => {});
    };
  }, [setBadge]);

  // Sync portable preferences with Host, run independent Layer 1 Cloud Host route self-healing,
  // run optional Layer 2 Zero-Knowledge E2EE Cloud Sync, and dispatch notifications.
  usePreferencesSync(store, ui, platform);
  useCloudDirectoryRouteHealing(store, isRemoteOnlyPlatform(platform), platform.distribution === "nightly");
  useCloudE2eeSync(store, ui, platform);
  useAgentNotifications(
    platform,
    ui,
    (agentId, hostId) => {
      const matched = findDeepLinkAgent(store, agentId, hostId);
      api.openTab(`agent:${matched?.id ?? agentId}`, { dest: "workbench" });
    },
    (companion) => {
      const matched =
        "dataEpoch" in companion
          ? companion
          : companion.companionId && findDeepLinkCompanion(store, companion.companionId, companion.hostId);
      if (!matched) {
        api.go("companion");
        return;
      }
      openCompanionViewTab(api, "talk", { companionId: matched.companionId });
    },
    (scheduleId) => {
      if (scheduleId) {
        const matched = findDeepLinkSchedule(store, scheduleId);
        api.openTab(`schedule:${matched?.id ?? scheduleId}`, { dest: "plans" });
      } else {
        api.go("plans");
      }
    },
    (hostId) => api.openSettings("host", hostId),
    (url) => {
      openRamulusUri(api, url, { store, beside: false });
    },
  );

  // keep the current Workspace valid as the snapshot changes
  useEffect(() => {
    const s = ui.getState();
    const matched = s.ws ? workspaces.find((w) => w.id === s.ws) : undefined;
    if (matched && !matched.archived) return;
    // Never hijack `s.ws` while a peer Host is still connecting/reconnecting and may own this workspace.
    const anySourceConnecting = Boolean(
      hostSources?.some((src) => src.enabled && (src.connection === "connecting" || src.connection === "reconnecting")),
    );
    if (s.ws && !matched && anySourceConnecting) return;
    // A file link can open before the first workspace snapshot. Choosing a default workspace
    // then would hide the preview, as it would for an explicitly opened archived workspace.
    if (s.dest === "workbench") {
      const currentTab = activeKey(api.group(s, "workbench"));
      if (currentTab && !currentTab.startsWith(DRAFT_PREFIX)) {
        const currentTabWs = destinations.workbench.tabs?.wsOf?.(currentTab, store.getState(), s) ?? null;
        if (isVirtualFileRoot(currentTabWs) || (matched?.archived && currentTabWs === matched.id)) return;
      }
    }
    if (workspaces.length && (connection !== "connecting" || workspaces.some((w) => !w.archived && !w.unavailable))) {
      const ws = currentWs(api);
      if (ws && ws !== s.ws) {
        const scope = `workbench@${ws}`;
        s.set((state) =>
          api.platform.desktop?.windows && !state.ws && !state.groups[scope]
            ? { ws, groups: { ...state.groups, [scope]: createGroup([`new:${ws}:initial`]) } }
            : { ws },
        );
      }
    }
  }, [workspaces, hostSources, ui, api, connection, store]);

  // Launch first-run onboarding once on shells that opt in when the user has not finished or skipped it yet
  useEffect(() => {
    if (
      !autoOnboard ||
      platform.distribution === "nightly" ||
      autoOnboardAttemptedRef.current ||
      pairCode ||
      connection === "unauthorized"
    ) {
      return;
    }
    autoOnboardAttemptedRef.current = true;
    if (!ui.getState().onboarded) api.openOnboarding();
  }, [api, autoOnboard, autoOnboardAttemptedRef, connection, pairCode, platform.distribution, ui]);

  // One-time per-device HTTPS setup prompt on plain-HTTP remote Web origins.
  // Once dismissed or rejected by the user, `seenHints["web.httpsPromptDismissed"]` stays persisted locally
  // and never auto-opens again unless the user triggers HTTPS setup manually.
  const onboarded = useUi((s) => s.onboarded);
  const onboardingOpen = useUi((s) => s.onboarding);
  const settingsOpen = useUi((s) => s.settings !== null);
  const paletteOpen = useUi((s) => s.palette !== null);
  const cheatsheetOpen = useUi((s) => s.cheatsheet);
  const httpsPromptDismissed = useUi((s) => Boolean(s.seenHints["web.httpsPromptDismissed"]));
  const httpsPromptAttemptedRef = useRef(false);
  useEffect(() => {
    if (
      platform.kind !== "web" ||
      platform.remoteHosts ||
      platform.webApp?.getState() !== "insecure" ||
      httpsPromptDismissed ||
      httpsPromptAttemptedRef.current ||
      connection !== "live" ||
      pairCode ||
      onboardingOpen ||
      (autoOnboard && !onboarded) ||
      settingsOpen ||
      paletteOpen ||
      cheatsheetOpen ||
      api.overlays.hasOverlay()
    ) {
      return;
    }
    let cancelled = false;
    void import("./settings/HttpsSetupDialog.tsx").then((m) => {
      if (cancelled || httpsPromptAttemptedRef.current) return;
      const latest = ui.getState();
      if (
        m.isHttpsPromptDismissed(latest.seenHints) ||
        latest.onboarding ||
        latest.settings !== null ||
        latest.palette !== null ||
        latest.cheatsheet ||
        api.overlays.hasOverlay()
      ) {
        return;
      }
      httpsPromptAttemptedRef.current = true;
      m.openHttpsSetupDialog(api, { auto: true });
    });
    return () => {
      cancelled = true;
    };
  }, [
    api,
    autoOnboard,
    cheatsheetOpen,
    connection,
    httpsPromptDismissed,
    onboarded,
    onboardingOpen,
    pairCode,
    paletteOpen,
    platform.kind,
    platform.remoteHosts,
    platform.webApp,
    settingsOpen,
    ui,
  ]);

  return useStudioOutlet(api);
});

function Root({
  synthetic,
  platform,
  autoOnboard,
  persistBootCache,
}: {
  synthetic: boolean;
  platform: WorkbenchPlatform;
  autoOnboard: boolean;
  persistBootCache: boolean;
}) {
  const t = useT();
  const overlays = useOverlays();
  const store = useHostStore();
  const ui = useUiStore();
  const unauthorized = useHostTree((s) => s.connection === "unauthorized");
  const onboardingOpen = useUi((s) => s.onboarding);
  const autoOnboardAttempted = useRef(false);
  const pendingAgentDeepLinkRef = useRef<{ agentId: string; hostId?: string } | null>(null);
  const [pairCode, setPairCode] = useState(() =>
    platform.kind === "web" && typeof location !== "undefined" ? pairCodeFromLocation(location) : null,
  );
  const tRef = useRef(t);
  tRef.current = t;
  const api = useMemo(
    () =>
      createShellApi({
        ui,
        host: store,
        overlays,
        platform,
        dests: destinations,
        t: (k, v) => tRef.current(k, v),
        synthetic,
        actions: createWorkbenchActions,
      }),
    [ui, store, overlays, platform, synthetic],
  );

  useEffect(() => observeArchivedAgentTabs(store, ui, destinations.workbench.tabs?.fill, api), [store, ui, api]);

  // Drain cold-launch deep links on mount and handle live `ramulus:deep-link`, Desktop events & Web `/pair#` hash changes.
  useEffect(() => {
    const handleDeepLink = (rawDetail: DeepLinkDetail | null | undefined) => {
      if (!rawDetail) return;
      if (rawDetail.cloudDeviceCode) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        try {
          globalThis.sessionStorage?.setItem("ramulus.cloud.pendingDeviceCode", rawDetail.cloudDeviceCode);
        } catch {
          // ignore
        }
        window.dispatchEvent(
          new CustomEvent("ramulus:cloud-device-code", { detail: { code: rawDetail.cloudDeviceCode } }),
        );
        api.openSettings("account");
        return;
      }
      if (rawDetail.cloudAuthLinked) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        broadcastCloudAuthUpdated({ linked: rawDetail.cloudAuthLinked });
        api.openSettings("account");
        api.overlays.toast(tRef.current("cloudAccount.providerLinkedToast", { provider: rawDetail.cloudAuthLinked }), {
          kind: "ok",
        });
        return;
      }
      if (rawDetail.cloudAuthCode || rawDetail.cloudAuthError) {
        autoOnboardAttempted.current = true;
        const wasOnboarding = ui.getState().onboarding;
        if (rawDetail.cloudAuthError) {
          if (wasOnboarding) api.closeOnboarding(false);
          api.openSettings("account");
          broadcastCloudAuthUpdated({ error: rawDetail.cloudAuthError });
          return;
        }
        const pkce = consumePendingOAuthPkce(rawDetail.cloudAuthState ?? null);
        if (!pkce || !rawDetail.cloudAuthCode) {
          if (wasOnboarding) api.closeOnboarding(false);
          api.openSettings("account");
          broadcastCloudAuthUpdated({
            error: "Sign-in session expired or could not be verified. Please try signing in again.",
          });
          return;
        }
        const cloud = createCloudClient(platform.distribution === "nightly" ? { distribution: "nightly" } : undefined);
        const deviceLabel =
          platform.kind === "desktop"
            ? "Ramulus Desktop"
            : platform.kind === "mobile"
              ? "Ramulus Mobile"
              : "Ramulus Web";
        void cloud
          .exchangeOAuthCode({
            code: rawDetail.cloudAuthCode,
            codeVerifier: pkce.codeVerifier,
            redirectUri: pkce.redirectUri,
            deviceName: deviceLabel,
          })
          .then(async (session) => {
            broadcastCloudAuthUpdated({ session });
            if (!isRemoteOnlyPlatform(platform) && store.client.bindCloudAccount) {
              try {
                await bindLocalHostToCloudOnce(store.client, session, cloud.controlPlaneUrl);
              } catch {
                // User can retry binding explicitly in Account settings
              }
            }
            await refreshCloudDirectoryAndHeal(store, {
              cloudClient: cloud,
              alsoProbeVault: true,
              ...(platform.distribution === "nightly" ? { distribution: "nightly" as const } : {}),
            });
            api.overlays.toast(tRef.current("cloudAccount.signedInToast", { name: session.user.displayName }), {
              kind: "ok",
            });
            if (!wasOnboarding) {
              api.openSettings(isRemoteOnlyPlatform(platform) ? "host" : "account");
            }
            if (!isRemoteOnlyPlatform(platform)) {
              void import("./settings/host/CloudSignInDialog.tsx").then((m) => m.maybePromptPostBindReachability(api));
            }
          })
          .catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            if (wasOnboarding) api.closeOnboarding(false);
            api.openSettings("account");
            broadcastCloudAuthUpdated({ error: message });
          });
        return;
      }
      const detail = normalizeDeepLink(rawDetail);
      if (detail.invite) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        const invite = detail.invite;
        if (platform.remoteHosts) {
          void import("./settings/host/HostConnections.tsx").then((m) =>
            m.openPairRemoteHostDialog(api, { initialInvite: invite }),
          );
        } else {
          api.openSettings("host");
        }
        return;
      }
      if (detail.companionId !== undefined && !detail.agentId && !ui.getState().companionPreviewAccepted) {
        autoOnboardAttempted.current = true;
        return api.requestCompanionPreview(() => handleDeepLink(rawDetail));
      }
      if (detail.notificationId) {
        void store.client.markNotificationRead?.(detail.notificationId).catch(() => {});
      }
      // Explicit Computer / Browser handoff deep links take priority over owning agentId.
      if (
        detail.url &&
        (detail.url.startsWith("ramulus://computer/") || detail.url.startsWith("ramulus://browser/")) &&
        openRamulusUri(api, detail.url, { store, beside: false })
      ) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        return;
      }
      if (detail.agentId) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        const matched = findDeepLinkAgent(store, detail.agentId, detail.hostId);
        if (matched) {
          pendingAgentDeepLinkRef.current = null;
          api.openTab(`agent:${matched.id}`, { dest: "workbench" });
          void platform.notifications?.dismissByTag?.(`ramulus:${matched.id}`).catch(() => {});
        } else {
          pendingAgentDeepLinkRef.current = {
            agentId: detail.agentId,
            ...(detail.hostId ? { hostId: detail.hostId } : {}),
          };
        }
        return;
      }
      if (detail.companionId !== undefined) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        const st = store.getState();
        const companions = st.allCompanions ?? st.companions ?? [];
        const matched =
          (detail.companionId ? findDeepLinkCompanion(store, detail.companionId, detail.hostId) : null) ??
          (detail.hostId && detail.companionId
            ? null
            : resolveCompanionFromList(companions, null, st.primaryCompanionId));
        if (matched) {
          openCompanionViewTab(api, "talk", { companionId: matched.companionId });
          void platform.notifications?.dismissByTag?.(`ramulus:companion:${matched.companionId}`).catch(() => {});
        } else {
          api.go("companion");
        }
        return;
      }
      if (detail.scheduleId !== undefined) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        if (detail.scheduleId) {
          const matched = findDeepLinkSchedule(store, detail.scheduleId, detail.hostId);
          if (!matched && detail.hostId) {
            api.overlays.toast(api.t("err.notFound"), { kind: "err" });
            return;
          }
          const resolvedId = matched?.id ?? detail.scheduleId;
          api.openTab(`schedule:${resolvedId}`, { dest: "plans" });
          void platform.notifications?.dismissByTag?.(`ramulus:plan:${resolvedId}`).catch(() => {});
        } else {
          api.go("plans");
        }
        return;
      }
      if (detail.hostId) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        api.openSettings("host", detail.hostId);
        return;
      }
      if (detail.pairCode) {
        if (platform.kind === "web") {
          setPairCode(detail.pairCode);
        } else {
          autoOnboardAttempted.current = true;
          if (ui.getState().onboarding) api.closeOnboarding(false);
          const initialInvite = detail.url || detail.pairCode;
          if (platform.remoteHosts) {
            void import("./settings/host/HostConnections.tsx").then((m) =>
              m.openPairRemoteHostDialog(api, initialInvite ? { initialInvite } : undefined),
            );
          } else {
            api.overlays.toast(tRef.current("host.pair.stepInviteSub"), { kind: "info" });
          }
        }
        return;
      }
      if (detail.url && openRamulusUri(api, detail.url, { store, beside: false })) {
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
      }
    };

    const handleOpenFile = (payload: DesktopOpenFilePayload | null | undefined) => {
      if (!payload?.path?.trim()) return;
      autoOnboardAttempted.current = true;
      if (ui.getState().onboarding) api.closeOnboarding(false);
      const rawPath = payload.path.trim();
      const targetNorm = normalizeFsPath(rawPath);
      const targetKey = fsPathKey(rawPath);
      const liveWorkspaces = store.getState().workspaces.filter((w) => !w.archived);
      const orderedWs = [...liveWorkspaces].sort((a, b) => {
        const aLocal = store.isLocalWorkspace?.(a.id) === false ? 1 : 0;
        const bLocal = store.isLocalWorkspace?.(b.id) === false ? 1 : 0;
        return aLocal - bLocal || normalizeFsPath(b.path).length - normalizeFsPath(a.path).length;
      });

      if (payload.isDirectory) {
        const existing = orderedWs.find((w) => fsPathKey(w.path) === targetKey);
        if (existing) {
          api.setWs(existing.id);
          api.go("workbench");
        } else {
          api.actions.addWorkspace(null, { initialPath: rawPath });
        }
        return;
      }

      // Check if the opened file belongs to a registered workspace.
      for (const w of orderedWs) {
        const wsNorm = normalizeFsPath(w.path);
        const wsKey = fsPathKey(w.path);
        if (targetKey.startsWith(`${wsKey}/`)) {
          const relPath = targetNorm.slice(wsNorm.length + 1);
          if (relPath) {
            api.setWs(w.id);
            openWorkspaceFile(api, { workspaceId: w.id, path: relPath, beside: true });
            return;
          }
        }
      }

      // File lies outside registered workspaces: attach its path cleanly to the active workspace draft.
      const wsId = currentWs(api);
      const fileName = basenameOfPath(rawPath);
      if (!wsId) {
        api.overlays.toast(tRef.current("desktop.openFile.noWorkspace", { name: fileName }), { kind: "info" });
        const parentDir = dirnameOfPath(rawPath);
        api.actions.addWorkspace(null, { initialPath: parentDir || null });
        return;
      }
      api.setWs(wsId);
      openAgentDraftWithContext(api, wsId, "", {
        id: newId("snip"),
        kind: "snippet",
        name: fileName,
        content: rawPath,
        lineCount: 1,
      });
      api.overlays.toast(tRef.current("desktop.openFile.attached", { name: fileName }), { kind: "ok" });
    };

    const handleQuickEntrySubmit = (payload: DesktopQuickEntryPayload | null | undefined) => {
      if (!payload) return;
      const text = payload.text ?? "";
      const hasImage = Boolean(payload.imageDataUrl?.startsWith("data:image/"));
      if (!text.trim() && !hasImage && payload.target !== "companion") return;

      autoOnboardAttempted.current = true;
      if (payload.target === "companion" && !ui.getState().companionPreviewAccepted) {
        return api.requestCompanionPreview(() => handleQuickEntrySubmit(payload));
      }
      if (ui.getState().onboarding) api.closeOnboarding(false);

      const imageMat: DraftMaterial | undefined = hasImage
        ? {
            id: newId("mat"),
            kind: "image",
            name: `quick-entry-${Date.now()}.png`,
            mime:
              /^data:([^;,]+)/i
                .exec(payload.imageDataUrl ?? "")?.[1]
                ?.trim()
                .toLowerCase() || "image/png",
            size: Math.max(1, Math.floor(((payload.imageDataUrl ?? "").length * 3) / 4)),
            localUrl: payload.imageDataUrl as string,
            status: "uploading",
          }
        : undefined;

      if (payload.target === "companion") {
        const st = store.getState();
        const primaryCompanion = resolveCompanionFromList(
          st.allCompanions ?? st.companions ?? [],
          null,
          st.primaryCompanionId,
        );
        const companionTarget = primaryCompanion
          ? `companion-main:${primaryCompanion.companionId}`
          : "companion-main:draft";
        const currentText = ui.getState().drafts[companionTarget] ?? "";
        const nextDraftText = !text.trim()
          ? currentText
          : currentText.trim()
            ? `${currentText.trimEnd()}\n\n${text}`
            : text;

        ui.getState().set((s) => {
          const existing = s.drafts[companionTarget] ?? "";
          const nextText = !text.trim() ? existing : existing.trim() ? `${existing.trimEnd()}\n\n${text}` : text;
          const prevMats = s.draftMaterials[companionTarget] ?? [];
          return {
            ...(primaryCompanion ? { selectedCompanionRef: toCompanionRef(primaryCompanion) } : {}),
            companionView: "talk",
            ...(primaryCompanion
              ? { companionTalkTargets: { ...s.companionTalkTargets, [primaryCompanion.companionId]: null } }
              : {}),
            ...(nextText !== existing ? { drafts: { ...s.drafts, [companionTarget]: nextText } } : {}),
            ...(imageMat
              ? { draftMaterials: { ...s.draftMaterials, [companionTarget]: [...prevMats, imageMat] } }
              : {}),
          };
        });
        if (primaryCompanion && text.trim()) {
          void store.saveCompanionDraft?.(primaryCompanion.companionId, {
            text: nextDraftText,
            matterId: null,
            mode: "queue",
          });
        }
        if (primaryCompanion) {
          openCompanionViewTab(api, "talk", { companionId: primaryCompanion.companionId });
        } else {
          api.go("companion");
        }
        requestAnimationFrame(() => api.focusComposer());
        return;
      }

      // Route to a fresh New Agent draft in the active or personal workspace.
      const st = store.getState();
      const personalProjectIds = new Set(st.projects.filter((p) => p.personal).map((p) => p.id));
      const targetWsId =
        currentWs(api) ??
        st.workspaces.find((w) => !w.archived && personalProjectIds.has(w.projectId))?.id ??
        st.workspaces.find((w) => !w.archived)?.id ??
        null;
      if (!targetWsId) {
        api.overlays.toast(tRef.current("desktop.quickEntry.noWorkspace"), { kind: "info" });
        api.actions.addWorkspace();
        return;
      }
      const key = draftKey(targetWsId);
      ui.getState().set((s) => ({
        drafts: text ? { ...s.drafts, [key]: text } : s.drafts,
        ...(imageMat ? { draftMaterials: { ...s.draftMaterials, [key]: [imageMat] } } : {}),
      }));
      api.openTab(key, { dest: "workbench" });
      requestAnimationFrame(() => api.focusComposer());
    };

    const handleNotificationClick = (payload: DesktopNotificationClickPayload | null | undefined) => {
      if (!payload) return;
      handleDeepLink(payload);
    };

    const handleTrayAction = (action: DesktopTrayAction | null | undefined) => {
      if (!action) return;
      autoOnboardAttempted.current = true;
      if (ui.getState().onboarding) api.closeOnboarding(false);
      switch (action.kind) {
        case "open-agent":
          handleDeepLink({
            agentId: action.agentId,
            ...(action.hostId ? { hostId: action.hostId } : {}),
            ...(action.notificationId ? { notificationId: action.notificationId } : {}),
          });
          return;
        case "open-companion":
          handleDeepLink({
            companionId: action.companionId ?? "",
            ...(action.hostId ? { hostId: action.hostId } : {}),
            ...(action.notificationId ? { notificationId: action.notificationId } : {}),
          });
          return;
        case "open-plans":
          handleDeepLink({
            scheduleId: action.scheduleId ?? "",
            ...(action.notificationId ? { notificationId: action.notificationId } : {}),
          });
          return;
        case "open-uri":
          handleDeepLink({
            url: action.url,
            ...(action.notificationId ? { notificationId: action.notificationId } : {}),
          });
          return;
        case "new-agent":
          api.actions.newAgent();
          return;
        case "set-dnd": {
          const nextUntil = computeDndUntilPreset(action.preset, Date.now());
          ui.getState().set((s) => ({
            prefs: {
              ...s.prefs,
              notifications: { ...s.prefs.notifications, dndUntil: nextUntil },
            },
          }));
          return;
        }
        case "mark-all-read":
          void store.client.markAllNotificationsRead?.({}).catch(() => {});
          return;
      }
    };

    const readCode = () => setPairCode(pairCodeFromLocation(location));
    const onDeepLink = (ev: Event) => {
      handleDeepLink((ev as CustomEvent<DeepLinkDetail>).detail);
    };
    const onNotificationClickEvent = (ev: Event) => {
      handleNotificationClick((ev as CustomEvent<DesktopNotificationClickPayload>).detail);
    };
    const onOpenCompanionRef = (ev: Event) => {
      const ref = (ev as CustomEvent<CompanionMessageRef | null | undefined>).detail;
      if (ref) openCompanionMessageRef(api, ref, store);
    };
    const onCloudDeviceCode = () => {
      autoOnboardAttempted.current = true;
      if (ui.getState().onboarding) api.closeOnboarding(false);
      api.openSettings("account");
    };
    const onWebAuthCallbackCompleted = (ev: Event) => {
      const detail = (ev as CustomEvent<{ session?: unknown; error?: string; linked?: string }>).detail;
      if (detail?.linked) {
        api.overlays.toast(tRef.current("cloudAccount.providerLinkedToast", { provider: detail.linked }), {
          kind: "ok",
        });
        api.openSettings("account");
        return;
      }
      if (detail?.session && !isRemoteOnlyPlatform(platform) && store.client.bindCloudAccount) {
        const stored = loadStoredCloudSession();
        if (stored) {
          void bindLocalHostToCloudOnce(store.client, stored)
            .then(() => {
              void import("./settings/host/CloudSignInDialog.tsx").then((m) => m.maybePromptPostBindReachability(api));
            })
            .catch(() => {});
        }
      }
    };
    if (platform.kind === "web") {
      window.addEventListener("hashchange", readCode);
      window.addEventListener("ramulus:cloud-auth-updated", onWebAuthCallbackCompleted);
    }
    window.addEventListener("ramulus:deep-link", onDeepLink);
    window.addEventListener("ramulus:notification-click", onNotificationClickEvent);
    window.addEventListener("ramulus:open-companion-ref", onOpenCompanionRef);
    window.addEventListener("ramulus:cloud-device-code", onCloudDeviceCode);

    // Drain cold Web `/auth/callback` & `/device?code=` state saved before React mounted.
    try {
      if (globalThis.sessionStorage?.getItem("ramulus.cloud.pendingDeviceCode")) {
        onCloudDeviceCode();
      }
      const linked = globalThis.sessionStorage?.getItem("ramulus.cloud.authLinked");
      const authCallbackActive = globalThis.sessionStorage?.getItem("ramulus.cloud.authCallbackActive");
      const authSignedIn = globalThis.sessionStorage?.getItem("ramulus.cloud.authSignedIn");
      const authError = globalThis.sessionStorage?.getItem("ramulus.cloud.authError");
      if (authCallbackActive) globalThis.sessionStorage?.removeItem("ramulus.cloud.authCallbackActive");
      if (authSignedIn) globalThis.sessionStorage?.removeItem("ramulus.cloud.authSignedIn");
      if (linked) {
        globalThis.sessionStorage?.removeItem("ramulus.cloud.authLinked");
        autoOnboardAttempted.current = true;
        api.openSettings("account");
        api.overlays.toast(tRef.current("cloudAccount.providerLinkedToast", { provider: linked }), { kind: "ok" });
      } else if (authError) {
        autoOnboardAttempted.current = true;
        api.openSettings("account");
      } else if (authSignedIn || authCallbackActive) {
        autoOnboardAttempted.current = true;
        const stored = loadStoredCloudSession();
        if (stored && !isRemoteOnlyPlatform(platform) && store.client.bindCloudAccount) {
          void bindLocalHostToCloudOnce(store.client, stored)
            .then(() => {
              void import("./settings/host/CloudSignInDialog.tsx").then((m) => m.maybePromptPostBindReachability(api));
            })
            .catch(() => {});
        }
        api.openSettings(isRemoteOnlyPlatform(platform) ? "host" : "account");
      }
    } catch {
      // ignore restricted storage
    }

    const unsubDesktopDeepLink = platform.desktopEvents?.onDeepLink?.((payload) => {
      handleDeepLink(payload);
    });
    const unsubDesktopNotifyClick = platform.desktopEvents?.onNotificationClick?.((payload) => {
      handleNotificationClick(payload);
    });
    const unsubDesktopTrayAction = platform.desktopEvents?.onTrayAction?.((action) => {
      handleTrayAction(action);
    });
    const unsubDesktopOpenFile = platform.desktopEvents?.onOpenFile?.((payload) => {
      handleOpenFile(payload);
    });
    const unsubDesktopQuickEntry = platform.desktopEvents?.onQuickEntrySubmit?.((payload) => {
      handleQuickEntrySubmit(payload);
    });

    const pending = platform.consumePendingDeepLinks?.() ?? [];
    for (const item of pending) {
      handleDeepLink(item);
    }

    // Consume PWA shortcuts, the launcher's install link, Web Share Target or cold-start Web Push deep links.
    type WebLaunchIntent = {
      shortcut?: "new" | "companion" | "attention" | "install";
      shareText?: string;
      hostId?: string;
      agentId?: string;
      companionId?: string;
    };
    const win = window as Window & { __ramulusPendingLaunchIntent?: WebLaunchIntent };
    let unsubLaunchIntent: (() => void) | null = null;
    const tryConsumeLaunchIntent = (): boolean => {
      const intent = win.__ramulusPendingLaunchIntent;
      if (!intent) return true;
      if (intent.agentId || intent.companionId || intent.hostId) {
        delete win.__ramulusPendingLaunchIntent;
        handleDeepLink({
          ...(intent.hostId ? { hostId: intent.hostId } : {}),
          ...(intent.agentId ? { agentId: intent.agentId } : {}),
          ...(intent.companionId ? { companionId: intent.companionId } : {}),
        });
        return true;
      }
      if (intent.shareText) {
        const wsId = currentWs(api);
        if (!wsId) return false;
        delete win.__ramulusPendingLaunchIntent;
        api.go("workbench");
        api.setWs(wsId);
        openAgentDraftWithContext(api, wsId, intent.shareText);
        return true;
      }
      if (intent.shortcut === "new") {
        const wsId = currentWs(api);
        if (!wsId) return false;
        delete win.__ramulusPendingLaunchIntent;
        api.go("workbench");
        api.actions.newAgent();
        return true;
      }
      delete win.__ramulusPendingLaunchIntent;
      if (intent.shortcut === "install" && platform.webApp) {
        // Let the browser request installation only after a user click. Normal launches still offer onboarding.
        autoOnboardAttempted.current = true;
        if (ui.getState().onboarding) api.closeOnboarding(false);
        api.openSettings("general", "webApp.install");
      } else if (intent.shortcut === "companion") {
        api.go("companion");
      } else if (intent.shortcut === "attention") {
        api.go("workbench");
        ui.getState().set(() => ({ wbStatus: "needs" }));
      }
      return true;
    };
    if (!tryConsumeLaunchIntent()) {
      const unsub = (store.subscribeTree ?? store.subscribe)(() => {
        if (tryConsumeLaunchIntent()) {
          unsubLaunchIntent?.();
          unsubLaunchIntent = null;
        }
      });
      unsubLaunchIntent = unsub;
    }

    return () => {
      if (platform.kind === "web") {
        window.removeEventListener("hashchange", readCode);
        window.removeEventListener("ramulus:cloud-auth-updated", onWebAuthCallbackCompleted);
      }
      window.removeEventListener("ramulus:deep-link", onDeepLink);
      window.removeEventListener("ramulus:notification-click", onNotificationClickEvent);
      window.removeEventListener("ramulus:open-companion-ref", onOpenCompanionRef);
      window.removeEventListener("ramulus:cloud-device-code", onCloudDeviceCode);
      unsubLaunchIntent?.();
      unsubDesktopDeepLink?.();
      unsubDesktopNotifyClick?.();
      unsubDesktopTrayAction?.();
      unsubDesktopOpenFile?.();
      unsubDesktopQuickEntry?.();
    };
  }, [api, platform, store, ui]);

  const surfaceErrorLabel = t("error.surface");
  const retryLabel = t("common.retry");
  const settingsNode = useMemo(
    () => (
      <ErrorBoundary label={surfaceErrorLabel} retry={retryLabel}>
        <Settings />
      </ErrorBoundary>
    ),
    [surfaceErrorLabel, retryLabel],
  );

  const formTier = useFormTier();
  const inputModality = useInputModality();
  const deviceEnv = useMemo(
    () => buildDeviceEnvironment(formTier, platform.kind, inputModality),
    [formTier, platform.kind, inputModality],
  );

  let pairingScreen: ReactNode = null;
  if (pairCode) {
    pairingScreen = (
      <PairRoute
        client={store.client}
        code={pairCode}
        onDone={() => {
          try {
            history.replaceState(null, "", "/");
          } catch {
            // Ignore history restrictions on non-http schemes (capacitor://)
          }
          setPairCode(null);
          void reconnectPairedHost(store);
        }}
        onFallbackManual={() => {
          try {
            history.replaceState(null, "", "/");
          } catch {
            // Ignore history restrictions on non-http schemes (capacitor://)
          }
          setPairCode(null);
          store.start();
        }}
      />
    );
  } else if (unauthorized && !isRemoteOnlyPlatform(platform)) {
    pairingScreen = <PairingScreen />;
  }
  return (
    <ShellContext.Provider value={api}>
      <ThemeSync platform={platform} persistBootCache={persistBootCache} />
      {pairingScreen ?? (
        <DeviceEnvironmentContext.Provider value={deviceEnv}>
          <WorkbenchEffects
            platform={platform}
            api={api}
            autoOnboard={autoOnboard}
            pairCode={pairCode}
            autoOnboardAttemptedRef={autoOnboardAttempted}
            pendingAgentDeepLinkRef={pendingAgentDeepLinkRef}
          />
          {platform.distribution === "nightly" ? <NightlyFirstRun /> : null}
          <Shell synthetic={synthetic} settings={settingsNode} />
          {onboardingOpen ? (
            <ErrorBoundary label={surfaceErrorLabel} retry={retryLabel}>
              <Onboarding />
            </ErrorBoundary>
          ) : null}
          <OverlayLayer />
        </DeviceEnvironmentContext.Provider>
      )}
    </ShellContext.Provider>
  );
}

function LocaleSync({ i18n }: { i18n: I18n }) {
  const localePref = useUi((s) => s.prefs.locale);
  const locale = useResolvedLocale(localePref);
  useEffect(() => {
    if (i18n.language !== locale) void i18n.changeLanguage(locale).catch(() => {});
    document.documentElement.lang = locale;
    document.documentElement.dir = getLocaleMeta(locale).dir;
    try {
      navigator.serviceWorker?.controller?.postMessage({ type: "ramulus:prewarm", locale });
    } catch {
      // Best-effort offline cache warming.
    }
  }, [i18n, locale]);
  return null;
}

/** Global root drainer for offline-queued `agent.answer` approvals/questions so Mobile Hub taps replay on reconnect even without opening a conversation. */
function OutboxAnswerDrainer({ desktop }: { desktop: boolean }) {
  const host = useHostStore();
  const ui = useUiStore();
  const transferring = useUi((state) => state.transferring);
  const translate = useT();
  const tree = useHostTree();
  const answersByAgent = useAllOutboxAnswers();
  const drainingRef = useRef<Set<string>>(new Set());
  const [browserOnline, setBrowserOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => setBrowserOnline(true);
    const onOffline = () => setBrowserOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  useEffect(() => {
    if (
      transferring ||
      ui.getState().transferring ||
      !browserOnline ||
      (typeof navigator !== "undefined" && navigator.onLine === false)
    )
      return;
    const entries = Object.entries(answersByAgent);
    if (entries.length === 0) return;

    const agentById = new Map(tree.agents.map((a) => [a.id, a]));
    for (const [agentId, list] of entries) {
      if (list.length === 0) continue;
      const agent = agentById.get(agentId);
      const scopeKey = answerScope(host, agentId);
      if (desktop && (!agent || !scopeKey)) continue;
      const eligible = list.filter((item) => (item.scopeKey ? item.scopeKey === scopeKey : !desktop));
      const wsConn = agent ? (host.connectionForWorkspace?.(agent.workspaceId) ?? tree.connection) : tree.connection;

      for (const item of eligible) {
        if (!item.receiptOnly && agent?.attention === null) {
          if (item.status !== "sending") outboxStore.getState().removeAnswer(agentId, item.id);
          continue;
        }
        if (wsConn !== "live") continue;
        if (item.status !== "queued" || drainingRef.current.has(item.id)) continue;
        if (!outboxStore.getState().answersByAgent[agentId]?.includes(item)) continue;
        const preview = tree.pendingPreviews?.[agentId];
        if (!item.receiptOnly && preview && preview.requestId !== item.requestId && agent?.attention !== null) {
          // A newer pending request replaced the stale offline queued one; drop cleanly.
          outboxStore.getState().removeAnswer(agentId, item.id);
          continue;
        }
        drainingRef.current.add(item.id);
        if (item.receiptOnly) {
          void checkAnswerReceipt(host, item, translate("host.receiptNotFound")).finally(() =>
            drainingRef.current.delete(item.id),
          );
          continue;
        }
        outboxStore.getState().markAnswerSending(agentId, item.id);
        void runCommand(
          host,
          "agent.answer",
          {
            agentId,
            requestId: item.requestId,
            answer: item.answer,
          },
          item.id,
        )
          .then((res) => {
            if (!res.error) {
              outboxStore.getState().removeAnswer(agentId, item.id);
              return;
            }
            if (res.receipt === null || res.receipt.error?.code === "outcome_unknown") {
              drainingRef.current.delete(item.id);
              outboxStore.getState().markAnswerQueued(agentId, item.id);
              return;
            }
            const errCode = res.receipt.error?.code ?? "";
            if (
              errCode === "not_found" ||
              errCode === "request_closed" ||
              errCode === "already_answered" ||
              errCode === "not_pending" ||
              /already been handled|closed|not found/i.test(res.error)
            ) {
              outboxStore.getState().removeAnswer(agentId, item.id);
              return;
            }
            outboxStore.getState().markAnswerFailed(agentId, item.id, res.error);
          })
          .finally(() => {
            drainingRef.current.delete(item.id);
          });
      }
    }
  }, [
    answersByAgent,
    browserOnline,
    host,
    tree.agents,
    tree.connection,
    tree.pendingPreviews,
    ui,
    transferring,
    translate,
    desktop,
  ]);

  return null;
}

import { checkWindowOwners, flushWindow, restoreWindow } from "./state/window-transfer.ts";
import { collectWindowBlobKeys } from "./windows.ts";

function WindowRecovery({ retry, open, locked }: { retry: () => void; open: () => void; locked: boolean }) {
  const translate = useT();
  return (
    <div className="window-progress" role="alert">
      <span>{translate(locked ? "window.recovery" : "window.failed")}</span>
      <button type="button" className="btn" onClick={retry}>
        {translate("window.check")}
      </button>
      <button type="button" className="btn" onClick={open}>
        {translate("window.new")}
      </button>
    </div>
  );
}

export function Workbench({
  store,
  platform,
  i18n,
  storageKey = "ramulus.workbench.v1",
  seedPrefsFromKey = null,
  synthetic = false,
  manageStore = true,
  autoOnboard = false,
}: WorkbenchProps) {
  const windows = platform.desktop?.windows;
  const desktopStore = windows ? store : undefined;
  const { ui, blocked } = useMemo(() => {
    const ui = createUiStore(storageKey, {
      seedPrefsFromKey,
      desktopWindow: !!windows,
      preferencesFrom: windows?.identity.preferencesFrom,
      nativeGlass: platform.kind === "desktop" && !!platform.window?.translucency,
    });
    try {
      if (windows) restoreWindow(ui, windows.identity.id, desktopStore);
      return { ui, blocked: false };
    } catch {
      return { ui, blocked: true };
    }
  }, [seedPrefsFromKey, storageKey, windows, desktopStore, platform.kind, platform.window?.translucency]);
  const [recovery, setRecovery] = useState({ ui, blocked });
  const needsRecovery = recovery.ui === ui ? recovery.blocked : blocked;
  const retry = useMemo(
    () => () => {
      if (!windows || !needsRecovery) return;
      try {
        restoreWindow(ui, windows.identity.id, desktopStore);
        setRecovery({ ui, blocked: false });
      } catch {}
    },
    [windows, needsRecovery, ui, desktopStore],
  );
  useEffect(() => {
    if (!windows) return;
    const id = windows.identity.id;
    const check = () => {
      if (needsRecovery) return retry();
      try {
        if (checkWindowOwners(id, store)) return;
        flushWindow(ui, id, store);
      } catch {}
      document.title = "Ramulus";
      void windows.send({ type: "suspend" }).catch(() => {});
      setRecovery({ ui, blocked: true });
    };
    const detach = (store.subscribeTree ?? store.subscribe)(check);
    check();
    return detach;
  }, [needsRecovery, store, retry, windows, ui]);
  const inst = useMemo(() => i18n ?? createLazyI18n(resolveLocalePreference(ui.getState().prefs.locale)), [i18n, ui]);
  const prevStoreRef = useRef<HostStore | null>(null);
  const lastMobileVisRecheckRef = useRef(0);
  useEffect(() => {
    const outboxKey =
      synthetic || !storageKey
        ? null
        : storageKey === "ramulus.workbench.v1"
          ? OUTBOX_STORAGE_KEY
          : `${OUTBOX_STORAGE_KEY}:${storageKey}`;
    setOutboxStorageKey(outboxKey);
    ui.attach?.();
    return () => ui.dispose?.();
  }, [storageKey, synthetic, ui]);
  useEffect(() => {
    if (prevStoreRef.current !== null && prevStoreRef.current !== store) {
      clearFileSessions();
    }
    prevStoreRef.current = store;
  }, [store]);
  useEffect(() => {
    if (!manageStore) return;
    store.start();
    return () => store.stop();
  }, [store, manageStore]);
  // Synchronize ObjectUrlPool with ClientCacheStorage scope purges, sweep orphaned draft blobs (deferred off cold start), and release resources when backgrounded.
  const isMobilePlatform = platform.kind === "mobile";
  const isRemoteOnly = isRemoteOnlyPlatform(platform);
  useEffect(() => {
    let gcTimer: ReturnType<typeof setTimeout> | null = null;
    if (storageKey) {
      gcTimer = setTimeout(() => {
        gcTimer = null;
        const liveBlobKeys = new Set<string>();
        const { draftMaterials, newDraftStash } = ui.getState();
        for (const list of [
          ...Object.values(draftMaterials),
          ...Object.values(newDraftStash).map((stash) => stash.materials),
        ]) {
          for (const m of list) {
            if ((m.kind === "image" || m.kind === "file") && m.blobKey) liveBlobKeys.add(m.blobKey);
          }
        }
        for (const list of Object.values(outboxStore.getState().byAgent)) {
          for (const item of list) {
            for (const pb of item.pendingBlobs ?? []) {
              if (pb.blobKey) liveBlobKeys.add(pb.blobKey);
            }
          }
        }
        if (platform.desktop?.windows && !collectWindowBlobKeys(localStorage, liveBlobKeys)) return;
        void draftBlobStore.gcOrphans(liveBlobKeys, storageKey);
      }, 4_000);
    }
    const unsubPurge = store.cache?.onScopePurged((scopeKey) => {
      mediaUrlPool.purgeScope(scopeKey);
      purgeGitHubAvatars(store, scopeKey);
      clearFileSessions({ preserveWindowEdits: !!platform.desktop?.windows });
    });
    const onAppResume = () => {
      lastMobileVisRecheckRef.current = Date.now();
    };
    const syncPageHidden = () => {
      if (typeof document === "undefined") return;
      if (document.hidden) document.documentElement.dataset.pageHidden = "true";
      else delete document.documentElement.dataset.pageHidden;
    };
    syncPageHidden();
    const unsubWindowInactive = subscribeWindowInactive(() => {
      if (isWindowInactive()) mediaUrlPool.trimUnused();
    });
    // A visible page can lose focus to another window. Desktop also reports native hide/minimize via IPC.
    const onVis = () => {
      syncPageHidden();
      if (document.hidden) {
        mediaUrlPool.trimUnused();
      } else {
        if (typeof navigator !== "undefined" && navigator.onLine === false) return;
        // Remote shells (Web remote-shell / Mobile) own foreground visibility resume & recheck;
        // avoid a competing `resetBackoff: false` recheck that coalesces away their resume flags.
        if (isRemoteOnly && !manageStore) return;
        const st = store.getState();
        if (isRemoteOnly) {
          if (!st.hostSources?.some((s) => s.enabled)) return;
          const now = Date.now();
          if (now - lastMobileVisRecheckRef.current < 5_000) return;
          lastMobileVisRecheckRef.current = now;
        }
        void store.recheck?.({ resetBackoff: false });
      }
    };
    if (isMobilePlatform) {
      window.addEventListener("ramulus:app-resume", onAppResume);
    }
    document.addEventListener("visibilitychange", onVis);
    return () => {
      if (gcTimer !== null) clearTimeout(gcTimer);
      unsubWindowInactive();
      unsubPurge?.();
      if (isMobilePlatform) {
        window.removeEventListener("ramulus:app-resume", onAppResume);
      }
      document.removeEventListener("visibilitychange", onVis);
      if (typeof document !== "undefined") delete document.documentElement.dataset.pageHidden;
    };
  }, [isMobilePlatform, isRemoteOnly, manageStore, storageKey, store, ui, platform.desktop?.windows]);
  if (needsRecovery) {
    let locked = false;
    try {
      if (windows) locked = !checkWindowOwners(windows.identity.id, store);
    } catch {}
    return (
      <I18nProvider i18n={inst}>
        <WindowRecovery locked={locked} retry={retry} open={() => void windows?.send({ type: "new" })} />
      </I18nProvider>
    );
  }
  return (
    <UiContext.Provider value={ui}>
      <I18nProvider i18n={inst}>
        <HostProvider store={store}>
          <OverlayProvider>
            <ImageLightboxProvider platform={platform}>
              <MediaPreviewProvider platform={platform}>
                <LocaleSync i18n={inst} />
                <OutboxAnswerDrainer desktop={!!windows} />
                <Root
                  synthetic={synthetic}
                  platform={platform}
                  autoOnboard={autoOnboard}
                  persistBootCache={Boolean(storageKey) && !synthetic}
                />
              </MediaPreviewProvider>
            </ImageLightboxProvider>
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>
    </UiContext.Provider>
  );
}

/** Mounts the Workbench into an element; returns an unmount function. */
export function mountWorkbench(el: Element, props: WorkbenchProps, wrap?: (node: ReactNode) => ReactNode): () => void {
  const root = createRoot(el);
  const node = <Workbench {...props} />;
  root.render(<StrictMode>{wrap ? wrap(node) : node}</StrictMode>);
  return () => root.unmount();
}
