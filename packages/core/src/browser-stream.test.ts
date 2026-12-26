import { expect, it, vi } from "vitest";
import {
  BROWSER_DEESCALATE_IDLE_MS,
  BROWSER_FRAME_LIMIT,
  BrowserFrameReader,
  BrowserMotionEscalator,
  encodeBrowserFrame,
  encodeBrowserVideoFrame,
} from "./browser-stream.ts";

it("borrows only whole single-packet socket messages, preserving fragmented and batched frames", () => {
  const reader = new BrowserFrameReader();
  const payload = new Uint8Array([4, 5, 6]);
  const video = encodeBrowserVideoFrame(payload, 1080, 720, true);
  const emit = vi.fn();
  reader.pushMessage(video.buffer, emit);
  expect(emit.mock.calls[0]?.[0].buffer).toBe(video.buffer);
  expect(emit).toHaveBeenCalledWith(payload, 1080, 720, { codec: "h264", isKeyframe: true });
  reader.pushMessage(video.slice(0, 9).buffer, emit);
  reader.pushMessage(new Uint8Array([...video.slice(9), ...video]).buffer, emit);
  reader.pushMessage(encodeBrowserFrame(new Uint8Array(), 0, 0).buffer, emit);
  expect(emit).toHaveBeenCalledTimes(3);
  expect(emit.mock.calls[1]?.[0]).toEqual(payload);
  expect(emit.mock.calls[2]?.[0]).toEqual(payload);
  new DataView(video.buffer).setUint32(0, BROWSER_FRAME_LIMIT + 1);
  expect(() => reader.pushMessage(video.buffer, emit)).toThrow(RangeError);
});

it("reassembles independent frames across chunk boundaries and skips heartbeats", () => {
  const first = new Uint8Array([1, 2, 3]);
  const last = new Uint8Array([4, 5]);
  const bytes = new Uint8Array([
    ...encodeBrowserFrame(first, 390, 844),
    ...encodeBrowserFrame(new Uint8Array(), 0, 0),
    ...encodeBrowserFrame(last, 820, 1180),
  ]);
  for (let size = 1; size <= bytes.length; size++) {
    const emit = vi.fn();
    const reader = new BrowserFrameReader();
    for (let i = 0; i < bytes.length; i += size) reader.push(bytes.subarray(i, i + size), emit);
    expect(emit.mock.calls).toEqual([
      [first, 390, 844],
      [last, 820, 1180],
    ]);
  }
});

it("multiplexes JPEG still frames and H.264 IDR/delta video frames backwards-compatibly", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x65, 0x88]);
  const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  const stream = new Uint8Array([
    ...encodeBrowserFrame(jpeg, 1440, 900),
    ...encodeBrowserVideoFrame(idr, 1440, 900, true),
    ...encodeBrowserVideoFrame(delta, 1440, 900, false),
  ]);
  const emit = vi.fn();
  const reader = new BrowserFrameReader();
  for (let i = 0; i < stream.length; i += 3) {
    reader.pushWithMeta(stream.subarray(i, i + 3), emit);
  }
  expect(emit.mock.calls).toEqual([
    [jpeg, 1440, 900, { codec: "jpeg", isKeyframe: true }],
    [idr, 1440, 900, { codec: "h264", isKeyframe: true }],
    [delta, 1440, 900, { codec: "h264", isKeyframe: false }],
  ]);
});

it("escalates BrowserMotionEscalator on sustained motion or scroll bursts and settles crisp JPEG after 350ms idle", () => {
  const esc = new BrowserMotionEscalator();
  // Legacy clients stay in still_jpeg even at 60 FPS
  for (let t = 0; t <= 400; t += 20) {
    expect(esc.recordFrame(t, false).mode).toBe("still_jpeg");
  }

  esc.reset();
  // Brief 2-frame hover does not flap to H.264
  expect(esc.recordFrame(100, true).mode).toBe("still_jpeg");
  expect(esc.recordFrame(150, true).mode).toBe("still_jpeg");

  // Sustained >=10 FPS motion over >=250ms escalates cleanly
  let escalated = false;
  for (const t of [220, 290, 360]) {
    const tr = esc.recordFrame(t, true);
    if (tr.changed && tr.mode === "dynamic_h264") escalated = true;
  }
  expect(escalated).toBe(true);
  expect(esc.currentMode).toBe("dynamic_h264");

  // Before idle threshold -> remains in dynamic_h264
  expect(esc.checkIdle(360 + BROWSER_DEESCALATE_IDLE_MS - 10).mode).toBe("dynamic_h264");

  // After 350ms stillness -> de-escalates to still_jpeg + signals crisp settle frame
  const settled = esc.checkIdle(360 + BROWSER_DEESCALATE_IDLE_MS);
  expect(settled).toMatchObject({ mode: "still_jpeg", changed: true, needsCrispSettleFrame: true });

  // Rapid wheel scroll burst escalates immediately on second frame
  esc.recordWheel(2000);
  esc.recordWheel(2030);
  esc.recordFrame(2040, true);
  const wheelEsc = esc.recordFrame(2060, true);
  expect(wheelEsc.mode).toBe("dynamic_h264");
  expect(wheelEsc.changed).toBe(true);
});

it("rejects oversized lengths before receiving the body", () => {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(0, BROWSER_FRAME_LIMIT + 1);
  expect(() => new BrowserFrameReader().push(header, vi.fn())).toThrow(RangeError);
});
