import type { Receipt } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { runCli } from "../cli.ts";

const f = vi.hoisted(() => ({
  snapshot: vi.fn(),
  getPreferences: vi.fn(),
  getReceipt: vi.fn(),
  settingsQuery: vi.fn(),
  command: vi.fn(),
  agentConfig: vi.fn(),
  libraryResolution: vi.fn(),
  libraryNativeSyncRun: vi.fn(),
  libraryPluginChange: vi.fn(),
  libraryMcpHealth: vi.fn(),
  libraryMcpCheck: vi.fn(),
}));
vi.mock("../framework/client.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../framework/client.ts")>();
  return { ...actual, resolveSingleTarget: async () => ({ client: f, local: true, close: () => {} }) };
});
const invoke = (action: string, body: unknown) =>
  runCli(["settings", action, "--input", JSON.stringify(body), "--json"], {});

it("forgets a single executor across workspaces while preserving pinned defaults and other tiers", async () => {
  vi.resetAllMocks();
  const settings = {
    lastExecutor: "codex",
    executorDefaults: { codex: { model: "pin" } },
    byExecutor: { codex: { model: "one" }, second: { model: "two" } },
    byModel: { "codex::one": { fast: true }, "second::two": { fast: false } },
    byWorkspace: {
      a: { executor: "codex", updatedAt: 1 },
      b: { executor: "second", byExecutor: { codex: { model: "one" }, second: { model: "two" } }, updatedAt: 2 },
    },
  };
  f.getPreferences.mockResolvedValue({ revision: 3, data: { composer: settings } });
  const output = await runCli(
    ["agent", "defaults", "forget", "--scope", "executor", "--executor", "codex", "--dry-run", "--json"],
    {},
  );
  expect(output.exitCode).toBe(0);
  const { before, after } = JSON.parse(output.stdout).data;
  expect(before).toEqual(settings);
  expect(after).toEqual({
    lastExecutor: null,
    executorDefaults: settings.executorDefaults,
    byExecutor: { second: { model: "two" } },
    byModel: { "second::two": { fast: false } },
    byWorkspace: { b: { executor: "second", byExecutor: { second: { model: "two" } }, updatedAt: 2 } },
  });
});
it("discovers current adoption without defaulting a pinned session to another executor", async () => {
  vi.resetAllMocks();
  const env = { RAMULUS_AGENT_TOKEN: "fake", RAMULUS_AGENT_ID: "a", RAMULUS_WORKSPACE_ID: "w" };
  f.agentConfig.mockResolvedValue({ executor: "codex" });
  f.libraryResolution.mockResolvedValue({ entries: [], adopted: null });
  const out = await runCli(["library", "effective", "--json"], env);
  expect(out.exitCode).toBe(0);
  expect(f.libraryResolution).toHaveBeenCalledWith("w", "codex", "a");
  const scoped = await runCli(["library", "effective", "--workspace", "current", "--executor", "codex", "--json"], env);
  expect(scoped.exitCode).toBe(0);
  expect(f.libraryResolution).toHaveBeenLastCalledWith("w", "codex", undefined);
  expect(f.snapshot).not.toHaveBeenCalled();
});
it("honors explicit portable-setting consent without bypassing the client preview", async () => {
  vi.resetAllMocks();
  f.settingsQuery.mockResolvedValue({ result: "preview", sync: "confirmation_required", version: "v1" });
  const args = [
    "settings",
    "manage",
    "--target",
    "window",
    "--input",
    JSON.stringify({ kind: "sync", enabled: true }),
    "--json",
  ];
  expect((await runCli(args, {})).exitCode).toBe(2);
  expect(f.command).not.toHaveBeenCalled();
  f.command.mockResolvedValue({
    status: "accepted",
    commandId: "sync-request",
    result: { settings: JSON.stringify({ result: "applied", sync: "pending" }) },
  });
  const applied = await runCli([...args, "--allow-sync"], {});
  expect(applied.exitCode).toBe(0);
  expect(f.command).toHaveBeenCalledWith(
    "settings.apply",
    { query: expect.objectContaining({ allowSync: true, version: "v1" }) },
    undefined,
  );
});
it("stops legacy router and sync commands at a stale settings receipt", async () => {
  vi.resetAllMocks();
  f.snapshot.mockResolvedValue({
    librarySettings: {
      skillRouter: { enabled: false },
      mcpRouter: { enabled: false },
      nativeSync: { enabled: false, executors: {} },
    },
  });
  f.command.mockResolvedValue({
    commandId: "rejected",
    status: "rejected",
    error: { code: "library_changed", message: "changed" },
  });
  for (const args of [
    ["skill", "router", "on"],
    ["mcp", "router", "on"],
    ["mcp", "router", "--on"],
    ["sync", "on"],
  ]) {
    const out = await runCli(["library", ...args, "--json"], {});
    expect(out.exitCode).toBe(5);
    expect(JSON.parse(out.stdout).error.code).toBe("library_changed");
    expect(f.command.mock.lastCall?.[1].expectedVersion).toMatch(/^[a-f0-9]{64}$/);
  }
  expect(f.libraryNativeSyncRun).not.toHaveBeenCalled();
});

it("ties local plugin replacement to a reviewed version", async () => {
  vi.resetAllMocks();
  const update = ["library", "plugin", "update", "test", "--replace-local", "--json"];
  expect((await runCli(update, {})).exitCode).toBe(2);
  expect(f.libraryPluginChange).not.toHaveBeenCalled();
  const version = "b".repeat(64);
  f.libraryPluginChange.mockResolvedValue({ status: "applied" });
  expect((await runCli([...update, "--if-version", version], {})).exitCode).toBe(0);
  expect(f.libraryPluginChange).toHaveBeenCalledWith({ name: "test", action: "update", version, replaceLocal: true });
});

it("separates the local MCP tool policy from a fresh upstream inventory", async () => {
  vi.resetAllMocks();
  const entry = (revision: number, disabledTools: string[]) => ({
    id: "m",
    revision,
    resource: { kind: "mcp", name: "test", server: { disabledTools } },
  });
  f.snapshot.mockResolvedValueOnce({ library: [entry(4, [])] }).mockResolvedValueOnce({ library: [entry(5, ["a"])] });
  f.libraryMcpHealth.mockResolvedValue([
    { entryId: "m", status: "ok", tools: [{ name: "a" }, { name: "b" }], checkedAt: 1 },
  ]);
  f.command.mockResolvedValueOnce({ commandId: "policy", status: "accepted", result: {}, error: null });
  const out = await runCli(
    ["library", "mcp", "tools", "m", "--input", JSON.stringify({ disable: ["a"] }), "--if-revision", "4", "--json"],
    {},
  );
  expect(out.exitCode).toBe(0);
  expect(JSON.parse(out.stdout).data).toMatchObject({
    result: "committed",
    revision: 5,
    disabled: ["a"],
    status: "unchecked",
    enabled: null,
    observed: null,
  });
  expect(f.libraryMcpCheck).not.toHaveBeenCalled();
});

it("finds only declared references and sends a conditional metadata patch", async () => {
  vi.resetAllMocks();
  const skill = { id: "s", revision: 3, resource: { kind: "skill", name: "demo" }, targets: [] };
  const profile = {
    id: "p",
    revision: 5,
    resource: { kind: "profile", name: "review", optionalLibrarySkills: ["demo", "absent"], text: "private" },
    targets: [],
  };
  f.snapshot.mockResolvedValue({ library: [skill, profile] });
  const refs = async (id: string) =>
    JSON.parse((await runCli(["library", "references", id, "--json"], {})).stdout).data;
  expect((await refs("s")).referencedBy).toEqual([{ entryId: "p", kind: "profile", name: "review", revision: 5 }]);
  expect((await refs("p")).dependencies).toEqual([
    { ref: "skill:demo", entryId: "s", revision: 3 },
    { ref: "skill:absent", entryId: null, revision: null },
  ]);
  const patch = ["library", "metadata", "s", "--input", '{"group":"review"}', "--json"];
  expect((await runCli([...patch, "--if-revision", "2"], {})).exitCode).toBe(5);
  expect((await runCli([...patch, "--dry-run"], {})).exitCode).toBe(0);
  expect(f.command).not.toHaveBeenCalled();
  f.command.mockResolvedValueOnce({ commandId: "request", status: "accepted", result: {}, error: null });
  expect((await runCli([...patch, "--if-revision", "3"], {})).exitCode).toBe(0);
  expect(f.command).toHaveBeenCalledWith(
    "library.update",
    { entryId: "s", revision: 3, group: "review", resource: skill.resource },
    undefined,
  );
});

it.each(["edit", "remove"])("resumes %s after a completed batch without requiring deleted entries", async (action) => {
  vi.resetAllMocks();
  const entries = Array.from({ length: 201 }, (_, i) => ({
    id: `resource-${i}`,
    resource: { kind: "skill", name: `Demo-${i}` },
    revision: 2,
    targets: [],
  }));
  const environment = { host: { id: "host", dataEpoch: "epoch" }, library: entries };
  f.snapshot.mockResolvedValue(environment);
  const resources = {
    action,
    entryIds: entries.map((e) => e.id),
    ...(action === "edit" ? { change: { kind: "group", value: "test" } } : {}),
  };
  const preview = await invoke("plan", { resources });
  expect(preview.exitCode).toBe(0);
  const { plan, steps, impact } = JSON.parse(preview.stdout).data;
  expect(impact).toHaveLength(201);
  expect(f.command).not.toHaveBeenCalled();
  environment.library = entries.slice(200);
  const accepted = (id: string) => ({ commandId: id, status: "accepted", at: 1, result: null, error: null });
  f.getReceipt.mockImplementation(async (id) => (id === steps[0].commandId ? accepted(id) : null));
  f.command.mockResolvedValueOnce(accepted(steps[1].commandId));
  expect((await invoke("apply-plan", plan)).exitCode).toBe(0);
  expect(f.command).toHaveBeenCalledTimes(1);
  expect(f.command.mock.calls[0]![0]).toBe(`library.${action}Batch`);
  expect(f.command.mock.calls[0]![1].entries).toEqual([{ entryId: "resource-200", revision: 2 }]);
});

it("distinguishes an unavailable window from a lost acknowledgement before sending any settings command", async () => {
  vi.resetAllMocks();
  f.snapshot.mockResolvedValue({ host: { id: "host", dataEpoch: "epoch" } });
  f.settingsQuery.mockResolvedValue({ result: "outcome_unknown" });
  const request = { window: { target: "window", items: [{ key: "appearance.backdrop", value: "botanical" }] } };
  for (const args of [
    ["get", "appearance.backdrop", "--target", "window"],
    ["set", "appearance.backdrop=botanical", "--target", "window"],
    ["manage", "--input", '{"kind":"client-status"}', "--target", "window"],
    ["plan", "--input", JSON.stringify(request)],
  ]) {
    const out = await runCli(["settings", ...args, "--json"], {});
    expect(out.exitCode).toBe(4);
    expect(JSON.parse(out.stdout).error).toMatchObject({ code: "workbench_unavailable", retryable: true });
    expect(JSON.parse(out.stdout).error.commandId).toBeFalsy();
  }
  f.settingsQuery.mockResolvedValueOnce({ result: "human_only" });
  expect((await invoke("plan", request)).exitCode).toBe(3);
  f.settingsQuery.mockResolvedValueOnce({ result: "command_conflict" });
  expect((await invoke("plan", request)).exitCode).toBe(5);
  expect(f.command).not.toHaveBeenCalled();
});

it("reconciles all three domains before revalidation and never replays a rejected or uncertain step", async () => {
  vi.resetAllMocks();
  const snap = {
    host: { id: "h", dataEpoch: "epoch" },
    executors: [{ id: "codex" }],
    workspaces: [{ id: "w" }],
    library: [{ id: "l", resource: { kind: "instruction" }, revision: 3 }],
  };
  f.snapshot.mockResolvedValue(snap);
  f.settingsQuery.mockResolvedValue({ result: "preview", version: "v1" });
  f.agentConfig.mockResolvedValue({ workspaceId: "w", executor: "codex", version: "v1", stored: { model: null } });
  const preview = await invoke("plan", {
    window: { target: "window", items: [{ key: "appearance.mode", value: "dark" }] },
    assignment: { workspaceId: "w", executor: "codex", entryIds: ["l"], enabled: true },
    session: { agentId: "a", fast: false },
  });
  const { plan, steps } = JSON.parse(preview.stdout).data;
  const done = (i: number) => ({ commandId: steps[i].commandId, status: "accepted", at: 1, result: null, error: null });
  const status = async (code: number, phase: string) => {
    const out = await invoke("apply-plan", plan);
    expect(out.exitCode).toBe(code);
    const { detail } = JSON.parse(out.stdout).error;
    expect(detail.phase).toBe(phase);
    return detail.steps.map((s: { status: string }) => s.status);
  };
  f.getReceipt.mockResolvedValueOnce(done(0)).mockRejectedValueOnce(new Error("interrupted"));
  expect(await status(1, "receipt")).toEqual(["accepted", "unverified", "unverified"]);
  f.getReceipt
    .mockResolvedValueOnce(done(0))
    .mockResolvedValueOnce({ ...done(1), status: "rejected", error: { code: "outcome_unknown", message: "unknown" } })
    .mockResolvedValueOnce(null);
  expect(await status(6, "receipt")).toEqual(["accepted", "unknown", "not_started"]);
  f.getReceipt
    .mockResolvedValueOnce(done(0))
    .mockResolvedValueOnce({ ...done(1), status: "rejected", error: { code: "library_changed", message: "stale" } })
    .mockResolvedValueOnce(null);
  expect(await status(5, "receipt")).toEqual(["accepted", "rejected", "not_started"]);
  snap.library = [];
  f.getReceipt.mockResolvedValueOnce(done(0)).mockResolvedValueOnce(done(1)).mockResolvedValueOnce(null);
  f.agentConfig.mockResolvedValue({ version: "v2" });
  expect(await status(5, "preview")).toEqual(["accepted", "accepted", "not_started"]);
  expect(f.settingsQuery).toHaveBeenCalledTimes(1);
  expect(f.command).not.toHaveBeenCalled();
});

it("preflights every revision, partitions 201 assignments, and recovers a completed first segment", async () => {
  vi.resetAllMocks();
  const entries = Array.from({ length: 201 }, (_, i) => ({
    id: `example-${i}`,
    resource: { kind: "instruction" },
    revision: 1,
  }));
  const environment = {
    host: { id: "host", dataEpoch: "epoch" },
    executors: [{ id: "codex" }],
    workspaces: [{ id: "w" }],
    library: entries,
  };
  f.snapshot.mockResolvedValue(environment);
  const input = {
    assignment: { executor: "codex", workspaceId: "w", entryIds: entries.map((e) => e.id), enabled: true },
  };
  const preview = await invoke("plan", input);
  expect(preview.exitCode).toBe(0);
  const { plan, steps } = JSON.parse(preview.stdout).data;
  expect(steps.map((s: { label: string; step: string }) => s.step)).toEqual(["library-1", "library-2"]);
  expect(f.command).not.toHaveBeenCalled();
  f.getReceipt.mockResolvedValue(null);
  const last = entries[200]!;
  last.revision = 2;
  expect((await invoke("apply-plan", plan)).exitCode).toBe(5);
  expect(f.command).not.toHaveBeenCalled();
  last.revision = 1;
  const accepted = (id: string): Receipt => ({ commandId: id, status: "accepted", at: 1, result: null, error: null });
  f.command.mockResolvedValueOnce(accepted(steps[0].commandId)).mockRejectedValueOnce(new Error("offline"));
  const partial = await invoke("apply-plan", plan);
  expect(JSON.parse(partial.stdout).error.detail.steps.map((s: { status: string }) => s.status)).toEqual([
    "accepted",
    "failed",
  ]);
  expect(f.command.mock.calls[0]?.[1].entryIds).toHaveLength(200);
  for (const entry of entries.slice(0, 200)) entry.revision++;
  f.getReceipt.mockImplementation(async (id) => (id === steps[0].commandId ? accepted(id) : null));
  f.command.mockResolvedValueOnce(accepted(steps[1].commandId));
  expect((await invoke("apply-plan", plan)).exitCode).toBe(0);
  expect(f.command).toHaveBeenCalledTimes(3);
  expect(f.command.mock.calls[2]?.[1].entryIds).toEqual(["example-200"]);
  f.getReceipt.mockImplementation(async (id) => accepted(id));
  expect((await invoke("apply-plan", plan)).exitCode).toBe(0);
  expect(f.command).toHaveBeenCalledTimes(3);
  environment.host.dataEpoch = "restored";
  expect((await invoke("apply-plan", plan)).exitCode).toBe(2);
});
