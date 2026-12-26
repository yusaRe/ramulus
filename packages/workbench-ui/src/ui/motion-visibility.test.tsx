import { act, cleanup, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { Glyph } from "../icons.tsx";
import { TabVisibilityContext } from "../shell/context.ts";
import { setWindowInactive } from "../workbench/use-now.ts";
import { useSettledActivity } from "../workbench/use-settled-activity.ts";
import {
  advancePastActiveVisualFence,
  computeSmoothStreamCps,
  updateArrivalRateEwma,
  useSmoothStream,
  useSmoothStreamFrame,
} from "../workbench/use-smooth-stream.ts";

afterEach(() => {
  cleanup();
  setWindowInactive(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("cancels queued reveals on native hide and resumes at the latest text without replay", () => {
  vi.useFakeTimers();
  const frames = vi.spyOn(globalThis, "requestAnimationFrame");
  const cancel = vi.spyOn(globalThis, "cancelAnimationFrame");
  let text = "";
  const { result, rerender } = renderHook(() => useSmoothStream(text, true));
  text = "开始".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  const queued = frames.mock.results.at(-1)?.value;
  expect(queued).toBeDefined();
  act(() => setWindowInactive(true));
  expect(cancel).toHaveBeenCalledWith(queued);
  frames.mockClear();
  text += "下一段".repeat(200);
  rerender();
  act(() => vi.advanceTimersByTime(2000));
  act(() => setWindowInactive(false));
  expect(result.current).toBe(text);
  expect(frames).not.toHaveBeenCalled();
  text += "恢复".repeat(200);
  rerender();
  expect(result.current.length).toBeLessThan(text.length);
  expect(frames).toHaveBeenCalledTimes(1);
});

it("stops observing tab, window and reduced motion once a streamed message finishes", () => {
  const seen = vi.fn();
  const remove = vi.fn();
  const match = vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: remove }));
  vi.stubGlobal("matchMedia", match);
  function Message({ streaming }: { streaming: boolean }) {
    seen(useSmoothStreamFrame("done", streaming).text);
    return null;
  }
  const done = <Message streaming={false} />;
  const view = (hidden: boolean, child: ReactNode) => (
    <TabVisibilityContext.Provider value={hidden}>{child}</TabVisibilityContext.Provider>
  );
  const { rerender } = render(view(false, <Message streaming />));
  match.mockClear();
  rerender(view(false, <Message streaming />));
  expect(match).not.toHaveBeenCalled();
  rerender(view(false, done));
  expect(remove).toHaveBeenCalledTimes(1);
  seen.mockClear();
  rerender(view(true, done));
  act(() => setWindowInactive(true));
  rerender(view(false, done));
  act(() => setWindowInactive(false));
  expect(seen).not.toHaveBeenCalled();
});

it("reveals the first grapheme of a new packet immediately without replaying existing text", () => {
  vi.useFakeTimers();
  const text = "👩🏽‍💻开始核对文档里的中英文引用。";
  const fresh = renderHook(() => useSmoothStreamFrame(text, true, true));
  const restored = renderHook(() => useSmoothStreamFrame(text, true));
  expect(fresh.result.current.text).toBe("👩🏽‍💻");
  expect(restored.result.current.text).toBe(text);
  act(() => vi.advanceTimersByTime(80));
  expect(fresh.result.current.text.length).toBeGreaterThan("👩🏽‍💻".length);
  expect(fresh.result.current.text.length).toBeLessThan(text.length);
  act(() => vi.advanceTimersByTime(650));
  expect(fresh.result.current.text).toBe(text);
});

it("keeps a fresh visual fence on the fast path without skipping its trailing prose", () => {
  const visual = "```genui\n<div>Preview</div>\n```\n";
  const { result } = renderHook(() => useSmoothStreamFrame(`${visual}后面的正文`, true, true));
  expect(result.current.text).toBe(visual);
});

it("keeps the same arrival rate across packet splits and eases the last few glyphs", () => {
  const whole = updateArrivalRateEwma(40, 12, 100);
  const split = updateArrivalRateEwma(updateArrivalRateEwma(40, 6, 50), 6, 50);
  expect(split).toBeCloseTo(whole, 5);
  const cps = (backlog: number) => computeSmoothStreamCps({ arrivalCps: 60, backlog, draining: false });
  expect(cps(1)).toBeLessThan(cps(5));
  expect(cps(5)).toBeLessThan(cps(12));
  expect(cps(12)).toBe(60);
});

it.each([60, 120])("keeps a 700ms delivery cadence flowing at %i Hz without accumulating lag", (hz) => {
  let now = 1000;
  let next: FrameRequestCallback | null = null;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
    next = cb;
    return 1;
  });
  vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {
    next = null;
  });
  let text = "";
  let live = true;
  const { result, rerender } = renderHook(() => useSmoothStream(text, live));
  const step = () => {
    now += 1000 / hz;
    const tick: FrameRequestCallback | null = next;
    next = null;
    if (tick) act(() => tick(now));
  };
  for (let i = 0; i < 7; i++) {
    text += "字".repeat(32);
    rerender();
    if (i === 0) expect(result.current).toBe("字");
    for (let frame = 0; frame < hz * 0.7; frame++) {
      step();
      if (i >= 3 && frame === hz * 0.6 - 1) {
        expect(result.current.length).toBeLessThan(text.length);
      }
    }
    expect(text.length - result.current.length).toBeLessThanOrEqual(2);
  }
  text += "最后一批".repeat(6);
  rerender();
  live = false;
  rerender();
  for (let frame = 0; frame < hz * 0.18; frame++) step();
  expect(result.current).toBe(text);
});

it("does not stretch first packets, fast deliveries, large catch-ups or outages", () => {
  const speed = (deliveryGapMs: number, backlog = 32) =>
    computeSmoothStreamCps({ deliveryGapMs, backlog, arrivalCps: 45, draining: false });
  expect(speed(160)).toBe(speed(0));
  expect(speed(700)).toBeLessThan(speed(0));
  expect(speed(2500)).toBe(speed(0));
  expect(speed(700, 900)).toBe(speed(0, 900));
});

it("spreads regular packets across their arrival interval and drains on completion", () => {
  vi.useFakeTimers();
  let text = "";
  let streaming = true;
  const { result, rerender } = renderHook(() => useSmoothStream(text, streaming));
  const packet = "字".repeat(16);
  for (let i = 0; i < 12; i++) {
    text += packet;
    rerender();
    act(() => vi.advanceTimersByTime(260));
    if (i >= 8) {
      // Do not sprint to the end of each packet then wait for the next.
      expect(result.current.length).toBeLessThan(text.length);
      expect(text.length - result.current.length).toBeLessThan(8);
    }
    act(() => vi.advanceTimersByTime(110));
  }
  text += packet;
  rerender();
  streaming = false;
  rerender();
  act(() => vi.advanceTimersByTime(180));
  expect(result.current).toBe(text);
});

it("checkpoints ordinary code without interpreting embedded shorter fences as previews", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = `\`\`\`\`ts\n${"```html\n<div />\n```\n".repeat(500)}`;
  const text = `${prefix}foo\n\`\`\`\`\n~~~svg\n<svg/>\n~~~\nend`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  expect(advancePastActiveVisualFence(text, text.indexOf("<svg"), cursor)).toBe(text.indexOf("end"));
  expect(advancePastActiveVisualFence(text, 12, cursor)).toBe(12);
  expect(advancePastActiveVisualFence("~~~html\n<div>", 9, cursor)).toBe(13);
});

it("checkpoints visual preview lines and handles split markers, rewrites and following prose", () => {
  const cursor = { source: "", offset: 0 };
  const body = `Intro\n~~~html\n${"<p>Preview</p>\n".repeat(500)}`;
  const partial = `${body}~~`;
  expect(advancePastActiveVisualFence(partial, body.length, cursor)).toBe(partial.length);
  expect(cursor.offset).toBe(body.length);
  const complete = `${partial}~\nDone`;
  expect(advancePastActiveVisualFence(complete, partial.length, cursor)).toBe(complete.indexOf("Done"));
  for (const source of ["Intro\n~", "Intro\n~~", "Intro\n~~~svg\n<svg/>", complete.replace("html", "ts")]) {
    const index = source.length - 1;
    expect(advancePastActiveVisualFence(source, index, cursor)).toBe(advancePastActiveVisualFence(source, index));
  }
});

it("resumes the visual fence scan only after complete lines outside fences", () => {
  const cursor = { source: "", offset: 0 };
  const prefix = "```ts\nconst value = 1\n```\n".repeat(20);
  const text = `${prefix}prose\n\`\`\`html\n<body>demo\n\`\`\`\nafter`;
  expect(advancePastActiveVisualFence(text, prefix.length + 1, cursor)).toBe(prefix.length + 1);
  expect(cursor.offset).toBe(prefix.length);
  for (const sample of [text, `${text}\n~~~genui\nwidget`, text.replace("ts", "svg"), text.slice(0, 45)]) {
    for (let index = 1; index < sample.length; index += 7) {
      expect(advancePastActiveVisualFence(sample, index, cursor)).toBe(advancePastActiveVisualFence(sample, index));
    }
  }
});

it("observes only running marks, shares one observer, and clears stale clipping on reuse", () => {
  const observe = vi.fn();
  const unobserve = vi.fn();
  const disconnect = vi.fn();
  let emit: (target: Element, isIntersecting: boolean) => void;
  const created = vi.fn();
  class Observer {
    observe = observe;
    unobserve = unobserve;
    disconnect = disconnect;
    constructor(notify: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
      created();
      emit = (target, isIntersecting) => notify([{ target, isIntersecting }]);
    }
  }
  vi.stubGlobal("IntersectionObserver", Observer);
  const marks = (running: boolean) => (
    <>
      <Glyph label="A" state={running ? "running" : "done"} />
      <Glyph label="B" state="running" />
      <Glyph label="C" state="idle" />
    </>
  );
  const { getByLabelText, rerender, unmount } = render(marks(true));
  expect(created).toHaveBeenCalledTimes(1);
  expect(observe).toHaveBeenCalledTimes(2);
  const a = getByLabelText("A");
  const b = getByLabelText("B");
  emit!(a, false);
  expect(a.dataset.motionHidden).toBe("true");
  expect(b.dataset.motionHidden).toBeUndefined();
  emit!(a, true);
  expect(a.dataset.motionHidden).toBeUndefined();
  emit!(a, false);
  rerender(marks(false));
  expect(unobserve).toHaveBeenCalledWith(a);
  emit!(a, false);
  expect(a.dataset.motionHidden).toBeUndefined();
  unmount();
  expect(unobserve).toHaveBeenCalledWith(b);
  expect(disconnect).toHaveBeenCalledTimes(1);
});

it("drops the live activity delay when hidden and shows the latest phase immediately on return", () => {
  vi.useFakeTimers();
  let hidden = false;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
  );
  let thinking = true;
  const { result, rerender } = renderHook(
    () => useSettledActivity(thinking ? { kind: "thinking", preview: null } : { kind: "working" }),
    { wrapper },
  );
  const timers = vi.getTimerCount();
  thinking = false;
  rerender();
  expect(result.current.kind).toBe("thinking");
  expect(vi.getTimerCount()).toBe(timers + 1);
  hidden = true;
  rerender();
  expect(vi.getTimerCount()).toBe(timers);
  hidden = false;
  rerender();
  expect(result.current.kind).toBe("working");
});
