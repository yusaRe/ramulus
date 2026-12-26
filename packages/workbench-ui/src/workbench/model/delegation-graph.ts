// Pure model, live-store enrichment, causal lineage tracing, and Sugiyama-inspired
// obstacle-aware layout & organic Bézier routing for the Orchestration / Delegation Graph.
import type {
  Agent,
  AgentReport,
  Assignment,
  CrossAgentQuestion,
  GraphDag,
  GraphEdge,
  GraphNodeSummary,
  RoleArchetype,
  RoutingSource,
  Workspace,
} from "@ramulus/core";

type GraphTone = "ok" | "run" | "att" | "err" | "muted";
export type GraphOrientation = "lr" | "tb";
export type GraphFilter = "all" | "running" | "blocked" | "done";

export type DisplayGraphStatus =
  | "pending_deps"
  | "pending_gate"
  | "queued"
  | "running"
  | "awaiting_approval"
  | "awaiting_question"
  | "blocked"
  | "completed"
  | "partial"
  | "failed"
  | "cancelled"
  | "interrupted"
  | "idle"
  | "unknown";

type NodeInsightKind = "offline" | "question" | "blocker" | "report" | "critical" | "objective";

export interface EnrichedGraphNode {
  id: string;
  node: GraphNodeSummary;
  archetype: RoleArchetype | null;
  routingSource: RoutingSource | null;
  routingReason: string | null;
  heterogeneousWith: string | null;
  degradedReason: string | null;
  displayStatus: DisplayGraphStatus;
  tone: GraphTone;
  isRoot: boolean;
  isRunning: boolean;
  isCompleted: boolean;
  isBlocked: boolean;
  isCritical: boolean;
  assignment: Assignment | null;
  agent: Agent | null;
  latestReport: AgentReport | null;
  openQuestions: CrossAgentQuestion[];
  reason: string | null;
  insightKind: NodeInsightKind | null;
  insightText: string | null;
  parentId: string | null;
  childIds: string[];
  dependencyIds: string[];
  dependentIds: string[];
  startedAt: number | null;
  endedAt: number | null;
  findingsCount: number;
  severeFindingsCount: number;
  artifactsCount: number;
}

type EdgeFlowState = "active" | "satisfied" | "blocked" | "idle";

interface EnrichedGraphEdge {
  key: string;
  from: string;
  to: string;
  kind: GraphEdge["kind"];
  isCritical: boolean;
  flowState: EdgeFlowState;
}

interface GraphSummaryCounts {
  total: number;
  done: number;
  running: number;
  blocked: number;
  failed: number;
  pending: number;
}

export interface EnrichedGraph {
  coordinationId: string;
  suiteName: string | null;
  orchestration: GraphDag["orchestration"];
  acceptanceGates: GraphDag["acceptanceGates"];
  nodes: EnrichedGraphNode[];
  nodesById: Map<string, EnrichedGraphNode>;
  edges: EnrichedGraphEdge[];
  rootId: string | null;
  criticalPathIds: string[];
  blockingNodeIds: string[];
  counts: GraphSummaryCounts;
}

export interface StoreGraphSlice {
  agents: readonly Agent[];
  assignments?: readonly Assignment[] | undefined;
  reports?: readonly AgentReport[] | undefined;
  crossQuestions?: readonly CrossAgentQuestion[] | undefined;
  workspaces: readonly Workspace[];
  hostId?: string | null | undefined;
  hostName?: string | null | undefined;
}

interface PositionedGraphNode {
  item: EnrichedGraphNode;
  layer: number;
  order: number;
  x: number;
  y: number;
  w: number;
  h: number;
  hasInPort: boolean;
  hasOutPort: boolean;
}

export interface RoutedGraphEdge {
  edge: EnrichedGraphEdge;
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
  isSkipLayer: boolean;
  laneSpan: number;
}

interface GraphWaveBand {
  layer: number;
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
  isRootWave: boolean;
}

export interface DelegationGraphLayout {
  orientation: GraphOrientation;
  cardW: number;
  cardH: number;
  width: number;
  height: number;
  nodes: PositionedGraphNode[];
  nodesById: Map<string, PositionedGraphNode>;
  edges: RoutedGraphEdge[];
  waves: GraphWaveBand[];
}

export interface NodeLineage {
  nodeIds: Set<string>;
  upstreamIds: Set<string>;
  downstreamIds: Set<string>;
  edgeKeys: Set<string>;
}

export interface HierarchicalListItem {
  item: EnrichedGraphNode;
  visualDepth: number;
  /** Which ancestor depth columns have a continuing vertical rail below this row. */
  continuingGuides: boolean[];
  isLastChild: boolean;
}

export interface FitCameraResult {
  scale: number;
  x: number;
  y: number;
}

const CARD_LAYOUTS = {
  lr: { cardW: 224, cardH: 104, layerGap: 64, siblingGap: 20, padX: 32, padTop: 28, padBottom: 32 },
  tb: { cardW: 228, cardH: 104, layerGap: 56, siblingGap: 20, padX: 32, padTop: 28, padBottom: 32 },
  compact: { cardW: 164, cardH: 88, layerGap: 44, siblingGap: 14, padX: 12, padTop: 12, padBottom: 12 },
};

function resolveNodeStatus(
  node: GraphNodeSummary,
  assignment: Assignment | null,
  agent: Agent | null,
): DisplayGraphStatus {
  const isLocal = node.scope !== "cross-host";
  const rawState = assignment?.status ?? node.state;
  const blockerKind = assignment?.blockerDetail?.kind ?? node.blockerDetail?.kind ?? null;
  const attention =
    agent?.attention ??
    node.attention ??
    (blockerKind === "approval" || blockerKind === "question" ? blockerKind : null);

  if (
    attention === "approval" &&
    (rawState === "running" || rawState === "blocked" || rawState === "queued" || rawState === "waiting")
  ) {
    return "awaiting_approval";
  }
  if (
    attention === "question" &&
    (rawState === "running" || rawState === "blocked" || rawState === "queued" || rawState === "waiting")
  ) {
    return "awaiting_question";
  }

  // Truthful cross-check against local live Agent when assignment/node still says running.
  if (isLocal && rawState === "running" && agent) {
    if (agent.archived) return "cancelled";
    if (agent.state === "done") return "completed";
    if (agent.state === "failed") return "failed";
    if (agent.state === "interrupted") return "interrupted";
    if (agent.state === "unknown") return "unknown";
    if (agent.state === "waiting") return "blocked";
  }

  switch (rawState) {
    case "completed":
    case "done":
      return "completed";
    case "idle":
      if (node.latestReportStatus === "done") return "completed";
      if (node.latestReportStatus === "partial") return "partial";
      if (node.latestReportStatus === "blocked") return "blocked";
      if (node.latestReportStatus === "failed") return "failed";
      return "idle";
    case "running":
      return "running";
    case "queued":
      return "queued";
    case "pending_deps":
      return "pending_deps";
    case "pending_gate":
      return "pending_gate";
    case "partial":
      return "partial";
    case "blocked":
    case "waiting":
      return "blocked";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    default:
      return "unknown";
  }
}

function toneForGraphStatus(status: DisplayGraphStatus, offline: boolean, hasAttention: boolean): GraphTone {
  if (offline) return "muted";
  switch (status) {
    case "completed":
      return "ok";
    case "running":
    case "queued":
      return hasAttention ? "att" : "run";
    case "pending_gate":
    case "blocked":
    case "partial":
    case "awaiting_approval":
    case "awaiting_question":
    case "unknown":
      return "att";
    case "failed":
      return "err";
    case "pending_deps":
    case "cancelled":
    case "interrupted":
    case "idle":
      return hasAttention ? "att" : "muted";
  }
}

export function matchesGraphFilter(item: EnrichedGraphNode, filter: GraphFilter): boolean {
  if (filter === "all") return true;
  if (filter === "running") {
    return item.displayStatus === "running" || item.displayStatus === "queued" || item.displayStatus === "pending_deps";
  }
  if (filter === "blocked") {
    return (
      item.isBlocked ||
      item.displayStatus === "blocked" ||
      item.displayStatus === "pending_gate" ||
      item.displayStatus === "awaiting_approval" ||
      item.displayStatus === "awaiting_question" ||
      item.displayStatus === "partial" ||
      item.displayStatus === "unknown" ||
      item.displayStatus === "failed" ||
      item.openQuestions.length > 0
    );
  }
  return item.isCompleted;
}

export function matchesGraphArchetypeFilter(item: EnrichedGraphNode, arch: RoleArchetype | "all"): boolean {
  if (arch === "all") return true;
  return item.archetype === arch;
}

/**
 * Enriches a Host `GraphDag` with live store projections (agents, assignments, reports, open questions)
 * and synthesizes the root coordinator node when a production Host DAG contains only assignment nodes.
 */
export function buildEnrichedGraph(dag: GraphDag, store: StoreGraphSlice): EnrichedGraph {
  const agentsById = new Map(store.agents.map((a) => [a.id, a]));
  const workspacesById = new Map(store.workspaces.map((w) => [w.id, w]));
  const assignmentsById = new Map((store.assignments ?? []).map((a) => [a.id, a]));
  const reports = store.reports ?? [];
  const reportsById = new Map(reports.map((r) => [r.id, r]));
  const openQuestionsAll = (store.crossQuestions ?? []).filter((q) => q.status === "open");

  const rawNodes: GraphNodeSummary[] = [...dag.nodes];
  const rawEdges: GraphEdge[] = [...dag.edges];
  const nodeIds = new Set(rawNodes.map((n) => n.id));

  // Real Host `graphDag` returns assignment nodes without the root Agent node.
  // Synthesize the root coordinator node & root `delegates` edges when live store has it.
  if (rawNodes.length > 0 && !rawNodes.some((n) => n.kind === "agent")) {
    const coordAsgns = (store.assignments ?? []).filter(
      (a) => a.coordinationId === dag.coordinationId || nodeIds.has(a.id),
    );
    const rootRef = coordAsgns[0]?.rootAgent;
    if (rootRef && !nodeIds.has(rootRef.agentId)) {
      const rootAgent = agentsById.get(rootRef.agentId);
      const rootWs = workspacesById.get(rootAgent?.workspaceId ?? rootRef.workspaceId);
      const rootNode: GraphNodeSummary = {
        id: rootRef.agentId,
        kind: "agent",
        assignmentId: null,
        agentId: rootRef.agentId,
        hostId: rootWs?.hostId ?? rootRef.hostId ?? store.hostId ?? "local",
        hostName: store.hostName ?? null,
        workspaceId: rootAgent?.workspaceId ?? rootRef.workspaceId,
        workspaceName: rootWs?.name ?? null,
        branch: rootWs?.branch ?? null,
        title: rootAgent?.title ?? "Coordinator",
        profile: rootAgent?.profile ?? "coordinator",
        archetype: rootAgent?.profile === "coordinator" || !rootAgent?.profile ? "planner" : null,
        executor: rootAgent?.executor ?? rawNodes[0]?.executor ?? "codex",
        depth: 0,
        scope: null,
        state: rootAgent?.state ?? "idle",
        attention: rootAgent?.attention ?? null,
        gate: null,
        latestReportStatus: null,
        latestReportSummary: null,
        elapsedMs: rootAgent ? Math.max(0, Date.now() - rootAgent.createdAt) : null,
        offline: false,
      };
      rawNodes.unshift(rootNode);
      nodeIds.add(rootNode.id);

      const existingEdgeKeys = new Set(rawEdges.map((e) => `${e.from}|${e.to}|${e.kind}`));
      for (const asgn of coordAsgns) {
        if (!nodeIds.has(asgn.id)) continue;
        const fromId =
          asgn.parentAssignmentId && nodeIds.has(asgn.parentAssignmentId)
            ? asgn.parentAssignmentId
            : nodeIds.has(asgn.fromAgent.agentId)
              ? asgn.fromAgent.agentId
              : rootNode.id;
        const key = `${fromId}|${asgn.id}|delegates`;
        if (fromId !== asgn.id && !existingEdgeKeys.has(key)) {
          rawEdges.push({ from: fromId, to: asgn.id, kind: "delegates" });
          existingEdgeKeys.add(key);
        }
      }
    }
  }

  // Adjacency maps
  const parentMap = new Map<string, string>();
  const childrenMap = new Map<string, string[]>();
  const depMap = new Map<string, string[]>();
  const dependentMap = new Map<string, string[]>();

  const dedupedRawEdges: GraphEdge[] = [];
  const edgeSeen = new Set<string>();
  for (const edge of rawEdges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to) || edge.from === edge.to) continue;
    const key = `${edge.from}|${edge.to}|${edge.kind}`;
    if (edgeSeen.has(key)) continue;
    edgeSeen.add(key);
    dedupedRawEdges.push(edge);

    if (edge.kind === "delegates") {
      if (!parentMap.has(edge.to)) parentMap.set(edge.to, edge.from);
      const list = childrenMap.get(edge.from);
      if (list) list.push(edge.to);
      else childrenMap.set(edge.from, [edge.to]);
    } else if (edge.kind === "depends_on") {
      const deps = depMap.get(edge.to);
      if (deps) deps.push(edge.from);
      else depMap.set(edge.to, [edge.from]);
      const dpts = dependentMap.get(edge.from);
      if (dpts) dpts.push(edge.to);
      else dependentMap.set(edge.from, [edge.to]);
    }
  }

  // Critical path pairs: only highlight true sequential critical path edges,
  // never unrelated bypass delegation edges whose endpoints happen to both lie on the critical path.
  const criticalSet = new Set(dag.criticalPathIds);
  const criticalPairs = new Set<string>();
  for (let i = 0; i < dag.criticalPathIds.length - 1; i++) {
    const a = dag.criticalPathIds[i];
    const b = dag.criticalPathIds[i + 1];
    if (a && b) criticalPairs.add(`${a}|${b}`);
  }
  const blockingSet = new Set(dag.blockingNodeIds);

  const enrichedNodes: EnrichedGraphNode[] = rawNodes.map((raw) => {
    const assignment = raw.assignmentId ? (assignmentsById.get(raw.assignmentId) ?? null) : null;
    const resolvedAgentId = assignment?.toAgent?.agentId ?? raw.agentId;
    const agent = resolvedAgentId ? (agentsById.get(resolvedAgentId) ?? null) : null;
    const ws = workspacesById.get(assignment?.targetWorkspaceId ?? raw.workspaceId);

    const linkedReport = assignment?.latestReportId ? reportsById.get(assignment.latestReportId) : undefined;
    const latestReport =
      linkedReport ??
      [...reports]
        .reverse()
        .find(
          (r) =>
            (raw.assignmentId && r.assignmentId === raw.assignmentId) ||
            (resolvedAgentId && r.agentId === resolvedAgentId),
        ) ??
      null;

    const openQuestions = openQuestionsAll.filter(
      (q) =>
        (raw.assignmentId && q.assignmentId === raw.assignmentId) ||
        (resolvedAgentId && q.fromAgent.agentId === resolvedAgentId),
    );

    const archetype = raw.archetype ?? assignment?.archetype ?? null;
    const routingSource = raw.routingSource ?? assignment?.routingSource ?? null;
    const routingReason = raw.routingReason ?? assignment?.routingReason ?? null;
    const heterogeneousWith = raw.heterogeneousWith ?? assignment?.heterogeneousWith ?? null;
    const degradedReason = raw.degradedReason ?? assignment?.degradedReason ?? null;

    const mergedNode: GraphNodeSummary = {
      ...raw,
      agentId: resolvedAgentId,
      workspaceName: raw.workspaceName ?? ws?.name ?? null,
      branch: raw.branch ?? ws?.branch ?? null,
      archetype,
      routingSource,
      routingReason,
      heterogeneousWith,
      degradedReason,
      latestReportStatus: latestReport?.status ?? raw.latestReportStatus,
      latestReportSummary: latestReport?.summary ?? raw.latestReportSummary,
    };

    const displayStatus = resolveNodeStatus(mergedNode, assignment, agent);
    const hasAttention =
      Boolean(mergedNode.attention) ||
      openQuestions.length > 0 ||
      displayStatus === "awaiting_approval" ||
      displayStatus === "awaiting_question" ||
      displayStatus === "pending_gate" ||
      displayStatus === "blocked";
    const tone = toneForGraphStatus(displayStatus, mergedNode.offline, hasAttention);
    const isCompleted = displayStatus === "completed";
    const isRunning = displayStatus === "running";
    const isRoot =
      (mergedNode.kind === "agent" && mergedNode.depth === 0) || (!parentMap.has(raw.id) && raw.depth === 0);
    const isBlocked =
      blockingSet.has(raw.id) ||
      displayStatus === "blocked" ||
      displayStatus === "pending_gate" ||
      displayStatus === "awaiting_approval" ||
      displayStatus === "awaiting_question" ||
      displayStatus === "failed" ||
      displayStatus === "unknown" ||
      openQuestions.length > 0;
    const isCritical = criticalSet.has(raw.id);

    const reason = assignment?.reason ?? null;
    let insightKind: NodeInsightKind | null = null;
    let insightText: string | null = null;
    if (mergedNode.offline) {
      insightKind = "offline";
      insightText = null; // Localized in component
    } else if (openQuestions[0]) {
      insightKind = "question";
      insightText = openQuestions[0].question;
    } else if (
      reason &&
      (displayStatus === "blocked" ||
        displayStatus === "pending_gate" ||
        displayStatus === "awaiting_approval" ||
        displayStatus === "awaiting_question" ||
        displayStatus === "failed" ||
        displayStatus === "unknown" ||
        displayStatus === "partial")
    ) {
      insightKind = "blocker";
      insightText = reason;
    } else if (mergedNode.latestReportSummary) {
      insightKind = "report";
      insightText = mergedNode.latestReportSummary;
    } else if (assignment?.context.objective) {
      insightKind = "objective";
      insightText = assignment.context.objective;
    } else if (isCritical) {
      insightKind = "critical";
      insightText = null;
    }

    const startedAt = assignment?.createdAt ?? agent?.createdAt ?? null;
    const settled =
      isCompleted || displayStatus === "failed" || displayStatus === "cancelled" || displayStatus === "interrupted";
    const endedAt = settled ? (assignment?.completedAt ?? assignment?.updatedAt ?? null) : null;

    const findings = latestReport?.findings ?? [];
    const severeFindingsCount = findings.filter((f) => f.severity === "blocker" || f.severity === "error").length;

    return {
      id: raw.id,
      node: mergedNode,
      archetype,
      routingSource,
      routingReason,
      heterogeneousWith,
      degradedReason,
      displayStatus,
      tone,
      isRoot,
      isRunning,
      isCompleted,
      isBlocked,
      isCritical,
      assignment,
      agent,
      latestReport,
      openQuestions,
      reason,
      insightKind,
      insightText,
      parentId: parentMap.get(raw.id) ?? null,
      childIds: childrenMap.get(raw.id) ?? [],
      dependencyIds: depMap.get(raw.id) ?? [],
      dependentIds: dependentMap.get(raw.id) ?? [],
      startedAt,
      endedAt,
      findingsCount: findings.length,
      severeFindingsCount,
      artifactsCount: latestReport?.artifacts.length ?? 0,
    };
  });

  const nodesById = new Map(enrichedNodes.map((n) => [n.id, n]));

  // Enrich edges with semantic flow states and exact critical-path membership
  const enrichedEdges: EnrichedGraphEdge[] = dedupedRawEdges.map((edge) => {
    const src = nodesById.get(edge.from);
    const dst = nodesById.get(edge.to);
    const pairKey = `${edge.from}|${edge.to}`;
    const isCritical = criticalPairs.has(pairKey);

    let flowState: EdgeFlowState = "idle";
    if (dst) {
      if (dst.displayStatus === "pending_deps" && src && !src.isCompleted) {
        flowState = "blocked";
      } else if (
        dst.displayStatus === "blocked" ||
        dst.displayStatus === "pending_gate" ||
        dst.displayStatus === "awaiting_approval" ||
        dst.displayStatus === "awaiting_question" ||
        dst.displayStatus === "failed"
      ) {
        flowState = "blocked";
      } else if (dst.isRunning && (edge.kind === "delegates" || !src || src.isCompleted)) {
        flowState = "active";
      } else if (dst.isCompleted && (!src || src.isCompleted || src.isRoot)) {
        flowState = "satisfied";
      } else if (edge.kind === "depends_on" && src?.isCompleted) {
        flowState = "satisfied";
      }
    }

    return {
      key: `${edge.from}->${edge.to}:${edge.kind}`,
      from: edge.from,
      to: edge.to,
      kind: edge.kind,
      isCritical,
      flowState,
    };
  });

  const rootNode = enrichedNodes.find((n) => n.isRoot) ?? enrichedNodes[0] ?? null;
  const taskNodes = enrichedNodes.filter((n) => !n.isRoot);
  const statBasis = taskNodes.length > 0 ? taskNodes : enrichedNodes;
  const counts: GraphSummaryCounts = {
    total: statBasis.length,
    done: statBasis.filter((n) => n.isCompleted).length,
    running: statBasis.filter((n) => n.isRunning).length,
    blocked: statBasis.filter((n) => n.isBlocked && n.displayStatus !== "failed").length,
    failed: statBasis.filter((n) => n.displayStatus === "failed").length,
    pending: statBasis.filter((n) => n.displayStatus === "pending_deps" || n.displayStatus === "queued").length,
  };

  return {
    coordinationId: dag.coordinationId,
    suiteName: dag.suiteName,
    orchestration: dag.orchestration,
    acceptanceGates: dag.acceptanceGates,
    nodes: enrichedNodes,
    nodesById,
    edges: enrichedEdges,
    rootId: rootNode?.id ?? null,
    criticalPathIds: dag.criticalPathIds,
    blockingNodeIds: enrichedNodes.filter((n) => n.isBlocked).map((n) => n.id),
    counts,
  };
}

/** Traces full upstream (ancestors & dependencies) and downstream (children & dependents) lineage for a node. */
export function computeNodeLineage(graph: EnrichedGraph, focusId: string | null): NodeLineage | null {
  if (!focusId || !graph.nodesById.has(focusId)) return null;

  const incomingByNode = new Map<string, EnrichedGraphEdge[]>();
  const outgoingByNode = new Map<string, EnrichedGraphEdge[]>();
  for (const edge of graph.edges) {
    const inc = incomingByNode.get(edge.to);
    if (inc) inc.push(edge);
    else incomingByNode.set(edge.to, [edge]);
    const out = outgoingByNode.get(edge.from);
    if (out) out.push(edge);
    else outgoingByNode.set(edge.from, [edge]);
  }

  const upstreamIds = new Set<string>();
  const downstreamIds = new Set<string>();
  const edgeKeys = new Set<string>();

  const upQueue = [focusId];
  const upVisited = new Set([focusId]);
  while (upQueue.length > 0) {
    const cur = upQueue.shift();
    if (cur === undefined) break;
    for (const edge of incomingByNode.get(cur) ?? []) {
      edgeKeys.add(edge.key);
      if (!upVisited.has(edge.from)) {
        upVisited.add(edge.from);
        upstreamIds.add(edge.from);
        upQueue.push(edge.from);
      }
    }
  }

  const downQueue = [focusId];
  const downVisited = new Set([focusId]);
  while (downQueue.length > 0) {
    const cur = downQueue.shift();
    if (cur === undefined) break;
    for (const edge of outgoingByNode.get(cur) ?? []) {
      edgeKeys.add(edge.key);
      if (!downVisited.has(edge.to)) {
        downVisited.add(edge.to);
        downstreamIds.add(edge.to);
        downQueue.push(edge.to);
      }
    }
  }

  const nodeIds = new Set<string>([focusId, ...upstreamIds, ...downstreamIds]);
  return { nodeIds, upstreamIds, downstreamIds, edgeKeys };
}

/** Evaluates a cubic Bézier curve at parameter t in [0, 1]. */
function evalCubic(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const mt = 1 - t;
  return mt * mt * mt * p0 + 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t * p3;
}

/**
 * Computes a clean layered Sugiyama-inspired layout with barycenter crossing minimization,
 * fanned connection ports, and obstacle-avoiding organic cubic Bézier edge routing.
 */
export function layoutDelegationGraph(
  graph: EnrichedGraph,
  orientation: GraphOrientation,
  options: { compact?: boolean; hideRedundantDelegations?: boolean } = {},
): DelegationGraphLayout {
  const isLR = orientation === "lr";
  const { cardW, cardH, layerGap, siblingGap, padX, padTop, padBottom } =
    CARD_LAYOUTS[options.compact ? "compact" : orientation];

  if (graph.nodes.length === 0) {
    return {
      orientation,
      cardW,
      cardH,
      width: padX * 2 + cardW,
      height: padTop + padBottom + cardH,
      nodes: [],
      nodesById: new Map(),
      edges: [],
      waves: [],
    };
  }

  // 1. Longest-path topological layer assignment (cycle-safe bounded relaxation).
  const rawLayer = new Map<string, number>();
  for (const item of graph.nodes) {
    rawLayer.set(item.id, item.isRoot ? 0 : Math.max(0, item.node.depth));
  }
  const maxPasses = Math.max(1, graph.nodes.length);
  for (let pass = 0; pass < maxPasses; pass++) {
    let changed = false;
    for (const edge of graph.edges) {
      const fromL = rawLayer.get(edge.from) ?? 0;
      const toL = rawLayer.get(edge.to) ?? 0;
      if (toL <= fromL) {
        const nextL = Math.min(fromL + 1, graph.nodes.length + 2);
        if (nextL !== toL) {
          rawLayer.set(edge.to, nextL);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Compact layer indices into contiguous 0..L-1
  const distinctLayers = [...new Set(rawLayer.values())].sort((a, b) => a - b);
  const compactIdx = new Map(distinctLayers.map((l, idx) => [l, idx]));
  const layerOf = new Map<string, number>();
  const byLayer = new Map<number, EnrichedGraphNode[]>();
  const origIndex = new Map(graph.nodes.map((n, idx) => [n.id, idx]));

  for (const item of graph.nodes) {
    const l = compactIdx.get(rawLayer.get(item.id) ?? 0) ?? 0;
    layerOf.set(item.id, l);
    const list = byLayer.get(l);
    if (list) list.push(item);
    else byLayer.set(l, [item]);
  }

  const numLayers = distinctLayers.length;

  // Build weighted neighbor maps for barycenter ordering (`depends_on` weighted higher so chains align cleanly)
  const inNeighbors = new Map<string, { id: string; weight: number }[]>();
  const outNeighbors = new Map<string, { id: string; weight: number }[]>();
  for (const edge of graph.edges) {
    const weight = edge.kind === "depends_on" ? 3 : 1;
    const inc = inNeighbors.get(edge.to);
    if (inc) inc.push({ id: edge.from, weight });
    else inNeighbors.set(edge.to, [{ id: edge.from, weight }]);
    const out = outNeighbors.get(edge.from);
    if (out) out.push({ id: edge.to, weight });
    else outNeighbors.set(edge.from, [{ id: edge.to, weight }]);
  }

  // 2. Barycenter crossing minimization (forward + backward passes)
  const orderInLayer = new Map<string, number>();
  const refreshOrder = () => {
    for (let l = 0; l < numLayers; l++) {
      const list = byLayer.get(l) ?? [];
      list.forEach((n, idx) => {
        orderInLayer.set(n.id, idx);
      });
    }
  };
  refreshOrder();

  const barycenter = (neighbors: { id: string; weight: number }[] | undefined, fallback: number): number => {
    if (!neighbors || neighbors.length === 0) return fallback;
    let sum = 0;
    let wSum = 0;
    for (const nb of neighbors) {
      const pos = orderInLayer.get(nb.id);
      if (pos !== undefined) {
        sum += pos * nb.weight;
        wSum += nb.weight;
      }
    }
    return wSum > 0 ? sum / wSum : fallback;
  };

  for (let iter = 0; iter < 2; iter++) {
    // Forward pass
    for (let l = 1; l < numLayers; l++) {
      const list = byLayer.get(l);
      if (!list || list.length <= 1) continue;
      list.sort((a, b) => {
        const ba = barycenter(inNeighbors.get(a.id), orderInLayer.get(a.id) ?? 0);
        const bb = barycenter(inNeighbors.get(b.id), orderInLayer.get(b.id) ?? 0);
        if (Math.abs(ba - bb) > 0.01) return ba - bb;
        // Keep critical path or nodes with downstream chains grouped smoothly at bottom/center
        const da = (outNeighbors.get(a.id)?.length ?? 0) > 0 ? 1 : 0;
        const db = (outNeighbors.get(b.id)?.length ?? 0) > 0 ? 1 : 0;
        if (da !== db) return da - db;
        return (origIndex.get(a.id) ?? 0) - (origIndex.get(b.id) ?? 0);
      });
      refreshOrder();
    }
    // Backward pass
    for (let l = numLayers - 2; l >= 0; l--) {
      const list = byLayer.get(l);
      if (!list || list.length <= 1) continue;
      list.sort((a, b) => {
        const ba = barycenter(outNeighbors.get(a.id), orderInLayer.get(a.id) ?? 0);
        const bb = barycenter(outNeighbors.get(b.id), orderInLayer.get(b.id) ?? 0);
        if (Math.abs(ba - bb) > 0.01) return ba - bb;
        return (origIndex.get(a.id) ?? 0) - (origIndex.get(b.id) ?? 0);
      });
      refreshOrder();
    }
  }

  // 3. Coordinate assignment with dependency-river alignment
  const crossExtent = (count: number, size: number) => count * size + Math.max(0, count - 1) * siblingGap;
  let maxCrossCount = 1;
  for (let l = 0; l < numLayers; l++) {
    maxCrossCount = Math.max(maxCrossCount, (byLayer.get(l) ?? []).length);
  }

  const cardPrimary = isLR ? cardW : cardH;
  const cardCross = isLR ? cardH : cardW;
  const padCrossStart = isLR ? padTop : padX;
  const padCrossEnd = isLR ? padBottom : padX;
  const padPrimaryStart = isLR ? padX : padTop;
  const padPrimaryEnd = isLR ? padX : padBottom;

  const totalCrossSpan = crossExtent(maxCrossCount, cardCross);
  const nodeCrossCenter = new Map<string, number>();

  // Assign cross-axis positions layer by layer, softly pulling chains toward their primary predecessor
  // while keeping sibling spacing strict and bounding within the cross span.
  for (let l = 0; l < numLayers; l++) {
    const list = byLayer.get(l) ?? [];
    if (list.length === 0) continue;

    const colSpan = crossExtent(list.length, cardCross);
    const defaultStart = padCrossStart + Math.round((totalCrossSpan - colSpan) / 2);

    // Compute desired centers from immediate prior-layer predecessors
    const desired: number[] = list.map((item, idx) => {
      const defaultCenter = defaultStart + idx * (cardCross + siblingGap) + cardCross / 2;
      if (l === 0) return defaultCenter;
      const preds = (inNeighbors.get(item.id) ?? []).filter((nb) => {
        const nbLayer = layerOf.get(nb.id);
        return nbLayer !== undefined && nbLayer < l;
      });
      // Prefer immediate `depends_on` predecessor so dependency rivers flow straight!
      const depPreds = preds.filter((p) => p.weight >= 3);
      const chosen = depPreds.length > 0 ? depPreds : preds;
      if (chosen.length === 0) return defaultCenter;
      let sum = 0;
      let w = 0;
      for (const p of chosen) {
        const c = nodeCrossCenter.get(p.id);
        if (c !== undefined) {
          sum += c * p.weight;
          w += p.weight;
        }
      }
      return w > 0 ? sum / w : defaultCenter;
    });

    // Resolve overlaps strictly top-down (min gap = cardCross + siblingGap)
    const minStep = cardCross + siblingGap;
    const minCenter = padCrossStart + cardCross / 2;
    const placed = [...desired];
    for (let i = 0; i < placed.length; i++) {
      const cur = placed[i];
      if (cur === undefined) continue;
      if (i === 0) {
        placed[i] = Math.max(minCenter, cur);
      } else {
        const prev = placed[i - 1];
        if (prev !== undefined) {
          placed[i] = Math.max(cur, prev + minStep);
        }
      }
    }
    // Pull back gently if last item exceeded totalCrossSpan
    const maxCenter = padCrossStart + totalCrossSpan - cardCross / 2;
    const overflow = (placed[placed.length - 1] ?? maxCenter) - maxCenter;
    if (overflow > 0) {
      for (let i = placed.length - 1; i >= 0; i--) {
        const cur = placed[i];
        if (cur === undefined) continue;
        let nextVal = Math.max(minCenter, cur - overflow);
        if (i < placed.length - 1) {
          const nextPlaced = placed[i + 1];
          if (nextPlaced !== undefined && nextVal > nextPlaced - minStep) {
            nextVal = nextPlaced - minStep;
          }
        }
        placed[i] = nextVal;
      }
    }

    list.forEach((item, idx) => {
      const center = placed[idx];
      if (center !== undefined) {
        nodeCrossCenter.set(item.id, Math.round(center));
      }
    });
  }

  // Track which nodes have incoming/outgoing connections for port dot rendering
  const hasIncoming = new Set(graph.edges.map((e) => e.to));
  const hasOutgoing = new Set(graph.edges.map((e) => e.from));

  const positioned: PositionedGraphNode[] = [];
  const posById = new Map<string, PositionedGraphNode>();

  for (let l = 0; l < numLayers; l++) {
    const list = byLayer.get(l) ?? [];
    const primaryPos = padPrimaryStart + l * (cardPrimary + layerGap);
    list.forEach((item, order) => {
      const center = nodeCrossCenter.get(item.id) ?? padCrossStart + cardCross / 2;
      const crossPos = Math.round(center - cardCross / 2);
      const node: PositionedGraphNode = {
        item,
        layer: l,
        order,
        x: isLR ? primaryPos : crossPos,
        y: isLR ? crossPos : primaryPos,
        w: cardW,
        h: cardH,
        hasInPort: hasIncoming.has(item.id),
        hasOutPort: hasOutgoing.has(item.id),
      };
      positioned.push(node);
      posById.set(item.id, node);
    });
  }

  // 4. Route edges with fanned ports & obstacle-avoiding skip-layer detour arcs
  // Hidden delegation arcs still contribute to ranks and lineage, but must not
  // reserve outer lanes or spread ports apart when fitting the visible diagram.
  const visibleEdges = options.hideRedundantDelegations
    ? graph.edges.filter((edge) => {
        const from = posById.get(edge.from);
        const to = posById.get(edge.to);
        return !(edge.kind === "delegates" && from && to && to.layer - from.layer > 1 && to.item.dependencyIds.length);
      })
    : graph.edges;
  // Group outgoing/incoming edges per node to compute graceful fan-out port offsets
  const outByFrom = new Map<string, EnrichedGraphEdge[]>();
  const inByTo = new Map<string, EnrichedGraphEdge[]>();
  for (const edge of visibleEdges) {
    if (!posById.has(edge.from) || !posById.has(edge.to)) continue;
    const o = outByFrom.get(edge.from);
    if (o) o.push(edge);
    else outByFrom.set(edge.from, [edge]);
    const i = inByTo.get(edge.to);
    if (i) i.push(edge);
    else inByTo.set(edge.to, [edge]);
  }

  // Sort ports by counterpart cross-axis center so lines leave/arrive without twisting at the port!
  for (const list of outByFrom.values()) {
    list.sort((a, b) => {
      const pa = posById.get(a.to);
      const pb = posById.get(b.to);
      if (!pa || !pb) return 0;
      return isLR ? pa.y - pb.y : pa.x - pb.x;
    });
  }
  for (const list of inByTo.values()) {
    list.sort((a, b) => {
      const pa = posById.get(a.from);
      const pb = posById.get(b.from);
      if (!pa || !pb) return 0;
      return isLR ? pa.y - pb.y : pa.x - pb.x;
    });
  }

  const portOffset = (index: number, count: number, maxSpread: number): number => {
    if (count <= 1) return 0;
    const step = Math.min(12, (maxSpread * 2) / Math.max(1, count - 1));
    return (index - (count - 1) / 2) * step;
  };

  // Precompute cross-axis bounds across intermediate layers for clean skip-layer routing
  let skipTopLanes = 0;
  let skipBottomLanes = 0;
  let minCrossEdge = Infinity;
  let maxCrossEdge = -Infinity;
  for (const p of positioned) {
    minCrossEdge = Math.min(minCrossEdge, isLR ? p.y : p.x);
    maxCrossEdge = Math.max(maxCrossEdge, isLR ? p.y + p.h : p.x + p.w);
  }
  if (!Number.isFinite(minCrossEdge)) {
    minCrossEdge = padCrossStart;
    maxCrossEdge = padCrossStart + cardCross;
  }

  const routedEdges: RoutedGraphEdge[] = [];
  let extraTop = 0;
  let extraBottom = 0;

  for (const edge of visibleEdges) {
    const fromPos = posById.get(edge.from);
    const toPos = posById.get(edge.to);
    if (!fromPos || !toPos) continue;

    const outList = outByFrom.get(edge.from) ?? [edge];
    const inList = inByTo.get(edge.to) ?? [edge];
    const outIdx = Math.max(0, outList.indexOf(edge));
    const inIdx = Math.max(0, inList.indexOf(edge));

    const spread = isLR ? 18 : 26;
    const outOff = portOffset(outIdx, outList.length, spread);
    const inOff = portOffset(inIdx, inList.length, spread);

    const x1 = isLR ? fromPos.x + fromPos.w : fromPos.x + fromPos.w / 2 + outOff;
    const y1 = isLR ? fromPos.y + fromPos.h / 2 + outOff : fromPos.y + fromPos.h;
    const x2 = isLR ? toPos.x : toPos.x + toPos.w / 2 + inOff;
    const y2 = isLR ? toPos.y + toPos.h / 2 + inOff : toPos.y;

    const laneSpan = Math.abs(toPos.layer - fromPos.layer);
    const isSkipLayer = laneSpan >= 2;

    if (!isSkipLayer) {
      // Smooth organic cubic Bézier S-curve between adjacent waves
      if (isLR) {
        const dx = Math.max(40, Math.abs(x2 - x1) * 0.52);
        const cx1 = x1 + dx;
        const cy1 = y1;
        const cx2 = x2 - dx;
        const cy2 = y2;
        const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
        routedEdges.push({
          edge,
          d,
          x1,
          y1,
          x2,
          y2,
          labelX: evalCubic(x1, cx1, cx2, x2, 0.5),
          labelY: evalCubic(y1, cy1, cy2, y2, 0.5),
          isSkipLayer: false,
          laneSpan,
        });
      } else {
        const dy = Math.max(36, Math.abs(y2 - y1) * 0.52);
        const cx1 = x1;
        const cy1 = y1 + dy;
        const cx2 = x2;
        const cy2 = y2 - dy;
        const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
        routedEdges.push({
          edge,
          d,
          x1,
          y1,
          x2,
          y2,
          labelX: evalCubic(x1, cx1, cx2, x2, 0.5),
          labelY: evalCubic(y1, cy1, cy2, y2, 0.5),
          isSkipLayer: false,
          laneSpan,
        });
      }
      continue;
    }

    // Skip-layer edge (spans >= 2 layers): check intermediate layer cards and route smoothly around!
    const minL = Math.min(fromPos.layer, toPos.layer);
    const maxL = Math.max(fromPos.layer, toPos.layer);
    const midCards = positioned.filter((p) => p.layer > minL && p.layer < maxL);

    const midCrossMin = midCards.reduce((acc, p) => Math.min(acc, isLR ? p.y : p.x), minCrossEdge);
    const midCrossMax = midCards.reduce((acc, p) => Math.max(acc, isLR ? p.y + p.h : p.x + p.w), maxCrossEdge);

    // Choose upper/left or lower/right outer canopy lane by shorter travel distance from endpoints
    const endMidCross = isLR ? (y1 + y2) / 2 : (x1 + x2) / 2;
    const distTop = Math.abs(endMidCross - (midCrossMin - 24));
    const distBottom = Math.abs(endMidCross - (midCrossMax + 24));
    const goBottom = distBottom <= distTop;

    const laneGapPx = 20;
    const laneIdx = goBottom ? skipBottomLanes++ : skipTopLanes++;
    const railCross = goBottom ? midCrossMax + 34 + laneIdx * laneGapPx : midCrossMin - 34 - laneIdx * laneGapPx;

    if (goBottom) {
      extraBottom = Math.max(extraBottom, railCross - maxCrossEdge + 26);
    } else {
      extraTop = Math.max(extraTop, minCrossEdge - railCross + 26);
    }

    // Compensate cubic Bézier midpoint pullback (`0.25 * endMid + 0.75 * cp = railCross`)
    // so the curve apex passes cleanly at `railCross` with generous clearance around intermediate cards.
    const cpCross = Math.round(railCross + (railCross - endMidCross) / 3);

    if (isLR) {
      const spanX = x2 - x1;
      const cx1 = x1 + Math.max(60, spanX * 0.28);
      const cy1 = cpCross;
      const cx2 = x2 - Math.max(60, spanX * 0.28);
      const cy2 = cpCross;
      const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
      routedEdges.push({
        edge,
        d,
        x1,
        y1,
        x2,
        y2,
        labelX: evalCubic(x1, cx1, cx2, x2, 0.5),
        labelY: evalCubic(y1, cy1, cy2, y2, 0.5),
        isSkipLayer: true,
        laneSpan,
      });
    } else {
      const spanY = y2 - y1;
      const cx1 = cpCross;
      const cy1 = y1 + Math.max(54, spanY * 0.28);
      const cx2 = cpCross;
      const cy2 = y2 - Math.max(54, spanY * 0.28);
      const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
      routedEdges.push({
        edge,
        d,
        x1,
        y1,
        x2,
        y2,
        labelX: evalCubic(x1, cx1, cx2, x2, 0.5),
        labelY: evalCubic(y1, cy1, cy2, y2, 0.5),
        isSkipLayer: true,
        laneSpan,
      });
    }
  }

  // Shift coordinates cleanly if any upper/left skip-layer arc dipped above the top/left padding
  const shiftCross = extraTop > 0 ? Math.max(0, Math.ceil(extraTop - (padCrossStart - 28))) : 0;
  if (shiftCross > 0) {
    for (const p of positioned) {
      if (isLR) p.y += shiftCross;
      else p.x += shiftCross;
    }
    // Re-offset routed edge coordinates cleanly
    for (const re of routedEdges) {
      if (isLR) {
        re.y1 += shiftCross;
        re.y2 += shiftCross;
        re.labelY += shiftCross;
        re.d = offsetSvgPathY(re.d, shiftCross);
      } else {
        re.x1 += shiftCross;
        re.x2 += shiftCross;
        re.labelX += shiftCross;
        re.d = offsetSvgPathX(re.d, shiftCross);
      }
    }
  }

  // Compute exact canvas bounds & wave bands
  let maxX = 0;
  let maxY = 0;
  for (const p of positioned) {
    maxX = Math.max(maxX, p.x + p.w);
    maxY = Math.max(maxY, p.y + p.h);
  }
  const width = Math.max(padX * 2 + cardW, maxX + (isLR ? padPrimaryEnd : padCrossEnd + extraBottom));
  const height = Math.max(padTop + padBottom + cardH, maxY + (isLR ? padCrossEnd + extraBottom : padPrimaryEnd));

  const waves: GraphWaveBand[] = [];
  for (let l = 0; l < numLayers; l++) {
    const members = positioned.filter((p) => p.layer === l);
    const first = members[0];
    if (!first) continue;
    if (isLR) {
      waves.push({
        layer: l,
        x: first.x,
        y: 18,
        w: cardW,
        h: height - 36,
        count: members.length,
        isRootWave: l === 0 && members.every((m) => m.item.isRoot),
      });
    } else {
      waves.push({
        layer: l,
        x: 18,
        y: first.y,
        w: width - 36,
        h: cardH,
        count: members.length,
        isRootWave: l === 0 && members.every((m) => m.item.isRoot),
      });
    }
  }

  return {
    orientation,
    cardW,
    cardH,
    width,
    height,
    nodes: positioned,
    nodesById: posById,
    edges: routedEdges,
    waves,
  };
}

function offsetSvgPathY(d: string, dy: number): string {
  // Matches `M x y C cx1 cy1, cx2 cy2, x2 y2`
  return d.replace(
    /^M ([\d.-]+) ([\d.-]+) C ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+)$/,
    (_m, x1, y1, cx1, cy1, cx2, cy2, x2, y2) =>
      `M ${x1} ${Number(y1) + dy} C ${cx1} ${Number(cy1) + dy}, ${cx2} ${Number(cy2) + dy}, ${x2} ${Number(y2) + dy}`,
  );
}

function offsetSvgPathX(d: string, dx: number): string {
  return d.replace(
    /^M ([\d.-]+) ([\d.-]+) C ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+), ([\d.-]+) ([\d.-]+)$/,
    (_m, x1, y1, cx1, cy1, cx2, cy2, x2, y2) =>
      `M ${Number(x1) + dx} ${y1} C ${Number(cx1) + dx} ${cy1}, ${Number(cx2) + dx} ${cy2}, ${Number(x2) + dx} ${y2}`,
  );
}

/** Computes a clean DFS hierarchical tree order with vertical tree guide flags for Task List view. */
export function buildHierarchicalListOrder(
  graph: EnrichedGraph,
  visibleIds?: ReadonlySet<string>,
): HierarchicalListItem[] {
  const included = visibleIds ? graph.nodes.filter((n) => visibleIds.has(n.id)) : graph.nodes;
  const includedSet = new Set(included.map((n) => n.id));
  const visited = new Set<string>();
  const out: HierarchicalListItem[] = [];

  const roots = included.filter((n) => !n.parentId || !includedSet.has(n.parentId));
  const visit = (item: EnrichedGraphNode, depth: number, guides: boolean[], isLast: boolean) => {
    if (visited.has(item.id)) return;
    visited.add(item.id);
    out.push({
      item,
      visualDepth: Math.min(depth, 4),
      continuingGuides: guides,
      isLastChild: isLast,
    });
    const children = item.childIds
      .map((id) => graph.nodesById.get(id))
      .filter((c): c is EnrichedGraphNode => Boolean(c && includedSet.has(c.id) && !visited.has(c.id)));
    children.forEach((child, idx) => {
      const childIsLast = idx === children.length - 1;
      visit(child, depth + 1, [...guides, !childIsLast], childIsLast);
    });
  };

  roots.forEach((root, idx) => {
    visit(root, 0, [], idx === roots.length - 1);
  });

  // Append any disconnected or cyclic stragglers cleanly
  for (const item of included) {
    if (!visited.has(item.id)) {
      visit(item, 0, [], true);
    }
  }

  return out;
}

/** Computes optimal pan/zoom transform to frame the full layout inside the visible viewport area. */
export function computeFitTransform(
  layout: Pick<DelegationGraphLayout, "width" | "height">,
  viewportW: number,
  viewportH: number,
  insets: { left?: number; right?: number; top?: number; bottom?: number } = {},
): FitCameraResult {
  const padL = insets.left ?? 20;
  const padR = insets.right ?? 20;
  const padT = insets.top ?? 20;
  const padB = insets.bottom ?? 20;
  const availW = Math.max(120, viewportW - padL - padR);
  const availH = Math.max(120, viewportH - padT - padB);
  const scaleX = availW / Math.max(1, layout.width);
  const scaleY = availH / Math.max(1, layout.height);
  const rawScale = Math.min(scaleX, scaleY, 1.04);
  const scale = Math.max(0.45, Math.min(1.04, Math.round(rawScale * 100) / 100));
  const x = Math.round(padL + (availW - layout.width * scale) / 2);
  const y = Math.round(padT + (availH - layout.height * scale) / 2);
  return { scale, x, y };
}
