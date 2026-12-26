import { afterEach, expect, it, vi } from "vitest";
import { ViewerRefresh } from "./viewer-refresh.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("rejects isolated timing spikes, follows display moves, and stops sampling offscreen", () => {
  const sample = new ViewerRefresh();
  let pending: FrameRequestCallback | undefined;
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const page = { hidden: false };
  vi.stubGlobal("document", page);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    pending = callback;
    return 0;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    pending = undefined;
  });
  let time = 0;
  const display = (hz: number) => {
    time += 5_000;
    now.mockReturnValue(time);
    sample.sample();
    for (let i = 0; i <= 12; i++) {
      const tick = pending!;
      pending = undefined;
      time += i === 2 ? 3 : i === 5 ? 55 : 1000 / hz;
      tick(time);
    }
    expect(pending).toBeUndefined();
    return sample.sample();
  };
  expect(display(60)).toBe(60);
  expect(display(120)).toBe(120);
  expect(display(90)).toBe(90);
  expect(display(20)).toBe(90);
  time += 5_000;
  now.mockReturnValue(time);
  page.hidden = true;
  sample.sample();
  expect(pending).toBeUndefined();
  page.hidden = false;
  sample.sample();
  expect(pending).toBeDefined();
  sample.cancel();
  expect(pending).toBeUndefined();
});
