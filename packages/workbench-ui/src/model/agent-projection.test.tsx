import type { HostStore } from "@ramulus/client";
import type { Agent } from "@ramulus/core";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { TabVisibilityContext } from "../shell/context.ts";
import {
  createStableAgentSelector,
  useStableAgent,
  useStableAgents,
  useVisibleStableAgents,
} from "./agent-projection.ts";

afterEach(cleanup);

const a = { id: "a", title: "A", state: "running" } as Agent;
const b = { id: "b", title: "B", state: "idle" } as Agent;

function host(agents: Agent[]) {
  const listeners = new Set<() => void>();
  let state = { agents };
  const store = {
    getState: () => state,
    subscribeTree(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostStore;
  return {
    store,
    change(next: Agent[]) {
      state = { agents: next };
      for (const listener of listeners) listener();
    },
  };
}

it("keeps the index in sync through usage changes, reorders, truncation and reappearance", () => {
  const select = createStableAgentSelector();
  const initial = select({ agents: [a, b] });
  const usage = { ...a, usage: { inputTokens: 200 } } as Agent;
  expect(select({ agents: [usage, b] })).toBe(initial);
  const reordered = { agents: [b, usage] };
  expect(select.byId(reordered, "a")).toBe(a);
  expect(select(reordered)).toEqual([b, a]);
  const shorter = { agents: [b] };
  expect(select.byId(shorter, "a")).toBeUndefined();
  expect(select(shorter)).toEqual([b]);
  expect(select.byId({ agents: [b, usage] }, "a")).toBe(usage);
  expect(select({ agents: [] })).toEqual([]);
  expect(initial).toEqual([a, b]);
});

it("shares rows per store without rendering unrelated tabs or waking a hidden sidebar", () => {
  const first = host([a, b]);
  const second = host([{ ...a, title: "Other" }]);
  const tab = vi.fn();
  const sidebar = vi.fn();
  const other = vi.fn();
  const list = vi.fn();
  function Tab() {
    tab(useStableAgent("a"));
    return null;
  }
  function Sidebar() {
    sidebar(useVisibleStableAgents());
    return null;
  }
  function List({ report }: { report: (rows: readonly Agent[]) => void }) {
    report(useStableAgents());
    return null;
  }
  const children = (
    <>
      <Tab />
      <List report={list} />
      <Sidebar />
    </>
  );
  const view = (hidden: boolean) => (
    <>
      <HostProvider store={first.store}>
        <TabVisibilityContext.Provider value={hidden}>{children}</TabVisibilityContext.Provider>
      </HostProvider>
      <HostProvider store={second.store}>
        <List report={other} />
      </HostProvider>
    </>
  );
  const { rerender } = render(view(false));
  expect(sidebar.mock.calls[0]![0]).toBe(list.mock.calls[0]![0]);
  expect(other.mock.calls[0]![0][0].title).toBe("Other");
  act(() => first.change([{ ...a, lastContextUsage: undefined }, b]));
  expect(list).toHaveBeenCalledTimes(1);
  rerender(view(true));
  sidebar.mockClear();
  act(() => first.change([a, { ...b, title: "Changed" }]));
  expect(tab).toHaveBeenCalledTimes(1);
  expect(sidebar).not.toHaveBeenCalled();
  act(() => first.change([{ ...a, state: "done" }]));
  expect(tab).toHaveBeenCalledTimes(2);
  expect(tab).toHaveBeenLastCalledWith(expect.objectContaining({ state: "done" }));
  rerender(view(false));
  expect(sidebar.mock.lastCall![0]).toBe(list.mock.lastCall![0]);
  act(() => first.change([]));
  expect(tab).toHaveBeenLastCalledWith(undefined);
  expect(other.mock.lastCall![0][0].title).toBe("Other");
});
