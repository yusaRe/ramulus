// Shared singleton subscriptions for resolved document theme/appearance and reduced-motion preference.
// Uses a single module-level MutationObserver and matchMedia listener via useSyncExternalStore,
// automatically disconnecting whenever the last subscriber unmounts.
import { useSyncExternalStore } from "react";

export interface ResolvedTheme {
  theme: string;
  appearance: "light" | "dark";
  customThemeRev: string;
}

const SERVER_THEME: ResolvedTheme = Object.freeze({ theme: "neutral", appearance: "light", customThemeRev: "" });

function readResolvedTheme(): ResolvedTheme {
  if (typeof document === "undefined") return SERVER_THEME;
  const root = document.documentElement;
  const theme = root.dataset.theme || "neutral";
  const raw = root.dataset.appearance;
  const appearance: "light" | "dark" =
    raw === "dark" || raw === "light"
      ? raw
      : globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches
        ? "dark"
        : "light";
  const customThemeRev = root.dataset.customTheme === "true" ? (root.dataset.customThemeRev ?? "1") : "";
  return { theme, appearance, customThemeRev };
}

let themeSnapshot: ResolvedTheme = readResolvedTheme();
const themeListeners = new Set<() => void>();
let themeObserver: MutationObserver | null = null;

function syncThemeSnapshot(): boolean {
  const next = readResolvedTheme();
  if (
    next.theme === themeSnapshot.theme &&
    next.appearance === themeSnapshot.appearance &&
    next.customThemeRev === themeSnapshot.customThemeRev
  ) {
    return false;
  }
  themeSnapshot = next;
  return true;
}

function getThemeSnapshot(): ResolvedTheme {
  syncThemeSnapshot();
  return themeSnapshot;
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (themeListeners.size === 1 && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    syncThemeSnapshot();
    themeObserver = new MutationObserver(() => {
      if (syncThemeSnapshot()) {
        for (const l of [...themeListeners]) l();
      }
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-appearance", "data-custom-theme", "data-custom-theme-rev"],
    });
  }
  return () => {
    themeListeners.delete(listener);
    if (themeListeners.size === 0 && themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  };
}

/** Reactively reads `data-theme` and resolved `data-appearance` via one shared MutationObserver. */
export function useResolvedTheme(): ResolvedTheme {
  return useSyncExternalStore(subscribeTheme, getThemeSnapshot, () => SERVER_THEME);
}

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
const motionListeners = new Set<() => void>();
let motionMql: MediaQueryList | null = null;
let motionHandler: (() => void) | null = null;

function readReducedMotion(): boolean {
  return motionMql?.matches ?? !!globalThis.matchMedia?.(REDUCED_MOTION_QUERY)?.matches;
}

function subscribeReducedMotion(listener: () => void): () => void {
  motionListeners.add(listener);
  if (motionListeners.size === 1 && typeof globalThis.matchMedia === "function") {
    motionMql = globalThis.matchMedia(REDUCED_MOTION_QUERY);
    motionHandler = () => {
      for (const l of [...motionListeners]) l();
    };
    motionMql.addEventListener?.("change", motionHandler);
  }
  return () => {
    motionListeners.delete(listener);
    if (motionListeners.size === 0 && motionMql && motionHandler) {
      motionMql.removeEventListener?.("change", motionHandler);
      motionMql = null;
      motionHandler = null;
    }
  };
}

const skipMotion = () => () => {};
const noReduction = () => false;

/** Reactively subscribes to `(prefers-reduced-motion: reduce)` via one shared MediaQueryList listener. */
export function usePrefersReducedMotion(active = true): boolean {
  return useSyncExternalStore(
    active ? subscribeReducedMotion : skipMotion,
    active ? readReducedMotion : noReduction,
    noReduction,
  );
}

const REDUCED_TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce)";

export function readReducedTransparency(): boolean {
  return (
    !!globalThis.matchMedia?.(REDUCED_TRANSPARENCY_QUERY)?.matches ||
    document.documentElement.dataset.nativeReducedTransparency === "true"
  );
}

function subscribeReducedTransparency(listener: () => void): () => void {
  const mq = globalThis.matchMedia?.(REDUCED_TRANSPARENCY_QUERY);
  mq?.addEventListener?.("change", listener);
  window.addEventListener("ramulus:reduced-transparency-change", listener);
  return () => {
    mq?.removeEventListener?.("change", listener);
    window.removeEventListener("ramulus:reduced-transparency-change", listener);
  };
}

/** Include the native accessibility bridge on WebViews without media query support. */
export function usePrefersReducedTransparency(): boolean {
  return useSyncExternalStore(subscribeReducedTransparency, readReducedTransparency, () => false);
}
