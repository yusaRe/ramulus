// Interactive standalone Orchestration / Delegation Graph (`graph:<coordinationId>`):
// Living organic topology canvas with Sugiyama-inspired layered layout, obstacle-avoiding
// Bézier curves, animated signal flow, causal lineage spotlight, Tier-4 frosted glass HUDs,
// interactive minimap, rich contextual Node Inspector, and hierarchical Task List fallback.
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./graph-view.css";
import "./orchestration-cards.css";
import {
  type CompanionDelegation,
  type CompanionMatter,
  type CompanionSummary,
  type CompanionWorkerSession,
  DEFAULT_COMPANION_APPEARANCE,
  type ExecutorId,
  type GraphDag,
  type GraphEdge,
  type GraphNodeSummary,
  type RoleArchetype,
  unscopeIdentifier,
} from "@ramulus/core";
import {
  type CSSProperties,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { CompanionAvatar } from "../companion/CompanionAvatar.tsx";
import { openCompanionViewTab } from "../companion/keys.ts";
import { rawCompanionId } from "../companion/use-companion.ts";
import { formatUserError } from "../errors.ts";
import { runCommand, useEnsureDeferredSnapshot, useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { BrandEmblem, ExecLogo, Icon } from "../icons.tsx";
import { confirmLaunchFullAccess, permissionHostKey } from "../model/host-permission-settings.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { usePrefersReducedMotion } from "../model/use-resolved-theme.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { getInputModality } from "../shell/environment.ts";
import { isShellResizing } from "../shell/resize-phase.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useViewportZoomPan, type ViewportTransform } from "../ui/use-viewport-zoom-pan.ts";
import { archetypeIcon, ROLE_ARCHETYPES } from "./DraftOrchPickers.tsx";
import { GraphEdgePulse } from "./GraphEdgePulse.tsx";
import {
  type AddGraphNodeInput,
  canBeDependencySource,
  computeValidConnectTargets,
  GraphAddNodeForm,
  isEditableUnlaunchedNode,
  type UpdateGraphNodeInput,
} from "./GraphEditorControls.tsx";
import {
  GraphElapsed,
  type GraphInspectorActions,
  GraphInspectorBody,
  GraphInspectorPanel,
  GraphNodeActions,
  graphStatusLabel,
} from "./GraphInspector.tsx";
import { agentKey, diffKey, wtDiffKey } from "./keys.ts";
import {
  buildEnrichedGraph,
  buildHierarchicalListOrder,
  computeFitTransform,
  computeNodeLineage,
  type DelegationGraphLayout,
  type EnrichedGraph,
  type EnrichedGraphNode,
  type GraphFilter,
  type GraphOrientation,
  layoutDelegationGraph,
  matchesGraphArchetypeFilter,
  matchesGraphFilter,
  type RoutedGraphEdge,
} from "./model/delegation-graph.ts";
import { openWorkspaceFile, openWorkspaceFileLink } from "./model/file-navigation.ts";
import { usePageHidden, useWindowInactive } from "./use-now.ts";

const MIN_SCALE = 0.42;
const MAX_SCALE = 2.2;
const FLOATING_INSPECTOR_MIN_W = 860;
const AUTO_TB_MAX_W = 760;
const PHONE_MIN_INITIAL_SCALE = 0.86;
const CONNECT_SNAP_MARGIN = 28;
const CONNECT_DRAG_THRESHOLD = 6;

function needsInspectorDetails(item: EnrichedGraphNode): boolean {
  return (
    item.openQuestions.length > 0 ||
    item.displayStatus === "awaiting_approval" ||
    item.displayStatus === "awaiting_question" ||
    item.displayStatus === "failed"
  );
}

interface ConnectDragState {
  pointerId: number;
  sourceNodeId: string;
  sourceAsgnId: string;
  downClientX: number;
  downClientY: number;
  moved: boolean;
  startX: number;
  startY: number;
  curX: number;
  curY: number;
  validTargetIds: Set<string>;
  hoverTargetId: string | null;
}

interface TapConnectState {
  sourceNodeId: string;
  sourceAsgnId: string;
  validTargetIds: Set<string>;
}

function buildRubberBandPath(x1: number, y1: number, x2: number, y2: number, orient: GraphOrientation): string {
  if (orient === "lr") {
    const dx = Math.max(44, Math.abs(x2 - x1) * 0.48);
    return `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;
  }
  const dy = Math.max(40, Math.abs(y2 - y1) * 0.48);
  return `M ${x1} ${y1} C ${x1} ${y1 + dy}, ${x2} ${y2 - dy}, ${x2} ${y2}`;
}

function buildTreeGuideColumns(
  visualDepth: number,
  continuingGuides: readonly boolean[],
): Array<{ depth: number; isOwnBranch: boolean; continues: boolean }> {
  const cols: Array<{ depth: number; isOwnBranch: boolean; continues: boolean }> = [];
  for (let d = 0; d < visualDepth; d++) {
    cols.push({
      depth: d + 1,
      isOwnBranch: d === visualDepth - 1,
      continues: d < continuingGuides.length ? Boolean(continuingGuides[d]) : false,
    });
  }
  return cols;
}

interface MinimapProps {
  layout: DelegationGraphLayout;
  transform: { scale: number; x: number; y: number };
  viewportW: number;
  viewportH: number;
  selectedId: string | null;
  onPanTo: (worldX: number, worldY: number) => void;
}

function GraphMinimap({ layout, transform, viewportW, viewportH, selectedId, onPanTo }: MinimapProps) {
  const mapW = 164;
  const mapH = 104;
  const pad = 8;
  const draggingRef = useRef(false);

  const scale = Math.min((mapW - pad * 2) / Math.max(1, layout.width), (mapH - pad * 2) / Math.max(1, layout.height));
  const offX = (mapW - layout.width * scale) / 2;
  const offY = (mapH - layout.height * scale) / 2;

  const vpWorldX = -transform.x / Math.max(0.01, transform.scale);
  const vpWorldY = -transform.y / Math.max(0.01, transform.scale);
  const vpWorldW = viewportW / Math.max(0.01, transform.scale);
  const vpWorldH = viewportH / Math.max(0.01, transform.scale);

  const rectX = Math.max(2, Math.min(mapW - 14, offX + vpWorldX * scale));
  const rectY = Math.max(2, Math.min(mapH - 14, offY + vpWorldY * scale));
  const rectW = Math.max(12, Math.min(mapW - 4, vpWorldW * scale));
  const rectH = Math.max(12, Math.min(mapH - 4, vpWorldH * scale));

  const panFromPointer = (e: RPointerEvent<SVGSVGElement>) => {
    const bounds = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - bounds.left;
    const my = e.clientY - bounds.top;
    const worldX = (mx - offX) / Math.max(0.001, scale);
    const worldY = (my - offY) / Math.max(0.001, scale);
    onPanTo(worldX, worldY);
  };

  return (
    <div className="graph-minimap" aria-hidden="true">
      <svg
        width={mapW}
        height={mapH}
        data-gesture-lock="all"
        viewBox={`0 0 ${mapW} ${mapH}`}
        aria-hidden="true"
        onPointerDown={(e) => {
          e.stopPropagation();
          draggingRef.current = true;
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // ignore synthetic capture failures
          }
          panFromPointer(e);
        }}
        onPointerMove={(e) => {
          if (!draggingRef.current) return;
          e.stopPropagation();
          panFromPointer(e);
        }}
        onPointerUp={(e) => {
          draggingRef.current = false;
          e.stopPropagation();
        }}
        onPointerCancel={() => {
          draggingRef.current = false;
        }}
      >
        <g transform={`translate(${offX}, ${offY}) scale(${scale})`}>
          {layout.edges.map((re) => (
            <path
              key={re.edge.key}
              d={re.d}
              className={`graph-mm-edge${re.edge.isCritical ? " is-crit" : ""}`}
              strokeWidth={Math.max(1.2 / Math.max(0.05, scale), 8)}
            />
          ))}
          {layout.nodes.map((p) => (
            <rect
              key={p.item.id}
              x={p.x}
              y={p.y}
              width={p.w}
              height={p.h}
              rx={26}
              className={`graph-mm-node is-${p.item.tone}${selectedId === p.item.id ? " is-selected" : ""}`}
            />
          ))}
        </g>
        {viewportW > 0 && viewportH > 0 ? (
          <rect x={rectX} y={rectY} width={rectW} height={rectH} rx={5} className="graph-mm-viewport" />
        ) : null}
      </svg>
    </div>
  );
}

const EMPTY_COMPANIONS: readonly CompanionSummary[] = [];

type CompanionNodeKind = "matter" | "worker" | "delegation";

interface GraphCompanionNodeMeta {
  kind: CompanionNodeKind;
  companion: CompanionSummary | null;
  matter: CompanionMatter | null;
  worker: CompanionWorkerSession | null;
  delegation: CompanionDelegation | null;
}

function companionProfileLabelKey(
  kind: CompanionNodeKind,
): "graph.companion.matter" | "graph.companion.worker" | "graph.companion.delegation" {
  switch (kind) {
    case "matter":
      return "graph.companion.matter";
    case "worker":
      return "graph.companion.worker";
    case "delegation":
      return "graph.companion.delegation";
  }
}

function GraphFilterPopoverContent({
  initialFilter,
  initialArchFilter,
  initialHostFilter,
  presentArchetypes,
  presentHosts,
  degradedPeers,
  acceptanceGates,
  onFilterChange,
  onArchFilterChange,
  onHostFilterChange,
  onResetAll,
  onReconnectPeer,
  close,
}: {
  initialFilter: GraphFilter;
  initialArchFilter: RoleArchetype | "all";
  initialHostFilter: string;
  presentArchetypes: readonly RoleArchetype[];
  presentHosts: ReadonlyArray<{ id: string; name: string; degraded: boolean }>;
  degradedPeers: ReadonlyArray<{ id: string; name: string; degraded: boolean }>;
  acceptanceGates?: GraphDag["acceptanceGates"] | undefined;
  onFilterChange: (next: GraphFilter) => void;
  onArchFilterChange: (next: RoleArchetype | "all") => void;
  onHostFilterChange: (next: string) => void;
  onResetAll: () => void;
  onReconnectPeer: (hostId: string) => Promise<void>;
  close: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState<GraphFilter>(initialFilter);
  const [archFilter, setArchFilter] = useState<RoleArchetype | "all">(initialArchFilter);
  const [hostFilter, setHostFilter] = useState<string>(initialHostFilter);
  const [reconnectingPeerId, setReconnectingPeerId] = useState<string | null>(null);
  const activeCount = (filter !== "all" ? 1 : 0) + (archFilter !== "all" ? 1 : 0) + (hostFilter !== "all" ? 1 : 0);

  return (
    <section className="graph-pop-body" aria-label={t("dest.filter")}>
      <div className="graph-pop-sec">
        <div className="graph-pop-chips">
          {(["all", "running", "blocked", "done"] as const).map((f) => (
            <button
              key={f}
              type="button"
              className={`graph-filter-pill${filter === f ? " is-active" : ""}`}
              aria-pressed={filter === f}
              onClick={() => {
                setFilter(f);
                onFilterChange(f);
              }}
            >
              {t(`graph.filter.${f}` as "graph.filter.all")}
            </button>
          ))}
        </div>
      </div>

      {presentArchetypes.length > 1 ? (
        <div className="graph-pop-sec">
          <span className="graph-pop-k">{t("graph.filter.arch.all")}</span>
          <div className="graph-pop-chips">
            <button
              type="button"
              className={`graph-filter-pill${archFilter === "all" ? " is-active" : ""}`}
              aria-pressed={archFilter === "all"}
              onClick={() => {
                setArchFilter("all");
                onArchFilterChange("all");
              }}
            >
              {t("graph.filter.all")}
            </button>
            {presentArchetypes.map((arch) => (
              <button
                key={arch}
                type="button"
                className={`graph-filter-pill${archFilter === arch ? " is-active" : ""}`}
                data-archetype={arch}
                aria-pressed={archFilter === arch}
                onClick={() => {
                  const next = archFilter === arch ? "all" : arch;
                  setArchFilter(next);
                  onArchFilterChange(next);
                }}
              >
                <Icon name={archetypeIcon(arch)} cls="xs" />
                <span>{t(`graph.filter.arch.${arch}` as "graph.filter.arch.planner")}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {presentHosts.length > 1 ? (
        <div className="graph-pop-sec">
          <span className="graph-pop-k">{t("graph.inspector.host")}</span>
          <div className="graph-pop-chips">
            <button
              type="button"
              className={`graph-filter-pill${hostFilter === "all" ? " is-active" : ""}`}
              aria-pressed={hostFilter === "all"}
              onClick={() => {
                setHostFilter("all");
                onHostFilterChange("all");
              }}
            >
              {t("orch.crossHost.filterAllHosts")}
            </button>
            {presentHosts.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`graph-filter-pill${hostFilter === h.id ? " is-active" : ""}`}
                aria-pressed={hostFilter === h.id}
                onClick={() => {
                  const next = hostFilter === h.id ? "all" : h.id;
                  setHostFilter(next);
                  onHostFilterChange(next);
                }}
              >
                <span className="host-chip-dot" data-conn={h.degraded ? "offline" : "live"} aria-hidden="true" />
                <span>{h.name}</span>
              </button>
            ))}
            {degradedPeers.map((dp) => (
              <button
                key={`reconn:${dp.id}`}
                type="button"
                className="btn xs ghost"
                disabled={reconnectingPeerId === dp.id}
                onClick={() => {
                  setReconnectingPeerId(dp.id);
                  void onReconnectPeer(dp.id).finally(() =>
                    setReconnectingPeerId((cur) => (cur === dp.id ? null : cur)),
                  );
                }}
              >
                {reconnectingPeerId === dp.id ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                <span>{t("orch.crossHost.reconnectPeer")}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {acceptanceGates && acceptanceGates.length > 0 ? (
        <div className="graph-pop-sec">
          <span className="graph-pop-k">
            {t("graph.gates", {
              done: acceptanceGates.filter((g) => g.satisfied).length,
              total: acceptanceGates.length,
            })}
          </span>
          <div className="graph-pop-gates">
            {acceptanceGates.map((g) => (
              <div key={g.id} className={`graph-pop-gate${g.satisfied ? " is-ok" : " is-att"}`}>
                <Icon name={g.satisfied ? "check" : "shield"} cls="xs" />
                <div className="graph-pop-gate-copy">
                  <span>{g.description}</span>
                  {g.reason ? <small>{g.reason}</small> : null}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {activeCount > 0 ? (
        <div className="graph-pop-foot">
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => {
              onResetAll();
              close();
            }}
          >
            {t("graph.filterReset")}
          </button>
        </div>
      ) : null}
    </section>
  );
}

export function GraphView({ coordinationId, paneId }: { coordinationId: string; paneId?: string }) {
  useEnsureDeferredSnapshot(true);
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const tier = useFormTier();
  const markerUid = useId().replace(/:/g, "");

  const stageRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const tappedNodeIdRef = useRef<string | null>(null);
  const suppressNextNodeClickRef = useRef(false);
  const animTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didInitialFitRef = useRef<string | null>(null);
  const autoPan = useRef<{ before: ViewportTransform; after: ViewportTransform } | null>(null);
  const connectCleanupRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);

  const [stageWidth, setStageWidth] = useState(0);
  const [viewportSize, setViewportSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [userViewMode, setUserViewMode] = useState<"canvas" | "list" | null>(null);
  const [userOrientation, setUserOrientation] = useState<GraphOrientation | null>(null);
  const [filter, setFilter] = useState<GraphFilter>("all");
  const [archFilter, setArchFilter] = useState<RoleArchetype | "all">("all");
  const [hostFilter, setHostFilter] = useState<string>("all");
  const [openPop, setOpenPop] = useState<"filters" | "gates" | "addNode" | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [criticalSpotlight, setCriticalSpotlight] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [drawerExpanded, setDrawerExpanded] = useState(false);
  const [expandedListIds, setExpandedListIds] = useState<Set<string>>(() => new Set());
  const [showMinimap, setShowMinimap] = useState(false);
  const [cameraAnimating, setCameraAnimating] = useState(false);
  const [blockerCursor, setBlockerCursor] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<ConnectDragState | null>(null);
  const [tapConnect, setTapConnect] = useState<TapConnectState | null>(null);
  const connectingRef = useRef<ConnectDragState | null>(null);
  connectingRef.current = connecting;

  // Subscribe cleanly to live Host tree projections (paused when tab is keep-alive hidden)
  const agents = useVisibleHostTree((s) => s.agents);
  const liveAssignments = useVisibleHostTree((s) => s.assignments);
  const reports = useVisibleHostTree((s) => s.reports);
  const crossQuestions = useVisibleHostTree((s) => s.crossQuestions);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const executors = useVisibleHostTree((s) => s.executors);
  const hostInfo = useVisibleHostTree((s) => s.host);
  const peers = useVisibleHostTree((s) => s.peerHosts);
  const companions = useVisibleHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const companionDefaults = useVisibleHostTree((s) => s.companionDefaults);
  const companionConfigs = useVisibleHostTree((s) => s.companionConfigs);

  useEffect(() => {
    void api.host.directory?.refreshCapacity?.(undefined, undefined, { minIntervalMs: 30_000 }).catch(() => {});
  }, [api.host.directory]);
  const companionMattersMap = useVisibleHostTree((s) => s.companionMatters);
  const companionWorkersMap = useVisibleHostTree((s) => s.companionWorkers);
  const companionDelegationsMap = useVisibleHostTree((s) => s.companionDelegations);

  const wsId = useMemo(() => {
    const asgn = liveAssignments?.find((a) => a.coordinationId === coordinationId);
    if (asgn) return asgn.rootAgent.workspaceId ?? asgn.targetWorkspaceId ?? null;
    const ag = agents.find((a) => a.coordinationId === coordinationId);
    return ag?.workspaceId ?? null;
  }, [agents, coordinationId, liveAssignments]);

  const companionGraphHostId = useMemo(() => {
    if (wsId) return null;
    for (const list of Object.values(companionMattersMap ?? {})) {
      const m = list.find((item) => item.coordinationId === coordinationId);
      if (m) {
        const comp = companions.find(
          (c) => c.companionId === m.companionId || rawCompanionId(c.companionId) === rawCompanionId(m.companionId),
        );
        if (comp?.hostId) return comp.hostId;
      }
    }
    for (const list of Object.values(companionWorkersMap ?? {})) {
      const w = list.find((item) => item.coordinationId === coordinationId);
      if (w) {
        const comp = companions.find(
          (c) => c.companionId === w.companionId || rawCompanionId(c.companionId) === rawCompanionId(w.companionId),
        );
        if (comp?.hostId) return comp.hostId;
      }
    }
    for (const list of Object.values(companionDelegationsMap ?? {})) {
      const d = list.find((item) => item.coordinationId === coordinationId);
      if (d) return d.fromCompanion.hostId;
    }
    return null;
  }, [companionDelegationsMap, companionMattersMap, companionWorkersMap, companions, coordinationId, wsId]);

  const live = useVisibleHostTree((s) => {
    if (wsId) return (host.connectionForWorkspace?.(wsId) ?? s.connection) === "live";
    if (companionGraphHostId) {
      const src = s.hostSources?.find((entry) => entry.host?.id === companionGraphHostId);
      if (src) return (host.directory?.hostState?.(src.key)?.connection ?? src.connection) === "live";
    }
    return s.connection === "live";
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (animTimerRef.current) clearTimeout(animTimerRef.current);
      connectCleanupRef.current?.();
      connectCleanupRef.current = null;
    };
  }, []);

  const hidden = useTabHidden();
  useEffect(() => {
    if (!hidden && coordinationId && getInputModality().keyboardMode !== "virtual") {
      stageRef.current?.focus({ preventScroll: true });
    }
  }, [hidden, coordinationId]);
  const pageHidden = usePageHidden();
  const inactive = useWindowInactive();
  const reducedMotion = usePrefersReducedMotion();
  const showFlow = live && !hidden && !pageHidden && !inactive && !reducedMotion;
  const graphRes = useHostResource<GraphDag>(
    host,
    host.client.graphDag ? `graphDag:${coordinationId}` : null,
    (signal) => {
      if (!host.client.graphDag) return Promise.reject(new Error("graphDag unavailable"));
      return host.client.graphDag(coordinationId, signal);
    },
    {
      staleTimeMs: 5_000,
      enabled: live && !hidden,
    },
  );
  const dag = graphRes.data;
  const loading = graphRes.loading;

  const { mergedDag, companionMetaByNodeId } = useMemo(() => {
    const companionById = new Map<string, CompanionSummary>();
    for (const p of companions) {
      companionById.set(p.companionId, p);
      companionById.set(rawCompanionId(p.companionId), p);
    }
    const matchingMatters: CompanionMatter[] = [];
    for (const list of Object.values(companionMattersMap ?? {})) {
      for (const m of list) {
        if (m.coordinationId === coordinationId) matchingMatters.push(m);
      }
    }
    const matchingWorkers: CompanionWorkerSession[] = [];
    for (const list of Object.values(companionWorkersMap ?? {})) {
      for (const w of list) {
        if (w.coordinationId === coordinationId) matchingWorkers.push(w);
      }
    }
    const matchingDelegations: CompanionDelegation[] = [];
    for (const list of Object.values(companionDelegationsMap ?? {})) {
      for (const d of list) {
        if (d.coordinationId === coordinationId) matchingDelegations.push(d);
      }
    }

    const metaMap = new Map<string, GraphCompanionNodeMeta>();
    const matterById = new Map(matchingMatters.map((m) => [m.matterId, m]));
    const workerById = new Map(matchingWorkers.map((w) => [w.workerId, w]));
    const delegationById = new Map(matchingDelegations.map((d) => [d.delegationId, d]));

    const companionLabel = (name: string) => t("sel.target.companion", { name });
    // Older Hosts include an English prefix on the workspace label for these nodes.
    const prefix = "Companion: ";
    const baseNodes: GraphNodeSummary[] = (dag?.nodes ?? []).map((node) =>
      node.profile?.startsWith("companion-") && node.workspaceName?.startsWith(prefix)
        ? { ...node, workspaceName: companionLabel(node.workspaceName.slice(prefix.length)) }
        : node,
    );
    const baseEdges: GraphEdge[] = dag ? [...dag.edges] : [];
    const existingIds = new Set(baseNodes.map((n) => n.id));
    const existingEdgeKeys = new Set(baseEdges.map((e) => `${e.from}->${e.to}:${e.kind}`));

    for (const n of baseNodes) {
      if (n.profile === "companion-matter") {
        const matter = matterById.get(n.id) ?? null;
        metaMap.set(n.id, {
          kind: "matter",
          companion: companionById.get(matter?.companionId ?? n.workspaceId) ?? null,
          matter,
          worker: null,
          delegation: null,
        });
      } else if (n.profile === "companion-worker") {
        const worker = workerById.get(n.id) ?? (n.assignmentId ? workerById.get(n.assignmentId) : null) ?? null;
        metaMap.set(n.id, {
          kind: "worker",
          companion: companionById.get(worker?.companionId ?? n.workspaceId) ?? null,
          matter: worker?.matterId ? (matterById.get(worker.matterId) ?? null) : null,
          worker,
          delegation: null,
        });
      } else if (n.profile === "companion-delegation") {
        const delegation =
          delegationById.get(n.id) ?? (n.assignmentId ? delegationById.get(n.assignmentId) : null) ?? null;
        metaMap.set(n.id, {
          kind: "delegation",
          companion: companionById.get(delegation?.fromCompanion.companionId ?? n.workspaceId) ?? null,
          matter: delegation?.matterId ? (matterById.get(delegation.matterId) ?? null) : null,
          worker: null,
          delegation,
        });
      }
    }

    const resolveCompanionExecutor = (companionId?: string | null): ExecutorId => {
      const cfg = companionId
        ? (companionConfigs?.[companionId] ?? companionConfigs?.[rawCompanionId(companionId)])
        : undefined;
      if (cfg?.mainExec?.mode === "override" && cfg.mainExec.executor) return cfg.mainExec.executor;
      if (companionDefaults?.mainExecutor) return companionDefaults.mainExecutor;
      const firstReady = executors.find(
        (e) =>
          e.id !== "builtin" &&
          e.id !== "builtin-agent" &&
          (e.readiness.status === "ready" || e.readiness.status === "partial"),
      );
      return (firstReady?.id ?? executors[0]?.id ?? "claude") as ExecutorId;
    };

    for (const matter of matchingMatters) {
      const companion = companionById.get(matter.companionId) ?? null;
      if (!existingIds.has(matter.matterId)) {
        existingIds.add(matter.matterId);
        baseNodes.push({
          id: matter.matterId,
          kind: "agent",
          assignmentId: null,
          agentId: null,
          hostId: companion?.hostId ?? hostInfo?.id ?? "local",
          hostName: hostInfo?.name ?? null,
          workspaceId: matter.companionId,
          workspaceName: companion ? companionLabel(companion.name) : null,
          branch: matter.slug,
          title: matter.title,
          profile: "companion-matter",
          executor: resolveCompanionExecutor(matter.companionId),
          depth: 0,
          scope: null,
          state: matter.status === "blocked" ? "waiting" : matter.status === "resolved" ? "completed" : "running",
          attention: matter.status === "blocked" ? "blocked" : null,
          gate: null,
          latestReportStatus: null,
          latestReportSummary: null,
          elapsedMs: Math.max(0, (matter.updatedAt ?? Date.now()) - matter.createdAt),
          offline: false,
        });
      }
      if (!metaMap.has(matter.matterId)) {
        metaMap.set(matter.matterId, { kind: "matter", companion, matter, worker: null, delegation: null });
      }
    }

    for (const worker of matchingWorkers) {
      const companion = companionById.get(worker.companionId) ?? null;
      const matter = worker.matterId ? (matterById.get(worker.matterId) ?? null) : null;
      if (!existingIds.has(worker.workerId)) {
        existingIds.add(worker.workerId);
        baseNodes.push({
          id: worker.workerId,
          kind: "assignment",
          assignmentId: worker.workerId,
          agentId: null,
          hostId: companion?.hostId ?? hostInfo?.id ?? "local",
          hostName: hostInfo?.name ?? null,
          workspaceId: worker.companionId,
          workspaceName: companion ? companionLabel(companion.name) : null,
          branch: worker.scratchRelDir,
          title: worker.title,
          profile: "companion-worker",
          executor: worker.executor,
          depth: worker.matterId ? 1 : 0,
          scope: "same-workspace",
          state: worker.status === "idle" ? "completed" : worker.status,
          attention: null,
          gate: null,
          latestReportStatus: worker.status === "failed" ? "failed" : worker.reportSummary ? "done" : null,
          latestReportSummary: worker.reportSummary ?? worker.latestProgress ?? null,
          elapsedMs: Math.max(0, (worker.endedAt ?? Date.now()) - worker.createdAt),
          offline: false,
        });
      }
      if (worker.matterId && existingIds.has(worker.matterId)) {
        const edgeKey = `${worker.matterId}->${worker.workerId}:delegates`;
        if (!existingEdgeKeys.has(edgeKey)) {
          existingEdgeKeys.add(edgeKey);
          baseEdges.push({ from: worker.matterId, to: worker.workerId, kind: "delegates" });
        }
      }
      if (!metaMap.has(worker.workerId)) {
        metaMap.set(worker.workerId, { kind: "worker", companion, matter, worker, delegation: null });
      }
    }

    for (const del of matchingDelegations) {
      const companion =
        companionById.get(del.fromCompanion.companionId) ?? companionById.get(del.toCompanion.companionId) ?? null;
      const matter = del.matterId ? (matterById.get(del.matterId) ?? null) : null;
      if (!existingIds.has(del.delegationId)) {
        existingIds.add(del.delegationId);
        baseNodes.push({
          id: del.delegationId,
          kind: "assignment",
          assignmentId: del.delegationId,
          agentId: null,
          hostId: del.toCompanion.hostId,
          hostName: null,
          workspaceId: del.fromCompanion.companionId,
          workspaceName: companion ? companionLabel(companion.name) : null,
          branch: del.transportMode,
          title: del.title,
          profile: "companion-delegation",
          executor: resolveCompanionExecutor(del.toCompanion.companionId ?? del.fromCompanion.companionId),
          depth: del.matterId ? 1 : 0,
          scope: del.fromCompanion.hostId === del.toCompanion.hostId ? "same-workspace" : "cross-host",
          state:
            del.status === "needs_input"
              ? "waiting"
              : del.status === "pending_delivery" || del.status === "accepted"
                ? "queued"
                : del.status,
          attention: del.status === "needs_input" ? "question" : null,
          gate: null,
          latestReportStatus: del.status === "failed" ? "failed" : del.resultSummary ? "done" : null,
          latestReportSummary: del.resultSummary ?? del.needsInputPrompt ?? null,
          elapsedMs: Math.max(0, (del.endedAt ?? Date.now()) - del.createdAt),
          offline: false,
        });
      }
      if (del.matterId && existingIds.has(del.matterId)) {
        const edgeKey = `${del.matterId}->${del.delegationId}:delegates`;
        if (!existingEdgeKeys.has(edgeKey)) {
          existingEdgeKeys.add(edgeKey);
          baseEdges.push({ from: del.matterId, to: del.delegationId, kind: "delegates" });
        }
      }
      if (!metaMap.has(del.delegationId)) {
        metaMap.set(del.delegationId, { kind: "delegation", companion, matter, worker: null, delegation: del });
      }
    }

    if (baseNodes.length === 0) {
      return { mergedDag: dag ?? null, companionMetaByNodeId: metaMap };
    }

    const nextDag: GraphDag = dag
      ? {
          ...dag,
          nodes: baseNodes,
          edges: baseEdges,
        }
      : {
          coordinationId,
          suiteName: null,
          orchestration: null,
          nodes: baseNodes,
          edges: baseEdges,
          criticalPathIds: [],
          blockingNodeIds: baseNodes.filter((n) => n.attention).map((n) => n.id),
          acceptanceGates: [],
          summary: {
            total: baseNodes.length,
            pending: baseNodes.filter((n) => n.state === "queued").length,
            running: baseNodes.filter((n) => n.state === "running").length,
            blocked: baseNodes.filter((n) => Boolean(n.attention)).length,
            completed: baseNodes.filter((n) => n.state === "completed").length,
            failed: baseNodes.filter((n) => n.state === "failed").length,
            cancelled: baseNodes.filter((n) => n.state === "cancelled").length,
            unknown: baseNodes.filter((n) => n.state === "unknown").length,
          },
        };
    return { mergedDag: nextDag, companionMetaByNodeId: metaMap };
  }, [
    coordinationId,
    dag,
    hostInfo?.id,
    hostInfo?.name,
    companionConfigs,
    companionDefaults?.mainExecutor,
    companionDelegationsMap,
    companionMattersMap,
    companionWorkersMap,
    companions,
    executors,
    t,
  ]);

  const hasDag = Boolean(mergedDag && mergedDag.nodes.length);

  const openCompanionNode = useCallback(
    (nodeId: string) => {
      const meta = companionMetaByNodeId.get(nodeId);
      if (!meta) return;
      api.requestCompanionPreview(() => {
        openCompanionViewTab(api, "matters", {
          ...(meta.companion ? { companionId: meta.companion.companionId } : {}),
          matterSlug: meta.matter?.slug ?? null,
        });
        if (meta.kind === "worker" || meta.kind === "delegation") api.setRtab("activity");
      });
    },
    [api, companionMetaByNodeId],
  );

  const refresh = useCallback(() => {
    void graphRes.refresh(true);
  }, [graphRes.refresh]);

  const graph: EnrichedGraph | null = useMemo(() => {
    if (!mergedDag || !mergedDag.nodes.length) return null;
    return buildEnrichedGraph(mergedDag, {
      agents,
      assignments: liveAssignments,
      reports,
      crossQuestions,
      workspaces,
      hostId: hostInfo?.id ?? null,
      hostName: hostInfo?.name ?? null,
    });
  }, [mergedDag, agents, liveAssignments, reports, crossQuestions, workspaces, hostInfo?.id, hostInfo?.name]);

  // Always default to the visual Graph canvas across desktop, split panes, tablet, and phone.
  const effectiveMode: "canvas" | "list" = userViewMode ?? "canvas";
  // Narrow split panes, portrait tablets, and phones flow top-to-bottom naturally;
  // wide landscape stages flow left-to-right.
  const isPortraitViewport = viewportSize.w > 0 && viewportSize.h > viewportSize.w * 1.08;
  const mobile = tier === "mobile";
  const phoneLandscape = mobile && stageWidth >= 560 && viewportSize.h < stageWidth;
  const orientation: GraphOrientation =
    userOrientation ??
    (!phoneLandscape && ((stageWidth > 0 && stageWidth < AUTO_TB_MAX_W) || isPortraitViewport) ? "tb" : "lr");
  const wideInspectorMode = stageWidth >= FLOATING_INSPECTOR_MIN_W || phoneLandscape;
  const inspectorWidth = phoneLandscape ? Math.max(284, Math.round(stageWidth * 0.36)) : 336;
  const floatingInspectorVisible = wideInspectorMode && inspectorOpen && selectedId !== null;

  // Single unified ResizeObserver tracking both stage width (narrow list & inspector layout) and canvas viewport bounds.
  // Measure synchronously before paint to eliminate initial (0, 0) camera jump and narrow-pane Canvas->List flash.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach ResizeObserver when stageRef or canvas viewportRef mounts across hasDag/effectiveMode transitions
  useLayoutEffect(() => {
    const stageEl = stageRef.current;
    const vpEl = viewportRef.current;
    if ((!stageEl && !vpEl) || typeof ResizeObserver === "undefined") return;
    if (stageEl && stageEl.clientWidth > 0) setStageWidth(stageEl.clientWidth);
    if (vpEl && vpEl.clientWidth > 0 && vpEl.clientHeight > 0) {
      setViewportSize({ w: vpEl.clientWidth, h: vpEl.clientHeight });
    }
    const ro = new ResizeObserver((entries) => {
      if (isShellResizing()) return;
      for (const entry of entries) {
        const w = entry.contentRect?.width ?? 0;
        const h = entry.contentRect?.height ?? 0;
        if (!entry.target || entry.target === stageEl) {
          if (w > 0) setStageWidth(w);
        }
        if (!entry.target || entry.target === vpEl) {
          if (w > 0 && h > 0) setViewportSize({ w, h });
        }
      }
    });
    if (stageEl) ro.observe(stageEl);
    if (vpEl) ro.observe(vpEl);
    return () => ro.disconnect();
  }, [hasDag, effectiveMode]);

  const layout = useMemo(
    () =>
      graph ? layoutDelegationGraph(graph, orientation, { compact: mobile, hideRedundantDelegations: true }) : null,
    [graph, orientation, mobile],
  );

  const selected: EnrichedGraphNode | null = useMemo(() => {
    if (!graph || !selectedId) return null;
    return graph.nodesById.get(selectedId) ?? null;
  }, [graph, selectedId]);

  // The viewport captures pointer taps. Keyboard activation arrives via the node's click handler.
  const selectCanvasNode = (id: string) => {
    const item = graph?.nodesById.get(id);
    if (!item) return;
    if (tapConnect) {
      setTapConnect(null);
      if (tapConnect.validTargetIds.has(id) && item.node.assignmentId) {
        void connectDependency(tapConnect.sourceAsgnId, item.node.assignmentId);
        return;
      }
      if (tapConnect.sourceNodeId === id) return;
    }
    setSelectedId(id);
    setInspectorOpen(true);
    setDrawerExpanded(mobile ? inspectorOpen && selectedId === id : needsInspectorDetails(item));
  };

  const canvasGesture = useViewportZoomPan({
    minScale: MIN_SCALE,
    maxScale: MAX_SCALE,
    baseScale: 1,
    doubleTapScale: 1.45,
    // A second tap on a selected phone card opens its details, even on a fast double tap.
    ...(mobile && inspectorOpen ? { doubleTapMs: 0 } : {}),
    allowPanAtBase: true,
    onSingleTap: () => {
      const hit = tappedNodeIdRef.current;
      tappedNodeIdRef.current = null;
      if (hit) {
        selectCanvasNode(hit);
      } else if (tapConnect) {
        setTapConnect(null);
      } else {
        setSelectedId(null);
        setHoveredId(null);
        setInspectorOpen(false);
        setDrawerExpanded(false);
      }
    },
  });

  const presentArchetypes = useMemo(() => {
    if (!graph) return [] as RoleArchetype[];
    const present = new Set<RoleArchetype>();
    for (const n of graph.nodes) {
      if (n.archetype) present.add(n.archetype);
    }
    return ROLE_ARCHETYPES.filter((a) => present.has(a));
  }, [graph]);

  const presentHosts = useMemo(() => {
    if (!graph) return [] as { id: string; name: string; degraded: boolean }[];
    const map = new Map<string, { id: string; name: string; degraded: boolean }>();
    for (const n of graph.nodes) {
      const hid = n.node.hostId;
      if (!hid || map.has(hid)) continue;
      const peer = peers?.find((p) => p.hostId === hid);
      const degraded = Boolean(peer && peer.connection !== "live");
      map.set(hid, { id: hid, name: peer?.alias || n.node.hostName || hid, degraded });
    }
    return [...map.values()];
  }, [graph, peers]);

  const degradedPeers = useMemo(() => presentHosts.filter((h) => h.degraded), [presentHosts]);

  const visibleIdSet = useMemo(() => {
    if (!graph) return new Set<string>();
    return new Set(
      graph.nodes
        .filter(
          (n) =>
            matchesGraphFilter(n, filter) &&
            matchesGraphArchetypeFilter(n, archFilter) &&
            (hostFilter === "all" || n.node.hostId === hostFilter),
        )
        .map((n) => n.id),
    );
  }, [graph, filter, archFilter, hostFilter]);

  // While connecting, show eligible targets even when they are outside the source's current lineage.
  const lineageFocusId = connecting || tapConnect ? null : (hoveredId ?? selectedId);
  const lineage = useMemo(() => (graph ? computeNodeLineage(graph, lineageFocusId) : null), [graph, lineageFocusId]);
  const isHoverTracing = Boolean(hoveredId);

  const hierarchicalList = useMemo(
    () => (graph ? buildHierarchicalListOrder(graph, visibleIdSet) : []),
    [graph, visibleIdSet],
  );

  const canShowMinimap = Boolean(graph && graph.nodes.length >= 6) && stageWidth >= 820 && effectiveMode === "canvas";
  const minimapEnabled = showMinimap && canShowMinimap;

  const activeFilterCount =
    (filter !== "all" ? 1 : 0) +
    (archFilter !== "all" ? 1 : 0) +
    (hostFilter !== "all" ? 1 : 0) +
    (criticalSpotlight ? 1 : 0);

  const resetAllFilters = useCallback(() => {
    setFilter("all");
    setArchFilter("all");
    setHostFilter("all");
    setCriticalSpotlight(false);
  }, []);

  // Smooth camera glide helper (only active during programmatic transitions; instant during drag/wheel)
  const triggerCameraGlide = useCallback(
    (next: { scale: number; x: number; y: number }, animate = true) => {
      if (animTimerRef.current) clearTimeout(animTimerRef.current);
      if (animate) {
        setCameraAnimating(true);
        animTimerRef.current = setTimeout(() => {
          if (mountedRef.current) setCameraAnimating(false);
        }, 360);
      } else {
        setCameraAnimating(false);
      }
      canvasGesture.setTransform(next);
    },
    [canvasGesture.setTransform],
  );

  const fitToView = useCallback(
    (animate = true, overrideInspectorVisible?: boolean) => {
      if (!layout || viewportSize.w <= 0 || viewportSize.h <= 0) return;
      autoPan.current = null;
      const insVisible = overrideInspectorVisible ?? floatingInspectorVisible;
      const edge = mobile ? 0 : 18;
      // A phone preview can use the space below the graph without shrinking it.
      const bottom = mobile && !phoneLandscape ? Math.min(168, Math.max(56, viewportSize.h - layout.height)) : 56;
      const next = computeFitTransform(layout, viewportSize.w, viewportSize.h, {
        left: edge,
        right: insVisible ? inspectorWidth + 20 : edge,
        top: edge,
        bottom,
      });
      // Start large graphs at a readable scale near the root. Explicit Fit still shows the overview.
      if (mobile && !animate && next.scale < PHONE_MIN_INITIAL_SCALE) {
        const root = layout.nodes.find((n) => n.item.isRoot) ?? layout.nodes[0];
        if (root) {
          next.scale = PHONE_MIN_INITIAL_SCALE;
          next.x = orientation === "lr" ? 0 : Math.round(viewportSize.w / 2 - (root.x + root.w / 2) * next.scale);
          next.y =
            orientation === "tb" ? 0 : Math.round((viewportSize.h - bottom) / 2 - (root.y + root.h / 2) * next.scale);
        }
      }
      triggerCameraGlide(next, animate);
    },
    [
      layout,
      viewportSize.w,
      viewportSize.h,
      floatingInspectorVisible,
      inspectorWidth,
      triggerCameraGlide,
      mobile,
      phoneLandscape,
      orientation,
    ],
  );

  const panToNode = useCallback(
    (nodeId: string, animate = true, sheetHint?: boolean) => {
      if (!layout || viewportSize.w <= 0 || viewportSize.h <= 0) return;
      const pos = layout.nodesById.get(nodeId);
      if (!pos) return;
      const curScale = canvasGesture.transform.scale || 1;
      const availW = floatingInspectorVisible ? Math.max(240, viewportSize.w - inspectorWidth - 20) : viewportSize.w;
      const sheetActive = sheetHint ?? (!wideInspectorMode && inspectorOpen);
      const targetCenterY = sheetActive ? Math.max(72, viewportSize.h * 0.27) : viewportSize.h / 2;
      const cx = pos.x + pos.w / 2;
      const cy = pos.y + pos.h / 2;
      triggerCameraGlide(
        {
          scale: curScale,
          x: Math.round(availW / 2 - cx * curScale),
          y: Math.round(targetCenterY - cy * curScale),
        },
        animate,
      );
    },
    [
      layout,
      viewportSize.w,
      viewportSize.h,
      floatingInspectorVisible,
      inspectorWidth,
      wideInspectorMode,
      inspectorOpen,
      canvasGesture.transform.scale,
      triggerCameraGlide,
    ],
  );

  // Auto-fit synchronously before paint on initial DAG load, orientation change, or significant viewport aspect flip
  useLayoutEffect(() => {
    if (effectiveMode !== "canvas" || !layout || viewportSize.w <= 0 || viewportSize.h <= 0 || isShellResizing())
      return;
    const fitKey = `${coordinationId}:${orientation}:${layout.cardW}:${layout.nodes.length}:${Math.round(viewportSize.w / 80)}:${Math.round(viewportSize.h / 80)}`;
    if (didInitialFitRef.current !== fitKey) {
      didInitialFitRef.current = fitKey;
      fitToView(false);
    }
  }, [effectiveMode, layout, viewportSize.w, viewportSize.h, coordinationId, orientation, fitToView]);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const transformRef = useRef(canvasGesture.transform);
  transformRef.current = canvasGesture.transform;

  // Recheck only when the selection or the available canvas changes. Panning and zooming
  // remain under user control. Layout offsets ignore the inspector's entrance transform.
  const inspectedId = effectiveMode === "canvas" && inspectorOpen ? selected?.id : null;
  useLayoutEffect(() => {
    // Undo only the movement needed to clear a phone preview. A manual pan,
    // pinch or resize while inspecting a node must keep its own position.
    const last = autoPan.current;
    const current = transformRef.current;
    if (last && (last.after.x !== current.x || last.after.y !== current.y || last.after.scale !== current.scale)) {
      autoPan.current = null;
    }
    if (!inspectedId && autoPan.current) {
      if (mobile) triggerCameraGlide(autoPan.current.before);
      autoPan.current = null;
    }
    // Reading details temporarily covers the graph. Keep the preview position for collapse.
    if (!inspectedId || (mobile && !wideInspectorMode && drawerExpanded) || typeof ResizeObserver === "undefined")
      return;
    const panel = stageRef.current?.querySelector<HTMLElement>(".graph-inspector");
    if (!panel || viewportSize.w <= 0 || viewportSize.h <= 0) return;
    const observer = new ResizeObserver(() => {
      if (panel.getAnimations?.().some((a) => a.id === "graph-sheet-resize")) return;
      const pos = layoutRef.current?.nodesById.get(inspectedId);
      if (!pos || !panel.offsetHeight) return;
      const { scale, x, y } = transformRef.current;
      const width = wideInspectorMode ? panel.offsetLeft : viewportSize.w;
      const height = wideInspectorMode ? viewportSize.h : panel.offsetTop;
      const reveal = (offset: number, size: number, space: number) => {
        const pad = 12;
        if (space < size + 2 * pad) return (space - size) / 2 - offset;
        return Math.min(space - pad - size, Math.max(pad, offset)) - offset;
      };
      const dx = reveal(pos.x * scale + x, pos.w * scale, width);
      const dy = reveal(pos.y * scale + y, pos.h * scale, height);
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        const after = { scale, x: Math.round(x + dx), y: Math.round(y + dy) };
        if (mobile) autoPan.current = { before: autoPan.current?.before ?? transformRef.current, after };
        triggerCameraGlide(after);
      }
    });
    observer.observe(panel);
    return () => observer.disconnect();
  }, [inspectedId, wideInspectorMode, viewportSize.w, viewportSize.h, triggerCameraGlide, mobile, drawerExpanded]);

  // Keep the native non-passive wheel listener stable during pan/zoom.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || !hasDag || effectiveMode !== "canvas") return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setCameraAnimating(false);
      if (e.ctrlKey || e.metaKey) {
        const rect = el.getBoundingClientRect();
        const fx = e.clientX - rect.left;
        const fy = e.clientY - rect.top;
        const cur = transformRef.current.scale;
        const factor = Math.exp(-e.deltaY * 0.0085);
        canvasGesture.zoomAt(cur * factor, fx, fy);
      } else {
        const cur = transformRef.current;
        canvasGesture.setTransform({
          scale: cur.scale,
          x: cur.x - e.deltaX,
          y: cur.y - e.deltaY,
        });
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [effectiveMode, canvasGesture.zoomAt, canvasGesture.setTransform, hasDag]);

  // Commands
  const runGraphCmd = useCallback(
    async (
      key: string,
      cmd: "assignment.approve" | "assignment.reconcile" | "assignment.retry" | "assignment.cancel",
      payload: Record<string, unknown>,
      okToast: string,
    ) => {
      setBusyAction(key);
      const res = await runCommand(host, cmd as "assignment.approve", payload as { assignmentId: string });
      if (mountedRef.current) setBusyAction(null);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      else {
        api.overlays.toast(okToast, { kind: "ok" });
        refresh();
      }
    },
    [host, api.overlays, refresh],
  );

  const approveGate = useCallback(
    (assignmentId: string) => {
      void runGraphCmd(`approve:${assignmentId}`, "assignment.approve", { assignmentId }, t("orch.gateApproved"));
    },
    [runGraphCmd, t],
  );

  const reconcileTask = useCallback(
    (assignmentId: string) => {
      void runGraphCmd(`reconcile:${assignmentId}`, "assignment.reconcile", { assignmentId }, t("orch.taskReconciled"));
    },
    [runGraphCmd, t],
  );

  const retryTask = useCallback(
    (assignmentId: string, opts?: { executor?: string }) => {
      void runGraphCmd(
        `retry:${assignmentId}`,
        "assignment.retry",
        { assignmentId, ...(opts?.executor ? { executor: opts.executor } : {}) },
        t("orch.retried"),
      );
    },
    [runGraphCmd, t],
  );

  const cancelTask = useCallback(
    (assignmentId: string, opts?: { cascade?: boolean }) => {
      void runGraphCmd(
        `cancel:${assignmentId}`,
        "assignment.cancel",
        { assignmentId, cascade: Boolean(opts?.cascade) },
        t("orch.cancelledTask"),
      );
    },
    [runGraphCmd, t],
  );

  const launchGraphAll = useCallback(async () => {
    setBusyAction(`launch:${coordinationId}`);
    const res = await runCommand(host, "assignment.launchGraph", { coordinationId });
    if (mountedRef.current) setBusyAction(null);
    if (res.error) api.overlays.toast(res.error, { kind: "err" });
    else {
      api.overlays.toast(t("orch.graphLaunched"), { kind: "ok" });
      refresh();
    }
  }, [api.overlays, coordinationId, host, refresh, t]);

  const updateGraphNode = useCallback(
    async (input: UpdateGraphNodeInput): Promise<boolean> => {
      if (input.permissionMode === "full") {
        const target = liveAssignments?.find((a) => a.id === input.assignmentId);
        if (!target) return false;
        const workspaceId = target.targetWorkspaceId;
        const pending = input.createWorktree === undefined ? target.pendingCreateWorktree : input.createWorktree;
        if (
          !(await confirmLaunchFullAccess(
            api,
            t,
            permissionHostKey(host, { workspaceId }),
            pending ? null : unscopeIdentifier(workspaceId),
          ))
        )
          return false;
      }
      setBusyAction(`update:${input.assignmentId}`);
      const res = await runCommand(host, "assignment.update", {
        assignmentId: input.assignmentId,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.objective !== undefined ? { objective: input.objective } : {}),
        ...(input.executor !== undefined ? { executor: input.executor } : {}),
        ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
        ...(input.gate !== undefined ? { gate: input.gate } : {}),
        ...(input.createWorktree !== undefined ? { createWorktree: input.createWorktree } : {}),
        ...(input.dependsOn !== undefined ? { dependsOn: input.dependsOn } : {}),
      });
      if (mountedRef.current) setBusyAction(null);
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return false;
      }
      api.overlays.toast(t("graph.nodeUpdated"), { kind: "ok" });
      refresh();
      return true;
    },
    [api, host, liveAssignments, refresh, t],
  );

  const connectDependency = useCallback(
    async (sourceAsgnId: string, targetAsgnId: string): Promise<void> => {
      const targetAsgn = liveAssignments?.find((a) => a.id === targetAsgnId);
      const targetNode = graph?.nodes.find((n) => n.node.assignmentId === targetAsgnId);
      const currentDeps = targetAsgn?.dependsOn ?? targetNode?.dependencyIds ?? [];
      if (currentDeps.includes(sourceAsgnId)) return;
      setBusyAction(`connect:${targetAsgnId}`);
      const res = await runCommand(host, "assignment.update", {
        assignmentId: targetAsgnId,
        dependsOn: [...currentDeps, sourceAsgnId],
      });
      if (mountedRef.current) setBusyAction(null);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      else {
        api.overlays.toast(t("graph.edgeConnected"), { kind: "ok" });
        refresh();
      }
    },
    [api.overlays, graph?.nodes, host, liveAssignments, refresh, t],
  );

  const disconnectDependency = useCallback(
    async (sourceAsgnId: string, targetAsgnId: string): Promise<void> => {
      const targetAsgn = liveAssignments?.find((a) => a.id === targetAsgnId);
      const targetNode = graph?.nodes.find((n) => n.node.assignmentId === targetAsgnId);
      const currentDeps = targetAsgn?.dependsOn ?? targetNode?.dependencyIds ?? [];
      if (!currentDeps.includes(sourceAsgnId)) return;
      setBusyAction(`disconnect:${targetAsgnId}`);
      const res = await runCommand(host, "assignment.update", {
        assignmentId: targetAsgnId,
        dependsOn: currentDeps.filter((id) => id !== sourceAsgnId),
      });
      if (mountedRef.current) setBusyAction(null);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      else {
        api.overlays.toast(t("graph.edgeDisconnected"), { kind: "ok" });
        refresh();
      }
    },
    [api.overlays, graph?.nodes, host, liveAssignments, refresh, t],
  );

  const addGraphNode = useCallback(
    async (input: AddGraphNodeInput): Promise<boolean> => {
      const targetWsId =
        (graph?.rootId ? graph.nodesById.get(graph.rootId)?.node.workspaceId : null) ??
        wsId ??
        workspaces[0]?.id ??
        null;
      if (!targetWsId) return false;
      const rootAgentId = graph?.rootId ? (graph.nodesById.get(graph.rootId)?.node.agentId ?? null) : null;
      const isStagedDraft = Boolean(
        graph?.nodes.some(
          (n) => n.displayStatus === "pending_gate" && (n.assignment?.graphConfirmGate || n.node.graphConfirmGate),
        ),
      );
      if (
        input.permissionMode === "full" &&
        !(await confirmLaunchFullAccess(
          api,
          t,
          permissionHostKey(host, { workspaceId: targetWsId }),
          input.createWorktree ? null : unscopeIdentifier(targetWsId),
        ))
      )
        return false;
      setBusyAction("add-node");
      const nodeKey = `n-${Date.now().toString(36)}`;
      const res = await runCommand(host, "assignment.apply", {
        fromAgentId: rootAgentId,
        coordinationId,
        suite: graph?.suiteName ?? null,
        ...(isStagedDraft ? { confirmGraph: true } : {}),
        nodes: [
          {
            key: nodeKey,
            title: input.title,
            targetWorkspaceId: targetWsId,
            ...(input.createWorktree ? { createWorktree: input.createWorktree } : {}),
            ...(input.executor ? { executor: input.executor } : {}),
            model: null,
            effort: null,
            ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
            dependsOnKeys: input.dependsOn,
            gate: input.gate,
            context: {
              objective: input.objective,
              background: "",
              decisions: [],
              constraints: [],
              acceptanceCriteria: [],
              refs: [],
            },
            mentions: [],
          },
        ],
      });
      if (mountedRef.current) setBusyAction(null);
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return false;
      }
      const createdId = res.receipt?.result?.assignmentIds?.split(",")[0]?.trim() || null;
      api.overlays.toast(t("graph.nodeAdded"), { kind: "ok" });
      refresh();
      if (createdId) {
        setSelectedId(createdId);
        setInspectorOpen(true);
      }
      return true;
    },
    [api, coordinationId, graph, host, refresh, t, workspaces, wsId],
  );

  const openAddNodeOverlay = useCallback(
    (anchor: HTMLElement | null, initialDependsOn?: readonly string[]) => {
      if (!graph) return;
      const targetWsId =
        (graph.rootId ? graph.nodesById.get(graph.rootId)?.node.workspaceId : null) ??
        wsId ??
        workspaces[0]?.id ??
        null;
      if (!targetWsId) return;
      const isStagedDraft = graph.nodes.some(
        (n) => n.displayStatus === "pending_gate" && (n.assignment?.graphConfirmGate || n.node.graphConfirmGate),
      );
      const renderForm = (close: () => void) => (
        <GraphAddNodeForm
          graph={graph}
          rootWorkspaceId={targetWsId}
          executors={executors}
          initialDependsOn={initialDependsOn}
          isStagedDraft={isStagedDraft}
          busy={busyAction !== null}
          onSubmit={addGraphNode}
          onCancel={close}
        />
      );
      if (!anchor || tier === "mobile" || stageWidth < 540) {
        api.overlays.dialog(renderForm, {
          title: initialDependsOn?.length ? t("graph.addDownstream") : t("graph.addNode"),
          cls: "graph-add-dlg",
        });
        return;
      }
      setOpenPop("addNode");
      api.overlays.popover(anchor, (close) => <section className="graph-pop-add">{renderForm(close)}</section>, {
        side: "bottom",
        align: "end",
        cls: "graph-pop graph-add-pop",
        role: "dialog",
        toggle: !initialDependsOn?.length,
        onClose: () => setOpenPop((cur) => (cur === "addNode" ? null : cur)),
      });
    },
    [addGraphNode, api.overlays, busyAction, executors, graph, stageWidth, t, tier, workspaces, wsId],
  );

  // Synchronous window-scoped pointer tracking for zero-lag drag-to-connect from pixel 1,
  // with automatic tap-to-connect fallback when clicking/tapping an output port cleanly.
  const connectDepRef = useRef(connectDependency);
  connectDepRef.current = connectDependency;
  const startConnectDrag = useCallback((initial: ConnectDragState) => {
    connectCleanupRef.current?.();
    setTapConnect(null);
    connectingRef.current = initial;
    setConnecting(initial);

    const onMove = (e: PointerEvent) => {
      const cur = connectingRef.current;
      const vpEl = viewportRef.current;
      const lay = layoutRef.current;
      if (!cur || e.pointerId !== cur.pointerId || !vpEl || !lay) return;
      const moved =
        cur.moved || Math.hypot(e.clientX - cur.downClientX, e.clientY - cur.downClientY) >= CONNECT_DRAG_THRESHOLD;
      const rect = vpEl.getBoundingClientRect();
      const tr = transformRef.current;
      const scale = Math.max(0.05, tr.scale);
      const wx = (e.clientX - rect.left - tr.x) / scale;
      const wy = (e.clientY - rect.top - tr.y) / scale;
      let hoverId: string | null = null;
      let bestDist = Infinity;
      for (const p of lay.nodes) {
        if (!cur.validTargetIds.has(p.item.id)) continue;
        if (
          wx >= p.x - CONNECT_SNAP_MARGIN &&
          wx <= p.x + p.w + CONNECT_SNAP_MARGIN &&
          wy >= p.y - CONNECT_SNAP_MARGIN &&
          wy <= p.y + p.h + CONNECT_SNAP_MARGIN
        ) {
          const dist = Math.hypot(wx - (p.x + p.w / 2), wy - (p.y + p.h / 2));
          if (dist < bestDist) {
            bestDist = dist;
            hoverId = p.item.id;
          }
        }
      }
      const nextState: ConnectDragState = { ...cur, moved, curX: wx, curY: wy, hoverTargetId: hoverId };
      connectingRef.current = nextState;
      setConnecting(nextState);
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (connectCleanupRef.current === cleanup) connectCleanupRef.current = null;
    };
    const finish = (e: PointerEvent, commit: boolean) => {
      const cur = connectingRef.current;
      if (!cur || e.pointerId !== cur.pointerId) return;
      cleanup();
      connectingRef.current = null;
      setConnecting(null);
      suppressNextNodeClickRef.current = true;
      queueMicrotask(() => {
        suppressNextNodeClickRef.current = false;
      });
      if (commit && cur.hoverTargetId) {
        const targetNode = layoutRef.current?.nodesById.get(cur.hoverTargetId)?.item;
        const targetAsgnId = targetNode?.node.assignmentId;
        if (targetAsgnId) {
          void connectDepRef.current(cur.sourceAsgnId, targetAsgnId);
        }
      } else if (commit && !cur.moved && cur.validTargetIds.size > 0) {
        // Gentle tap/click on a port enters effortless 1-tap connect mode (mobile & desktop friendly).
        setInspectorOpen(false);
        setDrawerExpanded(false);
        setTapConnect({
          sourceNodeId: cur.sourceNodeId,
          sourceAsgnId: cur.sourceAsgnId,
          validTargetIds: cur.validTargetIds,
        });
      }
    };
    const onUp = (e: PointerEvent) => finish(e, true);
    const onCancel = (e: PointerEvent) => finish(e, false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    connectCleanupRef.current = cleanup;
  }, []);

  const startTapConnectFromNode = useCallback(
    (sourceNodeId: string) => {
      if (!graph) return;
      const source = graph.nodesById.get(sourceNodeId);
      const sourceAsgnId = source?.node.assignmentId;
      if (!sourceAsgnId) return;
      const validTargets = computeValidConnectTargets(graph, sourceNodeId);
      if (validTargets.size === 0) return;
      setInspectorOpen(false);
      setDrawerExpanded(false);
      setSelectedId(sourceNodeId);
      setTapConnect({ sourceNodeId, sourceAsgnId, validTargetIds: validTargets });
      fitToView(true, false);
    },
    [fitToView, graph],
  );

  const replyCrossQuestion = useCallback(
    async (questionId: string, reply: string): Promise<boolean> => {
      const res = await runCommand(host, "agent.reply", { questionId, reply });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return false;
      }
      api.overlays.toast(t("orch.replied"), { kind: "ok" });
      refresh();
      return true;
    },
    [host, api.overlays, t, refresh],
  );

  const focusListRow = useCallback(
    (id: string) => {
      setExpandedListIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      requestAnimationFrame(() => {
        const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id;
        const row = stageRef.current?.querySelector<HTMLElement>(`[data-graph-list-id="${escaped}"]`);
        row?.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "nearest" });
      });
    },
    [reducedMotion],
  );

  const reconnectPeer = useCallback(
    async (hostId: string) => {
      if (mountedRef.current) setBusyAction(`peer:${hostId}`);
      try {
        await api.host.client.peerHosts?.test(hostId);
        if (mountedRef.current) refresh();
      } catch (err) {
        api.overlays.toast(formatUserError(err), { kind: "err" });
      } finally {
        if (mountedRef.current) {
          setBusyAction((cur) => (cur === `peer:${hostId}` ? null : cur));
        }
      }
    },
    [api.host.client.peerHosts, api.overlays, refresh],
  );

  const inspectorActions: GraphInspectorActions = useMemo(
    () => ({
      busyAction,
      live,
      onSelectNode: (id, shouldPan) => {
        setSelectedId(id);
        setInspectorOpen(true);
        if (effectiveMode === "list") {
          focusListRow(id);
        } else if (shouldPan) {
          panToNode(id, true);
        }
      },
      onOpenAgent: (agentId) => {
        const dest = api.ui.getState().dest === "companion" ? "companion" : "workbench";
        api.openTab(agentKey(agentId), { dest, beside: paneId ? { paneId } : true });
      },
      onOpenFile: (targetWs, path, line) => {
        openWorkspaceFile(api, {
          workspaceId: targetWs,
          path,
          ...(line !== undefined ? { line } : {}),
          ...(paneId ? { paneId } : {}),
        });
      },
      onOpenDiff: (targetWs, path) => {
        const dest = api.ui.getState().dest === "companion" ? "companion" : "workbench";
        api.openTab(diffKey(targetWs, "unstaged", path), { dest, beside: paneId ? { paneId } : true });
      },
      onCompareWorktree: host.client.worktreeDiff
        ? (baseWsId, targetWsId) => {
            const dest = api.ui.getState().dest === "companion" ? "companion" : "workbench";
            api.openTab(wtDiffKey(baseWsId, targetWsId), { dest, beside: paneId ? { paneId } : true });
          }
        : undefined,
      onDeliverWorktree: (targetWsId) => {
        const targetWs = api.host.getState().workspaces.find((w) => w.id === targetWsId);
        if (targetWs) {
          void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeMergeDialog(api, targetWs));
        }
      },
      onOpenWorkspace: (targetWsId) => {
        api.ui.getState().set(() => ({ ws: targetWsId }));
      },
      onOpenLink: (url) => {
        openWorkspaceFileLink(api, { href: url, beside: paneId ? { paneId } : true });
      },
      onApproveGate: approveGate,
      onReconcile: reconcileTask,
      onRetry: retryTask,
      onCancel: cancelTask,
      onUpdateNode: companionMetaByNodeId.size === 0 ? updateGraphNode : undefined,
      onConnectDependency: companionMetaByNodeId.size === 0 ? connectDependency : undefined,
      onDisconnectDependency: companionMetaByNodeId.size === 0 ? disconnectDependency : undefined,
      onOpenAddDownstream:
        companionMetaByNodeId.size === 0
          ? (anchor, sourceAsgnId) => openAddNodeOverlay(anchor, [sourceAsgnId])
          : undefined,
      onStartConnect: companionMetaByNodeId.size === 0 ? startTapConnectFromNode : undefined,
      onReplyQuestion: replyCrossQuestion,
      onAnswerPermission: async (agentId, requestId, optionId) => {
        const res = await runCommand(host, "agent.answer", {
          agentId,
          requestId,
          answer: { kind: "permission", optionId },
        });
        if (res.error) api.overlays.toast(res.error, { kind: "err" });
        else refresh();
      },
      onAnswerQuestion: async (agentId, requestId, answers) => {
        const res = await runCommand(host, "agent.answer", {
          agentId,
          requestId,
          answer: { kind: "question", answers },
        });
        if (res.error) api.overlays.toast(res.error, { kind: "err" });
        else refresh();
      },
      onReconnectPeer: reconnectPeer,
    }),
    [
      busyAction,
      live,
      effectiveMode,
      focusListRow,
      panToNode,
      api,
      paneId,
      host,
      refresh,
      approveGate,
      reconcileTask,
      retryTask,
      cancelTask,
      companionMetaByNodeId.size,
      updateGraphNode,
      connectDependency,
      disconnectDependency,
      openAddNodeOverlay,
      startTapConnectFromNode,
      replyCrossQuestion,
      reconnectPeer,
    ],
  );

  const jumpNextBlocker = useCallback(() => {
    if (!graph || graph.blockingNodeIds.length === 0) return;
    const idx = blockerCursor % graph.blockingNodeIds.length;
    const targetId = graph.blockingNodeIds[idx];
    setBlockerCursor((c) => c + 1);
    if (!targetId) return;
    const targetNode = graph.nodesById.get(targetId);
    setSelectedId(targetId);
    setInspectorOpen(true);
    setDrawerExpanded(Boolean(targetNode && needsInspectorDetails(targetNode)));
    if (effectiveMode === "canvas") panToNode(targetId, true);
    else focusListRow(targetId);
  }, [graph, blockerCursor, effectiveMode, panToNode, focusListRow]);

  const zoomBy = useCallback(
    (factor: number) => {
      const cx = viewportSize.w > 0 ? viewportSize.w / 2 : 300;
      const cy = viewportSize.h > 0 ? viewportSize.h / 2 : 240;
      const cur = canvasGesture.transform;
      const targetScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, Math.round(cur.scale * factor * 100) / 100));
      const safeCur = cur.scale > 0 ? cur.scale : 1;
      const contentX = (cx - cur.x) / safeCur;
      const contentY = (cy - cur.y) / safeCur;
      triggerCameraGlide({
        scale: targetScale,
        x: Math.round(cx - contentX * targetScale),
        y: Math.round(cy - contentY * targetScale),
      });
    },
    [viewportSize.w, viewportSize.h, canvasGesture.transform, triggerCameraGlide],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        (e.target as HTMLElement | null)?.isContentEditable ||
        (e.key !== "Escape" && e.target instanceof Element && e.target.closest(".graph-inspector"))
      ) {
        return;
      }
      if (effectiveMode === "canvas") {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          zoomBy(1.18);
          return;
        }
        if (e.key === "-") {
          e.preventDefault();
          zoomBy(1 / 1.18);
          return;
        }
        if (e.key === "0") {
          e.preventDefault();
          fitToView(true);
          return;
        }
      }
      if (e.key === "Escape") {
        if (api.overlays.hasOverlay()) return;
        if (tapConnect) setTapConnect(null);
        else if (criticalSpotlight) setCriticalSpotlight(false);
        else if (!wideInspectorMode && drawerExpanded) setDrawerExpanded(false);
        else if (inspectorOpen) {
          setInspectorOpen(false);
          setSelectedId(null);
        }
        return;
      }
      if (!layout || !selected) return;
      const curPos = layout.nodesById.get(selected.id);
      if (!curPos) return;
      const isLR = orientation === "lr";
      const nextLayerKey = isLR ? "ArrowRight" : "ArrowDown";
      const prevLayerKey = isLR ? "ArrowLeft" : "ArrowUp";
      const nextSibKey = isLR ? "ArrowDown" : "ArrowRight";
      const prevSibKey = isLR ? "ArrowUp" : "ArrowLeft";

      let candidateId: string | null = null;
      if (e.key === nextLayerKey || e.key === prevLayerKey) {
        const delta = e.key === nextLayerKey ? 1 : -1;
        const targetLayer = layout.nodes.filter((n) => n.layer === curPos.layer + delta);
        if (targetLayer.length > 0) {
          targetLayer.sort(
            (a, b) =>
              Math.abs((isLR ? a.y : a.x) - (isLR ? curPos.y : curPos.x)) -
              Math.abs((isLR ? b.y : b.x) - (isLR ? curPos.y : curPos.x)),
          );
          candidateId = targetLayer[0]?.item.id ?? null;
        }
      } else if (e.key === nextSibKey || e.key === prevSibKey) {
        const delta = e.key === nextSibKey ? 1 : -1;
        const sameLayer = layout.nodes.filter((n) => n.layer === curPos.layer).sort((a, b) => a.order - b.order);
        const idx = sameLayer.findIndex((n) => n.item.id === selected.id);
        candidateId = sameLayer[idx + delta]?.item.id ?? null;
      }
      if (candidateId) {
        e.preventDefault();
        setSelectedId(candidateId);
        if (effectiveMode === "canvas") panToNode(candidateId, true);
      }
    },
    [
      effectiveMode,
      zoomBy,
      fitToView,
      api.overlays,
      tapConnect,
      criticalSpotlight,
      wideInspectorMode,
      drawerExpanded,
      inspectorOpen,
      layout,
      selected,
      orientation,
      panToNode,
    ],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-attach keydown listener once stageRef mounts when hasDag becomes true
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    el.addEventListener("keydown", handleKeyDown);
    return () => el.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown, hasDag]);

  // Loading / Error / Empty states
  if (loading && !mergedDag) {
    return <SurfacePending />;
  }

  if (graphRes.error && !mergedDag) {
    return (
      <div className="stage-empty">
        <EmptyState
          surface="stage"
          scene="error"
          tone="error"
          title={t("graph.title")}
          body={graphRes.error}
          actions={
            <button type="button" className="btn sm" disabled={!live} onClick={refresh}>
              {t("common.retry")}
            </button>
          }
        />
      </div>
    );
  }

  if (!graph || !layout || graph.nodes.length === 0) {
    return (
      <div className="stage-empty">
        <EmptyState surface="stage" scene="agent-tree" title={t("graph.title")} body={t("graph.empty")} />
      </div>
    );
  }

  const rootWorkspaceId = graph.rootId ? (graph.nodesById.get(graph.rootId)?.node.workspaceId ?? null) : null;
  const blockerCount = graph.blockingNodeIds.length;
  const gatesSatisfied = graph.acceptanceGates.filter((g) => g.satisfied).length;
  const { counts } = graph;
  const remainingMuted = Math.max(0, counts.total - counts.done - counts.running - counts.blocked - counts.failed);
  const zoomPercent = Math.round(canvasGesture.transform.scale * 100);
  const confirmGateCount = graph.nodes.filter(
    (n) => n.displayStatus === "pending_gate" && Boolean(n.assignment?.graphConfirmGate || n.node.graphConfirmGate),
  ).length;
  const pendingGateCount = graph.nodes.filter((n) => n.displayStatus === "pending_gate").length;
  const showLaunchGraphBtn = live && (confirmGateCount > 0 || pendingGateCount >= 2);
  const canEditGraph = live && companionMetaByNodeId.size === 0 && Boolean(rootWorkspaceId || wsId);
  const hasAnyEditableTarget = canEditGraph && graph.nodes.some((n) => isEditableUnlaunchedNode(n));

  const rubberBandEnd = (() => {
    if (!connecting) return null;
    if (connecting.hoverTargetId) {
      const targetPos = layout.nodesById.get(connecting.hoverTargetId);
      if (targetPos) {
        return orientation === "lr"
          ? { x: targetPos.x, y: targetPos.y + targetPos.h / 2, snapped: true }
          : { x: targetPos.x + targetPos.w / 2, y: targetPos.y, snapped: true };
      }
    }
    return { x: connecting.curX, y: connecting.curY, snapped: false };
  })();

  // Ambient botanical origin halo position
  const rootPos = graph.rootId ? layout.nodesById.get(graph.rootId) : layout.nodes[0];
  const ambientX = rootPos ? rootPos.x + rootPos.w / 2 : 160;
  const ambientY = rootPos ? rootPos.y + rootPos.h / 2 : 160;

  // Compute dot-grid sync variables for tactile pan/zoom feedback
  const gridStep = Math.max(12, Math.round(22 * canvasGesture.transform.scale * 10) / 10);
  const gridBgStyle = {
    "--graph-grid-step": `${gridStep}px`,
    "--graph-grid-x": `${Math.round(canvasGesture.transform.x)}px`,
    "--graph-grid-y": `${Math.round(canvasGesture.transform.y)}px`,
  } as CSSProperties;

  // Classify edges into paint z-layers so active/critical/lineage curves always glide cleanly on top
  const classifyEdge = (re: RoutedGraphEdge) => {
    const filterDimmed = !visibleIdSet.has(re.edge.from) || !visibleIdSet.has(re.edge.to);
    const critDimmed = criticalSpotlight && !re.edge.isCritical;
    const inLineage = Boolean(lineage && lineage.edgeKeys.has(re.edge.key));
    const lineageDimmed = Boolean(lineage && !inLineage && !criticalSpotlight);
    const dimmed = filterDimmed || critDimmed || lineageDimmed;
    const emphasized =
      !dimmed && (inLineage || (criticalSpotlight && re.edge.isCritical) || (!lineage && re.edge.isCritical));
    return { dimmed, emphasized, inLineage };
  };

  const sortedEdges = [...layout.edges].sort((a, b) => {
    const ca = classifyEdge(a);
    const cb = classifyEdge(b);
    const score = (re: RoutedGraphEdge, c: ReturnType<typeof classifyEdge>) =>
      (c.dimmed ? 0 : 10) + (re.isSkipLayer ? 0 : 4) + (c.emphasized ? 20 : 0) + (re.edge.isCritical ? 6 : 0);
    return score(a, ca) - score(b, cb);
  });

  const compactBar = stageWidth > 0 && stageWidth < 460;
  const showGatesInBar =
    graph.acceptanceGates.length > 0 && !showLaunchGraphBtn && (stageWidth === 0 || stageWidth >= 560);
  const sheetObstructingHud = (!wideInspectorMode || mobile) && inspectorOpen && Boolean(selected);

  const markerForEdge = (re: RoutedGraphEdge, dimmed: boolean, emphasized: boolean): string => {
    if (dimmed) return `url(#${markerUid}-dim)`;
    if (re.edge.isCritical || emphasized) return `url(#${markerUid}-crit)`;
    if (re.edge.flowState === "blocked") return `url(#${markerUid}-att)`;
    if (re.edge.flowState === "satisfied") return `url(#${markerUid}-ok)`;
    if (re.edge.flowState === "active") return `url(#${markerUid}-crit)`;
    return `url(#${markerUid}-base)`;
  };

  return (
    <div ref={stageRef} className="graph-stage" data-mode={effectiveMode} data-orient={orientation} tabIndex={-1}>
      {graphRes.refreshing ? <div className="swr-bar" aria-hidden="true" /> : null}

      {/* Single-row calm top bar — progress summary + on-demand popovers */}
      <header ref={barRef} className="graph-bar">
        <div className="graph-bar-left">
          <div
            className="graph-progress-pill"
            title={
              graph.suiteName
                ? `${graph.suiteName}${graph.orchestration ? ` · ${graph.orchestration.mode}` : ""}`
                : undefined
            }
          >
            {counts.total > 0 ? (
              <span className="orch-progress-track graph-mini-track" aria-hidden="true">
                {counts.done > 0 ? (
                  <span className="orch-progress-seg is-ok" style={{ flexGrow: counts.done }} />
                ) : null}
                {counts.running > 0 ? (
                  <span className="orch-progress-seg is-run" style={{ flexGrow: counts.running }} />
                ) : null}
                {counts.blocked > 0 ? (
                  <span className="orch-progress-seg is-att" style={{ flexGrow: counts.blocked }} />
                ) : null}
                {counts.failed > 0 ? (
                  <span className="orch-progress-seg is-err" style={{ flexGrow: counts.failed }} />
                ) : null}
                {remainingMuted > 0 ? (
                  <span className="orch-progress-seg is-muted" style={{ flexGrow: remainingMuted }} />
                ) : null}
              </span>
            ) : null}
            <span className="graph-progress-label num">
              {compactBar && (!mobile || showLaunchGraphBtn)
                ? `${counts.done}/${counts.total}`
                : t("graph.progress", { done: counts.done, total: counts.total })}
            </span>
            {graph.suiteName ? <span className="graph-suite-name mono ell">{graph.suiteName}</span> : null}
          </div>

          {showLaunchGraphBtn ? (
            <button
              type="button"
              className="btn xs primary graph-launch-btn"
              disabled={busyAction !== null}
              aria-busy={busyAction === `launch:${coordinationId}` || undefined}
              onClick={() => void launchGraphAll()}
            >
              {busyAction === `launch:${coordinationId}` ? <span className="spin" /> : <Icon name="play" cls="xs" />}
              <span>
                {confirmGateCount > 0 ? t("orch.confirmAndRun") : t("orch.confirmAndRunCount", { n: pendingGateCount })}
              </span>
            </button>
          ) : null}

          {blockerCount > 0 && confirmGateCount === 0 && !compactBar ? (
            <button
              type="button"
              className="orch-pill is-att graph-blocker-jump"
              data-tip={t("graph.jumpBlocker")}
              onClick={jumpNextBlocker}
            >
              <Icon name="shield" cls="xs" />
              <span>{t("graph.blockers", { n: blockerCount })}</span>
            </button>
          ) : null}

          {showGatesInBar ? (
            <button
              type="button"
              className={`graph-bar-pill${gatesSatisfied === graph.acceptanceGates.length ? " is-ok" : " is-att"}${openPop === "gates" ? " is-open" : ""}`}
              aria-expanded={openPop === "gates"}
              aria-haspopup="dialog"
              onClick={(e) => {
                setOpenPop("gates");
                api.overlays.popover(
                  e.currentTarget,
                  () => (
                    <section
                      className="graph-pop-gates"
                      aria-label={t("graph.gates", { done: gatesSatisfied, total: graph.acceptanceGates.length })}
                    >
                      {graph.acceptanceGates.map((g) => (
                        <div key={g.id} className={`graph-pop-gate${g.satisfied ? " is-ok" : " is-att"}`}>
                          <Icon name={g.satisfied ? "check" : "shield"} cls="xs" />
                          <div className="graph-pop-gate-copy">
                            <span>{g.description}</span>
                            {g.reason ? <small>{g.reason}</small> : null}
                          </div>
                        </div>
                      ))}
                    </section>
                  ),
                  {
                    side: "bottom",
                    align: "start",
                    cls: "graph-pop",
                    role: "dialog",
                    toggle: true,
                    onClose: () => setOpenPop((cur) => (cur === "gates" ? null : cur)),
                  },
                );
              }}
            >
              <Icon name="checks" cls="xs" />
              <span className="num">
                {t("graph.gates", { done: gatesSatisfied, total: graph.acceptanceGates.length })}
              </span>
            </button>
          ) : null}
        </div>

        <div className="graph-bar-right">
          {canEditGraph ? (
            <button
              type="button"
              className={`graph-bar-pill graph-add-btn${openPop === "addNode" ? " is-open" : ""}`}
              disabled={busyAction !== null}
              aria-expanded={openPop === "addNode"}
              aria-haspopup="dialog"
              aria-label={t("graph.addNode")}
              data-tip={t("graph.addNode")}
              onClick={(e) => openAddNodeOverlay(e.currentTarget)}
            >
              <Icon name="plus" cls={mobile ? "sm" : "xs"} />
              <span className="graph-bar-pill-lbl">{t("graph.addNode")}</span>
            </button>
          ) : null}

          <button
            type="button"
            className={`graph-bar-pill${activeFilterCount > 0 ? " is-filtered" : ""}${openPop === "filters" ? " is-open" : ""}`}
            aria-expanded={openPop === "filters"}
            aria-haspopup="dialog"
            aria-label={t("dest.filter")}
            data-tip={t("dest.filter")}
            onClick={(e) => {
              setOpenPop("filters");
              api.overlays.popover(
                e.currentTarget,
                (close) => (
                  <GraphFilterPopoverContent
                    initialFilter={filter}
                    initialArchFilter={archFilter}
                    initialHostFilter={hostFilter}
                    presentArchetypes={presentArchetypes}
                    presentHosts={presentHosts}
                    degradedPeers={degradedPeers}
                    acceptanceGates={!showGatesInBar ? graph.acceptanceGates : undefined}
                    onFilterChange={setFilter}
                    onArchFilterChange={setArchFilter}
                    onHostFilterChange={setHostFilter}
                    onResetAll={resetAllFilters}
                    onReconnectPeer={reconnectPeer}
                    close={close}
                  />
                ),
                {
                  side: "bottom",
                  align: "end",
                  cls: "graph-pop",
                  role: "dialog",
                  toggle: true,
                  onClose: () => setOpenPop((cur) => (cur === "filters" ? null : cur)),
                },
              );
            }}
          >
            <Icon name="sliders" cls={mobile ? "sm" : "xs"} />
            <span className="graph-bar-pill-lbl">{t("dest.filter")}</span>
            {activeFilterCount > 0 ? <span className="graph-filter-badge num">{activeFilterCount}</span> : null}
          </button>

          <button
            type="button"
            className="ibtn sm"
            aria-label={effectiveMode === "canvas" ? t("graph.view.list") : t("graph.view.canvas")}
            data-tip={effectiveMode === "canvas" ? t("graph.view.list") : t("graph.view.canvas")}
            aria-pressed={effectiveMode === "list"}
            onClick={() => setUserViewMode(effectiveMode === "canvas" ? "list" : "canvas")}
          >
            <Icon name={effectiveMode === "canvas" ? "list" : "diagram"} cls="sm" />
          </button>

          <button
            type="button"
            className="ibtn sm graph-bar-refresh"
            aria-label={t("right.refresh")}
            data-tip={t("right.refresh")}
            disabled={!live}
            onClick={() => void refresh()}
          >
            <Icon name="reload" cls={`sm${graphRes.refreshing ? " spin-ic" : ""}`} />
          </button>
        </div>
      </header>

      {graphRes.error ? (
        <div className="preview-banner preview-error-bar" role="alert">
          <Icon name="info" cls="sm" />
          <span className="preview-banner-text">{graphRes.error}</span>
          <button type="button" className="btn xs ghost" disabled={!live} onClick={refresh}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <div className="graph-body" style={{ "--graph-inspector-width": `${inspectorWidth}px` } as CSSProperties}>
        {effectiveMode === "canvas" ? (
          <div
            data-gesture-lock="all"
            ref={viewportRef}
            className={`graph-canvas-viewport${canvasGesture.dragging ? " is-dragging" : ""}${connecting || tapConnect ? " is-connecting" : ""}${confirmGateCount > 0 ? " is-draft-stage" : ""}`}
            style={{ ...gridBgStyle, touchAction: "none" }}
            onPointerDown={(e) => {
              const interactivePort = (e.target as HTMLElement | null)?.closest<HTMLElement>(
                "[data-connect-port], .graph-edge-unlink, .graph-edge-unlink-pill",
              );
              if (interactivePort) return;
              const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>("[data-graph-node-id]");
              const hud = (e.target as HTMLElement | null)?.closest<HTMLElement>(
                ".graph-hud, .graph-minimap, .graph-canvas-whisper",
              );
              if (hud) return;
              if (getInputModality().keyboardMode !== "virtual") {
                stageRef.current?.focus({ preventScroll: true });
              }
              tappedNodeIdRef.current = btn?.dataset.graphNodeId ?? null;
              suppressNextNodeClickRef.current = false;
              setCameraAnimating(false);
              canvasGesture.onPointerDown(e);
            }}
            onPointerMove={canvasGesture.onPointerMove}
            onPointerUp={canvasGesture.onPointerUp}
            onPointerCancel={(e) => {
              tappedNodeIdRef.current = null;
              suppressNextNodeClickRef.current = false;
              canvasGesture.onPointerCancel(e);
            }}
          >
            {/* World layer transformed smoothly via GPU translate3d + scale */}
            <div
              className={`graph-canvas${cameraAnimating ? " is-animating" : ""}`}
              style={{
                width: layout.width,
                height: layout.height,
                transform: `translate3d(${canvasGesture.transform.x}px, ${canvasGesture.transform.y}px, 0) scale(${canvasGesture.transform.scale})`,
                transformOrigin: "0 0",
              }}
            >
              {/* Soft organic botanical atmosphere aura around root origin */}
              <div className="graph-origin-aura" aria-hidden="true" style={{ left: ambientX, top: ambientY }} />

              {/* Layered organic SVG Bézier edges with rounded arrowheads and active flow pulses */}
              <svg
                className="graph-edges"
                width={layout.width}
                height={layout.height}
                viewBox={`0 0 ${layout.width} ${layout.height}`}
                aria-hidden="true"
              >
                <defs>
                  {(
                    [
                      ["base", "graph-marker-base"],
                      ["crit", "graph-marker-crit"],
                      ["ok", "graph-marker-ok"],
                      ["att", "graph-marker-att"],
                      ["dim", "graph-marker-dim"],
                    ] as const
                  ).map(([suffix, cls]) => (
                    <marker
                      key={suffix}
                      id={`${markerUid}-${suffix}`}
                      viewBox="0 0 10 10"
                      refX="9.4"
                      refY="5"
                      markerWidth="7"
                      markerHeight="7"
                      orient="auto-start-reverse"
                      markerUnits="userSpaceOnUse"
                    >
                      <path
                        d="M 2 2.2 L 7.2 5 L 2 7.8"
                        fill="none"
                        className={cls}
                        strokeWidth="1.65"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </marker>
                  ))}
                </defs>

                {sortedEdges.map((re) => {
                  const { dimmed, emphasized } = classifyEdge(re);
                  const markerEnd = markerForEdge(re, dimmed, emphasized);
                  return (
                    <path
                      key={re.edge.key}
                      d={re.d}
                      markerEnd={markerEnd}
                      className={`graph-edge is-${re.edge.kind} is-flow-${re.edge.flowState}${re.edge.isCritical ? " is-crit" : ""}${re.isSkipLayer ? " is-skip" : ""}${emphasized ? " is-emph" : ""}${dimmed ? " is-dim" : ""}`}
                    />
                  );
                })}
                {connecting && rubberBandEnd ? (
                  <path
                    d={buildRubberBandPath(
                      connecting.startX,
                      connecting.startY,
                      rubberBandEnd.x,
                      rubberBandEnd.y,
                      orientation,
                    )}
                    markerEnd={rubberBandEnd.snapped ? `url(#${markerUid}-ok)` : `url(#${markerUid}-crit)`}
                    className={`graph-edge-wire${rubberBandEnd.snapped ? " is-snapped" : ""}`}
                  />
                ) : null}
              </svg>

              {showFlow &&
                sortedEdges.map((re) => {
                  const { edge } = re;
                  const target = graph.nodesById.get(edge.to);
                  if (!target?.isRunning || target.node.offline || classifyEdge(re).dimmed) return null;
                  if (edge.flowState !== "active" && !edge.isCritical) return null;
                  return <GraphEdgePulse key={edge.key} d={re.d} critical={edge.isCritical} />;
                })}

              {/* Minimalist midpoint controls on dependency edges: circular unlink button when editable, or quiet gate pill */}
              {layout.edges.map((re) => {
                if (re.edge.kind !== "depends_on") return null;
                const { dimmed, emphasized } = classifyEdge(re);
                const sourceNode = graph.nodesById.get(re.edge.from);
                const targetNode = graph.nodesById.get(re.edge.to);
                const isManualGate =
                  Boolean(targetNode?.node.gate === "human") &&
                  !targetNode?.assignment?.graphConfirmGate &&
                  !targetNode?.node.graphConfirmGate;
                const srcAsgnId = sourceNode?.node.assignmentId ?? null;
                const tgtAsgnId = targetNode?.node.assignmentId ?? null;
                const canUnlink = Boolean(
                  canEditGraph && targetNode && isEditableUnlaunchedNode(targetNode) && srcAsgnId && tgtAsgnId,
                );
                const isEndpointFocused =
                  hoveredId === re.edge.from ||
                  hoveredId === re.edge.to ||
                  selected?.id === re.edge.from ||
                  selected?.id === re.edge.to;
                if (canUnlink && srcAsgnId && tgtAsgnId) {
                  return (
                    <button
                      key={`lbl-${re.edge.key}`}
                      type="button"
                      className={`graph-edge-unlink-pill${emphasized || isEndpointFocused ? " is-emph" : ""}${dimmed ? " is-dim" : ""}`}
                      style={{ left: re.labelX, top: re.labelY }}
                      aria-label={t("graph.unlinkEdge")}
                      data-tip={t("graph.unlinkEdge")}
                      disabled={busyAction !== null}
                      onClick={(e) => {
                        e.stopPropagation();
                        void disconnectDependency(srcAsgnId, tgtAsgnId);
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  );
                }
                if (!isManualGate) return null;
                return (
                  <span
                    key={`lbl-${re.edge.key}`}
                    className={`graph-edge-pill is-gate${re.edge.isCritical ? " is-crit" : ""}${emphasized ? " is-emph" : ""}${dimmed ? " is-dim" : ""}`}
                    style={{ left: re.labelX, top: re.labelY }}
                  >
                    <Icon name="shield" cls="xs" />
                    <span>{t("graph.edge.gate")}</span>
                  </span>
                );
              })}

              {/* Sculpted concentric node cards */}
              {layout.nodes.map((pos) => {
                const { item } = pos;
                const { node, tone, isRoot, isRunning, isBlocked, isCritical, displayStatus } = item;
                const filterDimmed = !visibleIdSet.has(item.id);
                const critDimmed = criticalSpotlight && !isCritical;
                const inLineage = Boolean(lineage && lineage.nodeIds.has(item.id));
                const softRecede = Boolean(lineage && !inLineage && !criticalSpotlight && !isHoverTracing);
                const hoverDimmed = Boolean(lineage && !inLineage && !criticalSpotlight && isHoverTracing);
                const dimmed = filterDimmed || critDimmed || hoverDimmed;
                const isSelected = selected?.id === item.id;
                const isHovered = hoveredId === item.id;
                const companionMeta = companionMetaByNodeId.get(item.id) ?? null;
                const activeWire = connecting ?? tapConnect;
                const isConnectSource = activeWire?.sourceNodeId === item.id;
                const isConnectValid = Boolean(activeWire && activeWire.validTargetIds.has(item.id));
                const isConnectSnap = connecting?.hoverTargetId === item.id;
                const isConnectDim = Boolean(activeWire && !isConnectSource && !isConnectValid);
                const isConfirmGateNode =
                  displayStatus === "pending_gate" &&
                  Boolean(item.assignment?.graphConfirmGate || node.graphConfirmGate);
                const isUnlaunchedDraftNode = isEditableUnlaunchedNode(item);
                const showNodeElapsed = !mobile && !isUnlaunchedDraftNode && !(isRoot && displayStatus === "idle");
                const canStartConnect = Boolean(
                  hasAnyEditableTarget &&
                    canBeDependencySource(item) &&
                    node.assignmentId &&
                    computeValidConnectTargets(graph, item.id).size > 0,
                );

                const insightCopy =
                  item.insightKind === "offline"
                    ? t("graph.offlineHost")
                    : item.insightKind === "critical"
                      ? null
                      : item.insightText;

                return (
                  <button
                    key={item.id}
                    type="button"
                    data-graph-node-id={item.id}
                    aria-pressed={isSelected}
                    data-tone={tone}
                    data-staged={isConfirmGateNode ? "true" : undefined}
                    className={`graph-node${isRoot ? " is-root" : ""}${isSelected ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}${inLineage ? " is-lineage" : ""}${softRecede ? " is-recede" : ""}${isCritical ? " is-crit" : ""}${isBlocked && !isConfirmGateNode ? " is-blocked" : ""}${isRunning ? " is-running" : ""}${node.offline ? " is-offline" : ""}${dimmed || isConnectDim ? " is-dim" : ""}${isConnectValid ? " is-connect-valid" : ""}${isConnectSnap ? " is-connect-snap" : ""}${isConnectSource ? " is-connect-src" : ""}`}
                    style={
                      {
                        left: pos.x,
                        top: pos.y,
                        width: pos.w,
                        height: pos.h,
                        "--wave-i": pos.layer,
                      } as CSSProperties
                    }
                    onMouseEnter={() => {
                      if (mobile) return;
                      setHoveredId(item.id);
                      if (node.agentId) {
                        void api.host.loadConversation(node.agentId, { silent: true, prefetch: true });
                      }
                    }}
                    onMouseLeave={() => setHoveredId((cur) => (cur === item.id ? null : cur))}
                    onClick={(event) => {
                      // Pointer activation is owned by the viewport, including touch slop and pinch cancellation.
                      if (event.detail > 0 || suppressNextNodeClickRef.current) return;
                      if (getInputModality().keyboardMode !== "virtual") {
                        stageRef.current?.focus({ preventScroll: true });
                      }
                      selectCanvasNode(item.id);
                    }}
                    onDoubleClick={() => {
                      if (mobile) return;
                      if (node.agentId) {
                        const dest = api.ui.getState().dest === "companion" ? "companion" : "workbench";
                        api.openTab(agentKey(node.agentId), {
                          dest,
                          beside: paneId ? { paneId } : true,
                        });
                      } else if (companionMeta) {
                        openCompanionNode(item.id);
                      }
                    }}
                  >
                    {/* Tactile circular connection ports (drag output port to connect dependency) */}
                    {pos.hasInPort || isConnectValid ? (
                      <span
                        className={`graph-port is-in is-${tone}${isConnectValid ? " is-target" : ""}${isConnectSnap ? " is-snap" : ""}`}
                        aria-hidden="true"
                      />
                    ) : null}
                    {pos.hasOutPort || canStartConnect ? (
                      <span
                        className={`graph-port is-out is-${tone}${canStartConnect ? " is-connectable" : ""}${isConnectSource ? " is-dragging-port" : ""}`}
                        data-connect-port={canStartConnect ? "out" : undefined}
                        title={canStartConnect ? t("graph.connectDragHint") : undefined}
                        aria-hidden={!canStartConnect}
                        onPointerDown={
                          canStartConnect && node.assignmentId
                            ? (e) => {
                                const sourceAsgnId = node.assignmentId;
                                if (!sourceAsgnId) return;
                                e.stopPropagation();
                                e.preventDefault();
                                const validTargets = computeValidConnectTargets(graph, item.id);
                                if (validTargets.size === 0) return;
                                const sx = orientation === "lr" ? pos.x + pos.w : pos.x + pos.w / 2;
                                const sy = orientation === "lr" ? pos.y + pos.h / 2 : pos.y + pos.h;
                                startConnectDrag({
                                  pointerId: e.pointerId,
                                  sourceNodeId: item.id,
                                  sourceAsgnId,
                                  downClientX: e.clientX,
                                  downClientY: e.clientY,
                                  moved: false,
                                  startX: sx,
                                  startY: sy,
                                  curX: sx,
                                  curY: sy,
                                  validTargetIds: validTargets,
                                  hoverTargetId: null,
                                });
                              }
                            : undefined
                        }
                      />
                    ) : null}

                    {/* Running luminous top rim accent */}
                    {isRunning && !node.offline ? <span className="graph-node-shimmer" aria-hidden="true" /> : null}

                    {/* Band 1: Executor or Companion identity + title + status */}
                    <div className="graph-node-top">
                      <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
                        {companionMeta && companionMeta.kind !== "worker" ? (
                          <CompanionAvatar
                            appearance={companionMeta.companion?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                            state={isBlocked ? "waiting" : isRunning ? "running" : "idle"}
                            size={mobile ? 18 : 24}
                          />
                        ) : (
                          <ExecLogo executor={node.executor} />
                        )}
                        <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
                      </span>
                      <div className="graph-node-title-wrap">
                        <span className="graph-node-title ell" title={node.title}>
                          {node.title}
                        </span>
                        <div className="graph-node-subline">
                          <span className={`orch-pill is-${isConfirmGateNode ? "muted" : tone}`}>
                            {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                            {graphStatusLabel(t, displayStatus, isConfirmGateNode)}
                          </span>
                          {showNodeElapsed ? (
                            <GraphElapsed
                              startedAt={item.startedAt}
                              endedAt={item.endedAt}
                              fallbackMs={node.elapsedMs}
                              running={isRunning}
                            />
                          ) : null}
                        </div>
                      </div>
                    </div>

                    {/* Band 2: Concise primary context (max 2 quiet tags + attention counts) */}
                    {!mobile ? (
                      <div className="graph-node-meta">
                        {isRoot ? (
                          <span className="graph-root-tag">
                            <BrandEmblem size={10} variant="nav" />
                            <span>{t("graph.rootBadge")}</span>
                          </span>
                        ) : companionMeta ? (
                          <span className="orch-chip">
                            <Icon name="companion" cls="xs" />
                            <span>{t(companionProfileLabelKey(companionMeta.kind))}</span>
                          </span>
                        ) : node.profile ? (
                          <span className="orch-chip mono">{node.profile}</span>
                        ) : null}
                        {node.scope === "cross-host" && node.hostName ? (
                          <span className="orch-chip is-remote-host" title={node.hostName}>
                            <Icon name="server" cls="xs" />
                            <span>{node.hostName}</span>
                          </span>
                        ) : node.scope === "sibling-worktree" && node.branch ? (
                          <span className="orch-chip mono is-worktree" title={node.branch}>
                            <Icon name="branch" cls="xs" />
                            <span>{node.branch}</span>
                          </span>
                        ) : null}
                        {item.openQuestions.length > 0 ? (
                          <span className="graph-mini-badge is-att" title={t("graph.inspector.openQuestion")}>
                            <Icon name="comment" cls="xs" />
                            <span className="num">{item.openQuestions.length}</span>
                          </span>
                        ) : null}
                        {item.findingsCount > 0 ? (
                          <span
                            className={`graph-mini-badge${item.severeFindingsCount > 0 ? " is-err" : " is-muted"}`}
                            title={t("orch.findings", { n: item.findingsCount })}
                          >
                            <Icon name="info" cls="xs" />
                            <span className="num">{item.findingsCount}</span>
                          </span>
                        ) : null}
                      </div>
                    ) : null}

                    {/* Band 3: Grounded actionable whisper */}
                    {!mobile && insightCopy ? (
                      <div className={`graph-node-foot is-${item.insightKind ?? "muted"}`}>
                        {item.insightKind === "question" ? (
                          <Icon name="comment" cls="xs" />
                        ) : item.insightKind === "blocker" || item.insightKind === "offline" ? (
                          <Icon name="shield" cls="xs" />
                        ) : item.insightKind === "report" ? (
                          <Icon name="check" cls="xs" />
                        ) : null}
                        <span className="ell">{insightCopy}</span>
                      </div>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {/* Active-only frosted guidance pill during drag-to-connect or 1-tap connect (zero static banners!) */}
            {connecting ? (
              <div
                className={`graph-canvas-whisper${rubberBandEnd?.snapped ? " is-snapped" : ""}`}
                role="status"
                aria-live="polite"
              >
                <Icon name={rubberBandEnd?.snapped ? "check" : "link"} cls="xs" />
                <span>{rubberBandEnd?.snapped ? t("graph.connectDropHint") : t("graph.connectDragHint")}</span>
              </div>
            ) : tapConnect ? (
              <div className="graph-canvas-whisper is-interactive" role="status" aria-live="polite">
                <Icon name="link" cls="xs" />
                <span>{t("graph.connectTapHint")}</span>
                <button type="button" className="graph-whisper-cancel" onClick={() => setTapConnect(null)}>
                  {t("common.cancel")}
                </button>
              </div>
            ) : null}

            {/* Compact Floating Bottom-Left Camera Pill (quietly yields when bottom sheet is open) */}
            <div
              className={`graph-hud-stack${sheetObstructingHud ? " is-obstructed" : ""}`}
              inert={sheetObstructingHud}
            >
              {minimapEnabled ? (
                <GraphMinimap
                  layout={layout}
                  transform={canvasGesture.transform}
                  viewportW={viewportSize.w}
                  viewportH={viewportSize.h}
                  selectedId={selected?.id ?? null}
                  onPanTo={(worldX, worldY) => {
                    const s = canvasGesture.transform.scale || 1;
                    const availW = floatingInspectorVisible
                      ? Math.max(240, viewportSize.w - inspectorWidth - 20)
                      : viewportSize.w;
                    triggerCameraGlide(
                      {
                        scale: s,
                        x: Math.round(availW / 2 - worldX * s),
                        y: Math.round(viewportSize.h / 2 - worldY * s),
                      },
                      false,
                    );
                  }}
                />
              ) : null}

              <div className="graph-hud" role="toolbar" aria-label={t("graph.view.canvas")}>
                <button
                  type="button"
                  className="graph-hud-btn graph-hud-zoom-step"
                  aria-label={t("graph.hud.zoomOut")}
                  data-tip={t("graph.hud.zoomOut")}
                  onClick={() => zoomBy(1 / 1.18)}
                >
                  <Icon name="minus" cls="xs" />
                </button>
                <button
                  type="button"
                  className="graph-hud-pct num"
                  aria-label={t("graph.hud.fit")}
                  data-tip={t("graph.hud.fit")}
                  onClick={() => fitToView(true)}
                >
                  {zoomPercent}%
                </button>
                <button
                  type="button"
                  className="graph-hud-btn graph-hud-zoom-step"
                  aria-label={t("graph.hud.zoomIn")}
                  data-tip={t("graph.hud.zoomIn")}
                  onClick={() => zoomBy(1.18)}
                >
                  <Icon name="plus" cls="xs" />
                </button>
                <span className="graph-hud-sep" aria-hidden="true" />
                <button
                  type="button"
                  className="graph-hud-btn"
                  aria-label={orientation === "lr" ? t("graph.hud.layoutTb") : t("graph.hud.layoutLr")}
                  data-tip={orientation === "lr" ? t("graph.hud.layoutTb") : t("graph.hud.layoutLr")}
                  onClick={() => setUserOrientation(orientation === "lr" ? "tb" : "lr")}
                >
                  <Icon name={orientation === "lr" ? "arrowDown" : "arrowR"} cls="xs" />
                </button>
                {graph.criticalPathIds.length > 0 ? (
                  <button
                    type="button"
                    className={`graph-hud-btn${criticalSpotlight ? " is-active" : ""}`}
                    aria-pressed={criticalSpotlight}
                    aria-label={t("graph.hud.criticalOnly")}
                    data-tip={t("graph.hud.criticalOnly")}
                    onClick={() => setCriticalSpotlight((v) => !v)}
                  >
                    <Icon name="bolt" cls="xs" />
                  </button>
                ) : null}
                {canShowMinimap ? (
                  <button
                    type="button"
                    className={`graph-hud-btn${minimapEnabled ? " is-active" : ""}`}
                    aria-pressed={minimapEnabled}
                    aria-label={t("graph.hud.minimap")}
                    data-tip={t("graph.hud.minimap")}
                    onClick={() => setShowMinimap((v) => !v)}
                  >
                    <Icon name="pip" cls="xs" />
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          /* Clean Hierarchical Task List with vertical tree guides & inline collapsible details */
          <div className="graph-list">
            {hierarchicalList.length === 0 ? (
              <div className="graph-list-empty">
                <p>{t("graph.filterEmpty")}</p>
                <button type="button" className="btn sm" onClick={resetAllFilters}>
                  {t("graph.filterReset")}
                </button>
              </div>
            ) : (
              hierarchicalList.map(({ item, visualDepth, continuingGuides, isLastChild }) => {
                const { node, tone, isRoot, isRunning, isCritical, displayStatus } = item;
                const isSelected = selected?.id === item.id;
                const isExpanded = expandedListIds.has(item.id);
                const depNames = item.dependencyIds
                  .map((id) => graph.nodesById.get(id))
                  .filter((d): d is EnrichedGraphNode => Boolean(d));

                const toggleExpand = () => {
                  setSelectedId(item.id);
                  setExpandedListIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(item.id)) next.delete(item.id);
                    else next.add(item.id);
                    return next;
                  });
                };

                return (
                  <div
                    key={item.id}
                    data-graph-list-id={item.id}
                    className={`graph-list-row${visualDepth > 0 ? " is-nested" : ""}`}
                    style={{ "--g-depth": visualDepth } as CSSProperties}
                  >
                    {visualDepth > 0 ? (
                      <div className="graph-tree-guides" aria-hidden="true">
                        {buildTreeGuideColumns(visualDepth, continuingGuides).map((col) => (
                          <span
                            key={`${item.id}:col:${col.depth}`}
                            className={`graph-tree-col${col.isOwnBranch ? (isLastChild ? " is-elbow-last" : " is-elbow") : col.continues ? " is-line" : ""}`}
                          />
                        ))}
                      </div>
                    ) : null}

                    <article
                      className={`graph-list-card${isRoot ? " is-root" : ""}${isSelected ? " is-selected" : ""}${node.offline ? " is-offline" : ""}`}
                      data-tone={tone}
                    >
                      <div className="graph-list-top">
                        <button
                          type="button"
                          className="graph-list-main"
                          aria-expanded={isExpanded}
                          onClick={toggleExpand}
                        >
                          <div className="graph-node-top">
                            <span className={`graph-node-exec is-${tone}`} aria-hidden="true">
                              {(() => {
                                const companionMeta = companionMetaByNodeId.get(item.id);
                                return companionMeta && companionMeta.kind !== "worker" ? (
                                  <CompanionAvatar
                                    appearance={companionMeta.companion?.appearance ?? DEFAULT_COMPANION_APPEARANCE}
                                    state={item.isBlocked ? "waiting" : isRunning ? "running" : "idle"}
                                    size={24}
                                  />
                                ) : (
                                  <ExecLogo executor={node.executor} />
                                );
                              })()}
                              <span className={`orch-corner-dot is-${tone}${isRunning ? " is-pulse" : ""}`} />
                            </span>
                            <strong className="ell">{node.title}</strong>
                            <span className={`orch-pill is-${tone}`}>
                              {isRunning ? <span className="orch-dot-pulse" aria-hidden="true" /> : null}
                              {graphStatusLabel(
                                t,
                                displayStatus,
                                Boolean(item.assignment?.graphConfirmGate || node.graphConfirmGate),
                              )}
                            </span>
                            <GraphElapsed
                              startedAt={item.startedAt}
                              endedAt={item.endedAt}
                              fallbackMs={node.elapsedMs}
                              running={isRunning}
                            />
                          </div>

                          <div className="graph-node-meta">
                            {isRoot ? (
                              <span className="graph-root-tag">
                                <BrandEmblem size={10} variant="nav" />
                                <span>{t("graph.rootBadge")}</span>
                              </span>
                            ) : null}
                            {(() => {
                              const companionMeta = companionMetaByNodeId.get(item.id);
                              if (companionMeta) {
                                return (
                                  <span className="orch-chip">
                                    <Icon name="companion" cls="xs" />
                                    <span>{t(companionProfileLabelKey(companionMeta.kind))}</span>
                                  </span>
                                );
                              }
                              return node.profile ? <span className="orch-chip mono">{node.profile}</span> : null;
                            })()}
                            {node.branch ? (
                              <span
                                className={`orch-chip mono${node.scope === "sibling-worktree" ? " is-worktree" : ""}`}
                              >
                                <Icon name="branch" cls="xs" />
                                <span>{node.branch}</span>
                              </span>
                            ) : null}
                            {node.scope === "cross-host" && node.hostName ? (
                              <span className="orch-chip is-remote-host">
                                <Icon name="server" cls="xs" />
                                <span>{node.hostName}</span>
                              </span>
                            ) : null}
                            {isCritical ? <span className="graph-crit-tag">{t("graph.criticalPath")}</span> : null}
                            {depNames.map((d) => (
                              <span key={d.id} className="orch-chip is-dep-tag">
                                <Icon name="link" cls="xs" />
                                <span>
                                  {t("graph.dependsOn")}: {d.node.title}
                                </span>
                              </span>
                            ))}
                          </div>

                          {node.offline ? (
                            <p className="graph-node-foot is-offline">{t("graph.offlineHost")}</p>
                          ) : item.insightText && !isExpanded ? (
                            <p className={`graph-node-foot is-${item.insightKind ?? "muted"}`}>{item.insightText}</p>
                          ) : null}
                        </button>

                        <div className="graph-list-acts">
                          {(() => {
                            const companionMeta = companionMetaByNodeId.get(item.id);
                            return companionMeta && !node.agentId && !item.assignment ? (
                              <button
                                type="button"
                                className="ibtn sm"
                                aria-label={t(companionProfileLabelKey(companionMeta.kind))}
                                data-tip={t(companionProfileLabelKey(companionMeta.kind))}
                                onClick={() => openCompanionNode(item.id)}
                              >
                                <Icon name="companion" cls="xs" />
                              </button>
                            ) : null;
                          })()}
                          <GraphNodeActions
                            item={item}
                            graph={graph}
                            rootWorkspaceId={rootWorkspaceId}
                            actions={inspectorActions}
                            size="xs"
                          />
                          <button
                            type="button"
                            className="ibtn sm graph-list-chev"
                            aria-label={isExpanded ? t("graph.inspector.close") : t("graph.inspector.open")}
                            aria-expanded={isExpanded}
                            onClick={toggleExpand}
                          >
                            <Icon name="chev" cls={`chv xs${isExpanded ? " open" : ""}`} />
                          </button>
                        </div>
                      </div>

                      <Collapsible open={isExpanded}>
                        <div className="graph-list-detail">
                          <GraphInspectorBody item={item} graph={graph} actions={inspectorActions} />
                        </div>
                      </Collapsible>
                    </article>
                  </div>
                );
              })
            )}
          </div>
        )}
        {/* Keep the inspector outside the canvas pan/zoom and touch-action boundary. */}
        {effectiveMode === "canvas" && inspectorOpen && selected ? (
          <GraphInspectorPanel
            item={selected}
            graph={graph}
            mode={wideInspectorMode ? "floating" : "sheet"}
            expanded={drawerExpanded}
            onToggleExpanded={() => setDrawerExpanded((v) => !v)}
            onClose={() => {
              setInspectorOpen(false);
              setDrawerExpanded(false);
              setSelectedId(null);
              if (wideInspectorMode && !mobile) fitToView(true, false);
            }}
            actions={inspectorActions}
          />
        ) : null}
      </div>
    </div>
  );
}
