import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ActorContext,
  BrowserSession,
  Command,
  type ComputerSession,
  type HostEvent,
  Routes,
  SettingsRoutes,
  type Snapshot,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

const loopback = { incoming: { socket: { remoteAddress: "127.0.0.1" } } };

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-project-scope-"));
  const home = join(root, "home");
  const ws1Dir = join(root, "ws-alpha");
  const ws2Dir = join(root, "ws-beta");
  const ws3Dir = join(root, "ws-gamma");
  const ws4Dir = join(root, "ws-delta");
  for (const d of [ws1Dir, ws2Dir, ws3Dir, ws4Dir]) mkdirSync(d, { recursive: true });

  const codex = createControlledAdapter("codex");
  const host = createHost(
    {
      host: "127.0.0.1",
      port: 0,
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      hostName: "Scope Test Host",
      webDist: null,
    },
    { adapters: [codex], probeOnStart: false },
  );
  await host.executors.refresh();
  const app = createApp(host);
  cleanups.push(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });

  const opSend = (input: z.input<typeof Command>) => executeCommand(host, Command.parse(input));
  const opHeaders = { authorization: `Bearer ${host.token}`, "content-type": "application/json" };
  const req = (path: string, init?: RequestInit) =>
    Promise.resolve(app.fetch(new Request(`http://127.0.0.1:4317${path}`, init), loopback));

  const add1 = await opSend({
    type: "workspace.add",
    commandId: "ps-init-ws1",
    projectId: null,
    path: ws1Dir,
    name: "alpha",
  });
  expect(add1.status).toBe("accepted");
  const project1Id = add1.result!.projectId!;
  const ws1Id = add1.result!.workspaceId!;

  const created = await opSend({
    type: "agent.create",
    commandId: "ps-init-agent",
    workspaceId: ws1Id,
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "auto",
    parentId: null,
    text: "Coordinate across projects",
    mentions: [],
  });
  expect(created.status).toBe("accepted");
  const agentId = created.result!.agentId!;
  await codex.waitForSend(1);
  const agentToken = host.agentAccess.issueSessionToken(agentId)!;
  const agentHeaders = { authorization: `Ramulus-Agent ${agentToken}`, "content-type": "application/json" };

  const personalProject = host.repo.projects().find((p) => p.personal)!;
  const personalWs = host.repo.workspaces().find((w) => w.projectId === personalProject.id)!;

  const setScope = async (scope: "all_projects" | "current_project") => {
    const cur = host.repo.permissionSettings();
    const res = await req(Routes.hostPermissionSettings, {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({
        revision: cur.revision,
        prefs: { ...cur.prefs, agentProjectScope: scope },
      }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };

  const agentCmd = async (input: z.input<typeof Command>) => {
    const res = await req(Routes.commands, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify(Command.parse(input)),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  return {
    root,
    host,
    app,
    codex,
    req,
    opSend,
    opHeaders,
    agentId,
    agentHeaders,
    agentCmd,
    project1Id,
    ws1Id,
    ws2Dir,
    ws3Dir,
    ws4Dir,
    personalProject,
    personalWs,
    setScope,
  };
}

describe("Agent & Companion project scope convergence (Option B)", () => {
  it("allows non-destructive project management, empty project visibility, and cross-project spawning under all_projects while keeping project.delete and Personal protected", async () => {
    const {
      host,
      req,
      opSend,
      agentId,
      agentHeaders,
      agentCmd,
      project1Id,
      ws1Id,
      ws2Dir,
      ws3Dir,
      personalProject,
      personalWs,
    } = await boot();

    // 1. Default context reports all_projects
    const ctxRes = await req(Routes.context, { headers: agentHeaders });
    expect(ctxRes.status).toBe(200);
    const ctx = (await ctxRes.json()) as ActorContext;
    expect(ctx.scope.projectScope).toBe("all_projects");
    expect(ctx.scope.allowedProjectIds).toContain(project1Id);
    expect(ctx.scope.allowedProjectIds).not.toContain(personalProject.id);

    // 2. Agent creates an EMPTY project -> immediately visible in snapshot, context, worktree discovery, and SSE filter
    const createProj = await agentCmd({
      type: "project.create",
      commandId: "ps-proj-create-1",
      name: "Beta Project",
    });
    expect(createProj.status).toBe(200);
    const project2Id = (createProj.body.result as { projectId: string }).projectId;
    expect(project2Id).toBeTruthy();

    const snap = (await (await req(Routes.snapshot, { headers: agentHeaders })).json()) as Snapshot;
    expect(snap.projects.some((p) => p.id === project2Id)).toBe(true);
    expect(snap.projects.some((p) => p.id === personalProject.id)).toBe(false);

    const ctxAfter = (await (await req(Routes.context, { headers: agentHeaders })).json()) as ActorContext;
    expect(ctxAfter.scope.allowedProjectIds).toContain(project2Id);

    const disc = (await (
      await req(`${Routes.worktreeDiscovery}?projectId=${encodeURIComponent(project2Id)}`, { headers: agentHeaders })
    ).json()) as { projects: Array<{ projectId: string }> };
    expect(disc.projects.map((p) => p.projectId)).toEqual([project2Id]);

    const principal = host.agentAccess.principalForAgent(agentId)!;
    const proj2 = host.repo.project(project2Id)!;
    expect(host.agentAccess.visibleEvent(principal, { seq: 1, type: "project.upserted", project: proj2 })).toBe(true);
    expect(
      host.agentAccess.visibleEvent(principal, { seq: 2, type: "project.upserted", project: personalProject }),
    ).toBe(false);

    // 3. Rename & setGroupKey on project2
    expect(
      (
        await agentCmd({
          type: "project.rename",
          commandId: "ps-proj-rename-1",
          projectId: project2Id,
          name: "Beta Renamed",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await agentCmd({
          type: "project.setGroupKey",
          commandId: "ps-proj-group-1",
          projectId: project2Id,
          groupKey: "grp-beta",
        })
      ).status,
    ).toBe(200);
    expect(host.repo.project(project2Id)?.name).toBe("Beta Renamed");
    expect(host.repo.project(project2Id)?.groupKey).toBe("grp-beta");

    // 4. Register ws2 into project2, and ws3 with projectId: null (creates project3 implicitly and stays visible)
    const add2 = await agentCmd({
      type: "workspace.add",
      commandId: "ps-ws-add-2",
      projectId: project2Id,
      path: ws2Dir,
      name: "beta",
    });
    expect(add2.status).toBe(200);
    const ws2Id = (add2.body.result as { workspaceId: string }).workspaceId;

    const add3 = await agentCmd({
      type: "workspace.add",
      commandId: "ps-ws-add-3",
      projectId: null,
      path: ws3Dir,
      name: "gamma",
    });
    expect(add3.status).toBe(200);
    const project3Id = (add3.body.result as { projectId: string }).projectId;
    expect(host.agentAccess.projectVisible(principal, project3Id)).toBe(true);

    // Move ws3 into project2
    const ws3Id = (add3.body.result as { workspaceId: string }).workspaceId;
    expect(
      (
        await agentCmd({
          type: "workspace.move",
          commandId: "ps-ws-move-3",
          workspaceId: ws3Id,
          projectId: project2Id,
        })
      ).status,
    ).toBe(200);
    expect(host.repo.workspace(ws3Id)?.projectId).toBe(project2Id);

    // 5. Cross-project agent.create with parentId: null attenuates permissionMode & increments depth
    const spawned = await agentCmd({
      type: "agent.create",
      commandId: "ps-agent-cross-1",
      workspaceId: ws2Id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "full", // caller is auto -> must cap to auto
      parentId: null,
      text: "Run in beta",
      mentions: [],
    });
    expect(spawned.status).toBe(200);
    const childId = (spawned.body.result as { agentId: string }).agentId;
    const childPrincipal = host.agentAccess.principalForAgent(childId)!;
    expect(childPrincipal.depth).toBe(principal.depth + 1);
    expect(childPrincipal.permissionMode).toBe("auto");
    expect(childPrincipal.parentAgentId).toBe(agentId);

    // Cross-project agent.create with explicit parentId returns clear actionable error
    const badParent = await agentCmd({
      type: "agent.create",
      commandId: "ps-agent-cross-bad-parent",
      workspaceId: ws2Id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: agentId,
      text: "Bad parent",
      mentions: [],
    });
    expect(badParent.status).toBe(200);
    expect(badParent.body.status).toBe("rejected");
    expect((badParent.body.error as { message: string }).message).toMatch(/omit parentId|agent\.delegate/i);

    // Cross-project agent.delegate & agent.handoff & workspace locate
    const delegated = await agentCmd({
      type: "agent.delegate",
      commandId: "ps-agent-delegate-1",
      targetWorkspaceId: ws2Id,
      title: "Cross-project check",
      permissionMode: "auto",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Inspect",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      mentions: [],
    });
    expect(delegated.status).toBe(200);
    expect(delegated.body.status).toBe("accepted");

    const handoff = await agentCmd({
      type: "agent.handoff",
      commandId: "ps-agent-handoff-1",
      fromAgentId: agentId,
      targetWorkspaceId: ws2Id,
      summary: "Take over beta",
      files: [],
    });
    expect(handoff.status).toBe(200);
    expect(handoff.body.status).toBe("accepted");

    const located = await req(`${Routes.workspaceLocate}?path=${encodeURIComponent(ws2Dir)}`, {
      headers: agentHeaders,
    });
    expect(located.status).toBe(200);

    // 6. Hard redlines: project.delete, Personal mutations, and Personal targeting remain 403
    const delProj = await agentCmd({
      type: "project.delete",
      commandId: "ps-proj-del-1",
      projectId: project2Id,
      removeWorktrees: false,
    });
    expect(delProj.status).toBe(403);
    expect((delProj.body.error as { code: string }).code).toBe("human_only");

    const renamePersonal = await agentCmd({
      type: "project.rename",
      commandId: "ps-personal-rename",
      projectId: personalProject.id,
      name: "Hijacked",
    });
    expect(renamePersonal.status).toBe(403);
    expect((renamePersonal.body.error as { code: string }).code).toBe("human_only");

    const spawnPersonal = await agentCmd({
      type: "agent.create",
      commandId: "ps-personal-spawn",
      workspaceId: personalWs.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Should fail",
      mentions: [],
    });
    expect(spawnPersonal.status).toBe(403);
    expect((spawnPersonal.body.error as { code: string }).code).toBe("agent_scope_forbidden");

    const moveToPersonal = await agentCmd({
      type: "workspace.move",
      commandId: "ps-move-personal",
      workspaceId: ws3Id,
      projectId: personalProject.id,
    });
    expect(moveToPersonal.status).toBe(403);
    expect((moveToPersonal.body.error as { code: string }).code).toBe("agent_scope_forbidden");

    // 7. Read-only agent cannot create or rename projects
    const roRes = await opSend({
      type: "agent.create",
      commandId: "ps-ro-agent",
      workspaceId: ws1Id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "read-only",
      parentId: null,
      text: "Audit only",
      mentions: [],
    });
    const roToken = host.agentAccess.issueSessionToken(roRes.result!.agentId!)!;
    const roCreate = await req(Routes.commands, {
      method: "POST",
      headers: { authorization: `Ramulus-Agent ${roToken}`, "content-type": "application/json" },
      body: JSON.stringify(Command.parse({ type: "project.create", commandId: "ps-ro-proj", name: "No" })),
    });
    expect(roCreate.status).toBe(403);
    expect(((await roCreate.json()) as { error: { code: string } }).error.code).toBe("agent_scope_forbidden");

    // 8. Domain-fenced Spec agent (allowCodeWrite: false) cannot see or mutate other projects
    const fencedRes = await opSend({
      type: "agent.create",
      commandId: "ps-fenced-agent",
      workspaceId: ws1Id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Draft spec",
      mentions: [],
    });
    const fencedId = fencedRes.result!.agentId!;
    const fencedAgent = host.repo.agent(fencedId)!;
    host.repo.write(() =>
      host.repo.saveAgent({ ...fencedAgent, scopeFence: { kind: "spec", specId: "sp-test", allowCodeWrite: false } }),
    );
    const fencedPrincipal = host.agentAccess.principalForAgent(fencedId)!;
    for (const [method, route] of [
      ["POST", SettingsRoutes.query],
      ["GET", Routes.launchResolution],
      ["GET", Routes.libraryResolution],
      ["GET", Routes.agentConfig(fencedId)],
    ] as const) {
      expect(host.agentAccess.allowsRoute(fencedPrincipal, method, route)).toBe(false);
    }
    for (const command of [
      {
        type: "settings.apply",
        query: {
          action: "set",
          items: [{ key: "appearance.mode", value: "dark" }],
          target: "current",
          version: "test",
        },
      },
      { type: "agent.configure", agentId: fencedId, model: null, effort: null, permissionMode: "auto" },
      { type: "agent.switchExecutor", agentId: fencedId, executor: "claude" },
    ])
      expect(
        host.agentAccess.checkCommand(fencedPrincipal, Command.parse({ ...command, commandId: "fenced-settings" }))
          ?.code,
      ).toBe("agent_scope_forbidden");
    expect(host.agentAccess.projectVisible(fencedPrincipal, project2Id)).toBe(false);
    expect(host.agentAccess.workspaceVisible(fencedPrincipal, ws2Id)).toBe(false);
    expect(
      host.agentAccess.checkCommand(
        fencedPrincipal,
        Command.parse({ type: "project.create", commandId: "ps-fenced-proj", name: "No" }),
      )?.code,
    ).toBe("agent_scope_forbidden");
  });

  it("enforces current_project isolation coherently on live switch, updates Computer visibility, and preserves legacy PUT payloads", async () => {
    const {
      host,
      req,
      opSend,
      opHeaders,
      agentId,
      agentHeaders,
      agentCmd,
      project1Id,
      ws1Id,
      ws2Dir,
      ws3Dir,
      ws4Dir,
      personalWs,
      setScope,
    } = await boot();

    const add2 = await opSend({
      type: "workspace.add",
      commandId: "ps-cur-ws2",
      projectId: null,
      path: ws2Dir,
      name: "foreign",
    });
    const project2Id = add2.result!.projectId!;
    const ws2Id = add2.result!.workspaceId!;

    // Seed Computer & Browser sessions in foreign project2 and Personal
    const now = Date.now();
    const makeSession = (id: string, workspaceId: string): ComputerSession => ({
      id,
      workspaceId,
      agentId: null,
      targetId: `window:${id}`,
      target: {
        id: `window:${id}`,
        kind: "window",
        label: id,
        detail: null,
        appName: "TestApp",
        pid: 1234,
        windowId: 100,
        displayId: null,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        spaceId: null,
        onCurrentSpace: true,
        backgroundCapable: true,
        geometryEpoch: 1,
      },
      state: "observing",
      controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
      transport: "none",
      qualityPreset: "auto",
      recordingPath: null,
      handoff: null,
      createdAt: now,
      updatedAt: now,
    });
    const makeBrowser = (id: string, workspaceId: string): BrowserSession =>
      BrowserSession.parse({ id, workspaceId, agentId: null, createdAt: now, updatedAt: now, lastActivityAt: now });
    host.repo.write(() => {
      host.repo.saveComputerSession(makeSession("cs-foreign", ws2Id));
      host.repo.saveComputerSession(makeSession("cs-personal", personalWs.id));
      host.repo.saveBrowserSession(makeBrowser("br-foreign", ws2Id));
      host.repo.saveBrowserSession(makeBrowser("br-personal", personalWs.id));
    });

    const principal = host.agentAccess.principalForAgent(agentId)!;
    const actor = { kind: "agent" as const, actorId: `agent:${agentId}`, agentPrincipal: principal };

    // Under all_projects, foreign non-personal sessions are visible; Personal sessions are never visible
    expect(host.computer.getSession("cs-foreign", actor).id).toBe("cs-foreign");
    expect(() => host.computer.getSession("cs-personal", actor)).toThrow(/outside Agent scope/i);
    expect(host.browser.getSession("br-foreign", actor).id).toBe("br-foreign");
    expect(() => host.browser.getSession("br-personal", actor)).toThrow(/outside Agent scope/i);

    // Switch live to current_project
    await setScope("current_project");
    expect(host.agentAccess.getProjectScope()).toBe("current_project");
    expect(() => host.computer.getSession("cs-foreign", actor)).toThrow(/outside Agent scope/i);
    expect(() => host.browser.getSession("br-foreign", actor)).toThrow(/outside Agent scope/i);

    const ctx = (await (await req(Routes.context, { headers: agentHeaders })).json()) as ActorContext;
    expect(ctx.scope.projectScope).toBe("current_project");
    expect(ctx.scope.allowedProjectIds).toEqual([project1Id]);

    const snap = (await (await req(Routes.snapshot, { headers: agentHeaders })).json()) as Snapshot;
    expect(snap.projects.map((p) => p.id)).toEqual([project1Id]);
    expect(
      host.agentAccess.visibleEvent(principal, {
        seq: 10,
        type: "project.upserted",
        project: host.repo.project(project2Id)!,
      } as HostEvent),
    ).toBe(false);

    // Can still rename own project1 and register ws3 into own project1
    expect(
      (
        await agentCmd({
          type: "project.rename",
          commandId: "ps-cur-own-rename",
          projectId: project1Id,
          name: "Alpha Updated",
        })
      ).status,
    ).toBe(200);
    const addOwn = await agentCmd({
      type: "workspace.add",
      commandId: "ps-cur-own-ws3",
      projectId: project1Id,
      path: ws3Dir,
      name: "alpha-2",
    });
    expect(addOwn.status).toBe(200);
    const ws3Id = (addOwn.body.result as { workspaceId: string }).workspaceId;

    // Blocked: project.create, workspace.add with projectId: null or foreign, workspace.move to foreign,
    // project.rename on foreign or nonexistent ID, and cross-project agent.create
    const blockedCases = await Promise.all([
      agentCmd({ type: "project.create", commandId: "ps-cur-deny-create", name: "No" }),
      agentCmd({ type: "workspace.add", commandId: "ps-cur-deny-ws-null", projectId: null, path: ws4Dir, name: "d" }),
      agentCmd({
        type: "workspace.add",
        commandId: "ps-cur-deny-ws-foreign",
        projectId: project2Id,
        path: ws4Dir,
        name: "d",
      }),
      agentCmd({
        type: "workspace.move",
        commandId: "ps-cur-deny-move",
        workspaceId: ws3Id,
        projectId: project2Id,
      }),
      agentCmd({
        type: "project.rename",
        commandId: "ps-cur-deny-rename-foreign",
        projectId: project2Id,
        name: "No",
      }),
      agentCmd({
        type: "project.rename",
        commandId: "ps-cur-deny-rename-missing",
        projectId: "p-does-not-exist",
        name: "No",
      }),
      agentCmd({
        type: "agent.create",
        commandId: "ps-cur-deny-spawn",
        workspaceId: ws2Id,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: null,
        text: "No",
        mentions: [],
      }),
    ]);
    for (const res of blockedCases) {
      expect(res.status, JSON.stringify(res.body)).toBe(403);
      expect((res.body.error as { code: string }).code).toBe("agent_scope_forbidden");
    }
    expect((blockedCases[6]!.body.error as { message: string }).message).toMatch(/current project/i);

    // Mixed-version PUT omitting agentProjectScope preserves stored "current_project"
    const before = host.repo.permissionSettings();
    const { agentProjectScope: _omitted, ...legacyPrefs } = before.prefs;
    const legacyPut = await req(Routes.hostPermissionSettings, {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({
        revision: before.revision,
        prefs: { ...legacyPrefs, defaultMode: "auto" },
      }),
    });
    expect(legacyPut.status).toBe(200);
    expect(host.repo.permissionSettings().prefs.agentProjectScope).toBe("current_project");
    expect(host.repo.permissionSettings().prefs.defaultMode).toBe("auto");

    // Presets update agentProjectScope atomically
    const smoothPut = await req(Routes.hostPermissionSettings, {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({
        revision: host.repo.permissionSettings().revision,
        prefs: host.repo.permissionSettings().prefs,
        preset: "smooth",
      }),
    });
    expect(smoothPut.status).toBe(200);
    expect(host.repo.permissionSettings().prefs.agentProjectScope).toBe("all_projects");
    expect(host.agentAccess.getProjectScope()).toBe("all_projects");

    const safePut = await req(Routes.hostPermissionSettings, {
      method: "PUT",
      headers: opHeaders,
      body: JSON.stringify({
        revision: host.repo.permissionSettings().revision,
        prefs: host.repo.permissionSettings().prefs,
        preset: "safe",
      }),
    });
    expect(safePut.status).toBe(200);
    expect(host.repo.permissionSettings().prefs.agentProjectScope).toBe("current_project");
    expect(host.agentAccess.getProjectScope()).toBe("current_project");

    // Legacy host_kv row without agentProjectScope parses cleanly to "all_projects" and keeps revision
    const legacyRow = { revision: 7, prefs: { ...legacyPrefs, defaultMode: "full" } };
    host.repo.db
      .stmt<[string, string, number]>("INSERT OR REPLACE INTO host_kv (key, value, updated_at) VALUES (?, ?, ?)")
      .run("host.permission_settings", JSON.stringify(legacyRow), Date.now());
    const restored = host.repo.permissionSettings();
    expect(restored.revision).toBe(7);
    expect(restored.prefs.defaultMode).toBe("full");
    expect(restored.prefs.agentProjectScope).toBe("all_projects");

    // Silence unused var warning for ws1Id
    expect(ws1Id).toBeTruthy();
  });

  it("aligns Companion Main project & workspace command guards with defaultWorkspacePolicy and workspaceGrants", async () => {
    const { host, project1Id, ws1Id, ws2Dir, personalProject } = await boot();
    host.companion.defaults.update({ permissionMode: "ask", defaultWorkspacePolicy: "readonly_all" });
    const { principal: roDefaultPrincipal } = host.agentAccess.issueCompanionToken({
      companionId: "comp-1",
      turnId: "turn-1",
      role: "main",
      workspaceGrants: [],
    });

    expect(host.agentAccess.allowsCompanionRoute(roDefaultPrincipal, "POST", SettingsRoutes.query)).toBe(false);
    expect(host.agentAccess.allowsCompanionRoute(roDefaultPrincipal, "GET", SettingsRoutes.list)).toBe(false);
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({
          type: "settings.apply",
          commandId: "companion-settings",
          query: {
            target: "current",
            action: "set",
            version: "old",
            items: [{ key: "appearance.mode", value: "dark" }],
          },
        }),
      ),
    ).not.toBeNull();

    // Under default readonly_all, project.create / rename / workspace.add are denied
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({ type: "project.create", commandId: "c-comp-p-1", name: "New" }),
      )?.code,
    ).toBe("companion_workspace_forbidden");
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({ type: "project.rename", commandId: "c-comp-p-2", projectId: project1Id, name: "New" }),
      )?.code,
    ).toBe("companion_workspace_forbidden");

    // Explicit project grant allows rename and workspace.add on that project, still blocks project.create and Personal
    const { principal: grantedPrincipal } = host.agentAccess.issueCompanionToken({
      companionId: "comp-1",
      turnId: "turn-2",
      role: "main",
      workspaceGrants: [{ scopeKind: "project", scopeId: project1Id, access: "workspace" }],
    });
    expect(
      host.agentAccess.checkCompanionCommand(
        grantedPrincipal,
        Command.parse({ type: "project.rename", commandId: "c-comp-p-3", projectId: project1Id, name: "Renamed" }),
      ),
    ).toBeNull();
    expect(
      host.agentAccess.checkCompanionCommand(
        grantedPrincipal,
        Command.parse({
          type: "workspace.add",
          commandId: "c-comp-w-1",
          projectId: project1Id,
          path: ws2Dir,
          name: "beta",
        }),
      ),
    ).toBeNull();
    expect(
      host.agentAccess.checkCompanionCommand(
        grantedPrincipal,
        Command.parse({ type: "project.create", commandId: "c-comp-p-4", name: "New" }),
      )?.code,
    ).toBe("companion_workspace_forbidden");
    expect(
      host.agentAccess.checkCompanionCommand(
        grantedPrincipal,
        Command.parse({ type: "project.rename", commandId: "c-comp-p-5", projectId: personalProject.id, name: "No" }),
      )?.code,
    ).toBe("companion_scope_forbidden");

    // Under all_workspaces, writable Companion Main can create projects & register workspaces; project.delete and untrusted turns stay blocked
    host.companion.defaults.update({ defaultWorkspacePolicy: "all_workspaces" });
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({ type: "project.create", commandId: "c-comp-p-6", name: "Companion Project" }),
      ),
    ).toBeNull();
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({ type: "workspace.add", commandId: "c-comp-w-2", projectId: null, path: ws2Dir, name: "beta" }),
      ),
    ).toBeNull();
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({ type: "workspace.rename", commandId: "c-comp-w-3", workspaceId: ws1Id, name: "alpha-c" }),
      ),
    ).toBeNull();
    expect(
      host.agentAccess.checkCompanionCommand(
        roDefaultPrincipal,
        Command.parse({
          type: "project.delete",
          commandId: "c-comp-p-7",
          projectId: project1Id,
          removeWorktrees: false,
        }),
      )?.code,
    ).toBe("companion_scope_forbidden");

    const { principal: untrustedPrincipal } = host.agentAccess.issueCompanionToken({
      companionId: "comp-1",
      turnId: "turn-3",
      role: "main",
      untrustedSource: true,
    });
    expect(
      host.agentAccess.checkCompanionCommand(
        untrustedPrincipal,
        Command.parse({ type: "project.create", commandId: "c-comp-p-8", name: "No" }),
      )?.code,
    ).toBe("companion_scope_forbidden");

    // Empty newly-created project appears in scopeSnapshotForCompanion and visibleEventForCompanion
    const emptyRes = await executeCommand(
      host,
      Command.parse({ type: "project.create", commandId: "c-p-empty", name: "Empty Companion" }),
    );
    const emptyId = emptyRes.result!.projectId!;
    const compSnap = host.agentAccess.scopeSnapshotForCompanion(roDefaultPrincipal, host.snapshot());
    expect(compSnap.projects.some((p) => p.id === emptyId)).toBe(true);
    expect(
      host.agentAccess.visibleEventForCompanion(roDefaultPrincipal, {
        seq: 99,
        type: "project.upserted",
        project: host.repo.project(emptyId)!,
      }),
    ).toBe(true);
  });
});
