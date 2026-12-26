// Shell: title bar · rail · destination sidebar · stage window groups ·
// right sidebar, with the responsive seats of docs/en/architecture/clients.md.

import { type CompanionPoseState, DEFAULT_COMPANION_APPEARANCE, ramulusSiteUrl } from "@ramulus/core";
import { getLocaleMeta, LOCALE_META_LIST, loadCatalog } from "@ramulus/i18n/runtime";
import {
  type CSSProperties,
  memo,
  type ReactNode,
  type RefObject,
  type PointerEvent as RPointerEvent,
  type TouchEvent as RTouchEvent,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useCompanionChromeSummary } from "../companion/companion-ref.ts";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { ConnectionTag, LocalHostRecoveryBanner } from "../host/ConnectionControls.tsx";
import { useHostTree } from "../host.tsx";
import { useLocale, useSystemLocale, useT } from "../i18n.tsx";
import { BrandMark, Icon, Kbd } from "../icons.tsx";
import {
  activeCloudUser,
  cloudUserInitials,
  unlockedCloudSyncLabel,
  useCloudAccountState,
} from "../model/use-cloud-account.ts";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import { openExternalUrl } from "../platform-io.ts";
import {
  GitHubMark,
  GoogleMark,
  openCloudSignInDialog,
  startCloudOAuthProvider,
} from "../settings/host/cloud-signin-lazy.tsx";
import { preloadSettingsPage } from "../settings/SettingsPages.tsx";
import { type Group, activeKey as groupActiveKey, type LayoutNode, panes } from "../state/layout.ts";
import {
  DEST_SHORTCUT_ID,
  primaryChord,
  resolveShortcutEvent,
  SHORTCUT_BY_ID,
  shouldAppHandleInTerminal,
} from "../state/shortcuts.ts";
import {
  type DestId,
  type RailDest,
  stepDisplayZoom,
  useShortcutChord,
  useUi,
  useUiStore,
  visibleRailDests,
} from "../state/ui-store.ts";
import { popSystemChromeOverride, pushSystemChromeOverride, transitionThemePrefs } from "../theme-transition.ts";
import { DisplayZoomControl } from "../ui/DisplayZoomControl.tsx";
import { ErrorBoundary } from "../ui/errors.tsx";
import { releaseTiming, releaseVelocity } from "../ui/gesture-motion.ts";
import { animatePanelReveal, cancelPanelReveal } from "../ui/KeepAlivePanels.tsx";
import { deferredSurface, recoverableLazy } from "../ui/lazy-chunk.tsx";
import { StageScaleControl } from "../ui/StageScaleControl.tsx";
import { TranslucencySlider } from "../ui/TranslucencySlider.tsx";
import { usePresence } from "../ui/use-presence.ts";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { toggleArchive } from "../workbench/actions.tsx";
import { requestHistoryFocus } from "../workbench/model/conversation-jump.ts";
import { prefersReducedMotion } from "../workbench/use-smooth-stream.ts";
import { AppMenuButton } from "./AppMenuButton.tsx";
import { keyArg, keyType } from "./api.ts";
import {
  canKeyboardAffectTier,
  clampSidebarWidth,
  computeSeats,
  type FormTier,
  FormTierContext,
  getSidebarResizeBounds,
  MobileCompanionBack,
  RAIL,
  RB_FLOOR,
  resolveDisplayScale,
  resolveSidebarResize,
  SB_FLOOR,
  type Seats,
  SettingsClosingContext,
  type SidebarResizeContext,
  type SidebarResizeOutcome,
  TabVisibilityContext,
  useCssZoom,
  useFormTier,
  useShell,
  useSyncShellFormTier,
  useViewport,
} from "./context.ts";
import { FloatHeader, useDesktopWindows } from "./desktop-windows.tsx";
import {
  applyCornerClearance,
  buildDeviceEnvironment,
  DeviceEnvironmentContext,
  detectClientOS,
  getNativeDisplayCorners,
  readSafeAreaInsets,
  resolveCornerClearance,
  triggerHaptic,
  useDeviceEnvironment,
  useInputModality,
} from "./environment.ts";
import { keyboardLayoutHeight, revealRotatedDraft, useKeyboardStyles, useKeyboardValue } from "./keyboard.ts";
import {
  LazyMobileBottomNav,
  LazyMobileHubOverlay,
  LazyMobileInspectorSheet,
  LazyMobileSubStrip,
  LazyMobileTopBar,
  preloadMobileShell,
} from "./lazy-mobile-shell.tsx";
import { createLiveShortcut } from "./live-shortcut.ts";
import {
  isMobileCompanionTalk,
  MOBILE_CREATE_TARGET,
  mobileHubCoversStage,
  mobileTopBarFloats,
  PLAN_DESTS,
} from "./mobile-shell-meta.ts";
import { useNavigationSheet } from "./navigation-sheet.ts";
import { beginShellResize, isShellResizing, subscribeShellResizing } from "./resize-phase.ts";
import { Stage } from "./Stage.tsx";
import { UpdateNotice, useUpdateAttention } from "./UpdateNotice.tsx";
import { useWebLinks } from "./use-web-links.ts";

// The overlay slots below already supply their own Suspense fallback.
const LazyPalette = recoverableLazy(() => import("./Palette.tsx").then((m) => ({ default: m.Palette })));
const LazyShortcutCheatsheet = recoverableLazy(() =>
  import("./ShortcutCheatsheet.tsx").then((m) => ({ default: m.ShortcutCheatsheet })),
);
const LazyCompanionAvatar = deferredSurface(
  () => import("../companion/CompanionAvatar.tsx").then((m) => ({ default: m.CompanionAvatar })),
  null,
);

import { watchSingleTouch } from "../ui/single-touch.ts";
import { useReleaseSettings } from "./release-settings.ts";
import {
  animateMobileDetailEnter,
  animateMobileHubEnter,
  animateRailReveal,
  animateSidebarDockEnter,
  animateSidebarDockExit,
  animateStageDockSettle,
  animateTabletTurn,
  canAnimateStage,
  cancelStageMotion,
  isPhoneTurn,
  isTabletTurn,
  SIDEBAR_DOCK_EXIT_MS,
} from "./stage-motion.ts";
import {
  drawerMotion,
  mobileBackMotion,
  ownsHorizontalScroll,
  resolveSwipe,
  type SwipeKind,
  swipeStart,
} from "./swipe.ts";
import { ThemeSwatches } from "./ThemeSwatches.tsx";
import { treeKeyDown } from "./TreeRow.tsx";
import { isTouchDragging, restoreOnAbortedDrop, useTouchDragSession } from "./touch-drag.ts";
import type { DestDef } from "./types.ts";
import { useMobileStack } from "./use-mobile-stack.ts";
import { useSidebarPeek } from "./use-sidebar-peek.ts";
import { WorkbenchModeSwitch } from "./WorkbenchModeSwitch.tsx";
import {
  useDisplayFullscreen,
  useFullscreenAction,
  useWebAppInstallation,
  useWindowTrafficLights,
} from "./window-actions.ts";

export interface ShellProps {
  synthetic?: boolean;
  settings?: ReactNode;
}

function useSeats(keyboardAware = false): Seats {
  const api = useShell();
  const floating = api.platform.desktop?.windows?.identity.kind === "float";
  const { w, h } = useViewport();
  const zoom = useUi((s) => s.prefs.zoom);
  const { cssZoom } = resolveDisplayScale(zoom, Boolean(api.platform.window?.setZoomFactor));
  const effW = w / cssZoom;
  const effH = h / cssZoom;
  const needsStableHeight = keyboardAware && canKeyboardAffectTier(effW, effH);
  const stableHeight = useKeyboardValue(needsStableHeight, cssZoom, (kb) => keyboardLayoutHeight(kb, w));
  const sbw = useUi((s) => s.sbw);
  const rbw = useUi((s) => s.rbw);
  const left = useUi((s) => s.left);
  const right = useUi((s) => s.right);
  const railVisible = useUi((s) => s.prefs.rail.visible);
  const dockPriority = useUi((s) => s.dockPriority);
  const destId = useUi((s) => s.dest);
  const dest = api.dests[destId];
  const hasSidebar = !!dest.SidebarBody;
  const hasRight = !!dest.right;
  const prevTier = useRef<FormTier | undefined>(undefined);
  const kbOpen = needsStableHeight && stableHeight > h;
  const kbStableH = kbOpen ? stableHeight / cssZoom : undefined;
  // Subscribe to the effect of a split on the docks. When both layouts fit,
  // the stage can merge without rendering the rest of the shell again.
  const { single, split } = useMemo(() => {
    if (floating) {
      const seats = {
        w: effW,
        h: effH,
        tier: effW >= 1040 ? "wide" : "medium-sheet",
        compact: false,
        left: "sheet",
        right: "sheet",
        leftW: 0,
        rightW: 0,
        leftDocked: false,
        rightDocked: false,
      } satisfies Seats;
      return { single: seats, split: seats };
    }
    const input = {
      sbw,
      rbw,
      left,
      right,
      hasSidebar,
      hasRight,
      railVisible,
      dockPriority,
      keyboardOpen: kbOpen,
      ...(kbStableH !== undefined ? { stableHeight: kbStableH } : {}),
      ...(prevTier.current ? { prevTier: prevTier.current } : {}),
    };
    const single = computeSeats(effW, effH, input);
    prevTier.current = single.tier;
    const split = computeSeats(effW, effH, { ...input, split: true });
    return { single, split: split.leftW === single.leftW && split.rightW === single.rightW ? single : split };
  }, [floating, effW, effH, sbw, rbw, left, right, hasSidebar, hasRight, railVisible, dockPriority, kbOpen, kbStableH]);
  return useUi((s) => (single !== split && s.groups[api.scope(s)]?.root.kind === "split" ? split : single));
}

function useActiveKey(): string | null {
  const api = useShell();
  // Re-evaluate when primary/default Companion hydrates so `api.scope(s)` resolves from `companion@-` to `companion@<companionId>`.
  useHostTree((s) => (s.allCompanions ?? s.companions ?? [])[0]?.companionId ?? s.primaryCompanionId ?? null);
  return useUi((s) => (api.dests[s.dest].Single ? null : groupActiveKey(api.group(s))));
}

type DisplayCornerSyncParams = Omit<
  Parameters<typeof resolveCornerClearance>[0],
  "insets" | "viewport" | "nativeCorners"
> & {
  w: number;
  h: number;
  cssZoom: number;
};

function syncDisplayCorners(p: DisplayCornerSyncParams): void {
  const z = p.cssZoom > 0 ? p.cssZoom : 1;
  const effectiveInsets = readSafeAreaInsets();
  const rawInsets = {
    top: Math.round(effectiveInsets.top * z),
    right: Math.round(effectiveInsets.right * z),
    bottom: Math.round(effectiveInsets.bottom * z),
    left: Math.round(effectiveInsets.left * z),
  };
  const vw = typeof window !== "undefined" ? window.innerWidth : Math.round(p.w * z);
  const vh = typeof window !== "undefined" ? window.innerHeight : Math.round(p.h * z);
  const clearance = resolveCornerClearance({
    cornerFit: p.cornerFit,
    tier: p.tier,
    runtime: p.runtime,
    os: p.os,
    primaryPointer: p.primaryPointer,
    fullscreen: p.fullscreen,
    insets: rawInsets,
    viewport: { w: vw, h: vh },
    nativeCorners: getNativeDisplayCorners(),
  });
  applyCornerClearance(clearance, p.cornerFit);
}

export const Shell = memo(function Shell({ synthetic, settings }: ShellProps) {
  const api = useShell();
  const desktopWindow = useDesktopWindows(api);
  const floating = desktopWindow.identity?.kind === "float" ? desktopWindow.identity : undefined;
  const t = useT();
  const ui = useUiStore();
  const destId = useUi((s) => s.dest);
  const dest = api.dests[destId];
  const sheet = useUi((s) => s.sheet);
  const rightSheet = useUi((s) => s.rightSheet);
  const browsing = useUi((s) => s.browsing);
  const mobileTab = useUi((s) => s.mobileTab);
  const singleWorkspace = useUi((s) => !s.mobileScopeAll && !!s.ws);
  const mobileView = useUi((s) => s.mobileView);
  const computerImmersive = useUi((s) => s.computerPrefs.immersive);
  const compDestRoute = useComputerDestStore((s) => s.route);
  const sidebarDestId: DestId = browsing ?? destId;
  const sidebar = browsing ? api.dests[browsing] : dest;
  const settingsOpen = useUi((s) => s.settings !== null);
  const onboardingOpen = useUi((s) => s.onboarding);
  const railVisible = useUi((s) => s.prefs.rail.visible) && !floating;
  const palette = useUi((s) => s.palette);
  const cheatsheet = useUi((s) => s.cheatsheet);
  const rtabByDest = useUi((s) => s.rtab);
  const sbwPref = useUi((s) => s.sbw);
  const rbwPref = useUi((s) => s.rbw);
  const cssZoom = useCssZoom();
  const leftKbd = useShortcutChord("toggle-left");
  const rightKbd = useShortcutChord("toggle-right");
  const inputModality = useInputModality();
  const os = detectClientOS();
  const readReleaseSettings = useReleaseSettings(api.platform, os);
  const initialKeyboardAware =
    api.platform.kind === "mobile" ||
    inputModality.primaryPointer === "coarse" ||
    !inputModality.canHover ||
    os === "ios" ||
    os === "ipados" ||
    os === "android";
  const seats = useSeats(initialKeyboardAware);
  const env = useMemo(
    () => buildDeviceEnvironment(seats.tier, api.platform.kind, inputModality, os),
    [seats.tier, api.platform.kind, inputModality, os],
  );
  const fitKeyboardViewport = api.platform.kind === "web" && env.keyboardAware;
  const keyboardAware = env.keyboardAware || initialKeyboardAware;
  useSyncShellFormTier(api, seats.tier);
  const key = useActiveKey();
  const isMobileSplit = useUi((s) => seats.compact && !api.dests[s.dest].Single && api.group(s).root.kind === "split");
  const companionTalk =
    seats.compact && isMobileCompanionTalk({ dest: destId, mobileTab, mobileView }, key, isMobileSplit);
  const hasLeftSheet = seats.left === "sheet";
  const { root, rememberOpener } = useNavigationSheet(
    hasLeftSheet && sheet,
    seats.right !== "dock" && !!dest.right && rightSheet,
    browsing,
    destId,
    key,
    env.keyboardAware,
  );
  // Apply keyboard CSS variables, GPU glide choreography, and `.app` data-kb-open / data-mobile-keyboard
  // attributes directly without forcing a full-Shell React re-render on keyboard open/close.
  useKeyboardStyles(keyboardAware, cssZoom, fitKeyboardViewport, undefined, root);
  const leftOn = seats.leftDocked;
  const rightOn = seats.right === "dock" ? seats.rightDocked : !!dest.right && rightSheet;
  const windowsDesktop = env.runtime === "electron" && env.os === "windows";
  const linuxDesktop = env.runtime === "electron" && env.os === "linux";
  const leftShown = seats.left === "dock" ? leftOn : hasLeftSheet && sheet;
  const showSidebarDock = !railVisible && !seats.compact && Boolean(sidebar.SidebarBody);
  const sidebarDockDocked = showSidebarDock && seats.left === "dock" && leftOn;
  const lastLeftWRef = useRef<number>(Math.max(SB_FLOOR, sbwPref));
  if (seats.leftDocked && seats.leftW > 0) {
    lastLeftWRef.current = seats.leftW;
  } else if (seats.left === "dock") {
    lastLeftWRef.current = clampSidebarWidth("left", sbwPref, seats.w);
  }
  const lastRightWRef = useRef<number>(Math.max(RB_FLOOR, rbwPref));
  if (seats.rightDocked && seats.rightW > 0) {
    lastRightWRef.current = seats.rightW;
  } else if (seats.right === "dock") {
    lastRightWRef.current = clampSidebarWidth("right", rbwPref, seats.w);
  }
  const [updateSlot, setUpdateSlot] = useState<HTMLSpanElement | null>(null);
  const [leftDockExiting, setLeftDockExiting] = useState(false);
  const [rightDockExiting, setRightDockExiting] = useState(false);
  const leftFromPeekRef = useRef(false);
  const rightFromPeekRef = useRef(false);
  const stageRef = useRef<HTMLElement>(null);
  const hdLeftRowRef = useRef<HTMLDivElement>(null);
  const hdRightInRef = useRef<HTMLDivElement>(null);
  const rbInRef = useRef<HTMLDivElement>(null);
  const [previewInspector, setPreviewInspector] = useState(false);
  const showRightContent = rightOn || previewInspector;
  // Keep visited primary mode sidebars ("workbench" and "companion") warm across mode switches
  // with `content-visibility: hidden` so Workbench <-> Companion avoids tearing down ~1,500 sidebar nodes.
  const visitedPrimaryLeftRef = useRef<Set<DestId>>(new Set());
  if (
    !seats.compact &&
    (sidebarDestId === "workbench" || sidebarDestId === "companion") &&
    api.dests[sidebarDestId].SidebarBody
  ) {
    visitedPrimaryLeftRef.current.add(sidebarDestId);
  }
  const lastActiveKeyByDestRef = useRef<Partial<Record<DestId, string | null>>>({});
  lastActiveKeyByDestRef.current[destId] = key;
  const [mountedRightDests, setMountedRightDests] = useState<DestId[]>(() =>
    showRightContent && dest.right ? [destId] : [],
  );
  const [rightSheetExiting, setRightSheetExiting] = useState(false);
  const prevRightSheetVisibleRef = useRef(seats.right === "sheet" && showRightContent);
  // Keep the inspector painted from the first frame of its slide out.
  useLayoutEffect(() => {
    const sheetVisible = seats.right === "sheet" && showRightContent;
    const wasSheetVisible = prevRightSheetVisibleRef.current;
    prevRightSheetVisibleRef.current = sheetVisible;
    if (sheetVisible || seats.right !== "sheet" || prefersReducedMotion()) {
      setRightSheetExiting(false);
      return;
    }
    if (!wasSheetVisible) return;
    setRightSheetExiting(true);
    // Let the actual CSS slide retire the content, even on a busy frame.
    // A reversal cancels this wait before the next sheet takes ownership.
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      const slide = inspectorRef.current
        ?.getAnimations?.()
        .find((animation) => "transitionProperty" in animation && animation.transitionProperty === "transform");
      const finish = () => {
        if (!cancelled) setRightSheetExiting(false);
      };
      if (slide) void slide.finished.then(finish, finish);
      else finish();
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [seats.right, showRightContent]);
  const lights = useWindowTrafficLights(api.platform.window);
  const displayFullscreen = useDisplayFullscreen(api.platform.window?.fullscreen);
  const cornerFit = useUi((s) => s.prefs.cornerFit);
  const mobileCoversStage = seats.compact && mobileHubCoversStage(mobileView, mobileTab);
  const hubTab = seats.compact && mobileView === "hub" ? mobileTab : null;
  const prevMobile = useRef({ compact: seats.compact, hubTab });
  useEffect(() => {
    if (seats.compact) void preloadMobileShell();
  }, [seats.compact]);
  const mobileTopFloats = seats.compact && mobileTopBarFloats(mobileView, mobileTab, key, isMobileSplit);
  // Immersive Computer fullscreen works across ALL tiers (Desktop, Tablet & Phone),
  // both in Workbench computer:<sid> split tabs and the dedicated Computer destination!
  // On Phone Landscape, entering a remote desktop automatically engages edge-to-edge immersion.
  const viewingComputerStage =
    (destId === "computer" && compDestRoute.view === "session") || Boolean(key?.startsWith("computer:"));
  const isPhoneLandscapeComputer =
    seats.compact && env.formFactor === "phone" && seats.w > seats.h && seats.h <= 520 && viewingComputerStage;
  const isComputerImmersive =
    (!seats.compact || mobileView === "detail") &&
    !rightOn &&
    !settingsOpen &&
    viewingComputerStage &&
    (computerImmersive || isPhoneLandscapeComputer);
  const mobileNavBaseVisible = seats.compact && !(mobileView === "detail" || settingsOpen);
  const touchDrag = useTouchDragSession((drag) => drag?.payload);
  const prevTouchDragRef = useRef<typeof touchDrag>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const leftEdgeRef = useRef<HTMLDivElement>(null);
  const rightEdgeRef = useRef<HTMLDivElement>(null);
  const canPeek =
    env.input.canHover &&
    env.input.primaryPointer === "fine" &&
    !seats.compact &&
    !sheet &&
    !(seats.right === "sheet" && rightOn) &&
    !settingsOpen &&
    !onboardingOpen &&
    !palette &&
    !cheatsheet &&
    !isComputerImmersive &&
    !touchDrag;
  const canPeekLeft = canPeek && !!dest.SidebarBody && !leftShown;
  const canPeekRight = canPeek && !!dest.right && !rightOn;
  const dismissLeftPeekRef = useRef<(instant?: boolean) => void>(() => {});
  const dismissRightPeekRef = useRef<(instant?: boolean) => void>(() => {});
  const leftPeekCtl = useSidebarPeek({
    side: "left",
    enabled: canPeekLeft,
    shown: leftShown,
    railVisible,
    sidebarRef,
    edgeRef: leftEdgeRef,
    rootRef: root,
    hasOverlay: api.overlays.hasOverlay,
    onOpen: () => dismissRightPeekRef.current(false),
  });
  const rightPeekCtl = useSidebarPeek({
    side: "right",
    enabled: canPeekRight,
    shown: rightOn,
    railVisible,
    sidebarRef: inspectorRef,
    edgeRef: rightEdgeRef,
    rootRef: root,
    hasOverlay: api.overlays.hasOverlay,
    onOpen: () => dismissLeftPeekRef.current(false),
  });
  dismissLeftPeekRef.current = leftPeekCtl.dismiss;
  dismissRightPeekRef.current = rightPeekCtl.dismiss;
  const leftPeek = canPeekLeft && leftPeekCtl.peek;
  const rightPeek = canPeekRight && rightPeekCtl.peek;
  const renderLeftPeek = !leftShown && leftPeekCtl.peekRendered;
  const renderRightPeek = !rightOn && rightPeekCtl.peekRendered;
  const dockHeader = seats.right === "dock" && !renderRightPeek;
  const windowsDock = windowsDesktop && dockHeader;
  const tabsFit = useWindowsInspectorFit(root, windowsDock && rightOn ? dest : null);
  const dockHeaderInSidebar = windowsDock && (!tabsFit || (dest.right?.tabs.length ?? 0) <= 1);
  const headerInTitleBar = dockHeader && !dockHeaderInSidebar;
  // An idle hover target must not replace a sheet's closed position or
  // disable its transition. Live peeks still own their full retract glide.
  const useLeftPeekFrame = canPeekLeft && !leftDockExiting && (seats.left === "dock" || renderLeftPeek);
  const useRightPeekFrame =
    canPeekRight && !previewInspector && !rightDockExiting && (seats.right === "dock" || renderRightPeek);
  const leftInteractive = leftShown || leftPeek;
  const rightInteractive = rightOn || rightPeek;
  // Match the direction of the mode switch while keeping its dock fixed.
  // Reopening a drawer or resizing already has its own shell motion.
  const visibleMode =
    leftInteractive && !seats.compact && !browsing && (destId === "workbench" || destId === "companion")
      ? destId
      : null;
  const previousMode = useRef(visibleMode);
  useLayoutEffect(() => {
    const from = previousMode.current;
    previousMode.current = visibleMode;
    if (!from || !visibleMode || from === visibleMode || !sidebarRef.current) return;
    const direction = visibleMode === "companion" ? 1 : -1;
    const panels = sidebarRef.current.querySelectorAll<HTMLElement>(':scope > [data-sb-active="true"]:not(:empty)');
    for (const panel of panels) animatePanelReveal(panel, "horizontal", direction);
    // An interrupted reveal would override the inactive sidebar's opacity.
    return () => {
      for (const panel of panels) cancelPanelReveal(panel);
    };
  }, [visibleMode]);
  const leftIdle = seats.left === "dock" && !leftOn && !leftPeek && !renderLeftPeek && !leftDockExiting;
  const shouldMountRightNow = Boolean(dest.right && (showRightContent || renderRightPeek));
  const rightMounted = shouldMountRightNow || (Boolean(dest.right) && mountedRightDests.includes(destId));
  const leftKeepAliveDests: DestId[] = [];
  if (!seats.compact) {
    for (const primaryId of PRIMARY_KEEP_ALIVE_DESTS) {
      if (
        (visitedPrimaryLeftRef.current.has(primaryId) || primaryId === sidebarDestId) &&
        api.dests[primaryId].SidebarBody
      ) {
        leftKeepAliveDests.push(primaryId);
      }
    }
    if (!leftKeepAliveDests.includes(sidebarDestId) && sidebar.SidebarBody) {
      leftKeepAliveDests.push(sidebarDestId);
    }
  }
  const rightDestsToRender: DestId[] = [];
  if (!seats.compact) {
    for (const primaryId of PRIMARY_KEEP_ALIVE_DESTS) {
      if (
        api.dests[primaryId].right &&
        (mountedRightDests.includes(primaryId) || (primaryId === destId && shouldMountRightNow))
      ) {
        rightDestsToRender.push(primaryId);
      }
    }
    if (
      dest.right &&
      !rightDestsToRender.includes(destId) &&
      (shouldMountRightNow || mountedRightDests.includes(destId))
    ) {
      rightDestsToRender.push(destId);
    }
  }
  const rightIdle =
    !rightInteractive && !renderRightPeek && !previewInspector && !rightSheetExiting && !rightDockExiting;
  const leftResizable =
    !seats.compact &&
    seats.left === "dock" &&
    leftOn &&
    Boolean(sidebar.SidebarBody) &&
    !leftDockExiting &&
    !settingsOpen &&
    !isComputerImmersive;
  const rightResizable =
    !seats.compact &&
    seats.right === "dock" &&
    rightOn &&
    Boolean(dest.right) &&
    !rightDockExiting &&
    !settingsOpen &&
    !isComputerImmersive;
  const prevDockRef = useRef({
    leftOn,
    rightOn,
    seats,
    railVisible,
  });

  // A dock becoming a closed sheet must already be off screen on the first
  // portrait frame. Allow ordinary sheet gestures again after that paint.
  useLayoutEffect(() => {
    const app = root.current;
    if (!app || seats.left !== "sheet" || prevDockRef.current.seats.left !== "dock") return;
    app.dataset.changingSeats = "true";
    const restore = () => {
      delete app.dataset.changingSeats;
    };
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(restore);
    });
    return () => {
      cancelAnimationFrame(frame);
      restore();
    };
  }, [root, seats.left]);

  // Single-pass dock layout paired with synchronized GPU WAAPI enter/exit glides for Left & Right sidebars.
  useLayoutEffect(() => {
    const prev = prevDockRef.current;
    prevDockRef.current = { leftOn, rightOn, seats, railVisible };
    if (
      root.current &&
      ((env.formFactor === "tablet" && isTabletTurn(prev.seats, seats)) ||
        (env.formFactor === "phone" && isPhoneTurn(prev.seats, seats)))
    ) {
      setLeftDockExiting(false);
      setRightDockExiting(false);
      leftFromPeekRef.current = false;
      rightFromPeekRef.current = false;
      cancelStageMotion(sidebarRef.current);
      cancelStageMotion(inspectorRef.current);
      cancelStageMotion(rbInRef.current);
      cancelStageMotion(stageRef.current);
      cancelStageMotion(hdLeftRowRef.current);
      cancelStageMotion(hdRightInRef.current);
      revealRotatedDraft(cssZoom);
      animateTabletTurn(root.current, prev.seats, seats);
      return;
    }

    let stageDeltaX = 0;

    if (seats.left !== "dock" || seats.compact) {
      setLeftDockExiting(false);
      cancelStageMotion(sidebarRef.current);
      leftFromPeekRef.current = false;
    } else if (prev.seats.left === "dock" && prev.leftOn !== leftOn) {
      if (leftOn) {
        setLeftDockExiting(false);
        const fromPeek = leftFromPeekRef.current;
        leftFromPeekRef.current = false;
        animateSidebarDockEnter(sidebarRef.current, "left", { fromPeek, headerEl: hdLeftRowRef.current });
        stageDeltaX -= fromPeek ? 12 : 26;
      } else if (canAnimateStage()) {
        setLeftDockExiting(true);
        stageDeltaX += 26;
      } else {
        cancelStageMotion(sidebarRef.current);
        setLeftDockExiting(false);
      }
    }

    if (seats.right !== "dock" || seats.compact) {
      setRightDockExiting(false);
      cancelStageMotion(inspectorRef.current);
      cancelStageMotion(rbInRef.current);
      rightFromPeekRef.current = false;
    } else if (prev.seats.right === "dock" && prev.rightOn !== rightOn) {
      if (rightOn) {
        setRightDockExiting(false);
        const fromPeek = rightFromPeekRef.current;
        rightFromPeekRef.current = false;
        animateSidebarDockEnter(rbInRef.current ?? inspectorRef.current, "right", {
          fromPeek,
          headerEl: hdRightInRef.current,
          exitEl: inspectorRef.current,
        });
        stageDeltaX += fromPeek ? 12 : 26;
      } else if (canAnimateStage()) {
        setRightDockExiting(true);
        stageDeltaX -= 26;
      } else {
        cancelStageMotion(rbInRef.current);
        setRightDockExiting(false);
      }
    }

    if (!seats.compact && !prev.seats.compact && !prev.railVisible && railVisible) {
      animateRailReveal(root.current?.querySelector<HTMLElement>(".rail") ?? null);
      stageDeltaX -= 18;
    }

    if (stageDeltaX !== 0) {
      animateStageDockSettle(stageRef.current, stageDeltaX);
    }
  }, [leftOn, rightOn, seats, env.formFactor, cssZoom, railVisible, root]);

  useLayoutEffect(() => {
    if (!leftDockExiting) return;
    const el = sidebarRef.current;
    // Keep fill:"forwards" alive until React commits data-dock-exiting=false,
    // then the useLayoutEffect cleanup cancels the WAAPI effect with zero 1-frame flash.
    const finish = () => {
      setLeftDockExiting(false);
    };
    const anim = animateSidebarDockExit(el, "left");
    if (!anim) {
      setLeftDockExiting(false);
      return;
    }
    const duration = anim.effect?.getComputedTiming().endTime;
    const timer = setTimeout(finish, (typeof duration === "number" ? duration : SIDEBAR_DOCK_EXIT_MS) + 24);
    anim.onfinish = () => {
      clearTimeout(timer);
      finish();
    };
    return () => {
      clearTimeout(timer);
      cancelStageMotion(el, anim);
    };
  }, [leftDockExiting]);

  useLayoutEffect(() => {
    if (!rightDockExiting) return;
    const el = inspectorRef.current;
    // Keep fill:"forwards" alive until React commits data-dock-exiting=false,
    // then the useLayoutEffect cleanup cancels the WAAPI effect with zero 1-frame flash.
    const finish = () => {
      setRightDockExiting(false);
    };
    const anim = animateSidebarDockExit(el, "right", rbInRef.current);
    if (!anim) {
      setRightDockExiting(false);
      return;
    }
    const duration = anim.effect?.getComputedTiming().endTime;
    const timer = setTimeout(finish, (typeof duration === "number" ? duration : SIDEBAR_DOCK_EXIT_MS) + 24);
    anim.onfinish = () => {
      clearTimeout(timer);
      finish();
    };
    return () => {
      clearTimeout(timer);
      cancelStageMotion(el, anim);
    };
  }, [rightDockExiting]);
  useEffect(() => {
    if (!shouldMountRightNow) return;
    setMountedRightDests((prev) => {
      if (prev.includes(destId)) return prev;
      const keptPrimary = prev.filter((id) => id === "workbench" || id === "companion");
      return [...keptPrimary, destId];
    });
  }, [destId, shouldMountRightNow]);
  const [swipingBack, setSwipingBack] = useState(false);
  const stackTab =
    seats.compact &&
    !isMobileSplit &&
    ((mobileTab === "workbench" && (mobileView === "hub" || key?.startsWith("agent:"))) ||
      (mobileTab === "companion" && (mobileView === "hub" || companionTalk)))
      ? mobileTab
      : null;
  const pageSlide = useMobileStack(
    root,
    stackTab,
    mobileView === "detail",
    Boolean(swipingBack || touchDrag || settingsOpen || rightOn || palette || onboardingOpen),
  );
  const removeTouchMove = useRef<(() => void) | null>(null);
  const swipeSettle = useRef<{ animation: Animation; enteringHub: boolean } | null>(null);
  const swipeHint = useRef<HTMLDivElement>(null);
  const swipeRef = useRef<{
    kind: SwipeKind | null;
    resolve: (rightward: boolean) => SwipeKind | null;
    source: "pointer" | "touch";
    id: number;
    startX: number;
    startY: number;
    viewportWidth: number;
    backThreshold: number;
    lastX: number;
    lastTime: number;
    vx: number;
    locked: boolean;
    crossed: boolean;
    target: Element;
    drawer?: ReturnType<typeof drawerMotion>;
    settingsSlide?: { main: HTMLElement | null; nav: HTMLElement | null };
    iosBack: boolean;
    reducedMotion: boolean;
  } | null>(null);
  const swipeMoveRafRef = useRef<number | null>(null);
  const backMotion = useRef<ReturnType<typeof mobileBackMotion> | null>(null);

  useLayoutEffect(() => {
    const app = root.current;
    if (!swipingBack || !app) return;
    app.classList.add("is-swiping-back");
    const motion = mobileBackMotion(app);
    cancelStageMotion(motion.hub);
    backMotion.current = motion;
    const d = swipeRef.current;
    if (d) motion.paint(d.lastX - d.startX, d.viewportWidth, cssZoom);
    return () => {
      app.classList.remove("is-swiping-back");
      motion.clear();
      backMotion.current = null;
    };
  }, [swipingBack, root, cssZoom]);

  const resetSwipeVisuals = useCallback(() => {
    if (swipeMoveRafRef.current !== null) {
      cancelAnimationFrame(swipeMoveRafRef.current);
      swipeMoveRafRef.current = null;
    }
    swipeSettle.current?.animation.cancel();
    swipeSettle.current = null;
    removeTouchMove.current?.();
    removeTouchMove.current = null;
    setPreviewInspector(false);
    if (swipeHint.current) delete swipeHint.current.dataset.action;
    const appEl = root.current;
    if (appEl) {
      delete appEl.dataset.swipeSettle;
      appEl.style.removeProperty("--swipe-time");
      appEl.style.removeProperty("--swipe-ease");
      for (const selector of [
        ".sb",
        ".rb",
        ".drawer-scrim",
        ".set-veil",
        ".set-veil .set-main",
        ".set-veil .set-push-nav",
      ]) {
        const panel = appEl.querySelector<HTMLElement>(selector);
        if (!panel) continue;
        delete panel.dataset.swiping;
        panel.style.removeProperty("transform");
        panel.style.removeProperty("visibility");
        panel.style.removeProperty("transition");
        panel.style.removeProperty("opacity");
      }
    }
    setSwipingBack(false);
  }, [root]);

  // The swipe already paints the incoming Hub. Never replay its entrance on release.
  useLayoutEffect(() => {
    const prev = prevMobile.current;
    prevMobile.current = { compact: seats.compact, hubTab };
    if (!seats.compact || !prev.compact || swipingBack || pageSlide || touchDrag || prev.hubTab === hubTab) return;
    if (hubTab) {
      const page =
        hubTab === "computer" ? stageRef.current : root.current?.querySelector<HTMLElement>(":scope > .mob-hub");
      animateMobileHubEnter(page ?? null, prev.hubTab, hubTab);
    } else if (prev.hubTab && prev.hubTab !== "computer") {
      animateMobileDetailEnter(stageRef.current, key);
    }
  }, [key, hubTab, seats.compact, swipingBack, pageSlide, touchDrag, root]);

  useLayoutEffect(() => {
    const cancel = () => {
      if (!swipeRef.current && !swipeSettle.current) return;
      swipeRef.current = null;
      resetSwipeVisuals();
    };
    window.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
      cancel();
    };
  }, [resetSwipeVisuals]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: cancel when the owning view changes
  useLayoutEffect(() => {
    // A successful release changes the route immediately. Any further navigation interrupts it.
    if (swipeSettle.current?.enteringHub && mobileCoversStage) {
      swipeSettle.current.enteringHub = false;
      return;
    }
    if (!swipeRef.current && !swipeSettle.current) return;
    swipeRef.current = null;
    resetSwipeVisuals();
  }, [
    destId,
    key,
    mobileTab,
    mobileView,
    mobileCoversStage,
    seats.tier,
    settingsOpen,
    rightOn,
    leftShown,
    palette,
    cheatsheet,
    onboardingOpen,
    isComputerImmersive,
    resetSwipeVisuals,
  ]);

  // Sync system status bar hiding/darkening while Computer immersive fullscreen is active.
  useEffect(() => {
    if (!isComputerImmersive) return;
    pushSystemChromeOverride({
      id: "computer-immersive",
      appearance: "dark",
      statusBarColor: "#0c0e0d",
      navigationBarColor: "#0c0e0d",
      hidden: true,
    });
    return () => popSystemChromeOverride("computer-immersive");
  }, [isComputerImmersive]);

  // Keep `.app.resizing` and `:root.is-shell-resizing` synchronized with ref-counted shell resize
  // phases (sidebar drags, split divider drags, and Desktop OS window drag-resize) so backdrop blurs
  // & transitions pause cleanly without needing `:root:has(.app.resizing)` style invalidation.
  useEffect(() => {
    const sync = (resizing: boolean) => {
      const appEl = root.current;
      if (appEl) appEl.classList.toggle("resizing", resizing);
      document.documentElement.classList.toggle("is-shell-resizing", resizing);
    };
    if (isShellResizing()) sync(true);
    const unsub = subscribeShellResizing(sync);
    return () => {
      unsub();
      document.documentElement.classList.remove("is-shell-resizing");
    };
  }, [root]);

  // Listen for native Android hardware back button dispatched by @ramulus/mobile.
  useEffect(() => {
    const onNativeBack = (ev: Event) => {
      if (api.handleBackNavigation()) ev.preventDefault();
    };
    window.addEventListener("ramulus:back-navigation", onNativeBack);
    return () => window.removeEventListener("ramulus:back-navigation", onNativeBack);
  }, [api]);

  const vhBand: "tight" | "compact" | "tall" = seats.h <= 640 ? "tight" : seats.h <= 780 ? "compact" : "tall";

  useLayoutEffect(() => {
    const docEl = document.documentElement;
    const prevTier = docEl.dataset.tier;
    docEl.dataset.tier = seats.tier;
    docEl.dataset.vhBand = vhBand;
    docEl.dataset.formFactor = env.formFactor;
    docEl.dataset.runtime = env.runtime;
    docEl.dataset.os = env.os;
    docEl.dataset.pointer = env.input.primaryPointer;
    docEl.dataset.hover = env.input.canHover ? "hover" : "none";
    docEl.dataset.kbdMode = env.input.keyboardMode;
    if (!seats.compact) delete docEl.dataset.mobileBnav;
    if (displayFullscreen) docEl.dataset.fullscreen = "true";
    else delete docEl.dataset.fullscreen;
    if (prevTier !== seats.tier) {
      window.dispatchEvent(new CustomEvent("ramulus:tier-change", { detail: { tier: seats.tier } }));
    }
  }, [seats.tier, seats.compact, vhBand, env, displayFullscreen]);

  // Synchronize physical screen rounded-corner clearance & floating concentric sheet geometry
  // across Android 12+ RoundedCorner, iOS safe areas, PWA standalone, and H5 Fullscreen.
  const cornerParamsRef = useRef({
    cornerFit,
    tier: seats.tier,
    w: seats.w,
    h: seats.h,
    runtime: env.runtime,
    os: env.os,
    primaryPointer: env.input.primaryPointer,
    fullscreen: displayFullscreen || isComputerImmersive,
    cssZoom,
  });
  cornerParamsRef.current = {
    cornerFit,
    tier: seats.tier,
    w: seats.w,
    h: seats.h,
    runtime: env.runtime,
    os: env.os,
    primaryPointer: env.input.primaryPointer,
    fullscreen: displayFullscreen || isComputerImmersive,
    cssZoom,
  };
  const syncCornersNow = useCallback(() => {
    syncDisplayCorners(cornerParamsRef.current);
  }, []);

  useLayoutEffect(() => {
    syncDisplayCorners({
      cornerFit,
      tier: seats.tier,
      w: cornerParamsRef.current.w,
      h: cornerParamsRef.current.h,
      runtime: env.runtime,
      os: env.os,
      primaryPointer: env.input.primaryPointer,
      fullscreen: displayFullscreen || isComputerImmersive,
      cssZoom,
    });
  }, [
    cornerFit,
    seats.tier,
    env.runtime,
    env.os,
    env.input.primaryPointer,
    displayFullscreen,
    isComputerImmersive,
    cssZoom,
  ]);

  useEffect(() => {
    let raf: number | null = null;
    const scheduleSync = () => {
      if (typeof requestAnimationFrame !== "function") {
        syncCornersNow();
        return;
      }
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        syncCornersNow();
      });
    };
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("orientationchange", syncCornersNow, { passive: true });
    window.addEventListener("ramulus:insets-change", syncCornersNow);
    window.addEventListener("ramulus:corners-change", syncCornersNow);
    window.addEventListener("ramulus:zoom-change", scheduleSync);
    document.addEventListener("fullscreenchange", syncCornersNow, { passive: true });
    document.addEventListener("webkitfullscreenchange", syncCornersNow, { passive: true });
    return () => {
      if (raf !== null) cancelAnimationFrame(raf);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("orientationchange", syncCornersNow);
      window.removeEventListener("ramulus:insets-change", syncCornersNow);
      window.removeEventListener("ramulus:corners-change", syncCornersNow);
      window.removeEventListener("ramulus:zoom-change", scheduleSync);
      document.removeEventListener("fullscreenchange", syncCornersNow);
      document.removeEventListener("webkitfullscreenchange", syncCornersNow);
    };
  }, [syncCornersNow]);

  useLayoutEffect(() => {
    const docEl = document.documentElement;
    return () => {
      delete docEl.dataset.tier;
      delete docEl.dataset.formFactor;
      delete docEl.dataset.runtime;
      delete docEl.dataset.os;
      delete docEl.dataset.pointer;
      delete docEl.dataset.hover;
      delete docEl.dataset.kbdMode;
      delete docEl.dataset.mobileBnav;
      delete docEl.dataset.fullscreen;
      delete docEl.dataset.cornerFit;
      delete docEl.dataset.sheetFloat;
    };
  }, []);

  // Clear temporary overlay sheets cleanly when resizing into a docked tier (preserving persisted intent)
  useEffect(() => {
    if (!hasLeftSheet && sheet) ui.getState().set(() => ({ sheet: false, browsing: null }));
  }, [hasLeftSheet, sheet, ui]);
  useEffect(() => {
    if (seats.right === "dock" && rightSheet) ui.getState().set(() => ({ rightSheet: false }));
  }, [seats.right, rightSheet, ui]);

  // The inbox owns one navigation entry. Opening individual chats uses the local detail stack.
  useNavHistory(destId, seats.compact && destId === "companion" ? null : key);
  useShortcuts(seats, rightOn, rememberOpener);
  useWebLinks(api);

  const shortcutBindings = useUi((state) => state.prefs.shortcuts.bindings);
  useEffect(() => {
    void api.platform.desktop?.setShortcutBindings?.(shortcutBindings).catch(console.error);
  }, [api.platform.desktop, shortcutBindings]);

  // Wire Desktop native menu actions, webview forwarded shortcuts & notification click deep-links.
  useEffect(() => {
    const de = api.platform.desktopEvents;
    if (!de) return;
    const liveShortcut = createLiveShortcut(api);
    const unsubMenu = de.onMenuAction?.((action) => {
      switch (action) {
        case "computer-live":
          void liveShortcut.run();
          return;
        case "open-settings":
          api.openSettings("general");
          return;
        case "open-updates":
          api.openSettings("about", "set.desktop.updates");
          return;
        case "open-keys":
          api.openSettings("keys");
          return;
        case "open-voice":
          api.openSettings("voice", "voice.sttSection");
          return;
        case "command-palette":
          api.openPalette("command");
          return;
        case "shortcuts-cheatsheet":
          api.openCheatsheet();
          return;
        case "new-agent":
          api.actions.newAgent();
          return;
        case "new-terminal":
          api.actions.newTerminal();
          return;
        case "new-browser":
          api.actions.newBrowser();
          return;
        case "open-folder":
          api.actions.addWorkspace();
          return;
        case "zoom-in":
        case "zoom-out":
        case "zoom-reset": {
          const curZoom = api.ui.getState().prefs.zoom;
          const nextZoom = action === "zoom-reset" ? 1 : stepDisplayZoom(curZoom, action === "zoom-in" ? 1 : -1);
          if (nextZoom !== curZoom) api.ui.getState().set((st) => ({ prefs: { ...st.prefs, zoom: nextZoom } }));
          return;
        }
      }
    });
    const unsubWebview = de.onWebviewShortcut?.((ev) => {
      const target = document.querySelector<HTMLElement>('.pane[data-focus="true"]') ?? window;
      target.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: ev.key,
          ...(ev.code ? { code: ev.code } : {}),
          metaKey: ev.metaKey,
          ctrlKey: ev.ctrlKey,
          altKey: ev.altKey,
          shiftKey: ev.shiftKey,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    return () => {
      liveShortcut.dispose();
      unsubMenu?.();
      unsubWebview?.();
    };
  }, [api]);

  const railW = railVisible ? RAIL : 0;
  const peekW = Math.min(clampSidebarWidth("left", sbwPref, seats.w), Math.max(SB_FLOOR, seats.w - railW - 44));
  const style = {
    "--sbw-v": `${seats.leftW}px`,
    "--sbw-target": `${lastLeftWRef.current}px`,
    "--sbw-peek": `${peekW}px`,
    "--rbw-peek": `${clampSidebarWidth("right", rbwPref, seats.w)}px`,
    "--rbw-v": `${seats.rightW}px`,
    "--rbw-target": `${lastRightWRef.current}px`,
  } as CSSProperties;
  const closeSheets = () => ui.getState().set(() => ({ sheet: false, rightSheet: false, browsing: null }));
  const seatsLeftRef = useRef(seats.left);
  seatsLeftRef.current = seats.left;
  const seatsRightRef = useRef(seats.right);
  seatsRightRef.current = seats.right;
  const rightOnRef = useRef(rightOn);
  rightOnRef.current = rightOn;
  const chooseDestination = useCallback(
    (id: DestId) => {
      const s = ui.getState();
      if (s.settings !== null || seatsLeftRef.current === "dock" || !api.dests[id].SidebarBody) {
        api.go(id);
        return;
      }
      if (!s.sheet) rememberOpener();
      s.set(() => ({
        sheet: true,
        rightSheet: false,
        browsing: id === s.dest ? null : id,
      }));
    },
    [api, rememberOpener, ui],
  );
  const rightPeekRef = useRef(rightPeek);
  rightPeekRef.current = rightPeek;
  const toggleRight = useCallback(() => {
    const s = ui.getState();
    if (!api.dests[s.dest].right) return;
    const currentlyOpen = rightOnRef.current;
    if (!currentlyOpen && rightPeekRef.current) rightFromPeekRef.current = true;
    rightPeekCtl.dismiss(true);
    if (!currentlyOpen && seatsRightRef.current !== "dock") rememberOpener();
    api.setRight(!currentlyOpen);
  }, [api, rememberOpener, rightPeekCtl.dismiss, ui]);

  // Spring-loaded drawer & sheet auto-tuck: when a touch drag starts from an overlay drawer,
  // dismiss the blocking sheet immediately so the underlying Stage & Composer drop zones appear.
  useLayoutEffect(() => {
    const prev = prevTouchDragRef.current;
    prevTouchDragRef.current = touchDrag;
    if (!touchDrag || prev === touchDrag) return;
    // Cancel any in-flight drawer swipe and clear inline transforms so overlay sheets retract cleanly off-screen.
    swipeRef.current = null;
    resetSwipeVisuals();
    const s = ui.getState();
    const patch: Partial<ReturnType<typeof ui.getState>> = {};
    if (!seats.compact) {
      if (seats.left === "sheet" && s.sheet) {
        patch.sheet = false;
        patch.browsing = null;
      }
      if (seats.right === "sheet" && s.rightSheet) {
        patch.rightSheet = false;
      }
    } else {
      if (s.rightSheet) patch.rightSheet = false;
      if (touchDrag.origin === "hub" && s.mobileView === "hub") {
        patch.mobileView = "detail";
      }
    }
    if (Object.keys(patch).length > 0) {
      restoreOnAbortedDrop(touchDrag, () => {
        const current = ui.getState();
        if (
          current.dest !== s.dest ||
          current.mobileTab !== s.mobileTab ||
          current.mobileView !== (patch.mobileView ?? s.mobileView) ||
          current.rightSheet ||
          current.sheet ||
          current.settings ||
          current.palette
        )
          return;
        current.set(() => ({
          ...(patch.sheet === false ? { sheet: s.sheet, browsing: s.browsing } : {}),
          ...(patch.rightSheet === false ? { rightSheet: s.rightSheet } : {}),
          ...(patch.mobileView ? { mobileView: s.mobileView } : {}),
        }));
      });
      s.set(() => patch);
    }
  }, [touchDrag, seats.compact, seats.left, seats.right, ui, resetSwipeVisuals]);

  const beginShellSwipe = (
    source: "pointer" | "touch",
    id: number,
    x: number,
    y: number,
    time: number,
    target: EventTarget | null,
  ) => {
    if (swipeSettle.current) resetSwipeVisuals();
    if (swipeRef.current) return;
    if (palette || cheatsheet || onboardingOpen || api.overlays.hasOverlay()) return;
    if (isTouchDragging() || !(target instanceof Element)) return;
    const start = swipeStart(target);
    if (!start) return;
    const ios = env.runtime === "capacitor-ios" || (env.runtime === "pwa-standalone" && env.os === "ios");
    const android = env.runtime === "capacitor-android" || env.os === "android";
    const edge = ios ? 34 : android ? 60 : 48;
    const reserved = x < (ios ? 0 : android ? 24 : 20);
    // Resize cancels the contact. Keep layout reads out of the drag and release.
    const viewportWidth = window.innerWidth > 0 ? window.innerWidth : 390;
    const fromRight = x >= viewportWidth - edge;
    const settings = readReleaseSettings();
    const resolve = (rightward: boolean) => {
      const railEnd =
        rightward && railVisible && !seats.compact && start !== "reading"
          ? root.current?.querySelector(".rail")?.getBoundingClientRect().right
          : undefined;
      return resolveSwipe(
        {
          tier: seats.tier,
          mobileSwipeBack: settings.mobileSwipeBack,
          settings: settingsOpen,
          immersive: isComputerImmersive,
          hub: mobileView === "hub" ? mobileTab : null,
          singleWorkspace,
          planOverview: (destId === "plans" && (!key || key === "plans:overview")) || destId === "history",
          leftShown,
          rightShown: rightOn,
          canOpenLeft: !seats.compact && !!dest.SidebarBody,
          canOpenRight: !!dest.right,
          start,
          fromRight,
          fromLeft: x <= Math.max(edge, railEnd ? railEnd + 36 : 0),
          reserved,
        },
        rightward,
      );
    };
    swipeRef.current = {
      kind: null,
      resolve,
      source,
      id,
      startX: x,
      startY: y,
      viewportWidth,
      backThreshold: settings.swipeBackPercent / 100,
      lastX: x,
      lastTime: time,
      vx: 0,
      locked: false,
      crossed: false,
      target,
      iosBack: ios,
      reducedMotion: prefersReducedMotion(),
    };
  };

  const moveShellSwipe = (source: "pointer" | "touch", id: number, x: number, y: number, time: number) => {
    const d = swipeRef.current;
    if (!d || d.source !== source || d.id !== id) return;
    if (isTouchDragging() || d.target.closest('[data-drag-armed="true"]')) {
      swipeRef.current = null;
      resetSwipeVisuals();
      return;
    }
    const dx = x - d.startX;
    const dy = y - d.startY;
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    const dt = Math.max(1, time - d.lastTime);
    const instantV = (x - d.lastX) / dt;
    d.vx = d.locked ? d.vx * 0.35 + instantV * 0.65 : instantV;
    d.lastX = x;
    d.lastTime = time;

    if (!d.locked) {
      if (absDy > 10 && absDy > absDx) {
        swipeRef.current = null;
        return;
      }
      if (absDx > 8 && absDx > absDy * 1.25) {
        const kind = d.resolve(dx > 0);
        const iosBack = d.iosBack && (kind === "mobile-back" || kind === "settings-back");
        if (
          !kind ||
          api.overlays.hasOverlay() ||
          !d.target.isConnected ||
          window.getSelection()?.type === "Range" ||
          ownsHorizontalScroll(d.target, root.current, iosBack)
        ) {
          swipeRef.current = null;
          return;
        }
        d.kind = kind;
        d.locked = true;
        if (!d.reducedMotion && d.kind === "open-right" && seats.right === "sheet") setPreviewInspector(true);
        if (!d.reducedMotion && d.kind === "mobile-back") {
          // Take over a just-opened conversation at its visible edge.
          if (pageSlide === "push" && stageRef.current) {
            d.startX -= Math.max(0, stageRef.current.getBoundingClientRect().left);
          }
          cancelStageMotion(stageRef.current);
          setSwipingBack(true);
        }
      } else {
        return;
      }
    }

    const appEl = root.current;
    if (!appEl || !d.kind) return;

    // Hold dock geometry steady until release. A directional cue previews
    // the destination without mounting a bottom sheet or a dock.
    if (d.kind === "plan-section") return;
    if (
      d.reducedMotion ||
      d.kind === "create-back" ||
      (seats.tier !== "medium-sheet" && d.kind !== "mobile-back" && d.kind !== "settings-back")
    ) {
      const hint = swipeHint.current;
      if (!hint) return;
      const rightward = ["mobile-back", "settings-back", "create-back", "open-left", "close-right"].includes(d.kind);
      const distance = Math.max(0, rightward ? dx : -dx);
      hint.dataset.action = d.kind;
      hint.style.setProperty("--swipe-y", `${Math.max(40, Math.min(window.innerHeight - 40, d.startY)) / cssZoom}px`);
      hint.style.setProperty("--swipe-progress", String(Math.min(1, distance / 52)));
      return;
    }

    if (d.kind === "settings-back") {
      const vw = d.viewportWidth;
      const clampedDx = Math.max(0, Math.min(vw, dx));
      const veil = appEl.querySelector<HTMLElement>(".set-veil");
      if (veil) {
        // The CSS travel token exists only when the page can cover the list
        // opaquely. Keep geometry reads out of subsequent pointer moves.
        d.settingsSlide ??= {
          main:
            veil.dataset.root === "false" &&
            !veil.querySelector(".set-sheet") &&
            getComputedStyle(veil).getPropertyValue("--set-travel")
              ? veil.querySelector<HTMLElement>(".set-main")
              : null,
          nav: veil.querySelector<HTMLElement>(".set-push-nav"),
        };
        const { main, nav } = d.settingsSlide;
        if (main) {
          veil.dataset.swiping = "true";
          if (nav) {
            const progress = clampedDx / vw;
            nav.style.transform = `translateX(${24 * progress}px)`;
            nav.style.opacity = String(1 - progress);
          }
        }
        const target = main ?? veil;
        const offset = main ? clampedDx / cssZoom : 24 * (1 - Math.exp(-clampedDx / 80));
        target.style.transition = "none";
        target.style.transform = `translate3d(${offset}px, 0, 0)`;
      }
      const crossedNow = clampedDx >= vw * 0.34 || (d.vx > 0.45 && clampedDx > 48);
      if (crossedNow && !d.crossed) {
        d.crossed = true;
        triggerHaptic(api.platform, api.ui, "light");
      } else if (!crossedNow && clampedDx < vw * 0.28) {
        d.crossed = false;
      }
      return;
    }

    if (d.kind === "mobile-back") {
      const vw = d.viewportWidth;
      const clampedDx = Math.max(0, Math.min(vw, dx));
      if (backMotion.current && swipeMoveRafRef.current === null) {
        swipeMoveRafRef.current = requestAnimationFrame(() => {
          swipeMoveRafRef.current = null;
          if (swipeRef.current === d) backMotion.current?.paint(d.lastX - d.startX, vw, cssZoom);
        });
      }
      const crossedNow = clampedDx >= vw * d.backThreshold || (d.vx > 0.45 && clampedDx > 48);
      if (crossedNow && !d.crossed) {
        d.crossed = true;
        triggerHaptic(api.platform, api.ui, "light");
      } else if (!crossedNow && clampedDx < vw * 0.3) {
        d.crossed = false;
      }
      return;
    }

    if (seats.tier === "medium-sheet") {
      const left = d.kind === "open-left" || d.kind === "close-left";
      const panel = left ? sidebarRef.current : inspectorRef.current;
      if (!panel) return;
      d.drawer ??= drawerMotion(appEl, panel, left);
      d.drawer.paint(dx / cssZoom);
    }
  };

  const endShellSwipe = (source: "pointer" | "touch", id: number, x: number, time: number, cancelled: boolean) => {
    const d = swipeRef.current;
    if (!d || d.source !== source || d.id !== id) return;
    swipeRef.current = null;
    if (!d.locked) {
      removeTouchMove.current?.();
      removeTouchMove.current = null;
      return;
    }
    if (
      cancelled ||
      !d.target.isConnected ||
      api.overlays.hasOverlay() ||
      isTouchDragging() ||
      window.getSelection()?.type === "Range"
    ) {
      resetSwipeVisuals();
      return;
    }

    const dx = x - d.startX;
    const vw = d.viewportWidth;
    d.vx = releaseVelocity(d.vx, time - d.lastTime);

    if (d.kind === "plan-section") {
      resetSwipeVisuals();
      const current = ui.getState();
      if (
        Math.abs(dx) < 56 ||
        current.mobileView !== "detail" ||
        (current.dest !== "plans" && current.dest !== "history") ||
        current.settings ||
        current.palette ||
        current.onboarding ||
        api.overlays.hasOverlay()
      )
        return;
      const index = PLAN_DESTS.findIndex((item) => item.id === current.dest);
      const next = PLAN_DESTS[index + (dx < 0 ? 1 : -1)];
      if (index >= 0 && next) {
        triggerHaptic(api.platform, ui, "selection");
        current.set(() => ({ dest: next.id, mobileTab: "more", mobileReturnTab: "more", mobileView: "detail" }));
      }
      return;
    }

    if (d.kind === "settings-back") {
      const shouldCommit = dx >= vw * 0.34 || (d.vx > 0.45 && dx > 48);
      resetSwipeVisuals();
      if (shouldCommit) {
        if (!d.crossed) triggerHaptic(api.platform, api.ui, "light");
        api.handleBackNavigation();
      }
      return;
    }

    if (d.kind === "create-back") {
      resetSwipeVisuals();
      if (dx > 52 || (d.vx > 0.45 && dx > 28)) {
        triggerHaptic(api.platform, ui, "light");
        api.goBackMobile();
      }
      return;
    }

    if (d.kind === "mobile-back") {
      const shouldCommit = dx >= vw * d.backThreshold || (d.vx > 0.45 && dx > 48);
      if (shouldCommit && !d.crossed) triggerHaptic(api.platform, api.ui, "light");
      const app = root.current;
      const stage = stageRef.current;
      const motion = backMotion.current;
      if (d.reducedMotion || !app || !stage || !motion?.hub) {
        resetSwipeVisuals();
        if (shouldCommit) api.goBackMobile();
        return;
      }

      removeTouchMove.current?.();
      removeTouchMove.current = null;
      // Flush the last move even when release arrives before the next animation frame.
      motion.paint(dx, vw, cssZoom);
      const style = getComputedStyle(stage);
      void style.translate;
      const remaining = (shouldCommit ? vw : 0) - Math.min(vw, Math.max(0, dx));
      const timing = releaseTiming(style, remaining / cssZoom, vw / cssZoom, d.vx / cssZoom, !shouldCommit);
      app.style.setProperty("--swipe-time", `${timing.duration}ms`);
      app.style.setProperty("--swipe-ease", timing.easing);
      app.dataset.swipeSettle = shouldCommit ? "commit" : "return";
      motion.paint(shouldCommit ? vw : 0, vw, cssZoom);
      const animation = stage
        .getAnimations?.()
        .find((a) => "transitionProperty" in a && a.transitionProperty === "translate");
      if (shouldCommit && !api.goBackMobile()) {
        resetSwipeVisuals();
        return;
      }
      // Nested back actions (e.g. Plan → overview) keep using the Stage.
      if (!animation || (shouldCommit && ui.getState().mobileView !== "hub")) {
        resetSwipeVisuals();
        return;
      }
      swipeSettle.current = { animation, enteringHub: shouldCommit };
      const finish = () => {
        if (swipeSettle.current?.animation === animation) resetSwipeVisuals();
      };
      void animation.finished.then(finish, finish);
      return;
    }

    const opening = d.kind === "open-left" || d.kind === "open-right";
    const forward = d.kind === "open-left" || d.kind === "close-right" ? 1 : -1;
    const distance = dx * forward;
    const commit = distance > 52 || (d.vx * forward > 0.45 && distance > 28);
    d.drawer?.release(dx / cssZoom, d.vx / cssZoom, commit ? opening : !opening);
    resetSwipeVisuals();
    if (!commit) return;

    triggerHaptic(api.platform, api.ui, "light");
    if (d.kind === "open-left" || d.kind === "close-left") {
      toggleLeft(api, seats, rememberOpener);
    } else {
      if (opening && seats.right !== "dock") rememberOpener();
      api.setRight(opening);
    }
  };

  const abortAnySwipe = () => {
    if (!swipeRef.current) return;
    swipeRef.current = null;
    resetSwipeVisuals();
  };

  const onAppPointerDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
    if (swipeRef.current) {
      abortAnySwipe();
      return;
    }
    beginShellSwipe("pointer", e.pointerId, e.clientX, e.clientY, e.timeStamp || performance.now(), e.target);
  };
  const onAppPointerMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
    moveShellSwipe("pointer", e.pointerId, e.clientX, e.clientY, e.timeStamp || performance.now());
  };
  const onAppPointerUp = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
    endShellSwipe("pointer", e.pointerId, e.clientX, e.timeStamp, false);
  };
  const onAppPointerCancel = (e: RPointerEvent<HTMLDivElement>) => {
    if (swipeRef.current?.source === "pointer" && swipeRef.current.id === e.pointerId) {
      endShellSwipe("pointer", e.pointerId, e.clientX, e.timeStamp, true);
    }
  };
  const onAppTouchStart = (e: RTouchEvent<HTMLDivElement>) => {
    if (e.touches.length !== 1) {
      abortAnySwipe();
      return;
    }
    const touch = e.touches[0];
    if (!touch) return;
    const current = swipeRef.current;
    // Touch browsers dispatch pointerdown first and can cancel that pointer when a scroll
    // starts. Keep one touch owner until touchend, including on WebKit.
    if (current?.source === "pointer" && !current.locked) {
      current.source = "touch";
      current.id = touch.identifier;
    } else {
      beginShellSwipe("touch", touch.identifier, touch.clientX, touch.clientY, e.timeStamp, e.target);
    }
    if (swipeRef.current?.source !== "touch") return;
    removeTouchMove.current?.();
    removeTouchMove.current = null;
    const el = e.currentTarget;
    const contacts = watchSingleTouch(abortAnySwipe);
    const onMove = (event: TouchEvent) => {
      if (event.touches.length > 1) {
        abortAnySwipe();
        return;
      }
      const point = Array.from(event.changedTouches).find((item) => item.identifier === touch.identifier);
      if (!point) return;
      moveShellSwipe("touch", point.identifier, point.clientX, point.clientY, event.timeStamp);
      if (swipeRef.current?.locked && event.cancelable) event.preventDefault();
      if (!swipeRef.current) {
        removeTouchMove.current?.();
        removeTouchMove.current = null;
      }
    };
    el.addEventListener("touchmove", onMove, { passive: false });
    removeTouchMove.current = () => {
      contacts.abort();
      el.removeEventListener("touchmove", onMove);
    };
  };
  const onAppTouchEnd = (e: RTouchEvent<HTMLDivElement>) => {
    const d = swipeRef.current;
    if (d?.source !== "touch") return;
    const touch = Array.from(e.changedTouches).find((tItem) => tItem.identifier === d.id);
    if (!touch) return;
    endShellSwipe("touch", d.id, touch.clientX, e.timeStamp, false);
  };
  const onAppTouchCancel = () => {
    abortAnySwipe();
  };

  return (
    <DeviceEnvironmentContext.Provider value={env}>
      <FormTierContext.Provider value={seats.tier}>
        {desktopWindow.busy ? (
          <div className="window-progress" role="status">
            {desktopWindow.uncertain ? (
              <button type="button" className="btn" onClick={desktopWindow.retry}>
                {t("window.check")}
              </button>
            ) : (
              [t("window.progress"), desktopWindow.destination].filter(Boolean).join(" → ")
            )}
          </div>
        ) : null}
        <div
          ref={root}
          className="app"
          inert={onboardingOpen || palette || cheatsheet || desktopWindow.busy ? true : undefined}
          data-floating={floating ? (floating.compact ? "compact" : "regular") : undefined}
          data-tier={seats.tier}
          data-vh-band={vhBand}
          data-form-factor={env.formFactor}
          data-keyboard-viewport={fitKeyboardViewport || undefined}
          data-runtime={env.runtime}
          data-os={env.os}
          data-pointer={env.input.primaryPointer}
          data-hover={env.input.canHover ? "hover" : "none"}
          data-kbd-mode={env.input.keyboardMode}
          data-left={leftOn ? "on" : "off"}
          data-left-peek={leftPeek ? "on" : "off"}
          data-right={rightOn ? "on" : "off"}
          data-right-peek={rightPeek ? "on" : "off"}
          data-rail={railVisible ? "on" : "off"}
          data-compact={String(seats.compact)}
          data-left-seat={seats.left}
          data-right-seat={seats.right}
          data-sheet={seats.left === "sheet" && sheet ? "on" : "off"}
          data-right-sheet={seats.right !== "dock" && rightOn ? "on" : "off"}
          data-mobile-view={seats.compact ? mobileView : undefined}
          data-mobile-tab={seats.compact ? mobileTab : undefined}
          data-page-slide={pageSlide ?? undefined}
          data-companion-talk={companionTalk || undefined}
          data-mobile-hub-cover={mobileCoversStage ? "true" : undefined}
          data-mob-top-floating={mobileTopFloats ? "true" : undefined}
          data-computer-immersive={isComputerImmersive ? "true" : undefined}
          data-touch-dragging={touchDrag ? "true" : undefined}
          data-has-sidebar={String(!!sidebar.SidebarBody)}
          data-settings={settingsOpen ? "on" : undefined}
          data-onboarding={onboardingOpen ? "on" : undefined}
          data-palette={palette ? "on" : undefined}
          data-platform={api.platform.kind}
          data-lights={lights ? "on" : "off"}
          style={style}
          onPointerDown={onAppPointerDown}
          onPointerMove={onAppPointerMove}
          onPointerUp={onAppPointerUp}
          onPointerCancel={onAppPointerCancel}
          onTouchStart={onAppTouchStart}
          onTouchEnd={onAppTouchEnd}
          onTouchCancel={onAppTouchCancel}
        >
          <div ref={swipeHint} className="shell-swipe-hint" aria-hidden="true">
            <Icon name="panelL" cls="sm" />
            <Icon name="panelR" cls="sm" />
            <Icon name="left" cls="sm" />
          </div>
          {floating ? (
            <FloatHeader api={api} identity={floating} title={desktopWindow.title} />
          ) : seats.compact ? (
            <>
              {windowsDesktop && !displayFullscreen ? <AppMenuButton native /> : null}
              <LazyMobileTopBar
                stacked={!!pageSlide || (swipingBack && !!stackTab)}
                updateSlot={setUpdateSlot}
                companionTalk={companionTalk}
                dest={dest}
                activeKey={key}
                rightShown={rightOn}
                synthetic={synthetic}
                floating={mobileTopFloats}
              />
              <LazyMobileSubStrip activeKey={key} />
              <LazyMobileHubOverlay peeking={swipingBack || !!pageSlide || touchDrag?.origin === "hub"} />
              {swipingBack ? <div className="mob-swipe-shadow" aria-hidden="true" /> : null}
            </>
          ) : (
            <>
              <div className="hd-left">
                <div ref={hdLeftRowRef} className="hd-row">
                  {windowsDesktop && seats.left === "dock" && (leftOn || settingsOpen) ? <AppMenuButton /> : null}
                  <BrandHeader railVisible={railVisible} />
                  <LeftToggle seats={seats} shown={leftShown} onOpen={rememberOpener} />
                  <div className="navgrp hd-end tb-cluster">
                    <NavPair />
                    {!settingsOpen && dest.HeaderAction ? <dest.HeaderAction /> : null}
                  </div>
                </div>
              </div>
              <header
                className="topbar"
                aria-hidden={settingsOpen ? true : undefined}
                inert={settingsOpen ? true : undefined}
              >
                {seats.left !== "dock" || !leftOn ? (
                  <>
                    {windowsDesktop && !settingsOpen ? (
                      <AppMenuButton inert={sheet || (seats.right === "sheet" && rightOn)} />
                    ) : null}
                    <BrandHeader railVisible={railVisible} inert={sheet || (seats.right === "sheet" && rightOn)} />
                    <div className="navgrp tb-cluster">
                      <LeftToggle
                        seats={seats}
                        shown={leftShown}
                        peeking={leftPeek}
                        onOpen={rememberOpener}
                        onBeforeToggle={() => {
                          if (!leftShown && leftPeek) leftFromPeekRef.current = true;
                          leftPeekCtl.dismiss(true);
                        }}
                        onPointerEnter={leftPeekCtl.toggleHandlers.onPointerEnter}
                        onPointerLeave={leftPeekCtl.toggleHandlers.onPointerLeave}
                      />
                      <NavPair inert={sheet || (seats.right === "sheet" && rightOn)} />
                      {!railVisible ? (
                        <TopbarModeButton
                          mode={destId === "companion" ? "companion" : "workbench"}
                          inert={sheet || (seats.right === "sheet" && rightOn)}
                        />
                      ) : null}
                    </div>
                  </>
                ) : null}
                <div className="crumb" inert={sheet || (seats.right === "sheet" && rightOn)}>
                  <dest.Crumb tabKey={key} />
                  <MultiTag />
                  {api.platform.demoMode?.active ? (
                    <span className="demo-pill" data-demo-pill="true">
                      <span className="demo-pill-lbl">
                        <Icon name="sparkles" cls="xs" />
                        <span>{t("remoteStart.demoBanner")}</span>
                      </span>
                      <button
                        type="button"
                        className="btn xs primary"
                        data-act="demo-exit"
                        onClick={() => api.platform.demoMode?.exit()}
                      >
                        <span>{t("remoteStart.demoConnectCta")}</span>
                      </button>
                    </span>
                  ) : synthetic ? (
                    <span className="tag syn">{t("shell.synthetic")}</span>
                  ) : null}
                </div>
                <ConnectionTag inert={sheet || (seats.right === "sheet" && rightOn)} />
                <span className="update-slot" ref={setUpdateSlot} />
                {dest.TopActions ? (
                  <div className="top-actions" inert={sheet || (seats.right === "sheet" && rightOn)}>
                    <dest.TopActions tabKey={key} />
                  </div>
                ) : null}
                {dest.right ? (
                  <div className="tb-cluster tb-util">
                    <button
                      type="button"
                      className="ibtn"
                      inert={sheet}
                      data-act="toggle-right"
                      data-peeking={rightPeek ? "true" : undefined}
                      aria-controls="right-sidebar"
                      aria-pressed={rightOn}
                      data-tip={rightPeek ? undefined : t(rightOn ? "shell.hideRight" : "shell.showRight")}
                      data-kbd={rightPeek ? undefined : rightKbd}
                      aria-label={t("shell.rightSidebar")}
                      {...rightPeekCtl.toggleHandlers}
                      onClick={toggleRight}
                    >
                      <Icon name="panelR" cls="sm" />
                    </button>
                  </div>
                ) : null}
                {!railVisible && !sidebarDockDocked ? (
                  <AvatarButton placement="topbar" inert={sheet || (seats.right === "sheet" && rightOn)} />
                ) : null}
                {windowsDock && headerInTitleBar && dest.right && rightMounted ? (
                  <RightHead key={destId} dest={dest} active={rightOn} hideClose iconsOnly />
                ) : null}
              </header>
              {!windowsDesktop ? (
                <div
                  className="hd-right"
                  aria-hidden={!rightOn || settingsOpen ? true : undefined}
                  inert={!rightOn || sheet || settingsOpen ? true : undefined}
                >
                  <div ref={hdRightInRef} className="hd-right-in">
                    {dest.right && rightMounted && headerInTitleBar ? (
                      <RightHead key={destId} dest={dest} active={rightOn} hideClose={linuxDesktop} />
                    ) : null}
                  </div>
                </div>
              ) : null}
              {railVisible ? (
                <Rail compact={false} sheet={sheet} browsing={browsing} choose={chooseDestination} />
              ) : null}
              {canPeekLeft ? (
                <SidebarPeekEdge
                  edgeRef={leftEdgeRef}
                  side="left"
                  label={t("shell.showSidebar")}
                  onClick={() => {
                    leftPeekCtl.dismiss(true);
                    toggleLeft(api, seats, rememberOpener);
                  }}
                />
              ) : null}
              {canPeekRight ? (
                <SidebarPeekEdge
                  edgeRef={rightEdgeRef}
                  side="right"
                  label={t("shell.showRight")}
                  onClick={toggleRight}
                />
              ) : null}
              <aside
                ref={sidebarRef}
                tabIndex={-1}
                id="destination-sidebar"
                className="sb"
                data-peek={useLeftPeekFrame ? (leftPeek ? "open" : "closed") : undefined}
                data-peek-live={canPeekLeft && !leftDockExiting && renderLeftPeek ? "true" : undefined}
                data-dock-exiting={leftDockExiting ? "true" : undefined}
                data-left-idle={leftIdle ? "true" : undefined}
                aria-label={t("shell.destSidebar")}
                aria-hidden={settingsOpen ? true : undefined}
                inert={!leftInteractive || settingsOpen}
                {...leftPeekCtl.sidebarHandlers}
              >
                {renderLeftPeek ? (
                  <div className="sb-peek-head">
                    <span className="sb-peek-icon" aria-hidden="true">
                      <Icon name={sidebar.icon} cls="sm" />
                    </span>
                    <span className="sb-peek-title ell">{t(sidebar.label)}</span>
                    <div className="sb-peek-acts">
                      {dest.HeaderAction ? <dest.HeaderAction /> : null}
                      <button
                        type="button"
                        className="ibtn sm peek-pin-btn sb-peek-pin"
                        data-act="pin-left"
                        data-tip={t("shell.pinSidebar")}
                        data-kbd={leftKbd}
                        aria-label={t("shell.pinSidebar")}
                        onClick={() => {
                          leftFromPeekRef.current = true;
                          leftPeekCtl.dismiss(true);
                          toggleLeft(api, seats, rememberOpener);
                        }}
                      >
                        <Icon name="pin" cls="sm" />
                      </button>
                    </div>
                  </div>
                ) : null}
                {leftKeepAliveDests.length > 0 ? (
                  leftKeepAliveDests.map((dId) => {
                    const d = api.dests[dId];
                    const isActive = dId === sidebarDestId;
                    const hiddenLayer = !isActive || leftIdle;
                    const hasTop = Boolean((isActive && browsing) || d.SidebarTop);
                    return (
                      <TabVisibilityContext.Provider key={dId} value={hiddenLayer}>
                        <div
                          className="sb-top"
                          data-sb-dest={dId}
                          data-sb-active={isActive ? "true" : "false"}
                          aria-hidden={!isActive ? true : undefined}
                          inert={!isActive ? true : undefined}
                        >
                          {isActive && browsing ? (
                            <button
                              type="button"
                              className="sb-browse"
                              aria-label={t("shell.openDest", { name: t(d.label) })}
                              onClick={() => api.go(browsing)}
                            >
                              <Icon name={d.icon} cls="sm" />
                              <span className="t">{t(d.label)}</span>
                              <span className="go">
                                {t("shell.enterDest")}
                                <Icon name="chev" cls="xs" />
                              </span>
                            </button>
                          ) : null}
                          {hasTop && d.SidebarTop ? <d.SidebarTop /> : null}
                        </div>
                        {d.SidebarBody ? (
                          <div
                            className="sbb"
                            data-sb-dest={dId}
                            data-sb-active={isActive ? "true" : "false"}
                            role={isActive ? "tree" : undefined}
                            data-tree={d.tree ?? "folder"}
                            tabIndex={isActive ? -1 : undefined}
                            aria-hidden={!isActive ? true : undefined}
                            inert={!isActive ? true : undefined}
                            onKeyDown={isActive ? treeKeyDown : undefined}
                          >
                            <d.SidebarBody />
                            {isActive && showSidebarDock ? <div aria-hidden="true" ref={observeFadeEnd} /> : null}
                          </div>
                        ) : null}
                      </TabVisibilityContext.Provider>
                    );
                  })
                ) : (
                  <>
                    <div className="sb-top">
                      {browsing ? (
                        <button
                          type="button"
                          className="sb-browse"
                          aria-label={t("shell.openDest", { name: t(sidebar.label) })}
                          onClick={() => api.go(browsing)}
                        >
                          <Icon name={sidebar.icon} cls="sm" />
                          <span className="t">{t(sidebar.label)}</span>
                          <span className="go">
                            {t("shell.enterDest")}
                            <Icon name="chev" cls="xs" />
                          </span>
                        </button>
                      ) : null}
                      {sidebar.SidebarTop ? <sidebar.SidebarTop /> : null}
                    </div>
                    <div className="sbb" />
                  </>
                )}
                {!sidebar.SidebarBody && leftKeepAliveDests.length > 0 ? <div className="sbb" /> : null}
                {showSidebarDock ? (
                  <div className="sb-dock">
                    {sidebarDockDocked ? <AvatarButton placement="dock" /> : null}
                    <SidebarModeSwitch mode={destId === "workbench" || destId === "companion" ? destId : null} />
                  </div>
                ) : null}
              </aside>
              {leftResizable ? (
                <Resizer
                  side="left"
                  currentWidth={seats.leftW}
                  viewportW={seats.w}
                  railVisible={railVisible}
                  otherDocked={seats.rightDocked}
                  otherWidth={seats.rightW}
                />
              ) : null}
              <button
                type="button"
                className="drawer-scrim"
                aria-label={sheet ? t("shell.closeNav") : t("shell.closeRight")}
                aria-hidden="true"
                tabIndex={-1}
                onClick={closeSheets}
              />
            </>
          )}
          <main
            ref={stageRef}
            className="stage"
            data-mode-switch={!seats.compact ? "true" : undefined}
            aria-hidden={settingsOpen ? true : undefined}
            inert={
              settingsOpen ||
              (!touchDrag &&
                ((!seats.compact && (sheet || (seats.right === "sheet" && rightOn))) ||
                  mobileCoversStage ||
                  (seats.compact && rightOn)))
                ? true
                : undefined
            }
          >
            {seats.compact && !mobileCoversStage && !(mobileView === "detail" && key?.startsWith("agent:")) ? (
              <ConnectionTag compact />
            ) : null}
            {!seats.compact ? <LocalHostRecoveryBanner /> : null}
            <MobileCompanionBack.Provider value={companionTalk ? api.goBackMobile : null}>
              <KeepAliveStage
                animateModeSwitch={!seats.compact}
                compact={seats.compact}
                covered={seats.compact && mobileCoversStage && !swipingBack && !pageSlide}
              />
            </MobileCompanionBack.Provider>
          </main>
          {seats.compact ? (
            <>
              {!companionTalk ? <LazyMobileBottomNav hidden={!mobileNavBaseVisible} /> : null}
              <LazyMobileInspectorSheet
                dest={dest}
                activeKey={mobileCoversStage ? (mobileTab === "create" ? MOBILE_CREATE_TARGET : null) : key}
                open={rightOn}
              />
            </>
          ) : (
            <aside
              ref={inspectorRef}
              id="right-sidebar"
              className="rb"
              tabIndex={-1}
              data-peek={useRightPeekFrame ? (rightPeek ? "open" : "closed") : undefined}
              data-peek-live={
                canPeekRight && !previewInspector && !rightDockExiting && renderRightPeek ? "true" : undefined
              }
              data-dock-exiting={rightDockExiting ? "true" : undefined}
              data-right-idle={rightIdle ? "true" : undefined}
              aria-label={t("shell.rightSidebar")}
              aria-hidden={!rightInteractive || settingsOpen ? true : undefined}
              inert={!rightInteractive || sheet || settingsOpen ? true : undefined}
              {...rightPeekCtl.sidebarHandlers}
            >
              <div ref={rbInRef} className="rb-in">
                <div className={renderRightPeek ? "rb-peek-tabs" : dockHeaderInSidebar ? "rb-dock-tabs" : "rb-tabs"}>
                  {dest.right && rightMounted && !headerInTitleBar ? (
                    <RightHead
                      key={destId}
                      dest={dest}
                      active={rightInteractive}
                      hideClose={dockHeaderInSidebar}
                      iconsOnly={dockHeaderInSidebar}
                      onPin={renderRightPeek ? toggleRight : null}
                      pinKbd={renderRightPeek ? rightKbd : undefined}
                    />
                  ) : null}
                </div>
                {rightDestsToRender.length > 0 ? (
                  rightDestsToRender.map((dId) => {
                    const d = api.dests[dId];
                    if (!d.right) return null;
                    const isActive = dId === destId;
                    const isVisible = isActive && rightInteractive;
                    const isRenderedVisible =
                      isActive && (rightInteractive || rightDockExiting || rightSheetExiting || previewInspector);
                    return (
                      <div
                        key={dId}
                        className="rbody"
                        data-rb-dest={dId}
                        data-rb-active={isActive ? "true" : "false"}
                        aria-hidden={!isActive ? true : undefined}
                        inert={!isActive ? true : undefined}
                      >
                        <TabVisibilityContext.Provider value={!isVisible}>
                          <ErrorBoundary label={t("error.surface")} retry={t("common.retry")} resetKey={dId}>
                            <d.right.Render
                              tab={rtabOf(d, rtabByDest[dId])}
                              activeKey={isActive ? key : (lastActiveKeyByDestRef.current[dId] ?? null)}
                              seat={renderRightPeek ? "sheet" : seats.right}
                              visible={isRenderedVisible}
                            />
                          </ErrorBoundary>
                        </TabVisibilityContext.Provider>
                      </div>
                    );
                  })
                ) : (
                  <div className="rbody" />
                )}
              </div>
            </aside>
          )}
          {rightResizable ? (
            <Resizer
              side="right"
              currentWidth={seats.rightW}
              viewportW={seats.w}
              railVisible={railVisible}
              otherDocked={seats.leftDocked}
              otherWidth={seats.leftW}
            />
          ) : null}
          {!floating && (
            <UpdateNotice
              placement="floating"
              slot={updateSlot}
              hidden={
                onboardingOpen ||
                settingsOpen ||
                isComputerImmersive ||
                !!palette ||
                !!cheatsheet ||
                sheet ||
                rightSheet ||
                (seats.compact && (mobileView !== "hub" || companionTalk || mobileTab === "create"))
              }
            />
          )}
          <SettingsOverlaySlot open={settingsOpen}>{settings}</SettingsOverlaySlot>
          {palette ? (
            <Suspense fallback={null}>
              <LazyPalette mode={palette} />
            </Suspense>
          ) : null}
          {cheatsheet ? (
            <Suspense fallback={null}>
              <LazyShortcutCheatsheet />
            </Suspense>
          ) : null}
          <TouchDragOverlay />
        </div>
      </FormTierContext.Provider>
    </DeviceEnvironmentContext.Provider>
  );
});

const PRIMARY_KEEP_ALIVE_DESTS: readonly DestId[] = ["workbench", "companion"];
const MAX_KEEP_ALIVE_SCOPES = 5;
const MAX_COMPACT_KEEP_ALIVE_SCOPES = 2;
const MAX_PINNED_BROWSER_SCOPES = 4;

function groupHasBrowserTab(node: LayoutNode): boolean {
  if (node.kind === "pane") return node.tabs.some((tab) => tab.startsWith("browser:"));
  return groupHasBrowserTab(node.a) || groupHasBrowserTab(node.b);
}

function browserScopesSignature(groups: Record<string, Group>): string {
  const scopes: string[] = [];
  for (const [scopeKey, grp] of Object.entries(groups)) {
    if (groupHasBrowserTab(grp.root)) scopes.push(scopeKey);
  }
  scopes.sort();
  return scopes.join("\0");
}

/**
 * Keeps the active Stage scope plus up to 4 recently visited scopes mounted in stable DOM order
 * with `content-visibility: hidden` when inactive (or `content-visibility: visible; opacity: 0`
 * for scopes holding live Browser tabs so embedded `<webview>` OOPIFs never collapse/flash),
 * prioritizing scopes with open Browser tabs so switching workspaces or destinations never reloads them.
 */
const KeepAliveStage = memo(function KeepAliveStage({
  animateModeSwitch,
  compact,
  covered,
}: {
  animateModeSwitch: boolean;
  compact: boolean;
  covered: boolean;
}) {
  const api = useShell();
  useHostTree((s) => (s.allCompanions ?? s.companions ?? [])[0]?.companionId ?? s.primaryCompanionId ?? null);
  const scope = useUi((s) => api.scope(s));
  const destId = useUi((s) => s.dest);
  const browserScopesSig = useUi((s) => browserScopesSignature(s.groups));
  const mruRef = useRef<{ scope: string; destId: DestId }[]>([]);
  const mountedRef = useRef<{ scope: string; destId: DestId }[]>([]);
  const reduceMotion = usePrefersReducedMotion();
  const canFade = animateModeSwitch && !reduceMotion;
  const [visit, setVisit] = useState({ destId, scope, leaving: null as string | null });
  const activeStage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!visit.leaving) return;
    const el = activeStage.current;
    const finish = () => setVisit((latest) => (latest === visit ? { ...visit, leaving: null } : latest));
    if (!el || typeof el.animate !== "function") {
      finish();
      return;
    }
    // Split tints live inside the scope. Reveal only the panes so the
    // wallpaper never flashes through the grid or its gutters.
    const panes = el.querySelectorAll<HTMLElement>(":scope > [data-split-layout] .pane");
    const animations = (panes.length ? Array.from(panes) : [el]).map((target) =>
      target.animate([{ opacity: 0.84 }, { opacity: 1 }], {
        duration: 165,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      }),
    );
    let cancelled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!cancelled) finish();
    });
    return () => {
      cancelled = true;
      for (const animation of animations) animation.cancel();
    };
  }, [visit]);
  if (visit.scope !== scope || visit.destId !== destId || (visit.leaving && !canFade)) {
    const switchingDest = visit.destId !== destId && visit.scope !== scope;
    setVisit({
      destId,
      scope,
      leaving: canFade && switchingDest ? visit.scope : null,
    });
    return null;
  }

  const browserScopeSet = new Set(browserScopesSig ? browserScopesSig.split("\0") : []);
  const maxScopes = compact ? MAX_COMPACT_KEEP_ALIVE_SCOPES : MAX_KEEP_ALIVE_SCOPES;
  const maxPinnedBrowsers = compact ? MAX_COMPACT_KEEP_ALIVE_SCOPES : MAX_PINNED_BROWSER_SCOPES;
  const candidateMru = mruRef.current.filter(
    (entry) =>
      entry.scope !== scope &&
      (entry.scope === visit.leaving || (entry.scope !== "workbench@-" && entry.scope !== "companion@-")),
  );
  candidateMru.unshift({ scope, destId });

  const keepMap = new Map<string, DestId>();
  const keepEntry = (entry: { scope: string; destId: DestId }) => {
    if (!keepMap.has(entry.scope)) keepMap.set(entry.scope, entry.destId);
  };
  // Always keep active scope and any active mode-fade leaving layer.
  keepEntry({ scope, destId });
  if (visit.leaving) {
    const leavingEntry = candidateMru.find((e) => e.scope === visit.leaving);
    if (leavingEntry) keepEntry(leavingEntry);
  }
  // Pin recently visited scopes that still hold open Browser tabs before evicting them.
  let pinnedBrowsers = browserScopeSet.has(scope) ? 1 : 0;
  for (const entry of candidateMru) {
    if (keepMap.size >= maxScopes || pinnedBrowsers >= maxPinnedBrowsers) break;
    if (keepMap.has(entry.scope) || !browserScopeSet.has(entry.scope)) continue;
    keepEntry(entry);
    pinnedBrowsers += 1;
  }
  // Fill remaining keep-alive slots by recency.
  for (const entry of candidateMru) {
    if (keepMap.size >= maxScopes) break;
    keepEntry(entry);
  }
  mruRef.current = candidateMru.filter((entry) => keepMap.has(entry.scope));

  const nextMounted: { scope: string; destId: DestId }[] = [];
  for (const entry of mountedRef.current) {
    const keptDest = keepMap.get(entry.scope);
    if (keptDest) {
      nextMounted.push({ scope: entry.scope, destId: keptDest });
      keepMap.delete(entry.scope);
    }
  }
  for (const [keptScope, keptDest] of keepMap) {
    nextMounted.push({ scope: keptScope, destId: keptDest });
  }
  mountedRef.current = nextMounted;

  return (
    <>
      {nextMounted.map((entry) => {
        const isHidden = entry.scope !== scope;
        const isModeLayer = Boolean(visit.leaving && (!isHidden || visit.leaving === entry.scope));
        const hasBrowser = browserScopeSet.has(entry.scope);
        return (
          <div
            key={entry.scope}
            ref={isHidden ? undefined : activeStage}
            data-stage-scope={entry.scope}
            data-stage-active={isHidden ? "false" : "true"}
            data-has-browser={hasBrowser ? "true" : undefined}
            data-mode-layer={isModeLayer ? "" : undefined}
            aria-hidden={isHidden ? true : undefined}
            inert={isHidden ? true : undefined}
          >
            <Stage scope={entry.scope} dest={api.dests[entry.destId]} hidden={isHidden || covered} />
          </div>
        );
      })}
    </>
  );
});

function SettingsOverlaySlot({ open, children }: { open: boolean; children: ReactNode }) {
  const presence = usePresence(open, 150);
  if (!presence.mounted) return null;
  return (
    <SettingsClosingContext.Provider value={presence.state === "closing"}>{children}</SettingsClosingContext.Provider>
  );
}

function rtabOf(dest: DestDef, stored: string | undefined): string {
  const tabs = dest.right?.tabs ?? [];
  return tabs.find((x) => x.id === stored)?.id ?? tabs[0]?.id ?? "";
}

function BrandHeader({ railVisible, inert }: { railVisible: boolean; inert?: boolean }) {
  const api = useShell();
  const t = useT();
  const cur = useUi((s) => s.dest);
  const companionKbd = useShortcutChord("go-companion");
  const companionSummary = useCompanionChromeSummary(null);
  const nightly = api.platform.distribution === "nightly";
  const appName = nightly ? t("nightly.appName") : "Ramulus";
  if (railVisible) {
    return (
      <h2 className="app-name">
        <BrandMark size={14} nightly={nightly} />
        <span className="ell">{appName}</span>
      </h2>
    );
  }
  const companionLabel = companionSummary.configured
    ? companionSummary.name.trim() || t("rail.companion")
    : t("rail.companion");
  const title = cur === "workbench" ? appName : cur === "companion" ? companionLabel : t(api.dests[cur].label);
  return (
    <button
      type="button"
      className="app-name dest-switcher"
      data-act="dest-switcher"
      aria-label={t("shell.switchDest")}
      aria-haspopup="menu"
      data-tip={t("shell.switchDest")}
      data-kbd={cur === "companion" ? companionKbd : undefined}
      inert={inert || undefined}
      onClick={(e) =>
        api.overlays.popover(e.currentTarget, (close) => <DestinationMenu close={close} />, {
          role: "menu",
          side: "bottom",
          align: "start",
          toggle: true,
        })
      }
    >
      <BrandMark size={14} nightly={nightly} />
      <span className="ell">{title}</span>
      <Icon name="down" cls="xs dest-switcher-chev" />
    </button>
  );
}

function SidebarModeSwitch({ mode }: { mode: "workbench" | "companion" | null }) {
  const api = useShell();
  const selectedCompanionRef = useUi((s) => s.selectedCompanionRef);
  const companion = useCompanionChromeSummary(selectedCompanionRef);
  return (
    <WorkbenchModeSwitch
      mode={mode}
      onSelect={api.go}
      onPreload={(target) => api.dests[target].preload?.()}
      companionMark={
        companion.configured ? (
          <LazyCompanionAvatar appearance={companion.appearance} state={companion.pose} size={17} />
        ) : (
          <Icon name="companion" cls="sm" />
        )
      }
    />
  );
}

function TopbarModeButton({ mode, inert = false }: { mode: "workbench" | "companion"; inert?: boolean }) {
  const api = useShell();
  const t = useT();
  const selectedCompanionRef = useUi((s) => s.selectedCompanionRef);
  const companion = useCompanionChromeSummary(selectedCompanionRef);
  const target = mode === "companion" ? "workbench" : "companion";
  const label = t(target === "workbench" ? "rail.workbench" : "shell.companionMode");
  const tip = label;
  return (
    <button
      type="button"
      className="ibtn tb-mode-btn"
      inert={inert || undefined}
      data-act={target === "companion" ? "enter-companion-mode" : "return-to-workbench"}
      aria-label={label}
      data-tip={tip}
      onPointerEnter={() => api.dests[target].preload?.()}
      onFocus={() => api.dests[target].preload?.()}
      onClick={() => api.go(target)}
    >
      {target === "workbench" ? (
        <Icon name="panels" cls="sm" />
      ) : companion.configured ? (
        <LazyCompanionAvatar appearance={companion.appearance} state={companion.pose} size={18} />
      ) : (
        <Icon name="companion" cls="sm" />
      )}
    </button>
  );
}

function DestinationMenu({ close }: { close: () => void }) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const cur = useUi((s) => s.dest);
  const railPrefs = useUi((s) => s.prefs.rail);
  const shortcuts = useUi((s) => s.prefs.shortcuts);
  const companionSummary = useCompanionChromeSummary(null);
  const companionReady = companionSummary.configured;
  const companionLabel = companionReady ? companionSummary.name.trim() || t("rail.companion") : t("rail.companion");
  const showKbd = env.input.keyboardMode !== "virtual";
  const hiddenSet = new Set(railPrefs.hidden);
  const primaryDests = railPrefs.order.filter((id) => id === "workbench" || !hiddenSet.has(id));
  const extraDests = railPrefs.order.filter((id) => id !== "workbench" && hiddenSet.has(id));

  const renderDestRow = (id: RailDest) => {
    const d = api.dests[id];
    const active = cur === id;
    const kbd = primaryChord(DEST_SHORTCUT_ID[id], shortcuts);
    return (
      <button
        key={id}
        type="button"
        className={`mi dest-mi${active ? " is-active" : ""}`}
        role="menuitem"
        aria-current={active ? "page" : undefined}
        onPointerEnter={() => d.preload?.()}
        onFocus={() => d.preload?.()}
        onClick={() => {
          close();
          api.go(id);
        }}
      >
        <Icon name={d.icon} cls="sm" />
        <span className="grow ell">{t(d.label)}</span>
        {active ? <Icon name="check" cls="xs dest-mi-check" /> : null}
        {kbd && showKbd ? <Kbd k={kbd} /> : null}
      </button>
    );
  };

  const companionKbd = primaryChord("go-companion", shortcuts);
  return (
    <div className="dest-menu">
      <button
        type="button"
        className={`mi dest-mi${cur === "companion" ? " is-active" : ""}`}
        role="menuitem"
        aria-current={cur === "companion" ? "page" : undefined}
        onPointerEnter={() => api.dests.companion.preload?.()}
        onFocus={() => api.dests.companion.preload?.()}
        onClick={() => {
          close();
          api.go("companion");
        }}
      >
        {companionReady ? (
          <span className="dest-mi-companion" aria-hidden="true">
            <LazyCompanionAvatar appearance={companionSummary.appearance} state={companionSummary.pose} size={18} />
          </span>
        ) : (
          <Icon name="companion" cls="sm" />
        )}
        <span className="grow ell">{companionLabel}</span>
        {cur === "companion" ? <Icon name="check" cls="xs dest-mi-check" /> : null}
        {companionKbd && showKbd ? <Kbd k={companionKbd} /> : null}
      </button>
      <hr className="msep" />
      {primaryDests.map(renderDestRow)}
      {extraDests.length > 0 ? (
        <>
          <hr className="msep" />
          <div className="dest-menu-lbl">{t("shell.railMoreDests")}</div>
          {extraDests.map(renderDestRow)}
        </>
      ) : null}
      <hr className="msep" />
      <button
        type="button"
        className="mi"
        role="menuitem"
        onClick={() => {
          close();
          api.ui.getState().set((s) => ({ prefs: { ...s.prefs, rail: { ...s.prefs.rail, visible: true } } }));
        }}
      >
        <Icon name="panelL" cls="sm" />
        <span className="grow ell">{t("shell.showRail")}</span>
      </button>
      <button
        type="button"
        className="mi"
        role="menuitem"
        onClick={() => {
          close();
          api.openSettings("appearance", "set.rail.section");
        }}
      >
        <Icon name="sliders" cls="sm" />
        <span className="grow ell">{t("shell.customizeRail")}</span>
      </button>
    </div>
  );
}

function SidebarPeekEdge({
  edgeRef,
  side,
  label,
  onClick,
}: {
  edgeRef: RefObject<HTMLDivElement | null>;
  side: "left" | "right";
  label: string;
  onClick: () => void;
}) {
  return (
    <div ref={edgeRef} className="sidebar-peek-zone" data-side={side}>
      <span className="sidebar-peek-aura" aria-hidden="true" />
      <button
        type="button"
        className="sidebar-peek-trigger"
        data-act={`peek-${side}-edge`}
        aria-label={label}
        tabIndex={-1}
        onClick={onClick}
      >
        <span className="sidebar-peek-handle" aria-hidden="true">
          <span className="sidebar-peek-pill" />
          <Icon name="chev" cls="xs sidebar-peek-chev" />
        </span>
      </button>
    </div>
  );
}

function LeftToggle({
  seats,
  shown,
  peeking = false,
  onOpen,
  onBeforeToggle,
  onPointerEnter,
  onPointerLeave,
}: {
  seats: Seats;
  shown: boolean;
  peeking?: boolean;
  onOpen: () => void;
  onBeforeToggle?: () => void;
  onPointerEnter?: (e: RPointerEvent<HTMLButtonElement>) => void;
  onPointerLeave?: (e: RPointerEvent<HTMLButtonElement>) => void;
}) {
  const api = useShell();
  const t = useT();
  const dest = useUi((s) => api.dests[s.dest]);
  const leftKbd = useShortcutChord("toggle-left");
  if (!dest.SidebarBody && !seats.compact) return null;
  const label = dest.SidebarBody ? t("shell.sidebar") : t("shell.nav");
  return (
    <button
      type="button"
      className="ibtn"
      data-act="toggle-left"
      data-peeking={peeking ? "true" : undefined}
      aria-controls="destination-sidebar"
      aria-pressed={shown}
      data-tip={peeking ? undefined : label}
      data-kbd={peeking ? undefined : leftKbd}
      aria-label={label}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={() => {
        onBeforeToggle?.();
        toggleLeft(api, seats, onOpen);
      }}
    >
      <Icon name="panelL" cls="sm" />
    </button>
  );
}

function toggleLeft(api: ReturnType<typeof useShell>, seats: Seats, onOpen: () => void) {
  const s = api.ui.getState();
  if (seats.left === "dock") {
    if (!api.dests[s.dest].SidebarBody) return;
    if (seats.leftDocked) {
      s.set(() => ({ left: false }));
    } else {
      s.set(() => ({ left: true, dockPriority: "left", sheet: false, rightSheet: false, browsing: null }));
    }
    return;
  }
  if (seats.left === "hub") {
    s.set((x) => ({ mobileView: x.mobileView === "hub" ? "detail" : "hub", rightSheet: false }));
    return;
  }
  if (!s.sheet) onOpen();
  s.set((x) => ({ sheet: !x.sheet, browsing: null, rightSheet: false }));
}

function NavPair({ inert = false }: { inert?: boolean }) {
  const api = useShell();
  const t = useT();
  const nav = useUi((s) => s.nav);
  const backKbd = useShortcutChord("nav-back");
  const forwardKbd = useShortcutChord("nav-forward");
  return (
    <>
      <button
        type="button"
        className="ibtn"
        inert={inert}
        data-tip={t("shell.back")}
        data-kbd={backKbd}
        aria-label={t("shell.back")}
        disabled={nav.i <= 0}
        onClick={() => api.navigateHistory(-1)}
      >
        <Icon name="left" cls="sm" />
      </button>
      <button
        type="button"
        className="ibtn"
        inert={inert}
        data-tip={t("shell.forward")}
        data-kbd={forwardKbd}
        aria-label={t("shell.forward")}
        disabled={nav.i >= nav.stack.length - 1}
        onClick={() => api.navigateHistory(1)}
      >
        <Icon name="chev" cls="sm" />
      </button>
    </>
  );
}

function useNavHistory(dest: DestId, key: string | null) {
  const api = useShell();
  const ui = useUiStore();
  const scope = useUi((s) => api.scope(s));
  const paneId = useUi((s) => (api.dests[s.dest].Single ? undefined : api.group(s).focus));
  useEffect(() => {
    const s = ui.getState();
    if (s.dest !== dest || api.scope(s) !== scope) return;
    const cur = s.nav.stack[s.nav.i];
    if (cur && cur.dest === dest && cur.key === key && cur.scope === scope && cur.paneId === paneId) return;
    const stack = [...s.nav.stack.slice(0, s.nav.i + 1), { dest, key, scope, ...(paneId ? { paneId } : {}) }].slice(
      -50,
    );
    s.set(() => ({ nav: { stack, i: stack.length - 1 } }));
  }, [api, dest, key, scope, paneId, ui]);
}

function MultiTag() {
  const api = useShell();
  const t = useT();
  const n = useUi((s) => (api.dests[s.dest].Single ? 1 : panes(api.group(s).root).length));
  return n > 1 ? <span className="tag">{t("shell.groups", { n })}</span> : null;
}

// The breadcrumb flexes after the native caption, navigation and actions take their space.
// Let the breadcrumb use its compact worktree button before displacing the tabs.
function useWindowsInspectorFit(root: RefObject<HTMLDivElement | null>, dest: DestDef | null) {
  const [fits, setFits] = useState(true);
  const focusedTab = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!dest?.right || dest.right.tabs.length < 2 || typeof ResizeObserver === "undefined") return;
    const crumb = root.current?.querySelector<HTMLElement>(".topbar > .crumb");
    const track = root.current?.querySelector<HTMLElement>(".topbar > .rtab-track, .rb-dock-tabs > .rtab-track");
    if (!crumb || !track) return;
    if (focusedTab.current !== null) {
      track.querySelectorAll("button")[focusedTab.current]?.focus({ preventScroll: true });
      focusedTab.current = null;
    }
    const measure = () => {
      if (!track.offsetWidth) return;
      // Reserve room for the branch icon and current title. On return, account for
      // the 8px gap and 8px of slack to avoid oscillating at fractional zoom.
      const minCrumb = 160;
      const next = crumb.offsetWidth >= minCrumb + (fits ? 0 : track.offsetWidth + 16);
      if (next === fits) return;
      const active = document.activeElement;
      if (active instanceof HTMLButtonElement && track.contains(active)) {
        focusedTab.current = Array.from(track.querySelectorAll("button")).indexOf(active);
      }
      setFits(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(crumb);
    observer.observe(track);
    return () => observer.disconnect();
  }, [root, dest, fits]);
  return fits;
}

const RightHead = memo(function RightHead({
  dest,
  active = true,
  hideClose = false,
  iconsOnly = false,
  onPin,
  pinKbd,
}: {
  dest: DestDef;
  active?: boolean;
  hideClose?: boolean;
  iconsOnly?: boolean;
  onPin?: (() => void) | null;
  pinKbd?: string | undefined;
}) {
  const api = useShell();
  const t = useT();
  const stored = useUi((s) => s.rtab[dest.id]);
  const tab = rtabOf(dest, stored);
  const right = dest.right as NonNullable<DestDef["right"]>;
  const cur = right.tabs.find((x) => x.id === tab);
  const { trackRef, thumbRef, setItemRef } = useSlidingThumb<HTMLDivElement>(tab, {
    active,
    measureDeps: right.tabs.length,
  });

  const label = t(onPin ? "shell.pinSidebar" : "shell.closeRight");
  const panelAction = hideClose ? null : (
    <button
      type="button"
      className={onPin ? "ibtn sm rclose peek-pin-btn" : "ibtn sm rclose"}
      data-act={onPin ? "pin-right" : "toggle-right"}
      data-tip={onPin ? label : undefined}
      data-kbd={onPin ? pinKbd : undefined}
      aria-label={label}
      onClick={onPin ?? (() => api.setRight(false))}
    >
      <Icon name={onPin ? "pin" : "x"} cls="sm" />
    </button>
  );

  if (right.tabs.length <= 1) {
    const only = right.tabs[0];
    return (
      <>
        {only ? (
          <span className="rhead-single">
            <Icon name={only.icon} cls="sm" />
            <span className="rhead-single-t">{t(only.title)}</span>
          </span>
        ) : null}
        {panelAction}
      </>
    );
  }

  return (
    <>
      <div ref={trackRef} role="toolbar" className="rtab-track" aria-label={t("shell.rightSidebar")}>
        <span ref={thumbRef} className="rtab-thumb" aria-hidden="true" />
        {right.tabs.map((x) => (
          <RightTabButton
            key={x.id}
            dest={dest}
            tab={x}
            pressed={x.id === tab}
            buttonRef={setItemRef(x.id)}
            onClick={() => api.setRtab(x.id, { reveal: !onPin })}
          />
        ))}
      </div>
      {!iconsOnly ? (
        <span className="rtitle" key={tab}>
          {cur ? t(cur.title) : ""}
        </span>
      ) : null}
      {panelAction}
    </>
  );
});

function RightTabButton({
  dest,
  tab,
  pressed,
  buttonRef,
  onClick,
}: {
  dest: DestDef;
  tab: NonNullable<DestDef["right"]>["tabs"][number];
  pressed: boolean;
  buttonRef: (node: HTMLButtonElement | null) => void;
  onClick: () => void;
}) {
  const t = useT();
  const count = dest.right?.useCount?.(tab.id) ?? 0;
  return (
    <button
      ref={buttonRef}
      type="button"
      className="ibtn rtab-btn"
      data-act="rtab"
      data-has-count={count > 0 ? "true" : undefined}
      aria-pressed={pressed}
      data-tip={t(tab.title)}
      aria-label={t(tab.title)}
      onPointerEnter={() => tab.preload?.()}
      onFocus={() => tab.preload?.()}
      onClick={onClick}
    >
      <Icon name={tab.icon} cls="sm" />
      <span className="rtab-label">{t(tab.title)}</span>
      {count > 0 ? <span className="n num">{count > 99 ? "99+" : count}</span> : null}
    </button>
  );
}

function Resizer({
  side,
  currentWidth,
  viewportW,
  railVisible,
  otherDocked,
  otherWidth,
}: {
  side: "left" | "right";
  currentWidth: number;
  viewportW: number;
  railVisible: boolean;
  otherDocked: boolean;
  otherWidth: number;
}) {
  const ui = useUiStore();
  const t = useT();
  const width = useUi((s) => (side === "left" ? s.sbw : s.rbw));
  const otherPrefWidth = useUi((s) => (side === "left" ? s.rbw : s.sbw));
  const activeWidth = currentWidth > 0 ? currentWidth : width;
  const cssZoom = useCssZoom();
  const cleanupRef = useRef<(() => void) | null>(null);
  const effW = viewportW > 0 ? viewportW : (typeof innerWidth === "number" ? innerWidth : 1440) / cssZoom;
  const resizeCtx: SidebarResizeContext = {
    viewportW: effW,
    railVisible,
    otherDocked,
    currentWidth: activeWidth,
    otherWidth,
    otherPrefWidth,
  };
  const { min, max } = getSidebarResizeBounds(side, resizeCtx);
  const commitOutcome = (outcome: SidebarResizeOutcome, app?: HTMLElement | null) => {
    const primaryTarget = side === "left" ? "--sbw-target" : "--rbw-target";
    app?.style.setProperty(side === "left" ? "--sbw-v" : "--rbw-v", `${outcome.width}px`);
    app?.style.setProperty(primaryTarget, `${outcome.width}px`);
    if (outcome.commitOtherWidth !== null) {
      app?.style.setProperty(side === "left" ? "--rbw-v" : "--sbw-v", `${outcome.commitOtherWidth}px`);
      app?.style.setProperty(side === "left" ? "--rbw-target" : "--sbw-target", `${outcome.commitOtherWidth}px`);
    }
    ui.getState().set(() => {
      if (side === "left") {
        return outcome.commitOtherWidth !== null
          ? { sbw: outcome.width, rbw: outcome.commitOtherWidth }
          : { sbw: outcome.width };
      }
      return outcome.commitOtherWidth !== null
        ? { rbw: outcome.width, sbw: outcome.commitOtherWidth }
        : { rbw: outcome.width };
    });
  };
  const resize = (value: number) => {
    const outcome = resolveSidebarResize(side, value, resizeCtx);
    commitOutcome(outcome);
  };
  useEffect(() => () => cleanupRef.current?.(), []);
  return (
    // biome-ignore lint/a11y/useSemanticElements: splitter
    <div
      className="resizer"
      data-side={side}
      role="separator"
      draggable={false}
      aria-label={side === "left" ? t("shell.resizeLeft") : t("shell.resizeRight")}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={Math.max(min, Math.min(activeWidth, max))}
      tabIndex={0}
      onDragStart={(e) => e.preventDefault()}
      onTouchStart={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        if (cleanupRef.current !== null) return;
        e.preventDefault();
        e.stopPropagation();
        const app = e.currentTarget.closest<HTMLElement>(".app");
        const el = e.currentTarget;
        const activePointerId = e.pointerId;
        const startX = e.clientX;
        const startW = activeWidth;
        const startOtherW = otherWidth;
        const dragCtx: SidebarResizeContext = {
          viewportW: typeof innerWidth === "number" && innerWidth > 0 ? innerWidth / cssZoom : resizeCtx.viewportW,
          railVisible: ui.getState().prefs.rail.visible,
          otherDocked,
          currentWidth: startW,
          otherWidth: startOtherW,
          otherPrefWidth: side === "left" ? ui.getState().rbw : ui.getState().sbw,
        };
        const cssVar = side === "left" ? "--sbw" : "--rbw";
        const otherCssVar = side === "left" ? "--rbw" : "--sbw";
        const rightDragTargets =
          side === "right" || otherDocked
            ? Array.from(app?.querySelectorAll<HTMLElement>(".hd-right-in, .rb-in") ?? [])
            : [];
        let latestOutcome: SidebarResizeOutcome | null = null;
        let paintedWidth: number | null = null;
        let paintedOther: number | null = null;
        let frame: number | null = null;
        let ended = false;
        const endShellResize = beginShellResize();
        try {
          el.setPointerCapture(activePointerId);
        } catch {
          // Synthetic pointer events in tests may not support capture
        }
        app?.classList.add("resizing");
        if (app) app.dataset.sidebarResizing = "true";
        el.classList.add("on");
        const paint = () => {
          frame = null;
          if (ended || latestOutcome === null) return;
          if (latestOutcome.width !== paintedWidth) {
            paintedWidth = latestOutcome.width;
            app?.style.setProperty(cssVar, `${paintedWidth}px`);
            if (side === "right") {
              for (const target of rightDragTargets) target.style.setProperty("--rbw-drag", `${paintedWidth}px`);
            }
            el.setAttribute("aria-valuenow", String(paintedWidth));
          }
          if (otherDocked && (latestOutcome.otherWidth !== startOtherW || paintedOther !== null)) {
            if (latestOutcome.otherWidth !== paintedOther) {
              paintedOther = latestOutcome.otherWidth;
              app?.style.setProperty(otherCssVar, `${paintedOther}px`);
              if (side === "left") {
                for (const target of rightDragTargets) target.style.setProperty("--rbw-drag", `${paintedOther}px`);
              }
            }
          }
        };
        const teardown = () => {
          if (ended) return;
          ended = true;
          if (frame !== null) {
            cancelAnimationFrame(frame);
            frame = null;
          }
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", onUp, true);
          window.removeEventListener("pointercancel", onPointerCancel, true);
          window.removeEventListener("keydown", onKeyCancel, true);
          window.removeEventListener("blur", onWindowBlur);
          document.removeEventListener("visibilitychange", onVisibilityChange);
          try {
            if (el.hasPointerCapture?.(activePointerId)) el.releasePointerCapture(activePointerId);
          } catch {
            // Ignore capture release errors on detached elements
          }
          app?.style.removeProperty(cssVar);
          if (otherDocked) app?.style.removeProperty(otherCssVar);
          for (const target of rightDragTargets) target.style.removeProperty("--rbw-drag");
          el.classList.remove("on");
          if (app) delete app.dataset.sidebarResizing;
          endShellResize();
          if (!isShellResizing()) app?.classList.remove("resizing");
          if (cleanupRef.current === teardown) cleanupRef.current = null;
        };
        const commitAndTeardown = () => {
          const committed = latestOutcome;
          if (committed !== null) {
            // Write committed CSS vars synchronously onto .app before teardown removes the drag
            // override so there is zero 1-frame snap-back before React commits the updated width.
            commitOutcome(committed, app);
          }
          teardown();
        };
        const cancelAndTeardown = () => {
          teardown();
          el.setAttribute("aria-valuenow", String(Math.max(min, Math.min(activeWidth, max))));
        };
        const move = (ev: PointerEvent) => {
          if (ev.pointerId !== activePointerId) return;
          if (ev.isTrusted && ev.pointerType === "mouse" && ev.buttons === 0) {
            commitAndTeardown();
            return;
          }
          const delta = (ev.clientX - startX) / cssZoom;
          const desired = side === "left" ? startW + delta : startW - delta;
          latestOutcome = resolveSidebarResize(side, desired, dragCtx);
          if (
            frame === null &&
            (latestOutcome.width !== paintedWidth || (otherDocked && latestOutcome.otherWidth !== paintedOther))
          ) {
            frame = requestAnimationFrame(paint);
          }
        };
        const onUp = (ev: PointerEvent) => {
          if (ev.pointerId !== activePointerId) return;
          commitAndTeardown();
        };
        // Non-destructive resize: if the OS/browser cancels a drag mid-flight (e.g. macOS/WebKit
        // gesture or capture hiccup), preserve the already-dragged width rather than snapping back.
        const onPointerCancel = (ev: PointerEvent) => {
          if (ev.pointerId !== activePointerId) return;
          commitAndTeardown();
        };
        const onKeyCancel = (ev: KeyboardEvent) => {
          if (ev.key !== "Escape") return;
          ev.preventDefault();
          ev.stopPropagation();
          cancelAndTeardown();
        };
        const onWindowBlur = () => {
          commitAndTeardown();
        };
        const onVisibilityChange = () => {
          if (document.hidden) commitAndTeardown();
        };
        cleanupRef.current = teardown;
        // Capture-phase window listeners keep tracking seamlessly even if element pointer capture
        // is lost prematurely on macOS Electron/WebKit or a descendant stops pointerup propagation.
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", onUp, true);
        window.addEventListener("pointercancel", onPointerCancel, true);
        window.addEventListener("keydown", onKeyCancel, true);
        window.addEventListener("blur", onWindowBlur);
        document.addEventListener("visibilitychange", onVisibilityChange);
      }}
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        if (e.key === "Home") {
          e.preventDefault();
          resize(min);
          return;
        }
        if (e.key === "End") {
          e.preventDefault();
          resize(max);
          return;
        }
        const d = e.key === "ArrowLeft" ? -16 : e.key === "ArrowRight" ? 16 : 0;
        if (!d) return;
        e.preventDefault();
        resize(activeWidth + (side === "left" ? d : -d));
      }}
    />
  );
}

function observeFadeEnd(end: HTMLElement | null) {
  const root = end?.parentElement;
  if (!end || !root || typeof IntersectionObserver === "undefined") return;
  const observer = new IntersectionObserver(
    (entries) => {
      const entry = entries.at(-1);
      if (entry?.isIntersecting && entry.intersectionRatio === 1 && entry.boundingClientRect.width > 0) {
        root.dataset.fadeClear = "true";
      } else {
        delete root.dataset.fadeClear;
      }
    },
    { root, rootMargin: "0px 0px -28px 0px", threshold: 1 },
  );
  observer.observe(end);
  return () => {
    observer.disconnect();
    delete root.dataset.fadeClear;
  };
}

const Rail = memo(function Rail({
  compact,
  sheet,
  browsing,
  choose,
}: {
  compact: boolean;
  sheet: boolean;
  browsing: DestId | null;
  choose: (id: DestId) => void;
}) {
  const api = useShell();
  const t = useT();
  const cur = useUi((s) => s.dest);
  const railPrefs = useUi((s) => s.prefs.rail);
  const orderedVisible = visibleRailDests(railPrefs, cur);

  const showCompanionItem = railPrefs.showCompanion || cur === "companion";
  return (
    <nav className="rail" aria-label={t("shell.rail")} inert={compact && !sheet ? true : undefined}>
      {showCompanionItem ? (
        <CompanionItem
          current={cur === "companion"}
          browsing={browsing === "companion"}
          onClick={() => api.requestCompanionPreview(() => choose("companion"))}
        />
      ) : null}
      <div className="rail-flow">
        {orderedVisible.map((id) => {
          const d = api.dests[id];
          const fullLabel = t(d.label);
          return (
            <RailDestButton
              key={id}
              id={id}
              last={id === orderedVisible.at(-1)}
              label={t(d.railLabel ?? d.label)}
              fullLabel={fullLabel}
              tip={t(d.tip ?? d.label)}
              icon={d.icon}
              current={cur === id}
              browsing={browsing === id}
              onClick={() => choose(id)}
            />
          );
        })}
      </div>
      <div className="rail-foot">
        {railPrefs.showGuide ? <OnboardingRailButton /> : null}
        <AvatarButton />
      </div>
    </nav>
  );
});

function OnboardingRailButton() {
  const api = useShell();
  const t = useT();
  const onboarded = useUi((s) => s.onboarded);
  return (
    <button
      type="button"
      className="rail-guide"
      data-act="open-onboarding"
      data-fresh={!onboarded ? "true" : undefined}
      data-tip={t("ob.triggerTip")}
      aria-label={t("ob.triggerLabel")}
      onClick={() => api.openOnboarding()}
    >
      <Icon name="sparkles" cls="sm" />
      {!onboarded ? <span className="guide-dot" aria-hidden="true" /> : null}
    </button>
  );
}

function RailDestButton({
  id,
  last,
  label,
  fullLabel,
  tip,
  icon,
  current,
  browsing,
  onClick,
}: {
  id: DestId;
  last: boolean;
  label: string;
  fullLabel: string;
  tip: string;
  icon: Parameters<typeof Icon>[0]["name"];
  current: boolean;
  browsing: boolean;
  onClick: () => void;
}) {
  const api = useShell();
  const kbd = useShortcutChord(DEST_SHORTCUT_ID[id]);
  const computerDotTone = useHostTree((s) => {
    if (id !== "computer") return null;
    const active = (s.computerSessions ?? []).filter((sess) => sess.state !== "closed");
    if (active.some((sess) => sess.state === "handoff_waiting")) return "handoff";
    if (active.some((sess) => sess.state === "agent_acting")) return "acting";
    if (active.length > 0) return "live";
    return null;
  });
  return (
    <button
      type="button"
      className="ritem"
      ref={last ? observeFadeEnd : undefined}
      data-dest={id}
      data-browsing={browsing ? "true" : undefined}
      aria-current={current ? "page" : undefined}
      data-tip={tip}
      data-kbd={kbd}
      aria-label={fullLabel}
      onPointerEnter={() => api.dests[id].preload?.()}
      onFocus={() => api.dests[id].preload?.()}
      onClick={onClick}
    >
      <Icon name={icon} />
      {computerDotTone ? <span className={`rail-computer-dot is-${computerDotTone}`} aria-hidden="true" /> : null}
      <span className="rlabel">{label}</span>
    </button>
  );
}

function CompanionItem({ current, browsing, onClick }: { current: boolean; browsing: boolean; onClick: () => void }) {
  const api = useShell();
  const t = useT();
  const companionKbd = useShortcutChord("go-companion");
  const companionSummary = useCompanionChromeSummary(null);
  const companionReady = companionSummary.configured;
  const appearance = companionSummary.appearance ?? DEFAULT_COMPANION_APPEARANCE;
  const pose: CompanionPoseState = companionSummary.pose;
  const badge = companionSummary.unreadCount + companionSummary.blockingCount;
  const label = companionReady ? companionSummary.name.trim() || t("rail.companion") : t("rail.companion");
  const tip = !companionReady
    ? t("rail.companion")
    : !companionSummary.enabled
      ? `${label} · ${t("companion.state.off")}`
      : `${label} · ${t(`companion.state.${pose === "sleeping" || pose === "wave" ? "idle" : pose}`)}`;
  return (
    <button
      type="button"
      className="ritem companion"
      data-dest="companion"
      data-companion-ready={companionReady ? "true" : "false"}
      data-browsing={browsing ? "true" : undefined}
      data-state={companionReady ? pose : "idle"}
      data-tip={tip}
      data-kbd={companionKbd}
      aria-label={!companionReady || pose === "idle" ? label : tip}
      aria-current={current ? "page" : undefined}
      onPointerEnter={() => api.dests.companion.preload?.()}
      onFocus={() => api.dests.companion.preload?.()}
      onClick={onClick}
    >
      <span className="cpn-rail-look" aria-hidden="true">
        {companionReady ? (
          <LazyCompanionAvatar
            companionId={companionSummary.companion?.companionId}
            followWork
            motion={pose === "idle" || pose === "sleeping" ? "calm" : "hero"}
            appearance={appearance}
            state={pose}
            size={36}
          />
        ) : (
          <Icon name="companion" />
        )}
      </span>
      {badge > 0 ? (
        <span className="rbadge num" aria-hidden="true">
          {badge > 99 ? "99+" : badge}
        </span>
      ) : null}
      <span className="rlabel">{label}</span>
    </button>
  );
}

type AvatarPlacement = "rail" | "topbar" | "dock";

function avatarPlacementCoords(placement: AvatarPlacement) {
  if (placement === "topbar") return { side: "bottom" as const, align: "end" as const };
  if (placement === "dock") return { side: "top" as const, align: "start" as const };
  return { side: "right" as const, align: "end" as const };
}

function resolveLiveAvatarAnchor() {
  if (typeof document === "undefined") return null;
  const next = document.querySelector<HTMLElement>('[data-avatar-trigger="true"]');
  if (!next || !next.isConnected) return null;
  const raw = next.dataset.avatarPlacement;
  const placement: AvatarPlacement = raw === "topbar" || raw === "dock" ? raw : "rail";
  return { anchor: next, ...avatarPlacementCoords(placement) };
}

function AvatarButton({ placement = "rail", inert }: { placement?: AvatarPlacement; inert?: boolean }) {
  const api = useShell();
  const t = useT();
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const updateAttention = useUpdateAttention();
  const cls =
    (placement === "topbar" ? "avatar is-topbar" : placement === "dock" ? "avatar is-dock" : "avatar") +
    (cloudUser ? " is-signed-in" : "");
  const { side, align } = avatarPlacementCoords(placement);
  const baseLabel = cloudUser ? `${cloudUser.displayName} · ${t("avatar.label")}` : t("avatar.label");
  const label = updateAttention ? `${baseLabel} · ${t("updater.ready")}` : baseLabel;
  return (
    <button
      type="button"
      className={cls}
      data-avatar-trigger="true"
      data-avatar-placement={placement}
      aria-label={label}
      aria-haspopup="menu"
      data-tip={placement !== "rail" ? label : undefined}
      inert={inert || undefined}
      onClick={(e) =>
        api.overlays.popover(e.currentTarget, (close) => <AvatarMenu close={close} />, {
          role: "menu",
          side,
          align,
          cls: "avatar-menu",
          toggle: true,
          focus: false,
          resolveAnchor: resolveLiveAvatarAnchor,
        })
      }
    >
      {cloudUser?.avatarUrl ? (
        <img className="avatar-img" src={cloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
      ) : cloudUser ? (
        <span className="avatar-initials" aria-hidden="true">
          {cloudUserInitials(cloudUser.displayName)}
        </span>
      ) : (
        <Icon name="user" cls="sm" />
      )}
      {updateAttention ? <i className="avatar-update-dot" aria-hidden="true" /> : null}
    </button>
  );
}

type AvatarMenuView = "root" | "language" | "display";

const AVATAR_TEXT_SCALES = [
  ["compact", "set.textScale.compact"],
  ["standard", "set.textScale.standard"],
  ["comfortable", "set.textScale.comfortable"],
  ["large", "set.textScale.large"],
  ["xlarge", "set.textScale.xlarge"],
] as const;

const AVATAR_APPEARANCES = [
  ["light", "sun", "appearance.light"],
  ["dark", "moon", "appearance.dark"],
  ["system", "monitor", "appearance.system"],
] as const;

function AvatarMenu({ close }: { close: () => void }) {
  const api = useShell();
  const env = useDeviceEnvironment();
  const tier = useFormTier();
  const t = useT();
  const resolvedLocale = useLocale();
  const systemLocale = useSystemLocale();
  const fullscreen = useFullscreenAction();
  const installation = useWebAppInstallation();
  const hostName = useHostTree((s) => s.host?.name ?? "");
  const prefs = useUi((s) => s.prefs);
  const leftOpen = useUi((s) => s.left);
  const cloudAcct = useCloudAccountState();
  const cloudUser = activeCloudUser(cloudAcct);
  const cloudDisabled = Boolean(cloudAcct.hostStatus && !cloudAcct.hostStatus.enabled);
  const updateAttention = useUpdateAttention();
  const needsLoginCount = useHostTree(
    (s) => s.executors.filter((e) => e.kind === "external" && e.readiness.status === "needs-login").length,
  );
  const [view, setView] = useState<AvatarMenuView>("root");
  const rootRef = useRef<HTMLDivElement>(null);
  const layoutSig = `${prefs.rail.visible ? 1 : 0}:${tier}:${leftOpen ? 1 : 0}`;
  const prevLayoutSigRef = useRef(layoutSig);
  const prevViewRef = useRef(view);

  const appearanceThumb = useSlidingThumb<HTMLDivElement>(prefs.appearance, {
    active: view === "root",
    measureDeps: `${view}:${resolvedLocale}:${prefs.textScale}:${prefs.zoom}`,
  });
  const textScaleThumb = useSlidingThumb<HTMLDivElement>(prefs.textScale, {
    active: view === "display",
    measureDeps: `${view}:${resolvedLocale}:${prefs.zoom}`,
  });

  // Keep the menu anchored seamlessly if toggling Navigation rail or stepping Display zoom
  // moves AvatarButton between .sb-dock, .rail-foot, and .topbar.
  useLayoutEffect(() => {
    if (prevLayoutSigRef.current === layoutSig) return;
    prevLayoutSigRef.current = layoutSig;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("ramulus:reanchor"));
    }
  }, [layoutSig]);

  // Reset popover scroll position when drilling between root and inline subviews.
  useLayoutEffect(() => {
    if (prevViewRef.current === view) return;
    prevViewRef.current = view;
    if (view === "root" && env.formFactor === "tablet") rootRef.current?.classList.add("is-back");
    const pop = rootRef.current?.closest<HTMLElement>(".pop");
    if (pop) pop.scrollTop = 0;
  }, [view, env.formFactor]);

  // Focus the popover container silently so Escape, Arrow keys, and Tab work without painting an initial ring on .who.
  useEffect(() => {
    const pop = rootRef.current?.closest<HTMLElement>(".pop");
    if (pop && !pop.contains(document.activeElement)) {
      pop.tabIndex = -1;
      pop.focus({ preventScroll: true });
    }
  }, []);

  // Keyboard navigation inside drill-in subviews: Escape, ArrowLeft, or Backspace pops back to root.
  useEffect(() => {
    if (view === "root") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const inEditable = isEditableTarget(e.target as Element | null);
      if (
        e.key === "Escape" ||
        (!inEditable && (e.key === "ArrowLeft" || (view === "language" && e.key === "Backspace")))
      ) {
        e.preventDefault();
        e.stopPropagation();
        setView("root");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [view]);

  const setPrefs = useCallback(
    (p: Partial<typeof prefs>) => api.ui.getState().set((s) => ({ prefs: { ...s.prefs, ...p } })),
    [api],
  );
  const showKeys = env.input.keyboardMode !== "virtual";
  const showKbdHints = env.input.keyboardMode !== "virtual";
  const showInstall = Boolean(
    installation.state && installation.state !== "installed" && installation.state !== "prompting",
  );
  const hasWebQuickActions = Boolean(fullscreen || showInstall);
  const zoomPercent = Math.round(prefs.zoom * 100);
  const stagePercent = Math.round(prefs.stageScale * 100);
  const displaySummary = stagePercent !== 100 ? `${zoomPercent}% · ${stagePercent}%` : `${zoomPercent}%`;

  const goBack = useCallback(() => {
    triggerHaptic(api.platform, api.ui, "selection");
    setView("root");
  }, [api]);

  const openSubview = useCallback(
    (next: Exclude<AvatarMenuView, "root">) => {
      triggerHaptic(api.platform, api.ui, "selection");
      setView(next);
    },
    [api],
  );

  const settingsKbd = primaryChord("open-settings", prefs.shortcuts);
  const syncHint =
    cloudAcct.syncState === "unlocked"
      ? t(unlockedCloudSyncLabel(cloudAcct))
      : cloudAcct.syncState === "locked"
        ? t("cloudSync.lockedBadge")
        : cloudAcct.syncState === "error"
          ? t("cloudSync.errorBadge")
          : t("cloudSync.notConfiguredBadge");

  const activeTextScaleKey =
    AVATAR_TEXT_SCALES.find(([scale]) => scale === prefs.textScale)?.[1] ?? "set.textScale.standard";

  const startDirectOAuth = (provider: "github" | "google") => {
    close();
    void startCloudOAuthProvider(api, provider, { controlPlaneUrl: cloudAcct.hostStatus?.controlPlaneUrl }).catch(() =>
      openCloudSignInDialog(api),
    );
  };

  if (view === "language") {
    const sysMeta = getLocaleMeta(systemLocale);
    return (
      <div ref={rootRef} className="m-body is-sub avm avatar-sub avatar-lang-sub">
        <div className="m-subhead avatar-subhead">
          <button type="button" className="ibtn sm m-subhead-back" aria-label={t("browser.backMenu")} onClick={goBack}>
            <Icon name="left" cls="sm" />
          </button>
          <span className="ell">{t("avatar.language")}</span>
        </div>
        <section className="avm-card avm-lang-card">
          <button
            type="button"
            className="mi opt"
            role="menuitemradio"
            aria-checked={prefs.locale === "system"}
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              setPrefs({ locale: "system" });
              close();
            }}
          >
            <span className="avm-ic" aria-hidden="true">
              <Icon name="monitor" cls="sm" />
            </span>
            <span className="ot">
              <b>{t("locale.system")}</b>
              <small lang={systemLocale}>{sysMeta.autonym}</small>
            </span>
            <Icon name="check" cls="sm ck" />
          </button>
          <hr className="avm-sep" />
          {LOCALE_META_LIST.map((meta) => {
            const localized = t(meta.nameKey);
            const showSub = localized !== meta.autonym;
            return (
              <button
                key={meta.code}
                type="button"
                className={`mi${showSub ? " opt" : ""}`}
                role="menuitemradio"
                aria-checked={prefs.locale === meta.code}
                onPointerEnter={() => {
                  void loadCatalog(meta.code).catch(() => {});
                }}
                onFocus={() => {
                  void loadCatalog(meta.code).catch(() => {});
                }}
                onClick={() => {
                  triggerHaptic(api.platform, api.ui, "selection");
                  setPrefs({ locale: meta.code });
                  close();
                }}
              >
                {showSub ? (
                  <span className="ot">
                    <b lang={meta.code}>{meta.autonym}</b>
                    <small>{localized}</small>
                  </span>
                ) : (
                  <span className="grow ell" lang={meta.code}>
                    {meta.autonym}
                  </span>
                )}
                <Icon name="check" cls="sm ck" />
                <span className="r">{meta.code}</span>
              </button>
            );
          })}
        </section>
      </div>
    );
  }

  if (view === "display") {
    return (
      <div ref={rootRef} className="m-body is-sub avm avatar-sub avatar-display-sub">
        <div className="m-subhead avatar-subhead">
          <button type="button" className="ibtn sm m-subhead-back" aria-label={t("browser.backMenu")} onClick={goBack}>
            <Icon name="left" cls="sm" />
          </button>
          <span className="ell">{t("avatar.display")}</span>
        </div>
        <section className="avm-card avm-display-card">
          <div className="avm-scale-row">
            <span className="avm-scale-lbl ell">{t("appearance.zoom")}</span>
            <div className="zctl">
              <DisplayZoomControl />
            </div>
          </div>
          <div className="avm-scale-row">
            <span className="avm-scale-lbl ell">{t("appearance.stageScale")}</span>
            <div className="zctl">
              <StageScaleControl />
            </div>
          </div>
          <div className="avm-text-scale avatar-text-scale">
            <div className="avm-sub-head">
              <span className="avm-sub-lbl">{t("set.textScale")}</span>
              <span className="avm-sub-val ell">{t(activeTextScaleKey)}</span>
            </div>
            <div
              ref={textScaleThumb.trackRef}
              className="avm-seg avm-text-seg"
              role="toolbar"
              aria-label={t("set.textScale")}
            >
              <span ref={textScaleThumb.thumbRef} className="avm-seg-thumb" aria-hidden="true" />
              {AVATAR_TEXT_SCALES.map(([scale, key]) => (
                <button
                  key={scale}
                  ref={textScaleThumb.setItemRef(scale)}
                  type="button"
                  className="avm-seg-btn avm-text-btn"
                  aria-pressed={prefs.textScale === scale}
                  aria-label={t(key)}
                  data-tip={t(key)}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setPrefs({ textScale: scale });
                  }}
                >
                  <span className={`avm-text-glyph is-${scale}`} aria-hidden="true">
                    A
                  </span>
                </button>
              ))}
            </div>
          </div>
          <hr className="avm-sep avm-display-sep" />
          <button
            type="button"
            className="mi avm-more-btn"
            role="menuitem"
            onPointerEnter={() => preloadSettingsPage("appearance")}
            onFocus={() => preloadSettingsPage("appearance")}
            onClick={() => {
              close();
              api.openSettings("appearance");
            }}
          >
            <Icon name="palette" cls="xs" />
            <span className="grow ell">{t("avatar.moreAppearance")}</span>
            <Icon name="chev" cls="xs mi-more" />
          </button>
        </section>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="m-body avm avatar-root">
      <section className="avm-card avm-id-card">
        <button
          type="button"
          className={`who is-interactive${cloudUser ? " is-signed-in" : ""}`}
          onPointerEnter={() => preloadSettingsPage("account")}
          onClick={() => {
            close();
            if (cloudUser || cloudDisabled) {
              api.openSettings("account");
            } else {
              openCloudSignInDialog(api);
            }
          }}
        >
          <span className={`avatar${cloudUser ? " is-signed-in" : ""}`} aria-hidden="true">
            {cloudUser?.avatarUrl ? (
              <img className="avatar-img" src={cloudUser.avatarUrl} alt="" referrerPolicy="no-referrer" />
            ) : cloudUser ? (
              <span className="avatar-initials">{cloudUserInitials(cloudUser.displayName)}</span>
            ) : (
              <Icon name="user" cls="sm" />
            )}
          </span>
          <div className="who-copy">
            <div className="who-title-row">
              <b className="ell">{cloudUser ? cloudUser.displayName : t("avatar.you")}</b>
              {cloudUser ? (
                <span className={`who-plan${cloudUser.plan !== "free" ? " is-pro" : ""}`}>
                  {cloudUser.plan.toUpperCase()}
                </span>
              ) : !cloudDisabled ? (
                <span className="who-plan">{t("cloudAccount.optionalBadge")}</span>
              ) : null}
            </div>
            <span className="ell">
              {cloudUser ? (cloudUser.email ?? hostName) : hostName || t("cloudAccount.localOnlyTag")}
            </span>
          </div>
          <Icon name="chev" cls="xs avm-id-chev" />
        </button>

        {!cloudUser && !cloudDisabled ? (
          <fieldset className="avatar-signin-quick" aria-label={t("cloudAccount.signInCta")}>
            <button type="button" className="avatar-signin-btn" onClick={() => startDirectOAuth("github")}>
              <GitHubMark size={13} />
              <span>GitHub</span>
            </button>
            <button type="button" className="avatar-signin-btn" onClick={() => startDirectOAuth("google")}>
              <GoogleMark size={13} />
              <span>Google</span>
            </button>
            <button
              type="button"
              className="avatar-signin-btn is-primary"
              onClick={() => {
                close();
                openCloudSignInDialog(api, { initialEmailOpen: true });
              }}
            >
              <Icon name="at" cls="xs" />
              <span>{t("cloudAccount.emailShort")}</span>
            </button>
          </fieldset>
        ) : cloudUser ? (
          <button
            type="button"
            className="mi avm-sync-row"
            role="menuitem"
            onPointerEnter={() => preloadSettingsPage("data")}
            onFocus={() => preloadSettingsPage("data")}
            onClick={() => {
              close();
              api.openSettings("data", "cloudSync.title");
            }}
          >
            <Icon name={cloudAcct.syncState === "unlocked" ? "shield" : "lock"} cls="xs" />
            <span className="grow ell">{t("cloudSync.title")}</span>
            <span className={`avm-sync-pill is-${cloudAcct.syncState}`}>{syncHint}</span>
          </button>
        ) : null}
      </section>

      <section className="avm-nav-card">
        <button
          type="button"
          className="mi avm-nav-row"
          role="menuitem"
          onPointerEnter={() => preloadSettingsPage("providers")}
          onFocus={() => preloadSettingsPage("providers")}
          onClick={() => {
            close();
            api.openSettings("providers");
          }}
        >
          <span className="avm-ic" aria-hidden="true">
            <Icon name="key" cls="sm" />
          </span>
          <span className="grow ell">{t("shell.accountsShortcut")}</span>
          {needsLoginCount > 0 ? (
            <span
              className="avm-att-pill"
              role="img"
              aria-label={t("shell.accountsNeedsLogin", { n: needsLoginCount })}
              data-tip={t("shell.accountsNeedsLogin", { n: needsLoginCount })}
              title={t("shell.accountsNeedsLogin", { n: needsLoginCount })}
            >
              <i className="avm-att-dot" aria-hidden="true" />
              <span className="num" aria-hidden="true">
                {needsLoginCount}
              </span>
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="mi avm-nav-row"
          role="menuitem"
          onPointerEnter={() => preloadSettingsPage("general")}
          onFocus={() => preloadSettingsPage("general")}
          onClick={() => {
            close();
            api.openSettings("general");
          }}
        >
          <span className="avm-ic" aria-hidden="true">
            <Icon name="gear" cls="sm" />
          </span>
          <span className="grow ell">{t("avatar.settings")}</span>
          {updateAttention ? <i className="avm-update-dot" role="img" aria-label={t("updater.ready")} /> : null}
          {settingsKbd && showKbdHints ? <Kbd k={settingsKbd} /> : null}
        </button>
        {hasWebQuickActions ? (
          <div className="avatar-web-acts">
            {fullscreen ? (
              <button
                type="button"
                className={`avatar-quick-pill${fullscreen.active ? " is-active" : ""}`}
                role="menuitem"
                onClick={() => {
                  close();
                  fullscreen.run();
                }}
              >
                <Icon name={fullscreen.icon} cls="xs" />
                <span className="ell">{fullscreen.label}</span>
              </button>
            ) : null}
            {showInstall ? (
              <button
                type="button"
                className="avatar-quick-pill"
                role="menuitem"
                title={installation.state === "insecure" ? t("webApp.httpsRequired") : undefined}
                onClick={() => {
                  close();
                  installation.install();
                }}
              >
                <Icon name="download" cls="xs" />
                <span className="ell">
                  {t(api.platform.distribution === "nightly" ? "webApp.installNightly" : "webApp.install")}
                </span>
                {installation.state === "insecure" ? <span className="avatar-quick-tag">HTTPS</span> : null}
              </button>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="avm-card avm-appearance-head" aria-label={t("set.appearance")}>
        <div ref={appearanceThumb.trackRef} className="avm-seg" role="toolbar" aria-label={t("appearance.mode")}>
          <span ref={appearanceThumb.thumbRef} className="avm-seg-thumb" aria-hidden="true" />
          {AVATAR_APPEARANCES.map(([v, ic, l]) => (
            <button
              key={v}
              ref={appearanceThumb.setItemRef(v)}
              type="button"
              className="avm-seg-btn"
              aria-pressed={prefs.appearance === v}
              aria-label={t(l)}
              onClick={(e) => {
                triggerHaptic(api.platform, api.ui, "selection");
                transitionThemePrefs(api.ui, { appearance: v }, e, {
                  setWindowAppearance: api.platform.window?.setAppearance,
                });
              }}
            >
              <Icon name={ic} cls="xs" />
              <span className="ell">{t(l)}</span>
            </button>
          ))}
        </div>

        <ThemeSwatches />
        <div className="mrow glrow avm-glass-row">
          <span className="avm-sub-lbl">{t("appearance.glass")}</span>
          <TranslucencySlider />
        </div>
      </section>

      <section className="avm-nav-card">
        {env.formFactor !== "phone" ? (
          <div className="avm-ctrl-row">
            <span className="avm-ic" aria-hidden="true">
              <Icon name="panelL" cls="sm" />
            </span>
            <span className="avm-ctrl-lbl grow ell">{t("avatar.rail")}</span>
            <button
              type="button"
              className="switch"
              role="switch"
              aria-checked={prefs.rail.visible}
              aria-label={t("avatar.rail")}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                setPrefs({ rail: { ...prefs.rail, visible: !prefs.rail.visible } });
              }}
            />
          </div>
        ) : null}

        <button
          type="button"
          className="mi avm-nav-row avatar-drill avatar-lang-btn"
          role="menuitem"
          aria-label={t("avatar.language")}
          aria-haspopup="menu"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              openSubview("language");
            }
          }}
          onClick={() => openSubview("language")}
        >
          <span className="avm-ic" aria-hidden="true">
            <Icon name="globe" cls="sm" />
          </span>
          <span className="grow ell">{t("avatar.language")}</span>
          <span className="avm-drill-value">
            <span className="ell" lang={resolvedLocale}>
              {getLocaleMeta(resolvedLocale).autonym}
            </span>
            <Icon name="chev" cls="xs mi-more" />
          </span>
        </button>

        <button
          type="button"
          className="mi avm-nav-row avatar-drill"
          role="menuitem"
          aria-label={t("avatar.display")}
          aria-haspopup="menu"
          onKeyDown={(e) => {
            if (e.key === "ArrowRight") {
              e.preventDefault();
              e.stopPropagation();
              openSubview("display");
            }
          }}
          onClick={() => openSubview("display")}
        >
          <span className="avm-ic" aria-hidden="true">
            <Icon name="sliders" cls="sm" />
          </span>
          <span className="grow ell">{t("avatar.display")}</span>
          <span className="avm-drill-value">
            <span className="num">{displaySummary}</span>
            <Icon name="chev" cls="xs mi-more" />
          </span>
        </button>
      </section>

      <div className="avm-footer">
        <div className="avatar-foot">
          {showKeys ? (
            <button
              type="button"
              className="avatar-foot-btn"
              role="menuitem"
              onPointerEnter={() => preloadSettingsPage("keys")}
              onFocus={() => preloadSettingsPage("keys")}
              onClick={() => {
                close();
                api.openSettings("keys");
              }}
            >
              <span className="ell">{t("avatar.shortcuts")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="avatar-foot-btn"
            role="menuitem"
            onClick={() => {
              close();
              api.openOnboarding();
            }}
          >
            <span className="ell">{t("ob.triggerLabel")}</span>
          </button>
          <button
            type="button"
            className="avatar-foot-btn"
            role="menuitem"
            title={t("about.websiteBadge")}
            onClick={() => {
              close();
              openExternalUrl(ramulusSiteUrl("/", resolvedLocale), api.platform);
            }}
          >
            <span className="ell">{t("about.websiteCta")}</span>
          </button>
        </div>
        {api.platform.kind === "web" && api.host.client.logoutBrowser ? (
          <button
            type="button"
            className="avatar-foot-btn is-danger avatar-signout"
            role="menuitem"
            onClick={() => {
              close();
              void api.overlays
                .confirm({
                  title: t("browserSessions.signOutSelf"),
                  body: t("browserSessions.signOutSelfConfirm"),
                  ok: t("browserSessions.signOutSelf"),
                  danger: true,
                })
                .then(async (ok) => {
                  if (!ok) return;
                  await api.host.client.logoutBrowser?.();
                  if (typeof window !== "undefined") window.location.reload();
                });
            }}
          >
            <Icon name="lock" cls="xs" />
            <span className="ell">{t("browserSessions.signOutSelf")}</span>
          </button>
        ) : null}
      </div>
    </div>
  );
}

function isEditableTarget(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute("contenteditable");
  if (ce === "" || ce === "true") return true;
  return Boolean(
    el.closest?.("input, textarea, select, [contenteditable='true'], [contenteditable=''], .ProseMirror, .cm-editor"),
  );
}

function useShortcuts(seats: Seats, rightShown: boolean, rememberOpener: () => void) {
  const api = useShell();
  const stateRef = useRef({ seats, rightShown, rememberOpener });
  stateRef.current = { seats, rightShown, rememberOpener };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const { seats: curSeats, rightShown: curRightShown, rememberOpener: curRememberOpener } = stateRef.current;
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const s = api.ui.getState();
      const shortcuts = s.prefs.shortcuts;
      if ((e.target as Element | null)?.closest?.(".xterm") && !shouldAppHandleInTerminal(e, shortcuts)) {
        return;
      }
      if (api.overlays.hasOverlay() || s.palette || s.onboarding || s.cheatsheet) return;
      if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        if (s.settings !== null) return;
        const active = document.activeElement;
        const target = e.target as Element | null;
        if (isEditableTarget(active) || isEditableTarget(target)) return;
        if (active?.closest?.('[role="dialog"], [aria-modal="true"]')) return;
        if (target?.closest?.('[role="dialog"], [aria-modal="true"]')) return;
        e.preventDefault();
        api.openCheatsheet();
        return;
      }
      const action = resolveShortcutEvent(e, shortcuts, { scopes: ["global", "tabs"] });
      if (!action) return;
      if (s.settings !== null) {
        if (action === "close-tab") {
          e.preventDefault();
          s.set(() => ({ settings: null, settingsTarget: null }));
        }
        return;
      }
      const dest = api.dests[s.dest];
      const g = api.group();
      const focused = panes(g.root).find((p) => p.id === g.focus);
      const handled = () => e.preventDefault();
      switch (action) {
        case "command-palette":
          handled();
          api.openPalette("command");
          return;
        case "quick-open":
          handled();
          api.openPalette("file");
          return;
        case "search-history":
          handled();
          requestHistoryFocus({ focusInput: true });
          api.go("history");
          return;
        case "shortcuts-cheatsheet":
          handled();
          api.openCheatsheet();
          return;
        case "toggle-left":
          handled();
          toggleLeft(api, curSeats, curRememberOpener);
          return;
        case "toggle-right":
          handled();
          if (dest.right) {
            if (!curRightShown && curSeats.right !== "dock") curRememberOpener();
            api.setRight(!curRightShown);
          }
          return;
        case "toggle-rail":
          if (!curSeats.compact) {
            handled();
            s.set((st) => ({ prefs: { ...st.prefs, rail: { ...st.prefs.rail, visible: !st.prefs.rail.visible } } }));
          }
          return;
        case "open-settings":
          handled();
          api.openSettings("general");
          return;
        case "close-tab":
          if (!dest.Single) {
            handled();
            const key = api.activeKey();
            if (key) api.closeTab(key);
          }
          return;
        case "close-group":
          if (!dest.Single && focused) {
            handled();
            api.closeGroup(focused.id);
          }
          return;
        case "close-other-tabs":
          if (!dest.Single && focused) {
            handled();
            api.closeOtherTabs(focused.id);
          }
          return;
        case "reopen-closed-tab":
          if (!dest.Single) {
            handled();
            api.reopenClosed();
          }
          return;
        case "next-tab":
        case "prev-tab":
          if (!dest.Single) {
            handled();
            if (!focused || focused.tabs.length < 2) return;
            // Release the old editor before its panel becomes inert and aria-hidden.
            const active = document.activeElement;
            if (active instanceof HTMLElement && active.closest('[data-pane][data-focus="true"] [data-tab-panel]')) {
              active.blur();
            }
            api.cycleTab(action === "next-tab" ? 1 : -1);
          }
          return;
        case "focus-prev-group":
          if (!dest.Single) {
            handled();
            api.focusAdjacentGroup(-1);
          }
          return;
        case "focus-next-group":
          if (!dest.Single) {
            handled();
            api.focusAdjacentGroup(1);
          }
          return;
        case "split-right":
        case "split-down":
          if (!dest.Single && focused) {
            handled();
            api.splitPane(action === "split-down" ? "down" : "right", focused.id);
          }
          return;
        case "new-window":
          if (api.platform.desktop?.windows) {
            handled();
            void api.platform.desktop.windows.send({ type: "new" });
          }
          return;
        case "new-terminal":
          handled();
          api.actions.newTerminal();
          return;
        case "new-agent":
          handled();
          api.actions.newAgent();
          return;
        case "new-browser":
          handled();
          api.actions.newBrowser();
          return;
        case "new-project":
          handled();
          api.actions.createProject();
          return;
        case "open-folder":
          handled();
          api.actions.addWorkspace();
          return;
        case "focus-composer":
          handled();
          api.focusComposer();
          return;
        case "voice-dictate":
          if (!e.repeat && api.toggleVoiceDictation()) handled();
          return;
        case "stop-agent":
          if (api.stopActiveAgent()) handled();
          return;
        case "archive-agent": {
          if (s.dest !== "workbench") return;
          if (curSeats.compact && mobileHubCoversStage(s.mobileView, s.mobileTab)) return;
          const key = api.activeKey();
          if (!key || keyType(key) !== "agent") return;
          const agentId = keyArg(key);
          const agent = api.host.getState().agents.find((a) => a.id === agentId);
          if (!agent || agent.archived) return;
          handled();
          if (!e.repeat) void toggleArchive(api, agent);
          return;
        }
        case "next-attention":
          handled();
          api.jumpNextAttention();
          return;
        case "zoom-in":
        case "zoom-out":
        case "zoom-reset": {
          handled();
          const curZoom = s.prefs.zoom;
          const nextZoom = action === "zoom-reset" ? 1 : stepDisplayZoom(curZoom, action === "zoom-in" ? 1 : -1);
          if (nextZoom !== curZoom) {
            s.set((st) => ({ prefs: { ...st.prefs, zoom: nextZoom } }));
          }
          return;
        }
        case "toggle-appearance":
          handled();
          transitionThemePrefs(
            api.ui,
            {
              appearance: document.documentElement.dataset.appearance === "dark" ? "light" : "dark",
            },
            undefined,
            { setWindowAppearance: api.platform.window?.setAppearance },
          );
          return;
        case "nav-back":
          handled();
          api.navigateHistory(-1);
          return;
        case "nav-forward":
          handled();
          api.navigateHistory(1);
          return;
        default: {
          const { executor, dest: targetDest } = SHORTCUT_BY_ID[action];
          if (executor) {
            handled();
            if (!e.repeat) api.actions.newAgent(undefined, { executor });
            return;
          }
          if (targetDest) {
            handled();
            api.go(targetDest);
          }
        }
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [api]);
}

function TouchDragOverlay() {
  const drag = useTouchDragSession((session) => session);
  const z = useCssZoom();
  if (!drag) return null;
  const zoom = z > 0 ? z : 1;
  const left = Math.round(drag.x / zoom);
  const top = Math.round(drag.y / zoom);
  const kind = drag.payload.tabKey.slice(0, Math.max(0, drag.payload.tabKey.indexOf(":")));
  const icon =
    kind === "file"
      ? "file"
      : kind === "diff" || kind === "wtdiff"
        ? "compare"
        : kind === "term"
          ? "term"
          : kind === "browser"
            ? "globe"
            : "agent";
  return (
    <div
      className={`touch-drag-ghost${drag.overComposerTarget ? " is-composer" : ""}`}
      aria-hidden="true"
      data-below={top < 76 ? "true" : undefined}
      style={{ "--drag-x": `${left}px`, top } as CSSProperties}
    >
      <span className="touch-drag-pill">
        <Icon name={icon} cls="xs" />
        <span className="ell">{drag.payload.title}</span>
      </span>
    </div>
  );
}
