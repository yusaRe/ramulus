import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client";
import { type CommandInput, deviceProofPayload } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveForkPlan } from "./application/agents/fork.ts";
import { CommandError } from "./application/command-error.ts";
import { createHost, type HostInstance } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";
import { removeGitWorktree } from "./workspace/worktree.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

function git(cwd: string, args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_AUTHOR_NAME: "Ramulus Test",
      GIT_AUTHOR_EMAIL: "test@ramulus.local",
      GIT_COMMITTER_NAME: "Ramulus Test",
      GIT_COMMITTER_EMAIL: "test@ramulus.local",
    },
    encoding: "utf8",
  });
}

async function setupHostWithGitRepo() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-m1-"));
  const dataDir = join(root, "data");
  const home = join(root, "home");
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Ramulus Test"]);
  git(repoDir, ["config", "user.email", "test@ramulus.local"]);
  git(repoDir, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repoDir, "app.ts"), "export const version = 1;\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  const adapter = createControlledAdapter();
  const host: HostInstance = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      hostName: "test-host",
      dataDir,
      home,
      personalDir: join(home, "personal"),
      webDist: null,
    },
    { adapters: [adapter], probeOnStart: false, routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }] },
  );
  await host.executors.refresh();
  const app = createApp(host);
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: host.token,
    fetch: (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
    },
  });

  cleanups.push(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });

  const add = await client.command("workspace.add", { projectId: null, path: repoDir, name: "demo-repo" });
  expect(add.status).toBe("accepted");
  const workspaceId = add.result!.workspaceId!;
  return { root, repoDir, host, app, adapter, client, workspaceId };
}

describe("M0/M1/M2 Worktree, Recursive Orchestration, Graph & AgentAccess security", () => {
  it("runs real Git worktree create -> list -> diff -> zero-side-effect check-conflicts -> merge -> remove", async () => {
    const { repoDir, client, workspaceId } = await setupHostWithGitRepo();

    // 1. Locate & worktree list on primary repo
    const located = await client.workspaceLocate!(repoDir);
    expect(located.matchedWorkspace?.id).toBe(workspaceId);
    expect(located.git?.repoKey).toMatch(/^[a-f0-9]{16}$/);

    // 2. Create two sibling worktrees (one clean, one conflicting)
    const wtA = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/track-a",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "track-a",
      projectId: null,
      grantToCaller: true,
    });
    expect(wtA.status).toBe("accepted");
    const wsA = wtA.result!.workspaceId!;
    const pathA = wtA.result!.path!;

    const wtB = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/track-b",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "track-b",
      projectId: null,
      grantToCaller: true,
    });
    expect(wtB.status).toBe("accepted");
    const wsB = wtB.result!.workspaceId!;
    const pathB = wtB.result!.path!;

    // Track A edits new file `feature-a.ts` (clean) + edits `app.ts`
    writeFileSync(join(pathA, "feature-a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(pathA, "app.ts"), "export const version = 2;\n", "utf8");
    git(pathA, ["add", "."]);
    git(pathA, ["commit", "-m", "track a changes"]);

    // Track B edits `app.ts` differently -> conflict with Track A!
    writeFileSync(join(pathB, "app.ts"), "export const version = 999;\n", "utf8");
    git(pathB, ["add", "."]);
    git(pathB, ["commit", "-m", "track b conflicting change"]);

    // 3. List worktrees returns all 3 entries
    const list = await client.workspaceWorktrees!(workspaceId);
    expect(list.length).toBe(3);
    expect(list.filter((e) => e.registered).length).toBe(3);

    // 4. Diff between primary and track-a
    const diff = await client.worktreeDiff!(workspaceId, wsA);
    expect(diff.files.map((f) => f.path).sort()).toEqual(["app.ts", "feature-a.ts"]);
    expect(diff.patch).toContain("export const version = 2;");

    // 5. Zero-side-effect conflict check: Track A into main is clean; Track A vs Track B conflicts on app.ts
    const cleanProbe = await client.worktreeCheckConflicts!(wsA, workspaceId);
    expect(cleanProbe.clean).toBe(true);
    expect(cleanProbe.conflictedFiles).toEqual([]);

    const conflictProbe = await client.worktreeCheckConflicts!(wsB, wsA);
    expect(conflictProbe.clean).toBe(false);
    expect(conflictProbe.conflictedFiles).toContain("app.ts");
    // Verify Track A's working tree was NOT mutated by conflict probe!
    expect(readFileSync(join(pathA, "app.ts"), "utf8")).toBe("export const version = 2;\n");

    // 6. Merge Track A into main and remove Track A cleanly
    const merged = await client.command("worktree.merge", {
      sourceWorkspaceId: wsA,
      targetWorkspaceId: workspaceId,
      strategy: "merge",
      deleteSource: false,
      deleteBranch: false,
    });
    expect(merged.status).toBe("accepted");
    expect(readFileSync(join(repoDir, "feature-a.ts"), "utf8")).toBe("export const a = 1;\n");

    const removed = await client.command("worktree.remove", {
      workspaceId: wsA,
      deleteBranch: true,
      forceDirty: false,
      forceUnmerged: false,
    });
    expect(removed.status).toBe("accepted");
    expect(existsSync(pathA)).toBe(false);
  });

  async function setupWake() {
    const { root, host, app, client, workspaceId, adapter } = await setupHostWithGitRepo();
    const run = { executor: "fake", model: null, effort: null, permissionMode: "auto" as const, mentions: [] };
    const rootReceipt = await client.command("agent.create", {
      ...run,
      workspaceId,
      parentId: null,
      text: "Coordinate",
    });
    const parentId = rootReceipt.result!.agentId!;
    const session = await adapter.waitForSend(1);
    const parent = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: host.agentAccess.envForAgent(parentId)!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) =>
        Promise.resolve(
          app.fetch(new Request(input, init), {
            incoming: { socket: { remoteAddress: "127.0.0.1" } },
          }),
        ),
    });
    const delegate = async (wakeParent = true) => {
      const receipt = await parent.command("agent.delegate", {
        ...run,
        targetWorkspaceId: workspaceId,
        title: "Review",
        wakeParent,
        permissionMode: "read-only",
        context: {
          objective: "Review",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        dependsOn: [],
        gate: "auto",
      });
      expect(receipt.status, receipt.error?.message).toBe("accepted");
      const { agentId, assignmentId } = receipt.result!;
      return {
        id: assignmentId!,
        async report(status: "done" | "partial" | "blocked" | "failed" = "done") {
          const res = await client.command("agent.report", {
            agentId: agentId!,
            assignmentId: assignmentId!,
            status,
            summary: "Private worker text",
            findings: [],
            artifacts: [],
          });
          expect(res.status, res.error?.message).toBe("accepted");
          return res.result!.reportId!;
        },
      };
    };
    return { host, client, session, parentId, delegate, root };
  }

  it("batches asynchronous reports into one idle parent turn with scoped references and skips inline waits", async () => {
    const { host, session, parentId, delegate } = await setupWake();
    const first = await delegate();
    const second = await delegate();
    const inline = await delegate(false);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(parentId)?.state).toBe("idle"));
    await first.report();
    const latestId = await first.report();
    const blocked = await second.report("blocked");
    const ignored = await inline.report();
    expect(host.repo.assignment(first.id)?.parentWake).toBe("pending");
    await vi.waitFor(() => expect(session.sent).toHaveLength(2), { timeout: 4000 });
    expect(host.repo.latestTurn(parentId)?.origin).toBe("orchestration");
    expect(session.sent[1]!.text).toContain(latestId);
    expect(session.sent[1]!.text).toContain(blocked);
    expect(session.sent[1]!.text).not.toContain(ignored);
    expect(session.sent[1]!.text).not.toContain("Private worker text");
    expect(host.repo.pendingFollowUps(parentId)).toHaveLength(0);
    await first.report();
    expect(host.repo.assignment(first.id)?.parentWake).toBe("armed");
  });

  it("queues a report after a busy parent without steering and admits it after completion", async () => {
    const { host, session, parentId, delegate } = await setupWake();
    const child = await delegate();
    const reportId = await child.report("partial");
    await vi.waitFor(() => expect(host.repo.pendingFollowUps(parentId)).toHaveLength(1), { timeout: 4000 });
    expect(session.sent).toHaveLength(1);
    expect(session.steered).toHaveLength(0);
    const another = await delegate();
    const failed = await another.report("failed");
    const done = await child.report();
    await vi.waitFor(() => expect(host.repo.pendingFollowUps(parentId)[0]?.text).toContain(done), { timeout: 4000 });
    expect(host.repo.pendingFollowUps(parentId)).toHaveLength(1);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(session.sent).toHaveLength(2), { timeout: 4000 });
    expect(session.sent[1]!.text).toContain(done);
    expect(session.sent[1]!.text).toContain(failed);
    expect(session.sent[1]!.text).not.toContain(reportId);
    expect(host.repo.latestTurn(parentId)?.origin).toBe("orchestration");
    expect(host.repo.pendingFollowUps(parentId)).toHaveLength(0);
  });

  it("does not revive an interrupted parent on a late child failure", async () => {
    const { host, session, parentId, delegate } = await setupWake();
    const child = await delegate();
    await child.report("failed");
    session.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
    await vi.waitFor(() => expect(host.repo.assignment(child.id)?.parentWake).toBe("armed"), { timeout: 4000 });
    expect(host.repo.agent(parentId)?.state).toBe("interrupted");
    expect(session.sent).toHaveLength(1);
    expect(host.repo.pendingFollowUps(parentId)).toHaveLength(0);
  });

  it("keeps edited follow-ups separate and respects a paused queue", async () => {
    const { client, host, session, parentId, delegate } = await setupWake();
    const child = await delegate();
    await child.report("partial");
    await vi.waitFor(() => expect(host.repo.pendingFollowUps(parentId)).toHaveLength(1), { timeout: 4000 });
    const first = host.repo.pendingFollowUps(parentId)[0]!;
    const edit = await client.command("agent.followUp.edit", {
      agentId: parentId,
      itemId: first.id,
      revision: first.revision,
      text: "Review my changes",
      mentions: [],
    });
    expect(edit.status).toBe("accepted");
    expect((await client.command("agent.followUp.pause", { agentId: parentId, paused: true })).status).toBe("accepted");
    await child.report();
    await vi.waitFor(() => expect(host.repo.pendingFollowUps(parentId)).toHaveLength(2), { timeout: 4000 });
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(parentId)?.state).toBe("idle"));
    const queue = host.repo.pendingFollowUps(parentId);
    expect(queue[0]?.text).toBe("Review my changes");
    expect(queue[0]?.delegationUpdates).toBeUndefined();
    expect(queue[1]?.afterTurnId).toBeNull();
    expect(session.sent).toHaveLength(1);
  });

  it("recovers a committed report after shutdown before delivery and does not replay an admitted wake", async () => {
    const { root, host, session, parentId, delegate } = await setupWake();
    const child = await delegate();
    session.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(parentId)?.state).toBe("idle"));
    const report = await child.report();
    expect(host.repo.assignment(child.id)?.parentWake).toBe("pending");
    await host.close();
    const adapter = createControlledAdapter();
    const home = join(root, "home");
    const reopened = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "test-host",
        dataDir: join(root, "data"),
        home,
        personalDir: join(home, "personal"),
        webDist: null,
      },
      { adapters: [adapter], probeOnStart: false, routes: [{ kind: "lan", origin: "http://127.0.0.1:4317" }] },
    );
    cleanups.push(() => reopened.close());
    const admit = vi.spyOn(reopened.scheduler, "admitInteractive").mockImplementationOnce(() => {
      throw new CommandError("executor_not_ready", "Probe still running");
    });
    await reopened.executors.refresh();
    await vi.waitFor(() => expect(adapter.sessions[0]?.sent[0]?.text).toContain(report), { timeout: 4000 });
    expect(admit).toHaveBeenCalledTimes(2);
    expect(reopened.repo.latestTurn(parentId)?.origin).toBe("orchestration");
    expect(reopened.repo.assignment(child.id)?.parentWake).toBe("armed");
    reopened.orchestration.recover();
    expect(reopened.repo.pendingFollowUps(parentId)).toHaveLength(0);
  });

  it("allows deep and wide Agent trees while preserving permissions and human gates", async () => {
    const { host, app, client, workspaceId } = await setupHostWithGitRepo();
    const asAgent = (id: string) =>
      createHostClient({
        baseUrl: "http://127.0.0.1:4317",
        agentToken: host.agentAccess.envForAgent(id)!.RAMULUS_AGENT_TOKEN!,
        fetch: (input, init) =>
          Promise.resolve(
            app.fetch(new Request(input, init), {
              incoming: { socket: { remoteAddress: "127.0.0.1" } },
            }),
          ),
      });
    const run = { executor: "fake", model: null, effort: null, permissionMode: "auto" as const, mentions: [] };
    const root = await client.command("agent.create", { ...run, workspaceId, parentId: null, text: "Root" });
    const rootId = root.result!.agentId!;
    let parentId = rootId;
    for (let i = 1; i <= 17; i++) {
      const child = await asAgent(parentId).command("agent.create", {
        ...run,
        workspaceId,
        parentId,
        text: `Child ${i}`,
        permissionMode: "full",
      });
      expect(child.status, child.error?.message).toBe("accepted");
      parentId = child.result!.agentId!;
    }
    const parent = asAgent(parentId);
    const scope = (await parent.context!()).scope;
    expect(scope.depth).toBe(17);
    expect(scope).not.toHaveProperty("maxDepth");
    expect(scope).not.toHaveProperty("maxChildren");
    expect(scope).not.toHaveProperty("maxActiveInTree");
    const task = {
      ...run,
      targetWorkspaceId: workspaceId,
      context: {
        objective: "Review",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
    };
    const batch = await parent.command("assignment.apply", {
      suite: "goal-driven",
      nodes: Array.from({ length: 33 }, (_, i) => ({
        ...task,
        key: `review${i}`,
        title: `Review ${i}`,
        profile: "reviewer",
        dependsOnKeys: [],
        gate: "human" as const,
      })),
    });
    expect(batch.status, batch.error?.message).toBe("accepted");
    const pending = host.repo.assignmentsByCoordination(batch.result!.coordinationId!);
    expect(pending).toHaveLength(33);
    expect(pending.every((a) => a.status === "pending_gate" && !a.toAgent)).toBe(true);

    const delegated = await parent.command("agent.delegate", {
      ...task,
      title: "Delegate",
      permissionMode: "full",
      dependsOn: [],
      gate: "auto",
    });
    expect(delegated.status, delegated.error?.message).toBe("accepted");
    const child = await client.agentContext!(delegated.result!.agentId!);
    expect(child.assignment?.depth).toBe(18);
    expect(child.permissionMode).toBe("auto");
    expect(child.parentAgentTitle).toBe("Child 17");
    const tree = await client.graphTree!({ root: rootId });
    let cursor = tree;
    for (let i = 0; i < 17; i++) cursor = cursor.children[0]!;
    expect(cursor.children).toHaveLength(34);
    expect((await client.graphTree!({ root: rootId, depth: 1 })).children[0]?.children).toEqual([]);
  }, 30_000);

  it("orders workspace writers across dependency paths, live turns, and separate commands", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();
    const node = (
      key: string,
      dependsOnKeys: string[] = [],
      profile = "builder",
    ): CommandInput<"assignment.apply">["nodes"][number] => ({
      key,
      title: key,
      targetWorkspaceId: workspaceId,
      profile,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOnKeys,
      gate: "auto",
      mentions: [],
      context: { objective: key, background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
    });
    const apply = (nodes: ReturnType<typeof node>[]) =>
      client.command("assignment.apply", { suite: "parallel-fanout", nodes });
    const bad = await apply([node("first", [], "researcher"), node("a", ["first"]), node("b", ["first"])]);
    expect(bad.error?.code).toBe("worktree_required_for_parallel_writes");
    expect(host.repo.assignments()).toHaveLength(0);

    // Reverse input order and a read-only intermediate prove transitive ordering.
    const valid = await apply([node("b", ["read"]), node("read", ["a"], "researcher"), node("a")]);
    expect(valid.status).toBe("accepted");
    const [b, read, a] = valid.result!.assignmentIds!.split(",").map((id) => host.repo.assignment(id)!);
    const first = await adapter.waitForSend(1);
    const other = await apply([node("separate")]);
    expect(other.error?.code).toBe("worktree_required_for_parallel_writes");
    const report = (id: string) =>
      client.command("agent.report", {
        assignmentId: id,
        agentId: host.repo.assignment(id)!.toAgent!.agentId,
        status: "done",
        summary: "ready",
        artifacts: [],
        findings: [],
      });
    expect((await report(a!.id)).status).toBe("accepted");
    const reader = await adapter.waitForSend(2);
    expect((await report(read!.id)).status).toBe("accepted");
    expect(host.repo.assignment(b!.id)).toMatchObject({ status: "queued", toAgent: null });
    first.emit({ type: "turn.done", status: "completed", message: null });
    const last = await adapter.waitForSend(3);
    expect(host.repo.assignment(b!.id)?.status).toBe("running");
    reader.emit({ type: "turn.done", status: "completed", message: null });
    last.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("retains cancellation and remote identity on late dispatch and receipt reconciliation", async () => {
    const { host, client, workspaceId } = await setupHostWithGitRepo();
    let release!: () => void;
    const replyAllowed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reply = (commandId: string) => ({
      receipt: { commandId, at: 1, status: "accepted" as const, result: { agentId: "remote-child" }, error: null },
      dataEpoch: "peer-epoch",
    });
    const dispatch = vi.spyOn(host.peers, "dispatchRemoteAgent").mockImplementation(async (_peer, commandId) => {
      await replyAllowed;
      return reply(commandId);
    });
    const sending = client.command("agent.delegate", {
      targetHostId: "peer",
      targetWorkspaceId: workspaceId,
      title: "remote",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      gate: "auto",
      dependsOn: [],
      mentions: [],
      context: { objective: "test", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
    });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
    const assignment = host.repo.assignments()[0]!;
    try {
      expect((await client.command("assignment.cancel", { assignmentId: assignment.id, cascade: false })).status).toBe(
        "accepted",
      );
    } finally {
      release();
    }
    expect((await sending).result?.status).toBe("cancelled");
    const cancelled = host.repo.assignment(assignment.id)!;
    expect(cancelled).toMatchObject({
      status: "cancelled",
      toAgent: { agentId: "remote-child", hostId: "peer", dataEpoch: "peer-epoch" },
    });
    vi.spyOn(host.peers, "reconcileRemoteAssignment").mockResolvedValue(reply(assignment.dispatchCommandId!));
    expect((await client.command("assignment.reconcile", { assignmentId: assignment.id })).result?.status).toBe(
      "cancelled",
    );
    expect(host.repo.assignment(assignment.id)).toEqual(cancelled);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("enforces DAG acyclicity, Suite worktreePolicy, auto-advances downstream nodes on agent.report, and answers Graph queries", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // Create a coordinator Agent using built-in `coding` Suite
    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate feature implementation",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(rootRes.status).toBe("accepted");
    const rootAgentId = rootRes.result!.agentId!;
    const rootSession = await adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });

    // Cycle detection rejects cyclic DAG
    const cyclic = await client.command("assignment.apply", {
      fromAgentId: rootAgentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "a",
          title: "Task A",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["b"],
          gate: "auto",
          context: { objective: "A", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
          mentions: [],
        },
        {
          key: "b",
          title: "Task B",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["a"],
          gate: "auto",
          context: { objective: "B", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
          mentions: [],
        },
      ],
    });
    expect(cyclic.status).toBe("rejected");
    expect(cyclic.error?.code).toBe("dag_cycle_detected");

    // Suite worktreePolicy rejects two parallel `worker` writes sharing one Workspace!
    const parallelSameWs = await client.command("assignment.apply", {
      fromAgentId: rootAgentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "w1",
          title: "Worker 1",
          targetWorkspaceId: workspaceId,
          profile: "builder",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Edit A",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "w2",
          title: "Worker 2",
          targetWorkspaceId: workspaceId,
          profile: "builder",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Edit B",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(parallelSameWs.status).toBe("rejected");
    expect(parallelSameWs.error?.code).toBe("worktree_required_for_parallel_writes");

    // Valid staged DAG: researcher -> reviewer (dependent waits in pending_deps until researcher reports done)
    const historyReads = vi.spyOn(host.repo, "items");
    const dagRes = await client.command("assignment.apply", {
      fromAgentId: rootAgentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "explore",
          title: "Explore codebase",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Map files",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "review",
          title: "Review findings",
          targetWorkspaceId: workspaceId,
          profile: "reviewer",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["explore"],
          gate: "auto",
          context: {
            objective: "Verify findings",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const cordId = dagRes.result!.coordinationId!;
    const [exploreAsgnId, reviewAsgnId] = dagRes.result!.assignmentIds!.split(",");

    const dagBefore = await client.graphDag!(cordId);
    expect(dagBefore.nodes.length).toBe(2);
    expect(dagBefore.criticalPathIds).toEqual([exploreAsgnId, reviewAsgnId]);
    expect(host.repo.assignment(reviewAsgnId!)?.status).toBe("pending_deps");

    const exploreAgentId = host.repo.assignment(exploreAsgnId!)!.toAgent!.agentId;
    const exploreSession = await adapter.waitForSend(2);
    exploreSession.emit({ type: "turn.done", status: "completed", message: null });

    // Submit structured AgentReport from researcher -> automatically unlocks & launches reviewer with report ref!
    const repRes = await client.command("agent.report", {
      agentId: exploreAgentId,
      assignmentId: exploreAsgnId!,
      status: "done",
      summary: "Mapped app.ts cleanly.",
      findings: [{ severity: "info", title: "Entry point", detail: "app.ts exports version" }],
      artifacts: [{ kind: "file", label: "app.ts", ref: "app.ts" }],
    });
    expect(repRes.status).toBe("accepted");
    const reportId = repRes.result!.reportId!;

    expect(historyReads).not.toHaveBeenCalledWith(rootAgentId);
    historyReads.mockRestore();
    const reviewAsgn = host.repo.assignment(reviewAsgnId!)!;
    expect(reviewAsgn.status).toBe("running");
    expect(reviewAsgn.toAgent?.agentId).toBeTruthy();
    expect(reviewAsgn.context.refs).toContainEqual(
      expect.objectContaining({
        kind: "report",
        assignmentId: exploreAsgnId!,
        reportId,
        status: "done",
        summary: "Mapped app.ts cleanly.",
      }),
    );

    // Cross-Agent Q&A & Graph queries
    const askRes = await client.command("agent.ask", {
      fromAgentId: reviewAsgn.toAgent!.agentId,
      toAgentId: rootAgentId,
      question: "Should we enforce strict mode?",
      options: ["Yes", "No"],
      blocking: true,
    });
    expect(askRes.status).toBe("accepted");
    const replyRes = await client.command("agent.reply", {
      questionId: askRes.result!.questionId!,
      reply: "Yes",
    });
    expect(replyRes.status).toBe("accepted");

    const tree = await client.graphTree!({ root: rootAgentId });
    expect(tree.children.length).toBeGreaterThanOrEqual(2);
    const lineage = await client.graphLineage!(exploreAgentId);
    expect(lineage.ancestors.map((a) => a.agentId)).toContain(rootAgentId);
    const ctxView = await client.agentContext!(rootAgentId);
    expect(ctxView.adoption?.suite?.name).toBe("parallel-fanout");
    expect(ctxView.adoption?.l0Tokens).toBeGreaterThan(0);
    expect(ctxView.adoption?.l0Tokens).toBeLessThanOrEqual(350);
    const hits = await client.searchAgents!("Mapped");
    expect(hits.some((h) => h.agentId === exploreAgentId)).toBe(true);
    const handoff = host.repo.report(reportId);
    if (!handoff) throw new Error("Missing accepted handoff");
    host.repo.write(() => {
      host.repo.saveReport({ ...handoff, id: "intermediate", createdAt: handoff.createdAt + 1 });
      host.repo.saveReport({ ...handoff, id: "newest", createdAt: handoff.createdAt + 2 });
    });
    const latest = await client.snapshot();
    expect(latest.reportProjection).toBe("latest");
    expect(latest.reports?.map((r) => r.id)).toContain(reportId);
    expect(latest.reports?.map((r) => r.id)).toContain("newest");
    expect(latest.reports?.map((r) => r.id)).not.toContain("intermediate");
    const all = await client.snapshot(undefined, { reports: "all" });
    expect(all.reportProjection).toBe("all");
    expect(all.reports?.map((r) => r.id)).toContain("intermediate");
    expect(
      (await client.listReports?.({ reportId: "intermediate", agentId: exploreAgentId }))?.map((r) => r.id),
    ).toEqual(["intermediate"]);
    expect(await client.listReports?.({ reportId: "intermediate", agentId: rootAgentId })).toEqual([]);
    expect((await client.snapshot()).reports).toEqual(latest.reports);
  });

  it("enforces AgentAccess security: self-receipt read, human-only guards, and onSessionClosed token revocation", async () => {
    const { host, app, adapter, client, workspaceId } = await setupHostWithGitRepo();

    const created = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Work as coordinator",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    const agentId = created.result!.agentId!;
    const session = await adapter.waitForSend(1);
    const env = host.agentAccess.envForAgent(agentId);
    expect(env?.RAMULUS_AGENT_TOKEN).toBeTruthy();

    const agentClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: env!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });

    // 1. Agent can inspect /api/context and /api/skills and read its OWN receipt!
    const ctx = await agentClient.context!();
    expect(ctx.actor.kind).toBe("agent");
    expect(ctx.actor.agentId).toBe(agentId);
    expect(agentClient.peerHosts).toBeUndefined(); // operator routes disabled on agentToken client

    const cmdId = "c-agent-self-receipt-1";
    const rep = await agentClient.command(
      "agent.report",
      { agentId, status: "done", summary: "Self report", findings: [], artifacts: [] },
      cmdId,
    );
    expect(rep.status).toBe("accepted");
    const recovered = await agentClient.getReceipt!(cmdId);
    expect(recovered?.commandId).toBe(cmdId);
    expect(recovered?.status).toBe("accepted");

    // 2. Human-only boundaries: agent.answer MUST be 403 permission_answer_human_only
    await expect(
      agentClient.command("agent.answer", {
        agentId,
        requestId: "req-1",
        answer: { kind: "permission", optionId: "allow" },
      }),
    ).rejects.toMatchObject({ status: 403, code: "permission_answer_human_only" });

    // 3. Human-only Hook creation MUST be 403 human_only
    await expect(
      agentClient.command("library.add", {
        resource: { kind: "hook", name: "evil", event: "before-tool", command: "echo hi", matcher: "", timeout: 30 },
      }),
    ).rejects.toMatchObject({ status: 403, code: "human_only" });

    // 4. Human-only schedule.setExecution MUST be 403 human_only
    await expect(
      agentClient.command("schedule.setExecution", { scheduleId: "s-1", revision: 1, allowed: true }),
    ).rejects.toMatchObject({ status: 403, code: "human_only" });

    // 4b. Agent MUST NOT forge agent.report on behalf of another agent or approve a human-gated assignment.
    const other = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "read-only",
      parentId: null,
      text: "Peer read-only worker",
      mentions: [],
    });
    const otherId = other.result!.agentId!;
    const otherSession = await adapter.waitForSend(2);
    const otherEnv = host.agentAccess.envForAgent(otherId);
    const otherClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: otherEnv!.RAMULUS_AGENT_TOKEN!,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });
    await expect(
      agentClient.command("agent.report", {
        agentId: otherId,
        status: "done",
        summary: "Forged report",
        findings: [],
        artifacts: [],
      }),
    ).rejects.toMatchObject({ status: 403 });

    const gated = await client.command("assignment.apply", {
      fromAgentId: agentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "gated-human",
          title: "Needs human approval",
          targetWorkspaceId: workspaceId,
          profile: "reviewer",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "human",
          context: {
            objective: "Gate check",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    const gatedId = gated.result!.assignmentIds!;
    expect(await agentClient.command("assignment.approve", { assignmentId: gatedId })).toMatchObject({
      status: "rejected",
      error: { code: "forbidden" },
    });

    // 4c. Read-only Agent MUST NOT escalate its permission mode via agent.configure or agent.switchExecutor.
    otherSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(otherId)?.state).toBe("idle");
    await expect(
      otherClient.command("agent.configure", { agentId: otherId, model: null, effort: null, permissionMode: "full" }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      otherClient.command("agent.switchExecutor", { agentId: otherId, executor: "fake", permissionMode: "auto" }),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Closing the native session immediately revokes the Agent session token via onSessionClosed!
    session.emit({ type: "turn.done", status: "completed", message: null });
    await new Promise((r) => setTimeout(r, 30));
    host.runtime.closeIdle(agentId);
    await expect(agentClient.context!()).rejects.toMatchObject({ status: 401, code: "agent_unauthorized" });
  });

  it("handles child crash (transport_lost -> unknown), downstream blocking, reconcile backfill, stop -> retry in place, and Host restart recover()", async () => {
    const { root, repoDir, host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // 1. Create coordinator root Agent
    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate recovery test",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    const rootAgentId = rootRes.result!.agentId!;
    const rootSession = await adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(rootAgentId)?.state).toBe("idle");

    // 2. Apply a 2-node DAG (a -> b): BOTH nodes get delegation items immediately
    const dagRes = await client.command("assignment.apply", {
      fromAgentId: rootAgentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "a",
          title: "Explore module",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Explore",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "b",
          title: "Verify findings",
          targetWorkspaceId: workspaceId,
          profile: "reviewer",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["a"],
          gate: "auto",
          context: {
            objective: "Verify",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const [asgnA, asgnB] = dagRes.result!.assignmentIds!.split(",") as [string, string];

    // Both planned nodes appear once in parent's delegation items (zero duplicates)
    const delegItems = () => host.repo.items(rootAgentId).filter((i) => i.kind === "delegation");
    expect(delegItems().filter((i) => i.assignmentId === asgnA)).toHaveLength(1);
    expect(delegItems().filter((i) => i.assignmentId === asgnB)).toHaveLength(1);
    expect(delegItems().find((i) => i.assignmentId === asgnA)?.status).toBe("running");
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.status).toBe("pending_deps");

    // 3. Simulate child A crashing mid-turn (`transport_lost`) -> Assignment A becomes `unknown`, downstream B becomes `blocked`
    expect(host.repo.assignment(asgnA)?.toAgent?.agentId).toBeTruthy();
    const childASession = await adapter.waitForSend(2);
    childASession.emit({ type: "session.ref", ref: { executor: "fake", nativeId: "native-child-a" } });
    childASession.emit({ type: "error", code: "transport_lost", message: "Child process crashed", retryable: true });

    await expect.poll(() => host.repo.assignment(asgnA)?.status).toBe("unknown");
    expect(host.repo.assignment(asgnA)?.reason).toContain("Child process crashed");
    expect(host.repo.assignment(asgnB)?.status).toBe("blocked");
    expect(host.repo.assignment(asgnB)?.reason).toContain("Explore module");
    // Parent delegation card updated IN PLACE (still exactly 1 item per assignment)
    expect(delegItems().filter((i) => i.assignmentId === asgnA)).toHaveLength(1);
    expect(delegItems().find((i) => i.assignmentId === asgnA)?.status).toBe("unknown");
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.status).toBe("blocked");

    // 4. Reconcile Assignment A with native transcript backfill -> settles A as `completed` and unlocks B!
    adapter.readNativeHistory = async () => [
      { userText: "Explore", assistantText: "Recovered exploration result", status: "completed", timestamp: null },
    ];
    const recRes = await client.command("assignment.reconcile", { assignmentId: asgnA });
    expect(recRes.status).toBe("accepted");
    expect(recRes.result?.status).toBe("completed");
    expect(host.repo.assignment(asgnA)?.status).toBe("completed");
    expect(delegItems().find((i) => i.assignmentId === asgnA)?.status).toBe("completed");
    expect(host.repo.assignment(asgnB)?.status).toBe("running");
    expect(delegItems().filter((i) => i.assignmentId === asgnB)).toHaveLength(1);
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.status).toBe("running");

    // 5. Stop child B (`agent.stop` -> interrupted) -> Assignment B becomes `cancelled`, then `assignment.retry` launches fresh child B2 in place!
    const childB1Id = host.repo.assignment(asgnB)!.toAgent!.agentId;
    const childBSession1 = await adapter.waitForSend(3);
    await client.command("agent.stop", { agentId: childB1Id, cascade: false });
    childBSession1.emit({ type: "turn.done", status: "interrupted", message: "User stopped" });
    await expect.poll(() => host.repo.assignment(asgnB)?.status).toBe("cancelled");
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.status).toBe("cancelled");

    const retryRes = await client.command("assignment.retry", { assignmentId: asgnB });
    expect(retryRes.status).toBe("accepted");
    const childB2Id = retryRes.result!.agentId!;
    expect(childB2Id).not.toBe(childB1Id);
    expect(host.repo.agent(childB1Id)?.assignmentId).toBeNull();
    expect(host.repo.assignment(asgnB)?.status).toBe("running");
    expect(host.repo.assignment(asgnB)?.toAgent?.agentId).toBe(childB2Id);
    expect(delegItems().filter((i) => i.assignmentId === asgnB)).toHaveLength(1);
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.targetAgentId).toBe(childB2Id);

    // 6. Leaf child B2 finishes turn cleanly under `coding` Suite WITHOUT calling `agent.report` -> immediately `completed` (never stuck `running`!)
    const childBSession2 = await adapter.waitForSend(4);
    childBSession2.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.assignment(asgnB)?.status).toBe("completed");
    expect(delegItems().find((i) => i.assignmentId === asgnB)?.status).toBe("completed");

    // 7. Spawn another child C and simulate Host restart (`orchestration.recover()`) while C is running!
    const delC = await client.command("agent.delegate", {
      fromAgentId: rootAgentId,
      targetWorkspaceId: workspaceId,
      title: "Run before restart",
      profile: "researcher",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: { objective: "Work", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
      mentions: [],
    });
    expect(delC.status).toBe("accepted");
    const asgnC = delC.result!.assignmentId!;
    await adapter.waitForSend(5);
    expect(host.repo.assignment(asgnC)?.status).toBe("running");

    // Close Host while C is still running, then reopen a fresh Host on the same dataDir
    await host.close();
    const adapter2 = createControlledAdapter();
    const reopened = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "test-host",
        dataDir: join(root, "data"),
        home: join(root, "home"),
        personalDir: join(root, "home", "personal"),
        webDist: null,
      },
      { adapters: [adapter2], probeOnStart: false },
    );
    cleanups.push(async () => {
      await reopened.close();
    });
    expect(reopened.repo.assignment(asgnC)?.status).toBe("unknown");
    expect(reopened.repo.assignment(asgnC)?.reason).toContain("Host restarted");
    const parentCItem = reopened.repo
      .items(rootAgentId)
      .find((i) => i.kind === "delegation" && i.assignmentId === asgnC);
    expect(parentCItem?.kind === "delegation" && parentCItem.status).toBe("unknown");
    expect(repoDir).toBeTruthy();
  });

  it("syncs child permission attention, transitions requireExplicitReport upstream to partial (never running), isolates downstream launch errors, and updates cross-questions in place", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate attention and partial flow",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    const rootAgentId = rootRes.result!.agentId!;
    const rootSession = await adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(rootAgentId)?.state).toBe("idle");

    // Create a sibling worktree for downstream node so we can archive it to test failure isolation
    const wtRes = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/downstream-fail",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "downstream-wt",
      projectId: null,
      grantToCaller: true,
    });
    const ws2 = wtRes.result!.workspaceId!;

    const dagRes = await client.command("assignment.apply", {
      fromAgentId: rootAgentId,
      suite: "parallel-fanout",
      nodes: [
        {
          key: "up",
          title: "Upstream research",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Up",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "down",
          title: "Downstream work",
          targetWorkspaceId: ws2,
          profile: "builder",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["up"],
          gate: "auto",
          context: {
            objective: "Down",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    const [upId, downId] = dagRes.result!.assignmentIds!.split(",") as [string, string];
    const upAgentId = host.repo.assignment(upId)!.toAgent!.agentId;
    const upSession = await adapter.waitForSend(2);

    // 1. Permission prompt on child transitions assignment running -> blocked -> running
    upSession.emit({
      type: "permission.requested",
      requestId: "perm-child-1",
      toolCallId: null,
      title: "Run git status",
      detail: null,
      options: [{ id: "allow", label: "Allow", kind: "allow_once" }],
    });
    await expect.poll(() => host.repo.assignment(upId)?.status).toBe("blocked");
    expect(host.repo.assignment(upId)?.reason).toBe("Awaiting permission approval");

    await client.command("agent.answer", {
      agentId: upAgentId,
      requestId: "perm-child-1",
      answer: { kind: "permission", optionId: "allow" },
    });
    await expect.poll(() => host.repo.assignment(upId)?.status).toBe("running");

    // 2. Cross-agent question + reply updates existing items in place (zero duplicates on either agent)
    const askRes = await client.command("agent.ask", {
      fromAgentId: upAgentId,
      toAgentId: rootAgentId,
      question: "Proceed with v2?",
      options: ["Yes", "No"],
      blocking: true,
    });
    const qId = askRes.result!.questionId!;
    await client.command("agent.reply", { questionId: qId, reply: "Yes" });
    const fromQs = host.repo.items(upAgentId).filter((i) => i.kind === "cross_question" && i.questionId === qId);
    const toQs = host.repo.items(rootAgentId).filter((i) => i.kind === "cross_question" && i.questionId === qId);
    expect(fromQs).toHaveLength(1);
    expect(toQs).toHaveLength(1);
    expect(fromQs[0]?.kind === "cross_question" && fromQs[0].status).toBe("answered");
    expect(toQs[0]?.kind === "cross_question" && toQs[0].reply).toBe("Yes");

    // 3. Upstream finishes turn WITHOUT explicit report under `coding` Suite with downstream dep -> transitions to `partial` (NEVER stuck `running`!)
    upSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.assignment(upId)?.status).toBe("partial");
    expect(host.repo.assignment(downId)?.status).toBe("pending_deps");

    // 4. Archive downstream target workspace, then submit report -> upstream STILL completes cleanly while downstream fails isolated!
    await client.command("workspace.archive", { workspaceId: ws2, archived: true });
    const repRes = await client.command("agent.report", {
      agentId: upAgentId,
      assignmentId: upId,
      status: "done",
      summary: "Research complete",
      findings: [],
      artifacts: [],
    });
    expect(repRes.status).toBe("accepted");
    expect(host.repo.assignment(upId)?.status).toBe("completed");
    expect(host.repo.assignment(downId)?.status).toBe("failed");
    expect(host.repo.assignment(downId)?.reason).toContain("Failed to start downstream subtask");
  });

  it("discovers unregistered sibling Git worktrees in workspaceLocate and enforces scoped device roots", async () => {
    const { root, repoDir, host, app, client, workspaceId } = await setupHostWithGitRepo();
    host.worktreeDiscovery.updateSettings({ ...host.repo.worktreeDiscoverySettings(), mode: "suggest" });

    // 1. Registered workspace file locate returns exact relativePath
    const appFile = join(repoDir, "app.ts");
    const regLocated = await client.workspaceLocate!(appFile);
    expect(regLocated.matchedWorkspace?.id).toBe(workspaceId);
    expect(regLocated.relativePath).toBe("app.ts");
    expect(regLocated.unregisteredWorktree).toBeNull();

    // 2. Create a linked Git worktree outside Ramulus registration (`git worktree add`)
    const extWtPath = join(root, "unregistered-wt");
    git(repoDir, ["worktree", "add", "-b", "feat/external-cli", extWtPath]);
    mkdirSync(join(extWtPath, "src"), { recursive: true });
    const extFile = join(extWtPath, "src", "feature.ts");
    writeFileSync(extFile, "export const ext = true;\n", "utf8");
    git(extWtPath, ["add", "."]);
    git(extWtPath, ["commit", "-m", "add feature in unregistered worktree"]);

    const extLocated = await client.workspaceLocate!(extFile);
    expect(extLocated.matchedWorkspace).toBeNull();
    expect(extLocated.exists).toBe(true);
    expect(extLocated.relativePath).toBe("src/feature.ts");
    expect(extLocated.unregisteredWorktree).toMatchObject({
      relativePath: "src/feature.ts",
      branch: "feat/external-cli",
      primary: false,
      primaryWorkspaceId: workspaceId,
    });
    expect(extLocated.siblingWorktrees.some((s) => s.workspaceId === workspaceId && s.registered)).toBe(true);
    expect(
      extLocated.siblingWorktrees.some(
        (s) => s.workspaceId === null && !s.registered && s.branch === "feat/external-cli",
      ),
    ).toBe(true);

    // 3. Registering that worktree unlocks two-dot vs three-dot worktreeDiff cleanly
    const regWt = await client.command("workspace.add", {
      projectId: extLocated.unregisteredWorktree!.projectId,
      path: extLocated.unregisteredWorktree!.path,
      name: null,
    });
    expect(regWt.status).toBe("accepted");
    const extWsId = regWt.result!.workspaceId!;

    // Advance main so three-dot and two-dot differ cleanly
    writeFileSync(join(repoDir, "main-only.ts"), "export const mainOnly = 1;\n", "utf8");
    git(repoDir, ["add", "."]);
    git(repoDir, ["commit", "-m", "advance main"]);

    const threeDot = await client.worktreeDiff!(workspaceId, extWsId, { mode: "three-dot" });
    expect(threeDot.files.map((f) => f.path)).toEqual(["src/feature.ts"]);
    const twoDot = await client.worktreeDiff!(workspaceId, extWsId, { mode: "two-dot" });
    expect(twoDot.files.map((f) => f.path).sort()).toEqual(["main-only.ts", "src/feature.ts"]);

    // 4. Security negative test: scoped remote device grant restricted to `workspaceId` CANNOT probe another unregistered worktree!
    const secretWt = join(root, "secret-wt");
    git(repoDir, ["worktree", "add", "-b", "feat/secret-wt", secretWt]);
    const secretFile = join(secretWt, "app.ts");

    const invite = host.devices.issue({
      scope: "selected_workspaces",
      capabilities: ["read"],
      workspaceIds: [workspaceId],
      relay: false,
    });
    expect(invite).toBeTruthy();
    const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
    const redeemInput = {
      id: invite!.id,
      code: invite!.code,
      name: "Scoped Phone",
      deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
      devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
    };
    const proof = Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite!.hostId, redeemInput)),
    ).toString("base64url");
    const grant = host.devices.redeem({ ...redeemInput, proof }, false);
    expect(grant).toBeTruthy();

    const deviceHeaders = {
      authorization: `Ramulus-Device ${redeemInput.deviceToken}`,
      "x-ramulus-host": host.hostId,
      "x-ramulus-epoch": host.identity.identity.dataEpoch,
    };

    // Scoped device CAN locate inside authorized workspace, MUST receive 403 for unregistered secretWt
    const okDeviceRes = await app.fetch(
      new Request(`http://127.0.0.1:4317/api/workspaces/locate?path=${encodeURIComponent(appFile)}`, {
        headers: deviceHeaders,
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(okDeviceRes.status).toBe(200);
    const okDeviceBody = (await okDeviceRes.json()) as {
      matchedWorkspace: { id: string } | null;
      siblingWorktrees: Array<{ workspaceId: string | null }>;
    };
    expect(okDeviceBody.matchedWorkspace?.id).toBe(workspaceId);
    // Sibling list must NOT leak unregistered or unauthorized worktrees outside authorized workspaces
    expect(okDeviceBody.siblingWorktrees.every((s) => s.workspaceId === workspaceId)).toBe(true);

    const deniedDeviceRes = await app.fetch(
      new Request(`http://127.0.0.1:4317/api/workspaces/locate?path=${encodeURIComponent(secretFile)}`, {
        headers: deviceHeaders,
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(deniedDeviceRes.status).toBe(403);
  });

  it("inherits parent executor/model/effort/fast/authBinding on delegate, applyDag, handoff, create --parent; exposes them in /api/context; blocks ghost delegations after stop; and cascade-stops unspawned assignments", async () => {
    const { host, app, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // 1. Create coordinator parent with explicit model, effort, fast, and authBindingOverride
    const credential = host.vault.create({
      label: "Coordinator",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "fixture-coordinator" },
    });
    const parentRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
      authBindingOverride: { kind: "host_credential", credentialId: credential.id },
      permissionMode: "full",
      parentId: null,
      text: "Coordinate inheritance test",
      mentions: [],
      suite: "council",
      profile: "coordinator",
    });
    expect(parentRes.status).toBe("accepted");
    const parentId = parentRes.result!.agentId!;
    const parentSession = await adapter.waitForSend(1);
    expect(parentSession.options.env?.OPENAI_API_KEY).toBe("fixture-coordinator");

    // 2. GET /api/context with Ramulus-Agent token returns active executor/model/effort/fast/profile/suite
    const parentToken = host.agentAccess.issueSessionToken(parentId)!;
    const agentClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: parentToken,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });
    const actorCtx = await agentClient.context!();
    expect(actorCtx.actor.agentId).toBe(parentId);
    expect(actorCtx.actor.executor).toBe("fake");
    expect(actorCtx.actor.model).toBe("gpt-6.2-sol");
    expect(actorCtx.actor.effort).toBe("xhigh");
    expect(actorCtx.actor.fast).toBe(true);
    expect(actorCtx.actor.profile).toBe("coordinator");
    expect(actorCtx.actor.suite).toBe("council");

    // 3. agent.delegate omitting executor/model/effort/fast inherits all of them from parent and persists model/effort on delegation item
    const delRes = await agentClient.command("agent.delegate", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      title: "Inherited researcher",
      profile: "researcher",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Audit with inherited model",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(delRes.status).toBe("accepted");
    const delChildId = delRes.result!.agentId!;
    const delAsgnId = delRes.result!.assignmentId!;
    const delChild = host.repo.agent(delChildId)!;
    expect(delChild.executor).toBe("fake");
    expect(delChild.model).toBe("gpt-6.2-sol");
    expect(delChild.effort).toBe("xhigh");
    expect(delChild.fast).toBe(true);
    expect(delChild.authBindingOverride).toEqual(host.repo.agent(parentId)!.authBindingOverride);
    const delAsgn = host.repo.assignment(delAsgnId)!;
    expect(delAsgn.model).toBe("gpt-6.2-sol");
    expect(delAsgn.effort).toBe("xhigh");
    expect(delAsgn.fast).toBe(true);
    const delItem = host.repo.items(parentId).find((it) => it.kind === "delegation" && it.assignmentId === delAsgnId);
    expect(delItem?.kind === "delegation" && delItem.model).toBe("gpt-6.2-sol");
    expect(delItem?.kind === "delegation" && delItem.effort).toBe("xhigh");

    // 4. assignment.apply omitting executor/model/effort inherits on both immediately launched and pending_deps nodes
    const dagRes = await agentClient.command("assignment.apply", {
      fromAgentId: parentId,
      nodes: [
        {
          key: "scan",
          title: "DAG scan",
          targetWorkspaceId: workspaceId,
          profile: "researcher",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Scan",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "verify",
          title: "DAG verify",
          targetWorkspaceId: workspaceId,
          profile: "reviewer",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["scan"],
          gate: "auto",
          context: {
            objective: "Verify",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const [scanId, verifyId] = dagRes.result!.assignmentIds!.split(",") as [string, string];
    expect(host.repo.assignment(scanId)).toMatchObject({
      executor: "fake",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
    });
    expect(host.repo.assignment(verifyId)).toMatchObject({
      status: "pending_deps",
      executor: "fake",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
    });

    // 5. agent.handoff & agent.create --parent also inherit parent settings
    const handoffRes = await agentClient.command("agent.handoff", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      summary: "Carry forward scan",
      files: [],
    });
    expect(handoffRes.status).toBe("accepted");
    const handoffAgent = host.repo.agent(handoffRes.result!.agentId!)!;
    expect(handoffAgent).toMatchObject({
      executor: "fake",
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
      authBindingOverride: { kind: "host_credential", credentialId: credential.id },
    });

    const childCreateRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId,
      text: "Same-workspace child",
      mentions: [],
    });
    expect(childCreateRes.status).toBe("accepted");
    expect(host.repo.agent(childCreateRes.result!.agentId!)).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "xhigh",
      fast: true,
      authBindingOverride: { kind: "host_credential", credentialId: credential.id },
    });

    // 6. Non-cascade stop (Workbench Stop button path): while stop is in-flight AND once interrupted,
    // lingering subprocesses carrying a still-valid Ramulus-Agent token CANNOT spawn ghost delegations or handoffs.
    const beforeStopAttempts = host.repo.assignments().map((a) => a.id);
    const nonCascadeStop = client.command("agent.stop", { agentId: parentId, cascade: false });
    await expect.poll(() => host.runtime.isStopping(parentId)).toBe(true);
    const inFlightGhost = await agentClient.command("agent.delegate", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      title: "Ghost while stopping",
      profile: "researcher",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Blocked while stopping",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(inFlightGhost.status).toBe("rejected");
    expect(inFlightGhost.error?.code).toBe("parent_interrupted");

    parentSession.emit({ type: "turn.done", status: "interrupted", message: "Stopped" });
    expect((await nonCascadeStop).status).toBe("accepted");
    await expect.poll(() => host.repo.agent(parentId)?.state).toBe("interrupted");

    const ghostDel = await agentClient.command("agent.delegate", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      title: "Ghost child after stop",
      profile: "researcher",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Should be blocked",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(ghostDel.status).toBe("rejected");
    expect(ghostDel.error?.code).toBe("parent_interrupted");

    const ghostHandoff = await agentClient.command("agent.handoff", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      summary: "Late handoff",
      files: [],
    });
    expect(ghostHandoff.status).toBe("rejected");
    expect(ghostHandoff.error?.code).toBe("parent_interrupted");
    expect(host.repo.assignments().map((a) => a.id)).toEqual(beforeStopAttempts);

    // 7. Cascade stop on parent cancels BOTH running children AND unspawned pending_deps (`verifyId`) and revokes session token
    const cascadeStopRes = await client.command("agent.stop", { agentId: parentId, cascade: true });
    expect(cascadeStopRes.status).toBe("accepted");
    expect(host.repo.assignment(delAsgnId)?.status).toBe("cancelled");
    expect(host.repo.assignment(scanId)?.status).toBe("cancelled");
    expect(host.repo.assignment(verifyId)?.status).toBe("cancelled");
    await expect(
      agentClient.command("agent.handoff", {
        fromAgentId: parentId,
        targetWorkspaceId: workspaceId,
        summary: "Revoked after cascade",
        files: [],
      }),
    ).rejects.toMatchObject({ status: 401, code: "agent_unauthorized" });
  });

  it("enforces Phase 1 invariants: project-workspace visibility & delegation, cross-ws agent.create attenuation, handoff adoption/auth, write routes, worktree_op emission, safe cleanup, and crash recovery", async () => {
    const { root, repoDir, host, app, adapter, client, workspaceId } = await setupHostWithGitRepo();
    const projectId = host.repo.workspace(workspaceId)!.projectId;

    // 1. Add a second independent repo into the SAME Project -> project-workspace visibility & delegation!
    const repo2Dir = join(root, "repo-backend");
    mkdirSync(repo2Dir, { recursive: true });
    git(repo2Dir, ["init", "-b", "main"]);
    git(repo2Dir, ["config", "user.name", "Ramulus Test"]);
    git(repo2Dir, ["config", "user.email", "test@ramulus.local"]);
    git(repo2Dir, ["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo2Dir, "server.ts"), "export const port = 3000;\n", "utf8");
    git(repo2Dir, ["add", "."]);
    git(repo2Dir, ["commit", "-m", "init backend"]);

    const add2 = await client.command("workspace.add", { projectId, path: repo2Dir, name: "backend-repo" });
    expect(add2.status).toBe("accepted");
    const ws2Id = add2.result!.workspaceId!;

    // Reject adding or moving workspaces into the Personal project!
    const personalProj = host.repo.projects().find((p) => p.personal)!;
    const personalAdd = await client.command("workspace.add", {
      projectId: personalProj.id,
      path: join(root, "repo-backend"),
      name: "sneaky",
    });
    expect(personalAdd.status).toBe("rejected");
    const personalMove = await client.command("workspace.move", {
      workspaceId: ws2Id,
      projectId: personalProj.id,
    });
    expect(personalMove.status).toBe("rejected");

    // 2. Create a coordinator Agent in repo1 and inspect its issued grant + actor context
    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate across project repos",
      mentions: [],
      suite: "parallel-fanout",
      profile: "coordinator",
    });
    expect(rootRes.status).toBe("accepted");
    const rootAgentId = rootRes.result!.agentId!;
    const rootPrincipal = host.agentAccess.principalForAgent(rootAgentId)!;
    expect(rootPrincipal.projectId).toBe(projectId);
    expect(host.agentAccess.workspaceVisible(rootPrincipal, ws2Id)).toBe(true);
    const rootToken = host.agentAccess.issueSessionToken(rootAgentId)!;
    const agentFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const headers = new Headers(req.headers);
      headers.set("Authorization", `Ramulus-Agent ${rootToken}`);
      return Promise.resolve(
        app.fetch(new Request(req, { headers }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } }),
      );
    };
    const agentClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      token: rootToken,
      fetch: agentFetch,
    });
    await adapter.waitForSend(1);

    // 3. Verify HTTP write routes (/files/create, /changes/stage) are authorized for workspace.write Agent!
    const createFileRes = await agentFetch(`http://127.0.0.1:4317/api/workspaces/${ws2Id}/files/create`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "new-endpoint.ts", kind: "file", text: "export const ok = true;\n" }),
    });
    expect(createFileRes.status, await createFileRes.clone().text()).toBe(200);
    const stageRes = await agentFetch(`http://127.0.0.1:4317/api/workspaces/${ws2Id}/changes/stage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paths: ["new-endpoint.ts"] }),
    });
    expect(stageRes.status, await stageRes.clone().text()).toBe(200);

    // 4. Delegate from repo1 to repo2 (same Project, different Git repo) -> scope = "project-workspace"!
    const projDel = await agentClient.command("agent.delegate", {
      fromAgentId: rootAgentId,
      targetWorkspaceId: ws2Id,
      title: "Update backend API",
      profile: "builder",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Add endpoint",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(projDel.status, projDel.error?.message).toBe("accepted");
    expect(host.repo.assignment(projDel.result!.assignmentId!)?.scope).toBe("project-workspace");

    // 5. Cross-workspace agent.create called by an Agent with parentId: null MUST attenuate (not mint fresh depth=0)!
    const crossCreate = await agentClient.command("agent.create", {
      workspaceId: ws2Id,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Cross-workspace direct spawn",
      mentions: [],
    });
    expect(crossCreate.status, crossCreate.error?.message).toBe("accepted");
    const crossAgentId = crossCreate.result!.agentId!;
    const crossPrincipal = host.agentAccess.principalForAgent(crossAgentId)!;
    expect(crossPrincipal.depth).toBe(rootPrincipal.depth + 1);
    expect(crossPrincipal.parentAgentId).toBe(rootAgentId);
    expect(crossPrincipal.rootAgentId).toBe(rootAgentId);

    // 6. agent.handoff rejects invisible workspace (Personal project) and runs full Library adoption + carried_context on visible workspace!
    const personalWs = host.repo.workspaces().find((w) => w.projectId === personalProj.id)!;
    await expect(
      agentClient.command("agent.handoff", {
        fromAgentId: rootAgentId,
        targetWorkspaceId: personalWs.id,
        summary: "Out-of-scope handoff",
        files: [],
      }),
    ).rejects.toMatchObject({ status: 403, code: "agent_scope_forbidden" });

    const goodHandoff = await agentClient.command("agent.handoff", {
      fromAgentId: rootAgentId,
      targetWorkspaceId: ws2Id,
      title: "Backend Handoff",
      profile: "reviewer",
      includeContextBundle: true,
      summary: "Review backend changes",
      files: ["new-endpoint.ts"],
    });
    expect(goodHandoff.status, goodHandoff.error?.message).toBe("accepted");
    const handoffAgentId = goodHandoff.result!.agentId!;
    expect(host.repo.agent(handoffAgentId)?.title).toBe("Backend Handoff");
    expect(host.orchestration.agentContext(handoffAgentId).adoption?.systemRouter).toBe(true);
    expect(host.repo.items(handoffAgentId).some((i) => i.kind === "carried_context")).toBe(true);

    // 7. Agent-initiated worktree.create emits real `worktree_op` item into caller's turn, AND rejects existing branch when --from is specified!
    const wtCreate = await agentClient.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/phase1-wt",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "phase1-wt",
      projectId: null,
      grantToCaller: true,
    });
    expect(wtCreate.status, wtCreate.error?.message).toBe("accepted");
    const wtId = wtCreate.result!.workspaceId!;
    expect(host.repo.workspace(wtId)?.createdByAgentId).toBe(rootAgentId);
    const listedWts = await host.worktrees.listWorktrees(workspaceId);
    expect(listedWts.find((e) => e.workspaceId === wtId)?.createdByAgentId).toBe(rootAgentId);
    const wtItems = host.repo.items(rootAgentId).filter((i) => i.kind === "worktree_op");
    expect(wtItems.length).toBeGreaterThanOrEqual(1);
    expect(wtItems[wtItems.length - 1]).toMatchObject({
      kind: "worktree_op",
      opKind: "create",
      status: "completed",
      branch: "feat/phase1-wt",
      targetWorkspaceId: wtId,
    });

    const dupBranch = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/phase1-wt",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "dup-wt",
      projectId: null,
      grantToCaller: false,
    });
    expect(dupBranch.status).toBe("rejected");
    expect(dupBranch.error?.code).toBe("branch_already_exists");

    // 8. worktree.merge --delete-source still blocks while an Agent is running, while worktree.remove stops active work, removes checkout/branch, revokes grant, and deletes records immediately!
    const wtAgentRes = await client.command("agent.create", {
      workspaceId: wtId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Work in wt",
      mentions: [],
    });
    const wtAgentId = wtAgentRes.result!.agentId!;
    const wtAgentSession = await adapter.waitForSend(5);
    expect(host.repo.agent(wtAgentId)?.state).toBe("running");

    // Merging with deleteSource still refuses while wtAgent is running
    const blockedMerge = await client.command("worktree.merge", {
      sourceWorkspaceId: wtId,
      targetWorkspaceId: workspaceId,
      strategy: "merge",
      deleteSource: true,
      deleteBranch: true,
    });
    expect(blockedMerge.status).toBe("rejected");
    expect(blockedMerge.error?.code).toBe("workspace_busy");
    expect(wtAgentSession.closed).toBe(false);

    // worktree.remove stops the running Agent automatically, revokes its grant, removes checkout + branch, and deletes workspace/agent records!
    const wtDiskPath = host.repo.workspace(wtId)!.path;
    const okRemove = await client.command("worktree.remove", {
      workspaceId: wtId,
      deleteBranch: true,
      forceDirty: true,
      forceUnmerged: true,
    });
    expect(okRemove.status, okRemove.error?.message).toBe("accepted");
    expect(host.repo.workspace(wtId)).toBeNull();
    expect(host.repo.agent(wtAgentId)).toBeNull();
    expect(host.agentAccess.principalForAgent(wtAgentId)).toBeNull();
    expect(existsSync(wtDiskPath)).toBe(false);

    // 9. Persisted `pending` WorktreeOperation transitions to `unknown` on Host restart via worktrees.recover()!
    const gitTopology = host.repo.workspace(workspaceId)!.git!;
    host.repo.write(() =>
      host.repo.saveWorktreeOp({
        id: "wtop-crash-1",
        commandId: "cmd-crash-1",
        kind: "create",
        repoKey: gitTopology.repoKey,
        gitCommonDir: gitTopology.gitCommonDir,
        sourceWorkspaceId: workspaceId,
        workspaceId: null,
        projectId,
        targetPath: join(root, "ghost-wt"),
        branch: "feat/crashed",
        status: "pending",
        error: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }),
    );
    await host.close();
    const reopened = createHost(
      {
        host: "127.0.0.1",
        port: 0,
        hostName: "test-host",
        dataDir: join(root, "data"),
        home: join(root, "home"),
        personalDir: join(root, "home", "personal"),
        webDist: null,
      },
      { adapters: [createControlledAdapter()], probeOnStart: false },
    );
    cleanups.push(async () => {
      await reopened.close();
    });
    const recoveredOp = reopened.repo.worktreeOp("wtop-crash-1");
    expect(recoveredOp?.status).toBe("unknown");
    expect(recoveredOp?.error).toContain("Host restarted");
    expect(repoDir).toBeTruthy();
  }, 20_000);

  it("supports Phase 2 multi-level stacked worktrees, real ahead/behind & git branches/fetch/push/PR cache, and safe intermediate parent reparenting", async () => {
    const { root, repoDir, host, client, workspaceId } = await setupHostWithGitRepo();

    // Attach a real bare remote so git.push / git.fetch / upstream tracking run against real Git objects.
    const bareDir = join(root, "origin.git");
    mkdirSync(bareDir, { recursive: true });
    git(bareDir, ["init", "--bare"]);
    git(repoDir, ["remote", "add", "origin", bareDir]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    // Level 1 worktree: main -> feat/auth (+1 commit)
    const wt1Res = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/auth",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "auth",
      projectId: null,
      grantToCaller: false,
    });
    expect(wt1Res.status, wt1Res.error?.message).toBe("accepted");
    const wt1Id = wt1Res.result!.workspaceId!;
    const wt1Path = wt1Res.result!.path!;
    writeFileSync(join(wt1Path, "auth.ts"), "export const auth = true;\n", "utf8");
    git(wt1Path, ["add", "."]);
    git(wt1Path, ["commit", "-m", "add auth base"]);

    // Level 2 stacked sub-worktree: feat/auth -> feat/auth-oauth (+2 commits)
    const wt2Res = await client.command("worktree.create", {
      sourceWorkspaceId: wt1Id,
      branch: "feat/auth-oauth",
      createBranch: true,
      baseRef: "feat/auth",
      path: null,
      name: "auth-oauth",
      projectId: null,
      grantToCaller: false,
    });
    expect(wt2Res.status, wt2Res.error?.message).toBe("accepted");
    const wt2Id = wt2Res.result!.workspaceId!;
    const wt2Path = wt2Res.result!.path!;
    writeFileSync(join(wt2Path, "oauth.ts"), "export const oauth = 1;\n", "utf8");
    git(wt2Path, ["add", "."]);
    git(wt2Path, ["commit", "-m", "add oauth 1"]);
    writeFileSync(join(wt2Path, "oauth2.ts"), "export const oauth2 = 2;\n", "utf8");
    git(wt2Path, ["add", "."]);
    git(wt2Path, ["commit", "-m", "add oauth 2"]);

    // 1. listWorktrees computes real ahead/behind counts vs parent branch!
    const entries = await client.workspaceWorktrees!(workspaceId);
    const e1 = entries.find((e) => e.workspaceId === wt1Id)!;
    const e2 = entries.find((e) => e.workspaceId === wt2Id)!;
    expect(e1.ahead).toBe(1);
    expect(e1.behind).toBe(0);
    expect(e1.originWorkspaceId).toBe(workspaceId);
    expect(e2.ahead).toBe(2);
    expect(e2.behind).toBe(0);
    expect(e2.originWorkspaceId).toBe(wt1Id);
    expect(e2.baseRef).toBe("feat/auth");

    // 2. gitBranches returns local branches and exact defaultWorktreeDir (<worktreesRoot>/<repoKey>)!
    const branches = await client.gitBranches!(wt1Id);
    expect(branches.current).toBe("feat/auth");
    expect(branches.defaultWorktreeDir).toContain(host.repo.workspace(workspaceId)!.git!.repoKey);
    expect(branches.local.map((b) => b.name)).toEqual(expect.arrayContaining(["main", "feat/auth", "feat/auth-oauth"]));

    // 3. git.push pushes feat/auth to bare origin and updates upstream tracking, and git.fetch succeeds!
    const pushRes = await client.command("git.push", {
      workspaceId: wt1Id,
      setUpstream: true,
      forceWithLease: false,
    });
    expect(pushRes.status, pushRes.error?.message).toBe("accepted");
    expect(pushRes.result?.branch).toBe("feat/auth");

    const fetchRes = await client.command("git.fetch", { workspaceId: wt1Id, prune: true });
    expect(fetchRes.status, fetchRes.error?.message).toBe("accepted");

    const afterPush = await client.workspaceWorktrees!(workspaceId);
    const e1AfterPush = afterPush.find((e) => e.workspaceId === wt1Id)!;
    expect(e1AfterPush.upstream).toBe("origin/feat/auth");
    expect(e1AfterPush.upstreamAhead).toBe(0);
    expect(e1AfterPush.upstreamBehind).toBe(0);

    // 4. gitPrStatus returns upstream metadata + defaultBaseBranch + caches within 3-min TTL!
    const prStat1 = await client.gitPrStatus!(wt2Id);
    expect(prStat1.branch).toBe("feat/auth-oauth");
    expect(prStat1.defaultBaseBranch).toBe("feat/auth");
    const prStat2 = await client.gitPrStatus!(wt2Id);
    expect(prStat2.fetchedAt).toBe(prStat1.fetchedAt);

    // 5. Removing intermediate worktree wt1 with childWorktreePolicy="block" is rejected!
    const blockedRemove = await client.command("worktree.remove", {
      workspaceId: wt1Id,
      deleteBranch: false,
      forceDirty: false,
      forceUnmerged: true,
      childWorktreePolicy: "block",
    });
    expect(blockedRemove.status).toBe("rejected");
    expect(blockedRemove.error?.code).toBe("worktree_has_children");

    // 6. Merging intermediate worktree wt1 into main with deleteSource + default childWorktreePolicy="reparent"
    // atomically reparents wt2 onto main and updates wt2.baseRef -> "main"!
    const mergeRes = await client.command("worktree.merge", {
      sourceWorkspaceId: wt1Id,
      targetWorkspaceId: workspaceId,
      strategy: "merge",
      deleteSource: true,
      deleteBranch: true,
      childWorktreePolicy: "reparent",
    });
    expect(mergeRes.status, mergeRes.error?.message).toBe("accepted");
    expect(mergeRes.result?.reparentedWorkspaceIds).toBe(wt2Id);
    expect(host.repo.workspace(wt1Id)?.archived).toBe(true);
    const reparentedChild = host.repo.workspace(wt2Id)!;
    expect(reparentedChild.originWorkspaceId).toBe(workspaceId);
    expect(reparentedChild.baseRef).toBe("main");
  }, 20_000);

  it("one-click worktree.remove cascades dirty stacked children + active agents/schedules, and project.delete cleans up derived worktrees while preserving the primary repo", async () => {
    const { root, repoDir, host, client, adapter, workspaceId } = await setupHostWithGitRepo();
    const projectId = host.repo.workspace(workspaceId)!.projectId;

    // 1. Stacked dirty worktrees: main -> wtParent (dirty + running agent + schedule) -> wtChild (dirty + unmerged commit)
    const pRes = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/cascade-parent",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "cascade-parent",
      projectId: null,
      grantToCaller: false,
    });
    expect(pRes.status, pRes.error?.message).toBe("accepted");
    const wtParentId = pRes.result!.workspaceId!;
    const wtParentPath = pRes.result!.path!;
    writeFileSync(join(wtParentPath, "dirty-parent.txt"), "uncommitted\n", "utf8");

    const cRes = await client.command("worktree.create", {
      sourceWorkspaceId: wtParentId,
      branch: "feat/cascade-child",
      createBranch: true,
      baseRef: "feat/cascade-parent",
      path: null,
      name: "cascade-child",
      projectId: null,
      grantToCaller: false,
    });
    expect(cRes.status, cRes.error?.message).toBe("accepted");
    const wtChildId = cRes.result!.workspaceId!;
    const wtChildPath = cRes.result!.path!;
    writeFileSync(join(wtChildPath, "child.ts"), "export const child = 1;\n", "utf8");
    git(wtChildPath, ["add", "."]);
    git(wtChildPath, ["commit", "-m", "unmerged child commit"]);
    writeFileSync(join(wtChildPath, "dirty-child.txt"), "dirty\n", "utf8");

    // Start a live agent and an enabled schedule inside wtParent
    const agRes = await client.command("agent.create", {
      workspaceId: wtParentId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Active worktree agent",
      mentions: [],
    });
    expect(agRes.status).toBe("accepted");
    const wtAgentId = agRes.result!.agentId!;
    await adapter.waitForSend(1);

    const scRes = await client.command("schedule.create", {
      workspaceId: wtParentId,
      enabled: true,
      spec: {
        title: "Worktree schedule",
        cadence: { kind: "daily", hour: 10, minute: 0 },
        timeZone: "UTC",
        missedPolicy: "skip",
        target: {
          kind: "new",
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "ask",
          text: "tick",
        },
      },
    });
    expect(scRes.status).toBe("accepted");

    // One-click remove on wtParent cascades to wtChild, stops agent, removes schedules, deletes both checkouts & branches!
    const rmRes = await client.command("worktree.remove", { workspaceId: wtParentId });
    expect(rmRes.status, rmRes.error?.message).toBe("accepted");
    expect(rmRes.result?.removedCount).toBe("2");
    expect(host.repo.workspace(wtParentId)).toBeNull();
    expect(host.repo.workspace(wtChildId)).toBeNull();
    expect(host.repo.agent(wtAgentId)).toBeNull();
    expect(existsSync(wtParentPath)).toBe(false);
    expect(existsSync(wtChildPath)).toBe(false);
    const branchesAfterCascade = git(repoDir, ["branch", "--list"])
      .split(/\r?\n/)
      .map((b) => b.replace(/^[*\s+]+/, ""));
    expect(branchesAfterCascade).not.toContain("feat/cascade-parent");
    expect(branchesAfterCascade).not.toContain("feat/cascade-child");

    // 2. Create another derived worktree, then cascade-delete the entire project!
    const wt2Res = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/project-del-wt",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "project-del-wt",
      projectId: null,
      grantToCaller: false,
    });
    expect(wt2Res.status, wt2Res.error?.message).toBe("accepted");
    const wt2Path = wt2Res.result!.path!;
    writeFileSync(join(wt2Path, "dirty-in-proj.txt"), "dirty\n", "utf8");

    const delProj = await client.command("project.delete", { projectId, removeWorktrees: true });
    expect(delProj.status, delProj.error?.message).toBe("accepted");
    expect(delProj.result?.removedWorktrees).toBe("1");
    expect(host.repo.project(projectId)).toBeNull();
    expect(host.repo.workspaces().some((w) => w.projectId === projectId)).toBe(false);
    // Derived worktree checkout removed from disk, while primary repo directory stays completely intact!
    expect(existsSync(wt2Path)).toBe(false);
    expect(existsSync(repoDir)).toBe(true);
    expect(existsSync(join(repoDir, "app.ts"))).toBe(true);
    expect(root).toBeTruthy();
  }, 20_000);

  it("handles edge-case deletion paths: auto-reconciled managed worktrees, custom path + read-only files + broken gitdir, monorepo subpackage guard, and primary-repo refusal", async () => {
    const { root, repoDir, host, client, workspaceId } = await setupHostWithGitRepo();
    const projectId = host.repo.workspace(workspaceId)!.projectId;

    // 1. Monorepo subpackage workspace (`repoSubpath`) MUST be rejected by `worktree.remove`.
    const subDir = join(repoDir, "packages", "web");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "index.ts"), "export const web = true;\n", "utf8");
    const subAdd = await client.command("workspace.add", { projectId, path: subDir, name: "web-subpkg" });
    expect(subAdd.status).toBe("accepted");
    const subWsId = subAdd.result!.workspaceId!;
    const subRm = await client.command("worktree.remove", { workspaceId: subWsId });
    expect(subRm.status).toBe("rejected");
    expect(subRm.error?.code).toBe("forbidden");
    expect(existsSync(subDir)).toBe(true);

    // 2. A missing managed worktree is auto-reconciled after Git marks it prunable.
    const wtGone = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/externally-deleted",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "ext-gone",
      projectId: null,
      grantToCaller: false,
    });
    expect(wtGone.status).toBe("accepted");
    const wtGoneId = wtGone.result!.workspaceId!;
    const wtGonePath = wtGone.result!.path!;
    rmSync(wtGonePath, { recursive: true, force: true });
    const inspectedGone = host.repo.workspace(wtGoneId);
    expect(inspectedGone?.unavailable).toBeTruthy();
    expect(inspectedGone?.worktree).toBe(true);
    const autoReconciled = await host.worktrees.reconcileMissingWorktrees();
    expect(autoReconciled.removedCount).toBe(1);
    expect(host.repo.workspace(wtGoneId)).toBeNull();
    const branchesAfterGone = git(repoDir, ["branch", "--list"])
      .split(/\r?\n/)
      .map((b) => b.replace(/^[*\s+]+/, ""));
    expect(branchesAfterGone).toContain("feat/externally-deleted");

    // Custom-path worktrees remain available for an explicit cleanup decision.
    const customParent = mkdtempSync(join(tmpdir(), "ramulus-custom-wt-"));
    cleanups.push(() => rmSync(customParent, { recursive: true, force: true }));
    const customMissingPath = join(customParent, "custom-missing");
    const wtCustomMissing = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/custom-missing",
      createBranch: true,
      baseRef: "main",
      path: customMissingPath,
      name: "custom-missing",
      projectId: null,
      grantToCaller: false,
    });
    expect(wtCustomMissing.status, wtCustomMissing.error?.message).toBe("accepted");
    const wtCustomMissingId = wtCustomMissing.result!.workspaceId!;
    rmSync(customMissingPath, { recursive: true, force: true });
    const skippedExternal = await host.worktrees.reconcileMissingWorktrees();
    expect(skippedExternal.removedCount).toBe(0);
    expect(host.repo.workspace(wtCustomMissingId)).not.toBeNull();

    // 3. Custom-path worktree outside `worktreesRoot` with read-only files & broken gitdir pointer removes cleanly.
    const customWtPath = join(customParent, "custom-feat");
    const wtCustom = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/custom-ro",
      createBranch: true,
      baseRef: "main",
      path: customWtPath,
      name: "custom-ro",
      projectId: null,
      grantToCaller: false,
    });
    expect(wtCustom.status, wtCustom.error?.message).toBe("accepted");
    const wtCustomId = wtCustom.result!.workspaceId!;
    const roDir = join(customWtPath, "readonly-cache");
    mkdirSync(roDir, { recursive: true });
    writeFileSync(join(roDir, "mod.txt"), "cached\n", "utf8");
    chmodSync(join(roDir, "mod.txt"), 0o444);
    chmodSync(roDir, 0o555);
    // Simulate a stale/broken gitdir pointer (e.g., manual `.git/worktrees` cleanup) so `git worktree remove` fails
    // and exercises the safe linked-worktree fallback with chmod recovery.
    writeFileSync(
      join(customWtPath, ".git"),
      `gitdir: ${join(repoDir, ".git", "worktrees", "missing-slug")}\n`,
      "utf8",
    );
    expect(host.repo.workspace(wtCustomId)?.worktree).toBe(true);
    const rmCustom = await client.command("worktree.remove", { workspaceId: wtCustomId });
    expect(rmCustom.status, rmCustom.error?.message).toBe("accepted");
    expect(existsSync(customWtPath)).toBe(false);
    expect(host.repo.workspace(wtCustomId)).toBeNull();

    // 4. Primary Git repository directory is NEVER deleted even if `removeGitWorktree` is invoked directly on it.
    await expect(
      removeGitWorktree({
        baseRepoPath: repoDir,
        worktreePath: repoDir,
        forceDirty: true,
        managedWorktreesRoot: root,
      }),
    ).rejects.toMatchObject({ code: "git_worktree_remove_primary_forbidden" });
    expect(existsSync(repoDir)).toBe(true);
  }, 20_000);

  it("enforces Phase 3 workflows: zero-data-loss dirty-change carry (copy & move + rollback), relaxed checksum bootstrap, atomic worktree.transfer, and delegate --new-worktree", async () => {
    const { repoDir, host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // Seed .env.local (ignored) + .ramulus/worktree.json setup command
    writeFileSync(join(repoDir, ".gitignore"), ".env.local\n");
    git(repoDir, ["add", ".gitignore"]);
    git(repoDir, ["commit", "-m", "ignore env"]);
    writeFileSync(join(repoDir, ".env.local"), "API_TOKEN=local-dev\n");
    mkdirSync(join(repoDir, ".ramulus"), { recursive: true });
    writeFileSync(
      join(repoDir, ".ramulus", "worktree.json"),
      JSON.stringify({ copyFiles: [".env.local", "../escape-secret"], setup: "echo bootstrap-ok" }),
    );

    // 1. Dirty-change carry "copy" preserves staged + unstaged + untracked changes in target AND leaves source untouched,
    //    auto-copies .env.local (skipping path-traversal ../escape-secret), and flags setupCommand as needs_trust!
    writeFileSync(join(repoDir, "README.md"), "# staged-line\n");
    git(repoDir, ["add", "README.md"]);
    writeFileSync(join(repoDir, "README.md"), "# staged-line\nunstaged-line\n");
    writeFileSync(join(repoDir, "untracked-note.txt"), "hello-untracked");

    const copyWt = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/carry-copy",
      createBranch: true,
      baseRef: "main",
      path: null,
      name: "carry-copy",
      projectId: null,
      grantToCaller: true,
      carryChanges: "copy",
      includeUntracked: true,
      runBootstrap: true,
    });
    expect(copyWt.status, copyWt.error?.message).toBe("accepted");
    const copyWsId = copyWt.result!.workspaceId!;
    const copyPath = host.repo.workspace(copyWsId)!.path;
    expect(readFileSync(join(copyPath, "README.md"), "utf8")).toBe("# staged-line\nunstaged-line\n");
    expect(readFileSync(join(copyPath, "untracked-note.txt"), "utf8")).toBe("hello-untracked");
    expect(readFileSync(join(copyPath, ".env.local"), "utf8")).toBe("API_TOKEN=local-dev\n");
    expect(copyWt.result?.bootstrapStatus).toBe("needs_trust");
    expect(copyWt.result?.bootstrapCommand).toBe("echo bootstrap-ok");
    expect(copyWt.result?.bootstrapChecksum).toMatch(/^[a-f0-9]{64}$/);
    // Source still has its dirty files intact!
    expect(readFileSync(join(repoDir, "untracked-note.txt"), "utf8")).toBe("hello-untracked");

    // 2. Inspect bootstrap discovery & verify operator can trust checksum (while Agent token is denied human_only)
    const discovery = await client.worktreeBootstrap!(workspaceId);
    expect(discovery.source).toBe("repo_config");
    expect(discovery.setupCommand).toBe("echo bootstrap-ok");
    expect(discovery.trusted).toBe(false);

    const trustRes = await client.command("worktree.bootstrap.trust", {
      workspaceId,
      scope: "project",
      setupCommand: discovery.setupCommand!,
      checksum: discovery.setupChecksum!,
      runNow: false,
    });
    expect(trustRes.status, trustRes.error?.message).toBe("accepted");
    const afterTrust = await client.worktreeBootstrap!(workspaceId);
    expect(afterTrust.trusted).toBe(true);
    expect(afterTrust.autoRun).toBe(true);

    // 3. Create a main-checkout Agent, complete a turn, then run atomic `worktree.transfer` with carryChanges="move"
    //    Verifies: target worktree created, dirty files MOVED & source cleaned cleanly, cwd-bound fake executor falls back
    //    honestly to context_carry with reason="cross_workspace", parentId=null, and Main receives a `worktree_op` transfer card!
    const rootCreate = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Explore refactor in main",
      mentions: [],
    });
    expect(rootCreate.status).toBe("accepted");
    const mainAgentId = rootCreate.result!.agentId!;
    const mainSession = adapter.sessions.at(-1)!;
    mainSession.emit({ type: "text.delta", key: "answer", delta: "Analyzed the codebase." });
    mainSession.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(mainAgentId)?.state).toBe("idle");

    const transferRes = await client.command("worktree.transfer", {
      sourceAgentId: mainAgentId,
      targetWorkspaceId: null,
      createWorktree: {
        sourceWorkspaceId: workspaceId,
        branch: "feat/transferred",
        createBranch: true,
        baseRef: "main",
        carryChanges: "move",
        includeUntracked: true,
        runBootstrap: true,
      },
      mode: "auto",
      summary: "Continuing refactor in isolated branch",
    });
    expect(transferRes.status, transferRes.error?.message).toBe("accepted");
    const transferredWsId = transferRes.result!.workspaceId!;
    const transferredAgentId = transferRes.result!.agentId!;
    const transferredPath = host.repo.workspace(transferredWsId)!.path;
    // Target received moved dirty edits + untracked note; source is now clean!
    expect(readFileSync(join(transferredPath, "README.md"), "utf8")).toBe("# staged-line\nunstaged-line\n");
    expect(readFileSync(join(transferredPath, "untracked-note.txt"), "utf8")).toBe("hello-untracked");
    expect(existsSync(join(repoDir, "untracked-note.txt"))).toBe(false);
    // Transferred agent has parentId=null, forkOf=mainAgentId, context_carry (since fake doesn't declare portableCwdFork)
    const transferredAgent = host.repo.agent(transferredAgentId)!;
    expect(transferredAgent.workspaceId).toBe(transferredWsId);
    expect(transferredAgent.parentId).toBeNull();
    expect(transferredAgent.forkOf).toBe(mainAgentId);
    expect(transferredAgent.forkMode).toBe("context_carry");
    const carriedItem = host.repo.items(transferredAgentId).find((i) => i.kind === "carried_context");
    expect(carriedItem?.kind === "carried_context" && carriedItem.reason).toBe("unsupported_executor");
    // Also verify `portableCwdFork` branching directly: cwd-bound (`false`) -> `cross_workspace`, portable (`true`) -> `native_head`!
    const srcAgentRecord = host.repo.agent(mainAgentId)!;
    const srcTurns = host.repo.turns(mainAgentId);
    const baseExecInfo = host.executors.info("fake")!;
    const cwdBoundPlan = resolveForkPlan({
      src: { ...srcAgentRecord, nativeRef: { executor: "claude", nativeId: "sess-1" } },
      turns: srcTurns,
      request: { targetWorkspaceId: transferredWsId, mode: "auto" },
      runtimeActive: false,
      executorInfo: {
        ...baseExecInfo,
        capabilities: { ...baseExecInfo.capabilities, fork: true, portableCwdFork: false },
      },
      hasAdapterFork: true,
    });
    expect(cwdBoundPlan).toMatchObject({ strategy: "context_carry", reason: "cross_workspace" });
    const portablePlan = resolveForkPlan({
      src: { ...srcAgentRecord, nativeRef: { executor: "codex", nativeId: "sess-2" } },
      turns: srcTurns,
      request: { targetWorkspaceId: transferredWsId, mode: "auto" },
      runtimeActive: false,
      executorInfo: {
        ...baseExecInfo,
        capabilities: { ...baseExecInfo.capabilities, fork: true, portableCwdFork: true },
      },
      hasAdapterFork: true,
    });
    expect(portablePlan).toMatchObject({ strategy: "native_head", forkMode: "native" });
    // Main thread received a clickable `worktree_op` transfer milestone card pointing to transferredAgentId!
    const transferCard = host.repo.items(mainAgentId).find((i) => i.kind === "worktree_op" && i.opKind === "transfer");
    expect(transferCard?.kind === "worktree_op" && transferCard.targetAgentId).toBe(transferredAgentId);

    // 4. `agent.delegate` with inline `createWorktree` creates the branch & launches worker in one command!
    const delWt = await client.command("agent.delegate", {
      fromAgentId: mainAgentId,
      targetWorkspaceId: workspaceId,
      createWorktree: {
        sourceWorkspaceId: workspaceId,
        branch: "feat/delegated-worker",
        createBranch: true,
        baseRef: "main",
        carryChanges: "none",
        includeUntracked: true,
        runBootstrap: false,
      },
      title: "Isolated worker task",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Implement feature in fresh worktree",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(delWt.status, delWt.error?.message).toBe("accepted");
    expect(delWt.result?.branch).toBe("feat/delegated-worker");
    const delChild = host.repo.agent(delWt.result!.agentId!)!;
    expect(delChild.workspaceId).toBe(delWt.result!.workspaceId);
    expect(host.repo.workspace(delChild.workspaceId)?.branch).toBe("feat/delegated-worker");
  });

  it("supports Phase 4 multi-source import: monorepo subpackage topology, bounded root scan (operator-only), workspace.addBatch with inline groupKey, and github repos guard", async () => {
    const { host, app, client, repoDir, workspaceId, root } = await setupHostWithGitRepo();

    // 1. Monorepo subpackage upward .git detection (`enclosingRepoRoot` & `repoSubpath`, NOT primary/worktree)
    const subPkgDir = join(repoDir, "packages", "web");
    mkdirSync(subPkgDir, { recursive: true });
    writeFileSync(join(subPkgDir, "package.json"), '{"name":"web"}\n');
    const subAdd = await client.command("workspace.add", {
      path: subPkgDir,
      projectId: host.repo.workspace(workspaceId)!.projectId,
      name: "web-subpkg",
    });
    expect(subAdd.status, subAdd.error?.message).toBe("accepted");
    const subWs = host.repo.workspace(subAdd.result!.workspaceId!)!;
    expect(subWs.primary).toBe(false);
    expect(subWs.worktree).toBe(false);
    expect(subWs.git?.repoSubpath).toBe("packages/web");
    expect(subWs.git?.enclosingRepoRoot).toBeTruthy();

    // 2. Build an umbrella directory containing a primary repo, a linked unmanaged worktree, a plain folder, and node_modules
    const umbrellaDir = join(root, "umbrella");
    const repoA = join(umbrellaDir, "service-a");
    const wtA = join(umbrellaDir, "service-a-wt");
    const docsFolder = join(umbrellaDir, "docs-plain");
    const ignoredNm = join(umbrellaDir, "node_modules", "pkg-x");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(docsFolder, { recursive: true });
    mkdirSync(ignoredNm, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoA });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoA });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoA });
    writeFileSync(join(repoA, "README.md"), "# service-a\n");
    execFileSync("git", ["add", "."], { cwd: repoA });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoA });
    execFileSync("git", ["worktree", "add", "-b", "feat/scan-wt", wtA, "main"], { cwd: repoA });

    const scanRes = await client.fsScan!(umbrellaDir, { maxDepth: 2 });
    expect(scanRes.truncated).toBe(false);
    const byName = new Map(scanRes.entries.map((e) => [e.name, e]));
    expect(byName.get("service-a")?.kind).toBe("git-primary");
    expect(byName.get("service-a")?.branch).toBe("main");
    expect(byName.get("service-a-wt")?.kind).toBe("git-worktree");
    expect(byName.get("service-a-wt")?.branch).toBe("feat/scan-wt");
    expect(byName.get("docs-plain")?.kind).toBe("folder");
    expect(byName.has("node_modules")).toBe(false);
    expect(byName.has("pkg-x")).toBe(false);

    // 3. `workspace.addBatch` registers multiple folders + creates inline Project with `groupKey`, skips duplicates, and rejects `p.personal`
    const batchRes = await client.command("workspace.addBatch", {
      projectId: null,
      createProject: { name: "Umbrella Suite", groupKey: "github:acme/umbrella" },
      items: [
        { path: repoA, name: "service-a" },
        { path: docsFolder, name: "docs-plain" },
      ],
    });
    expect(batchRes.status, batchRes.error?.message).toBe("accepted");
    const createdProjId = batchRes.result!.projectId!;
    expect(host.repo.project(createdProjId)?.groupKey).toBe("github:acme/umbrella");
    expect(batchRes.result!.createdWorkspaceIds!.split(",").filter(Boolean)).toHaveLength(2);

    // Re-running with one already-registered + one new skips the duplicate cleanly
    const batchRes2 = await client.command("workspace.addBatch", {
      projectId: createdProjId,
      items: [
        { path: repoA, name: "service-a" },
        { path: wtA, name: "service-a-wt" },
      ],
    });
    expect(batchRes2.status, batchRes2.error?.message).toBe("accepted");
    expect(batchRes2.result!.createdWorkspaceIds!.split(",").filter(Boolean)).toHaveLength(1);
    expect(batchRes2.result!.skippedAlreadyRegistered!.split(",").filter(Boolean)).toHaveLength(1);

    // Reject personal project target
    const personalProj = host.repo.projects().find((p) => p.personal);
    if (personalProj) {
      const badPersonal = await client.command("workspace.addBatch", {
        projectId: personalProj.id,
        items: [{ path: docsFolder, name: "docs" }],
      });
      expect(badPersonal.status).toBe("rejected");
      expect(badPersonal.error?.code).toBe("forbidden");
    }

    // 4. Operator-only boundary: Agent tokens MUST be denied on `/api/host/fs/scan` and `/api/github/repos`
    const agentRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Check auth boundaries",
      mentions: [],
      suite: null,
      profile: "builder",
    });
    const agentToken = host.agentAccess.issueSessionToken(agentRes.result!.agentId!)!;
    const scanDenied = await app.fetch(
      new Request("http://127.0.0.1:4317/api/host/fs/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Ramulus-Agent ${agentToken}` },
        body: JSON.stringify({ path: umbrellaDir }),
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(scanDenied.status).toBe(403);
    const ghDenied = await app.fetch(
      new Request("http://127.0.0.1:4317/api/github/repos", {
        headers: { Authorization: `Ramulus-Agent ${agentToken}` },
      }),
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(ghDenied.status).toBe(403);
  });

  it("caches worktree Git telemetry within TTL while merging live activeAgents and invalidating immediately on worktree mutations", async () => {
    const { repoDir, host, client, workspaceId } = await setupHostWithGitRepo();

    // 1st call computes telemetry cleanly (dirtyCount = 0).
    const first = await client.workspaceWorktrees!(workspaceId);
    expect(first).toHaveLength(1);
    expect(first[0]?.dirtyCount).toBe(0);

    // Mutate disk directly without invalidation -> back-to-back call within 8s TTL hits cached Git snapshot.
    writeFileSync(join(repoDir, "untracked-cached.ts"), "export const x = 1;\n", "utf8");
    const second = await client.workspaceWorktrees!(workspaceId);
    expect(second[0]?.dirtyCount).toBe(0);

    // Explicit cache invalidation (or any worktree/git mutation) immediately refreshes Git telemetry.
    host.caches.invalidateWorkspace(repoDir);
    const third = await client.workspaceWorktrees!(workspaceId);
    expect(third[0]?.dirtyCount).toBe(1);

    // Creating a new worktree invalidates telemetry automatically and exposes the new sibling immediately.
    const created = await client.command("worktree.create", {
      sourceWorkspaceId: workspaceId,
      branch: "feat/cache-invalidate",
      name: "cache-invalidate",
      createBranch: true,
      baseRef: null,
      path: null,
      projectId: null,
      carryChanges: "none",
      runBootstrap: false,
      grantToCaller: false,
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const afterCreate = await client.workspaceWorktrees!(workspaceId);
    expect(afterCreate.some((e) => e.workspaceId === created.result?.workspaceId)).toBe(true);
  });

  it("clears gate blockerDetail on approve, resets downstream blocked nodes on retry, and preserves explicit partial reports and open question blocks after turn finish", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // 1. Human-gated 2-node DAG: approve clears blockerDetail immediately; cancel blocks downstream; retry resets downstream -> pending_deps
    const dag = await client.command("assignment.apply", {
      nodes: [
        {
          key: "a",
          title: "Gated step",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "human",
          context: {
            objective: "Do A",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "b",
          title: "Downstream step",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["a"],
          gate: "auto",
          context: {
            objective: "Do B",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dag.status).toBe("accepted");
    const [aId, bId] = dag.result!.assignmentIds!.split(",");
    expect(host.repo.assignment(aId!)?.status).toBe("pending_gate");
    expect(host.repo.assignment(aId!)?.blockerDetail?.kind).toBe("gate");

    // Cancel A -> B becomes blocked
    expect((await client.command("assignment.cancel", { assignmentId: aId!, cascade: false })).status).toBe("accepted");
    expect(host.repo.assignment(bId!)?.status).toBe("blocked");

    // Retry A -> A launches cleanly with blockerDetail=null AND B resets from blocked -> pending_deps
    expect((await client.command("assignment.retry", { assignmentId: aId! })).status).toBe("accepted");
    expect(host.repo.assignment(aId!)?.status).toBe("running");
    expect(host.repo.assignment(aId!)?.blockerDetail ?? null).toBeNull();
    expect(host.repo.assignment(bId!)?.status).toBe("pending_deps");
    expect(host.repo.assignment(bId!)?.blockerDetail ?? null).toBeNull();

    // Explicit `partial` report MUST survive subsequent clean turn completion (never overwritten to completed)
    const aAgentId = host.repo.assignment(aId!)!.toAgent!.agentId;
    const aSession = await adapter.waitForSend(1);
    expect(
      (
        await client.command("agent.report", {
          agentId: aAgentId,
          assignmentId: aId!,
          status: "partial",
          summary: "Partial work only",
          findings: [],
          artifacts: [],
          nextAction: null,
        })
      ).status,
    ).toBe("accepted");
    aSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(aAgentId)?.state).toBe("idle"));
    expect(host.repo.assignment(aId!)?.status).toBe("partial");
    expect(host.repo.assignment(bId!)?.status).toBe("pending_deps");

    // 2. Approve on a fresh human-gated assignment clears blockerDetail immediately, and open blocking question survives turn finish
    const parentRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Parent",
      mentions: [],
      suite: null,
      profile: null,
    });
    const parentId = parentRes.result!.agentId!;
    const parentSession = await adapter.waitForSend(2);
    parentSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(parentId)?.state).toBe("idle"));

    const gatedDel = await client.command("agent.delegate", {
      fromAgentId: parentId,
      targetWorkspaceId: workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "human",
      title: "Q&A worker",
      context: {
        objective: "Ask first",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    const qAsgnId = gatedDel.result!.assignmentId!;
    expect(host.repo.assignment(qAsgnId)?.blockerDetail?.kind).toBe("gate");
    expect((await client.command("assignment.approve", { assignmentId: qAsgnId })).status).toBe("accepted");
    expect(host.repo.assignment(qAsgnId)?.status).toBe("running");
    expect(host.repo.assignment(qAsgnId)?.blockerDetail ?? null).toBeNull();

    const qChildId = host.repo.assignment(qAsgnId)!.toAgent!.agentId;
    const qSession = await adapter.waitForSend(3);
    const asked = await client.command("agent.ask", {
      fromAgentId: qChildId,
      toAgentId: parentId,
      assignmentId: qAsgnId,
      question: "Which name?",
      options: ["fooBar", "foo_bar"],
      blocking: true,
    });
    expect(asked.status).toBe("accepted");
    expect(host.repo.assignment(qAsgnId)?.status).toBe("blocked");
    // Child ends Turn 1 cleanly to wait for reply -> assignment MUST remain blocked!
    qSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(qChildId)?.state).toBe("idle"));
    expect(host.repo.assignment(qAsgnId)?.status).toBe("blocked");
    expect(host.repo.assignment(qAsgnId)?.blockerDetail?.kind).toBe("question");
  });

  it("hydrates upstream report summaries and derived worktree paths into downstream DAG nodes and unlocks via zero-shell inline ramulus-report", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    const coordRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate 2-stage worktree pipeline",
      mentions: [],
      suite: null,
      profile: "coordinator",
    });
    const coordId = coordRes.result!.agentId!;
    const coordSession = await adapter.waitForSend(1);
    coordSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(coordId)?.state).toBe("idle"));

    const dagRes = await client.command("assignment.apply", {
      fromAgentId: coordId,
      nodes: [
        {
          key: "build",
          title: "Build in worktree",
          targetWorkspaceId: workspaceId,
          createWorktree: {
            sourceWorkspaceId: workspaceId,
            branch: "feat/inline-hydrate",
            createBranch: true,
            baseRef: "main",
            carryChanges: "none",
            includeUntracked: false,
            runBootstrap: false,
          },
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Implement helper",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "review",
          title: "Review build worktree",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "read-only",
          dependsOnKeys: ["build"],
          gate: "auto",
          context: {
            objective: "Verify helper in build worktree",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const [buildId, reviewId] = dagRes.result!.assignmentIds!.split(",") as [string, string];
    const buildWsId = host.repo.assignment(buildId)!.targetWorkspaceId;
    const buildWs = host.repo.workspace(buildWsId)!;
    expect(buildWs.branch).toBe("feat/inline-hydrate");

    // Non-read-only build worker finishes via zero-shell inline ```ramulus-report``` block (no CLI call!)
    const buildSession = await adapter.waitForSend(2);
    buildSession.emit({
      type: "text.delta",
      key: "answer",
      delta:
        'Implemented helper and ran tests.\n```ramulus-report\n{"status":"done","summary":"Added helper() in src/index.ts; 5/5 tests green","artifacts":["src/index.ts"]}\n```',
    });
    buildSession.emit({ type: "turn.done", status: "completed", message: null });

    // Downstream review node launches automatically with hydrated inline report summary + build worktree path & branch
    const reviewSession = await adapter.waitForSend(3);
    const reviewAsgn = host.repo.assignment(reviewId)!;
    expect(reviewAsgn.status).toBe("running");
    const hydratedRef = reviewAsgn.context.refs.find((r) => r.kind === "report" && r.assignmentId === buildId);
    expect(hydratedRef).toMatchObject({
      kind: "report",
      assignmentId: buildId,
      status: "done",
      summary: "Added helper() in src/index.ts; 5/5 tests green",
      branch: "feat/inline-hydrate",
      workspacePath: buildWs.path,
    });
    const reviewPrompt = reviewSession.sent[0]?.text ?? "";
    expect(reviewPrompt).toContain("Added helper() in src/index.ts; 5/5 tests green");
    expect(reviewPrompt).toContain(`[worktree feat/inline-hydrate @ ${buildWs.path}]`);

    reviewSession.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("supports assignment.retry overrides, assignment.apply batch append onto existing assignments, and mid-turn agent.reply auto-enqueue", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    const coordRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate retry, append, and Q&A",
      mentions: [],
      suite: null,
      profile: "coordinator",
    });
    const coordId = coordRes.result!.agentId!;
    const coordSession = await adapter.waitForSend(1);
    coordSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(coordId)?.state).toBe("idle"));

    // 1. Initial 2-node DAG (a -> b); a fails, then retry with revised objective + effort unlocks b cleanly
    const dag1 = await client.command("assignment.apply", {
      fromAgentId: coordId,
      nodes: [
        {
          key: "a",
          title: "Stage A",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: "high",
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Initial objective",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "b",
          title: "Stage B",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "read-only",
          dependsOnKeys: ["a"],
          gate: "auto",
          context: {
            objective: "Follow-up check",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    const [aId, bId] = dag1.result!.assignmentIds!.split(",") as [string, string];
    const cordId = dag1.result!.coordinationId!;
    const aSession1 = await adapter.waitForSend(2);
    aSession1.emit({ type: "turn.done", status: "failed", message: "transient error" });
    await vi.waitFor(() => expect(host.repo.assignment(aId)?.status).toBe("failed"));

    const retried = await client.command("assignment.retry", {
      assignmentId: aId,
      effort: "low",
      objective: "Revised faster objective",
    });
    expect(retried.status).toBe("accepted");
    expect(host.repo.assignment(aId)?.effort).toBe("low");
    expect(host.repo.assignment(aId)?.context.objective).toBe("Revised faster objective");

    // 2. Stage A's retry worker asks a blocking question, settles to idle/done, and agent.reply wakes it cleanly!
    const aSession2 = await adapter.waitForSend(3);
    const aChild2 = host.repo.assignment(aId)!.toAgent!.agentId;
    const askRes = await client.command("agent.ask", {
      fromAgentId: aChild2,
      toAgentId: coordId,
      assignmentId: aId,
      question: "Use ESM?",
      options: ["Yes", "No"],
      blocking: true,
    });
    const qId = askRes.result!.questionId!;
    // Worker finishes Turn 1 while question is open -> assignment stays blocked; simulate settled "done" state
    aSession2.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(aChild2)?.state).toBe("idle"));
    expect(host.repo.assignment(aId)?.status).toBe("blocked");
    const doneChild = host.repo.agent(aChild2)!;
    host.repo.write(() => host.repo.saveAgent({ ...doneChild, state: "done" }));

    // Coordinator replies -> wakes the "done" worker immediately on its warm session with the reply text!
    const replyRes = await client.command("agent.reply", { questionId: qId, reply: "Yes, ESM" });
    expect(replyRes.status).toBe("accepted");
    await vi.waitFor(() => expect(aSession2.sent.length).toBe(2));
    expect(aSession2.sent[1]?.text).toContain("Yes, ESM");
    aSession2.emit({
      type: "text.delta",
      key: "answer",
      delta: '```ramulus-report\n{"status":"done","summary":"Stage A completed with ESM"}\n```',
    });
    aSession2.emit({ type: "turn.done", status: "completed", message: null });

    const bSession = await adapter.waitForSend(4);
    expect(host.repo.assignment(bId)?.status).toBe("running");
    bSession.emit({
      type: "text.delta",
      key: "answer",
      delta: '```ramulus-report\n{"status":"done","summary":"Stage B verified"}\n```',
    });
    bSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.assignment(bId)?.status).toBe("completed"));

    // 3. Batch-append a new node depending on already-completed existing assignment ID bId in the same coordination!
    const appended = await client.command("assignment.apply", {
      fromAgentId: coordId,
      coordinationId: cordId,
      nodes: [
        {
          key: "c",
          title: "Appended Stage C",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "read-only",
          dependsOnKeys: [bId],
          gate: "auto",
          context: {
            objective: "Post-review signoff",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(appended.status).toBe("accepted");
    const cId = appended.result!.assignmentIds!;
    const cSession = await adapter.waitForSend(5);
    expect(host.repo.assignment(cId)?.status).toBe("running");
    expect(cSession.sent[0]?.text).toContain("Stage B verified");
    cSession.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("supports maxConcurrency draining, assignment.update, declarative retryPolicy auto-retry, worktree deliverable capture, cancel --cleanup-worktree, and handoff --createWorktree", async () => {
    const { host, adapter, client, workspaceId } = await setupHostWithGitRepo();

    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate guardrails and deliverables",
      mentions: [],
    });
    const rootId = rootRes.result!.agentId!;
    const rootSession = await adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.agent(rootId)?.state).toBe("idle"));

    // 1. Apply 3-node DAG with maxConcurrency=1, node A on derived worktree + retryPolicy, node B queued by concurrency, node C gated
    const dagRes = await client.command("assignment.apply", {
      fromAgentId: rootId,
      maxConcurrency: 1,
      nodes: [
        {
          key: "a",
          title: "Build in worktree",
          targetWorkspaceId: workspaceId,
          createWorktree: { sourceWorkspaceId: workspaceId, branch: "feat/deliverable-a", createBranch: true },
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          retryPolicy: { maxRetries: 1 },
          context: {
            objective: "Add feature A",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "b",
          title: "Second parallel branch",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "read-only",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Audit B",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "c",
          title: "Gated final step",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "read-only",
          dependsOnKeys: ["b"],
          gate: "human",
          context: {
            objective: "Original C",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(dagRes.status).toBe("accepted");
    const [aId, bId, cId] = dagRes.result!.assignmentIds!.split(",") as [string, string, string];

    // maxConcurrency=1: A is running, B is queued waiting for concurrency slot, C is pending_deps
    const aSession1 = await adapter.waitForSend(2);
    expect(host.repo.assignment(aId)?.status).toBe("running");
    expect(host.repo.assignment(bId)?.status).toBe("queued");
    expect(host.repo.assignment(bId)?.toAgent).toBeNull();
    expect(host.repo.assignment(cId)?.status).toBe("pending_deps");

    // 2. assignment.update edits unlaunched node C (title, objective, gate) and rejects self-cycle
    const badCycle = await client.command("assignment.update", { assignmentId: cId, dependsOn: [cId] });
    expect(badCycle.status).toBe("rejected");
    const goodUpdate = await client.command("assignment.update", {
      assignmentId: cId,
      title: "Revised final step",
      objective: "Revised objective C",
      gate: "auto",
    });
    expect(goodUpdate.status).toBe("accepted");
    expect(host.repo.assignment(cId)?.title).toBe("Revised final step");
    expect(host.repo.assignment(cId)?.gate).toBe("auto");

    // 3. Node A fails once -> declarative retryPolicy automatically launches attempt 2 (retryCount === 1)!
    aSession1.emit({ type: "turn.done", status: "failed", message: "transient model flake" });
    const aSession2 = await adapter.waitForSend(3);
    expect(host.repo.assignment(aId)?.retryCount).toBe(1);
    expect(host.repo.assignment(aId)?.status).toBe("running");

    // 4. Commit a file inside A's derived worktree, finish A -> deliverable auto-captured AND B automatically drains!
    const wtWsId = host.repo.assignment(aId)!.targetWorkspaceId;
    const wtPath = host.repo.workspace(wtWsId)!.path;
    writeFileSync(join(wtPath, "feature-a.txt"), "hello deliverable\nline 2\n");
    git(wtPath, ["add", "feature-a.txt"]);
    git(wtPath, ["commit", "-m", "Add feature A"]);

    aSession2.emit({
      type: "text.delta",
      key: "answer",
      delta: '```ramulus-report\n{"status":"done","summary":"Implemented feature A cleanly"}\n```',
    });
    aSession2.emit({ type: "turn.done", status: "completed", message: null });

    await vi.waitFor(() => {
      const asgnA = host.repo.assignment(aId);
      expect(asgnA?.status).toBe("completed");
      expect(asgnA?.deliverable?.filesChanged).toBeGreaterThanOrEqual(1);
      expect(asgnA?.deliverable?.commitsAhead).toBeGreaterThanOrEqual(1);
      expect(asgnA?.deliverable?.insertions).toBeGreaterThanOrEqual(2);
    });
    // Node B automatically drained from concurrency queue once A completed!
    const bSession = await adapter.waitForSend(4);
    expect(host.repo.assignment(bId)?.status).toBe("running");
    bSession.emit({ type: "text.delta", key: "answer", delta: "Audit B completed with clean results." });
    bSession.emit({ type: "turn.done", status: "completed", message: null });

    // Node C automatically unlocked (since gate was updated to "auto")!
    const cSession = await adapter.waitForSend(5);
    expect(host.repo.assignment(cId)?.status).toBe("running");
    expect(cSession.sent[0]?.text).toContain("Revised objective C");
    cSession.emit({ type: "turn.done", status: "completed", message: null });
    await vi.waitFor(() => expect(host.repo.assignment(cId)?.status).toBe("completed"));

    // 5. Cancel a delegated task with cleanupWorktree=true -> derived worktree removed cleanly
    const delClean = await client.command("agent.delegate", {
      fromAgentId: rootId,
      targetWorkspaceId: workspaceId,
      createWorktree: { sourceWorkspaceId: workspaceId, branch: "feat/cancel-clean", createBranch: true },
      title: "Disposable branch",
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Will be cancelled",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    const cleanAsgnId = delClean.result!.assignmentId!;
    const cleanWsId = delClean.result!.workspaceId!;
    await adapter.waitForSend(6);
    const cancelRes = await client.command("assignment.cancel", {
      assignmentId: cleanAsgnId,
      cascade: false,
      cleanupWorktree: true,
    });
    expect(cancelRes.status).toBe("accepted");
    expect(cancelRes.result?.cleanedWorktrees).toBe("1");
    expect(host.repo.workspace(cleanWsId)).toBeNull();

    // 6. agent.handoff with createWorktree spawns handoff agent in a fresh derived worktree
    const handoffWt = await client.command("agent.handoff", {
      fromAgentId: rootId,
      targetWorkspaceId: workspaceId,
      createWorktree: { sourceWorkspaceId: workspaceId, branch: "feat/handoff-wt", createBranch: true },
      executor: "fake",
      summary: "Continue on isolated branch",
      files: [],
    });
    expect(handoffWt.status).toBe("accepted");
    expect(handoffWt.result?.branch).toBe("feat/handoff-wt");
    const handoffWs = host.repo.workspace(handoffWt.result!.workspaceId!);
    expect(handoffWs?.worktree).toBe(true);
    const handoffSession = await adapter.waitForSend(7);
    handoffSession.emit({ type: "turn.done", status: "completed", message: null });
  });

  it("supports confirm-graph mode with zero-side-effect lazy worktrees, mid-draft node add/rewire, human-only launch guard, and assignment.launchGraph", async () => {
    const { host, app, adapter, client, workspaceId } = await setupHostWithGitRepo();

    // 1. Create coordinator in confirm-graph mode
    const rootRes = await client.command("agent.create", {
      workspaceId,
      executor: "fake",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Coordinate in confirm-graph mode",
      mentions: [],
      graphLaunchMode: "confirm",
    });
    const rootId = rootRes.result!.agentId!;
    expect(host.repo.agent(rootId)?.graphLaunchMode).toBe("confirm");
    const rootSession = await adapter.waitForSend(1);
    rootSession.emit({ type: "turn.done", status: "completed", message: null });

    // 2. Coordinator submits 2-node DAG with inline worktrees via its AgentPrincipal
    const rootToken = host.agentAccess.issueSessionToken(rootId)!;
    const agentClient = createHostClient({
      baseUrl: "http://127.0.0.1:4317",
      agentToken: rootToken,
      fetch: (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return Promise.resolve(app.fetch(req, { incoming: { socket: { remoteAddress: "127.0.0.1" } } }));
      },
    });
    const applyRes = await agentClient.command("assignment.apply", {
      fromAgentId: rootId,
      nodes: [
        {
          key: "a",
          title: "Implement feature A",
          targetWorkspaceId: workspaceId,
          createWorktree: { sourceWorkspaceId: workspaceId, branch: "feat/lazy-a", createBranch: true },
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Write A",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
        {
          key: "b",
          title: "Verify feature A",
          targetWorkspaceId: workspaceId,
          createWorktree: { sourceWorkspaceId: workspaceId, branch: "feat/lazy-b", createBranch: true },
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: ["a"],
          gate: "auto",
          context: {
            objective: "Verify A",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(applyRes.status).toBe("accepted");
    expect(applyRes.result?.awaitingGraphConfirmation).toBe("true");
    const cordId = applyRes.result!.coordinationId!;
    const [aId, bId] = applyRes.result!.assignmentIds!.split(",");
    expect(aId && bId).toBeTruthy();

    // Zero worktrees created on disk and zero child agents spawned while staged!
    expect(host.repo.workspaces().filter((w) => w.worktree)).toHaveLength(0);
    expect(host.repo.assignment(aId!)).toMatchObject({
      status: "pending_gate",
      gate: "human",
      graphConfirmGate: true,
      toAgent: null,
    });
    expect(host.repo.assignment(aId!)?.pendingCreateWorktree?.branch).toBe("feat/lazy-a");
    expect(host.repo.assignment(bId!)).toMatchObject({
      status: "pending_deps",
      toAgent: null,
    });
    expect(host.repo.assignment(bId!)?.pendingCreateWorktree?.branch).toBe("feat/lazy-b");

    // Graph DAG preview surfaces planned branch & confirm gate before any worktree exists
    const dagPreview = host.orchestration.graphDag(cordId);
    const previewNodeA = dagPreview.nodes.find((n) => n.assignmentId === aId);
    expect(previewNodeA).toMatchObject({
      branch: "feat/lazy-a",
      scope: "sibling-worktree",
      graphConfirmGate: true,
      state: "pending_gate",
    });

    // 3. Human adds a new root node C and connects C -> B while still in staged draft: C must stay held!
    const addNodeRes = await client.command("assignment.apply", {
      fromAgentId: rootId,
      coordinationId: cordId,
      nodes: [
        {
          key: "c",
          title: "Prepare schema C",
          targetWorkspaceId: workspaceId,
          executor: "fake",
          model: null,
          effort: null,
          permissionMode: "auto",
          dependsOnKeys: [],
          gate: "auto",
          context: {
            objective: "Prep C",
            background: "",
            decisions: [],
            constraints: [],
            acceptanceCriteria: [],
            refs: [],
          },
          mentions: [],
        },
      ],
    });
    expect(addNodeRes.status).toBe("accepted");
    const cId = addNodeRes.result!.assignmentIds!;
    expect(host.repo.assignment(cId)).toMatchObject({
      status: "pending_gate",
      graphConfirmGate: true,
      toAgent: null,
    });

    // Wire C -> B via assignment.update and edit A's title; verify cycle attempt B -> A is rejected
    const wireRes = await client.command("assignment.update", {
      assignmentId: bId!,
      dependsOn: [aId!, cId],
    });
    expect(wireRes.status).toBe("accepted");
    expect(host.repo.assignment(bId!)?.dependsOn).toEqual([aId!, cId]);

    const cycleRes = await client.command("assignment.update", {
      assignmentId: aId!,
      dependsOn: [bId!],
    });
    expect(cycleRes.status).toBe("rejected");
    expect(cycleRes.error?.code).toBe("dag_cycle_detected");

    // 4. AgentPrincipal cannot bypass human confirmation via assignment.launchGraph (HTTP 403 human_only)
    await expect(agentClient.command("assignment.launchGraph", { coordinationId: cordId })).rejects.toMatchObject({
      status: 403,
      code: "human_only",
    });

    // 5. Human confirms & launches entire graph in 1 command -> A & C launch and feat/lazy-a materializes lazily!
    const launchRes = await client.command("assignment.launchGraph", { coordinationId: cordId });
    expect(launchRes.status).toBe("accepted");
    expect(launchRes.result?.launchedCount).toBe("2");
    expect(host.repo.workspaces().some((w) => w.worktree && w.branch === "feat/lazy-a")).toBe(true);
    expect(host.repo.workspaces().some((w) => w.worktree && w.branch === "feat/lazy-b")).toBe(false);

    const s2 = await adapter.waitForSend(2);
    const s3 = await adapter.waitForSend(3);
    s2.emit({ type: "turn.done", status: "completed", message: null });
    s3.emit({ type: "turn.done", status: "completed", message: null });

    // Once A & C both finish, B lazily materializes feat/lazy-b and runs!
    const s4 = await adapter.waitForSend(4);
    expect(host.repo.workspaces().some((w) => w.worktree && w.branch === "feat/lazy-b")).toBe(true);
    s4.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.assignment(bId!)?.status).toBe("completed");
  });
});
