// Native Ramulus GenUI (`ramulus-genui`) design-system mirror, UI kit CSS,
// live zero-reload theme broadcaster, and nonce-authenticated interactive bridge.
//
// SECURITY INVARIANT:
// - Every GenUI iframe uses `sandbox="allow-scripts allow-forms"` (NEVER `allow-same-origin`,
//   NEVER `allow-top-navigation`, NEVER `allow-popups`).
// - Byte-0 CSP blocks all outbound network fetches & form submissions (`default-src 'none'; connect-src 'none'; form-action 'none'`).
// - Every bridge message is authenticated by both `ev.source === iframe.contentWindow` and a per-frame nonce.
import type { GenuiLib, GenuiSurfaceDocument } from "@ramulus/core";

import { ICON_PATHS } from "../../icon-paths.ts";
import { standaloneClipboardCopy } from "../../platform-io.ts";
import loadingDotsCss from "../../styles/loading-dots.css?raw";
import {
  defaultGlassForAppearance,
  GLASS_DARK_DEFAULT,
  GLASS_DEFAULT,
  resolveFollowedStageGlass,
} from "../../theme-chrome.ts";
import { attachMediaParts, followVideoProgress } from "../preview/media-playback.ts";
import { createVideoFullscreenRequest, exitFullscreen, fullscreenElement } from "../preview/video-fullscreen.ts";
import { bindVideoGestures } from "../preview/video-gestures.ts";
import { createVideoPreview } from "../preview/video-preview.ts";
import { transpileGenuiJsxScript } from "./react-sandbox.ts";

// Bound untrusted resize requests and runaway layouts while letting normal reports flow with the thread.
export const GENUI_MAX_INLINE_HEIGHT = 32_768;

export const GENUI_OFFLINE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; object-src 'none';";

/** Calibrated 6-hue harmonious chart palettes matching Ramulus's 6 curated palettes × light/dark appearances. */
const DEFAULT_CHART_PALETTE: { light: readonly string[]; dark: readonly string[] } = {
  light: ["#276952", "#2e5f94", "#a86122", "#5e4796", "#23787d", "#b24256"],
  dark: ["#77d19b", "#82b7f2", "#ebb36a", "#c0adf2", "#78d2d2", "#f0898d"],
};

const CHART_PALETTES: Record<string, { light: readonly string[]; dark: readonly string[] }> = {
  neutral: DEFAULT_CHART_PALETTE,
  ramulus: {
    light: ["#276952", "#2e5f94", "#a86122", "#5e4796", "#247c78", "#b24256"],
    dark: ["#84cfa8", "#82b7f2", "#ebb36a", "#c0adf2", "#7dc7cf", "#f0898d"],
  },
  paper: {
    light: ["#8b5328", "#276952", "#2e5f94", "#b24256", "#5e4796", "#247c78"],
    dark: ["#e2b77b", "#77d19b", "#82b7f2", "#f0898d", "#c0adf2", "#7dc7cf"],
  },
  rose: {
    light: ["#a13d56", "#276952", "#2e5f94", "#a86122", "#5e4796", "#247c78"],
    dark: ["#eaa5b6", "#77d19b", "#82b7f2", "#ebb36a", "#c0adf2", "#7dc7cf"],
  },
  iris: {
    light: ["#5e4796", "#276952", "#2e5f94", "#a86122", "#a13d56", "#247c78"],
    dark: ["#c0adf2", "#77d19b", "#82b7f2", "#ebb36a", "#eaa5b6", "#7dc7cf"],
  },
  slate: {
    light: ["#2e5c91", "#276952", "#a86122", "#5e4796", "#247c78", "#b24256"],
    dark: ["#93bef2", "#77d19b", "#ebb36a", "#c0adf2", "#78cec2", "#f0898d"],
  },
};

const MIRRORED_CSS_VARS = [
  // The fullscreen player lives in an isolated frame and cannot inherit shell insets.
  "--sat",
  "--sab",
  "--sat-eff",
  "--sar",
  "--sab-eff",
  "--sal",
  "--surface",
  "--raised",
  "--inset",
  "--sidebar",
  "--text",
  "--secondary",
  "--text-dim",
  "--muted",
  "--tertiary",
  "--link",
  "--border",
  "--hairline",
  "--hover",
  "--hover-strong",
  "--selection",
  "--selection-text",
  "--button",
  "--button-text",
  "--focus",
  "--focus-glow",
  "--focus-glow-err",
  "--brand-accent",
  "--surface-user-message",
  "--code-surface",
  "--code-fill",
  "--code-header-fill",
  "--control-fill",
  "--source-keyword",
  "--source-string",
  "--source-literal",
  "--source-type",
  "--source-comment",
  "--status-running",
  "--status-attention",
  "--status-accepted",
  "--status-ok",
  "--status-error",
  "--diff-added",
  "--diff-removed",
  "--diff-added-text",
  "--diff-removed-text",
  "--elevation-raised",
  "--elevation-overlay",
  "--elevation-sheet",
  "--tl",
  "--tl-curve",
  "--glass-surface",
  "--glass-surface-curve",
  "--glass-chrome",
  "--glass-sheen",
  "--glass-rail-well",
  "--glass-divider",
  "--glass-sheet",
  "--glass-pop",
  "--glass-bnav",
  "--glass-dialog",
  "--glass-composer",
  "--glass-sheen-pop",
  "--glass-sheen-sheet",
  "--glass-blur",
  "--glass-blur-sheet",
  "--glass-veil-blur",
  "--glass-tip-blur",
  "--glass-rim",
  "--glass-rim-bottom",
  "--glass-edge-glow",
  "--glass-highlight",
  "--glass-pill-rim",
  "--glass-border",
  "--glass-pill-bg",
  "--glass-pill-shadow",
  "--glass-lens-bg",
  "--glass-lens-shadow",
  "--stage-tl",
  "--stage-tl-curve",
  "--stage-card",
  "--stage-panel",
  "--stage-inset",
  "--stage-fill",
  "--stage-border",
  "--stage-shadow",
  "--stage-rim",
  "--stage-scale",
  "--scrollbar-thumb",
  "--scrollbar-thumb-hover",
  "--font-sans",
  "--font-prose",
  "--font-mono",
  "--text-scale",
  "--prose-size",
  "--prose-leading",
  "--mono-size",
  "--text-body",
  "--text-code",
  "--text-control",
  "--text-meta",
  "--text-caption",
  "--text-micro",
  "--text-title",
  "--text-heading",
  "--text-display",
  "--weight-regular",
  "--weight-medium",
  "--weight-semibold",
  "--weight-bold",
  "--radius-pill",
  "--radius-round",
  "--radius-mark",
  "--radius-nav",
  "--radius-control",
  "--radius-menu",
  "--radius-card",
  "--radius-dialog",
  "--motion-feedback",
  "--motion-surface",
  "--motion-overlay",
  "--motion-activity",
  "--ease-standard",
  "--ease-expo",
  "--ease-spring",
  "--press-scale-icon",
  "--press-scale-pill",
  "--press-scale-card",
  "--press-scale-row",
  "--press-wash",
  "--press-card-wash",
] as const;

export interface RamulusVisualSnapshot {
  palette: string;
  appearance: "light" | "dark";
  density: string;
  glass: string;
  glassSurface: number;
  themeTransition: string;
  tier: string;
  fontSmoothing: string;
  codeLigatures: string;
  locale: string;
  reducedMotion: boolean;
  reducedTransparency: boolean;
  tokens: Record<string, string>;
  chartColors: readonly string[];
}

const LIGHT_DEFAULTS: Record<string, string> = {
  "--surface": "#fcfcf9",
  "--raised": "#ffffff",
  "--inset": "#eef1eb",
  "--sidebar": "#f4f5f1",
  "--text": "#242a26",
  "--secondary": "#646d66",
  "--text-dim": "#646d66",
  "--muted": "#646d66",
  "--tertiary": "#7c857e",
  "--link": "#2f6b55",
  "--border": "#dce2db",
  "--hairline": "rgba(36,42,38,0.11)",
  "--hover": "rgba(36,42,38,0.06)",
  "--hover-strong": "rgba(36,42,38,0.09)",
  "--selection": "#e4efe8",
  "--selection-text": "#242a26",
  "--button": "#2f6b55",
  "--button-text": "#ffffff",
  "--focus": "#2f6b55",
  "--focus-glow": "0 0 0 3px rgba(47,107,85,0.18)",
  "--focus-glow-err": "0 0 0 3px rgba(163,61,61,0.18)",
  "--brand-accent": "#2f6b55",
  "--code-surface": "#eef1eb",
  "--code-fill": "color-mix(in srgb, var(--code-surface) calc(100% - var(--stage-tl-curve) * 38%), transparent)",
  "--control-fill": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 32%), transparent)",
  "--status-running": "#355e8a",
  "--status-attention": "#8a5318",
  "--status-accepted": "#286b45",
  "--status-ok": "#286b45",
  "--status-error": "#a33d3d",
  "--diff-added": "#e7f4e9",
  "--diff-removed": "#fbe9e7",
  "--diff-added-text": "#286b45",
  "--diff-removed-text": "#a33d3d",
  "--elevation-raised": "0 1px 3px rgba(22,35,43,0.05)",
  "--elevation-overlay": "0 2px 6px rgba(22,35,43,0.06), 0 14px 36px -4px rgba(22,35,43,0.10)",
  "--elevation-sheet": "0 -2px 8px rgba(22,35,43,0.055), 0 -14px 38px -6px rgba(22,35,43,0.14)",
  "--tl": String(GLASS_DEFAULT / 100),
  "--tl-curve": "calc(var(--tl) * (2 - var(--tl)))",
  "--glass-surface": String(GLASS_DEFAULT / 100),
  "--glass-surface-curve": "calc(var(--glass-surface) * (2 - var(--glass-surface)))",
  "--glass-chrome": "color-mix(in srgb, var(--sidebar) calc(100% - var(--tl-curve) * 100%), transparent)",
  "--glass-sheen": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 8%), transparent)",
  "--glass-rail-well": "transparent",
  "--glass-divider": "color-mix(in oklab, var(--border) calc(55% + var(--glass-surface-curve) * 20%), transparent)",
  "--glass-sheet": "color-mix(in srgb, var(--sidebar) calc(100% - var(--glass-surface-curve) * 18%), transparent)",
  "--glass-pop": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 24%), transparent)",
  "--glass-bnav": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 34%), transparent)",
  "--glass-dialog": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 14%), transparent)",
  "--glass-composer": "var(--raised)",
  "--glass-sheen-pop": "linear-gradient(transparent, transparent)",
  "--glass-sheen-sheet": "linear-gradient(transparent, transparent)",
  "--glass-blur": "blur(22px) saturate(1.36)",
  "--glass-blur-sheet": "blur(24px) saturate(1.28)",
  "--glass-veil-blur": "none",
  "--glass-tip-blur": "blur(14px) saturate(1.24)",
  "--glass-rim": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 80%), transparent)",
  "--glass-rim-bottom": "transparent",
  "--glass-edge-glow": "transparent",
  "--glass-highlight": "inset 0 1px 0 var(--glass-rim)",
  "--glass-pill-rim": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 60%), transparent)",
  "--glass-border": "color-mix(in oklab, var(--text) calc(7% + var(--glass-surface-curve) * 6%), var(--border))",
  "--glass-pill-bg": "var(--glass-pop)",
  "--glass-pill-shadow":
    "0 1px 3px color-mix(in srgb, #121c17 6%, transparent), 0 6px 18px -6px color-mix(in srgb, #121c17 14%, transparent), var(--glass-highlight)",
  "--glass-lens-bg":
    "linear-gradient(180deg, color-mix(in srgb, #ffffff 82%, var(--selection)) 0%, color-mix(in srgb, var(--selection) 64%, var(--raised)) 100%)",
  "--glass-lens-shadow":
    "0 1px 5px -1px color-mix(in srgb, #121c17 13%, transparent), inset 0 1px 0 color-mix(in srgb, #ffffff 90%, transparent), inset 0 0 0 1px color-mix(in oklab, var(--brand-accent) 16%, transparent)",
  "--stage-tl": String(resolveFollowedStageGlass(GLASS_DEFAULT, GLASS_DARK_DEFAULT, "light") / 100),
  "--stage-tl-curve": "calc(var(--stage-tl) * (2 - var(--stage-tl)))",
  "--stage-card": "color-mix(in srgb, var(--raised) calc(100% - var(--stage-tl-curve) * 46%), transparent)",
  "--stage-panel": "color-mix(in srgb, var(--surface) calc(100% - var(--stage-tl-curve) * 40%), transparent)",
  "--stage-fill": "var(--surface)",
  "--stage-border": "color-mix(in oklab, var(--border) 90%, transparent)",
  "--stage-shadow": "0 1px 2px #16232b0a, 0 8px 24px -6px #16232b12",
  "--stage-rim": "color-mix(in srgb, #ffffff 80%, transparent)",
  "--stage-scale": "1",
  "--scrollbar-thumb": "rgba(36,42,38,0.16)",
  "--scrollbar-thumb-hover": "rgba(36,42,38,0.3)",
};

const DARK_DEFAULTS: Record<string, string> = {
  "--surface": "#171d1a",
  "--raised": "#1f2723",
  "--inset": "#0f1411",
  "--sidebar": "#131815",
  "--text": "#e8efe9",
  "--secondary": "#9fb0a5",
  "--text-dim": "#8a9c91",
  "--muted": "#9fb0a5",
  "--tertiary": "#7c8d82",
  "--link": "#84cfa8",
  "--border": "#2b3630",
  "--hairline": "rgba(255,255,255,0.10)",
  "--hover": "rgba(255,255,255,0.06)",
  "--hover-strong": "rgba(255,255,255,0.10)",
  "--selection": "#243b30",
  "--selection-text": "#e8efe9",
  "--button": "#84cfa8",
  "--button-text": "#121815",
  "--focus": "#84cfa8",
  "--focus-glow": "0 0 0 3px rgba(132,207,168,0.22)",
  "--focus-glow-err": "0 0 0 3px rgba(240,137,141,0.22)",
  "--brand-accent": "#84cfa8",
  "--code-surface": "#111613",
  "--code-fill": "color-mix(in srgb, var(--code-surface) calc(100% - var(--stage-tl-curve) * 26%), transparent)",
  "--control-fill": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 24%), transparent)",
  "--status-running": "#82b7f2",
  "--status-attention": "#ebb36a",
  "--status-accepted": "#77d19b",
  "--status-ok": "#77d19b",
  "--status-error": "#f0898d",
  "--diff-added": "#182f22",
  "--diff-removed": "#381e22",
  "--diff-added-text": "#77d19b",
  "--diff-removed-text": "#f0898d",
  "--elevation-raised": "0 1px 3px rgba(0,0,0,0.28)",
  "--elevation-overlay": "0 2px 8px rgba(0,0,0,0.34), 0 16px 40px -4px rgba(0,0,0,0.48)",
  "--elevation-sheet": "0 -2px 10px rgba(0,0,0,0.28), 0 -16px 42px -6px rgba(0,0,0,0.54)",
  "--tl": String(GLASS_DARK_DEFAULT / 100),
  "--tl-curve": "calc(var(--tl) * (2 - var(--tl)))",
  "--glass-surface": String(GLASS_DARK_DEFAULT / 100),
  "--glass-surface-curve": "calc(var(--glass-surface) * (2 - var(--glass-surface)))",
  "--glass-chrome": "color-mix(in srgb, var(--sidebar) calc(100% - var(--tl-curve) * 100%), transparent)",
  "--glass-sheen": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 2.2%), transparent)",
  "--glass-rail-well": "transparent",
  "--glass-divider": "color-mix(in oklab, #ffffff calc(5.5% + var(--glass-surface-curve) * 3.5%), transparent)",
  "--glass-sheet": "color-mix(in srgb, var(--sidebar) calc(100% - var(--glass-surface-curve) * 14%), transparent)",
  "--glass-pop": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 20%), transparent)",
  "--glass-bnav": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 28%), transparent)",
  "--glass-dialog": "color-mix(in srgb, var(--raised) calc(100% - var(--glass-surface-curve) * 14%), transparent)",
  "--glass-composer": "var(--raised)",
  "--glass-sheen-pop": "linear-gradient(transparent, transparent)",
  "--glass-sheen-sheet": "linear-gradient(transparent, transparent)",
  "--glass-blur": "blur(22px) saturate(1.36)",
  "--glass-blur-sheet": "blur(24px) saturate(1.28)",
  "--glass-veil-blur": "none",
  "--glass-tip-blur": "blur(14px) saturate(1.24)",
  "--glass-rim": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 12%), transparent)",
  "--glass-rim-bottom": "transparent",
  "--glass-edge-glow": "transparent",
  "--glass-highlight": "inset 0 1px 0 var(--glass-rim)",
  "--glass-pill-rim": "color-mix(in srgb, #ffffff calc(var(--glass-surface-curve) * 9%), transparent)",
  "--glass-border": "color-mix(in oklab, #ffffff calc(6% + var(--glass-surface-curve) * 9%), var(--border))",
  "--glass-pill-bg": "var(--glass-pop)",
  "--glass-pill-shadow": "0 2px 6px #00000040, 0 8px 22px -6px #00000068, var(--glass-highlight)",
  "--glass-lens-bg":
    "linear-gradient(180deg, color-mix(in srgb, #ffffff 14%, var(--selection)) 0%, color-mix(in srgb, var(--selection) 78%, var(--raised)) 100%)",
  "--glass-lens-shadow":
    "0 2px 8px -2px #00000062, inset 0 1px 0 color-mix(in srgb, #ffffff 22%, transparent), inset 0 0 0 1px color-mix(in srgb, #ffffff 10%, transparent)",
  "--stage-tl": String(resolveFollowedStageGlass(GLASS_DEFAULT, GLASS_DARK_DEFAULT, "dark") / 100),
  "--stage-tl-curve": "calc(var(--stage-tl) * (2 - var(--stage-tl)))",
  "--stage-card": "color-mix(in srgb, var(--raised) calc(100% - var(--stage-tl-curve) * 36%), transparent)",
  "--stage-panel": "color-mix(in srgb, var(--surface) calc(100% - var(--stage-tl-curve) * 32%), transparent)",
  "--stage-fill": "var(--surface)",
  "--stage-border": "color-mix(in oklab, #ffffff 7%, var(--border))",
  "--stage-shadow": "0 1px 3px #00000040, 0 12px 32px -8px #00000066",
  "--stage-rim": "color-mix(in srgb, #ffffff 7%, transparent)",
  "--stage-scale": "1",
  "--scrollbar-thumb": "rgba(255,255,255,0.18)",
  "--scrollbar-thumb-hover": "rgba(255,255,255,0.34)",
};

const SHARED_DEFAULTS: Record<string, string> = {
  "--stage-inset": "color-mix(in srgb, var(--inset) calc(100% - var(--stage-tl-curve) * 76%), transparent)",
  "--code-header-fill": "color-mix(in srgb, var(--raised) calc(48% - var(--stage-tl-curve) * 32%), transparent)",
  "--font-sans":
    '-apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  "--font-prose":
    '-apple-system, BlinkMacSystemFont, system-ui, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
  "--font-mono":
    'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, "PingFang SC", "Microsoft YaHei", monospace',
  "--text-scale": "1",
  "--stage-scale": "1",
  "--prose-size": "15px",
  "--prose-leading": "1.6",
  "--mono-size": "13px",
  "--text-body": "14px",
  "--text-code": "13px",
  "--text-control": "14px",
  "--text-meta": "13px",
  "--text-caption": "12px",
  "--text-micro": "11px",
  "--text-title": "16px",
  "--text-heading": "19px",
  "--text-display": "24px",
  "--weight-regular": "400",
  "--weight-medium": "500",
  "--weight-semibold": "600",
  "--weight-bold": "700",
  "--radius-pill": "999px",
  "--radius-round": "50%",
  "--radius-mark": "8px",
  "--radius-nav": "12px",
  "--radius-control": "16px",
  "--radius-menu": "18px",
  "--radius-card": "22px",
  "--radius-dialog": "28px",
  "--motion-feedback": "120ms",
  "--motion-surface": "180ms",
  "--motion-activity": "1100ms",
  "--motion-overlay": "220ms",
  "--ease-standard": "cubic-bezier(0.2, 0, 0, 1)",
  "--ease-expo": "cubic-bezier(0.16, 1, 0.3, 1)",
  "--ease-spring": "cubic-bezier(0.22, 1.25, 0.36, 1)",
  "--press-scale-icon": "0.91",
  "--press-scale-pill": "0.96",
  "--press-scale-card": "0.985",
  "--press-scale-row": "0.994",
};

let cachedVisualSnapshotKey: string | null = null;
let cachedVisualSnapshot: RamulusVisualSnapshot | null = null;

/** Captures the active Ramulus theme, palette, typography, glass, motion, and chart tokens from `:root`. */
export function readRamulusVisualSnapshot(opts?: {
  appearance?: "light" | "dark";
  locale?: string;
}): RamulusVisualSnapshot {
  const root = typeof document !== "undefined" ? document.documentElement : null;
  const appearance: "light" | "dark" = opts?.appearance ?? (root?.dataset.appearance === "dark" ? "dark" : "light");
  const palette = root?.dataset.theme || "neutral";
  const density = root?.dataset.density || "standard";
  // The custom theme stylesheet can change without an inline style or palette change.
  const material = [
    root?.dataset.backdrop,
    root?.dataset.backdropActive,
    root?.hasAttribute("data-native-translucency"),
    root?.dataset.customTheme,
    root?.dataset.customThemeRev,
    root?.dataset.accentCustom,
  ].join("|");
  const stageGlass = root?.dataset.stageGlass || "on";
  const themeTransition = root?.dataset.themeTransition || "";
  const tier = root?.dataset.tier || "wide";
  const vhBand = root?.dataset.vhBand;
  const fontSmoothing = root?.dataset.fontSmoothing || "";
  const codeLigatures = root?.dataset.codeLigatures || "";
  const locale = opts?.locale || root?.lang || "zh-CN";
  const reducedMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;
  const reducedTransparency =
    root?.dataset.nativeReducedTransparency === "true" ||
    !!globalThis.matchMedia?.("(prefers-reduced-transparency: reduce)")?.matches;
  const surfaceGlass = reducedTransparency ? "off" : root?.dataset.glass || "on";
  const styleSig = root?.style?.cssText ?? "";
  const cacheKey = `${appearance}|${palette}|${density}|${surfaceGlass}|${stageGlass}|${material}|${themeTransition}|${tier}|${vhBand}|${fontSmoothing}|${codeLigatures}|${locale}|${reducedMotion ? 1 : 0}|${reducedTransparency ? 1 : 0}|${styleSig}`;
  if (cachedVisualSnapshot && cachedVisualSnapshotKey === cacheKey) {
    return cachedVisualSnapshot;
  }

  const baseDefaults = appearance === "dark" ? DARK_DEFAULTS : LIGHT_DEFAULTS;
  const computed = root && typeof getComputedStyle === "function" ? getComputedStyle(root) : null;
  const tokens: Record<string, string> = {};

  for (const name of MIRRORED_CSS_VARS) {
    const raw = computed?.getPropertyValue(name)?.trim();
    const val = raw || baseDefaults[name] || SHARED_DEFAULTS[name];
    if (val) tokens[name] = val;
  }

  // Before ThemeSync mounts there are no data flags yet. The fallback
  // tokens must still suppress blur for the default solid frame and stage.
  const glass = tokens["--glass-surface"] === "0" ? "off" : surfaceGlass;
  if (glass === "off") {
    tokens["--tl"] = "0";
    tokens["--tl-curve"] = "0";
    tokens["--glass-surface"] = "0";
    tokens["--glass-surface-curve"] = "0";
    tokens["--glass-blur"] = "none";
    tokens["--glass-blur-sheet"] = "none";
    tokens["--glass-veil-blur"] = "none";
    tokens["--glass-tip-blur"] = "none";
    tokens["--glass-pop"] = "var(--raised)";
    tokens["--glass-chrome"] = "var(--sidebar)";
    tokens["--glass-bnav"] = "var(--raised)";
    tokens["--glass-dialog"] = "var(--raised)";
    tokens["--glass-sheet"] = "var(--sidebar)";
    tokens["--glass-sheen-pop"] = "linear-gradient(transparent, transparent)";
    tokens["--glass-sheen-sheet"] = "linear-gradient(transparent, transparent)";
    tokens["--glass-pill-bg"] = "var(--raised)";
    tokens["--glass-pill-shadow"] = "var(--elevation-raised)";
    tokens["--glass-lens-bg"] = "var(--selection)";
    tokens["--glass-lens-shadow"] = "var(--elevation-raised)";
    tokens["--glass-border"] = "var(--border)";
    tokens["--glass-rim"] = "transparent";
    tokens["--glass-edge-glow"] = "transparent";
    tokens["--glass-highlight"] = "none";
    tokens["--control-fill"] = "var(--raised)";
  }

  if (stageGlass === "off" || reducedTransparency || tokens["--stage-tl"] === "0") {
    tokens["--stage-tl"] = "0";
    tokens["--stage-tl-curve"] = "0";
    tokens["--stage-card"] = "var(--raised)";
    tokens["--stage-panel"] = "var(--surface)";
    tokens["--stage-inset"] = "var(--inset)";
    tokens["--stage-fill"] = "var(--surface)";
    tokens["--glass-composer"] = "var(--raised)";
    tokens["--code-fill"] = "var(--code-surface)";
  }

  if (tier !== "mobile") {
    const rawStageScale = Number.parseFloat(tokens["--stage-scale"] ?? "1");
    const rawTextScale = Number.parseFloat(tokens["--text-scale"] ?? "1");
    if (Number.isFinite(rawStageScale) && rawStageScale !== 1 && Number.isFinite(rawTextScale)) {
      const combined = Math.round(rawTextScale * rawStageScale * 1000) / 1000;
      tokens["--text-scale"] = String(combined);
    }
  }

  const chartSet = CHART_PALETTES[palette] ?? DEFAULT_CHART_PALETTE;
  const chartColors = [...(appearance === "dark" ? chartSet.dark : chartSet.light)];
  if (root?.dataset.customTheme === "true" && tokens["--brand-accent"]) {
    chartColors[0] = tokens["--brand-accent"];
  }
  chartColors.forEach((color, i) => {
    tokens[`--chart-${i + 1}`] = color;
  });
  // Friendly `--rm-*` aliases alongside canonical Ramulus tokens so authors can use either naming cleanly.
  // The sandbox grows with its content. Use the outer shell height band to avoid a sizing loop.
  const shortMobile = tier === "mobile" && vhBand === "tight";
  tokens["--rm-media-max-height"] = shortMobile ? "240px" : vhBand === "tight" ? "400px" : "480px";
  tokens["--rm-media-layout"] = shortMobile ? "compact" : "auto";
  tokens["--rm-bg"] = "transparent";
  tokens["--rm-surface"] = tokens["--surface"] ?? "";
  tokens["--rm-raised"] = tokens["--raised"] ?? "";
  tokens["--rm-inset"] = tokens["--inset"] ?? "";
  tokens["--rm-text"] = tokens["--text"] ?? "";
  tokens["--rm-secondary"] = tokens["--secondary"] ?? "";
  tokens["--rm-border"] = tokens["--border"] ?? "";
  tokens["--rm-hairline"] = tokens["--hairline"] ?? "";
  tokens["--rm-accent"] = tokens["--brand-accent"] ?? "";
  tokens["--rm-accent-fg"] = tokens["--button-text"] ?? "";

  const rawGlassSurface = Number.parseFloat(tokens["--glass-surface"] ?? "");
  const glassSurface =
    glass === "off"
      ? 0
      : Number.isFinite(rawGlassSurface)
        ? Math.min(1, Math.max(0, rawGlassSurface))
        : defaultGlassForAppearance(appearance) / 100;

  const snapshot: RamulusVisualSnapshot = {
    palette,
    appearance,
    density,
    glass,
    glassSurface,
    themeTransition,
    tier,
    fontSmoothing,
    codeLigatures,
    locale,
    reducedMotion,
    reducedTransparency,
    tokens,
    chartColors,
  };
  cachedVisualSnapshotKey = cacheKey;
  cachedVisualSnapshot = snapshot;
  return snapshot;
}

type ThemeListener = (snapshot: RamulusVisualSnapshot) => void;

const themeListeners = new Set<ThemeListener>();
let rootObserver: MutationObserver | null = null;
let reducedMotionMql: MediaQueryList | null = null;
let reducedTransMql: MediaQueryList | null = null;
let notifyRaf = 0;

function broadcastThemeChange(): void {
  cachedVisualSnapshotKey = null;
  cachedVisualSnapshot = null;
  if (themeListeners.size === 0) return;
  if (notifyRaf) return;
  const flush = () => {
    notifyRaf = 0;
    const snap = readRamulusVisualSnapshot();
    for (const fn of themeListeners) {
      try {
        fn(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  };
  if (typeof requestAnimationFrame === "function") {
    notifyRaf = requestAnimationFrame(flush);
  } else {
    flush();
  }
}

function startThemeWatcher(): void {
  if (rootObserver || typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  rootObserver = new MutationObserver(() => broadcastThemeChange());
  rootObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      "data-theme",
      "data-appearance",
      "data-density",
      "data-glass",
      "data-stage-glass",
      "data-backdrop",
      "data-backdrop-active",
      "data-custom-theme",
      "data-custom-theme-rev",
      "data-accent-custom",
      "data-native-translucency",
      "data-native-reduced-transparency",
      "data-theme-transition",
      "data-tier",
      "data-vh-band",
      "data-font-smoothing",
      "data-code-ligatures",
      "style",
      "lang",
    ],
  });
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    reducedMotionMql = window.matchMedia("(prefers-reduced-motion: reduce)");
    reducedTransMql = window.matchMedia("(prefers-reduced-transparency: reduce)");
    reducedMotionMql.addEventListener?.("change", broadcastThemeChange);
    reducedTransMql.addEventListener?.("change", broadcastThemeChange);
  }
}

function stopThemeWatcherIfIdle(): void {
  if (themeListeners.size > 0) return;
  rootObserver?.disconnect();
  rootObserver = null;
  reducedMotionMql?.removeEventListener?.("change", broadcastThemeChange);
  reducedTransMql?.removeEventListener?.("change", broadcastThemeChange);
  reducedMotionMql = null;
  reducedTransMql = null;
}

/** Subscribes to live Ramulus palette, appearance, typography, density, glass, and viewport-tier changes. */
export function subscribeRamulusVisualTheme(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  startThemeWatcher();
  return () => {
    themeListeners.delete(listener);
    stopThemeWatcherIfIdle();
  };
}

/** Pushes an updated theme snapshot into a live sandboxed iframe without reloading it. */
export function postRamulusThemeToFrame(
  iframe: HTMLIFrameElement | null,
  nonce: string,
  snapshot: RamulusVisualSnapshot,
): void {
  try {
    iframe?.contentWindow?.postMessage(
      {
        __ramulusGenuiTheme: true,
        nonce,
        snapshot,
      },
      "*",
    );
  } catch {
    // Frame may still be mounting or torn down
  }
}

export function postGenuiMotion(iframe: HTMLIFrameElement | null, nonce: string, hidden: boolean): void {
  try {
    iframe?.contentWindow?.postMessage({ __ramulusGenuiMotion: true, nonce, hidden }, "*");
  } catch {
    // A staging frame can disappear during a stream cutover.
  }
}

function formatTokenCss(snapshot: RamulusVisualSnapshot): string {
  const decls = Object.entries(snapshot.tokens)
    .map(([k, v]) => `${k}:${v};`)
    .join("");
  return `:root{color-scheme:${snapshot.appearance};${decls}}`;
}

/**
 * Native Ramulus UI Kit injected at zero/low specificity so GenUI surfaces look and feel
 * indistinguishable from built-in Ramulus Workbench surfaces (DESIGN.md).
 */
const GENUI_NATIVE_KIT_CSS = `
:root[data-rm-motion-hidden],:root[data-rm-motion-hidden] *,
:root[data-rm-motion-hidden]::before,:root[data-rm-motion-hidden]::after,
:root[data-rm-motion-hidden] *::before,:root[data-rm-motion-hidden] *::after {
  animation-play-state:paused!important;
  will-change:auto!important;
}
:where(html){margin:0;padding:0;background:transparent;-webkit-text-size-adjust:100%;}
:where(body){
  margin:0;padding:2px;background:transparent;color:var(--text);
  font-family:var(--font-sans);font-size:var(--text-meta,13.5px);line-height:1.55;
  overflow-x:auto;max-width:100%;box-sizing:border-box;
  -webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;
}
:where(*,*::before,*::after){box-sizing:border-box;}
:where(h1,h2,h3,h4){margin:0;color:var(--text);font-weight:var(--weight-semibold,600);letter-spacing:-0.015em;text-wrap:balance;}
:where(p){margin:0;text-wrap:pretty;}
:where(a){color:var(--link);text-decoration:none;}
:where(a:hover){text-decoration:underline;text-underline-offset:3px;}
:where(button,input,select,textarea){font:inherit;color:inherit;}
:where(button){cursor:pointer;border:0;background:none;-webkit-user-select:none;user-select:none;}
:where(button,a,[role="button"],[role="tab"],[role="slider"]){-webkit-tap-highlight-color:transparent;}
:where(code,pre){font-family:var(--font-mono);}
:where(:not(pre) > code){
  font-size:0.87em;padding:1.5px 5.5px;border-radius:var(--radius-mark,7px);
  background:color-mix(in oklab,currentColor 8%,transparent);
  box-decoration-break:clone;-webkit-box-decoration-break:clone;
  overflow-wrap:break-word;
}
:where(code.is-code-break){overflow-wrap:anywhere;word-break:break-word;}
:where(input[type="checkbox"],input[type="radio"]){accent-color:var(--brand-accent);cursor:pointer;}
:where(ul,ol){margin:0;padding-left:1.35em;}
:where(li){line-height:1.58;color:var(--text);}
:where(li + li){margin-top:5px;}
:where(li > ul,li > ol){margin-top:5px;}
:where(li:has(> input[type="checkbox"])){list-style:none;margin-left:-1.35em;display:flex;align-items:flex-start;gap:8px;}
:where(li > input[type="checkbox"]){margin:4px 0 0;flex:none;}
:where(ul > li)::marker{color:var(--tertiary,var(--secondary));}
:where(ol > li)::marker{color:var(--secondary);font-variant-numeric:tabular-nums;font-weight:var(--weight-medium,500);font-size:0.92em;}
:where(dl){margin:0;display:grid;gap:8px;}
:where(dt){font-size:var(--text-caption,12px);font-weight:var(--weight-semibold,600);color:var(--secondary);}
:where(dd){margin:2px 0 0;color:var(--text);line-height:1.56;}
:where(hr){border:0;height:1px;background:var(--hairline);margin:12px 0;}
:where(blockquote){
  margin:0;padding:8px 13px;border-left:2.5px solid color-mix(in oklab,var(--brand-accent) 42%,var(--border));
  border-radius:0 var(--radius-nav,12px) var(--radius-nav,12px) 0;
  background:color-mix(in oklab,var(--text) 2.5%,transparent);color:var(--secondary);line-height:1.58;
}
:where(table:not(.rm-code-table):not(.rm-diff-table)){
  width:100%;border-collapse:collapse;margin:0;font-size:var(--text-meta,13px);line-height:1.56;
}
:where(table:not(.rm-code-table):not(.rm-diff-table) thead th){
  text-align:left;font-weight:var(--weight-semibold,600);color:var(--secondary);
  font-size:var(--text-caption,12px);letter-spacing:0.012em;line-height:1.35;
  padding:10px 14px;border-bottom:1px solid var(--border);
  background:var(--rm-table-head);
  white-space:nowrap;vertical-align:middle;
}
:where(table:not(.rm-code-table):not(.rm-diff-table) tbody th){
  text-align:left;font-weight:var(--weight-semibold,600);color:var(--secondary);
  font-size:var(--text-caption,12.5px);padding:11px 14px;border-bottom:1px solid var(--hairline);
  background:color-mix(in oklab,var(--text) 3%,transparent);vertical-align:top;
}
:where(table:not(.rm-code-table):not(.rm-diff-table) td){
  padding:11px 14px;border-bottom:1px solid var(--hairline);
  color:var(--text);vertical-align:top;overflow-wrap:break-word;
}
:where(table:not(.rm-code-table):not(.rm-diff-table) tbody tr:last-child :is(td,th)){border-bottom:0;}
:where(table:not(.rm-code-table):not(.rm-diff-table) tbody tr:nth-child(even)){background:color-mix(in oklab,var(--text) 1.7%,transparent);}
:where(table:not(.rm-code-table):not(.rm-diff-table) tfoot :is(td,th)){
  padding:10px 14px;border-top:1px solid var(--border);border-bottom:0;
  background:var(--rm-table-head);
  font-weight:var(--weight-semibold,600);font-variant-numeric:tabular-nums;color:var(--text);
}
:where(table:not(.rm-code-table):not(.rm-diff-table) caption){
  caption-side:top;text-align:left;padding:9px 14px 8px;
  font-size:var(--text-caption,12px);font-weight:var(--weight-semibold,600);color:var(--secondary);
  border-bottom:1px solid var(--hairline);
}
@media(hover:hover) and (pointer:fine){
  :where(table:not(.rm-code-table):not(.rm-diff-table) tbody tr:hover){background:var(--hover);}
}
:where(svg,canvas,img){max-width:100%;}
:where(*)::-webkit-scrollbar{width:8px;height:8px;}
:where(*)::-webkit-scrollbar-track{background:transparent;}
:where(*)::-webkit-scrollbar-thumb{background:var(--scrollbar-thumb);border-radius:999px;border:2px solid transparent;background-clip:content-box;}
:where(*)::-webkit-scrollbar-thumb:hover{background:var(--scrollbar-thumb-hover);border:2px solid transparent;background-clip:content-box;}
:root[data-font-smoothing="auto"] body{-webkit-font-smoothing:auto;}
:root[data-code-ligatures="off"] code,:root[data-code-ligatures="off"] pre{font-variant-ligatures:none;}
.num{font-variant-numeric:tabular-nums;}

/* A nested block needs only a tint over its card. Keep the palette colors
   themselves opaque for author CSS, charts and pinned content. */
:where(html){
  --rm-block-fill:var(--stage-panel,var(--surface));
  --rm-code-fill:var(--code-fill,var(--code-surface));
  --rm-table-head:color-mix(in oklab,var(--text) 4%,transparent);
}
:where(.rm-card){
  --rm-block-fill:var(--stage-inset,var(--inset));
  --rm-code-fill:color-mix(in srgb,var(--code-fill,var(--code-surface)) 60%,transparent);
}

/* Concentric Ramulus containers & 4-tier Liquid Glass architecture (DESIGN.md) */
/* Tier 2: Stage-adaptive reading sheet with zero blur and subtle top specular ridge */
.rm-card{
  background:var(--stage-card,var(--raised));
  border:1px solid var(--stage-border,var(--hairline));
  border-radius:var(--radius-card,22px);
  padding:16px;
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
  transition:border-color var(--motion-feedback,120ms) var(--ease-standard),background var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-card + .rm-card{margin-top:10px;}
.rm-subcard{
  background:var(--rm-block-fill);
  border:1px solid var(--hairline);
  border-radius:var(--radius-nav,12px);
  padding:12px 14px;
  transition:background var(--motion-feedback,120ms) var(--ease-standard),border-color var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-subcard[data-interactive="true"]{cursor:pointer;}
.rm-subcard[data-interactive="true"]:active{transform:scale(var(--press-scale-card,0.985));}
@media(hover:hover) and (pointer:fine){
  .rm-subcard[data-interactive="true"]:hover{background:var(--hover);border-color:var(--border);}
}

/* Tier 4 & Tier 3 Liquid Glass overlays (live-synced with Settings › Appearance translucency slider) */
.rm-glass{
  background:var(--glass-sheen-pop),var(--glass-pop);
  border:1px solid var(--glass-border);
  border-radius:var(--radius-menu,18px);
  padding:12px 14px;
  box-shadow:var(--elevation-overlay),var(--glass-highlight);
  -webkit-backdrop-filter:var(--glass-blur);
  backdrop-filter:var(--glass-blur);
  contain:layout style;
}
.rm-glass-pill{
  display:inline-flex;align-items:center;gap:6px;
  min-height:28px;padding:0 12px;
  border-radius:var(--radius-pill,999px);
  background:var(--glass-pill-bg);
  border:1px solid var(--glass-border);
  box-shadow:var(--glass-pill-shadow);
  -webkit-backdrop-filter:var(--glass-tip-blur);
  backdrop-filter:var(--glass-tip-blur);
  color:var(--text);font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);
  contain:layout style;
}
.rm-glass-sheet{
  background:var(--glass-sheen-sheet),var(--glass-sheet);
  border:1px solid var(--glass-border);
  border-radius:var(--radius-card,22px);
  padding:14px 16px;
  box-shadow:var(--elevation-overlay),var(--glass-highlight);
  -webkit-backdrop-filter:var(--glass-blur-sheet);
  backdrop-filter:var(--glass-blur-sheet);
  contain:layout style;
}

/* Framed stage for D3 / Three.js / interactive visuals where floating .rm-glass HUDs refract cleanly */
.rm-stage{
  position:relative;overflow:hidden;
  border-radius:var(--radius-control,16px);
  border:1px solid var(--hairline);
  background:
    radial-gradient(110% 85% at 14% 8%,color-mix(in oklab,var(--brand-accent) 11%,transparent),transparent 62%),
    radial-gradient(90% 80% at 88% 92%,color-mix(in oklab,var(--chart-2,var(--status-running)) 10%,transparent),transparent 58%),
    var(--rm-block-fill);
}

/* Layout helpers */
.rm-stack{display:flex;flex-direction:column;gap:12px;}
.rm-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px;}
.rm-between{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;}
.rm-grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(var(--rm-min,160px),100%),1fr));}
.rm-divider{height:1px;background:var(--hairline);border:0;margin:12px 0;}

/* Typography & KPIs */
.rm-eyebrow{font-size:var(--text-micro,11px);font-weight:var(--weight-semibold,600);letter-spacing:0.04em;text-transform:uppercase;color:var(--secondary);}
.rm-title{font-size:var(--text-title,16px);font-weight:var(--weight-semibold,600);color:var(--text);line-height:1.35;}
.rm-sub{font-size:var(--text-caption,12px);color:var(--secondary);line-height:1.45;}
.rm-muted{color:var(--secondary);}
.rm-kpi{display:flex;flex-direction:column;gap:4px;}
.rm-kpi-label{font-size:var(--text-caption,12px);color:var(--secondary);}
.rm-kpi-val{font-size:clamp(20px,2.4vw,26px);font-weight:var(--weight-semibold,600);color:var(--text);letter-spacing:-0.02em;line-height:1.15;font-variant-numeric:tabular-nums;}
.rm-kpi-delta{display:inline-flex;align-items:center;gap:4px;font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);font-variant-numeric:tabular-nums;}
.rm-kpi-delta.is-up{color:var(--status-accepted);}
.rm-kpi-delta.is-down{color:var(--status-error);}

/* Capsule buttons & chips matching Ramulus tactile physics */
.rm-btn{
  display:inline-flex;align-items:center;justify-content:center;gap:6px;
  min-height:32px;padding:0 14px;border-radius:var(--radius-pill,999px);
  border:1px solid var(--border);background:var(--control-fill,var(--raised));color:var(--text);
  font-size:var(--text-meta,13px);font-weight:var(--weight-medium,500);line-height:1;
  box-shadow:inset 0 1px 0 var(--stage-rim,transparent);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),border-color var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-btn.is-sm{min-height:26px;padding:0 11px;font-size:var(--text-caption,12px);}
.rm-btn.is-primary{background:var(--button);color:var(--button-text);border-color:transparent;box-shadow:none;}
.rm-btn.is-ghost{background:transparent;border-color:transparent;color:var(--secondary);box-shadow:none;}
.rm-btn:focus-visible{outline:none;box-shadow:var(--focus-glow);}
.rm-btn:active{transform:scale(var(--press-scale-pill,0.96));}
@media(hover:hover) and (pointer:fine){
  .rm-btn:hover{background:var(--hover);border-color:color-mix(in oklab,var(--border) 70%,var(--text));}
  .rm-btn.is-primary:hover{filter:brightness(1.06);background:var(--button);border-color:transparent;}
  .rm-btn.is-ghost:hover{background:var(--hover);color:var(--text);border-color:transparent;}
}

/* Segmented capsule control with Liquid Lens active indicator */
.rm-seg{
  display:inline-flex;align-items:center;gap:2px;padding:3px;
  border-radius:var(--radius-pill,999px);
  background:color-mix(in oklab,var(--text) 5%,transparent);
  border:1px solid var(--hairline);
}
.rm-seg > button{
  min-height:26px;padding:0 11px;border-radius:var(--radius-pill,999px);
  font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);color:var(--secondary);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-seg > button:active{transform:scale(var(--press-scale-pill,0.96));}
.rm-seg > button:focus-visible{outline:none;box-shadow:var(--focus-glow);}
.rm-seg > button[aria-pressed="true"],.rm-seg > button.is-active{
  background:var(--glass-lens-bg,var(--raised));color:var(--text);font-weight:var(--weight-semibold,600);
  box-shadow:var(--glass-lens-shadow,0 1px 2px color-mix(in oklab,var(--text) 10%,transparent));
}
@media(hover:hover) and (pointer:fine){
  .rm-seg > button:hover{color:var(--text);}
}

/* Tabs with Liquid Lens active pill */
.rm-tabs{display:flex;align-items:center;gap:4px;border-bottom:1px solid var(--hairline);padding-bottom:8px;flex-wrap:wrap;}
.rm-tab{
  min-height:28px;padding:0 12px;border-radius:var(--radius-pill,999px);
  font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);color:var(--secondary);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-tab:active{transform:scale(var(--press-scale-pill,0.96));}
.rm-tab[aria-selected="true"],.rm-tab.is-active{
  background:var(--glass-lens-bg,var(--selection));color:var(--text);
  box-shadow:var(--glass-lens-shadow,none);font-weight:var(--weight-semibold,600);
}
@media(hover:hover) and (pointer:fine){
  .rm-tab:hover{color:var(--text);background:var(--hover);}
  .rm-tab[aria-selected="true"]:hover,.rm-tab.is-active:hover{background:var(--glass-lens-bg,var(--selection));}
}

/* Badges, pills, interactive chips */
.rm-pill,.rm-badge{
  display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:0 9px;
  border-radius:var(--radius-pill,999px);font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);
  background:color-mix(in oklab,var(--text) 7%,transparent);color:var(--secondary);
  white-space:nowrap;flex-shrink:0;
}
.rm-badge.is-ok{background:color-mix(in oklab,var(--status-accepted) 15%,transparent);color:var(--status-accepted);}
.rm-badge.is-warn{background:color-mix(in oklab,var(--status-attention) 16%,transparent);color:var(--status-attention);}
.rm-badge.is-err{background:color-mix(in oklab,var(--status-error) 15%,transparent);color:var(--status-error);}
.rm-badge.is-info{background:color-mix(in oklab,var(--status-running) 15%,transparent);color:var(--status-running);}
.rm-badge.is-accent{background:color-mix(in oklab,var(--brand-accent) 15%,transparent);color:var(--brand-accent);}

.rm-chip{
  display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:0 11px;
  border-radius:var(--radius-pill,999px);border:1px solid color-mix(in oklab,var(--link) 24%,transparent);
  background:color-mix(in oklab,var(--link) 8%,var(--stage-inset));color:var(--link);
  font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),border-color var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-chip:active{transform:scale(var(--press-scale-pill,0.96));}
.rm-chip:focus-visible{outline:none;box-shadow:var(--focus-glow);}
@media(hover:hover) and (pointer:fine){
  .rm-chip:hover{background:color-mix(in oklab,var(--link) 15%,var(--stage-inset));border-color:color-mix(in oklab,var(--link) 42%,transparent);}
}

/* Inputs & sliders */
.rm-input,.rm-select{
  min-height:34px;padding:6px 12px;border-radius:var(--radius-pill,999px);
  border:1px solid var(--border);background:var(--control-fill,var(--inset));color:var(--text);
  font-size:var(--text-meta,13px);outline:none;
  transition:border-color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-input:focus,.rm-select:focus{border-color:var(--focus);box-shadow:var(--focus-glow);}
.rm-range{accent-color:var(--brand-accent);cursor:pointer;}

/* Progress bar */
.rm-progress{height:7px;width:100%;border-radius:999px;background:color-mix(in oklab,var(--text) 9%,transparent);overflow:hidden;}
.rm-progress > i{display:block;height:100%;border-radius:999px;background:var(--brand-accent);transition:width var(--motion-surface,180ms) var(--ease-expo);}

/* Tables (unified across .rm-table, .rm-table-wrap, and [data-rm-table]) */
.rm-table-wrap,.rm-tbl-shell{
  position:relative;overflow:hidden;
  border:1px solid var(--stage-border,var(--hairline));
  border-radius:var(--radius-control,16px);
  background:var(--stage-card,var(--raised));
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
}
.rm-table-wrap{overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;}
.rm-card :is(.rm-table-wrap,.rm-tbl-shell){
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-table,.rm-tbl-scroll > table{
  width:100%;border-collapse:collapse;margin:0;
  font-size:var(--text-meta,13px);line-height:1.56;
}
.rm-table caption,.rm-tbl-scroll > table caption{
  caption-side:top;text-align:left;padding:10px 16px 8px;
  font-size:var(--text-caption,12px);font-weight:var(--weight-semibold,600);color:var(--secondary);
  border-bottom:1px solid var(--hairline);
}
.rm-table thead th,.rm-tbl-scroll > table thead th{
  text-align:left;font-weight:var(--weight-semibold,600);color:var(--secondary);
  font-size:var(--text-caption,12px);letter-spacing:0.012em;line-height:1.35;
  padding:10px 14px;border-bottom:1px solid var(--border);
  background:var(--rm-table-head);
  white-space:nowrap;vertical-align:middle;
}
.rm-tbl-scroll.is-sticky-y > table{border-collapse:separate;border-spacing:0;}
.rm-tbl-scroll.is-sticky-y > table > thead{position:sticky;top:0;z-index:2;}
.rm-table tbody th,.rm-tbl-scroll > table tbody th{
  text-align:left;font-weight:var(--weight-semibold,600);color:var(--secondary);
  font-size:var(--text-caption,12.5px);line-height:1.5;
  padding:11px 14px;border-bottom:1px solid var(--hairline);
  background:color-mix(in oklab,var(--text) 3%,transparent);
  vertical-align:top;overflow-wrap:break-word;
}
.rm-table :is(thead,tbody,tfoot) tr > :is(th,td):first-child,.rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):first-child{padding-left:16px;}
.rm-table :is(thead,tbody,tfoot) tr > :is(th,td):last-child,.rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):last-child{padding-right:16px;}
.rm-table thead tr > th.is-sortable:is(:first-child,:last-child,th),.rm-tbl-scroll > table thead tr > th.is-sortable:is(:first-child,:last-child,th){padding:0;}
.rm-table thead th.is-sorted,.rm-tbl-scroll > table thead th.is-sorted{
  color:var(--text);
  background:color-mix(in oklab,var(--brand-accent) 7%,var(--rm-table-head));
}
.rm-table td,.rm-tbl-scroll > table td{
  padding:11px 14px;border-bottom:1px solid var(--hairline);
  color:var(--text);vertical-align:top;overflow-wrap:break-word;
}
.rm-table tbody tr:last-child :is(td,th),.rm-tbl-scroll > table tbody tr:last-child :is(td,th){border-bottom:0;}
.rm-table tfoot :is(td,th),.rm-tbl-scroll > table tfoot :is(td,th){
  padding:10px 14px;border-top:1px solid var(--border);border-bottom:0;
  background:var(--rm-table-head);
  font-weight:var(--weight-semibold,600);font-variant-numeric:tabular-nums;color:var(--text);vertical-align:top;
}
.rm-table tbody tr,.rm-tbl-scroll > table tbody tr{transition:background var(--motion-feedback,120ms) var(--ease-standard);}
.rm-table tbody tr:nth-child(even),.rm-tbl-scroll > table tbody tr:nth-child(even){background:color-mix(in oklab,var(--text) 1.7%,transparent);}
.rm-table td :is(strong,b),.rm-tbl-scroll > table td :is(strong,b){font-weight:var(--weight-semibold,600);color:var(--text);}
.rm-table :is(td,th) code,.rm-tbl-scroll > table :is(td,th) code{font-size:0.85em;overflow-wrap:break-word;}
.rm-table :is(td,th) code.is-code-break,.rm-tbl-scroll > table :is(td,th) code.is-code-break{overflow-wrap:anywhere;word-break:break-word;}
.rm-table.is-compact :is(thead,tbody,tfoot) :is(th,td),.rm-tbl-scroll > table.is-compact :is(thead,tbody,tfoot) :is(th,td){padding:8px 11px;}
.rm-table.is-compact thead tr > th.is-sortable:is(:first-child,:last-child,th),.rm-tbl-scroll > table.is-compact thead tr > th.is-sortable:is(:first-child,:last-child,th){padding:0;}
.rm-table :is(th,td).is-num,.rm-tbl-scroll > table :is(th,td).is-num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;}
.rm-table thead th.is-col-tight,.rm-tbl-scroll > table thead th.is-col-tight{min-width:72px;white-space:nowrap;}
.rm-table thead th.is-col-compact,.rm-tbl-scroll > table thead th.is-col-compact{min-width:86px;}
.rm-table thead th.is-col-lead,.rm-tbl-scroll > table thead th.is-col-lead{min-width:124px;}
.rm-table thead th.is-col-mid,.rm-tbl-scroll > table thead th.is-col-mid{min-width:146px;}
.rm-table thead th.is-col-prose,.rm-tbl-scroll > table thead th.is-col-prose{min-width:176px;}
@media(hover:hover) and (pointer:fine){
  .rm-table tbody tr:hover,.rm-tbl-scroll > table tbody tr:hover{background:var(--hover);}
}

/* Callouts */
.rm-callout{
  padding:11px 14px;border-radius:var(--radius-control,16px);font-size:var(--text-meta,13px);
  border:1px solid color-mix(in oklab,var(--status-running) 26%,transparent);
  background:color-mix(in oklab,var(--status-running) 8%,var(--rm-block-fill));
}
.rm-callout.is-tip{border-color:color-mix(in oklab,var(--status-accepted) 26%,transparent);background:color-mix(in oklab,var(--status-accepted) 8%,var(--rm-block-fill));}
.rm-callout.is-warn{border-color:color-mix(in oklab,var(--status-attention) 28%,transparent);background:color-mix(in oklab,var(--status-attention) 10%,var(--rm-block-fill));}
.rm-callout.is-err{border-color:color-mix(in oklab,var(--status-error) 30%,transparent);background:color-mix(in oklab,var(--status-error) 10%,var(--rm-block-fill));color:var(--status-error);}

/* Native Ramulus icons, KaTeX MathML, Marked Markdown & Host-bridged Mermaid */
.rm-ic{
  display:inline-flex;align-items:center;justify-content:center;
  width:15px;height:15px;flex:none;vertical-align:-0.16em;
  fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;
}
[data-rm-ic]{display:inline-flex;align-items:center;justify-content:center;vertical-align:-0.16em;flex:none;}
.rm-math{display:inline-block;vertical-align:middle;font-size:1.05em;color:var(--text);}
.rm-math-block{
  display:block;overflow-x:auto;text-align:center;
  padding:12px 16px;border-radius:var(--radius-nav,12px);
  background:var(--rm-block-fill);
  border:1px solid var(--hairline);font-size:1.1em;color:var(--text);
}
.rm-math math,.rm-math-block math{font-family:"STIX Two Math","Cambria Math","Apple Symbols",serif;color:inherit;}
.rm-md{font-size:var(--text-meta,13.5px);line-height:1.62;color:var(--text);}
.rm-md > :first-child{margin-top:0;}
.rm-md > :last-child{margin-bottom:0;}
.rm-md p{margin:0.5em 0;}
.rm-md h1,.rm-md h2,.rm-md h3,.rm-md h4{margin:0.85em 0 0.35em;font-weight:var(--weight-semibold,600);}
.rm-md ul,.rm-md ol{margin:0.5em 0;padding-left:1.35em;}
.rm-md li + li{margin-top:0.22em;}
.rm-md blockquote{
  margin:0.65em 0;padding:8px 12px;border-left:3px solid var(--brand-accent);
  border-radius:0 var(--radius-mark,8px) var(--radius-mark,8px) 0;
  background:color-mix(in oklab,var(--brand-accent) 7%,var(--rm-block-fill));color:var(--secondary);
}
.rm-md code{
  padding:1px 5px;border-radius:6px;font-size:0.9em;
  background:color-mix(in oklab,var(--text) 7%,transparent);
}
.rm-md pre{
  margin:0.65em 0;padding:10px 12px;overflow-x:auto;
  border-radius:var(--radius-nav,12px);border:1px solid var(--hairline);
  background:var(--rm-code-fill);
}
.rm-md pre code{padding:0;background:none;}
.rm-mermaid{
  display:grid;place-items:center;padding:14px;overflow-x:auto;min-height:72px;
  border-radius:var(--radius-control,16px);border:1px solid var(--hairline);
  background:var(--rm-block-fill);
}
.rm-mermaid svg{max-width:100%;height:auto;display:block;}
.rm-mermaid.is-zoomable svg{cursor:zoom-in;transition:opacity var(--motion-feedback,120ms) var(--ease-standard);}
.rm-mermaid.is-zoomable:hover svg{opacity:0.94;}
:where(img[data-rm-zoom],img[data-zoom],svg[data-rm-zoom],canvas[data-rm-zoom],.rm-zoomable){cursor:zoom-in;transition:opacity var(--motion-feedback,120ms) var(--ease-standard);}
:where(img[data-rm-zoom],img[data-zoom],svg[data-rm-zoom],canvas[data-rm-zoom],.rm-zoomable):hover{opacity:0.94;}
${loadingDotsCss}
:root[data-rm-reduced-motion] .loading-dots > span{animation:none;}

/* Host-bridged local/workspace images, Visual Showcase & Before/After Compare */
img[data-rm-img]{display:block;max-width:100%;transition:opacity var(--motion-surface,180ms) var(--ease-standard);}
/* Native broken-image glyphs can paint even on a source-less image
   with alt text. Only expose the image after it has loaded. */
img[data-rm-img]:not([data-rm-img-state]),
img[data-rm-img][data-rm-img-state="loading"]{
  min-height:120px;min-width:min(160px,100%);visibility:hidden;
}
img[data-rm-img][data-rm-img-state="error"]{display:none;}
@media(prefers-reduced-motion:reduce){
  img[data-rm-img]{transition:none;}
}
.rm-img-fallback{
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;
  min-height:96px;width:100%;padding:12px 14px;border-radius:var(--radius-nav,12px);
  border:1px dashed var(--border);background:var(--rm-block-fill);
  color:var(--secondary);font-size:var(--text-caption,12px);text-align:center;
}
.rm-img-fallback-msg{max-width:100%;overflow-wrap:anywhere;}
@media(pointer:coarse){
  .rm-img-fallback .rm-btn.is-sm{min-height:44px;}
}
.rm-sc-thumb-frame > .rm-img-fallback .rm-btn{display:none;}
@keyframes rmShimmer{0%{background-position:200% 0;}100%{background-position:-200% 0;}}

.rm-sc-root{display:flex;flex-direction:column;gap:12px;min-width:0;}
.rm-sc-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}
.rm-sc-filters{
  display:flex;align-items:center;gap:5px;min-width:0;flex:1 1 auto;
  overflow-x:auto;scrollbar-width:none;padding:1px;
}
.rm-sc-filters::-webkit-scrollbar{display:none;}
.rm-sc-filter{
  display:inline-flex;align-items:center;gap:5px;flex:none;
  min-height:28px;padding:0 11px;border-radius:var(--radius-pill,999px);
  border:1px solid var(--hairline);background:color-mix(in oklab,var(--text) 4%,transparent);
  color:var(--secondary);font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);white-space:nowrap;
  transition:background var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard),border-color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-sc-filter:active{transform:scale(var(--press-scale-pill,0.96));}
.rm-sc-filter:focus-visible{outline:none;box-shadow:var(--focus-glow);}
.rm-sc-filter[aria-pressed="true"]{
  background:var(--glass-lens-bg,var(--selection));color:var(--text);
  border-color:color-mix(in oklab,var(--brand-accent) 28%,var(--border));
  box-shadow:var(--glass-lens-shadow,none);font-weight:var(--weight-semibold,600);
}
.rm-sc-filter-cnt{opacity:0.68;font-size:var(--text-micro,11px);font-variant-numeric:tabular-nums;}
@media(hover:hover) and (pointer:fine){
  .rm-sc-filter:hover{color:var(--text);background:var(--hover);}
  .rm-sc-filter[aria-pressed="true"]:hover{background:var(--glass-lens-bg,var(--selection));}
}

.rm-sc-stage{
  position:relative;display:grid;place-items:center;
  width:100%;aspect-ratio:16/10;grid-template:minmax(0,1fr) / minmax(0,1fr);
  min-height:220px;max-height:460px;padding:12px;overflow:hidden;
  border-radius:var(--radius-control,16px);border:1px solid var(--hairline);
  background:radial-gradient(120% 90% at 50% 0%,color-mix(in oklab,var(--brand-accent) 6%,transparent),transparent),var(--rm-block-fill);
}
.rm-sc-stage-img{
  max-width:100%;max-height:100%;min-width:0;min-height:0;width:auto;height:auto;object-fit:contain;
  border-radius:var(--radius-nav,12px);box-shadow:var(--stage-shadow);
  border:1px solid color-mix(in oklab,var(--border) 65%,transparent);
}
.rm-sc-hud-tr{
  position:absolute;top:10px;right:10px;z-index:3;
  width:32px;height:32px;padding:0;display:inline-flex;align-items:center;justify-content:center;
  border-radius:var(--radius-round,50%);color:var(--text);
  background:var(--glass-pill-bg,color-mix(in srgb,var(--raised) 90%,transparent));
  border:1px solid var(--glass-border,var(--border));
  box-shadow:var(--glass-pill-shadow,var(--elevation-raised));
  -webkit-backdrop-filter:var(--glass-tip-blur,blur(12px));backdrop-filter:var(--glass-tip-blur,blur(12px));
  transition:transform 190ms var(--ease-spring),background var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-sc-hud-tr:active{transform:scale(var(--press-scale-icon,0.92));}
.rm-sc-hud-tr:focus-visible{outline:none;box-shadow:var(--focus-glow);}
.rm-sc-tags{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-bottom:2px;}
.rm-sc-tag-pill{
  display:inline-flex;align-items:center;gap:5px;
  min-height:20px;padding:0 8px;border-radius:var(--radius-pill,999px);
  background:color-mix(in oklab,var(--text) 6%,transparent);color:var(--secondary);
  font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);
}
.rm-sc-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--secondary);}
.rm-sc-dot.is-ok{background:var(--status-accepted);}
.rm-sc-dot.is-fixed{background:var(--brand-accent);}
.rm-sc-dot.is-warn{background:var(--status-attention);}
.rm-sc-dot.is-err{background:var(--status-error);}
.rm-sc-edge-nav{
  position:absolute;top:50%;transform:translateY(-50%);z-index:3;
  width:32px;height:32px;padding:0;display:inline-flex;align-items:center;justify-content:center;
  border-radius:var(--radius-round,50%);color:var(--text);opacity:0;
  background:var(--glass-pill-bg,color-mix(in srgb,var(--raised) 90%,transparent));
  border:1px solid var(--glass-border,var(--border));
  box-shadow:var(--glass-pill-shadow,var(--elevation-raised));
  -webkit-backdrop-filter:var(--glass-tip-blur,blur(12px));backdrop-filter:var(--glass-tip-blur,blur(12px));
  transition:opacity var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-sc-edge-nav.is-prev{left:10px;}
.rm-sc-edge-nav.is-next{right:10px;}
.rm-sc-edge-nav.is-prev svg{transform:rotate(180deg);}
.rm-sc-edge-nav:focus-visible{opacity:1;outline:none;box-shadow:var(--focus-glow);}
@media(hover:hover) and (pointer:fine){
  .rm-sc-stage:hover .rm-sc-edge-nav{opacity:1;}
  .rm-sc-hud-tr:hover,.rm-sc-edge-nav:hover{background:var(--hover-strong);}
}

.rm-sc-meta{
  display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
  padding:2px 2px 0;
}
.rm-sc-copy{flex:1 1 200px;min-width:0;display:flex;flex-direction:column;gap:2px;}
.rm-sc-cap{font-size:var(--text-meta,13.5px);font-weight:var(--weight-semibold,600);color:var(--text);line-height:1.35;}
.rm-sc-note{font-size:var(--text-caption,12px);color:var(--secondary);line-height:1.45;}
.rm-sc-acts{display:inline-flex;align-items:center;gap:6px;flex:none;margin-inline-start:auto;}
.rm-sc-pager{
  display:inline-flex;align-items:center;gap:2px;padding:2px;
  border-radius:var(--radius-pill,999px);border:1px solid var(--hairline);
  background:color-mix(in oklab,var(--text) 4%,transparent);
}
.rm-sc-pager > button{
  width:26px;height:26px;border-radius:var(--radius-round,50%);
  display:inline-flex;align-items:center;justify-content:center;color:var(--text);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-sc-pager > button:disabled{opacity:0.35;cursor:default;}
.rm-sc-pager > button:active:not(:disabled){transform:scale(var(--press-scale-icon,0.92));}
.rm-sc-pager > button.is-prev svg{transform:rotate(180deg);}
.rm-sc-count{padding:0 6px;font-size:var(--text-micro,11px);color:var(--secondary);font-variant-numeric:tabular-nums;white-space:nowrap;}
@media(hover:hover) and (pointer:fine){
  .rm-sc-pager > button:hover:not(:disabled){background:var(--hover);}
}

.rm-sc-strip{
  display:flex;align-items:stretch;gap:8px;overflow-x:auto;padding:2px 2px 4px;
  scroll-snap-type:x proximity;scrollbar-width:thin;
}
.rm-sc-thumb{
  position:relative;flex:none;width:116px;padding:4px;
  display:flex;flex-direction:column;gap:4px;text-align:left;
  border-radius:var(--radius-nav,12px);border:1.5px solid var(--hairline);
  background:var(--rm-block-fill);scroll-snap-align:start;
  transition:border-color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),background var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-sc-thumb:active{transform:scale(var(--press-scale-card,0.98));}
.rm-sc-thumb:focus-visible{outline:none;box-shadow:var(--focus-glow);}
.rm-sc-thumb[aria-current="true"]{
  border-color:var(--brand-accent);background:var(--control-fill);
  box-shadow:0 0 0 2px color-mix(in oklab,var(--brand-accent) 18%,transparent);
}
.rm-sc-thumb-frame{
  position:relative;width:100%;aspect-ratio:16 / 10;overflow:hidden;
  border-radius:var(--radius-mark,8px);background:var(--stage-inset);
  display:grid;place-items:center;
}
/* Keep intrinsic image sizes out of the grid tracks, including tall screenshots
   and source-less placeholders while the Host is still reading the file. */
:is(.rm-sc-thumb-frame,.rm-shot-frame) > img{
  position:absolute;inset:0;width:100%;height:100%;min-width:0;min-height:0;object-fit:contain;display:block;
}
:is(.rm-sc-thumb-frame,.rm-shot-frame) > img[data-rm-img][data-rm-img-state="loading"]{
  min-height:0;min-width:0;
}
:is(.rm-sc-stage,.rm-sc-thumb-frame,.rm-shot-frame,.rm-cmp-stage,.rm-cmp-pane):has(> img[data-rm-img-state="loading"])::before{
  content:"";position:absolute;inset:0;
  background:linear-gradient(105deg,transparent 25%,var(--hover) 50%,transparent 75%);background-size:200% 100%;
  animation:rmShimmer var(--motion-activity) var(--ease-standard) infinite;
}
@media(prefers-reduced-motion:reduce){
  :is(.rm-sc-stage,.rm-sc-thumb-frame,.rm-shot-frame,.rm-cmp-stage,.rm-cmp-pane):has(> img[data-rm-img-state="loading"])::before{animation:none;}
}
.rm-sc-thumb-frame > .rm-img-fallback{min-height:100%;height:100%;padding:4px 6px;border-radius:inherit;font-size:10px;line-height:1.25;}
.rm-sc-thumb-lbl{
  font-size:var(--text-micro,11px);color:var(--secondary);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 2px;
}
.rm-sc-thumb[aria-current="true"] .rm-sc-thumb-lbl{color:var(--text);font-weight:var(--weight-medium,500);}
.rm-sc-thumb-dot{position:absolute;top:5px;right:5px;width:7px;height:7px;border-radius:50%;box-shadow:0 0 0 1.5px var(--surface);}
@media(hover:hover) and (pointer:fine){
  .rm-sc-thumb:hover{border-color:color-mix(in oklab,var(--brand-accent) 42%,var(--border));background:var(--control-fill);}
}

/* Compact Visual Screenshot Grid (standalone or Showcase Grid toggle) */
.rm-shot-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(220px,100%),1fr));gap:10px;}
.rm-shot-card{
  display:flex;flex-direction:column;gap:7px;padding:8px;min-width:0;
  border-radius:var(--radius-control,16px);border:1px solid var(--hairline);
  background:var(--rm-block-fill);
  transition:border-color var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-shot-frame{
  position:relative;aspect-ratio:16 / 10;width:100%;overflow:hidden;
  border-radius:var(--radius-nav,12px);border:1px solid color-mix(in oklab,var(--hairline) 80%,transparent);
  background:var(--stage-inset);
  display:grid;place-items:center;
}
.rm-shot-frame > .rm-img-fallback{position:absolute;inset:0;min-height:0;overflow:auto;border-radius:inherit;}
.rm-shot-frame:has(> .rm-img-fallback) > .rm-shot-tag{display:none;}
.rm-shot-tag{
  position:absolute;top:6px;left:6px;z-index:2;max-width:calc(100% - 12px);
  padding:2px 8px;font-size:10.5px;font-weight:var(--weight-medium,500);color:var(--text);
  background:var(--glass-pill-bg,color-mix(in srgb,var(--raised) 90%,transparent));
  border:1px solid var(--glass-border,var(--border));
  box-shadow:var(--glass-pill-shadow,var(--elevation-raised));
  -webkit-backdrop-filter:var(--glass-tip-blur,blur(12px));backdrop-filter:var(--glass-tip-blur,blur(12px));
  display:inline-flex;align-items:center;gap:5px;pointer-events:none;
}
.rm-shot-body{display:flex;flex-direction:column;gap:3px;padding:0 2px;min-width:0;}
.rm-shot-cap{font-size:var(--text-caption,12px);font-weight:var(--weight-semibold,600);color:var(--text);line-height:1.35;}
.rm-shot-note{font-size:var(--text-micro,11px);color:var(--secondary);line-height:1.4;}
.rm-shot-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:auto;padding-top:2px;}
@media(hover:hover) and (pointer:fine){
  .rm-shot-card:hover{border-color:color-mix(in oklab,var(--brand-accent) 34%,var(--border));box-shadow:var(--elevation-raised);}
}

/* Interactive Before / After Visual Compare */
.rm-cmp-wrap{display:flex;flex-direction:column;gap:8px;width:100%;min-width:0;}
.rm-cmp-stage{
  position:relative;width:100%;aspect-ratio:16/10;min-height:180px;max-height:434px;overflow:hidden;user-select:none;
  grid-template:minmax(0,1fr) / minmax(0,1fr);
  border-radius:var(--radius-nav,12px);border:1px solid var(--hairline);
  background:var(--inset);display:grid;place-items:center;
}
.rm-cmp-after{display:block;max-width:100%;max-height:100%;min-height:0;min-width:0;width:auto;height:auto;object-fit:contain;}
.rm-cmp-before-layer{
  position:absolute;inset:0;display:grid;grid-template:minmax(0,1fr) / minmax(0,1fr);place-items:center;pointer-events:none;
  clip-path:inset(0 calc(100% - var(--rm-pos,50%)) 0 0);
}
.rm-cmp-before-layer > img{max-width:100%;max-height:100%;min-height:0;min-width:0;width:auto;height:auto;object-fit:contain;display:block;}
.rm-cmp-line{
  position:absolute;top:0;bottom:0;left:var(--rm-pos,50%);transform:translateX(-50%);z-index:4;
  width:32px;cursor:ew-resize;touch-action:none;display:grid;place-items:center;
}
.rm-cmp-line::before{
  content:"";position:absolute;top:0;bottom:0;left:50%;width:1.5px;transform:translateX(-50%);
  background:color-mix(in srgb,#ffffff 86%,var(--brand-accent));
  box-shadow:0 0 6px rgba(0,0,0,0.35);
}
.rm-cmp-knob{
  position:relative;z-index:1;width:30px;height:30px;padding:0;border-radius:50%;
  display:inline-flex;align-items:center;justify-content:center;gap:1px;color:var(--text);
  background:var(--glass-pill-bg,color-mix(in srgb,var(--raised) 92%,transparent));
  border:1px solid var(--glass-border,var(--border));
  box-shadow:var(--glass-pill-shadow,var(--elevation-overlay));
  -webkit-backdrop-filter:var(--glass-tip-blur,blur(12px));backdrop-filter:var(--glass-tip-blur,blur(12px));
}
.rm-cmp-line:focus-visible .rm-cmp-knob{box-shadow:var(--focus-glow);}
.rm-cmp-lbl{
  position:absolute;top:10px;z-index:3;padding:3px 9px;
  font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);color:var(--text);
  background:var(--glass-pill-bg,color-mix(in srgb,var(--raised) 90%,transparent));
  border:1px solid var(--glass-border,var(--border));
  box-shadow:var(--glass-pill-shadow,var(--elevation-raised));
  -webkit-backdrop-filter:var(--glass-tip-blur,blur(12px));backdrop-filter:var(--glass-tip-blur,blur(12px));
  pointer-events:none;
}
.rm-cmp-lbl.is-before{left:10px;}
.rm-cmp-lbl.is-after{right:10px;}
.rm-cmp-split{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:8px;}
.rm-cmp-pane{
  position:relative;border-radius:var(--radius-nav,12px);overflow:hidden;
  border:1px solid var(--hairline);background:var(--rm-block-fill);padding:8px;
  display:flex;flex-direction:column;gap:6px;align-items:center;
}
.rm-cmp-pane > :is(img,.rm-img-fallback){width:100%;aspect-ratio:4/3;max-height:360px;object-fit:contain;border-radius:var(--radius-mark,8px);}
.rm-cmp-bar{display:flex;align-items:center;justify-content:flex-end;gap:6px;}

/* Suppress raw browser <details> black triangles inside GenUI */
:where(summary){list-style:none;}
:where(summary)::-webkit-details-marker{display:none;}
:where(details > summary){
  display:flex;align-items:center;gap:7px;cursor:pointer;user-select:none;
  font-weight:var(--weight-medium,500);color:var(--text);
}
:where(details > summary)::before{
  content:"";width:6px;height:6px;flex:none;
  border-right:1.6px solid currentColor;border-bottom:1.6px solid currentColor;
  transform:rotate(-45deg);opacity:0.7;
  transition:transform var(--motion-feedback,140ms) var(--ease-standard);
}
:where(details[open] > summary)::before{transform:rotate(45deg);}

/* Declarative Disclosure / Accordion ([data-rm-disclosure]) */
.rm-disc-card{
  border-radius:var(--radius-control,16px);border:1px solid var(--stage-border,var(--hairline));
  background:var(--stage-card,var(--raised));overflow:hidden;
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
}
.rm-card .rm-disc-card{
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-disc-group{
  display:flex;flex-direction:column;overflow:hidden;
  border-radius:var(--radius-control,16px);border:1px solid var(--stage-border,var(--hairline));
  background:var(--stage-card,var(--raised));
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
}
.rm-card .rm-disc-group{
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-disc-group > .rm-disc-card{
  border:0;border-radius:0;background:transparent;box-shadow:none;
  border-bottom:1px solid var(--hairline);
}
.rm-disc-group > .rm-disc-card:last-child{border-bottom:0;}
.rm-disc-btn{
  width:100%;min-height:40px;display:flex;align-items:center;justify-content:space-between;gap:10px;
  padding:10px 14px;text-align:left;background:transparent;color:var(--text);
  font-size:var(--text-meta,13.5px);font-weight:var(--weight-medium,500);line-height:1.4;
  transition:background var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-disc-card.is-open > .rm-disc-btn{background:color-mix(in oklab,var(--inset) 42%,transparent);}
@media(hover:hover) and (pointer:fine){
  .rm-disc-btn:hover{background:var(--hover);}
}
.rm-disc-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px color-mix(in oklab,var(--brand-accent) 45%,transparent);}
.rm-disc-lead{display:flex;align-items:center;gap:8px;min-width:0;flex:1;}
.rm-disc-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.rm-disc-meta{
  font-size:var(--text-micro,11px);color:var(--secondary);white-space:nowrap;flex:none;
  padding:1px 8px;border-radius:var(--radius-pill,999px);
  background:color-mix(in oklab,var(--text) 6%,transparent);font-variant-numeric:tabular-nums;
}
.rm-disc-chev{
  display:inline-flex;align-items:center;justify-content:center;color:var(--secondary);flex:none;
  transition:transform var(--motion-feedback,160ms) var(--ease-standard),color var(--motion-feedback,160ms) var(--ease-standard);
}
.rm-disc-card.is-open > .rm-disc-btn .rm-disc-chev{transform:rotate(90deg);color:var(--text);}
.rm-disc-body{padding:12px 15px 13px;border-top:1px solid var(--hairline);}
.rm-disc-body[hidden]{display:none;}

/* Declarative Code & Diff Cards ([data-rm-code], [data-rm-diff]) */
.rm-code-card,.rm-diff-card{
  border-radius:var(--radius-control,16px);border:1px solid var(--hairline);
  background:var(--rm-code-fill);overflow:hidden;display:flex;flex-direction:column;
}
.rm-code-head,.rm-diff-head{
  display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;
  padding:8px 12px;border-bottom:1px solid var(--hairline);background:var(--code-header-fill);
}
.rm-code-head-l,.rm-diff-head-l{display:flex;align-items:center;gap:7px;min-width:0;flex:1;}
.rm-code-file,.rm-diff-file{
  font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:var(--text-caption,12px);font-weight:var(--weight-medium,500);color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.rm-code-file.is-link,.rm-diff-file.is-link{cursor:pointer;text-decoration:underline;text-decoration-color:color-mix(in oklab,var(--brand-accent) 45%,transparent);text-underline-offset:2px;}
.rm-code-file.is-link:hover,.rm-diff-file.is-link:hover{color:var(--brand-accent);}
.rm-code-acts,.rm-diff-acts{display:flex;align-items:center;gap:6px;flex:none;}
.rm-code-scroll,.rm-diff-scroll{overflow:auto;max-height:420px;padding-block:8px;}
.rm-code-table,.rm-diff-table{
  width:100%;border-collapse:collapse;margin:0;
  font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  font-size:var(--text-code,13px);line-height:1.58;tab-size:2;
}
.rm-code-table td,.rm-diff-table td{padding:0 10px;border:none;vertical-align:top;}
.rm-code-ln,.rm-diff-ln{
  width:1%;white-space:nowrap;text-align:right;user-select:none;
  color:var(--text-dim,var(--secondary));padding:0 8px 0 12px !important;
  font-variant-numeric:tabular-nums;border-right:1px solid color-mix(in oklab,var(--hairline) 70%,transparent) !important;
}
.rm-code-src,.rm-diff-src{white-space:pre;color:var(--text);}
.rm-tok-cm{color:var(--source-comment,var(--secondary));font-style:italic;}
.rm-tok-str{color:var(--source-string,var(--status-ok));}
.rm-tok-kw{color:var(--source-keyword,var(--brand-accent));}
.rm-tok-num{color:var(--source-literal,var(--status-attention));}
.rm-tok-ty{color:var(--source-type,var(--chart-2));}
.rm-diff-sign{width:18px;text-align:center;user-select:none;padding:0 4px !important;font-weight:600;}
.rm-diff-row.is-add{background:color-mix(in oklab,var(--status-ok,#276952) 13%,transparent);}
.rm-diff-row.is-add .rm-diff-sign{color:var(--status-ok,#276952);}
.rm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;}
.rm-diff-row.is-del{background:color-mix(in oklab,var(--status-error,#a33d3d) 13%,transparent);}
.rm-diff-row.is-del .rm-diff-sign{color:var(--status-error,#a33d3d);}
.rm-diff-row.is-hunk{background:color-mix(in oklab,var(--brand-accent) 9%,transparent);color:var(--secondary);}
.rm-diff-row.is-hunk td{padding-top:3px !important;padding-bottom:3px !important;font-size:11.5px;}
.rm-diff-stat-add{color:var(--status-ok,#276952);font-weight:600;font-variant-numeric:tabular-nums;font-size:11.5px;}
.rm-diff-stat-del{color:var(--status-error,#a33d3d);font-weight:600;font-variant-numeric:tabular-nums;font-size:11.5px;}

/* Smart Searchable / Sortable Table ([data-rm-table]) */
.rm-tbl-wrap{display:flex;flex-direction:column;gap:8px;min-width:0;}
.rm-tbl-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;}
.rm-tbl-bar[hidden]{display:none;}
.rm-tbl-title{font-size:var(--text-meta,13.5px);font-weight:var(--weight-semibold,600);color:var(--text);}
.rm-tbl-bar-r{display:inline-flex;align-items:center;gap:6px;flex:0 1 auto;justify-content:flex-end;flex-wrap:wrap;min-width:0;margin-inline-start:auto;}
.rm-tbl-search-box{position:relative;display:inline-flex;align-items:center;flex:1 1 168px;max-width:300px;min-width:130px;}
.rm-tbl-search-ic{position:absolute;left:11px;color:var(--secondary);pointer-events:none;display:inline-flex;}
.rm-tbl-search{
  width:100%;height:32px;padding:0 12px 0 32px;border-radius:var(--radius-pill,999px);
  border:1px solid var(--border);background:var(--control-fill,var(--inset));color:var(--text);font-size:12.5px;
  transition:border-color var(--motion-feedback,120ms) var(--ease-standard),background var(--motion-feedback,120ms) var(--ease-standard),box-shadow var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-tbl-search:focus{outline:none;border-color:var(--focus);background:var(--stage-panel,var(--surface));box-shadow:var(--focus-glow);}
.rm-tbl-count{
  display:inline-flex;align-items:center;min-height:24px;padding:0 9px;border-radius:var(--radius-pill,999px);
  background:color-mix(in oklab,var(--text) 6%,transparent);white-space:nowrap;
  font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);color:var(--secondary);font-variant-numeric:tabular-nums;
}
.rm-tbl-copy-btn{min-height:26px;padding:0 9px;font-size:var(--text-micro,11.5px);}
.rm-tbl-view-seg[hidden]{display:none;}
.rm-tbl-view-seg{padding:2px;}
.rm-tbl-view-seg > button{min-height:24px;padding:0 9px;font-size:var(--text-micro,11.5px);}
.rm-tbl-scroll{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch;overscroll-behavior-x:contain;background:transparent;}
.rm-tbl-scroll.is-sticky-y{overflow-y:auto;}
.rm-tbl-shell.is-scroll-l > .rm-tbl-scroll{--rm-fade-left:30px;}
.rm-tbl-shell.is-scroll-r > .rm-tbl-scroll{--rm-fade-right:30px;}
.rm-tbl-shell:is(.is-scroll-l,.is-scroll-r) > .rm-tbl-scroll{
  --rm-edge-mask:linear-gradient(to right,transparent,#000 var(--rm-fade-left,0px),#000 calc(100% - var(--rm-fade-right,0px)),transparent);
  -webkit-mask-image:var(--rm-edge-mask);
  mask-image:var(--rm-edge-mask);
}
.rm-tbl-sort-btn{
  display:flex;align-items:center;justify-content:flex-start;gap:5px;width:100%;min-height:38px;
  padding:9px 14px;background:transparent;color:inherit;font:inherit;letter-spacing:inherit;
  text-align:inherit;cursor:pointer;white-space:nowrap;
  transition:background var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-tbl-scroll > table thead th:first-child > .rm-tbl-sort-btn{padding-left:16px;}
.rm-tbl-scroll > table thead th:last-child > .rm-tbl-sort-btn{padding-right:16px;}
.rm-tbl-scroll > table thead th.is-num > .rm-tbl-sort-btn{justify-content:flex-end;}
.rm-tbl-sort-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px color-mix(in oklab,var(--focus) 55%,transparent);}
.rm-tbl-sort-ic{
  display:inline-flex;align-items:center;justify-content:center;flex:none;opacity:0.42;
  transition:opacity var(--motion-feedback,140ms) var(--ease-standard);
}
.rm-tbl-sort-ic .rm-sort-up,.rm-tbl-sort-ic .rm-sort-down{
  transition:opacity var(--motion-feedback,140ms) var(--ease-standard),stroke var(--motion-feedback,140ms) var(--ease-standard);
}
.rm-tbl-sort-btn[data-sort="asc"] .rm-tbl-sort-ic,.rm-tbl-sort-btn[data-sort="desc"] .rm-tbl-sort-ic{opacity:1;}
.rm-tbl-sort-btn[data-sort="asc"] .rm-sort-up{stroke:var(--brand-accent);opacity:1;}
.rm-tbl-sort-btn[data-sort="asc"] .rm-sort-down{opacity:0.22;}
.rm-tbl-sort-btn[data-sort="desc"] .rm-sort-down{stroke:var(--brand-accent);opacity:1;}
.rm-tbl-sort-btn[data-sort="desc"] .rm-sort-up{opacity:0.22;}
@media(hover:hover) and (pointer:fine){
  .rm-tbl-sort-btn:hover{background:var(--hover);color:var(--text);}
  .rm-tbl-sort-btn:hover .rm-tbl-sort-ic{opacity:0.85;}
}
.rm-tbl-empty{
  padding:22px 16px;text-align:center;color:var(--secondary);font-size:12.5px;
  display:flex;flex-direction:column;align-items:center;gap:10px;
}
.rm-tbl-empty[hidden]{display:none;}

/* Responsive H5 / narrow-pane Card View for [data-rm-table] (.is-card-view) */
.rm-tbl-wrap.is-card-view .rm-tbl-shell{
  border:0;border-radius:0;background:transparent;box-shadow:none;overflow:visible;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll{overflow:visible;max-height:none !important;-webkit-mask-image:none;mask-image:none;}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table,
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody,
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tfoot{display:block;width:100%;}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table thead{display:none;position:static;}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-scroll > table thead{
  display:block;margin-bottom:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none;
}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-scroll > table thead::-webkit-scrollbar{display:none;}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-scroll > table thead tr{display:flex;align-items:center;gap:6px;padding:1px;}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-scroll > table thead th{
  display:inline-flex;flex:none;min-width:0 !important;width:auto !important;
  padding:0 !important;border:0;background:transparent !important;position:static;
}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-sort-btn{
  width:auto;min-height:30px;padding:0 11px !important;border-radius:var(--radius-pill,999px);
  border:1px solid var(--hairline);background:var(--control-fill,var(--surface));font-size:var(--text-micro,11.5px);
}
.rm-tbl-wrap.is-card-view.is-sortable .rm-tbl-scroll > table thead th.is-sorted > .rm-tbl-sort-btn{
  border-color:color-mix(in oklab,var(--brand-accent) 36%,var(--border));
  background:color-mix(in oklab,var(--brand-accent) 10%,var(--stage-panel,var(--surface)));
  color:var(--text);
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody{display:flex;flex-direction:column;gap:9px;}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr{
  display:flex;flex-direction:column;gap:8px;padding:12px 14px;
  border-radius:var(--radius-control,14px);border:1px solid var(--stage-border,var(--hairline));
  background:var(--stage-card,var(--raised));box-shadow:var(--stage-shadow,var(--elevation-raised));
}
.rm-card .rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr{
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr:nth-child(even){background:var(--stage-card,var(--raised));}
.rm-card .rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr:nth-child(even){background:var(--rm-block-fill);}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr > :is(td,th){
  display:block;padding:0 !important;border:0 !important;
  background:transparent !important;text-align:left !important;white-space:normal !important;min-width:0;
  line-height:1.54;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr > :is(td,th):first-child{
  padding-bottom:8px !important;border-bottom:1px solid var(--hairline) !important;
  font-size:var(--text-meta,13.5px);font-weight:var(--weight-semibold,600);color:var(--text);
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr > :is(td,th):not(:first-child)::before{
  content:attr(data-label);display:block;margin-bottom:2px;font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);
  color:var(--secondary);line-height:1.3;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr > :is(td,th).is-num:not(:first-child){
  display:flex;flex-direction:row;align-items:baseline;justify-content:space-between;gap:10px;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tbody tr > :is(td,th).is-num:not(:first-child)::before{margin-bottom:0;}
.rm-tbl-wrap.is-card-view .rm-tbl-empty{
  border-radius:var(--radius-nav,12px);border:1px dashed var(--border);background:var(--rm-block-fill);
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tfoot tr{
  display:flex;flex-direction:column;gap:6px;margin-top:9px;padding:11px 14px;
  border-radius:var(--radius-nav,12px);border:1px solid var(--border);
  background:var(--rm-table-head);
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tfoot :is(td,th){
  display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:0 !important;border:0 !important;background:transparent !important;
}
.rm-tbl-wrap.is-card-view .rm-tbl-scroll > table tfoot :is(td,th)[data-label]::before{
  content:attr(data-label);font-size:var(--text-micro,11px);font-weight:var(--weight-medium,500);color:var(--secondary);
}

/* Declarative Video & Audio Media Players ([data-rm-video], [data-rm-audio]) */
.rm-media-stage,.rm-audio-inline,video[data-rm-video]{
  -webkit-user-select:none;user-select:none;-webkit-tap-highlight-color:transparent;
}
.rm-media-stage :is(button,[role="slider"],video){-webkit-tap-highlight-color:transparent;-webkit-touch-callout:none;}
.rm-media-stage > video::selection,video[data-rm-video]::selection{background:transparent;}
.rm-media-card,.rm-audio-card{
  display:flex;flex-direction:column;gap:8px;padding:10px;
  border-radius:var(--radius-control,16px);border:1px solid var(--hairline);
  background:var(--rm-block-fill);min-width:0;
}
/* A percentage alone can't size a shrink-to-fit parent. Give the query
   container a preferred content width within the sandbox, leaving room
   for padding and borders. Let flex and grid wrappers shrink below it. */
.rm-media-card,.rm-media-stage.is-direct{contain-intrinsic-inline-size:90vw;}
:where(.rm-media-card,.rm-media-stage.is-direct,:has(> :is(.rm-media-card,.rm-media-stage.is-direct))){
  min-width:0;max-width:100%;
}
.rm-media-card{container-type:inline-size;width:100%;gap:0;padding:6px;border-radius:var(--radius-card);}
/* Give the picture, transport and file details one shared surface. */
:root .rm-card:has(> .rm-media-card:only-child){padding:0;border-radius:var(--radius-card);}
.rm-card > .rm-media-card:only-child{border:0;background:transparent;}
/* Avoid a width change while the parent fits a standalone replay. */
:root:has(:is(body,#__rm_stream_root__) > .rm-card:only-child > .rm-media-card:only-child){scrollbar-width:none;}
.rm-media-stage{
  width:100%;border-radius:var(--radius-nav,12px);overflow:hidden;
  border:1px solid var(--hairline);background:var(--rm-block-fill);outline:none;container-type:inline-size;
}
.rm-media-stage.is-empty{
  display:grid;place-items:center;grid-template-columns:minmax(0,1fr);
  grid-template-rows:auto calc(var(--rm-seek-height) + var(--rm-transport-height));
  background:var(--stage-inset);
}
.rm-media-stage:focus-visible{outline:2px solid var(--text);outline-offset:2px;}
.rm-media-stage:focus:not(:focus-visible){box-shadow:none;}
.rm-media-stage > video{
  display:block;width:100%;max-height:var(--rm-media-max-height,480px);background:#111214;object-fit:contain;cursor:pointer;outline:none;
  touch-action:manipulation;
}
.rm-media-stage.is-direct:not(:is(:fullscreen, :-webkit-full-screen)){
  display:grid;grid-template-columns:minmax(0,1fr);
}
.rm-media-stage.is-direct > video{grid-area:1/1;}
.rm-media-stage.is-direct > .is-error{grid-area:1/1;place-self:center;z-index:1;}
.rm-media-stage.is-direct > video[data-rm-media-state="loading"]{aspect-ratio:16/9;pointer-events:none;}
.rm-media-card .rm-media-stage{border:0;background:transparent;overflow:visible;}
.rm-media-card .rm-media-stage.is-empty .rm-row{justify-content:center;flex-wrap:wrap;}
.rm-media-card .rm-media-stage > video{
  border-radius:var(--radius-control);min-width:0;grid-area:1/1;justify-self:center;
}
.rm-media-card .rm-media-stage:not(.is-empty):not(:is(:fullscreen, :-webkit-full-screen)){
  display:grid;grid-template-columns:minmax(0,1fr);align-items:center;
}
.rm-media-stage > .rm-media-hud{grid-area:1/1;min-width:0;}
/* Reserve both rows while loading. Once the dimensions are known, fit the
   picture to both bounds without narrowing the timeline under a tall clip. */
.rm-media-card .rm-media-stage.is-empty::before,
.rm-media-card .rm-media-stage:not(:is(:fullscreen, :-webkit-full-screen)) > video{
  --rm-picture-ratio:var(--rm-video-ratio,calc(16 / 9));
  aspect-ratio:var(--rm-picture-ratio);max-height:var(--rm-media-max-height,480px);
  max-width:calc(var(--rm-media-max-height,480px) * var(--rm-picture-ratio));
}
@container (max-width:440px){
  .rm-media-card .rm-media-stage.is-empty::before,
  .rm-media-card .rm-media-stage:not(:is(:fullscreen, :-webkit-full-screen)) > video{
    --rm-picture-ratio:var(--rm-video-ratio,calc(4 / 3));
  }
}
.rm-media-card .rm-media-stage.is-empty::before{
  content:"";grid-area:1/1;width:100%;justify-self:center;
  background:var(--rm-block-fill);border-radius:var(--radius-control);
}
.rm-media-card .rm-media-stage.is-empty > video{pointer-events:none;}
.rm-media-stage:is(.is-empty,.is-cover):not(.is-fullscreen) > video[poster]{background:var(--inset);}
.rm-media-stage.is-empty:not(.is-awaiting-frame) > .rm-video-wait{
  grid-area:2/1;align-self:end;gap:6px;background:transparent;color:var(--secondary);
}
.rm-media-stage.is-awaiting-frame > video{
  background:radial-gradient(ellipse at 50% 38%,color-mix(in oklab,var(--brand-accent) 9%,var(--surface)),var(--inset));
}
.rm-media-stage.is-awaiting-frame .rm-video-wait{
  flex-direction:column;gap:12px;color:var(--secondary);background:transparent;
}
.rm-media-stage.is-awaiting-frame .rm-video-wait::before{display:none;}
.rm-video-wait .rm-video-placeholder{
  display:grid;place-items:center;width:52px;aspect-ratio:1;border-radius:var(--radius-round);
  color:var(--brand-accent);background:var(--stage-card);border:1px solid var(--hairline);
  box-shadow:var(--elevation-raised);
}
@media(prefers-reduced-motion:no-preference){
  .rm-video-placeholder .rm-ic{animation:rmPulse var(--motion-activity) var(--ease-standard) infinite;}
}
.rm-media-card .rm-media-stage.is-empty::after{
  content:"";grid-area:2/1;width:calc(100% - 20px);align-self:start;margin-top:calc(var(--rm-seek-height)/2);
  height:5px;border-radius:var(--radius-pill);background:color-mix(in oklab,var(--text) 9%,transparent);
}
.rm-media-card .is-empty > .rm-media-status{
  grid-area:1/1;z-index:1;max-width:calc(100% - 20px);max-height:100%;overflow:auto;
}
.rm-media-stage:not(:is(:fullscreen, :-webkit-full-screen)) .is-exit{display:none;}
.rm-media-stage:is(:fullscreen, :-webkit-full-screen) .rm-media-status.is-error .rm-media-hud-btn{width:44px;height:44px;}
.rm-media-stage:is(:fullscreen, :-webkit-full-screen) .rm-media-status.is-error .rm-btn{min-height:44px;padding-inline:20px;}
.rm-media-stage .rm-media-status.is-error{
  background:var(--raised);border-radius:var(--radius-menu);border:1px solid var(--hairline);
  box-shadow:var(--elevation-raised);text-align:center;gap:12px;
}
.rm-media-stage .rm-video-wait{
  grid-area:1/1;align-self:center;justify-self:center;z-index:2;pointer-events:none;
  display:inline-flex;flex-direction:row;align-items:center;gap:8px;border-radius:var(--radius-pill);
  color:#fff;background:rgba(20,21,24,0.78);padding:10px;
  animation:rmVideoWaitIn var(--motion-feedback) var(--ease-standard) var(--motion-surface) both;
}
.rm-video-wait::before{
  content:"";width:14px;height:14px;border-radius:var(--radius-round);
  border:2px solid color-mix(in srgb,currentColor 28%,transparent);border-top-color:currentColor;
  animation:rmVideoWaitSpin var(--motion-activity) linear infinite;
}
@keyframes rmVideoWaitSpin{to{transform:rotate(1turn);}}
@keyframes rmVideoWaitIn{from{opacity:0;}to{opacity:1;}}
@media(prefers-reduced-motion:reduce){
  .rm-media-stage .rm-video-wait,.rm-video-wait::before{animation:none;}
}
.rm-media-stage .rm-video-wait[hidden]{display:none;}
.rm-media-stage:has(.rm-video-wait:not([hidden]),.rm-media-time-preview.is-show) .rm-media-cover{visibility:hidden;}

.rm-media-stage{--rm-seek-height:34px;--rm-transport-height:36px;}
.rm-media-hud{position:relative;display:flex;flex-wrap:wrap;align-items:center;}
.rm-media-timeline,.rm-media-tools{display:contents;}
.rm-media-more:not([aria-expanded="true"]) + .rm-media-tools > .rm-media-hud-btn{display:none;}
.rm-media-tools .rm-media-hud-btn{
  display:flex;align-items:center;justify-content:center;gap:4px;flex:1;min-width:0;
  border-radius:var(--radius-pill);font-size:var(--text-caption);line-height:1.2;
}
.rm-media-tools .rm-ic{flex:none;}
.rm-media-tools .rm-media-hud-btn::after{content:attr(aria-label);overflow-wrap:anywhere;}
.rm-media-timeline .rm-media-time:last-child{margin-inline-end:auto;}
.rm-media-timeline .rm-media-time:last-child::before{content:"/";margin-inline:5px;opacity:0.55;}
.rm-media-hud .is-mute{order:0;}
.rm-media-rate{order:2;}
.rm-media-hud .is-download{order:3;}
.rm-media-hud .is-expand{order:5;}
.rm-media-hud-btn.is-download[aria-busy="true"]:disabled{cursor:progress;}
.rm-media-hud-btn.is-download[aria-expanded]::after{
  content:"";position:absolute;right:12%;top:12%;width:7px;height:7px;border-radius:var(--radius-round);background:var(--brand-accent);
}
.rm-media-hud-btn.is-download[aria-busy="true"]:not([aria-expanded]) .rm-ic{animation:rmVideoWaitSpin var(--motion-activity) linear infinite;}
@media(prefers-reduced-motion:reduce){
  .rm-media-hud-btn.is-download[aria-busy="true"]:not([aria-expanded]) .rm-ic{animation:none;}
}
.rm-media-card,.rm-audio-card{position:relative;}
.rm-transfer:not([hidden]){
  position:absolute;bottom:calc(100% + 6px);right:8px;z-index:6;
  display:flex;align-items:center;gap:2px;width:min(320px,100% - 16px);
  padding:5px 5px 5px 16px;border-radius:var(--radius-card);
  background:var(--raised);color:var(--text);box-shadow:var(--elevation-raised);border:1px solid var(--hairline);
}
.rm-media-status .rm-transfer,.rm-audio-card .rm-transfer{bottom:6px;}
.rm-transfer-info{flex:1;min-width:0;display:flex;align-items:baseline;flex-wrap:wrap;gap:5px 8px;
  margin-right:6px;font-size:var(--text-caption);font-variant-numeric:tabular-nums;}
.rm-transfer-info span{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.rm-transfer-track{width:100%;height:4px;background:var(--hover);overflow:hidden;border-radius:var(--radius-pill);}
.rm-transfer-track div{height:100%;background:var(--brand-accent);transform-origin:left;}
.rm-transfer .rm-media-hud-btn{min-height:44px;min-width:44px;}
.rm-media-hud .rm-media-more{display:grid;order:4;}
.rm-media-hud .rm-media-more[aria-expanded="true"]{background:var(--hover);color:var(--brand-accent);}
.rm-media-hud .rm-media-hud-btn:not(.is-primary):not([aria-pressed="true"]){color:var(--secondary);}
.rm-media-hud .rm-media-scrub-rail{background:color-mix(in oklab,var(--text) 21%,transparent);}
.rm-media-hud .rm-media-scrub-buf{background:color-mix(in oklab,var(--text) 27%,transparent);}
.rm-media-hud .rm-media-scrub-fill{background:var(--text);box-shadow:none;}
.rm-media-hud .rm-media-scrub-thumb{
  background:var(--text);border:2px solid var(--raised);box-shadow:0 1px 4px rgba(0,0,0,.32);
}
.rm-media-timeline .rm-media-scrub{
  order:-1;flex:0 0 calc(100% - 20px);margin-inline:10px;height:var(--rm-seek-height);
}
.rm-media-timeline .rm-media-scrub-rail{height:5px;}
.rm-media-timeline .rm-media-scrub-thumb{width:15px;height:15px;}
@media(hover:hover) and (pointer:fine){
  .rm-media-hud.is-playing .rm-media-scrub:not(:hover,:focus-visible,.is-scrubbing) .rm-media-scrub-thumb{
    transform:translate(-50%,-50%) scale(0);transition-delay:var(--motion-surface);
  }
}
.rm-media-hud .rm-media-scrub:focus-visible{box-shadow:inset 0 0 0 2px var(--text);border-radius:var(--radius-pill);}
.rm-media-hud .rm-media-scrub:focus:not(:focus-visible){box-shadow:none;}
.rm-media-scrub{
  position:relative;height:18px;display:flex;align-items:center;cursor:pointer;
  touch-action:none;user-select:none;outline:none;flex:1 1 auto;min-width:60px;
}
.rm-media-scrub-rail{
  position:relative;width:100%;height:5px;border-radius:999px;background:color-mix(in oklab,var(--text) 16%,transparent);
  transition:height var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-media-scrub.is-scrubbing .rm-media-scrub-rail{height:8px;}
@media(hover:hover) and (pointer:fine){
  .rm-media-scrub:hover .rm-media-scrub-rail{height:8px;}
}
.rm-media-scrub-buf{
  position:absolute;top:0;bottom:0;border-radius:999px;background:color-mix(in oklab,var(--text) 20%,transparent);pointer-events:none;
}
.rm-media-scrub-fill{
  position:absolute;top:0;bottom:0;left:0;border-radius:999px;background:var(--brand-accent);
  pointer-events:none;
}
.rm-media-scrub-thumb{
  position:absolute;top:50%;width:11px;height:11px;border-radius:50%;
  background:#fff;border:2px solid var(--brand-accent);
  transform:translate(-50%,-50%) scale(0.82);box-shadow:0 2px 7px rgba(0,0,0,0.34);
  pointer-events:none;transition:transform var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-media-scrub.is-scrubbing .rm-media-scrub-thumb{transform:translate(-50%,-50%) scale(1.16);}
@media(hover:hover) and (pointer:fine){
  .rm-media-scrub:hover .rm-media-scrub-thumb{transform:translate(-50%,-50%) scale(1.16);}
}
.rm-media-scrub-tip{
  position:absolute;bottom:22px;transform:translateX(-50%);padding:2px 7px;border-radius:999px;
  background:rgba(16,17,20,0.92);color:#fff;font-size:10.5px;font-weight:600;
  font-variant-numeric:tabular-nums;white-space:nowrap;pointer-events:none;opacity:0;
  transition:opacity 100ms ease;
}
.rm-media-scrub-tip.is-show{opacity:1;}
.rm-media-hud-btn{
  position:relative;width:28px;height:28px;border:0;border-radius:var(--radius-round);background:transparent;
  color:var(--text);display:grid;place-items:center;cursor:pointer;flex:none;padding:0;
  transition:background var(--motion-feedback,120ms) var(--ease-standard),color var(--motion-feedback,120ms) var(--ease-standard),transform var(--motion-feedback) var(--ease-spring);
}
.rm-media-hud-btn[hidden]{display:none;}
.rm-media-hud-btn:active{transform:scale(var(--press-scale-icon));}
.rm-media-hud-btn.is-prev svg{transform:rotate(180deg);}
.rm-media-hud-btn:focus-visible{outline:none;box-shadow:inset 0 0 0 2px currentColor;}
.rm-media-hud-btn:focus:not(:focus-visible){outline:none;box-shadow:none;}
.rm-media-time{
  margin-left:4px;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums;
  color:var(--secondary);white-space:nowrap;
}
.rm-media-time-sep{opacity:0.48;margin-inline:3px;}
.rm-audio-inline{
  display:flex;align-items:center;gap:8px;padding:8px 10px;
  border-radius:var(--radius-nav,12px);border:1px solid var(--hairline);
  background:var(--stage-inset);min-width:0;
}
.rm-media-hud-btn.is-primary{width:32px;height:32px;background:var(--button);color:var(--button-text);}
.rm-audio-inline .rm-media-hud-btn.is-primary{background:color-mix(in oklab,var(--brand-accent) 16%,transparent);color:var(--brand-accent);}
.rm-media-hud-btn[aria-pressed="true"]{
  background:color-mix(in oklab,var(--brand-accent) 18%,transparent);color:var(--brand-accent);
}
@media(hover:hover) and (pointer:fine){
  .rm-media-hud-btn:not(.is-primary):not([aria-pressed="true"]):hover{background:var(--hover);}
  .rm-media-hud-btn.is-primary:hover{filter:brightness(1.06);}
  .rm-media-stage:not(.is-cover) .rm-media-hud .is-primary:hover{background:var(--hover);}
  .rm-audio-inline .rm-media-hud-btn.is-primary:hover{background:color-mix(in oklab,var(--brand-accent) 24%,transparent);}
}
/* Reserve the duration width for the current time so seeking never moves the rail. */
.rm-media-timeline .rm-media-time{margin:0;font-size:var(--text-caption);}
.rm-media-clock{display:grid;color:var(--text);}
.rm-media-timeline .rm-media-clock{margin-inline-start:6px;}
.rm-media-clock > span{grid-area:1/1;}
.rm-media-clock::before{content:attr(data-duration);grid-area:1/1;visibility:hidden;}
.rm-media-time-preview{
  position:absolute;bottom:calc(100% + 7px);z-index:3;
  transform:translateX(-50%);padding:6px 10px;border:1px solid color-mix(in oklab,#fff 16%,transparent);
  border-radius:var(--radius-pill);background:rgba(16,17,20,0.94);color:#fff;
  box-shadow:var(--elevation-raised);font-size:var(--text-caption);
  font-weight:var(--weight-semibold);font-variant-numeric:tabular-nums;line-height:1.2;white-space:nowrap;
  pointer-events:none;opacity:0;visibility:hidden;transition:opacity var(--motion-feedback) var(--ease-standard);
}
.rm-media-time-preview.is-show{opacity:1;visibility:visible;}
.rm-media-stage :is(.rm-media-time-preview,.video-gesture-badge):not([hidden]):has(> canvas){
  --tip-edge:min(94px,44%,25cqi,max(56px,5px + min(54px,11vh) * var(--frame-ratio)));
  display:grid;justify-items:center;gap:5px;width:calc(2 * var(--tip-edge));padding:4px 4px 7px;
  border-radius:var(--radius-control);background:#111214;border:1px solid rgba(255,255,255,.2);
  box-shadow:var(--elevation-raised);color:white;
}
.rm-media-stage :is(.rm-media-time-preview,.video-gesture-badge) > canvas{
  display:block;width:100%;max-height:min(108px,22vh);object-fit:contain;border-radius:var(--radius-nav);
}
.rm-audio-inline .rm-media-time{margin-left:2px;}
.rm-audio-inline > audio{display:none;}
.rm-media-hud .rm-media-hud-btn{width:var(--rm-transport-height);height:var(--rm-transport-height);}
.rm-media-hud .is-primary{color:var(--secondary);background:transparent;}
.rm-media-hud .rm-ic{width:17px;height:17px;}
.rm-media-hud .is-primary .rm-ic{width:16px;height:16px;stroke-width:2;}
.rm-media-hud:not(.is-playing) .is-primary .rm-ic,.rm-media-cover .rm-ic{fill:currentColor;}
.rm-media-hud .rm-media-clock{color:var(--text);font-weight:var(--weight-semibold);}
.rm-media-hud .rm-media-time{font-size:var(--text-meta);}
.rm-media-hud .is-expand .rm-ic{width:21px;height:21px;}
.rm-media-card .rm-media-hud .rm-media-rate.is-sm{height:var(--rm-transport-height);border:none;}
.rm-media-card .rm-media-hud .rm-media-rate:not(:focus-visible){box-shadow:none;}
.rm-media-stage :is(.rm-media-rate,.rm-seg > button):focus-visible{box-shadow:inset 0 0 0 2px currentColor;}
.rm-media-card .rm-media-hud .rm-media-rate[aria-expanded="true"]{background:var(--hover);}

@media(pointer:coarse){
  .rm-media-stage{--rm-transport-height:44px;--rm-seek-height:44px;}
  .rm-media-hud .rm-ic{width:20px;height:20px;}
  .rm-media-hud .rm-media-time{font-size:var(--text-meta);}
  .rm-audio-inline .rm-media-hud-btn::after{content:"";position:absolute;inset:-8px;}
  .rm-media-ctrls .is-download,.rm-media-status .is-download{width:44px;height:44px;}
}
/* The transport shares the picture's grid cell so waking it never changes
   message height. Keep its hit area inside the visible pill. */
.rm-media-stage:not(.is-fullscreen) > .rm-media-hud{
  --text:white;--secondary:rgba(255,255,255,.88);--raised:#111214;
  --hover:rgba(255,255,255,.15);--hairline:rgba(255,255,255,.22);--brand-accent:white;
  align-self:end;z-index:2;flex-wrap:nowrap;margin:0 8px 8px;padding:2px 4px;
  border-radius:var(--radius-pill);background:color-mix(in srgb,var(--raised) 82%,transparent);
  box-shadow:inset 0 0 0 1px rgba(255,255,255,.16),var(--elevation-raised);
  -webkit-backdrop-filter:var(--glass-tip-blur);backdrop-filter:var(--glass-tip-blur);
  transition:opacity var(--motion-surface) var(--ease-standard),transform var(--motion-surface) var(--ease-standard);
}
.rm-media-stage:not(.is-fullscreen) .rm-media-hud > .is-primary{order:-2;}
.rm-media-stage:not(.is-fullscreen) .rm-media-timeline .rm-media-time{order:-1;margin-inline-end:0;}
.rm-media-stage:not(.is-fullscreen) .rm-media-timeline .rm-media-time:last-child{order:1;margin-inline-end:6px;}
.rm-media-stage:not(.is-fullscreen) .rm-media-timeline .rm-media-time:last-child::before{content:none;}
.rm-media-stage:not(.is-fullscreen) .rm-media-timeline .rm-media-scrub{
  order:0;flex:1 1 0;min-width:0;margin-inline:14px 10px;height:var(--rm-transport-height);
}
.rm-media-stage:not(.is-fullscreen) .rm-media-hud > .is-mute{order:2;margin:0;}
.rm-media-stage:not(.is-fullscreen) .rm-media-rate{display:none;}
.rm-media-stage:not(.is-fullscreen) .rm-media-more[aria-expanded="true"] + .rm-media-tools{flex-wrap:wrap;gap:4px;}
.rm-media-stage:not(.is-fullscreen) .rm-media-more[aria-expanded="true"] + .rm-media-tools .rm-seg{
  display:flex;flex:0 0 100%;background:var(--hover);margin:0;
}
.rm-media-stage:not(.is-fullscreen) .rm-seg > button{color:var(--text);}
.rm-media-stage:not(.is-fullscreen) .rm-seg > button[aria-pressed="true"]{color:var(--raised);background:var(--text);}
@media(prefers-reduced-transparency:reduce){
  .rm-media-stage:not(.is-fullscreen) > .rm-media-hud{background:var(--raised);backdrop-filter:none;}
}
.rm-media-stage:not(.is-fullscreen)[data-resting] > .rm-media-hud:not(:has(:focus-visible,.is-scrubbing,[aria-expanded="true"])){
  opacity:0;transform:translateY(6px);pointer-events:none;
}
@container (width < 440px){
  .rm-media-stage:not(.is-fullscreen) .rm-media-clock ~ .rm-media-time{display:none;}
}
@container (width < 370px){
  .rm-media-stage:not(.is-fullscreen) .rm-media-hud:not(:has(.is-mute[hidden])) .rm-media-clock{display:none;}
}
/* In fullscreen the picture owns the viewport, including the space behind
   the retractable controls. */
.rm-media-stage:is(:fullscreen, :-webkit-full-screen){
  display:grid;grid-template: minmax(0,1fr) / minmax(0,1fr);place-items:center;
  width:100%;height:100%;max-height:none;border:0;border-radius:0;background:#111214;overflow:hidden;
  --rm-seek-height:44px;--rm-transport-height:44px;
}
.rm-media-stage:is(:fullscreen, :-webkit-full-screen) > video{
  grid-area:1/1;width:100%;height:100%;max-height:none;min-height:0;border-radius:0;object-fit:contain;
  touch-action:none;-webkit-touch-callout:none;user-select:none;
}
.rm-media-stage.is-fullscreen > .rm-media-hud{
  --text:#fff;--secondary:rgba(255,255,255,.88);--raised:#111214;
  --hover:rgba(255,255,255,.15);--hairline:rgba(255,255,255,.22);
  --brand-accent:#fff;
  grid-area:1/1;align-self:end;width:100%;z-index:2;
  padding:0 max(14px,var(--sar,0px)) max(16px,var(--sab-eff,var(--sab,0px))) max(14px,var(--sal,0px));
  background:linear-gradient(transparent,rgba(0,0,0,.8) 45%);
  text-shadow:0 1px 3px rgba(0,0,0,.4);
  transition:opacity var(--motion-surface) var(--ease-standard),transform var(--motion-surface) var(--ease-standard);
}
.rm-media-stage.is-fullscreen .rm-media-hud::before{
  content:"";position:absolute;inset:-54px 0 0;z-index:-1;pointer-events:none;
  background:linear-gradient(transparent,rgba(0,0,0,.58) 55%,transparent);
}
.rm-media-stage.is-fullscreen .rm-media-time{font-size:var(--text-body);}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-media-scrub-rail{background:color-mix(in srgb,white 24%,var(--raised));box-shadow:0 0 0 1px rgba(0,0,0,.4);}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-media-scrub-buf{background:rgba(255,255,255,.32);}
.rm-media-stage.is-fullscreen .rm-media-scrub-thumb{width:17px;height:17px;}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-ic{width:22px;height:22px;}
.rm-media-stage.is-fullscreen .is-primary .rm-ic{width:18px;height:18px;}
.rm-media-stage.is-fullscreen .rm-media-rate .rm-ic{width:14px;height:14px;}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-media-rate{font-size:var(--text-body);color:#fff;}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-seg{background:var(--raised);}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-media-tools button{font-size:var(--text-meta);}
.rm-media-stage.is-fullscreen .rm-media-hud .rm-media-tools button[aria-pressed="true"]{background:var(--text);color:var(--raised);}
.rm-media-stage.is-fullscreen .rm-seg > button{color:var(--text);}
.rm-media-stage.is-fullscreen .rm-seg > button[aria-pressed="true"]{background:var(--text);color:var(--raised);}
.rm-video-heading{display:none;}
.rm-media-stage.is-fullscreen .rm-video-heading{
  display:flex;grid-area:1/1;align-self:start;align-items:center;gap:6px;width:100%;z-index:1;
  padding:max(16px,var(--sat-eff,var(--sat,0px))) max(18px,var(--sar,0px)) 28px max(10px,var(--sal,0px));
  background:linear-gradient(rgba(0,0,0,.72),transparent);color:white;
  font-size:var(--text-body);font-weight:var(--weight-semibold);text-shadow:0 1px 3px rgba(0,0,0,.55);
  transition:opacity var(--motion-surface) var(--ease-standard);
}
.rm-video-heading .rm-media-hud-btn{width:44px;height:44px;color:inherit;}
.rm-video-heading span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.rm-media-stage.is-fullscreen[data-resting] > .rm-video-heading:not(:has(:focus-visible)){opacity:0;pointer-events:none;}
.rm-media-stage.is-fullscreen[data-resting] > video{cursor:none;}
.rm-media-stage.is-fullscreen[data-resting] > .rm-media-hud:not(:has(:focus-visible,.is-scrubbing)){
  opacity:0;transform:translateY(8px);pointer-events:none;
}
.rm-media-stage > .video-gesture-badge:not([hidden]){
  grid-area:1/1;position:relative;z-index:3;pointer-events:none;
  font-variant-numeric:tabular-nums;font-weight:var(--weight-semibold);white-space:pre;
}
.rm-media-stage > .video-gesture-badge:not([hidden]):not(:has(> canvas)){
  border-radius:var(--radius-pill);
  background:#111214;color:white;padding:10px 18px;font-size:var(--text-body);
}
@media(prefers-reduced-motion:reduce){
  .rm-media-stage > :is(.rm-media-hud,.rm-video-heading){transition:none;}
}
@media(prefers-reduced-transparency:reduce){
  .rm-media-stage.is-fullscreen > .rm-media-hud{background:#111214;}
  .rm-media-stage.is-fullscreen .rm-media-hud::before{display:none;}
}
@media(pointer:coarse){
  .rm-media-timeline .rm-media-scrub{height:44px;flex-basis:calc(100% - 12px);margin-inline:6px;}
  .rm-media-time-preview{bottom:calc(100% + 16px);font-size:var(--text-meta);}
  .rm-media-scrub-rail{height:6px;}
  .rm-media-scrub-thumb{width:16px;height:16px;}
  .rm-media-scrub.is-scrubbing .rm-media-scrub-rail{height:9px;}
}
@media(prefers-reduced-motion:reduce){
  .rm-media-scrub-rail,.rm-media-scrub-thumb,.rm-media-time-preview,.rm-media-card .rm-media-rate .rm-ic{transition:none;}
}
.rm-media-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:0 2px;}
.rm-media-meta{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 200px;}
.rm-media-title{font-size:var(--text-caption,12.5px);font-weight:var(--weight-semibold,600);color:var(--text);}
.rm-media-cap{font-size:var(--text-micro,11.5px);color:var(--secondary);}
.rm-media-ctrls{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.rm-media-card .rm-media-bar{
  display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:8px 4px;
  margin-inline:10px;padding:8px 0 4px;
}
.rm-media-card .rm-media-meta{overflow-wrap:anywhere;gap:3px;padding-right:6px;}
.rm-media-card .rm-media-title{font-size:var(--text-body);line-height:1.35;text-wrap:pretty;}
.rm-media-card .rm-media-cap{font-size:var(--text-caption);line-height:1.45;text-wrap:balance;}
.rm-media-card .rm-media-ctrls{display:contents;}
/* Anchor the transport menus to the seek rail. Expanding one must not
   resize the frame and move the message thread or steal native fullscreen. */
.rm-media-hud .rm-seg{
  display:none;flex-wrap:wrap;font-variant-numeric:tabular-nums;border:0;padding:0;
}
.rm-media-hud .rm-seg > button{flex:1;padding:0 4px;white-space:nowrap;min-height:var(--rm-transport-height);}
.rm-media-rate[aria-expanded="true"] ~ .rm-media-tools .rm-seg,
.rm-media-more[aria-expanded="true"] + .rm-media-tools{
  position:absolute;z-index:3;bottom:calc(100% + 4px);inset-inline:4px;margin-inline:auto;
  width:min(100% - 8px,380px);display:flex;align-items:center;justify-content:center;
  background:var(--raised);padding:4px;border-radius:var(--radius-dialog);border:1px solid var(--hairline);
  box-shadow:var(--elevation-raised);
}
.rm-media-rate{display:none;}
.rm-media-rate .rm-ic{width:13px;height:13px;transform:rotate(90deg);transition:transform var(--motion-feedback) var(--ease-standard);}
.rm-media-rate[aria-expanded="true"] .rm-ic{transform:rotate(-90deg);}
.rm-media-card .rm-media-ctrls .rm-btn.is-ghost{padding-inline:8px;}
@container (width > 500px) and (not style(--rm-media-layout:compact)){
  .rm-media-rate.is-sm{
    display:inline-flex;gap:3px;width:72px;padding:0;font-variant-numeric:tabular-nums;
    font-weight:var(--weight-semibold);color:var(--text);background:transparent;border-color:transparent;
  }
  .rm-media-rate.is-sm[aria-expanded="true"]{background:var(--hover);color:var(--brand-accent);}
  .rm-media-card .rm-media-bar{grid-template-columns:minmax(0,1fr) auto;}
  .rm-media-hud .is-mute{order:-1;margin-right:5px;}
  .rm-media-hud .is-primary{order:-2;}
  .rm-media-timeline .rm-media-scrub{order:-3;}
  .rm-media-hud .rm-seg,.rm-media-hud .rm-media-more[aria-expanded="true"] + .rm-media-tools{margin-right:8px;left:auto;}
}
/* Don't expose Android WebView's default stretched play poster. The
   picture remains a tap target even while the video is being prepared. */
.rm-media-stage.is-cover:not(.is-fullscreen) > video:not([poster]){opacity:0;}
.rm-media-cover{display:none;}
.rm-media-stage.is-cover:not(:is(:fullscreen, :-webkit-full-screen)) .rm-media-cover,
.rm-media-stage .rm-media-cover.is-feedback{
  display:grid;place-items:center;grid-area:1/1;justify-self:center;z-index:1;padding:5px;cursor:pointer;
  width:44px;aspect-ratio:1;border-radius:var(--radius-round);color:rgba(255,255,255,.9);
  background:rgba(20,21,24,.54);background-clip:content-box;
  transition:opacity var(--motion-feedback) var(--ease-standard);
}
.rm-media-cover .rm-ic{width:16px;height:16px;}
/* The play path is optically centered on x=12 but spans y=4…19 in its 24-unit viewBox. */
.rm-video-play path{transform:translateY(.5px);}
.rm-media-stage:not([data-resting]) > button.rm-media-cover:not(:focus-visible){opacity:0;pointer-events:none;}
.rm-media-cover:focus-visible{outline:var(--focus-ring-width,2px) solid currentColor;outline-offset:var(--focus-ring-offset,2px);}
.rm-media-cover.is-feedback{pointer-events:none;animation:rmVideoFeedback calc(var(--motion-overlay) * 2) var(--ease-standard) both;}
.rm-media-stage:is(:fullscreen, :-webkit-full-screen) .rm-media-cover.is-feedback{position:absolute;align-self:center;}
@keyframes rmVideoFeedback{
  from{opacity:0;transform:scale(.86);}
  25%,55%{opacity:1;transform:scale(1);}
  to{opacity:0;transform:scale(1.08);}
}
@media(prefers-reduced-motion:reduce){
  .rm-media-stage .rm-media-cover.is-feedback{display:none;animation:none;}
}
@media(prefers-reduced-transparency:reduce){
  .rm-media-stage .rm-media-cover{background-color:#111214;}
}
/* Short landscape phones have the width for a toolbar but little room for a footer. */
@container (max-width:500px) or style(--rm-media-layout:compact){
  .rm-media-hud .rm-media-hud-btn{width:44px;height:44px;}
  .rm-media-stage{--rm-transport-height:44px;}
  .rm-media-tools{display:none;}
  .rm-media-more[aria-expanded="true"] + .rm-media-tools{
    flex-wrap:wrap;gap:4px;
  }
  .rm-media-hud .rm-media-more[aria-expanded="true"] + .rm-media-tools .rm-seg{
    display:flex;flex:0 0 100%;background:var(--hover);
  }
  .rm-media-card .rm-media-bar{
    grid-template-columns:minmax(0,1fr) auto;gap:4px;margin-inline:6px;
  }
  .rm-media-card .rm-media-title{font-size:var(--text-body);}
  .rm-media-card .rm-media-meta{gap:1px;padding:0;}
  .rm-media-card .rm-media-ctrls .rm-btn.is-ghost span{display:none;}
  .rm-media-card .rm-media-ctrls .rm-btn.is-ghost .rm-ic{width:18px;height:18px;}
}
/* Clip the button fill to a smaller circle without shrinking its touch target.
   Only direct buttons belong to the transport. The menu also contains labels. */
:root[data-tier="mobile"] .rm-media-stage{--rm-transport-height:44px;}
:root[data-tier="mobile"] .rm-media-hud > .rm-media-hud-btn{
  padding:7px;background-clip:content-box;
}
:root[data-tier="mobile"] .rm-media-hud > .rm-media-hud-btn .rm-ic{width:16px;height:16px;}
:root[data-tier="mobile"] .rm-media-hud .rm-media-time{font-size:var(--text-caption);}
:root[data-tier="mobile"] .rm-media-hud .rm-media-clock{margin-inline-start:0;}
:root[data-tier="mobile"] .rm-media-hud .rm-media-scrub-rail{height:3px;}
:root[data-tier="mobile"] .rm-media-hud .rm-media-scrub-thumb{width:12px;height:12px;border-width:1.5px;}
:root[data-tier="mobile"] .rm-media-hud .rm-media-scrub.is-scrubbing .rm-media-scrub-rail{height:6px;}
:root[data-tier="mobile"] .rm-media-card .rm-media-title{font-size:var(--text-control);}
:root[data-tier="mobile"] .rm-media-card .rm-media-ctrls .rm-btn.is-ghost .rm-ic{width:16px;height:16px;}
/* Fullscreen controls need more contrast against moving pictures. */
:root[data-tier="mobile"] .is-fullscreen .rm-media-hud > .rm-media-hud-btn{padding:5px;}
:root[data-tier="mobile"] .is-fullscreen .rm-media-hud > .rm-media-hud-btn .rm-ic{width:18px;height:18px;}
:root[data-tier="mobile"] .is-fullscreen .rm-media-time{font-size:var(--text-meta);}
:root[data-tier="mobile"] .is-fullscreen .rm-media-scrub-rail{height:4px;}
:root[data-tier="mobile"] .is-fullscreen .rm-media-scrub-thumb{width:14px;height:14px;}
@container (max-width:310px){
  .rm-media-tools .rm-media-hud-btn{flex-direction:column;gap:2px;}
  /* Six full touch targets no longer fit in one row. Keep both rows balanced. */
  :root[data-tier="mobile"] .rm-media-hud .rm-media-tools .rm-seg{border-radius:var(--radius-card);}
  :root[data-tier="mobile"] .rm-media-hud .rm-media-tools .rm-seg > button{flex-basis:30%;}
}
@container (max-width:304px) {
  .rm-media-timeline .rm-media-clock{margin-inline-end:auto;}
  .rm-media-stage .rm-media-clock ~ .rm-media-time{display:none;}
}
@container (max-width:270px) {
  .rm-media-timeline .rm-media-clock{display:none;}
  .rm-media-hud .is-primary{margin-inline-end:auto;}
}
/* A silent clip frees the mute slot for elapsed time on small phones. */
@container (240px <= width <= 270px){
  :root[data-tier="mobile"] .is-fullscreen .rm-media-hud:has(.is-mute[hidden]) .rm-media-clock:not(.has-hours){display:grid;}
  :root[data-tier="mobile"] .is-fullscreen .rm-media-hud:has(.is-mute[hidden]):not(:has(.has-hours)) .is-primary{margin-inline-end:0;}
}
/* Keep the seek target and the two essential buttons usable as a column
   narrows. Secondary controls remain available in fullscreen. */
@container (width < 308px){
  .rm-media-stage:not(.is-fullscreen) .rm-media-hud > :is(.is-mute,.rm-media-more,.rm-media-tools),
  .rm-media-stage:not(.is-fullscreen) .rm-media-hud .rm-media-clock{display:none;}
}
@container (width < 232px){
  .rm-media-stage:not(.is-fullscreen) .rm-media-hud > .is-download{display:none;}
  .rm-media-card :is(.rm-media-title,.rm-media-cap){white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
}
@container (width < 184px){
  .rm-media-stage:not(.is-fullscreen) > .rm-media-hud{margin:0;padding:0;}
}
@container (width < 156px){
  .rm-media-stage:not(.is-fullscreen) .rm-media-timeline .rm-media-scrub,.rm-media-card .rm-media-ctrls{display:none;}
}
/* Keep a measurable box even at zero width so revealing a hidden tab or
   growing a column can restore this same player. */
.rm-media-stage.is-folded:not(:is(:fullscreen, :-webkit-full-screen)){
  height:1px;overflow:hidden;border-block:0;
}
.rm-media-stage.is-folded:not(:is(:fullscreen, :-webkit-full-screen)) > *{visibility:hidden;}
.rm-media-card:has(> .rm-media-stage.is-folded){padding-block:0;border-block:0;border-color:transparent;background:transparent;}
.rm-media-stage.is-folded + .rm-media-bar{display:none;}
.rm-btn.rm-video-fallback{
  display:flex;width:100%;min-width:0;min-height:44px;gap:8px;justify-content:flex-start;
}
.rm-video-fallback span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}
.rm-video-fallback .rm-ic{flex:none;}
.rm-video-fallback .rm-ic:last-child{margin-inline-start:auto;}
body > .rm-media-status.is-error .rm-row{justify-content:center;}
body > .rm-media-status.is-error :is(.rm-btn,.rm-media-hud-btn){min-width:44px;min-height:44px;}
@container (max-width:370px) or (500px < width <= 550px){
  .rm-media-hud:has(.has-hours) .rm-media-clock{margin-inline-end:auto;}
  .rm-media-stage .rm-media-clock.has-hours ~ .rm-media-time{display:none;}
}
@media(pointer:coarse){
  .rm-media-card .rm-seg > button,.rm-media-card .rm-btn.is-sm{min-width:44px;min-height:44px;font-size:var(--text-meta);}
}
.rm-media-status{padding:18px 14px;font-size:12.5px;color:var(--secondary);display:flex;flex-direction:column;align-items:center;gap:8px;text-align:center;}

/* Pure-CSS Engineering Primitives: Grouped List (.rm-list), Timeline (.rm-timeline) & Key-Value Inspector (.rm-kv) */
.rm-list{
  list-style:none;margin:0;padding:0;display:flex;flex-direction:column;overflow:hidden;
  border-radius:var(--radius-control,16px);border:1px solid var(--stage-border,var(--hairline));
  background:var(--stage-card,var(--raised));
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
}
.rm-card .rm-list{
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-list > li:not(.rm-list-item){
  display:block;padding:11px 15px;line-height:1.56;color:var(--text);
  border-bottom:1px solid var(--hairline);
  transition:background var(--motion-feedback,120ms) var(--ease-standard);
}
.rm-list > li:not(.rm-list-item) + li:not(.rm-list-item){margin-top:0;}
.rm-list > li:last-child,.rm-list > .rm-list-item:last-child{border-bottom:0;}
.rm-list-item{
  display:flex;align-items:flex-start;gap:12px;width:100%;padding:12px 15px;
  text-align:left;color:var(--text);line-height:1.5;text-decoration:none;
  border-bottom:1px solid var(--hairline);
  transition:background var(--motion-feedback,120ms) var(--ease-standard),border-color var(--motion-feedback,120ms) var(--ease-standard),transform 190ms var(--ease-spring);
}
.rm-list-item + .rm-list-item{margin-top:0;}
.rm-list-item.is-center,.rm-list.is-centered .rm-list-item{align-items:center;}
.rm-list.is-cards{
  gap:8px;overflow:visible;border:0;border-radius:0;background:transparent;box-shadow:none;
}
.rm-list.is-cards > .rm-list-item,.rm-list.is-cards > li{
  border:1px solid var(--hairline);border-radius:var(--radius-nav,12px);
  background:var(--rm-block-fill);
}
:is(button.rm-list-item,a.rm-list-item,.rm-list-item[data-interactive="true"]){cursor:pointer;}
:is(button.rm-list-item,a.rm-list-item,.rm-list-item[data-interactive="true"]):active{transform:scale(var(--press-scale-row,0.994));}
:is(button.rm-list-item,a.rm-list-item,.rm-list-item[data-interactive="true"]):focus-visible{
  outline:none;box-shadow:inset 0 0 0 2px color-mix(in oklab,var(--focus) 55%,transparent);
}
@media(hover:hover) and (pointer:fine){
  .rm-list > li:not(.rm-list-item):hover,.rm-list-item:hover{background:color-mix(in oklab,var(--text) 2.5%,transparent);}
  :is(button.rm-list-item,a.rm-list-item,.rm-list-item[data-interactive="true"]):hover{background:var(--hover);text-decoration:none;}
  .rm-list.is-cards > :is(button.rm-list-item,a.rm-list-item,.rm-list-item[data-interactive="true"]):hover{border-color:var(--border);}
}
.rm-list-icon{
  width:32px;height:32px;border-radius:var(--radius-nav,10px);flex:none;
  display:grid;place-items:center;margin-top:1px;
  background:var(--stage-inset);color:var(--secondary);
}
.rm-list-icon.is-ok{background:color-mix(in oklab,var(--status-accepted) 14%,transparent);color:var(--status-accepted);}
.rm-list-icon.is-warn{background:color-mix(in oklab,var(--status-attention) 15%,transparent);color:var(--status-attention);}
.rm-list-icon.is-err{background:color-mix(in oklab,var(--status-error) 14%,transparent);color:var(--status-error);}
.rm-list-icon.is-info{background:color-mix(in oklab,var(--status-running) 14%,transparent);color:var(--status-running);}
.rm-list-icon.is-accent{background:color-mix(in oklab,var(--brand-accent) 14%,transparent);color:var(--brand-accent);}
.rm-list-num{
  width:24px;height:24px;border-radius:var(--radius-round,50%);flex:none;
  display:grid;place-items:center;margin-top:1px;
  background:color-mix(in oklab,var(--brand-accent) 12%,transparent);color:var(--brand-accent);
  font-size:var(--text-caption,12px);font-weight:var(--weight-semibold,600);font-variant-numeric:tabular-nums;
}
.rm-list-body{flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:3px;}
.rm-list-title{
  font-size:var(--text-meta,13.5px);font-weight:var(--weight-semibold,600);
  color:var(--text);line-height:1.4;display:flex;align-items:center;gap:6px;flex-wrap:wrap;
}
.rm-list-desc{font-size:var(--text-caption,12.5px);color:var(--secondary);line-height:1.52;overflow-wrap:break-word;}
.rm-list-end,.rm-list-meta{
  flex:none;display:inline-flex;align-items:center;gap:6px;margin-inline-start:auto;
  font-size:var(--text-caption,12px);color:var(--secondary);font-variant-numeric:tabular-nums;
  padding-top:1px;white-space:nowrap;
}

.rm-timeline{display:flex;flex-direction:column;gap:0;position:relative;padding-left:22px;}
.rm-step{position:relative;padding:0 0 16px 10px;display:flex;flex-direction:column;gap:3px;}
.rm-step:last-child{padding-bottom:0;}
.rm-step::before{
  content:"";position:absolute;left:-20px;top:5px;width:10px;height:10px;border-radius:50%;
  background:var(--surface);border:2px solid var(--border);
}
.rm-step:not(:last-child)::after{
  content:"";position:absolute;left:-16px;top:19px;bottom:-1px;width:2px;border-radius:1px;background:var(--hairline);
}
.rm-step.is-ok::before{background:var(--status-ok,#276952);border-color:var(--status-ok,#276952);}
.rm-step.is-active::before{background:var(--brand-accent);border-color:var(--brand-accent);}
.rm-step.is-warn::before{background:var(--status-attention,#b06d2c);border-color:var(--status-attention,#b06d2c);}
.rm-step.is-err::before{background:var(--status-error,#a33d3d);border-color:var(--status-error,#a33d3d);}
.rm-step-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap;}
.rm-step-title{font-size:var(--text-meta,13.5px);font-weight:var(--weight-semibold,600);color:var(--text);line-height:1.4;}
.rm-step-time{font-size:var(--text-micro,11px);color:var(--secondary);font-variant-numeric:tabular-nums;}
.rm-step-desc{font-size:var(--text-caption,12.5px);color:var(--secondary);line-height:1.54;}

.rm-kv{
  display:grid;grid-template-columns:minmax(112px,max-content) minmax(0,1fr);
  border-radius:var(--radius-control,16px);border:1px solid var(--stage-border,var(--hairline));
  background:var(--stage-card,var(--raised));overflow:hidden;
  box-shadow:var(--stage-shadow,var(--elevation-raised)),inset 0 1px 0 var(--stage-rim,transparent);
}
.rm-card .rm-kv{
  border-radius:var(--radius-nav,12px);border-color:var(--hairline);
  background:var(--rm-block-fill);box-shadow:none;
}
.rm-kv-row{display:contents;}
.rm-kv-k,.rm-kv-v{padding:10px 14px;border-bottom:1px solid var(--hairline);line-height:1.54;}
.rm-kv-row:last-child > .rm-kv-k,.rm-kv-row:last-child > .rm-kv-v{border-bottom:none;}
.rm-kv-k{
  max-width:240px;font-size:var(--text-caption,12.5px);color:var(--secondary);
  font-weight:var(--weight-medium,500);border-right:1px solid var(--hairline);
  background:var(--rm-table-head);overflow-wrap:break-word;
}
.rm-kv-v{font-size:var(--text-meta,13px);color:var(--text);min-width:0;overflow-wrap:break-word;}
:root[data-tier="mobile"] .rm-kv{grid-template-columns:minmax(0,1fr);}
:root[data-tier="mobile"] .rm-kv-k{
  max-width:none;border-right:none;border-bottom:none;background:transparent;
  font-size:var(--text-micro,11.5px);padding:10px 14px 2px;
}
:root[data-tier="mobile"] .rm-kv-v{padding:0 14px 10px;}

/* Compact spacing on phone tier (390px) AND narrow panes / H5 / Companion bubbles (<= 520px iframe width) */
:root[data-tier="mobile"] .rm-card{padding:13px;border-radius:var(--radius-menu,18px);}
:root[data-tier="mobile"] .rm-subcard{padding:10px 12px;}
:root[data-tier="mobile"] .rm-stage{border-radius:var(--radius-nav,12px);}
:root[data-tier="mobile"] .rm-sc-stage{padding:8px;max-height:320px;min-height:180px;}
:root[data-tier="mobile"] .rm-sc-thumb{width:92px;}
:root[data-tier="mobile"] .rm-table :is(thead,tbody,tfoot) :is(th,td),:root[data-tier="mobile"] .rm-tbl-scroll > table :is(thead,tbody,tfoot) :is(th,td){padding:9px 11px;}
:root[data-tier="mobile"] .rm-table :is(thead,tbody,tfoot) tr > :is(th,td):first-child,:root[data-tier="mobile"] .rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):first-child{padding-left:13px;}
:root[data-tier="mobile"] .rm-table :is(thead,tbody,tfoot) tr > :is(th,td):last-child,:root[data-tier="mobile"] .rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):last-child{padding-right:13px;}
:root[data-tier="mobile"] .rm-table thead tr > th.is-sortable:is(:first-child,:last-child,th),:root[data-tier="mobile"] .rm-tbl-scroll > table thead tr > th.is-sortable:is(:first-child,:last-child,th){padding:0;}
:root[data-tier="mobile"] .rm-tbl-sort-btn{padding:8px 11px;min-height:36px;}
:root[data-tier="mobile"] .rm-tbl-scroll > table thead th:first-child > .rm-tbl-sort-btn{padding-left:13px;}
:root[data-tier="mobile"] .rm-tbl-scroll > table thead th:last-child > .rm-tbl-sort-btn{padding-right:13px;}
:root[data-tier="mobile"] .rm-table thead th.is-col-lead,:root[data-tier="mobile"] .rm-tbl-scroll > table thead th.is-col-lead{min-width:112px;}
:root[data-tier="mobile"] .rm-table thead th.is-col-mid,:root[data-tier="mobile"] .rm-tbl-scroll > table thead th.is-col-mid{min-width:132px;}
:root[data-tier="mobile"] .rm-table thead th.is-col-prose,:root[data-tier="mobile"] .rm-tbl-scroll > table thead th.is-col-prose{min-width:164px;}
:root[data-tier="mobile"] .rm-list-item,:root[data-tier="mobile"] .rm-list > li:not(.rm-list-item){padding:10px 13px;gap:10px;}
:root[data-tier="mobile"] .rm-list-item{flex-wrap:wrap;}
:root[data-tier="mobile"] .rm-list-body{min-width:min(170px,calc(100% - 44px));}
:root[data-tier="mobile"] .rm-tbl-copy-lbl{display:none;}
@media(max-width:520px){
  .rm-card{padding:13px;border-radius:var(--radius-menu,18px);}
  .rm-subcard{padding:10px 12px;}
  .rm-stage{border-radius:var(--radius-nav,12px);}
  .rm-kv{grid-template-columns:minmax(0,1fr);}
  .rm-kv-k{max-width:none;border-right:none;border-bottom:none;background:transparent;font-size:var(--text-micro,11.5px);padding:10px 14px 2px;}
  .rm-kv-v{padding:0 14px 10px;}
  .rm-table :is(thead,tbody,tfoot) :is(th,td),.rm-tbl-scroll > table :is(thead,tbody,tfoot) :is(th,td){padding:9px 11px;}
  .rm-table :is(thead,tbody,tfoot) tr > :is(th,td):first-child,.rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):first-child{padding-left:13px;}
  .rm-table :is(thead,tbody,tfoot) tr > :is(th,td):last-child,.rm-tbl-scroll > table :is(thead,tbody,tfoot) tr > :is(th,td):last-child{padding-right:13px;}
  .rm-table thead tr > th.is-sortable:is(:first-child,:last-child,th),.rm-tbl-scroll > table thead tr > th.is-sortable:is(:first-child,:last-child,th){padding:0;}
  .rm-tbl-sort-btn{padding:8px 11px;min-height:36px;}
  .rm-tbl-scroll > table thead th:first-child > .rm-tbl-sort-btn{padding-left:13px;}
  .rm-tbl-scroll > table thead th:last-child > .rm-tbl-sort-btn{padding-right:13px;}
  .rm-table thead th.is-col-lead,.rm-tbl-scroll > table thead th.is-col-lead{min-width:112px;}
  .rm-table thead th.is-col-mid,.rm-tbl-scroll > table thead th.is-col-mid{min-width:132px;}
  .rm-table thead th.is-col-prose,.rm-tbl-scroll > table thead th.is-col-prose{min-width:164px;}
  .rm-tbl-search-box{max-width:none;flex:1 1 140px;}
  .rm-tbl-copy-lbl{display:none;}
  .rm-list-item,.rm-list > li:not(.rm-list-item){padding:10px 13px;gap:10px;}
  .rm-list-item{flex-wrap:wrap;}
  .rm-list-body{min-width:min(170px,calc(100% - 44px));}
}

/* Coarse pointer touch targets & iOS Safari H5 auto-zoom prevention (font-size >= 16px on inputs) */
@media(pointer:coarse){
  .rm-btn{min-height:40px;padding:0 16px;}
  .rm-btn.is-sm{min-height:34px;padding:0 12px;}
  .rm-seg > button,.rm-tab,.rm-chip,.rm-sc-filter{min-height:36px;}
  .rm-tbl-view-seg > button{min-height:32px;padding:0 11px;}
  .rm-tbl-sort-btn,.rm-disc-btn{min-height:44px;}
  .rm-tbl-search,.rm-input,.rm-select{font-size:16px;min-height:40px;height:auto;}
  .rm-sc-pager > button{width:34px;height:34px;}
  .rm-sc-hud-tr,.rm-cmp-knob{width:36px;height:36px;}
}

/* Glass freeze during glass=off, radial theme transition, or reduced transparency */
:root:is([data-glass="off"],[data-theme-transition="radial"]) :is(.rm-glass,.rm-glass-pill,.rm-glass-sheet){
  -webkit-backdrop-filter:none !important;backdrop-filter:none !important;
  background:var(--raised) !important;box-shadow:var(--elevation-raised) !important;
}
@media(prefers-reduced-transparency:reduce){
  :is(.rm-glass,.rm-glass-pill,.rm-glass-sheet){
    -webkit-backdrop-filter:none !important;backdrop-filter:none !important;
    background:var(--raised) !important;box-shadow:var(--elevation-raised) !important;
  }
}
/* Progressive streaming fade-in & localized calm placeholders for unclosed widgets / pending canvases */
@keyframes rmStreamFadeIn{
  from{opacity:0;transform:translateY(3px);}
  to{opacity:1;transform:none;}
}
@keyframes rmStreamPulse{
  0%,100%{opacity:0.46;}
  50%{opacity:0.88;}
}
.rm-stream-enter{
  animation:rmStreamFadeIn var(--motion-surface,180ms) var(--ease-standard,cubic-bezier(0.2,0,0,1)) both;
}
[data-rm-stream-open="1"]:is([data-rm-mermaid],[data-rm-showcase],[data-rm-compare],[data-rm-code],[data-rm-diff]){
  display:block;min-height:76px;border-radius:var(--radius-control,16px);
  border:1px solid var(--hairline);
  background:color-mix(in oklab,var(--text) 5%,var(--rm-block-fill));
  color:transparent !important;font-size:0 !important;line-height:0 !important;
  overflow:hidden;user-select:none;
  animation:rmStreamPulse 1100ms var(--ease-standard,cubic-bezier(0.2,0,0,1)) infinite;
}
[data-rm-stream-open="1"]:is([data-rm-mermaid],[data-rm-showcase],[data-rm-compare],[data-rm-code],[data-rm-diff]) *{
  visibility:hidden;
}
canvas[data-rm-stream-pending="1"]{
  display:block;width:100%;height:100%;min-height:110px;max-height:220px;
  border-radius:var(--radius-control,16px);
  background:color-mix(in oklab,var(--text) 5%,var(--rm-block-fill));
  border:1px solid var(--hairline);
  animation:rmStreamPulse 1100ms var(--ease-standard,cubic-bezier(0.2,0,0,1)) infinite;
}
@media(prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:0.01ms !important;animation-iteration-count:1 !important;transition-duration:0.01ms !important;}
}
`;

function escapeInlineScript(js: string): string {
  return js.replace(/<\/(script)/gi, "<\\/$1");
}

function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const LIB_INFER_PATTERNS: readonly (readonly [GenuiLib, RegExp])[] = [
  ["chart", /\bramulus\.chart\s*\(|\bnew\s+(?:window\.)?Chart\s*\(|chart(?:\.umd)?(?:\.min)?\.js/i],
  [
    "d3",
    /\bramulus\.d3\b|\bd3\.(?:select|selectAll|scale\w+|axis\w+|line|area|arc|pie|hierarchy|forceSimulation|treemap|sankey)\b|d3(?:\.v\d+)?(?:\.min)?\.js/i,
  ],
  [
    "katex",
    /data-rm-math(?:-block)?|\bramulus\.math(?:ToHtml)?\s*\(|\bkatex\.(?:render|renderToString)\b|katex(?:\.min)?\.js/i,
  ],
  ["marked", /\bramulus\.markdown(?:ToHtml)?\s*\(|\bmarked\.(?:parse|marked)\b|marked(?:\.umd)?(?:\.min)?\.js/i],
  [
    "react",
    /<script\b[^>]*\btype\s*=\s*["']text\/(?:babel|jsx|tsx)["']|\b(?:React\.createElement|ReactDOM\.createRoot)\b|\bcreateRoot\s*\(/i,
  ],
  [
    "three",
    /\bramulus\.three\b|\bTHREE\.(?:Scene|WebGLRenderer|PerspectiveCamera|BoxGeometry|SphereGeometry|Mesh)\b|three(?:\.module|\.core)?(?:\.min)?\.js/i,
  ],
];

/**
 * Merges explicitly declared GenUI offline libraries with any clearly referenced bundled libraries
 * detected in the HTML so surfaces never crash with undefined globals when `libs` is omitted.
 */
export function inferGenuiLibs(html: string, declared?: readonly GenuiLib[] | null): GenuiLib[] {
  const out: GenuiLib[] = [];
  if (declared) {
    for (const lib of declared) {
      if (!out.includes(lib)) out.push(lib);
    }
  }
  if (!html) return out;
  for (const [lib, re] of LIB_INFER_PATTERNS) {
    if (!out.includes(lib) && re.test(html)) {
      out.push(lib);
    }
  }
  return out;
}

const JSX_IN_SCRIPT_RE = /(?:\breturn\s*\(?|=>\s*\(?|\.render\s*\()\s*(?:<[A-Za-z][A-Za-z0-9._-]*[\s/>]|<>)/;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)<\/script[^>]*>/gi;
const SCRIPT_TYPE_RE = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const SCRIPT_SRC_RE = /(?<![A-Za-z0-9_-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const NON_MARKUP_BLOCK_RE = /<(script|style)\b[^>]*>[\s\S]*?<\/\1>|<!--[\s\S]*?-->/gi;
const RAW_MEDIA_TAG_RE = /<(img|video|audio)\b([^>]*)>/gi;
const RAW_MEDIA_SRC_RE = /(?<![A-Za-z0-9_-])src\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)')/i;
const LOCAL_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|avif|bmp|ico|svg)(?:[?#].*)?$/i;
const LOCAL_VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|mov|ogv)(?:[?#].*)?$/i;
const LOCAL_AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|opus|m4a|aac|flac|weba)(?:[?#].*)?$/i;

/**
 * Upgrades accidental raw `<img src="/path/a.png">`, `<video src="...">`, and `<audio src="...">` tags
 * outside `<script>`/`<style>`/`<!-- -->` into declarative `data-rm-img` / `data-rm-video` / `data-rm-audio`
 * attributes BEFORE the iframe parses them, avoiding offline CSP failures while routing strictly through
 * the Host-authorized RPC media bridge.
 */
export function rewriteRawLocalMediaTags(html: string): string {
  if (!/<(?:img|video|audio)\b/i.test(html)) return html;
  const rewriteChunk = (chunk: string): string =>
    chunk.replace(RAW_MEDIA_TAG_RE, (full, rawTag: string, attrs: string) => {
      const tag = rawTag.toLowerCase();
      const targetAttr = tag === "img" ? "data-rm-img" : tag === "video" ? "data-rm-video" : "data-rm-audio";
      if (new RegExp(`\\b${targetAttr}\\b`, "i").test(attrs)) return full;
      const srcMatch = RAW_MEDIA_SRC_RE.exec(attrs);
      if (!srcMatch) return full;
      const quote = srcMatch[1] !== undefined ? '"' : "'";
      const val = (srcMatch[1] ?? srcMatch[2] ?? "").trim();
      if (!val || val.includes("${") || val.includes("{{")) return full;
      if (/^(?:data:|blob:|https?:|\/\/|#)/i.test(val)) return full;
      const extOk =
        val.startsWith("genui-asset:") ||
        (tag === "img"
          ? LOCAL_IMAGE_EXT_RE.test(val)
          : tag === "video"
            ? LOCAL_VIDEO_EXT_RE.test(val)
            : LOCAL_AUDIO_EXT_RE.test(val));
      if (!extOk) return full;
      const nextAttrs = attrs.replace(RAW_MEDIA_SRC_RE, `${targetAttr}=${quote}${val}${quote}`);
      return `<${rawTag}${nextAttrs}>`;
    });

  let out = "";
  let cursor = 0;
  for (const m of html.matchAll(NON_MARKUP_BLOCK_RE)) {
    const idx = m.index ?? 0;
    if (idx > cursor) out += rewriteChunk(html.slice(cursor, idx));
    out += m[0];
    cursor = idx + m[0].length;
  }
  if (cursor < html.length) out += rewriteChunk(html.slice(cursor));
  return out;
}

function prepareGenuiUserHtml(html: string, hasReact: boolean): string {
  const bridged = rewriteRawLocalMediaTags(html);
  if (!bridged.includes("<script") && !bridged.includes("<SCRIPT")) return bridged;
  return bridged.replace(SCRIPT_TAG_RE, (full, attrs: string, body: string) => {
    const srcMatch = SCRIPT_SRC_RE.exec(attrs);
    const srcVal = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "").trim();
    if (srcVal && /^https?:\/\//i.test(srcVal)) {
      // Blocked by offline `connect-src 'none'`; drop cleanly to avoid noisy CSP errors.
      return "";
    }
    const typeMatch = SCRIPT_TYPE_RE.exec(attrs);
    const rawType = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? "").trim().toLowerCase();
    const isBabelOrJsx = rawType === "text/babel" || rawType === "text/jsx" || rawType === "text/tsx";
    const isPlainJs = !rawType || rawType === "text/javascript" || rawType === "application/javascript";
    if (!isBabelOrJsx && !(hasReact && isPlainJs && JSX_IN_SCRIPT_RE.test(body))) {
      return full;
    }
    try {
      const compiled = transpileGenuiJsxScript(body);
      const nextAttrs = isBabelOrJsx ? attrs.replace(SCRIPT_TYPE_RE, "").trim() : attrs.trim();
      const openTag = nextAttrs ? `<script ${nextAttrs}>` : "<script>";
      return `${openTag}${escapeInlineScript(compiled)}</script>`;
    } catch {
      return full;
    }
  });
}

/**
 * Shared ES5-compatible table runtime injected into BOTH live sandboxed GenUI iframes and
 * standalone HTML exports so sorting, search, copy, sticky headers, CJK-safe column sizing,
 * slash/token break hints, scroll-edge fades, complex-table guards, bare/Markdown table
 * wrapping, and narrow-pane / H5 Table↔Cards switching stay 100% identical everywhere.
 */
const GENUI_TABLE_RUNTIME_JS = `
  function createGenuiTableRuntime(ctx) {
    var stateApi = ctx.stateApi;
    var lbl = ctx.lbl;
    var renderIconSvg = ctx.renderIconSvg;
    var scheduleMeasure = ctx.scheduleMeasure || function() {};
    var onCopy = ctx.onCopy || function() {};
    var escapeAttr = ctx.escapeAttr;
    var isStreamOpen = typeof ctx.isStreamOpen === "function" ? ctx.isStreamOpen : function() { return false; };
    var computeNodeSig = typeof ctx.computeNodeSig === "function" ? ctx.computeNodeSig : function() { return ""; };
    var tableSeq = 0;

    function parseSortNumeric(text) {
      var cleaned = String(text || "")
        .trim()
        .replace(/[,$€£¥\\s]/g, "")
        .replace(/(?:req\\/s|ops\\/s|rps|qps|\\/(?:s|min)|ms|us|ns|kib|mib|gib|kb|mb|gb|tb|px|pt|em|rem|hz|khz|mhz|ghz|s|b|x|%)+$/i, "");
      if (!cleaned || !/^-?\\d+(?:\\.\\d+)?$/.test(cleaned)) return NaN;
      return parseFloat(cleaned);
    }

    function visualTextLen(str) {
      var s = String(str || "").replace(/\\s+/g, " ").trim();
      var n = 0;
      for (var i = 0; i < s.length; i++) n += s.charCodeAt(i) > 0x2e7f ? 1.75 : 1;
      return n;
    }

    function hasLongToken(str) {
      var parts = String(str || "").split(/\\s+/);
      for (var i = 0; i < parts.length; i++) {
        if (parts[i].length >= 20) return true;
      }
      return false;
    }

    function renderSortIconSvg() {
      return '<svg class="rm-sort-svg" width="11" height="14" viewBox="0 0 12 14" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="rm-sort-up" d="M3.2 5.4L6 2.6l2.8 2.8"/><path class="rm-sort-down" d="M3.2 8.6L6 11.4l2.8-2.8"/></svg>';
    }

    function insertCodeBreakHints(tableEl) {
      var codes = tableEl.querySelectorAll("tbody td code, tbody th code, tfoot td code");
      for (var i = 0; i < codes.length; i++) {
        var codeEl = codes[i];
        if (codeEl.childNodes.length !== 1 || codeEl.firstChild.nodeType !== 3) continue;
        var txt = codeEl.firstChild.nodeValue || "";
        if (txt.length < 16) continue;
        var words = txt.split(/\\s+/);
        var hasUnbrokenLong = false;
        for (var w = 0; w < words.length; w++) {
          if (words[w].length >= 28 && !/[\\/&?|=,;.]/.test(words[w])) {
            hasUnbrokenLong = true;
            break;
          }
        }
        if (hasUnbrokenLong) codeEl.classList.add("is-code-break");
        var splitRe = txt.length >= 24 ? /([\\/&?|=,;.])/ : /([\\/&?|=,;])/;
        if (!splitRe.test(txt)) continue;
        var parts = txt.split(splitRe);
        if (parts.length <= 1) continue;
        var frag = document.createDocumentFragment();
        for (var p = 0; p < parts.length; p++) {
          var seg = parts[p];
          if (!seg) continue;
          frag.appendChild(document.createTextNode(seg));
          if (seg.length === 1 && splitRe.test(seg) && p < parts.length - 1) {
            frag.appendChild(document.createElement("wbr"));
          }
        }
        codeEl.textContent = "";
        codeEl.appendChild(frag);
      }
    }

    function rowCells(row) {
      return (row && row.cells) ? row.cells : (row ? row.querySelectorAll("td,th") : []);
    }

    function bindScrollHints(shell, scroll) {
      var head = scroll.classList.contains("is-sticky-y") && scroll.querySelector(":scope > table > thead");
      var sections = head ? Array.from(scroll.querySelectorAll(":scope > table > :is(tbody,tfoot)")) : [];
      function update() {
        var maxLeft = scroll.scrollWidth - scroll.clientWidth;
        // A caption scrolls away before the whole header group sticks. Read
        // all section edges before writing so tall tables need one layout pass.
        if (head) {
          var pinned = scroll.scrollTop > 0 && !shell.closest(".is-card-view");
          var bottom = pinned ? head.getBoundingClientRect().bottom : 0;
          var cuts = sections.map(function(section) {
            return pinned ? bottom - section.getBoundingClientRect().top : 0;
          });
          sections.forEach(function(section, i) {
            section.style.clipPath = cuts[i] > 0 ? "inset(" + cuts[i] + "px 0 0)" : "";
          });
        }
        shell.classList.toggle("is-scroll-l", maxLeft > 3 && scroll.scrollLeft > 2);
        shell.classList.toggle("is-scroll-r", maxLeft > 3 && scroll.scrollLeft < maxLeft - 2);
      }
      scroll.addEventListener("scroll", update, { passive: true });
      if (typeof ResizeObserver !== "undefined") {
        try { new ResizeObserver(update).observe(scroll); } catch (_) {}
      }
      return update;
    }

    function tableToMarkdown(headerTexts, rows) {
      function clean(s) {
        return String(s || "").replace(/\\s+/g, " ").trim().replace(/\\|/g, "\\\\|");
      }
      var lines = [];
      if (headerTexts.length > 0) {
        lines.push("| " + headerTexts.map(clean).join(" | ") + " |");
        lines.push("| " + headerTexts.map(function() { return "---"; }).join(" | ") + " |");
      }
      for (var r = 0; r < rows.length; r++) {
        var cs = rowCells(rows[r]);
        var cols = [];
        for (var c = 0; c < cs.length; c++) cols.push(clean(cs[c].textContent || ""));
        lines.push("| " + cols.join(" | ") + " |");
      }
      return lines.join("\\n");
    }

    function hydrateSmartTables(rootEl) {
      var scope = rootEl || document;
      if (!scope || !scope.querySelectorAll) return;
      var hosts = scope.querySelectorAll("[data-rm-table]:not([data-rm-table-ready])");
      for (var i = 0; i < hosts.length; i++) {
        (function(host) {
          if (isStreamOpen(host)) return;
          var origSig = computeNodeSig(host);
          if (origSig) host.__rmOrigSig = origSig;
          host.setAttribute("data-rm-table-ready", "1");
          var table = host.tagName === "TABLE" ? host : host.querySelector("table");
          if (!table) return;
          table.setAttribute("data-rm-plain-ready", "1");
          var tbody = (table.tBodies && table.tBodies[0]) || table.querySelector("tbody");
          if (!tbody) return;
          var rawRows = tbody.rows || tbody.querySelectorAll("tr");
          var origRows = Array.prototype.slice.call(rawRows || []);
          if (origRows.length === 0) return;

          table.classList.add("rm-table");
          if (host.getAttribute("data-compact") === "true") table.classList.add("is-compact");

          var thead = table.tHead || table.querySelector("thead");
          var theadRows = thead ? thead.querySelectorAll("tr") : [];
          var hasMultiRowHead = theadRows.length > 1;
          var hasMergedCells = Boolean(table.querySelector("th[colspan], th[rowspan], td[colspan], td[rowspan]"));
          var isComplex = hasMultiRowHead || hasMergedCells;
          var ths = (!hasMultiRowHead && thead) ? thead.querySelectorAll("th") : [];
          var headerTexts = [];
          for (var hi = 0; hi < ths.length; hi++) {
            headerTexts.push((ths[hi].textContent || "").replace(/\\s+/g, " ").trim());
          }

          var tblKey = "__rm_tbl_" + (host.getAttribute("data-state-key") || (++tableSeq));
          var saved = stateApi.get(tblKey, null);
          var query = saved && typeof saved.q === "string" ? saved.q : "";
          var sortCol = (!isComplex && saved && typeof saved.sortCol === "number") ? saved.sortCol : -1;
          var sortDir = (!isComplex && saved && (saved.sortDir === "asc" || saved.sortDir === "desc")) ? saved.sortDir : "";
          var userViewMode = (saved && (saved.view === "table" || saved.view === "cards")) ? saved.view : "";

          var sortable = !isComplex && host.getAttribute("data-sortable") !== "false" && ths.length > 0;
          var searchableAttr = host.getAttribute("data-searchable");
          var searchable = searchableAttr === "true" || (searchableAttr !== "false" && origRows.length >= 6);
          var copyAttr = host.getAttribute("data-copyable");
          var explicitCopyable = copyAttr === "true";
          var allowCopy = copyAttr !== "false";
          var titleAttr = String(host.getAttribute("data-title") || "").trim();
          var mobilePref = String(host.getAttribute("data-mobile") || "").trim().toLowerCase();
          var canCardView = !isComplex && ths.length >= 3 && mobilePref !== "scroll";

          var wrap = document.createElement("div");
          wrap.className = "rm-tbl-wrap" + (sortable ? " is-sortable" : "");
          var bar = document.createElement("div");
          bar.className = "rm-tbl-bar";
          if (titleAttr) {
            var tEl = document.createElement("div");
            tEl.className = "rm-tbl-title";
            tEl.textContent = titleAttr;
            bar.appendChild(tEl);
          }
          var searchInput = null;
          if (searchable) {
            var sBox = document.createElement("div");
            sBox.className = "rm-tbl-search-box";
            var sIc = document.createElement("span");
            sIc.className = "rm-tbl-search-ic";
            sIc.innerHTML = renderIconSvg("search", { size: 13 });
            searchInput = document.createElement("input");
            searchInput.type = "search";
            searchInput.className = "rm-tbl-search";
            searchInput.value = query;
            searchInput.placeholder = String(host.getAttribute("data-search-placeholder") || lbl("filterRows", "Filter rows…"));
            sBox.appendChild(sIc);
            sBox.appendChild(searchInput);
            bar.appendChild(sBox);
          }

          var barRight = document.createElement("div");
          barRight.className = "rm-tbl-bar-r";

          var viewSeg = document.createElement("div");
          viewSeg.className = "rm-seg rm-tbl-view-seg";
          viewSeg.hidden = true;
          var btnTableView = document.createElement("button");
          btnTableView.type = "button";
          btnTableView.textContent = lbl("tableView", "Table");
          var btnCardView = document.createElement("button");
          btnCardView.type = "button";
          btnCardView.textContent = lbl("cardView", "Cards");
          viewSeg.appendChild(btnTableView);
          viewSeg.appendChild(btnCardView);
          barRight.appendChild(viewSeg);

          var copyBtn = null;
          if (allowCopy) {
            copyBtn = document.createElement("button");
            copyBtn.type = "button";
            copyBtn.className = "rm-btn is-ghost is-sm rm-tbl-copy-btn";
            copyBtn.setAttribute("aria-label", lbl("copyTable", "Copy Markdown"));
            copyBtn.title = lbl("copyTable", "Copy Markdown");
            copyBtn.innerHTML = renderIconSvg("copy", { size: 12 }) + '<span class="rm-tbl-copy-lbl">' + escapeAttr(lbl("copy", "Copy")) + "</span>";
            barRight.appendChild(copyBtn);
          }

          var countEl = document.createElement("span");
          countEl.className = "rm-tbl-count";
          barRight.appendChild(countEl);
          bar.appendChild(barRight);

          var shell = document.createElement("div");
          shell.className = "rm-tbl-shell";
          var scroll = document.createElement("div");
          scroll.className = "rm-tbl-scroll";
          var maxHAttr = String(host.getAttribute("data-max-height") || "").trim();
          if (maxHAttr && maxHAttr !== "none") {
            scroll.style.maxHeight = maxHAttr;
            scroll.classList.add("is-sticky-y");
          } else if (!ctx.inline && maxHAttr !== "none" && origRows.length >= 14) {
            scroll.style.maxHeight = "460px";
            scroll.classList.add("is-sticky-y");
          }
          if (host === table && table.parentNode) {
            table.parentNode.insertBefore(wrap, table);
            scroll.appendChild(table);
          } else {
            scroll.appendChild(table);
            host.appendChild(wrap);
          }
          shell.appendChild(scroll);
          wrap.appendChild(bar);
          wrap.appendChild(shell);

          var emptyEl = document.createElement("div");
          emptyEl.className = "rm-tbl-empty";
          emptyEl.hidden = true;
          var emptyMsg = document.createElement("span");
          emptyMsg.textContent = lbl("noMatchingRows", "No matching rows");
          var clearBtn = document.createElement("button");
          clearBtn.type = "button";
          clearBtn.className = "rm-btn is-sm";
          clearBtn.textContent = lbl("clearFilter", "Clear filter");
          clearBtn.hidden = true;
          emptyEl.appendChild(emptyMsg);
          emptyEl.appendChild(clearBtn);
          scroll.appendChild(emptyEl);

          insertCodeBreakHints(table);
          var proseCols = 0;
          var hasColgroup = Boolean(table.querySelector("colgroup col[style], colgroup col[width]"));
          if (!isComplex && ths.length >= 2) {
            for (var pc = 0; pc < ths.length; pc++) {
              var pth = ths[pc];
              var nonEmpty = 0;
              var numHits = 0;
              var maxLen = 0;
              var sumLen = 0;
              var colLongTok = false;
              var colHasCode = false;
              for (var pr = 0; pr < origRows.length; pr++) {
                var cell = rowCells(origRows[pr])[pc];
                if (!cell) continue;
                if (headerTexts[pc] && !cell.getAttribute("data-label")) {
                  cell.setAttribute("data-label", headerTexts[pc]);
                }
                var txt = (cell.textContent || "").trim();
                if (!txt) continue;
                nonEmpty++;
                if (!isNaN(parseSortNumeric(txt))) numHits++;
                var vl = visualTextLen(txt);
                if (vl > maxLen) maxLen = vl;
                sumLen += vl;
                if (hasLongToken(txt)) colLongTok = true;
                if (cell.querySelector("code")) colHasCode = true;
              }
              var tfoot = table.tFoot || table.querySelector("tfoot");
              if (tfoot) {
                var fRows = tfoot.rows || tfoot.querySelectorAll("tr");
                for (var fr = 0; fr < fRows.length; fr++) {
                  var fc = rowCells(fRows[fr])[pc];
                  if (fc && headerTexts[pc] && !fc.getAttribute("data-label")) {
                    fc.setAttribute("data-label", headerTexts[pc]);
                  }
                }
              }
              var avgLen = nonEmpty > 0 ? sumLen / nonEmpty : 0;
              var isNumericCol = nonEmpty > 0 && numHits === nonEmpty;
              var explicitAlign = Boolean(pth.style.textAlign || pth.getAttribute("align") || pth.classList.contains("is-num"));
              if (isNumericCol && !explicitAlign) {
                pth.classList.add("is-num");
                for (var nr = 0; nr < origRows.length; nr++) {
                  var ncell = rowCells(origRows[nr])[pc];
                  if (ncell) ncell.classList.add("is-num");
                }
              }
              var explicitWidth = hasColgroup || Boolean(pth.style.width || pth.style.minWidth || pth.getAttribute("width"));
              if (!explicitWidth && !isNumericCol) {
                if (pc === 0) {
                  if (avgLen <= 6 && maxLen <= 10) pth.classList.add("is-col-tight");
                  else if (colHasCode && maxLen >= 18) { pth.classList.add("is-col-prose"); proseCols++; }
                  else if (maxLen <= 30) pth.classList.add("is-col-lead");
                  else { pth.classList.add("is-col-prose"); proseCols++; }
                } else {
                  if (maxLen <= 12 && !colLongTok) pth.classList.add("is-col-compact");
                  else if (maxLen <= 36 && !colLongTok) pth.classList.add("is-col-mid");
                  else { pth.classList.add("is-col-prose"); proseCols++; }
                }
              } else if (!isNumericCol && (maxLen > 36 || colLongTok)) {
                proseCols++;
              }
            }
          }

          function saveState() {
            stateApi.set(tblKey, { q: query, sortCol: sortCol, sortDir: sortDir, view: userViewMode });
          }

          var sortBtns = [];
          if (sortable) {
            for (var c = 0; c < ths.length; c++) {
              (function(th, colIdx) {
                th.classList.add("is-sortable");
                th.setAttribute("aria-sort", "none");
                var btn = document.createElement("button");
                btn.type = "button";
                btn.className = "rm-tbl-sort-btn";
                var lblSpan = document.createElement("span");
                while (th.firstChild) lblSpan.appendChild(th.firstChild);
                var ic = document.createElement("span");
                ic.className = "rm-tbl-sort-ic";
                ic.innerHTML = renderSortIconSvg();
                btn.appendChild(lblSpan);
                btn.appendChild(ic);
                th.appendChild(btn);
                sortBtns.push({ btn: btn, th: th, colIdx: colIdx });
                btn.addEventListener("click", function() {
                  if (sortCol !== colIdx) { sortCol = colIdx; sortDir = "asc"; }
                  else if (sortDir === "asc") { sortDir = "desc"; }
                  else { sortCol = -1; sortDir = ""; }
                  saveState();
                  apply();
                });
              })(ths[c], c);
            }
          }

          var updateScrollHints = bindScrollHints(shell, scroll);
          var lastOverflowWidth = 0;
          var lastVisibleRows = origRows;

          function syncResponsiveMode() {
            var cw = wrap.clientWidth || (typeof window !== "undefined" && window.innerWidth ? window.innerWidth - 8 : 0);
            var currentlyOverflows = false;
            if (!wrap.classList.contains("is-card-view")) {
              var sw = Math.max(scroll.scrollWidth || 0, table.scrollWidth || 0);
              var scw = scroll.clientWidth || cw;
              currentlyOverflows = scw > 0 && sw > scw + 12;
              if (currentlyOverflows) {
                if (sw > lastOverflowWidth) lastOverflowWidth = sw;
              } else if (cw > 0 && cw <= 520) {
                lastOverflowWidth = 0;
              }
            }
            var isNarrow = cw > 0 && cw <= 520;
            var overflows = currentlyOverflows || (lastOverflowWidth > cw + 12);
            var showToggle = canCardView && isNarrow && (overflows || mobilePref === "cards" || userViewMode === "cards");
            var wantCards = showToggle && (
              userViewMode === "cards" ||
              (!userViewMode && (mobilePref === "cards" || (mobilePref !== "scroll" && proseCols >= 2)))
            );
            viewSeg.hidden = !showToggle;
            btnTableView.setAttribute("aria-pressed", wantCards ? "false" : "true");
            btnCardView.setAttribute("aria-pressed", wantCards ? "true" : "false");
            var prevCards = wrap.classList.contains("is-card-view");
            wrap.classList.toggle("is-card-view", wantCards);
            bar.hidden = !(searchable || titleAttr || explicitCopyable || showToggle);
            updateScrollHints();
            if (prevCards !== wantCards) scheduleMeasure();
          }

          btnTableView.addEventListener("click", function() {
            userViewMode = "table";
            saveState();
            syncResponsiveMode();
            scheduleMeasure();
          });
          btnCardView.addEventListener("click", function() {
            userViewMode = "cards";
            saveState();
            syncResponsiveMode();
            scheduleMeasure();
          });

          if (copyBtn) {
            var copyTimer = null;
            copyBtn.addEventListener("click", function() {
              var md = tableToMarkdown(headerTexts, lastVisibleRows);
              onCopy(md, titleAttr || lbl("copyTable", "Copy Markdown"));
              copyBtn.innerHTML = renderIconSvg("check", { size: 12 }) + '<span class="rm-tbl-copy-lbl">' + escapeAttr(lbl("copy", "Copy")) + "</span>";
              if (copyTimer) clearTimeout(copyTimer);
              copyTimer = setTimeout(function() {
                copyTimer = null;
                if (copyBtn.isConnected) {
                  copyBtn.innerHTML = renderIconSvg("copy", { size: 12 }) + '<span class="rm-tbl-copy-lbl">' + escapeAttr(lbl("copy", "Copy")) + "</span>";
                }
              }, 1400);
            });
          }

          clearBtn.addEventListener("click", function() {
            query = "";
            if (searchInput) {
              searchInput.value = "";
              searchInput.focus();
            }
            saveState();
            apply();
          });

          if (typeof ResizeObserver !== "undefined") {
            try { new ResizeObserver(syncResponsiveMode).observe(wrap); } catch (_) {}
          }
          if (typeof window !== "undefined") {
            window.addEventListener("resize", syncResponsiveMode, { passive: true });
          }

          function apply() {
            var qLow = query.trim().toLowerCase();
            var visible = origRows.filter(function(row) {
              if (!qLow) return true;
              return (row.textContent || "").toLowerCase().indexOf(qLow) !== -1;
            });
            if (!isComplex && sortCol >= 0 && (sortDir === "asc" || sortDir === "desc")) {
              var factor = sortDir === "asc" ? 1 : -1;
              visible.sort(function(a, b) {
                var ca = rowCells(a)[sortCol];
                var cb = rowCells(b)[sortCol];
                var ta = (ca ? ca.textContent : "") || "";
                var tb = (cb ? cb.textContent : "") || "";
                var na = parseSortNumeric(ta);
                var nb = parseSortNumeric(tb);
                if (!isNaN(na) && !isNaN(nb)) return (na - nb) * factor;
                return ta.trim().localeCompare(tb.trim(), undefined, { numeric: true, sensitivity: "base" }) * factor;
              });
            }
            for (var b = 0; b < sortBtns.length; b++) {
              var sb = sortBtns[b];
              var activeDir = sb.colIdx === sortCol ? sortDir : "";
              sb.btn.setAttribute("data-sort", activeDir);
              sb.th.classList.toggle("is-sorted", Boolean(activeDir));
              sb.th.setAttribute("aria-sort", activeDir === "asc" ? "ascending" : activeDir === "desc" ? "descending" : "none");
            }
            lastVisibleRows = visible;
            tbody.innerHTML = "";
            for (var r = 0; r < visible.length; r++) tbody.appendChild(visible[r]);
            emptyEl.hidden = visible.length !== 0;
            clearBtn.hidden = !(visible.length === 0 && Boolean(qLow));
            countEl.textContent = qLow
              ? visible.length + " / " + origRows.length + " " + lbl("rows", "rows")
              : origRows.length + " " + lbl("rows", "rows");
            syncResponsiveMode();
            scheduleMeasure();
          }

          if (searchInput) {
            searchInput.addEventListener("input", function() {
              query = searchInput.value;
              saveState();
              apply();
            });
          }
          stateApi.onChange(function(changedKey) {
            if (changedKey && changedKey !== tblKey) return;
            var next = stateApi.get(tblKey, null);
            if (!next || typeof next !== "object") return;
            var changed = false;
            if (typeof next.q === "string" && next.q !== query) { query = next.q; if (searchInput) searchInput.value = query; changed = true; }
            if (!isComplex && typeof next.sortCol === "number" && next.sortCol !== sortCol) { sortCol = next.sortCol; changed = true; }
            if (!isComplex && typeof next.sortDir === "string" && next.sortDir !== sortDir) { sortDir = next.sortDir; changed = true; }
            if ((next.view === "table" || next.view === "cards" || next.view === "") && next.view !== userViewMode) { userViewMode = next.view; changed = true; }
            if (changed && wrap.isConnected) apply();
          });
          apply();
          if (typeof requestAnimationFrame === "function") requestAnimationFrame(syncResponsiveMode);
        })(hosts[i]);
      }
    }

    function hydratePlainTables(rootEl) {
      var scope = rootEl || document;
      if (!scope || !scope.querySelectorAll) return;
      var tables = scope.querySelectorAll("table:not([data-rm-table]):not([data-rm-plain-ready]):not(.rm-code-table):not(.rm-diff-table)");
      for (var i = 0; i < tables.length; i++) {
        var tbl = tables[i];
        if (isStreamOpen(tbl)) continue;
        var origTblSig = computeNodeSig(tbl);
        tbl.setAttribute("data-rm-plain-ready", "1");
        if (typeof tbl.closest === "function" && tbl.closest("[data-rm-table], .rm-tbl-scroll, .rm-code-card, .rm-diff-card")) {
          continue;
        }
        tbl.classList.add("rm-table");
        insertCodeBreakHints(tbl);
        if (typeof tbl.closest === "function" && tbl.closest(".rm-table-wrap")) {
          continue;
        }
        if (!tbl.parentNode) continue;
        var shell = document.createElement("div");
        shell.className = "rm-tbl-shell";
        if (origTblSig) {
          shell.__rmOrigSig = origTblSig;
          shell.setAttribute("data-rm-morph-wrap", "TABLE");
        }
        var scroll = document.createElement("div");
        scroll.className = "rm-tbl-scroll";
        tbl.parentNode.insertBefore(shell, tbl);
        scroll.appendChild(tbl);
        shell.appendChild(scroll);
        var upd = bindScrollHints(shell, scroll);
        if (typeof requestAnimationFrame === "function") requestAnimationFrame(upd);
      }
    }

    return {
      hydrateSmartTables: hydrateSmartTables,
      hydratePlainTables: hydratePlainTables,
    };
  }
`;

function buildGenuiBridgeScript(
  nonce: string,
  initialSnapshot: RamulusVisualSnapshot,
  runtimeErrorTemplate: string,
  mermaidLoadingLabel: string,
  mermaidZoomLabel: string,
  initialState?: Record<string, string>,
  labels?: Record<string, string>,
  options: { inline?: boolean | undefined; streamMode?: boolean } = {},
): string {
  const payload = serializeInlineScriptJson({
    nonce,
    snapshot: initialSnapshot,
    initialState: initialState ?? {},
    labels: labels ?? {},
    runtimeErrorTemplate,
    mermaidLoadingLabel,
    mermaidZoomLabel,
    icons: ICON_PATHS,
    streamMode: options.streamMode ?? false,
    inline: options.inline ?? false,
  });
  return `(function(global){
  var cfg = ${payload};
  var nonce = cfg.nonce;
  var ICONS = cfg.icons || {};
  var LABELS = cfg.labels || {};
  function lbl(key, fallback) {
    return (LABELS && typeof LABELS[key] === "string" && LABELS[key]) ? LABELS[key] : fallback;
  }
  var listeners = [];
  var stateListeners = [];
  var current = cfg.snapshot;
  var rpcSeq = 0;
  var rpcPending = Object.create(null);
  var mermaidBindings = [];
  var imagePromiseCache = Object.create(null);
  var imageDataCache = Object.create(null);
  var imageAnyCache = Object.create(null);
  var mediaPromiseCache = Object.create(null);
  var mediaUrlCache = Object.create(null);
  var playbackSequence = 0;
  var expandedVideo = null;
  var attachVideoParts = ${attachMediaParts};
  var bindGestures = ${bindVideoGestures};
  var makeVideoPreview = ${createVideoPreview};
  var createFullscreenRequest = ${createVideoFullscreenRequest};
  var fullscreenElement = ${fullscreenElement};
  var exitFullscreen = ${exitFullscreen};
  function leaveVideoFullscreen() {
    exitFullscreen(document).catch(function() {
      sendAction("toast", {text: lbl("fullscreenFailed", "Could not exit fullscreen"), kind: "err"});
    });
  }
  var animateVideoProgress = ${followVideoProgress};
  var createdBlobUrls = [];
  var compareSeq = 0;
  var showcaseSeq = 0;
  var discSeq = 0;

  // Persistent per-surface state map synchronized with the Workbench host (survives reloads,
  // tab switches, virtual-scroll recycling, and inline <-> fullscreen modal handoff).
  var persistedMap = Object.create(null);
  if (cfg.initialState && typeof cfg.initialState === "object") {
    var initKeys = Object.keys(cfg.initialState);
    for (var ik = 0; ik < initKeys.length; ik++) {
      var initK = initKeys[ik];
      if (typeof cfg.initialState[initK] === "string") persistedMap[initK] = cfg.initialState[initK];
    }
  }
  function postStatePatch(patch) {
    try {
      parent.postMessage({ __ramulusGenuiState: true, nonce: nonce, patch: patch }, "*");
    } catch (_) {}
  }
  function notifyStateListeners(changedKey) {
    for (var i = 0; i < stateListeners.length; i++) {
      try { stateListeners[i](changedKey || null); } catch (_) {}
    }
    try {
      global.dispatchEvent(new CustomEvent("ramulus:state", { detail: { key: changedKey || null } }));
    } catch (_) {}
  }
  function applyRemoteStateSync(nextEntries) {
    if (!nextEntries || typeof nextEntries !== "object") return;
    persistedMap = Object.create(null);
    var ks = Object.keys(nextEntries);
    for (var i = 0; i < ks.length; i++) {
      if (typeof nextEntries[ks[i]] === "string") persistedMap[ks[i]] = nextEntries[ks[i]];
    }
    notifyStateListeners(null);
  }
  function stateGetRaw(k) {
    var key = String(k);
    return Object.prototype.hasOwnProperty.call(persistedMap, key) ? persistedMap[key] : null;
  }
  function stateSetRaw(k, v) {
    var key = String(k);
    var val = String(v);
    if (persistedMap[key] === val) return;
    persistedMap[key] = val;
    var setObj = {};
    setObj[key] = val;
    postStatePatch({ set: setObj });
    notifyStateListeners(key);
  }
  function stateRemoveRaw(k) {
    var key = String(k);
    if (!Object.prototype.hasOwnProperty.call(persistedMap, key)) return;
    delete persistedMap[key];
    postStatePatch({ remove: [key] });
    notifyStateListeners(key);
  }
  function stateClearRaw() {
    persistedMap = Object.create(null);
    postStatePatch({ clear: true });
    notifyStateListeners(null);
  }
  var JSON_PREFIX = "__rm_json:";
  var stateApi = {
    get: function(key, fallback) {
      var raw = stateGetRaw(key);
      if (raw === null) return fallback;
      if (raw.indexOf(JSON_PREFIX) === 0) {
        try { return JSON.parse(raw.slice(JSON_PREFIX.length)); } catch (_) { return fallback; }
      }
      return raw;
    },
    set: function(key, value) {
      if (value === undefined) { stateRemoveRaw(key); return; }
      try { stateSetRaw(key, JSON_PREFIX + JSON.stringify(value)); } catch (_) {}
    },
    remove: function(key) { stateRemoveRaw(key); },
    clear: function() { stateClearRaw(); },
    all: function() {
      var out = {};
      var ks = Object.keys(persistedMap);
      for (var i = 0; i < ks.length; i++) {
        var k = ks[i];
        if (k.indexOf("__rm_") === 0) continue;
        out[k] = stateApi.get(k);
      }
      return out;
    },
    onChange: function(fn) {
      if (typeof fn !== "function") return function(){};
      stateListeners.push(fn);
      return function() {
        var idx = stateListeners.indexOf(fn);
        if (idx >= 0) stateListeners.splice(idx, 1);
      };
    },
  };

  // Opaque sandbox origin compatibility shims:
  // Bridge localStorage cleanly to the persistent per-surface state bag and sessionStorage to memory
  // so interactive GenUI widgets survive reloads & fullscreen transitions inside \`sandbox="allow-scripts allow-forms"\`.
  function createPersistentStorage() {
    return {
      get length() { return Object.keys(persistedMap).length; },
      key: function(i) { var ks = Object.keys(persistedMap); return i >= 0 && i < ks.length ? ks[i] : null; },
      getItem: function(k) { return stateGetRaw(k); },
      setItem: function(k, v) { stateSetRaw(k, v); },
      removeItem: function(k) { stateRemoveRaw(k); },
      clear: function() { stateClearRaw(); },
    };
  }
  function createMemoryStorage() {
    var map = Object.create(null);
    return {
      get length() { return Object.keys(map).length; },
      key: function(i) { var ks = Object.keys(map); return i >= 0 && i < ks.length ? ks[i] : null; },
      getItem: function(k) { var key = String(k); return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null; },
      setItem: function(k, v) { map[String(k)] = String(v); },
      removeItem: function(k) { delete map[String(k)]; },
      clear: function() { map = Object.create(null); },
    };
  }
  ["localStorage", "sessionStorage"].forEach(function(prop) {
    try {
      var s = global[prop];
      if (!s) throw new Error("unavailable");
      s.getItem("__rm_probe__");
    } catch (_) {
      try {
        Object.defineProperty(global, prop, {
          value: prop === "localStorage" ? createPersistentStorage() : createMemoryStorage(),
          configurable: true,
          enumerable: true,
        });
      } catch (_) {}
    }
  });
  try {
    if (global.history) {
      ["pushState", "replaceState"].forEach(function(fnName) {
        var orig = global.history[fnName];
        if (typeof orig === "function") {
          global.history[fnName] = function() {
            try { return orig.apply(global.history, arguments); } catch (_) { return undefined; }
          };
        }
      });
    }
  } catch (_) {}

  function escapeAttr(s) {
    return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  var OPEN_WIDGET_ANCESTOR_SEL = "[data-rm-stream-open='1'][data-rm-mermaid],[data-rm-stream-open='1'][data-rm-showcase],[data-rm-stream-open='1'][data-rm-compare],[data-rm-stream-open='1'][data-rm-table],[data-rm-stream-open='1'][data-rm-disclosure],[data-rm-stream-open='1'][data-rm-code],[data-rm-stream-open='1'][data-rm-diff]";
  function isStreamOpen(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute("data-rm-stream-open") === "1") return true;
    if (typeof el.closest === "function" && el.closest(OPEN_WIDGET_ANCESTOR_SEL)) return true;
    return false;
  }
  function computeNodeSig(el) {
    if (!el || el.nodeType !== 1) return "";
    var had = Boolean(el.classList && el.classList.contains("rm-stream-enter"));
    if (had) el.classList.remove("rm-stream-enter");
    var sig = el.outerHTML || "";
    if (had) el.classList.add("rm-stream-enter");
    return sig;
  }

  function renderIconSvg(name, opts) {
    var d = typeof name === "string" ? ICONS[name] : "";
    if (!d) return "";
    var o = opts && typeof opts === "object" ? opts : {};
    var sz = typeof o.size === "number" && o.size > 0 ? o.size : 15;
    var sw = typeof o.strokeWidth === "number" && o.strokeWidth > 0 ? o.strokeWidth : 1.7;
    var cls = o.className ? "rm-ic " + escapeAttr(o.className) : "rm-ic";
    var aria = o.label ? ' role="img" aria-label="' + escapeAttr(o.label) + '"' : ' aria-hidden="true"';
    return '<svg class="' + cls + '" width="' + sz + '" height="' + sz + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + sw + '" stroke-linecap="round" stroke-linejoin="round"' + aria + '><path d="' + d + '"/></svg>';
  }

  function hydrateIcons(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-ic]:not([data-rm-ic-ready])");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (isStreamOpen(el)) continue;
      var origSig = computeNodeSig(el);
      if (origSig) el.__rmOrigSig = origSig;
      var name = el.getAttribute("data-rm-ic");
      el.setAttribute("data-rm-ic-ready", "1");
      if (!name || !ICONS[name]) continue;
      var sz = parseFloat(el.getAttribute("data-size") || "");
      var label = el.getAttribute("aria-label") || el.getAttribute("data-label") || "";
      el.innerHTML = renderIconSvg(name, { size: isFinite(sz) && sz > 0 ? sz : 15, label: label || undefined });
    }
  }

  function rpcCall(method, payloadObj, progress) {
    return new Promise(function(resolve, reject) {
      var id = "rpc-" + (++rpcSeq);
      var timeoutMs = method === "loadMedia" || method === "mediaPart" ? 120000 : method === "loadImage" ? 45000 : 20000;
      // A native save dialog or a large transfer may outlive a preview request.
      var timer = method === "downloadMedia" ? null : setTimeout(function() {
        if (rpcPending[id]) {
          delete rpcPending[id];
          reject(new Error("RPC timeout: " + method));
        }
      }, timeoutMs);
      rpcPending[id] = { resolve: resolve, reject: reject, timer: timer, progress: progress };
      try {
        parent.postMessage({ __ramulusGenuiRpc: true, nonce: nonce, callId: id, method: method, payload: payloadObj || {} }, "*");
      } catch (err) {
        clearTimeout(timer);
        delete rpcPending[id];
        reject(err);
      }
    });
  }

  function resolveEl(elOrId) {
    return typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
  }

  function showLoadingDots(el, label) {
    el.setAttribute("role", "status");
    el.setAttribute("aria-label", label);
    el.innerHTML = '<span class="loading-dots" aria-hidden="true"><span></span><span></span><span></span></span>';
  }
  function renderMermaidInto(el, code, track) {
    if (!el || typeof code !== "string" || !code.trim()) return Promise.resolve("");
    var trimmed = code.trim();
    if (!el.classList.contains("rm-mermaid")) el.classList.add("rm-mermaid");
    if (!el.querySelector("svg")) {
      var pending = document.createElement("span");
      showLoadingDots(pending, cfg.mermaidLoadingLabel || "Rendering diagram…");
      el.replaceChildren(pending);
    }
    if (track) {
      var found = false;
      for (var i = mermaidBindings.length - 1; i >= 0; i--) {
        if (!mermaidBindings[i].el.isConnected) {
          mermaidBindings.splice(i, 1);
          continue;
        }
        if (mermaidBindings[i].el === el) {
          mermaidBindings[i].code = trimmed;
          found = true;
        }
      }
      if (!found) mermaidBindings.push({ el: el, code: trimmed });
    }
    return rpcCall("mermaid", { code: trimmed }).then(function(res) {
      if (res && typeof res.svg === "string" && el.isConnected) {
        el.innerHTML = res.svg;
        if (el.getAttribute("data-no-zoom") !== "true") {
          el.classList.add("is-zoomable");
          if (!el.title) el.title = cfg.mermaidZoomLabel || "Click to zoom diagram";
          if (!el.__rmMermaidZoomWired) {
            el.__rmMermaidZoomWired = true;
            el.addEventListener("click", function() {
              var svgEl = el.querySelector("svg");
              if (svgEl && global.ramulus && typeof global.ramulus.openLightbox === "function") {
                global.ramulus.openLightbox(svgEl, deriveMediaName(el, "diagram.svg"));
              }
            });
          }
        }
        scheduleMeasure();
        return res.svg;
      }
      return "";
    }).catch(function(err) {
      if (el.isConnected) {
        el.textContent = (err && err.message) ? String(err.message) : "Diagram render error";
      }
      return "";
    });
  }

  function refreshMermaidDiagrams() {
    for (var i = mermaidBindings.length - 1; i >= 0; i--) {
      var entry = mermaidBindings[i];
      if (!entry.el || !entry.el.isConnected) {
        mermaidBindings.splice(i, 1);
        continue;
      }
      renderMermaidInto(entry.el, entry.code, false);
    }
  }

  function hydrateDeclarativeMermaid() {
    var nodes = document.querySelectorAll("[data-rm-mermaid]:not([data-rm-mermaid-ready])");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (isStreamOpen(el)) continue;
      var origSig = computeNodeSig(el);
      if (origSig) el.__rmOrigSig = origSig;
      el.setAttribute("data-rm-mermaid-ready", "1");
      var code = el.getAttribute("data-rm-mermaid") || el.textContent || "";
      if (code.trim()) renderMermaidInto(el, code, true);
    }
  }

  var IMAGE_RPC_CONCURRENCY = 4;
  var imageRpcActive = 0;
  var imageRpcQueue = [];
  function enqueueImageRpc(priority, taskFn) {
    return new Promise(function(resolve, reject) {
      var job = { priority: priority, taskFn: taskFn, resolve: resolve, reject: reject };
      var inserted = false;
      for (var i = 0; i < imageRpcQueue.length; i++) {
        if (priority > imageRpcQueue[i].priority) {
          imageRpcQueue.splice(i, 0, job);
          inserted = true;
          break;
        }
      }
      if (!inserted) imageRpcQueue.push(job);
      drainImageRpcQueue();
    });
  }
  function drainImageRpcQueue() {
    while (imageRpcActive < IMAGE_RPC_CONCURRENCY && imageRpcQueue.length > 0) {
      var job = imageRpcQueue.shift();
      imageRpcActive++;
      (function(j) {
        Promise.resolve().then(j.taskFn).then(function(val) {
          imageRpcActive--;
          drainImageRpcQueue();
          j.resolve(val);
        }, function(err) {
          imageRpcActive--;
          drainImageRpcQueue();
          j.reject(err);
        });
      })(job);
    }
  }

  function loadImageViaHost(rawPath, opts) {
    var trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) return Promise.reject(new Error("Empty image path"));
    if (trimmed.toLowerCase().indexOf("data:image/") === 0) {
      return Promise.resolve({ url: trimmed, name: "image", path: "" });
    }
    var maxEdge = opts && typeof opts.maxEdge === "number" && isFinite(opts.maxEdge) ? Math.round(opts.maxEdge) : 960;
    var allowLarge = Boolean(opts && opts.allowLarge);
    var force = Boolean(opts && opts.force);
    var key = trimmed + "::" + maxEdge + (allowLarge ? "::large" : "");
    if (!force && imageDataCache[key]) return Promise.resolve(imageDataCache[key]);
    if (!force && imagePromiseCache[key]) return imagePromiseCache[key];
    var priority = (allowLarge || force ? 10000 : 0) + maxEdge;
    var p = enqueueImageRpc(priority, function() {
      return rpcCall("loadImage", {
        path: trimmed,
        maxEdge: maxEdge,
        allowLarge: allowLarge,
        force: force,
      });
    }).then(function(res) {
      delete imagePromiseCache[key];
      if (!res || typeof res.url !== "string") throw new Error("Image unavailable");
      var out = { url: res.url, name: res.name || trimmed.split(/[\\\\/]/).pop() || "image", path: res.path || trimmed, maxEdge: maxEdge };
      imageDataCache[key] = out;
      if (!imageAnyCache[trimmed] || maxEdge >= imageAnyCache[trimmed].maxEdge) imageAnyCache[trimmed] = out;
      return out;
    }, function(err) {
      delete imagePromiseCache[key];
      throw err;
    });
    imagePromiseCache[key] = p;
    return p;
  }

  function showImageFallback(img, rawPath, err, maxEdge) {
    if (!img || !img.isConnected) return;
    img.setAttribute("data-rm-img-state", "error");
    var isRelayGate = Boolean(err && err.code === "relay_large_media");
    if (img.parentNode) {
      clearImageFallback(img);
      var fb = document.createElement("div");
      fb.className = "rm-img-fallback";
      if (rawPath.toLowerCase().indexOf("data:") !== 0) fb.title = rawPath;
      var msg = document.createElement("span");
      msg.className = "rm-img-fallback-msg";
      msg.textContent = isRelayGate
        ? lbl("relayLargeMediaTitle", "Large file paused on Free Relay")
        : (img.getAttribute("alt") || rawPath.split(/[\\\\/]/).pop() || "Image") + " · " + lbl("previewUnavailable", "Preview unavailable");
      if (!isRelayGate && img.closest(".rm-shot-frame")) msg.textContent = lbl("previewUnavailable", "Preview unavailable");
      fb.appendChild(msg);
      if (rawPath && rawPath.toLowerCase().indexOf("data:image/") !== 0) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = isRelayGate ? "rm-btn is-primary is-sm" : "rm-btn is-sm";
        btn.textContent = isRelayGate
          ? lbl("relayLargeMediaLoad", "Load over Relay")
          : lbl("retry", "Retry");
        btn.addEventListener("click", function(ev) {
          ev.stopPropagation();
          if (!img.isConnected) return;
          clearImageFallback(img);
          img.removeAttribute("src");
          img.setAttribute("data-rm-img-state", "loading");
          loadImageViaHost(rawPath, { maxEdge: maxEdge || 960, allowLarge: isRelayGate, force: true }).then(function(res) {
            if (!img.isConnected) return;
            applyImageUrl(img, res.url, rawPath, true, maxEdge || 960);
          }).catch(function(retryErr) {
            if (!img.isConnected) return;
            showImageFallback(img, rawPath, retryErr, maxEdge || 960);
          });
        });
        fb.appendChild(btn);
      }
      img.__rmFallback = fb;
      img.parentNode.insertBefore(fb, img.nextSibling);
    }
    scheduleMeasure();
  }

  function clearImageFallback(img) {
    if (img.__rmFallback) img.__rmFallback.remove();
    img.__rmFallback = null;
  }

  function applyImageUrl(img, url, rawPath, markReady, maxEdge) {
    var seq = (img.__rmImgSeq || 0) + 1;
    img.__rmImgSeq = seq;
    var current = function() { return img.isConnected && img.__rmImgSeq === seq; };
    // Never replace a usable thumbnail with a broken upgrade. Decode first,
    // then publish ready only after the visible image has actually loaded.
    var warm = img.getAttribute("src");
    function failed() {
      if (!current()) return;
      if (imageAnyCache[rawPath] && imageAnyCache[rawPath].url === url) delete imageAnyCache[rawPath];
      var key = rawPath + "::" + maxEdge;
      if (imageDataCache[key] && imageDataCache[key].url === url) delete imageDataCache[key];
      if (warm && warm !== url) {
        if (img.getAttribute("src") === warm && img.naturalWidth) {
          img.setAttribute("data-rm-img-state", "ready");
        } else {
          img.removeAttribute("src");
          applyImageUrl(img, warm, rawPath, true, maxEdge);
        }
        return;
      }
      showImageFallback(img, rawPath, null, maxEdge);
    }
    function commit() {
      if (!current()) return;
      img.onerror = failed;
      img.onload = function() {
        if (!current()) return;
        clearImageFallback(img);
        if (markReady) img.setAttribute("data-rm-img-state", "ready");
        hydrateZoomableMedia(document.body);
        scheduleMeasure();
      };
      img.src = url;
    }
    if (!warm) img.setAttribute("data-rm-img-state", "loading");
    img.decoding = "async";
    if (warm && warm !== url) {
      var probe = new Image();
      probe.onerror = failed;
      probe.onload = function() {
        if (typeof probe.decode === "function") probe.decode().then(commit, function() { if (probe.naturalWidth) commit(); else failed(); });
        else commit();
      };
      probe.src = url;
    } else commit();
  }

  function hydrateLocalImages(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var imgs = scope.querySelectorAll("img[data-rm-img]:not([data-rm-img-state])");
    for (var i = 0; i < imgs.length; i++) {
      (function(img) {
        if (isStreamOpen(img)) return;
        var rawPath = String(img.getAttribute("data-rm-img") || "").trim();
        if (!rawPath) return;
        var maxEdgeAttr = parseInt(img.getAttribute("data-max-edge") || "", 10);
        var maxEdge = isFinite(maxEdgeAttr) && maxEdgeAttr >= 240 ? maxEdgeAttr : 960;
        var anyWarm = imageAnyCache[rawPath];
        var hasWarmPreview = false;
        if (anyWarm && anyWarm.url) {
          if (anyWarm.maxEdge >= maxEdge) {
            applyImageUrl(img, anyWarm.url, rawPath, true, maxEdge);
            return;
          }
          hasWarmPreview = true;
          applyImageUrl(img, anyWarm.url, rawPath, false, maxEdge);
          img.setAttribute("data-rm-img-state", "upgrading");
        } else {
          // Keep the element src-less while the Host RPC is in flight. The loading state is
          // rendered by CSS, so a transparent 1×1 GIF can never flash as a fake cover image.
          if (img.getAttribute("src")) img.removeAttribute("src");
          img.setAttribute("data-rm-img-state", "loading");
        }
        loadImageViaHost(rawPath, { maxEdge: maxEdge }).then(function(res) {
          if (!img.isConnected) return;
          applyImageUrl(img, res.url, rawPath, true, maxEdge);
        }).catch(function(err) {
          if (!img.isConnected) return;
          if (hasWarmPreview && anyWarm && anyWarm.url) {
            applyImageUrl(img, anyWarm.url, rawPath, true, maxEdge);
            return;
          }
          showImageFallback(img, rawPath, err, maxEdge);
        });
      })(imgs[i]);
    }
  }

  function createCompareNode(opts) {
    var beforeSrc = String(opts.before || "").trim();
    var afterSrc = String(opts.after || "").trim();
    var beforeLbl = String(opts.beforeLabel || lbl("before", "Before"));
    var afterLbl = String(opts.afterLabel || lbl("after", "After"));
    var maxEdge = typeof opts.maxEdge === "number" ? opts.maxEdge : 1080;
    var stateKey = opts.stateKey || null;
    var wrap = document.createElement("div");
    wrap.className = "rm-cmp-wrap";
    var savedCmp = stateKey ? stateApi.get(stateKey, null) : null;
    var mode = (savedCmp && (savedCmp.mode === "wipe" || savedCmp.mode === "split")) ? savedCmp.mode : "wipe";
    var pos = (savedCmp && typeof savedCmp.pos === "number" && isFinite(savedCmp.pos)) ? Math.max(0, Math.min(100, savedCmp.pos)) : 50;
    function saveCmpState() {
      if (stateKey) stateApi.set(stateKey, { mode: mode, pos: Math.round(pos) });
    }

    function makeImg(src, alt, cls) {
      var img = document.createElement("img");
      img.className = cls;
      img.alt = alt;
      img.setAttribute("data-no-zoom", "true");
      img.setAttribute("data-rm-img", src);
      img.setAttribute("data-max-edge", String(maxEdge));
      return img;
    }

    function openPairLightbox(startIdx) {
      var items = [];
      if (beforeSrc) items.push(beforeSrc.toLowerCase().indexOf("data:image/") === 0 ? { src: beforeSrc, name: beforeLbl } : { path: beforeSrc, name: beforeLbl });
      if (afterSrc) items.push(afterSrc.toLowerCase().indexOf("data:image/") === 0 ? { src: afterSrc, name: afterLbl } : { path: afterSrc, name: afterLbl });
      if (items.length > 0 && global.ramulus) global.ramulus.openLightbox(items, startIdx || 0);
    }

    var body = document.createElement("div");
    var bar = document.createElement("div");
    bar.className = "rm-cmp-bar";
    var seg = document.createElement("div");
    seg.className = "rm-seg";
    var bWipe = document.createElement("button");
    bWipe.type = "button";
    bWipe.textContent = lbl("wipe", "Wipe");
    var bSplit = document.createElement("button");
    bSplit.type = "button";
    bSplit.textContent = lbl("sideBySide", "Side by side");
    seg.appendChild(bWipe);
    seg.appendChild(bSplit);
    bar.appendChild(seg);

    var zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "rm-btn is-ghost is-sm";
    zoomBtn.innerHTML = renderIconSvg("fullscreen", { size: 13 }) + "<span>" + escapeAttr(lbl("zoom", "Zoom")) + "</span>";
    zoomBtn.addEventListener("click", function() { openPairLightbox(1); });
    bar.appendChild(zoomBtn);

    function renderMode() {
      bWipe.setAttribute("aria-pressed", mode === "wipe" ? "true" : "false");
      bSplit.setAttribute("aria-pressed", mode === "split" ? "true" : "false");
      body.innerHTML = "";
      if (mode === "split") {
        var grid = document.createElement("div");
        grid.className = "rm-cmp-split";
        var p1 = document.createElement("div");
        p1.className = "rm-cmp-pane";
        var l1 = document.createElement("span");
        l1.className = "rm-badge";
        l1.textContent = beforeLbl;
        var i1 = makeImg(beforeSrc, beforeLbl, "rm-zoomable");
        i1.addEventListener("click", function() { openPairLightbox(0); });
        p1.appendChild(l1);
        p1.appendChild(i1);
        var p2 = document.createElement("div");
        p2.className = "rm-cmp-pane";
        var l2 = document.createElement("span");
        l2.className = "rm-badge is-ok";
        l2.textContent = afterLbl;
        var i2 = makeImg(afterSrc, afterLbl, "rm-zoomable");
        i2.addEventListener("click", function() { openPairLightbox(1); });
        p2.appendChild(l2);
        p2.appendChild(i2);
        grid.appendChild(p1);
        grid.appendChild(p2);
        body.appendChild(grid);
      } else {
        var stage = document.createElement("div");
        stage.className = "rm-cmp-stage";
        stage.style.setProperty("--rm-pos", pos + "%");
        stage.appendChild(makeImg(afterSrc, afterLbl, "rm-cmp-after"));
        var bLayer = document.createElement("div");
        bLayer.className = "rm-cmp-before-layer";
        bLayer.appendChild(makeImg(beforeSrc, beforeLbl, ""));
        stage.appendChild(bLayer);
        var lb1 = document.createElement("span");
        lb1.className = "rm-glass-pill rm-cmp-lbl is-before";
        lb1.textContent = beforeLbl;
        var lb2 = document.createElement("span");
        lb2.className = "rm-glass-pill rm-cmp-lbl is-after";
        lb2.textContent = afterLbl;
        stage.appendChild(lb1);
        stage.appendChild(lb2);

        var line = document.createElement("div");
        line.className = "rm-cmp-line";
        line.setAttribute("role", "slider");
        line.setAttribute("tabindex", "0");
        line.setAttribute("aria-label", lbl("dragCompare", "Drag to compare before and after"));
        line.setAttribute("aria-valuemin", "0");
        line.setAttribute("aria-valuemax", "100");
        line.setAttribute("aria-valuenow", String(Math.round(pos)));
        var knob = document.createElement("span");
        knob.className = "rm-glass-pill rm-cmp-knob";
        knob.innerHTML = renderIconSvg("compare", { size: 14 });
        line.appendChild(knob);
        stage.appendChild(line);

        function setPos(next) {
          pos = Math.max(0, Math.min(100, next));
          stage.style.setProperty("--rm-pos", pos + "%");
          line.setAttribute("aria-valuenow", String(Math.round(pos)));
        }
        function posFromClientX(cx) {
          var r = stage.getBoundingClientRect();
          if (!r || r.width <= 0) return;
          setPos(((cx - r.left) / r.width) * 100);
        }
        var dragging = false;
        line.addEventListener("pointerdown", function(ev) {
          dragging = true;
          try { line.setPointerCapture(ev.pointerId); } catch (_) {}
          posFromClientX(ev.clientX);
        });
        line.addEventListener("pointermove", function(ev) {
          if (!dragging) return;
          posFromClientX(ev.clientX);
        });
        line.addEventListener("pointerup", function() { if (dragging) { dragging = false; saveCmpState(); } });
        line.addEventListener("pointercancel", function() { if (dragging) { dragging = false; saveCmpState(); } });
        stage.addEventListener("click", function(ev) {
          if (ev.target && ev.target.closest && ev.target.closest(".rm-cmp-line")) return;
          posFromClientX(ev.clientX);
          saveCmpState();
        });
        line.addEventListener("keydown", function(ev) {
          if (ev.key === "ArrowLeft") { ev.preventDefault(); setPos(pos - 5); saveCmpState(); }
          else if (ev.key === "ArrowRight") { ev.preventDefault(); setPos(pos + 5); saveCmpState(); }
          else if (ev.key === "Home") { ev.preventDefault(); setPos(0); saveCmpState(); }
          else if (ev.key === "End") { ev.preventDefault(); setPos(100); saveCmpState(); }
        });
        body.appendChild(stage);
      }
      hydrateLocalImages(body);
      scheduleMeasure();
    }

    bWipe.addEventListener("click", function() { if (mode !== "wipe") { mode = "wipe"; saveCmpState(); renderMode(); } });
    bSplit.addEventListener("click", function() { if (mode !== "split") { mode = "split"; saveCmpState(); renderMode(); } });
    if (stateKey) {
      stateApi.onChange(function(changedKey) {
        if (changedKey && changedKey !== stateKey) return;
        var next = stateApi.get(stateKey, null);
        if (!next || typeof next !== "object") return;
        var changed = false;
        if ((next.mode === "wipe" || next.mode === "split") && next.mode !== mode) { mode = next.mode; changed = true; }
        if (typeof next.pos === "number" && isFinite(next.pos) && Math.abs(next.pos - pos) >= 1) { pos = Math.max(0, Math.min(100, next.pos)); changed = true; }
        if (changed && wrap.isConnected) renderMode();
      });
    }
    wrap.appendChild(body);
    wrap.appendChild(bar);
    renderMode();
    return wrap;
  }

  function hydrateCompareWidgets(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-compare]:not([data-rm-compare-ready])");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (isStreamOpen(el)) continue;
      var origSig = computeNodeSig(el);
      if (origSig) el.__rmOrigSig = origSig;
      el.setAttribute("data-rm-compare-ready", "1");
      var imgs = el.querySelectorAll("img");
      var before = el.getAttribute("data-before") || (imgs[0] ? (imgs[0].getAttribute("data-rm-img") || imgs[0].getAttribute("src") || "") : "");
      var after = el.getAttribute("data-after") || (imgs[1] ? (imgs[1].getAttribute("data-rm-img") || imgs[1].getAttribute("src") || "") : "");
      if (!before || !after) continue;
      var beforeLbl = el.getAttribute("data-before-label") || (imgs[0] ? imgs[0].getAttribute("alt") : "") || lbl("before", "Before");
      var afterLbl = el.getAttribute("data-after-label") || (imgs[1] ? imgs[1].getAttribute("alt") : "") || lbl("after", "After");
      el.innerHTML = "";
      var cmpKey = "__rm_cmp_" + (el.getAttribute("data-state-key") || (++compareSeq));
      el.appendChild(createCompareNode({ before: before, after: after, beforeLabel: beforeLbl, afterLabel: afterLbl, stateKey: cmpKey }));
    }
  }

  function hydrateShowcases(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var hosts = scope.querySelectorAll("[data-rm-showcase]:not([data-rm-showcase-ready])");
    for (var h = 0; h < hosts.length; h++) {
      (function(host) {
        if (isStreamOpen(host)) return;
        var origSig = computeNodeSig(host);
        if (origSig) host.__rmOrigSig = origSig;
        host.setAttribute("data-rm-showcase-ready", "1");
        var shotNodes = host.querySelectorAll("[data-rm-shot]");
        if (!shotNodes || shotNodes.length === 0) return;
        var shots = [];
        for (var i = 0; i < shotNodes.length; i++) {
          var n = shotNodes[i];
          var innerImg = n.querySelector("img");
          var src = String(n.getAttribute("data-src") || (innerImg ? (innerImg.getAttribute("data-rm-img") || innerImg.getAttribute("src") || "") : "")).trim();
          if (!src) continue;
          var before = String(n.getAttribute("data-before") || "").trim();
          var figcap = n.querySelector("figcaption");
          var noteEl = n.querySelector("p");
          var caption = String(n.getAttribute("data-title") || (figcap ? figcap.textContent : "") || (innerImg ? innerImg.getAttribute("alt") : "") || src.split(/[\\\\/]/).pop() || "Shot " + (i + 1)).trim();
          var note = String(n.getAttribute("data-note") || (noteEl ? noteEl.textContent : "") || "").trim();
          var group = String(n.getAttribute("data-group") || "").trim();
          var tagsRaw = String(n.getAttribute("data-tags") || "").trim();
          var tags = tagsRaw ? tagsRaw.split(/[,，|]/).map(function(s) { return s.trim(); }).filter(Boolean) : [];
          if (group && tags.indexOf(group) === -1) tags.unshift(group);
          var status = String(n.getAttribute("data-status") || "").trim().toLowerCase();
          var fileRef = String(n.getAttribute("data-file") || "").trim();
          shots.push({
            src: src,
            before: before,
            beforeLabel: String(n.getAttribute("data-before-label") || lbl("before", "Before")),
            afterLabel: String(n.getAttribute("data-after-label") || lbl("after", "After")),
            caption: caption,
            note: note,
            group: group,
            tags: tags,
            status: status,
            file: fileRef,
          });
        }
        for (var r = shotNodes.length - 1; r >= 0; r--) {
          if (shotNodes[r].parentNode) shotNodes[r].parentNode.removeChild(shotNodes[r]);
        }
        if (shots.length === 0) return;

        var groupOrder = [];
        var groupCounts = Object.create(null);
        for (var g = 0; g < shots.length; g++) {
          var grp = shots[g].group;
          if (!grp) continue;
          if (!groupCounts[grp]) { groupCounts[grp] = 0; groupOrder.push(grp); }
          groupCounts[grp]++;
        }

        var scStateKey = "__rm_sc_" + (host.getAttribute("data-state-key") || (++showcaseSeq));
        var savedSc = stateApi.get(scStateKey, null);
        var defaultLayout = String(host.getAttribute("data-layout") || "").toLowerCase();
        var viewMode = (savedSc && (savedSc.viewMode === "grid" || savedSc.viewMode === "spotlight"))
          ? savedSc.viewMode
          : ((defaultLayout === "grid" || defaultLayout === "spotlight")
            ? defaultLayout
            : (shots.length >= 4 ? "spotlight" : "grid"));
        var activeGroup = (savedSc && typeof savedSc.activeGroup === "string" && (savedSc.activeGroup === "__all__" || groupCounts[savedSc.activeGroup]))
          ? savedSc.activeGroup
          : "__all__";
        var activeIdx = (savedSc && typeof savedSc.activeIdx === "number" && isFinite(savedSc.activeIdx))
          ? Math.max(0, Math.floor(savedSc.activeIdx))
          : 0;
        function saveScState() {
          stateApi.set(scStateKey, { viewMode: viewMode, activeGroup: activeGroup, activeIdx: activeIdx });
        }

        var root = document.createElement("div");
        root.className = "rm-sc-root";
        if (host.children.length > 0) root.style.marginTop = "12px";

        var bar = document.createElement("div");
        bar.className = "rm-sc-bar";
        var filtersEl = document.createElement("div");
        filtersEl.className = "rm-sc-filters";

        var seg = document.createElement("div");
        seg.className = "rm-seg";
        var bSpot = document.createElement("button");
        bSpot.type = "button";
        bSpot.textContent = lbl("spotlight", "Spotlight");
        var bGrid = document.createElement("button");
        bGrid.type = "button";
        bGrid.textContent = lbl("grid", "Grid");
        seg.appendChild(bSpot);
        seg.appendChild(bGrid);

        var bodyEl = document.createElement("div");
        bodyEl.className = "rm-stack";

        function filteredShots() {
          if (activeGroup === "__all__") return shots;
          return shots.filter(function(s) { return s.group === activeGroup; });
        }

        function openGalleryAt(list, idx) {
          var lb = [];
          for (var i = 0; i < list.length && lb.length < 24; i++) {
            var it = list[i];
            var isData = it.src.toLowerCase().indexOf("data:image/") === 0;
            lb.push(isData ? { src: it.src, name: it.caption } : { path: it.src, name: it.caption });
          }
          if (lb.length > 0 && global.ramulus) global.ramulus.openLightbox(lb, Math.max(0, Math.min(lb.length - 1, idx)));
        }

        function statusClass(st) {
          if (st === "ok" || st === "pass" || st === "passed") return "is-ok";
          if (st === "fixed" || st === "accent") return "is-fixed";
          if (st === "warn" || st === "warning") return "is-warn";
          if (st === "err" || st === "fail" || st === "failed") return "is-err";
          return "";
        }

        function makeBoundImg(src, alt, cls, maxEdge) {
          var img = document.createElement("img");
          img.className = cls;
          img.alt = alt;
          img.setAttribute("data-no-zoom", "true");
          img.setAttribute("data-rm-img", src);
          img.setAttribute("data-max-edge", String(maxEdge || 960));
          return img;
        }

        function renderFilters() {
          filtersEl.innerHTML = "";
          if (groupOrder.length < 2) return;
          var allBtn = document.createElement("button");
          allBtn.type = "button";
          allBtn.className = "rm-sc-filter";
          allBtn.setAttribute("aria-pressed", activeGroup === "__all__" ? "true" : "false");
          allBtn.innerHTML = "<span>" + escapeAttr(lbl("all", "All")) + '</span><span class="rm-sc-filter-cnt">' + shots.length + "</span>";
          allBtn.addEventListener("click", function() { activeGroup = "__all__"; activeIdx = 0; saveScState(); render(); });
          filtersEl.appendChild(allBtn);
          for (var i = 0; i < groupOrder.length; i++) {
            (function(grp) {
              var btn = document.createElement("button");
              btn.type = "button";
              btn.className = "rm-sc-filter";
              btn.setAttribute("aria-pressed", activeGroup === grp ? "true" : "false");
              btn.innerHTML = "<span>" + escapeAttr(grp) + '</span><span class="rm-sc-filter-cnt">' + groupCounts[grp] + "</span>";
              btn.addEventListener("click", function() { activeGroup = grp; activeIdx = 0; saveScState(); render(); });
              filtersEl.appendChild(btn);
            })(groupOrder[i]);
          }
        }

        function render() {
          var list = filteredShots();
          if (activeIdx >= list.length) activeIdx = Math.max(0, list.length - 1);
          bSpot.setAttribute("aria-pressed", viewMode === "spotlight" ? "true" : "false");
          bGrid.setAttribute("aria-pressed", viewMode === "grid" ? "true" : "false");
          renderFilters();
          bar.innerHTML = "";
          if (groupOrder.length >= 2) bar.appendChild(filtersEl);
          else {
            var sp = document.createElement("span");
            sp.className = "rm-pill num";
            sp.textContent = list.length + " " + lbl("shots", "shots");
            bar.appendChild(sp);
          }
          if (shots.length > 1) bar.appendChild(seg);
          bodyEl.innerHTML = "";

          if (viewMode === "grid") {
            var grid = document.createElement("div");
            grid.className = "rm-shot-grid";
            for (var i = 0; i < list.length; i++) {
              (function(item, idx) {
                var card = document.createElement("div");
                card.className = "rm-shot-card";
                var frame = document.createElement("div");
                frame.className = "rm-shot-frame";
                var img = makeBoundImg(item.src, item.caption, "rm-zoomable", 640);
                img.addEventListener("click", function() { openGalleryAt(list, idx); });
                frame.appendChild(img);
                if (item.tags.length > 0 || item.status) {
                  var tagPill = document.createElement("span");
                  tagPill.className = "rm-glass-pill rm-shot-tag";
                  var sc = statusClass(item.status);
                  if (sc) tagPill.innerHTML = '<i class="rm-sc-dot ' + sc + '"></i>';
                  var tagTxt = document.createElement("span");
                  tagTxt.textContent = item.tags.slice(0, 2).join(" · ") || item.status;
                  tagPill.appendChild(tagTxt);
                  frame.appendChild(tagPill);
                }
                card.appendChild(frame);
                var body = document.createElement("div");
                body.className = "rm-shot-body";
                var cap = document.createElement("div");
                cap.className = "rm-shot-cap";
                cap.textContent = item.caption;
                body.appendChild(cap);
                if (item.note) {
                  var nt = document.createElement("div");
                  nt.className = "rm-shot-note";
                  nt.textContent = item.note;
                  body.appendChild(nt);
                }
                if (item.file || item.before) {
                  var foot = document.createElement("div");
                  foot.className = "rm-shot-foot";
                  if (item.file) {
                    var fb = document.createElement("button");
                    fb.type = "button";
                    fb.className = "rm-btn is-ghost is-sm";
                    fb.innerHTML = renderIconSvg("file", { size: 12 }) + "<span>" + escapeAttr(item.file.split(/[\\\\/]/).pop() || item.file) + "</span>";
                    fb.addEventListener("click", function() { if (global.ramulus) global.ramulus.openFile(item.file); });
                    foot.appendChild(fb);
                  }
                  if (item.before) {
                    var cb = document.createElement("button");
                    cb.type = "button";
                    cb.className = "rm-btn is-ghost is-sm";
                    cb.innerHTML = renderIconSvg("compare", { size: 12 }) + "<span>" + escapeAttr(lbl("compare", "Compare")) + "</span>";
                    cb.addEventListener("click", function() { activeIdx = idx; viewMode = "spotlight"; saveScState(); render(); });
                    foot.appendChild(cb);
                  }
                  body.appendChild(foot);
                }
                card.appendChild(body);
                grid.appendChild(card);
              })(list[i], i);
            }
            bodyEl.appendChild(grid);
          } else {
            var cur = list[activeIdx];
            if (!cur) return;
            if (cur.before) {
              bodyEl.appendChild(createCompareNode({
                before: cur.before,
                after: cur.src,
                beforeLabel: cur.beforeLabel,
                afterLabel: cur.afterLabel,
                maxEdge: 1200,
                stateKey: scStateKey + "_cmp_" + activeIdx,
              }));
            } else {
              var stage = document.createElement("div");
              stage.className = "rm-sc-stage";
              var heroImg = makeBoundImg(cur.src, cur.caption, "rm-sc-stage-img rm-zoomable", 1200);
              heroImg.addEventListener("click", function() { openGalleryAt(list, activeIdx); });
              stage.appendChild(heroImg);
              var tr = document.createElement("button");
              tr.type = "button";
              tr.className = "rm-glass-pill rm-sc-hud-tr";
              tr.setAttribute("aria-label", lbl("openFullRes", "Open full resolution"));
              tr.title = lbl("openFullRes", "Open full resolution");
              tr.innerHTML = renderIconSvg("fullscreen", { size: 14 });
              tr.addEventListener("click", function() { openGalleryAt(list, activeIdx); });
              stage.appendChild(tr);

              if (list.length > 1) {
                var ePrev = document.createElement("button");
                ePrev.type = "button";
                ePrev.className = "rm-glass-pill rm-sc-edge-nav is-prev";
                ePrev.setAttribute("aria-label", lbl("prev", "Previous"));
                ePrev.innerHTML = renderIconSvg("chev", { size: 15 });
                ePrev.addEventListener("click", function(ev) { ev.stopPropagation(); activeIdx = (activeIdx - 1 + list.length) % list.length; saveScState(); render(); });
                var eNext = document.createElement("button");
                eNext.type = "button";
                eNext.className = "rm-glass-pill rm-sc-edge-nav is-next";
                eNext.setAttribute("aria-label", lbl("next", "Next"));
                eNext.innerHTML = renderIconSvg("chev", { size: 15 });
                eNext.addEventListener("click", function(ev) { ev.stopPropagation(); activeIdx = (activeIdx + 1) % list.length; saveScState(); render(); });
                stage.appendChild(ePrev);
                stage.appendChild(eNext);
              }
              bodyEl.appendChild(stage);
            }

            var meta = document.createElement("div");
            meta.className = "rm-sc-meta";
            var copy = document.createElement("div");
            copy.className = "rm-sc-copy";
            if (cur.tags.length > 0 || cur.status) {
              var tagRow = document.createElement("div");
              tagRow.className = "rm-sc-tags";
              var pill = document.createElement("span");
              pill.className = "rm-sc-tag-pill";
              var sc2 = statusClass(cur.status);
              if (sc2) pill.innerHTML = '<i class="rm-sc-dot ' + sc2 + '"></i>';
              var pillTxt = document.createElement("span");
              pillTxt.textContent = cur.tags.join(" · ") || cur.status;
              pill.appendChild(pillTxt);
              tagRow.appendChild(pill);
              copy.appendChild(tagRow);
            }
            var capEl = document.createElement("div");
            capEl.className = "rm-sc-cap";
            capEl.textContent = cur.caption;
            copy.appendChild(capEl);
            if (cur.note) {
              var noteNode = document.createElement("div");
              noteNode.className = "rm-sc-note";
              noteNode.textContent = cur.note;
              copy.appendChild(noteNode);
            }
            meta.appendChild(copy);

            var acts = document.createElement("div");
            acts.className = "rm-sc-acts";
            if (global.ramulus && typeof global.ramulus.copyImage === "function") {
              var cpImgBtn = document.createElement("button");
              cpImgBtn.type = "button";
              cpImgBtn.className = "rm-btn is-ghost is-sm";
              cpImgBtn.setAttribute("aria-label", lbl("copyImage", "Copy image"));
              cpImgBtn.title = lbl("copyImage", "Copy image");
              cpImgBtn.innerHTML = renderIconSvg("copy", { size: 13 });
              cpImgBtn.addEventListener("click", function() { global.ramulus.copyImage(cur.src, cur.caption); });
              acts.appendChild(cpImgBtn);
            }
            if (global.ramulus && typeof global.ramulus.downloadImage === "function") {
              var dlImgBtn = document.createElement("button");
              dlImgBtn.type = "button";
              dlImgBtn.className = "rm-btn is-ghost is-sm";
              dlImgBtn.setAttribute("aria-label", lbl("downloadImage", "Download original"));
              dlImgBtn.title = lbl("downloadImage", "Download original");
              dlImgBtn.innerHTML = renderIconSvg("download", { size: 13 });
              dlImgBtn.addEventListener("click", function(ev) {
                global.ramulus.downloadImage(cur.src, cur.caption, { saveAs: Boolean(ev && ev.altKey) });
              });
              acts.appendChild(dlImgBtn);
            }
            if (cur.file) {
              var fileBtn = document.createElement("button");
              fileBtn.type = "button";
              fileBtn.className = "rm-btn is-ghost is-sm";
              fileBtn.innerHTML = renderIconSvg("file", { size: 13 }) + "<span>" + escapeAttr(cur.file.split(/[\\\\/]/).pop() || cur.file) + "</span>";
              fileBtn.addEventListener("click", function() { if (global.ramulus) global.ramulus.openFile(cur.file); });
              acts.appendChild(fileBtn);
            }
            if (list.length > 1) {
              var pager = document.createElement("div");
              pager.className = "rm-sc-pager";
              var pPrev = document.createElement("button");
              pPrev.type = "button";
              pPrev.className = "is-prev";
              pPrev.setAttribute("aria-label", lbl("prev", "Previous"));
              pPrev.innerHTML = renderIconSvg("chev", { size: 13 });
              pPrev.addEventListener("click", function() { activeIdx = (activeIdx - 1 + list.length) % list.length; saveScState(); render(); });
              var cnt = document.createElement("span");
              cnt.className = "rm-sc-count";
              cnt.textContent = (activeIdx + 1) + " / " + list.length;
              var pNext = document.createElement("button");
              pNext.type = "button";
              pNext.setAttribute("aria-label", lbl("next", "Next"));
              pNext.innerHTML = renderIconSvg("chev", { size: 13 });
              pNext.addEventListener("click", function() { activeIdx = (activeIdx + 1) % list.length; saveScState(); render(); });
              pager.appendChild(pPrev);
              pager.appendChild(cnt);
              pager.appendChild(pNext);
              acts.appendChild(pager);
            }
            meta.appendChild(acts);
            bodyEl.appendChild(meta);

            if (list.length > 1) {
              var strip = document.createElement("div");
              strip.className = "rm-sc-strip";
              var activeBtn = null;
              for (var k = 0; k < list.length; k++) {
                (function(item, idx) {
                  var tb = document.createElement("button");
                  tb.type = "button";
                  tb.className = "rm-sc-thumb";
                  if (idx === activeIdx) {
                    tb.setAttribute("aria-current", "true");
                    activeBtn = tb;
                  }
                  var tf = document.createElement("div");
                  tf.className = "rm-sc-thumb-frame";
                  tf.appendChild(makeBoundImg(item.src, item.caption, "", 320));
                  var stc = statusClass(item.status);
                  if (stc) {
                    var dt = document.createElement("i");
                    dt.className = "rm-sc-dot rm-sc-thumb-dot " + stc;
                    tf.appendChild(dt);
                  }
                  var tl2 = document.createElement("span");
                  tl2.className = "rm-sc-thumb-lbl";
                  tl2.textContent = item.caption;
                  tb.appendChild(tf);
                  tb.appendChild(tl2);
                  tb.addEventListener("click", function() {
                    if (activeIdx !== idx) { activeIdx = idx; saveScState(); render(); }
                  });
                  strip.appendChild(tb);
                })(list[k], k);
              }
              bodyEl.appendChild(strip);
              if (activeBtn && typeof activeBtn.scrollIntoView === "function") {
                try { activeBtn.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" }); } catch (_) {}
              }
            }
          }

          hydrateLocalImages(bodyEl);
          scheduleMeasure();
        }

        bSpot.addEventListener("click", function() { if (viewMode !== "spotlight") { viewMode = "spotlight"; saveScState(); render(); } });
        bGrid.addEventListener("click", function() { if (viewMode !== "grid") { viewMode = "grid"; saveScState(); render(); } });
        root.setAttribute("tabindex", "-1");
        root.addEventListener("keydown", function(ev) {
          if (viewMode !== "spotlight") return;
          var list = filteredShots();
          if (list.length <= 1) return;
          if (ev.key === "ArrowLeft") { ev.preventDefault(); activeIdx = (activeIdx - 1 + list.length) % list.length; saveScState(); render(); }
          else if (ev.key === "ArrowRight") { ev.preventDefault(); activeIdx = (activeIdx + 1) % list.length; saveScState(); render(); }
        });
        stateApi.onChange(function(changedKey) {
          if (changedKey && changedKey !== scStateKey) return;
          var next = stateApi.get(scStateKey, null);
          if (!next || typeof next !== "object") return;
          var changed = false;
          if ((next.viewMode === "grid" || next.viewMode === "spotlight") && next.viewMode !== viewMode) { viewMode = next.viewMode; changed = true; }
          if (typeof next.activeGroup === "string" && (next.activeGroup === "__all__" || groupCounts[next.activeGroup]) && next.activeGroup !== activeGroup) { activeGroup = next.activeGroup; changed = true; }
          if (typeof next.activeIdx === "number" && isFinite(next.activeIdx) && Math.floor(next.activeIdx) !== activeIdx) { activeIdx = Math.max(0, Math.floor(next.activeIdx)); changed = true; }
          if (changed && root.isConnected) render();
        });

        root.appendChild(bar);
        root.appendChild(bodyEl);
        host.appendChild(root);
        render();
      })(hosts[h]);
    }
  }

  // ── Media RPC & Declarative Video / Audio Players ([data-rm-video], [data-rm-audio]) ──
  function detectMp4HasAudio(buf) {
    if (!buf || !(buf instanceof ArrayBuffer) || buf.byteLength < 12) return null;
    var b = new Uint8Array(buf);
    var end = b.byteLength;
    function cc(o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }
    function u32(o) { return (b[o] * 16777216) + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]); }
    function boxAt(o, lim) {
      if (o + 8 > lim) return null;
      var sz = u32(o), tp = cc(o + 4), hs = 8;
      if (sz === 1) {
        if (o + 16 > lim) return null;
        sz = u32(o + 8) * 4294967296 + u32(o + 12);
        hs = 16;
      } else if (sz === 0) {
        sz = lim - o;
      }
      if (!isFinite(sz) || sz < hs || o + sz > lim) return null;
      return { type: tp, size: sz, hs: hs };
    }
    var first = cc(4);
    if (first !== "ftyp" && first !== "moov" && first !== "mdat" && first !== "free" && first !== "wide" && first !== "skip") return null;
    var pos = 0, steps = 0;
    while (pos + 8 <= end && steps++ < 4096) {
      var bx = boxAt(pos, end);
      if (!bx) break;
      if (bx.type === "moov") {
        var mp = pos + bx.hs, me = pos + bx.size, sawTrack = false;
        while (mp + 8 <= me && steps++ < 4096) {
          var tr = boxAt(mp, me);
          if (!tr) break;
          if (tr.type === "trak") {
            sawTrack = true;
            var tp = mp + tr.hs, te = mp + tr.size;
            while (tp + 8 <= te && steps++ < 4096) {
              var md = boxAt(tp, te);
              if (!md) break;
              if (md.type === "mdia") {
                var dp = tp + md.hs, de = tp + md.size;
                while (dp + 8 <= de && steps++ < 4096) {
                  var hb = boxAt(dp, de);
                  if (!hb) break;
                  if (hb.type === "hdlr") {
                    var ho = dp + hb.hs + 8;
                    if (ho + 4 <= dp + hb.size && cc(ho) === "soun") return true;
                  }
                  dp += hb.size;
                }
              }
              tp += md.size;
            }
          }
          mp += tr.size;
        }
        return sawTrack ? false : null;
      }
      pos += bx.size;
    }
    return null;
  }

  function detectVideoAudioTrack(video) {
    if (!video) return null;
    if (video.audioTracks && typeof video.audioTracks.length === "number") return video.audioTracks.length > 0;
    if (typeof video.mozHasAudio === "boolean") return video.mozHasAudio;
    if (typeof video.webkitAudioDecodedByteCount === "number") {
      if (video.webkitAudioDecodedByteCount > 0) return true;
      if (typeof video.webkitVideoDecodedByteCount === "number" && video.webkitVideoDecodedByteCount > 0 && video.currentTime > 0.15) return false;
    }
    return null;
  }

  function formatMediaClock(sec) {
    if (!isFinite(sec) || sec < 0) return "0:00";
    // A final MediaSource timestamp can be microseconds short of a whole second.
    var total = Math.floor(Math.round(sec * 1000) / 1000);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    var ss = s < 10 ? "0" + s : String(s);
    if (h > 0) return h + ":" + (m < 10 ? "0" + m : String(m)) + ":" + ss;
    return m + ":" + ss;
  }

  function loadMediaViaHost(rawPath, opts) {
    var trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) return Promise.reject(new Error("Empty media path"));
    if (trimmed.toLowerCase().indexOf("data:video/") === 0 || trimmed.toLowerCase().indexOf("data:audio/") === 0) {
      return Promise.resolve({ url: trimmed, mime: trimmed.slice(5, trimmed.indexOf(";")), name: "media", path: "", kind: trimmed.toLowerCase().indexOf("data:audio/") === 0 ? "audio" : "video", size: trimmed.length, hasAudio: null });
    }
    var allowLarge = Boolean(opts && opts.allowLarge);
    var force = Boolean(opts && opts.force);
    var segmented = Boolean(opts && opts.segmented && (global.MediaSource || global.ManagedMediaSource));
    var convert = Boolean(segmented && opts.convert);
    var cacheKey = JSON.stringify([trimmed, allowLarge, segmented, convert]);
    if (!force && mediaUrlCache[cacheKey]) return Promise.resolve(mediaUrlCache[cacheKey]);
    if (!force && mediaPromiseCache[cacheKey]) return mediaPromiseCache[cacheKey];
    var p = rpcCall("loadMedia", { path: trimmed, allowLarge: allowLarge, segmented: segmented, convert: convert }).then(async function(res) {
      if (!res || (!res.blob && !res.parts)) throw new Error(lbl("mediaUnavailable", "Media unavailable"));
      var url = null;
      var detectedAudio = res.parts ? res.parts.hasAudio : null;
      if (res.blob) {
        if (res.kind === "video" && res.mime === "video/mp4") {
          var head = await res.blob.slice(0, 256 * 1024).arrayBuffer().catch(function() { return null; });
          detectedAudio = detectMp4HasAudio(head);
        }
        url = URL.createObjectURL(res.blob);
        createdBlobUrls.push(url);
      }
      var out = {
        url: url,
        parts: res.parts,
        canConvert: res.canConvert === true,
        converted: convert,
        mime: res.mime || "video/mp4",
        name: res.name || trimmed.split(/[\\\\/]/).pop() || "media",
        path: res.path || trimmed,
        kind: res.kind || "video",
        size: typeof res.size === "number" ? res.size : 0,
        hasAudio: detectedAudio,
      };
      mediaUrlCache[cacheKey] = out;
      return out;
    }).finally(function() {
      if (mediaPromiseCache[cacheKey] === p) delete mediaPromiseCache[cacheKey];
    });
    mediaPromiseCache[cacheKey] = p;
    return p;
  }

  // The frame never receives a Host URL or credential. A new MediaSource is needed for each video.
  function attachVideoSource(media, rawPath, res, fail, allowLarge) {
    function useOriginal(original) {
      media.addEventListener("error", fail, { once: true });
      media.src = original.url;
    }
    // A locally playable container can still hold an unsupported codec.
    // Try the Host decoder once, without falling back to the same Blob again.
    if (!res.parts) {
      if (!res.canConvert) { useOriginal(res); return; }
      media.addEventListener("error", recover, { once: true });
      media.src = res.url;
      return;
    }
    var recovering = false;
    function recover(reason) {
      if (recovering || !media.isConnected) return;
      recovering = true;
      media.removeEventListener("error", recover);
      // A failed transfer must not silently switch to fetching the entire movie.
      if (res.converted || reason === "preview.mediaReadFailed") { fail(new Error(reason)); return; }
      var time = media.currentTime;
      var resume = !media.paused && !media.ended;
      var rate = media.playbackRate;
      media.pause();
      media.removeAttribute("src");
      media.load();
      loadMediaViaHost(rawPath, { allowLarge: allowLarge, segmented: res.canConvert, convert: res.canConvert }).then(function(original) {
        if (!media.isConnected) return;
        media.addEventListener("loadedmetadata", function() {
          media.playbackRate = rate;
          if (time > 0) media.currentTime = Math.min(time, media.duration || Infinity);
          if (resume) media.play().catch(function() {});
        }, { once: true });
        if (res.canConvert) attachVideoSource(media, rawPath, original, fail, allowLarge);
        else useOriginal(original);
      }).catch(fail);
    }
    var Source = global.MediaSource || global.ManagedMediaSource;
    if (!Source || !Source.isTypeSupported(res.parts.mime)) { queueMicrotask(recover); return; }
    var source = new Source();
    media.addEventListener("error", recover, { once: true });
    if (Source === global.ManagedMediaSource) media.disableRemotePlayback = true;
    var url = URL.createObjectURL(source);
    var player = ++playbackSequence;
    var stop = attachVideoParts(media, source, res.parts.mime, {
      duration: res.parts.duration, partSeconds: res.parts.partSeconds,
      readPart: function(index, signal) {
        var part = { path: rawPath, player: player, index: index };
        function cancel() {
          rpcCall("cancelMediaPart", part).catch(function() {});
        }
        signal.addEventListener("abort", cancel, { once: true });
        return rpcCall("mediaPart", part).then(function(reply) { return reply.buffer; })
          .finally(function() { signal.removeEventListener("abort", cancel); });
      },
    }, recover);
    source.addEventListener("sourceclose", function() { stop(); URL.revokeObjectURL(url); }, { once: true });
    media.src = url;
  }

  // Fetch the cover independently of the clip. A broken image (including a
  // successful request with invalid bytes) must still allow a first frame.
  function prepareVideoPoster(video, path) {
    if (!path || video.poster) return;
    loadImageViaHost(path, { maxEdge: 960 }).then(function(poster) {
      if (!video.isConnected) return;
      var image = new Image();
      image.onload = function() {
        if (!video.isConnected || !video.paused || video.currentTime || video.readyState >= 2) return;
        video.poster = poster.url;
        var stage = video.closest(".rm-media-stage.is-awaiting-frame");
        if (stage) {
          stage.classList.remove("is-awaiting-frame");
          var wait = stage.querySelector(".rm-video-wait");
          if (wait && !stage.classList.contains("is-empty")) {
            wait.hidden = true;
            stage.setAttribute("aria-busy", "false");
          }
        }
      };
      image.src = poster.url;
    }).catch(function() { /* Optional cover. Preload the first frame instead. */ });
  }

  function showVideoPlaceholder(stage, wait) {
    stage.classList.add("is-awaiting-frame");
    wait.hidden = false;
    wait.setAttribute("role", "status");
    wait.setAttribute("aria-label", lbl("loadingMedia", "Loading media…"));
    var mark = document.createElement("span");
    mark.className = "rm-video-placeholder";
    mark.setAttribute("aria-hidden", "true");
    mark.innerHTML = renderIconSvg("play", { size: 22, className: "rm-video-play" });
    wait.prepend(mark);
  }

  // A video without an explicit data-poster should still open on a real frame. The
  // first decoded frame is cheap to capture at a bounded edge and avoids a generic
  // placeholder while keeping the original media source seekable.
  function captureVideoPoster(video) {
    if (!video.isConnected || !video.paused || video.currentTime || video.poster || !video.videoWidth || !video.videoHeight) return;
    var poster = videoFrameUrl(video);
    if (poster) video.poster = poster;
  }
  function videoFrameUrl(video) {
    if (!video.videoWidth || !video.videoHeight) return;
    try {
      var maxEdge = 960;
      var scale = Math.min(1, maxEdge / Math.max(video.videoWidth, video.videoHeight));
      var width = Math.max(1, Math.round(video.videoWidth * scale));
      var height = Math.max(1, Math.round(video.videoHeight * scale));
      var canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      var ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(video, 0, 0, width, height);
      return canvas.toDataURL("image/jpeg", 0.82);
    } catch (_) {
      // Some managed playback implementations do not expose a drawable frame.
    }
  }

  function mountRamulusScrubber(opts) {
    var media = opts.media;
    var isAudio = Boolean(opts.isAudio);
    var scrub = document.createElement("div");
    scrub.className = "rm-media-scrub" + (isAudio ? " is-audio" : "");
    scrub.setAttribute("role", "slider");
    scrub.setAttribute("tabindex", "0");
    scrub.setAttribute("aria-label", lbl("seek", "Seek timeline"));
    scrub.setAttribute("aria-valuemin", "0");
    scrub.setAttribute("aria-valuemax", "0");
    scrub.setAttribute("aria-valuenow", "0");

    var rail = document.createElement("div");
    rail.className = "rm-media-scrub-rail";
    var bufferedBars = [];
    var fillBar = document.createElement("span");
    fillBar.className = "rm-media-scrub-fill";
    var thumb = document.createElement("span");
    thumb.className = "rm-media-scrub-thumb";
    rail.appendChild(fillBar);
    rail.appendChild(thumb);
    if (!isAudio) opts.signal.addEventListener("abort", animateVideoProgress(media, rail), { once: true });
    scrub.appendChild(rail);

    var tip = document.createElement("span");
    tip.className = isAudio ? "rm-media-scrub-tip" : "rm-media-time-preview";
    var label = document.createElement("span");
    tip.setAttribute("aria-hidden", "true");
    tip.appendChild(label);
    scrub.appendChild(tip);
    function showPreview(pt) {
      label.textContent = formatMediaClock(pt.time);
      var edge = "var(--tip-edge, calc(" + (label.textContent.length / 2) + "ch + 12px))";
      tip.style.left = isAudio ? Math.max(6, Math.min(94, pt.pct)) + "%"
        : "clamp(" + edge + "," + pt.pct + "%,100% - " + edge + ")";
      tip.classList.add("is-show");
      if (opts.preview) opts.preview.show(tip, pt.time);
    }
    function hidePreview() {
      tip.classList.remove("is-show");
      if (opts.preview) opts.preview.hide();
    }

    var scrubbing = false;
    function getDur() {
      return isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
    }
    function pointFromX(clientX) {
      var dur = getDur();
      if (dur <= 0) return null;
      var rect = scrub.getBoundingClientRect();
      if (rect.width <= 0) return null;
      var ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return { pct: ratio * 100, time: ratio * dur };
    }
    function sync(overrideTime) {
      var dur = getDur();
      var cur = typeof overrideTime === "number" ? overrideTime : (media.currentTime || 0);
      var pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0;
      fillBar.style.width = thumb.style.left = scrubbing ? pct + "%" : "var(--swipe-position, var(--playing-position, " + pct + "%))";
      scrub.setAttribute("aria-valuemax", String(Math.round(dur)));
      scrub.setAttribute("aria-valuenow", String(Math.round(cur)));
      scrub.setAttribute("aria-valuetext", formatMediaClock(cur) + " / " + formatMediaClock(dur));
      try {
        var ranges = media.buffered;
        var count = dur > 0 && ranges ? Math.min(24, ranges.length) : 0;
        while (bufferedBars.length > count) bufferedBars.pop().remove();
        for (var i = 0; i < count; i++) {
          if (!bufferedBars[i]) {
            var bar = document.createElement("span");
            bar.className = "rm-media-scrub-buf";
            rail.insertBefore(bar, fillBar);
            bufferedBars.push(bar);
          }
          var start = ranges.start(i), end = Math.min(ranges.end(i), dur);
          bufferedBars[i].style.left = (start / dur * 100) + "%";
          bufferedBars[i].style.width = (Math.max(0, end - start) / dur * 100) + "%";
        }
      } catch (_) {}
    }

    scrub.addEventListener("pointermove", function(ev) {
      if (scrubbing || ev.pointerType === "touch") return;
      var pt = pointFromX(ev.clientX);
      if (!pt) return;
      showPreview(pt);
    });
    scrub.addEventListener("pointerleave", function() {
      if (!scrubbing) hidePreview();
    });
    var cancelDrag;
    function cancelPreview() {
      if (cancelDrag) cancelDrag();
      else hidePreview();
    }
    if (opts.signal) {
      var lifecycle = { signal: opts.signal };
      global.addEventListener("blur", cancelPreview, lifecycle);
      global.addEventListener("ramulus:motionchange", cancelPreview, lifecycle);
      document.addEventListener("visibilitychange", cancelPreview, lifecycle);
      document.addEventListener("fullscreenchange", cancelPreview, lifecycle);
      document.addEventListener("webkitfullscreenchange", cancelPreview, lifecycle);
      media.addEventListener("emptied", cancelPreview, lifecycle);
      opts.signal.addEventListener("abort", cancelPreview, { once: true });
    }
    scrub.addEventListener("pointerdown", function(ev) {
      if (ev.button !== 0 || scrubbing) return;
      var pt = pointFromX(ev.clientX);
      if (!pt) return;
      ev.preventDefault();
      ev.stopPropagation();
      scrubbing = true;
      // Hold the selected frame even if the pointer stops moving during playback.
      var resumeVideo = !isAudio && !media.paused && !media.ended;
      if (resumeVideo) media.pause();
      scrub.classList.add("is-scrubbing");
      try { scrub.setPointerCapture(ev.pointerId); } catch (_) {}
      if (isAudio) media.currentTime = pt.time;
      sync(pt.time);
      showPreview(pt);

      var pendingSeek = null;
      var latestX;
      function previewSeek() {
        pendingSeek = null;
        var mpt = pointFromX(latestX);
        if (!mpt) return;
        if (isAudio) media.currentTime = mpt.time;
        sync(mpt.time);
        showPreview(mpt);
      }
      function onMove(mv) {
        if (mv.pointerId !== ev.pointerId) return;
        latestX = mv.clientX;
        // Avoid restarting the decoder for every coalesced touch sample.
        if (isAudio) previewSeek();
        else if (pendingSeek === null) pendingSeek = requestAnimationFrame(previewSeek);
      }
      function onEnd(end) {
        if (end.pointerId !== ev.pointerId) return;
        if (pendingSeek !== null) cancelAnimationFrame(pendingSeek);
        var finalPoint = end.type === "pointerup" && pointFromX(end.clientX);
        if (finalPoint && media.currentTime !== finalPoint.time) media.currentTime = finalPoint.time;
        cancelDrag = null;
        scrubbing = false;
        if (finalPoint) rail.style.removeProperty("--playing-position");
        scrub.classList.remove("is-scrubbing");
        hidePreview();
        global.removeEventListener("pointermove", onMove);
        global.removeEventListener("pointerup", onEnd);
        global.removeEventListener("pointercancel", onEnd);
        scrub.removeEventListener("lostpointercapture", onEnd);
        sync();
        if (resumeVideo && end.type === "pointerup" && media.paused && media.currentTime < getDur()
            && media.isConnected && !document.hidden && !document.documentElement.hasAttribute("data-rm-motion-hidden")) {
          var pr = media.play();
          if (pr && pr.catch) pr.catch(function() {});
        }
      }
      cancelDrag = function() { onEnd({ pointerId: ev.pointerId, type: "pointercancel" }); };
      global.addEventListener("pointermove", onMove);
      global.addEventListener("pointerup", onEnd);
      global.addEventListener("pointercancel", onEnd);
      scrub.addEventListener("lostpointercapture", onEnd);
    });
    scrub.addEventListener("keydown", function(ev) {
      var dur = getDur();
      if (dur <= 0 || scrubbing) return;
      var next = null;
      if (ev.key === "ArrowLeft") next = Math.max(0, (media.currentTime || 0) - 5);
      else if (ev.key === "ArrowRight") next = Math.min(dur, (media.currentTime || 0) + 5);
      else if (ev.key === "Home") next = 0;
      else if (ev.key === "End") next = dur;
      if (next !== null) {
        ev.preventDefault();
        ev.stopPropagation();
        media.currentTime = next;
        sync(next);
      }
    });

    return { el: scrub, tip: tip, sync: sync, isScrubbing: function() { return scrubbing; } };
  }

  function setVideoPanel(stage, trigger) {
    var expanded = stage.querySelector('button[aria-expanded="true"]');
    var panel = stage.querySelector(".rm-transfer");
    if (panel) panel.hidden = true;
    if (expanded) expanded.setAttribute("aria-expanded", "false");
    if (trigger && trigger !== expanded) trigger.setAttribute("aria-expanded", "true");
    else if (expanded && expanded.offsetWidth) expanded.focus({ preventScroll: true });
    if (expanded || trigger) scheduleMeasure();
  }

  global.addEventListener("ramulus:motionchange", function() {
    if (!document.documentElement.hasAttribute("data-rm-motion-hidden")) return;
    document.querySelectorAll(".rm-media-stage video").forEach(function(video) {
      if (!video.paused) video.pause();
    });
  });

  function mediaDownloadButton(rawPath, title) {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "rm-media-hud-btn is-download";
    function busy(pending) {
      button.disabled = pending;
      button.setAttribute("aria-busy", String(pending));
      button.title = pending ? lbl("downloading", "Downloading") : lbl("downloadMedia", "Download original");
      button.setAttribute("aria-label", button.title);
      button.innerHTML = renderIconSvg(pending ? "reload" : "download", { size: 16 });
    }
    var panel = document.createElement("div");
    panel.className = "rm-transfer";
    panel.hidden = true;
    var summary = document.createElement("div");
    summary.className = "rm-transfer-info";
    var label = document.createElement("span");
    var percent = document.createElement("strong");
    var track = document.createElement("div");
    track.className = "rm-transfer-track";
    var fill = document.createElement("div");
    track.appendChild(fill);
    summary.append(label, percent, track);
    function action(icon, name, command) {
      var control = document.createElement("button");
      control.type = "button";
      control.className = "rm-media-hud-btn";
      control.setAttribute("aria-label", name);
      control.title = name;
      control.innerHTML = renderIconSvg(icon, { size: 18 });
      control.addEventListener("click", function(ev) {
        if (global.navigator.userActivation && !ev.isTrusted) return;
        rpcCall("controlDownload", {path:rawPath, action: command}).catch(function() {});
      });
      return control;
    }
    var pause = action("pause", lbl("pause", "Pause"), "pause");
    var resume = action("play", lbl("resumeDownload", "Resume download"), "resume");
    var cancel = action("x", lbl("cancel", "Cancel"), "cancel");
    panel.append(summary, pause, resume, cancel);
    var formatter = new Intl.NumberFormat(current.locale, {style:"percent", maximumFractionDigits:0});
    function progress(info) {
      if (!button.isConnected) return;
      var paused = info.state === "paused" || info.state === "interrupted";
      var saving = info.state === "saving";
      var status = saving ? lbl("saving","Saving…") : info.state === "interrupted" ? lbl("interrupted","Interrupted") :
        paused ? lbl("paused","Paused") : info.state === "retrying" ? lbl("retrying","Retrying") : lbl("downloading","Downloading");
      var ratio = Math.floor(info.received * 100 / info.size) / 100;
      label.textContent = status;
      percent.textContent = formatter.format(ratio);
      summary.title = status + " · " + info.received.toLocaleString(current.locale) + " / " + info.size.toLocaleString(current.locale) + " B";
      fill.style.transform = "scaleX(" + ratio + ")";
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-label", status);
      track.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
      pause.hidden = paused || saving;
      resume.hidden = !paused;
      cancel.hidden = saving;
      if (!panel.isConnected || info.state === "interrupted") {
        var stage = button.closest(".rm-media-stage");
        if (stage) setVideoPanel(stage);
        panel.hidden = false;
        if (!panel.isConnected) button.after(panel);
      }
      button.disabled = saving;
      button.title = status + " " + percent.textContent;
      button.setAttribute("aria-label",button.title);
      button.innerHTML = renderIconSvg("download", { size: 16 });
      button.setAttribute("aria-expanded", String(!panel.hidden));
    }
    // Keep a paused download operable across playback errors and retries.
    button.restoreProgress = function() {
      if (button.hasAttribute("aria-expanded")) button.after(panel);
    };
    function done(result) {
      panel.remove();
      button.removeAttribute("aria-expanded");
      busy(false);
      if (result && !result.cancelled) {
        button.innerHTML = renderIconSvg("check", {size:16});
        setTimeout(function() { if (!button.hasAttribute("aria-expanded") && !button.disabled) busy(false); }, 1800);
      } else if (!result) {
        button.title = lbl("transferFailed", "Download failed") + " · " + lbl("retry", "Retry");
        button.setAttribute("aria-label",button.title);
        button.innerHTML = renderIconSvg("reload", {size:16});
      }
    }
    busy(false);
    button.addEventListener("click", function(ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (button.disabled || (global.navigator.userActivation && !ev.isTrusted)) return;
      if (panel.isConnected) {
        var hidden = panel.hidden;
        var stage = button.closest(".rm-media-stage");
        if (stage) setVideoPanel(stage);
        panel.hidden = !hidden;
        button.setAttribute("aria-expanded",String(!panel.hidden));
        return;
      }
      busy(true);
      rpcCall("downloadMedia", { path: rawPath, title: title, saveAs: Boolean(ev.altKey) }, progress)
        .then(done, function() {done(null);});
    });
    return button;
  }

  var expandLabel = cfg.inline ? lbl("expandPreview", "Expand preview") : lbl("fullscreen", "Fullscreen");
  var expandIcon = cfg.inline ? "expandPreview" : "fullscreen";
  // A generated wrapper can still force a zero-width track or clip its
  // children. Put the expand action outside it without moving the
  // video, fetching another source or rewriting the author's layout.
  function guardVideoWidth(stage, events, options) {
    if (typeof ResizeObserver === "undefined") return;
    var fallback, frame;
    function restore() {
      if (!fallback) return;
      if (options.error) stage.appendChild(fallback);
      else fallback.remove();
      fallback = null;
      stage.classList.remove("is-folded");
      if (!options.error) stage.tabIndex = 0;
      scheduleMeasure();
    }
    function checkWidth() {
      frame = 0;
      if (events.signal.aborted) return;
      if (!stage.isConnected) { events.abort(); return; }
      // Do not fold hidden players or react to fullscreen geometry.
      if (fullscreenElement(document) === stage) return;
      if (stage.clientWidth >= 2 * 44 || !global.innerWidth || !stage.offsetHeight ||
          global.getComputedStyle(stage).visibility !== "visible") {
        restore();
        return;
      }
      if (fallback) return;
      // Reuse the real retry/consent panel on failure, including Relay's
      // explicit load action. Never retry a download just because we resized.
      fallback = options.error;
      if (!fallback) {
        fallback = document.createElement("button");
        fallback.type = "button";
        fallback.className = "rm-btn rm-video-fallback";
        fallback.setAttribute("aria-label", expandLabel + " · " + options.title);
        fallback.innerHTML = renderIconSvg("play", {size:16}) + "<span>" + escapeAttr(options.title) + "</span>" +
          renderIconSvg(expandIcon, {size:16});
        fallback.addEventListener("click", options.expand);
        stage.tabIndex = -1;
      }
      stage.classList.add("is-folded");
      document.body.appendChild(fallback);
      scheduleMeasure();
    }
    function scheduleCheck() {
      if (!frame) frame = requestAnimationFrame(checkWidth);
    }
    // Offscreen frames may not get a resize notification until they scroll
    // into view. Check after hydration, then observe actual layout changes.
    queueMicrotask(checkWidth);
    var observer = new ResizeObserver(scheduleCheck);
    observer.observe(stage);
    if (!global.innerWidth) global.addEventListener("resize", scheduleCheck, {once:true, signal:events.signal});
    events.signal.addEventListener("abort", function() {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      restore();
    }, {once:true});
  }

  function mountRamulusVideoPlayer(stage, video, opts) {
    var rawPath = opts.rawPath || "";
    var title = opts.title || lbl("video", "Video");
    var caption = opts.caption || "";
    var posterPath = opts.posterPath || "";
    var hasAudio = typeof opts.hasAudio === "boolean" ? opts.hasAudio : null;
    var waitingForSource = Boolean(opts.waitingForSource);
    var playWhenReady = false;
    var expandWhenReady = false;
    var started = false;

    video.controls = false;
    video.removeAttribute("controls");
    video.playsInline = true;
    stage.classList.remove("is-empty");
    stage.setAttribute("tabindex", "0");
    var hud = document.createElement("div");
    hud.className = "rm-media-hud";

    var header = document.createElement("div");
    header.className = "rm-video-heading";
    var back = document.createElement("button");
    back.className = "rm-media-hud-btn is-prev";
    back.type = "button";
    back.setAttribute("aria-label", lbl("exitFullscreen", "Exit fullscreen"));
    back.innerHTML = renderIconSvg("chev", { size: 24 });
    back.addEventListener("click", toggleExpanded);
    var heading = document.createElement("span");
    heading.textContent = title;
    header.append(back, heading);
    stage.appendChild(header);
    var wait = opts.loadingStatus || document.createElement("span");
    wait.className = "rm-video-wait";
    wait.setAttribute("role", "status");
    function setPending(label) {
      wait.hidden = !label;
      if (label) wait.setAttribute("aria-label", label);
      else wait.removeAttribute("aria-label");
      stage.setAttribute("aria-busy", label || waitingForSource ? "true" : "false");
    }
    function ready() {
      stage.classList.remove("is-awaiting-frame");
      if (!playWhenReady) setPending("");
    }
    if (video.readyState < 2 && !video.poster) {
      if (!opts.loadingStatus) showVideoPlaceholder(stage, wait);
      stage.setAttribute("aria-busy", "true");
    } else ready();
    video.addEventListener("waiting", function() {
      if (!video.paused && !stage.classList.contains("is-awaiting-frame") && !scrubber.isScrubbing()) setPending(lbl("buffering", "Buffering…"));
    });
    video.addEventListener("canplay", function() { if (video.readyState >= 2) ready(); });
    video.addEventListener("playing", ready);
    video.addEventListener("pause", function() { if (!stage.classList.contains("is-awaiting-frame")) ready(); });
    video.addEventListener("ended", ready);
    var events = new AbortController();
    var preview = makeVideoPreview(video);
    var scrubber = mountRamulusScrubber({ media: video, isAudio: false, preview: preview, signal: events.signal });
    var playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "rm-media-hud-btn is-primary";
    var prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "rm-media-hud-btn is-step is-prev";
    prevBtn.setAttribute("aria-label", lbl("prevFrame", "Previous frame"));
    prevBtn.title = lbl("prevFrame", "Previous frame");
    prevBtn.innerHTML = renderIconSvg("chev", { size: 13 });
    var nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "rm-media-hud-btn is-step";
    nextBtn.setAttribute("aria-label", lbl("nextFrame", "Next frame"));
    nextBtn.title = lbl("nextFrame", "Next frame");
    nextBtn.innerHTML = renderIconSvg("chev", { size: 13 });

    var muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "rm-media-hud-btn is-mute";
    if (hasAudio === false) muteBtn.hidden = true;

    var timeline = document.createElement("div");
    timeline.className = "rm-media-timeline";
    var clock = document.createElement("span");
    clock.className = "rm-media-time rm-media-clock";
    var curSpan = document.createElement("span");
    var durSpan = document.createElement("span");
    durSpan.className = "rm-media-time";
    clock.append(curSpan);
    timeline.append(clock, scrubber.el, durSpan);

    var loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "rm-media-hud-btn is-loop";
    loopBtn.setAttribute("aria-label", lbl("loop", "Loop playback"));
    loopBtn.title = lbl("loop", "Loop playback");
    loopBtn.setAttribute("aria-pressed", video.loop ? "true" : "false");
    loopBtn.innerHTML = renderIconSvg("reload", { size: 13 });

    var expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "rm-media-hud-btn is-expand";

    var tools = document.createElement("div");
    tools.className = "rm-media-tools";
    tools.append(prevBtn, nextBtn, loopBtn);
    if (opts.speedSeg) tools.appendChild(opts.speedSeg);
    var moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "rm-media-hud-btn rm-media-more";
    moreBtn.setAttribute("aria-label", lbl("more", "More actions"));
    moreBtn.setAttribute("aria-expanded", "false");
    moreBtn.innerHTML = renderIconSvg("more", { size: 18 });
    moreBtn.addEventListener("click", function() {
      stage.classList.remove("is-cover");
      setVideoPanel(stage, moreBtn);
    });
    var cover = null;
    if (opts.rateButton) {
      cover = document.createElement("button");
      cover.type = "button";
      cover.className = "rm-media-cover";
      cover.setAttribute("aria-label", lbl("play", "Play"));
      cover.innerHTML = renderIconSvg("play", { size: 24, className: "rm-video-play" });
      cover.addEventListener("click", togglePlay);
      stage.appendChild(cover);
    }
    stage.classList.toggle("is-cover", Boolean(opts.rateButton) && video.paused && !video.currentTime);
    hud.append(playBtn, timeline);
    if (opts.rateButton) hud.appendChild(opts.rateButton);
    hud.append(muteBtn, opts.downloadButton, expandBtn, moreBtn, tools);
    opts.downloadButton.restoreProgress();

    function syncPlay() {
      var playing = playWhenReady || (!video.paused && !video.ended);
      if (!video.paused) started = true;
      if (started) stage.classList.remove("is-cover");
      hud.classList.toggle("is-playing", playing);
      playBtn.setAttribute("aria-label", playing ? lbl("pause", "Pause") : lbl("play", "Play"));
      playBtn.title = playing ? lbl("pause", "Pause") : lbl("play", "Play");
      playBtn.innerHTML = renderIconSvg(playing ? "pause" : "play", { size: 14 });
    }
    function syncMute() {
      if (hasAudio === false) {
        muteBtn.hidden = true;
        return;
      }
      muteBtn.hidden = false;
      var isMuted = Boolean(video.muted || video.volume === 0);
      muteBtn.setAttribute("aria-label", isMuted ? lbl("unmute", "Unmute") : lbl("mute", "Mute"));
      muteBtn.title = isMuted ? lbl("unmute", "Unmute") : lbl("mute", "Mute");
      muteBtn.innerHTML = renderIconSvg(isMuted ? "mute" : "volume", { size: 14 });
    }
    function syncTime() {
      var currentText = formatMediaClock(video.currentTime || 0);
      if (curSpan.textContent !== currentText) curSpan.textContent = currentText;
      var durationText = formatMediaClock(video.duration || 0);
      if (durSpan.textContent !== durationText) {
        durSpan.textContent = durationText;
        clock.dataset.duration = durationText;
        clock.classList.toggle("has-hours", durationText.split(":").length === 3);
      }
      if (!scrubber.isScrubbing()) scrubber.sync();
    }
    function probeAudio() {
      if (hasAudio !== null) return;
      var det = detectVideoAudioTrack(video);
      if (typeof det === "boolean") {
        hasAudio = det;
        syncMute();
      }
    }
    function startPlayback() {
      var pr = video.play();
      if (pr && pr.catch) pr.catch(function(err) {
        if (!video.isConnected || !video.paused || (err && err.name === "AbortError")) return;
        ready();
        syncPlay();
        if (!video.currentTime && cover) stage.classList.add("is-cover");
      });
    }
    function togglePlay() {
      if (waitingForSource) {
        playWhenReady = !playWhenReady;
        setPending(playWhenReady ? lbl("buffering", "Buffering…") : video.poster ? "" : lbl("loadingMedia", "Loading media…"));
        syncPlay();
      } else if (video.paused || video.ended) {
        startPlayback();
      } else {
        video.pause();
      }
    }
    function stepBy(delta, pauseFirst) {
      if (pauseFirst && !video.paused) video.pause();
      var dur = isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      var next = Math.max(0, (video.currentTime || 0) + delta);
      if (dur > 0) next = Math.min(dur, next);
      video.currentTime = next;
      syncTime();
    }
    function isStageFullscreen() {
      return fullscreenElement(document) === stage;
    }
    function syncFullscreen() {
      var active = isStageFullscreen();
      if (!active && stage.classList.contains("is-fullscreen")) scheduleMeasure();
      stage.classList.toggle("is-fullscreen", active);
      expandBtn.title = active ? lbl("exitFullscreen", "Exit fullscreen") : expandLabel;
      expandBtn.setAttribute("aria-label", expandBtn.title);
      expandBtn.innerHTML = renderIconSvg(active ? "fullscreenExit" : expandIcon, { size: 14 });
    }
    function openExpandedPreview() {
      if (document.documentElement.hasAttribute("data-rm-motion-hidden")) return;
      // The first read may still need consent over Relay. Wait for its
      // result so the preview can also reuse the same segmented reader.
      if (waitingForSource) { expandWhenReady = true; return; }
      var wasPlaying = playWhenReady || (!video.paused && !video.ended);
      if (playWhenReady) { playWhenReady = false; syncPlay(); }
      var curTime = isFinite(video.currentTime) ? video.currentTime : 0;
      var curRate = isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
      if (!video.paused) video.pause();
      if (global.ramulus && typeof global.ramulus.openMedia === "function") {
        var playbackId = ++playbackSequence;
        expandedVideo = { id: playbackId, restore: function(state) {
          if (!video.isConnected) return;
          stage.classList.remove("is-cover");
          video.currentTime = Math.min(video.duration || Infinity, state.currentTime);
          video.loop = state.loop;
          video.muted = state.muted;
          video.volume = state.volume;
          loopBtn.setAttribute("aria-pressed", String(state.loop));
          video.playbackRate = state.playbackRate;
          if (opts.onRateChange) opts.onRateChange(state.playbackRate);
          syncTime(); syncPlay(); syncMute();
        }};
        // Only relative geometry crosses the sandbox. The Workbench owns
        // the frame's actual position in the window, including app zoom.
        var rect = video.getBoundingClientRect();
        var origin = !stage.classList.contains("is-folded") && global.innerWidth && global.innerHeight
          ? [rect.x / global.innerWidth, rect.y / global.innerHeight, rect.width / global.innerWidth, rect.height / global.innerHeight]
          : undefined;
        sendAction("openMedia", {
          playbackId: playbackId,
          origin: origin,
          frame: video.readyState >= 2 && (curTime || !posterPath) ? videoFrameUrl(video) : undefined,
          muted: video.muted,
          volume: video.volume,
          path: rawPath,
          kind: "video",
          title: title,
          caption: caption,
          poster: posterPath,
          currentTime: curTime,
          playbackRate: curRate,
          autoPlay: wasPlaying,
          loop: Boolean(video.loop),
          hasAudio: hasAudio,
        });
      }
    }
    var enterFullscreen = createFullscreenRequest(stage, video, events.signal, openExpandedPreview);
    function toggleExpanded() {
      setVideoPanel(stage);
      if (isStageFullscreen()) leaveVideoFullscreen();
      else if (cfg.inline) openExpandedPreview();
      else enterFullscreen();
    }

    syncPlay();
    syncMute();
    syncTime();
    syncFullscreen();

    playBtn.addEventListener("click", function(ev) { ev.stopPropagation(); togglePlay(); });
    video.addEventListener("click", function() {
      if (stage.querySelector('button[aria-expanded="true"]')) { setVideoPanel(stage); return; }
      var starting = video.paused || video.ended;
      var initial = stage.classList.contains("is-cover");
      togglePlay();
      // A direct tap can be far from the transport. Confirm it briefly, then
      // leave the paused picture unobstructed for reading a screen recording.
      if (!cover || initial || waitingForSource || current.reducedMotion) return;
      var previous = stage.querySelector(".rm-media-cover.is-feedback");
      if (previous) previous.remove();
      var cue = document.createElement("span");
      cue.className = "rm-media-cover is-feedback";
      cue.setAttribute("aria-hidden", "true");
      cue.innerHTML = renderIconSvg(starting ? "play" : "pause", { size: 24, className: starting ? "rm-video-play" : "" });
      cue.addEventListener("animationend", function() { cue.remove(); }, { once: true });
      stage.appendChild(cue);
    });
    video.addEventListener("dblclick", function(ev) { ev.preventDefault(); toggleExpanded(); });
    prevBtn.addEventListener("click", function(ev) { ev.stopPropagation(); stepBy(-1 / 30, true); });
    nextBtn.addEventListener("click", function(ev) { ev.stopPropagation(); stepBy(1 / 30, true); });
    muteBtn.addEventListener("click", function(ev) {
      ev.stopPropagation();
      if (video.volume === 0) { video.volume = 1; video.muted = false; }
      else video.muted = !video.muted;
      syncMute();
    });
    loopBtn.addEventListener("click", function(ev) {
      ev.stopPropagation();
      video.loop = !video.loop;
      loopBtn.setAttribute("aria-pressed", video.loop ? "true" : "false");
    });
    expandBtn.addEventListener("click", function(ev) {
      ev.stopPropagation();
      toggleExpanded();
    });
    // The stage survives a retry. Retire the failed player's shortcuts
    // before binding the replacement to the same element.
    stage.__rmVideoEvents = events;
    guardVideoWidth(stage, events, { title: title, expand: toggleExpanded });
    document.addEventListener("fullscreenchange", syncFullscreen, { signal: events.signal });
    document.addEventListener("webkitfullscreenchange", syncFullscreen, { signal: events.signal });
    events.signal.addEventListener("abort", bindGestures(stage, video, hud, function() { setVideoPanel(stage); }, preview), { once: true });

    stage.addEventListener("keydown", function(ev) {
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      var k = ev.key;
      if (k === "Escape") setVideoPanel(stage);
      if (k === " " && ev.target instanceof HTMLButtonElement) return;
      if (k === " " || k === "k" || k === "K") { ev.preventDefault(); togglePlay(); }
      else if (k === "ArrowLeft") { ev.preventDefault(); stepBy(-5, false); }
      else if (k === "ArrowRight") { ev.preventDefault(); stepBy(5, false); }
      else if (k === ",") { ev.preventDefault(); stepBy(-1 / 30, true); }
      else if (k === ".") { ev.preventDefault(); stepBy(1 / 30, true); }
      else if ((k === "m" || k === "M") && hasAudio !== false) { ev.preventDefault(); video.muted = !video.muted; syncMute(); }
      else if (k === "f" || k === "F") { ev.preventDefault(); if (!ev.repeat) toggleExpanded(); }
    }, { signal: events.signal });

    function fitPicture() {
      if (!video.videoWidth || !video.videoHeight) return;
      video.style.setProperty("--rm-video-ratio", String(video.videoWidth / video.videoHeight));
      scheduleMeasure();
    }
    fitPicture();
    video.addEventListener("resize", fitPicture);
    video.addEventListener("loadedmetadata", function() { fitPicture(); probeAudio(); syncTime(); });
    // Start the optional poster in parallel with playback setup. It may
    // replace a captured first frame, never a played or selected frame.
    if (posterPath) {
      loadImageViaHost(posterPath, { maxEdge: 960 }).then(function(poster) {
        if (!video.isConnected || started) return;
        var image = new Image();
        image.onload = function() {
          if (!video.isConnected || started || !video.paused || video.currentTime) return;
          if (!video.videoWidth && image.naturalHeight) {
            video.style.setProperty("--rm-video-ratio", String(image.naturalWidth / image.naturalHeight));
          }
          video.poster = poster.url;
          // An authored cover can already contain playback UI. Keep it
          // unobstructed and use the picture itself and the transport to play.
          stage.classList.remove("is-cover");
          ready();
          scheduleMeasure();
        };
        image.src = poster.url;
      }).catch(function() {});
    }
    // Decode a fallback even when an explicit poster is slow or unavailable.
    if (video.requestVideoFrameCallback) {
      video.requestVideoFrameCallback(function() { captureVideoPoster(video); });
    }
    video.addEventListener("loadeddata", function() {
      ready();
      if (!video.requestVideoFrameCallback) requestAnimationFrame(function() { captureVideoPoster(video); });
      probeAudio();
      syncTime();
    });
    video.addEventListener("seeking", function() { stage.classList.remove("is-cover"); syncTime(); });
    video.addEventListener("progress", syncTime);
    video.addEventListener("timeupdate", function() { probeAudio(); syncTime(); });
    video.addEventListener("play", syncPlay);
    video.addEventListener("pause", syncPlay);
    video.addEventListener("ended", syncPlay);
    video.addEventListener("volumechange", syncMute);
    stage.insertBefore(hud, video.nextSibling);
    if (!wait.parentNode) stage.appendChild(wait);
    reportVideoLayout();
    return function sourceReady(audio) {
      waitingForSource = false;
      if (video.poster && !playWhenReady) ready();
      if (typeof audio === "boolean") hasAudio = audio;
      syncMute();
      if (expandWhenReady && !document.hidden && !document.documentElement.hasAttribute("data-rm-motion-hidden")) {
        openExpandedPreview();
        return;
      }
      if (!playWhenReady) return;
      playWhenReady = false;
      if (!document.hidden && !document.documentElement.hasAttribute("data-rm-motion-hidden")) startPlayback();
      else { ready(); syncPlay(); }
    };
  }

  var lastVideoOnly;
  function reportVideoLayout() {
    var single = document.querySelector(":is(body,#__rm_stream_root__) > .rm-card:only-child > .rm-media-card:only-child, :is(body,#__rm_stream_root__) > .rm-media-card:only-child");
    if (lastVideoOnly === Boolean(single)) return;
    lastVideoOnly = Boolean(single);
    try { parent.postMessage({__ramulusGenuiVideoOnly: lastVideoOnly, nonce: nonce}, "*"); } catch (_) {}
  }

  function mountRamulusAudioPlayer(stage, audio, opts) {
    var rawPath = opts.rawPath || "";
    var title = opts.title || lbl("audio", "Audio");
    var caption = opts.caption || "";
    audio.controls = false;
    audio.removeAttribute("controls");

    var wrap = document.createElement("div");
    wrap.className = "rm-audio-inline";
    wrap.appendChild(audio);

    var playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "rm-media-hud-btn is-primary";
    var scrubber = mountRamulusScrubber({ media: audio, isAudio: true });
    var timeEl = document.createElement("span");
    timeEl.className = "rm-media-time";
    var curSpan = document.createElement("span");
    curSpan.textContent = "0:00";
    var sepSpan = document.createElement("span");
    sepSpan.className = "rm-media-time-sep";
    sepSpan.textContent = "/";
    var durSpan = document.createElement("span");
    durSpan.textContent = "0:00";
    timeEl.appendChild(curSpan);
    timeEl.appendChild(sepSpan);
    timeEl.appendChild(durSpan);

    var loopBtn = document.createElement("button");
    loopBtn.type = "button";
    loopBtn.className = "rm-media-hud-btn";
    loopBtn.setAttribute("aria-label", lbl("loop", "Loop playback"));
    loopBtn.title = lbl("loop", "Loop playback");
    loopBtn.setAttribute("aria-pressed", audio.loop ? "true" : "false");
    loopBtn.innerHTML = renderIconSvg("reload", { size: 13 });

    var expandBtn = document.createElement("button");
    expandBtn.type = "button";
    expandBtn.className = "rm-media-hud-btn";
    expandBtn.setAttribute("aria-label", lbl("openLightbox", "Inspect fullscreen"));
    expandBtn.title = lbl("openLightbox", "Inspect fullscreen");
    expandBtn.innerHTML = renderIconSvg("fullscreen", { size: 14 });

    wrap.appendChild(playBtn);
    wrap.appendChild(scrubber.el);
    wrap.appendChild(timeEl);
    wrap.appendChild(loopBtn);
    wrap.appendChild(expandBtn);
    stage.appendChild(wrap);

    function syncPlay() {
      var playing = !audio.paused && !audio.ended;
      playBtn.setAttribute("aria-label", playing ? lbl("pause", "Pause") : lbl("play", "Play"));
      playBtn.title = playing ? lbl("pause", "Pause") : lbl("play", "Play");
      playBtn.innerHTML = renderIconSvg(playing ? "pause" : "play", { size: 14 });
    }
    function syncTime() {
      curSpan.textContent = formatMediaClock(audio.currentTime || 0);
      durSpan.textContent = formatMediaClock(audio.duration || 0);
      if (!scrubber.isScrubbing()) scrubber.sync();
    }
    syncPlay();
    syncTime();

    playBtn.addEventListener("click", function() {
      if (audio.paused || audio.ended) {
        var pr = audio.play();
        if (pr && pr.catch) pr.catch(function() {});
      } else {
        audio.pause();
      }
    });
    loopBtn.addEventListener("click", function() {
      audio.loop = !audio.loop;
      loopBtn.setAttribute("aria-pressed", audio.loop ? "true" : "false");
    });
    expandBtn.addEventListener("click", function() {
      var wasPlaying = !audio.paused && !audio.ended;
      var curTime = isFinite(audio.currentTime) ? audio.currentTime : 0;
      var curRate = isFinite(audio.playbackRate) && audio.playbackRate > 0 ? audio.playbackRate : 1;
      if (!audio.paused) audio.pause();
      if (global.ramulus && typeof global.ramulus.openMedia === "function") {
        global.ramulus.openMedia({
          path: rawPath,
          kind: "audio",
          title: title,
          caption: caption,
          currentTime: curTime,
          playbackRate: curRate,
          autoPlay: wasPlaying,
          loop: Boolean(audio.loop),
        });
      }
    });

    audio.addEventListener("loadedmetadata", function() { syncTime(); scheduleMeasure(); });
    audio.addEventListener("progress", syncTime);
    audio.addEventListener("timeupdate", syncTime);
    audio.addEventListener("play", syncPlay);
    audio.addEventListener("pause", syncPlay);
    audio.addEventListener("ended", syncPlay);
    global.addEventListener("ramulus:motionchange", function() {
      if (document.documentElement.hasAttribute("data-rm-motion-hidden") && !audio.paused) {
        audio.pause();
      }
    });
  }

  function hydrateMediaPlayers(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-video]:not([data-rm-media-ready]), [data-rm-audio]:not([data-rm-media-ready])");
    for (var i = 0; i < nodes.length; i++) {
      (function(el) {
        if (isStreamOpen(el)) return;
        var origSig = computeNodeSig(el);
        if (origSig) el.__rmOrigSig = origSig;
        var isAudio = el.hasAttribute("data-rm-audio") && !el.hasAttribute("data-rm-video");
        var rawPath = String(el.getAttribute(isAudio ? "data-rm-audio" : "data-rm-video") || el.getAttribute("data-src") || "").trim();
        el.setAttribute("data-rm-media-ready", "1");
        if (!rawPath) return;

        var isEmbedded = /^(?:data:|genui-asset:)/i.test(rawPath);
        var cardTitle = (el.getAttribute("data-title") || "").trim() || (isEmbedded ? "" : rawPath.split(/[\\\\/]/).pop());
        var title = cardTitle || (isAudio ? lbl("audio", "Audio") : lbl("video", "Video"));

        // Direct <video data-rm-video="..."> or <audio data-rm-audio="..."> upgrade
        if ((el.tagName === "VIDEO" && !isAudio) || (el.tagName === "AUDIO" && isAudio)) {
          var directCaption = String(el.getAttribute("data-caption") || el.getAttribute("data-note") || "").trim();
          var directPoster = String(el.getAttribute("data-poster") || "").trim();
          var keepNative = el.getAttribute("data-native-controls") === "true";
          var wrapStage, directWait;
          el.setAttribute("data-rm-media-state", "loading");
          if (!isAudio && !keepNative && el.parentNode) {
            wrapStage = document.createElement("div");
            wrapStage.className = "rm-media-stage is-direct";
            el.parentNode.insertBefore(wrapStage, el);
            wrapStage.appendChild(el);
            if (!el.poster) {
              directWait = document.createElement("span");
              directWait.className = "rm-video-wait";
              wrapStage.setAttribute("aria-busy", "true");
              showVideoPlaceholder(wrapStage, directWait);
              wrapStage.appendChild(directWait);
            }
          }
          if (!isAudio) prepareVideoPoster(el, directPoster);
          function directError() {
            if (!el.isConnected) return;
            el.setAttribute("data-rm-media-state", "error");
            if (!wrapStage) return;
            wrapStage.classList.remove("is-awaiting-frame");
            wrapStage.setAttribute("aria-busy", "false");
            var status = wrapStage.querySelector(".rm-video-wait") || document.createElement("div");
            status.className = "rm-media-status is-error";
            status.removeAttribute("aria-label");
            status.hidden = false;
            status.setAttribute("role", "status");
            status.textContent = lbl("mediaUnavailable", "Media preview unavailable");
            wrapStage.appendChild(status);
            if (!wrapStage.__rmVideoEvents) {
              wrapStage.__rmVideoEvents = new AbortController();
              guardVideoWidth(wrapStage, wrapStage.__rmVideoEvents, { error: status });
            }
          }
          Promise.resolve().then(function() {
            return loadMediaViaHost(rawPath, { segmented: !isAudio });
          }).then(function(res) {
            if (!el.isConnected) return;
            el.setAttribute("data-rm-media-state", "ready");
            if (wrapStage && !el.poster) el.preload = "auto";
            attachVideoSource(el, rawPath, res, directError);
            if (wrapStage) {
              mountRamulusVideoPlayer(wrapStage, el, {
                loadingStatus: directWait,
                downloadButton: mediaDownloadButton(rawPath, title),
                rawPath: rawPath,
                title: title,
                caption: directCaption,
                posterPath: "",
                hasAudio: res.hasAudio,
              });
            }
            scheduleMeasure();
          }).catch(directError);
          return;
        }

        var caption = String(el.getAttribute("data-caption") || el.getAttribute("data-note") || "").trim();
        var posterPath = String(el.getAttribute("data-poster") || "").trim();
        var loop = el.getAttribute("data-loop") === "true";
        var muted = el.getAttribute("data-muted") === "true";

        el.innerHTML = "";
        el.classList.add(isAudio ? "rm-audio-card" : "rm-media-card");

        var stage = document.createElement("div");
        if (!isAudio) stage.className = "rm-media-stage is-empty";
        el.appendChild(stage);

        var bar = document.createElement("div");
        bar.className = "rm-media-bar";
        var meta = document.createElement("div");
        meta.className = "rm-media-meta";
        if (isAudio || cardTitle) {
          var titleEl = document.createElement("div");
          titleEl.className = "rm-media-title";
          titleEl.textContent = title;
          meta.appendChild(titleEl);
        }
        if (caption) {
          var capEl = document.createElement("div");
          capEl.className = "rm-media-cap";
          capEl.textContent = caption;
          meta.appendChild(capEl);
        }
        bar.appendChild(meta);

        var ctrls = document.createElement("div");
        ctrls.className = "rm-media-ctrls";
        var speeds = isAudio ? [0.75, 1, 1.5, 2] : [0.5, 0.75, 1, 1.25, 1.5, 2];
        var speedSeg = document.createElement("div");
        speedSeg.className = "rm-seg";
        speedSeg.setAttribute("role", "group");
        speedSeg.setAttribute("aria-label", lbl("playbackSpeed", "Speed"));
        var rateFormat = new Intl.NumberFormat(current.locale, { maximumFractionDigits: 2 });
        var mediaElRef = null;
        var downloadButton = isAudio ? null : mediaDownloadButton(rawPath, title);
        var recovery = null;
        var activeRate = 1;
        var rateBtn = null;
        function syncRateButton(rate) {
          if (rate) activeRate = rate;
          var all = speedSeg.querySelectorAll("button");
          for (var q = 0; q < all.length; q++) all[q].setAttribute("aria-pressed", String(speeds[q] === activeRate));
          if (!rateBtn) return;
          var text = rateFormat.format(activeRate) + "×";
          rateBtn.firstChild.textContent = text;
          rateBtn.setAttribute("aria-label", rateBtn.title + " " + text);
        }
        if (!isAudio) {
          rateBtn = document.createElement("button");
          rateBtn.type = "button";
          rateBtn.className = "rm-btn is-sm rm-media-rate";
          rateBtn.title = speedSeg.getAttribute("aria-label");
          rateBtn.innerHTML = "<span></span>" + renderIconSvg("chev", { size: 13 });
          syncRateButton();
          rateBtn.setAttribute("aria-expanded", "false");
          rateBtn.addEventListener("click", function() { setVideoPanel(stage, rateBtn); });
          bar.addEventListener("keydown", function(ev) {
            if (ev.key === "Escape") setVideoPanel(stage);
          });
        }
        for (var s = 0; s < speeds.length; s++) {
          (function(rate) {
            var sb = document.createElement("button");
            sb.type = "button";
            sb.textContent = rateFormat.format(rate) + "×";
            sb.setAttribute("aria-pressed", rate === 1 ? "true" : "false");
            sb.addEventListener("click", function() {
              if (mediaElRef) mediaElRef.playbackRate = rate;
              syncRateButton(rate);
              if (!isAudio) setVideoPanel(stage);
            });
            speedSeg.appendChild(sb);
          })(speeds[s]);
        }
        if (isAudio) ctrls.append(speedSeg, mediaDownloadButton(rawPath, title));
        if (!isEmbedded) {
          var openBtn = document.createElement("button");
          openBtn.type = "button";
          openBtn.className = "rm-btn is-ghost is-sm";
          openBtn.title = lbl("open", "Open");
          openBtn.setAttribute("aria-label", openBtn.title);
          openBtn.innerHTML = renderIconSvg("file", { size: 12 }) + "<span>" + escapeAttr(lbl("open", "Open")) + "</span>";
          openBtn.addEventListener("click", function() {
            if (global.ramulus) global.ramulus.openFile(rawPath);
          });
          ctrls.appendChild(openBtn);
        }
        bar.appendChild(ctrls);
        if (meta.hasChildNodes() || ctrls.hasChildNodes()) el.appendChild(bar);

        var runMediaLoad = function(allowLarge, force) {
          if (stage.__rmVideoEvents) stage.__rmVideoEvents.abort();
          mediaElRef = null;
          stage.classList.remove("is-cover");
          rateBtn && rateBtn.setAttribute("aria-expanded", "false");
          stage.innerHTML = "";
          if (!isAudio) stage.classList.add("is-empty");
          var stEl = document.createElement("div");
          stEl.className = isAudio ? "rm-media-status" : "rm-media-status rm-video-wait";
          stage.setAttribute("aria-busy", "true");
          if (isAudio) showLoadingDots(stEl, lbl("loadingMedia", "Loading media…"));
          else showVideoPlaceholder(stage, stEl);
          stage.appendChild(stEl);
          var media = document.createElement(isAudio ? "audio" : "video");
          mediaElRef = media;
          media.preload = isAudio ? "metadata" : "auto";
          media.playbackRate = activeRate;
          media.loop = loop;
          var sourceReady;
          if (!isAudio) {
            media.muted = muted;
            stage.appendChild(media);
            sourceReady = mountRamulusVideoPlayer(stage, media, {
              loadingStatus: stEl,
              waitingForSource: true,
              downloadButton: downloadButton,
              rateButton: rateBtn,
              speedSeg: speedSeg,
              onRateChange: syncRateButton,
              rawPath: rawPath,
              title: title,
              caption: caption,
              posterPath: posterPath,
            });
          }
          scheduleMeasure();
          // Let the queued thumbnail RPC start first, without waiting for it.
          Promise.resolve().then(function() {
            return loadMediaViaHost(rawPath, { allowLarge: allowLarge, force: force, segmented: !isAudio });
          }).then(function(res) {
            if (!el.isConnected || mediaElRef !== media) return;
            if (isAudio) stage.innerHTML = "";
            media.defaultPlaybackRate = activeRate;
            if (recovery) {
              media.muted = recovery.muted;
              media.volume = recovery.volume;
              media.loop = recovery.loop;
              media.addEventListener("loadedmetadata", function() {
                if (mediaElRef !== media || !recovery) return;
                var saved = recovery;
                recovery = null;
                media.playbackRate = saved.rate;
                media.currentTime = Math.min(saved.time, media.duration || Infinity);
                if (saved.play && !document.hidden && !document.documentElement.hasAttribute("data-rm-motion-hidden")) {
                  media.play().catch(function() {});
                }
              }, {once:true});
            }
            attachVideoSource(media, rawPath, res, function(err) {
              if (mediaElRef === media) showMediaError(err);
            }, allowLarge);
            if (isAudio) {
              stage.setAttribute("aria-busy", "false");
              mountRamulusAudioPlayer(stage, media, {
                rawPath: rawPath,
                title: title,
                caption: caption,
              });
            } else sourceReady(res.hasAudio);
            scheduleMeasure();
          }).catch(showMediaError);
          function showMediaError(err) {
            if (!el.isConnected || mediaElRef !== media) return;
            var isRelayGate = Boolean(err && err.code === "relay_large_media");
            if (stage.__rmVideoEvents) stage.__rmVideoEvents.abort();
            if (mediaElRef && mediaElRef.currentTime > 0) {
              recovery = {time:mediaElRef.currentTime, rate:mediaElRef.playbackRate, play:!mediaElRef.paused,
                muted:mediaElRef.muted, volume:mediaElRef.volume, loop:mediaElRef.loop};
              mediaElRef.pause();
            }
            stage.removeAttribute("tabindex");
            mediaElRef = null;
            stage.innerHTML = "";
            stage.classList.remove("is-cover", "is-awaiting-frame");
            if (!isAudio) stage.classList.add("is-empty");
            var fb = document.createElement("div");
            stage.setAttribute("aria-busy", "false");
            fb.className = "rm-media-status is-error";
            fb.setAttribute("role", "status");
            var msg = document.createElement("span");
            msg.textContent = isRelayGate
              ? lbl("relayLargeMediaTitle", "Large file paused on Free Relay")
              : lbl("mediaUnavailable", "Media preview unavailable");
            fb.appendChild(msg);
            var actRow = document.createElement("div");
            actRow.className = "rm-row";
            var actionBtn = document.createElement("button");
            actionBtn.type = "button";
            var inFullscreen = fullscreenElement(document) === stage;
            actionBtn.className = isRelayGate || inFullscreen ? "rm-btn is-primary is-sm" : "rm-btn is-sm";
            actionBtn.textContent = isRelayGate
              ? lbl("relayLargeMediaLoad", "Load over Relay")
              : lbl("retry", "Retry");
            actionBtn.addEventListener("click", function() { runMediaLoad(allowLarge || isRelayGate, true); });
            actRow.appendChild(actionBtn);
            if (downloadButton) {
              actRow.appendChild(downloadButton);
              downloadButton.restoreProgress();
            }
            if (inFullscreen) {
              var exitBtn = document.createElement("button");
              exitBtn.type = "button";
              exitBtn.className = "rm-media-hud-btn is-exit";
              exitBtn.setAttribute("aria-label", lbl("exitFullscreen", "Exit fullscreen"));
              exitBtn.innerHTML = renderIconSvg("fullscreenExit", {size:20});
              exitBtn.addEventListener("click", leaveVideoFullscreen);
              actRow.appendChild(exitBtn);
            }
            if (!isEmbedded) {
              if (!isAudio && !isRelayGate && !inFullscreen) {
                var inspect = document.createElement("button");
                inspect.type = "button";
                inspect.className = "rm-btn is-primary is-sm";
                inspect.textContent = lbl("expandPreview", "Expand preview");
                inspect.addEventListener("click", function() {
                  global.ramulus.openMedia({ path: rawPath, title: title, caption: caption, playbackRate: activeRate, loop: loop });
                });
                actRow.prepend(inspect);
              }
              if (isAudio) {
                var btn = document.createElement("button");
                btn.type = "button";
                btn.className = "rm-btn is-ghost is-sm";
                btn.innerHTML = renderIconSvg("file", { size: 13 }) + "<span>" + escapeAttr(lbl("openMediaWorkbench", "Open in Workbench")) + "</span>";
                btn.addEventListener("click", function() { if (global.ramulus) global.ramulus.openFile(rawPath); });
                actRow.appendChild(btn);
              }
            }
            fb.appendChild(actRow);
            stage.appendChild(fb);
            if (!isAudio) {
              stage.__rmVideoEvents = new AbortController();
              guardVideoWidth(stage, stage.__rmVideoEvents, { error: fb });
            }
            scheduleMeasure();
          }
        };
        runMediaLoad(false, false);
      })(nodes[i]);
    }
  }

  // ── Declarative Disclosure ([data-rm-disclosure]) ──
  function hydrateDisclosures(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-disclosure]:not([data-rm-disclosure-ready])");
    for (var i = 0; i < nodes.length; i++) {
      (function(el) {
        if (isStreamOpen(el)) return;
        var origSig = computeNodeSig(el);
        if (origSig) el.__rmOrigSig = origSig;
        el.setAttribute("data-rm-disclosure-ready", "1");
        var key = "__rm_disc_" + (el.getAttribute("data-state-key") || (++discSeq));
        var title = String(el.getAttribute("data-title") || el.getAttribute("data-rm-disclosure") || lbl("details", "Details")).trim();
        var meta = String(el.getAttribute("data-meta") || "").trim();
        var defaultOpen = el.getAttribute("data-open") === "true" || el.hasAttribute("open");
        var saved = stateApi.get(key, undefined);
        var isOpen = typeof saved === "boolean" ? saved : defaultOpen;

        var bodyNodes = [];
        while (el.firstChild) bodyNodes.push(el.removeChild(el.firstChild));
        el.classList.add("rm-disc-card");

        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rm-disc-btn";
        var lead = document.createElement("span");
        lead.className = "rm-disc-lead";
        var chev = document.createElement("span");
        chev.className = "rm-disc-chev";
        chev.innerHTML = renderIconSvg("chev", { size: 13 });
        var titleSpan = document.createElement("span");
        titleSpan.className = "rm-disc-title";
        titleSpan.textContent = title;
        lead.appendChild(chev);
        lead.appendChild(titleSpan);
        btn.appendChild(lead);
        if (meta) {
          var metaSpan = document.createElement("span");
          metaSpan.className = "rm-disc-meta";
          metaSpan.textContent = meta;
          btn.appendChild(metaSpan);
        }

        var body = document.createElement("div");
        body.className = "rm-disc-body";
        for (var k = 0; k < bodyNodes.length; k++) body.appendChild(bodyNodes[k]);

        function sync() {
          el.classList.toggle("is-open", isOpen);
          btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
          body.hidden = !isOpen;
          scheduleMeasure();
        }
        btn.addEventListener("click", function() {
          isOpen = !isOpen;
          stateApi.set(key, isOpen);
          sync();
        });
        stateApi.onChange(function(changedKey) {
          if (changedKey && changedKey !== key) return;
          var next = stateApi.get(key, undefined);
          if (typeof next === "boolean" && next !== isOpen) {
            isOpen = next;
            sync();
          }
        });

        el.appendChild(btn);
        el.appendChild(body);
        sync();
      })(nodes[i]);
    }
  }

  // ── Lightweight Offline Code Highlighter & Declarative Code Card ([data-rm-code]) ──
  var CODE_KEYWORDS = /^(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|class|extends|implements|interface|type|enum|import|export|from|default|async|await|try|catch|finally|throw|new|typeof|instanceof|in|of|true|false|null|undefined|void|def|elif|pass|with|as|lambda|yield|pub|fn|struct|impl|match|use|mod|mut|ref|package|func|go|defer|chan|select|SELECT|FROM|WHERE|JOIN|INSERT|UPDATE|DELETE|CREATE|TABLE|INDEX|ORDER|GROUP|BY|LIMIT)$/;
  function highlightCodeLineHtml(line) {
    var s = String(line || "");
    if (!s) return " ";
    var out = "";
    var i = 0;
    var n = s.length;
    while (i < n) {
      var ch = s.charAt(i);
      if ((ch === "/" && s.charAt(i + 1) === "/") || (ch === "#" && (i === 0 || /\\s/.test(s.charAt(i - 1))))) {
        out += '<span class="rm-tok-cm">' + escapeAttr(s.slice(i)) + "</span>";
        break;
      }
      if (ch === '"' || ch === "'" || ch === "\x60") {
        var j = i + 1;
        while (j < n) {
          if (s.charAt(j) === "\\\\") { j += 2; continue; }
          if (s.charAt(j) === ch) { j++; break; }
          j++;
        }
        out += '<span class="rm-tok-str">' + escapeAttr(s.slice(i, j)) + "</span>";
        i = j;
        continue;
      }
      if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(s.charAt(i - 1)))) {
        var k = i + 1;
        while (k < n && /[0-9a-fA-FxX._]/.test(s.charAt(k))) k++;
        out += '<span class="rm-tok-num">' + escapeAttr(s.slice(i, k)) + "</span>";
        i = k;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        var m = i + 1;
        while (m < n && /[A-Za-z0-9_$]/.test(s.charAt(m))) m++;
        var word = s.slice(i, m);
        if (CODE_KEYWORDS.test(word)) out += '<span class="rm-tok-kw">' + escapeAttr(word) + "</span>";
        else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length >= 2) out += '<span class="rm-tok-ty">' + escapeAttr(word) + "</span>";
        else out += escapeAttr(word);
        i = m;
        continue;
      }
      out += escapeAttr(ch);
      i++;
    }
    return out;
  }

  function parseLineRangeAttr(raw) {
    if (!raw) return {};
    var m = /^\\s*(\\d+)(?:\\s*[-:,]\\s*(\\d+))?\\s*$/.exec(String(raw));
    if (!m) return {};
    var start = parseInt(m[1], 10);
    var end = m[2] ? parseInt(m[2], 10) : undefined;
    return { startLine: isFinite(start) && start > 0 ? start : undefined, endLine: end && isFinite(end) ? end : undefined };
  }

  function renderCodeCardInto(el, code, opts) {
    var path = opts.path || "";
    var lang = opts.lang || "";
    var title = opts.title || path || lang || "code";
    var startLine = typeof opts.startLine === "number" && opts.startLine > 0 ? opts.startLine : 1;
    var lines = String(code || "").replace(/\\r\\n?/g, "\\n").replace(/\\n$/, "").split("\\n");

    el.innerHTML = "";
    el.classList.add("rm-code-card");

    var head = document.createElement("div");
    head.className = "rm-code-head";
    var hl = document.createElement("div");
    hl.className = "rm-code-head-l";
    var fileLbl = document.createElement("span");
    fileLbl.className = "rm-code-file" + (path ? " is-link" : "");
    fileLbl.textContent = title;
    if (path) {
      fileLbl.title = path;
      fileLbl.addEventListener("click", function() {
        if (global.ramulus) global.ramulus.openFile(path, startLine > 1 ? startLine : undefined);
      });
    }
    hl.appendChild(fileLbl);
    if (lang) {
      var lBadge = document.createElement("span");
      lBadge.className = "rm-badge";
      lBadge.textContent = lang;
      hl.appendChild(lBadge);
    }
    head.appendChild(hl);

    var acts = document.createElement("div");
    acts.className = "rm-code-acts";
    var cpBtn = document.createElement("button");
    cpBtn.type = "button";
    cpBtn.className = "rm-btn is-ghost is-sm";
    cpBtn.innerHTML = renderIconSvg("copy", { size: 12 }) + "<span>" + escapeAttr(lbl("copy", "Copy")) + "</span>";
    cpBtn.addEventListener("click", function() {
      if (global.ramulus) global.ramulus.copy(lines.join("\\n"), title);
    });
    acts.appendChild(cpBtn);
    head.appendChild(acts);
    el.appendChild(head);

    var scroll = document.createElement("div");
    scroll.className = "rm-code-scroll";
    var tbl = document.createElement("table");
    tbl.className = "rm-code-table";
    var tb = document.createElement("tbody");
    for (var i = 0; i < lines.length; i++) {
      var tr = document.createElement("tr");
      var tdLn = document.createElement("td");
      tdLn.className = "rm-code-ln";
      tdLn.textContent = String(startLine + i);
      var tdSrc = document.createElement("td");
      tdSrc.className = "rm-code-src";
      tdSrc.innerHTML = highlightCodeLineHtml(lines[i]);
      tr.appendChild(tdLn);
      tr.appendChild(tdSrc);
      tb.appendChild(tr);
    }
    tbl.appendChild(tb);
    scroll.appendChild(tbl);
    el.appendChild(scroll);
    scheduleMeasure();
  }

  function hydrateCodeBlocks(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-code]:not([data-rm-code-ready])");
    for (var i = 0; i < nodes.length; i++) {
      (function(el) {
        if (isStreamOpen(el)) return;
        var origSig = computeNodeSig(el);
        if (origSig) el.__rmOrigSig = origSig;
        el.setAttribute("data-rm-code-ready", "1");
        var path = String(el.getAttribute("data-path") || el.getAttribute("data-rm-code") || "").trim();
        var hasExplicitPath = Boolean(el.getAttribute("data-path")) || (path && /\\.[a-z0-9]{1,8}$/i.test(path) && path.indexOf("\\n") === -1);
        var resolvedPath = hasExplicitPath ? path : "";
        var lang = String(el.getAttribute("data-lang") || (!hasExplicitPath ? path : "") || (resolvedPath ? (resolvedPath.split(".").pop() || "") : "")).trim();
        var title = String(el.getAttribute("data-title") || "").trim();
        var range = parseLineRangeAttr(el.getAttribute("data-lines") || "");
        var inlineText = (el.textContent || "").replace(/^\\n/, "").replace(/\\n\\s*$/, "");

        if (inlineText.trim()) {
          renderCodeCardInto(el, inlineText, { path: resolvedPath, lang: lang, title: title, startLine: range.startLine || 1 });
        } else if (resolvedPath) {
          el.classList.add("rm-code-card");
          el.innerHTML = '<div class="rm-media-status"></div>';
          showLoadingDots(el.firstElementChild, lbl("loadingSnippet", "Loading snippet…"));
          readFileViaHost(resolvedPath, range).then(function(res) {
            if (!el.isConnected) return;
            renderCodeCardInto(el, res.content || "", { path: res.path || resolvedPath, lang: lang, title: title, startLine: res.startLine || 1 });
          }).catch(function(err) {
            if (!el.isConnected) return;
            el.innerHTML = '<div class="rm-callout is-err">' + escapeAttr((err && err.message) || lbl("unableReadFile", "Unable to read file")) + "</div>";
            scheduleMeasure();
          });
        }
      })(nodes[i]);
    }
  }

  // ── Declarative Unified Diff Card ([data-rm-diff]) ──
  function renderDiffCardInto(el, patch, opts) {
    var path = opts.path || "";
    var title = opts.title || path || lbl("diff", "Diff");
    var rawLines = String(patch || "").replace(/\\r\\n?/g, "\\n").split("\\n");
    var addCount = 0;
    var delCount = 0;
    var rows = [];
    var oldLn = 0;
    var newLn = 0;
    for (var i = 0; i < rawLines.length; i++) {
      var ln = rawLines[i];
      if (/^(?:diff --git|index |--- |\\+\\+\\+ )/.test(ln)) continue;
      var hunk = /^@@\\s+-(\\d+)(?:,\\d+)?\\s+\\+(\\d+)(?:,\\d+)?\\s+@@(.*)$/.exec(ln);
      if (hunk) {
        oldLn = parseInt(hunk[1], 10) || 1;
        newLn = parseInt(hunk[2], 10) || 1;
        rows.push({ kind: "hunk", text: ln });
        continue;
      }
      if (ln.charAt(0) === "+") {
        addCount++;
        rows.push({ kind: "add", oldNo: "", newNo: String(newLn || ""), sign: "+", text: ln.slice(1) });
        if (newLn) newLn++;
      } else if (ln.charAt(0) === "-") {
        delCount++;
        rows.push({ kind: "del", oldNo: String(oldLn || ""), newNo: "", sign: "-", text: ln.slice(1) });
        if (oldLn) oldLn++;
      } else if (ln.length > 0) {
        var ctxText = ln.charAt(0) === " " ? ln.slice(1) : ln;
        rows.push({ kind: "ctx", oldNo: String(oldLn || ""), newNo: String(newLn || ""), sign: " ", text: ctxText });
        if (oldLn) oldLn++;
        if (newLn) newLn++;
      }
    }

    el.innerHTML = "";
    el.classList.add("rm-diff-card");

    var head = document.createElement("div");
    head.className = "rm-diff-head";
    var hl = document.createElement("div");
    hl.className = "rm-diff-head-l";
    var fileLbl = document.createElement("span");
    fileLbl.className = "rm-diff-file" + (path ? " is-link" : "");
    fileLbl.textContent = title;
    if (path) {
      fileLbl.addEventListener("click", function() { if (global.ramulus) global.ramulus.openDiff(path); });
    }
    hl.appendChild(fileLbl);
    if (addCount > 0) {
      var sa = document.createElement("span");
      sa.className = "rm-diff-stat-add";
      sa.textContent = "+" + addCount;
      hl.appendChild(sa);
    }
    if (delCount > 0) {
      var sd = document.createElement("span");
      sd.className = "rm-diff-stat-del";
      sd.textContent = "-" + delCount;
      hl.appendChild(sd);
    }
    head.appendChild(hl);

    var acts = document.createElement("div");
    acts.className = "rm-diff-acts";
    if (path) {
      var odBtn = document.createElement("button");
      odBtn.type = "button";
      odBtn.className = "rm-btn is-ghost is-sm";
      odBtn.innerHTML = renderIconSvg("compare", { size: 12 }) + "<span>" + escapeAttr(lbl("openDiff", "Open Diff")) + "</span>";
      odBtn.addEventListener("click", function() { if (global.ramulus) global.ramulus.openDiff(path); });
      acts.appendChild(odBtn);
    }
    head.appendChild(acts);
    el.appendChild(head);

    if (rows.length === 0) {
      var empty = document.createElement("div");
      empty.className = "rm-media-status";
      empty.textContent = lbl("noChanges", "No changes");
      el.appendChild(empty);
      scheduleMeasure();
      return;
    }

    var scroll = document.createElement("div");
    scroll.className = "rm-diff-scroll";
    var tbl = document.createElement("table");
    tbl.className = "rm-diff-table";
    var tb = document.createElement("tbody");
    for (var r = 0; r < rows.length; r++) {
      var row = rows[r];
      var tr = document.createElement("tr");
      tr.className = "rm-diff-row is-" + row.kind;
      if (row.kind === "hunk") {
        var td = document.createElement("td");
        td.colSpan = 4;
        td.textContent = row.text;
        tr.appendChild(td);
      } else {
        var td1 = document.createElement("td");
        td1.className = "rm-diff-ln";
        td1.textContent = row.oldNo;
        var td2 = document.createElement("td");
        td2.className = "rm-diff-ln";
        td2.textContent = row.newNo;
        var td3 = document.createElement("td");
        td3.className = "rm-diff-sign";
        td3.textContent = row.sign;
        var td4 = document.createElement("td");
        td4.className = "rm-diff-src";
        td4.textContent = row.text || " ";
        tr.appendChild(td1);
        tr.appendChild(td2);
        tr.appendChild(td3);
        tr.appendChild(td4);
      }
      tb.appendChild(tr);
    }
    tbl.appendChild(tb);
    scroll.appendChild(tbl);
    el.appendChild(scroll);
    scheduleMeasure();
  }

  function hydrateDiffBlocks(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var nodes = scope.querySelectorAll("[data-rm-diff]:not([data-rm-diff-ready])");
    for (var i = 0; i < nodes.length; i++) {
      (function(el) {
        if (isStreamOpen(el)) return;
        var origSig = computeNodeSig(el);
        if (origSig) el.__rmOrigSig = origSig;
        el.setAttribute("data-rm-diff-ready", "1");
        var path = String(el.getAttribute("data-path") || el.getAttribute("data-rm-diff") || "").trim();
        var area = String(el.getAttribute("data-area") || "unstaged").trim() === "staged" ? "staged" : "unstaged";
        var title = String(el.getAttribute("data-title") || "").trim();
        var inlinePatch = (el.textContent || "").trim();
        if (inlinePatch) {
          renderDiffCardInto(el, inlinePatch, { path: path, title: title });
        } else if (path) {
          el.classList.add("rm-diff-card");
          el.innerHTML = '<div class="rm-media-status"></div>';
          showLoadingDots(el.firstElementChild, lbl("loadingDiff", "Loading diff…"));
          readDiffViaHost(path, { area: area }).then(function(res) {
            if (!el.isConnected) return;
            renderDiffCardInto(el, res.patch || "", { path: res.path || path, title: title });
          }).catch(function(err) {
            if (!el.isConnected) return;
            el.innerHTML = '<div class="rm-callout is-err">' + escapeAttr((err && err.message) || lbl("unableReadDiff", "Unable to read diff")) + "</div>";
            scheduleMeasure();
          });
        }
      })(nodes[i]);
    }
  }

  // ── Smart Searchable / Sortable Tables & Bare/Markdown Table Auto-Wrapping ──
  ${GENUI_TABLE_RUNTIME_JS}
  var tableRuntime = createGenuiTableRuntime({
    inline: cfg.inline,
    stateApi: stateApi,
    lbl: lbl,
    renderIconSvg: renderIconSvg,
    scheduleMeasure: function() { scheduleMeasure(); },
    onCopy: function(text, label) { if (global.ramulus) global.ramulus.copy(text, label); },
    escapeAttr: escapeAttr,
    isStreamOpen: isStreamOpen,
    computeNodeSig: computeNodeSig,
  });
  function hydrateSmartTables(rootEl) {
    tableRuntime.hydrateSmartTables(rootEl);
    tableRuntime.hydratePlainTables(rootEl);
  }

  // ── Read-only Workspace Data RPC helpers ──
  function readFileViaHost(rawPath, opts) {
    var trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) return Promise.reject(new Error("Empty file path"));
    var o = opts && typeof opts === "object" ? opts : {};
    return rpcCall("readFile", {
      path: trimmed,
      startLine: typeof o.startLine === "number" ? o.startLine : undefined,
      endLine: typeof o.endLine === "number" ? o.endLine : undefined,
      maxBytes: typeof o.maxBytes === "number" ? o.maxBytes : undefined,
    });
  }
  function readDiffViaHost(rawPath, opts) {
    var trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) return Promise.reject(new Error("Empty diff path"));
    var o = opts && typeof opts === "object" ? opts : {};
    return rpcCall("readDiff", { path: trimmed, area: o.area === "staged" ? "staged" : "unstaged" });
  }
  function readJsonViaHost(rawPath) {
    var trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!trimmed) return Promise.reject(new Error("Empty JSON path"));
    return rpcCall("readJson", { path: trimmed });
  }

  function applySnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    var prevKey = current ? (current.palette + ":" + current.appearance) : "";
    current = snap;
    var nextKey = (snap.palette || "neutral") + ":" + (snap.appearance || "light");
    var root = document.documentElement;
    if (root) {
      root.dataset.theme = snap.palette || "neutral";
      root.dataset.appearance = snap.appearance || "light";
      root.dataset.density = snap.density || "standard";
      root.dataset.glass = snap.glass || "on";
      root.dataset.tier = snap.tier || "wide";
      root.toggleAttribute("data-rm-reduced-motion", Boolean(snap.reducedMotion));
      if (snap.themeTransition) root.dataset.themeTransition = snap.themeTransition;
      else delete root.dataset.themeTransition;
      if (snap.fontSmoothing) root.dataset.fontSmoothing = snap.fontSmoothing;
      if (snap.codeLigatures) root.dataset.codeLigatures = snap.codeLigatures;
      if (snap.locale) root.lang = snap.locale;
      root.style.colorScheme = snap.appearance === "dark" ? "dark" : "light";
      var tokens = snap.tokens || {};
      var keys = Object.keys(tokens);
      for (var i = 0; i < keys.length; i++) {
        root.style.setProperty(keys[i], tokens[keys[i]]);
      }
    }
    if (global.ramulus) {
      global.ramulus.theme = current;
      global.ramulus.locale = current.locale || "zh-CN";
      global.ramulus.tier = current.tier || "wide";
    }
    if (prevKey && prevKey !== nextKey && mermaidBindings.length > 0) {
      refreshMermaidDiagrams();
    }
    for (var j = 0; j < listeners.length; j++) {
      try { listeners[j](current); } catch (_) {}
    }
    try {
      global.dispatchEvent(new CustomEvent("ramulus:theme", { detail: current }));
    } catch (_) {}
  }

  function sendAction(action, payloadObj) {
    try {
      parent.postMessage({ __ramulusGenuiAction: true, nonce: nonce, action: action, payload: payloadObj || {} }, "*");
    } catch (_) {}
  }

  global.ramulus = {
    theme: current,
    locale: current.locale || "zh-CN",
    tier: current.tier || "wide",
    palette: function() {
      return (current && current.chartColors) ? current.chartColors.slice() : ["#2f6b55", "#355e8a", "#b06d2c", "#7458b8", "#277d82", "#b84d5e"];
    },
    token: function(name) {
      if (typeof name !== "string" || !name) return "";
      var key = name.charAt(0) === "-" ? name : "--" + name;
      if (current && current.tokens && current.tokens[key]) return current.tokens[key];
      try {
        return getComputedStyle(document.documentElement).getPropertyValue(key).trim();
      } catch (_) {
        return "";
      }
    },
    icon: function(name, opts) {
      return renderIconSvg(name, opts);
    },
    iconNames: function() {
      return Object.keys(ICONS);
    },
    mermaid: function(elOrId, code) {
      return renderMermaidInto(resolveEl(elOrId), code, true);
    },
    loadImage: function(path, opts) {
      return loadImageViaHost(path, opts);
    },
    loadMedia: function(path) {
      return loadMediaViaHost(path);
    },
    readFile: function(path, opts) {
      return readFileViaHost(path, opts);
    },
    readDiff: function(path, opts) {
      return readDiffViaHost(path, opts);
    },
    readJson: function(path) {
      return readJsonViaHost(path);
    },
    state: stateApi,
    onThemeChange: function(fn) {
      if (typeof fn !== "function") return function(){};
      listeners.push(fn);
      return function() {
        var idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    openFile: function(path, line, endLine) {
      if (typeof path !== "string" || !path.trim()) return;
      sendAction("openFile", { path: path.trim(), line: typeof line === "number" ? line : undefined, endLine: typeof endLine === "number" ? endLine : undefined });
    },
    openDiff: function(path) {
      if (typeof path !== "string" || !path.trim()) return;
      sendAction("openDiff", { path: path.trim() });
    },
    openUri: function(uri) {
      if (typeof uri !== "string" || !uri.trim()) return;
      sendAction("openUri", { uri: uri.trim() });
    },
    openUrl: function(url) {
      if (typeof url !== "string" || !url.trim()) return;
      sendAction("openUrl", { url: url.trim() });
    },
    submit: function(input) {
      if (typeof input === "string") {
        if (!input.trim()) return;
        sendAction("submit", { text: input.trim(), send: false });
        return;
      }
      if (!input || typeof input !== "object") return;
      sendAction("submit", {
        text: typeof input.text === "string" ? input.text : undefined,
        title: typeof input.title === "string" ? input.title : undefined,
        summary: typeof input.summary === "string" ? input.summary : undefined,
        choices: Array.isArray(input.choices) ? input.choices : undefined,
        note: typeof input.note === "string" ? input.note : undefined,
        data: input.data !== undefined ? input.data : undefined,
        append: Boolean(input.append),
        send: Boolean(input.send),
      });
    },
    fillComposer: function(text, opts) {
      if (typeof text !== "string" || !text.trim()) return;
      sendAction("fillComposer", { text: text, append: Boolean(opts && opts.append) });
    },
    copy: function(text, label) {
      if (typeof text !== "string") return;
      sendAction("copy", { text: text, label: typeof label === "string" ? label : undefined });
    },
    copyImage: function(srcOrPath, name) {
      var raw = typeof srcOrPath === "string" ? srcOrPath.trim() : "";
      if (!raw) return;
      var lower = raw.toLowerCase();
      var isDataOrUrl = lower.indexOf("data:image/") === 0 || lower.indexOf("http://") === 0 || lower.indexOf("https://") === 0;
      sendAction("copyImage", {
        path: isDataOrUrl ? undefined : raw,
        src: isDataOrUrl ? raw : undefined,
        name: typeof name === "string" ? name : undefined,
      });
    },
    downloadImage: function(srcOrPath, name, opts) {
      var raw = typeof srcOrPath === "string" ? srcOrPath.trim() : "";
      if (!raw) return;
      var lower = raw.toLowerCase();
      var isDataOrUrl = lower.indexOf("data:image/") === 0 || lower.indexOf("http://") === 0 || lower.indexOf("https://") === 0;
      sendAction("downloadImage", {
        path: isDataOrUrl ? undefined : raw,
        src: isDataOrUrl ? raw : undefined,
        name: typeof name === "string" ? name : undefined,
        saveAs: Boolean(opts && opts.saveAs),
      });
    },
    toast: function(message, kind) {
      if (typeof message !== "string" || !message.trim()) return;
      sendAction("toast", { message: message.trim(), kind: kind === "ok" || kind === "err" ? kind : "info" });
    },
    haptic: function(style) {
      sendAction("haptic", { style: typeof style === "string" ? style : "selection" });
    },
    openLightbox: function(srcOrTarget, nameOrOpts) {
      var itemsArg = null;
      var idx = 0;
      if (Array.isArray(srcOrTarget)) {
        itemsArg = srcOrTarget;
        idx = typeof nameOrOpts === "number"
          ? nameOrOpts
          : (nameOrOpts && typeof nameOrOpts === "object" && typeof nameOrOpts.index === "number" ? nameOrOpts.index : 0);
      } else if (srcOrTarget && typeof srcOrTarget === "object" && srcOrTarget.nodeType !== 1 && Array.isArray(srcOrTarget.items)) {
        itemsArg = srcOrTarget.items;
        idx = typeof srcOrTarget.index === "number"
          ? srcOrTarget.index
          : (typeof nameOrOpts === "number" ? nameOrOpts : 0);
      }
      if (itemsArg) {
        var normalized = [];
        for (var i = 0; i < itemsArg.length && normalized.length < 24; i++) {
          var entry = itemsArg[i];
          if (!entry) continue;
          var itemPath = typeof entry === "object" && typeof entry.path === "string" && entry.path.trim()
            ? entry.path.trim()
            : (entry && entry.nodeType === 1 && entry.getAttribute ? String(entry.getAttribute("data-rm-img") || "").trim() : "");
          var itemSrc = typeof entry === "string" ? entry.trim() : resolveMediaSource(entry.src !== undefined ? entry.src : entry);
          if (!itemPath && !itemSrc) continue;
          var itemName = (typeof entry === "object" && typeof entry.name === "string" && entry.name.trim())
            ? entry.name.trim()
            : (entry && entry.nodeType === 1 ? deriveMediaName(entry, "image") : undefined);
          normalized.push({ path: itemPath || undefined, src: itemSrc || undefined, name: itemName });
        }
        if (normalized.length === 0) return;
        lastLightboxAt = Date.now();
        sendAction("openLightbox", { items: normalized, index: Math.max(0, Math.min(normalized.length - 1, idx)) });
        return;
      }
      var target = srcOrTarget;
      var explicitName = typeof nameOrOpts === "string" ? nameOrOpts : undefined;
      var explicitPath = "";
      if (srcOrTarget && typeof srcOrTarget === "object" && srcOrTarget.nodeType !== 1 && (srcOrTarget.src !== undefined || srcOrTarget.path !== undefined)) {
        if (typeof srcOrTarget.path === "string") explicitPath = srcOrTarget.path.trim();
        target = srcOrTarget.src;
        if (!explicitName && typeof srcOrTarget.name === "string") explicitName = srcOrTarget.name;
      } else if (target && target.nodeType === 1 && target.getAttribute) {
        explicitPath = String(target.getAttribute("data-rm-img") || "").trim();
      }
      var resolved = resolveMediaSource(target);
      if (!explicitPath && !resolved) return;
      var resolvedName = explicitName && explicitName.trim()
        ? explicitName.trim()
        : (target && target.nodeType === 1 ? deriveMediaName(target, "image") : undefined);
      lastLightboxAt = Date.now();
      sendAction("openLightbox", { path: explicitPath || undefined, src: resolved || undefined, name: resolvedName });
    },
    openMedia: function(input) {
      if (!input) return;
      var opts = typeof input === "string" ? { path: input } : input;
      if (!opts || typeof opts !== "object") return;
      var mediaPath = typeof opts.path === "string" ? opts.path.trim() : "";
      var mediaSrc = typeof opts.src === "string" ? opts.src.trim() : "";
      if (!mediaPath && !mediaSrc) return;
      sendAction("openMedia", {
        path: mediaPath || undefined,
        src: mediaSrc || undefined,
        kind: opts.kind === "audio" ? "audio" : "video",
        title: typeof opts.title === "string" ? opts.title.trim() : undefined,
        caption: typeof opts.caption === "string" ? opts.caption.trim() : undefined,
        poster: typeof opts.poster === "string" ? opts.poster.trim() : undefined,
        currentTime: typeof opts.currentTime === "number" && isFinite(opts.currentTime) && opts.currentTime > 0 ? opts.currentTime : undefined,
        playbackRate: typeof opts.playbackRate === "number" && isFinite(opts.playbackRate) && opts.playbackRate > 0 ? opts.playbackRate : undefined,
        autoPlay: Boolean(opts.autoPlay),
        loop: Boolean(opts.loop),
        hasAudio: typeof opts.hasAudio === "boolean" ? opts.hasAudio : undefined,
      });
    },
  };

  // Route standard browser alert() and navigator.clipboard.writeText() cleanly through Ramulus's host bridge.
  try {
    global.alert = function(msg) {
      var text = msg == null ? "" : String(msg).trim();
      if (text) global.ramulus.toast(text, "info");
    };
  } catch (_) {}
  try {
    var bridgedClipboard = {
      writeText: function(text) {
        global.ramulus.copy(text == null ? "" : String(text));
        return Promise.resolve();
      },
    };
    if (global.navigator) {
      var origClip = global.navigator.clipboard;
      if (origClip && typeof origClip === "object") {
        try {
          Object.defineProperty(origClip, "writeText", { value: bridgedClipboard.writeText, configurable: true });
        } catch (_) {
          try {
            Object.defineProperty(global.navigator, "clipboard", { value: bridgedClipboard, configurable: true });
          } catch (_) {}
        }
      } else {
        try {
          Object.defineProperty(global.navigator, "clipboard", { value: bridgedClipboard, configurable: true });
        } catch (_) {}
      }
    }
  } catch (_) {}

  // Built-in media serializer & click-to-lightbox delegation so <img>, <svg> diagrams, and [data-rm-zoom]
  // surfaces open Ramulus's native Studio ImageLightbox (with multi-image gallery navigation) with zero boilerplate.
  var lastLightboxAt = 0;
  var downPos = null;

  function cleanXmlStyleValue(val) {
    return String(val || "").replace(/[<>&]/g, "");
  }

  function deriveMediaName(el, fallback) {
    if (!el || !el.getAttribute) return fallback || "image";
    var raw = el.getAttribute("data-name")
      || el.getAttribute("alt")
      || el.getAttribute("aria-label")
      || el.getAttribute("title")
      || "";
    if (!raw && typeof el.closest === "function") {
      var fig = el.closest("figure");
      var cap = fig ? fig.querySelector("figcaption") : null;
      if (cap && cap.textContent) raw = cap.textContent;
    }
    raw = String(raw).replace(/\\s+/g, " ").trim().slice(0, 64);
    return raw || fallback || "image";
  }

  function serializeImageElement(img) {
    if (!img) return "";
    var raw = String(img.currentSrc || img.getAttribute("src") || "").trim();
    if (raw.toLowerCase().indexOf("data:image/") === 0) return raw;
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      try {
        var maxEdge = 2400;
        var nw = img.naturalWidth;
        var nh = img.naturalHeight;
        var scale = Math.min(1, maxEdge / Math.max(nw, nh));
        var c = document.createElement("canvas");
        c.width = Math.max(1, Math.round(nw * scale));
        c.height = Math.max(1, Math.round(nh * scale));
        var ctx = c.getContext("2d");
        if (ctx) {
          ctx.drawImage(img, 0, 0, c.width, c.height);
          return c.toDataURL("image/png");
        }
      } catch (_) {}
    }
    return "";
  }

  function serializeSvgElement(svg) {
    if (!svg || typeof svg.cloneNode !== "function") return "";
    try {
      var clone = svg.cloneNode(true);
      if (!clone.getAttribute("xmlns")) clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      var rect = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
      var rw = rect && rect.width > 0 ? Math.round(rect.width) : 0;
      var rh = rect && rect.height > 0 ? Math.round(rect.height) : 0;
      if (!clone.getAttribute("viewBox") && rw > 0 && rh > 0) {
        clone.setAttribute("viewBox", "0 0 " + rw + " " + rh);
      }
      var wAttr = (clone.getAttribute("width") || "").trim();
      var hAttr = (clone.getAttribute("height") || "").trim();
      if ((!wAttr || /%$|auto$/i.test(wAttr)) && rw > 0) clone.setAttribute("width", String(rw));
      if ((!hAttr || /%$|auto$/i.test(hAttr)) && rh > 0) clone.setAttribute("height", String(rh));
      // Inline active Ramulus theme tokens so var(--text)/var(--chart-*)/currentColor render accurately inside <img>.
      var cs = global.getComputedStyle ? global.getComputedStyle(svg) : null;
      var rules = [];
      if (cs && cs.color) rules.push("color:" + cleanXmlStyleValue(cs.color));
      if (cs && cs.fontFamily) rules.push("font-family:" + cleanXmlStyleValue(cs.fontFamily));
      var toks = current && current.tokens ? current.tokens : null;
      if (toks) {
        var tks = Object.keys(toks);
        for (var i = 0; i < tks.length; i++) {
          var k = tks[i];
          var v = cleanXmlStyleValue(toks[k]);
          if (v) rules.push(k + ":" + v);
        }
      }
      if (rules.length > 0) {
        var styleEl = document.createElementNS("http://www.w3.org/2000/svg", "style");
        styleEl.textContent = ":root,svg{" + rules.join(";") + ";}";
        clone.insertBefore(styleEl, clone.firstChild);
      }
      if (typeof XMLSerializer !== "undefined") {
        return new XMLSerializer().serializeToString(clone);
      }
      return clone.outerHTML || "";
    } catch (_) {
      return svg.outerHTML || "";
    }
  }

  function serializeCanvasElement(canvas) {
    if (!canvas || typeof canvas.toDataURL !== "function") return "";
    try { return canvas.toDataURL("image/png"); } catch (_) { return ""; }
  }

  function resolveMediaSource(srcOrEl) {
    if (typeof srcOrEl === "string") return srcOrEl.trim();
    if (!srcOrEl || srcOrEl.nodeType !== 1) return "";
    var tag = String(srcOrEl.tagName || "").toUpperCase();
    if (tag === "IMG") return serializeImageElement(srcOrEl);
    if (tag === "SVG") return serializeSvgElement(srcOrEl);
    if (tag === "CANVAS") return serializeCanvasElement(srcOrEl);
    return "";
  }

  function hasInteractiveAncestor(el) {
    var cur = el ? el.parentElement : null;
    while (cur && cur !== document.body) {
      var tag = String(cur.tagName || "").toUpperCase();
      if (tag === "A" || tag === "BUTTON" || tag === "LABEL" || tag === "SUMMARY" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return true;
      var role = cur.getAttribute ? cur.getAttribute("role") : null;
      if (role === "button" || role === "link" || cur.hasAttribute("data-action") || cur.hasAttribute("onclick")) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isExplicitZoom(el) {
    if (!el || !el.hasAttribute) return false;
    if (el.hasAttribute("data-rm-zoom") || el.hasAttribute("data-zoom")) return true;
    var p = el.parentElement;
    return Boolean(p && p.hasAttribute && (p.hasAttribute("data-rm-zoom") || p.hasAttribute("data-zoom")));
  }

  function isZoomableImg(img) {
    if (!img || img.getAttribute("data-no-zoom") === "true") return false;
    var rawSrc = String(img.currentSrc || img.getAttribute("src") || "").trim();
    if (!rawSrc) return false;
    if (isExplicitZoom(img)) return true;
    if (hasInteractiveAncestor(img)) return false;
    if (img.naturalWidth >= 48 && img.naturalHeight >= 48) return true;
    var r = img.getBoundingClientRect ? img.getBoundingClientRect() : null;
    return Boolean(r && r.width >= 64 && r.height >= 48);
  }

  function isZoomableSvg(svg) {
    if (!svg || svg.getAttribute("data-no-zoom") === "true") return false;
    if (svg.classList && svg.classList.contains("rm-ic")) return false;
    if (svg.getAttribute("aria-hidden") === "true") return false;
    if (typeof svg.closest === "function" && svg.closest(".rm-mermaid")) return false;
    if (isExplicitZoom(svg)) return true;
    if (hasInteractiveAncestor(svg) || svg.hasAttribute("onclick")) return false;
    var r = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    return Boolean(r && r.width >= 120 && r.height >= 80);
  }

  function isZoomableCanvas(canvas) {
    return Boolean(canvas && isExplicitZoom(canvas) && canvas.getAttribute("data-no-zoom") !== "true");
  }

  function hydrateZoomableMedia(rootEl) {
    var scope = rootEl || document;
    if (!scope || !scope.querySelectorAll) return;
    var imgs = scope.querySelectorAll("img");
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      if (!img.__rmZoomLoadHook && !img.complete) {
        img.__rmZoomLoadHook = true;
        img.addEventListener("load", function() { hydrateZoomableMedia(document.body); }, { once: true });
      }
      if (isZoomableImg(img)) img.classList.add("rm-zoomable");
    }
    var svgs = scope.querySelectorAll("svg");
    for (var j = 0; j < svgs.length; j++) {
      if (!isStreamOpen(svgs[j]) && isZoomableSvg(svgs[j])) svgs[j].classList.add("rm-zoomable");
    }
    var canvases = scope.querySelectorAll("canvas");
    for (var k = 0; k < canvases.length; k++) {
      if (!isStreamOpen(canvases[k]) && canvases[k].getAttribute("data-rm-stream-pending") !== "1" && isZoomableCanvas(canvases[k])) canvases[k].classList.add("rm-zoomable");
    }
  }

  document.addEventListener("pointerdown", function(ev) {
    downPos = { x: ev.clientX, y: ev.clientY };
  }, { passive: true, capture: true });

  // Prevent default form navigation after user submit handlers run (so <form> works safely offline).
  document.addEventListener("submit", function(ev) {
    ev.preventDefault();
  });

  document.addEventListener("click", function(ev) {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    var t = ev.target;
    if (!t || typeof t.closest !== "function") return;
    var anchor = t.closest("a[href]");
    if (anchor) {
      var href = String(anchor.getAttribute("href") || "").trim();
      if (href === "#" || href.indexOf("#") === 0) {
        ev.preventDefault();
        if (href.length > 1) {
          var anchorId = href.slice(1);
          var dest = document.getElementById(anchorId) || document.getElementsByName(anchorId)[0];
          if (dest && typeof dest.scrollIntoView === "function") {
            dest.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        }
        return;
      }
      if (href) {
        if (/^ramulus:\\/\\//i.test(href)) {
          ev.preventDefault();
          if (global.ramulus) global.ramulus.openUri(href);
          return;
        }
        if (/^https?:\\/\\//i.test(href)) {
          ev.preventDefault();
          if (global.ramulus) global.ramulus.openUrl(href);
          return;
        }
        if (!/^(?:mailto|tel|javascript|data|blob|about):/i.test(href) && href.indexOf("//") !== 0) {
          ev.preventDefault();
          if (global.ramulus) global.ramulus.openFile(href);
          return;
        }
      }
    }
    if (Date.now() - lastLightboxAt < 200) return;
    if (downPos && (Math.abs(ev.clientX - downPos.x) > 8 || Math.abs(ev.clientY - downPos.y) > 8)) return;
    var img = t.closest("img");
    if (img && isZoomableImg(img)) {
      var clickedPath = String(img.getAttribute("data-rm-img") || "").trim();
      var clickedSrc = serializeImageElement(img);
      if (!clickedPath && !clickedSrc) return;
      var clickedName = deriveMediaName(img, "image");
      // Collect sibling zoomable images into a Studio Gallery when a card contains multiple images.
      var allImgs = document.querySelectorAll("img");
      var items = [];
      var activeIdx = 0;
      var totalChars = 0;
      var MAX_GALLERY_CHARS = 18000000;
      for (var i = 0; i < allImgs.length && items.length < 24; i++) {
        var node = allImgs[i];
        if (!isZoomableImg(node)) continue;
        var np = String(node.getAttribute("data-rm-img") || "").trim();
        var s = node === img ? clickedSrc : (np ? "" : serializeImageElement(node));
        if (!np && !s) continue;
        if (node !== img && s && totalChars + s.length > MAX_GALLERY_CHARS) continue;
        if (node === img) activeIdx = items.length;
        if (s) totalChars += s.length;
        items.push({ path: np || undefined, src: s || undefined, name: deriveMediaName(node, "image-" + (items.length + 1)) });
      }
      if (items.length > 1) {
        global.ramulus.openLightbox(items, activeIdx);
      } else {
        global.ramulus.openLightbox({ path: clickedPath || undefined, src: clickedSrc || undefined, name: clickedName });
      }
      return;
    }
    var svg = t.closest("svg");
    if (svg && isZoomableSvg(svg)) {
      // Do not hijack clicks on interactive sub-elements inside D3/custom SVGs.
      var sub = t;
      while (sub && sub !== svg) {
        var stag = String(sub.tagName || "").toUpperCase();
        if (stag === "A" || stag === "BUTTON" || (sub.hasAttribute && (sub.hasAttribute("onclick") || sub.hasAttribute("data-action") || sub.getAttribute("role") === "button"))) {
          return;
        }
        var scs = global.getComputedStyle ? global.getComputedStyle(sub) : null;
        if (scs && scs.cursor === "pointer") return;
        sub = sub.parentNode;
      }
      var svgStr = serializeSvgElement(svg);
      if (svgStr) global.ramulus.openLightbox(svgStr, deriveMediaName(svg, "diagram.svg"));
      return;
    }
    var canvas = t.closest("canvas");
    if (canvas && isZoomableCanvas(canvas)) {
      var dataUrl = serializeCanvasElement(canvas);
      if (dataUrl) global.ramulus.openLightbox(dataUrl, deriveMediaName(canvas, "chart.png"));
    }
  });

  applySnapshot(current);

  // In-place DOM morpher for progressive streaming shells (preserves hydrated widgets, loaded images, and scroll/layout).
  var streamMorphStyleEl = null;
  var streamMorphLastCss = "";
  var pendingStreamPatch = null;
  var streamMorphing = false;
  var readyPosted = false;
  var auditPosted = false;

  function applyStreamCss(css) {
    var next = typeof css === "string" ? css : "";
    if (next === streamMorphLastCss) return;
    streamMorphLastCss = next;
    if (!streamMorphStyleEl) {
      streamMorphStyleEl = document.createElement("style");
      streamMorphStyleEl.id = "__rm_stream_style__";
      (document.head || document.documentElement).appendChild(streamMorphStyleEl);
    }
    streamMorphStyleEl.textContent = next;
  }

  function syncMorphAttrs(dst, src) {
    var dstAttrs = dst.attributes;
    for (var i = dstAttrs.length - 1; i >= 0; i--) {
      var name = dstAttrs[i].name;
      if (name.indexOf("data-rm-") === 0 && (name.slice(-6) === "-ready" || name === "data-rm-img-state" || name === "data-rm-morph-wrap")) continue;
      if (name === "src" && dst.tagName === "IMG" && dst.hasAttribute("data-rm-img")) continue;
      if (name === "class" && dst.classList && dst.classList.contains("rm-stream-enter")) continue;
      if (!src.hasAttribute(name)) dst.removeAttribute(name);
    }
    var srcAttrs = src.attributes;
    for (var j = 0; j < srcAttrs.length; j++) {
      var sa = srcAttrs[j];
      if (sa.name === "class") {
        var keepEnter = Boolean(dst.classList && dst.classList.contains("rm-stream-enter"));
        var nextCls = keepEnter ? (sa.value ? sa.value + " rm-stream-enter" : "rm-stream-enter") : sa.value;
        if (dst.getAttribute("class") !== nextCls) dst.setAttribute("class", nextCls);
      } else if (dst.getAttribute(sa.name) !== sa.value) {
        dst.setAttribute(sa.name, sa.value);
      }
    }
  }

  function markStreamEnter(node) {
    if (node && node.nodeType === 1 && node.namespaceURI === "http://www.w3.org/1999/xhtml") {
      node.classList.add("rm-stream-enter");
    }
  }

  function canPreserveMorphNode(cur, next) {
    if (!cur || !next || cur.nodeType !== 1 || next.nodeType !== 1) return false;
    if (cur.__rmOrigSig && computeNodeSig(next) === cur.__rmOrigSig) return true;
    if (cur.tagName === "IMG" && next.tagName === "IMG") {
      var p1 = cur.getAttribute("data-rm-img");
      var p2 = next.getAttribute("data-rm-img");
      if (p1 && p1 !== p2) {
        clearImageFallback(cur);
        cur.parentNode.replaceChild(next.cloneNode(true), cur);
        return true;
      }
      if (p1 && p1 === p2 && cur.getAttribute("data-rm-img-state")) {
        syncMorphAttrs(cur, next);
        return true;
      }
    }
    return false;
  }

  function morphDomNode(cur, next) {
    if (cur.nodeType !== next.nodeType) {
      var rep = next.cloneNode(true);
      markStreamEnter(rep);
      cur.parentNode.replaceChild(rep, cur);
      return;
    }
    if (cur.nodeType === 3 || cur.nodeType === 8) {
      if (cur.nodeValue !== next.nodeValue) cur.nodeValue = next.nodeValue;
      return;
    }
    if (cur.nodeType !== 1) return;
    if (canPreserveMorphNode(cur, next)) return;
    if (cur.tagName !== next.tagName || cur.namespaceURI !== next.namespaceURI) {
      var repEl = next.cloneNode(true);
      markStreamEnter(repEl);
      cur.parentNode.replaceChild(repEl, cur);
      return;
    }
    if (cur.__rmOrigSig) {
      var fresh = next.cloneNode(true);
      cur.parentNode.replaceChild(fresh, cur);
      return;
    }
    syncMorphAttrs(cur, next);
    morphDomChildren(cur, next);
  }

  function morphDomChildren(curParent, nextParent) {
    var nextKids = Array.prototype.slice.call(nextParent.childNodes);
    for (var i = 0; i < nextKids.length; i++) {
      var nextChild = nextKids[i];
      var curChild = curParent.childNodes[i];
      if (!curChild) {
        var appended = nextChild.cloneNode(true);
        markStreamEnter(appended);
        curParent.appendChild(appended);
      } else {
        morphDomNode(curChild, nextChild);
      }
    }
    while (curParent.childNodes.length > nextKids.length) {
      curParent.removeChild(curParent.lastChild);
    }
  }

  function hydrateAllWidgets(scope) {
    hydrateIcons(scope);
    hydrateDeclarativeMermaid();
    hydrateShowcases(scope);
    hydrateCompareWidgets(scope);
    hydrateDisclosures(scope);
    hydrateCodeBlocks(scope);
    hydrateDiffBlocks(scope);
    hydrateSmartTables(scope);
    hydrateMediaPlayers(scope);
    if (cfg.streamMode || scope === document) reportVideoLayout();
    hydrateLocalImages(scope);
    hydrateZoomableMedia(scope);
  }

  function postReadyOnce() {
    if (readyPosted) return;
    readyPosted = true;
    var h = measure();
    try { parent.postMessage({ __ramulusGenuiReady: true, nonce: nonce, height: h || undefined }, "*"); } catch (_) {}
  }

  function runPostPaintAudit() {
    if (auditPosted || errShown || !document.body) return;
    // Skip layout-box heuristics in headless DOM environments without a real layout engine.
    var hasLayout = typeof global.innerHeight === "number" && global.innerHeight > 0 && document.body.offsetWidth > 0;
    var bodyText = (document.body.textContent || "").trim();
    var hasScriptsInDoc = document.querySelectorAll("script").length > 1;
    var mountRoot = document.getElementById("root") || document.getElementById("app");
    var emptyMount = Boolean(
      hasScriptsInDoc &&
      mountRoot &&
      mountRoot.childNodes.length === 0 &&
      bodyText.length === 0 &&
      !document.querySelector("svg,canvas,img,table,video,audio")
    );
    var collapsed = Boolean(
      hasLayout &&
      measureContentHeight() < 8 &&
      (document.body.innerHTML || "").trim().length > 0 &&
      !document.querySelector("[data-rm-stream-open='1']")
    );
    if (emptyMount || collapsed) {
      auditPosted = true;
      try {
        parent.postMessage({ __ramulusGenuiAudit: true, nonce: nonce, issue: emptyMount ? "empty_mount" : "empty_render" }, "*");
      } catch (_) {}
    }
  }

  function applyStreamPatch(data) {
    if (!document.body) {
      pendingStreamPatch = data;
      return;
    }
    var root = document.getElementById("__rm_stream_root__");
    if (!root) {
      root = document.createElement("div");
      root.id = "__rm_stream_root__";
      document.body.appendChild(root);
    }
    var isFinal = Boolean(data.final);
    if (document.documentElement) {
      if (isFinal) document.documentElement.removeAttribute("data-rm-streaming");
      else document.documentElement.setAttribute("data-rm-streaming", "true");
    }
    streamMorphing = true;
    try {
      applyStreamCss(data.styles || "");
      if (typeof data.bodyClass === "string") root.className = data.bodyClass;
      if (typeof data.bodyStyle === "string") root.setAttribute("style", data.bodyStyle);
      var tpl = document.createElement("template");
      tpl.innerHTML = typeof data.bodyHtml === "string" ? data.bodyHtml : "";
      morphDomChildren(root, tpl.content);
    } finally {
      streamMorphing = false;
    }
    hydrateAllWidgets(root);
    var h = measure();
    if (h && Math.abs(h - lastH) > 2) {
      lastH = h;
      try { parent.postMessage({ __ramulusGenuiHeight: true, nonce: nonce, height: h }, "*"); } catch (_) {}
    }
    try {
      parent.postMessage({ __ramulusGenuiStreamAck: true, nonce: nonce, seq: data.seq || 0, height: h, final: isFinal }, "*");
    } catch (_) {}
    if (isFinal) {
      postReadyOnce();
      setTimeout(runPostPaintAudit, 220);
    }
  }

  document.addEventListener("animationend", function(ev) {
    if (ev && ev.animationName === "rmStreamFadeIn" && ev.target && ev.target.classList) {
      ev.target.classList.remove("rm-stream-enter");
    }
  }, { passive: true });

  global.addEventListener("message", function(ev) {
    if (ev.source !== parent) return;
    var data = ev.data;
    if (!data || data.nonce !== nonce) return;
    if (data.__ramulusGenuiPlayback && expandedVideo && data.playbackId === expandedVideo.id) {
      var pendingVideo = expandedVideo;
      expandedVideo = null;
      pendingVideo.restore(data.state);
      return;
    }
    if (data.__ramulusGenuiMotion && typeof data.hidden === "boolean") {
      var root = document.documentElement;
      if (root.hasAttribute("data-rm-motion-hidden") !== data.hidden) {
        root.toggleAttribute("data-rm-motion-hidden", data.hidden);
        global.dispatchEvent(new Event("ramulus:motionchange"));
      }
      return;
    }
    if (data.__ramulusGenuiTheme && data.snapshot) {
      applySnapshot(data.snapshot);
      return;
    }
    if (data.__ramulusGenuiMeasure && !lastH) {
      postHeight();
      return;
    }
    if (data.__ramulusGenuiStreamPatch && cfg.streamMode) {
      applyStreamPatch(data);
      return;
    }
    if (data.__ramulusGenuiStateSync && data.state) {
      applyRemoteStateSync(data.state);
      return;
    }
    if (data.__ramulusGenuiRpcResult && typeof data.callId === "string") {
      var pending = rpcPending[data.callId];
      if (!pending) return;
      if (data.progress && pending.progress) { pending.progress(data.progress); return; }
      delete rpcPending[data.callId];
      clearTimeout(pending.timer);
      if (data.ok) pending.resolve(data);
      else {
        var rpcErr = new Error(typeof data.error === "string" ? data.error : "RPC failed");
        if (typeof data.code === "string" && data.code) rpcErr.code = data.code;
        if (typeof data.status === "number") rpcErr.status = data.status;
        pending.reject(rpcErr);
      }
    }
  });
  function cleanupBlobUrls() {
    for (var i = 0; i < createdBlobUrls.length; i++) {
      try { URL.revokeObjectURL(createdBlobUrls[i]); } catch (_) {}
    }
    createdBlobUrls.length = 0;
  }
  global.addEventListener("pagehide", cleanupBlobUrls);
  global.addEventListener("unload", cleanupBlobUrls);

  // Subtle native haptics on coarse-pointer taps on Ramulus native controls
  document.addEventListener("pointerdown", function(ev) {
    if (ev.pointerType !== "touch") return;
    var t = ev.target;
    if (t && typeof t.closest === "function" && t.closest(".rm-btn,.rm-seg button,.rm-tab,.rm-chip,.rm-sc-filter,.rm-sc-thumb,.rm-subcard[data-interactive='true'],.rm-list-item[data-interactive='true'],button.rm-list-item,a.rm-list-item")) {
      sendAction("haptic", { style: "selection" });
    }
  }, { passive: true });

  // Forward fine-pointer hover across sandboxed iframe boundary so the parent floating pill reveals cleanly
  if (document.documentElement) {
    var postHover = function(state) {
      try { parent.postMessage({ __ramulusGenuiHover: true, nonce: nonce, hovered: state }, "*"); } catch (_) {}
    };
    document.documentElement.addEventListener("pointerenter", function(ev) {
      if (ev.pointerType === "touch") return;
      postHover(true);
    }, { passive: true });
    document.documentElement.addEventListener("pointerleave", function(ev) {
      if (ev.pointerType === "touch") return;
      postHover(false);
    }, { passive: true });
    document.addEventListener("mouseleave", function() { postHover(false); }, { passive: true });
    global.addEventListener("blur", function() { postHover(false); }, { passive: true });
  }

  // Nonce-authenticated auto-height bridge with content-box measurement, 100vh ratchet guard,
  // and A<->B oscillation damper so tall or responsive surfaces never bounce.
  var lastH = 0, raf = 0, ratchet = 0, prevVh = global.innerHeight;
  var hist = [], lockH = 0, lockUntil = 0;
  function measureContentHeight() {
    var b = document.body;
    if (!b) return 0;
    var cs = global.getComputedStyle ? global.getComputedStyle(b) : null;
    var padBottom = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
    var bRect = b.getBoundingClientRect ? b.getBoundingClientRect() : null;
    var docRect = document.documentElement && document.documentElement.getBoundingClientRect ? document.documentElement.getBoundingClientRect() : null;
    var originTop = docRect ? docRect.top : (bRect ? bRect.top : 0);
    var maxBottom = 0;
    if (bRect && b.children && b.children.length > 0) {
      for (var i = 0; i < b.children.length; i++) {
        var el = b.children[i];
        if (!el || el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
        var ecs = global.getComputedStyle ? global.getComputedStyle(el) : null;
        if (ecs && (ecs.display === "none" || ecs.position === "fixed")) continue;
        var r = el.getBoundingClientRect();
        if (r.height > 0 || r.width > 0) {
          var mb = ecs ? (parseFloat(ecs.marginBottom) || 0) : 0;
          var bottom = (r.bottom - originTop) + mb;
          if (bottom > maxBottom) maxBottom = bottom;
        }
      }
    }
    // Direct children miss trailing text and overflowing descendants. The body can shrink
    // below the current viewport, unlike documentElement.scrollHeight.
    var boxH = maxBottom > 0 ? Math.ceil(maxBottom + padBottom + 2) : 0;
    return Math.max(boxH, b.scrollHeight, b.offsetHeight);
  }
  function measure() {
    var b = document.body;
    // A newly attached frame can still have a zero viewport while body
    // padding gives it a nonzero offsetWidth and wraps every character.
    if (!b || !global.innerWidth || !b.offsetWidth) return 0;
    // In fullscreen the player is out of flow. Its remaining caption must
    // never replace the inline height and move the conversation behind it.
    if (document.fullscreenElement || document.webkitFullscreenElement) return lastH;
    var h = measureContentHeight();
    if (!h) return 0;
    var vh = global.innerHeight;
    // A 100vh panel plus a heading can grow by much more than 48px on each
    // resize. Stop following repeated viewport growth, regardless of the size of the heading.
    var excess = h - vh;
    var followsViewport = Math.abs(excess - (vh - prevVh)) <= 2;
    if (vh > prevVh && h > lastH && excess > 0 && (excess <= 48 || followsViewport)) {
      ratchet++;
      if (ratchet >= 3) return lastH;
    } else {
      ratchet = 0;
    }
    prevVh = vh;
    return Math.min(Math.max(Math.ceil(h), 80), ${GENUI_MAX_INLINE_HEIGHT});
  }
  function postHeight() {
    raf = 0;
    // document.fonts.ready can resolve while only the head exists.
    // The 80px minimum is not a measurement of the pending widgets.
    if (document.readyState === "loading" || !document.body) return;
    var now = Date.now();
    var h = measure();
    if (!h || Math.abs(h - lastH) <= 2) return;
    if (lockH && now < lockUntil && h <= lockH) return;
    // Detect A -> B -> A oscillation within 800ms and lock to max(A, B) to break feedback loops.
    hist.push({ h: h, t: now });
    while (hist.length > 6 || (hist.length > 0 && now - hist[0].t > 800)) hist.shift();
    if (hist.length >= 3) {
      var prev2 = hist[hist.length - 3].h;
      var prev1 = hist[hist.length - 2].h;
      if (Math.abs(h - prev2) <= 4 && Math.abs(h - prev1) > 4) {
        lockH = Math.max(h, prev1);
        lockUntil = now + 1200;
        if (Math.abs(lockH - lastH) <= 2) return;
        h = lockH;
      }
    }
    lastH = h;
    try { parent.postMessage({ __ramulusGenuiHeight: true, nonce: nonce, height: h }, "*"); } catch (_) {}
  }
  function scheduleMeasure() {
    if (!raf) raf = requestAnimationFrame(postHeight);
  }
  global.addEventListener("resize", scheduleMeasure, { passive: true });
  // Reset oscillation lock on genuine user interaction inside the surface (e.g. tab switch / accordion).
  document.addEventListener("click", function() { lockH = 0; lockUntil = 0; hist.length = 0; }, { passive: true, capture: true });
  document.addEventListener("input", function() { lockH = 0; lockUntil = 0; hist.length = 0; }, { passive: true, capture: true });
  global.addEventListener("load", function() {
    hydrateZoomableMedia(document.body);
    scheduleMeasure();
    if (!cfg.streamMode) {
      postReadyOnce();
      setTimeout(runPostPaintAudit, 220);
    }
  });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(scheduleMeasure).catch(function(){});
  }
  function attachObservers() {
    if (!document.body) return;
    if (pendingErrorMsg && !errShown) {
      var queued = pendingErrorMsg;
      pendingErrorMsg = null;
      reportRuntimeError(queued);
    }
    if (cfg.streamMode) {
      if (pendingStreamPatch) {
        var queuedPatch = pendingStreamPatch;
        pendingStreamPatch = null;
        applyStreamPatch(queuedPatch);
      }
      try { parent.postMessage({ __ramulusGenuiShellReady: true, nonce: nonce }, "*"); } catch (_) {}
    } else {
      hydrateAllWidgets(document.body);
      reportVideoLayout();
    }
    if (typeof ResizeObserver !== "undefined") {
      try { new ResizeObserver(scheduleMeasure).observe(document.body); } catch (_) {}
    }
    if (typeof MutationObserver !== "undefined") {
      try {
        new MutationObserver(function(mutations) {
          if (streamMorphing) return;
          var hasAdded = false;
          for (var i = 0; i < mutations.length; i++) {
            if (mutations[i].addedNodes && mutations[i].addedNodes.length > 0) {
              hasAdded = true;
              break;
            }
          }
          if (hasAdded) {
            hydrateAllWidgets(document.body);
          }
          scheduleMeasure();
        }).observe(document.body, { childList: true, subtree: true });
      } catch (_) {}
    }
    scheduleMeasure();
    if (!cfg.streamMode) {
      requestAnimationFrame(postReadyOnce);
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachObservers, { once: true });
  } else {
    attachObservers();
  }
  // Offscreen sandbox frames can have animation frames suspended until
  // they intersect. Retry the first real layout on the existing timers so
  // a card can settle while it is still in the thread's overscan window.
  function checkInitialLayout() {
    hydrateZoomableMedia(document.body);
    if (!lastH) postHeight();
    else scheduleMeasure();
  }
  setTimeout(checkInitialLayout, 50);
  setTimeout(checkInitialLayout, 220);

  // Graceful inline runtime error reporting (sync + unhandled Promise rejections, including early <head> errors)
  var errShown = false;
  var pendingErrorMsg = null;
  function reportRuntimeError(msg) {
    if (errShown) return;
    if (!document.body) {
      if (!pendingErrorMsg) pendingErrorMsg = String(msg || "Runtime error");
      return;
    }
    errShown = true;
    var errStr = String(msg || "Runtime error");
    try { parent.postMessage({ __ramulusGenuiError: true, nonce: nonce, message: errStr.slice(0, 600) }, "*"); } catch (_) {}
    var box = document.createElement("div");
    box.className = "rm-callout is-err";
    box.setAttribute("role", "alert");
    box.style.marginTop = "10px";
    box.textContent = (cfg.runtimeErrorTemplate || "Visual script error: {message}").replace("{message}", errStr);
    document.body.appendChild(box);
    scheduleMeasure();
  }
  global.addEventListener("error", function(ev) {
    reportRuntimeError((ev && ev.error && ev.error.message) || (ev && ev.message) || "Runtime error");
  });
  global.addEventListener("unhandledrejection", function(ev) {
    var r = ev && ev.reason;
    reportRuntimeError((r && r.message) || (typeof r === "string" ? r : "Unhandled promise rejection"));
  });
})(window);`;
}

// In messages, keep vertical scrolling with the conversation and bound automatic thumbnails.
const GENUI_INLINE_CSS = `
.rm-code-scroll,.rm-diff-scroll{max-height:none;}
:where(body, #__rm_stream_root__, .rm-card) > img[data-rm-img]:where(:not([width],[height],[style])){
  max-width:min(100%,360px);max-height:260px;object-fit:contain;
}
.rm-sc-stage{max-height:320px;}
.rm-cmp-stage{max-height:300px;}
@media(max-width:480px){
  :where(body, #__rm_stream_root__, .rm-card) > img[data-rm-img]:where(:not([width],[height],[style])){
    max-width:min(100%,260px);max-height:196px;
  }
}
`;

export interface BuildGenuiDocOptions {
  inline?: boolean;
  nonce: string;
  snapshot: RamulusVisualSnapshot;
  initialState?: Record<string, string> | undefined;
  labels?: Record<string, string> | undefined;
  libScripts?: Partial<Record<GenuiLib, string>> | undefined;
  libs?: readonly GenuiLib[] | undefined;
  runtimeErrorTemplate?: string | undefined;
  mermaidLoadingLabel?: string | undefined;
  mermaidZoomLabel?: string | undefined;
}

/**
 * Builds the complete sandboxed `srcDoc` HTML for a Ramulus GenUI surface with byte-0 offline CSP,
 * live Ramulus tokens & native UI kit CSS, `window.ramulus` bridge, and declared offline libraries.
 */
export function buildGenuiSrcDoc(html: string, opts: BuildGenuiDocOptions): string {
  const { nonce, snapshot } = opts;
  const stripped = html.replace(/^\uFEFF?\s*<!doctype\b[^>]*>/i, "");
  const effectiveLibs = inferGenuiLibs(stripped, opts.libs);
  const preparedHtml = prepareGenuiUserHtml(stripped, effectiveLibs.includes("react"));
  const tokenCss = formatTokenCss(snapshot);
  const bridgeScript = buildGenuiBridgeScript(
    nonce,
    snapshot,
    opts.runtimeErrorTemplate ?? "Visual script error: {message}",
    opts.mermaidLoadingLabel ?? "Rendering diagram…",
    opts.mermaidZoomLabel ?? "Click to zoom diagram",
    opts.initialState,
    opts.labels,
    { inline: opts.inline },
  );
  const injectedLibs = effectiveLibs
    .map((lib) => opts.libScripts?.[lib])
    .filter((src): src is string => Boolean(src))
    .map((src) => `<script>${escapeInlineScript(src)}</script>`)
    .join("");

  return [
    `<!doctype html>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${GENUI_OFFLINE_CSP}">`,
    `<style>${tokenCss}\n${GENUI_NATIVE_KIT_CSS}${opts.inline ? GENUI_INLINE_CSS : ""}</style>`,
    `<script>${escapeInlineScript(bridgeScript)}</script>`,
    injectedLibs,
    preparedHtml,
  ].join("");
}

export interface GenuiStreamPatchPayload {
  seq: number;
  styles: string;
  bodyHtml: string;
  bodyClass?: string;
  bodyStyle?: string;
  final?: boolean;
}

/**
 * Builds a persistent, zero-reload streaming sandbox shell for progressive GenUI rendering.
 * Enforces `script-src 'nonce-...'` (NO `'unsafe-inline'`) so ONLY our trusted bridge/morpher runs
 * during streaming — untrusted HTML scripts and inline event handlers are blocked at the CSP engine level.
 */
export function buildGenuiStreamingShellDoc(opts: BuildGenuiDocOptions): string {
  const { nonce, snapshot } = opts;
  const scriptNonce = nonce.replace(/[^A-Za-z0-9_-]/g, "") || "rmgstream";
  const strictStreamCsp = `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; object-src 'none';`;
  const tokenCss = formatTokenCss(snapshot);
  const bridgeScript = buildGenuiBridgeScript(
    nonce,
    snapshot,
    opts.runtimeErrorTemplate ?? "Visual script error: {message}",
    opts.mermaidLoadingLabel ?? "Rendering diagram…",
    opts.mermaidZoomLabel ?? "Click to zoom diagram",
    opts.initialState,
    opts.labels,
    { inline: opts.inline, streamMode: true },
  );
  return [
    `<!doctype html>`,
    `<html data-rm-streaming="true">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${strictStreamCsp}">`,
    `<style>${tokenCss}\n${GENUI_NATIVE_KIT_CSS}${opts.inline ? GENUI_INLINE_CSS : ""}</style>`,
    `<script nonce="${scriptNonce}">${escapeInlineScript(bridgeScript)}</script>`,
    `</head>`,
    `<body><div id="__rm_stream_root__"></div></body>`,
    `</html>`,
  ].join("");
}

/** Pushes an incremental stabilized DOM/CSS patch into a live streaming GenUI or HTML sandbox shell. */
export function postGenuiStreamPatch(
  iframe: HTMLIFrameElement | null,
  nonce: string,
  patch: GenuiStreamPatchPayload,
): void {
  try {
    iframe?.contentWindow?.postMessage(
      {
        __ramulusGenuiStreamPatch: true,
        nonce,
        seq: patch.seq,
        styles: patch.styles,
        bodyHtml: patch.bodyHtml,
        bodyClass: patch.bodyClass ?? "",
        bodyStyle: patch.bodyStyle ?? "",
        final: Boolean(patch.final),
      },
      "*",
    );
  } catch {
    // Frame may still be mounting or torn down
  }
}

/**
 * Builds a persistent, zero-reload streaming sandbox shell for plain `html` fences in `InlineHtmlCard`.
 * Enforces `script-src 'nonce-...'` (NO `'unsafe-inline'`) so untrusted streamed HTML executes ZERO scripts
 * while still supporting smooth in-place DOM morphing, live theme sync, and auto-height measurement.
 */
export function buildHtmlStreamingShellDoc(opts: {
  nonce: string;
  snapshot: RamulusVisualSnapshot;
  maxHeight?: number;
}): string {
  const { nonce, snapshot } = opts;
  const maxHeight = opts.maxHeight ?? 2800;
  const scriptNonce = nonce.replace(/[^A-Za-z0-9_-]/g, "") || "ramstream";
  const strictStreamCsp = `default-src 'none'; script-src 'nonce-${scriptNonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:; connect-src 'none'; form-action 'none'; object-src 'none';`;
  const tokenCss = formatTokenCss(snapshot);
  const scheme = snapshot.appearance;
  const morphScript = `(function(global){
    var nonce = ${serializeInlineScriptJson(nonce)};
    var maxH = ${Math.round(maxHeight)};
    var styleEl = null, lastCss = "", lastH = 0, raf = 0, pending = null;
    document.addEventListener("submit", function(ev){ ev.preventDefault(); });
    function applySnap(s){
      if(!s || !s.tokens) return;
      var r = document.documentElement;
      r.style.colorScheme = s.appearance === "dark" ? "dark" : "light";
      var ks = Object.keys(s.tokens);
      for(var i = 0; i < ks.length; i++) r.style.setProperty(ks[i], s.tokens[ks[i]]);
    }
    function applyCss(css){
      var next = typeof css === "string" ? css : "";
      if(next === lastCss) return;
      lastCss = next;
      if(!styleEl){
        styleEl = document.createElement("style");
        styleEl.id = "__rm_stream_style__";
        (document.head || document.documentElement).appendChild(styleEl);
      }
      styleEl.textContent = next;
    }
    function syncAttrs(dst, src){
      var da = dst.attributes;
      for(var i = da.length - 1; i >= 0; i--){
        var nm = da[i].name;
        if(!src.hasAttribute(nm)) dst.removeAttribute(nm);
      }
      var sa = src.attributes;
      for(var j = 0; j < sa.length; j++){
        if(dst.getAttribute(sa[j].name) !== sa[j].value) dst.setAttribute(sa[j].name, sa[j].value);
      }
    }
    function morphNode(cur, next){
      if(cur.nodeType !== next.nodeType){ cur.parentNode.replaceChild(next.cloneNode(true), cur); return; }
      if(cur.nodeType === 3 || cur.nodeType === 8){ if(cur.nodeValue !== next.nodeValue) cur.nodeValue = next.nodeValue; return; }
      if(cur.nodeType !== 1) return;
      if(cur.tagName !== next.tagName || cur.namespaceURI !== next.namespaceURI){ cur.parentNode.replaceChild(next.cloneNode(true), cur); return; }
      syncAttrs(cur, next);
      morphKids(cur, next);
    }
    function morphKids(curP, nextP){
      var kids = Array.prototype.slice.call(nextP.childNodes);
      for(var i = 0; i < kids.length; i++){
        var cur = curP.childNodes[i];
        if(!cur) curP.appendChild(kids[i].cloneNode(true));
        else morphNode(cur, kids[i]);
      }
      while(curP.childNodes.length > kids.length) curP.removeChild(curP.lastChild);
    }
    function measure(){
      var b = document.body;
      if(!b) return 0;
      return Math.min(Math.max(Math.ceil(Math.max(b.scrollHeight, b.offsetHeight)), 80), maxH);
    }
    function postHeight(){
      raf = 0;
      var h = measure();
      if(!h || Math.abs(h - lastH) <= 2) return;
      lastH = h;
      try { parent.postMessage({ __ramulusHtmlHeight: true, nonce: nonce, height: h }, "*"); } catch(_) {}
    }
    function sched(){ if(!raf) raf = requestAnimationFrame(postHeight); }
    function applyPatch(data){
      if(!document.body){ pending = data; return; }
      var root = document.getElementById("__rm_stream_root__");
      if(!root){ root = document.createElement("div"); root.id = "__rm_stream_root__"; document.body.appendChild(root); }
      applyCss(data.styles || "");
      if(typeof data.bodyClass === "string") root.className = data.bodyClass;
      if(typeof data.bodyStyle === "string") root.setAttribute("style", data.bodyStyle);
      var tpl = document.createElement("template");
      tpl.innerHTML = typeof data.bodyHtml === "string" ? data.bodyHtml : "";
      morphKids(root, tpl.content);
      var h = measure();
      if(h && Math.abs(h - lastH) > 2){
        lastH = h;
        try { parent.postMessage({ __ramulusHtmlHeight: true, nonce: nonce, height: h }, "*"); } catch(_) {}
      }
      try { parent.postMessage({ __ramulusGenuiStreamAck: true, nonce: nonce, seq: data.seq || 0, height: h, final: Boolean(data.final) }, "*"); } catch(_) {}
    }
    global.addEventListener("message", function(ev){
      if(ev.source !== parent) return;
      var d = ev.data;
      if(!d || d.nonce !== nonce) return;
      if(d.__ramulusGenuiTheme && d.snapshot){ applySnap(d.snapshot); return; }
      if(d.__ramulusGenuiStreamPatch){ applyPatch(d); return; }
    });
    function boot(){
      if(pending){ var p = pending; pending = null; applyPatch(p); }
      if(typeof ResizeObserver !== "undefined" && document.body){ try { new ResizeObserver(sched).observe(document.body); } catch(_) {} }
      try { parent.postMessage({ __ramulusGenuiShellReady: true, nonce: nonce }, "*"); } catch(_) {}
      sched();
    }
    if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
    else boot();
  })(window);`;
  return [
    `<!doctype html>`,
    `<html data-rm-streaming="true">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<meta http-equiv="Content-Security-Policy" content="${strictStreamCsp}">`,
    `<style>${tokenCss}:where(html){margin:0;padding:0;}:where(body){margin:0;padding:12px;box-sizing:border-box;font-family:var(--font-sans);color-scheme:${scheme};background:var(--stage-panel,var(--surface));color:var(--text);}:where(*){box-sizing:border-box;}</style>`,
    `<script nonce="${scriptNonce}">${escapeInlineScript(morphScript)}</script>`,
    `</head>`,
    `<body><div id="__rm_stream_root__"></div></body>`,
    `</html>`,
  ].join("");
}

export interface StandaloneGenuiExportOptions {
  mermaidSvgs?: ReadonlyMap<string, string> | Record<string, string> | undefined;
  resolvedImages?: ReadonlyMap<string, string> | Record<string, string> | undefined;
  labels?: Record<string, string> | undefined;
}

const MAX_STANDALONE_EXPORT_IMAGE_CHARS = 12_000_000;

/** Builds a clean standalone HTML export that remains styled (including captured Mermaid SVGs & local previews) when opened offline. */
export function buildStandaloneGenuiExportHtml(
  doc: Pick<GenuiSurfaceDocument, "title" | "html" | "libs">,
  snapshot: RamulusVisualSnapshot,
  libScripts?: Partial<Record<GenuiLib, string>>,
  exportOpts?: StandaloneGenuiExportOptions,
): string {
  const stripped = rewriteRawLocalMediaTags(doc.html.replace(/^\uFEFF?\s*<!doctype\b[^>]*>/i, ""));
  const safeTitle = doc.title.replace(/[<>&"]/g, (ch) =>
    ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;",
  );
  const tokenCss = formatTokenCss(snapshot);
  const bg = snapshot.tokens["--surface"] || (snapshot.appearance === "dark" ? "#242a26" : "#fcfcf9");
  const mermaidMap: Record<string, string> = {};
  if (exportOpts?.mermaidSvgs) {
    const entries =
      exportOpts.mermaidSvgs instanceof Map
        ? Array.from(exportOpts.mermaidSvgs.entries())
        : Object.entries(exportOpts.mermaidSvgs);
    for (const [code, svg] of entries) {
      if (code.trim() && svg.trim()) mermaidMap[code.trim()] = svg;
    }
  }
  const imageMap: Record<string, string> = {};
  if (exportOpts?.resolvedImages) {
    const entries =
      exportOpts.resolvedImages instanceof Map
        ? Array.from(exportOpts.resolvedImages.entries())
        : Object.entries(exportOpts.resolvedImages);
    let usedChars = 0;
    for (const [rawPath, url] of entries) {
      const k = rawPath.trim();
      if (!k || !url.startsWith("data:image/")) continue;
      if (usedChars + url.length > MAX_STANDALONE_EXPORT_IMAGE_CHARS) continue;
      imageMap[k] = url;
      usedChars += url.length;
    }
  }
  const exportLabels = exportOpts?.labels ?? {};
  const stubBridge = `(function(g){var snap=${serializeInlineScriptJson(snapshot)},ICONS=${serializeInlineScriptJson(ICON_PATHS)},MM=${serializeInlineScriptJson(mermaidMap)},IMGS=${serializeInlineScriptJson(imageMap)},LABELS=${serializeInlineScriptJson(exportLabels)},st=Object.create(null);function lbl(k,f){return(LABELS&&typeof LABELS[k]==="string"&&LABELS[k])?LABELS[k]:f;}function esc(s){return String(s).replace(/&/g,"&amp;").replace(/"/g,"&quot;").replace(/</g,"&lt;").replace(/>/g,"&gt;");}function icon(n,o){var d=ICONS[n];if(!d)return "";o=o||{};var sz=o.size>0?o.size:15,sw=o.strokeWidth>0?o.strokeWidth:1.7;return '<svg class="rm-ic'+(o.className?" "+esc(o.className):"")+'" width="'+sz+'" height="'+sz+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="'+sw+'" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'+d+'"/></svg>';}${GENUI_TABLE_RUNTIME_JS}var exportState={get:function(k,f){return k in st?st[k]:f;},set:function(k,v){st[k]=v;},remove:function(k){delete st[k];},clear:function(){st=Object.create(null);},all:function(){return Object.assign({},st);},onChange:function(){return function(){};}};var copyFn=${standaloneClipboardCopy};var tblRt=createGenuiTableRuntime({stateApi:exportState,lbl:lbl,renderIconSvg:icon,scheduleMeasure:function(){},onCopy:function(t){copyFn(t);},escapeAttr:esc});function renderMm(el,code){var t=typeof el==="string"?document.getElementById(el):el;var c=String(code||"").trim();if(!t)return Promise.resolve("");t.classList.add("rm-mermaid");if(MM[c]){t.innerHTML=MM[c];return Promise.resolve(MM[c]);}t.innerHTML="<pre style='margin:0;white-space:pre-wrap;font-size:12px'>"+esc(c)+"</pre>";return Promise.resolve("");}function loadImg(p){var k=String(p||"").trim();if(k.toLowerCase().indexOf("data:image/")===0)return Promise.resolve({url:k,name:"image",path:""});if(IMGS[k])return Promise.resolve({url:IMGS[k],name:k.split(/[\\\\/]/).pop()||"image",path:k});return Promise.reject(new Error("Offline image unavailable"));}function failImg(im,p){im.setAttribute("data-rm-img-state","error");if(im.parentNode&&!im.parentNode.querySelector(".rm-img-fallback")){var fb=document.createElement("div");fb.className="rm-img-fallback";fb.textContent=(im.getAttribute("alt")||p.split(/[\\\\/]/).pop()||"Image")+" · Preview unavailable";im.parentNode.insertBefore(fb,im.nextSibling);}}function hydImgs(root){var is=(root||document).querySelectorAll("img[data-rm-img]:not([data-rm-img-state])");for(var k=0;k<is.length;k++){(function(im){var p=String(im.getAttribute("data-rm-img")||"").trim();var src=p.toLowerCase().indexOf("data:image/")===0?p:IMGS[p];if(!src){failImg(im,p);return;}im.onerror=function(){failImg(im,p);};im.setAttribute("data-rm-img-state","ready");im.src=src;})(is[k]);}}function hyd(){var ns=document.querySelectorAll("[data-rm-ic]:not([data-rm-ic-ready])");for(var i=0;i<ns.length;i++){var e=ns[i];e.setAttribute("data-rm-ic-ready","1");var sz=parseFloat(e.getAttribute("data-size")||"");e.innerHTML=icon(e.getAttribute("data-rm-ic"),{size:isFinite(sz)&&sz>0?sz:15});}var ms=document.querySelectorAll("[data-rm-mermaid]:not([data-rm-mermaid-ready])");for(var j=0;j<ms.length;j++){var m=ms[j];m.setAttribute("data-rm-mermaid-ready","1");renderMm(m,m.getAttribute("data-rm-mermaid")||m.textContent||"");}var ds=document.querySelectorAll("[data-rm-disclosure]:not([data-rm-disclosure-ready])");for(var d=0;d<ds.length;d++){(function(el){el.setAttribute("data-rm-disclosure-ready","1");var title=String(el.getAttribute("data-title")||el.getAttribute("data-rm-disclosure")||"Details").trim();var open=el.getAttribute("data-open")==="true";var kids=[];while(el.firstChild)kids.push(el.removeChild(el.firstChild));el.classList.add("rm-disc-card");if(open)el.classList.add("is-open");var btn=document.createElement("button");btn.type="button";btn.className="rm-disc-btn";btn.setAttribute("aria-expanded",open?"true":"false");btn.innerHTML='<span class="rm-disc-lead"><span class="rm-disc-chev">'+icon("chev",{size:13})+'</span><span class="rm-disc-title">'+esc(title)+'</span></span>';var bd=document.createElement("div");bd.className="rm-disc-body";bd.hidden=!open;for(var c=0;c<kids.length;c++)bd.appendChild(kids[c]);btn.addEventListener("click",function(){open=!open;el.classList.toggle("is-open",open);btn.setAttribute("aria-expanded",open?"true":"false");bd.hidden=!open;});el.appendChild(btn);el.appendChild(bd);})(ds[d]);}tblRt.hydrateSmartTables(document);tblRt.hydratePlainTables(document);var cs=document.querySelectorAll("[data-rm-code]:not([data-rm-code-ready])");for(var ci=0;ci<cs.length;ci++){var ce=cs[ci];ce.setAttribute("data-rm-code-ready","1");var txt=(ce.textContent||"").trim();if(!txt)continue;ce.classList.add("rm-code-card");ce.innerHTML='<div class="rm-code-head"><span class="rm-code-file">'+esc(ce.getAttribute("data-title")||ce.getAttribute("data-path")||ce.getAttribute("data-lang")||"code")+'</span></div><div class="rm-code-scroll"><pre style="margin:0;padding:10px 12px;font-size:12px">'+esc(txt)+'</pre></div>';}var dfs=document.querySelectorAll("[data-rm-diff]:not([data-rm-diff-ready])");for(var di=0;di<dfs.length;di++){var de=dfs[di];de.setAttribute("data-rm-diff-ready","1");var dtxt=(de.textContent||"").trim();if(!dtxt)continue;de.classList.add("rm-diff-card");de.innerHTML='<div class="rm-diff-head"><span class="rm-diff-file">'+esc(de.getAttribute("data-title")||de.getAttribute("data-path")||"Diff")+'</span></div><div class="rm-diff-scroll"><pre style="margin:0;padding:10px 12px;font-size:12px">'+esc(dtxt)+'</pre></div>';}var cmps=document.querySelectorAll("[data-rm-compare]:not([data-rm-compare-ready])");for(var cm=0;cm<cmps.length;cm++){var cmp=cmps[cm];cmp.setAttribute("data-rm-compare-ready","1");var cimgs=cmp.querySelectorAll("img");var bef=String(cmp.getAttribute("data-before")||(cimgs[0]?(cimgs[0].getAttribute("data-rm-img")||cimgs[0].getAttribute("src")||""):"")).trim();var aft=String(cmp.getAttribute("data-after")||(cimgs[1]?(cimgs[1].getAttribute("data-rm-img")||cimgs[1].getAttribute("src")||""):"")).trim();if(!bef||!aft)continue;var bLbl=String(cmp.getAttribute("data-before-label")||(cimgs[0]?cimgs[0].getAttribute("alt"):"")||"Before");var aLbl=String(cmp.getAttribute("data-after-label")||(cimgs[1]?cimgs[1].getAttribute("alt"):"")||"After");cmp.innerHTML="";var split=document.createElement("div");split.className="rm-cmp-split";var mkPane=function(src,lblTxt,ok){var p=document.createElement("div");p.className="rm-cmp-pane";var b=document.createElement("span");b.className=ok?"rm-badge is-ok":"rm-badge";b.textContent=lblTxt;var im=document.createElement("img");im.alt=lblTxt;im.setAttribute("data-rm-img",src);p.appendChild(b);p.appendChild(im);return p;};split.appendChild(mkPane(bef,bLbl,false));split.appendChild(mkPane(aft,aLbl,true));cmp.appendChild(split);}var scs=document.querySelectorAll("[data-rm-showcase]:not([data-rm-showcase-ready])");for(var s=0;s<scs.length;s++){var sc=scs[s];sc.setAttribute("data-rm-showcase-ready","1");var shs=sc.querySelectorAll("[data-rm-shot]");var gEl=document.createElement("div");gEl.className="rm-shot-grid";gEl.style.marginTop="12px";for(var q=0;q<shs.length;q++){var n=shs[q],src=String(n.getAttribute("data-src")||"").trim();if(!src)continue;var fc=n.querySelector("figcaption"),cap=String(n.getAttribute("data-title")||(fc?fc.textContent:"")||src).trim();var card=document.createElement("div");card.className="rm-shot-card";var fr=document.createElement("div");fr.className="rm-shot-frame";var im=document.createElement("img");im.alt=cap;im.setAttribute("data-rm-img",src);fr.appendChild(im);card.appendChild(fr);var bd=document.createElement("div");bd.className="rm-shot-body";var cp=document.createElement("div");cp.className="rm-shot-cap";cp.textContent=cap;bd.appendChild(cp);card.appendChild(bd);gEl.appendChild(card);}for(var r=shs.length-1;r>=0;r--)shs[r].remove();sc.appendChild(gEl);}hydImgs(document);}g.ramulus={theme:snap,locale:snap.locale,tier:"wide",palette:function(){return(snap.chartColors||[]).slice();},token:function(n){var k=n&&n[0]==="-"?n:"--"+n;return(snap.tokens&&snap.tokens[k])||"";},icon:icon,iconNames:function(){return Object.keys(ICONS);},mermaid:renderMm,loadImage:loadImg,loadMedia:function(){return Promise.reject(new Error("Offline media unavailable"));},readFile:function(){return Promise.reject(new Error("Offline readFile unavailable"));},readDiff:function(){return Promise.reject(new Error("Offline readDiff unavailable"));},readJson:function(){return Promise.reject(new Error("Offline readJson unavailable"));},state:exportState,onThemeChange:function(){return function(){};},openFile:function(){},openDiff:function(){},openUri:function(){},openUrl:function(){},submit:function(){},fillComposer:function(){},copy:copyFn,toast:function(){},haptic:function(){},openLightbox:function(){},openMedia:function(){}};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",hyd,{once:true});else hyd();})(window);`;
  const libsHtml = (doc.libs ?? [])
    .map((lib) => libScripts?.[lib])
    .filter((s): s is string => Boolean(s))
    .map((s) => `<script>${escapeInlineScript(s)}</script>`)
    .join("");
  return [
    `<!doctype html>`,
    `<html lang="${snapshot.locale}" data-theme="${snapshot.palette}" data-appearance="${snapshot.appearance}">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${safeTitle}</title>`,
    `<style>${tokenCss}\n${GENUI_NATIVE_KIT_CSS}\nbody{background:${bg};padding:24px;max-width:920px;margin:0 auto;}@media(max-width:520px){body{padding:12px;}}</style>`,
    `<script>${escapeInlineScript(stubBridge)}</script>`,
    libsHtml,
    `</head>`,
    `<body>${stripped}</body>`,
    `</html>`,
  ].join("\n");
}
