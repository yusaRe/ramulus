// Client → Host commands. Each carries a client-generated commandId; the Host returns the
// same receipt for a repeated commandId instead of applying it twice.

import { z } from "zod";
import { AttachmentRef, Mention, RequestAnswer, ReviewTarget } from "./agent-protocol.ts";
import { AgentAutoResumeOverride } from "./auto-resume.ts";
import { EntityAvatar } from "./avatar.ts";
import {
  BrowserAppearanceOverride,
  BrowserCustomViewport,
  BrowserHandoffKind,
  BrowserViewportPreset,
  RuntimeSessionLifecycle,
} from "./browser.ts";
import {
  CompanionAlertPace,
  CompanionAppearance,
  CompanionConfigurePatch,
  CompanionDelegation,
  CompanionExecutorSpec,
  CompanionLibraryBinding,
  CompanionMessageIntent,
  CompanionMessageRef,
  CompanionPersona,
  CompanionRef,
  CompanionTriggerRuleInput,
  CompanionWorkerWorkspaceRef,
  CompanionWorkspaceGrant,
  HostCompanionDefaultsPatch,
} from "./companion.ts";
import { ComputerHandoffKind, ComputerOpenSession, ComputerScope, ComputerSettings } from "./computer.ts";
import {
  LibraryBatchChange,
  LibraryExecutor,
  LibraryOrigin,
  LibraryResource,
  LibrarySkillHomeOrigin,
  LibraryTarget,
} from "./library.ts";
import { LibrarySettings } from "./library-ops.ts";
import {
  AgentAuthOverride,
  ContextCarryPreset,
  ExecutorId,
  ForkReason,
  GraphLaunchMode,
  Id,
  NativeGoalAction,
  NativeRef,
  PermissionMode,
} from "./model.ts";
import { AssignmentRetryPolicy, ContextBundle, ReportArtifact, ReportFinding } from "./orchestration.ts";
import { ScheduleSpec } from "./scheduling.ts";
import { SettingsQuery } from "./settings.ts";
import { PackageSlug } from "./skills.ts";
import { BuiltinSkillsPolicy, GuidanceScenario } from "./skills-meta.ts";
import {
  SpecDispatchMode,
  SpecImplementTarget,
  SpecScope,
  SpecStatus,
  SpecStorageKind,
  SpecTemplate,
  SpecVerifyOutcome,
} from "./spec.ts";
import { WorkspaceCreateMode, WorktreeCarryChangesMode, WorktreeInlineCreateSpec } from "./worktree.ts";

export const AssignmentDagNodeInput = z
  .object({
    key: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(160),
    targetHostId: Id.nullable().optional(),
    targetWorkspaceId: Id,
    createWorktree: WorktreeInlineCreateSpec.nullable().optional(),
    profile: PackageSlug.nullable().optional(),
    executor: ExecutorId.optional(),
    model: z.string().nullable().default(null),
    effort: z.string().nullable().default(null),
    fast: z.boolean().optional(),
    permissionMode: PermissionMode.optional(),
    dependsOnKeys: z.array(z.string().trim().min(1).max(64)).max(32).default([]),
    gate: z.enum(["auto", "human", "coordinator"]).default("auto"),
    timeoutSec: z.number().int().min(10).max(86_400).nullable().optional(),
    retryPolicy: AssignmentRetryPolicy.nullable().optional(),
    context: ContextBundle,
    mentions: z.array(Mention).default([]),
  })
  .strict();
export type AssignmentDagNodeInput = z.infer<typeof AssignmentDagNodeInput>;

const LibraryBatchEntries = z
  .array(z.object({ entryId: Id, revision: z.number().int().positive() }))
  .min(1)
  .max(200);

const cmd = <T extends string, S extends z.ZodRawShape>(type: T, shape: S) =>
  z.object({ type: z.literal(type), commandId: z.string().min(8), ...shape });

export const Command = z
  .discriminatedUnion("type", [
    cmd("settings.apply", { query: SettingsQuery }),
    cmd("library.add", {
      resource: LibraryResource,
      note: z.string().trim().max(200).optional(),
      group: z.string().trim().max(128).optional(),
      origin: LibraryOrigin.optional(),
      targets: z.array(LibraryTarget).max(256).optional(),
      offHere: z.boolean().optional(),
      localOnly: z.boolean().optional(),
      pluginBundle: z.string().trim().min(1).max(128).optional(),
      homeOrigin: LibrarySkillHomeOrigin.optional(),
    }),
    cmd("library.update", {
      entryId: Id,
      revision: z.number().int().positive(),
      resource: LibraryResource,
      note: z.string().trim().max(200).nullable().optional(),
      group: z.string().trim().max(128).nullable().optional(),
      origin: LibraryOrigin.optional(),
      offHere: z.boolean().optional(),
      localOnly: z.boolean().optional(),
      removedUpstream: z.boolean().optional(),
      homeOrigin: LibrarySkillHomeOrigin.nullable().optional(),
    }),
    cmd("library.remove", {
      entryId: Id,
      revision: z.number().int().positive(),
      /** When true and the entry has `homeOrigin`, move its skill directory back to the original native location. */
      putBack: z.boolean().optional(),
      noBackup: z.boolean().optional(),
    }),
    cmd("library.removeBatch", {
      entries: LibraryBatchEntries,
      putBack: z.boolean().optional(),
    }),
    cmd("library.editBatch", { entries: LibraryBatchEntries, change: LibraryBatchChange }),
    cmd("library.setDisabled", { entryId: Id, disabled: z.boolean() }),
    cmd("library.setOffHere", { entryId: Id, offHere: z.boolean() }),
    cmd("library.target", {
      entryId: Id,
      target: LibraryTarget,
      enabled: z.boolean(),
      /** Clear a workspace-level override so it inherits the global target again. */
      inherit: z.boolean().optional(),
      /** The exact command definition shown in the Hook approval dialog. */
      revision: z.number().int().positive().optional(),
    }),
    // One atomic resource-row edit. Hooks still use individual, revision-checked approvals.
    cmd("library.assign", {
      revision: z.number().int().positive().optional(),
      entryId: Id,
      workspaceId: Id.nullable(),
      changes: z
        .array(z.object({ executor: LibraryExecutor, enabled: z.boolean(), inherit: z.boolean().optional() }))
        .min(1)
        .max(256),
    }),
    cmd("library.targetBatch", {
      entryIds: z.array(Id).min(1).max(200),
      workspaceId: Id.nullable(),
      executor: LibraryExecutor,
      enabled: z.boolean(),
      inherit: z.boolean().optional(),
      /** Guard supplied revisions. Required for Hook entries that are enabled, including via inheritance. */
      revisions: z.record(Id, z.number().int().positive()).optional(),
    }),
    cmd("library.switchInstructionSet", { setId: Id, version: z.string().regex(/^sha256:[0-9a-f]{64}$/) }),
    cmd("library.settings.update", {
      expectedVersion: z.string().optional(),
      settings: LibrarySettings,
      expectedActiveSetId: Id.optional(),
      removeEmptySetId: Id.optional(),
    }),
    cmd("project.create", {
      name: z.string().trim().min(1),
      groupKey: z.string().trim().min(1).max(160).nullable().optional(),
      avatar: EntityAvatar.nullable().optional(),
    }),
    cmd("project.rename", { projectId: Id, name: z.string().trim().min(1) }),
    cmd("project.setGroupKey", { projectId: Id, groupKey: z.string().trim().min(1).max(160).nullable() }),
    cmd("project.setAvatar", { projectId: Id, avatar: EntityAvatar.nullable() }),
    cmd("project.delete", {
      projectId: Id,
      /** Also remove derived Git worktree checkouts under this project from disk (default true). Primary directories are never removed from disk. */
      removeWorktrees: z.boolean().default(true).optional(),
    }),
    cmd("workspace.add", {
      /** Null registers the Workspace and creates its Project in the same transaction. */
      projectId: Id.nullable(),
      path: z.string().min(1),
      name: z.string().trim().min(1).nullable(),
      avatar: EntityAvatar.nullable().optional(),
    }),
    cmd("workspace.addBatch", {
      projectId: Id.nullable(),
      createProject: z
        .object({
          name: z.string().trim().min(1).max(160),
          groupKey: z.string().trim().min(1).max(160).nullable().optional(),
          avatar: EntityAvatar.nullable().optional(),
        })
        .nullable()
        .optional(),
      items: z
        .array(
          z.object({
            path: z.string().min(1),
            name: z.string().trim().min(1).max(120).nullable().optional(),
            avatar: EntityAvatar.nullable().optional(),
          }),
        )
        .min(1)
        .max(50),
    }),
    cmd("workspace.create", {
      projectId: Id.nullable(),
      path: z.string().min(1),
      name: z.string().trim().min(1).nullable(),
      mode: WorkspaceCreateMode,
      avatar: EntityAvatar.nullable().optional(),
    }),
    cmd("workspace.reconcile", { operationId: Id }),
    cmd("workspace.rename", { workspaceId: Id, name: z.string().trim().min(1) }),
    cmd("workspace.setAvatar", { workspaceId: Id, avatar: EntityAvatar.nullable() }),
    cmd("workspace.move", { workspaceId: Id, projectId: Id }),
    cmd("workspace.archive", { workspaceId: Id, archived: z.boolean().optional() }),
    cmd("worktree.create", {
      sourceWorkspaceId: Id,
      branch: z.string().trim().min(1).max(200),
      createBranch: z.boolean().default(true),
      baseRef: z.string().trim().min(1).max(200).nullable().default(null),
      path: z.string().trim().min(1).max(4096).nullable().default(null),
      name: z.string().trim().min(1).max(120).nullable().default(null),
      projectId: Id.nullable().default(null),
      avatar: EntityAvatar.nullable().optional(),
      grantToCaller: z.boolean().default(true),
      carryChanges: WorktreeCarryChangesMode.default("none").optional(),
      includeUntracked: z.boolean().default(true).optional(),
      runBootstrap: z.boolean().default(true).optional(),
    }),
    cmd("worktree.transfer", {
      sourceAgentId: Id,
      targetWorkspaceId: Id.nullable().optional(),
      createWorktree: WorktreeInlineCreateSpec.nullable().optional(),
      fromTurnId: Id.nullable().optional(),
      mode: z.enum(["auto", "native", "context_carry"]).optional(),
      contextPreset: ContextCarryPreset.optional(),
      targetExecutor: ExecutorId.optional(),
      targetModel: z.string().nullable().optional(),
      title: z.string().trim().min(1).max(160).nullable().optional(),
      summary: z.string().trim().max(8_000).nullable().optional(),
      initialPrompt: z.string().trim().max(32_000).nullable().optional(),
    }),
    cmd("worktree.bootstrap.trust", {
      workspaceId: Id,
      scope: z.enum(["workspace", "project"]).default("project").optional(),
      setupCommand: z.string().trim().min(1).max(2_000),
      checksum: z.string().regex(/^[a-f0-9]{64}$/),
      copyIgnoredFiles: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
      runNow: z.boolean().default(true).optional(),
    }),
    cmd("worktree.linkAgent", { workspaceId: Id, agentId: Id.nullable() }),
    cmd("worktree.adopt", {
      sourceWorkspaceId: Id,
      path: z.string().trim().min(1).max(4096),
      name: z.string().trim().min(1).max(120).nullable().default(null),
      projectId: Id.nullable().default(null),
    }),
    cmd("worktree.adoptBatch", {
      projectId: Id,
      items: z
        .array(
          z.object({
            sourceWorkspaceId: Id,
            path: z.string().trim().min(1).max(4096),
            name: z.string().trim().min(1).max(120).nullable().optional(),
          }),
        )
        .min(1)
        .max(50),
    }),
    cmd("worktree.sync", {
      workspaceId: Id,
      fromRef: z.string().trim().min(1).max(200),
      strategy: z.enum(["rebase", "merge"]).default("rebase"),
      dryRun: z.boolean().default(false),
      leaveConflicts: z.boolean().default(false),
    }),
    cmd("worktree.merge", {
      sourceWorkspaceId: Id,
      targetWorkspaceId: Id,
      strategy: z.enum(["ff", "merge", "squash"]).default("merge"),
      message: z.string().trim().max(2000).nullable().optional(),
      deleteSource: z.boolean().default(false),
      deleteBranch: z.boolean().default(false),
      childWorktreePolicy: z.enum(["block", "reparent"]).default("reparent").optional(),
    }),
    cmd("worktree.remove", {
      workspaceId: Id,
      deleteBranch: z.boolean().default(true).optional(),
      forceDirty: z.boolean().default(true).optional(),
      forceUnmerged: z.boolean().default(true).optional(),
      childWorktreePolicy: z.enum(["block", "reparent", "cascade"]).default("cascade").optional(),
    }),
    cmd("worktree.reconcile", { operationId: Id }),
    cmd("git.fetch", {
      workspaceId: Id,
      remote: z.string().trim().min(1).max(120).nullable().optional(),
      prune: z.boolean().default(true).optional(),
    }),
    cmd("git.push", {
      workspaceId: Id,
      remote: z.string().trim().min(1).max(120).nullable().optional(),
      branch: z.string().trim().min(1).max(200).nullable().optional(),
      setUpstream: z.boolean().default(true).optional(),
      forceWithLease: z.boolean().default(false).optional(),
    }),
    cmd("git.pr.create", {
      workspaceId: Id,
      title: z.string().trim().min(1).max(300),
      body: z.string().max(32_000).default("").optional(),
      baseBranch: z.string().trim().min(1).max(200).nullable().optional(),
      draft: z.boolean().default(false).optional(),
      pushFirst: z.boolean().default(true).optional(),
    }),
    cmd("agent.create", {
      startAsGoal: z.boolean().optional(),
      workspaceId: Id,
      executor: ExecutorId,
      model: z.string().nullable(),
      effort: z.string().nullable(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      authBindingOverride: AgentAuthOverride.nullable().optional(),
      parentId: Id.nullable(),
      text: z.string(),
      mentions: z.array(Mention),
      attachments: z.array(AttachmentRef).max(16).optional(),
      /** Optional self-contained Profile role name. */
      profile: PackageSlug.nullable().optional(),
      /** Optional self-contained Suite orchestration mode name. */
      suite: PackageSlug.nullable().optional(),
      /** Orchestration launch mode (`"direct"` runs immediately; `"confirm"` stages proposed task graphs for review first). */
      graphLaunchMode: GraphLaunchMode.optional(),
      /** Optional per-session built-in capability skills policy (`null`/omitted inherits Host global LibrarySettings.builtinSkills). */
      builtinSkills: BuiltinSkillsPolicy.nullable().optional(),
      /** Optional explicit launch surface guidance scenario (e.g. "browser" | "computer"). */
      guidanceScenario: GuidanceScenario.optional(),
      /** Optional bound Browser session ID when launching a Browser Co-Pilot Agent. */
      browserSessionId: Id.nullable().optional(),
      /** Optional bound Computer session ID when launching a Computer Co-Pilot Agent. */
      computerSessionId: Id.nullable().optional(),
      /** Explicit operator request to attach a fresh frame from the identified Live run. */
      computerLiveRunId: Id.optional(),
      /** Optional explicit peer Host IDs this Agent may dispatch cross-Host tasks to (operator only). */
      allowedPeerHostIds: z.array(Id).max(16).optional(),
      /** Optional coordination/assignment linkage when created through orchestration. */
      coordinationId: Id.nullable().optional(),
      assignmentId: Id.nullable().optional(),
      /** Cross-Host assignment submitted through an explicitly authorized paired connection. */
      pairedDispatch: z.boolean().optional(),
      /** Optional carried context snapshot attached from "Copy context / Hand off to agent". */
      carriedContext: z
        .object({
          sourceAgentId: Id,
          upToTurnId: Id.nullable().optional(),
          preset: ContextCarryPreset.optional(),
          markdownOverride: z.string().max(200_000).nullable().optional(),
        })
        .nullable()
        .optional(),
    }).strict(),
    cmd("agent.delegate", {
      wakeParent: z.boolean().optional(),
      fromAgentId: Id.nullable().optional(),
      coordinationId: Id.nullable().optional(),
      parentAssignmentId: Id.nullable().optional(),
      suite: PackageSlug.nullable().optional(),
      targetHostId: Id.nullable().optional(),
      targetWorkspaceId: Id,
      createWorktree: WorktreeInlineCreateSpec.nullable().optional(),
      title: z.string().trim().min(1).max(160),
      profile: PackageSlug.nullable().optional(),
      executor: ExecutorId.optional(),
      model: z.string().nullable().default(null),
      effort: z.string().nullable().default(null),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      dependsOn: z.array(Id).max(32).default([]),
      gate: z.enum(["auto", "human", "coordinator"]).default("auto"),
      /** When true, stage this node in confirm-graph mode (deferred worktree, awaiting user confirmation) instead of launching immediately. */
      confirmGraph: z.boolean().optional(),
      timeoutSec: z.number().int().min(10).max(86_400).nullable().optional(),
      retryPolicy: AssignmentRetryPolicy.nullable().optional(),
      context: ContextBundle,
      mentions: z.array(Mention).default([]),
    }),
    cmd("assignment.apply", {
      wakeParent: z.boolean().optional(),
      fromAgentId: Id.nullable().optional(),
      coordinationId: Id.nullable().optional(),
      suite: PackageSlug.nullable().optional(),
      /** When true, stage the entire DAG in confirm-graph mode (deferred local worktrees, zero child launches until `assignment.launchGraph`). */
      confirmGraph: z.boolean().optional(),
      maxConcurrency: z.number().int().min(1).max(64).nullable().optional(),
      nodes: z.array(AssignmentDagNodeInput).min(1),
    }),
    cmd("assignment.approve", { assignmentId: Id }),
    cmd("assignment.launchGraph", { coordinationId: Id }),
    cmd("assignment.cancel", {
      assignmentId: Id,
      cascade: z.boolean().default(false),
      cleanupWorktree: z.boolean().default(false).optional(),
    }),
    cmd("assignment.reconcile", { assignmentId: Id }),
    cmd("assignment.update", {
      assignmentId: Id,
      title: z.string().trim().min(1).max(160).optional(),
      objective: z.string().trim().min(1).max(4_000).optional(),
      executor: ExecutorId.optional(),
      model: z.string().trim().min(1).max(200).nullable().optional(),
      effort: z.string().trim().min(1).max(64).nullable().optional(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      gate: z.enum(["auto", "human", "coordinator"]).optional(),
      createWorktree: WorktreeInlineCreateSpec.nullable().optional(),
      timeoutSec: z.number().int().min(10).max(86_400).nullable().optional(),
      retryPolicy: AssignmentRetryPolicy.nullable().optional(),
      dependsOn: z.array(Id).max(32).optional(),
    }),
    cmd("assignment.retry", {
      assignmentId: Id,
      executor: ExecutorId.optional(),
      model: z.string().trim().min(1).max(200).nullable().optional(),
      effort: z.string().trim().min(1).max(64).nullable().optional(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      objective: z.string().trim().min(1).max(8_000).optional(),
    }),
    cmd("agent.report", {
      agentId: Id,
      assignmentId: Id.nullable().optional(),
      status: z.enum(["done", "partial", "blocked", "failed"]),
      summary: z.string().trim().min(1).max(8_000),
      findings: z.array(ReportFinding).max(50).default([]),
      artifacts: z.array(ReportArtifact).max(32).default([]),
      nextAction: z.string().max(1_000).nullable().optional(),
    }),
    cmd("agent.ask", {
      fromAgentId: Id,
      toAgentId: Id,
      coordinationId: Id.nullable().optional(),
      assignmentId: Id.nullable().optional(),
      question: z.string().trim().min(1).max(4_000),
      options: z.array(z.string().max(200)).max(8).default([]),
      blocking: z.boolean().default(true),
    }),
    cmd("agent.reply", {
      questionId: Id,
      reply: z.string().trim().min(1).max(8_000),
    }),
    cmd("agent.handoff", {
      fromAgentId: Id.nullable().optional(),
      targetWorkspaceId: Id,
      createWorktree: WorktreeInlineCreateSpec.nullable().optional(),
      targetAgentId: Id.nullable().optional(),
      title: z.string().trim().min(1).max(160).nullable().optional(),
      executor: ExecutorId.optional(),
      model: z.string().nullable().optional(),
      effort: z.string().nullable().optional(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      profile: PackageSlug.nullable().optional(),
      summary: z.string().trim().min(1).max(8_000),
      files: z.array(z.string().trim().min(1).max(512)).max(32).default([]),
      includeContextBundle: z.boolean().optional(),
      contextPreset: ContextCarryPreset.optional(),
    }),
    cmd("agent.fork", {
      agentId: Id,
      targetWorkspaceId: Id.nullable().optional(),
      title: z.string().trim().min(1).max(160).nullable().optional(),
      fromTurnId: Id.nullable().optional(),
      mode: z.enum(["auto", "native", "context_carry"]).optional(),
      reason: ForkReason.optional(),
      contextPreset: ContextCarryPreset.optional(),
      targetExecutor: ExecutorId.optional(),
      targetModel: z.string().nullable().optional(),
    }),
    cmd("agent.carriedContext.update", {
      agentId: Id,
      itemId: Id,
      preset: ContextCarryPreset.optional(),
      markdown: z.string().max(200_000).optional(),
      skipContext: z.boolean().optional(),
    }),
    cmd("agent.send", {
      agentId: Id,
      computerSessionId: Id.optional(),
      computerLiveRunId: Id.optional(),
      /** A transfer may steer only the original, still-running turn. */
      computerBackgroundTurnId: Id.optional(),
      computerBackgroundTargetId: z.string().min(1).max(160).optional(),
      text: z.string(),
      mentions: z.array(Mention),
      attachments: z.array(AttachmentRef).max(16).optional(),
      /** While running: queue as follow-up (追加) or inject (引导). */
      mode: z.enum(["queue", "steer"]),
    }),
    cmd("agent.followUp.edit", {
      agentId: Id,
      itemId: Id,
      revision: z.number().int().nonnegative(),
      text: z.string().trim(),
      mentions: z.array(Mention),
      attachments: z.array(AttachmentRef).max(16).optional(),
    }),
    cmd("agent.followUp.move", { agentId: Id, itemId: Id, relativeToId: Id, side: z.enum(["before", "after"]) }),
    cmd("agent.followUp.withdraw", { agentId: Id, itemId: Id }),
    cmd("agent.followUp.continue", { agentId: Id, itemId: Id }),
    cmd("agent.followUp.pause", { agentId: Id, paused: z.boolean() }),
    cmd("agent.followUp.steer", {
      agentId: Id,
      itemId: Id,
      revision: z.number().int().nonnegative(),
      /** When true and the executor lacks native mid-turn steer, stop the active turn cleanly and admit this item immediately. */
      interruptIfUnsupported: z.boolean().optional(),
    }),
    cmd("agent.stop", { agentId: Id, cascade: z.boolean().optional() }),
    cmd("agent.answer", { agentId: Id, requestId: z.string(), answer: RequestAnswer }),
    cmd("agent.rename", { agentId: Id, title: z.string().trim().min(1) }),
    cmd("agent.archive", { agentId: Id, archived: z.boolean() }),
    cmd("agent.archiveBatch", { agentIds: z.array(Id).min(1).max(200), archived: z.boolean() }),
    cmd("agent.pin", { agentId: Id, pinned: z.boolean() }),
    cmd("agent.markRead", { agentId: Id }),
    cmd("agent.workspaceDefaults", {
      workspaceId: Id,
      suite: PackageSlug.nullable(),
      profile: PackageSlug.nullable(),
      baseRevision: z.number().int().nonnegative(),
    }),
    cmd("agent.configure", {
      expectedConfig: z.string().min(1).max(128).optional(),
      agentId: Id,
      /** Allowed only before a native session or deferred native fork is established (e.g. pre-send context-carried fork). */
      executor: ExecutorId.optional(),
      model: z.string().nullable(),
      effort: z.string().nullable(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode,
      authBindingOverride: AgentAuthOverride.nullable().optional(),
      /** Optional adopted self-contained Suite orchestration mode name (`null` clears back to Default). */
      suite: PackageSlug.nullable().optional(),
      /** Optional adopted self-contained Profile role name (`null` clears override; falls back to Suite entryProfile if a Suite is active). */
      profile: PackageSlug.nullable().optional(),
      /** Optional orchestration launch mode (`"direct"` runs immediately; `"confirm"` stages proposed task graphs for review first). */
      graphLaunchMode: GraphLaunchMode.optional(),
      /** Optional built-in capability skills policy override (`null` resets to current Host global LibrarySettings.builtinSkills). */
      builtinSkills: BuiltinSkillsPolicy.nullable().optional(),
    }),
    cmd("agent.switchExecutor", {
      agentId: Id,
      /** Target executor ID. Required unless `revert` is true. */
      executor: ExecutorId.optional(),
      model: z.string().nullable().optional(),
      effort: z.string().nullable().optional(),
      fast: z.boolean().optional(),
      permissionMode: PermissionMode.optional(),
      contextPreset: ContextCarryPreset.optional(),
      skipContext: z.boolean().optional(),
      /** Revert an unmaterialized mid-conversation executor switch back to the previous executor. */
      revert: z.boolean().optional(),
    }),
    cmd("agent.switchAccount", {
      expectedConfig: z.string().min(1).max(128).optional(),
      agentId: Id,
      /** Pool ID to switch within (defaults to the Agent's effective bound pool). */
      poolId: Id.nullable().optional(),
      /** Target pool member ID to pin as the conversation's new sticky lease. */
      memberId: z.string().min(1).max(80),
      contextPreset: ContextCarryPreset.optional(),
      skipContext: z.boolean().optional(),
    }),
    cmd("agent.resetNativeSession", {
      agentId: Id,
      carrySummary: z.boolean().optional(),
    }),
    cmd("agent.compact", {
      agentId: Id,
      instructions: z.string().trim().max(2000).nullable().optional(),
    }),
    cmd("agent.goal", { agentId: Id, nativeId: Id.nullable(), action: NativeGoalAction }),
    cmd("agent.review", {
      agentId: Id,
      target: ReviewTarget.default({ type: "uncommittedChanges" }),
    }),
    cmd("agent.importNativeSession", {
      workspaceId: Id,
      nativeRef: NativeRef,
      title: z.string().trim().min(1).max(160).nullable().optional(),
      permissionMode: PermissionMode.default("auto"),
      /** When an archived Agent in the same Workspace already holds this nativeRef, restore it instead of duplicating. */
      restoreIfArchived: z.boolean().optional(),
      /** Optional original cwd hint for disambiguating unbound native sessions imported into a Workspace. */
      sourceCwd: z.string().trim().min(1).max(2048).nullable().optional(),
    }),
    cmd("agent.reconcileUnknown", {
      agentId: Id,
      /**
       * `"check"` performs a non-destructive read-only native session check (auto-settling only when native
       * records prove `completed` or clean `interrupted`); `"settle"` (default) also allows operator-confirmed release.
       */
      mode: z.enum(["check", "settle"]).optional(),
    }),
    cmd("agent.setAutoResume", {
      agentId: Id,
      mode: AgentAutoResumeOverride,
    }),
    cmd("autoResume.cancel", {
      agentId: Id.optional(),
    }),
    cmd("autoResume.triggerNow", {
      agentId: Id.optional(),
    }),
    cmd("schedule.create", { workspaceId: Id, spec: ScheduleSpec, enabled: z.boolean() }),
    cmd("schedule.update", { scheduleId: Id, revision: z.number().int().positive(), spec: ScheduleSpec }),
    cmd("schedule.enable", { scheduleId: Id, revision: z.number().int().positive(), enabled: z.boolean() }),
    cmd("schedule.setExecution", { scheduleId: Id, revision: z.number().int().positive(), allowed: z.boolean() }),
    cmd("schedule.remove", { scheduleId: Id, revision: z.number().int().positive() }),
    cmd("schedule.run", { scheduleId: Id, revision: z.number().int().positive() }),
    cmd("workRun.cancel", { runId: Id, revision: z.number().int().positive() }),
    cmd("workRun.resume", { runId: Id, revision: z.number().int().positive() }),
    cmd("workRun.release", { runId: Id, revision: z.number().int().positive() }),
    // ── Companion v2.0 ──
    cmd("companion.defaults.update", { patch: HostCompanionDefaultsPatch }),
    cmd("companion.create", {
      slug: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .max(64)
        .optional(),
      name: z.string().trim().min(1).max(40),
      isPrimary: z.boolean().optional(),
      pinned: z.boolean().optional(),
      workspacePath: z.string().trim().min(1).max(4096).nullable().optional(),
      appearance: CompanionAppearance.partial().optional(),
      persona: CompanionPersona.partial().optional(),
      mainExec: CompanionExecutorSpec.partial().optional(),
      workerExec: CompanionExecutorSpec.partial().optional(),
      permissionMode: PermissionMode.nullable().optional(),
      quiet: z.boolean().optional(),
      paceOverride: CompanionAlertPace.nullable().optional(),
      quietHoursOverride: z.enum(["inherit", "on", "off"]).optional(),
      workspaceGrants: z.array(CompanionWorkspaceGrant).max(128).optional(),
      libraryBindings: z.array(CompanionLibraryBinding).max(200).optional(),
      computerScope: ComputerScope.nullable().optional(),
      fromMarketPackId: Id.nullable().optional(),
    }),
    cmd("companion.configure", { companionId: Id, patch: CompanionConfigurePatch }),
    cmd("companion.setPrimary", { companionId: Id }),
    cmd("companion.markRead", { companionId: Id, lastReadSeq: z.number().int().nonnegative() }),
    cmd("companion.session.reset", { companionId: Id, reason: z.string().max(200).optional() }),
    cmd("companion.pause", { companionId: Id }),
    cmd("companion.resume", { companionId: Id }),
    cmd("companion.archive", { companionId: Id, archived: z.boolean().default(true) }),
    cmd("companion.delete", { companionId: Id, deleteFiles: z.boolean().default(false) }),
    cmd("companion.bindDirectory", {
      companionId: Id,
      path: z.string().trim().min(1).max(4096),
      initializeIfMissing: z.boolean().default(true),
    }),
    cmd("companion.unbindDirectory", { companionId: Id }),
    cmd("companion.grant.workspace", {
      companionId: Id,
      scopeKind: z.enum(["project", "workspace"]),
      scopeId: Id,
      access: z.enum(["read-only", "workspace"]).nullable(),
    }),
    cmd("companion.send", {
      companionId: Id,
      text: z.string().max(100_000),
      attachments: z.array(AttachmentRef).max(16).optional(),
      refs: z.array(CompanionMessageRef).max(32).optional(),
      matterId: Id.nullable().optional(),
      mode: z.enum(["queue", "steer"]).default("queue"),
    }),
    cmd("companion.turn.cancel", { companionId: Id, turnId: Id, withdrawMessage: z.boolean().optional() }),
    cmd("companion.turn.retry", { companionId: Id, turnId: Id }),
    cmd("companion.turn.check", { companionId: Id, turnId: Id }),
    cmd("companion.permission.answer", {
      companionId: Id,
      turnId: Id,
      requestId: Id,
      decision: z.enum(["allow", "allow_always", "deny"]),
    }),
    cmd("companion.turn.silence", {
      companionId: Id,
      turnId: Id.nullable().optional(),
      opId: z.string().trim().min(8).max(128),
      reason: z.string().trim().min(1).max(1000),
    }),
    cmd("companion.publish", {
      companionId: Id,
      turnId: Id.nullable().optional(),
      opId: z.string().trim().min(8).max(128),
      intent: CompanionMessageIntent,
      text: z.string().min(1).max(100_000),
      mood: z.string().max(32).nullable().optional(),
      artifacts: z
        .array(
          z.object({
            path: z.string().min(1).max(1024),
            name: z.string().min(1).max(260),
            mime: z.string().min(1).max(160),
          }),
        )
        .max(16)
        .optional(),
      refs: z.array(CompanionMessageRef).max(32).optional(),
      choices: z
        .array(
          z.object({
            id: z.string().min(1).max(64).optional(),
            label: z.string().trim().min(1).max(120),
          }),
        )
        .max(8)
        .optional(),
      matterId: Id.nullable().optional(),
      urgency: z.enum(["normal", "urgent"]).default("normal"),
    }),
    cmd("companion.choice.answer", { companionId: Id, messageId: Id, choiceId: z.string().min(1) }),
    cmd("companion.worker.start", {
      companionId: Id,
      taskId: Id.optional(),
      matterId: Id.nullable().optional(),
      coordinationId: Id.nullable().optional(),
      workspaceRef: CompanionWorkerWorkspaceRef.nullable().optional(),
      title: z.string().trim().min(1).max(160),
      brief: z.string().trim().min(1).max(8000),
      executor: ExecutorId.nullable().optional(),
      model: z.string().nullable().optional(),
      effort: z.string().nullable().optional(),
    }),
    cmd("companion.worker.send", { companionId: Id, workerId: Id, text: z.string().trim().min(1).max(16_000) }),
    cmd("companion.worker.stop", { companionId: Id, workerId: Id }),
    cmd("companion.worker.archive", { companionId: Id, workerId: Id }),
    cmd("companion.worker.report", {
      companionId: Id,
      workerId: Id,
      opId: z.string().trim().min(8).max(128).optional(),
      status: z.enum(["done", "partial", "failed"]),
      summary: z.string().trim().min(1).max(8000),
      artifacts: z.array(z.string().min(1).max(1024)).max(16).optional(),
    }),
    cmd("companion.matter.create", {
      companionId: Id,
      title: z.string().trim().min(1).max(160),
      slug: z
        .string()
        .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
        .max(80)
        .optional(),
      coordinationId: Id.nullable().optional(),
      notes: z.string().max(64_000).optional(),
    }),
    cmd("companion.matter.update", {
      /** Fingerprint from the complete MATTER.md read that started this edit. */
      expectedVersion: z.string().min(1).max(128).optional(),
      companionId: Id,
      matterId: Id,
      title: z.string().trim().min(1).max(160).optional(),
      status: z.enum(["active", "blocked", "resolved", "archived"]).optional(),
      notes: z.string().max(64_000).optional(),
      linkedWorkerIds: z.array(Id).optional(),
      linkedAgentRefs: z.array(z.object({ hostId: Id, agentId: Id })).optional(),
      linkedDelegationIds: z.array(Id).optional(),
    }),
    cmd("companion.matter.resolve", { companionId: Id, matterId: Id, summary: z.string().max(8000).optional() }),
    cmd("companion.matter.archive", { companionId: Id, matterId: Id }),
    cmd("companion.delegate.start", {
      fromCompanionId: Id,
      toCompanion: CompanionRef,
      opId: z.string().trim().min(8).max(128).optional(),
      title: z.string().trim().min(1).max(160),
      brief: z.string().trim().min(1).max(8000),
      matterId: Id.nullable().optional(),
      coordinationId: Id.nullable().optional(),
      attachments: z
        .array(
          z.object({
            path: z.string().min(1).max(1024).optional(),
            name: z.string().min(1).max(260),
            mime: z.string().min(1).max(160),
            sizeBytes: z.number().int().nonnegative().optional(),
            sha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          }),
        )
        .max(16)
        .optional(),
    }),
    cmd("companion.delegate.cancel", { companionId: Id, delegationId: Id }),
    cmd("companion.delegate.reply", { companionId: Id, delegationId: Id, text: z.string().trim().min(1).max(8000) }),
    cmd("companion.delegate.report", {
      companionId: Id,
      delegationId: Id,
      opId: z.string().trim().min(8).max(128).optional(),
      status: z.enum(["completed", "failed", "needs_input"]),
      summary: z.string().trim().min(1).max(8000),
      needsInputPrompt: z.string().trim().max(2000).nullable().optional(),
      artifacts: z
        .array(
          z.object({
            path: z.string().min(1).max(1024).optional(),
            name: z.string().min(1).max(260),
            mime: z.string().min(1).max(160),
            sizeBytes: z.number().int().nonnegative().optional(),
            sha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          }),
        )
        .max(16)
        .optional(),
    }),
    cmd("companion.delegate.relayAccept", {
      delegation: CompanionDelegation,
      attachments: z
        .array(
          z.object({
            name: z.string().min(1).max(260),
            mime: z.string().min(1).max(160),
            sizeBytes: z.number().int().nonnegative(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            contentBase64: z.string(),
          }),
        )
        .max(16)
        .optional(),
    }),
    cmd("companion.delegate.relayDeliverResult", {
      delegationId: Id,
      version: z.number().int().nonnegative(),
      status: z.enum(["completed", "failed", "needs_input", "cancelled"]),
      resultSummary: z.string().nullable().optional(),
      needsInputPrompt: z.string().nullable().optional(),
      resultArtifacts: z
        .array(
          z.object({
            name: z.string().min(1).max(260),
            mime: z.string().min(1).max(160),
            sizeBytes: z.number().int().nonnegative(),
            sha256: z.string().regex(/^[a-f0-9]{64}$/),
            immutableRelPath: z.string().optional(),
            contentBase64: z.string().optional(),
          }),
        )
        .max(16)
        .optional(),
    }),
    cmd("companion.memory.write", {
      companionId: Id,
      tier: z.enum(["hot", "warm"]).default("warm"),
      topic: z.string().trim().min(1).max(120).optional(),
      relPath: z.string().trim().min(1).max(240).optional(),
      title: z.string().trim().max(160).optional(),
      content: z.string().max(32_768),
      mode: z.enum(["replace", "append"]).default("replace"),
      pinned: z.boolean().optional(),
      expires: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional(),
      indexSummary: z.string().trim().max(240).optional(),
      indexKeywords: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    }),
    cmd("companion.memory.pin", { companionId: Id, relPath: z.string().min(1).max(240), pinned: z.boolean() }),
    cmd("companion.memory.archive", {
      companionId: Id,
      relPath: z.string().min(1).max(240),
      reason: z.string().trim().max(240).optional(),
    }),
    cmd("companion.memory.delete", { companionId: Id, relPath: z.string().min(1).max(240) }),
    cmd("companion.memory.organize", {
      companionId: Id,
      mode: z.enum(["sweep", "extract"]).default("extract"),
      force: z.boolean().default(false),
    }),
    cmd("companion.memory.rollback", { companionId: Id, runId: Id }),
    cmd("companion.memory.resolve_conflict", {
      companionId: Id,
      runId: Id,
      conflictId: Id,
      decision: z.enum(["keep_existing", "accept_proposed", "dismiss"]),
    }),
    cmd("companion.trigger.upsert", { companionId: Id, trigger: CompanionTriggerRuleInput }),
    cmd("companion.trigger.enable", { companionId: Id, triggerId: Id, enabled: z.boolean() }),
    cmd("companion.trigger.remove", { companionId: Id, triggerId: Id }),
    cmd("companion.trigger.test", {
      companionId: Id,
      triggerId: Id,
      payload: z.record(z.string(), z.unknown()).optional(),
    }),
    cmd("companion.webhook.rotatePublicHook", { companionId: Id, triggerId: Id, enable: z.boolean().optional() }),
    cmd("companion.notify.rule.update", {
      companionId: Id.nullable(),
      mode: z.enum(["inherit", "always", "silent_inbox", "custom"]),
      desktopLocal: z.boolean().optional(),
      mobileRedactedPush: z.boolean().optional(),
      outboundWebhookUrl: z.string().url().nullable().optional(),
      outboundWebhookCredentialId: Id.nullable().optional(),
    }),
    cmd("companion.notify.webhook.test", {
      companionId: Id.nullable(),
      ruleId: Id.nullable().optional(),
      url: z.string().url().nullable().optional(),
      credentialId: Id.nullable().optional(),
    }),
    cmd("computer.session.open", ComputerOpenSession.shape).strict(),
    cmd("computer.session.close", { sessionId: Id }),
    cmd("computer.session.resume", { sessionId: Id }),
    cmd("computer.session.update", {
      sessionId: Id,
      workspaceId: Id.nullable().optional(),
      name: z.string().trim().max(80).nullable().optional(),
      customTitle: z.string().trim().max(160).nullable().optional(),
    }),
    cmd("computer.handoff.request", {
      sessionId: Id,
      reason: z.string().trim().min(1).max(1000),
      kind: ComputerHandoffKind.default("custom"),
    }),
    cmd("computer.handoff.resume", {
      sessionId: Id,
      handoffId: Id.optional(),
      note: z.string().trim().max(1000).nullable().optional(),
    }),
    cmd("computer.handoff.cancel", {
      sessionId: Id,
      handoffId: Id.optional(),
      note: z.string().trim().max(1000).nullable().optional(),
    }),
    cmd("computer.emergencyStop", {
      sessionId: Id.optional(),
      reason: z.string().trim().max(500).optional(),
    }),
    cmd("computer.settings.update", { settings: ComputerSettings }),
    cmd("browser.session.open", {
      workspaceId: Id.nullable().optional(),
      agentId: Id.nullable().optional(),
      url: z.string().max(4096).optional(),
      name: z.string().trim().max(80).nullable().optional(),
      customTitle: z.string().trim().max(160).nullable().optional(),
      profileId: z.string().min(1).max(32).optional(),
      viewport: BrowserViewportPreset.optional(),
      customViewport: BrowserCustomViewport.nullable().optional(),
      appearance: BrowserAppearanceOverride.optional(),
      lifecycle: RuntimeSessionLifecycle.optional(),
      reuse: z.boolean().optional(),
    }).strict(),
    cmd("browser.session.close", { sessionId: Id }),
    cmd("browser.session.update", {
      sessionId: Id,
      workspaceId: Id.nullable().optional(),
      name: z.string().trim().max(80).nullable().optional(),
      customTitle: z.string().trim().max(160).nullable().optional(),
    }),
    cmd("browser.handoff.request", {
      sessionId: Id,
      reason: z.string().trim().min(1).max(1000),
      kind: BrowserHandoffKind.default("custom"),
    }),
    cmd("browser.handoff.resume", {
      sessionId: Id,
      handoffId: Id.optional(),
      note: z.string().trim().max(1000).nullable().optional(),
    }),
    cmd("browser.handoff.cancel", {
      sessionId: Id,
      handoffId: Id.optional(),
      note: z.string().trim().max(1000).nullable().optional(),
    }),
    // ── Spec ──
    cmd("spec.create", {
      scope: SpecScope.default("project"),
      projectId: Id.nullable().default(null),
      workspaceId: Id.nullable().default(null),
      storageKind: SpecStorageKind.default("managed"),
      inRepoSubPath: z.string().trim().max(512).optional(),
      title: z.string().trim().min(1).max(160),
      slug: z.string().trim().min(1).max(100).optional(),
      template: SpecTemplate.default("standard"),
      summary: z.string().max(4000).default(""),
      initialContent: z.string().max(500_000).optional(),
    }),
    cmd("spec.update", {
      specId: Id,
      title: z.string().trim().min(1).max(160).optional(),
      status: SpecStatus.optional(),
      workspaceId: Id.nullable().optional(),
      projectId: Id.nullable().optional(),
    }),
    cmd("spec.delete", {
      specId: Id,
      deleteFiles: z.boolean().default(false),
    }),
    cmd("spec.task.toggle", {
      specId: Id,
      taskKey: z.string().min(1).max(160),
      checked: z.boolean(),
    }),
    cmd("spec.dispatch", {
      specId: Id,
      mode: SpecDispatchMode.default("implement"),
      target: SpecImplementTarget.default("worktree_agent"),
      workspaceId: Id.nullable().optional(),
      relPath: z.string().min(1).max(512).optional(),
      taskKeys: z.array(z.string()).max(64).optional(),
      suiteName: PackageSlug.nullable().optional(),
      executor: ExecutorId.nullable().optional(),
      model: z.string().nullable().optional(),
      effort: z.string().nullable().optional(),
      permissionMode: PermissionMode.optional(),
      branch: z.string().trim().max(200).nullable().optional(),
      agentId: Id.nullable().optional(),
      instructions: z.string().max(4000).default(""),
    }),
    cmd("spec.verify.record", {
      specId: Id,
      outcome: SpecVerifyOutcome,
      summary: z.string().trim().min(1).max(4000),
    }),
  ])
  .superRefine((val, ctx) => {
    if (val.type === "agent.create" || val.type === "agent.send" || val.type === "companion.send") {
      const hasText = val.text.trim().length > 0;
      const hasAttachments = (val.attachments?.length ?? 0) > 0;
      if (!hasText && !hasAttachments) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["text"],
          message: "请输入消息内容或添加至少一个附件",
        });
      }
    } else if (val.type === "agent.followUp.edit") {
      // When `attachments` is omitted, Host preserves existing attachments and validates the combined payload.
      const hasText = val.text.trim().length > 0;
      const clearsAttachments = val.attachments !== undefined && val.attachments.length === 0;
      if (!hasText && clearsAttachments) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["text"],
          message: "请输入消息内容或添加至少一个附件",
        });
      }
    }
  });
export type Command = z.infer<typeof Command>;
export type CommandType = Command["type"];
export type CommandOf<T extends CommandType> = Extract<Command, { type: T }>;
/** Command payload without the envelope, as passed to the Client SDK. */
export type CommandInput<T extends CommandType> = Omit<CommandOf<T>, "type" | "commandId">;

export const Receipt = z.object({
  commandId: z.string(),
  status: z.enum(["accepted", "rejected"]),
  /** Ids created by the command, e.g. { agentId }. */
  result: z.record(z.string(), z.string()).nullable(),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  at: z.number(),
});
export type Receipt = z.infer<typeof Receipt>;
