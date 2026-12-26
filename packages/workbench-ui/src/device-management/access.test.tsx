import { createResourceCache, HostRequestError, type HostStore } from "@ramulus/client";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { useUnmanagedNativeSummary } from "../destinations/library/bring-in.ts";
import { useLibrarySectionCounts } from "../destinations/library/counts.ts";
import { HostProvider, useHostStore } from "../host.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useDeviceAccess } from "./access.ts";

vi.mock("../destinations/library/shared.tsx", () => ({
  useLibrarySettings: () => ({}),
  useLibraryScope: () => ({ scopeWorkspaceId: null }),
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fixture(client: Record<string, unknown>, extra = {}) {
  const state = { connection: "live", library: [], ...extra };
  const store = {
    client,
    getState: () => state,
    subscribe: () => () => {},
    resources: createResourceCache(),
  } as unknown as HostStore;
  return {
    store,
    wrapper: ({ children }: { children: ReactNode }) => <HostProvider store={store}>{children}</HostProvider>,
  };
}
it("watches source changes only for a directory and releases the subscription on unmount", () => {
  const inventory = vi.fn();
  const { store, wrapper } = fixture({ libraryNativeInventory: inventory });
  const listeners = new Set<() => void>();
  const subscribeTree = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  Object.assign(store, { subscribeTree });
  const local = renderHook(useHostStore, { wrapper });
  expect(local.result.current).toBe(store);
  expect(listeners.size).toBe(0);
  local.unmount();

  Object.assign(store, { directory: {} });
  const directory = renderHook(useHostStore, { wrapper });
  expect(listeners.size).toBe(1);
  const update = (local: boolean) =>
    act(() => {
      Object.assign(store.getState(), { hostSources: [{ local }] });
      for (const listener of listeners) listener();
    });
  update(false);
  expect(directory.result.current.client.libraryNativeInventory).toBeUndefined();
  update(true);
  expect(directory.result.current.client.libraryNativeInventory).toBe(inventory);
  directory.unmount();
  expect(listeners.size).toBe(0);
});

it("shares the allowed catalog without requesting or retrying operator resources on a paired device", async () => {
  const denied = vi.fn(async () => {
    throw new HostRequestError(403, "forbidden", "local operator");
  });
  const listSkills = vi.fn(async () =>
    Array.from({ length: 17 }, (_, n) => ({ name: `skill-${n}`, source: "builtin" })),
  );
  const client = {
    deviceGrant: vi.fn(),
    libraryNativeInventory: denied,
    libraryPlugins: denied,
    libraryComposioStatus: denied,
    libraryEffective: vi.fn(),
    listSkills,
  };
  const { wrapper } = fixture(client);
  const { result } = renderHook(
    () => ({
      sidebar: useLibrarySectionCounts(),
      toolbar: useLibrarySectionCounts(),
      summary: useUnmanagedNativeSummary(),
      store: useHostStore(),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.sidebar.skills?.builtin).toBe(17));
  expect(result.current.toolbar.skills?.total).toBe(17);
  expect(result.current.toolbar.plugins).toBeNull();
  expect(result.current.sidebar.connectors).toBeNull();
  expect(result.current.store.client.libraryEffective).toBe(client.libraryEffective);
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.summary.refresh();
  });
  await pending;
  expect(result.current.summary.error).toBeFalsy();
  expect(listSkills).toHaveBeenCalledOnce();
  expect(denied).not.toHaveBeenCalled();
  expect(client.libraryNativeInventory).toBe(denied);
});
it("keeps local inventory available, deduplicates subscribers and classifies permanent failures", async () => {
  const libraryNativeInventory = vi.fn(async () => ({ scannedAt: 1, items: [], plugins: [] }));
  const { wrapper } = fixture({ libraryNativeInventory });
  const { result } = renderHook(
    () => ({
      summary: useUnmanagedNativeSummary(),
      other: useUnmanagedNativeSummary(),
      problem: useHostResource(useHostStore(), "denied", async () => {
        throw new HostRequestError(403, "forbidden", "local operator");
      }),
    }),
    { wrapper },
  );
  await waitFor(() => expect(result.current.problem.error).toBeTruthy());
  expect(result.current.problem.retryable).toBe(false);
  expect(libraryNativeInventory).toHaveBeenCalledOnce();
});
it("scopes access to the selected Host and epoch, shares one grant and ignores a late response", async () => {
  let release!: (data: unknown) => void;
  const late = new Promise<unknown>((resolve) => {
    release = resolve;
  });
  const trusted = { hostId: "a", dataEpoch: "current", expiresAt: Date.now() + 60_000, domains: ["defaults"] };
  const clients = {
    a: { deviceGrant: vi.fn(() => late) },
    b: { deviceGrant: vi.fn(async () => ({ management: trusted })) },
    c: { deviceGrant: vi.fn(async () => ({})) },
  };
  const { wrapper, store } = fixture(
    {},
    {
      hostSources: Object.keys(clients).map((key) => ({
        key,
        local: false,
        enabled: true,
        connection: "live",
        host: { id: key, dataEpoch: "current" },
      })),
    },
  );
  Object.assign(store, { directory: { clientForHost: (key: keyof typeof clients) => clients[key] } });
  const { result, rerender } = renderHook((id: string) => [useDeviceAccess(id), useDeviceAccess(id)], {
    wrapper,
    initialProps: "a",
  });
  rerender("b");
  await act(async () => {
    release({ management: trusted });
    await late;
  });
  expect(clients.a.deviceGrant).toHaveBeenCalledOnce();
  expect(clients.b.deviceGrant).toHaveBeenCalledOnce();
  expect(result.current[0]?.trust).toBeNull();
  rerender("c");
  await waitFor(() => expect(result.current[1]?.state).toBe("unsupported"));
  rerender("missing");
  expect(result.current[1]?.client).toBeUndefined();
});
it("clears management at expiry without granting a new session", async () => {
  vi.useFakeTimers();
  const deviceGrant = vi
    .fn()
    .mockResolvedValueOnce({ management: { expiresAt: Date.now() + 1500, domains: ["inventory"] } })
    .mockResolvedValue({ management: null });
  const { wrapper } = fixture({ deviceGrant });
  const { result } = renderHook(() => useDeviceAccess(), { wrapper });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(result.current.trust?.domains).toEqual(["inventory"]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(result.current.trust).toBeNull();
  expect(deviceGrant).toHaveBeenCalledTimes(2);
});
