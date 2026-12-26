// Agent conversation tab: streamlined thread without redundant pinned header bar,
// optimistic send + immediate 0s timing, critically-damped auto-follow scroll with floating
// jump-to-latest pill, and composer dock. Reads through the store; writes only through commands.

import { cacheScopeKey, conversationChangeHint, newCommandId } from "@ramulus/client";
import type {
  Agent,
  AttachmentRef,
  BuiltinSkillsPolicy,
  ContextCarryPreset,
  ConversationSearchScope,
  Item,
  ItemOf,
  Mention,
  PermissionMode,
  ProfilePackage,
  Receipt,
  ReviewTarget,
  SuitePackage,
  Turn,
  TurnCheckpoint,
} from "@ramulus/core";
import {
  agentArchiveHasActiveWork,
  automaticApprovalOption,
  normalizeBuiltinSkillsPolicy,
  parseHistoryQuery,
  pendingFollowUps,
  permissionModeAvailable,
  unscopeIdentifier,
} from "@ramulus/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { formatUserError } from "../errors.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { runCommand, useConversation, useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, ProviderLogo } from "../icons.tsx";
import { agentCopyItems } from "../model/entity-copy.ts";
import { notifyPermissionChange } from "../model/host-permission-settings.ts";
import { useHostResource } from "../model/use-host-resource.ts";
import { useWindowForeground } from "../model/window-foreground.ts";
import { useWorkspaceFiles, WorkspaceFileLookupContext, workspaceReferencePaths } from "../model/workspace-files.ts";
import { createQuickEncryptedShare, isCloudShareSignedIn } from "../settings/quick-encrypted-share.ts";
import { useFormTier, useShell, useStageSplitCapability, useTabHidden } from "../shell/context.ts";
import { isTouchContextMenu, triggerHaptic } from "../shell/environment.ts";
import { draftBlobStore } from "../state/draft-store.ts";
import { panes } from "../state/layout.ts";
import { answerScope, outboxStore } from "../state/outbox-store.ts";
import { primaryChord, resolveShortcutEvent } from "../state/shortcuts.ts";
import { composerOf, newId, useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import { LoadMoreButton } from "../ui/LoadMoreButton.tsx";
import { foldSubmenu, type MenuItem } from "../ui/overlays.tsx";
import { LoadingDots, SurfacePending } from "../ui/SurfacePending.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { ActivitySlot } from "./ActivitySection.tsx";
import {
  agentContextAndExportMenuItems,
  archiveBlockReason,
  copyAgentContext,
  focusComposerForTarget,
  forkAgentWithFeedback,
  forkLineageLabel,
  forkStrategyLabel,
  handOffAgentContext,
  toggleArchive,
  toggleWorkspaceArchive,
  willUseNativeFork,
  writeClipboardText,
} from "./actions.tsx";
import { answerRequest } from "./answer.ts";
import { Composer, configureOutcomeFromCommand, type SendRequest } from "./Composer.tsx";
import { formatCompactToast } from "./ContextRing.tsx";
import {
  type DraftOrchSelection,
  formatOrchSelectionLabel,
  resolveDraftOrchState,
  resolveProfileChoices,
  resolveSuiteChoices,
} from "./draft-orch-model.ts";
import { FollowUpQueue, type QueueOptimisticLaunch } from "./FollowUpQueue.tsx";
import { canEnableFullAutopilot, enableFullAutopilot } from "./full-autopilot.tsx";
import { HostChip, useWorkspaceHostSource } from "./HostChip.tsx";
import { JumpToLatest } from "./JumpToLatest.tsx";
import { agentKey, diffKey, goalKey, graphKey, wtDiffKey } from "./keys.ts";
import {
  buildAgentAuthMenuItems,
  EMPTY_ACCOUNT_POOLS,
  EMPTY_AGENT_PROFILES,
  EMPTY_EXECUTOR_BINDINGS,
  EMPTY_VAULT_CREDENTIALS,
  resolveAgentAuth,
} from "./model/agent-auth.ts";
import { formatSnippetForPrompt } from "./model/composer-snippet.ts";
import {
  type ConversationJumpRequest,
  consumeConversationJump,
  peekConversationJump,
  subscribeConversationJump,
} from "./model/conversation-jump.ts";
import { createConversationRelationsSelector } from "./model/conversation-relations.ts";
import {
  activePlanOf,
  buildEntries,
  clearFirstPrompt,
  type Entry,
  entryKey,
  formatToolInput,
  type OptimisticSend,
  pendingFirstPrompt,
  pendingQuestions,
  recordOptimisticTurnStart,
} from "./model/entries.ts";
import { openWorkspaceFile, openWorkspaceFileLink, toWorkspaceCandidates } from "./model/file-navigation.ts";
import { fileMentions } from "./model/mentions.ts";
import { sameThreadTasks, threadTasks } from "./model/native-tasks.ts";
import { usePendingForks } from "./model/pending-forks.ts";
import { deriveTurnBranches, getTurn1Siblings, recordTurn1Sibling } from "./model/turn-branches.ts";
import { PlanDock } from "./PlanDock.tsx";
import { copyRichMarkdown } from "./rich-copy.ts";
import {
  OpeningPrompt,
  type ThreadActions,
  type ThreadAgentIdentity,
  type ThreadMeta,
  ThreadView,
  type ThreadViewHandle,
  type TurnBranchInfo,
} from "./Thread.tsx";
import { ThreadLoading, ThreadPanePending } from "./ThreadLoading.tsx";
import {
  attachQuoteToTarget,
  buildQuoteSnippetMaterial,
  ThreadSelectionBar,
  type ThreadSelectionQuote,
} from "./ThreadSelectionBar.tsx";
import { originalInput, TurnRecord } from "./TurnRecord.tsx";
import {
  escapeFindAttr,
  findScrollArea,
  firstFindRange,
  scrollToFindMatch,
  useThreadHighlights,
} from "./thread-find.ts";
import { canNestedScrollConsumeY } from "./thread-touch.ts";
import { hasRichUserMarkdown } from "./UserMessageContent.tsx";
import { useAuthorizedSubmission } from "./use-draft-submission.ts";
import { useObserveAgent } from "./use-observed-agents.ts";
import { prefersReducedMotion } from "./use-smooth-stream.ts";
import {
  type ThreadReadingAnchor,
  threadScrollScale,
  useThreadArrivals,
  useThreadScroll,
} from "./use-thread-scroll.ts";
import { useTurnCheckpoints } from "./use-turn-checkpoints.ts";

interface AcceptedHandoff extends OptimisticSend {
  turnId: string | null;
  baseTurnIndex: number | null;
}

const EMPTY_ITEMS: Item[] = [];
const EMPTY_TURNS: Turn[] = [];
const EMPTY_QUESTIONS: ItemOf<"question">[] = [];
const quietQuestionsKey = (item: ItemOf<"question">) => `thread:${item.agentId}:quiet-questions:${item.turnId}`;
const FIND_SCOPES: readonly ConversationSearchScope[] = ["all", "messages", "tools", "errors", "reasoning"];
const AUTO_LOAD_EDGE_MIN_PX = 160;
const AUTO_LOAD_EDGE_MAX_PX = 320;
const WHEEL_LOAD_EDGE_PX = 16;
const AUTO_LOAD_COOLDOWN_MS = 380;
const DETACH_MIN_TRAVEL_PX = 24;
const PREFETCH_OLDER_ROOT_MARGIN = "1800px 0px 0px";
const PREFETCH_PINNED_IDLE_MS = 600;
const TOUCH_PULL_LOAD_THRESHOLD_PX = 36;

function computeAutoLoadEdgePx(clientHeight: number, maxTop: number): number {
  const viewportEdge = Math.min(AUTO_LOAD_EDGE_MAX_PX, Math.max(AUTO_LOAD_EDGE_MIN_PX, Math.round(clientHeight * 0.3)));
  if (maxTop <= 0) return viewportEdge;
  return Math.min(viewportEdge, Math.max(48, Math.round(maxTop * 0.45)));
}

interface FindHit {
  entryId: string;
  turnIndex: number | null;
}

function entryHasItemId(entry: Entry, itemId: string): boolean {
  if (entry.id === itemId) return true;
  if (entry.k === "process") return entry.steps.some((step) => step.id === itemId);
  if (entry.k === "delegation") return entry.items.some((it) => it.id === itemId);
  if (entry.k === "subagent") return entry.items.some((it) => it.id === itemId);
  return false;
}

// Count each new reply once. Streaming edits, tools and history prepends are not new messages.
function useUnseenReplies(agentId: string, entries: readonly Entry[], fresh: Set<string>, reading: boolean) {
  const [count, setCount] = useState(0);
  const previous = useRef({ agentId, fresh, reading });
  useEffect(() => {
    const prev = previous.current;
    previous.current = { agentId, fresh, reading };
    if (!reading || !prev.reading || prev.agentId !== agentId) {
      setCount(0);
      return;
    }
    if (fresh === prev.fresh || !fresh.size) return;
    let added = 0;
    for (const entry of entries) {
      if (entry.k === "prose" && fresh.has(entry.id) && !prev.fresh.has(entry.id)) added++;
    }
    if (added) setCount((n) => n + added);
  }, [agentId, entries, fresh, reading]);
  return reading ? count : 0;
}

function resolveEntryIdForTurn(entries: readonly Entry[], items: readonly Item[], turnId: string): string | null {
  const turnItems = items.filter((it) => it.turnId === turnId && it.kind !== "follow_up");
  const preferred =
    turnItems.find((it) => it.kind === "user_message") ??
    turnItems.find((it) => it.kind === "agent_message") ??
    turnItems[0];
  if (preferred && entries.some((e) => entryHasItemId(e, preferred.id))) return preferred.id;
  for (const it of turnItems) {
    if (entries.some((e) => entryHasItemId(e, it.id))) return it.id;
  }
  return null;
}

function matchesNeedle(text: string, lowNeedle: string): boolean {
  return text.length > 0 && text.toLowerCase().includes(lowNeedle);
}

// Cache match bits for immutable items during one active query. Never retain tool
// output copies or turn positions: a new window can move a match without editing it.
function createLocalMatcher(query: string) {
  const q = query.trim().toLowerCase();
  const matches = new WeakMap<object, boolean>();
  function test(item: object, value: () => string) {
    const previous = matches.get(item);
    if (previous !== undefined) return previous;
    const hit = matchesNeedle(value(), q);
    matches.set(item, hit);
    return hit;
  }
  return { q, test };
}

function collectLocalFindHits(
  entries: readonly Entry[],
  matcher: ReturnType<typeof createLocalMatcher>,
  scope: ConversationSearchScope,
  turnIndexById: ReadonlyMap<string, number>,
  out: FindHit[] = [],
): FindHit[] {
  const { q, test } = matcher;
  if (!q) return out;
  const allowMsg = scope === "all" || scope === "messages";
  const allowTools = scope === "all" || scope === "tools";
  const allowErr = scope === "all" || scope === "errors";
  const allowThink = scope === "all" || scope === "reasoning";

  const matchToolItem = (it: ItemOf<"tool_call">) => {
    if (!allowTools && !(allowErr && it.status === "failed")) return;
    if (
      test(it, () => {
        const parts: string[] = [it.title, it.output];
        const formattedIn = formatToolInput(it.input);
        if (formattedIn) parts.push(formattedIn);
        for (const loc of it.locations) parts.push(loc.path);
        for (const nested of it.nestedCalls ?? []) {
          parts.push(nested.name);
          if (nested.summary) parts.push(nested.summary);
          if (nested.error) parts.push(nested.error);
        }
        for (const d of it.diffs) {
          parts.push(d.path);
          if (d.patch) parts.push(d.patch);
          if (d.oldText) parts.push(d.oldText);
          if (d.newText) parts.push(d.newText);
        }
        return parts.join("\n");
      })
    ) {
      out.push({ entryId: it.id, turnIndex: turnIndexById.get(it.turnId) ?? null });
    }
  };

  for (const e of entries) {
    switch (e.k) {
      case "user": {
        if (!allowMsg) break;
        if (
          test(e.item, () =>
            [
              e.item.text,
              ...e.item.mentions.map((m) => `${m.label} ${m.ref}`),
              ...(e.item.attachments ?? []).map((a) => `${a.name} ${a.sourcePath ?? ""}`),
            ].join("\n"),
          )
        ) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "prose": {
        if (allowMsg && test(e.item, () => e.item.text)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "carriedContext": {
        if (!allowMsg) break;
        const b = e.item.bundle;
        if (
          test(
            e.item,
            () => `${b.sourceTitle}\n${b.modifiedFiles.join(" ")}\n${b.referencedFiles.join(" ")}\n${b.markdown}`,
          )
        ) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "think": {
        if (allowThink && test(e.item, () => e.item.text)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "tool": {
        matchToolItem(e.item);
        break;
      }
      case "process": {
        for (const step of e.steps) {
          if (step.k === "think") {
            if (allowThink && test(step.item, () => step.item.text)) {
              out.push({ entryId: step.id, turnIndex: turnIndexById.get(step.item.turnId) ?? null });
            }
          } else if (step.k === "plan") {
            if (allowMsg && matchesNeedle(step.item.entries.map((row) => row.text).join("\n"), q)) {
              out.push({ entryId: step.id, turnIndex: turnIndexById.get(step.item.turnId) ?? null });
            }
          } else {
            matchToolItem(step.item);
          }
        }
        break;
      }
      case "fail": {
        if (allowErr && matchesNeedle(`${e.item.code}\n${e.item.message}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "note": {
        if (allowMsg && matchesNeedle(e.item.text, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "plan": {
        if (allowMsg && matchesNeedle(e.item.entries.map((row) => row.text).join("\n"), q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "approval": {
        if (allowTools && matchesNeedle(`${e.item.title}\n${e.item.detail ?? ""}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "question": {
        if (!allowMsg) break;
        const answers = e.item.answers ? Object.values(e.item.answers).flat().join("\n") : "";
        const prompts = e.item.questions.map((row) => row.prompt).join("\n");
        if (matchesNeedle(`${prompts}\n${answers}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "agentReport": {
        const isErr = e.item.status === "failed" || e.item.status === "blocked";
        if (!allowMsg && !(allowErr && isErr)) break;
        const hay = [
          e.item.summary,
          e.item.nextAction ?? "",
          ...e.item.findings.map((f) => `${f.title}\n${f.detail}`),
          ...e.item.artifacts.map((a) => `${a.label} ${a.ref}`),
        ].join("\n");
        if (matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "delegation": {
        for (const it of e.items) {
          if (!allowMsg && !(allowErr && it.status === "failed")) continue;
          const hay = [it.title, it.executor, it.profile ?? "", it.branch ?? "", it.hostName ?? ""].join("\n");
          if (matchesNeedle(hay, q)) {
            out.push({ entryId: it.id, turnIndex: turnIndexById.get(it.turnId) ?? null });
          }
        }
        break;
      }
      case "crossQuestion": {
        if (allowMsg && matchesNeedle(`${e.item.question}\n${e.item.reply ?? ""}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "worktreeOp": {
        if (!allowTools && !(allowErr && e.item.status === "failed")) break;
        const hay = [e.item.branch ?? "", e.item.targetPath, e.item.message ?? "", ...e.item.conflictedFiles].join(
          "\n",
        );
        if (matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "computerActivity": {
        if (allowTools && matchesNeedle(`${e.item.targetLabel}\n${e.item.appName ?? ""}\n${e.item.lastAction}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "subagent": {
        const hay = e.items.map((it) => `${it.title}\n${it.role ?? ""}\n${it.summary ?? ""}`).join("\n");
        if (allowMsg && matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.items[0]?.turnId ?? "") ?? null });
        }
        break;
      }
    }
  }
  return out;
}

function linkedDestination(api: ReturnType<typeof useShell>) {
  return api.ui.getState().dest === "companion" ? ("companion" as const) : ("workbench" as const);
}

export const Conversation = memo(function Conversation({ agentId, paneId }: { agentId: string; paneId: string }) {
  const api = useShell();
  const t = useT();
  const hasSnapshot = useVisibleHostTree((s) => s.host !== null);
  const host = useVisibleHostTree((s) => s.host);
  const selectRelations = useMemo(() => createConversationRelationsSelector(agentId), [agentId]);
  const { agent, parent, forkSrc, assignments, allAgents, delegatedSiblingIds } = useVisibleHostTree(selectRelations);
  const [workerCursor, setWorkerCursor] = useState(0);
  const [approvingGateId, setApprovingGateId] = useState<string | null>(null);
  const agentExists = agent !== undefined;
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const trimmedFindQuery = findQuery.trim();
  const hidden = useTabHidden();
  const windowForeground = useWindowForeground();
  const overlayCovered = useUi((s) => s.settings !== null || s.onboarding);
  const paneFocused = useUi((s) => {
    if (hidden) return false;
    const group = api.group?.(s);
    if (!group) return true;
    const allPanes = panes(group.root);
    if (!allPanes.some((p) => p.id === paneId)) return true;
    return group.focus === paneId;
  });
  const conv = useConversation(agentId, hidden || !findOpen || !trimmedFindQuery);
  const presented = useRef({ agentId, conv });
  if (!hidden || presented.current.agentId !== agentId || conv?.status !== "ready") {
    presented.current = { agentId, conv };
  }
  const threadConv = presented.current.conv;
  const ws = useVisibleHostTree((s) => (agent ? s.workspaces.find((w) => w.id === agent.workspaceId) : undefined));
  const wsSource = useWorkspaceHostSource(ws?.id ?? null);
  const isRemoteWs = Boolean((wsSource && !wsSource.local) || (ws?.hostId && host && ws.hostId !== host.id));
  const splitMultiHostCacheRef = useRef<{
    groups: unknown;
    dest: string;
    ws: string | null;
    value: boolean;
  } | null>(null);
  const isSplitMultiHost = useUi((s) => {
    if (hidden) return splitMultiHostCacheRef.current?.value ?? false;
    const cached = splitMultiHostCacheRef.current;
    if (cached && cached.groups === s.groups && cached.dest === s.dest && cached.ws === s.ws) {
      return cached.value;
    }
    const group = api.group(s);
    const allPanes = panes(group.root);
    let value = false;
    if (allPanes.length > 1) {
      const dir = api.host.directory;
      if (dir) {
        const hostState = api.host.getState();
        const wsOf = api.dests[s.dest]?.tabs?.wsOf;
        const hostKeys = new Set<string>();
        for (const p of allPanes) {
          const tabKey = p.tabs[p.act];
          const paneWsId = (tabKey && wsOf?.(tabKey, hostState, s)) || s.ws;
          const src = paneWsId ? dir.sourceForWorkspace(paneWsId) : undefined;
          if (src?.key) hostKeys.add(src.key);
        }
        value = hostKeys.size > 1;
      }
    }
    splitMultiHostCacheRef.current = { groups: s.groups, dest: s.dest, ws: s.ws, value };
    return value;
  });
  const localCtrl = useLocalHostControl({ enabled: Boolean(ws?.unavailable && !isRemoteWs) });
  const connection = useVisibleHostTree((s) =>
    ws ? (api.host.connectionForWorkspace?.(ws.id) ?? s.connection) : s.connection,
  );
  const live = connection === "live";
  const liveRef = useRef(live);
  liveRef.current = live;
  const lastSavedReadAnchorRef = useRef<{ agentId: string; turnId: string } | null>(null);
  const readAttemptRef = useRef<{ agentId: string; updatedAt: number } | null>(null);
  const readAnchorWriteRef = useRef(Promise.resolve());
  const capabilities = useVisibleHostTree(() =>
    ws ? api.host.directory?.sourceForWorkspace(ws.id)?.capabilities : null,
  );
  const isNativeSubagentEarly = Boolean(agent?.nativeSubagent);
  const canRun = !isNativeSubagentEarly && (!capabilities || capabilities.includes("operate"));
  const canOperate = !capabilities || capabilities.includes("operate");
  const canAnswer = live && canOperate;
  const canQueueAnswer = canOperate && connection !== "unauthorized";
  const canStop = live && !isNativeSubagentEarly && canOperate;
  const transfers = useMemo(() => allAgents.filter((a) => !a.archived && a.forkOf === agentId), [allAgents, agentId]);
  const attentionWorkers = useMemo(() => {
    const out: Array<{
      key: string;
      title: string;
      summary: string;
      agentId: string | null;
      assignmentId: string | null;
      coordinationId: string | null;
      isGate: boolean;
      isGraphConfirm: boolean;
    }> = [];
    const seen = new Set<string>();
    const relatedById = assignments.length ? new Map(allAgents.map((a) => [a.id, a])) : null;
    for (const asgn of assignments) {
      if (asgn.status === "pending_gate") {
        // Staged confirm-graph drafts already surface a dedicated Confirm & run CTA in their thread card & Graph bar.
        if (asgn.graphConfirmGate) continue;
        out.push({
          key: `gate:${asgn.id}`,
          title: asgn.title,
          summary: asgn.blockerDetail?.summary || t("orch.status.pending_gate"),
          agentId: asgn.toAgent?.agentId ?? null,
          assignmentId: asgn.id,
          coordinationId: asgn.coordinationId,
          isGate: true,
          isGraphConfirm: false,
        });
        continue;
      }
      const child = asgn.toAgent?.agentId ? relatedById?.get(asgn.toAgent.agentId) : undefined;
      if (child && !child.archived && (child.attention === "approval" || child.attention === "question")) {
        seen.add(child.id);
        out.push({
          key: `worker:${child.id}`,
          title: child.title,
          summary:
            asgn.blockerDetail?.summary || (child.attention === "approval" ? t("attn.approval") : t("attn.question")),
          agentId: child.id,
          assignmentId: asgn.id,
          coordinationId: asgn.coordinationId,
          isGate: false,
          isGraphConfirm: false,
        });
      }
    }
    for (const child of allAgents) {
      if (child.parentId !== agentId || child.archived || seen.has(child.id)) continue;
      if (child.attention === "approval" || child.attention === "question") {
        out.push({
          key: `child:${child.id}`,
          title: child.title,
          summary: child.attention === "approval" ? t("attn.approval") : t("attn.question"),
          agentId: child.id,
          assignmentId: child.assignmentId ?? null,
          coordinationId: child.coordinationId ?? null,
          isGate: false,
          isGraphConfirm: false,
        });
      }
    }
    return out;
  }, [allAgents, assignments, agentId, t]);
  const exec = useVisibleHostTree((s) => s.executors.find((e) => e.id === agent?.executor));
  const execRef = useRef(exec);
  execRef.current = exec;
  const [turn1SiblingRev, setTurn1SiblingRev] = useState(0);
  const [reqErr, setReqErr] = useState<Record<string, string>>({});
  const [busyReq, setBusyReq] = useState<Set<string>>(new Set());
  const [checkingTurn, setCheckingTurn] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [retryingConv, setRetryingConv] = useState(false);
  const [recoveredAuthTurns, setRecoveredAuthTurns] = useState<Set<string>>(() => new Set());
  const [findScope, setFindScope] = useState<ConversationSearchScope>("all");
  const [findIdx, setFindIdx] = useState(0);
  const [findStepNonce, setFindStepNonce] = useState(0);
  const [remoteFind, setRemoteFind] = useState<{
    query: string;
    scope: ConversationSearchScope;
    hits: FindHit[];
  } | null>(null);
  const [findSearching, setFindSearching] = useState(false);
  const [remoteFindFailed, setRemoteFindFailed] = useState(false);
  const [pendingJump, setPendingJump] = useState<ConversationJumpRequest | null>(null);
  const [transientJumpEntryId, setTransientJumpEntryId] = useState<string | null>(null);
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [newerError, setNewerError] = useState<string | null>(null);
  const [returningLatest, setReturningLatest] = useState(false);
  const [latestError, setLatestError] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const threadRef = useRef<ThreadViewHandle>(null);
  const olderBarRef = useRef<HTMLDivElement>(null);
  const olderButtonRef = useRef<HTMLButtonElement>(null);
  const loadingOlderRef = useRef(false);
  const loadingNewerRef = useRef(false);
  const autoOlderCursorRef = useRef<number | null>(null);
  const autoNewerCursorRef = useRef<number | null>(null);
  const lastAutoOlderAtRef = useRef(0);
  const lastAutoNewerAtRef = useRef(0);
  const aroundReqRef = useRef<{ turn: number; controller: AbortController } | null>(null);
  const [jumpRead, setJumpRead] = useState<{ turn: number; error: string | null } | null>(null);
  const lastFindTargetRef = useRef<string | null>(null);
  const findNavCompletedRef = useRef(false);
  const activeFork = usePendingForks((s) => s.items.find((f) => f.sourceAgentId === agentId) ?? null);
  const forkingRef = useRef(false);
  const continuingRef = useRef(false);
  const target = agentKey(agentId);

  useObserveAgent(api.host, agentExists ? agentId : null);

  // Optimistic send state: appears immediately on Send and hands off synchronously in-place once Host emits the turn.
  const submission = useAuthorizedSubmission(target);
  const firstPrompt = pendingFirstPrompt(agentId);
  const [handoff, setHandoff] = useState<AcceptedHandoff | null>(null);
  const [queueLaunches, setQueueLaunches] = useState<
    Array<QueueOptimisticLaunch & { turnId: string | null; baseTurnIndex: number | null }>
  >([]);
  const [turnStartOverrides, setTurnStartOverrides] = useState<Map<string, number>>(() => new Map());
  const [reconciledTurns, setReconciledTurns] = useState<Map<string, string>>(() => new Map());
  const [reconciledItems, setReconciledItems] = useState<Map<string, string>>(() => new Map());
  const lastInFlightRef = useRef<{ commandId: string; baseTurnIndex: number | null } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per-conversation transient state and abort in-flight turn jumps when switching agentId
  useEffect(() => {
    setHandoff(null);
    setQueueLaunches([]);
    setTurnStartOverrides(new Map());
    setReconciledTurns(new Map());
    setReconciledItems(new Map());
    setRecoveredAuthTurns(new Set());
    setOlderError(null);
    setFindOpen(false);
    setFindQuery("");
    setFindScope("all");
    setFindIdx(0);
    setFindStepNonce(0);
    setRemoteFind(null);
    setFindSearching(false);
    setRemoteFindFailed(false);
    setPendingJump(null);
    setTransientJumpEntryId(null);
    setLoadingNewer(false);
    setNewerError(null);
    setLatestError(null);
    setReturningLatest(false);
    autoOlderCursorRef.current = null;
    autoNewerCursorRef.current = null;
    lastAutoOlderAtRef.current = 0;
    lastAutoNewerAtRef.current = 0;
    loadingOlderRef.current = false;
    loadingNewerRef.current = false;
    aroundReqRef.current = null;
    setJumpRead(null);
    lastFindTargetRef.current = null;
    findNavCompletedRef.current = false;
    lastInFlightRef.current = null;
    return () => aroundReqRef.current?.controller.abort();
  }, [agentId]);

  // Remember whether this conversation had older pages so reaching Turn 1 morphs `.thread-older-bar`
  // into a matching-height `.thread-origin-cap` with 0px scrollMargin collapse.
  const sawHasMoreRef = useRef<{ agentId: string; seen: boolean }>({
    agentId,
    seen: Boolean(conv?.hasMore),
  });
  if (sawHasMoreRef.current.agentId !== agentId) {
    sawHasMoreRef.current = { agentId, seen: Boolean(conv?.hasMore) };
  } else if (conv?.hasMore) {
    sawHasMoreRef.current.seen = true;
  }
  const showOriginCap = Boolean(conv?.status === "ready" && !conv.hasMore && sawHasMoreRef.current.seen && !conv.error);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retry missing conversation load when Host connection transitions to live
  useEffect(() => {
    if (peekConversationJump(agentId)?.turnIndex != null) return;
    if (!hidden && agentExists && !api.host.getState().conversations[agentId]) {
      void api.host.loadConversation(agentId, { silent: true });
    }
  }, [agentId, agentExists, api.host, hidden, live]);

  // Speculatively pre-warm an idle resumable Agent's native CLI:
  // on local desktop, pre-warm 180ms after opening the tab; on mobile or remote/Tailscale links,
  // defer pre-warm until the user actually focuses the composer so read-only glances stay light.
  const canPrewarm = Boolean(
    !hidden &&
      live &&
      agent &&
      !agent.archived &&
      agent.state === "idle" &&
      agent.nativeRef &&
      exec?.capabilities.resume,
  );
  const isLocalConvHost = api.host.isLocalResource ? api.host.isLocalResource(agentId) : true;
  const canPrewarmRef = useRef(canPrewarm);
  canPrewarmRef.current = canPrewarm;
  const onComposerFocus = useCallback(() => {
    if (canPrewarmRef.current) api.host.warmAgent?.(agentId);
  }, [agentId, api.host]);

  // Select exactly one stored item. An interrupted send only permits a receipt query.
  const onRetryOutbox = useCallback(
    async (itemId: string) => {
      const box = outboxStore.getState();
      const item = box.listForAgent(agentId).find((entry) => entry.id === itemId);
      if (!item || !liveRef.current || item.status === "sending" || item.status === "checking") return;
      const scope = () => {
        const current = api.host.scopeForResource?.(agentId);
        return current ? cacheScopeKey(current) : undefined;
      };
      const owner = item.scopeKey ?? scope();
      const available = () =>
        scope() === owner && (api.host.connectionForWorkspace?.(agentId) ?? api.host.getState().connection) === "live";
      if (!available()) return;
      const checking = item.status === "unconfirmed";
      box.setMessageStatus(agentId, item.id, checking ? "checking" : "sending", undefined, owner);
      const input = {
        agentId,
        text: item.text,
        mentions: item.mentions,
        mode: item.mode ?? "queue",
      };
      const unresolved = (error?: string) => box.setMessageStatus(agentId, item.id, "unconfirmed", error);
      try {
        let receipt: Receipt | null;
        if (checking) {
          receipt = (await api.host.recoverReceipt?.({ type: "agent.send", commandId: item.id, ...input })) ?? null;
          if (!receipt) return unresolved(t("host.receiptNotFound"));
        } else {
          const attachments: AttachmentRef[] = [...(item.attachments ?? [])];
          for (const pb of item.pendingBlobs ?? []) {
            const blob = await draftBlobStore.get(pb.blobKey);
            if (!available()) throw new Error(t("err.hostResourceMissing"));
            if (!blob) throw new Error(t("composer.attach.missing"));
            let ref = pb.sha256
              ? await api.host.client.checkAttachmentByHash?.(pb.workspaceId, pb.sha256).catch(() => null)
              : null;
            if (!available()) throw new Error(t("err.hostResourceMissing"));
            ref ??= await api.host.client.uploadAttachment?.(pb.workspaceId, {
              data: blob,
              name: pb.name,
              mime: pb.mime,
              kind: pb.kind,
              ...(pb.sha256 ? { sha256: pb.sha256 } : {}),
              ...(pb.width != null ? { width: pb.width } : {}),
              ...(pb.height != null ? { height: pb.height } : {}),
              ...(pb.lqip != null ? { lqip: pb.lqip } : {}),
            });
            if (!ref) throw new Error(t("media.loadFailed"));
            attachments.push(ref);
          }
          if (!available()) throw new Error(t("err.hostResourceMissing"));
          const result = await runCommand(
            api.host,
            "agent.send",
            {
              ...input,
              ...(attachments.length ? { attachments } : {}),
            },
            item.id,
          );
          if (result.transportUnknown) return unresolved();
          if (!result.receipt) throw new Error(result.error ?? t("err.generic"));
          receipt = result.receipt;
        }
        if (!available() || receipt.error?.code === "outcome_unknown") return unresolved();
        if (receipt.status !== "accepted") {
          box.setMessageStatus(
            agentId,
            item.id,
            "failed",
            receipt.error?.code === "attachment_not_found"
              ? t("composer.attach.missing")
              : formatUserError(receipt.error ?? receipt.status, t),
          );
          return;
        }
        for (const pb of item.pendingBlobs ?? []) void draftBlobStore.remove(pb.blobKey);
        box.remove(agentId, item.id);
      } catch (error) {
        box.setMessageStatus(agentId, item.id, checking ? "unconfirmed" : "failed", formatUserError(error, t));
      }
    },
    [agentId, api.host, t],
  );

  const latestTurn = conv?.hasNewer ? undefined : conv?.turns.at(-1);
  // A start event can reach the client before its matching Agent row. A newer,
  // settled Agent row supersedes a stale running turn in the cached window.
  const hostRunning =
    agent?.state === "running" ||
    agent?.state === "waiting" ||
    Boolean(agent && latestTurn?.status === "running" && latestTurn.startedAt > agent.updatedAt);
  // Keep the status row in flow during a transport retry. A cached or
  // historical window alone cannot establish a currently running turn.
  const reconnecting = connection === "reconnecting";
  const liveTurnId =
    (live || reconnecting) && hostRunning && !conv?.cached && latestTurn?.status === "running" ? latestTurn.id : null;
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const hostRunningRef = useRef(hostRunning);
  hostRunningRef.current = hostRunning;
  const convRef = useRef(conv);
  convRef.current = conv;

  const {
    activeOptimistic,
    extraOptimisticSends,
    awaitingInputTurnId,
    reconciledTurnCommands,
    reconciledItemCommands,
    effectiveTurnStartOverrides,
    matchedTurn,
    matchedQueueTurns,
    reconciledLaunchIds,
  } = useMemo(() => {
    const cmd = submission?.command.type === "agent.send" ? submission.command : null;
    const origin = lastInFlightRef.current;
    const submitted: OptimisticSend | null = cmd
      ? {
          commandId: cmd.commandId,
          agentId,
          text: cmd.text,
          mentions: cmd.mentions,
          ...(cmd.attachments ? { attachments: cmd.attachments } : {}),
          startedAt: submission?.sentAt ?? Date.now(),
        }
      : null;
    const pending =
      handoff ??
      (firstPrompt
        ? { ...firstPrompt, baseTurnIndex: 0 }
        : submitted && origin?.commandId === submitted.commandId && origin.baseTurnIndex !== -1
          ? { ...submitted, turnId: null, baseTurnIndex: origin.baseTurnIndex }
          : null);

    let activeOptimistic: OptimisticSend | null = null;
    let awaitingInputTurnId: string | null = null;
    let matchedTurn: (Pick<OptimisticSend, "commandId" | "startedAt"> & { turnId: string }) | null = null;
    if (pending) {
      const { baseTurnIndex } = pending;
      const candidate = pending.turnId
        ? conv?.turns.find((turn) => turn.id === pending.turnId)
        : baseTurnIndex === null
          ? conv?.turns.findLast((turn) => turn.startedAt >= pending.startedAt - 1000)
          : conv?.turns.find((turn) => turn.index === baseTurnIndex + 1);
      const input =
        candidate && conv?.items.find((item) => item.kind === "user_message" && item.turnId === candidate.id);
      if (candidate && input?.kind === "user_message" && (pending.turnId || input.text === pending.text)) {
        matchedTurn = { turnId: candidate.id, commandId: pending.commandId, startedAt: pending.startedAt };
      } else if (!input || baseTurnIndex === null) {
        // The Agent and Turn can arrive before the input row. Keep the local echo through that gap.
        activeOptimistic = pending;
        awaitingInputTurnId = input ? null : (candidate?.id ?? null);
      }
    } else if (cmd && submitted) {
      if ((!hostRunning && origin?.commandId !== cmd.commandId) || (hostRunning && cmd.mode === "steer")) {
        // After reload the local turn index is gone. Suppress a duplicate visual echo
        // without treating a matching message as proof of command acceptance.
        const alreadyVisible = conv?.items.some(
          (item) =>
            item.kind === "user_message" &&
            item.createdAt >= submitted.startedAt - 1000 &&
            item.text === cmd.text &&
            (item.attachments?.length ?? 0) === (cmd.attachments?.length ?? 0),
        );
        if (!alreadyVisible) activeOptimistic = hostRunning ? { ...submitted, steer: true } : submitted;
      }
    }

    let nextReconciledTurns =
      matchedTurn && reconciledTurns.get(matchedTurn.turnId) !== matchedTurn.commandId
        ? new Map(reconciledTurns).set(matchedTurn.turnId, matchedTurn.commandId)
        : reconciledTurns;
    let nextTurnStartOverrides =
      matchedTurn && turnStartOverrides.get(matchedTurn.turnId) !== matchedTurn.startedAt
        ? new Map(turnStartOverrides).set(matchedTurn.turnId, matchedTurn.startedAt)
        : turnStartOverrides;
    let nextReconciledItems = reconciledItems;
    const extraOptimisticSends: OptimisticSend[] = [];
    const matchedQueueTurns: Array<{ turnId: string; startedAt: number }> = [];
    const reconciledLaunchIds: string[] = [];

    if (queueLaunches.length > 0) {
      const claimedItems = new Set<string>(reconciledItems.keys());
      const claimedTurns = new Set<string>(nextReconciledTurns.keys());
      for (const launch of queueLaunches) {
        if (launch.steer) {
          const confirmed = conv?.items.find(
            (item) =>
              item.kind === "user_message" &&
              !claimedItems.has(item.id) &&
              item.createdAt >= launch.startedAt - 2000 &&
              item.text === launch.text &&
              (item.attachments?.length ?? 0) === (launch.attachments?.length ?? 0),
          );
          if (confirmed) {
            claimedItems.add(confirmed.id);
            if (nextReconciledItems === reconciledItems) nextReconciledItems = new Map(reconciledItems);
            nextReconciledItems.set(confirmed.id, launch.commandId);
            reconciledLaunchIds.push(launch.commandId);
          } else {
            extraOptimisticSends.push({
              commandId: launch.commandId,
              agentId,
              text: launch.text,
              mentions: launch.mentions,
              ...(launch.attachments ? { attachments: launch.attachments } : {}),
              startedAt: launch.startedAt,
              steer: true,
            });
          }
        } else {
          const baseTurnIndex = launch.baseTurnIndex;
          const candidate = launch.turnId
            ? conv?.turns.find((turn) => turn.id === launch.turnId)
            : baseTurnIndex !== null
              ? conv?.turns.find(
                  (turn) =>
                    !claimedTurns.has(turn.id) &&
                    turn.index > baseTurnIndex &&
                    turn.startedAt >= launch.startedAt - 2000,
                )
              : conv?.turns.findLast((turn) => !claimedTurns.has(turn.id) && turn.startedAt >= launch.startedAt - 2000);
          const input =
            candidate && conv?.items.find((item) => item.kind === "user_message" && item.turnId === candidate.id);
          if (candidate && input?.kind === "user_message" && (launch.turnId || input.text === launch.text)) {
            claimedTurns.add(candidate.id);
            if (nextReconciledTurns === reconciledTurns) nextReconciledTurns = new Map(reconciledTurns);
            nextReconciledTurns.set(candidate.id, launch.commandId);
            if (nextTurnStartOverrides === turnStartOverrides) nextTurnStartOverrides = new Map(turnStartOverrides);
            nextTurnStartOverrides.set(candidate.id, launch.startedAt);
            matchedQueueTurns.push({ turnId: candidate.id, startedAt: launch.startedAt });
            reconciledLaunchIds.push(launch.commandId);
          } else {
            extraOptimisticSends.push({
              commandId: launch.commandId,
              agentId,
              text: launch.text,
              mentions: launch.mentions,
              ...(launch.attachments ? { attachments: launch.attachments } : {}),
              startedAt: launch.startedAt,
              steer: false,
            });
            if (candidate && !input && !awaitingInputTurnId) awaitingInputTurnId = candidate.id;
          }
        }
      }
    }

    return {
      activeOptimistic,
      extraOptimisticSends,
      awaitingInputTurnId,
      matchedTurn,
      matchedQueueTurns,
      reconciledLaunchIds,
      reconciledTurnCommands: nextReconciledTurns,
      reconciledItemCommands: nextReconciledItems,
      effectiveTurnStartOverrides: nextTurnStartOverrides,
    };
  }, [
    agentId,
    conv,
    firstPrompt,
    handoff,
    hostRunning,
    queueLaunches,
    reconciledItems,
    reconciledTurns,
    submission,
    turnStartOverrides,
  ]);

  // Commit the same keys used in this render before dropping the temporary prompt.
  useEffect(() => {
    if (!matchedTurn && reconciledLaunchIds.length === 0) return;
    if (matchedTurn) recordOptimisticTurnStart(matchedTurn.turnId, matchedTurn.startedAt);
    for (const qt of matchedQueueTurns) recordOptimisticTurnStart(qt.turnId, qt.startedAt);
    if (reconciledTurnCommands !== reconciledTurns) setReconciledTurns(reconciledTurnCommands);
    if (reconciledItemCommands !== reconciledItems) setReconciledItems(reconciledItemCommands);
    if (effectiveTurnStartOverrides !== turnStartOverrides) setTurnStartOverrides(effectiveTurnStartOverrides);
    if (matchedTurn) {
      clearFirstPrompt(agentId, matchedTurn.commandId);
      if (handoff?.commandId === matchedTurn.commandId) setHandoff(null);
    }
    if (reconciledLaunchIds.length > 0) {
      const done = new Set(reconciledLaunchIds);
      setQueueLaunches((prev) => prev.filter((entry) => !done.has(entry.commandId)));
    }
  }, [
    agentId,
    effectiveTurnStartOverrides,
    handoff,
    matchedQueueTurns,
    matchedTurn,
    reconciledItemCommands,
    reconciledItems,
    reconciledLaunchIds,
    reconciledTurnCommands,
    reconciledTurns,
    turnStartOverrides,
  ]);

  const sendingOptimistically =
    (activeOptimistic !== null &&
      (submission?.command.commandId !== activeOptimistic.commandId || submission.sending)) ||
    extraOptimisticSends.some((s) => !s.steer);
  const hasNewTurnOptimistic =
    sendingOptimistically &&
    ((activeOptimistic !== null && !activeOptimistic.steer) || extraOptimisticSends.some((s) => !s.steer));
  // The composer and branch switcher only depend on these immutable rows. A text
  // or tool-output delta can reuse their projection, including corrected Host rows.
  const items = conv?.items ?? EMPTY_ITEMS;
  const conversationHint = conversationChangeHint(threadConv);
  const previousControls = useRef<Item[] | null>(null);
  const controls = useMemo(() => {
    if (conversationHint?.kind === "stream" && previousControls.current !== null) {
      return previousControls.current;
    }
    const selected = items.filter(
      (it) =>
        it.kind === "user_message" ||
        it.kind === "follow_up" ||
        it.kind === "question" ||
        it.kind === "permission_request" ||
        it.kind === "fork_marker",
    );
    const prev = previousControls.current;
    if (prev && prev.length === selected.length && selected.every((it, i) => it === prev[i])) return prev;
    previousControls.current = selected;
    return selected;
  }, [conversationHint, items]);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const composerQuestions = useMemo(
    () => (canQueueAnswer ? pendingQuestions(controls, selectedMessageId) : EMPTY_QUESTIONS),
    [canQueueAnswer, controls, selectedMessageId],
  );
  // A whole message skip also applies when it arrived from another device. Local disclosure
  // state covers slow receipts and cached reads before the Host's update reaches this window.
  const quietTurns = useMemo(() => {
    const turns = new Set<string>();
    for (const item of controls) {
      if (item.kind === "question" && item.mode === "message" && item.skipped) turns.add(item.turnId);
    }
    return turns;
  }, [controls]);
  const queuedQuestions = useUi(
    useShallow((s) => {
      if (!composerQuestions.length) return EMPTY_QUESTIONS;
      return composerQuestions.filter(
        (q) =>
          q.mode !== "message" ||
          q.id === selectedMessageId ||
          (!quietTurns.has(q.turnId) && !s.open[quietQuestionsKey(q)]),
      );
    }),
  );
  // Preserve inline anchors for search, direct links and read-only views.
  const dockedQuestions =
    isNativeSubagentEarly || findOpen || pendingJump || transientJumpEntryId ? EMPTY_QUESTIONS : queuedQuestions;

  const entryBuildCacheRef = useRef<{
    entries: Entry[];
    turns: readonly Turn[];
    items: readonly Item[];
    activeOptimistic: OptimisticSend | null;
    extraOptimisticSends: readonly OptimisticSend[];
    awaitingInputTurnId: string | null;
    reconciledTurnCommands: typeof reconciledTurnCommands;
    reconciledItemCommands: typeof reconciledItemCommands;
    effectiveTurnStartOverrides: typeof effectiveTurnStartOverrides;
    dockedQuestions: typeof dockedQuestions;
    hasNewTurnOptimistic: boolean;
    live: boolean;
    liveTurnId: string | null;
    sendingOptimistically: boolean;
  } | null>(null);
  const entryChangeHint = conversationHint;
  const entries = useMemo(() => {
    const turns = threadConv?.turns ?? EMPTY_TURNS;
    const items = threadConv?.items ?? EMPTY_ITEMS;
    const previous = entryBuildCacheRef.current;
    const sameBuildInputs =
      previous &&
      previous.turns === turns &&
      previous.activeOptimistic === activeOptimistic &&
      previous.extraOptimisticSends === extraOptimisticSends &&
      previous.awaitingInputTurnId === (sendingOptimistically ? awaitingInputTurnId : null) &&
      previous.reconciledTurnCommands === reconciledTurnCommands &&
      previous.reconciledItemCommands === reconciledItemCommands &&
      previous.effectiveTurnStartOverrides === effectiveTurnStartOverrides &&
      previous.dockedQuestions === dockedQuestions &&
      previous.hasNewTurnOptimistic === hasNewTurnOptimistic &&
      previous.live === live &&
      previous.liveTurnId === liveTurnId &&
      previous.sendingOptimistically === sendingOptimistically;

    // Streaming text/output deltas update their own visible row through useStreamingItem.
    // Keep the stable thread structure and avoid rebuilding every Entry on each token.
    if (entryChangeHint?.kind === "stream" && sameBuildInputs) return previous.entries;

    const next = buildEntries(turns, items, {
      ...(entryChangeHint ? { changeHint: entryChangeHint } : {}),
      turnStartOverrides: effectiveTurnStartOverrides,
      optimisticSend: activeOptimistic,
      extraOptimisticSends,
      showOptimisticLive: sendingOptimistically && live,
      awaitingInputTurnId: sendingOptimistically ? awaitingInputTurnId : null,
      reconciledTurnCommands,
      reconciledItemCommands,
    }).filter((entry) => {
      if (entry.k === "question" && entry.item.status === "pending") {
        return !dockedQuestions.some((q) => q.id === entry.item.id);
      }
      return entry.k !== "live" || entry.optimistic || (!hasNewTurnOptimistic && entry.turn.id === liveTurnId);
    });
    entryBuildCacheRef.current = {
      entries: next,
      turns,
      items,
      activeOptimistic,
      extraOptimisticSends,
      awaitingInputTurnId: sendingOptimistically ? awaitingInputTurnId : null,
      reconciledTurnCommands,
      reconciledItemCommands,
      effectiveTurnStartOverrides,
      dockedQuestions,
      hasNewTurnOptimistic,
      live,
      liveTurnId,
      sendingOptimistically,
    };
    return next;
  }, [
    activeOptimistic,
    awaitingInputTurnId,
    dockedQuestions,
    entryChangeHint,
    effectiveTurnStartOverrides,
    extraOptimisticSends,
    hasNewTurnOptimistic,
    live,
    liveTurnId,
    reconciledItemCommands,
    reconciledTurnCommands,
    sendingOptimistically,
    threadConv,
  ]);
  const stableNativeTasksRef = useRef<ThreadMeta["nativeTasks"]>(undefined);
  const nativeTasks = useMemo(() => {
    const next = agent && !threadConv?.hasNewer ? threadTasks(agent, entries, live) : undefined;
    if (sameThreadTasks(stableNativeTasksRef.current, next)) return stableNativeTasksRef.current;
    stableNativeTasksRef.current = next;
    return next;
  }, [agent, entries, live, threadConv?.hasNewer]);
  const activePlanCacheRef = useRef<{
    turns: readonly Turn[];
    items: readonly Item[];
    hasNewer: boolean;
    value: NonNullable<ReturnType<typeof activePlanOf>>["item"] | null;
  } | null>(null);
  const activePlan = useMemo(() => {
    const turns = threadConv?.turns ?? EMPTY_TURNS;
    const items = threadConv?.items ?? EMPTY_ITEMS;
    const hasNewer = threadConv?.hasNewer ?? false;
    const previous = activePlanCacheRef.current;
    if (
      conversationHint?.kind === "stream" &&
      previous &&
      previous.turns === turns &&
      previous.hasNewer === hasNewer &&
      (!previous.value || conversationHint.itemId !== previous.value.id)
    ) {
      return previous.value;
    }
    const value = hasNewer ? null : (activePlanOf(turns, items)?.item ?? null);
    activePlanCacheRef.current = { turns, items, hasNewer, value };
    return value;
  }, [conversationHint, threadConv?.hasNewer, threadConv?.items, threadConv?.turns]);
  const lastEntryIds = useRef<string[]>([]);
  const entryIds = useMemo(() => {
    const ids = lastEntryIds.current;
    if (ids.length === entries.length && entries.every((e, i) => entryKey(e) === ids[i])) return ids;
    lastEntryIds.current = entries.map(entryKey);
    return lastEntryIds.current;
  }, [entries]);

  const followUps = useMemo(() => pendingFollowUps(controls), [controls]);
  const optimisticFollowUp = useMemo(() => {
    if (hostRunning && submission && submission.command.type === "agent.send" && submission.command.mode === "queue") {
      const cmd = submission.command;
      const origin = lastInFlightRef.current;
      if (origin?.commandId === cmd.commandId && origin.baseTurnIndex !== -1) return null;
      const sentAt = submission.sentAt ?? 0;
      // Avoid duplicate placeholder only if a newer Host follow-up created at/after submit already arrived.
      if (
        followUps.some(
          (it) =>
            it.createdAt >= sentAt - 1000 &&
            it.text === cmd.text &&
            (it.attachments?.length ?? 0) === (cmd.attachments?.length ?? 0),
        )
      ) {
        return null;
      }
      return {
        id: cmd.commandId,
        text: cmd.text,
        ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
      };
    }
    return null;
  }, [followUps, hostRunning, submission]);
  const running = hostRunning || sendingOptimistically;
  const convReady = conv?.status === "ready";
  const showReconnect = useDelayedPending(!convReady && connection === "reconnecting");

  const {
    stageRef,
    scrollRef,
    colRef,
    pinned,
    showJump,
    readingEntryId,
    pinToLatest,
    jumpToLatest,
    setTextSelection,
    detachForNavigation,
    beginPrependAnchor,
  } = useThreadScroll({
    agentId,
    ready: convReady || activeOptimistic !== null,
    isCached: Boolean(conv?.cached),
    windowTurns: threadConv?.turns,
    pendingSend: hasNewTurnOptimistic,
    offsetForAnchor: (anchor: ThreadReadingAnchor) => threadRef.current?.offsetForAnchor(anchor),
  });

  const readingTail = pinned && convReady && !conv?.hasNewer;
  const readingTurn = useMemo(() => {
    if (!conv || conv.status !== "ready") return undefined;
    if (readingTail) return conv.turns.at(-1);
    if (!readingEntryId) return undefined;
    const item = conv.items.find((item) => item.id === readingEntryId);
    const entry = !item && entries.find((entry) => entry.id === readingEntryId);
    const turnId =
      item?.turnId ||
      (entry &&
        ("turnId" in entry
          ? entry.turnId
          : "turn" in entry
            ? entry.turn.id
            : "items" in entry
              ? entry.items[0]?.turnId
              : undefined));
    return turnId ? conv.turns.find((turn) => turn.id === turnId) : undefined;
  }, [conv, entries, readingEntryId, readingTail]);
  const readTurnId = readingTurn?.id;
  const readTurnIndex = readingTurn?.index;
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || hidden || !convReady) return;
    const doc = viewport.ownerDocument;
    let active = false;
    const update = (next: boolean) => {
      if (active === next) return;
      active = next;
      setTextSelection(next);
      api.host.setConversationSelection?.(agentId, next);
    };
    const onSelectionChange = () => {
      const selection = doc.getSelection();
      update(
        Boolean(
          selection &&
            !selection.isCollapsed &&
            (viewport.contains(selection.anchorNode) || viewport.contains(selection.focusNode)),
        ),
      );
    };
    onSelectionChange();
    doc.addEventListener("selectionchange", onSelectionChange);
    return () => {
      doc.removeEventListener("selectionchange", onSelectionChange);
      update(false);
    };
  }, [agentId, api.host, convReady, hidden, scrollRef, setTextSelection]);
  useEffect(() => {
    if (hidden || scrollRef.current?.closest("[data-pane]")?.getAttribute("data-focus") === "false") return;
    if (!conv?.hasNewer || readingTail) api.host.setConversationReadAnchor?.(agentId, null);
    else if (readTurnIndex !== undefined) api.host.setConversationReadAnchor?.(agentId, readTurnIndex);
  }, [agentId, api.host, conv?.hasNewer, hidden, readingTail, readTurnIndex, scrollRef]);
  useEffect(() => {
    const client = api.host.client;
    if (hidden || !live || conv?.cached || !readTurnId || !client.saveReadAnchor) return;
    let active = true;
    const timer = setTimeout(() => {
      readAnchorWriteRef.current = readAnchorWriteRef.current.then(async () => {
        if (!active || scrollRef.current?.closest("[data-pane]")?.getAttribute("data-focus") === "false") return;
        const saved = lastSavedReadAnchorRef.current;
        if (saved?.agentId === agentId && saved.turnId === readTurnId) return;
        try {
          await client.saveReadAnchor?.(agentId, readTurnId);
          lastSavedReadAnchorRef.current = { agentId, turnId: readTurnId };
        } catch {
          // A later reading action or reconnect can save the position again.
        }
      });
    }, 400);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [agentId, api.host.client, conv?.cached, hidden, live, readTurnId, scrollRef]);
  useEffect(() => {
    if (hidden || !windowForeground || !paneFocused || overlayCovered || !live || !readingTail || conv?.cached) {
      readAttemptRef.current = null;
      return;
    }
    if (!agent?.unread) return;
    // An optimistic rollback can make the same activity unread again. Wait
    // for newer activity, a new visit or a reconnect before trying again.
    const last = readAttemptRef.current;
    if (last?.agentId === agentId && last.updatedAt === agent.updatedAt) return;
    readAttemptRef.current = { agentId, updatedAt: agent.updatedAt };
    void runCommand(api.host, "agent.markRead", { agentId });
  }, [
    agent?.unread,
    agent?.updatedAt,
    agentId,
    api.host,
    conv?.cached,
    hidden,
    live,
    overlayCovered,
    paneFocused,
    readingTail,
    windowForeground,
  ]);

  // Immediately pin to bottom as soon as an optimistic send begins.
  const activeOptId = activeOptimistic?.commandId ?? null;
  useEffect(() => {
    if (activeOptId) pinToLatest();
  }, [activeOptId, pinToLatest]);

  // Only softly crossfade `.col` once when transitioning out of a loading state; retire the reveal
  // flag after the entrance settles (or immediately on tab hide / send) so sends, folds, virtualizer
  // remounts, and tab returns never replay opacity or tail-stagger jumps.
  const loadRevealRef = useRef<{ agentId: string; sawLoading: boolean; retired: boolean }>({
    agentId,
    sawLoading: !firstPrompt && (!conv || conv.status === "loading"),
    retired: false,
  });
  if (loadRevealRef.current.agentId !== agentId) {
    loadRevealRef.current = {
      agentId,
      sawLoading: !firstPrompt && (!conv || conv.status === "loading"),
      retired: false,
    };
  } else if (!firstPrompt && (!conv || conv.status === "loading")) {
    loadRevealRef.current.sawLoading = true;
    loadRevealRef.current.retired = false;
  }
  const [, setLoadRevealTick] = useState(0);
  const revealFromLoad = Boolean(
    !hidden &&
      !activeOptId &&
      conv?.status === "ready" &&
      loadRevealRef.current.sawLoading &&
      !loadRevealRef.current.retired,
  );
  useEffect(() => {
    const st = loadRevealRef.current;
    if (!st.sawLoading || st.retired || conv?.status !== "ready") return;
    if (hidden || activeOptId) {
      st.retired = true;
      setLoadRevealTick((v) => v + 1);
      return;
    }
    const timer = setTimeout(() => {
      if (loadRevealRef.current.agentId === agentId && !loadRevealRef.current.retired) {
        loadRevealRef.current.retired = true;
        setLoadRevealTick((v) => v + 1);
      }
    }, 320);
    return () => clearTimeout(timer);
  }, [activeOptId, agentId, conv?.status, hidden]);

  const { freshIds, prependedIds } = useThreadArrivals(agentId, convReady, entryIds, Boolean(conv?.cached));
  const unseenReplies = useUnseenReplies(
    agentId,
    entries,
    freshIds,
    !pinned && convReady && !conv?.cached && !conv?.hasNewer,
  );

  const stop = useCallback(async () => {
    const r = await runCommand(api.host, "agent.stop", { agentId });
    if (r.error) {
      if (r.receipt?.error?.code === "not_running") {
        api.overlays.toast(t("agent.notRunningSynced"), { kind: "info" });
      } else {
        api.overlays.toast(r.error, { kind: "err" });
      }
      return false;
    }
    return true;
  }, [api, agentId, t]);

  const inspectTurn = useCallback(
    (turnId: string, output: boolean) => {
      const view = api.host.getState().conversations[agentId];
      const turn = view?.turns.find((row) => row.id === turnId);
      if (!view || !turn) return;
      const items = view.items.filter((item) => item.turnId === turnId);
      api.overlays.dialog(() => <TurnRecord turn={turn} items={items} />, {
        title: t(output ? "recovery.output" : "recovery.record"),
        cls: "wide",
      });
    },
    [agentId, api, t],
  );

  const checkTurn = useCallback(
    async (turnId: string) => {
      setCheckingTurn(turnId);
      api.host.start();
      const res = await runCommand(api.host, "agent.reconcileUnknown", { agentId, mode: "check" });
      await api.host.loadConversation(agentId);
      setCheckingTurn(null);
      const view = api.host.getState().conversations[agentId];
      if (view?.error) {
        api.overlays.toast(view.error, { kind: "err" });
        return;
      }
      const settledAs = res.receipt?.result?.settledAs;
      const backfilled = res.receipt?.result?.backfilled === "true";
      if (backfilled) {
        api.overlays.toast(t("recovery.recoveredReply"), { kind: "ok" });
      } else if (settledAs === "interrupted") {
        api.overlays.toast(t("recovery.confirmedInterrupted"), { kind: "ok" });
      } else if (
        settledAs === "completed" ||
        (view?.status === "ready" && view.turns.find((turn) => turn.id === turnId)?.status !== "unknown")
      ) {
        api.overlays.toast(t("recovery.checked"), { kind: "ok" });
      } else {
        api.overlays.toast(t("recovery.stillUnknown"), { kind: "info" });
      }
    },
    [agentId, api, t],
  );

  const restoreInput = useCallback(
    async (turnId: string) => {
      const view = api.host.getState().conversations[agentId];
      const turn = view?.turns.at(-1);
      const input = view && originalInput(view.items, turnId);
      if (!input || turn?.id !== turnId || turn.status !== "failed") return;
      const draft = api.ui.getState().drafts[target];
      if (
        draft &&
        draft !== input.text &&
        !(await api.overlays.confirm({
          title: t("recovery.appendTitle"),
          body: t("recovery.appendBody"),
          ok: t("recovery.append"),
        }))
      )
        return;
      api.ui.getState().set((s) => {
        const current = s.drafts[target];
        const existingTokens = s.draftTokens[target] ?? [];
        const mergedTokens = new Map(existingTokens.map((m) => [`${m.kind}:${m.ref}`, m]));
        for (const m of input.mentions) mergedTokens.set(`${m.kind}:${m.ref}`, m);
        const nextTokenList = [...mergedTokens.values()];
        const draftTokens = { ...s.draftTokens };
        if (nextTokenList.length > 0) draftTokens[target] = nextTokenList;
        const restoredAttachments = input.attachments ?? [];
        const draftMaterials = { ...s.draftMaterials };
        if (restoredAttachments.length > 0) {
          const existingMats = draftMaterials[target] ?? [];
          const existingRefIds = new Set(
            existingMats.map((m) => ("ref" in m ? m.ref?.id : undefined)).filter((id): id is string => Boolean(id)),
          );
          const additions = restoredAttachments
            .filter((att) => !existingRefIds.has(att.id))
            .map((att) =>
              att.mime.startsWith("image/")
                ? ({
                    id: newId("mat"),
                    kind: "image",
                    name: att.name,
                    mime: att.mime,
                    size: att.size,
                    ...(att.width != null ? { width: att.width } : {}),
                    ...(att.height != null ? { height: att.height } : {}),
                    ...(att.lqip ? { lqip: att.lqip } : {}),
                    localUrl: att.lqip ?? "",
                    status: "ready",
                    ref: att,
                  } as const)
                : ({
                    id: newId("mat"),
                    kind: "file",
                    name: att.name,
                    mime: att.mime,
                    size: att.size,
                    status: "ready",
                    ref: att,
                  } as const),
            );
          if (additions.length > 0) {
            draftMaterials[target] = [...existingMats, ...additions];
          }
        }
        return {
          drafts: {
            ...s.drafts,
            [target]: current && current !== input.text ? `${current}\n\n${input.text}` : input.text,
          },
          draftTokens,
          draftMaterials,
          comp: { ...s.comp, [target]: { ...composerOf(s, target), mode: "agent" } },
        };
      });
      requestAnimationFrame(() =>
        scrollRef.current?.closest(".conv")?.querySelector<HTMLElement>(".composer-editor, textarea")?.focus(),
      );
    },
    [agentId, api, scrollRef, t, target],
  );

  const wsId = agent?.workspaceId ?? "";
  const [fileLookupWorkspace, setFileLookupWorkspace] = useState<string | null>(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const requestFileLookup = useCallback(() => {
    if (!hiddenRef.current && wsId) setFileLookupWorkspace((cur) => (cur === wsId ? cur : wsId));
  }, [wsId]);
  const wsFileIndex = useWorkspaceFiles(
    wsId || null,
    !hidden && !!wsId && !ws?.unavailable && convReady && fileLookupWorkspace === wsId,
  );
  const knownFiles = useMemo(
    () => (wsFileIndex.files && !wsFileIndex.limited ? workspaceReferencePaths(wsFileIndex.files) : null),
    [wsFileIndex.files, wsFileIndex.limited],
  );
  const tier = useFormTier();
  const { allowRow: canSplitRight, allowCol: canSplitDown, maxPanes } = useStageSplitCapability();
  const mobile = tier === "mobile";
  const eagerPrewarm = canPrewarm && isLocalConvHost && !mobile;
  const warmExecutor = agent?.executor ?? "";
  const warmNativeId = agent?.nativeRef?.nativeId ?? "";
  useEffect(() => {
    if (!eagerPrewarm || !warmExecutor || !warmNativeId) return;
    const timer = setTimeout(() => {
      api.host.warmAgent?.(agentId);
    }, 180);
    return () => clearTimeout(timer);
  }, [agentId, api.host, eagerPrewarm, warmExecutor, warmNativeId]);
  const unresolvedRun = useVisibleHostTree((s) =>
    s.runs.find((run) => run.agentId === agentId && run.status === "unknown" && run.releasedAt === null),
  );

  const loadOlder = useCallback(
    async (opts?: { manual?: boolean }) => {
      if (loadingOlderRef.current || !api.host.loadOlderTurns) return;
      loadingOlderRef.current = true;
      const finishAnchor = beginPrependAnchor();
      setLoadingOlder(true);
      setOlderError(null);
      let succeeded = false;
      try {
        await api.host.loadOlderTurns(agentId);
        succeeded = true;
      } catch (err) {
        setOlderError(formatUserError(err, t));
      } finally {
        loadingOlderRef.current = false;
        if (succeeded && !opts?.manual) {
          lastAutoOlderAtRef.current = Date.now();
        }
        finishAnchor(succeeded);
        setLoadingOlder(false);
      }
    },
    [agentId, api.host, beginPrependAnchor, t],
  );

  const olderBusy = loadingOlder || Boolean(conv?.loadingOlder);
  const newerBusy = loadingNewer || Boolean(conv?.loadingNewer);
  const showOlderLoading = useDelayedPending(olderBusy, 180);
  const showReturningLatest = useDelayedPending(returningLatest, 180);

  useEffect(() => {
    const root = scrollRef.current;
    const button = olderButtonRef.current;
    if (
      !root ||
      !button ||
      !conv?.hasMore ||
      conv.oldestTurnIndex == null ||
      conv.cached ||
      hidden ||
      !live ||
      olderBusy ||
      olderError ||
      !api.host.prefetchOlderTurns ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    let observer: IntersectionObserver | null = null;
    const startObserve = () => {
      observer = new IntersectionObserver(
        (rows) => {
          if (!rows.some((row) => row.isIntersecting)) return;
          api.host.prefetchOlderTurns?.(agentId);
          observer?.disconnect();
        },
        { root, rootMargin: PREFETCH_OLDER_ROOT_MARGIN },
      );
      observer.observe(button);
    };
    // When already scrolling up (`!pinned`), start observing immediately; when pinned at tail,
    // wait briefly after open so initial viewport bandwidth stays uncontested before warming page -1.
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    if (!pinned) {
      startObserve();
    } else {
      idleTimer = setTimeout(() => {
        idleTimer = null;
        startObserve();
      }, PREFETCH_PINNED_IDLE_MS);
    }
    return () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      observer?.disconnect();
    };
  }, [
    agentId,
    api.host,
    conv?.cached,
    conv?.hasMore,
    conv?.oldestTurnIndex,
    hidden,
    live,
    olderBusy,
    olderError,
    pinned,
    scrollRef,
  ]);

  const openFind = useCallback(() => {
    setFindOpen(true);
    requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  }, []);

  const cancelWindowJump = useCallback(() => {
    aroundReqRef.current?.controller.abort();
    aroundReqRef.current = null;
    setJumpRead(null);
  }, []);

  const readAround = useCallback(
    (turn: number, retry = false) => {
      if (!live || !api.host.loadConversationAroundTurn || (!retry && aroundReqRef.current?.turn === turn)) return;
      aroundReqRef.current?.controller.abort();
      const controller = new AbortController();
      aroundReqRef.current = { turn, controller };
      setJumpRead({ turn, error: null });
      lastAutoOlderAtRef.current = 0;
      lastAutoNewerAtRef.current = 0;
      detachForNavigation();
      void api.host.loadConversationAroundTurn(agentId, turn, controller.signal).then(
        () => {
          if (controller.signal.aborted) return;
          const current = api.host.getState().conversations[agentId];
          if (current?.turns.some((row) => row.index === turn)) {
            aroundReqRef.current = null;
            setJumpRead(null);
          } else setJumpRead({ turn, error: formatUserError(current?.error ?? null, t) });
        },
        (err) => {
          if (!controller.signal.aborted) setJumpRead({ turn, error: formatUserError(err, t) });
        },
      );
    },
    [agentId, api.host, detachForNavigation, live, t],
  );

  const closeFind = useCallback(() => {
    cancelWindowJump();
    setFindOpen(false);
    setFindQuery("");
    setFindScope("all");
    setFindIdx(0);
    setFindStepNonce(0);
    setRemoteFind(null);
    setFindSearching(false);
    setRemoteFindFailed(false);
    lastFindTargetRef.current = null;
    findNavCompletedRef.current = false;
  }, [cancelWindowJump]);

  // Cross-destination jumps (History / Command Palette -> open Agent tab at exact turn/item & optional query).
  useEffect(() => {
    const ingest = () => {
      const req = consumeConversationJump(agentId);
      if (!req) return;
      detachForNavigation();
      setPendingJump(req);
      const q = req.query?.trim() ?? "";
      if (q) {
        setFindOpen(true);
        setFindQuery(q);
        setFindScope("all");
        setFindIdx(0);
      }
    };
    ingest();
    return subscribeConversationJump(agentId, ingest);
  }, [agentId, detachForNavigation]);

  const turnIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (conv?.turns) {
      for (const turn of conv.turns) map.set(turn.id, turn.index);
    }
    return map;
  }, [conv?.turns]);

  const hasConversationWindow = Boolean(conv?.hasMore || conv?.hasNewer);
  const canRemoteSearch = typeof api.host.client.searchConversation === "function";
  const useRemoteFind = Boolean(findOpen && trimmedFindQuery && hasConversationWindow && canRemoteSearch);

  useEffect(() => {
    if (!useRemoteFind) {
      setFindSearching(false);
      setRemoteFind(null);
      setRemoteFindFailed(false);
      return;
    }
    const searchFn = api.host.client.searchConversation;
    if (!searchFn) return;
    const ac = new AbortController();
    setFindSearching(true);
    setRemoteFindFailed(false);
    const timer = setTimeout(() => {
      void searchFn(agentId, trimmedFindQuery, { scope: findScope, limit: 200, signal: ac.signal })
        .then((res) => {
          if (ac.signal.aborted) return;
          setRemoteFind({
            query: trimmedFindQuery,
            scope: findScope,
            hits: res.hits.map((hit) => ({ entryId: hit.itemId, turnIndex: hit.turnIndex })),
          });
          setFindSearching(false);
        })
        .catch(() => {
          if (ac.signal.aborted) return;
          setRemoteFind(null);
          setRemoteFindFailed(true);
          setFindSearching(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [agentId, api.host.client.searchConversation, findScope, trimmedFindQuery, useRemoteFind]);

  const matcher = useMemo(() => createLocalMatcher(trimmedFindQuery), [trimmedFindQuery]);
  const findHits = useMemo<FindHit[]>(() => {
    if (!findOpen || !trimmedFindQuery) return [];
    if (useRemoteFind && !remoteFindFailed) {
      if (remoteFind && remoteFind.query === trimmedFindQuery && remoteFind.scope === findScope) {
        return remoteFind.hits;
      }
      return [];
    }
    return collectLocalFindHits(entries, matcher, findScope, turnIndexById);
  }, [
    entries,
    findOpen,
    findScope,
    matcher,
    remoteFind,
    remoteFindFailed,
    trimmedFindQuery,
    turnIndexById,
    useRemoteFind,
  ]);

  // Execute pending cross-destination jump: load aroundTurn window if needed, then highlight and scroll precisely.
  useEffect(() => {
    if (!pendingJump || !hasSnapshot) return;
    const targetTurnIndex = pendingJump.turnIndex ?? null;
    if (targetTurnIndex != null) {
      const turnInConv = conv?.status === "ready" && conv.turns.some((turn) => turn.index === targetTurnIndex);
      if (!turnInConv) {
        readAround(targetTurnIndex);
        return;
      }
    } else if (!conv && agentExists) {
      void api.host.loadConversation(agentId, { silent: true });
      return;
    }

    if (conv?.status !== "ready") return;
    let targetEntryId: string | null = null;
    if (pendingJump.itemId && entries.some((e) => entryHasItemId(e, pendingJump.itemId as string))) {
      targetEntryId = pendingJump.itemId;
    } else if (targetTurnIndex != null) {
      const targetTurn = conv.turns.find((turn) => turn.index === targetTurnIndex);
      if (targetTurn) targetEntryId = resolveEntryIdForTurn(entries, conv.items, targetTurn.id);
    } else if (pendingJump.itemId) {
      targetEntryId = pendingJump.itemId;
    }

    if (targetEntryId) {
      setTransientJumpEntryId(targetEntryId);
      if (pendingJump.query?.trim()) {
        const hitIdx = findHits.findIndex((h) => h.entryId === targetEntryId);
        if (hitIdx >= 0) setFindIdx(hitIdx);
      }
      detachForNavigation();
      const idToScroll = targetEntryId;
      const runScroll = () => {
        threadRef.current?.scrollToEntry(idToScroll, { instant: true });
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(runScroll);
      else runScroll();
    }
    setPendingJump(null);
  }, [
    agentExists,
    agentId,
    api.host,
    conv,
    detachForNavigation,
    entries,
    findHits,
    hasSnapshot,
    pendingJump,
    readAround,
  ]);

  // Sync find index to a jump target if remote find hits settle right after the cross-destination jump.
  useEffect(() => {
    if (!findOpen || !transientJumpEntryId || findHits.length === 0) return;
    const hitIdx = findHits.findIndex((h) => h.entryId === transientJumpEntryId);
    if (hitIdx >= 0) {
      setFindIdx(hitIdx);
      setTransientJumpEntryId(null);
    }
  }, [findHits, findOpen, transientJumpEntryId]);

  // Gently clear transient jump focus ring when find bar is closed.
  useEffect(() => {
    if (!transientJumpEntryId || findOpen) return;
    const timer = setTimeout(() => setTransientJumpEntryId(null), 3500);
    return () => clearTimeout(timer);
  }, [findOpen, transientJumpEntryId]);

  const safeFindIdx = findHits.length > 0 ? ((findIdx % findHits.length) + findHits.length) % findHits.length : 0;
  const activeFindHit = findOpen && findHits.length > 0 ? (findHits[safeFindIdx] ?? null) : null;
  const activeFindEntryId = activeFindHit?.entryId ?? transientJumpEntryId ?? null;
  const findMatchEntryIds = useMemo(
    () => (findOpen && findHits.length > 0 ? new Set(findHits.map((h) => h.entryId)) : null),
    [findHits, findOpen],
  );
  const highlightNeedles = useMemo(() => {
    if (!findOpen || !trimmedFindQuery) return [] as string[];
    if (useRemoteFind && !remoteFindFailed) {
      const parsed = parseHistoryQuery(trimmedFindQuery);
      return parsed.terms.length > 0 ? parsed.terms : [trimmedFindQuery];
    }
    return [trimmedFindQuery];
  }, [findOpen, remoteFindFailed, trimmedFindQuery, useRemoteFind]);

  const stepFind = useCallback(
    (delta: number) => {
      if (findHits.length === 0) return;
      setTransientJumpEntryId(null);
      setFindIdx((cur) => (((cur + delta) % findHits.length) + findHits.length) % findHits.length);
      setFindStepNonce((n) => n + 1);
    },
    [findHits.length],
  );

  // Navigate to active find hit: load aroundTurn window if target turn is unloaded, then scroll via ThreadViewHandle.
  useEffect(() => {
    if (hidden) return;
    if (!findOpen || !activeFindHit) {
      lastFindTargetRef.current = null;
      findNavCompletedRef.current = false;
      return;
    }
    const targetKey = `${trimmedFindQuery}\0${findScope}\0${safeFindIdx}\0${findStepNonce}\0${activeFindHit.entryId}`;
    if (lastFindTargetRef.current !== targetKey) {
      lastFindTargetRef.current = targetKey;
      findNavCompletedRef.current = false;
    } else if (findNavCompletedRef.current) {
      // Already navigated to this hit — never yank the user back when they return to latest or stream new tokens.
      return;
    }

    const curConv = convRef.current;
    const alreadyInEntries = entries.some((e) => entryHasItemId(e, activeFindHit.entryId));
    const turnLoaded =
      alreadyInEntries ||
      activeFindHit.turnIndex == null ||
      Boolean(curConv?.turns.some((turn) => turn.index === activeFindHit.turnIndex));

    if (!turnLoaded && activeFindHit.turnIndex != null && api.host.loadConversationAroundTurn) {
      readAround(activeFindHit.turnIndex);
      return;
    }

    findNavCompletedRef.current = true;
    detachForNavigation();
    threadRef.current?.scrollToEntry(activeFindHit.entryId, {
      scrollToMatch: (entry) => scrollToFindMatch(scrollRef.current, entry, highlightNeedles),
    });
  }, [
    activeFindHit,
    api.host,
    detachForNavigation,
    entries,
    findOpen,
    findScope,
    findStepNonce,
    hidden,
    highlightNeedles,
    safeFindIdx,
    readAround,
    scrollRef,
    trimmedFindQuery,
  ]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!findOpen || !activeFindEntryId || hidden || !scroller || typeof ResizeObserver === "undefined") return;
    const selector = `[data-find-entry="${escapeFindAttr(activeFindEntryId)}"]`;
    let entry: HTMLElement | null = null;
    let range: Range | undefined;
    const visible = () => {
      const target = scroller.querySelector<HTMLElement>(selector);
      if (target !== entry || (range && !target?.contains(range.startContainer))) {
        entry = target;
        range = entry ? firstFindRange(entry, highlightNeedles) : undefined;
      }
      const match = range?.getBoundingClientRect();
      const { top, bottom } = findScrollArea(scroller);
      if (match && match.height > 0) return match.top >= top && match.bottom <= bottom;
      const row = target?.getBoundingClientRect();
      return Boolean(
        row && row.height > 0 && Math.min(row.bottom, bottom) - Math.max(row.top, top) >= Math.min(row.height, 24),
      );
    };
    let width = scroller.clientWidth;
    let height = scroller.clientHeight;
    let wasVisible = visible();
    let frame: number | undefined;
    const onScroll = () => {
      if (width === scroller.clientWidth && height === scroller.clientHeight) {
        wasVisible = visible();
      }
    };
    const observer = new ResizeObserver(() => {
      if (width === scroller.clientWidth && height === scroller.clientHeight) return;
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      const keepVisible = wasVisible;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (keepVisible && width > 0 && height > 0 && !visible()) {
          detachForNavigation();
          threadRef.current?.scrollToEntry(activeFindEntryId, {
            instant: true,
            scrollToMatch: (entry) => scrollToFindMatch(scroller, entry, highlightNeedles),
          });
        }
        wasVisible = visible();
      });
    });
    observer.observe(scroller);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [activeFindEntryId, detachForNavigation, findOpen, hidden, highlightNeedles, scrollRef]);

  useThreadHighlights(scrollRef, highlightNeedles, activeFindEntryId, hidden);

  const handleLoadNewer = useCallback(
    async (opts?: { manual?: boolean }) => {
      if (loadingNewerRef.current || returningLatest || !api.host.loadNewerTurns) return;
      loadingNewerRef.current = true;
      setLoadingNewer(true);
      setNewerError(null);
      let succeeded = false;
      try {
        await api.host.loadNewerTurns(agentId);
        succeeded = true;
      } catch (err) {
        setNewerError(formatUserError(err, t));
      } finally {
        loadingNewerRef.current = false;
        if (succeeded && !opts?.manual) {
          lastAutoNewerAtRef.current = Date.now();
        }
        setLoadingNewer(false);
      }
    },
    [agentId, api.host, returningLatest, t],
  );

  const handleReturnToLatest = useCallback(async () => {
    if (returningLatest || !api.host.returnToLatestTurns) return;
    cancelWindowJump();
    setReturningLatest(true);
    setNewerError(null);
    setLatestError(null);
    try {
      await api.host.returnToLatestTurns(agentId);
      const latest = api.host.getState().conversations[agentId];
      if (latest?.status === "ready" && !latest.hasNewer) pinToLatest();
      else if (latest?.error) setLatestError(formatUserError(latest.error, t));
    } catch (err) {
      setLatestError(formatUserError(err, t));
    } finally {
      setReturningLatest(false);
    }
  }, [agentId, api.host, cancelWindowJump, pinToLatest, returningLatest, t]);
  useEffect(() => {
    if (returningLatest && convReady && !conv?.hasNewer) pinToLatest();
  }, [conv?.hasNewer, convReady, pinToLatest, returningLatest]);

  useEffect(() => {
    if (!conv?.hasMore || conv.oldestTurnIndex !== autoOlderCursorRef.current) {
      autoOlderCursorRef.current = null;
    }
  }, [conv?.hasMore, conv?.oldestTurnIndex]);

  useEffect(() => {
    if (!conv?.hasNewer || conv.newestTurnIndex !== autoNewerCursorRef.current) {
      autoNewerCursorRef.current = null;
    }
  }, [conv?.hasNewer, conv?.newestTurnIndex]);

  const oldestCursor = conv?.hasMore && conv.oldestTurnIndex != null ? conv.oldestTurnIndex : null;
  const newestCursor = conv?.hasNewer && conv.newestTurnIndex != null ? conv.newestTurnIndex : null;
  const canAutoLoadOlder = Boolean(oldestCursor != null && !olderBusy && !olderError && api.host.loadOlderTurns);
  const canAutoLoadNewer = Boolean(
    newestCursor != null && !newerBusy && !returningLatest && !newerError && api.host.loadNewerTurns,
  );
  const autoPagingRef = useRef({
    pinned,
    oldestCursor,
    newestCursor,
    canLoadOlder: canAutoLoadOlder,
    canLoadNewer: canAutoLoadNewer,
    findOpen,
    pendingJump: Boolean(pendingJump),
    loadOlder,
    handleLoadNewer,
  });
  autoPagingRef.current = {
    pinned,
    oldestCursor,
    newestCursor,
    canLoadOlder: canAutoLoadOlder,
    canLoadNewer: canAutoLoadNewer,
    findOpen,
    pendingJump: Boolean(pendingJump),
    loadOlder,
    handleLoadNewer,
  };

  // Trigger an adjacent page when a user explicitly detaches into the top edge or reaches the bottom of a historical window.
  // Remounting a reader at its bookmark is not an upward gesture.
  const prevPinnedForAutoRef = useRef(pinned);
  useEffect(() => {
    const justDetachedFromTail = prevPinnedForAutoRef.current && !pinned;
    const justReachedBottom = !prevPinnedForAutoRef.current && pinned;
    prevPinnedForAutoRef.current = pinned;
    if (!justDetachedFromTail && !justReachedBottom) return;
    const el = scrollRef.current;
    if (!el || hidden || !live || !convReady || conv?.cached) return;
    if (
      el.clientHeight <= 0 ||
      el.scrollHeight <= el.clientHeight + 4 ||
      el.dataset.restoringAnchor === "true" ||
      el.dataset.prependSettling === "true"
    )
      return;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const top = el.scrollTop;
    const edgePx = computeAutoLoadEdgePx(el.clientHeight, maxTop);
    const st = autoPagingRef.current;
    if (
      justDetachedFromTail &&
      !st.findOpen &&
      !st.pendingJump &&
      maxTop - top >= DETACH_MIN_TRAVEL_PX &&
      top <= edgePx &&
      st.canLoadOlder &&
      st.oldestCursor != null &&
      autoOlderCursorRef.current !== st.oldestCursor &&
      Date.now() - lastAutoOlderAtRef.current >= AUTO_LOAD_COOLDOWN_MS
    ) {
      autoOlderCursorRef.current = st.oldestCursor;
      void st.loadOlder();
    } else if (
      justReachedBottom &&
      maxTop - top <= edgePx &&
      st.canLoadNewer &&
      st.newestCursor != null &&
      autoNewerCursorRef.current !== st.newestCursor &&
      Date.now() - lastAutoNewerAtRef.current >= AUTO_LOAD_COOLDOWN_MS
    ) {
      autoNewerCursorRef.current = st.newestCursor;
      void st.handleLoadNewer();
    }
  }, [conv?.cached, convReady, hidden, live, pinned, scrollRef]);

  // Seamlessly load adjacent pages as the reader scrolls into the top (earlier) or bottom (newer history) boundary.
  // Listeners stay attached across page loads so prevTop tracking and scroll continuity never reset mid-glide.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset baseline prevTop cleanly when agentId switches
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || hidden || !live || !convReady || conv?.cached) return;

    let prevTop = el.scrollTop;
    const triggerOlder = () => {
      const st = autoPagingRef.current;
      if (!st.canLoadOlder || st.oldestCursor == null) return;
      if (autoOlderCursorRef.current === st.oldestCursor) return;
      if (Date.now() - lastAutoOlderAtRef.current < AUTO_LOAD_COOLDOWN_MS) return;
      autoOlderCursorRef.current = st.oldestCursor;
      void st.loadOlder();
    };
    const triggerNewer = () => {
      const st = autoPagingRef.current;
      if (!st.canLoadNewer || st.newestCursor == null) return;
      if (autoNewerCursorRef.current === st.newestCursor) return;
      if (Date.now() - lastAutoNewerAtRef.current < AUTO_LOAD_COOLDOWN_MS) return;
      autoNewerCursorRef.current = st.newestCursor;
      void st.handleLoadNewer();
    };

    const onScroll = () => {
      const top = el.scrollTop;
      const delta = top - prevTop;
      prevTop = top;
      const ch = el.clientHeight;
      const maxTop = Math.max(0, el.scrollHeight - ch);
      if (ch <= 0 || maxTop <= 4 || el.dataset.restoringAnchor === "true" || el.dataset.prependSettling === "true")
        return;
      const edgePx = computeAutoLoadEdgePx(ch, maxTop);
      const st = autoPagingRef.current;
      if (!st.pinned && delta < -0.5 && top <= edgePx) {
        triggerOlder();
      } else if ((delta > 0.5 || maxTop - top <= 4) && maxTop - top <= edgePx) {
        triggerNewer();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= 4 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (el.dataset.restoringAnchor === "true" || el.dataset.prependSettling === "true") return;
      // Scroll tracking already checks nested elements. Only repeat those
      // layout reads here when a gesture could actually request another page.
      const { canLoadOlder, canLoadNewer } = autoPagingRef.current;
      const older = e.deltaY < 0;
      if (older ? !canLoadOlder : !canLoadNewer) return;
      const ch = el.clientHeight;
      if (ch <= 0) return;
      const distance = older ? el.scrollTop : Math.max(0, el.scrollHeight - ch) - el.scrollTop;
      if (distance > WHEEL_LOAD_EDGE_PX || canNestedScrollConsumeY(e.target, el, e.deltaY)) return;
      if (older) triggerOlder();
      else triggerNewer();
    };

    // Touch overscroll pull-to-load at the very top of a conversation on mobile / Web H5
    // (mirrors desktop `onWheel` at top so readers at scrollTop=0 after cooldown/retry can pull cleanly).
    let pullStartY: number | null = null;
    let pullStartX: number | null = null;
    let pullArmed = false;
    let pullReady = false;
    const resetPullVisual = () => {
      const bar = olderBarRef.current;
      if (bar) {
        bar.style.transform = "";
        delete bar.dataset.pulling;
        delete bar.dataset.pullReady;
      }
    };
    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      if (!touch || el.scrollTop > 4 || !autoPagingRef.current.canLoadOlder) {
        pullStartY = null;
        pullStartX = null;
        pullArmed = false;
        pullReady = false;
        return;
      }
      pullStartY = touch.clientY;
      pullStartX = touch.clientX;
      pullArmed = true;
      pullReady = false;
    };
    const onTouchMove = (e: TouchEvent) => {
      if (!pullArmed || pullStartY === null || pullStartX === null) return;
      if (el.scrollTop > 4 || el.dataset.restoringAnchor === "true" || el.dataset.prependSettling === "true") {
        pullArmed = false;
        pullReady = false;
        resetPullVisual();
        return;
      }
      const touch = e.touches[0];
      if (!touch) return;
      const dy = touch.clientY - pullStartY;
      const dx = Math.abs(touch.clientX - pullStartX);
      if (dy <= 6 || dy < dx * 1.25 || canNestedScrollConsumeY(e.target, el, -dy)) {
        if (pullReady || olderBarRef.current?.dataset.pulling) {
          pullReady = false;
          resetPullVisual();
        }
        return;
      }
      const bar = olderBarRef.current;
      if (bar) {
        const damped = Math.min(20, Math.round((dy - 6) * 0.28 * 10) / 10);
        bar.dataset.pulling = "true";
        bar.style.transform = `translate3d(0, ${damped}px, 0)`;
      }
      const nextReady = dy >= TOUCH_PULL_LOAD_THRESHOLD_PX;
      if (nextReady !== pullReady) {
        pullReady = nextReady;
        if (bar) {
          if (nextReady) bar.dataset.pullReady = "true";
          else delete bar.dataset.pullReady;
        }
        if (nextReady) triggerHaptic(api.platform, api.ui, "selection");
      }
    };
    const onTouchEnd = () => {
      const shouldTrigger = pullArmed && pullReady && autoPagingRef.current.canLoadOlder;
      pullStartY = null;
      pullStartX = null;
      pullArmed = false;
      pullReady = false;
      resetPullVisual();
      if (shouldTrigger) {
        void autoPagingRef.current.loadOlder({ manual: true });
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchEnd, { passive: true });
    return () => {
      resetPullVisual();
      el.removeEventListener("scroll", onScroll);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchEnd);
    };
  }, [agentId, api.platform, api.ui, conv?.cached, convReady, hidden, live, scrollRef]);

  const onThreadKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape" && findOpen && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        closeFind();
        return;
      }
      const action = resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["conversation"] });
      if (action === "conversation-find") {
        e.preventDefault();
        e.stopPropagation();
        openFind();
        return;
      }
      if (action !== "prev-turn" && action !== "next-turn") return;
      const scroller = scrollRef.current;
      if (!scroller) return;
      const anchors = Array.from(scroller.querySelectorAll<HTMLElement>("[data-turn-anchor]"));
      if (anchors.length === 0) return;
      e.preventDefault();
      const sRect = scroller.getBoundingClientRect();
      const scale = threadScrollScale(scroller, sRect.height);
      const currentTop = scroller.scrollTop;
      const tops = anchors.map((el) => (el.getBoundingClientRect().top - sRect.top) / scale + currentTop);
      const target =
        action === "prev-turn"
          ? tops.findLast((top) => top < currentTop - 16)
          : tops.find((top) => top > currentTop + 24);
      if (target === undefined) return;
      // Stop the live follow loop before giving the browser a scroll target.
      // Otherwise the next streamed line can cancel the shortcut mid-glide.
      const top = Math.max(0, target - 12);
      if (top >= scroller.scrollHeight - scroller.clientHeight) jumpToLatest();
      else {
        detachForNavigation();
        scroller.scrollTo({ top, behavior: prefersReducedMotion() ? "auto" : "smooth" });
      }
    },
    [api, closeFind, detachForNavigation, findOpen, jumpToLatest, openFind, scrollRef],
  );

  const unresolvedRunIdRef = useRef<string | null>(unresolvedRun?.id ?? null);
  unresolvedRunIdRef.current = unresolvedRun?.id ?? null;
  const openRunReview = useCallback(() => {
    if (unresolvedRunIdRef.current) api.openTab(`run:${unresolvedRunIdRef.current}`, { dest: "plans" });
  }, [api]);

  const openWorktreeTransfer = useCallback(() => {
    const cur = agentRef.current;
    if (!cur) return;
    void import("./WorktreeTransferWizard.tsx").then((m) =>
      m.openWorktreeTransferWizard(api, cur, { fromPaneId: paneId }),
    );
  }, [api, paneId]);

  const hostKey = wsId ? (api.host.directory?.sourceForWorkspace(wsId)?.key ?? "local") : "local";
  const hostProfiles = useVisibleHostTree(
    (s) => api.host.directory?.hostState?.(hostKey)?.agentProfiles ?? s.agentProfiles ?? EMPTY_AGENT_PROFILES,
  );
  const hostCredentials = useVisibleHostTree(
    (s) => api.host.directory?.hostState?.(hostKey)?.vaultCredentials ?? s.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
  );
  const hostBindings = useVisibleHostTree(
    (s) => api.host.directory?.hostState?.(hostKey)?.executorBindings ?? s.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
  );
  const hostPools = useVisibleHostTree(
    (s) => api.host.directory?.hostState?.(hostKey)?.accountPools ?? s.accountPools ?? EMPTY_ACCOUNT_POOLS,
  );
  const convAuth = useMemo(
    () =>
      resolveAgentAuth({
        agent,
        workspace: ws,
        exec,
        profiles: hostProfiles,
        credentials: hostCredentials,
        bindings: hostBindings,
        pools: hostPools,
        hostKey,
        canRun,
        t,
      }),
    [agent, canRun, exec, hostBindings, hostCredentials, hostKey, hostPools, hostProfiles, t, ws],
  );
  const {
    isolatedProfileName,
    customCredential,
    customCredentialLabel,
    effectivePool,
    activePoolMemberLabel,
    canSwitch: canSwitchConvAuth,
    billingUrl: authBillingUrl,
  } = convAuth;

  const resendTurn = useCallback(
    async (turnId: string) => {
      const view = api.host.getState().conversations[agentId];
      const input = view && originalInput(view.items, turnId);
      if (!input) return;
      const res = await runCommand(api.host, "agent.send", {
        agentId,
        text: input.text,
        mentions: input.mentions,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        mode: "queue",
      });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        await restoreInput(turnId);
        return;
      }
      setRecoveredAuthTurns((prev) => {
        if (!prev.has(turnId)) return prev;
        const next = new Set(prev);
        next.delete(turnId);
        return next;
      });
    },
    [agentId, api, restoreInput],
  );

  const { checkpointsByTurn, markReverted } = useTurnCheckpoints(
    api.host.client,
    agentId,
    conv?.turns,
    agentExists && !hidden,
    live,
    api.host.resources,
    !isLocalConvHost || mobile ? 600 : 0,
  );

  const revertCheckpoint = useCallback(
    async (checkpoint: TurnCheckpoint) => {
      const fn = api.host.client.revertTurnCheckpoint;
      if (!fn) return;
      const lines = checkpoint.files
        .slice(0, 12)
        .map((f) => `• ${t(`checkpoint.kind.${f.kind}`)}: ${f.path}`)
        .join("\n");
      const more = checkpoint.files.length > 12 ? `\n… +${checkpoint.files.length - 12}` : "";
      const confirmed = await api.overlays.confirm({
        title: t("checkpoint.confirmTitle"),
        body: `${t("checkpoint.confirmBody", { count: checkpoint.files.length })}\n\n${lines}${more}`,
        ok: t("checkpoint.confirmOk"),
      });
      if (!confirmed) return;
      try {
        let res = await fn(checkpoint.id, { force: false });
        if (!res.ok && res.conflicts.length > 0) {
          const conflictLines = res.conflicts
            .slice(0, 12)
            .map((c) => `• ${c.path}`)
            .join("\n");
          const forceConfirmed = await api.overlays.confirm({
            title: t("checkpoint.conflictTitle"),
            body: `${t("checkpoint.conflictBody")}\n\n${conflictLines}`,
            ok: t("checkpoint.conflictForce"),
            danger: true,
          });
          if (!forceConfirmed) return;
          res = await fn(checkpoint.id, { force: true });
        }
        if (res.ok) {
          const total = res.restoredPaths.length + res.deletedPaths.length;
          api.overlays.toast(t("checkpoint.undoneToast", { count: total || checkpoint.files.length }), { kind: "ok" });
          markReverted(checkpoint, res.revertedAt);
        }
      } catch (err) {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      }
    },
    [api, markReverted, t],
  );

  const openAccountsSettings = useCallback(() => {
    if (typeof api.openSettings === "function") api.openSettings("providers");
    else api.ui.getState().set(() => ({ settings: "providers" }));
  }, [api]);

  const openAgentsSettings = useCallback(() => {
    if (typeof api.openSettings === "function") api.openSettings("agents");
    else api.ui.getState().set(() => ({ settings: "agents" }));
  }, [api]);

  const openSystemSettings = useCallback(() => {
    if (typeof api.openSettings === "function") api.openSettings("system");
    else api.ui.getState().set(() => ({ settings: "system" }));
  }, [api]);

  const convAuthRef = useRef(convAuth);
  convAuthRef.current = convAuth;
  const openConvAuthMenu = useCallback(
    (anchor: HTMLElement, opts?: { resendTurnId?: string }) => {
      const curAgent = agentRef.current;
      const curAuth = convAuthRef.current;
      if (!curAgent || !curAuth.execRawId) return;
      const resendTurnId = opts?.resendTurnId;
      const items = buildAgentAuthMenuItems(api, curAgent, curAuth, {
        noAlternatesFallback: Boolean(resendTurnId),
        forRecovery: Boolean(resendTurnId),
        onOpenAccounts: openAccountsSettings,
        ...(resendTurnId
          ? {
              onSwitched: () => {
                setRecoveredAuthTurns((prev) => new Set(prev).add(resendTurnId));
                void resendTurn(resendTurnId);
              },
            }
          : {}),
      });
      api.overlays.menu(anchor, items, { align: "start" });
    },
    [api, openAccountsSettings, resendTurn],
  );

  const openAuthSwitcherForRetry = useCallback(
    (anchor: HTMLElement, turnId: string) => {
      openConvAuthMenu(anchor, { resendTurnId: turnId });
    },
    [openConvAuthMenu],
  );

  const isolatedProfileId = convAuth.loginProfileId;
  const reauthAndRetry = useCallback(
    (turnId: string) => {
      const curExec = execRef.current;
      if (!curExec) return;
      void import("../settings/agents/AuthWizard.tsx").then((m) =>
        m.openAuthWizard(api, {
          executor: curExec,
          hostKey,
          profileId: isolatedProfileId,
          donePrimaryLabel: t("auth.returnAndResend"),
          onDonePrimary: () => {
            void resendTurn(turnId);
          },
          onSuccess: () => {
            setRecoveredAuthTurns((prev) => new Set(prev).add(turnId));
          },
        }),
      );
    },
    [api, hostKey, isolatedProfileId, resendTurn, t],
  );

  const resetNativeSession = useCallback(async () => {
    const r = await runCommand(api.host, "agent.resetNativeSession", { agentId });
    if (r.error) api.overlays.toast(r.error, { kind: "err" });
    else api.overlays.toast(t("flow.resetSession"), { kind: "ok" });
  }, [agentId, api, t]);

  const reconcileUnknown = useCallback(
    async (_turnId: string) => {
      const r = await runCommand(api.host, "agent.reconcileUnknown", { agentId });
      if (r.error) api.overlays.toast(r.error, { kind: "err" });
      else if (r.receipt?.result?.backfilled === "true") {
        api.overlays.toast(t("recovery.recoveredReply"), { kind: "ok" });
      } else if (r.receipt?.result?.settledAs === "interrupted") {
        api.overlays.toast(t("recovery.confirmedInterrupted"), { kind: "ok" });
      } else {
        api.overlays.toast(t("flow.reconcileUnknown"), { kind: "ok" });
      }
    },
    [agentId, api, t],
  );

  const retryConversation = useCallback(async () => {
    if (retryingConv) return;
    setRetryingConv(true);
    try {
      if (!live) {
        if (api.host.directory) {
          await api.host.directory.recheck(hostKey).catch(() => {});
        } else {
          api.host.start();
        }
      }
      await api.host.loadConversation(agentId);
    } finally {
      setRetryingConv(false);
    }
  }, [agentId, api.host, hostKey, live, retryingConv]);

  const branchTurns = conv?.turns;
  const parentTurns = agent?.forkOf ? api.host.getState().conversations[agent.forkOf]?.turns : undefined;
  const prevTurnBranchesRef = useRef<Map<string, TurnBranchInfo> | null>(null);
  const turnBranches = useMemo(() => {
    void turn1SiblingRev;
    if (!agent || !branchTurns) {
      prevTurnBranchesRef.current = null;
      return null;
    }
    const map = deriveTurnBranches({
      agent,
      allAgents,
      turns: branchTurns,
      items: controls,
      conversations: agent.forkOf && parentTurns ? { [agent.forkOf]: { turns: parentTurns } } : undefined,
      turn1Siblings: getTurn1Siblings(agent.id),
    });
    const next = map.size > 0 ? map : null;
    const prev = prevTurnBranchesRef.current;
    if (prev === next) return prev;
    if (prev && next && prev.size === next.size) {
      let same = true;
      for (const [turnId, info] of next) {
        const p = prev.get(turnId);
        if (
          !p ||
          p.current !== info.current ||
          p.total !== info.total ||
          p.prevAgentId !== info.prevAgentId ||
          p.nextAgentId !== info.nextAgentId
        ) {
          same = false;
          break;
        }
      }
      if (same) return prev;
    }
    prevTurnBranchesRef.current = next;
    return next;
  }, [agent, allAgents, branchTurns, controls, parentTurns, turn1SiblingRev]);
  const turnBranchesRef = useRef(turnBranches);
  turnBranchesRef.current = turnBranches;

  const switchBranch = useCallback(
    (targetAgentId: string) => {
      if (!targetAgentId || targetAgentId === agentId) return;
      const fromKey = agentKey(agentId);
      const toKey = agentKey(targetAgentId);
      const curGroup = api.group();
      const hasCurrentTab = panes(curGroup.root).some((p) => p.tabs.includes(fromKey));
      if (hasCurrentTab) {
        api.replaceKey(fromKey, toKey);
      } else {
        api.openTab(toKey, { dest: "workbench" });
      }
    },
    [agentId, api],
  );

  const branchAndSendForTurn = useCallback(
    async (turnId: string, nextText: string, mentions: Mention[] = [], attachments?: AttachmentRef[]) => {
      const cur = agentRef.current;
      const curConv = convRef.current;
      if (!cur || !curConv || forkingRef.current) return;
      const trimmed = nextText.trim();
      if (!trimmed && (!attachments || attachments.length === 0)) return;
      forkingRef.current = true;
      try {
        const realTurns = curConv.turns.filter((tr) => tr.index > 0).sort((a, b) => a.index - b.index);
        const targetIdx = realTurns.findIndex((tr) => tr.id === turnId);
        const prevTurn = targetIdx > 0 ? realTurns[targetIdx - 1] : null;
        const existingBranch = turnBranchesRef.current?.get(turnId);

        const startFreshSibling = async (): Promise<string | null> => {
          const r = await runCommand(api.host, "agent.create", {
            workspaceId: cur.workspaceId,
            executor: cur.executor,
            model: cur.model,
            effort: cur.effort,
            ...(cur.fast !== undefined ? { fast: cur.fast } : {}),
            permissionMode: cur.permissionMode,
            ...(cur.authBindingOverride ? { authBindingOverride: cur.authBindingOverride } : {}),
            parentId: cur.parentId,
            text: trimmed,
            mentions,
            ...(attachments?.length ? { attachments } : {}),
            ...(cur.profile ? { profile: cur.profile } : {}),
            ...(cur.suite ? { suite: cur.suite } : {}),
          });
          if (r.error || !r.receipt?.result?.agentId) {
            api.overlays.toast(r.error ?? t("err.generic"), { kind: "err" });
            return null;
          }
          const createdId = r.receipt.result.agentId;
          recordTurn1Sibling(cur.id, createdId);
          setTurn1SiblingRev((n) => n + 1);
          return createdId;
        };

        let newAgentId: string | null = null;
        if (targetIdx <= 0 && !cur.forkOf) {
          newAgentId = await startFreshSibling();
        } else {
          const visibleAgents = api.host.getState().agents;
          const reuseParent =
            Boolean(existingBranch && cur.forkOf && cur.forkSourceTurnId) &&
            visibleAgents.some((a) => a.id === cur.forkOf && !a.archived);
          const forkSourceAgentId = reuseParent ? (cur.forkOf as string) : cur.id;
          const forkFromTurnId = reuseParent ? (cur.forkSourceTurnId as string) : (prevTurn?.id ?? null);

          if (!forkFromTurnId) {
            newAgentId = await startFreshSibling();
          } else {
            const forkSourceAgent = (reuseParent ? visibleAgents.find((a) => a.id === forkSourceAgentId) : cur) ?? cur;
            const forkRes = await forkAgentWithFeedback(api, forkSourceAgent, {
              fromTurnId: forkFromTurnId,
              fromTurnIndex: prevTurn?.index ?? null,
              isHead: false,
              reason: "edit_resend",
              openTab: false,
              toastError: true,
            });
            if (forkRes.error || !forkRes.agentId) {
              return;
            }
            newAgentId = forkRes.agentId;
            const sendRes = await runCommand(api.host, "agent.send", {
              agentId: newAgentId,
              text: trimmed,
              mentions,
              ...(attachments?.length ? { attachments } : {}),
              mode: "queue",
            });
            if (sendRes.error) {
              api.overlays.toast(sendRes.error, { kind: "err" });
            }
          }
        }

        if (newAgentId) {
          switchBranch(newAgentId);
        }
      } finally {
        forkingRef.current = false;
      }
    },
    [api, switchBranch, t],
  );

  const editAndResend = useCallback(
    async (turnId: string, editedText: string) => {
      const view = convRef.current ?? api.host.getState().conversations[agentId];
      const orig = view ? originalInput(view.items, turnId) : null;
      const keptMentions = (orig?.mentions ?? []).filter(
        (m) => editedText.includes(m.ref) || editedText.includes(m.label),
      );
      await branchAndSendForTurn(turnId, editedText, keptMentions, orig?.attachments);
    },
    [agentId, api.host, branchAndSendForTurn],
  );

  const forkFromTurn = useCallback(
    async (turnId: string) => {
      const cur = agentRef.current;
      if (!cur || forkingRef.current) return;
      forkingRef.current = true;
      try {
        const turns = convRef.current?.turns ?? [];
        const realTurns = turns.filter((row) => row.index > 0);
        const targetTurn = realTurns.find((row) => row.id === turnId) ?? turns.find((row) => row.id === turnId);
        const lastCompleted = [...realTurns].reverse().find((row) => row.status !== "running");
        const isHead = !targetTurn || !lastCompleted || targetTurn.id === lastCompleted.id;
        await forkAgentWithFeedback(api, cur, {
          fromTurnId: turnId,
          fromTurnIndex: targetTurn && targetTurn.index > 0 ? targetTurn.index : null,
          isHead,
          beside: { paneId },
          toastError: true,
        });
      } finally {
        forkingRef.current = false;
      }
    },
    [api, paneId],
  );

  const copyContextUpToTurn = useCallback(
    async (turnId: string) => {
      const cur = agentRef.current;
      if (!cur) return;
      await copyAgentContext(api, cur, { upToTurnId: turnId });
    },
    [api],
  );

  const forkSubtitleForTurn = useCallback(
    (turnId: string) => {
      const cur = agentRef.current;
      if (!cur) return t("agent.forkCarrySub");
      const turns = convRef.current?.turns ?? [];
      const realTurns = turns.filter((row) => row.index > 0);
      const targetTurn = realTurns.find((row) => row.id === turnId) ?? turns.find((row) => row.id === turnId);
      const lastCompleted = [...realTurns].reverse().find((row) => row.status !== "running");
      const isHead = !targetTurn || !lastCompleted || targetTurn.id === lastCompleted.id;
      return forkStrategyLabel(t, execRef.current, cur, {
        isHead,
        turnIndex: targetTurn && targetTurn.index > 0 ? targetTurn.index : null,
      });
    },
    [t],
  );

  const updateCarriedContext = useCallback(
    async (itemId: string, patch: { preset?: ContextCarryPreset; markdown?: string; skipContext?: boolean }) => {
      const r = await runCommand(api.host, "agent.carriedContext.update", {
        agentId,
        itemId,
        ...(patch.preset !== undefined ? { preset: patch.preset } : {}),
        ...(patch.markdown !== undefined ? { markdown: patch.markdown } : {}),
        ...(patch.skipContext !== undefined ? { skipContext: patch.skipContext } : {}),
      });
      return r.error;
    },
    [agentId, api.host],
  );

  const revertExecutorSwitch = useCallback(async () => {
    const r = await runCommand(api.host, "agent.switchExecutor", {
      agentId,
      revert: true,
    });
    return r.error;
  }, [agentId, api.host]);

  // Extract only stable Agent identity fields so volatile state/attention/usage updates
  // (e.g. running -> waiting when an approval triggers) never invalidate ThreadView memoization.
  const agentIdentityId = agent?.id ?? null;
  const agentIdentityWs = agent?.workspaceId ?? "";
  const agentIdentityWsPath = ws?.path;
  const agentIdentityExec = agent?.executor ?? "";
  const agentIdentityTitle = agent?.title ?? "";
  const threadAgent: ThreadAgentIdentity | null = useMemo(
    () =>
      agentIdentityId
        ? {
            id: agentIdentityId,
            workspaceId: agentIdentityWs,
            ...(agentIdentityWsPath ? { workspacePath: agentIdentityWsPath } : {}),
            executor: agentIdentityExec,
            title: agentIdentityTitle,
          }
        : null,
    [agentIdentityExec, agentIdentityId, agentIdentityTitle, agentIdentityWs, agentIdentityWsPath],
  );

  const allWorkspaces = useVisibleHostTree((s) => s.workspaces);
  const prevCandidatesRef = useRef<ReturnType<typeof toWorkspaceCandidates>>([]);
  const workspaceCandidates = useMemo(() => {
    const next = toWorkspaceCandidates(allWorkspaces);
    const prev = prevCandidatesRef.current;
    if (
      prev.length === next.length &&
      prev.every((p, i) => {
        const cand = next[i];
        return cand !== undefined && p.id === cand.id && p.path === cand.path && p.name === cand.name;
      })
    ) {
      return prev;
    }
    prevCandidatesRef.current = next;
    return next;
  }, [allWorkspaces]);

  const agentPermMode = agent?.permissionMode ?? null;
  const canUseAutopilot = useVisibleHostTree(() =>
    Boolean(ws && !ws.archived && !agent?.scopeFence && canEnableFullAutopilot(api.host, ws.id)),
  );
  const execSupportsFull = exec ? permissionModeAvailable(exec.capabilities, "full") : false;
  const execSupportsAuto = exec ? permissionModeAvailable(exec.capabilities, "auto") : false;
  const upgradeApprovalTarget: "full" | "auto" | null =
    agentPermMode && canAnswer && canRun && !agent?.archived && agentPermMode !== "full"
      ? execSupportsFull && canUseAutopilot
        ? "full"
        : agentPermMode !== "auto" && execSupportsAuto
          ? "auto"
          : null
      : null;

  const upgradeAndApprovePermission = useCallback(
    (item: ItemOf<"permission_request">, mode: "full" | "auto") => {
      const cur = agentRef.current;
      const allowOpt = automaticApprovalOption(item.options);
      if (!canAnswer || !cur || !allowOpt) return;
      setBusyReq((s) => new Set(s).add(item.requestId));
      void (async () => {
        try {
          const cfg =
            mode === "full"
              ? await enableFullAutopilot(api, cur, item)
              : await runCommand(api.host, "agent.configure", {
                  agentId,
                  model: cur.model,
                  effort: cur.effort,
                  permissionMode: mode,
                });
          if (!cfg) return;
          const cfgErr = cfg.error;
          if (cfgErr) {
            setReqErr((e) => ({ ...e, [item.requestId]: cfgErr }));
            return;
          }
          const outcome = configureOutcomeFromCommand(cfg);
          // Only Auto needs an explicit one-off answer. Never retry a Full grant the Host did not confirm.
          if (mode === "auto" && !outcome.autoApprovedCount) {
            const ans = await answerRequest(
              api,
              { agentId, requestId: item.requestId, answer: { kind: "permission", optionId: allowOpt.id } },
              allowOpt.label,
            );
            const error = ans.error;
            if (error) {
              setReqErr((e) => ({ ...e, [item.requestId]: error }));
              return;
            }
            outcome.autoApprovedCount = 1;
          }
          setReqErr((e) => {
            const n = { ...e };
            delete n[item.requestId];
            return n;
          });
          triggerHaptic(api.platform, api.ui, "success");
          notifyPermissionChange(api, t, mode, outcome);
        } finally {
          setBusyReq((s) => {
            const n = new Set(s);
            n.delete(item.requestId);
            return n;
          });
        }
      })();
    },
    [agentId, api, canAnswer, t],
  );

  const onCompact = useCallback(
    async (instructions?: string) => {
      const r = await runCommand(api.host, "agent.compact", {
        agentId,
        ...(instructions ? { instructions } : {}),
      });
      if (r.error) api.overlays.toast(r.error, { kind: "err" });
      else {
        const isQueued = r.receipt?.result?.queued === "true";
        api.overlays.toast(formatCompactToast(t, r.receipt?.result), { kind: isQueued ? "info" : "ok" });
      }
    },
    [agentId, api, t],
  );

  const openModelPicker = useCallback(() => {
    const btn = scrollRef.current?.closest(".conv")?.querySelector<HTMLButtonElement>(".composer button.chip.model");
    if (btn) {
      btn.click();
      return;
    }
    openAccountsSettings();
  }, [openAccountsSettings, scrollRef]);

  const openLibrary = useCallback(() => {
    api.go("library");
  }, [api]);

  // Stable action bundle: intentionally excludes `conv`, `open`, `reqErr`, `busyReq`, `checkingTurn`,
  // and volatile `agent` fields so streaming deltas and state/attention flips never re-render historical entries.
  const actions: ThreadActions | null = useMemo(
    () =>
      threadAgent
        ? {
            agent: threadAgent,
            knownFiles,
            workspaces: workspaceCandidates,
            openFile: (path, line, opts) => {
              openWorkspaceFile(api, {
                workspaceId: opts?.workspaceId ?? wsId,
                path,
                line,
                col: opts?.col,
                endLine: opts?.endLine,
                anchor: opts?.anchor,
                paneId,
              });
            },
            openDiff: (path, targetWsId) =>
              api.openTab(diffKey(targetWsId ?? wsId, "unstaged", path), {
                dest: linkedDestination(api),
                beside: { paneId },
              }),
            openGoalEditor: () =>
              api.openTab(goalKey(agentId), {
                dest: linkedDestination(api),
                beside: { paneId },
              }),
            readToolOutput: (itemId, offset, limit, signal) => {
              if (!api.host.client.readToolOutput) {
                return Promise.resolve({ itemId, offset, text: "", totalBytes: 0, hasMore: false });
              }
              return api.host.client.readToolOutput(agentId, itemId, {
                offset,
                limit,
                ...(signal ? { signal } : {}),
              });
            },
            loadItemDetail: (itemId, signal) => {
              if (!api.host.loadConversationItem) return Promise.resolve();
              return api.host.loadConversationItem(agentId, itemId, signal).then(() => undefined);
            },
            quoteAttachment: (att: AttachmentRef) => {
              api.ui.getState().set((s) => ({
                draftMaterials: {
                  ...s.draftMaterials,
                  [target]: [
                    ...(s.draftMaterials[target] ?? []),
                    att.mime.startsWith("image/")
                      ? {
                          id: newId("mat"),
                          kind: "image",
                          name: att.name,
                          mime: att.mime,
                          size: att.size,
                          ...(att.width != null ? { width: att.width } : {}),
                          ...(att.height != null ? { height: att.height } : {}),
                          ...(att.lqip ? { lqip: att.lqip } : {}),
                          localUrl: att.lqip ?? "",
                          status: "ready",
                          ref: att,
                        }
                      : {
                          id: newId("mat"),
                          kind: "file",
                          name: att.name,
                          mime: att.mime,
                          size: att.size,
                          status: "ready",
                          ref: att,
                        },
                  ],
                },
              }));
              api.overlays.toast(`${t("media.lightbox.quote")}: ${att.name}`);
              requestAnimationFrame(() =>
                scrollRef.current?.closest(".conv")?.querySelector<HTMLElement>(".composer-editor, textarea")?.focus(),
              );
            },
            answerPermission: (item: ItemOf<"permission_request">, optionId: string) => {
              if (!canQueueAnswer) return;
              const summaryLabel = item.options.find((o) => o.id === optionId)?.label ?? optionId;
              const answerPayload = { kind: "permission" as const, optionId };
              const scopeKey = answerScope(api.host, agentId);
              if (!liveRef.current || (typeof navigator !== "undefined" && navigator.onLine === false)) {
                outboxStore.getState().enqueueAnswer({
                  scopeKey,
                  agentId,
                  requestId: item.requestId,
                  answer: answerPayload,
                  summaryLabel,
                });
                api.overlays.toast(t("conn.queuedOnReconnect"), { kind: "info" });
                return;
              }
              const commandId = newCommandId();
              setBusyReq((s) => new Set(s).add(item.requestId));
              void answerRequest(
                api,
                {
                  agentId,
                  requestId: item.requestId,
                  answer: answerPayload,
                },
                summaryLabel,
                commandId,
              ).then((r) => {
                setBusyReq((s) => {
                  const n = new Set(s);
                  n.delete(item.requestId);
                  return n;
                });
                if (!api.platform.desktop?.windows && r.receipt === null && r.error) {
                  // Preserve approval across transient Relay/network drops with the same idempotent commandId.
                  outboxStore.getState().enqueueAnswer({
                    scopeKey,
                    receiptOnly: true,
                    id: commandId,
                    agentId,
                    requestId: item.requestId,
                    answer: answerPayload,
                    summaryLabel,
                  });
                  setReqErr((e) => {
                    if (!(item.requestId in e)) return e;
                    const n = { ...e };
                    delete n[item.requestId];
                    return n;
                  });
                  api.overlays.toast(t("conn.queuedOnReconnect"), { kind: "info" });
                  return;
                }
                setReqErr((e) => {
                  const n = { ...e };
                  if (r.error) n[item.requestId] = r.error;
                  else delete n[item.requestId];
                  return n;
                });
              });
            },
            upgradeApprovalTarget,
            upgradeAndApprovePermission,
            focusQuestion: (item) => {
              if (!canQueueAnswer || item.replyPending) return;
              if (item.mode === "message") setSelectedMessageId(item.id);
              api.ui.getState().set((s) => ({ open: { ...s.open, [`qdock:${target}:${item.requestId}`]: false } }));
              requestAnimationFrame(() => {
                const dock = scrollRef.current?.closest(".conv")?.querySelector<HTMLElement>(".dock .qdock");
                if (dock?.dataset.requestId !== item.requestId) return;
                const el =
                  dock.querySelector<HTMLElement>('[data-qdock-focus="true"]') ??
                  dock.querySelector<HTMLElement>("button, input");
                el?.focus();
              });
            },
            stop,
            canStop: canStop && !!exec?.capabilities.cancel,
            canAnswer,
            inspectTurn,
            openRunReview,
            checkTurn,
            restoreInput,
            reauthAndRetry,
            resendTurn,
            editAndResend,
            switchBranch,
            openAccountsSettings,
            openAgentsSettings,
            openSystemSettings,
            openAuthSwitcherForRetry,
            openModelPicker,
            openLibrary,
            ...(exec?.capabilities.compact ? { compactContext: () => onCompact() } : {}),
            ...(authBillingUrl ? { billingUrl: authBillingUrl } : {}),
            ...(exec?.name ? { executorName: exec.name } : {}),
            resetNativeSession,
            reconcileUnknown,
            forkFromTurn,
            forkSubtitleForTurn,
            copyContextUpToTurn,
            updateCarriedContext,
            revertExecutorSwitch,
            copy: (text) => {
              void writeClipboardText(text).then((ok) => {
                if (ok) api.overlays.toast(t("msg.copied"));
              });
            },
            copyRich: (markdown) => {
              void copyRichMarkdown(markdown).then((mode) => {
                if (mode) api.overlays.toast(t("msg.copied"));
              });
            },
            fillComposer: (text, opts) => {
              const cleaned = text.trim();
              if (!cleaned) return;
              api.ui.getState().set((s) => {
                const cur = s.drafts[target] ?? "";
                const next = opts?.append && cur.trim() ? `${cur}\n\n${cleaned}` : cleaned;
                return { drafts: { ...s.drafts, [target]: next } };
              });
              requestAnimationFrame(() =>
                scrollRef.current?.closest(".conv")?.querySelector<HTMLElement>(".composer-editor, textarea")?.focus(),
              );
            },
            sendComposer: (text) => {
              const cleaned = text.trim();
              if (!cleaned) return;
              if (!canRun || agentRef.current?.archived || ws?.archived) {
                api.ui.getState().set((s) => ({ drafts: { ...s.drafts, [target]: cleaned } }));
                requestAnimationFrame(() =>
                  scrollRef.current
                    ?.closest(".conv")
                    ?.querySelector<HTMLElement>(".composer-editor, textarea")
                    ?.focus(),
                );
                return;
              }
              const commandId = newId("cmd");
              const startedAt = Date.now();
              const baseTurnIndex = hostRunningRef.current ? -1 : (convRef.current?.turns.at(-1)?.index ?? 0);
              setHandoff({
                commandId,
                agentId,
                text: cleaned,
                mentions: [],
                startedAt,
                turnId: null,
                baseTurnIndex,
              });
              void runCommand(
                api.host,
                "agent.send",
                {
                  agentId,
                  text: cleaned,
                  mentions: [],
                  mode: "queue",
                },
                commandId,
              ).then((r) => {
                if (r.error) {
                  setHandoff((cur) => (cur?.commandId === commandId ? null : cur));
                  api.overlays.toast(r.error, { kind: "err" });
                  return;
                }
                const turnId = r.receipt?.result?.turnId ?? null;
                if (turnId) {
                  recordOptimisticTurnStart(turnId, startedAt);
                  setHandoff((cur) => (cur?.commandId === commandId ? { ...cur, turnId } : cur));
                }
              });
            },
            quoteMessage: (text) => {
              const quoted = text
                .trim()
                .split("\n")
                .map((line) => `> ${line}`)
                .join("\n");
              if (!quoted) return;
              api.ui.getState().set((s) => {
                const cur = s.drafts[target] ?? "";
                const next = cur.trim() ? `${cur}\n\n${quoted}\n\n` : `${quoted}\n\n`;
                return { drafts: { ...s.drafts, [target]: next } };
              });
              requestAnimationFrame(() =>
                scrollRef.current?.closest(".conv")?.querySelector<HTMLElement>(".composer-editor, textarea")?.focus(),
              );
            },
            onLink: (href) => {
              openWorkspaceFileLink(api, {
                href,
                activeWorkspaceId: wsId,
                activeWorkspacePath: agentIdentityWsPath,
                paneId,
              });
            },
            openAgent: (targetId) =>
              api.openTab(agentKey(targetId), {
                dest: linkedDestination(api),
                beside: { paneId },
              }),
            openGraph: (coordinationId) =>
              api.openTab(graphKey(coordinationId), {
                dest: linkedDestination(api),
                beside: { paneId },
              }),
            openWorkspace: (targetWsId) => {
              const targetAgent = api.host
                .getState()
                .agents.find((a) => a.workspaceId === targetWsId && !a.archived && !a.parentId);
              if (targetAgent)
                api.openTab(agentKey(targetAgent.id), {
                  dest: linkedDestination(api),
                  beside: { paneId },
                });
              else api.actions.newAgent(targetWsId);
            },
            compareWorktree: (baseWsId, targetWsId) => {
              api.openTab(wtDiffKey(baseWsId, targetWsId), {
                dest: linkedDestination(api),
                beside: { paneId },
              });
            },
            openWorktreeDelivery: (targetWsId) => {
              const targetWs = api.host.getState().workspaces.find((w) => w.id === targetWsId);
              if (targetWs) {
                void import("./WorktreeDeliveryDialogs.tsx").then((m) => m.openWorktreeMergeDialog(api, targetWs));
              }
            },
            answerChildPermission: async (childAgentId, requestId, optionId) => {
              const r = await answerRequest(
                api,
                {
                  agentId: childAgentId,
                  requestId,
                  answer: { kind: "permission", optionId },
                },
                optionId,
              );
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
            },
            answerChildQuestion: async (childAgentId, requestId, answers) => {
              const r = await answerRequest(
                api,
                {
                  agentId: childAgentId,
                  requestId,
                  answer: { kind: "question", answers },
                },
                t("question.title"),
              );
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
            },
            trustBootstrap: async (targetWsId, setupCommand, checksum) => {
              const r = await runCommand(api.host, "worktree.bootstrap.trust", {
                workspaceId: targetWsId,
                scope: "project",
                setupCommand,
                checksum,
                runNow: true,
              });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("wt.bootstrap.trustedToast"), { kind: "ok" });
            },
            approveGate: async (assignmentId) => {
              const r = await runCommand(api.host, "assignment.approve", { assignmentId });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.gateApproved"), { kind: "ok" });
            },
            launchGraph: async (coordinationId) => {
              const r = await runCommand(api.host, "assignment.launchGraph", { coordinationId });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.graphLaunched"), { kind: "ok" });
            },
            cancelAssignment: async (assignmentId, opts) => {
              const r = await runCommand(api.host, "assignment.cancel", {
                assignmentId,
                cascade: Boolean(opts?.cascade),
              });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.cancelledTask"), { kind: "ok" });
            },
            retryAssignment: async (assignmentId, opts) => {
              const r = await runCommand(api.host, "assignment.retry", {
                assignmentId,
                ...(opts?.executor ? { executor: opts.executor } : {}),
              });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.retried"), { kind: "ok" });
            },
            reconcileAssignment: async (assignmentId) => {
              const r = await runCommand(api.host, "assignment.reconcile", { assignmentId });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.taskReconciled"), { kind: "ok" });
            },
            replyCrossQuestion: async (questionId, reply) => {
              const r = await runCommand(api.host, "agent.reply", { questionId, reply });
              if (r.error) {
                api.overlays.toast(r.error, { kind: "err" });
                return false;
              }
              api.overlays.toast(t("orch.replied"), { kind: "ok" });
              return true;
            },
            reconcileWorktreeOp: async (operationId) => {
              const r = await runCommand(api.host, "worktree.reconcile", { operationId });
              if (r.error) api.overlays.toast(r.error, { kind: "err" });
              else api.overlays.toast(t("orch.reconciled"), { kind: "ok" });
            },
            revertCheckpoint,
          }
        : null,
    [
      agentId,
      agentIdentityWsPath,
      api,
      canAnswer,
      canQueueAnswer,
      canRun,
      canStop,
      checkTurn,
      copyContextUpToTurn,
      editAndResend,
      exec?.capabilities.cancel,
      exec?.capabilities.compact,
      exec?.name,
      forkFromTurn,
      forkSubtitleForTurn,
      inspectTurn,
      knownFiles,
      onCompact,
      openAccountsSettings,
      openAgentsSettings,
      openAuthSwitcherForRetry,
      openLibrary,
      openModelPicker,
      openSystemSettings,
      authBillingUrl,
      openRunReview,
      paneId,
      reauthAndRetry,
      reconcileUnknown,
      resendTurn,
      resetNativeSession,
      restoreInput,
      revertCheckpoint,
      revertExecutorSwitch,
      scrollRef,
      stop,
      switchBranch,
      t,
      target,
      threadAgent,
      updateCarriedContext,
      upgradeAndApprovePermission,
      upgradeApprovalTarget,
      ws?.archived,
      workspaceCandidates,
      wsId,
    ],
  );

  const agentArchived = agent?.archived ?? false;
  const restorableTurnId = useMemo(() => {
    if (!agentExists || agentArchived || ws?.archived || ws?.unavailable || !conv) return null;
    const lastTurn = conv.turns.at(-1);
    if (lastTurn?.status !== "failed") return null;
    return originalInput(conv.items, lastTurn.id) ? lastTurn.id : null;
  }, [agentArchived, agentExists, conv, ws?.archived, ws?.unavailable]);

  const pendingApprovalCount = useMemo(
    () => controls.filter((it) => it.kind === "permission_request" && it.status === "pending").length,
    [controls],
  );
  const hasPendingApproval = pendingApprovalCount > 0;
  const eligibleApprovalCount = useMemo(
    () =>
      controls.filter(
        (it) => it.kind === "permission_request" && it.status === "pending" && automaticApprovalOption(it.options),
      ).length,
    [controls],
  );
  const hasPendingNativeFork = Boolean(agent?.pendingNativeFork);
  const forkingTurnId = activeFork?.fromTurnId ?? null;
  const completedGoal =
    agent?.nativeGoal?.status === "complete" && agent.nativeGoal.nativeId === (agent.nativeRef?.nativeId ?? null)
      ? agent.nativeGoal
      : null;
  const meta: ThreadMeta = useMemo(
    () => ({
      unresolvedTurnId: unresolvedRun?.turnId ?? null,
      reconnecting,
      checkingTurn,
      restorableTurnId,
      recoveredAuthTurns,
      requestErrors: reqErr,
      pendingRequests: busyReq,
      pendingApprovalCount,
      hasPendingNativeFork,
      forkingTurnId,
      activeFindEntryId,
      findMatchEntryIds,
      checkpointsByTurn,
      turnBranches,
      nativeTasks,
      completedGoal,
    }),
    [
      activeFindEntryId,
      busyReq,
      checkingTurn,
      checkpointsByTurn,
      completedGoal,
      findMatchEntryIds,
      forkingTurnId,
      hasPendingNativeFork,
      nativeTasks,
      pendingApprovalCount,
      reconnecting,
      recoveredAuthTurns,
      reqErr,
      restorableTurnId,
      turnBranches,
      unresolvedRun?.turnId,
    ],
  );

  const [dismissedAutoResumeKey, setDismissedAutoResumeKey] = useState<string | null>(null);
  const [autoResumeBusy, setAutoResumeBusy] = useState(false);

  const userMessages = useMemo(() => controls.filter((it) => it.kind === "user_message"), [controls]);
  const historyPrompts = useMemo(
    () =>
      userMessages
        .map((it) => it.text)
        .filter((text) => text.trim())
        .reverse(),
    [userMessages],
  );

  // Stabilize all Composer props so high-rate assistant streaming tokens never re-render memo(Composer).
  const agentExecutor = agent?.executor ?? "";
  const agentModel = agent?.model ?? null;
  const agentEffort = agent?.effort ?? null;
  const agentPerm = agent?.permissionMode ?? "ask";
  const agentFast = agent?.fast;
  const realUserTurns = userMessages.length;
  const hasUnknownTurn = Boolean(
    unresolvedRun || agent?.state === "unknown" || conv?.turns.at(-1)?.status === "unknown",
  );
  const canSwitchCap = !isNativeSubagentEarly && (!capabilities || capabilities.includes("operate"));
  const canSwitchExecutor = Boolean(
    agent && canSwitchCap && !agent.archived && !ws?.archived && !running && !hasUnknownTurn,
  );
  const isPreSendSwitch = Boolean(
    agent &&
      agent.forkMode === "context_carry" &&
      !agent.nativeRef &&
      !agent.pendingNativeFork &&
      !agent.pendingExecutorSwitch &&
      realUserTurns === 0,
  );
  const fixedExecutorReason = running
    ? t("composer.exec.busyReason")
    : hasUnknownTurn
      ? t("composer.exec.unknownReason")
      : undefined;
  const { resumableExecutors, resumableSessionDeltas } = useMemo(() => {
    const list = agent?.nativeSessions;
    if (!list || list.length === 0) {
      return { resumableExecutors: undefined, resumableSessionDeltas: undefined };
    }
    const set = new Set<string>();
    const deltas = new Map<string, number>();
    const latestTurnIdx = (conv?.turns ?? []).reduce((max, turn) => (turn.index > max ? turn.index : max), 0);
    for (const s of list) {
      if (s.resumable !== false) {
        set.add(s.executor);
        if (latestTurnIdx > 0) {
          deltas.set(s.executor, Math.max(0, latestTurnIdx - (s.lastSyncedTurnIndex ?? 0)));
        }
      }
    }
    return {
      resumableExecutors: set.size > 0 ? set : undefined,
      resumableSessionDeltas: deltas.size > 0 ? deltas : undefined,
    };
  }, [agent?.nativeSessions, conv?.turns]);
  const revertExecutor = agent?.pendingExecutorSwitch?.fromExecutor ?? null;
  const hostStore = useHostStore();
  const library = useVisibleHostTree((s) => s.library);
  const librarySettings = useVisibleHostTree((s) => s.librarySettings);
  const [orchCatalogRequested, setOrchCatalogRequested] = useState(false);
  const [orchBusy, setOrchBusy] = useState(false);
  const [builtinsBusy, setBuiltinsBusy] = useState(false);
  const priorPermBeforeReadOnlyProfileRef = useRef<PermissionMode | null>(null);
  useEffect(() => {
    void agentId;
    priorPermBeforeReadOnlyProfileRef.current = null;
    setWorkerCursor(0);
    setApprovingGateId(null);
  }, [agentId]);
  const hasActiveOrch = Boolean(agent?.suite || agent?.profile);
  const loadOrchCatalogs = Boolean(!hidden && agent?.nativeSubagent == null && (orchCatalogRequested || hasActiveOrch));
  const listSuites = hostStore.client.listSuites;
  const suitesCatalog = useHostResource<SuitePackage[]>(
    hostStore,
    listSuites ? "library:suites" : null,
    (signal) =>
      listSuites ? listSuites.call(hostStore.client, signal) : Promise.reject(new Error("listSuites unavailable")),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(loadOrchCatalogs && listSuites) },
  );
  const listProfiles = hostStore.client.listProfiles;
  const profilesCatalog = useHostResource<ProfilePackage[]>(
    hostStore,
    listProfiles ? "library:profiles" : null,
    (signal) =>
      listProfiles
        ? listProfiles.call(hostStore.client, signal)
        : Promise.reject(new Error("listProfiles unavailable")),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(loadOrchCatalogs && listProfiles) },
  );
  const suiteChoices = useMemo(
    () => resolveSuiteChoices(suitesCatalog.data, library, profilesCatalog.data),
    [library, profilesCatalog.data, suitesCatalog.data],
  );
  const suiteChoicesRef = useRef(suiteChoices);
  suiteChoicesRef.current = suiteChoices;
  const profilesCatalogRef = useRef(profilesCatalog.data);
  profilesCatalogRef.current = profilesCatalog.data;
  const libraryRef = useRef(library);
  libraryRef.current = library;

  const observed =
    latestTurn?.executor === agentExecutor && (!hostRunning || liveTurnId === latestTurn?.id)
      ? latestTurn?.runtimeModel
      : undefined;
  const composerCurrent = useMemo(
    () => ({
      executor: agentExecutor,
      observed,
      model: agentModel,
      effort: agentEffort,
      perm: agentPerm,
      ...(agentFast !== undefined ? { fast: agentFast } : {}),
    }),
    [agentEffort, agentExecutor, agentFast, agentModel, agentPerm, observed],
  );

  const blocked = useMemo(
    () =>
      ws?.archived
        ? {
            text: t("conv.wsArchivedBlocked"),
            action: {
              label: t("conv.restoreWs"),
              run: () => void toggleWorkspaceArchive(api, ws),
            },
          }
        : agentArchived
          ? {
              text: t("conv.archivedBlocked"),
              action: {
                label: t("conv.restore"),
                run: () => {
                  const cur = agentRef.current;
                  if (cur) void toggleArchive(api, cur);
                },
              },
            }
          : ws?.unavailable
            ? {
                text: t("conv.wsUnavailable", { why: formatUserError(ws.unavailable, t) }),
                err: true,
                offlineQueueable: !live,
                action: !isRemoteWs
                  ? localCtrl.canStart
                    ? {
                        label: localCtrl.starting ? t("host.quickStarting") : t("host.quickStart"),
                        run: () => void localCtrl.startNow(),
                      }
                    : { label: t("host.openSettings"), run: () => api.openSettings("host") }
                  : {
                      label: t("common.retry"),
                      run: () => void api.host.directory?.recheck(undefined, { reason: "manual" }),
                    },
              }
            : !canRun
              ? { text: t("host.readOnly") }
              : null,
    [agentArchived, api, canRun, isRemoteWs, live, localCtrl.canStart, localCtrl.startNow, localCtrl.starting, t, ws],
  );

  const isNativeSubagent = Boolean(agent?.nativeSubagent);
  const parentLabel = parent
    ? t(isNativeSubagent ? "orch.subagent.spawnedBy" : "conv.delegatedBy", { title: parent.title })
    : undefined;
  const navSiblings = useMemo(() => {
    if (!agent) return [];
    if (isNativeSubagent) {
      if (!agent.parentId) return [];
      return allAgents
        .filter((a) => !a.archived && a.parentId === agent.parentId && Boolean(a.nativeSubagent))
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    }
    const hasParentGroup = Boolean(agent.parentId);
    const hasDelegatedGroup = Boolean(delegatedSiblingIds && delegatedSiblingIds.size >= 2);
    if (!hasParentGroup && !hasDelegatedGroup) return [];
    return allAgents
      .filter(
        (a) =>
          !a.archived &&
          !a.nativeSubagent &&
          ((hasParentGroup && a.parentId === agent.parentId) || Boolean(delegatedSiblingIds?.has(a.id))),
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }, [agent, allAgents, delegatedSiblingIds, isNativeSubagent]);
  const navSiblingIdx = navSiblings.length >= 2 ? navSiblings.findIndex((a) => a.id === agent?.id) : -1;
  const prevNavSibling = navSiblingIdx > 0 ? (navSiblings[navSiblingIdx - 1] ?? null) : null;
  const nextNavSibling =
    navSiblingIdx >= 0 && navSiblingIdx < navSiblings.length - 1 ? (navSiblings[navSiblingIdx + 1] ?? null) : null;
  const navigateToSibling = useCallback(
    (sibling: Agent | null, newTab: boolean) => {
      if (!sibling) return;
      if (newTab) {
        api.openTab(agentKey(sibling.id), { dest: linkedDestination(api) });
      } else {
        api.replaceKey(agentKey(agentId), agentKey(sibling.id));
      }
    },
    [agentId, api],
  );
  const submitManualContinue = useCallback(() => {
    if (continuingRef.current) return;
    continuingRef.current = true;
    triggerHaptic(api.platform, api.ui, "light");
    const commandId = newId("cmd");
    const text = t("composer.continueWorkPrompt");
    const startedAt = Date.now();
    const baseTurnIndex = convRef.current?.turns.at(-1)?.index ?? 0;
    setHandoff({
      commandId,
      agentId,
      text,
      mentions: [],
      startedAt,
      turnId: null,
      baseTurnIndex,
    });
    void runCommand(
      api.host,
      "agent.send",
      {
        agentId,
        text,
        mentions: [],
        mode: "queue",
      },
      commandId,
    )
      .then((r) => {
        if (r.error) {
          setHandoff((cur) => (cur?.commandId === commandId ? null : cur));
          api.overlays.toast(r.error, { kind: "err" });
          return;
        }
        const turnId = r.receipt?.result?.turnId ?? null;
        if (turnId) {
          recordOptimisticTurnStart(turnId, startedAt);
          setHandoff((cur) => (cur?.commandId === commandId ? { ...cur, turnId } : cur));
        }
      })
      .finally(() => {
        continuingRef.current = false;
      });
  }, [agentId, api.host, api.overlays, api.platform, api.ui, t]);

  const arState = agent?.autoResumeState ?? null;
  const arDismissKey = arState ? `${arState.rootTurnId}:${arState.status}:${arState.updatedAt}` : null;
  const showAutoResumeBar =
    !isNativeSubagent &&
    !agent?.archived &&
    !ws?.archived &&
    arState !== null &&
    (arState.status === "scheduled" ||
      arState.status === "reconciling" ||
      arState.status === "resuming" ||
      ((arState.status === "exhausted" || arState.status === "skipped") &&
        !running &&
        dismissedAutoResumeKey !== arDismissKey));

  const autoResumeBar = useMemo(() => {
    if (!showAutoResumeBar || !arState) return null;
    const canManualResume = !running && agent?.state === "interrupted" && canRun && !blocked;
    return {
      state: arState,
      busy: autoResumeBusy,
      onTriggerNow: () => {
        if (autoResumeBusy) return;
        setAutoResumeBusy(true);
        void runCommand(api.host, "autoResume.triggerNow", { agentId })
          .then((r) => {
            if (r.error) api.overlays.toast(r.error, { kind: "err" });
            else api.overlays.toast(t("autoResume.bar.triggeredToast"), { kind: "ok" });
          })
          .finally(() => setAutoResumeBusy(false));
      },
      onCancel: () => {
        if (autoResumeBusy) return;
        setAutoResumeBusy(true);
        void runCommand(api.host, "autoResume.cancel", { agentId })
          .then((r) => {
            if (r.error) api.overlays.toast(r.error, { kind: "err" });
            else api.overlays.toast(t("autoResume.bar.cancelledToast"), { kind: "info" });
          })
          .finally(() => setAutoResumeBusy(false));
      },
      ...(canManualResume ? { onManualContinue: submitManualContinue } : {}),
      onDismiss: () => setDismissedAutoResumeKey(arDismissKey),
    };
  }, [
    agent?.state,
    agentId,
    api.host,
    api.overlays,
    arDismissKey,
    arState,
    autoResumeBusy,
    blocked,
    canRun,
    running,
    showAutoResumeBar,
    submitManualContinue,
    t,
  ]);

  const onQueueOptimisticSendStart = useCallback(
    (launch: QueueOptimisticLaunch) => {
      const baseTurnIndex = convRef.current?.turns.at(-1)?.index ?? null;
      setQueueLaunches((prev) => [...prev, { ...launch, turnId: null, baseTurnIndex }]);
      pinToLatest();
    },
    [pinToLatest],
  );

  const onQueueOptimisticSendAccepted = useCallback((commandId: string, turnId: string | null) => {
    if (!turnId) return;
    setQueueLaunches((prev) => prev.map((entry) => (entry.commandId === commandId ? { ...entry, turnId } : entry)));
  }, []);

  const onQueueOptimisticSendFailed = useCallback((commandId: string) => {
    setQueueLaunches((prev) => prev.filter((entry) => entry.commandId !== commandId));
  }, []);

  const followUpsNode = useMemo(() => {
    if (!agentIdentityId) return null;
    const readOnly = agentArchived || !!ws?.archived || !canRun;
    const canContinue = !ws?.unavailable && exec?.readiness.status === "ready";
    const canSteer = Boolean(exec?.capabilities.steer);
    const canStop = Boolean(exec?.capabilities.cancel);
    return (
      <FollowUpQueue
        key={agentIdentityId}
        agentId={agentIdentityId}
        workspaceId={wsId}
        items={followUps}
        optimisticItem={optimisticFollowUp}
        running={running || Boolean(agent?.compacting)}
        readOnly={readOnly}
        canContinue={canContinue}
        canSteer={canSteer}
        canStop={canStop}
        draftTarget={target}
        onOptimisticSendStart={onQueueOptimisticSendStart}
        onOptimisticSendAccepted={onQueueOptimisticSendAccepted}
        onOptimisticSendFailed={onQueueOptimisticSendFailed}
      />
    );
  }, [
    agent?.compacting,
    agentArchived,
    agentIdentityId,
    canRun,
    exec?.capabilities.cancel,
    exec?.capabilities.steer,
    exec?.readiness.status,
    followUps,
    onQueueOptimisticSendAccepted,
    onQueueOptimisticSendFailed,
    onQueueOptimisticSendStart,
    optimisticFollowUp,
    running,
    target,
    ws?.archived,
    ws?.unavailable,
    wsId,
  ]);

  const onReview = useCallback(
    async (reviewTarget: ReviewTarget) => {
      const r = await runCommand(api.host, "agent.review", { agentId, target: reviewTarget });
      if (r.error) return r.error;
      pinToLatest();
      return null;
    },
    [agentId, api.host, pinToLatest],
  );

  const onFork = useCallback(
    async (title?: string) => {
      const cur = agentRef.current;
      if (!cur) return null;
      const res = await forkAgentWithFeedback(api, cur, {
        ...(title ? { title } : {}),
        isHead: true,
        beside: { paneId },
        toastError: false,
      });
      return res.error;
    },
    [api, paneId],
  );

  const onResetSession = useCallback(async () => {
    const r = await runCommand(api.host, "agent.resetNativeSession", { agentId });
    if (r.error) return r.error;
    api.overlays.toast(t("flow.resetSession"), { kind: "ok" });
    return null;
  }, [agentId, api, t]);

  const onRename = useCallback(
    async (title: string) => {
      const r = await runCommand(api.host, "agent.rename", { agentId, title });
      return r.error;
    },
    [agentId, api.host],
  );

  const onConvContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const cur = agentRef.current;
      if (!cur) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      // A hold may dispatch contextmenu before the browser marks the selected word.
      if (isTouchContextMenu(e.nativeEvent) && targetEl?.closest("[data-msg-role]")) return;
      if (globalThis.getSelection?.()?.toString()) return;
      if (targetEl?.closest("input, textarea, [contenteditable='true'], a[href], .composer")) return;

      e.preventDefault();
      const anchor = e.currentTarget;
      const point = { x: e.clientX, y: e.clientY };
      const shortcuts = api.ui.getState().prefs.shortcuts;
      const msgEl = targetEl?.closest<HTMLElement>("[data-msg-turn-id]");
      const msgTurnId = msgEl?.dataset.msgTurnId ?? null;
      const msgEntryId = msgEl?.dataset.msgEntryId ?? null;
      const msgItem = msgEntryId
        ? api.host.getState().conversations[agentId]?.items.find((item) => item.id === msgEntryId)
        : undefined;
      const msgText =
        msgItem && (msgItem.kind === "user_message" || msgItem.kind === "agent_message")
          ? msgItem.text
          : (msgEl?.textContent?.trim() ?? "");

      const buildQuickCommandItems = (): MenuItem[] => {
        const qc: MenuItem[] = [];
        if (exec?.capabilities.compact) {
          qc.push({
            label: "/compact",
            sub: t("composer.slash.compact.desc"),
            icon: "sparkles",
            run: () => void onCompact(),
          });
        }
        if (exec?.capabilities.review) {
          qc.push({
            label: "/review",
            sub: t("composer.slash.review.desc"),
            icon: "checks",
            disabled: running ? t("composer.trigger.waitIdle") : false,
            run: () => void onReview({ type: "uncommittedChanges" }),
          });
        }
        if (exec?.capabilities.resume) {
          qc.push({
            label: "/clear",
            sub: t("composer.slash.clear.desc"),
            icon: "reset",
            disabled: running ? t("composer.trigger.waitIdle") : false,
            run: () => {
              void api.overlays
                .confirm({
                  title: t("composer.slash.clearConfirmTitle"),
                  body: t("composer.slash.clearConfirmBody"),
                  ok: t("composer.slash.clearConfirmOk"),
                  danger: true,
                })
                .then((ok) => {
                  if (ok) void onResetSession();
                });
            },
          });
        }
        if (qc.length > 0) qc.push({ sep: true });
        qc.push({
          label: t("agent.rename"),
          icon: "edit",
          run: () => {
            formDialog(api.overlays, {
              title: t("agent.renameTitle"),
              ok: t("common.save"),
              fields: [{ id: "name", label: t("common.name"), value: cur.title }],
              submit: async (v) => {
                const next = (v.name ?? "").trim();
                if (!next) return { field: "name", message: t("common.nameRequired") };
                const err = await onRename(next);
                return err ? { field: "name", message: err } : null;
              },
            });
          },
        });
        return qc;
      };

      const isSub = Boolean(cur.nativeSubagent);
      const hostState = api.host.getState();
      const archiveWhy = archiveBlockReason(t, cur, hostState);
      const archiveWillStop = !cur.archived && agentArchiveHasActiveWork(cur, hostState);

      const splitEntry =
        (canSplitRight || canSplitDown) && panes(api.group().root).length < maxPanes
          ? foldSubmenu(t("shell.menu.split"), "splitR", [
              ...(canSplitRight
                ? [
                    {
                      label: t("shell.splitRight"),
                      icon: "splitR" as const,
                      kbd: primaryChord("split-right", shortcuts),
                      run: () => api.splitPane("right", paneId),
                    },
                  ]
                : []),
              ...(canSplitDown
                ? [
                    {
                      label: t("shell.splitDown"),
                      icon: "splitD" as const,
                      kbd: primaryChord("split-down", shortcuts),
                      run: () => api.splitPane("down", paneId),
                    },
                  ]
                : []),
            ])
          : [];

      const findItem: MenuItem = {
        label: t("chat.find"),
        icon: "search",
        kbd: primaryChord("conversation-find", shortcuts),
        run: () => openFind(),
      };

      const buildConversationItems = (includeFind: boolean, inSubmenu = false): MenuItem[] => [
        ...(includeFind ? [findItem] : []),
        ...(!inSubmenu ? [...agentCopyItems(api, cur), { sep: true as const }] : []),
        ...(isSub && cur.parentId
          ? (() => {
              const parentId = cur.parentId;
              return [
                {
                  label: t("orch.subagent.openParent"),
                  icon: "tree" as const,
                  run: () =>
                    api.openTab(agentKey(parentId), {
                      dest: linkedDestination(api),
                      beside: { paneId },
                    }),
                },
              ];
            })()
          : []),
        ...(!isSub && !inSubmenu
          ? [
              {
                label: t("agent.quickCommands"),
                icon: "bolt" as const,
                submenu: () => buildQuickCommandItems(),
              },
              ...(canSwitchConvAuth
                ? [
                    {
                      label: t("newAgent.authOverride"),
                      icon: "key" as const,
                      r: convAuth.menuSummary,
                      submenu: () =>
                        buildAgentAuthMenuItems(api, cur, convAuth, { onOpenAccounts: openAccountsSettings }),
                    },
                  ]
                : []),
            ]
          : []),
        {
          label: isSub ? t("orch.subagent.continueNew") : t("agent.fork"),
          icon: "fork",
          sub: forkStrategyLabel(t, exec, cur, { isHead: true }),
          run: () => {
            void onFork().then((err) => {
              if (err) api.overlays.toast(err, { kind: "err" });
            });
          },
        },
        {
          label: t("agent.handOffToAgent"),
          icon: "agent",
          run: () => void handOffAgentContext(api, cur, { paneId }),
        },
        { sep: true },
        ...(inSubmenu
          ? agentContextAndExportMenuItems(api, cur, { paneId }).filter((it) => !it.submenu)
          : agentContextAndExportMenuItems(api, cur, { paneId })),
        ...(!inSubmenu && splitEntry.length ? [{ sep: true as const }, ...splitEntry] : []),
        { sep: true },
        {
          label: cur.archived ? t("agent.restore") : t("agent.archive"),
          icon: cur.archived ? "reset" : "archive",
          ...(archiveWillStop ? { sub: t("agent.archiveSubActive") } : {}),
          kbd: cur.archived ? undefined : primaryChord("archive-agent", shortcuts),
          disabled: archiveWhy,
          run: () => void toggleArchive(api, cur),
        },
        {
          label: t("shell.closeTabCurrent"),
          icon: "x",
          danger: true,
          kbd: primaryChord("close-tab", shortcuts),
          run: () => api.closeTab(agentKey(cur.id), paneId),
        },
      ];

      // Scenario-scoped menu: right-clicking a message keeps message actions front-and-center and tucks
      // conversation-level actions into a single drill-in submenu; blank canvas shows conversation actions directly.
      const items: MenuItem[] = [];
      if (msgTurnId) {
        if (msgText) {
          const turnIdx = (() => {
            const convTurns = api.host.getState().conversations[agentId]?.turns ?? [];
            const i = convTurns.findIndex((x) => x.id === msgTurnId);
            return i >= 0 ? i + 1 : undefined;
          })();
          const msgRole: "user" | "assistant" = msgEl?.dataset.msgRole === "user" ? "user" : "assistant";
          items.push(
            {
              label: t("msg.copyMessage"),
              icon: "copy",
              run: () => {
                void writeClipboardText(msgText).then((ok) => {
                  if (ok) api.overlays.toast(t("msg.copied"));
                });
              },
            },
            {
              label: t("msg.quoteReply"),
              icon: "quote",
              disabled: cur.archived,
              run: () => {
                const trimmed = msgText.trim();
                if (!trimmed) return;
                const excerpt = trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}…` : trimmed;
                const target = agentKey(cur.id);
                const mat = buildQuoteSnippetMaterial({
                  surface: "conversation",
                  quote: {
                    text: excerpt,
                    turnId: msgTurnId,
                    turnIndex: turnIdx,
                    role: msgRole === "user" ? "user" : "assistant",
                    messageId: msgEntryId,
                  },
                  agentId: cur.id,
                  agentTitle: cur.title,
                  fallbackName: turnIdx ? t("sel.snippet.quoteSource", { turn: turnIdx }) : cur.title,
                });
                attachQuoteToTarget(api, target, mat);
                api.overlays.toast(t("sel.quoteAddedToast"), { kind: "ok", ms: 1800 });
                focusComposerForTarget(api, target);
              },
            },
          );
          if (isCloudShareSignedIn()) {
            items.push({
              label: t("cloudSync.quickShareMessage"),
              icon: "lock",
              run: () => {
                void createQuickEncryptedShare({
                  distribution: api.platform.distribution,
                  kind: "turn",
                  title: cur.title || t("cloudSync.shareDefaultTitle"),
                  content: msgText,
                  ...(ws?.name ? { subtitle: ws.name } : {}),
                }).then(async (res) => {
                  if (res.ok) {
                    await writeClipboardText(res.shareUrl);
                    api.overlays.toast(t("cloudSync.shareCopied"), { kind: "ok" });
                  } else {
                    api.overlays.toast(res.error, { kind: "err" });
                  }
                });
              },
            });
          }
          if (msgEl?.dataset.msgRole === "user" && hasRichUserMarkdown(msgText)) {
            const isRaw = msgEl.dataset.userRaw === "true";
            items.push({
              label: t(isRaw ? "msg.viewRendered" : "msg.viewRaw"),
              icon: isRaw ? "read" : "code",
              run: () => {
                msgEl.dispatchEvent(new CustomEvent("ramulus:toggle-user-raw"));
              },
            });
          }
        }
        items.push(
          {
            label: t("msg.forkHere"),
            icon: "fork",
            sub: forkSubtitleForTurn(msgTurnId),
            run: () => void forkFromTurn(msgTurnId),
          },
          {
            label: t("agent.copyContextUpToHere"),
            icon: "copyContext",
            run: () => void copyContextUpToTurn(msgTurnId),
          },
          { sep: true },
          ...agentCopyItems(api, cur),
          { sep: true },
          findItem,
          {
            label: t("chat.menu.conversationActions"),
            icon: "more",
            submenu: () => buildConversationItems(false, true),
          },
        );
      } else {
        items.push(...buildConversationItems(true, false));
      }

      api.overlays.menu(anchor, items, { point });
    },
    [
      agentId,
      api,
      canSplitDown,
      canSplitRight,
      canSwitchConvAuth,
      convAuth,
      copyContextUpToTurn,
      exec,
      forkFromTurn,
      forkSubtitleForTurn,
      maxPanes,
      onCompact,
      onFork,
      onRename,
      onResetSession,
      onReview,
      openAccountsSettings,
      openFind,
      paneId,
      running,
      t,
      ws?.name,
    ],
  );

  const prepareSend = useCallback(
    (r: SendRequest, commandId: string) => {
      const current = convRef.current;
      const viewingHistory = current?.hasNewer;
      if (viewingHistory && liveRef.current) void handleReturnToLatest();
      lastInFlightRef.current = {
        commandId,
        // A history window cannot predict the next turn index. The command receipt binds the local echo.
        baseTurnIndex: hostRunningRef.current ? -1 : viewingHistory ? null : (current?.turns.at(-1)?.index ?? 0),
      };
      return {
        type: "agent.send",
        commandId,
        agentId,
        text: r.text,
        mentions: r.mentions,
        ...(r.attachments?.length ? { attachments: r.attachments } : {}),
        mode: r.how,
      } as const;
    },
    [agentId, handleReturnToLatest],
  );

  const onSent = useCallback(
    (receipt: Receipt) => {
      const sub = api.ui.getState().submissions[target];
      const cmd = sub?.command;
      const origin = lastInFlightRef.current;
      const turnId = receipt.result?.turnId ?? null;
      if (cmd?.type === "agent.send" && (turnId || receipt.result?.runId)) {
        setHandoff({
          commandId: cmd.commandId,
          agentId,
          text: cmd.text,
          mentions: cmd.mentions,
          ...(cmd.attachments?.length ? { attachments: cmd.attachments } : {}),
          startedAt: sub?.sentAt ?? Date.now(),
          turnId,
          baseTurnIndex:
            origin?.commandId === cmd.commandId
              ? origin.baseTurnIndex === -1
                ? 0
                : origin.baseTurnIndex
              : (convRef.current?.turns.at(-1)?.index ?? 0),
        });
      } else if (cmd?.type !== "agent.send" || (origin?.baseTurnIndex === -1 && cmd.mode === "queue")) {
        pinToLatest();
      }
      return undefined;
    },
    [agentId, api, pinToLatest, target],
  );

  const onConfigure = useCallback(
    async (c: {
      executor?: string;
      model: string | null;
      effort: string | null;
      perm: PermissionMode;
      fast?: boolean;
    }) => {
      if (agentRef.current && c.perm !== agentRef.current.permissionMode) {
        priorPermBeforeReadOnlyProfileRef.current = null;
      }
      return configureOutcomeFromCommand(
        await runCommand(api.host, "agent.configure", {
          agentId,
          ...(c.executor ? { executor: c.executor } : {}),
          model: c.model,
          effort: c.effort,
          permissionMode: c.perm,
          ...(c.fast !== undefined ? { fast: c.fast } : {}),
        }),
      );
    },
    [agentId, api.host],
  );

  const onOrchChange = useCallback(
    async (next: DraftOrchSelection): Promise<string | null> => {
      const cur = agentRef.current;
      if (!cur) return null;
      const curSuites = suiteChoicesRef.current;
      const curProfilesData = profilesCatalogRef.current;
      const curLibrary = libraryRef.current;
      const nextSuiteObj = next.suite ? (curSuites.find((s) => s.name === next.suite) ?? null) : null;
      const nextProfiles = resolveProfileChoices({
        activeSuite: nextSuiteObj,
        catalog: curProfilesData,
        library: curLibrary,
      });
      const nextResolved = resolveDraftOrchState({
        selection: next,
        suites: curSuites,
        profiles: nextProfiles,
      });
      const nextIsReadOnly = nextResolved.effectiveProfile?.access === "read-only";
      const curExec = execRef.current;
      const canReadOnly = !curExec || permissionModeAvailable(curExec.capabilities, "read-only");
      const prevPriorPerm = priorPermBeforeReadOnlyProfileRef.current;
      let nextPerm: PermissionMode = cur.permissionMode;
      if (nextIsReadOnly && canReadOnly) {
        if (cur.permissionMode !== "read-only") {
          priorPermBeforeReadOnlyProfileRef.current = cur.permissionMode;
          nextPerm = "read-only";
        }
      } else if (prevPriorPerm && cur.permissionMode === "read-only") {
        nextPerm = prevPriorPerm;
        priorPermBeforeReadOnlyProfileRef.current = null;
      }
      setOrchBusy(true);
      try {
        const res = await runCommand(api.host, "agent.configure", {
          agentId,
          model: cur.model,
          effort: cur.effort,
          permissionMode: nextPerm,
          ...(cur.fast !== undefined ? { fast: cur.fast } : {}),
          suite: next.suite,
          profile: next.profile,
          ...(next.graphLaunchMode ? { graphLaunchMode: next.graphLaunchMode } : {}),
        });
        const outcome = configureOutcomeFromCommand(res);
        if (outcome.error) {
          priorPermBeforeReadOnlyProfileRef.current = prevPriorPerm;
          api.overlays.toast(outcome.error, { kind: "err" });
          return outcome.error;
        }
        const deferred = outcome.orchestrationEffect === "deferred_to_next_turn";
        if (next.suite === null && next.profile === null && (next.graphLaunchMode ?? "direct") === "direct") {
          api.overlays.toast(t(deferred ? "conv.orch.resetDefaultNextTurn" : "conv.orch.resetDefault"), {
            kind: deferred ? "info" : "ok",
          });
        } else {
          const label = formatOrchSelectionLabel(t, next);
          api.overlays.toast(t(deferred ? "conv.orch.appliedNextTurn" : "conv.orch.applied", { label }), {
            kind: deferred ? "info" : "ok",
          });
        }
        return null;
      } finally {
        setOrchBusy(false);
      }
    },
    [agentId, api.host, api.overlays, t],
  );

  const onBuiltinSkillsChange = useCallback(
    async (next: BuiltinSkillsPolicy | null): Promise<string | null> => {
      const cur = agentRef.current;
      if (!cur) return null;
      setBuiltinsBusy(true);
      try {
        const res = await runCommand(api.host, "agent.configure", {
          agentId,
          model: cur.model,
          effort: cur.effort,
          permissionMode: cur.permissionMode,
          ...(cur.fast !== undefined ? { fast: cur.fast } : {}),
          builtinSkills: next,
        });
        const outcome = configureOutcomeFromCommand(res);
        if (outcome.error) {
          api.overlays.toast(outcome.error, { kind: "err" });
          return outcome.error;
        }
        const deferred = outcome.builtinSkillsEffect === "deferred_to_next_turn";
        api.overlays.toast(t(deferred ? "draft.builtins.deferredToast" : "draft.builtins.appliedToast"), {
          kind: deferred ? "info" : "ok",
        });
        return null;
      } finally {
        setBuiltinsBusy(false);
      }
    },
    [agentId, api.host, api.overlays, t],
  );

  const agentSuite = agent?.suite ?? null;
  const agentProfile = agent?.profile ?? null;
  const agentBuiltinSkillsKey = agent?.builtinSkills ? JSON.stringify(agent.builtinSkills) : "";
  const globalBuiltinSkillsKey = librarySettings?.builtinSkills ? JSON.stringify(librarySettings.builtinSkills) : "";
  // biome-ignore lint/correctness/useExhaustiveDependencies: stable JSON keys avoid re-creating memoized Composer props on unrelated agent deltas
  const agentBuiltinSkills = useMemo(() => normalizeBuiltinSkillsPolicy(agent?.builtinSkills), [agentBuiltinSkillsKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: stable JSON keys avoid re-creating memoized Composer props on unrelated store deltas
  const globalBuiltinSkills = useMemo(
    () => normalizeBuiltinSkillsPolicy(librarySettings?.builtinSkills),
    [globalBuiltinSkillsKey],
  );
  const canOperateConv = Boolean(
    !agentArchived && (!wsSource?.capabilities || wsSource.capabilities.includes("operate")),
  );
  const composerBuiltinSkills = useMemo(
    () => ({
      policy: agentBuiltinSkills,
      globalDefault: globalBuiltinSkills,
      disabled: !canOperateConv,
      busy: builtinsBusy,
      onChange: (next: BuiltinSkillsPolicy) => onBuiltinSkillsChange(next),
      onResetToGlobal: () => onBuiltinSkillsChange(null),
    }),
    [agentBuiltinSkills, builtinsBusy, canOperateConv, globalBuiltinSkills, onBuiltinSkillsChange],
  );
  const agentGraphLaunchMode = agent?.graphLaunchMode;
  const composerOrch = useMemo(
    () => ({
      suite: agentSuite,
      profile: agentProfile,
      graphLaunchMode: agentGraphLaunchMode,
      suitesCatalog: suitesCatalog.data,
      suitesLoading: suitesCatalog.loading,
      profilesCatalog: profilesCatalog.data,
      profilesLoading: profilesCatalog.loading,
      library,
      disabled: !canOperateConv,
      busy: orchBusy,
      onOpenStudio: () => setOrchCatalogRequested(true),
      onChange: onOrchChange,
    }),
    [
      agentGraphLaunchMode,
      agentProfile,
      agentSuite,
      canOperateConv,
      library,
      onOrchChange,
      orchBusy,
      profilesCatalog.data,
      profilesCatalog.loading,
      suitesCatalog.data,
      suitesCatalog.loading,
    ],
  );

  const onSwitchExecutor = useCallback(
    async (c: {
      executor: string;
      model?: string | null | undefined;
      effort?: string | null | undefined;
      perm: PermissionMode;
      fast?: boolean;
    }) => {
      const curAgent = agentRef.current;
      const hadAuthOverride = Boolean(
        curAgent?.authBindingOverride && unscopeIdentifier(curAgent.executor) !== unscopeIdentifier(c.executor),
      );
      const isReverting = Boolean(
        curAgent?.pendingExecutorSwitch && curAgent.pendingExecutorSwitch.fromExecutor === c.executor,
      );
      const r = await runCommand(
        api.host,
        "agent.switchExecutor",
        isReverting
          ? { agentId, revert: true }
          : {
              agentId,
              executor: c.executor,
              ...(c.model !== undefined ? { model: c.model } : {}),
              ...(c.effort !== undefined ? { effort: c.effort } : {}),
              permissionMode: c.perm,
              ...(c.fast !== undefined ? { fast: c.fast } : {}),
            },
      );
      if (!r.error) {
        if (convRef.current?.hasNewer) {
          void handleReturnToLatest();
        } else {
          pinToLatest();
        }
        const targetExecName =
          api.host.getState().executors.find((e) => e.id === c.executor)?.name ?? unscopeIdentifier(c.executor);
        const toastMsg = isReverting
          ? t("composer.exec.revertedToast", { name: targetExecName })
          : hadAuthOverride
            ? t("composer.exec.switchedClearedAuthToast", { name: targetExecName })
            : t("composer.exec.switchedToast", { name: targetExecName });
        api.overlays.toast(toastMsg, { kind: "ok", ms: 3200 });
      }
      return configureOutcomeFromCommand(r);
    },
    [agentId, api.host, api.overlays, handleReturnToLatest, pinToLatest, t],
  );

  const onAnswer = useCallback(
    async (item: ItemOf<"question">, answers: Record<string, string[]> | null) => {
      if (item.mode === "message" && answers === null) {
        // Keep only this message eligible for rollback while the skip is in flight.
        setSelectedMessageId(item.id);
        api.ui.getState().set((s) => ({ open: { ...s.open, [quietQuestionsKey(item)]: true } }));
      }
      const result = await answerRequest(
        api,
        {
          agentId,
          requestId: item.requestId,
          answer: { kind: "question", answers },
        },
        api.t("question.title"),
      );
      // The request may have been answered elsewhere. Leave history to the Host.
      const closed = result.receipt?.error?.code === "request_closed";
      if (item.mode === "message" && (closed || !result.error)) {
        setSelectedMessageId((id) => (id === item.id ? null : id));
      }
      if (closed) return null;
      // An unconfirmed delivery closes its dock, so the error must survive unmount.
      if (result.error && (result.transportUnknown || result.receipt?.error?.code === "outcome_unknown")) {
        api.overlays.toast(result.error, { kind: "err" });
      }
      return result.error;
    },
    [agentId, api],
  );

  const historyNotice = convReady
    ? null
    : conv?.status === "error"
      ? t("conv.loadFailed", { message: formatUserError(conv.error, t) })
      : connection === "unauthorized"
        ? t("conv.loadFailed", { message: t("conn.unauthorized") })
        : showReconnect
          ? t("conv.waitingForHistory")
          : null;
  const historyRecovery =
    historyNotice && !jumpRead ? (
      <div
        className={`notice conv-history-recovery${showReconnect && conv?.status !== "error" ? "" : " err"}`}
        role="status"
      >
        <Icon name="info" cls="sm" />
        <div>{historyNotice}</div>
        <div className="acts">
          <button
            type="button"
            className="btn xs"
            disabled={retryingConv}
            aria-busy={retryingConv || undefined}
            onClick={() => void retryConversation()}
          >
            {t("common.retry")}
          </button>
        </div>
      </div>
    ) : null;

  const resolveSelectionTurnIndex = useCallback(
    (turnId: string): number | null => {
      const turnList = api.host.getState().conversations[agentId]?.turns;
      if (!turnList) return null;
      const found = turnList.find((turn) => turn.id === turnId);
      if (found) return found.index;
      return null;
    },
    [agentId, api.host],
  );

  const resolveSelectionForkBadge = useCallback(
    (quote: ThreadSelectionQuote): string | null => {
      const cur = agentRef.current;
      if (!cur) return null;
      const turnList = api.host.getState().conversations[agentId]?.turns;
      const latestTurnId = turnList?.at(-1)?.id ?? null;
      const isHead = !quote.turnId || quote.turnId === latestTurnId;
      const native = willUseNativeFork(execRef.current, cur, { isHead });
      return native ? t("sel.forkNativeBadge") : t("sel.forkCarryBadge");
    },
    [agentId, api.host, t],
  );

  const handleSelectionAddToChat = useCallback(
    (quote: ThreadSelectionQuote, note?: string) => {
      const cur = agentRef.current;
      if (!cur || cur.archived) return;
      const mat = buildQuoteSnippetMaterial({
        surface: "conversation",
        quote,
        note,
        agentId: cur.id,
        agentTitle: cur.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : cur.title,
      });
      const res = attachQuoteToTarget(api, target, mat);
      const loc =
        quote.turnIndex != null && quote.turnIndex > 0
          ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
          : cur.title;
      api.overlays.toast(
        res.updatedNote
          ? t("sel.annotateUpdatedToast", { loc })
          : note?.trim()
            ? t("sel.annotateAddedChatToast")
            : t("sel.quoteAddedToast"),
        { kind: "ok", ms: 2200 },
      );
    },
    [api, t, target],
  );

  const handleSelectionAskInFork = useCallback(
    async (quote: ThreadSelectionQuote, question: string) => {
      const cur = agentRef.current;
      if (!cur || cur.archived || cur.nativeSubagent) return;
      const turnList = api.host.getState().conversations[agentId]?.turns;
      const latestTurnId = turnList?.at(-1)?.id ?? null;
      const isHead = !quote.turnId || quote.turnId === latestTurnId;
      const forkRes = await forkAgentWithFeedback(api, cur, {
        ...(quote.turnId ? { fromTurnId: quote.turnId } : {}),
        ...(quote.turnIndex != null ? { fromTurnIndex: quote.turnIndex } : {}),
        isHead,
        beside: { paneId },
        toastError: true,
      });
      if (!forkRes.agentId) return;

      const newAgentId = forkRes.agentId;
      const newTargetKey = agentKey(newAgentId);
      const quoteMat = buildQuoteSnippetMaterial({
        surface: "conversation",
        quote,
        agentId: cur.id,
        agentTitle: cur.title,
        fallbackName:
          quote.turnIndex != null && quote.turnIndex > 0
            ? t("sel.snippet.quoteSource", { turn: quote.turnIndex })
            : cur.title,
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
        // Fallback: preserve the user's question + quote chip in the new fork's Composer.
        api.ui.getState().set((s) => ({
          drafts: { ...s.drafts, [newTargetKey]: trimmedQ },
        }));
      }
      attachQuoteToTarget(api, newTargetKey, quoteMat);
      focusComposerForTarget(api, newTargetKey);
      api.overlays.toast(t("sel.askInForkOpenedToast"), { kind: "ok", ms: 2400 });
    },
    [agentId, api, paneId, t],
  );

  if (!hasSnapshot) return <ThreadPanePending recovery={historyRecovery} />;

  if (!agent && firstPrompt)
    return (
      <div className="conv">
        <OpeningPrompt prompt={firstPrompt} workspaceId={firstPrompt.workspaceId} sending />
      </div>
    );

  if (!agent)
    return (
      <EmptyState
        surface="stage"
        scene="error"
        tone="attention"
        title={t("conv.missing")}
        body={t("conv.missingBody")}
      />
    );

  const needsAttentionJump = hasPendingApproval || queuedQuestions.some((question) => !question.replyPending);
  // The composer also treats pending input and optimistic sends as busy.
  // Only show continuous execution cues for confirmed, connected work.
  const executing = !hidden && live && agent.state === "running" && !needsAttentionJump;
  const jumpVisible = showJump && convReady && entries.length > 0 && !conv?.hasNewer;
  const showThreadHost = !mobile && isSplitMultiHost && Boolean(wsSource);
  const readNoticeClass = findOpen ? "conv-findbar-status" : "thread-cache-banner";
  const readNotice = jumpRead ? (
    <div className={readNoticeClass} role="status" aria-label={jumpRead.error ? undefined : t("conv.loading")}>
      {jumpRead.error ? (
        <>
          <Icon name="info" cls="xs" />
          <span className="grow">{t("thread.loadTurnFailed", { message: jumpRead.error })}</span>
          <button
            type="button"
            className="btn xs ghost"
            disabled={!live}
            onClick={() => readAround(jumpRead.turn, true)}
          >
            {t("common.retry")}
          </button>
        </>
      ) : (
        <span className="spin" aria-hidden="true" />
      )}
    </div>
  ) : conv?.status === "ready" && conv.error && !latestError ? (
    <div className={readNoticeClass} role="status">
      <Icon name="info" cls="xs" />
      <span className="grow">{t("conv.refreshFailed", { message: formatUserError(conv.error, t) })}</span>
      <button type="button" className="btn xs ghost" disabled={retryingConv} onClick={() => void retryConversation()}>
        {t("common.retry")}
      </button>
    </div>
  ) : null;

  const onWorktreeTransfer = ws?.git && !ws.unavailable ? openWorktreeTransfer : undefined;

  return (
    /* biome-ignore lint/a11y/noStaticElementInteractions: delegates Cmd/Ctrl+ArrowUp/Down turn jumping, Cmd/Ctrl+F find, and 5-group conversation context menu */
    <div className="conv" data-executing={executing} onKeyDown={onThreadKeyDown} onContextMenu={onConvContextMenu}>
      <div
        className="scroll-stage"
        data-shell-swipe="reading"
        ref={stageRef}
        data-scroll-top="false"
        data-scroll-bottom="false"
      >
        {retryingConv ? <div className="swr-bar conv-swr-bar" aria-hidden="true" /> : null}
        {findOpen ? (
          <search className="conv-findbar" aria-label={t("chat.find")}>
            <div className="conv-findbar-row">
              <Icon name="search" cls="sm" />
              <input
                ref={findInputRef}
                className="conv-findbar-input"
                type="text"
                value={findQuery}
                placeholder={t("chat.findPlaceholder")}
                aria-label={t("chat.find")}
                onChange={(ev) => {
                  const value = ev.currentTarget.value;
                  if (value.trim() !== trimmedFindQuery) {
                    cancelWindowJump();
                    setFindIdx(0);
                  }
                  setFindQuery(value);
                }}
                onKeyDown={(ev) => {
                  if (ev.nativeEvent.isComposing || ev.keyCode === 229) return;
                  if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    closeFind();
                  } else if (ev.key === "Enter") {
                    ev.preventDefault();
                    stepFind(ev.shiftKey ? -1 : 1);
                  }
                }}
              />
              {trimmedFindQuery ? (
                <span className="conv-findbar-count num" aria-live="polite">
                  {findSearching ? (
                    <SurfacePending variant="inline" labelKey="chat.findSearching" />
                  ) : findHits.length > 0 ? (
                    t("chat.findMatches", { current: safeFindIdx + 1, total: findHits.length })
                  ) : (
                    t("chat.findNoMatches")
                  )}
                </span>
              ) : null}
              <span className="conv-findbar-sep" aria-hidden="true" />
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("chat.findPrev")}
                data-tip={t("chat.findPrev")}
                disabled={findHits.length === 0}
                onClick={() => stepFind(-1)}
              >
                <Icon name="arrowUp" cls="xs" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("chat.findNext")}
                data-tip={t("chat.findNext")}
                disabled={findHits.length === 0}
                onClick={() => stepFind(1)}
              >
                <Icon name="arrowDown" cls="xs" />
              </button>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("common.close")}
                data-tip={t("common.close")}
                onClick={closeFind}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
            <fieldset className="conv-findbar-scopes" aria-label={t("chat.find")}>
              {FIND_SCOPES.map((scope) => (
                <button
                  key={scope}
                  type="button"
                  className="conv-findbar-scope"
                  aria-pressed={findScope === scope}
                  onClick={() => {
                    if (scope === findScope) return;
                    cancelWindowJump();
                    setFindScope(scope);
                    setFindIdx(0);
                  }}
                >
                  {t(`chat.findScope.${scope}` as "chat.findScope.all")}
                </button>
              ))}
            </fieldset>
            {readNotice}
          </search>
        ) : (
          readNotice
        )}
        {attentionWorkers.length > 0
          ? (() => {
              const safeIdx =
                ((workerCursor % attentionWorkers.length) + attentionWorkers.length) % attentionWorkers.length;
              const activeWorker = attentionWorkers[safeIdx];
              if (!activeWorker) return null;
              const activeAssignmentId = activeWorker.assignmentId;
              const activeWorkerAgentId = activeWorker.agentId;
              const gateBusy = Boolean(activeAssignmentId && approvingGateId === activeAssignmentId);
              return (
                <div className={`conv-worker-strip${mobile ? " is-mobile" : ""}`} role="status" aria-live="polite">
                  <span className="conv-worker-strip-dot" aria-hidden="true" />
                  <span className="conv-worker-strip-copy ell">
                    <strong>{t("orch.inline.workerNeedsAttention", { count: attentionWorkers.length })}</strong>
                    <span>
                      {" "}
                      · {activeWorker.title}: {activeWorker.summary}
                    </span>
                  </span>
                  <div className="conv-worker-strip-acts">
                    {attentionWorkers.length > 1 ? (
                      <span className="conv-worker-strip-cycle">
                        <button
                          type="button"
                          className="conv-stepper-btn"
                          aria-label={t("orch.inline.prevWorker")}
                          onClick={() =>
                            setWorkerCursor((c) => (c - 1 + attentionWorkers.length) % attentionWorkers.length)
                          }
                        >
                          <Icon name="back" cls="xs" />
                        </button>
                        <span className="conv-stepper-pos num">
                          {safeIdx + 1}/{attentionWorkers.length}
                        </span>
                        <button
                          type="button"
                          className="conv-stepper-btn"
                          aria-label={t("orch.inline.nextWorker")}
                          onClick={() => setWorkerCursor((c) => (c + 1) % attentionWorkers.length)}
                        >
                          <Icon name="fwd" cls="xs" />
                        </button>
                      </span>
                    ) : null}
                    {activeWorker.isGate && activeAssignmentId ? (
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={gateBusy || !live}
                        aria-busy={gateBusy || undefined}
                        onClick={() => {
                          if (gateBusy) return;
                          setApprovingGateId(activeAssignmentId);
                          void runCommand(api.host, "assignment.approve", {
                            assignmentId: activeAssignmentId,
                          })
                            .then((r) => {
                              if (r.error) api.overlays.toast(r.error, { kind: "err" });
                              else api.overlays.toast(t("orch.gateApproved"), { kind: "ok" });
                            })
                            .finally(() => {
                              setApprovingGateId((cur) => (cur === activeAssignmentId ? null : cur));
                            });
                        }}
                      >
                        {gateBusy ? <span className="spin" /> : <Icon name="check" cls="xs" />}
                        <span>{t("orch.approveGate")}</span>
                      </button>
                    ) : null}
                    {activeWorkerAgentId ? (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() =>
                          api.openTab(agentKey(activeWorkerAgentId), {
                            dest: linkedDestination(api),
                            ...(mobile ? {} : { beside: { paneId, force: true } }),
                          })
                        }
                      >
                        <span>{t(mobile ? "orch.openAgent" : "orch.inline.openBeside")}</span>
                        <Icon name="arrowR" cls="xs" />
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })()
          : null}
        <div
          className="scroll"
          ref={scrollRef}
          data-auto-scroll={(pinned && !conv?.hasNewer) || undefined}
          data-pin={pinned && !conv?.hasNewer ? "latest" : "reading"}
        >
          <div
            className="col"
            ref={colRef}
            data-ready={convReady ? "true" : undefined}
            data-reveal={revealFromLoad ? "fade" : undefined}
            data-loading={
              !historyNotice && (!conv || conv.status === "loading") && !entries.length ? "true" : undefined
            }
            data-empty-conv={
              !historyNotice && conv && conv.status !== "loading" && !entries.length ? "true" : undefined
            }
          >
            {conv?.hasMore && convReady ? (
              <div
                ref={olderBarRef}
                className="thread-older-bar"
                data-state={olderError ? "error" : showOlderLoading ? "loading" : "idle"}
              >
                {olderError ? (
                  <div className="thread-older-err-pill" role="status">
                    <Icon name="info" cls="xs" />
                    <span className="thread-older-err-text">
                      {t("thread.loadOlderFailed", { message: olderError })}
                    </span>
                    <button
                      ref={olderButtonRef}
                      type="button"
                      className="thread-older-retry"
                      disabled={olderBusy || !live}
                      aria-busy={olderBusy || undefined}
                      onClick={() => void loadOlder({ manual: true })}
                    >
                      <Icon name="reload" cls="xs" />
                      <span>{t("common.retry")}</span>
                    </button>
                  </div>
                ) : (
                  <div className="thread-older-rail">
                    <button
                      ref={olderButtonRef}
                      type="button"
                      className="thread-older-pill"
                      disabled={olderBusy || !live}
                      aria-busy={olderBusy || undefined}
                      aria-label={showOlderLoading ? t("thread.loadingOlder") : undefined}
                      onClick={() => void loadOlder({ manual: true })}
                    >
                      <Icon name="arrowUp" cls="xs" />
                      <span className="thread-older-label">{t("thread.loadOlder")}</span>
                      {showOlderLoading ? <LoadingDots className="thread-older-dots" /> : null}
                    </button>
                  </div>
                )}
              </div>
            ) : showOriginCap && entries.length > 0 ? (
              <div className="thread-origin-cap">
                <div className="thread-origin-rail">
                  <span className="thread-origin-pill">
                    <span className="thread-origin-dot" aria-hidden="true" />
                    <span>{t("thread.conversationStart")}</span>
                  </span>
                </div>
              </div>
            ) : null}
            {showThreadHost ||
            parent ||
            isNativeSubagent ||
            navSiblingIdx >= 0 ||
            forkSrc ||
            transfers.length > 0 ||
            isolatedProfileName ||
            customCredentialLabel ||
            effectivePool ? (
              <div className="conv-lineage" data-native-subagent={isNativeSubagent || undefined}>
                {showThreadHost ? <HostChip source={wsSource} fallbackName={ws?.hostId} showLocal compact /> : null}
                {parent ? (
                  <button
                    type="button"
                    className="pill conv-lineage-chip"
                    aria-label={isNativeSubagent ? parentLabel : undefined}
                    data-tip={isNativeSubagent ? parentLabel : undefined}
                    onClick={() =>
                      api.openTab(agentKey(parent.id), {
                        dest: linkedDestination(api),
                        beside: { paneId },
                      })
                    }
                  >
                    <Icon name={isNativeSubagent ? "child" : "tree"} cls="xs" />
                    {isNativeSubagent ? (
                      <span className="conv-lineage-short" aria-hidden="true">
                        {parent.title}
                      </span>
                    ) : null}
                    <span>{parentLabel}</span>
                  </button>
                ) : null}
                {isNativeSubagent &&
                agent.nativeSubagent?.role &&
                agent.nativeSubagent.role.trim().toLowerCase() !== agent.title.trim().toLowerCase() ? (
                  <span className="pill conv-lineage-meta mono" data-tip={agent.nativeSubagent.role}>
                    <span>{agent.nativeSubagent.role}</span>
                  </span>
                ) : null}
                {isNativeSubagent && agent.nativeSubagent?.background ? (
                  <span className="pill conv-lineage-meta">
                    <Icon name="clock" cls="xs" />
                    <span>{t("orch.subagent.background")}</span>
                  </span>
                ) : null}
                {navSiblingIdx >= 0 ? (
                  <nav
                    className="conv-lineage-stepper"
                    aria-label={t(isNativeSubagent ? "orch.subagent.badge" : "orch.sibling.badge")}
                  >
                    <button
                      type="button"
                      className="conv-stepper-btn"
                      disabled={!prevNavSibling}
                      aria-label={
                        prevNavSibling
                          ? t(isNativeSubagent ? "orch.subagent.prevSibling" : "orch.sibling.prev", {
                              title: prevNavSibling.title,
                            })
                          : t(isNativeSubagent ? "orch.subagent.badge" : "orch.sibling.badge")
                      }
                      data-tip={
                        prevNavSibling
                          ? t(isNativeSubagent ? "orch.subagent.prevSibling" : "orch.sibling.prev", {
                              title: prevNavSibling.title,
                            })
                          : undefined
                      }
                      onClick={(e) => navigateToSibling(prevNavSibling, e.metaKey || e.ctrlKey)}
                    >
                      <Icon name="back" cls="xs" />
                    </button>
                    <span className="conv-stepper-pos num">
                      {navSiblingIdx + 1}/{navSiblings.length}
                    </span>
                    <button
                      type="button"
                      className="conv-stepper-btn"
                      disabled={!nextNavSibling}
                      aria-label={
                        nextNavSibling
                          ? t(isNativeSubagent ? "orch.subagent.nextSibling" : "orch.sibling.next", {
                              title: nextNavSibling.title,
                            })
                          : t(isNativeSubagent ? "orch.subagent.badge" : "orch.sibling.badge")
                      }
                      data-tip={
                        nextNavSibling
                          ? t(isNativeSubagent ? "orch.subagent.nextSibling" : "orch.sibling.next", {
                              title: nextNavSibling.title,
                            })
                          : undefined
                      }
                      onClick={(e) => navigateToSibling(nextNavSibling, e.metaKey || e.ctrlKey)}
                    >
                      <Icon name="fwd" cls="xs" />
                    </button>
                  </nav>
                ) : null}
                {forkSrc ? (
                  <button
                    type="button"
                    className="pill conv-lineage-chip"
                    data-fork-mode={agent.forkMode ?? undefined}
                    onClick={() =>
                      api.openTab(agentKey(forkSrc.id), { dest: linkedDestination(api), beside: { paneId } })
                    }
                  >
                    <Icon name="branch" cls="xs" />
                    <span>
                      {forkSrc.workspaceId !== agent.workspaceId
                        ? t("orch.inline.transferredFrom", { title: forkSrc.title })
                        : forkLineageLabel(t, agent, forkSrc.title)}
                    </span>
                  </button>
                ) : null}
                {transfers.slice(0, 3).map((tr) => {
                  const trWs = api.host.getState().workspaces.find((w) => w.id === tr.workspaceId);
                  return (
                    <button
                      key={tr.id}
                      type="button"
                      className="pill conv-lineage-chip conv-lineage-transfer"
                      onClick={() =>
                        api.openTab(agentKey(tr.id), {
                          dest: linkedDestination(api),
                          beside: { paneId },
                        })
                      }
                    >
                      <Icon name="fwd" cls="xs" />
                      <span>{trWs?.branch || tr.title}</span>
                    </button>
                  );
                })}
                {isolatedProfileName ? (
                  <button
                    type="button"
                    className="profile-warn-pill conv-auth-pill"
                    aria-label={t("conv.authSwitcherAria")}
                    title={t("conv.authSwitchTitle")}
                    onClick={(ev) => (canSwitchConvAuth ? openConvAuthMenu(ev.currentTarget) : openAccountsSettings())}
                  >
                    <Icon name="shield" cls="xs" />
                    <span>{t("flow.isolatedBadge", { name: isolatedProfileName })}</span>
                    {canSwitchConvAuth ? <Icon name="down" cls="xs" /> : null}
                  </button>
                ) : customCredentialLabel ? (
                  <button
                    type="button"
                    className="profile-warn-pill conv-auth-pill"
                    aria-label={t("conv.authSwitcherAria")}
                    title={t("conv.authSwitchTitle")}
                    onClick={(ev) => (canSwitchConvAuth ? openConvAuthMenu(ev.currentTarget) : openAccountsSettings())}
                  >
                    {customCredential ? (
                      <span className="conv-auth-logo">
                        <ProviderLogo provider={customCredential.provider} kind={customCredential.kind} />
                      </span>
                    ) : (
                      <Icon name="key" cls="xs" />
                    )}
                    <span>{customCredentialLabel}</span>
                    {canSwitchConvAuth ? <Icon name="down" cls="xs" /> : null}
                  </button>
                ) : effectivePool ? (
                  <button
                    type="button"
                    className="profile-warn-pill conv-auth-pill"
                    data-testid="conv-pool-pill"
                    aria-label={t("conv.authSwitcherAria")}
                    title={t("conv.authSwitchTitle")}
                    onClick={(ev) => (canSwitchConvAuth ? openConvAuthMenu(ev.currentTarget) : openAccountsSettings())}
                  >
                    <Icon name="bolt" cls="xs" />
                    <span>
                      {activePoolMemberLabel
                        ? t("conv.poolBadge", { member: activePoolMemberLabel, pool: effectivePool.name })
                        : t("conv.poolBadgeUnleased", { pool: effectivePool.name })}
                    </span>
                    {canSwitchConvAuth ? <Icon name="down" cls="xs" /> : null}
                  </button>
                ) : null}
              </div>
            ) : null}
            {nativeTasks?.unlinked.length ? (
              <div className="m tight act-line" role="status" aria-label={t("taskDock.title")}>
                <Icon name="term" cls="sm" />
                <span>{t(live ? "orch.subagent.background" : "term.offline")}</span>
                <span className="ell" dir="auto">
                  {nativeTasks.unlinked.join(" · ")}
                </span>
              </div>
            ) : null}
            {!historyNotice && (!conv || conv.status === "loading") && !entries.length ? (
              <ThreadLoading />
            ) : !historyNotice && !entries.length ? (
              <EmptyState
                surface="stage"
                scene="conversation"
                className="es-conv"
                title={t("conv.empty")}
                body={t("conv.emptyHint")}
              />
            ) : actions ? (
              <WorkspaceFileLookupContext.Provider value={fileLookupWorkspace === wsId ? null : requestFileLookup}>
                <ThreadView
                  ref={threadRef}
                  entries={entries}
                  actions={actions}
                  meta={meta}
                  freshIds={freshIds}
                  prependedIds={prependedIds}
                  initialPinned={pinned}
                  pinned={pinned}
                  hasMore={Boolean(conv?.hasMore)}
                  hasNewer={Boolean(conv?.hasNewer)}
                  revealTail={revealFromLoad}
                  scrollRef={scrollRef}
                />
              </WorkspaceFileLookupContext.Provider>
            ) : null}
            {historyRecovery}
          </div>
        </div>
        {conv?.hasNewer && convReady ? (
          <div className="conv-history-bar" role="status">
            <div className="conv-history-pill">
              <Icon name="history" cls="xs" />
              <span className="conv-history-label num">
                {(() => {
                  const from = conv.oldestTurnIndex ?? conv.turns[0]?.index ?? 1;
                  const to = conv.newestTurnIndex ?? conv.turns[conv.turns.length - 1]?.index ?? from;
                  return from === to
                    ? t("chat.viewingHistoryTurn", { turn: from })
                    : t("chat.viewingHistoryWindow", { from, to });
                })()}
              </span>
              {latestError ? (
                <span className="inline-err conv-page-error">
                  {t("thread.returnLatestFailed", { message: latestError })}
                </span>
              ) : newerError ? (
                <span className="inline-err conv-page-error">
                  {t("thread.loadNewerFailed", { message: newerError })}
                </span>
              ) : null}
              <div className="conv-history-acts">
                {api.host.loadNewerTurns ? (
                  <LoadMoreButton
                    className="xs ghost"
                    pending={newerBusy}
                    disabled={returningLatest || !live}
                    label={newerError ? t("common.retry") : t("chat.loadNewer")}
                    onClick={() => void handleLoadNewer({ manual: true })}
                  />
                ) : null}
                {api.host.returnToLatestTurns ? (
                  <button
                    type="button"
                    className="btn xs primary"
                    disabled={returningLatest || !live}
                    aria-busy={returningLatest || undefined}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={() => void handleReturnToLatest()}
                  >
                    {showReturningLatest ? <span className="spin" aria-hidden="true" /> : <Icon name="down" cls="xs" />}
                    <span>{latestError ? t("common.retry") : t("chat.returnToLatest")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : null}
        {activeFork ? (
          <div
            className="conv-fork-dock"
            data-stacked={jumpVisible ? "true" : undefined}
            role="status"
            aria-live="polite"
          >
            <div className="conv-fork-pill">
              <span className="conv-fork-orb" aria-hidden="true">
                <span className="conv-fork-ring" />
                <Icon name="branch" cls="xs" />
              </span>
              <span className="conv-fork-lbl">
                {activeFork.reason === "edit_resend"
                  ? t("agent.forkingBranch")
                  : activeFork.fromTurnIndex != null && activeFork.fromTurnIndex > 0
                    ? t("agent.forkingFromTurn", { turn: activeFork.fromTurnIndex })
                    : activeFork.strategyHint === "native"
                      ? t("agent.forkingNative")
                      : t("agent.forkingCarry")}
              </span>
              <span className="conv-fork-bar" aria-hidden="true" />
            </div>
          </div>
        ) : null}
        <JumpToLatest
          key={agentId}
          visible={jumpVisible}
          unseen={unseenReplies}
          executing={executing}
          attention={needsAttentionJump}
          onJump={jumpToLatest}
        />
        <ThreadSelectionBar
          containerRef={stageRef}
          scrollRef={scrollRef}
          surface="conversation"
          disabled={agentArchived || isNativeSubagent}
          onAddToChat={handleSelectionAddToChat}
          onAskInFork={!agentArchived && !isNativeSubagent ? handleSelectionAskInFork : undefined}
          resolveTurnIndex={resolveSelectionTurnIndex}
          resolveForkStrategyBadge={resolveSelectionForkBadge}
        />
      </div>
      {isNativeSubagent ? (
        <section
          className="subagent-managed-dock"
          data-state={agent.state}
          data-parent-attn={parent?.attention ? "true" : undefined}
          aria-label={t("orch.subagent.badge")}
        >
          <div className="subagent-managed-stack">
            <ActivitySlot key={agentId}>
              {activePlan ? <PlanDock key={activePlan.id} item={activePlan} executing={executing} embedded /> : null}
            </ActivitySlot>
            <div className="subagent-managed-card">
              <div className="subagent-managed-copy">
                <span
                  className={`subagent-managed-dot is-${running ? "run" : agent.state === "failed" ? "err" : "ok"}`}
                  aria-hidden="true"
                >
                  {running ? (
                    <span className="orch-dot-pulse" />
                  ) : (
                    <Icon name={agent.state === "failed" ? "info" : "child"} cls="xs" />
                  )}
                </span>
                <div className="subagent-managed-text">
                  <span className="subagent-managed-line">
                    {parent?.attention
                      ? t("orch.subagent.managedParentAttn")
                      : running
                        ? t("orch.subagent.managedRunning")
                        : t("orch.subagent.managedIdle")}
                  </span>
                </div>
              </div>
              <div className="subagent-managed-acts">
                {parent ? (
                  <button
                    type="button"
                    className={`btn sm${parent.attention ? " primary" : ""}`}
                    onClick={() =>
                      api.openTab(agentKey(parent.id), { dest: linkedDestination(api), beside: { paneId } })
                    }
                  >
                    <Icon name="tree" cls="xs" />
                    <span>{t("orch.subagent.openParent")}</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`btn sm${!parent?.attention ? " primary" : ""}`}
                  onClick={() => {
                    void onFork().then((err) => {
                      if (err) api.overlays.toast(err, { kind: "err" });
                    });
                  }}
                >
                  <Icon name="branch" cls="xs" />
                  <span>{t("orch.subagent.continueNew")}</span>
                </button>
                <button type="button" className="btn sm ghost" onClick={() => void copyAgentContext(api, agent)}>
                  <Icon name="copy" cls="xs" />
                  <span>{t("agent.copyContext")}</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : (
        <Composer
          target={target}
          paneId={paneId}
          agentId={agent.id}
          workspaceId={agent.workspaceId}
          fixedExecutor={canSwitchExecutor ? null : agent.executor}
          fixedExecutorReason={canSwitchExecutor ? undefined : fixedExecutorReason}
          resumableExecutors={resumableExecutors}
          resumableSessionDeltas={resumableSessionDeltas}
          revertExecutor={revertExecutor}
          current={composerCurrent}
          orch={composerOrch}
          builtinSkills={composerBuiltinSkills}
          contextUsage={agent.lastContextUsage ?? null}
          isolatedProfileName={isolatedProfileName}
          accountProfile={hostProfiles.find((p) => p.id === isolatedProfileId)}
          onCompact={onCompact}
          nativeGoal={agent.nativeGoal ?? null}
          nativeId={agent.nativeRef?.nativeId ?? null}
          onReview={onReview}
          onFork={onFork}
          onWorktreeTransfer={onWorktreeTransfer}
          onResetSession={onResetSession}
          onRename={onRename}
          running={running}
          usage={agent.usage ?? null}
          historyPrompts={historyPrompts}
          questions={composerQuestions}
          queuedQuestions={queuedQuestions}
          pendingApprovals={eligibleApprovalCount}
          followUps={followUpsNode}
          plan={activePlan}
          onRetryOutbox={onRetryOutbox}
          autoResumeBar={autoResumeBar}
          blocked={blocked}
          prepareSend={prepareSend}
          onSent={onSent}
          {...(canStop && { onStop: stop })}
          onConfigure={onConfigure}
          onSwitchExecutor={isPreSendSwitch ? undefined : onSwitchExecutor}
          onAnswer={onAnswer}
          onEditorFocus={onComposerFocus}
        />
      )}
    </div>
  );
});
