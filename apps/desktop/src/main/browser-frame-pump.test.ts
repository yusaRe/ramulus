import { afterEach, expect, it, vi } from "vitest";
import { BrowserFramePump } from "./browser-frame-pump.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("keeps up with 120 Hz and only encodes the freshest frame after a slow socket drains", () => {
  vi.useFakeTimers();
  const write = vi.fn((_frame: { seq: number }) => true);
  const pump = new BrowserFramePump(write);
  for (let seq = 0; seq < 120; seq++) {
    pump.push({ seq });
    vi.advanceTimersByTime(seq % 3 === 2 ? 9 : 8);
  }
  expect(write).toHaveBeenCalledTimes(120);
  write.mockReturnValueOnce(false);
  pump.push({ seq: 120 });
  for (let seq = 121; seq <= 150; seq++) pump.push({ seq });
  vi.advanceTimersByTime(250);
  expect(write).toHaveBeenCalledTimes(121);
  pump.drain();
  expect(write).toHaveBeenLastCalledWith({ seq: 150 });
  expect(write).toHaveBeenCalledTimes(122);
  pump.push({ seq: 151 });
  pump.push({ seq: 152 });
  vi.advanceTimersByTime(10);
  expect(write).toHaveBeenLastCalledWith({ seq: 152 });
  pump.push({ seq: 153 });
  pump.close();
  vi.runAllTimers();
  pump.drain();
  expect(write).toHaveBeenCalledTimes(123);
});

it("paces a 60 Hz viewer independently of a shared 120 Hz source", () => {
  vi.useFakeTimers();
  const write = vi.fn(() => true);
  const pump = new BrowserFramePump(write);
  pump.setRate(60);
  for (let seq = 0; seq < 240; seq++) {
    if (seq === 120) pump.setRate(120);
    pump.push({ seq });
    vi.advanceTimersByTime(seq % 3 === 2 ? 9 : 8);
  }
  expect(write.mock.calls.length).toBeGreaterThanOrEqual(179);
  expect(write.mock.calls.length).toBeLessThanOrEqual(181);
  pump.close();
});
