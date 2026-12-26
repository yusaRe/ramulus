import {
  type StudioClip,
  type StudioPointingHand,
  type StudioProject,
  type StudioRequest,
  StudioTimeline,
  studioTimelineValid,
} from "@ramulus/core";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";

import { EditorInspector, icons, type Panel, usePanelNames } from "./EditorInspector.tsx";
import { EditorTimebar, type TrimPreview } from "./EditorTimebar.tsx";
import { SplitIcon, StepIcon, Tool } from "./EditorTools.tsx";
import "./editor.css";

import { useStudioEvents } from "./PointerPreview.tsx";
import { StudioPreview } from "./StudioPreview.tsx";
import { Download, MediaRetry, useStudioMedia } from "./studio-media.tsx";
import {
  createPlayhead,
  defaultCamera,
  duration,
  edit,
  historyOf,
  locate,
  type Playhead,
  segments,
  splitClip,
  timecode,
} from "./timeline.ts";

function PlaybackTime({ clock, read }: { clock: Playhead; read: () => number }) {
  const locale = useLocale();
  const ms = useSyncExternalStore(clock.subscribe, read);
  return <time>{timecode(ms, locale)}</time>;
}

type EditorProps = {
  fps120?: boolean;
  pointerEditing?: boolean;
  pointingHand?: StudioPointingHand | undefined;
  heading?: ReactNode;
  notices?: ReactNode;
  localWallpapers?: Map<string, File[]>;
  project: StudioProject;
  suspended?: boolean;
  workspace: string;
  busy: boolean;
  picker: ReactNode;
  agentId: string | undefined;
  onRequest: (input: StudioRequest) => Promise<void>;
};

function Output({ workspace, project, suspended }: { workspace: string; project: StudioProject; suspended: boolean }) {
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (suspended) player.current?.pause();
  }, [suspended]);
  const t = useT();
  const { outputs } = project;
  const result = useStudioMedia(workspace, outputs?.preview ?? outputs?.master);
  if (!outputs) return null;
  return (
    <div className="vse-finished">
      {result?.url ? (
        outputs.preview || !outputs.master.endsWith(".gif") ? (
          <video ref={player} controls playsInline className="vs-master" src={result.url} onError={result.fail}>
            <track kind="captions" />
          </video>
        ) : (
          <img alt={project.title} className="vs-master" src={result.url} onError={result.fail} />
        )
      ) : null}
      {result?.error ? <MediaRetry media={result} /> : !result ? <SurfacePending variant="inline" /> : null}
      <div className="vs-row">
        {(["master", "preview", "subtitles", "cover", "report"] as const).map((key) => {
          const path = outputs[key];
          return path ? <Download key={key} workspace={workspace} path={path} label={t(`studio.${key}`)} /> : null;
        })}
      </div>
    </div>
  );
}

// New revisions can arrive behind the Workbench. Wait for the first reveal
// before opening streams, but keep an existing editor mounted across minimizes.
export function StudioEditor(props: EditorProps) {
  const [deferred, setDeferred] = useState(!!props.suspended);
  useEffect(() => {
    if (!props.suspended) setDeferred(false);
  }, [props.suspended]);
  if (deferred && props.suspended) return null;
  return <EditorBody {...props} previewFirst={deferred} />;
}

// The media clock changes every frame. Keep the inspector (including
// thumbnails, transcript and mask controls) independent of it.
const Inspector = memo(EditorInspector);
const drafts = new WeakMap<object, Map<string, StudioTimeline>>();
function EditorBody({
  project: p,
  fps120 = false,
  pointerEditing = false,
  pointingHand,
  heading,
  notices,
  suspended = false,
  workspace,
  busy,
  picker,
  agentId,
  onRequest,
  localWallpapers,
  previewFirst,
}: EditorProps & { previewFirst: boolean }) {
  const t = useT();
  const locale = useLocale();
  const { host } = useShell();
  const key = [workspace, p.id, p.version].join("/");
  const [state, dispatch] = useReducer(edit, drafts.get(host)?.get(key) ?? p.timeline, historyOf);
  const timeline = state.present;
  const [selected, select] = useState(0);
  const [clock] = useState(createPlayhead);
  const [preview, setPreview] = useState<TrimPreview>();
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (suspended) setPlaying(false);
  }, [suspended]);
  const [instructions, setInstructions] = useState("");
  const [showEditor, setShowEditor] = useState(!previewFirst || !p.outputs || timeline !== p.timeline);
  const [json, setJson] = useState<string>();
  const [invalidJson, setInvalidJson] = useState(false);
  const [revision, setRevision] = useState(p.version);

  const [restoring, restore] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const alive = useRef(true);
  const { clips } = timeline;
  const { spans, total } = useMemo(() => segments(clips), [clips]);
  const i = Math.min(selected, clips.length - 1);
  const clip = clips[i];
  const trimming = clip && preview?.original === clip ? preview : undefined;
  const take = useMemo(() => p.takes.find((a) => a.id === clip?.take), [p.takes, clip?.take]);
  const events = useStudioEvents(workspace, showEditor ? take?.events : undefined);
  const cam: NonNullable<StudioClip["camera"]> = clip?.camera ?? defaultCamera;
  const time = useCallback(() => (clip ? clock.read(clip) : 0), [clock, clip]);

  const draft = timeline !== p.timeline;
  const slider = useRef<{ input: EventTarget; start: StudioTimeline } | null>(null);
  const adjusting = useRef(false);
  const endAdjustment = () => {
    slider.current = null;
    adjusting.current = false;
  };
  useEffect(() => {
    const cache = drafts.get(host) ?? new Map<string, StudioTimeline>();
    cache.delete(key);
    if (timeline !== p.timeline) cache.set(key, timeline);
    if (cache.size > 8) cache.delete(cache.keys().next().value ?? "");
    drafts.set(host, cache);
  }, [timeline, p.timeline, host, key]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const change = useCallback(
    (patch: Partial<StudioTimeline>) => {
      setPlaying(false);
      const next = { ...timeline, ...patch };
      dispatch(adjusting.current && slider.current ? { start: slider.current.start, adjusted: next } : next);
      adjusting.current = false;
    },
    [timeline],
  );
  const replace = useCallback(
    (patch: Partial<StudioClip>) => {
      if (clip) change({ clips: clips.with(i, { ...clip, ...patch }) });
    },
    [clip, change, clips, i],
  );
  const camera = (patch: Partial<typeof cam>) => replace({ camera: { ...cam, ...patch } });
  const jump = useCallback(
    (index: number, ms?: number) => {
      select(index);
      clock.seek(ms ?? clips[index]?.startMs ?? 0);
    },
    [clips, clock],
  );
  const inspectAt = useCallback(
    (index: number, ms?: number) => {
      setPlaying(false);
      jump(index, ms);
    },
    [jump],
  );
  const render = (action: "save" | "render") => {
    setPlaying(false);
    void onRequest({ action, id: p.id, version: p.version, timeline });
  };
  const triggerAnalysis = useCallback(() => {
    setPlaying(false);
    void onRequest({
      action: "analyze",
      id: p.id,
      ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
      ...(agentId ? { agentId } : {}),
    });
  }, [agentId, instructions, onRequest, p.id]);
  const [panel, setPanel] = useState<Panel>("frame");
  const rawTimeline = useMemo(() => (panel === "options" ? JSON.stringify(timeline, null, 2) : ""), [panel, timeline]);
  const [collapsed, setCollapsed] = useState(false);
  const [wide, setWide] = useState(false);
  const [panEnd, setPanEnd] = useState(false);
  const [localWalls, setWalls] = useState<File[]>(() => localWallpapers?.get(p.id) ?? []);
  const setLocalWalls = useCallback(
    (files: File[]) => {
      if (files.length) localWallpapers?.set(p.id, files);
      else localWallpapers?.delete(p.id);
      setWalls(files);
    },
    [localWallpapers, p.id],
  );
  const [wallInput, setWallInput] = useState(timeline.wallpaper ?? "");
  const inspector = useRef<HTMLElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const labels = usePanelNames();
  const canRender = useMemo(() => studioTimelineValid(timeline, p.takes), [timeline, p.takes]);
  const blocked = busy || restoring;
  const at = () => (spans[i]?.start ?? 0) + (clip ? (time() - clip.startMs) / clip.rate : 0);
  const canSplit = useSyncExternalStore(
    clock.subscribe,
    () =>
      !!clip &&
      !clip.locked &&
      time() - clip.startMs >= Math.max(1, (1000 / timeline.fps) * clip.rate) &&
      clip.endMs - time() >= Math.max(1, (1000 / timeline.fps) * clip.rate) &&
      clips.length < 2000,
  );
  const open = useCallback(
    (target: Panel) => {
      setShowEditor(true);
      setCollapsed(false);
      if (panel === target && !collapsed) return;
      setPanel(target);
      setPanEnd(false);
      if (inspector.current) inspector.current.scrollTop = 0;
    },
    [collapsed, panel],
  );
  const show = (target: Panel) => {
    if (showEditor && !collapsed && panel === target) setCollapsed(true);
    else open(target);
  };
  const play = () => {
    if (!clip || !take || !showEditor) return;
    if (!playing && time() >= clip.endMs) jump(i + 1 === clips.length ? 0 : i + 1);
    setPlaying(!playing);
  };
  const scrub = (ms: number) => {
    const next = locate(spans, ms);
    setPlaying(false);
    if (next) jump(next.index, next.ms);
  };
  const split = () => {
    if (!canSplit) return;
    const source = Math.round(time());
    change({ clips: splitClip(clips, i, source, newId("clip")) });
    jump(i + 1, source);
  };
  const lane = panel === "zoom" || panel === "caption" || panel === "camera" ? panel : "clip";
  const canRemove =
    !!clip &&
    !clip.locked &&
    (lane === "zoom"
      ? !!clip.zoom
      : lane === "caption"
        ? !!clip.caption
        : lane === "camera"
          ? !!take?.camera && cam.layout !== "hidden"
          : clips.length > 1);
  const remove = () => {
    if (!canRemove) return;
    if (lane === "zoom") return replace({ zoom: undefined });
    if (lane === "caption") return replace({ caption: undefined });
    if (lane === "camera") return camera({ layout: "hidden" });
    change({ clips: clips.toSpliced(i, 1) });
    jump(Math.min(i, clips.length - 2));
  };
  const toggleLock = () => {
    if (clip) replace({ locked: !clip.locked });
  };
  const history = (dir: "undo" | "redo") => {
    setPlaying(false);
    dispatch(dir);
  };
  const addZoom = useCallback(
    (index: number, sourceTime?: number) => {
      const c = clips[index];
      if (!c || c.locked) return;
      const length = duration(c);
      const now =
        sourceTime !== undefined ? Math.min(length, Math.max(0, (sourceTime - c.startMs) / c.rate)) : length * 0.5;
      const startMs = Math.max(0, Math.min(length - 1500, now - 450));
      const endMs = Math.min(length, Math.max(startMs + 1500, now + 1800));
      const z = c.zoom ?? {
        scale: 1.5,
        x: 0.5,
        y: 0.5,
        ...(sourceTime !== undefined && length > 2500 ? { startMs, endMs } : {}),
      };
      if (!c.zoom) change({ clips: clips.with(index, { ...c, zoom: z }) });
      setPlaying(false);
      jump(index, c.startMs + ((z.startMs ?? 0) + (z.endMs ?? length)) * 0.5 * c.rate);
      open("zoom");
    },
    [clips, change, jump, open],
  );
  const zoomAtPlayhead = useCallback(() => addZoom(i, time()), [addZoom, i, time]);
  const command = useRef<(e: KeyboardEvent) => void>(() => {});
  command.current = (e) => {
    if (e.isComposing || e.defaultPrevented || e.altKey || blocked || trimming) return;
    const target = e.target;
    if (
      target instanceof Element &&
      target.closest("input:not(.vse-scrubber), textarea, select, [contenteditable=true]")
    )
      return;
    if (e.key === "Escape" && wide) {
      e.preventDefault();
      e.stopPropagation();
      setWide(false);
      return;
    }
    if (!showEditor || !clip || !take) return;
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === "z") history(e.shiftKey ? "redo" : "undo");
      else if (e.key.toLowerCase() === "b") split();
      else if (e.key.toLowerCase() === "s" && draft && canRender) render("save");
      else return;
    } else if (
      (e.key === "Delete" || e.key === "Backspace") &&
      target instanceof Element &&
      target.closest(".vse-surface")
    ) {
      if (!e.repeat) remove();
    } else if (e.key === " " && !(target instanceof Element && target.closest("button,summary"))) {
      if (!e.repeat) play();
    } else if (e.key === "Home" || e.key === "End") scrub(e.key === "Home" ? 0 : total);
    else if (e.key === "ArrowRight" || e.key === "ArrowLeft")
      scrub(at() + (e.key === "ArrowRight" ? 1 : -1) * (e.shiftKey ? 1000 : 1000 / timeline.fps));
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      const scope = root.current?.closest(".dlg") ?? root.current;
      if (
        scope &&
        !scope.closest("[hidden]") &&
        (scope.contains(e.target as Node) || (e.target === document.body && !scope.closest(".vs-layer")))
      )
        command.current(e);
    };
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);
  useEffect(() => {
    if (!root.current || !globalThis.ResizeObserver) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width < 720 && (entries[0]?.contentRect.height ?? 0) < 660) setCollapsed(true);
    });
    ro.observe(root.current);
    return () => ro.disconnect();
  }, []);
  const controls: Panel[] = [
    "frame",
    "clip",
    "zoom",
    ...(take?.camera ? ["camera" as const] : []),
    "caption",
    "audio",
    ...(take?.events ? ["cursor" as const] : []),
    "mask",
  ];
  const choose = (target: Panel) => (
    <Tool
      key={target}
      label={labels[target]}
      active={!collapsed && panel === target}
      icon={icons[target]}
      onClick={() => show(target)}
    />
  );
  return (
    <div className="vse" ref={root}>
      <div className="vse-grid" data-clean={wide} data-collapsed={collapsed} data-mode={showEditor ? "edit" : "output"}>
        <div className="vse-header">
          <div className="vse-command" data-draft={draft}>
            {heading}
            <div className="vse-top">
              {showEditor ? (
                <div className="vse-toolset">
                  <Tool
                    label={t("common.undo")}
                    icon="undo"
                    disabled={blocked || !state.past.length}
                    onClick={() => history("undo")}
                  />
                  <Tool
                    label={t("studio.redo")}
                    icon="redo"
                    disabled={blocked || !state.future.length}
                    onClick={() => history("redo")}
                  />
                  <Tool
                    label={labels.options}
                    icon="history"
                    active={!collapsed && panel === "options"}
                    onClick={() => show("options")}
                  />
                </div>
              ) : null}
              {p.outputs ? (
                <button
                  className="btn sm vse-switch-view"
                  type="button"
                  title={t(showEditor ? "studio.preview" : "studio.fine")}
                  aria-label={t(showEditor ? "studio.preview" : "studio.fine")}
                  onClick={() => {
                    setPlaying(false);
                    setShowEditor(!showEditor);
                  }}
                >
                  <Icon name={showEditor ? "read" : "sliders"} cls="sm" />
                  <span>{t(showEditor ? "studio.preview" : "studio.fine")}</span>
                </button>
              ) : null}
              {showEditor ? (
                <label className="vse-aspect">
                  <select
                    className="input"
                    value={timeline.aspect}
                    aria-label={t("studio.aspect")}
                    disabled={blocked}
                    onChange={(e) => change({ aspect: e.target.value as StudioTimeline["aspect"] })}
                  >
                    {(["source", "16:9", "9:16", "1:1"] as const).map((a) => (
                      <option key={a} value={a}>
                        {a === "source" ? t("studio.source") : a}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <div className="vse-spacer" />
              {draft ? <small className="vse-unsaved">{t("studio.unsaved")}</small> : null}
              <button
                type="button"
                className="btn sm vse-agent"
                aria-label={labels.agent}
                title={labels.agent}
                onClick={() => show("agent")}
                aria-pressed={showEditor && !collapsed && panel === "agent"}
              >
                <Icon name="sparkles" cls="sm" />
                <span>{labels.agent}</span>
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={blocked || !canRender || !draft}
                onClick={() => render("save")}
              >
                {t("common.save")}
              </button>
              <div className="vse-export">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={blocked || !canRender}
                  onClick={() => render("render")}
                >
                  <Icon name="up" cls="sm" />
                  {t("studio.render")}
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => show("export")}
                  aria-label={labels.export}
                  title={labels.export}
                >
                  <Icon name="down" cls="sm" />
                </button>
              </div>
            </div>
          </div>
          {notices}
        </div>
        {!showEditor && p.outputs ? (
          <Output workspace={workspace} project={p} suspended={suspended} />
        ) : clip && take ? (
          <>
            <div className="vse-work">
              <div className="vse-tools">
                <Tool
                  label={t("studio.edit.addZoom")}
                  icon="zoom"
                  disabled={blocked || clip.locked}
                  onClick={zoomAtPlayhead}
                />
                <Tool label={t("studio.splitAt")} disabled={blocked || !canSplit} onClick={split}>
                  <SplitIcon />
                </Tool>
                <Tool
                  label={t(clip.locked ? "studio.edit.unlock" : "studio.lock")}
                  icon={clip.locked ? "lock" : "unlock"}
                  disabled={blocked}
                  active={!!clip.locked}
                  onClick={toggleLock}
                />
                <Tool
                  label={`${t("common.delete")} · ${labels[lane]}`}
                  icon="trash"
                  disabled={blocked || !canRemove}
                  onClick={remove}
                />
              </div>
              <div className="vse-player">
                <StudioPreview
                  pointingHand={pointingHand}
                  events={events}
                  workspace={workspace}
                  take={take}
                  clip={trimming?.clip ?? clip}
                  timeline={timeline}
                  clock={clock}
                  trimTime={trimming?.time}
                  index={i}
                  playing={playing}
                  setPlaying={setPlaying}
                  toggle={play}
                  focus={!collapsed && panel === "zoom" && !wide && !blocked && !trimming}
                  changeFocus={({ x, y }) => {
                    if (clip.zoom && !blocked)
                      replace({ zoom: { ...clip.zoom, ...(panEnd ? { toX: x, toY: y } : { x, y }) } });
                  }}
                  moveCamera={({ x, y }) => {
                    if (!blocked && !clip.locked) {
                      camera({ x, y });
                      open("camera");
                    }
                  }}
                  next={() => {
                    if (i + 1 === clips.length) {
                      setPlaying(false);
                      jump(0);
                    } else jump(i + 1);
                  }}
                />
                <div className="vse-transport">
                  <PlaybackTime
                    clock={clock}
                    read={
                      trimming
                        ? () => (spans[i]?.start ?? 0) + (trimming.time - trimming.clip.startMs) / trimming.clip.rate
                        : at
                    }
                  />
                  <Tool
                    label={t("studio.edit.prev")}
                    onClick={() => {
                      setPlaying(false);
                      jump(Math.max(0, i - 1));
                    }}
                  >
                    <StepIcon previous />
                  </Tool>
                  <Tool
                    label={t(playing ? "studio.pause" : "studio.play")}
                    icon={playing ? "pause" : "play"}
                    onClick={play}
                    cls="vse-play"
                  />
                  <Tool
                    label={t("studio.edit.next")}
                    disabled={i + 1 >= clips.length}
                    onClick={() => {
                      setPlaying(false);
                      jump(i + 1);
                    }}
                  >
                    <StepIcon />
                  </Tool>
                  <time>{timecode(total, locale)}</time>
                  <div className="vse-expand">
                    <Tool
                      label={t(wide ? "studio.edit.shrink" : "studio.edit.expand")}
                      icon={wide ? "fullscreenExit" : "fullscreen"}
                      onClick={() => setWide(!wide)}
                    />
                  </div>
                </div>
              </div>
              <div className="vse-rail">{controls.map(choose)}</div>
              <aside className="vse-inspector" ref={inspector} hidden={collapsed}>
                <div className="vse-inspector-title">
                  <strong>{labels[panel]}</strong>
                  <Tool icon="x" label={t("common.close")} onClick={() => setCollapsed(true)} />
                </div>
                <fieldset
                  disabled={blocked}
                  className="vse-content"
                  onPointerDownCapture={(event) => {
                    const input = event.target;
                    slider.current =
                      input instanceof HTMLInputElement && input.type === "range" ? { input, start: timeline } : null;
                  }}
                  onChangeCapture={(event) => {
                    adjusting.current = event.target === slider.current?.input;
                  }}
                  onPointerUpCapture={endAdjustment}
                  onPointerCancelCapture={endAdjustment}
                  onLostPointerCapture={endAdjustment}
                  onBlurCapture={(event) => {
                    if (event.target === slider.current?.input) endAdjustment();
                  }}
                >
                  <Inspector
                    fps120={fps120}
                    pointerEditing={pointerEditing}
                    hasShapes={!!events?.hasShapes}
                    panel={panel}
                    project={p}
                    timeline={timeline}
                    index={i}
                    take={take}
                    clip={clip}
                    change={change}
                    replace={replace}
                    jump={inspectAt}
                    picker={picker}
                    trigger={triggerAnalysis}
                    agentId={agentId}
                    draft={draft}
                    instructions={instructions}
                    setInstructions={setInstructions}
                    localWalls={localWalls}
                    setLocalWalls={setLocalWalls}
                    wallInput={wallInput}
                    setWallInput={setWallInput}
                    panEnd={panEnd}
                    setPanEnd={setPanEnd}
                    addZoom={zoomAtPlayhead}
                  />
                  <div className="vse-section" hidden={panel !== "options"}>
                    <Disclosure summary={t("studio.json")} bodyClassName="vs-stack">
                      <label>
                        {t("studio.json")}
                        <textarea
                          className="input"
                          rows={7}
                          value={json ?? rawTimeline}
                          maxLength={1000000}
                          onChange={(e) => {
                            setInvalidJson(false);
                            setPanel("options");
                            setCollapsed(false);
                            setJson(e.target.value);
                          }}
                        />
                      </label>
                      {invalidJson ? <small role="alert">{t("studio.invalid")}</small> : null}
                      <div className="vs-row">
                        <button
                          className="btn"
                          type="button"
                          disabled={json === undefined || busy}
                          onClick={() => {
                            setJson(undefined);
                            setInvalidJson(false);
                          }}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          className="btn"
                          type="button"
                          disabled={json === undefined || busy}
                          onClick={() => {
                            if (json === undefined) return;
                            try {
                              const parsed = StudioTimeline.parse(JSON.parse(json));
                              if (!studioTimelineValid(parsed, p.takes)) throw Error();
                              setPlaying(false);
                              dispatch(parsed);
                              setShowEditor(true);
                              jump(0, parsed.clips[0]?.startMs);
                              setJson(undefined);
                              setInvalidJson(false);
                            } catch {
                              setInvalidJson(true);
                            }
                          }}
                        >
                          {t("common.confirm")}
                        </button>
                      </div>
                    </Disclosure>
                    <div className="vs-row">
                      <label className="vs-inline">
                        {t("studio.version")}
                        <input
                          type="number"
                          className="input"
                          min={1}
                          max={p.version}
                          value={revision}
                          onChange={(e) => setRevision(e.target.valueAsNumber || 1)}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={restoring || busy || revision < 1 || revision > p.version}
                        onClick={() => {
                          setPlaying(false);
                          restore(true);
                          setRestoreFailed(false);
                          void host.client
                            .studio(workspace, { action: "get", id: p.id, version: revision })
                            .then((result) => {
                              if (!alive.current) return;
                              const old = result.projects[0];
                              if (!old || !studioTimelineValid(old.timeline, p.takes)) throw Error();
                              dispatch(old.timeline);
                              jump(0, old.timeline.clips[0]?.startMs);
                              setShowEditor(true);
                            })
                            .catch(() => setRestoreFailed(true))
                            .finally(() => restore(false));
                        }}
                      >
                        {t("studio.restore")}
                      </button>
                      {restoreFailed ? <small role="alert">{t("studio.restoreFailed")}</small> : null}
                    </div>
                  </div>
                </fieldset>
              </aside>
            </div>
            <EditorTimebar
              takes={p.takes}
              active={i}
              panel={panel}
              total={total}
              spans={spans}
              fps={timeline.fps}
              clock={clock}
              readTime={at}
              playing={playing}
              blocked={blocked}
              addZoom={addZoom}
              preview={setPreview}
              trim={(index, next, source) => {
                change({ clips: clips.with(index, next) });
                jump(index, source);
              }}
              jump={(index, ms, lane) => {
                setPlaying(false);
                jump(index, ms);
                if (lane) {
                  if (
                    (root.current?.clientWidth ?? 0) >= 720 ||
                    lane === "zoom" ||
                    lane === "camera" ||
                    lane === "caption"
                  )
                    open(lane);
                  else setPanel(lane);
                }
              }}
            />
          </>
        ) : (
          <small role="alert">{t("studio.previewFailed")}</small>
        )}
      </div>
    </div>
  );
}
