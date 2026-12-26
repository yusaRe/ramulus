// A big-endian length and viewport in CSS pixels precede each independently
// decodable JPEG or dynamic H.264 Annex-B video access unit. Empty packets
// keep the transport alive on static pages without re-sending the image.
//
// Backwards-compatible header bit allocation (top bit of each u16 CSS viewport dim):
// - Byte 4..6 (`viewportWidth`):  bit 15 (0x8000) = `BROWSER_FRAME_FLAG_H264` (0 = JPEG, 1 = H.264 Annex-B)
// - Byte 6..8 (`viewportHeight`): bit 15 (0x8000) = `BROWSER_FRAME_FLAG_KEYFRAME` (for H.264: 1 = IDR, 0 = delta)
// CSS viewports fit in 15 bits (0..32767), so JPEG packets remain bit-for-bit identical to legacy encoders.
export const BROWSER_STREAM_TYPE = "application/vnd.ramulus.browser-jpeg";
export const BROWSER_FRAME_LIMIT = 8 * 1024 * 1024;
export const BROWSER_FRAME_FLAG_H264 = 0x8000;
export const BROWSER_FRAME_FLAG_KEYFRAME = 0x8000;
export const BROWSER_FRAME_DIM_MASK = 0x7fff;
const HEADER_BYTES = 8;

export type BrowserBinaryCodec = "jpeg" | "h264";
export type BrowserStreamMode = "still_jpeg" | "dynamic_h264";

export interface BrowserBinaryFrameMeta {
  codec: BrowserBinaryCodec;
  isKeyframe: boolean;
}

type BrowserFrameSink = (
  payload: Uint8Array<ArrayBuffer>,
  viewportWidth: number,
  viewportHeight: number,
  meta: BrowserBinaryFrameMeta,
) => void;

function emitFrame(header: DataView, payload: Uint8Array<ArrayBuffer>, emit: BrowserFrameSink): void {
  const rawW = header.getUint16(4);
  const rawH = header.getUint16(6);
  const meta: BrowserBinaryFrameMeta =
    (rawW & BROWSER_FRAME_FLAG_H264) !== 0
      ? { codec: "h264", isKeyframe: (rawH & BROWSER_FRAME_FLAG_KEYFRAME) !== 0 }
      : { codec: "jpeg", isKeyframe: true };
  emit(payload, rawW & BROWSER_FRAME_DIM_MASK, rawH & BROWSER_FRAME_DIM_MASK, meta);
}

export function encodeBrowserFrame(
  jpeg: Uint8Array,
  viewportWidth: number,
  viewportHeight: number,
): Uint8Array<ArrayBuffer> {
  if (jpeg.length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
  const packet = new Uint8Array(HEADER_BYTES + jpeg.length);
  const header = new DataView(packet.buffer);
  header.setUint32(0, jpeg.length);
  header.setUint16(4, viewportWidth & BROWSER_FRAME_DIM_MASK);
  header.setUint16(6, viewportHeight & BROWSER_FRAME_DIM_MASK);
  packet.set(jpeg, HEADER_BYTES);
  return packet;
}

export function encodeBrowserVideoFrame(
  h264AnnexB: Uint8Array,
  viewportWidth: number,
  viewportHeight: number,
  isKeyframe: boolean,
): Uint8Array<ArrayBuffer> {
  if (h264AnnexB.length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
  const packet = new Uint8Array(HEADER_BYTES + h264AnnexB.length);
  const header = new DataView(packet.buffer);
  header.setUint32(0, h264AnnexB.length);
  header.setUint16(4, (viewportWidth & BROWSER_FRAME_DIM_MASK) | BROWSER_FRAME_FLAG_H264);
  header.setUint16(6, (viewportHeight & BROWSER_FRAME_DIM_MASK) | (isKeyframe ? BROWSER_FRAME_FLAG_KEYFRAME : 0));
  packet.set(h264AnnexB, HEADER_BYTES);
  return packet;
}

export class BrowserFrameReader {
  private readonly header = new DataView(new ArrayBuffer(HEADER_BYTES));
  private frame: Uint8Array<ArrayBuffer> | null = null;
  private offset = 0;

  push(
    chunk: Uint8Array,
    emit: (jpeg: Uint8Array<ArrayBuffer>, viewportWidth: number, viewportHeight: number) => void,
  ): void {
    this.pushWithMeta(chunk, (payload, viewportWidth, viewportHeight) => {
      emit(payload, viewportWidth, viewportHeight);
    });
  }

  /** A WebSocket message owns its bytes. Borrow them only for one complete, validated
   * packet. Segmented or batched messages still use the streaming parser below. */
  pushMessage(message: ArrayBuffer, emit: BrowserFrameSink): void {
    if (!this.frame && this.offset === 0 && message.byteLength >= HEADER_BYTES) {
      const header = new DataView(message, 0, HEADER_BYTES);
      const length = header.getUint32(0);
      if (length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
      if (message.byteLength === HEADER_BYTES + length) {
        if (length) emitFrame(header, new Uint8Array(message, HEADER_BYTES), emit);
        return;
      }
    }
    this.pushWithMeta(new Uint8Array(message), emit);
  }

  pushWithMeta(chunk: Uint8Array, emit: BrowserFrameSink): void {
    while (chunk.length > 0) {
      const dest = this.frame ?? new Uint8Array(this.header.buffer);
      const n = Math.min(dest.length - this.offset, chunk.length);
      dest.set(chunk.subarray(0, n), this.offset);
      chunk = chunk.subarray(n);
      this.offset += n;
      if (this.offset < dest.length) continue;
      this.offset = 0;
      if (this.frame) {
        this.frame = null;
        emitFrame(this.header, dest, emit);
      } else {
        const length = this.header.getUint32(0);
        if (length > BROWSER_FRAME_LIMIT) throw new RangeError("Browser frame too large");
        if (length) this.frame = new Uint8Array(length);
      }
    }
  }
}

export const BROWSER_ESCALATE_WINDOW_MS = 500;
export const BROWSER_ESCALATE_MIN_FRAMES = 5;
export const BROWSER_ESCALATE_MIN_SPAN_MS = 250;
export const BROWSER_DEESCALATE_IDLE_MS = 350;

export interface BrowserEscalatorTransition {
  mode: BrowserStreamMode;
  changed: boolean;
  fps: number;
  needsCrispSettleFrame: boolean;
}

/**
 * Hysteresis motion detector for Browser streaming (`still_jpeg` <-> `dynamic_h264`).
 * - Escalates to `dynamic_h264` only when sustained motion hits >=10 FPS across >=250ms
 *   OR during active rapid scroll/wheel bursts, preventing flapping on single hovers.
 * - De-escalates to `still_jpeg` after 350ms of stillness and signals a single crisp
 *   high-quality static settle frame so text returns to razor sharpness at 0 FPS idle.
 */
export class BrowserMotionEscalator {
  private readonly frameTimestamps: number[] = [];
  private readonly wheelTimestamps: number[] = [];
  private mode: BrowserStreamMode = "still_jpeg";
  private lastActivityMs = -Infinity;

  get currentMode(): BrowserStreamMode {
    return this.mode;
  }

  recordWheel(nowMs: number): void {
    this.lastActivityMs = Math.max(this.lastActivityMs, nowMs);
    this.wheelTimestamps.push(nowMs);
    this.prune(nowMs);
  }

  recordFrame(nowMs: number, clientSupportsH264: boolean): BrowserEscalatorTransition {
    this.lastActivityMs = Math.max(this.lastActivityMs, nowMs);
    this.frameTimestamps.push(nowMs);
    this.prune(nowMs);

    const fps = this.estimateFps();
    if (!clientSupportsH264) {
      const changed = this.mode !== "still_jpeg";
      this.mode = "still_jpeg";
      return { mode: "still_jpeg", changed, fps, needsCrispSettleFrame: false };
    }

    const first = this.frameTimestamps[0] ?? nowMs;
    const spanMs = nowMs - first;
    const sustainedMotion =
      this.frameTimestamps.length >= BROWSER_ESCALATE_MIN_FRAMES && spanMs >= BROWSER_ESCALATE_MIN_SPAN_MS;
    const scrollBurst = this.wheelTimestamps.length >= 2 && this.frameTimestamps.length >= 2;

    if (this.mode === "still_jpeg" && (sustainedMotion || scrollBurst)) {
      this.mode = "dynamic_h264";
      return { mode: "dynamic_h264", changed: true, fps, needsCrispSettleFrame: false };
    }
    return { mode: this.mode, changed: false, fps, needsCrispSettleFrame: false };
  }

  checkIdle(nowMs: number): BrowserEscalatorTransition {
    this.prune(nowMs);
    const fps = this.estimateFps();
    if (this.mode === "dynamic_h264" && nowMs - this.lastActivityMs >= BROWSER_DEESCALATE_IDLE_MS) {
      this.mode = "still_jpeg";
      return { mode: "still_jpeg", changed: true, fps: 0, needsCrispSettleFrame: true };
    }
    return { mode: this.mode, changed: false, fps, needsCrispSettleFrame: false };
  }

  reset(): void {
    this.frameTimestamps.length = 0;
    this.wheelTimestamps.length = 0;
    this.mode = "still_jpeg";
    this.lastActivityMs = -Infinity;
  }

  private prune(nowMs: number): void {
    while (this.frameTimestamps.length > 0 && nowMs - (this.frameTimestamps[0] ?? 0) > BROWSER_ESCALATE_WINDOW_MS) {
      this.frameTimestamps.shift();
    }
    while (this.wheelTimestamps.length > 0 && nowMs - (this.wheelTimestamps[0] ?? 0) > 250) {
      this.wheelTimestamps.shift();
    }
  }

  private estimateFps(): number {
    if (this.frameTimestamps.length < 2) return 0;
    const spanMs = Math.max(
      1,
      (this.frameTimestamps[this.frameTimestamps.length - 1] ?? 0) - (this.frameTimestamps[0] ?? 0),
    );
    return Math.round(((this.frameTimestamps.length - 1) * 1000) / spanMs);
  }
}
