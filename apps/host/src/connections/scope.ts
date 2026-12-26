import {
  type Command,
  type CompanionStreamPhase,
  type CompanionTraceStreamEvent,
  type DeviceCapability,
  type DeviceGrant,
  type GitCloneProgressEvent,
  type HistoryIndexStreamEvent,
  type HostEvent,
  type HostPermissionSettings,
  type LibraryEntry,
  type McpOAuthStreamEvent,
  type NotificationRecord,
  requiredDeviceManagementCapability,
  type SlashCommandsStreamEvent,
  type Snapshot,
  type SoftwareStreamEvent,
  type Spec,
  type StreamDelta,
  type WorkspaceChangesStreamEvent,
  type WorktreeDiscoveryStreamEvent,
  type WorktreeOperation,
} from "@ramulus/core";
import { visibleReports } from "../application/agents/access.ts";
import type { HostInstance } from "../host.ts";

/** True if `workspaceId` is explicitly listed in `ids` OR is a derived Git worktree sharing the same Git repo (`gitCommonDir` / `repoKey`) with an authorized workspace. */
export function workspaceInRepoFamily(
  workspaceOf: (id: string) =>
    | {
        id: string;
        hostId: string;
        gitCommonDir?: string | null | undefined;
        git?: { gitCommonDir?: string | null | undefined; repoKey?: string | null | undefined } | null | undefined;
      }
    | null
    | undefined,
  ids: readonly string[] | undefined,
  workspaceId: string,
): boolean {
  if (!ids?.length) return false;
  if (ids.includes(workspaceId)) return true;
  const repoIdOf = (
    w:
      | {
          gitCommonDir?: string | null | undefined;
          git?: { gitCommonDir?: string | null | undefined; repoKey?: string | null | undefined } | null | undefined;
        }
      | null
      | undefined,
  ) => w?.gitCommonDir ?? w?.git?.gitCommonDir ?? w?.git?.repoKey ?? null;
  const target = workspaceOf(workspaceId);
  const targetRepo = repoIdOf(target);
  if (!target || !targetRepo) return false;
  return ids.some((allowedId) => {
    const ws = workspaceOf(allowedId);
    return Boolean(ws && ws.hostId === target.hostId && repoIdOf(ws) === targetRepo);
  });
}

function grantAllowsWorkspace(grant: DeviceGrant, workspace: { id: string }): boolean {
  return grant.scope === "full" || grant.scope === "all_workspaces" || grant.workspaceIds.includes(workspace.id);
}

export function visibleWorkspace(host: HostInstance, grant: DeviceGrant, id: string): boolean {
  const workspace = host.scopeCache.workspace(id);
  if (!workspace || workspace.hostId !== host.hostId) return false;
  const dispatchFamilyRoots = grant.agentDispatchWorkspaceIds?.length
    ? grant.agentDispatchWorkspaceIds
    : grant.capabilities.includes("dispatch")
      ? grant.workspaceIds
      : undefined;
  return (
    grantAllowsWorkspace(grant, workspace) ||
    workspaceInRepoFamily((wsId) => host.scopeCache.workspace(wsId), dispatchFamilyRoots, id)
  );
}

/** Recheck the recorded directory at the effects boundary, including newly introduced symlinks. */
export function usableWorkspace(host: HostInstance, grant: DeviceGrant, id: string): boolean {
  const workspace = host.scopeCache.workspace(id);
  if (!workspace || !visibleWorkspace(host, grant, id)) return false;
  const directory = host.resolveWorkspaceDirectory(workspace.path);
  return directory.status === "available" && directory.path === workspace.path;
}

export function visibleAgent(host: HostInstance, grant: DeviceGrant, id: string): boolean {
  const workspaceId = host.scopeCache.agentWorkspaceId(id);
  return !!workspaceId && visibleWorkspace(host, grant, workspaceId);
}

/** True if `grant` permits cross-Host Agent dispatch to `workspaceId`. */
export function allowsPeerDispatchWorkspace(host: HostInstance, grant: DeviceGrant, workspaceId: string): boolean {
  if (!grant.capabilities.includes("dispatch")) return false;
  if (!usableWorkspace(host, grant, workspaceId)) return false;
  if (!grant.agentDispatchWorkspaceIds?.length) return true;
  return workspaceInRepoFamily((id) => host.scopeCache.workspace(id), grant.agentDispatchWorkspaceIds, workspaceId);
}

export function visibleProject(host: HostInstance, grant: DeviceGrant, id: string): boolean {
  const workspaces = host.scopeCache.projectWorkspaces(id);
  if (workspaces.length === 0) {
    if (!grant.capabilities.includes("operate")) return false;
    const project = host.repo.project(id);
    return !!project && !project.personal;
  }
  return workspaces.some((ws) => ws.hostId === host.hostId && grantAllowsWorkspace(grant, ws));
}

export function visibleSpec(host: HostInstance, grant: DeviceGrant, spec: Spec): boolean {
  if (spec.scope === "global") return true;
  if (spec.workspaceId) return visibleWorkspace(host, grant, spec.workspaceId);
  if (spec.projectId) return visibleProject(host, grant, spec.projectId);
  return grant.scope === "full";
}

function visibleWorktreeOperation(host: HostInstance, grant: DeviceGrant, op: WorktreeOperation): boolean {
  return (
    (op.kind === "workspace_create" && grant.scope === "full" && grant.capabilities.includes("admin")) ||
    (!!op.sourceWorkspaceId && visibleWorkspace(host, grant, op.sourceWorkspaceId)) ||
    (!!op.workspaceId && visibleWorkspace(host, grant, op.workspaceId))
  );
}

function allowsSpecCommand(host: HostInstance, grant: DeviceGrant, cmd: Command): boolean {
  const operate = grant.capabilities.includes("operate");
  if (!operate) return false;
  const hostWide = grant.scope === "full";
  const visible = (id: string) => visibleWorkspace(host, grant, id);
  const usable = (id: string) => usableWorkspace(host, grant, id);

  if (cmd.type === "spec.create") {
    if (cmd.workspaceId && !usable(cmd.workspaceId)) return false;
    if (cmd.projectId && !visibleProject(host, grant, cmd.projectId)) return false;
    return cmd.scope === "global" || !cmd.workspaceId ? hostWide : true;
  }

  const specId = "specId" in cmd ? cmd.specId : undefined;
  const spec = specId ? host.repo.spec(specId) : null;
  if (!spec || !visibleSpec(host, grant, spec)) return false;
  if (spec.scope === "global" || !spec.workspaceId) {
    if (!hostWide) return false;
  } else if (!usable(spec.workspaceId)) {
    return false;
  }

  if (cmd.type === "spec.update") {
    if (cmd.workspaceId && !visible(cmd.workspaceId)) return false;
    if (cmd.projectId && !visibleProject(host, grant, cmd.projectId)) return false;
  }
  if (cmd.type === "spec.dispatch") {
    if (cmd.workspaceId && !usable(cmd.workspaceId)) return false;
    if (cmd.agentId && !visibleAgent(host, grant, cmd.agentId)) return false;
  }
  return true;
}

export function visibleLibraryEntry(host: HostInstance, grant: DeviceGrant, entry: LibraryEntry | null): boolean {
  return (
    !!entry &&
    entry.resource.kind !== "hook" &&
    (entry.targets.length === 0 ||
      entry.targets.some((t) => t.workspaceId === null || visibleWorkspace(host, grant, t.workspaceId)))
  );
}

export function allowsCommand(host: HostInstance, grant: DeviceGrant, cmd: Command): boolean {
  const has = (cap: DeviceCapability) => grant.capabilities.includes(cap);
  const required = requiredDeviceManagementCapability(cmd.type);
  if (required && !has(required)) return false;
  if (cmd.type === "workspace.add" || cmd.type === "workspace.addBatch" || cmd.type === "workspace.create") {
    return grant.scope === "full" && (!cmd.projectId || visibleProject(host, grant, cmd.projectId));
  }
  if (cmd.type === "workspace.reconcile") {
    return grant.scope === "full" && host.repo.worktreeOp(cmd.operationId)?.kind === "workspace_create";
  }
  if (cmd.type === "project.create") {
    return true;
  }
  if (cmd.type === "project.rename" || cmd.type === "project.setGroupKey") {
    return visibleProject(host, grant, cmd.projectId);
  }
  if (cmd.type === "project.delete") {
    if (!visibleProject(host, grant, cmd.projectId)) return false;
    const projectWorkspaces = host.scopeCache.projectWorkspaces(cmd.projectId);
    return projectWorkspaces.every((ws) => ws.hostId === host.hostId && grantAllowsWorkspace(grant, ws));
  }
  if (cmd.type === "project.setAvatar") {
    return has("operate") && visibleProject(host, grant, cmd.projectId);
  }
  if (cmd.type === "workspace.setAvatar" || cmd.type === "workspace.rename" || cmd.type === "workspace.archive") {
    return visibleWorkspace(host, grant, cmd.workspaceId);
  }
  if (cmd.type === "workspace.move") {
    return visibleWorkspace(host, grant, cmd.workspaceId) && visibleProject(host, grant, cmd.projectId);
  }
  if (cmd.type === "worktree.linkAgent") {
    return (
      has("operate") &&
      usableWorkspace(host, grant, cmd.workspaceId) &&
      (cmd.agentId === null || visibleAgent(host, grant, cmd.agentId))
    );
  }
  if (cmd.type === "worktree.create") {
    const allowedViaOperate = has("operate");
    const allowedViaPeerDispatch = cmd.path === null && allowsPeerDispatchWorkspace(host, grant, cmd.sourceWorkspaceId);
    if ((!allowedViaOperate && !allowedViaPeerDispatch) || !usableWorkspace(host, grant, cmd.sourceWorkspaceId)) {
      return false;
    }
    if (cmd.projectId && !visibleProject(host, grant, cmd.projectId)) return false;
    if (cmd.path !== null) {
      return grant.scope === "full";
    }
    return true;
  }
  if (cmd.type === "worktree.transfer") {
    if (!has("operate") || !visibleAgent(host, grant, cmd.sourceAgentId)) return false;
    const srcAgent = host.repo.agent(cmd.sourceAgentId);
    if (!srcAgent || !usableWorkspace(host, grant, srcAgent.workspaceId)) return false;
    if (cmd.createWorktree) {
      const baseWsId = cmd.createWorktree.sourceWorkspaceId ?? srcAgent.workspaceId;
      if (!usableWorkspace(host, grant, baseWsId)) return false;
      if (cmd.createWorktree.path && grant.scope !== "full") return false;
    }
    if (cmd.targetWorkspaceId && !usableWorkspace(host, grant, cmd.targetWorkspaceId)) return false;
    return true;
  }
  if (cmd.type === "worktree.bootstrap.trust") {
    return has("operate") && usableWorkspace(host, grant, cmd.workspaceId);
  }
  if (cmd.type === "worktree.adopt") {
    return (
      has("operate") &&
      usableWorkspace(host, grant, cmd.sourceWorkspaceId) &&
      (!cmd.projectId || visibleProject(host, grant, cmd.projectId))
    );
  }
  if (cmd.type === "worktree.adoptBatch") {
    return (
      has("operate") &&
      visibleProject(host, grant, cmd.projectId) &&
      cmd.items.every((item) => usableWorkspace(host, grant, item.sourceWorkspaceId))
    );
  }
  if (
    cmd.type === "worktree.sync" ||
    cmd.type === "git.fetch" ||
    cmd.type === "git.push" ||
    cmd.type === "git.pr.create"
  ) {
    return has("operate") && usableWorkspace(host, grant, cmd.workspaceId);
  }
  if (cmd.type === "worktree.merge") {
    return (
      has("operate") &&
      usableWorkspace(host, grant, cmd.sourceWorkspaceId) &&
      usableWorkspace(host, grant, cmd.targetWorkspaceId)
    );
  }
  if (cmd.type === "worktree.remove") {
    if (!has("operate") || !visibleWorkspace(host, grant, cmd.workspaceId)) return false;
    if ((cmd.childWorktreePolicy ?? "cascade") === "cascade") {
      const root = host.repo.workspace(cmd.workspaceId);
      if (root) {
        const targets = host.worktrees.collectDescendantWorktreesBottomUp(root);
        return targets.every((t) => visibleWorkspace(host, grant, t.id));
      }
    }
    return true;
  }
  if (cmd.type === "worktree.reconcile") {
    const op = host.repo.worktreeOp(cmd.operationId);
    return (
      !!op &&
      op.kind !== "workspace_create" &&
      has("operate") &&
      ((!!op.sourceWorkspaceId && visibleWorkspace(host, grant, op.sourceWorkspaceId)) ||
        (!!op.workspaceId && visibleWorkspace(host, grant, op.workspaceId)))
    );
  }
  if (
    cmd.type === "companion.send" ||
    cmd.type === "companion.markRead" ||
    cmd.type === "companion.session.reset" ||
    cmd.type === "companion.turn.cancel" ||
    cmd.type === "companion.turn.retry" ||
    cmd.type === "companion.turn.check" ||
    cmd.type === "companion.permission.answer" ||
    cmd.type === "companion.choice.answer" ||
    cmd.type === "companion.matter.create" ||
    cmd.type === "companion.matter.update" ||
    cmd.type === "companion.matter.resolve" ||
    cmd.type === "companion.matter.archive" ||
    cmd.type === "companion.worker.start" ||
    cmd.type === "companion.worker.send" ||
    cmd.type === "companion.worker.stop" ||
    cmd.type === "companion.worker.archive" ||
    cmd.type === "companion.delegate.start" ||
    cmd.type === "companion.delegate.cancel" ||
    cmd.type === "companion.delegate.reply" ||
    cmd.type === "companion.delegate.relayAccept" ||
    cmd.type === "companion.delegate.relayDeliverResult" ||
    cmd.type === "companion.create" ||
    cmd.type === "companion.configure" ||
    cmd.type === "companion.setPrimary" ||
    cmd.type === "companion.pause" ||
    cmd.type === "companion.resume" ||
    cmd.type === "companion.archive" ||
    cmd.type === "companion.memory.write" ||
    cmd.type === "companion.memory.pin" ||
    cmd.type === "companion.memory.archive" ||
    cmd.type === "companion.memory.delete" ||
    cmd.type === "companion.memory.organize" ||
    cmd.type === "companion.memory.rollback" ||
    cmd.type === "companion.memory.resolve_conflict" ||
    cmd.type === "companion.trigger.upsert" ||
    cmd.type === "companion.trigger.remove" ||
    cmd.type === "companion.trigger.enable" ||
    cmd.type === "companion.trigger.test" ||
    cmd.type === "companion.notify.rule.update" ||
    cmd.type === "companion.notify.webhook.test"
  ) {
    return has("operate");
  }
  if (cmd.type === "companion.grant.workspace") {
    return (
      has("admin") &&
      (cmd.scopeKind === "workspace"
        ? visibleWorkspace(host, grant, cmd.scopeId)
        : visibleProject(host, grant, cmd.scopeId))
    );
  }
  if (cmd.type === "companion.bindDirectory") {
    return grant.scope === "full" && has("admin");
  }
  if (
    cmd.type === "companion.defaults.update" ||
    cmd.type === "companion.unbindDirectory" ||
    cmd.type === "companion.webhook.rotatePublicHook"
  ) {
    return has("admin");
  }
  if (cmd.type === "companion.delete") {
    if (cmd.deleteFiles === true) return false;
    return has("admin");
  }
  if (
    cmd.type === "companion.publish" ||
    cmd.type === "companion.turn.silence" ||
    cmd.type === "companion.worker.report" ||
    cmd.type === "companion.delegate.report"
  ) {
    return false;
  }
  if (
    cmd.type === "library.switchInstructionSet" ||
    cmd.type === "library.settings.update" ||
    cmd.type === "library.setOffHere" ||
    cmd.type === "library.editBatch"
  ) {
    return false;
  }
  if (cmd.type === "library.add") {
    if (!has("operate") || cmd.resource.kind === "hook") return false;
    return (cmd.targets ?? []).every((t) => t.workspaceId === null || visibleWorkspace(host, grant, t.workspaceId));
  }
  if (cmd.type === "library.update") {
    if (!has("operate") || cmd.resource.kind === "hook") return false;
    return visibleLibraryEntry(host, grant, host.repo.libraryEntry(cmd.entryId));
  }
  if (cmd.type === "library.remove" || cmd.type === "library.setDisabled") {
    if (!has("operate")) return false;
    return visibleLibraryEntry(host, grant, host.repo.libraryEntry(cmd.entryId));
  }
  if (cmd.type === "library.removeBatch") {
    if (!has("operate")) return false;
    return cmd.entries.every(({ entryId }) => {
      const entry = host.repo.libraryEntry(entryId);
      return (
        entry &&
        entry.resource.kind !== "hook" &&
        entry.targets.every((t) => t.workspaceId === null || visibleWorkspace(host, grant, t.workspaceId))
      );
    });
  }
  if (cmd.type === "library.target") {
    if (!has("operate")) return false;
    if (cmd.target.workspaceId !== null && !visibleWorkspace(host, grant, cmd.target.workspaceId)) return false;
    return visibleLibraryEntry(host, grant, host.repo.libraryEntry(cmd.entryId));
  }
  if (cmd.type === "library.assign") {
    return (
      has("operate") &&
      (cmd.workspaceId === null || visibleWorkspace(host, grant, cmd.workspaceId)) &&
      visibleLibraryEntry(host, grant, host.repo.libraryEntry(cmd.entryId))
    );
  }
  if (cmd.type === "library.targetBatch") {
    if (!has("operate")) return false;
    if (cmd.workspaceId !== null && !visibleWorkspace(host, grant, cmd.workspaceId)) return false;
    return cmd.entryIds.every((id) => visibleLibraryEntry(host, grant, host.repo.libraryEntry(id)));
  }
  if (cmd.type === "agent.create") {
    return (
      !cmd.allowedPeerHostIds?.length &&
      usableWorkspace(host, grant, cmd.workspaceId) &&
      (cmd.pairedDispatch
        ? !!cmd.assignmentId && allowsPeerDispatchWorkspace(host, grant, cmd.workspaceId)
        : has("operate")) &&
      (!cmd.parentId || visibleAgent(host, grant, cmd.parentId)) &&
      (!cmd.carriedContext || visibleAgent(host, grant, cmd.carriedContext.sourceAgentId))
    );
  }
  if (cmd.type === "agent.importNativeSession") {
    return has("operate") && usableWorkspace(host, grant, cmd.workspaceId);
  }
  if (cmd.type === "agent.archiveBatch") {
    return has("operate") && cmd.agentIds.every((id) => visibleAgent(host, grant, id));
  }
  if (cmd.type === "assignment.launchGraph") {
    const nodes = host.repo.assignmentsByCoordination(cmd.coordinationId);
    if (nodes.length === 0) return false;
    return (
      has("operate") &&
      nodes.every((asgn) => {
        const scopeWsId = asgn.targetHostId === host.hostId ? asgn.targetWorkspaceId : asgn.fromAgent.workspaceId;
        return usableWorkspace(host, grant, scopeWsId);
      })
    );
  }
  if (
    cmd.type === "assignment.approve" ||
    cmd.type === "assignment.cancel" ||
    cmd.type === "assignment.reconcile" ||
    cmd.type === "assignment.update" ||
    cmd.type === "assignment.retry"
  ) {
    const asgn = host.repo.assignment(cmd.assignmentId);
    if (!asgn) return false;
    const scopeWsId = asgn.targetHostId === host.hostId ? asgn.targetWorkspaceId : asgn.fromAgent.workspaceId;
    return cmd.type === "assignment.cancel"
      ? has("operate") && visibleWorkspace(host, grant, scopeWsId)
      : has("operate") && usableWorkspace(host, grant, scopeWsId);
  }
  if (cmd.type === "agent.reply") {
    const q = host.repo.crossQuestion(cmd.questionId);
    if (!q) return false;
    return (
      has("operate") && (visibleAgent(host, grant, q.toAgent.agentId) || visibleAgent(host, grant, q.fromAgent.agentId))
    );
  }
  if (cmd.type === "schedule.create") {
    return has("operate") && (cmd.workspaceId === null || visibleWorkspace(host, grant, cmd.workspaceId));
  }
  if (
    cmd.type === "schedule.update" ||
    cmd.type === "schedule.enable" ||
    cmd.type === "schedule.setExecution" ||
    cmd.type === "schedule.remove"
  ) {
    const schedule = host.scheduler.schedule(cmd.scheduleId);
    return (
      !!schedule &&
      has("operate") &&
      (schedule.workspaceId === null || visibleWorkspace(host, grant, schedule.workspaceId))
    );
  }
  if (cmd.type === "schedule.run") {
    const schedule = host.scheduler.schedule(cmd.scheduleId);
    return (
      !!schedule &&
      has("operate") &&
      (schedule.workspaceId === null || usableWorkspace(host, grant, schedule.workspaceId))
    );
  }
  if (cmd.type === "workRun.cancel" || cmd.type === "workRun.resume" || cmd.type === "workRun.release") {
    const run = host.scheduler.getRun(cmd.runId);
    return (
      !!run &&
      has("operate") &&
      (run.workspaceId === null ||
        (cmd.type === "workRun.cancel" || cmd.type === "workRun.release"
          ? visibleWorkspace(host, grant, run.workspaceId)
          : usableWorkspace(host, grant, run.workspaceId)))
    );
  }
  if (
    cmd.type === "computer.session.open" ||
    cmd.type === "computer.session.close" ||
    cmd.type === "computer.session.resume" ||
    cmd.type === "computer.session.update" ||
    cmd.type === "computer.handoff.resume" ||
    cmd.type === "computer.handoff.cancel" ||
    cmd.type === "computer.emergencyStop"
  ) {
    return has("computer");
  }
  if (
    cmd.type === "browser.session.open" ||
    cmd.type === "browser.session.close" ||
    cmd.type === "browser.session.update" ||
    cmd.type === "browser.handoff.resume" ||
    cmd.type === "browser.handoff.cancel"
  ) {
    return has("operate");
  }
  if (
    cmd.type === "computer.handoff.request" ||
    cmd.type === "computer.settings.update" ||
    cmd.type === "browser.handoff.request"
  ) {
    return false;
  }
  if (cmd.type.startsWith("spec.")) {
    return allowsSpecCommand(host, grant, cmd);
  }
  if (cmd.type === "autoResume.cancel" || cmd.type === "autoResume.triggerNow") {
    if (!has("operate")) return false;
    if (cmd.agentId) {
      const agent = host.repo.agent(cmd.agentId);
      return visibleAgent(host, grant, cmd.agentId) && !!agent && usableWorkspace(host, grant, agent.workspaceId);
    }
    return grant.scope === "full" || grant.scope === "all_workspaces";
  }
  if (!("agentId" in cmd) || typeof cmd.agentId !== "string" || !visibleAgent(host, grant, cmd.agentId)) return false;
  if (cmd.type === "agent.markRead") return has("read");
  if (cmd.type === "agent.stop") return has("operate");
  if (cmd.type === "agent.answer") {
    if (!has("operate")) return false;
    // A message reply can start work. Apply the same workspace check as agent.send.
    if (
      cmd.answer.kind === "question" &&
      host.repo
        .openRequests(cmd.agentId)
        .some((item) => item.kind === "question" && item.mode === "message" && item.requestId === cmd.requestId)
    ) {
      const agent = host.repo.agent(cmd.agentId);
      return !!agent && usableWorkspace(host, grant, agent.workspaceId);
    }
    return true;
  }
  if (
    cmd.type === "agent.carriedContext.update" ||
    cmd.type === "agent.switchExecutor" ||
    cmd.type === "agent.switchAccount"
  ) {
    const agent = host.repo.agent(cmd.agentId);
    return has("operate") && !!agent && usableWorkspace(host, grant, agent.workspaceId);
  }
  if (
    cmd.type === "agent.send" ||
    cmd.type.startsWith("agent.followUp.") ||
    cmd.type === "agent.compact" ||
    cmd.type === "agent.review" ||
    cmd.type === "agent.goal" ||
    cmd.type === "agent.fork" ||
    cmd.type === "agent.resetNativeSession" ||
    cmd.type === "agent.reconcileUnknown"
  ) {
    const agent = host.repo.agent(cmd.agentId);
    if (!has("operate") || !agent || !usableWorkspace(host, grant, agent.workspaceId)) return false;
    if (cmd.type === "agent.fork" && cmd.targetWorkspaceId && !usableWorkspace(host, grant, cmd.targetWorkspaceId)) {
      return false;
    }
    return true;
  }
  return (
    ["agent.rename", "agent.archive", "agent.pin", "agent.configure", "agent.setAutoResume"].includes(cmd.type) &&
    has("operate")
  );
}

export function visibleNotification(host: HostInstance, grant: DeviceGrant, notification: NotificationRecord): boolean {
  if (!grant.capabilities.includes("read")) return false;
  if (notification.kind === "companion.message") {
    return true;
  }
  if (notification.workspaceId) {
    return visibleWorkspace(host, grant, notification.workspaceId);
  }
  if (notification.agentId) {
    return visibleAgent(host, grant, notification.agentId);
  }
  return true;
}

export function permissionConfirmationVisible(host: HostInstance, grant: DeviceGrant, id: string): boolean {
  return (
    visibleWorkspace(host, grant, id) || (id.startsWith("companion:") && host.repo.companion(id.slice(4)) !== null)
  );
}

/** Project workspace memory and confirmation history through the device grant. */
export function scopePermissionSettings(
  host: HostInstance,
  grant: DeviceGrant,
  settings: HostPermissionSettings,
): HostPermissionSettings {
  if (grant.scope === "full" && grant.capabilities.includes("admin") && grant.capabilities.includes("operate")) {
    return settings;
  }
  const { prefs } = settings;
  return {
    ...settings,
    writeScope: grant.capabilities.includes("operate") ? "workspace" : "none",
    prefs: {
      ...prefs,
      byWorkspace: Object.fromEntries(
        Object.entries(prefs.byWorkspace).filter(([id]) => visibleWorkspace(host, grant, id)),
      ),
      confirmedFullWorkspaces: Object.fromEntries(
        Object.entries(prefs.confirmedFullWorkspaces).filter(([id]) => permissionConfirmationVisible(host, grant, id)),
      ),
    },
  };
}

export function scopeSnapshot(host: HostInstance, grant: DeviceGrant, snapshot: Snapshot): Snapshot {
  const workspaces = snapshot.workspaces.filter((ws) => visibleWorkspace(host, grant, ws.id));
  const wsIds = new Set(workspaces.map((ws) => ws.id));
  const projectIds = new Set(workspaces.map((ws) => ws.projectId));
  const agents = snapshot.agents.filter((agent) => wsIds.has(agent.workspaceId));
  const agentIds = new Set(agents.map((a) => a.id));
  const canAdmin = grant.capabilities.includes("admin");
  const canOperate = grant.capabilities.includes("operate");
  const canComputer = grant.capabilities.includes("computer");
  const projectsWithAnyWorkspace = new Set(snapshot.workspaces.map((ws) => ws.projectId));
  const specs = (snapshot.specs ?? []).filter((spec) => visibleSpec(host, grant, spec));
  return {
    ...snapshot,
    workspaces,
    permissionSettings: snapshot.permissionSettings
      ? scopePermissionSettings(host, grant, snapshot.permissionSettings)
      : undefined,
    projects: snapshot.projects.filter(
      (p) => projectIds.has(p.id) || (canOperate && !p.personal && !projectsWithAnyWorkspace.has(p.id)),
    ),
    agents,
    ...(snapshot.pendingPreviews
      ? {
          pendingPreviews: Object.fromEntries(
            Object.entries(snapshot.pendingPreviews).filter(([id]) => agentIds.has(id)),
          ),
        }
      : {}),
    ...(snapshot.archivedAgentTotal !== undefined
      ? { archivedAgentTotal: host.repo.archivedAgentCountForWorkspaces(wsIds) }
      : {}),
    library: snapshot.library.filter(
      (entry) =>
        entry.resource.kind !== "hook" &&
        (entry.targets.length === 0 || entry.targets.some((t) => t.workspaceId === null || wsIds.has(t.workspaceId))),
    ),
    schedules: (snapshot.schedules ?? []).filter(
      (schedule) => schedule.workspaceId === null || wsIds.has(schedule.workspaceId),
    ),
    runs: (snapshot.runs ?? []).filter((run) => run.workspaceId === null || wsIds.has(run.workspaceId)),
    companionDefaults: snapshot.companionDefaults,
    companions: snapshot.companions ?? [],
    primaryCompanionId: snapshot.primaryCompanionId ?? null,
    companionPermissions: snapshot.companionPermissions ?? [],
    assignments: (snapshot.assignments ?? []).filter(
      (a) =>
        wsIds.has(a.targetWorkspaceId) ||
        agentIds.has(a.fromAgent.agentId) ||
        (!!a.toAgent && agentIds.has(a.toAgent.agentId)),
    ),
    reports: visibleReports(snapshot.reports ?? [], (id) => agentIds.has(id) || visibleAgent(host, grant, id)),
    crossQuestions: (snapshot.crossQuestions ?? []).filter(
      (q) => agentIds.has(q.fromAgent.agentId) || agentIds.has(q.toAgent.agentId),
    ),
    worktreeOps: (snapshot.worktreeOps ?? []).filter((op) => visibleWorktreeOperation(host, grant, op)),
    peerHosts: [],
    computerSessions: canComputer
      ? (snapshot.computerSessions ?? []).filter((s) => !s.workspaceId || wsIds.has(s.workspaceId))
      : [],
    ...(canComputer && snapshot.computerSettings ? { computerSettings: snapshot.computerSettings } : {}),
    terminals: grant.capabilities.includes("read")
      ? (snapshot.terminals ?? []).filter((t) => wsIds.has(t.workspaceId))
      : [],
    browserSessions: grant.capabilities.includes("read")
      ? (snapshot.browserSessions ?? []).filter((s) => !s.workspaceId || wsIds.has(s.workspaceId))
      : [],
    vaultCredentials: canAdmin ? (snapshot.vaultCredentials ?? []) : [],
    agentProfiles: canAdmin ? (snapshot.agentProfiles ?? []) : [],
    executorBindings: canAdmin ? (snapshot.executorBindings ?? []) : [],
    accountPools: canAdmin ? (snapshot.accountPools ?? []) : [],
    specs,
    ...(snapshot.worktreeDiscoverySettings ? { worktreeDiscoverySettings: snapshot.worktreeDiscoverySettings } : {}),
    notifications: (snapshot.notifications ?? []).filter((n) => visibleNotification(host, grant, n)),
  };
}

export function visibleEvent(
  host: HostInstance,
  grant: DeviceGrant,
  event:
    | HostEvent
    | StreamDelta
    | CompanionStreamPhase
    | CompanionTraceStreamEvent
    | SoftwareStreamEvent
    | SlashCommandsStreamEvent
    | WorkspaceChangesStreamEvent
    | WorktreeDiscoveryStreamEvent
    | HistoryIndexStreamEvent
    | McpOAuthStreamEvent
    | GitCloneProgressEvent,
): boolean {
  switch (event.type) {
    case "executors.updated":
      return true;
    case "git.clone.progress":
      if (event.scope === "workspace") {
        return grant.scope === "full" && grant.capabilities.includes("admin");
      }
      return (
        grant.capabilities.includes("read") ||
        grant.capabilities.includes("operate") ||
        grant.capabilities.includes("admin")
      );
    case "history.index.updated":
    case "mcp.oauth.updated":
      return grant.capabilities.includes("read");
    case "workspace.changes.dirty":
      return visibleWorkspace(host, grant, event.workspaceId);
    case "worktree.discovery.updated":
      return (
        grant.capabilities.includes("read") &&
        (event.projectIds.length === 0 || event.projectIds.some((pid) => visibleProject(host, grant, pid)))
      );
    case "agent.commands.updated":
      return (
        visibleWorkspace(host, grant, event.workspaceId) && (!event.agentId || visibleAgent(host, grant, event.agentId))
      );
    case "agentSoftware.updated":
    case "agentSoftware.log":
    case "vault.updated":
    case "profiles.updated":
    case "bindings.updated":
    case "pools.updated":
      return grant.capabilities.includes("admin");
    case "turn.usage.updated":
      return visibleAgent(host, grant, event.usage.agentId);
    case "companion.defaults.updated":
    case "companion.upserted":
    case "companion.removed":
    case "companion.message.upserted":
    case "companion.message.removed":
    case "companion.turn.upserted":
    case "companion.permission.upserted":
    case "companion.permission.resolved":
    case "companion.worker.upserted":
    case "companion.delegation.upserted":
    case "companion.matter.upserted":
    case "companion.trigger.upserted":
    case "companion.triggerRun.created":
    case "companion.memory.run.upserted":
    case "companion.memory.updated":
    case "companion.notification.delivered":
    case "companion.phase":
    case "companion.trace.entry":
      return grant.capabilities.includes("read");
    case "workspace.upserted":
      return visibleWorkspace(host, grant, event.workspace.id);
    case "workspace.deleted":
      return grant.capabilities.includes("read") || grant.capabilities.includes("operate");
    case "project.upserted":
      return visibleProject(host, grant, event.project.id);
    case "project.deleted":
      return grant.capabilities.includes("read") || grant.capabilities.includes("operate");
    case "agent.upserted":
      return visibleWorkspace(host, grant, event.agent.workspaceId);
    case "item.delta":
    case "item.removed":
      return visibleAgent(host, grant, event.agentId);
    case "item.upserted":
      return visibleAgent(host, grant, event.item.agentId);
    case "turn.upserted":
      return visibleAgent(host, grant, event.turn.agentId);
    case "schedule.upserted":
      return event.schedule.workspaceId === null || visibleWorkspace(host, grant, event.schedule.workspaceId);
    case "run.upserted":
      return event.run.workspaceId === null || visibleWorkspace(host, grant, event.run.workspaceId);
    case "library.upserted":
      return (
        event.entry.resource.kind !== "hook" &&
        (event.entry.targets.length === 0 ||
          event.entry.targets.some((t) => t.workspaceId === null || visibleWorkspace(host, grant, t.workspaceId)))
      );
    case "library.removed":
    case "library.settings.updated":
    case "preferences.updated":
    case "host.autoResume.updated":
    case "host.permissions.updated":
    case "host.worktreeDiscovery.updated":
      return true;
    case "assignment.upserted":
      return (
        visibleWorkspace(host, grant, event.assignment.targetWorkspaceId) ||
        visibleAgent(host, grant, event.assignment.fromAgent.agentId) ||
        (!!event.assignment.toAgent && visibleAgent(host, grant, event.assignment.toAgent.agentId))
      );
    case "report.created":
      return visibleAgent(host, grant, event.report.agentId);
    case "crossQuestion.upserted":
      return (
        visibleAgent(host, grant, event.question.fromAgent.agentId) ||
        visibleAgent(host, grant, event.question.toAgent.agentId)
      );
    case "worktreeOp.upserted":
      return visibleWorktreeOperation(host, grant, event.operation);
    case "computer.session.upserted":
      return (
        grant.capabilities.includes("computer") &&
        (!event.session.workspaceId || visibleWorkspace(host, grant, event.session.workspaceId))
      );
    case "computer.session.removed":
    case "computer.handoff.requested":
    case "computer.settings.upserted":
      return grant.capabilities.includes("computer");
    case "terminal.upserted":
      return grant.capabilities.includes("read") && visibleWorkspace(host, grant, event.terminal.workspaceId);
    case "terminal.removed":
      return grant.capabilities.includes("read");
    case "browser.session.upserted":
      return (
        grant.capabilities.includes("read") &&
        (!event.session.workspaceId || visibleWorkspace(host, grant, event.session.workspaceId))
      );
    case "browser.session.removed":
    case "browser.handoff.requested":
      return grant.capabilities.includes("read");
    case "spec.upserted":
      return visibleSpec(host, grant, event.spec);
    case "spec.removed":
      return true;
    case "notification.upserted":
      return visibleNotification(host, grant, event.notification);
    case "notification.removed":
    case "notifications.cleared":
      return grant.capabilities.includes("read");
    default:
      return false;
  }
}
