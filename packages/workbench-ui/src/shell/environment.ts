// Three-axis device/runtime/input capability model + resolved CSS Safe Area probe.
// Decouples layout geometry (FormTier), runtime shell (RuntimeHost / OS), and live input modality
// (pointer, hover, virtual vs hardware keyboard) so tablets & hybrid devices behave natively.
import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import type { PlatformKind, WorkbenchPlatform } from "../platform.ts";
import type { CornerFit, UiStore } from "../state/ui-store.ts";
import type { FormTier } from "./context.ts";
import { subscribeKeyboard } from "./keyboard.ts";

export type FormFactor = "desktop" | "tablet" | "phone";

export type RuntimeHost = "electron" | "capacitor-ios" | "capacitor-android" | "pwa-standalone" | "browser";

export type ClientOS = "macos" | "ios" | "ipados" | "android" | "windows" | "linux" | "unknown";

export interface InputModality {
  primaryPointer: "coarse" | "fine";
  canHover: boolean;
  lastInput: "touch" | "pen" | "mouse" | "keyboard";
  keyboardMode: "virtual" | "hardware";
}

export interface DeviceEnvironment {
  tier: FormTier;
  formFactor: FormFactor;
  runtime: RuntimeHost;
  os: ClientOS;
  input: InputModality;
  /** Touch-oriented clients expose additional reading and touch preferences. */
  touchClient: boolean;
  /** Whether soft-keyboard occlusion tracking must be active (all phones, tablets, Capacitor & coarse-pointer devices). */
  keyboardAware: boolean;
  /** Whether this shell supports multi-Host directory management (Desktop Electron + Capacitor Native). */
  multiHostCapable: boolean;
}

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface DisplayCorners {
  topLeft: number;
  topRight: number;
  bottomRight: number;
  bottomLeft: number;
}

export interface CornerClearanceInput {
  cornerFit: CornerFit;
  tier: FormTier;
  runtime: RuntimeHost;
  os: ClientOS;
  primaryPointer: "coarse" | "fine";
  fullscreen: boolean;
  /** Raw unzoomed system bar / cutout insets in screen CSS px. */
  insets: SafeAreaInsets;
  /** Raw unzoomed viewport dimensions in screen CSS px. */
  viewport: { w: number; h: number };
  /** Authoritative native hardware corner radii (Android 12+ RoundedCorner) when available. */
  nativeCorners?: DisplayCorners | null;
}

export interface CornerClearance {
  /** Resolved physical corner radii (unzoomed CSS px). */
  radii: DisplayCorners;
  /** Corner-safe vertical floor at top edge (unzoomed CSS px, merged via max() with --sat). */
  topFloor: number;
  /** Corner-safe vertical floor at bottom edge (unzoomed CSS px, merged via max() with --sab when keyboard closed). */
  bottomFloor: number;
  /** Horizontal clearance needed inside each corner band beyond existing edge insets (unzoomed CSS px). */
  topLeftX: number;
  topRightX: number;
  bottomRightX: number;
  bottomLeftX: number;
  /** Concentric floating margin for mobile bottom sheets (unzoomed CSS px; 0 when off or non-mobile). */
  sheetFloat: number;
  /** Concentric bottom corner radius for floating mobile bottom sheets (unzoomed CSS px; 0 when flush/off). */
  sheetBottomRadius: number;
}

export const DeviceEnvironmentContext = createContext<DeviceEnvironment | null>(null);

export function detectClientOS(): ClientOS {
  if (typeof navigator === "undefined") return "unknown";
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const maxTouch = typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0;

  // iPadOS 13+ reports Macintosh UA with multi-touch points.
  if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouch > 1)) return "ipados";
  if (/iPhone|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/Mac/i.test(platform) || /Macintosh|Mac OS X/i.test(ua)) return "macos";
  if (/Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
  if (/Linux/i.test(platform) || /Linux/i.test(ua)) return "linux";
  return "unknown";
}

function detectRuntimeHost(platformKind: PlatformKind, os: ClientOS): RuntimeHost {
  if (platformKind === "desktop") return "electron";
  if (platformKind === "mobile") {
    if (os === "android") return "capacitor-android";
    return "capacitor-ios";
  }
  if (typeof window !== "undefined") {
    const standaloneMq =
      window.matchMedia?.(
        "(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)",
      )?.matches ?? false;
    const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
    if (standaloneMq || iosStandalone) return "pwa-standalone";
  }
  return "browser";
}

export function resolveFormFactor(
  tier: FormTier,
  platformKind: PlatformKind,
  os: ClientOS,
  primaryPointer: "coarse" | "fine",
  canHover = primaryPointer === "fine",
): FormFactor {
  if (tier === "mobile") return "phone";
  if (
    os === "ipados" ||
    platformKind === "mobile" ||
    (os === "android" && primaryPointer === "coarse") ||
    (primaryPointer === "coarse" && !canHover) ||
    ((tier === "medium-sheet" || tier === "medium-dock") && primaryPointer === "coarse")
  ) {
    return "tablet";
  }
  return "desktop";
}

export function getDefaultDeviceName(os = detectClientOS(), formFactor?: FormFactor): string {
  if (os === "ios") return "iPhone";
  if (os === "ipados") return "iPad";
  if (os === "android") return formFactor === "tablet" ? "Android Tablet" : "Android Phone";
  if (formFactor === "phone") return "Mobile";
  if (formFactor === "tablet") return "Tablet";
  if (os === "macos") return "Mac";
  if (os === "windows") return "Windows";
  if (os === "linux") return "Linux";
  return "Desktop";
}

// ── Live InputModality singleton store ───────────────────────────────────────

function queryMedia(query: string, fallback: boolean): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return fallback;
  try {
    return window.matchMedia(query).matches;
  } catch {
    return fallback;
  }
}

function createInitialModality(): InputModality {
  const os = detectClientOS();
  const coarse = queryMedia("(pointer: coarse)", os === "ios" || os === "ipados" || os === "android");
  const canHover = queryMedia("(hover: hover)", !coarse);
  const touchOs = os === "ios" || os === "ipados" || os === "android";
  return {
    primaryPointer: coarse ? "coarse" : "fine",
    canHover,
    lastInput: coarse ? "touch" : "mouse",
    keyboardMode: touchOs && !canHover ? "virtual" : coarse && !canHover ? "virtual" : "hardware",
  };
}

let modalityState: InputModality = createInitialModality();
let liveLastInput: InputModality["lastInput"] = modalityState.lastInput;
const modalityListeners = new Set<() => void>();
let modalityAttached = false;
let keyboardWatcherAttached = false;
const noopUnsubEnv = () => {};
const noopSubscribeEnv = () => noopUnsubEnv;

function ensureKeyboardWatcher(): void {
  if (keyboardWatcherAttached || typeof window === "undefined") return;
  keyboardWatcherAttached = true;
  // When a full soft keyboard opens (>= 100px occlusion), switch back to virtual keyboard mode.
  subscribeKeyboard((kb) => {
    if (kb.open && kb.rawHeight >= 100) {
      emitModality({ keyboardMode: "virtual" });
    }
  });
}

function emitModality(patch: Partial<InputModality>, forceEmit = false): void {
  if (patch.lastInput !== undefined) liveLastInput = patch.lastInput;
  const next: InputModality = { ...modalityState, ...patch };
  // Direct input suppresses hover cursors. Keep pen, touch and indirect input distinct.
  const pointerChanged =
    (next.lastInput === "touch") !== (modalityState.lastInput === "touch") ||
    (next.lastInput === "pen") !== (modalityState.lastInput === "pen");
  if (
    next.primaryPointer === modalityState.primaryPointer &&
    next.canHover === modalityState.canHover &&
    next.keyboardMode === modalityState.keyboardMode &&
    (!forceEmit ? !pointerChanged : next.lastInput === modalityState.lastInput)
  ) {
    return;
  }
  modalityState = next;
  for (const listener of modalityListeners) listener();
}

function subscribeModality(cb: () => void): () => void {
  attachModalityListeners();
  modalityListeners.add(cb);
  return () => {
    modalityListeners.delete(cb);
  };
}

function getModalitySnapshot(): InputModality {
  return modalityState;
}

function attachModalityListeners(): void {
  if (modalityAttached || typeof window === "undefined") return;
  modalityAttached = true;

  const syncMedia = () => {
    const os = detectClientOS();
    const coarse = queryMedia("(pointer: coarse)", os === "ios" || os === "ipados" || os === "android");
    const canHover = queryMedia("(hover: hover)", !coarse);
    const patch: Partial<InputModality> = {
      primaryPointer: coarse ? "coarse" : "fine",
      canHover,
    };
    if (!coarse && canHover && os !== "ios" && os !== "ipados" && os !== "android") {
      patch.keyboardMode = "hardware";
    }
    if (coarse || os === "ios" || os === "ipados" || os === "android") {
      ensureKeyboardWatcher();
    }
    emitModality(patch);
  };

  const mqCoarse = window.matchMedia?.("(pointer: coarse)");
  const mqHover = window.matchMedia?.("(hover: hover)");
  mqCoarse?.addEventListener?.("change", syncMedia);
  mqHover?.addEventListener?.("change", syncMedia);

  window.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      const pt = e.pointerType;
      if (pt === "touch" || pt === "pen" || pt === "mouse") {
        if (pt === "touch") ensureKeyboardWatcher();
        emitModality({ lastInput: pt });
      }
    },
    { passive: true, capture: true },
  );

  // Detect real external/hardware keyboard input (even on iPad with Magic Keyboard attached!).
  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (!e.isTrusted || e.isComposing || e.keyCode === 229) return;
      const isModifierCombo = e.metaKey || e.ctrlKey || e.altKey;
      const isNavKey =
        e.key === "Escape" ||
        e.key === "Tab" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight";
      if (isModifierCombo || isNavKey) {
        emitModality({ lastInput: "keyboard", keyboardMode: "hardware" });
      }
    },
    { passive: true, capture: true },
  );

  const os = detectClientOS();
  if (
    os === "ios" ||
    os === "ipados" ||
    os === "android" ||
    modalityState.primaryPointer === "coarse" ||
    modalityState.keyboardMode === "virtual"
  ) {
    ensureKeyboardWatcher();
  }
}

export function getInputModality(): InputModality {
  if (liveLastInput === modalityState.lastInput) return modalityState;
  return { ...modalityState, lastInput: liveLastInput };
}

/** Some browsers still dispatch contextmenu as a MouseEvent after a touch or pen hold. */
export function isTouchContextMenu(event: MouseEvent): boolean {
  const source = ("pointerType" in event && event.pointerType) || getInputModality().lastInput;
  return source === "touch" || source === "pen";
}

/** Test / Storybook helper to override detected input modality cleanly. */
export function setInputModalityForTest(patch: Partial<InputModality>): void {
  emitModality(patch, true);
}

export function useInputModality(): InputModality {
  useEffect(() => {
    attachModalityListeners();
  }, []);
  return useSyncExternalStore(subscribeModality, getModalitySnapshot, getModalitySnapshot);
}

export function buildDeviceEnvironment(
  tier: FormTier,
  platformKind: PlatformKind,
  input: InputModality,
  os = detectClientOS(),
): DeviceEnvironment {
  const runtime = detectRuntimeHost(platformKind, os);
  const formFactor = resolveFormFactor(tier, platformKind, os, input.primaryPointer, input.canHover);
  const touchClient =
    platformKind === "mobile" ||
    (platformKind === "web" &&
      (input.primaryPointer === "coarse" || os === "ios" || os === "ipados" || os === "android"));
  const keyboardAware =
    tier === "mobile" ||
    formFactor === "phone" ||
    formFactor === "tablet" ||
    platformKind === "mobile" ||
    input.primaryPointer === "coarse" ||
    os === "ios" ||
    os === "ipados" ||
    os === "android";
  const multiHostCapable = platformKind === "desktop" || platformKind === "mobile";
  return {
    tier,
    formFactor,
    runtime,
    os,
    input,
    touchClient,
    keyboardAware,
    multiHostCapable,
  };
}

export function useDeviceEnvironment(): DeviceEnvironment {
  const ctx = useContext(DeviceEnvironmentContext);
  const input = useSyncExternalStore(
    ctx ? noopSubscribeEnv : subscribeModality,
    getModalitySnapshot,
    getModalitySnapshot,
  );
  return useMemo(() => {
    if (ctx) return ctx;
    const w = typeof window !== "undefined" ? window.innerWidth : 1440;
    const tier: FormTier = w < 720 ? "mobile" : w < 860 ? "medium-sheet" : w < 1040 ? "medium-dock" : "wide";
    return buildDeviceEnvironment(tier, "web", input);
  }, [ctx, input]);
}

// ── Resolved Safe Area probe (fixes getComputedStyle("--sat") returning raw `env(...)` → NaN → 0) ──

let probeEl: HTMLDivElement | null = null;
let cachedInsets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };
let insetsDirty = true;
let nativeInsets: SafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };
let nativeCorners: DisplayCorners | null = null;
let insetListenersAttached = false;

function ensureProbe(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  if (probeEl && probeEl.isConnected) return probeEl;
  const el = document.createElement("div");
  el.setAttribute("data-ramulus-safe-area-probe", "true");
  el.setAttribute("aria-hidden", "true");
  el.style.cssText =
    "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;contain:strict;" +
    "padding-top:var(--sat, env(safe-area-inset-top, 0px));" +
    "padding-right:var(--sar, env(safe-area-inset-right, 0px));" +
    "padding-bottom:var(--sab, env(safe-area-inset-bottom, 0px));" +
    "padding-left:var(--sal, env(safe-area-inset-left, 0px));";
  document.body.appendChild(el);
  probeEl = el;
  return el;
}

function attachInsetInvalidation(): void {
  if (insetListenersAttached || typeof window === "undefined") return;
  insetListenersAttached = true;
  const markDirty = () => {
    insetsDirty = true;
  };
  window.addEventListener("resize", markDirty, { passive: true });
  window.addEventListener("orientationchange", markDirty, { passive: true });
  window.addEventListener("ramulus:insets-change", markDirty);
  window.addEventListener("ramulus:zoom-change", markDirty);
  if (typeof document !== "undefined") {
    document.addEventListener("fullscreenchange", markDirty, { passive: true });
    document.addEventListener("webkitfullscreenchange", markDirty, { passive: true });
  }
}

/**
 * Sets native OS-reported safe area insets (e.g. Android 15 Edge-to-Edge WindowInsetsCompat)
 * onto `:root` `--sa*-native` CSS variables so `var(--sat)` resolves as `max(env(...), var(--sat-native))`.
 */
export function setNativeSafeAreaInsets(insets: Partial<SafeAreaInsets>): void {
  const safeNum = (v: number | undefined, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : fallback;
  nativeInsets = {
    top: safeNum(insets.top, nativeInsets.top),
    right: safeNum(insets.right, nativeInsets.right),
    bottom: safeNum(insets.bottom, nativeInsets.bottom),
    left: safeNum(insets.left, nativeInsets.left),
  };
  insetsDirty = true;
  if (typeof document !== "undefined") {
    const r = document.documentElement;
    r.style.setProperty("--sat-native", `${nativeInsets.top}px`);
    r.style.setProperty("--sar-native", `${nativeInsets.right}px`);
    r.style.setProperty("--sab-native", `${nativeInsets.bottom}px`);
    r.style.setProperty("--sal-native", `${nativeInsets.left}px`);
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ramulus:insets-change", { detail: nativeInsets }));
  }
}

const MAX_DISPLAY_CORNER_PX = 68;
const CORNER_PRESET_RADIUS: Record<Exclude<CornerFit, "auto" | "off">, number> = {
  standard: 38,
  large: 54,
};
const ZERO_CORNERS: DisplayCorners = { topLeft: 0, topRight: 0, bottomRight: 0, bottomLeft: 0 };

function clampCornerPx(v: unknown, fallback = 0): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return fallback;
  return Math.min(MAX_DISPLAY_CORNER_PX, Math.round(v));
}

function uniformCorners(r: number): DisplayCorners {
  const c = clampCornerPx(r);
  return { topLeft: c, topRight: c, bottomRight: c, bottomLeft: c };
}

/**
 * Sets native OS-reported physical display corner radii (e.g. Android 12+ `WindowInsets.getRoundedCorner()`)
 * so Ramulus adapts precisely to hardware curvature without guessing. Pass `null` to clear.
 */
export function setNativeDisplayCorners(corners: Partial<DisplayCorners> | null): void {
  if (corners === null) {
    nativeCorners = null;
  } else {
    const base = nativeCorners ?? ZERO_CORNERS;
    nativeCorners = {
      topLeft: clampCornerPx(corners.topLeft, base.topLeft),
      topRight: clampCornerPx(corners.topRight, base.topRight),
      bottomRight: clampCornerPx(corners.bottomRight, base.bottomRight),
      bottomLeft: clampCornerPx(corners.bottomLeft, base.bottomLeft),
    };
  }
  if (typeof document !== "undefined") {
    const r = document.documentElement;
    if (nativeCorners) {
      r.style.setProperty("--screen-corner-tl", `${nativeCorners.topLeft}px`);
      r.style.setProperty("--screen-corner-tr", `${nativeCorners.topRight}px`);
      r.style.setProperty("--screen-corner-br", `${nativeCorners.bottomRight}px`);
      r.style.setProperty("--screen-corner-bl", `${nativeCorners.bottomLeft}px`);
    } else {
      r.style.removeProperty("--screen-corner-tl");
      r.style.removeProperty("--screen-corner-tr");
      r.style.removeProperty("--screen-corner-br");
      r.style.removeProperty("--screen-corner-bl");
    }
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ramulus:corners-change", { detail: nativeCorners }));
  }
}

/** Returns native OS-reported hardware corner radii when available (or reads injected `--screen-corner-*` CSS vars). */
export function getNativeDisplayCorners(): DisplayCorners | null {
  if (nativeCorners) return nativeCorners;
  if (typeof document === "undefined") return null;
  const style = document.documentElement.style;
  const rawTl = style.getPropertyValue("--screen-corner-tl").trim();
  const rawTr = style.getPropertyValue("--screen-corner-tr").trim();
  const rawBr = style.getPropertyValue("--screen-corner-br").trim();
  const rawBl = style.getPropertyValue("--screen-corner-bl").trim();
  if (!rawTl && !rawTr && !rawBr && !rawBl) return null;
  const parse = (raw: string) => {
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && n >= 0 ? clampCornerPx(n) : 0;
  };
  return {
    topLeft: parse(rawTl),
    topRight: parse(rawTr),
    bottomRight: parse(rawBr),
    bottomLeft: parse(rawBl),
  };
}

/**
 * Computes residual horizontal clearance required inside a rounded corner band
 * after accounting for vertical clearance `effY` and existing horizontal edge inset `edgeX`.
 * Uses exact circular chord encroachment scaled gently (+10%) for continuous squircle corners.
 */
function cornerHorizontalClearance(radius: number, effY: number, edgeX: number): number {
  if (radius <= 0 || effY >= radius) return 0;
  const dy = radius - effY;
  const chord = (radius - Math.sqrt(Math.max(0, radius * radius - dy * dy))) * 1.1;
  if (chord <= 2) return 0;
  return Math.max(0, Math.round(chord + 6 - edgeX));
}

function resolveEffectiveCornerRadii(input: CornerClearanceInput): DisplayCorners {
  const { cornerFit, tier, runtime, os, primaryPointer, fullscreen, insets, viewport } = input;
  if (cornerFit === "off") return ZERO_CORNERS;

  const vw = Math.max(1, viewport.w);
  const vh = Math.max(1, viewport.h);
  const aspect = Math.max(vw, vh) / Math.min(vw, vh);
  const isTallPhone = tier === "mobile" && aspect >= 1.85;
  const isTouchLike =
    primaryPointer === "coarse" || os === "ios" || os === "ipados" || os === "android" || runtime !== "browser";

  if (tier !== "mobile") {
    const isTabletLike =
      os === "ipados" ||
      os === "android" ||
      runtime === "capacitor-android" ||
      runtime === "capacitor-ios" ||
      (primaryPointer === "coarse" && (fullscreen || runtime === "pwa-standalone"));
    if (!isTabletLike) return ZERO_CORNERS;
    if (cornerFit === "standard") return uniformCorners(24);
    if (cornerFit === "large") return uniformCorners(36);
    if (input.nativeCorners) {
      return {
        topLeft: clampCornerPx(input.nativeCorners.topLeft),
        topRight: clampCornerPx(input.nativeCorners.topRight),
        bottomRight: clampCornerPx(input.nativeCorners.bottomRight),
        bottomLeft: clampCornerPx(input.nativeCorners.bottomLeft),
      };
    }
    return fullscreen || runtime === "capacitor-ios" || runtime === "capacitor-android" || runtime === "pwa-standalone"
      ? uniformCorners(20)
      : ZERO_CORNERS;
  }

  if (cornerFit === "standard" || cornerFit === "large") {
    return uniformCorners(CORNER_PRESET_RADIUS[cornerFit]);
  }

  // `auto` mode on mobile tier:
  // 1. Prefer authoritative hardware corners (Android 12+ RoundedCorner) when reported.
  if (input.nativeCorners) {
    return {
      topLeft: clampCornerPx(input.nativeCorners.topLeft),
      topRight: clampCornerPx(input.nativeCorners.topRight),
      bottomRight: clampCornerPx(input.nativeCorners.bottomRight),
      bottomLeft: clampCornerPx(input.nativeCorners.bottomLeft),
    };
  }

  // 2. H5 Fullscreen / Computer Immersive on mobile phone: status + nav bars vanish, exposing all 4 bezel corners.
  if (fullscreen && isTouchLike) {
    return uniformCorners(isTallPhone ? 46 : 24);
  }

  // 3. Capacitor iOS (no private Apple APIs): infer Face ID / Dynamic Island rounded chassis from public safe areas.
  if (runtime === "capacitor-ios") {
    if (isTallPhone || insets.bottom >= 20 || insets.top >= 44) {
      const dynamicIsland = insets.top >= 50 || insets.left >= 50 || insets.right >= 50;
      return uniformCorners(dynamicIsland ? 52 : 44);
    }
    return ZERO_CORNERS;
  }

  // 4. Capacitor Android (< API 31 fallback without native RoundedCorner): edge-to-edge tall phones expose all 4 corners.
  if (runtime === "capacitor-android") {
    return isTallPhone ? uniformCorners(42) : ZERO_CORNERS;
  }

  // 5. PWA standalone on tall modern phones:
  //    - iOS translucent status bar exposes top + bottom (merged via max() with real safe areas).
  //    - Android PWA leaves top under system status bar, while bottom reaches physical bezel when gesture hint is hidden.
  if (runtime === "pwa-standalone" && isTallPhone) {
    if (os === "ios") {
      const dynamicIsland = insets.top >= 50 || insets.left >= 50 || insets.right >= 50;
      return uniformCorners(dynamicIsland ? 52 : 44);
    }
    return { topLeft: 0, topRight: 0, bottomRight: 44, bottomLeft: 44 };
  }

  // 6. Regular mobile browser (non-fullscreen): browser chrome covers top; iOS Safari with bottom safe area reaches bottom corners.
  if (os === "ios" && insets.bottom >= 20) {
    return { topLeft: 0, topRight: 0, bottomRight: 44, bottomLeft: 44 };
  }

  return ZERO_CORNERS;
}

/** Pure geometry solver computing corner-safe floors, corner-band horizontal clearances, and floating concentric sheet metrics. */
export function resolveCornerClearance(input: CornerClearanceInput): CornerClearance {
  const radii = resolveEffectiveCornerRadii(input);
  const topR = Math.max(radii.topLeft, radii.topRight);
  const bottomR = Math.max(radii.bottomLeft, radii.bottomRight);
  // Continuous superellipse (squircle) diagonal safe floor (~0.34R; Android circular baseline is 0.293R).
  const topFloor = topR > 0 ? Math.round(topR * 0.34) : 0;
  const bottomFloor = bottomR > 0 ? Math.round(bottomR * 0.34) : 0;
  const effTop = Math.max(input.insets.top, topFloor);
  const effBottom = Math.max(input.insets.bottom, bottomFloor);

  const topLeftX = cornerHorizontalClearance(radii.topLeft, effTop, input.insets.left);
  const topRightX = cornerHorizontalClearance(radii.topRight, effTop, input.insets.right);
  const bottomRightX = cornerHorizontalClearance(radii.bottomRight, effBottom, input.insets.right);
  const bottomLeftX = cornerHorizontalClearance(radii.bottomLeft, effBottom, input.insets.left);

  let sheetFloat = 0;
  let sheetBottomRadius = 0;
  if (input.tier === "mobile" && input.cornerFit !== "off") {
    const isShortLandscape = input.viewport.h <= 500 && input.viewport.w >= 560;
    sheetFloat = isShortLandscape || input.viewport.w <= 360 ? 8 : 10;
    sheetBottomRadius = bottomR > 0 ? Math.max(28, Math.min(44, Math.round(bottomR - sheetFloat))) : 28;
  }

  return {
    radii,
    topFloor,
    bottomFloor,
    topLeftX,
    topRightX,
    bottomRightX,
    bottomLeftX,
    sheetFloat,
    sheetBottomRadius,
  };
}

let lastCornerSignature: string | null = null;

/** Writes resolved display corner clearances onto `:root` custom properties and dataset attributes. */
export function applyCornerClearance(clearance: CornerClearance, cornerFit: CornerFit): void {
  if (typeof document === "undefined") return;
  const r = document.documentElement;
  const sig = `${cornerFit}|${clearance.radii.topLeft},${clearance.radii.topRight},${clearance.radii.bottomRight},${clearance.radii.bottomLeft}|${clearance.topFloor},${clearance.bottomFloor}|${clearance.topLeftX},${clearance.topRightX},${clearance.bottomRightX},${clearance.bottomLeftX}|${clearance.sheetFloat},${clearance.sheetBottomRadius}`;
  if (sig === lastCornerSignature && r.dataset.cornerFit === cornerFit) return;
  lastCornerSignature = sig;
  r.dataset.cornerFit = cornerFit;
  if (clearance.sheetFloat > 0) r.dataset.sheetFloat = "on";
  else delete r.dataset.sheetFloat;
  r.style.setProperty("--screen-r-tl-raw", `${clearance.radii.topLeft}px`);
  r.style.setProperty("--screen-r-tr-raw", `${clearance.radii.topRight}px`);
  r.style.setProperty("--screen-r-br-raw", `${clearance.radii.bottomRight}px`);
  r.style.setProperty("--screen-r-bl-raw", `${clearance.radii.bottomLeft}px`);
  r.style.setProperty("--sat-corner-raw", `${clearance.topFloor}px`);
  r.style.setProperty("--sab-corner-raw", `${clearance.bottomFloor}px`);
  r.style.setProperty("--corner-tl-x-raw", `${clearance.topLeftX}px`);
  r.style.setProperty("--corner-tr-x-raw", `${clearance.topRightX}px`);
  r.style.setProperty("--corner-br-x-raw", `${clearance.bottomRightX}px`);
  r.style.setProperty("--corner-bl-x-raw", `${clearance.bottomLeftX}px`);
  r.style.setProperty("--sheet-float-raw", `${clearance.sheetFloat}px`);
  r.style.setProperty("--sheet-bottom-r-raw", `${clearance.sheetBottomRadius}px`);
}

/** Reads resolved CSS safe-area insets in CSS pixels (never falls back to 0 from unparsed `env(...)` custom props). */
export function readSafeAreaInsets(force = false): SafeAreaInsets {
  if (typeof document === "undefined") return { top: 0, right: 0, bottom: 0, left: 0 };
  attachInsetInvalidation();
  if (!force && !insetsDirty) return cachedInsets;

  const parsePx = (v: string | undefined) => {
    if (!v) return 0;
    const n = Number.parseFloat(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  const zoom = Number.parseFloat(document.documentElement.style.zoom) || 1;
  let top = nativeInsets.top / zoom;
  let right = nativeInsets.right / zoom;
  let bottom = nativeInsets.bottom / zoom;
  let left = nativeInsets.left / zoom;

  const probe = ensureProbe();
  if (probe) {
    const cs = getComputedStyle(probe);
    top = Math.max(top, parsePx(cs.paddingTop));
    right = Math.max(right, parsePx(cs.paddingRight));
    bottom = Math.max(bottom, parsePx(cs.paddingBottom));
    left = Math.max(left, parsePx(cs.paddingLeft));
  }

  // Fallback for tests or inline custom property overrides set directly on :root as concrete px (e.g. `--sat: 44px`).
  const rootStyle = getComputedStyle(document.documentElement);
  top = Math.max(top, parsePx(rootStyle.getPropertyValue("--sat")));
  right = Math.max(right, parsePx(rootStyle.getPropertyValue("--sar")));
  bottom = Math.max(bottom, parsePx(rootStyle.getPropertyValue("--sab")));
  left = Math.max(left, parsePx(rootStyle.getPropertyValue("--sal")));

  cachedInsets = { top, right, bottom, left };
  insetsDirty = false;
  return cachedInsets;
}

// ── Unified Haptics helper respecting user preference & reduced-motion ───────

export type HapticCue = "selection" | "light" | "medium" | "heavy" | "success" | "warning" | "error";

export function triggerHaptic(
  platform: Pick<WorkbenchPlatform, "haptics"> | null | undefined,
  ui: Pick<UiStore, "getState"> | null | undefined,
  cue: HapticCue,
): void {
  const haptics = platform?.haptics;
  if (!haptics) return;
  if (ui && ui.getState().prefs.hapticsEnabled === false) return;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  if (cue === "selection") {
    if (haptics.selection) haptics.selection();
    else haptics.impact("light");
    return;
  }
  if (cue === "light" || cue === "medium" || cue === "heavy") {
    haptics.impact(cue);
    return;
  }
  haptics.notify(cue);
}
