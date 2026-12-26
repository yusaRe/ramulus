// Unified bounded LRU keep-alive panel stack with `content-visibility: hidden` (never `display: none`)
// and GPU-composited directional/opacity WAAPI reveal transitions.
// Preserves DOM/React state, virtualizer geometry, and per-panel scroll positions across switches
// while pausing hidden descendant animations and automatically falling back to pure opacity
// whenever a panel embeds `<webview>`, `<iframe>`, or `<canvas>`.
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TabVisibilityContext, useTabHidden } from "../shell/context.ts";
import { canAnimateStage, cancelStageMotion } from "../shell/stage-motion.ts";

export type PanelRevealMotion = "opacity" | "horizontal" | "vertical" | "none";

const EASE_EXPO = "cubic-bezier(0.16, 1, 0.3, 1)";
const REVEAL_MS_OPACITY = 135;
const REVEAL_MS_SLIDE = 165;

/** A selected panel can still be covered by an outer tab or panel. */
export function usePanelVisible(): boolean {
  return !useTabHidden();
}

const activePanelAnimations = new WeakMap<HTMLElement, Animation>();

export function cancelPanelReveal(el: HTMLElement): void {
  const animation = activePanelAnimations.get(el);
  if (!animation) return;
  activePanelAnimations.delete(el);
  animation.cancel();
}

function hasEmbeddedSurface(el: HTMLElement): boolean {
  return Boolean(el.querySelector("webview, iframe, canvas"));
}

export function animatePanelReveal(el: HTMLElement | null, motion: PanelRevealMotion, direction: -1 | 0 | 1): void {
  if (!el || motion === "none" || !canAnimateStage()) return;
  cancelPanelReveal(el);
  cancelStageMotion(el);

  // Embedded webview/iframe/canvas surfaces must stay transform-free to avoid blur or stacking issues.
  const effectiveMotion = motion !== "opacity" && hasEmbeddedSurface(el) ? "opacity" : motion;
  const dir = direction === 0 ? 1 : direction;

  let keyframes: Keyframe[];
  let duration: number;
  if (effectiveMotion === "horizontal") {
    keyframes = [
      { opacity: 0.72, transform: `translate3d(${dir * 8}px, 0, 0)` },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ];
    duration = REVEAL_MS_SLIDE;
  } else if (effectiveMotion === "vertical") {
    keyframes = [
      { opacity: 0.74, transform: `translate3d(0, ${dir * 6}px, 0)` },
      { opacity: 1, transform: "translate3d(0, 0, 0)" },
    ];
    duration = REVEAL_MS_SLIDE;
  } else {
    keyframes = [{ opacity: 0.74 }, { opacity: 1 }];
    duration = REVEAL_MS_OPACITY;
  }

  try {
    const anim = el.animate(keyframes, { duration, easing: EASE_EXPO, fill: "none" });
    anim.finished?.catch?.(() => {});
    activePanelAnimations.set(el, anim);
    const clear = () => {
      if (activePanelAnimations.get(el) === anim) activePanelAnimations.delete(el);
    };
    anim.onfinish = clear;
    anim.oncancel = clear;
  } catch {
    // Ignore non-WAAPI environments
  }
}

export interface KeepAlivePanelEntry<K extends string = string> {
  key: K;
  render: (active: boolean) => ReactNode;
  className?: string;
}

export function KeepAlivePanels<K extends string>({
  activeKey,
  entries,
  order,
  maxMounted = 8,
  motion = "horizontal",
  visible = true,
  className = "",
  panelClassName = "",
  scrollContainerRef,
  resetScrollOnFirstVisit = false,
}: {
  activeKey: K;
  entries: readonly KeepAlivePanelEntry<K>[];
  /** Optional ordered key list used to infer directional slide (`+1` forward, `-1` backward). */
  order?: readonly K[];
  /** Maximum visited panels retained in DOM (LRU-evicted beyond this bound). */
  maxMounted?: number;
  /** Transition style on panel switch. Defaults to subtle directional horizontal glide. */
  motion?: PanelRevealMotion;
  /** Outer visibility (e.g. whether enclosing sidebar/tab is visible). */
  visible?: boolean;
  className?: string;
  panelClassName?: string;
  /** Optional external scroll container whose scrollTop is saved and restored per panel key. */
  scrollContainerRef?: RefObject<HTMLElement | null>;
  /** When true, newly visited panels scroll an external container back to top on first entry. */
  resetScrollOnFirstVisit?: boolean;
}) {
  const parentHidden = useTabHidden();
  const stackVisible = visible && !parentHidden;
  const [mountedKeys, setMountedKeys] = useState<K[]>(() => [activeKey]);
  const panelRefs = useRef<Map<K, HTMLDivElement>>(new Map());
  const prevActiveRef = useRef<K | null>(null);
  const currentActiveRef = useRef<K>(activeKey);
  currentActiveRef.current = activeKey;
  const scrollPositionsRef = useRef<Map<K, number>>(new Map());
  const visitedScrollRef = useRef<Set<K>>(new Set([activeKey]));

  // Track MRU order separately in a ref so evictions drop the least-recently-used key while keeping
  // rendered DOM siblings in stable order (never re-ordering DOM nodes on tab clicks).
  const mruRef = useRef<K[]>([activeKey]);
  if (mruRef.current[mruRef.current.length - 1] !== activeKey) {
    mruRef.current = [...mruRef.current.filter((k) => k !== activeKey), activeKey];
  }

  // Synchronously admit activeKey into the bounded LRU pool during render so first visit renders
  // on frame 0 without a double-paint delay.
  const entryKeySet = new Set(entries.map((e) => e.key));
  const validMounted = mountedKeys.filter((k) => entryKeySet.has(k));
  const needsAdmit = entryKeySet.has(activeKey) && !validMounted.includes(activeKey);
  const needsPrune = validMounted.length !== mountedKeys.length;
  const limit = Math.max(1, maxMounted);

  let effectiveKeys = validMounted;
  if (needsAdmit) {
    effectiveKeys = [...validMounted, activeKey];
    while (effectiveKeys.length > limit) {
      const lruVictim = mruRef.current.find((k) => k !== activeKey && effectiveKeys.includes(k));
      const evictIdx =
        lruVictim !== undefined ? effectiveKeys.indexOf(lruVictim) : effectiveKeys.findIndex((k) => k !== activeKey);
      if (evictIdx < 0) break;
      effectiveKeys.splice(evictIdx, 1);
    }
  }
  if (needsAdmit || needsPrune) {
    setMountedKeys(effectiveKeys);
  }

  // Continuously record external scroller offset passively so switching from a tall panel to a
  // shorter panel never loses the previous scrollTop to browser clamping before layout effect runs.
  useEffect(() => {
    const scroller = scrollContainerRef?.current ?? null;
    if (!scroller) return;
    const onScroll = () => {
      scrollPositionsRef.current.set(currentActiveRef.current, scroller.scrollTop);
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => scroller.removeEventListener("scroll", onScroll);
  }, [scrollContainerRef]);

  useLayoutEffect(() => {
    const prevKey = prevActiveRef.current;
    const scroller = scrollContainerRef?.current ?? null;

    if (prevKey !== null && prevKey !== activeKey) {
      if (scroller) {
        const saved = scrollPositionsRef.current.get(activeKey);
        if (saved !== undefined) {
          scroller.scrollTop = saved;
        } else if (resetScrollOnFirstVisit && !visitedScrollRef.current.has(activeKey)) {
          scroller.scrollTop = 0;
        }
        visitedScrollRef.current.add(activeKey);
      }

      if (stackVisible && motion !== "none") {
        let dir: -1 | 0 | 1 = 1;
        if (order) {
          const prevIdx = order.indexOf(prevKey);
          const nextIdx = order.indexOf(activeKey);
          if (prevIdx >= 0 && nextIdx >= 0 && prevIdx !== nextIdx) {
            dir = nextIdx > prevIdx ? 1 : -1;
          }
        }
        animatePanelReveal(panelRefs.current.get(activeKey) ?? null, motion, dir);
      }
    }

    prevActiveRef.current = activeKey;
  }, [activeKey, motion, order, resetScrollOnFirstVisit, scrollContainerRef, stackVisible]);

  // WAAPI reveals are independent of CSS animation-play-state. Cancel on
  // interruption even when the outgoing slot stays mounted in the LRU.
  useLayoutEffect(() => {
    if (!stackVisible) return;
    const panel = panelRefs.current.get(activeKey);
    if (!panel) return;
    return () => cancelPanelReveal(panel);
  }, [activeKey, stackVisible]);

  const entryByKey = new Map(entries.map((e) => [e.key, e]));

  return (
    <div className={`rm-ka-stack${className ? ` ${className}` : ""}`} data-motion-hidden={!stackVisible || undefined}>
      {effectiveKeys.map((key) => {
        const entry = entryByKey.get(key);
        if (!entry) return null;
        const isActive = key === activeKey;
        const slotVisible = stackVisible && isActive;
        const cls = ["rm-ka-panel", panelClassName, entry.className].filter(Boolean).join(" ");
        return (
          <div
            key={key}
            ref={(node) => {
              if (node) panelRefs.current.set(key, node);
              else panelRefs.current.delete(key);
            }}
            className={cls}
            data-keep-alive-panel={key}
            data-panel-active={isActive ? "true" : "false"}
            aria-hidden={!isActive || undefined}
            inert={!isActive ? true : undefined}
          >
            <TabVisibilityContext.Provider value={!slotVisible}>
              {entry.render(slotVisible)}
            </TabVisibilityContext.Provider>
          </div>
        );
      })}
    </div>
  );
}
