import { expect, it } from "vitest";
import { ViewerFramePacer } from "./viewer-timing.ts";

it.each([60, 90, 120])("paces a minute of jittered %i Hz input without accumulating drift", (hz) => {
  const pacer = new ViewerFramePacer();
  const interval = 1000 / hz;
  let frames = 0;
  for (let i = 0; i < 60 * hz; i++) {
    const now = Math.round(i * interval) + Math.sin(i) * 1.2;
    if (pacer.remainingMs(now, interval)) continue;
    pacer.advance(now, interval);
    frames++;
  }
  expect(frames).toBe(60 * hz);
});

it("tracks refresh changes immediately and never spends a stall catching up", () => {
  const pacer = new ViewerFramePacer();
  let count = 0;
  for (let i = 0; i < 1200; i++) {
    const now = (i * 1000) / 120;
    const interval = 1000 / (i < 600 ? 60 : 120);
    if (pacer.remainingMs(now, interval)) continue;
    pacer.advance(now, interval);
    count++;
  }
  expect(count).toBe(900);
  pacer.advance(20_000, 1000 / 120);
  expect(pacer.remainingMs(20_001, 1000 / 120)).toBeGreaterThan(7);
  pacer.reset();
  expect(pacer.remainingMs(20_001, 1000 / 120)).toBe(0);
});
