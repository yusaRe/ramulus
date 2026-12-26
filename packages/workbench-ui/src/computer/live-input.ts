import type { ComputerClient } from "@ramulus/client";
import type { ComputerInputAction } from "@ramulus/core";

// A deliberate Live gesture gets one human lease. Hover alone must never
// interrupt the Agent. Explicit Take Over and handoffs use the normal lease.
export const LIVE_INPUT_IDLE_MS = 1200;
const MAX_WAIT_MS = 1500;
const MAX_PENDING = 64;

type Dispatch = (leaseId: string, action: ComputerInputAction) => void;
type Pending = { actions: ComputerInputAction[]; started: number; projected?: string };
type Control = Pick<ComputerClient, "takeControl" | "releaseControl">;

export class LiveInput {
  private pending: Pending | null = null;
  private id: string | null = null;
  private confirmed = false;
  private releasing: Promise<void> | null = null;
  private held = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  private readonly client: Control;
  private readonly sessionId: string;
  private readonly onError: (error: unknown) => void;

  constructor(client: Control, sessionId: string, onError: (error: unknown) => void) {
    this.client = client;
    this.sessionId = sessionId;
    this.onError = onError;
  }

  // The Host event can precede the HTTP response. Never renew a transient
  // lease as a pinned one just because it appeared in the projection.
  owns(id: string) {
    return this.id === id;
  }

  awaitingGrant() {
    return !!this.pending;
  }

  reconcile(id: string | null) {
    if (this.pending) {
      if (this.pending.projected && this.pending.projected !== id) this.clear();
      else if (id) this.pending.projected = id;
      return;
    }
    if (!this.id) return;
    if (id === this.id) this.confirmed = true;
    else if (this.confirmed || id) this.clear();
  }

  private clear() {
    clearTimeout(this.timer);
    this.pending = null;
    this.id = null;
    this.confirmed = false;
    this.held.clear();
  }

  release() {
    const id = this.id;
    this.clear();
    if (!id) return;
    const releasing = this.client.releaseControl(this.sessionId, id).catch(this.onError);
    this.releasing = releasing;
    void releasing.then(() => {
      if (this.releasing === releasing) this.releasing = null;
    });
  }

  yieldIfIdle() {
    if (!this.pending && !this.held.size) this.release();
  }

  send(action: ComputerInputAction, dispatch: Dispatch) {
    const { kind } = action;
    if (kind === "pointer_move" && !Array.from(this.held).some((key) => key.startsWith("pointer:"))) return;
    if (kind === "pointer_down") this.held.add(`pointer:${action.button}`);
    if (kind === "pointer_up" && !this.held.delete(`pointer:${action.button}`)) return;
    if (kind === "key_down") {
      const key = action.code || action.key;
      if (action.repeat && !this.held.has(key)) return;
      this.held.add(key);
    }
    if (kind === "key_up" && !this.held.delete(action.code || action.key)) return;

    if (this.id) {
      dispatch(this.id, action);
      this.scheduleRelease();
      return;
    }
    if (this.pending) {
      const actions = this.pending.actions;
      if (kind === "pointer_move" && actions.at(-1)?.kind === kind) actions.pop();
      if (actions.length >= MAX_PENDING) {
        this.timeout(this.pending);
        return;
      }
      actions.push(action);
      return;
    }

    const request = { actions: [action], started: performance.now() };
    this.pending = request;
    this.timer = setTimeout(() => this.timeout(request), MAX_WAIT_MS);
    void this.acquire(request, dispatch);
  }

  private timeout(request: Pending) {
    if (this.pending !== request) return;
    this.clear();
    this.onError(new DOMException("Timed out", "TimeoutError"));
  }

  private async acquire(request: Pending, dispatch: Dispatch) {
    try {
      if (this.releasing) await this.releasing;
      if (this.pending !== request) return;
      const lease = await this.client.takeControl(this.sessionId, undefined, { liveGesture: true });
      if (performance.now() - request.started > MAX_WAIT_MS) this.timeout(request);
      if (this.pending === request && request.projected && request.projected !== lease.id) this.clear();
      if (this.pending !== request) {
        void this.client.releaseControl(this.sessionId, lease.id).catch(this.onError);
        return;
      }
      clearTimeout(this.timer);
      this.id = lease.id;
      this.confirmed = request.projected === lease.id;
      for (const item of request.actions) dispatch(lease.id, item);
      this.pending = null;
      this.scheduleRelease();
    } catch (error) {
      if (this.pending !== request) return;
      this.release();
      this.onError(error);
    }
  }

  private scheduleRelease() {
    clearTimeout(this.timer);
    if (!this.held.size) this.timer = setTimeout(() => this.release(), LIVE_INPUT_IDLE_MS);
  }
}
