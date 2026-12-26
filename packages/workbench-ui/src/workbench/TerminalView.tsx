import { SurfacePending } from "../ui/SurfacePending.tsx";
import "@xterm/xterm/css/xterm.css";
import { SILENT_RECONNECT_GRACE_MS, type TerminalConnection } from "@ramulus/client";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { copyClientText, readClientText } from "../platform-io.ts";
import { getActiveCssZoom, useCssZoom, useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { getKeyboardState, subscribeKeyboard, useKeyboardValue } from "../shell/keyboard.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { FONTS_LOADED_EVENT } from "../state/font-loader.ts";
import { resolveShortcutEvent, shouldAppHandleInTerminal } from "../state/shortcuts.ts";
import { resolveTerminalFontStack } from "../state/typography.ts";
import { type TerminalTab, useUi } from "../state/ui-store.ts";
import { CoachHint } from "../ui/CoachHint.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { formDialog } from "../ui/form-dialog.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { useLongPress } from "../ui/use-long-press.ts";
import { killTerminalTab, openAgentDraftWithContext, restartTerminalTab, terminalMenuItems } from "./actions.tsx";
import {
  buildTerminalTheme,
  clearTerminalRuntime,
  displayTerminalTitle,
  ensureTerminal,
  formatOscTitle,
  searchDecorations,
  TERMINAL_FONT_FAMILY,
  type TerminalStatus,
  terminalDisconnectStatus,
  updateTerminalRuntime,
} from "./model/terminal.ts";
import { terminalBacklog } from "./model/terminal-backlog.ts";
import { findTerminalMatch, TERMINAL_HIGHLIGHT_LIMIT, terminalMatchLabel } from "./model/terminal-search.ts";
import { fitTerminalViewport, terminalPixelScaleMatches } from "./model/terminal-viewport.ts";
import {
  acquireTerminalWebgl,
  isSharedTerminalViewer,
  markTerminalWebglHidden,
  markTerminalWebglVisible,
  registerTerminalViewer,
  releaseTerminalWebgl,
} from "./model/terminal-webgl-pool.ts";
// Terminal tab: full-bleed xterm.js over the Host terminal API (create · stream · input · resize · close).
// Actions live in the window topbar (TopActions), context menus and contextual overlays; no redundant header bar.
// Closing the tab does not end the process; 终止进程 does.
import { openWebLink } from "./model/web-links.ts";
import { TerminalAccessoryBar } from "./TerminalAccessoryBar.tsx";
import { useStreamHidden } from "./use-now.ts";

function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

type TerminalFrameWork = {
  atlas?: boolean;
  refresh?: boolean;
  resize?: boolean;
};

type TerminalFrameScheduler = {
  schedule: (work: TerminalFrameWork) => void;
  flush: () => void;
  cancel: () => void;
};

function createTerminalFrameScheduler(
  canRun: () => boolean,
  run: (work: Required<TerminalFrameWork>) => void,
): TerminalFrameScheduler {
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let pending: Required<TerminalFrameWork> = {
    atlas: false,
    refresh: false,
    resize: false,
  };

  const hasPending = () => pending.atlas || pending.refresh || pending.resize;
  const clearHandle = () => {
    if (rafId !== null) {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  };
  const flushScheduled = () => {
    rafId = null;
    timeoutId = null;
    if (!hasPending() || !canRun()) return;
    const work = pending;
    pending = { atlas: false, refresh: false, resize: false };
    run(work);
  };
  const arm = () => {
    if (!hasPending() || !canRun() || rafId !== null || timeoutId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(flushScheduled);
    } else {
      timeoutId = setTimeout(flushScheduled, 16);
    }
  };

  return {
    schedule(work) {
      pending.atlas ||= work.atlas === true;
      pending.refresh ||= work.refresh === true;
      pending.resize ||= work.resize === true;
      arm();
    },
    flush() {
      if (!canRun() || !hasPending()) return;
      clearHandle();
      flushScheduled();
    },
    cancel() {
      clearHandle();
      pending = { atlas: false, refresh: false, resize: false };
    },
  };
}

function excerpt(term: Terminal): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  const end = buffer.baseY + buffer.cursorY + 1;
  for (let i = Math.max(0, end - 40); i < end; i += 1) {
    const line = buffer.getLine(i);
    if (!line) continue;
    const text = line.translateToString(!buffer.getLine(i + 1)?.isWrapped);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").trimEnd();
}

function fenced(text: string): string {
  const fence = "`".repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)));
  return `${fence}\n${text}\n${fence}`;
}

export default function TerminalView({ localId, paneId }: { localId: string; paneId?: string }) {
  const api = useShell();
  const t = useT();
  const uiMeta = useUi((s) => s.terms[localId]);
  const hostTerm = useHostTree((s) => s.terminals?.find((tm) => tm.id === localId));
  const meta: TerminalTab | undefined = uiMeta
    ? hostTerm
      ? {
          ...uiMeta,
          terminalId: uiMeta.terminalId ?? hostTerm.id,
          title: hostTerm.title || uiMeta.title,
          customTitle: hostTerm.customTitle !== undefined ? hostTerm.customTitle : (uiMeta.customTitle ?? null),
          oscTitle: hostTerm.oscTitle !== undefined ? hostTerm.oscTitle : (uiMeta.oscTitle ?? null),
        }
      : uiMeta
    : hostTerm
      ? {
          workspaceId: hostTerm.workspaceId,
          title: hostTerm.title,
          customTitle: hostTerm.customTitle ?? null,
          oscTitle: hostTerm.oscTitle ?? null,
          terminalId: hostTerm.id,
        }
      : undefined;
  const unauthorized = useHostTree(
    (s) => !!meta && (api.host.connectionForWorkspace?.(meta.workspaceId) ?? s.connection) === "unauthorized",
  );
  if (meta && !unauthorized)
    return <TerminalSession key={meta.generation ?? 0} localId={localId} meta={meta} paneId={paneId} />;
  return (
    <div className="stage-empty">
      <EmptyState
        surface="stage"
        scene="terminal"
        title={t("term.gone")}
        body={t("term.goneBody")}
        actions={
          <button
            type="button"
            className="btn"
            onClick={() => api.actions.newTerminal(undefined, paneId ? { paneId } : undefined)}
          >
            <Icon name="term" cls="sm" />
            {t("wb.newTerminal")}
          </button>
        }
      />
    </div>
  );
}

function TerminalSession({
  localId,
  meta,
  paneId,
}: {
  localId: string;
  meta: TerminalTab;
  paneId?: string | undefined;
}) {
  const api = useShell();
  const tier = useFormTier();
  const isMobileTier = tier === "mobile";
  const tierRef = useRef(tier);
  tierRef.current = tier;
  const env = useDeviceEnvironment();
  const hidden = useTabHidden();
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const t = useT();
  const cssZoom = useCssZoom();
  const termPrefs = useUi((s) => s.prefs.terminal);
  const kbOpen = useKeyboardValue(env.keyboardAware, cssZoom, (kb) => kb.open);
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const showAccessoryBar = isVirtualKb || env.input.primaryPointer === "coarse" || kbOpen;
  const envRef = useRef(env);
  envRef.current = env;
  const isVirtualKbRef = useRef(isVirtualKb);
  isVirtualKbRef.current = isVirtualKb;
  const ws = useHostTree((s) => s.workspaces.find((w) => w.id === meta.workspaceId));
  const hostConnection = useHostTree((s) => api.host.connectionForWorkspace?.(meta.workspaceId) ?? s.connection);
  const box = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const syncRendererRef = useRef<(() => void) | null>(null);
  const atlasDirtyRef = useRef(false);
  const frameSchedulerRef = useRef<TerminalFrameScheduler | null>(null);
  const prevHiddenRef = useRef(hidden);
  const connRef = useRef<TerminalConnection | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const linkSource = useRef({ workspaceId: meta.workspaceId, paneId });
  linkSource.current = { workspaceId: meta.workspaceId, paneId };
  const terminalIdRef = useRef<string | null>(meta.terminalId);
  const lastCursorRef = useRef<number | undefined>(undefined);
  const lastSizeRef = useRef("");
  const resizeRef = useRef<(opts?: { claim?: boolean }) => void>(() => {});
  const replayingRef = useRef(false);
  const replayGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const claimedSizeRef = useRef(false);
  const updateScrollStateRef = useRef<() => void>(() => {});
  const hasOutputRef = useRef(false);
  const backoffAttemptRef = useRef(0);
  const [status, setStatus] = useState<TerminalStatus>({ kind: "starting" });
  const autoRecovering = status.kind === "disconnected" && status.message === null;
  const streamHidden = useStreamHidden(status.kind === "disconnected");
  const prevConnRef = useRef({ hostConnection, streamHidden });
  const offerReconnect = useDelayedPending(autoRecovering && !streamHidden, SILENT_RECONNECT_GRACE_MS);
  const [streamEpoch, setStreamEpoch] = useState(0);
  const [inputError, setInputError] = useState<string | null>(null);
  const [hasOutput, setHasOutput] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [touchSelectMode, setTouchSelectMode] = useState(false);
  const { theme: resolvedTheme, appearance } = useResolvedTheme();
  const appearanceRef = useRef(appearance);
  appearanceRef.current = appearance;
  const tRef = useRef(t);
  tRef.current = t;

  // In-terminal search state
  const locale = useLocale();
  const searchStatusId = useId();
  const searchSelection = useRef(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [findBelow, setFindBelow] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [matches, setMatches] = useState<{ index: number; count: number; invalid?: boolean }>({ index: -1, count: 0 });

  const title = displayTerminalTitle(meta, t("tab.terminal"));

  const sendInput = useCallback(
    (data: string) => {
      if (api.platform.desktop?.windows && (!document.hasFocus() || !claimedSizeRef.current)) return;
      const id = terminalIdRef.current;
      if (!id) return;
      const conn = connRef.current;
      const req = conn ? conn.sendInput(data) : api.host.client.terminalInput(id, data);
      void req.then(
        () => {
          setInputError((prev) => (prev !== null ? null : prev));
        },
        (error: unknown) => {
          setInputError(formatUserError(error, t));
        },
      );
    },
    [api.host.client, api.platform.desktop, t],
  );

  const copySelection = useCallback(() => {
    const term = termRef.current;
    if (!term?.hasSelection()) return;
    const text = term.getSelection();
    if (!text) return;
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t("term.copied"), { kind: "ok", ms: 1800 });
    });
  }, [api.overlays, api.platform, t]);

  const pasteClipboard = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const text = await readClientText(api.platform);
    if (text) {
      term.paste(text);
      if (!isVirtualKbRef.current) term.focus();
      return;
    }
    formDialog(api.overlays, {
      title: t("term.pastePromptTitle"),
      sub: t("term.pastePromptSub"),
      ok: t("term.pasteSend"),
      fields: [
        {
          id: "text",
          label: t("term.paste"),
          placeholder: t("term.pastePromptPlaceholder"),
          mono: true,
        },
      ],
      submit: async (values) => {
        const pasted = values.text ?? "";
        if (pasted) {
          if (termRef.current) termRef.current.paste(pasted);
          else sendInputRef.current(pasted);
        }
        return null;
      },
    });
  }, [api.overlays, api.platform, t]);

  const giveToAgent = useCallback(() => {
    const term = termRef.current;
    if (!term || !ws || ws.archived) return;
    const selected = term.hasSelection() ? term.getSelection().trimEnd() : "";
    if (selected) {
      openAgentDraftWithContext(
        api,
        meta.workspaceId,
        t("term.draftSelection", { title, output: fenced(selected) }),
        undefined,
        paneId ? { paneId } : undefined,
      );
      return;
    }
    const output = excerpt(term);
    if (!output) {
      api.overlays.toast(t("term.noOutput"));
      return;
    }
    openAgentDraftWithContext(
      api,
      meta.workspaceId,
      t("term.draft", { title, output: fenced(output) }),
      undefined,
      paneId ? { paneId } : undefined,
    );
  }, [api, meta.workspaceId, paneId, t, title, ws]);

  const openSearch = useCallback(() => {
    const selected = termRef.current?.hasSelection() ? termRef.current.getSelection().trim() : "";
    if (selected && !selected.includes("\n") && selected.length <= 120) setQuery(selected);
    setSearchOpen(true);
    requestAnimationFrame(() => {
      searchInput.current?.focus();
      searchInput.current?.select();
    });
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setFindBelow(false);
    setMatches({ index: -1, count: 0 });
    searchRef.current?.clearDecorations();
    if (searchSelection.current) termRef.current?.clearSelection();
    if (!isVirtualKbRef.current) termRef.current?.focus();
  }, []);

  const restart = useCallback(() => restartTerminalTab(api, localId), [api, localId]);
  const kill = useCallback(() => killTerminalTab(api, localId), [api, localId]);

  // Keep refs to callbacks used inside xterm's imperative handlers.
  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;
  const copyRef = useRef(copySelection);
  copyRef.current = copySelection;
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;

  // Publish live controller and status to the Workbench runtime registry.
  useEffect(() => {
    updateTerminalRuntime(localId, {
      status,
      hasOutput,
      hasSelection,
      controller: {
        giveToAgent,
        openSearch,
        clear: () => {
          termRef.current?.clear();
          if (!isVirtualKbRef.current) termRef.current?.focus();
        },
        copy: copySelection,
        paste: () => {
          void pasteClipboard();
        },
        selectAll: () => {
          termRef.current?.selectAll();
          if (!isVirtualKbRef.current) termRef.current?.focus();
        },
        restart,
        kill,
        focus: () => termRef.current?.focus(),
      },
    });
  }, [localId, status, hasOutput, hasSelection, giveToAgent, openSearch, copySelection, pasteClipboard, restart, kill]);

  useEffect(
    () => () => {
      clearTerminalRuntime(localId);
    },
    [localId],
  );

  // Drive SearchAddon incrementally when search query/options/theme change.
  const runSearch = useCallback(
    (direction: "next" | "prev", incremental = false) => {
      const addon = searchRef.current;
      if (!addon) return;
      const opts = {
        caseSensitive,
        regex,
        incremental,
        decorations: searchDecorations(appearance),
      };
      const result = findTerminalMatch(addon, query, opts, direction);
      if (result !== "searched") {
        if (searchSelection.current) termRef.current?.clearSelection();
        setMatches({ index: -1, count: 0, invalid: result === "invalid" });
      }
    },
    [appearance, caseSensitive, query, regex],
  );

  useEffect(() => {
    if (!searchOpen) return;
    runSearch("next", true);
  }, [searchOpen, runSearch]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const client = api.host.client;
    const reducedMotion = !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const initPrefs = api.ui.getState().prefs;
    const initTermPrefs = initPrefs.terminal;
    const initStageScale = tierRef.current === "mobile" ? 1 : initPrefs.stageScale;
    const initFontSize = Math.max(9, Math.min(28, Math.round(initTermPrefs.fontSize * initStageScale)));
    const term = new Terminal({
      allowProposedApi: true,
      minimumContrastRatio: 4.5,
      disableStdin: true,
      scrollback: initTermPrefs.scrollback,
      fontFamily: resolveTerminalFontStack(initPrefs.typography) || TERMINAL_FONT_FAMILY,
      fontSize: initFontSize,
      lineHeight: initTermPrefs.lineHeight,
      letterSpacing: 0,
      cursorStyle: initTermPrefs.cursorStyle,
      cursorWidth: 2,
      cursorInactiveStyle: "outline",
      cursorBlink: !reducedMotion && initTermPrefs.cursorBlink,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      macOptionIsMeta: initTermPrefs.macOptionIsMeta,
      rightClickSelectsWord: false,
      theme: buildTerminalTheme(appearanceRef.current, cssVar, "--terminal-fill"),
    });
    termRef.current = term;

    const fit = new FitAddon();
    const unicode11 = new Unicode11Addon();
    const search = new SearchAddon({ highlightLimit: TERMINAL_HIGHLIGHT_LIMIT });
    const webLinks = new WebLinksAddon((_event, uri) => {
      openWebLink(api, uri, linkSource.current);
    });

    term.loadAddon(fit);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.loadAddon(search);
    term.loadAddon(webLinks);
    searchRef.current = search;

    const searchSub = search.onDidChangeResults((r) => {
      setMatches({ index: r.resultIndex, count: r.resultCount });
      // Keep the active match readable without moving the grid. Leave the
      // controls in place while stepping through matches away from the edges.
      const selection = term.getSelectionPosition();
      searchSelection.current = !!selection && r.resultCount > 0;
      if (!selection || r.resultCount <= 0) return;
      const row = selection.start.y - term.buffer.active.viewportY;
      if (row < 5) setFindBelow(true);
      else if (row >= term.rows - 5) setFindBelow(false);
    });

    term.open(el);
    term.textarea?.setAttribute("aria-label", api.t("term.input"));

    const webglToken = Symbol(`term-webgl:${localId}`);
    let pixelScaleMatches = true;
    let webgl: WebglAddon | null = null;
    const syncRenderer = () => {
      if (hiddenRef.current) {
        markTerminalWebglHidden(webglToken);
        return;
      }
      const desktop = envRef.current.formFactor === "desktop" || envRef.current.runtime === "electron";
      // CSS zoom can clip the WebGL drawing buffer or leave a blank band.
      // Disposing just the addon restores xterm's DOM renderer in place.
      if (!desktop || getActiveCssZoom() !== 1 || !pixelScaleMatches) {
        releaseTerminalWebgl(webglToken);
        webgl = null;
        return;
      }
      if (markTerminalWebglVisible(webglToken)) return;
      acquireTerminalWebgl(
        webglToken,
        () => {
          try {
            const addon = new WebglAddon();
            addon.onContextLoss(() => {
              if (webgl !== addon) return;
              releaseTerminalWebgl(webglToken, false);
              addon.dispose();
              webgl = null;
            });
            term.loadAddon(addon);
            webgl = addon;
            return addon;
          } catch {
            // Headless / non-WebGL environments gracefully stay on the DOM renderer.
            return null;
          }
        },
        () => {
          webgl = null;
        },
      );
    };
    syncRendererRef.current = syncRenderer;
    syncRenderer();

    if (el.clientWidth > 0 && el.clientHeight > 0) fit.fit();

    const plat = navigator.platform || navigator.userAgent || "";
    const ua = navigator.userAgent || "";
    const isAppleMobile =
      /iphone|ipad|ipod/i.test(plat) ||
      /iphone|ipad|ipod/i.test(ua) ||
      (/macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
    const isMacDesktop = /mac/i.test(plat) && !isAppleMobile;
    term.attachCustomKeyEventHandler((e) => {
      // Fast path: plain printable characters without modifiers go straight to PTY without scanning shortcuts.
      if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.length === 1) {
        return true;
      }
      const isMac = isMacDesktop || (isAppleMobile && envRef.current.input.keyboardMode === "hardware");
      const k = e.key.toLowerCase();
      const shortcuts = api.ui.getState().prefs.shortcuts;
      const termAction = resolveShortcutEvent(e, shortcuts, { mac: isMac, scopes: ["terminal"] });
      // In-terminal search: configurable terminal-find (default ⌘F on macOS; Ctrl+Shift+F on non-macOS to preserve Ctrl+F readline).
      const isDefaultNonMacFind = !isMac && e.ctrlKey && e.shiftKey && !e.altKey && k === "f";
      if ((termAction === "terminal-find" && (isMac || !e.ctrlKey || e.shiftKey || e.altKey)) || isDefaultNonMacFind) {
        if (e.type === "keydown") {
          e.preventDefault();
          e.stopPropagation();
          openSearchRef.current();
        }
        return false;
      }
      if (termAction === "terminal-clear") {
        if (e.type === "keydown") {
          e.preventDefault();
          e.stopPropagation();
          term.clear();
        }
        return false;
      }
      // Copy selection on Cmd+C / Ctrl+Shift+C.
      if ((isMac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey) && k === "c") {
        if (term.hasSelection()) {
          if (e.type === "keydown") {
            e.preventDefault();
            copyRef.current();
          }
          return false;
        }
        return !isMac;
      }
      // Native browser paste on Cmd+V / Ctrl+Shift+V.
      if ((isMac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey) && k === "v") {
        return false;
      }
      if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key === "Backspace") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x15");
          }
          return false;
        }
        if (e.key === "ArrowLeft") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x01");
          }
          return false;
        }
        if (e.key === "ArrowRight") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x05");
          }
          return false;
        }
      }
      if (shouldAppHandleInTerminal(e, shortcuts, isMac)) {
        return false;
      }
      if (isMac && e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === "ArrowLeft") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x1bb");
          }
          return false;
        }
        if (e.key === "ArrowRight") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x1bf");
          }
          return false;
        }
        if (e.key === "Backspace") {
          if (e.type === "keydown") {
            e.preventDefault();
            sendInputRef.current("\x17");
          }
          return false;
        }
      }
      return true;
    });

    let disposed = false;
    lastSizeRef.current = "";

    let scrollRaf: number | null = null;
    const syncScrollStateNow = () => {
      scrollRaf = null;
      if (disposed) return;
      const buf = term.buffer.active;
      setScrolledUp(buf.viewportY < buf.baseY);
    };
    const updateScrollState = () => {
      if (disposed || scrollRaf !== null) return;
      if (typeof requestAnimationFrame === "function") {
        scrollRaf = requestAnimationFrame(syncScrollStateNow);
      } else {
        syncScrollStateNow();
      }
    };
    updateScrollStateRef.current = updateScrollState;

    // A window resize has no pointer-up in the page. Keep the existing grid
    // through the burst, just as for splitter drags and keyboard transitions.
    let pendingFit = false;
    let windowResizeTimer: ReturnType<typeof setTimeout> | undefined;
    const isDeferringFit = () => {
      const { phase } = getKeyboardState();
      return (
        hiddenRef.current ||
        windowResizeTimer !== undefined ||
        phase === "opening" ||
        phase === "closing" ||
        isShellResizing()
      );
    };
    const resize = (opts?: { claim?: boolean }) => {
      if (disposed) return;
      if (isDeferringFit() || !el.clientWidth || !el.clientHeight) {
        pendingFit = true;
        return;
      }
      pendingFit = false;
      const keepMatch = searchSelection.current;
      fitTerminalViewport(term, fit.proposeDimensions(), keepMatch);
      if (keepMatch) searchSelection.current = term.hasSelection();
      updateScrollState();
      const { cols, rows } = term;
      const size = `${cols}:${rows}`;
      const id = terminalIdRef.current;
      if (!id) return;
      const currentPane = el.closest<HTMLElement>(".pane");
      const paneFocused = !currentPane || currentPane.dataset.focus === "true";
      if (
        api.platform.desktop?.windows &&
        (!document.hasFocus() || !paneFocused || (!opts?.claim && !claimedSizeRef.current))
      )
        return;
      // Only arbitrate PTY resize by pane focus when multiple panes share the same live PTY.
      // Single-pane terminals (e.g. split alongside an Agent) always keep their PTY sized accurately.
      if (isSharedTerminalViewer(id) && !paneFocused) return;
      // Only explicit user interaction/creation claims PTY size ownership; passive opens/resizes
      // send `claim: false` so opening a terminal on a second device never steals an active owner's dimensions.
      const claim = opts?.claim ?? (paneFocused && claimedSizeRef.current);
      if (claim) claimedSizeRef.current = true;
      if (size === lastSizeRef.current && !opts?.claim) return;
      lastSizeRef.current = size;
      const conn = connRef.current;
      const req = conn ? conn.resize(cols, rows, { claim }) : client.terminalResize(id, { cols, rows, claim });
      void req.catch(() => {
        if (lastSizeRef.current === size) lastSizeRef.current = "";
      });
    };
    resizeRef.current = resize;
    const frameScheduler = createTerminalFrameScheduler(
      () => !disposed && !hiddenRef.current,
      (work) => {
        if (work.atlas) {
          atlasDirtyRef.current = false;
          term.clearTextureAtlas();
        }
        if (work.resize) resize();
        if (work.refresh && term.rows > 0) term.refresh(0, term.rows - 1);
      },
    );
    frameSchedulerRef.current = frameScheduler;

    const claimOnInteraction = () => {
      if (disposed || (api.platform.desktop?.windows && !document.hasFocus())) return;
      claimedSizeRef.current = true;
      resize({ claim: true });
      const id = terminalIdRef.current;
      if (id) {
        const live = api.host.getState().terminals?.find((t) => t.id === id);
        if (live?.activity?.unread) {
          void client.markTerminalActivityRead?.(id).catch(() => {});
        }
      }
    };
    el.addEventListener("pointerdown", claimOnInteraction, { passive: true });
    if (api.platform.desktop?.windows) el.addEventListener("keydown", claimOnInteraction, true);
    else el.addEventListener("focusin", claimOnInteraction);
    const releaseClaim = () => {
      claimedSizeRef.current = false;
    };
    if (api.platform.desktop?.windows) window.addEventListener("blur", releaseClaim);

    const dataSub = term.onData((data) => {
      if (
        api.platform.desktop?.windows &&
        (!document.hasFocus() || !claimedSizeRef.current || !el.contains(document.activeElement))
      )
        return;
      // Suppress automatic xterm device-query responses (DA1/CPR/OSC/DCS) emitted during initial scrollback replay.
      if (
        replayingRef.current &&
        // biome-ignore lint/suspicious/noControlCharactersInRegex: guard against xterm replay query replies
        /^\x1b(?:\[[\d;?<>]*[cRnpt]|\]\d+;|P)/.test(data)
      ) {
        return;
      }
      claimedSizeRef.current = true;
      const id = terminalIdRef.current;
      if (id) {
        const conn = connRef.current;
        const req = conn ? conn.sendInput(data) : client.terminalInput(id, data);
        void req.then(
          () => {
            if (!disposed) setInputError((prev) => (prev !== null ? null : prev));
          },
          (error: unknown) => {
            if (!disposed) setInputError(formatUserError(error, tRef.current));
          },
        );
      }
    });
    const titleSub = term.onTitleChange((raw) => {
      if (disposed) return;
      const formatted = formatOscTitle(raw);
      if (!formatted) return;
      api.ui.getState().set((s) => {
        const cur = s.terms[localId];
        if (!cur || cur.oscTitle === formatted) return {};
        return { terms: { ...s.terms, [localId]: { ...cur, oscTitle: formatted } } };
      });
    });
    const selectionSub = term.onSelectionChange(() => {
      if (disposed) return;
      searchSelection.current = false;
      const sel = term.hasSelection() ? term.getSelection() : "";
      const hasSel = sel.trim().length > 0;
      setHasSelection(hasSel);
      if (hasSel && api.ui.getState().prefs.terminal.copyOnSelect) {
        // The addon's results event follows its selection change synchronously.
        // Never overwrite the clipboard with a programmatic find highlight.
        queueMicrotask(() => {
          if (!disposed && !searchSelection.current) void copyClientText(sel, api.platform);
        });
      }
    });
    const scrollSub = term.onScroll(updateScrollState);

    void document.fonts?.ready.then(() => {
      if (disposed) return;
      if (hiddenRef.current) {
        atlasDirtyRef.current = true;
        return;
      }
      frameScheduler.schedule({ atlas: true, resize: true });
    });

    // xterm reflows its scrollback and resizes the remote PTY. Fit once at the
    // settled size during keyboard motion or shell drag-resize, including a reversal with no final resize.
    const flushDeferredFit = () => {
      if (!pendingFit || isDeferringFit()) return;
      pendingFit = false;
      frameScheduler.schedule({ resize: true });
    };
    const onWindowResize = () => {
      clearTimeout(windowResizeTimer);
      windowResizeTimer = setTimeout(() => {
        windowResizeTimer = undefined;
        flushDeferredFit();
      }, 80);
    };
    window.addEventListener("resize", onWindowResize);
    const ro = new ResizeObserver(([entry]) => {
      if (hiddenRef.current) return;
      const matches = terminalPixelScaleMatches(
        entry?.contentBoxSize?.[0],
        entry?.devicePixelContentBoxSize?.[0],
        window.devicePixelRatio,
      );
      if (matches !== pixelScaleMatches) {
        pixelScaleMatches = matches;
        syncRenderer();
      }
      pendingFit = isDeferringFit();
      if (!pendingFit) frameScheduler.schedule({ resize: true });
    });
    const stopKeyboard = subscribeKeyboard(flushDeferredFit);
    const stopShellResize = subscribeShellResizing(flushDeferredFit);
    ro.observe(el);
    const onZoomChange = () => {
      if (hiddenRef.current) {
        atlasDirtyRef.current = true;
        return;
      }
      syncRenderer();
      frameScheduler.schedule({ atlas: true, resize: true });
    };
    window.addEventListener("ramulus:zoom-change", onZoomChange);
    const initialPane = el.closest<HTMLElement>(".pane");
    if (
      initialPane?.dataset.focus === "true" &&
      !api.overlays.hasOverlay() &&
      globalThis.matchMedia?.("(pointer: fine)").matches
    )
      term.focus();

    return () => {
      disposed = true;
      el.removeEventListener("pointerdown", claimOnInteraction);
      el.removeEventListener("focusin", claimOnInteraction);
      el.removeEventListener("keydown", claimOnInteraction, true);
      window.removeEventListener("blur", releaseClaim);
      if (replayGuardTimerRef.current) {
        clearTimeout(replayGuardTimerRef.current);
        replayGuardTimerRef.current = null;
      }
      if (scrollRaf !== null) cancelAnimationFrame(scrollRaf);
      window.removeEventListener("resize", onWindowResize);
      clearTimeout(windowResizeTimer);
      window.removeEventListener("ramulus:zoom-change", onZoomChange);
      frameScheduler.cancel();
      if (frameSchedulerRef.current === frameScheduler) frameSchedulerRef.current = null;
      ro.disconnect();
      stopKeyboard();
      stopShellResize();
      searchSub.dispose();
      dataSub.dispose();
      titleSub.dispose();
      selectionSub.dispose();
      scrollSub.dispose();
      releaseTerminalWebgl(webglToken, true);
      syncRendererRef.current = null;
      term.dispose();
      termRef.current = null;
      searchRef.current = null;
    };
  }, [api, localId]);

  // Rebind `.pane[data-focus]` observation whenever this live terminal tab moves across split panes.
  // Only resync PTY dimensions on focus changes when multiple panes share the same terminal session,
  // avoiding spurious SIGWINCH redraws on ordinary pane focus clicks.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const pane = el.closest<HTMLElement>(".pane");
    if (!pane) return;
    const paneFocus = new MutationObserver(() => {
      if (hiddenRef.current) return;
      const id = terminalIdRef.current;
      if (id && isSharedTerminalViewer(id) && pane.dataset.focus === "true") {
        lastSizeRef.current = "";
        resizeRef.current({ claim: true });
      }
    });
    paneFocus.observe(pane, { attributes: true, attributeFilter: ["data-focus"] });
    if (!hiddenRef.current && paneId) {
      resizeRef.current();
    }
    return () => paneFocus.disconnect();
  }, [paneId]);

  // Keep recently used terminal WebGL contexts warm in a bounded LRU pool (<= 4) so tab switches
  // reveal instantaneously without recompiling shaders or rebuilding the glyph texture atlas.
  useEffect(() => {
    const wasHidden = prevHiddenRef.current;
    prevHiddenRef.current = hidden;
    syncRendererRef.current?.();
    if (hidden || !termRef.current) return;
    const needsFullRefresh = wasHidden || atlasDirtyRef.current;
    frameSchedulerRef.current?.schedule({
      atlas: atlasDirtyRef.current,
      refresh: needsFullRefresh,
      resize: true,
    });
    updateScrollStateRef.current();

    const visibleTermId = terminalIdRef.current;
    if (visibleTermId) {
      const live = api.host.getState().terminals?.find((t) => t.id === visibleTermId);
      if (live?.activity?.unread) {
        void api.host.client.markTerminalActivityRead?.(visibleTermId).catch(() => {});
      }
    }

    if (
      wasHidden &&
      !isVirtualKbRef.current &&
      !api.overlays.hasOverlay() &&
      globalThis.matchMedia?.("(pointer: fine)").matches
    ) {
      const pane = box.current?.closest<HTMLElement>(".pane");
      if (pane?.dataset.focus === "true") {
        const raf = requestAnimationFrame(() => {
          if (!hiddenRef.current && !api.overlays.hasOverlay()) {
            termRef.current?.focus();
          }
        });
        return () => cancelAnimationFrame(raf);
      }
    }
  }, [api.host, api.overlays, hidden]);

  // Apply live Terminal, Typography & Stage Scale preferences without recreating PTY.
  const typography = useUi((s) => s.prefs.typography);
  const stageScale = useUi((s) => s.prefs.stageScale);
  const effectiveTermFontSize = Math.max(
    9,
    Math.min(28, Math.round(termPrefs.fontSize * (isMobileTier ? 1 : stageScale))),
  );
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const reducedMotion = !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const nextFontFamily = resolveTerminalFontStack(typography) || TERMINAL_FONT_FAMILY;
    const layoutChanged =
      term.options.fontFamily !== nextFontFamily ||
      term.options.fontSize !== effectiveTermFontSize ||
      term.options.lineHeight !== termPrefs.lineHeight;
    term.options.fontFamily = nextFontFamily;
    term.options.fontSize = effectiveTermFontSize;
    term.options.lineHeight = termPrefs.lineHeight;
    term.options.cursorStyle = termPrefs.cursorStyle;
    term.options.cursorBlink = !hidden && !reducedMotion && termPrefs.cursorBlink;
    term.options.scrollback = termPrefs.scrollback;
    term.options.macOptionIsMeta = termPrefs.macOptionIsMeta;
    if (layoutChanged) {
      if (hidden) atlasDirtyRef.current = true;
      frameSchedulerRef.current?.schedule({ atlas: true, resize: true });
    }
  }, [hidden, termPrefs, typography, effectiveTermFontSize]);

  // Refresh xterm WebGL glyph atlas whenever a lazy-loaded bundled font finishes arriving.
  useEffect(() => {
    const onFontsLoaded = () => {
      const term = termRef.current;
      if (!term) return;
      if (hiddenRef.current) {
        atlasDirtyRef.current = true;
        return;
      }
      frameSchedulerRef.current?.schedule({ atlas: true, resize: true });
    };
    window.addEventListener(FONTS_LOADED_EVENT, onFontsLoaded);
    return () => window.removeEventListener(FONTS_LOADED_EVENT, onFontsLoaded);
  }, []);

  // Stream lifecycle: prefers full-duplex binary WebSocket on local/direct Hosts with seamless SSE fallback,
  // reconnecting without disposing the xterm instance so scrollback is preserved across blips.
  // biome-ignore lint/correctness/useExhaustiveDependencies: streamEpoch triggers PTY stream reconnect without recreating xterm
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const client = api.host.client;
    const abort = new AbortController();
    const viewerToken = Symbol(`term-viewer:${localId}`);
    let unregisterViewer: (() => void) | null = null;
    let activeConn: TerminalConnection | null = null;
    let cancelled = false;
    let stableTimer: ReturnType<typeof setTimeout> | undefined;
    const backlog = terminalBacklog();
    term.options.disableStdin = true;
    let opened = false;
    const markOpen = () => {
      if (cancelled || opened) return;
      opened = true;
      replayingRef.current = true;
      if (replayGuardTimerRef.current) clearTimeout(replayGuardTimerRef.current);
      replayGuardTimerRef.current = setTimeout(() => {
        replayingRef.current = false;
        replayGuardTimerRef.current = null;
      }, 250);
      term.options.disableStdin = false;
      setInputError(null);
      setStatus({ kind: "running" });
      // Quiet shells can stay open without sending a single data frame.
      stableTimer = setTimeout(() => {
        backoffAttemptRef.current = 0;
      }, 5000);
    };

    // Leading-edge immediate write for 0ms interactive echo + rAF batching during rapid bursts.
    const pendingChunks: string[] = [];
    let pendingLen = 0;
    let pendingCursor: number | undefined;
    let flushFrame: number | undefined;
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let lastImmediateWriteAt = 0;
    const isBackground = () => hiddenRef.current || document.hidden;

    const cancelPendingFlush = () => {
      if (flushFrame !== undefined) cancelAnimationFrame(flushFrame);
      clearTimeout(flushTimer);
      flushFrame = undefined;
      flushTimer = undefined;
    };

    const commitToXterm = (data: string, cursor: number | undefined): Promise<void> | undefined => {
      if (cancelled || !data) return undefined;
      const chunkLen = data.length;
      return backlog.enqueue(
        chunkLen,
        (ack) =>
          term.write(data, () => {
            ack();
            if (cancelled) return;
            activeConn?.ack(chunkLen);
            if (cursor !== undefined) lastCursorRef.current = cursor;
            if (replayingRef.current) {
              // Keep replay reply-suppression armed across multi-chunk replays until xterm settles for 120ms.
              if (replayGuardTimerRef.current) clearTimeout(replayGuardTimerRef.current);
              replayGuardTimerRef.current = setTimeout(() => {
                replayingRef.current = false;
                replayGuardTimerRef.current = null;
              }, 120);
            }
            if (!hasOutputRef.current) {
              hasOutputRef.current = true;
              setHasOutput(true);
            }
            if (!hiddenRef.current) updateScrollStateRef.current();
          }),
        isBackground(),
      );
    };

    const flushPendingChunks = (): Promise<void> | undefined => {
      cancelPendingFlush();
      if (pendingLen === 0) return undefined;
      const merged = pendingChunks.length === 1 ? (pendingChunks[0] ?? "") : pendingChunks.join("");
      const cursor = pendingCursor;
      pendingChunks.length = 0;
      pendingLen = 0;
      pendingCursor = undefined;
      lastImmediateWriteAt = performance.now();
      return commitToXterm(merged, cursor);
    };

    const enqueueOutput = (data: string, cursor: number | undefined): Promise<void> | undefined => {
      if (cancelled || !data) return undefined;
      markOpen();
      backoffAttemptRef.current = 0;
      const now = performance.now();
      // Leading-edge write when quiet so keystroke echoes hit xterm with 0ms frame delay.
      if (pendingLen === 0 && !isBackground() && now - lastImmediateWriteAt >= 12) {
        lastImmediateWriteAt = now;
        return commitToXterm(data, cursor);
      }
      pendingChunks.push(data);
      pendingLen += data.length;
      if (cursor !== undefined) pendingCursor = cursor;
      if (pendingLen >= 65_536) {
        return flushPendingChunks();
      }
      if (flushTimer === undefined) {
        // The browser can suspend frames after scheduling one, even for the
        // active tab. Keep parsing and returning PTY credits while occluded.
        flushTimer = setTimeout(flushPendingChunks, 32);
        if (!isBackground() && typeof requestAnimationFrame === "function") {
          flushFrame = requestAnimationFrame(flushPendingChunks);
        }
      }
      return undefined;
    };

    let id = terminalIdRef.current ?? api.ui.getState().terms[localId]?.terminalId ?? null;
    terminalIdRef.current = id;

    const handleDisconnect = async (err?: unknown) => {
      if (cancelled) return;
      term.options.disableStdin = true;
      clearTimeout(stableTimer);
      void flushPendingChunks();
      await backlog.drain();
      if (cancelled) return;
      if (connRef.current === activeConn) connRef.current = null;
      setStatus(terminalDisconnectStatus(id, err, tRef.current));
    };

    const connect = async () => {
      try {
        const directId = terminalIdRef.current;
        const session = directId
          ? { id: directId }
          : await ensureTerminal(api.ui, client, localId, { cols: term.cols, rows: term.rows });
        if (!session || cancelled) return;
        id = session.id;
        terminalIdRef.current = id;
        unregisterViewer = registerTerminalViewer(id, viewerToken);
        const createdLocally = Boolean(session.initialSize);
        if (session.initialSize) {
          lastSizeRef.current = `${session.initialSize.cols}:${session.initialSize.rows}`;
          claimedSizeRef.current = true;
        } else {
          lastSizeRef.current = "";
        }

        if (client.connectTerminal) {
          const conn = client.connectTerminal(
            id,
            {
              onOpen: () => {
                markOpen();
                resizeRef.current({ claim: createdLocally });
              },
              onData: (data, cursor) => enqueueOutput(data, cursor),
              onExit: async (exitCode) => {
                if (cancelled) return;
                term.options.disableStdin = true;
                clearTimeout(stableTimer);
                void flushPendingChunks();
                await backlog.drain();
                if (cancelled) return;
                if (connRef.current === activeConn) connRef.current = null;
                setStatus({ kind: "exited", code: exitCode });
              },
              onClose: (err) => {
                void handleDisconnect(err);
              },
            },
            {
              signal: abort.signal,
              ...(lastCursorRef.current !== undefined ? { since: lastCursorRef.current } : {}),
            },
          );
          activeConn = conn;
          connRef.current = conn;
          resizeRef.current();
          return;
        }

        resizeRef.current();
        let exited = false;
        const streamOpts = {
          onOpen: markOpen,
          ...(lastCursorRef.current !== undefined ? { since: lastCursorRef.current } : {}),
        };
        for await (const m of client.streamTerminal(id, abort.signal, streamOpts)) {
          if (cancelled) return;
          if (m.type === "data") {
            const wait = enqueueOutput(m.data, m.cursor);
            if (wait) await wait;
            if (cancelled) return;
          } else {
            term.options.disableStdin = true;
            clearTimeout(stableTimer);
            void flushPendingChunks();
            await backlog.drain();
            if (cancelled) return;
            exited = true;
            setStatus({ kind: "exited", code: m.exitCode });
          }
        }
        if (!cancelled && !exited) {
          await handleDisconnect();
        }
      } catch (err) {
        await handleDisconnect(err);
      } finally {
        clearTimeout(stableTimer);
      }
    };
    void connect();

    return () => {
      cancelled = true;
      cancelPendingFlush();
      pendingChunks.length = 0;
      pendingLen = 0;
      clearTimeout(stableTimer);
      backlog.cancel();
      if (connRef.current === activeConn) connRef.current = null;
      activeConn?.close();
      activeConn = null;
      unregisterViewer?.();
      unregisterViewer = null;
      abort.abort();
    };
  }, [api, localId, streamEpoch]);

  // A live stream can keep its scrollback up to date in the background.
  // Once disconnected, resume immediately on return or Host recovery,
  // cancelling any outstanding backoff before creating the next reader.
  useEffect(() => {
    const prev = prevConnRef.current;
    prevConnRef.current = { hostConnection, streamHidden };
    if (status.kind !== "disconnected" || streamHidden) return;
    if (prev.streamHidden || (prev.hostConnection !== "live" && hostConnection === "live")) {
      backoffAttemptRef.current = 0;
      setStreamEpoch((n) => n + 1);
      return;
    }
    const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(backoffAttemptRef.current, 4));
    const timer = setTimeout(() => {
      backoffAttemptRef.current += 1;
      setStreamEpoch((n) => n + 1);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [hostConnection, status, streamHidden]);

  // Rebuild xterm's rasterized background when the palette or glass mode changes.
  // Root inline styles also carry viewport, zoom, font and keyboard-inset updates.
  // They must stay out of this observer because rebuilding the WebGL atlas is expensive.
  useEffect(() => {
    let previousSignature = "";
    const applyTerminalTheme = () => {
      const term = termRef.current;
      if (!term) return;
      const signature = [
        resolvedTheme,
        appearance,
        cssVar("--terminal-fill", ""),
        cssVar("--text", ""),
        cssVar("--brand-accent", ""),
      ].join("|");
      if (signature === previousSignature) return;
      previousSignature = signature;
      term.options.theme = buildTerminalTheme(appearance, cssVar, "--terminal-fill");
      if (hiddenRef.current) atlasDirtyRef.current = true;
      frameSchedulerRef.current?.schedule({ atlas: true });
    };

    applyTerminalTheme();
    if (typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(applyTerminalTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "style",
        "data-glass",
        "data-stage-glass",
        "data-native-reduced-transparency",
        "data-custom-theme",
        "data-custom-theme-rev",
        "data-accent-custom",
        "data-accent-mono",
      ],
    });
    return () => observer.disconnect();
  }, [resolvedTheme, appearance]);

  const canGive = (hasSelection || hasOutput) && !!ws && !ws.archived;

  const termLongPress = useLongPress({
    haptic: () => triggerHaptic(api.platform, api.ui, "medium"),
    onLongPress: (ev) => {
      const anchor = box.current;
      if (!anchor) return;
      const items: MenuItem[] = [
        {
          label: t("term.copy"),
          icon: "copy",
          disabled: !termRef.current?.hasSelection(),
          run: copySelection,
        },
        {
          label: t("term.paste"),
          icon: "paste",
          disabled: status.kind !== "running",
          run: () => void pasteClipboard(),
        },
        {
          label: t("term.search"),
          icon: "search",
          run: openSearch,
        },
        {
          label: t("term.clear"),
          icon: "reset",
          run: () => termRef.current?.clear(),
        },
        ...(canGive
          ? [
              { sep: true as const },
              {
                label: hasSelection ? t("term.giveSelection") : t("term.giveOutput"),
                icon: "agent" as const,
                run: giveToAgent,
              },
            ]
          : []),
        { sep: true },
        {
          label: t("term.restartSession"),
          icon: "play",
          run: restart,
        },
      ];
      api.overlays.menu(anchor, items, { point: { x: ev.x, y: ev.y } });
    },
  });

  return (
    <div className="term-shell" data-select-mode={touchSelectMode ? "true" : undefined}>
      {searchOpen ? (
        <search className="term-find" data-below={findBelow || undefined} aria-label={t("term.search")}>
          <Icon name="search" cls="xs" />
          <input
            ref={searchInput}
            type="text"
            value={query}
            placeholder={t("term.searchPlaceholder")}
            aria-label={t("term.searchPlaceholder")}
            aria-invalid={matches.invalid || undefined}
            aria-describedby={query ? searchStatusId : undefined}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                runSearch(e.shiftKey ? "prev" : "next");
              }
            }}
          />
          {query ? (
            <span
              id={searchStatusId}
              className={`term-find-count num${matches.count === 0 ? " none" : ""}`}
              aria-live="polite"
            >
              {matches.invalid
                ? t("term.searchInvalidRegex")
                : terminalMatchLabel(t, locale, matches.index, matches.count)}
            </span>
          ) : null}
          <div className="term-find-actions">
            <button
              type="button"
              className="term-find-opt"
              aria-pressed={caseSensitive}
              data-tip={t("term.searchCase")}
              aria-label={t("term.searchCase")}
              onClick={() => setCaseSensitive((v) => !v)}
            >
              Aa
            </button>
            <button
              type="button"
              className="term-find-opt"
              aria-pressed={regex}
              data-tip={t("term.searchRegex")}
              aria-label={t("term.searchRegex")}
              onClick={() => setRegex((v) => !v)}
            >
              .*
            </button>
            <span className="term-find-sep" aria-hidden="true" />
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("term.searchPrev")}
              aria-label={t("term.searchPrev")}
              disabled={!query || matches.invalid}
              onClick={() => runSearch("prev")}
            >
              <Icon name="up" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("term.searchNext")}
              aria-label={t("term.searchNext")}
              disabled={!query || matches.invalid}
              onClick={() => runSearch("next")}
            >
              <Icon name="down" cls="xs" />
            </button>
            <button
              type="button"
              className="ibtn sm"
              data-tip={t("common.close")}
              aria-label={t("common.close")}
              onClick={closeSearch}
            >
              <Icon name="x" cls="xs" />
            </button>
          </div>
        </search>
      ) : hasSelection ? (
        <div className="term-tools term-split-bar" role="toolbar" aria-label={t("term.actions")}>
          <button
            type="button"
            className="btn xs ghost"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              copySelection();
              termRef.current?.clearSelection();
              if (!isVirtualKbRef.current) termRef.current?.focus();
            }}
          >
            <Icon name="copy" cls="xs" />
            {t("term.copy")}
          </button>
          <button
            type="button"
            className="btn xs ghost"
            disabled={!ws || ws.archived}
            onMouseDown={(e) => e.preventDefault()}
            onClick={giveToAgent}
          >
            <Icon name="agent" cls="xs" />
            {t("wb.giveToAgent")}
          </button>
        </div>
      ) : (
        <div className="term-tools term-split-bar" role="toolbar" aria-label={t("term.actions")}>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("wb.giveToAgent")}
            aria-label={t("wb.giveToAgent")}
            disabled={!canGive}
            onClick={giveToAgent}
          >
            <Icon name="agent" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.search")}
            data-kbd={isVirtualKb ? undefined : "⌘F"}
            aria-label={t("term.search")}
            onClick={openSearch}
          >
            <Icon name="search" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("term.actions")}
            aria-label={t("term.actions")}
            aria-haspopup="menu"
            onClick={(e) =>
              api.overlays.menu(
                e.currentTarget,
                terminalMenuItems(api, localId, {
                  includeClipboard: true,
                  surface: "topbar",
                  hideGive: true,
                  hideSearch: true,
                }),
                {
                  align: "end",
                },
              )
            }
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      )}

      <div
        className="xterm-host"
        role="log"
        aria-label={t("term.output")}
        data-pressing={termLongPress.pressing ? "true" : undefined}
        style={touchSelectMode ? { userSelect: "text", WebkitUserSelect: "text" } : undefined}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget && !isVirtualKbRef.current) {
            termRef.current?.focus();
          }
        }}
        onPointerDown={termLongPress.onPointerDown}
        onPointerMove={termLongPress.onPointerMove}
        onPointerUp={termLongPress.onPointerUp}
        onPointerCancel={termLongPress.onPointerCancel}
        onContextMenu={(e) => {
          e.preventDefault();
          api.overlays.menu(
            e.currentTarget,
            terminalMenuItems(api, localId, { includeClipboard: true, surface: "canvas" }),
            {
              point: { x: e.clientX, y: e.clientY },
            },
          );
        }}
      >
        <div className="xterm-canvas" ref={box} />
      </div>

      {status.kind === "starting" && !hasOutput ? (
        <div
          className="empty-note conv-loading"
          role="status"
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
            pointerEvents: "none",
          }}
        >
          {terminalIdRef.current ? (
            <span>{t("term.reconnecting")}</span>
          ) : (
            <SurfacePending variant="inline" labelKey="term.starting" />
          )}
        </div>
      ) : null}

      {scrolledUp ? (
        <button
          type="button"
          className="jump term-jump"
          onClick={() => {
            termRef.current?.scrollToBottom();
            setScrolledUp(false);
            if (!isVirtualKbRef.current) termRef.current?.focus();
          }}
        >
          <Icon name="down" cls="xs" />
          {t("term.jumpBottom")}
        </button>
      ) : null}

      {inputError ? (
        <div className="term-in term-recovery" role="status">
          <span className="dim">{t("term.inputUnknown", { message: inputError })}</span>
          <button type="button" className="btn sm" onClick={() => setInputError(null)}>
            {t("common.close")}
          </button>
        </div>
      ) : null}

      {status.kind !== "starting" && status.kind !== "running" && (!autoRecovering || offerReconnect) ? (
        <div className="term-in term-recovery" role="status">
          {autoRecovering ? null : (
            <span
              className={`tag${
                status.kind === "exited"
                  ? status.code
                    ? " err"
                    : ""
                  : status.kind === "disconnected"
                    ? " att"
                    : " err"
              }`}
            >
              {status.kind === "exited"
                ? t("term.exited", { code: status.code ?? "—" })
                : t(
                    status.kind === "disconnected"
                      ? "term.offline"
                      : status.kind === "gone"
                        ? "term.closed"
                        : "term.error",
                  )}
            </span>
          )}
          <span className="dim">
            {status.kind === "exited"
              ? t("term.exitedNote")
              : status.kind === "gone"
                ? t("term.goneBody")
                : (status.message ?? t("term.reconnecting"))}
          </span>
          <div className="term-recovery-acts">
            {canGive ? (
              <button type="button" className="btn sm ghost" onClick={giveToAgent}>
                <Icon name="agent" cls="sm" />
                {t("wb.giveToAgent")}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                if (status.kind !== "disconnected") {
                  restart();
                  return;
                }
                backoffAttemptRef.current = 0;
                setStatus({ kind: "starting" });
                setInputError(null);
                setStreamEpoch((n) => n + 1);
              }}
            >
              {t(
                status.kind === "disconnected"
                  ? "term.reconnect"
                  : status.kind === "error"
                    ? "common.retry"
                    : "term.restart",
              )}
            </button>
          </div>
        </div>
      ) : null}
      {showAccessoryBar ? (
        <>
          <CoachHint
            hintId="mobile.termKeys"
            text={t("hint.mobile.termKeys")}
            icon="keyboard"
            dismissLabel={t("hint.dismiss")}
          />
          <TerminalAccessoryBar
            mode="terminal"
            onSend={sendInput}
            onPaste={() => void pasteClipboard()}
            selectionMode={touchSelectMode}
            onToggleSelectionMode={() => setTouchSelectMode((v) => !v)}
            onDismissKeyboard={() => {
              termRef.current?.textarea?.blur();
              (document.activeElement as HTMLElement | null)?.blur?.();
            }}
            onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
          />
        </>
      ) : null}
    </div>
  );
}
