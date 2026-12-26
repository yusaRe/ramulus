import type { HostStore } from "@ramulus/client";
import type { Agent } from "@ramulus/core";
import { useHostStore, useHostTree, useVisibleHostTree } from "../host.tsx";

const VOLATILE_AGENT_KEYS = new Set(["usage", "lastContextUsage"]);

function sameStableAgent(a: Agent, b: Agent): boolean {
  if (a === b) return true;
  if (a.id !== b.id) return false;
  const aKeys = Object.keys(a);
  let stableKeyCount = 0;
  for (const key of aKeys) {
    if (VOLATILE_AGENT_KEYS.has(key)) continue;
    stableKeyCount += 1;
    if (!Object.hasOwn(b, key) || !Object.is(a[key as keyof Agent], b[key as keyof Agent])) return false;
  }
  for (const key of Object.keys(b)) {
    if (!VOLATILE_AGENT_KEYS.has(key)) stableKeyCount -= 1;
  }
  return stableKeyCount === 0;
}

type AgentList = { agents: readonly Agent[] };

/**
 * Keeps Agent list consumers stable when only live usage telemetry changes.
 * Consumers still receive a new projection when any identity, status, attention or
 * other non-usage Agent field changes.
 */
export function createStableAgentSelector() {
  let source: readonly Agent[] = [];
  let rows: readonly Agent[] = [];
  const byId = new Map<string, Agent>();

  function select({ agents }: AgentList): readonly Agent[] {
    if (agents === source) return rows;

    // The SDK replaces only changed records. Skip even the key comparisons
    // on subsequent ticks for rows whose last change was usage-only.
    let next: Agent[] | undefined;
    for (let i = 0; i < agents.length; i++) {
      const agent = agents[i];
      if (!agent || agent === source[i]) continue;
      const prior = byId.get(agent.id);
      const row = prior && sameStableAgent(prior, agent) ? prior : agent;
      if (row === rows[i]) continue;
      next ??= rows.slice(0, agents.length);
      next[i] = row;
    }
    source = agents;
    if (next || agents.length !== rows.length) {
      rows = next ?? rows.slice(0, agents.length);
      byId.clear();
      for (const row of rows) byId.set(row.id, row);
    }
    return rows;
  }
  select.byId = (state: AgentList, id: string) => {
    select(state);
    return byId.get(id);
  };
  return select;
}

// Each HostStore owns its own sequence of immutable snapshots. Keep just its
// latest projection, shared by the tab strip, sidebar, tray and other readers.
const projections = new WeakMap<HostStore, ReturnType<typeof createStableAgentSelector>>();

function useAgentProjection() {
  const store = useHostStore();
  let select = projections.get(store);
  if (!select) {
    select = createStableAgentSelector();
    projections.set(store, select);
  }
  return select;
}

export function useStableAgents(): readonly Agent[] {
  const select = useAgentProjection();
  return useHostTree(select);
}

export function useVisibleStableAgents(): readonly Agent[] {
  const select = useAgentProjection();
  return useVisibleHostTree(select);
}

export function useStableAgent(id: string | undefined): Agent | undefined {
  const select = useAgentProjection();
  return useHostTree((state) => (id === undefined ? undefined : select.byId(state, id)));
}
