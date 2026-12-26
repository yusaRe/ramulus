import { createHash } from "node:crypto";
import {
  type Agent,
  type ExecutorInfo,
  type IdentityRequest,
  type SessionConfig,
  type SessionIdentity,
  SessionOptions,
  sortByExecutorOrder,
} from "@ramulus/core";
import { z } from "zod";
import type { CommandStore } from "../ports.ts";
import type { AuthResolver } from "./auth-resolver.ts";
import { findEffectiveBinding } from "./library-account.ts";
import type { AgentRuntime } from "./runtime.ts";

export function identitySource(
  repo: Pick<CommandStore, "workspace" | "executorBindings">,
  workspaceId: string,
  executor: string,
  agent?: Agent,
): SessionConfig["identity"] {
  if (agent?.authBindingOverride) return { source: "session", kind: agent.authBindingOverride.kind };
  const binding = findEffectiveBinding(repo, workspaceId, executor);
  return { source: binding?.scope.kind ?? "native_default", kind: binding?.target.kind ?? "native_default" };
}

const preferenceSource = z.object({
  defaultExecutor: z.string().nullish(),
  lastExecutor: z.string().nullish(),
  memoryMode: z.enum(["workspace", "global", "off"]).optional(),
  byWorkspace: z.record(z.string(), z.object({ executor: z.string().nullish() })).optional(),
});
export function chooseLaunchExecutor(
  catalog: readonly ExecutorInfo[],
  memory: unknown,
  workspaceId: string,
  explicit?: string,
) {
  const list = sortByExecutorOrder(catalog.filter((e) => e.kind !== "builtin" && e.id !== "ramulus"));
  if (explicit) return { info: list.find((e) => e.id === explicit), source: "explicit" };
  const p = preferenceSource.safeParse(memory).data;
  const picks = [
    ["global_default", p?.defaultExecutor],
    [
      "workspace_memory",
      (p?.memoryMode ?? "workspace") === "workspace" ? p?.byWorkspace?.[workspaceId]?.executor : null,
    ],
    ["global_memory", p?.memoryMode !== "off" ? p?.lastExecutor : null],
  ] as const;
  for (const [source, id] of picks) {
    const info = id && list.find((e) => e.id === id && ["ready", "partial", "probing"].includes(e.readiness.status));
    if (info) return { info, source };
  }
  return {
    info:
      list.find((e) => e.readiness.status === "ready") ?? list.find((e) => e.readiness.status === "partial") ?? list[0],
    source: "catalog_default",
  };
}

export function sessionConfig(
  repo: Pick<
    CommandStore,
    | "libraryAdoption"
    | "librarySettings"
    | "workspace"
    | "executorBindings"
    | "accountPool"
    | "agentProfile"
    | "vaultCredential"
    | "latestTurn"
  >,
  agent: Agent,
  busy: boolean,
): SessionConfig {
  const adoption = repo.libraryAdoption(agent.id);
  const data = {
    identity: identitySource(repo, agent.workspaceId, agent.executor, agent),
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    executor: agent.executor,
    archived: agent.archived,
    hasNativeSession: !!agent.nativeRef,
    pendingSwitch: agent.pendingExecutorSwitch
      ? {
          fromExecutor: agent.pendingExecutorSwitch.fromExecutor,
          createdAt: agent.pendingExecutorSwitch.createdAt,
          itemId: agent.pendingExecutorSwitch.itemId,
          skipContext: !!agent.pendingExecutorSwitch.skipContext,
        }
      : null,
    busy,
    stored: SessionOptions.parse(agent),
    defaultSkills: repo.librarySettings().builtinSkills,
    adoptedAt: adoption?.adoptedAt ?? null,
    pendingRefresh: !!adoption?.promptContextRefreshPending,
  };
  const binding = findEffectiveBinding(repo, agent.workspaceId, agent.executor);
  const material = (target: Agent["authBindingOverride"]) => {
    if (target?.kind === "account_pool") {
      const pool = repo.accountPool(target.poolId);
      return [pool?.configRevision, pool?.updatedAt, pool?.members.map((m) => [m.id, m.target, m.enabled])];
    }
    if (target?.kind === "host_credential") return repo.vaultCredential(target.credentialId)?.configRevision;
    if (target?.kind === "isolated_profile") return repo.agentProfile(target.profileId)?.configRevision;
    return null;
  };
  const inherited = binding?.target.kind === "native_default" ? null : binding?.target;
  const version = createHash("sha256")
    .update(
      JSON.stringify([
        data,
        agent.authBindingOverride,
        material(agent.authBindingOverride),
        binding?.id,
        binding?.updatedAt,
        binding?.target,
        material(inherited),
        agent.poolLease,
      ]),
    )
    .digest("hex");
  const turn = repo.latestTurn(agent.id);
  return {
    ...data,
    version,
    observedTurn: turn
      ? {
          id: turn.id,
          executor: turn.executor ?? null,
          active: busy && turn.status === "running",
          model: turn.runtimeModel ?? null,
        }
      : null,
  };
}

export function sessionIdentity(
  repo: CommandStore,
  runtime: Pick<AgentRuntime, "hasActiveTurn" | "previewPoolMember">,
  agent: Agent,
  request: IdentityRequest,
  resolver: Pick<AuthResolver, "nativeAccountMatches">,
): SessionIdentity {
  const binding = findEffectiveBinding(repo, agent.workspaceId, agent.executor);
  const config = sessionConfig(repo, agent, runtime.hasActiveTurn(agent.id));
  function resolveLayer(override: Agent["authBindingOverride"], memberId?: string): SessionIdentity["current"] {
    const target = override ?? binding?.target ?? { kind: "native_default" as const };
    const source = override ? ("session" as const) : (binding?.scope.kind ?? "native_default");
    const layer: SessionIdentity["current"] = {
      source,
      kind: target.kind,
      reference: null,
      status: "configured",
      selectedMemberId: null,
      recoveryAt: null,
    };
    if (target.kind === "account_pool") {
      layer.reference = target.poolId;
      const choice = runtime.previewPoolMember(agent, target.poolId, memberId);
      if (!choice) layer.status = "unavailable";
      else if (choice.kind === "exhausted") {
        layer.status = "exhausted";
        layer.recoveryAt = choice.earliestRecoveryAt;
      } else layer.selectedMemberId = choice.member.id;
    } else if (target.kind === "isolated_profile") {
      layer.reference = target.profileId;
      if (repo.agentProfile(target.profileId)?.executor !== agent.executor) layer.status = "unavailable";
    } else if (target.kind === "host_credential") {
      layer.reference = target.credentialId;
      const credential = repo.vaultCredential(target.credentialId);
      if (!credential || credential.kind === "mcp_secret") layer.status = "unavailable";
    } else if (target.kind === "native_account") {
      layer.reference = target.accountId;
      layer.status = resolver.nativeAccountMatches(agent.executor, agent.workspaceId, target)
        ? "native"
        : "unavailable";
    } else layer.status = "native";
    return layer;
  }
  const lease = agent.poolLease;
  const current = resolveLayer(agent.authBindingOverride);
  const inherited = agent.authBindingOverride ? resolveLayer(null) : current;
  const proposed =
    request.override === undefined && !request.memberId
      ? current
      : resolveLayer(request.override === undefined ? agent.authBindingOverride : request.override, request.memberId);
  return {
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    executor: agent.executor,
    version: config.version,
    busy: config.busy,
    archived: agent.archived,
    current,
    inherited,
    proposed,
    bindingId: binding?.id ?? null,
    customBinary: !!binding?.customBinary,
    environmentKeys: Object.keys(binding?.envOverrides ?? {}),
    lease: lease ? { poolId: lease.poolId, memberId: lease.memberId, pinnedAt: lease.pinnedAt } : null,
  };
}
