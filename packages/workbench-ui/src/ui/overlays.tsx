// Anchored popovers and menus, dialogs, confirm, toasts and tooltips.
import {
  type ComponentType,
  type CSSProperties,
  memo,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon, type IconName, Kbd } from "../icons.tsx";
import { getActiveCssZoom, ShellContext, useFormTier } from "../shell/context.ts";
import { getInputModality, readSafeAreaInsets, triggerHaptic } from "../shell/environment.ts";
import { getKeyboardState, isEditableElement } from "../shell/keyboard.ts";
import { isKeyboardAnimating, subscribeKeyboardAnimating } from "../shell/keyboard-anim-state.ts";
import { BottomSheet, rubberBandOffset } from "./BottomSheet.tsx";
import { watchEmbeddedFocus } from "./embedded-focus.ts";
import { motionTime } from "./gesture-motion.ts";
import { HoverCardLayer, hoverCard } from "./HoverCard.tsx";
import {
  DismissContext,
  dismissHandlers,
  OverlayContext,
  OverlayStackContext,
  OverlayToastContext,
} from "./overlay-context.ts";
import { watchSingleTouch } from "./single-touch.ts";

export function MenuIcon({ name }: { name: IconName }) {
  return (
    <span className="mi-icon-slot" aria-hidden="true">
      <Icon name={name} cls="sm" />
    </span>
  );
}

export interface MenuItem {
  label?: string;
  sub?: string;
  icon?: IconName;
  mark?: ReactNode;
  kbd?: string | undefined;
  /** Right-aligned hint (e.g. a count). */
  r?: string;
  /** Full, wrapping value shown alongside an action without changing its accessible name. */
  preview?: string;
  run?: () => void;
  /** true, or the reason it is unavailable (shown as the item's subline). */
  disabled?: boolean | string;
  danger?: boolean;
  checked?: boolean;
  sep?: boolean;
  group?: string;
  more?: boolean;
  /** Drill-in child items rendered inside the same menu popover or mobile sheet with a back header. */
  submenu?: MenuItem[] | (() => MenuItem[]);
}

type Side = "top" | "bottom" | "right" | "left";
type Align = "start" | "end" | "center";
export interface PopOptions {
  cls?: string;
  side?: Side;
  align?: Align;
  role?: "menu" | "dialog";
  focus?: boolean;
  /** Keep any currently open popover/sheet mounted underneath and stack this overlay on top (LIFO). */
  stack?: boolean;
  /** Anchor to viewport coordinates (e.g. pointer context menus) instead of the anchor element's box. */
  point?: { x: number; y: number };
  /** Keep the initial horizontal anchor center stable across anchor resizes (e.g. live model/effort chip edits). */
  lockX?: boolean;
  /** Clicking the same anchor while its popover is already open dismisses it instead of reopening. */
  toggle?: boolean;
  /** Re-resolve the anchor if the original element unmounts mid-session (e.g. avatar moving between dock, rail, and topbar). */
  resolveAnchor?: () => { anchor: HTMLElement; side?: Side; align?: Align } | null;
  onClose?: () => void;
}
interface DialogOptions {
  title: string;
  /** An illustrated dialog stays centered at every viewport size. */
  illustration?: ComponentType | undefined;
  sub?: ReactNode;
  cls?: string;
  /** Rendered inside .dlg-f. */
  foot?: (close: () => void) => ReactNode;
  sticky?: boolean;
  /** Whether clicking the backdrop or swiping down the mobile sheet handle dismisses the dialog (defaults to `!sticky`). */
  closable?: boolean;
  /** Invoked once when the dialog is dismissed or closed. */
  onClose?: () => void;
}
interface ToastOptions {
  kind?: "ok" | "err" | "info";
  action?: { label: string; run: () => void };
  ms?: number;
  /** Full detail (for example an absolute path) exposed as the message tooltip while the visible copy stays short. */
  detail?: string;
  /** Idempotent action toasts sharing a key refresh one toast instead of stacking (distinct undo toasts omit it). */
  dedupeKey?: string;
}
interface ConfirmOptions extends Pick<DialogOptions, "illustration"> {
  title: string;
  body?: ReactNode;
  ok?: string;
  danger?: boolean;
  /** Optional "Don't show again" switch rendered inside the confirm dialog; invoked only when confirmed. */
  dontAskAgain?: {
    label: string;
    onConfirmSkip: () => void;
  };
}

interface PopEntry {
  kind: "pop";
  id: number;
  anchor: HTMLElement;
  opts: PopOptions;
  render: (close: () => void) => ReactNode;
}
export interface DialogEntry {
  kind: "dlg";
  id: number;
  opts: DialogOptions;
  render: (close: () => void) => ReactNode;
}
type Entry = PopEntry | DialogEntry;

// Nested readers and draft forms can consume a user dismissal before their
// owning dialog leaves. A successful save can still call the explicit close.
export function useDialogDismiss(handler: (() => boolean) | undefined) {
  const entry = useContext(DismissContext);
  useLayoutEffect(() => {
    if (!entry || !handler) return;
    dismissHandlers.set(entry, handler);
    return () => {
      if (dismissHandlers.get(entry) === handler) dismissHandlers.delete(entry);
    };
  }, [entry, handler]);
}

type ToastLeaveReason = "auto" | "dismiss" | "overflow" | "swipe";

interface Toast {
  id: number;
  msg: string;
  opts: ToastOptions;
  ms: number;
  leaving?: boolean;
  leaveReason?: ToastLeaveReason;
  leaveDepth?: number;
  leaveDragY?: number;
}

interface ToastTimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  remaining: number;
  startedAt: number | null;
}

const TOAST_MS_DEFAULT = 2200;
const TOAST_MS_ERROR = 3400;
const TOAST_MS_ACTION = 3500;
const TOAST_EXIT_MS = 190;
const TOAST_RESUME_MIN_MS = 380;
const TOAST_MAX_VISIBLE = 3;
const TOAST_STACK_GAP = 8;
const TOAST_STACK_PEEK = 7;
const TOAST_FALLBACK_HEIGHT = 36;
const TOAST_SWIPE_DISMISS_PX = 28;
const TOAST_SWIPE_DISMISS_VELOCITY = 0.35;

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function toElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function hasScrolledInnerContainer(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = toElement(target);
  while (node && node !== boundary) {
    if (node.scrollTop > 0) return true;
    node = node.parentElement;
  }
  return boundary.scrollTop > 0;
}

function stripCloneSemantics(root: HTMLElement) {
  root.dataset.overlayExit = "true";
  root.setAttribute("aria-hidden", "true");
  root.inert = true;
  root.style.pointerEvents = "none";
  const scrub = (el: Element) => {
    el.removeAttribute("id");
    el.removeAttribute("role");
    el.removeAttribute("aria-modal");
    el.removeAttribute("data-dlg-id");
    el.removeAttribute("data-pop-id");
    el.removeAttribute("data-testid");
  };
  scrub(root);
  for (const child of root.querySelectorAll(
    "[id], [role], [aria-modal], [data-dlg-id], [data-pop-id], [data-testid]",
  )) {
    scrub(child);
  }
}

/**
 * Plays a GPU-composited exit animation on a detached visual clone right before React unmounts
 * the real overlay synchronously. Preserves zero-delay unmount semantics, immediate focus recovery,
 * and clean accessibility while giving dialogs & mobile Popover sheets fluid exit motion.
 */
function animateOverlayExit(kind: "pop" | "dlg", id: number) {
  if (typeof document === "undefined" || prefersReducedMotion()) return;
  if (typeof Element === "undefined" || typeof Element.prototype.animate !== "function") return;

  if (kind === "dlg") {
    const root = document.querySelector<HTMLElement>(`.veil[data-dlg-id="${id}"]`);
    const box = root?.querySelector<HTMLElement>(".dlg");
    if (!root || !box) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const isMobileSheet = box.classList.contains("is-mobile-sheet");
    const exitVy = Number.parseFloat(box.dataset.exitVy ?? "") || 0;
    const exitDragY = Number.parseFloat(box.dataset.exitDragY ?? "") || 0;
    const startTransform = getComputedStyle(box).transform || "none";
    const rawVeilOp = Number.parseFloat(getComputedStyle(root).opacity);
    const startVeilOpacity = Number.isFinite(rawVeilOp) ? rawVeilOp : 1;

    const clone = root.cloneNode(true) as HTMLElement;
    stripCloneSemantics(clone);
    clone.style.animation = "none";
    clone.style.transition = "none";
    const cloneBox = clone.querySelector<HTMLElement>(".dlg");
    if (!cloneBox) return;
    cloneBox.style.animation = "none";
    cloneBox.style.transition = "none";
    document.body.appendChild(clone);

    let duration: number;
    let boxAnim: Animation;
    if (isMobileSheet) {
      const travel = Math.max(Math.round(rect.height + 36), 180);
      const remaining = Math.max(40, travel - Math.max(0, exitDragY));
      duration =
        exitVy > 0.4
          ? Math.round(Math.min(220, Math.max(130, remaining / Math.max(0.9, exitVy * 1.15))))
          : Math.round(Math.min(240, Math.max(180, 155 + rect.height * 0.14)));
      const easing = exitVy > 0.4 ? "cubic-bezier(0.18, 0.82, 0.3, 1)" : "cubic-bezier(0.22, 0, 0.12, 1)";
      boxAnim = cloneBox.animate([{ transform: startTransform }, { transform: `translate3d(0, ${travel}px, 0)` }], {
        duration,
        easing,
        fill: "forwards",
      });
    } else {
      duration = 150;
      boxAnim = cloneBox.animate(
        [
          { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          { opacity: 0, transform: "translate3d(0, 8px, 0) scale(0.975)" },
        ],
        { duration, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" },
      );
    }
    clone.animate([{ opacity: startVeilOpacity }, { opacity: 0 }], {
      duration: Math.round(duration * 0.9),
      easing: "cubic-bezier(0.2, 0, 0, 1)",
      fill: "forwards",
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(guard);
      clone.remove();
    };
    const guard = setTimeout(cleanup, duration + 90);
    boxAnim.onfinish = cleanup;
    boxAnim.oncancel = cleanup;
    return;
  }

  const root = document.querySelector<HTMLElement>(`[data-pop-id="${id}"]`);
  if (!root) return;

  if (root.classList.contains("pop-rsheet-host")) {
    const sheet = root.querySelector<HTMLElement>(".rsheet");
    const scrim = root.querySelector<HTMLElement>(".rsheet-scrim");
    if (!sheet) return;
    const rect = sheet.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const exitVy = Number.parseFloat(sheet.dataset.exitVy ?? "") || 0;
    const startTransform = getComputedStyle(sheet).transform || "none";
    const rawScrimOp = scrim ? Number.parseFloat(getComputedStyle(scrim).opacity) : 1;
    const startScrimOpacity = Number.isFinite(rawScrimOp) ? rawScrimOp : 1;

    const clone = root.cloneNode(true) as HTMLElement;
    stripCloneSemantics(clone);
    const cloneSheet = clone.querySelector<HTMLElement>(".rsheet");
    const cloneScrim = clone.querySelector<HTMLElement>(".rsheet-scrim");
    if (!cloneSheet) return;
    cloneSheet.style.transition = "none";
    cloneSheet.style.animation = "none";
    if (cloneScrim) cloneScrim.style.transition = "none";
    document.body.appendChild(clone);

    const travel = Math.max(Math.round(rect.height + 36), 160);
    const duration =
      exitVy > 0.4
        ? Math.round(Math.min(210, Math.max(130, travel / Math.max(0.95, exitVy * 1.15))))
        : Math.round(Math.min(230, Math.max(175, 150 + rect.height * 0.14)));
    const easing = exitVy > 0.4 ? "cubic-bezier(0.18, 0.82, 0.3, 1)" : "cubic-bezier(0.22, 0, 0.12, 1)";
    const sheetAnim = cloneSheet.animate(
      [{ transform: startTransform }, { transform: "translate3d(0, calc(100% + var(--sheet-float, 0px) + 32px), 0)" }],
      { duration, easing, fill: "forwards" },
    );
    cloneScrim?.animate([{ opacity: startScrimOpacity }, { opacity: 0 }], {
      duration: Math.round(duration * 0.88),
      easing: "cubic-bezier(0.2, 0, 0, 1)",
      fill: "forwards",
    });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(guard);
      clone.remove();
    };
    const guard = setTimeout(cleanup, duration + 90);
    sheetAnim.onfinish = cleanup;
    sheetAnim.oncancel = cleanup;
    return;
  }

  const rect = root.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;
  const clone = root.cloneNode(true) as HTMLElement;
  stripCloneSemantics(clone);
  clone.style.animation = "none";
  clone.style.transition = "none";
  document.body.appendChild(clone);
  const current = getComputedStyle(root);
  const duration = motionTime(current, "--motion-feedback", 120);
  const popAnim = clone.animate(
    [
      { opacity: current.opacity || "1", transform: current.transform || "none" },
      { opacity: 0, transform: "translate(var(--pop-enter-x, 0px), var(--pop-enter-y, 0px)) scale(0.975)" },
    ],
    { duration, easing: "cubic-bezier(0.2, 0, 0, 1)", fill: "forwards" },
  );
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    clearTimeout(guard);
    clone.remove();
  };
  const guard = setTimeout(cleanup, duration + 80);
  popAnim.onfinish = cleanup;
  popAnim.oncancel = cleanup;
}

export interface Overlays {
  popover(anchor: HTMLElement, render: (close: () => void) => ReactNode, opts?: PopOptions): () => void;
  menu(anchor: HTMLElement, items: MenuItem[], opts?: PopOptions): () => void;
  dialog(render: (close: () => void) => ReactNode, opts: DialogOptions): () => void;
  confirm(opts: ConfirmOptions): Promise<boolean>;
  toast(msg: string, opts?: ToastOptions): void;
  closeAll(): void;
  hasOverlay(): boolean;
}

export function useOverlays(): Overlays {
  const o = useContext(OverlayContext);
  if (!o) throw new Error("OverlayProvider missing");
  return o;
}

export function useOptionalOverlays(): Overlays | null {
  return useContext(OverlayContext);
}

function safeArea() {
  const s = readSafeAreaInsets();
  const kb = getKeyboardState();
  return {
    l: s.left,
    r: s.right,
    t: s.top,
    b: Math.max(kb.open ? 0 : s.bottom, kb.inset),
    rawBottom: s.bottom,
    kbOpen: kb.open,
  };
}

function viewportBounds(safe: ReturnType<typeof safeArea>, z = 1): { top: number; bottom: number; vvTop: number } {
  const ih = innerHeight / z;
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  const vvTop = vv ? Math.max(0, (vv.offsetTop || 0) / z) : 0;
  const vvH = vv ? vv.height / z : ih;
  const top = vvTop + 8 + safe.t;
  const bottom = Math.min(ih - safe.b, vvTop + vvH - (safe.kbOpen ? 0 : safe.rawBottom)) - 8;
  return { top, bottom, vvTop };
}

/** Places a fixed element next to an anchor rect, flipping and clamping max-height on all 4 sides to stay in the viewport. */
export function place(
  el: HTMLElement,
  r: DOMRect,
  align: Align = "start",
  side: Side = "bottom",
  lockedSide?: "top" | "bottom" | null,
): "top" | "bottom" | "left" | "right" {
  const z = getActiveCssZoom();
  const lr =
    z === 1
      ? r
      : {
          left: r.left / z,
          top: r.top / z,
          right: r.right / z,
          bottom: r.bottom / z,
          width: r.width / z,
          height: r.height / z,
        };
  const vpW = innerWidth / z;
  const w = el.offsetWidth;
  const safe = safeArea();
  const minX = 8 + safe.l;
  const maxX = Math.max(minX, vpW - safe.r - w - 8);
  const { top: minY, bottom: maxBottom, vvTop } = viewportBounds(safe, z);
  const availTotalH = Math.max(120, Math.floor(maxBottom - minY));

  const prevScrollTop = el.scrollTop;
  const prevScrollLeft = el.scrollLeft;
  // On compact tablets the viewport often shifts a menu away from its
  // nominal alignment. Keep the hinge at the actual button after clamping.
  const tablet = document.documentElement.dataset.formFactor === "tablet";
  if (!tablet) el.style.transformOrigin = "";

  if (side === "right" || side === "left") {
    el.style.maxHeight = `${availTotalH}px`;
    const sh = el.offsetHeight;
    const maxY = Math.max(minY, maxBottom - sh);
    const after = vpW - safe.r - lr.right - 14;
    const before = lr.left - safe.l - 14;
    const preferred = side === "right" ? after : before;
    const opposite = side === "right" ? before : after;
    const placed = preferred < w && opposite > preferred ? (side === "right" ? "left" : "right") : side;
    const x = placed === "right" ? lr.right + 6 : lr.left - w - 6;
    const y = align === "end" ? lr.bottom - sh : align === "center" ? lr.top + lr.height / 2 - sh / 2 : lr.top;
    el.style.left = `${Math.min(Math.max(minX, x), maxX)}px`;
    el.style.bottom = "";
    const top = Math.min(Math.max(minY, y), maxY);
    el.style.top = `${top}px`;
    if (tablet) {
      const center = Math.min(sh, Math.max(0, lr.top + lr.height / 2 - top));
      el.style.transformOrigin = `${placed === "right" ? "left" : "right"} ${center}px`;
    }
    if (el.scrollTop !== prevScrollTop) el.scrollTop = prevScrollTop;
    if (el.scrollLeft !== prevScrollLeft) el.scrollLeft = prevScrollLeft;
    return placed;
  }

  el.style.maxHeight = `${availTotalH}px`;
  const naturalH = el.offsetHeight;
  const spaceBelow = Math.max(0, Math.floor(maxBottom - (lr.bottom + 6)));
  const spaceAbove = Math.max(0, Math.floor(lr.top - 6 - minY));
  // Preserve the chosen vertical side while dynamic filtering shrinks/grows a popover unless
  // the locked side drops below a usable height, preventing mid-typing jumps across the anchor.
  const chosenSide: "top" | "bottom" =
    lockedSide && (lockedSide === "top" ? spaceAbove >= 120 : spaceBelow >= 120)
      ? lockedSide
      : side === "top"
        ? naturalH <= spaceAbove || spaceAbove >= spaceBelow
          ? "top"
          : "bottom"
        : naturalH <= spaceBelow || spaceBelow >= spaceAbove
          ? "bottom"
          : "top";
  const chosenSpace = chosenSide === "top" ? spaceAbove : spaceBelow;
  if (chosenSpace >= 120) {
    el.style.maxHeight = `${Math.min(availTotalH, chosenSpace)}px`;
  }
  const sh = el.offsetHeight;
  const maxY = Math.max(minY, maxBottom - sh);
  const rawY = chosenSide === "top" ? lr.top - sh - 6 : lr.bottom + 6;
  const y = Math.min(Math.max(minY, rawY), maxY);
  let x = align === "end" ? lr.right - w : align === "center" ? lr.left + lr.width / 2 - w / 2 : lr.left;
  x = Math.min(Math.max(minX, x), maxX);
  el.style.left = `${x}px`;
  if (tablet) {
    const center = Math.min(w, Math.max(0, lr.left + lr.width / 2 - x));
    el.style.transformOrigin = `${center}px ${chosenSide === "top" ? "bottom" : "top"}`;
  }
  if (chosenSide === "top" && chosenSpace >= 120 && z === 1 && vvTop === 0) {
    // Pin top-anchored popovers from their bottom edge so smooth height transitions
    // (tabs, category filters, inline drawers) glide upward without ResizeObserver jitter.
    const anchorBottom = Math.min(maxBottom, lr.top - 6);
    el.style.top = "auto";
    el.style.bottom = `${Math.max(8 + safe.b, innerHeight - anchorBottom)}px`;
  } else {
    el.style.bottom = "";
    el.style.top = `${y}px`;
  }
  if (el.scrollTop !== prevScrollTop) el.scrollTop = prevScrollTop;
  if (el.scrollLeft !== prevScrollLeft) el.scrollLeft = prevScrollLeft;
  return chosenSide;
}

function Popover({ entry, close, zIndex }: { entry: PopEntry; close: (silent?: boolean) => void; zIndex: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const t = useT();
  const shell = useContext(ShellContext);
  const mobileSheet = useFormTier() === "mobile";
  const { anchor, opts } = entry;
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let activeAnchor = anchor;
    let activeSide = opts.side;
    let activeAlign = opts.align;
    let lockedX: number | null = null;
    let lockedSide: "top" | "bottom" | null = null;
    const ro = new ResizeObserver(() => reposition(false));
    const bindAnchor = (node: HTMLElement) => {
      if (opts.point || !node.isConnected) return;
      node.setAttribute("aria-expanded", "true");
      node.closest(".row")?.classList.add("menu-open");
      ro.observe(node);
    };
    const unbindAnchor = (node: HTMLElement) => {
      if (opts.point) return;
      ro.unobserve(node);
      if (node.isConnected) {
        node.setAttribute("aria-expanded", "false");
        node.closest(".row")?.classList.remove("menu-open");
      }
    };
    const ensureAnchor = (): boolean => {
      if (activeAnchor.isConnected) return true;
      const resolved = opts.resolveAnchor?.();
      if (!resolved || !resolved.anchor.isConnected) return false;
      unbindAnchor(activeAnchor);
      activeAnchor = resolved.anchor;
      entry.anchor = activeAnchor;
      if (resolved.side) activeSide = resolved.side;
      if (resolved.align) activeAlign = resolved.align;
      lockedSide = null;
      lockedX = null;
      bindAnchor(activeAnchor);
      return true;
    };
    const reposition = (resetLock = false) => {
      if (mobileSheet) return;
      if (!ensureAnchor()) return close(true);
      if (resetLock) lockedSide = null;
      const rect = opts.point ? new DOMRect(opts.point.x, opts.point.y, 0, 0) : activeAnchor.getBoundingClientRect();
      let placed: "top" | "bottom" | "left" | "right";
      if (opts.lockX && !opts.point) {
        if (resetLock || lockedX === null) {
          lockedX =
            activeAlign === "end" ? rect.right : activeAlign === "center" ? rect.left + rect.width / 2 : rect.left;
        }
        placed = place(el, new DOMRect(lockedX, rect.top, 0, rect.height), activeAlign, activeSide, lockedSide);
      } else {
        placed = place(el, rect, activeAlign, activeSide, lockedSide);
      }
      if (lockedSide === null && (placed === "top" || placed === "bottom")) {
        lockedSide = placed;
      }
      el.dataset.side = placed;
      el.dataset.align = activeAlign ?? "start";
    };
    let pendingKbReposition = false;
    const onResize = () => {
      if (isKeyboardAnimating()) {
        pendingKbReposition = true;
        return;
      }
      pendingKbReposition = false;
      reposition(true);
    };
    let reanchorRaf1 = 0;
    let reanchorRaf2 = 0;
    let reanchorTimer: ReturnType<typeof setTimeout> | null = null;
    const cancelReanchorFollowups = () => {
      if (reanchorRaf1) cancelAnimationFrame(reanchorRaf1);
      if (reanchorRaf2) cancelAnimationFrame(reanchorRaf2);
      if (reanchorTimer) clearTimeout(reanchorTimer);
      reanchorRaf1 = 0;
      reanchorRaf2 = 0;
      reanchorTimer = null;
    };
    const onReanchor = () => {
      reposition(true);
      cancelReanchorFollowups();
      // Follow layout & shell column transitions (e.g. toggling Navigation rail 0px -> 54px)
      // because an anchor moving horizontally without changing its own box size won't trigger ResizeObserver.
      reanchorRaf1 = requestAnimationFrame(() => {
        reanchorRaf1 = 0;
        reposition(true);
        reanchorRaf2 = requestAnimationFrame(() => {
          reanchorRaf2 = 0;
          reposition(true);
        });
      });
      reanchorTimer = setTimeout(() => {
        reanchorTimer = null;
        reposition(true);
      }, 220);
    };
    const stopKbAnim = subscribeKeyboardAnimating((animating) => {
      if (!animating && pendingKbReposition) {
        pendingKbReposition = false;
        reposition(true);
      }
    });
    const onScroll = (e: Event) => {
      const target = e.target;
      // Scrolling inside the popover itself (or any sibling container that does not contain the anchor)
      // cannot move the anchor; re-placing would temporarily expand maxHeight and reset scrollTop.
      if (target instanceof Node && el.contains(target)) return;
      if (!opts.point && target instanceof Node && target !== document && !target.contains(activeAnchor)) return;
      reposition(false);
    };
    const onObserve = () => reposition(false);
    ro.observe(el);
    bindAnchor(activeAnchor);
    reposition(true);
    addEventListener("resize", onResize);
    addEventListener("ramulus:zoom-change", onResize);
    addEventListener("ramulus:reanchor", onReanchor);
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!mobileSheet) {
      document.addEventListener("scroll", onScroll, true);
      vv?.addEventListener("resize", onResize);
      vv?.addEventListener("scroll", onObserve);
    }
    if (opts.focus !== false) {
      const isVirtualKbd = document.documentElement.dataset.kbdMode === "virtual";
      if (mobileSheet) {
        // On touch bottom sheets, only auto-focus explicit [autofocus] fields; otherwise focus the sheet
        // container silently so Escape works without painting a sticky green focus ring on the first row.
        const auto = el.querySelector<HTMLElement>("[autofocus]");
        (auto ?? el).focus({ preventScroll: true });
      } else {
        const selector = isVirtualKbd
          ? "[autofocus],.mi:not([aria-disabled=true]),button"
          : "input,textarea,.mi:not([aria-disabled=true]),button";
        const first = el.querySelector<HTMLElement>(selector);
        first?.focus({ preventScroll: true });
      }
    }
    return () => {
      cancelReanchorFollowups();
      stopKbAnim();
      ro.disconnect();
      removeEventListener("resize", onResize);
      removeEventListener("ramulus:zoom-change", onResize);
      removeEventListener("ramulus:reanchor", onReanchor);
      if (!mobileSheet) {
        document.removeEventListener("scroll", onScroll, true);
        vv?.removeEventListener("resize", onResize);
        vv?.removeEventListener("scroll", onObserve);
      }
      unbindAnchor(activeAnchor);
    };
  }, [anchor, entry, opts, close, mobileSheet]);

  if (mobileSheet) {
    return (
      <div
        className="pop-rsheet-host"
        data-pop-id={entry.id}
        style={{ position: "fixed", top: 0, left: 0, width: 0, height: 0, zIndex }}
      >
        <BottomSheet
          open
          autoHeight
          layer="popover"
          closeOnEscape={false}
          onClose={() => close()}
          ariaLabel={opts.role === "menu" ? t("mob.actions") : t("mob.moreActions")}
          role={opts.role ?? "dialog"}
          cls="pop-rsheet"
          closeLabel={t("common.close")}
          grabberLabel={t("common.close")}
          onHaptic={(cue) => triggerHaptic(shell?.platform, shell?.ui, cue)}
        >
          <div
            ref={ref}
            tabIndex={-1}
            className={`pop is-sheet${opts.cls ? ` ${opts.cls}` : ""}`}
            style={{
              position: "static",
              inset: "auto",
              width: "100%",
              minWidth: 0,
              maxWidth: "none",
              maxHeight: "none",
              padding: 0,
              border: 0,
              borderRadius: 0,
              background: "transparent",
              boxShadow: "none",
              overflow: "visible",
              animation: "none",
              backdropFilter: "none",
              WebkitBackdropFilter: "none",
              outline: "none",
            }}
          >
            {entry.render(() => close())}
          </div>
        </BottomSheet>
      </div>
    );
  }

  return (
    <div
      ref={ref}
      className={`pop ${opts.cls ?? ""}`}
      role={opts.role ?? "dialog"}
      style={{ left: -9999, top: -9999, zIndex }}
      data-pop-id={entry.id}
    >
      {entry.render(() => close())}
    </div>
  );
}

interface MenuTrailLevel {
  label: string;
  items: MenuItem[];
  returnIndex: number;
}

/** Drops leading, trailing, and consecutive menu separators so conditional builders never emit stray dividers. */
export function normalizeMenuItems(items: readonly MenuItem[]): MenuItem[] {
  const out: MenuItem[] = [];
  for (const item of items) {
    if (item.sep) {
      if (out.length === 0 || out[out.length - 1]?.sep) continue;
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1]?.sep) out.pop();
  return out;
}

/**
 * Folds 2+ related menu items into a single drill-in submenu row.
 * Returns `[]` when empty and inlines the sole action when only 1 actionable item exists,
 * preventing pointless 1-item submenus.
 */
export function foldSubmenu(
  label: string,
  icon: IconName,
  items: readonly MenuItem[],
  opts?: Pick<MenuItem, "r" | "sub" | "disabled">,
): MenuItem[] {
  const normalized = normalizeMenuItems(items);
  const actionable = normalized.filter((item) => !item.sep && !item.group);
  if (actionable.length === 0) return [];
  if (actionable.length === 1 && actionable[0]) return [actionable[0]];
  return [{ label, icon, ...opts, submenu: normalized }];
}

export function MenuBody({ items, close }: { items: MenuItem[]; close: () => void }) {
  const shell = useContext(ShellContext);
  const t = useT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [trail, setTrail] = useState<MenuTrailLevel[]>([]);
  const [navDir, setNavDir] = useState<"init" | "forward" | "back">("init");
  const prevDepthRef = useRef(0);
  const sheetScroll = useRef<number[]>([]);
  const pendingReturnIdxRef = useRef<number | null>(null);

  const activeLevel = trail[trail.length - 1] ?? null;
  const visibleItems = useMemo(() => normalizeMenuItems(activeLevel ? activeLevel.items : items), [activeLevel, items]);

  const openSubmenu = useCallback(
    (item: MenuItem, index: number) => {
      if (!item.submenu || item.disabled) return;
      const childItems = typeof item.submenu === "function" ? item.submenu() : item.submenu;
      triggerHaptic(shell?.platform, shell?.ui, "selection");
      const scroller = bodyRef.current?.closest<HTMLElement>(".rsheet-body");
      if (scroller) sheetScroll.current.push(scroller.scrollTop);
      setNavDir("forward");
      setTrail((prev) => [...prev, { label: item.label ?? "", items: childItems, returnIndex: index }]);
    },
    [shell],
  );

  const goBack = useCallback(() => {
    setNavDir("back");
    setTrail((prev) => {
      if (!prev.length) return prev;
      const last = prev[prev.length - 1];
      pendingReturnIdxRef.current = last ? last.returnIndex : null;
      return prev.slice(0, -1);
    });
    triggerHaptic(shell?.platform, shell?.ui, "selection");
  }, [shell]);

  useLayoutEffect(() => {
    const prevDepth = prevDepthRef.current;
    prevDepthRef.current = trail.length;
    if (prevDepth === trail.length) return;
    const el = bodyRef.current;
    if (!el) return;
    const isTouchSheet = Boolean(el.closest(".pop.is-sheet")) || document.documentElement.dataset.kbdMode === "virtual";
    if (isTouchSheet) {
      const scroller = el.closest<HTMLElement>(".rsheet-body");
      if (scroller) scroller.scrollTop = trail.length > prevDepth ? 0 : (sheetScroll.current.pop() ?? 0);
      pendingReturnIdxRef.current = null;
      return;
    }
    if (trail.length > prevDepth) {
      const first = el.querySelector<HTMLElement>(".mi:not([aria-disabled=true])");
      first?.focus({ preventScroll: true });
    } else {
      const idx = pendingReturnIdxRef.current;
      pendingReturnIdxRef.current = null;
      const target =
        idx !== null
          ? el.querySelector<HTMLElement>(`.mi[data-menu-idx="${idx}"]`)
          : el.querySelector<HTMLElement>(".mi:not([aria-disabled=true])");
      target?.focus({ preventScroll: true });
    }
  }, [trail.length]);

  return (
    <div
      ref={bodyRef}
      key={`${trail.length}-${navDir}`}
      className={`m-body${navDir === "forward" && trail.length > 0 ? " is-sub" : navDir === "back" ? " is-back" : ""}`}
    >
      {activeLevel ? (
        <div className="m-subhead">
          <button
            type="button"
            className="ibtn sm m-subhead-back"
            aria-label={t("browser.backMenu")}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "Backspace") {
                e.preventDefault();
                e.stopPropagation();
                goBack();
              }
            }}
            onClick={goBack}
          >
            <Icon name="left" cls="sm" />
          </button>
          <span className="ell">{activeLevel.label}</span>
        </div>
      ) : null}
      {visibleItems.map((it, i) => {
        const key = `${trail.length}-${i}-${it.label ?? it.group ?? "sep"}`;
        if (it.sep) return <hr key={key} className="msep" />;
        if (it.group)
          return (
            <div key={key} className="mgroup">
              {it.group}
            </div>
          );
        const reason = typeof it.disabled === "string" ? it.disabled : "";
        const sub = it.sub || reason;
        const hasSubmenu = Boolean(it.submenu);
        return (
          <button
            key={key}
            type="button"
            data-menu-idx={i}
            className={`mi${sub ? " opt" : ""}${it.preview ? " has-preview" : ""}${it.danger ? " danger" : ""}`}
            {...(it.checked === undefined
              ? { role: "menuitem" }
              : { role: "menuitemradio", "aria-checked": it.checked })}
            aria-haspopup={hasSubmenu ? "menu" : undefined}
            aria-disabled={it.disabled ? true : undefined}
            title={reason || undefined}
            aria-description={it.preview}
            onKeyDown={(e) => {
              if (trail.length > 0 && (e.key === "ArrowLeft" || e.key === "Backspace")) {
                e.preventDefault();
                e.stopPropagation();
                goBack();
                return;
              }
              if (hasSubmenu && e.key === "ArrowRight" && !it.disabled) {
                e.preventDefault();
                e.stopPropagation();
                openSubmenu(it, i);
              }
            }}
            onClick={() => {
              if (it.disabled) return;
              if (hasSubmenu) {
                openSubmenu(it, i);
                return;
              }
              triggerHaptic(shell?.platform, shell?.ui, it.danger ? "warning" : "selection");
              close();
              it.run?.();
            }}
          >
            {it.icon ? <MenuIcon name={it.icon} /> : it.mark}
            {it.preview ? (
              <span className="mi-value">
                <span>{it.label}</span>
                <code dir="ltr" aria-hidden="true">
                  {it.preview}
                </code>
              </span>
            ) : (
              <span className={sub ? "ot" : "grow ell"}>
                {sub ? (
                  <>
                    <b>{it.label}</b>
                    <small>{sub}</small>
                  </>
                ) : (
                  it.label
                )}
              </span>
            )}
            {it.kbd ? <Kbd k={it.kbd} /> : null}
            {it.checked !== undefined ? <Icon name="check" cls="sm ck" /> : null}
            {it.r ? <span className="r">{it.r}</span> : null}
            {it.more || hasSubmenu ? <Icon name="chev" cls="sm mi-more" /> : null}
          </button>
        );
      })}
    </div>
  );
}

interface DialogDragState {
  pointerId: number;
  source: "grab" | "head" | "body";
  startX: number;
  startY: number;
  lastY: number;
  lastTime: number;
  vy: number;
  effDy: number;
  engaged: boolean;
  moved: boolean;
}

const Dialog = memo(function Dialog({
  entry,
  close,
  zIndex,
}: {
  entry: DialogEntry;
  close: () => void;
  zIndex: number;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const veil = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DialogDragState | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const contactsRef = useRef<AbortController | undefined>(undefined);
  const activeAnimsRef = useRef<Animation[]>([]);
  const { opts } = entry;
  const Illustration = opts.illustration;
  const mobileTier = useFormTier() === "mobile" && !Illustration;

  const cancelDialogAnims = useCallback(() => {
    for (const anim of activeAnimsRef.current) {
      try {
        anim.cancel();
      } catch {
        // Animation already finished/cancelled
      }
    }
    activeAnimsRef.current = [];
    if (box.current) delete box.current.dataset.sheetAnimating;
  }, []);

  useEffect(
    () => () => {
      contactsRef.current?.abort();
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      cancelDialogAnims();
    },
    [cancelDialogAnims],
  );

  useLayoutEffect(() => {
    const d = box.current;
    if (!d) return;
    const ret = document.activeElement as HTMLElement | null;
    // On touch/virtual keyboard devices, avoid aggressively popping the soft keyboard on dialog open unless autofocus is explicit.
    const isVirtualKbd = document.documentElement.dataset.kbdMode === "virtual";
    const explicitAuto = d.querySelector<HTMLElement>("[autofocus]");
    const f = isVirtualKbd
      ? explicitAuto
      : (explicitAuto ?? d.querySelector<HTMLElement>(".dlg-b input,.dlg-b textarea,.dlg-b select,.dlg-f .primary"));
    f?.focus({ preventScroll: true });

    // Smooth GPU sheet rise on mobile (distance-adaptive, blur-paused, cancellable by keyboard-motion if autofocus opens IME).
    if (
      mobileTier &&
      d.offsetHeight > 0 &&
      typeof d.animate === "function" &&
      !prefersReducedMotion() &&
      !isKeyboardAnimating()
    ) {
      const h = Math.min(Math.max(d.offsetHeight + 28, 200), 480);
      const duration = Math.round(Math.min(340, Math.max(240, 210 + h * 0.22)));
      d.dataset.sheetAnimating = "true";
      const enterAnim = d.animate([{ transform: `translate3d(0, ${h}px, 0)` }, { transform: "translate3d(0, 0, 0)" }], {
        id: "rm-sheet-enter",
        duration,
        easing: "cubic-bezier(0.32, 0.72, 0, 1)",
      });
      const anims = [enterAnim];
      activeAnimsRef.current = anims;
      const done = () => {
        if (activeAnimsRef.current !== anims) return;
        activeAnimsRef.current = [];
        delete d.dataset.sheetAnimating;
      };
      enterAnim.onfinish = done;
      enterAnim.oncancel = done;
    }

    return () => {
      const virtualKbd = document.documentElement.dataset.kbdMode === "virtual";
      if (!ret || !ret.isConnected || (virtualKbd && isEditableElement(ret))) return;
      // The app stays inert until OverlayProvider runs its effect. Returning
      // focus synchronously in that interval has no effect in Chromium.
      if (ret.closest(".app[inert]")) {
        requestAnimationFrame(() => {
          if (ret.isConnected && document.activeElement === document.body && !ret.closest("[inert]")) {
            ret.focus({ preventScroll: true });
          }
        });
      } else {
        ret.focus({ preventScroll: true });
      }
    };
  }, [mobileTier]);

  // Keep sticky dialog footers seamlessly transparent unless scrolled content actually sits beneath them.
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    let raf = 0;
    let observedChild: Element | null = null;
    const sync = () => {
      raf = 0;
      const more = el.scrollHeight - el.clientHeight - el.scrollTop > 2;
      if (more) el.setAttribute("data-scroll-more", "true");
      else el.removeAttribute("data-scroll-more");
    };
    const schedule = () => {
      if (raf) return;
      if (typeof requestAnimationFrame === "function") {
        raf = requestAnimationFrame(sync);
      } else {
        sync();
      }
    };
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    const syncObservedChild = () => {
      if (!ro) return;
      const first = el.firstElementChild;
      if (first === observedChild) return;
      if (observedChild) ro.unobserve(observedChild);
      observedChild = first;
      if (observedChild) ro.observe(observedChild);
    };
    ro?.observe(el);
    syncObservedChild();
    sync();
    el.addEventListener("scroll", schedule, { passive: true });
    const mo =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            syncObservedChild();
            schedule();
          })
        : null;
    mo?.observe(el, { childList: true, subtree: true });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      el.removeEventListener("scroll", schedule);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, []);

  const closable = opts.closable !== false && !opts.sticky;

  const setDraggingAttr = useCallback((active: boolean) => {
    if (box.current) {
      if (active) box.current.dataset.dragging = "true";
      else delete box.current.dataset.dragging;
    }
    if (veil.current) {
      if (active) veil.current.dataset.dragging = "true";
      else delete veil.current.dataset.dragging;
    }
  }, []);

  const resetDrag = useCallback(
    (animateBack = false, fromDy = 0, fromVeilOpacity?: string) => {
      contactsRef.current?.abort();
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      dragRef.current = null;
      setDraggingAttr(false);
      const d = box.current;
      const v = veil.current;
      if (d) {
        d.style.removeProperty("transform");
        d.style.removeProperty("transition");
      }
      if (v) {
        v.style.removeProperty("opacity");
        v.style.removeProperty("transition");
      }
      if (
        animateBack &&
        d &&
        Math.abs(fromDy) > 1 &&
        d.offsetHeight > 0 &&
        typeof d.animate === "function" &&
        !prefersReducedMotion()
      ) {
        cancelDialogAnims();
        const duration = Math.round(Math.min(280, Math.max(190, 185 + Math.abs(fromDy) * 0.35)));
        d.dataset.sheetAnimating = "true";
        const boxAnim = d.animate(
          [
            { transform: `translate3d(0, ${Math.round(fromDy * 10) / 10}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration, easing: "cubic-bezier(0.32, 0.72, 0, 1)" },
        );
        const anims: Animation[] = [boxAnim];
        if (v && fromVeilOpacity && typeof v.animate === "function") {
          const startOp = Number.parseFloat(fromVeilOpacity);
          if (Number.isFinite(startOp) && startOp < 0.99) {
            anims.push(
              v.animate([{ opacity: startOp }, { opacity: 1 }], {
                duration: Math.round(duration * 0.85),
                easing: "cubic-bezier(0.2, 0, 0, 1)",
              }),
            );
          }
        }
        activeAnimsRef.current = anims;
        const done = () => {
          if (activeAnimsRef.current !== anims) return;
          activeAnimsRef.current = [];
          delete d.dataset.sheetAnimating;
        };
        boxAnim.onfinish = done;
        boxAnim.oncancel = done;
      }
    },
    [cancelDialogAnims, setDraggingAttr],
  );

  const onDragStart = (e: ReactPointerEvent<HTMLElement>, source: "grab" | "head" | "body" = "grab") => {
    if (!mobileTier || !closable) return;
    if (dragRef.current || (e.pointerType === "touch" && e.isPrimary === false)) {
      resetDrag(false);
      return;
    }
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const target = toElement(e.target);
    if (source !== "body" && target?.closest("button, a, input, select, textarea")) return;
    if (source === "body") {
      if (
        target?.closest(
          "input, textarea, select, [contenteditable], [data-gesture-lock], .ptr-root, .swipe-row, .xterm, [role='slider']",
        )
      ) {
        return;
      }
      const bodyEl = body.current;
      if (!bodyEl || hasScrolledInnerContainer(e.target, bodyEl)) return;
    }
    cancelDialogAnims();
    if (e.pointerType === "touch" || source === "body") {
      const guard = watchSingleTouch(() => {
        const cur = dragRef.current;
        resetDrag(Boolean(cur?.moved), cur?.effDy ?? 0, veil.current?.style.opacity);
      });
      contactsRef.current = guard;
      if (source === "body") {
        const bodyTarget: HTMLElement = e.currentTarget;
        const { signal } = guard;
        const cancelIfUnengaged = () => {
          if (dragRef.current && !dragRef.current.engaged) resetDrag(false);
        };
        bodyTarget.addEventListener("scroll", cancelIfUnengaged, { capture: true, passive: true, signal });
        const finishUnengaged = (ev: PointerEvent) => {
          const drag = dragRef.current;
          if (drag && !drag.engaged && drag.pointerId === ev.pointerId) resetDrag(false);
        };
        window.addEventListener("pointerup", finishUnengaged, { passive: true, signal });
        window.addEventListener("pointercancel", finishUnengaged, { passive: true, signal });
        if (e.pointerType === "touch") {
          window.addEventListener(
            "touchend",
            (event) => {
              if (event.touches.length === 0) cancelIfUnengaged();
            },
            { passive: true, signal },
          );
          window.addEventListener("touchcancel", cancelIfUnengaged, { passive: true, signal });
          bodyTarget.addEventListener(
            "touchmove",
            (event) => {
              const point = event.touches[0];
              const drag = dragRef.current;
              if (!drag || !point || event.touches.length !== 1) return;
              if (!drag.engaged) {
                if (!event.cancelable || hasScrolledInnerContainer(event.target, bodyTarget)) {
                  resetDrag(false);
                  return;
                }
                const dx = point.clientX - drag.startX;
                const dy = point.clientY - drag.startY;
                if (dy < -6 || (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy))) {
                  resetDrag(false);
                  return;
                }
                if (dy > 8 && dy > Math.abs(dx) * 1.2) {
                  event.preventDefault();
                }
                return;
              }
              if (event.cancelable) {
                event.preventDefault();
              }
            },
            { passive: false, signal },
          );
        }
      }
    }
    const engaged = source !== "body";
    if (engaged) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic pointer events in tests may not support capture
      }
    }
    dragRef.current = {
      pointerId: e.pointerId,
      source,
      startX: e.clientX,
      startY: e.clientY,
      lastY: e.clientY,
      lastTime: e.timeStamp || performance.now(),
      vy: 0,
      effDy: 0,
      engaged,
      moved: false,
    };
  };

  const onDragMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;

    if (!d.engaged) {
      const bodyEl = body.current;
      if (!bodyEl || hasScrolledInnerContainer(e.target, bodyEl)) {
        resetDrag(false);
        return;
      }
      const dx = e.clientX - d.startX;
      const dy = e.clientY - d.startY;
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) {
        resetDrag(false);
        return;
      }
      if (dy < -6) {
        resetDrag(false);
        return;
      }
      if (dy > 8 && dy > Math.abs(dx) * 1.2) {
        d.engaged = true;
        d.moved = true;
        d.startY = e.clientY;
        d.lastY = e.clientY;
        d.lastTime = e.timeStamp || performance.now();
        d.vy = 0;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Synthetic pointer events in tests may not support capture
        }
        setDraggingAttr(true);
      }
      return;
    }

    const now = e.timeStamp || performance.now();
    const dt = Math.max(1, now - d.lastTime);
    const instantV = (e.clientY - d.lastY) / dt;
    d.vy = d.moved ? d.vy * 0.35 + instantV * 0.65 : instantV;
    d.lastY = e.clientY;
    d.lastTime = now;
    const rawDy = e.clientY - d.startY;
    if (Math.abs(rawDy) > 5) {
      d.moved = true;
      setDraggingAttr(true);
    }
    if (!d.moved) return;
    const effDy = rawDy >= 0 ? rawDy : -rubberBandOffset(-rawDy) * 0.4;
    d.effDy = effDy;
    const roundedDy = Math.round(effDy * 10) / 10;
    const applyFrame = () => {
      dragRafRef.current = null;
      if (!dragRef.current) return;
      if (box.current) {
        box.current.style.transition = "none";
        box.current.style.transform = `translate3d(0, ${roundedDy}px, 0)`;
      }
      if (veil.current) {
        const h = Math.max(240, box.current?.offsetHeight || 420);
        veil.current.style.transition = "none";
        veil.current.style.opacity = rawDy > 0 ? Math.max(0.15, 1 - rawDy / h).toFixed(3) : "1";
      }
    };
    if (typeof requestAnimationFrame === "function") {
      if (dragRafRef.current !== null) cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = requestAnimationFrame(applyFrame);
    } else {
      applyFrame();
    }
  };

  const onDragEnd = (e: ReactPointerEvent<HTMLElement>, cancelled = false) => {
    const d = dragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.engaged || !d.moved) {
      resetDrag(false);
      return;
    }
    const dy = e.clientY - d.startY;
    const vy = d.vy;
    const effDy = dy >= 0 ? dy : -rubberBandOffset(-dy) * 0.4;
    const fromVeilOpacity = veil.current?.style.opacity;

    if (!cancelled && (dy > 100 || (vy > 0.55 && dy > 28))) {
      if (dismissHandlers.get(entry)?.()) {
        resetDrag(true, effDy, fromVeilOpacity);
        return;
      }
      // Preserve live transform & veil opacity on DOM so OverlayProvider's detached exit clone
      // continues the dismiss fling cleanly from the exact finger release point and velocity.
      contactsRef.current?.abort();
      if (dragRafRef.current !== null) {
        cancelAnimationFrame(dragRafRef.current);
        dragRafRef.current = null;
      }
      dragRef.current = null;
      setDraggingAttr(false);
      if (box.current) {
        box.current.style.transform = `translate3d(0, ${Math.round(effDy * 10) / 10}px, 0)`;
        box.current.dataset.exitDragY = String(Math.round(effDy));
        box.current.dataset.exitVy = String(Math.round(vy * 1000) / 1000);
      }
      triggerHaptic(shell?.platform, shell?.ui, "light");
      close();
      return;
    }

    resetDrag(true, effDy, fromVeilOpacity);
  };

  return (
    <div
      ref={veil}
      className={`veil centered${mobileTier ? " is-mobile-dlg" : ""}`}
      data-dlg-id={entry.id}
      style={zIndex > 80 ? { zIndex } : undefined}
      onPointerDown={(e) => {
        if (e.target === veil.current && closable && !dismissHandlers.get(entry)?.()) close();
      }}
    >
      <div
        ref={box}
        className={`dlg${mobileTier ? " is-mobile-sheet" : ""}${Illustration ? " illustrated" : ""} ${opts.cls ?? ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={opts.title}
      >
        {mobileTier && closable ? (
          <div
            className="dlg-grab-zone"
            onPointerDown={(e) => onDragStart(e, "grab")}
            onPointerMove={onDragMove}
            onPointerUp={(e) => onDragEnd(e, false)}
            onPointerCancel={(e) => onDragEnd(e, true)}
          >
            <div className="pop-grab" aria-hidden="true" />
          </div>
        ) : null}
        <div
          className="dlg-h"
          onPointerDown={(e) => onDragStart(e, "head")}
          onPointerMove={onDragMove}
          onPointerUp={(e) => onDragEnd(e, false)}
          onPointerCancel={(e) => onDragEnd(e, true)}
        >
          {Illustration ? (
            <div className="dlg-illustration" aria-hidden="true">
              <Illustration />
            </div>
          ) : null}
          <h3>{opts.title}</h3>
          <button
            type="button"
            className="ibtn"
            aria-label={t("common.close")}
            onClick={() => {
              if (!dismissHandlers.get(entry)?.()) close();
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
        {opts.sub ? <div className="dlg-sub">{opts.sub}</div> : null}
        <div
          ref={body}
          className="dlg-b"
          onPointerDown={(e) => onDragStart(e, "body")}
          onPointerMove={onDragMove}
          onPointerUp={(e) => onDragEnd(e, false)}
          onPointerCancel={(e) => onDragEnd(e, true)}
        >
          <DismissContext.Provider value={entry}>{entry.render(close)}</DismissContext.Provider>
        </div>
        {opts.foot ? <div className="dlg-f">{opts.foot(close)}</div> : null}
      </div>
    </div>
  );
});

function FileTip({ path, location, detail }: { path: string; location: string; detail: string }) {
  const split = path.lastIndexOf("/") + 1;
  const name = path.slice(split);
  return (
    <>
      <span className="tip-file-icon" aria-hidden="true">
        <FileIcon name={name} />
      </span>
      <span className="tip-file-info">
        <span className="tip-file-name">
          <bdi>{name}</bdi>
          {location && <span className="tip-file-location num">{location}</span>}
        </span>
        {split > 0 && (
          <bdi className="tip-file-dir">
            {Array.from(path.slice(0, split).matchAll(/[^/]*\//g), (part) => (
              <span key={part.index}>
                {part[0]}
                <wbr />
              </span>
            ))}
          </bdi>
        )}
        {detail && <span className="ell">{detail}</span>}
      </span>
    </>
  );
}

function Tooltips() {
  const [tip, setTip] = useState<{
    text: string;
    kbd?: string;
    file?: { path: string; location: string };
    rect: DOMRect;
    rail: boolean;
  } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let timer = 0;
    let lastTouchAt = 0;
    let lastPointerType: "touch" | "mouse" = getInputModality().lastInput === "touch" ? "touch" : "mouse";
    let activeEl: HTMLElement | null = null;
    let tipVisible = false;
    let lastPointerOverTarget: EventTarget | null = null;
    let lastPointerOverAt = 0;
    const hoverNoneQuery = typeof window !== "undefined" ? window.matchMedia?.("(hover: none)") : null;
    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      activeEl = null;
      if (tipVisible) {
        tipVisible = false;
        setTip(null);
      }
    };
    const markTouch = () => {
      lastPointerType = "touch";
      lastTouchAt = Date.now();
      clear();
    };
    let alt = false;
    let shift = false;
    const modifierText = (el: HTMLElement) =>
      (alt && el.dataset.tipAlt) || (shift && el.dataset.tipShift) || el.dataset.tip || "";
    const modifier = (e: KeyboardEvent) => {
      alt = e.altKey;
      shift = e.shiftKey;
      if (
        activeEl &&
        (activeEl.dataset.tipAlt || activeEl.dataset.tipShift) &&
        (e.key === "Alt" || e.key === "Shift")
      ) {
        const text = modifierText(activeEl);
        if (tipVisible) setTip((prev) => (prev ? { ...prev, text } : prev));
      } else if (e.type === "keydown") clear();
    };
    const schedule = (target: EventTarget | null, keyboard = false) => {
      if (lastPointerType === "touch" || Date.now() - lastTouchAt < 800) {
        clear();
        return;
      }
      if (hoverNoneQuery?.matches) {
        clear();
        return;
      }
      const el = (target as Element | null)?.closest?.<HTMLElement>("[data-tip], [data-tip-file]") ?? null;
      if (!el) {
        clear();
        return;
      }
      // Suppress background tooltips while a HoverCard is open unless hovering a control inside the card itself.
      if (
        (!keyboard && el.dataset.tipFile && hoverCard.hasPreviewFor(el)) ||
        (hoverCard.isOpen() && !el.closest(".hcard"))
      ) {
        clear();
        return;
      }
      if (el === activeEl) return;
      clear();
      activeEl = el;
      timer = window.setTimeout(
        () => {
          timer = 0;
          if (!el.isConnected || lastPointerType === "touch" || activeEl !== el) return;
          const text = modifierText(el);
          const path = el.dataset.tipFile;
          if (!text && !path) return;
          tipVisible = true;
          setTip({
            text,
            ...(path ? { file: { path, location: el.dataset.tipLocation ?? "" } } : {}),
            ...(el.dataset.kbd ? { kbd: el.dataset.kbd } : {}),
            rect: el.getBoundingClientRect(),
            rail: !!el.closest(".rail"),
          });
        },
        el.dataset.tipFile ? 300 : 450,
      );
    };
    const onPointerOver = (e: PointerEvent) => {
      alt = e.altKey;
      shift = e.shiftKey;
      if (e.pointerType === "touch") {
        markTouch();
        return;
      }
      if (e.pointerType === "mouse" && Date.now() - lastTouchAt >= 800) {
        lastPointerType = "mouse";
      }
      lastPointerOverTarget = e.target;
      lastPointerOverAt = performance.now();
      schedule(e.target);
    };
    const onMouseOver = (e: MouseEvent) => {
      // Guard against emulated mouseover fired by touch browsers after tap (including hybrid tablets)
      if ((e as PointerEvent).pointerType === "touch") {
        markTouch();
        return;
      }
      // Deduplicate mouseover immediately following pointerover for the same target.
      if (e.target === lastPointerOverTarget && performance.now() - lastPointerOverAt < 16) {
        return;
      }
      schedule(e.target);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === "touch") {
        markTouch();
        return;
      }
      if (e.pointerType === "mouse" && Date.now() - lastTouchAt >= 800) {
        lastPointerType = "mouse";
      }
      clear();
    };
    const onFocus = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target.matches("[data-tip-file]:focus-visible"))
        schedule(e.target, true);
    };
    const onBlur = (e: FocusEvent) => {
      if (activeEl?.dataset.tipFile && activeEl === e.target) clear();
    };
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", onBlur);
    window.addEventListener("resize", clear);
    window.addEventListener("blur", clear);
    document.addEventListener("pointerover", onPointerOver, { passive: true });
    document.addEventListener("mouseover", onMouseOver, { passive: true });
    document.addEventListener("pointerdown", onPointerDown, { passive: true });
    document.addEventListener("mousedown", clear, { passive: true });
    document.addEventListener("touchstart", markTouch, { passive: true });
    // A tooltip caches its anchor rect. Nested scrollers do not bubble scroll events.
    document.addEventListener("scroll", clear, { capture: true, passive: true });
    document.addEventListener("keydown", modifier);
    document.addEventListener("keyup", modifier);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", onBlur);
      window.removeEventListener("resize", clear);
      window.removeEventListener("blur", clear);
      document.removeEventListener("pointerover", onPointerOver);
      document.removeEventListener("mouseover", onMouseOver);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("mousedown", clear);
      document.removeEventListener("touchstart", markTouch);
      document.removeEventListener("scroll", clear, true);
      document.removeEventListener("keydown", modifier);
      document.removeEventListener("keyup", modifier);
    };
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !tip) return;
    const z = getActiveCssZoom();
    const r = tip.rect;
    const lr =
      z === 1
        ? r
        : {
            left: r.left / z,
            top: r.top / z,
            right: r.right / z,
            bottom: r.bottom / z,
            width: r.width / z,
            height: r.height / z,
          };
    const vpW = innerWidth / z;
    const safe = safeArea();
    const { top: boundsTop, bottom: boundsBottom } = viewportBounds(safe, z);
    const maxBottom = boundsBottom + 8;
    const minX = 6 + safe.l;
    if (tip.file) {
      // Wrap long directories before shifting a card away from the link's left edge.
      const available = Math.floor(vpW - safe.r - lr.left - 8);
      el.style.setProperty("--tip-space", `${Math.max(240, available)}px`);
    }
    const maxX = Math.max(minX, vpW - safe.r - el.offsetWidth - 6);
    const minY = boundsTop - 2;
    const maxY = Math.max(minY, maxBottom - el.offsetHeight - 6);
    if (tip.file) {
      const gap = 8;
      const above = lr.top - el.offsetHeight - gap;
      const y = above >= minY ? above : lr.bottom + gap;
      el.style.left = `${Math.min(Math.max(minX, lr.left), maxX)}px`;
      el.style.top = `${Math.min(Math.max(minY, y), maxY)}px`;
      return;
    }
    if (tip.rail) {
      const x = Math.min(Math.max(minX, lr.right + 8), maxX);
      const y = Math.min(Math.max(minY, lr.top + lr.height / 2 - el.offsetHeight / 2), maxY);
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      return;
    }
    const x = Math.min(Math.max(minX, lr.left + lr.width / 2 - el.offsetWidth / 2), maxX);
    const below = lr.bottom + 6 + el.offsetHeight <= maxBottom - 6;
    const y = Math.min(Math.max(minY, below ? lr.bottom + 6 : lr.top - el.offsetHeight - 6), maxY);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }, [tip]);
  if (!tip) return null;
  return (
    <div ref={ref} className={tip.file ? "tip tip-file" : "tip"} role="tooltip">
      {tip.file ? <FileTip {...tip.file} detail={tip.text} /> : <span>{tip.text}</span>}
      {tip.kbd ? <Kbd k={tip.kbd} size="sm" /> : null}
    </div>
  );
}

export function OverlayProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<Entry[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [toastsPaused, setToastsPausedState] = useState(false);
  const ids = useRef(1);
  const stackRef = useRef<Entry[]>([]);
  stackRef.current = stack;
  const toastsRef = useRef<Toast[]>([]);
  toastsRef.current = toasts;
  const toastsPausedRef = useRef(false);
  const returns = useRef(new Map<number, HTMLElement | null>());
  const confirmResolvers = useRef(new Map<number, () => void>());
  const entryClosers = useRef(new Map<number, (silent?: boolean) => void>());
  const toastTimers = useRef(new Map<number, ToastTimerEntry>());
  const toastExitTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());

  const remove = useCallback((id: number, silent = false, skipExit = false) => {
    const entry = stackRef.current.find((e) => e.id === id);
    entryClosers.current.delete(id);
    if (!entry) return;
    if (!skipExit) {
      animateOverlayExit(entry.kind, id);
    }
    setStack((s) => s.filter((e) => e.id !== id));
    if (entry.kind === "pop") {
      entry.opts.onClose?.();
      const ret = returns.current.get(id);
      returns.current.delete(id);
      const virtualKbd = document.documentElement.dataset.kbdMode === "virtual";
      if (!silent && ret && document.contains(ret) && !(virtualKbd && isEditableElement(ret))) {
        ret.focus({ preventScroll: true });
      }
    } else if (entry.kind === "dlg") {
      entry.opts.onClose?.();
    }
  }, []);

  const clearToastTimer = useCallback((id: number) => {
    const entry = toastTimers.current.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    toastTimers.current.delete(id);
  }, []);

  const dismissToast = useCallback(
    (id: number, reason: ToastLeaveReason = "dismiss", dragY = 0) => {
      clearToastTimer(id);
      const current = toastsRef.current;
      const target = current.find((x) => x.id === id);
      if (!target || target.leaving) return;

      const activeBefore = current.filter((x) => !x.leaving);
      const activeIdx = activeBefore.findIndex((x) => x.id === id);
      const leaveDepth = activeIdx >= 0 ? activeBefore.length - 1 - activeIdx : 0;
      const activeAfterCount = Math.max(0, activeBefore.length - 1);

      if (prefersReducedMotion()) {
        const exitTimer = toastExitTimers.current.get(id);
        if (exitTimer) {
          clearTimeout(exitTimer);
          toastExitTimers.current.delete(id);
        }
        const next = current.filter((x) => x.id !== id);
        toastsRef.current = next;
        setToasts(next);
      } else {
        const next = current.map((x) =>
          x.id === id
            ? {
                ...x,
                leaving: true,
                leaveReason: reason,
                leaveDepth,
                ...(dragY ? { leaveDragY: dragY } : {}),
              }
            : x,
        );
        toastsRef.current = next;
        setToasts(next);
        const exitTimer = setTimeout(() => {
          toastExitTimers.current.delete(id);
          const cleaned = toastsRef.current.filter((x) => x.id !== id);
          toastsRef.current = cleaned;
          setToasts(cleaned);
        }, TOAST_EXIT_MS);
        toastExitTimers.current.set(id, exitTimer);
      }

      if (activeAfterCount === 0 && toastsPausedRef.current) {
        toastsPausedRef.current = false;
        setToastsPausedState(false);
      }
    },
    [clearToastTimer],
  );

  const scheduleToastTimer = useCallback(
    (id: number, ms: number) => {
      clearToastTimer(id);
      if (toastsPausedRef.current) {
        toastTimers.current.set(id, { timer: null, remaining: ms, startedAt: null });
        return;
      }
      const timer = setTimeout(() => {
        dismissToast(id, "auto");
      }, ms);
      toastTimers.current.set(id, { timer, remaining: ms, startedAt: Date.now() });
    },
    [clearToastTimer, dismissToast],
  );

  const setToastsPaused = useCallback(
    (paused: boolean) => {
      if (toastsPausedRef.current === paused) return;
      toastsPausedRef.current = paused;
      setToastsPausedState(paused);
      const now = Date.now();
      if (paused) {
        for (const entry of toastTimers.current.values()) {
          if (entry.timer !== null) {
            clearTimeout(entry.timer);
            entry.timer = null;
            const elapsed = entry.startedAt !== null ? Math.max(0, now - entry.startedAt) : 0;
            entry.remaining = Math.max(0, entry.remaining - elapsed);
            entry.startedAt = null;
          }
        }
        return;
      }
      for (const [id, entry] of [...toastTimers.current.entries()]) {
        if (entry.timer === null) {
          const wait = Math.max(entry.remaining, TOAST_RESUME_MIN_MS);
          entry.remaining = wait;
          entry.startedAt = now;
          entry.timer = setTimeout(() => {
            dismissToast(id, "auto");
          }, wait);
        }
      }
    },
    [dismissToast],
  );

  const closeEntry = useCallback(
    (id: number, silent?: boolean) => {
      const r = confirmResolvers.current.get(id);
      if (r) {
        confirmResolvers.current.delete(id);
        r();
        return;
      }
      remove(id, silent === true);
    },
    [remove],
  );

  const closeEntryRef = useRef(closeEntry);
  closeEntryRef.current = closeEntry;

  const getClose = useCallback((id: number) => {
    let fn = entryClosers.current.get(id);
    if (!fn) {
      fn = (silent?: boolean) => closeEntryRef.current(id, silent === true);
      entryClosers.current.set(id, fn);
    }
    return fn;
  }, []);

  useEffect(
    () => () => {
      for (const entry of toastTimers.current.values()) {
        if (entry.timer) clearTimeout(entry.timer);
      }
      toastTimers.current.clear();
      for (const timer of toastExitTimers.current.values()) clearTimeout(timer);
      toastExitTimers.current.clear();
      for (const resolver of [...confirmResolvers.current.values()]) resolver();
      confirmResolvers.current.clear();
      entryClosers.current.clear();
      returns.current.clear();
    },
    [],
  );

  const api = useMemo<Overlays>(() => {
    const popover: Overlays["popover"] = (anchor, render, opts = {}) => {
      if (opts.toggle && !opts.point) {
        const existing = stackRef.current.find((e): e is PopEntry => e.kind === "pop" && e.anchor === anchor);
        if (existing) {
          remove(existing.id, true);
          return () => {};
        }
      }
      const id = ids.current++;
      returns.current.set(id, document.activeElement as HTMLElement | null);
      const parentPopEl = anchor?.closest?.<HTMLElement>("[data-pop-id]");
      const parentPopId = parentPopEl ? Number(parentPopEl.dataset.popId) : null;
      const parentIdx =
        parentPopId !== null && Number.isFinite(parentPopId)
          ? stackRef.current.findIndex((e) => e.kind === "pop" && e.id === parentPopId)
          : -1;
      const shouldStack = Boolean(opts.stack) || parentIdx >= 0;
      const nextEntry: PopEntry = { kind: "pop", id, anchor, opts, render };

      if (shouldStack) {
        if (parentIdx >= 0) {
          const toDrop = new Set<number>();
          for (let i = parentIdx + 1; i < stackRef.current.length; i++) {
            const e = stackRef.current[i];
            if (e?.kind === "pop") {
              toDrop.add(e.id);
              remove(e.id, true, true);
            }
          }
          setStack((s) => [...s.filter((e) => !toDrop.has(e.id)), nextEntry]);
        } else {
          setStack((s) => [...s, nextEntry]);
        }
      } else {
        for (const e of stackRef.current) if (e.kind === "pop") remove(e.id, true, true);
        setStack((s) => [...s.filter((e) => e.kind !== "pop"), nextEntry]);
      }
      return () => remove(id);
    };
    return {
      popover,
      menu: (anchor, items, opts = {}) =>
        popover(anchor, (close) => <MenuBody items={items} close={close} />, {
          ...(items.some((it) => it.preview)
            ? { cls: "menu-with-previews", ...(opts.point ? { side: "right" as const } : {}) }
            : {}),
          ...opts,
          role: "menu",
        }),
      dialog: (render, opts) => {
        const id = ids.current++;
        setStack((s) => [...s, { kind: "dlg", id, opts, render }]);
        return () => remove(id);
      },
      confirm: (o) =>
        new Promise<boolean>((resolve) => {
          const id = ids.current++;
          let settled = false;
          const skipRef = { current: false };
          const done = (v: boolean) => {
            if (settled) return;
            settled = true;
            confirmResolvers.current.delete(id);
            if (v && skipRef.current) o.dontAskAgain?.onConfirmSkip();
            resolve(v);
            remove(id);
          };
          setStack((s) => [
            ...s,
            {
              kind: "dlg",
              id,
              opts: {
                title: o.title,
                illustration: o.illustration,
                cls: "confirm",
                foot: () => <ConfirmFoot o={o} done={done} />,
              },
              render: () => <ConfirmBody o={o} skipRef={skipRef} />,
            },
          ]);
          // closing by Escape/veil resolves false
          returns.current.set(id, null);
          confirmResolvers.current.set(id, () => done(false));
        }),
      toast: (rawMsg, opts = {}) => {
        const msg = opts.kind === "err" ? formatUserError(rawMsg) : rawMsg;
        const defaultMs = opts.action ? TOAST_MS_ACTION : opts.kind === "err" ? TOAST_MS_ERROR : TOAST_MS_DEFAULT;
        const ms = opts.ms ?? defaultMs;
        const id = ids.current++;

        let list = toastsRef.current;
        // Deduplicate identical error/non-action toasts and keyed action toasts so repeated clicks refresh one toast;
        // unkeyed action toasts stay distinct because each may carry its own undo.
        if (opts.kind === "err" || !opts.action || opts.dedupeKey) {
          const dup = list.find(
            (x) =>
              !x.leaving &&
              (opts.dedupeKey
                ? x.opts.dedupeKey === opts.dedupeKey
                : !x.opts.dedupeKey && (x.opts.kind ?? "") === (opts.kind ?? "") && x.msg === msg),
          );
          if (dup) {
            clearToastTimer(dup.id);
            const dupExit = toastExitTimers.current.get(dup.id);
            if (dupExit) {
              clearTimeout(dupExit);
              toastExitTimers.current.delete(dup.id);
            }
            list = list.filter((x) => x.id !== dup.id);
          }
        }

        const active = list.filter((x) => !x.leaving);
        const overflowIds: number[] = [];
        if (active.length >= TOAST_MAX_VISIBLE) {
          const overflowCount = active.length - (TOAST_MAX_VISIBLE - 1);
          for (let i = 0; i < overflowCount; i++) {
            const victim = active[i];
            if (victim) overflowIds.push(victim.id);
          }
        }

        const nextToast: Toast = { id, msg, opts, ms };
        toastsRef.current = [...list, nextToast];
        setToasts(toastsRef.current);
        scheduleToastTimer(id, ms);

        for (const victimId of overflowIds) {
          dismissToast(victimId, "overflow");
        }
      },
      closeAll: () => {
        for (const [id, resolver] of [...confirmResolvers.current.entries()]) {
          confirmResolvers.current.delete(id);
          resolver();
        }
        for (const e of [...stackRef.current]) remove(e.id, true, true);
      },
      hasOverlay: () => stackRef.current.length > 0,
    };
  }, [clearToastTimer, dismissToast, remove, scheduleToastTimer]);

  const overlayOpen = stack.length > 0;
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (overlayOpen) {
      document.documentElement.dataset.overlayOpen = "true";
    } else {
      delete document.documentElement.dataset.overlayOpen;
    }
    return () => {
      delete document.documentElement.dataset.overlayOpen;
    };
  }, [overlayOpen]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const s = stackRef.current;
      const top = s[s.length - 1];
      if (e.key === "Escape" && top && !e.defaultPrevented) {
        // Let a populated, opted-in search clear itself before dismissing its overlay.
        if (e.target instanceof HTMLInputElement && e.target.hasAttribute("data-escape-clear") && e.target.value)
          return;
        e.preventDefault();
        e.stopPropagation();
        if (top.kind === "pop") {
          const popEl = document.querySelector(`[data-pop-id="${top.id}"]`);
          const backBtn = popEl?.querySelector<HTMLButtonElement>(".m-subhead-back");
          if (backBtn) {
            backBtn.click();
            return;
          }
        }
        if (top.kind === "dlg" && dismissHandlers.get(top)?.()) return;
        closeEntry(top.id);
        return;
      }
      const pop = [...s].reverse().find((x) => x.kind === "pop");
      if (pop && !e.defaultPrevented && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const active = document.activeElement;
        if (
          active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement ||
          active instanceof HTMLSelectElement ||
          (active instanceof HTMLElement && active.isContentEditable)
        ) {
          return;
        }
        const el = document.querySelector(`[data-pop-id="${pop.id}"]`);
        const menuEl = el?.getAttribute("role") === "menu" ? el : el?.querySelector('[role="menu"]');
        if (!menuEl) return;
        const items = [...menuEl.querySelectorAll<HTMLElement>(".mi:not([aria-disabled=true])")];
        const i = items.indexOf(active as HTMLElement);
        items[(i + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
        e.preventDefault();
      }
    };
    const dismissOutside = (target: Element) => {
      const pop = [...stackRef.current].reverse().find((x): x is PopEntry => x.kind === "pop");
      if (!pop) return;
      const el = document.querySelector(`[data-pop-id="${pop.id}"]`);
      if (
        el?.contains(target) ||
        target.closest(".pop-scrim, .rsheet-scrim") ||
        (!pop.opts.point && pop.anchor.contains(target))
      )
        return;
      if (stackRef.current.some((x) => x.kind === "dlg") && !target.closest(".veil")) return;
      remove(pop.id, true);
    };
    const down = (e: PointerEvent) => {
      if (e.target instanceof Element) dismissOutside(e.target);
    };
    const stopWatching = watchEmbeddedFocus(dismissOutside);
    document.addEventListener("keydown", key, true);
    document.addEventListener("pointerdown", down);
    return () => {
      stopWatching();
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("pointerdown", down);
    };
  }, [closeEntry, remove]);

  const modal = stack.some((e) => e.kind === "dlg");
  useEffect(() => {
    const app = document.querySelector<HTMLElement>(".app");
    if (!app) return;
    const shellLocked = app.dataset.onboarding === "on" || app.dataset.palette === "on";
    app.inert = modal || shellLocked;
    return () => {
      app.inert = app.dataset.onboarding === "on" || app.dataset.palette === "on";
    };
  }, [modal]);

  const stackLayer = useMemo(() => ({ stack, getClose }), [stack, getClose]);
  const toastLayer = useMemo(
    () => ({ toasts, toastsPaused, setToastsPaused, dismissToast }),
    [toasts, toastsPaused, setToastsPaused, dismissToast],
  );
  return (
    <OverlayContext.Provider value={api}>
      <OverlayStackContext.Provider value={stackLayer}>
        <OverlayToastContext.Provider value={toastLayer}>{children}</OverlayToastContext.Provider>
      </OverlayStackContext.Provider>
    </OverlayContext.Provider>
  );
}

export interface StackLayerState {
  stack: Entry[];
  getClose: (id: number) => (silent?: boolean) => void;
}
export interface ToastLayerState {
  toasts: Toast[];
  toastsPaused: boolean;
  setToastsPaused: (paused: boolean) => void;
  dismissToast: (id: number, reason?: ToastLeaveReason, dragY?: number) => void;
}

const OverlayStackLayer = memo(function OverlayStackLayer() {
  const layer = useContext(OverlayStackContext);
  if (!layer) return null;
  const { stack, getClose } = layer;
  let lastZ = 78;
  const layered = stack.map((e) => {
    const zIndex = e.kind === "pop" ? Math.max(90, lastZ + 2) : Math.max(80, lastZ >= 80 ? lastZ + 2 : 80);
    lastZ = zIndex;
    return { entry: e, zIndex };
  });
  return (
    <>
      {layered.map(({ entry: e, zIndex }) =>
        e.kind === "pop" ? (
          <Popover key={e.id} entry={e} close={getClose(e.id)} zIndex={zIndex} />
        ) : (
          <Dialog key={e.id} entry={e} close={getClose(e.id)} zIndex={zIndex} />
        ),
      )}
    </>
  );
});

const OverlayToastLayer = memo(function OverlayToastLayer() {
  const layer = useContext(OverlayToastContext);
  if (!layer || !layer.toasts.length) return null;
  return (
    <ToastStack
      toasts={layer.toasts}
      paused={layer.toastsPaused}
      setPaused={layer.setToastsPaused}
      dismissToast={layer.dismissToast}
    />
  );
});

/**
 * Renders popovers, dialogs, toasts and tooltips. Mount it inside the contexts overlay content needs
 * (the shell), so menus and dialogs can use the same hooks as the surface that opened them.
 */
export const OverlayLayer = memo(function OverlayLayer() {
  const hasOverlayProvider = useContext(OverlayContext) !== null;
  if (!hasOverlayProvider) return null;
  return createPortal(
    <>
      <OverlayStackLayer />
      <OverlayToastLayer />
      <Tooltips />
      <HoverCardLayer />
    </>,
    document.body,
  );
});

function ConfirmBody({ o, skipRef }: { o: ConfirmOptions; skipRef: { current: boolean } }) {
  const [skip, setSkip] = useState(false);
  const shell = useContext(ShellContext);
  const toggleSkip = () => {
    const next = !skip;
    skipRef.current = next;
    setSkip(next);
    triggerHaptic(shell?.platform, shell?.ui, "selection");
  };
  if (!o.body && !o.dontAskAgain) return null;
  return (
    <div className="dlg-confirm-body">
      {o.body ? <div className="dlg-confirm-copy">{o.body}</div> : null}
      {o.dontAskAgain ? (
        <button type="button" className="dlg-confirm-skip" role="switch" aria-checked={skip} onClick={toggleSkip}>
          <span className="dlg-confirm-skip-lbl">{o.dontAskAgain.label}</span>
          <span className="switch" aria-hidden="true" data-checked={skip ? "true" : undefined} />
        </button>
      ) : null}
    </div>
  );
}

function ConfirmFoot({ o, done }: { o: ConfirmOptions; done: (v: boolean) => void }) {
  const t = useT();
  const shell = useContext(ShellContext);
  const mobileTier = useFormTier() === "mobile";
  const cancel = useRef<HTMLButtonElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (o.danger ? cancel : ok).current?.focus();
    triggerHaptic(shell?.platform, shell?.ui, o.danger ? "warning" : "light");
  }, [o.danger, shell]);
  return (
    <>
      {!mobileTier && !o.illustration ? <span className="sp" /> : null}
      <button ref={cancel} type="button" className="btn ghost" onClick={() => done(false)}>
        {t("common.cancel")}
      </button>
      <button
        ref={ok}
        type="button"
        className={`btn ${o.danger ? "danger solid" : "primary"}`}
        onClick={() => {
          triggerHaptic(shell?.platform, shell?.ui, o.danger ? "warning" : "light");
          done(true);
        }}
      >
        {o.ok ?? t("common.confirm")}
      </button>
    </>
  );
}

interface ToastSize {
  w: number;
  h: number;
}

interface ToastVisualSlot {
  ty: number;
  scale: number;
  z: number;
  tucked: boolean;
}

function ToastStack({
  toasts,
  paused,
  setPaused,
  dismissToast,
}: {
  toasts: Toast[];
  paused: boolean;
  setPaused: (paused: boolean) => void;
  dismissToast: (id: number, reason?: ToastLeaveReason, dragY?: number) => void;
}) {
  const topAnchored = useFormTier() === "mobile";
  const stackElRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focusWithin, setFocusWithin] = useState(false);
  const [touchExpanded, setTouchExpanded] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [sizes, setSizes] = useState<Record<number, ToastSize>>({});
  const lastVisuals = useRef(new Map<number, ToastVisualSlot>());

  const activeToasts = useMemo(() => toasts.filter((x) => !x.leaving), [toasts]);
  const activeCount = activeToasts.length;
  const canExpand = activeCount > 1;
  const expanded = canExpand && (hovered || focusWithin || touchExpanded);
  const shouldPause = activeCount > 0 && (hovered || focusWithin || touchExpanded || dragging);

  useEffect(() => {
    setPaused(shouldPause);
  }, [setPaused, shouldPause]);

  useEffect(() => () => setPaused(false), [setPaused]);

  useEffect(() => {
    if (activeCount === 0) {
      setHovered(false);
      setFocusWithin(false);
      setTouchExpanded(false);
      setDragging(false);
    } else if (activeCount === 1 && touchExpanded) {
      setTouchExpanded(false);
    }
  }, [activeCount, touchExpanded]);

  // Collapse touch-expanded stack on outside tap.
  useEffect(() => {
    if (!touchExpanded) return;
    const onDown = (e: PointerEvent) => {
      if (stackElRef.current?.contains(e.target as Node)) return;
      setTouchExpanded(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [touchExpanded]);

  // Prune stale size and visual caches for removed toast IDs.
  useEffect(() => {
    const liveIds = new Set(toasts.map((x) => x.id));
    for (const id of lastVisuals.current.keys()) {
      if (!liveIds.has(id)) lastVisuals.current.delete(id);
    }
    setSizes((prev) => {
      let stale = false;
      for (const key of Object.keys(prev)) {
        if (!liveIds.has(Number(key))) {
          stale = true;
          break;
        }
      }
      if (!stale) return prev;
      const next: Record<number, ToastSize> = {};
      for (const [key, val] of Object.entries(prev)) {
        const id = Number(key);
        if (liveIds.has(id)) next[id] = val;
      }
      return next;
    });
  }, [toasts]);

  const handleMeasure = useCallback((id: number, w: number, h: number) => {
    if (w <= 0 || h <= 0) return;
    setSizes((prev) => {
      const cur = prev[id];
      if (cur && Math.abs(cur.w - w) < 1 && Math.abs(cur.h - h) < 1) return prev;
      return { ...prev, [id]: { w, h } };
    });
  }, []);

  const frontToast = activeToasts[activeToasts.length - 1];
  const frontSize = frontToast ? sizes[frontToast.id] : undefined;

  const depthById = new Map<number, number>();
  const offsetById = new Map<number, number>();
  let expandedTotalH = 0;
  let expandedMaxW = 0;
  for (let depth = 0; depth < activeToasts.length; depth++) {
    const t = activeToasts[activeToasts.length - 1 - depth];
    if (!t) continue;
    depthById.set(t.id, depth);
    offsetById.set(t.id, expandedTotalH);
    const sz = sizes[t.id];
    const h = sz?.h || TOAST_FALLBACK_HEIGHT;
    const w = sz?.w || 0;
    if (w > expandedMaxW) expandedMaxW = w;
    expandedTotalH += h + TOAST_STACK_GAP;
  }
  if (expandedTotalH > 0) expandedTotalH -= TOAST_STACK_GAP;

  const collapsedTotalH =
    activeCount > 0
      ? (frontSize?.h || TOAST_FALLBACK_HEIGHT) +
        (activeCount >= 3 ? Math.round(TOAST_STACK_PEEK * 1.875) : activeCount === 2 ? TOAST_STACK_PEEK : 0)
      : 0;
  const stackH = expanded ? expandedTotalH : collapsedTotalH;
  const stackW = expanded ? expandedMaxW : (frontSize?.w ?? 0);

  const stackStyle: CSSProperties = {};
  if (stackH > 0) stackStyle.height = `${stackH}px`;
  if (stackW > 0) stackStyle.width = `${stackW}px`;

  return (
    <div className="toast-host" data-placement={topAnchored ? "top" : "bottom"} role="status" aria-live="polite">
      <div
        ref={stackElRef}
        className="toast-stack"
        data-count={activeCount}
        data-expanded={expanded ? "true" : "false"}
        data-paused={paused ? "true" : "false"}
        style={stackStyle}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse" && activeCount > 0) setHovered(true);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") setHovered(false);
        }}
        onFocusCapture={() => {
          if (activeCount > 0) setFocusWithin(true);
        }}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setFocusWithin(false);
          }
        }}
      >
        {toasts.map((toast) => {
          const dir = topAnchored ? 1 : -1;
          let ty = 0;
          let scale = 1;
          let opacity = 1;
          let z = 30;
          let depth = 0;
          let tucked = false;

          if (toast.leaving) {
            const last = lastVisuals.current.get(toast.id) ?? {
              ty: 0,
              scale: 1,
              z: 30,
              tucked: false,
            };
            depth = toast.leaveDepth ?? 0;
            tucked = last.tucked;
            opacity = 0;
            if (toast.leaveReason === "swipe") {
              ty = (toast.leaveDragY ?? 0) - dir * 28;
              scale = 0.94;
              z = 40;
            } else if (toast.leaveReason === "overflow" || last.tucked) {
              ty = last.ty + dir * 8;
              scale = Number((last.scale * 0.93).toFixed(3));
              z = 5;
            } else {
              ty = last.ty - dir * 10;
              scale = 0.95;
              z = last.z + 10;
            }
          } else {
            depth = depthById.get(toast.id) ?? 0;
            tucked = !expanded && depth > 0;
            const collapsedTy =
              depth === 0 ? 0 : dir * (depth === 1 ? TOAST_STACK_PEEK : Math.round(TOAST_STACK_PEEK * 1.875));
            const expandedTy = dir * (offsetById.get(toast.id) ?? 0);
            ty = expanded ? expandedTy : collapsedTy;
            scale = expanded ? 1 : Number(Math.max(0.84, 1 - depth * 0.065).toFixed(3));
            opacity = expanded ? 1 : depth === 0 ? 1 : depth === 1 ? 0.8 : 0.5;
            z = 30 - depth * 5;
            lastVisuals.current.set(toast.id, { ty, scale, z, tucked });
          }

          return (
            <ToastView
              key={toast.id}
              toast={toast}
              topAnchored={topAnchored}
              depth={depth}
              tucked={tucked}
              ty={ty}
              scale={scale}
              opacity={opacity}
              zIndex={z}
              ownSize={sizes[toast.id]}
              frontSize={frontSize}
              onMeasure={handleMeasure}
              onExpandTouch={() => {
                if (canExpand) setTouchExpanded(true);
              }}
              onDraggingChange={setDragging}
              dismiss={(reason, dragY) => dismissToast(toast.id, reason, dragY)}
            />
          );
        })}
      </div>
    </div>
  );
}

function ToastView({
  toast,
  topAnchored,
  depth,
  tucked,
  ty,
  scale,
  opacity,
  zIndex,
  ownSize,
  frontSize,
  onMeasure,
  onExpandTouch,
  onDraggingChange,
  dismiss,
}: {
  toast: Toast;
  topAnchored: boolean;
  depth: number;
  tucked: boolean;
  ty: number;
  scale: number;
  opacity: number;
  zIndex: number;
  ownSize: ToastSize | undefined;
  frontSize: ToastSize | undefined;
  onMeasure: (id: number, w: number, h: number) => void;
  onExpandTouch: () => void;
  onDraggingChange: (dragging: boolean) => void;
  dismiss: (reason?: ToastLeaveReason, dragY?: number) => void;
}) {
  const t = useT();
  const pillRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const [entered, setEntered] = useState(() => prefersReducedMotion());
  const [dragY, setDragY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; startY: number; startT: number; active: boolean } | null>(null);

  useEffect(() => {
    if (entered) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setEntered(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [entered]);

  // Measure untransformed intrinsic dimensions from the unclamped inner row so scale/width transitions never feed back.
  useLayoutEffect(() => {
    const inner = innerRef.current;
    const pill = pillRef.current;
    if (!inner || !pill || toast.leaving) return;
    const report = (rawW: number, rawH: number) => {
      const cs = getComputedStyle(pill);
      const bx = (Number.parseFloat(cs.borderLeftWidth) || 0) + (Number.parseFloat(cs.borderRightWidth) || 0);
      const by = (Number.parseFloat(cs.borderTopWidth) || 0) + (Number.parseFloat(cs.borderBottomWidth) || 0);
      const w = Math.ceil(rawW + bx);
      const h = Math.ceil(rawH + by);
      if (w > 0 && h > 0) onMeasure(toast.id, w, h);
    };
    report(inner.offsetWidth, inner.offsetHeight);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const box = entries[0]?.borderBoxSize?.[0];
      if (box) {
        report(box.inlineSize, box.blockSize);
      } else {
        report(inner.offsetWidth, inner.offsetHeight);
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [onMeasure, toast.id, toast.leaving]);

  const { msg, opts, ms } = toast;
  const kind = opts.kind ?? "info";
  const phase = toast.leaving ? "leaving" : entered ? "open" : "entering";
  const showLife = !toast.leaving && depth === 0 && ms > 0;

  const dismissProgress = topAnchored ? (dragY < 0 ? -dragY : 0) : dragY > 0 ? dragY : 0;
  const dragOpacity = isDragging && dismissProgress > 0 ? Math.max(0.25, 1 - dismissProgress / 88) : opacity;
  const slotStyle: CSSProperties = {
    zIndex,
    opacity: phase === "entering" ? 0 : phase === "leaving" ? 0 : dragOpacity,
    transform:
      phase === "entering"
        ? `translate3d(-50%, ${topAnchored ? -14 : 14}px, 0) scale(0.92)`
        : isDragging
          ? `translate3d(-50%, ${ty + dragY}px, 0) scale(${scale})`
          : `translate3d(-50%, ${ty}px, 0) scale(${scale})`,
  };

  const pillStyle: CSSProperties & { "--toast-ms"?: string } = {
    "--toast-ms": `${ms}ms`,
  };
  if (tucked && frontSize && frontSize.w > 0 && frontSize.h > 0) {
    pillStyle.width = `${frontSize.w}px`;
    pillStyle.height = `${frontSize.h}px`;
  } else if (!tucked && ownSize && ownSize.w > 0) {
    pillStyle.width = `${ownSize.w}px`;
    if (ownSize.h > 0) pillStyle.height = `${ownSize.h}px`;
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (toast.leaving) return;
    if (tucked) {
      onExpandTouch();
      return;
    }
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as Element | null)?.closest("button, a")) return;
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startT: Date.now(), active: false };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const rawDy = e.clientY - drag.startY;
    if (!drag.active && Math.abs(rawDy) < 4) return;
    if (!drag.active) {
      drag.active = true;
      setIsDragging(true);
      onDraggingChange(true);
    }
    // 1:1 follow in dismiss direction (upward when top-anchored on mobile, downward on bottom-anchored desktop/tablet);
    // gentle resistance in the opposite direction.
    const nextY = topAnchored
      ? rawDy > 0
        ? Math.min(14, rawDy * 0.22)
        : rawDy
      : rawDy < 0
        ? Math.max(-14, rawDy * 0.22)
        : rawDy;
    setDragY(nextY);
  };

  const finishDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture?.(e.pointerId);
    } catch {
      // Ignore if pointer capture already released.
    }
    if (!drag.active) return;
    const rawDy = e.clientY - drag.startY;
    const dt = Math.max(1, Date.now() - drag.startT);
    const vy = rawDy / dt;
    setIsDragging(false);
    onDraggingChange(false);
    const dismissDist = topAnchored ? -rawDy : rawDy;
    const dismissVel = topAnchored ? -vy : vy;
    if (
      !cancelled &&
      (dismissDist >= TOAST_SWIPE_DISMISS_PX || (dismissDist > 12 && dismissVel >= TOAST_SWIPE_DISMISS_VELOCITY))
    ) {
      dismiss("swipe", topAnchored ? Math.min(0, rawDy) : Math.max(0, rawDy));
      return;
    }
    setDragY(0);
  };

  return (
    <div
      className="toast-item"
      data-phase={phase}
      data-depth={depth}
      data-tucked={tucked ? "true" : undefined}
      data-dragging={isDragging ? "true" : undefined}
      aria-hidden={toast.leaving ? true : undefined}
      style={slotStyle}
    >
      <div
        ref={pillRef}
        className={`toast ${opts.kind ?? ""}${opts.action ? " has-act" : ""}`}
        data-kind={kind}
        data-tucked={tucked ? "true" : undefined}
        style={pillStyle}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(e) => finishDrag(e, false)}
        onPointerCancel={(e) => finishDrag(e, true)}
      >
        <div ref={innerRef} className="toast-inner">
          <span className="toast-ic" aria-hidden="true">
            <Icon name={opts.kind === "ok" ? "check" : "info"} cls="sm" />
          </span>
          <span className="toast-msg" title={opts.detail ?? msg}>
            {msg}
          </span>
          {opts.action ? (
            <button
              type="button"
              className="toast-act"
              tabIndex={toast.leaving ? -1 : undefined}
              onClick={() => {
                dismiss("dismiss");
                opts.action?.run();
              }}
            >
              {opts.action.label}
            </button>
          ) : null}
          <button
            type="button"
            className="toast-x"
            aria-label={t("common.close")}
            tabIndex={toast.leaving ? -1 : undefined}
            onClick={() => dismiss("dismiss")}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
        <span className="toast-life" data-active={showLife ? "true" : "false"} aria-hidden="true">
          <span className="toast-life-fill" />
        </span>
      </div>
    </div>
  );
}
