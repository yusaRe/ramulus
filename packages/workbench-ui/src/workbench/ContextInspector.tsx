// Split-pane L1 + L2 Detailed Context Inspector (`context:<agentId|workspaceId>`):
// Progressive disclosure grounded in real Host data (`/api/agents/:id/context-detail`):
// L1 Executive window & interactive segmented composition bar -> L2 Startup rules (expandable drawers),
// Capabilities (Skill popovers + MCP/Hook drawers), Turn trajectory sparkline, Filterable Top consumers
// (click-to-jump in adjacent Conversation pane), and Interactive Scope guardrails.
import {
  type AgentContextDetail,
  type ContextConsumerItem,
  type ContextConsumerKind,
  type ContextInstructionSource,
  type ContextInstructionSourceKind,
  type ContextTurnPoint,
  type ExecutorInfo,
  type Project,
  pendingFollowUps,
  resolveLibraryTarget,
  type Workspace,
} from "@ramulus/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, Icon, type IconName } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { ProjectAvatar, WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import { ReloadButton, useReloadFeedback } from "../ui/ReloadButton.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { copyAgentContext, writeClipboardText } from "./actions.tsx";
import { formatCompaction, formatCompactToast } from "./ContextRing.tsx";
import { agentKey, fileKey } from "./keys.ts";
import { useAgentLabel } from "./labels.ts";
import { requestConversationJump } from "./model/conversation-jump.ts";
import { PERM_ICON } from "./PermPicker.tsx";
import "./context-inspector.css";

type SegmentId = "instructions" | "carried" | "conversation" | "tools" | "external";
type ConsumerFilter = "all" | "tools" | "files" | "chat";
type PulseTarget = "rules" | "timeline" | null;

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function fmtCost(usd: number): string {
  if (usd < 0.0001) return "<$0.0001";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function fmtClockTime(ts: number, locale?: string): string {
  try {
    return new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function sourceIcon(kind: ContextInstructionSourceKind): IconName {
  switch (kind) {
    case "engine_system_prompt":
      return "mark";
    case "skill_catalog":
      return "suites";
    case "extra_instructions":
      return "article";
    case "tool_schemas":
      return "wrench";
    case "l0_guidance":
      return "sparkles";
    case "global_native_file":
      return "globe";
    case "workspace_file":
      return "file";
    case "suite":
      return "suites";
    case "profile":
      return "user";
    default:
      return "article";
  }
}

function consumerIcon(kind: ContextConsumerKind): IconName {
  switch (kind) {
    case "tool_output":
      return "term";
    case "file_mention":
      return "file";
    case "attachment":
      return "clip";
    case "carried_context":
      return "branch";
    case "user_message":
      return "comment";
    default:
      return "sparkles";
  }
}

function consumerBucket(kind: ContextConsumerKind): Exclude<ConsumerFilter, "all"> {
  if (kind === "tool_output") return "tools";
  if (kind === "file_mention" || kind === "attachment") return "files";
  return "chat";
}

function ruleSourceKey(src: ContextInstructionSource): string {
  return `${src.kind}:${src.relPath ?? ""}:${src.label}:${src.meta ?? ""}`;
}

export const ContextInspector = memo(function ContextInspector({
  wsId,
  agentId = null,
}: {
  wsId: string | null;
  agentId?: string | null;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const locale = useLocale();
  const label = useAgentLabel();

  const workspaces = useHostTree((s) => s.workspaces);
  const ws = useHostTree((s) => (wsId ? s.workspaces.find((w) => w.id === wsId) : undefined));
  const project = useHostTree((s) => (ws ? s.projects.find((p) => p.id === ws.projectId) : undefined));
  const agent = useHostTree((s) => (agentId ? s.agents.find((a) => a.id === agentId) : undefined));
  const hostSources = useHostTree((s) => s.hostSources);
  const executors = useHostTree((s) => (ws ? api.host.executorsForWorkspace?.(ws.id) : null) ?? s.executors);
  const exec = agent ? executors.find((e) => e.id === agent.executor) : undefined;
  const convHasTurns = useHostTree((s) =>
    agentId ? Boolean(s.conversations[agentId]?.turns.some((turn) => turn.index > 0)) : false,
  );
  const queuedCompact = useHostTree((s) => {
    if (!agentId) return null;
    const conv = s.conversations[agentId];
    if (!conv) return null;
    return pendingFollowUps(conv.items).find((item) => item.action === "compact") ?? null;
  });
  const canCompact = Boolean(agent && exec?.capabilities.compact);

  const [hoveredSeg, setHoveredSeg] = useState<SegmentId | null>(null);
  const segmentFeedback = (id: SegmentId) => ({
    onPointerEnter: (event: React.PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse") setHoveredSeg(id);
    },
    onPointerLeave: () => setHoveredSeg(null),
    onFocus: (event: React.FocusEvent<HTMLButtonElement>) => {
      if (event.currentTarget.matches(":focus-visible")) setHoveredSeg(id);
    },
    onBlur: () => setHoveredSeg(null),
  });
  const [runtimeExplainOpen, setRuntimeExplainOpen] = useState(false);
  const [expandedRuleKey, setExpandedRuleKey] = useState<string | null>(null);
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null);
  const [expandedHookId, setExpandedHookId] = useState<string | null>(null);
  const [consumerFilter, setConsumerFilter] = useState<ConsumerFilter>("all");
  const [pulsedCard, setPulsedCard] = useState<PulseTarget>(null);
  const [lastJumpedKey, setLastJumpedKey] = useState<string | null>(null);
  const [compacting, setCompacting] = useState(false);

  const rulesCardRef = useRef<HTMLElement | null>(null);
  const timelineCardRef = useRef<HTMLElement | null>(null);
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset local interactive inspection states cleanly when switching inspected Agent.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional state reset keyed by agentId
  useEffect(() => {
    setRuntimeExplainOpen(false);
    setExpandedRuleKey(null);
    setExpandedMcp(null);
    setExpandedHookId(null);
    setConsumerFilter("all");
    setPulsedCard(null);
    setLastJumpedKey(null);
  }, [agentId]);

  useEffect(
    () => () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
    },
    [],
  );

  const detailKey = agentId && host.client.agentContextDetail ? `agentContextDetail:${agentId}` : null;
  const detailTags = useMemo(() => (agentId ? ["agentContextDetail", `agent:${agentId}`] : undefined), [agentId]);
  const {
    data: detail,
    loading,
    error,
    refresh,
  } = useHostResource<AgentContextDetail>(
    host,
    detailKey,
    (signal) => {
      if (!agentId || !host.client.agentContextDetail) {
        return Promise.reject(new Error("agentContextDetail unavailable"));
      }
      return host.client.agentContextDetail(agentId, signal);
    },
    {
      staleTimeMs: 10_000,
      keepPreviousData: true,
      ...(detailTags ? { tags: detailTags } : {}),
      enabled: Boolean(detailKey),
    },
  );
  const showSkeleton = useDelayedPending(loading && !detail, 150);
  const { phase: reloadPhase, run: runReload } = useReloadFeedback(agentId ?? wsId ?? undefined);

  const handleRefresh = useCallback(() => {
    void runReload(async () => {
      await refresh();
      return true;
    });
  }, [refresh, runReload]);

  const isCompacting = compacting || Boolean(agent?.compacting);

  const handleCompact = useCallback(async () => {
    if (!agent || !canCompact || isCompacting) return;
    if (queuedCompact) {
      if (queuedCompact.id.startsWith("opt-compact:")) return;
      setCompacting(true);
      try {
        const r = await runCommand(api.host, "agent.followUp.withdraw", {
          agentId: agent.id,
          itemId: queuedCompact.id,
        });
        if (r.error) api.overlays.toast(r.error, { kind: "err" });
        else api.overlays.toast(t("composer.ctx.compactCancelled"), { kind: "info" });
      } finally {
        setCompacting(false);
      }
      return;
    }
    setCompacting(true);
    try {
      const r = await runCommand(api.host, "agent.compact", { agentId: agent.id });
      if (r.error) api.overlays.toast(r.error, { kind: "err" });
      else {
        const isQueued = r.receipt?.result?.queued === "true";
        api.overlays.toast(formatCompactToast(t, r.receipt?.result), { kind: isQueued ? "info" : "ok" });
        if (!isQueued) void refresh();
      }
    } finally {
      setCompacting(false);
    }
  }, [agent, api.host, api.overlays, canCompact, isCompacting, queuedCompact, refresh, t]);

  const pulseAndScroll = useCallback((target: Exclude<PulseTarget, null>) => {
    const el = target === "rules" ? rulesCardRef.current : timelineCardRef.current;
    el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    setPulsedCard(target);
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = setTimeout(() => setPulsedCard(null), 1300);
  }, []);

  const jumpToTurn = useCallback(
    (turnIndex: number, itemId?: string | null, rowKey?: string) => {
      if (!agent) return;
      requestConversationJump({
        agentId: agent.id,
        turnIndex,
        ...(itemId ? { itemId } : {}),
      });
      api.openTab(agentKey(agent.id), { dest: "workbench" });
      if (rowKey) {
        setLastJumpedKey(rowKey);
        if (jumpTimerRef.current) clearTimeout(jumpTimerRef.current);
        jumpTimerRef.current = setTimeout(() => setLastJumpedKey(null), 1500);
      }
      api.overlays.toast(t("context.jumpedToast", { n: turnIndex }), { kind: "info", ms: 2200 });
    },
    [agent, api, t],
  );

  const openLibrarySection = useCallback(
    (sec: "skills" | "mcp" | "instructions" | "hooks" | "suites" | "profiles", extra?: Record<string, string>) => {
      api.ui.getState().set((s) => ({
        filter: { ...s.filter, "library:sec": sec, ...extra },
      }));
      api.go("library");
    },
    [api],
  );

  const copySnippet = useCallback(
    (text: string, labelToast?: string) => {
      void writeClipboardText(text).then((ok) => {
        api.overlays.toast(ok ? (labelToast ?? t("context.drawer.copied")) : t("common.copyFailed"), {
          kind: ok ? "ok" : "err",
          ms: 2000,
        });
      });
    },
    [api.overlays, t],
  );

  const handleSegmentClick = useCallback(
    (segId: SegmentId) => {
      if (segId === "instructions") {
        pulseAndScroll("rules");
        return;
      }
      if (segId === "carried") {
        setConsumerFilter("all");
        pulseAndScroll("timeline");
        return;
      }
      if (segId === "conversation") {
        setConsumerFilter((prev) => (prev === "chat" ? "all" : "chat"));
        pulseAndScroll("timeline");
        return;
      }
      if (segId === "tools") {
        setConsumerFilter((prev) => (prev === "tools" ? "all" : "tools"));
        pulseAndScroll("timeline");
        return;
      }
      setRuntimeExplainOpen((prev) => !prev);
    },
    [pulseAndScroll],
  );

  const openSkillPopover = useCallback(
    (
      anchor: HTMLElement,
      skill: {
        name: string;
        isBuiltin: boolean;
        version?: string | null;
        routed: boolean;
        referenceCount: number;
        description?: string | null;
      },
    ) => {
      api.overlays.popover(
        anchor,
        (close) => (
          <div className="ctxi-pop" tabIndex={-1}>
            <div className="ctxi-pop-head">
              <span className="ctxi-pop-title mono">{skill.name}</span>
              {skill.version ? <span className="ctxi-pill num">v{skill.version}</span> : null}
            </div>
            <div className="ctxi-pop-badges">
              <span className={`ctxi-pill ${skill.isBuiltin ? "is-ok" : "is-accent"}`}>
                {t(skill.isBuiltin ? "context.skillPop.builtinSource" : "context.skillPop.librarySource")}
              </span>
              {skill.referenceCount > 0 ? (
                <span className="ctxi-pill num">{t("context.skillPop.refsCount", { n: skill.referenceCount })}</span>
              ) : null}
            </div>
            {skill.description ? <p className="ctxi-pop-body">{skill.description}</p> : null}
            {skill.routed || skill.isBuiltin ? (
              <p className="ctxi-pop-hint">{t("context.skillPop.routedNote")}</p>
            ) : null}
            <div className="ctxi-pop-foot">
              <button
                type="button"
                className="ctxi-pop-btn"
                onClick={() => {
                  close();
                  openLibrarySection("skills", { "library:focusSkill": skill.name });
                }}
              >
                <Icon name="suites" cls="xs" />
                <span>{t("context.skillPop.openInLibrary")}</span>
                <Icon name="chev" cls="xs ctxi-pop-chev" />
              </button>
            </div>
          </div>
        ),
        { side: "top", align: "start" },
      );
    },
    [api.overlays, openLibrarySection, t],
  );

  const acc = detail?.accounting ?? null;
  // A live Agent update can arrive while the previous detail snapshot is still visible.
  const usage = agent?.lastContextUsage;
  const compaction = usage?.compaction;
  const pending = compaction && usage.contextTokens == null;
  const segs = pending || (compaction && acc?.windowUsed !== usage.contextTokens) ? null : (acc?.segments ?? null);
  const isBuiltIn = Boolean(detail?.isBuiltInExecutor);
  const segList = useMemo(() => {
    if (!segs) return [];
    const items: Array<{ id: SegmentId; label: string; tokens: number; tip?: string }> = [
      { id: "instructions", label: t("context.seg.instructions"), tokens: segs.instructionsTokens },
      { id: "carried", label: t("context.seg.carried"), tokens: segs.carriedContextTokens },
      { id: "conversation", label: t("context.seg.conversation"), tokens: segs.conversationTokens },
      { id: "tools", label: t("context.seg.tools"), tokens: segs.toolOutputsTokens },
      {
        id: "external",
        label: t(isBuiltIn ? "context.seg.runtimeBuiltin" : "context.seg.external"),
        tokens: segs.externalRuntimeTokens,
        tip: t(isBuiltIn ? "context.seg.runtimeBuiltinTip" : "context.seg.externalTip"),
      },
    ];
    return items.filter((s) => s.tokens > 0);
  }, [isBuiltIn, segs, t]);

  const segTotal = useMemo(() => segList.reduce((accSum, s) => accSum + s.tokens, 0), [segList]);
  const observableTotal = useMemo(
    () =>
      segs ? segs.instructionsTokens + segs.carriedContextTokens + segs.conversationTokens + segs.toolOutputsTokens : 0,
    [segs],
  );
  const rulesTotalTokens = useMemo(
    () =>
      (detail?.instructionSources ?? [])
        .filter((s) => !s.deduplicated && s.kind !== "tool_schemas")
        .reduce((a, b) => a + b.tokens, 0),
    [detail?.instructionSources],
  );
  const maxRuleTokens = useMemo(
    () => Math.max(1, ...(detail?.instructionSources ?? []).map((s) => s.tokens)),
    [detail?.instructionSources],
  );
  const maxConsumerTokens = useMemo(
    () => Math.max(1, ...(detail?.topConsumers ?? []).map((c) => c.estimatedTokens)),
    [detail?.topConsumers],
  );
  const builtinDetailByName = useMemo(() => {
    const map = new Map<string, { description: string; referenceCount: number }>();
    for (const sk of detail?.capabilities.builtinSkillDetails ?? []) {
      map.set(sk.name, { description: sk.description, referenceCount: sk.referenceCount });
    }
    return map;
  }, [detail?.capabilities.builtinSkillDetails]);

  const consumerFilterCounts = useMemo(() => {
    const counts: Record<ConsumerFilter, number> = { all: 0, tools: 0, files: 0, chat: 0 };
    for (const item of detail?.topConsumers ?? []) {
      counts.all += 1;
      counts[consumerBucket(item.kind)] += 1;
    }
    return counts;
  }, [detail?.topConsumers]);

  const activeFilterCount =
    (consumerFilterCounts.tools > 0 ? 1 : 0) +
    (consumerFilterCounts.files > 0 ? 1 : 0) +
    (consumerFilterCounts.chat > 0 ? 1 : 0);

  const visibleConsumers = useMemo<ContextConsumerItem[]>(() => {
    const list = detail?.topConsumers ?? [];
    if (consumerFilter === "all") return list;
    return list.filter((item) => consumerBucket(item.kind) === consumerFilter);
  }, [consumerFilter, detail?.topConsumers]);

  const peerHostNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const src of hostSources ?? []) {
      const id = src.host?.id ?? src.key;
      const hostName = src.alias ?? src.name ?? src.host?.name;
      if (id && hostName) map.set(id, hostName);
    }
    return map;
  }, [hostSources]);

  if (!ws) {
    return (
      <div className="stage-empty">
        <EmptyState
          surface="stage"
          scene="files"
          title={t("context.noWorkspaceTitle")}
          body={t("context.noWorkspaceBody")}
        />
      </div>
    );
  }

  // Workspace-only fallback when opened without a focused Agent
  if (!agentId || !agent) {
    return <WorkspaceOnlyContext ws={ws} project={project} workspaces={workspaces} executors={executors} />;
  }

  const windowUsed = compaction
    ? (usage.contextTokens ?? 0)
    : acc
      ? acc.windowUsed > 0
        ? acc.windowUsed
        : segTotal
      : 0;
  const isObservableOnly = Boolean(!compaction && acc && acc.windowUsed === 0 && segTotal > 0);
  const contextWindow = usage?.contextWindow ?? acc?.contextWindow ?? null;
  const pct = contextWindow && windowUsed > 0 ? Math.min(100, Math.round((windowUsed / contextWindow) * 100)) : null;
  const isCrit = pct !== null && pct >= 90;
  const isWarn = pct !== null && pct >= 75 && !isCrit;

  const execSummary = [label.execName(agent.executor), agent.model, agent.effort].filter(Boolean).join(" · ");
  const compactPath = formatWorkspacePath(ws.path) || ws.path;

  const openPermPopover = (anchor: HTMLElement) => {
    const permDescKey = `perm.${agent.permissionMode}.desc` as "perm.ask.desc";
    api.overlays.popover(
      anchor,
      () => (
        <div className="ctxi-pop" tabIndex={-1}>
          <div className="ctxi-pop-head">
            <span className="ctxi-pop-ic">
              <Icon name={PERM_ICON[agent.permissionMode]} cls="xs" />
            </span>
            <span className="ctxi-pop-title">{t("context.scopePop.permTitle")}</span>
            <span className="ctxi-pill is-accent">{t(`perm.${agent.permissionMode}`)}</span>
          </div>
          <p className="ctxi-pop-body">{t(permDescKey)}</p>
        </div>
      ),
      { side: "top", align: "start" },
    );
  };

  const openPeersPopover = (anchor: HTMLElement) => {
    if (!detail) return;
    const peerIds = detail.base.access.allowedPeerHostIds;
    api.overlays.popover(
      anchor,
      () => (
        <div className="ctxi-pop" tabIndex={-1}>
          <div className="ctxi-pop-head">
            <span className="ctxi-pop-ic">
              <Icon name="server" cls="xs" />
            </span>
            <span className="ctxi-pop-title">{t("context.scopePop.peersTitle")}</span>
            <span className="ctxi-pill num">{peerIds.length}</span>
          </div>
          <div className="ctxi-tool-chips">
            {peerIds.map((pid) => (
              <span key={pid} className="ctxi-tool-chip mono">
                {peerHostNameMap.get(pid) ?? pid}
              </span>
            ))}
          </div>
        </div>
      ),
      { side: "top", align: "start" },
    );
  };

  const hasCompactableTurns = Boolean((acc?.turnCount ?? 0) > 0 || convHasTurns);
  const compactDisabled = isCompacting || !hasCompactableTurns || Boolean(queuedCompact?.id.startsWith("opt-compact:"));
  const compactTitle = !hasCompactableTurns
    ? t("composer.ctx.compactEmpty")
    : queuedCompact
      ? t("composer.ctx.compactCancelTip")
      : t("composer.ctx.compact");
  const deliveryMode = detail?.instructionDelivery;
  const usedTrackPct =
    contextWindow && windowUsed > 0 ? Math.max(2, Math.min(100, (windowUsed / contextWindow) * 100)) : 100;
  const remainingTokens = !pending && contextWindow && windowUsed < contextWindow ? contextWindow - windowUsed : null;

  return (
    <div className="ctxi-scroll">
      <div className="ctxi-page">
        {/* Header & One-Click Actions */}
        <header className="ctxi-head">
          <div className="ctxi-head-id">
            <span className="ctxi-head-mark" aria-hidden="true">
              <AgentMark agent={agent} label={label.mark(agent)} stateLabel={label.state(agent)} />
            </span>
            <div className="ctxi-head-copy">
              <h1 className="ctxi-head-title" title={agent.title}>
                {agent.title}
              </h1>
              <div className="ctxi-head-meta">
                <span>{ws.name}</span>
                {ws.branch ? (
                  <>
                    <span className="ctxi-head-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="mono">{ws.branch}</span>
                  </>
                ) : null}
                <span className="ctxi-head-sep" aria-hidden="true">
                  ·
                </span>
                <span>{execSummary}</span>
              </div>
            </div>
          </div>

          <div className="ctxi-head-acts">
            <ReloadButton phase={reloadPhase} label={t("context.refresh")} onClick={handleRefresh} />
            <button type="button" className="ctxi-act-btn" onClick={() => void copyAgentContext(api, agent)}>
              <Icon name="copy" cls="xs" />
              <span>{t("context.copySummary")}</span>
            </button>
            {canCompact ? (
              <button
                type="button"
                className={`ctxi-act-btn${queuedCompact && !isCompacting ? " is-queued" : " is-primary"}`}
                disabled={compactDisabled}
                title={compactTitle}
                onClick={() => void handleCompact()}
              >
                {isCompacting ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
                <span>
                  {isCompacting
                    ? t("flow.compacting")
                    : queuedCompact
                      ? t("composer.ctx.compactQueued")
                      : t("composer.ctx.compact")}
                </span>
              </button>
            ) : null}
          </div>
        </header>

        {error && !detail ? (
          <section className="ctxi-card">
            <p className="ctxi-quiet">{formatUserError(error, t) || t("context.loadFailed")}</p>
            <div>
              <button type="button" className="ctxi-act-btn" onClick={handleRefresh}>
                <Icon name="reload" cls="xs" />
                <span>{t("context.retry")}</span>
              </button>
            </div>
          </section>
        ) : showSkeleton ? (
          <>
            <div className="ctxi-skeleton" role="status" aria-busy="true" aria-label={t("context.loading")} />
            <div className="ctxi-skeleton" aria-hidden="true" />
          </>
        ) : detail && acc ? (
          <>
            {/* L1 · Executive Context Overview Hero */}
            <section className="ctxi-card ctxi-hero" aria-label={t("context.heroTitle")}>
              <div className="ctxi-hero-top">
                <div className="ctxi-hero-figure">
                  <span className="ctxi-hero-eyebrow">{t("context.heroTitle")}</span>
                  {!pending && (
                    <div className="ctxi-hero-readout">
                      <span className="ctxi-hero-num num">
                        {isObservableOnly ? `~${fmtTokens(windowUsed)}` : fmtTokens(windowUsed)}
                      </span>
                      {contextWindow ? (
                        <span className="ctxi-hero-denom num">/ {fmtTokens(contextWindow)}</span>
                      ) : isObservableOnly ? (
                        <span className="ctxi-hero-denom">{t("context.observableLabel")}</span>
                      ) : null}
                      {pct !== null ? (
                        <span className={`ctxi-hero-pct num${isCrit ? " is-crit" : isWarn ? " is-warn" : ""}`}>
                          {pct}%
                        </span>
                      ) : null}
                    </div>
                  )}
                  {compaction ? (
                    <p className="ctxi-hero-note" role="status">
                      {formatCompaction(t, compaction.tokensBefore, usage.contextTokens ?? null)}
                    </p>
                  ) : null}
                </div>

                <div className="ctxi-hero-kpis">
                  {remainingTokens !== null ? (
                    <span className="ctxi-pill num">
                      {t("context.remainingFree", { n: fmtTokens(remainingTokens) })}
                    </span>
                  ) : null}
                  {!compaction && acc.cacheHitRatio !== null ? (
                    <span className="ctxi-pill is-ok num">
                      <Icon name="check" cls="xs" />
                      <span>{t("context.cacheHit", { pct: Math.round(acc.cacheHitRatio * 100) })}</span>
                    </span>
                  ) : null}
                  {acc.totalCostUsd !== null ? (
                    <span className="ctxi-pill num">{fmtCost(acc.totalCostUsd)}</span>
                  ) : null}
                  <span className="ctxi-pill num">{t("context.turnsCount", { n: acc.turnCount })}</span>
                  {acc.compactionCount > 0 ? (
                    <span className="ctxi-pill is-warn num">
                      {t("context.compactionsCount", { n: acc.compactionCount })}
                    </span>
                  ) : null}
                </div>
              </div>

              {segList.length > 0 ? (
                <>
                  <div className="ctxi-seg-bar" role="img" aria-label={t("context.heroTitle")}>
                    <div className="ctxi-seg-used" style={{ width: `${usedTrackPct}%` }}>
                      {segList.map((seg) => {
                        const share = segTotal > 0 ? (seg.tokens / segTotal) * 100 : 0;
                        const isDim = hoveredSeg !== null && hoveredSeg !== seg.id;
                        return (
                          <button
                            key={seg.id}
                            type="button"
                            className={`ctxi-seg${isDim ? " is-dim" : ""}`}
                            data-seg={seg.id}
                            style={{ flex: `${seg.tokens} 1 0%` }}
                            title={
                              seg.tip
                                ? `${seg.label} · ${fmtTokens(seg.tokens)} (${Math.round(share)}%) — ${seg.tip}`
                                : `${seg.label} · ${fmtTokens(seg.tokens)} (${Math.round(share)}%)`
                            }
                            aria-label={`${seg.label}: ${fmtTokens(seg.tokens)}`}
                            {...segmentFeedback(seg.id)}
                            onClick={() => handleSegmentClick(seg.id)}
                          />
                        );
                      })}
                    </div>
                  </div>

                  <div className="ctxi-legend">
                    {segList.map((seg) => {
                      const share = segTotal > 0 ? Math.round((seg.tokens / segTotal) * 100) : 0;
                      const isDim = hoveredSeg !== null && hoveredSeg !== seg.id;
                      const isLit = hoveredSeg === seg.id || (seg.id === "external" && runtimeExplainOpen);
                      return (
                        <button
                          key={seg.id}
                          type="button"
                          className={`ctxi-legend-item${isDim ? " is-dim" : ""}${isLit ? " is-lit" : ""}`}
                          aria-expanded={seg.id === "external" ? runtimeExplainOpen : undefined}
                          title={seg.tip ?? seg.label}
                          {...segmentFeedback(seg.id)}
                          onClick={() => handleSegmentClick(seg.id)}
                        >
                          <span className="ctxi-legend-dot" data-seg={seg.id} aria-hidden="true" />
                          <span>{seg.label}</span>
                          <span className="ctxi-legend-val num">
                            {seg.id === "external" ? `~${fmtTokens(seg.tokens)}` : fmtTokens(seg.tokens)}
                          </span>
                          <span className="ctxi-legend-pct num">{share}%</span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Calm inline breakdown when clicking the unitemized runtime overhead segment */}
                  {segs && segs.externalRuntimeTokens > 0 ? (
                    <Collapsible open={runtimeExplainOpen}>
                      <div className="ctxi-runtime-tray">
                        <div className="ctxi-runtime-top">
                          <span className="ctxi-runtime-formula mono">
                            {t("context.runtimeBox.formula", {
                              total: fmtTokens(windowUsed),
                              obs: fmtTokens(observableTotal),
                              delta: fmtTokens(segs.externalRuntimeTokens),
                            })}
                          </span>
                          <button
                            type="button"
                            className="ctxi-tray-close"
                            aria-label={t("common.close")}
                            onClick={() => setRuntimeExplainOpen(false)}
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        </div>
                        <p className="ctxi-quiet">
                          {t(isBuiltIn ? "context.seg.runtimeBuiltinTip" : "context.seg.externalTip")}
                        </p>
                      </div>
                    </Collapsible>
                  ) : null}
                </>
              ) : null}

              {isCrit || isWarn ? (
                <p className={`ctxi-hero-note${isCrit ? " is-crit" : " is-warn"}`}>
                  {t(isCrit ? "context.windowCrit" : "context.windowWarn")}
                </p>
              ) : isObservableOnly ? (
                <p className="ctxi-hero-note">{t("context.observableNote")}</p>
              ) : null}
            </section>

            {/* L2 · Categorized Attribution Bento Grid */}
            <div className="ctxi-grid">
              {/* L2 Card 1: Startup Rules & Guidance (interactive accordion drawers) */}
              <section
                ref={rulesCardRef}
                className={`ctxi-card${pulsedCard === "rules" ? " is-pulsed" : ""}`}
                aria-label={t("context.rulesCard")}
              >
                <div className="ctxi-card-head">
                  <span className="ctxi-card-ic" aria-hidden="true">
                    <Icon name="file" cls="xs" />
                  </span>
                  <h2 className="ctxi-card-title">{t("context.rulesCard")}</h2>
                  <div className="ctxi-card-meta">
                    {deliveryMode ? (
                      <span
                        className={`ctxi-pill${deliveryMode === "builtin_system_prompt" ? " is-ok" : ""}`}
                        title={t(
                          `context.delivery.${deliveryMode}_tip` as "context.delivery.builtin_system_prompt_tip",
                        )}
                      >
                        {t(`context.delivery.${deliveryMode}` as "context.delivery.builtin_system_prompt")}
                      </span>
                    ) : null}
                    {rulesTotalTokens > 0 ? (
                      <span className="ctxi-pill is-accent num">~{fmtTokens(rulesTotalTokens)}</span>
                    ) : null}
                    {detail.snapshotAdoptedAt ? (
                      <span className="ctxi-pill num">
                        {t("context.frozenAt", { time: fmtClockTime(detail.snapshotAdoptedAt, locale) })}
                      </span>
                    ) : null}
                  </div>
                </div>

                {detail.instructionSources.length === 0 ? (
                  <p className="ctxi-quiet">{t("context.rulesEmpty")}</p>
                ) : (
                  <div className="ctxi-list">
                    {detail.instructionSources.map((src) => {
                      const ratio = Math.min(100, Math.round((src.tokens / maxRuleTokens) * 100));
                      const srcKey = ruleSourceKey(src);
                      const isOpen = expandedRuleKey === srcKey;
                      const srcTag =
                        src.kind === "l0_guidance" && src.meta
                          ? t(`right.scenario.${src.meta}` as "right.scenario.default")
                          : t(`context.src.${src.kind}` as "context.src.workspace_file");
                      const profileSlug = src.kind === "profile" ? (src.label.split("@")[0] ?? src.label) : null;

                      return (
                        <div
                          key={srcKey}
                          className={`ctxi-acc-item${src.deduplicated ? " is-dedup" : ""}`}
                          data-open={isOpen || undefined}
                        >
                          <button
                            type="button"
                            className="ctxi-row is-acc"
                            aria-expanded={isOpen}
                            onClick={() => setExpandedRuleKey((cur) => (cur === srcKey ? null : srcKey))}
                          >
                            <span className="ctxi-row-ic" aria-hidden="true">
                              <Icon name={sourceIcon(src.kind)} cls="xs" />
                            </span>
                            <span className="ctxi-row-copy">
                              <span className="ctxi-row-top">
                                <span className="ctxi-row-lbl" title={src.label}>
                                  {src.kind === "l0_guidance" ? t("right.guidanceFootprint") : src.label}
                                </span>
                                <span className="ctxi-pill">{srcTag}</span>
                                {src.kind === "tool_schemas" ? (
                                  <span className="ctxi-pill">{t("context.badge.toolSchemaPool")}</span>
                                ) : null}
                                {src.deduplicated ? (
                                  <span className="ctxi-pill is-ok">{t("context.badge.dedup")}</span>
                                ) : null}
                                {src.drifted ? (
                                  <span className="ctxi-pill is-warn">{t("context.badge.drifted")}</span>
                                ) : null}
                              </span>
                              {src.meta &&
                              (src.kind === "suite" ||
                                src.kind === "engine_system_prompt" ||
                                src.kind === "skill_catalog" ||
                                src.kind === "tool_schemas") ? (
                                <span className="ctxi-row-sub mono">{src.meta}</span>
                              ) : null}
                            </span>
                            <span className="ctxi-row-metric">
                              <span className="ctxi-row-tok num">~{fmtTokens(src.tokens)}</span>
                              <span className="ctxi-mini-bar" aria-hidden="true">
                                <span className="ctxi-mini-fill" style={{ width: `${ratio}%` }} />
                              </span>
                            </span>
                            <Icon name="chev" cls="xs ctxi-acc-chev" />
                          </button>

                          <Collapsible open={isOpen}>
                            <div className="ctxi-drawer">
                              <div className="ctxi-drawer-meta">
                                <span className="ctxi-pill num">{fmtBytes(src.bytes)}</span>
                                <span className="ctxi-pill num">
                                  {t("context.approxTokens", { count: fmtTokens(src.tokens) })}
                                </span>
                                {src.relPath ? <span className="ctxi-drawer-path mono">{src.relPath}</span> : null}
                              </div>

                              {src.kind === "tool_schemas" ? (
                                <p className="ctxi-drawer-note">{t("context.drawer.toolSchemasNote")}</p>
                              ) : null}
                              {src.deduplicated ? (
                                <p className="ctxi-drawer-note is-ok">{t("context.drawer.dedupNote")}</p>
                              ) : null}
                              {src.drifted ? (
                                <p className="ctxi-drawer-note is-warn">{t("context.drawer.driftedNote")}</p>
                              ) : null}

                              {src.preview ? (
                                <>
                                  <pre className="ctxi-preview">{src.preview}</pre>
                                  {src.previewTruncated ? (
                                    <p className="ctxi-drawer-hint">{t("context.drawer.truncatedHint")}</p>
                                  ) : null}
                                </>
                              ) : (
                                <p className="ctxi-quiet">{t("context.drawer.noPreview")}</p>
                              )}

                              <div className="ctxi-drawer-acts">
                                {src.relPath ? (
                                  <>
                                    <button
                                      type="button"
                                      className="ctxi-mini-btn is-accent"
                                      onClick={() =>
                                        api.openTab(fileKey(ws.id, src.relPath as string), { dest: "workbench" })
                                      }
                                    >
                                      <Icon name="file" cls="xs" />
                                      <span>{t("context.drawer.openFile")}</span>
                                    </button>
                                    <button
                                      type="button"
                                      className="ctxi-mini-btn"
                                      onClick={() => copySnippet(src.relPath as string)}
                                    >
                                      <Icon name="copy" cls="xs" />
                                      <span>{t("context.drawer.copyPath")}</span>
                                    </button>
                                  </>
                                ) : null}
                                {src.kind === "library_global" || src.kind === "library_workspace" ? (
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn is-accent"
                                    onClick={() => openLibrarySection("instructions")}
                                  >
                                    <Icon name="suites" cls="xs" />
                                    <span>{t("context.drawer.openInLibrary")}</span>
                                  </button>
                                ) : null}
                                {src.kind === "suite" ? (
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn is-accent"
                                    onClick={() => openLibrarySection("suites", { "library:focusSuite": src.label })}
                                  >
                                    <Icon name="suites" cls="xs" />
                                    <span>{t("context.drawer.openInLibrary")}</span>
                                  </button>
                                ) : null}
                                {src.kind === "profile" && profileSlug ? (
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn is-accent"
                                    onClick={() =>
                                      openLibrarySection("profiles", { "library:focusProfile": profileSlug })
                                    }
                                  >
                                    <Icon name="user" cls="xs" />
                                    <span>{t("context.drawer.openInLibrary")}</span>
                                  </button>
                                ) : null}
                                {src.kind === "global_native_file" ? (
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn"
                                    onClick={() => copySnippet(src.label)}
                                  >
                                    <Icon name="copy" cls="xs" />
                                    <span>{t("context.drawer.copyPath")}</span>
                                  </button>
                                ) : null}
                                {src.preview ? (
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn"
                                    onClick={() => copySnippet(src.preview as string)}
                                  >
                                    <Icon name="copy" cls="xs" />
                                    <span>{t("context.drawer.copySnippet")}</span>
                                  </button>
                                ) : null}
                              </div>
                            </div>
                          </Collapsible>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* L2 Card 2: Capabilities & Tools Surface */}
              <section className="ctxi-card" aria-label={t("context.capsCard")}>
                <div className="ctxi-card-head">
                  <span className="ctxi-card-ic" aria-hidden="true">
                    <Icon name="sparkles" cls="xs" />
                  </span>
                  <h2 className="ctxi-card-title">{t("context.capsCard")}</h2>
                  {detail.capabilities.builtinRouterEnabled || detail.capabilities.mcpRouterEnabled ? (
                    <span className="ctxi-pill is-ok">{t("context.onDemand")}</span>
                  ) : null}
                </div>

                {/* Skills subsection (click any chip -> anchored glass popover) */}
                <div className="ctxi-subsec">
                  {detail.capabilities.customSkills.length > 0 ? (
                    <>
                      <div className="ctxi-subsec-head">
                        <span>{t("context.customSkillsTitle")}</span>
                        <span className="num">{detail.capabilities.customSkills.length}</span>
                      </div>
                      <div className="ctxi-chip-wrap">
                        {detail.capabilities.customSkills.map((sk) => (
                          <button
                            key={sk.name}
                            type="button"
                            className={`orch-chip orch-chip-btn mono${sk.source === "library" ? " is-lib" : ""}`}
                            aria-haspopup="dialog"
                            title={t("right.skillInspect", { name: sk.name })}
                            onClick={(e) =>
                              openSkillPopover(e.currentTarget, {
                                name: sk.name,
                                isBuiltin: false,
                                version: sk.version,
                                routed: sk.routed,
                                referenceCount: sk.referenceCount,
                                description: sk.description ?? null,
                              })
                            }
                          >
                            <span>{sk.name}</span>
                          </button>
                        ))}
                      </div>
                    </>
                  ) : null}

                  {detail.capabilities.builtinSkillsCount > 0 ? (
                    <Disclosure
                      variant="card"
                      className="ctxi-disc"
                      summary={
                        <span className="ctxi-disc-head">
                          <span className="ctxi-disc-title">{t("context.builtinRouterTitle")}</span>
                          <span className="ctxi-pill is-ok num">
                            {t("context.builtinRouterPill", { n: detail.capabilities.builtinSkillsCount })}
                          </span>
                        </span>
                      }
                    >
                      <div className="ctxi-chip-wrap">
                        {detail.capabilities.builtinSkillNames.map((name) => {
                          const info = builtinDetailByName.get(name);
                          return (
                            <button
                              key={name}
                              type="button"
                              className="orch-chip orch-chip-btn mono"
                              aria-haspopup="dialog"
                              title={t("right.skillInspect", { name })}
                              onClick={(e) =>
                                openSkillPopover(e.currentTarget, {
                                  name,
                                  isBuiltin: true,
                                  routed: true,
                                  referenceCount: info?.referenceCount ?? 0,
                                  description: info?.description ?? null,
                                })
                              }
                            >
                              <span>{name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </Disclosure>
                  ) : (
                    <div className="ctxi-subsec-head">
                      <span>{t("context.builtinRouterTitle")}</span>
                      <span className="ctxi-pill">{t("context.builtinOff")}</span>
                    </div>
                  )}
                </div>

                {/* MCP servers subsection (expandable tool surface drawers) */}
                <div className="ctxi-subsec">
                  <div className="ctxi-subsec-head">
                    <span>{t("context.mcpSection")}</span>
                    <span className="num">{detail.capabilities.mcpServers.length}</span>
                  </div>
                  {detail.capabilities.mcpServers.length === 0 ? (
                    <p className="ctxi-quiet">{t("context.mcpEmpty")}</p>
                  ) : (
                    <div className="ctxi-list">
                      {detail.capabilities.mcpServers.map((srv) => {
                        const isOpen = expandedMcp === srv.name;
                        const extraTools =
                          srv.toolCount !== null && srv.toolNames
                            ? Math.max(0, srv.toolCount - srv.toolNames.length)
                            : 0;
                        return (
                          <div key={srv.name} className="ctxi-acc-item" data-open={isOpen || undefined}>
                            <button
                              type="button"
                              className="ctxi-row is-acc"
                              aria-expanded={isOpen}
                              onClick={() => setExpandedMcp((cur) => (cur === srv.name ? null : srv.name))}
                            >
                              <span
                                className="ctxi-health-dot"
                                data-health={srv.health}
                                title={t(`context.mcpHealth.${srv.health}` as "context.mcpHealth.ok")}
                                aria-hidden="true"
                              />
                              <span className="ctxi-row-copy">
                                <span className="ctxi-row-top">
                                  <span className="ctxi-row-lbl">{srv.name}</span>
                                  <span className="ctxi-pill mono">{srv.transport}</span>
                                  {srv.routed ? (
                                    <span className="ctxi-pill is-accent">{t("context.mcpRouterTag")}</span>
                                  ) : null}
                                </span>
                              </span>
                              {srv.toolCount !== null ? (
                                <span className="ctxi-row-tok num">
                                  {t("context.mcpToolsCount", { n: srv.toolCount })}
                                </span>
                              ) : null}
                              <Icon name="chev" cls="xs ctxi-acc-chev" />
                            </button>

                            <Collapsible open={isOpen}>
                              <div className="ctxi-drawer">
                                <div className="ctxi-drawer-meta">
                                  <span
                                    className={`ctxi-pill ${srv.health === "ok" ? "is-ok" : srv.health === "error" ? "is-err" : srv.health === "auth" ? "is-warn" : ""}`}
                                  >
                                    {t(`context.mcpHealth.${srv.health}` as "context.mcpHealth.ok")}
                                  </span>
                                  <span className="ctxi-drawer-hint">
                                    {t(srv.routed ? "context.mcpDrawer.routedNote" : "context.mcpDrawer.directNote")}
                                  </span>
                                  {srv.disabledToolCount > 0 ? (
                                    <span className="ctxi-pill num">
                                      {t("context.mcpDrawer.disabledTools", { n: srv.disabledToolCount })}
                                    </span>
                                  ) : null}
                                </div>

                                {srv.toolNames && srv.toolNames.length > 0 ? (
                                  <div className="ctxi-tool-sec">
                                    <span className="ctxi-drawer-hint">{t("context.mcpDrawer.toolsHeading")}</span>
                                    <div className="ctxi-tool-chips">
                                      {srv.toolNames.map((toolName) => (
                                        <span key={toolName} className="ctxi-tool-chip mono">
                                          {toolName}
                                        </span>
                                      ))}
                                      {extraTools > 0 ? <span className="ctxi-pill num">+{extraTools}</span> : null}
                                    </div>
                                  </div>
                                ) : (
                                  <p className="ctxi-quiet">{t("context.mcpDrawer.noTools")}</p>
                                )}

                                <div className="ctxi-drawer-acts">
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn is-accent"
                                    onClick={() => openLibrarySection("mcp")}
                                  >
                                    <Icon name="sliders" cls="xs" />
                                    <span>{t("context.drawer.manageMcp")}</span>
                                  </button>
                                </div>
                              </div>
                            </Collapsible>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Hooks subsection (expandable inspection drawers) */}
                {detail.capabilities.hooks.length > 0 ? (
                  <div className="ctxi-subsec">
                    <div className="ctxi-subsec-head">
                      <span>{t("context.hooksSection")}</span>
                      <span className="num">{detail.capabilities.hooks.length}</span>
                    </div>
                    <div className="ctxi-list">
                      {detail.capabilities.hooks.map((hk) => {
                        const isOpen = expandedHookId === hk.id;
                        return (
                          <div key={hk.id} className="ctxi-acc-item" data-open={isOpen || undefined}>
                            <button
                              type="button"
                              className="ctxi-row is-acc"
                              aria-expanded={isOpen}
                              onClick={() => setExpandedHookId((cur) => (cur === hk.id ? null : hk.id))}
                            >
                              <span className="ctxi-row-ic" aria-hidden="true">
                                <Icon name="bolt" cls="xs" />
                              </span>
                              <span className="ctxi-row-copy">
                                <span className="ctxi-row-lbl">{hk.name}</span>
                                <span className="ctxi-row-sub mono">
                                  {hk.matcher ? `${hk.event} · ${hk.matcher}` : hk.event}
                                </span>
                              </span>
                              <span className={`ctxi-pill ${hk.approved ? "is-ok" : "is-warn"}`}>
                                {t(hk.approved ? "context.hookApproved" : "context.hookPending")}
                              </span>
                              <Icon name="chev" cls="xs ctxi-acc-chev" />
                            </button>

                            <Collapsible open={isOpen}>
                              <div className="ctxi-drawer">
                                {hk.description ? <p className="ctxi-quiet">{hk.description}</p> : null}
                                <div className="ctxi-drawer-meta">
                                  <span className="ctxi-pill mono">
                                    {t("context.hookDrawer.event")}: {hk.event}
                                  </span>
                                  {hk.matcher ? (
                                    <span className="ctxi-pill mono">
                                      {t("context.hookDrawer.matcher")}: {hk.matcher}
                                    </span>
                                  ) : null}
                                  {hk.timeout ? (
                                    <span className="ctxi-pill num">
                                      {t("context.hookDrawer.timeout", { s: hk.timeout })}
                                    </span>
                                  ) : null}
                                </div>
                                {hk.commandPreview ? (
                                  <pre className="ctxi-preview is-compact">{hk.commandPreview}</pre>
                                ) : null}
                                <div className="ctxi-drawer-acts">
                                  <button
                                    type="button"
                                    className="ctxi-mini-btn is-accent"
                                    onClick={() => openLibrarySection("hooks")}
                                  >
                                    <Icon name="bolt" cls="xs" />
                                    <span>{t("context.drawer.openInLibrary")}</span>
                                  </button>
                                  {hk.commandPreview ? (
                                    <button
                                      type="button"
                                      className="ctxi-mini-btn"
                                      onClick={() => copySnippet(hk.commandPreview as string)}
                                    >
                                      <Icon name="copy" cls="xs" />
                                      <span>{t("context.drawer.copySnippet")}</span>
                                    </button>
                                  ) : null}
                                </div>
                              </div>
                            </Collapsible>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </section>

              {/* L2 Card 3: Conversation Trajectory & Filterable Top Consumers */}
              <section
                ref={timelineCardRef}
                className={`ctxi-card ctxi-span-full${pulsedCard === "timeline" ? " is-pulsed" : ""}`}
                aria-label={t("context.timelineCard")}
              >
                <div className="ctxi-card-head">
                  <span className="ctxi-card-ic" aria-hidden="true">
                    <Icon name="bolt" cls="xs" />
                  </span>
                  <h2 className="ctxi-card-title">{t("context.timelineCard")}</h2>
                  <div className="ctxi-card-meta">
                    <span className="ctxi-pill num">{t("context.turnsCount", { n: acc.turnCount })}</span>
                    {acc.compactionCount > 0 ? (
                      <span className="ctxi-pill is-warn num">
                        {t("context.compactionsCount", { n: acc.compactionCount })}
                      </span>
                    ) : null}
                  </div>
                </div>

                {detail.timeline.length >= 2 ? (
                  <TurnTrajectoryChart
                    points={detail.timeline}
                    contextWindow={contextWindow}
                    onSelectTurn={(pt) => jumpToTurn(pt.turnIndex)}
                  />
                ) : null}

                {detail.carriedEvents.length > 0 ? (
                  <div className="ctxi-subsec">
                    <div className="ctxi-subsec-head">
                      <span>{t("context.carriedSection")}</span>
                      <span className="num">{detail.carriedEvents.length}</span>
                    </div>
                    <div className="ctxi-list">
                      {detail.carriedEvents.map((ev) => {
                        const rowKey = `carried:${ev.itemId}`;
                        return (
                          <button
                            key={ev.itemId}
                            type="button"
                            className={`ctxi-row${lastJumpedKey === rowKey ? " is-jumped" : ""}`}
                            title={t("context.consumerJumpTip", { n: ev.turnIndex })}
                            onClick={() => jumpToTurn(ev.turnIndex, ev.itemId, rowKey)}
                          >
                            <span className="ctxi-turn-badge num">T{ev.turnIndex}</span>
                            <span className="ctxi-row-copy">
                              <span className="ctxi-row-top">
                                <span className="ctxi-row-lbl">
                                  {ev.kind === "executor_switch" && ev.fromExecutor && ev.toExecutor
                                    ? `${label.execName(ev.fromExecutor)} → ${label.execName(ev.toExecutor)}`
                                    : ev.sourceTitle || t("context.carriedFork")}
                                </span>
                                <span className="ctxi-pill">
                                  {t(ev.kind === "executor_switch" ? "context.carriedSwitch" : "context.carriedFork")}
                                </span>
                                <span
                                  className={`ctxi-pill ${ev.status === "injected" ? "is-ok" : ev.status === "pending" ? "is-warn" : ""}`}
                                >
                                  {t(`context.carriedStatus.${ev.status}` as "context.carriedStatus.injected")}
                                </span>
                              </span>
                              {ev.preset ? <span className="ctxi-row-sub">{ev.preset}</span> : null}
                            </span>
                            <span className="ctxi-row-tok num">~{fmtTokens(ev.estimatedTokens)}</span>
                            <Icon name="chev" cls="xs ctxi-row-chev" />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="ctxi-subsec">
                  <div className="ctxi-subsec-head">
                    <span>{t("context.consumersTitle")}</span>
                    {activeFilterCount > 1 ? (
                      <div className="ctxi-filter-bar" role="tablist" aria-label={t("context.consumersTitle")}>
                        {(["all", "tools", "files", "chat"] as const).map((fk) => {
                          if (fk !== "all" && consumerFilterCounts[fk] === 0) return null;
                          const active = consumerFilter === fk;
                          return (
                            <button
                              key={fk}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              className={`ctxi-filter-pill${active ? " is-active" : ""}`}
                              onClick={() => setConsumerFilter(fk)}
                            >
                              <span>{t(`context.filter.${fk}` as "context.filter.all")}</span>
                              <span className="num">{consumerFilterCounts[fk]}</span>
                            </button>
                          );
                        })}
                      </div>
                    ) : detail.topConsumers.length > 0 ? (
                      <span className="num">{detail.topConsumers.length}</span>
                    ) : null}
                  </div>
                  {visibleConsumers.length === 0 ? (
                    <p className="ctxi-quiet">{t("context.consumersEmpty")}</p>
                  ) : (
                    <div className="ctxi-list">
                      {visibleConsumers.map((item) => {
                        const barRatio = Math.min(100, Math.round((item.estimatedTokens / maxConsumerTokens) * 100));
                        const itemKey = `${item.kind}:${item.itemId ?? item.relPath ?? item.label}:t${item.turnIndex}`;
                        return (
                          <div key={itemKey} className="ctxi-consumer-wrap">
                            <button
                              type="button"
                              className={`ctxi-row${lastJumpedKey === itemKey ? " is-jumped" : ""}`}
                              title={t("context.consumerJumpTip", { n: item.turnIndex })}
                              onClick={() => jumpToTurn(item.turnIndex, item.itemId, itemKey)}
                            >
                              <span className="ctxi-turn-badge num">T{item.turnIndex}</span>
                              <span className="ctxi-row-ic" aria-hidden="true">
                                <Icon name={consumerIcon(item.kind)} cls="xs" />
                              </span>
                              <span className="ctxi-row-copy">
                                <span className="ctxi-row-top">
                                  <span className="ctxi-row-lbl" title={item.label}>
                                    {item.label}
                                  </span>
                                  <span className="ctxi-pill">
                                    {t(`context.consumerKind.${item.kind}` as "context.consumerKind.tool_output")}
                                  </span>
                                </span>
                                {item.spilledBytes ? (
                                  <span className="ctxi-row-sub">
                                    {t("context.spilledMeta", { size: fmtBytes(item.spilledBytes) })}
                                  </span>
                                ) : item.detail ? (
                                  <span className="ctxi-row-sub">{item.detail}</span>
                                ) : null}
                              </span>
                              <span className="ctxi-row-metric">
                                <span className="ctxi-row-tok num">~{fmtTokens(item.estimatedTokens)}</span>
                                <span className="ctxi-mini-bar" aria-hidden="true">
                                  <span className="ctxi-mini-fill" style={{ width: `${barRatio}%` }} />
                                </span>
                              </span>
                              <Icon name="chev" cls="xs ctxi-row-chev" />
                            </button>
                            {item.relPath ? (
                              <button
                                type="button"
                                className="ctxi-file-open-btn"
                                aria-label={t("context.openFileTip", { path: item.relPath })}
                                data-tip={t("context.openFileTip", { path: item.relPath })}
                                onClick={() =>
                                  api.openTab(fileKey(ws.id, item.relPath as string), {
                                    dest: "workbench",
                                  })
                                }
                              >
                                <Icon name="file" cls="xs" />
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </section>

              {/* L2 Card 4: Interactive Scope & Guardrails Footer */}
              <section className="ctxi-card ctxi-span-full" aria-label={t("context.scopeCard")}>
                <div className="ctxi-card-head">
                  <span className="ctxi-card-ic" aria-hidden="true">
                    <Icon name="shield" cls="xs" />
                  </span>
                  <h2 className="ctxi-card-title">{t("context.scopeCard")}</h2>
                </div>
                <div className="ctxi-scope-row">
                  <button
                    type="button"
                    className="ctxi-scope-chip is-btn"
                    title={`${ws.path} · ${t("file.copyFullPath")}`}
                    onClick={() => copySnippet(ws.path, t("ws.pathCopied"))}
                  >
                    <Icon name="folder" cls="xs" />
                    <span className="ell mono">{compactPath}</span>
                  </button>
                  <button
                    type="button"
                    className="ctxi-scope-chip is-btn"
                    aria-haspopup="dialog"
                    onClick={(e) => openPermPopover(e.currentTarget)}
                  >
                    <Icon name={PERM_ICON[agent.permissionMode]} cls="xs" />
                    <span>{t(`perm.${agent.permissionMode}`)}</span>
                  </button>
                  {detail.base.access.scopeFence ? (
                    <span className="ctxi-scope-chip">
                      {t(`right.scopeFence.${detail.base.access.scopeFence.kind}` as "right.scopeFence.spec")}
                    </span>
                  ) : null}
                  {detail.base.access.allowedPeerHostIds.length > 0 ? (
                    <button
                      type="button"
                      className="ctxi-scope-chip is-btn num"
                      aria-haspopup="dialog"
                      onClick={(e) => openPeersPopover(e.currentTarget)}
                    >
                      <Icon name="server" cls="xs" />
                      <span>
                        {t("right.allowedPeers")} · {detail.base.access.allowedPeerHostIds.length}
                      </span>
                    </button>
                  ) : null}
                </div>
              </section>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
});

function TurnTrajectoryChart({
  points,
  contextWindow,
  onSelectTurn,
}: {
  points: readonly ContextTurnPoint[];
  contextWindow: number | null;
  onSelectTurn: (pt: ContextTurnPoint) => void;
}) {
  const t = useT();
  const [activeIdx, setActiveIdx] = useState<number>(points.length - 1);
  const safeIdx = Math.min(activeIdx, points.length - 1);
  const focused = points[safeIdx] ?? points[points.length - 1];
  const prevPt = safeIdx > 0 ? points[safeIdx - 1] : null;
  const deltaIn = focused && prevPt ? focused.inputTokens - prevPt.inputTokens : null;
  const cachePct =
    focused && focused.inputTokens > 0 && focused.cacheReadTokens > 0
      ? Math.min(100, Math.round((focused.cacheReadTokens / focused.inputTokens) * 100))
      : null;

  const W = 480;
  const H = 92;
  const padX = 16;
  const padTop = 12;
  const padBottom = 20;
  const plotW = W - padX * 2;
  const plotH = H - padTop - padBottom;

  const peakVal = Math.max(1, ...points.map((p) => p.inputTokens));
  const showWarnGuide = Boolean(contextWindow && peakVal >= contextWindow * 0.55);
  const maxVal =
    showWarnGuide && contextWindow
      ? Math.max(peakVal * 1.12, Math.round(contextWindow * 0.85))
      : Math.round(peakVal * 1.18);
  const coords = points.map((pt, i) => {
    const x = points.length === 1 ? padX + plotW / 2 : padX + (i / (points.length - 1)) * plotW;
    const y = padTop + plotH - (pt.inputTokens / maxVal) * plotH;
    return { x, y, pt };
  });

  const linePath = coords.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
  const baselineY = padTop + plotH;
  const firstCoord = coords[0];
  const lastCoord = coords[coords.length - 1];
  const areaPath =
    firstCoord && lastCoord
      ? `${linePath} L${lastCoord.x.toFixed(1)},${baselineY.toFixed(1)} L${firstCoord.x.toFixed(1)},${baselineY.toFixed(1)} Z`
      : "";
  const warnY =
    contextWindow && contextWindow * 0.75 <= maxVal ? padTop + plotH - ((contextWindow * 0.75) / maxVal) * plotH : null;

  return (
    <div className="ctxi-chart-box">
      <div className="ctxi-chart-head">
        <span>{t("context.trajectoryTitle")}</span>
        {focused ? (
          <span className="ctxi-chart-focus num">
            <span>
              {t("context.turnMeta", {
                n: focused.turnIndex,
                inTok: fmtTokens(focused.inputTokens),
                outTok: fmtTokens(focused.outputTokens),
              })}
            </span>
            {deltaIn !== null && deltaIn !== 0 ? (
              <span className={`ctxi-pill num ${deltaIn < 0 ? "is-ok" : ""}`}>
                {deltaIn > 0 ? `+${fmtTokens(deltaIn)}` : `-${fmtTokens(Math.abs(deltaIn))}`}
              </span>
            ) : null}
            {cachePct !== null ? (
              <span className="ctxi-pill is-ok num">{t("context.cacheHit", { pct: cachePct })}</span>
            ) : null}
            {focused.costUsd !== null && focused.costUsd > 0 ? (
              <span className="ctxi-pill num">{fmtCost(focused.costUsd)}</span>
            ) : null}
            {focused.compacted ? <span className="ctxi-pill is-warn">{t("context.turnCompacted")}</span> : null}
            {focused.switchedExecutor ? (
              <span className="ctxi-pill is-accent">
                {t("context.turnSwitched", { exec: focused.switchedExecutor })}
              </span>
            ) : null}
          </span>
        ) : null}
      </div>

      <div className="ctxi-spark-wrap">
        <svg className="ctxi-spark-svg" viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
          <line className="ctxi-spark-base" x1={padX} y1={baselineY} x2={W - padX} y2={baselineY} />
          {warnY !== null ? <line className="ctxi-spark-guide" x1={padX} y1={warnY} x2={W - padX} y2={warnY} /> : null}
          {areaPath ? <path className="ctxi-spark-area" d={areaPath} /> : null}
          <path className="ctxi-spark-line" d={linePath} />
          {coords.map(({ x, y, pt }, idx) => {
            const isActive = idx === safeIdx;
            const showLabel = idx === 0 || idx === coords.length - 1 || isActive || Boolean(pt.compacted);
            return (
              <g key={pt.turnId}>
                <circle
                  cx={x}
                  cy={y}
                  r={isActive ? 4.5 : pt.compacted ? 4 : 3}
                  className={`ctxi-spark-dot${isActive ? " is-active" : ""}${pt.compacted ? " is-compact" : ""}`}
                />
                {showLabel ? (
                  <text x={x} y={H - 4} textAnchor="middle" className="ctxi-spark-lbl">
                    T{pt.turnIndex}
                  </text>
                ) : null}
              </g>
            );
          })}
        </svg>
        {coords.map(({ x, y, pt }, idx) => {
          const ptLabel = t("context.turnMeta", {
            n: pt.turnIndex,
            inTok: fmtTokens(pt.inputTokens),
            outTok: fmtTokens(pt.outputTokens),
          });
          return (
            <button
              key={pt.turnId}
              type="button"
              className="ctxi-spark-hit"
              style={{ left: `${(x / W) * 100}%`, top: `${(y / H) * 100}%` }}
              title={`${ptLabel} · ${t("context.consumerJumpTip", { n: pt.turnIndex })}`}
              aria-label={`${ptLabel} · ${t("context.consumerJumpTip", { n: pt.turnIndex })}`}
              onMouseEnter={() => setActiveIdx(idx)}
              onFocus={() => setActiveIdx(idx)}
              onClick={() => {
                setActiveIdx(idx);
                onSelectTurn(pt);
              }}
            />
          );
        })}
      </div>
    </div>
  );
}

/** Workspace-level fallback view when `context:<workspaceId>` is opened without an Agent. */
function WorkspaceOnlyContext({
  ws,
  project,
  workspaces,
  executors,
}: {
  ws: Workspace;
  project: Project | undefined;
  workspaces: readonly Workspace[];
  executors: readonly ExecutorInfo[];
}) {
  const api = useShell();
  const t = useT();
  const library = useHostTree((s) => s.library);

  const adopted = useMemo(() => {
    const skills: string[] = [];
    const mcps: string[] = [];
    const instructions: string[] = [];
    const seenSkills = new Set<string>();
    const seenMcps = new Set<string>();
    const seenInst = new Set<string>();
    const knownExecutors = new Set<string>(executors.map((e) => e.id));
    if (knownExecutors.size === 0) knownExecutors.add("codex");

    for (const entry of library) {
      if (entry.disabled) continue;
      const execPool = new Set<string>(knownExecutors);
      for (const target of entry.targets) execPool.add(target.executor);
      let enabled = false;
      for (const execId of execPool) {
        if (resolveLibraryTarget(entry, ws.id, execId).enabled) {
          enabled = true;
          break;
        }
      }
      if (!enabled) continue;
      const res = entry.resource;
      if (res.kind === "skill" && !seenSkills.has(res.name)) {
        seenSkills.add(res.name);
        skills.push(res.name);
      } else if (res.kind === "mcp" && !seenMcps.has(res.name)) {
        seenMcps.add(res.name);
        mcps.push(res.name);
      } else if (res.kind === "instruction" && !seenInst.has(res.name)) {
        seenInst.add(res.name);
        instructions.push(res.name);
      }
    }
    return { skills, mcps, instructions };
  }, [executors, library, ws.id]);

  const totalLibrary = adopted.skills.length + adopted.mcps.length + adopted.instructions.length;

  return (
    <div className="ctxi-scroll">
      <div className="ctxi-page">
        <header className="ctxi-head">
          <div className="ctxi-head-id">
            <span className="ctxi-head-mark" aria-hidden="true">
              <WorkspaceAvatar workspace={ws} size="sm" />
            </span>
            <div className="ctxi-head-copy">
              <h1 className="ctxi-head-title">{t("context.title")}</h1>
              <div className="ctxi-head-meta">
                {project ? (
                  <>
                    <ProjectAvatar project={project} workspaces={workspaces} size="xs" />
                    <span>{project.name}</span>
                    <span className="ctxi-head-sep" aria-hidden="true">
                      ·
                    </span>
                  </>
                ) : null}
                <span>{ws.name}</span>
                {ws.branch ? (
                  <>
                    <span className="ctxi-head-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="mono">{ws.branch}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>
          <div className="ctxi-head-acts">
            <button type="button" className="ctxi-act-btn" onClick={() => api.go("library")}>
              <span>{t("context.openLibrary")}</span>
              <Icon name="chev" cls="xs" />
            </button>
          </div>
        </header>

        <section className="ctxi-card" aria-label={t("context.libraryCard")}>
          <div className="ctxi-card-head">
            <span className="ctxi-card-ic" aria-hidden="true">
              <Icon name="suites" cls="xs" />
            </span>
            <h2 className="ctxi-card-title">{t("context.libraryCard")}</h2>
            <span className="ctxi-pill num">{totalLibrary}</span>
          </div>
          {totalLibrary === 0 ? (
            <p className="ctxi-quiet">{t("context.libraryEmpty")}</p>
          ) : (
            <div className="ctxi-list">
              {adopted.instructions.length > 0 ? (
                <div className="ctxi-subsec">
                  <div className="ctxi-subsec-head">
                    <span>{t("context.instructions")}</span>
                    <span className="num">{adopted.instructions.length}</span>
                  </div>
                  <div className="ctxi-chip-wrap">
                    {adopted.instructions.map((n) => (
                      <span key={n} className="orch-chip">
                        {n}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {adopted.skills.length > 0 ? (
                <div className="ctxi-subsec">
                  <div className="ctxi-subsec-head">
                    <span>{t("context.skills")}</span>
                    <span className="num">{adopted.skills.length}</span>
                  </div>
                  <div className="ctxi-chip-wrap">
                    {adopted.skills.map((n) => (
                      <span key={n} className="orch-chip mono">
                        {n}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
              {adopted.mcps.length > 0 ? (
                <div className="ctxi-subsec">
                  <div className="ctxi-subsec-head">
                    <span>{t("context.mcp")}</span>
                    <span className="num">{adopted.mcps.length}</span>
                  </div>
                  <div className="ctxi-chip-wrap">
                    {adopted.mcps.map((n) => (
                      <span key={n} className="orch-chip mono">
                        {n}
                      </span>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
