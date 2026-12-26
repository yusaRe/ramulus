import { spawnSync } from "node:child_process";
import { BROWSER_FRAME_LIMIT } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { RTCPeerConnection, useVP8 } from "werift";
import { BrowserVideo, BrowserVideoQueue, browserVideoOffer, browserVideoRoute, IvfReader } from "./video.ts";

describe("Browser video transport", () => {
  it("adapts from 60 to 120 Hz, ignores invalid hints, and bounds outstanding encoder work", () => {
    const queue = new BrowserVideoQueue();
    const counts: [number, number] = [0, 0];
    for (let i = 0; i < 240; i++) {
      if (i === 60) queue.setRefresh(600);
      if (i === 120) queue.setRefresh(120);
      const now = Math.round((i * 1000) / 120);
      if (queue.admit(now)) {
        counts[i < 120 ? 0 : 1]++;
        expect(queue.complete()).toBe(now);
      }
    }
    expect(counts).toEqual([60, 120]);
    expect([3000, 3010, 3020, 3030].map((now) => queue.admit(now))).toEqual([true, true, true, false]);
    expect(queue.complete()).toBe(3000);
    expect(queue.admit(5000)).toBe(true);
    expect(queue.complete()).toBe(3010);
  });
  const vp8 = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes(
    "libvpx ",
  );
  it.runIf(vp8)(
    "sends JPEG captures over a receive-only VP8 peer and resumes stills after idle",
    async () => {
      const capture = spawnSync(
        "ffmpeg",
        ["-v", "error", "-f", "lavfi", "-i", "color=green:size=320x180", "-frames:v", "1", "-f", "mjpeg", "pipe:1"],
        { timeout: 5000 },
      );
      expect(capture.status).toBe(0);
      const viewer = new RTCPeerConnection({
        iceServers: [],
        iceUseDefaultStunServer: false,
        iceUseTcp: false,
        iceTcpPassive: false,
        iceInterfaceAddresses: { udp4: "127.0.0.1" },
        codecs: { video: [useVP8()] },
      });
      const received = vi.fn();
      viewer.onTrack.subscribe((track) => track.onReceiveRtp.subscribe(received));
      viewer.addTransceiver("video", { direction: "recvonly" });
      const send = vi.fn();
      const video = new BrowserVideo(browserVideoRoute("127.0.0.1", "127.0.0.1"), send);
      const push = () => video.push(capture.stdout, 640, 360, Date.now());
      video.enable(true);
      const timer = setInterval(push, 40);
      try {
        expect(push()).toBe(false);
        expect(send).toHaveBeenCalledWith({ type: "rtc_start", id: 1, width: 640, height: 360 });
        const offer = await viewer.createOffer();
        await viewer.setLocalDescription(offer);
        await video.signal({ type: "rtc_offer", id: 1, sdp: offer.sdp });
        const answer = send.mock.lastCall?.[0];
        expect(answer).toMatchObject({ type: "rtc_answer", id: 1 });
        await viewer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
        await vi.waitFor(() => expect(received).toHaveBeenCalled(), { timeout: 3500 });
        expect(push()).toBe(false);
        await video.signal({ type: "rtc_playing", id: 1 });
        expect(push()).toBe(true);
        video.stop();
        expect(send).toHaveBeenLastCalledWith({ type: "rtc_stop", id: 1 });
        await video.signal({ type: "rtc_playing", id: 1 });
        expect(push()).toBe(false);
      } finally {
        clearInterval(timer);
        video.stop();
        await viewer.close();
      }
    },
    10_000,
  );

  const header = Buffer.alloc(32);
  header.write("DKIF");
  header.writeUInt16LE(32, 6);
  header.write("VP80", 8);
  const length = (size: number) => {
    const prefix = Buffer.alloc(12);
    prefix.writeUInt32LE(size);
    return prefix;
  };
  it("assembles VP8 frames across arbitrary pipe boundaries", () => {
    const data = Buffer.concat([header, length(3), Buffer.from("one"), length(3), Buffer.from("two")]);
    for (let split = 0; split <= data.length; split++) {
      const reader = new IvfReader();
      const frames: string[] = [];
      for (const chunk of [data.subarray(0, split), data.subarray(split)]) {
        reader.push(chunk, (frame) => frames.push(frame.toString()));
      }
      expect(frames).toEqual(["one", "two"]);
    }
  });
  it("rejects malformed or oversized encoder output before allocating a frame", () => {
    for (const bytes of [
      Buffer.alloc(32),
      Buffer.concat([header, length(0)]),
      Buffer.concat([header, length(BROWSER_FRAME_LIMIT + 1)]),
    ]) {
      expect(() => new IvfReader().push(bytes, vi.fn())).toThrow();
    }
  });
  it("only binds to the authorized private socket addresses", () => {
    expect(browserVideoRoute("::ffff:192.168.3.8", "192.168.3.9")).toEqual({
      host: "192.168.3.8",
      viewer: "192.168.3.9",
    });
    expect(browserVideoRoute("100.64.0.1", "100.64.0.2")).toBeTruthy();
    expect(browserVideoRoute("192.168.3.8", "203.0.113.5")).toBeNull();
    expect(browserVideoRoute("203.0.113.5", "192.168.3.8")).toBeNull();
    expect(browserVideoRoute("192.168.3.8", undefined)).toBeNull();
    expect(browserVideoRoute("::1", "127.0.0.1")).toBeNull();
    const send = vi.fn();
    const blocked = new BrowserVideo(null, send);
    blocked.enable(true);
    expect(blocked.push(Buffer.from("still"), 800, 600, Date.now())).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
  it("rejects extra media, data channels, remote candidates and conflicting directions", () => {
    const offer = "v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=rtpmap:96 VP8/90000\r\na=recvonly\r\n";
    expect(browserVideoOffer(offer)).toBe(true);
    expect(browserVideoOffer(offer.replace("VP8", "H264"))).toBe(false);
    for (const line of [
      "a=sendrecv",
      "a=candidate:1 1 UDP",
      "a=ice-lite",
      "m=audio 9",
      "m=application 9",
      "x".repeat(32768),
    ]) {
      expect(browserVideoOffer(offer + line)).toBe(false);
    }
  });
});
