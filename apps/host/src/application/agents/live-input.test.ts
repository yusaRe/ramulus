import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CommandOf, ComputerSession, Item } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createControlledAdapter, fullCaps } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { RuntimeError } from "./runtime.ts";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function open(home: string) {
  const adapter = createControlledAdapter("fake", { ...fullCaps, imageInput: true });
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Live recovery test",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      runtime: { shutdownCancelTimeoutMs: 0 },
      autoResume: { mode: "aggressive", graceDelayMs: 60_000 },
    },
  );
  cleanup.push(async () => {
    if (host.repo.db.open) await host.close();
  });
  await host.executors.refresh();
  return { host, adapter };
}

const image = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
  "hex",
);
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ramulus-live-recovery-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const { host, adapter } = await open(home);
  const workspaceId = host.repo.workspaces().find((w) => w.role === "home")!.id;
  const first = await executeCommand(host, {
    type: "agent.create",
    commandId: "first",
    executor: adapter.id,
    workspaceId,
    text: "Ordinary first turn",
    model: null,
    effort: null,
    permissionMode: "ask",
    mentions: [],
    parentId: null,
  });
  const agentId = first.result!.agentId!;
  const session = await adapter.waitForSend(1);
  session.emit({ type: "turn.done", status: "completed", message: null });
  await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
  const frame = host.attachments.create(workspaceId, {
    kind: "image",
    name: "image.png",
    mime: "image/png",
    bytes: image,
    width: 1,
    height: 1,
  });
  const request = { text: "Review the first chart", mentions: [], attachments: [frame] };
  return { home, host, adapter, workspaceId, agentId, session, request };
}

function guard(context: string) {
  return { context, verify: vi.fn(), sent: vi.fn(), failed: vi.fn(), responded: vi.fn() };
}

describe("Live input isolation", () => {
  it("keeps an unsent image in the conversation but never attaches it to an ordinary follow-up", async () => {
    const { host, agentId, session, request } = await fixture();
    const input = guard("Temporary Live context");
    input.verify.mockImplementation(() => {
      throw new RuntimeError("live_input_cancelled", "Sharing stopped");
    });
    const live = host.runtime.startTurn(agentId, request, { protectedInput: input });
    await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
    const items = host.repo.itemsForTurns(agentId, [live.id], false);
    expect(Item.parse(items.find((i) => i.kind === "user_message"))).toMatchObject({
      computerLiveInput: true,
      text: request.text,
      attachments: [{ kind: "image" }],
    });
    expect(JSON.stringify(items)).not.toContain(input.context);
    expect(input.sent).not.toHaveBeenCalled();
    expect(input.failed).toHaveBeenCalledOnce();
    const next = { text: "Only answer this one", mentions: [] };
    host.runtime.startTurn(agentId, next);
    await expect.poll(() => session.sent.length).toBe(2);
    expect(session.sent[1]).toEqual(next);
  });

  it("retains the no-replay boundary in SQLite across a restart before dispatch", async () => {
    const { home, host, agentId, request } = await fixture();
    const live = host.runtime.startTurn(agentId, request, { protectedInput: guard("Private instructions") });
    await host.runtime.closeAll();
    await host.close();
    const reopened = await open(home);
    expect(reopened.host.repo.latestTurn(agentId)).toMatchObject({
      id: live.id,
      status: "interrupted",
      nativeDispatched: false,
    });
    expect(reopened.host.repo.itemsForTurns(agentId, [live.id], false)).toContainEqual(
      expect.objectContaining({ kind: "user_message", computerLiveInput: true }),
    );
    reopened.host.autoResume.onHostStarted();
    expect(reopened.host.repo.agent(agentId)?.autoResumeState ?? null).toBeNull();
    expect(reopened.adapter.sessions).toHaveLength(0);
    const next = { text: "Start a different request", mentions: [] };
    reopened.host.runtime.startTurn(agentId, next);
    expect((await reopened.adapter.waitForSend(1)).sent).toEqual([next]);
  });

  it("associates an in-flight original send and overlapping Live corrections with their own callbacks", async () => {
    const { host, agentId, session, request } = await fixture();
    const first = guard("A");
    let acknowledgeOriginal!: () => void;
    const original = new Promise<void>((resolve) => {
      acknowledgeOriginal = resolve;
    });
    const originalSend = vi.spyOn(session, "send").mockImplementationOnce(() => original);
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: first });
    await expect.poll(() => originalSend.mock.calls.length).toBe(1);
    const older = guard("B");
    const newer = guard("C");
    let rejectCorrection!: (error: Error) => void;
    const correction = new Promise<void>((_, reject) => {
      rejectCorrection = reject;
    });
    const steer = vi.spyOn(session, "steer").mockImplementationOnce(() => correction);
    const pending = host.runtime.steer(agentId, { ...request, text: "First correction" }, { protectedInput: older });
    await expect.poll(() => steer.mock.calls.length).toBe(1);
    const receipt = await host.runtime.steer(
      agentId,
      { ...request, text: "Second correction" },
      { protectedInput: newer },
    );
    expect(receipt).toEqual({ agentId, turnId: turn.id, itemId: expect.any(String) });
    expect(newer.sent).toHaveBeenCalledOnce();
    expect(first.sent).not.toHaveBeenCalled();
    acknowledgeOriginal();
    await expect.poll(() => first.sent.mock.calls.length).toBe(1);
    expect(newer.sent).toHaveBeenCalledOnce();
    rejectCorrection(new RuntimeError("unsupported", "Steer declined"));
    await expect(pending).rejects.toThrow("Steer declined");
    expect(older.failed).toHaveBeenCalledOnce();
    expect(older.sent).not.toHaveBeenCalled();
    session.emit({ type: "text.delta", key: "response", delta: "Done" });
    await expect.poll(() => newer.responded.mock.calls.length).toBe(1);
    expect(first.responded).not.toHaveBeenCalled();
    expect(older.responded).not.toHaveBeenCalled();
    const recorded = host.repo.itemsForTurns(agentId, [turn.id], false).filter((i) => i.kind === "user_message");
    expect(recorded.map((i) => i.computerLiveInput)).toEqual([true, true, true]);
  });

  async function liveCommandFixture() {
    const setup = await fixture();
    const { host, workspaceId, agentId } = setup;
    const screen = ComputerSession.parse({
      id: "screen",
      targetId: "window",
      agentId,
      workspaceId,
      mode: "live",
      liveSubMode: "guide",
      state: "observing",
      target: {
        id: "window",
        kind: "window",
        label: "Chart",
        detail: null,
        appName: "Fixture",
        pid: 123,
        windowId: 100,
        displayId: null,
        bounds: { x: 0, y: 0, width: 20, height: 20 },
        spaceId: 1,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: null,
      createdAt: 1,
      updatedAt: 1,
    });
    vi.spyOn(host.computer, "getSession").mockReturnValue(screen);
    vi.spyOn(host.computer, "beginStandardCorrection").mockReturnValue(new AbortController().signal);
    const capture = vi.spyOn(host.computer.liveRunner, "prepareAgentFrame").mockResolvedValue({
      describeView: () => ({
        mode: "guide",
        surface: "window",
        view: "changed",
        previousFrameSeq: 0,
        elapsedMs: 20,
        controls: { ageMs: 5, items: [{ role: "button", name: "Continue", center: [0.3, 0.5] }] },
      }),
      frame: {
        frameBase64: image.toString("base64"),
        mimeType: "image/png",
        width: 1,
        height: 1,
        anchor: { captureTsUs: 1, frameSeq: 1, geometryEpoch: 1, displayId: null },
      },
      assertCurrent: vi.fn(),
      instructions: undefined,
      accepted: vi.fn(),
      echoed: vi.fn(),
      failed: vi.fn(),
      responded: vi.fn(),
      timing: vi.fn(),
    });
    const cmd: CommandOf<"agent.send"> = {
      type: "agent.send",
      commandId: "live-correction",
      mode: "steer",
      agentId,
      text: "Review this chart",
      mentions: [],
      computerSessionId: screen.id,
      computerLiveRunId: "run",
    };
    return { ...setup, capture, cmd };
  }

  it.each(["old text", " "])(
    "does not count the old message tail as a steer response (first delta %j)",
    async (delta) => {
      const { host, agentId, session, request } = await fixture();
      const first = guard("original");
      const second = guard("correction");
      host.runtime.startTurn(agentId, request, { protectedInput: first });
      await expect.poll(() => first.sent.mock.calls.length).toBe(1);
      session.emit({ type: "text.delta", key: "old", delta });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === delta))
        .toBe(true);
      await host.runtime.steer(agentId, { text: "Change", mentions: [] }, { protectedInput: second });
      session.emit({ type: "text.delta", key: "old", delta: " tail" });
      session.emit({ type: "text.done", key: "old", text: "old text tail" });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === "old text tail"))
        .toBe(true);
      expect(second.responded).not.toHaveBeenCalled();
      expect(first.responded).toHaveBeenCalledOnce();
      session.emit({ type: "text.done", key: "corrected", text: "new text" });
      await expect.poll(() => second.responded.mock.calls.length).toBe(1);
    },
  );

  it("projects only the latest native input boundary onto a new root message", async () => {
    const { host, agentId, session, request } = await fixture();
    const first = guard("original");
    const second = guard("correction");
    host.runtime.startTurn(agentId, request, { protectedInput: first });
    await expect.poll(() => first.sent.mock.calls.length).toBe(1);
    const steer = vi.spyOn(session, "steer");
    const receipt = await host.runtime.steer(agentId, { text: "Change", mentions: [] }, { protectedInput: second });
    const items = () => host.repo.itemsForTurns(agentId, [receipt!.turnId], false);
    const itemId = items().find((i) => i.kind === "user_message" && i.text === "Change")!.id;
    expect(receipt).toMatchObject({ itemId });
    expect(steer.mock.calls[0]?.[1]).toEqual({ inputItemId: itemId });
    session.emit({ type: "text.delta", key: "late", delta: "Old", afterInputId: null });
    session.emit({ type: "text.delta", key: "wrong", delta: "Ignored", afterInputId: "unrelated" });
    session.emit({ type: "text.delta", key: "fresh", delta: " ", afterInputId: itemId });
    const messages = () =>
      items()
        .filter((i) => i.kind === "agent_message")
        .sort((a, b) => a.order - b.order);
    await expect.poll(() => messages().length).toBe(3);
    expect(second.responded).not.toHaveBeenCalled();
    expect(messages().map((i) => Item.parse(i))).toMatchObject([
      { text: "Old" },
      { text: "Ignored" },
      { streaming: true, computerLiveInputId: itemId },
    ]);
    expect(
      messages()
        .slice(0, 2)
        .some((i) => i.computerLiveInputId),
    ).toBe(false);
    session.emit({ type: "text.delta", key: "fresh", delta: "Blue", afterInputId: itemId });
    session.emit({ type: "text.done", key: "fresh", text: "Blue", afterInputId: itemId });
    await expect.poll(() => messages().at(-1)?.streaming).toBe(false);
    expect(messages().at(-1)?.computerLiveInputId).toBe(itemId);
    expect(second.responded).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("times only the current native correction echo and its first linked nonblank root text", async () => {
    const { host, agentId, session, request } = await fixture();
    const start = guard("original");
    host.runtime.startTurn(agentId, request, { protectedInput: start });
    await expect.poll(() => start.sent.mock.calls.length).toBe(1);
    const timing = vi.fn();
    const correct = async (text: string) => {
      const receipt = await host.runtime.steer(
        agentId,
        { text, mentions: [] },
        { protectedInput: { ...guard(text), timing } },
      );
      return receipt!.itemId!;
    };
    const old = await correct("Left");
    const id = await correct("Right");
    const stages = () => timing.mock.calls.map(([stage]) => stage).filter((stage) => stage.startsWith("steer"));
    session.emit({ type: "turn.steerEcho", inputItemId: old });
    session.emit({ type: "turn.steerEcho", inputItemId: id });
    session.emit({ type: "turn.steerEcho", inputItemId: id });
    session.emit({ type: "reasoning.delta", key: "thinking", delta: "Thinking" });
    session.emit({ type: "text.delta", key: "stale", delta: "Left", afterInputId: old });
    session.emit({ type: "text.delta", key: "unlinked", delta: "Pending", afterInputId: null });
    session.emit({ type: "text.delta", key: "right", delta: " ", afterInputId: id });
    await expect
      .poll(() => host.repo.items(agentId).some((i) => i.kind === "agent_message" && i.text === " "))
      .toBe(true);
    expect(stages()).toEqual(["steerEcho"]);
    session.emit({ type: "text.delta", key: "right", delta: "Blue", afterInputId: id });
    session.emit({ type: "text.done", key: "right", text: "Blue", afterInputId: id });
    session.emit({ type: "text.done", key: "extra", text: "Done", afterInputId: id });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    expect(stages()).toEqual(["steerEcho", "steerFirstText"]);
    expect(timing.mock.calls.every(([, ms]) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });

  it("reports send, startup, and turn lifetime independently of native steer output", async () => {
    const { host, agentId, session, request } = await fixture();
    const timing = vi.fn();
    host.runtime.startTurn(agentId, request, { protectedInput: { ...guard("Initial"), timing } });
    await expect.poll(() => timing.mock.calls.some(([s]) => s === "nativeSend")).toBe(true);
    session.emit({ type: "text.delta", key: "a", delta: " " });
    session.emit({ type: "reasoning.delta", key: "r", delta: "internal" });
    await host.runtime.steer(
      agentId,
      { text: "Now", mentions: [] },
      { protectedInput: { ...guard("Correction"), timing } },
    );
    expect(timing.mock.calls.some(([s]) => s === "turnFirstText")).toBe(false);
    session.emit({ type: "text.done", key: "a", text: "A" });
    session.emit({ type: "text.done", key: "b", text: "B" });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    expect(timing.mock.calls.map(([s]) => s).sort()).toEqual([
      "attachmentResolve",
      "attachmentResolve",
      "nativeSend",
      "nativeSteer",
      "sessionReady",
      "turnElapsed",
      "turnFirstText",
    ]);
    expect(timing.mock.calls.every(([, v]) => Number.isFinite(v) && v >= 0)).toBe(true);
  });

  it("declines unavailable Live launches before capturing or saving an image", async () => {
    const { host, cmd, agentId, capture } = await liveCommandFixture();
    const original = host.executors.info.bind(host.executors);
    const lookup = vi.spyOn(host.executors, "info").mockImplementation((key) => {
      const info = original(key);
      return info ? { ...info, readiness: { ...info.readiness, status: "probing" as const } } : null;
    });
    const save = vi.spyOn(host.attachments, "createAsync");
    try {
      const receipt = await executeCommand(host, cmd);
      expect(receipt).toMatchObject({ status: "rejected", error: { code: "executor_not_ready" } });
      expect(capture).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(host.runtime.hasActiveTurn(agentId)).toBe(false);
    } finally {
      lookup.mockRestore();
    }
  });

  function hold() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  async function pendingGuide() {
    const setup = await liveCommandFixture();
    const { host, agentId, request } = setup;
    const gate = hold();
    const resolve = host.attachments.resolveWithExtractionForWorkspace.bind(host.attachments);
    vi.spyOn(host.attachments, "resolveWithExtractionForWorkspace").mockImplementationOnce(async (...args) => {
      await gate.promise;
      return resolve(...args);
    });
    const original = { ...guard("Original"), guideRunId: "run" };
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: original });
    return { ...setup, gate, original, turn };
  }

  it("sends one Guide prompt with two protected inputs if the correction is ready before dispatch", async () => {
    const { host, agentId, gate, cmd, turn, capture, session, original } = await pendingGuide();
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => capture.mock.calls.length, { timeout: 1000 }).toBe(1);
      const receipt = await pending;
      expect(receipt).toMatchObject({ status: "accepted", result: { agentId, turnId: turn.id } });
      expect(await executeCommand(host, cmd)).toEqual(receipt);
      expect(session.sent).toHaveLength(1);
      expect(capture).toHaveBeenCalledOnce();
      expect(original.sent).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    await expect.poll(() => original.sent.mock.calls.length).toBe(1);
    expect(session.steered).toHaveLength(0);
    expect(session.sent).toHaveLength(2);
    expect(session.sent[1]?.attachments).toHaveLength(2);
    expect(session.sent[1]?.text).toMatch(
      /Review the first chart[\s\S]+Original[\s\S]+Review this chart[\s\S]+Ramulus Live/,
    );
    expect(session.sent[1]?.text).toContain("Follow the latest correction");
    expect(session.sent[1]?.text).toContain("Keep the pending step separate");
    expect(session.sent[1]?.text).toContain("last attached image (frame 1)");
    expect(session.sent[1]?.text).toContain('"$RAMULUS_CLI_BIN" computer');
    expect(session.sent[1]?.text).toContain("controller.liveGesture");
    expect(session.sent[1]?.text).toContain('"previousFrameSeq":0');
    expect(session.sent[1]?.text).toContain('"name":"Continue"');
    const saved = host.repo.itemsForTurns(agentId, [turn.id], false).filter((i) => i.kind === "user_message");
    expect(saved.map((i) => [i.text, i.computerLiveInput, i.attachments?.length])).toEqual([
      ["Review the first chart", true, 1],
      ["Review this chart", true, 1],
    ]);
    const second = await capture.mock.results[0]!.value;
    expect(second.accepted).toHaveBeenCalledOnce();
    session.emit({ type: "text.done", key: "answer", text: "corrected" });
    await expect.poll(() => second.responded.mock.calls.length).toBe(1);
    expect(original.responded).not.toHaveBeenCalled();
  });

  it("rechecks the second Guide frame before the combined send and never sends a superseded original alone", async () => {
    const { host, agentId, gate, cmd, capture, session, original } = await pendingGuide();
    try {
      const pending = executeCommand(host, cmd);
      await expect.poll(() => capture.mock.calls.length, { timeout: 1000 }).toBe(1);
      expect((await pending).status).toBe("accepted");
      const second = await capture.mock.results[0]!.value;
      second.assertCurrent.mockImplementation(() => {
        throw new Error("retired");
      });
    } finally {
      gate.resolve();
    }
    await expect.poll(() => host.repo.latestTurn(agentId)?.status).toBe("failed");
    expect(session.sent).toHaveLength(1);
    expect(original.failed).toHaveBeenCalledOnce();
    expect((await capture.mock.results[0]!.value).failed).toHaveBeenCalledOnce();
  });

  it("uses native steering exactly once when dispatch wins the race with the Guide capture", async () => {
    const { host, gate, cmd, capture, session, turn } = await pendingGuide();
    const getFrame = capture.getMockImplementation()!;
    const pixels = hold(),
      ack = hold();
    capture.mockImplementationOnce(async (...args) => {
      await pixels.promise;
      return getFrame(...args);
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => ack.promise);
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => capture.mock.calls.length).toBe(1);
      gate.resolve();
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(send.mock.calls[0]?.[0].attachments).toHaveLength(1);
      pixels.resolve();
      await expect.poll(() => host.repo.receipt(cmd.commandId)?.error?.code).toBe("outcome_unknown");
      expect(session.steered).toHaveLength(0);
    } finally {
      gate.resolve();
      pixels.resolve();
      ack.resolve();
    }
    expect(await pending).toMatchObject({ status: "accepted", result: { turnId: turn.id } });
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
  });

  it("limits the initial Guide send to one update and steers a third instruction after admission", async () => {
    const { host, gate, cmd, session, capture } = await pendingGuide();
    const second = executeCommand(host, cmd);
    let third: ReturnType<typeof executeCommand>;
    try {
      expect((await second).status).toBe("accepted");
      third = executeCommand(host, { ...cmd, text: "Third", commandId: "live-third" });
      await vi.waitFor(() => expect(host.computer.beginStandardCorrection).toHaveBeenCalledTimes(2));
      expect(capture).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
    }
    expect((await third).status).toBe("accepted");
    expect(session.sent[1]?.attachments).toHaveLength(2);
    expect(session.sent[1]?.text).not.toContain("Third");
    expect(session.steered).toHaveLength(1);
    expect(session.steered[0]?.text).toContain("Third");
    expect(capture).toHaveBeenCalledTimes(2);
  });

  it("keeps an Act correction on native steering even before dispatch", async () => {
    const { host, cmd, capture, session, gate } = await pendingGuide();
    const current = host.computer.getSession("screen");
    vi.mocked(host.computer.getSession).mockReturnValue({ ...current, liveSubMode: "act" });
    const pending = executeCommand(host, cmd);
    try {
      await vi.waitFor(() => expect(host.computer.beginStandardCorrection).toHaveBeenCalledOnce());
      expect(capture).not.toHaveBeenCalled();
    } finally {
      gate.resolve();
    }
    expect((await pending).status).toBe("accepted");
    expect(session.steered).toHaveLength(1);
  });

  it("keeps an early Live correction on the original turn until native admission and does not duplicate its frame", async () => {
    const { host, agentId, session, request, capture, cmd } = await liveCommandFixture();
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => gate);
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    const repeat = executeCommand(host, cmd);
    try {
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(capture).not.toHaveBeenCalled();
      expect(session.steered).toHaveLength(0);
    } finally {
      admit();
    }
    const receipt = await pending;
    expect(receipt).toMatchObject({ status: "accepted", result: { turnId: turn.id, agentId } });
    expect(await repeat).toEqual(receipt);
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
  });

  it("never lets an early correction move to another turn after cancellation", async () => {
    const { host, agentId, request, capture, cmd, session } = await liveCommandFixture();
    const turn = host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    await Promise.resolve();
    await host.runtime.stop(agentId, turn.id);
    await expect(pending).resolves.toMatchObject({ status: "rejected" });
    expect(capture).not.toHaveBeenCalled();
    expect(session.steered).toHaveLength(0);
  });

  it("abandons an early correction when sharing ends during startup", async () => {
    const { host, agentId, session, request, capture, cmd } = await liveCommandFixture();
    const stop = new AbortController();
    vi.mocked(host.computer.beginStandardCorrection).mockReturnValue(stop.signal);
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const send = vi.spyOn(session, "send").mockImplementationOnce(() => gate);
    host.runtime.startTurn(agentId, request, { protectedInput: guard("Original") });
    const pending = executeCommand(host, cmd);
    try {
      await expect.poll(() => send.mock.calls.length).toBe(1);
      stop.abort();
      await expect(pending).resolves.toMatchObject({ status: "rejected", error: { code: "live_input_cancelled" } });
      expect(capture).not.toHaveBeenCalled();
      expect(session.steered).toHaveLength(0);
    } finally {
      admit();
    }
  });

  it("identifies a new Live turn's initial message even if the caller expected a steer", async () => {
    const { host, cmd, agentId, capture, home } = await liveCommandFixture();
    const receipt = await executeCommand(host, cmd);
    const first = host.repo.itemsForTurns(agentId, [receipt.result!.turnId!], false).find((i) => i.order === 0);
    expect(first).toMatchObject({ kind: "user_message", computerLiveInput: true });
    expect(receipt.result?.itemId).toBe(first!.id);
    await expect.poll(() => capture.mock.calls.length).toBe(1);
    await host.close();
    const reopened = await open(home);
    expect(await executeCommand(reopened.host, cmd)).toEqual(receipt);
    expect(reopened.adapter.sessions).toHaveLength(0);
  });

  it.each([true, false])(
    "requires both native acceptance and the latest matching echo (echo first %s)",
    async (early) => {
      const { host, agentId, session, cmd, capture } = await liveCommandFixture();
      Object.defineProperty(session, "expectsSteerEcho", { value: true });
      host.runtime.startTurn(agentId, { text: "Start", mentions: [] });
      await expect.poll(() => session.sent.length).toBe(2);
      const gate = hold();
      const spy = vi.spyOn(session, "steer").mockImplementationOnce(() => gate.promise);
      const receipt = executeCommand(host, cmd);
      await expect.poll(() => spy.mock.calls.length).toBe(1);
      const inputItemId = spy.mock.calls[0]![1]!.inputItemId;
      const prepared = await capture.mock.results[0]!.value;
      session.emit({ type: "turn.steerEcho", inputItemId: "wrong" });
      if (early) session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "reasoning.delta", key: "before", delta: "pending" });
      await expect
        .poll(() => host.repo.items(agentId).some((i) => i.kind === "reasoning" && i.text === "pending"))
        .toBe(true);
      expect(prepared.accepted).not.toHaveBeenCalled();
      expect(prepared.echoed).toHaveBeenCalledTimes(early ? 1 : 0);
      gate.resolve();
      expect(await receipt).toMatchObject({ status: "accepted", result: { itemId: inputItemId } });
      expect(prepared.accepted).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), cmd.commandId, !early);
      session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "turn.steerEcho", inputItemId });
      session.emit({ type: "turn.done", status: "completed", message: null });
      await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
      expect(prepared.echoed).toHaveBeenCalledOnce();
    },
  );

  it("returns the exact active turn in a replayable Live steer receipt without changing normal steer receipts", async () => {
    const { host, agentId, session, capture, cmd } = await liveCommandFixture();
    const turn = host.runtime.startTurn(agentId, { text: "Begin", mentions: [] });
    await expect.poll(() => session.sent.length).toBe(2);
    const live = await executeCommand(host, cmd);
    expect(live).toMatchObject({
      status: "accepted",
      result: { agentId, turnId: turn.id, itemId: expect.any(String) },
    });
    expect(await executeCommand(host, cmd)).toEqual(live);
    expect(host.computer.beginStandardCorrection).toHaveBeenCalledOnce();
    const correction = vi.mocked(host.computer.beginStandardCorrection).mock.results[0]!.value;
    expect((await capture.mock.results[0]!.value).accepted).toHaveBeenCalledExactlyOnceWith(
      correction,
      cmd.commandId,
      false,
    );
    expect(capture).toHaveBeenCalledOnce();
    expect(session.steered).toHaveLength(1);
    expect(
      await executeCommand(host, {
        type: "agent.send",
        commandId: "ordinary-steer",
        agentId,
        text: "Only text",
        mentions: [],
        mode: "steer",
      }),
    ).toMatchObject({ status: "accepted", result: null });
    expect(session.steered[1]).toEqual({ text: "Only text", mentions: [] });
  });
});
