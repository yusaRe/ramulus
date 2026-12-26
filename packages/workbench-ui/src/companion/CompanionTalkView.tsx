import type { CompanionUpload } from "@ramulus/client";
import "./companion-dest-styles.ts";
import { resolveCompanionPalette } from "@ramulus/companion";
import type {
  AttachmentRef,
  CompanionConfigurePatch,
  CompanionMessageRef,
  CompanionRef,
  ComputerSession,
  PermissionMode,
} from "@ramulus/core";
import { DEFAULT_COMPANION_PERMISSION_MODE, splitHostScope } from "@ramulus/core";
import {
  type CSSProperties,
  type DragEvent,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostStore, useVisibleHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { MobileCompanionBack, useShell, useTabHidden } from "../shell/context.ts";
import { SidebarCollapse } from "../shell/SidebarPrimitives.tsx";
import { canAnimateStage } from "../shell/stage-motion.ts";
import { panes } from "../state/layout.ts";
import { useUi } from "../state/ui-store.ts";
import { motionTime } from "../ui/gesture-motion.ts";
import { computerKey } from "../workbench/keys.ts";
import { CompanionComposer } from "./CompanionComposer.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionStream } from "./CompanionStream.tsx";
import { CompanionTalkCapsule, openTalkMenu } from "./CompanionTalkCapsule.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { useCompanionBackdrop } from "./companion-backdrop.ts";
import { deriveStageContextRef } from "./companion-composer-refs.ts";
import type { CompanionReplyQuote } from "./companion-reply-quote.ts";
import { findCompanionMessageMatches } from "./companion-transcript.ts";
import { companionTalkKey, isBorrowedWorkbenchTabKey } from "./keys.ts";
import { MobileCompanionHeader } from "./MobileCompanionHeader.tsx";
import { TALK_TAB_MENU, useTalkInTab } from "./talk-tab.ts";

const EMPTY_COMPUTER_SESSIONS: readonly ComputerSession[] = [];

function hasDraggedFiles(e: DragEvent): boolean {
  return Boolean(e.dataTransfer && Array.from(e.dataTransfer.types ?? []).includes("Files"));
}

import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionMatters,
  useCompanionPermissions,
  useCompanionStream,
  useCompanionSummary,
  useCompanionsDirectory,
  useCompanionTurns,
  useCompanionVoice,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

export interface CompanionTalkViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionTalkView({ companionRef }: CompanionTalkViewProps) {
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();
  const conn = useConnectionOverview();
  const computerSessions = useVisibleHostTree((s) => s.computerSessions ?? EMPTY_COMPUTER_SESSIONS);
  const workspaces = useVisibleHostTree((s) => s.workspaces);
  const agents = useVisibleHostTree((s) => s.agents);
  const [replyQuote, setReplyQuote] = useState<CompanionReplyQuote | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCursor, setSearchCursor] = useState(0);
  const [stageDragging, setStageDragging] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const dropIngestRef = useRef<((files: FileList | readonly File[]) => void) | null>(null);
  const followOnSendRef = useRef<(() => void) | null>(null);

  const backToInbox = useContext(MobileCompanionBack);
  const hidden = useTabHidden();
  const mobileHeader = !!backToInbox && !hidden;
  const talkInTab = useTalkInTab();
  const { allCompanions, primaryCompanion, connectionForHost } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const { setView, resumeCompanion, openMatter, configure } = useCompanionActions();

  const companion = useMemo(
    () =>
      summaryState.companion ??
      resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
      null,
    [allCompanions, companionRef, primaryCompanion?.companionId, summaryState.companion],
  );

  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);
  const selectedConfig = useSelectedCompanionConfig(companionId);
  const { activeMatters, matters, companionActiveMatterSlug } = useCompanionMatters(companionId);

  const prevCompanionIdRef = useRef(companionId);
  useEffect(() => {
    if (prevCompanionIdRef.current === companionId) return;
    prevCompanionIdRef.current = companionId;
    setReplyQuote(null);

    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
    setStageDragging(false);
    dragDepthRef.current = 0;
  }, [companionId]);

  const layout = useUi((s) => (companionId ? s.groups[`companion@${companionId}`]?.root : null));
  const stageContexts = useMemo(() => {
    if (!layout || !companionId) return [];
    const items = new Map<string, NonNullable<ReturnType<typeof deriveStageContextRef>>>();
    for (const pane of panes(layout)) {
      const key = pane.tabs[pane.act];
      if (!key || key === companionTalkKey(companionId) || !isBorrowedWorkbenchTabKey(key)) continue;
      const item = deriveStageContextRef(key, { workspaces, agents, host: hostStore.getState().host });
      if (item) items.set(item.key, item);
    }
    return Array.from(items.values());
  }, [layout, companionId, hostStore, workspaces, agents]);

  const activeMatter = useMemo(() => {
    if (!companionActiveMatterSlug) return null;
    return (
      activeMatters.find((m) => m.slug === companionActiveMatterSlug || m.matterId === companionActiveMatterSlug) ??
      null
    );
  }, [activeMatters, companionActiveMatterSlug]);

  const stream = useCompanionStream(companionId, activeMatter?.matterId ?? null, { includeDraft: false });
  const target = `companion-main:${companionId}`;
  const localText = useUi((state) => state.drafts[target]);
  const isolated = !!api.platform.desktop?.windows;
  const saveText = useCallback(
    (text: string) => api.ui.setState((state) => ({ drafts: { ...state.drafts, [target]: text } })),
    [api.ui, target],
  );
  const setDraft = isolated ? saveText : stream.setDraft;
  const legacyText = useVisibleHostTree((state) =>
    api.platform.desktop?.windows?.identity.id === "initial" && companionId
      ? state.companionDrafts?.[companionId]?.text
      : undefined,
  );
  useEffect(() => {
    if (!legacyText || localText !== undefined || !companionId) return;
    saveText(legacyText);
    if (api.ui.flush?.()) void hostStore.clearCompanionDraft?.(companionId);
  }, [legacyText, localText, companionId, saveText, api.ui, hostStore]);
  const { turns } = useCompanionTurns(companionId, 40);
  const { permissions, answerPermission } = useCompanionPermissions(companionId);
  const voice = useCompanionVoice(selectedConfig.config, selectedConfig.hostDefaults);
  const backdrop = useCompanionBackdrop(companionId ?? "", companion?.appearance.backdropPreset);
  const companionPalette = useMemo(
    () => (companion ? resolveCompanionPalette(companion.appearance) : null),
    [companion],
  );
  // The SDK already orders and deduplicates public messages, including progress.
  const visibleMessages = stream.messages;

  const effectivePhase = summaryState.phase;

  const historyPrompts = useMemo(() => {
    const out: string[] = [];
    for (let i = stream.messages.length - 1; i >= 0 && out.length < 30; i--) {
      const m = stream.messages[i];
      if (m && m.role === "user" && m.text.trim()) out.push(m.text);
    }
    return out;
  }, [stream.messages]);

  const isPaused = companion?.status === "paused";
  const isWorkspaceUnavailable = companion?.status === "workspace_unavailable";
  const resolvedCompanionId = companion?.companionId ?? null;
  const activeMatterId = activeMatter?.matterId ?? null;
  const activeTurnId = effectivePhase?.turnId ?? null;
  const isEmptyChat =
    visibleMessages.length === 0 &&
    stream.outbox.length === 0 &&
    permissions.length === 0 &&
    !effectivePhase &&
    stream.status !== "loading";

  // Never let an unrelated Agent's screen controls cover another Companion's chat.
  const liveComputerSession = useMemo(() => {
    if (!companionId) return null;
    const { scope, rawId } = splitHostScope(companionId);
    const active = computerSessions.filter((session) => {
      if (session.state !== "handoff_waiting" && session.state !== "agent_acting") return false;
      const owner = splitHostScope(session.agentId ?? session.handoff?.agentId ?? "");
      return owner.scope === scope && owner.rawId === `companion:${rawId}`;
    });
    return active.find((session) => session.state === "handoff_waiting") ?? active[0] ?? null;
  }, [companionId, computerSessions]);

  // In-conversation search state
  const searchMatches = useMemo(
    () => (searchOpen && searchQuery.trim() ? findCompanionMessageMatches(visibleMessages, searchQuery) : []),
    [searchOpen, searchQuery, visibleMessages],
  );
  const clampedSearchIdx =
    searchMatches.length > 0
      ? ((searchCursor % searchMatches.length) + searchMatches.length) % searchMatches.length
      : 0;
  const activeSearchMsgId = searchMatches.length > 0 ? (searchMatches[clampedSearchIdx] ?? null) : null;

  useEffect(() => {
    setSearchCursor(searchQuery.trim() && searchMatches.length > 0 ? searchMatches.length - 1 : 0);
  }, [searchQuery, searchMatches.length]);

  const openSearchBar = useCallback(() => {
    setSearchOpen(true);
    requestAnimationFrame(() => {
      const input = searchInputRef.current;
      if (!input || input.closest("[inert]")) return;
      input.focus({ preventScroll: true });
      input.select();
    });
  }, []);

  const showTabMenu = useEffectEvent((anchor: HTMLElement) => {
    if (!companion) return;
    return openTalkMenu(api, anchor, companion.companionId, effectivePhase, openSearchBar, "start");
  });
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !talkInTab || hidden || !resolvedCompanionId) return;
    let close: (() => void) | undefined;
    const open = (event: Event) => {
      close = showTabMenu((event as CustomEvent<HTMLElement>).detail);
    };
    stage.addEventListener(TALK_TAB_MENU, open);
    return () => {
      stage.removeEventListener(TALK_TAB_MENU, open);
      // The tab itself stays mounted when rotation restores the floating capsule.
      close?.();
    };
  }, [talkInTab, hidden, resolvedCompanionId]);

  const closeSearchBar = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchCursor(0);
  }, []);

  const stepSearch = useCallback(
    (delta: 1 | -1) => {
      if (searchMatches.length === 0) return;
      setSearchCursor((prev) => (prev + delta + searchMatches.length) % searchMatches.length);
    },
    [searchMatches.length],
  );

  // Intercept Cmd+F / Ctrl+F when focus is inside the Companion talk stage (or no dialog is blocking)
  useEffect(() => {
    if (hidden) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
        const stage = stageRef.current;
        if (!stage) return;
        const activeEl = document.activeElement;
        const insideStage = activeEl ? stage.contains(activeEl) || activeEl === document.body : true;
        if (!insideStage) return;
        e.preventDefault();
        openSearchBar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hidden, openSearchBar]);

  const registerDropIngest = useCallback((fn: ((files: FileList | readonly File[]) => void) | null) => {
    dropIngestRef.current = fn;
  }, []);
  const registerFollowOnSend = useCallback((fn: (() => void) | null) => {
    followOnSendRef.current = fn;
  }, []);

  const handleStageDragEnter = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setStageDragging(true);
  }, []);

  const handleStageDragOver = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    setStageDragging(true);
  }, []);

  const handleStageDragLeave = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setStageDragging(false);
  }, []);

  const handleStageDrop = useCallback((e: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setStageDragging(false);
    if (e.defaultPrevented) return;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    e.preventDefault();
    dropIngestRef.current?.(files);
  }, []);

  const handleTakeOverComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.takeControl(sess.id);
        api.openTab(computerKey(sess.id), { dest: "companion", beside: true });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api],
  );

  const handleEmergencyStopComputer = useCallback(
    async (sess: ComputerSession) => {
      try {
        await api.host.client.computer?.emergencyStop(sess.id, "companion_talk_banner_stop");
        api.overlays.toast(t("computer.emergencyStopped"), { kind: "err" });
      } catch (err) {
        api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
      }
    },
    [api, t],
  );

  const handleStop = useCallback(async () => {
    if (!activeTurnId) return;
    const res = await stream.cancelTurn(activeTurnId);
    if (res.error) {
      api.overlays.toast(res.error, { kind: "err" });
      throw new Error(res.error);
    }
  }, [activeTurnId, api.overlays, stream.cancelTurn]);
  const handleRetryTurn = useCallback(
    async (turnId: string) => {
      const res = await stream.retryTurn(turnId);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      return res;
    },
    [api.overlays, stream.retryTurn],
  );
  const handleCheckTurn = useCallback(
    async (turnId: string) => {
      const res = await stream.checkTurn(turnId);
      if (res.error) api.overlays.toast(res.error, { kind: "err" });
      return res;
    },
    [api.overlays, stream.checkTurn],
  );
  const handleWithdrawQueued = useCallback(
    async (turnId: string, restoreText: string) => {
      const res = await stream.cancelTurn(turnId, { withdrawMessage: true });
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return res;
      }
      if (restoreText.trim()) {
        setDraft(restoreText, { matterId: activeMatterId, mode: "queue", immediate: true });
        requestAnimationFrame(() => api.focusComposer());
      }
      api.overlays.toast(t("companion.stream.withdrawnToast"), { kind: "info" });
      return res;
    },
    [activeMatterId, api, stream.cancelTurn, setDraft, t],
  );
  const handleOpenProviders = useCallback(() => {
    api.openSettings("providers");
  }, [api]);
  const handleOpenCompanionSettings = useCallback(() => {
    setView("settings");
  }, [setView]);
  const handleClearReplyQuote = useCallback(() => setReplyQuote(null), []);
  const handleQuote = useCallback((quote: CompanionReplyQuote) => {
    setReplyQuote(quote);
    if (!canAnimateStage()) return;
    const source = stageRef.current?.querySelector<HTMLElement>(
      `[data-companion-msg-id="${CSS.escape(quote.messageId)}"]`,
    );
    const bubble = source?.querySelector<HTMLElement>(".companion-msg-bubble, .companion-msg-user-bubble");
    if (!bubble) return;
    const style = getComputedStyle(bubble);
    bubble.animate([{ boxShadow: "inset 0 0 0 2px var(--brand-accent)" }, { boxShadow: style.boxShadow }], {
      duration: motionTime(style, "--motion-sheet", 300),
      easing: style.getPropertyValue("--ease-standard").trim() || "ease-out",
    });
  }, []);
  const handleUsePrompt = useCallback(
    (promptText: string) => {
      setDraft(promptText, {
        matterId: activeMatterId,
        mode: "queue",
        immediate: true,
      });
      requestAnimationFrame(() => api.focusComposer());
    },
    [activeMatterId, api, setDraft],
  );
  const pendingExec = useRef(Promise.resolve<unknown>(undefined));
  const handleConfigureExec = useCallback(
    (mainExec: NonNullable<CompanionConfigurePatch["mainExec"]>) => {
      if (!resolvedCompanionId) return Promise.resolve();
      // Keep a model pick and subsequent tier edits in order even on a slow connection.
      const save = () => configure(resolvedCompanionId, { mainExec });
      pendingExec.current = pendingExec.current.then(save, save);
      return pendingExec.current;
    },
    [configure, resolvedCompanionId],
  );
  const handleConfigurePermission = useCallback(
    (permissionMode: PermissionMode | null) => {
      if (!resolvedCompanionId) return Promise.resolve();
      return configure(resolvedCompanionId, { permissionMode });
    },
    [configure, resolvedCompanionId],
  );
  const currentCompanionPerm: PermissionMode =
    selectedConfig.config?.permissionMode ??
    selectedConfig.hostDefaults?.permissionMode ??
    DEFAULT_COMPANION_PERMISSION_MODE;
  const handleUpgradePermissionAndApprove = useCallback(
    async (turnId: string, requestId: string) => {
      if (!resolvedCompanionId) return;
      await configure(resolvedCompanionId, { permissionMode: "full" });
      await answerPermission(turnId, requestId, "allow_always");
      api.overlays.toast(t("approval.upgradeDone", { mode: t("perm.full") }), { kind: "ok" });
    },
    [answerPermission, api.overlays, configure, resolvedCompanionId, t],
  );
  const handleClearMatter = useCallback(() => openMatter(null, companionId), [openMatter, companionId]);
  const handleSend = useCallback(
    ({
      text,
      matterId,
      mode,
      upload,
      attachments,
      refs,
    }: {
      text: string;
      matterId: string | null;
      mode: "queue" | "steer";
      upload?: CompanionUpload;
      attachments: AttachmentRef[];
      refs: CompanionMessageRef[];
    }) => {
      // Arm following before the outbox publishes. The stream measures the committed DOM.
      followOnSendRef.current?.();
      return stream.sendMessage(
        {
          text,
          matterId: matterId ?? undefined,
          mode,
          attachments: attachments.length > 0 ? attachments : undefined,
          refs: refs.length > 0 ? refs : undefined,
        },
        undefined,
        upload,
      );
    },
    [stream.sendMessage],
  );

  // The device can lose Internet access while its loopback Host is still live.
  const deviceOffline = conn.phase === "device_offline";
  const hasNotices = deviceOffline || isPaused || isWorkspaceUnavailable;
  const notices = useMemo(() => {
    if (!hasNotices || !resolvedCompanionId) return null;
    return (
      <>
        {deviceOffline ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}
        {isWorkspaceUnavailable ? (
          <div className="companion-notice" data-tone="error" role="alert">
            <Icon name="info" cls="xs" />
            <span className="companion-notice-copy">
              <b>{t("companion.dir.unavailableTitle")}</b>
              <span>{t("companion.dir.unavailableBody")}</span>
            </span>
            <button type="button" className="btn xs primary" onClick={() => setView("settings")}>
              {t("companion.dir.rebind")}
            </button>
          </div>
        ) : null}
        {isPaused ? (
          <div className="companion-notice" data-tone="attention" role="status">
            <Icon name="pause" cls="xs" />
            <span className="companion-notice-copy">
              <b>{t("companion.status.paused")}</b>
            </span>
            <button type="button" className="btn xs" onClick={() => void resumeCompanion(resolvedCompanionId)}>
              <Icon name="play" cls="xs" />
              {t("companion.enableNow")}
            </button>
          </div>
        ) : null}
      </>
    );
  }, [
    deviceOffline,
    conn.statusText,
    conn.tipText,
    hasNotices,
    isPaused,
    isWorkspaceUnavailable,
    resolvedCompanionId,
    resumeCompanion,
    setView,
    t,
  ]);

  if (!companion) {
    return null;
  }

  const hostState = connectionForHost(companion.hostId);
  const replyPhase =
    hostState.connection === "live" &&
    !isPaused &&
    !isWorkspaceUnavailable &&
    permissions.length === 0 &&
    effectivePhase &&
    effectivePhase.phase !== "queued" &&
    effectivePhase.phase !== "waiting" &&
    (!activeMatterId || stream.messages.some((m) => m.turnId === effectivePhase.turnId))
      ? effectivePhase.phase
      : null;

  return (
    <section
      ref={stageRef}
      className={`companion-talk-stage${stageDragging ? " is-stage-drag" : ""}${backdrop.preset !== "none" ? " has-backdrop" : ""}`}
      data-empty={isEmptyChat ? "true" : undefined}
      data-phone-talk={mobileHeader || undefined}
      data-has-banner={Boolean(liveComputerSession || activeMatter || searchOpen) || undefined}
      data-backdrop={backdrop.preset}
      data-companion-space={companion.companionId}
      aria-label={companion.name}
      style={
        {
          ...(companionPalette
            ? { "--companion-tint": companionPalette.coat, "--companion-tint-2": companionPalette.accent }
            : {}),
          "--companion-bg-opacity": backdrop.style.opacity,
          "--companion-bg-blur": `${backdrop.style.blur}px`,
        } as CSSProperties
      }
      onDragEnter={handleStageDragEnter}
      onDragOver={handleStageDragOver}
      onDragLeave={handleStageDragLeave}
      onDrop={handleStageDrop}
    >
      {backdrop.preset !== "none" ? (
        <div
          className="companion-backdrop-layer"
          data-preset={backdrop.preset}
          aria-hidden="true"
          style={
            backdrop.preset === "custom" && backdrop.customUrl
              ? { backgroundImage: `url("${backdrop.customUrl}")` }
              : undefined
          }
        />
      ) : null}
      {mobileHeader && backToInbox ? (
        <MobileCompanionHeader
          key={companion.companionId}
          companion={companion}
          turns={turns}
          phase={effectivePhase}
          hostState={hostState}
          pendingPermissions={permissions.length}
          quiet={summaryState.quiet}
          voice={voice}
          messages={visibleMessages}
          onBack={backToInbox}
          onSearch={openSearchBar}
        />
      ) : null}
      {liveComputerSession ? (
        <section
          className={`companion-computer-live-banner${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
          role="status"
          aria-label={t("companion.computer.liveBanner")}
        >
          <span
            className={`companion-computer-live-dot${liveComputerSession.state === "handoff_waiting" ? " is-handoff" : ""}`}
            aria-hidden="true"
          />
          <div className="companion-computer-live-copy">
            <div className="companion-computer-live-top">
              <b className="ell">{liveComputerSession.target.label}</b>
              <span className={`pill${liveComputerSession.state === "handoff_waiting" ? " att" : " brand"}`}>
                {t(`computer.state.${liveComputerSession.state}`)}
              </span>
            </div>
            {liveComputerSession.handoff?.reason ? (
              <span className="companion-computer-live-reason ell">{liveComputerSession.handoff.reason}</span>
            ) : null}
          </div>
          <div className="companion-computer-live-acts">
            <button
              type="button"
              className="btn xs primary"
              onClick={() => api.openTab(computerKey(liveComputerSession.id), { dest: "companion", beside: true })}
            >
              <Icon name="inspect" cls="xs" />
              <span>{t("companion.computer.watch")}</span>
            </button>
            <button type="button" className="btn xs" onClick={() => void handleTakeOverComputer(liveComputerSession)}>
              <Icon name="hand" cls="xs" />
              <span>{t("computer.mode.takeOver")}</span>
            </button>
            <button
              type="button"
              className="btn xs danger ghost"
              aria-label={t("computer.mode.emergencyStop")}
              data-tip={t("computer.mode.emergencyStop")}
              onClick={() => void handleEmergencyStopComputer(liveComputerSession)}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      {activeMatter ? (
        <section className="companion-matter-banner" aria-label={activeMatter.title}>
          <CompanionWorkAvatar companion={companion} status={activeMatter.status} />
          <span className="companion-matter-banner-copy">
            <b className="ell">{activeMatter.title}</b>
            <span className="mono companion-matter-banner-slug">@{activeMatter.slug}</span>
          </span>
          <div className="companion-matter-banner-acts">
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => setView("matters", { companionId: companion.companionId, matterSlug: activeMatter.slug })}
            >
              <Icon name="goal" cls="xs" />
              <span>{t("companion.view.matters")}</span>
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={handleClearMatter}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </section>
      ) : null}

      <SidebarCollapse open={searchOpen} className="companion-search-slot">
        <search className="companion-search-bar" aria-label={t("companion.search.label")}>
          <Icon name="search" cls="xs" />
          <input
            ref={searchInputRef}
            type="search"
            className="companion-search-input"
            value={searchQuery}
            placeholder={t("companion.search.placeholder")}
            aria-label={t("companion.search.label")}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearchBar();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepSearch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          {searchQuery.trim() ? (
            <span className={`companion-search-count num${searchMatches.length === 0 ? " is-empty" : ""}`}>
              {searchMatches.length > 0
                ? `${clampedSearchIdx + 1} / ${searchMatches.length}`
                : t("companion.search.noMatches")}
            </span>
          ) : null}
          <div className="companion-search-nav">
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("companion.search.prev")}
              data-tip={t("companion.search.prev")}
              onClick={() => stepSearch(-1)}
            >
              <Icon name="arrowUp" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              disabled={searchMatches.length === 0}
              aria-label={t("companion.search.next")}
              data-tip={t("companion.search.next")}
              onClick={() => stepSearch(1)}
            >
              <Icon name="arrowDown" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              aria-label={t("common.close")}
              data-tip={t("common.close")}
              onClick={closeSearchBar}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </search>
      </SidebarCollapse>

      <div className="companion-stream-host" data-talk-in-tab={talkInTab || undefined}>
        {!backToInbox && !talkInTab && !isEmptyChat ? (
          <CompanionTalkCapsule
            companion={companion}
            turns={turns}
            phase={effectivePhase}
            hostState={hostState}
            pendingPermissions={permissions.length}
            quiet={summaryState.quiet}
            onSearch={openSearchBar}
          />
        ) : null}
        <CompanionStream
          hostId={companion.hostId}
          companion={companion}
          greeting={selectedConfig.config?.persona.greeting ?? null}
          tone={selectedConfig.config?.persona.tone ?? null}
          messages={visibleMessages}
          turns={turns}
          permissions={permissions}
          status={stream.status}
          error={stream.error}
          hasOlder={stream.hasOlder}
          hasNewer={stream.hasNewer}
          loadingOlder={stream.loadingOlder}
          loadingNewer={stream.loadingNewer}
          loadOlder={stream.loadOlder}
          loadNewer={stream.loadNewer}
          reload={stream.reload}
          scrollAnchorSeq={stream.scrollAnchorSeq}
          setScrollAnchorSeq={stream.setScrollAnchorSeq}
          activity={replyPhase ?? (activeTurnId ? "pending" : null)}
          replyTurnId={activeTurnId}
          mobileHeader={mobileHeader}
          outbox={stream.outbox}
          disconnectNoticeVisible={!deviceOffline && !stream.error && stream.disconnectNoticeVisible}
          voice={voice}
          onAnswerChoice={stream.answerChoice}
          onAnswerPermission={answerPermission}
          onUpgradePermissionAndApprove={
            currentCompanionPerm !== "full" ? handleUpgradePermissionAndApprove : undefined
          }
          onRetryTurn={handleRetryTurn}
          onCheckTurn={handleCheckTurn}
          onWithdrawQueued={handleWithdrawQueued}
          onMarkRead={stream.markRead}
          onQuoteReply={handleQuote}
          onOpenProviders={handleOpenProviders}
          onOpenSettings={handleOpenCompanionSettings}
          onReconcileOutbox={stream.reconcileOutbox}
          onRetryOutbox={stream.retryOutbox}
          onDismissOutbox={stream.dismissOutbox}
          onUsePrompt={handleUsePrompt}
          searchMatchIds={searchMatches}
          activeSearchMsgId={activeSearchMsgId}
          stageHandlesBackdrop
          onRegisterFollowOnSend={registerFollowOnSend}
        />
      </div>

      <CompanionComposer
        companion={companion}
        companions={allCompanions}
        matters={matters}
        activeMatter={activeMatter}
        config={selectedConfig.config}
        hostDefaults={selectedConfig.hostDefaults}
        runningTurnId={activeTurnId}
        observed={turns.find((turn) => turn.turnId === activeTurnId)?.runtimeModel}
        pendingApprovals={permissions.length}
        isEmpty={isEmptyChat}
        onStop={activeTurnId ? handleStop : undefined}
        onConfigureExec={handleConfigureExec}
        onConfigurePermission={handleConfigurePermission}
        historyPrompts={historyPrompts}
        {...(isolated
          ? {
              draft: localText
                ? {
                    text: localText,
                    companionId: companion.companionId,
                    matterId: activeMatter?.matterId ?? null,
                    mode: "queue" as const,
                    updatedAt: 0,
                  }
                : null,
            }
          : {})}
        setDraft={setDraft}
        clearDraft={isolated ? async () => saveText("") : stream.clearDraft}
        voice={voice}
        disabled={isPaused}
        notices={notices}
        replyQuote={replyQuote}
        onClearReplyQuote={handleClearReplyQuote}
        onClearMatter={handleClearMatter}
        stageContexts={stageContexts}
        onRegisterDropIngest={registerDropIngest}
        onSend={handleSend}
      />

      {stageDragging ? (
        <div className="companion-stage-drop-overlay" aria-hidden="true">
          <div className="companion-stage-drop-card">
            <span className="companion-stage-drop-ic">
              <Icon name="file" cls="md" />
            </span>
            <b>{t("companion.drop.title", { name: companion.name })}</b>
            <span>{t("companion.drop.subtitle")}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
}
