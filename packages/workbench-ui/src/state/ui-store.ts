// Local UI state: preferences, shell layout, window groups, drafts and folds. Persisted to localStorage
// (only presentation state; Host data never lives here).

import type { LowBandwidthMode } from "@ramulus/client";
import {
  type AutoResumeSettings,
  BuiltinSkillsPolicy,
  type CommandOf,
  type CompanionRef,
  type ComputerTouchMode,
  DEFAULT_AUTO_RESUME_SETTINGS,
  DEFAULT_QUIET_HOURS_SCHEDULE,
  type GuidanceScenario,
  isPermissionMode,
  type Mention,
  normalizeBuiltinSkillsPolicy,
  type PermissionMode,
  parseQuietMinutes,
  type QuietHoursSchedule,
  sanitizeAutoResumeSettings,
  type UserPreferencesDocument,
} from "@ramulus/core";
import { DEFAULT_LOCALE_PREFERENCE, isLocalePreference, type LocalePreference } from "@ramulus/i18n/runtime";
import { createContext, useContext, useSyncExternalStore } from "react";
import { createStore, type StoreApi, useStore } from "zustand";
import {
  CORNER_FIT_DEFAULT,
  GLASS_DARK_DEFAULT,
  GLASS_DEFAULT,
  LEGACY_DARK_GLASS_CAP,
  STAGE_SCALE_DEFAULT,
  STAGE_SCALE_MAX,
  STAGE_SCALE_MIN,
} from "../theme-chrome.ts";
import {
  type AmbientBackdropPreset,
  DEFAULT_AMBIENT_BACKDROP,
  DEFAULT_BACKDROP_BLUR,
  isAmbientBackdropPreset,
  MAX_BACKDROP_BLUR,
} from "./ambient-backdrop.ts";
import {
  type ComposerMemoryPrefs,
  defaultComposerMemoryPrefs,
  sanitizeComposerMemoryPrefs,
} from "./composer-memory.ts";
import { type CustomThemePreset, sanitizeCustomThemeList } from "./custom-themes.ts";
import {
  DebouncedDraftTokensWriter,
  DebouncedDraftWriter,
  DebouncedMaterialsWriter,
  DebouncedNewDraftStashWriter,
  type DraftMaterial,
  loadPersistedDrafts,
  loadPersistedDraftTokens,
  loadPersistedMaterials,
  loadPersistedNewDraftStash,
  type StashedNewDraft,
} from "./draft-store.ts";
import { createGroup, type Group, restoreGroup } from "./layout.ts";
import {
  defaultShortcutPrefs,
  primaryChord,
  type ShortcutId,
  type ShortcutPrefs,
  sanitizeShortcutPrefs,
} from "./shortcuts.ts";
import {
  defaultTypographyPrefs,
  type FontSmoothing,
  getTypographyPreset,
  isFontSmoothing,
  isTextScale,
  isTypographyCustomized,
  sanitizeTypographyPrefs,
  type TextScale,
  type TypographyPrefs,
  type TypographyPresetId,
} from "./typography.ts";

export * from "./custom-themes.ts";
export * from "./typography.ts";

export const DESTS = ["workbench", "computer", "history", "plans", "spec", "library"] as const;
export type RailDest = (typeof DESTS)[number];
export type DestId = RailDest | "companion";
export const PALETTES = ["ramulus", "paper", "rose", "iris", "slate", "neutral"] as const;
export type Palette = (typeof PALETTES)[number];
export function isPalette(v: unknown): v is Palette {
  return typeof v === "string" && (PALETTES as readonly string[]).includes(v);
}
export type Appearance = "light" | "dark" | "system";
type BusySend = "queue" | "steer";
type SendKey = "enter" | "mod-enter";
const OPEN_MODES = ["split", "tab"] as const;
type OpenMode = (typeof OPEN_MODES)[number];
function isOpenMode(v: unknown): v is OpenMode {
  return typeof v === "string" && (OPEN_MODES as readonly string[]).includes(v);
}
export const CORNER_FITS = ["auto", "standard", "large", "off"] as const;
export type CornerFit = (typeof CORNER_FITS)[number];
export function isCornerFit(v: unknown): v is CornerFit {
  return typeof v === "string" && (CORNER_FITS as readonly string[]).includes(v);
}
export type StatusFilter = "all" | "needs" | "progress" | "done";
type SidebarGroupMode = "project" | "host";
export type CompanionViewId = "talk" | "matters" | "triggers" | "workspace" | "market" | "capabilities" | "settings";
export type PlansSourceFilter = "all" | "workbench" | "companion";
const COMPANION_VIEW_IDS: readonly CompanionViewId[] = [
  "talk",
  "matters",
  "triggers",
  "workspace",
  "market",
  "capabilities",
  "settings",
];
const LOW_BANDWIDTH_MODES = ["auto", "on", "off"] as const;
function isLowBandwidthMode(v: unknown): v is LowBandwidthMode {
  return typeof v === "string" && (LOW_BANDWIDTH_MODES as readonly string[]).includes(v);
}
export const AGENT_SORTS = ["created", "recent", "attention", "name", "manual"] as const;
export type AgentSort = (typeof AGENT_SORTS)[number];
export const DEFAULT_AGENT_SORT: AgentSort = "created";
function isAgentSort(v: unknown): v is AgentSort {
  return typeof v === "string" && (AGENT_SORTS as readonly string[]).includes(v);
}

export const DISPLAY_ZOOM_MIN = 0.5;
export const DISPLAY_ZOOM_MAX = 2.5;
const DISPLAY_ZOOM_STEPS = [DISPLAY_ZOOM_MIN, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.25, DISPLAY_ZOOM_MAX];

export function stepDisplayZoom(current: number, direction: -1 | 1): number {
  const step =
    direction < 0
      ? DISPLAY_ZOOM_STEPS.findLast((level) => level < current)
      : DISPLAY_ZOOM_STEPS.find((level) => level > current);
  return step ?? current;
}

export { STAGE_SCALE_DEFAULT, STAGE_SCALE_MAX, STAGE_SCALE_MIN };

const STAGE_SCALE_STEPS = [STAGE_SCALE_MIN, 0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2, 1.25, 1.35, STAGE_SCALE_MAX];

export function stepStageScale(current: number, direction: -1 | 1): number {
  const step =
    direction < 0
      ? STAGE_SCALE_STEPS.findLast((level) => level < current)
      : STAGE_SCALE_STEPS.find((level) => level > current);
  return step ?? current;
}

export const ACCENT_SWATCHES = [
  { id: "palette", hex: null },
  { id: "jade", hex: "#276952" },
  { id: "cobalt", hex: "#21678f" },
  { id: "iris", hex: "#5b55c9" },
  { id: "rose", hex: "#a83e58" },
  { id: "terracotta", hex: "#b0552a" },
  { id: "slate", hex: "#43536b" },
] as const;

function isValidHexColor(v: unknown): v is string {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
}

export const RAIL_PRESETS = ["full", "focused", "none"] as const;
export type RailPresetId = (typeof RAIL_PRESETS)[number];

/** Essential destinations kept visible in the Focused rail preset (`workbench` stays pinned). */
const RAIL_FOCUSED_DESTS: readonly RailDest[] = ["workbench", "history", "plans", "library"];

export interface RailPrefs {
  /** Whether the vertical destination rail is shown on desktop & tablet (`false` switches to header navigation). */
  visible: boolean;
  /** Whether the Companion entry is shown at the top of the navigation rail. */
  showCompanion: boolean;
  /** Whether the onboarding walkthrough trigger button is shown in the rail footer. */
  showGuide: boolean;
  /** Rail destinations hidden from the vertical navigation rail (`workbench` is always pinned visible). */
  hidden: RailDest[];
  /** Custom display order for vertical navigation rail destinations (`workbench` stays first). */
  order: RailDest[];
}

export interface SidebarOrderPrefs {
  /** Custom display order of Project IDs across Hosts. */
  projects: string[];
  /** Custom display order of Workspace IDs keyed by Project ID. */
  workspaces: Record<string, string[]>;
  /** Custom display order of sibling Agent IDs keyed by container (`w:<workspaceId>` or `a:<parentId>`). */
  agents: Record<string, string[]>;
}

export type EditorIndent = 2 | 4 | "tab";

export interface EditorPrefs {
  fontSize: number;
  lineHeight: number;
  wordWrap: boolean;
  indent: EditorIndent;
  lineNumbers: boolean;
  showWhitespace: boolean;
  diffLayout: "split" | "unified";
}

export interface TerminalPrefs {
  fontSize: number;
  lineHeight: number;
  cursorStyle: "bar" | "block" | "underline";
  cursorBlink: boolean;
  scrollback: number;
  macOptionIsMeta: boolean;
  copyOnSelect: boolean;
  /** Prompt for confirmation before terminating a terminal session (can be dismissed via "Don't show again"). */
  confirmClose: boolean;
}

type NotificationBadgeMode = "attention" | "all" | "off";

export interface NotificationPrefs {
  enabled: boolean;
  onAttention: boolean;
  onCompleted: boolean;
  onFailed: boolean;
  onCompanion: boolean;
  onPlanFailed: boolean;
  onHostAlert: boolean;
  sound: boolean;
  /** Epoch ms until DND ends; `-1` = indefinite; `null` = off. */
  dndUntil: number | null;
  quietHours: QuietHoursSchedule;
  badgeMode: NotificationBadgeMode;
}

export function defaultRailPrefs(): RailPrefs {
  return { visible: false, showCompanion: true, showGuide: true, hidden: [], order: [...DESTS] };
}

export function applyRailPreset(preset: RailPresetId, current: RailPrefs = defaultRailPrefs()): RailPrefs {
  if (preset === "none") {
    return { ...current, visible: false };
  }
  if (preset === "focused") {
    const focusedSet = new Set<RailDest>(RAIL_FOCUSED_DESTS);
    return {
      ...current,
      visible: true,
      showCompanion: true,
      showGuide: true,
      hidden: DESTS.filter((d) => !focusedSet.has(d)),
    };
  }
  return {
    ...current,
    visible: true,
    showCompanion: true,
    showGuide: true,
    hidden: [],
  };
}

export function detectRailPreset(rail: RailPrefs): RailPresetId | "custom" {
  if (!rail.visible) return "none";
  if (rail.showCompanion && rail.showGuide && rail.hidden.length === 0) return "full";
  if (rail.showCompanion && rail.showGuide) {
    const visible = visibleRailDests(rail);
    if (visible.length === RAIL_FOCUSED_DESTS.length && RAIL_FOCUSED_DESTS.every((d) => visible.includes(d))) {
      return "focused";
    }
  }
  return "custom";
}

export function isRailCustomized(rail: RailPrefs): boolean {
  return (
    rail.visible ||
    !rail.showCompanion ||
    !rail.showGuide ||
    rail.hidden.length > 0 ||
    rail.order.some((d, i) => d !== DESTS[i])
  );
}

/** Ordered destination IDs currently shown in the rail flow (`workbench` always included; optional `activeDest` transiently shown). */
export function visibleRailDests(rail: RailPrefs, activeDest?: DestId): RailDest[] {
  const hiddenSet = new Set<RailDest>(rail.hidden);
  return rail.order.filter((id) => id === "workbench" || id === activeDest || !hiddenSet.has(id));
}

/** Total visible primary navigation entries inside the rail (Companion + visible destinations). */
export function countVisibleRailEntries(rail: RailPrefs): number {
  return visibleRailDests(rail).length + (rail.showCompanion ? 1 : 0);
}

export function defaultSidebarOrderPrefs(): SidebarOrderPrefs {
  return { projects: [], workspaces: {}, agents: {} };
}

export function defaultEditorPrefs(): EditorPrefs {
  return {
    fontSize: 13,
    lineHeight: 1.65,
    wordWrap: false,
    indent: 2,
    lineNumbers: true,
    showWhitespace: false,
    diffLayout: "unified",
  };
}

export function defaultTerminalPrefs(): TerminalPrefs {
  return {
    fontSize: 13,
    lineHeight: 1.35,
    cursorStyle: "bar",
    cursorBlink: true,
    scrollback: 5000,
    macOptionIsMeta: true,
    copyOnSelect: false,
    confirmClose: true,
  };
}

export function defaultNotificationPrefs(): NotificationPrefs {
  return {
    enabled: true,
    onAttention: true,
    onCompleted: true,
    onFailed: true,
    onCompanion: true,
    onPlanFailed: true,
    onHostAlert: true,
    sound: false,
    dndUntil: null,
    quietHours: { ...DEFAULT_QUIET_HOURS_SCHEDULE },
    badgeMode: "attention",
  };
}

export function sanitizeRailPrefs(raw: unknown): RailPrefs {
  const base = defaultRailPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;
  const validDest = (v: unknown): v is RailDest => typeof v === "string" && (DESTS as readonly string[]).includes(v);
  const hiddenSet = new Set<RailDest>();
  if (Array.isArray(rec.hidden)) {
    for (const item of rec.hidden) {
      if (validDest(item) && item !== "workbench") hiddenSet.add(item);
    }
  }
  const order: RailDest[] = ["workbench"];
  const seen = new Set<RailDest>(["workbench"]);
  if (Array.isArray(rec.order)) {
    for (const item of rec.order) {
      if (validDest(item) && !seen.has(item)) {
        order.push(item);
        seen.add(item);
      }
    }
  }
  for (const d of DESTS) {
    if (!seen.has(d)) {
      order.push(d);
      seen.add(d);
    }
  }
  return {
    visible: typeof rec.visible === "boolean" ? rec.visible : base.visible,
    showCompanion: typeof rec.showCompanion === "boolean" ? rec.showCompanion : base.showCompanion,
    showGuide: typeof rec.showGuide === "boolean" ? rec.showGuide : base.showGuide,
    hidden: [...hiddenSet],
    order,
  };
}

function sanitizeIdList(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || item.length === 0 || item.length > 160 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= maxLen) break;
  }
  return out;
}

function sanitizeIdListMap(raw: unknown, maxBuckets: number, maxPerBucket: number): Record<string, string[]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string[]> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || key.length > 160) continue;
    const list = sanitizeIdList(value, maxPerBucket);
    if (!list.length) continue;
    out[key] = list;
    count += 1;
    if (count >= maxBuckets) break;
  }
  return out;
}

export function sanitizeSidebarOrderPrefs(raw: unknown): SidebarOrderPrefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaultSidebarOrderPrefs();
  const rec = raw as Record<string, unknown>;
  return {
    projects: sanitizeIdList(rec.projects, 200),
    workspaces: sanitizeIdListMap(rec.workspaces, 200, 200),
    agents: sanitizeIdListMap(rec.agents, 300, 400),
  };
}

function sanitizeEditorPrefs(raw: unknown): EditorPrefs {
  const base = defaultEditorPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;
  return {
    fontSize:
      typeof rec.fontSize === "number" && Number.isFinite(rec.fontSize)
        ? Math.max(11, Math.min(22, Math.round(rec.fontSize)))
        : base.fontSize,
    lineHeight:
      typeof rec.lineHeight === "number" && Number.isFinite(rec.lineHeight)
        ? Math.round(Math.max(1.3, Math.min(2.0, rec.lineHeight)) * 100) / 100
        : base.lineHeight,
    wordWrap: typeof rec.wordWrap === "boolean" ? rec.wordWrap : base.wordWrap,
    indent: rec.indent === 4 ? 4 : rec.indent === "tab" ? "tab" : 2,
    lineNumbers: typeof rec.lineNumbers === "boolean" ? rec.lineNumbers : base.lineNumbers,
    showWhitespace: typeof rec.showWhitespace === "boolean" ? rec.showWhitespace : base.showWhitespace,
    diffLayout: rec.diffLayout === "split" || rec.diffLayout === "unified" ? rec.diffLayout : base.diffLayout,
  };
}

function sanitizeTerminalPrefs(raw: unknown): TerminalPrefs {
  const base = defaultTerminalPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;
  return {
    fontSize:
      typeof rec.fontSize === "number" && Number.isFinite(rec.fontSize)
        ? Math.max(10, Math.min(22, Math.round(rec.fontSize)))
        : base.fontSize,
    lineHeight:
      typeof rec.lineHeight === "number" && Number.isFinite(rec.lineHeight)
        ? Math.round(Math.max(1.0, Math.min(1.8, rec.lineHeight)) * 100) / 100
        : base.lineHeight,
    cursorStyle:
      rec.cursorStyle === "block" || rec.cursorStyle === "underline" || rec.cursorStyle === "bar"
        ? rec.cursorStyle
        : base.cursorStyle,
    cursorBlink: typeof rec.cursorBlink === "boolean" ? rec.cursorBlink : base.cursorBlink,
    scrollback:
      typeof rec.scrollback === "number" && Number.isFinite(rec.scrollback)
        ? Math.max(1000, Math.min(50000, Math.round(rec.scrollback)))
        : base.scrollback,
    macOptionIsMeta: typeof rec.macOptionIsMeta === "boolean" ? rec.macOptionIsMeta : base.macOptionIsMeta,
    copyOnSelect: typeof rec.copyOnSelect === "boolean" ? rec.copyOnSelect : base.copyOnSelect,
    confirmClose: typeof rec.confirmClose === "boolean" ? rec.confirmClose : base.confirmClose,
  };
}

export function sanitizeNotificationPrefs(raw: unknown): NotificationPrefs {
  const base = defaultNotificationPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const rec = raw as Record<string, unknown>;
  const rawQuiet =
    rec.quietHours && typeof rec.quietHours === "object" && !Array.isArray(rec.quietHours)
      ? (rec.quietHours as Record<string, unknown>)
      : null;
  const start =
    rawQuiet && typeof rawQuiet.start === "string" && parseQuietMinutes(rawQuiet.start) !== null
      ? rawQuiet.start
      : base.quietHours.start;
  const end =
    rawQuiet && typeof rawQuiet.end === "string" && parseQuietMinutes(rawQuiet.end) !== null
      ? rawQuiet.end
      : base.quietHours.end;
  const quietHours: QuietHoursSchedule = {
    enabled: rawQuiet && typeof rawQuiet.enabled === "boolean" ? rawQuiet.enabled : base.quietHours.enabled,
    start,
    end,
    allowUrgent:
      rawQuiet && typeof rawQuiet.allowUrgent === "boolean" ? rawQuiet.allowUrgent : base.quietHours.allowUrgent,
  };
  const dndUntil =
    rec.dndUntil === null
      ? null
      : typeof rec.dndUntil === "number" && Number.isFinite(rec.dndUntil) && (rec.dndUntil === -1 || rec.dndUntil > 0)
        ? Math.trunc(rec.dndUntil)
        : base.dndUntil;
  const badgeMode: NotificationBadgeMode =
    rec.badgeMode === "attention" || rec.badgeMode === "all" || rec.badgeMode === "off"
      ? rec.badgeMode
      : base.badgeMode;

  return {
    enabled: typeof rec.enabled === "boolean" ? rec.enabled : base.enabled,
    onAttention: typeof rec.onAttention === "boolean" ? rec.onAttention : base.onAttention,
    onCompleted: typeof rec.onCompleted === "boolean" ? rec.onCompleted : base.onCompleted,
    onFailed: typeof rec.onFailed === "boolean" ? rec.onFailed : base.onFailed,
    onCompanion: typeof rec.onCompanion === "boolean" ? rec.onCompanion : base.onCompanion,
    onPlanFailed: typeof rec.onPlanFailed === "boolean" ? rec.onPlanFailed : base.onPlanFailed,
    onHostAlert: typeof rec.onHostAlert === "boolean" ? rec.onHostAlert : base.onHostAlert,
    sound: typeof rec.sound === "boolean" ? rec.sound : base.sound,
    dndUntil,
    quietHours,
    badgeMode,
  };
}

export interface Prefs {
  theme: Palette;
  /** Optional dark-mode palette pair (when null, dark mode uses `theme`). */
  darkTheme: Palette | null;
  /** User-authored custom OKLCH themes (portable & synced across devices). */
  customThemes: CustomThemePreset[];
  /** Active custom theme ID for light / unified mode (`null` = built-in `theme`). */
  customThemeId: string | null;
  /** Active custom theme ID for dark mode when dual-palette mode (`darkTheme !== null`) is enabled. */
  darkCustomThemeId: string | null;
  appearance: Appearance;
  /** Optional custom accent tint `#rrggbb` (when null, uses active palette's native brand accent). */
  accentColor: string | null;
  /** 4-role font families, reading prose & code sizes, line height, ligatures, density, and reading width. */
  typography: TypographyPrefs;
  /** Navigation rail item visibility and ordering. */
  rail: RailPrefs;
  /** Custom drag-and-drop display order for Workbench sidebar Projects, Workspaces, and Agents. */
  sidebarOrder: SidebarOrderPrefs;
  /** Multi-Host Sidebar organization mode: unified CompositeProject (default) or grouped by Host. */
  sbGroupMode: SidebarGroupMode;
  /** Right Inspector Sessions panel grouping mode (`agent` = by owning Agent, `kind` = by session kind). */
  sessionsGroupBy: "agent" | "kind";
  /** Device-local light-mode translucency for in-app surfaces and supported native window chrome (0–100). */
  glass: number;
  /** Device-local dark-mode translucency (0–100). */
  darkGlass: number;
  /** Optional device-local light-mode stage translucency override (`null` = follow master translucency, 0–100). */
  stageGlass: number | null;
  /** Optional device-local dark-mode stage translucency override (`null` = follow master translucency, 0–100). */
  darkStageGlass: number | null;
  /** Device-local photo controls. Null opacity uses the default for this window material. */
  backdrop: AmbientBackdropPreset;
  backdropOpacity: number | null;
  backdropBlur: number;
  /** Desktop UI zoom factor (device-local). */
  zoom: number;
  /** Device-local center stage content scale multiplier (0.75–1.5, default 1; desktop & tablet). */
  stageScale: number;
  /** Global text size multiplier available across desktop, tablet, and phone (device-local). */
  textScale: TextScale;
  /** Physical display rounded-corner adaptation mode for mobile & H5 fullscreen (device-local). */
  cornerFit: CornerFit;
  /** Subpixel vs antialiased font smoothing preference (device-local). */
  fontSmoothing: FontSmoothing;
  /** Native/Web haptic feedback toggle for touch interactions (device-local). */
  hapticsEnabled: boolean;
  /** Dragging down in conversation lists dismisses the virtual keyboard (device-local). */
  scrollDismissKeyboard: boolean;
  /** Show troubleshooting tips in the device connections panel (device-local). */
  showConnectionTips: boolean;
  /** Weak-network data-saver mode (`"auto"` engages automatically on weak links, `"on"` forces saver, `"off"` disables). */
  lowBandwidthMode: LowBandwidthMode;
  /** Display language preference (`"system"` follows OS/browser language, or explicit `"zh-CN"` / `"en"`). */
  locale: LocalePreference;
  /** Default opening behavior for Workbench jumps and auxiliary views (`split` vs `tab`, Settings › General). */
  openMode: OpenMode;
  webLinks: "auto" | "internal" | "external";
  /** Maximum visible rows in each pane's tab strip on this device. */
  tabRows: 1 | 2 | 3;
  /** Close Workbench conversation tabs when their Agent is archived. */
  closeTabsOnArchive: boolean;
  /** Default action of the send key while an Agent is running (Settings › General). */
  sendBusy: BusySend;
  /** Which keyboard chord sends a message (`enter` vs `mod-enter`). */
  sendKey: SendKey;
  /** Custom keyboard shortcuts and terminal shortcut precedence (Settings › Shortcuts). */
  shortcuts: ShortcutPrefs;
  /** Scoped Agent (executor), model, reasoning-effort, Fast-tier, and explicit workspace orchestration memory. */
  composer: ComposerMemoryPrefs;
  /** Code editor and diff view preferences (Settings › Editor & Terminal). */
  editor: EditorPrefs;
  /** Embedded terminal preferences (Settings › Editor & Terminal). */
  terminal: TerminalPrefs;
  /** Device notification & chime preferences (Settings › General). */
  notifications: NotificationPrefs;
  /** Host-authoritative disconnect/restart auto-resume policy (Settings › Host). */
  autoResume: AutoResumeSettings;
  /** Whether portable user preferences sync across devices via the connected Host (device-local opt-in; off by default). */
  syncEnabled: boolean;
  /** Pinned Host ID (or source key) used for cross-device preference sync in multi-Host setups (`null` = local/auto-anchor). */
  syncHostId: string | null;
  /** Epoch ms of last portable preference mutation (device-local metadata). */
  prefsUpdatedAt: number;
  /** Last acknowledged Host monotonic preferences revision for `prefsSyncHostId` (`0` = never synced). */
  prefsSyncRevision: number;
  /** Host ID whose `prefsSyncRevision` is tracked locally (prevents cross-Host revision collisions). */
  prefsSyncHostId: string | null;
  /** Local edit time covered by the last acknowledged Host revision. */
  prefsSyncAcknowledgedAt: number;
  prefsSyncNeedsReview: boolean;
}

/** Per-composer target (a draft tab key or `agent:<id>`): settings chosen before sending. */
export interface ComposerPrefs {
  /** Explicit per-draft permission pick; null inherits dynamically from global defaults & preference memory. */
  perm: PermissionMode | null;
  executor: string | null;
  model: string | null;
  effort: string | null;
  /** Native Fast service tier (e.g. Codex Fast) chosen before sending. */
  fast?: boolean;
  /** Drafts may be retargeted before the first send. */
  workspaceId: string | null;
  /** Persisted per-draft collaboration Suite name (null = vanilla single-agent). */
  suite?: string | null;
  /** Persisted per-draft role Profile name (null = Suite entry role or default vanilla). */
  profile?: string | null;
  /** Orchestration launch mode (`"direct"` runs DAGs immediately; `"confirm"` stages the graph for editing first). */
  graphLaunchMode?: "direct" | "confirm";
  /** True once the user explicitly picked an executor in this draft (switching workspace maps across Hosts instead of overriding). */
  executorTouched?: boolean;
  /** Preserve explicit draft choices, including a manual return to the native default. */
  modelTouched?: boolean;
  /** True once the user explicitly changed Suite/Profile in this draft (prevents workspace defaults from clobbering manual resets). */
  orchTouched?: boolean;
  /** Optional per-draft built-in capability skills override (`null`/omitted follows live Host global default). */
  builtinSkills?: BuiltinSkillsPolicy | null;
  /** Scenario guidance hint attached when launching an Agent from a live Browser or Computer surface. */
  guidanceScenario?: GuidanceScenario | null;
  /** Live Browser session bound to this new-agent draft for immediate L0 context injection. */
  browserSessionId?: string | null;
  /** Live Computer session bound to this new-agent draft for immediate L0 context injection. */
  computerSessionId?: string | null;
}

export interface TerminalTab {
  workspaceId: string;
  title: string | null;
  /** User-chosen tab name; takes precedence over shell and OSC titles. */
  customTitle?: string | null;
  /** Latest title reported by the terminal via OSC 0/2. */
  oscTitle?: string | null;
  /** Host terminal id once created. */
  terminalId: string | null;
  /** Advances when this tab starts a replacement process. */
  generation?: number;
}

export type BrowserViewportPreset = "responsive" | "desktop" | "laptop" | "tablet" | "phone" | "custom";
export type BrowserSearchEngine = "google" | "bing" | "duckduckgo" | "baidu";

export interface BrowserProfile {
  id: string;
  name: string;
}

export interface BrowserHistoryItem {
  url: string;
  title: string;
  favicon?: string | null;
  visitedAt: number;
  visits: number;
}

export interface BrowserBookmark {
  url: string;
  title: string;
  favicon?: string | null;
  addedAt: number;
}

export interface BrowserAnnotation {
  id: string;
  number: number;
  url: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  label: string;
  selector?: string;
  note: string;
  createdAt: number;
}

export type BrowserAppearancePref = "system" | "light" | "dark";
export type BrowserDevToolsDockPref = "bottom" | "right" | "detach";

export interface BrowserSettings {
  searchEngine: BrowserSearchEngine;
  discoverLocalServers: boolean;
  autoCopyOnGrab: boolean;
  defaultZoom: number;
  defaultAppearance: BrowserAppearancePref;
  devToolsDock: BrowserDevToolsDockPref;
  devToolsSize: number;
}

export function defaultBrowserSettings(): BrowserSettings {
  return {
    searchEngine: "google",
    discoverLocalServers: true,
    autoCopyOnGrab: true,
    defaultZoom: 1,
    defaultAppearance: "system",
    devToolsDock: "bottom",
    devToolsSize: 0.38,
  };
}

function sanitizeBrowserSettings(raw: unknown): BrowserSettings {
  const base = defaultBrowserSettings();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const bs = raw as Record<string, unknown>;
  const engine: BrowserSearchEngine =
    bs.searchEngine === "google" ||
    bs.searchEngine === "bing" ||
    bs.searchEngine === "duckduckgo" ||
    bs.searchEngine === "baidu"
      ? bs.searchEngine
      : base.searchEngine;
  const defaultZoom =
    typeof bs.defaultZoom === "number" && Number.isFinite(bs.defaultZoom)
      ? Math.round(Math.max(0.5, Math.min(2, bs.defaultZoom)) * 100) / 100
      : base.defaultZoom;
  const defaultAppearance: BrowserAppearancePref =
    bs.defaultAppearance === "light" || bs.defaultAppearance === "dark" || bs.defaultAppearance === "system"
      ? bs.defaultAppearance
      : base.defaultAppearance;
  const devToolsDock: BrowserDevToolsDockPref =
    bs.devToolsDock === "bottom" || bs.devToolsDock === "right" || bs.devToolsDock === "detach"
      ? bs.devToolsDock
      : base.devToolsDock;
  const devToolsSize =
    typeof bs.devToolsSize === "number" && Number.isFinite(bs.devToolsSize)
      ? Math.round(Math.max(0.2, Math.min(0.72, bs.devToolsSize)) * 1000) / 1000
      : base.devToolsSize;
  return {
    searchEngine: engine,
    discoverLocalServers:
      typeof bs.discoverLocalServers === "boolean" ? bs.discoverLocalServers : base.discoverLocalServers,
    autoCopyOnGrab: typeof bs.autoCopyOnGrab === "boolean" ? bs.autoCopyOnGrab : base.autoCopyOnGrab,
    defaultZoom,
    defaultAppearance,
    devToolsDock,
    devToolsSize,
  };
}

interface BrowserLibrary {
  history: BrowserHistoryItem[];
  bookmarks: BrowserBookmark[];
  dismissedSuggested: string[];
}

interface BrowserData {
  profiles: BrowserProfile[];
  activeProfileId: string;
  libraries: Record<string, BrowserLibrary>;
  /** Shared by local Desktop windows, independent of profile and portable settings. */
  loginGuideDismissed: boolean;
  settings: BrowserSettings;
}

const emptyLibrary: BrowserLibrary = { history: [], bookmarks: [], dismissedSuggested: [] };

export function browserLibrary(data: BrowserData, id: string): BrowserLibrary {
  return Object.hasOwn(data.libraries, id) ? (data.libraries[id] ?? emptyLibrary) : emptyLibrary;
}

export function updateBrowserLibrary(data: BrowserData, id: string, patch: Partial<BrowserLibrary>): BrowserData {
  return { ...data, libraries: { ...data.libraries, [id]: { ...browserLibrary(data, id), ...patch } } };
}

function restoreBrowserLibraries(raw: (Partial<BrowserData> & Partial<BrowserLibrary>) | undefined) {
  // Old shared records have no trustworthy owner. Migrate them to the default profile only.
  const entries = raw?.libraries ? Object.entries(raw.libraries) : [["default", raw] as const];
  return Object.fromEntries(
    entries.flatMap(([id, library]) => {
      if (!/^[a-z0-9_-]{1,32}$/i.test(id) || !library) return [];
      return [
        [
          id,
          {
            history: Array.isArray(library.history) ? library.history.slice(0, 300) : [],
            bookmarks: Array.isArray(library.bookmarks) ? library.bookmarks.slice(0, 200) : [],
            dismissedSuggested: Array.isArray(library.dismissedSuggested)
              ? library.dismissedSuggested.slice(0, 100)
              : [],
          },
        ] as const,
      ];
    }),
  );
}

export interface BrowserTab {
  /** Active loaded URL (`""` means the Start / New Tab page). */
  url: string;
  /** Page title reported by the embedded browser. */
  title: string;
  /** Page favicon URL or data URL. */
  favicon: string | null;
  /** Active profile partition ID for this tab. */
  profileId: string;
  /** Page zoom factor (1 = 100%). */
  zoom: number;
  /** Viewport preset (`responsive` fills the pane). */
  viewport: BrowserViewportPreset;
  /** Custom or rotated viewport dimensions in CSS pixels. */
  customViewport?: { width: number; height: number };
  /** Rotated orientation flag for tablet/phone presets. */
  rotated?: boolean;
  /** Emulated color scheme override for this tab. */
  appearance: "system" | "light" | "dark";
  /** Located annotations pinned on pages in this tab. */
  annotations: BrowserAnnotation[];
  /** Non-native session history stack (used on Web/H5 fallback). */
  fallbackHistory?: string[];
  fallbackIndex?: number;
}

function defaultBrowserData(): BrowserData {
  return {
    profiles: [{ id: "default", name: "Default" }],
    activeProfileId: "default",
    libraries: {},
    loginGuideDismissed: false,
    settings: defaultBrowserSettings(),
  };
}

export function defaultBrowserTab(profileId = "default", settings?: Partial<BrowserSettings>): BrowserTab {
  return {
    url: "",
    title: "",
    favicon: null,
    profileId,
    zoom: typeof settings?.defaultZoom === "number" && Number.isFinite(settings.defaultZoom) ? settings.defaultZoom : 1,
    viewport: "responsive",
    appearance:
      settings?.defaultAppearance === "light" || settings?.defaultAppearance === "dark"
        ? settings.defaultAppearance
        : "system",
    annotations: [],
  };
}

export type ComputerScaleModePref = "fit" | "fill" | "actual";
export type ComputerHudAnchor = "left" | "center" | "right";
type ComputerModifierMapMode = "smart" | "raw";

export interface ComputerLocalPrefs {
  /** Explicit, device-local notes only. Scoped to Host, epoch, grant and workspace. */
  liveNotes?: Record<string, { instructions: string; memory: string }>;
  touchMode: ComputerTouchMode | null;
  hintSeen: boolean;
  dockSide: "left" | "right";
  dockExpanded: boolean;
  dockOffsetY: number;
  hudCollapsed: boolean;
  topHudCollapsed: boolean;
  immersive: boolean;
  shortcutsToRemote: boolean;
  clipboardSync: boolean;
  /** Canvas display scaling: fit whole screen, fill viewport, or 1:1 native pixels. */
  scaleMode: ComputerScaleModePref;
  /** Automatically tuck the top HUD into a quiet Whisper Pill during active input in immersive mode. */
  autoHideHud: boolean;
  /** Horizontal dock anchor for the top HUD pill so users can keep remote macOS menus clear. */
  hudAnchor: ComputerHudAnchor;
  /** Cross-OS modifier mapping: smart (⌘↔Ctrl for standard shortcuts) or raw 1:1 passthrough. */
  modifierMap: ComputerModifierMapMode;
  /** Zero-friction auto-takeover when clicking/typing on an idle observing session in the Computer tab. */
  autoTakeOver: boolean;
  /** Automatically collapse the left sidebar when entering an active remote desktop session. */
  autoCollapseSidebar: boolean;
  /** Automatically sync Host clipboard when canvas regains focus (opt-in). */
  autoSyncClipboard: boolean;
  /** Phone smart focus-follow zoom gently tracks active Agent cursor / input focus. */
  smartFocusZoom: boolean;
  /** Stream live system audio from ScreenCaptureKit when supported (muted by default). */
  audioEnabled: boolean;
}

function defaultComputerLocalPrefs(): ComputerLocalPrefs {
  return {
    touchMode: null,
    hintSeen: false,
    dockSide: "right",
    dockExpanded: false,
    dockOffsetY: 0,
    hudCollapsed: false,
    topHudCollapsed: false,
    immersive: false,
    shortcutsToRemote: true,
    clipboardSync: true,
    scaleMode: "fit",
    autoHideHud: true,
    hudAnchor: "center",
    modifierMap: "smart",
    autoTakeOver: true,
    autoCollapseSidebar: false,
    autoSyncClipboard: false,
    smartFocusZoom: true,
    audioEnabled: false,
  };
}

export type DraftCommand = CommandOf<"agent.create" | "agent.send">;

export interface DraftSubmission {
  command: DraftCommand;
  source?: { key: string; reference: string };
  /** Single-Host H5 also needs the exact timeline and pairing that owned the send. */
  scopeKey?: string;
  tokens?: Mention[];
  materials?: DraftMaterial[];
  checkingReceipt?: boolean;
  outcomeUnknown?: boolean;
  sending: boolean;
  /** Client wall-clock timestamp recorded on first send for seamless optimistic timing. */
  sentAt?: number;
  /** Raw trimmed editor text snapshot at submit time (before appending snippet blocks). */
  rawDraft?: string;
  /** Material IDs bundled into this submission so newly dropped materials mid-flight are preserved. */
  materialIds?: string[];
}

export type PlanCommand = CommandOf<
  | "schedule.create"
  | "schedule.update"
  | "schedule.enable"
  | "schedule.setExecution"
  | "schedule.remove"
  | "schedule.run"
  | "workRun.cancel"
  | "workRun.resume"
  | "workRun.release"
>;

export interface PlanSubmission {
  workspaceId: string;
  title: string;
  command: PlanCommand;
  sending: boolean;
}

interface WorkspaceRegistration {
  host: string;
  reference: string | null;
  command: CommandOf<"workspace.add">;
  sending: boolean;
}

export type MobileTabId = "workbench" | "companion" | "create" | "computer" | "more";
type MobileViewMode = "hub" | "detail";

export function mobileTabForDest(dest: DestId): MobileTabId {
  if (dest === "workbench") return "workbench";
  if (dest === "computer") return "computer";
  if (dest === "companion") return "companion";
  return "more";
}

export interface UiState {
  prefs: Prefs;
  dest: DestId;
  left: boolean;
  right: boolean;
  sbw: number;
  rbw: number;
  rtab: Partial<Record<DestId, string>>;
  inspectedWorktreeId: string | null;
  /** Current Workspace of the Workbench destination (window groups are per Workspace). */
  ws: string | null;
  groups: Record<string, Group>;
  closed: { scope: string; key: string }[];
  open: Record<string, boolean>;
  filter: Record<string, string>;
  changeTab: Record<string, "changes" | "commits">;
  wbStatus: StatusFilter;
  wbSort: AgentSort;
  showArchived: boolean;
  drafts: Record<string, string>;
  /** Persisted inline mention tokens keyed by composer target so atomic pills survive tab switches & reloads. */
  draftTokens: Record<string, Mention[]>;
  /** Session-backed draft attachments, snippets, images and collapsed pastes keyed by composer target. */
  draftMaterials: Record<string, DraftMaterial[]>;
  /** Persisted workspace-scoped stash of recently closed unsent New Agent drafts for seamless recovery. */
  newDraftStash: Record<string, StashedNewDraft>;
  submissions: Record<string, DraftSubmission>;
  planSubmissions: Record<string, PlanSubmission>;
  workspaceRegistration: WorkspaceRegistration | null;
  comp: Record<string, ComposerPrefs>;
  fileSrc: Record<string, boolean>;
  terms: Record<string, TerminalTab>;
  /** Open browser tabs keyed by tabKey. */
  browsers: Record<string, BrowserTab>;
  transferring?: boolean;
  browserLanding?: {
    group: Group;
    tabs: Record<string, BrowserTab>;
    bound: (key: string, success: boolean) => void;
  } | null;
  /** Shared persistent browser data (profiles, history, bookmarks, settings). */
  browserData: BrowserData;
  /** Local per-device Computer V2 gesture & dock preferences. */
  computerPrefs: ComputerLocalPrefs;
  /** Explicit opt-in for this window only. Never restore or sync it. */
  companionPreviewAccepted: boolean;
  /** Companion v2.0 destination navigation state. */
  companionView: CompanionViewId;
  selectedCompanionRef: CompanionRef | null;
  /** Session-only: turn whose detail page is open in the Companion right sidebar. */
  companionPeekRunId: string | null;
  /** One-shot request from a chat card to reveal a Worker in Work. */
  companionWorkerTarget: { companionId: string; workerId: string } | null;
  /** Addressed by the same Host-scoped companion ID as its conversation draft. */
  companionTalkTargets: Record<string, string | null>;
  /** Browsing the notes never retargets a conversation. */
  matterPreview: Record<string, string | null>;
  /** Plans destination source filter (`all` | `workbench` | `companion`). */
  plansSourceFilter: PlansSourceFilter;
  /** Persisted: whether the user has finished or skipped the first-run onboarding walkthrough. */
  onboarded: boolean;
  /** Persisted: one-time contextual coach-mark hints already acknowledged by the user. */
  seenHints: Record<string, boolean>;
  /** Session-only: back/forward history. */
  nav: { stack: { dest: DestId; key: string | null; scope?: string; paneId?: string }[]; i: number };
  /** Session-only: the left tree is open as a temporary sheet (`medium-sheet`). */
  sheet: boolean;
  /** Session-only: the right inspector is open as a temporary sheet (`medium-sheet` / `mobile`). */
  rightSheet: boolean;
  /** Session-only: active docked panel in `medium-dock` when both `left` and `right` intents are true. */
  dockPriority: "left" | "right";
  /** Session-only: destination previewed in the sheet while the current stage remains mounted. */
  browsing: DestId | null;
  /** Session-only: mobile bottom tab bar selection (`mobile` tier). */
  mobileTab: MobileTabId;
  /** Session-only: origin tab to return to from dual-homed destinations like `history` (More vs Planning). */
  mobileReturnTab: MobileTabId | null;
  /** Session-only: mobile Master–Detail depth (`hub` list vs `detail` stage). */
  mobileView: MobileViewMode;
  /** Session-only: show all Workspaces in Mobile Workbench Hub vs active Workspace only. */
  mobileScopeAll: boolean;
  /** Session-only: open Settings page id. */
  settings: string | null;
  /** Session-only: optional target `data-setting` anchor to scroll & highlight inside Settings. */
  settingsTarget: string | null;
  /** One-shot request from Accounts. Scoped to a draft and never persisted. */
  draftAccountRequest: { key: string; executor: string; hostKey: string; profileId: string | null } | null;
  /** Session-only: open command palette mode. */
  palette: "command" | "file" | "content" | null;
  /** Session-only: explicit target pane when the palette was opened from a pane's `+` or empty-split surface. */
  palettePaneId: string | null;
  /** Session-only: open keyboard shortcuts cheatsheet modal. */
  cheatsheet: boolean;
  /** Session-only: full-window immersive onboarding overlay is open. */
  onboarding: boolean;
  /** Session-only: optional initial step when launching onboarding from contextual guidance. */
  onboardingStep: "welcome" | "connect" | null;
  set: (fn: (s: UiState) => Partial<UiState>) => void;
}

let seq = 0;
export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;

export function defaultPrefs(nativeGlass = false): Prefs {
  return {
    theme: "neutral",
    darkTheme: null,
    customThemes: [],
    customThemeId: null,
    darkCustomThemeId: null,
    appearance: "light",
    accentColor: null,
    typography: defaultTypographyPrefs(),
    rail: defaultRailPrefs(),
    sidebarOrder: defaultSidebarOrderPrefs(),
    sbGroupMode: "project",
    sessionsGroupBy: "agent",
    glass: GLASS_DEFAULT,
    darkGlass: GLASS_DARK_DEFAULT,
    stageGlass: null,
    darkStageGlass: null,
    ...(nativeGlass ? softGlass : {}),
    backdrop: DEFAULT_AMBIENT_BACKDROP,
    backdropOpacity: null,
    backdropBlur: DEFAULT_BACKDROP_BLUR,
    zoom: 1,
    stageScale: STAGE_SCALE_DEFAULT,
    textScale: "standard",
    cornerFit: CORNER_FIT_DEFAULT,
    fontSmoothing: "antialiased",
    hapticsEnabled: true,
    scrollDismissKeyboard: true,
    showConnectionTips: true,
    lowBandwidthMode: "auto",
    locale: DEFAULT_LOCALE_PREFERENCE,
    openMode: "split",
    webLinks: "auto",
    tabRows: 2,
    closeTabsOnArchive: true,
    sendBusy: "steer",
    sendKey: "enter",
    shortcuts: defaultShortcutPrefs(),
    composer: defaultComposerMemoryPrefs(),
    editor: defaultEditorPrefs(),
    terminal: defaultTerminalPrefs(),
    notifications: defaultNotificationPrefs(),
    autoResume: { ...DEFAULT_AUTO_RESUME_SETTINGS },
    syncEnabled: false,
    syncHostId: null,
    prefsUpdatedAt: 0,
    prefsSyncRevision: 0,
    prefsSyncHostId: null,
    prefsSyncAcknowledgedAt: 0,
    prefsSyncNeedsReview: false,
  };
}

/** Applies a curated whole-experience typography preset cleanly onto `Prefs`. */
export function applyTypographyPresetToPrefs(current: Prefs, presetId: TypographyPresetId): Prefs {
  const preset = getTypographyPreset(presetId);
  return {
    ...current,
    typography: {
      ...preset.typography,
      terminalNerdFallback: current.typography.terminalNerdFallback,
      syncCodeSizes: current.typography.syncCodeSizes,
    },
    textScale: preset.textScale,
    editor: {
      ...current.editor,
      fontSize: preset.editorFontSize,
      lineHeight: preset.editorLineHeight,
    },
    terminal: {
      ...current.terminal,
      fontSize: preset.terminalFontSize,
      lineHeight: preset.terminalLineHeight,
    },
  };
}

/**
 * Optional Host scoping context for cross-device preference sync.
 * When syncing with a specific Host in multi-Host setups:
 * - `hostPrefix === null`: local/single Host (unscoped raw IDs; excludes foreign `<otherHost>~<id>` entries).
 * - `hostPrefix === "<key>"`: remote Host entry in HostDirectory (extracts & strips `<key>~` on push,
 *   re-applies `<key>~` on pull, and preserves entries belonging to all other Hosts untouched).
 * - `scope === undefined`: unscoped / portable export mode (retains unscoped IDs).
 */
export interface SyncHostScope {
  hostPrefix: string | null;
}

function stripIdForSyncScope(id: string, scope?: SyncHostScope): string | null {
  const sep = id.indexOf("~");
  if (!scope) return id;
  if (scope.hostPrefix === null) {
    return sep < 0 ? id : null;
  }
  const prefix = `${scope.hostPrefix}~`;
  if (!id.startsWith(prefix)) return null;
  const encoded = id.slice(prefix.length);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function qualifyIdForSyncScope(rawId: string, scope?: SyncHostScope): string {
  if (!scope || scope.hostPrefix === null) return rawId;
  return rawId.includes("~") ? rawId : `${scope.hostPrefix}~${encodeURIComponent(rawId)}`;
}

function belongsToSyncScope(id: string, scope?: SyncHostScope): boolean {
  if (!scope) return true;
  if (scope.hostPrefix === null) return !id.includes("~");
  return id.startsWith(`${scope.hostPrefix}~`);
}

function stripContainerKeyForSyncScope(key: string, scope?: SyncHostScope): string | null {
  if (!scope) return key;
  if (key.startsWith("w:") || key.startsWith("a:")) {
    const raw = stripIdForSyncScope(key.slice(2), scope);
    return raw ? `${key.slice(0, 2)}${raw}` : null;
  }
  return stripIdForSyncScope(key, scope);
}

function qualifyContainerKeyForSyncScope(key: string, scope?: SyncHostScope): string {
  if (!scope || scope.hostPrefix === null) return key;
  if (key.startsWith("w:") || key.startsWith("a:")) {
    return `${key.slice(0, 2)}${qualifyIdForSyncScope(key.slice(2), scope)}`;
  }
  return qualifyIdForSyncScope(key, scope);
}

function containerKeyBelongsToSyncScope(key: string, scope?: SyncHostScope): boolean {
  if (!scope) return true;
  if (key.startsWith("w:") || key.startsWith("a:")) {
    return belongsToSyncScope(key.slice(2), scope);
  }
  return belongsToSyncScope(key, scope);
}

export function filterRecordForSyncScope<T>(map: Record<string, T>, scope?: SyncHostScope): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(map)) {
    const rawKey = stripIdForSyncScope(key, scope);
    if (rawKey) out[rawKey] = value;
  }
  return out;
}

export function mergeScopedRecord<T>(
  localMap: Record<string, T>,
  incomingMap: Record<string, T>,
  scope?: SyncHostScope,
): Record<string, T> {
  if (!scope) return { ...incomingMap };
  const merged: Record<string, T> = {};
  for (const [key, value] of Object.entries(localMap)) {
    if (!belongsToSyncScope(key, scope)) merged[key] = value;
  }
  for (const [rawKey, value] of Object.entries(incomingMap)) {
    merged[qualifyIdForSyncScope(rawKey, scope)] = value;
  }
  return merged;
}

function extractPortableSidebarOrder(order: SidebarOrderPrefs, scope?: SyncHostScope): SidebarOrderPrefs {
  const projects: string[] = [];
  for (const id of order.projects) {
    const raw = stripIdForSyncScope(id, scope);
    if (raw) projects.push(raw);
  }
  const workspaces: Record<string, string[]> = {};
  for (const [projId, list] of Object.entries(order.workspaces)) {
    const rawProj = stripIdForSyncScope(projId, scope);
    if (!rawProj) continue;
    const rawList = list.map((id) => stripIdForSyncScope(id, scope)).filter((id): id is string => id !== null);
    if (rawList.length > 0) workspaces[rawProj] = rawList;
  }
  const agents: Record<string, string[]> = {};
  for (const [containerKey, list] of Object.entries(order.agents)) {
    const rawContainer = stripContainerKeyForSyncScope(containerKey, scope);
    if (!rawContainer) continue;
    const rawList = list.map((id) => stripIdForSyncScope(id, scope)).filter((id): id is string => id !== null);
    if (rawList.length > 0) agents[rawContainer] = rawList;
  }
  return { projects, workspaces, agents };
}

function mergeScopedSidebarOrder(
  local: SidebarOrderPrefs,
  incoming: SidebarOrderPrefs,
  scope?: SyncHostScope,
): SidebarOrderPrefs {
  if (!scope) return incoming;
  const projects = [
    ...local.projects.filter((id) => !belongsToSyncScope(id, scope)),
    ...incoming.projects.map((id) => qualifyIdForSyncScope(id, scope)),
  ];
  const workspaces: Record<string, string[]> = {};
  for (const [projId, list] of Object.entries(local.workspaces)) {
    if (!belongsToSyncScope(projId, scope)) workspaces[projId] = list;
  }
  for (const [rawProj, list] of Object.entries(incoming.workspaces)) {
    workspaces[qualifyIdForSyncScope(rawProj, scope)] = list.map((id) => qualifyIdForSyncScope(id, scope));
  }
  const agents: Record<string, string[]> = {};
  for (const [containerKey, list] of Object.entries(local.agents)) {
    if (!containerKeyBelongsToSyncScope(containerKey, scope)) agents[containerKey] = list;
  }
  for (const [rawContainer, list] of Object.entries(incoming.agents)) {
    agents[qualifyContainerKeyForSyncScope(rawContainer, scope)] = list.map((id) => qualifyIdForSyncScope(id, scope));
  }
  return sanitizeSidebarOrderPrefs({ projects, workspaces, agents });
}

/** Portable preference top-level keys synced via Host (strictly excludes device/form-factor/OS/Host-policy keys). */
export const SYNCED_PREF_KEYS = [
  "theme",
  "darkTheme",
  "customThemes",
  "customThemeId",
  "darkCustomThemeId",
  "accentColor",
  "typography",
  "rail",
  "sidebarOrder",
  "sendBusy",
  "closeTabsOnArchive",
  "composer",
  "editor",
  "terminal",
] as const;

export function sanitizePrefs(raw: unknown, fallback: Prefs = defaultPrefs()): Prefs {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const p = raw as Partial<Prefs>;
  const appearance: Appearance =
    p.appearance === "light" || p.appearance === "dark" || p.appearance === "system"
      ? p.appearance
      : fallback.appearance;
  const locale: LocalePreference = isLocalePreference(p.locale) ? p.locale : fallback.locale;
  const sendBusy: BusySend = p.sendBusy === "steer" || p.sendBusy === "queue" ? p.sendBusy : fallback.sendBusy;
  const rawGlass = typeof p.glass === "number" && Number.isFinite(p.glass) ? p.glass : null;
  const sanitizedGlass = rawGlass !== null ? Math.max(0, Math.min(100, Math.round(rawGlass))) : fallback.glass;
  const sanitizedDarkGlass =
    typeof p.darkGlass === "number" && Number.isFinite(p.darkGlass)
      ? Math.max(0, Math.min(100, Math.round(p.darkGlass)))
      : rawGlass !== null
        ? Math.min(sanitizedGlass, LEGACY_DARK_GLASS_CAP)
        : fallback.darkGlass;
  const sanitizedStageGlass =
    p.stageGlass === null
      ? null
      : typeof p.stageGlass === "number" && Number.isFinite(p.stageGlass)
        ? Math.max(0, Math.min(100, Math.round(p.stageGlass)))
        : fallback.stageGlass;
  const sanitizedDarkStageGlass =
    p.darkStageGlass === null
      ? null
      : typeof p.darkStageGlass === "number" && Number.isFinite(p.darkStageGlass)
        ? Math.max(0, Math.min(100, Math.round(p.darkStageGlass)))
        : fallback.darkStageGlass;
  const sanitizedStageScale =
    typeof p.stageScale === "number" && Number.isFinite(p.stageScale)
      ? Math.round(Math.max(STAGE_SCALE_MIN, Math.min(STAGE_SCALE_MAX, p.stageScale)) * 100) / 100
      : fallback.stageScale;
  const sanitizedCustomThemes =
    p.customThemes !== undefined ? sanitizeCustomThemeList(p.customThemes) : fallback.customThemes;
  const hasCustomId = (id: unknown): id is string =>
    typeof id === "string" && sanitizedCustomThemes.some((t) => t.id === id);
  const sanitizedCustomThemeId =
    p.customThemeId === null
      ? null
      : hasCustomId(p.customThemeId)
        ? p.customThemeId
        : p.customThemeId === undefined && hasCustomId(fallback.customThemeId)
          ? fallback.customThemeId
          : null;
  const sanitizedDarkCustomThemeId =
    p.darkCustomThemeId === null
      ? null
      : hasCustomId(p.darkCustomThemeId)
        ? p.darkCustomThemeId
        : p.darkCustomThemeId === undefined && hasCustomId(fallback.darkCustomThemeId)
          ? fallback.darkCustomThemeId
          : null;
  return {
    ...fallback,
    theme: isPalette(p.theme) ? p.theme : fallback.theme,
    darkTheme: p.darkTheme === null ? null : isPalette(p.darkTheme) ? p.darkTheme : fallback.darkTheme,
    customThemes: sanitizedCustomThemes,
    customThemeId: sanitizedCustomThemeId,
    darkCustomThemeId: sanitizedDarkCustomThemeId,
    appearance,
    accentColor: p.accentColor === null ? null : isValidHexColor(p.accentColor) ? p.accentColor : fallback.accentColor,
    typography:
      p.typography !== undefined ? sanitizeTypographyPrefs(p.typography, fallback.typography) : fallback.typography,
    rail: p.rail !== undefined ? sanitizeRailPrefs(p.rail) : fallback.rail,
    sidebarOrder: p.sidebarOrder !== undefined ? sanitizeSidebarOrderPrefs(p.sidebarOrder) : fallback.sidebarOrder,
    sbGroupMode: p.sbGroupMode === "host" || p.sbGroupMode === "project" ? p.sbGroupMode : fallback.sbGroupMode,
    sessionsGroupBy:
      p.sessionsGroupBy === "agent" || p.sessionsGroupBy === "kind" ? p.sessionsGroupBy : fallback.sessionsGroupBy,
    glass: sanitizedGlass,
    darkGlass: sanitizedDarkGlass,
    stageGlass: sanitizedStageGlass,
    darkStageGlass: sanitizedDarkStageGlass,
    backdrop: isAmbientBackdropPreset(p.backdrop) ? p.backdrop : fallback.backdrop,
    backdropOpacity:
      p.backdropOpacity === null
        ? null
        : typeof p.backdropOpacity === "number" && Number.isFinite(p.backdropOpacity)
          ? Math.max(0, Math.min(100, Math.round(p.backdropOpacity)))
          : fallback.backdropOpacity,
    backdropBlur:
      typeof p.backdropBlur === "number" && Number.isFinite(p.backdropBlur)
        ? Math.max(0, Math.min(MAX_BACKDROP_BLUR, Math.round(p.backdropBlur)))
        : fallback.backdropBlur,
    zoom:
      typeof p.zoom === "number" && Number.isFinite(p.zoom)
        ? Math.max(DISPLAY_ZOOM_MIN, Math.min(DISPLAY_ZOOM_MAX, p.zoom))
        : fallback.zoom,
    stageScale: sanitizedStageScale,
    textScale: isTextScale(p.textScale) ? p.textScale : fallback.textScale,
    cornerFit: isCornerFit(p.cornerFit) ? p.cornerFit : fallback.cornerFit,
    fontSmoothing: isFontSmoothing(p.fontSmoothing) ? p.fontSmoothing : fallback.fontSmoothing,
    hapticsEnabled: typeof p.hapticsEnabled === "boolean" ? p.hapticsEnabled : fallback.hapticsEnabled,
    scrollDismissKeyboard:
      typeof p.scrollDismissKeyboard === "boolean" ? p.scrollDismissKeyboard : fallback.scrollDismissKeyboard,
    showConnectionTips: typeof p.showConnectionTips === "boolean" ? p.showConnectionTips : fallback.showConnectionTips,
    lowBandwidthMode: isLowBandwidthMode(p.lowBandwidthMode) ? p.lowBandwidthMode : fallback.lowBandwidthMode,
    locale,
    openMode: isOpenMode(p.openMode) ? p.openMode : fallback.openMode,
    webLinks: p.webLinks === "external" || p.webLinks === "internal" ? p.webLinks : "auto",
    tabRows: p.tabRows === 1 || p.tabRows === 2 || p.tabRows === 3 ? p.tabRows : fallback.tabRows,
    closeTabsOnArchive: typeof p.closeTabsOnArchive === "boolean" ? p.closeTabsOnArchive : fallback.closeTabsOnArchive,
    sendBusy,
    sendKey: p.sendKey === "mod-enter" ? "mod-enter" : p.sendKey === "enter" ? "enter" : fallback.sendKey,
    shortcuts: p.shortcuts !== undefined ? sanitizeShortcutPrefs(p.shortcuts) : fallback.shortcuts,
    composer: p.composer !== undefined ? sanitizeComposerMemoryPrefs(p.composer) : fallback.composer,
    editor: p.editor !== undefined ? sanitizeEditorPrefs(p.editor) : fallback.editor,
    terminal: p.terminal !== undefined ? sanitizeTerminalPrefs(p.terminal) : fallback.terminal,
    notifications: p.notifications !== undefined ? sanitizeNotificationPrefs(p.notifications) : fallback.notifications,
    autoResume:
      p.autoResume !== undefined ? sanitizeAutoResumeSettings(p.autoResume, fallback.autoResume) : fallback.autoResume,
    syncEnabled: typeof p.syncEnabled === "boolean" ? p.syncEnabled : fallback.syncEnabled,
    syncHostId:
      p.syncHostId === null
        ? null
        : typeof p.syncHostId === "string" && p.syncHostId.trim()
          ? p.syncHostId.trim()
          : fallback.syncHostId,
    prefsUpdatedAt:
      typeof p.prefsUpdatedAt === "number" && Number.isFinite(p.prefsUpdatedAt) && p.prefsUpdatedAt >= 0
        ? Math.floor(p.prefsUpdatedAt)
        : fallback.prefsUpdatedAt,
    prefsSyncRevision:
      typeof p.prefsSyncRevision === "number" && Number.isFinite(p.prefsSyncRevision) && p.prefsSyncRevision >= 0
        ? Math.floor(p.prefsSyncRevision)
        : fallback.prefsSyncRevision,
    prefsSyncAcknowledgedAt:
      typeof p.prefsSyncAcknowledgedAt === "number" &&
      Number.isSafeInteger(p.prefsSyncAcknowledgedAt) &&
      p.prefsSyncAcknowledgedAt >= 0
        ? p.prefsSyncAcknowledgedAt
        : 0,
    prefsSyncNeedsReview: p.prefsSyncNeedsReview === true,
    prefsSyncHostId:
      p.prefsSyncHostId === null
        ? null
        : typeof p.prefsSyncHostId === "string" && p.prefsSyncHostId.trim()
          ? p.prefsSyncHostId.trim()
          : fallback.prefsSyncHostId,
  };
}

function shallowOrDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!shallowOrDeepEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  const bKeys = Object.keys(bo);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.hasOwn(bo, k) || !shallowOrDeepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

export function syncedPrefsEqual(a: Prefs, b: Prefs): boolean {
  // Local sliders leave the portable branches untouched. Avoid rebuilding
  // workspace and composer projections on every input event.
  if (SYNCED_PREF_KEYS.every((key) => Object.is(a[key], b[key]))) return true;
  return shallowOrDeepEqual(extractSyncedPrefs(a, 0).data, extractSyncedPrefs(b, 0).data);
}

/**
 * Extracts strictly portable preferences into a Host-syncable document.
 * Excludes all device/OS/viewport-local settings: appearance (light/dark), locale, notifications/DND,
 * shortcuts, openMode, webLinks, sendKey, tabRows, zoom/glass/textScale/cornerFit/fontSmoothing, rail.visible/showGuide,
 * typography sizes/density/readingWidth/custom OS fonts, editor sizes/diffLayout, terminal OS/sizes/scrollback,
 * per-device Full-Access confirmations & remote-host protection, and Host-authoritative autoResume.
 */
export function extractSyncedPrefs(
  prefs: Prefs,
  updatedAt = prefs.prefsUpdatedAt || Date.now(),
  scope?: SyncHostScope,
): UserPreferencesDocument {
  const portableTypography: Record<string, unknown> = {
    codeLigatures: prefs.typography.codeLigatures,
  };
  if (prefs.typography.uiFont !== "custom") portableTypography.uiFont = prefs.typography.uiFont;
  if (prefs.typography.proseFont !== "custom") portableTypography.proseFont = prefs.typography.proseFont;
  if (prefs.typography.codeFont !== "custom") portableTypography.codeFont = prefs.typography.codeFont;
  if (prefs.typography.terminalFont !== "custom") portableTypography.terminalFont = prefs.typography.terminalFont;

  const portableRail = {
    showCompanion: prefs.rail.showCompanion,
    hidden: prefs.rail.hidden,
    order: prefs.rail.order,
  };

  const portableEditor = {
    indent: prefs.editor.indent,
    wordWrap: prefs.editor.wordWrap,
    lineNumbers: prefs.editor.lineNumbers,
    showWhitespace: prefs.editor.showWhitespace,
  };

  const portableTerminal = {
    cursorStyle: prefs.terminal.cursorStyle,
    cursorBlink: prefs.terminal.cursorBlink,
  };

  const portableComposer = {
    memoryMode: prefs.composer.memoryMode,
    rememberFromConversations: prefs.composer.rememberFromConversations,
    defaultExecutor: prefs.composer.defaultExecutor,
    executorDefaults: prefs.composer.executorDefaults,
    lastExecutor: prefs.composer.lastExecutor,
    byExecutor: prefs.composer.byExecutor,
    byModel: prefs.composer.byModel,
    byWorkspace: filterRecordForSyncScope(prefs.composer.byWorkspace, scope),
    orchByWorkspace: filterRecordForSyncScope(prefs.composer.orchByWorkspace, scope),
  };

  const data: Record<string, unknown> = {
    theme: prefs.theme,
    darkTheme: prefs.darkTheme,
    customThemes: prefs.customThemes,
    customThemeId: prefs.customThemeId,
    darkCustomThemeId: prefs.darkCustomThemeId,
    accentColor: prefs.accentColor,
    typography: portableTypography,
    rail: portableRail,
    sidebarOrder: extractPortableSidebarOrder(prefs.sidebarOrder, scope),
    sendBusy: prefs.sendBusy,
    closeTabsOnArchive: prefs.closeTabsOnArchive,
    composer: portableComposer,
    editor: portableEditor,
    terminal: portableTerminal,
  };
  return { version: 1, updatedAt, data };
}

/** Computes a minimal key-level patch of portable preference fields that changed from `prev` to `next`. */
export function diffSyncedPrefsData(
  prev: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  if (!prev) return { ...next };
  const patch: Record<string, unknown> = {};
  for (const key of SYNCED_PREF_KEYS) {
    if (!shallowOrDeepEqual(prev[key], next[key])) {
      patch[key] = next[key];
    }
  }
  return patch;
}

/** Merges a remote Host preferences document onto local `Prefs`, strictly preserving all device-local keys. */
export function applySyncedPrefs(local: Prefs, doc: UserPreferencesDocument, scope?: SyncHostScope): Prefs {
  const raw = doc.data && typeof doc.data === "object" && !Array.isArray(doc.data) ? doc.data : {};
  const incoming = sanitizePrefs(raw, local);

  // Typography: apply only portable non-custom font presets & ligatures; preserve local sizes/density/width/custom OS fonts.
  const rawTypo =
    raw.typography && typeof raw.typography === "object" && !Array.isArray(raw.typography)
      ? (raw.typography as Record<string, unknown>)
      : null;
  const mergedTypography: TypographyPrefs = rawTypo
    ? {
        ...local.typography,
        uiFont:
          rawTypo.uiFont !== undefined && incoming.typography.uiFont !== "custom"
            ? incoming.typography.uiFont
            : local.typography.uiFont,
        proseFont:
          rawTypo.proseFont !== undefined && incoming.typography.proseFont !== "custom"
            ? incoming.typography.proseFont
            : local.typography.proseFont,
        codeFont:
          rawTypo.codeFont !== undefined && incoming.typography.codeFont !== "custom"
            ? incoming.typography.codeFont
            : local.typography.codeFont,
        terminalFont:
          rawTypo.terminalFont !== undefined && incoming.typography.terminalFont !== "custom"
            ? incoming.typography.terminalFont
            : local.typography.terminalFont,
        codeLigatures:
          rawTypo.codeLigatures !== undefined ? incoming.typography.codeLigatures : local.typography.codeLigatures,
      }
    : local.typography;

  // Rail: sync item curation (showCompanion/hidden/order), never device-local rail.visible or showGuide.
  const rawRail =
    raw.rail && typeof raw.rail === "object" && !Array.isArray(raw.rail) ? (raw.rail as Record<string, unknown>) : null;
  const mergedRail: RailPrefs = rawRail
    ? {
        ...local.rail,
        showCompanion: rawRail.showCompanion !== undefined ? incoming.rail.showCompanion : local.rail.showCompanion,
        hidden: rawRail.hidden !== undefined ? incoming.rail.hidden : local.rail.hidden,
        order: rawRail.order !== undefined ? incoming.rail.order : local.rail.order,
      }
    : local.rail;

  // Editor & Terminal: sync portable code habits, never viewport/OS-local sizes, diffLayout, scrollback, or macOptionIsMeta.
  const rawEditor =
    raw.editor && typeof raw.editor === "object" && !Array.isArray(raw.editor)
      ? (raw.editor as Record<string, unknown>)
      : null;
  const mergedEditor: EditorPrefs = rawEditor
    ? {
        ...local.editor,
        indent: rawEditor.indent !== undefined ? incoming.editor.indent : local.editor.indent,
        wordWrap: rawEditor.wordWrap !== undefined ? incoming.editor.wordWrap : local.editor.wordWrap,
        lineNumbers: rawEditor.lineNumbers !== undefined ? incoming.editor.lineNumbers : local.editor.lineNumbers,
        showWhitespace:
          rawEditor.showWhitespace !== undefined ? incoming.editor.showWhitespace : local.editor.showWhitespace,
      }
    : local.editor;

  const rawTerminal =
    raw.terminal && typeof raw.terminal === "object" && !Array.isArray(raw.terminal)
      ? (raw.terminal as Record<string, unknown>)
      : null;
  const mergedTerminal: TerminalPrefs = rawTerminal
    ? {
        ...local.terminal,
        cursorStyle: rawTerminal.cursorStyle !== undefined ? incoming.terminal.cursorStyle : local.terminal.cursorStyle,
        cursorBlink: rawTerminal.cursorBlink !== undefined ? incoming.terminal.cursorBlink : local.terminal.cursorBlink,
      }
    : local.terminal;

  // Composer memory: scope workspace entries to this Host while preserving other Hosts' entries.
  const rawComp =
    raw.composer && typeof raw.composer === "object" && !Array.isArray(raw.composer)
      ? (raw.composer as Record<string, unknown>)
      : null;
  const mergedComposer: ComposerMemoryPrefs = rawComp
    ? {
        ...local.composer,
        memoryMode: rawComp.memoryMode !== undefined ? incoming.composer.memoryMode : local.composer.memoryMode,
        rememberFromConversations:
          rawComp.rememberFromConversations !== undefined
            ? incoming.composer.rememberFromConversations
            : local.composer.rememberFromConversations,
        defaultExecutor:
          rawComp.defaultExecutor !== undefined ? incoming.composer.defaultExecutor : local.composer.defaultExecutor,
        executorDefaults:
          rawComp.executorDefaults !== undefined ? incoming.composer.executorDefaults : local.composer.executorDefaults,
        lastExecutor: rawComp.lastExecutor !== undefined ? incoming.composer.lastExecutor : local.composer.lastExecutor,
        byExecutor: rawComp.byExecutor !== undefined ? incoming.composer.byExecutor : local.composer.byExecutor,
        byModel: rawComp.byModel !== undefined ? incoming.composer.byModel : local.composer.byModel,
        byWorkspace:
          rawComp.byWorkspace !== undefined
            ? mergeScopedRecord(local.composer.byWorkspace, incoming.composer.byWorkspace, scope)
            : local.composer.byWorkspace,
        orchByWorkspace:
          rawComp.orchByWorkspace !== undefined
            ? mergeScopedRecord(local.composer.orchByWorkspace, incoming.composer.orchByWorkspace, scope)
            : local.composer.orchByWorkspace,
      }
    : local.composer;

  const mergedSidebarOrder =
    raw.sidebarOrder !== undefined
      ? mergeScopedSidebarOrder(local.sidebarOrder, incoming.sidebarOrder, scope)
      : local.sidebarOrder;

  return {
    ...local,
    theme: raw.theme !== undefined ? incoming.theme : local.theme,
    darkTheme: raw.darkTheme !== undefined ? incoming.darkTheme : local.darkTheme,
    customThemes: raw.customThemes !== undefined ? incoming.customThemes : local.customThemes,
    customThemeId:
      raw.customThemeId !== undefined || raw.customThemes !== undefined ? incoming.customThemeId : local.customThemeId,
    darkCustomThemeId:
      raw.darkCustomThemeId !== undefined || raw.customThemes !== undefined
        ? incoming.darkCustomThemeId
        : local.darkCustomThemeId,
    accentColor: raw.accentColor !== undefined ? incoming.accentColor : local.accentColor,
    typography: mergedTypography,
    rail: mergedRail,
    sidebarOrder: mergedSidebarOrder,
    sendBusy: raw.sendBusy !== undefined ? incoming.sendBusy : local.sendBusy,
    closeTabsOnArchive: raw.closeTabsOnArchive !== undefined ? incoming.closeTabsOnArchive : local.closeTabsOnArchive,
    composer: mergedComposer,
    editor: mergedEditor,
    terminal: mergedTerminal,
    prefsUpdatedAt: Math.max(local.prefsUpdatedAt, doc.updatedAt),
  };
}

export interface PreferencesExportBundle {
  format: "ramulus-preferences";
  version: 1;
  exportedAt: string;
  prefs: Record<string, unknown>;
  browserSettings?: BrowserSettings;
}

export function exportPreferencesBundle(prefs: Prefs, browserSettings?: BrowserSettings): PreferencesExportBundle {
  const doc = extractSyncedPrefs(prefs);
  return {
    format: "ramulus-preferences",
    version: 1,
    exportedAt: new Date().toISOString(),
    prefs: doc.data,
    ...(browserSettings ? { browserSettings } : {}),
  };
}

export interface ParsedPreferencesBundle {
  skippedFields: string[];
  prefs: Prefs;
  browserSettings: BrowserSettings | null;
  summary: {
    locale: LocalePreference;
    theme: Palette;
    darkTheme: Palette | null;
    customThemesCount: number;
    customShortcutsCount: number;
    hasAccent: boolean;
    hasRailCustomization: boolean;
    hasTypographyCustomization: boolean;
  };
}

export function parsePreferencesBundle(
  rawText: string,
  base: Prefs,
  browserBase = defaultBrowserSettings(),
): ParsedPreferencesBundle | null {
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const rawPrefs =
      rec.format === "ramulus-preferences" && rec.prefs && typeof rec.prefs === "object" && !Array.isArray(rec.prefs)
        ? rec.prefs
        : rec.data && typeof rec.data === "object" && !Array.isArray(rec.data)
          ? rec.data
          : null;
    if (!rawPrefs || (rec.version !== undefined && rec.version !== 1)) return null;
    const skippedFields: string[] = [];
    const reportUnknown = (value: object, fields: object, prefix = "") => {
      for (const key of Object.keys(value)) if (!Object.hasOwn(fields, key)) skippedFields.push(prefix + key);
    };
    reportUnknown(rec, {
      format: true,
      version: true,
      exportedAt: true,
      prefs: true,
      data: true,
      updatedAt: true,
      browserSettings: true,
    });
    const supported = extractSyncedPrefs(defaultPrefs(), 0).data;
    reportUnknown(rawPrefs, supported);
    for (const [key, value] of Object.entries(rawPrefs)) {
      const shape = supported[key];
      if (
        Object.hasOwn(supported, key) &&
        shape &&
        typeof shape === "object" &&
        !Array.isArray(shape) &&
        value &&
        typeof value === "object"
      ) {
        reportUnknown(value, shape, `${key}.`);
      }
    }
    const merged = applySyncedPrefs(base, {
      version: 1,
      updatedAt: Date.now(),
      data: rawPrefs as Record<string, unknown>,
    });
    let browserSettings: BrowserSettings | null = null;
    if (rec.browserSettings && typeof rec.browserSettings === "object" && !Array.isArray(rec.browserSettings)) {
      reportUnknown(rec.browserSettings, browserBase, "browserSettings.");
      browserSettings = sanitizeBrowserSettings({ ...browserBase, ...rec.browserSettings });
    }
    const customShortcutsCount = Object.keys(merged.shortcuts.bindings).length;
    const hasRailCustomization = isRailCustomized(merged.rail);
    const hasTypographyCustomization = isTypographyCustomized(merged.typography);
    return {
      skippedFields,
      prefs: merged,
      browserSettings,
      summary: {
        locale: merged.locale,
        theme: merged.theme,
        darkTheme: merged.darkTheme,
        customThemesCount: merged.customThemes.length,
        customShortcutsCount,
        hasAccent: merged.accentColor !== null,
        hasRailCustomization,
        hasTypographyCustomization,
      },
    };
  } catch {
    return null;
  }
}

function defaultComposer(): ComposerPrefs {
  return {
    perm: null,
    executor: null,
    model: null,
    effort: null,
    fast: false,
    workspaceId: null,
    suite: null,
    profile: null,
    graphLaunchMode: "direct",
    executorTouched: false,
    orchTouched: false,
    builtinSkills: null,
  };
}

import { sharedPrefs, sharedWindowKey, softGlass, windowPreferenceSeed } from "../windows.ts";
export interface UiStore extends StoreApi<UiState> {
  flush?(): boolean;
  /** Synchronously flushes any pending debounced persistence writes and cleans up listeners/timers. */
  dispose(): void;
  /** Re-attaches persistence subscriptions & unload listeners if previously disposed (StrictMode-safe). */
  attach?(): void;
}

type ExcludedUiKeys =
  | "browserLanding"
  | "transferring"
  | "drafts"
  | "draftTokens"
  | "draftMaterials"
  | "newDraftStash"
  | "companionPreviewAccepted"
  | "companionPeekRunId"
  | "companionWorkerTarget"
  | "nav"
  | "sheet"
  | "rightSheet"
  | "inspectedWorktreeId"
  | "dockPriority"
  | "browsing"
  | "mobileTab"
  | "mobileReturnTab"
  | "mobileView"
  | "mobileScopeAll"
  | "settings"
  | "settingsTarget"
  | "draftAccountRequest"
  | "palette"
  | "palettePaneId"
  | "cheatsheet"
  | "onboarding"
  | "onboardingStep"
  | "set";

type PersistedUiState = Omit<UiState, ExcludedUiKeys>;
type PersistedKey = keyof PersistedUiState;

const PERSISTED_KEY_MAP: Record<PersistedKey, true> = {
  prefs: true,
  dest: true,
  left: true,
  right: true,
  sbw: true,
  rbw: true,
  rtab: true,
  ws: true,
  groups: true,
  closed: true,
  open: true,
  filter: true,
  changeTab: true,
  wbStatus: true,
  wbSort: true,
  showArchived: true,
  submissions: true,
  planSubmissions: true,
  workspaceRegistration: true,
  comp: true,
  fileSrc: true,
  terms: true,
  browsers: true,
  browserData: true,
  computerPrefs: true,
  companionView: true,
  selectedCompanionRef: true,
  companionTalkTargets: true,
  matterPreview: true,
  plansSourceFilter: true,
  onboarded: true,
  seenHints: true,
};

const PERSISTED_KEYS = Object.keys(PERSISTED_KEY_MAP) as PersistedKey[];
const PERSIST_VERSION = 1;
const PERSIST_DEBOUNCE_MS = 300;
const MAX_OPEN_KEYS = 250;
const MAX_THREAD_OPEN_KEYS = 200;

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function boundOpenMap(open: Record<string, boolean>): Record<string, boolean> {
  const keys = Object.keys(open);
  if (keys.length <= MAX_OPEN_KEYS) return open;
  // Bound volatile `thread:` disclosure toggles separately so browsing long conversations
  // never evicts the user's sidebar project/workspace/agent tree expansion preferences.
  const structural: string[] = [];
  const threadKeys: string[] = [];
  for (const k of keys) {
    if (k.startsWith("thread:")) threadKeys.push(k);
    else structural.push(k);
  }
  const keepStructural =
    structural.length > MAX_OPEN_KEYS ? structural.slice(structural.length - MAX_OPEN_KEYS) : structural;
  const keepThread =
    threadKeys.length > MAX_THREAD_OPEN_KEYS ? threadKeys.slice(threadKeys.length - MAX_THREAD_OPEN_KEYS) : threadKeys;
  if (keepStructural.length + keepThread.length === keys.length) return open;
  const bounded: Record<string, boolean> = {};
  for (const k of keepStructural) bounded[k] = open[k] as boolean;
  for (const k of keepThread) bounded[k] = open[k] as boolean;
  return bounded;
}

export function readPersistedUiState(storageKey: string): Partial<UiState> | null {
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const state = "state" in rec && rec.state && typeof rec.state === "object" ? rec.state : rec;
    return state as Partial<UiState>;
  } catch {
    return null;
  }
}

function extractPersistedUiState(state: UiState): PersistedUiState {
  const out = {} as Record<PersistedKey, unknown>;
  for (const k of PERSISTED_KEYS) {
    out[k] = k === "open" ? boundOpenMap(state.open) : state[k];
  }
  return out as PersistedUiState;
}

function restoreTalkTargets(saved: Partial<UiState>): UiState["companionTalkTargets"] {
  if (saved.companionTalkTargets)
    return Object.fromEntries(
      Object.entries(saved.companionTalkTargets).filter(([, v]) => typeof v === "string" || v === null),
    );
  // Older clients kept a single target. Unscoped selections belonged to the primary Companion.
  const legacy = "companionActiveMatterSlug" in saved ? saved.companionActiveMatterSlug : null;
  return typeof legacy === "string" ? { [saved.selectedCompanionRef?.companionId ?? "-"]: legacy } : {};
}

function mergePersistedUiState(persisted: Partial<UiState> | null, current: UiState): UiState {
  if (!persisted) return current;
  const p = Object.fromEntries(
    PERSISTED_KEYS.filter((key) => Object.hasOwn(persisted, key)).map((key) => [key, persisted[key]]),
  ) as Partial<PersistedUiState>;
  const rawBrowserData = p.browserData;
  const { portraitTrackpad, ...computerPrefs } = (p.computerPrefs ?? {}) as Partial<ComputerLocalPrefs> & {
    portraitTrackpad?: boolean;
  };
  const baseBrowserData = defaultBrowserData();
  const profiles =
    Array.isArray(rawBrowserData?.profiles) && rawBrowserData.profiles.length > 0
      ? rawBrowserData.profiles.filter(
          (row): row is BrowserProfile =>
            !!row && typeof row.id === "string" && row.id.length > 0 && typeof row.name === "string",
        )
      : baseBrowserData.profiles;
  const safeProfiles = profiles.length > 0 ? profiles : baseBrowserData.profiles;
  const activeProfileId = safeProfiles.some((row) => row.id === rawBrowserData?.activeProfileId)
    ? (rawBrowserData?.activeProfileId as string)
    : (safeProfiles[0]?.id ?? "default");
  const browserData: BrowserData = {
    profiles: safeProfiles,
    activeProfileId,
    libraries: restoreBrowserLibraries(rawBrowserData),
    loginGuideDismissed: rawBrowserData?.loginGuideDismissed === true,
    settings: sanitizeBrowserSettings(rawBrowserData?.settings),
  };
  const rawBrowsers = p.browsers && typeof p.browsers === "object" ? p.browsers : {};
  const browsers: Record<string, BrowserTab> = {};
  for (const [key, value] of Object.entries(rawBrowsers)) {
    if (!value || typeof value !== "object") continue;
    const tab = value as Partial<BrowserTab>;
    // Never replay a deleted profile's URL in a different cookie partition.
    if (typeof tab.profileId === "string" && !safeProfiles.some((row) => row.id === tab.profileId)) continue;
    const profileId = typeof tab.profileId === "string" ? tab.profileId : activeProfileId;
    browsers[key] = {
      ...defaultBrowserTab(profileId),
      url: typeof tab.url === "string" ? tab.url : "",
      title: typeof tab.title === "string" ? tab.title : "",
      favicon: typeof tab.favicon === "string" ? tab.favicon : null,
      profileId,
      zoom: typeof tab.zoom === "number" && Number.isFinite(tab.zoom) ? tab.zoom : 1,
      viewport: tab.viewport ?? "responsive",
      ...(tab.customViewport ? { customViewport: tab.customViewport } : {}),
      ...(tab.rotated ? { rotated: true } : {}),
      appearance: tab.appearance === "light" || tab.appearance === "dark" ? tab.appearance : "system",
      annotations: Array.isArray(tab.annotations) ? tab.annotations : [],
    };
  }
  const rawComp = p.comp && typeof p.comp === "object" && !Array.isArray(p.comp) ? p.comp : {};
  const comp: Record<string, ComposerPrefs> = {};
  for (const [key, value] of Object.entries(rawComp)) {
    if (!value || typeof value !== "object") continue;
    const row = value as Partial<ComposerPrefs>;
    comp[key] = {
      ...defaultComposer(),
      perm: isPermissionMode(row.perm) ? row.perm : null,
      executor: typeof row.executor === "string" ? row.executor : null,
      model: typeof row.model === "string" ? row.model : null,
      effort: typeof row.effort === "string" ? row.effort : null,
      fast: Boolean(row.fast),
      workspaceId: typeof row.workspaceId === "string" ? row.workspaceId : null,
      suite: typeof row.suite === "string" && row.suite.trim() ? row.suite.trim() : null,
      profile: typeof row.profile === "string" && row.profile.trim() ? row.profile.trim() : null,
      graphLaunchMode: row.graphLaunchMode === "confirm" ? "confirm" : "direct",
      executorTouched: Boolean(row.executorTouched),
      modelTouched: Boolean(row.modelTouched),
      orchTouched: Boolean(row.orchTouched),
      builtinSkills: (() => {
        if (!row.builtinSkills || typeof row.builtinSkills !== "object") return null;
        const parsed = BuiltinSkillsPolicy.safeParse(row.builtinSkills);
        return parsed.success ? normalizeBuiltinSkillsPolicy(parsed.data) : null;
      })(),
    };
  }
  const rawOpen = p.open && typeof p.open === "object" && !Array.isArray(p.open) ? p.open : current.open;
  const cleanedOpen = Object.fromEntries(
    Object.entries(rawOpen).filter(
      ([k]) => !k.startsWith("goals:") && !k.startsWith("goalx:") && !k.startsWith("wiki:"),
    ),
  );
  const rawGroups = p.groups && typeof p.groups === "object" && !Array.isArray(p.groups) ? p.groups : current.groups;
  const groups = Object.fromEntries(
    Object.entries(rawGroups).flatMap(([scope, raw]) => {
      if (scope === "goals" || scope === "wiki") return [];
      const group = restoreGroup(raw);
      return group ? [[scope, group] as const] : [];
    }),
  );
  const rawRtab = p.rtab && typeof p.rtab === "object" && !Array.isArray(p.rtab) ? p.rtab : current.rtab;
  const rtab = Object.fromEntries(Object.entries(rawRtab).filter(([k]) => k !== "goals" && k !== "wiki"));
  const rawFilter = p.filter && typeof p.filter === "object" && !Array.isArray(p.filter) ? p.filter : current.filter;
  const filter = Object.fromEntries(
    Object.entries(rawFilter).filter(([k]) => k !== "goals" && k !== "goals:seg" && k !== "wiki"),
  );
  const closed = Array.isArray(p.closed)
    ? p.closed.filter(
        (entry) =>
          entry &&
          typeof entry.scope === "string" &&
          typeof entry.key === "string" &&
          entry.scope !== "goals" &&
          entry.scope !== "wiki" &&
          !entry.key.startsWith("goal:") &&
          !entry.key.startsWith("goals:") &&
          !entry.key.startsWith("wiki:"),
      )
    : current.closed;
  // Keep saved Companion groups and drafts, but don't treat a saved destination as consent.
  const dest = p.dest && DESTS.some((id) => id === p.dest) ? p.dest : current.dest;
  return {
    ...current,
    ...p,
    groups,
    rtab,
    filter,
    closed,
    comp,
    open: boundOpenMap(cleanedOpen),
    changeTab:
      p.changeTab && typeof p.changeTab === "object" && !Array.isArray(p.changeTab)
        ? Object.fromEntries(Object.entries(p.changeTab).filter(([, v]) => v === "changes" || v === "commits"))
        : current.changeTab,
    wbSort: isAgentSort(p.wbSort) ? p.wbSort : current.wbSort,
    sbw: typeof p.sbw === "number" && Number.isFinite(p.sbw) ? Math.max(232, p.sbw) : current.sbw,
    rbw: typeof p.rbw === "number" && Number.isFinite(p.rbw) ? Math.max(248, p.rbw) : current.rbw,
    dest,
    submissions: Object.fromEntries(
      Object.entries(p.submissions ?? {})
        .filter(([, submission]) => {
          const type = (submission?.command as { type?: string } | undefined)?.type;
          return type === "agent.create" || type === "agent.send";
        })
        .map(([key, submission]) => [key, { ...submission, sending: false, checkingReceipt: false }]),
    ),
    planSubmissions: Object.fromEntries(
      Object.entries(p.planSubmissions ?? {}).map(([key, submission]) => [key, { ...submission, sending: false }]),
    ),
    workspaceRegistration: p.workspaceRegistration ? { ...p.workspaceRegistration, sending: false } : null,
    prefs: sanitizePrefs(p.prefs, current.prefs),
    drafts: { ...(persisted.drafts ?? {}), ...current.drafts },
    draftTokens: current.draftTokens,
    draftMaterials: current.draftMaterials,
    newDraftStash: current.newDraftStash,
    nav: current.nav,
    companionPreviewAccepted: current.companionPreviewAccepted,
    companionView:
      typeof p.companionView === "string" && (COMPANION_VIEW_IDS as readonly string[]).includes(p.companionView)
        ? (p.companionView as CompanionViewId)
        : current.companionView,
    selectedCompanionRef:
      p.selectedCompanionRef &&
      typeof p.selectedCompanionRef === "object" &&
      !Array.isArray(p.selectedCompanionRef) &&
      typeof (p.selectedCompanionRef as CompanionRef).hostId === "string" &&
      typeof (p.selectedCompanionRef as CompanionRef).dataEpoch === "string" &&
      typeof (p.selectedCompanionRef as CompanionRef).companionId === "string"
        ? {
            hostId: (p.selectedCompanionRef as CompanionRef).hostId,
            dataEpoch: (p.selectedCompanionRef as CompanionRef).dataEpoch,
            companionId: (p.selectedCompanionRef as CompanionRef).companionId,
          }
        : null,
    companionPeekRunId: null,
    companionWorkerTarget: null,
    matterPreview: Object.fromEntries(
      Object.entries(p.matterPreview ?? {}).filter(([, v]) => typeof v === "string" || v === null),
    ),
    companionTalkTargets: restoreTalkTargets(persisted),
    plansSourceFilter:
      p.plansSourceFilter === "workbench" || p.plansSourceFilter === "companion" || p.plansSourceFilter === "all"
        ? p.plansSourceFilter
        : current.plansSourceFilter,
    onboarded: typeof p.onboarded === "boolean" ? p.onboarded : false,
    seenHints:
      p.seenHints && typeof p.seenHints === "object" && !Array.isArray(p.seenHints)
        ? Object.fromEntries(Object.entries(p.seenHints).filter(([, v]) => typeof v === "boolean"))
        : {},
    sheet: false,
    rightSheet: false,
    dockPriority: "left",
    browsing: null,
    mobileTab: mobileTabForDest(dest),
    mobileReturnTab: null,
    mobileView: current.mobileView,
    mobileScopeAll: true,
    settings: null,
    settingsTarget: null,
    palette: null,
    palettePaneId: null,
    cheatsheet: false,
    onboarding: false,
    onboardingStep: null,
    browsers,
    browserData,
    computerPrefs: {
      ...defaultComputerLocalPrefs(),
      ...computerPrefs,
      touchMode:
        portraitTrackpad === true && computerPrefs.touchMode === "touchpad"
          ? "direct"
          : computerPrefs.touchMode === "direct" ||
              computerPrefs.touchMode === "pan_zoom" ||
              computerPrefs.touchMode === "touchpad"
            ? computerPrefs.touchMode
            : null,
      dockSide: p.computerPrefs?.dockSide === "left" ? "left" : "right",
      dockOffsetY:
        typeof p.computerPrefs?.dockOffsetY === "number" && Number.isFinite(p.computerPrefs.dockOffsetY)
          ? Math.max(-240, Math.min(240, p.computerPrefs.dockOffsetY))
          : 0,
      hudCollapsed: Boolean(p.computerPrefs?.hudCollapsed),
      topHudCollapsed: Boolean(p.computerPrefs?.topHudCollapsed),
      immersive: Boolean(p.computerPrefs?.immersive),
      scaleMode:
        p.computerPrefs?.scaleMode === "fill" || p.computerPrefs?.scaleMode === "actual"
          ? p.computerPrefs.scaleMode
          : "fit",
      autoHideHud: typeof p.computerPrefs?.autoHideHud === "boolean" ? p.computerPrefs.autoHideHud : true,
      hudAnchor:
        p.computerPrefs?.hudAnchor === "left" || p.computerPrefs?.hudAnchor === "right"
          ? p.computerPrefs.hudAnchor
          : "center",
      modifierMap: p.computerPrefs?.modifierMap === "raw" ? "raw" : "smart",
      autoTakeOver: typeof p.computerPrefs?.autoTakeOver === "boolean" ? p.computerPrefs.autoTakeOver : true,
      autoCollapseSidebar: Boolean(p.computerPrefs?.autoCollapseSidebar),
    },
    set: current.set,
  };
}

export function createUiStore(
  storageKey: string | null = "ramulus.workbench.v1",
  options?: {
    seedPrefsFromKey?: string | null;
    desktopWindow?: boolean;
    nativeGlass?: boolean;
    preferencesFrom?: string | undefined;
  },
): UiStore {
  const init = (set: StoreApi<UiState>["setState"]): UiState => ({
    prefs: defaultPrefs(!storageKey && options?.nativeGlass),
    dest: "workbench",
    left: true,
    right: false,
    sbw: 296,
    rbw: 316,
    rtab: {},
    inspectedWorktreeId: null,
    ws: null,
    groups: {},
    closed: [],
    open: {},
    filter: {},
    changeTab: {},
    wbStatus: "all",
    wbSort: DEFAULT_AGENT_SORT,
    showArchived: false,
    drafts: loadPersistedDrafts(storageKey),
    draftTokens: loadPersistedDraftTokens(storageKey),
    draftMaterials: loadPersistedMaterials(storageKey),
    newDraftStash: loadPersistedNewDraftStash(storageKey),
    submissions: {},
    planSubmissions: {},
    workspaceRegistration: null,
    comp: {},
    draftAccountRequest: null,
    fileSrc: {},
    terms: {},
    browsers: {},
    browserData: defaultBrowserData(),
    computerPrefs: defaultComputerLocalPrefs(),
    companionPreviewAccepted: false,
    companionView: "talk",
    selectedCompanionRef: null,
    companionPeekRunId: null,
    companionWorkerTarget: null,
    companionTalkTargets: {},
    matterPreview: {},
    plansSourceFilter: "all",
    onboarded: false,
    seenHints: {},
    nav: { stack: [], i: -1 },
    sheet: false,
    rightSheet: false,
    dockPriority: "left",
    browsing: null,
    mobileTab: "workbench",
    mobileReturnTab: null,
    mobileView:
      typeof window !== "undefined" &&
      (window.innerWidth < 720 || (window.innerWidth <= 900 && window.innerHeight <= 500))
        ? "hub"
        : "detail",
    mobileScopeAll: true,
    settings: null,
    settingsTarget: null,
    palette: null,
    palettePaneId: null,
    cheatsheet: false,
    onboarding: false,
    onboardingStep: null,
    set: (fn) =>
      set((s) => {
        const patch = fn(s);
        let nextPatch = patch;
        if (patch.prefs && patch.prefs !== s.prefs) {
          if (patch.prefs.prefsUpdatedAt === s.prefs.prefsUpdatedAt && !syncedPrefsEqual(s.prefs, patch.prefs)) {
            nextPatch = { ...nextPatch, prefs: { ...patch.prefs, prefsUpdatedAt: Date.now() } };
          }
        }
        if (nextPatch.open) {
          const bounded = boundOpenMap(nextPatch.open);
          if (bounded !== nextPatch.open) return { ...nextPatch, open: bounded };
        }
        return nextPatch;
      }),
  });

  if (!storageKey) {
    const seed = options?.seedPrefsFromKey ? readPersistedUiState(options.seedPrefsFromKey) : null;
    const base = createStore<UiState>()((set) => {
      const initial = init(set);
      if (!seed?.prefs) return initial;
      const merged = mergePersistedUiState({ prefs: seed.prefs }, initial);
      return { ...initial, prefs: merged.prefs };
    });
    return Object.assign(base, { dispose() {}, attach() {} });
  }

  const persisted = readPersistedUiState(storageKey);
  const desktop = options?.desktopWindow;
  const shared = desktop ? readPersistedUiState(sharedWindowKey) : null;
  const seed = persisted
    ? undefined
    : (windowPreferenceSeed(safeLocalStorage(), options?.preferencesFrom) ??
      (!shared && options?.nativeGlass ? softGlass : undefined));
  const store = createStore<UiState>()((set) => {
    const local = mergePersistedUiState(persisted, init(set));
    if (seed) local.prefs = sanitizePrefs(seed, local.prefs);
    if (!desktop) return local;
    if (!shared) {
      try {
        safeLocalStorage()?.setItem(
          sharedWindowKey,
          JSON.stringify({
            version: 1,
            state: { prefs: sharedPrefs(local.prefs), browserData: local.browserData, onboarded: local.onboarded },
          }),
        );
      } catch {}
      return local;
    }
    const prefs = sanitizePrefs(
      { ...local.prefs, ...shared.prefs, rail: { ...local.prefs.rail, ...shared.prefs?.rail } },
      local.prefs,
    );
    return mergePersistedUiState(
      {
        ...persisted,
        prefs,
        browserData: shared.browserData ?? local.browserData,
        onboarded: shared.onboarded === true || local.onboarded,
      },
      init(set),
    );
  });

  const draftWriter = new DebouncedDraftWriter(storageKey, PERSIST_DEBOUNCE_MS);
  const draftTokensWriter = new DebouncedDraftTokensWriter(storageKey, PERSIST_DEBOUNCE_MS);
  const materialsWriter = new DebouncedMaterialsWriter(storageKey, PERSIST_DEBOUNCE_MS);
  const newDraftStashWriter = new DebouncedNewDraftStashWriter(storageKey, PERSIST_DEBOUNCE_MS);

  const initialState = store.getState();
  const lastSeen = {} as Record<PersistedKey, unknown>;
  for (const k of PERSISTED_KEYS) lastSeen[k] = initialState[k];
  let prevDrafts = initialState.drafts;
  let prevDraftTokens = initialState.draftTokens;
  let prevMaterials = initialState.draftMaterials;
  let prevNewDraftStash = initialState.newDraftStash;
  let uiTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyKeys = new Set<PersistedKey>();
  // A tab keeps its own layout and translucency. Only persist the individual
  // preferences edited here, never an old copy of another tab's settings.
  let pendingPrefs: Partial<Prefs> = {};

  let unsub: (() => void) | null = null;
  let attached = false;

  const flushUi = () => {
    if (uiTimer !== null) {
      clearTimeout(uiTimer);
      uiTimer = null;
    }
    if (dirtyKeys.size === 0) return;
    const keysToWrite = [...dirtyKeys];
    const storage = safeLocalStorage();
    if (!storage) return;
    try {
      const state = store.getState();
      const existing = readPersistedUiState(storageKey);
      const basePayload: Record<string, unknown> = existing
        ? { ...extractPersistedUiState(state), ...existing }
        : { ...extractPersistedUiState(state) };
      for (const k of keysToWrite) {
        if (k === "prefs") {
          basePayload.prefs = { ...sanitizePrefs(existing?.prefs, state.prefs), ...pendingPrefs };
        } else {
          basePayload[k] = k === "open" ? boundOpenMap(state.open) : state[k];
        }
      }
      storage.setItem(storageKey, JSON.stringify({ state: basePayload, version: PERSIST_VERSION }));
      if (desktop && (dirtyKeys.has("prefs") || dirtyKeys.has("browserData") || dirtyKeys.has("onboarded"))) {
        const current = readPersistedUiState(sharedWindowKey);
        const prefs = { ...sharedPrefs(current?.prefs ?? state.prefs), ...sharedPrefs(pendingPrefs) };
        const browserData = dirtyKeys.has("browserData")
          ? state.browserData
          : (current?.browserData ?? state.browserData);
        const onboarded = current?.onboarded === true || state.onboarded;
        storage.setItem(sharedWindowKey, JSON.stringify({ version: 1, state: { prefs, browserData, onboarded } }));
      }
      dirtyKeys.clear();
      pendingPrefs = {};
    } catch {
      // Ignore quota / private-mode storage errors
    }
  };

  const scheduleUi = () => {
    if (uiTimer !== null) clearTimeout(uiTimer);
    uiTimer = setTimeout(() => {
      uiTimer = null;
      flushUi();
    }, PERSIST_DEBOUNCE_MS);
  };

  const flushNow = () => {
    flushUi();
    const results = [
      draftWriter.flush(),
      draftTokensWriter.flush(),
      materialsWriter.flush(),
      newDraftStashWriter.flush(),
    ];
    return dirtyKeys.size === 0 && results.every(Boolean);
  };

  const onStoreUpdate = (state: UiState) => {
    if (state.drafts !== prevDrafts) {
      prevDrafts = state.drafts;
      draftWriter.schedule(state.drafts);
    }
    if (state.draftTokens !== prevDraftTokens) {
      prevDraftTokens = state.draftTokens;
      draftTokensWriter.schedule(state.draftTokens);
    }
    if (state.draftMaterials !== prevMaterials) {
      prevMaterials = state.draftMaterials;
      materialsWriter.schedule(state.draftMaterials);
    }
    if (state.newDraftStash !== prevNewDraftStash) {
      prevNewDraftStash = state.newDraftStash;
      newDraftStashWriter.schedule(state.newDraftStash);
    }
    const previousPrefs = lastSeen.prefs as Prefs;
    if (state.prefs !== previousPrefs) {
      for (const key of Object.keys(state.prefs) as (keyof Prefs)[]) {
        if (!Object.is(state.prefs[key], previousPrefs[key])) {
          Object.assign(pendingPrefs, { [key]: state.prefs[key] });
        }
      }
    }
    let changed = false;
    for (const k of PERSISTED_KEYS) {
      if (!Object.is(state[k], lastSeen[k])) {
        lastSeen[k] = state[k];
        dirtyKeys.add(k);
        changed = true;
      }
    }
    if (changed) scheduleUi();
  };

  const onStorage = (e: StorageEvent) => {
    if (e.key !== (desktop ? sharedWindowKey : storageKey) || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const rec = parsed as Record<string, unknown>;
      const raw = ("state" in rec && rec.state && typeof rec.state === "object" ? rec.state : rec) as Partial<UiState>;
      const cur = store.getState();
      const merged = mergePersistedUiState(raw, cur);
      // Cross-tab sync: propagate shared preferences (themes, locale, appearance, notifications,
      // shortcuts, composer, sync toggles) and shared browser profiles/bookmarks/history,
      // while keeping per-window viewport & layout state strictly isolated (zoom, glass, textScale,
      // cornerFit, rail.visible, openMode, tabRows, sbw/rbw/left/right/groups/ws, computerPrefs).
      const nextPrefs: Prefs = {
        ...merged.prefs,
        ...pendingPrefs,
        glass: cur.prefs.glass,
        darkGlass: cur.prefs.darkGlass,
        stageGlass: cur.prefs.stageGlass,
        darkStageGlass: cur.prefs.darkStageGlass,
        zoom: cur.prefs.zoom,
        stageScale: cur.prefs.stageScale,
        textScale: cur.prefs.textScale,
        cornerFit: cur.prefs.cornerFit,
        fontSmoothing: cur.prefs.fontSmoothing,
        openMode: cur.prefs.openMode,
        webLinks: cur.prefs.webLinks,
        tabRows: cur.prefs.tabRows,
        rail: {
          ...(pendingPrefs.rail ?? merged.prefs.rail),
          visible: cur.prefs.rail.visible,
          showGuide: cur.prefs.rail.showGuide,
        },
      };
      const nextBrowserData = dirtyKeys.has("browserData") ? cur.browserData : merged.browserData;
      const onboarded = cur.onboarded || (!!desktop && raw.onboarded === true);
      const changed =
        onboarded !== cur.onboarded ||
        JSON.stringify(nextPrefs) !== JSON.stringify(cur.prefs) ||
        JSON.stringify(nextBrowserData) !== JSON.stringify(cur.browserData);
      if (!changed) return;
      lastSeen.prefs = nextPrefs;
      lastSeen.browserData = nextBrowserData;
      lastSeen.onboarded = onboarded;
      store.setState({
        onboarded,
        prefs: nextPrefs,
        browserData: nextBrowserData,
      });
    } catch {
      // Ignore malformed cross-tab storage payloads
    }
  };

  const attach = () => {
    if (attached) return;
    attached = true;
    // Sync any state updates that might have happened while detached before subscribing.
    onStoreUpdate(store.getState());
    unsub = store.subscribe(onStoreUpdate);
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", flushNow);
      window.addEventListener("beforeunload", flushNow);
      window.addEventListener("storage", onStorage);
    }
  };

  const dispose = () => {
    flushNow();
    if (!attached) return;
    attached = false;
    unsub?.();
    unsub = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("pagehide", flushNow);
      window.removeEventListener("beforeunload", flushNow);
      window.removeEventListener("storage", onStorage);
    }
  };

  // Keep the snapshot even when the window closes before its first edit.
  if (seed) {
    const storage = safeLocalStorage();
    try {
      if (storage && storage.getItem(storageKey) === null) {
        storage.setItem(storageKey, JSON.stringify({ version: PERSIST_VERSION, state: { prefs: initialState.prefs } }));
      }
    } catch {
      // Keep the in-memory preferences if the profile is read-only or full.
    }
  }
  attach();
  return Object.assign(store, { dispose, attach, flush: flushNow });
}

export type { DraftMaterial, StashedNewDraft };

export const UiContext = createContext<UiStore | null>(null);

export function useUiStore(): UiStore {
  const s = useContext(UiContext);
  if (!s) throw new Error("UiContext missing");
  return s;
}

export function useUi<T>(selector: (s: UiState) => T): T {
  return useStore(useUiStore(), selector);
}

const noopSubscribe = () => () => {};

/** Like `useUi`, returning `fallback` safely when rendered outside a `<UiContext.Provider>`. */
export function useOptionalUi<T>(selector: (s: UiState) => T, fallback: T): T {
  const store = useContext(UiContext);
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => (store ? selector(store.getState()) : fallback),
    () => (store ? selector(store.getState()) : fallback),
  );
}

/** Reactive primary shortcut chord for `id`, reflecting user customizations or clearing. */
export function useShortcutChord(id: ShortcutId): string | undefined {
  const store = useContext(UiContext);
  return useSyncExternalStore(
    store ? store.subscribe : noopSubscribe,
    () => primaryChord(id, store?.getState().prefs.shortcuts),
    () => primaryChord(id, store?.getState().prefs.shortcuts),
  );
}

/** Reads (creating on first use) the window group of a layout scope. */
export function groupOf(s: UiState, scope: string, seed: () => string[]): Group {
  return s.groups[scope] ?? createGroup(seed(), "p1");
}

const DEFAULT_COMPOSER: ComposerPrefs = Object.freeze(defaultComposer());

/** Stable for selectors: a target without saved prefs returns the same default object. */
export function composerOf(s: UiState, target: string): ComposerPrefs {
  return s.comp[target] ?? DEFAULT_COMPOSER;
}
