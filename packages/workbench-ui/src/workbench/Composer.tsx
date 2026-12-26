// Composer dock: @tiptap/core rich-token editor with @file/@agent/@worktree, /skill, #diff triggers,
// image & file attachment upload (hash dedupe + paste + drag-drop + paste-collapse chips),
// executor / model + reasoning / permission / context ring, send · queue / steer · stop,
// and question dock. Every control follows the executor's native capabilities.

import { cacheScopeKey, newCommandId } from "@ramulus/client";
import type {
  Agent,
  AgentProfile,
  AttachmentRef,
  AutoResumeState,
  BuiltinSkillsPolicy,
  ChangedFile,
  ContextCarryPreset,
  ContextUsage,
  ExecutorInfo,
  ItemOf,
  LibraryEntry,
  Mention,
  PermissionMode,
  ProfilePackage,
  Receipt,
  ReviewTarget,
  RuntimeModel,
  SkillPackage,
  SlashCommand,
  SuitePackage,
  Workspace,
} from "@ramulus/core";
import {
  forgetWorkspacePermission,
  isGoalCommand,
  type PermissionPrefs,
  rawExecutorKey,
  recordPermissionChoice,
  unscopeIdentifier,
} from "@ramulus/core";
import { type DragEvent, memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hostCanControlComputer } from "../computer/host-helpers.ts";
import { liveEntryLabel, liveSessionsForEntry } from "../computer/live-entry.ts";
import { formatUserError } from "../errors.ts";
import { useLocalHostControl } from "../host/use-local-host.ts";
import { useEnsureDeferredSnapshot, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon, type IconName } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import {
  readComposerMemory,
  updateComposerMemory as saveComposerMemory,
  useComposerMemory,
} from "../model/host-composer-memory.ts";
import {
  confirmHostFullAccess,
  notifyPermissionChange,
  permissionHostKey,
  rememberHostPermission,
  useHostPermissionPrefs,
} from "../model/host-permission-settings.ts";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { TAB_DRAG_TYPE } from "../shell/TreeRow.tsx";
import { parseTabKeyMention, registerComposerDropSink, useTouchDragSession } from "../shell/touch-drag.ts";
import {
  type ComposerMemoryPrefs,
  pinDefaultExecutor,
  recordExecutorChoice,
  recordModelChoice,
  resolveModelSwitchTier,
  resolvePreferredModelConfig,
} from "../state/composer-memory.ts";
import { type DraftMaterial, draftBlobStore, revokeDraftMaterialUrls } from "../state/draft-store.ts";
import { panes } from "../state/layout.ts";
import { outboxStore, useOutboxForAgent } from "../state/outbox-store.ts";
import { type PermissionSurface, resolvePermission } from "../state/permissions.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import {
  type ComposerPrefs,
  composerOf,
  type DraftCommand,
  newId,
  type UiState,
  useShortcutChord,
  useUi,
} from "../state/ui-store.ts";
import { openVideoStudio } from "../studio/entry.ts";
import { studioOutlet } from "../studio/float.ts";
import { formDialog } from "../ui/form-dialog.tsx";
import { hoverCard } from "../ui/HoverCard.tsx";
import { deferredSurface, SurfacePending } from "../ui/lazy-chunk.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { ActivitySlot } from "./ActivitySection.tsx";
import { ExecChip } from "./AgentPicker.tsx";
import { writeClipboardText } from "./actions.tsx";
import { formatContextTokens } from "./CarriedContextCard.tsx";
import { ChristmasTrim } from "./ChristmasTrim.tsx";
import {
  type AttachMenuAction,
  type ComposerAttachMenuProps,
  composerControlVisible,
  openComposerAttachMenu,
} from "./ComposerAttachMenu.tsx";
import { ComposerModeBar, useExpandedSurfaceMotion } from "./ComposerModeBar.tsx";
import { ComposerTriggerPop } from "./ComposerTriggerPop.tsx";
import { ContextRing } from "./ContextRing.tsx";
import { DraftMaterials, draftThumbnails } from "./DraftMaterials.tsx";
import type { DraftOrchSelection } from "./DraftOrchPickers.tsx";
import {
  GoalCommandPreview,
  GoalDock,
  matchGoalDraft,
  parseGoalAction,
  shouldConfirmGoalStop,
  useGoalActions,
} from "./GoalDock.tsx";
import { SnippetHoverPeek } from "./HoverPeeks.tsx";
import { agentKey, contextKey, keyType, wsAndRest } from "./keys.ts";
import {
  LazyComposerEditor as ComposerEditor,
  type ComposerEditorHandle,
  type ComposerTrigger,
  type InlineTokenSpec,
  type LeadingCommandState,
} from "./LazyComposerEditor.tsx";
import { effortLabel, ModelChip, type ModelChipHandle } from "./ModelPicker.tsx";
import {
  busySendMode,
  type ComposerGates,
  composerGates,
  effectivePermission,
  modelHasKnownEfforts,
  modelSupportsFast,
  resolveModel,
} from "./model/composer.ts";
import { formatSnippetForPrompt, type LongPasteClassification } from "./model/composer-snippet.ts";
import { copyDraftAttachments, needsAttachmentCopy } from "./model/draft-attachments.ts";
import { openWorkspaceFile } from "./model/file-navigation.ts";
import { fileMentions } from "./model/mentions.ts";
import { isDraftMaterialPulsed, useDraftMaterialPulseVersion } from "./model/selection-handoff.ts";
import {
  matchEffortArg,
  matchModelArg,
  parseFastArg,
  parsePermissionArg,
  parseReviewTarget,
  resolveLeadingSlashInvocation,
} from "./model/slash-router.ts";
import { modelPickerPreferences } from "./model-picker-preferences.ts";
import { PermChip } from "./PermPicker.tsx";
import { PlanDock } from "./PlanDock.tsx";
import { attachmentTransfers, reserveImageProcessing } from "./rich/attachment-queue.ts";
import { dataUrlToFile } from "./rich/data-url.ts";
import { useImageLightbox } from "./rich/ImageLightbox.tsx";
import {
  isLocalMediaHost,
  isSaveDataEnabled,
  shouldLoadFullInlineAttachment,
  shouldMobileOptimizeUpload,
  shouldSkipClientThumbnail,
} from "./rich/image-policy.ts";
import { MOBILE_COMPRESS_THRESHOLD, processImageAttachment } from "./rich/image-processor.ts";
import {
  finalizeFileInputSelection,
  isHeicImageFile,
  normalizePickedImageFile,
  triggerPwaFilePicker,
} from "./rich/pwa-file-picker.ts";
import { SnippetPopover } from "./SnippetPopover.tsx";
import { UserMessageContent } from "./UserMessageContent.tsx";
import { useCompactComposer, useFoldedDraftCaretLock } from "./use-compact-composer.ts";
import { type LinkedControlState, type TriggerCandidate, useComposerTriggers } from "./use-composer-triggers.ts";
import { useDraftSubmission } from "./use-draft-submission.ts";
import { useEffortShortcut } from "./use-effort-shortcut.ts";
import { useActiveExecutorCatalog, useExecutorInventory } from "./use-executor-catalog.ts";
import { useNow } from "./use-now.ts";
import { useSlashCommands } from "./use-slash-commands.ts";
import { useVoiceDictation } from "./use-voice-dictation.ts";
import { VoiceDictationBar, VoiceDictationButton } from "./VoiceDictationBar.tsx";

const ComposerOrchChip = deferredSurface(
  () => import("./DraftOrchPickers.tsx").then((m) => ({ default: m.ComposerOrchChip })),
  <SurfacePending variant="inline" />,
);
const BuiltinSkillsPopover = deferredSurface(() =>
  import("./BuiltinSkillsPicker.tsx").then((m) => ({ default: m.BuiltinSkillsPopover })),
);
const QuestionQueue = deferredSurface(
  () => import("./QuestionDock.tsx").then((m) => ({ default: m.QuestionQueue })),
  <SurfacePending variant="inline" />,
);

/** Preloads lazy QuestionDock surface so queued/question dock renders synchronously on frame 0. */
export const preloadQuestionDock = (): Promise<void> => QuestionQueue.preload();

export interface SendRequest {
  startAsGoal?: boolean;
  text: string;
  mentions: Mention[];
  attachments?: AttachmentRef[];
  carriedContext?: {
    sourceAgentId: string;
    upToTurnId?: string | null;
    preset: ContextCarryPreset;
    markdownOverride?: string | null;
  } | null;
  how: "queue" | "steer";
  overrideWorkspaceId?: string;
  prefs: Omit<ComposerPrefs, "perm"> & { executor: string; perm: PermissionMode };
}

export interface ComposerProps {
  target: string;
  /** Optional pane ID when mounted inside a Stage pane (used for smart split jumps). */
  paneId?: string;
  /** Optional Agent ID when editing an existing conversation (enables live-reactive ContextRing popover). */
  agentId?: string;
  workspaceId: string;
  /** Surface context for permission defaults & memory (`workbench` by default; `companion` stays Host-owned). */
  permissionSurface?: PermissionSurface;
  /** Conversation: the Agent's executor is fixed (null unlocks executor selection, e.g. draft or switchable conversation). */
  fixedExecutor: string | null;
  /** Optional contextual explanation shown when `fixedExecutor` is temporarily locked (e.g. while a turn is running). */
  fixedExecutorReason?: string | undefined;
  /** Executors with a resumable native session in this conversation. */
  resumableExecutors?: ReadonlySet<string> | undefined;
  /** Optional turn delta per resumable executor (`0` = synced, `>0` = turns behind latest turn). */
  resumableSessionDeltas?: ReadonlyMap<string, number> | undefined;
  /** Origin executor ID of a staged uncommitted switch (clicking it reverts at zero cost). */
  revertExecutor?: string | null | undefined;
  /** Conversation settings shown on the chips (Agent record); drafts use local prefs. */
  current?: {
    observed?: RuntimeModel | undefined;
    executor?: string;
    model: string | null;
    effort: string | null;
    perm: PermissionMode;
    fast?: boolean;
  };
  /** Active-conversation Suite & Profile switcher rendered in `.cbar > .l` (NewAgent uses DraftOrchBar in the tray). */
  orch?: {
    suite: string | null;
    profile: string | null;
    graphLaunchMode?: "direct" | "confirm" | undefined;
    suitesCatalog?: readonly SuitePackage[] | null | undefined;
    suitesLoading?: boolean;
    profilesCatalog?: readonly ProfilePackage[] | null | undefined;
    profilesLoading?: boolean;
    library: readonly LibraryEntry[];
    disabled?: boolean;
    busy?: boolean;
    onOpenStudio?: () => void;
    onChange: (next: DraftOrchSelection) => void | Promise<string | null | void>;
    onSelectStarter?: (suiteName: string, prompt: string) => void;
  };
  /** Conversation-only built-in skill settings in the Add menu. */
  builtinSkills?: {
    policy: BuiltinSkillsPolicy;
    globalDefault: BuiltinSkillsPolicy;
    skillsCatalog?: readonly SkillPackage[] | null | undefined;
    disabled?: boolean;
    busy?: boolean;
    onChange: (next: BuiltinSkillsPolicy) => void | Promise<string | null | void>;
    onResetToGlobal?: () => void | Promise<string | null | void>;
  };
  running: boolean;
  usage?: ContextUsage | null;
  /** Prior user messages for empty-input ↑ recall. */
  historyPrompts?: string[];
  questions?: ItemOf<"question">[];
  queuedQuestions?: ItemOf<"question">[];
  /** Number of pending permission approval cards currently waiting in this conversation. */
  pendingApprovals?: number;
  followUps?: ReactNode;
  /** Active running turn's live plan pinned as a collapsible shelf above the composer. */
  plan?: ItemOf<"plan"> | null;
  savedDraft?: { restore: () => void; discard: () => void } | undefined;
  onRetryOutbox?: (itemId: string) => void;
  blocked: {
    text: string;
    err?: boolean;
    offlineQueueable?: boolean;
    action?: { label: string; run: () => void };
  } | null;
  newDraft?: boolean;
  startLabel?: string;
  contextUsage?: Agent["lastContextUsage"];
  isolatedProfileName?: string | null;
  accountProfile?: AgentProfile | undefined;
  onCompact?: (instructions?: string) => Promise<void> | void;
  nativeGoal?: Agent["nativeGoal"];
  nativeId?: string | null;
  onReview?: (target: ReviewTarget) => Promise<string | null> | void;
  onFork?: ((title?: string) => Promise<string | null> | void) | undefined;
  onWorktreeTransfer?: (() => void) | undefined;
  beforeSend?:
    | {
        run: (text: string) => Promise<{ workspaceId?: string; cancel?: boolean } | null>;
        icon: IconName;
        label: string;
      }
    | undefined;
  onResetSession?: (() => Promise<string | null> | void) | undefined;
  onRename?: (title: string) => Promise<string | null> | void;
  prepareSend: (r: SendRequest, commandId: string) => DraftCommand;
  /** May return the conversation key replacing a newly submitted draft. */
  onSent?: (receipt: Receipt) => string | undefined;
  beforeAccept?: ((receipt: Receipt) => Promise<void>) | undefined;
  /** Stops the running turn; returning false (or rejecting) resets the stop button spinner. */
  onStop?: () => void | Promise<boolean | void>;
  /** Host-driven auto-resume countdown, active recovery progress, or skipped/exhausted notice. */
  autoResumeBar?: {
    state: AutoResumeState;
    busy?: boolean;
    onTriggerNow: () => void;
    onCancel: () => void;
    onManualContinue?: () => void;
    onDismiss: () => void;
  } | null;
  /** Conversation chip changes (agent.configure); resolves to an error message, structured outcome, or null. */
  onConfigure?: (c: {
    executor?: string;
    model: string | null;
    effort: string | null;
    perm: PermissionMode;
    fast?: boolean;
  }) => Promise<string | null | ConfigureOutcome>;
  /** In-conversation executor switching (`agent.switchExecutor`); when supplied, picking another Agent routes here. */
  onSwitchExecutor?:
    | ((c: {
        executor: string;
        model?: string | null | undefined;
        effort?: string | null | undefined;
        perm: PermissionMode;
        fast?: boolean;
      }) => Promise<string | null | ConfigureOutcome>)
    | undefined;
  onAnswer?: (item: ItemOf<"question">, answers: Record<string, string[]> | null) => Promise<string | null>;
  onEditorFocus?: () => void;
  autoFocus?: boolean;
}

export interface ConfigureOutcome {
  error: string | null;
  effortEffect?: "applied" | "deferred_to_next_turn" | "unknown";
  permissionEffect?: "applied" | "deferred_to_next_turn";
  orchestrationEffect?: "applied" | "deferred_to_next_turn";
  builtinSkillsEffect?: "applied" | "deferred_to_next_turn";
  autoApprovedCount?: number;
}

export function configureOutcomeFromCommand(outcome: {
  error: string | null;
  receipt?: Receipt | null;
}): ConfigureOutcome {
  const res = outcome.receipt?.result;
  const permissionEffect =
    res?.permissionEffect === "deferred_to_next_turn"
      ? "deferred_to_next_turn"
      : res?.permissionEffect === "applied"
        ? "applied"
        : undefined;
  const orchestrationEffect =
    res?.orchestrationEffect === "deferred_to_next_turn"
      ? "deferred_to_next_turn"
      : res?.orchestrationEffect === "applied"
        ? "applied"
        : undefined;
  const builtinSkillsEffect =
    res?.builtinSkillsEffect === "deferred_to_next_turn"
      ? "deferred_to_next_turn"
      : res?.builtinSkillsEffect === "applied"
        ? "applied"
        : undefined;
  const autoApprovedRaw = res?.autoApprovedCount ? Number.parseInt(res.autoApprovedCount, 10) : 0;
  return {
    error: outcome.error,
    ...(res?.effortEffect === "applied" ||
    res?.effortEffect === "deferred_to_next_turn" ||
    res?.effortEffect === "unknown"
      ? { effortEffect: res.effortEffect }
      : {}),
    ...(permissionEffect ? { permissionEffect } : {}),
    ...(orchestrationEffect ? { orchestrationEffect } : {}),
    ...(builtinSkillsEffect ? { builtinSkillsEffect } : {}),
    ...(Number.isFinite(autoApprovedRaw) && autoApprovedRaw > 0 ? { autoApprovedCount: autoApprovedRaw } : {}),
  };
}

const EMPTY_MATERIALS: DraftMaterial[] = [];
const EMPTY_TOKENS: Mention[] = [];
const EMPTY_CHANGES: ChangedFile[] = [];
const EMPTY_AGENTS: readonly Agent[] = [];
const EMPTY_WORKSPACES: readonly Workspace[] = [];

function sameMentionTokens(a: readonly Mention[], b: readonly Mention[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y) return false;
    if (x.kind !== y.kind || x.ref !== y.ref || x.label !== y.label || x.invokeText !== y.invokeText) return false;
  }
  return true;
}
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const MAX_IMAGE_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_FILE_UPLOAD_BYTES = 50 * 1024 * 1024;

function AutoResumeBar({
  bar,
  live,
  blocked,
  canSend,
}: {
  bar: NonNullable<ComposerProps["autoResumeBar"]>;
  live: boolean;
  blocked: boolean;
  canSend: boolean;
}) {
  const t = useT();
  const { state } = bar;
  const nowMs = useNow(state.status === "scheduled" && state.runAt !== null, 250);

  const remainingMs = state.status === "scheduled" && state.runAt !== null ? Math.max(0, state.runAt - nowMs) : null;
  const remainingSeconds = remainingMs !== null ? Math.ceil(remainingMs / 1000) : null;

  const isWorking = state.status === "reconciling" || state.status === "resuming";
  const isScheduled = state.status === "scheduled";
  const isWaitingChildren = isScheduled && state.reason === "waiting_for_child_workers";
  const isExhausted = state.status === "exhausted";
  const tone = isExhausted ? "err" : isScheduled || isWorking ? "active" : "warn";

  // Smooth countdown progress fraction when a finite grace window is active.
  const totalWindowMs =
    isScheduled && state.runAt !== null && state.updatedAt ? Math.max(1000, state.runAt - state.updatedAt) : null;
  const countdownPct =
    remainingMs !== null && totalWindowMs !== null && !isWaitingChildren
      ? Math.max(0, Math.min(100, (remainingMs / totalWindowMs) * 100))
      : null;

  let message: string;
  if (isWaitingChildren) {
    message = t("autoResume.bar.waitingChildren");
  } else if (isScheduled) {
    message =
      remainingSeconds !== null && remainingSeconds > 0
        ? t("autoResume.bar.scheduled", { seconds: remainingSeconds })
        : t("autoResume.bar.scheduledNow");
  } else if (state.status === "reconciling") {
    message = t("autoResume.bar.reconciling");
  } else if (state.status === "resuming") {
    message = t("autoResume.bar.resuming");
  } else if (isExhausted) {
    message =
      state.reason === "crash_loop_detected"
        ? t("autoResume.bar.exhaustedCrashLoop")
        : state.attempt >= state.maxAttempts
          ? t("autoResume.bar.exhaustedMax", { attempt: state.attempt, max: state.maxAttempts })
          : t("autoResume.bar.exhaustedFailed");
  } else {
    if (state.reason === "awaiting_human") message = t("autoResume.bar.skippedHuman");
    else if (state.reason === "unconfirmed_side_effects") message = t("autoResume.bar.skippedUnsafe");
    else if (state.reason === "executor_unavailable") message = t("autoResume.bar.skippedExecutor");
    else message = t("autoResume.bar.skippedGeneric", { reason: state.reason ?? "—" });
  }

  const emblemIcon: IconName = isExhausted ? "info" : isWaitingChildren ? "clock" : isScheduled ? "reload" : "pause";

  return (
    <section
      className="continue-bar auto-resume-bar"
      data-tone={tone}
      data-live={isWorking || isScheduled ? "true" : undefined}
      aria-label={t("autoResume.menu")}
    >
      {isWorking || isWaitingChildren ? (
        <div className="continue-track is-indeterminate" aria-hidden="true">
          <span className="continue-track-fill" />
        </div>
      ) : countdownPct !== null ? (
        <div className="continue-track" aria-hidden="true">
          <span className="continue-track-fill" style={{ width: `${countdownPct}%` }} />
        </div>
      ) : null}
      <div className="continue-body">
        <div className="continue-info">
          <span className={`continue-emblem${isScheduled && !isWorking ? " is-live" : ""}`} aria-hidden="true">
            {isWorking ? <span className="spin" /> : <Icon name={emblemIcon} cls="xs" />}
          </span>
          <div className="continue-copy">
            <span className="continue-title ell num">{message}</span>
          </div>
        </div>
        <div className="continue-acts">
          {isScheduled && !isWaitingChildren ? (
            <button
              type="button"
              className="btn primary continue-pill"
              disabled={!live || !!bar.busy}
              aria-busy={bar.busy || undefined}
              onClick={bar.onTriggerNow}
            >
              {bar.busy ? <span className="spin" /> : <Icon name="play" cls="xs" />}
              <span>{t("autoResume.bar.triggerNow")}</span>
            </button>
          ) : null}
          {isScheduled ? (
            <button
              type="button"
              className="btn continue-secondary-pill"
              disabled={!live || !!bar.busy}
              onClick={bar.onCancel}
            >
              <span>{t("autoResume.bar.cancel")}</span>
            </button>
          ) : null}
          {!isScheduled && !isWorking && bar.onManualContinue ? (
            <button
              type="button"
              className="btn primary continue-pill"
              disabled={!live || blocked || !canSend || !!bar.busy}
              aria-busy={bar.busy || undefined}
              onClick={bar.onManualContinue}
            >
              {bar.busy ? <span className="spin" /> : <Icon name="play" cls="xs" />}
              <span>{t("composer.continueWork")}</span>
            </button>
          ) : null}
          {!isScheduled && !isWorking ? (
            <button
              type="button"
              className="ibtn xs continue-dismiss"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={bar.onDismiss}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}

import { windowStorageKey } from "../windows.ts";
export const Composer = memo(function Composer(p: ComposerProps) {
  const api = useShell();
  const windowId = api.platform.desktop?.windows?.identity.id;
  const blobPrefix = windowId ? `${windowStorageKey(windowId)}:` : "";
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const t = useT();
  const lightbox = useImageLightbox();
  const ui = api.ui;
  const isMobile = tier === "mobile";
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isTabletWeb =
    (env.runtime === "browser" || env.runtime === "pwa-standalone") &&
    (env.formFactor === "tablet" || env.os === "ipados");
  const expandKbd = useShortcutChord("expand-composer");
  const isTouchOrMobile = env.formFactor !== "desktop" || env.input.primaryPointer === "coarse";
  const draft = useUi((s) => s.drafts[p.target] ?? "");
  const draftTokens = useUi((s) => s.draftTokens[p.target] ?? EMPTY_TOKENS);
  const materials = useUi((s) => s.draftMaterials[p.target] ?? EMPTY_MATERIALS);
  useDraftMaterialPulseVersion();
  const prefs = useUi((s) => composerOf(s, p.target));
  const permPrefs = useHostPermissionPrefs(p.workspaceId);
  const permissionWorkspaceId = unscopeIdentifier(p.workspaceId);
  const composerMemory = useComposerMemory(p.workspaceId);
  const busyPref = useUi((s) => s.prefs.sendBusy);
  const sendKeyPref = useUi((s) => s.prefs.sendKey);
  // Narrow to a primitive string of open file paths for the active workspace only while
  // visible and actively completing `@` mentions — zero group scans during tab switches or background ticks.
  const [trigger, setTrigger] = useState<(ComposerTrigger & { sel: number }) | null>(null);
  const trackOpenFiles = !hidden && trigger?.kind === "@";
  const selectOpenFilePaths = useMemo(() => {
    let previousGroups: UiState["groups"] | undefined;
    let previousKey = "";
    return (s: UiState) => {
      if (!trackOpenFiles) return "";
      if (s.groups === previousGroups) return previousKey;
      const paths: string[] = [];
      const seen = new Set<string>();
      for (const g of Object.values(s.groups)) {
        for (const pane of panes(g.root)) {
          for (const k of pane.tabs) {
            if (keyType(k) === "file") {
              const { ws, rest } = wsAndRest(k);
              if (ws === p.workspaceId && rest && !seen.has(rest)) {
                seen.add(rest);
                paths.push(rest);
              }
            }
          }
        }
      }
      paths.sort();
      previousGroups = s.groups;
      previousKey = paths.join("\0");
      return previousKey;
    };
  }, [p.workspaceId, trackOpenFiles]);
  const openFilePathsKey = useUi(selectOpenFilePaths);
  const liveExecutors = useHostTree((s) =>
    hidden ? null : (api.host.executorsForWorkspace?.(p.workspaceId) ?? s.executors),
  );
  const lastExecutorsRef = useRef<readonly ExecutorInfo[]>([]);
  if (liveExecutors !== null) lastExecutorsRef.current = liveExecutors;
  const executors = liveExecutors ?? lastExecutorsRef.current;
  const execId = p.fixedExecutor ?? p.current?.executor ?? prefs.executor;
  const exec = executors.find((e) => e.id === execId);
  const gates = composerGates(exec, { running: p.running, accountProfile: p.accountProfile });
  const probing = exec?.readiness.status === "probing";
  const showProbe = useDelayedPending(probing);
  const showReadiness = !gates.send.enabled && !!exec && (!probing || showProbe);
  // Preserve the stored selection (including native nulls). Catalog values are presentation only.
  const selection = p.current ?? prefs;
  const model = resolveModel(exec, selection.model, selection.effort);
  const fastActive = modelSupportsFast(exec, model.model) && Boolean(selection.fast);
  const permSurface: PermissionSurface = p.permissionSurface ?? "workbench";
  const resolvedPerm = useMemo(
    () =>
      resolvePermission({
        prefs: permPrefs,
        surface: permSurface,
        workspaceId: permissionWorkspaceId,
        executor: exec,
        executorId: execId,
        explicit: p.current ? null : prefs.perm,
      }),
    [permPrefs, permSurface, permissionWorkspaceId, exec, execId, p.current, prefs.perm],
  );
  const perm = p.current?.perm ?? resolvedPerm.effective;
  const submission = useDraftSubmission(p.target, p.onSent, p.workspaceId);
  const source = useHostTree(() => api.host.directory?.sourceForWorkspace(p.workspaceId));
  const local = source?.local ?? !api.host.directory;
  const localControl = useLocalHostControl({ enabled: local && !submission.live && !hidden });
  const storageIssue =
    local && !submission.live && !localControl.starting
      ? localControl.status?.operation?.steps.find((step) => step.failure)?.failure
      : undefined;
  const [attemptedTarget, setAttemptedTarget] = useState<string | null>(null);
  useEffect(() => {
    if (submission.live || attemptedTarget !== p.target) setAttemptedTarget(null);
  }, [submission.live, p.target, attemptedTarget]);
  const preparingTarget = useRef<AbortController | null>(null);
  const [preparingWorkspace, setPreparingWorkspace] = useState(false);
  const sending = preparingWorkspace || submission.pending?.sending;
  const preparation = preparingWorkspace ? p.beforeSend : undefined;
  const showPreparation = useDelayedPending(!!preparation);
  const queued = useOutboxForAgent(p.agentId);
  const outboxScope = useHostTree(() => {
    const scope = queued.length ? api.host.scopeForResource?.(p.agentId) : null;
    return scope ? cacheScopeKey(scope) : undefined;
  });
  const outboxItems = queued.filter((item) => !item.scopeKey || item.scopeKey === outboxScope);
  const queuedCount = outboxItems.filter((item) => item.status === "queued").length;
  const outboxLabel = outboxItems.some((item) => item.status === "sending")
    ? "outbox.statusSending"
    : outboxItems.some((item) => item.status === "checking" || item.status === "unconfirmed")
      ? "turn.unknownBadge"
      : queuedCount
        ? "outbox.statusQueued"
        : "outbox.statusFailed";

  const [stopping, setStopping] = useState(false);
  useEffect(() => {
    if (!p.running) setStopping(false);
  }, [p.running]);

  const [configureError, setConfigureError] = useState<string | null>(null);
  const [permBusy, setPermBusy] = useState(false);
  const [switchingExecutor, setSwitchingExecutor] = useState<string | null>(null);
  const switchingExecutorRef = useRef(false);
  const [leadingCmd, setLeadingCmd] = useState<LeadingCommandState | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const [dragOverKind, setDragOverKind] = useState<null | "files" | "mention">(null);
  const touchDropLabel = useTouchDragSession((drag) => (drag?.overComposerTarget === p.target ? drag.dropLabel : null));
  const dragDepthRef = useRef(0);
  const recallIdxRef = useRef(-1);
  const isRecallingRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mentionPopRef = useRef<HTMLDivElement>(null);
  const mentionInteractingRef = useRef(false);
  const dismissedTriggerRef = useRef<string | null>(null);
  const editorTokensRef = useRef<Mention[]>([]);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const execChipRef = useRef<HTMLButtonElement>(null);
  const modelChipRef = useRef<ModelChipHandle>(null);
  const permBtnRef = useRef<HTMLButtonElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Reset transient editor/target state whenever target switches without unmount or draft clears.
  useEffect(() => {
    editorTokensRef.current = ui.getState().draftTokens[p.target] ?? [];
    recallIdxRef.current = -1;
    dismissedTriggerRef.current = null;
    setTrigger(null);
    setLeadingCmd(null);
    setPreviewMode(false);
    setConfigureError(null);
    setStopping(false);
    setSwitchingExecutor(null);
    switchingExecutorRef.current = false;
    setDragOverKind(null);
    dragDepthRef.current = 0;
  }, [p.target, ui]);

  useEffect(() => {
    if (!draft) {
      editorTokensRef.current = [];
      setLeadingCmd(null);
      setPreviewMode(false);
    }
  }, [draft]);

  useEffect(() => {
    if (!editorExpanded && previewMode) setPreviewMode(false);
  }, [editorExpanded, previewMode]);

  // Reset drag overlay if user cancels or drops outside the composer (only while visible).
  useEffect(() => {
    if (hidden) return;
    const clearDrag = () => {
      dragDepthRef.current = 0;
      setDragOverKind(null);
    };
    window.addEventListener("dragend", clearDrag);
    window.addEventListener("drop", clearDrag);
    return () => {
      window.removeEventListener("dragend", clearDrag);
      window.removeEventListener("drop", clearDrag);
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    };
  }, [hidden]);

  const fileSearch = useWorkspaceFiles(p.workspaceId, !hidden && trigger?.kind === "@");
  const { files } = fileSearch;

  const atOpen = !hidden && trigger?.kind === "@";
  const hashOrAtOpen = !hidden && (trigger?.kind === "@" || trigger?.kind === "#");

  const liveAllAgents = useHostTree((s) => (atOpen ? s.agents : null));
  const lastAllAgentsRef = useRef<readonly Agent[]>([]);
  if (liveAllAgents !== null) lastAllAgentsRef.current = liveAllAgents;
  const allAgents = atOpen ? (liveAllAgents ?? lastAllAgentsRef.current) : EMPTY_AGENTS;

  const liveAllExecutors = useHostTree((s) => (atOpen ? s.executors : null));
  const lastAllExecutorsRef = useRef<readonly ExecutorInfo[]>([]);
  if (liveAllExecutors !== null) lastAllExecutorsRef.current = liveAllExecutors;
  const allExecutors = atOpen ? (liveAllExecutors ?? lastAllExecutorsRef.current) : executors;

  const liveAllWorkspaces = useHostTree((s) => (atOpen ? s.workspaces : null));
  const lastAllWorkspacesRef = useRef<readonly Workspace[]>([]);
  if (liveAllWorkspaces !== null) lastAllWorkspacesRef.current = liveAllWorkspaces;
  const allWorkspaces = atOpen ? (liveAllWorkspaces ?? lastAllWorkspacesRef.current) : EMPTY_WORKSPACES;

  const liveCurrentWs = useHostTree((s) =>
    hidden || !p.workspaceId ? null : (s.workspaces.find((w) => w.id === p.workspaceId) ?? null),
  );
  const lastCurrentWsRef = useRef<Workspace | null>(null);
  if (!hidden) lastCurrentWsRef.current = liveCurrentWs;
  const currentWsObj = liveCurrentWs ?? lastCurrentWsRef.current ?? undefined;

  const allTerminals = useHostTree((s) => (atOpen ? s.terminals : undefined));
  const allBrowserSessions = useHostTree((s) => (atOpen ? s.browserSessions : undefined));
  const allComputerSessions = useHostTree((s) => (atOpen ? s.computerSessions : undefined));
  const liveCount = useHostTree((s) =>
    hidden || !p.agentId
      ? 0
      : liveSessionsForEntry(s.computerSessions, { workspaceId: p.workspaceId, agentId: p.agentId }).length,
  );

  const liveGitChangedFiles = useHostTree((s) =>
    hashOrAtOpen
      ? p.workspaceId
        ? (s.changesByWorkspace[p.workspaceId]?.data?.files ?? EMPTY_CHANGES)
        : EMPTY_CHANGES
      : null,
  );
  const lastGitChangedRef = useRef(EMPTY_CHANGES);
  if (liveGitChangedFiles !== null) lastGitChangedRef.current = liveGitChangedFiles;
  const gitChangedFiles = hashOrAtOpen ? (liveGitChangedFiles ?? lastGitChangedRef.current) : EMPTY_CHANGES;

  const changesLoadedForWs = useHostTree((s) => {
    if (!hashOrAtOpen) return false;
    const changes = p.workspaceId ? s.changesByWorkspace[p.workspaceId] : undefined;
    return !!changes && (changes.data !== null || changes.pending);
  });
  useEffect(() => {
    if (hashOrAtOpen && p.workspaceId && !changesLoadedForWs) {
      void api.host.loadWorkspaceChanges?.(p.workspaceId);
    }
  }, [api.host, changesLoadedForWs, hashOrAtOpen, p.workspaceId]);

  const slash = useSlashCommands(
    p.workspaceId,
    execId ?? undefined,
    p.agentId,
    exec,
    !hidden && (trigger?.kind === "/" || /^\s*\//.test(draft)),
  );
  useExecutorInventory(
    !hidden && (!!p.newDraft || exec?.readiness.status === "needs-login" || exec?.readiness.status === "not-installed"),
    execId ?? executors[0]?.id,
    undefined,
    exec?.readiness.status === "ready",
  );
  const catalog = useActiveExecutorCatalog(exec, !hidden, {
    hydrate: true,
  });
  useEnsureDeferredSnapshot(!hidden && (trigger?.kind === "/" || /^\s*\//.test(draft)));

  // Boost open file tabs and Git changed files in @ completion.
  const openFilePaths = useMemo(
    () => (openFilePathsKey ? new Set(openFilePathsKey.split("\0")) : EMPTY_STRING_SET),
    [openFilePathsKey],
  );

  const setPrefs = (patch: Partial<ComposerPrefs>) =>
    ui.getState().set((s) => ({ comp: { ...s.comp, [p.target]: { ...composerOf(s, p.target), ...patch } } }));

  const updatePermissionPrefs = (fn: (cur: PermissionPrefs) => PermissionPrefs) =>
    rememberHostPermission(api, t, permissionHostKey(api.host, { workspaceId: p.workspaceId }), fn);

  const updateComposerMemory = (fn: (cur: ComposerMemoryPrefs) => ComposerMemoryPrefs) =>
    saveComposerMemory(api, p.workspaceId, fn);

  const confirmFullAccessIfNeeded = () =>
    confirmHostFullAccess(api, t, permissionHostKey(api.host, { workspaceId: p.workspaceId }), permissionWorkspaceId);

  const setDraft = useCallback(
    (v: string, nextTokens?: Mention[]) =>
      ui.getState().set((s) => {
        const curDraft = s.drafts[p.target] ?? "";
        const curTokens = s.draftTokens[p.target] ?? EMPTY_TOKENS;
        const textChanged = curDraft !== v;
        const tokensChanged = nextTokens !== undefined && !sameMentionTokens(curTokens, nextTokens);
        if (!textChanged && !tokensChanged) return {};
        const patch: Partial<UiState> = {};
        if (textChanged) patch.drafts = { ...s.drafts, [p.target]: v };
        if (tokensChanged) {
          const map = { ...s.draftTokens };
          if (nextTokens.length === 0) delete map[p.target];
          else map[p.target] = nextTokens;
          patch.draftTokens = map;
        }
        return patch;
      }),
    [p.target, ui],
  );

  const updateMaterials = useCallback(
    (fn: (list: DraftMaterial[]) => DraftMaterial[]) =>
      ui.getState().set((s) => {
        const cur = s.draftMaterials[p.target] ?? EMPTY_MATERIALS;
        const next = fn(cur);
        if (cur.length > 0) {
          const nextBlobUrls = new Set<string>();
          for (const m of next) {
            if ((m.kind === "image" || m.kind === "capture") && m.localUrl?.startsWith("blob:")) {
              nextBlobUrls.add(m.localUrl);
            }
          }
          const removed = cur.filter(
            (m) =>
              (m.kind === "image" || m.kind === "capture") &&
              typeof m.localUrl === "string" &&
              m.localUrl.startsWith("blob:") &&
              !nextBlobUrls.has(m.localUrl),
          );
          if (removed.length > 0) revokeDraftMaterialUrls(removed);
        }
        const map = { ...s.draftMaterials };
        if (next.length === 0) delete map[p.target];
        else map[p.target] = next;
        return { draftMaterials: map };
      }),
    [p.target, ui],
  );

  const openingConversation = submission.pending?.command.type === "agent.create";
  const compactExpandStateRef = useRef<{
    visuallyCompact: boolean;
    restingCapsule: boolean;
    editorText: string;
  }>({
    visuallyCompact: false,
    restingCapsule: false,
    editorText: "",
  });
  const foldedCaretLock = useFoldedDraftCaretLock({
    isRestingCapsule: () => compactExpandStateRef.current.restingCapsule,
    getText: () => compactExpandStateRef.current.editorText,
    focusEnd: () => editorRef.current?.focus(),
  });
  const handleCompactExpand = useCallback(() => {
    if (!compactExpandStateRef.current.visuallyCompact) return;
    // Expanding a draft keeps the reading position. Send and Jump to latest
    // own navigation, including when viewing an older page of the conversation.
    foldedCaretLock.onExpand();
  }, [foldedCaretLock]);
  const { box, compact, expanded } = useCompactComposer(
    !hidden && !isTabletWeb && (!p.newDraft || openingConversation) && materials.length === 0,
    { onExpand: handleCompactExpand },
  );
  const captureExpandMotion = useExpandedSurfaceMotion(box, editorExpanded);
  const toggleEditorExpanded = useCallback(() => {
    captureExpandMotion();
    triggerHaptic(api.platform, api.ui, "selection");
    setEditorExpanded((v) => !v);
  }, [api.platform, api.ui, captureExpandMotion]);

  // Dismiss @mention / /skill popup only when tapping outside both the popup and the composer.
  useEffect(() => {
    if (!trigger) return;
    const onPointerDownOutside = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (mentionPopRef.current?.contains(target) || box.current?.contains(target)) return;
      mentionInteractingRef.current = false;
      setTrigger(null);
    };
    window.addEventListener("pointerdown", onPointerDownOutside, true);
    return () => window.removeEventListener("pointerdown", onPointerDownOutside, true);
  }, [trigger, box]);

  const how = busySendMode(busyPref, exec);
  const altHow = how === "steer" ? "queue" : gates.steer.enabled ? "steer" : null;

  const goalDraft = matchGoalDraft(draft, slash.commands);
  // A picked goal keeps the exact wire prefix in the persisted draft. Only the
  // objective is editable. Hand-typed commands retain the normal slash UI.
  const marker = draftTokens[0];
  const goalMode =
    goalDraft &&
    marker?.kind === "command" &&
    marker.ref === goalDraft.command.name &&
    marker.invokeText === `/${marker.ref}` &&
    draft.startsWith(`${marker.invokeText} `)
      ? marker
      : null;
  const editorText = goalMode ? draft.slice(goalMode.ref.length + 2) : draft;
  const editorMentions = useMemo(() => (goalMode ? draftTokens.slice(1) : draftTokens), [draftTokens, goalMode]);
  const enterGoal = (command: SlashCommand, objective: string) => {
    if (draft !== (api.ui.getState().drafts[p.target] ?? "")) return;
    const invokeText = `/${command.name}`;
    setLeadingCmd(null);
    setTrigger(null);
    setDraft(`${invokeText} ${objective}`, [
      { kind: "command", ref: command.name, label: command.name, invokeText },
      ...editorMentions,
    ]);
    editorRef.current?.focus();
  };
  const exitGoal = () => {
    setDraft(editorText, editorMentions);
    setTrigger(null);
    editorRef.current?.focus();
  };
  const resolvedLeading = useMemo(
    () => resolveLeadingSlashInvocation(draft, goalMode ? null : leadingCmd, slash.commands),
    [draft, goalMode, leadingCmd, slash.commands],
  );
  const armedCommand = resolvedLeading?.command ?? null;
  const nativeGoal = p.nativeGoal?.nativeId === p.nativeId ? p.nativeGoal : null;
  const activeGoalShelf = nativeGoal && nativeGoal.status !== "complete" ? nativeGoal : null;
  const goals = useGoalActions(p.agentId, p.nativeId, nativeGoal, { paneId: p.paneId, openOnRefresh: true });
  const confirmingGoal = useRef(false);
  const canRunArmed = Boolean(
    armedCommand &&
      !p.blocked &&
      (armedCommand.execution === "ui_control" || submission.live) &&
      (!p.running || armedCommand.execution === "ui_control" || armedCommand.availableWhileRunning !== false),
  );

  const hardBlocked = Boolean(p.blocked && !p.blocked.offlineQueueable);
  const touchMentionOver = !hardBlocked && touchDropLabel !== null;
  const dragOver = dragOverKind !== null || touchMentionOver;
  const hasUploading = materials.some(
    (m) =>
      ((m.kind === "image" || m.kind === "file") && m.status === "uploading") ||
      (m.kind === "capture" &&
        !m.ref &&
        !m.error &&
        !!m.localUrl?.startsWith("data:image/") &&
        gates.imageInput.enabled),
  );
  const hasUploadErr = materials.some((m) =>
    m.kind === "capture" ? Boolean(m.error) : (m.kind === "image" || m.kind === "file") && m.status === "error",
  );
  const hasUnrecoverableUploadErr = materials.some((m) =>
    m.kind === "capture"
      ? Boolean(m.error)
      : (m.kind === "image" || m.kind === "file") && m.status === "error" && !m.blobKey,
  );
  const hasSendablePayload = draft.trim().length > 0 || materials.some((m) => m.kind !== "context_bundle");
  const preparing = !submission.live && !hardBlocked && armedCommand?.execution !== "ui_control";
  // Keep empty composers stable during recovery. The original send or stop
  // control stays disabled until the Host is live again.
  const showPreparing = preparing && (storageIssue || hasSendablePayload || armedCommand);
  const goalToolsUnavailable = perm === "read-only" && goalDraft?.command.goalRequiresTools;
  const canSend =
    !preparingWorkspace &&
    !(goalMode && !editorText.trim()) &&
    !(goalToolsUnavailable && (goalMode || goalDraft.args === "resume")) &&
    !(armedCommand?.hostAction === "goal" && (goals.busy || submission.pending)) &&
    (canRunArmed ||
      (hasSendablePayload &&
        !hasUploading &&
        !hasUploadErr &&
        submission.live &&
        !submission.pending &&
        !p.blocked &&
        gates.send.enabled));

  // ── Attachment ingestion: images (with hash dedupe + LQIP + high-DPI thumb) & files ──
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const autoRetriedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const controllers = uploadControllersRef.current;
    const retried = autoRetriedRef.current;
    return () => {
      preparingTarget.current?.abort();
      retried.clear();
      if (controllers.size === 0) return;
      for (const ctrl of controllers.values()) ctrl.abort();
      // A closed conversation can reopen without reloading from disk. Persist
      // the same interruption marker that a reload uses, scoped to this target.
      if (ui.getState().draftMaterials[p.target]?.some((m) => controllers.has(m.id))) {
        updateMaterials((list) =>
          list.map((m) =>
            controllers.has(m.id) && (m.kind === "file" || m.kind === "image") && m.blobKey && !m.ref
              ? { ...m, status: "error", error: "Interrupted" }
              : m,
          ),
        );
      }
      controllers.clear();
    };
  }, [p.target, ui, updateMaterials]);

  const LOCAL_HASH_DEDUPE_MIN_BYTES = 4 * 1024 * 1024;
  type UploadMaterial = Extract<DraftMaterial, { kind: "image" | "file" | "capture" }>;
  const uploadMaterial = useCallback(
    async (mat: UploadMaterial, picked?: File) => {
      const matId = mat.id;
      const current = () =>
        ui
          .getState()
          .draftMaterials[p.target]?.some(
            (m) => m.id === matId && (m.kind === "capture" || m.kind === "image" || m.kind === "file") && !m.ref,
          );
      const connected = () =>
        (api.host.connectionForWorkspace?.(p.workspaceId) ?? api.host.getState().connection) === "live";
      if (!submission.live || !connected() || !current() || uploadControllersRef.current.has(matId)) return;
      const controller = new AbortController();
      uploadControllersRef.current.set(matId, controller);
      const { signal } = controller;
      const active = () => !signal.aborted && current();
      const blobKey = mat.kind === "capture" ? null : (mat.blobKey ?? `${blobPrefix}${p.target}:${matId}`);
      let releaseTransfer: (() => void) | undefined;
      let missing = false;
      try {
        if (mat.error) {
          updateMaterials((list) =>
            list.map((m) => {
              if (m.id !== matId || (m.kind !== "file" && m.kind !== "image" && m.kind !== "capture")) return m;
              const { error: _error, ...item } = m;
              return item.kind === "capture" ? item : { ...item, status: "uploading" };
            }),
          );
        }
        // Wait for a transfer slot before loading a persisted batch into memory,
        // converting a data URL, probing a hash or decoding an image.
        releaseTransfer = await attachmentTransfers.acquire(signal);
        if (!active()) return;
        let file = picked;
        if (!file && mat.kind !== "capture" && mat.blobKey) {
          const stored = await draftBlobStore.get(mat.blobKey);
          if (!active()) return;
          if (stored) file = new File([stored], mat.name, { type: mat.mime });
        }
        if (!file && mat.kind !== "file" && mat.localUrl?.startsWith("data:image/")) {
          file =
            mat.kind === "capture"
              ? dataUrlToFile(mat.localUrl, `${mat.name.replace(/[^a-zA-Z0-9._-]/g, "_") || "capture"}.png`)
              : dataUrlToFile(mat.localUrl, mat.name || "screenshot.png", mat.mime || "image/png");
        }
        if (!file) {
          missing = true;
          throw new Error(t("composer.attach.missing"));
        }

        if (mat.kind === "file") {
          if (file.size > MAX_FILE_UPLOAD_BYTES) throw new Error(t("composer.attach.tooLarge"));
          if (!connected()) return;
          const ref = await api.host.client.uploadAttachment?.(
            p.workspaceId,
            {
              data: file,
              name: file.name || "file",
              mime: file.type || "application/octet-stream",
              kind: "file",
            },
            signal,
          );
          if (!active()) return;
          if (!ref) throw new Error(t("media.loadFailed"));
          autoRetriedRef.current.delete(matId);
          updateMaterials((list) =>
            list.map((m) =>
              m.id === matId && m.kind === "file" ? { ...m, status: "ready", ref, refWorkspaceId: p.workspaceId } : m,
            ),
          );
          return;
        }

        const isLocal = isLocalMediaHost(api.host, p.workspaceId);
        const releaseProcessing = await reserveImageProcessing(
          file,
          tier === "mobile" || api.platform.kind === "mobile",
          signal,
        );
        let processed: Awaited<ReturnType<typeof processImageAttachment>>;
        try {
          if (!active()) return;
          const normalizedFile = await normalizePickedImageFile(file);
          if (!active()) return;
          processed = await processImageAttachment(normalizedFile, {
            skipThumbnail: shouldSkipClientThumbnail({ isLocalHost: isLocal, fileSize: normalizedFile.size }),
            mobileOptimize:
              mat.kind !== "capture" &&
              shouldMobileOptimizeUpload({
                fileSize: normalizedFile.size,
                thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
                platformKind: api.platform.kind,
                compactViewport: tier === "mobile",
                isLocalHost: isLocal,
              }),
          });
          if (!active()) return;
        } finally {
          releaseProcessing();
        }
        if (mat.kind === "image" && blobKey) {
          if (!mat.blobKey || processed.blob !== file) {
            void draftBlobStore.put(p.target, blobKey, processed.blob);
          }
          updateMaterials((list) =>
            list.map((m) =>
              m.id === matId && m.kind === "image"
                ? {
                    ...m,
                    mime: processed.mime,
                    size: processed.size,
                    width: processed.width,
                    height: processed.height,
                    sha256: processed.sha256,
                    lqip: processed.lqip,
                    blobKey,
                    status: "uploading",
                  }
                : m,
            ),
          );
        }
        if (!connected()) return;
        let ref: AttachmentRef | null = null;
        // The Host deduplicates on POST. Avoid the extra serial probe on small local media.
        if (
          mat.kind === "image" &&
          (!isLocal || processed.size > LOCAL_HASH_DEDUPE_MIN_BYTES) &&
          api.host.client.checkAttachmentByHash
        ) {
          ref = await api.host.client.checkAttachmentByHash(p.workspaceId, processed.sha256, signal).catch(() => null);
        }
        if (!active() || !connected()) return;
        if (!ref && api.host.client.uploadAttachment) {
          ref = await api.host.client.uploadAttachment(
            p.workspaceId,
            {
              data: processed.blob,
              name: processed.name,
              mime: processed.mime,
              kind: mat.kind === "capture" ? "browser_capture" : "image",
              sha256: processed.sha256,
              width: processed.width,
              height: processed.height,
              lqip: processed.lqip,
              thumb: processed.thumb,
            },
            signal,
          );
        }
        if (!active()) return;
        if (!ref) throw new Error(t("media.loadFailed"));
        autoRetriedRef.current.delete(matId);
        const uploaded = ref;
        updateMaterials((list) =>
          list.map((m) => {
            if (m.id !== matId) return m;
            if (m.kind === "image") return { ...m, status: "ready", ref: uploaded, refWorkspaceId: p.workspaceId };
            if (m.kind === "capture") return { ...m, ref: uploaded, refWorkspaceId: p.workspaceId };
            return m;
          }),
        );
      } catch (err) {
        if (!active()) return;
        const error = formatUserError(err, t);
        updateMaterials((list) =>
          list.map((m) => {
            if (m.id !== matId) return m;
            if (m.kind === "capture") return { ...m, error };
            if (m.kind !== "image" && m.kind !== "file") return m;
            const failed = { ...m, status: "error" as const, error };
            if (missing) delete failed.blobKey;
            return failed;
          }),
        );
      } finally {
        releaseTransfer?.();
        if (uploadControllersRef.current.get(matId) === controller) uploadControllersRef.current.delete(matId);
      }
    },
    [api.host, api.platform.kind, blobPrefix, p.target, p.workspaceId, submission.live, t, tier, ui, updateMaterials],
  );

  const ingestFiles = useCallback(
    (incoming: File[]) => {
      const additions: UploadMaterial[] = [];
      const picked: File[] = [];
      for (const file of incoming) {
        const isImg =
          file.type.startsWith("image/") ||
          isHeicImageFile(file) ||
          (!file.type && /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(file.name));
        if (isImg && !gates.imageInput.enabled) {
          api.overlays.toast(t("composer.attach.imageUnsupported"), { kind: "err" });
          continue;
        }
        if (!isImg && !gates.fileAttachment.enabled) {
          api.overlays.toast(t(gates.fileAttachment.reason ?? "composer.attach.fileUnsupported"), { kind: "err" });
          continue;
        }
        if (file.size > (isImg ? MAX_IMAGE_UPLOAD_BYTES : MAX_FILE_UPLOAD_BYTES)) {
          api.overlays.toast(t("composer.attach.tooLarge"), { kind: "err" });
          continue;
        }
        const id = newId("mat");
        const blobKey = `${blobPrefix}${p.target}:${id}`;
        // The source must already be recoverable when the user switches tabs
        // while this file is still waiting for its first slot.
        void draftBlobStore.put(p.target, blobKey, file);
        picked.push(file);
        if (isImg) {
          const localUrl = typeof URL !== "undefined" && URL.createObjectURL ? URL.createObjectURL(file) : "";
          additions.push({
            id,
            kind: "image",
            name: file.name || "image.png",
            mime: file.type || "image/png",
            size: file.size,
            localUrl,
            blobKey,
            status: "uploading",
          });
        } else {
          additions.push({
            id,
            kind: "file",
            name: file.name || "attachment",
            mime: file.type || "application/octet-stream",
            size: file.size,
            blobKey,
            status: "uploading",
          });
        }
      }
      if (additions.length === 0) return;
      updateMaterials((list) => [...list, ...additions]);
      for (const [i, mat] of additions.entries()) void uploadMaterial(mat, picked[i]);
    },
    [
      api.overlays,
      gates.fileAttachment.enabled,
      gates.fileAttachment.reason,
      gates.imageInput.enabled,
      blobPrefix,
      p.target,
      t,
      updateMaterials,
      uploadMaterial,
    ],
  );

  const snapScreen = useCallback(
    async (mode: "screen" | "window") => {
      const capture = api.platform.desktop?.captureScreen;
      if (!capture) return;
      if (!gates.imageInput.enabled) {
        api.overlays.toast(t(gates.imageInput.reason ?? "composer.attach.imageUnsupported"), { kind: "err" });
        return;
      }
      try {
        const captured = await capture(mode);
        if (!captured?.dataUrl?.startsWith("data:image/")) {
          api.overlays.toast(t("composer.attach.captureFailed"), { kind: "err" });
          return;
        }
        const fileName = captured.name || `${mode === "window" ? "window" : "screen"}-${Date.now()}.png`;
        const file = dataUrlToFile(captured.dataUrl, fileName, "image/png");
        ingestFiles([file]);
      } catch (err) {
        const reason = formatUserError(err, t);
        api.overlays.toast(
          reason ? t("composer.attach.captureFailedReason", { message: reason }) : t("composer.attach.captureFailed"),
          { kind: "err" },
        );
      }
    },
    [api.overlays, api.platform.desktop, gates.imageInput.enabled, gates.imageInput.reason, ingestFiles, t],
  );

  const removeMaterial = useCallback(
    (mat: DraftMaterial) => {
      const ctrl = uploadControllersRef.current.get(mat.id);
      if (ctrl) {
        ctrl.abort();
        uploadControllersRef.current.delete(mat.id);
      }
      if ((mat.kind === "image" || mat.kind === "file") && mat.blobKey) {
        void draftBlobStore.remove(mat.blobKey);
      }
      updateMaterials((list) => list.filter((m) => m.id !== mat.id));
    },
    [updateMaterials],
  );

  // Rehydrate crisp image preview URLs from IndexedDB DraftBlobStore or Host thumb (for quoted refs),
  // and upload inline data:image/* browser captures so annotated screenshots reach multimodal Agents.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // A hidden tab can blur after the visible-only drag effect has detached.
      if (blurTimerRef.current !== null) clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    };
  }, []);
  const rehydratingRef = useRef<Set<string>>(new Set());
  const failedRehydrateRef = useRef<Set<string>>(new Set());
  const [brokenThumbUrls, setBrokenThumbUrls] = useState<ReadonlySet<string>>(() => new Set());
  const markThumbBroken = useCallback((url: string) => {
    if (!url) return;
    setBrokenThumbUrls((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  }, []);
  useEffect(() => {
    const activeIds = new Set(materials.map((m) => m.id));
    // Replacing or undoing a draft can remove files without clicking a chip.
    for (const [id, controller] of uploadControllersRef.current) {
      if (!activeIds.has(id) && !ui.getState().draftMaterials[p.target]?.some((m) => m.id === id)) {
        controller.abort();
        uploadControllersRef.current.delete(id);
      }
    }
    for (const id of autoRetriedRef.current) if (!activeIds.has(id)) autoRetriedRef.current.delete(id);
    for (const id of failedRehydrateRef.current) {
      if (!activeIds.has(id)) failedRehydrateRef.current.delete(id);
    }
    for (const mat of materials) {
      if (mat.kind === "image") {
        // Upload pre-seeded inline data:image/* attachments (e.g. Desktop Quick Entry screenshot capture).
        if (
          !mat.ref &&
          !mat.blobKey &&
          mat.status === "uploading" &&
          mat.localUrl?.startsWith("data:image/") &&
          !rehydratingRef.current.has(mat.id)
        ) {
          rehydratingRef.current.add(mat.id);
          if (!gates.imageInput.enabled) {
            updateMaterials((list) =>
              list.map((m) =>
                m.id === mat.id && m.kind === "image"
                  ? { ...m, status: "error", error: t(gates.imageInput.reason ?? "composer.attach.imageUnsupported") }
                  : m,
              ),
            );
            rehydratingRef.current.delete(mat.id);
            continue;
          }
          void uploadMaterial(mat).finally(() => rehydratingRef.current.delete(mat.id));
          continue;
        }
        const needsUpgrade = !mat.localUrl || (!!mat.lqip && mat.localUrl === mat.lqip);
        if (!needsUpgrade || rehydratingRef.current.has(mat.id) || failedRehydrateRef.current.has(mat.id)) continue;
        if (mat.blobKey) {
          rehydratingRef.current.add(mat.id);
          void draftBlobStore
            .get(mat.blobKey)
            .then((blob) => {
              if (!mountedRef.current || typeof URL === "undefined" || !URL.createObjectURL) return;
              if (!blob) {
                failedRehydrateRef.current.add(mat.id);
                return;
              }
              const nextUrl = URL.createObjectURL(blob);
              let applied = false;
              updateMaterials((list) =>
                list.map((m) => {
                  if (m.id === mat.id && m.kind === "image" && (!m.localUrl || m.localUrl === m.lqip)) {
                    applied = true;
                    return { ...m, localUrl: nextUrl };
                  }
                  return m;
                }),
              );
              if (!applied) URL.revokeObjectURL(nextUrl);
            })
            .catch(() => {
              failedRehydrateRef.current.add(mat.id);
            })
            .finally(() => {
              rehydratingRef.current.delete(mat.id);
            });
        } else if (mat.ref && api.host.client.readAttachment) {
          rehydratingRef.current.add(mat.id);
          const preferFull = shouldLoadFullInlineAttachment({
            isLocalHost: isLocalMediaHost(api.host, mat.ref.id),
            saveData: isSaveDataEnabled(),
            sizeBytes: mat.ref.size ?? mat.size,
            width: mat.ref.width ?? mat.width,
            height: mat.ref.height ?? mat.height,
          });
          void api.host.client
            .readAttachment(mat.ref.id, { variant: preferFull ? "full" : "thumb" })
            .then((blob) => {
              if (!mountedRef.current || typeof URL === "undefined" || !URL.createObjectURL) return;
              const nextUrl = URL.createObjectURL(blob);
              let applied = false;
              updateMaterials((list) =>
                list.map((m) => {
                  if (m.id === mat.id && m.kind === "image" && (!m.localUrl || m.localUrl === m.lqip)) {
                    applied = true;
                    return { ...m, localUrl: nextUrl };
                  }
                  return m;
                }),
              );
              if (!applied) URL.revokeObjectURL(nextUrl);
            })
            .catch(() => {
              failedRehydrateRef.current.add(mat.id);
            })
            .finally(() => {
              rehydratingRef.current.delete(mat.id);
            });
        }
      } else if (
        mat.kind === "capture" &&
        !mat.ref &&
        mat.localUrl?.startsWith("data:image/") &&
        gates.imageInput.enabled &&
        !mat.error &&
        !rehydratingRef.current.has(mat.id)
      ) {
        rehydratingRef.current.add(mat.id);
        void uploadMaterial(mat).finally(() => rehydratingRef.current.delete(mat.id));
      }
    }
  }, [
    api.host,
    gates.imageInput.enabled,
    gates.imageInput.reason,
    materials,
    p.target,
    ui,
    t,
    updateMaterials,
    uploadMaterial,
  ]);

  // Files picked offline are local drafts. An upload that already failed needs an explicit retry.
  const prevLiveRef = useRef(submission.live);
  useEffect(() => {
    const recovered = !prevLiveRef.current && submission.live;
    prevLiveRef.current = submission.live;
    if (recovered) autoRetriedRef.current.clear();
    if (!submission.live) return;
    for (const mat of materials) {
      if ((mat.kind !== "image" && mat.kind !== "file") || mat.ref || !mat.blobKey) continue;
      // Stashed and moved drafts can arrive while a file was queued on a different composer.
      if (uploadControllersRef.current.has(mat.id)) continue;
      const shouldResume = mat.status === "uploading" || (mat.status === "error" && mat.error === "Interrupted");
      if (!shouldResume || autoRetriedRef.current.has(mat.id)) continue;
      autoRetriedRef.current.add(mat.id);
      void uploadMaterial(mat);
    }
  }, [materials, uploadMaterial, submission.live]);

  const expandSnippetToEditor = useCallback(
    (mat: Extract<DraftMaterial, { kind: "snippet" }>) => {
      editorRef.current?.insertText(mat.content);
      updateMaterials((list) => list.filter((m) => m.id !== mat.id));
    },
    [updateMaterials],
  );

  const handlePasteLongText = useCallback(
    (text: string, meta?: LongPasteClassification): boolean => {
      const lineCount = meta?.lineCount ?? text.split("\n").length;
      const pasteKind = meta?.kind ?? "text";
      const pasteMode: "text" | "code" = pasteKind === "code" || pasteKind === "log" ? "code" : "text";
      const chipKey =
        pasteKind === "code"
          ? "composer.pasteChipCode"
          : pasteKind === "log"
            ? "composer.pasteChipLog"
            : "composer.pasteChip";
      updateMaterials((list) => [
        ...list,
        {
          id: newId("paste"),
          kind: "snippet",
          name: t(chipKey, { lines: lineCount }),
          content: text,
          lineCount,
          collapsiblePaste: true,
          pasteMode,
          ...(meta?.lang ? { lang: meta.lang } : {}),
        },
      ]);
      return true;
    },
    [t, updateMaterials],
  );

  const clearComposerDraft = () => {
    editorRef.current?.clear();
    setDraft("", []);
    setLeadingCmd(null);
    setPreviewMode(false);
    editorTokensRef.current = [];
    setTrigger(null);
  };

  // ── Shared Multi-Host Voice Dictation (Host offline Sherpa/Whisper STT + Web fallback) ──
  const appendDictatedText = useCallback(
    (incoming: string) => {
      const trimmed = incoming.trim();
      if (!trimmed) return;
      const cur = ui.getState().drafts[p.target] ?? "";
      const spacer = cur.length > 0 && !/\s$/.test(cur) ? " " : "";
      if (editorRef.current) {
        editorRef.current.focus();
        editorRef.current.insertText(`${spacer}${trimmed}`);
      } else {
        setDraft(`${cur}${spacer}${trimmed}`);
      }
    },
    [p.target, setDraft, ui],
  );

  const voiceDictation = useVoiceDictation({
    targetKey: p.target,
    workspaceId: p.workspaceId,
    disabled: hardBlocked,
    prewarm: !hidden,
    onCommitText: appendDictatedText,
  });

  const [launchingLive, setLaunchingLive] = useState(false);
  const launchingLiveRef = useRef(false);
  // The menu and the lazy import can outlive a pane or its Host binding.
  const liveOrigin =
    !hidden && !hardBlocked && submission.live && (!api.host.directory || source) && hostCanControlComputer(source)
      ? [p.target, p.workspaceId, p.agentId, p.paneId, source?.key, source?.reference].join("\0")
      : null;
  const liveOriginRef = useRef(liveOrigin);
  liveOriginRef.current = liveOrigin;
  const handleLiveEntry = useCallback(
    async (anchor: HTMLElement) => {
      if (!liveOrigin || launchingLiveRef.current) return;
      launchingLiveRef.current = true;
      setLaunchingLive(true);
      const origin = api.activeKey();
      const destination = api.ui.getState().dest;
      try {
        const { openLiveEntry } = await import("../computer/LiveEntry.tsx");
        if (
          !mountedRef.current ||
          liveOrigin !== liveOriginRef.current ||
          api.activeKey() !== origin ||
          api.ui.getState().dest !== destination
        )
          return;
        // Freeze only the chosen launch configuration. Opening Live neither
        // consumes the draft nor submits its text, files or mentions.
        const template =
          !p.agentId && !p.beforeSend && execId && p.workspaceId
            ? p.prepareSend(
                {
                  text: "",
                  mentions: [],
                  how: "steer",
                  prefs: {
                    ...prefs,
                    executor: execId,
                    model: model.modelId,
                    effort: model.effort,
                    fast: fastActive,
                    perm,
                  },
                },
                newCommandId(),
              )
            : null;
        const liveDraft =
          template?.type === "agent.create" && template.workspaceId === p.workspaceId
            ? (({
                type: _,
                commandId: _id,
                browserSessionId: _browser,
                computerSessionId: _session,
                attachments: _attachments,
                carriedContext: _context,
                ...rest
              }) => rest)(template)
            : null;
        // The popover item is gone. Give the dialog a stable return target.
        if (anchor.isConnected) anchor.focus({ preventScroll: true });
        openLiveEntry(api, {
          workspaceId: p.workspaceId || api.ui.getState().ws || null,
          ...(p.agentId ? { agentId: p.agentId } : {}),
          ...(liveDraft ? { liveDraft } : {}),
          ...(source?.key ? { hostKey: source.key } : {}),
          ...(p.paneId ? { paneId: p.paneId } : {}),
          beside: false,
        });
      } catch (err) {
        if (mountedRef.current) api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        launchingLiveRef.current = false;
        if (mountedRef.current) setLaunchingLive(false);
      }
    },
    [
      api,
      liveOrigin,
      p.paneId,
      p.workspaceId,
      p.agentId,
      p.beforeSend,
      p.prepareSend,
      execId,
      prefs,
      model.modelId,
      model.effort,
      fastActive,
      perm,
      source,
      t,
    ],
  );

  // ── Send flow (routes Host actions & linked UI controls, or submits text + mentions + attachments) ──
  const send = async (override?: "queue" | "steer") => {
    if (preparing) {
      if (hasSendablePayload) setAttemptedTarget(p.target);
      return;
    }
    if (!canSend || !execId || preparingTarget.current) return;
    if (voiceDictation.phase === "listening") {
      voiceDictation.finish();
      return;
    }
    if (voiceDictation.phase === "starting" || voiceDictation.phase === "transcribing") return;

    const trimmedSlash = draft.trim();
    // Native command-only runtimes accept different stop verbs. Staging never sends
    // anything. Confirm at submit time, including keyboard and pasted commands.
    if (shouldConfirmGoalStop(trimmedSlash, slash.commands)) {
      if (confirmingGoal.current) return;
      confirmingGoal.current = true;
      try {
        const ok = await api.overlays.confirm({
          title: t("goal.clear"),
          body: nativeGoal?.objective ?? trimmedSlash,
          ok: t("common.clear"),
          danger: true,
        });
        if (!ok || api.ui.getState().drafts[p.target] !== draft) return;
      } finally {
        confirmingGoal.current = false;
      }
    }
    if (p.onWorktreeTransfer && (trimmedSlash === "/worktree" || trimmedSlash.startsWith("/worktree "))) {
      clearComposerDraft();
      p.onWorktreeTransfer();
      return;
    }

    if (resolvedLeading) {
      const { command, args } = resolvedLeading;
      if (command.execution === "ui_control") {
        triggerHaptic(api.platform, api.ui, "selection");
        if (command.id === "ui:agent" || command.name === "agent") {
          clearComposerDraft();
          const needle = args.trim().toLowerCase();
          if (needle && !p.fixedExecutor) {
            const readyList = executors.filter(
              (ex) => ex.readiness.status === "ready" || ex.readiness.status === "partial",
            );
            const exact =
              readyList.find(
                (ex) =>
                  ex.id.toLowerCase() === needle ||
                  (rawExecutorKey(ex.id)?.toLowerCase() ?? "") === needle ||
                  ex.name.toLowerCase() === needle,
              ) ??
              readyList.find((ex) => ex.name.toLowerCase().includes(needle) || ex.id.toLowerCase().includes(needle));
            if (exact && exact.id !== execId) {
              handlePickExecutor(exact);
              return;
            }
          }
          requestAnimationFrame(() => execChipRef.current?.click());
          return;
        }
        if (command.uiControl === "model") {
          const hit = args ? matchModelArg(exec, args) : null;
          clearComposerDraft();
          if (hit) {
            const matchedOpt = exec?.readiness.models.find((m) => m.id === hit.modelId);
            if (exec && matchedOpt) {
              const tier = resolveModelSwitchTier({
                prefs: readComposerMemory(api, p.workspaceId),
                exec,
                nextModel: matchedOpt,
                currentModelId: selection.model,
                currentEffort: selection.effort,
                currentFast: fastActive,
                workspaceId: p.workspaceId,
              });
              await configure({
                model: hit.modelId,
                effort: tier.effort,
                ...(exec.capabilities.fastTier ? { fast: tier.fast } : {}),
              });
            } else {
              await configure({ model: hit.modelId, effort: hit.defaultEffort });
            }
            api.overlays.toast(t("composer.slash.modelSwitched", { label: hit.label }), { kind: "ok" });
          } else {
            requestAnimationFrame(() =>
              modelChipRef.current?.open({ view: "browse", ...(args ? { query: args } : {}) }),
            );
          }
          return;
        }
        if (command.uiControl === "effort") {
          const dynamicEfforts = Boolean(
            exec?.capabilities.modelEffortOptions &&
              !modelHasKnownEfforts(model.model) &&
              p.workspaceId &&
              model.modelId,
          );
          let efforts = model.model?.efforts ?? [];
          let hit = args ? matchEffortArg(efforts, args) : null;
          clearComposerDraft();
          if (!hit && dynamicEfforts && args && api.host.client.modelEffortOptions && exec && model.modelId) {
            const loaded = await api.host.client
              .modelEffortOptions(p.workspaceId, exec.id, model.modelId)
              .catch(() => null);
            if (loaded) {
              efforts = loaded.efforts;
              hit = matchEffortArg(efforts, args);
            }
          }
          if (hit) {
            const changed = await configure({ effort: hit });
            if (!changed?.error && (!changed?.effortEffect || changed.effortEffect === "applied"))
              api.overlays.toast(t("composer.slash.effortSwitched", { label: effortLabel(t, hit) }), { kind: "ok" });
          } else if (efforts.length > 1 || (dynamicEfforts && !args)) {
            requestAnimationFrame(() => modelChipRef.current?.open({ view: "effort" }));
          } else {
            api.overlays.toast(t("composer.slash.effortUnsupported"), { kind: "info" });
          }
          return;
        }
        if (command.uiControl === "fast") {
          if (!modelSupportsFast(exec, model.model)) {
            api.overlays.toast(t("composer.slash.fastUnsupported"), { kind: "info" });
            clearComposerDraft();
            return;
          }
          const nextFast = parseFastArg(args, fastActive);
          clearComposerDraft();
          if (nextFast !== null) {
            await configure({ fast: nextFast });
            api.overlays.toast(t(nextFast ? "composer.slash.fastOn" : "composer.slash.fastOff"), { kind: "ok" });
          }
          return;
        }
        if (command.uiControl === "permissions") {
          const nextPerm = parsePermissionArg(args);
          if (nextPerm) {
            if (!gates.permission[nextPerm].enabled) {
              api.overlays.toast(t(gates.permission[nextPerm].reason ?? "composer.perm.unsupported"), { kind: "err" });
              return;
            }
            if (nextPerm === "full") {
              const ok = await confirmFullAccessIfNeeded();
              if (!ok) return;
            }
            clearComposerDraft();
            if (p.onConfigure) {
              await configure({ perm: nextPerm }, { notifyPerm: true });
            } else {
              await configure({ perm: nextPerm });
              api.overlays.toast(t("composer.slash.permSwitched", { label: t(`perm.${nextPerm}`) }), { kind: "ok" });
            }
          } else {
            clearComposerDraft();
            requestAnimationFrame(() => permBtnRef.current?.click());
          }
          return;
        }
        if (command.uiControl === "context") {
          clearComposerDraft();
          api.openTab(contextKey(p.agentId ?? p.workspaceId), {
            dest: "workbench",
            beside: p.paneId ? { paneId: p.paneId } : true,
          });
          return;
        }
      }

      if (command.execution === "host_action") {
        if (p.running && command.availableWhileRunning === false) {
          api.overlays.toast(t("composer.trigger.waitIdle"), { kind: "info" });
          return;
        }
        triggerHaptic(api.platform, api.ui, "light");
        if (command.hostAction === "compact") {
          if (p.onCompact) {
            clearComposerDraft();
            await p.onCompact(args || undefined);
          }
          return;
        }
        if (command.hostAction === "goal") {
          const action = goalMode ? { kind: "set" as const, objective: args.trim() } : parseGoalAction(args);
          if (
            !exec?.capabilities.goals ||
            materials.length ||
            (!p.agentId && action.kind !== "set") ||
            (action.kind === "set" && action.objective.length > 16_000)
          ) {
            api.overlays.toast(t(!p.agentId && action.kind !== "set" ? "goal.enter" : "goal.textOnly"), {
              kind: "err",
            });
            return;
          }
          if (p.agentId) {
            const accepted = await goals.run(action);
            if (accepted && (api.ui.getState().drafts[p.target] ?? "") === draft) clearComposerDraft();
            return;
          }
        }
        if (command.hostAction === "review") {
          if (p.onReview) {
            clearComposerDraft();
            const err = await p.onReview(parseReviewTarget(args));
            if (err) api.overlays.toast(err, { kind: "err" });
          }
          return;
        }
        if (command.hostAction === "fork") {
          if (p.onFork) {
            clearComposerDraft();
            const err = await p.onFork(args || undefined);
            if (err) api.overlays.toast(err, { kind: "err" });
          }
          return;
        }
        if (command.hostAction === "reset_session") {
          if (p.onResetSession) {
            const ok = await api.overlays.confirm({
              title: t("composer.slash.clearConfirmTitle"),
              body: t("composer.slash.clearConfirmBody"),
              ok: t("composer.slash.clearConfirmOk"),
              danger: true,
            });
            if (!ok) return;
            clearComposerDraft();
            const err = await p.onResetSession();
            if (err) api.overlays.toast(err, { kind: "err" });
          }
          return;
        }
        if (command.hostAction === "rename") {
          if (p.onRename) {
            if (args) {
              clearComposerDraft();
              const err = await p.onRename(args);
              if (err) api.overlays.toast(err, { kind: "err" });
            } else {
              const onRename = p.onRename;
              clearComposerDraft();
              formDialog(api.overlays, {
                title: t("composer.slash.renameTitle"),
                ok: t("common.save"),
                fields: [{ id: "title", label: t("composer.slash.renameLabel") }],
                submit: async (v) => {
                  const next = v.title?.trim();
                  if (!next) return { field: "title", message: t("composer.slash.renameRequired") };
                  const err = await onRename(next);
                  return err ? { field: "_", message: err } : null;
                },
              });
            }
          }
          return;
        }
        if (command.uiControl === "context") {
          clearComposerDraft();
          api.openTab(contextKey(p.agentId ?? p.workspaceId), {
            dest: "workbench",
            beside: p.paneId ? { paneId: p.paneId } : true,
          });
          return;
        }
      }
    }

    const isGenuiShortcut = resolvedLeading?.command.id === "host:genui";
    const genuiTopic = isGenuiShortcut ? resolvedLeading.args.trim() : "";
    const startAsGoal = resolvedLeading?.command.hostAction === "goal" && !p.agentId;
    const rawText = startAsGoal
      ? `/goal ${goalMode ? resolvedLeading.args.trim() : resolvedLeading.args.trim().replace(/^--\s+/, "")}`
      : isGenuiShortcut
        ? genuiTopic
          ? t("composer.slash.genui.promptWithTopic", { topic: genuiTopic })
          : t("composer.slash.genui.prompt")
        : draft.trim();
    const snippetBlocks: string[] = [];
    let carriedContext: SendRequest["carriedContext"] = null;

    for (const mat of materials) {
      if (mat.kind === "context_bundle") {
        if (!carriedContext) {
          carriedContext = {
            sourceAgentId: mat.sourceAgentId,
            upToTurnId: mat.upToTurnId ?? null,
            preset: mat.preset,
            markdownOverride: mat.markdown,
          };
        }
      } else if (mat.kind === "capture") {
        if (mat.url || mat.selector || mat.note) {
          const parts = [
            mat.name,
            mat.url ? `URL: ${mat.url}` : "",
            mat.selector ? `Selector: ${mat.selector}` : "",
            mat.note ?? "",
          ].filter(Boolean);
          snippetBlocks.push(parts.join("\n"));
        }
      } else if (mat.kind === "snippet") {
        snippetBlocks.push(formatSnippetForPrompt(mat));
      }
    }

    const composedText = [rawText, ...snippetBlocks].filter(Boolean).join("\n\n");
    const knownSlash = slash.commands.map((c) => ({
      name: c.name,
      ...(c.displayName ? { title: c.displayName } : {}),
      ...(c.invokeText ? { invokeText: c.invokeText } : {}),
      kind: (c.behavior === "arm_command" ? "command" : "skill") as "command" | "skill",
    }));
    const hostNow = api.host.getState();
    const parsedMentions = fileMentions(composedText, files, hostNow.agents, hostNow.workspaces, knownSlash);
    const mergedMentions = new Map<string, Mention>();
    const liveEditorTokens = editorRef.current ? editorRef.current.getTokens() : editorTokensRef.current;
    editorTokensRef.current = liveEditorTokens;
    for (const m of liveEditorTokens) {
      if (isGenuiShortcut && m.kind === "command" && (m.ref === "genui" || m.ref === "visual" || m.ref === "chart")) {
        continue;
      }
      mergedMentions.set(`${m.kind}:${m.ref}`, m);
    }
    for (const m of parsedMentions) mergedMentions.set(`${m.kind}:${m.ref}`, m);

    recallIdxRef.current = -1;
    const materialIds = materials.map((m) => m.id);

    triggerHaptic(api.platform, api.ui, "light");
    let overrideWorkspaceId: string | undefined;
    let sendMaterials = materials;
    if (p.beforeSend || (p.newDraft && materials.some((m) => needsAttachmentCopy(m, p.workspaceId)))) {
      const controller = new AbortController();
      preparingTarget.current = controller;
      setPreparingWorkspace(true);
      submission.setError(null);
      const unchanged = () => {
        const latest = ui.getState();
        return (
          !controller.signal.aborted &&
          (latest.drafts[p.target] ?? "") === draft &&
          (latest.draftMaterials[p.target] ?? EMPTY_MATERIALS) === sendMaterials &&
          (latest.comp[p.target]?.workspaceId ?? p.workspaceId) === (overrideWorkspaceId ?? p.workspaceId)
        );
      };
      try {
        if (!unchanged()) return;
        // Remember the origin of quoted or older uploads before creation switches the draft's workspace.
        if (p.beforeSend && materials.some((m) => "ref" in m && m.ref && !m.refWorkspaceId)) {
          sendMaterials = materials.map((m) =>
            "ref" in m && m.ref && !m.refWorkspaceId ? { ...m, refWorkspaceId: p.workspaceId } : m,
          );
          updateMaterials(() => sendMaterials);
        }
        const pre = await p.beforeSend?.run(composedText);
        if (pre?.cancel) return;
        overrideWorkspaceId = pre?.workspaceId;
        if (!unchanged()) return;
        const destination = overrideWorkspaceId ?? p.workspaceId;
        if (sendMaterials.some((m) => needsAttachmentCopy(m, destination))) {
          const copied = await copyDraftAttachments(
            api.host.client,
            sendMaterials,
            destination,
            controller.signal,
            t("composer.attach.missing"),
          );
          if (!unchanged()) return;
          sendMaterials = copied;
          updateMaterials(() => copied);
        }
      } catch (error) {
        if (unchanged()) submission.setError({ message: formatUserError(error, t), unknown: false });
        controller.abort();
        return;
      } finally {
        preparingTarget.current = null;
        setPreparingWorkspace(false);
      }
    }
    const attachments = sendMaterials.flatMap((m) => ("ref" in m && m.ref ? [m.ref] : []));
    if (!execId) return;
    const resolvedExecId = execId;
    void submission.submit(
      (commandId) =>
        p.prepareSend(
          {
            text: composedText,
            ...(startAsGoal ? { startAsGoal: true } : {}),
            mentions: [...mergedMentions.values()],
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(carriedContext ? { carriedContext } : {}),
            how: override ?? how,
            ...(overrideWorkspaceId ? { overrideWorkspaceId } : {}),
            prefs: {
              ...prefs,
              executor: resolvedExecId,
              model: selection.model,
              effort: selection.effort,
              fast: fastActive,
              perm,
            },
          },
          commandId,
        ),
      { rawDraft: rawText, materialIds, beforeAccept: p.beforeAccept },
    );
  };

  // ── Unified fuzzy trigger candidates (@, /, #) ──
  const linkedControl = useMemo<LinkedControlState>(
    () => ({
      execLabel: exec?.name ?? execId ?? null,
      modelLabel: model.model?.label ?? (model.modelId ? t("model.unknown") : t("model.defaultBadge")),
      effortLabel: model.effort ? effortLabel(t, model.effort) : null,
      fast: fastActive,
      perm,
      permLabel: t(`perm.${perm}`),
    }),
    [exec?.name, execId, fastActive, model.effort, model.model?.label, model.modelId, perm, t],
  );

  const {
    sections: triggerSections,
    flat: filtered,
    totalAvailable,
  } = useComposerTriggers({
    // A leading slash in the objective is already inside a command.
    trigger: goalMode && trigger?.atStart ? { ...trigger, atStart: false } : trigger,
    t,
    workspaceId: p.workspaceId,
    currentAgentId: p.agentId,
    files,
    openFilePaths,
    gitChangedFiles,
    allAgents,
    allExecutors,
    allWorkspaces,
    allTerminals,
    allBrowserSessions,
    allComputerSessions,
    currentWsObj,
    slashCommands: slash.commands,
    exec,
    running: p.running,
    hasConversation: Boolean(p.agentId),
    linkedControl,
  });

  const pickCandidate = (cand: TriggerCandidate) => {
    if (!trigger) return;
    if (cand.disabledReason) {
      api.overlays.toast(cand.disabledReason, { kind: "info" });
      return;
    }
    if (!goalMode && trigger.atStart && cand.slashCommand && isGoalCommand(cand.slashCommand)) {
      enterGoal(cand.slashCommand, draft.slice(trigger.to - 1).trimStart());
      return;
    }
    if (cand.slashCommand?.uiControl === "context") {
      clearComposerDraft();
      api.openTab(contextKey(p.agentId ?? p.workspaceId), {
        dest: "workbench",
        beside: p.paneId ? { paneId: p.paneId } : true,
      });
      return;
    }
    if (cand.slashCommand?.behavior === "arm_command") {
      editorRef.current?.armCommand(
        {
          kind: "command",
          ref: cand.ref,
          label: cand.label,
          token: cand.token,
          ...(cand.invokeText ? { invokeText: cand.invokeText } : {}),
          argumentHint: cand.argumentHint ?? null,
          commandId: cand.slashCommand.id,
        },
        { from: trigger.from, to: trigger.to },
      );
    } else {
      editorRef.current?.insertToken(
        {
          kind: cand.kind,
          ref: cand.ref,
          label: cand.label,
          token: cand.token,
          ...(cand.invokeText ? { invokeText: cand.invokeText } : {}),
          ...(cand.gitStatus ? { gitStatus: cand.gitStatus } : {}),
        },
        { from: trigger.from, to: trigger.to },
      );
    }
    setTrigger(null);
  };

  const [pendingSelection, setPendingSelection] = useState<{
    agentId: string | undefined;
    workspaceId: string;
    executor: string;
    model: string | null;
    effort: string | null;
    fast: boolean | undefined;
  } | null>(null);
  const pending =
    pendingSelection &&
    pendingSelection.agentId === p.agentId &&
    pendingSelection.workspaceId === p.workspaceId &&
    pendingSelection.executor === execId
      ? pendingSelection
      : null;
  const configure = async (
    c: Partial<{
      executor?: string;
      model: string | null;
      effort: string | null;
      perm: PermissionMode;
      fast?: boolean;
    }>,
    opts?: { notifyPerm?: boolean },
  ) => {
    const resolvedFast = c.fast ?? pending?.fast ?? p.current?.fast;
    const next = {
      ...(c.executor ? { executor: c.executor } : {}),
      model: pending ? pending.model : selection.model,
      effort: pending ? pending.effort : selection.effort,
      perm,
      ...c,
      ...(resolvedFast !== undefined ? { fast: resolvedFast } : {}),
    };
    const touchedModelOrTier = c.model !== undefined || c.effort !== undefined || c.fast !== undefined;
    if (p.onConfigure) {
      if (c.perm) setPermBusy(true);
      const optimistic =
        touchedModelOrTier && !c.executor && execId
          ? {
              agentId: p.agentId,
              workspaceId: p.workspaceId,
              executor: execId,
              model: next.model,
              effort: next.effort,
              fast: next.fast,
            }
          : null;
      if (optimistic) setPendingSelection(optimistic);
      let raw: string | null | ConfigureOutcome;
      try {
        raw = await p.onConfigure(next);
      } finally {
        if (optimistic && mountedRef.current)
          setPendingSelection((current) => (current === optimistic ? null : current));
        if (c.perm && mountedRef.current) setPermBusy(false);
      }
      const outcome: ConfigureOutcome = typeof raw === "string" || raw === null ? { error: raw } : raw;
      const err = outcome.error;
      setConfigureError(err);
      if (!err && (outcome.effortEffect === "deferred_to_next_turn" || outcome.effortEffect === "unknown")) {
        api.overlays.toast(t(outcome.effortEffect === "unknown" ? "model.effortUnconfirmed" : "model.effortDeferred"), {
          kind: "info",
        });
      }
      if (!err && !c.executor && touchedModelOrTier && execId && permSurface !== "companion") {
        void updateComposerMemory((prev) =>
          recordModelChoice(prev, {
            executorId: execId,
            modelId: next.model,
            effort: next.effort,
            fast: Boolean(next.fast),
            workspaceId: p.workspaceId,
            origin: "conversation",
          }),
        );
      }
      if (!err && c.perm) {
        if (permSurface !== "companion") {
          void updatePermissionPrefs((prev) =>
            recordPermissionChoice(prev, {
              mode: c.perm as PermissionMode,
              workspaceId: permissionWorkspaceId,
              origin: "conversation",
            }),
          );
        }
        if (opts?.notifyPerm) notifyPermissionChange(api, t, c.perm, outcome);
      }
      return outcome;
    } else {
      const nextFast = Boolean(c.fast !== undefined ? c.fast : prefs.fast);
      setPrefs({
        ...(c.executor ? { executor: c.executor, executorTouched: true } : {}),
        ...(touchedModelOrTier ? { modelTouched: true } : {}),
        model: next.model,
        effort: next.effort,
        ...(c.perm !== undefined ? { perm: c.perm } : {}),
        fast: nextFast,
      });
      if (permSurface !== "companion") {
        if (touchedModelOrTier && (c.executor ?? execId)) {
          void updateComposerMemory((prev) =>
            recordModelChoice(prev, {
              executorId: c.executor ?? execId,
              modelId: next.model,
              effort: next.effort,
              fast: nextFast,
              workspaceId: p.workspaceId,
              origin: "draft",
            }),
          );
        } else if (c.executor) {
          void updateComposerMemory((prev) =>
            recordExecutorChoice(prev, {
              executorId: c.executor,
              workspaceId: p.workspaceId,
            }),
          );
        }
        if (c.perm) {
          void updatePermissionPrefs((prev) =>
            recordPermissionChoice(prev, {
              mode: c.perm as PermissionMode,
              workspaceId: permissionWorkspaceId,
              origin: "draft",
            }),
          );
        }
      }
    }
  };

  const effortShortcut = useEffortShortcut(
    p.target,
    p.workspaceId,
    gates.models && !hardBlocked && !switchingExecutor ? exec : null,
    model,
    (effort) => configure({ effort }),
  );

  const handlePickExecutor = (e: ExecutorInfo) => {
    const preferred = resolvePreferredModelConfig({
      prefs: readComposerMemory(api, p.workspaceId),
      exec: e,
      workspaceId: p.workspaceId,
    });
    const catalogHydrated = e.readiness.models.length > 0;
    const onSwitchExecutor = p.onSwitchExecutor;
    if (onSwitchExecutor) {
      if (switchingExecutorRef.current) return;
      switchingExecutorRef.current = true;
      setSwitchingExecutor(e.name);
      setConfigureError(null);
      const nextPerm = effectivePermission(e, perm);
      const switchModel = catalogHydrated ? preferred.model : (preferred.model ?? undefined);
      const switchEffort = catalogHydrated ? preferred.effort : (preferred.effort ?? undefined);
      void (async () => {
        try {
          const raw = await onSwitchExecutor({
            executor: e.id,
            model: switchModel,
            effort: switchEffort,
            perm: nextPerm,
            fast: preferred.fast,
          });
          const err = typeof raw === "string" ? raw : (raw?.error ?? null);
          if (err) {
            if (mountedRef.current) setConfigureError(err);
            api.overlays.toast(err, { kind: "err" });
          }
        } finally {
          switchingExecutorRef.current = false;
          if (mountedRef.current) setSwitchingExecutor(null);
        }
      })();
      return;
    }
    if (p.onConfigure) {
      setConfigureError(null);
      const nextPerm = effectivePermission(e, perm);
      void configure({
        executor: e.id,
        model: preferred.model,
        effort: preferred.effort,
        perm: nextPerm,
        fast: preferred.fast,
      });
      return;
    }
    setPrefs({
      executor: e.id,
      model: preferred.model,
      effort: preferred.effort,
      fast: preferred.fast,
      executorTouched: true,
    });
    if (permSurface !== "companion") {
      void updateComposerMemory((prev) =>
        recordExecutorChoice(prev, {
          executorId: e.id,
          workspaceId: p.workspaceId,
        }),
      );
    }
  };

  const placeholder = hardBlocked
    ? t("composer.ph.blocked")
    : p.running || (isMobile && openingConversation && sending)
      ? compact && !expanded
        ? t("composer.ph.runningCompact")
        : t("composer.ph.running")
      : p.newDraft
        ? t("composer.ph.new")
        : t("composer.ph.reply");

  // ── Drag-and-drop handlers (native OS files + Workbench file/diff/agent mention drops) ──
  const insertDroppedMention = useCallback(
    (spec: InlineTokenSpec) => {
      const cur = ui.getState().drafts[p.target] ?? "";
      const needsSpace = cur.length > 0 && !/\s$/.test(cur);
      if (editorRef.current) {
        if (needsSpace) editorRef.current.insertText(" ");
        editorRef.current.insertToken(spec);
      } else {
        setDraft(`${cur}${needsSpace ? " " : ""}${spec.token} `);
      }
      triggerHaptic(api.platform, api.ui, "light");
      api.overlays.toast(t("shell.mentionInserted", { label: spec.label }), { kind: "ok", ms: 1600 });
    },
    [api.overlays, api.platform, api.ui, p.target, setDraft, t, ui],
  );

  useEffect(() => {
    if (hardBlocked) return;
    return registerComposerDropSink({
      target: p.target,
      getElement: () => box.current,
      getDropLabel: (mention) => t("shell.dropMention", { label: mention.label }),
      previewMention: (active) => setDragOverKind(active ? "mention" : null),
      onDrop: (mention) => {
        insertDroppedMention(mention);
        return true;
      },
    });
  }, [box, hardBlocked, insertDroppedMention, p.target, t]);

  const dragDataKind = (dt: DataTransfer | null | undefined): null | "files" | "mention" => {
    if (!dt) return null;
    if (dt.types.includes(TAB_DRAG_TYPE)) return "mention";
    if (dt.types.includes("Files")) return "files";
    return null;
  };
  const onDragEnter = (e: DragEvent) => {
    const kind = hardBlocked ? null : dragDataKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    if (kind === "mention") e.stopPropagation();
    dragDepthRef.current++;
    setDragOverKind(kind);
  };
  const onDragOver = (e: DragEvent) => {
    const kind = hardBlocked ? null : dragDataKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    if (kind === "mention") e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    if (dragOverKind !== kind) setDragOverKind(kind);
  };
  const onDragLeave = (e: DragEvent) => {
    const kind = dragDataKind(e.dataTransfer);
    if (!kind) return;
    e.preventDefault();
    if (kind === "mention") e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOverKind(null);
  };
  const onDrop = (e: DragEvent) => {
    dragDepthRef.current = 0;
    setDragOverKind(null);
    if (hardBlocked) return;
    const tabKey = e.dataTransfer?.getData(TAB_DRAG_TYPE);
    if (tabKey) {
      const spec = parseTabKeyMention(tabKey, api.host.getState());
      if (spec) {
        e.preventDefault();
        e.stopPropagation();
        insertDroppedMention(spec);
        return;
      }
    }
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length === 0) return;
    e.preventDefault();
    ingestFiles(dropped);
  };

  const imageMaterials = materials.filter((m): m is Extract<DraftMaterial, { kind: "image" }> => m.kind === "image");
  const chipMaterials = materials.filter((m) => m.kind !== "image");
  const hasBlockedBanner = Boolean(
    p.blocked || showReadiness || (submission.pending && !sending) || submission.error || configureError,
  );
  const hasReference = editorText.includes("ramulus://");
  const visuallyCompact =
    compact &&
    !goalMode &&
    !hasReference &&
    voiceDictation.phase === "idle" &&
    !hasBlockedBanner &&
    materials.length === 0;
  compactExpandStateRef.current = {
    visuallyCompact,
    restingCapsule: visuallyCompact && !expanded && !hardBlocked,
    editorText,
  };
  const showExpandToggle = editorExpanded || draft.split("\n").length >= 4 || draft.length > 260;
  const primaryKbd = sendKeyPref === "mod-enter" ? "⌘↵" : "↵";
  const altKbd = sendKeyPref === "mod-enter" ? "⇧⌘↵" : "⌘↵";
  const sendLabel = preparing
    ? t("composer.preparing")
    : armedCommand
      ? t("composer.slash.runCmd", { cmd: `/${armedCommand.name}` })
      : (p.startLabel ?? t("composer.send"));

  return (
    <div className="dock" data-target={p.target}>
      <div className="dock-in">
        <ChristmasTrim />
        {p.questions?.length && p.onAnswer ? (
          <QuestionQueue
            target={p.target}
            items={p.questions}
            queued={p.queuedQuestions}
            canAnswer={submission.live && !p.blocked}
            onAnswer={p.onAnswer}
          />
        ) : null}
        {p.followUps}
        {p.beforeSend ? (
          <span className="sr-only" role="status">
            {showPreparation ? preparation?.label : null}
          </span>
        ) : null}
        {outboxItems.length > 0 && p.agentId ? (
          <section className="outbox-bar" aria-label={t(outboxLabel)}>
            <div className="outbox-head">
              {outboxItems.some((item) => item.status === "sending") ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <Icon name="clock" cls="xs" />
              )}
              <span className="outbox-title">{t(outboxLabel)}</span>
              {queuedCount > 0 && <span className="outbox-count num">{t("outbox.count", { n: queuedCount })}</span>}
            </div>
            <div className="outbox-list">
              {outboxItems.map((item) => {
                const isSending = item.status === "sending";
                const isFailed = item.status === "failed";
                const checking = item.status === "checking";
                const unconfirmed = item.status === "unconfirmed";
                const showRetry = submission.live && !isSending && !checking;
                return (
                  <div key={item.id} className="outbox-row" data-status={item.status}>
                    <div className="outbox-copy">
                      <span className="outbox-text ell">{item.text || "—"}</span>
                      {(isFailed || unconfirmed) && item.error ? (
                        <span className="outbox-err ell" role="alert">
                          {item.error}
                        </span>
                      ) : null}
                    </div>
                    <span className={`outbox-state is-${item.status}`}>
                      {isSending ? <span className="spin" aria-hidden="true" /> : null}
                      <span>
                        {t(
                          unconfirmed
                            ? "turn.unknownBadge"
                            : checking
                              ? "composer.checkingSend"
                              : isSending
                                ? "outbox.statusSending"
                                : isFailed
                                  ? "outbox.statusFailed"
                                  : "outbox.statusQueued",
                        )}
                      </span>
                    </span>
                    <div className="outbox-acts">
                      {showRetry ? (
                        <button type="button" className="btn xs ghost" onClick={() => p.onRetryOutbox?.(item.id)}>
                          {t(unconfirmed ? "queue.checkReceipt" : isFailed ? "outbox.retry" : "composer.send")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={isSending || checking}
                        onClick={() => {
                          if (p.agentId) outboxStore.getState().remove(p.agentId, item.id);
                        }}
                      >
                        {t("outbox.cancel")}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ) : null}
        {p.agentId ? (
          <>
            <ActivitySlot key={`goal:${p.agentId}`}>
              {activeGoalShelf && (exec?.capabilities.goals || exec?.capabilities.goalState) ? (
                <GoalDock
                  goal={activeGoalShelf}
                  actions={goals}
                  disabled={!submission.live || Boolean(p.blocked)}
                  readOnly={!exec.capabilities.goals}
                  executing={Boolean(p.running && submission.live)}
                  onOpenEditor={goals.openEditor}
                />
              ) : null}
            </ActivitySlot>
            <ActivitySlot key={`plan:${p.agentId}`}>
              {p.plan ? (
                <PlanDock key={p.plan.id} item={p.plan} executing={Boolean(p.running && submission.live)} />
              ) : null}
            </ActivitySlot>
          </>
        ) : null}
        {goalDraft && (!activeGoalShelf || !goalDraft.args || goalToolsUnavailable) ? (
          <GoalCommandPreview
            {...goalDraft}
            mode={!!goalMode}
            readOnly={perm === "read-only"}
            hasSession={!!p.agentId}
            stage={(arg) => {
              if (api.ui.getState().drafts[p.target] !== draft) return;
              // Leave goal mode in one controlled update. An imperative editor
              // transaction would re-apply the previous mode's command prefix.
              setDraft(`/${goalDraft.command.name} ${arg}`, []);
              editorRef.current?.focus();
              setTrigger(null);
            }}
          />
        ) : null}
        {p.autoResumeBar ? (
          <AutoResumeBar
            bar={p.autoResumeBar}
            live={submission.live}
            blocked={!!p.blocked}
            canSend={gates.send.enabled}
          />
        ) : null}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: dropzone, resting-capsule tap focus & Escape keyboard exit */}
        <div
          ref={box}
          className={`composer${hardBlocked ? " disabled" : ""}${dragOver ? " is-drag" : ""}${editorExpanded ? " is-tall" : ""}`}
          data-target={p.target}
          data-armed-command={armedCommand ? armedCommand.name : undefined}
          data-goal-mode={goalMode ? "true" : undefined}
          data-start={p.startLabel ? "label" : undefined}
          data-compact={compact && !goalMode && voiceDictation.phase === "idle" ? "auto" : "off"}
          data-expanded={compact && (expanded || hasReference) ? "true" : undefined}
          data-voice-phase={voiceDictation.phase !== "idle" ? voiceDictation.phase : undefined}
          data-has-draft={draft.trim().length > 0 ? "true" : undefined}
          data-has-materials={imageMaterials.length > 0 || chipMaterials.length > 0 ? "true" : undefined}
          data-has-blocked={hasBlockedBanner ? "true" : undefined}
          style={{ position: "relative" }}
          onPointerDown={(e) => {
            foldedCaretLock.armFromPointer(e.target);
          }}
          onPointerCancel={() => {
            foldedCaretLock.cancelPointer();
          }}
          onMouseDown={(e) => {
            if (compactExpandStateRef.current.restingCapsule) {
              foldedCaretLock.armFromPointer(e.target);
            }
          }}
          onClick={(e) => {
            if (hardBlocked) return;
            if (foldedCaretLock.consumeClick(e.target)) return;
            if (!compact || expanded) return;
            const target = e.target as Element | null;
            if (target?.closest('button, a, input, [role="button"], .composer-editor')) return;
            editorRef.current?.focus();
          }}
          onDragEnter={onDragEnter}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
          onKeyDown={(e) => {
            if (
              !compact ||
              e.key !== "Escape" ||
              e.defaultPrevented ||
              e.nativeEvent.isComposing ||
              e.keyCode === 229 ||
              api.overlays.hasOverlay()
            )
              return;
            const active = document.activeElement;
            if (!(active instanceof HTMLElement) || !e.currentTarget.contains(active)) return;
            e.preventDefault();
            e.stopPropagation();
            active.blur();
          }}
        >
          {compact ? <span className="composer-surface" aria-hidden="true" /> : null}
          {/* Visually-hidden native file pickers for camera, image & file attachments (WebKit PWA-safe) */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="rm-file-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = finalizeFileInputSelection(e.currentTarget);
              if (picked.length) ingestFiles(picked);
            }}
          />
          <input
            ref={imgInputRef}
            type="file"
            accept="image/*"
            multiple
            className="rm-file-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = finalizeFileInputSelection(e.currentTarget);
              if (picked.length) ingestFiles(picked);
            }}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="rm-file-input"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(e) => {
              const picked = finalizeFileInputSelection(e.currentTarget);
              if (picked.length) ingestFiles(picked);
            }}
          />

          {/* Full-surface drag-and-drop veil */}
          {dragOver ? (
            <div
              className={`composer-drop${touchMentionOver || dragOverKind === "mention" ? " is-mention" : ""}`}
              aria-hidden="true"
            >
              <Icon name={touchMentionOver || dragOverKind === "mention" ? "at" : "clip"} cls="sm" />
              <span>
                {touchMentionOver && touchDropLabel
                  ? touchDropLabel
                  : dragOverKind === "mention"
                    ? t("shell.dropMention", { label: "@" })
                    : t("composer.dropHint")}
              </span>
            </div>
          ) : null}

          {/* Pending image thumbnails tray */}
          {imageMaterials.length > 0 ? (
            <DraftMaterials className="draft-materials draft-images" count={imageMaterials.length}>
              {imageMaterials.map((img) => (
                <div key={img.id} className="draft-material is-image" data-status={img.status}>
                  <button
                    type="button"
                    className="draft-image-open"
                    data-image-id={img.id}
                    title={img.error ? `${img.name} — ${img.error}` : img.name}
                    aria-label={img.error ? `${img.name}: ${img.error}` : img.name}
                    onClick={(ev) => {
                      if (img.status === "error") {
                        const errMsg = img.error || t("media.loadFailed");
                        api.overlays.menu(ev.currentTarget, [
                          { group: img.name },
                          {
                            label: t("common.retry"),
                            icon: "reload",
                            sub: errMsg,
                            run: () => void uploadMaterial(img),
                          },
                          {
                            label: t("common.delete"),
                            icon: "trash",
                            danger: true,
                            run: () => removeMaterial(img),
                          },
                        ]);
                        return;
                      }
                      if (lightbox && img.localUrl) {
                        const openable = imageMaterials.filter((x) => x.localUrl);
                        const thumbnails = draftThumbnails(ev.currentTarget);
                        const startIdx = Math.max(
                          0,
                          openable.findIndex((x) => x.id === img.id),
                        );
                        lightbox.open(
                          openable.map((x) => ({
                            id: x.id,
                            thumbnail: thumbnails.get(x.id),
                            name: x.name,
                            fileName: x.name,
                            mime: x.mime || x.ref?.mime || null,
                            previewUrl: x.localUrl,
                            width: x.width,
                            height: x.height,
                            size: x.size,
                            ...(() => {
                              const refId = x.ref?.id;
                              const readAttachment = api.host.client.readAttachment;
                              return refId && readAttachment
                                ? {
                                    loadFull: (signal: AbortSignal) =>
                                      readAttachment(refId, { variant: "full", signal }),
                                    loadRawFull: (signal: AbortSignal) =>
                                      readAttachment(refId, { variant: "full", signal }),
                                  }
                                : {};
                            })(),
                          })),
                          startIdx,
                        );
                      }
                    }}
                  >
                    {img.localUrl && !brokenThumbUrls.has(img.localUrl) ? (
                      <img src={img.localUrl} alt={img.name} onError={() => markThumbBroken(img.localUrl)} />
                    ) : (
                      <span className="draft-img-veil" aria-hidden="true">
                        <Icon name="camera" cls="sm" />
                      </span>
                    )}
                    {img.status === "uploading" ? (
                      <span className="draft-img-veil">
                        <span className="spin" />
                      </span>
                    ) : img.status === "error" ? (
                      <span className="draft-img-veil is-err" title={img.error}>
                        <Icon name="reload" cls="xs" />
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="draft-material-remove"
                    aria-label={t("common.delete")}
                    onClick={() => removeMaterial(img)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
            </DraftMaterials>
          ) : null}

          {/* Non-image material chips (context bundles, files, snippets, browser captures, collapsed pastes) */}
          {chipMaterials.length > 0 ? (
            <DraftMaterials className="draft-materials draft-material-chips" count={chipMaterials.length}>
              {chipMaterials.map((mat) => {
                if (mat.kind === "context_bundle") {
                  return (
                    <ContextBundleChip
                      key={mat.id}
                      mat={mat}
                      paneId={p.paneId}
                      onUpdate={(next) => updateMaterials((list) => list.map((m) => (m.id === mat.id ? next : m)))}
                      onRemove={() => removeMaterial(mat)}
                    />
                  );
                }
                const isFileSnippet = mat.kind === "snippet" && Boolean(mat.sourcePath);
                const isQuoteSnippet =
                  mat.kind === "snippet" && !isFileSnippet && Boolean(mat.sourceKind && mat.sourceKind !== "file");
                const snippetNote = mat.kind === "snippet" ? (mat.note?.trim() ?? "") : "";
                const hasSnippetNote = Boolean(snippetNote);
                const snippetBaseName = isFileSnippet ? (mat.sourcePath?.split(/[\\/]/).at(-1) ?? mat.name) : mat.name;
                const snippetLoc =
                  mat.kind === "snippet"
                    ? mat.lineStart != null
                      ? mat.lineEnd != null && mat.lineEnd !== mat.lineStart
                        ? `L${mat.lineStart}–${mat.lineEnd}`
                        : `L${mat.lineStart}`
                      : mat.sourceTurnIndex != null && mat.sourceTurnIndex > 0
                        ? `#T${mat.sourceTurnIndex}`
                        : (mat.locationLabel ?? "")
                    : "";
                const pulsed = isDraftMaterialPulsed(p.target, mat.id);
                const iconName: IconName =
                  mat.kind === "snippet"
                    ? hasSnippetNote
                      ? "annotate"
                      : isQuoteSnippet
                        ? "quote"
                        : mat.pasteMode === "text" && mat.collapsiblePaste
                          ? "file"
                          : "code"
                    : mat.kind === "capture"
                      ? "globe"
                      : "clip";
                const status =
                  mat.kind === "file" ? mat.status : mat.kind === "capture" && mat.error ? "error" : "ready";
                return (
                  <div
                    key={mat.id}
                    className={`draft-material${isFileSnippet ? " is-file-snippet" : ""}${isQuoteSnippet ? " is-quote-snippet" : ""}${hasSnippetNote ? " is-annotated" : ""}`}
                    data-status={status}
                    data-pulsed={pulsed ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="draft-material-open"
                      aria-haspopup={mat.kind === "snippet" ? "dialog" : undefined}
                      title={
                        mat.kind === "snippet"
                          ? undefined
                          : (mat.kind === "file" || mat.kind === "capture") && mat.error
                            ? mat.error
                            : mat.name
                      }
                      onPointerEnter={(ev) => {
                        if (ev.pointerType === "touch" || mat.kind !== "snippet") return;
                        const anchor = ev.currentTarget;
                        hoverCard.schedule({
                          pointer: ev,
                          key: `snippet-peek:${mat.id}`,
                          anchor,
                          side: "top",
                          size: "default",
                          ariaLabel: mat.name,
                          group: "attachment",
                          render: (ctx) => (
                            <SnippetHoverPeek snippet={mat} onOpenEditor={() => anchor.click()} ctx={ctx} />
                          ),
                        });
                      }}
                      onPointerLeave={(ev) => {
                        if (ev.pointerType === "touch" || mat.kind !== "snippet") return;
                        hoverCard.scheduleClose(`snippet-peek:${mat.id}`);
                      }}
                      onPointerDown={() => {
                        if (mat.kind === "snippet") hoverCard.close(`snippet-peek:${mat.id}`);
                      }}
                      onClick={(ev) => {
                        if (mat.kind === "snippet") {
                          const targetSnippet = mat;
                          const hostConvEl = ev.currentTarget.closest(".conv");
                          api.overlays.popover(
                            ev.currentTarget,
                            (close) => (
                              <SnippetPopover
                                initial={targetSnippet}
                                onUpdate={(next) =>
                                  updateMaterials((list) => list.map((m) => (m.id === targetSnippet.id ? next : m)))
                                }
                                onExpandInline={(current) => {
                                  close();
                                  expandSnippetToEditor(current);
                                }}
                                onJumpToSource={
                                  targetSnippet.sourcePath
                                    ? (current) => {
                                        if (!current.sourcePath) return;
                                        const jumpWs = current.sourceWorkspaceId ?? p.workspaceId;
                                        openWorkspaceFile(api, {
                                          workspaceId: jumpWs,
                                          path: current.sourcePath,
                                          ...(current.lineStart != null ? { line: current.lineStart } : {}),
                                          ...(current.lineEnd != null ? { endLine: current.lineEnd } : {}),
                                          paneId: p.paneId,
                                        });
                                      }
                                    : targetSnippet.sourceKind === "conversation" && targetSnippet.sourceTurnId
                                      ? (current) => {
                                          if (!current.sourceTurnId) return;
                                          if (current.sourceAgentId && current.sourceAgentId !== p.agentId) {
                                            api.openTab(agentKey(current.sourceAgentId), {
                                              dest: "workbench",
                                              beside: p.paneId ? { paneId: p.paneId } : true,
                                            });
                                            return;
                                          }
                                          const esc =
                                            typeof CSS !== "undefined" && typeof CSS.escape === "function"
                                              ? CSS.escape(current.sourceTurnId)
                                              : current.sourceTurnId.replace(/"/g, '\\"');
                                          const turnEl = hostConvEl?.querySelector<HTMLElement>(
                                            `[data-msg-turn-id="${esc}"]`,
                                          );
                                          turnEl?.scrollIntoView({ behavior: "smooth", block: "center" });
                                        }
                                      : undefined
                                }
                                close={close}
                              />
                            ),
                            { side: "top", align: "start", cls: "snippet-pop" },
                          );
                        } else if (
                          (mat.kind === "file" && mat.status === "error") ||
                          (mat.kind === "capture" && mat.error)
                        ) {
                          const errMsg = mat.error || t("media.loadFailed");
                          api.overlays.menu(ev.currentTarget, [
                            { group: mat.name },
                            {
                              label: t("common.retry"),
                              icon: "reload",
                              sub: errMsg,
                              run: () => void uploadMaterial(mat),
                            },
                            {
                              label: t("common.delete"),
                              icon: "trash",
                              danger: true,
                              run: () => removeMaterial(mat),
                            },
                          ]);
                        }
                      }}
                    >
                      <span className={`material-symbol${isFileSnippet ? " is-file-icon" : ""}`}>
                        {mat.kind === "file" && mat.status === "uploading" ? (
                          <span className="spin" />
                        ) : isFileSnippet ? (
                          <FileIcon name={snippetBaseName} />
                        ) : (
                          <Icon name={iconName} />
                        )}
                      </span>
                      <span className="material-name">{isFileSnippet ? snippetBaseName : mat.name}</span>
                      {snippetLoc ? (
                        <span className="material-loc num">
                          {snippetLoc}
                          {mat.kind === "snippet" && mat.referenceOnly ? ` · ${t("sel.snippet.refShort")}` : ""}
                        </span>
                      ) : null}
                      {hasSnippetNote ? (
                        <span className="material-note" title={snippetNote}>
                          {isFileSnippet ? <Icon name="annotate" cls="xs" /> : null}
                          <span className="ell">{snippetNote}</span>
                        </span>
                      ) : null}
                      {mat.kind === "snippet" && mat.sourceBranch ? (
                        <span
                          className="material-branch"
                          title={t("sel.snippet.branchBadge", { branch: mat.sourceBranch })}
                        >
                          {mat.sourceBranch}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="draft-material-remove"
                      aria-label={t("common.delete")}
                      onClick={() => removeMaterial(mat)}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                );
              })}
            </DraftMaterials>
          ) : null}

          {/* Expanded mode Write / Preview bar + Quick Format strip */}
          {editorExpanded ? (
            <ComposerModeBar
              text={editorText}
              previewMode={previewMode}
              onChangeMode={(nextPreview) => {
                setPreviewMode(nextPreview);
                if (!nextPreview) requestAnimationFrame(() => editorRef.current?.focus());
              }}
              onFormat={(action) => editorRef.current?.format(action)}
            />
          ) : null}

          {editorExpanded && previewMode ? (
            <div className="composer-preview-pane composer-pane-in">
              <UserMessageContent
                text={[
                  editorText.trim(),
                  ...materials
                    .filter((m): m is Extract<DraftMaterial, { kind: "snippet" }> => m.kind === "snippet")
                    .map(formatSnippetForPrompt),
                ]
                  .filter(Boolean)
                  .join("\n\n")}
                mentions={editorMentions}
                foldable={false}
                workspaceId={p.workspaceId}
                workspacePath={currentWsObj?.path}
                onCopy={(txt) => void writeClipboardText(txt)}
              />
            </div>
          ) : null}

          {/* Single-layer @tiptap/core rich-token editor (kept mounted as direct child of .composer for compact grid) */}
          <ComposerEditor
            ref={editorRef}
            selectionTarget={api.platform.desktop?.windows ? p.target : undefined}
            workspaceId={p.workspaceId}
            value={editorText}
            tokens={editorMentions}
            className={editorExpanded && previewMode ? "is-hidden" : undefined}
            placeholder={goalMode && !hardBlocked ? t("goal.placeholder") : placeholder}
            ariaLabel={t("composer.input")}
            disabled={hardBlocked}
            expanded={editorExpanded}
            autoFocus={!!p.autoFocus && !isVirtualKb && !isTabletWeb}
            enterKeyHint={isVirtualKb ? "enter" : sendKeyPref === "enter" ? "send" : "enter"}
            triggerOpen={Boolean(trigger)}
            onChange={(text, tokens) => {
              foldedCaretLock.disarm();
              editorTokensRef.current = tokens;
              if (!isRecallingRef.current) recallIdxRef.current = -1;
              if (goalMode) setDraft(`${goalMode.invokeText} ${text}`, [goalMode, ...tokens]);
              else setDraft(text, tokens);
              if (submission.error && !submission.error.unknown) submission.setError(null);
            }}
            onTriggerChange={(next) => {
              if (!next) {
                dismissedTriggerRef.current = null;
                setTrigger(null);
                return;
              }
              const key = `${next.kind}:${next.from}:${next.to}:${next.query}`;
              if (dismissedTriggerRef.current === key) return;
              dismissedTriggerRef.current = null;
              setTrigger((prev) => ({
                ...next,
                sel: prev && prev.kind === next.kind && prev.query === next.query ? prev.sel : 0,
              }));
            }}
            onLeadingCommandChange={setLeadingCmd}
            onPasteFiles={ingestFiles}
            onPasteLongText={handlePasteLongText}
            onFocus={() => {
              if (blurTimerRef.current) {
                clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
              p.onEditorFocus?.();
            }}
            onBlur={() => {
              foldedCaretLock.disarm();
              if (!mountedRef.current || hidden || mentionInteractingRef.current) return;
              if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
              blurTimerRef.current = setTimeout(() => {
                blurTimerRef.current = null;
                if (!mountedRef.current || mentionInteractingRef.current) return;
                if (mentionPopRef.current?.contains(document.activeElement)) return;
                setTrigger(null);
              }, 150);
            }}
            onKeyDown={(e) => {
              const shortcut = resolveShortcutEvent(e, api.ui.getState().prefs.shortcuts, { scopes: ["conversation"] });
              if (shortcut === "cycle-effort") return effortShortcut.handle(e);
              if (shortcut === "expand-composer") {
                e.preventDefault();
                toggleEditorExpanded();
                return true;
              }
              // Trigger popup navigation (clamped safely against async list shrinks + scrollIntoView)
              if (trigger && filtered.length) {
                const safeSel = Math.min(trigger.sel, filtered.length - 1);
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
                  e.preventDefault();
                  const d = e.key === "ArrowDown" ? 1 : -1;
                  const nextSel = (safeSel + d + filtered.length) % filtered.length;
                  setTrigger({ ...trigger, sel: nextSel });
                  requestAnimationFrame(() => {
                    mentionPopRef.current
                      ?.querySelectorAll<HTMLElement>('[role="option"]')
                      [nextSel]?.scrollIntoView({ block: "nearest" });
                  });
                  return true;
                }
                if (e.key === "Enter" || (e.key === "Tab" && !e.ctrlKey && !e.metaKey && !e.altKey)) {
                  e.preventDefault();
                  const hit = filtered[safeSel];
                  if (hit) pickCandidate(hit);
                  return true;
                }
              }
              if (e.key === "Escape" && trigger) {
                e.preventDefault();
                e.stopPropagation();
                dismissedTriggerRef.current = `${trigger.kind}:${trigger.from}:${trigger.to}:${trigger.query}`;
                setTrigger(null);
                return true;
              }
              if (goalMode && !trigger && (e.key === "Escape" || (e.key === "Backspace" && !editorText))) {
                e.preventDefault();
                exitGoal();
                return true;
              }
              // Empty-input ↑ / ↓ recall previous sent messages
              if (
                (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !trigger &&
                !goalMode &&
                p.historyPrompts &&
                p.historyPrompts.length > 0 &&
                (editorRef.current?.isEmpty() || recallIdxRef.current >= 0)
              ) {
                if (e.key === "ArrowUp") {
                  const nextIdx = Math.min(p.historyPrompts.length - 1, recallIdxRef.current + 1);
                  const recalled = p.historyPrompts[nextIdx];
                  if (recalled) {
                    e.preventDefault();
                    recallIdxRef.current = nextIdx;
                    isRecallingRef.current = true;
                    try {
                      editorRef.current?.setText(recalled);
                    } finally {
                      isRecallingRef.current = false;
                    }
                    return true;
                  }
                } else if (recallIdxRef.current >= 0) {
                  e.preventDefault();
                  const nextIdx = recallIdxRef.current - 1;
                  recallIdxRef.current = nextIdx;
                  isRecallingRef.current = true;
                  try {
                    editorRef.current?.setText(nextIdx >= 0 ? (p.historyPrompts[nextIdx] ?? "") : "");
                  } finally {
                    isRecallingRef.current = false;
                  }
                  return true;
                }
              }
              // Configurable Enter vs ⌘Enter send (virtual keyboards always insert newline on Enter)
              if (e.key === "Enter") {
                if (isVirtualKb) return false;
                const mod = e.metaKey || e.ctrlKey;
                if (sendKeyPref === "mod-enter") {
                  if (!mod) return false; // Enter inserts newline in mod-enter mode
                  e.preventDefault();
                  if (p.running && e.shiftKey && altHow) void send(altHow);
                  else void send();
                  return true;
                }
                if (e.shiftKey) return false;
                e.preventDefault();
                if (p.running && mod && altHow) void send(altHow);
                else void send();
                return true;
              }
              return false;
            }}
          />

          {/* Unified Tier-4 glass trigger popover (@ files/agents/worktrees, / commands & skills, # git diffs) */}
          {trigger ? (
            <ComposerTriggerPop
              popRef={mentionPopRef}
              trigger={trigger}
              sections={triggerSections}
              flat={filtered}
              totalAvailable={totalAvailable}
              exec={exec}
              branchName={currentWsObj?.branch ?? null}
              filesLoaded={files !== null}
              fileSearchLive={fileSearch.live}
              fileSearchError={fileSearch.error}
              onRetryFiles={fileSearch.retry}
              slashSyncing={slash.syncing}
              slashProbeError={slash.probeError}
              onRefreshSlash={slash.forceRefresh}
              onOpenLibrary={() => {
                setTrigger(null);
                api.go("library");
              }}
              virtualKb={isVirtualKb}
              onSelect={pickCandidate}
              onHoverIndex={(idx) => setTrigger((prev) => (prev ? { ...prev, sel: idx } : prev))}
              onSwitchTrigger={(nextKind) => {
                dismissedTriggerRef.current = null;
                editorRef.current?.switchTrigger(nextKind, { from: trigger.from, to: trigger.to });
              }}
              onInteractStart={() => {
                mentionInteractingRef.current = true;
                if (blurTimerRef.current) {
                  clearTimeout(blurTimerRef.current);
                  blurTimerRef.current = null;
                }
              }}
              onInteractEnd={() => {
                mentionInteractingRef.current = false;
              }}
              onScrollKeepFocus={() => {
                if (blurTimerRef.current) {
                  clearTimeout(blurTimerRef.current);
                  blurTimerRef.current = null;
                }
              }}
            />
          ) : null}

          {(() => {
            const attachNode = (
              <AttachChip
                workspaceId={p.workspaceId}
                gates={gates}
                studio={
                  liveOrigin && (!api.host.directory || source?.local)
                    ? () =>
                        void openVideoStudio(
                          api,
                          p.workspaceId,
                          p.agentId,
                          () => mountedRef.current && liveOriginRef.current === liveOrigin,
                        )
                    : undefined
                }
                liveEntry={
                  liveOrigin
                    ? { origin: liveOrigin, count: liveCount, busy: launchingLive, open: handleLiveEntry }
                    : undefined
                }
                materialCount={materials.length}
                savedDraft={!draft && !materials.length ? p.savedDraft : undefined}
                builtinSkills={hardBlocked || !submission.live ? undefined : p.builtinSkills}
                touchSplit={isTouchOrMobile}
                virtualKb={isVirtualKb}
                pickCamera={(anchor) => {
                  const nativePick = api.platform.device?.pickMedia;
                  if (nativePick) {
                    void nativePick("camera")
                      .then((picked) => {
                        if (picked.length > 0) ingestFiles(picked);
                      })
                      .catch(() => {});
                    return;
                  }
                  triggerPwaFilePicker(cameraInputRef.current, {
                    anchor,
                    os: env.os,
                    runtime: env.runtime,
                    mode: "camera",
                    onFiles: ingestFiles,
                  });
                }}
                pickPhotos={(anchor) => {
                  const nativePick = api.platform.device?.pickMedia;
                  if (nativePick) {
                    void nativePick("photos")
                      .then((picked) => {
                        if (picked.length > 0) ingestFiles(picked);
                      })
                      .catch(() => {});
                    return;
                  }
                  triggerPwaFilePicker(imgInputRef.current, {
                    anchor,
                    os: env.os,
                    runtime: env.runtime,
                    mode: "photos",
                    onFiles: ingestFiles,
                  });
                }}
                pickImage={(anchor) =>
                  triggerPwaFilePicker(imgInputRef.current, {
                    anchor,
                    os: env.os,
                    runtime: env.runtime,
                    mode: "photos",
                    onFiles: ingestFiles,
                  })
                }
                pickFile={(anchor) =>
                  triggerPwaFilePicker(fileInputRef.current, {
                    anchor,
                    os: env.os,
                    runtime: env.runtime,
                    mode: "file",
                    onFiles: ingestFiles,
                  })
                }
                captureScreen={api.platform.desktop?.captureScreen ? (mode) => void snapScreen(mode) : undefined}
                insertAt={() => {
                  dismissedTriggerRef.current = null;
                  editorRef.current?.triggerSymbol("@");
                }}
                insertHash={
                  currentWsObj?.git && !currentWsObj.unavailable
                    ? () => {
                        dismissedTriggerRef.current = null;
                        editorRef.current?.triggerSymbol("#");
                      }
                    : undefined
                }
                goal={
                  exec &&
                  !goalMode &&
                  !/^\s*\//.test(draft) &&
                  !hardBlocked &&
                  (exec.capabilities.goals || exec.capabilities.slashCommands)
                    ? {
                        exec,
                        workspaceId: p.workspaceId,
                        agentId: p.agentId,
                        select: (command) => enterGoal(command, draft),
                      }
                    : undefined
                }
                insertSlash={() => {
                  dismissedTriggerRef.current = null;
                  editorRef.current?.triggerSymbol("/");
                }}
              />
            );
            const goalModeNode = goalMode ? (
              <button
                type="button"
                className="chip goal-mode"
                aria-pressed="true"
                aria-label={t("goal.leave")}
                data-tip={t("goal.leave")}
                onClick={exitGoal}
              >
                <Icon name="goal" />
                <span>{t("goal.mode")}</span>
                <Icon name="x" cls="xs" />
              </button>
            ) : null;
            const mentionNode = (
              <button
                type="button"
                className={`chip icon mention-toggle${trigger?.kind === "@" ? " on" : ""}`}
                data-composer-mention=""
                disabled={hardBlocked}
                aria-label={t("composer.mentionBtn")}
                aria-expanded={trigger?.kind === "@"}
                aria-haspopup="listbox"
                data-tip={t("composer.mentionBtnTip")}
                data-kbd={isVirtualKb ? undefined : "@"}
                onPointerDown={(e) => {
                  mentionInteractingRef.current = true;
                  if (e.pointerType === "mouse") e.preventDefault();
                  if (blurTimerRef.current) {
                    clearTimeout(blurTimerRef.current);
                    blurTimerRef.current = null;
                  }
                }}
                onPointerUp={() => {
                  mentionInteractingRef.current = false;
                }}
                onPointerCancel={() => {
                  mentionInteractingRef.current = false;
                }}
                onClick={() => {
                  mentionInteractingRef.current = false;
                  if (trigger?.kind === "@") {
                    dismissedTriggerRef.current = `${trigger.kind}:${trigger.from}:${trigger.to}:${trigger.query}`;
                    setTrigger(null);
                    editorRef.current?.focus();
                  } else {
                    dismissedTriggerRef.current = null;
                    editorRef.current?.triggerMention();
                  }
                }}
              >
                <Icon name="at" />
              </button>
            );
            const permNode = (
              <PermChip
                btnRef={permBtnRef}
                gates={gates}
                perm={perm}
                resolved={p.current ? null : resolvedPerm}
                permPrefs={permPrefs}
                workspaceId={permissionWorkspaceId}
                isConversation={Boolean(p.current && p.onConfigure)}
                pendingApprovals={p.pendingApprovals ?? 0}
                busy={permBusy}
                showMemoryActions={permSurface !== "companion"}
                confirmFull={confirmFullAccessIfNeeded}
                onPick={(m) => void configure({ perm: m }, { notifyPerm: Boolean(p.onConfigure) })}
                onSaveWorkspaceDefault={async () => {
                  const saved = await updatePermissionPrefs((prev) =>
                    recordPermissionChoice(prev, {
                      mode: perm,
                      workspaceId: permissionWorkspaceId,
                      origin: "explicit_save",
                    }),
                  );
                  if (!saved) return;
                  api.overlays.toast(t("perm.memorySavedToast", { label: t(`perm.${perm}`) }), { kind: "ok" });
                }}
                onForgetWorkspaceMemory={async () => {
                  const saved = await updatePermissionPrefs((prev) =>
                    forgetWorkspacePermission(prev, permissionWorkspaceId),
                  );
                  if (!saved) return;
                  if (!p.current) setPrefs({ perm: null });
                  api.overlays.toast(t("perm.memoryClearedToast"), { kind: "ok" });
                }}
              />
            );
            const orchNode = p.orch ? (
              <ComposerOrchChip
                suite={p.orch.suite}
                profile={p.orch.profile}
                graphLaunchMode={p.orch.graphLaunchMode}
                suitesCatalog={p.orch.suitesCatalog}
                suitesLoading={Boolean(p.orch.suitesLoading)}
                profilesCatalog={p.orch.profilesCatalog}
                profilesLoading={Boolean(p.orch.profilesLoading)}
                library={p.orch.library}
                workspaceId={p.workspaceId}
                parentExecutor={execId}
                disabled={Boolean(p.orch.disabled || hardBlocked || !submission.live)}
                busy={Boolean(p.orch.busy)}
                {...(p.orch.onOpenStudio ? { onOpenStudio: p.orch.onOpenStudio } : {})}
                onChange={p.orch.onChange}
                onSelectStarter={
                  p.orch.onSelectStarter ??
                  ((_suiteName, prompt) => {
                    setDraft(prompt, []);
                    editorRef.current?.focus();
                  })
                }
              />
            ) : null;
            const isolatedNode = p.isolatedProfileName ? (
              <span className="profile-warn-pill" title={t("flow.isolatedBadge", { name: p.isolatedProfileName })}>
                <Icon name="shield" cls="xs" />
                <span>{p.isolatedProfileName}</span>
              </span>
            ) : null;
            const expandNode = showExpandToggle ? (
              <button
                type="button"
                className={`chip icon${editorExpanded ? " on" : ""}`}
                aria-pressed={editorExpanded}
                aria-label={t(editorExpanded ? "composer.collapse" : "composer.expand")}
                data-tip={t(editorExpanded ? "composer.collapse" : "composer.expand")}
                data-kbd={isVirtualKb ? undefined : expandKbd}
                onClick={toggleEditorExpanded}
              >
                <Icon name={editorExpanded ? "down" : "up"} cls="xs" />
              </button>
            ) : null;
            const execNode = (
              <ExecChip
                buttonRef={execChipRef}
                workspaceId={p.workspaceId}
                executors={executors}
                exec={exec}
                execId={execId}
                fixed={!!p.fixedExecutor}
                fixedReason={p.fixedExecutorReason}
                busy={switchingExecutor !== null}
                busyLabel={switchingExecutor ? t("composer.exec.switching", { name: switchingExecutor }) : undefined}
                resumableExecutors={p.resumableExecutors}
                resumableSessionDeltas={p.resumableSessionDeltas}
                revertExecutor={p.revertExecutor}
                pinnedDefaultExecutor={permSurface !== "companion" ? composerMemory.defaultExecutor : undefined}
                onPinDefaultExecutor={
                  !p.fixedExecutor && !p.onSwitchExecutor && permSurface !== "companion"
                    ? async (nextExecId) => {
                        if (!(await updateComposerMemory((prev) => pinDefaultExecutor(prev, nextExecId)))) return;
                        if (nextExecId) {
                          const name = executors.find((x) => x.id === nextExecId)?.name ?? nextExecId;
                          api.overlays.toast(t("composer.exec.pinnedToast", { name }), { kind: "ok" });
                        } else {
                          api.overlays.toast(t("composer.exec.clearedDefaultToast"), { kind: "ok" });
                        }
                      }
                    : undefined
                }
                onPick={handlePickExecutor}
              />
            );
            const modelNode = gates.models ? (
              <ModelChip
                ref={modelChipRef}
                effortShortcut={effortShortcut.hint}
                loading={catalog.loading}
                exec={exec as ExecutorInfo}
                workspaceId={p.workspaceId}
                allowNativeDefault
                modelId={pending ? pending.model : selection.model}
                observed={p.current?.observed}
                effort={pending ? pending.effort : selection.effort}
                fast={(pending ? pending.fast : selection.fast) ?? null}
                {...(exec ? modelPickerPreferences(api, p.workspaceId, exec, composerMemory) : {})}
                onPick={(c) => void configure(c)}
              />
            ) : null;
            const contextRingNode = (
              <ContextRing
                {...(p.agentId ? { agentId: p.agentId } : {})}
                {...(p.paneId ? { paneId: p.paneId } : {})}
                usage={p.usage ?? null}
                contextUsage={p.contextUsage ?? null}
                canCompact={Boolean(exec?.capabilities.compact && p.onCompact)}
                running={p.running}
                {...(p.onCompact ? { onCompact: p.onCompact } : {})}
              />
            );
            const voiceNode = <VoiceDictationButton voice={voiceDictation} disabled={hardBlocked} />;
            const runningPrimarySend = (
              <button
                type="button"
                className="send queue-send"
                data-how={how}
                disabled={!canSend}
                aria-label={how === "steer" ? t("composer.steerAria") : t("composer.queueAria")}
                data-tip={how === "steer" ? t("composer.steerTip") : t("composer.queueTip")}
                data-kbd={isVirtualKb ? undefined : primaryKbd}
                onClick={() => void send()}
              >
                {sending ? <span className="spin" /> : <Icon name={how === "steer" ? "bolt" : "up"} />}
                <span>{how === "steer" ? t("composer.steer") : t("composer.queue")}</span>
              </button>
            );
            return (
              <>
                <VoiceDictationBar voice={voiceDictation} compact={isMobile} />
                <div className="cbar" data-mobile={isMobile ? "true" : undefined}>
                  <div className="l">
                    {attachNode}
                    {isMobile ? (
                      <div className="cbar-strip">
                        {execNode}
                        {modelNode}
                        {goalModeNode}
                        {permNode}
                        {orchNode}
                        {isolatedNode}
                        {mentionNode}
                        {contextRingNode}
                        {expandNode}
                      </div>
                    ) : (
                      <>
                        {mentionNode}
                        {permNode}
                        {goalModeNode}
                        {orchNode}
                        {isolatedNode}
                        {expandNode}
                      </>
                    )}
                  </div>
                  <div className="r">
                    {!isMobile ? (
                      <>
                        {execNode}
                        {modelNode}
                        {contextRingNode}
                      </>
                    ) : null}
                    {voiceNode}
                    {showPreparing ? (
                      <button
                        type="button"
                        className="send queue-send is-preparing"
                        aria-disabled={!storageIssue}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => (storageIssue ? api.openSettings("host") : void send())}
                      >
                        <span>{t(storageIssue ? "host.spaceHelp" : "composer.preparing")}</span>
                      </button>
                    ) : p.running ? (
                      <>
                        {armedCommand && canRunArmed ? (
                          <button
                            type="button"
                            className="send queue-send"
                            disabled={!canSend}
                            aria-label={t("composer.slash.runCmd", { cmd: `/${armedCommand.name}` })}
                            data-tip={t("composer.slash.runCmd", { cmd: `/${armedCommand.name}` })}
                            data-kbd={isVirtualKb ? undefined : primaryKbd}
                            onClick={() => void send()}
                          >
                            <Icon name="play" cls="xs" />
                            <span>{t("composer.slash.run")}</span>
                          </button>
                        ) : hasSendablePayload ? (
                          altHow ? (
                            <div className="send-split has-alt">
                              {runningPrimarySend}
                              <button
                                type="button"
                                className="send-alt"
                                data-how={altHow}
                                disabled={!canSend}
                                aria-label={altHow === "steer" ? t("composer.steerAria") : t("composer.queueAria")}
                                data-tip={altHow === "steer" ? t("composer.steerTip") : t("composer.queueTip")}
                                data-kbd={isVirtualKb ? undefined : altKbd}
                                onClick={() => void send(altHow)}
                              >
                                <Icon name={altHow === "steer" ? "bolt" : "up"} cls="xs" />
                                <span>{altHow === "steer" ? t("composer.steer") : t("composer.queue")}</span>
                              </button>
                            </div>
                          ) : (
                            runningPrimarySend
                          )
                        ) : null}
                        <button
                          type="button"
                          className="stopb"
                          data-stopping={stopping ? "true" : undefined}
                          disabled={!gates.stop.enabled || !p.onStop || !submission.live || stopping}
                          data-tip={
                            stopping
                              ? t("composer.stopping")
                              : preparing
                                ? t("composer.preparing")
                                : gates.stop.enabled
                                  ? t("composer.stop")
                                  : t(gates.stop.reason ?? "composer.stop.unsupported")
                          }
                          aria-label={stopping ? t("composer.stopping") : t("composer.stop")}
                          onClick={() => {
                            if (stopping || !p.onStop) return;
                            triggerHaptic(api.platform, api.ui, "light");
                            setStopping(true);
                            void Promise.resolve(p.onStop()).then(
                              (ok) => {
                                if (ok === false && mountedRef.current) setStopping(false);
                              },
                              () => {
                                if (mountedRef.current) setStopping(false);
                              },
                            );
                          }}
                        >
                          {stopping ? <span className="spin" /> : <Icon name="stop" cls="sm" />}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="send morph"
                        disabled={!canSend}
                        aria-busy={preparation ? true : undefined}
                        aria-label={preparation?.label ?? sendLabel}
                        data-tip={preparation ? undefined : sendLabel}
                        data-kbd={isVirtualKb ? undefined : primaryKbd}
                        onClick={() => void send()}
                      >
                        {preparation && showPreparation ? (
                          <span className="send-progress" aria-hidden="true">
                            <Icon name={preparation.icon} />
                          </span>
                        ) : sending && !preparation ? (
                          <span className="spin" />
                        ) : (
                          <span className="sg">
                            <Icon name="up" />
                            <Icon name="play" />
                          </span>
                        )}
                        {p.newDraft ? (
                          <span className="send-l">
                            <span>{p.startLabel ?? t("composer.start")}</span>
                          </span>
                        ) : null}
                      </button>
                    )}
                  </div>
                </div>
              </>
            );
          })()}
          {preparing ? (
            !submission.pending && (storageIssue || attemptedTarget === p.target) ? (
              <div className={storageIssue ? "blocked-note err" : "blocked-note"} role="status">
                <Icon name="info" cls="xs" />
                <span>
                  {t(
                    storageIssue === "storage_full"
                      ? "host.noSpace"
                      : storageIssue
                        ? "host.checkData"
                        : hasUnrecoverableUploadErr || hasUploading
                          ? "composer.notSentAttachments"
                          : "composer.notSent",
                  )}
                </span>
              </div>
            ) : null
          ) : p.blocked ? (
            <div className={`blocked-note${p.blocked.err ? " err" : ""}`}>
              <Icon name="info" cls="xs" />
              <span>{p.blocked.text}</span>
              {p.blocked.action ? (
                <button type="button" className="link-btn" onClick={p.blocked.action.run}>
                  {p.blocked.action.label}
                </button>
              ) : null}
            </div>
          ) : showReadiness && exec ? (
            <div className={probing ? "blocked-note" : "blocked-note err"} role="status">
              <Icon name="info" cls="xs" />
              <span>
                {gates.send.detail ?? t(gates.send.reason ?? "composer.exec.error")}
                {exec.readiness.status === "needs-login" && exec.readiness.loginCommand
                  ? ` · ${t("composer.exec.loginHint", { cmd: exec.readiness.loginCommand })}`
                  : ""}
              </span>
            </div>
          ) : null}
          {submission.pending && !sending ? (
            <div className="blocked-note" role="status">
              <Icon name="info" cls="xs" />
              <span>
                {t(
                  submission.authorityChanged
                    ? "err.hostResourceMissing"
                    : submission.pending.outcomeUnknown
                      ? "turn.unknownBadge"
                      : submission.unrecorded
                        ? "host.receiptNotFound"
                        : "composer.checkingSend",
                )}
              </span>
              {!submission.authorityChanged && !submission.pending.checkingReceipt && (
                <button
                  type="button"
                  className="link-btn"
                  disabled={!submission.live}
                  onClick={() => void submission.submit()}
                >
                  {t("queue.checkReceipt")}
                </button>
              )}
              {!submission.authorityChanged && submission.unrecorded && (
                <button type="button" className="link-btn" onClick={() => submission.discard()}>
                  {t("common.cancel")}
                </button>
              )}
            </div>
          ) : null}
          {(!submission.pending && submission.error) || configureError ? (
            <div className="blocked-note err" role="alert">
              <Icon name="info" cls="xs" />
              <span>
                {submission.error
                  ? t(submission.error.unknown ? "composer.sendUnknown" : "composer.sendFailed", {
                      message: submission.error.message,
                    })
                  : configureError}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function AttachChip(p: {
  workspaceId: string;
  studio?: (() => void) | undefined;
  liveEntry?:
    | { origin: string; count: number; busy: boolean; open: (anchor: HTMLElement) => Promise<void> }
    | undefined;
  gates: ComposerGates;
  materialCount: number;
  savedDraft?: ComposerProps["savedDraft"];
  builtinSkills: ComposerProps["builtinSkills"];
  touchSplit: boolean;
  virtualKb: boolean;
  pickCamera: (anchor: HTMLElement) => void;
  pickPhotos: (anchor: HTMLElement) => void;
  pickImage: (anchor: HTMLElement) => void;
  pickFile: (anchor: HTMLElement) => void;
  captureScreen?: ((mode: "screen" | "window") => void) | undefined;
  insertAt: () => void;
  insertHash: (() => void) | undefined;
  insertSlash: () => void;
  goal?: ComposerAttachMenuProps["goal"];
}) {
  const api = useShell();
  const t = useT();
  const entryRef = useRef(p.liveEntry);
  entryRef.current = p.liveEntry;
  const skillsRef = useRef(p.builtinSkills);
  skillsRef.current = p.builtinSkills;
  const imageDisabled = p.gates.imageInput.enabled
    ? false
    : t(p.gates.imageInput.reason ?? "composer.attach.imageUnsupported");
  const fileDisabled = p.gates.fileAttachment.enabled
    ? false
    : t(p.gates.fileAttachment.reason ?? "composer.attach.fileUnsupported");

  const openMenu = (anchor: HTMLElement) => {
    const files: AttachMenuAction[] = p.touchSplit
      ? [
          {
            id: "photos",
            label: t("comp.attachPhotos"),
            detail: t("composer.attach.imageDetail"),
            icon: "image",
            disabled: imageDisabled,
            run: () => p.pickPhotos(anchor),
          },
          {
            id: "camera",
            label: t("comp.attachCamera"),
            detail: t("composer.attach.cameraDetail"),
            icon: "camera",
            disabled: imageDisabled,
            run: () => p.pickCamera(anchor),
          },
          {
            id: "file",
            label: t("comp.attachFiles"),
            detail: t("composer.attach.fileDetail"),
            icon: "clip",
            disabled: fileDisabled,
            run: () => p.pickFile(anchor),
          },
        ]
      : [
          {
            id: "image",
            label: t("composer.attach.image"),
            detail: t("composer.attach.imageDetail"),
            icon: "camera",
            disabled: imageDisabled,
            run: () => p.pickImage(anchor),
          },
          {
            id: "file",
            label: t("composer.attach.file"),
            detail: t("composer.attach.fileDetail"),
            icon: "clip",
            disabled: fileDisabled,
            run: () => p.pickFile(anchor),
          },
        ];

    const capture: AttachMenuAction[] = p.captureScreen
      ? [
          {
            id: "capture-screen",
            label: t("composer.attach.captureScreen"),
            detail: t("composer.attach.captureScreenDetail"),
            icon: "monitor",
            disabled: imageDisabled,
            run: () => p.captureScreen?.("screen"),
          },
          {
            id: "capture-window",
            label: t("composer.attach.captureWindow"),
            detail: t("composer.attach.captureWindowDetail"),
            icon: "frame",
            disabled: imageDisabled,
            run: () => p.captureScreen?.("window"),
          },
        ]
      : [];

    const insert: AttachMenuAction[] = [
      {
        id: "mention",
        label: t("composer.attach.ref"),
        detail: t("composer.attach.refDetail"),
        icon: "at",
        shortcutOnly: composerControlVisible(anchor, "[data-composer-mention]"),
        ...(p.virtualKb ? {} : { kbd: "@" }),
        run: p.insertAt,
      },
    ];
    if (p.insertHash) {
      insert.push({
        id: "changes",
        label: t("composer.attach.changes"),
        detail: t("composer.attach.changesDetail"),
        icon: "commit",
        ...(p.virtualKb ? {} : { kbd: "#" }),
        run: p.insertHash,
      });
    }
    const tools: AttachMenuAction[] = [
      {
        id: "slash",
        label: t("composer.attach.slash"),
        detail: t("composer.attach.slashDetail"),
        icon: "term",
        ...(p.virtualKb ? {} : { kbd: "/" }),
        run: p.insertSlash,
      },
    ];

    if (p.studio) {
      // Reopening a minimized editor preserves its original workspace.
      const existing = studioOutlet(api).workspace();
      const owner = existing ?? p.workspaceId;
      const workspace = api.host.getState().workspaces.find((w) => w.id === owner);
      (existing ? insert : tools).push({
        id: "video-studio",
        icon: "film",
        label: t("studio.title"),
        ...(workspace && owner !== p.workspaceId
          ? { value: t("studio.entry.workspace", { workspace: workspace.name }) }
          : {}),
        hasPopup: "dialog",
        run: p.studio,
      });
    }
    if (p.liveEntry) {
      (p.liveEntry.count ? insert : tools).push({
        id: "computer-live",
        icon: "sparkles",
        label: t(liveEntryLabel(p.liveEntry.count)),
        ...(p.liveEntry.count ? {} : { detail: t("computer.liveEntry.hint") }),
        ...(p.liveEntry.count === 1 ? {} : { hasPopup: "dialog" as const }),
        disabled: p.liveEntry.busy,
        run: () => {
          const current = entryRef.current;
          if (current && current.origin === p.liveEntry?.origin && !current.busy) void current.open(anchor);
        },
      });
    }
    if (p.savedDraft) {
      insert.push(
        { id: "restore-local-draft", label: t("draft.restoreSaved"), icon: "edit", run: p.savedDraft.restore },
        { id: "discard-local-draft", label: t("draft.discardSaved"), icon: "trash", run: p.savedDraft.discard },
      );
    }
    if (p.builtinSkills) {
      tools.push({
        id: "builtins",
        label: t("draft.builtins.title"),
        detail: t("composer.attach.skillsDetail"),
        icon: "puzzle",
        hasPopup: "dialog",
        disabled: Boolean(p.builtinSkills.disabled || p.builtinSkills.busy),
        run: () => {
          const skills = skillsRef.current;
          if (!skills || skills.disabled || skills.busy) return;
          api.overlays.popover(
            anchor,
            (close) => (
              <BuiltinSkillsPopover
                initialPolicy={skills.policy}
                globalDefault={skills.globalDefault}
                skillsCatalog={skills.skillsCatalog}
                onChange={skills.onChange}
                onResetToGlobal={skills.onResetToGlobal}
                close={close}
              />
            ),
            {
              side: "top",
              align: "start",
              cls: "orch-pop builtin-skills-pop",
              role: "dialog",
              focus: false,
              lockX: true,
            },
          );
        },
      });
    }
    openComposerAttachMenu(api.overlays, anchor, {
      attachments: [...files, ...capture],
      insert,
      goal: p.goal,
      tools,
    });
  };

  return (
    <button
      type="button"
      className="chip icon"
      data-composer-add=""
      data-tip={t("composer.attach.tip")}
      aria-label={t("composer.attach.label")}
      aria-haspopup="menu"
      onClick={(e) => openMenu(e.currentTarget)}
    >
      <Icon name="plus" />
      {p.materialCount > 0 ? <span className="attach-badge num">{p.materialCount}</span> : null}
    </button>
  );
}

const CONTEXT_BUNDLE_PRESETS: readonly ContextCarryPreset[] = ["compact", "standard", "full"];

function ContextBundlePopover({
  initial,
  paneId,
  onUpdate,
  close,
}: {
  initial: Extract<DraftMaterial, { kind: "context_bundle" }>;
  paneId?: string | undefined;
  onUpdate: (next: Extract<DraftMaterial, { kind: "context_bundle" }>) => void;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const [current, setCurrent] = useState(initial);
  const [busyPreset, setBusyPreset] = useState<ContextCarryPreset | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const switchPreset = async (nextPreset: ContextCarryPreset) => {
    if (busyPreset !== null || nextPreset === current.preset) return;
    const read = api.host.client.readAgentContextBundle;
    if (!read) {
      setErr(t("error.unsupported"));
      return;
    }
    setBusyPreset(nextPreset);
    setErr(null);
    try {
      const bundle = await read(current.sourceAgentId, {
        upToTurnId: current.upToTurnId ?? null,
        preset: nextPreset,
      });
      const updated: Extract<DraftMaterial, { kind: "context_bundle" }> = {
        ...current,
        sourceTitle: bundle.sourceTitle,
        upToTurnId: bundle.upToTurnId,
        upToTurnIndex: bundle.upToTurnIndex,
        turnCount: bundle.turnCount,
        preset: bundle.preset,
        estimatedTokens: bundle.estimatedTokens,
        truncated: bundle.truncated,
        markdown: bundle.markdown,
      };
      setCurrent(updated);
      onUpdate(updated);
    } catch (e) {
      setErr(formatUserError(e, t));
    } finally {
      setBusyPreset(null);
    }
  };

  return (
    <div className="ctx-bundle-panel">
      <div className="ctx-bundle-panel-head">
        <div className="ctx-bundle-panel-title">
          <Icon name="branch" cls="xs" />
          <b className="ell">{t("ctx.chipLabel", { title: current.sourceTitle })}</b>
        </div>
        <span className="ctx-bundle-panel-meta num">
          {t("ctx.chipMeta", {
            turns: current.turnCount,
            tokens: formatContextTokens(current.estimatedTokens),
          })}
          {current.truncated ? ` · ${t("ctx.truncated")}` : ""}
        </span>
      </div>
      <div className="seg ctx-bundle-panel-seg">
        {CONTEXT_BUNDLE_PRESETS.map((preset) => {
          const active = current.preset === preset;
          const busy = busyPreset === preset;
          return (
            <button
              key={preset}
              type="button"
              aria-pressed={active}
              aria-busy={busy || undefined}
              disabled={busyPreset !== null}
              onClick={() => void switchPreset(preset)}
            >
              {busy ? <span className="spin" /> : null}
              <span>{t(`ctx.preset.${preset}` as "ctx.preset.standard")}</span>
            </button>
          );
        })}
      </div>
      {err ? (
        <div className="inline-err" role="alert">
          <Icon name="info" cls="xs" />
          <span>{err}</span>
        </div>
      ) : null}
      <div className="ctx-bundle-panel-doc">
        <Markdown text={current.markdown} cls="prose-a ctx-md" />
      </div>
      <div className="ctx-bundle-panel-foot">
        <button
          type="button"
          className="btn xs ghost"
          onClick={() => {
            void writeClipboardText(current.markdown).then((ok) => {
              if (ok) api.overlays.toast(t("msg.copied"), { kind: "ok" });
            });
          }}
        >
          <Icon name="copy" cls="xs" />
          <span>{t("ctx.copyRaw")}</span>
        </button>
        <button
          type="button"
          className="btn xs ghost"
          onClick={() => {
            close();
            api.openTab(agentKey(current.sourceAgentId), {
              dest: "workbench",
              beside: paneId ? { paneId } : true,
            });
          }}
        >
          <Icon name="splitR" cls="xs" />
          <span>{t("ctx.openSource")}</span>
        </button>
      </div>
    </div>
  );
}

function ContextBundleChip({
  mat,
  paneId,
  onUpdate,
  onRemove,
}: {
  mat: Extract<DraftMaterial, { kind: "context_bundle" }>;
  paneId?: string | undefined;
  onUpdate: (next: Extract<DraftMaterial, { kind: "context_bundle" }>) => void;
  onRemove: () => void;
}) {
  const api = useShell();
  const t = useT();
  const label = t("ctx.chipLabel", { title: mat.sourceTitle });
  const meta = t("ctx.chipMeta", {
    turns: mat.turnCount,
    tokens: formatContextTokens(mat.estimatedTokens),
  });

  return (
    <div className="draft-material is-context-bundle" data-status="ready">
      <button
        type="button"
        className="draft-material-open ctx-bundle-open"
        aria-haspopup="dialog"
        title={`${label} (${meta})`}
        onClick={(ev) => {
          api.overlays.popover(
            ev.currentTarget,
            (close) => <ContextBundlePopover initial={mat} paneId={paneId} onUpdate={onUpdate} close={close} />,
            { side: "top", align: "start", cls: "ctx-bundle-pop" },
          );
        }}
      >
        <span className="material-symbol">
          <Icon name="branch" />
        </span>
        <span className="material-name">{label}</span>
        <span className="ctx-bundle-meta num">{meta}</span>
      </button>
      <button type="button" className="draft-material-remove" aria-label={t("ctx.chipRemove")} onClick={onRemove}>
        <Icon name="x" cls="xs" />
      </button>
    </div>
  );
}
