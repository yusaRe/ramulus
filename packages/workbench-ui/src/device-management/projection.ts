import type { HostClient, HostStore } from "@ramulus/client";
/** Native endpoints return complete, operator-only objects. Device projections have a separate contract. */
export function deviceLibraryClient(client: HostClient): HostClient {
  const limited = { ...client };
  for (const key of Object.keys(limited) as (keyof HostClient)[]) {
    if (key.startsWith("library") && key !== "libraryEffective" && key !== "libraryRevisions")
      Reflect.deleteProperty(limited, key);
  }
  return limited;
}

export function usesDeviceLibrary(store: HostStore) {
  if (store.client?.deviceGrant) return true;
  const sources = store.getState?.()?.hostSources;
  return Boolean(sources?.length && !sources.some((source) => source.local));
}

export function projectDeviceStore(store: HostStore): HostStore {
  return Object.create(store, { client: { value: deviceLibraryClient(store.client), enumerable: true } }) as HostStore;
}
