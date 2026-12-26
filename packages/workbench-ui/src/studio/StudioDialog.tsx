import type { StudioAsset, StudioCapture, StudioProject, StudioRequest, StudioResult } from "@ramulus/core";
import { isBuiltinSkillEnabled } from "@ramulus/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import type { T } from "../i18n.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { useWindowTrafficLights } from "../shell/window-actions.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { WizardStep } from "../ui/Wizard.tsx";
import { saveMediaFile } from "../workbench/rich/media-actions.ts";
import { CameraSettings, useCameras } from "./CameraSettings.tsx";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { type CameraFile, CameraTrack, cameraHeights } from "./camera.ts";
import { recorder, type StudioStep, studioOutlet } from "./float.ts";
import { ProjectShelf, SourceInput, StudioAssetShelf } from "./ProjectShelf.tsx";
import { StudioEditor } from "./StudioEditor.tsx";
import { StudioNotes } from "./StudioNotes.tsx";
import "./studio.css";

const messages = new Map<string, Parameters<T>[0]>([
  ["studio_invalid_wallpaper", "studio.shelf.wallpaper"],
  ["studio_marker_review", "studio.markerReview"],
  ["studio_marker_private", "studio.markerPrivate"],
  ["studio_audio_missing", "studio.studio_audio_missing"],
  ["studio_system_audio_protected", "studio.systemProtected"],
  ["studio_camera_pending", "studio.studio_camera_pending"],
  ["studio_transcription_unavailable", "studio.studio_transcription_unavailable"],
  ["clicks_unavailable", "studio.clicks_unavailable"],
  ["clicks_limited", "studio.clicks_limited"],
  ["camera_unavailable", "studio.camera_unavailable"],
  ["camera_cutout_fallback", "studio.camera_cutout_fallback"],
  ["cursor_embedded", "studio.cursor_embedded"],
  ["audio_duration_mismatch", "studio.audio_duration_mismatch"],
  ["black_intervals", "studio.black_intervals"],
  ["silent_audio", "studio.silent_audio"],
  ["check_loudness", "studio.check_loudness"],
  ["preview_oversized", "studio.preview_oversized"],
  ["captions_external", "studio.captions_external"],
  ["preview_failed", "studio.preview_failed"],
  ["gif_no_audio", "studio.gif_no_audio"],
  ["studio_interrupted", "studio.studio_interrupted"],
  ["studio_recording_interrupted", "studio.studio_recording_interrupted"],
  ["studio_processing_failed", "studio.studio_processing_failed"],
  ["studio_agent_unavailable", "studio.studio_agent_unavailable"],
  ["codex", "studio.codex"],
  ["analyze", "studio.analyze"],
  ["render", "studio.render"],
]);
const message = (code: string, t: T) => {
  const key = messages.get(code);
  return key ? t(key) : code;
};
// A single mounted owner keeps camera, upload retries and editor state alive
// while the user works elsewhere. Reopening reveals that owner in place.
const opened = new WeakMap<ShellApi, (quick: boolean) => void>();
export function openStudioDialog(api: ShellApi, workspace: string, agentId: string | null, id?: string, quick = false) {
  const reveal = opened.get(api);
  if (reveal) return reveal(quick);
  if (api.host.directory && !api.host.directory.sourceForWorkspace(workspace)?.local) {
    api.overlays.toast(api.t("studio.localOnly"), { kind: "err" });
    return;
  }
  const outlet = studioOutlet(api);
  const close = () => {
    opened.delete(api);
    outlet.set(null);
  };
  const bridge = recorder();
  opened.set(api, () => void bridge?.highlight?.());
  outlet.set(
    <StudioDialog
      workspace={workspace}
      initialAgent={agentId}
      initialId={id}
      initialQuick={quick && !id && !!bridge?.local && !!bridge.prepare}
      close={close}
    />,
    workspace,
  );
}

type Control =
  "workbench" | "restart" | "pause" | "resume" | "stop" | "mark" | "save" | "togglePreview" | "disableCamera";
type Upload = { project: StudioProject; take: string; file: CameraFile; analyze?: StudioRequest | undefined };
function changed(project: StudioProject, capture?: StudioCapture) {
  window.dispatchEvent(new CustomEvent("ramulus:studio-changed", { detail: { project, capture } }));
}

function StudioDialog({
  workspace,
  initialAgent,
  initialId,
  initialQuick,
  close,
}: {
  close: () => void;
  initialQuick: boolean;
  workspace: string;
  initialAgent: string | null;
  initialId: string | undefined;
}) {
  const api = useShell();
  const lights = useWindowTrafficLights(api.platform?.window);
  const client = api.host.client;
  const t = useT();
  const locale = useLocale();
  const agents = useHostTree((s) => s.agents).filter(
    (a) =>
      a.workspaceId === workspace &&
      a.executor === "codex" &&
      !a.archived &&
      !a.nativeSubagent &&
      a.permissionMode !== "read-only" &&
      !a.scopeFence &&
      isBuiltinSkillEnabled("ramulus-video-studio", a.builtinSkills),
  );
  // The panel and the native picker share a single mounted CaptureSetup.
  const [expanded, setExpanded] = useState(!initialQuick);
  const bridge = recorder();
  const canFloat = !!bridge?.local && !!bridge.prepare;
  const [minimized, setMinimized] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const [cutout, setCutout] = useState(false);
  const saveAndClose = useRef(false);
  // Sharing with an Agent always requires explicit selection.
  const [agent, setAgent] = useState("");
  const selected = agents.find((a) => a.id === agent);
  const localWallpapers = useRef(new Map<string, File[]>());
  const [projects, setProjects] = useState<StudioProject[]>([]);
  const [caps, setCaps] = useState<StudioResult["capabilities"]>();
  const [current, setCurrent] = useState<StudioProject>();
  const [step, setStep] = useState<StudioStep>(initialQuick ? "record" : "recent");
  const [paths, setPaths] = useState({ screen: "", camera: "", mic: "", system: "", subtitles: "" });
  const [moreTracks, setMoreTracks] = useState(false);
  const [assetState, setAssetState] = useState<"loading" | "ready" | "error">("loading");
  const [assets, setAssets] = useState<StudioAsset[]>([]);
  const [assetTarget, setAssetTarget] = useState<"screen" | "camera" | "mic" | "system" | "subtitles">("screen");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Upload>();
  const owned = useRef<string | null>(null);
  const detachedCamera = useRef<Promise<CameraFile> | undefined>(undefined);
  const closing = useRef(false);
  const [windowSelected, setWindowSelected] = useState(false);
  const [capture, setCapture] = useState<StudioCapture>();
  const [hidden, setHidden] = useState(false);
  const [fps, setFps] = useState<StudioCapture["fps"]>(30);
  const [hasCamera, setHasCamera] = useState(false);
  const [cameraId, setCameraId] = useState("");
  const [resolution, setResolution] = useState(1080);
  const retryCamera = useRef<{ id: string; height: number } | null>(null);
  const onCameraLost = useRef(() => {});
  const [camera] = useState(() => new CameraTrack(() => onCameraLost.current()));
  const device = hasCamera ? camera.device : undefined;
  const cameras = useCameras(device);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const live = useRef<StudioProject | undefined>(undefined);
  const workspaceName = useHostTree((s) => s.workspaces.find((w) => w.id === workspace)?.name ?? "");
  const agentOpts = selected ? { agentId: selected.id } : {};
  const active = current?.status === "recording" || current?.status === "paused";
  const claimCapture = useCallback(async () => {
    if ((await recorder()?.claimCapture?.()) === false) throw new Error(t("window.captureOwner"));
    if (!mounted.current) {
      await recorder()?.leave(false);
      return false;
    }
    return true;
  }, [t]);

  const apply = useCallback(
    (data: StudioResult, recording?: StudioCapture, background = false) => {
      const p = data.projects[0];
      if (!p) throw new Error(t("err.notFound"));
      const capturing = p.status === "recording" || p.status === "paused";
      const wasLive = live.current?.id === p.id;
      live.current = capturing ? p : undefined;
      if (capturing || wasLive) changed(p, recording);
      if (wasLive && !capturing && owned.current === p.id && !busyRef.current) {
        camera.release();
        setHasCamera(false);
      }
      setCaps(data.capabilities);
      setProjects((list) => [p, ...list.filter((item) => item.id !== p.id)]);
      if (p.status === "processing" && (background || wasLive)) setMinimized(true);
      setCurrent(p);
      return p;
    },
    [camera, t],
  );
  const upload = useCallback(
    async (u: Upload, confirmed?: StudioResult) => {
      if (!u.file.blob.size) throw new Error(t("studio.cameraLost"));
      const result =
        confirmed ?? (await client.studioCamera(workspace, u.project.id, u.take, u.file.blob, u.file.offsetMs));
      setPending(undefined);
      apply(result);
      if (u.analyze) apply(await client.studio(workspace, u.analyze), undefined, true);
    },
    [client, workspace, t, apply],
  );
  const finish = useCallback(
    async (p: StudioProject, pause: boolean, autoEdit: boolean, agentId?: string) => {
      const recording = detachedCamera.current ?? camera.finish();
      detachedCamera.current = recording;
      setHasCamera(false);
      const options = agentId ? { agentId } : {};
      const data = await client
        .studio(
          workspace,
          pause
            ? { action: "pause", id: p.id }
            : { action: "stop", id: p.id, autoEdit: autoEdit && !recording, ...options },
        )
        .catch(async (err) => {
          // A failed response does not imply that the driver is still recording.
          // Reconcile before asking for retry, retaining the precise camera blob.
          const recovery = await client.studio(workspace, { action: "get", id: p.id });
          const outcome = recovery.projects[0];
          if (!outcome || outcome.status === p.status || outcome.status === "failed") throw err;
          return recovery;
        });
      const saved = apply(data);
      if (!recording) return;
      const take = saved.takes.at(-1);
      if (!take || p.takes.some((item) => item.id === take.id)) throw new Error(t("studio.cameraLost"));
      const u: Upload = {
        file: await recording,
        project: saved,
        take: take.id,
        analyze: autoEdit && !pause ? { action: "analyze", id: p.id, ...options } : undefined,
      };
      setPending(u);
      detachedCamera.current = undefined;
      await upload(u);
    },
    [camera, client, workspace, apply, upload, t],
  );
  const retryUpload = (u: Upload) =>
    void run(async () => {
      const result = await client.studio(workspace, { action: "get", id: u.project.id });
      const already = result.projects[0]?.takes.some((take) => take.id === u.take && take.camera);
      await upload(u, already ? result : undefined);
    });
  const keepScreen = async (u: Upload) => {
    if (
      u.file.blob.size &&
      !(await api.overlays.confirm({
        title: t("studio.keepScreen"),
        body: t("studio.cameraDiscard"),
        ok: t("studio.keepScreen"),
        danger: true,
      }))
    )
      return;
    if (!mounted.current) return;
    void run(async () => {
      // The Host cannot resume a take with a missing camera. Finalize the
      // paused project first and retain the local file if that request fails.
      if (u.project.status === "paused") {
        const result = await client.studio(workspace, { action: "stop", id: u.project.id, autoEdit: false });
        apply(result);
      }
      setPending(undefined);
    });
  };
  const onExit = useRef(() => {});
  onExit.current = () => {
    const p = live.current;
    if (p && owned.current === p.id && !busyRef.current && !closing.current) {
      closing.current = true;
      void finish(p, false, false).catch((err) => api.overlays.toast(formatUserError(err, t), { kind: "err" }));
    } else camera.release();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onExit.current();
      if (!live.current && !busyRef.current)
        void recorder()
          ?.leave(false)
          .catch(() => {});
    };
  }, []);
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      retryCamera.current = null;
      setBusy(true);
      setError("");
      try {
        await fn();
      } catch (err) {
        setError(formatUserError(err, t));
        if (!mounted.current) api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        busyRef.current = false;
        setBusy(false);
        if (!mounted.current) onExit.current();
      }
    },
    [api, t],
  );
  const request = (input: StudioRequest) =>
    run(async () => {
      const data = await client.studio(workspace, input);
      const project = data.projects[0];
      if (project && (project.status === "recording" || project.status === "paused") && !(await claimCapture())) return;
      return apply(data, undefined, input.action !== "get");
    });
  const [reload, setReload] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly invalidates the project list.
  useEffect(() => {
    const ac = new AbortController();
    setError("");
    // Let an immediate unmount cancel the read before it reaches the Host.
    void Promise.resolve()
      .then(() => (ac.signal.aborted ? undefined : client.studio(workspace, { action: "list" }, ac.signal)))
      .then(async (data) => {
        if (!data || ac.signal.aborted) return;
        const found =
          data.projects.find((p) => p.status === "recording" || p.status === "paused") ??
          data.projects.find((p) => p.id === initialId);
        if (found && (found.status === "recording" || found.status === "paused")) {
          if (!(await claimCapture()) || ac.signal.aborted) return;
        }
        setProjects(data.projects);
        setCaps(data.capabilities);
        if (found) apply({ ...data, projects: [found] });
        if (initialQuick && (found || !data.capabilities.recording)) {
          setExpanded(true);
          setStep("recent");
          if (!found)
            void recorder()
              ?.leave(true)
              .catch((err) => setError(formatUserError(err, t)));
        }
      })
      .catch((err) => {
        if (!ac.signal.aborted) setError(formatUserError(err, t));
      });
    return () => ac.abort();
  }, [client, workspace, initialId, apply, t, reload, initialQuick, claimCapture]);
  // Opening the shelf or native picker never needs an asset-library read.
  useEffect(() => {
    if (!caps || current || step !== "import") return;
    const ac = new AbortController();
    setAssetState("loading");
    void client
      .studioAssets(workspace, ac.signal)
      .then((items) => {
        if (!ac.signal.aborted) {
          setAssets(items);
          setAssetState("ready");
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setAssetState("error");
      });
    return () => ac.abort();
  }, [caps, client, current, step, workspace]);
  // When the user returns to Projects, only refresh cards with unfinished jobs.
  useEffect(() => {
    if (step !== "recent" || current || busy || minimized || error) return;
    const jobs = projects.filter((p) => p.status === "processing" || p.progress === "codex");
    if (!jobs.length) return;
    const ac = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const updates = new Map<string, StudioProject>();
        for (const job of jobs) {
          const result = await client.studio(workspace, { action: "get", id: job.id }, ac.signal);
          if (ac.signal.aborted) return;
          if (result.projects[0]) updates.set(job.id, result.projects[0]);
        }
        setProjects((list) => list.map((p) => updates.get(p.id) ?? p));
      } catch (err) {
        if (!ac.signal.aborted) setError(formatUserError(err, t));
      }
    }, 3200);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [busy, client, current, error, minimized, projects, step, t, workspace]);
  // Desktop controls can act even while another application is frontmost.
  const [refresh, setRefresh] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry restarts polling after network failure.
  useEffect(() => {
    if (!current || (current.status !== "processing" && current.progress !== "codex" && !active) || busy) return;
    const ac = new AbortController();
    const id = window.setTimeout(() => {
      void client
        .studio(workspace, { action: "get", id: current.id }, ac.signal)
        .then((data) => {
          if (!ac.signal.aborted && !busyRef.current) {
            const next = data.projects[0];
            if (next && next.status === current.status && next.updatedAt === current.updatedAt) {
              setRefresh((v) => v + 1);
            } else apply(data);
          }
        })
        .catch((err) => {
          if (!ac.signal.aborted) setError(formatUserError(err, t));
        });
    }, 1600);
    return () => {
      window.clearTimeout(id);
      ac.abort();
    };
  }, [current, client, workspace, apply, t, busy, refresh, active]);
  useEffect(() => {
    const hide = () => {
      if (camera.ready) {
        camera.preview(false);
        setHidden(true);
      }
    };
    window.addEventListener("ramulus:studio-preview-hide", hide);
    return () => window.removeEventListener("ramulus:studio-preview-hide", hide);
  }, [camera]);
  useEffect(() => {
    const toggle = () => {
      if (camera.ready && caps?.cameraCutout && !busyRef.current && !active) setCutout((on) => !on);
    };
    window.addEventListener("ramulus:studio-cutout", toggle);
    camera.portrait = cutout && !!caps?.cameraCutout;
    if (hasCamera && !hidden) recorder()?.portrait?.(cutout, !!caps?.cameraCutout && !active && !busy);
    return () => window.removeEventListener("ramulus:studio-cutout", toggle);
  }, [camera, hasCamera, hidden, cutout, caps?.cameraCutout, active, busy]);
  const togglePreview = () => {
    if (!camera.ready) return;
    camera.preview(!camera.previewVisible);
    setHidden(!camera.previewVisible);
  };
  async function openCamera(id: string, height: number, rate = fps) {
    if (!(await claimCapture())) return false;
    try {
      if (!(await camera.open(id, height, !hidden, rate))) return false;
      if (!mounted.current || !camera.ready) return false;
      setCameraId(camera.device?.id ?? id);
      setResolution(height);
      setHasCamera(true);
      return true;
    } catch {
      retryCamera.current = { id, height };
      throw new Error(t(camera.ready ? "studio.device.switchFailed" : "studio.cameraLost"));
    }
  }
  const launch = (next: StudioCapture) =>
    run(async () => {
      if (!next.camera) release();
      if (next.camera && !camera.ready) {
        // Only a paused take can legitimately start without an open camera.
        if (current?.status !== "paused") throw new Error(t("studio.cameraLost"));
        if (!(await openCamera(cameraId, resolution, next.fps))) return;
      }
      if (next.camera) await camera.setFrameRate(next.fps);
      // ScreenCaptureKit needs the current preview's native window ID on every take.
      // Never reuse a previous take's ID after a pause or device switch.
      const {
        cameraWindowId: _previousWindow,
        notesWindowId: _oldNotes,
        controlsWindowId: _oldControls,
        cameraCutout: _oldCutout,
        ...fresh
      } = next;
      next = next.camera && caps?.cameraCutout && cutout ? { ...fresh, cameraCutout: true } : fresh;
      if (!next.targetId.startsWith("window:")) {
        const notesWindowId = await recorder()?.notesId?.(!!caps?.region);
        if (notesWindowId) next = { ...next, notesWindowId };
      }
      if (next.camera && !next.targetId.startsWith("window:") && camera.previewVisible) {
        const id = caps?.region
          ? await recorder()
              ?.previewId?.()
              .catch(() => null)
          : null;
        if (id) next = { ...next, cameraWindowId: id };
        else {
          camera.preview(false);
          setHidden(true);
        }
      }
      const input: StudioRequest =
        current?.status === "paused"
          ? { action: "resume", id: current.id, capture: next }
          : {
              action: "start",
              capture: next,
              title:
                name.trim() ||
                [workspaceName, new Date().toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })]
                  .filter(Boolean)
                  .join(" · ")
                  .slice(-160),
              ...agentOpts,
            };
      if (!expanded) await recorder()?.conceal();
      if (!mounted.current) return;
      if (next.camera && !camera.ready) throw new Error(t("studio.cameraLost"));
      if (!(await claimCapture())) return;
      const bridge = recorder();
      if (caps?.controlsExclusion && !next.targetId.startsWith("window:")) {
        const id = await bridge?.controlsId?.().catch(() => null);
        if (id) next = { ...next, controlsWindowId: id };
      }
      if (!mounted.current) return;
      if (next.camera && caps?.cameraMp4) camera.prepare();
      const result = await client.studio(workspace, { ...input, capture: next }).catch(async (err) => {
        camera.cancelPreparation();
        if (next.controlsWindowId) await bridge?.cancelControls?.().catch(() => {});
        throw err;
      });
      setCapture(next);
      const p = apply(result, next);
      owned.current = p.id;
      if (bridge?.prepare) {
        // Only show the Workbench fallback if native controls may be unavailable.
        const fallback = !next.targetId.startsWith("window:") && !next.controlsWindowId;
        setExpanded(fallback);
        setMinimized(fallback);
      }
      if (next.camera && mounted.current) {
        try {
          await camera.start(
            Math.max(0, Date.now() - (p.captureStartedAt ?? p.updatedAt)),
            result.capabilities.cameraMp4,
          );
        } catch {
          await finish(p, false, false);
          throw new Error(t("studio.cameraLost"));
        }
      }
    });
  function disableCamera() {
    // Preserve footage up to the end of the camera track, even when the
    // device was unplugged or a screen recording continues without it.
    detachedCamera.current ??= camera.finish();
    retryCamera.current = null;
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
    if (capture?.camera && current && active) {
      const { cameraWindowId: _previousWindow, ...rest } = capture;
      const next = { ...rest, camera: false };
      changed(current, next);
      setCapture(next);
    }
  }
  onCameraLost.current = () => {
    disableCamera();
    setError(t("studio.cameraLost"));
  };
  // Native controls remain clickable while a marker or a pause is saving.
  // Remember one terminal action for this project only, never replay a stop.
  const finishingAfter = useRef<{ id: string; action?: "stop" | "save" } | null>(null);
  const control = (action: Control) => {
    if (action === "workbench") {
      setExpanded(true);
      setMinimized(false);
      return;
    }
    if (!active || !current) return;
    if (busyRef.current || pending) {
      const queued = finishingAfter.current;
      if (queued?.id === current.id && (action === "stop" || action === "save")) queued.action ??= action;
      return;
    }
    if (action === "mark" && current.status === "recording") {
      finishingAfter.current = { id: current.id };
      void run(async () => apply(await client.studio(workspace, { action: "mark", id: current.id })));
    }
    if (action === "resume" && current.status === "paused" && capture) void launch(capture);
    if (action === "restart" && capture)
      void run(async () => {
        await finish(current, false, false);
        if (!mounted.current) return;
        setCurrent(undefined);
        setAgent("");
        owned.current = null;
        setStep("record");
        setExpanded(!canFloat);
        setMinimized(false);
        setHidden(false);
      });
    if (action === "togglePreview" && hasCamera) togglePreview();
    if (action === "disableCamera" && capture?.camera) disableCamera();
    if (action === "stop" || action === "save" || (action === "pause" && current.status === "recording"))
      void run(async () => {
        if (action === "pause") finishingAfter.current = { id: current.id };
        saveAndClose.current = action === "save";
        await finish(current, action === "pause", action === "stop", selected?.id);
      });
  };
  const controlRef = useRef(control);
  controlRef.current = control;
  useEffect(() => {
    if (busy || pending) return;
    const queued = finishingAfter.current;
    finishingAfter.current = null;
    if (queued?.action && queued.id === current?.id && active) controlRef.current(queued.action);
  }, [busy, pending, current?.id, active]);
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ id: string; action: Control }>).detail;
      if (detail?.id && detail.id === live.current?.id) controlRef.current(detail.action);
    };
    window.addEventListener("ramulus:studio-control", handler);
    return () => window.removeEventListener("ramulus:studio-control", handler);
  }, []);
  function release() {
    retryCamera.current = null;
    camera.release();
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
  }
  function chooseCamera(enabled: boolean) {
    if (!enabled) return release();
    void run(() => openCamera(cameraId, resolution));
  }
  function configureCamera(id: string, height: number) {
    if (busyRef.current || !cameraHeights.some((h) => h === height)) return;
    if (id && !cameras.some((c) => c.id === id)) return;
    if (cameraId === id && resolution === height) return;
    if (!hasCamera) {
      setResolution(height);
      return;
    }
    void run(() => openCamera(id, height));
  }
  const cameraSettings = {
    cameras,
    cameraId,
    resolution,
    cameraActual: device?.frameRate
      ? `${device.actual} · ${device.frameRate.toLocaleString(locale, { maximumFractionDigits: 2 })} fps`
      : (device?.actual ?? ""),
    cutout,
    toggleCutout: caps?.cameraCutout ? () => setCutout((on) => !on) : undefined,
    configureCamera,
    previewHidden: hidden,
    togglePreview,
  };
  const importTake = () => {
    const input: StudioRequest = {
      action: "import",
      screen: paths.screen.trim(),
      ...agentOpts,
      title: name.trim() || paths.screen.trim().split(/[\\/]/).at(-1)?.slice(0, 160),
    };
    for (const k of ["mic", "camera", "system", "subtitles"] as const) if (paths[k].trim()) input[k] = paths[k].trim();
    void request(input);
  };
  const importAssets = (files: FileList) =>
    void run(async () => {
      const imported: StudioAsset[] = [];
      for (const file of Array.from(files)) {
        imported.push(await client.studioImportAsset(workspace, file, file.name));
      }
      setAssets((currentAssets) => [
        ...imported,
        ...currentAssets.filter((asset) => !imported.some((item) => item.id === asset.id)),
      ]);
    });
  const changePath = (kind: keyof typeof paths, value: string) => {
    setError("");
    setPaths((current) => ({ ...current, [kind]: value }));
  };
  const selectAsset = (asset: StudioAsset) => {
    if (assetTarget !== "screen") setMoreTracks(true);
    changePath(assetTarget, asset.path);
  };
  const deleteAsset = (asset: StudioAsset) =>
    void run(async () => {
      await client.studioDeleteAsset(workspace, asset.id);
      setAssets((currentAssets) => currentAssets.filter((item) => item.id !== asset.id));
    });
  const setup =
    !!caps && (!current || current.status === "paused") && (step === "record" || current?.status === "paused");
  useEffect(() => {
    if (busy || !mounted.current) return;
    if (saveAndClose.current && !active && !pending && !error && current?.status === "ready") {
      saveAndClose.current = false;
      api.overlays.toast(t("file.savedToast", { name: current.title }), { kind: "ok" });
      close();
      return;
    }
    if (!expanded && (pending || (current && (!active || error)) || (error && !caps))) {
      setExpanded(true);
      void recorder()
        ?.leave(true)
        .catch((err) => setError(formatUserError(err, t)));
    }
  }, [active, api, busy, caps, close, current, error, expanded, pending, t]);

  function navigate(next: StudioStep) {
    if (step !== next) {
      release();
      if (expanded && step === "record") void bridge?.leave(false).catch((err) => setError(formatUserError(err, t)));
      setAgent("");
      setCapture(undefined);
      setError("");
      setStep(next);
    }
    setMinimized(false);
  }
  function showPanel(next?: StudioStep) {
    if (!next) return close();
    // Conceal just the picker. Leaving capture entirely would tear down
    // camera and prompter windows that the detailed controls still own.
    setExpanded(true);
    navigate(next);
    const transition = next === "record" ? bridge?.conceal(true) : bridge?.leave(true);
    void transition?.catch((err) => setError(formatUserError(err, t)));
  }
  useEffect(() => {
    opened.set(api, (quick) => {
      if (!expanded && quick) void recorder()?.highlight();
      else {
        if (!expanded && !active)
          void recorder()
            ?.conceal(true)
            .catch((err) => setError(formatUserError(err, t)));
        setExpanded(true);
        setMinimized(false);
      }
    });
    return () => {
      opened.delete(api);
    };
  }, [api, active, expanded, t]);
  const picker = (
    <label className="vs-inline">
      {t("studio.editor")}
      <select className="input" value={selected?.id ?? ""} disabled={busy} onChange={(e) => setAgent(e.target.value)}>
        <option value="">{t("studio.local")}</option>
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.title}
            {a.id === initialAgent ? t("studio.current") : ""}
          </option>
        ))}
      </select>
      {selected ? <small>{t("studio.permissions")}</small> : null}
    </label>
  );
  const processing = current?.status === "processing";
  const phase = processing
    ? t(current.progress === "render" ? "studio.shelf.rendering" : "studio.shelf.processing")
    : current
      ? t(`studio.${current.status}`)
      : t("studio.title");
  const projectHead = current ? (
    <div className="vs-row vs-project-head">
      <button
        type="button"
        className="btn ghost"
        disabled={busy || !!pending}
        onClick={() => {
          setCurrent(undefined);
          setAgent("");
          setStep("recent");
          setCapture(undefined);
          setError("");
        }}
      >
        <Icon name="left" />
        {t("studio.recent")}
      </button>
      <strong className="ell" title={current.title}>
        {current.title}
      </strong>
      {!processing ? <span role="status">{phase}</span> : null}
    </div>
  ) : null;
  const notices = current ? (
    <>
      {current.error ? (
        <div className="vs-alert" role="alert">
          {message(current.error, t)}
        </div>
      ) : null}
      {current.warnings.length ? (
        <div className="vs-warnings" role="status">
          {current.warnings.map((w) => (
            <small key={w}>{message(w, t)}</small>
          ))}
        </div>
      ) : null}
      {current.status === "review" && current.progress === "codex" ? <small>{t("studio.codex")}</small> : null}
    </>
  ) : null;
  const compact = minimized;
  const resumeStatus = error || current?.status === "failed" ? "error" : current?.status;
  const resumeText = pending
    ? t(busy ? "studio.savingCamera" : "studio.studio_camera_pending")
    : error
      ? t("common.retry")
      : current
        ? phase
        : t(`studio.${step}`);
  const visible = expanded || (!!pending && !busy);
  const importing = !!caps && !current && step === "import";
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error && visible && !compact) alert.current?.scrollIntoView?.({ block: "center" });
  }, [error, visible, compact]);
  const [opener] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body)
        opener.focus({ preventScroll: true });
    },
    [opener],
  );
  useEffect(() => {
    if (visible && !compact) panel.current?.focus({ preventScroll: true });
    else if (compact && opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body)
      opener.focus({ preventScroll: true });
  }, [visible, compact, opener]);
  const dismiss = () => {
    if (active) control("save");
    else if (!pending && !busy) close();
  };
  const minimize = () => setMinimized(true);
  const home = !current && step === "recent";
  return (
    <>
      {compact && visible ? (
        <div className="vs-task" data-status={resumeStatus} data-processing={processing || (!!pending && busy)}>
          <button
            type="button"
            className="vs-resume"
            aria-label={`${current?.title || workspaceName} · ${resumeText}`}
            onClick={() => setMinimized(false)}
          >
            <Icon
              name={
                resumeStatus === "error" ? "info" : resumeStatus === "complete" ? "check" : active ? "monitor" : "film"
              }
            />
            <span>
              <b className="ell">{current?.title || workspaceName}</b>
              <span role="status">
                {resumeText} {active && current && !pending ? <Elapsed project={current} /> : null}
              </span>
            </span>
          </button>
          {active && !pending && (current?.status === "recording" || capture) ? (
            <button
              className="ibtn"
              type="button"
              disabled={busy}
              title={t(current?.status === "recording" ? "studio.pause" : "studio.resume")}
              aria-label={t(current?.status === "recording" ? "studio.pause" : "studio.resume")}
              onClick={() => control(current?.status === "recording" ? "pause" : "resume")}
            >
              <Icon name={current?.status === "recording" ? "pause" : "play"} />
            </button>
          ) : null}
          {active && !pending ? (
            <button className="btn primary" type="button" disabled={busy} onClick={() => control("stop")}>
              {t("studio.stop")}
            </button>
          ) : null}
          {!pending ? (
            <button
              type="button"
              className="ibtn"
              disabled={busy}
              aria-label={active ? t("studio.onlySave") : t("common.close")}
              title={active ? t("studio.closeBehavior") : t("common.close")}
              onClick={dismiss}
            >
              <Icon name={active ? "download" : "x"} cls="sm" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div
        className={visible && !compact ? "vs-layer veil centered" : "vs-layer"}
        data-home={home}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            minimize();
          }
        }}
        data-lights={lights ? "on" : "off"}
        hidden={!visible || compact}
      >
        <section
          ref={panel}
          tabIndex={-1}
          role="dialog"
          aria-modal={visible && !compact}
          className="dlg wiz studio-dialog"
          aria-label={t("studio.title")}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>(
                  "button, input, textarea, select, summary, a[href], [tabindex]",
                ),
              ).filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
              const end = event.shiftKey ? items[0] : items.at(-1);
              if (!items.length || event.target === end || event.target === event.currentTarget) {
                event.preventDefault();
                (event.shiftKey ? items.at(-1) : items[0])?.focus();
              }
              return;
            }
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            minimize();
          }}
        >
          <div className="dlg-h">
            {caps && !current && !home ? (
              <button
                className="ibtn"
                type="button"
                aria-label={t("studio.recent")}
                title={t("studio.recent")}
                disabled={busy}
                onClick={() => navigate("recent")}
              >
                <Icon name="left" />
              </button>
            ) : null}
            <h3>
              {!current && caps && !home ? (
                t(`studio.${step}`)
              ) : (
                <>
                  <Icon name="film" />
                  {t("studio.title")}
                </>
              )}
              <span className="ell">{workspaceName}</span>
            </h3>
            <button
              className="ibtn"
              type="button"
              title={t("studio.shelf.back")}
              aria-label={t("studio.shelf.back")}
              onClick={minimize}
            >
              <Icon name="minus" cls="sm" />
            </button>
            {!pending ? (
              <button
                className="ibtn"
                type="button"
                disabled={busy}
                title={active ? t("studio.closeBehavior") : t("common.close")}
                aria-label={active ? t("studio.onlySave") : t("common.close")}
                onClick={dismiss}
              >
                <Icon name={active ? "download" : "x"} cls="sm" />
              </button>
            ) : null}
          </div>
          <div className="dlg-b">
            <div
              className={`vs-studio${current && !pending && !active && current.status !== "processing" ? " vs-is-editing" : ""}`}
              aria-busy={busy}
            >
              {error && !pending && !importing ? (
                <div ref={alert} className="vs-row vs-alert" role="alert">
                  {error}
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => {
                      setError("");
                      const retry = retryCamera.current;
                      if (retry && setup) void run(() => openCamera(retry.id, retry.height));
                      else if (current?.status === "processing" || current?.progress === "codex")
                        setRefresh((v) => v + 1);
                      else if (current) void request({ action: "get", id: current.id });
                      else setReload((v) => v + 1);
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : null}
              {!caps && !error ? <SurfacePending variant="inline" /> : null}
              {pending ? (
                <div className="vs-stack vs-recovery">
                  <div className="vs-row">
                    <Icon name="camera" />
                    <strong role="status">{t(busy ? "studio.savingCamera" : "studio.studio_camera_pending")}</strong>
                    <span className="ell">{pending.project.title}</span>
                  </div>
                  {!busy ? (
                    <>
                      {error ? <small role="alert">{error}</small> : null}
                      <div className="vs-row">
                        {pending.file.blob.size ? (
                          <>
                            <button type="button" className="btn primary" onClick={() => retryUpload(pending)}>
                              <Icon name="reload" cls="sm" />
                              {t("common.retry")}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              onClick={() =>
                                void saveMediaFile({
                                  filename: `${pending.take}-camera.${pending.file.blob.type === "video/mp4" ? "mp4" : "webm"}`,
                                  blob: pending.file.blob,
                                  // Use the shared Blob download path. Desktop byte IPC
                                  // caps at 100 MiB and would copy the entire recording.
                                  platform: {},
                                  silentSuccess: true,
                                  overlays: api.overlays,
                                  t,
                                })
                              }
                            >
                              <Icon name="download" cls="sm" />
                              {t("common.download")}
                            </button>
                          </>
                        ) : null}
                        <button type="button" className="btn ghost" onClick={() => void keepScreen(pending)}>
                          {t("studio.keepScreen")}
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
              {caps && !current && expanded ? (
                <WizardStep stepKey={step}>
                  {step === "recent" ? (
                    <>
                      <div className="vs-launch">
                        {caps.recording ? (
                          <button
                            type="button"
                            className="btn primary"
                            disabled={busy}
                            onClick={() => {
                              navigate("record");
                              if (canFloat) setExpanded(false);
                            }}
                          >
                            <Icon name="monitor" />
                            {t("studio.record")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={caps.recording ? "btn" : "btn primary"}
                          disabled={busy}
                          onClick={() => navigate("import")}
                        >
                          <Icon name="importData" />
                          {t("studio.importVideo")}
                        </button>
                      </div>
                      {!caps.recording ? <small className="vs-capability">{t("studio.unavailable")}</small> : null}
                      {projects.length ? (
                        <h4 className="vs-recent">
                          {t("studio.recent")} <span>{projects.length.toLocaleString(locale)}</span>
                        </h4>
                      ) : null}
                      <ProjectShelf
                        workspace={workspace}
                        projects={projects}
                        busy={busy}
                        open={(id) => void request({ action: "get", id })}
                      />
                    </>
                  ) : (
                    <>
                      <div className="vs-row vs-setup-fields">
                        <label className="vs-inline">
                          {t("common.name")}
                          <input
                            className="input"
                            value={name}
                            maxLength={160}
                            onChange={(e) => setName(e.target.value)}
                          />
                        </label>
                        {picker}
                      </div>
                      {step === "import" ? (
                        <div className="vs-stack vs-import">
                          <StudioAssetShelf
                            workspace={workspace}
                            assets={assets}
                            busy={busy || assetState === "loading"}
                            state={assetState}
                            target={assetTarget}
                            onTargetChange={setAssetTarget}
                            onImport={importAssets}
                            onSelect={selectAsset}
                            onDelete={deleteAsset}
                          />
                          <SourceInput
                            workspace={workspace}
                            kind="screen"
                            value={paths.screen}
                            change={(value) => changePath("screen", value)}
                          />
                          {error ? (
                            <div ref={alert} className="vs-alert" role="alert">
                              {error}
                            </div>
                          ) : null}
                          <Disclosure
                            summary={t("studio.tracks")}
                            variant="section"
                            open={moreTracks}
                            onToggle={setMoreTracks}
                            bodyClassName="vs-stack"
                          >
                            {(["mic", "camera", "system", "subtitles"] as const).map((k) => (
                              <SourceInput
                                key={k}
                                workspace={workspace}
                                kind={k}
                                value={paths[k]}
                                change={(value) => changePath(k, value)}
                              />
                            ))}
                          </Disclosure>
                          <div className="vs-row vs-import-foot">
                            <small>{t("studio.relative")}</small>
                            <button
                              type="button"
                              className="btn primary"
                              disabled={busy || !paths.screen.trim()}
                              onClick={importTake}
                            >
                              <Icon name="importData" cls="sm" />
                              {t("studio.import")}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </>
                  )}
                </WizardStep>
              ) : null}
              {current && active && expanded && !pending ? (
                <div className="vs-stack">
                  <div className="vs-row">
                    <strong>{t(`studio.${current.status}`)}</strong>
                    <Elapsed project={current} />
                    <span className="ell">{current.title}</span>
                    {hasCamera && !setup && capture ? (
                      <button type="button" disabled={busy} className="btn" onClick={disableCamera}>
                        <Icon name="camera" />
                        {t("studio.device.off")}
                      </button>
                    ) : null}
                    {hasCamera && !setup ? (
                      <button type="button" className="btn" onClick={togglePreview}>
                        {t(hidden ? "studio.showPreview" : "studio.hidePreview")}
                      </button>
                    ) : null}
                  </div>
                  <div className="vs-row">
                    {current.status === "recording" ? (
                      <>
                        <button className="btn" type="button" disabled={busy} onClick={() => control("pause")}>
                          <Icon name="pause" />
                          {t("studio.pause")}
                        </button>
                        <button className="btn" type="button" disabled={busy} onClick={() => control("mark")}>
                          <Icon name="mark" />
                          {t("studio.mark")} {current.markers.length}
                        </button>
                      </>
                    ) : null}
                    <button className="btn" type="button" disabled={busy || !!pending} onClick={() => control("save")}>
                      {t("studio.onlySave")}
                    </button>
                    <button
                      className="btn primary"
                      type="button"
                      disabled={busy || !!pending}
                      onClick={() => control("stop")}
                    >
                      <Icon name="stop" />
                      {t("studio.stop")}
                    </button>
                  </div>
                  {owned.current === current.id ? <small>{t("studio.closeBehavior")}</small> : null}
                </div>
              ) : null}
              {!pending && (setup || active) ? (
                <StudioNotes
                  active={current?.status === "recording"}
                  disabled={setup ? !windowSelected : !capture?.targetId.startsWith("window:")}
                />
              ) : null}
              {caps && setup && !pending && (!active || expanded) ? (
                <CaptureSetup
                  caps={caps}
                  previous={capture}
                  suspended={compact}
                  fps={fps}
                  setFps={(rate) => {
                    if (busyRef.current || fps === rate) return;
                    setFps(rate);
                    if (camera.ready) void run(() => camera.setFrameRate(rate));
                  }}
                  cameraSettings={expanded && hasCamera ? <CameraSettings {...cameraSettings} /> : null}
                  quick={
                    !expanded
                      ? {
                          workspace: workspaceName,
                          agentId: agent,
                          agents: agents.map((a) => ({ id: a.id, title: a.title })),
                          setAgent,
                          error,
                          finish: showPanel,
                          ...cameraSettings,
                        }
                      : undefined
                  }
                  busy={busy || !!pending}
                  hasCamera={hasCamera}
                  onCamera={chooseCamera}
                  onWindow={setWindowSelected}
                  onFloat={canFloat && !active && expanded ? () => setExpanded(false) : undefined}
                  onStart={launch}
                />
              ) : null}
              {current && !active && expanded && !pending ? (
                <>
                  {processing ? (
                    <>
                      {projectHead}
                      {notices}
                    </>
                  ) : null}
                  {current.status === "processing" ? (
                    <div className="vs-processing" role="status">
                      <Icon name="film" />
                      <strong>{phase}</strong>
                      <button type="button" className="btn primary" onClick={minimize}>
                        {t("studio.shelf.back")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void request({ action: "cancel", id: current.id })}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : (
                    <StudioEditor
                      key={`${current.id}:${current.version}`}
                      project={current}
                      fps120={caps?.fps120 === true}
                      pointerEditing={caps?.cursorEffects === true}
                      pointingHand={caps?.pointingHand}
                      heading={projectHead}
                      notices={notices}
                      suspended={compact}
                      localWallpapers={localWallpapers.current}
                      workspace={workspace}
                      busy={busy || !!pending}
                      picker={picker}
                      onRequest={request}
                      agentId={selected?.id}
                    />
                  )}
                </>
              ) : null}
              {busy && !pending ? <SurfacePending variant="inline" /> : null}
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

function Elapsed({ project }: { project: StudioProject }) {
  const [now, setNow] = useState(Date.now);
  const start = useRef(project.captureStartedAt ?? project.updatedAt);
  useEffect(() => {
    if (project.status !== "recording") return;
    start.current = project.captureStartedAt ?? project.updatedAt;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [project.status, project.captureStartedAt, project.updatedAt]);
  const seconds = Math.floor(
    (project.takes.reduce((v, a) => v + a.durationMs, 0) +
      (project.status === "recording" ? Math.max(0, now - start.current) : 0)) /
      1000,
  );
  return (
    <output>
      {String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
    </output>
  );
}
