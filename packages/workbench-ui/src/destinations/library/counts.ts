import type {
  ComposioStatus,
  LibraryAsset,
  LibraryEntry,
  LibraryPluginEntry,
  NativeInventorySnapshot,
  ProfilePackage,
  SkillPackage,
  SuitePackage,
} from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { aggregateNativeInventory, canonicalAssetSlug } from "./aggregate.ts";
import { isNativePluginManaged } from "./bring-in.ts";
import { useLibraryScope, useLibrarySettings } from "./shared.tsx";

import { rawLibraryId } from "./target-catalog.ts";
export interface LibrarySectionCountDetail {
  total: number;
  managed: number;
  discovered: number;
  builtin: number;
}

export type LibrarySectionCounts = Record<string, LibrarySectionCountDetail | null>;

export interface LibraryCountInputs {
  entries: readonly LibraryEntry[];
  assets?: readonly LibraryAsset[] | undefined;
  workspaceId?: string | null;
  activeInstructionSetId: string;
  inventory?: NativeInventorySnapshot | null | undefined;
  skillsCatalog?: readonly SkillPackage[] | null | undefined;
  profilesCatalog?: readonly ProfilePackage[] | null | undefined;
  suitesCatalog?: readonly SuitePackage[] | null | undefined;
  managedPlugins?: readonly LibraryPluginEntry[] | null | undefined;
  composioStatus?: ComposioStatus | null | undefined;
}

/**
 * Pure, deduplicated counter for every Library sidebar/mobile section.
 * Combines Ramulus-managed entries, discovered unmanaged items in external agents,
 * built-in catalog items (Skills/Suites/Profiles), Plugins, and connected Connectors
 * so every sidebar badge agrees with what the user actually sees inside each section.
 */
export function computeLibrarySectionCounts({
  entries,
  assets,
  workspaceId = null,
  activeInstructionSetId,
  inventory,
  skillsCatalog,
  profilesCatalog,
  suitesCatalog,
  managedPlugins,
  composioStatus,
}: LibraryCountInputs): LibrarySectionCounts {
  const invItems = inventory?.items ?? [];

  // Skills: managed + discovered unmanaged non-builtin + built-in catalog (deduplicated against managed names)
  const managedSkills = entries.filter((e) => e.resource.kind === "skill");
  const managedSkillSlugs = new Set(managedSkills.map((e) => canonicalAssetSlug(e.resource.name)));
  const discoveredSkills = aggregateNativeInventory(
    invItems.filter(
      (item) =>
        item.kind === "skill" &&
        !item.managedByRamulus &&
        item.meta?.builtinSkill !== "true" &&
        (!!item.meta?.skillVariant || (!item.libraryEntryId && !managedSkillSlugs.has(canonicalAssetSlug(item.name)))),
    ),
  );
  const builtinSkills = (skillsCatalog ?? []).filter(
    (s) => s.source === "builtin" && !managedSkillSlugs.has(canonicalAssetSlug(s.name)),
  );

  // MCP Servers: managed + discovered unmanaged
  const managedMcp = entries.filter((e) => e.resource.kind === "mcp");
  const managedMcpSlugs = new Set(managedMcp.map((e) => canonicalAssetSlug(e.resource.name)));
  const discoveredMcp = aggregateNativeInventory(
    invItems.filter(
      (item) =>
        item.kind === "mcp" &&
        !item.managedByRamulus &&
        !item.libraryEntryId &&
        !managedMcpSlugs.has(canonicalAssetSlug(item.name)),
    ),
  );

  // Connectors: linked apps count (0 when disconnected)
  const connectedApps = composioStatus?.connected ? (composioStatus.connectedCount ?? 0) : 0;

  // Instructions: managed in active instruction set + discovered unmanaged native instruction files
  const allManagedInstructions = entries.filter((e) => e.resource.kind === "instruction");
  const activeManagedInstructions = allManagedInstructions.filter(
    (e) => e.resource.kind === "instruction" && (e.resource.setId ?? "default") === activeInstructionSetId,
  );
  const managedInstructionSlugs = new Set(allManagedInstructions.map((e) => canonicalAssetSlug(e.resource.name)));
  const discoveredInstructions = aggregateNativeInventory(
    invItems.filter(
      (item) =>
        item.kind === "instruction" &&
        !item.managedByRamulus &&
        !item.libraryEntryId &&
        !managedInstructionSlugs.has(canonicalAssetSlug(item.name)),
    ),
  );

  // Hooks: managed + discovered unmanaged
  const managedHooks = entries.filter((e) => e.resource.kind === "hook");
  const discoveredHooks = aggregateNativeInventory(
    invItems.filter((item) => item.kind === "hook" && !item.managedByRamulus && !item.libraryEntryId),
  );

  // Plugins: managed plugins + native plugins (deduplicated by format:slug / name@marketplace / importSource)
  const managedPluginList = managedPlugins ?? [];
  const nativePluginList = (inventory?.plugins ?? []).filter((np) => !isNativePluginManaged(np, managedPluginList));

  // Suites: custom managed suites + built-in suites
  const managedSuites = entries.filter((e) => e.resource.kind === "suite");
  const managedSuiteSlugs = new Set(managedSuites.map((e) => canonicalAssetSlug(e.resource.name)));
  const builtinSuites = (suitesCatalog ?? []).filter(
    (s) => s.source === "builtin" && !managedSuiteSlugs.has(canonicalAssetSlug(s.name)),
  );

  // Profiles: gallery total = custom managed + built-in catalog so header pill matches "All N";
  // unmanaged native subagents are tracked separately in `discovered` for tooltips and the discovery section.
  const managedProfiles = entries.filter((e) => e.resource.kind === "profile");
  const managedProfileSlugs = new Set(managedProfiles.map((e) => canonicalAssetSlug(e.resource.name)));
  const discoveredProfiles = aggregateNativeInventory(
    invItems.filter(
      (item) =>
        item.kind === "profile" &&
        !item.managedByRamulus &&
        !item.libraryEntryId &&
        !managedProfileSlugs.has(canonicalAssetSlug(item.name)),
    ),
  );
  const builtinProfiles = (profilesCatalog ?? []).filter(
    (p) => p.source === "builtin" && !managedProfileSlugs.has(canonicalAssetSlug(p.name)),
  );

  const assetCount = (kind: LibraryAsset["kind"]) => {
    const total = assets?.filter((a) => a.workspaceId === workspaceId && a.kind === kind).length ?? 0;
    return { total, managed: total, builtin: 0, discovered: 0 };
  };
  return {
    environment: assetCount("environment"),
    rule: assetCount("rule"),
    command: assetCount("command"),
    skills: {
      total: managedSkills.length + discoveredSkills.length + builtinSkills.length,
      managed: managedSkills.length,
      discovered: discoveredSkills.length,
      builtin: builtinSkills.length,
    },
    mcp: {
      total: managedMcp.length + discoveredMcp.length,
      managed: managedMcp.length,
      discovered: discoveredMcp.length,
      builtin: 0,
    },
    connectors: {
      total: connectedApps,
      managed: connectedApps,
      discovered: 0,
      builtin: 0,
    },
    market: null,
    instructions: {
      total: activeManagedInstructions.length + discoveredInstructions.length,
      managed: activeManagedInstructions.length,
      discovered: discoveredInstructions.length,
      builtin: 0,
    },
    hooks: {
      total: managedHooks.length + discoveredHooks.length,
      managed: managedHooks.length,
      discovered: discoveredHooks.length,
      builtin: 0,
    },
    plugins: {
      total: managedPluginList.length + nativePluginList.length,
      managed: managedPluginList.length,
      discovered: nativePluginList.length,
      builtin: 0,
    },
    suites: {
      total: managedSuites.length + builtinSuites.length,
      managed: managedSuites.length,
      discovered: 0,
      builtin: builtinSuites.length,
    },
    profiles: {
      total: managedProfiles.length + builtinProfiles.length,
      managed: managedProfiles.length,
      discovered: discoveredProfiles.length,
      builtin: builtinProfiles.length,
    },
  };
}

/**
 * Subscribes to shared Host SWR resources (`library:nativeInventory`, `library:skills`,
 * `library:profiles`, `library:suites`, `library:plugins`, `library:composioStatus`)
 * with zero duplicate network fetches, returning live section counts for sidebar, mobile toolbar,
 * and section headers.
 */
export function useLibrarySectionCounts(): LibrarySectionCounts {
  const host = useHostStore();
  const entries = useHostTree((state) => state.library);
  const live = useHostTree((state) =>
    state.hostSources && state.hostSources.length > 0
      ? state.hostSources.some((src) => src.enabled && src.connection === "live")
      : state.connection === "live",
  );
  const settings = useLibrarySettings();
  const { scopeWorkspaceId } = useLibraryScope();

  const invFn = host.client.libraryNativeInventory;
  const invRes = useHostResource<NativeInventorySnapshot>(
    host,
    invFn ? "library:nativeInventory" : null,
    (signal) => (invFn ? invFn(signal) : Promise.reject(new Error("libraryNativeInventory unavailable"))),
    { staleTimeMs: 15_000, tags: ["library:native"], enabled: live && Boolean(invFn) },
  );

  const listSkillsFn = host.client.listSkills;
  const skillsRes = useHostResource<SkillPackage[]>(
    host,
    listSkillsFn ? "library:skills" : null,
    (signal) => (listSkillsFn ? listSkillsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:skills"], enabled: live && Boolean(listSkillsFn) },
  );

  const listProfilesFn = host.client.listProfiles;
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    listProfilesFn ? "library:profiles" : null,
    (signal) => (listProfilesFn ? listProfilesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: live && Boolean(listProfilesFn) },
  );

  const listSuitesFn = host.client.listSuites;
  const suitesRes = useHostResource<SuitePackage[]>(
    host,
    listSuitesFn ? "library:suites" : null,
    (signal) => (listSuitesFn ? listSuitesFn(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: live && Boolean(listSuitesFn) },
  );

  const listPluginsFn = host.client.libraryPlugins;
  const pluginsRes = useHostResource<LibraryPluginEntry[]>(
    host,
    listPluginsFn ? "library:plugins" : null,
    (signal) => (listPluginsFn ? listPluginsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 30_000, tags: ["library:plugins"], enabled: live && Boolean(listPluginsFn) },
  );

  const composioFn = host.client.libraryComposioStatus;
  const composioRes = useHostResource<ComposioStatus>(
    host,
    composioFn ? "library:composioStatus" : null,
    (signal) =>
      composioFn
        ? composioFn({ refresh: false, signal })
        : Promise.reject(new Error("libraryComposioStatus unavailable")),
    { staleTimeMs: 30_000, tags: ["library:connectors"], enabled: live && Boolean(composioFn) },
  );

  return useMemo(
    () => ({
      ...computeLibrarySectionCounts({
        entries,
        workspaceId: scopeWorkspaceId ? rawLibraryId(scopeWorkspaceId) : null,
        assets: settings.nativeAssets,
        activeInstructionSetId: settings.activeInstructionSetId,
        inventory: invRes.data,
        skillsCatalog: skillsRes.data,
        profilesCatalog: profilesRes.data,
        suitesCatalog: suitesRes.data,
        managedPlugins: pluginsRes.data,
        composioStatus: composioRes.data,
      }),
      ...(!pluginsRes.data && { plugins: null }),
      ...(!composioRes.data && { connectors: null }),
    }),
    [
      entries,
      scopeWorkspaceId,
      settings.nativeAssets,
      settings.activeInstructionSetId,
      invRes.data,
      skillsRes.data,
      profilesRes.data,
      suitesRes.data,
      pluginsRes.data,
      composioRes.data,
    ],
  );
}
