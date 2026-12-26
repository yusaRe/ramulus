import { type LibraryConsumers, resolveLibraryTarget, type Schedule } from "@ramulus/core";
import { activeLibraryProfile } from "../agents/library-account.ts";
import type { CommandStore } from "../ports.ts";

interface ConsumerStore
  extends Pick<
    CommandStore,
    | "agents"
    | "workspace"
    | "executorBindings"
    | "agentProfile"
    | "accountPool"
    | "libraryEntry"
    | "libraryEntryRevision"
    | "companionDefaults"
    | "companions"
    | "librarySettings"
  > {
  libraryAdopters(entryId: string): Array<{
    agentId: string;
    revision: number;
    profileId: string | null;
    adoptedAt: number | null;
    pending: number | null;
  }>;
}

/** This view reports a frozen session capture or an assignment, never process-level loading. */
export function libraryConsumers(
  repo: ConsumerStore,
  entryId: string,
  schedules: readonly Schedule[],
): LibraryConsumers {
  const resource = repo.libraryEntry(entryId);
  const agents = new Map(repo.agents().map((a) => [a.id, a]));
  const sessions: LibraryConsumers["sessions"] = [];
  const byAgent = new Map<string, number>();
  for (const row of repo.libraryAdopters(entryId)) {
    const agent = agents.get(row.agentId);
    if (!agent || byAgent.has(row.agentId)) continue;
    if (row.profileId && activeLibraryProfile(repo, agent) !== row.profileId) continue;
    byAgent.set(agent.id, row.revision);
    sessions.push({
      agentId: agent.id,
      workspaceId: agent.workspaceId,
      executor: agent.executor,
      archived: agent.archived,
      delegated: !!agent.parentId,
      capturedRevision: row.revision,
      accountScoped: !!row.profileId,
      adoptedAt: row.adoptedAt,
      refreshPending: !!row.pending,
    });
  }
  const shared = repo.companionDefaults()?.libraryBindings.findLast((b) => b.entryId === entryId);
  const companions: LibraryConsumers["companions"] = [];
  const byCompanion = new Map<string, number>();
  const companionKind = resource && ["instruction", "mcp", "skill"].includes(resource.resource.kind);
  const enabled = resource && !resource.disabled && !resource.offHere;
  const revisions = new Map<number, boolean>();
  const revision = (pin: number | null | undefined) => {
    if (!resource || !enabled) return null;
    if (!pin || pin === resource.revision) return resource.revision;
    if (!revisions.has(pin))
      revisions.set(pin, repo.libraryEntryRevision(entryId, pin)?.kind === resource.resource.kind);
    return revisions.get(pin) ? pin : null;
  };
  for (const c of repo.companions()) {
    const own = c.libraryBindings.findLast((b) => b.entryId === entryId);
    const binding = own ?? shared;
    if (!binding && !companionKind) continue;
    const rev = companionKind && binding?.mode !== "disable" ? revision(binding?.pinnedRevision) : null;
    if (rev) byCompanion.set(c.companionId, rev);
    companions.push({
      companionId: c.companionId,
      source: own ? "local" : shared ? "shared" : "default",
      enabled: !!rev,
      revision: rev,
    });
  }
  const plans: LibraryConsumers["schedules"] = [];
  const activeSet = repo.librarySettings().activeInstructionSetId;
  for (const plan of schedules) {
    if (plan.deletedAt !== null) continue;
    const target = plan.target;
    let rev: number | null | undefined;
    if (target.kind === "agent") rev = byAgent.get(target.agentId);
    else if (target.kind === "companion_trigger") rev = byCompanion.get(target.companionId);
    else if (resource && plan.workspaceId && resource.resource.kind !== "suite") {
      const assignment = resolveLibraryTarget(resource, plan.workspaceId, target.executor);
      if (!assignment.enabled) continue;
      rev = revision(assignment.pinnedRevision);
      const content = rev && rev !== resource.revision ? repo.libraryEntryRevision(entryId, rev) : resource.resource;
      if (content?.kind === "instruction" && (content.setId ?? "default") !== activeSet) continue;
    }
    if (rev)
      plans.push({
        id: plan.id,
        enabled: plan.enabled,
        target: target.kind,
        revision: rev,
        source: target.kind === "agent" ? "capture" : target.kind === "new" ? "assignment" : "companion",
      });
  }
  return { entryId, head: resource?.revision ?? null, sessions, companions, schedules: plans };
}
