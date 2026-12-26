import { createHash } from "node:crypto";
import { NATIVE_SYNC_SPECS } from "@ramulus/agents";
import {
  type CommandOf,
  changeLibraryTarget,
  editLibraryEntry,
  type LibraryEntry,
  type LibraryResource,
  type LibraryTarget,
  libraryNativeHookEvent,
  libraryProfileAddress,
  normalizeBuiltinSkillsPolicy,
  resolveLibraryTarget,
  sameLibraryHook,
} from "@ramulus/core";
import { newId } from "../util/ids.ts";
import { CommandError } from "./command-error.ts";
import { restoresGlobalTarget } from "./library/target-policy.ts";
import type { CommandStore } from "./ports.ts";

export type LibraryCommand = CommandOf<
  | "library.add"
  | "library.update"
  | "library.remove"
  | "library.removeBatch"
  | "library.editBatch"
  | "library.setDisabled"
  | "library.setOffHere"
  | "library.target"
  | "library.assign"
  | "library.targetBatch"
  | "library.settings.update"
>;

function checkName(repo: CommandStore, resource: LibraryResource, id?: string) {
  if (
    repo
      .library()
      .some(
        (entry) => entry.id !== id && entry.resource.kind === resource.kind && entry.resource.name === resource.name,
      )
  ) {
    throw new CommandError("library_name_taken", "A Library entry with this name already exists");
  }
}

function checkProfileTarget(repo: CommandStore, id: string) {
  if (!id.startsWith("@profile/")) return;
  const profile = libraryProfileAddress(id);
  if (!profile || repo.agentProfile(profile.profileId)?.executor !== profile.executor) {
    throw new CommandError("not_found", "Agent profile unavailable");
  }
}

function applyTargetChange(
  repo: CommandStore,
  entry: LibraryEntry,
  target: LibraryTarget,
  enabled: boolean,
  inherit: boolean | undefined,
  revision: number | undefined,
): LibraryTarget[] | null {
  const { workspaceId, executor } = target;
  const enabling = enabled || (inherit && restoresGlobalTarget(entry, workspaceId, executor));
  if (enabling && entry.resource.kind === "hook" && entry.revision !== revision) {
    throw new CommandError("library_changed", "Entry was modified; reopen before saving");
  }
  if (workspaceId !== null) {
    const ws = repo.workspace(workspaceId);
    if (!ws || (enabling && ws.archived)) throw new CommandError("not_found", "Available workspace not found");
  }
  if (enabling) checkProfileTarget(repo, executor);
  if (
    enabling &&
    entry.resource.kind === "hook" &&
    !libraryNativeHookEvent(libraryProfileAddress(executor)?.executor ?? executor, entry.resource.event)
  ) {
    throw new CommandError("unsupported", "This Agent does not support the selected Hook event");
  }

  const nextTargets = changeLibraryTarget(entry.targets, target, enabled, inherit);
  if (JSON.stringify(nextTargets) === JSON.stringify(entry.targets)) return null;
  return nextTargets;
}

/** Check the entire selection before writes invalidate the repository's Library cache. */
function readBatch(
  repo: CommandStore,
  selection: readonly { entryId: string; revision?: number | undefined }[],
  skipMissing: boolean,
) {
  const seen = new Set<string>();
  const entries: LibraryEntry[] = [];
  for (const { entryId, revision } of selection) {
    if (seen.has(entryId)) throw new CommandError("invalid", "Repeated Library entry");
    seen.add(entryId);
    const entry = repo.libraryEntry(entryId);
    if (!entry) {
      if (skipMissing) continue;
      throw new CommandError("not_found", "Library entry not found");
    }
    if (revision !== undefined && entry.revision !== revision)
      throw new CommandError("library_changed", "Entry was modified; reopen before saving");
    entries.push(entry);
  }
  return entries;
}

export function changeLibrary(repo: CommandStore, cmd: LibraryCommand, now: () => number) {
  if (cmd.type === "library.settings.update") {
    const prior = repo.librarySettings();
    if (
      cmd.expectedVersion !== undefined &&
      createHash("sha256").update(JSON.stringify(prior)).digest("hex") !== cmd.expectedVersion
    )
      throw new CommandError("library_changed", "Library settings changed");
    if (
      cmd.expectedActiveSetId !== undefined &&
      (prior.activeInstructionSetId !== cmd.expectedActiveSetId ||
        cmd.settings.activeInstructionSetId !== cmd.expectedActiveSetId)
    ) {
      throw new CommandError("library_changed", "Active instruction set changed");
    }
    if (cmd.removeEmptySetId !== undefined) {
      const id = cmd.removeEmptySetId;
      if (
        !cmd.expectedActiveSetId ||
        id === "default" ||
        id === prior.activeInstructionSetId ||
        !prior.instructionSets.some((s) => s.id === id) ||
        repo
          .library()
          .some((entry) => entry.resource.kind === "instruction" && (entry.resource.setId ?? "default") === id)
      ) {
        throw new CommandError("library_changed", "The instruction set is active, missing or no longer empty");
      }
      // Command payloads from other open settings panels can predate this deletion.
      // Never replace unrelated, later edits with the reviewed snapshot.
      repo.saveLibrarySettings({ ...prior, instructionSets: prior.instructionSets.filter((s) => s.id !== id) });
      return { removedSetId: id };
    }
    const before = prior.nativeAssets;
    const followWorktrees = cmd.settings.nativeSync.followWorktrees ?? prior.nativeSync.followWorktrees;
    const localInstructionFiles =
      cmd.settings.nativeSync.localInstructionFiles ?? prior.nativeSync.localInstructionFiles;
    const families = new Map<string, string>();
    for (const id of followWorktrees ?? []) {
      const family = repo.workspace(id)?.git?.gitCommonDir;
      if (family) {
        if (families.has(family) && families.get(family) !== id)
          throw new CommandError("invalid", "Only one workspace can manage the other worktrees of a repository.");
        families.set(family, id);
      }
      if (!prior.nativeSync.followWorktrees?.includes(id)) {
        const ws = repo.workspace(id);
        if (!ws || ws.archived) throw new CommandError("not_found", "Available workspace not found");
      }
    }
    for (const { workspaceId, file } of localInstructionFiles ?? []) {
      if (
        !prior.nativeSync.localInstructionFiles?.some(
          (item) => item.workspaceId === workspaceId && item.file === file,
        ) &&
        (!repo.workspace(workspaceId) || !NATIVE_SYNC_SPECS.some((s) => s.project?.instructionsFile === file))
      )
        throw new CommandError("invalid", "Invalid workspace instruction file");
    }
    // Older clients that edit unrelated preferences do not know this field.
    const nativeAssets = cmd.settings.nativeAssets ?? before;
    for (const asset of nativeAssets ?? []) {
      if (
        asset.workspaceId !== null &&
        !repo.workspace(asset.workspaceId) &&
        !before?.some((existing) => JSON.stringify(existing) === JSON.stringify(asset))
      ) {
        throw new CommandError("not_found", "Workspace not found");
      }
    }
    const sets = cmd.settings.instructionSets.some((s) => s.id === "default")
      ? cmd.settings.instructionSets
      : [{ id: "default", name: "Default" }, ...cmd.settings.instructionSets];
    const activeId = sets.some((s) => s.id === cmd.settings.activeInstructionSetId)
      ? cmd.settings.activeInstructionSetId
      : (sets[0]?.id ?? "default");
    repo.saveLibrarySettings({
      ...cmd.settings,
      nativeSync: {
        ...cmd.settings.nativeSync,
        ...(followWorktrees ? { followWorktrees: [...new Set(followWorktrees)] } : {}),
        ...(localInstructionFiles ? { localInstructionFiles } : {}),
      },
      ...(nativeAssets ? { nativeAssets } : {}),
      builtinSkills: normalizeBuiltinSkillsPolicy(cmd.settings.builtinSkills),
      instructionSets: sets,
      activeInstructionSetId: activeId,
    });
    return null;
  }

  if (cmd.type === "library.add") {
    checkName(repo, cmd.resource);
    const id = newId("lib");
    // Security invariant: Hook entries ALWAYS start with zero targets and require explicit approval via library.target.
    const initialTargets: LibraryTarget[] = [];
    if (cmd.targets?.length && cmd.resource.kind !== "hook") {
      for (const target of cmd.targets) {
        if (target.workspaceId !== null) {
          const ws = repo.workspace(target.workspaceId);
          if (!ws || ws.archived) throw new CommandError("not_found", "Available workspace not found");
        }
        checkProfileTarget(repo, target.executor);
        initialTargets.push(target);
      }
    }
    const ts = now();
    repo.saveLibraryEntry({
      id,
      resource: cmd.resource,
      revision: 1,
      createdAt: ts,
      updatedAt: ts,
      ...(cmd.offHere ? { offHere: true } : {}),
      ...(cmd.localOnly ? { localOnly: true } : {}),
      ...(cmd.pluginBundle ? { pluginBundle: cmd.pluginBundle } : {}),
      ...(cmd.homeOrigin ? { homeOrigin: cmd.homeOrigin } : {}),
      ...(cmd.note ? { note: cmd.note } : {}),
      ...(cmd.group ? { group: cmd.group } : {}),
      ...(cmd.origin ? { origin: cmd.origin } : {}),
      targets: initialTargets,
    });
    return { entryId: id };
  }

  if (cmd.type === "library.editBatch" || cmd.type === "library.removeBatch") {
    const entries = readBatch(repo, cmd.entries, cmd.type === "library.removeBatch");
    if (cmd.type === "library.removeBatch") {
      for (const entry of entries) repo.deleteLibraryEntry(entry.id);
      return { removedCount: String(entries.length) };
    }
    const ts = now();
    let updatedCount = 0;
    for (const entry of entries) {
      const next = editLibraryEntry(entry, cmd.change);
      if (next === entry) continue;
      repo.saveLibraryEntry({ ...next, revision: entry.revision + 1, updatedAt: ts });
      updatedCount++;
    }
    return { updatedCount: String(updatedCount) };
  }

  if (cmd.type === "library.targetBatch") {
    const entries = readBatch(
      repo,
      cmd.entryIds.map((entryId) => ({ entryId, revision: cmd.revisions?.[entryId] })),
      false,
    );
    const ts = now();
    let updatedCount = 0;
    for (const entry of entries) {
      const nextTargets = applyTargetChange(
        repo,
        entry,
        { workspaceId: cmd.workspaceId, executor: cmd.executor },
        cmd.enabled,
        cmd.inherit,
        cmd.revisions?.[entry.id],
      );
      if (!nextTargets) continue;
      // A batch toggles availability. Preserve the current pin and ordering for already-matching rows.
      if (
        !cmd.inherit &&
        resolveLibraryTarget({ targets: entry.targets }, cmd.workspaceId, cmd.executor).enabled === cmd.enabled
      )
        continue;
      repo.saveLibraryEntry({ ...entry, targets: nextTargets, revision: entry.revision + 1, updatedAt: ts });
      updatedCount += 1;
    }
    return { updatedCount: String(updatedCount) };
  }

  const entry = repo.libraryEntry(cmd.entryId);
  if (!entry) throw new CommandError("not_found", "Library entry not found");

  if (
    (cmd.type === "library.target" || cmd.type === "library.assign") &&
    cmd.revision !== undefined &&
    entry.revision !== cmd.revision
  )
    throw new CommandError("library_changed", "Refresh the Library entry before updating its targets");
  if (
    cmd.type === "library.target" &&
    cmd.target.pinnedRevision &&
    cmd.target.pinnedRevision !== entry.revision &&
    !repo.libraryEntryRevision(entry.id, cmd.target.pinnedRevision)
  )
    throw new CommandError("invalid_revision", "Unknown Library revision");
  if (
    cmd.type === "library.target" &&
    entry.resource.kind === "hook" &&
    cmd.enabled &&
    cmd.target.pinnedRevision &&
    cmd.target.pinnedRevision !== entry.revision
  ) {
    const pinned = repo.libraryEntryRevision(entry.id, cmd.target.pinnedRevision);
    if (!pinned || pinned.kind !== "hook" || !sameLibraryHook(entry.resource, pinned))
      throw new CommandError("library_changed", "Restore and review the Hook before enabling it");
  }
  if (cmd.type === "library.assign") {
    if (entry.resource.kind === "hook" || entry.resource.kind === "suite")
      throw new CommandError("unsupported", "This resource cannot be assigned in bulk");
    const seen = new Set<string>();
    let targets = entry.targets;
    for (const change of cmd.changes) {
      if (seen.has(change.executor)) throw new CommandError("invalid", "Repeated assignment target");
      seen.add(change.executor);
      const next = applyTargetChange(
        repo,
        { ...entry, targets },
        { workspaceId: cmd.workspaceId, executor: change.executor },
        change.enabled,
        change.inherit,
        undefined,
      );
      if (next) targets = next;
    }
    if (targets !== entry.targets)
      repo.saveLibraryEntry({ ...entry, targets, revision: entry.revision + 1, updatedAt: now() });
    return null;
  }

  if (cmd.type === "library.setDisabled" || cmd.type === "library.setOffHere") {
    const next = editLibraryEntry(
      entry,
      cmd.type === "library.setDisabled"
        ? { kind: "disabled", value: cmd.disabled }
        : { kind: "offHere", value: cmd.offHere },
    );
    if (next !== entry) repo.saveLibraryEntry({ ...next, revision: entry.revision + 1, updatedAt: now() });
    return null;
  }

  if (cmd.type !== "library.target" && entry.revision !== cmd.revision) {
    throw new CommandError("library_changed", "Entry was modified; reopen before saving");
  }

  if (cmd.type === "library.remove") {
    repo.deleteLibraryEntry(entry.id);
    return null;
  }

  if (cmd.type === "library.update") {
    if (entry.resource.kind !== cmd.resource.kind) throw new CommandError("invalid", "Cannot change entry kind");
    checkName(repo, cmd.resource, entry.id);
    const hookChanged =
      entry.resource.kind === "hook" && cmd.resource.kind === "hook" && !sameLibraryHook(entry.resource, cmd.resource);
    const {
      note: prevNote,
      group: prevGroup,
      origin: prevOrigin,
      offHere: prevOffHere,
      localOnly: prevLocalOnly,
      removedUpstream: prevRemovedUpstream,
      homeOrigin: prevHomeOrigin,
      ...base
    } = entry;
    const nextNote = cmd.note === null ? undefined : (cmd.note ?? prevNote);
    const nextGroup = cmd.group === null ? undefined : (cmd.group ?? prevGroup);
    const nextOrigin = cmd.origin ?? prevOrigin;
    const nextOffHere = cmd.offHere !== undefined ? (cmd.offHere ? true : undefined) : prevOffHere;
    const nextLocalOnly = cmd.localOnly !== undefined ? (cmd.localOnly ? true : undefined) : prevLocalOnly;
    const nextRemovedUpstream =
      cmd.removedUpstream !== undefined ? (cmd.removedUpstream ? true : undefined) : prevRemovedUpstream;
    const nextHomeOrigin = cmd.homeOrigin === null ? undefined : (cmd.homeOrigin ?? prevHomeOrigin);
    repo.saveLibraryEntry({
      ...base,
      resource: cmd.resource,
      targets: hookChanged ? [] : entry.targets,
      ...(nextNote ? { note: nextNote } : {}),
      ...(nextGroup ? { group: nextGroup } : {}),
      ...(nextOrigin ? { origin: nextOrigin } : {}),
      ...(nextOffHere ? { offHere: true } : {}),
      ...(nextLocalOnly ? { localOnly: true } : {}),
      ...(nextRemovedUpstream ? { removedUpstream: true } : {}),
      ...(nextHomeOrigin ? { homeOrigin: nextHomeOrigin } : {}),
      revision: entry.revision + 1,
      updatedAt: now(),
    });
    return null;
  }

  // library.target
  const nextTargets = applyTargetChange(repo, entry, cmd.target, cmd.enabled, cmd.inherit, cmd.revision);
  if (!nextTargets) return null;
  repo.saveLibraryEntry({
    ...entry,
    targets: nextTargets,
    revision: entry.revision + 1,
    updatedAt: now(),
  });
  return null;
}
