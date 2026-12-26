import type { HostClient } from "@ramulus/client";
import type {
  ExecutorId,
  LibraryEntry,
  LibraryPluginEntry,
  LibrarySyncKind,
  NativeImportItemSpec,
  NativeInventoryItem,
  NativeInventorySnapshot,
  NativePluginInventoryItem,
} from "@ramulus/core";
import { useMemo } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import type { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { type AggregatedNativeItem, aggregateNativeInventory, canonicalAssetSlug } from "./aggregate.ts";
import { batchLimit, entryChunks } from "./bulk.ts";

/** Checks whether a discovered native plugin is already managed in Ramulus Library (handling Claude `name@marketplace` keys). */
export function isNativePluginManaged(
  np: NativePluginInventoryItem,
  managedPlugins: readonly LibraryPluginEntry[],
): boolean {
  const fullSlug = canonicalAssetSlug(np.name);
  const baseSlug = canonicalAssetSlug(np.name.split("@")[0] ?? np.name);
  return managedPlugins.some((p) => {
    if (np.importSource && p.source === np.importSource) return true;
    if (p.format !== np.format) return false;
    const slug = canonicalAssetSlug(p.name);
    return slug === fullSlug || slug === baseSlug;
  });
}

/** Filters raw native inventory items down to unmanaged, non-builtin aggregated groups. */
export function filterUnmanagedNativeItems(
  items: readonly NativeInventoryItem[],
  entries: readonly LibraryEntry[],
  options: { kind?: LibrarySyncKind | undefined; executor?: ExecutorId | undefined } = {},
): AggregatedNativeItem[] {
  const managedSlugsByKind = new Map<LibrarySyncKind, Set<string>>();
  for (const e of entries) {
    if (e.resource.kind === "suite" || e.resource.kind === "hook") continue;
    const k = e.resource.kind as LibrarySyncKind;
    let set = managedSlugsByKind.get(k);
    if (!set) {
      set = new Set<string>();
      managedSlugsByKind.set(k, set);
    }
    set.add(canonicalAssetSlug(e.resource.name));
  }

  const raw = items.filter((item) => {
    if (options.kind && item.kind !== options.kind) return false;
    if (item.managedByRamulus) return false;
    if (item.kind === "skill" && item.meta?.skillVariant) return true;
    if (item.libraryEntryId) return false;
    if (item.meta?.builtinSkill === "true") return false;
    if (item.kind !== "hook") {
      const slugs = managedSlugsByKind.get(item.kind);
      if (slugs?.has(canonicalAssetSlug(item.name))) return false;
    }
    return true;
  });

  const aggregated = aggregateNativeInventory(raw);
  if (options.executor) {
    const exec = options.executor;
    return aggregated.filter((g) => g.sources.includes(exec));
  }
  return aggregated;
}

export function partitionBringInGroups(
  groups: readonly AggregatedNativeItem[],
  client: Pick<HostClient, "libraryNativeHandOver" | "libraryNativeImport" | "libraryNativeImportBatch">,
): {
  handOverGroups: AggregatedNativeItem[];
  importGroups: AggregatedNativeItem[];
  actionableCount: number;
  coversAll: boolean;
} {
  const canHandOverApi = Boolean(client.libraryNativeHandOver);
  const canImportApi = Boolean(client.libraryNativeImportBatch || client.libraryNativeImport);

  const handOverGroups = canHandOverApi
    ? groups.filter((g) => g.kind === "skill" && g.canHandOver && !g.isLegacy && !g.anyManaged && !g.libraryEntryId)
    : [];
  const handOverKeys = new Set(handOverGroups.map((g) => g.key));

  const importGroups = canImportApi
    ? groups.filter(
        (g) =>
          !g.primary.meta?.skillVariant &&
          !handOverKeys.has(g.key) &&
          !g.isLegacy &&
          !g.hookUnmapped &&
          !g.anyManaged &&
          !g.libraryEntryId,
      )
    : [];

  const actionableCount = handOverGroups.length + importGroups.length;
  return {
    handOverGroups,
    importGroups,
    actionableCount,
    coversAll: actionableCount === groups.length,
  };
}

export interface BringInExecutionResult {
  movedCount: number;
  importedCount: number;
  pluginCount: number;
  skippedCount: number;
  hooksImported: number;
  errors: string[];
}

/**
 * Executes a unified batch Bring In across:
 * 1. Hand over eligible skill folders, keeping all copies of one skill together.
 * 2. Import the other native resources in bounded requests.
 * 3. Importable native Plugins (`libraryPluginsInstall`)
 */
export async function executeNativeBringIn({
  client,
  groups = [],
  plugins = [],
}: {
  client: Pick<
    HostClient,
    "libraryNativeHandOver" | "libraryNativeImportBatch" | "libraryNativeImport" | "libraryPluginsInstall"
  >;
  groups?: readonly AggregatedNativeItem[];
  plugins?: readonly NativePluginInventoryItem[];
}): Promise<BringInExecutionResult> {
  const { handOverGroups, importGroups } = partitionBringInGroups(groups, client);
  const importablePlugins = client.libraryPluginsInstall ? plugins.filter((p) => Boolean(p.importSource)) : [];

  let movedCount = 0;
  let importedCount = 0;
  let pluginCount = 0;
  let skippedCount = 0;
  let hooksImported = 0;
  const errors: string[] = [];

  if (handOverGroups.length > 0 && client.libraryNativeHandOver) {
    try {
      const send = client.libraryNativeHandOver;
      let batch: Parameters<typeof send>[0] = [];
      for (const group of handOverGroups) {
        const copies = group.occurrences.map(({ executor, name }) => ({ executor, name }));
        if (copies.length > batchLimit) {
          skippedCount++;
          continue;
        }
        if (batch.length + copies.length > batchLimit) {
          movedCount += (await send(batch)).handedOver.length;
          batch = [];
        }
        batch = [...batch, ...copies];
      }
      if (batch.length) movedCount += (await send(batch)).handedOver.length;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }

  if (importGroups.length > 0) {
    const specs: NativeImportItemSpec[] = importGroups.map((g) => ({
      executor: g.primary.executor,
      kind: g.kind,
      name: g.primary.name,
      ...(g.targetExecutors.length > 0 && g.kind !== "hook" ? { targetExecutors: g.targetExecutors } : {}),
    }));

    if (client.libraryNativeImportBatch) {
      try {
        for (const chunk of entryChunks(specs)) {
          const res = await client.libraryNativeImportBatch(chunk);
          importedCount += res.imported.length;
          hooksImported += res.imported.filter((x) => x.kind === "hook").length;
          skippedCount += res.skipped.length;
          if (res.imported.length === 0 && res.skipped.length > 0) {
            errors.push(`${res.skipped[0]?.name ?? "Item"}: ${res.skipped[0]?.reason ?? "Skipped"}`);
          }
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else if (client.libraryNativeImport) {
      for (const spec of specs) {
        try {
          await client.libraryNativeImport(
            spec.executor,
            spec.kind,
            spec.name,
            undefined,
            spec.targetExecutors?.length ? { targetExecutors: spec.targetExecutors } : undefined,
          );
          importedCount += 1;
          if (spec.kind === "hook") hooksImported += 1;
        } catch (err) {
          errors.push(`${spec.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  if (importablePlugins.length > 0 && client.libraryPluginsInstall) {
    for (const np of importablePlugins) {
      if (!np.importSource) continue;
      try {
        const res = await client.libraryPluginsInstall({ source: np.importSource, executors: [np.format] });
        pluginCount += res.installed.length;
        skippedCount += res.skipped.length;
      } catch (err) {
        errors.push(`${np.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return { movedCount, importedCount, pluginCount, skippedCount, hooksImported, errors };
}

export function describeBringInOutcome(
  res: BringInExecutionResult,
  t: ReturnType<typeof useT>,
): { okMessage: string | null; errMessage: string | null } {
  const totalDone = res.movedCount + res.importedCount + res.pluginCount;
  let okMessage: string | null = null;
  if (totalDone > 0) {
    if (res.skippedCount > 0) {
      okMessage = t("library.found.bringAllPartial", { imported: totalDone, skipped: res.skippedCount });
    } else if (res.movedCount > 0 && res.importedCount === 0 && res.pluginCount === 0) {
      okMessage = t("library.found.handOverDone", { count: res.movedCount });
    } else if (res.hooksImported > 0 && res.hooksImported === totalDone) {
      okMessage = t("library.found.bringAllHooksDone", { count: res.hooksImported });
    } else if (res.pluginCount > 0 && res.movedCount === 0 && res.importedCount === 0) {
      okMessage = t("library.plugins.bringAllDone", { count: res.pluginCount });
    } else {
      okMessage = t("library.found.bringAllDone", { count: totalDone });
    }
  }
  return { okMessage, errMessage: res.errors[0] ?? null };
}

/** Shared zero-duplicate-fetch summary of unmanaged native items & importable plugins across all agents. */
export function useUnmanagedNativeSummary() {
  const host = useHostStore();
  const entries = useHostTree((state) => state.library);

  const invFn = host.client.libraryNativeInventory;
  const invRes = useHostResource<NativeInventorySnapshot>(
    host,
    invFn ? "library:nativeInventory" : null,
    (signal) => (invFn ? invFn(signal) : Promise.reject(new Error("libraryNativeInventory unavailable"))),
    { staleTimeMs: 15_000, tags: ["library:native"], enabled: Boolean(invFn) },
  );

  const pluginsFn = host.client.libraryPlugins;
  const pluginsRes = useHostResource<LibraryPluginEntry[]>(
    host,
    pluginsFn ? "library:plugins" : null,
    (signal) => (pluginsFn ? pluginsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 30_000, tags: ["library:plugins"], enabled: Boolean(pluginsFn) },
  );

  const allGroups = useMemo(
    () => filterUnmanagedNativeItems(invRes.data?.items ?? [], entries),
    [invRes.data, entries],
  );
  const { data: inventory, loading, refreshing, error, refresh: refreshInventory } = invRes;
  const { data: plugins, refresh: refreshPlugins } = pluginsRes;
  return useMemo(() => {
    const managedPlugins = plugins ?? [];
    const unmanagedPlugins = (inventory?.plugins ?? []).filter((np) => !isNativePluginManaged(np, managedPlugins));
    const importablePlugins = unmanagedPlugins.filter((np) => Boolean(np.importSource));
    const { actionableCount } = partitionBringInGroups(allGroups, host.client);
    const totalActionable = actionableCount + (host.client.libraryPluginsInstall ? importablePlugins.length : 0);

    return {
      allGroups,
      unmanagedPlugins,
      importablePlugins,
      totalActionable,
      loading: loading || refreshing,
      error,
      retryable: invRes.retryable,
      refreshInventory,
      refresh: async () => {
        await Promise.all([refreshInventory(true), refreshPlugins(true)]);
      },
    };
  }, [
    allGroups,
    host.client,
    inventory,
    loading,
    refreshing,
    error,
    invRes.retryable,
    refreshInventory,
    plugins,
    refreshPlugins,
  ]);
}
