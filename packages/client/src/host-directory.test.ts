import {
  type Agent,
  CachedHostTree,
  type CompanionPublicMessage,
  type ExecutorInfo,
  HostAccessRoutes,
  hostProofPayload,
  type Item,
  lanRoutesPayload,
  type RemoteHostBinding,
  type Snapshot,
  type StreamDelta,
  type Turn,
  tailscaleRoutePayload,
} from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { createHostClient } from "./host-client.ts";
import { createHostDirectoryStore } from "./host-directory.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

it("preserves scoped Companion message prefixes across incremental tail projection", async () => {
  const local = source("companion-projection-host");
  const first = makeProjectionMessage(1);
  const appended = makeProjectionMessage(2);
  let reads = 0;
  const fetchMock: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/snapshot") return Response.json({ ...local.cached.tree, seq: 1, library: [] });
    if (url.pathname === "/api/events") {
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/api/companions/c1/messages") {
      reads++;
      return Response.json(
        reads === 1
          ? { messages: [first], hasMore: false, hasNewer: false, oldestSeq: 1, newestSeq: 1, seq: 1 }
          : {
              messages: [appended],
              incremental: true,
              hasMore: false,
              hasNewer: false,
              oldestSeq: 1,
              newestSeq: 2,
              seq: 2,
            },
      );
    }
    return new Response(null, { status: 404 });
  };
  const client = createHostClient({ baseUrl: "http://127.0.0.1:4317", token: "local", fetch: fetchMock });
  const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }));
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

  const sourceKey = encodeURIComponent(
    JSON.stringify([local.binding.hostId, local.binding.dataEpoch, null]),
  ).replaceAll("~", "%7E");
  const scopedCompanionId = `${sourceKey}~c1`;
  await store.loadCompanionMessages!(scopedCompanionId);
  const firstProjected = store.getState().companionConversations?.[`${sourceKey}~c1`];
  expect(Object.keys(store.getState().companionConversations ?? {})).toContain(`${sourceKey}~c1`);
  expect(firstProjected?.messages).toHaveLength(1);
  const firstProjectedMessage = firstProjected?.messages[0];

  await store.loadCompanionMessages!(scopedCompanionId);
  const secondProjected = store.getState().companionConversations?.[`${sourceKey}~c1`];
  expect(secondProjected?.messages).toHaveLength(2);
  expect(secondProjected?.messages[0]).toBe(firstProjectedMessage);
  expect(secondProjected?.messages[1]?.companionId).toContain("c1");
});

it("keeps local workspace availability stable during a silent Host reconnect", async () => {
  const { tree } = source("local-reconnect").cached;
  const client = createHostClient({
    baseUrl: "http://127.0.0.1",
    fetch: async () => new Response(null, { status: 404 }),
  });
  client.snapshot = async () => ({ ...tree, library: [], seq: 1 });
  client.observe = async function* (_since, signal, open) {
    open?.();
    await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
  };
  const store = createHostDirectoryStore(client, () => fetch);
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
  const workspace = store.getState().workspaces[0];
  expect(workspace?.unavailable).toBeNull();
  store.directory.suspend?.();
  expect(store.getState().connection).toBe("reconnecting");
  expect(store.getState().workspaces[0]).toBe(workspace);
  store.directory.resume?.();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
  expect(store.getState().workspaces[0]).toBe(workspace);
});

it("reports a sustained local stream outage once without turning every workspace into an error", async () => {
  const { tree } = source("local-outage").cached;
  const client = createHostClient({ baseUrl: "http://127.0.0.1" });
  const ws = tree.workspaces[0]!;
  client.snapshot = async () => ({
    ...tree,
    library: [],
    seq: 1,
    workspaces: [ws, { ...ws, id: "missing", unavailable: "Directory missing" }],
  });
  let drop!: () => void;
  const dropped = new Promise<void>((resolve) => {
    drop = resolve;
  });
  client.observe = async function* (_since, _signal, open) {
    open?.();
    await dropped;
    yield* [];
    throw new TypeError("Failed to fetch");
  };
  const store = createHostDirectoryStore(client, () => fetch);
  try {
    store.start();
    await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
    const workspaces = store.getState().workspaces;
    vi.useFakeTimers();
    drop();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(store.getState().connection).toBe("reconnecting");
    expect(store.getState().disconnectNoticeVisible).toBe(true);
    expect(store.getState().workspaces[0]).toBe(workspaces[0]);
    expect(store.getState().workspaces[1]?.unavailable).toBe("Directory missing");
    expect(store.connectionForWorkspace?.(workspaces[0]!.id)).toBe("reconnecting");
  } finally {
    store.dispose?.();
    vi.useRealTimers();
  }
});

it("reports the local Host probe latency separately from slow application responses", async () => {
  const local = source("local-latency-host");
  let now = 0;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  cleanup.push(() => clock.mockRestore());
  let probes = 0;
  let validProof = false;
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "local",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        now += 516;
        return Response.json({ ...local.cached.tree, seq: 1, library: [] });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === HostAccessRoutes.proof) {
        expect(init?.credentials).toBe("omit");
        expect(new Headers(init?.headers).has("authorization")).toBe(false);
        probes++;
        now += 4;
        return Response.json({
          hostId: local.binding.hostId,
          dataEpoch: local.binding.dataEpoch,
          instanceId: "instance",
          publicKey: "test",
          signature: "test",
          nonce: validProof ? url.searchParams.get("nonce") : "A".repeat(43),
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }));
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(probes).toBe(1));
  expect(store.getState().hostSources?.[0]?.rttMs).toBeNull();

  validProof = true;
  await store.directory.recheck("local", { reason: "manual" });
  await vi.waitFor(() => expect(store.getState().hostSources?.[0]?.rttMs).toBe(4));
  expect(client.observedRttMs?.()).toBe(516);
});

it("round trips the local device grant's workspace and delegation IDs through the directory", async () => {
  const local = source("local-device-host");
  const grant = {
    ...local.binding.grant,
    capabilities: ["read", "operate", "dispatch"],
    agentDispatchWorkspaceIds: ["same-workspace"],
  };
  const writes: unknown[] = [];
  const client = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "local",
    fetch: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path === "/api/snapshot") return Response.json({ ...local.cached.tree, seq: 1, library: [] });
      if (path === "/api/events") {
        return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
      }
      if (path === HostAccessRoutes.devices) return Response.json([grant]);
      if (path === HostAccessRoutes.device(grant.id) || path === HostAccessRoutes.invitations) {
        writes.push(JSON.parse(String(init?.body)));
        return Response.json(
          path === HostAccessRoutes.invitations
            ? { ...local.binding, id: "invite", code: local.binding.token, expiresAt: grant.expiresAt }
            : grant,
        );
      }
      return new Response(null, { status: 404 });
    },
  });
  const store = createHostDirectoryStore(client, () => async () => new Response(null, { status: 404 }), {
    initialHosts: [source("paired-other-host")],
  });
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
  const localWorkspace = store.getState().workspaces.find((workspace) => store.isLocalWorkspace?.(workspace.id))!;
  expect(store.isLocalResource?.(localWorkspace.id)).toBe(true);
  expect(store.isLocalResource?.("paired-other-host~w1")).toBe(false);
  const device = (await store.client.deviceAccess!.list())[0]!;
  expect(device.workspaceIds).toEqual([localWorkspace.id]);
  expect(device.agentDispatchWorkspaceIds).toEqual([localWorkspace.id]);
  await store.client.deviceAccess!.update!(device.id, {
    capabilities: device.capabilities,
    agentDispatchWorkspaceIds: device.agentDispatchWorkspaceIds,
  });
  await store.client.deviceAccess!.invite({
    scope: "selected_workspaces",
    workspaceIds: device.workspaceIds,
    capabilities: device.capabilities,
    agentDispatchWorkspaceIds: device.agentDispatchWorkspaceIds,
  });
  expect(writes).toEqual([
    { capabilities: ["read", "operate", "dispatch"], agentDispatchWorkspaceIds: ["same-workspace"] },
    {
      scope: "selected_workspaces",
      workspaceIds: ["same-workspace"],
      capabilities: ["read", "operate", "dispatch"],
      agentDispatchWorkspaceIds: ["same-workspace"],
    },
  ]);
});

function makeProjectionMessage(seq: number): CompanionPublicMessage {
  return {
    messageId: `pm-c1-${seq}`,
    seq,
    companionId: "c1",
    hostId: "companion-projection-host",
    turnId: `turn-${seq}`,
    role: seq === 1 ? "user" : "companion",
    intent: null,
    mood: null,
    text: `message ${seq}`,
    sourceKind: "chat",
    sourceLabel: null,
    matterId: null,
    urgency: "normal",
    choices: [],
    refs: [],
    artifacts: [],
    execSummary: null,
    clientCommandId: null,
    createdAt: 1000 + seq,
  };
}

function source(hostId: string, grantId = "grant") {
  const observedAt = Date.now();
  const dataEpoch = "epoch";
  const binding: RemoteHostBinding = {
    hostId,
    dataEpoch,
    publicKey: "test",
    name: hostId,
    grant: {
      id: grantId,
      name: "Desktop",
      expiresAt: observedAt + 60_000,
      revokedAt: null,
      devicePublicKey: "test",
      scope: "selected_workspaces",
      workspaceIds: ["same-workspace"],
      capabilities: ["read"],
      paths: ["lan"],
    },
    routes: [{ kind: "lan", origin: "https://example.invalid" }],
    mode: "auto",
    token: "A".repeat(43),
  };
  const cached: CachedHostTree = {
    observedAt,
    grantId,
    tree: {
      host: { id: hostId, dataEpoch, name: hostId, kind: "local", status: "online", version: "1" },
      executors: [],
      projects: [{ id: "same-project", name: "Project", personal: false, createdAt: 0 }],
      workspaces: [
        {
          id: "same-workspace",
          projectId: "same-project",
          hostId,
          name: "Workspace",
          path: "/checkout",
          branch: null,
          primary: true,
          worktree: false,
          role: null,
          unavailable: null,
          archived: false,
          createdAt: 0,
        },
      ],
      agents: [],
    },
  };
  return { binding, cached, enabled: false };
}

it("rejects cancelled reviews before sending, including commands through a remote Host client", async () => {
  const row = { ...source("review"), enabled: true };
  const network = vi.fn(async () => new Response(null, { status: 401 }));
  const beforeRemoteCommand = vi.fn(async () => {
    throw new Error("cancelled");
  });
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid", fetch: network }),
    () => network,
    { initialHosts: [row], beforeRemoteCommand, remoteOnly: true },
  );
  cleanup.push(() => store.dispose?.());
  const client = store.directory.clientForHost!("review")!;
  await expect(client.command("companion.send", { companionId: "p", text: "private", mode: "queue" })).rejects.toThrow(
    "cancelled",
  );
  expect(beforeRemoteCommand).toHaveBeenCalledWith(
    expect.objectContaining({
      command: { type: "companion.send", companionId: "p", text: "private", mode: "queue" },
    }),
  );
  expect(network).not.toHaveBeenCalled();
});

it("refreshes only the owning Host when two catalogs share an executor ID", async () => {
  const a = source("host-a");
  const b = source("host-b");
  const exec: ExecutorInfo = {
    id: "codex",
    name: "Codex",
    kind: "external",
    protocol: "app-server",
    readiness: {
      status: "ready",
      version: "1",
      binary: null,
      loginCommand: null,
      message: null,
      models: [],
      modelsOmitted: true,
      modelCount: 1,
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask"],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: true,
      modelCatalog: true,
    },
  };
  for (const row of [a, b]) {
    row.enabled = true;
    row.cached.tree.executors = [exec];
  }
  const network = vi.fn(async () => {
    throw new Error("unexpected request");
  });
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid", fetch: network }),
    () => network,
    {
      initialHosts: [a, b],
    },
  );
  cleanup.push(() => store.dispose?.());
  const id = store.directory.executors("host-b")[0]!.id;
  const read = vi.fn(async () => ({
    executors: { codex: [{ id: "only-b", label: "B", efforts: [], defaultEffort: null, isDefault: true }] },
  }));
  store.directory.clientForHost!("host-b")!.executorModels = read;
  await store.ensureExecutorModels?.(id);
  expect(read).toHaveBeenCalledWith("codex", undefined);
  expect(store.directory.executors("host-b")[0]?.readiness.models[0]?.id).toBe("only-b");
  expect(store.directory.executors("host-a")[0]?.readiness.models).toHaveLength(0);
  await expect(store.ensureExecutorModels?.("missing~codex")).rejects.toThrow();
  const probe = vi.fn(async () => ({ ...exec, readiness: { ...exec.readiness, version: "2" } }));
  store.directory.clientForHost!("host-b")!.refreshExecutor = probe;
  expect((await store.refreshExecutorModels?.(id))?.id).toBe(id);
  expect(probe).toHaveBeenCalledWith("codex", undefined, expect.any(Function), "manual");
  expect((await store.refreshExecutorModels?.(id, undefined, "auto"))?.id).toBe(id);
  expect(probe).toHaveBeenLastCalledWith("codex", undefined, expect.any(Function), "auto");
  expect(store.directory.executors("host-b")[0]?.readiness.version).toBe("2");
  expect(store.directory.executors("host-a")[0]?.readiness.version).toBe("1");
  await expect(store.refreshExecutorModels?.("missing~codex")).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
});

function pairedLibraryDirectory() {
  const network = vi.fn(async () => {
    throw new Error("unexpected request");
  });
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://unused.invalid", fetch: network }),
    () => network,
    { remoteOnly: true, initialHosts: ["library-a", "library-b"].map((id) => ({ ...source(id), enabled: true })) },
  );
  cleanup.push(() => store.dispose?.());
  const [a, b] = store.getState().workspaces;
  if (!a || !b) throw Error("Missing paired Hosts");
  const scope = (ws: string, id: string) => ws.replace(/~same-workspace$/, `~${encodeURIComponent(id)}`);
  const client = store.directory.clientForHost!("library-b")!;
  const commands: unknown[] = [];
  client.command = async (type, input, id) => {
    commands.push({ type, input, id });
    return { commandId: id ?? "command", at: 1, status: "accepted", result: { updatedCount: "1" }, error: null };
  };
  return {
    store,
    client,
    commands,
    network,
    workspace: b.id,
    entry: scope(b.id, "lib-1"),
    other: scope(a.id, "lib-1"),
    second: scope(b.id, "lib-2"),
  };
}

it("routes Library metadata, removals and receipt recovery by their nested entry IDs, including global scope", async () => {
  const { store, client, commands, network, workspace, entry, second } = pairedLibraryDirectory();
  const entries = [
    { entryId: entry, revision: 4 },
    { entryId: second, revision: 7 },
  ];
  const local = [
    { entryId: "lib-1", revision: 4 },
    { entryId: "lib-2", revision: 7 },
  ];
  const change = { kind: "group" as const, value: "Release" };
  await store.command("library.editBatch", { entries, change }, "edit");
  await store.command("library.removeBatch", { entries, putBack: true }, "remove");
  await store.command(
    "library.targetBatch",
    {
      entryIds: [entry, second],
      workspaceId: null,
      executor: "codex",
      enabled: true,
      revisions: { [entry]: 4, [second]: 7 },
    },
    "global",
  );
  await store.command(
    "library.target",
    { entryId: entry, target: { workspaceId: workspace, executor: "@profile/codex/main" }, enabled: true },
    "single",
  );
  expect(commands).toEqual([
    { type: "library.editBatch", id: "edit", input: { entries: local, change } },
    { type: "library.removeBatch", id: "remove", input: { entries: local, putBack: true } },
    {
      type: "library.targetBatch",
      id: "global",
      input: {
        entryIds: ["lib-1", "lib-2"],
        workspaceId: null,
        executor: "codex",
        enabled: true,
        revisions: { "lib-1": 4, "lib-2": 7 },
      },
    },
    {
      type: "library.target",
      id: "single",
      input: {
        entryId: "lib-1",
        target: { workspaceId: "same-workspace", executor: "@profile/codex/main" },
        enabled: true,
      },
    },
  ]);
  const receipt = {
    commandId: "remove",
    status: "accepted" as const,
    at: 10,
    result: { removedCount: "2" },
    error: null,
  };
  client.getReceipt = vi.fn(async () => receipt);
  expect(
    await store.recoverReceipt?.({ type: "library.removeBatch", commandId: "remove", entries, putBack: true }),
  ).toEqual(receipt);
  expect(client.getReceipt).toHaveBeenCalledWith("remove", undefined);
  expect(network).not.toHaveBeenCalled();
});

it("rejects mixed Library Hosts before transport even for scoped revision maps and overlapping raw IDs", async () => {
  const { store, client, commands, network, workspace, entry, other } = pairedLibraryDirectory();
  const entries = [
    { entryId: entry, revision: 1 },
    { entryId: other, revision: 1 },
  ];
  client.getReceipt = vi.fn(async () => null);
  const mismatch = { code: "cross_host_resource" };
  await expect(store.command("library.removeBatch", { entries })).rejects.toMatchObject(mismatch);
  await expect(
    store.command("library.editBatch", { entries, change: { kind: "offHere", value: true } }),
  ).rejects.toMatchObject(mismatch);
  await expect(
    store.command("library.targetBatch", {
      entryIds: [entry, other],
      workspaceId: null,
      executor: "codex",
      enabled: false,
    }),
  ).rejects.toMatchObject(mismatch);
  await expect(
    store.command("library.targetBatch", {
      entryIds: [entry],
      workspaceId: workspace,
      executor: "codex",
      enabled: true,
      revisions: { [other]: 1 },
    }),
  ).rejects.toMatchObject(mismatch);
  await expect(
    store.command("library.target", {
      entryId: other,
      target: { workspaceId: workspace, executor: "codex" },
      enabled: false,
    }),
  ).rejects.toMatchObject(mismatch);
  await expect(
    store.recoverReceipt!({ type: "library.removeBatch", commandId: "mixed", entries }),
  ).rejects.toMatchObject(mismatch);
  await expect(store.client.libraryMcpCheck!([entry, other])).rejects.toMatchObject(mismatch);
  await expect(store.client.libraryHookTest!(other, workspace)).rejects.toMatchObject(mismatch);
  expect(client.getReceipt).not.toHaveBeenCalled();
  expect(commands).toEqual([]);
  expect(network).not.toHaveBeenCalled();
});

it("keeps adoption, launch and session reads on the owning Host with overlapping raw IDs", async () => {
  const { store, client, network, workspace, entry, other } = pairedLibraryDirectory();
  const id = (s: string) => workspace.replace(/~same-workspace$/, `~${s}`);
  client.libraryConsumers = vi.fn(async () => ({
    entryId: "lib-1",
    head: 4,
    sessions: [
      {
        agentId: "a",
        workspaceId: "same-workspace",
        executor: "codex",
        archived: false,
        delegated: false,
        capturedRevision: 2,
        accountScoped: false,
        adoptedAt: 20,
        refreshPending: true,
      },
    ],
    companions: [{ companionId: "c", source: "local" as const, enabled: true, revision: 4 }],
    schedules: [{ id: "s", enabled: false, target: "agent" as const, revision: 2, source: "capture" as const }],
  }));
  expect(await store.client.libraryConsumers!(entry)).toMatchObject({
    entryId: entry,
    sessions: [{ agentId: id("a"), workspaceId: workspace, executor: id("codex") }],
    companions: [{ companionId: id("c") }],
    schedules: [{ id: id("s") }],
  });
  expect(client.libraryConsumers).toHaveBeenCalledWith("lib-1", undefined);
  client.libraryResolution = vi.fn(async () => ({
    workspaceId: "same-workspace",
    executor: "codex",
    entries: [],
    adopted: null,
    pendingRefresh: false,
  }));
  expect(await store.client.libraryResolution!(workspace, id("codex"), id("a"))).toMatchObject({
    workspaceId: workspace,
    executor: id("codex"),
  });
  expect(client.libraryResolution).toHaveBeenCalledWith("same-workspace", "codex", "a", undefined);
  await expect(store.client.libraryResolution!(workspace, "codex", other)).rejects.toMatchObject({
    code: "cross_host_resource",
  });
  await expect(store.client.resolveLaunch!(workspace, "codex", "fork", { fromAgent: other })).rejects.toMatchObject({
    code: "cross_host_resource",
  });
  expect(client.libraryResolution).toHaveBeenCalledTimes(1);
  const layer = {
    source: "native_default" as const,
    kind: "native_default" as const,
    status: "native" as const,
    reference: null,
    selectedMemberId: null,
    recoveryAt: null,
  };
  client.agentIdentity = vi.fn(async () => ({
    agentId: "a",
    workspaceId: "same-workspace",
    executor: "codex",
    busy: false,
    archived: false,
    version: "v1",
    current: layer,
    inherited: layer,
    proposed: layer,
    bindingId: null,
    customBinary: false,
    environmentKeys: [],
    lease: null,
  }));
  expect(await store.client.agentIdentity!(id("a"), {})).toMatchObject({
    agentId: id("a"),
    workspaceId: workspace,
    executor: id("codex"),
  });
  expect(client.agentIdentity).toHaveBeenCalledWith("a", {}, undefined);
  expect(network).not.toHaveBeenCalled();
});

it("round-trips selected MCP checks and scoped Skill files through the owning Host", async () => {
  const { store, client, network, entry, second } = pairedLibraryDirectory();
  client.libraryMcpCheck = vi.fn(async () => [
    {
      entryId: "lib-1",
      name: "notes",
      status: "ok" as const,
      step: "done" as const,
      latencyMs: 2,
      checkedAt: 10,
      tools: [],
      error: null,
    },
  ]);
  expect(await store.client.libraryMcpCheck!([entry, second])).toMatchObject([{ entryId: entry, name: "notes" }]);
  expect(client.libraryMcpCheck).toHaveBeenCalledWith(["lib-1", "lib-2"], undefined);
  client.librarySkillFiles = vi.fn(async () => ({
    entryId: "lib-1",
    name: "notes",
    dirPath: "/library",
    linkedDir: null,
    hasCode: false,
    files: [],
  }));
  expect((await store.client.librarySkillFiles!(entry)).entryId).toBe(entry);
  expect(client.librarySkillFiles).toHaveBeenCalledWith("lib-1", undefined);
  expect(network).not.toHaveBeenCalled();
});

it("isolates overlapping IDs, scopes cached trees to the grant, and waits for persistence before forgetting", async () => {
  const a = source("host-a");
  const b = source("host-b");
  a.cached.tree.host.name = "Same name";
  b.cached.tree.host.name = "Same name";
  const stale = source("host-stale");
  stale.cached.grantId = "old-grant";
  let canSave = false;
  const saveBindings = vi.fn(async () => {
    if (!canSave) throw new Error("storage unavailable");
  });
  const network = vi.fn(async () => {
    throw new Error("unexpected network request");
  });
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid", fetch: network }),
    () => network,
    { initialHosts: [a, b, stale], saveBindings },
  );
  cleanup.push(() => store.dispose?.());

  const [first, second] = store.getState().workspaces;
  expect(store.getState().workspaces).toHaveLength(2);
  if (!first || !second) throw new Error("Expected both scopes");
  expect(first.id).not.toBe(second.id);
  expect(first.projectId).not.toBe(second.projectId);
  expect(store.directory.sourceForWorkspace(first.id)?.key).toBe("host-a");
  expect(store.directory.sourceForWorkspace(second.id)?.key).toBe("host-b");
  expect(store.directory.sourceForWorkspace(first.id)?.name).not.toBe(
    store.directory.sourceForWorkspace(second.id)?.name,
  );
  expect(first.unavailable).toBeTruthy();

  await expect(store.directory.remove("host-a")).rejects.toThrow("storage unavailable");
  expect(store.directory.sourceForWorkspace(first.id)?.key).toBe("host-a");
  canSave = true;
  const replacement = source("host-a", "new-grant");
  await store.directory.add(replacement.binding, false);
  expect(store.directory.sourceForWorkspace(first.id)).toBeUndefined();
  expect(store.connectionForWorkspace?.(first.id)).toBe("unauthorized");
  await store.directory.remove("host-a");
  await store.directory.remove("host-b");
  await store.directory.remove("host-stale");
  expect(store.getState().workspaces).toEqual([]);
  expect(network).not.toHaveBeenCalled();
});

it("causes ZERO slice reference churn during streaming item.delta and propagates all tree slice updates & routed APIs", async () => {
  const turn: Turn = {
    id: "t1",
    agentId: "a1",
    index: 1,
    status: "running",
    startedAt: 1,
    endedAt: null,
    message: null,
  };
  const userItem: Item = {
    id: "i0",
    agentId: "a1",
    turnId: "t1",
    order: 0,
    createdAt: 1,
    kind: "user_message",
    text: "Hello",
    mentions: [],
  };
  const streamItem: Item = {
    id: "i1",
    agentId: "a1",
    turnId: "t1",
    order: 1,
    createdAt: 2,
    kind: "agent_message",
    text: "Hi",
    streaming: true,
  };
  const snap: Snapshot = {
    seq: 1,
    host: { id: "local-h", dataEpoch: "ep1", name: "Local Mac", kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [{ id: "p1", name: "Proj", personal: false, createdAt: 1 }],
    workspaces: [
      {
        id: "w1",
        projectId: "p1",
        hostId: "local-h",
        name: "WS",
        path: "/ws",
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ],
    agents: [
      {
        id: "a1",
        workspaceId: "w1",
        title: "Agent 1",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "running",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    library: [],
  };

  let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const enc = new TextEncoder();
  const requestedUrls: string[] = [];
  const postedCommands: Record<string, unknown>[] = [];

  const localClient = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "tok",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requestedUrls.push(`${init?.method ?? "GET"} ${url.pathname}`);
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      if (url.pathname === "/api/agents/a1/conversation") {
        return Response.json({ agentId: "a1", turns: [turn], items: [userItem, streamItem], seq: 1 });
      }
      if (url.pathname === "/api/library/composio/connect/oauth") {
        postedCommands.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({
          entryId: "connector",
          authUrl: "https://example.invalid/authorize",
          state: "pending",
          expiresAt: 123,
          redirectUri: "https://example.invalid/done",
        });
      }
      if (url.pathname === "/api/library/skills/install") {
        postedCommands.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ installed: [], skipped: [] });
      }
      if (url.pathname === "/api/workspaces/w1/tree") {
        return Response.json({ files: ["src/a.ts"], truncated: false, scannedAt: 10 });
      }
      if (url.pathname === "/api/workspaces/w1/terminals") {
        return Response.json([{ id: "term-1", workspaceId: "w1", title: "zsh", running: true, exitCode: null }]);
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        postedCommands.push(body);
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { sessionId: "cs-9" },
          error: null,
          at: 1,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const store = createHostDirectoryStore(localClient, () => async () => new Response(null, { status: 404 }), {
    initialHosts: [source("host-b")],
  });
  cleanup.push(() => store.dispose?.());

  // Subscribe to workspace file invalidations BEFORE local snapshot arrives (late-bound sourceId!).
  const invalidatedWs: string[] = [];
  const offWsInv = store.subscribeWorkspaceFilesInvalidated!((wsId) => invalidatedWs.push(wsId));

  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

  const scopedWsId = store.getState().workspaces.find((w) => w.name === "WS")!.id;
  const scopedAgentId = store.getState().agents[0]!.id;
  await store.loadConversation(scopedAgentId);
  // The row's Retry action needs a rejected read when the source returns an HTTP error.
  await expect(store.loadConversationItem!(scopedAgentId, "missing")).rejects.toMatchObject({ status: 404 });
  expect(requestedUrls).toContain("GET /api/agents/a1/items/missing");

  const before = store.getState();
  const beforeConv = before.conversations[scopedAgentId]!;
  let treeHits = 0;
  let convHits = 0;
  const offTree = store.subscribeTree!(() => treeHits++);
  const offConv = store.subscribeConversation!(scopedAgentId, () => convHits++);

  // Emit streaming delta on Agent 1.
  const delta: StreamDelta = { type: "item.delta", agentId: "a1", itemId: "i1", field: "text", offset: 2, delta: "!" };
  sseCtrl.enqueue(enc.encode(`event: delta\ndata: ${JSON.stringify(delta)}\n\n`));
  await vi.waitFor(() => expect(store.getConversation!(scopedAgentId)?.items[1]).toMatchObject({ text: "Hi!" }));

  const after = store.getState();
  const afterConv = after.conversations[scopedAgentId]!;

  expect(convHits).toBe(1);
  expect(treeHits).toBe(0);

  // EVERY non-conversation slice must retain exact Object.is identity!
  expect(after.hostSources).toBe(before.hostSources);
  expect(after.syncWarnings).toBe(before.syncWarnings);
  expect(after.executors).toBe(before.executors);
  expect(after.projects).toBe(before.projects);
  expect(after.workspaces).toBe(before.workspaces);
  expect(after.compositeProjects).toBe(before.compositeProjects);
  expect(after.agents).toBe(before.agents);
  expect(after.library).toBe(before.library);
  expect(after.schedules).toBe(before.schedules);
  expect(after.runs).toBe(before.runs);
  expect(after.assignments).toBe(before.assignments);
  expect(after.reports).toBe(before.reports);
  expect(after.crossQuestions).toBe(before.crossQuestions);
  expect(after.worktreeOps).toBe(before.worktreeOps);
  expect(after.companions).toBe(before.companions);
  expect(after.computerSessions).toBe(before.computerSessions);
  expect(after.computerSettings).toBe(before.computerSettings);
  expect(after.vaultCredentials).toBe(before.vaultCredentials);
  expect(after.agentProfiles).toBe(before.agentProfiles);
  expect(after.executorBindings).toBe(before.executorBindings);
  expect(after.agentSoftware).toBe(before.agentSoftware);
  expect(after.agentSoftwareLogs).toBe(before.agentSoftwareLogs);
  expect(after.capacity).toBe(before.capacity);
  expect(after.peerHosts).toBe(before.peerHosts);
  expect(after.changesByWorkspace).toBe(before.changesByWorkspace);

  // Inside the streaming conversation, unchanged turns AND unchanged sibling items preserve exact refs!
  expect(afterConv.turns).toBe(beforeConv.turns);
  expect(afterConv.items[0]).toBe(beforeConv.items[0]);

  // Previously dropped tree slices (e.g. vault.updated) MUST trigger treeListeners!
  sseCtrl.enqueue(
    enc.encode(`event: host\ndata: ${JSON.stringify({ seq: 2, type: "vault.updated", credentials: [] })}\n\n`),
  );
  await vi.waitFor(() => expect(treeHits).toBe(1));

  // Late-bound subscribeWorkspaceFilesInvalidated emits the properly scoped workspaceId!
  store.invalidateWorkspaceFiles?.(scopedWsId);
  expect(invalidatedWs).toEqual([scopedWsId]);

  // Multi-host client routes workspaceTree & listTerminals cleanly (unscoping before sending to Host!).
  const tree = await store.client.workspaceTree!(scopedWsId);
  expect(tree.files).toEqual(["src/a.ts"]);
  const terms = await store.client.listTerminals!(scopedWsId);
  expect(terms[0]?.workspaceId).toBe(scopedWsId);
  expect(terms[0]?.id).toContain("~term-1");
  expect(requestedUrls).toContain("GET /api/workspaces/w1/tree");
  expect(requestedUrls).toContain("GET /api/workspaces/w1/terminals");

  // Library entry IDs belong to the owning Host. Executor names stay local.
  const entryId = scopedWsId.replace(/~w1$/, "~lib-1");
  await store.command("library.targetBatch", {
    workspaceId: scopedWsId,
    executor: "codex",
    entryIds: [entryId],
    enabled: true,
    revisions: { [entryId]: 3 },
  });
  expect(postedCommands.at(-1)).toMatchObject({
    entryIds: ["lib-1"],
    executor: "codex",
    workspaceId: "w1",
    revisions: { "lib-1": 3 },
  });
  await store.command("library.add", {
    resource: { kind: "instruction", text: "Review", name: "Guide", order: 0 },
    targets: [{ workspaceId: scopedWsId, executor: "codex" }],
  });
  expect(postedCommands.at(-1)).toMatchObject({ targets: [{ workspaceId: "w1", executor: "codex" }] });

  await store.client.librarySkillsInstall!({
    source: "example/toolkit",
    targets: [
      { workspaceId: scopedWsId, executor: "codex" },
      { workspaceId: null, executor: "claude" },
    ],
  });
  expect(postedCommands.at(-1)).toMatchObject({
    targets: [
      { workspaceId: "w1", executor: "codex" },
      { workspaceId: null, executor: "claude" },
    ],
  });

  await store.client.libraryComposioConnectOAuth!({
    targets: [{ workspaceId: scopedWsId, executor: "codex" }],
    companionTarget: "none",
  });
  expect(postedCommands.at(-1)).toMatchObject({
    targets: [{ workspaceId: "w1", executor: "codex" }],
    companionTarget: "none",
  });
  // Command routing & scopeReceipt scope sessionId cleanly!
  const receipt = await store.command("computer.session.close", {
    sessionId: `${scopedWsId.split("~")[0]}~cs-9`,
  });
  expect(postedCommands.at(-1)?.sessionId).toBe("cs-9");
  expect(receipt.result?.sessionId).toContain("~cs-9");

  offTree();
  offConv();
  offWsInv();
});

it("deduplicates setObservedAgents across hosts, exposes HostSourceSummary.rttMs, and slims ExecutorInfo in CachedHostTree", async () => {
  const b64u = (bytes: Uint8Array) =>
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));

  const remoteFocusPosts: unknown[] = [];
  const localFocusPosts: unknown[] = [];
  const savedTrees: CachedHostTree[] = [];

  const bloatedExecutor: ExecutorInfo = {
    id: "codex",
    name: "Codex",
    kind: "external",
    protocol: "app-server",
    manifest: {
      id: "codex",
      name: "Codex",
      tagline: "Big static tagline",
      category: "flagship",
      homepage: "https://example.com",
      docsUrl: "https://example.com/docs",
      tier: "tier1",
      authTopology: "single-account",
      supportsIsolatedProfiles: true,
      nativeConfigPaths: ["~/.codex/config.toml"],
      tags: ["coding"],
    },
    readiness: {
      status: "ready",
      version: "1.0.0",
      binary: "/usr/local/bin/codex",
      message: null,
      loginCommand: null,
      models: [{ id: "gpt-5", label: "GPT-5", efforts: ["medium"], defaultEffort: "medium", isDefault: true }],
      provenance: { kind: "standalone_binary", path: "/usr/local/bin/codex", label: "Standalone" },
    },
    auth: {
      topology: "single-account",
      state: "authenticated",
      accounts: [],
      activeAccountId: null,
      canSwitchAccount: false,
      canLogout: false,
      supportsIsolatedProfiles: true,
      methods: [],
      manualCommand: null,
      lastCheckedAt: 1,
    },
    environment: {
      configFiles: [],
      detectedGateway: null,
      detectedCloudAuth: null,
      nativeMcpCount: 0,
      nativeSkillCount: 0,
    },
    capabilities: {
      permissionRequests: true,
      permissionModes: ["ask", "auto"],
      questions: true,
      plans: true,
      cancel: true,
      steer: true,
      resume: true,
      fork: false,
      modelCatalog: true,
    },
  };

  const localSnap: Snapshot = {
    seq: 1,
    host: { id: "local-h", dataEpoch: "ep1", name: "Local", kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [{ id: "p1", name: "Local Proj", personal: false, createdAt: 1 }],
    workspaces: [
      {
        id: "w1",
        projectId: "p1",
        hostId: "local-h",
        name: "Local WS",
        path: "/local",
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ],
    agents: [
      {
        id: "a1",
        workspaceId: "w1",
        title: "Local 1",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "a2",
        workspaceId: "w1",
        title: "Local 2",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    library: [],
  };

  const remoteBinding: RemoteHostBinding = {
    hostId: "remote-h",
    dataEpoch: "ep-r",
    publicKey,
    name: "Remote Box",
    grant: {
      id: "grant-r",
      name: "Desktop",
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      devicePublicKey: publicKey,
      scope: "selected_workspaces",
      workspaceIds: ["rw1"],
      capabilities: ["read"],
      paths: ["lan"],
    },
    routes: [{ kind: "lan", origin: "https://remote.lan.invalid" }],
    mode: "auto",
    token: "B".repeat(43),
  };

  const localClient = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "tok",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(localSnap);
      if (url.pathname === HostAccessRoutes.proof) {
        return Response.json({
          hostId: localSnap.host.id,
          dataEpoch: localSnap.host.dataEpoch,
          instanceId: "local-instance",
          publicKey: "test",
          signature: "test",
          nonce: url.searchParams.get("nonce"),
        });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream<Uint8Array>({}), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname === "/api/events/focus") {
        localFocusPosts.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      }
      if (url.pathname === "/api/workspaces/w1/changes") return Response.json({ branch: "local-main", files: [] });
      return new Response("not found", { status: 404 });
    },
  });

  const remoteFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "remote-h", dataEpoch: "ep-r", instanceId: "inst-r", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    if (url.pathname === "/api/snapshot") {
      return Response.json({
        seq: 1,
        host: { id: "remote-h", dataEpoch: "ep-r", name: "Remote Box", kind: "remote", status: "online", version: "1" },
        executors: [bloatedExecutor],
        projects: [{ id: "rp1", name: "Remote Proj", personal: false, createdAt: 1 }],
        workspaces: [
          {
            id: "rw1",
            projectId: "rp1",
            hostId: "remote-h",
            name: "Remote WS",
            path: "/remote",
            branch: "main",
            primary: true,
            worktree: false,
            role: null,
            unavailable: null,
            archived: false,
            createdAt: 1,
          },
        ],
        agents: [],
        library: [],
      });
    }
    if (url.pathname === "/api/events") {
      return new Response(new ReadableStream<Uint8Array>({}), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.pathname === "/api/events/focus") {
      remoteFocusPosts.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true });
    }
    if (url.pathname === "/api/workspaces/rw1/changes") return Response.json({ branch: "remote-main", files: [] });
    return new Response("not found", { status: 404 });
  };

  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    initialHosts: [{ binding: remoteBinding, enabled: true }],
    saveTree: (_binding, cached) => {
      if (cached) savedTrees.push(cached);
    },
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => {
    const sources = store.getState().hostSources ?? [];
    expect(sources.find((s) => s.local)?.connection).toBe("live");
    expect(sources.find((s) => s.key === "remote-h")?.connection).toBe("live");
  });

  await vi.waitFor(() => {
    const sources = store.getState().hostSources ?? [];
    expect(typeof sources.find((s) => s.local)?.rttMs).toBe("number");
    expect(typeof sources.find((s) => s.key === "remote-h")?.rttMs).toBe("number");
  });

  // CachedHostTree slims ExecutorInfo (omits manifest, auth, environment, readiness.provenance) while staying schema-valid!
  await vi.waitFor(() => expect(savedTrees.length).toBeGreaterThanOrEqual(1));
  const slimmed = CachedHostTree.parse(savedTrees.at(-1));
  const cachedExec = slimmed.tree.executors[0]!;
  expect(cachedExec.manifest).toBeUndefined();
  expect(cachedExec.auth).toBeUndefined();
  expect(cachedExec.environment).toBeUndefined();
  expect(cachedExec.readiness.provenance).toBeUndefined();
  expect(cachedExec.readiness.models).toHaveLength(1);

  // Focusing local tab a1 then switching to local tab a2 sends ZERO focus POSTs to remote host after initial set!
  const localAgents = store.getState().agents;
  const scopedA1 = localAgents.find((a) => a.title === "Local 1")!.id;
  const scopedA2 = localAgents.find((a) => a.title === "Local 2")!.id;
  store.setObservedAgents?.([scopedA1]);
  await vi.waitFor(() => expect(localFocusPosts).toHaveLength(1));
  const remotePostsAfterFirst = remoteFocusPosts.length;
  store.setObservedAgents?.([scopedA2]);
  await vi.waitFor(() => expect(localFocusPosts).toHaveLength(2));
  await new Promise((r) => setTimeout(r, 15));
  expect(remoteFocusPosts.length).toBe(remotePostsAfterFirst);

  // connectionForWorkspace reports live status for owning remote workspace.
  const remoteWs = store.getState().workspaces.find((w) => w.name === "Remote WS")!;
  expect(store.connectionForWorkspace?.(remoteWs.id)).toBe("live");

  const localWsId = localAgents.find((a) => a.title === "Local 1")!.workspaceId;
  store.loadWorkspaceChanges(localWsId);
  store.loadWorkspaceChanges(remoteWs.id);
  await vi.waitFor(() => {
    const rows = store.getState().changesByWorkspace;
    expect(rows[localWsId]?.data?.branch).toBe("local-main");
    expect(rows[remoteWs.id]?.data?.branch).toBe("remote-main");
  });
  const localChanges = store.getState().changesByWorkspace[localWsId];
  store.primeWorkspaceChanges?.(remoteWs.id, { branch: "remote-edited", files: [] });
  expect(store.getState().changesByWorkspace[remoteWs.id]?.data?.branch).toBe("remote-edited");
  expect(store.getState().changesByWorkspace[localWsId]).toBe(localChanges);
});

it("unscopes agent/worktree mentions on command send and re-scopes them on projected conversation items", async () => {
  const snap: Snapshot = {
    seq: 1,
    host: { id: "local-h", dataEpoch: "ep-m", name: "Local", kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [{ id: "p1", name: "Proj", personal: false, createdAt: 1 }],
    workspaces: [
      {
        id: "w1",
        projectId: "p1",
        hostId: "local-h",
        name: "Main",
        path: "/repo",
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
      {
        id: "w2",
        projectId: "p1",
        hostId: "local-h",
        name: "Feature",
        path: "/repo-wt",
        branch: "feat/demo",
        primary: false,
        worktree: true,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ],
    agents: [
      {
        id: "a1",
        workspaceId: "w1",
        title: "Agent One",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "a2",
        workspaceId: "w1",
        title: "Agent Two",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    library: [],
  };

  const posted: Record<string, unknown>[] = [];
  const localClient = createHostClient({
    baseUrl: "http://local.invalid",
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream<Uint8Array>({}), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname === "/api/agents/a1/conversation") {
        const items: Item[] = [
          {
            id: "i1",
            agentId: "a1",
            turnId: "t1",
            order: 0,
            createdAt: 2,
            kind: "user_message",
            text: "See @a2 and @README.md",
            mentions: [
              { kind: "agent", ref: "a2", label: "Agent Two" },
              { kind: "worktree", ref: "w2", label: "Feature" },
              { kind: "file", ref: "README.md", label: "README.md" },
            ],
          },
        ];
        return Response.json({
          agentId: "a1",
          turns: [{ id: "t1", agentId: "a1", index: 1, status: "completed", startedAt: 1, endedAt: 2, message: null }],
          items,
          seq: 1,
        });
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posted.push(body);
        return Response.json({
          commandId: body.commandId ?? "c1",
          type: body.type,
          status: "accepted",
          result: { agentId: "a1" },
          error: null,
          at: 3,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const store = createHostDirectoryStore(localClient, () => {
    throw new Error("no remote");
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => expect(store.getState().agents).toHaveLength(2));
  const [a1, a2] = store.getState().agents;
  const w2 = store.getState().workspaces.find((w) => w.name === "Feature")!;
  expect(a1!.id).toContain("~a1");
  expect(a2!.id).toContain("~a2");
  expect(w2.id).toContain("~w2");

  await store.command("agent.send", {
    agentId: a1!.id,
    text: `Check @${a2!.id} and @README.md`,
    mode: "queue",
    mentions: [
      { kind: "agent", ref: a2!.id, label: "Agent Two" },
      { kind: "worktree", ref: w2.id, label: "Feature" },
      { kind: "file", ref: "README.md", label: "README.md" },
    ],
  });

  expect(posted).toHaveLength(1);
  expect(posted[0]?.text).toBe("Check @a2 and @README.md");
  expect(posted[0]?.mentions).toEqual([
    { kind: "agent", ref: "a2", label: "Agent Two" },
    { kind: "worktree", ref: "w2", label: "Feature" },
    { kind: "file", ref: "README.md", label: "README.md" },
  ]);

  await store.loadConversation(a1!.id);
  const loaded = store.getState().conversations[a1!.id]?.items[0];
  expect(loaded?.kind).toBe("user_message");
  if (loaded?.kind === "user_message") {
    expect(loaded.mentions).toEqual([
      { kind: "agent", ref: a2!.id, label: "Agent Two" },
      { kind: "worktree", ref: w2.id, label: "Feature" },
      { kind: "file", ref: "README.md", label: "README.md" },
    ]);
  }
});

it("routes readAgentContextBundle, scopes fork/carried_context items & Agent fork fields, and unwraps fork/create/carriedContext commands", async () => {
  const pendingFork = {
    sourceNativeRef: { executor: "claude", nativeId: "sess-1" },
    targetSessionId: "sess-2",
    fromNativeTurnId: "nt-1",
    capturedTurnCount: 1,
    createdAt: 10,
  };
  const snap: Snapshot = {
    seq: 1,
    host: { id: "local-h", dataEpoch: "ep-f", name: "Local", kind: "local", status: "online", version: "1.0.0" },
    executors: [],
    projects: [{ id: "p1", name: "Proj", personal: false, createdAt: 1 }],
    workspaces: [
      {
        id: "w1",
        projectId: "p1",
        hostId: "local-h",
        name: "Main",
        path: "/repo",
        branch: "main",
        primary: true,
        worktree: false,
        role: null,
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ],
    agents: [
      {
        id: "a1",
        workspaceId: "w1",
        title: "Origin",
        executor: "codex",
        model: "gpt-5",
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: null,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: "a2",
        workspaceId: "w1",
        title: "Forked",
        executor: "claude",
        model: "claude-sonnet-4-5",
        effort: null,
        permissionMode: "ask",
        parentId: null,
        forkOf: "a1",
        forkMode: "native",
        forkSourceTurnId: "t-1",
        pendingNativeFork: pendingFork,
        state: "idle",
        attention: null,
        unread: false,
        archived: false,
        pinned: false,
        nativeRef: null,
        createdAt: 2,
        updatedAt: 2,
      },
    ],
    library: [],
  };

  const sampleBundle = {
    sourceAgentId: "a1",
    sourceTitle: "Origin",
    sourceExecutor: "codex",
    sourceModel: "gpt-5",
    sourceWorkspaceId: "w1",
    sourceWorkspaceName: "Main",
    sourceBranch: "main",
    upToTurnId: "t-1",
    upToTurnIndex: 1,
    turnCount: 1,
    preset: "standard" as const,
    estimatedTokens: 450,
    truncated: false,
    omittedChars: 0,
    modifiedFiles: ["src/index.ts"],
    referencedFiles: [],
    previewLines: ["Summary line"],
    markdown: "# Context\n\nSummary line",
    createdAt: 50,
  };

  const bundleUrls: string[] = [];
  const posted: Record<string, unknown>[] = [];
  const localClient = createHostClient({
    baseUrl: "http://local.invalid",
    fetch: async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.pathname === "/api/snapshot") return Response.json(snap);
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream<Uint8Array>({}), {
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.pathname === "/api/agents/a1/context-bundle") {
        bundleUrls.push(url.toString());
        return Response.json(sampleBundle);
      }
      if (url.pathname === "/api/agents/a2/conversation") {
        const items: Item[] = [
          {
            id: "i-fm",
            agentId: "a2",
            turnId: "t-0",
            order: 0,
            createdAt: 2,
            kind: "fork_marker",
            sourceAgentId: "a1",
            sourceTitle: "Origin",
            sourceTurnIndex: 1,
            forkMode: "context_carry",
            reason: "cross_executor",
          },
          {
            id: "i-cc",
            agentId: "a2",
            turnId: "t-0",
            order: 1,
            createdAt: 3,
            kind: "carried_context",
            bundle: sampleBundle,
            reason: "cross_executor",
            deliveryStatus: "injected",
            injectedTurnId: "t-2",
          },
        ];
        return Response.json({
          agentId: "a2",
          turns: [{ id: "t-0", agentId: "a2", index: 0, status: "completed", startedAt: 2, endedAt: 3, message: null }],
          items,
          seq: 1,
        });
      }
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        posted.push(body);
        const result =
          body.type === "agent.fork" ? { agentId: "a3", forkOf: "a1", forkMode: "context_carry" } : { agentId: "a4" };
        return Response.json({
          commandId: body.commandId ?? "c1",
          status: "accepted",
          result,
          error: null,
          at: 4,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const store = createHostDirectoryStore(
    localClient,
    () => {
      throw new Error("no remote");
    },
    {
      initialHosts: [source("host-b")],
    },
  );
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => expect(store.getState().agents).toHaveLength(2));
  const [a1, a2] = store.getState().agents;
  const localWs = store.getState().workspaces.find((w) => w.name === "Main")!;
  const remoteWs = store.getState().workspaces.find((w) => w.name === "Workspace")!;
  const localPrefix = a1!.id.split("~")[0]!;
  const remotePrefix = remoteWs.id.split("~")[0]!;

  // 1. Agent projection preserves forkMode & pendingNativeFork and scopes forkSourceTurnId!
  expect(a2!.forkOf).toBe(a1!.id);
  expect(a2!.forkMode).toBe("native");
  expect(a2!.forkSourceTurnId).toBe(`${localPrefix}~t-1`);
  expect(a2!.pendingNativeFork).toEqual({
    ...pendingFork,
    sourceNativeRef: { executor: a2!.executor, nativeId: "sess-1" },
  });

  // 2. readAgentContextBundle unwraps scoped agentId/upToTurnId/targetExecutor and re-scopes returned IDs!
  const bundle = await store.client.readAgentContextBundle!(a1!.id, {
    upToTurnId: `${localPrefix}~t-1`,
    preset: "standard",
    targetExecutor: `${localPrefix}~claude`,
    targetModel: "claude-sonnet-4-5",
  });
  expect(bundle.sourceAgentId).toBe(a1!.id);
  expect(bundle.sourceWorkspaceId).toBe(localWs.id);
  expect(bundle.upToTurnId).toBe(`${localPrefix}~t-1`);
  const reqUrl = new URL(bundleUrls[0]!);
  expect(reqUrl.searchParams.get("upToTurnId")).toBe("t-1");
  expect(reqUrl.searchParams.get("targetExecutor")).toBe("claude");
  expect(reqUrl.searchParams.get("targetModel")).toBe("claude-sonnet-4-5");

  // Also reachable via store.directory.readAgentContextBundle and rejects cross-Host upToTurnId!
  const dirBundle = await store.directory.readAgentContextBundle!(a1!.id, { upToTurnId: "t-1" });
  expect(dirBundle.sourceAgentId).toBe(a1!.id);
  await expect(
    store.client.readAgentContextBundle!(a1!.id, { upToTurnId: `${remotePrefix}~t-9` }),
  ).rejects.toMatchObject({ code: "cross_host_resource" });

  // 3. Conversation Item scoping scopes fork_marker and carried_context IDs!
  await store.loadConversation(a2!.id);
  const convItems = store.getState().conversations[a2!.id]?.items ?? [];
  expect(convItems[0]).toMatchObject({ kind: "fork_marker", agentId: a2!.id, sourceAgentId: a1!.id });
  expect(convItems[1]).toMatchObject({
    kind: "carried_context",
    agentId: a2!.id,
    injectedTurnId: `${localPrefix}~t-2`,
    bundle: {
      sourceAgentId: a1!.id,
      sourceWorkspaceId: localWs.id,
      upToTurnId: `${localPrefix}~t-1`,
    },
  });

  // 4. Command unwrapping for agent.fork, agent.create (carriedContext), and agent.carriedContext.update!
  const forkReceipt = await store.command("agent.fork", {
    agentId: a1!.id,
    fromTurnId: `${localPrefix}~t-1`,
    mode: "context_carry",
    contextPreset: "compact",
    targetExecutor: `${localPrefix}~claude`,
    targetModel: "claude-sonnet-4-5",
  });
  expect(posted[0]).toMatchObject({
    type: "agent.fork",
    agentId: "a1",
    fromTurnId: "t-1",
    mode: "context_carry",
    contextPreset: "compact",
    targetExecutor: "claude",
    targetModel: "claude-sonnet-4-5",
  });
  expect(forkReceipt.result).toEqual({
    agentId: `${localPrefix}~a3`,
    forkOf: `${localPrefix}~a1`,
    forkMode: "context_carry",
  });

  await store.command("agent.create", {
    workspaceId: localWs.id,
    executor: `${localPrefix}~codex`,
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    text: "Continue task",
    mentions: [],
    carriedContext: {
      sourceAgentId: a1!.id,
      upToTurnId: `${localPrefix}~t-1`,
      preset: "compact",
    },
  });
  expect(posted[1]).toMatchObject({
    type: "agent.create",
    workspaceId: "w1",
    executor: "codex",
    carriedContext: {
      sourceAgentId: "a1",
      upToTurnId: "t-1",
      preset: "compact",
    },
  });

  await store.command("agent.carriedContext.update", {
    agentId: a2!.id,
    itemId: `${localPrefix}~i-cc`,
    preset: "full",
    markdown: "# Updated",
    skipContext: true,
  });
  expect(posted[2]).toMatchObject({
    type: "agent.carriedContext.update",
    agentId: "a2",
    itemId: "i-cc",
    preset: "full",
    markdown: "# Updated",
    skipContext: true,
  });

  await store.command("agent.switchExecutor", {
    agentId: a1!.id,
    executor: `${localPrefix}~claude`,
    model: "claude-sonnet-4-5",
    permissionMode: "auto",
    contextPreset: "compact",
  });
  expect(posted[3]).toMatchObject({
    type: "agent.switchExecutor",
    agentId: "a1",
    executor: "claude",
    model: "claude-sonnet-4-5",
    permissionMode: "auto",
    contextPreset: "compact",
  });
});

it("keeps Live target selection tied to the original Host across disconnect, removal and re-pairing", async () => {
  const row = { ...source("studio"), enabled: true };
  const network = vi.fn(async () => new Response(null, { status: 404 }));
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid", fetch: network }),
    () => network,
    {
      initialHosts: [row],
    },
  );
  cleanup.push(() => store.dispose?.());
  const client = store.directory.computerForHost!("studio")!;
  const opts = { mode: "live", liveSubMode: "guide" } as const;
  await expect(client.openSession("window:1", { ...opts, hostKey: "local" })).rejects.toMatchObject({
    code: "cross_host_resource",
  });
  await store.directory.connect("studio", false);
  await expect(client.openSession("window:1", opts)).rejects.toMatchObject({ code: "host_disconnected" });
  await store.directory.remove("studio");
  await expect(store.client.computer.openSession("window:1", { ...opts, hostKey: "studio" })).rejects.toMatchObject({
    code: "host_resource_missing",
  });
  await store.directory.add(source("studio", "replacement").binding);
  await expect(client.openSession("window:1", opts)).rejects.toMatchObject({ code: "host_resource_missing" });
  expect(network).not.toHaveBeenCalled();
});

it("keeps a workspace on the primary Host from being routed to an Agent on another Host", async () => {
  const network = vi.fn(async () => new Response(null, { status: 404 }));
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid", fetch: network }),
    () => network,
    {
      initialHosts: ["primary", "other"].map((id) => ({ ...source(id), enabled: true })),
      remoteOnly: true,
    },
  );
  cleanup.push(() => store.dispose?.());
  const workspaceId = store.getState().workspaces.find((w) => w.hostId === "primary")!.id;
  const agentId = `${store.getState().hostSources!.find((host) => host.key === "other")!.reference}~agent`;
  await expect(store.client.computer.openSession("window:1", { hostKey: "other", workspaceId })).rejects.toMatchObject({
    code: "cross_host_resource",
  });
  await expect(
    store.client.computer.openSession("window:1", { mode: "live", workspaceId, agentId }),
  ).rejects.toMatchObject({ code: "cross_host_resource" });
  expect(network).not.toHaveBeenCalled();
});

it("routes multi-Host Computer sessions, computerForHost, sourceForComputerSession, and bidirectional clipboard to the owning remote Host", async () => {
  const b64u = (bytes: Uint8Array) =>
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));

  const localCalls: string[] = [];
  const remoteCalls: string[] = [];
  const openedSessions: unknown[] = [];
  let remoteClipboardText = "initial-remote-secret";

  const localClient = createHostClient({
    baseUrl: "http://local.invalid",
    fetch: async (input) => {
      const url = new URL(String(input));
      localCalls.push(url.pathname);
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 1,
          host: { id: "local-h", dataEpoch: "ep1", name: "Local Mac", kind: "local", status: "online", version: "1" },
          executors: [],
          projects: [],
          workspaces: [],
          agents: [],
          library: [],
          computerSessions: [],
        });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/api/computer/status") {
        return Response.json({
          available: true,
          platform: "darwin",
          arch: "arm64",
          daemonRunning: true,
          encoder: "videotoolbox",
          permissions: { accessibility: "granted", screenRecording: "granted" },
          capabilities: { webrtc: true, h265: true, overlay: true },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const remoteBinding: RemoteHostBinding = {
    hostId: "host-studio",
    dataEpoch: "ep-studio",
    publicKey,
    name: "Mac Studio",
    grant: {
      id: "grant-studio",
      name: "iPhone",
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      devicePublicKey: publicKey,
      scope: "all_workspaces",
      workspaceIds: [],
      capabilities: ["read", "computer"],
      paths: ["lan"],
    },
    routes: [{ kind: "lan", origin: "https://studio.lan.invalid" }],
    mode: "auto",
    token: "R".repeat(43),
  };

  const remoteSession = {
    id: "cs-remote-1",
    targetId: "display:2",
    target: {
      id: "display:2",
      kind: "display",
      label: "Studio Display",
      detail: "1920×1080",
      appName: null,
      pid: null,
      windowId: null,
      displayId: 2,
      bounds: { x: 0, y: 0, width: 1920, height: 1080, scale: 2 },
      spaceId: null,
      onCurrentSpace: true,
      backgroundCapable: true,
      geometryEpoch: 1,
    },
    workspaceId: null,
    agentId: null,
    state: "observing",
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    qualityPreset: "auto",
    transport: "webrtc",
    handoff: null,
    recordingPath: null,
    createdAt: 1,
    updatedAt: 1,
  };

  const remoteFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    remoteCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "host-studio", dataEpoch: "ep-studio", instanceId: "inst-studio", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    if (url.pathname === "/api/snapshot") {
      return Response.json({
        seq: 1,
        host: {
          id: "host-studio",
          dataEpoch: "ep-studio",
          name: "Mac Studio",
          kind: "remote",
          status: "online",
          version: "1",
        },
        executors: [],
        projects: [],
        workspaces: [],
        agents: [],
        library: [],
        computerSessions: [remoteSession],
      });
    }
    if (url.pathname === "/api/events") {
      return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
    }
    if (url.pathname === "/api/computer/status") {
      return Response.json({
        available: true,
        platform: "darwin",
        arch: "arm64",
        daemonRunning: true,
        encoder: "videotoolbox",
        permissions: { accessibility: "granted", screenRecording: "granted" },
        capabilities: { webrtc: true, h265: true, overlay: true },
      });
    }
    if (url.pathname === "/api/computer/targets") {
      return Response.json([remoteSession.target]);
    }
    if (url.pathname === "/api/computer/sessions/cs-remote-1/barge-in" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({
        reason: "vad_speech_onset",
        speech: { liveRunId: "run-remote", pendingCommandId: "previous-command" },
      });
      return Response.json({ ok: true, sessionId: remoteSession.id, paused: false });
    }
    if (url.pathname === "/api/computer/sessions/cs-remote-1/live-loop/instruction" && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ liveRunId: "run-remote", commandId: "instruction-remote", text: "Explain" });
      return Response.json({
        sessionId: remoteSession.id,
        liveRunId: body.liveRunId,
        running: true,
        state: "listening",
        requestedProvider: "open_vlm",
        effectiveProvider: "open_vlm",
        model: "example",
        degradedReason: null,
        startedAt: Date.now(),
        lastFrameSeq: 1,
        framesSent: 1,
        audioChunksSent: 0,
        actionsExecuted: 0,
        lastTranscript: null,
        lastError: null,
        instructionsSent: 1,
      });
    }
    if (url.pathname === "/api/computer/sessions" && init?.method === "POST") {
      openedSessions.push(JSON.parse(String(init.body)));
      return Response.json({ ...remoteSession, id: "cs-remote-2" }, { status: 201 });
    }
    if (url.pathname === "/api/computer/sessions/cs-remote-1/emergency-stop") {
      const { requestId } = JSON.parse(String(init?.body));
      return Response.json({
        requestId,
        sessionId: requestId === "mismatch" ? "different" : "cs-remote-1",
        state: "stopped",
        stoppedCount: 1,
      });
    }
    if (url.pathname === "/api/computer/sessions/cs-remote-1/clipboard" && (!init?.method || init.method === "GET")) {
      return Response.json({
        supported: true,
        text: remoteClipboardText,
        concealed: false,
        types: ["public.utf8-plain-text"],
      });
    }
    if (url.pathname === "/api/computer/sessions/cs-remote-1/clipboard" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { text: string };
      remoteClipboardText = body.text;
      return Response.json({
        supported: true,
        writtenType: "public.utf8-plain-text",
        types: ["public.utf8-plain-text"],
      });
    }
    return new Response("not found", { status: 404 });
  };

  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    initialHosts: [{ binding: remoteBinding, enabled: true }],
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => expect(store.getState().computerSessions).toHaveLength(1));
  const scopedSess = store.getState().computerSessions![0]!;
  expect(scopedSess.id).toContain("~cs-remote-1");

  // 1. sourceForComputerSession resolves owning remote Host even when workspaceId is null
  const owningSource = store.directory.sourceForComputerSession!(scopedSess.id);
  expect(owningSource?.name).toBe("Mac Studio");
  expect(owningSource?.local).toBe(false);

  // 2. computerForHost returns a cached Host-scoped client whose openSession & status hit ONLY the remote Host
  const remoteKey = owningSource!.key;
  const scopedComp = store.directory.computerForHost!(remoteKey);
  expect(scopedComp).toBeTruthy();
  expect(store.directory.computerForHost!(remoteKey)).toBe(scopedComp); // WeakMap cached
  const remoteTargets = await scopedComp!.listTargets();
  expect(remoteTargets).toHaveLength(1);
  expect(remoteTargets[0]!.label).toBe("Studio Display");

  for (const computer of [scopedComp!, store.client.computer]) {
    const stopped = await computer.triggerBargeIn(scopedSess.id, "vad_speech_onset", undefined, {
      liveRunId: "run-remote",
      pendingCommandId: "previous-command",
    });
    expect(stopped.sessionId).toBe(scopedSess.id);
  }
  expect(localCalls.some((path) => path.endsWith("/barge-in"))).toBe(false);

  expect(await scopedComp!.emergencyStop(scopedSess.id, "stop", undefined, "request-1")).toEqual({
    sessionId: scopedSess.id,
    requestId: "request-1",
    state: "stopped",
    stoppedCount: 1,
  });
  const invalid = await store.client.computer.emergencyStop(scopedSess.id, "stop", undefined, "mismatch");
  expect(invalid.state).toBe("unconfirmed");
  expect(invalid.sessionId).toBeUndefined();
  for (const bad of ["all", "%61ll", ""]) {
    const invalidId = scopedSess.id.replace("~cs-remote-1", `~${bad}`);
    await expect(scopedComp!.emergencyStop(invalidId, "stop")).rejects.toThrow();
  }
  expect(remoteCalls.filter((p) => p.endsWith("/emergency-stop"))).toEqual([
    "POST /api/computer/sessions/cs-remote-1/emergency-stop",
    "POST /api/computer/sessions/cs-remote-1/emergency-stop",
  ]);
  expect(localCalls.some((p) => p.endsWith("/emergency-stop"))).toBe(false);
  const openedViaScoped = await scopedComp!.openSession("display:2");
  expect(openedViaScoped.id).toContain("~cs-remote-2");
  expect(localCalls).not.toContain("/api/computer/sessions");

  // 3. openSession({ hostKey }) via root store.client.computer routes cleanly to the remote Host
  const openedViaHostKey = await store.client.computer.openSession("display:2", { hostKey: remoteKey });
  expect(openedViaHostKey.id).toContain("~cs-remote-2");
  const live = { mode: "live", workspaceId: "w1", agentId: "a1" } as const;
  const prefix = owningSource!.reference;
  for (const opts of [
    { ...live, hostKey: remoteKey },
    { ...live, workspaceId: `${prefix}~w1`, agentId: `${prefix}~a1` },
  ]) {
    const session = await store.client.computer.openSession("display:2", opts);
    expect(session.id).toBe(`${prefix}~cs-remote-2`);
    expect(openedSessions.at(-1)).toEqual({ targetId: "display:2", ...live });
  }
  expect(localCalls).not.toContain("/api/computer/sessions");

  // 4. Bidirectional clipboard routes unscoped session ID strictly to owning remote Host
  const writeRes = await store.client.computer.writeClipboard!(scopedSess.id, "hello from iPhone");
  expect(writeRes).toEqual({
    supported: true,
    writtenType: "public.utf8-plain-text",
    types: ["public.utf8-plain-text"],
  });
  const readRes = await store.client.computer.readClipboard!(scopedSess.id);
  expect(readRes.text).toBe("hello from iPhone");
  expect(readRes.concealed).toBe(false);
  expect(remoteCalls).toContain("POST /api/computer/sessions/cs-remote-1/clipboard");
  expect(remoteCalls).toContain("GET /api/computer/sessions/cs-remote-1/clipboard");
  expect(localCalls).not.toContain("/api/computer/sessions/cs-remote-1/clipboard");
  const input = { liveRunId: "run-remote", commandId: "instruction-remote", text: "Explain" };
  for (const target of [scopedComp!, store.client.computer]) {
    const sent = await target.sendLiveInstruction!(scopedSess.id, input);
    expect(sent).toMatchObject({ sessionId: scopedSess.id, liveRunId: input.liveRunId, instructionsSent: 1 });
  }
  expect(localCalls.some((path) => path.includes("/live-loop/instruction"))).toBe(false);
});

it("supports remoteOnly mode without local 401 leakage, routes fallbacks to primary remote, exposes safe summary fields, and manages aliases across re-pairs", async () => {
  const b64u = (bytes: Uint8Array) =>
    btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicKey = b64u(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));

  const localFetch = vi.fn(async () => {
    throw new Error("local client should NEVER be called in remoteOnly mode");
  });
  const localClient = createHostClient({ baseUrl: "https://mobile-no-local.invalid", fetch: localFetch });

  const remoteBinding: RemoteHostBinding = {
    hostId: "host-remote-mobile",
    dataEpoch: "ep-m",
    publicKey,
    name: "Mac Studio",
    alias: "My Desk Mac",
    grant: {
      id: "grant-m1",
      name: "iPhone",
      expiresAt: Date.now() + 60_000,
      revokedAt: null,
      devicePublicKey: publicKey,
      scope: "full",
      workspaceIds: [],
      capabilities: ["read", "operate", "admin"],
      paths: ["lan", "tailscale", "relay"],
    },
    routes: [
      { kind: "lan", origin: "https://studio.local:4317" },
      { kind: "tailscale", origin: "https://studio.tailnet.ts.net:4317" },
      {
        kind: "relay",
        origin: "wss://relay.example.invalid",
        hostPublicKey: "H".repeat(43),
        accessToken: "S".repeat(43),
      },
    ],
    mode: "tailscale",
    token: "C".repeat(43),
  };

  let savedPrefs = {
    version: 1 as const,
    updatedAt: 100,
    data: { locale: "zh-CN", theme: "forest" },
  };
  const remoteCalls: string[] = [];
  const savedRowsHistory: unknown[] = [];

  const remoteFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    remoteCalls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "host-remote-mobile", dataEpoch: "ep-m", instanceId: "inst-m", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    if (url.pathname === "/api/snapshot") {
      return Response.json({
        seq: 1,
        host: {
          id: "host-remote-mobile",
          dataEpoch: "ep-m",
          name: "Mac Studio",
          kind: "remote",
          status: "online",
          version: "1",
        },
        executors: [],
        projects: [],
        workspaces: [],
        agents: [],
        library: [],
        userPreferences: savedPrefs,
      });
    }
    if (url.pathname === "/api/events") {
      return new Response(new ReadableStream<Uint8Array>({}), {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (url.pathname === "/api/host/fs/list") {
      return Response.json({ path: "/Users/dev", parent: "/Users", home: "/Users/dev", entries: [], truncated: false });
    }
    if (url.pathname === "/api/preferences" && (!init?.method || init.method === "GET")) {
      return Response.json(savedPrefs);
    }
    if (url.pathname === "/api/preferences" && init?.method === "PUT") {
      savedPrefs = JSON.parse(String(init.body));
      return Response.json(savedPrefs);
    }
    if (url.pathname === "/api/skills") return Response.json([]);
    if (url.pathname === "/api/profiles") return Response.json([]);
    if (url.pathname === "/api/suites") return Response.json([]);
    if (url.pathname === "/api/host-extensions") return Response.json([]);
    if (url.pathname === "/api/commands") {
      const body = JSON.parse(String(init?.body)) as { commandId: string };
      return Response.json({
        commandId: body.commandId,
        status: "accepted",
        result: { projectId: "p-new" },
        error: null,
        at: 2,
      });
    }
    return new Response("not found", { status: 404 });
  };

  // 1. Empty remoteOnly store starts cleanly with zero local calls and safe fallback reads
  const emptyStore = createHostDirectoryStore(localClient, () => remoteFetch, { remoteOnly: true });
  cleanup.push(() => emptyStore.dispose?.());
  emptyStore.start();
  expect(emptyStore.getState().hostSources).toEqual([]);
  expect(emptyStore.getState().host).toBeNull();
  expect(emptyStore.getState().connection).toBe("reconnecting");
  expect(emptyStore.getState().connectionError).toBeNull();
  expect(emptyStore.client.deviceAccess).toBeUndefined();
  await expect(emptyStore.client.getPreferences!()).resolves.toBeNull();
  await expect(emptyStore.client.listSkills!()).resolves.toEqual([]);
  await expect(emptyStore.client.listDirectories!()).rejects.toMatchObject({ status: 503, code: "host_disconnected" });
  expect(localFetch).not.toHaveBeenCalled();

  // 2. Remote-only store with one live remote host routes all fallbacks to primary remote
  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    remoteOnly: true,
    initialHosts: [{ binding: remoteBinding, enabled: true }],
    saveBindings: async (rows) => {
      savedRowsHistory.push(rows);
    },
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));
  expect(localFetch).not.toHaveBeenCalled();
  expect(store.getState().hostSources).toHaveLength(1);
  expect(store.getState().userPreferences).toEqual(savedPrefs);

  // Verify safe HostSourceSummary extensions (alias, publicKey, routeEndpoints without secrets!)
  const summary = store.getState().hostSources![0]!;
  expect(summary.local).toBe(false);
  expect(summary.alias).toBe("My Desk Mac");
  expect(summary.allowNatTraversal).toBe(true);
  await store.directory.setNatTraversal?.("host-remote-mobile", false);
  expect(store.getState().hostSources?.[0]?.allowNatTraversal).toBe(false);
  expect(savedRowsHistory.at(-1)).toMatchObject([{ binding: { allowNatTraversal: false } }]);
  expect(summary.publicKey).toBe(publicKey);
  expect(summary.routeEndpoints).toEqual([
    { kind: "lan", origin: "https://studio.local:4317" },
    { kind: "tailscale", origin: "https://studio.tailnet.ts.net:4317" },
    { kind: "relay", origin: "wss://relay.example.invalid" },
  ]);
  for (const ep of summary.routeEndpoints ?? []) {
    expect("accessToken" in ep).toBe(false);
    expect("hostPublicKey" in ep).toBe(false);
  }

  // Fallback methods route to primary remote host
  const dirs = await store.client.listDirectories!("/Users/dev");
  expect(dirs.path).toBe("/Users/dev");
  const prefs = await store.client.getPreferences!();
  expect(prefs?.updatedAt).toBe(100);
  const updated = await store.client.updatePreferences!({ ...savedPrefs, updatedAt: 200 });
  expect(updated.updatedAt).toBe(200);
  await expect(store.client.listSkills!()).resolves.toEqual([]);
  await expect(store.client.listProfiles!()).resolves.toEqual([]);
  await expect(store.client.listSuites!()).resolves.toEqual([]);
  await expect(store.client.listHostExtensions!()).resolves.toEqual([]);

  // Unscoped command (no `~` ID) routes to primary remote host instead of local
  const receipt = await store.command("project.create", { name: "New Project" });
  expect(receipt.result?.projectId).toContain("~p-new");
  expect(remoteCalls).toContain("GET /api/host/fs/list");
  expect(remoteCalls).toContain("PUT /api/preferences");
  expect(remoteCalls).toContain("POST /api/commands");
  expect(localFetch).not.toHaveBeenCalled();

  // setAlias updates immediately, trims, persists, and clears on null/whitespace
  let notifications = 0;
  const unsub = store.subscribe(() => notifications++);
  await store.directory.setAlias("host-remote-mobile", "  Studio Pro  ");
  expect(store.getState().hostSources![0]?.alias).toBe("Studio Pro");
  expect(notifications).toBeGreaterThanOrEqual(1);

  // Re-pairing (directory.add replacing same hostId) preserves alias & valid mode!
  const repairedBinding: RemoteHostBinding = {
    ...remoteBinding,
    alias: undefined,
    mode: "auto",
    token: "D".repeat(43),
    grant: { ...remoteBinding.grant, id: "grant-m2" },
  };
  delete (repairedBinding as { alias?: string }).alias;
  await store.directory.add(repairedBinding, true);
  expect(store.getState().hostSources![0]?.alias).toBe("Studio Pro");
  expect(store.getState().hostSources![0]?.mode).toBe("tailscale");
  expect(store.getState().hostSources![0]?.allowNatTraversal).toBe(false);

  // Re-pairing when old mode is no longer in new routes falls back to "auto" while still preserving alias
  const lanOnlyRepair: RemoteHostBinding = {
    ...repairedBinding,
    token: "E".repeat(43),
    routes: [{ kind: "lan", origin: "https://studio.local:4317" }],
    grant: { ...remoteBinding.grant, id: "grant-m3", paths: ["lan"] },
  };
  await store.directory.add(lanOnlyRepair, true);
  expect(store.getState().hostSources![0]?.alias).toBe("Studio Pro");
  expect(store.getState().hostSources![0]?.mode).toBe("auto");

  // Clearing alias with null removes it cleanly
  await store.directory.setAlias("host-remote-mobile", null);
  expect(store.getState().hostSources![0]?.alias).toBeUndefined();
  expect(savedRowsHistory.length).toBeGreaterThanOrEqual(4);
  unsub();
});

it("projects one native session identity across cached trees, snapshots, details and conversations", async () => {
  const nativeId = "thread~42/%25:AbC";
  const current = { executor: "custom:review", nativeId };
  const prior = { executor: "codex", nativeId };
  const agent: Agent = {
    id: "a-review",
    workspaceId: "same-workspace",
    title: "Review",
    executor: current.executor,
    model: null,
    effort: null,
    permissionMode: "ask",
    parentId: null,
    forkOf: null,
    state: "idle",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    createdAt: 1,
    updatedAt: 2,
    nativeRef: current,
    nativeSessions: [current, prior].map((ref) => ({ ...ref, lastSyncedTurnIndex: 1, updatedAt: 2, resumable: true })),
    pendingExecutorSwitch: {
      fromExecutor: prior.executor,
      fromModel: null,
      fromEffort: null,
      fromPermissionMode: "ask",
      fromNativeRef: prior,
      resumeTargetRef: current,
      itemId: "i-switch",
      createdAt: 2,
      fromPendingNativeFork: { sourceNativeRef: prior, targetSessionId: "target", capturedTurnCount: 1, createdAt: 1 },
    },
  };
  const local = source("first");
  const remote = source("second");
  remote.cached!.tree.agents = [agent];
  const posted: unknown[] = [];
  const client = createHostClient({
    baseUrl: "https://local.invalid",
    fetch: async (input, init) => {
      switch (new URL(String(input)).pathname) {
        case "/api/snapshot":
          return Response.json({ ...local.cached!.tree, agents: [agent], seq: 1, library: [] });
        case "/api/agents/a-review":
          return Response.json(agent);
        case "/api/agents/a-review/conversation":
          return Response.json({ agentId: agent.id, agent, turns: [], items: [], seq: 1 });
        case "/api/events":
          return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        case "/api/commands": {
          const command = JSON.parse(String(init?.body));
          posted.push(command);
          return Response.json({ commandId: command.commandId, status: "accepted", result: {}, error: null, at: 4 });
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  const store = createHostDirectoryStore(client, () => fetch, { initialHosts: [remote] });
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().agents).toHaveLength(2));
  const [first, second] = store.getState().agents;
  expect(first!.executor).not.toEqual(second!.executor);
  const detail = await store.client.agentById!(first!.id);
  const conversation = await store.client.conversation(first!.id);
  for (const a of [first!, second!, detail, conversation.agent!]) {
    const prefix = a.id.split("~")[0];
    expect(a.executor).toBe(`${prefix}~custom%3Areview`);
    expect(a.nativeRef).toEqual({ executor: a.executor, nativeId });
    expect(a.nativeSessions?.[0]).toMatchObject(a.nativeRef!);
    const old = { executor: `${prefix}~codex`, nativeId };
    expect(a.nativeSessions?.[1]).toMatchObject(old);
    expect(a.pendingExecutorSwitch).toMatchObject({
      fromExecutor: old.executor,
      fromNativeRef: old,
      resumeTargetRef: a.nativeRef,
      fromPendingNativeFork: { sourceNativeRef: old, targetSessionId: "target" },
    });
  }
  expect(agent.nativeRef?.executor).toBe("custom:review");
  const input = { workspaceId: first!.workspaceId, nativeRef: detail.nativeRef!, permissionMode: "ask" as const };
  await store.command("agent.importNativeSession", input);
  expect(posted).toMatchObject([{ workspaceId: agent.workspaceId, nativeRef: current }]);
  await expect(
    store.command("agent.importNativeSession", { ...input, nativeRef: second!.nativeRef! }),
  ).rejects.toMatchObject({ code: "cross_host_resource" });
  expect(posted).toHaveLength(1);
});

it("scopes nativeSubagent.ownerAgentId and subagent item childAgentId for remote Hosts", async () => {
  const remoteAgent: Agent = {
    id: "a-parent",
    workspaceId: "w-1",
    title: "Parent",
    executor: "claude",
    model: null,
    effort: null,
    permissionMode: "auto",
    parentId: null,
    forkOf: null,
    state: "idle",
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 1,
    updatedAt: 1,
  };
  const remoteChild: Agent = {
    ...remoteAgent,
    id: "a-sub",
    title: "Child Subagent",
    parentId: "a-parent",
    nativeSubagent: {
      nativeId: "tu-sub-1",
      ownerAgentId: "a-parent",
      parentToolCallId: "tu-sub-1",
      role: "explore",
    },
    state: "done",
  };
  const subItem: Item = {
    id: "i-sub-1",
    agentId: "a-parent",
    turnId: "t-1",
    order: 1,
    createdAt: 2,
    kind: "subagent",
    subagentId: "tu-sub-1",
    childAgentId: "a-sub",
    parentToolCallId: "tu-sub-1",
    title: "Child Subagent",
    role: "explore",
    status: "completed",
    summary: "Done",
  };

  const localClient = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "tok",
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 1,
          host: { id: "host-local", name: "Local", kind: "local", status: "online", version: "1" },
          executors: [],
          projects: [{ id: "p1", name: "P", personal: false, createdAt: 1 }],
          workspaces: [
            {
              id: "w-1",
              projectId: "p1",
              hostId: "host-local",
              name: "WS",
              path: "/repo",
              branch: "main",
              primary: true,
              worktree: false,
              role: null,
              unavailable: null,
              archived: false,
              createdAt: 1,
            },
          ],
          agents: [remoteAgent, remoteChild],
          library: [],
        });
      }
      if (url.pathname === "/api/agents/a-parent/conversation") {
        return Response.json({
          agentId: "a-parent",
          turns: [
            { id: "t-1", agentId: "a-parent", index: 1, status: "completed", startedAt: 1, endedAt: 3, message: null },
          ],
          items: [subItem],
          seq: 1,
        });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream({}), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const store = createHostDirectoryStore(localClient, () => async () => new Response(null, { status: 404 }), {
    initialHosts: [source("host-sub-remote")],
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => expect(store.getState().agents.some((a) => a.title === "Child Subagent")).toBe(true));
  const projectedParent = store.getState().agents.find((a) => a.title === "Parent")!;
  const projectedChild = store.getState().agents.find((a) => a.title === "Child Subagent")!;
  expect(projectedParent.id).toContain("~a-parent");
  expect(projectedChild.parentId).toBe(projectedParent.id);
  expect(projectedChild.nativeSubagent?.ownerAgentId).toBe(projectedParent.id);

  await store.loadConversation(projectedParent.id);
  const conv = store.getConversation!(projectedParent.id);
  const projectedItem = conv?.items.find((i) => i.kind === "subagent");
  expect(projectedItem?.kind).toBe("subagent");
  if (projectedItem?.kind === "subagent") {
    expect(projectedItem.childAgentId).toBe(projectedChild.id);
  }
});

it("keeps other Hosts responsive and resumes the live cursor when manually switching paths", async () => {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const base64 = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const publicKey = base64(await crypto.subtle.exportKey("spki", pair.publicKey));
  const a = source("switch-a");
  const b = source("switch-b");
  for (const row of [a, b]) {
    row.enabled = true;
    row.binding.publicKey = publicKey;
    row.binding.grant.paths.push("tailscale");
    row.binding.routes.push({ kind: "tailscale", origin: "https://peer.ts.net" });
    row.binding.mode = "lan";
  }
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const records: string[] = [];
  const saved: string[] = [];
  let saveFails = false;
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid" }),
    (route, hostId) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        records.push(`${hostId}:proof:${route.kind}`);
        if (hostId === a.binding.hostId && route.kind === "tailscale") await pending;
        const nonce = url.searchParams.get("nonce")!;
        const identity = { hostId, dataEpoch: "epoch", instanceId: hostId, publicKey };
        const signature = base64(
          await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
        );
        return Response.json({ ...identity, nonce, signature, sessionOk: true });
      }
      if (url.pathname === "/api/snapshot") {
        records.push(`${hostId}:snapshot`);
        return Response.json({ ...source(hostId).cached.tree, seq: 42, library: [] });
      }
      if (url.pathname === "/api/events") {
        records.push(`${hostId}:events:${route.kind}:${url.searchParams.get("since")}`);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (hostId === "switch-a" && route.kind === "lan") {
              controller.enqueue(
                new TextEncoder().encode('id: 43\nevent: host\ndata: {"seq":43,"type":"host.cursor"}\n\n'),
              );
            }
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ ok: true });
    },
    {
      remoteOnly: true,
      initialHosts: [a, b],
      async saveBinding(key, row) {
        if (saveFails) throw new Error("storage busy");
        saved.push(`${key}:${row?.binding.mode}`);
      },
    },
  );
  cleanup.push(() => {
    unblock();
    store.dispose?.();
  });
  const first = () => store.getState().hostSources?.find((s) => s.key === "switch-a");
  store.start();
  await vi.waitFor(() => expect(store.getState().hostSources?.filter((s) => s.connection === "live")).toHaveLength(2));
  const states: string[] = [];
  const stop = store.subscribe(() => states.push(first()?.connection ?? "absent"));
  cleanup.push(stop);
  // Mobile scopes its periodic check to a single Host. A keyed check should
  // still reuse recent activity and respect the user's LAN-only preference.
  const count = records.length;
  await store.directory.recheck("switch-b", { reason: "periodic" });
  expect(records).toHaveLength(count);
  const switching = store.directory.setMode("switch-a", "tailscale");
  await vi.waitFor(() => expect(records).toContain("switch-a:proof:tailscale"));
  await store.directory.setAlias("switch-b", "Other");
  expect(saved).toEqual(["switch-b:lan"]);
  expect(first()).toMatchObject({ mode: "lan", path: "lan", connection: "live" });
  unblock();
  await switching;
  await vi.waitFor(() => expect(records).toContain("switch-a:events:tailscale:43"));
  expect(first()).toMatchObject({ mode: "tailscale", path: "tailscale", connection: "live" });
  saveFails = true;
  await expect(store.directory.setMode("switch-a", "lan")).rejects.toThrow("storage busy");
  expect(first()).toMatchObject({ mode: "tailscale", path: "tailscale", connection: "live" });
  expect(records.filter((r) => r.includes(":events:"))).toHaveLength(3);
  expect(records.filter((r) => r.endsWith(":snapshot"))).toHaveLength(2);
  expect(new Set(states)).toEqual(new Set(["live"]));
});

it("hard-evicts only the invalidated remote Host's cached resources while preserving local Host resources", async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const b64u = (buf: Uint8Array) =>
    btoa(String.fromCharCode(...buf))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const publicKey = b64u(spki);

  const localClient = createHostClient({
    baseUrl: "https://local.invalid",
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 1,
          host: { id: "host-local", name: "Local", kind: "local", status: "online", version: "1" },
          executors: [],
          projects: [],
          workspaces: [],
          agents: [],
          library: [],
        });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream({}), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const remoteFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "host-revoked", dataEpoch: "epoch", instanceId: "inst-rev", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    return new Response(JSON.stringify({ code: "unauthorized", message: "revoked" }), { status: 401 });
  });
  const baseRow = source("host-revoked");
  const remoteRow = {
    ...baseRow,
    enabled: true,
    binding: { ...baseRow.binding, publicKey },
  };
  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    initialHosts: [remoteRow],
  });
  cleanup.push(() => store.dispose?.());

  const scopedRemoteWsId = store.getState().workspaces[0]?.id;
  expect(scopedRemoteWsId).toBeTruthy();

  store.resources.prime("host:authorizedDevices", [{ id: "dev-local" }], { tags: ["host:devices"] });
  store.resources.prime("host:remoteAccess", { ok: true }, { tags: ["host:remoteAccess"] });
  store.resources.prime("files:local-w1", ["local.ts"], { tags: ["workspace:local-w1"] });
  store.resources.prime(`files:${scopedRemoteWsId}`, ["secret.ts"], { tags: [`workspace:${scopedRemoteWsId}`] });
  store.resources.prime("agentSoftware:host-revoked", ["codex"]);

  let localNotified = 0;
  const unsubLocal = store.resources.subscribe("host:authorizedDevices", () => localNotified++);

  store.start();

  await vi.waitFor(() => {
    const revokedSource = store.getState().hostSources?.find((s) => s.key === "host-revoked");
    expect(revokedSource?.connection).toBe("unauthorized");
  });

  // Revoked remote Host's cached resources must be purged, while local Host resources remain intact.
  expect(store.resources.peek(`files:${scopedRemoteWsId}`)).toBeNull();
  expect(store.resources.peek("agentSoftware:host-revoked")).toBeNull();
  expect(store.resources.peek("files:local-w1")?.data).toEqual(["local.ts"]);
  expect(store.resources.peek("host:authorizedDevices")?.data).toEqual([{ id: "dev-local" }]);
  expect(store.resources.peek("host:remoteAccess")?.data).toEqual({ ok: true });
  expect(localNotified).toBe(0);
  unsubLocal();
});

it("forwards previewSuite and recommendCapabilityRouting through HostDirectory and unscopes routed IDs", async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const b64u = (buf: Uint8Array) =>
    btoa(String.fromCharCode(...buf))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const publicKey = b64u(spki);

  const localCalls: string[] = [];
  const remoteCalls: Array<{ path: string; search: string; method: string; body: unknown }> = [];

  const samplePreview = (workspaceId: string | null, parentExecutor: string | null) => ({
    suite: "coding",
    category: "delivery" as const,
    mode: "worktree-fanout" as const,
    entryProfile: "coordinator",
    workspaceId,
    parentExecutor,
    readyExecutorCount: 2,
    roles: [
      {
        role: "coordinator",
        description: "Lead",
        access: "workspace" as const,
        archetype: "planner" as const,
        isEntry: true,
        resolvedExecutor: "claude",
        resolvedModel: null,
        resolvedEffort: null,
        routingSource: "inherited" as const,
        routingReason: "Inherited",
        heterogeneousWith: null,
        degradedReason: null,
        ready: true,
        requiredHostTags: [],
      },
    ],
  });

  const sampleRecommend = {
    readyExecutors: ["claude", "codex"],
    recommended: {
      enabled: true,
      preferHeterogeneousReview: true,
      slots: {
        builder: { executor: "codex", model: null, effort: null, fallback: "inherit" as const },
      },
      suiteOverrides: {},
    },
    rationale: {
      builder: "Codex ready",
    },
  };

  const localClient = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "local-tok",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      localCalls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 1,
          host: { id: "host-local", dataEpoch: "ep-l", name: "Local", kind: "local", status: "online", version: "1" },
          executors: [],
          projects: [{ id: "lp1", name: "Local Proj", personal: false, createdAt: 1 }],
          workspaces: [
            {
              id: "lw1",
              projectId: "lp1",
              hostId: "host-local",
              name: "Local WS",
              path: "/local",
              branch: "main",
              primary: true,
              worktree: false,
              role: null,
              unavailable: null,
              archived: false,
              createdAt: 1,
            },
          ],
          agents: [],
          library: [],
        });
      }
      if (url.pathname === "/api/events") {
        return new Response(new ReadableStream({}), { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      if (url.pathname === "/api/suites/coding/preview") {
        return Response.json(
          samplePreview(url.searchParams.get("workspaceId"), url.searchParams.get("parentExecutor")),
        );
      }
      if (url.pathname === "/api/library/routing/recommend") {
        return Response.json(sampleRecommend);
      }
      return new Response("not found", { status: 404 });
    },
  });

  const remoteRow = source("host-routing-remote");
  const remoteBinding: RemoteHostBinding = {
    ...remoteRow.binding,
    publicKey,
    grant: { ...remoteRow.binding.grant, devicePublicKey: publicKey },
  };
  const remoteFetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "host-routing-remote", dataEpoch: "epoch", instanceId: "inst-rr", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    if (url.pathname === "/api/snapshot") {
      return Response.json({
        ...remoteRow.cached.tree,
        seq: 1,
        library: [],
      });
    }
    if (url.pathname === "/api/events") {
      return new Response(new ReadableStream({}), { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    remoteCalls.push({
      path: url.pathname,
      search: url.search,
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    if (url.pathname === "/api/suites/coding/preview") {
      return Response.json(samplePreview(url.searchParams.get("workspaceId"), url.searchParams.get("parentExecutor")));
    }
    if (url.pathname === "/api/library/routing/recommend") {
      return Response.json(sampleRecommend);
    }
    return new Response("not found", { status: 404 });
  };

  // Disconnected remoteOnly directory rejects cleanly with 503 host_disconnected.
  const emptyRemote = createHostDirectoryStore(localClient, () => remoteFetch, { remoteOnly: true });
  cleanup.push(() => emptyRemote.dispose?.());
  emptyRemote.start();
  await expect(emptyRemote.client.previewSuite!("coding")).rejects.toMatchObject({
    status: 503,
    code: "host_disconnected",
  });
  await expect(emptyRemote.client.recommendCapabilityRouting!()).rejects.toMatchObject({
    status: 503,
    code: "host_disconnected",
  });

  // Multi-host directory routes scoped workspaceId/parentExecutor to the owning Host and unscopes IDs.
  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    initialHosts: [{ binding: remoteBinding, enabled: true }],
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => {
    const sources = store.getState().hostSources ?? [];
    expect(sources.find((s) => s.local)?.connection).toBe("live");
    expect(sources.find((s) => s.key === "host-routing-remote")?.connection).toBe("live");
  });

  const localWs = store.getState().workspaces.find((w) => w.name === "Local WS")!;
  const remoteWs = store.getState().workspaces.find((w) => w.name === "Workspace")!;
  const remoteSrcPrefix = remoteWs.id.split("~")[0]!;
  const localSrcPrefix = localWs.id.split("~")[0]!;

  // Unscoped previewSuite & recommendCapabilityRouting forward to primary (local) Host.
  const localPreview = await store.client.previewSuite!("coding");
  expect(localPreview.suite).toBe("coding");
  expect(localCalls).toContain("GET /api/suites/coding/preview");

  const rec = await store.client.recommendCapabilityRouting!({ overwriteExisting: true });
  expect(rec).toEqual(sampleRecommend);
  expect(localCalls).toContain("POST /api/library/routing/recommend");

  // Scoped remote workspaceId + scoped remote parentExecutor route to remote Host with unscoped params.
  const remotePreview = await store.client.previewSuite!("coding", {
    workspaceId: remoteWs.id,
    parentExecutor: `${remoteSrcPrefix}~claude`,
  });
  expect(remotePreview.workspaceId).toBe("same-workspace");
  expect(remotePreview.parentExecutor).toBe("claude");
  expect(remoteCalls).toContainEqual({
    path: "/api/suites/coding/preview",
    search: "?workspaceId=same-workspace&parentExecutor=claude",
    method: "GET",
    body: null,
  });

  // Cross-host mismatch between workspaceId and parentExecutor rejects cleanly.
  await expect(
    store.client.previewSuite!("coding", {
      workspaceId: remoteWs.id,
      parentExecutor: `${localSrcPrefix}~claude`,
    }),
  ).rejects.toMatchObject({ status: 400, code: "cross_host_resource" });
});

it("routes cross-Host agent.delegate by fromAgentId, handles per-node targetHostId in assignment.apply, scopes originWorkspaceId/coordinationId/assignmentId/receipt.agentId, and avoids local prefix for unpaired peers", async () => {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const b64u = (buf: Uint8Array) =>
    btoa(String.fromCharCode(...buf))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  const publicKey = b64u(spki);

  const localCommands: Record<string, unknown>[] = [];
  const remoteCommands: Record<string, unknown>[] = [];
  const remoteRow = source("host-remote-x");
  const remoteBinding: RemoteHostBinding = {
    ...remoteRow.binding,
    publicKey,
    grant: { ...remoteRow.binding.grant, devicePublicKey: publicKey },
  };

  const localSnap: Snapshot = {
    seq: 1,
    host: { id: "host-local-x", name: "Local", kind: "local", status: "online", version: "0.0.1", dataEpoch: "e1" },
    executors: [],
    projects: [{ id: "p1", name: "Proj", personal: false, groupKey: "g1", createdAt: 1 }],
    workspaces: [
      {
        id: "w-main",
        projectId: "p1",
        hostId: "host-local-x",
        name: "Main",
        path: "/repo",
        primary: true,
        worktree: false,
        role: null,
        branch: "main",
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
      {
        id: "w-wt",
        projectId: "p1",
        hostId: "host-local-x",
        name: "Feat WT",
        path: "/repo-wt",
        primary: false,
        worktree: true,
        originWorkspaceId: "w-main",
        role: null,
        branch: "feat/x",
        unavailable: null,
        archived: false,
        createdAt: 2,
      },
    ],
    agents: [
      {
        id: "a-coord",
        workspaceId: "w-main",
        parentId: null,
        forkOf: null,
        title: "Coord",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        state: "idle",
        attention: null,
        unread: false,
        pinned: false,
        archived: false,
        nativeRef: null,
        coordinationId: "coord-1",
        assignmentId: "asgn-0",
        spawnedByAgentId: "a-root-origin",
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    library: [],
    peerHosts: [
      {
        alias: "unpaired",
        hostId: "host-unpaired",
        dataEpoch: "e-up",
        name: "Unpaired Box",
        enabled: true,
        paired: false,
        connection: "live",
        activeRoute: "lan",
        paths: ["lan"],
        capabilities: ["operate"],
        scope: "all_workspaces",
        allowedWorkspaceIds: [],
        expiresAt: Date.now() + 60_000,
        capacity: null,
        error: null,
      },
    ],
  };

  const remoteSnap: Snapshot = {
    seq: 1,
    host: {
      id: "host-remote-x",
      name: "Linux Peer",
      kind: "remote",
      status: "online",
      version: "0.0.1",
      dataEpoch: "epoch",
    },
    executors: [],
    projects: [{ id: "pr1", name: "Proj", personal: false, groupKey: "g1", createdAt: 1 }],
    workspaces: [
      {
        id: "w-remote",
        projectId: "pr1",
        hostId: "host-remote-x",
        name: "Remote Repo",
        path: "/srv/repo",
        primary: true,
        worktree: false,
        role: null,
        branch: "main",
        unavailable: null,
        archived: false,
        createdAt: 1,
      },
    ],
    agents: [],
    library: [],
  };

  const localClient = createHostClient({
    baseUrl: "http://127.0.0.1:4317",
    token: "tok-local",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") return Response.json(localSnap);
      if (url.pathname === "/api/events")
        return new Response(new ReadableStream(), { status: 200, headers: { "content-type": "text/event-stream" } });
      if (url.pathname === "/api/commands") {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        localCommands.push(body);
        return Response.json({
          commandId: body.commandId,
          status: "accepted",
          result: { agentId: "a-remote-worker", assignmentId: "asgn-1", coordinationId: "coord-1" },
          error: null,
          at: 10,
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const remoteFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/host/identity") {
      const nonce = url.searchParams.get("nonce")!;
      const identity = { hostId: "host-remote-x", dataEpoch: "epoch", instanceId: "inst-rx", publicKey };
      const sig = new Uint8Array(
        await crypto.subtle.sign("Ed25519", pair.privateKey, hostProofPayload(identity, nonce)),
      );
      return Response.json({ ...identity, nonce, signature: b64u(sig), sessionOk: true });
    }
    if (url.pathname === "/api/snapshot") return Response.json(remoteSnap);
    if (url.pathname === "/api/events")
      return new Response(new ReadableStream(), { status: 200, headers: { "content-type": "text/event-stream" } });
    if (url.pathname === "/api/commands") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      remoteCommands.push(body);
      return Response.json({ commandId: body.commandId, status: "accepted", result: {}, error: null, at: 10 });
    }
    return new Response("not found", { status: 404 });
  };

  const store = createHostDirectoryStore(localClient, () => remoteFetch, {
    initialHosts: [{ binding: remoteBinding, enabled: true }],
  });
  cleanup.push(() => store.dispose?.());
  store.start();

  await vi.waitFor(() => {
    const sources = store.getState().hostSources ?? [];
    expect(sources.find((s) => s.local)?.connection).toBe("live");
    expect(sources.find((s) => s.key === "host-remote-x")?.connection).toBe("live");
  });

  // 1. project() scopes originWorkspaceId, coordinationId, and assignmentId!
  const localMain = store.getState().workspaces.find((w) => w.name === "Main")!;
  const localWt = store.getState().workspaces.find((w) => w.name === "Feat WT")!;
  const remoteWs = store.getState().workspaces.find((w) => w.name === "Remote Repo")!;
  const coord = store.getState().agents.find((a) => a.title === "Coord")!;
  expect(localWt.originWorkspaceId).toBe(localMain.id);
  expect(coord.coordinationId).toContain("~coord-1");
  expect(coord.assignmentId).toContain("~asgn-0");
  expect(coord.spawnedByAgentId).toBe(`${localMain.id.split("~")[0]}~a-root-origin`);

  // 2. Cross-Host agent.delegate routes to local Host (owner of fromAgentId), unscopes remote targetWorkspaceId,
  // unscopes context.refs (file/diff/report/agentRef), and scopes returned receipt.result.agentId under targetHostId's source prefix!
  const localSrcPrefix = localMain.id.split("~")[0]!;
  const remoteSrcPrefix = remoteWs.id.split("~")[0]!;
  const delReceipt = await store.command("agent.delegate", {
    fromAgentId: coord.id,
    targetWorkspaceId: remoteWs.id,
    targetHostId: "host-remote-x",
    title: "Offload build",
    profile: "worker",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "auto",
    dependsOn: [],
    gate: "auto",
    context: {
      objective: "Build",
      background: "",
      decisions: [],
      constraints: [],
      acceptanceCriteria: [],
      refs: [
        { kind: "file", workspaceId: remoteWs.id, path: "src/app.ts" },
        { kind: "diff", baseWorkspaceId: localMain.id, targetWorkspaceId: localWt.id },
        { kind: "report", assignmentId: `${localSrcPrefix}~asgn-prev`, reportId: `${localSrcPrefix}~rep-prev` },
        {
          kind: "agent",
          agentRef: {
            hostId: "host-remote-x",
            dataEpoch: "e-rem",
            agentId: `${remoteSrcPrefix}~a-peer-prev`,
            workspaceId: remoteWs.id,
          },
          summary: "Prior peer run",
        },
      ],
    },
    mentions: [],
  });
  expect(delReceipt.status).toBe("accepted");
  expect(localCommands).toHaveLength(1);
  expect(remoteCommands).toHaveLength(0);
  expect(localCommands[0]).toMatchObject({
    type: "agent.delegate",
    fromAgentId: "a-coord",
    targetWorkspaceId: "w-remote",
    targetHostId: "host-remote-x",
    context: {
      refs: [
        { kind: "file", workspaceId: "w-remote", path: "src/app.ts" },
        { kind: "diff", baseWorkspaceId: "w-main", targetWorkspaceId: "w-wt" },
        { kind: "report", assignmentId: "asgn-prev", reportId: "rep-prev" },
        {
          kind: "agent",
          agentRef: { hostId: "host-remote-x", dataEpoch: "e-rem", agentId: "a-peer-prev", workspaceId: "w-remote" },
          summary: "Prior peer run",
        },
      ],
    },
  });
  expect(delReceipt.result?.agentId).toBe(`${remoteSrcPrefix}~a-remote-worker`);
  expect(delReceipt.result?.assignmentId).toContain("~asgn-1");

  // 3. assignment.apply with mixed local & remote per-node targetHostId succeeds and routes to local Host!
  const dagReceipt = await store.command("assignment.apply", {
    fromAgentId: coord.id,
    nodes: [
      {
        key: "n-local",
        title: "Local step",
        targetWorkspaceId: localMain.id,
        profile: "worker",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        dependsOnKeys: [],
        gate: "auto",
        context: {
          objective: "Local",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [],
        },
        mentions: [],
      },
      {
        key: "n-remote",
        title: "Remote step",
        targetWorkspaceId: remoteWs.id,
        targetHostId: "host-remote-x",
        profile: "worker",
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "auto",
        dependsOnKeys: ["n-local"],
        gate: "auto",
        context: {
          objective: "Remote",
          background: "",
          decisions: [],
          constraints: [],
          acceptanceCriteria: [],
          refs: [
            { kind: "file", workspaceId: remoteWs.id, path: "README.md" },
            { kind: "report", assignmentId: `${localSrcPrefix}~asgn-0`, reportId: `${localSrcPrefix}~rep-0` },
          ],
        },
        mentions: [],
      },
    ],
  });
  expect(dagReceipt.status).toBe("accepted");
  expect(localCommands).toHaveLength(2);
  expect((localCommands[1]?.nodes as Array<Record<string, unknown>> | undefined)?.[1]).toMatchObject({
    targetWorkspaceId: "w-remote",
    targetHostId: "host-remote-x",
    context: {
      refs: [
        { kind: "file", workspaceId: "w-remote", path: "README.md" },
        { kind: "report", assignmentId: "asgn-0", reportId: "rep-0" },
      ],
    },
  });

  // 4. Unpaired peerHost targetHostId does NOT get fabricated with local Host prefix!
  const unpairedReceipt = await store.command("agent.delegate", {
    fromAgentId: coord.id,
    targetWorkspaceId: "w-unpaired",
    targetHostId: "host-unpaired",
    title: "Unpaired offload",
    profile: "worker",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "auto",
    dependsOn: [],
    gate: "auto",
    context: { objective: "Run", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
    mentions: [],
  });
  expect(unpairedReceipt.status).toBe("accepted");
  expect(unpairedReceipt.result?.agentId).toBe("peer:host-unpaired~a-remote-worker");

  // 5. worktree.transfer unscopes nested createWorktree.sourceWorkspaceId & projectId cleanly!
  const transferReceipt = await store.command("worktree.transfer", {
    sourceAgentId: coord.id,
    targetWorkspaceId: null,
    createWorktree: {
      sourceWorkspaceId: localMain.id,
      branch: "feat/moved",
      createBranch: true,
      baseRef: "main",
      carryChanges: "move",
      includeUntracked: true,
      runBootstrap: true,
    },
    mode: "auto",
  });
  expect(transferReceipt.status).toBe("accepted");
  expect(localCommands.at(-1)?.createWorktree).toMatchObject({
    sourceWorkspaceId: "w-main",
    branch: "feat/moved",
  });

  // 6. Cross-Host agent.delegate with nested createWorktree unscopes remote sourceWorkspaceId cleanly!
  const crossWtReceipt = await store.command("agent.delegate", {
    fromAgentId: coord.id,
    targetWorkspaceId: remoteWs.id,
    targetHostId: "host-remote-x",
    createWorktree: {
      sourceWorkspaceId: remoteWs.id,
      branch: "feat/remote-wt",
      createBranch: true,
    },
    title: "Remote worktree task",
    profile: "worker",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "auto",
    dependsOn: [],
    gate: "auto",
    context: { objective: "Build", background: "", decisions: [], constraints: [], acceptanceCriteria: [], refs: [] },
    mentions: [],
  });
  expect(crossWtReceipt.status).toBe("accepted");
  expect(localCommands.at(-1)?.createWorktree).toMatchObject({
    sourceWorkspaceId: "w-remote",
    branch: "feat/remote-wt",
  });
});

it("memoizes aggregated syncWarnings across unrelated compose() updates and returns resume() transition boolean", async () => {
  let sseCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const localClient = createHostClient({
    baseUrl: "http://local-memo.test",
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/api/snapshot") {
        return Response.json({
          seq: 1,
          host: {
            id: "host-local-memo",
            name: "Local Memo",
            kind: "local",
            status: "online",
            version: "0.1.0",
            dataEpoch: "e1",
            instanceId: "inst-1",
          },
          executors: [],
          projects: [],
          workspaces: [],
          agents: [],
          library: [],
        });
      }
      if (url.pathname === "/api/events/focus") return Response.json({ ok: true });
      if (url.pathname === "/api/events") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              sseCtrl = c;
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  const store = createHostDirectoryStore(localClient, () => {
    throw new Error("no remote");
  });
  cleanup.push(() => store.dispose?.());
  store.start();
  await vi.waitFor(() => expect(store.getState().connection).toBe("live"));

  const firstWarningsRef = store.getState().syncWarnings;
  // Trigger an unrelated tree update via project.upserted
  sseCtrl.enqueue(
    new TextEncoder().encode(
      `event: host\ndata: ${JSON.stringify({
        seq: 2,
        type: "project.upserted",
        project: {
          id: "p-memo",
          name: "Memo Project",
          personal: false,
          groupKey: null,
          createdAt: 1,
          updatedAt: 1,
        },
      })}\n\n`,
    ),
  );
  await vi.waitFor(() => expect(store.getState().projects.some((p) => p.name === "Memo Project")).toBe(true));

  // syncWarnings reference MUST remain identical across unrelated compose() runs!
  expect(store.getState().syncWarnings).toBe(firstWarningsRef);

  // resume() returns false when not suspended, true when resuming from suspend()
  expect(store.directory.resume?.()).toBe(false);
  store.directory.suspend?.();
  expect(store.directory.resume?.()).toBe(true);
  expect(store.directory.resume?.()).toBe(false);
});

it.each([1, 4, 8])(
  "bounds concurrent starts and prioritizes the visible conversation across %i Hosts",
  async (count) => {
    const rows = Array.from({ length: count }, (_, i) => ({ ...source(`start-${i}`), enabled: true }));
    const network = vi.fn(async () => {
      throw new Error("Unexpected network request");
    });
    const store = createHostDirectoryStore(
      createHostClient({ baseUrl: "http://127.0.0.1", fetch: network }),
      () => network,
      { remoteOnly: true, initialHosts: rows },
    );
    cleanup.push(() => store.dispose?.());
    let active = 0;
    let max = 0;
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    const reads: string[] = [];
    let opens = 0;
    for (const { binding, cached } of rows) {
      const client = store.directory.clientForHost?.(binding.hostId);
      if (!client) throw Error("missing client");
      client.snapshot = async () => {
        reads.push(binding.hostId);
        max = Math.max(max, ++active);
        await gate;
        active--;
        return { ...cached.tree, seq: 3, library: [] };
      };
      client.observe = async function* (_since, signal, onOpen) {
        opens++;
        onOpen?.();
        await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      };
      client.updateEventFocus = async () => {};
    }
    const last = store.getState().workspaces.at(-1);
    if (!last) throw Error("missing workspace");
    const visible = store.directory.sourceForWorkspace(last.id)?.key;
    store.setObservedAgents?.([last.id.replace(/~.*$/, "~agent")]);
    store.start();
    await vi.waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(Math.min(3, count)));
    expect(reads).toHaveLength(Math.min(3, count));
    expect(reads).toContain(visible);
    release();
    await vi.waitFor(() => expect(opens).toBe(count));
    expect(max).toBeLessThanOrEqual(3);
    expect(reads).toHaveLength(count);
    store.directory.suspend?.();
    store.directory.resume?.();
    await vi.waitFor(() => expect(opens).toBe(count * 2));
    expect(reads).toHaveLength(count);
    expect(network).not.toHaveBeenCalled();
  },
);

it.each(["auto", "relay"] as const)(
  "learns a signed Tailscale address through a stale Relay-only directory in %s mode",
  async (mode) => {
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    const encode = (bytes: ArrayBuffer) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
    const sign = async (bytes: Uint8Array<ArrayBuffer>) =>
      encode(await crypto.subtle.sign("Ed25519", pair.privateKey, bytes));
    const row = source("tablet-host");
    const { binding } = row;
    row.enabled = true;
    binding.publicKey = encode(await crypto.subtle.exportKey("spki", pair.publicKey));
    const relay = {
      kind: "relay" as const,
      origin: "wss://relay.example.invalid",
      hostPublicKey: "K".repeat(43),
      accessToken: "T".repeat(43),
    };
    binding.routes = [relay];
    binding.grant.paths = mode === "auto" ? ["lan", "tailscale", "relay"] : ["relay"];
    binding.mode = mode;
    const identity = {
      hostId: binding.hostId,
      dataEpoch: binding.dataEpoch,
      instanceId: "inst",
      publicKey: binding.publicKey,
    };
    const address = "https://studio.example.ts.net:8444";
    let origin: string | null = address;
    let wrongGrant = mode === "relay";
    let wrongHost = false;
    let failSave = false;
    const saved: RemoteHostBinding[] = [];
    const probes: string[] = [];
    const sentCredentials: boolean[] = [];
    const store = createHostDirectoryStore(
      createHostClient({ baseUrl: "https://local.invalid" }),
      (route) => async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname === HostAccessRoutes.proof) {
          probes.push(route.kind);
          if (route.kind === "tailscale") {
            sentCredentials.push(new Headers(init?.headers).has("authorization"));
            if (wrongHost) return Response.json({ ...identity, hostId: "another-host" });
            throw new TypeError("offline");
          }
          const nonce = url.searchParams.get("nonce")!;
          const signature = await sign(hostProofPayload(identity, nonce));
          const signed = await sign(
            tailscaleRoutePayload(identity, nonce, wrongGrant ? "other" : binding.grant.id, origin),
          );
          return Response.json({
            ...identity,
            nonce,
            signature,
            sessionOk: true,
            ...(url.searchParams.get("routes") === "1" && { tailscale: { origin, signature: signed } }),
          });
        }
        if (url.pathname === "/api/snapshot") return Response.json({ ...row.cached.tree, seq: 1, library: [] });
        if (url.pathname === "/api/events")
          return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
        return Response.json({ ok: true });
      },
      {
        remoteOnly: true,
        initialHosts: [row],
        async saveBinding(_, update) {
          if (failSave) throw new Error("Storage full");
          if (update) saved.push(update.binding);
        },
      },
    );
    cleanup.push(() => store.dispose?.());
    const live = () => store.getState().hostSources?.[0];
    store.start();
    await vi.waitFor(() => expect(live()?.connection).toBe("live"));
    if (wrongGrant) {
      expect(saved).toHaveLength(0);
      expect(live()?.paths).toEqual(["relay"]);
      wrongGrant = false;
      await store.directory.recheck(binding.hostId);
    }
    await vi.waitFor(() => expect(live()?.paths).toContain("tailscale"));
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      mode,
      grant: { id: binding.grant.id, capabilities: ["read"], paths: expect.arrayContaining(["tailscale"]) },
      token: binding.token,
      syncedTailscaleOrigin: address,
    });
    if (mode === "auto") await vi.waitFor(() => expect(probes).toContain("tailscale"));
    else expect(probes).not.toContain("tailscale");
    expect(sentCredentials).not.toContain(true);
    const reconcile = (online: boolean, staleAddress = false) =>
      store.directory.reconcileCloudHostRoutes!([
        {
          ...identity,
          hostPublicKey: binding.publicKey,
          routes: staleAddress ? [{ kind: "tailscale", origin: address }, relay] : [relay],
          online,
          lastSeenAt: 1,
          boundAt: 1,
          name: "Studio",
          platform: null,
          version: null,
          relayEdge: null,
        },
      ]);
    for (const online of [false, true]) expect(await reconcile(online)).toBe(0);
    expect(live()).toMatchObject({ connection: "live", path: "relay", mode });
    if (mode === "relay") return;
    wrongHost = true;
    const before = sentCredentials.length;
    await store.directory.recheck(binding.hostId);
    expect(sentCredentials.length).toBeGreaterThan(before);
    expect(sentCredentials).not.toContain(true);
    expect(live()).toMatchObject({ connection: "live", path: "relay" });
    wrongHost = false;
    origin = "https://studio.example.ts.net:8445";
    failSave = true;
    await store.directory.recheck(binding.hostId);
    expect(live()?.routeEndpoints?.[0]?.origin).toBe(address);
    failSave = false;
    await store.directory.recheck(binding.hostId);
    await vi.waitFor(() => expect(live()?.routeEndpoints?.[0]?.origin).toBe(origin));
    origin = null;
    await store.directory.recheck(binding.hostId);
    await vi.waitFor(() => expect(live()?.paths).toEqual(["relay"]));
    for (const online of [false, true]) expect(await reconcile(online, true)).toBe(0);
    expect(live()?.paths).toEqual(["relay"]);
    expect(live()?.observations.some((obs) => obs.kind === "tailscale")).toBe(false);
    expect(live()?.connection).toBe("live");
  },
);

const tabletLan = { kind: "lan", origin: "http://192.168.41.8:24880" } as const;
const tabletRelay = {
  kind: "relay",
  origin: "wss://relay.example.invalid",
  hostPublicKey: "K".repeat(43),
  accessToken: "T".repeat(43),
} as const;

async function tabletDirectory(
  options: { saved?: boolean; allowed?: boolean; pinned?: boolean; vpn?: boolean; origins?: string[] | null } = {},
) {
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  cleanup.push(() => vi.unstubAllGlobals());
  const row = source("nightly-host");
  row.enabled = true;
  const { binding } = row;
  const keys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const encode = (bytes: ArrayBuffer) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replace(/=+$/, "");
  const sign = async (bytes: Uint8Array<ArrayBuffer>) =>
    encode(await crypto.subtle.sign("Ed25519", keys.privateKey, bytes));
  binding.publicKey = encode(await crypto.subtle.exportKey("spki", keys.publicKey));
  const fallback = options.vpn ? { kind: "tailscale" as const, origin: "http://100.88.23.1:24880" } : tabletRelay;
  binding.routes = options.saved ? [tabletLan, fallback] : [fallback];
  binding.mode = options.pinned ? "relay" : "auto";
  binding.grant.paths = options.allowed === false ? [fallback.kind] : ["lan", fallback.kind];
  const identity = {
    hostId: binding.hostId,
    dataEpoch: binding.dataEpoch,
    instanceId: "instance-one",
    publicKey: binding.publicKey,
  };
  const probes: string[] = [];
  const writes: RemoteHostBinding[] = [];
  const net = { up: true, origins: options.origins, wrongGrant: false, failSave: false };
  const store = createHostDirectoryStore(
    createHostClient({ baseUrl: "https://local.invalid" }),
    (route) => async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === HostAccessRoutes.proof) {
        const auth = new Headers(init?.headers).has("authorization");
        probes.push(route.kind + (auth ? "-auth" : "-check"));
        if (route.kind === "lan" && !net.up) throw new TypeError("offline");
        const nonce = url.searchParams.get("nonce")!;
        const signature = await sign(hostProofPayload(identity, nonce));
        const origins = net.origins;
        const lan =
          auth && origins !== undefined && url.searchParams.get("routes") === "1"
            ? {
                origins,
                signature: await sign(
                  lanRoutesPayload(identity, nonce, net.wrongGrant ? "other" : binding.grant.id, origins),
                ),
              }
            : undefined;
        return Response.json({ ...identity, nonce, signature, ...(auth && { sessionOk: true, lan }) });
      }
      if (url.pathname === "/api/snapshot") return Response.json({ ...row.cached.tree, seq: 1, library: [] });
      if (url.pathname === "/api/events")
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      return Response.json({ ok: true });
    },
    {
      remoteOnly: true,
      initialHosts: [row],
      async saveBinding(_, update) {
        if (net.failSave) throw new Error("storage full");
        if (update) writes.push(update.binding);
      },
    },
  );
  cleanup.push(() => store.dispose?.());
  const active = () => store.getState().hostSources![0]!;
  const heal = (withAddress = true, online = true, hostId = binding.hostId) =>
    store.directory.reconcileCloudHostRoutes!([
      {
        hostId,
        hostPublicKey: binding.publicKey,
        dataEpoch: identity.dataEpoch,
        name: "This Mac",
        platform: "darwin",
        version: null,
        routes: withAddress ? [tabletLan, fallback] : [fallback],
        relayEdge: null,
        online,
        lastSeenAt: 1,
        boundAt: 1,
      },
    ]);
  const recheck = (reason: "manual" | "network" = "manual") => store.directory.recheck(binding.hostId, { reason });
  store.directory.setNetworkType?.("wifi");
  store.start();
  await vi.waitFor(() => expect(active().connection).toBe("live"), { timeout: 3500 });
  return { active, recheck, heal, probes, writes, net, store };
}

it.each([false, true])("learns LAN on Wi-Fi and verifies it twice before handoff (VPN %s)", async (vpn) => {
  const d = await tabletDirectory({ vpn });
  expect(d.active().path).toBe(vpn ? "tailscale" : "relay");
  expect(await d.heal(true, true, "other-host")).toBe(0);
  vi.stubGlobal("navigator", { onLine: false });
  d.net.origins = [tabletLan.origin, tabletLan.origin];
  await d.recheck("network");
  await vi.waitFor(() => expect(d.active().path).toBe("lan"), { timeout: 3500 });
  expect(d.writes).toHaveLength(1);
  expect(d.writes[0]).toMatchObject({ syncedLanOrigins: [tabletLan.origin], mode: "auto" });
  expect(d.probes.filter((p) => p.startsWith("lan"))).toEqual(["lan-check", "lan-auth", "lan-check", "lan-auth"]);
  expect(await d.heal(false)).toBe(0);
});

it("bounds LAN updates without evicting the fallback or rewriting the same truncated list", async () => {
  const d = await tabletDirectory({ pinned: true });
  d.net.origins = Array.from({ length: 8 }, (_, idx) => `http://192.168.41.${10 + idx}`);
  await d.recheck();
  await vi.waitFor(() => expect(d.writes).toHaveLength(1));
  expect(d.writes[0]?.syncedLanOrigins).toEqual(d.net.origins.slice(0, 7));
  expect(d.active().routeEndpoints).toHaveLength(8);
  expect(d.active().path).toBe("relay");
  await d.recheck();
  d.net.origins = [tabletLan.origin];
  await d.recheck();
  await vi.waitFor(() => expect(d.active().routeEndpoints).toHaveLength(2));
  expect(d.writes).toHaveLength(2);
});

it("keeps a known LAN address when a directory heartbeat omits it, even with an older Host", async () => {
  const d = await tabletDirectory({ saved: true });
  expect(await d.heal(false, false)).toBe(0);
  expect(await d.heal(false)).toBe(0);
  expect(d.active().paths).toEqual(["lan", "relay"]);
  expect(d.writes).toHaveLength(0);
});

it("does not infer LAN authorization from a signed address or cloud listing", async () => {
  const d = await tabletDirectory({ allowed: false, origins: [tabletLan.origin] });
  await d.recheck();
  expect(await d.heal()).toBe(0);
  expect(d.active()).toMatchObject({ lanAccess: "not_granted", paths: ["relay"] });
  expect(d.writes).toHaveLength(0);
  expect(d.probes).not.toContain("lan-check");
});

it("keeps pinned Relay and accepts only valid, persisted LAN changes scoped to this grant", async () => {
  const d = await tabletDirectory({ pinned: true });
  d.net.origins = [tabletLan.origin];
  d.net.wrongGrant = true;
  await d.recheck();
  d.net.wrongGrant = false;
  d.net.origins = ["http://public.example.org"];
  await d.recheck();
  expect(d.writes).toHaveLength(0);
  d.net.origins = [tabletLan.origin];
  d.net.failSave = true;
  await d.recheck();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(d.active().paths).toEqual(["relay"]);
  d.net.failSave = false;
  await d.recheck();
  await vi.waitFor(() => expect(d.active().paths).toContain("lan"));
  expect(d.probes).not.toContain("lan-auth");
  const changed = "https://new-address.local";
  d.net.origins = [changed];
  d.net.up = false;
  await d.recheck();
  await vi.waitFor(() => expect(d.active().routeEndpoints?.[0]?.origin).toBe(changed));
  expect(await d.heal()).toBe(0);
  d.probes.length = 0;
  await d.recheck();
  expect(d.probes).toContain("lan-check");
  expect(d.probes).not.toContain("lan-auth");
  expect(d.active().observations.find((o) => o.kind === "lan")?.status).toBe("unavailable");
  d.net.origins = null;
  await d.recheck();
  await vi.waitFor(() => expect(d.active().paths).toEqual(["relay"]));
  expect(d.active()).toMatchObject({ mode: "relay", path: "relay", connection: "live", lanAccess: "disabled" });
  expect(await d.heal()).toBe(0);
  d.net.origins = [tabletLan.origin];
  await d.recheck();
  await vi.waitFor(() => expect(d.active().paths).toContain("lan"));
  expect(d.active().mode).toBe("relay");
});
