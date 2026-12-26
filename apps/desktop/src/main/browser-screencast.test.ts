import { EventEmitter } from "node:events";
import type { NativeImage, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { BrowserScreencast, type BrowserSurface } from "./browser-screencast.ts";

const options = { quality: 78, maxWidth: 1440, maxHeight: 900 };
const image = () => ({
  getSize: () => ({ width: 1280, height: 800 }),
  toJPEG: vi.fn(() => Buffer.from("frame")),
});

it("shares one offscreen paint and one JPEG encode, then restores the remaining viewer's rate", () => {
  const wc = Object.assign(new EventEmitter(), {
    isOffscreen: () => true,
    isDestroyed: () => false,
    setFrameRate: vi.fn(),
    invalidate: vi.fn(),
    startPainting: vi.fn(),
    stopPainting: vi.fn(),
  });
  const source = new BrowserScreencast(wc as unknown as WebContents);
  const encoded: Buffer[] = [];
  const add = () =>
    source.subscribe(
      (surface) => encoded.push(surface.jpeg({ ...options })),
      options,
      () => false,
      vi.fn(),
    );
  const a = add();
  const b = add();
  a.setRate(90);
  b.setRate(120);
  const jpeg = image();
  wc.emit("paint", {}, {}, jpeg);
  expect(encoded).toHaveLength(2);
  expect(encoded[0]).toBe(encoded[1]);
  expect(jpeg.toJPEG).toHaveBeenCalledOnce();
  expect(wc.startPainting).toHaveBeenCalledOnce();
  b.close();
  b.setRate(120);
  expect(wc.stopPainting).not.toHaveBeenCalled();
  a.close();
  expect(wc.setFrameRate.mock.calls.flat()).toEqual([60, 90, 120, 90, 60]);
  expect(wc.stopPainting).toHaveBeenCalledOnce();
  expect(wc.listenerCount("paint")).toBe(0);
});

function guest() {
  let attached = false;
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => {
      attached = true;
    }),
    detach: vi.fn(() => {
      attached = false;
      debug.emit("detach");
    }),
    sendCommand: vi.fn(async (_method: string, _data?: unknown) => ({})),
  });
  const wc = {
    debugger: debug,
    isOffscreen: () => false,
    isDestroyed: () => false,
    getURL: () => "https://example.test",
    beginFrameSubscription: vi.fn<(dirty: boolean, paint: (img: NativeImage) => void) => void>(),
    endFrameSubscription: vi.fn(),
  };
  return { debug, wc, source: new BrowserScreencast(wc as unknown as WebContents) };
}

it("acknowledges one guest stream, reports CSS coordinates and ignores child targets", () => {
  const { debug, source } = guest();
  const receive = vi.fn<(surface: BrowserSurface) => void>();
  const sub = source.subscribe(receive, options, () => false, vi.fn());
  const frame = {
    data: Buffer.from("jpeg").toString("base64"),
    metadata: { deviceWidth: 1280, deviceHeight: 800 },
    sessionId: 4,
  };
  debug.emit("message", {}, "Page.screencastFrame", frame, "child");
  debug.emit("message", {}, "Page.screencastFrame", frame);
  expect(receive).toHaveBeenCalledOnce();
  const surface = receive.mock.calls[0]?.[0];
  expect(surface).toMatchObject({ width: 1280, height: 800 });
  expect(surface?.jpeg(options).toString()).toBe("jpeg");
  expect(debug.sendCommand).toHaveBeenLastCalledWith("Page.screencastFrameAck", { sessionId: 4 });
  sub.close();
  expect(debug.sendCommand).toHaveBeenLastCalledWith("Page.stopScreencast");
  expect(debug.detach).toHaveBeenCalledOnce();
  expect(debug.listenerCount("message")).toBe(0);
});

it("falls back to whole frames if DevTools disconnects and leaves an external attachment in place", () => {
  const { debug, wc, source } = guest();
  const receive = vi.fn();
  const sub = source.subscribe(receive, options, () => false, vi.fn());
  debug.detach();
  expect(wc.beginFrameSubscription).toHaveBeenCalledWith(false, expect.any(Function));
  wc.beginFrameSubscription.mock.calls[0]?.[1](image() as unknown as NativeImage);
  expect(receive).toHaveBeenCalledOnce();
  sub.close();
  expect(wc.endFrameSubscription).toHaveBeenCalledOnce();
  debug.attach();
  const other = source.subscribe(receive, options, () => false, vi.fn());
  other.close();
  expect(debug.isAttached()).toBe(true);
  expect(wc.endFrameSubscription).toHaveBeenCalledTimes(2);
});
