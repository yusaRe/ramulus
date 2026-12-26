import type { ViewerRefreshRate } from "@ramulus/core/viewer-timing";

/** Sample only during playback. A single short callback or a missed refresh should not
 * cause an encoder reconfiguration. Background tabs keep their last reliable measurement. */
export class ViewerRefresh {
  private raf: number | null = null;
  private sampledAt = -Infinity;
  rate: ViewerRefreshRate | undefined;
  interval = 1000 / 120;

  sample(): ViewerRefreshRate | undefined {
    if (
      this.raf !== null ||
      performance.now() - this.sampledAt < 5_000 ||
      typeof requestAnimationFrame !== "function" ||
      document.hidden
    )
      return this.rate;
    this.sampledAt = performance.now();
    let last: number | undefined;
    const gaps: number[] = [];
    const measure = (now: number) => {
      this.raf = null;
      if (document.hidden) return;
      if (last !== undefined) gaps.push(now - last);
      if (gaps.length === 12) {
        const gap = gaps.sort((a, b) => a - b)[3] ?? 0;
        if (gap > 0 && gap <= 1000 / 48) {
          const hz = 1000 / gap;
          this.rate = hz <= 70 ? 60 : hz <= 100 ? 90 : 120;
          this.interval = 1000 / this.rate;
        }
        return;
      }
      last = now;
      this.raf = requestAnimationFrame(measure);
    };
    this.raf = requestAnimationFrame(measure);
    return this.rate;
  }

  cancel(): void {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.sampledAt = -Infinity;
  }
}
