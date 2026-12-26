// Frame-paced text reveal for live SSE/streaming updates: absorbs bursty network deltas into
// 60/120fps motion with word/CJK boundary snapping, adaptive catch-up speed, and instant history/reduced-motion.
import { useCallback, useEffect, useRef, useState } from "react";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import { useStreamHidden } from "./use-now.ts";

export function prefersReducedMotion(): boolean {
  return !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

/** Never slice in the middle of a UTF-16 surrogate pair. */
export function snapCodePointEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff) return Math.min(text.length, index + 1);
  return index;
}

const VISUAL_FENCE_INFO_RE = /^(?:ramulus-genui|genui|html|htm|svg|jsx|tsx|react)(?:[\s:]|$)/i;

interface FenceCursor {
  source: string;
  offset: number;
  marker?: "`" | "~" | null;
  length?: number;
  visual?: boolean;
  noFenceAhead?: boolean;
}

/**
 * When `cur` is already inside an open visual preview fence (`genui`, `html`, `svg`, `jsx`/`tsx`),
 * bypasses prose character-by-character pacing by advancing directly to the end of the closing
 * fence (if already buffered) or `text.length` (if still streaming) so incremental visual surfaces
 * draw without typewriter lag and settle the instant their closing fence arrives.
 */
export function advancePastActiveVisualFence(text: string, cur: number, cursor?: FenceCursor): number {
  if (cur <= 0 || cur >= text.length) return cur;
  const resume = cursor && cursor.offset <= cur && (text === cursor.source || text.startsWith(cursor.source));
  let pos = resume ? cursor.offset : 0;
  let openChar = resume ? (cursor.marker ?? null) : null;
  let openLen = resume ? (cursor.length ?? 0) : 0;
  // After a negative scan, only a new suffix can introduce a marker.
  // Recheck two characters in case the delimiter straddles packets.
  const searchFrom = resume && cursor.noFenceAhead ? Math.max(pos, cursor.source.length - 2) : pos;
  const noFenceAhead = !openChar && !text.includes("```", searchFrom) && !text.includes("~~~", searchFrom);
  let isVisualFence = !!(resume && cursor.visual);
  let openBodyStart = isVisualFence ? pos : -1;
  if (cursor) {
    cursor.source = text;
    cursor.offset = pos;
    cursor.marker = openChar;
    cursor.length = openLen;
    cursor.visual = isVisualFence;
    cursor.noFenceAhead = noFenceAhead;
  }
  if (noFenceAhead) return cur;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : nl;
    const nextPos = nl < 0 ? text.length : nl + 1;
    const line = text.slice(pos, lineEnd);
    const trimmed = line.replace(/^[ \t]{0,3}/, "");

    if (openChar) {
      const closeRe = openChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openLen) {
        if (isVisualFence && cur >= openBodyStart && cur < nextPos) {
          return nextPos;
        }
        openChar = null;
        openLen = 0;
        isVisualFence = false;
        openBodyStart = -1;
      }
    } else {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch?.[1]) {
        const ch = openMatch[1][0] as "`" | "~";
        const info = (openMatch[2] ?? "").trim();
        if (ch === "~" || !info.includes("`")) {
          openChar = ch;
          openLen = openMatch[1].length;
          isVisualFence = VISUAL_FENCE_INFO_RE.test(info);
          openBodyStart = nextPos;
        }
      }
    }

    if (nextPos > cur && (!isVisualFence || cur < openBodyStart)) return cur;
    if (cursor && nl !== -1) {
      cursor.offset = nextPos;
      cursor.marker = openChar;
      cursor.length = openLen;
      cursor.visual = isVisualFence;
    }
    pos = nextPos;
  }

  if (openChar && isVisualFence && cur >= openBodyStart) {
    return text.length;
  }
  return cur;
}

let graphemes: Intl.Segmenter | undefined;

// Avoid showing half a flag or rebuilding an emoji as each modifier arrives.
// Most boundaries (including ordinary CJK prose) need no segmentation.
function snapGraphemeEnd(text: string, end: number): number {
  if (end >= text.length || typeof Intl.Segmenter !== "function") return end;
  if (
    text[end - 1] !== "\u200d" &&
    !/^[\p{M}\p{Emoji_Modifier}\p{Regional_Indicator}\u200d]/u.test(text.slice(end, end + 2))
  )
    return end;
  graphemes ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const segment = graphemes.segment(text).containing(end - 1);
  return segment ? segment.index + segment.segment.length : end;
}

/**
 * Snap reveal boundary to avoid splitting graphemes, short ASCII words, or stalling on
 * bare inline Markdown opener/closer delimiters (`*`, `**`, `~`, `~~`, `` ` ``) when content is buffered.
 */
export function snapWordBoundary(text: string, index: number): number {
  let safe = snapCodePointEnd(text, index);
  if (safe <= 0 || safe >= text.length) return safe;

  // Skip bare opening inline delimiters (`**`, `~~`, `` ` ``) when their content is already buffered,
  // while leaving triple-backtick code fences untouched.
  let delimSteps = 0;
  while (safe < text.length && delimSteps < 3) {
    const ch = text[safe - 1] ?? "";
    const next = text[safe] ?? "";
    if ((ch === "`" || ch === "*" || ch === "~") && (next === ch || /[^\s`*~]/.test(next))) {
      if (ch === "`" && text.slice(Math.max(0, safe - 2), safe + 2).includes("```")) break;
      safe = snapCodePointEnd(text, safe + 1);
      delimSteps++;
      continue;
    }
    break;
  }

  // If we landed mid-ASCII word and the end of that word is within 10 chars, snap forward to complete the word.
  if (safe < text.length && /[A-Za-z0-9_]/.test(text[safe - 1] ?? "") && /[A-Za-z0-9_]/.test(text[safe] ?? "")) {
    const limit = Math.min(text.length, safe + 10);
    let end = safe;
    while (end < limit && /[A-Za-z0-9_]/.test(text[end] ?? "")) end++;
    if (end < text.length && !/[A-Za-z0-9_]/.test(text[end] ?? "")) safe = end;
  }

  // Include an immediately following closing inline delimiter so formatted spans settle in one smooth step.
  if (safe < text.length) {
    const prev = text[safe - 1] ?? "";
    if (text[safe] === "`" && text[safe + 1] !== "`" && prev !== "`" && !/\s/.test(prev)) {
      safe = snapCodePointEnd(text, safe + 1);
    } else if (
      (text[safe] === "*" && text[safe + 1] === "*" && prev !== "*" && !/\s/.test(prev)) ||
      (text[safe] === "~" && text[safe + 1] === "~" && prev !== "~" && !/\s/.test(prev))
    ) {
      safe = snapCodePointEnd(text, safe + 2);
    }
  }

  return snapGraphemeEnd(text, safe);
}

/** Show the first grapheme or short word right away. Keep the opening
 * fence together so visual previews can take their existing fast path. */
function firstRevealEnd(text: string): number {
  const fence = /^ {0,3}(?:`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(text);
  if (fence) return advancePastActiveVisualFence(text, fence[0].length);
  return snapWordBoundary(text, 1);
}

const PREFIX_WINDOW = 32;

/**
 * O(1) monotonic-append check comparing length and bounded head/tail/mid windows instead of
 * allocating and scanning an O(N) prefix slice on every incoming streaming token.
 */
function isLikelyAppend(prev: string, next: string, shown: number): boolean {
  if (next === prev) return true;
  const prevLen = prev.length;
  if (next.length < prevLen) return false;
  if (prevLen === 0 || shown <= 0) return true;
  const checkLen = Math.min(prevLen, shown);
  const headEnd = Math.min(checkLen, PREFIX_WINDOW);
  if (next.slice(0, headEnd) !== prev.slice(0, headEnd)) return false;
  if (checkLen > PREFIX_WINDOW) {
    const tailStart = Math.max(headEnd, checkLen - PREFIX_WINDOW);
    if (next.slice(tailStart, checkLen) !== prev.slice(tailStart, checkLen)) return false;
    if (tailStart - headEnd > PREFIX_WINDOW) {
      const mid = checkLen >> 1;
      if (next.charCodeAt(mid) !== prev.charCodeAt(mid)) return false;
    }
  }
  return true;
}

export const STREAM_MIN_CPS = 28;
export const STREAM_MAX_CPS = 420;
const STREAM_SETTLE_MS = 140;
const EWMA_ALPHA = 0.25;
const RATE_SAMPLE_MS = 100;
const SOFT_TAIL_SECONDS = 0.16;
const DEFAULT_ARRIVAL_CPS = 72;
const VELOCITY_TAU_MS = 95;
// Keep the normal reading cadence for small deltas. For a large buffered burst,
// consume the excess over a short time window instead of queuing seconds of animation.
const BURST_CATCHUP_MS = 140;
const NORMAL_BACKLOG_CHARS = 80;
const READING_BUFFER_MS = 300;
const MAX_PACKET_GAP_MS = 1000;
// Let a foreground 120 Hz display advance on every frame, including on touch devices.
const MIN_STEP_INTERVAL_MS = 8;
const MAX_OVERSHOOT_DEBT = 2.5;

/** Updates the EWMA character arrival rate (chars/sec) from an incoming streaming delta. */
export function updateArrivalRateEwma(prevCps: number | null, deltaChars: number, deltaMs: number): number {
  if (deltaChars <= 0) return prevCps ?? DEFAULT_ARRIVAL_CPS;
  const clampedMs = Math.min(2000, Math.max(16, deltaMs));
  const sample = Math.min(STREAM_MAX_CPS, Math.max(STREAM_MIN_CPS, (deltaChars * 1000) / clampedMs));
  if (prevCps === null) return sample;
  // A cluster of short packets should not outweigh the slower interval
  // between bursts just because it had more callbacks.
  const alpha = 1 - (1 - EWMA_ALPHA) ** (clampedMs / RATE_SAMPLE_MS);
  return prevCps + (sample - prevCps) * alpha;
}

/**
 * Computes frame reveal speed (chars/sec) from EWMA arrival rate and buffered backlog:
 * - Small deltas use the normal 28–420 chars/sec reading cadence. Large bursts accelerate
 *   proportionally to the queued text, so the display keeps up with high-throughput streams.
 * - While settling after stream end: finishes draining remaining backlog within the settle window.
 */
export function computeSmoothStreamCps(opts: {
  backlog: number;
  arrivalCps: number;
  draining: boolean;
  drainRemainingMs?: number;
  deliveryGapMs?: number;
}): number {
  const { backlog, arrivalCps, draining, drainRemainingMs = 0 } = opts;
  if (backlog <= 0) return STREAM_MIN_CPS;
  if (draining) {
    if (drainRemainingMs <= 16) return Math.max(STREAM_MAX_CPS, backlog * 60);
    return Math.max(STREAM_MIN_CPS, (backlog * 1000) / drainRemainingMs);
  }
  // Ease off as the buffer empties. Spread the last few glyphs over the gap
  // between packets without waiting for a second packet to arrive.
  const fill = Math.min(1, backlog / (Math.max(STREAM_MIN_CPS, arrivalCps) * SOFT_TAIL_SECONDS));
  // On a link that batches small updates, a fixed catch-up window can
  // empty the buffer well before the next packet. Leave headroom for
  // jitter and never stretch the reveal to match a connection outage.
  const gap = opts.deliveryGapMs ?? 0;
  const bufferMs =
    gap > 0 && gap < MAX_PACKET_GAP_MS && backlog <= NORMAL_BACKLOG_CHARS
      ? Math.max(READING_BUFFER_MS, Math.min(READING_BUFFER_MS * 2, (gap * 2) / 3))
      : READING_BUFFER_MS;
  const readingCps = Math.min(
    STREAM_MAX_CPS,
    Math.max(STREAM_MIN_CPS, arrivalCps * (0.6 + 0.4 * fill), (backlog * 1000) / bufferMs),
  );
  return Math.max(readingCps, ((backlog - NORMAL_BACKLOG_CHARS) * 1000) / BURST_CATCHUP_MS);
}

/**
 * Smoothly paces newly appended streaming text across animation frames.
 * - Only newly arriving messages pace their first packet. History and resumed streams paint immediately.
 * - Adapts reveal cadence with an EWMA arrival-rate + velocity-damped pacer
 *   so CJK and English streams flow evenly without stop-start stalls or cellular burst-dumping.
 * - Uses the display cadence down to 8ms per step while visible.
 * - When `streaming` transitions from `true` to `false`, drains any remaining backlog smoothly
 *   over the settle window (reduced motion or initial history snaps immediately).
 * - Runs one stable RAF loop started on demand and cancelled only on catch-up, reset, or unmount
 *   so rapid SSE deltas never starve animation frames.
 */
export function useSmoothStreamFrame(text: string, streaming: boolean, animateInitial = false) {
  const [shownLen, setShownLen] = useState(() => (streaming && animateInitial ? firstRevealEnd(text) : text.length));
  const shownRef = useRef(shownLen);
  const targetTextRef = useRef(text);
  const committedTargetRef = useRef(text);
  const carryRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number | null>(null);
  const arrivalCpsRef = useRef<number | null>(null);
  const velocityCpsRef = useRef<number | null>(null);
  const lastArrivalTsRef = useRef<number | null>(null);
  const deliveryGapMsRef = useRef(0);
  const wasStreamingRef = useRef(streaming);
  const drainEndAtRef = useRef<number | null>(null);

  // Previously streamed Markdown stays mounted to preserve selection and
  // embeds. Only unfinished reveals need to wake up on visibility changes.
  const revealing = streaming || shownLen < text.length;
  const hidden = useStreamHidden(revealing);
  const fenceCursor = useRef<FenceCursor>({ source: "", offset: 0 });
  const wasHidden = useRef(hidden);
  const prefersReduced = usePrefersReducedMotion(revealing);
  // Resume at the latest available text, without replaying time spent in another tab.
  const reduced = prefersReduced || hidden || wasHidden.current;
  useEffect(() => {
    wasHidden.current = hidden;
  }, [hidden]);
  const isAppend = isLikelyAppend(committedTargetRef.current, text, shownRef.current);

  const streamingRef = useRef(streaming);
  const reducedRef = useRef(reduced);
  const isAppendRef = useRef(isAppend);
  targetTextRef.current = text;
  streamingRef.current = streaming;
  reducedRef.current = reduced;
  isAppendRef.current = isAppend;

  const cancelRaf = useCallback(() => {
    fenceCursor.current = { source: "", offset: 0 };
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    lastTsRef.current = null;
  }, []);

  const tick = useCallback((now: number) => {
    rafRef.current = null;
    if (reducedRef.current || !isAppendRef.current) {
      lastTsRef.current = null;
      carryRef.current = 0;
      velocityCpsRef.current = null;
      drainEndAtRef.current = null;
      return;
    }

    const target = targetTextRef.current;
    const cur = shownRef.current;
    if (cur >= target.length) {
      lastTsRef.current = null;
      carryRef.current = 0;
      drainEndAtRef.current = null;
      if (!streamingRef.current) velocityCpsRef.current = null;
      return;
    }

    const visualFastForward = advancePastActiveVisualFence(target, cur, fenceCursor.current);
    if (visualFastForward > cur) {
      lastTsRef.current = now;
      carryRef.current = 0;
      shownRef.current = visualFastForward;
      setShownLen(visualFastForward);
      if (visualFastForward < targetTextRef.current.length) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        lastTsRef.current = null;
        drainEndAtRef.current = null;
        if (!streamingRef.current) velocityCpsRef.current = null;
      }
      return;
    }

    const draining = !streamingRef.current;
    if (draining) {
      if (drainEndAtRef.current === null) {
        drainEndAtRef.current = now + STREAM_SETTLE_MS;
      }
      if (now >= drainEndAtRef.current) {
        drainEndAtRef.current = null;
        lastTsRef.current = null;
        carryRef.current = 0;
        velocityCpsRef.current = null;
        shownRef.current = target.length;
        setShownLen(target.length);
        return;
      }
    } else {
      drainEndAtRef.current = null;
    }
    if (lastTsRef.current !== null && now - lastTsRef.current < MIN_STEP_INTERVAL_MS) {
      rafRef.current = requestAnimationFrame(tick);
      return;
    }

    // A blocked main thread should not pay back several missed frames of
    // rendering work in the first frame that can paint again.
    const dt = lastTsRef.current === null ? 16 : Math.min(24, now - lastTsRef.current);
    lastTsRef.current = now;

    const backlog = target.length - cur;
    const drainRemainingMs = draining && drainEndAtRef.current !== null ? Math.max(0, drainEndAtRef.current - now) : 0;
    const targetCps = computeSmoothStreamCps({
      backlog,
      arrivalCps: arrivalCpsRef.current ?? DEFAULT_ARRIVAL_CPS,
      deliveryGapMs: deliveryGapMsRef.current,
      draining,
      drainRemainingMs,
    });
    let charsPerSec: number;
    if (draining || velocityCpsRef.current === null) {
      velocityCpsRef.current = targetCps;
      charsPerSec = targetCps;
    } else {
      const alpha = 1 - Math.exp(-dt / VELOCITY_TAU_MS);
      velocityCpsRef.current += (targetCps - velocityCpsRef.current) * alpha;
      charsPerSec = velocityCpsRef.current;
    }

    carryRef.current += (charsPerSec * dt) / 1000;
    const step = Math.floor(carryRef.current);
    if (step > 0) {
      const nextLen = snapWordBoundary(target, Math.min(target.length, cur + step));
      // Keep bounded negative debt on word-snap overshoot so short words glide at an even cadence.
      carryRef.current = Math.max(-MAX_OVERSHOOT_DEBT, carryRef.current - (nextLen - cur));
      shownRef.current = nextLen;
      setShownLen(nextLen);
    }

    if (shownRef.current < targetTextRef.current.length) {
      rafRef.current = requestAnimationFrame(tick);
    } else {
      lastTsRef.current = null;
      carryRef.current = 0;
      drainEndAtRef.current = null;
      if (!streamingRef.current) velocityCpsRef.current = null;
    }
  }, []);

  // Cancel any active RAF loop strictly on unmount (never on incoming streaming text chunks).
  useEffect(() => cancelRaf, [cancelRaf]);

  useEffect(() => {
    const prevLen = committedTargetRef.current.length;
    const wasStreaming = wasStreamingRef.current;
    committedTargetRef.current = text;
    wasStreamingRef.current = streaming;

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (streaming && isAppend && text.length > prevLen) {
      const deltaChars = text.length - prevLen;
      const deltaMs = lastArrivalTsRef.current === null ? 250 : now - lastArrivalTsRef.current;
      // If the next delivery overtook us, go back to catching up immediately.
      deliveryGapMsRef.current = shownRef.current >= prevLen && deltaChars <= NORMAL_BACKLOG_CHARS ? deltaMs : 0;
      // Catch-up speed belongs to the old backlog. Do not dump the next
      // packet in one frame after the buffer has drained.
      if (shownRef.current >= prevLen && velocityCpsRef.current !== null) {
        velocityCpsRef.current = Math.min(STREAM_MAX_CPS, velocityCpsRef.current);
      }
      arrivalCpsRef.current = updateArrivalRateEwma(arrivalCpsRef.current, deltaChars, deltaMs);
      lastArrivalTsRef.current = now;
      drainEndAtRef.current = null;
    }

    if (reduced || !isAppend || text.length < shownRef.current) {
      cancelRaf();
      carryRef.current = 0;
      drainEndAtRef.current = null;
      arrivalCpsRef.current = null;
      velocityCpsRef.current = null;
      lastArrivalTsRef.current = null;
      deliveryGapMsRef.current = 0;
      if (shownRef.current !== text.length) {
        shownRef.current = text.length;
        setShownLen(text.length);
      }
      return;
    }

    if (!streaming) {
      // Initial non-streaming history or already caught up: render immediately without replay.
      if (shownRef.current >= text.length || (!wasStreaming && drainEndAtRef.current === null)) {
        cancelRaf();
        carryRef.current = 0;
        drainEndAtRef.current = null;
        velocityCpsRef.current = null;
        if (shownRef.current !== text.length) {
          shownRef.current = text.length;
          setShownLen(text.length);
        }
        return;
      }
      // Stream just ended with buffered characters remaining. Glide to completion.
      if (drainEndAtRef.current === null) {
        drainEndAtRef.current = now + STREAM_SETTLE_MS;
      }
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(tick);
      }
      return;
    }

    if (shownRef.current >= text.length) {
      cancelRaf();
      carryRef.current = 0;
      return;
    }

    // Immediate first-token reveal: don't hold the initial glyph behind an extra rAF frame (~16.7ms).
    if (shownRef.current === 0 && text.length > 0) {
      const initialLen = firstRevealEnd(text);
      shownRef.current = initialLen;
      setShownLen(initialLen);
      if (initialLen >= text.length) {
        cancelRaf();
        carryRef.current = 0;
        return;
      }
    }

    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(tick);
    }
  }, [cancelRaf, isAppend, reduced, streaming, text, tick]);

  const settling = !streaming && !reduced && isAppend && (wasStreamingRef.current || drainEndAtRef.current !== null);
  // The Markdown renderer must also bypass block and inline fades when the
  // pacer catches up after a hidden tab, or replaces an earlier snapshot.
  const instant = reduced || !isAppend;
  const complete = instant || (!streaming && !settling) || shownLen >= text.length;
  return { text: complete ? text : text.slice(0, snapCodePointEnd(text, shownLen)), instant };
}

export function useSmoothStream(text: string, streaming: boolean): string {
  return useSmoothStreamFrame(text, streaming).text;
}
