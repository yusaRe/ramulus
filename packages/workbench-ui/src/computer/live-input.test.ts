import type { ComputerInputLease } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LIVE_INPUT_IDLE_MS, LiveInput } from "./live-input.ts";

const lease = { id: "l1", holderId: "viewer", holderKind: "human", sessionId: "s1", expiresAt: 60_000 } as const;
const point = { nx: 0.2, ny: 0.3, geometryEpoch: 4 };
const click = { kind: "click", ...point } as const;
const move = { kind: "pointer_move", ...point } as const;
const key = { code: "KeyK", key: "k" };

function setup() {
  let resolve!: (lease: ComputerInputLease) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ComputerInputLease>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  const grant = { promise, resolve, reject };
  const takeControl = vi.fn(() => grant.promise);
  const releaseControl = vi.fn(async () => {});
  const dispatch = vi.fn();
  const error = vi.fn();
  const input = new LiveInput({ takeControl, releaseControl }, "s1", error);
  return { grant, takeControl, releaseControl, dispatch, error, input };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("ignores hover, preserves the first gesture and only coalesces consecutive moves before the grant", async () => {
  const { input, grant, dispatch, takeControl, releaseControl } = setup();
  input.send(move, dispatch);
  input.send({ kind: "key_up", ...key }, dispatch);
  expect(takeControl).not.toHaveBeenCalled();
  const down = { kind: "pointer_down", button: "left", ...point } as const;
  const up = { kind: "pointer_up", button: "left", ...point } as const;
  const latest = { ...move, nx: 0.8 };
  for (const action of [down, move, latest, up]) input.send(action, dispatch);
  expect(takeControl).toHaveBeenCalledExactlyOnceWith("s1", undefined, { liveGesture: true });
  expect(dispatch).not.toHaveBeenCalled();
  grant.resolve(lease);
  await grant.promise;
  expect(dispatch.mock.calls).toEqual([
    [lease.id, down],
    [lease.id, latest],
    [lease.id, up],
  ]);
  vi.advanceTimersByTime(LIVE_INPUT_IDLE_MS - 1);
  input.send({ kind: "wheel", ...point, dx: 0, dy: 5 }, dispatch);
  vi.advanceTimersByTime(LIVE_INPUT_IDLE_MS - 1);
  expect(releaseControl).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(releaseControl).toHaveBeenCalledExactlyOnceWith("s1", lease.id);
});

it("holds through key repeats and yields on a new instruction once the user lifts the key", async () => {
  const { input, grant, dispatch, releaseControl } = setup();
  input.send({ kind: "key_down", ...key }, dispatch);
  grant.resolve(lease);
  await grant.promise;
  input.send({ kind: "key_down", repeat: true, ...key }, dispatch);
  input.yieldIfIdle();
  vi.advanceTimersByTime(5000);
  expect(releaseControl).not.toHaveBeenCalled();
  input.send({ kind: "key_up", ...key }, dispatch);
  input.yieldIfIdle();
  expect(dispatch).toHaveBeenCalledTimes(3);
  expect(releaseControl).toHaveBeenCalledOnce();
});

it.each(["stale", "timeout", "overflow"])("discards a %s request and releases a late grant", async (reason) => {
  const { input, grant, dispatch, releaseControl, error } = setup();
  input.send(click, dispatch);
  if (reason === "timeout") vi.advanceTimersByTime(2000);
  else if (reason === "overflow") for (let i = 0; i < 64; i++) input.send(click, dispatch);
  else input.release();
  grant.resolve(lease);
  await grant.promise;
  expect(dispatch).not.toHaveBeenCalled();
  expect(releaseControl).toHaveBeenCalledExactlyOnceWith("s1", lease.id);
  expect(error).toHaveBeenCalledTimes(reason === "stale" ? 0 : 1);
});

it("drops revoked input and never relays a trailing key-up through another controller", async () => {
  const { input, grant, dispatch, takeControl, releaseControl } = setup();
  input.send({ kind: "key_down", ...key }, dispatch);
  grant.resolve(lease);
  await grant.promise;
  input.reconcile(lease.id);
  input.reconcile(null);
  input.send({ kind: "key_up", ...key }, dispatch);
  expect(dispatch).toHaveBeenCalledOnce();
  expect(takeControl).toHaveBeenCalledOnce();
  expect(releaseControl).not.toHaveBeenCalled();
});

it("drops an input when revocation reaches the viewer before the grant response", async () => {
  const { input, grant, dispatch, releaseControl } = setup();
  input.send(click, dispatch);
  input.reconcile(lease.id);
  input.reconcile(null);
  grant.resolve(lease);
  await grant.promise;
  expect(dispatch).not.toHaveBeenCalled();
  expect(releaseControl).toHaveBeenCalledExactlyOnceWith("s1", lease.id);
});

it("keeps a pending click when the user sends a follow-up instruction", async () => {
  const { input, grant, dispatch, releaseControl } = setup();
  input.send(click, dispatch);
  input.yieldIfIdle();
  grant.resolve(lease);
  await grant.promise;
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(lease.id, click);
  vi.advanceTimersByTime(LIVE_INPUT_IDLE_MS);
  expect(releaseControl).toHaveBeenCalledOnce();
});

it("releases a grant when the stream fails synchronously", async () => {
  const { input, grant, dispatch, releaseControl, error } = setup();
  const failure = new Error("closed");
  dispatch.mockImplementation(() => {
    throw failure;
  });
  input.send(click, dispatch);
  grant.resolve(lease);
  await grant.promise;
  expect(error).toHaveBeenCalledExactlyOnceWith(failure);
  expect(releaseControl).toHaveBeenCalledExactlyOnceWith("s1", lease.id);
});

it("reports a refusal without replaying a click", async () => {
  const { input, grant, dispatch, takeControl, error } = setup();
  input.send(click, dispatch);
  grant.reject(new Error("busy"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(dispatch).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledOnce();
  expect(takeControl).toHaveBeenCalledOnce();
});
