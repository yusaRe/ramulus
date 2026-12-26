import {
  type Agent,
  type ExecutorBinding,
  type ExecutorId,
  selectExecutorBinding,
  selectLibraryAccount,
} from "@ramulus/core";
import type { CommandStore } from "../ports.ts";

export function findEffectiveBinding(
  repo: Pick<CommandStore, "workspace" | "executorBindings">,
  workspaceId: string,
  executor: ExecutorId,
): ExecutorBinding | null {
  const bindings = repo.executorBindings(executor);
  if (!bindings.length) return null;
  return selectExecutorBinding(
    bindings,
    executor,
    workspaceId,
    workspaceId ? repo.workspace(workspaceId)?.projectId : null,
  );
}

/** Read the same account scope as launch, without materializing credentials or acquiring a pool lease. */
export function libraryAccountSnapshot(repo: CommandStore, agent: Agent) {
  const snapshot = repo.libraryAdoption(agent.id);
  const profileId = activeLibraryProfile(repo, agent);
  return { adoption: snapshot ? selectLibraryAccount(snapshot, profileId) : snapshot, profileId };
}

export function activeLibraryProfile(
  repo: Pick<CommandStore, "workspace" | "executorBindings" | "agentProfile" | "accountPool">,
  agent: Agent,
) {
  const target = agent.authBindingOverride ?? findEffectiveBinding(repo, agent.workspaceId, agent.executor)?.target;
  let id = target?.kind === "isolated_profile" ? target.profileId : undefined;
  const lease = agent.poolLease;
  if (target?.kind === "account_pool" && lease?.poolId === target.poolId) {
    const pool = repo.accountPool(target.poolId);
    const member = pool?.members.find((m) => m.id === lease.memberId && m.enabled);
    if (
      pool?.executor === agent.executor &&
      member?.target.kind === "isolated_profile" &&
      lease.targetKey === `profile:${member.target.profileId}`
    )
      id = member.target.profileId;
  }
  return id && repo.agentProfile(id)?.executor === agent.executor ? id : undefined;
}
