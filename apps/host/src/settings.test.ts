import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createHostClient, newCommandId } from "@ramulus/client";
import { Routes, type SettingsMessage, type SettingsQuery } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { SettingsConnections } from "./application/settings.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const target = { id: "target-test", platform: "web" as const, window: "test" };
const query: SettingsQuery = {
  action: "set",
  target: "current",
  items: [{ key: "appearance.mode", value: "dark" }],
  version: "reviewed",
};

it("binds a window to its actor and turn and releases in-flight requests on disconnect", async () => {
  const relay = new SettingsConnections();
  const sent: SettingsMessage[] = [];
  const close = relay.connect({
    target,
    owner: "first",
    key: "private",
    send: async (message) => {
      sent.push(message);
    },
  });
  const actor = { owner: "agent:a", operator: false, agentId: "a", turn: "t" };
  relay.bind("first", "private", "a", "t", []);
  expect(relay.list(actor)).toEqual([]);
  for (const bad of [
    { ...actor, readOnly: true },
    { ...actor, turn: "later" },
    { ...actor, agentId: "b" },
  ])
    await expect(relay.request(bad, query, "write")).rejects.toMatchObject({ code: "agent_scope_forbidden" });
  await expect(relay.request(actor, { ...query, target: target.id }, "write")).rejects.toMatchObject({
    code: "agent_scope_forbidden",
  });
  // Retrieving an existing receipt from a second connection cannot steal the active turn.
  const stopOther = relay.connect({
    target: { ...target, id: "second" },
    owner: "first",
    key: "second",
    send: async () => {
      throw new Error("wrong window");
    },
  });
  relay.bind("first", "second", "a", "t", ["other-attachment"]);
  stopOther();
  const pending = relay.request(actor, query, "write");
  const request = sent[0]!;
  expect(relay.reply("other", "private", request.requestId, { result: "applied" })).toBe(false);
  expect(relay.reply("first", "other", request.requestId, { result: "applied" })).toBe(false);
  await expect(relay.request(actor, query, "write-2")).rejects.toMatchObject({ code: "busy" });
  close();
  await expect(pending).resolves.toEqual({ result: "outcome_unknown" });
  expect(relay.reply("first", "private", request.requestId, { result: "applied" })).toBe(false);
});

it("admits concurrent reads on a busy session, binds each reply and keeps writes exclusive", async () => {
  const relay = new SettingsConnections();
  const sent: SettingsMessage[] = [];
  const close = relay.connect({
    target,
    key: "window",
    owner: "device",
    send: async (m) => {
      sent.push(m);
    },
  });
  const actor = { agentId: "test", owner: "a", turn: "one", operator: false };
  relay.bind("device", "window", "test", "one", []);
  const read = () => relay.request(actor, { action: "get", target: "current", items: [{ key: "appearance.mode" }] });
  const pending = Array.from({ length: 16 }, read);
  expect(sent).toHaveLength(16);
  await expect(read()).rejects.toMatchObject({ code: "busy" });
  await expect(relay.request(actor, query, "exclusive")).rejects.toMatchObject({ code: "busy" });
  for (const [i, item] of [...sent.entries()].reverse())
    expect(relay.reply("device", "window", item.requestId, { result: "read", version: String(i) })).toBe(true);
  expect((await Promise.all(pending)).map((r) => r.version)).toEqual(sent.map((_, i) => String(i)));
  const late = read();
  relay.bind("device", "window", "test", "two", []);
  relay.reply("device", "window", sent.at(-1)!.requestId, { result: "read", version: "must-not-return" });
  await expect(late).resolves.toEqual({ result: "outcome_unknown" });
  close();
});
it("filters paired catalogs, invalidates revoked grants and binds photo fetches to a live apply", async () => {
  const relay = new SettingsConnections();
  const sent: SettingsMessage[] = [];
  let active = true;
  const actor = { owner: "operator", operator: true };
  const close = relay.connect({
    owner: "device",
    key: "grant",
    target: { ...target, remote: true },
    active: () => active,
    send: async (m) => {
      sent.push(m);
    },
  });
  const get: SettingsQuery = {
    target: target.id,
    action: "get",
    items: [{ key: "appearance.mode" }, { key: "notifications.dndUntil" }],
  };
  await expect(relay.request(actor, get)).rejects.toMatchObject({ code: "human_only" });
  const ref = relay.stage(target.id, new Uint8Array([1, 2]), "image/png")!;
  const preview = relay.request(actor, { ...get, catalog: true });
  const first = sent[0]!;
  expect(first.query.items).toEqual([{ key: "appearance.mode" }]);
  expect(first.query.catalog).toBe(true);
  expect(relay.take("device", "grant", first.requestId, ref)).toBeNull();
  relay.reply("device", "grant", first.requestId, { result: "read" });
  await preview;
  const apply = relay.request(actor, { target: target.id, items: [], action: "photo", ref, version: "seen" }, "write");
  const id = sent[1]!.requestId;
  expect(relay.take("other", "grant", id, ref)).toBeNull();
  expect(relay.take("device", "wrong", id, ref)).toBeNull();
  expect(relay.take("device", "grant", id, "wrong")).toBeNull();
  expect(relay.take("device", "grant", id, ref)?.bytes).toEqual(new Uint8Array([1, 2]));
  expect(relay.take("device", "grant", id, ref)).toBeNull();
  expect(relay.authorize("device", "grant", id)).toBe(true);
  active = false;
  expect(relay.authorize("device", "grant", id)).toBe(false);
  expect(relay.stage(target.id, new Uint8Array([3]), "image/png")).toBeNull();
  expect(relay.list(actor)).toEqual([]);
  relay.reply("device", "grant", id, { result: "applied" });
  await expect(apply).resolves.toEqual({ result: "outcome_unknown" });
  await expect(relay.request(actor, get)).rejects.toMatchObject({ code: "not_found" });
  close();
});
it("restricts Agent photos to the initiating turn and rechecks the grant during confirmation", async () => {
  const relay = new SettingsConnections();
  let active = true;
  const sent: SettingsMessage[] = [];
  const close = relay.connect({
    target,
    owner: "first",
    key: "key",
    send: async (m) => {
      sent.push(m);
    },
  });
  const actor = { owner: "agent:a", operator: false, agentId: "a", turn: "first" };
  relay.bind("first", "key", "a", "first", ["photo"]);
  const photo: SettingsQuery = { target: "current", items: [], action: "photo", ref: "photo", version: "seen" };
  for (const bad of [
    { ...photo, ref: "other" },
    { ...query, items: [{ key: "desktop.launchAtLogin", value: "true" }] },
  ])
    await expect(relay.request(actor, bad, "test")).rejects.toMatchObject({ code: "agent_scope_forbidden" });
  const pending = relay.request(actor, photo, "write", () => active);
  const id = sent[0]!.requestId;
  expect(relay.authorize("first", "key", id)).toBe(true);
  active = false;
  expect(relay.authorize("first", "key", id)).toBe(false);
  active = true;
  relay.bind("first", "key", "a", "later", []);
  expect(relay.authorize("first", "key", id)).toBe(false);
  close();
  await expect(pending).resolves.toEqual({ result: "outcome_unknown" });
});

it("isolates Library resolution and applies a conditional session change through a real Host", async () => {
  const home = mkdtempSync(join(tmpdir(), "settings-cli-"));
  const work = join(home, "work");
  mkdirSync(work);
  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Settings",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      env: { HOME: home, PATH: process.env.PATH, RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
  const server = serve({ fetch: createApp(host).fetch, hostname: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  try {
    await new Promise<void>((r) => server.once("listening", r));
    await host.executors.refresh();
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing bound port");
    host.setBoundPort(address.port);
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const operator = createHostClient({ baseUrl, token: host.token });
    const source = await operator.command("workspace.add", { projectId: null, path: work, name: "Work" });
    const workspaceId = source.result!.workspaceId!;
    const settings = host.repo.librarySettings();
    await operator.command("library.settings.update", {
      settings: { ...settings, nativeSync: { ...settings.nativeSync, enabled: false } },
    });
    const item = await operator.command("library.add", {
      resource: { kind: "instruction", name: "Example", text: "Do not include this body", order: 1 },
      targets: [{ workspaceId, executor: "codex" }],
    });
    expect(item.status).toBe("accepted");
    const received: SettingsMessage[] = [];
    const stream = operator.watchSettings!(target, controller.signal, async (m, _photo, authorize) => {
      if (m.commandId && !(await authorize())) return { result: "human_only" };
      received.push(m);
      return { result: m.commandId ? "applied" : "preview", version: "reviewed" };
    }).catch(() => {});
    await vi.waitFor(async () => expect(await operator.settingsTargets!()).toHaveLength(1));
    const created = await operator.command("agent.create", {
      workspaceId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      text: "test",
      mentions: [],
      parentId: null,
    });
    const agentId = created.result!.agentId!;
    await adapter.waitForSend(1);
    const agentToken = host.agentAccess.issueSessionToken(agentId)!;
    const client = createHostClient({ baseUrl, agentToken });
    const resolution = await client.libraryResolution!(workspaceId, "codex", agentId);
    expect(resolution.entries).toContainEqual(
      expect.objectContaining({ name: "Example", reason: "assigned", revision: 1 }),
    );
    expect(JSON.stringify(resolution)).not.toContain("Do not include");
    const entryId = item.result!.entryId!;
    expect(resolution.entries[0]).toMatchObject({ entryId, adoptedRevision: 1, comparison: "same" });
    const serverConfig = {
      transport: "http" as const,
      url: "https://sample.invalid/service?test=private-query",
      bearerTokenEnv: null,
      headers: [{ name: "custom", value: "private-header" }],
      headerAccounts: [{ id: "account", label: "private-label", headers: [] }],
    };
    const mcp = { kind: "mcp" as const, name: "protected", server: serverConfig };
    const added = await operator.command("library.add", { resource: mcp, targets: [] });
    const mcpId = added.result!.entryId!;
    const projection = (await client.snapshot()).library.find((e) => e.id === mcpId)!;
    expect(projection).toMatchObject({
      serverRedacted: true,
      resource: { kind: "mcp", name: "protected", server: { transport: "http" } },
    });
    expect(JSON.stringify(projection)).not.toContain("private-");
    await expect(
      client.command("library.update", { entryId: mcpId, revision: 1, resource: projection.resource }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      client.command("library.add", { resource: { ...mcp, name: "other" }, targets: [] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(
      (
        await client.command("library.target", {
          entryId: mcpId,
          revision: 1,
          target: { workspaceId, executor: "claude" },
          enabled: true,
        })
      ).status,
    ).toBe("accepted");
    expect(host.repo.libraryEntry(mcpId)?.resource).toMatchObject(mcp);
    expect((await operator.command("library.remove", { entryId: mcpId, revision: 2 })).status).toBe("accepted");
    await expect(
      client.command("agent.create", {
        workspaceId,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        parentId: agentId,
        text: "test",
        mentions: [],
        authBindingOverride: { kind: "account_pool", poolId: "unavailable" },
      }),
    ).rejects.toMatchObject({ status: 403 });
    const protectedResource = {
      kind: "instruction" as const,
      name: "Example",
      text: "Do not include this body",
      order: 1,
    };
    for (const patch of [
      { offHere: true },
      { localOnly: true },
      { resource: { ...protectedResource, linkedFile: "protected.md" } },
    ]) {
      await expect(
        client.command("library.update", { entryId, revision: 1, resource: protectedResource, ...patch }),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(host.repo.libraryEntry(entryId)?.revision).toBe(1);
    const updated = await operator.command("library.update", {
      entryId,
      revision: 1,
      resource: { kind: "instruction", name: "Renamed", text: "Private update", order: 1 },
    });
    expect(updated.status).toBe("accepted");
    const next = await client.libraryResolution!(workspaceId, "codex", agentId);
    expect(next.entries[0]).toMatchObject({ entryId, adoptedRevision: 1, revision: 2, comparison: "different" });
    expect(JSON.stringify(next)).not.toContain("Private update");
    await operator.command("library.target", {
      entryId,
      revision: 2,
      target: { workspaceId, executor: "codex", pinnedRevision: 1 },
      enabled: true,
    });
    const pinned = await client.libraryResolution!(workspaceId, "codex", agentId);
    expect(pinned.entries[0]).toMatchObject({
      entryId,
      adoptedRevision: 1,
      pinnedRevision: 1,
      revision: 1,
      head: 3,
      name: "Example",
      comparison: "same",
    });
    expect(host.libraryCatalog.resolution(workspaceId, "codex")[0]?.comparison).toBe("unknown");
    expect(
      (
        await fetch(`${baseUrl + Routes.libraryEffective}?workspaceId=${workspaceId}&executor=codex`, {
          headers: { authorization: `Ramulus-Agent ${agentToken}` },
        })
      ).status,
    ).toBe(403);
    await expect(client.getPreferences!()).rejects.toMatchObject({ status: 403 });
    await expect(client.libraryGlobalFileChange!("codex", { text: "no" })).rejects.toMatchObject({ status: 403 });
    await expect(client.libraryMcpOAuthCancel!(entryId, "example")).rejects.toMatchObject({ status: 403 });
    await expect(client.libraryRevisions!(entryId)).rejects.toMatchObject({ status: 403 });
    await expect(client.settingsTargets!()).rejects.toMatchObject({ status: 403 });
    expect((await client.settingsQuery!(query)).result).toBe("preview");
    const commandId = newCommandId();
    const applied = await client.command("settings.apply", { query }, commandId);
    expect(applied.status).toBe("accepted");
    expect(await client.command("settings.apply", { query }, commandId)).toEqual(applied);
    expect(received.map((m) => m.commandId)).toEqual([undefined, commandId]);
    const consumers = await operator.libraryConsumers!(entryId);
    expect(consumers.sessions).toContainEqual(
      expect.objectContaining({ agentId, capturedRevision: 1, accountScoped: false }),
    );
    expect(consumers.head).toBe(3);
    expect(JSON.stringify(consumers)).not.toContain("Private update");
    await expect(client.libraryConsumers!(entryId)).rejects.toMatchObject({ status: 403 });
    const defaults = await client.resolveLaunch!(workspaceId, "codex", "workbench");
    const preview = operator.resolveLaunch!;
    for (const surface of [
      "cli",
      "delegate",
      "graph",
      "handoff",
      "fork",
      "import",
      "plan-cli",
      "companion",
      "companion-worker",
      "plans",
    ]) {
      const parent = ["fork", "handoff", "delegate", "graph"].includes(surface);
      const result = await preview(workspaceId, "codex", surface, parent ? { fromAgent: agentId } : {});
      expect(result).toMatchObject({ surface, executor: "codex", workspaceId });
      if (surface === "fork" || surface === "handoff")
        expect(result.permission).toMatchObject({ source: "source_session", effective: "auto" });
      if (surface === "plans") expect(result.permission.source).toBe("surface_default");
      if (surface === "plan-cli") expect(result.permission).toMatchObject({ source: "cli_default", effective: "auto" });
      if (surface === "import") expect(result.source).toBe("native_history");
      if (surface.startsWith("companion")) expect(result.source).toBe("companion_defaults");
    }
    await expect(client.resolveLaunch!(workspaceId, "codex", "companion")).rejects.toMatchObject({ status: 403 });
    await expect(preview(workspaceId, "codex", "fork", { fromAgent: "unavailable" })).rejects.toMatchObject({
      status: 404,
    });
    const limited = await client.resolveLaunch!(workspaceId, "codex", "graph", {
      fromAgent: agentId,
      permissionMode: "full",
    });
    expect(limited.permission).toMatchObject({
      source: "explicit",
      desired: "full",
      effective: "auto",
      reason: "parent_limit",
    });
    const roles = { workspaceId, baseRevision: defaults.defaultsRevision, suite: null, profile: "reviewer" };
    const saved = await client.command("agent.workspaceDefaults", roles);
    expect(saved.status, saved.error?.message).toBe("accepted");
    expect((await client.resolveLaunch!(workspaceId, "codex", "workbench")).orchestration?.profile).toBe("reviewer");
    expect((await client.command("agent.workspaceDefaults", roles)).error?.code).toBe("command_conflict");
    await expect(client.command("agent.workspaceDefaults", { ...roles, workspaceId: "another" })).rejects.toMatchObject(
      { status: 403 },
    );
    await expect(client.agentIdentity!(agentId, {})).rejects.toMatchObject({ status: 403 });
    const identity = await operator.agentIdentity!(agentId, { override: { kind: "account_pool", poolId: "missing" } });
    expect(identity.current).toMatchObject({ kind: "native_default", source: "native_default" });
    expect(identity.proposed.status).toBe("unavailable");
    expect(identity.lease).toBeNull();
    const config = await client.agentConfig!(agentId);
    const body = {
      agentId,
      model: null,
      effort: null,
      permissionMode: config.stored.permissionMode,
      expectedConfig: config.version,
      graphLaunchMode: "confirm" as const,
    };
    expect((await client.command("agent.configure", body)).status).toBe("accepted");
    expect((await client.command("agent.configure", body)).error?.code).toBe("command_conflict");
    expect((await client.agentConfig!(agentId)).stored.graphLaunchMode).toBe("confirm");
    await expect(client.command("agent.configure", { ...body, permissionMode: "full" })).rejects.toMatchObject({
      status: 403,
    });
    controller.abort();
    await stream;
  } finally {
    controller.abort();
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close();
    await host.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
