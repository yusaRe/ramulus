// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext, TabVisibilityContext } from "../../shell/context.ts";
import { MediaPreviewOverlayModal } from "../rich/MediaPreviewOverlayModal.tsx";
import MediaPreview from "./MediaPreview.tsx";
import OfficePreview from "./OfficePreview.tsx";
import type { OfficeWorkerRequest, OfficeWorkerResponse } from "./office.ts";

const i18n = createI18n("en");
const shell = { overlays: { toast: vi.fn() } } as unknown as ShellApi;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([2, 3, 4])("only asks the Host for compatible playback after a decode failure (%i)", async (code) => {
  const recover = vi.fn().mockResolvedValue(false);
  vi.spyOn(HTMLMediaElement.prototype, "error", "get").mockReturnValue({ code } as MediaError);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(new Uint8Array(44).fill(code === 3 ? 0 : 1), {
        status: 206,
        headers: { "content-range": "bytes 0-43/180" },
      }),
    ),
  );
  const { findByText } = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <MediaPreview kind="audio" name="sound.wav" streamUrl="/media-stream/sound" recoverPlayback={recover} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  expect(
    await findByText(
      i18n.t(
        code === 2 ? "preview.mediaReadFailed" : code === 3 ? "preview.mediaIncomplete" : "preview.mediaErrorDetail",
      ),
    ),
  ).toBeTruthy();
  expect(recover).toHaveBeenCalledTimes(code === 4 ? 1 : 0);
});

it("reveals the source from the header and menu even while a video attachment is loading", () => {
  const menu = vi.fn();
  const revealPath = vi.fn();
  const source = "/workspace/demo.mp4";
  const api = { ...shell, platform: { kind: "desktop" as const, revealPath }, overlays: { ...shell.overlays, menu } };
  const view = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <MediaPreviewOverlayModal
          request={{
            id: "attachment",
            kind: "video",
            title: "demo.mp4",
            revealPath: source,
            load: () => new Promise(() => {}),
          }}
          onClose={() => {}}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  fireEvent.click(view.getByRole("button", { name: /Show in Finder|Reveal in file manager/ }));
  fireEvent.click(view.getByRole("button", { name: i18n.t("common.more") }));
  const items = menu.mock.calls[0]?.[1] as Array<{ label?: string; run?: () => void }>;
  items.find((item) => item.label === i18n.t("ws.reveal"))?.run?.();
  expect(revealPath.mock.calls).toEqual([[source], [source]]);
  expect(view.queryByRole("button", { name: i18n.t("preview.download") })).toBeNull();
});

it("keeps the same player through request wrapper changes and short buffering gaps", async () => {
  let resolveTicket!: (value: { kind: "stream"; url: string }) => void;
  const ticket = new Promise<{ kind: "stream"; url: string }>((resolve) => {
    resolveTicket = resolve;
  });
  const read = vi.fn(() => ticket);
  const view = (title: string) => (
    <I18nProvider i18n={i18n}>
      <MediaPreviewOverlayModal
        request={{ id: "same", kind: "video", title, hasAudioHint: false, load: () => read() }}
        onClose={() => {}}
      />
    </I18nProvider>
  );
  const { container, rerender, findByLabelText } = render(view("Opening"));
  const opening = container.querySelector(".preview-video-status-pill");
  expect(opening?.getAttribute("aria-label")).toBe(i18n.t("genui.kit.loadingMedia"));
  expect(opening?.textContent).toBe("");
  expect(container.querySelector(".preview-skel-bar")).toBeNull();
  rerender(view("Reading"));
  resolveTicket({ kind: "stream", url: "/media-stream/one" });
  const video = (await findByLabelText("Reading", { selector: "video" })) as HTMLVideoElement;
  expect(read).toHaveBeenCalledTimes(1);
  Object.defineProperty(video, "readyState", { value: 2, configurable: true });
  Object.defineProperty(video, "paused", { value: false, configurable: true });
  fireEvent.loadedData(video);
  video.currentTime = 12;
  rerender(view("Playing"));
  expect(container.querySelector("video")).toBe(video);
  expect(video.currentTime).toBe(12);
  expect(read).toHaveBeenCalledTimes(1);
  vi.useFakeTimers();
  const status = () => container.querySelector(".preview-video-status-pill");
  fireEvent.waiting(video);
  act(() => {
    vi.advanceTimersByTime(100);
  });
  fireEvent.canPlay(video);
  act(() => {
    vi.advanceTimersByTime(350);
  });
  expect(status()).toBeNull();
  fireEvent.waiting(video);
  act(() => {
    vi.advanceTimersByTime(350);
  });
  expect(status()?.getAttribute("aria-label")).toBe(i18n.t("preview.buffering"));
  expect(status()?.textContent).toBe("");
  fireEvent.playing(video);
  expect(status()).toBeNull();
  expect(container.querySelector("video")).toBe(video);
});

it("recovers a video when the browser silently decodes only its audio track", () => {
  const recover = vi.fn().mockResolvedValue(false);
  const { container, unmount } = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <MediaPreview
          kind="video"
          name="raw.mov"
          streamUrl="/media-stream/raw"
          hasAudioHint
          recoverPlayback={recover}
        />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const media = container.querySelector("video")!;
  expect(recover).not.toHaveBeenCalled();
  Object.defineProperties(media, { readyState: { value: 4 }, videoWidth: { value: 0 }, videoHeight: { value: 0 } });
  fireEvent.loadedData(media);
  fireEvent.loadedData(media);
  expect(recover).toHaveBeenCalledTimes(1);
  unmount();
  expect(recover.mock.calls[0]?.[0].aborted).toBe(true);
});

it("recreates a released MediaSource and resumes the same playback after a long tab switch", () => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "MediaSource",
    class extends EventTarget {
      static isTypeSupported() {
        return true;
      }
      readyState = "closed";
    },
  );
  vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const playback = {
    size: 400000,
    duration: 60,
    hasAudio: true,
    partSeconds: 3.2 as const,
    etag: "v1",
    readPart: vi.fn(),
  };
  const view = (hidden: boolean) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <TabVisibilityContext.Provider value={hidden}>
          <MediaPreview kind="audio" name="sound.m4a" playback={playback} />
        </TabVisibilityContext.Provider>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const { container, rerender } = render(view(false));
  const first = container.querySelector("audio")!;
  vi.spyOn(first, "load").mockImplementation(() => {});
  first.currentTime = 11.7;
  rerender(view(true));
  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  expect(revoke).toHaveBeenCalledWith("blob:first");
  rerender(view(false));
  const second = container.querySelector("audio")!;
  expect(second.getAttribute("src")).toBe("blob:second");
  fireEvent.loadedMetadata(second);
  expect(second.currentTime).toBe(11.7);
});

it("detects a fast local media error that already settled before mount", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "error", "get").mockReturnValue({ code: 4 } as MediaError);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
  const { findByText } = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <MediaPreview kind="video" name="recording.mp4" streamUrl="/media-stream/gone" hasAudioHint={false} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
  expect(await findByText(/Could not read the media/)).toBeTruthy();
});

it("cancels a stale audio diagnosis and keeps the new ticket playable", async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(() => {}));
  vi.stubGlobal("fetch", fetcher);
  const view = (url: string) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        <MediaPreview kind="audio" name="mic.wav" streamUrl={url} />
      </ShellContext.Provider>
    </I18nProvider>
  );
  const { container, rerender, findByText } = render(view("/media-stream/old"));
  fireEvent.error(container.querySelector("audio")!);
  const signal = fetcher.mock.calls[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);
  rerender(view("/media-stream/new"));
  expect(signal?.aborted).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(container.querySelector("audio")?.getAttribute("src")).toBe("/media-stream/new");
  fetcher.mockResolvedValueOnce(
    new Response(new Uint8Array(44), {
      status: 206,
      headers: { "content-range": "bytes 0-43/80000" },
    }),
  );
  fireEvent.error(container.querySelector("audio")!);
  expect(await findByText(/The file is incomplete/)).toBeTruthy();
  rerender(view("/media-stream/retry"));
  expect(container.querySelector("audio")?.getAttribute("src")).toBe("/media-stream/retry");
});

it.each(["video", "audio"] as const)(
  "pauses %s immediately, releases the source after a grace period and restores the seek point only for the same file",
  (kind) => {
    vi.useFakeTimers();
    const source = "/media-stream/one";
    const view = (hidden: boolean, url = source) => (
      <I18nProvider i18n={i18n}>
        <ShellContext.Provider value={shell}>
          <TabVisibilityContext.Provider value={hidden}>
            <MediaPreview
              kind={kind}
              streamUrl={url}
              streamSize={4096}
              hasAudioHint
              mime={kind === "video" ? "video/mp4" : "audio/mpeg"}
              name="clip"
            />
          </TabVisibilityContext.Provider>
        </ShellContext.Provider>
      </I18nProvider>
    );
    const { container, rerender } = render(view(true));
    const media = container.querySelector<HTMLMediaElement>(kind)!;
    expect(media.hasAttribute("src")).toBe(false);
    const pause = vi.spyOn(media, "pause").mockImplementation(() => {});
    const load = vi.spyOn(media, "load").mockImplementation(() => {
      media.currentTime = 0;
    });
    const play = vi.spyOn(media, "play").mockResolvedValue(undefined);
    rerender(view(false));
    expect(media.getAttribute("src")).toBe(source);
    Object.defineProperty(media, "paused", { value: false, configurable: true });
    media.currentTime = 43;
    rerender(view(true));
    expect(pause).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    rerender(view(false));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(load).not.toHaveBeenCalled();
    const seek = container.querySelector<HTMLElement>(".preview-scrub")!;
    if (kind === "video") {
      Object.defineProperty(media, "duration", { value: 60, configurable: true });
      fireEvent.loadedMetadata(media);
      vi.spyOn(seek, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 44));
      fireEvent.pointerDown(seek, { pointerId: 2, button: 0, clientX: 80 });
      expect(seek.classList.contains("is-scrubbing")).toBe(true);
    }
    rerender(view(true));
    if (kind === "video") {
      expect(seek.classList.contains("is-scrubbing")).toBe(false);
      fireEvent.pointerUp(seek, { pointerId: 2, clientX: 10 });
      expect(media.currentTime).toBe(43);
    }
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(media.hasAttribute("src")).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    fireEvent.error(media);
    rerender(view(false));
    fireEvent.loadedMetadata(media);
    expect(media.currentTime).toBe(43);
    expect(play).not.toHaveBeenCalled();
    rerender(view(true));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    rerender(view(false, "/media-stream/two"));
    fireEvent.loadedMetadata(media);
    expect(media.currentTime).toBe(0);
  },
);

it("only dispatches visible Office jobs, cancels active work and never restarts a completed preview after a hide", async () => {
  vi.useFakeTimers();
  const workers: OfficeWorker[] = [];
  class OfficeWorker {
    onmessage: ((event: MessageEvent<OfficeWorkerResponse>) => void) | null = null;
    postMessage = vi.fn<(request: OfficeWorkerRequest) => void>();
    terminate = vi.fn();
    constructor() {
      workers.push(this);
    }
  }
  vi.stubGlobal("Worker", OfficeWorker);
  const files = [new Blob(["A"]), new Blob(["B"]), new Blob(["C"])];
  const view = (...hidden: boolean[]) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={shell}>
        {files.map((file, i) => (
          <TabVisibilityContext.Provider value={Boolean(hidden[i])} key={String.fromCharCode(65 + i)}>
            <OfficePreview file={file} kind="docx" ws="w" path={`${String.fromCharCode(65 + i)}.docx`} />
          </TabVisibilityContext.Provider>
        ))}
      </ShellContext.Provider>
    </I18nProvider>
  );
  const { rerender } = render(view(true, true, true));
  expect(workers).toHaveLength(0);
  rerender(view(false, false, false));
  const first = workers[0]!;
  expect(first.postMessage).toHaveBeenCalledTimes(1);
  rerender(view(false, true, false));
  expect(first.terminate).not.toHaveBeenCalled();
  rerender(view(true, true, false));
  expect(first.terminate).toHaveBeenCalledTimes(1);
  const second = workers[1]!;
  expect(second.postMessage).toHaveBeenCalledTimes(1);
  const request = second.postMessage.mock.calls[0]![0];
  expect(request.file).toBe(files[2]);
  await act(async () => {
    second.onmessage?.(new MessageEvent("message", { data: { id: request.id, result: { kind: "docx", html: "" } } }));
  });
  rerender(view(true, true, true));
  rerender(view(true, true, false));
  expect(second.postMessage).toHaveBeenCalledTimes(1);
  act(() => {
    vi.advanceTimersByTime(60_000);
  });
  expect(second.terminate).toHaveBeenCalledTimes(1);
});
