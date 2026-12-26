// Zero-side-effect read-only preview panel for Ramulus conversation history.
// Adapts cleanly across Desktop split pane, Tablet slide-over `.set-sheet`, and Mobile Master–Detail.

import {
  computeHighlightRanges,
  type HistorySessionSummary,
  type Item,
  parseHistoryQuery,
  unscopeIdentifier,
} from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { runCommand, useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Glyph, Icon } from "../../icons.tsx";
import type { FileOpenTargetOptions } from "../../markdown.tsx";
import { historyCopyItems } from "../../model/entity-copy.ts";
import { useShell, useTabHidden } from "../../shell/context.ts";
import { LoadMoreButton } from "../../ui/LoadMoreButton.tsx";
import { foldSubmenu, type MenuItem, useOverlays } from "../../ui/overlays.tsx";
import { focusComposerForTarget, openAgentDraftWithContext, writeClipboardText } from "../../workbench/actions.tsx";
import { SessionIdBadge } from "../../workbench/EntityIdChip.tsx";
import { agentKey, diffKey } from "../../workbench/keys.ts";
import { formatSnippetForPrompt } from "../../workbench/model/composer-snippet.ts";
import { buildTurnEntries, isHiddenSystemNote } from "../../workbench/model/entries.ts";
import {
  openWorkspaceFile,
  openWorkspaceFileLink,
  toWorkspaceCandidates,
} from "../../workbench/model/file-navigation.ts";
import { fileMentions } from "../../workbench/model/mentions.ts";
import { copyRichMarkdown } from "../../workbench/rich-copy.ts";
import { type ThreadActions, type ThreadMeta, ThreadSnapshotTurn } from "../../workbench/Thread.tsx";
import { ThreadLoading } from "../../workbench/ThreadLoading.tsx";
import {
  attachQuoteToTarget,
  buildQuoteSnippetMaterial,
  ThreadSelectionBar,
  type ThreadSelectionQuote,
} from "../../workbench/ThreadSelectionBar.tsx";
import { TurnRecord } from "../../workbench/TurnRecord.tsx";
import { escapeFindAttr, scrollToFindMatch, useThreadHighlights } from "../../workbench/thread-find.ts";
import type { HistorySessionActions } from "./HistoryList.tsx";
import {
  fileBasename,
  formatCostUsd,
  formatExactTimestamp,
  formatRelativeTime,
  formatTokensCompact,
  useHistoryUi,
} from "./store.ts";
import { useHistoryPreview } from "./use-history-preview.ts";

// ── Read-only item / turn renderers ──────────────────────────────────────────

function hasAnyMatch(text: string, needles: readonly string[]): boolean {
  if (!text || needles.length === 0) return false;
  return computeHighlightRanges(text, needles, 1).length > 0;
}

function itemMatchesNeedles(item: Item, needles: readonly string[]): boolean {
  if (needles.length === 0) return false;
  switch (item.kind) {
    case "user_message":
    case "agent_message":
    case "reasoning":
      return hasAnyMatch(item.text, needles);
    case "note":
      return !isHiddenSystemNote(item) && hasAnyMatch(item.text, needles);
    case "error":
      return hasAnyMatch(`${item.code} ${item.message}`, needles);
    case "tool_call":
      return (
        hasAnyMatch(item.title, needles) ||
        hasAnyMatch(item.output, needles) ||
        item.diffs.some((d) => hasAnyMatch(`${d.path}\n${d.patch ?? ""}\n${d.newText}`, needles))
      );
    case "agent_report":
      return hasAnyMatch(item.summary, needles);
    default:
      return false;
  }
}

// The preview is a saved window. Keep queued messages in place and leave live
// controls (approval, recovery, orchestration) in the original conversation.
function previewItem(item: Item): Item | null {
  switch (item.kind) {
    case "follow_up":
      return item.status === "withdrawn" || item.action === "compact" ? null : { ...item, kind: "user_message" };
    case "reasoning":
      if (!item.text.trim()) return null;
      return item.streaming ? { ...item, streaming: false } : item;
    case "agent_message":
      return item.streaming ? { ...item, streaming: false } : item;
    case "question":
      return item.status === "pending" ? null : item;
    case "user_message":
    case "tool_call":
    case "plan":
    case "error":
    case "agent_report":
    case "note":
    case "carried_context":
      return item;
    default:
      return null;
  }
}

// ── Main Preview Component ───────────────────────────────────────────────────

interface PreviewMatchAnchor {
  turnIndex: number;
  itemId: string;
}

export function HistoryPreview({
  session,
  mode,
  actions,
  onClose,
}: {
  session: HistorySessionSummary;
  mode: "split" | "sheet" | "mobile";
  actions: HistorySessionActions;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const overlays = useOverlays();
  const executors = useHostTree((s) => s.executors);
  const allWorkspaces = useHostTree((s) => s.workspaces);
  const workspaceCandidates = useMemo(() => toWorkspaceCandidates(allWorkspaces), [allWorkspaces]);
  const resolvedWs = useMemo(
    () =>
      (session.workspaceId ? allWorkspaces.find((w) => w.id === session.workspaceId) : undefined) ??
      (session.workspacePath ? allWorkspaces.find((w) => w.path === session.workspacePath && !w.archived) : undefined),
    [allWorkspaces, session.workspaceId, session.workspacePath],
  );
  const effectiveWsId = resolvedWs?.id ?? session.workspaceId ?? undefined;
  const effectiveWsPath = resolvedWs?.path ?? session.workspacePath ?? null;
  const sessionHostScope = useMemo(() => {
    if (effectiveWsId?.includes("~")) return effectiveWsId;
    if (session.agentId?.includes("~")) return session.agentId;
    const bareKey = session.key.replace(/^(?:ramulus|native):/, "");
    return bareKey.includes("~") ? bareKey : undefined;
  }, [effectiveWsId, session.agentId, session.key]);
  const handleOpenFile = useCallback(
    (path: string, line?: number, opts?: FileOpenTargetOptions) => {
      const targetWs = opts?.workspaceId ?? effectiveWsId;
      if (!targetWs) return;
      openWorkspaceFile(api, {
        workspaceId: targetWs,
        path,
        line,
        col: opts?.col,
        endLine: opts?.endLine,
        anchor: opts?.anchor,
        beside: true,
      });
    },
    [api, effectiveWsId],
  );
  const handleLink = useCallback(
    (href: string) => {
      openWorkspaceFileLink(api, {
        href,
        activeWorkspaceId: effectiveWsId,
        activeWorkspacePath: effectiveWsPath,
        beside: true,
      });
    },
    [api, effectiveWsId, effectiveWsPath],
  );

  const previewJumpTurn = useHistoryUi((s) => s.previewJumpTurn);
  const previewJumpItemId = useHistoryUi((s) => s.previewJumpItemId);
  const previewQuery = useHistoryUi((s) => s.previewQuery);
  const submittedQuery = useHistoryUi((s) => s.submittedQuery);
  const previewExpanded = useHistoryUi((s) => s.previewExpanded);
  const setPreviewExpanded = useHistoryUi((s) => s.setPreviewExpanded);

  const { page, loading, loadingOlder, loadOlder, canLoadOlder, offline, error } = useHistoryPreview(
    session,
    previewJumpTurn,
  );
  const convData = page?.data ?? null;
  const [actionBusy, setActionBusy] = useState(false);
  const [copyBusy, setCopyBusy] = useState(false);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  const scrollRef = useRef<HTMLDivElement>(null);

  const effectiveQuery = (previewQuery ?? submittedQuery ?? "").trim();
  const highlightNeedles = useMemo(() => {
    if (!effectiveQuery) return [];
    const parsed = parseHistoryQuery(effectiveQuery);
    return parsed.terms;
  }, [effectiveQuery]);

  // Escape & mobile custom back event closes preview cleanly
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (mode === "sheet" || mode === "mobile")) {
        e.preventDefault();
        onClose();
      }
    };
    const onMobileBack = (e: Event) => {
      if (mode === "mobile") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("ramulus:history-back", onMobileBack);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("ramulus:history-back", onMobileBack);
    };
  }, [mode, onClose]);

  // Preserve turn anchors for paging, search and quotes. A running preview has no live plan dock.
  const groupedRamulus = useMemo(() => {
    if (!convData) return [];
    const byTurn = new Map<string, Item[]>();
    for (const raw of convData.items) {
      const item = previewItem(raw);
      if (!item) continue;
      const arr = byTurn.get(item.turnId) ?? [];
      arr.push(item);
      byTurn.set(item.turnId, arr);
    }
    return convData.turns
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((turn, index, turns) => {
        const items = (byTurn.get(turn.id) ?? []).slice().sort((a, b) => a.order - b.order);
        return {
          turn,
          items,
          entries: buildTurnEntries(
            turn,
            items,
            index === turns.length - 1 && !convData.hasNewer && turn.status !== "running",
          ).filter((e) => e.k !== "live" && e.k !== "unknownTurn"),
        };
      });
  }, [convData]);

  const prependScrollHeightRef = useRef<number | null>(null);
  const handleLoadOlder = useCallback(async () => {
    const scroller = scrollRef.current;
    if (scroller) prependScrollHeightRef.current = scroller.scrollHeight;
    try {
      await loadOlder();
    } catch {
      prependScrollHeightRef.current = null;
    }
  }, [loadOlder]);

  const renderedTurnCount = groupedRamulus.length;
  useLayoutEffect(() => {
    const prevHeight = prependScrollHeightRef.current;
    if (prevHeight == null || loadingOlder || renderedTurnCount === 0) return;
    const scroller = scrollRef.current;
    prependScrollHeightRef.current = null;
    if (!scroller) return;
    const delta = scroller.scrollHeight - prevHeight;
    if (delta > 0) scroller.scrollTop += delta;
  }, [loadingOlder, renderedTurnCount]);

  // Compute match anchors for the in-preview match navigator
  const matches = useMemo<PreviewMatchAnchor[]>(() => {
    if (highlightNeedles.length === 0) return [];
    const list: PreviewMatchAnchor[] = [];
    for (const { turn, items } of groupedRamulus) {
      for (const item of items) {
        if (itemMatchesNeedles(item, highlightNeedles)) list.push({ turnIndex: turn.index, itemId: item.id });
      }
    }
    return list;
  }, [groupedRamulus, highlightNeedles]);

  // Align initial activeMatchIdx with clicked snippet's turn/item
  useEffect(() => {
    if (matches.length === 0) return;
    if (previewJumpItemId) {
      const idx = matches.findIndex((m) => m.itemId === previewJumpItemId);
      if (idx >= 0) {
        setActiveMatchIdx(idx);
        return;
      }
    }
    if (previewJumpTurn != null) {
      const idx = matches.findIndex((m) => m.turnIndex === previewJumpTurn);
      if (idx >= 0) {
        setActiveMatchIdx(idx);
        return;
      }
    }
    setActiveMatchIdx(0);
  }, [matches, previewJumpItemId, previewJumpTurn]);

  const activeAnchor = matches[activeMatchIdx] ?? null;
  const focusedTurn = activeAnchor?.turnIndex ?? previewJumpTurn;
  const focusedItemId = activeAnchor?.itemId ?? previewJumpItemId;

  const hidden = useTabHidden();
  useThreadHighlights(scrollRef, highlightNeedles, focusedItemId, hidden || loading || !!error);
  const threadMeta = useMemo<ThreadMeta>(() => {
    const ids = new Set(matches.map((match) => match.itemId));
    return {
      unresolvedTurnId: null,
      checkingTurn: null,
      restorableTurnId: null,
      requestErrors: {},
      pendingRequests: new Set(),
      activeFindEntryId: focusedItemId,
      findMatchEntryIds: ids,
      findAutoExpandEntryIds: ids,
    };
  }, [focusedItemId, matches]);

  const threadActions = useMemo<ThreadActions>(() => {
    const agentId = session.agentId;
    const readOutput = api.host.client.readToolOutput?.bind(api.host.client);
    return {
      agent: {
        id: agentId ?? session.key,
        workspaceId: effectiveWsId ?? "",
        workspacePath: effectiveWsPath ?? undefined,
        executor: session.executor,
        title: session.title,
      },
      workspaces: workspaceCandidates,
      openFile: handleOpenFile,
      onLink: handleLink,
      openDiff: (path, workspaceId) => {
        const id = workspaceId ?? effectiveWsId;
        if (id) api.openTab(diffKey(id, "unstaged", path), { dest: "workbench", beside: true });
      },
      openAgent: (id) => api.openTab(agentKey(id), { dest: "workbench", beside: true }),
      copy: (text) =>
        void writeClipboardText(text).then((ok) => {
          if (ok) api.overlays.toast(t("msg.copied"));
        }),
      copyRich: (text) =>
        void copyRichMarkdown(text).then((ok) => {
          if (ok) api.overlays.toast(t("msg.copied"));
        }),
      ...(agentId
        ? {
            forkFromTurn: async (turnId) => {
              await actions.forkSession(session, turnId);
            },
            copyContextUpToTurn: (turnId) => actions.copyContext(session, turnId),
          }
        : {}),
      ...(agentId && readOutput
        ? {
            readToolOutput: (itemId, offset, limit, signal) =>
              readOutput(agentId, itemId, { offset, limit, ...(signal ? { signal } : {}) }),
          }
        : {}),
      inspectTurn: (turnId, output) => {
        const data = groupedRamulus.find(({ turn }) => turn.id === turnId);
        if (data)
          api.overlays.dialog(() => <TurnRecord turn={data.turn} items={data.items} />, {
            title: t(output ? "recovery.output" : "recovery.record"),
            cls: "wide",
          });
      },
      canAnswer: false,
      canStop: false,
      answerPermission: () => {},
      focusQuestion: () => {},
      stop: () => {},
      checkTurn: () => {},
      restoreInput: () => {},
    };
  }, [
    session,
    api,
    actions,
    effectiveWsId,
    effectiveWsPath,
    workspaceCandidates,
    handleOpenFile,
    handleLink,
    groupedRamulus,
    t,
  ]);

  useEffect(() => {
    if (loading || hidden) return;
    const scroller = scrollRef.current;
    if (!scroller || scroller.dataset.histSession !== session.key) return;
    const entry = focusedItemId
      ? scroller.querySelector<HTMLElement>(`[data-find-entry="${escapeFindAttr(focusedItemId)}"]`)
      : null;
    if (entry && highlightNeedles.length && scrollToFindMatch(scroller, entry, highlightNeedles)) return;
    const target =
      entry ?? (focusedTurn != null ? scroller.querySelector<HTMLElement>(`[data-hist-turn="${focusedTurn}"]`) : null);
    target?.scrollIntoView?.({ block: "center" });
  }, [focusedItemId, focusedTurn, loading, hidden, session.key, highlightNeedles]);

  const runAction = async (fn: () => Promise<unknown>) => {
    if (actionBusy) return;
    setActionBusy(true);
    try {
      await fn();
    } finally {
      setActionBusy(false);
    }
  };

  const previewRef = useRef<HTMLElement>(null);

  const handleHistorySelectionAddToChat = useCallback(
    (quote: ThreadSelectionQuote, note?: string) => {
      const mat = buildQuoteSnippetMaterial({
        surface: "history",
        quote,
        note,
        agentId: session.agentId,
        agentTitle: session.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : t("sel.snippet.historyQuote"),
      });
      const hostState = api.host.getState();
      const linkedAgent = session.agentId
        ? hostState.agents.find((a) => a.id === session.agentId && !a.archived)
        : undefined;
      let targetKey: string | null = null;
      let targetTitle = session.title;
      if (linkedAgent) {
        targetKey = agentKey(linkedAgent.id);
        targetTitle = linkedAgent.title || session.title;
        attachQuoteToTarget(api, targetKey, mat);
      } else {
        const wsId = effectiveWsId ?? api.ui.getState().ws ?? hostState.workspaces.find((w) => !w.archived)?.id ?? null;
        if (!wsId) return;
        targetKey = openAgentDraftWithContext(api, wsId, "", mat, { stayInPlace: true, focus: false });
        targetTitle = t("sel.target.draft");
      }
      const openTarget = () => {
        if (!targetKey) return;
        api.openTab(targetKey, { dest: "workbench" });
        focusComposerForTarget(api, targetKey);
      };
      const loc =
        quote.turnIndex != null && quote.turnIndex > 0
          ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
          : t("sel.snippet.historyQuote");
      api.overlays.toast(
        note?.trim()
          ? t("sel.annotateAddedToast", { loc, target: targetTitle })
          : t("sel.addedToast", { loc, target: targetTitle }),
        {
          kind: "ok",
          ms: 3400,
          action: { label: t("sel.viewTarget"), run: openTarget },
        },
      );
    },
    [api, effectiveWsId, session.agentId, session.title, t],
  );

  const handleHistorySelectionAskInFork = useCallback(
    async (quote: ThreadSelectionQuote, question: string) => {
      if (!session.agentId) return;
      const newAgentId = await actions.forkSession(session, quote.turnId);
      if (!newAgentId) return;
      const newTargetKey = agentKey(newAgentId);
      const quoteMat = buildQuoteSnippetMaterial({
        surface: "history",
        quote,
        agentId: session.agentId,
        agentTitle: session.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : t("sel.snippet.historyQuote"),
      });
      const trimmedQ = question.trim();
      if (trimmedQ) {
        const composedText = [trimmedQ, formatSnippetForPrompt(quoteMat)].filter(Boolean).join("\n\n");
        const hostState = api.host.getState();
        const mentions = fileMentions(composedText, null, hostState.agents, hostState.workspaces);
        const sendRes = await runCommand(api.host, "agent.send", {
          agentId: newAgentId,
          text: composedText,
          mentions,
          mode: "queue",
        });
        if (!sendRes.error) {
          api.overlays.toast(t("sel.askInForkSentToast"), { kind: "ok", ms: 2600 });
          return;
        }
        api.overlays.toast(sendRes.error, { kind: "err" });
        api.ui.getState().set((s) => ({
          drafts: { ...s.drafts, [newTargetKey]: trimmedQ },
        }));
      }
      attachQuoteToTarget(api, newTargetKey, quoteMat);
      focusComposerForTarget(api, newTargetKey);
      api.overlays.toast(t("sel.askInForkOpenedToast"), { kind: "ok", ms: 2400 });
    },
    [actions, api, session, t],
  );

  const runCopy = async (fn: () => Promise<void>) => {
    if (copyBusy) return;
    setCopyBusy(true);
    try {
      await fn();
    } finally {
      setCopyBusy(false);
    }
  };

  const openOverflowMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [
      ...(session.archived
        ? [
            {
              label: t("history.preview.openReadOnly"),
              icon: "externalLink" as const,
              run: () => actions.openInWorkbench(session, jumpPayload),
            },
          ]
        : []),
      {
        label: t("history.preview.fork"),
        icon: "fork" as const,
        disabled: actionBusy,
        run: () => void runAction(() => actions.forkSession(session)),
      },
      {
        label: t("history.preview.copyContext"),
        icon: "copyContext",
        disabled: copyBusy,
        run: () => void runCopy(() => actions.copyContext(session)),
      },
      {
        label: t("history.preview.handoff"),
        icon: "agent",
        disabled: actionBusy,
        run: () => void runAction(() => actions.handOff(session)),
      },
      { sep: true },
      ...historyCopyItems(api, session),
      ...foldSubmenu(t("chat.export"), "download", [
        {
          label: t("history.preview.exportMd"),
          icon: "download",
          run: () => void runAction(() => actions.exportSession(session, "markdown")),
        },
        {
          label: t("history.preview.exportJson"),
          icon: "code",
          run: () => void runAction(() => actions.exportSession(session, "json")),
        },
      ]),
      ...(!session.archived
        ? [
            { sep: true as const },
            {
              label: t("agent.archive"),
              icon: "archive" as const,
              run: () => void runAction(() => actions.archiveSingle(session)),
            },
          ]
        : []),
    ];
    overlays.menu(anchor, items, { align: "end" });
  };

  const execName =
    executors.find((e) => e.id === session.executor || unscopeIdentifier(e.id) === unscopeIdentifier(session.executor))
      ?.name ?? session.executor;
  const tokStr = formatTokensCompact(session.inputTokens, session.outputTokens);
  const costStr = formatCostUsd(session.costUsd);

  const jumpPayload = {
    turnIndex: focusedTurn,
    itemId: focusedItemId,
    query: effectiveQuery || null,
  };

  const primaryAction = session.archived ? (
    <button
      type="button"
      className="btn primary sm"
      disabled={actionBusy}
      onClick={() => void runAction(() => actions.restoreAndOpen(session, jumpPayload))}
    >
      <Icon name="reset" cls="xs" />
      <span>{t("history.preview.restoreAndOpen")}</span>
    </button>
  ) : (
    <button type="button" className="btn primary sm" onClick={() => actions.openInWorkbench(session, jumpPayload)}>
      <Icon name="externalLink" cls="xs" />
      <span>{t("history.preview.openWorkbench")}</span>
    </button>
  );

  const content = (
    <aside
      ref={previewRef}
      className={`hist-preview is-${mode}`}
      aria-label={session.title}
      data-readonly="true"
      title={t("history.preview.readOnlyNote")}
    >
      <div className="hist-prev-top">
        <div className="hist-prev-head">
          {mode === "mobile" ? (
            <button type="button" className="ibtn hist-mobile-back" aria-label={t("wizard.back")} onClick={onClose}>
              <Icon name="back" cls="sm" />
            </button>
          ) : null}
          <span className="dtile hist-tile" aria-hidden="true">
            <ExecLogo executor={session.executor} />
            {session.state && session.state !== "idle" ? (
              <span className="dbadge">
                <Glyph state={session.state} label={session.state} />
              </span>
            ) : null}
          </span>
          <h2 className="hist-prev-title" title={session.title}>
            {session.title}
          </h2>
          <div className="hist-prev-head-acts">
            {primaryAction}
            <button
              type="button"
              className="ibtn sm hist-prev-more"
              aria-label={t("mob.moreActions")}
              onClick={(e) => openOverflowMenu(e.currentTarget)}
            >
              <Icon name="more" cls="sm" />
            </button>
            {mode === "split" ? (
              <button
                type="button"
                className="ibtn sm"
                aria-label={previewExpanded ? t("common.close") : t("history.preview.openReadOnly")}
                aria-pressed={previewExpanded}
                onClick={() => setPreviewExpanded(!previewExpanded)}
              >
                <Icon name={previewExpanded ? "fullscreenExit" : "fullscreen"} cls="xs" />
              </button>
            ) : null}
            {mode !== "mobile" ? (
              <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
                <Icon name="x" cls="sm" />
              </button>
            ) : null}
          </div>
        </div>
        <div className="hist-prev-meta">
          <span>{execName}</span>
          {session.model ? <span className="mono">{session.model}</span> : null}
          {(session.workspaceName ?? (session.workspacePath ? fileBasename(session.workspacePath) : null)) ? (
            <span>{session.workspaceName ?? (session.workspacePath ? fileBasename(session.workspacePath) : "")}</span>
          ) : null}
          {session.branch ? <span className="mono">{session.branch}</span> : null}
          <time className="num" title={formatExactTimestamp(session.updatedAt, locale)}>
            {formatRelativeTime(session.updatedAt, t)}
          </time>
          {tokStr ? <span className="num">{tokStr}</span> : null}
          {costStr ? <span className="num">{costStr}</span> : null}
          {session.nativeRef ? (
            <SessionIdBadge
              compact
              executor={session.nativeRef.executor}
              executorName={execName}
              nativeId={session.nativeRef.nativeId}
              hostId={session.hostId}
              tag={t("history.badge.linkedNative")}
            />
          ) : null}
        </div>

        {matches.length > 0 ? (
          <section
            className="hist-match-nav"
            aria-label={t("history.preview.hitNav", { current: activeMatchIdx + 1, total: matches.length })}
          >
            <Icon name="search" cls="xs" />
            <span className="num">
              {t("history.preview.hitNav", { current: activeMatchIdx + 1, total: matches.length })}
            </span>
            <div className="hist-match-nav-btns">
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("history.prevMatch")}
                onClick={() => setActiveMatchIdx((i) => (i - 1 + matches.length) % matches.length)}
              >
                <Icon name="arrowUp" cls="xs" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("history.nextMatch")}
                onClick={() => setActiveMatchIdx((i) => (i + 1) % matches.length)}
              >
                <Icon name="arrowDown" cls="xs" />
              </button>
            </div>
          </section>
        ) : null}

        {offline && page ? (
          <div className="hist-banner is-warn hist-prev-banner" role="status">
            <div className="hist-banner-body">
              <Icon name="info" cls="xs" />
              <span>{t("history.offlineBanner", { names: session.hostName })}</span>
            </div>
          </div>
        ) : null}
      </div>

      <div ref={scrollRef} className="hist-prev-body" data-hist-session={session.key}>
        {loading ? (
          <div className="col hist-transcript">
            <ThreadLoading compact />
          </div>
        ) : error ? (
          <div className="hist-prev-state is-err">
            <Icon name="shield" cls="sm" />
            <span>{error}</span>
          </div>
        ) : (
          <div className="col hist-transcript">
            {convData?.hasMore ? (
              <div className="hist-prev-older">
                <LoadMoreButton
                  className="sm"
                  pending={loadingOlder}
                  disabled={!canLoadOlder}
                  icon="arrowUp"
                  label={t("history.preview.loadOlder")}
                  onClick={() => void handleLoadOlder()}
                />
              </div>
            ) : null}
            {groupedRamulus.length === 0 ? (
              <div className="hist-prev-state">{t("history.preview.emptyTurns")}</div>
            ) : (
              groupedRamulus.map(({ turn, entries }) => (
                <section
                  key={turn.id}
                  className="hist-turn"
                  data-hist-turn={turn.index}
                  data-hist-turn-id={turn.id}
                  data-hist-focused={focusedTurn === turn.index && !focusedItemId ? "true" : undefined}
                >
                  <div className="hist-turn-h">
                    <span className="hist-turn-pill num">#T{turn.index}</span>
                    <time className="num dim" title={formatExactTimestamp(turn.startedAt, locale)}>
                      {formatRelativeTime(turn.startedAt, t)}
                    </time>
                    {turn.status !== "completed" ? (
                      <span className={`tag ${turn.status === "failed" ? "err" : "att"}`}>{turn.status}</span>
                    ) : null}
                  </div>
                  <ThreadSnapshotTurn
                    hostScopeId={sessionHostScope}
                    entries={entries}
                    actions={threadActions}
                    meta={threadMeta}
                  />
                </section>
              ))
            )}
          </div>
        )}
      </div>
      <ThreadSelectionBar
        containerRef={previewRef}
        scrollRef={scrollRef}
        surface="history"
        disabled={loading || Boolean(error)}
        onAddToChat={handleHistorySelectionAddToChat}
        onAskInFork={session.agentId ? handleHistorySelectionAskInFork : undefined}
      />
    </aside>
  );

  if (mode === "sheet") {
    return (
      <>
        <div className="hist-sheet-backdrop" aria-hidden="true" onClick={onClose} />
        <div className="hist-sheet">{content}</div>
      </>
    );
  }

  return content;
}
