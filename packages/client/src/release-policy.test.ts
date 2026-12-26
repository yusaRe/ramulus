import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import { afterEach, expect, it, vi } from "vitest";
import { readPolicy } from "./release-policy.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("retries a transient policy response once using the same deadline and origin", async () => {
  vi.useFakeTimers();
  const busy = new Response("busy", { status: 503 });
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(busy)
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  const controller = new AbortController();
  const work = readPolicy(controller.signal);
  await vi.advanceTimersByTimeAsync(249);
  expect(request).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  await expect(work).resolves.toEqual({ ok: true });
  expect(busy.bodyUsed).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe(RAMULUS_URLS.releasePolicy);
    expect(options).toMatchObject({
      signal: controller.signal,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
  }
});

it.each([
  [503, "60"],
  [502, "invalid"],
  [429, "0"],
  [404, "0"],
] as const)("does not replay HTTP %s with Retry-After %s", async (status, retryAfter) => {
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status, headers: { "retry-after": retryAfter } }));
  vi.stubGlobal("fetch", request);
  await expect(readPolicy(new AbortController().signal)).rejects.toThrow("Policy unavailable");
  expect(request).toHaveBeenCalledOnce();
});

it("never retries after cancellation, invalid JSON, or a second gateway failure", async () => {
  const busy = () => new Response("busy", { status: 504, headers: { "retry-after": "0" } });
  const request = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(busy())
    .mockResolvedValueOnce(new Response("{"))
    .mockImplementation(async () => busy());
  vi.stubGlobal("fetch", request);
  const controller = new AbortController();
  const work = readPolicy(controller.signal);
  controller.abort();
  await expect(work).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledOnce();
  await expect(readPolicy(new AbortController().signal)).rejects.toThrow(SyntaxError);
  expect(request).toHaveBeenCalledTimes(2);
  await expect(readPolicy(new AbortController().signal)).rejects.toThrow("Policy unavailable");
  expect(request).toHaveBeenCalledTimes(4);
});
