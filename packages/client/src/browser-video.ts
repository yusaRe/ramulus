import type { ViewerRefreshRate } from "@ramulus/core/viewer-timing";

export interface BrowserVideoPlayback {
  track: MediaStreamTrack;
  width: number;
  height: number;
  signal: AbortSignal;
  presented(displayHz?: ViewerRefreshRate): void;
  failed(): void;
}

export function browserVideoReceiver(
  send: (message: unknown) => void,
  play: (playback: BrowserVideoPlayback) => void,
  accepted: () => void,
) {
  let current: {
    id: number;
    peer: RTCPeerConnection;
    lifetime: AbortController;
    playing: boolean;
    deadline: ReturnType<typeof setTimeout>;
  } | null = null;

  const close = () => {
    const state = current;
    if (!state) return;
    current = null;
    clearTimeout(state.deadline);
    state.lifetime.abort();
    state.peer.close();
  };

  const start = async (id: number, width: number, height: number) => {
    close();
    const lifetime = new AbortController();
    const failed = () => {
      if (lifetime.signal.aborted) return;
      close();
      send({ type: "rtc_failed", id });
    };
    try {
      const peer = new RTCPeerConnection({ iceServers: [] });
      current = { id, peer, lifetime, playing: false, deadline: setTimeout(failed, 4_000) };
      peer.addTransceiver("video", { direction: "recvonly" });
      peer.onconnectionstatechange = () => {
        if (["failed", "disconnected", "closed"].includes(peer.connectionState)) failed();
      };
      peer.ontrack = ({ track }) => {
        if (lifetime.signal.aborted || track.kind !== "video") return;
        track.addEventListener("ended", failed, { once: true, signal: lifetime.signal });
        let lastReport = -Infinity;
        const presented = (displayHz?: ViewerRefreshRate) => {
          if (!current || current.peer !== peer) return;
          const now = performance.now();
          if (now - lastReport < 500) return;
          lastReport = now;
          clearTimeout(current.deadline);
          current.deadline = setTimeout(failed, 2_000);
          if (!current.playing) {
            current.playing = true;
            accepted();
          }
          send({ type: "rtc_playing", id, ...(displayHz && { displayHz }) });
        };
        try {
          play({ track, width, height, signal: lifetime.signal, presented, failed });
        } catch {
          failed();
        }
      };
      const offer = await peer.createOffer();
      if (lifetime.signal.aborted) return;
      await peer.setLocalDescription(offer);
      if (!lifetime.signal.aborted) send({ type: "rtc_offer", id, sdp: offer.sdp });
    } catch {
      failed();
    }
  };

  return {
    close,
    get playing() {
      return current?.playing === true;
    },
    signal(message: { type: string; id: number; width?: number; height?: number; sdp?: string }) {
      const { id, width, height, sdp } = message;
      if (
        message.type === "rtc_start" &&
        Number.isSafeInteger(id) &&
        width &&
        height &&
        Number.isInteger(width) &&
        Number.isInteger(height) &&
        width > 0 &&
        height > 0 &&
        width < 32768 &&
        height < 32768
      ) {
        void start(id, width, height);
        return;
      }
      const state = current;
      if (!state || state.id !== id) return;
      if (message.type === "rtc_stop") close();
      if (message.type === "rtc_answer" && typeof sdp === "string" && sdp.length < 32_768) {
        void state.peer.setRemoteDescription({ type: "answer", sdp }).catch(() => {
          if (current !== state) return;
          close();
          send({ type: "rtc_failed", id });
        });
      }
    },
  };
}
