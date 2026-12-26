import type { ViewerRefreshRate } from "@ramulus/core/viewer-timing";
import type { NativeImage, WebContents } from "electron";

interface CaptureOptions {
  maxWidth: number;
  maxHeight: number;
  quality: number;
}

export interface BrowserSurface {
  width: number;
  height: number;
  jpeg(options: CaptureOptions): Buffer;
}

// Encode on demand. Slow sockets can drop a surface before doing any work.
// Viewers with the same capture options share the encoded bytes.
export function nativeSurface(image: NativeImage): BrowserSurface {
  const { width, height } = image.getSize();
  let cached: { options: CaptureOptions; bytes: Buffer } | undefined;
  return {
    width,
    height,
    jpeg(options) {
      const { maxWidth, maxHeight, quality } = options;
      if (
        cached &&
        cached.options.maxWidth === maxWidth &&
        cached.options.maxHeight === maxHeight &&
        cached.options.quality === quality
      )
        return cached.bytes;
      const scale = Math.min(maxWidth / width, maxHeight / height);
      const frame =
        scale < 1
          ? image.resize({
              width: Math.max(1, Math.round(width * scale)),
              height: Math.max(1, Math.round(height * scale)),
              quality: "good",
            })
          : image;
      const bytes = frame.toJPEG(quality);
      cached = { options, bytes };
      return bytes;
    },
  };
}

type Receive = (surface: BrowserSurface) => void;

/** Electron owns one compositor per page. A slow viewer must never hold its
 * frame acknowledgements or shut it down while another viewer is watching. */
export class BrowserScreencast {
  private readonly viewers = new Map<Receive, { rate: ViewerRefreshRate; failed: () => void }>();
  private readonly wc: WebContents;
  private stop: (() => void) | undefined;
  private rate: ViewerRefreshRate = 60;
  private readonly offscreen: boolean;
  usingDebugger = false;

  constructor(wc: WebContents) {
    this.wc = wc;
    this.offscreen = wc.isOffscreen?.() ?? false;
  }

  subscribe(receive: Receive, options: CaptureOptions, appearanceAttached: () => boolean, failed: () => void) {
    const viewer = { rate: 60 as ViewerRefreshRate, failed };
    this.viewers.set(receive, viewer);
    if (this.viewers.size === 1) {
      if (this.offscreen) {
        const wc = this.wc;
        const paint = (_event: unknown, _dirty: unknown, image: NativeImage) => this.emit(nativeSurface(image));
        wc.on("paint", paint);
        this.stop = () => {
          wc.removeListener("paint", paint);
          if (!wc.isDestroyed()) {
            wc.stopPainting();
            wc.setFrameRate(60);
          }
        };
        try {
          wc.setFrameRate(this.rate);
          wc.startPainting();
          wc.invalidate();
        } catch (error) {
          this.viewers.delete(receive);
          this.stop();
          this.stop = undefined;
          throw error;
        }
      } else {
        this.startGuest(options, appearanceAttached);
      }
    }
    return {
      setRate: (hz: ViewerRefreshRate) => {
        if (this.viewers.has(receive)) {
          viewer.rate = hz;
          this.updateRate();
        }
      },
      close: () => {
        if (!this.viewers.delete(receive)) return;
        if (this.viewers.size > 0) return this.updateRate();
        this.rate = 60;
        this.stop?.();
        this.stop = undefined;
      },
    };
  }

  private updateRate() {
    let next: ViewerRefreshRate = 60;
    for (const { rate } of this.viewers.values()) if (rate > next) next = rate;
    if (next === this.rate) return;
    this.rate = next;
    if (this.offscreen && !this.wc.isDestroyed()) this.wc.setFrameRate(next);
  }

  private emit(surface: BrowserSurface) {
    if (surface.width && surface.height) for (const receive of this.viewers.keys()) receive(surface);
  }

  // Ask Chromium to scale and encode guest frames off the Electron main thread.
  // Leave a debugger owned by another tool alone and recover if DevTools takes over.
  private startGuest(options: CaptureOptions, appearanceAttached: () => boolean) {
    const wc = this.wc;
    const debug = wc.debugger;
    let active = true;
    const fallback = () => {
      if (!active) return;
      release();
      if (wc.isDestroyed() || !this.viewers.size) return;
      try {
        wc.beginFrameSubscription(false, (image) => this.emit(nativeSurface(image)));
        this.stop = () => {
          if (!wc.isDestroyed()) wc.endFrameSubscription();
        };
      } catch {
        for (const viewer of this.viewers.values()) viewer.failed();
      }
    };
    const frame = (_event: unknown, method: string, params: Record<string, unknown>, child?: string) => {
      if (!active || child || method !== "Page.screencastFrame") return;
      void debug.sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(fallback);
      const { data, metadata } = params;
      if (typeof data !== "string" || !data || !metadata || typeof metadata !== "object") return;
      const { deviceWidth, deviceHeight } = metadata as { deviceWidth: number; deviceHeight: number };
      let jpeg: Buffer | undefined;
      this.emit({ width: deviceWidth, height: deviceHeight, jpeg: () => (jpeg ??= Buffer.from(data, "base64")) });
    };
    const release = () => {
      if (!active) return;
      active = false;
      this.usingDebugger = false;
      clearTimeout(timeout);
      if (!started) return;
      debug.removeListener("message", frame);
      debug.removeListener("detach", fallback);
      if (wc.isDestroyed() || !debug.isAttached()) return;
      void debug.sendCommand("Page.stopScreencast").catch(() => {});
      if (!appearanceAttached()) debug.detach();
    };
    let started = false;
    const timeout = setTimeout(fallback, 1500);
    this.stop = release;
    try {
      if (!wc.getURL() || (debug.isAttached() && !appearanceAttached())) return fallback();
      if (!debug.isAttached()) {
        debug.attach("1.3");
      }
      started = true;
      this.usingDebugger = true;
      debug.on("message", frame);
      debug.once("detach", fallback);
      void debug
        .sendCommand("Page.startScreencast", { format: "jpeg", everyNthFrame: 1, ...options })
        .then(() => clearTimeout(timeout), fallback);
    } catch {
      fallback();
    }
  }
}
