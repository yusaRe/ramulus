import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type AccountChange,
  type AccountImpact,
  type AccountPool,
  type AccountReadback,
  type ExecutorAuthInfo,
  type ExecutorBinding,
  type ExecutorBindingTarget,
  type ExecutorBindingUpsertInput,
  type ProfileProbeResult,
  selectExecutorBinding,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";

/** An executor's default probe can be for a profile, pool, or gateway instead of the native store. */
export function probesNativeAccount(repo: Pick<CommandStore, "executorBindings">, executor: string) {
  const binding = repo.executorBindings(executor).find((item) => item.scope.kind === "executor_default");
  return (
    !binding ||
    ((binding.target.kind === "native_default" || binding.target.kind === "native_account") &&
      !Object.keys(binding.envOverrides).length)
  );
}

export function accountReadback(
  action: "switch" | "logout",
  request: {
    accountId?: string | null | undefined;
    provider?: string | null | undefined;
    workspaceAccountId?: string | null | undefined;
  },
  auth: ExecutorAuthInfo | ProfileProbeResult | null | undefined,
): AccountReadback {
  if (!auth || auth.state === "unknown" || request.workspaceAccountId) return "unknown";
  if (auth.state === "unauthenticated") return action === "logout" ? "observed" : "mismatch";
  const accounts = "accounts" in auth ? auth.accounts : auth.account ? [auth.account] : [];
  const id = "activeAccountId" in auth ? auth.activeAccountId : auth.account?.id;
  if (action === "switch") {
    if (!id || auth.state !== "authenticated") return "unknown";
    const active = accounts.find((item) => item.id === id);
    if (request.provider && !active) return "unknown";
    if (request.provider && active?.provider !== request.provider) return "mismatch";
    if (active && (!active.isActive || active.status === "expired" || active.status === "invalid")) return "mismatch";
    return id === request.accountId ? "observed" : "mismatch";
  }
  if (!request.accountId && !request.provider) return auth.state === "authenticated" ? "mismatch" : "unknown";
  if (
    accounts.some(
      (a) =>
        (!request.accountId || a.id === request.accountId) && (!request.provider || a.provider === request.provider),
    )
  )
    return "mismatch";
  // A single active account or an incomplete probe cannot prove that another account was removed.
  return "accounts" in auth && auth.topology === "multi-provider" && auth.state === "authenticated" && accounts.length
    ? "observed"
    : "unknown";
}

function summary(b: ExecutorBinding | null | undefined): AccountImpact["binding"] {
  return b
    ? {
        id: b.id,
        scope: b.scope,
        target: b.target,
        customBinary: !!b.customBinary,
        environmentKeys: Object.keys(b.envOverrides),
      }
    : null;
}

export function prepareBinding(repo: CommandStore, input: ExecutorBindingUpsertInput) {
  const current = repo.executorBindings(input.executor).find((b) => isDeepStrictEqual(b.scope, input.scope));
  const next: ExecutorBinding = {
    id: current?.id ?? `bind_${randomUUID().slice(0, 10)}`,
    executor: input.executor,
    scope: input.scope,
    target: input.target,
    envOverrides: input.envOverrides ?? current?.envOverrides ?? {},
    customBinary: input.customBinary === undefined ? (current?.customBinary ?? null) : input.customBinary,
    updatedAt: Date.now(),
  };
  const changed = !current || !isDeepStrictEqual(current, { ...next, updatedAt: current.updatedAt });
  return { current, next: changed ? next : current, changed };
}

function required<T>(value: T | null | undefined, name: string): T {
  if (!value) throw new CommandError("not_found", `${name} not found`);
  return value;
}

/** Resolve without probing an executor, acquiring a lease or loading any secrets. */
function targetRevision(repo: CommandStore, executor: string, target: ExecutorBindingTarget): unknown {
  switch (target.kind) {
    case "account_pool": {
      const pool = required(repo.accountPool(target.poolId), "Account pool");
      if (pool.executor !== executor) throw new CommandError("invalid", "Account pool belongs to a different executor");
      return [pool.configRevision, pool.updatedAt, pool.members.map((m) => targetRevision(repo, executor, m.target))];
    }
    case "isolated_profile": {
      const profile = required(repo.agentProfile(target.profileId), "Profile");
      if (profile.executor !== executor) throw new CommandError("invalid", "Profile belongs to a different executor");
      return profile.configRevision ?? profile.updatedAt;
    }
    case "host_credential": {
      const credential = required(repo.vaultCredential(target.credentialId), "Credential");
      if (credential.kind === "mcp_secret")
        throw new CommandError("invalid", "MCP credentials cannot be used for executor sign-in");
      return credential.configRevision ?? credential.updatedAt;
    }
    default:
      return null;
  }
}

interface AccountPoolActions {
  prepareUpdate: (pool: AccountPool, patch: Extract<AccountChange, { action: "updatePool" }>["input"]) => AccountPool;
  update: (id: string, patch: Extract<AccountChange, { action: "updatePool" }>["input"]) => unknown;
  remove: (id: string) => boolean;
}

export function accountChange(
  repo: CommandStore,
  pools: AccountPoolActions,
  origin: string,
  request: AccountChange,
): AccountImpact {
  const { action } = request;
  const base = {
    action,
    binding: null,
    inherited: null,
    version: null,
    poolId: null,
    affectedBindings: [],
    affectedWorkspaces: [],
    affectedSessions: [],
    leasedSessions: [],
  };
  if (request.action === "resolve") {
    const { executor, workspaceId } = request;
    const ws = required(repo.workspace(workspaceId), "Workspace");
    const available = repo.executorBindings(executor);
    const selected = selectExecutorBinding(available, executor, workspaceId, ws.projectId);
    const inherited = selectExecutorBinding(
      available.filter((b) => b.id !== selected?.id),
      executor,
      workspaceId,
      ws.projectId,
    );
    return {
      ...base,
      executor,
      status: "resolved",
      binding: summary(selected),
      inherited: summary(inherited),
      poolId: selected?.target.kind === "account_pool" ? selected.target.poolId : null,
    };
  }

  const prepared = request.action === "bind" ? prepareBinding(repo, request.input) : null;
  const existing =
    request.action === "unbind" ? required(repo.executorBinding(request.id), "Binding") : prepared?.current;
  const pool =
    request.action === "updatePool" || request.action === "removePool"
      ? required(repo.accountPool(request.id), "Account pool")
      : null;
  const binding = prepared?.next ?? existing;
  const executor = required(pool?.executor ?? binding?.executor, "Executor");
  const nextPool = pool && request.action === "updatePool" ? pools.prepareUpdate(pool, request.input) : null;
  const revisions: unknown[] = [];
  if (prepared) {
    const scope = prepared.next.scope;
    if (scope.kind === "workspace") required(repo.workspace(scope.workspaceId), "Workspace");
    if (scope.kind === "project") required(repo.project(scope.projectId), "Project");
    revisions.push(targetRevision(repo, executor, prepared.next.target));
  }
  if (request.action === "updatePool" && pool) {
    const unique = new Set<string>(),
      ids = new Set<string>();
    for (const m of request.input.members ?? pool.members) {
      const key = JSON.stringify(m.target);
      if (unique.has(key) || (m.id && ids.has(m.id))) throw new CommandError("invalid", "Repeated pool member");
      unique.add(key);
      if (m.id) ids.add(m.id);
      revisions.push(targetRevision(repo, executor, m.target));
    }
  }
  const prior = repo.executorBindings(executor);
  const after = prepared ? [...prior.filter((b) => b.id !== existing?.id), prepared.next] : prior;
  const affected = pool
    ? prior.filter((b) => b.target.kind === "account_pool" && b.target.poolId === pool.id)
    : existing
      ? [existing]
      : [];
  const workspaces = repo.workspaces().filter((ws) => {
    const active = selectExecutorBinding(after, executor, ws.id, ws.projectId);
    return (
      !!active &&
      (pool ? active.target.kind === "account_pool" && active.target.poolId === pool.id : active.id === binding?.id)
    );
  });
  const scopeIds = new Set(workspaces.map((ws) => ws.id));
  const removed = new Set(affected.map((b) => b.id));
  const remaining = prior.filter((b) => !removed.has(b.id));
  const deleting = action === "unbind" || action === "removePool";
  const launchChanges = new Set<string>();
  const fallbacks = new Map<string, ExecutorBinding | null>();
  const seenTargets = new Set<string>();
  for (const w of workspaces) {
    const before = selectExecutorBinding(prior, executor, w.id, w.projectId);
    const next = selectExecutorBinding(deleting ? remaining : after, executor, w.id, w.projectId);
    if (deleting) {
      fallbacks.set(w.id, next);
      if (next && !seenTargets.has(next.id)) {
        revisions.push(targetRevision(repo, executor, next.target));
        seenTargets.add(next.id);
      }
    }
    if (
      (before?.customBinary ?? null) !== (next?.customBinary ?? null) ||
      !isDeepStrictEqual(before?.envOverrides ?? {}, next?.envOverrides ?? {})
    )
      launchChanges.add(w.id);
  }
  const fallbackBindings = deleting
    ? workspaces.map((w) => ({
        workspaceId: w.id,
        binding: summary(fallbacks.get(w.id)),
      }))
    : undefined;
  const agents = repo.agents().filter((a) => a.executor === executor);
  const sessions = agents.filter((a) => {
    if (a.authBindingOverride)
      return !!pool && a.authBindingOverride.kind === "account_pool" && a.authBindingOverride.poolId === pool.id;
    return scopeIds.has(a.workspaceId);
  });
  const launchSettingsSessions = agents.filter((a) => launchChanges.has(a.workspaceId)).map((a) => a.id);
  const leased = pool ? agents.filter((a) => a.poolLease?.poolId === pool.id) : sessions.filter((a) => a.poolLease);
  const { version: expected, ...intent } = request;
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        origin,
        intent,
        revisions,
        prior,
        pool?.configRevision,
        pool?.updatedAt,
        workspaces.map((w) => [w.id, w.projectId]),
        sessions.map((a) => [a.id, a.workspaceId, a.authBindingOverride]),
        launchSettingsSessions,
        leased.map((a) => [a.id, a.poolLease]),
      ]),
    )
    .digest("hex");
  if (expected !== undefined && expected !== version)
    throw new CommandError("command_conflict", "Account configuration changed. Preview it again.");
  const members = nextPool?.members ?? pool?.members;
  // Do not advertise a generated ID until the new member has been persisted.
  const knownIds = new Set(pool?.members.map((m) => m.id));
  if (request.action === "updatePool") for (const m of request.input.members ?? []) if (m.id) knownIds.add(m.id);
  const impact: AccountImpact = {
    ...base,
    executor,
    version,
    status: (prepared && !prepared.changed) || (nextPool && nextPool === pool) ? "unchanged" : "preview",
    binding: summary(existing),
    poolId: pool?.id ?? null,
    affectedBindings: affected.map((b) => b.id),
    ...(fallbackBindings ? { fallbackBindings } : {}),
    affectedWorkspaces: [...scopeIds],
    affectedSessions: sessions.map((a) => a.id),
    launchSettingsSessions,
    leasedSessions: leased.map((a) => a.id),
    ...(members
      ? {
          members: members.map((m) => ({
            id: knownIds.has(m.id) ? m.id : null,
            kind: m.target.kind,
            enabled: m.enabled,
          })),
        }
      : {}),
  };
  if (!expected || impact.status === "unchanged") return impact;
  if (prepared) {
    repo.saveExecutorBinding(prepared.next);
    impact.binding = summary(required(repo.executorBinding(prepared.next.id), "Binding"));
  } else if (request.action === "unbind") {
    repo.deleteExecutorBinding(request.id);
    impact.binding = null;
  } else if (request.action === "updatePool") {
    pools.update(request.id, request.input);
    impact.members = required(repo.accountPool(request.id), "Account pool").members.map((m) => ({
      id: m.id,
      kind: m.target.kind,
      enabled: m.enabled,
    }));
  } else if (request.action === "removePool") {
    if (!pools.remove(request.id)) throw new CommandError("not_found", "Account pool not found");
    impact.members = [];
  }
  return { ...impact, status: "applied" };
}
