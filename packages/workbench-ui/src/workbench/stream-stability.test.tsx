import {
  type AgentAuthClient,
  applyDelta,
  type ConversationState,
  createHostStore,
  type HostClient,
  type HostState,
} from "@ramulus/client";
import type {
  Agent,
  AuthSessionView,
  ExecutorInfo,
  HostEvent,
  Item,
  ItemOf,
  StreamDelta,
  Turn,
  Workspace,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useMemo, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider, useConversation, useConversationItem, useStreamingItem } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { Markdown } from "../markdown.tsx";
import { webPlatform } from "../platform.ts";
import { openAuthWizard } from "../settings/agents/AuthWizard.tsx";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { lastThreadScrollWrite, markThreadScrollWrite } from "../shell/dock-thread.ts";
import { bumpKeyboardMotionCount } from "../shell/keyboard-anim-state.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { createWorkbenchActions } from "./actions.tsx";
import { Conversation } from "./Conversation.tsx";
import { workbenchDest } from "./index.tsx";
import { buildEntries } from "./model/entries.ts";
import {
  clearThreadHeightCacheForTests,
  estimateUnitHeight,
  type ThreadActions,
  type ThreadMeta,
  ThreadView,
} from "./Thread.tsx";
import { setWindowInactive } from "./use-now.ts";
import {
  advanceThreadFollow,
  clearScrollMemoryForTests,
  followReplyLines,
  readScrollMemory,
  rememberVirtualCorrection,
  saveScrollMemory,
  useLiveArrivals,
  useThreadArrivals,
  useThreadScroll,
} from "./use-thread-scroll.ts";

it("suspends layout and row subscriptions in a kept-alive tab and reads the current delta on reveal", () => {
  const client = createFixtureClient({ script: false });
  const store = createHostStore(client);
  const item = {
    id: "msg",
    agentId: "agent",
    turnId: "turn",
    order: 1,
    createdAt: 1,
    kind: "agent_message",
    text: "first",
    streaming: true,
  } as const;
  let live = { ...item, text: "first" };
  const listeners = new Set<() => void>();
  store.getConversation = () => ({ status: "ready", turns: [], items: [live], error: null });
  // Each published snapshot has stable identity until the next Host update.
  let current = store.getConversation("agent")!;
  store.getConversation = () => current;
  store.subscribeConversation = (_id, l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  let renders = 0;
  function Row({ streaming }: { streaming: boolean }) {
    useConversation("agent", true);
    const row = useStreamingItem(item, streaming);
    renders++;
    return <span>{row.text}</span>;
  }
  const view = (hidden: boolean, streaming = true) => (
    <HostProvider store={store}>
      <TabVisibilityContext.Provider value={hidden}>
        <Row streaming={streaming} />
      </TabVisibilityContext.Provider>
    </HostProvider>
  );
  const ui = render(view(false));
  try {
    expect(listeners.size).toBe(2);
    ui.rerender(view(true));
    expect(listeners.size).toBe(0);
    const atHide = renders;
    act(() => {
      for (let n = 0; n < 100; n++) {
        live = { ...item, text: String(n) };
        current = { ...current, items: [live] };
        for (const listener of listeners) listener();
      }
    });
    expect(renders).toBe(atHide);
    ui.rerender(view(false));
    expect(listeners.size).toBe(2);
    expect(ui.getByText("99")).toBeTruthy();
    act(() => setWindowInactive(true));
    expect(listeners.size).toBe(1);
    live = { ...item, text: "latest" };
    current = { ...current, items: [live] };
    act(() => {
      for (const listener of listeners) listener();
    });
    expect(ui.getByText("99")).toBeTruthy();
    act(() => setWindowInactive(false));
    expect(listeners.size).toBe(2);
    expect(ui.getByText("latest")).toBeTruthy();
    ui.rerender(view(false, false));
    expect(listeners.size).toBe(1);
    expect(ui.getByText("first")).toBeTruthy();
    const settledRenders = renders;
    act(() => setWindowInactive(true));
    act(() => setWindowInactive(false));
    expect(renders).toBe(settledRenders);
  } finally {
    ui.unmount();
    setWindowInactive(false);
    store.dispose?.();
    client.dispose();
  }
});

it("keeps each parallel tool on its latest output without rendering on sibling deltas", () => {
  const client = createFixtureClient({ script: false });
  const store = createHostStore(client);
  const makeTool = (id: string, order: number): ItemOf<"tool_call"> => ({
    id,
    order,
    agentId: "agent",
    turnId: "turn",
    createdAt: 1,
    kind: "tool_call",
    callId: id,
    toolKind: "execute",
    status: "running",
    title: id,
    input: {},
    output: "",
    exitCode: null,
    locations: [],
    diffs: [],
  });
  const first = makeTool("a", 0);
  const second = makeTool("b", 1);
  const conversation: ConversationState = { status: "ready", turns: [], items: [first, second], error: null };
  let state: HostState = { ...store.getState(), conversations: { agent: conversation } };
  store.getConversation = (id) => state.conversations[id];
  const listeners = new Set<() => void>();
  store.subscribeConversation = (_id, listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const publish = () =>
    act(() => {
      for (const listener of listeners) listener();
    });
  const append = (itemId: string, offset: number, delta: string) => {
    state = applyDelta(state, { type: "item.delta", agentId: "agent", itemId, field: "output", offset, delta });
    publish();
  };
  const renders = [0, 0];
  function Row({ item }: { item: typeof first }) {
    const live = useStreamingItem(item, true);
    renders[item.order] = (renders[item.order] ?? 0) + 1;
    return <span data-testid={item.id}>{live.output}</span>;
  }
  const view = (hidden = false) => (
    <HostProvider store={store}>
      <TabVisibilityContext.Provider value={hidden}>
        <Row item={first} />
        <Row item={second} />
      </TabVisibilityContext.Provider>
    </HostProvider>
  );
  const ui = render(view());
  try {
    append("a", 0, "one");
    const afterFirst = renders[0];
    append("b", 0, "two");
    expect(ui.getByTestId("a").textContent).toBe("one");
    expect(renders[0]).toBe(afterFirst);
    ui.rerender(view(true));
    append("a", 3, " more");
    append("b", 3, " more");
    ui.rerender(view());
    expect(ui.getByTestId("a").textContent).toBe("one more");
    expect(ui.getByTestId("b").textContent).toBe("two more");
    // A history prepend invalidates both cached positions.
    const current = state.conversations.agent!;
    state = { ...state, conversations: { agent: { ...current, items: [makeTool("old", -1), ...current.items] } } };
    publish();
    append("b", 8, "!");
    expect(ui.getByTestId("a").textContent).toBe("one more");
    expect(ui.getByTestId("b").textContent).toBe("two more!");
  } finally {
    ui.unmount();
    store.dispose?.();
    client.dispose();
  }
});

it("keeps an item-scoped editor idle during unrelated conversation streaming", () => {
  const client = createFixtureClient({ script: false });
  const store = createHostStore(client);
  const followUp: ItemOf<"follow_up"> = {
    id: "follow-up",
    agentId: "agent",
    turnId: "turn",
    order: 0,
    createdAt: 1,
    kind: "follow_up",
    text: "initial",
    mentions: [],
    position: 0,
    revision: 1,
    status: "pending",
    afterTurnId: null,
    admittedTurnId: null,
  };
  const streamed: ItemOf<"agent_message"> = {
    id: "streamed",
    agentId: "agent",
    turnId: "turn",
    order: 1,
    createdAt: 2,
    kind: "agent_message",
    text: "first",
    streaming: true,
  };
  let current: ConversationState = { status: "ready", turns: [], items: [followUp, streamed], error: null };
  const listeners = new Set<() => void>();
  store.getConversation = () => current;
  store.subscribeConversation = (_id, listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let renders = 0;
  function Editor() {
    const item = useConversationItem("agent", "follow-up");
    renders++;
    return <span>{item?.kind === "follow_up" ? item.text : "missing"}</span>;
  }
  const ui = render(
    <HostProvider store={store}>
      <Editor />
    </HostProvider>,
  );
  try {
    expect(ui.getByText("initial")).toBeTruthy();
    expect(listeners.size).toBe(1);
    const initialRenders = renders;
    act(() => {
      current = { ...current, items: [followUp, { ...streamed, text: "many tokens" }] };
      for (const listener of listeners) listener();
    });
    expect(renders).toBe(initialRenders);
    expect(ui.getByText("initial")).toBeTruthy();
    act(() => {
      current = {
        ...current,
        items: [
          { ...followUp, text: "edited", revision: 2 },
          { ...streamed, text: "settled" },
        ],
      };
      for (const listener of listeners) listener();
    });
    expect(renders).toBe(initialRenders + 1);
    expect(ui.getByText("edited")).toBeTruthy();
  } finally {
    ui.unmount();
    store.dispose?.();
    client.dispose();
  }
});

function mockScrollMetrics(
  el: HTMLElement,
  metrics: { clientHeight: number; scrollHeight: number; scrollTop?: number; clientWidth?: number },
) {
  let ch = metrics.clientHeight;
  let sh = metrics.scrollHeight;
  let cw = metrics.clientWidth ?? 780;
  let top = metrics.scrollTop ?? 0;
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => ch });
  Object.defineProperty(el, "clientWidth", { configurable: true, get: () => cw });
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => sh });
  Object.defineProperty(el, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      const maxTop = Math.max(0, sh - ch);
      top = Math.max(0, Math.min(maxTop, v));
    },
  });
  return {
    set(next: Partial<{ clientHeight: number; scrollHeight: number; scrollTop: number; clientWidth: number }>) {
      if (next.clientHeight !== undefined) ch = next.clientHeight;
      if (next.clientWidth !== undefined) cw = next.clientWidth;
      if (next.scrollHeight !== undefined) sh = next.scrollHeight;
      if (next.scrollTop !== undefined) top = next.scrollTop;
    },
    getTop: () => top,
  };
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  readonly targets = new Set<Element>();
  readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  trigger() {
    if (this.targets.size) this.cb([], this as unknown as ResizeObserver);
  }
}

const origResizeObserver = globalThis.ResizeObserver;

afterEach(() => {
  cleanup();
  clearScrollMemoryForTests();
  MockResizeObserver.instances = [];
  globalThis.ResizeObserver = origResizeObserver;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("useThreadScroll & useLiveArrivals stability", () => {
  it("preserves follow velocity through new lines across 60 and 120 Hz without overshoot", () => {
    function simulate(hz: number) {
      let motion = { remaining: 38, velocity: 0 };
      const positions = [];
      let target = 38;
      for (let n = 0; n < hz; n++) {
        if (n === hz / 10) {
          target += 42;
          motion.remaining += 42;
        }
        const before = motion.remaining;
        motion = advanceThreadFollow(before, motion.velocity, 1000 / hz, 560, false);
        expect(motion.remaining).toBeGreaterThanOrEqual(0);
        expect(motion.remaining).toBeLessThanOrEqual(before);
        if ((n + 1) % (hz / 60) === 0) positions.push(target - motion.remaining);
      }
      expect(motion).toEqual({ remaining: 0, velocity: 0 });
      return positions;
    }
    const slow = simulate(60);
    const fast = simulate(120);
    for (const [index, top] of slow.entries()) expect(fast[index]).toBeCloseTo(top, 6);
    expect(advanceThreadFollow(8, 3, 16, 500, false).remaining).toBe(0);
    expect(advanceThreadFollow(600, 0, 120, 500, false)).toEqual(advanceThreadFollow(600, 0, 24, 500, false));
    expect(advanceThreadFollow(600, 0, 16, 500, true).remaining).toBeLessThan(
      advanceThreadFollow(600, 0, 16, 500, false).remaining,
    );
  });

  it("restores the reading message when a prepend changes both the measured rows and estimated height", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let messageTop = 110;

    function Harness() {
      ctrl = useThreadScroll({
        agentId: "a-message-anchor",
        ready: true,
        offsetForAnchor: (anchor) => (anchor.entryId === "current-message" ? messageTop - anchor.offset : undefined),
      });
      return (
        <div ref={ctrl.stageRef}>
          <div ref={ctrl.scrollRef}>
            <div ref={ctrl.colRef}>
              <div data-find-entry="current-message" />
            </div>
          </div>
        </div>
      );
    }

    const { container } = render(<Harness />);
    const scroller = ctrl.scrollRef.current!;
    const row = container.querySelector<HTMLElement>("[data-find-entry]")!;
    const metrics = mockScrollMetrics(scroller, { clientHeight: 400, scrollHeight: 800, scrollTop: 100 });
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 780, 400));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, messageTop - metrics.getTop(), 780, 100),
    );
    act(() => {
      const finish = ctrl.beginPrependAnchor();
      messageTop += 600;
      metrics.set({ scrollHeight: 1_900 });
      for (const observer of MockResizeObserver.instances) observer.trigger();
      finish();
      vi.advanceTimersToNextFrame();
    });
    expect(metrics.getTop()).toBe(700);
    expect(row.getBoundingClientRect().top).toBe(10);
    expect(ctrl.readingEntryId).toBe("current-message");

    // Once the prepend has settled, only a shift above the bookmark needs compensation.
    act(() => {
      vi.advanceTimersByTime(300);
      messageTop += 44;
      metrics.set({ scrollHeight: 1_944 });
      for (const observer of MockResizeObserver.instances) observer.trigger();
    });
    expect(row.getBoundingClientRect().top).toBe(10);
    const write = vi.spyOn(scroller, "scrollTop", "set");
    act(() => {
      metrics.set({ scrollHeight: 2_000 });
      for (const observer of MockResizeObserver.instances) observer.trigger();
      // The user moved before the next scroll event. The old bookmark is stale.
      metrics.set({ scrollTop: 724, scrollHeight: 2_020 });
      for (const observer of MockResizeObserver.instances) observer.trigger();
    });
    expect(write).not.toHaveBeenCalled();
  });

  it("preserves ongoing upward scroll momentum across prepend settling without yanking or aborting the anchor", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let messageTop = 110;

    function Harness() {
      ctrl = useThreadScroll({
        agentId: "a-momentum-anchor",
        ready: true,
        offsetForAnchor: (anchor) => (anchor.entryId === "current-message" ? messageTop - anchor.offset : undefined),
      });
      return (
        <div ref={ctrl.stageRef}>
          <div ref={ctrl.scrollRef}>
            <div ref={ctrl.colRef}>
              <div data-find-entry="current-message" />
            </div>
          </div>
        </div>
      );
    }

    const { container } = render(<Harness />);
    const scroller = ctrl.scrollRef.current!;
    const row = container.querySelector<HTMLElement>("[data-find-entry]")!;
    const metrics = mockScrollMetrics(scroller, { clientHeight: 400, scrollHeight: 800, scrollTop: 100 });
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 780, 400));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, messageTop - metrics.getTop(), 780, 100),
    );

    act(() => {
      // Capture anchor, then finish() before layout commits — inertial wheel arrives before commit!
      const finish = ctrl.beginPrependAnchor();
      finish();
      fireEvent.wheel(scroller, { deltaY: -24 });
      // Commit arrives on the next frame: anchor must STILL be alive (not aborted by inertial wheel).
      messageTop += 600;
      metrics.set({ scrollHeight: 1_900 });
      for (const observer of MockResizeObserver.instances) observer.trigger();
      expect(metrics.getTop()).toBe(700);

      // During settling frames, user's ongoing momentum scrolls UP by 45px (700 -> 655).
      fireEvent.wheel(scroller, { deltaY: -45 });
      metrics.set({ scrollTop: 655 });
      fireEvent.scroll(scroller);

      // Meanwhile a newly measured virtual row above grows by +120px (messageTop 710 -> 830).
      // Settling must compensate ONLY the +120px layout shift (655 -> 775), preserving the -45px scroll!
      messageTop += 120;
      metrics.set({ scrollHeight: 2_020 });
      vi.advanceTimersToNextFrame();
      expect(metrics.getTop()).toBe(775);
      expect(row.getBoundingClientRect().top).toBe(55); // original 10 + 45px user scroll
    });
  });

  it("never fights an upward wheel scroll near the bottom and re-attaches only on downward scroll", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});
    const flushRaf = () => {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const cb of batch) cb(performance.now());
    };

    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-up", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1000, scrollTop: 600 });

    // Trigger initial observation & confirm pinned at bottom.
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
      flushRaf();
    });
    expect(metrics.getTop()).toBe(600);
    expect(ctrl.pinned).toBe(true);

    fireEvent.keyDown(scrollEl, { key: "PageUp", ctrlKey: true });
    expect(ctrl.pinned).toBe(true);

    // User gently scrolls UP by 10px (still within REATTACH_PX=24 of bottom).
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -12 });
      metrics.set({ scrollTop: 590 });
      fireEvent.scroll(scrollEl);
    });

    // Streaming grows content below; viewport must stay at 590 (NEVER yanked back down to bottom!).
    act(() => {
      metrics.set({ scrollHeight: 1180 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      flushRaf();
    });
    expect(metrics.getTop()).toBe(590);

    // Scrolling up further clears show threshold (80px at ch=400) and exposes the jump pill.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -40 });
      metrics.set({ scrollTop: 550 }); // gap = 1180 - 550 - 400 = 230 >= 80
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(true);

    // Content shrinks while detached reading (e.g. completed turn folds): must NOT silently re-pin,
    // yet hides the jump pill immediately because the user is now only 10px from the bottom.
    act(() => {
      metrics.set({ scrollHeight: 960 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(false);

    // User intentionally scrolls DOWN back to the bottom -> smoothly re-attaches!
    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.wheel(scrollEl, { deltaY: 100 });
      metrics.set({ scrollTop: 556 }); // gap = 960 - 556 - 400 = 4 <= 24
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(true);
  });

  it("does not falsely detach when a tall card arrives right after a downward wheel gesture", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-down", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1000, scrollTop: 600 });

    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.wheel(scrollEl, { deltaY: 24 });
      metrics.set({ scrollHeight: 2400 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.scroll(scrollEl);
    });
    expect(metrics.getTop()).toBe(600);
    act(() => vi.advanceTimersByTime(32));
    expect(metrics.getTop()).toBeGreaterThan(600);
    expect(metrics.getTop()).toBeLessThan(1000);
    act(() => vi.advanceTimersByTime(4000));
    expect(metrics.getTop()).toBe(2000);
    expect(ctrl.pinned).toBe(true);

    // A closing preview clamps scrollTop a little. Its replacement can grow the
    // thread again before the browser delivers that scroll event.
    act(() => {
      vi.advanceTimersByTime(500);
      metrics.set({ scrollTop: 1998, scrollHeight: 2466 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(true);
    expect(metrics.getTop()).toBe(2066);
  });

  it("attaches ResizeObserver and scroll listeners after cold-boot early-return mounts .scroll/.col", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let showScroller!: (show: boolean) => void;

    function Harness() {
      const [mounted, setMounted] = useState(false);
      showScroller = setMounted;
      ctrl = useThreadScroll({ agentId: "a-cold", ready: true });
      if (!mounted) return <div className="loading">loading</div>;
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    expect(MockResizeObserver.instances).toHaveLength(0);

    act(() => {
      showScroller(true);
    });

    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    expect(scrollEl).toBeTruthy();
    expect(MockResizeObserver.instances.some((ro) => ro.targets.has(scrollEl))).toBe(true);

    // Verify wheel listener attached after late mount actually detaches sticky-follow.
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1000, scrollTop: 600 });
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -60 });
      metrics.set({ scrollTop: 520 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
  });

  it("preserves reading scrollTop across keep-alive hidden tab display:none collapses", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Inner() {
      ctrl = useThreadScroll({ agentId: "a-tab", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const { rerender } = render(
      <TabVisibilityContext.Provider value={false}>
        <Inner />
      </TabVisibilityContext.Provider>,
    );
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1200, scrollTop: 800 });

    // Detach and read at scrollTop=240.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -100 });
      metrics.set({ scrollTop: 240 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(metrics.getTop()).toBe(240);

    // Hide tab (display:none collapses dimensions & resets browser scrollTop to 0).
    act(() => {
      metrics.set({ clientHeight: 0, scrollHeight: 0, scrollTop: 0 });
      rerender(
        <TabVisibilityContext.Provider value={true}>
          <Inner />
        </TabVisibilityContext.Provider>,
      );
      fireEvent.scroll(scrollEl);
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });

    // Revealing the tab and a queued scroll event must not force layout or replace the bookmark.
    const heightRead = vi.spyOn(scrollEl, "clientHeight", "get");
    act(() => {
      metrics.set({ clientHeight: 400, scrollHeight: 1200, scrollTop: 0 });
      rerender(
        <TabVisibilityContext.Provider value={false}>
          <Inner />
        </TabVisibilityContext.Provider>,
      );
    });
    fireEvent.scroll(scrollEl);
    expect(heightRead).not.toHaveBeenCalled();
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(ctrl.pinned).toBe(false);
    expect(metrics.getTop()).toBe(240);
  });

  it("keeps the current message through a fast tab switch and a late resize before scroll settles", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    const tops = [400, 600];
    function Harness() {
      ctrl = useThreadScroll({
        agentId: "fast-switch",
        ready: true,
        offsetForAnchor: (anchor) => tops[Number(anchor.entryId)]! - anchor.offset,
      });
      return (
        <div ref={ctrl.scrollRef}>
          <div ref={ctrl.colRef}>
            <div data-find-entry="0" />
            <div data-find-entry="1" />
          </div>
        </div>
      );
    }
    const view = (hidden: boolean) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Harness />
      </TabVisibilityContext.Provider>
    );
    const { rerender } = render(view(false));
    const el = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(el, { clientHeight: 400, scrollHeight: 1600 });
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 780, 400));
    const rows = [...el.querySelectorAll<HTMLElement>("[data-find-entry]")];
    rows.forEach((row, i) => {
      vi.spyOn(row, "getBoundingClientRect").mockImplementation(
        () => new DOMRect(0, tops[i]! - el.scrollTop, 780, 200),
      );
    });
    const resize = () => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    };
    act(resize);
    const scans = vi.spyOn(el, "querySelectorAll");
    act(() => {
      fireEvent.wheel(el, { deltaY: -520 });
      metrics.set({ scrollTop: 680 });
      fireEvent.scroll(el);
      for (let top = 679; top >= 650; top--) {
        metrics.set({ scrollTop: top });
        fireEvent.scroll(el);
      }
      vi.advanceTimersByTime(20);
    });
    expect(scans.mock.calls.filter(([selector]) => selector === "[data-find-entry]")).toHaveLength(1);
    expect(ctrl.readingEntryId).toBeNull();
    // The compositor moved again, but the tab is hidden before the next scroll event.
    metrics.set({ scrollTop: 608 });
    rerender(view(true));
    tops[1] = 780;
    metrics.set({ scrollHeight: 1780, scrollTop: 0 });
    rerender(view(false));
    act(resize);
    expect(el.scrollTop).toBe(788);
    expect(ctrl.readingEntryId).toBe("1");
    expect(ctrl.pinned).toBe(false);

    // A second gesture crosses into another row. A card above it loads
    // before the idle timer can publish a new reading position.
    act(() => {
      metrics.set({ scrollTop: 490 });
      fireEvent.scroll(el);
      tops[0] = 460;
      metrics.set({ scrollHeight: 1840 });
      resize();
    });
    expect(el.scrollTop).toBe(550);
    expect(ctrl.readingEntryId).toBe("0");
  });

  it("anchors scrollTop during prepend and excludes prepended history from live arrivals while expiring fresh IDs", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let latestFresh = new Set<string>();

    function Harness({ ids }: { ids: string[] }) {
      ctrl = useThreadScroll({ agentId: "a-older", ready: true });
      latestFresh = useLiveArrivals("a-older", true, ids);
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const { rerender } = render(<Harness ids={["e3", "e4"]} />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 800, scrollTop: 100 });

    // Prepend older history with anchor active.
    let finishAnchor!: () => void;
    act(() => {
      finishAnchor = ctrl.beginPrependAnchor();
      rerender(<Harness ids={["e1", "e2", "e3", "e4"]} />);
      metrics.set({ scrollHeight: 1300 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      finishAnchor();
    });
    // scrollTop shifts by exact +500px delta so visible content stays locked in place.
    expect(metrics.getTop()).toBe(600);
    // Prepended older entries are NOT marked fresh.
    expect(latestFresh.has("e1")).toBe(false);
    expect(latestFresh.has("e2")).toBe(false);

    // Tail live arrival IS marked fresh, then expires after 900ms so future recycles never replay animations.
    act(() => {
      rerender(<Harness ids={["e1", "e2", "e3", "e4", "e5"]} />);
    });
    expect(latestFresh.has("e5")).toBe(true);
    act(() => {
      vi.advanceTimersByTime(950);
    });
    expect(latestFresh.has("e5")).toBe(false);
  });

  it("snaps initial post-load measurement settles directly to bottom without rAF chase, while yielding immediately to upward scroll", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 1);
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness({ ready }: { ready: boolean }) {
      ctrl = useThreadScroll({ agentId: "a-settle", ready });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const { rerender } = render(<Harness ready={false} />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1000, scrollTop: 0 });

    // The first visible layout pins the initial history before the browser paints.
    act(() => {
      rerender(<Harness ready={true} />);
    });
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(600);
    rafSpy.mockClear();

    // Virtualizer/media measurement refines height 60ms after load -> snaps cleanly (zero rAF chase bounce).
    act(() => {
      vi.advanceTimersByTime(60);
      metrics.set({ scrollHeight: 1120 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(720);
    expect(rafSpy).not.toHaveBeenCalled();

    // User scrolls upward immediately -> cancels settle window and preserves reading offset.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -40 });
      metrics.set({ scrollTop: 640 });
      fireEvent.scroll(scrollEl);
      metrics.set({ scrollHeight: 1200 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(640);
    expect(ctrl.pinned).toBe(false);
  });

  it("compensates a late card above the pinned viewport without snapping new output below it", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let messageTop = 970;
    function Harness() {
      ctrl = useThreadScroll({
        agentId: "late-cards",
        ready: true,
        pendingSend: true,
        offsetForAnchor: (anchor) => messageTop - anchor.offset,
      });
      return (
        <div ref={ctrl.scrollRef}>
          <div ref={ctrl.colRef}>
            <div data-find-entry="message" />
          </div>
        </div>
      );
    }
    render(<Harness />);
    const el = ctrl.scrollRef.current!;
    const row = el.querySelector<HTMLElement>("[data-find-entry]")!;
    const metrics = mockScrollMetrics(el, { clientHeight: 400, scrollHeight: 1400 });
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 780, 400));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, messageTop - el.scrollTop, 780, 240),
    );
    const resize = () => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    };
    act(resize);
    act(() => vi.advanceTimersByTime(1000));
    messageTop += 960;
    metrics.set({ scrollHeight: 2360 });
    act(resize);
    expect(row.getBoundingClientRect().top).toBe(-30);
    metrics.set({ scrollHeight: 2560 });
    act(resize);
    expect(el.scrollTop).toBe(1960);
    act(() => vi.advanceTimersByTime(500));
    expect(el.scrollTop).toBe(2160);
  });

  it("anchors small layout corrections outside a running turn before paint and yields to scrollbar drag", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const rafSpy = vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 1);
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-stream-anchor", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 800, scrollHeight: 2000, scrollTop: 1200 });

    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    // Expire the initial settle window.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    rafSpy.mockClear();

    // Layout corrections to a settled thread stay pinned without a chase.
    for (const nextSh of [2021, 2063, 2183]) {
      act(() => {
        metrics.set({ scrollHeight: nextSh });
        for (const ro of MockResizeObserver.instances) ro.trigger();
      });
      expect(metrics.getTop()).toBe(nextSh - 800);
      expect(ctrl.stageRef.current?.dataset.scrollBottom).toBe("false");
    }
    expect(rafSpy).not.toHaveBeenCalled();

    // Active mouse scrollbar drag is never fought by ResizeObserver growth.
    Object.defineProperty(scrollEl, "offsetWidth", { configurable: true, get: () => 780 });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 780,
      bottom: 800,
      width: 780,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => {
      fireEvent.pointerDown(scrollEl, { pointerType: "mouse", clientX: 775 });
      metrics.set({ scrollHeight: 2225 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(2183 - 800);
    act(() => {
      fireEvent.pointerUp(window);
    });
  });

  it("glides through a send and bursty line wraps on one clock, then yields to the reader", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-live", ready: true, pendingSend: true });
      return (
        <div ref={ctrl.stageRef}>
          <div ref={ctrl.scrollRef}>
            <div ref={ctrl.colRef} />
          </div>
        </div>
      );
    }
    render(<Harness />);
    const scroller = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(scroller, { clientHeight: 600, scrollHeight: 1200 });
    const resize = (scrollHeight: number) => {
      metrics.set({ scrollHeight });
      act(() => {
        for (const ro of MockResizeObserver.instances) ro.trigger();
      });
    };
    resize(1200);
    expect(scroller.scrollTop).toBe(600);
    act(() => vi.advanceTimersByTime(500));
    resize(1313);
    act(() => ctrl.pinToLatest());
    expect(scroller.scrollTop).toBe(600);
    act(() => vi.advanceTimersToNextFrame());
    expect(scroller.scrollTop).toBeGreaterThan(600);
    expect(scroller.scrollTop).toBeLessThan(713);
    resize(1355);
    resize(1390);
    for (let i = 0; i < 40; i++) {
      const before = scroller.scrollTop;
      act(() => vi.advanceTimersToNextFrame());
      expect(scroller.scrollTop).toBeGreaterThanOrEqual(before);
      expect(scroller.scrollTop - before).toBeLessThan(35);
      expect(ctrl.stageRef.current?.dataset.scrollBottom).toBe("false");
    }
    expect(scroller.scrollTop).toBe(790);
    resize(1432);
    act(() => vi.advanceTimersToNextFrame());
    fireEvent.wheel(scroller, { deltaY: -8 });
    const reading = scroller.scrollTop;
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.stageRef.current?.dataset.scrollBottom).toBe("true");
    resize(1450);
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(reading);
  });

  function renderPreviewThread() {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const turn: Turn = {
      id: "t-preview",
      agentId: "a-preview",
      status: "running",
      index: 1,
      startedAt: 0,
      endedAt: null,
      message: null,
    };
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness({ running, pendingSend }: { running: boolean; pendingSend: boolean }) {
      ctrl = useThreadScroll({ agentId: turn.agentId, ready: true, windowTurns: running ? [turn] : [], pendingSend });
      return (
        <div ref={ctrl.scrollRef}>
          <div ref={ctrl.colRef}>
            <div className="tool-wrap">
              <div className="tool-tail" />
            </div>
          </div>
        </div>
      );
    }
    const view = ({ hidden = false, running = true, pendingSend = false } = {}) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Harness running={running} pendingSend={pendingSend} />
      </TabVisibilityContext.Provider>
    );
    const { rerender } = render(view());
    const scroller = ctrl.scrollRef.current!;
    const column = ctrl.colRef.current!;
    const metrics = mockScrollMetrics(scroller, { clientHeight: 440, scrollHeight: 1440 });
    Object.defineProperty(column.firstElementChild, "offsetHeight", { value: 220 });
    const resize = (blockSize: number) => {
      const observer = MockResizeObserver.instances.find((ro) => ro.targets.has(column))!;
      const entry: ResizeObserverEntry = {
        target: column,
        borderBoxSize: [{ blockSize, inlineSize: scroller.clientWidth }],
        contentBoxSize: [],
        contentRect: column.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      act(() => observer.cb([entry], observer as unknown as ResizeObserver));
      return scroller.style.getPropertyValue("--thread-preview-space");
    };
    resize(1440);
    return { column, scroller, metrics, resize, view, rerender, controller: () => ctrl };
  }

  it("opens space only for small prose wraps at the live edge and releases height on detach", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const { container } = render(
      <div className="scroll" data-pin="latest">
        <div className="m prose">
          <Markdown text="Live reply" cls="prose-a" streaming />
        </div>
      </div>,
    );
    const scroller = container.querySelector<HTMLElement>(".scroll")!;
    const row = container.querySelector<HTMLDivElement>(".prose")!;
    const body = row.querySelector(".md")!;
    const detach = followReplyLines(row)!;
    const ro = MockResizeObserver.instances.find((observer) => observer.targets.has(body))!;
    const measure = (height: number, width = 350) => {
      const entry: ResizeObserverEntry = {
        target: body,
        contentRect: new DOMRect(0, 0, width, height),
        borderBoxSize: [],
        contentBoxSize: [],
        devicePixelContentBoxSize: [],
      };
      ro.cb([entry], ro as unknown as ResizeObserver);
    };
    const paint = () => act(() => vi.advanceTimersToNextFrame());
    measure(24);
    paint();
    expect(row.dataset.lineWrap).toBe("ready");
    measure(48);
    expect(row.style.getPropertyValue("--reply-height")).toBe("24px");
    paint();
    expect(row.dataset.lineWrap).toBe("glide");
    expect(row.style.getPropertyValue("--reply-height")).toBe("48px");
    measure(72, 280);
    paint();
    expect(row.dataset.lineWrap).toBe("ready");
    measure(96, 280);
    measure(216, 280);
    paint();
    expect(row.dataset.lineWrap).toBe("ready");
    scroller.dataset.pin = "reading";
    measure(240, 280);
    paint();
    expect(row.dataset.lineWrap).toBeUndefined();
    scroller.dataset.pin = "latest";
    measure(264, 280);
    paint();
    expect(row.dataset.lineWrap).toBe("ready");
    measure(288, 280);
    detach();
    paint();
    expect(ro.targets.size).toBe(0);
    expect(row.style.getPropertyValue("--reply-height")).toBe("");
    expect(row.dataset.lineWrap).toBeUndefined();
  });

  it("keeps short prompts still and follows only the overflow when a reply fills the pane", () => {
    vi.useFakeTimers();
    const { column, metrics, resize, scroller, controller } = renderPreviewThread();
    const animate = vi.fn();
    Object.defineProperty(scroller, "animate", { value: animate });
    column.textContent = "First prompt";
    metrics.set({ scrollTop: 0, scrollHeight: 440 });
    resize(220);
    const prompt = document.createElement("div");
    prompt.className = "m user";
    prompt.dataset.optimistic = "true";
    column.append(prompt);
    resize(320);
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(0);
    expect(animate).not.toHaveBeenCalled();
    expect(controller().showJump).toBe(false);

    metrics.set({ scrollHeight: 465 });
    resize(465);
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(25);
    expect(controller().pinned).toBe(true);
    expect(animate).not.toHaveBeenCalled();
  });

  it("keeps the latest reply in view through a split reflow and leaves a detached reader alone", () => {
    vi.useFakeTimers();
    const { metrics, resize, scroller, controller } = renderPreviewThread();
    vi.advanceTimersByTime(1000);
    // Rewrapping existing messages adds several screens without a single new message.
    metrics.set({ clientWidth: 390, scrollHeight: 3680 });
    resize(3680);
    expect(metrics.getTop()).toBe(3240);
    expect(controller().pinned).toBe(true);
    metrics.set({ clientHeight: 260 });
    resize(3680);
    expect(metrics.getTop()).toBe(3420);

    fireEvent.wheel(scroller, { deltaY: -100 });
    metrics.set({ scrollTop: 2800 });
    fireEvent.scroll(scroller);
    metrics.set({ clientWidth: 320, scrollHeight: 4300 });
    resize(4300);
    expect(metrics.getTop()).toBe(2800);
    expect(controller().pinned).toBe(false);
  });

  it("suspends a live glide while minimized and shows accumulated output before the first visible paint", () => {
    vi.useFakeTimers();
    const { scroller, column, metrics, resize, controller } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    metrics.set({ scrollHeight: 1700 });
    resize(1700);
    act(() => vi.advanceTimersToNextFrame());
    const before = scroller.scrollTop;
    expect(before).toBeLessThan(1260);
    try {
      act(() => setWindowInactive(true));
      metrics.set({ scrollHeight: 2450 });
      act(() => vi.advanceTimersByTime(500));
      expect(scroller.scrollTop).toBe(before);
      expect(MockResizeObserver.instances.some((ro) => ro.targets.has(column))).toBe(false);
    } finally {
      act(() => setWindowInactive(false));
    }
    resize(2450);
    expect(scroller.scrollTop).toBe(2010);
    expect(controller().pinned).toBe(true);
  });

  it("lets a wheel gesture interrupt a jump before another card resizes", () => {
    vi.useFakeTimers();
    const { scroller, metrics, resize, controller } = renderPreviewThread();
    fireEvent.wheel(scroller, { deltaY: -640 });
    metrics.set({ scrollTop: 360 });
    fireEvent.scroll(scroller);
    act(() => controller().jumpToLatest());
    act(() => vi.advanceTimersByTime(48));
    expect(scroller.scrollTop).toBeGreaterThan(360);
    expect(scroller.scrollTop).toBeLessThan(1000);
    fireEvent.wheel(scroller, { deltaY: -230 });
    const stopped = scroller.scrollTop - 230;
    metrics.set({ scrollTop: stopped, scrollHeight: 1667 });
    fireEvent.scroll(scroller);
    resize(1667);
    act(() => vi.advanceTimersByTime(500));
    expect(controller().pinned).toBe(false);
    expect(scroller.scrollTop).toBe(stopped);
  });

  it("pauses a live glide while selecting and stays put when a reply grew beyond the jump threshold", () => {
    vi.useFakeTimers();
    const { column, scroller, metrics, resize, controller } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    column.textContent = "Keep this sentence in view.";
    metrics.set({ scrollHeight: 1500 });
    resize(1500);
    const selection = document.getSelection()!;
    try {
      selection.selectAllChildren(column);
      // The range is live before the browser delivers selectionchange.
      act(() => vi.advanceTimersToNextFrame());
      expect(scroller.scrollTop).toBe(1000);
      act(() => controller().setTextSelection(true));
      expect(controller().pinned).toBe(false);
      metrics.set({ scrollHeight: 1900 });
      resize(1900);
      act(() => vi.advanceTimersByTime(500));
      expect(controller().showJump).toBe(true);
      selection.removeAllRanges();
      act(() => controller().setTextSelection(false));
      act(() => vi.advanceTimersByTime(500));
      expect(scroller.scrollTop).toBe(1000);
      expect(controller().pinned).toBe(false);
      act(() => controller().jumpToLatest());
      act(() => vi.advanceTimersByTime(500));
      expect(scroller.scrollTop).toBe(1460);
      expect(controller().pinned).toBe(true);
    } finally {
      selection.removeAllRanges();
    }
  });

  it("resumes a nearby tail on deselection unless the reader has scrolled up", () => {
    vi.useFakeTimers();
    const { scroller, metrics, resize, controller } = renderPreviewThread();
    act(() => controller().setTextSelection(true));
    metrics.set({ scrollHeight: 1465 });
    resize(1465);
    expect(scroller.scrollTop).toBe(1000);
    act(() => controller().setTextSelection(false));
    expect(controller().pinned).toBe(true);
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(1025);
    act(() => controller().setTextSelection(true));
    fireEvent.wheel(scroller, { deltaY: -10 });
    metrics.set({ scrollTop: 1015 });
    fireEvent.scroll(scroller);
    act(() => controller().setTextSelection(false));
    act(() => vi.advanceTimersByTime(500));
    expect(controller().pinned).toBe(false);
    expect(scroller.scrollTop).toBe(1015);
  });

  it("honors selection before the first overflow and gives an explicit send priority", () => {
    vi.useFakeTimers();
    const { scroller, metrics, resize, controller } = renderPreviewThread();
    metrics.set({ scrollHeight: 440, scrollTop: 0 });
    resize(440);
    act(() => controller().setTextSelection(true));
    metrics.set({ scrollHeight: 565 });
    resize(565);
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(0);
    expect(controller().showJump).toBe(true);
    act(() => controller().pinToLatest());
    act(() => vi.advanceTimersByTime(500));
    expect(scroller.scrollTop).toBe(125);
    act(() => controller().setTextSelection(false));
    expect(controller().pinned).toBe(true);
  });

  it("keeps gliding through the last buffered line even after the turn completes", () => {
    vi.useFakeTimers();
    const { metrics, resize, view, rerender } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    rerender(view({ running: false }));
    metrics.set({ scrollHeight: 1499 });
    resize(1499);
    expect(metrics.getTop()).toBe(1000);
    act(() => vi.advanceTimersByTime(60));
    expect(metrics.getTop()).toBeGreaterThan(1000);
    expect(metrics.getTop()).toBeLessThan(1059);
    act(() => vi.advanceTimersByTime(500));
    expect(metrics.getTop()).toBe(1059);
    metrics.set({ scrollHeight: 1520 });
    resize(1520);
    expect(metrics.getTop()).toBe(1080);
  });

  it("recognizes a delayed virtual correction without ignoring the next upward gesture", () => {
    vi.useFakeTimers();
    const { scroller, metrics, controller } = renderPreviewThread();
    metrics.set({ scrollTop: 920 });
    rememberVirtualCorrection(scroller);
    act(() => {
      vi.advanceTimersByTime(1000);
      metrics.set({ scrollHeight: 1590 });
      fireEvent.scroll(scroller);
    });
    expect(controller().pinned).toBe(true);
    act(() => {
      vi.advanceTimersByTime(500);
      metrics.set({ scrollTop: 920 });
      fireEvent.scroll(scroller);
    });
    expect(controller().pinned).toBe(false);
  });

  it("tracks small animated row increments directly but glides to a new line of text", () => {
    vi.useFakeTimers();
    const { column, metrics, resize } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    for (const height of [1442, 1449, 1460, 1467, 1470]) {
      metrics.set({ scrollHeight: height });
      resize(height);
      expect(metrics.getTop()).toBe(height - 440);
    }
    metrics.set({ scrollHeight: 1495 });
    resize(1495);
    expect(metrics.getTop()).toBe(1030);
    act(() => vi.advanceTimersByTime(400));
    expect(metrics.getTop()).toBe(1055);
    // One delayed frame in a line already being eased by CSS.
    const row = document.createElement("div");
    row.dataset.lineWrap = "glide";
    column.append(row);
    metrics.set({ scrollHeight: 1518 });
    resize(1518);
    expect(metrics.getTop()).toBe(1078);
    metrics.set({ scrollHeight: 1600 });
    resize(1600);
    expect(metrics.getTop()).toBe(1078);
  });

  it("skips preview scans on prose resizes and notices a preview inserted later", () => {
    const { column, metrics, resize } = renderPreviewThread();
    column.replaceChildren();
    resize(1440);
    const query = vi.spyOn(column, "querySelector");
    for (let height = 1442; height <= 1460; height += 2) {
      metrics.set({ scrollHeight: height });
      resize(height);
    }
    expect(query).not.toHaveBeenCalled();
    const step = document.createElement("div");
    Object.defineProperty(step, "offsetHeight", { value: 120 });
    const peek = document.createElement("div");
    peek.className = "think-peek";
    step.append(peek);
    column.append(step);
    metrics.set({ scrollHeight: 1580 });
    resize(1580);
    step.remove();
    expect(resize(1460)).toBe("120px");
  });

  it("holds the status in place as a standalone preview becomes a work group", () => {
    vi.useFakeTimers();
    const { column, metrics, resize } = renderPreviewThread();
    const step = document.createElement("div");
    step.className = "m tight";
    const preview = document.createElement("div");
    preview.innerHTML = '<div class="think-peek"></div>';
    Object.defineProperty(preview, "offsetHeight", { value: 48 });
    Object.defineProperty(step, "offsetHeight", { value: 76 });
    step.append(preview);
    const status = document.createElement("div");
    status.className = "live";
    column.replaceChildren(step, status);
    metrics.set({ scrollHeight: 1500 });
    resize(1500.25);
    expect(resize(1500)).toBe("");
    act(() => vi.advanceTimersByTime(500));
    const group = document.createElement("div");
    group.className = "turn-group";
    group.dataset.active = "true";
    group.dataset.fresh = "true";
    step.replaceWith(group);
    expect(resize(1446)).toBe("54px");
    expect(status.style.translate).toBe("0 54px");
    expect(resize(1482)).toBe("18px");
    expect(status.style.translate).toBe("0 18px");
    expect(resize(1500)).toBe("");
    expect(status.style.translate).toBe("");
  });

  it("does not reserve a running tool preview a second time when closing the whole group", () => {
    const { column, metrics, resize } = renderPreviewThread();
    resize(1440);
    const closing = document.createElement("div");
    closing.className = "proc-closing";
    closing.append(column.firstElementChild!);
    column.append(closing);
    for (const height of [1420, 1380, 1300]) {
      metrics.set({ scrollHeight: height, scrollTop: height - 440 });
      expect(resize(height)).toBe("");
      expect(metrics.getTop()).toBe(height - 440);
    }
  });

  it("tracks new log lines while the output is open without a second chase", () => {
    vi.useFakeTimers();
    const { column, metrics, resize } = renderPreviewThread();
    const tool = column.firstElementChild as HTMLElement;
    tool.dataset.status = "running";
    tool.firstElementChild!.className = "tool-out-collapse";
    act(() => vi.advanceTimersByTime(500));
    metrics.set({ scrollHeight: 1460 });
    resize(1460);
    expect(metrics.getTop()).toBe(1020);
    tool.dataset.status = "completed";
    metrics.set({ scrollHeight: 1480 });
    resize(1480);
    expect(metrics.getTop()).toBe(1020);
  });

  it("does not double-count the remaining height of an animated log exit", () => {
    const { column, metrics, resize } = renderPreviewThread();
    resize(1440);
    const closing = column.firstElementChild!;
    closing.classList.add("tail-collapse");
    closing.setAttribute("data-open", "false");
    for (const height of [1437, 1410, 1390]) {
      metrics.set({ scrollHeight: height });
      expect(resize(height)).toBe("");
    }
  });

  it("lets a closing tool group absorb a new reply without bouncing a pinned conversation", () => {
    const { column, metrics, resize, controller } = renderPreviewThread();
    const track = document.createElement("div");
    track.className = "proc-closing";
    Object.defineProperty(track, "offsetHeight", { value: 80 });
    column.replaceChildren(track);
    metrics.set({ scrollHeight: 1462 });
    resize(1462);
    expect(metrics.getTop()).toBe(1000);
    expect(controller().pinned).toBe(true);
    // A reply taller than the remaining track must still be followed.
    metrics.set({ scrollHeight: 1530 });
    resize(1530);
    expect(metrics.getTop()).toBe(1090);
    track.classList.remove("proc-closing");
    metrics.set({ scrollHeight: 1550 });
    resize(1550);
    expect(metrics.getTop()).toBe(1110);
  });

  it("absorbs a missing preview without accumulating the full height of a folding group", () => {
    vi.useFakeTimers();
    const { column, scroller, metrics, resize, view, rerender } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    resize(1440);
    expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("1440px");
    column.replaceChildren();
    // A synchronous layout read can clamp scrollTop before ResizeObserver.
    metrics.set({ scrollTop: 930, scrollHeight: 1370 });
    fireEvent.scroll(scroller);
    metrics.set({ scrollHeight: 1440 });
    expect(resize(1370)).toBe("70px");
    expect(metrics.getTop()).toBe(1000);
    const group = document.createElement("div");
    group.className = "proc-closing proc-auto-closing";
    column.append(group);
    expect(resize(1397)).toBe("43px");
    expect(resize(1310)).toBe("43px");
    expect(resize(1220)).toBe("43px");
    group.remove();
    expect(resize(1280)).toBe("");
    act(() => vi.advanceTimersByTime(500));
    expect(metrics.getTop()).toBe(1000);
    rerender(view({ running: false }));
    expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("");
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
  });

  it("keeps the latest status near the composer throughout a large auto-fold", () => {
    vi.useFakeTimers();
    const { column, scroller, metrics, resize } = renderPreviewThread();
    const closing = document.createElement("div");
    closing.className = "proc-closing proc-auto-closing";
    column.replaceChildren(closing);
    for (const height of [1400, 1290, 1200, 480, 451, 436, 412]) {
      metrics.set({ scrollHeight: Math.max(440, height), scrollTop: Math.max(0, height - 440) });
      expect(resize(height)).toBe("");
      expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("");
    }
    closing.remove();
    act(() => vi.advanceTimersByTime(750));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
    expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("");
  });

  it("releases unused fold space while work continues and handles another preview in the same turn", () => {
    vi.useFakeTimers();
    const { scroller, resize, controller } = renderPreviewThread();
    resize(1440);
    expect(resize(1284)).toBe("156px");
    act(() => vi.advanceTimersByTime(100));
    expect(resize(1324)).toBe("116px");
    act(() => vi.advanceTimersByTime(600));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
    expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("");
    expect(controller().pinned).toBe(true);
    resize(1510);
    expect(scroller.dataset.holdPreview).toBe("true");
    expect(resize(1450)).toBe("60px");
  });

  it("settles a completed turn when a slight upward gesture only reveals reserved space", () => {
    vi.useFakeTimers();
    const { scroller, metrics, resize, controller, view, rerender } = renderPreviewThread();
    resize(1440);
    expect(resize(1284)).toBe("156px");
    act(() => {
      fireEvent.wheel(scroller, { deltaY: -76 });
      metrics.set({ scrollTop: 924 });
      fireEvent.scroll(scroller);
    });
    rerender(view({ running: false }));
    expect(controller().pinned).toBe(false);
    act(() => vi.advanceTimersByTime(800));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
    expect(controller().pinned).toBe(true);
    expect(controller().showJump).toBe(false);
  });

  it("leaves a reader above the true tail in place when a fold settles", () => {
    vi.useFakeTimers();
    const { scroller, metrics, resize, controller, view, rerender } = renderPreviewThread();
    resize(1440);
    expect(resize(1284)).toBe("156px");
    act(() => {
      fireEvent.wheel(scroller, { deltaY: -360 });
      metrics.set({ scrollTop: 640 });
      fireEvent.scroll(scroller);
    });
    rerender(view({ running: false }));
    act(() => vi.advanceTimersByTime(800));
    expect(scroller.scrollTop).toBe(640);
    expect(controller().pinned).toBe(false);
    expect(controller().showJump).toBe(true);
  });

  it("bounds the preview floor by available reading space in a short viewport", () => {
    const { scroller, metrics, resize } = renderPreviewThread();
    metrics.set({ clientHeight: 136 });
    resize(1440);
    resize(1500);
    expect(resize(1360)).toBe("48px");
    expect(scroller.style.getPropertyValue("--thread-preview-floor")).toBe("1408px");
    expect(resize(1410)).toBe("");
  });

  it("stops an in-flight follow when a collapsing tool log will absorb the incoming lines", () => {
    vi.useFakeTimers();
    const { column, metrics, resize, controller } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    metrics.set({ scrollHeight: 1500 });
    resize(1500);
    act(() => vi.advanceTimersToNextFrame());
    const top = metrics.getTop();
    expect(top).toBeGreaterThan(1000);
    expect(top).toBeLessThan(1060);
    const track = document.createElement("div");
    track.className = "proc-closing";
    Object.defineProperty(track, "offsetHeight", { value: 110 });
    column.replaceChildren(track);
    metrics.set({ scrollHeight: 1530 });
    resize(1530);
    act(() => vi.advanceTimersByTime(100));
    expect(metrics.getTop()).toBe(top);
    expect(controller().pinned).toBe(true);
    track.remove();
    resize(1530);
    act(() => vi.advanceTimersByTime(500));
    expect(metrics.getTop()).toBe(1090);
  });

  it("keeps live wraps synchronous with reduced motion", () => {
    vi.useFakeTimers();
    const { metrics, resize } = renderPreviewThread();
    act(() => vi.advanceTimersByTime(500));
    const matchMedia = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((query) =>
      query.includes("prefers-reduced-motion") ? ({ matches: true } as MediaQueryList) : matchMedia(query),
    );
    metrics.set({ scrollHeight: 1482 });
    resize(1482);
    expect(metrics.getTop()).toBe(1042);
  });

  it("uses automatic preview space for incoming lines without saving manual close animations", () => {
    const { column, scroller, metrics, resize, view, rerender } = renderPreviewThread();
    // During a manual close, the preview and the full log briefly overlap.
    const closing = document.createElement("div");
    closing.className = "tool-out-collapse";
    closing.dataset.open = "false";
    Object.defineProperty(closing, "offsetHeight", { value: 32 });
    column.append(closing);
    resize(1522);
    closing.remove();
    expect(resize(1490)).toBe("");
    expect(resize(1334)).toBe("156px");
    expect(resize(1404)).toBe("86px");
    metrics.set({ clientWidth: 480 });
    expect(resize(1500)).toBe("");
    resize(1550);
    expect(resize(1480)).toBe("70px");
    rerender(view({ running: false }));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
  });

  it("preserves a nearby reader across tab switches and stop, then consumes reserved space on the next send", () => {
    const { scroller, metrics, resize, controller, view, rerender } = renderPreviewThread();
    resize(1540);
    expect(resize(1384)).toBe("156px");
    act(() => {
      fireEvent.wheel(scroller, { deltaY: -11 });
      metrics.set({ scrollHeight: 1540, scrollTop: 1089 });
      fireEvent.scroll(scroller);
    });
    rerender(view({ hidden: true }));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("156px");
    rerender(view());
    resize(1384);
    expect(scroller.scrollTop).toBe(1089);
    expect(controller().pinned).toBe(false);

    // The last 76px of live status can disappear together with a stop.
    // Model the browser clamping before the column observer gets its turn.
    rerender(view({ running: false }));
    metrics.set({ scrollTop: 1024, scrollHeight: 1464 });
    fireEvent.scroll(scroller);
    metrics.set({ scrollHeight: 1540 });
    expect(resize(1308)).toBe("232px");
    expect(scroller.scrollTop).toBe(1089);
    rerender(view({ running: false, pendingSend: true }));
    act(() => {
      metrics.set({ scrollTop: 1100 });
      fireEvent.wheel(scroller, { deltaY: 12 });
    });
    expect(controller().pinned).toBe(true);
    expect(resize(1441)).toBe("99px");
    rerender(view());
    expect(resize(1480)).toBe("60px");
    rerender(view({ running: false }));
    expect(scroller.style.getPropertyValue("--thread-preview-space")).toBe("");
  });

  it("keeps a nearby reader in range when the keyboard hides and reveals folded tool output", () => {
    const { scroller, metrics, resize, controller } = renderPreviewThread();
    resize(1440);
    expect(resize(1284)).toBe("156px");
    act(() => {
      fireEvent.wheel(scroller, { deltaY: -11 });
      metrics.set({ scrollTop: 989 });
      fireEvent.scroll(scroller);
    });
    bumpKeyboardMotionCount(1);
    try {
      metrics.set({ clientHeight: 260 });
      expect(resize(1284)).toBe("156px");
    } finally {
      bumpKeyboardMotionCount(-1);
    }
    // Streaming lines still consume the space while the keyboard is open.
    expect(resize(1344)).toBe("96px");
    metrics.set({ clientHeight: 440 });
    resize(1344);
    expect(scroller.scrollTop).toBe(989);
    expect(controller().pinned).toBe(false);
  });

  it("preserves a fractional reading anchor across repeated virtual thread resizes", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let messageTop = 500;
    function Harness() {
      ctrl = useThreadScroll({
        agentId: "a-virtual-resize",
        ready: true,
        offsetForAnchor: (anchor) => messageTop - anchor.offset,
      });
      return (
        <div ref={ctrl.scrollRef} data-thread-virtualized="true">
          <div ref={ctrl.colRef}>
            <div data-find-entry="message" />
          </div>
        </div>
      );
    }
    const view = (hidden: boolean) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Harness />
      </TabVisibilityContext.Provider>
    );
    const { rerender } = render(view(false));
    const el = ctrl.scrollRef.current!;
    const row = el.querySelector<HTMLElement>("[data-find-entry]")!;
    const metrics = mockScrollMetrics(el, { clientHeight: 500, scrollHeight: 2000 });
    vi.spyOn(el, "scrollTop", "set").mockImplementation((top) => metrics.set({ scrollTop: Math.round(top) }));
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 780, 500));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, messageTop - el.scrollTop, 780, 100),
    );
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.wheel(el, { deltaY: -1000 });
      metrics.set({ scrollTop: 500 });
      fireEvent.scroll(el);
      vi.advanceTimersByTime(250);
    });
    for (const width of [552, 780, 552, 780]) {
      act(() => {
        // During rotation a virtual row correction can report its scroll
        // after the width changed but before the viewport observer runs.
        markThreadScrollWrite(el);
        vi.advanceTimersByTime(500);
        metrics.set({ scrollTop: el.scrollTop + 12 });
        metrics.set({ clientWidth: width });
        messageTop = width === 552 ? 539.5 : 500;
        fireEvent.scroll(el);
        for (const ro of MockResizeObserver.instances) ro.trigger();
        expect(el.dataset.restoringAnchor).toBe("true");
        fireEvent.scroll(el);
        vi.advanceTimersByTime(200);
      });
      expect(el.dataset.restoringAnchor).toBeUndefined();
      expect(el.scrollTop).toBe(Math.round(messageTop));
    }
    // The same guard is needed on the first observer delivery after reveal,
    // even when the viewport size hasn't changed since hiding the tab.
    rerender(view(true));
    messageTop += 74;
    rerender(view(false));
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(el.scrollTop).toBe(messageTop);
    expect(el.dataset.restoringAnchor).toBe("true");
    // The last overscan row leaves after the observer ran. The list can
    // keep its total height while padding moves the bookmarked message.
    messageTop += 12;
    act(() => vi.advanceTimersToNextFrame());
    expect(el.dataset.restoringAnchor).toBeUndefined();
    expect(el.scrollTop).toBe(messageTop);

    // A real gesture before that last measurement has priority.
    act(() => {
      metrics.set({ clientWidth: 390 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.wheel(el, { deltaY: -40 });
      metrics.set({ scrollTop: messageTop - 40 });
      vi.advanceTimersToNextFrame();
    });
    expect(el.scrollTop).toBe(messageTop - 40);
  });

  it("keeps a manually opened summary below floating chrome without detaching for short disclosures", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-disclosure", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} style={{ scrollPaddingTop: "60px" }}>
            <div className="col" ref={ctrl.colRef}>
              <button type="button" className="compact-pill" aria-expanded="false">
                Summary
              </button>
            </div>
          </div>
        </div>
      );
    }
    const view = render(<Harness />);
    const el = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(el, { clientHeight: 400, scrollHeight: 1000, scrollTop: 600 });
    const resize = (scrollHeight: number) =>
      act(() => {
        metrics.set({ scrollHeight });
        for (const ro of MockResizeObserver.instances) ro.trigger();
      });
    resize(1000);
    const button = view.getByRole("button");
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 210, 200, 44));
    fireEvent.click(button);
    resize(1070);
    expect(metrics.getTop()).toBe(670);
    expect(ctrl.pinned).toBe(true);
    resize(1210);
    expect(metrics.getTop()).toBe(750);
    expect(ctrl.pinned).toBe(false);
    resize(1300);
    expect(metrics.getTop()).toBe(750);
    resize(1000);
    expect(ctrl.pinned).toBe(true);
    expect(metrics.getTop()).toBe(600);
    resize(1040);
    expect(metrics.getTop()).toBe(640);

    fireEvent.click(button);
    resize(1300);
    fireEvent.wheel(el, { deltaY: -70 });
    metrics.set({ scrollTop: 640 });
    resize(1040);
    expect(ctrl.pinned).toBe(false);
  });

  it("follows a long prompt's fold without a second glide and stops on an upward gesture", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "fold-prompt", ready: true });
      return (
        <div ref={ctrl.scrollRef}>
          <div ref={ctrl.colRef}>
            <button type="button" className="user-fold-btn" aria-expanded="false">
              Show full message
            </button>
          </div>
        </div>
      );
    }
    const view = render(<Harness />);
    const el = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(el, { clientHeight: 400, scrollHeight: 1000 });
    const resize = (scrollHeight: number) =>
      act(() => {
        metrics.set({ scrollHeight });
        for (const ro of MockResizeObserver.instances) ro.trigger();
      });
    resize(1000);
    act(() => vi.advanceTimersByTime(500));
    fireEvent.click(view.getByRole("button"));
    // The first height step can exceed the normal live-text follow threshold.
    resize(1300);
    expect(el.scrollTop).toBe(900);
    resize(1480);
    expect(el.scrollTop).toBe(1080);
    expect(ctrl.pinned).toBe(true);
    fireEvent.wheel(el, { deltaY: -100 });
    metrics.set({ scrollTop: 980 });
    fireEvent.scroll(el);
    resize(1750);
    act(() => vi.advanceTimersByTime(500));
    expect(el.scrollTop).toBe(980);
    expect(ctrl.pinned).toBe(false);
  });

  it("hides jump pill immediately when a folded turn or resize collapses content to fit the viewport", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-collapse-fit", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    // Simulate a live turn with 13 expanded tool calls overflowing an 800px desktop viewport.
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 800, scrollHeight: 2000, scrollTop: 1200 });

    // User scrolls all the way to the top (scrollTop = 0) while agent is working.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -400 });
      metrics.set({ scrollTop: 0 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(true);

    // Turn finishes and folds down to 350px (fits completely inside 800px viewport).
    // Browser does NOT fire a scroll event because scrollTop was already 0 — only ResizeObserver fires!
    act(() => {
      metrics.set({ scrollHeight: 350 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(ctrl.showJump).toBe(false);
    expect(ctrl.pinned).toBe(true);

    // Also verify the clamped-scroll path (user scrolled partway to 400, browser clamps scrollTop 400 -> 0 on fold).
    act(() => {
      metrics.set({ scrollHeight: 2000, scrollTop: 1200 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.wheel(scrollEl, { deltaY: -300 });
      metrics.set({ scrollTop: 400 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(true);

    act(() => {
      metrics.set({ scrollHeight: 350, scrollTop: 0 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(false);
    expect(ctrl.pinned).toBe(true);
  });

  it("applies positive hysteresis deadband so minor nudges and jitter never flicker the jump pill", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-hysteresis", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    // Desktop viewport ch=750 -> showPx=140, hidePx=40, maxTop=2250.
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 750, scrollHeight: 3000, scrollTop: 2250 });

    // Small upward nudges (30px, 80px, 135px) detach auto-follow immediately without flashing the jump pill.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -30 });
      metrics.set({ scrollTop: 2220 }); // gap = 30
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(false);

    act(() => {
      metrics.set({ scrollTop: 2115 }); // gap = 135 < 140
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(false);

    // Crossing showPx (140px) reveals the pill cleanly.
    act(() => {
      metrics.set({ scrollTop: 2100 }); // gap = 150 >= 140
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(true);

    // Scrolling back down into the deadband (41..139px) and oscillating never flickers the pill off/on.
    for (const gap of [130, 95, 110, 60, 85, 45]) {
      act(() => {
        metrics.set({ scrollTop: 2250 - gap });
        fireEvent.scroll(scrollEl);
      });
      expect(ctrl.showJump).toBe(true);
    }

    // Crossing below hidePx (40px) hides the pill immediately.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: 40 });
      metrics.set({ scrollTop: 2212 }); // gap = 38 <= 40
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(false);

    // Reaching REATTACH_PX (24px) re-attaches auto-follow cleanly.
    act(() => {
      metrics.set({ scrollTop: 2230 }); // gap = 20 <= 24
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(true);
    expect(ctrl.showJump).toBe(false);
  });

  it("surfaces jump pill on sustained detached streaming growth while suppressing transient resize spikes", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-stream-grow", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    // ch=750 -> showPx=140, hidePx=40.
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 750, scrollHeight: 1500, scrollTop: 750 });

    // User gently nudges up 20px (detached, pill hidden).
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -20 });
      metrics.set({ scrollTop: 730 }); // gap = 20
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(false);

    // Transient 40ms layout spike pushes gap to 220px then settles back to 20px -> zero flash!
    act(() => {
      metrics.set({ scrollHeight: 1700 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      vi.advanceTimersByTime(40);
    });
    expect(ctrl.showJump).toBe(false);
    act(() => {
      metrics.set({ scrollHeight: 1500 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      vi.advanceTimersByTime(100);
    });
    expect(ctrl.showJump).toBe(false);

    // Sustained streaming output grows content by 300px below -> pill appears cleanly once confirmed!
    act(() => {
      metrics.set({ scrollHeight: 1800 }); // gap = 320 >= 140
      for (const ro of MockResizeObserver.instances) ro.trigger();
      vi.advanceTimersByTime(90);
    });
    expect(ctrl.showJump).toBe(true);
    expect(ctrl.pinned).toBe(false);
  });

  it("ignores nested scroller wheels, horizontal gestures, shrink-clamps, and handles scrollbar drag-down & rubber-band", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    const innerRef = { current: null as HTMLDivElement | null };

    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-nested", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef}>
              <div
                className="out"
                style={{ overflowY: "auto" }}
                ref={(node) => {
                  innerRef.current = node;
                }}
              />
            </div>
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current;
    const innerEl = innerRef.current;
    if (!scrollEl || !innerEl) throw new Error("Expected scroll and inner elements");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1200, scrollTop: 800 });
    const innerMetrics = mockScrollMetrics(innerEl, { clientHeight: 150, scrollHeight: 500, scrollTop: 120 });

    // Horizontal-dominant wheel (e.g. wide table/code swipe) never detaches.
    act(() => {
      fireEvent.wheel(scrollEl, { deltaX: 40, deltaY: -3 });
    });
    expect(ctrl.pinned).toBe(true);

    // Upward wheel inside nested scrollable tool output (scrollTop=120 > 0) never detaches outer thread.
    act(() => {
      fireEvent.wheel(innerEl, { deltaY: -30 });
    });
    expect(ctrl.pinned).toBe(true);

    // Once nested scroller hits scrollTop=0, scroll chaining upward detaches outer thread cleanly.
    act(() => {
      innerMetrics.set({ scrollTop: 0 });
      fireEvent.wheel(innerEl, { deltaY: -30 });
    });
    expect(ctrl.pinned).toBe(false);

    // Re-pin and test browser shrink-clamp (e.g. composer shrinks / viewport grows 400 -> 500 while pinned).
    act(() => {
      ctrl.pinToLatest();
      vi.advanceTimersByTime(200);
      metrics.set({ clientHeight: 500, scrollTop: 700 }); // clamped from 800 -> 700, gap = 0
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(true);
    expect(ctrl.showJump).toBe(false);

    // Detach, then drag desktop scrollbar thumb DOWN quickly (< 450ms) to bottom -> must re-attach & hide pill!
    act(() => {
      fireEvent.wheel(scrollEl, { deltaY: -200 });
      metrics.set({ scrollTop: 200 }); // gap = 500 >= showPx
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(true);

    Object.defineProperty(scrollEl, "offsetWidth", { configurable: true, get: () => 780 });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 780,
      bottom: 500,
      width: 780,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => {
      fireEvent.pointerDown(scrollEl, { pointerType: "mouse", clientX: 775 });
      metrics.set({ scrollTop: 700 }); // dragged all the way to bottom
      fireEvent.scroll(scrollEl);
      fireEvent.pointerUp(window);
    });
    expect(ctrl.pinned).toBe(true);
    expect(ctrl.showJump).toBe(false);

    // Detach, scroll fast down with macOS bottom rubber-band overscroll (scrollTop 740 -> 710 -> 700 on maxTop=700).
    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.wheel(scrollEl, { deltaY: -200 });
      metrics.set({ scrollTop: 300 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(true);
    act(() => {
      vi.advanceTimersByTime(500);
      fireEvent.wheel(scrollEl, { deltaY: 400 });
      // Overscroll past maxTop (700) then rubber-band settle back to 700:
      metrics.set({ scrollTop: 740 });
      fireEvent.scroll(scrollEl);
      metrics.set({ scrollTop: 710 });
      fireEvent.scroll(scrollEl);
      metrics.set({ scrollTop: 700 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(true);
    expect(ctrl.showJump).toBe(false);
  });

  it("never shows jump pill on detachForNavigation for short threads or after hidden-tab collapse-to-fit", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Inner() {
      ctrl = useThreadScroll({ agentId: "a-nav-short", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const { rerender } = render(
      <TabVisibilityContext.Provider value={false}>
        <Inner />
      </TabVisibilityContext.Provider>,
    );
    const scrollEl = ctrl.scrollRef.current;
    if (!scrollEl) throw new Error("Expected scroll element");
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 800, scrollHeight: 350, scrollTop: 0 });

    // In-chat Find detaches auto-follow on a short conversation: data-pin becomes "reading" without showing jump pill!
    act(() => {
      ctrl.detachForNavigation();
    });
    expect(ctrl.pinned).toBe(false);
    expect(ctrl.showJump).toBe(false);

    // Long thread detached in Tab A, then hidden, collapses to fit while hidden, then restored -> zero stale pill!
    act(() => {
      metrics.set({ scrollHeight: 2000, scrollTop: 1200 });
      ctrl.pinToLatest();
      fireEvent.wheel(scrollEl, { deltaY: -300 });
      metrics.set({ scrollTop: 200 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.showJump).toBe(true);

    act(() => {
      metrics.set({ clientHeight: 0, scrollHeight: 0, scrollTop: 0 });
      rerender(
        <TabVisibilityContext.Provider value={true}>
          <Inner />
        </TabVisibilityContext.Provider>,
      );
    });

    // While hidden, turn finished and folded down to 350px.
    act(() => {
      metrics.set({ clientHeight: 800, scrollHeight: 350, scrollTop: 0 });
      rerender(
        <TabVisibilityContext.Provider value={false}>
          <Inner />
        </TabVisibilityContext.Provider>,
      );
    });
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(ctrl.showJump).toBe(false);
    expect(ctrl.pinned).toBe(true);
  });

  it("clears cold loading on disconnect, reveals the thread on recovery, and preserves cached messages", async () => {
    const workspace: Workspace = {
      id: "w-load",
      projectId: "p-load",
      hostId: "h-load",
      name: "demo",
      path: "/tmp/demo",
      branch: "main",
      primary: true,
      worktree: false,
      unavailable: null,
      role: null,
      originWorkspaceId: null,
      baseRef: null,
      archived: false,
      createdAt: 1000,
    };
    const agent: Agent = {
      id: "a-load",
      workspaceId: "w-load",
      title: "Load UX Test",
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1000,
      updatedAt: 1000,
    };

    let resolveConv!: () => void;
    let refreshError = false;
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const customClient: HostClient = {
      ...baseClient,
      snapshot: async () => ({
        seq: 1,
        host: {
          id: "h-load",
          instanceId: "inst-load",
          dataEpoch: "e1",
          name: "local",
          kind: "local",
          status: "online",
          version: "0.1.0",
        },
        executors: [],
        projects: [{ id: "p-load", name: "Demo", personal: false, groupKey: null, createdAt: 1000 }],
        workspaces: [workspace],
        agents: [agent],
        library: [],
        schedules: [],
        runs: [],
      }),
      conversation: async () => {
        if (refreshError) throw new TypeError("Failed to fetch");
        return new Promise((resolve) => {
          resolveConv = () =>
            resolve({
              agentId: "a-load",
              turns: [
                {
                  id: "t1",
                  agentId: "a-load",
                  index: 1,
                  status: "completed",
                  startedAt: 1000,
                  endedAt: 2000,
                  message: null,
                },
              ],
              items: [
                {
                  id: "u1",
                  agentId: "a-load",
                  turnId: "t1",
                  order: 0,
                  createdAt: 1000,
                  kind: "user_message",
                  text: "Hello smooth thread",
                  mentions: [],
                },
              ],
              hasMore: false,
              oldestTurnIndex: 1,
              seq: 1,
            });
        });
      },
      observe: (_since, signal, onOpen) =>
        (async function* () {
          onOpen?.({ instanceId: "inst-load" });
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        })(),
    };

    const store = createHostStore(customClient, { reconnectDelayMs: 50 });
    store.start();
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");

    function ShellHarness() {
      const overlays = useOverlays();
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: webPlatform(),
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      return (
        <ShellContext.Provider value={api}>
          <Conversation agentId="a-load" paneId="p-main" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <HostProvider store={store}>
            <OverlayProvider>
              <ShellHarness />
            </OverlayProvider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    await waitFor(() => expect(container.querySelector(".thread-loading .thread-skel")).toBeTruthy());

    await act(async () => store.stop());
    expect(container.querySelector(".notice.err")).toBeNull();
    const retry = await screen.findByRole("button", { name: "重试" });
    expect(container.querySelector(".thread-loading")).toBeNull();
    expect(retry.closest(".notice")?.classList.contains("err")).toBe(false);
    expect(retry.closest(".conv-history-recovery")?.textContent).toContain(translate(i18n, "conv.waitingForHistory"));

    fireEvent.click(retry);
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    await act(async () => {
      resolveConv();
    });
    await waitFor(() => expect(container.querySelector(".m.user")).toBeTruthy());
    expect(container.querySelector(".conv-swr-bar, .thread-loading")).toBeNull();
    const col = container.querySelector<HTMLElement>(".col");
    expect(col?.dataset.ready).toBe("true");
    expect(col?.dataset.reveal).toBe("fade");

    const message = container.querySelector(".m.user");
    await act(async () => {
      store.stop();
    });
    expect(container.querySelector(".thread-cache-banner")).toBeNull();
    expect(container.querySelector(".m.user")).toBe(message);

    refreshError = true;
    await act(async () => {
      await store.loadConversation("a-load");
    });
    expect(container.querySelector(".scroll-stage > .thread-cache-banner")).toBeTruthy();
    expect(col?.querySelector(".thread-cache-banner")).toBeNull();
    expect(container.querySelector(".m.user")).toBe(message);

    baseClient.dispose();
  });
  afterEach(() => {
    clearThreadHeightCacheForTests();
  });

  it("gates first-frame paint with data-scroll-settling until ResizeObserver anchors pinned tail without premature layout reads", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Harness({ ready }: { ready: boolean }) {
      ctrl = useThreadScroll({ agentId: "a-paint-gate", ready });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const view = (ready: boolean, hidden = false) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Harness ready={ready} />
      </TabVisibilityContext.Provider>
    );
    const { rerender } = render(view(false));
    const scrollEl = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 400, scrollHeight: 1600, scrollTop: 0 });
    const heightRead = vi.spyOn(scrollEl, "clientHeight", "get");

    act(() => {
      rerender(view(true));
    });
    // Before ResizeObserver delivers, scroll-settling hides the unpositioned frame with zero sync layout reads.
    expect(scrollEl.dataset.scrollSettling).toBe("true");
    expect(heightRead).not.toHaveBeenCalled();

    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(1200);
    expect(scrollEl.dataset.scrollSettling).toBeUndefined();
    rerender(view(true, true));
    metrics.set({ scrollHeight: 2100 });
    rerender(view(true));
    expect(scrollEl.dataset.scrollSettling).toBeUndefined();
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    expect(metrics.getTop()).toBe(1700);
  });

  it("ignores in-flight H5 address-bar resizes while prepend anchor is armed, then restores cleanly on commit", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;
    let messageTop = 110;

    function Harness() {
      ctrl = useThreadScroll({
        agentId: "a-armed-resize",
        ready: true,
        offsetForAnchor: (anchor) => (anchor.entryId === "anchor-row" ? messageTop - anchor.offset : undefined),
      });
      return (
        <div ref={ctrl.stageRef}>
          <div ref={ctrl.scrollRef}>
            <div ref={ctrl.colRef}>
              <div data-find-entry="anchor-row" />
            </div>
          </div>
        </div>
      );
    }

    const { container } = render(<Harness />);
    const scroller = ctrl.scrollRef.current!;
    const row = container.querySelector<HTMLElement>("[data-find-entry]")!;
    const metrics = mockScrollMetrics(scroller, { clientHeight: 600, scrollHeight: 1200, scrollTop: 100 });
    vi.spyOn(scroller, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 390, 600));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, messageTop - metrics.getTop(), 390, 80),
    );

    act(() => {
      const finish = ctrl.beginPrependAnchor();
      // Simulated H5 address-bar collapse & tail growth while fetch is still on the wire (phase="armed"):
      // must NOT prematurely mark anchor applied or yank scrollTop.
      metrics.set({ clientHeight: 648, scrollHeight: 1260 });
      for (const ro of MockResizeObserver.instances) ro.trigger();
      expect(metrics.getTop()).toBe(100);

      // Now older page actually arrives & commits (+720px above anchor).
      messageTop += 720;
      metrics.set({ scrollHeight: 1980 });
      finish(true);
    });
    expect(metrics.getTop()).toBe(820);
    expect(row.getBoundingClientRect().top).toBe(10);
  });

  it("yields scrollTop ownership to TanStack Virtual during virtualized prepends without setting data-restoring-anchor", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Harness({ turns }: { turns: Turn[] }) {
      ctrl = useThreadScroll({ agentId: "a-virt-single-writer", ready: true, windowTurns: turns });
      return (
        <div ref={ctrl.stageRef}>
          <div ref={ctrl.scrollRef}>
            <div ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    const turn2: Turn = {
      id: "t2",
      agentId: "a-virt-single-writer",
      index: 2,
      status: "completed",
      startedAt: 2000,
      endedAt: 3000,
      message: null,
    };
    const turn1: Turn = {
      id: "t1",
      agentId: "a-virt-single-writer",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 1500,
      message: null,
    };
    const { rerender } = render(<Harness turns={[turn2]} />);
    const scroller = ctrl.scrollRef.current!;
    scroller.dataset.threadVirtualized = "true";
    const row = document.createElement("div");
    row.dataset.findEntry = "measured";
    scroller.append(row);
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 780, 500));
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 630 - scroller.scrollTop, 780, 120));
    const metrics = mockScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 1000, scrollTop: 80 });
    const scrollTopSetter = vi.spyOn(scroller, "scrollTop", "set");

    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.wheel(scroller, { deltaY: -40 });
      metrics.set({ scrollTop: 60 });
      fireEvent.scroll(scroller);
      scrollTopSetter.mockClear();

      const finish = ctrl.beginPrependAnchor();
      // Virtualizer already owns offset / iOS _holdOffset (e.g. held at 60 during touch fling).
      metrics.set({ scrollHeight: 1600 });
      rerender(<Harness turns={[turn1, turn2]} />);
      finish(true);
    });

    // useThreadScroll must NOT overwrite scrollTop or block virtualizer's shouldAdjustScrollPositionOnItemSizeChange.
    expect(scrollTopSetter).not.toHaveBeenCalled();
    expect(scroller.dataset.restoringAnchor).toBeUndefined();
    expect(scroller.dataset.prependSettling).toBe("true");
    act(() => {
      vi.advanceTimersToNextFrame();
      // An above-viewport measurement corrects the virtual offset during
      // settling. Switching tabs later must restore the measured position.
      metrics.set({ scrollTop: 650 });
      fireEvent.scroll(scroller);
      vi.advanceTimersToNextFrame();
    });
    expect(scroller.dataset.prependSettling).toBeUndefined();
    expect(scrollTopSetter).not.toHaveBeenCalled();
    expect(readScrollMemory(turn2.agentId)).toMatchObject({
      scrollTop: 650,
      anchor: { entryId: "measured", offset: -20 },
    });
  });

  it("suppresses live-arrival cascades across cached->live hydration while unveiling prepended history separately", () => {
    vi.useFakeTimers();
    let result: { freshIds: Set<string>; prependedIds: Set<string> } = {
      freshIds: new Set(),
      prependedIds: new Set(),
    };

    function Harness({ ids, isCached }: { ids: string[]; isCached: boolean }) {
      result = useThreadArrivals("a-cache-hydrate", true, ids, isCached);
      return null;
    }

    // 1. IndexedDB cached snapshot arrives first.
    const { rerender } = render(<Harness ids={["e2", "e3"]} isCached={true} />);
    expect(result.freshIds.size).toBe(0);
    expect(result.prependedIds.size).toBe(0);

    // 2. Network response upgrades cached -> live with newer catch-up turn e4: must NOT cascade fresh animations!
    act(() => {
      rerender(<Harness ids={["e2", "e3", "e4"]} isCached={false} />);
    });
    expect(result.freshIds.size).toBe(0);
    expect(result.prependedIds.size).toBe(0);

    // 3. Prepend older history e1: stays out of freshIds, briefly enters prependedIds for opacity-only unveil.
    act(() => {
      rerender(<Harness ids={["e1", "e2", "e3", "e4"]} isCached={false} />);
    });
    expect(result.freshIds.has("e1")).toBe(false);
    expect(result.prependedIds.has("e1")).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.prependedIds.has("e1")).toBe(false);

    // 4. Genuine post-hydration live tail arrival e5 enters freshIds cleanly.
    act(() => {
      rerender(<Harness ids={["e1", "e2", "e3", "e4", "e5"]} isCached={false} />);
    });
    expect(result.freshIds.has("e5")).toBe(true);
    expect(result.prependedIds.has("e5")).toBe(false);
  });

  it("reveals missed rows, blocks and inline text without replaying their entrances", () => {
    vi.useFakeTimers();
    let arrivals!: ReturnType<typeof useThreadArrivals>;
    function Harness({ ids, text }: { ids: string[]; text: string }) {
      arrivals = useThreadArrivals("a-resume", true, ids);
      return <Markdown text={text} streaming />;
    }
    const view = (hidden: boolean, ids: string[], text: string) => (
      <TabVisibilityContext.Provider value={hidden}>
        <Harness ids={ids} text={text} />
      </TabVisibilityContext.Provider>
    );
    const { container, rerender } = render(view(false, ["one"], "Hello"));
    rerender(view(false, ["one", "two"], "Hello"));
    expect(arrivals.freshIds.has("two")).toBe(true);
    rerender(view(true, ["one", "two"], "Hello"));
    const snapshot = "Hello world\n\nSecond paragraph";
    rerender(view(false, ["one", "two", "three"], snapshot));
    expect(container.textContent).toContain("Second paragraph");
    expect(container.querySelector(".md-block-enter, .stream-ink, .stream-ink-el")).toBeNull();
    expect(arrivals.freshIds.size).toBe(0);
    rerender(view(false, ["one", "two", "three", "four"], `${snapshot}!`));
    act(() => vi.advanceTimersByTime(100));
    expect(container.querySelector(".stream-ink")?.textContent).toBe("!");
    expect([...arrivals.freshIds]).toEqual(["four"]);
    // Leave during the ink animation, before animationend. The next
    // reveal must not restart the interrupted fade on already visible text.
    rerender(view(true, ["four"], `${snapshot}!`));
    rerender(view(false, ["four"], `${snapshot}!`));
    expect(container.querySelector(".stream-ink:not([data-settled])")).toBeNull();
    expect(container.textContent).toContain("Second paragraph!");
  });

  it("scales height estimates for narrow mobile H5 CJK text", () => {
    const cjkText = "这是一段用于测试手机端 H5 中文换行的长回复内容。".repeat(12);
    const proseItem: Item = {
      id: "p-cjk",
      agentId: "a-cjk",
      turnId: "t1",
      order: 1,
      createdAt: 1000,
      kind: "agent_message",
      text: cjkText,
      streaming: false,
    };
    const cjkUnit = {
      kind: "single" as const,
      key: "p-cjk",
      entry: { k: "prose" as const, id: "p-cjk", item: proseItem, foot: null },
    };
    const desktopEst = estimateUnitHeight(cjkUnit, 780);
    const mobileEst = estimateUnitHeight(cjkUnit, 390);
    expect(mobileEst).toBeGreaterThan(desktopEst * 1.4);
  });

  function virtualHistory(withSummary = false, prependedIds?: ReadonlySet<string>) {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const scroller = document.createElement("div");
    document.body.append(scroller);
    mockScrollMetrics(scroller, { clientHeight: 500, scrollHeight: 4000 });
    scroller.scrollTo = (arg: ScrollToOptions | number = {}, y?: number) => {
      scroller.scrollTop = typeof arg === "number" ? (y ?? 0) : (arg.top ?? 0);
    };
    const entries = Array.from({ length: 60 }, (_, i) => ({
      k: "note" as const,
      id: String(i),
      compaction: withSummary && i === 59 ? { before: null, after: null, summary: "Earlier work" } : null,
      item: {
        kind: "note" as const,
        id: String(i),
        agentId: "batch",
        turnId: "t",
        order: i,
        createdAt: i,
        text: "History",
      },
    }));
    const scrollRef = { current: scroller };
    const ui = createUiStore(null);
    const thread = (start: number, hasMore: boolean) => (
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={{ ui } as ShellApi}>
          <ThreadView
            entries={entries.slice(start)}
            hasMore={hasMore}
            actions={{ agent: { id: "batch" } } as ThreadActions}
            meta={{
              unresolvedTurnId: null,
              checkingTurn: null,
              restorableTurnId: null,
              requestErrors: {},
              pendingRequests: new Set(),
            }}
            freshIds={new Set()}
            prependedIds={prependedIds}
            scrollRef={scrollRef}
          />
        </ShellContext.Provider>
      </I18nProvider>
    );
    const view = (start: number, hidden = false, hasMore = false) => (
      <UiContext.Provider value={ui}>
        <TabVisibilityContext.Provider value={hidden}>{thread(start, hasMore)}</TabVisibilityContext.Provider>
      </UiContext.Provider>
    );
    return { scroller, entries, view };
  }

  it("starts virtualizing when a short cached thread gains a paging cursor, before the first prepend", () => {
    const { scroller, view } = virtualHistory();
    const { rerender } = render(view(40), { container: scroller });
    expect(scroller.querySelector(".thread-vlist")).toBeNull();
    rerender(view(40, false, true));
    const list = scroller.querySelector(".thread-vlist");
    expect(list).not.toBeNull();
    const current = scroller.querySelector('[data-unit-key="40"]');
    expect(current).not.toBeNull();
    rerender(view(0));
    expect(scroller.querySelector(".thread-vlist")).toBe(list);
    expect(scroller.querySelector('[data-unit-key="40"]')).toBe(current);
  });

  it("mounts around the bookmarked message after a reading tab is evicted", () => {
    const { scroller, view } = virtualHistory();
    saveScrollMemory("batch", { pinned: false, scrollTop: 120, anchor: { entryId: "45", offset: -12 } });
    render(view(0), { container: scroller });
    expect(scroller.querySelector('[data-unit-key="45"]')).not.toBeNull();
    expect(scroller.querySelector('[data-unit-key="0"]')).toBeNull();
  });

  it("compensates overscan mounts and late card resizes before paint during ordinary reading", () => {
    vi.useFakeTimers();
    // Conversation passes an empty set between history requests.
    const { scroller, view } = virtualHistory(false, new Set());
    render(view(0), { container: scroller });
    scroller.scrollTop = 1500;
    fireEvent.scroll(scroller);
    scroller.scrollTop = 1200;
    fireEvent.scroll(scroller);
    const row = scroller.querySelector<HTMLElement>(".thread-vrow")!;
    const ro = MockResizeObserver.instances.find((observer) => observer.targets.has(row))!;
    const measure = (target: HTMLElement, blockSize: number) => {
      const entry: ResizeObserverEntry = {
        target,
        borderBoxSize: [{ blockSize, inlineSize: 780 }],
        contentBoxSize: [],
        contentRect: target.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      act(() => ro.cb([entry], ro as unknown as ResizeObserver));
    };
    // A note is estimated at 56px. The new row is shorter, then its
    // content loads above the viewport. Neither correction can wait a frame.
    measure(row, 36);
    expect(scroller.scrollTop).toBe(1180);
    measure(row, 263);
    expect(scroller.scrollTop).toBe(1407);
    measure(row, 36);
    expect(scroller.scrollTop).toBe(1180);
    measure(scroller.querySelector<HTMLElement>('[data-index="24"]')!, 180);
    act(() => vi.advanceTimersToNextFrame());
    expect(scroller.scrollTop).toBe(1180);
  });

  it("keeps nearby rows mounted across a tail disclosure and releases its height guard on reversal", () => {
    vi.useFakeTimers();
    const { scroller, view } = virtualHistory(true);
    render(view(0), { container: scroller });
    scroller.scrollTop = 2700;
    fireEvent.scroll(scroller);
    const list = scroller.querySelector<HTMLElement>(".thread-vlist")!;
    const rows = Array.from(list.children);
    expect(rows.at(-1)?.getAttribute("data-index")).toBe("59");
    const button = list.querySelector<HTMLButtonElement>("button.compact-pill")!;
    expect(button).not.toBeNull();
    expect(list.style.minHeight).not.toBe("");
    fireEvent.click(button);
    expect(list.style.minHeight).toBe("");
    scroller.scrollTop += 112;
    fireEvent.scroll(scroller);
    expect(Array.from(list.children)).toEqual(rows);
    act(() => vi.advanceTimersByTime(240));
    expect(button.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(button);
    act(() => vi.advanceTimersByTime(250));
    expect(list.style.minHeight).toBe("");
    act(() => vi.advanceTimersByTime(250));
    expect(list.style.minHeight).not.toBe("");
    expect(list.firstElementChild).not.toBe(rows[0]);
  });

  it("preserves pending scroll travel and every row correction in a batched history prepend", () => {
    const { scroller, entries, view } = virtualHistory();
    const rects = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    const { rerender } = render(view(10), { container: scroller });
    // A split can mount a whole window of rows during one commit. Let the
    // observer measure them together after the pane has its final width.
    expect(rects.mock.contexts.some((el) => el instanceof HTMLElement && el.classList.contains("thread-vrow"))).toBe(
      false,
    );
    rects.mockRestore();
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);

    // The browser moved again before delivering the next scroll event.
    scroller.scrollTop = 184;
    rerender(view(0));
    const estimate = estimateUnitHeight({ kind: "single", key: entries[0]!.id, entry: entries[0]! });
    const top = 184 + 10 * estimate;
    expect(scroller.scrollTop).toBe(top);
    const rows = Array.from(scroller.querySelectorAll(".thread-vrow")).slice(0, 3);
    expect(rows).toHaveLength(3);
    const observer = MockResizeObserver.instances.find((ro) => rows.every((row) => ro.targets.has(row)));
    if (!observer) throw new Error("Missing thread row observer");
    const deltas = [-18, -21.75, 4];
    const batch = rows.map(
      (target, i): ResizeObserverEntry => ({
        target,
        borderBoxSize: [{ blockSize: estimate + deltas[i]!, inlineSize: scroller.clientWidth }],
        contentBoxSize: [],
        contentRect: target.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      }),
    );
    act(() => observer.cb(batch, observer as unknown as ResizeObserver));
    expect(scroller.scrollTop).toBeCloseTo(top - 18 - 21.75 + 4);
    fireEvent.scroll(scroller);
    const measured = scroller.scrollTop;
    const next = { ...batch[2]!, borderBoxSize: [{ blockSize: estimate + 10, inlineSize: scroller.clientWidth }] };
    act(() => observer.cb([next], observer as unknown as ResizeObserver));
    expect(scroller.scrollTop).toBeCloseTo(measured + 6);

    // Returning to this window must not apply the same measured deltas again,
    // even if other conversations have evicted the shared height estimates.
    fireEvent.scroll(scroller);
    const before = scroller.scrollTop;
    const widthRead = vi.spyOn(scroller, "clientWidth", "get");
    rerender(view(0, true));
    expect(widthRead).not.toHaveBeenCalled();
    expect(observer.targets.size).toBe(0);
    clearThreadHeightCacheForTests();
    rerender(view(0));
    const resumed = MockResizeObserver.instances.find((ro) => rows.every((row) => ro.targets.has(row)));
    if (!resumed) throw new Error("Missing resumed thread row observer");
    act(() => resumed.cb([batch[0]!, batch[1]!, next], resumed as unknown as ResizeObserver));
    expect(scroller.scrollTop).toBeCloseTo(before);
  });

  it("coalesces virtual tool growth only at the pinned tail and never replays a stale measurement", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const scroller = document.createElement("div");
    scroller.dataset.pin = "latest";
    document.body.append(scroller);
    mockScrollMetrics(scroller, { clientHeight: 480, scrollHeight: 900 });
    const scrollRef = { current: scroller };
    const turn: Turn = {
      id: "t",
      agentId: "tool-measure",
      index: 1,
      status: "running",
      startedAt: 0,
      endedAt: null,
      message: null,
    };
    const items = Array.from(
      { length: 4 },
      (_, i): Item => ({
        id: `tool-${i}`,
        agentId: turn.agentId,
        turnId: turn.id,
        order: i,
        createdAt: i,
        kind: "tool_call",
        callId: `call-${i}`,
        toolKind: "read",
        title: `File ${i}`,
        input: {},
        output: "",
        status: "completed",
        exitCode: 0,
        locations: [],
        diffs: [],
      }),
    );
    const ui = createUiStore(null);
    const view = (pinned: boolean) => (
      <I18nProvider i18n={createI18n("en")}>
        <UiContext.Provider value={ui}>
          <ShellContext.Provider value={{ ui } as ShellApi}>
            <ThreadView
              entries={buildEntries([turn], items)}
              pinned={pinned}
              actions={{ agent: { id: turn.agentId } } as ThreadActions}
              meta={{
                unresolvedTurnId: null,
                checkingTurn: null,
                restorableTurnId: null,
                requestErrors: {},
                pendingRequests: new Set(),
              }}
              freshIds={new Set()}
              hasMore
              scrollRef={scrollRef}
            />
          </ShellContext.Provider>
        </UiContext.Provider>
      </I18nProvider>
    );
    const { unmount, rerender } = render(view(true), { container: scroller });
    const group = scroller.querySelector(".turn-group")!;
    const row = group.closest(".thread-vrow")!;
    const list = row.closest<HTMLElement>(".thread-vlist")!;
    // A running tail can shrink between two virtual measurements. Its
    // actual height owns the bottom until the reader detaches.
    expect(list.querySelector(".live")).not.toBeNull();
    expect(list.style.minHeight).toBe("");
    rerender(view(false));
    expect(list.style.minHeight).not.toBe("");
    const height = () => Number.parseFloat(list.style.minHeight);
    const ro = MockResizeObserver.instances.find((observer) => observer.targets.has(row))!;
    const measure = (blockSize: number) => {
      const entry: ResizeObserverEntry = {
        target: row,
        borderBoxSize: [{ blockSize, inlineSize: scroller.clientWidth }],
        contentBoxSize: [],
        contentRect: row.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      act(() => {
        ro.cb([entry], ro as unknown as ResizeObserver);
        vi.advanceTimersToNextFrame();
      });
    };
    measure(220);
    const initial = height();
    measure(224);
    measure(229.5);
    expect(height()).toBe(initial);
    act(() => vi.advanceTimersByTime(100));
    expect(height()).toBeCloseTo(initial + 9.5);
    measure(235);
    measure(210);
    expect(height()).toBeCloseTo(initial - 10);
    act(() => vi.advanceTimersByTime(100));
    expect(height()).toBeCloseTo(initial - 10);
    measure(260);
    expect(height()).toBeCloseTo(initial + 40);
    scroller.dataset.pin = "reading";
    measure(265);
    expect(height()).toBeCloseTo(initial + 45);
    scroller.dataset.pin = "latest";
    measure(271);
    unmount();
    act(() => vi.advanceTimersByTime(100));
    expect(height()).toBeCloseTo(initial + 45);
  });

  it("starts paginated threads at the tail and keeps the reply in flow while a worktree card awaits measurement", () => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    const cjkText = "这是一段用于测试手机端 H5 中文换行的长回复内容。".repeat(12);
    const turns: Turn[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `t-${idx + 1}`,
      agentId: "a-tail",
      index: idx + 10,
      status: "completed",
      startedAt: (idx + 1) * 1000,
      endedAt: (idx + 1) * 1000 + 400,
      message: null,
    }));
    const items: Item[] = turns.flatMap((turn, idx) => [
      {
        id: `u-${idx}`,
        agentId: "a-tail",
        turnId: turn.id,
        order: 0,
        createdAt: turn.startedAt,
        kind: "user_message" as const,
        text: `手机端提问 ${idx + 1}`,
        mentions: [],
      },
      {
        id: `p-${idx}`,
        agentId: "a-tail",
        turnId: turn.id,
        order: 2,
        createdAt: turn.startedAt + 100,
        kind: "agent_message" as const,
        text: cjkText,
        streaming: false,
      },
    ]);
    const tail = turns.at(-1)!;
    items.splice(-1, 0, {
      id: "wt",
      agentId: tail.agentId,
      turnId: tail.id,
      order: 1,
      createdAt: tail.startedAt + 50,
      kind: "worktree_op",
      operationId: "op",
      opKind: "create",
      branch: "fix/thread",
      sourceWorkspaceId: "w1",
      targetWorkspaceId: "w2",
      targetPath: "/repo/fix-thread",
      status: "completed",
      bootstrapStatus: "needs_trust",
      bootstrapCommand: "pnpm install --frozen-lockfile",
      conflictedFiles: [],
      message: null,
    });
    const entries = buildEntries(turns, items);
    const actions: ThreadActions = {
      agent: { id: "a-tail", workspaceId: "w1", executor: "codex", title: "Tail" },
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: false,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    let paneWidth = 390;
    const prependedIds = new Set(["older"]);
    const checkPrepended = vi.spyOn(prependedIds, "has");
    function Harness() {
      const overlays = useOverlays();
      const scrollRef = useRef<HTMLDivElement>(null);
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: webPlatform(),
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      return (
        <ShellContext.Provider value={api}>
          <div
            ref={(node) => {
              scrollRef.current = node;
              if (node) {
                Object.defineProperty(node, "clientWidth", { get: () => paneWidth, configurable: true });
                Object.defineProperty(node, "clientHeight", { value: 600, configurable: true });
                Object.defineProperty(node, "scrollHeight", { value: 6_000, configurable: true });
                node.getBoundingClientRect = () =>
                  ({
                    top: 0,
                    left: 0,
                    right: paneWidth,
                    bottom: 600,
                    width: paneWidth,
                    height: 600,
                    x: 0,
                    y: 0,
                    toJSON: () => {},
                  }) as DOMRect;
                node.scrollTo = ((arg: ScrollToOptions | number, y?: number) => {
                  const top = typeof arg === "number" ? (y ?? 0) : (arg?.top ?? 0);
                  node.scrollTop = top;
                  node.dispatchEvent(new Event("scroll"));
                }) as typeof node.scrollTo;
              }
            }}
            style={{ width: paneWidth, height: 600, overflow: "auto" }}
          >
            <ThreadView
              entries={entries.slice()}
              actions={actions}
              meta={meta}
              freshIds={new Set()}
              prependedIds={prependedIds}
              initialPinned={true}
              hasMore={true}
              scrollRef={scrollRef}
            />
          </div>
        </ShellContext.Provider>
      );
    }

    const view = () => (
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <HostProvider store={store}>
              <Harness />
            </HostProvider>
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>
    );
    const { container, rerender } = render(view());
    const reply = container.querySelector('[data-find-entry="p-11"]')?.closest<HTMLElement>(".thread-vrow");
    expect(reply).toBeTruthy();
    expect(container.querySelector('[data-thread-virtualized="true"]')).toBeTruthy();
    // No ResizeObserver delivery yet. Only the unmounted history above the window needs a spacer.
    const card = reply?.previousElementSibling as HTMLElement;
    expect(card.querySelector(".orch-wt")).toBeTruthy();
    expect(card.style.position).not.toBe("absolute");
    expect(reply?.style.position).not.toBe("absolute");
    expect(reply?.style.transform).toBe("");
    expect(container.querySelector('[data-find-entry="u-0"]')).toBeNull();
    const first = container.querySelector<HTMLElement>(".thread-vrow")!;
    expect(first.style.marginTop).toBe("");
    const list = first.closest<HTMLElement>(".thread-vlist")!;
    expect(Number.parseFloat(list.style.paddingTop)).toBeGreaterThan(0);
    expect(list.style.paddingBottom).toBe("0px");
    // WebKit can clamp to a partially committed window when a keyboard resize
    // unmounts the first few rows. Keep their extent until padding catches up.
    expect(Number.parseFloat(list.style.minHeight)).toBeGreaterThan(Number.parseFloat(list.style.paddingTop));
    expect(list.style.height).toBe("");

    // Rebuilding measurements at another width cannot replace unseen rows
    // with new estimates before a single actual measurement has arrived.
    rerender(view());
    const before = list.style.paddingTop;
    paneWidth = 780;
    rerender(view());
    expect(container.querySelector(".thread-vlist")).toBe(list);
    expect(list.style.paddingTop).toBe(before);

    // As the tail grows, the virtual extent should advance without rebuilding
    // surrounding rows (and repeating their prepend membership checks).
    vi.useFakeTimers();
    const ro = MockResizeObserver.instances.find((observer) => observer.targets.has(reply!))!;
    const measure = (blockSize: number) => {
      const entry: ResizeObserverEntry = {
        target: reply!,
        borderBoxSize: [{ blockSize, inlineSize: paneWidth }],
        contentBoxSize: [],
        contentRect: reply!.getBoundingClientRect(),
        devicePixelContentBoxSize: [],
      };
      act(() => {
        ro.cb([entry], ro as unknown as ResizeObserver);
        vi.advanceTimersToNextFrame();
      });
    };
    expect(checkPrepended).toHaveBeenCalled();
    measure(720);
    const measured = Number.parseFloat(list.style.minHeight);
    checkPrepended.mockClear();
    measure(728);
    expect(Number.parseFloat(list.style.minHeight)).toBeCloseTo(measured + 8);
    expect(checkPrepended).not.toHaveBeenCalled();

    store.stop();
    client.dispose();
  });

  it("defers pinToLatest across active keyboard motion, records programmatic scrolls off the DOM, and tolerates fractional-DPR bottom clamping", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Harness() {
      ctrl = useThreadScroll({ agentId: "a-kb-dpr", ready: true });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef} />
          </div>
        </div>
      );
    }

    render(<Harness />);
    const scrollEl = ctrl.scrollRef.current!;
    let currentTop = 600;
    let currentSh = 1000;
    let maxClampDelta = 0;
    Object.defineProperty(scrollEl, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(scrollEl, "clientWidth", { configurable: true, get: () => 390 });
    Object.defineProperty(scrollEl, "scrollHeight", { configurable: true, get: () => currentSh });
    Object.defineProperty(scrollEl, "scrollTop", {
      configurable: true,
      get: () => currentTop,
      set: (value: number) => {
        const cap = Math.max(0, currentSh - 400 - maxClampDelta);
        currentTop = Math.max(0, Math.min(cap, Number(value)));
      },
    });
    const scrollTopSetter = vi.spyOn(scrollEl, "scrollTop", "set");

    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
    });
    scrollTopSetter.mockClear();

    // During GPU keyboard animation, pinToLatest must defer instead of writing scrollTop and cancelling the transform.
    act(() => {
      bumpKeyboardMotionCount(1);
      currentSh = 1090;
      ctrl.pinToLatest();
      vi.advanceTimersToNextFrame();
    });
    expect(scrollTopSetter).not.toHaveBeenCalled();

    // Once keyboard animation finishes, pinned scroll settles cleanly and records a programmatic write for the keyboard.
    act(() => {
      bumpKeyboardMotionCount(-1);
    });
    expect(currentTop).toBe(690);
    expect(lastThreadScrollWrite(scrollEl)).toBeGreaterThan(0);
    expect(scrollEl.dataset.threadScrollWriteAt).toBeUndefined();
    expect(lastThreadScrollWrite(document.createElement("div"))).toBe(0);

    // Fractional-DPR bottom clamping (browser caps scrollTop 0.64px shy of integer scrollHeight - clientHeight)
    // must NOT be misclassified as upward user scroll (`movedUp`).
    maxClampDelta = 0.64;
    act(() => {
      currentSh = 1140;
      for (const ro of MockResizeObserver.instances) ro.trigger();
      vi.advanceTimersByTime(200);
      fireEvent.scroll(scrollEl);
    });
    expect(currentTop).toBeCloseTo(739.36, 2);
    expect(ctrl.pinned).toBe(true);
    expect(ctrl.showJump).toBe(false);
  });

  it("never yanks a detached non-virtualized reader on tail-only turn updates", () => {
    vi.useFakeTimers();
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    let ctrl!: ReturnType<typeof useThreadScroll>;

    function Harness({ turns }: { turns: Turn[] }) {
      ctrl = useThreadScroll({
        agentId: "a-tail-turn-stable",
        ready: true,
        windowTurns: turns,
        offsetForAnchor: () => 120,
      });
      return (
        <div className="scroll-stage" ref={ctrl.stageRef}>
          <div className="scroll" ref={ctrl.scrollRef} data-pin={ctrl.pinned ? "latest" : "reading"}>
            <div className="col" ref={ctrl.colRef}>
              <div data-find-entry="row-1" />
            </div>
          </div>
        </div>
      );
    }

    const turn1: Turn = {
      id: "t1",
      agentId: "a-tail-turn-stable",
      index: 1,
      status: "completed",
      startedAt: 1000,
      endedAt: 2000,
      message: null,
    };
    const turn2Running: Turn = {
      id: "t2",
      agentId: "a-tail-turn-stable",
      index: 2,
      status: "running",
      startedAt: 3000,
      endedAt: null,
      message: null,
    };

    const { rerender } = render(<Harness turns={[turn1, turn2Running]} />);
    const scrollEl = ctrl.scrollRef.current!;
    const metrics = mockScrollMetrics(scrollEl, { clientHeight: 500, scrollHeight: 1600, scrollTop: 1100 });
    act(() => {
      for (const ro of MockResizeObserver.instances) ro.trigger();
      fireEvent.wheel(scrollEl, { deltaY: -200 });
      metrics.set({ scrollTop: 420 });
      fireEvent.scroll(scrollEl);
    });
    expect(ctrl.pinned).toBe(false);
    const scrollTopSetter = vi.spyOn(scrollEl, "scrollTop", "set");
    scrollTopSetter.mockClear();

    // Updating the tail turn while the leading turn (`t1`) is unchanged must not yank scrollTop back to 120.
    const turn2Done: Turn = { ...turn2Running, status: "completed", endedAt: 4000 };
    act(() => {
      rerender(<Harness turns={[turn1, turn2Done]} />);
      vi.advanceTimersByTime(100);
    });
    expect(scrollTopSetter).not.toHaveBeenCalled();
    expect(metrics.getTop()).toBe(420);
  });

  it("estimates live expanded stacks and live strips accurately and retires Tools data-fresh after entrance", () => {
    vi.useFakeTimers();
    const runningTools: Item[] = Array.from({ length: 6 }, (_, i) => ({
      id: `tc-${i}`,
      agentId: "a-tools-fresh",
      turnId: "t1",
      order: i + 1,
      createdAt: 1000 + i * 100,
      kind: "tool_call",
      callId: `c-${i}`,
      toolKind: "execute",
      title: `cmd-${i}`,
      input: {},
      output: "",
      status: i === 5 ? "running" : "completed",
      exitCode: i === 5 ? null : 0,
      locations: [],
      diffs: [],
    }));
    const turn: Turn = {
      id: "t1",
      agentId: "a-tools-fresh",
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const entries = buildEntries([turn], runningTools);
    const procEntry = entries.find((e) => e.k === "process");
    const liveEntry = entries.find((e) => e.k === "live");
    expect(procEntry).toBeTruthy();
    expect(liveEntry).toBeTruthy();

    const liveProcEst = estimateUnitHeight({ kind: "single", key: procEntry!.id, entry: procEntry! }, 390);
    expect(liveProcEst).toBeGreaterThanOrEqual(36 * runningTools.length);
    expect(estimateUnitHeight({ kind: "single", key: "live:t1", entry: liveEntry! }, 390)).toBe(42);

    const actions: ThreadActions = {
      agent: { id: "a-tools-fresh", workspaceId: "w1", executor: "codex", title: "Tools" },
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: true,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };
    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Harness({ items }: { items: Item[] }) {
      const overlays = useOverlays();
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: webPlatform(),
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      const nextEntries = useMemo(() => buildEntries([turn], items), [items]);
      return (
        <ShellContext.Provider value={api}>
          <ThreadView entries={nextEntries} actions={actions} meta={meta} freshIds={new Set()} />
        </ShellContext.Provider>
      );
    }

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness items={runningTools} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const appended: Item = {
      id: "tc-new",
      agentId: "a-tools-fresh",
      turnId: "t1",
      order: 10,
      createdAt: 2000,
      kind: "tool_call",
      callId: "c-new",
      toolKind: "execute",
      title: "cmd-new",
      input: {},
      output: "",
      status: "running",
      exitCode: null,
      locations: [],
      diffs: [],
    };
    act(() => {
      rerender(
        <I18nProvider i18n={i18n}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Harness items={[...runningTools, appended]} />
            </OverlayProvider>
          </UiContext.Provider>
        </I18nProvider>,
      );
    });
    expect(container.querySelector('[data-find-entry="tc-new"]')?.getAttribute("data-fresh")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.querySelector('[data-find-entry="tc-new"]')?.getAttribute("data-fresh")).toBeNull();

    store.stop();
    client.dispose();
  });

  it("retires cold-load data-reveal fade after the initial transition so later updates never replay", async () => {
    const workspace: Workspace = {
      id: "w-rev",
      projectId: "p-rev",
      hostId: "h-rev",
      name: "demo",
      path: "/tmp/demo",
      branch: "main",
      primary: true,
      worktree: false,
      unavailable: null,
      role: null,
      originWorkspaceId: null,
      baseRef: null,
      archived: false,
      createdAt: 1000,
    };
    const agent: Agent = {
      id: "a-rev",
      workspaceId: "w-rev",
      title: "Reveal Test",
      executor: "codex",
      model: "gpt-5",
      effort: null,
      permissionMode: "auto",
      parentId: null,
      forkOf: null,
      state: "idle",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1000,
      updatedAt: 1000,
    };
    let resolveConv!: () => void;
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...baseClient,
      snapshot: vi.fn(async () => ({
        ...(await baseClient.snapshot()),
        workspaces: [workspace],
        agents: [agent],
      })),
      conversation: vi.fn<HostClient["conversation"]>(
        () =>
          new Promise((resolve) => {
            resolveConv = () =>
              resolve({
                agentId: agent.id,
                turns: [
                  {
                    id: "t-rev-1",
                    agentId: agent.id,
                    index: 1,
                    status: "completed",
                    startedAt: 1000,
                    endedAt: 1500,
                    message: null,
                  },
                ],
                items: [
                  {
                    id: "u-rev-1",
                    agentId: agent.id,
                    turnId: "t-rev-1",
                    order: 0,
                    createdAt: 1000,
                    kind: "user_message",
                    text: "Hello",
                    mentions: [],
                  },
                ],
                hasMore: false,
                hasNewer: false,
                oldestTurnIndex: 1,
                newestTurnIndex: 1,
                seq: 1,
              });
          }),
      ),
      observe: (_since, signal, onOpen) =>
        (async function* () {
          onOpen?.({ instanceId: "inst-rev" });
          await new Promise<void>((resolve) => {
            signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        })(),
    };
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    store.start();
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");

    function Harness() {
      const overlays = useOverlays();
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: webPlatform(),
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      return (
        <ShellContext.Provider value={api}>
          <Conversation agentId={agent.id} paneId="main" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <HostProvider store={store}>
            <OverlayProvider>
              <Harness />
            </OverlayProvider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    await waitFor(() => expect(container.querySelector(".thread-loading .thread-skel")).toBeTruthy());
    await waitFor(() => expect(typeof resolveConv).toBe("function"));

    await act(async () => {
      resolveConv();
    });
    await waitFor(() => expect(container.querySelector(".m.user")).toBeTruthy());

    const col = container.querySelector<HTMLElement>(".col");
    expect(col?.dataset.reveal).toBe("fade");

    await waitFor(() => expect(col?.dataset.reveal).toBeUndefined(), { timeout: 1000 });

    store.stop();
    baseClient.dispose();
  });
});

describe("Approval trigger & AuthWizard single-render guarantees", () => {
  it("keeps Approval DOM identity and skips re-rendering ThreadView on item.upserted + agent.upserted approval burst", async () => {
    const workspace: Workspace = {
      id: "w1",
      projectId: "p1",
      hostId: "h1",
      name: "demo",
      path: "/tmp/demo",
      branch: "main",
      primary: true,
      worktree: false,
      unavailable: null,
      role: null,
      originWorkspaceId: null,
      baseRef: null,
      archived: false,
      createdAt: 1000,
    };
    const agentRunning: Agent = {
      id: "a1",
      workspaceId: "w1",
      title: "Approval Test",
      executor: "codex",
      model: "gpt-5",
      effort: null,
      permissionMode: "ask",
      parentId: null,
      forkOf: null,
      state: "running",
      attention: null,
      unread: false,
      archived: false,
      pinned: false,
      nativeRef: null,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const initialTurns: Turn[] = [
      { id: "t1", agentId: "a1", index: 1, status: "running", startedAt: 1000, endedAt: null, message: null },
    ];
    // The user message and live strip make 35 rows. Adding an approval crosses the
    // virtualization threshold during the same turn.
    const initialItems: Item[] = [
      {
        id: "u1",
        agentId: "a1",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "user_message",
        text: "Run build",
        mentions: [],
      },
      ...Array.from(
        { length: 33 },
        (_, idx): Item => ({
          id: `n-${idx}`,
          agentId: "a1",
          turnId: "t1",
          order: idx + 1,
          createdAt: 1001 + idx,
          kind: "note",
          text: `step ${idx}`,
        }),
      ),
    ];

    let pushEvent!: (ev: HostEvent | StreamDelta) => void;
    let endStream!: () => void;
    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const customClient: HostClient = {
      ...baseClient,
      snapshot: async () => ({
        seq: 10,
        host: {
          id: "h1",
          instanceId: "inst-1",
          dataEpoch: "e1",
          name: "local",
          kind: "local",
          status: "online",
          version: "0.1.0",
        },
        executors: [
          {
            id: "codex",
            name: "Codex",
            kind: "external",
            protocol: "app-server",
            readiness: {
              status: "ready",
              version: "1.0.0",
              binary: "/usr/local/bin/codex",
              message: null,
              loginCommand: null,
              models: [],
            },
            capabilities: {
              permissionRequests: true,
              permissionModes: ["ask", "auto", "full"],
              questions: true,
              plans: true,
              cancel: true,
              steer: true,
              resume: true,
              fork: false,
              modelCatalog: true,
            },
          },
        ],
        projects: [{ id: "p1", name: "Demo", personal: false, groupKey: null, createdAt: 1000 }],
        workspaces: [workspace],
        agents: [agentRunning],
        library: [],
        schedules: [],
        runs: [],
      }),
      conversation: async () => ({
        agentId: "a1",
        turns: initialTurns,
        items: initialItems,
        hasMore: false,
        oldestTurnIndex: 1,
        seq: 10,
      }),
      observe: (_since, signal, onOpen) =>
        (async function* () {
          onOpen?.({ instanceId: "inst-1" });
          const queue: (HostEvent | StreamDelta)[] = [];
          let wake: (() => void) | null = null;
          let closed = false;
          pushEvent = (ev) => {
            queue.push(ev);
            wake?.();
            wake = null;
          };
          endStream = () => {
            closed = true;
            wake?.();
            wake = null;
          };
          signal?.addEventListener("abort", () => endStream(), { once: true });
          while (!closed && !signal?.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            while (queue.length > 0) {
              const next = queue.shift();
              if (next) yield next;
            }
          }
        })(),
    };

    const store = createHostStore(customClient, { reconnectDelayMs: 50 });
    store.start();
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");

    function ShellHarness() {
      const overlays = useOverlays();
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: webPlatform(),
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      return (
        <ShellContext.Provider value={api}>
          <Conversation agentId="a1" paneId="p-main" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <HostProvider store={store}>
            <OverlayProvider>
              <ShellHarness />
            </OverlayProvider>
          </HostProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    await waitFor(() => expect(container.querySelector(".conv")).toBeTruthy());
    await waitFor(() => expect(container.querySelectorAll(".decided").length).toBe(33));

    // Wave 1 delivers the approval before the Agent state update.
    const approvalItem: Item = {
      id: "pr-1",
      agentId: "a1",
      turnId: "t1",
      order: 34,
      createdAt: 2000,
      kind: "permission_request",
      requestId: "req-1",
      toolCallId: "tc-1",
      title: "pnpm test",
      detail: "cwd: /tmp/demo",
      options: [
        { id: "accept", label: "允许本次", kind: "allow_once" },
        { id: "decline", label: "拒绝", kind: "reject_once" },
      ],
      status: "pending",
      decision: null,
      decidedAt: null,
    };

    await act(async () => {
      pushEvent({ seq: 11, type: "item.upserted", item: approvalItem });
    });

    await waitFor(() => expect(container.querySelectorAll(".card.ask")).toHaveLength(1));
    const cardAfterItem = container.querySelector(".card.ask");
    expect(cardAfterItem).toBeTruthy();

    // Wave 2: Host immediately emits agent.upserted (running -> waiting, attention: approval).
    await act(async () => {
      pushEvent({
        seq: 12,
        type: "agent.upserted",
        agent: { ...agentRunning, state: "waiting", attention: "approval", updatedAt: 2001 },
      });
    });

    // Also verify an active in-flight submission does NOT spawn a duplicate optimistic user bubble while state === "waiting".
    await act(async () => {
      ui.getState().set((s) => ({
        submissions: {
          ...s.submissions,
          "agent:a1": {
            command: {
              type: "agent.send",
              commandId: "cmd-wait-check",
              agentId: "a1",
              text: "Run build",
              mentions: [],
              mode: "queue",
            },
            sending: true,
            sentAt: 1000,
          },
        },
      }));
    });

    // Strictly ONE approval card, and exact SAME DOM node (zero unmount/remount or duplicate rendering).
    const cardsAfterAgent = container.querySelectorAll(".card.ask");
    expect(cardsAfterAgent).toHaveLength(1);
    expect(cardsAfterAgent[0]).toBe(cardAfterItem);

    // No duplicate optimistic bubble should appear when state is "waiting".
    expect(container.querySelectorAll('.m.user[data-optimistic="true"]')).toHaveLength(0);

    endStream();
    store.stop();
    baseClient.dispose();
  });

  it("does not re-render ThreadView entries when volatile agent fields change on approval", () => {
    const turn: Turn = {
      id: "t1",
      agentId: "a1",
      index: 1,
      status: "running",
      startedAt: 1000,
      endedAt: null,
      message: null,
    };
    const items: Item[] = [
      {
        id: "pr-1",
        agentId: "a1",
        turnId: "t1",
        order: 0,
        createdAt: 1000,
        kind: "permission_request",
        requestId: "req-1",
        toolCallId: null,
        title: "git push",
        detail: null,
        options: [{ id: "accept", label: "允许本次", kind: "allow_once" }],
        status: "pending",
        decision: null,
        decidedAt: null,
      },
    ];
    const entries = buildEntries([turn], items);
    const freshIds = new Set<string>(["pr-1"]);
    const actions: ThreadActions = {
      agent: { id: "a1", workspaceId: "w1", executor: "codex", title: "Demo" },
      openFile: vi.fn(),
      openDiff: vi.fn(),
      answerPermission: vi.fn(),
      focusQuestion: vi.fn(),
      stop: vi.fn(),
      canStop: true,
      inspectTurn: vi.fn(),
      checkTurn: vi.fn(),
      restoreInput: vi.fn(),
      copy: vi.fn(),
      onLink: vi.fn(),
    };
    const meta: ThreadMeta = {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
    };

    const i18n = createI18n("zh-CN");
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);

    function Harness({ tick }: { tick: number }) {
      const overlays = useOverlays();
      const scrollRef = useRef<HTMLDivElement>(null);
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(i18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <div ref={scrollRef} data-tick={tick}>
            <ThreadView entries={entries} actions={actions} meta={meta} freshIds={freshIds} scrollRef={scrollRef} />
          </div>
        </ShellContext.Provider>
      );
    }

    const { container, rerender } = render(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness tick={1} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );

    const firstCard = container.querySelector(".card.ask");
    expect(firstCard).toBeTruthy();

    rerender(
      <I18nProvider i18n={i18n}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Harness tick={2} />
          </OverlayProvider>
        </UiContext.Provider>
      </I18nProvider>,
    );
    expect(container.querySelectorAll(".card.ask")).toHaveLength(1);
    expect(container.querySelector(".card.ask")).toBe(firstCard);

    store.stop();
    client.dispose();
  });

  it("prevents duplicate AuthWizard dialogs and double authClient.start() under StrictMode", async () => {
    const baseSession: AuthSessionView = {
      id: "auth-1",
      executor: "codex",
      methodId: "oauth",
      channel: "protocol_oauth",
      profileId: null,
      state: "awaiting_browser",
      browserUrl: "https://auth.example.test/oauth",
      deviceCode: null,
      detectedAssist: null,
      account: null,
      modelCount: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const startMock = vi.fn<AgentAuthClient["start"]>(async () => baseSession);
    const cancelMock = vi.fn<AgentAuthClient["cancel"]>(async () => ({ ...baseSession, state: "cancelled" }));
    const openExternalMock = vi.fn();

    const authClient: AgentAuthClient = {
      start: startMock,
      get: vi.fn(async () => baseSession),
      cancel: cancelMock,
      input: vi.fn(async () => {}),
      resize: vi.fn(async () => {}),
      callbackRelay: vi.fn(async () => ({ status: 200, ok: true })),
      events: () => (async function* () {})(),
      switchAccount: vi.fn(async () => ({ ok: true })),
      logout: vi.fn(async () => ({ ok: true })),
    };

    const baseClient = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore({ ...baseClient, agentAuth: authClient }, { reconnectDelayMs: 50 });
    const ui = createUiStore(null);
    const i18n = createI18n("zh-CN");

    const singleMethodExecutor: ExecutorInfo = {
      id: "codex",
      name: "Codex",
      kind: "external",
      protocol: "app-server",
      readiness: {
        status: "needs-login",
        version: "1.0.0",
        binary: "/usr/local/bin/codex",
        message: null,
        loginCommand: "codex login",
        models: [],
      },
      capabilities: {
        permissionRequests: true,
        permissionModes: ["ask", "auto", "full"],
        questions: true,
        plans: true,
        cancel: true,
        steer: true,
        resume: true,
        fork: false,
        modelCatalog: true,
      },
      auth: {
        topology: "single-account",
        state: "unauthenticated",
        accounts: [],
        activeAccountId: null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: false,
        manualCommand: "codex login",
        lastCheckedAt: Date.now(),
        methods: [
          {
            id: "oauth",
            label: "Browser OAuth",
            description: "Sign in in browser",
            provider: null,
            channel: "protocol_oauth",
            remoteCompatible: false,
            recommendedForLocal: true,
            recommendedForRemote: false,
            fields: [],
          },
        ],
      },
    };

    let apiRef!: ShellApi;
    function TriggerHarness() {
      const overlays = useOverlays();
      const api = useMemo(
        () =>
          createShellApi({
            ui,
            host: store,
            overlays,
            platform: { ...webPlatform(), openExternal: openExternalMock },
            dests: { workbench: workbenchDest() } as ShellApi["dests"],
            t: (k, values) => translate(i18n, k, values),
            actions: createWorkbenchActions,
          }),
        [overlays],
      );
      apiRef = api;
      return (
        <ShellContext.Provider value={api}>
          <div />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <StrictMode>
        <I18nProvider i18n={i18n}>
          <UiContext.Provider value={ui}>
            <HostProvider store={store}>
              <OverlayProvider>
                <TriggerHarness />
              </OverlayProvider>
            </HostProvider>
          </UiContext.Provider>
        </I18nProvider>
      </StrictMode>,
    );

    // Calling openAuthWizard twice synchronously must only mount ONE wizard dialog and call start() ONCE.
    act(() => {
      openAuthWizard(apiRef, { executor: singleMethodExecutor });
      openAuthWizard(apiRef, { executor: singleMethodExecutor });
    });

    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
    expect(openExternalMock).toHaveBeenCalledTimes(1);

    // Closing the wizard releases the guard so a subsequent open works cleanly.
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    await act(async () => {
      fireEvent.click(closeBtn);
    });
    await waitFor(() => expect(screen.queryAllByRole("dialog")).toHaveLength(0));

    act(() => {
      openAuthWizard(apiRef, { executor: singleMethodExecutor });
    });
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(2));

    store.stop();
    baseClient.dispose();
  });
});
