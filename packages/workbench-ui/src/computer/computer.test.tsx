import {
  type ComputerStatus,
  type ComputerStreamConnection,
  createHostStore,
  HostRequestError,
  type HostSourceSummary,
} from "@ramulus/client";
import {
  COMPUTER_FRAME_FLAG_KEYFRAME,
  COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
  COMPUTER_FRAME_FLAG_ROI_REFRESH,
  type ComputerControlEnvelope,
  DEFAULT_COMPUTER_SETTINGS,
  encodeComputerRoiPayload,
  type ItemOf,
  type Receipt,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, StrictMode, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import {
  type ComputerLiveCapsuleAction,
  type ComputerLiveEmergencyStopPayload,
  type PlatformKind,
  type SystemPermissionGuideOpenOptions,
  type SystemPermissionGuideState,
  type SystemPermissionsSnapshot,
  type SystemPrivacyPane,
  type WorkbenchComputerLiveAdapter,
  type WorkbenchPlatform,
  type WorkbenchSystemPermissionsAdapter,
  webPlatform,
} from "../platform.ts";
import { createShellApi, type ShellApi } from "../shell/api.ts";
import { ShellContext, setActiveCssZoom, TabVisibilityContext } from "../shell/context.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { Workbench } from "../Workbench.tsx";
import { createWorkbenchActions } from "../workbench/actions.tsx";
import { BuiltinSkillsPopover } from "../workbench/BuiltinSkillsPicker.tsx";
import { workbenchDest } from "../workbench/index.tsx";
import { useVoiceDictation } from "../workbench/use-voice-dictation.ts";
import { invalidateCachedVoiceStatus } from "../workbench/voice-stt-router.ts";
import { ComputerCanvas, type ComputerCanvasHandle } from "./ComputerCanvas.tsx";
import { ComputerLiveCard } from "./ComputerLiveCard.tsx";
import { ComputerSettingsSection } from "./ComputerSettingsSection.tsx";
import { ComputerTabView } from "./ComputerTabView.tsx";
import { ComputerTelemetryDrawer, summarizeLoopTelemetry } from "./ComputerTelemetryDrawer.tsx";
import { ComputerWizard } from "./ComputerWizard.tsx";
import * as computerAudio from "./computer-audio.ts";
import { DEFAULT_STICKY_MODIFIERS, FloatingGestureDock } from "./FloatingGestureDock.tsx";
import { GestureCursorEngine, type GestureCursorHandle } from "./GestureCursorEngine.tsx";
import { getSessionThumbnail, recordSessionThumbnail } from "./host-helpers.ts";
import { liveNotesKey, liveStartOptions } from "./live-notes.ts";
import { warmLiveAgent } from "./live-warm.ts";
import { useLiveAudio } from "./use-live-audio.ts";

afterEach(() => {
  cleanup();
  setActiveCssZoom(1);
  useComputerDestStore.setState({
    liveDrafts: {},
    route: { view: "deck" },
    warmSessionIds: [],
    knownSessionIds: [],
    openingHostKey: null,
    hostSnapshots: {},
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const testI18n = createI18n("en");

const liveFixtureFrame = (frameSeq: number) => ({
  meta: {
    codec: "png_lossless" as const,
    flags: 0,
    geometryEpoch: 1,
    frameSeq,
    captureTsUs: frameSeq,
    width: 1440,
    height: 900,
    payloadLen: 1,
  },
  payload: new Uint8Array([1]),
});

function TestHarness({
  children,
  onReady,
  platformOverrides,
  customizeClient,
}: {
  children: React.ReactNode;
  onReady?: (api: ShellApi) => void;
  platformOverrides?: Partial<WorkbenchPlatform>;
  customizeClient?: (client: ReturnType<typeof createFixtureClient>) => void;
}) {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  customizeClient?.(client);
  const store = createHostStore(client, { reconnectDelayMs: 10 });
  const ui = createUiStore(null);
  const platform: WorkbenchPlatform = {
    ...webPlatform(),
    haptics: { impact: vi.fn(), notify: vi.fn() },
    ...platformOverrides,
  };

  useEffect(() => {
    store.start();
    return () => {
      store.stop();
    };
  }, [store]);

  function Inner() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: {
        workbench: workbenchDest(),
      } as ShellApi["dests"],
      t: (k, values) => translate(testI18n, k, values),
      actions: createWorkbenchActions,
    });
    onReady?.(api);
    return (
      <ShellContext.Provider value={api}>
        {children}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  return (
    <I18nProvider i18n={testI18n}>
      <HostProvider store={store}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
}

describe("Computer V2 Workbench UI & Gesture-Cursor", () => {
  it("ComputerCanvas coalesces decoded frames, preserves snapshot detail, and recovers at a keyframe", async () => {
    const closeSpy = vi.fn();
    const configureSpy = vi.fn();
    const decoderClosed = vi.fn();
    let decodeQueueSize = 0;
    let delayDecodeOutput = false;
    let viewportWidth = 640;
    let viewportHeight = 360;
    let rafId = 0;
    const pendingRafs = new Map<number, FrameRequestCallback>();
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      pendingRafs.set(++rafId, callback);
      return rafId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => pendingRafs.delete(id));
    vi.stubGlobal("devicePixelRatio", 1);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, viewportWidth, viewportHeight),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((callback) =>
      callback(new Blob(["snapshot"], { type: "image/png" })),
    );
    const present = (timestamp = 0) =>
      act(() => {
        const callbacks = [...pendingRafs.values()];
        pendingRafs.clear();
        for (const callback of callbacks) callback(timestamp);
      });
    let capturedOutput: ((frame: VideoFrame) => void) | null = null;
    const emitDecoded = (timestamp: number) =>
      capturedOutput?.({
        timestamp,
        displayWidth: 640,
        displayHeight: 360,
        codedWidth: 640,
        codedHeight: 360,
        close: closeSpy,
      } as unknown as VideoFrame);
    class MockVideoDecoder {
      state = "configured";
      get decodeQueueSize() {
        return decodeQueueSize;
      }
      constructor(init: { output: (f: VideoFrame) => void }) {
        capturedOutput = init.output;
      }
      static async isConfigSupported() {
        return { supported: true };
      }
      configure(config: VideoDecoderConfig) {
        configureSpy(config);
      }
      decode(chunk: { init: EncodedVideoChunkInit }) {
        if (!delayDecodeOutput) emitDecoded(chunk.init.timestamp);
      }
      close() {
        decoderClosed();
        this.state = "closed";
      }
    }
    vi.stubGlobal("VideoDecoder", MockVideoDecoder);
    vi.stubGlobal(
      "EncodedVideoChunk",
      class {
        init: unknown;
        constructor(init: unknown) {
          this.init = init;
        }
      },
    );
    const drawImage = vi.fn();
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);

    const ref = createRef<ComputerCanvasHandle>();
    const onStats = vi.fn();
    const onFramePresented = vi.fn();
    const requestIdr = vi.fn();
    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} onStats={onStats} onRequestIdr={requestIdr} onFramePresented={onFramePresented} />
      </I18nProvider>,
    );

    const sps = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x34]);
    const push = (frameSeq: number, flags: number) =>
      ref.current?.pushFrame(
        {
          codec: "h264_annexb",
          flags,
          frameSeq,
          geometryEpoch: 1,
          width: 640,
          height: 360,
          payloadLen: sps.length,
          captureTsUs: 1000 * frameSeq,
        },
        sps,
      );
    act(() => push(1, COMPUTER_FRAME_FLAG_KEYFRAME));

    await waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(getContext).toHaveBeenCalledWith("2d", { alpha: false });
    expect(onStats).toHaveBeenCalledWith(expect.objectContaining({ fps: 1, width: 640, height: 360 }));
    expect(configureSpy).toHaveBeenCalledWith(expect.objectContaining({ codec: "avc1.640034" }));
    act(() => {
      push(3, 0);
      push(4, 0);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(requestIdr).toHaveBeenCalledExactlyOnceWith("loss");
    act(() => {
      push(5, COMPUTER_FRAME_FLAG_KEYFRAME);
      push(6, 0);
      delayDecodeOutput = true;
      push(7, 0);
      delayDecodeOutput = false;
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    present();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 6000 });
    expect(onFramePresented.mock.calls.map(([info]) => info.frameSeq)).toEqual([1, 6]);
    now.mockReturnValue(20);
    act(() => emitDecoded(7000));
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 7000 });
    expect(closeSpy).toHaveBeenCalledTimes(4);
    decodeQueueSize = 12;
    act(() => {
      push(8, 0);
      push(9, COMPUTER_FRAME_FLAG_KEYFRAME);
    });
    expect(requestIdr).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(decoderClosed).not.toHaveBeenCalled();
    decodeQueueSize = 0;
    act(() => push(10, COMPUTER_FRAME_FLAG_KEYFRAME));
    act(() => ref.current?.setMediaTrack(null));
    expect(decoderClosed).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(5);
    expect(pendingRafs.size).toBe(0);

    viewportWidth = 320;
    viewportHeight = 180;
    act(() => window.dispatchEvent(new Event("resize")));
    act(() => push(11, COMPUTER_FRAME_FLAG_KEYFRAME));
    await waitFor(() => expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 11000 }));
    expect(pendingRafs.size).toBe(0);
    expect(drawImage.mock.lastCall?.slice(1)).toEqual([0, 0, 320, 180]);
    expect(closeSpy).toHaveBeenCalledTimes(5);
    expect(await ref.current?.captureSnapshot()).toEqual({
      dataUrl: "data:image/png;base64,c25hcHNob3Q=",
      width: 640,
      height: 360,
    });

    viewportWidth = 640;
    viewportHeight = 360;
    act(() => window.dispatchEvent(new Event("resize")));
    expect(drawImage.mock.lastCall?.slice(1)).toEqual([0, 0, 640, 360]);
    expect(closeSpy).toHaveBeenCalledTimes(6);

    expect(ref.current?.getPlaybackFpsLimit()).toBeUndefined();
    for (let i = 0; i < 13; i++) present((i * 1000) / 60);
    expect(ref.current?.getPlaybackFpsLimit()).toBe(60);

    act(() => setActiveCssZoom(1.25));
    rerender(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} scaleMode="actual" onStats={onStats} onRequestIdr={requestIdr} />
      </I18nProvider>,
    );
    expect(container.querySelector("canvas")?.style.width).toBe("512px");
    expect(container.querySelector("canvas")?.style.height).toBe("288px");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    now.mockReturnValue(500);
    const drawsBeforeStall = drawImage.mock.calls.length;
    delayDecodeOutput = true;
    act(() => push(12, 0));
    now.mockReturnValue(625);
    await act(async () => vi.advanceTimersByTimeAsync(125));
    expect(decoderClosed).toHaveBeenCalledTimes(2);
    expect(requestIdr).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall);

    delayDecodeOutput = false;
    await act(async () => push(13, COMPUTER_FRAME_FLAG_KEYFRAME));
    expect(configureSpy).toHaveBeenLastCalledWith(expect.objectContaining({ hardwareAcceleration: "prefer-software" }));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 1);

    // Decode completion can arrive a few milliseconds early in a 60 Hz
    // interval. Present that frame immediately, then coalesce a true burst.
    now.mockReturnValue(639);
    act(() => push(14, 0));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 2);
    now.mockReturnValue(640);
    act(() => {
      push(15, 0);
      push(16, 0);
    });
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 2);
    now.mockReturnValue(653);
    present(653);
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 3);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 16000 });

    // The following frame is due by decoder cadence, even though the last
    // queued frame just drew in a refresh callback.
    now.mockReturnValue(656);
    act(() => push(17, 0));
    expect(drawImage).toHaveBeenCalledTimes(drawsBeforeStall + 4);
    expect(drawImage.mock.lastCall?.[0]).toMatchObject({ timestamp: 17000 });
  });

  it("ComputerCanvas discards an older lossless refresh that finishes after a newer image", async () => {
    let finishOlder: ((bitmap: ImageBitmap) => void) | undefined;
    const older = new Promise<ImageBitmap>((resolve) => {
      finishOlder = resolve;
    });
    const oldBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
    const newBitmap = { width: 800, height: 600, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal("createImageBitmap", vi.fn().mockReturnValueOnce(older).mockResolvedValueOnce(newBitmap));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);

    const ref = createRef<ComputerCanvasHandle>();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const push = (frameSeq: number) => {
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH,
          frameSeq,
          geometryEpoch: 1,
          width: 800,
          height: 600,
          payloadLen: 8,
          captureTsUs: 2000,
        },
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      );
    };
    act(() => {
      push(2);
      push(3);
    });
    await waitFor(() => expect(drawImage).toHaveBeenCalledExactlyOnceWith(newBitmap, 0, 0, 800, 600));
    await act(async () => finishOlder?.(oldBitmap));
    expect(oldBitmap.close).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it("ComputerCanvas composites a lossless region only onto its current geometry", async () => {
    const full = { width: 800, height: 600, close: vi.fn() };
    const region = { width: 80, height: 60, close: vi.fn() };
    const decode = vi.fn().mockResolvedValueOnce(full).mockResolvedValue(region);
    vi.stubGlobal("createImageBitmap", decode);
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const ref = createRef<ComputerCanvasHandle>();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const png = new Uint8Array([137, 80, 78, 71]);
    const send = (frameSeq: number, geometryEpoch: number, roi = false, x = 100) => {
      const payload = roi ? encodeComputerRoiPayload({ x, y: 90, fullWidth: 800, fullHeight: 600 }, png) : png;
      act(() =>
        ref.current?.pushFrame(
          {
            codec: "png_lossless",
            flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | (roi ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0),
            frameSeq,
            geometryEpoch,
            width: roi ? 80 : 800,
            height: roi ? 60 : 600,
            payloadLen: payload.length,
            captureTsUs: frameSeq * 100,
          },
          payload,
        ),
      );
    };
    send(1, 1);
    await waitFor(() => expect(drawImage).toHaveBeenCalledExactlyOnceWith(full, 0, 0, 800, 600));
    send(2, 1, true);
    await waitFor(() => expect(drawImage).toHaveBeenLastCalledWith(region, 100, 90, 80, 60));
    expect(decode.mock.lastCall?.[0].size).toBe(png.length);
    send(3, 1, true, 750);
    expect(decode).toHaveBeenCalledTimes(2);
    await act(async () => send(4, 2, true));
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("ComputerCanvas binds detail to the displayed worker frame across wrap, resize and reset", async () => {
    let deliver!: (data: unknown) => void;
    class TestWorker {
      onmessage?: (event: MessageEvent) => void;
      constructor() {
        deliver = (data) => this.onmessage?.(new MessageEvent("message", { data }));
      }
      postMessage() {}
      terminate() {}
    }
    vi.stubGlobal("Worker", TestWorker);
    vi.stubGlobal("OffscreenCanvas", class {});
    vi.stubGlobal("VideoDecoder", class {});
    const prototype = HTMLCanvasElement.prototype;
    const original = Object.getOwnPropertyDescriptor(prototype, "transferControlToOffscreen");
    Object.defineProperty(prototype, "transferControlToOffscreen", { configurable: true, value: () => ({}) });
    const drawImage = vi.fn();
    const onFramePresented = vi.fn();
    const decode = vi.fn().mockResolvedValue({ width: 80, height: 60, close: vi.fn() });
    vi.stubGlobal("createImageBitmap", decode);
    vi.spyOn(prototype, "getContext").mockReturnValue({
      drawImage,
      clearRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const ref = createRef<ComputerCanvasHandle>();
    try {
      render(
        <I18nProvider i18n={testI18n}>
          <ComputerCanvas ref={ref} onFramePresented={onFramePresented} />
        </I18nProvider>,
      );
      const push = (frameSeq: number, baseFrameSeq?: number, generation = 8) => {
        const detail = baseFrameSeq !== undefined;
        const bytes = new Uint8Array([1]);
        const payload = detail
          ? encodeComputerRoiPayload({ x: 10, y: 10, fullWidth: 800, fullHeight: 600 }, bytes)
          : bytes;
        const meta = {
          ...liveFixtureFrame(frameSeq).meta,
          codec: detail ? ("png_lossless" as const) : ("h264_annexb" as const),
          flags: detail ? COMPUTER_FRAME_FLAG_ROI_REFRESH : COMPUTER_FRAME_FLAG_KEYFRAME,
          width: detail ? 80 : 800,
          height: detail ? 60 : 600,
          payloadLen: payload.length,
          version: 2,
          generation,
          baseFrameSeq: baseFrameSeq ?? 0,
        };
        ref.current?.pushFrame(meta, payload);
      };
      const present = (frameSeq: number, geometryEpoch = 1, generation = 0) =>
        deliver({
          type: "presented",
          generation,
          frameSeq,
          geometryEpoch,
          width: 800,
          height: 600,
          codec: "h264_annexb",
          decodeMs: 2,
          coalesced: 0,
          queueSize: 0,
          presentWaitMs: 0,
        });
      act(() => {
        push(0xfffffffe);
        present(0xfffffffe);
      });
      await act(async () => push(0xffffffff, 0xfffffffe));
      expect(drawImage).toHaveBeenCalledOnce();
      act(() => push(0));
      await act(async () => push(1, 0));
      expect(drawImage).toHaveBeenCalledOnce();
      act(() => present(0));
      await act(async () => push(2, 0xfffffffe));
      await act(async () => push(3, 0, 7));
      expect(decode).toHaveBeenCalledTimes(2);
      await act(async () => push(4, 0));
      expect(drawImage).toHaveBeenCalledTimes(2);
      onFramePresented.mockClear();
      act(() => {
        present(5, 2);
        ref.current?.clearFrame?.();
        push(1);
        present(6);
      });
      expect(onFramePresented).not.toHaveBeenCalled();
      act(() => present(1, 1, 1));
      expect(onFramePresented).toHaveBeenCalledExactlyOnceWith({ frameSeq: 1, decodeMs: 2 });
      const surface = document.querySelector<HTMLCanvasElement>(".comp-worker-canvas");
      if (!surface) throw new Error("Missing worker canvas");
      surface.width = 800;
      surface.height = 600;
      act(() => ref.current?.setMediaTrack(null));
      expect(drawImage).toHaveBeenLastCalledWith(surface, 0, 0);
      const still = document.querySelector(".comp-viewport-transform canvas");
      expect(still).toMatchObject({ width: 800, height: 600 });
      act(() => ref.current?.clearFrame?.());
      expect(still).toMatchObject({ width: 0, height: 0 });
    } finally {
      if (original) Object.defineProperty(prototype, "transferControlToOffscreen", original);
      else Reflect.deleteProperty(prototype, "transferControlToOffscreen");
    }
  });

  it("ComputerCanvas keeps the viewport surface stable and exports a full-size composite", async () => {
    const full = { width: 800, height: 600, close: vi.fn() };
    const patch = { width: 80, height: 60, close: vi.fn() };
    vi.stubGlobal("devicePixelRatio", 1);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValueOnce(full).mockResolvedValue(patch));
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) =>
      done(new Blob(["png"], { type: "image/png" })),
    );
    const ref = createRef<ComputerCanvasHandle>();
    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    const canvas = container.querySelector("canvas");
    const push = (frameSeq: number, fullWidth?: number) => {
      const data = new Uint8Array([1]);
      const payload = fullWidth ? encodeComputerRoiPayload({ x: 100, y: 90, fullWidth, fullHeight: 600 }, data) : data;
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: COMPUTER_FRAME_FLAG_LOSSLESS_REFRESH | (fullWidth ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0),
          width: fullWidth ? 80 : 800,
          height: fullWidth ? 60 : 600,
          geometryEpoch: 1,
          frameSeq,
          payloadLen: payload.length,
          captureTsUs: frameSeq,
        },
        payload,
      );
    };
    await act(async () => push(1));
    expect(canvas).toMatchObject({ width: 400, height: 300 });
    expect(full.close).not.toHaveBeenCalled();
    await act(async () => push(2, 960));
    expect(drawImage).toHaveBeenCalledTimes(1);
    await act(async () => push(3, 800));
    expect(full.close).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledWith(patch, 100, 90, 80, 60);
    expect(drawImage).toHaveBeenLastCalledWith(patch, 50, 45, 40, 30);
    expect(canvas).toMatchObject({ width: 400, height: 300 });
    expect(await ref.current?.captureSnapshot()).toMatchObject({ width: 800, height: 600 });
    rerender(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} scaleMode="actual" />
      </I18nProvider>,
    );
    expect(drawImage).toHaveBeenLastCalledWith(expect.any(HTMLCanvasElement), 0, 0, 800, 600);
    expect(canvas).toMatchObject({ width: 800, height: 600 });
  });

  it("ComputerCanvas drops late full and regional decodes when newer motion arrives, including across sequence wrap", async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    const resolutions: ((image: object) => void)[] = [];
    const decode = vi.fn(() => new Promise((resolve) => resolutions.push(resolve)));
    vi.stubGlobal("createImageBitmap", decode);
    vi.stubGlobal("VideoDecoder", undefined);
    const ref = createRef<ComputerCanvasHandle>();
    const unavailable = vi.fn();
    render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} onDecoderUnavailable={unavailable} />
      </I18nProvider>,
    );
    const push = (frameSeq: number, kind: "video" | "full" | "roi", geometryEpoch = 4) => {
      const data = new Uint8Array([1]);
      const roi = kind === "roi";
      const payload = roi ? encodeComputerRoiPayload({ x: 20, y: 20, fullWidth: 800, fullHeight: 600 }, data) : data;
      ref.current?.pushFrame(
        {
          codec: kind === "video" ? "h264_annexb" : "png_lossless",
          flags: roi ? COMPUTER_FRAME_FLAG_ROI_REFRESH : 0,
          geometryEpoch,
          frameSeq,
          width: roi ? 80 : 800,
          height: roi ? 60 : 600,
          captureTsUs: 1,
          payloadLen: payload.length,
        },
        payload,
      );
    };
    const base = { width: 800, height: 600, close: vi.fn() };
    await act(async () => {
      push(0xfffffffd, "full");
      resolutions.shift()?.(base);
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    const patch = { width: 80, height: 60, close: vi.fn() };
    await act(async () => {
      push(0xfffffffe, "roi");
      push(0xffffffff, "video");
      resolutions.shift()?.(patch);
    });
    const stale = { ...base, close: vi.fn() };
    await act(async () => {
      push(0, "full");
      push(1, "video");
      resolutions.shift()?.(stale);
    });
    expect(unavailable).toHaveBeenCalledTimes(2);
    expect(patch.close).toHaveBeenCalledTimes(1);
    expect(stale.close).toHaveBeenCalledTimes(1);
    await act(async () => {
      push(0, "full");
      push(2, "full", 3);
      push(3, "roi");
    });
    expect(decode).toHaveBeenCalledTimes(3);
    await act(async () => {
      push(4, "full");
      resolutions.shift()?.({ ...base, width: 799 });
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    await act(async () => {
      ref.current?.setMediaTrack(null);
      push(0, "full", 1);
      resolutions.shift()?.(base);
    });
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it("ComputerCanvas clears retained surfaces and invalidates outstanding exports and old RTC callbacks on revocation", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 75));
    const full = { width: 800, height: 600, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(full));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const exports: BlobCallback[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => {
      exports.push(done);
    });
    const ref = createRef<ComputerCanvasHandle>();
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <ComputerCanvas ref={ref} />
      </I18nProvider>,
    );
    await act(async () =>
      ref.current?.pushFrame(
        {
          codec: "png_lossless",
          flags: 0,
          geometryEpoch: 3,
          frameSeq: 1,
          width: 800,
          height: 600,
          payloadLen: 1,
          captureTsUs: 1,
        },
        new Uint8Array([1]),
      ),
    );
    const snapshot = ref.current?.captureSnapshot();
    const thumb = ref.current?.captureThumbnail();
    expect(exports).toHaveLength(2);
    act(() => ref.current?.clearFrame?.());
    expect(full.close).toHaveBeenCalledOnce();
    expect(container.querySelector("canvas")).toMatchObject({ width: 0, height: 0 });
    for (const done of exports) done(new Blob(["retired"]));
    expect(await snapshot).toBeNull();
    expect(await thumb).toBeNull();
    const video = container.querySelector("video")!;
    const callbacks: VideoFrameRequestCallback[] = [];
    Object.defineProperties(video, {
      srcObject: { value: null, writable: true },
      play: { value: () => Promise.resolve() },
      requestVideoFrameCallback: { value: (cb: VideoFrameRequestCallback) => callbacks.push(cb) },
      cancelVideoFrameCallback: { value: vi.fn() },
      readyState: { value: 4 },
      videoWidth: { value: 800 },
      videoHeight: { value: 600 },
    });
    const track = {} as MediaStreamTrack;
    act(() => ref.current?.setMediaTrack(track, {} as MediaStream));
    act(() => callbacks[0]?.(0, {} as VideoFrameCallbackMetadata));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-video-active")).toBe("true");
    act(() => {
      ref.current?.clearFrame?.();
      ref.current?.setMediaTrack(track, {} as MediaStream);
      callbacks[1]?.(0, {} as VideoFrameCallbackMetadata);
    });
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("false");
    act(() => ref.current?.clearFrame?.());
    expect(video.srcObject).toBeNull();
    expect(await ref.current?.captureSnapshot()).toBeNull();
  });

  it("GestureCursorEngine forwards CJK IME compositionend, desktop mouse, and Emergency Stop shortcuts", () => {
    const onSendAction = vi.fn();
    const onEmergencyStop = vi.fn();
    const onHitTest = vi.fn();

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          interactive
          geometryEpoch={3}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1280}
          frameHeight={720}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={onHitTest}
          onEmergencyStop={onEmergencyStop}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );

    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    expect(surface.dataset.computerSwipeLock).toBe("true");

    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({
        x: 100,
        y: 80,
        width: 800,
        height: 600,
      }),
    );
    const tap = (x: number, y: number) => {
      const event = { pointerType: "mouse", pointerId: 1, button: 0, clientX: x, clientY: y };
      fireEvent.pointerDown(surface, event);
      fireEvent.pointerUp(surface, event);
    };
    tap(300, 120);
    expect(onSendAction).not.toHaveBeenCalled();
    expect(surface.hasAttribute("data-desktop-cursor")).toBe(false);
    // Desktop mouse mode uses native OS hardware cursor (never cursor: none) so the pointer never disappears.
    expect(surface.style.cursor).toBe("default");
    tap(300, 380);
    expect(surface.hasAttribute("data-desktop-cursor")).toBe(true);
    expect(surface.style.cursor).not.toBe("none");
    expect(container.querySelector(".comp-local-cursor")).toBeNull();
    expect(onSendAction).toHaveBeenCalledExactlyOnceWith({
      kind: "click",
      nx: 0.25,
      ny: 0.5,
      geometryEpoch: 3,
      button: "left",
      clickCount: 1,
    });
    expect(container.querySelector(".comp-ripple")?.getAttribute("style")).toContain("left: 25%");
    const start = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 300, clientY: 380 };
    fireEvent.pointerDown(surface, start);
    expect(surface.hasAttribute("data-desktop-pressed")).toBe(true);
    fireEvent.pointerCancel(surface, start);
    fireEvent.pointerUp(surface, start);
    expect(surface.hasAttribute("data-desktop-pressed")).toBe(false);
    expect(onSendAction).toHaveBeenCalledTimes(1);

    const ime = container.querySelector(".comp-ime-bridge") as HTMLInputElement;
    expect(document.activeElement).toBe(ime);
    fireEvent.compositionStart(ime);
    ime.value = "你好世界";
    fireEvent.compositionEnd(ime);
    expect(onSendAction).toHaveBeenCalledWith({ kind: "text", text: "你好世界" });

    // ⌘⇧. triggers Emergency Stop immediately
    fireEvent.keyDown(surface, { key: ".", ...primaryModifier(), shiftKey: true });
    expect(onEmergencyStop).toHaveBeenCalledTimes(1);

    // 3x Escape triggers Emergency Stop
    fireEvent.keyDown(surface, { key: "Escape" });
    fireEvent.keyDown(surface, { key: "Escape" });
    fireEvent.keyDown(surface, { key: "Escape" });
    expect(onEmergencyStop).toHaveBeenCalledTimes(2);
  });

  it("GestureCursorEngine caches cursor.hit_test by elementRect and handles touch taps + haptics", () => {
    const onSendAction = vi.fn();
    const onHitTest = vi.fn();
    const haptics = { impact: vi.fn(), notify: vi.fn() };
    const ref = createRef<GestureCursorHandle>();

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive
          geometryEpoch={1}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint
          zoom={1}
          panX={0}
          panY={0}
          haptics={haptics}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={onHitTest}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );

    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1000,
      height: 1000,
      right: 1000,
      bottom: 1000,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => setActiveCssZoom(1.25));
    expect(container.querySelector<HTMLElement>(".comp-video-overlay")?.style.width).toBe("800px");

    // Push cached elementRect around cursor (0.5, 0.5) -> desktop hover inside same rect should skip hit_test
    act(() => {
      ref.current?.pushHitResult({
        shape: "pointer",
        role: "AXButton",
        elementRect: { nx: 0.4, ny: 0.4, nw: 0.2, nh: 0.2 },
        interactive: true,
      });
    });

    fireEvent.pointerMove(surface, { pointerId: 1, pointerType: "mouse", clientX: 480, clientY: 480 });
    expect(onHitTest).not.toHaveBeenCalled();

    // Touch tap triggers left click + light haptic
    fireEvent.pointerDown(surface, { pointerId: 2, pointerType: "touch", clientX: 500, clientY: 500 });
    fireEvent.pointerUp(surface, { pointerId: 2, pointerType: "touch", clientX: 500, clientY: 500 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "click", button: "left", clickCount: 1 }),
    );
    expect(haptics.impact).toHaveBeenCalledWith("light");
  });

  it("commits direct touch drag on release and keeps two-finger gestures on their chosen path", () => {
    const send = vi.fn();
    const zoom = vi.fn();
    const ref = createRef<GestureCursorHandle>();
    let bounds = new DOMRect(0, 0, 1000, 1000);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => bounds);
    let frame: FrameRequestCallback | null = null;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frame = callback;
      return 1;
    });
    const present = () => act(() => frame?.(performance.now()));
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive
          geometryEpoch={1}
          touchMode="direct"
          mobileSettings={{ ...DEFAULT_COMPUTER_SETTINGS.mobile, inertialScroll: false }}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={zoom}
          onSendAction={send}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    const contact = (pointerId: number, clientX: number, clientY: number) => ({
      pointerType: "touch",
      pointerId,
      clientX,
      clientY,
    });

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerMove(surface, contact(1, 400, 450));
    expect(send).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, contact(1, 600, 700));
    expect(send).toHaveBeenCalledWith({
      kind: "drag",
      button: "left",
      fromNx: 0.2,
      fromNy: 0.3,
      toNx: 0.6,
      toNy: 0.7,
      geometryEpoch: 1,
    });
    send.mockClear();
    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerMove(surface, contact(1, 400, 450));
    fireEvent.pointerCancel(surface, contact(1, 400, 450));
    fireEvent.pointerUp(surface, contact(1, 600, 700));
    expect(send).not.toHaveBeenCalled();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerUp(surface, contact(1, 1020, 450));
    expect(send).not.toHaveBeenCalled();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    bounds = new DOMRect(0, 0, 900, 1000);
    fireEvent.pointerUp(surface, contact(1, 600, 450));
    expect(send).not.toHaveBeenCalled();
    bounds = new DOMRect(0, 0, 1000, 1000);

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerUp(surface, contact(1, 600, 450));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "drag", toNx: 0.6, toNy: 0.45 }));
    send.mockClear();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerDown(surface, contact(2, 400, 300));
    fireEvent.pointerMove(surface, contact(1, 200, 333));
    fireEvent.pointerMove(surface, contact(2, 400, 333));
    present();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ kind: "wheel", dx: 0, dy: 160 }));
    expect(zoom).not.toHaveBeenCalled();
    fireEvent.pointerUp(surface, contact(2, 400, 333));
    fireEvent.pointerMove(surface, contact(1, 350, 490));
    expect(ref.current?.getCursorContext()).toMatchObject({ nx: 0.2, ny: 0.3 });
    fireEvent.pointerUp(surface, contact(1, 350, 490));
    send.mockClear();

    fireEvent.pointerDown(surface, contact(1, 200, 300));
    fireEvent.pointerDown(surface, contact(2, 400, 300));
    fireEvent.pointerMove(surface, contact(1, 150, 300));
    fireEvent.pointerMove(surface, contact(2, 450, 300));
    present();
    expect(zoom).toHaveBeenLastCalledWith(1.5, expect.any(Number), expect.any(Number));
    fireEvent.pointerMove(surface, contact(1, 150, 350));
    fireEvent.pointerMove(surface, contact(2, 450, 350));
    present();
    expect(zoom).toHaveBeenLastCalledWith(1.5, expect.any(Number), expect.any(Number));
    fireEvent.pointerUp(surface, contact(1, 150, 350));
    fireEvent.pointerUp(surface, contact(2, 450, 350));
    present();
    expect(send).not.toHaveBeenCalled();
  });

  it("FloatingGestureDock supports Sticky Modifiers (1-tap latch, 2-tap lock) and key dispatch", () => {
    const onStickyChange = vi.fn();
    const onSendKey = vi.fn();
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);

    const { rerender } = render(
      <I18nProvider i18n={testI18n}>
        <FloatingGestureDock
          expanded
          side="right"
          sessionState="human_control"
          touchMode="touchpad"
          stickyModifiers={DEFAULT_STICKY_MODIFIERS}
          onToggleExpand={() => {}}
          onOpenActions={() => {}}
          onToggleKeyboard={() => {}}
          onResetZoom={() => {}}
          onEmergencyStop={() => {}}
          onStickyModifiersChange={onStickyChange}
          onSendKey={onSendKey}
        />
      </I18nProvider>,
    );

    expect(screen.queryByRole("button", { name: /Command/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Keyboard shortcuts" }));
    const cmdBtn = screen.getByRole("button", { name: /Command/i });
    fireEvent.click(cmdBtn);
    expect(onStickyChange).toHaveBeenCalledWith(expect.objectContaining({ meta: "latched" }));

    rerender(
      <I18nProvider i18n={testI18n}>
        <FloatingGestureDock
          expanded
          side="right"
          sessionState="human_control"
          touchMode="touchpad"
          stickyModifiers={{ ...DEFAULT_STICKY_MODIFIERS, meta: "latched" }}
          onToggleExpand={() => {}}
          onOpenActions={() => {}}
          onToggleKeyboard={() => {}}
          onResetZoom={() => {}}
          onEmergencyStop={() => {}}
          onStickyModifiersChange={onStickyChange}
          onSendKey={onSendKey}
        />
      </I18nProvider>,
    );
    now.mockReturnValue(1100);
    fireEvent.click(screen.getByRole("button", { name: /Command/i }));
    expect(onStickyChange).toHaveBeenCalledWith(expect.objectContaining({ meta: "locked" }));

    fireEvent.click(screen.getByRole("button", { name: "Esc" }));
    expect(onSendKey).toHaveBeenCalledWith("Escape", undefined, undefined);
  });

  it("FloatingGestureDock preserves persistent sheet for exit transitions, supports swipe-down collapse and edge drag snap", () => {
    const onToggleExpand = vi.fn();
    const onReposition = vi.fn();

    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <div className="comp-stage-frame">
          <FloatingGestureDock
            expanded
            side="right"
            offsetY={0}
            sessionState="human_control"
            touchMode="touchpad"
            stickyModifiers={DEFAULT_STICKY_MODIFIERS}
            onToggleExpand={onToggleExpand}
            onReposition={onReposition}
            onOpenActions={() => {}}
            onToggleKeyboard={() => {}}
            onResetZoom={() => {}}
            onEmergencyStop={() => {}}
            onStickyModifiersChange={() => {}}
            onSendKey={() => {}}
          />
        </div>
      </I18nProvider>,
    );

    const sheetWrap = container.querySelector<HTMLElement>(".comp-fdock-sheet-wrap");
    expect(sheetWrap?.dataset.open).toBe("true");

    // Swipe down on the grab handle collapses smoothly
    const grab = screen.getByRole("button", { name: /Drag down to collapse/i });
    fireEvent.pointerDown(grab, { pointerId: 1, clientY: 500 });
    fireEvent.pointerMove(grab, { pointerId: 1, clientY: 552 });
    fireEvent.pointerUp(grab, { pointerId: 1, clientY: 552 });
    expect(onToggleExpand).toHaveBeenCalledTimes(1);

    // Collapsed state keeps sheet mounted with data-open="false" for exit transition
    rerender(
      <I18nProvider i18n={testI18n}>
        <div className="comp-stage-frame">
          <FloatingGestureDock
            expanded={false}
            side="right"
            offsetY={0}
            sessionState="human_control"
            touchMode="touchpad"
            stickyModifiers={DEFAULT_STICKY_MODIFIERS}
            onToggleExpand={onToggleExpand}
            onReposition={onReposition}
            onOpenActions={() => {}}
            onToggleKeyboard={() => {}}
            onResetZoom={() => {}}
            onEmergencyStop={() => {}}
            onStickyModifiersChange={() => {}}
            onSendKey={() => {}}
          />
        </div>
      </I18nProvider>,
    );
    expect(container.querySelector<HTMLElement>(".comp-fdock-sheet-wrap")?.dataset.open).toBe("false");

    // Drag resting pill to left half snaps to side="left" with clamped vertical offset
    const stage = container.querySelector<HTMLElement>(".comp-stage-frame");
    expect(stage).toBeTruthy();
    if (stage) {
      vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
        left: 0,
        top: 0,
        width: 390,
        height: 844,
        right: 390,
        bottom: 844,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    }
    const pill = container.querySelector<HTMLElement>(".comp-fdock-pill");
    expect(pill).toBeTruthy();
    if (pill) {
      fireEvent.pointerDown(pill, { pointerId: 2, clientX: 350, clientY: 760 });
      fireEvent.pointerMove(pill, { pointerId: 2, clientX: 80, clientY: 680 });
      fireEvent.pointerUp(pill, { pointerId: 2, clientX: 80, clientY: 680 });
    }
    expect(onReposition).toHaveBeenCalledWith("left", -80);
  });

  it("cycles through Direct, Touchpad, and Pan & Zoom from the floating gesture dock", async () => {
    vi.stubGlobal("innerWidth", 390);
    const { container } = render(
      <TestHarness>
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Expand gesture dock" }));
    const dock = screen.getByRole("toolbar", { name: "Expand gesture dock" });
    const modeToggle = within(dock).getByRole("button", { name: "Touch mode" });

    for (const [mode, label] of [
      ["direct", "Direct"],
      ["touchpad", "Touchpad"],
      ["pan_zoom", "Pan & Zoom"],
    ]) {
      expect(modeToggle.textContent).toBe(label);
      expect(container.querySelector("[data-touch-mode]")?.getAttribute("data-touch-mode")).toBe(mode);
      fireEvent.click(modeToggle);
    }
    expect(modeToggle.textContent).toBe("Direct");
  });

  it("reads status and targets once across StrictMode remounts, then once per explicit refresh", async () => {
    const reads = vi.fn();
    const targets = vi.fn();
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          const status = computer.status.bind(computer);
          const list = computer.listTargets.bind(computer);
          computer.status = (...args) => {
            reads();
            return status(...args);
          };
          computer.listTargets = (...args) => {
            targets();
            return list(...args);
          };
        }}
      >
        <StrictMode>
          <ComputerWizard close={vi.fn()} liveSubMode="guide" />
        </StrictMode>
      </TestHarness>,
    );
    await screen.findByRole("radio", { name: /Ramulus Preview/ });
    expect(reads).toHaveBeenCalledOnce();
    expect(targets).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(targets).toHaveBeenCalledTimes(2));
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("offers a localized retry on a failed status check without sharing on recovery", async () => {
    const opened = vi.fn();
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          vi.spyOn(computer, "status").mockRejectedValueOnce(
            new HostRequestError(503, "gateway_unavailable", "Upstream proxy details"),
          );
          vi.spyOn(computer, "openSession").mockImplementation(opened);
        }}
      >
        <ComputerWizard close={vi.fn()} liveSubMode="guide" />
      </TestHarness>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(testI18n.t("err.serviceUnavailable"));
    expect(screen.queryByText(/Sharing enables Live/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("radio", { name: /Ramulus Preview/ });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Share" }).disabled).toBe(true);
    expect(opened).not.toHaveBeenCalled();
  });

  it("opens only the selected live window and clears a stale selection after refresh", async () => {
    const opened = vi.fn();
    let hasWindow = true;
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          const list = client.computer.listTargets;
          vi.spyOn(client.computer, "listTargets").mockImplementation(async () =>
            (await list()).filter((target) => hasWindow || target.kind !== "window"),
          );
        }}
      >
        <ComputerWizard close={vi.fn()} onOpened={opened} initialStep="target" />
      </TestHarness>,
    );
    const target = await screen.findByRole("radio", { name: /Ramulus Preview/i });
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    expect(screen.getByRole("radio", { name: /Studio Display.*Entire display/i })).toBeTruthy();
    const start = screen.getByRole("button", { name: /Open Session/i }) as HTMLButtonElement;
    expect(start.disabled).toBe(true);
    fireEvent.click(target);
    expect(start.disabled).toBe(false);
    hasWindow = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(screen.queryByRole("radio", { name: /Ramulus Preview/i })).toBeNull());
    expect(start.disabled).toBe(true);
    expect(opened).not.toHaveBeenCalled();
    hasWindow = true;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/i }));
    fireEvent.click(start);
    await waitFor(() => expect(opened).toHaveBeenCalledWith(expect.objectContaining({ targetId: "win:101" })));
  });

  it("shows windows first in Live and clears the choice after changing scope or window owner", async () => {
    let pid = 4210;
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          const list = client.computer.listTargets.bind(client.computer);
          client.computer.listTargets = async (options) =>
            (await list(options)).map((target) =>
              target.kind === "window" ? { ...target, pid, label: `Preview ${pid}` } : target,
            );
        }}
      >
        <ComputerWizard close={vi.fn()} liveSubMode="guide" />
      </TestHarness>,
    );
    const first = await screen.findByRole("radio", { name: /Preview 4210/ });
    expect(container.querySelector(".wiz-rail")).toBeNull();
    expect(screen.queryByRole("radio", { name: /Studio Display/ })).toBeNull();
    const share = screen.getByRole("button", { name: "Share" }) as HTMLButtonElement;
    fireEvent.click(first);
    expect(share.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Entire display" }));
    expect(share.disabled).toBe(true);
    expect(screen.queryByRole("radio", { name: /Preview 4210/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Studio Display/ }));
    expect(share.disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Windows" }));
    expect(share.disabled).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: /Preview 4210/ }));
    pid = 4211;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("radio", { name: /Preview 4211/ })).getAttribute("aria-checked")).toBe("false");
    expect(share.disabled).toBe(true);
  });

  it("requires a fresh selection when another display becomes primary and keeps custom display names", async () => {
    let primary = 1;
    render(
      <TestHarness
        customizeClient={(client) => {
          const list = client.computer.listTargets.bind(client.computer);
          client.computer.listTargets = async (options) => {
            const display = (await list(options)).find((target) => target.kind === "display")!;
            return [
              { ...display, id: "primary", displayId: primary, label: "Primary Display (1440x900)" },
              { ...display, id: "display:3", displayId: 3, label: "Display 3 (1440x900)" },
              display,
            ];
          };
        }}
      >
        <ComputerWizard close={vi.fn()} liveSubMode="guide" />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: /Main display/ }));
    expect(screen.getByRole("radio", { name: /Display 3/ }).textContent).not.toContain("(1440x900)");
    expect(screen.getByRole("radio", { name: /Studio Display/ })).toBeTruthy();
    const share = screen.getByRole("button", { name: "Share" }) as HTMLButtonElement;
    expect(share.disabled).toBe(false);
    primary = 2;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /Main display/ }).getAttribute("aria-checked")).toBe("false"),
    );
    expect(share.disabled).toBe(true);
  });

  it("keeps Live opt-in and Act behind a confirmed target, preserving existing privacy choices", async () => {
    const opened = vi.fn();
    const save = vi.fn();
    const start = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const computer = client.computer;
          const settings = {
            ...DEFAULT_COMPUTER_SETTINGS,
            live: { ...DEFAULT_COMPUTER_SETTINGS.live, voiceBargeIn: false, aiVisionMaxFps: 3 },
          };
          vi.spyOn(computer, "getSettings").mockResolvedValue(settings);
          const apply = computer.updateSettings.bind(computer);
          computer.updateSettings = async (next) => {
            save(next);
            return apply(next);
          };
          const loop = computer.startLiveLoop?.bind(computer);
          if (!loop) throw new Error("Missing fixture loop");
          computer.startLiveLoop = async (id, req) => {
            start(id, req);
            return loop(id, req);
          };
        }}
      >
        <ComputerWizard close={vi.fn()} onOpened={opened} liveSubMode="act" workspaceId="ws-picked" />
      </TestHarness>,
    );
    const target = await screen.findByRole("radio", { name: /Ramulus Preview/i });
    const share = screen.getByRole("button", { name: "Share" }) as HTMLButtonElement;
    expect(share.disabled).toBe(true);
    fireEvent.click(target);
    expect(save).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(share);
    await waitFor(() =>
      expect(opened).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceId: "ws-picked",
          targetId: "win:101",
          mode: "live",
          liveSubMode: "act",
        }),
      ),
    );
    expect(save).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true, voiceBargeIn: false, aiVisionMaxFps: 3 },
      }),
    );
    expect(start).toHaveBeenCalledOnce();
  });

  it("explains the device opt-in and reports a failed share separately from a successful enable", async () => {
    const close = vi.fn();
    const open = vi.fn().mockRejectedValue(new Error("Window unavailable"));
    const enable = vi.fn(async (next: typeof DEFAULT_COMPUTER_SETTINGS) => next);
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          vi.spyOn(computer, "getSettings").mockResolvedValue(DEFAULT_COMPUTER_SETTINGS);
          vi.spyOn(computer, "updateSettings").mockImplementation(enable);
          vi.spyOn(computer, "openSession").mockImplementation(open);
        }}
      >
        <ComputerWizard close={close} liveSubMode="guide" workspaceId="w-book" />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }));
    expect(screen.getByText(/Sharing enables Live on this computer/)).toBeTruthy();
    expect(enable).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Live is now enabled.");
    expect(open).toHaveBeenCalledTimes(1);
    expect(enable).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it("rechecks the entry scope after an asynchronous settings read before granting or sharing", async () => {
    const close = vi.fn();
    const allowed = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const update = vi.fn();
    const open = vi.fn();
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          vi.spyOn(computer, "getSettings").mockResolvedValue(DEFAULT_COMPUTER_SETTINGS);
          vi.spyOn(computer, "updateSettings").mockImplementation(update);
          vi.spyOn(computer, "openSession").mockImplementation(open);
        }}
      >
        <ComputerWizard close={close} liveSubMode="guide" workspaceId="w-book" isLiveEntryCurrent={allowed} />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(update).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it("does not start the Live loop when the workspace binding expires during session creation", async () => {
    const started = vi.fn();
    const shown = vi.fn();
    const close = vi.fn();
    let current = true;
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          const open = computer.openSession.bind(computer);
          computer.openSession = async (...args) => {
            const session = await open(...args);
            current = false;
            return session;
          };
          vi.spyOn(computer, "startLiveLoop").mockImplementation(started);
        }}
      >
        <ComputerWizard
          close={close}
          onOpened={shown}
          liveSubMode="guide"
          workspaceId="w-book"
          isLiveEntryCurrent={() => current}
        />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/ }));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(current).toBe(false);
    expect(shown).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  });

  it("keeps Live off when the user cancels a quick start from Settings", async () => {
    const changed = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          vi.spyOn(client.computer, "updateSettings").mockImplementation(changed);
          vi.spyOn(client.computer, "openSession").mockImplementation(changed);
        }}
      >
        <ComputerSettingsSection connected />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Start Live" }));
    fireEvent.click(await screen.findByRole("radio", { name: /Ramulus Preview/i }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Share" })).toBeNull());
    expect(changed).not.toHaveBeenCalled();
    expect(screen.getByRole("switch", { name: "Enable Live Co-Presence" }).getAttribute("aria-checked")).toBe("false");
  });

  describe("ComputerWizard native permission guide", () => {
    function setup({
      status = "permissions-required",
      accessibility = false,
      screenRecording = false,
      host = "local",
    }: {
      status?: ComputerStatus["status"];
      accessibility?: boolean;
      screenRecording?: boolean;
      host?: "local" | "paired" | "view-only" | "removed";
    } = {}) {
      let current: ComputerStatus = {
        ready: status === "ready",
        status,
        version: "2",
        connected: true,
        platform: "darwin",
        arch: "arm64",
        encoders: [],
        capabilities: { pointerShape: true, backgroundInput: true },
        activeSessions: 0,
        message: null,
        permissions: { accessibility, screenRecording },
      };
      let guide: SystemPermissionGuideState = { active: false, phase: "idle", pane: null, queue: [] };
      const listeners = new Set<(next: SystemPermissionGuideState) => void>();
      const openDragGuide = vi.fn(async (options: SystemPermissionGuideOpenOptions) => {
        guide = { active: true, phase: "ready", pane: options.pane, queue: [...(options.queue ?? [])] };
        for (const listener of listeners) listener(guide);
        return true;
      });
      const inspect = vi.fn(
        async (): Promise<SystemPermissionsSnapshot> => ({
          platform: "darwin",
          checkedAt: Date.now(),
          canRelaunch: true,
          inheritsPrivacyEnvelope: true,
          permissions: [],
          dragTarget: {
            bundleName: "Test.app",
            isPackaged: true,
            supportedPermissions: ["accessibility", "screen_recording"],
          },
        }),
      );
      const getDragGuideState = vi.fn(async () => guide);
      const systemPermissions: WorkbenchSystemPermissionsAdapter = {
        getDragGuideState,
        inspect,
        openDragGuide,
        onDragGuideChange: (fn) => {
          listeners.add(fn);
          return () => {
            listeners.delete(fn);
          };
        },
        openSettings: vi.fn(),
        request: vi.fn(),
        testLocalNetwork: vi.fn(),
      };
      const openSystemPrivacySettings = vi.fn(async () => true);
      const opened = vi.fn();
      const enable = vi.fn();
      const start = vi.fn();
      const key = host === "paired" || host === "removed" ? "other-host" : "local";
      const result = render(
        <TestHarness
          platformOverrides={{ kind: "desktop", systemPermissions, openSystemPrivacySettings }}
          customizeClient={({ computer }) => {
            vi.spyOn(computer, "status").mockImplementation(async () => current);
            vi.spyOn(computer, "openSession").mockImplementation(opened);
            vi.spyOn(computer, "updateSettings").mockImplementation(enable);
            vi.spyOn(computer, "startLiveLoop").mockImplementation(start);
          }}
          onReady={({ host: store }) => {
            if (host !== "paired" && host !== "view-only") return;
            const source: HostSourceSummary = {
              key,
              reference: "grant",
              host: null,
              name: "Fixture",
              local: host === "view-only",
              enabled: true,
              path: null,
              observations: [],
              observedAt: null,
              capabilities: host === "view-only" ? ["read"] : ["computer"],
              authorization: null,
              paths: [],
              mode: "auto",
              connection: "live",
              error: null,
            };
            vi.spyOn(store, "getState").mockReturnValue({ ...store.getState(), hostSources: [source] });
          }}
        >
          <ComputerWizard close={vi.fn()} hostKey={key} liveSubMode="guide" />
        </TestHarness>,
      );
      return {
        result,
        opened,
        enable,
        start,
        openSystemPrivacySettings,
        getDragGuideState,
        inspect,
        openDragGuide,
        listeners,
        grant(ax: boolean, sr: boolean) {
          current = {
            ...current,
            ready: ax && sr,
            status: ax && sr ? "ready" : "permissions-required",
            permissions: { accessibility: ax, screenRecording: sr },
          };
          fireEvent.focus(window);
        },
      };
    }

    it.each(["ready", "not-installed", "paired", "view-only", "removed"] as const)(
      "keeps native permissions idle for %s",
      async (state) => {
        const wizard = setup(state === "ready" || state === "not-installed" ? { status: state } : { host: state });
        if (state === "ready") await screen.findByRole("radio", { name: /Ramulus Preview/ });
        else if (state === "not-installed") await screen.findByText("Not installed");
        else await screen.findByText(testI18n.t("computer.wizard.openSettingsManual"));
        expect(screen.queryByRole("button", { name: /Open System Settings/i })).toBeNull();
        expect(wizard.listeners.size).toBe(0);
        expect(wizard.getDragGuideState).not.toHaveBeenCalled();
        expect(wizard.inspect).not.toHaveBeenCalled();
        expect(wizard.openDragGuide).not.toHaveBeenCalled();
        expect(wizard.openSystemPrivacySettings).not.toHaveBeenCalled();
      },
    );

    it.each(["accessibility", "screen_recording"] as const)(
      "offers only missing %s and returns to Guide without selecting or sharing a window",
      async (pane) => {
        const wizard = setup({ accessibility: pane !== "accessibility", screenRecording: pane !== "screen_recording" });
        const button = await screen.findByRole("button", { name: /Open System Settings/i });
        const cards = wizard.result.container.querySelectorAll(".comp-perm-card");
        expect(cards).toHaveLength(1);
        expect(cards[0]?.textContent).toContain(pane === "accessibility" ? "Accessibility" : "Screen Recording");
        expect(wizard.inspect).not.toHaveBeenCalled();
        expect(wizard.openDragGuide).not.toHaveBeenCalled();
        fireEvent.click(button);
        await screen.findByRole("button", { name: "Focus Settings" });
        expect(wizard.openDragGuide).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pane, queue: [pane] }));
        expect(wizard.inspect).toHaveBeenCalledTimes(1);
        expect(wizard.openSystemPrivacySettings).not.toHaveBeenCalled();
        wizard.grant(true, true);
        const preview = await screen.findByRole("radio", { name: /Ramulus Preview/ });
        expect(preview.getAttribute("aria-checked")).toBe("false");
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Share" }).disabled).toBe(true);
        // React releases the drag guide subscription in the passive effect cleanup.
        await waitFor(() => expect(wizard.listeners.size).toBe(0));
        expect(wizard.opened).not.toHaveBeenCalled();
        expect(wizard.enable).not.toHaveBeenCalled();
        expect(wizard.start).not.toHaveBeenCalled();
      },
    );

    it("ignores another active privacy pane while the local Computer is waiting for a grant", async () => {
      const wizard = setup({ accessibility: true });
      await screen.findByRole("button", { name: /Open System Settings/i });
      expect(wizard.listeners.size).toBe(1);
      act(() => {
        for (const change of wizard.listeners)
          change({ active: true, phase: "ready", pane: "full_disk_access", queue: ["full_disk_access"] });
      });
      expect(wizard.inspect).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Focus Settings" })).toBeNull();
      wizard.result.unmount();
      expect(wizard.listeners.size).toBe(0);
      expect(wizard.openDragGuide).not.toHaveBeenCalled();
    });

    it("drops a granted permission from an already open drag guide on refocus", async () => {
      const wizard = setup();
      const buttons = await screen.findAllByRole("button", { name: /Open System Settings/i });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[1]!);
      await screen.findByRole("button", { name: "Focus Settings" });
      expect(wizard.openDragGuide).toHaveBeenCalledWith(
        expect.objectContaining({ pane: "screen_recording", queue: ["accessibility", "screen_recording"] }),
      );
      wizard.grant(true, false);
      await waitFor(() => expect(wizard.result.container.querySelectorAll(".comp-perm-card")).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "Focus Settings" }));
      await waitFor(() => expect(wizard.openDragGuide).toHaveBeenCalledTimes(2));
      expect(wizard.openDragGuide).toHaveBeenLastCalledWith(
        expect.objectContaining({ pane: "screen_recording", queue: ["screen_recording"] }),
      );
      expect(wizard.inspect).toHaveBeenCalledOnce();
    });
  });

  it("ComputerWizard opens macOS privacy settings through the platform bridge, tracks per-permission grants, and advances on Recheck", async () => {
    const close = vi.fn();
    const opened = vi.fn();
    const openSystemPrivacySettings = vi.fn<(pane: SystemPrivacyPane) => Promise<boolean>>(async () => true);
    let currentStatus = {
      ready: false,
      status: "permissions-required" as "ready" | "permissions-required",
      version: "0.2.0",
      message: "Ramulus needs macOS Accessibility and Screen Recording access." as string | null,
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: true, screenRecording: false },
      activeSessions: 0,
    };

    const { container } = render(
      <TestHarness
        platformOverrides={{ kind: "desktop" as PlatformKind, openSystemPrivacySettings }}
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => currentStatus),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} onOpened={opened} initialStep="perms" liveSubMode="guide" />
      </TestHarness>,
    );

    const [axCard, srCard] = await waitFor(() => {
      const found = Array.from(container.querySelectorAll<HTMLElement>(".comp-perm-card"));
      expect(found).toHaveLength(2);
      expect(found[0]?.dataset.ok).toBe("true");
      expect(found[1]?.dataset.ok).toBe("false");
      return found as [HTMLElement, HTMLElement];
    });

    // Accessibility is already granted (no button), Screen Recording still needs action.
    expect(within(axCard).queryByRole("button", { name: /Open System Settings/i })).toBeNull();
    const srBtn = within(srCard).getByRole("button", { name: /Open System Settings/i });
    fireEvent.click(srBtn);
    await waitFor(() => expect(openSystemPrivacySettings).toHaveBeenCalledExactlyOnceWith("screen_recording"));

    // Surfaces an actionable alert instead of silent failure when the bridge returns false.
    openSystemPrivacySettings.mockResolvedValueOnce(false);
    fireEvent.click(srBtn);
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/Could not open System Settings automatically/i),
    );

    // Once both permissions are granted, clicking Recheck advances to Step 2 immediately.
    currentStatus = {
      ...currentStatus,
      ready: true,
      status: "ready",
      message: null,
      permissions: { accessibility: true, screenRecording: true },
    };
    fireEvent.click(screen.getByRole("button", { name: /Recheck/i }));
    await waitFor(() => expect(screen.getByText(/Ramulus Preview/i)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: /Ramulus Preview/i }));
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() =>
      expect(opened).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: "live",
          liveSubMode: "guide",
          targetId: "win:101",
        }),
      ),
    );
  });

  it("ComputerWizard shows manual privacy instructions instead of dead buttons when openSystemPrivacySettings is unavailable", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: "Ramulus needs macOS Accessibility and Screen Recording access.",
                connected: true,
                platform: "darwin",
                arch: "arm64",
                encoders: ["videotoolbox"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() =>
      expect(screen.getByText(/Open System Settings › Privacy & Security on the Host Mac/i)).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: /Open System Settings/i })).toBeNull();
  });

  it("ComputerWizard shows restartNeededHint even without Desktop bridge when both grants are on but restartRequired is true", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: "Restart Ramulus Computer to apply newly granted macOS permissions.",
                connected: true,
                platform: "darwin",
                arch: "arm64",
                encoders: ["videotoolbox"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: true, screenRecording: true, restartRequired: true },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Restart Ramulus Computer or quit and reopen Ramulus/i)).toBeTruthy());
  });

  it("ComputerWizard surfaces stale-Accessibility guidance, syncs hostSnapshots on readiness, and auto-refreshes daemon when restartRequired", async () => {
    const close = vi.fn();
    const openSystemPrivacySettings = vi.fn<(pane: SystemPrivacyPane) => Promise<boolean>>(async () => true);
    let currentStatus = {
      ready: false,
      status: "permissions-required" as "ready" | "permissions-required",
      version: "0.2.0",
      message: "Ramulus needs macOS Accessibility and Screen Recording access." as string | null,
      connected: true,
      platform: "darwin",
      arch: "arm64",
      encoders: ["videotoolbox"],
      capabilities: { pointerShape: true, backgroundInput: true },
      permissions: { accessibility: false, screenRecording: true } as {
        accessibility: boolean;
        screenRecording: boolean;
        restartRequired?: boolean;
      },
      activeSessions: 0,
    };
    const refreshComputerRuntime = vi.fn(async () => {
      currentStatus = {
        ...currentStatus,
        ready: true,
        status: "ready",
        message: null,
        permissions: { accessibility: true, screenRecording: true },
      };
      return true;
    });

    render(
      <TestHarness
        platformOverrides={{
          kind: "desktop" as PlatformKind,
          openSystemPrivacySettings,
          refreshComputerRuntime,
        }}
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => currentStatus),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" hostKey="local" />
      </TestHarness>,
    );

    // When Accessibility is missing and Screen Recording is already granted, show the stale-signature Accessibility guidance.
    await waitFor(() => expect(screen.getByText(/remove it with − and add it again/i)).toBeTruthy());

    // Simulate macOS granting Accessibility while the daemon's own process still has a stale negative TCC cache.
    currentStatus = {
      ...currentStatus,
      permissions: { accessibility: true, screenRecording: true, restartRequired: true },
    };
    fireEvent.click(screen.getByRole("button", { name: /Recheck/i }));

    await waitFor(() => expect(refreshComputerRuntime).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Ramulus Preview/i)).toBeTruthy());
    // Device Deck cache must immediately reflect ready=true without waiting for a manual refresh.
    expect(useComputerDestStore.getState().hostSnapshots.local?.status?.ready).toBe(true);

    // Stepping back to Step 1 while ready should show Continue instead of Recheck.
    fireEvent.click(screen.getByRole("button", { name: /Back/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/i })).toBeTruthy());
  });

  it("ComputerWizard avoids marking permissions missing when daemon is unavailable", async () => {
    const close = vi.fn();
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "unavailable" as const,
                version: null,
                message: "Ramulus Computer daemon is not connected.",
                connected: false,
                platform: "darwin",
                arch: "arm64",
                encoders: [],
                capabilities: { pointerShape: false, backgroundInput: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Ramulus Computer service is not connected yet/i)).toBeTruthy());
    const cards = Array.from(container.querySelectorAll<HTMLElement>(".comp-perm-card"));
    expect(cards).toHaveLength(2);
    expect(cards.every((c) => c.dataset.state === "unknown")).toBe(true);
    expect(cards.every((c) => c.querySelector(".tag")?.textContent === "—")).toBe(true);
    expect(screen.queryByText(/^Required$/)).toBeNull();
  });

  it("ComputerWizard renders Windows UIA & Graphics Capture guidance on win32 without macOS references", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: null,
                connected: true,
                platform: "win32",
                arch: "x64",
                encoders: ["mf"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Configure Windows UI Automation & capture access/i)).toBeTruthy());
    expect(screen.getByText(/UI Automation \(UIA\) & Input/i)).toBeTruthy();
    expect(screen.getAllByText(/Windows Graphics Capture/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Windows Settings › Privacy & security/i)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/macOS|Host Mac/i);
  });

  it("ComputerWizard renders Linux Wayland Portal / X11 & AT-SPI guidance on linux without macOS references", async () => {
    const close = vi.fn();
    render(
      <TestHarness
        customizeClient={(client) => {
          const orig = client.computer;
          if (!orig) throw new Error("Missing computer fixture client");
          Object.defineProperty(client, "computer", {
            value: {
              ...orig,
              status: vi.fn(async () => ({
                ready: false,
                status: "permissions-required" as const,
                version: "0.2.0",
                message: null,
                connected: true,
                platform: "linux",
                arch: "x64",
                encoders: ["vaapi"],
                capabilities: { pointerShape: true, backgroundInput: true },
                permissions: { accessibility: false, screenRecording: false },
                activeSessions: 0,
              })),
            },
            configurable: true,
          });
        }}
      >
        <ComputerWizard close={close} initialStep="perms" />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/Grant Linux screen capture & accessibility access/i)).toBeTruthy());
    expect(screen.getByText(/AT-SPI & Input Access/i)).toBeTruthy();
    expect(screen.getByText(/Wayland Portal \/ X11 Capture/i)).toBeTruthy();
    expect(screen.getAllByText(/XDG Desktop Portal/i).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toMatch(/macOS|Host Mac/i);
  });

  it("keeps consent with remote viewing, hides encoder controls and only loads diagnostics on demand", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerSettingsSection connected />
      </TestHarness>,
    );
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByText(/Interactive cursor preview/i)).toBeTruthy();
    expect(container.textContent).not.toMatch(
      /HEVC|Encoder queue depth|Max AX elements|AI vision max frame rate|Restore performance defaults/i,
    );
    fireEvent.click(screen.getByText("Quality and remote access").closest("summary")!);
    expect(screen.getByRole("group", { name: "Quality preset" })).toBeTruthy();
    expect(screen.queryByText("Allow TURN video trial")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow relay" }));
    expect(await screen.findByText("Allow TURN video trial")).toBeTruthy();
    expect(screen.getByText("Allow Viewer NAT traversal")).toBeTruthy();
    expect(screen.queryByTestId("computer-loop-telemetry")).toBeNull();
  });

  it("preserves legacy tuning during edits and only resets retired fields on explicit request", async () => {
    let api: ShellApi | undefined;
    render(
      <TestHarness
        onReady={(value) => {
          api = value;
        }}
      >
        <ComputerSettingsSection connected />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const host = api!.host;
    const defaults = DEFAULT_COMPUTER_SETTINGS;
    const saved = {
      ...defaults,
      streaming: {
        ...defaults.streaming,
        remoteAccess: "relay" as const,
        allowManagedTurn: true,
        encoderPreference: "hevc" as const,
      },
      advanced: { ...defaults.advanced, queueDepth: 4 as const, keyGapMs: 26 },
      live: { ...defaults.live, enabled: true, voiceBargeIn: false, aiVisionMaxFps: 3 },
      safety: { ...defaults.safety, allowQuickJsScript: false, sensitiveAppBlocklist: ["Private Notes"] },
    };
    fireEvent.click(screen.getByText("Quality and remote access").closest("summary")!);
    const saver = screen.getByRole("button", { name: "Saver" });
    await act(async () => {
      await host.client.computer.updateSettings(saved);
    });
    // Edit as soon as the Host projection updates, even if the UI has not repainted yet.
    await waitFor(() => expect(host.getState().computerSettings).toEqual(saved));
    fireEvent.click(saver);
    await waitFor(() =>
      expect(host.getState().computerSettings).toEqual({
        ...saved,
        streaming: { ...saved.streaming, qualityPreset: "saver" },
      }),
    );
    fireEvent.click(screen.getByText("Connection diagnostics").closest("summary")!);
    fireEvent.click(await screen.findByRole("button", { name: "Restore performance defaults" }));
    await waitFor(() =>
      expect(host.getState().computerSettings).toEqual({
        ...saved,
        streaming: {
          ...saved.streaming,
          qualityPreset: "saver",
          encoderPreference: defaults.streaming.encoderPreference,
        },
        advanced: { ...saved.advanced, queueDepth: defaults.advanced.queueDepth },
        live: { ...saved.live, aiVisionMaxFps: defaults.live.aiVisionMaxFps },
      }),
    );
    expect(screen.queryByText("Restore performance defaults")).toBeNull();
  });

  it("keeps takeover and emergency stop visible while display settings live in the controls menu", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    await screen.findByRole("button", { name: "Take Over & Resolve" });
    const toolbar = within(container.querySelector<HTMLElement>(".comp-l1-bar")!);
    expect(toolbar.queryByRole("button", { name: /^(Take Over|Observe)$/ })).toBeNull();
    expect(toolbar.queryByRole("button", { name: "Keyboard & shortcuts" })).toBeNull();
    fireEvent.click(toolbar.getByRole("button", { name: "Controls" }));
    const controls = within(await screen.findByRole("dialog", { name: "Controls" }));
    fireEvent.click(controls.getByRole("button", { name: "1:1 Pixels" }));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-scale-mode")).toBe("actual");
    fireEvent.click(controls.getByRole("button", { name: "Fit" }));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-scale-mode")).toBe("fit");
    fireEvent.click(controls.getByRole("button", { name: "Close" }));
    fireEvent.click(toolbar.getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Display scaling" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "1:1 Pixels" }));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-scale-mode")).toBe("actual");

    // Collapse & expand desktop floating HUD capsule cleanly
    const collapseBtn = screen.getByRole("button", { name: /Collapse toolbar/i });
    fireEvent.click(collapseBtn);
    expect(container.querySelector<HTMLElement>(".comp-hud-top")?.dataset.collapsed).toBe("true");
    const expandBtn = screen.getByRole("button", { name: /Expand toolbar/i });
    fireEvent.click(expandBtn);
    expect(container.querySelector<HTMLElement>(".comp-hud-top")?.dataset.collapsed).toBe("false");

    const stopBtn = screen.getByRole("button", { name: /Emergency Stop/i });
    fireEvent.click(stopBtn);
    await waitFor(() => expect(container.querySelector(".comp-banner.is-stopped")).toBeTruthy());
  });

  it.each([
    { device: "phone", width: 390, height: 844, expanded: '.comp-mob-pill[data-handoff="true"]' },
    { device: "desktop", width: 1440, height: 900, expanded: ".comp-l1-bar" },
  ])(
    "keeps a $device handoff in one toolbar through expand, collapse, and handback",
    async ({ width, height, expanded }) => {
      vi.stubGlobal("innerWidth", width);
      vi.stubGlobal("innerHeight", height);
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
        drawImage: vi.fn(),
      } as unknown as CanvasRenderingContext2D);
      vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
      const subscriptions: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
      const { container } = render(
        <TestHarness
          customizeClient={(client) => {
            vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
              subscriptions.push(callbacks);
              return {
                transport: "local_ws",
                sendControl: vi.fn(async () => {}),
                sendPose: vi.fn(),
                reconfigure: vi.fn(async () => {}),
                requestIdr: vi.fn(async () => {}),
                close: vi.fn(),
              };
            });
          }}
        >
          <ComputerTabView sessionId="cs-fx-1" />
        </TestHarness>,
      );

      const takeover = await screen.findByRole("button", { name: "Take Over & Resolve" });
      expect(takeover.hasAttribute("disabled")).toBe(true);
      await act(async () => {
        subscriptions[0]?.onTransportChange?.("local_ws");
        subscriptions[0]?.onFrame(liveFixtureFrame(1));
      });
      expect(takeover.hasAttribute("disabled")).toBe(false);
      fireEvent.click(takeover);
      const handoff = await screen.findByRole("toolbar", { name: "You have control" }, { timeout: 5_000 });
      expect(within(handoff).getByRole("button", { name: "Hand Back to Agent" })).toBeTruthy();
      expect(container.querySelector(".comp-stage-banners")).toBeNull();

      fireEvent.click(within(handoff).getByRole("button", { name: "Collapse toolbar" }));
      expect(screen.queryByRole("button", { name: "Hand Back to Agent" })).toBeNull();
      expect(container.querySelector('.comp-stage-frame[data-state="human_control"]')).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      expect(screen.getByRole("toolbar", { name: "You have control" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      expect(screen.getByRole("button", { name: "Hand Back to Agent" }).closest(expanded)).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Collapse toolbar" }));
      fireEvent.click(screen.getByRole("button", { name: "Expand toolbar" }));
      fireEvent.click(screen.getByRole("button", { name: "Hand Back to Agent" }));
      await waitFor(() => expect(container.querySelector('.comp-stage-frame[data-state="agent_acting"]')).toBeTruthy());
      expect(screen.queryByRole("button", { name: "Hand Back to Agent" })).toBeNull();
      expect(screen.getByRole("button", { name: "Collapse toolbar" })).toBeTruthy();
    },
  );

  it("keeps a real handoff actionable and returns to shared Live without taking control once resolved", async () => {
    let capturedApi: ShellApi | null = null;
    const item: ItemOf<"computer_activity"> = {
      id: "ca-1",
      agentId: "a-scroll",
      turnId: "t-1",
      order: 0,
      createdAt: Date.now(),
      kind: "computer_activity",
      sessionId: "cs-fx-1",
      targetLabel: "Ramulus Preview",
      appName: "Safari",
      actionCount: 5,
      lastAction: "Waiting on login verification",
      status: "handoff_waiting",
      handoff: {
        handoffId: "h-1",
        agentId: "a-scroll",
        reason: "Verify 2FA login prompt",
        kind: "login",
        status: "waiting",
        requestedAt: Date.now(),
        resolvedAt: null,
        resolutionNote: null,
      },
      previewAttachmentId: null,
      recordingAttachmentId: null,
    };

    render(
      <TestHarness
        onReady={(api) => {
          capturedApi = api;
        }}
      >
        <ComputerLiveCard
          item={item}
          fresh={false}
          fromLive
          actions={{
            agent: {
              id: "a-scroll",
              workspaceId: "w-renderer",
              title: "Scroll Check",
              executor: "codex",
            },
            openFile: () => {},
            openDiff: () => {},
            answerPermission: () => {},
            focusQuestion: () => {},
            stop: () => {},
            canStop: false,
            inspectTurn: () => {},
            checkTurn: () => {},
            restoreInput: () => {},
            copy: () => {},
            onLink: () => {},
          }}
        />
      </TestHarness>,
    );

    expect(await screen.findByText(/Please verify login prompt before running visual scroll check/i)).toBeTruthy();
    expect(screen.queryByText(/Verify 2FA login prompt/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Take Over & Resolve" })).toBeTruthy();
    expect(document.querySelector('[data-tip="PiP"]')).toBeNull();
    const splitBtn = screen.getByRole("button", { name: /Split Watch/i });
    fireEvent.click(splitBtn);
    await waitFor(() => expect(capturedApi?.activeKey()).toBe("computer:cs-fx-1"));
    const api = capturedApi! as ShellApi;
    const computer = api.host.client.computer;
    await act(async () => {
      await computer.transferMode(item.sessionId, { mode: "live", liveSubMode: "act" });
    });
    expect(screen.getByRole("button", { name: "Take Over & Resolve" })).toBeTruthy();
    await act(async () => {
      await computer.cancelHandoff!(item.sessionId);
    });
    const take = vi.spyOn(computer, "takeControl");
    const open = vi.spyOn(api, "openTab");
    const resume = await screen.findByRole("button", { name: /Return to Live/ });
    expect(screen.queryByRole("button", { name: /Take Over/ })).toBeNull();
    expect(document.querySelector(".comp-live-card")).toBeNull();
    fireEvent.click(resume);
    expect(open).toHaveBeenCalledWith("computer:cs-fx-1", { dest: "workbench" });
    expect(take).not.toHaveBeenCalled();
    await act(async () => {
      await computer.closeSession(item.sessionId);
    });
    await waitFor(() => expect(document.querySelector(".comp-live-history")?.textContent).toContain(item.targetLabel));
    expect(screen.queryByRole("button", { name: /Return to Live|Take Over|Split Watch/ })).toBeNull();
  });

  it("omits the global PiP overlay when a computer session is waiting for handoff", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    try {
      await store.start();
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await within(container).findByText("验证虚拟列表滚动修复");
      expect(store.getState().computerSessions).toContainEqual(
        expect.objectContaining({ id: "cs-fx-1", state: "handoff_waiting" }),
      );
      expect(container.querySelector(".comp-pip")).toBeNull();
    } finally {
      store.stop();
      client.dispose();
    }
  }, 20_000);

  it.each([false, true])(
    "recovers a saturated native stream only on a manual retry with no other sessions (other=%s)",
    async (other) => {
      const streams: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
      const refresh = vi.fn(async () => true);
      render(
        <TestHarness
          platformOverrides={{ refreshComputerRuntime: refresh }}
          customizeClient={(client) => {
            const list = client.computer.listSessions.bind(client.computer);
            vi.spyOn(client.computer, "listSessions").mockImplementation(async () => {
              const first = (await list()).find((s) => s.id === "cs-fx-1")!;
              const session = {
                ...first,
                state: "observing" as const,
                recordingPath: null,
                controller: { kind: "none" as const, actorId: null, leaseId: null, expiresAt: null },
              };
              return other ? [session, { ...session, id: "other" }] : [session];
            });
            vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
              streams.push(callbacks);
              return {
                transport: "local_ws",
                sendControl: vi.fn(async () => {}),
                sendPose: vi.fn(),
                reconfigure: vi.fn(async () => {}),
                requestIdr: vi.fn(async () => {}),
                close: vi.fn(),
              };
            });
          }}
        >
          <ComputerTabView sessionId="cs-fx-1" />
        </TestHarness>,
      );
      await waitFor(() => expect(streams).toHaveLength(1));
      act(() => {
        streams[0]?.onError?.(new Error("ScreenCaptureKit stream startup busy"));
        streams[0]?.onClose?.("reconnecting");
      });
      expect(refresh).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
      await waitFor(() => expect(streams).toHaveLength(2));
      expect(refresh).toHaveBeenCalledTimes(other ? 0 : 1);
    },
  );

  it("offers fresh target selection when reopening a missing session instead of retrying only the old id", async () => {
    const open = vi.fn();
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          vi.spyOn(computer, "getSession").mockRejectedValue(
            Object.assign(new Error("Session missing"), { status: 404 }),
          );
          vi.spyOn(computer, "openSession").mockImplementation(open);
        }}
      >
        <ComputerTabView sessionId="cs-removed" />
      </TestHarness>,
    );
    fireEvent.click(await screen.findByTestId("computer-replace-session"));
    expect(await screen.findByRole("radio", { name: /Ramulus Preview/ })).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
  });

  it("ComputerTabView shows frosted .comp-reconnect-veil on stream error/close with Retry and renders human-readable telemetry", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let capturedCallbacks: Parameters<NonNullable<typeof client.computer>["connectStream"]>[1] | null = null;
    let connectCount = 0;
    const origComputer = client.computer!;
    Object.defineProperty(client, "computer", {
      value: {
        ...origComputer,
        connectStream: vi.fn((_sessionId, cbs) => {
          connectCount += 1;
          capturedCallbacks = cbs;
          return {
            transport: "relay_abr" as const,
            rttMs: 92,
            sendControl: vi.fn(async () => {}),
            sendPose: vi.fn(),
            reconfigure: vi.fn(async () => {}),
            requestIdr: vi.fn(async () => {}),
            close: vi.fn(),
          };
        }),
      },
      configurable: true,
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const ui = createUiStore(null);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    function TabHarness() {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(testI18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <ComputerTabView sessionId="cs-fx-1" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(connectCount).toBe(1));

    // Control probes supply latency. The footer only shows FPS after the viewer renders frames.
    await act(async () => {
      capturedCallbacks?.onRttChange?.(92);
      capturedCallbacks?.onStats?.({
        fps: 30,
        encodeUs: 4000,
        bitrateBps: 1_500_000,
        geometryEpoch: 0,
        droppedFrames: 0,
        idlePaused: false,
        rttMs: 92,
        transport: "relay_abr",
      });
    });

    const telemetry = container.querySelector(".comp-stage-telemetry");
    expect(telemetry?.textContent).toContain("92ms");
    expect(telemetry?.textContent).not.toContain("30 fps");
    expect(telemetry?.textContent).not.toContain("relay_abr");
    expect(telemetry?.textContent).not.toContain("epoch:");

    // A stream error shows a recovery notice with a working Retry button.
    await act(async () => {
      capturedCallbacks?.onError?.(new Error("Relay socket closed"));
    });
    const veil = container.querySelector(".comp-reconnect-veil");
    expect(veil).toBeTruthy();
    expect(veil?.textContent).toContain("Relay socket closed");
    expect(within(veil as HTMLElement).getByTestId("computer-replace-session")).toBeTruthy();

    const retryBtn = within(veil as HTMLElement).getByRole("button", { name: /Retry/i });
    fireEvent.click(retryBtn);
    await waitFor(() => expect(connectCount).toBe(2));
    expect(container.querySelector(".comp-stage-telemetry")?.textContent).not.toContain("92ms");

    store.stop();
    client.dispose();
  });

  it.each([false, true])(
    "requires an explicit resume when the stream closes before the stopped projection (denied=%s)",
    async (denied) => {
      const streams: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
      let client!: ReturnType<typeof createFixtureClient>;
      const resume = vi.fn();
      const start = vi.fn();
      const view = render(
        <TestHarness
          customizeClient={(c) => {
            client = c;
            const resumeOriginal = c.computer.resumeSession!.bind(c.computer);
            c.computer.resumeSession = (...args) => {
              resume();
              return resumeOriginal(...args);
            };
            vi.spyOn(c.computer, "startLiveLoop").mockImplementation(start);
            vi.spyOn(c.computer, "connectStream").mockImplementation((_id, callbacks) => {
              streams.push(callbacks);
              return {
                transport: "local_ws",
                sendControl: vi.fn(async () => {}),
                sendPose: vi.fn(),
                reconfigure: vi.fn(async () => {}),
                requestIdr: vi.fn(async () => {}),
                close: vi.fn(),
              };
            });
          }}
        >
          <ComputerTabView sessionId="cs-fx-1" />
        </TestHarness>,
      );
      try {
        await waitFor(() => expect(streams).toHaveLength(1));
        act(() =>
          streams[0]?.onTerminalError?.(
            denied ? Object.assign(new Error("Access revoked"), { status: 403 }) : new Error("emergency_stop"),
          ),
        );
        await act(async () => {
          await client.computer.emergencyStop("cs-fx-1", "desktop_global_shortcut");
        });
        const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Resume session" });
        expect(button.disabled).toBe(denied);
        expect(streams).toHaveLength(1);
        expect(resume).not.toHaveBeenCalled();
        if (!denied) {
          fireEvent.click(button);
          await waitFor(() => expect(streams).toHaveLength(2));
          expect(resume).toHaveBeenCalledOnce();
          expect(start).not.toHaveBeenCalled();
        }
      } finally {
        view.unmount();
        client.dispose();
      }
    },
  );

  it.each([true, false])("lets the SDK select the remote media route with WebCodecs=%s", async (canDecode) => {
    vi.stubGlobal("VideoDecoder", canDecode ? class {} : undefined);
    const connect = vi.fn(() => ({
      transport: null,
      sendControl: vi.fn(async () => {}),
      sendPose: vi.fn(),
      reconfigure: vi.fn(async () => {}),
      requestIdr: vi.fn(async () => {}),
      close: vi.fn(),
    }));
    render(
      <TestHarness
        customizeClient={({ computer }) => {
          vi.spyOn(computer, "connectStream").mockImplementation(connect);
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(connect).toHaveBeenCalledOnce());
    expect(connect).toHaveBeenCalledWith(
      "cs-fx-1",
      expect.anything(),
      expect.objectContaining({
        transportLock: "auto",
        preferVideoTrack: !canDecode,
        prepareVideoTrack: expect.any(Function),
      }),
    );
    expect(connect).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ preferDirectFrames: true }),
    );
  });

  it("ComputerTabView clears pixels and deck thumbnails on terminal denial, ignores late packets and permits explicit retry", async () => {
    const subscriptions: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
    const close = vi.fn();
    const drawImage = vi.fn();
    const inspect = vi.fn(async () => ({
      sessionId: "cs-fx-1",
      targetId: "display:901",
      geometryEpoch: 1,
      revision: 1,
      appName: null,
      screenshotMime: "image/jpeg",
      screenshotBase64: "AA==",
    }));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
    const { container } = render(
      <TestHarness
        customizeClient={(client) => {
          vi.spyOn(client.computer, "inspect").mockImplementation(inspect);
          vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
            subscriptions.push(callbacks);
            return {
              transport: "relay_abr",
              sendControl: vi.fn(async () => {}),
              sendPose: vi.fn(),
              reconfigure: vi.fn(async () => {}),
              requestIdr: vi.fn(async () => {}),
              close,
            };
          });
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(subscriptions).toHaveLength(1));
    const push = (subscription: number, frameSeq: number) =>
      subscriptions[subscription]?.onFrame(liveFixtureFrame(frameSeq));
    await act(async () => push(0, 47));
    expect(drawImage).toHaveBeenCalledOnce();
    const takeover = screen.getByRole("button", { name: "Take Over & Resolve" });
    expect(takeover.hasAttribute("disabled")).toBe(false);
    act(() => subscriptions[0]?.onTransportChange?.("local_ws"));
    expect(takeover.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Last frame")).toBeTruthy();
    await act(async () => push(0, 1));
    expect(takeover.hasAttribute("disabled")).toBe(false);
    expect(drawImage).toHaveBeenCalledTimes(2);
    recordSessionThumbnail("cs-fx-1", "retired");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal(
      "Image",
      class {
        naturalWidth = 800;
        naturalHeight = 600;
        onload?: () => void;
        set src(_value: string) {
          this.onload?.();
        }
      },
    );
    act(() => subscriptions[0]?.onClose?.("reconnecting"));
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("true");
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(inspect).toHaveBeenCalledOnce();
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("button", { name: "Take Over & Resolve" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /Emergency Stop/i }).hasAttribute("disabled")).toBe(false);
    await act(async () => {
      subscriptions[0]?.onTerminalError?.(Object.assign(new Error("Access revoked"), { status: 403 }));
      push(0, 2);
      subscriptions[0]?.onClose?.("reconnecting");
    });
    expect(close).toHaveBeenCalledOnce();
    expect(getSessionThumbnail("cs-fx-1")).toBeNull();
    expect(container.querySelector(".comp-canvas-stage")?.getAttribute("data-has-frame")).toBe("false");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(inspect).toHaveBeenCalledOnce();
    vi.useRealTimers();
    expect(drawImage).toHaveBeenCalledTimes(3);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(subscriptions).toHaveLength(2));
    await act(async () => push(1, 1));
    expect(drawImage).toHaveBeenCalledTimes(4);
  });

  it("ComputerLiveCard opens computer tab without split pane on mobile tier", async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
    window.dispatchEvent(new Event("resize"));

    try {
      const openSpy = vi.fn();
      const item: ItemOf<"computer_activity"> = {
        id: "ca-mobile",
        agentId: "a-scroll",
        turnId: "t-1",
        order: 0,
        createdAt: Date.now(),
        kind: "computer_activity",
        sessionId: "cs-fx-1",
        targetLabel: "Ramulus Preview",
        appName: "Safari",
        actionCount: 3,
        lastAction: "Clicking button",
        status: "handoff_waiting",
        handoff: null,
        previewAttachmentId: null,
        recordingAttachmentId: null,
      };

      render(
        <TestHarness
          onReady={(api) => {
            api.openTab = openSpy;
          }}
        >
          <ComputerLiveCard
            item={item}
            fresh={false}
            actions={{
              agent: {
                id: "a-scroll",
                workspaceId: "w-renderer",
                title: "Scroll Check",
                executor: "codex",
              },
              openFile: () => {},
              openDiff: () => {},
              answerPermission: () => {},
              focusQuestion: () => {},
              stop: () => {},
              canStop: false,
              inspectTurn: () => {},
              checkTurn: () => {},
              restoreInput: () => {},
              copy: () => {},
              onLink: () => {},
            }}
          />
        </TestHarness>,
      );

      fireEvent.click(screen.getByRole("button", { name: /Split Watch/i }));
      expect(openSpy).toHaveBeenCalledWith("computer:cs-fx-1", { dest: "workbench" });
    } finally {
      Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
      window.dispatchEvent(new Event("resize"));
    }
  });

  it("keeps remote cursor prediction out of the native fine-pointer path", () => {
    const ref = createRef<GestureCursorHandle>();
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive
          geometryEpoch={1}
          touchMode="touchpad"
          isRemoteHost
          rttMs={120}
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={800}
          frameHeight={600}
          onZoomPanChange={() => {}}
          onSendAction={() => {}}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 600 }),
    );

    fireEvent.pointerMove(surface, { pointerId: 1, pointerType: "mouse", clientX: 400, clientY: 300 });
    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorId: "human-op",
        actorKind: "human",
        nx: 0.52,
        ny: 0.48,
        rotationRad: 0,
        action: "move",
        seq: 1,
      });
    });

    expect(container.querySelector<HTMLElement>(".comp-pred-cursor")?.dataset.active).toBe("false");
    expect(container.querySelector(".comp-local-cursor")).toBeNull();
    expect(surface.style.cursor).not.toBe("none");
  });

  it("renders pixel-accurate macOS control cursor and multi-agent macOS-silhouette Agent cursors with real names while ignoring human poses", async () => {
    const { createRef } = await import("react");
    const { ComputerSettings } = await import("@ramulus/core");
    const { GestureCursorEngine, cursorHotspotOffset } = await import("./GestureCursorEngine.tsx");
    type GestureCursorHandle = import("./GestureCursorEngine.tsx").GestureCursorHandle;

    const defaults = ComputerSettings.parse({});
    expect(defaults.cursor.rotate).toBe(false);
    const ref = createRef<GestureCursorHandle>();
    const sendAction = vi.fn();
    const zoomPan = vi.fn();
    const { container } = render(
      <TestHarness>
        <GestureCursorEngine
          ref={ref}
          interactive={true}
          geometryEpoch={1}
          touchMode="touchpad"
          touchInput
          mobileSettings={{ ...defaults.mobile, haptics: "off" }}
          cursorSettings={{ ...defaults.cursor, colorMode: "multi_agent", badge: "compact" }}
          shortcutsToRemote={false}
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1280}
          frameHeight={800}
          onZoomPanChange={zoomPan}
          onSendAction={sendAction}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </TestHarness>,
    );

    // Human local cursor uses authentic macOS black fill + white outer rim + pinpoint hotspot.
    const localCursor = container.querySelector<HTMLElement>(".comp-local-cursor");
    expect(localCursor).toBeTruthy();
    expect(localCursor?.style.left).toBe("50%");
    expect(localCursor?.style.top).toBe("50%");
    act(() => ref.current?.locateCursor());
    expect(localCursor?.querySelector(".comp-cursor-locate")).toBeTruthy();
    expect(zoomPan).toHaveBeenCalledWith(1, 0, 0);
    expect(sendAction).not.toHaveBeenCalled();
    const localPath = localCursor!.querySelector("svg.comp-cursor-svg.is-macos path");
    expect(localPath?.getAttribute("fill")).toBe("#000000");
    expect(localPath?.getAttribute("stroke")).toBe("#ffffff");
    expect(localPath?.getAttribute("paint-order")).toBe("stroke fill");
    expect(cursorHotspotOffset("default")).toEqual({ x: 3.7, y: 1.8 });

    // Human poses (actorKind: "human" or binary actorIndex: 0) must NEVER spawn Agent cursors.
    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorId: "human-op",
        actorKind: "human",
        nx: 0.2,
        ny: 0.2,
        rotationRad: 0,
        action: "move",
        seq: 1,
      });
      ref.current?.pushPose({
        actorIndex: 0,
        nx: 0.3,
        ny: 0.3,
        rotationRad: 0,
        action: "move",
        seq: 2,
      });
    });
    expect(container.querySelectorAll(".comp-agent-cursor")).toHaveLength(0);

    // Metadata announcement + subsequent 20B binary update resolves real Agent name and click squish.
    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorIndex: 1,
        actorId: "agent-codex",
        actorKind: "agent",
        label: "Codex",
        nx: 0.4,
        ny: 0.5,
        rotationRad: 0.1,
        action: "move",
        seq: 3,
      });
      ref.current?.pushPose({
        actorIndex: 1,
        nx: 0.42,
        ny: 0.52,
        rotationRad: 0,
        action: "click",
        seq: 4,
      });
      ref.current?.pushPose({
        type: "cursor.pose",
        actorIndex: 2,
        actorId: "agent-companion",
        actorKind: "agent",
        label: "Companion",
        nx: 0.7,
        ny: 0.6,
        rotationRad: -0.05,
        action: "type",
        seq: 5,
      });
    });

    const agentEls = container.querySelectorAll<HTMLElement>(".comp-agent-cursor");
    expect(agentEls).toHaveLength(2);
    expect(container.textContent).toContain("Codex");
    expect(container.textContent).toContain("Companion");
    const codexEl = container.querySelector<HTMLElement>('.comp-agent-cursor[data-actor-id="agent-codex"]');
    expect(codexEl?.classList.contains("is-clicking")).toBe(true);
    // Default Agent cursor keeps the exact macOS arrow angle (0° — no rotation transform).
    expect(codexEl?.querySelector<HTMLElement>(".comp-agent-arrow")?.style.transform ?? "").toBe("");
    const codexPath = codexEl?.querySelector("svg.comp-cursor-svg.is-macos path");
    expect(codexPath?.getAttribute("d")).toBe(localPath?.getAttribute("d"));
    expect(codexPath?.getAttribute("fill")).not.toBe("#000000");

    act(() => {
      ref.current?.pushPose({
        type: "cursor.pose",
        actorIndex: 1,
        actorId: "agent-codex",
        actorKind: "agent",
        dismissed: true,
        nx: 0.42,
        ny: 0.52,
        rotationRad: 0,
        action: "idle",
        seq: 6,
      });
      ref.current?.pushPose({
        actorIndex: 1,
        nx: 0.42,
        ny: 0.52,
        rotationRad: 0,
        action: "click",
        seq: 5,
      });
    });
    expect(container.querySelectorAll(".comp-agent-cursor")).toHaveLength(1);
    expect(container.textContent).toContain("Companion");
    expect(container.textContent).not.toContain("Codex");

    // Emergency stop clears all Agent cursors cleanly.
    act(() => {
      ref.current?.clearAgentCursors();
    });
    expect(container.querySelectorAll(".comp-agent-cursor")).toHaveLength(0);
  });

  it("clears automatic phone camera zoom on desktop and preserves manual magnification", () => {
    const ref = createRef<import("./GestureCursorEngine.tsx").GestureCursorHandle>();
    const zoom = vi.fn();
    const engine = (touch: boolean, scale = 1) => (
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          ref={ref}
          interactive={false}
          geometryEpoch={1}
          touchMode="touchpad"
          touchInput={touch}
          smartFocusZoom
          mobileSettings={{ ...DEFAULT_COMPUTER_SETTINGS.mobile, followAgentCamera: true }}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote={false}
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={scale}
          panX={0}
          panY={0}
          frameWidth={1200}
          frameHeight={800}
          onZoomPanChange={zoom}
          onSendAction={vi.fn()}
          onHitTest={vi.fn()}
          onEmergencyStop={vi.fn()}
          onDismissHint={vi.fn()}
          onCycleTouchMode={vi.fn()}
          onToggleDock={vi.fn()}
          onConsumeLatchedModifiers={vi.fn()}
        />
      </I18nProvider>
    );
    const view = render(engine(true));
    const pose = () =>
      ref.current?.pushPose({
        type: "cursor.pose",
        actorId: "chart",
        actorKind: "agent",
        nx: 0.75,
        ny: 0.6,
        rotationRad: 0,
        action: "move",
        seq: 1,
      });
    act(() => {
      pose();
    });
    expect(zoom).toHaveBeenLastCalledWith(1.85, expect.any(Number), expect.any(Number));
    view.rerender(engine(false, 1.85));
    expect(zoom).toHaveBeenLastCalledWith(1, 0, 0);
    zoom.mockClear();
    view.rerender(engine(true, 2));
    act(() => {
      pose();
    });
    view.rerender(engine(false, 2));
    expect(zoom).not.toHaveBeenCalled();
  });

  it("GestureCursorEngine supports live pointer drag and replays first click after auto-takeover", () => {
    const onSendAction = vi.fn();
    const onAutoTakeOver = vi.fn();
    const baseProps = {
      geometryEpoch: 2,
      touchMode: "touchpad" as const,
      mobileSettings: DEFAULT_COMPUTER_SETTINGS.mobile,
      cursorSettings: DEFAULT_COMPUTER_SETTINGS.cursor,
      shortcutsToRemote: true,
      stickyModifiers: [],
      dragLocked: false,
      showMicroHint: false,
      zoom: 1,
      panX: 0,
      panY: 0,
      frameWidth: 1000,
      frameHeight: 1000,
      onZoomPanChange: () => {},
      onSendAction,
      onHitTest: () => {},
      onEmergencyStop: () => {},
      onDismissHint: () => {},
      onCycleTouchMode: () => {},
      onToggleDock: () => {},
      onConsumeLatchedModifiers: () => {},
      onAutoTakeOver,
      livePointerDrag: true,
    };

    const { container, rerender } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine {...baseProps} interactive={false} />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: 1000 }),
    );

    // Clicking while observing triggers auto-takeover and replays the click once interactive turns true.
    fireEvent.pointerDown(surface, { pointerType: "mouse", pointerId: 1, button: 0, clientX: 250, clientY: 500 });
    expect(onAutoTakeOver).toHaveBeenCalledTimes(1);
    expect(onSendAction).not.toHaveBeenCalled();

    rerender(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine {...baseProps} interactive={true} />
      </I18nProvider>,
    );
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "click", nx: 0.25, ny: 0.5, button: "left", clickCount: 1 }),
    );
    onSendAction.mockClear();

    // With livePointerDrag enabled, pointerDown and pointerUp stream live press/release directly.
    fireEvent.pointerDown(surface, { pointerType: "mouse", pointerId: 2, button: 0, clientX: 200, clientY: 200 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pointer_down", nx: 0.2, ny: 0.2, button: "left" }),
    );
    fireEvent.pointerUp(surface, { pointerType: "mouse", pointerId: 2, button: 0, clientX: 400, clientY: 300 });
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "pointer_up", nx: 0.4, ny: 0.3, button: "left" }),
    );
    onSendAction.mockClear();
    const point = { pointerType: "mouse", pointerId: 2, button: 0, clientX: 400, clientY: 300 };
    for (let clickCount = 1; clickCount <= 3; clickCount++) {
      fireEvent.pointerDown(surface, point);
      expect(onSendAction).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "pointer_down", clickCount }));
      fireEvent.pointerUp(surface, point);
      expect(onSendAction).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "pointer_up", clickCount }));
    }
    const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: 2, deltaY: 3 });
    Object.defineProperties(wheel, {
      clientX: { value: 400 },
      clientY: { value: 300 },
      ctrlKey: { value: true },
    });
    fireEvent(surface, wheel);
    expect(onSendAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "wheel",
        dx: 2,
        dy: 3,
        smooth: true,
        modifiers: ["ctrl"],
      }),
    );
  });

  it("offers only background and foreground input choices without display configuration", async () => {
    const { container } = render(
      <TestHarness>
        <ComputerSettingsSection connected />
      </TestHarness>,
    );

    fireEvent.click(screen.getByText("Agent access and safety").closest("summary")!);

    const section = container.querySelector<HTMLElement>('[data-setting="computer.settings.isolation"]')!;
    expect(section.querySelectorAll('[role="radio"]')).toHaveLength(2);
    expect(section.querySelector('[aria-checked="true"]')?.textContent).toMatch(/background only/i);
    expect(container.querySelectorAll("select")).toHaveLength(0);
    const foreground = screen.getByRole("radio", { name: /allow foreground/i });
    fireEvent.click(foreground);
    await waitFor(() => expect(foreground.getAttribute("aria-checked")).toBe("true"));
  });

  it("ComputerTabView pauses its media stream when TabVisibilityContext becomes hidden and resumes on reveal", async () => {
    const client = createFixtureClient({ latencyMs: 0, script: false });
    let connectCount = 0;
    const closeSpy = vi.fn();
    const origComputer = client.computer!;
    Object.defineProperty(client, "computer", {
      value: {
        ...origComputer,
        connectStream: vi.fn(() => {
          connectCount += 1;
          return {
            transport: "local_ws" as const,
            rttMs: 4,
            sendControl: vi.fn(async () => {}),
            sendPose: vi.fn(),
            reconfigure: vi.fn(async () => {}),
            requestIdr: vi.fn(async () => {}),
            close: closeSpy,
          };
        }),
      },
      configurable: true,
    });
    const store = createHostStore(client, { reconnectDelayMs: 10 });
    const ui = createUiStore(null);
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    function TabHarness({ tabHidden }: { tabHidden: boolean }) {
      const overlays = useOverlays();
      const api = createShellApi({
        ui,
        host: store,
        overlays,
        platform: webPlatform(),
        dests: { workbench: workbenchDest() } as ShellApi["dests"],
        t: (k, values) => translate(testI18n, k, values),
        actions: createWorkbenchActions,
      });
      return (
        <ShellContext.Provider value={api}>
          <TabVisibilityContext.Provider value={tabHidden}>
            <ComputerTabView sessionId="cs-fx-1" />
          </TabVisibilityContext.Provider>
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    const { rerender } = render(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={false} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await waitFor(() => expect(connectCount).toBe(1));
    expect(closeSpy).toHaveBeenCalledTimes(0);

    // Switching destination sets TabVisibilityContext=true -> stream must close cleanly.
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={true} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(closeSpy).toHaveBeenCalledTimes(1));

    // Returning to destination sets TabVisibilityContext=false -> stream reconnects automatically.
    rerender(
      <I18nProvider i18n={testI18n}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <TabHarness tabHidden={false} />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await waitFor(() => expect(connectCount).toBe(2));

    store.stop();
    client.dispose();
  });

  it("GestureCursorEngine releases held keys on blur and emits desktop double-click clickCount=2", () => {
    const onSendAction = vi.fn();
    const { container } = render(
      <I18nProvider i18n={testI18n}>
        <GestureCursorEngine
          interactive
          geometryEpoch={4}
          touchMode="touchpad"
          mobileSettings={DEFAULT_COMPUTER_SETTINGS.mobile}
          cursorSettings={DEFAULT_COMPUTER_SETTINGS.cursor}
          shortcutsToRemote={false}
          stickyModifiers={[]}
          dragLocked={false}
          showMicroHint={false}
          zoom={1}
          panX={0}
          panY={0}
          frameWidth={1000}
          frameHeight={1000}
          onZoomPanChange={() => {}}
          onSendAction={onSendAction}
          onHitTest={() => {}}
          onEmergencyStop={() => {}}
          onDismissHint={() => {}}
          onCycleTouchMode={() => {}}
          onToggleDock={() => {}}
          onConsumeLatchedModifiers={() => {}}
        />
      </I18nProvider>,
    );
    const surface = container.querySelector(".comp-gesture-surface") as HTMLElement;
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(
      DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: 1000 }),
    );

    // Press Shift + 'a' then blur without keyup -> both keys must emit key_up so nothing sticks on remote OS.
    fireEvent.keyDown(surface, { key: "Shift", code: "ShiftLeft", shiftKey: true });
    fireEvent.keyDown(surface, { key: "a", code: "KeyA", shiftKey: true });
    fireEvent.blur(surface);
    expect(onSendAction).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "key_up", key: "Shift", code: "ShiftLeft" }),
    );
    expect(onSendAction).toHaveBeenCalledWith(expect.objectContaining({ kind: "key_up", key: "a", code: "KeyA" }));

    onSendAction.mockClear();

    // Two rapid clicks at the same spot emit clickCount=1 then clickCount=2 for native desktop double-click.
    const ev = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 500, clientY: 500 };
    fireEvent.pointerDown(surface, ev);
    fireEvent.pointerUp(surface, ev);
    fireEvent.pointerDown(surface, ev);
    fireEvent.pointerUp(surface, ev);
    expect(onSendAction).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ kind: "click", nx: 0.5, ny: 0.5, button: "left", clickCount: 1 }),
    );
    expect(onSendAction).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ kind: "click", nx: 0.5, ny: 0.5, button: "left", clickCount: 2 }),
    );
  });

  it("ComputerStageView releases navigator.keyboard lock when tab hides or component unmounts", async () => {
    const unlockSpy = vi.fn();
    const lockSpy = vi.fn(async () => {});
    const prevKeyboard = (navigator as Navigator & { keyboard?: unknown }).keyboard;
    Object.defineProperty(navigator, "keyboard", {
      value: { lock: lockSpy, unlock: unlockSpy },
      configurable: true,
    });

    try {
      const client = createFixtureClient({ latencyMs: 0, script: false });
      const store = createHostStore(client, { reconnectDelayMs: 10 });
      const ui = createUiStore(null);
      ui.getState().set((s) => ({
        computerPrefs: { ...s.computerPrefs, immersive: true, shortcutsToRemote: true },
      }));
      store.start();
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      function StageHarness({ tabHidden }: { tabHidden: boolean }) {
        const overlays = useOverlays();
        const api = createShellApi({
          ui,
          host: store,
          overlays,
          platform: webPlatform(),
          dests: { workbench: workbenchDest() } as ShellApi["dests"],
          t: (k, values) => translate(testI18n, k, values),
          actions: createWorkbenchActions,
        });
        return (
          <ShellContext.Provider value={api}>
            <TabVisibilityContext.Provider value={tabHidden}>
              <ComputerTabView sessionId="cs-fx-1" />
            </TabVisibilityContext.Provider>
            <OverlayLayer />
          </ShellContext.Provider>
        );
      }

      const { rerender, unmount } = render(
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <StageHarness tabHidden={false} />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );

      unlockSpy.mockClear();
      rerender(
        <I18nProvider i18n={testI18n}>
          <HostProvider store={store}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <StageHarness tabHidden={true} />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      await waitFor(() => expect(unlockSpy).toHaveBeenCalled());

      unlockSpy.mockClear();
      unmount();
      expect(unlockSpy).toHaveBeenCalled();
      store.stop();
    } finally {
      Object.defineProperty(navigator, "keyboard", {
        value: prevKeyboard,
        configurable: true,
      });
    }
  });
});

describe("Dual-Mode Computer Live UI (#T4, #T9, #T12, #T13, #T14)", () => {
  it("summarizeLoopTelemetry computes P50/P95/Avg and converts microsecond capture/blackout/encode timings to ms", () => {
    const empty = summarizeLoopTelemetry([]);
    expect(empty.count).toBe(0);
    expect(empty.p50Ms).toBe(0);
    expect(empty.stages.capture).toBeNull();
    const partial = summarizeLoopTelemetry([
      {
        ts: 1,
        sessionId: "a",
        agentId: null,
        mode: "live",
        actionKind: "test",
        outcome: "denied",
        captureUs: 0,
        totalStepMs: 20,
      },
    ]);
    expect(partial.stages.capture).toBe(0);
    expect(partial.stages.encode).toBeNull();
    expect(partial.failures).toBe(1);

    const summary = summarizeLoopTelemetry([
      {
        ts: 1,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "live",
        actionKind: "click",
        outcome: "confirmed",
        captureUs: 2000,
        blackoutUs: 1000,
        encodeUs: 4000,
        llmTtftMs: 100,
        safetyWaitMs: 20,
        ipcDispatchMs: 4,
        osInjectMs: 2,
        damageSettledMs: 10,
        totalStepMs: 200,
      },
      {
        ts: 2,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "live",
        actionKind: "click",
        outcome: "confirmed",
        captureUs: 4000,
        blackoutUs: 1000,
        encodeUs: 6000,
        llmTtftMs: 200,
        safetyWaitMs: 40,
        ipcDispatchMs: 6,
        osInjectMs: 4,
        damageSettledMs: 20,
        totalStepMs: 400,
      },
      {
        ts: 3,
        sessionId: "cs-1",
        agentId: "a-1",
        mode: "background",
        actionKind: "inspect",
        outcome: "ok",
        captureUs: 3000,
        blackoutUs: 1000,
        encodeUs: 5000,
        llmTtftMs: 300,
        safetyWaitMs: 0,
        ipcDispatchMs: 5,
        osInjectMs: 3,
        damageSettledMs: 30,
        totalStepMs: 600,
      },
    ]);

    expect(summary.count).toBe(3);
    expect(summary.p50Ms).toBe(400);
    expect(summary.p95Ms).toBe(600);
    expect(summary.avgMs).toBe(400);
    expect(summary.stages.capture).toBeCloseTo(3, 5);
    expect(summary.stages.blackout).toBeCloseTo(1, 5);
    expect(summary.stages.encode).toBeCloseTo(5, 5);
    expect(summary.stages.llm_ttft).toBeCloseTo(200, 5);
    expect(summary.stages.safety_wait).toBeCloseTo(20, 5);
    expect(summary.stages.ipc).toBeCloseTo(5, 5);
    expect(summary.stages.inject).toBeCloseTo(3, 5);
    expect(summary.stages.settle).toBeCloseTo(20, 5);
    expect(summary.stages.total).toBeCloseTo(400, 5);
  });

  it("ComputerSettingsSection renders streamlined Dual-Mode cards, 1-click Live toggle, on-demand 4-step wizard, simplified Live Engine keys, and independent privacy and diagnostics panels", async () => {
    const updateSpy = vi.fn();
    const setEmergencyShortcutSpy = vi.fn(async (accelerator: string) => ({
      registered: true,
      accelerator,
      error: null,
    }));
    const mockComputerLive: WorkbenchComputerLiveAdapter = {
      showCapsule: vi.fn(async (state) => ({
        sessionId: state?.sessionId ?? null,
        status: state?.status ?? "guide",
        subMode: state?.subMode ?? "guide",
        voiceLevel: state?.voiceLevel ?? 0,
        voiceActive: state?.voiceActive ?? false,
        label: state?.label ?? null,
        locale: state?.locale ?? "en",
        displayId: state?.displayId ?? null,
        transcript: state?.transcript ?? null,
        providerLabel: state?.providerLabel ?? null,
      })),
      hideCapsule: vi.fn(async () => {}),
      updateCapsuleState: vi.fn(async (patch) => ({
        sessionId: patch.sessionId ?? null,
        status: patch.status ?? "guide",
        subMode: patch.subMode ?? "guide",
        voiceLevel: patch.voiceLevel ?? 0,
        voiceActive: patch.voiceActive ?? false,
        label: patch.label ?? null,
        locale: patch.locale ?? "en",
        displayId: patch.displayId ?? null,
        transcript: patch.transcript ?? null,
        providerLabel: patch.providerLabel ?? null,
      })),
      setEmergencyShortcut: setEmergencyShortcutSpy,
      onCapsuleAction: vi.fn(() => () => {}),
      onEmergencyStop: vi.fn(() => () => {}),
    };

    const { container } = render(
      <TestHarness
        platformOverrides={{ computerLive: mockComputerLive }}
        customizeClient={(client) => {
          const origUpdate = client.computer.updateSettings.bind(client.computer);
          client.computer.updateSettings = async (next) => {
            updateSpy(next);
            return origUpdate(next);
          };
        }}
      >
        <ComputerSettingsSection connected />
      </TestHarness>,
    );

    // Syncs globalEmergencyShortcut to Desktop bridge on load
    await waitFor(() => expect(setEmergencyShortcutSpy).toHaveBeenCalledWith("CommandOrControl+Shift+."));

    // Dual-Mode cards + sleek 1-row quick-launch bar + built-in safety reassurance strip render without raw <select>
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(screen.getByText("Background Mode")).toBeTruthy();
    expect(screen.getByText("Live Co-Presence")).toBeTruthy();

    const playbook = screen.getByTestId("computer-workflow-playbook");
    expect(within(playbook).getByRole("button", { name: "Start Live" })).toBeTruthy();
    expect(within(playbook).queryByRole("button", { name: /Act for me|Enable Act/ })).toBeNull();
    expect(within(playbook).getByRole("button", { name: "Pick background window" })).toBeTruthy();
    expect(screen.getByTestId("computer-safety-defaults-strip")).toBeTruthy();

    // Live Engine card shows friendly Standard-ready status with zero keys required
    const engineCard = screen.getByTestId("computer-live-engine-card");
    expect(within(engineCard).getByTestId("computer-live-standard-ready")).toBeTruthy();
    expect(within(engineCard).getByText(/No extra API key needed/i)).toBeTruthy();

    // Expanding optional Realtime upgrade disclosure exposes clean API key fields up top (URLs & provider tucked in nested Disclosure)
    const upgradeSummary = within(engineCard)
      .getByText(/Connect a realtime voice model/i)
      .closest("summary")!;
    fireEvent.click(upgradeSummary);

    const engineForm = within(engineCard).getByTestId("computer-live-engine-form");
    const primaryKeyInput = within(engineForm).getByLabelText("OpenAI primary API key");
    const fallbackKeyInput = within(engineForm).getByLabelText("OpenAI fallback API key (optional)");
    expect(within(engineForm).getByLabelText("Gemini API key")).toBeTruthy();
    expect(engineForm.querySelector("details.comp-live-custom-disc")).toBeTruthy();
    fireEvent.change(primaryKeyInput, { target: { value: "sk-live-secret-primary-9876" } });
    fireEvent.change(fallbackKeyInput, { target: { value: "sk-live-secret-fallback-4321" } });
    fireEvent.click(within(engineForm).getByRole("button", { name: "Save engine settings" }));

    await waitFor(() => expect(within(engineCard).getByTestId("computer-live-realtime-ready")).toBeTruthy());
    const maskedKeys = within(engineCard).getByTestId("computer-live-masked-keys");
    expect(maskedKeys.textContent).toContain("sk-…9876");
    expect(maskedKeys.textContent).toContain("sk-…4321");
    expect(maskedKeys.textContent).not.toContain("secret-primary");
    expect(maskedKeys.textContent).not.toContain("secret-fallback");

    fireEvent.click(within(engineForm).getByRole("button", { name: "Clear saved keys" }));
    await waitFor(() => expect(within(engineCard).getByTestId("computer-live-standard-ready")).toBeTruthy());

    // 1-click Live switch enables Live immediately with safe defaults (NO mandatory blocking wizard)
    const liveSwitch = screen.getByRole("switch", { name: "Enable Live Co-Presence" });
    expect(liveSwitch.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(liveSwitch);

    await waitFor(() =>
      expect(updateSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          live: expect.objectContaining({
            enabled: true,
            defaultSubMode: "act",
            blackoutMode: "exclude_and_mask",
            doubleEscEmergencyStop: true,
            voiceBargeIn: true,
          }),
        }),
      ),
    );
    await waitFor(() => expect(liveSwitch.getAttribute("aria-checked")).toBe("true"));
    expect(screen.queryByTestId("computer-live-wizard")).toBeNull();
    expect(within(playbook).getByRole("button", { name: "Start Live" })).toBeTruthy();
    expect(within(playbook).queryByRole("button", { name: /Act for me|Enable Act/ })).toBeNull();

    // On-demand Setup button still launches and completes the 4-step ComputerLiveWizard
    fireEvent.click(screen.getByRole("button", { name: /Guided setup/i }));
    const wizard = await screen.findByTestId("computer-live-wizard");
    expect(within(wizard).getByText("Pick how Live fits your day")).toBeTruthy();

    // Step 1 -> Step 2 (Privacy Shield)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByText("1Password")).toBeTruthy());

    // Step 2 -> Step 3 (Live Engine — Ready without keys)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByTestId("live-wizard-engine-ready")).toBeTruthy());
    expect(within(wizard).getByText(/No extra API key needed/i)).toBeTruthy();

    // Step 3 -> Step 4 (Kill-Switch rehearsal)
    fireEvent.click(within(wizard).getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(within(wizard).getByText("Rehearse your instant kill-switches")).toBeTruthy());

    // Press Esc twice to complete double-Esc rehearsal
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await waitFor(() => expect(within(wizard).getByText(/Kill-switch verified/i)).toBeTruthy());

    fireEvent.click(within(wizard).getByRole("button", { name: "Enable Live Co-Presence" }));
    await waitFor(() => expect(screen.queryByTestId("computer-live-wizard")).toBeNull());

    // Viewing or changing privacy settings must not start telemetry.
    expect(screen.queryByTestId("computer-loop-telemetry")).toBeNull();
    fireEvent.click(screen.getByText("Live Co-Presence & Safety").closest("summary")!);

    const liveSection = container.querySelector<HTMLElement>('[data-setting="computer.settings.live"]')!;
    const blackoutGroup = within(liveSection).getByRole("group", { name: "Privacy blackout" });
    fireEvent.click(within(blackoutGroup).getByRole("button", { name: "Off" }));
    await waitFor(() => expect(screen.getByTestId("computer-blackout-off-warning")).toBeTruthy());

    expect(screen.queryByTestId("computer-loop-telemetry")).toBeNull();
    fireEvent.click(screen.getByText("Connection diagnostics").closest("summary")!);
    const loopCard = await screen.findByTestId("computer-loop-telemetry");
    await waitFor(() => expect(within(loopCard).getByText("Average stage breakdown")).toBeTruthy());
    expect(within(loopCard).getByText("Capture")).toBeTruthy();
    expect(within(loopCard).getByText("Blackout")).toBeTruthy();
    expect(within(loopCard).getByText("LLM TTFT")).toBeTruthy();
    expect(within(loopCard).getByText("Recent steps")).toBeTruthy();
  });

  it("ComputerTelemetryDrawer renders graceful empty state when no closed-loop steps exist", async () => {
    render(
      <TestHarness
        customizeClient={(client) => {
          client.computer.getLoopTelemetry = async () => ({
            entries: [],
            summary: { count: 0, p50StepMs: 0, p95StepMs: 0, avgStepMs: 0 },
          });
        }}
      >
        <ComputerTelemetryDrawer connected />
      </TestHarness>,
    );

    await waitFor(() => expect(screen.getByText(/No closed-loop steps recorded yet/i)).toBeTruthy());
  });

  it.each(["text", "voice"])("creates one Live Agent on first %s input", async (source) => {
    const stream = source === "voice" ? mockVoiceStream() : null;
    let resumeEvents!: () => void;
    const projection = new Promise<void>((resolve) => {
      resumeEvents = resolve;
    });
    let holdEvents = false;
    // The DOM fixture has no screen decoder. Deliver one real frame event
    // so slow model selection cannot race the viewer's first-frame timeout.
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
    let api: ShellApi | undefined;
    let setSession!: (id: string) => void;
    function Stage() {
      const [id, setId] = useState("");
      setSession = setId;
      return id ? <ComputerTabView sessionId={id} /> : null;
    }
    render(
      <TestHarness
        customizeClient={(client) => {
          if (stream) {
            Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
            invalidateCachedVoiceStatus(client);
            const observe = client.observe.bind(client);
            client.observe = async function* (...args) {
              for await (const event of observe(...args)) {
                if (holdEvents) await projection;
                yield event;
              }
            };
          }
          vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
            const timer = setTimeout(() => {
              callbacks.onTransportChange?.("local_ws");
              callbacks.onFrame(liveFixtureFrame(1));
            }, 0);
            return {
              transport: "local_ws",
              sendControl: vi.fn(async () => {}),
              sendPose: vi.fn(),
              reconfigure: vi.fn(async () => {}),
              requestIdr: vi.fn(async () => {}),
              close: () => clearTimeout(timer),
            };
          });
        }}
        onReady={(s) => {
          api = s;
        }}
      >
        <Stage />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const host = api!.host;
    const computer = host.client.computer;
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true, actionSpeed: source === "text" ? "fast" : "normal" },
      });
      const sess = await computer.openSession("win:101", {
        workspaceId: "w-renderer",
        mode: "live",
        liveSubMode: "guide",
      });
      setSession(sess.id);
    });
    await waitFor(() => expect(drawImage).toHaveBeenCalled());
    const launch = await screen.findByTestId<HTMLButtonElement>("computer-live-loop-toggle");
    const start = vi.spyOn(computer, "startLiveLoop");
    // A fresh Live session now seeds a new-agent draft from the default
    // executor/model, so the primary action is available without opening the
    // Agent picker first.
    await waitFor(() => expect(launch.disabled).toBe(false));
    fireEvent.click(launch);
    const task = await screen.findByTestId("computer-live-task", {}, { timeout: 5000 });
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0]?.[1]?.maxFps).toBe(source === "text" ? 15 : 5);
    expect(document.querySelector(".comp-stage-top-stack")).toBeNull();
    const sendCommand = host.command.bind(host);
    const command = vi.spyOn(host, "command");
    if (stream) {
      const mic = await screen.findByTestId("computer-live-mic");
      fireEvent.click(mic);
      await waitFor(() => expect(mic.getAttribute("aria-pressed")).toBe("true"));
      expect(within(task).getByRole("textbox")).toBeTruthy();
      expect(screen.getByTestId("computer-live-voice-readout").textContent).toMatch(/protected image/);
      const socket = stream.createdSockets.at(-1)!;
      const say = (text: string) => socket.onmessage?.({ data: JSON.stringify({ type: "final", text }) });
      holdEvents = true;
      let agentId: string | undefined;
      command.mockImplementationOnce(async (...args) => {
        const receipt = await sendCommand(...args);
        agentId = receipt.result?.agentId;
        return { ...receipt, result: { ...receipt.result, turnId: "created-turn" } };
      });
      try {
        act(() => say("Read the chart"));
        await waitFor(() => expect(agentId).toBeTruthy());
        expect(host.getState().agents.some((a) => a.id === agentId)).toBe(false);
        expect(stream.stop).not.toHaveBeenCalled();
        act(() => say("Only the legend"));
        expect(command).toHaveBeenCalledOnce();
      } finally {
        holdEvents = false;
        resumeEvents();
      }
      await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
      expect(command.mock.calls[1]?.[0]).toBe("agent.send");
      expect(command.mock.calls[1]?.[1]).toMatchObject({ agentId, mode: "steer", text: "Only the legend" });
      expect(stream.getUserMedia).toHaveBeenCalledOnce();
      expect(stream.stop).not.toHaveBeenCalled();
      return;
    }
    const field = within(task).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(field, { target: { value: "Read the chart" } });
    expect(field.value).toBe("Read the chart");
    expect(command).not.toHaveBeenCalled();
    const send = within(task).getByRole<HTMLButtonElement>("button", { name: "Send" });
    await waitFor(() => expect(send.disabled).toBe(false));
    fireEvent.click(send);
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith(
        "agent.create",
        expect.objectContaining({
          workspaceId: "w-renderer",
          executor: "codex",
          guidanceScenario: "computer_live",
          text: "Read the chart",
          model: expect.any(String),
        }),
        expect.any(String),
      ),
    );
  });

  it("offers a deliberate Agent selection and does not send images to a text-only executor", async () => {
    let api: ShellApi | undefined;
    render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
        customizeClient={(client) => {
          const snapshot = client.snapshot.bind(client);
          client.snapshot = async (...args) => {
            const data = await snapshot(...args);
            return {
              ...data,
              executors: data.executors.map((e) => ({
                ...e,
                capabilities: { ...e.capabilities, imageInput: false },
              })),
            };
          };
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const computer = api!.host.client.computer;
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode("cs-fx-1", { mode: "live", liveSubMode: "guide" });
    });
    const start = await screen.findByTestId<HTMLButtonElement>("computer-live-loop-toggle");
    const submit = vi.spyOn(api!.host, "command");
    expect(start.disabled).toBe(true);
    fireEvent.click(start);
    expect(screen.queryByTestId("computer-live-mic")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Choose an Agent" }));
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(submit).not.toHaveBeenCalled();
  });

  it("sends Live text to the bound Agent with the current run, preserving the command on an uncertain delivery", async () => {
    let api: ShellApi | undefined;
    render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const host = api!.host;
    const computer = host.client.computer;
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode("cs-fx-1", { mode: "live", liveSubMode: "guide" });
    });
    fireEvent.click(await screen.findByTestId("computer-live-loop-toggle"));
    const panel = await screen.findByTestId("computer-live-task");
    const field = within(panel).getByRole("textbox");
    const send = within(panel).getByRole("button", { name: "Send" });
    const status = await computer.getLiveLoopStatus!("cs-fx-1");
    const command = vi
      .spyOn(host, "command")
      .mockResolvedValueOnce({
        commandId: "unknown",
        status: "rejected",
        result: null,
        error: { code: "outcome_unknown", message: "Retry" },
        at: Date.now(),
      })
      .mockImplementationOnce(async (_type, _args, cid) => ({
        commandId: cid!,
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }));
    fireEvent.change(field, { target: { value: "Point to the chart" } });
    fireEvent.click(send);
    expect(await within(panel).findByRole("alert")).toBeTruthy();
    fireEvent.click(send);
    await waitFor(() => expect((field as HTMLInputElement).value).toBe(""));
    expect(within(panel).getByRole("textbox")).toBe(field);
    expect(within(panel).queryByRole("alert")).toBeNull();
    expect(command.mock.calls).toHaveLength(2);
    expect(command.mock.calls[0]).toEqual(command.mock.calls[1]);
    expect(command).toHaveBeenCalledWith(
      "agent.send",
      expect.objectContaining({
        text: "Point to the chart",
        agentId: "a-scroll",
        mode: "steer",
        computerSessionId: "cs-fx-1",
        computerLiveRunId: status.liveRunId,
      }),
      expect.any(String),
    );
    expect(screen.getByTestId("computer-live-whisper").textContent).toContain("Waiting for the Agent");
  });

  function pendingReceipt() {
    let resolve!: (value: Receipt) => void;
    const promise = new Promise<Receipt>((done) => {
      resolve = done;
    });
    return { resolve, promise };
  }

  async function capsuleHarness(canReceiveImages = true, idle = false) {
    let api: ShellApi | undefined;
    const listeners = new Set<(action: ComputerLiveCapsuleAction) => void>();
    const resolve = vi.fn<NonNullable<WorkbenchComputerLiveAdapter["resolveCapsuleSubmission"]>>(async () => {});
    const push = vi.fn<WorkbenchComputerLiveAdapter["updateCapsuleState"]>(async (patch) => ({
      status: "guide",
      subMode: "guide",
      voiceLevel: 0,
      voiceActive: false,
      label: null,
      locale: "en",
      displayId: null,
      ...patch,
      sessionId: "cs-fx-1",
    }));
    const bridge: WorkbenchComputerLiveAdapter = {
      showCapsule: (state) => push(state ?? {}),
      updateCapsuleState: push,
      hideCapsule: async () => {},
      resolveCapsuleSubmission: resolve,
      setEmergencyShortcut: async () => ({ registered: true, accelerator: null, error: null }),
      onCapsuleAction: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onEmergencyStop: () => () => {},
    };
    render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
        platformOverrides={{ computerLive: bridge }}
        customizeClient={(client) => {
          if (canReceiveImages && !idle) return;
          const snapshot = client.snapshot.bind(client);
          client.snapshot = async (...args) => {
            const data = await snapshot(...args);
            return {
              ...data,
              agents: data.agents.map((a) => (idle && a.id === "a-scroll" ? { ...a, state: "idle" as const } : a)),
              executors: data.executors.map((e) => ({
                ...e,
                capabilities: { ...e.capabilities, imageInput: canReceiveImages, resume: true },
              })),
            };
          };
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const host = api!.host;
    const computer = host.client.computer;
    const sessionId = "cs-fx-1";
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode(sessionId, { mode: "live", liveSubMode: "guide" });
    });
    const focus = vi.spyOn(host, "setObservedAgents");
    const warmAtStart = vi.fn();
    host.warmAgent = warmAtStart;
    if (canReceiveImages) fireEvent.click(await screen.findByTestId("computer-live-loop-toggle"));
    else {
      // Simulate a run opened on another client with no image-capable local recipient.
      await act(async () => {
        await computer.startLiveLoop!(sessionId, { provider: "standard_agent" });
      });
    }
    const panel = await screen.findByTestId("computer-live-task", {}, { timeout: 5000 });
    const field = within(panel).getByRole<HTMLInputElement>("textbox");
    const { liveRunId } = await computer.getLiveLoopStatus!(sessionId);
    const scope = { sessionId, liveRunId: liveRunId! };
    const dispatch = (action: ComputerLiveCapsuleAction) =>
      act(() => {
        for (const listener of listeners) listener(action);
      });
    return { host, push, dispatch, resolve, field, scope, warmAtStart, focus };
  }

  it.each([
    [true, true],
    [false, true],
    [true, false],
  ] as const)(
    "warms the bound idle Agent on Standard Live start and focus (image %s, idle %s)",
    async (images, idle) => {
      const { host, field, warmAtStart } = await capsuleHarness(images, idle);
      expect(warmAtStart.mock.calls).toEqual(images && idle ? [["a-scroll"]] : []);
      const warm = vi.fn();
      host.warmAgent = warm;
      const command = vi.spyOn(host, "command");
      expect(warm).not.toHaveBeenCalled();
      fireEvent.focus(field);
      if (images && idle) expect(warm).toHaveBeenCalledWith("a-scroll");
      else expect(warm).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    },
  );

  it("skips unrelated, unbound, preempted and non-Standard Live sessions", async () => {
    const { host, scope, warmAtStart } = await capsuleHarness(true, true);
    const computer = host.client.computer;
    const session = await computer.getSession(scope.sessionId);
    const loop = await computer.getLiveLoopStatus!(scope.sessionId);
    warmAtStart.mockClear();
    warmLiveAgent(host, { ...session, workspaceId: "another" }, loop);
    warmLiveAgent(host, { ...session, agentId: null }, loop);
    warmLiveAgent(host, { ...session, preempted: true }, loop);
    warmLiveAgent(host, { ...session, state: "closed" }, loop);
    warmLiveAgent(host, session, { ...loop, sessionId: "another" });
    warmLiveAgent(host, session, { ...loop, running: false });
    warmLiveAgent(host, session, { ...loop, state: "paused" });
    warmLiveAgent(host, session, { ...loop, effectiveProvider: "openai_realtime" });
    expect(warmAtStart).not.toHaveBeenCalled();
    warmLiveAgent(host, { ...session, agentId: null }, loop, "a-scroll");
    expect(warmAtStart).toHaveBeenCalledExactlyOnceWith("a-scroll");
  });

  it("observes the visible Live recipient for streaming deltas and releases it on stop", async () => {
    const { focus } = await capsuleHarness();
    await waitFor(() => expect(focus).toHaveBeenLastCalledWith(["a-scroll"]));
    fireEvent.click(screen.getByTestId("computer-live-loop-toggle"));
    await waitFor(() => expect(focus).toHaveBeenLastCalledWith([]));
  });

  it("keeps a desktop capsule following the accepted reply while the main window releases input", async () => {
    const { host, dispatch, scope, push, focus } = await capsuleHarness();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const show = (value: DocumentVisibilityState) =>
      act(() => {
        visibility.mockReturnValue(value);
        document.dispatchEvent(new Event("visibilitychange"));
      });
    const agentId = "a-scroll",
      turnId = "live-minimize";
    const { turns } = await host.client.conversation(agentId);
    const turn = { ...turns.at(-1)!, id: turnId, status: "running" as const };
    const input: ItemOf<"user_message"> = {
      id: "new",
      agentId,
      turnId,
      order: 1,
      createdAt: 1,
      kind: "user_message",
      text: "Right",
      mentions: [],
      computerLiveInput: true,
    };
    const reply: ItemOf<"agent_message"> = {
      id: "answer",
      agentId,
      turnId,
      order: 2,
      createdAt: 2,
      kind: "agent_message",
      text: "Right is blue",
      computerLiveInputId: input.id,
      streaming: true,
    };
    const read = vi
      .spyOn(host.client, "conversation")
      .mockResolvedValue({ agentId, turns: [turn], items: [input, reply] });
    const command = vi.spyOn(host, "command").mockImplementation(async (_type, _input, cid) => ({
      commandId: cid!,
      status: "accepted",
      result: { agentId, turnId, itemId: input.id },
      error: null,
      at: 1,
    }));
    const last = () => push.mock.calls.at(-1)?.[0];
    try {
      dispatch({ ...scope, kind: "submit", submissionId: "first", text: input.text });
      await waitFor(() => expect(last()?.transcript).toBe(reply.text));
      show("hidden");
      await waitFor(() =>
        expect(last()).toMatchObject({
          transcript: reply.text,
          canTalk: false,
          canSubmit: false,
          micOpen: false,
          progressLabel: null,
        }),
      );
      expect(focus).toHaveBeenLastCalledWith([agentId]);
      const text = "Right is blue. Left is red.";
      read.mockResolvedValue({ agentId, turns: [turn], items: [input, { ...reply, text }] });
      await act(() => host.loadConversation(agentId, { silent: true }));
      await waitFor(() => expect(last()?.transcript).toBe(text));
      show("visible");
      await waitFor(() => expect(last()).toMatchObject({ transcript: text, canSubmit: true, micOpen: false }));
      expect(command).toHaveBeenCalledOnce();
    } finally {
      visibility.mockRestore();
    }
  });

  it("streams a new Live turn when the Agent projection still says running and the initial receipt matches", async () => {
    const { host, dispatch, scope, resolve, push } = await capsuleHarness();
    const agentId = "a-scroll",
      turnId = "new-live-turn";
    expect(host.getState().agents.find((a) => a.id === agentId)?.state).toBe("running");
    const original = await host.client.conversation(agentId);
    const turn = { ...original.turns.at(-1)!, id: turnId, status: "running" as const };
    const input: ItemOf<"user_message"> = {
      agentId,
      turnId,
      createdAt: 1,
      id: "new-question",
      order: 0,
      kind: "user_message",
      computerLiveInput: true,
      text: "Right",
      mentions: [],
    };
    const reply: ItemOf<"agent_message"> = {
      agentId,
      turnId,
      createdAt: 2,
      id: "reply",
      order: 1,
      kind: "agent_message",
      text: "Right is blue",
      streaming: true,
    };
    const read = vi
      .spyOn(host.client, "conversation")
      .mockResolvedValue({ agentId, turns: [turn], items: [{ ...input, id: "unrelated" }, reply] });
    vi.spyOn(host, "command").mockImplementation(async (_type, _input, cid) => ({
      commandId: cid!,
      status: "accepted",
      result: { agentId, turnId, itemId: input.id },
      error: null,
      at: 1,
    }));
    dispatch({ ...scope, kind: "submit", submissionId: "new", text: input.text });
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "new", status: "accepted" }));
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText(reply.text)).toBeNull();
    read.mockResolvedValue({ agentId, turns: [turn], items: [input, reply] });
    await act(() => host.loadConversation(agentId, { silent: true }));
    await waitFor(() => expect(push.mock.calls.at(-1)?.[0]?.transcript).toBe(reply.text));
    const caption = screen.getByTestId("computer-live-whisper");
    expect(caption.textContent).toBe(reply.text);
    expect(caption.getAttribute("role")).toBe("status");
    expect(caption.closest("button")).toBeNull();
  });

  it.each([true, false])("keeps old same-turn output out of a corrected caption (initially idle %s)", async (idle) => {
    const { host, dispatch, scope, resolve, push } = await capsuleHarness(true, idle);
    const agentId = "a-scroll",
      turnId = "live-ordered";
    const original = await host.client.conversation(agentId);
    const item = { agentId, turnId, createdAt: 1 };
    const turn = { ...original.turns.at(-1)!, id: turnId, status: "running" as const };
    const first: ItemOf<"user_message"> = {
      ...item,
      id: "prompt1",
      order: 0,
      kind: "user_message",
      computerLiveInput: true,
      text: "Point to this",
      mentions: [],
    };
    const old: ItemOf<"agent_message"> = {
      ...item,
      id: "reply1",
      order: 1,
      kind: "agent_message",
      text: "First reply",
      streaming: true,
    };
    const second: ItemOf<"user_message"> = { ...first, id: "prompt2", order: 2, text: "Other side" };
    const late: ItemOf<"agent_message"> = {
      ...old,
      id: "reply2",
      order: 3,
      text: "Stale fragment",
      createdAt: Date.now() + 5000,
    };
    const final: ItemOf<"agent_message"> = {
      ...old,
      id: "reply3",
      order: 4,
      text: "Corrected reply",
      streaming: false,
    };
    const read = vi
      .spyOn(host.client, "conversation")
      .mockResolvedValue({ agentId, turns: [turn], items: [first, old] });
    vi.spyOn(host, "command").mockImplementation(async (_type, _input, cid) => ({
      commandId: cid!,
      status: "accepted",
      result: { agentId, turnId, ...("text" in _input && _input.text === second.text ? { itemId: second.id } : {}) },
      error: null,
      at: 1,
    }));
    const send = async (id: string, text: string) => {
      dispatch({ ...scope, kind: "submit", submissionId: id, text });
      await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: id, status: "accepted" }));
    };
    if (idle) {
      await send("first", first.text);
      await waitFor(() => expect(screen.getByTestId("computer-live-whisper").textContent).toBe(old.text));
    }
    await send("second", second.text);
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText(old.text)).toBeNull();
    read.mockResolvedValue({
      agentId,
      turns: [turn],
      items: [first, { ...old, createdAt: Date.now() + 3000 }, second, late],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText(late.text)).toBeNull();
    expect(push.mock.calls.at(-1)?.[0]?.transcript).toBeNull();
    const stream = { ...final, text: "Corrected", streaming: true, computerLiveInputId: second.id };
    read.mockResolvedValue({
      agentId,
      turns: [turn],
      items: [first, old, second, { ...stream, computerLiveInputId: first.id }],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText(stream.text)).toBeNull();
    read.mockResolvedValue({ agentId, turns: [turn], items: [first, old, second, late, stream] });
    await act(() => host.loadConversation(agentId, { silent: true }));
    await waitFor(() => expect(screen.getByTestId("computer-live-whisper").textContent).toBe(stream.text));
    await waitFor(() => expect(push.mock.calls.at(-1)?.[0]?.transcript).toBe(stream.text));
    // A different command in the same turn can reach the projection first.
    const other = { ...second, id: "prompt3", order: 5 };
    read.mockResolvedValue({
      agentId,
      turns: [turn],
      items: [
        first,
        old,
        second,
        stream,
        other,
        { ...stream, id: "reply4", order: 6, computerLiveInputId: other.id, text: "Other operator" },
      ],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText("Other operator")).toBeNull();
    expect(screen.queryByText(stream.text)).toBeNull();
    read.mockResolvedValue({
      agentId,
      turns: [{ ...turn, status: "completed" }],
      items: [
        first,
        old,
        second,
        { ...final, computerLiveInputId: second.id },
        { ...late, order: 5, streaming: false },
      ],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.getByTestId("computer-live-whisper").textContent).toBe(final.text);
    read.mockResolvedValue({
      agentId,
      turns: [{ ...turn, status: "completed" }],
      items: [first, { ...old, streaming: false }, second],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    expect(screen.queryByText(old.text)).toBeNull();
    read.mockResolvedValue({
      agentId,
      turns: [{ ...turn, status: "completed" }],
      items: [first, old, second, late, final],
    });
    await act(() => host.loadConversation(agentId, { silent: true }));
    await waitFor(() => expect(screen.getByTestId("computer-live-whisper").textContent).toBe(final.text));
  });

  it("keeps Live input ready and shows model and delivery details only on demand", async () => {
    const { field, host } = await capsuleHarness(true, true);
    const bar = screen.getByTestId("computer-live-bar");
    const controls = within(bar).getByRole("button", { name: "Controls" });
    const command = vi.spyOn(host, "command");
    expect(within(bar).getByRole("textbox")).toBe(field);
    expect(bar.querySelector(".comp-live-model, details")).toBeNull();
    expect(bar.textContent).not.toMatch(/protected image|Captured|Click, scroll or type/);
    field.focus();
    fireEvent.change(field, { target: { value: "Read the chart" } });
    expect(within(bar).getByText(/protected image/)).toBeTruthy();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(document.activeElement).not.toBe(field);
    fireEvent.click(controls);
    expect(bar.querySelector(".comp-live-model")).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Connection diagnostics" }));
    const stats = await screen.findByTestId("computer-stage-diagnostics-pop");
    expect(within(stats).getByText("Captured 0 · Sent 0")).toBeTruthy();
    expect(within(stats).queryByText(/P50/)).toBeNull();
    fireEvent.click(controls);
    expect(screen.queryByTestId("computer-stage-diagnostics-pop")).toBeNull();
    expect(bar.querySelector(".comp-live-model")).toBeNull();
    expect(within(bar).getByRole("textbox")).toBe(field);
    expect(field.value).toBe("Read the chart");
    fireEvent.change(field, { target: { value: "" } });
    expect(within(bar).queryByText(/protected image/)).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps speech and stale capsule input inactive when the recipient cannot receive pictures", async () => {
    const { host, push, dispatch, scope } = await capsuleHarness(false);
    expect(screen.getByTestId<HTMLButtonElement>("computer-live-mic").disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Choose an Agent" })).toBeTruthy();
    const command = vi.spyOn(host, "command");
    dispatch({ ...scope, kind: "submit", submissionId: "not-ready", text: "Old submission" });
    expect(push).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it("acknowledges a capsule submission once per gesture and leaves matching and newer workbench drafts independent", async () => {
    const { host, push, dispatch, resolve, field, scope } = await capsuleHarness();
    const gate = pendingReceipt();
    const command = vi.spyOn(host, "command").mockReturnValueOnce(gate.promise);
    fireEvent.change(field, { target: { value: "Point here" } });
    const action = { ...scope, kind: "submit" as const, text: "Point here", submissionId: "one" };
    dispatch({ ...action, liveRunId: "retired" });
    dispatch({ ...action, sessionId: "other" });
    expect(command).not.toHaveBeenCalled();
    dispatch(action);
    dispatch(action);
    expect(command).toHaveBeenCalledOnce();
    expect(resolve).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ progressLabel: "Sending" }));
    fireEvent.change(field, { target: { value: "Another question" } });
    await act(async () =>
      gate.resolve({
        commandId: command.mock.calls[0]![2]!,
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }),
    );
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "one", status: "accepted" });
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe("Another question");
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ progressLabel: "Waiting for the Agent…" }));
    command.mockImplementationOnce(async (_type, _args, cid) => ({
      commandId: cid!,
      status: "rejected",
      result: null,
      error: { code: "forbidden", message: "Denied" },
      at: Date.now(),
    }));
    dispatch({ ...action, submissionId: "two", text: "Changed" });
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "two", status: "rejected" }));
    expect(field.value).toBe("Another question");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ progressLabel: "Delivery failed. Check the conversation." }),
    );
  });

  it("does not mark an unrelated Host receipt as a successful capsule submission", async () => {
    const { host, dispatch, resolve, scope, field } = await capsuleHarness();
    vi.spyOn(host, "command").mockResolvedValueOnce({
      commandId: "unrelated",
      status: "accepted",
      result: { agentId: "a-scroll" },
      error: null,
      at: Date.now(),
    });
    dispatch({ ...scope, kind: "submit", text: "Keep this", submissionId: "first" });
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "first", status: "unknown" }));
    expect(field.value).toBe("Keep this");
    expect(field.readOnly).toBe(true);
  });

  it("keeps the original capsule command recoverable without re-sending when a new draft is present", async () => {
    const { host, dispatch, resolve, scope, field } = await capsuleHarness();
    const getReceipt = vi.fn<NonNullable<typeof host.recoverReceipt>>().mockResolvedValue(null);
    host.recoverReceipt = getReceipt;
    const command = vi.spyOn(host, "command").mockRejectedValueOnce(new Error("offline"));
    fireEvent.change(field, { target: { value: "Second question" } });
    dispatch({ ...scope, kind: "submit", text: "First question", submissionId: "unknown" });
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "unknown", status: "unknown" }));
    const commandId = command.mock.calls[0]![2]!;
    expect(field.value).toBe("First question");
    expect(screen.getByTestId("live-held-drafts").textContent).toContain("Second question");
    const check = screen.getByRole("button", { name: "Check receipt" });
    const saved = {
      commandId,
      status: "accepted" as const,
      result: { agentId: "a-scroll" },
      error: null,
      at: Date.now(),
    };
    getReceipt
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...saved, commandId: "other" })
      .mockResolvedValueOnce(saved);
    for (let i = 1; i <= 2; i++) {
      await act(async () => {
        fireEvent.click(check);
      });
      expect(getReceipt).toHaveBeenCalledTimes(i);
      expect(field.value).toBe("First question");
      expect(command).toHaveBeenCalledOnce();
      expect(resolve).toHaveBeenCalledOnce();
    }
    await act(async () => {
      fireEvent.click(check);
    });
    expect(getReceipt).toHaveBeenLastCalledWith(
      expect.objectContaining({ commandId, text: "First question", computerLiveRunId: scope.liveRunId }),
    );
    expect(field.value).toBe("Second question");
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith({ ...scope, submissionId: "unknown", status: "accepted" });
    dispatch({ ...scope, kind: "submit", text: "First question", submissionId: "unknown" });
    expect(command).toHaveBeenCalledOnce();
    command.mockImplementationOnce(async (_type, _args, cid) => ({ ...saved, commandId: cid! }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    expect(command.mock.calls[1]![2]).not.toBe(commandId);
  });

  it.each(["discarded", "rejected"] as const)(
    "releases exactly the original unresolved capsule input when %s and keeps the next edit",
    async (status) => {
      const { host, dispatch, resolve, scope, field } = await capsuleHarness();
      const command = vi.spyOn(host, "command").mockRejectedValueOnce(new Error("offline"));
      const recover = vi.fn<NonNullable<typeof host.recoverReceipt>>();
      host.recoverReceipt = recover;
      const submission = { ...scope, kind: "submit" as const, submissionId: "pending", text: "Find the last result" };
      fireEvent.change(field, { target: { value: "Change the heading" } });
      dispatch(submission);
      await waitFor(() =>
        expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "pending", status: "unknown" }),
      );
      const discard = screen.getByRole<HTMLButtonElement>("button", {
        name: "Discard saved draft · Find the last result",
      });
      expect(discard.closest(".comp-live-task-field")?.querySelector("input")).toBe(field);
      expect(screen.getByTestId("live-held-drafts").textContent).toContain("Change the heading");
      expect(screen.getByTestId("live-held-drafts").querySelector("button")).toBeNull();
      dispatch(submission);
      if (status === "discarded") {
        fireEvent.click(discard);
        expect(recover).not.toHaveBeenCalled();
        expect(document.activeElement).toBe(field);
      } else {
        const gate = pendingReceipt();
        recover.mockReturnValueOnce(gate.promise);
        fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
        expect(discard.disabled).toBe(true);
        await act(async () =>
          gate.resolve({
            commandId: command.mock.calls[0]![2]!,
            status: "rejected",
            result: null,
            error: { code: "forbidden", message: "Denied" },
            at: Date.now(),
          }),
        );
        expect(recover).toHaveBeenCalledOnce();
      }
      expect(resolve).toHaveBeenCalledTimes(2);
      expect(resolve).toHaveBeenLastCalledWith({ ...scope, submissionId: "pending", status });
      expect(field.value).toBe("Change the heading");
      expect(field.readOnly).toBe(false);
      fireEvent.change(field, { target: { value: "Change only the first heading" } });
      dispatch(submission);
      expect(command).toHaveBeenCalledOnce();
      command.mockImplementationOnce(async (_type, _args, cid) => ({
        commandId: cid!,
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });
      expect(command).toHaveBeenCalledTimes(2);
      expect(command.mock.calls[1]![1]).toMatchObject({ text: "Change only the first heading" });
      expect(resolve).toHaveBeenCalledTimes(2);
    },
  );

  it("does not unlock a new Live run with a delayed recovery receipt", async () => {
    const { host, dispatch, resolve, scope } = await capsuleHarness();
    const gate = pendingReceipt();
    host.recoverReceipt = vi.fn<NonNullable<typeof host.recoverReceipt>>().mockReturnValueOnce(gate.promise);
    const command = vi.spyOn(host, "command").mockRejectedValueOnce(new Error("offline"));
    dispatch({ ...scope, kind: "submit", submissionId: "old", text: "Find original result" });
    await waitFor(() => expect(resolve).toHaveBeenCalledWith({ ...scope, submissionId: "old", status: "unknown" }));
    fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop Live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start Live" }));
    const fresh = within(await screen.findByTestId("computer-live-task")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(fresh, { target: { value: "New task" } });
    await act(async () =>
      gate.resolve({
        commandId: command.mock.calls[0]![2]!,
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }),
    );
    expect(resolve).toHaveBeenCalledOnce();
    expect(fresh.value).toBe("New task");
    expect(command).toHaveBeenCalledOnce();
  });

  it("focuses the requested task without sending and ignores a late receipt after restart", async () => {
    const { host, dispatch, resolve, scope } = await capsuleHarness();
    const gate = pendingReceipt();
    const command = vi.spyOn(host, "command").mockReturnValueOnce(gate.promise);
    expect(screen.getByTestId("computer-live-engine-status").hasAttribute("aria-expanded")).toBe(false);
    dispatch({ ...scope, kind: "open-task" });
    const field = within(await screen.findByTestId("computer-live-task")).getByRole("textbox");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(command).not.toHaveBeenCalled();
    dispatch({ ...scope, kind: "submit", text: "Previous task", submissionId: "late" });
    expect(command).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Stop Live" }));
    fireEvent.click(await screen.findByRole("button", { name: "Start Live" }));
    const fresh = within(await screen.findByTestId("computer-live-task")).getByRole<HTMLInputElement>("textbox");
    fireEvent.change(fresh, { target: { value: "New task" } });
    await act(async () =>
      gate.resolve({
        commandId: "previous",
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }),
    );
    expect(resolve).not.toHaveBeenCalled();
    expect(fresh.value).toBe("New task");
    expect(command).toHaveBeenCalledOnce();
  });

  async function liveStatusHarness() {
    let api: ShellApi | undefined;
    const id = "cs-fx-1";
    const readers = vi.fn();
    const streams: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
    const hint = () => streams.at(-1)?.onControl?.({ type: "live.status.changed" });
    let feedback: string | null = null;
    let reject = false;
    let release!: () => void;
    let hold = false;
    let hide!: (value: boolean) => void;
    function Tab() {
      const [hidden, setHidden] = useState(false);
      hide = setHidden;
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <ComputerTabView sessionId={id} />
        </TabVisibilityContext.Provider>
      );
    }
    const { unmount } = render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
        customizeClient={(client) => {
          const connect = client.computer.connectStream.bind(client.computer);
          client.computer.connectStream = (...args) => {
            streams.push(args[1]);
            return connect(...args);
          };
          const read = client.computer.getLiveLoopStatus!.bind(client.computer);
          client.computer.getLiveLoopStatus = async (...args) => {
            readers();
            if (reject) throw Object.assign(new Error("Denied"), { status: 403 });
            const snapshot = await read(...args);
            if (hold)
              await new Promise<void>((resolve) => {
                release = resolve;
              });
            return feedback
              ? { ...snapshot, state: "speaking" as const, lastTranscript: feedback, lastAssistantText: feedback }
              : snapshot;
          };
        }}
      >
        <Tab />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const computer = api!.host.client.computer;
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode(id, { mode: "live", liveSubMode: "guide" });
    });
    const running = () => screen.getByTestId("computer-live-loop-toggle").getAttribute("data-running");
    await waitFor(() => expect(readers).toHaveBeenCalled());
    await computer.startLiveLoop!(id, { provider: "standard_agent" });
    hold = true;
    readers.mockClear();
    hint();
    expect(readers).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(release).toBeTypeOf("function"));
    return {
      computer,
      id,
      hint,
      readers,
      running,
      streams,
      hide,
      unmount,
      readGate: () => release,
      resume: () => {
        hold = false;
      },
      reply: (text: string) => {
        feedback = text;
      },
      deny: () => {
        reject = true;
      },
    };
  }

  it.each(["automatic", "manual"])("promotes to Live Act after %s background control", async (kind) => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
    const { computer, id, resume, readGate, streams, unmount } = await liveStatusHarness();
    resume();
    await act(async () => {
      readGate()();
      await computer.cancelHandoff!(id);
      await computer.transferMode(id, { mode: "background" });
    });
    const promote = await screen.findByTestId("computer-live-promote");
    await act(async () => {
      streams.at(-1)?.onTransportChange?.("local_ws");
      streams.at(-1)?.onFrame(liveFixtureFrame(1));
    });
    const surface = document.querySelector<HTMLElement>(".comp-gesture-surface")!;
    const release = vi.spyOn(computer, "releaseControl");
    if (kind === "automatic") {
      vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 1440, height: 900 }));
      fireEvent.pointerDown(surface, { pointerType: "mouse", pointerId: 1, button: 0, clientX: 180, clientY: 250 });
      fireEvent.pointerUp(surface, { pointerType: "mouse", pointerId: 1, button: 0, clientX: 180, clientY: 250 });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Take Over" }));
    }
    await screen.findByRole("button", { name: "Observe" });
    const prior = (await computer.getSession(id)).controller.leaseId;
    expect(prior).toBeTruthy();
    fireEvent.click(promote);
    await screen.findByTestId("live-setup");
    if (kind === "automatic") {
      await waitFor(() => expect(release).toHaveBeenCalledExactlyOnceWith(id, prior));
      await waitFor(async () => expect((await computer.getSession(id)).controller.kind).toBe("none"));
    } else {
      expect((await computer.getSession(id)).controller.leaseId).toBe(prior);
      expect(release).not.toHaveBeenCalled();
    }
    unmount();
  });

  it("offers one-step recovery from a real pause and keeps shared input off until the operator resumes", async () => {
    const { computer, id, resume, readGate, unmount } = await liveStatusHarness();
    resume();
    await act(async () => {
      readGate()();
      await computer.cancelHandoff!(id);
      await computer.transferMode(id, { mode: "live", liveSubMode: "act" });
      await computer.triggerBargeIn(id, "physical_preempt");
    });
    const recover = await screen.findByRole("button", { name: "Resume sharing control" });
    const resumeSession = vi.spyOn(computer, "resumeSession");
    expect(document.querySelector(".comp-gesture-surface.is-interactive")).toBeNull();
    fireEvent.click(recover);
    await waitFor(() => expect(screen.queryByTestId("computer-live-preempted")).toBeNull());
    expect(resumeSession).toHaveBeenCalledExactlyOnceWith(id);
    unmount();
  });

  it("publishes confirmed Live runs while every status request overlaps another hint", async () => {
    const { computer, id, hint, readers, running, readGate, unmount } = await liveStatusHarness();
    const overlap = async () => {
      const release = readGate();
      hint();
      await act(async () => release());
      await waitFor(() => expect(readGate()).not.toBe(release));
    };
    // A different run started while the first response was in flight. Do
    // not let a second superseded read confirm the previous generation.
    await computer.stopLiveLoop!(id);
    await computer.startLiveLoop!(id, { provider: "standard_agent" });
    await overlap();
    expect(running()).toBe("false");
    await overlap();
    expect(running()).toBe("false");
    await overlap();
    expect(running()).toBe("true");
    expect(readers).toHaveBeenCalledTimes(4);
    unmount();
    await act(async () => readGate()());
    expect(readers).toHaveBeenCalledTimes(4);
  });

  it("refreshes Live on a control hint, suppresses a superseded GET and blocks further hints after denial", async () => {
    const { computer, id, hint, readers, running, streams, hide, unmount, readGate, resume, reply, deny } =
      await liveStatusHarness();
    await computer.stopLiveLoop!(id);
    for (let i = 0; i < 50; i++) hint();
    expect(readers).toHaveBeenCalledTimes(1);
    const stale = readGate();
    await act(async () => stale());
    expect(readers).toHaveBeenCalledTimes(2);
    expect(running()).toBe("false");
    await waitFor(() => expect(readGate()).not.toBe(stale));
    resume();
    await act(async () => readGate()());
    expect(running()).toBe("false");

    await computer.startLiveLoop!(id, { provider: "standard_agent" });
    hint();
    await waitFor(() => expect(running()).toBe("true"), { timeout: 500 });
    const feedback = "A first reply";
    reply(feedback);
    hint();
    await waitFor(() => expect(screen.getByTestId("computer-live-whisper").textContent).toBe(feedback), {
      timeout: 500,
    });
    const oldStream = streams.at(-1)!;
    readers.mockClear();
    act(() => hide(true));
    hint();
    expect(readers).not.toHaveBeenCalled();
    act(() => hide(false));
    expect(readers).toHaveBeenCalledTimes(1);
    expect(streams.at(-1)).not.toBe(oldStream);
    oldStream.onControl?.({ type: "live.status.changed" });
    expect(readers).toHaveBeenCalledTimes(1);
    deny();
    await act(async () => hint());
    expect(await screen.findByRole("button", { name: "Retry" })).toBeTruthy();
    readers.mockClear();
    hint();
    expect(readers).not.toHaveBeenCalled();
    unmount();
    hint();
    expect(readers).not.toHaveBeenCalled();
  });

  it("retries an unknown Live status without starting a runner, then notices a start from another client", async () => {
    let api: ShellApi | undefined;
    const observedIdle = vi.fn();
    let unavailable = true;
    const launch = vi.fn();
    render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
        customizeClient={(client) => {
          const read = client.computer.getLiveLoopStatus?.bind(client.computer);
          if (!read) throw new Error("Missing fixture status");
          const start = client.computer.startLiveLoop!.bind(client.computer);
          client.computer.startLiveLoop = (...args) => {
            launch();
            return start(...args);
          };
          client.computer.getLiveLoopStatus = async (id, signal) => {
            if (unavailable) throw Object.assign(new Error("Unavailable"), { status: 501 });
            const status = await read(id, signal);
            if (status.state === "idle" && !signal?.aborted) observedIdle();
            return status;
          };
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const computer = api!.host.client.computer;
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode("cs-fx-1", { mode: "live", liveSubMode: "guide" });
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry.getAttribute("aria-description")).toMatch(/Live status unavailable/);
    unavailable = false;
    fireEvent.click(retry);
    await waitFor(() => expect(observedIdle).toHaveBeenCalled());
    expect(launch).not.toHaveBeenCalled();
    const start = screen.getByTestId("computer-live-loop-toggle");
    expect(start.getAttribute("data-running")).toBe("false");
    expect(start.closest(".comp-live-setup")).toBeTruthy();
    expect(document.querySelector(".comp-observe-hint, .comp-live-dock-anchor")).toBeNull();
    expect(screen.queryByTestId("computer-live-bar")).toBeNull();
    await computer.startLiveLoop?.("cs-fx-1", { provider: "standard_agent" });
    await waitFor(
      () => expect(screen.getByTestId("computer-live-loop-toggle").getAttribute("data-running")).toBe("true"),
      { timeout: 4500 },
    );
  });

  it("ComputerStageView renders Live Mode pill bar with Start/Stop Live loop, Test Guide circle, Desktop capsule auto-bridge, Preempted badge, and Background handoff", async () => {
    const transferSpy = vi.fn();
    const startLoopSpy = vi.fn();
    const stopLoopSpy = vi.fn();
    const upsertAnnotationsSpy = vi.fn();
    const emergencyStopSpy = vi.fn();
    let activeApi: ShellApi | null = null;

    const capsuleActionListeners = new Set<(action: ComputerLiveCapsuleAction) => void>();
    const emergencyListeners = new Set<(ev: ComputerLiveEmergencyStopPayload) => void>();
    const showCapsuleSpy = vi.fn(async (state?: { sessionId?: string | null }) => ({
      sessionId: state?.sessionId ?? "cs-fx-1",
      status: "guide" as const,
      subMode: "guide" as const,
      voiceLevel: 0,
      voiceActive: false,
      label: null,
      locale: "en" as const,
      displayId: null,
    }));
    const updateCapsuleSpy = vi.fn(async () => ({
      sessionId: "cs-fx-1",
      status: "act" as const,
      subMode: "act" as const,
      voiceLevel: 0,
      voiceActive: false,
      label: null,
      locale: "en" as const,
      displayId: null,
    }));
    const hideCapsuleSpy = vi.fn(async () => {});
    const mockComputerLive: WorkbenchComputerLiveAdapter = {
      showCapsule: showCapsuleSpy,
      hideCapsule: hideCapsuleSpy,
      updateCapsuleState: updateCapsuleSpy,
      setEmergencyShortcut: vi.fn(async (accelerator: string) => ({ registered: true, accelerator, error: null })),
      onCapsuleAction: vi.fn((listener: (action: ComputerLiveCapsuleAction) => void) => {
        capsuleActionListeners.add(listener);
        return () => capsuleActionListeners.delete(listener);
      }),
      onEmergencyStop: vi.fn((listener: (ev: ComputerLiveEmergencyStopPayload) => void) => {
        emergencyListeners.add(listener);
        return () => emergencyListeners.delete(listener);
      }),
    };

    const { unmount } = render(
      <TestHarness
        platformOverrides={{ computerLive: mockComputerLive }}
        onReady={(api) => {
          activeApi = api;
        }}
        customizeClient={(client) => {
          const origTransfer = client.computer.transferMode.bind(client.computer);
          client.computer.transferMode = async (id, req) => {
            transferSpy(id, req);
            return origTransfer(id, req);
          };
          const origUpsert = client.computer.upsertAnnotations.bind(client.computer);
          client.computer.upsertAnnotations = async (id, body) => {
            upsertAnnotationsSpy(id, body);
            return origUpsert(id, body);
          };
          const origStop = client.computer.emergencyStop.bind(client.computer);
          client.computer.emergencyStop = async (id, reason, signal, requestId) => {
            emergencyStopSpy(id, reason);
            return origStop(id, reason, signal, requestId);
          };
          const origStartLoop = client.computer.startLiveLoop?.bind(client.computer);
          if (origStartLoop) {
            client.computer.startLiveLoop = async (id, req, signal) => {
              startLoopSpy(id, req);
              return origStartLoop(id, req, signal);
            };
          }
          const origStopLoop = client.computer.stopLiveLoop?.bind(client.computer);
          if (origStopLoop) {
            client.computer.stopLiveLoop = async (id, signal) => {
              stopLoopSpy(id);
              return origStopLoop(id, signal);
            };
          }
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );

    // Enable Live mode in Host settings first so Go Live button appears on a background session
    await waitFor(() => expect(activeApi).not.toBeNull());
    await act(async () => {
      await activeApi!.host.client.computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true, defaultSubMode: "guide" },
      });
    });

    const goLiveBtn = await screen.findByRole("button", { name: "Go Live" });
    fireEvent.click(goLiveBtn);
    await waitFor(() =>
      expect(transferSpy).toHaveBeenCalledWith(
        "cs-fx-1",
        expect.objectContaining({ mode: "live", liveSubMode: "act", reason: "promote_to_live" }),
      ),
    );

    const start = await screen.findByTestId("computer-live-loop-toggle");
    expect(start.closest(".comp-live-setup")).toBeTruthy();
    expect(showCapsuleSpy).not.toHaveBeenCalled();
    expect(screen.queryByTestId("computer-live-bar")).toBeNull();
    fireEvent.click(start);
    await waitFor(() =>
      expect(showCapsuleSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "cs-fx-1",
          status: "act",
          subMode: "act",
          transcript: null,
          providerLabel: "Sharing",
        }),
      ),
    );

    // Sharing, not the session mode, makes the dock and capsule visible.
    const liveBar = await screen.findByTestId("computer-live-bar");
    await waitFor(() => expect(liveBar.getAttribute("data-live-mode")).toBe("live"));
    expect(liveBar.closest(".comp-stage-frame")).toBeNull();
    expect(liveBar.closest(".comp-stage-col")?.querySelector(".comp-stage-frame")).toBeTruthy();
    expect(liveBar.closest(".comp-stage-col")?.querySelector(".comp-stage-telemetry")).toBeNull();
    const liveOrb = liveBar.querySelector<HTMLElement>(".comp-live-orb");
    expect(liveOrb?.getAttribute("data-state")).toBe("idle");
    const engineStatus = within(liveBar).getByTestId("computer-live-engine-status");
    expect(engineStatus.getAttribute("data-tier")).toBe("standard");

    // Standard Live shares the screen without opening a microphone.
    const loopToggleBtn = within(liveBar).getByTestId("computer-live-loop-toggle");
    await waitFor(() => expect(startLoopSpy).toHaveBeenCalledWith("cs-fx-1", expect.any(Object)));
    await waitFor(() => expect(loopToggleBtn.getAttribute("data-running")).toBe("true"));
    expect(within(liveBar).getByText("Stop Live")).toBeTruthy();
    expect(engineStatus.getAttribute("data-runner-state")).toBe("listening");
    expect(within(engineStatus).getByText("Connecting")).toBeTruthy();
    expect(within(engineStatus).queryByText("Listening")).toBeNull();
    expect(engineStatus.getAttribute("aria-description")).toBe("Standard Live");
    expect(engineStatus.closest("button")).toBeNull();
    expect(within(liveBar).getByRole("textbox")).toBeTruthy();
    expect(liveOrb?.getAttribute("data-state")).toBe("idle");
    expect(liveOrb?.getAttribute("aria-pressed")).toBe("false");

    // Test Guide Circle icon button draws a 3-second click-through circle + label
    const testGuideBtn = within(liveBar).getByTestId("computer-live-test-guide");
    expect(testGuideBtn.getAttribute("aria-label")).toBe("Test Guide");
    fireEvent.click(testGuideBtn);
    await waitFor(() =>
      expect(upsertAnnotationsSpy).toHaveBeenCalledWith(
        "cs-fx-1",
        expect.objectContaining({
          annotations: expect.arrayContaining([
            expect.objectContaining({ kind: "circle", ttlMs: 3000 }),
            expect.objectContaining({ kind: "label", ttlMs: 3000 }),
          ]),
        }),
      ),
    );

    expect(within(liveBar).queryByRole("button", { name: "Guide" })).toBeNull();
    expect(within(liveBar).queryByRole("button", { name: "Act" })).toBeNull();
    expect(within(liveBar).getByRole<HTMLButtonElement>("button", { name: "Move to Background" }).disabled).toBe(false);

    // A sensitive handoff must not expose a shortcut around its resolution.
    await act(async () => {
      await activeApi!.host.client.computer.triggerBargeIn("cs-fx-1", "voice_barge_in");
    });
    await within(liveBar).findByText("Paused");
    expect(within(liveBar).queryByRole("button", { name: "Resume sharing control" })).toBeNull();

    // Capsule action `handoff-bg` moves session to Background and hides Desktop floating capsule
    act(() => {
      for (const listener of capsuleActionListeners) {
        listener({ kind: "handoff-bg", sessionId: "cs-fx-1" });
      }
    });
    await waitFor(() =>
      expect(transferSpy).toHaveBeenCalledWith("cs-fx-1", {
        mode: "background",
        reason: "handoff_to_background",
      }),
    );
    await waitFor(() => expect(hideCapsuleSpy).toHaveBeenCalled());

    // Promote back to Live and verify Desktop global emergency-stop event stops session and unmount hides capsule
    const goLiveAgain = await screen.findByRole("button", { name: "Go Live" });
    fireEvent.click(goLiveAgain);
    const restart = await screen.findByRole("button", { name: "Start Live" });
    expect(screen.queryByTestId("computer-live-bar")).toBeNull();
    fireEvent.click(restart);
    await screen.findByTestId("computer-live-bar");
    fireEvent.click(screen.getByRole("button", { name: "Stop Live" }));
    await waitFor(() => expect(stopLoopSpy).toHaveBeenCalledWith("cs-fx-1"));
    await waitFor(() =>
      expect(screen.getByTestId("computer-live-loop-toggle").getAttribute("data-running")).toBe("false"),
    );
    expect(screen.queryByTestId("computer-live-bar")).toBeNull();
    expect(hideCapsuleSpy).toHaveBeenLastCalledWith("cs-fx-1");
    fireEvent.click(await screen.findByRole("button", { name: "Start Live" }));
    await screen.findByTestId("computer-live-bar");

    act(() => {
      for (const listener of capsuleActionListeners) {
        listener({ kind: "emergency-stop", sessionId: "cs-fx-1" });
      }
    });
    // The main process owns the capsule request. A forwarded legacy action
    // must not also send a second emergency stop from the Workbench.
    expect(emergencyStopSpy).not.toHaveBeenCalled();
    act(() => {
      for (const listener of emergencyListeners)
        listener({
          source: "live_capsule",
          sessionId: "another",
          requestId: "other",
          delivery: "pending",
          triggeredAt: 1,
          reason: "ignored",
        });
    });
    expect(screen.getByTestId("computer-live-loop-toggle")).toBeTruthy();
    const pending = {
      requestId: "global-1",
      sessionId: "all",
      reason: "global",
      source: "global_shortcut" as const,
      triggeredAt: Date.now() + 1,
    };
    act(() => {
      for (const listener of emergencyListeners) listener({ ...pending, delivery: "pending" });
    });
    expect(screen.getByText(/Stopping input and disconnecting/)).toBeTruthy();
    expect(screen.queryByTestId("computer-live-loop-toggle")).toBeNull();
    expect(updateCapsuleSpy).toHaveBeenCalledWith(expect.objectContaining({ status: "stopping" }));
    act(() => {
      for (const listener of emergencyListeners) listener({ ...pending, requestId: "other", delivery: "confirmed" });
    });
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    act(() => {
      for (const listener of emergencyListeners) listener({ ...pending, delivery: "unknown" });
    });
    expect(screen.getByText(/Stop not confirmed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resume session" })).toBeNull();
    act(() => {
      for (const listener of emergencyListeners) listener({ ...pending, delivery: "confirmed" });
    });
    expect(screen.getByText(/Input stopped on/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume session" })).toBeTruthy();
    expect(document.querySelector(".comp-waiting, .comp-reconnect-veil, .comp-stage-telemetry")).toBeNull();

    act(() => {
      for (const listener of emergencyListeners) {
        listener({ ...pending, delivery: "unknown" });
        listener({ ...pending, delivery: "pending" });
      }
    });
    expect(screen.getByText(/Input stopped on/)).toBeTruthy();
    expect(emergencyStopSpy).not.toHaveBeenCalled();
    const hideCountBeforeUnmount = hideCapsuleSpy.mock.calls.length;
    unmount();
    expect(hideCapsuleSpy.mock.calls.length).toBeGreaterThan(hideCountBeforeUnmount);
  });

  it("BuiltinSkillsPopover displays localized ramulus-computer-live hint when Host Live mode is disabled", async () => {
    const onChange = vi.fn();
    render(
      <TestHarness>
        <BuiltinSkillsPopover
          initialPolicy={{ enabled: true, disabled: [] }}
          globalDefault={{ enabled: true, disabled: [] }}
          onChange={onChange}
          close={vi.fn()}
        />
      </TestHarness>,
    );

    const liveToggle = await screen.findByRole("switch", { name: /Live Computer/i });
    expect(liveToggle.getAttribute("data-builtin-toggle")).toBe("ramulus-computer-live");
    await waitFor(() => expect(screen.getByText("Live mode off")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Enable Live mode in Computer Settings" })).toBeTruthy();
  });

  function mockVoiceStream() {
    const tap = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null,
    };
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        sampleRate = 48_000;
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
        createScriptProcessor = () => tap;
        createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() });
        async close() {}
      },
    );
    const push = () =>
      tap.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(512).fill(0.25) },
      } as unknown as AudioProcessingEvent);
    const stop = vi.fn();
    const track = Object.assign(new EventTarget(), { stop });
    const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }));
    Object.defineProperty(navigator, "mediaDevices", {
      value: { getUserMedia },
      configurable: true,
    });

    const createdSockets: Array<{
      url: string;
      bufferedAmount: number;
      readyState: number;
      sent: unknown[];
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onerror: (() => void) | null;
      onclose: (() => void) | null;
      send: (d: unknown) => void;
      close: () => void;
    }> = [];

    class FakeVoiceWs {
      bufferedAmount = 0;
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      url: string;
      binaryType = "arraybuffer";
      readyState = 0;
      sent: unknown[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor(url: string) {
        this.url = url;
        createdSockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.();
        });
      }
      send(d: unknown) {
        this.sent.push(d);
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal("WebSocket", FakeVoiceWs);
    return { getUserMedia, stop, createdSockets, track, FakeVoiceWs, push };
  }

  it("keeps explicit Live notes within one Host, workspace and grant, and clears memory without clearing preferences", async () => {
    let api: ShellApi | undefined;
    render(
      <TestHarness
        onReady={(next) => {
          api = next;
        }}
      >
        <ComputerSettingsSection connected />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const workspaceId = "w-renderer";
    const host = api!.host;
    const scope = { hostId: "host1", dataEpoch: "a", grantId: "device1" };
    const scopeFor = vi.spyOn(host, "scopeForResource").mockReturnValue(scope);
    act(() => api!.ui.getState().set(() => ({ ws: workspaceId })));
    fireEvent.click(screen.getByText("Instructions and memory"));
    const instructions = screen.getByLabelText("How should I help?");
    const memory = screen.getByLabelText("Remember for next time");
    fireEvent.change(instructions, { target: { value: "Use short sentences." } });
    fireEvent.change(memory, { target: { value: "Keep the title unchanged." } });
    const key = liveNotesKey(host, workspaceId);
    expect(liveStartOptions(api!, workspaceId)).toEqual({
      instructions: "Use short sentences.\nKeep the title unchanged.",
    });
    const fast = { ...DEFAULT_COMPUTER_SETTINGS.live, actionSpeed: "fast" as const };
    expect(liveStartOptions(api!, workspaceId, fast)).toEqual({
      instructions: "Use short sentences.\nKeep the title unchanged.",
      maxFps: 15,
    });
    expect(liveStartOptions(api!, null, { ...fast, aiVisionMaxFps: 3 })).toEqual({});
    expect(liveStartOptions(api!, null, { ...fast, actionSpeed: "normal" })).toEqual({});
    expect(fast.aiVisionMaxFps).toBe(5);
    expect(liveStartOptions(api!, "another-workspace")).toEqual({});
    for (const patch of [{ hostId: "another" }, { dataEpoch: "b" }, { grantId: "device2" }]) {
      scopeFor.mockReturnValue({ ...scope, ...patch });
      expect(liveNotesKey(host, workspaceId)).not.toEqual(key);
      expect(liveStartOptions(api!, workspaceId)).toEqual({});
    }
    scopeFor.mockReturnValue(scope);
    fireEvent.click(screen.getByRole("button", { name: "Clear memory" }));
    expect(liveStartOptions(api!, workspaceId)).toEqual({ instructions: "Use short sentences." });
    expect(liveStartOptions(api!, null)).toEqual({});
  });

  it("opens realtime audio only by gesture, sends mic PCM after an authenticated ack and flushes interrupted speech", async () => {
    const { getUserMedia, stop, createdSockets } = mockVoiceStream();
    const player = {
      clear: vi.fn(),
      setEnabled: vi.fn(),
      pushFrame: vi.fn(),
      dispose: vi.fn(),
      unlock: vi.fn(),
      setMediaStreamTrack: vi.fn(),
      pushOpusFrame: vi.fn(),
    };
    vi.spyOn(computerAudio, "createComputerAudioPlayer").mockReturnValue(player);
    const processor = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      onaudioprocess: null as ((e: AudioProcessingEvent) => void) | null,
    };
    const disconnect = vi.fn();
    const close = vi.fn();
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        sampleRate = 48_000;
        close = close;
        createMediaStreamSource() {
          return { connect: vi.fn(), disconnect };
        }
        createScriptProcessor() {
          return processor;
        }
      },
    );
    const sent: ComputerControlEnvelope[] = [];
    const connection = {
      current: {
        sendControl: async (e: ComputerControlEnvelope) => {
          sent.push(e);
        },
      } as ComputerStreamConnection,
    };
    let audio: ReturnType<typeof useLiveAudio>;
    function Harness() {
      audio = useLiveAudio("current", connection);
      return (
        <button type="button" onClick={() => void audio.toggle()}>
          {audio.phase}
        </button>
      );
    }
    const view = render(
      <TestHarness>
        <Harness />
      </TestHarness>,
    );
    expect(getUserMedia).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText("idle"));
    await waitFor(() => expect(processor.onaudioprocess).toBeTruthy());
    expect(createdSockets).toHaveLength(0);
    expect(sent).toHaveLength(1);
    const open = sent[0]!;
    if (open.type !== "live.audio.open") throw new Error("Missing Live handshake");
    const channel = { liveRunId: open.liveRunId, channelId: open.channelId };
    const push = () =>
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(960).fill(0.25) },
      } as unknown as AudioProcessingEvent);
    act(() => {
      push();
      audio.receive({ ...channel, type: "live.audio.state", state: "ready", liveRunId: "old" });
      push();
    });
    expect(sent).toHaveLength(1);
    await act(async () => {
      audio.receive({ ...channel, type: "live.audio.state", state: "ready" });
      expect(sent).toHaveLength(2);
      push();
    });
    expect(sent).toHaveLength(3);
    expect(screen.getByText("listening")).toBeTruthy();
    expect(sent[1]).toMatchObject({ ...channel, type: "live.audio.input", seq: 0 });
    if (sent[1]?.type === "live.audio.input") expect(atob(sent[1].pcm16)).toHaveLength(1280);
    if (sent[2]?.type === "live.audio.input") expect(atob(sent[2].pcm16)).toHaveLength(640);
    const chunk = { ...channel, type: "live.audio.output" as const, seq: 1, pcm16: "AAA=", sampleRateHz: 24000 };
    act(() => {
      audio.receive({ ...chunk, channelId: "other" });
      audio.receive(chunk);
      audio.receive(chunk);
    });
    expect(player.pushFrame).toHaveBeenCalledTimes(1);
    act(() => audio.receive({ ...channel, type: "live.audio.state", state: "clear" }));
    expect(player.clear).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    act(() => audio.receive({ ...channel, type: "live.audio.state", state: "closed" }));
    expect(stop).toHaveBeenCalledOnce();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(player.dispose).toHaveBeenCalledOnce();
    expect(processor.onaudioprocess).toBeNull();
    view.unmount();
  });

  it("keeps Live screen sharing separate from the mic and never types a Live transcript into the target", async () => {
    const { getUserMedia, stop, createdSockets } = mockVoiceStream();
    const sendControl = vi.fn(async () => {});
    let api: ShellApi | undefined;
    const subscriptions: Parameters<ReturnType<typeof createFixtureClient>["computer"]["connectStream"]>[1][] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1440, height: 900, close: vi.fn() }));
    render(
      <TestHarness
        onReady={(a) => {
          api = a;
        }}
        customizeClient={(client) => {
          Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
          invalidateCachedVoiceStatus(client);
          vi.spyOn(client.computer, "connectStream").mockImplementation((_id, callbacks) => {
            subscriptions.push(callbacks);
            return {
              transport: "local_ws",
              sendControl,
              sendPose: vi.fn(),
              reconfigure: vi.fn(async () => {}),
              requestIdr: vi.fn(async () => {}),
              close: vi.fn(),
            };
          });
        }}
      >
        <ComputerTabView sessionId="cs-fx-1" />
      </TestHarness>,
    );
    await waitFor(() => expect(api?.host.getState().connection).toBe("live"));
    const computer = api!.host.client.computer;
    const takeover = await screen.findByRole("button", { name: "Take Over & Resolve" });
    await act(async () => {
      subscriptions.at(-1)?.onTransportChange?.("local_ws");
      subscriptions.at(-1)?.onFrame(liveFixtureFrame(1));
    });
    fireEvent.click(takeover);
    await screen.findByRole("toolbar", { name: "You have control" });
    await act(async () => {
      await computer.updateSettings({
        ...DEFAULT_COMPUTER_SETTINGS,
        live: { ...DEFAULT_COMPUTER_SETTINGS.live, enabled: true },
      });
      await computer.transferMode("cs-fx-1", { mode: "live", liveSubMode: "guide" });
    });
    // The handoff strip starts compact. Use the same expand path as the operator.
    fireEvent.click(await screen.findByRole("button", { name: "Expand toolbar" }));
    const start = await screen.findByRole("button", { name: "Start Live" });
    expect(screen.queryByRole("button", { name: "Microphone" })).toBeNull();
    fireEvent.click(start);
    await screen.findByText("Sharing");
    const mic = await screen.findByRole("button", { name: "Microphone" });
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute("aria-pressed")).toBe("true"));
    expect(mic.getAttribute("data-state")).toBe("listening");
    const socket = createdSockets.find((s) => s.url.includes("computerSessionId=cs-fx-1"));
    expect(socket).toBeDefined();
    sendControl.mockClear();
    const gate = pendingReceipt();
    const initial = pendingReceipt();
    const interrupt = vi.spyOn(computer, "triggerBargeIn");
    const sending = vi
      .spyOn(api!.host, "command")
      .mockReturnValueOnce(initial.promise)
      .mockImplementationOnce(async (_type, _input, cid) => ({
        commandId: cid!,
        status: "accepted",
        result: { agentId: "a-scroll", turnId: "turn-live" },
        error: null,
        at: Date.now(),
      }));
    act(() => {
      for (const text of ["First sentence", "Second sentence"])
        socket?.onmessage?.({ data: JSON.stringify({ type: "final", text }) });
    });
    expect(sending).toHaveBeenCalledOnce();
    const emit = (type: string, text?: string) => socket?.onmessage?.({ data: JSON.stringify({ type, text }) });
    act(() => {
      emit("barge_in");
      emit("interim", "Actually");
    });
    await act(async () =>
      initial.resolve({
        commandId: sending.mock.calls[0]![2]!,
        status: "accepted",
        result: { agentId: "a-scroll", turnId: "turn-live" },
        error: null,
        at: Date.now(),
      }),
    );
    expect(sending).toHaveBeenCalledOnce();
    expect(interrupt).toHaveBeenCalledWith("cs-fx-1", "vad_speech_onset", undefined, {
      liveRunId: expect.any(String),
      pendingCommandId: sending.mock.calls[0]![2],
    });
    act(() => {
      emit("final", "Actually use the blue one");
      emit("barge_in");
    });
    expect(sending).toHaveBeenCalledOnce();
    act(() => emit("final", "Wait, just highlight it"));
    await waitFor(() => expect(sending).toHaveBeenCalledTimes(2));
    expect(sending.mock.calls[1]?.[1]).toMatchObject({
      text: "Second sentence\nActually use the blue one\nWait, just highlight it",
      mode: "steer",
    });
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    sending.mockRestore();
    const sendInstruction = vi.spyOn(api!.host, "command").mockReturnValueOnce(gate.promise);
    let release!: () => void;
    interrupt.mockImplementationOnce(async (sessionId) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { ok: true, sessionId, paused: false };
    });
    act(() => {
      emit("barge_in");
      emit("final", "Which button?");
    });
    expect(sendInstruction).not.toHaveBeenCalled();
    await act(async () => release());
    expect(sendInstruction).toHaveBeenCalledWith(
      "agent.send",
      expect.objectContaining({ agentId: "a-scroll", text: "Which button?", computerLiveRunId: expect.any(String) }),
      expect.any(String),
    );
    expect(screen.getByTestId("computer-live-whisper").textContent).toBe("Which button?");
    act(() => {
      for (const text of ["Show the next row", "Show the next row"])
        socket?.onmessage?.({ data: JSON.stringify({ type: "final", text }) });
    });
    await act(async () =>
      gate.resolve({
        commandId: sendInstruction.mock.calls[0]![2]!,
        status: "accepted",
        result: { agentId: "a-scroll" },
        error: null,
        at: Date.now(),
      }),
    );
    const activeField = within(screen.getByTestId("computer-live-task")).getByRole<HTMLInputElement>("textbox");
    expect(activeField.value).toBe("Show the next row");
    expect(screen.getByTestId("live-held-drafts").textContent).toContain("Show the next row");
    expect(sendInstruction).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Discard saved draft · Show the next row" }));
    expect(activeField.value).toBe("Show the next row");
    expect(screen.queryByTestId("live-held-drafts")).toBeNull();
    // An unresolved backlog cannot keep collecting speech indefinitely.
    const longCorrection = "X".repeat(3999);
    act(() => emit("final", longCorrection));
    await waitFor(() => expect(mic.getAttribute("aria-pressed")).toBe("false"));
    expect(sendInstruction).toHaveBeenCalledOnce();
    expect(activeField.value).toBe("Show the next row");
    fireEvent.click(screen.getByRole("button", { name: "Discard saved draft · Show the next row" }));
    expect(activeField.value).toBe(longCorrection);
    expect(mic.hasAttribute("disabled")).toBe(false);
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    expect(sendControl).not.toHaveBeenCalledWith(expect.objectContaining({ type: "input" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop Live" }));
    const restart = await screen.findByRole("button", { name: "Start Live" });
    expect(screen.queryByTestId("computer-live-bar")).toBeNull();
    expect(stop).toHaveBeenCalled();
    expect(socket?.readyState).toBe(3);
    fireEvent.click(restart);
    await screen.findByText("Sharing");
    expect(screen.queryByTestId("computer-live-whisper")).toBeNull();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const newMic = screen.getByRole("button", { name: "Microphone" });
    fireEvent.click(newMic);
    await waitFor(() => expect(newMic.getAttribute("aria-pressed")).toBe("true"));
    const last = pendingReceipt();
    sendInstruction.mockReturnValueOnce(last.promise);
    const newSocket = createdSockets.at(-1)!;
    act(() => {
      for (const text of ["Open the chart", "Just show the legend"]) {
        newSocket.onmessage?.({ data: JSON.stringify({ type: "final", text }) });
      }
    });
    expect(sendInstruction).toHaveBeenCalledTimes(2);
    fireEvent.click(newMic);
    await act(async () =>
      last.resolve({
        commandId: sendInstruction.mock.calls[1]![2]!,
        status: "accepted",
        result: { agentId: "a-scroll", turnId: "turn-new" },
        at: Date.now(),
        error: null,
      }),
    );
    fireEvent.click(newMic);
    await waitFor(() => expect(newMic.getAttribute("aria-pressed")).toBe("true"));
    expect(sendInstruction).toHaveBeenCalledTimes(2);
    expect(within(screen.getByTestId("computer-live-task")).getByRole<HTMLInputElement>("textbox").value).toBe(
      "Just show the legend",
    );
    await act(async () => {
      await computer.triggerBargeIn("cs-fx-1", "manual");
    });
    await waitFor(() => expect(newMic.getAttribute("aria-pressed")).toBe("false"));
    expect(newMic.hasAttribute("disabled")).toBe(true);
    expect(createdSockets.at(-1)?.readyState).toBe(3);
  });

  const streamEndings = ["track ended", "overload", "disconnect", "no processor"];
  it.each(streamEndings)("never commits a draft on %s", async (condition) => {
    const onCommit = vi.fn();
    const onBargeIn = vi.fn();
    const { createdSockets, track, FakeVoiceWs, push } = mockVoiceStream();
    if (condition === "no processor") vi.stubGlobal("AudioContext", undefined);

    function VoiceProbe() {
      const voice = useVoiceDictation({
        streaming: true,
        computerSessionId: "cs-live-42",
        onBargeIn,
        onCommitText: onCommit,
      });
      return (
        <div>
          <button type="button" onClick={voice.toggle}>
            Toggle Voice
          </button>
          <span data-testid="voice-phase">{voice.phase}</span>
          <span data-testid="voice-mode">{voice.mode ?? "none"}</span>
          <span data-testid="voice-interim">{voice.interimText}</span>
          <span data-testid="voice-barge">{String(voice.bargeInActive)}</span>
        </div>
      );
    }

    render(
      <TestHarness
        customizeClient={(client) => {
          Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
          invalidateCachedVoiceStatus(client);
          client.getVoiceStatus = async () => ({
            config: {
              sttProvider: "auto",
              activeModelId: "sensevoice-small-int8",
              language: "en",
              mirror: "official",
              ttsEnabled: true,
              ttsProvider: "edge_neural",
              ttsRate: 1,
              ttsEdgeVoice: "auto",
              ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
              ttsLocalSpeakerId: 3,
              ttsVoice: null,
            },
            models: [
              {
                id: "sensevoice-small-int8",
                engine: "sherpa_onnx",
                modelKind: "sense_voice",
                tier: "zh_en",
                fileName: "sensevoice.tar.bz2",
                dirName: "sensevoice",
                sizeMb: 158,
                languages: ["en", "zh"],
                officialUrl: "https://example.com/model",
                cnMirrorUrl: "https://example.com/model",
                sha256: null,
                recommended: true,
                installed: true,
                active: true,
                downloading: false,
                progressPercent: 100,
                downloadedBytes: 100,
                totalBytes: 100,
                localPath: "/models/sensevoice",
                error: null,
              },
            ],
            ttsModels: [],
            sherpaRuntime: {
              installed: true,
              installing: false,
              managed: true,
              version: "2.0.3",
              asrPath: "/bin/asr",
              ttsPath: "/bin/tts",
              progressPercent: 100,
              error: null,
            },
            whisperCliAvailable: false,
            whisperCliPath: null,
            sherpaAvailable: true,
            sherpaTtsAvailable: true,
            modelsDir: "/models",
          });
        }}
      >
        <VoiceProbe />
      </TestHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Toggle Voice" }));
    if (condition === "no processor") {
      await waitFor(() => expect(screen.getByTestId("voice-phase").textContent).toBe("error"));
      expect(track.stop).toHaveBeenCalledOnce();
      expect(createdSockets[0]?.readyState).toBe(FakeVoiceWs.CLOSED);
      return;
    }
    await waitFor(() => expect(screen.getByTestId("voice-phase").textContent).toBe("listening"));
    expect(screen.getByTestId("voice-mode").textContent).toBe("host_stream");
    expect(createdSockets[0]?.url).toContain("/api/voice/stream");
    expect(createdSockets[0]?.url).toContain("computerSessionId=cs-live-42");
    const socket = createdSockets[0]!;
    act(() => {
      push();
      socket.onmessage?.({ data: JSON.stringify({ type: "speech_end" }) });
      push();
      socket.onmessage?.({ data: JSON.stringify({ type: "speech_start" }) });
      push();
    });
    expect(socket.sent.map((block) => (block as ArrayBuffer).byteLength)).toEqual([342, 342, 340]);
    expect(onCommit).not.toHaveBeenCalled();
    expect(createdSockets).toHaveLength(1);

    // Emit streaming barge-in + interim + final messages
    act(() => {
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({
          type: "barge_in",
          tsMs: 1234,
          reason: "vad_speech_onset",
          computerSessionId: "cs-live-42",
        }),
      });
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({ type: "interim", text: "stop clicking" }),
      });
    });

    await waitFor(() => expect(screen.getByTestId("voice-barge").textContent).toBe("true"));
    expect(screen.getByTestId("voice-interim").textContent).toBe("stop clicking");
    expect(onBargeIn).toHaveBeenCalledWith(
      expect.objectContaining({ computerSessionId: "cs-live-42", reason: "vad_speech_onset" }),
    );

    if (condition !== "track ended") {
      const late = socket.onmessage;
      act(() => {
        if (condition === "overload") {
          socket.bufferedAmount = 10240;
          push();
        } else socket.close();
        late?.({ data: JSON.stringify({ type: "final", text: "obsolete" }) });
      });
      expect(track.stop).toHaveBeenCalledOnce();
      expect(socket.readyState).toBe(FakeVoiceWs.CLOSED);
      expect(socket.sent).toHaveLength(3);
      expect(onCommit).not.toHaveBeenCalled();
      expect(screen.getByTestId("voice-phase").textContent).toBe("error");
      return;
    }

    act(() => {
      track.dispatchEvent(new Event("ended"));
      track.dispatchEvent(new Event("ended"));
    });
    expect(screen.getByTestId("voice-phase").textContent).toBe("transcribing");
    expect(track.stop).toHaveBeenCalledTimes(1);
    expect(socket.sent.slice(3)).toEqual([JSON.stringify({ type: "flush" })]);

    act(() => {
      createdSockets[0]?.onmessage?.({
        data: JSON.stringify({ type: "final", text: "stop clicking that button", language: "en", durationMs: 320 }),
      });
    });
    await waitFor(() =>
      expect(onCommit).toHaveBeenCalledWith(
        "stop clicking that button",
        expect.objectContaining({ engine: "sherpa_onnx" }),
      ),
    );
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("voice-phase").textContent).toBe("idle");
    expect(createdSockets[0]?.readyState).toBe(FakeVoiceWs.CLOSED);
  });

  it("useVoiceDictation automatically falls back to offline recorder when streaming WebSocket fails to connect", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })),
      },
      configurable: true,
    });

    class FailingVoiceWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          this.readyState = 3;
          this.onerror?.();
        });
      }
      send() {}
      close() {}
    }
    class FakeMediaRecorder {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      onerror: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
      }
    }
    vi.stubGlobal("WebSocket", FailingVoiceWs);
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);

    function FallbackProbe() {
      const voice = useVoiceDictation({
        streaming: true,
        computerSessionId: "cs-live-fallback",
        onCommitText: vi.fn(),
      });
      return (
        <div>
          <button type="button" onClick={voice.toggle}>
            Start Fallback Voice
          </button>
          <span data-testid="fb-phase">{voice.phase}</span>
          <span data-testid="fb-mode">{voice.mode ?? "none"}</span>
        </div>
      );
    }

    render(
      <TestHarness
        customizeClient={(client) => {
          Object.defineProperty(client, "baseUrl", { value: "http://127.0.0.1:4317", configurable: true });
          invalidateCachedVoiceStatus(client);
          client.getVoiceStatus = async () => ({
            config: {
              sttProvider: "auto",
              activeModelId: "sensevoice-small-int8",
              language: "en",
              mirror: "official",
              ttsEnabled: true,
              ttsProvider: "edge_neural",
              ttsRate: 1,
              ttsEdgeVoice: "auto",
              ttsLocalModelId: "kokoro-int8-multi-lang-v1_1",
              ttsLocalSpeakerId: 3,
              ttsVoice: null,
            },
            models: [
              {
                id: "sensevoice-small-int8",
                engine: "sherpa_onnx",
                modelKind: "sense_voice",
                tier: "zh_en",
                fileName: "sensevoice.tar.bz2",
                dirName: "sensevoice",
                sizeMb: 158,
                languages: ["en"],
                officialUrl: "https://example.com/model",
                cnMirrorUrl: "https://example.com/model",
                sha256: null,
                recommended: true,
                installed: true,
                active: true,
                downloading: false,
                progressPercent: 100,
                downloadedBytes: 100,
                totalBytes: 100,
                localPath: "/models/sensevoice",
                error: null,
              },
            ],
            ttsModels: [],
            sherpaRuntime: {
              installed: true,
              installing: false,
              managed: true,
              version: "2.0.3",
              asrPath: "/bin/asr",
              ttsPath: "/bin/tts",
              progressPercent: 100,
              error: null,
            },
            whisperCliAvailable: false,
            whisperCliPath: null,
            sherpaAvailable: true,
            sherpaTtsAvailable: true,
            modelsDir: "/models",
          });
        }}
      >
        <FallbackProbe />
      </TestHarness>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Start Fallback Voice" }));
    await waitFor(() => expect(screen.getByTestId("fb-phase").textContent).toBe("listening"));
    expect(screen.getByTestId("fb-mode").textContent).toBe("host_model");
  });
});
