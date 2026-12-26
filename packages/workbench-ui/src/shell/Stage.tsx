// Stage window groups: panes with tab strips, splits with draggable dividers, tab drag to reorder, move
// between groups or split, and sidebar rows dropped onto the stage.

import type { LocalHostRecoveryOption } from "@ramulus/host-service";
import {
  type CSSProperties,
  type MutableRefObject,
  memo,
  type RefObject,
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useT } from "../i18n.tsx";
import { Icon, Kbd } from "../icons.tsx";
import {
  createGroup,
  type DropTarget,
  dropKey,
  fitStage,
  focusPane,
  type Group,
  type LayoutNode,
  moveTab,
  type PaneNode,
  panes,
  resolveMobileSplitPair,
  type Side,
  type SplitLimits,
  selectTab,
  setRatio,
  splitMobileAware,
  swapSplitChildren,
} from "../state/layout.ts";
import { primaryChord } from "../state/shortcuts.ts";
import { newId, useShortcutChord, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ErrorBoundary } from "../ui/errors.tsx";
import { deferredSurface } from "../ui/lazy-chunk.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import type { WindowDropEvent } from "../windows.ts";
import type { ShellApi } from "./api.ts";
import {
  getActiveCssZoom,
  type StageSplitCapability,
  TabVisibilityContext,
  useCssZoom,
  useFormTier,
  useShell,
  useStageSplitCapability,
} from "./context.ts";
import { groupTransferItems, moveView, transferItems } from "./desktop-windows.tsx";
import { triggerHaptic, useDeviceEnvironment } from "./environment.ts";
import { keyboardVisible, useKeyboardValue } from "./keyboard.ts";
import { beginShellResize, isShellResizing, subscribeShellResizing } from "./resize-phase.ts";
import {
  animateDividerReset,
  animateJoinedTabs,
  animateStageLayoutChange,
  animateTabPanelReveal,
  animateTabStripFlip,
  cancelStageMotion,
  capturePaneRects,
  layoutTopologySignature,
  measureAfterLayout,
  measureTabStripOffsets,
  mergedPaneRect,
  type PaneRectSnap,
  type TabOffsetSnap,
} from "./stage-motion.ts";
import { TAB_DRAG_TYPE } from "./TreeRow.tsx";
import { revealTab, scrollTabStripAt, tabInsertionAt } from "./tab-strip.ts";
import {
  dropTabMention,
  parseTabKeyMention,
  previewTabMention,
  registerStageDropSink,
  useTouchDragLongPress,
} from "./touch-drag.ts";
import type { DestDef } from "./types.ts";

export const LazyRemoteStartSurface = deferredSurface(() =>
  import("../host/RemoteStartSurface.tsx").then((m) => ({ default: m.RemoteStartSurface })),
);

type Hint = {
  pane: string;
  dir: "center" | Side;
  at?: number;
  before?: string | undefined;
  caretX?: number;
  caretY?: number;
};
type GhostMeta = { title: string; below: boolean };

interface DragPaneSnapshot {
  id: string;
  empty: boolean;
  rect: DOMRect;
  stripEl: HTMLElement | null;
  stripRect: DOMRect | null;
}

interface PaneMruState {
  pool: string[];
  browsers: string[];
  prevTabs: readonly string[];
  initialKey: string | undefined;
  hasSwitched: boolean;
}

interface TabInstanceEntry {
  instanceId: string;
  tabKey: string;
  paneId: string;
  hostEl: HTMLDivElement;
}

interface ActiveTabRenderEntry extends TabInstanceEntry {
  isActive: boolean;
  tabHidden: boolean;
  isFlex: boolean;
  animateOnMount: boolean;
}

function attachPreservingState(parent: HTMLElement, child: HTMLElement): void {
  if (child.parentNode === parent) return;
  // Moving a live layout box between size containers can crash Blink during
  // style recalc. Ordinary insertion rebuilds the box and keeps the React portal.
  // Only an embedded document, media or keyboard focus needs an atomic move.
  if (
    child.isConnected &&
    typeof parent.moveBefore === "function" &&
    (child.contains(document.activeElement) || child.querySelector("iframe, webview, video, audio"))
  ) {
    const display = child.style.display;
    try {
      // Resolve display before reparenting so the old box is gone, while the
      // document stays connected. Restore it in the same commit before paint.
      child.style.display = "none";
      void window.getComputedStyle(child).display;
      parent.moveBefore(child, null);
      return;
    } catch {
      // Fall back to standard insertion if cross-root or platform rejects moveBefore.
    } finally {
      child.style.display = display;
    }
  }
  parent.appendChild(child);
}

function createTabHost(): HTMLDivElement {
  const host = document.createElement("div");
  // Track keyframes on their owning nodes. A virtual row can unmount without
  // bubbling animationcancel. Querying getAnimations() on switch forces style
  // resolution for the entire outgoing pane.
  const track = (event: AnimationEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const count = Number(target.getAttribute("data-tab-keyframes")) + (event.type === "animationstart" ? 1 : -1);
    if (count > 0) target.setAttribute("data-tab-keyframes", String(count));
    else target.removeAttribute("data-tab-keyframes");
  };
  host.addEventListener("animationstart", track);
  host.addEventListener("animationend", track);
  host.addEventListener("animationcancel", track);
  return host;
}

function applyTabHostAttrs(hostEl: HTMLDivElement, tabKey: string, isActive: boolean, isFlex: boolean): void {
  if (hostEl.dataset.tabPanel !== tabKey) hostEl.dataset.tabPanel = tabKey;
  if (isActive) {
    if (hostEl.dataset.inactive !== undefined) delete hostEl.dataset.inactive;
    if (hostEl.hasAttribute("aria-hidden")) hostEl.removeAttribute("aria-hidden");
    if (hostEl.hasAttribute("inert")) hostEl.removeAttribute("inert");
    if ("inert" in hostEl && hostEl.inert) hostEl.inert = false;
  } else {
    if (hostEl.dataset.inactive !== "true") hostEl.dataset.inactive = "true";
    if (hostEl.getAttribute("aria-hidden") !== "true") hostEl.setAttribute("aria-hidden", "true");
    if (!hostEl.hasAttribute("inert")) hostEl.setAttribute("inert", "");
    if ("inert" in hostEl && !hostEl.inert) hostEl.inert = true;
  }
  const flexFlag = isFlex ? "1" : "0";
  if (hostEl.dataset.tabFlex !== flexFlag) {
    hostEl.dataset.tabFlex = flexFlag;
    if (isFlex) {
      hostEl.style.display = "flex";
      hostEl.style.flex = "1";
      hostEl.style.minHeight = "0";
      hostEl.style.minWidth = "0";
      hostEl.style.flexDirection = "column";
      hostEl.style.width = "";
    } else {
      hostEl.style.display = "block";
      hostEl.style.width = "100%";
      hostEl.style.minHeight = "100%";
      hostEl.style.flex = "";
      hostEl.style.minWidth = "";
      hostEl.style.flexDirection = "";
    }
  }
}

function captureDragPaneSnapshots(container: HTMLElement | null): DragPaneSnapshot[] {
  if (!container) return [];
  const out: DragPaneSnapshot[] = [];
  const panesEls = container.querySelectorAll<HTMLElement>(".pane:not(.single)");
  for (const el of panesEls) {
    const id = el.dataset.pane;
    if (!id || el.getAttribute("aria-hidden") === "true" || el.style.display === "none") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const stripEl = el.querySelector<HTMLElement>(".tabs .strip");
    const stripRect = stripEl ? stripEl.getBoundingClientRect() : null;
    out.push({
      id,
      empty: el.hasAttribute("data-empty"),
      rect,
      stripEl,
      stripRect: stripRect && stripRect.width > 0 && stripRect.height > 0 ? stripRect : null,
    });
  }
  return out;
}

function resolveDropDirForRect(
  paneId: string,
  empty: boolean,
  r: DOMRect,
  x: number,
  y: number,
  splitCap: StageSplitCapability,
): Hint {
  if (empty) return { pane: paneId, dir: "center" };
  if (splitCap.mode === "single") return { pane: paneId, dir: "center" };
  const fx = r.width > 0 ? (x - r.left) / r.width : 0.5;
  const fy = r.height > 0 ? (y - r.top) / r.height : 0.5;
  if (splitCap.mode === "mobile-pair") {
    if (splitCap.allowCol && !splitCap.allowRow) {
      const dir = fy < 0.35 ? "up" : fy > 0.65 ? "down" : "center";
      return { pane: paneId, dir };
    }
    if (splitCap.allowRow && !splitCap.allowCol) {
      const dir = fx < 0.35 ? "left" : fx > 0.65 ? "right" : "center";
      return { pane: paneId, dir };
    }
    const dir = fx < 0.28 ? "left" : fx > 0.72 ? "right" : fy < 0.28 ? "up" : fy > 0.72 ? "down" : "center";
    return { pane: paneId, dir };
  }
  const dir = fx < 0.24 ? "left" : fx > 0.76 ? "right" : fy > 0.76 ? "down" : fy < 0.24 && fy > 0.08 ? "up" : "center";
  return { pane: paneId, dir };
}

function resolveDropFromSnapshot(
  snapshots: readonly DragPaneSnapshot[],
  x: number,
  y: number,
  splitCap: StageSplitCapability,
): { hint: Hint | null; strip: HTMLElement | null } {
  if (!snapshots.length) return { hint: null, strip: null };
  let hit: DragPaneSnapshot | null = null;
  for (const snap of snapshots) {
    const r = snap.rect;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      hit = snap;
      break;
    }
  }
  if (!hit) return { hint: null, strip: null };
  if (splitCap.mode === "full" && !hit.empty && hit.stripEl && hit.stripRect) {
    const sr = hit.stripRect;
    if (x >= sr.left && x <= sr.right && y >= sr.top && y <= sr.bottom) {
      const insertion = tabInsertionAt(hit.stripEl, x, y);
      if (insertion) {
        return { hint: { pane: hit.id, dir: "center", ...insertion }, strip: hit.stripEl };
      }
    }
  }
  return { hint: resolveDropDirForRect(hit.id, hit.empty, hit.rect, x, y, splitCap), strip: null };
}

const MAX_KEEP_ALIVE_TABS = 3;
const MAX_KEEP_ALIVE_BROWSERS = 6;
const KEEP_ALIVE_PREFIXES = [
  "agent:",
  "new:",
  "companion-talk:",
  "companion-matters:",
  "companion-triggers:",
  "companion-memory:",
  "companion-settings:",
  "companion-studio:",
  "companion-turn:",
  "file:",
  "diff:",
  "wtdiff:",
  "term:",
  "computer:",
  "plans:",
  "schedule:",
  "run:",
  "context:",
  "graph:",
  "project:",
];
const TAB_TOUCH_ARM_MS = 45;
const TAB_TOUCH_DRAG_PX = 4;
// CodeMirror fills the pane. Its editable surface is a split target, unlike
// a composer (which accepts references) or a standalone text field.
const TAB_DROP_INPUT = "textarea, input, [contenteditable=true]:not(.cm-content), .composer";
const EMPTY_VISIBLE_IDS: ReadonlySet<string> = new Set();

function isKeepAlivePoolTab(key: string): boolean {
  return KEEP_ALIVE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function sameHint(a: Hint | null, b: Hint | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.pane === b.pane &&
    a.dir === b.dir &&
    a.at === b.at &&
    a.before === b.before &&
    a.caretX === b.caretX &&
    a.caretY === b.caretY
  );
}

function sameGhostMeta(a: GhostMeta | null, b: GhostMeta | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.title === b.title && a.below === b.below;
}

const ZONE_BOX: Record<"center" | Side, [number, number, number, number]> = {
  left: [0, 0, 0.5, 1],
  right: [0.5, 0, 0.5, 1],
  down: [0, 0.5, 1, 0.5],
  up: [0, 0, 1, 0.5],
  center: [0, 0, 1, 1],
};

function findVisiblePaneAt(
  target: Element | null,
  x: number,
  y: number,
  container?: HTMLElement | null,
): HTMLElement | null {
  const direct = target?.closest?.<HTMLElement>(".stage .pane:not(.single)");
  if (direct?.dataset.pane && direct.getAttribute("aria-hidden") !== "true") return direct;
  if (!container) return null;
  const candidates = [...container.querySelectorAll<HTMLElement>(".pane:not(.single)")].filter(
    (el) => el.dataset.pane && el.getAttribute("aria-hidden") !== "true" && el.style.display !== "none",
  );
  if (!candidates.length) return null;
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) {
      return el;
    }
  }
  const hostRect = container.getBoundingClientRect();
  if (
    hostRect.width > 0 &&
    hostRect.height > 0 &&
    x >= hostRect.left &&
    x <= hostRect.right &&
    y >= hostRect.top &&
    y <= hostRect.bottom
  ) {
    let best: HTMLElement | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const d = Math.hypot(x - cx, y - cy);
      if (d < bestDist) {
        bestDist = d;
        best = el;
      }
    }
    return best;
  }
  return candidates.length === 1 && hostRect.width === 0 && hostRect.height === 0 ? (candidates[0] ?? null) : null;
}

function resolveDrop(
  target: Element | null,
  x: number,
  y: number,
  splitCap: StageSplitCapability,
  container?: HTMLElement | null,
): Hint | null {
  const pane = findVisiblePaneAt(target, x, y, container);
  if (!pane?.dataset.pane) return null;
  if (pane.hasAttribute("data-empty")) return { pane: pane.dataset.pane, dir: "center" };
  if (splitCap.mode === "full") {
    const strip = target?.closest(".tabs")?.querySelector<HTMLElement>(".strip");
    const insertion = strip && tabInsertionAt(strip, x, y);
    if (insertion) return { pane: pane.dataset.pane, dir: "center", ...insertion };
  }
  const r = pane.getBoundingClientRect();
  return resolveDropDirForRect(pane.dataset.pane, false, r, x, y, splitCap);
}

function splitRatioVar(splitId: string): string {
  return `--sr-${splitId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}

function collectColSplitPaneIds(node: LayoutNode, inCol: boolean, out: Set<string>): void {
  if (node.kind === "pane") {
    if (inCol) out.add(node.id);
    return;
  }
  const nextInCol = inCol || node.dir === "col";
  collectColSplitPaneIds(node.a, nextInCol, out);
  collectColSplitPaneIds(node.b, nextInCol, out);
}

function findSplitRatio(node: LayoutNode, splitId: string): number | null {
  if (node.kind === "pane") return null;
  if (node.id === splitId) return node.ratio;
  return findSplitRatio(node.a, splitId) ?? findSplitRatio(node.b, splitId);
}

interface CssRectExpr {
  left: string;
  top: string;
  width: string;
  height: string;
}

function toCssLength(expr: string): string {
  return expr === "0px" || expr === "100%" ? expr : `calc(${expr})`;
}

function addCssExpr(base: string, delta: string): string {
  return base === "0px" ? `(${delta})` : `(${base} + ${delta})`;
}

function computeTreeRects(node: LayoutNode, box: CssRectExpr, out: Map<string, CssRectExpr>): void {
  if (node.kind === "pane") {
    out.set(node.id, {
      left: toCssLength(box.left),
      top: toCssLength(box.top),
      width: toCssLength(box.width),
      height: toCssLength(box.height),
    });
    return;
  }
  const dir = node.dir;
  const r = `var(${splitRatioVar(node.id)}, ${node.ratio})`;
  const gap = "var(--pane-gap, 6px)";
  if (dir === "row") {
    const avail = `(${box.width} - ${gap})`;
    const sizeA = `(${avail} * ${r})`;
    const sizeB = `(${avail} * (1 - ${r}))`;
    const startB = addCssExpr(box.left, `${avail} * ${r} + ${gap}`);
    computeTreeRects(node.a, { left: box.left, top: box.top, width: sizeA, height: box.height }, out);
    computeTreeRects(node.b, { left: startB, top: box.top, width: sizeB, height: box.height }, out);
  } else {
    const avail = `(${box.height} - ${gap})`;
    const sizeA = `(${avail} * ${r})`;
    const sizeB = `(${avail} * (1 - ${r}))`;
    const startB = addCssExpr(box.top, `${avail} * ${r} + ${gap}`);
    computeTreeRects(node.a, { left: box.left, top: box.top, width: box.width, height: sizeA }, out);
    computeTreeRects(node.b, { left: box.left, top: startB, width: box.width, height: sizeB }, out);
  }
}

interface FlatPaneSlotAssignment {
  paneToSlot: Map<string, string>;
  slotToPane: Map<string, string>;
  slotOrder: string[];
}

interface MovedBrowserEdge {
  fromPaneId: string;
  toPaneId: string;
  isActive: boolean;
}

function resolveFlatPaneSlots(
  allPanes: readonly PaneNode[],
  prev: { paneToSlot: ReadonlyMap<string, string>; slotOrder: readonly string[] },
  samePaneBrowserPanes: ReadonlySet<string>,
  movedBrowserEdges: readonly MovedBrowserEdge[],
  allocSlotId: () => string,
): FlatPaneSlotAssignment {
  const paneToSlot = new Map<string, string>();
  const slotToPane = new Map<string, string>();
  const claimedSlots = new Set<string>();
  const currentPaneIds = new Set(allPanes.map((p) => p.id));

  const assign = (paneId: string, slotId: string) => {
    paneToSlot.set(paneId, slotId);
    slotToPane.set(slotId, paneId);
    claimedSlots.add(slotId);
  };

  // Priority 1: keep panes that retained at least one mounted browser tab on their exact slot.
  for (const pane of allPanes) {
    if (!samePaneBrowserPanes.has(pane.id)) continue;
    const prevSlot = prev.paneToSlot.get(pane.id);
    if (prevSlot && !claimedSlots.has(prevSlot)) assign(pane.id, prevSlot);
  }

  // Priority 2: when a mounted browser tab moves across panes (drag-to-split, move, or merge)
  // and its source pane did not retain another mounted browser tab, let the destination pane
  // inherit the source pane's DOM slot. Native guests have their own stationary layer.
  const prioritizedEdges = [...movedBrowserEdges].sort((a, b) => Number(b.isActive) - Number(a.isActive));
  for (const edge of prioritizedEdges) {
    if (!currentPaneIds.has(edge.toPaneId) || paneToSlot.has(edge.toPaneId)) continue;
    if (samePaneBrowserPanes.has(edge.fromPaneId)) continue;
    const donorSlot = prev.paneToSlot.get(edge.fromPaneId);
    if (donorSlot && !claimedSlots.has(donorSlot)) assign(edge.toPaneId, donorSlot);
  }

  // Priority 3: keep remaining panes on their existing slots when unclaimed.
  for (const pane of allPanes) {
    if (paneToSlot.has(pane.id)) continue;
    const prevSlot = prev.paneToSlot.get(pane.id);
    if (prevSlot && !claimedSlots.has(prevSlot)) assign(pane.id, prevSlot);
  }

  // Priority 4: allocate fresh slots for newly created panes (or panes whose slot was inherited).
  const newSlotIds: string[] = [];
  for (const pane of allPanes) {
    if (paneToSlot.has(pane.id)) continue;
    const slotId = allocSlotId();
    assign(pane.id, slotId);
    newSlotIds.push(slotId);
  }

  // Preserve surviving slot order strictly so React never calls insertBefore/moveBefore on any
  // surviving `.pane-host` subtree during split open, split close, left/up split, or swap.
  const slotOrder: string[] = [];
  const seenOrder = new Set<string>();
  for (const slotId of prev.slotOrder) {
    if (slotToPane.has(slotId)) {
      slotOrder.push(slotId);
      seenOrder.add(slotId);
    }
  }
  for (const slotId of newSlotIds) {
    if (!seenOrder.has(slotId)) {
      slotOrder.push(slotId);
      seenOrder.add(slotId);
    }
  }
  return { paneToSlot, slotToPane, slotOrder };
}

function zoneTextForDir(t: ReturnType<typeof useT>, dir: "center" | Side, movingExisting: boolean): string {
  if (dir === "left") return t("shell.dropLeft");
  if (dir === "right") return t("shell.dropRight");
  if (dir === "down") return t("shell.dropDown");
  if (dir === "up") return t("shell.dropUp");
  return movingExisting ? t("shell.dropMove") : t("shell.dropOpen");
}

export const Stage = memo(function Stage({
  dest,
  scope: pinnedScope,
  hidden = false,
}: {
  dest: DestDef;
  scope?: string;
  hidden?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const activeScope = useUi((s) => api.scope(s));
  const scope = pinnedScope ?? activeScope;
  const browserLanding = useUi((state) => (!hidden && dest.id === "workbench" ? state.browserLanding : null));
  const stored = useUi((s) => s.groups[scope]);
  const ws = useUi((s) => s.ws);
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const cssZoom = useCssZoom();
  const splitCap = useStageSplitCapability();
  const splitCapRef = useRef(splitCap);
  splitCapRef.current = splitCap;
  const grpRef = useRef<HTMLDivElement>(null);
  const paneRectsRef = useRef<Map<string, PaneRectSnap>>(new Map());
  const prevTopoRef = useRef<string | null>(null);
  const [paneHosts] = useState(() => new Map<string, HTMLElement>());
  const paneMruRef = useRef<Map<string, PaneMruState>>(new Map());
  const tabInstancesRef = useRef<Map<string, TabInstanceEntry>>(new Map());
  const tabInstanceSeqRef = useRef(0);
  const committedTabPanesRef = useRef<Map<string, string>>(new Map());
  const flatPanesRef = useRef<boolean | null>(null);
  if (flatPanesRef.current === null) {
    flatPanesRef.current = Boolean(api.platform.browser?.nativeWebview) || (!env.touchClient && !env.keyboardAware);
  }
  const flatPanes = flatPanesRef.current;
  const flatSlotSeqRef = useRef(0);
  const committedFlatSlotsRef = useRef<{ paneToSlot: Map<string, string>; slotOrder: string[] }>({
    paneToSlot: new Map(),
    slotOrder: [],
  });
  const pendingFlatSlotsRef = useRef<{ sig: string; assignment: FlatPaneSlotAssignment } | null>(null);
  const nextFlatSlotsRef = useRef<FlatPaneSlotAssignment | null>(null);
  const nextTabPanesRef = useRef<Map<string, string>>(new Map());
  const activeTabHostSetRef = useRef<Set<HTMLDivElement>>(new Set());
  const committedTabHostsRef = useRef<Set<HTMLDivElement>>(new Set());
  const paneSlotsByPaneRef = useRef<Map<string, readonly HTMLDivElement[]>>(new Map());
  const paneHostVersionRef = useRef(0);
  const scopeWs = scope.startsWith("workbench@")
    ? scope.slice("workbench@".length) === "-"
      ? null
      : scope.slice("workbench@".length)
    : scope.startsWith("companion@")
      ? scope.slice("companion@".length) === "-"
        ? null
        : scope.slice("companion@".length)
      : ws;
  const group: Group =
    browserLanding?.group ?? stored ?? createGroup(dest.tabs?.seed(api.host.getState(), scopeWs) ?? []);
  const mobile = tier === "mobile";
  const [bounds, setBounds] = useState({ w: 0, h: 0 });
  const splitVisible = !hidden && !mobile && group.root.kind === "split";
  const recentFocus = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    if (!splitVisible || !grpRef.current) return;
    const elem = grpRef.current;
    const measure = () => {
      if (isShellResizing()) return;
      const w = elem.clientWidth,
        h = elem.clientHeight;
      if (w && h) setBounds((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(elem);
    const stop = subscribeShellResizing((busy) => {
      if (!busy) measure();
    });
    return () => {
      observer.disconnect();
      stop();
    };
  }, [splitVisible]);
  useLayoutEffect(() => {
    const remember = (node: LayoutNode): boolean => {
      if (node.kind === "pane") return node.id === group.focus;
      if (!remember(node.a) && !remember(node.b)) return false;
      recentFocus.current.set(node.id, group.focus);
      return true;
    };
    remember(group.root);
  }, [group.focus, group.root]);
  const fitted = fitStage(group, mobile ? 0 : bounds.w, bounds.h, recentFocus.current);
  const tucked = new Set([...fitted.folded.values()].flat().map((p) => p.id));
  const mobilePairView = !dest.Single && mobile ? resolveMobileSplitPair(group) : null;
  const mobilePair = Boolean(mobile && splitCap.mode === "mobile-pair" && mobilePairView?.kind === "pair");
  const mobileSplitDir: "row" | "col" =
    mobilePair && mobilePairView?.kind === "pair"
      ? !splitCap.allowRow
        ? "col"
        : !splitCap.allowCol
          ? "row"
          : mobilePairView.dir
      : "col";
  // Subscribe to keyboard visibility strictly when a stacked mobile 2-pane split can auto-fold,
  // keeping single-pane mobile & tablet stages completely free of keyboard-driven React re-renders.
  const kbVisible = useKeyboardValue(
    env.keyboardAware && mobilePair && mobileSplitDir === "col",
    cssZoom,
    keyboardVisible,
  );
  const topoSig = layoutTopologySignature(group.root);
  const singlePaneId = group.root.kind === "pane" ? group.root.id : null;
  useLayoutEffect(() => {
    const ids = new Set(panes(group.root).map((pane) => pane.id));
    for (const [id, host] of paneHosts) {
      if (!ids.has(id)) {
        host.remove();
        paneHosts.delete(id);
      }
    }
    for (const id of paneMruRef.current.keys()) {
      if (!ids.has(id)) {
        paneMruRef.current.delete(id);
        paneSlotsByPaneRef.current.delete(id);
      }
    }
    const activeHosts = activeTabHostSetRef.current;
    const committedHosts = committedTabHostsRef.current;
    for (const hostEl of activeHosts) committedHosts.add(hostEl);
    for (const hostEl of committedHosts) {
      if (!activeHosts.has(hostEl)) {
        hostEl.remove();
        committedHosts.delete(hostEl);
      }
    }
    // Defensive hygiene: ensure no temporarily parked tab host remains directly under `.grp`.
    const grpEl = grpRef.current;
    if (grpEl) {
      for (const hostEl of activeHosts) {
        if (hostEl.parentElement === grpEl) hostEl.remove();
      }
    }
  }, [group.root, paneHosts]);

  // Commit mounted tab->pane ownership and flat pane-slot order strictly on commit (StrictMode-safe).
  useLayoutEffect(() => {
    committedTabPanesRef.current = new Map(nextTabPanesRef.current);
    const flatAssignment = nextFlatSlotsRef.current;
    if (flatAssignment) {
      committedFlatSlotsRef.current = {
        paneToSlot: new Map(flatAssignment.paneToSlot),
        slotOrder: [...flatAssignment.slotOrder],
      };
      pendingFlatSlotsRef.current = null;
    }
  });

  // Synchronously run GPU-composited split open / close / swap choreography before paint,
  // preserving synchronous DOM invariants while avoiding forced synchronous layout on cold mount or unhide.
  useLayoutEffect(() => {
    const grpEl = grpRef.current;
    if (!grpEl || hidden || dest.Single) {
      prevTopoRef.current = null;
      paneRectsRef.current = new Map();
      return;
    }
    if (prevTopoRef.current === null) {
      prevTopoRef.current = topoSig;
      if (typeof requestAnimationFrame === "function") {
        const rafId = requestAnimationFrame(() => {
          if (grpRef.current && !isShellResizing()) {
            paneRectsRef.current = capturePaneRects(grpRef.current);
          }
        });
        return () => cancelAnimationFrame(rafId);
      }
      paneRectsRef.current = capturePaneRects(grpEl);
      return;
    }
    const nextRects =
      (singlePaneId ? mergedPaneRect(paneRectsRef.current, singlePaneId) : undefined) ?? capturePaneRects(grpEl);
    if (prevTopoRef.current !== topoSig) {
      animateStageLayoutChange(grpEl, paneRectsRef.current, nextRects);
    }
    prevTopoRef.current = topoSig;
    paneRectsRef.current = nextRects;
  }, [dest.Single, hidden, topoSig, singlePaneId]);

  // Keep cached pane rects accurate after window/sidebar/divider resizes settle (zero hot-path layout reads).
  useEffect(() => {
    const grpEl = grpRef.current;
    if (!grpEl || hidden || dest.Single || typeof ResizeObserver === "undefined") return;
    let pendingMeasure = false;
    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (isShellResizing()) {
        pendingMeasure = true;
        return;
      }
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (grpRef.current) paneRectsRef.current = capturePaneRects(grpRef.current);
      });
    };
    const ro = new ResizeObserver(scheduleMeasure);
    ro.observe(grpEl);
    const stopResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingMeasure) {
        pendingMeasure = false;
        scheduleMeasure();
      }
    });
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
      stopResize();
    };
  }, [dest.Single, hidden]);
  const [hint, setHintState] = useState<Hint | null>(null);
  const hintRef = useRef<Hint | null>(null);
  const setHint = useCallback((h: Hint | null) => {
    if (sameHint(hintRef.current, h)) return;
    hintRef.current = h;
    setHintState(h);
  }, []);
  const [ghostMeta, setGhostMetaState] = useState<GhostMeta | null>(null);
  const ghostMetaRef = useRef<GhostMeta | null>(null);
  const ghostElRef = useRef<HTMLDivElement>(null);
  const ghostPosRef = useRef<{ x: number; y: number; below: boolean }>({ x: 0, y: 0, below: false });
  const setGhostMeta = useCallback((g: GhostMeta | null) => {
    if (sameGhostMeta(ghostMetaRef.current, g)) return;
    ghostMetaRef.current = g;
    setGhostMetaState(g);
  }, []);
  const drag = useRef<{
    key: string;
    from: string | null;
    x0: number;
    y0: number;
    id: number;
    moving: boolean;
    title: string;
    sourceEl: HTMLElement | null;
    captured: boolean;
  } | null>(null);
  const dragSnapshotRef = useRef<DragPaneSnapshot[] | null>(null);
  const htmlDragSnapshotRef = useRef<DragPaneSnapshot[] | null>(null);
  const dragMoveRaf = useRef<number | null>(null);
  const dragMovePending = useRef<{ x: number; y: number } | null>(null);

  // persist the seeded group on first sight so later actions start from it
  useEffect(() => {
    if (!hidden && !stored && dest.tabs) api.updateGroup((g) => g, dest.id);
  }, [hidden, stored, dest, api]);

  // Tab contents are portals owned by Stage, so React capture on <Pane> misses
  // their events. Track the actual DOM owner before the IME folds a sibling.
  useEffect(() => {
    const root = grpRef.current;
    if (!root || hidden || dest.Single || group.root.kind !== "split") return;
    const focusOwner = (target: EventTarget | null) => {
      if (!(target instanceof Element) || target.closest('[inert], [data-act="close-group"]')) return;
      const pane = target.closest<HTMLElement>("[data-pane]");
      const id = pane?.dataset.pane;
      if (!id || pane.dataset.mobileFolded || !root.contains(pane)) return;
      const state = api.ui.getState();
      if (api.scope(state) === scope && api.group(state, dest.id).focus !== id)
        api.updateGroup((g) => focusPane(g, id), dest.id);
    };
    const enter = (e: Event) => focusOwner(e.target);
    // Guest documents blur the embedder without firing pointerdown.
    const syncEmbeddedFocus = () => {
      const active = document.activeElement;
      if (active?.matches("iframe, webview")) focusOwner(active);
    };
    root.addEventListener("pointerdown", enter, true);
    root.addEventListener("focusin", enter, true);
    window.addEventListener("blur", syncEmbeddedFocus);
    return () => {
      root.removeEventListener("pointerdown", enter, true);
      root.removeEventListener("focusin", enter, true);
      window.removeEventListener("blur", syncEmbeddedFocus);
    };
  }, [api, dest.Single, dest.id, hidden, group.root.kind, scope]);

  const land = useCallback(
    (key: string, from: string | null, h: Hint) => {
      const target: DropTarget =
        h.dir === "center" ? { pane: h.pane, dir: "center", before: h.before } : { pane: h.pane, dir: h.dir };
      const wsOfKey = !from ? dest.tabs?.wsOf?.(key, api.host.getState(), api.ui.getState()) : null;
      if (!api.host.directory && wsOfKey && wsOfKey !== api.ui.getState().ws) {
        api.openTab(key, { paneId: h.pane, ...(h.dir !== "center" ? { split: h.dir } : {}) });
        return;
      }
      let refused = false;
      api.updateGroup((g) => {
        if (splitCapRef.current.mode === "mobile-pair" && h.dir !== "center") {
          const r = splitMobileAware(g, key, h.dir, h.pane, newId, { fromId: from, keepSource: !from });
          refused = !!r.refused;
          return r.group;
        }
        const r = dropKey(g, key, from, target, newId);
        refused = !!r.refused;
        return r.group;
      }, dest.id);
      if (refused) api.overlays.toast(t("shell.keepOneTab"));
    },
    [api, dest, t],
  );

  // Register active Stage with the unified cross-surface touch drag coordinator.
  useEffect(() => {
    if (hidden || dest.Single) return;
    let scrollFrame: number | null = null;
    const stopScroll = () => {
      if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
      scrollFrame = null;
    };
    const scrollAt = (strip: HTMLElement, x: number, y: number) => {
      scrollFrame = null;
      const el = document.elementFromPoint(x, y);
      if (el?.closest(".tabs") !== strip.parentElement || !scrollTabStripAt(strip, x, y)) return;
      setHint(resolveDrop(el, x, y, splitCapRef.current, grpRef.current));
      scrollFrame = requestAnimationFrame(() => scrollAt(strip, x, y));
    };
    const unregister = registerStageDropSink({
      onMove: (x, y, payload) => {
        stopScroll();
        const el = typeof document !== "undefined" ? document.elementFromPoint(x, y) : null;
        const h = resolveDrop(el, x, y, splitCapRef.current, grpRef.current);
        setHint(h);
        if (!h) return null;
        if (payload.origin === "tab" && h.at !== undefined) {
          const strip = el?.closest(".tabs")?.querySelector<HTMLElement>(".strip");
          if (strip && (strip.scrollWidth > strip.clientWidth || strip.scrollHeight > strip.clientHeight)) {
            scrollFrame = requestAnimationFrame(() => scrollAt(strip, x, y));
          }
        }
        return { label: zoneTextForDir(t, h.dir, Boolean(payload.fromPaneId)) };
      },
      onDrop: (x, y, payload) => {
        stopScroll();
        const el = typeof document !== "undefined" ? document.elementFromPoint(x, y) : null;
        const h = resolveDrop(el, x, y, splitCapRef.current, grpRef.current);
        setHint(null);
        if (!h) return false;
        triggerHaptic(api.platform, api.ui, "medium");
        land(payload.tabKey, payload.fromPaneId ?? null, h);
        return true;
      },
      onCancel: () => {
        stopScroll();
        setHint(null);
      },
    });
    return () => {
      stopScroll();
      unregister();
    };
  }, [api.platform, api.ui, dest.Single, hidden, land, setHint, t]);

  // Shield embedded `<webview>` and `<iframe>` surfaces during HTML5 sidebar-to-stage drags too,
  // so dragging files/agents/sessions over a Browser or HTML preview pane never loses `dragover`/`drop`.
  useEffect(() => {
    if (hidden || dest.Single) return;
    const endHtmlDrag = () => {
      // The last dragover can be followed by cancellation or a workspace
      // switch without a dragleave. Other gestures share the same hint.
      if (!htmlDragSnapshotRef.current) return;
      document.documentElement.classList.remove("stage-drag-active");
      htmlDragSnapshotRef.current = null;
      setHint(null);
    };
    const onWindowDragStart = (e: DragEvent) => {
      if (!e.dataTransfer?.types?.includes(TAB_DRAG_TYPE)) return;
      htmlDragSnapshotRef.current = captureDragPaneSnapshots(grpRef.current);
      document.documentElement.classList.add("stage-drag-active");
    };
    window.addEventListener("dragstart", onWindowDragStart);
    window.addEventListener("dragend", endHtmlDrag, true);
    window.addEventListener("drop", endHtmlDrag);
    window.addEventListener("blur", endHtmlDrag);
    window.addEventListener("pointerdown", endHtmlDrag, true);
    return () => {
      endHtmlDrag();
      window.removeEventListener("dragstart", onWindowDragStart);
      window.removeEventListener("dragend", endHtmlDrag, true);
      window.removeEventListener("drop", endHtmlDrag);
      window.removeEventListener("blur", endHtmlDrag);
      window.removeEventListener("pointerdown", endHtmlDrag, true);
    };
  }, [dest.Single, hidden, setHint]);

  useEffect(() => {
    if (hidden || !api.platform.desktop?.windows || dest.Single) return;
    const receive = (event: Event) => {
      const detail = (event as CustomEvent<WindowDropEvent>).detail;
      const point = detail.point;
      const element = point ? document.elementFromPoint(point.x, point.y) : null;
      previewTabMention(element);
      if (!point) return setHint(null);
      if (element?.closest(TAB_DROP_INPUT)) return setHint(null);
      const hint = resolveDrop(element, point.x, point.y, splitCapRef.current, grpRef.current);
      setHint(hint);
      if (hint)
        detail.target =
          hint.dir === "center"
            ? { pane: hint.pane, dir: "center", before: hint.before }
            : { pane: hint.pane, dir: hint.dir };
    };
    document.addEventListener("ramulus-window-drop", receive);
    return () => {
      document.removeEventListener("ramulus-window-drop", receive);
      previewTabMention(null);
    };
  }, [api.platform.desktop?.windows, hidden, dest.Single, setHint]);

  // tabs: RAF-throttled pointer drag with imperative ghost transform & cached pane rects
  // (0 React re-renders per frame while moving, pointer capture + webview/iframe shielding)
  useEffect(() => {
    if (hidden) return;
    let suppressDragClick = false;
    const beginGesture = () => {
      suppressDragClick = false;
    };
    const cancelMoveRaf = () => {
      if (dragMoveRaf.current !== null) {
        cancelAnimationFrame(dragMoveRaf.current);
        dragMoveRaf.current = null;
      }
      dragMovePending.current = null;
    };
    const releaseDragCapture = (d: NonNullable<typeof drag.current>) => {
      if (!d.captured || !d.sourceEl) return;
      d.captured = false;
      try {
        if (d.sourceEl.hasPointerCapture?.(d.id)) d.sourceEl.releasePointerCapture(d.id);
      } catch {
        // Ignore capture release errors on detached elements
      }
    };
    const resolveDragPos = (
      el: Element | null,
      x: number,
      y: number,
    ): { hint: Hint | null; strip: HTMLElement | null } => {
      const snaps = dragSnapshotRef.current;
      if (snaps && snaps.length > 0) {
        return resolveDropFromSnapshot(snaps, x, y, splitCapRef.current);
      }
      const strip = el?.closest<HTMLElement>(".tabs .strip") ?? null;
      return { hint: resolveDrop(el, x, y, splitCapRef.current, grpRef.current), strip };
    };
    const applyGhostTransform = (x: number, y: number, below: boolean) => {
      ghostPosRef.current = { x, y, below };
      const ghostEl = ghostElRef.current;
      if (ghostEl) {
        ghostEl.style.transform = `translate3d(${x - 30}px, ${y - 14 + (below ? 26 : 0)}px, 0) scale(1.03)`;
      }
    };
    const windows = api.platform.desktop?.windows;
    const outside = (event: PointerEvent) =>
      event.clientX < 0 ||
      event.clientY < 0 ||
      event.clientX >= window.innerWidth ||
      event.clientY >= window.innerHeight;
    let onDesktop = false;
    const finishPointerDrag = (d: NonNullable<typeof drag.current>, cancel: boolean, release?: PointerEvent) => {
      // A queued move (or the last painted hint) can still point at an edge
      // when the pointer has already reached the center of the other pane.
      const pos = release ? { x: release.clientX, y: release.clientY } : dragMovePending.current;
      cancelMoveRaf();
      releaseDragCapture(d);
      drag.current = null;
      // Hit-test while embedded views are still shielded, before changing
      // the root drag styles would force a document-wide style update.
      const hit = d.moving && !cancel ? pos : null;
      const element = hit ? document.elementFromPoint(hit.x, hit.y) : null;
      const input = element?.closest(TAB_DROP_INPUT);
      const h = hit && !input ? resolveDragPos(element, hit.x, hit.y).hint : hintRef.current;
      document.documentElement.classList.remove("tab-dragging");
      setGhostMeta(null);
      if (d.moving) previewTabMention(null);
      dragSnapshotRef.current = null;
      setHint(null);
      if (onDesktop) void windows?.send({ type: "hover" });
      onDesktop = false;
      if (d.moving && !cancel && d.from && windows && release && outside(release)) {
        moveView(api, {
          ...(release.shiftKey ? {} : { key: d.key }),
          pane: d.from,
          point: { x: release.screenX, y: release.screenY },
        });
      } else if (d.moving && !cancel) {
        if (input) {
          if (release && !release.shiftKey) dropTabMention(element, d.key, api.host.getState());
        } else if (h) land(d.key, d.from, h);
      }
      suppressDragClick = d.moving && !cancel;
    };
    const flushMove = () => {
      dragMoveRaf.current = null;
      const d = drag.current;
      const pos = dragMovePending.current;
      dragMovePending.current = null;
      if (!d || !pos) return;
      const element = document.elementFromPoint(pos.x, pos.y);
      previewTabMention(element);
      const { hint: h, strip } = element?.closest(TAB_DROP_INPUT)
        ? { hint: null, strip: null }
        : resolveDragPos(element, pos.x, pos.y);
      if (strip && scrollTabStripAt(strip, pos.x, pos.y)) {
        dragMovePending.current = pos;
        dragMoveRaf.current = requestAnimationFrame(flushMove);
      }
      setHint(h);
      const z = getActiveCssZoom();
      const gx = Math.round(pos.x / z);
      const gy = Math.round(pos.y / z);
      const below = h?.at !== undefined;
      applyGhostTransform(gx, gy, below);
      setGhostMeta({ title: d.title, below });
    };
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.id) return;
      if (e.isTrusted && e.pointerType === "mouse" && e.buttons === 0) {
        finishPointerDrag(d, false);
        return;
      }
      if (!d.moving) {
        if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) < 4) return;
        d.moving = true;
        dragSnapshotRef.current = captureDragPaneSnapshots(grpRef.current);
        document.documentElement.classList.add("tab-dragging");
        if (d.sourceEl && !d.captured) {
          try {
            d.sourceEl.setPointerCapture?.(d.id);
            d.captured = true;
          } catch {
            // Synthetic pointer events in tests may not support capture
          }
        }
        const z = getActiveCssZoom();
        applyGhostTransform(Math.round(e.clientX / z), Math.round(e.clientY / z), false);
      }
      if (windows && (onDesktop || outside(e))) {
        onDesktop = outside(e);
        void windows.send({ type: "hover", ...(onDesktop ? { point: { x: e.screenX, y: e.screenY } } : {}) });
      }
      dragMovePending.current = { x: e.clientX, y: e.clientY };
      if (dragMoveRaf.current === null) {
        dragMoveRaf.current = requestAnimationFrame(flushMove);
      }
    };
    const onUp = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.id) return;
      finishPointerDrag(d, false, e);
    };
    const onCancel = (e: PointerEvent) => {
      const d = drag.current;
      if (!d || e.pointerId !== d.id) return;
      finishPointerDrag(d, true);
    };
    const onWindowBlur = () => {
      const d = drag.current;
      if (d) finishPointerDrag(d, true);
    };
    const onVisibilityChange = () => {
      const d = drag.current;
      if (document.hidden && d) finishPointerDrag(d, true);
    };
    const onKey = (e: KeyboardEvent) => {
      const d = drag.current;
      if (e.key === "Escape" && d?.moving) {
        finishPointerDrag(d, true);
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onClick = (e: MouseEvent) => {
      if (suppressDragClick && e.detail > 0) {
        suppressDragClick = false;
        e.stopPropagation();
        e.preventDefault();
      }
    };
    addEventListener("pointerdown", beginGesture, true);
    addEventListener("pointermove", move, true);
    addEventListener("pointerup", onUp, true);
    addEventListener("pointercancel", onCancel, true);
    addEventListener("blur", onWindowBlur);
    document.addEventListener("visibilitychange", onVisibilityChange);
    addEventListener("keydown", onKey, true);
    addEventListener("click", onClick, true);
    return () => {
      // A hidden Stage stays mounted. Clear its ghost and drop target too.
      if (drag.current) finishPointerDrag(drag.current, true);
      removeEventListener("pointerdown", beginGesture, true);
      removeEventListener("pointermove", move, true);
      removeEventListener("pointerup", onUp, true);
      removeEventListener("pointercancel", onCancel, true);
      removeEventListener("blur", onWindowBlur);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      removeEventListener("keydown", onKey, true);
      removeEventListener("click", onClick, true);
    };
  }, [api, hidden, land, setGhostMeta, setHint]);

  const startTabDrag = useCallback((e: RPointerEvent, key: string, pane: string, title: string) => {
    if (e.button !== 0 || e.pointerType === "touch" || e.pointerType === "pen" || (e.target as Element).closest(".x")) {
      return;
    }
    drag.current = {
      key,
      from: pane,
      x0: e.clientX,
      y0: e.clientY,
      id: e.pointerId,
      moving: false,
      title,
      sourceEl: e.currentTarget instanceof HTMLElement ? e.currentTarget : null,
      captured: false,
    };
  }, []);

  const activeEntries: ActiveTabRenderEntry[] = [];
  // Commit the whole switch after outgoing readers have saved their position
  // and before any incoming layout effect. Never expose two flex children or
  // hide the current tab during an interrupted render.
  useInsertionEffect(() => {
    for (const { hostEl, tabKey, instanceId, paneId, isActive, isFlex } of activeEntries) {
      const previousPane = committedTabPanesRef.current.get(instanceId);
      if (isActive) {
        if (hostEl.dataset.merged !== undefined) delete hostEl.dataset.merged;
      } else if (previousPane && previousPane !== paneId) hostEl.dataset.merged = "";
      applyTabHostAttrs(hostEl, tabKey, isActive, isFlex);
    }
  });

  if (dest.Single) {
    const Single = dest.Single;
    return (
      <div className="grp">
        <section className="pane single" data-focus="true">
          <div className="pane-body">
            <TabVisibilityContext.Provider value={hidden}>
              <ErrorBoundary label={t("error.surface")} retry={t("common.retry")}>
                <Single />
              </ErrorBoundary>
            </TabVisibilityContext.Provider>
          </div>
        </section>
      </div>
    );
  }

  const allPanes = panes(group.root);
  const focused = allPanes.find((p) => p.id === group.focus) ?? allPanes[0];
  const focusedId = focused?.id ?? group.focus;
  const mobileKbFolded = mobilePair && mobileSplitDir === "col" && kbVisible;
  const mobileVisibleIds = !mobile
    ? EMPTY_VISIBLE_IDS
    : mobilePair && mobilePairView?.kind === "pair"
      ? new Set([mobilePairView.first.id, mobilePairView.second.id])
      : new Set([focusedId]);
  const mobilePairSplitId = mobilePair && mobilePairView?.kind === "pair" ? mobilePairView.splitId : null;
  const multi = (!mobile && allPanes.length > 1) || mobilePair;
  const tabsDef = dest.tabs;
  const Render = tabsDef?.Render;

  // Stage-level persistent tab host pool:
  // Match portals across panes before attaching their hosts. Native browser hosts stay
  // in the flat layer because even a state-preserving DOM move recreates an Electron guest.
  const desiredTabs: Array<{
    paneId: string;
    tabKey: string;
    isActive: boolean;
    tabHidden: boolean;
    isFlex: boolean;
    hasSwitched: boolean;
    replacedFrom: string | null;
    replacedTo: string | null;
  }> = [];
  const replacedToByPane = new Map<string, string | null>();
  const poolLimit = tier === "mobile" ? 2 : MAX_KEEP_ALIVE_TABS;
  const maxBrowsers = tier === "mobile" ? 3 : MAX_KEEP_ALIVE_BROWSERS;

  // A collapsed pane's active and recently visited tabs are still open. Carry their
  // order into the receiving pool before matching instances, without mounting cold tabs.
  const retiring = [...paneMruRef.current].filter(([id]) => !allPanes.some((pane) => pane.id === id));
  for (const pane of allPanes) {
    const key = pane.tabs[pane.act];
    const mobileHidden = mobile ? !mobileVisibleIds.has(pane.id) : tucked.has(pane.id);
    const mobileFolded = mobileKbFolded && !mobileHidden && pane.id !== focusedId;
    const paneHidden = hidden || mobileHidden || mobileFolded;
    let mru = paneMruRef.current.get(pane.id);
    if (!mru) {
      mru = { pool: [], browsers: [], prevTabs: pane.tabs, initialKey: key, hasSwitched: false };
      paneMruRef.current.set(pane.id, mru);
    }
    const openSet = new Set(pane.tabs);
    const prevTabs = mru.prevTabs;
    let replacedFrom: string | null = null;
    let replacedTo: string | null = null;
    if (tabsDef?.slotFamily && prevTabs.length === pane.tabs.length) {
      let diffCount = 0;
      let diffIdx = -1;
      for (let i = 0; i < pane.tabs.length; i++) {
        if (prevTabs[i] !== pane.tabs[i]) {
          diffCount++;
          diffIdx = i;
          if (diffCount > 1) break;
        }
      }
      if (diffCount === 1 && diffIdx >= 0) {
        const fromKey = prevTabs[diffIdx];
        const toKey = pane.tabs[diffIdx];
        if (fromKey && toKey && !prevTabs.includes(toKey) && !openSet.has(fromKey)) {
          const famFrom = tabsDef.slotFamily(fromKey);
          if (famFrom && famFrom === tabsDef.slotFamily(toKey)) {
            replacedFrom = fromKey;
            replacedTo = toKey;
          }
        }
      }
    }
    if (replacedFrom && replacedTo) {
      const mruIdx = mru.pool.indexOf(replacedFrom);
      if (mruIdx !== -1) mru.pool[mruIdx] = replacedTo;
    }
    replacedToByPane.set(pane.id, replacedTo);
    mru.prevTabs = pane.tabs;

    const nextMru = mru.pool.filter((k) => openSet.has(k) && isKeepAlivePoolTab(k));
    const nextBrowserMru = mru.browsers.filter((k) => openSet.has(k) && k.startsWith("browser:"));
    for (const [, previous] of retiring) {
      for (const [pool, incoming] of [
        [nextMru, previous.pool],
        [nextBrowserMru, previous.browsers],
      ] as const) {
        const moved = incoming.filter((tab) => openSet.has(tab) && !pool.includes(tab));
        // Retain the other side's most recent surface even when our own pool is full.
        const recent = moved.shift();
        if (recent) pool.unshift(recent);
        pool.push(...moved);
      }
    }
    if (key && isKeepAlivePoolTab(key)) {
      const idx = nextMru.indexOf(key);
      if (idx !== -1) nextMru.splice(idx, 1);
      nextMru.unshift(key);
    }
    const maxKeep = key && isKeepAlivePoolTab(key) ? poolLimit + 1 : poolLimit;
    if (nextMru.length > maxKeep) nextMru.length = maxKeep;
    mru.pool = nextMru;

    if (browserLanding) {
      for (const tab of pane.tabs)
        if (browserLanding.tabs[tab] && !nextBrowserMru.includes(tab)) nextBrowserMru.unshift(tab);
    }
    if (key && key.startsWith("browser:")) {
      const idx = nextBrowserMru.indexOf(key);
      if (idx !== -1) nextBrowserMru.splice(idx, 1);
      nextBrowserMru.unshift(key);
    }
    if (nextBrowserMru.length > maxBrowsers) nextBrowserMru.length = maxBrowsers;
    mru.browsers = nextBrowserMru;

    if (key && mru.initialKey && key !== mru.initialKey) {
      mru.hasSwitched = true;
    }

    const keepSet = new Set<string>([...nextMru, ...nextBrowserMru]);
    if (key) keepSet.add(key);
    const mountedTabs = key && Render ? pane.tabs.filter((k) => keepSet.has(k)) : [];
    for (const tabKey of mountedTabs) {
      const isActive = tabKey === key;
      desiredTabs.push({
        paneId: pane.id,
        tabKey,
        isActive,
        tabHidden: paneHidden || !isActive,
        isFlex: !!tabsDef?.bodyFlex?.(tabKey),
        hasSwitched: mru.hasSwitched,
        replacedFrom: tabKey === replacedTo ? replacedFrom : null,
        replacedTo,
      });
    }
  }

  const prevInstances = tabInstancesRef.current;
  const claimedIds = new Set<string>();
  const resolvedSlots: Array<ActiveTabRenderEntry | null> = new Array(desiredTabs.length).fill(null);
  const prevByPaneAndKey = new Map<string, TabInstanceEntry>();
  for (const inst of prevInstances.values()) {
    prevByPaneAndKey.set(`${inst.paneId}\0${inst.tabKey}`, inst);
  }

  // Pass 1: preserve exact same-pane `(paneId, tabKey)` and same-pane `slotFamily` replacements.
  for (let i = 0; i < desiredTabs.length; i++) {
    const req = desiredTabs[i];
    if (!req) continue;
    const match =
      prevByPaneAndKey.get(`${req.paneId}\0${req.tabKey}`) ??
      (req.replacedFrom ? prevByPaneAndKey.get(`${req.paneId}\0${req.replacedFrom}`) : undefined);
    if (match && !claimedIds.has(match.instanceId)) {
      claimedIds.add(match.instanceId);
      resolvedSlots[i] = {
        instanceId: match.instanceId,
        tabKey: req.tabKey,
        paneId: req.paneId,
        hostEl: match.hostEl,
        isActive: req.isActive,
        tabHidden: req.tabHidden,
        isFlex: req.isFlex,
        animateOnMount: req.hasSwitched && req.tabKey !== req.replacedTo,
      };
    }
  }

  // Pass 2: cross-pane move/split continuity — reuse unclaimed instances by `tabKey` so dragging
  // a live Browser/Terminal/Computer/Editor tab into a split never tears down its DOM or session.
  const unclaimedByKey = new Map<string, TabInstanceEntry[]>();
  for (const inst of prevInstances.values()) {
    if (claimedIds.has(inst.instanceId)) continue;
    const list = unclaimedByKey.get(inst.tabKey);
    if (list) list.push(inst);
    else unclaimedByKey.set(inst.tabKey, [inst]);
  }
  for (let i = 0; i < desiredTabs.length; i++) {
    if (resolvedSlots[i]) continue;
    const req = desiredTabs[i];
    if (!req) continue;
    const candidates = unclaimedByKey.get(req.tabKey);
    const reused = candidates?.shift();
    if (reused) {
      claimedIds.add(reused.instanceId);
      resolvedSlots[i] = {
        instanceId: reused.instanceId,
        tabKey: req.tabKey,
        paneId: req.paneId,
        hostEl: reused.hostEl,
        isActive: req.isActive,
        tabHidden: req.tabHidden,
        isFlex: req.isFlex,
        animateOnMount: false,
      };
    }
  }

  // Pass 3: allocate fresh host elements for brand-new tabs (or explicit duplicate split copies).
  const nextInstances = new Map<string, TabInstanceEntry>();
  const liveHostSet = new Set<HTMLDivElement>();
  const paneHostLists = new Map<string, HTMLDivElement[]>();
  const paneHostSigs = new Map<string, string[]>();
  const nativeBrowsers: ActiveTabRenderEntry[] = [];
  const paneBrowsers: ActiveTabRenderEntry[] = [];

  for (let i = 0; i < desiredTabs.length; i++) {
    const req = desiredTabs[i];
    if (!req) continue;
    let entry = resolvedSlots[i];
    if (!entry) {
      const instanceId = `ti${++tabInstanceSeqRef.current}`;
      const hostEl = createTabHost();
      entry = {
        instanceId,
        tabKey: req.tabKey,
        paneId: req.paneId,
        hostEl,
        isActive: req.isActive,
        tabHidden: req.tabHidden,
        isFlex: req.isFlex,
        animateOnMount: req.hasSwitched && req.tabKey !== req.replacedTo,
      };
    }
    nextInstances.set(entry.instanceId, {
      instanceId: entry.instanceId,
      tabKey: entry.tabKey,
      paneId: entry.paneId,
      hostEl: entry.hostEl,
    });
    liveHostSet.add(entry.hostEl);
    activeEntries.push(entry);
    if (flatPanes && entry.tabKey.startsWith("browser:")) {
      if (api.platform.browser?.nativeWebview) {
        nativeBrowsers.push(entry);
        continue;
      }
      paneBrowsers.push(entry);
    }
    const list = paneHostLists.get(entry.paneId);
    if (list) list.push(entry.hostEl);
    else paneHostLists.set(entry.paneId, [entry.hostEl]);
    const sig = paneHostSigs.get(entry.paneId);
    if (sig) sig.push(entry.instanceId);
    else paneHostSigs.set(entry.paneId, [entry.instanceId]);
  }

  tabInstancesRef.current = nextInstances;
  activeTabHostSetRef.current = liveHostSet;
  const nextTabPanes = new Map<string, string>();
  for (const entry of activeEntries) nextTabPanes.set(entry.instanceId, entry.paneId);
  nextTabPanesRef.current = nextTabPanes;
  for (const pane of allPanes) {
    paneSlotsByPaneRef.current.set(pane.id, paneHostLists.get(pane.id) ?? []);
  }

  const tabPortals = Render
    ? activeEntries.map((entry) =>
        createPortal(
          <TabPanelContent
            hostEl={entry.hostEl}
            tabKey={entry.tabKey}
            paneId={entry.paneId}
            isActive={entry.isActive}
            tabHidden={entry.tabHidden}
            animateOnMount={entry.animateOnMount}
            Render={Render}
            errorLabel={t("error.surface")}
            retryLabel={t("common.retry")}
          />,
          entry.hostEl,
          entry.instanceId,
        ),
      )
    : null;

  const colSplitPaneIds = new Set<string>();
  collectColSplitPaneIds(fitted.root, false, colSplitPaneIds);

  let flatSlots: FlatPaneSlotAssignment | null = null;
  let flatNormalRects: Map<string, CssRectExpr> | null = null;
  const paneById = new Map<string, PaneNode>();
  for (const pane of allPanes) paneById.set(pane.id, pane);

  if (flatPanes) {
    const committedTabs = committedTabPanesRef.current;
    const samePaneBrowserPanes = new Set<string>();
    const movedBrowserEdges: MovedBrowserEdge[] = [];
    for (const entry of paneBrowsers) {
      const prevPaneId = committedTabs.get(entry.instanceId);
      if (!prevPaneId) continue;
      if (prevPaneId === entry.paneId) {
        samePaneBrowserPanes.add(entry.paneId);
      } else {
        movedBrowserEdges.push({ fromPaneId: prevPaneId, toPaneId: entry.paneId, isActive: entry.isActive });
      }
    }
    const slotSig = `${allPanes.map((p) => p.id).join(",")}|${[...samePaneBrowserPanes].sort().join(",")}|${movedBrowserEdges
      .map((e) => `${e.fromPaneId}>${e.toPaneId}:${e.isActive ? 1 : 0}`)
      .sort()
      .join(",")}`;
    if (pendingFlatSlotsRef.current?.sig === slotSig) {
      flatSlots = pendingFlatSlotsRef.current.assignment;
    } else {
      flatSlots = resolveFlatPaneSlots(
        allPanes,
        committedFlatSlotsRef.current,
        samePaneBrowserPanes,
        movedBrowserEdges,
        () => `ps${++flatSlotSeqRef.current}`,
      );
      pendingFlatSlotsRef.current = { sig: slotSig, assignment: flatSlots };
    }
    nextFlatSlotsRef.current = flatSlots;

    const fullBox: CssRectExpr = { left: "0px", top: "0px", width: "100%", height: "100%" };
    flatNormalRects = new Map<string, CssRectExpr>();
    if (!mobile) {
      computeTreeRects(fitted.root, fullBox, flatNormalRects);
    } else if (mobilePair && mobilePairView?.kind === "pair") {
      const pairSplit: LayoutNode = {
        kind: "split",
        id: mobilePairView.splitId,
        dir: mobileSplitDir,
        ratio: findSplitRatio(group.root, mobilePairView.splitId) ?? 0.5,
        a: mobilePairView.first,
        b: mobilePairView.second,
      };
      computeTreeRects(pairSplit, fullBox, flatNormalRects);
    } else {
      for (const pane of allPanes) flatNormalRects.set(pane.id, fullBox);
    }
  } else {
    nextFlatSlotsRef.current = null;
  }

  // Keep each pane's React tree and DOM when a split changes its parent grid (touch/mobile clients).
  const paneViews = flatPanes
    ? null
    : allPanes.map((pane) => {
        let host = paneHosts.get(pane.id);
        if (!host) {
          host = document.createElement("div");
          host.className = "pane-slot";
          paneHosts.set(pane.id, host);
          paneHostVersionRef.current += 1;
        }
        const mobileHidden = mobile ? !mobileVisibleIds.has(pane.id) : tucked.has(pane.id);
        const slotsSig = paneHostSigs.get(pane.id)?.join("\0") ?? "";
        return createPortal(
          <Pane
            pane={pane}
            foldedTabs={fitted.folded.get(pane.id)}
            focused={group.focus === pane.id}
            multi={allPanes.length > 1}
            inColSplit={colSplitPaneIds.has(pane.id)}
            dest={dest}
            hint={hint?.pane === pane.id ? hint : null}
            dragging={!!ghostMeta}
            startTabDrag={startTabDrag}
            mobileHidden={mobileHidden}
            mobileFolded={mobileKbFolded && !mobileHidden && pane.id !== focusedId}
            mobileSplitId={mobilePairSplitId}
            stageHidden={hidden}
            slotsSig={slotsSig}
            replacedTo={replacedToByPane.get(pane.id) ?? null}
            paneSlotsByPaneRef={paneSlotsByPaneRef}
            activeTabHostSetRef={activeTabHostSetRef}
            stageGrpRef={grpRef}
          />,
          host,
          pane.id,
        );
      });
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: drop target for sidebar rows
    <div
      ref={grpRef}
      className="grp"
      data-multi={String(multi)}
      data-split-layout={!mobile && fitted.root.kind === "split" ? "" : undefined}
      data-flat-panes={flatPanes ? "true" : undefined}
      data-mobile-single={mobile && !mobilePair && group.root.kind === "split" ? "true" : undefined}
      data-mobile-pair={mobilePair ? mobileSplitDir : undefined}
      data-mobile-kb-folded={mobileKbFolded ? "true" : undefined}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(TAB_DRAG_TYPE)) return;
        htmlDragSnapshotRef.current ??= captureDragPaneSnapshots(grpRef.current);
        document.documentElement.classList.add("stage-drag-active");
        const snaps = htmlDragSnapshotRef.current;
        const h =
          snaps.length > 0
            ? resolveDropFromSnapshot(snaps, e.clientX, e.clientY, splitCapRef.current).hint
            : resolveDrop(e.target as Element, e.clientX, e.clientY, splitCapRef.current, grpRef.current);
        if (h) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }
        setHint(h);
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setHint(null);
      }}
      onDrop={(e) => {
        document.documentElement.classList.remove("stage-drag-active");
        const key = e.dataTransfer.getData(TAB_DRAG_TYPE);
        const snaps = htmlDragSnapshotRef.current;
        htmlDragSnapshotRef.current = null;
        const h =
          snaps && snaps.length > 0
            ? resolveDropFromSnapshot(snaps, e.clientX, e.clientY, splitCapRef.current).hint
            : resolveDrop(e.target as Element, e.clientX, e.clientY, splitCapRef.current, grpRef.current);
        setHint(null);
        if (!key || !h) return;
        e.preventDefault();
        land(key, null, h);
      }}
    >
      {flatPanes && flatSlots ? (
        <div className="grp-stage">
          <div className="grp-panes">
            {flatSlots.slotOrder.map((slotId) => {
              const paneId = flatSlots.slotToPane.get(slotId);
              const pane = paneId ? paneById.get(paneId) : undefined;
              if (!pane) return null;
              const mobileHidden = mobile ? !mobileVisibleIds.has(pane.id) : tucked.has(pane.id);
              const slotsSig = paneHostSigs.get(pane.id)?.join("\0") ?? "";
              const rect = flatNormalRects?.get(pane.id);
              // Keep geometry on the host. Inherited custom properties otherwise
              // invalidate the entire transcript when its pane changes size.
              const hostStyle: CSSProperties = { ...rect, display: mobileHidden ? "none" : undefined };
              return (
                <div key={slotId} className="pane-host" data-pane-host={pane.id} style={hostStyle}>
                  <Pane
                    pane={pane}
                    browserAnchor={nativeBrowsers.length ? `--browser-${slotId}` : undefined}
                    foldedTabs={fitted.folded.get(pane.id)}
                    focused={group.focus === pane.id}
                    multi={allPanes.length > 1}
                    inColSplit={colSplitPaneIds.has(pane.id)}
                    dest={dest}
                    hint={hint?.pane === pane.id ? hint : null}
                    dragging={!!ghostMeta}
                    startTabDrag={startTabDrag}
                    mobileHidden={mobileHidden}
                    mobileFolded={mobileKbFolded && !mobileHidden && pane.id !== focusedId}
                    mobileSplitId={mobilePairSplitId}
                    stageHidden={hidden}
                    slotsSig={slotsSig}
                    replacedTo={replacedToByPane.get(pane.id) ?? null}
                    paneSlotsByPaneRef={paneSlotsByPaneRef}
                    activeTabHostSetRef={activeTabHostSetRef}
                    stageGrpRef={grpRef}
                  />
                </div>
              );
            })}
            {/* Electron destroys a guest even on moveBefore. Keep both the parent and
                sibling order fixed and let CSS follow the current pane's content box. */}
            {nativeBrowsers
              .sort((a, b) => a.instanceId.localeCompare(b.instanceId))
              .map(({ instanceId, paneId, hostEl, isActive, tabHidden }) => (
                <div
                  key={instanceId}
                  className="pane-body flex native-browser-body"
                  data-pane={paneId}
                  data-focus={String(group.focus === paneId)}
                  inert={tabHidden}
                  style={{
                    positionAnchor: `--browser-${flatSlots.paneToSlot.get(paneId)}`,
                    visibility: isActive && !tabHidden ? undefined : "hidden",
                  }}
                  ref={(body) => {
                    if (body && hostEl.parentNode !== body) body.appendChild(hostEl);
                  }}
                />
              ))}
          </div>
          <div className="grp-layout">
            <NodeView
              node={fitted.root}
              fitted={fitted}
              paneHosts={paneHosts}
              paneHostVersion={paneHostVersionRef.current}
              flatPanes
              mobile={mobile}
              mobilePair={mobilePair}
              mobileSplitDir={mobileSplitDir}
              mobilePairSplitId={mobilePairSplitId}
              mobileVisibleIds={mobileVisibleIds}
              mobileKbFolded={mobileKbFolded}
            />
          </div>
        </div>
      ) : (
        <>
          <NodeView
            node={fitted.root}
            fitted={fitted}
            paneHosts={paneHosts}
            paneHostVersion={paneHostVersionRef.current}
            flatPanes={false}
            mobile={mobile}
            mobilePair={mobilePair}
            mobileSplitDir={mobileSplitDir}
            mobilePairSplitId={mobilePairSplitId}
            mobileVisibleIds={mobileVisibleIds}
            mobileKbFolded={mobileKbFolded}
          />
          {tucked.size ? (
            <div hidden inert>
              {allPanes
                .filter((p) => tucked.has(p.id))
                .map((p) => {
                  const host = paneHosts.get(p.id);
                  return host ? <PaneSlot key={p.id} host={host} /> : null;
                })}
            </div>
          ) : null}
          {paneViews}
        </>
      )}
      {tabPortals}
      {ghostMeta ? (
        <div
          ref={ghostElRef}
          className={`tab tab-ghost on${ghostMeta.below ? " below" : ""}`}
          aria-hidden="true"
          style={{
            transform: `translate3d(${ghostPosRef.current.x - 30}px, ${ghostPosRef.current.y - 14 + (ghostMeta.below ? 26 : 0)}px, 0) scale(1.03)`,
          }}
        >
          <span className="tt">{ghostMeta.title}</span>
        </div>
      ) : null}
    </div>
  );
});

function containsAnyPane(node: LayoutNode, ids: ReadonlySet<string>): boolean {
  if (node.kind === "pane") return ids.has(node.id);
  return containsAnyPane(node.a, ids) || containsAnyPane(node.b, ids);
}

const PaneSlot = memo(function PaneSlot({ host }: { host: HTMLElement }) {
  const attach = useCallback(
    (slot: HTMLDivElement | null) => {
      if (!slot) return;
      attachPreservingState(slot, host);
      // Park the connected subtree before React removes the old grid. A state-preserving
      // DOM move also keeps embedded browsing contexts alive on supporting platforms.
      return () => {
        const group = slot.closest<HTMLElement>(".grp");
        if (group?.isConnected && host.parentElement === slot) attachPreservingState(group, host);
      };
    },
    [host],
  );
  return (
    <div className="pane-slot" ref={attach}>
      <span className="pane-tint" aria-hidden="true" />
    </div>
  );
});

interface NodeViewProps {
  node: LayoutNode;
  fitted: ReturnType<typeof fitStage>;
  paneHosts: ReadonlyMap<string, HTMLElement>;
  paneHostVersion: number;
  flatPanes: boolean;
  mobile: boolean;
  mobilePair: boolean;
  mobileSplitDir: "row" | "col";
  mobilePairSplitId: string | null;
  mobileVisibleIds: ReadonlySet<string>;
  mobileKbFolded: boolean;
}

const SplitView = memo(function SplitView(
  p: Omit<NodeViewProps, "node"> & { node: Extract<LayoutNode, { kind: "split" }> },
) {
  const api = useShell();
  const { node, mobile, mobilePair, mobileSplitDir, mobilePairSplitId, mobileVisibleIds, mobileKbFolded } = p;
  const isActiveMobilePairSplit = mobilePair && node.id === mobilePairSplitId;
  const hasVisible = !mobile || containsAnyPane(node, mobileVisibleIds);
  const effectiveDir: "row" | "col" = isActiveMobilePairSplit ? mobileSplitDir : node.dir;

  let splitStyle: CSSProperties;
  if (!mobile) {
    splitStyle = { "--a": `${node.ratio}fr`, "--b": `${1 - node.ratio}fr` } as CSSProperties;
  } else if (!hasVisible) {
    splitStyle = { display: "none" };
  } else if (isActiveMobilePairSplit) {
    if (mobileKbFolded) {
      // Pin the folded companion restore bar to row 1 (top) so the soft keyboard at the bottom never obscures it.
      splitStyle = {
        gridTemplateColumns: "minmax(0, 1fr)",
        gridTemplateRows: "auto 0px minmax(0, 1fr)",
      };
    } else {
      splitStyle = { "--a": `${node.ratio}fr`, "--b": `${1 - node.ratio}fr` } as CSSProperties;
    }
  } else {
    splitStyle = { gridTemplateColumns: "minmax(0, 1fr)", gridTemplateRows: "minmax(0, 1fr)" };
  }

  const dividerHidden = mobile && (!isActiveMobilePairSplit || mobileKbFolded);
  const handleEdgeClose = useCallback(
    (which: "a" | "b") => {
      const branch = which === "a" ? node.a : node.b;
      const target = panes(branch)[0];
      if (target) {
        triggerHaptic(api.platform, api.ui, "medium");
        api.collapsePane(target.id);
      }
    },
    [api, node.a, node.b],
  );

  return (
    <div
      className={`split split-${effectiveDir}${isActiveMobilePairSplit ? " is-mobile-pair" : ""}`}
      data-split={node.id}
      data-mobile-single={mobile && !isActiveMobilePairSplit ? "true" : undefined}
      data-mobile-pair={isActiveMobilePairSplit ? effectiveDir : undefined}
      aria-hidden={mobile && !hasVisible ? true : undefined}
      inert={mobile && !hasVisible ? true : undefined}
      style={splitStyle}
    >
      <NodeView {...p} node={node.a} />
      <Divider
        splitId={node.id}
        fitted={p.fitted}
        dir={effectiveDir}
        ratio={node.ratio}
        hidden={dividerHidden}
        mobilePair={isActiveMobilePairSplit}
        axisOverride={isActiveMobilePairSplit ? effectiveDir : undefined}
        onEdgeClose={node.a.kind === "pane" && node.b.kind === "pane" ? handleEdgeClose : undefined}
      />
      <NodeView {...p} node={node.b} />
    </div>
  );
});

const NodeView = memo(function NodeView(p: NodeViewProps) {
  if (p.node.kind === "pane") {
    if (p.flatPanes)
      return (
        <div className="pane-slot" data-slot-pane={p.node.id}>
          <span className="pane-tint" aria-hidden="true" />
        </div>
      );
    const host = p.paneHosts.get(p.node.id);
    return host ? <PaneSlot host={host} /> : null;
  }
  return <SplitView {...p} node={p.node} />;
});

function clampSplitRatio(f: number, size: number, mobilePair: boolean, limits: SplitLimits | undefined): number {
  if (limits) return Math.max(limits.min, Math.min(limits.max, f));
  const minPx = mobilePair ? 120 : 220;
  const lo = Math.min(0.4, minPx / Math.max(size, 1));
  return Math.max(lo, Math.min(1 - lo, f));
}

const EDGE_CLOSE_LOW = 0.12;
const EDGE_CLOSE_HIGH = 0.88;

// Cache DOM targets at pointer-down. A nested divider can hit its own stop
// while the parent is moving. Keep the grid, flat pane hosts and ARIA in sync
// without measuring layout or updating the store on each frame.
function dividerPainter(id: string, split: HTMLElement, el: HTMLElement, fitted: ReturnType<typeof fitStage>) {
  // The saved ratio lives in the calc() fallback. Override it only during
  // the drag, and only in the flat pane layer that consumes the preview.
  const layer = split.closest(".grp-stage")?.querySelector<HTMLElement>(":scope > .grp-panes");
  const overrides = new Set<string>();
  const clearPreview = () => {
    for (const key of overrides) layer?.style.removeProperty(key);
    overrides.clear();
  };
  const target = (splitId: string, grid: HTMLElement, handle: HTMLElement) => {
    const key = splitRatioVar(splitId);
    let painted: number | undefined;
    return (value: number) => {
      if (value === painted) return;
      painted = value;
      grid.style.setProperty("--a", `${value}fr`);
      grid.style.setProperty("--b", `${1 - value}fr`);
      if (layer) {
        overrides.add(key);
        layer.style.setProperty(key, String(value));
      }
      handle.setAttribute("aria-valuenow", String(Math.round(value * 100)));
    };
  };
  const paint = target(id, split, el);
  if (!fitted.limits.has(id)) return { paint, clearPreview };
  const children = new Map<string, (value: number) => void>();
  for (const grid of split.querySelectorAll<HTMLElement>(".split[data-split]")) {
    const handle = grid.querySelector<HTMLElement>(":scope > .divider");
    const childId = grid.dataset.split;
    if (childId && handle) children.set(childId, target(childId, grid, handle));
  }
  if (!children.size) return { paint, clearPreview };
  const visit = (node: LayoutNode) => {
    if (node.kind === "pane") return;
    children.get(node.id)?.(node.ratio);
    visit(node.a);
    visit(node.b);
  };
  return {
    clearPreview,
    paint(value: number) {
      paint(value);
      visit(fitted.preview(id, value));
    },
  };
}

const Divider = memo(function Divider({
  splitId,
  fitted,
  dir,
  ratio,
  hidden = false,
  mobilePair = false,
  axisOverride,
  onEdgeClose,
}: {
  splitId: string;
  fitted: ReturnType<typeof fitStage>;
  dir: "row" | "col";
  ratio: number;
  hidden?: boolean;
  mobilePair?: boolean;
  axisOverride?: "row" | "col" | undefined;
  onEdgeClose?: ((which: "a" | "b") => void) | undefined;
}) {
  const api = useShell();
  const limits = fitted.limits.get(splitId);
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const fallbackVertical = (axisOverride ?? dir) === "row";
  const [vertical, setVertical] = useState(fallbackVertical);
  const [snapClose, setSnapClose] = useState<"a" | "b" | null>(null);
  const snapCloseRef = useRef<"a" | "b" | null>(null);
  type DividerDrag = {
    id: number;
    bounds: DOMRect;
    vertical: boolean;
    paint: (value: number) => void;
    clearPreview: () => void;
    el: HTMLDivElement;
    ratio: number | null;
    paintedRatio: number | null;
    rafId: number | null;
    endShellResize: () => void;
    cleanupListeners: () => void;
  };
  const drag = useRef<DividerDrag | null>(null);
  const alongX = useCallback(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r && (r.width > 0 || r.height > 0)) return r.height > r.width;
    return fallbackVertical;
  }, [fallbackVertical]);
  useLayoutEffect(() => {
    const divider = ref.current;
    if (!divider) return;
    let pendingMeasure = false;
    const measure = () => {
      if (isShellResizing()) {
        pendingMeasure = true;
        return;
      }
      setVertical(alongX());
    };
    const observer = new ResizeObserver(measure);
    observer.observe(divider);
    const stopResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingMeasure) {
        pendingMeasure = false;
        setVertical(alongX());
      }
    });
    measure();
    return () => {
      observer.disconnect();
      stopResize();
      if (drag.current) {
        const active = drag.current;
        drag.current = null;
        if (active.rafId !== null) cancelAnimationFrame(active.rafId);
        active.cleanupListeners();
        active.clearPreview();
        active.endShellResize();
        snapCloseRef.current = null;
        divider.classList.remove("on");
        if (!isShellResizing()) divider.closest(".app")?.classList.remove("resizing");
      }
    };
  }, [alongX]);
  const commit = (next: number) => {
    api.updateGroup((g) => setRatio(g, splitId, next));
  };
  const finishDrag = (shouldCommit: boolean, allowEdgeClose = shouldCommit) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    if (current.rafId !== null) {
      cancelAnimationFrame(current.rafId);
      current.rafId = null;
    }
    current.cleanupListeners();
    try {
      if (current.el.hasPointerCapture?.(current.id)) current.el.releasePointerCapture(current.id);
    } catch {
      // Ignore capture release errors on detached elements
    }
    const pendingClose = allowEdgeClose ? snapCloseRef.current : null;
    if (shouldCommit && !pendingClose && current.ratio !== null && current.ratio !== current.paintedRatio) {
      current.paint(current.ratio);
    }
    current.endShellResize();
    snapCloseRef.current = null;
    setSnapClose(null);
    current.el.classList.remove("on");
    if (!isShellResizing()) current.el.closest(".app")?.classList.remove("resizing");
    try {
      if (pendingClose && onEdgeClose) onEdgeClose(pendingClose);
      else if (shouldCommit && current.ratio !== null) commit(current.ratio);
      else if (!shouldCommit) current.paint(ratio);
    } finally {
      current.clearPreview();
    }
  };
  const snapLabel =
    snapClose === "a"
      ? t(vertical ? "shell.releaseMergeRight" : "shell.releaseMergeBottom")
      : snapClose === "b"
        ? t(vertical ? "shell.releaseMergeLeft" : "shell.releaseMergeTop")
        : null;
  return (
    // biome-ignore lint/a11y/useSemanticElements: focusable pane splitter with role="separator"
    <div
      ref={ref}
      className={`divider${mobilePair ? " is-mobile-pair" : ""}`}
      role="separator"
      draggable={false}
      tabIndex={hidden ? -1 : 0}
      aria-hidden={hidden ? true : undefined}
      data-snap-close={snapClose ?? undefined}
      style={hidden ? { display: "none" } : undefined}
      aria-label={t("shell.resizeSplit")}
      aria-orientation={vertical ? "vertical" : "horizontal"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(ratio * 100)}
      onDragStart={(e) => e.preventDefault()}
      onTouchStart={(e) => e.stopPropagation()}
      onDoubleClick={(e) => {
        if (hidden || Math.abs(ratio - 0.5) < 0.005) return;
        e.preventDefault();
        triggerHaptic(api.platform, api.ui, "selection");
        animateDividerReset(e.currentTarget.parentElement, ratio, 0.5);
        commit(0.5);
      }}
      onPointerDown={(e) => {
        if ((e.pointerType === "mouse" && e.button !== 0) || drag.current || hidden) return;
        e.preventDefault();
        e.stopPropagation();
        const el = e.currentTarget;
        const split = el.parentElement;
        if (!split) return;
        const activePointerId = e.pointerId;
        try {
          el.setPointerCapture(activePointerId);
        } catch {
          // Synthetic pointer events in tests may not have an active pointer id
        }
        const isVert = alongX();
        const start = isVert ? e.clientX : e.clientY;
        const grip = el.getBoundingClientRect();
        const gap = isVert ? grip.width : grip.height;
        setVertical(isVert);
        const paintRatio = () => {
          const current = drag.current;
          if (!current) return;
          current.rafId = null;
          const next = current.ratio;
          if (next === null) return;
          current.paintedRatio = next;
          current.paint(next);
        };
        const updateDrag = (current: DividerDrag, ev: PointerEvent) => {
          const { bounds, vertical: isV } = current;
          const span = isV ? bounds.width : bounds.height;
          const raw = span > 0 ? (isV ? (ev.clientX - bounds.left) / span : (ev.clientY - bounds.top) / span) : 0.5;
          const nextSnap: "a" | "b" | null = onEdgeClose
            ? raw < EDGE_CLOSE_LOW
              ? "a"
              : raw > EDGE_CLOSE_HIGH
                ? "b"
                : null
            : null;
          if (nextSnap !== snapCloseRef.current) {
            snapCloseRef.current = nextSnap;
            setSnapClose(nextSnap);
            if (nextSnap) triggerHaptic(api.platform, api.ui, "light");
          }
          // The hit area extends beyond the visible grip. Keep the original
          // grab point, using only the space shared by the two grid tracks.
          const delta = (isV ? ev.clientX : ev.clientY) - start;
          const available = span - gap;
          const next = clampSplitRatio(
            available > 0 ? ratio + delta / available : ratio,
            available / getActiveCssZoom(),
            mobilePair,
            limits,
          );
          current.ratio = next;
        };
        const onWindowMove = (ev: PointerEvent) => {
          const current = drag.current;
          if (!current || current.id !== ev.pointerId) return;
          if (ev.isTrusted && ev.pointerType === "mouse" && ev.buttons === 0) {
            finishDrag(true, false);
            return;
          }
          updateDrag(current, ev);
          if (typeof requestAnimationFrame !== "function") {
            paintRatio();
          } else if (current.rafId === null) {
            current.rafId = requestAnimationFrame(paintRatio);
          }
        };
        const onWindowUp = (ev: PointerEvent) => {
          if (drag.current?.id !== ev.pointerId) return;
          // Resample only an actual drag. Clicking a divider near an edge must
          // never join the panes.
          if (drag.current.ratio !== null) updateDrag(drag.current, ev);
          finishDrag(true, true);
        };
        const onWindowCancel = (ev: PointerEvent) => {
          if (drag.current?.id !== ev.pointerId) return;
          finishDrag(false, false);
        };
        const onKeyCancel = (ev: KeyboardEvent) => {
          if (ev.key !== "Escape" || !drag.current) return;
          ev.preventDefault();
          ev.stopPropagation();
          finishDrag(false, false);
        };
        const onWindowBlur = () => {
          finishDrag(true, false);
        };
        const onVisibilityChange = () => {
          if (document.hidden) finishDrag(true, false);
        };
        const cleanupListeners = () => {
          window.removeEventListener("pointermove", onWindowMove, true);
          window.removeEventListener("pointerup", onWindowUp, true);
          window.removeEventListener("pointercancel", onWindowCancel, true);
          window.removeEventListener("keydown", onKeyCancel, true);
          window.removeEventListener("blur", onWindowBlur);
          document.removeEventListener("visibilitychange", onVisibilityChange);
        };
        drag.current = {
          id: activePointerId,
          bounds: split.getBoundingClientRect(),
          vertical: isVert,
          ...dividerPainter(splitId, split, el, fitted),
          el,
          ratio: null,
          paintedRatio: null,
          rafId: null,
          endShellResize: beginShellResize(),
          cleanupListeners,
        };
        window.addEventListener("pointermove", onWindowMove, true);
        window.addEventListener("pointerup", onWindowUp, true);
        window.addEventListener("pointercancel", onWindowCancel, true);
        window.addEventListener("keydown", onKeyCancel, true);
        window.addEventListener("blur", onWindowBlur);
        document.addEventListener("visibilitychange", onVisibilityChange);
        el.classList.add("on");
        el.closest(".app")?.classList.add("resizing");
        if (e.pointerType !== "mouse") triggerHaptic(api.platform, api.ui, "selection");
      }}
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const x = alongX();
        const r = ref.current?.parentElement?.getBoundingClientRect();
        const step = e.shiftKey ? 0.1 : 0.03;
        const dir =
          e.key === "ArrowLeft" && x
            ? -1
            : e.key === "ArrowRight" && x
              ? 1
              : e.key === "ArrowUp" && !x
                ? -1
                : e.key === "ArrowDown" && !x
                  ? 1
                  : 0;
        const f = dir
          ? ratio + dir * step
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? 1
              : e.key === "Enter"
                ? 0.5
                : null;
        if (f === null) return;
        e.preventDefault();
        commit(clampSplitRatio(f, r ? (x ? r.width : r.height) / getActiveCssZoom() : 800, mobilePair, limits));
      }}
    >
      <span className="divider-grip" aria-hidden="true" />
      {snapLabel ? (
        <span className="divider-snap-pill" role="status">
          {snapLabel}
        </span>
      ) : null}
    </div>
  );
});

const TabPanelContent = memo(function TabPanelContent({
  hostEl,
  tabKey,
  paneId,
  isActive,
  tabHidden,
  animateOnMount = false,
  Render,
  errorLabel,
  retryLabel,
}: {
  hostEl: HTMLDivElement;
  tabKey: string;
  paneId: string;
  isActive: boolean;
  tabHidden: boolean;
  animateOnMount?: boolean;
  Render: NonNullable<NonNullable<DestDef["tabs"]>["Render"]>;
  errorLabel: string;
  retryLabel: string;
}) {
  const firstReveal = useRef(animateOnMount);
  useLayoutEffect(() => {
    if (isActive && firstReveal.current && !tabHidden) {
      firstReveal.current = false;
      animateTabPanelReveal(hostEl);
      return () => cancelStageMotion(hostEl);
    }
  }, [hostEl, isActive, tabHidden]);
  return (
    <TabVisibilityContext.Provider value={tabHidden}>
      <ErrorBoundary label={errorLabel} retry={retryLabel} resetKey={tabKey}>
        <Render tabKey={tabKey} paneId={paneId} hidden={tabHidden} />
      </ErrorBoundary>
    </TabVisibilityContext.Provider>
  );
});

function mergePaneItems(api: ShellApi, pane: PaneNode): MenuItem[] {
  if (!pane.tabs.length) return [];
  return [{ label: api.t("shell.mergePanes"), icon: "collapseAll", run: () => api.collapsePane(pane.id) }];
}

const Pane = memo(function Pane(p: {
  pane: PaneNode;
  browserAnchor?: string | undefined;
  foldedTabs: PaneNode[] | undefined;
  focused: boolean;
  multi: boolean;
  inColSplit?: boolean;
  dest: DestDef;
  hint: Hint | null;
  dragging: boolean;
  startTabDrag: (e: RPointerEvent, key: string, pane: string, title: string) => void;
  mobileHidden: boolean;
  mobileFolded: boolean;
  mobileSplitId: string | null;
  stageHidden: boolean;
  slotsSig: string;
  replacedTo: string | null;
  paneSlotsByPaneRef: MutableRefObject<Map<string, readonly HTMLDivElement[]>>;
  activeTabHostSetRef: MutableRefObject<Set<HTMLDivElement>>;
  stageGrpRef: RefObject<HTMLDivElement | null>;
}) {
  const {
    pane,
    focused,
    multi,
    inColSplit = false,
    dest,
    hint,
    mobileHidden,
    mobileFolded,
    mobileSplitId,
    stageHidden,
    slotsSig,
    replacedTo,
    paneSlotsByPaneRef,
    activeTabHostSetRef,
    stageGrpRef,
  } = p;
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const splitCap = useStageSplitCapability();
  const splitRightKbd = useShortcutChord("split-right");
  const splitDownKbd = useShortcutChord("split-down");
  const closeGroupKbd = useShortcutChord("close-group");
  const tabs = dest.tabs;
  const key = pane.tabs[pane.act];
  const Render = tabs?.Render;
  const paneHidden = stageHidden || mobileHidden || mobileFolded;
  const showMobilePairChrome = tier === "mobile" && Boolean(mobileSplitId) && !mobileHidden;
  const stripRef = useRef<HTMLDivElement>(null);
  const paneBodyRef = useRef<HTMLDivElement | null>(null);
  const headerHeightRef = useRef(0);
  const tabOffsetsRef = useRef<Map<string, TabOffsetSnap>>(new Map());
  const prevPaneIdRef = useRef(pane.id);
  const wasSplitRef = useRef(multi);
  const tabRows = useUi((s) => s.prefs.tabRows);
  const tabOrderSig = pane.tabs.join("\0");
  // A mounted FileView revalidates on reveal. Speculative pointer-down
  // reads would mint a second stream ticket even when its source is fresh.
  const mountedFile = (paneId: string, key: string) =>
    key.startsWith("file:") && !!paneSlotsByPaneRef.current.get(paneId)?.some((el) => el.dataset.tabPanel === key);

  // Move directly into a surviving pane during a merge. Parking a flex panel
  // under .grp for even part of a commit can leave Chromium's stage at half
  // width after the panel moves again. Only a new destination needs parking.
  const attachPaneBody = useCallback(
    (node: HTMLDivElement | null) => {
      paneBodyRef.current = node;
      if (!node) return;
      // A ref can reconnect without a change to the tab list. Reclaim parked
      // panels immediately so they never occupy separate flex tracks in .grp.
      const owner = node.parentElement?.dataset.pane;
      if (owner) for (const host of paneSlotsByPaneRef.current.get(owner) ?? []) attachPreservingState(node, host);
      return () => {
        const grp = stageGrpRef.current;
        if (!grp?.isConnected) return;
        const activeHosts = activeTabHostSetRef.current;
        const destinations = new Map<HTMLDivElement, HTMLElement>();
        for (const body of grp.querySelectorAll<HTMLElement>(".pane[data-pane] > .pane-body")) {
          if (body === node) continue;
          const id = body.parentElement?.dataset.pane;
          if (id) for (const host of paneSlotsByPaneRef.current.get(id) ?? []) destinations.set(host, body);
        }
        for (const child of Array.from(node.children)) {
          if (child instanceof HTMLDivElement && activeHosts.has(child)) {
            attachPreservingState(destinations.get(child) ?? grp, child);
          }
        }
      };
    },
    [activeTabHostSetRef, paneSlotsByPaneRef, stageGrpRef],
  );

  // Keep Stage-owned hosts directly inside the pane for .pane-body > [data-tab-panel] geometry.
  // biome-ignore lint/correctness/useExhaustiveDependencies: slotsSig & pane.id & key trigger re-attachment whenever this pane's hosted tabs change
  useLayoutEffect(() => {
    const body = paneBodyRef.current;
    if (!body) return;
    const desired = paneSlotsByPaneRef.current.get(pane.id) ?? [];
    // Leave live outgoing panels attached until their receiving pane moves them.
    // This also covers moves into a new split whose body mounted in this commit.
    const activeHosts = activeTabHostSetRef.current;
    for (const child of Array.from(body.children)) {
      if (child instanceof HTMLDivElement && child.hasAttribute("data-tab-panel") && !activeHosts.has(child)) {
        child.remove();
      }
    }
    // Append-only attachment: inactive `[data-tab-panel]` siblings are `position: absolute; inset: 0`,
    // so DOM sibling order has zero visual effect while skipping already-attached hosts guarantees
    // reordering tabs never triggers unnecessary same-parent DOM moves.
    for (const hostEl of desired) attachPreservingState(body, hostEl);
  }, [activeTabHostSetRef, key, pane.id, paneSlotsByPaneRef, slotsSig]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure and FLIP-animate tab strip whenever tabOrderSig, pane.id, or tabRows changes
  useLayoutEffect(() => {
    const joining = wasSplitRef.current && !multi;
    wasSplitRef.current = multi;
    if (prevPaneIdRef.current !== pane.id) {
      prevPaneIdRef.current = pane.id;
      tabOffsetsRef.current = new Map();
    }
    const strip = stripRef.current;
    if (!strip || paneHidden || tier === "mobile") {
      tabOffsetsRef.current = new Map();
      return;
    }
    // The survivor is changing width. Avoid forcing a synchronous reflow of the
    // entire stage for tab offsets. ResizeObserver will refresh the strip cache.
    if (joining) {
      animateJoinedTabs(strip, tabOffsetsRef.current);
      tabOffsetsRef.current.clear();
      return;
    }
    return measureAfterLayout(strip, () => {
      headerHeightRef.current = strip.parentElement?.offsetHeight ?? headerHeightRef.current;
      tabOffsetsRef.current = animateTabStripFlip(strip, tabOffsetsRef.current, replacedTo);
    });
  }, [pane.id, paneHidden, replacedTo, tabOrderSig, tabRows, tier, multi]);

  const updateStripOverflow = useCallback(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const single = tabRows === 1;
    const scroll = single ? strip.scrollLeft : strip.scrollTop;
    const max = single ? strip.scrollWidth - strip.clientWidth : strip.scrollHeight - strip.clientHeight;
    strip.toggleAttribute("data-ovs", scroll > 1);
    strip.toggleAttribute("data-ove", scroll < max - 1);
  }, [tabRows]);

  const paneHiddenRef = useRef(paneHidden);
  paneHiddenRef.current = paneHidden;

  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || tier === "mobile" || paneHidden) return;
    let lastW = -1;
    let lastH = -1;
    let resizeRaf: number | null = null;
    let pendingAfterShellResize = false;
    const flushStripLayout = () => {
      if (paneHiddenRef.current) return;
      headerHeightRef.current = strip.parentElement?.offsetHeight ?? headerHeightRef.current;
      const active = strip.querySelector<HTMLElement>('.tab[aria-selected="true"]');
      if (active) revealTab(strip, active);
      updateStripOverflow();
      tabOffsetsRef.current = measureTabStripOffsets(strip);
    };
    const onResize = (entries: ResizeObserverEntry[]) => {
      if (paneHiddenRef.current) return;
      if (isShellResizing()) {
        pendingAfterShellResize = true;
        return;
      }
      const stripEntry = entries.find((entry) => entry.target === strip);
      if (stripEntry) {
        const w = Math.round(stripEntry.contentRect.width);
        const h = Math.round(stripEntry.contentRect.height);
        const initial = lastW === -1 && lastH === -1;
        const unchanged = w === lastW && h === lastH;
        lastW = w;
        lastH = h;
        if (initial || unchanged) return;
      }
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = null;
        flushStripLayout();
      });
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(strip);
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingAfterShellResize) {
        pendingAfterShellResize = false;
        if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = null;
          flushStripLayout();
        });
      }
    });
    const wheel = (e: WheelEvent) => {
      if (tabRows !== 1 || e.ctrlKey || e.shiftKey || e.deltaX || !e.deltaY) return;
      const before = strip.scrollLeft;
      const step = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? strip.clientWidth : 1;
      strip.scrollLeft += e.deltaY * step;
      if (strip.scrollLeft !== before) e.preventDefault();
    };
    if (tabRows === 1) strip.addEventListener("wheel", wheel, { passive: false });
    strip.addEventListener("scroll", updateStripOverflow, { passive: true });
    return () => {
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      observer.disconnect();
      stopShellResize();
      strip.removeEventListener("wheel", wheel);
      strip.removeEventListener("scroll", updateStripOverflow);
    };
  }, [paneHidden, tier, tabRows, updateStripOverflow]);

  // Reveal the newly selected tab on the next animation frame instead of forcing a
  // synchronous commit-phase document layout during tab switch.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip || !key || paneHidden || tier === "mobile") return;
    const raf = requestAnimationFrame(() => {
      const active = strip.querySelector<HTMLElement>('.tab[aria-selected="true"]');
      if (active) revealTab(strip, active);
      updateStripOverflow();
    });
    return () => cancelAnimationFrame(raf);
  }, [key, paneHidden, tier, updateStripOverflow]);

  const closeLabel = t(multi && !key ? "shell.closeSplitPane" : "shell.closeGroup");
  const split = (side: "right" | "down") => api.splitPane(side, pane.id);
  const myHint = hint?.pane === pane.id ? hint : null;
  const box = myHint && myHint.at === undefined ? ZONE_BOX[myHint.dir] : null;
  const headerHeight = box && tier !== "mobile" ? headerHeightRef.current : 0;
  const zoneText =
    myHint?.dir === "left"
      ? t("shell.dropLeft")
      : myHint?.dir === "right"
        ? t("shell.dropRight")
        : myHint?.dir === "down"
          ? t("shell.dropDown")
          : myHint?.dir === "up"
            ? t("shell.dropUp")
            : p.dragging
              ? t("shell.dropMove")
              : t("shell.dropOpen");
  const newMenu = (el: HTMLElement) => {
    if (!focused && !mobileFolded) api.updateGroup((g) => focusPane(g, pane.id), dest.id);
    const items = tabs?.newTabItems?.(api, pane.id) ?? [];
    if (items.length) api.overlays.menu(el, items, { align: "end", cls: "create-menu" });
  };
  const moreMenu = (el: HTMLElement) => {
    const shortcuts = api.ui.getState().prefs.shortcuts;
    const items: MenuItem[] = [
      ...(splitCap.allowRow || splitCap.allowCol
        ? [
            ...(splitCap.allowRow
              ? [
                  {
                    label: t("shell.splitRight"),
                    icon: "splitR" as const,
                    kbd: primaryChord("split-right", shortcuts),
                    run: () => split("right"),
                  },
                ]
              : []),
            ...(splitCap.allowCol
              ? [
                  {
                    label: t("shell.splitDown"),
                    icon: "splitD" as const,
                    kbd: primaryChord("split-down", shortcuts),
                    run: () => split("down"),
                  },
                ]
              : []),
            { sep: true },
          ]
        : []),
      {
        label: t("shell.reopenClosed"),
        icon: "reset",
        kbd: primaryChord("reopen-closed-tab", shortcuts),
        disabled: api.ui.getState().closed.some((c) => c.scope === api.scope()) ? false : t("shell.nothingClosed"),
        run: () => api.reopenClosed(),
      },
      {
        label: t("shell.closeOtherTabs"),
        icon: "x",
        kbd: primaryChord("close-other-tabs", shortcuts),
        disabled: pane.tabs.length < 2,
        run: () => api.closeOtherTabs(pane.id),
      },
      { sep: true },
      ...groupTransferItems(api, pane.id, pane.tabs),
      ...(multi ? mergePaneItems(api, pane) : []),
      {
        label: closeLabel,
        icon: "x",
        kbd: closeGroupKbd,
        sub: t("shell.closeGroupSub"),
        run: () => api.closeGroup(pane.id),
      },
    ];
    api.overlays.menu(el, items, { align: "end" });
  };
  return (
    <section
      className={`pane${showMobilePairChrome ? " is-mobile-pair" : ""}${mobileFolded ? " is-mobile-folded" : ""}`}
      data-pane={pane.id}
      data-focus={String(focused)}
      data-empty={key ? undefined : ""}
      data-split-col={inColSplit ? "true" : undefined}
      data-mobile-folded={mobileFolded ? "true" : undefined}
      aria-hidden={mobileHidden ? true : undefined}
      inert={mobileHidden ? true : undefined}
      style={mobileHidden ? { display: "none" } : undefined}
    >
      {showMobilePairChrome && tabs ? (
        mobileFolded ? (
          <MobileFoldedPaneBar
            tabs={tabs}
            tabKey={key ?? ""}
            paneId={pane.id}
            onRestore={() => {
              if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
              api.updateGroup((g) => focusPane(g, pane.id));
              triggerHaptic(api.platform, api.ui, "selection");
            }}
          />
        ) : (
          <MobilePaneBar
            tabs={tabs}
            tabKey={key ?? ""}
            pane={pane}
            focused={focused}
            splitId={mobileSplitId as string}
          />
        )
      ) : null}
      <div className="tabs" style={{ "--tab-rows": tabRows } as CSSProperties}>
        <div className="strip" role="tablist" data-rows={tabRows} ref={stripRef}>
          {myHint?.caretX !== undefined ? (
            <i
              className="drop-caret on"
              style={
                {
                  "--caret-x": `${myHint.caretX}px`,
                  "--caret-y": `${(myHint.caretY ?? 0) + 4}px`,
                } as CSSProperties
              }
            />
          ) : null}
          {p.foldedTabs?.flatMap((other) =>
            other.tabs.map((k) => (
              <TabView
                key={`folded:${other.id}:${k}`}
                tabKey={k}
                paneId={other.id}
                paneTabs={other.tabs}
                mountedFile={mountedFile(other.id, k)}
                selected={false}
                beforeSelected={false}
                dest={dest}
                startDrag={p.startTabDrag}
              />
            )),
          )}
          {pane.tabs.map((k, i) => (
            <TabView
              key={k}
              tabKey={k}
              paneId={pane.id}
              paneTabs={pane.tabs}
              mountedFile={mountedFile(pane.id, k)}
              selected={i === pane.act}
              beforeSelected={i + 1 === pane.act}
              dest={dest}
              startDrag={p.startTabDrag}
            />
          ))}
        </div>
        <div className="tacts">
          {tabs?.newTabItems ? (
            <button
              type="button"
              className="ibtn"
              data-act="tab-new"
              data-tip={t("shell.newTab")}
              aria-label={t("shell.newTab")}
              aria-haspopup="menu"
              onClick={(e) => newMenu(e.currentTarget)}
            >
              <Icon name="plus" cls="sm" />
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn"
            data-act="split"
            data-tip={t("shell.splitRight")}
            data-kbd={splitRightKbd}
            aria-label={t("shell.splitRight")}
            onClick={() => split("right")}
          >
            <Icon name="splitR" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn"
            data-act="split"
            data-tip={t("shell.splitDown")}
            data-kbd={splitDownKbd}
            aria-label={t("shell.splitDown")}
            onClick={() => split("down")}
          >
            <Icon name="splitD" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn pane-more"
            data-tip={t("shell.groupActions")}
            aria-label={t("shell.groupActions")}
            aria-haspopup="menu"
            onClick={(e) => moreMenu(e.currentTarget)}
          >
            <Icon name="more" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn"
            data-act="close-group"
            data-tip={key ? t("shell.closeGroupTip") : closeLabel}
            data-kbd={closeGroupKbd}
            aria-label={closeLabel}
            disabled={!pane.tabs.length && !multi}
            onClick={(e) => {
              if (e.detail < 2) api.closeGroup(pane.id);
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      </div>
      <div
        ref={attachPaneBody}
        className={`pane-body${!key || tabs?.bodyFlex?.(key) ? " flex" : ""}`}
        data-key={key}
        style={{ anchorName: p.browserAnchor, display: mobileFolded ? "none" : undefined }}
      >
        {key && Render ? null : pane.keepEmpty ? (
          <SplitPaneStart dest={dest} paneId={pane.id} focused={focused && !paneHidden} />
        ) : (
          <StageEmptyPane dest={dest} paneId={pane.id} />
        )}
      </div>
      {box ? (
        <div
          className="drop-zone on"
          data-dir={myHint?.dir ?? "center"}
          style={
            tier === "mobile"
              ? {
                  left: `calc(${box[0] * 100}% + 8px)`,
                  top: `calc(${box[1] * 100}% + ${showMobilePairChrome ? 38 : 8}px)`,
                  width: `calc(${box[2] * 100}% - 16px)`,
                  height: `calc(${box[3] * 100}% - ${showMobilePairChrome ? 46 : 16}px)`,
                }
              : {
                  left: `calc(${box[0] * 100}% + 10px)`,
                  top: `calc(${box[1] * 100}% + ${(1 - box[1]) * headerHeight + 6}px)`,
                  width: `calc(${box[2] * 100}% - 20px)`,
                  height: `calc(${box[3] * 100}% - ${box[3] * headerHeight + 16}px)`,
                }
          }
        >
          <span>
            <Icon
              name={
                myHint?.dir === "left" || myHint?.dir === "right"
                  ? "splitR"
                  : myHint?.dir === "up" || myHint?.dir === "down"
                    ? "splitD"
                    : "panels"
              }
              cls="sm"
            />
            {zoneText}
          </span>
        </div>
      ) : null}
    </section>
  );
});

function MobilePaneBar({
  tabs,
  tabKey,
  pane,
  focused,
  splitId,
}: {
  tabs: NonNullable<DestDef["tabs"]>;
  tabKey: string;
  pane: PaneNode;
  focused: boolean;
  splitId: string;
}) {
  const api = useShell();
  const t = useT();
  const info = tabs.useInfo(tabKey);
  const title = tabKey ? info.title : t("shell.emptyPane");
  const barRef = useRef<HTMLDivElement>(null);

  const touch = useTouchDragLongPress({
    getDragPayload: () =>
      tabKey
        ? {
            tabKey,
            title: info.title,
            fromPaneId: pane.id,
            mention: parseTabKeyMention(tabKey, api.host.getState()),
            origin: "tab",
          }
        : null,
    onLongPress: ({ x, y }) => {
      const el = barRef.current;
      if (!el) return;
      const custom = tabKey ? (info.menu?.(api, pane.id) ?? []) : [];
      const items: MenuItem[] = [
        ...custom,
        ...(custom.length ? [{ sep: true }] : []),
        {
          label: t("shell.swapSplit"),
          icon: "sort",
          run: () => api.updateGroup((g) => swapSplitChildren(g, splitId)),
        },
        ...mergePaneItems(api, pane),
      ];
      api.overlays.menu(el, items, { point: { x, y } });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={barRef}
      className="mob-pane-bar"
      data-focus={String(focused)}
      data-pressing={touch.pressing ? "true" : undefined}
      data-drag-armed={touch.dragArmed ? "true" : undefined}
      onPointerDown={(e) => {
        if ((e.target as Element | null)?.closest(".mob-pane-acts")) return;
        touch.onPointerDown(e);
      }}
      onPointerMove={touch.onPointerMove}
      onPointerUp={touch.onPointerUp}
      onPointerCancel={touch.onPointerCancel}
    >
      <button
        type="button"
        className="mob-pane-title"
        aria-haspopup={pane.tabs.length > 1 ? "menu" : undefined}
        onClick={(event) => {
          if (!focused) api.updateGroup((g) => focusPane(g, pane.id));
          if (pane.tabs.length > 1) {
            const anchor = event.currentTarget;
            void import("./MobileShell.tsx").then((m) => {
              if (anchor.isConnected) m.openMobileTabs(api, tabs, tabKey, anchor);
            });
          }
        }}
      >
        <span className="mob-pane-dot" aria-hidden="true" />
        {tabKey && (info.mark ?? (info.icon ? <Icon name={info.icon} cls="xs" /> : null))}
        <span className="ell">{title}</span>
        {pane.tabs.length > 1 ? <span className="mob-pane-count num">{pane.tabs.length}</span> : null}
      </button>
      <div className="mob-pane-acts">
        <button
          type="button"
          className="mob-pane-btn"
          data-act="mob-swap"
          aria-label={t("shell.swapSplit")}
          onClick={(e) => {
            e.stopPropagation();
            triggerHaptic(api.platform, api.ui, "selection");
            api.updateGroup((g) => swapSplitChildren(g, splitId));
          }}
        >
          <Icon name="sort" cls="xs" />
        </button>
        <button
          type="button"
          className="mob-pane-btn"
          data-act="close-group"
          aria-label={t(tabKey ? "shell.closeGroup" : "shell.closeSplitPane")}
          onClick={(e) => {
            e.stopPropagation();
            triggerHaptic(api.platform, api.ui, "light");
            api.closeGroup(pane.id);
          }}
        >
          <Icon name="x" cls="xs" />
        </button>
      </div>
    </div>
  );
}

function MobileFoldedPaneBar({
  tabs,
  tabKey,
  paneId,
  onRestore,
}: {
  tabs: NonNullable<DestDef["tabs"]>;
  tabKey: string;
  paneId: string;
  onRestore: () => void;
}) {
  const t = useT();
  const info = tabs.useInfo(tabKey);
  const title = tabKey ? info.title : t("shell.emptyPane");
  return (
    <button
      type="button"
      className="mob-pane-folded"
      data-pane-restore={paneId}
      aria-label={`${t("shell.expandSplitPane")} · ${title}`}
      onClick={onRestore}
    >
      {tabKey && (info.mark ?? (info.icon ? <Icon name={info.icon} cls="xs" /> : null))}
      <span className="mob-pane-folded-title ell">{title}</span>
      <span className="mob-pane-folded-cta">{t("shell.expandSplitPane")}</span>
    </button>
  );
}

function SplitPaneStart({ dest, paneId, focused }: { dest: DestDef; paneId: string; focused: boolean }) {
  const api = useShell();
  const t = useT();
  const options = useRef<HTMLFieldSetElement>(null);
  useLayoutEffect(() => {
    const group = options.current;
    if (focused && group && !group.contains(document.activeElement)) {
      group.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    }
  }, [focused]);

  const menu = dest.tabs?.newTabItems?.(api, paneId) ?? [];
  // The first section of the New tab menu holds the destination's common tab actions.
  const separator = menu.findIndex((item) => item.sep);
  const items = menu.slice(0, separator < 0 ? undefined : separator);
  if (dest.id === "workbench") {
    if (items.length) items.push({ sep: true });
    items.push({ label: t("shell.openContent"), icon: "search", run: () => api.openPalette("content", { paneId }) });
  } else if (!items.length) {
    const key = dest.tabs?.seed(api.host.getState(), api.ui.getState().ws)[0];
    if (key) {
      items.push({
        label: t("shell.openDest", { name: t(dest.label) }),
        icon: dest.icon,
        run: () => api.openTab(key, { dest: dest.id, paneId }),
      });
    }
  }

  return (
    <div className="split-pane-start">
      <div className="split-pane-start-inner">
        {items.length > 0 ? (
          <fieldset ref={options} className="split-pane-options create-menu" aria-label={t("shell.emptyPane")}>
            {items.map(({ sep, label, icon, mark, kbd, run, disabled }) => {
              if (sep) return <hr key="separator" className="msep" />;
              if (!label || !run) return null;
              return (
                <button
                  key={label}
                  type="button"
                  className="mi"
                  aria-label={label}
                  disabled={Boolean(disabled)}
                  aria-disabled={disabled ? true : undefined}
                  title={typeof disabled === "string" ? disabled : undefined}
                  onClick={() => {
                    if (!focused) api.updateGroup((g) => focusPane(g, paneId));
                    triggerHaptic(api.platform, api.ui, "selection");
                    run();
                  }}
                >
                  {icon ? <Icon name={icon} cls="sm" /> : mark}
                  <span className="grow ell">{label}</span>
                  {kbd ? <Kbd k={kbd} size="sm" /> : null}
                </button>
              );
            })}
          </fieldset>
        ) : null}
        <span className="split-pane-hint">
          <span>{t("shell.dropTabHere")}</span>
        </span>
      </div>
    </div>
  );
}

function StageEmptyPane({ dest, paneId }: { dest: DestDef; paneId: string }) {
  const api = useShell();
  const t = useT();
  const overview = useConnectionOverview();
  const hasClosed = useUi((s) => s.closed.some((c) => c.scope === api.scope(s)));
  const { localCtrl } = overview;

  const showLocalRecovery =
    localCtrl.supported &&
    !overview.isRemoteDisplay &&
    overview.fleetSummary.online === 0 &&
    (overview.phase === "local_blocked" ||
      overview.phase === "local_failed" ||
      overview.phase === "local_stopped" ||
      overview.phase === "local_starting" ||
      overview.phase === "unreachable");

  const storageIssue = localCtrl.status?.operation?.steps.find((step) => step.failure)?.failure;
  const preparing =
    overview.phase === "local_starting" || overview.phase === "connecting" || overview.phase === "reconnecting";
  if (
    overview.fleetSummary.online === 0 &&
    !overview.hasCachedContent &&
    (preparing || (showLocalRecovery && storageIssue))
  ) {
    const preparingTitle =
      preparing && overview.isRemoteDisplay && overview.displayName
        ? `${overview.displayName} · ${overview.statusText}`
        : t(
            preparing ? "host.preparingWorkspace" : storageIssue === "storage_full" ? "host.noSpace" : "host.checkData",
          );
    return (
      <div className="stage-empty" data-local-host-phase={overview.phase}>
        <EmptyState
          surface="stage"
          scene={preparing ? "stage" : "error"}
          title={preparingTitle}
          actions={
            localCtrl.supported && !overview.isRemoteDisplay ? (
              <button type="button" className="btn" onClick={() => api.openSettings("host")}>
                {t(preparing ? "host.viewProgress" : "host.spaceHelp")}
              </button>
            ) : preparing && overview.isRemoteDisplay ? (
              <button type="button" className="btn ghost" onClick={() => api.openSettings("host")}>
                {t("conn.detailsCta")}
              </button>
            ) : undefined
          }
        />
      </div>
    );
  }
  if (showLocalRecovery) {
    const diag = localCtrl.diagnostics;
    const occupantLine = localCtrl.describeOccupant();
    const statusLine = localCtrl.describeStatus(overview.rawError);
    const bodyText = occupantLine ? `${statusLine} · ${occupantLine}` : statusLine;
    const options: LocalHostRecoveryOption[] =
      (overview.phase === "local_blocked" || overview.phase === "local_failed") && localCtrl.canRecover
        ? (diag?.recoveryOptions ?? [])
        : [];
    const busy = localCtrl.starting || localCtrl.recovering || localCtrl.diagnosing;

    const optionLabel = (opt: LocalHostRecoveryOption) => {
      if (opt.strategy === "switch_port") {
        return opt.port ? t("host.diag.switchPort", { port: opt.port }) : t("host.diag.switchPortAuto");
      }
      if (opt.strategy === "takeover_port") {
        return t("host.diag.takeoverPort", { port: diag?.port ?? 4317 });
      }
      return t("host.diag.resetAndStart");
    };

    const isErrorTone = overview.phase === "local_failed" || overview.phase === "local_blocked";
    const stageTitle =
      overview.phase === "local_blocked"
        ? t("host.diag.stageBlockedTitle")
        : overview.phase === "local_failed"
          ? localCtrl.isRuntimeMissing
            ? t("host.diag.stageRuntimeMissingTitle")
            : localCtrl.status?.operation?.outcome === "failed"
              ? t("host.diag.stageFailedTitle")
              : t("host.diag.stageCrashedTitle")
          : overview.phase === "local_starting"
            ? t("host.quickStarting")
            : overview.phase === "unreachable"
              ? t("host.diag.bannerUnreachableTitle")
              : t("host.diag.stageStoppedTitle");

    return (
      <div className="stage-empty" data-local-host-phase={overview.phase}>
        <EmptyState
          surface="stage"
          scene={isErrorTone ? "error" : "stage"}
          {...(isErrorTone ? { tone: "attention" as const } : {})}
          title={stageTitle}
          body={bodyText}
          actions={
            <>
              {overview.phase === "local_blocked" || (overview.phase === "local_failed" && options.length > 0) ? (
                <>
                  {options.map((opt) => (
                    <button
                      key={`${opt.strategy}:${opt.port ?? opt.targetPid ?? "default"}`}
                      type="button"
                      className={opt.recommended ? "btn primary" : "btn"}
                      disabled={busy}
                      aria-busy={localCtrl.recovering || undefined}
                      onClick={() =>
                        void localCtrl.recoverNow({
                          strategy: opt.strategy,
                          ...(opt.port !== undefined ? { port: opt.port } : {}),
                          ...(opt.targetPid !== undefined ? { expectedPid: opt.targetPid } : {}),
                        })
                      }
                    >
                      {localCtrl.recovering ? (
                        <span className="spin" />
                      ) : (
                        <Icon
                          name={
                            opt.strategy === "switch_port"
                              ? "play"
                              : opt.strategy === "takeover_port"
                                ? "shield"
                                : "reset"
                          }
                          cls="sm"
                        />
                      )}
                      <span>{localCtrl.recovering ? t("host.diag.recovering") : optionLabel(opt)}</span>
                    </button>
                  ))}
                  {localCtrl.canDiagnose ? (
                    <button
                      type="button"
                      className={options.length === 0 ? "btn primary" : "btn"}
                      disabled={busy}
                      onClick={() => void localCtrl.diagnoseNow()}
                    >
                      {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="sm" />}
                      <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.recheck")}</span>
                    </button>
                  ) : null}
                </>
              ) : (overview.phase === "local_stopped" || overview.phase === "local_failed") && localCtrl.canStart ? (
                <>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy}
                    aria-busy={localCtrl.starting || undefined}
                    onClick={() => void localCtrl.startNow()}
                  >
                    {localCtrl.starting ? <span className="spin" /> : <Icon name="play" cls="sm" />}
                    <span>
                      {t(
                        localCtrl.starting
                          ? "host.quickStarting"
                          : overview.phase === "local_failed"
                            ? "host.diag.restartHost"
                            : "host.quickStart",
                      )}
                    </span>
                  </button>
                  {overview.phase === "local_failed" && localCtrl.canDiagnose ? (
                    <button type="button" className="btn" disabled={busy} onClick={() => void localCtrl.diagnoseNow()}>
                      {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="sm" />}
                      <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.troubleshoot")}</span>
                    </button>
                  ) : null}
                </>
              ) : overview.phase === "unreachable" ? (
                <>
                  <button type="button" className="btn primary" disabled={busy} onClick={() => void overview.retry()}>
                    <Icon name="reload" cls="sm" />
                    <span>{t("common.retry")}</span>
                  </button>
                  {localCtrl.canDiagnose ? (
                    <button type="button" className="btn" disabled={busy} onClick={() => void localCtrl.diagnoseNow()}>
                      {localCtrl.diagnosing ? <span className="spin" /> : <Icon name="wrench" cls="sm" />}
                      <span>{t(localCtrl.diagnosing ? "host.diag.checking" : "host.diag.troubleshoot")}</span>
                    </button>
                  ) : null}
                </>
              ) : overview.phase === "local_starting" ? (
                <button type="button" className="btn primary" disabled aria-busy="true">
                  <span className="spin" />
                  <span>{t(localCtrl.recovering ? "host.diag.recovering" : "host.quickStarting")}</span>
                </button>
              ) : null}
              {(overview.phase === "local_failed" ||
                overview.phase === "local_blocked" ||
                overview.phase === "unreachable") &&
              localCtrl.canRevealLog ? (
                <button type="button" className="btn ghost" onClick={() => void localCtrl.revealLog()}>
                  <Icon name="folder" cls="sm" />
                  <span>{t("host.diag.openLogFolder")}</span>
                </button>
              ) : null}
              {overview.phase === "local_failed" || overview.phase === "local_blocked" ? (
                <button type="button" className="btn ghost" onClick={() => void localCtrl.copyDiagnosticSummary()}>
                  <Icon name="copy" cls="sm" />
                  <span>{t("host.diag.copyReport")}</span>
                </button>
              ) : null}
              <button type="button" className="btn ghost" onClick={() => api.openSettings("host")}>
                <Icon name="server" cls="sm" />
                <span>{t("set.host")}</span>
              </button>
            </>
          }
        />
      </div>
    );
  }

  if (overview.phase === "no_host") {
    return <LazyRemoteStartSurface variant="stage" />;
  }

  const quick = (dest.tabs?.newTabItems?.(api, paneId) ?? [])
    .filter((item): item is MenuItem & { label: string; run: () => void } =>
      Boolean(!item.sep && !item.group && !item.disabled && item.label && item.run),
    )
    .slice(0, 3);
  return (
    <div className="stage-empty">
      <EmptyState
        surface="stage"
        scene="stage"
        title={t("shell.emptyGroup")}
        body={t("shell.emptyGroupHint")}
        actions={
          quick.length || hasClosed ? (
            <>
              {quick.map((item, idx) => (
                <button
                  key={item.label}
                  type="button"
                  className={idx === 0 ? "btn primary" : "btn"}
                  onClick={() => {
                    api.updateGroup((g) => focusPane(g, paneId), dest.id);
                    item.run();
                  }}
                >
                  {item.icon ? <Icon name={item.icon} cls="sm" /> : null}
                  <span>{item.label}</span>
                  {item.kbd && idx > 0 ? <Kbd k={item.kbd} size="sm" /> : null}
                </button>
              ))}
              {hasClosed ? (
                <button type="button" className="btn ghost" onClick={() => api.reopenClosed()}>
                  <Icon name="reset" cls="sm" />
                  <span>{t("shell.reopenClosed")}</span>
                </button>
              ) : null}
            </>
          ) : undefined
        }
      />
    </div>
  );
}

const TabView = memo(function TabView(p: {
  tabKey: string;
  paneId: string;
  paneTabs: string[];
  mountedFile: boolean;
  selected: boolean;
  beforeSelected: boolean;
  dest: DestDef;
  startDrag: (e: RPointerEvent, key: string, pane: string, title: string) => void;
}) {
  const api = useShell();
  const t = useT();
  const splitCap = useStageSplitCapability();
  const info = (p.dest.tabs as NonNullable<DestDef["tabs"]>).useInfo(p.tabKey);
  const activeMenu = p.selected ? info.activeMenu : undefined;
  const ref = useRef<HTMLDivElement>(null);
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const agentTabId = !p.selected && p.tabKey.startsWith("agent:") ? p.tabKey.slice(6) : null;
  const canPrefetchTab = !p.selected && !p.mountedFile && Boolean(agentTabId || p.dest.tabs?.prefetch);
  const cancelTabPrefetch = useCallback(() => {
    if (prefetchTimerRef.current !== null) {
      clearTimeout(prefetchTimerRef.current);
      prefetchTimerRef.current = null;
    }
  }, []);
  useEffect(() => cancelTabPrefetch, [cancelTabPrefetch]);
  const openMenuAt = (anchor: HTMLElement, x: number, y: number) => {
    const custom = info.menu?.(api, p.paneId) ?? [];
    const others = p.paneTabs.filter((k) => k !== p.tabKey);
    const idx = p.paneTabs.indexOf(p.tabKey);
    const canMoveLeft = idx > 0;
    const canMoveRight = idx >= 0 && idx < p.paneTabs.length - 1;
    const layoutEntry = foldSubmenu(t("shell.menu.tabLayout"), "panels", [
      ...(splitCap.allowRow
        ? [
            {
              label: t("shell.openTabRight"),
              icon: "splitR" as const,
              run: () => api.openTab(p.tabKey, { dest: p.dest.id, split: "right", paneId: p.paneId }),
            },
          ]
        : []),
      ...(splitCap.allowCol
        ? [
            {
              label: t("shell.openTabDown"),
              icon: "splitD" as const,
              run: () => api.openTab(p.tabKey, { dest: p.dest.id, split: "down", paneId: p.paneId }),
            },
          ]
        : []),
      ...(canMoveLeft || canMoveRight ? [{ sep: true as const }] : []),
      ...(canMoveLeft
        ? [
            {
              label: t("shell.moveTabLeft"),
              icon: "left" as const,
              run: () => {
                const beforeKey = p.paneTabs[idx - 1];
                if (beforeKey) api.updateGroup((g) => moveTab(g, p.tabKey, p.paneId, p.paneId, beforeKey));
              },
            },
          ]
        : []),
      ...(canMoveRight
        ? [
            {
              label: t("shell.moveTabRight"),
              icon: "chev" as const,
              run: () => {
                const beforeKey = p.paneTabs[idx + 2];
                api.updateGroup((g) => moveTab(g, p.tabKey, p.paneId, p.paneId, beforeKey));
              },
            },
          ]
        : []),
    ]);
    const items: MenuItem[] = [
      ...custom,
      ...(custom.length ? [{ sep: true }] : []),
      ...transferItems(api, p.tabKey, p.paneId, p.paneTabs),
      ...layoutEntry,
      ...(layoutEntry.length ? [{ sep: true }] : []),
      {
        label: t("shell.closeTabCurrent"),
        icon: "x",
        run: () => api.closeTab(p.tabKey, p.paneId),
      },
      ...(others.length
        ? [
            {
              label: t("shell.closeOtherTabs"),
              icon: "closeOthers" as const,
              run: () => {
                api.updateGroup((g) => selectTab(g, p.paneId, p.tabKey));
                api.closeOtherTabs(p.paneId);
              },
            },
          ]
        : []),
    ];
    api.overlays.menu(anchor, items, { point: { x, y } });
  };
  const openContextMenu = (e: RMouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    openMenuAt(e.currentTarget, e.clientX, e.clientY);
  };
  const longPress = useTouchDragLongPress({
    dragArmMs: TAB_TOUCH_ARM_MS,
    dragThresholdPx: TAB_TOUCH_DRAG_PX,
    tapAfterArm: true,
    getDragPayload: () => ({
      tabKey: p.tabKey,
      title: info.title,
      fromPaneId: p.paneId,
      mention: parseTabKeyMention(p.tabKey, api.host.getState()),
      origin: "tab",
    }),
    onLongPress: ({ x, y }) => {
      const el = ref.current;
      if (!el) return;
      openMenuAt(el, x, y);
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });
  return (
    <div
      ref={ref}
      className="tab"
      role="tab"
      data-key={p.tabKey}
      data-has-badge={info.badge ? "true" : undefined}
      data-before-selected={p.beforeSelected ? "true" : undefined}
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      aria-selected={p.selected}
      aria-haspopup={activeMenu ? "menu" : undefined}
      aria-label={activeMenu ? info.title : undefined}
      tabIndex={p.selected ? 0 : -1}
      title={info.tip ?? info.title}
      onPointerEnter={
        canPrefetchTab
          ? (e) => {
              if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
              cancelTabPrefetch();
              prefetchTimerRef.current = setTimeout(() => {
                prefetchTimerRef.current = null;
                if (agentTabId)
                  void api.host.loadConversation(agentTabId, { silent: true, prefetch: true, intent: "hover" });
                else p.dest.tabs?.prefetch?.(api.host, p.tabKey, "hover");
              }, 70);
            }
          : undefined
      }
      onPointerLeave={canPrefetchTab ? cancelTabPrefetch : undefined}
      onPointerDown={(e) => {
        if (canPrefetchTab && e.button === 0 && !(e.target as Element | null)?.closest(".x")) {
          cancelTabPrefetch();
          if (agentTabId)
            void api.host.loadConversation(agentTabId, { silent: true, prefetch: true, intent: "commit" });
          else p.dest.tabs?.prefetch?.(api.host, p.tabKey, "commit");
        }
        p.startDrag(e, p.tabKey, p.paneId, info.title);
        if (!(e.target as Element | null)?.closest(".x")) longPress.onPointerDown(e);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(e) => {
        if ((e.target as Element).closest(".x")) return;
        api.updateGroup((g) => selectTab(g, p.paneId, p.tabKey));
        activeMenu?.open(e.currentTarget);
      }}
      onDoubleClick={(e) => {
        if ((e.target as Element).closest(".x")) return;
        info.onDoubleClick?.(api);
      }}
      onContextMenu={openContextMenu}
      onAuxClick={(e) => {
        if (e.button === 1) api.closeTab(p.tabKey, p.paneId);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (activeMenu && (e.key === "Enter" || e.key === " " || e.key === "ArrowDown")) {
          e.preventDefault();
          activeMenu.open(e.currentTarget);
          return;
        }
        const index = p.paneTabs.indexOf(p.tabKey);
        const count = p.paneTabs.length;
        const next = {
          ArrowLeft: (index + count - 1) % count,
          ArrowRight: (index + 1) % count,
          Home: 0,
          End: count - 1,
          Enter: index,
          " ": index,
        }[e.key];
        if (next === undefined) return;
        e.preventDefault();
        const key = p.paneTabs[next];
        if (key) {
          api.updateGroup((g) => selectTab(g, p.paneId, key));
          e.currentTarget.parentElement?.querySelectorAll<HTMLElement>(".tab")[next]?.focus({ preventScroll: true });
        }
      }}
    >
      <div className="tab-content">
        {info.mark ?? (info.icon ? <Icon name={info.icon} cls="sm" /> : null)}
        <span className="tt">{activeMenu?.label ?? info.title}</span>
        {activeMenu ? <Icon name="chev" cls="xs tab-chevron" /> : null}
        {info.badge ? <span className="tab-badge">{info.badge}</span> : null}
        {info.dirty ? (
          <span className="tab-dirty" role="img" aria-label={t("file.unsaved")} />
        ) : info.unread && !p.selected ? (
          <span className="udot" role="img" aria-label={t("shell.unread")} />
        ) : null}
        <button
          type="button"
          className="x"
          aria-label={t("shell.closeTab", { title: info.title })}
          tabIndex={-1}
          onClick={() => api.closeTab(p.tabKey, p.paneId)}
        >
          <Icon name="x" />
        </button>
      </div>
    </div>
  );
});
