import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createHostClient } from "@ramulus/client";
import { AccountVaultRoutes, Routes } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { activeLibraryProfile } from "./application/agents/library-account.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function waitUntil(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startPoolFixture(opts: { executor?: string; home?: string } = {}) {
  const executor = opts.executor ?? "codex";
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "ramulus-pools-"));
  if (!opts.home) {
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  }
  const adapter = createControlledAdapter(executor);
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Account Pool Fixture",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      env: { PATH: "", HOME: home },
    },
  );
  const closeHost = () => host.close();
  cleanup.push(closeHost);
  await host.executors.refresh();

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  const closeServer = () => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  };
  cleanup.push(closeServer);
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;
  const client = createHostClient({ baseUrl: origin, token: host.token });
  if (!client.profiles || !client.vault || !client.bindings || !client.pools) {
    throw new Error("Expected operator client sub-APIs");
  }
  const opClient = {
    ...client,
    profiles: client.profiles,
    vault: client.vault,
    bindings: client.bindings,
    pools: client.pools,
  };
  const wsId = host.repo.workspaces()[0]?.id;
  if (!wsId) throw new Error("Missing workspace");
  async function bindDefaultPool(poolId: string) {
    await opClient.bindings.upsert({
      executor,
      scope: { kind: "executor_default" },
      target: { kind: "account_pool", poolId },
    });
    // A default binding change invalidates readiness and starts a background probe.
    await waitUntil(() => host.executors.info(executor)?.readiness.status === "ready", 4000, "pool executor ready");
  }
  return { home, host, adapter, origin, client: opClient, wsId, closeHost, closeServer, bindDefaultPool };
}

function finishTurn(session: ReturnType<typeof createControlledAdapter>["sessions"][number], text: string) {
  session.emit({ type: "text.delta", key: "m1", delta: text });
  session.emit({ type: "text.done", key: "m1", text });
  session.emit({ type: "turn.done", status: "completed", message: null });
}

describe("Account Pools, Sticky Leases, Auto-Failover, Context Handoff, and Security", () => {
  it("reviews binding precedence, affected pool users and stale edits through the operator SDK", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const { wsId: workspaceId, client } = h;
    const projectId = h.host.repo.workspace(workspaceId)!.projectId;
    const executor = "codex";
    const review = client.bindings.review!;
    const resolve = () => review({ action: "resolve", executor, workspaceId });
    expect((await resolve()).binding).toBeNull();
    await expect(
      review({
        action: "bind",
        input: {
          executor,
          scope: { kind: "workspace", workspaceId },
          target: { kind: "isolated_profile", profileId: "missing" },
        },
      }),
    ).rejects.toMatchObject({ status: 404 });
    const defaults = await client.bindings.upsert({
      executor,
      scope: { kind: "executor_default" },
      target: { kind: "native_default" },
    });
    const testPool = await client.pools.create({
      executor,
      name: "Group",
      members: [{ target: { kind: "native_default" } }],
    });
    const input = {
      executor,
      scope: { kind: "project" as const, projectId },
      target: { kind: "account_pool" as const, poolId: testPool.id },
      envOverrides: { EXAMPLE: "not-for-output" },
    };
    const pending = await review({ action: "bind", input });
    expect(pending.affectedWorkspaces).toContain(workspaceId);
    expect((await resolve()).binding?.id).toBe(defaults.id);
    const applied = await review({ action: "bind", input, version: pending.version! });
    expect(applied.status).toBe("applied");
    expect(JSON.stringify(applied)).not.toContain("not-for-output");
    expect((await resolve()).inherited?.id).toBe(defaults.id);
    const created = await client.command("agent.create", {
      executor,
      workspaceId,
      model: null,
      effort: null,
      parentId: null,
      text: "test",
      mentions: [],
      permissionMode: "auto",
    });
    const id = created.result!.agentId!;
    const session = await h.adapter.waitForSend(1, 1);
    finishTurn(session, "done");
    await waitUntil(() => h.host.repo.agent(id)?.state === "idle");
    const old = await review({ action: "removePool", id: testPool.id });
    expect(old.affectedBindings).toContain(applied.binding?.id);
    expect(old.affectedSessions).toContain(id);
    expect(old.leasedSessions).toContain(id);
    expect(old.fallbackBindings?.find((r) => r.workspaceId === workspaceId)?.binding?.id).toBe(defaults.id);
    const unbind = { action: "unbind" as const, id: applied.binding!.id };
    const beforeOverride = await review(unbind);
    expect(beforeOverride.leasedSessions).toContain(id);
    const original = h.host.repo.agent(id)!;
    h.host.repo.write(() =>
      h.host.repo.saveAgent({ ...original, authBindingOverride: { kind: "native_account", accountId: "selected" } }),
    );
    const overridden = await review(unbind);
    expect(overridden.affectedSessions).not.toContain(id);
    expect(overridden.launchSettingsSessions).toContain(id);
    expect(overridden.leasedSessions).not.toContain(id);
    await expect(review({ ...unbind, version: beforeOverride.version! })).rejects.toMatchObject({ status: 409 });
    const independent = await review({ action: "updatePool", id: testPool.id, input: { strategy: "round_robin" } });
    expect(independent.affectedSessions).not.toContain(id);
    expect(independent.leasedSessions).toContain(id);
    expect(independent.launchSettingsSessions).toEqual([]);
    h.host.repo.write(() => h.host.repo.saveAgent(original));
    const changed = await client.bindings.upsert({
      executor,
      scope: { kind: "workspace", workspaceId },
      target: { kind: "native_default" },
    });
    await expect(review({ action: "removePool", id: testPool.id, version: old.version! })).rejects.toMatchObject({
      status: 409,
    });
    expect(h.host.accountPools.get(testPool.id)).not.toBeNull();
    const plan = await review({ action: "unbind", id: changed.id });
    expect(plan.fallbackBindings?.[0]?.binding?.id).toBe(applied.binding?.id);
    await review({ action: "unbind", id: changed.id, version: plan.version! });
    const patch = { action: "updatePool" as const, id: testPool.id, input: { strategy: "round_robin" as const } };
    const edit = await review(patch);
    await expect(review({ ...patch, input: { strategy: "priority" }, version: edit.version! })).rejects.toMatchObject({
      status: 409,
    });
    await review({ ...patch, version: edit.version! });
    expect(h.host.accountPools.get(testPool.id)?.strategy).toBe("round_robin");
    const current = h.host.accountPools.get(testPool.id)!;
    const same = { ...patch, input: { ...patch.input, members: [{ target: { kind: "native_default" as const } }] } };
    const repeated = await review(same);
    expect(repeated.status).toBe("unchanged");
    expect(repeated.members?.[0]?.id).toBe(current.members[0]?.id);
    expect((await review({ ...same, version: repeated.version! })).status).toBe("unchanged");
    expect(await client.pools.update(testPool.id, same.input)).toEqual(current);
    expect(h.host.accountPools.get(testPool.id)).toEqual(current);
    const remove = await review({ action: "removePool", id: testPool.id });
    await review({ action: "removePool", id: testPool.id, version: remove.version! });
    expect(h.host.accountPools.get(testPool.id)).toBeNull();
    expect((await resolve()).binding?.id).toBe(defaults.id);
  });

  it("supports heterogeneous pool CRUD, validation, cascade cleanup, and persisted cooldown across Host restart", async () => {
    const sharedHome = mkdtempSync(join(tmpdir(), "ramulus-pools-persist-"));
    cleanup.push(() => rmSync(sharedHome, { recursive: true, force: true }));

    const h1 = await startPoolFixture({ executor: "codex", home: sharedHome });
    const profA = await h1.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Work Codex A",
      cloneBaseConfig: false,
    });
    const profB = await h1.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Work Codex B",
      cloneBaseConfig: false,
    });
    const apiCred = await h1.client.vault.create({
      label: "OpenAI Fallback Key",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "sk-fallback-pool-key-123456" },
    });

    // Reject duplicate member target
    await expect(
      h1.client.pools.create({
        executor: "codex",
        name: "Dup Pool",
        strategy: "priority",
        members: [
          { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0 },
          { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 1 },
        ],
      }),
    ).rejects.toThrow(/only appear once/i);

    const pool = await h1.client.pools.create({
      executor: "codex",
      name: "Primary Codex Pool",
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Account A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Account B" },
        { target: { kind: "native_default" }, enabled: true, priority: 2, label: "Local Default" },
        { target: { kind: "host_credential", credentialId: apiCred.id }, enabled: true, priority: 3, label: "API Key" },
      ],
      autoSwitchOnRateLimit: true,
      autoSwitchOnAuthFailure: true,
      maxSwitchesPerTurn: 2,
    });
    expect(pool.members).toHaveLength(4);

    // Record a cooldown on member 0 and verify it persists across Host close + reopen
    const firstMemberId = pool.members[0]?.id;
    if (!firstMemberId) throw new Error("Expected member 0");
    h1.host.accountPools.recordFailure(pool.id, firstMemberId, {
      code: "rate_limited",
      retryAfterSec: 900,
      message: "429 quota exceeded",
    });

    await h1.closeServer();
    await h1.closeHost();

    // Restart Host on same dataDir
    const h2 = await startPoolFixture({ executor: "codex", home: sharedHome });
    const poolsAfterRestart = await h2.client.pools.list();
    expect(poolsAfterRestart).toHaveLength(1);
    const persisted = poolsAfterRestart[0];
    expect(persisted?.id).toBe(pool.id);
    expect(persisted?.health?.[firstMemberId]?.status).toBe("cooling_down");
    expect((persisted?.health?.[firstMemberId]?.cooldownUntil ?? 0) > Date.now()).toBe(true);

    // Manual clear cooldown removes the cooldown record (back to default healthy)
    const cleared = await h2.client.pools.clearCooldown(pool.id, firstMemberId);
    expect(cleared.health?.[firstMemberId]).toBeUndefined();

    // Deleting a referenced profile or credential cascades out of pool members cleanly
    await h2.client.profiles.remove(profB.id);
    await h2.client.vault.remove(apiCred.id);
    const afterCascade = await h2.client.pools.list();
    expect(afterCascade[0]?.members.map((m) => m.target.kind)).toEqual(["isolated_profile", "native_default"]);
  });

  it("preserves sticky lease across turns, handles zero-side-effect 429 retry, and ignores overloaded 503", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Codex A",
      cloneBaseConfig: false,
    });
    const profB = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Codex B",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Sticky Pool",
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Codex A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Codex B" },
      ],
    });
    await h.bindDefaultPool(pool.id);

    // Turn 1 pins sticky lease to Codex A
    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Hello first turn",
      mentions: [],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const agentId = created.result?.agentId;
    if (!agentId) throw new Error("Missing agentId");
    const s1 = await h.adapter.waitForSend(1, 1);
    expect(s1.options.env?.CODEX_HOME).toBe(profA.directory);
    finishTurn(s1, "Done on A");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "turn 1 idle");
    expect(h.host.repo.agent(agentId)?.poolLease?.label).toBe("Codex A");

    // Turn 2 hits overloaded (503) -> must NOT failover or cool down Codex A
    await h.client.command("agent.send", {
      agentId,
      text: "Check overloaded handling",
      mentions: [],
      mode: "queue",
    });
    await h.adapter.waitForSend(1, 2);
    s1.emit({ type: "error", code: "overloaded", message: "503 Service overloaded", retryable: true });
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "failed", 4000, "503 failed");
    expect(h.adapter.sessions).toHaveLength(1);
    const poolAfter503 = h.host.accountPools.get(pool.id);
    const memberAId = pool.members[0]?.id ?? "";
    expect(poolAfter503?.health?.[memberAId]?.status ?? "healthy").toBe("healthy");

    // Turn 3 hits zero-side-effect rate_limited -> transparently switches to Codex B & retries same turn
    await h.client.command("agent.send", {
      agentId,
      text: "Trigger clean rate limit retry",
      mentions: [],
      mode: "queue",
    });
    const s1Retry = await h.adapter.waitForSend(2, 1);
    expect(s1Retry.options.env?.CODEX_HOME).toBe(profA.directory);
    s1Retry.emit({
      type: "error",
      code: "rate_limited",
      message: "429 Too Many Requests",
      retryable: true,
      retryAfterSec: 300,
    });

    const s2 = await h.adapter.waitForSend(3, 1);
    expect(s2.options.env?.CODEX_HOME).toBe(profB.directory);
    expect(s2.sent[0]?.text).toContain("Trigger clean rate limit retry");
    finishTurn(s2, "Succeeded seamlessly on B");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "turn 3 idle on B");

    const updatedAgent = h.host.repo.agent(agentId);
    expect(updatedAgent?.poolLease?.label).toBe("Codex B");
    expect(updatedAgent?.poolLease?.switchCount).toBe(1);
    const poolAfter429 = h.host.accountPools.get(pool.id);
    expect(poolAfter429?.health?.[memberAId]?.status).toBe("cooling_down");

    const items = h.host.repo.items(agentId);
    expect(items.some((i) => i.kind === "note" && i.text.includes('switched to "Codex B"'))).toBe(true);
  });

  it("handles mid-turn 429 after tool output via carried_context and automatic continuation turn", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Account Alpha",
      cloneBaseConfig: false,
    });
    const profB = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Account Beta",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Mid-Turn Pool",
      strategy: "priority",
      members: [
        {
          target: { kind: "isolated_profile", profileId: profA.id },
          enabled: true,
          priority: 0,
          label: "Account Alpha",
        },
        {
          target: { kind: "isolated_profile", profileId: profB.id },
          enabled: true,
          priority: 1,
          label: "Account Beta",
        },
      ],
    });
    await h.bindDefaultPool(pool.id);

    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Refactor config and run tests",
      mentions: [],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const s1 = await h.adapter.waitForSend(1, 1);

    // Emit a completed tool call and partial assistant output before hitting 429
    s1.emit({
      type: "tool.started",
      callId: "call-edit-1",
      toolKind: "edit",
      title: "Edit src/config.ts",
      input: { path: "src/config.ts" },
      locations: [{ path: "src/config.ts", line: 10 }],
    });
    s1.emit({
      type: "tool.done",
      callId: "call-edit-1",
      status: "completed",
      output: "Updated src/config.ts successfully",
      exitCode: 0,
      diffs: null,
    });
    s1.emit({ type: "text.delta", key: "m-partial", delta: "I updated src/config.ts; now running tests..." });
    s1.emit({
      type: "error",
      code: "rate_limited",
      message: "429 Quota reached mid-turn",
      retryable: true,
      retryAfterSec: 600,
    });

    // Automatic continuation turn should dispatch on Account Beta carrying the prior tool context
    const s2 = await h.adapter.waitForSend(2, 1);
    expect(s2.options.env?.CODEX_HOME).toBe(profB.directory);
    const continuationPrompt = s2.sent[0]?.text ?? "";
    expect(continuationPrompt).toContain("src/config.ts");
    expect(continuationPrompt).toContain("Continue the interrupted task");
    finishTurn(s2, "Tests passed after continuation on Beta!");

    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "continuation turn completed");
    const items = h.host.repo.items(agentId);
    expect(
      items.some((i) => i.kind === "tool_call" && i.title === "Edit src/config.ts" && i.status === "completed"),
    ).toBe(true);
    expect(items.some((i) => i.kind === "carried_context" && i.deliveryStatus === "injected")).toBe(true);
    expect(h.host.repo.agent(agentId)?.poolLease?.label).toBe("Account Beta");
  }, 15_000);

  it("switches to heterogeneous API key on auth_required, respects circuit breaker & pending approval, and reports exhaustion recovery time", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Expired OAuth",
      cloneBaseConfig: false,
    });
    const apiCred = await h.client.vault.create({
      label: "Backup API Key",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "sk-backup-key-99999" },
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Auth + Fallback Pool",
      strategy: "priority",
      members: [
        {
          target: { kind: "isolated_profile", profileId: profA.id },
          enabled: true,
          priority: 0,
          label: "Expired OAuth",
        },
        {
          target: { kind: "host_credential", credentialId: apiCred.id },
          enabled: true,
          priority: 1,
          label: "Backup API Key",
        },
      ],
      maxSwitchesPerTurn: 1,
    });

    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Run with fallback",
      mentions: [],
    });
    const agentId = created.result?.agentId ?? "";
    const s1 = await h.adapter.waitForSend(1, 1);
    expect(s1.options.env?.CODEX_HOME).toBe(profA.directory);

    // auth_required marks member A invalid and fails over to API key member B
    s1.emit({ type: "error", code: "auth_required", message: "401 Unauthorized token revoked", retryable: false });
    const s2 = await h.adapter.waitForSend(2, 1);
    expect(s2.options.env?.OPENAI_API_KEY).toBe("sk-backup-key-99999");

    const memberAId = pool.members[0]?.id ?? "";
    const memberBId = pool.members[1]?.id ?? "";
    expect(h.host.accountPools.get(pool.id)?.health?.[memberAId]?.status).toBe("invalid");

    // Now member B also hits 429 -> maxSwitchesPerTurn=1 AND pool exhausted -> stops cleanly & reports recovery time
    s2.emit({
      type: "error",
      code: "rate_limited",
      message: "429 Limit reached on API key",
      retryable: true,
      retryAfterSec: 420,
    });
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "failed", 4000, "exhausted turn failed");
    const errItem = h.host.repo.items(agentId).findLast((i) => i.kind === "error");
    expect(errItem?.kind).toBe("error");

    // Next turn while all members are cooling down / invalid fails fast with earliest recovery message
    await h.client.command("agent.send", {
      agentId,
      text: "Try while all cooling down",
      mentions: [],
      mode: "queue",
    });
    await waitUntil(
      () => {
        const realTurns = h.host.repo.turns(agentId).filter((t) => t.index > 0);
        return realTurns.length >= 2 && realTurns.at(-1)?.status === "failed";
      },
      4000,
      "fast exhaustion",
    );
    const turn2 = h.host.repo
      .turns(agentId)
      .filter((t) => t.index > 0)
      .sort((a, b) => a.index - b.index)
      .at(-1);
    const exhaustedErr = h.host.repo.items(agentId).find((i) => i.turnId === turn2?.id && i.kind === "error");
    expect(exhaustedErr?.kind === "error" && exhaustedErr.message).toContain("All accounts in pool");
    expect(exhaustedErr?.kind === "error" && exhaustedErr.message).toContain("Backup API Key");

    // Verify pending human approval suppresses failover
    await h.client.pools.clearCooldown(pool.id, memberAId);
    await h.client.pools.clearCooldown(pool.id, memberBId);
    const created2 = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Wait for permission",
      mentions: [],
    });
    const agentId2 = created2.result?.agentId ?? "";
    const s3 = await h.adapter.waitForSend(3, 1);
    s3.emit({
      type: "permission.requested",
      requestId: "req-1",
      toolCallId: null,
      title: "Run Bash command",
      detail: "echo hi",
      options: [
        { id: "allow", label: "Allow", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ],
    });
    await waitUntil(() => h.host.repo.agent(agentId2)?.state === "waiting", 4000, "waiting for approval");
    const countBefore = h.adapter.sessions.length;
    s3.emit({ type: "error", code: "rate_limited", message: "429 during pending approval", retryable: true });
    await waitUntil(
      () => h.host.repo.agent(agentId2)?.state === "failed",
      4000,
      "pending approval turn failed without failover",
    );
    expect(h.adapter.sessions).toHaveLength(countBefore);
  });

  it("supports manual agent.switchAccount A->B->A restoring prior authTargetKey nativeId and spreads child agents across round_robin pool", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const profA = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Member A",
      cloneBaseConfig: false,
    });
    const profB = await h.client.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "Member B",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "RR Pool",
      strategy: "round_robin",
      members: [
        { target: { kind: "isolated_profile", profileId: profA.id }, enabled: true, priority: 0, label: "Member A" },
        { target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 1, label: "Member B" },
      ],
    });
    const memberAId = pool.members[0]?.id ?? "";
    const memberBId = pool.members[1]?.id ?? "";

    // Parent pinned to Member A
    const parentRes = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      authBindingOverride: { kind: "account_pool", poolId: pool.id },
      parentId: null,
      text: "Parent turn 1",
      mentions: [],
    });
    const parentId = parentRes.result?.agentId ?? "";
    const sParent1 = await h.adapter.waitForSend(1, 1);
    const nativeIdA = sParent1.nativeRef()?.nativeId;
    expect(nativeIdA).toBeTruthy();
    finishTurn(sParent1, "Parent done on A");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle");
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberAId);

    // Child subagent inherits account_pool binding WITHOUT parent's poolLease, so round_robin picks Member B
    const childRes = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId,
      text: "Child turn 1",
      mentions: [],
    });
    const childId = childRes.result?.agentId ?? "";
    const sChild = await h.adapter.waitForSend(2, 1);
    expect(sChild.options.env?.CODEX_HOME).toBe(profB.directory);
    finishTurn(sChild, "Child done on B");
    await waitUntil(() => h.host.repo.agent(childId)?.state === "idle", 4000, "child idle");
    expect(h.host.repo.agent(childId)?.poolLease?.memberId).toBe(memberBId);

    const inspection = await h.client.agentIdentity!(parentId, { memberId: memberBId });
    expect(inspection.current).toMatchObject({ kind: "account_pool", source: "session", selectedMemberId: memberAId });
    expect(inspection.proposed.selectedMemberId).toBe(memberBId);
    expect(inspection.lease?.memberId).toBe(memberAId);
    expect(JSON.stringify(inspection)).not.toContain(profB.directory);
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberAId);
    // Manual switch parent A -> B -> send turn -> switch back B -> A -> resumes nativeIdA
    await h.client.command("agent.switchAccount", {
      agentId: parentId,
      expectedConfig: inspection.version,
      poolId: pool.id,
      memberId: memberBId,
    });
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberBId);
    const stale = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      poolId: pool.id,
      memberId: memberAId,
      expectedConfig: inspection.version,
    });
    expect(stale.error?.code).toBe("command_conflict");
    expect(h.host.repo.agent(parentId)?.poolLease?.memberId).toBe(memberBId);

    await h.client.command("agent.send", {
      agentId: parentId,
      text: "Parent turn 2 on B",
      mentions: [],
      mode: "queue",
    });
    const sParentOnB = await h.adapter.waitForSend(3, 1);
    expect(sParentOnB.options.env?.CODEX_HOME).toBe(profB.directory);
    finishTurn(sParentOnB, "Done on B");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle on B");

    const swBack = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      poolId: pool.id,
      memberId: memberAId,
    });
    expect(swBack.result?.mode).toBe("resume_delta");

    await h.client.command("agent.send", {
      agentId: parentId,
      text: "Parent turn 3 back on A",
      mentions: [],
      mode: "queue",
    });
    const sParentBackA = await h.adapter.waitForSend(4, 1);
    expect(sParentBackA.options.env?.CODEX_HOME).toBe(profA.directory);
    expect(sParentBackA.resumedFrom?.nativeId).toBe(nativeIdA);
    finishTurn(sParentBackA, "Resumed native A!");
    await waitUntil(() => h.host.repo.agent(parentId)?.state === "idle", 4000, "parent idle back on A");

    // Reusing the row ID for a different account must not carry over a lease or a cooldown.
    const priorLease = h.host.repo.agent(parentId)?.poolLease;
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBe(profA.id);
    h.host.accountPools.recordFailure(pool.id, memberAId, { code: "rate_limited" });
    h.host.accountPools.update(pool.id, {
      members: [
        { id: memberAId, target: { kind: "isolated_profile", profileId: profB.id }, enabled: true, priority: 0 },
      ],
    });
    expect(h.host.accountPools.get(pool.id)?.health?.[memberAId]).toBeUndefined();
    expect(h.host.accountPools.selectMember(pool.id, { currentLease: priorLease })).toMatchObject({
      kind: "selected",
      sticky: false,
    });
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBeUndefined();
    const next = await h.client.agentIdentity!(parentId, { memberId: memberAId });
    const swapped = await h.client.command("agent.switchAccount", {
      agentId: parentId,
      memberId: memberAId,
      expectedConfig: next.version,
    });
    expect(swapped.error).toBeFalsy();
    expect(swapped.result?.mode).not.toBe("noop");
    expect(h.host.repo.agent(parentId)?.poolLease?.targetKey).toBe(`profile:${profB.id}`);
    expect(activeLibraryProfile(h.host.repo, h.host.repo.agent(parentId)!)).toBe(profB.id);
  });

  it("writes back passive Claude rate_limit_event notices to profile quota summary and enforces Ramulus-Agent 403 / human_only boundaries", async () => {
    const h = await startPoolFixture({ executor: "claude" });
    const prof = await h.client.profiles.create({
      executor: "claude",
      mode: "managed",
      name: "Claude Main",
      cloneBaseConfig: false,
    });
    const pool = await h.client.pools.create({
      executor: "claude",
      name: "Claude Pool",
      strategy: "priority",
      members: [
        { target: { kind: "isolated_profile", profileId: prof.id }, enabled: true, priority: 0, label: "Claude Main" },
      ],
    });
    await h.bindDefaultPool(pool.id);

    const created = await h.client.command("agent.create", {
      workspaceId: h.wsId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Run Claude turn",
      mentions: [],
    });
    expect(created.status, created.error?.message).toBe("accepted");
    const agentId = created.result?.agentId ?? "";
    const s1 = await h.adapter.waitForSend(1, 1);
    s1.emit({
      type: "status.notice",
      level: "warning",
      message: "Approaching 5-hour Claude usage cap",
      code: "rate_limited",
      retryDelayMs: 120_000,
    });
    finishTurn(s1, "Completed with passive rate notice");
    await waitUntil(() => h.host.repo.agent(agentId)?.state === "idle", 4000, "claude idle");

    const updatedProf = h.host.repo.agentProfile(prof.id);
    expect(updatedProf?.lastAccountSummary?.rateLimits?.windows?.[0]?.usedPercent).toBe(100);
    expect((updatedProf?.lastAccountSummary?.rateLimits?.windows?.[0]?.resetsAt ?? 0) > Date.now()).toBe(true);

    // Agent-scoped token security boundaries: 403 on /api/account-pools*, human_only on agent.switchAccount, scrubbed snapshot
    const agentToken = h.host.agentAccess.issueSessionToken(agentId);
    const agentHeaders = {
      authorization: `Ramulus-Agent ${agentToken}`,
      "content-type": "application/json",
    };
    const poolsResp = await fetch(h.origin + AccountVaultRoutes.pools, { headers: agentHeaders });
    expect(poolsResp.status).toBe(403);

    const switchResp = await fetch(h.origin + Routes.commands, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        type: "agent.switchAccount",
        commandId: "cmd-agent-switch-denied",
        agentId,
        poolId: pool.id,
        memberId: pool.members[0]?.id,
      }),
    });
    expect(switchResp.status).toBe(403);

    const snapResp = await fetch(h.origin + Routes.snapshot, { headers: agentHeaders });
    expect(snapResp.status).toBe(200);
    const snapJson = (await snapResp.json()) as { accountPools?: unknown[] };
    expect(snapJson.accountPools ?? []).toEqual([]);
    const readAsAgent = async (path: string) => {
      const r = await fetch(h.origin + path, { headers: agentHeaders });
      expect(r.status).toBe(200);
      return r.text();
    };
    expect(h.host.repo.agent(agentId)?.poolLease?.poolId).toBe(pool.id);
    for (const payload of [
      JSON.stringify(snapJson),
      await readAsAgent(`/api/agents/${agentId}`),
      await readAsAgent(`/api/agents/${agentId}/conversation?includeAgent=1`),
    ]) {
      expect(payload).toContain(agentId);
      expect(payload).not.toContain(pool.id);
      expect(payload).not.toContain(prof.id);
    }
    const before = h.host.repo.lastSeq();
    await h.client.command("agent.rename", { agentId, title: "replayed rename" });
    const events = await fetch(`${h.origin}${Routes.events}?since=${before}`, {
      headers: agentHeaders,
      signal: AbortSignal.timeout(5000),
    });
    expect(events.status).toBe(200);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      let received = "";
      for (const title of ["replayed rename", "live rename"]) {
        if (title === "live rename") await h.client.command("agent.rename", { agentId, title });
        while (!received.includes(title)) {
          const item = await reader.read();
          if (item.done) break;
          received += item.value;
        }
        expect(received).toContain(title);
        expect(received).not.toContain(pool.id);
        expect(received).not.toContain(prof.id);
      }
    } finally {
      await reader.cancel();
    }
    expect((await h.client.snapshot()).agents.find((a) => a.id === agentId)?.poolLease?.poolId).toBe(pool.id);
  });

  it("never resolves native launch options for an exhausted pool, including discovery outside a turn", async () => {
    const h = await startPoolFixture();
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Required pool",
      members: [{ target: { kind: "native_default" } }],
    });
    await h.bindDefaultPool(pool.id);
    const resolve = () => h.host.authResolver.resolveForTarget({ executor: "codex", workspaceId: h.wsId }, null);
    const id = pool.members[0]!.id;
    expect(resolve().resolvedPoolMemberId).toBe(id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "auth_required" });
    expect(resolve).toThrow(expect.objectContaining({ code: "auth_required" }));
    expect(() => h.host.authResolver.resolveForProbe("codex")).toThrow(
      expect.objectContaining({ code: "auth_required" }),
    );
    h.host.accountPools.clearCooldown(pool.id, id);
    h.host.accountPools.recordFailure(pool.id, id, { code: "rate_limited", retryAfterSec: 90 });
    expect(resolve).toThrow(expect.objectContaining({ code: "rate_limited" }));
    h.host.accountPools.clearCooldown(pool.id, id);
    expect(resolve().resolvedPoolMemberId).toBe(id);
  });

  it("discards obsolete pool probes across replacement, cancellation and a newer access failure", async () => {
    const h = await startPoolFixture();
    const adapter = h.host.executors.adapter("codex")!;
    let releaseFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let count = 0;
    Object.assign(adapter, {
      auth: {
        ...adapter.auth,
        probeProfile: async () => {
          const index = ++count;
          if (index === 1) await first;
          return { state: index === 1 ? "unauthenticated" : "authenticated", account: null };
        },
      },
    });
    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Changing",
      members: [{ target: { kind: "native_default" } }],
    });
    const { accountPools } = h.host;
    const id = pool.members[0]!.id;
    const pending = accountPools.probeAll(pool.id);
    const replacement = await h.client.vault.create({
      label: "Fixture",
      kind: "api_key",
      provider: "openai",
      secrets: { apiKey: "fixture-key" },
    });
    accountPools.update(pool.id, {
      members: [{ id, target: { kind: "host_credential", credentialId: replacement.id } }],
    });
    releaseFirst();
    expect((await pending).health?.[id]).toBeUndefined();
    accountPools.update(pool.id, { members: [{ id, target: { kind: "native_default" } }] });
    const controller = new AbortController();
    const canceled = accountPools.probeAll(pool.id, controller.signal);
    controller.abort();
    await canceled;
    const next = accountPools.probeAll(pool.id);
    accountPools.recordFailure(pool.id, id, { code: "auth_required" });
    expect((await next).health?.[id]?.status).toBe("invalid");
    expect(count).toBe(3);
    expect((await accountPools.probeAll(pool.id)).health?.[id]?.status).toBe("healthy");
    expect(count).toBe(4);
  });

  it("probes native_default members during pool probeAll and marks exhausted native defaults as cooling_down", async () => {
    const h = await startPoolFixture({ executor: "codex" });
    const adapter = h.host.executors.adapter("codex");
    expect(adapter).toBeTruthy();
    const resetsAt = Date.now() + 3_600_000;
    const prevAuth = adapter!.auth;
    (adapter as { auth?: typeof prevAuth }).auth = {
      ...prevAuth,
      probeProfile: async () => ({
        state: "authenticated",
        account: {
          id: "native-codex",
          provider: "openai",
          source: "native_store",
          authKind: "subscription_oauth",
          status: "rate_limited",
          email: "native@openai.test",
          displayName: "Native Codex",
          orgOrWorkspace: null,
          plan: "Plus",
          endpoint: null,
          expiresAt: null,
          rateLimits: {
            windows: [{ id: "primary", label: "5-hour window", usedPercent: 100, resetsAt, textOnly: false }],
            ordinaryUsageAllowed: false,
            spendControlReached: false,
            updatedAt: Date.now(),
          },
          isActive: true,
        },
      }),
    };

    const pool = await h.client.pools.create({
      executor: "codex",
      name: "Native Probe Pool",
      strategy: "highest_headroom",
      members: [{ target: { kind: "native_default" }, enabled: true, priority: 0, label: "Native Default" }],
    });
    const probed = await h.client.pools.probe(pool.id, { force: true });
    const memberId = pool.members[0]!.id;
    expect(probed.health?.[memberId]?.status).toBe("cooling_down");
    expect(probed.health?.[memberId]?.cooldownUntil).toBe(resetsAt);
  });
});
