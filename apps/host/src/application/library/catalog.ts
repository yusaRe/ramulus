// Unified Library + Builtin Catalog Service (Library entries take precedence over built-in packages).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getNativeSyncSpec, stripNativeSyncPathEnv } from "@ramulus/agents";
import {
  type CompanionInstanceConfig,
  type EffectiveLibraryPreview,
  type EffectiveTargetResolution,
  type ExecutorId,
  estimateTokens,
  type HostCompanionDefaults,
  isBuiltinSkillEnabled,
  type LibraryEntry,
  type LibraryInstruction,
  type LibraryMcp,
  type LibraryResolution,
  type LibraryResource,
  libraryNativeHookEvent,
  libraryProfileAddress,
  libraryProfileExecutor,
  type ProfilePackage,
  resolveLibraryTarget,
  type SkillPackage,
  type SuitePackage,
} from "@ramulus/core";
import {
  libraryProfileToPackage,
  librarySkillToPackage,
  librarySuiteToPackage,
  type ProfileCatalog,
} from "@ramulus/profile";
import type { CommandStore } from "../ports.ts";
import { appliedInstructionBody, instructionOffset } from "./native-sync/project-instructions.ts";

const NATIVE_WORKSPACE_FILES_BY_EXECUTOR: Readonly<Record<string, readonly string[]>> = {
  claude: ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md"],
  codex: ["AGENTS.override.md", "AGENTS.md"],
  opencode: ["AGENTS.override.md", "AGENTS.md"],
  gemini: ["GEMINI.md", ".gemini/GEMINI.md", "AGENTS.md"],
  pi: ["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"],
  copilot: [".github/copilot-instructions.md", "AGENTS.md"],
  grok: [".grok/rules/ramulus.md", "AGENTS.md"],
  kiro: [".kiro/steering/ramulus.md", ".kiro/steering/product.md", ".kiro/steering/tech.md", "AGENTS.md"],
  kimi: ["AGENTS.override.md", "AGENTS.md"],
  codebuddy: ["CODEBUDDY.md", "AGENTS.md"],
  hermes: ["AGENTS.override.md", "AGENTS.md"],
  goose: [".goosehints", "AGENTS.md"],
  qoder: ["AGENTS.md"],
  cline: [".clinerules/ramulus.md", ".clinerules", "AGENTS.md"],
  omp: ["AGENTS.md", ".omp/AGENTS.md"],
  "deepseek-harness": ["AGENTS.md"],
  kilo: ["AGENTS.md"],
  "factory-droid": ["AGENTS.md"],
  "minimax-code": ["AGENTS.md"],
  devin: ["AGENTS.md"],
  agy: [".gemini/GEMINI.md", "GEMINI.md", "AGENTS.md"],
  ramulus: ["AGENTS.md", "CLAUDE.md"],
};

const NATIVE_WORKSPACE_RULE_DIRS_BY_EXECUTOR: Readonly<Record<string, readonly string[]>> = {
  claude: [".claude/rules"],
  cline: [".clinerules"],
};
const MAX_RULE_DIR_FILES = 24;

const MAX_LINKED_INSTRUCTION_BYTES = 256 * 1024;

/** Resolves the effective resource and revision for a target, honoring `pinnedRevision` when set. */
export function resolveEntryResource<T extends LibraryResource = LibraryResource>(
  repo: Pick<CommandStore, "libraryEntryRevision">,
  entry: LibraryEntry,
  target: Pick<EffectiveTargetResolution, "pinnedRevision">,
): { resource: T; revision: number } {
  if (target.pinnedRevision > 0 && target.pinnedRevision !== entry.revision) {
    const pinned = repo.libraryEntryRevision(entry.id, target.pinnedRevision);
    if (pinned && pinned.kind === entry.resource.kind) {
      return { resource: pinned as T, revision: target.pinnedRevision };
    }
  }
  return { resource: entry.resource as T, revision: entry.revision };
}

/** Reads an instruction's linked file (if configured, existing, and <= 256 KiB), falling back to stored text. */
export function resolveInstructionText(resource: LibraryInstruction): string {
  const linked = resource.linkedFile?.trim();
  if (linked && existsSync(linked)) {
    try {
      const st = statSync(linked);
      if (st.isFile() && st.size <= MAX_LINKED_INSTRUCTION_BYTES) {
        const raw = readFileSync(linked, "utf8").trim();
        if (raw) return raw;
      }
    } catch {
      // fall back to stored text
    }
  }
  return resource.text;
}

export interface CompanionLibraryAdoption {
  instructions: Array<{ entryId: string; name: string; text: string; revision: number }>;
  skills: Array<{ entryId: string | null; pkg: SkillPackage; source: "builtin" | "library"; revision: number | null }>;
  servers: Array<{ entryId: string; name: string; server: LibraryMcp; revision: number }>;
  bindingModes: Record<string, "enable" | "disable">;
}

/**
 * Resolves single-source-of-truth Library adoption for a Companion by combining
 * Host-shared `HostCompanionDefaults.libraryBindings`, per-Companion `CompanionInstanceConfig.libraryBindings`,
 * global Library entries, and built-in Companion skills.
 */
export function resolveCompanionLibraryAdoption(input: {
  repo: Pick<CommandStore, "library" | "libraryEntryRevision" | "librarySettings">;
  builtins: ProfileCatalog;
  defaults: HostCompanionDefaults;
  companion: CompanionInstanceConfig;
  executor: ExecutorId;
}): CompanionLibraryAdoption {
  const { repo, builtins, defaults, companion, executor } = input;
  const bindingMap = new Map<string, { mode: "enable" | "disable"; pinnedRevision: number | null }>();
  for (const b of defaults.libraryBindings) {
    bindingMap.set(b.entryId, { mode: b.mode, pinnedRevision: b.pinnedRevision ?? null });
  }
  for (const b of companion.libraryBindings) {
    bindingMap.set(b.entryId, { mode: b.mode, pinnedRevision: b.pinnedRevision ?? null });
  }

  const instructions: CompanionLibraryAdoption["instructions"] = [];
  const skillsMap = new Map<string, CompanionLibraryAdoption["skills"][number]>();
  const servers: CompanionLibraryAdoption["servers"] = [];

  // The workspace is shared across Companion roles. Each private turn receives
  // only its own role guide from resolveCompanionAdoption.
  if (isBuiltinSkillEnabled("ramulus-genui", repo.librarySettings().builtinSkills)) {
    const pkg = builtins.getSkill("ramulus-genui");
    if (pkg) {
      skillsMap.set(pkg.name, { entryId: null, pkg, source: "builtin", revision: null });
    }
  }

  for (const entry of repo.library()) {
    if (entry.disabled || entry.offHere) continue;
    const explicit = bindingMap.get(entry.id);
    if (explicit?.mode === "disable") continue;

    const { resource, revision } = resolveEntryResource(repo, entry, {
      pinnedRevision: explicit?.pinnedRevision ?? 0,
    });
    if (resource.kind === "instruction") {
      const baseText = resolveInstructionText(resource);
      const addendum = resource.executorAddenda?.[executor]?.trim();
      const text = addendum ? `${baseText.trim()}\n\n${addendum}` : baseText;
      instructions.push({ entryId: entry.id, name: resource.name, text, revision });
    } else if (resource.kind === "skill") {
      const pkg: SkillPackage = {
        kind: "skill",
        name: resource.name,
        source: resource.source ?? "library",
        version: resource.version ?? `rev-${revision}`,
        digest: resource.digest ?? "",
        description: resource.description,
        domain: "custom",
        entryMarkdown: resource.text,
        references: resource.references ?? {},
        readOnly: false,
      };
      skillsMap.set(pkg.name, { entryId: entry.id, pkg, source: "library", revision });
    } else if (resource.kind === "mcp") {
      servers.push({ entryId: entry.id, name: resource.name, server: resource.server, revision });
    }
  }

  const bindingModes: Record<string, "enable" | "disable"> = {};
  for (const [k, v] of bindingMap.entries()) bindingModes[k] = v.mode;

  return {
    instructions,
    skills: [...skillsMap.values()],
    servers,
    bindingModes,
  };
}

export class LibraryCatalogService {
  readonly #repo: Pick<
    CommandStore,
    "library" | "libraryEntryRevision" | "librarySettings" | "nativeApplied" | "workspace"
  >;
  readonly #builtins: ProfileCatalog;
  readonly #home: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(
    repo: Pick<CommandStore, "library" | "libraryEntryRevision" | "librarySettings" | "nativeApplied" | "workspace">,
    builtins: ProfileCatalog,
    options: { home?: string; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.#repo = repo;
    this.#builtins = builtins;
    this.#home = options.home ?? homedir();
    this.#env =
      options.env ??
      (options.home !== undefined ? { ...stripNativeSyncPathEnv(process.env), HOME: options.home } : process.env);
  }

  private activeEntries(): LibraryEntry[] {
    return this.#repo.library().filter((e) => !e.disabled && !e.offHere);
  }

  listSkills(): SkillPackage[] {
    const byName = new Map<string, SkillPackage>();
    for (const s of this.#builtins.listSkills()) byName.set(s.name, s);
    for (const entry of this.activeEntries()) {
      const pkg = librarySkillToPackage(entry);
      if (pkg) byName.set(pkg.name, pkg);
    }
    return [...byName.values()];
  }

  getSkill(name: string): SkillPackage | null {
    const entry = this.activeEntries().find((e) => e.resource.kind === "skill" && e.resource.name === name);
    if (entry) {
      const pkg = librarySkillToPackage(entry);
      if (pkg) return pkg;
    }
    return this.#builtins.getSkill(name);
  }

  listProfiles(): ProfilePackage[] {
    const byName = new Map<string, ProfilePackage>();
    for (const p of this.#builtins.listProfiles()) byName.set(p.name, p);
    for (const entry of this.activeEntries()) {
      const pkg = libraryProfileToPackage(entry);
      if (pkg) byName.set(pkg.name, pkg);
    }
    return [...byName.values()];
  }

  getProfile(name: string, suiteName?: string | null): ProfilePackage | null {
    if (suiteName) {
      const suite = this.getSuite(suiteName);
      const fromSuite = suite?.profiles.find((p) => p.name === name);
      if (fromSuite) return fromSuite;
    }
    const entry = this.activeEntries().find((e) => e.resource.kind === "profile" && e.resource.name === name);
    if (entry) {
      const pkg = libraryProfileToPackage(entry);
      if (pkg) return pkg;
    }
    return this.#builtins.getProfile(name, suiteName);
  }

  listSuites(): SuitePackage[] {
    const byName = new Map<string, SuitePackage>();
    for (const s of this.#builtins.listSuites()) byName.set(s.name, s);
    for (const entry of this.activeEntries()) {
      const pkg = librarySuiteToPackage(entry);
      if (pkg) byName.set(pkg.name, pkg);
    }
    return [...byName.values()];
  }

  getSuite(name: string): SuitePackage | null {
    const entry = this.activeEntries().find((e) => e.resource.kind === "suite" && e.resource.name === name);
    if (entry) {
      const pkg = librarySuiteToPackage(entry);
      if (pkg) return pkg;
    }
    return this.#builtins.getSuite(name);
  }

  /**
   * Collects all role profiles participating in a Suite (`suite.profiles` plus any standalone
   * Library or built-in profiles referenced by `entryProfile` or `delegationRules`).
   */
  listSuiteRoles(suite: SuitePackage): ProfilePackage[] {
    const byName = new Map<string, ProfilePackage>();
    const add = (slug: string) => {
      if (byName.has(slug)) return;
      const prof = suite.profiles.find((p) => p.name === slug) ?? this.getProfile(slug, suite.name);
      if (prof) byName.set(slug, prof);
    };
    add(suite.orchestration.entryProfile);
    for (const p of suite.profiles) add(p.name);
    for (const req of suite.requiresProfiles ?? []) add(req);
    for (const rule of suite.orchestration.delegationRules) {
      add(rule.fromProfile);
      for (const target of rule.toProfiles) add(target);
    }
    return [...byName.values()];
  }

  resolveCompanionAdoption(
    defaults: HostCompanionDefaults,
    companion: CompanionInstanceConfig,
    executor: ExecutorId,
  ): CompanionLibraryAdoption {
    return resolveCompanionLibraryAdoption({
      repo: this.#repo,
      builtins: this.#builtins,
      defaults,
      companion,
      executor,
    });
  }

  /** Resolve catalog metadata without opening linked instructions, native files or account profiles. */
  resolution(
    workspaceId: string,
    executor: string,
    adoption?: Record<string, number>,
    profileId?: string,
  ): LibraryResolution["entries"] {
    const settings = this.#repo.librarySettings();
    const spec = getNativeSyncSpec(executor);
    const applied = new Map<string, number>();
    const collect = (scope: "global" | "workspace", key: string) => {
      for (const record of this.#repo.nativeApplied(key)) {
        if (!record.entryId || record.entryKey.startsWith("disable:")) continue;
        const id = `${scope}:${record.kind}:${record.entryId}`;
        applied.set(id, Math.max(applied.get(id) ?? 0, record.syncedAt));
      }
    };
    if (settings.nativeSync.enabled) {
      collect("global", executor);
      if (settings.nativeSync.sharedAgentsSkillsDir && spec?.readsSharedSkillsDir) collect("global", "shared-agents");
      if (settings.nativeSync.projectSync) {
        collect("workspace", `ws:${workspaceId}:${executor}`);
        if (spec?.project?.readsSharedProjectSkills) collect("workspace", `ws:${workspaceId}:shared-agents`);
      }
    }
    return this.#repo
      .library()
      .filter(
        (entry) =>
          !entry.targets.length || entry.targets.some((t) => t.workspaceId === null || t.workspaceId === workspaceId),
      )
      .map((entry): LibraryResolution["entries"][number] => {
        const ordinary = resolveLibraryTarget(entry, workspaceId, executor);
        const account =
          profileId && !ordinary.enabled
            ? resolveLibraryTarget(entry, workspaceId, libraryProfileExecutor(executor, profileId))
            : null;
        const target = account?.enabled ? account : ordinary;
        const { resource, revision } = resolveEntryResource(this.#repo, entry, target);
        const reason = entry.disabled
          ? "paused"
          : entry.offHere
            ? "disabled_here"
            : resource.kind === "suite"
              ? "launch_only"
              : !target.enabled
                ? target.source === "workspace-disabled"
                  ? "workspace_disabled"
                  : "unassigned"
                : target.pinnedRevision && revision !== target.pinnedRevision
                  ? "missing_pin"
                  : resource.kind === "instruction" && (resource.setId ?? "default") !== settings.activeInstructionSetId
                    ? "inactive_set"
                    : (resource.kind === "hook" && !libraryNativeHookEvent(executor, resource.event)) ||
                        (resource.kind === "profile" && resource.nativeSubagentEligible === false)
                      ? "unsupported"
                      : "assigned";
        const nativeScope = target.source === "global" ? "global" : "workspace";
        const lastNativeWrite =
          reason === "assigned" && !account?.enabled
            ? applied.get(`${nativeScope}:${resource.kind}:${entry.id}`)
            : undefined;
        const adoptedRevision = adoption?.[entry.id] ?? null;
        const comparison =
          adoption === undefined || reason === "missing_pin" || reason === "launch_only"
            ? "unknown"
            : reason === "assigned"
              ? adoptedRevision === null
                ? "next_only"
                : adoptedRevision === revision
                  ? "same"
                  : "different"
              : adoptedRevision === null
                ? "absent"
                : "session_only";
        return {
          entryId: entry.id,
          name: resource.name,
          kind: resource.kind,
          source: target.source,
          revision,
          head: entry.revision,
          reason,
          pinnedRevision: target.pinnedRevision || null,
          adoptedRevision,
          comparison,
          native: lastNativeWrite === undefined ? "unknown" : "managed",
          ...(lastNativeWrite !== undefined ? { lastNativeWrite, nativeScope } : {}),
        };
      });
  }

  /** Builds a read-only preview of effective instructions, skills, MCP, hooks & subagents for (workspaceId, executor). */
  previewEffective(workspaceId: string, executor: ExecutorId): EffectiveLibraryPreview {
    const settings = this.#repo.librarySettings();
    const activeSetId = settings.activeInstructionSetId;
    const entries = this.#repo.library();
    const ws = this.#repo.workspace(workspaceId);
    const account = libraryProfileAddress(executor);
    const parent = account?.executor ?? executor;
    const applied = settings.nativeSync.enabled && !account ? this.#repo.nativeApplied(executor) : [];
    const globalBody = appliedInstructionBody(applied, activeSetId);
    const projectBody =
      settings.nativeSync.enabled && settings.nativeSync.projectSync && !account
        ? appliedInstructionBody(this.#repo.nativeApplied(`ws:${workspaceId}:${executor}`), activeSetId)
        : "";
    const appliedKeys = new Set(applied.map((r) => `${r.kind}:${r.entryKey}`));
    const deduplicatedByNativeSync: EffectiveLibraryPreview["deduplicatedByNativeSync"] = [];
    const instructionBlocks: EffectiveLibraryPreview["instructionBlocks"] = [];

    const seenPaths = new Set<string>();

    // 0. Global native instruction file read by this executor (e.g. ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md)
    const spec = getNativeSyncSpec(executor);
    if (spec?.instructionsFile) {
      const globalPath = spec.instructionsFile(this.#home, this.#env);
      if (existsSync(globalPath)) {
        try {
          const st = statSync(globalPath);
          if (st.isFile() && st.size <= MAX_LINKED_INSTRUCTION_BYTES) {
            const text = readFileSync(globalPath, "utf8");
            if (text.trim()) {
              seenPaths.add(resolve(globalPath));
              const display = globalPath.startsWith(`${this.#home}/`)
                ? `~${globalPath.slice(this.#home.length)}`
                : globalPath;
              instructionBlocks.push({
                source: "global_native_file",
                label: display,
                bytes: Buffer.byteLength(text, "utf8"),
                tokens: estimateTokens(text),
                text,
              });
            }
          }
        } catch {
          // ignore unreadable global file
        }
      }
    }

    // 1. Native repo instruction files read by this executor
    if (ws && !ws.unavailable) {
      const candidates = NATIVE_WORKSPACE_FILES_BY_EXECUTOR[executor] ?? ["AGENTS.md"];
      for (const rel of candidates) {
        const full = join(ws.path, rel);
        if (!existsSync(full) || seenPaths.has(resolve(full))) continue;
        try {
          const st = statSync(full);
          if (!st.isFile() || st.size > MAX_LINKED_INSTRUCTION_BYTES) continue;
          const text = readFileSync(full, "utf8");
          if (text.trim()) {
            seenPaths.add(resolve(full));
            instructionBlocks.push({
              source: "native_file",
              label: rel,
              bytes: Buffer.byteLength(text, "utf8"),
              tokens: estimateTokens(text),
              text,
            });
          }
        } catch {
          // ignore unreadable workspace file
        }
      }
      const ruleDirs = NATIVE_WORKSPACE_RULE_DIRS_BY_EXECUTOR[executor] ?? [];
      for (const dirRel of ruleDirs) {
        const dirFull = join(ws.path, dirRel);
        if (!existsSync(dirFull)) continue;
        try {
          if (!statSync(dirFull).isDirectory()) continue;
          const entries = readdirSync(dirFull)
            .filter((name) => /\.(md|mdx|txt|mdc)$/i.test(name))
            .sort()
            .slice(0, MAX_RULE_DIR_FILES);
          for (const name of entries) {
            const rel = `${dirRel}/${name}`;
            const full = join(dirFull, name);
            if (seenPaths.has(resolve(full))) continue;
            const st = statSync(full);
            if (!st.isFile() || st.size > MAX_LINKED_INSTRUCTION_BYTES) continue;
            const text = readFileSync(full, "utf8");
            if (text.trim()) {
              seenPaths.add(resolve(full));
              instructionBlocks.push({
                source: "native_file",
                label: rel,
                bytes: Buffer.byteLength(text, "utf8"),
                tokens: estimateTokens(text),
                text,
              });
            }
          }
        } catch {
          // ignore unreadable rule directory
        }
      }
    }

    const activeInstrs: Array<{
      entry: LibraryEntry;
      revision: number;
      resource: LibraryInstruction;
      source: "global" | "workspace";
    }> = [];
    const skills: EffectiveLibraryPreview["skills"] = [];
    const servers: EffectiveLibraryPreview["servers"] = [];
    const hooks: EffectiveLibraryPreview["hooks"] = [];
    const subagents: EffectiveLibraryPreview["subagents"] = [];

    for (const entry of entries) {
      const assigned = resolveLibraryTarget(entry, workspaceId, parent);
      const target = account && !assigned.enabled ? resolveLibraryTarget(entry, workspaceId, executor) : assigned;
      if (!target.enabled) continue;
      const { resource, revision } = resolveEntryResource(this.#repo, entry, target);
      const identity = { entryId: entry.id, revision };
      if (resource.kind === "instruction") {
        if ((resource.setId ?? "default") !== activeSetId) continue;
        activeInstrs.push({
          entry,
          revision,
          resource,
          source: target.source === "global" ? "global" : "workspace",
        });
      } else if (resource.kind === "skill") {
        const routed =
          settings.skillRouter.enabled &&
          (resource.routerPolicy ?? "routed") !== "direct" &&
          !resource.disableModelInvocation;
        skills.push({ ...identity, name: resource.name, source: resource.source ?? "library", routed });
        if (target.source === "global" && appliedKeys.has(`skill:${resource.name}`)) {
          deduplicatedByNativeSync.push({ kind: "skill", name: resource.name });
        }
      } else if (resource.kind === "mcp") {
        const routed =
          assigned.enabled && settings.mcpRouter.enabled && (resource.server.routerPolicy ?? "shared") !== "direct";
        servers.push({
          ...identity,
          name: resource.name,
          transport: resource.server.transport,
          routed,
          disabledTools: resource.server.disabledTools ?? [],
        });
        if (target.source === "global" && appliedKeys.has(`mcp:${resource.name}`)) {
          deduplicatedByNativeSync.push({ kind: "mcp", name: resource.name });
        }
      } else if (resource.kind === "hook") {
        const nativeEvent = libraryNativeHookEvent(parent, resource.event);
        if (nativeEvent) {
          hooks.push({ ...identity, id: entry.id, name: resource.name, event: resource.event, nativeEvent });
          if (target.source === "global" && appliedKeys.has(`hook:${entry.id}`)) {
            deduplicatedByNativeSync.push({ kind: "hook", name: resource.name });
          }
        }
      } else if (resource.kind === "profile" && resource.nativeSubagentEligible !== false) {
        subagents.push({ ...identity, name: resource.name, model: resource.model ?? null });
        if (target.source === "global" && appliedKeys.has(`profile:${resource.name}`)) {
          deduplicatedByNativeSync.push({ kind: "profile", name: resource.name });
        }
      }
    }

    activeInstrs.sort((a, b) => a.resource.order - b.resource.order);
    const mergedParts: string[] = [];
    for (const item of activeInstrs) {
      const baseText = resolveInstructionText(item.resource);
      const addendum = item.resource.executorAddenda?.[parent]?.trim();
      const text = addendum ? `${baseText.trim()}\n\n${addendum}` : baseText;
      const body = item.source === "global" ? globalBody : projectBody;
      if (instructionOffset(body, text.trim().replaceAll("\r\n", "\n")) !== -1)
        deduplicatedByNativeSync.push({ kind: "instruction", name: item.resource.name });
      mergedParts.push(text);
      instructionBlocks.push({
        entryId: item.entry.id,
        revision: item.revision,
        source: item.source,
        label: item.resource.name,
        bytes: Buffer.byteLength(text, "utf8"),
        tokens: estimateTokens(text),
        text,
      });
    }

    return {
      workspaceId,
      executor,
      activeInstructionSetId: activeSetId,
      instructions: mergedParts.join("\n\n"),
      instructionBlocks,
      skills,
      servers,
      hooks,
      subagents,
      deduplicatedByNativeSync,
    };
  }
}
