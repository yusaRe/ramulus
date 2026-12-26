import {
  type StudioClip,
  type StudioPointingHand,
  type StudioTake,
  type StudioTimeline,
  studioBackdrop,
  studioLoupeFrame,
  studioShadow,
  studioZoomAt,
} from "@ramulus/core";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { PointerPreview, usePointerTrack, type useStudioEvents } from "./PointerPreview.tsx";
import { MediaRetry, useStudioMedia } from "./studio-media.tsx";
import { defaultCamera, type Playhead, position } from "./timeline.ts";

type Point = { x: number; y: number };
export function StudioPreview({
  workspace,
  events,
  pointingHand,
  take,
  clip,
  timeline,
  trimTime,
  clock,
  playing,
  setPlaying,
  next,
  index,
  focus,
  changeFocus,
  moveCamera,
  toggle,
}: {
  workspace: string;
  events: ReturnType<typeof useStudioEvents>;
  pointingHand: StudioPointingHand | undefined;
  take: StudioTake;
  clip: StudioClip;
  timeline: StudioTimeline;
  trimTime: number | undefined;
  clock: Playhead;
  playing: boolean;
  setPlaying: (v: boolean) => void;
  next: () => void;
  index: number;
  focus: boolean;
  changeFocus: (p: Point) => void;
  moveCamera: (p: Point) => void;
  toggle: () => void;
}) {
  const t = useT();
  const pointer = usePointerTrack(clip.cursorHidden ? undefined : events?.events, take, clip, timeline, index);
  const screen = useStudioMedia(workspace, take.screen);
  const camera = useStudioMedia(workspace, clip.camera?.layout === "hidden" ? undefined : take.camera);
  const mic = useStudioMedia(workspace, take.mic);
  const system = useStudioMedia(workspace, take.system);
  const wallpaper = useStudioMedia(workspace, timeline.wallpaper);
  const video = useRef<HTMLVideoElement>(null);
  const lens = useRef<HTMLCanvasElement>(null);
  const tracks = useRef<HTMLDivElement>(null);
  // A failed ticket must not leave the transport in a phantom playing state.
  useEffect(() => {
    if (screen?.error && playing) setPlaying(false);
  }, [screen?.error, playing, setPlaying]);
  const cam: NonNullable<StudioClip["camera"]> = clip.camera ?? defaultCamera;
  // Edits use an exclusive out point. Show the last kept frame when the playhead sits on that edge.
  const readFrame = useCallback(
    () => Math.max(clip.startMs, Math.min(trimTime ?? clock.read(clip), clip.endMs - 1)),
    [clip, clock, trimTime],
  );
  // Static video and picture-in-picture are composited by the browser. Do
  // not repaint those trees for a timecode change. Scrubbing stays exact.
  const animated = !!clip.zoom || !!pointer?.sample;
  const frame = useSyncExternalStore(clock.subscribe, () => (playing && !animated ? clip.startMs : readFrame()));
  const outputFrame = Math.floor(((frame - clip.startMs) * timeline.fps) / (1000 * clip.rate));
  const zoom = studioZoomAt(
    clip,
    (outputFrame * 1000) / timeline.fps,
    timeline.motion,
    timeline.clips[index - 1],
    timeline.clips[index + 1],
  );
  const split = cam.layout === "split" && !!take.camera,
    full = cam.layout === "fullscreen";
  const aspect =
    timeline.aspect === "source"
      ? take.width / take.height
      : timeline.aspect === "16:9"
        ? 16 / 9
        : timeline.aspect === "9:16"
          ? 9 / 16
          : 1;
  const portrait = aspect < 1;
  const offset = take.cameraOffsetMs ?? 0;
  const [cameraEnd, setCameraEnd] = useState(Infinity);
  const cameraVisible = useSyncExternalStore(clock.subscribe, () => {
    const ms = readFrame();
    return ms >= offset && ms < cameraEnd + offset;
  });
  const maxW = split && !portrait ? 0.66 : 1,
    maxH = split && portrait ? 0.66 : 1;
  const inset = 1 - (timeline.padding ?? 0.05) * 2;
  const contentAspect = take.width / take.height;
  const sw = Math.min(maxW, (maxH * contentAspect) / aspect) * inset;
  const sh = (sw * aspect) / contentAspect;
  const outputWidth = timeline.aspect === "source" ? take.width : timeline.aspect === "16:9" ? 1920 : 1080;
  const w = Math.min(cam.size, 0.92 * Math.min(1, 1 / aspect)) * (1 - (1 - (cam.zoomFactor ?? 0.67)) * zoom.progress);
  const h = w * aspect;
  const margin = 0.025 * Math.min(1, 1 / aspect);
  const dragging = useRef<{ x: number; y: number; pointer: number; start: Point } | null>(null);
  const [drag, setDrag] = useState<Point>();
  const movable = !split && !full && !clip.locked;
  const xy = drag ?? cam;
  const onDrag = (e: PointerEvent<HTMLVideoElement>) => {
    if (dragging.current?.pointer !== e.pointerId || !tracks.current) return;
    const { start } = dragging.current;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 3) return;
    const rect = tracks.current.getBoundingClientRect();
    const p = position(e.clientX - dragging.current.x, e.clientY - dragging.current.y, rect);
    const snap = (v: number, pixels: number) => {
      const nearest = Math.round(v * 2) / 2;
      return Math.min(1, Math.max(0, Math.abs(v - nearest) * pixels <= 6 ? nearest : v));
    };
    const dx = Math.max(0.01, 1 - w - 2 * margin);
    const dy = Math.max(0.01, 1 - h - 2 * margin * aspect);
    return {
      x: snap((p.x - margin) / dx, dx * rect.width),
      y: snap((p.y - margin * aspect) / dy, dy * rect.height),
    };
  };
  const loupe =
    clip.zoom?.style === "loupe" && clip.zoom.scale > 1 && zoom.progress > 0
      ? studioLoupeFrame(take.width, take.height, zoom, clip.zoom.scale)
      : undefined;
  const paint = useCallback(
    (source: HTMLVideoElement) => {
      const canvas = lens.current;
      if (!canvas || source.readyState < 2) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      if (!loupe) return;
      const { x: sx, y: sy, size } = loupe.crop;
      if (size < 1) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      // Preview media can be a lower resolution than the take. Use the
      // same original-pixel view box for the lens, masks and pointer.
      const dx = source.videoWidth / take.width,
        dy = source.videoHeight / take.height;
      ctx.drawImage(source, sx * dx, sy * dy, size * dx, size * dy, 0, 0, canvas.width, canvas.height);
      // The magnifier uses original video pixels. Redact covered pixels in the lens as well.
      for (const mask of clip.masks ?? []) {
        const x = ((mask.x * take.width - sx) / size) * canvas.width;
        const y = ((mask.y * take.height - sy) / size) * canvas.height;
        const width = ((mask.width * take.width) / size) * canvas.width;
        const height = ((mask.height * take.height) / size) * canvas.height;
        if (mask.kind === "cover") {
          ctx.fillStyle = "black";
          ctx.fillRect(Math.floor(x), Math.floor(y), Math.ceil(width) + 1, Math.ceil(height) + 1);
        } else {
          ctx.strokeStyle = "gold";
          ctx.lineWidth = 4;
          ctx.strokeRect(x, y, width, height);
        }
      }
    },
    [clip.masks, loupe, take.width, take.height],
  );
  useLayoutEffect(() => {
    if (video.current && loupe) paint(video.current);
  }, [paint, loupe]);
  const face = useRef<HTMLVideoElement>(null);
  const microphone = useRef<HTMLAudioElement>(null);
  const systemAudio = useRef<HTMLAudioElement>(null);
  const buffering = useRef(false);
  const auxiliary = useRef({ camera, mic, system });
  auxiliary.current = { camera, mic, system };
  const sync = useCallback(
    (source: HTMLVideoElement) => {
      const seconds = source.currentTime;
      const hold = source.paused || source.seeking || buffering.current;
      for (const el of [face.current, microphone.current, systemAudio.current]) {
        if (!el) continue;
        const at = seconds - (el === face.current ? offset / 1000 : 0);
        if (at < 0 || at >= el.duration) {
          el.pause();
          continue;
        }
        const runningCamera = el === face.current && !hold && !el.paused;
        // A seek can take longer than the sync interval on a busy decoder.
        // Let it finish and gently correct small drift on the silent video.
        if (runningCamera && el.seeking) continue;
        const drift = at - el.currentTime;
        let rate = source.playbackRate;
        if (runningCamera) {
          // Use real elapsed seconds for slow motion, with the same upper
          // bound on source drift at normal and accelerated rates.
          const error = Math.abs(drift) / Math.min(1, rate);
          if (error > 0.16) el.currentTime = at;
          else if (error > 0.04) rate = Math.min(16, Math.max(0.25, rate * (drift > 0 ? 1.05 : 0.95)));
        } else if (Math.abs(drift) > (hold ? 0.0005 : 0.08)) el.currentTime = at;
        if (el.playbackRate !== rate) el.playbackRate = rate;
        if (hold) {
          el.pause();
          continue;
        }
        if (el.paused) {
          const { camera, mic, system } = auxiliary.current;
          const track = el === face.current ? camera : el === microphone.current ? mic : system;
          void el.play().catch((e) => {
            if (e?.name !== "AbortError") track?.fail?.();
          });
        }
      }
    },
    [offset],
  );
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    const el = video.current;
    if (!el || !screen?.url) return;
    if (!playing) {
      el.pause();
      if (Math.abs(el.currentTime * 1000 - frame) > 0.5) el.currentTime = frame / 1000;
      sync(el);
    }
  }, [frame, playing, screen?.url, sync]);
  const syncAuxiliary = () => {
    if (video.current && screen?.url) sync(video.current);
  };
  const continuation = useRef<StudioClip | undefined>(undefined);
  useEffect(() => {
    const el = video.current;
    if (!el || !screen?.url || !playing) return;
    let live = true;
    buffering.current = false;
    el.playbackRate = clip.rate;
    const uninterrupted = continuation.current === clip;
    continuation.current = undefined;
    const start = readFrame() / 1000;
    if (!uninterrupted && Math.abs(el.currentTime - start) > 0.001) el.currentTime = start;
    let raf = 0,
      lastSync = 0,
      lastFrame = -1,
      beforeCamera = el.currentTime * 1000 < offset;
    const advance = () => {
      if (!live) return;
      live = false;
      // A split alone must not restart the decoder or cause a gap in the narration.
      const following = timeline.clips[index + 1];
      if (!el.ended && following?.take === clip.take && following.startMs === clip.endMs)
        continuation.current = following;
      else {
        el.pause();
        sync(el);
      }
      nextRef.current();
    };
    const tick = (now: number) => {
      if (!live || !playing) return;
      const ms = el.currentTime * 1000;
      if (ms >= clip.endMs || el.ended) {
        advance();
        return;
      }
      // Check seams even when a static screen supplies no new decoded frame.
      // Quantize effects on the output clock so a 120 Hz panel doesn't build
      // the same edit multiple times, even with retimed footage.
      const outputFrame = Math.floor(((ms - clip.startMs) * timeline.fps) / (1000 * clip.rate));
      if (!el.seeking && outputFrame >= 0 && outputFrame !== lastFrame) {
        lastFrame = outputFrame;
        clock.seek(ms);
      }
      if (now - lastSync >= 80 || (beforeCamera && ms >= offset)) {
        beforeCamera = ms < offset;
        sync(el);
        lastSync = now;
      }
      raf = requestAnimationFrame(tick);
    };
    el.addEventListener("ended", advance);
    if (uninterrupted && !el.paused) {
      sync(el);
      raf = requestAnimationFrame(tick);
    } else {
      void el
        .play()
        .then(() => {
          if (live) raf = requestAnimationFrame(tick);
        })
        .catch((err) => {
          if (live && err?.name !== "AbortError") {
            // A denied playback gesture leaves the existing ticket and decoded frame usable.
            if (err?.name !== "NotAllowedError") screen.fail?.();
            setPlaying(false);
          }
        });
    }
    return () => {
      live = false;
      el.removeEventListener("ended", advance);
      if (raf) cancelAnimationFrame(raf);
      if (!continuation.current) {
        el.pause();
        sync(el);
      }
    };
  }, [clip, screen?.url, screen?.fail, playing, setPlaying, sync, clock, readFrame, timeline, index, offset]);
  const pointerProps =
    pointer?.track && pointer.sample && screen?.url
      ? {
          track: pointer.track,
          pointingHand,
          sample: pointer.sample,
          take,
          clip,
          timeline,
          time: frame,
          screenWidth: outputWidth * sw,
          zoom: loupe ? 1 : zoom.scale,
        }
      : undefined;
  const failed = [screen, camera, mic, system, wallpaper, clip.cursorHidden ? undefined : events].find(
    (media) => media?.error,
  );
  const f = focus && clip.zoom && !playing && !clip.locked;
  return (
    <div className="vse-viewport" data-unavailable={!screen?.url}>
      <div
        ref={tracks}
        className="vse-output"
        style={{ aspectRatio: aspect, width: `min(100cqw, ${100 * aspect}cqh)`, background: studioBackdrop(timeline) }}
      >
        {wallpaper?.url ? (
          <img
            alt=""
            src={wallpaper.url}
            onError={wallpaper.fail}
            className="vse-wallpaper"
            data-blurred={!!timeline.wallpaperBlur}
            style={{ filter: `blur(${((timeline.wallpaperBlur ?? 0) * 100) / outputWidth}cqw)` }}
          />
        ) : null}
        <div
          className="vse-cutout"
          style={{
            left: `${(maxW - sw) * 50}%`,
            top: `${(maxH - sh) * 50}%`,
            width: `${sw * 100}%`,
            height: `${sh * 100}%`,
            borderRadius: `${((timeline.radius ?? 22) * 100) / outputWidth}cqw`,
            boxShadow: studioShadow(timeline),
          }}
        >
          <div
            className="vse-source"
            style={{
              transform: loupe ? "none" : `scale(${zoom.scale})`,
              transformOrigin: `${zoom.x * 100}% ${zoom.y * 100}%`,
            }}
          >
            <video
              ref={video}
              src={screen?.url}
              playsInline
              muted={!take.hasAudio || !!clip.muted || !!take.mic}
              onPlaying={(e) => {
                buffering.current = false;
                sync(e.currentTarget);
              }}
              onWaiting={(e) => {
                buffering.current = true;
                sync(e.currentTarget);
              }}
              onSeeking={(e) => sync(e.currentTarget)}
              onPause={(e) => sync(e.currentTarget)}
              onLoadedData={(e) => paint(e.currentTarget)}
              onSeeked={(e) => paint(e.currentTarget)}
              onError={() => {
                screen?.fail?.();
                setPlaying(false);
              }}
            >
              <track kind="captions" />
            </video>
            {pointerProps ? <PointerPreview {...pointerProps} /> : null}
            {clip.masks?.map((mask) => (
              <span
                key={JSON.stringify(mask)}
                className={`vse-mask ${mask.kind}`}
                style={{
                  left: `${mask.x * 100}%`,
                  top: `${mask.y * 100}%`,
                  width: `${mask.width * 100}%`,
                  height: `${mask.height * 100}%`,
                }}
              />
            ))}
          </div>
          {loupe ? (
            <div
              className="vse-lens"
              style={{
                left: `${loupe.x * 100}%`,
                top: `${loupe.y * 100}%`,
                width: `${loupe.width * 100}%`,
                transform: `translate(-50%,-50%) scale(${0.6 + 0.4 * zoom.progress})`,
              }}
            >
              <canvas ref={lens} width={420} height={420} />
              {pointerProps ? <PointerPreview {...pointerProps} lens={loupe.crop} /> : null}
            </div>
          ) : null}
          <button
            type="button"
            className="vse-hit"
            data-focus={!!f}
            aria-label={f ? t("studio.edit.focus") : t(playing ? "studio.pause" : "studio.play")}
            onClick={(e) => {
              if (f && e.detail) {
                const p = position(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect());
                changeFocus(p);
              } else toggle();
            }}
          >
            {f ? (
              <span className="vse-target" style={{ left: `${zoom.x * 100}%`, top: `${zoom.y * 100}%` }}>
                <Icon name="target" />
              </span>
            ) : null}
          </button>
        </div>
        {camera?.url && cam.layout !== "hidden" ? (
          <video
            ref={face}
            data-camera=""
            muted
            playsInline
            src={camera.url}
            onError={camera.fail}
            className="vse-camera"
            data-movable={movable}
            data-dragging={!!drag}
            style={{
              visibility: cameraVisible ? "visible" : "hidden",
              left: full ? 0 : split ? (portrait ? 0 : "66%") : `${100 * (margin + xy.x * (1 - w - 2 * margin))}%`,
              top: full
                ? 0
                : split
                  ? portrait
                    ? "66%"
                    : 0
                  : `${100 * (margin * aspect + xy.y * (1 - h - 2 * margin * aspect))}%`,
              width: full ? "100%" : split ? (portrait ? "100%" : "34%") : `${w * 100}%`,
              height: full ? "100%" : split ? (portrait ? "34%" : "100%") : `${h * 100}%`,
              borderRadius: full || split ? 0 : cam.round ? "var(--radius-round)" : "var(--radius-control)",
              transform: cam.mirror ? "scaleX(-1)" : undefined,
            }}
            onLoadedMetadata={(e) => {
              e.currentTarget.currentTime = Math.max(0, (readFrame() - offset) / 1000);
              setCameraEnd(e.currentTarget.duration * 1000);
              syncAuxiliary();
            }}
            onPointerDown={(e) => {
              if (!movable || !e.isPrimary || e.button !== 0) return;
              setPlaying(false);
              const r = e.currentTarget.getBoundingClientRect();
              dragging.current = {
                x: e.clientX - r.left,
                y: e.clientY - r.top,
                pointer: e.pointerId,
                start: { x: e.clientX, y: e.clientY },
              };
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={(e) => {
              if (dragging.current?.pointer === e.pointerId) setDrag(onDrag(e));
            }}
            onPointerUp={(e) => {
              if (dragging.current?.pointer !== e.pointerId) return;
              const p = onDrag(e);
              if (p && (p.x !== cam.x || p.y !== cam.y)) moveCamera(p);
              setDrag(undefined);
              dragging.current = null;
            }}
            onLostPointerCapture={() => {
              setDrag(undefined);
              dragging.current = null;
            }}
          >
            <track kind="captions" />
          </video>
        ) : null}
        {drag?.x === 0.5 ? <i className="vse-center-x" aria-hidden="true" /> : null}
        {drag?.y === 0.5 ? <i className="vse-center-y" aria-hidden="true" /> : null}
        {mic?.url ? (
          <audio ref={microphone} muted={clip.muted} src={mic.url} onError={mic.fail} onLoadedMetadata={syncAuxiliary}>
            <track kind="captions" />
          </audio>
        ) : null}
        {system?.url ? (
          <audio
            ref={systemAudio}
            muted={clip.muted}
            src={system.url}
            onError={system.fail}
            onLoadedMetadata={syncAuxiliary}
          >
            <track kind="captions" />
          </audio>
        ) : null}
        {timeline.subtitles !== false && clip.caption ? (
          <span
            className="vse-caption"
            data-top={
              !!take.camera && cam.layout !== "hidden" && !full && cam.y > 0.5 && !(clip.zoom && clip.zoom.y < 0.25)
            }
          >
            {clip.caption}
          </span>
        ) : null}
      </div>
      {failed ? (
        <MediaRetry
          media={failed}
          label={t(
            failed === screen
              ? "studio.screen"
              : failed === camera
                ? "studio.camera"
                : failed === mic
                  ? "studio.mic"
                  : failed === system
                    ? "studio.system"
                    : failed === events
                      ? "studio.edit.pointer"
                      : "studio.background",
          )}
        />
      ) : !screen ? (
        <small className="vse-loading">
          <SurfacePending variant="inline" />
        </small>
      ) : null}
    </div>
  );
}
