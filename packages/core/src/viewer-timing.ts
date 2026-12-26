// Kept dependency-free so a decode worker can import it without loading the protocol schemas.
export type ViewerRefreshRate = 60 | 90 | 120;

/** Schedule against an absolute cadence. A slightly late frame must not push every subsequent
 * deadline back, and waking after a stall must not build credit for a burst of stale frames. */
export class ViewerFramePacer {
  private deadline = -Infinity;
  private interval = 0;

  reset(): void {
    this.deadline = -Infinity;
  }

  remainingMs(now: number, interval: number): number {
    if (interval !== this.interval || now + interval / 4 >= this.deadline) return 0;
    return this.deadline - now;
  }

  /** Pass decoder-ready time even if drawing had to wait for the next refresh. */
  advance(now: number, interval: number): void {
    const onTime = interval === this.interval && Math.abs(now - this.deadline) <= interval / 2;
    this.deadline = (onTime ? this.deadline : now) + interval;
    this.interval = interval;
  }
}
