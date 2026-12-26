import type { Agent, Assignment, GraphDag } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  buildEnrichedGraph,
  buildHierarchicalListOrder,
  computeFitTransform,
  computeNodeLineage,
  layoutDelegationGraph,
  matchesGraphFilter,
} from "./delegation-graph.ts";

function makeNode(id: string, overrides: Partial<GraphDag["nodes"][number]> = {}): GraphDag["nodes"][number] {
  return {
    id,
    kind: "assignment",
    assignmentId: id,
    agentId: `ag-${id}`,
    hostId: "local",
    hostName: "Local",
    workspaceId: "w-1",
    workspaceName: "main",
    branch: "main",
    title: `Task ${id}`,
    profile: "worker",
    executor: "codex",
    depth: 1,
    scope: "same-workspace",
    state: "running",
    attention: null,
    gate: "auto",
    latestReportStatus: null,
    latestReportSummary: null,
    elapsedMs: 1000,
    offline: false,
    ...overrides,
  };
}

describe("delegation-graph model & layout engine", () => {
  it("synthesizes the root coordinator node and delegates edges when a Host DAG contains only assignment nodes", () => {
    const dag: GraphDag = {
      coordinationId: "cord-1",
      suiteName: "coding",
      orchestration: null,
      nodes: [
        makeNode("asgn-a", { state: "completed", latestReportStatus: "done", latestReportSummary: "Done A" }),
        makeNode("asgn-b", { state: "running", scope: "sibling-worktree", branch: "feat/b" }),
      ],
      edges: [{ from: "asgn-a", to: "asgn-b", kind: "depends_on" }],
      criticalPathIds: ["asgn-a", "asgn-b"],
      blockingNodeIds: [],
      acceptanceGates: [],
      summary: { total: 2, pending: 0, running: 1, blocked: 0, completed: 1, failed: 0, cancelled: 0, unknown: 0 },
    };

    const rootAgent: Agent = {
      id: "a-root",
      workspaceId: "w-1",
      parentId: null,
      forkOf: null,
      title: "Coordinator Root",
      executor: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      permissionMode: "auto",
      state: "running",
      attention: null,
      unread: false,
      pinned: false,
      archived: false,
      createdAt: 1000,
      updatedAt: 2000,
      nativeRef: null,
    };

    const asgnA: Assignment = {
      id: "asgn-a",
      coordinationId: "cord-1",
      suiteName: "coding",
      suiteDigest: null,
      rootAgent: { hostId: "local", dataEpoch: "e1", agentId: "a-root", workspaceId: "w-1" },
      parentAssignmentId: null,
      fromAgent: { hostId: "local", dataEpoch: "e1", agentId: "a-root", workspaceId: "w-1" },
      toAgent: { hostId: "local", dataEpoch: "e1", agentId: "ag-asgn-a", workspaceId: "w-1" },
      targetHostId: "local",
      targetWorkspaceId: "w-1",
      scope: "same-workspace",
      depth: 1,
      title: "Task A",
      profile: "worker",
      executor: "codex",
      model: "gpt-5-codex",
      effort: "medium",
      dependsOn: [],
      gate: "auto",
      context: {
        objective: "Build A",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
      status: "completed",
      runId: null,
      latestReportId: null,
      hasExplicitReport: true,
      dispatchCommandId: null,
      reason: null,
      createdAt: 1000,
      updatedAt: 2000,
      completedAt: 2000,
    };
    const asgnB: Assignment = {
      ...asgnA,
      id: "asgn-b",
      toAgent: { hostId: "local", dataEpoch: "e1", agentId: "ag-asgn-b", workspaceId: "w-1" },
      scope: "sibling-worktree",
      dependsOn: ["asgn-a"],
      status: "running",
      completedAt: null,
      context: {
        objective: "Verify B",
        background: "",
        decisions: [],
        constraints: [],
        acceptanceCriteria: [],
        refs: [],
      },
    };

    const graph = buildEnrichedGraph(dag, {
      agents: [rootAgent],
      assignments: [asgnA, asgnB],
      workspaces: [],
    });

    expect(graph.rootId).toBe("a-root");
    expect(graph.nodes.map((n) => n.id)).toEqual(["a-root", "asgn-a", "asgn-b"]);
    expect(graph.edges.some((e) => e.from === "a-root" && e.to === "asgn-a" && e.kind === "delegates")).toBe(true);
    expect(graph.edges.some((e) => e.from === "a-root" && e.to === "asgn-b" && e.kind === "delegates")).toBe(true);
    expect(
      graph.edges.some((e) => e.from === "asgn-a" && e.to === "asgn-b" && e.kind === "depends_on" && e.isCritical),
    ).toBe(true);
    expect(graph.counts.done).toBe(1);
    expect(graph.counts.running).toBe(1);
  });

  it("highlights only consecutive critical-path pairs and avoids routing skip-layer edges straight across intermediate cards", () => {
    const dag: GraphDag = {
      coordinationId: "cord-wiki",
      suiteName: "coding",
      orchestration: null,
      nodes: [
        makeNode("root", {
          kind: "agent",
          assignmentId: null,
          agentId: "root",
          depth: 0,
          scope: null,
          profile: "coordinator",
        }),
        makeNode("cite", { state: "blocked", attention: "approval", depth: 1 }),
        makeNode("zh", { state: "completed", depth: 1 }),
        makeNode("scroll", { state: "running", depth: 1 }),
        makeNode("linux", { state: "pending_gate", depth: 2, scope: "cross-host", offline: true }),
      ],
      edges: [
        { from: "root", to: "cite", kind: "delegates" },
        { from: "root", to: "zh", kind: "delegates" },
        { from: "root", to: "scroll", kind: "delegates" },
        { from: "root", to: "linux", kind: "delegates" },
        { from: "zh", to: "scroll", kind: "depends_on" },
        { from: "scroll", to: "linux", kind: "depends_on" },
      ],
      criticalPathIds: ["root", "zh", "scroll", "linux"],
      blockingNodeIds: ["cite", "linux"],
      acceptanceGates: [],
      summary: { total: 4, pending: 1, running: 1, blocked: 1, completed: 1, failed: 0, cancelled: 0, unknown: 0 },
    };

    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    // Consecutive critical edges are critical; bypass root->scroll and root->linux are NOT critical!
    const rootToZh = graph.edges.find((e) => e.from === "root" && e.to === "zh");
    const rootToScroll = graph.edges.find((e) => e.from === "root" && e.to === "scroll");
    const zhToScroll = graph.edges.find((e) => e.from === "zh" && e.to === "scroll");
    expect(rootToZh?.isCritical).toBe(true);
    expect(zhToScroll?.isCritical).toBe(true);
    expect(rootToScroll?.isCritical).toBe(false);

    const lr = layoutDelegationGraph(graph, "lr");
    expect(lr.waves.length).toBe(4);
    expect(lr.nodesById.get("root")?.layer).toBe(0);
    expect(lr.nodesById.get("zh")?.layer).toBe(1);
    expect(lr.nodesById.get("scroll")?.layer).toBe(2);
    expect(lr.nodesById.get("linux")?.layer).toBe(3);

    // Skip-layer edges (root->scroll spans 2 layers, root->linux spans 3 layers) arc cleanly outside layer-1 cards
    const routedBypass = lr.edges.find((e) => e.edge.from === "root" && e.edge.to === "scroll");
    expect(routedBypass?.isSkipLayer).toBe(true);
    const layer1Cards = lr.nodes.filter((n) => n.layer === 1);
    const l1MinY = Math.min(...layer1Cards.map((c) => c.y));
    const l1MaxY = Math.max(...layer1Cards.map((c) => c.y + c.h));
    // Midpoint Y of skip-layer arc sits outside the layer-1 card band (or cleanly on its border)
    expect(routedBypass!.labelY < l1MinY || routedBypass!.labelY > l1MaxY).toBe(true);

    // TB orientation produces valid vertical ranks and non-overlapping coordinates
    const tb = layoutDelegationGraph(graph, "tb");
    expect(tb.nodesById.get("root")!.y).toBeLessThan(tb.nodesById.get("zh")!.y);
    expect(tb.nodesById.get("zh")!.y).toBeLessThan(tb.nodesById.get("scroll")!.y);
    expect(tb.nodesById.get("scroll")!.y).toBeLessThan(tb.nodesById.get("linux")!.y);

    // On phones the two sibling cards fit at reading size. Hidden delegation
    // arcs neither consume a lane nor change the underlying graph.
    const phone = layoutDelegationGraph(graph, "tb", { compact: true, hideRedundantDelegations: true });
    const fit = computeFitTransform(phone, 390, 740, { left: 0, right: 0, bottom: 168 });
    expect(fit.scale).toBeGreaterThanOrEqual(1);
    expect(phone.edges.map((e) => e.edge)).toEqual(
      graph.edges.filter((e) => (e.to !== "scroll" && e.to !== "linux") || e.kind === "depends_on"),
    );
    expect(phone.nodesById.get("cite")!.x + phone.cardW).toBeLessThan(phone.nodesById.get("zh")!.x);
    expect(graph.edges).toHaveLength(6);

    // Lineage tracing from `scroll` captures upstream (`zh`, `root`) and downstream (`linux`)
    const lineage = computeNodeLineage(graph, "scroll");
    expect(lineage?.upstreamIds.has("zh")).toBe(true);
    expect(lineage?.upstreamIds.has("root")).toBe(true);
    expect(lineage?.downstreamIds.has("linux")).toBe(true);
    expect(lineage?.nodeIds.has("cite")).toBe(false);

    // Hierarchical list order starts at root and lists children with guide metadata
    const list = buildHierarchicalListOrder(graph);
    expect(list[0]?.item.id).toBe("root");
    expect(list[0]?.visualDepth).toBe(0);
    expect(list.slice(1).every((row) => row.visualDepth >= 1)).toBe(true);
  });

  it("handles filters, cyclic edges safely, and computes bounded fit-to-view transforms", () => {
    const dag: GraphDag = {
      coordinationId: "cord-cycle",
      suiteName: null,
      orchestration: null,
      nodes: [
        makeNode("a", { state: "idle", latestReportStatus: "done", depth: 0 }),
        makeNode("b", { state: "failed", depth: 1 }),
      ],
      edges: [
        { from: "a", to: "b", kind: "depends_on" },
        { from: "b", to: "a", kind: "depends_on" },
      ],
      criticalPathIds: [],
      blockingNodeIds: ["b"],
      acceptanceGates: [],
      summary: { total: 2, pending: 0, running: 0, blocked: 0, completed: 1, failed: 1, cancelled: 0, unknown: 0 },
    };

    const graph = buildEnrichedGraph(dag, { agents: [], workspaces: [] });
    expect(matchesGraphFilter(graph.nodesById.get("a")!, "done")).toBe(true);
    expect(matchesGraphFilter(graph.nodesById.get("b")!, "blocked")).toBe(true);

    const layout = layoutDelegationGraph(graph, "lr");
    expect(layout.nodes).toHaveLength(2);

    const fit = computeFitTransform(layout, 600, 480, { left: 24, right: 24, top: 24, bottom: 80 });
    expect(fit.scale).toBeGreaterThanOrEqual(0.45);
    expect(fit.scale).toBeLessThanOrEqual(1.05);
  });
});
