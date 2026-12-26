// Companion composer: built directly on Ramulus Workbench's shared composer stack
// (`.dock > .dock-in > .composer`, `ComposerEditor`, `ComposerTriggerPop`,
// `ExecChip`, `ModelChip`, `.draft-materials`, `.cbar`,
// `.send` / `.send-split` + `.stopb`, `.composer-voice-status`, and `useImageLightbox`).
import type { CompanionLocalDraft, CompanionUpload } from "@ramulus/client";
import type {
  AgentCapabilities,
  AttachmentRef,
  CompanionConfigurePatch,
  CompanionInstanceConfig,
  CompanionMatter,
  CompanionMessageRef,
  CompanionSummary,
  HostCompanionDefaults,
  PermissionMode,
  RuntimeModel,
  Workspace,
} from "@ramulus/core";
import {
  companionExecutorSettings,
  companionFsWorkspaceId,
  defaultCompanionExecutor,
  rawExecutorKey,
} from "@ramulus/core";
import {
  type DragEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useCompanionModelPreferences } from "../model/host-composer-memory.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import type { DraftMaterial } from "../state/draft-store.ts";
import { resolveShortcutEvent } from "../state/shortcuts.ts";
import { newId, useShortcutChord, useUi } from "../state/ui-store.ts";
import { type AgentPickerOptions, ExecChip, openAgentPicker } from "../workbench/AgentPicker.tsx";
import { ChristmasTrim } from "../workbench/ChristmasTrim.tsx";
import {
  type AttachMenuAction,
  composerControlVisible,
  openComposerAttachMenu,
} from "../workbench/ComposerAttachMenu.tsx";
import { ComposerEditor, type ComposerEditorHandle, type ComposerTrigger } from "../workbench/ComposerEditor.tsx";
import { ComposerModeBar, useExpandedSurfaceMotion } from "../workbench/ComposerModeBar.tsx";
import { ComposerTriggerPop } from "../workbench/ComposerTriggerPop.tsx";
import { DraftMaterials, draftThumbnails } from "../workbench/DraftMaterials.tsx";
import { ModelChip, type ModelChipHandle, type ModelChipProps, modelDisplayName } from "../workbench/ModelPicker.tsx";
import { modelSupportsFast, resolveModel } from "../workbench/model/composer.ts";
import { formatSnippetForPrompt, type LongPasteClassification } from "../workbench/model/composer-snippet.ts";
import { openWorkspaceFile } from "../workbench/model/file-navigation.ts";
import { fuzzyScore } from "../workbench/model/mentions.ts";
import { isDraftMaterialPulsed, useDraftMaterialPulseVersion } from "../workbench/model/selection-handoff.ts";
import { modelPickerPreferences } from "../workbench/model-picker-preferences.ts";
import { dataUrlToFile } from "../workbench/rich/data-url.ts";
import { useImageLightbox } from "../workbench/rich/ImageLightbox.tsx";
import {
  isLocalMediaHost,
  shouldMobileOptimizeUpload,
  shouldSkipClientThumbnail,
} from "../workbench/rich/image-policy.ts";
import { MOBILE_COMPRESS_THRESHOLD, processImageAttachment } from "../workbench/rich/image-processor.ts";
import {
  finalizeFileInputSelection,
  isHeicImageFile,
  normalizePickedImageFile,
  triggerPwaFilePicker,
} from "../workbench/rich/pwa-file-picker.ts";
import { SnippetPopover } from "../workbench/SnippetPopover.tsx";
import { UserMessageContent } from "../workbench/UserMessageContent.tsx";
import { useCompactComposer, useFoldedDraftCaretLock } from "../workbench/use-compact-composer.ts";
import type { TriggerCandidate, TriggerSection } from "../workbench/use-composer-triggers.ts";
import { useEffortShortcut } from "../workbench/use-effort-shortcut.ts";
import { useActiveExecutorCatalog } from "../workbench/use-executor-catalog.ts";
import { useVoiceDictation } from "../workbench/use-voice-dictation.ts";
import { VoiceDictationBar, VoiceDictationButton } from "../workbench/VoiceDictationBar.tsx";
import { useCompanionCapsuleMotion } from "./companion-capsule-motion.ts";
import {
  addCompanionAttachedRef,
  type CompanionStageContextItem,
  clearCompanionAttachedRefs,
  companionRefKey,
  removeCompanionAttachedRef,
  useCompanionAttachedRefs,
} from "./companion-composer-refs.ts";
import { setCompanionComposerListening } from "./companion-motion.ts";
import { type CompanionReplyQuote, formatQuotedMessage } from "./companion-reply-quote.ts";
import { draftImageRatios, useCompanionDraft, type useCompanionVoice } from "./use-companion.ts";

interface CompanionDraftAttachment {
  id: string;
  name: string;
  kind: "image" | "file";
  status: "uploading" | "ready" | "error";
  localUrl?: string;
  width?: number;
  height?: number;
  size?: number;
  file?: File;
  ref?: AttachmentRef;
  error?: string;
}

export interface CompanionComposerProps {
  companion: CompanionSummary;
  companions: readonly CompanionSummary[];
  matters: readonly CompanionMatter[];
  activeMatter: CompanionMatter | null;
  draft?: CompanionLocalDraft | null | undefined;
  setDraft: (text: string, opts?: { matterId?: string | null; mode?: "queue" | "steer"; immediate?: boolean }) => void;
  clearDraft: () => Promise<void>;
  voice: ReturnType<typeof useCompanionVoice>;
  config?: CompanionInstanceConfig | null | undefined;
  hostDefaults?: HostCompanionDefaults | null | undefined;
  runningTurnId?: string | null;
  observed?: RuntimeModel | undefined;
  pendingApprovals?: number | undefined;
  /** True when the Companion chat has no messages yet, giving the centered composer calm studio prominence. */
  isEmpty?: boolean | undefined;
  onStop?: (() => Promise<unknown>) | undefined;
  onConfigureExec?: ((patch: NonNullable<CompanionConfigurePatch["mainExec"]>) => Promise<unknown>) | undefined;
  onConfigurePermission?: ((mode: PermissionMode | null) => Promise<unknown>) | undefined;
  historyPrompts?: readonly string[] | undefined;
  disabled?: boolean | undefined;
  /** Recovery notices (offline, paused, directory unavailable) stacked right above the composer. */
  notices?: ReactNode;
  replyQuote?: CompanionReplyQuote | null | undefined;
  onClearReplyQuote?: (() => void) | undefined;
  onClearMatter: () => void;
  stageContexts?: readonly CompanionStageContextItem[];
  onRegisterDropIngest?: ((ingest: ((files: FileList | readonly File[]) => void) | null) => void) | undefined;
  onSend: (input: {
    text: string;
    matterId: string | null;
    mode: "queue" | "steer";
    attachments: AttachmentRef[];
    refs: CompanionMessageRef[];
    upload?: CompanionUpload;
  }) => Promise<unknown>;
}

export function resolveCompanionAttachmentCapabilityWarning(
  caps: Pick<AgentCapabilities, "imageInput" | "fileAttachment" | "attachments">,
  execName: string,
  attachments: readonly { kind: string }[],
  t: T,
): string | null {
  if (attachments.length === 0) return null;
  const hasImg = attachments.some((a) => a.kind === "image");
  const hasFile = attachments.some((a) => a.kind === "file");
  const imgsUnsupported =
    hasImg && (caps.imageInput === false || (caps.imageInput === undefined && caps.attachments?.images === false));
  const filesUnsupported =
    hasFile &&
    (caps.fileAttachment === false || (caps.fileAttachment === undefined && caps.attachments?.files === false));
  if (imgsUnsupported && filesUnsupported) return t("companion.composer.unsupportedBoth", { exec: execName });
  if (imgsUnsupported) return t("companion.composer.unsupportedImages", { exec: execName });
  if (filesUnsupported) return t("companion.composer.unsupportedFiles", { exec: execName });
  return null;
}

export const CompanionComposer = memo(function CompanionComposer({
  companion,
  companions,
  matters,
  activeMatter,
  config,
  hostDefaults,
  runningTurnId = null,
  observed,
  isEmpty = false,
  onStop,
  onConfigureExec,
  historyPrompts,
  notices,
  draft: draftProp,
  setDraft,
  clearDraft,
  voice,
  disabled = false,
  replyQuote = null,
  onClearReplyQuote,
  onClearMatter,
  stageContexts = [],
  onRegisterDropIngest,
  onSend,
}: CompanionComposerProps) {
  const api = useShell();
  const t = useT();
  const tier = useFormTier();
  const env = useDeviceEnvironment();
  const lightbox = useImageLightbox();
  const expandKbd = useShortcutChord("expand-composer");
  const sendKeyPref = useUi((s) => s.prefs.sendKey);
  const hostSource = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion.hostId));
  const hostOnline = useHostTree((s) => (hostSource ? hostSource.connection === "live" : s.connection === "live"));
  const rawExecutors = useHostTree((s) => s.executors);
  const executors = useMemo(
    () => (hostSource && api.host.directory ? api.host.directory.executors(hostSource.key) : rawExecutors),
    [api.host.directory, hostSource, rawExecutors],
  );
  const workspaces = useHostTree((s) => s.workspaces);
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isTouchOrMobile = env.formFactor !== "desktop" || env.input.primaryPointer === "coarse";
  // Keep the Workbench's folded single-line composer for phone-sized surfaces.
  // Tablets have enough horizontal room for the regular multiline editor, even
  // when they use a coarse pointer or a short H5 viewport.
  const isCompactSurface = tier === "mobile";
  const editorRef = useRef<ComposerEditorHandle>(null);
  const modelChipRef = useRef<ModelChipHandle>(null);
  const capsuleExpandStateRef = useRef<{
    mobileVisuallyCompact: boolean;
    restingCapsule: boolean;
    text: string;
  }>({
    mobileVisuallyCompact: false,
    restingCapsule: false,
    text: "",
  });
  const foldedCaretLock = useFoldedDraftCaretLock({
    isRestingCapsule: () => capsuleExpandStateRef.current.restingCapsule,
    getText: () => capsuleExpandStateRef.current.text,
    focusEnd: () => editorRef.current?.focus(),
  });
  const storeDraft = useCompanionDraft(companion.companionId, draftProp === undefined);
  const draft = draftProp !== undefined ? draftProp : storeDraft;
  const attachedRefs = useCompanionAttachedRefs(companion.companionId);
  // Pane contents are suggestions. Only an explicit attachment can enter the payload.
  const suggestions = stageContexts.filter(
    (item) => !attachedRefs.some((ref) => ref.key === companionRefKey(item.ref)),
  );

  const companionTargetKey = `companion-main:${companion.companionId}`;
  const rawCompanionMaterials = useUi((s) => s.draftMaterials[companionTargetKey]);
  useDraftMaterialPulseVersion();
  const snippets = useMemo(
    () =>
      (rawCompanionMaterials ?? []).filter(
        (m): m is Extract<DraftMaterial, { kind: "snippet" }> => m.kind === "snippet",
      ),
    [rawCompanionMaterials],
  );
  const setSnippets = useCallback(
    (
      updater:
        | Extract<DraftMaterial, { kind: "snippet" }>[]
        | ((prev: Extract<DraftMaterial, { kind: "snippet" }>[]) => Extract<DraftMaterial, { kind: "snippet" }>[]),
    ) => {
      api.ui.getState().set((s) => {
        const curAll = s.draftMaterials[companionTargetKey] ?? [];
        const prevSnips = curAll.filter((m): m is Extract<DraftMaterial, { kind: "snippet" }> => m.kind === "snippet");
        const nonSnips = curAll.filter((m) => m.kind !== "snippet");
        const nextSnips = typeof updater === "function" ? updater(prevSnips) : updater;
        const merged = [...nonSnips, ...nextSnips];
        const map = { ...s.draftMaterials };
        if (merged.length === 0) delete map[companionTargetKey];
        else map[companionTargetKey] = merged;
        return { draftMaterials: map };
      });
    },
    [api.ui, companionTargetKey],
  );
  const [text, setText] = useState(draft?.text ?? "");
  const [autoExpandForContent, setAutoExpandForContent] = useState(false);
  const hasMultilineDraft = text.includes("\n") || autoExpandForContent;

  const handleMobileCompactExpand = useCallback(() => {
    if (!capsuleExpandStateRef.current.mobileVisuallyCompact) return;
    foldedCaretLock.onExpand();
  }, [foldedCaretLock]);
  const {
    box: composerRef,
    compact,
    expanded: compactExpanded,
    interruptMotion: interruptCompact,
  } = useCompactComposer(isCompactSurface, {
    alwaysCompact: true,
    forceExpanded: hasMultilineDraft,
    resetKey: companion.companionId,
    onExpand: handleMobileCompactExpand,
  });

  // The resting capsule intentionally clips the editor to one line. Measure that
  // clipped editor instead of estimating from character count so Agent, model,
  // effort, voice, and send controls all reduce the available width naturally.
  // Once content needs a second line, keep the expanded state for this draft to
  // avoid an expand/collapse flicker while the user edits around the boundary.
  useLayoutEffect(() => {
    if (text.length === 0) {
      setAutoExpandForContent((current) => (current ? false : current));
      return;
    }
    if (text.includes("\n") || autoExpandForContent) return;

    const composer = composerRef.current;
    const editor = composer?.querySelector<HTMLElement>(".composer-editor");
    if (!composer || !editor) return;
    const line = editor.querySelector<HTMLElement>("p");
    const overflowTarget = line ?? editor;

    let frame = 0;
    const cancelCheck = () => {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    };
    const checkOverflow = () => {
      frame = 0;
      if (text.length === 0 || text.includes("\n") || autoExpandForContent) return;
      if (overflowTarget.clientWidth <= 0) return;
      const overflowsHorizontally = overflowTarget.scrollWidth > overflowTarget.clientWidth + 1;
      const overflowsVertically = editor.scrollHeight > editor.clientHeight + 1;
      if (overflowsHorizontally || overflowsVertically) {
        setAutoExpandForContent(true);
      }
    };
    const scheduleCheck = () => {
      cancelCheck();
      frame = requestAnimationFrame(checkOverflow);
    };

    scheduleCheck();
    const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleCheck);
    resizeObserver?.observe(composer);
    resizeObserver?.observe(editor);
    const mutationObserver = new MutationObserver(scheduleCheck);
    mutationObserver.observe(editor, { childList: true, subtree: true, characterData: true });

    return () => {
      cancelCheck();
      resizeObserver?.disconnect();
      mutationObserver.disconnect();
    };
  }, [autoExpandForContent, composerRef, text]);

  const [attachments, setAttachments] = useState<CompanionDraftAttachment[]>([]);
  const submission = useRef(0);
  const uploads = useRef(new Map<string, Promise<AttachmentRef | undefined>>());
  const [stoppingTurnId, setStoppingTurnId] = useState<string | null>(null);
  const running = runningTurnId !== null;
  const stopping = running && stoppingTurnId === runningTurnId;
  const [composerError, setComposerError] = useState<string | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(false);
  const [previewMode, setPreviewMode] = useState(false);
  const captureExpandMotion = useExpandedSurfaceMotion(composerRef, editorExpanded);
  const toggleEditorExpanded = useCallback(() => {
    captureExpandMotion();
    triggerHaptic(api.platform, api.ui, "selection");
    setEditorExpanded((v) => !v);
  }, [api.platform, api.ui, captureExpandMotion]);
  const [trigger, setTrigger] = useState<(ComposerTrigger & { sel: number }) | null>(null);
  const [dragging, setDragging] = useState(false);

  const mentionPopRef = useRef<HTMLDivElement>(null);
  const mentionInteractingRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissedTriggerRef = useRef<string | null>(null);
  const tokenRefMapRef = useRef<Map<string, CompanionMessageRef>>(new Map());
  const recallIdxRef = useRef(-1);
  const isRecallingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  const attachmentsRef = useRef<CompanionDraftAttachment[]>(attachments);
  attachmentsRef.current = attachments;

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const imgInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textRef = useRef(text);
  textRef.current = text;

  const revokeAttachmentUrls = useCallback((list: readonly CompanionDraftAttachment[]) => {
    for (const item of list) {
      if (item.localUrl?.startsWith("blob:")) {
        try {
          URL.revokeObjectURL(item.localUrl);
        } catch {
          // ignore
        }
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      revokeAttachmentUrls(attachmentsRef.current);
    };
  }, [revokeAttachmentUrls]);

  // Keep local text synced across Companion switches, async initial draft hydration, and external starter fills
  const syncStateRef = useRef<{ companionId: string; lastDraftText: string }>({
    companionId: companion.companionId,
    lastDraftText: draft?.text ?? "",
  });
  useEffect(() => {
    const incoming = draft?.text ?? "";
    if (syncStateRef.current.companionId !== companion.companionId) {
      syncStateRef.current = { companionId: companion.companionId, lastDraftText: incoming };
      revokeAttachmentUrls(attachmentsRef.current);
      setText(incoming);
      setAttachments([]);
      setAutoExpandForContent(false);
      tokenRefMapRef.current.clear();
      setTrigger(null);
      setEditorExpanded(false);
      setPreviewMode(false);
      setComposerError(null);
      recallIdxRef.current = -1;
      return;
    }
    if (incoming && incoming !== syncStateRef.current.lastDraftText) {
      syncStateRef.current.lastDraftText = incoming;
      setText(incoming);
    }
  }, [draft?.text, companion.companionId, revokeAttachmentUrls]);

  const { target, memory, preferences } = useCompanionModelPreferences(companion.hostId);
  const context = { executors, preferences };
  const effective = companionExecutorSettings(hostDefaults ?? null, config ?? null, "main", context);
  const activeExec = effective.executor
    ? findExecutorByRawKey(executors, effective.executor)
    : defaultCompanionExecutor(executors);
  const activeExecId = activeExec?.id ?? effective.executor;
  const hidden = useTabHidden();
  const catalog = useActiveExecutorCatalog(activeExec, !hidden && !!onConfigureExec, { hydrate: true });
  const resolvedModel = resolveModel(activeExec, effective.model, effective.effort);
  const currentModelOption = resolvedModel.model ?? undefined;
  const fastActive = modelSupportsFast(activeExec, currentModelOption) && effective.fast;
  const uploadWorkspaceId = useMemo(
    () =>
      workspaces.find(
        (w) => w.hostId === companion.hostId && w.path === config?.workspacePath && !w.archived && !w.unavailable,
      )?.id ??
      workspaces.find((w) => w.hostId === companion.hostId && !w.archived && !w.unavailable)?.id ??
      "",
    [companion.hostId, config?.workspacePath, workspaces],
  );

  // Build grouped `@` trigger candidates for shared ComposerTriggerPop (Matters, Workspaces, sibling Companions)
  const triggerData = useMemo(() => {
    const raw: Array<{ cand: TriggerCandidate; companionRef: CompanionMessageRef | null }> = [];
    for (const m of matters) {
      if (m.status === "archived") continue;
      const slug = m.slug || m.title;
      const ref: CompanionMessageRef = { kind: "matter", matterId: m.matterId, slug: m.slug, title: m.title };
      raw.push({
        companionRef: ref,
        cand: {
          kind: "file",
          group: "matters",
          key: `matter:${m.matterId}`,
          label: m.title,
          sub: `@${slug}`,
          detail: `${t("companion.matters")} · ${m.title} (@${slug})`,
          ref: `matter:${m.matterId}`,
          token: `@${slug}`,
          icon: "goal",
          tone: "command",
          ...(m.status === "blocked"
            ? { badge: t("companion.matter.status.blocked"), badgeTone: "live" as const }
            : {}),
          score: 100,
        },
      });
    }
    const visibleWorkspaces = (workspaces ?? []).filter((w: Workspace) => !w.archived && w.role !== "companion");
    for (const ws of visibleWorkspaces) {
      const wsName = ws.name || ws.path.split("/").filter(Boolean).pop() || ws.id;
      const ref: CompanionMessageRef = { kind: "file", workspaceId: ws.id, path: "" };
      raw.push({
        companionRef: ref,
        cand: {
          kind: "worktree",
          group: "workspaces",
          key: `ws:${ws.id}`,
          label: wsName,
          sub: ws.path,
          detail: `${wsName} · ${ws.path}`,
          ref: `ws:${ws.id}`,
          token: `@${wsName}`,
          icon: "folder",
          tone: "worktree",
          score: 90,
        },
      });
    }
    for (const p of companions) {
      if (p.companionId === companion.companionId) continue;
      raw.push({
        companionRef: null,
        cand: {
          kind: "agent",
          group: "companions",
          key: `companion:${p.companionId}`,
          label: p.name,
          sub: `@companion:${p.slug}`,
          detail: `${p.name} (@companion:${p.slug})`,
          ref: `companion:${p.companionId}`,
          token: `@companion:${p.slug}`,
          icon: "companion",
          tone: "agent",
          score: 80,
        },
      });
    }

    const refByKey = new Map<string, CompanionMessageRef>();
    for (const entry of raw) {
      if (entry.companionRef) refByKey.set(entry.cand.ref, entry.companionRef);
    }

    const q = (trigger?.query ?? "").trim();
    const scored: TriggerCandidate[] = [];
    for (const { cand } of raw) {
      if (!q) {
        scored.push(cand);
        continue;
      }
      const s1 = fuzzyScore(q, cand.label);
      const s2 = fuzzyScore(q, cand.sub);
      const best = Math.max(s1, s2);
      if (best > 0) scored.push({ ...cand, score: best });
    }
    if (q) scored.sort((a, b) => b.score - a.score);

    const groups: Array<{ id: TriggerSection["id"]; label: string }> = [
      { id: "matters", label: t("companion.matters") },
      { id: "workspaces", label: t("sidebar.workspaces") },
      { id: "companions", label: t("rail.companion") },
    ];
    const sections: TriggerSection[] = [];
    const flat: TriggerCandidate[] = [];
    for (const g of groups) {
      const items = scored.filter((c) => c.group === g.id).slice(0, 8);
      if (items.length === 0) continue;
      sections.push({ id: g.id, label: g.label, items });
      flat.push(...items);
    }
    return { sections, flat, totalAvailable: raw.length, refByKey };
  }, [matters, companion.companionId, companions, t, trigger?.query, workspaces]);

  const updateText = useCallback(
    (next: string) => {
      submission.current++;
      syncStateRef.current.lastDraftText = next;
      setText(next);
      setDraft(next, { matterId: activeMatter?.matterId ?? null, mode: "steer" });
    },
    [activeMatter?.matterId, setDraft],
  );

  const pickTriggerCandidate = useCallback(
    (cand: TriggerCandidate) => {
      if (!trigger) return;
      const companionRef = triggerData.refByKey.get(cand.ref);
      if (companionRef) {
        tokenRefMapRef.current.set(cand.ref, companionRef);
      }
      const chipLabel = cand.token.startsWith("@") ? cand.token.slice(1) : cand.label;
      editorRef.current?.insertToken(
        {
          kind: cand.kind,
          ref: cand.ref,
          label: chipLabel,
          token: cand.token,
        },
        { from: trigger.from, to: trigger.to },
      );
      dismissedTriggerRef.current = null;
      setTrigger(null);
      triggerHaptic(api.platform, api.ui, "selection");
    },
    [api.platform, api.ui, trigger, triggerData.refByKey],
  );

  // Focus composer when a quote reply is selected
  useEffect(() => {
    if (replyQuote) {
      requestAnimationFrame(() => editorRef.current?.focus());
    }
  }, [replyQuote]);

  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  useEffect(() => {
    const controllers = uploadControllersRef.current;
    return () => {
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
    };
  }, []);

  const uploadSingleDraft = useCallback(
    async (draftId: string, file: File, isImg: boolean, detached = false) => {
      const companionUploadFn = api.host.client.companion?.uploadAttachment;
      const wsUploadFn = api.host.client.uploadAttachment;
      const canUseCompanionUpload = typeof companionUploadFn === "function";
      const canUseWsUpload = typeof wsUploadFn === "function" && Boolean(uploadWorkspaceId);
      if (!canUseCompanionUpload && !canUseWsUpload) {
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === draftId ? { ...item, status: "error", error: t("composer.attach.fileUnsupported") } : item,
          ),
        );
        return;
      }
      uploadControllersRef.current.get(draftId)?.abort();
      const controller = new AbortController();
      if (!detached) uploadControllersRef.current.set(draftId, controller);
      const doUpload = (payload: Parameters<NonNullable<typeof wsUploadFn>>[1]) => {
        if (typeof companionUploadFn === "function")
          return companionUploadFn(companion.companionId, payload, controller.signal);
        if (typeof wsUploadFn === "function") return wsUploadFn(uploadWorkspaceId, payload, controller.signal);
        return Promise.reject(new Error("Upload unavailable"));
      };
      try {
        let ref: AttachmentRef | undefined;
        if (isImg) {
          const isLocal = isLocalMediaHost(api.host, uploadWorkspaceId || companion.companionId);
          // Isolate client-side image preprocessing from upload errors so a failed/timed-out upload
          // never silently retries a second full upload.
          let uploadPayload: Parameters<NonNullable<typeof wsUploadFn>>[1];
          try {
            const normalizedFile = await normalizePickedImageFile(file);
            const processed = await processImageAttachment(normalizedFile, {
              skipThumbnail: shouldSkipClientThumbnail({ isLocalHost: isLocal, fileSize: normalizedFile.size }),
              mobileOptimize: shouldMobileOptimizeUpload({
                fileSize: normalizedFile.size,
                thresholdBytes: MOBILE_COMPRESS_THRESHOLD,
                platformKind: api.platform.kind,
                compactViewport: isCompactSurface,
                isLocalHost: isLocal,
              }),
            });
            uploadPayload = {
              data: processed.blob,
              name: processed.name,
              mime: processed.mime,
              kind: "image",
              sha256: processed.sha256,
              width: processed.width,
              height: processed.height,
              lqip: processed.lqip,
              thumb: processed.thumb,
            };
          } catch {
            // Fallback when offscreen image processing is unavailable (e.g. non-canvas runtime)
            uploadPayload = {
              data: file,
              name: file.name || "image.png",
              mime: file.type || "image/png",
              kind: "image",
            };
          }
          if (controller.signal.aborted) return;
          ref = await doUpload(uploadPayload);
        } else {
          ref = await doUpload({
            data: file,
            name: file.name || "file",
            mime: file.type || "application/octet-stream",
            kind: "file",
          });
        }
        if (controller.signal.aborted) return;
        if (!mountedRef.current || detached || !uploadControllersRef.current.has(draftId)) return ref;
        if (ref) {
          setAttachments((prev) =>
            prev.map((item) =>
              item.id === draftId
                ? {
                    ...item,
                    status: "ready",
                    ref,
                    ...(ref.width ? { width: ref.width } : {}),
                    ...(ref.height ? { height: ref.height } : {}),
                    ...(ref.size ? { size: ref.size } : {}),
                  }
                : item,
            ),
          );
          return ref;
        } else {
          setAttachments((prev) =>
            prev.map((item) =>
              item.id === draftId ? { ...item, status: "error", error: t("media.loadFailed") } : item,
            ),
          );
        }
      } catch (err) {
        if (!mountedRef.current || detached || controller.signal.aborted || !uploadControllersRef.current.has(draftId))
          return;
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === draftId ? { ...item, status: "error", error: formatUserError(err, t) } : item,
          ),
        );
      } finally {
        if (uploadControllersRef.current.get(draftId) === controller) {
          uploadControllersRef.current.delete(draftId);
        }
      }
    },
    [api.host, api.platform.kind, isCompactSurface, companion.companionId, t, uploadWorkspaceId],
  );

  const ingestFiles = useCallback(
    (incoming: FileList | readonly File[] | null) => {
      if (!incoming || incoming.length === 0) return;
      setComposerError(null);
      const files = Array.from(incoming);
      const nextItems: CompanionDraftAttachment[] = files.map((file) => {
        const isImg =
          file.type.startsWith("image/") ||
          isHeicImageFile(file) ||
          (!file.type && /\.(png|jpe?g|webp|gif|avif|svg)$/i.test(file.name));
        const localUrl = isImg && typeof URL.createObjectURL === "function" ? URL.createObjectURL(file) : undefined;
        return {
          id: newId("att"),
          name: file.name || (isImg ? "image.png" : "file"),
          kind: isImg ? "image" : "file",
          status: "uploading",
          size: file.size,
          file,
          ...(localUrl ? { localUrl } : {}),
        };
      });
      setAttachments((prev) => [...prev, ...nextItems]);
      for (const item of nextItems) {
        if (item.file) uploads.current.set(item.id, uploadSingleDraft(item.id, item.file, item.kind === "image"));
      }
    },
    [uploadSingleDraft],
  );

  useEffect(() => {
    if (!onRegisterDropIngest) return;
    onRegisterDropIngest(ingestFiles);
    return () => onRegisterDropIngest(null);
  }, [ingestFiles, onRegisterDropIngest]);

  const removeAttachment = useCallback(
    (item: CompanionDraftAttachment) => {
      const ctrl = uploadControllersRef.current.get(item.id);
      if (ctrl) {
        ctrl.abort();
        uploadControllersRef.current.delete(item.id);
      }
      uploads.current.delete(item.id);
      revokeAttachmentUrls([item]);
      setAttachments((prev) => prev.filter((a) => a.id !== item.id));
    },
    [revokeAttachmentUrls],
  );

  const retryAttachment = useCallback(
    (item: CompanionDraftAttachment) => {
      if (!item.file) return;
      setAttachments((prev) =>
        prev.map((a) => {
          if (a.id !== item.id) return a;
          const { error: _err, ...rest } = a;
          return { ...rest, status: "uploading" };
        }),
      );
      uploads.current.set(item.id, uploadSingleDraft(item.id, item.file, item.kind === "image"));
    },
    [uploadSingleDraft],
  );

  const snapScreen = useCallback(
    async (mode: "screen" | "window") => {
      const cap = api.platform.desktop?.captureScreen;
      if (!cap) return;
      try {
        const shot = await cap(mode);
        if (!shot?.dataUrl) return;
        const name = `${shot.name || mode}-${Date.now()}.png`;
        const file = dataUrlToFile(shot.dataUrl, name);
        ingestFiles([file]);
      } catch (err) {
        setComposerError(formatUserError(err, t));
      }
    },
    [api.platform.desktop, ingestFiles, t],
  );

  const appendDictatedText = useCallback(
    (incoming: string) => {
      const trimmed = incoming.trim();
      if (!trimmed) return;
      const cur = textRef.current;
      const joined = cur.trim() ? `${cur.trimEnd()} ${trimmed}` : trimmed;
      updateText(joined);
      requestAnimationFrame(() => editorRef.current?.focus());
    },
    [updateText],
  );

  const voiceDictation = useVoiceDictation({
    targetKey: companion.companionId,
    hostId: companion.hostId,
    disabled: disabled || !hostOnline || !voice.sttEnabled,
    prewarm: voice.sttEnabled && hostOnline,
    onCommitText: appendDictatedText,
  });

  const hasExplicitMaterials = Boolean(
    attachments.length > 0 || snippets.length > 0 || attachedRefs.length > 0 || replyQuote,
  );
  // Desktop keeps the Companion-specific ambient capsule. Tablet starts in the
  // regular multiline composer so the first message has room to breathe.
  const companionCapsuleEnabled = tier === "wide";
  const hasReference = text.includes("ramulus://");
  const companionCapsuleForceExpanded = Boolean(
    hasExplicitMaterials ||
      hasReference ||
      hasMultilineDraft ||
      composerError ||
      editorExpanded ||
      dragging ||
      trigger ||
      voiceDictation.phase !== "idle",
  );
  const { expanded: companionCapsuleExpanded, interruptMotion: interruptCapsule } = useCompanionCapsuleMotion(
    composerRef,
    {
      enabled: companionCapsuleEnabled,
      expandOnFocus: false,
      forceExpanded: companionCapsuleForceExpanded,
      resetKey: companion.companionId,
      onExpand: foldedCaretLock.onExpand,
    },
  );
  const mobileVisuallyCompact =
    isCompactSurface &&
    compact &&
    !compactExpanded &&
    voiceDictation.phase === "idle" &&
    !hasExplicitMaterials &&
    !hasReference &&
    !composerError;
  capsuleExpandStateRef.current = {
    mobileVisuallyCompact,
    restingCapsule:
      !disabled &&
      ((mobileVisuallyCompact && !compactExpanded) ||
        (companionCapsuleEnabled && !companionCapsuleExpanded && !companionCapsuleForceExpanded)),
    text,
  };

  const hasSendablePayload = text.trim().length > 0 || snippets.length > 0 || attachments.length > 0;
  const canSend = hasSendablePayload && !disabled;

  useEffect(() => {
    if (!editorExpanded && previewMode) setPreviewMode(false);
  }, [editorExpanded, previewMode]);

  const handlePasteLongText = useCallback(
    (pasted: string, meta?: LongPasteClassification): boolean => {
      const lineCount = meta?.lineCount ?? pasted.split("\n").length;
      const pasteKind = meta?.kind ?? "text";
      const pasteMode: "text" | "code" = pasteKind === "code" || pasteKind === "log" ? "code" : "text";
      const chipKey =
        pasteKind === "code"
          ? "composer.pasteChipCode"
          : pasteKind === "log"
            ? "composer.pasteChipLog"
            : "composer.pasteChip";
      setSnippets((prev) => [
        ...prev,
        {
          id: newId("paste"),
          kind: "snippet",
          name: t(chipKey, { lines: lineCount }),
          content: pasted,
          lineCount,
          collapsiblePaste: true,
          pasteMode,
          ...(meta?.lang ? { lang: meta.lang } : {}),
        },
      ]);
      return true;
    },
    [setSnippets, t],
  );

  const attachmentCapabilityWarning = useMemo(() => {
    if (!activeExec || attachments.length === 0) return null;
    return resolveCompanionAttachmentCapabilityWarning(activeExec.capabilities, activeExec.name, attachments, t);
  }, [activeExec, attachments, t]);

  const focusEditor = useCallback(() => {
    requestAnimationFrame(() => editorRef.current?.focus());
  }, []);

  const handleSubmit = useCallback(() => {
    const trimmed = text.trim();
    const bodyText = [trimmed, ...snippets.map(formatSnippetForPrompt)].filter(Boolean).join("\n\n");
    const composedText = replyQuote ? formatQuotedMessage(replyQuote, bodyText) : bodyText;
    if (!canSend) return;
    if (voiceDictation.phase === "listening") {
      voiceDictation.finish();
      return;
    }
    if (voiceDictation.phase === "starting" || voiceDictation.phase === "transcribing") return;

    setComposerError(null);
    try {
      // Resolve structured CompanionMessageRef[] from inline editor tokens, explicitly attached refs, and user-selected side-pane context
      const seenRefKeys = new Set<string>();
      const activeRefs: CompanionMessageRef[] = [];
      const pushRef = (mapped: CompanionMessageRef | undefined) => {
        if (!mapped) return;
        const k = companionRefKey(mapped);
        if (seenRefKeys.has(k)) return;
        seenRefKeys.add(k);
        activeRefs.push(mapped);
      };
      const tokens = editorRef.current?.getTokens() ?? [];
      for (const tok of tokens) {
        pushRef(tokenRefMapRef.current.get(tok.ref));
      }
      for (const item of attachedRefs) {
        pushRef(item.ref);
      }

      if (composedText.length > 100_000 || activeRefs.length > 32 || attachments.length > 16) {
        setComposerError(t("err.invalidInput"));
        return;
      }

      // Hand ownership to this submission. Removing the draft or leaving the
      // conversation must no longer abort its uploads. Reuse successful refs on retry.
      const jobs = attachments.map((item) => {
        let ready = item.ref;
        let pending = uploads.current.get(item.id);
        return async () => {
          if (ready) return ready;
          if (!item.file) throw new Error(t("companion.err.uploadFailed"));
          ready = await (pending ?? uploadSingleDraft(item.id, item.file, item.kind === "image", true));
          pending = undefined;
          if (!ready) throw new Error(t("companion.err.uploadFailed"));
          return ready;
        };
      });
      // Release the temporary dock margin before the stream measures the
      // outgoing row. An interrupted bloom must never commit a second scroll.
      interruptCompact();
      interruptCapsule();
      const pending = onSend({
        text: composedText,
        matterId: activeMatter?.matterId ?? null,
        mode: "steer",
        attachments: attachments.flatMap((item) => (item.ref ? [item.ref] : [])),
        refs: activeRefs,
        ...(jobs.length
          ? {
              upload: {
                files: attachments.flatMap((item) => (item.file ? [item.file] : [])),
                prepare: () => Promise.all(jobs.map((job) => job())),
              },
            }
          : {}),
      });
      for (const item of attachments) {
        uploads.current.delete(item.id);
        uploadControllersRef.current.delete(item.id);
      }
      editorRef.current?.clear();
      const version = ++submission.current;
      void pending.catch((err) => {
        if (!mountedRef.current || syncStateRef.current.companionId !== companion.companionId) return;
        if (version === submission.current && !attachments.length && !snippets.length) setText(text);
        setComposerError(formatUserError(err, t));
      });
      syncStateRef.current.lastDraftText = "";
      setText("");
      onClearReplyQuote?.();
      revokeAttachmentUrls(attachmentsRef.current);
      setAttachments([]);
      setSnippets([]);
      clearCompanionAttachedRefs(companion.companionId);
      tokenRefMapRef.current.clear();
      setTrigger(null);
      setEditorExpanded(false);
      setPreviewMode(false);
      recallIdxRef.current = -1;
      void clearDraft().catch((err) => {
        if (mountedRef.current && syncStateRef.current.companionId === companion.companionId)
          setComposerError(formatUserError(err, t));
      });
      focusEditor();
    } catch (err) {
      setComposerError(formatUserError(err, t));
    }
  }, [
    attachments,
    canSend,
    interruptCompact,
    interruptCapsule,
    focusEditor,
    uploadSingleDraft,
    activeMatter?.matterId,
    attachedRefs,
    clearDraft,
    onClearReplyQuote,
    onSend,
    companion.companionId,
    replyQuote,
    revokeAttachmentUrls,

    setSnippets,
    snippets,
    t,
    text,

    voiceDictation.finish,
    voiceDictation.phase,
  ]);

  const onDragEnter = (e: DragEvent) => {
    if (disabled || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current++;
    setDragging(true);
  };
  const onDragOver = (e: DragEvent) => {
    if (disabled || !e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    dragDepthRef.current = 0;
    setDragging(false);
    if (disabled || e.defaultPrevented) return;
    const dropped = Array.from(e.dataTransfer?.files ?? []);
    if (dropped.length === 0) return;
    e.preventDefault();
    ingestFiles(dropped);
  };

  const openAttachMenu = (anchor: HTMLElement) => {
    const files: AttachMenuAction[] = isTouchOrMobile
      ? [
          {
            id: "photos",
            label: t("comp.attachPhotos"),
            detail: t("composer.attach.imageDetail"),
            icon: "image",
            run: () => {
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
            },
          },
          {
            id: "camera",
            label: t("comp.attachCamera"),
            detail: t("composer.attach.cameraDetail"),
            icon: "camera",
            run: () => {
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
            },
          },
          {
            id: "file",
            label: t("comp.attachFiles"),
            detail: t("composer.attach.fileDetail"),
            icon: "clip",
            run: () =>
              triggerPwaFilePicker(fileInputRef.current, {
                anchor,
                os: env.os,
                runtime: env.runtime,
                mode: "file",
                onFiles: ingestFiles,
              }),
          },
        ]
      : [
          {
            id: "image",
            label: t("composer.attach.image"),
            detail: t("composer.attach.imageDetail"),
            icon: "camera",
            run: () =>
              triggerPwaFilePicker(imgInputRef.current, {
                anchor,
                os: env.os,
                runtime: env.runtime,
                mode: "photos",
                onFiles: ingestFiles,
              }),
          },
          {
            id: "file",
            label: t("composer.attach.file"),
            detail: t("composer.attach.fileDetail"),
            icon: "clip",
            run: () =>
              triggerPwaFilePicker(fileInputRef.current, {
                anchor,
                os: env.os,
                runtime: env.runtime,
                mode: "file",
                onFiles: ingestFiles,
              }),
          },
        ];

    const capture: AttachMenuAction[] = api.platform.desktop?.captureScreen
      ? [
          {
            id: "capture-screen",
            label: t("composer.attach.captureScreen"),
            detail: t("composer.attach.captureScreenDetail"),
            icon: "monitor",
            run: () => void snapScreen("screen"),
          },
          {
            id: "capture-window",
            label: t("composer.attach.captureWindow"),
            detail: t("composer.attach.captureWindowDetail"),
            icon: "frame",
            run: () => void snapScreen("window"),
          },
        ]
      : [];

    const insert: AttachMenuAction[] = [
      {
        id: "mention",
        label: t("companion.composer.mentionShort"),
        icon: "at",
        shortcutOnly: composerControlVisible(anchor, "[data-composer-mention]"),
        ...(isVirtualKb ? {} : { kbd: "@" }),
        run: () => {
          dismissedTriggerRef.current = null;
          editorRef.current?.triggerMention();
        },
      },
    ];

    if (isCompactSurface && execPicker && !composerControlVisible(anchor, ".companion-exec-chip")) {
      insert.push({
        id: "executor",
        label: t("composer.exec.pick"),
        value: activeExec?.name ?? activeExecId ?? t("composer.exec.none"),
        icon: "agent",
        hasPopup: "menu",
        run: () => openAgentPicker(api.overlays, anchor, execPicker, { align: "start" }),
      });
    }
    if (isCompactSurface && modelPicker && !composerControlVisible(anchor, ".companion-model-chip")) {
      insert.push({
        id: "model",
        label: t("model.label"),
        value: modelName,
        icon: "spark",
        hasPopup: "dialog",
        run: () => modelChipRef.current?.open({ anchor, align: "start" }),
      });
    }

    openComposerAttachMenu(api.overlays, anchor, { attachments: [...files, ...capture], insert });
  };

  const imageAttachments = attachments.filter((a) => a.kind === "image" && a.localUrl);
  const chipAttachments = attachments.filter((a) => !(a.kind === "image" && a.localUrl));
  const showExpandToggle = editorExpanded || text.split("\n").length >= 4 || text.length > 260;
  const primaryKbd = sendKeyPref === "mod-enter" ? "⌘↵" : "↵";
  const attachNode = (
    <button
      type="button"
      className="chip icon"
      data-composer-add=""
      disabled={disabled}
      data-tip={t("composer.attach.tip")}
      aria-label={t("composer.attach.label")}
      aria-haspopup="menu"
      onClick={(e) => openAttachMenu(e.currentTarget)}
    >
      <Icon name="plus" />
      {attachments.length > 0 ? <span className="attach-badge num">{attachments.length}</span> : null}
    </button>
  );

  const mentionNode = (
    <button
      type="button"
      className={`chip icon mention-toggle${trigger?.kind === "@" ? " on" : ""}`}
      data-composer-mention=""
      disabled={disabled}
      aria-label={t("composer.mentionBtn")}
      aria-expanded={trigger?.kind === "@"}
      aria-haspopup="listbox"
      data-tip={t("companion.composer.mentionTip")}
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

  const execPicker: AgentPickerOptions | null =
    onConfigureExec && executors.length > 0
      ? {
          executors,
          workspaceId: uploadWorkspaceId,
          exec: activeExec,
          execId: activeExecId,
          onPick: (nextExec) => {
            void onConfigureExec({
              mode: "override",
              executor: rawExecutorKey(nextExec.id),
              model: null,
              effort: null,
            });
            if (!isCompactSurface) focusEditor();
          },
        }
      : null;
  const effortShortcut = useEffortShortcut(
    companionTargetKey,
    uploadWorkspaceId,
    onConfigureExec && hostOnline && !disabled ? activeExec : null,
    resolvedModel,
    async (effort) => {
      if (!activeExec || !onConfigureExec) return;
      return onConfigureExec({
        mode: "override",
        executor: rawExecutorKey(activeExec.id),
        model: effective.model,
        effort,
        fast: fastActive,
      });
    },
  );
  const modelName = modelDisplayName(
    currentModelOption,
    null,
    t(resolvedModel.modelId ? "model.unknown" : "model.defaultBadge"),
  );
  const modelPicker: ModelChipProps | null =
    onConfigureExec && activeExec && activeExec.capabilities.modelCatalog
      ? {
          exec: activeExec,
          workspaceId: uploadWorkspaceId,
          modelId: effective.model,
          observed,
          effort: effective.effort,
          effortShortcut: effortShortcut.hint,
          fast: fastActive,
          loading: catalog.loading,
          ...modelPickerPreferences(api, target, activeExec, memory),
          onPick: (c) => {
            void onConfigureExec({
              mode: "override",
              executor: rawExecutorKey(activeExec.id),
              model: c.model !== undefined ? c.model : effective.model,
              effort: c.effort !== undefined ? c.effort : effective.effort,
              ...(c.fast !== undefined ? { fast: c.fast } : {}),
            });
            if (!isCompactSurface) focusEditor();
          },
        }
      : null;

  useEffect(() => {
    const el = composerRef.current;
    if (!el || disabled) {
      setCompanionComposerListening(companion.companionId, false);
      return;
    }
    let frame = 0;
    const updateListening = () => {
      const active = document.activeElement;
      setCompanionComposerListening(
        companion.companionId,
        Boolean(active?.matches(".composer-editor, textarea") && el.contains(active)),
      );
    };
    const onFocusOut = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateListening);
    };
    el.addEventListener("focusin", updateListening);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("focusin", updateListening);
      el.removeEventListener("focusout", onFocusOut);
      setCompanionComposerListening(companion.companionId, false);
    };
  }, [composerRef, disabled, companion.companionId]);

  const voiceNode = voice.sttEnabled ? (
    <VoiceDictationButton voice={voiceDictation} disabled={disabled || !hostOnline} />
  ) : null;

  return (
    <div
      className="dock companion-composer-dock"
      data-target={companionTargetKey}
      data-empty={isEmpty ? "true" : undefined}
    >
      <div className="dock-in">
        <ChristmasTrim />
        {notices ? <div className="companion-composer-notices">{notices}</div> : null}
        {/* biome-ignore lint/a11y/noStaticElementInteractions: dropzone, resting-capsule click surface & Escape keyboard exit */}
        <div
          ref={composerRef}
          className={`composer companion-composer${disabled ? " disabled" : ""}${dragging ? " is-drag" : ""}${editorExpanded ? " is-tall" : ""}`}
          data-companion-capsule={companionCapsuleEnabled ? "true" : undefined}
          data-companion-expanded={companionCapsuleEnabled && companionCapsuleExpanded ? "true" : undefined}
          data-empty={isEmpty ? "true" : undefined}
          data-compact={isCompactSurface && compact && voiceDictation.phase === "idle" ? "auto" : "off"}
          data-expanded={isCompactSurface && compact && (compactExpanded || hasReference) ? "true" : undefined}
          data-voice-phase={voiceDictation.phase !== "idle" ? voiceDictation.phase : undefined}
          data-has-draft={text.trim().length > 0 ? "true" : undefined}
          data-has-materials={hasExplicitMaterials ? "true" : undefined}
          data-has-blocked={composerError ? "true" : undefined}
          style={{ position: "relative" }}
          onPointerDown={(e) => {
            foldedCaretLock.armFromPointer(e.target);
          }}
          onPointerCancel={() => {
            foldedCaretLock.cancelPointer();
          }}
          onMouseDown={(e) => {
            if (capsuleExpandStateRef.current.restingCapsule) {
              foldedCaretLock.armFromPointer(e.target);
            }
          }}
          onClick={(e) => {
            if (disabled) return;
            if (foldedCaretLock.consumeClick(e.target)) return;
            const target = e.target as Element | null;
            if (target?.closest('button, a, input, [role="button"], .composer-editor')) return;
            editorRef.current?.focus();
          }}
          onKeyDown={(e) => {
            if (
              e.key !== "Escape" ||
              e.defaultPrevented ||
              e.nativeEvent.isComposing ||
              e.keyCode === 229 ||
              trigger ||
              api.overlays.hasOverlay()
            ) {
              return;
            }
            const canFold =
              (companionCapsuleEnabled && companionCapsuleExpanded && !companionCapsuleForceExpanded) ||
              (isCompactSurface && compact && compactExpanded);
            if (!canFold) return;
            const active = document.activeElement;
            if (!(active instanceof HTMLElement) || !e.currentTarget.contains(active)) return;
            e.preventDefault();
            e.stopPropagation();
            active.blur();
          }}
          onDragEnter={onDragEnter}
          onDragOver={onDragOver}
          onDragLeave={onDragLeave}
          onDrop={onDrop}
        >
          {companionCapsuleEnabled || compact ? <span className="composer-surface" aria-hidden="true" /> : null}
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

          {dragging ? (
            <div className="composer-drop" aria-hidden="true">
              <Icon name="clip" cls="sm" />
              <span>{t("composer.dropHint")}</span>
            </div>
          ) : null}

          <SidebarCollapse open={!!replyQuote} className="companion-quote-fold">
            {replyQuote ? (
              <div className="companion-quote-bar" role="status">
                <span className="companion-quote-bar-accent" aria-hidden="true" />
                <Icon name="reply" cls="xs" />
                <div className="companion-quote-bar-copy">
                  <b className="ell">{t("companion.stream.replyingTo", { author: replyQuote.author })}</b>
                  <span className="ell">{replyQuote.excerpt}</span>
                </div>
                {onClearReplyQuote ? (
                  <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClearReplyQuote}>
                    <Icon name="x" cls="xs" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </SidebarCollapse>
          {attachmentCapabilityWarning ? (
            <div className="companion-composer-cap-warn" role="status">
              <Icon name="info" cls="xs" />
              <span>{attachmentCapabilityWarning}</span>
            </div>
          ) : null}

          {imageAttachments.length > 0 ? (
            <DraftMaterials className="draft-materials draft-images" count={imageAttachments.length}>
              {imageAttachments.map((img) => (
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
                          ...(img.file
                            ? [
                                {
                                  label: t("common.retry"),
                                  icon: "reload" as const,
                                  sub: errMsg,
                                  run: () => retryAttachment(img),
                                },
                              ]
                            : []),
                          {
                            label: t("common.delete"),
                            icon: "trash" as const,
                            danger: true,
                            run: () => removeAttachment(img),
                          },
                        ]);
                        return;
                      }
                      if (lightbox && img.localUrl) {
                        const openable = imageAttachments.filter((x) => x.localUrl);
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
                            mime: x.ref?.mime ?? null,
                            previewUrl: x.localUrl ?? null,
                            width: x.width,
                            height: x.height,
                            size: x.size,
                          })),
                          startIdx,
                        );
                      }
                    }}
                  >
                    <img
                      src={img.localUrl}
                      alt={img.name}
                      onLoad={({ currentTarget }) => {
                        if (img.file && currentTarget.naturalHeight)
                          draftImageRatios.set(img.file, currentTarget.naturalWidth / currentTarget.naturalHeight);
                      }}
                    />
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
                    onClick={() => removeAttachment(img)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
            </DraftMaterials>
          ) : null}

          {activeMatter ||
          suggestions.length > 0 ||
          attachedRefs.length > 0 ||
          chipAttachments.length > 0 ||
          snippets.length > 0 ? (
            <DraftMaterials
              className="draft-materials draft-material-chips"
              count={
                Number(!!activeMatter) +
                suggestions.length +
                attachedRefs.length +
                chipAttachments.length +
                snippets.length
              }
            >
              {activeMatter ? (
                <div className="draft-material" data-status="ready">
                  <span className="draft-material-open" title={activeMatter.title}>
                    <span className="material-symbol">
                      <Icon name="goal" />
                    </span>
                    <span className="material-name">{activeMatter.title}</span>
                  </span>
                  <button
                    type="button"
                    className="draft-material-remove"
                    aria-label={t("common.clear")}
                    onClick={onClearMatter}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ) : null}
              {suggestions.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="draft-material companion-stage-ctx-chip"
                  title={[item.sub, item.label].filter(Boolean).join(" · ")}
                  aria-label={t("matter.attachPane", { name: item.label })}
                  data-tip={t("matter.attachPane", { name: item.label })}
                  onClick={() => addCompanionAttachedRef(companion.companionId, item)}
                >
                  <Icon name="plus" cls="xs" />
                  <span className="companion-ctx-chip-tag">{t("companion.ws.contextLabel")}</span>
                  <span className="material-name">{item.label}</span>
                </button>
              ))}
              {attachedRefs.map((item) => (
                <div key={item.key} className="draft-material companion-attached-ref-chip" data-status="ready">
                  <span className="draft-material-open" title={item.sub ? `${item.label} · ${item.sub}` : item.label}>
                    <span className="material-symbol">
                      <Icon name={item.icon} />
                    </span>
                    <span className="material-name">{item.label}</span>
                  </span>
                  <button
                    type="button"
                    className="draft-material-remove"
                    aria-label={t("common.delete")}
                    onClick={() => removeCompanionAttachedRef(companion.companionId, item.key)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
              {snippets.map((snip) => {
                const isFileSnippet = Boolean(snip.sourcePath);
                const baseName = isFileSnippet ? (snip.sourcePath?.split(/[\\/]/).at(-1) ?? snip.name) : snip.name;
                const isQuoteSnippet = !isFileSnippet && Boolean(snip.sourceKind && snip.sourceKind !== "file");
                const snippetNote = snip.note?.trim() ?? "";
                const hasSnippetNote = Boolean(snippetNote);
                const snippetLoc =
                  snip.lineStart != null
                    ? snip.lineEnd != null && snip.lineEnd !== snip.lineStart
                      ? `L${snip.lineStart}–${snip.lineEnd}`
                      : `L${snip.lineStart}`
                    : snip.sourceTurnIndex != null && snip.sourceTurnIndex > 0
                      ? `#T${snip.sourceTurnIndex}`
                      : (snip.locationLabel ?? "");
                const pulsed = isDraftMaterialPulsed(companionTargetKey, snip.id);
                return (
                  <div
                    key={snip.id}
                    className={`draft-material${isFileSnippet ? " is-file-snippet" : ""}${isQuoteSnippet ? " is-quote-snippet" : ""}${hasSnippetNote ? " is-annotated" : ""}`}
                    data-status="ready"
                    data-pulsed={pulsed ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="draft-material-open"
                      aria-haspopup="dialog"
                      title={`${snip.sourcePath ?? snip.name}${snippetNote ? ` — ${snippetNote}` : ""} · ${t("composer.pasteLinesChars", { lines: snip.lineCount, chars: snip.content.length })}`}
                      onClick={(ev) => {
                        api.overlays.popover(
                          ev.currentTarget,
                          (close) => (
                            <SnippetPopover
                              initial={snip}
                              onUpdate={(next) =>
                                setSnippets((prev) => prev.map((item) => (item.id === snip.id ? next : item)))
                              }
                              onExpandInline={(current) => {
                                close();
                                editorRef.current?.insertText(current.content);
                                setSnippets((prev) => prev.filter((item) => item.id !== snip.id));
                              }}
                              onJumpToSource={
                                snip.sourcePath && snip.sourceWorkspaceId
                                  ? (current) => {
                                      if (!current.sourcePath || !current.sourceWorkspaceId) return;
                                      openWorkspaceFile(api, {
                                        workspaceId: current.sourceWorkspaceId,
                                        path: current.sourcePath,
                                        ...(current.lineStart != null ? { line: current.lineStart } : {}),
                                        ...(current.lineEnd != null ? { endLine: current.lineEnd } : {}),
                                      });
                                    }
                                  : undefined
                              }
                              close={close}
                            />
                          ),
                          { side: "top", align: "start", cls: "snippet-pop" },
                        );
                      }}
                    >
                      <span className={`material-symbol${isFileSnippet ? " is-file-icon" : ""}`}>
                        {isFileSnippet ? (
                          <FileIcon name={baseName} />
                        ) : (
                          <Icon
                            name={
                              hasSnippetNote
                                ? "annotate"
                                : isQuoteSnippet
                                  ? "quote"
                                  : snip.pasteMode === "code"
                                    ? "code"
                                    : "file"
                            }
                          />
                        )}
                      </span>
                      <span className="material-name">{isFileSnippet ? baseName : snip.name}</span>
                      {snippetLoc ? (
                        <span className="material-loc num">
                          {snippetLoc}
                          {snip.referenceOnly ? ` · ${t("sel.snippet.refShort")}` : ""}
                        </span>
                      ) : null}
                      {hasSnippetNote ? (
                        <span className="material-note" title={snippetNote}>
                          {isFileSnippet ? <Icon name="annotate" cls="xs" /> : null}
                          <span className="ell">{snippetNote}</span>
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="draft-material-remove"
                      aria-label={t("common.delete")}
                      onClick={() => setSnippets((prev) => prev.filter((item) => item.id !== snip.id))}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                );
              })}
              {chipAttachments.map((att) => (
                <div key={att.id} className="draft-material" data-status={att.status}>
                  <button
                    type="button"
                    className="draft-material-open"
                    title={att.error ? `${att.name} — ${att.error}` : att.name}
                    onClick={(ev) => {
                      if (att.status !== "error") return;
                      api.overlays.menu(ev.currentTarget, [
                        { group: att.name },
                        ...(att.file
                          ? [
                              {
                                label: t("common.retry"),
                                icon: "reload" as const,
                                sub: att.error || t("media.loadFailed"),
                                run: () => retryAttachment(att),
                              },
                            ]
                          : []),
                        {
                          label: t("common.delete"),
                          icon: "trash" as const,
                          danger: true,
                          run: () => removeAttachment(att),
                        },
                      ]);
                    }}
                  >
                    <span className="material-symbol">
                      {att.status === "uploading" ? (
                        <span className="spin" />
                      ) : (
                        <Icon name={att.kind === "image" ? "camera" : "clip"} />
                      )}
                    </span>
                    <span className="material-name">{att.name}</span>
                  </button>
                  <button
                    type="button"
                    className="draft-material-remove"
                    aria-label={t("common.delete")}
                    onClick={() => removeAttachment(att)}
                  >
                    <Icon name="x" cls="xs" />
                  </button>
                </div>
              ))}
            </DraftMaterials>
          ) : null}

          {editorExpanded ? (
            <ComposerModeBar
              text={text}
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
              <UserMessageContent text={text} foldable={false} />
            </div>
          ) : null}

          <ComposerEditor
            ref={editorRef}
            workspaceId={companionFsWorkspaceId(companion.companionId)}
            value={text}
            className={editorExpanded && previewMode ? "is-hidden" : undefined}
            placeholder={t(
              isCompactSurface ? "companion.composer.mobilePlaceholder" : "companion.composer.placeholder",
              {
                name: companion.name,
              },
            )}
            ariaLabel={t("composer.input")}
            disabled={disabled}
            expanded={editorExpanded}
            enterKeyHint={isVirtualKb ? "enter" : sendKeyPref === "enter" ? "send" : "enter"}
            triggerOpen={Boolean(trigger)}
            onChange={(nextText) => {
              foldedCaretLock.disarm();
              if (!isRecallingRef.current) recallIdxRef.current = -1;
              updateText(nextText);
              if (composerError) setComposerError(null);
            }}
            onTriggerChange={(next) => {
              if (!next || next.kind !== "@") {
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
            onPasteFiles={ingestFiles}
            onPasteLongText={handlePasteLongText}
            onFocus={() => {
              if (blurTimerRef.current) {
                clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
            }}
            onBlur={() => {
              foldedCaretLock.disarm();
              if (mentionInteractingRef.current) return;
              if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
              blurTimerRef.current = setTimeout(() => {
                blurTimerRef.current = null;
                if (mentionInteractingRef.current) return;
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
              if (trigger && triggerData.flat.length > 0) {
                const safeSel = Math.min(trigger.sel, triggerData.flat.length - 1);
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return false;
                  e.preventDefault();
                  const d = e.key === "ArrowDown" ? 1 : -1;
                  const nextSel = (safeSel + d + triggerData.flat.length) % triggerData.flat.length;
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
                  const hit = triggerData.flat[safeSel];
                  if (hit) pickTriggerCandidate(hit);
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
              if (
                e.key === "Escape" &&
                !api.overlays.hasOverlay() &&
                ((companionCapsuleEnabled && companionCapsuleExpanded && !companionCapsuleForceExpanded) ||
                  (isCompactSurface && compact && compactExpanded))
              ) {
                e.preventDefault();
                e.stopPropagation();
                editorRef.current?.blur();
                return true;
              }
              if (
                (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !trigger &&
                historyPrompts &&
                historyPrompts.length > 0 &&
                (editorRef.current?.isEmpty() || recallIdxRef.current >= 0)
              ) {
                if (e.key === "ArrowUp") {
                  const nextIdx = Math.min(historyPrompts.length - 1, recallIdxRef.current + 1);
                  const recalled = historyPrompts[nextIdx];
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
                    editorRef.current?.setText(nextIdx >= 0 ? (historyPrompts[nextIdx] ?? "") : "");
                  } finally {
                    isRecallingRef.current = false;
                  }
                  return true;
                }
              }
              if (e.key === "Enter") {
                if (isVirtualKb) return false;
                const mod = e.metaKey || e.ctrlKey;
                if (sendKeyPref === "mod-enter") {
                  if (!mod) return false;
                  e.preventDefault();
                  handleSubmit();
                  return true;
                }
                if (e.shiftKey) return false;
                e.preventDefault();
                handleSubmit();
                return true;
              }
              return false;
            }}
          />

          {trigger ? (
            <ComposerTriggerPop
              popRef={mentionPopRef}
              trigger={trigger}
              sections={triggerData.sections}
              flat={triggerData.flat}
              totalAvailable={triggerData.totalAvailable}
              tabs={["@"]}
              headingLabel={t("companion.composer.mentionTip")}
              filesLoaded
              virtualKb={isVirtualKb}
              onSelect={pickTriggerCandidate}
              onHoverIndex={(idx) => setTrigger((prev) => (prev ? { ...prev, sel: idx } : prev))}
              onSwitchTrigger={() => {}}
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

          {voice.sttEnabled ? <VoiceDictationBar voice={voiceDictation} compact={isCompactSurface} /> : null}

          <div className="cbar" data-mobile={isCompactSurface ? "true" : undefined}>
            <div className="l">
              {attachNode}
              {isCompactSurface ? (
                <div className="cbar-strip">
                  {execPicker ? <ExecChip {...execPicker} className="chip prof companion-exec-chip" /> : null}
                  {modelPicker ? (
                    <ModelChip ref={modelChipRef} {...modelPicker} className="companion-model-chip" />
                  ) : null}
                  {expandNode}
                </div>
              ) : (
                <>
                  {mentionNode}
                  {expandNode}
                </>
              )}
            </div>

            <div className="r">
              {!isCompactSurface ? (
                <>
                  {execPicker ? <ExecChip {...execPicker} className="chip prof companion-exec-chip" /> : null}
                  {modelPicker ? (
                    <ModelChip ref={modelChipRef} {...modelPicker} className="companion-model-chip" />
                  ) : null}
                </>
              ) : null}
              {voiceNode}
              {running && hostOnline && !hasSendablePayload ? (
                <button
                  type="button"
                  className="stopb"
                  data-stopping={stopping ? "true" : undefined}
                  disabled={!onStop || stopping}
                  data-tip={stopping ? t("composer.stopping") : t("composer.stop")}
                  aria-label={stopping ? t("composer.stopping") : t("composer.stop")}
                  onClick={() => {
                    if (stopping || !onStop) return;
                    triggerHaptic(api.platform, api.ui, "light");
                    setStoppingTurnId(runningTurnId);
                    void Promise.resolve(onStop()).catch(() => {
                      if (mountedRef.current) setStoppingTurnId((id) => (id === runningTurnId ? null : id));
                    });
                  }}
                >
                  {stopping ? <span className="spin" /> : <Icon name="stop" cls="sm" />}
                </button>
              ) : (
                <button
                  type="button"
                  className="send morph"
                  disabled={!canSend}
                  aria-label={t("composer.send")}
                  data-tip={t("composer.send")}
                  data-kbd={isVirtualKb ? undefined : primaryKbd}
                  onClick={handleSubmit}
                >
                  <span className="sg">
                    <Icon name="up" />
                    <Icon name="play" />
                  </span>
                </button>
              )}
            </div>
          </div>

          {composerError ? (
            <div className="blocked-note err" role="alert">
              <Icon name="info" cls="xs" />
              <span>{composerError}</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
});
