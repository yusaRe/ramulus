import { expect, it, vi } from "vitest";
import type { DecodeWorkerInbound, DecodeWorkerOutbound } from "./computer-decode-worker.ts";

it("transfers only owned socket buffers and preserves the payload offset beyond the header", async () => {
  const messages: Uint8Array[] = [];
  class Canvas {
    transferControlToOffscreen() {
      return {};
    }
  }
  class MockWorker {
    postMessage(msg: DecodeWorkerInbound, transfer: ArrayBuffer[]) {
      if (msg.type === "frame") messages.push(structuredClone(msg.payload, { transfer }));
    }
    terminate() {}
  }
  try {
    vi.stubGlobal("HTMLCanvasElement", Canvas);
    vi.stubGlobal("OffscreenCanvas", class {});
    vi.stubGlobal("VideoDecoder", class {});
    vi.stubGlobal("Worker", MockWorker);
    const { createOffscreenDecodeBridge } = await import("./computer-decode-worker.ts");
    const bridge = createOffscreenDecodeBridge(new Canvas() as unknown as HTMLCanvasElement, {
      onPresented: vi.fn(),
      onRequestIdr: vi.fn(),
      onUnavailable: vi.fn(),
      onDropped: vi.fn(),
    });
    for (const transferable of [false, true]) {
      const bytes = new Uint8Array([42, 42, 1, 2, 3, 42]);
      bridge!.pushVideoFrame({
        codec: "h264_annexb",
        width: 8,
        height: 8,
        frameSeq: 1,
        geometryEpoch: 1,
        captureTsUs: 123,
        isKey: true,
        isConfigChange: false,
        transferable,
        payload: bytes.subarray(2, 5),
      });
      expect(bytes.byteLength).toBe(transferable ? 0 : 6);
    }
    expect(messages.map((m) => Array.from(m))).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
    bridge!.dispose();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("isolates resets and presents on-time frames immediately while coalescing bursts without reporting loss", async () => {
  const posted: DecodeWorkerOutbound[] = [];
  const decoders: VideoDecoderInit[] = [];
  const drawImage = vi.fn();
  const context = { drawImage, clearRect: vi.fn() };
  const canvas = { width: 4, height: 4, getContext: () => context } as unknown as OffscreenCanvas;
  let finishProbe!: (result: { supported: boolean }) => void;
  const firstProbe = new Promise<{ supported: boolean }>((resolve) => {
    finishProbe = resolve;
  });
  class Decoder {
    static isConfigSupported = vi.fn().mockReturnValueOnce(firstProbe).mockResolvedValue({ supported: true });
    state = "configured";
    decodeQueueSize = 0;
    constructor(init: VideoDecoderInit) {
      decoders.push(init);
    }
    configure() {}
    decode() {}
    close() {
      this.state = "closed";
    }
  }
  vi.stubGlobal("VideoDecoder", Decoder);
  vi.stubGlobal("EncodedVideoChunk", class {});
  vi.stubGlobal("document", undefined);
  vi.stubGlobal("postMessage", (message: DecodeWorkerOutbound) => posted.push(message));
  vi.stubGlobal("onmessage", null);
  vi.stubGlobal("requestAnimationFrame", undefined);
  const send = (data: DecodeWorkerInbound) => globalThis.onmessage?.call(window, new MessageEvent("message", { data }));
  const push = (frameSeq: number) =>
    send({
      type: "frame",
      codec: "h264_annexb",
      width: 4,
      height: 4,
      frameSeq,
      captureTsUs: frameSeq * 100,
      geometryEpoch: 1,
      isKey: true,
      isConfigChange: false,
      payload: new Uint8Array(4),
    });
  const frame = (timestamp: number) => ({ timestamp, displayWidth: 4, displayHeight: 4, close: vi.fn() });
  try {
    vi.resetModules();
    await import("./computer-decode-worker.ts");
    send({ type: "init", canvas });
    push(1);
    send({ type: "reset", generation: 1 });
    finishProbe({ supported: true });
    await firstProbe;
    expect(decoders).toHaveLength(0);
    push(2);
    await vi.waitFor(() => expect(decoders).toHaveLength(1));
    send({ type: "reset", generation: 2 });
    push(3);
    await vi.waitFor(() => expect(decoders).toHaveLength(2));
    const late = frame(200);
    decoders[0]!.output(late as unknown as VideoFrame);
    decoders[0]!.error(new DOMException("late"));
    const unmatched = frame(999);
    decoders[1]!.output(unmatched as unknown as VideoFrame);
    expect(late.close).toHaveBeenCalledOnce();
    expect(unmatched.close).toHaveBeenCalledOnce();
    const current = frame(300);
    decoders[1]!.output(current as unknown as VideoFrame);
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledExactlyOnceWith(current, 0, 0, 4, 4);
    expect(posted).toEqual([expect.objectContaining({ type: "presented", frameSeq: 3, generation: 2 })]);

    let now = performance.now() + 100;
    let paint: FrameRequestCallback | undefined;
    vi.stubGlobal("performance", { now: () => now });
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      paint = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {
      paint = undefined;
    });
    const output = (seq: number, elapsed: number) => {
      now += elapsed;
      push(seq);
      const next = frame(seq * 100);
      decoders[1]!.output(next as unknown as VideoFrame);
      return next;
    };
    output(4, 16);
    output(5, 16);
    expect(paint).toBeUndefined();
    expect(drawImage).toHaveBeenCalledTimes(3);
    const superseded = output(6, 1);
    const latest = output(7, 1);
    expect(superseded.close).toHaveBeenCalledOnce();
    expect(latest.close).not.toHaveBeenCalled();
    now += 4;
    paint!(now);
    expect(drawImage).toHaveBeenLastCalledWith(latest, 0, 0, 4, 4);
    expect(latest.close).toHaveBeenCalledOnce();
    expect(posted.at(-1)).toMatchObject({ type: "presented", frameSeq: 7, coalesced: 1, presentWaitMs: 4 });
    expect(posted.some((msg) => msg.type === "dropped")).toBe(false);
    const stale = output(8, 0);
    expect(paint).toBeDefined();
    send({ type: "reset", generation: 3 });
    expect(paint).toBeUndefined();
    expect(stale.close).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});
