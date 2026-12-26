import { ViewerFramePacer, type ViewerRefreshRate } from "@ramulus/core/viewer-timing";

/** Keep just the newest full frame while JPEG encoding is paced or the HTTP stream is blocked.
 * A timer delivers the trailing update even if the compositor goes idle immediately afterwards. */
export class BrowserFramePump<T extends object> {
  private readonly pacer = new ViewerFramePacer();
  private readonly write: (frame: T) => boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: T | null = null;
  private blocked = false;
  private closed = false;
  private interval = 1000 / 120;

  constructor(write: (frame: T) => boolean) {
    this.write = write;
  }

  setRate(hz: ViewerRefreshRate): void {
    this.interval = 1000 / hz;
    this.flush();
  }

  push(frame: T): void {
    if (this.closed) return;
    this.pending = frame;
    this.flush();
  }

  drain(): void {
    this.blocked = false;
    this.flush();
  }

  close(): void {
    this.closed = true;
    this.pending = null;
    if (this.timer) clearTimeout(this.timer);
  }

  private flush(): void {
    if (this.blocked || !this.pending) return;
    const now = performance.now();
    const interval = this.interval;
    const wait = this.pacer.remainingMs(now, interval);
    if (wait > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, Math.ceil(wait));
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const frame = this.pending;
    this.pending = null;
    this.pacer.advance(now, interval);
    this.blocked = !this.write(frame);
  }
}
