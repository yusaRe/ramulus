import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, LibraryAdoption, type LibraryHook } from "@ramulus/core";
import { expect, it } from "vitest";
import { executeCommand } from "./application/commands.ts";
import type { HostConfig } from "./config.ts";
import { createHost } from "./host.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

it("commits Library receipts and keeps the exact Workspace adoption when resuming after a restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-library-"));
  const config: HostConfig = {
    home: root,
    dataDir: join(root, "host"),
    personalDir: join(root, "workspace"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Library fixture",
  };
  let adapter = createControlledAdapter("codex");
  let host = createHost(config, { adapters: [adapter], probeOnStart: false });
  const send = (command: Command) => executeCommand(host, command);
  try {
    await host.executors.refresh();
    const workspaceId = host.snapshot().workspaces[0]?.id ?? "";
    const add = {
      type: "library.add",
      commandId: "library-test-create",
      resource: { kind: "instruction", name: "Workspace rules", order: 0, text: "Original instructions" },
    } satisfies Command;
    const receipt = await send(add);
    const entryId = receipt.result?.entryId ?? "";
    expect(receipt.status).toBe("accepted");
    expect(
      await send({
        type: "library.target",
        commandId: "library-test-target",
        entryId,
        target: { workspaceId, executor: "codex" },
        enabled: true,
      }),
    ).toMatchObject({ status: "accepted" });
    const added = await send({
      type: "agent.create",
      commandId: "library-test-agent",
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Start",
      mentions: [],
    });
    expect(added.status).toBe("accepted");
    const agentId = added.result?.agentId ?? "";
    const session = await adapter.waitForSend(1);
    expect(session.options.library?.guidanceScenario).toBe("default");
    expect(session.options.library?.instructions).toContain("## Ramulus Environment");
    expect(session.options.library?.instructions).toContain("Original instructions");
    expect(session.options.library?.skills.every((s) => s.source === "builtin")).toBe(true);
    expect(session.options.library?.skills.some((s) => s.name === "ramulus-core")).toBe(true);
    expect(session.options.library?.servers).toEqual([]);
    session.emit({ type: "turn.done", status: "completed", message: null });
    const change = await send({
      type: "library.update",
      commandId: "library-test-update",
      entryId,
      revision: 2,
      resource: { ...add.resource, text: "New instructions" },
    });
    expect(change.status).toBe("accepted");
    await host.close();

    adapter = createControlledAdapter("codex");
    host = createHost(config, { adapters: [adapter], probeOnStart: false });
    await host.executors.refresh();
    expect(await send(add)).toEqual(receipt);
    expect(host.snapshot().library).toMatchObject([{ id: entryId, resource: { text: "New instructions" } }]);
    expect(
      await send({
        type: "agent.send",
        commandId: "library-test-resume",
        agentId,
        text: "Continue",
        mode: "queue",
        mentions: [],
      }),
    ).toMatchObject({ status: "accepted" });
    const resumed = await adapter.waitForSend(1);
    expect(resumed.resumedFrom).toEqual(session.nativeRef());
    expect(resumed.options.library).toEqual(session.options.library);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("authorizes an exact Hook for one Workspace and refreshes a native session after revocation", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-hooks-"));
  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      home: root,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Hooks fixture",
    },
    { adapters: [adapter], probeOnStart: false },
  );
  const send = (command: Command) => executeCommand(host, command);
  const hook = {
    kind: "hook",
    name: "Hook fixture",
    event: "before-tool",
    command: "printf original",
    matcher: "Shell",
    timeout: 5,
  } satisfies LibraryHook;
  const edited = { ...hook, command: "printf updated" };
  try {
    await host.executors.refresh();
    const workspaceId = host.snapshot().workspaces[0]?.id ?? "";
    const otherPath = join(root, "other");
    mkdirSync(otherPath);
    const other = await send({
      type: "workspace.add",
      commandId: "hooks-workspace",
      projectId: null,
      path: otherPath,
      name: "Other",
    });
    expect(other.status).toBe("accepted");
    const otherId = other.result?.workspaceId ?? "";
    const added = await send({ type: "library.add", commandId: "hooks-create", resource: hook });
    expect(added.status).toBe("accepted");
    const entryId = added.result?.entryId ?? "";
    const target = { workspaceId, executor: "codex" } as const;
    const toggle = { type: "library.target", entryId, target, enabled: true } as const;
    const create = (id: string, ws: string) =>
      send({
        type: "agent.create",
        commandId: id,
        workspaceId: ws,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Start",
        mentions: [],
      });
    const edit = { type: "library.update", entryId } as const;
    const finish = async (session: Awaited<ReturnType<typeof adapter.waitForSend>>, agentId: string) => {
      session.emit({ type: "turn.done", status: "completed", message: null });
      await expect.poll(() => host.runtime.isActive(agentId)).toBe(false);
    };
    const prompt = (commandId: string, agentId: string) =>
      send({ type: "agent.send", commandId, agentId, text: "Continue", mode: "queue", mentions: [] });

    expect(host.snapshot().library[0]?.targets).toEqual([]);
    expect((await send({ ...toggle, commandId: "hooks-unreviewed" })).error?.code).toBe("library_changed");
    expect(
      (
        await send({
          ...toggle,
          commandId: "hooks-unsupported",
          revision: 1,
          target: { ...target, executor: "pi" },
        })
      ).error?.code,
    ).toBe("unsupported");

    expect((await send({ ...toggle, commandId: "hooks-confirm", revision: 1 })).status).toBe("accepted");
    const first = await create("hooks-agent-one", workspaceId);
    const agentId = first.result?.agentId ?? "";
    const active = await adapter.waitForSend(1);
    expect(active.options.library?.hooks).toEqual([{ id: entryId, hook }]);
    await finish(active, agentId);

    const isolated = await create("hooks-agent-other", otherId);
    expect(isolated.status).toBe("accepted");
    const unrelated = await adapter.waitForSend(2);
    expect(unrelated.options.library?.hooks).toEqual([]);
    expect(unrelated.options.library?.guidanceScenario).toBe("default");
    await finish(unrelated, isolated.result?.agentId ?? "");

    expect(
      (
        await send({
          ...edit,
          commandId: "hooks-rename",
          revision: 2,
          resource: { ...hook, name: "New name" },
        })
      ).status,
    ).toBe("accepted");
    expect(host.snapshot().library[0]?.targets).toEqual([target]);
    expect((await prompt("hooks-rename-continue", agentId)).status).toBe("accepted");
    await adapter.waitForSend(1, 2);
    await finish(active, agentId);

    expect((await send({ ...edit, commandId: "hooks-edit", revision: 3, resource: edited })).status).toBe("accepted");
    expect(host.snapshot().library[0]?.targets).toEqual([]);
    expect((await send({ ...toggle, commandId: "hooks-stale", revision: 3 })).error?.code).toBe("library_changed");
    expect(
      (await send({ ...toggle, commandId: "hooks-mixed-pin", revision: 4, target: { ...target, pinnedRevision: 1 } }))
        .error?.code,
    ).toBe("library_changed");
    expect((await send({ ...toggle, commandId: "hooks-new-confirm", revision: 4 })).status).toBe("accepted");
    expect((await prompt("hooks-resume", agentId)).status).toBe("accepted");
    const resumed = await adapter.waitForSend(3);
    expect(active.closed).toBe(true);
    expect(resumed.resumedFrom).toEqual(active.nativeRef());
    expect(resumed.options.library?.hooks).toEqual([]);
    await finish(resumed, agentId);

    const future = await create("hooks-agent-new", workspaceId);
    const futureId = future.result?.agentId ?? "";
    const restarted = await adapter.waitForSend(4);
    expect(restarted.options.library?.hooks).toEqual([{ id: entryId, hook: edited }]);
    await finish(restarted, futureId);

    expect((await send({ ...toggle, commandId: "hooks-revoke", enabled: false })).status).toBe("accepted");
    expect((await prompt("hooks-revoked-resume", futureId)).status).toBe("accepted");
    const revoked = await adapter.waitForSend(5);
    expect(revoked.resumedFrom).toEqual(restarted.nativeRef());
    expect(revoked.options.library?.hooks).toEqual([]);
    expect(LibraryAdoption.parse({ instructions: "", skills: [], servers: [] }).hooks).toEqual([]);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("supports global targets, workspace disable overrides, pinned revisions, pause, instruction sets, and custom Library Profile/Suite resolution", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-library-p0-"));
  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      home: root,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Library P0 fixture",
    },
    { adapters: [adapter], probeOnStart: false },
  );
  const send = (command: Command) => executeCommand(host, command);
  try {
    await host.executors.refresh();
    const ws1 = host.snapshot().workspaces[0]?.id ?? "";
    const ws2Dir = join(root, "ws2");
    mkdirSync(ws2Dir);
    const ws2Added = await send({
      type: "workspace.add",
      commandId: "p0-ws2",
      projectId: null,
      path: ws2Dir,
      name: "Second",
    });
    const ws2 = ws2Added.result?.workspaceId ?? "";

    // 1. Add a global instruction with executor addendum and enable globally
    const instrAdded = await send({
      type: "library.add",
      commandId: "p0-instr-add",
      note: "Global rule",
      resource: {
        kind: "instruction",
        name: "Base rule",
        order: 0,
        text: "Rev 1 global",
        executorAddenda: { codex: "Codex extra" },
      },
    });
    const instrId = instrAdded.result?.entryId ?? "";
    expect(
      (
        await send({
          type: "library.target",
          commandId: "p0-instr-global",
          entryId: instrId,
          target: { workspaceId: null, executor: "codex", pinnedRevision: 1 },
          enabled: true,
        })
      ).status,
    ).toBe("accepted");

    // Update to rev 2; global target pinned to rev 1 should still adopt rev 1!
    expect(
      (
        await send({
          type: "library.update",
          commandId: "p0-instr-upd",
          entryId: instrId,
          revision: 2,
          resource: { kind: "instruction", name: "Base rule", order: 0, text: "Rev 2 global" },
        })
      ).status,
    ).toBe("accepted");

    // Disable it specifically in ws2 (override)
    expect(
      (
        await send({
          type: "library.target",
          commandId: "p0-instr-ws2-off",
          entryId: instrId,
          target: { workspaceId: ws2, executor: "codex" },
          enabled: false,
        })
      ).status,
    ).toBe("accepted");

    // ws1 inherits global pinned rev 1; ws2 has workspace disable override
    const p1 = host.libraryCatalog.previewEffective(ws1, "codex");
    expect(p1.instructions).toContain("Rev 1 global");
    expect(p1.instructions).toContain("Codex extra");
    const p2 = host.libraryCatalog.previewEffective(ws2, "codex");
    expect(p2.instructions).toBe("");

    // Pause entry globally -> ws1 also becomes inactive while targets stay intact
    expect(
      (await send({ type: "library.setDisabled", commandId: "p0-pause", entryId: instrId, disabled: true })).status,
    ).toBe("accepted");
    expect(host.libraryCatalog.previewEffective(ws1, "codex").instructions).toBe("");
    expect(
      (await send({ type: "library.setDisabled", commandId: "p0-resume", entryId: instrId, disabled: false })).status,
    ).toBe("accepted");
    expect(host.libraryCatalog.previewEffective(ws1, "codex").instructions).toContain("Rev 1 global");

    // 2. Custom Library Skill + Profile with optionalLibrarySkills & model/grantPreset
    await send({
      type: "library.add",
      commandId: "p0-skill-add",
      resource: { kind: "skill", name: "custom-lint", description: "Custom lint", text: "# Custom Lint\nRun checks." },
    });
    await send({
      type: "library.add",
      commandId: "p0-profile-add",
      resource: {
        kind: "profile",
        name: "qa-lead",
        description: "QA coordinator",
        text: "# QA Lead\nVerify everything.",
        access: "workspace",
        model: "gpt-6-luna",
        effort: "high",
        optionalLibrarySkills: ["custom-lint"],
      },
    });
    expect(host.libraryCatalog.getProfile("qa-lead")?.access).toBe("workspace");
    expect(host.libraryCatalog.getProfile("qa-lead")?.model).toBe("gpt-6-luna");

    // Creating an agent with the custom Library Profile inherits its grantPreset, model, effort, and optionalLibrarySkills
    const created = await send({
      type: "agent.create",
      commandId: "p0-agent-create",
      workspaceId: ws1,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      profile: "qa-lead",
      text: "Check quality",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const agent = host.repo.agent(agentId);
    expect(agent?.model).toBe("gpt-6-luna");
    expect(agent?.effort).toBe("high");
    const principal = host.agentAccess.principalForAgent(agentId)!;
    expect(host.agentAccess.canMutateWorkspace(principal)).toBe(true);
    const adoption = host.repo.libraryAdoption(agentId);
    expect(adoption?.skills.some((s) => s.name === "custom-lint")).toBe(true);
    expect(adoption?.instructions).toContain("Rev 1 global");

    const session = await adapter.waitForSend(1);
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agentId)).toBe(false);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
