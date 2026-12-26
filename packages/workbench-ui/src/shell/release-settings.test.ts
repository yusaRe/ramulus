import { releaseSettings, type VerifiedReleasePolicy } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { watchReleaseSettings } from "./release-settings.ts";

const b64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const key = b64(await crypto.subtle.exportKey("spki", pair.publicKey));
  async function issue(revision: number) {
    const payload = JSON.stringify({
      schema: 1,
      ttlHours: 1,
      issuedAt: Date.now() - 1000,
      revision,
      disabled: ["mobileSwipeBack"],
      rules: [],
    });
    const bytes = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      pair.privateKey,
      new TextEncoder().encode(payload),
    );
    return { payload, signature: b64(bytes) };
  }
  return { key, issue };
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it("keeps authenticated settings across restart, rejects replay, and discards a stopped request", async () => {
  const { key, issue } = await signer();
  const current = await issue(4);
  const earlier = await issue(3);
  const receive = vi.fn<(entry: VerifiedReleasePolicy) => void>();
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(current)).mockResolvedValueOnce(Response.json(earlier));
  vi.stubGlobal("fetch", fetcher);
  const stop = watchReleaseSettings(key, receive);
  try {
    await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(1));
    const entry = receive.mock.calls[0]![0];
    expect(
      releaseSettings(entry.policy, { platform: "web", channel: "stable", version: "1", bucket: 50 }).mobileSwipeBack,
    ).toBe(false);
    expect(fetcher).toHaveBeenCalledWith(
      "https://releases.ramulus.dev/policy-v1.json",
      expect.objectContaining({ credentials: "omit", redirect: "error" }),
    );
  } finally {
    stop();
  }
  receive.mockClear();
  const end = watchReleaseSettings(key, receive);
  try {
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(receive.mock.calls.map(([c]) => c.policy.revision)).toEqual([4]);
  } finally {
    end();
  }
  fetcher.mockReturnValueOnce(new Promise<Response>(() => {}));
  const close = watchReleaseSettings(key, receive);
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
  close();
  expect(fetcher.mock.calls[2]?.[1].signal.aborted).toBe(true);
  expect(receive.mock.calls.map(([c]) => c.policy.revision)).toEqual([4, 4]);
});

it("releases the refresh deadline on stop, before an aborted read settles", async () => {
  let rejectRead!: (reason: Error) => void;
  const fetcher = vi.fn<typeof fetch>(
    () =>
      new Promise<Response>((_, reject) => {
        rejectRead = reject;
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  const receive = vi.fn();
  const stop = watchReleaseSettings("unused", receive);
  try {
    await vi.advanceTimersByTimeAsync(0);
    const signal = fetcher.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    stop();
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    const clear = vi.spyOn(window, "clearTimeout");
    rejectRead(new DOMException("Aborted", "AbortError"));
    await vi.advanceTimersByTimeAsync(0);
    expect(clear).not.toHaveBeenCalled();
    expect(receive).not.toHaveBeenCalled();
  } finally {
    stop();
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});

it("aborts a stalled read at the deadline and allows the next scheduled poll", async () => {
  const fetcher = vi.fn<typeof fetch>(
    (_, options) =>
      new Promise<Response>((_, reject) => {
        options?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }),
  );
  vi.stubGlobal("fetch", fetcher);
  vi.useFakeTimers();
  const stop = watchReleaseSettings("unused", vi.fn());
  try {
    await vi.advanceTimersByTimeAsync(7999);
    const signal = fetcher.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 8000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
  } finally {
    stop();
    vi.useRealTimers();
  }
});
