// Command palette ⌘K and file mode ⌘P.

import {
  computeDndUntilPreset,
  type HistorySearchHit,
  isDndActive,
  parseSessionIdentifier,
  unscopeIdentifier,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import {
  GENERIC_LANGUAGE_SEARCH_KEYWORDS,
  getLocaleMeta,
  LANGUAGE_SEARCH_KEYWORDS,
  LOCALE_META_LIST,
} from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useHistoryUi } from "../destinations/history/store.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, ExecMark, Icon, Kbd } from "../icons.tsx";
import { useStableAgents } from "../model/agent-projection.ts";
import {
  resolveInlineRamulusIdentifier,
  resolveRamulusUriTarget,
  useOptionalRamulusEntityIndex,
} from "../model/ramulus-entities.ts";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import { resolveLatestCoordinationId, resolveParentAgentId } from "../model/tree.ts";
import { activeCloudUser, useCloudAccountState } from "../model/use-cloud-account.ts";
import { runWorkbenchCloudE2eeSync } from "../model/use-cloud-e2ee-sync.ts";
import { useResolvedTheme } from "../model/use-resolved-theme.ts";
import { useWorkspaceFiles } from "../model/workspace-files.ts";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { openCloudSignInDialog } from "../settings/host/CloudSignInDialog.tsx";
import { SETTING_ITEMS, SETTING_PAGE_BY_ID, visibleSettingPages } from "../settings/registry.ts";
import { findPane } from "../state/layout.ts";
import { DEST_SHORTCUT_ID, primaryChord } from "../state/shortcuts.ts";
import {
  applyTypographyPresetToPrefs,
  DESTS,
  PALETTES,
  TYPOGRAPHY_PRESETS,
  type UiState,
  useUi,
} from "../state/ui-store.ts";
import { openVideoStudio } from "../studio/entry.ts";
import { resolveThemeSelection, transitionThemePrefs } from "../theme-transition.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import type { WindowList } from "../windows.ts";
import { canSwitchAgentExecutor, triggerSwitchAgentForConversation } from "../workbench/AgentPicker.tsx";
import { agentKey, graphKey } from "../workbench/keys.ts";
import { requestConversationJump, requestHistoryFocus } from "../workbench/model/conversation-jump.ts";
import {
  HOVER_PREFETCH_DELAY_MS,
  prefetchWorkspaceFile,
  preloadFileViewForPath,
} from "../workbench/model/file-preload.ts";
import { useFormTier, useShell } from "./context.ts";
import { windowCommands } from "./desktop-windows.tsx";
import { getInputModality, triggerHaptic, useDeviceEnvironment } from "./environment.ts";
import type { PaletteItem } from "./types.ts";

interface PaletteEntry extends PaletteItem {
  badge?: string;
  snippet?: string;
}

const DESKTOP_ONLY_ICONS = new Set(["splitR", "splitD", "panelL", "panelR"]);

export function Palette({ mode }: { mode: NonNullable<UiState["palette"]> }) {
  const api = useShell();
  const [windowList, setWindowList] = useState<WindowList>();
  useEffect(() => {
    const windows = api.platform.desktop?.windows;
    if (!windows || mode !== "command") return;
    const refresh = () =>
      void windows
        .send({ type: "list" })
        .then(setWindowList)
        .catch(() => {});
    refresh();
    return windows.listen((event) => {
      if (event.type === "changed") refresh();
    });
  }, [api.platform.desktop?.windows, mode]);
  const t = useT();
  const activeLocale = useLocale();
  const { appearance } = useResolvedTheme();
  const tier = useFormTier();
  const mobile = tier === "mobile";
  const env = useDeviceEnvironment();
  const virtualKbd = env.input.keyboardMode === "virtual";
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const chosen = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const ret = useRef<HTMLElement | null>(null);
  const dest = api.dests[api.ui.getState().dest];
  const destCommands = dest.useCommands?.() ?? [];
  const agents = useStableAgents();
  const workspaces = useHostTree((s) => s.workspaces);
  const assignments = useHostTree((s) => s.assignments);
  const entityIndex = useOptionalRamulusEntityIndex();
  const shortcuts = useUi((s) => s.prefs.shortcuts);
  const railVisible = useUi((s) => s.prefs.rail.visible);
  const palettePaneId = useUi((s) => s.palettePaneId);
  const cloudAcct = useCloudAccountState();
  const focusKey = useUi((ui) => {
    if (ui.dest !== "workbench") return null;
    if (palettePaneId) {
      const p = findPane(api.group(ui, "workbench"), palettePaneId);
      return p ? (p.tabs[p.act] ?? null) : api.activeKey();
    }
    return api.activeKey();
  });
  const ws = useHostTree((s) => {
    const ui = api.ui.getState();
    return (focusKey && dest.tabs?.wsOf?.(focusKey, s, ui)) || ui.ws;
  });
  const activeAgent = useMemo(() => {
    if (!focusKey || !focusKey.startsWith("agent:")) return null;
    const id = focusKey.slice(6);
    return agents.find((a) => a.id === id) ?? null;
  }, [agents, focusKey]);
  const activeAgentWs = useMemo(
    () => (activeAgent ? (workspaces.find((w) => w.id === activeAgent.workspaceId) ?? null) : null),
    [activeAgent, workspaces],
  );
  const trimmedQ = q.trim();
  const needle = trimmedQ.toLowerCase();
  const { files, error, live, retry } = useWorkspaceFiles(ws, mode !== "command" || !!needle);
  const wsName = workspaces.find((w) => w.id === ws)?.name ?? "";
  const hasHistorySearch = mode === "command" && typeof api.host.client.history?.search === "function";
  const [historyState, setHistoryState] = useState<{ query: string; hits: HistorySearchHit[] }>({
    query: "",
    hits: [],
  });
  const [historyLoading, setHistoryLoading] = useState(false);
  const showHistoryProgress = useDelayedPending(historyLoading);

  useEffect(() => {
    if (!hasHistorySearch || needle.length < 2) {
      setHistoryState({ query: "", hits: [] });
      setHistoryLoading(false);
      return;
    }
    const searchFn = api.host.client.history?.search;
    if (!searchFn) return;
    const ac = new AbortController();
    setHistoryLoading(true);
    const timer = setTimeout(() => {
      void searchFn(trimmedQ, { limit: 6, signal: ac.signal })
        .then((res) => {
          if (ac.signal.aborted) return;
          setHistoryState({ query: trimmedQ, hits: res.hits });
          setHistoryLoading(false);
        })
        .catch(() => {
          if (ac.signal.aborted) return;
          setHistoryState({ query: trimmedQ, hits: [] });
          setHistoryLoading(false);
        });
    }, 150);
    return () => {
      clearTimeout(timer);
      ac.abort();
    };
  }, [api.host.client.history, hasHistorySearch, needle.length, trimmedQ]);

  const close = useCallback(() => api.ui.getState().set(() => ({ palette: null, palettePaneId: null })), [api]);

  // Restore previous focus cleanly on close. Background `.app` inertness is owned declaratively by Shell.
  // Skip auto-focusing the search input when operating on a virtual keyboard so soft keyboard doesn't cover results.
  useEffect(() => {
    ret.current = document.activeElement as HTMLElement | null;
    if (getInputModality().keyboardMode !== "virtual") {
      input.current?.focus();
    }
    return () => {
      if (ret.current && document.contains(ret.current)) ret.current.focus({ preventScroll: true });
    };
  }, []);

  // Capture-phase window Escape listener so Escape closes Palette regardless of current focus.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [api, close]);

  const desktopOnlyLabels = useMemo(
    () =>
      new Set<string>([
        t("shell.splitRight"),
        t("shell.splitDown"),
        t("shell.closeGroup"),
        t("shell.closeGroupCurrent"),
        t("shell.sidebar"),
        t("shell.rightSidebar"),
        t("shell.showRight"),
        t("shell.hideRight"),
        t("keys.splitRight"),
        t("keys.splitDown"),
        t("keys.closeGroup"),
        t("keys.focusPrevGroup"),
        t("keys.focusNextGroup"),
        t("keys.left"),
        t("keys.right"),
        t("term.splitNew"),
      ]),
    [t],
  );

  useEffect(() => {
    if (mode === "file" || mode === "content") preloadFileViewForPath("");
  }, [mode]);

  const fileItems = useMemo<PaletteItem[]>(
    () =>
      (files ?? []).map((f) => ({
        group: "palette.groupFiles" as MessageKey,
        label: f.name,
        ...(f.path !== f.name ? { sub: f.path } : {}),
        icon: "file" as const,
        prefetch: () => {
          if (ws) prefetchWorkspaceFile(api.host, ws, f.path, { priority: "hover" });
        },
        run: (force = false) =>
          ws &&
          api.openTab(`file:${ws}:${f.path}`, {
            dest: api.ui.getState().dest === "companion" ? "companion" : "workbench",
            ...(force
              ? { beside: { force: true, ...(palettePaneId ? { paneId: palettePaneId } : {}) } }
              : palettePaneId
                ? { paneId: palettePaneId }
                : { beside: true }),
          }),
      })),
    [api, files, palettePaneId, ws],
  );

  const hasQuery = needle.length > 0;
  const items = useMemo<PaletteItem[]>(() => {
    if (mode === "file") return fileItems;
    const activeWorkspaceIds = new Set(workspaces.filter((w) => !w.archived).map((w) => w.id));
    const agentItems: PaletteItem[] = agents
      .filter(
        (a) => !a.archived && activeWorkspaceIds.has(a.workspaceId) && (mode !== "content" || a.workspaceId === ws),
      )
      .map((a) => {
        const aWs = workspaces.find((w) => w.id === a.workspaceId);
        const src = api.host.directory?.sourceForWorkspace(a.workspaceId);
        const hostTag = src && !src.local ? src.name : null;
        const subParts = [aWs?.name, aWs?.branch, hostTag].filter(Boolean);
        const isCrossWs = Boolean(ws && a.workspaceId !== ws);
        const idTokens = [
          a.id,
          unscopeIdentifier(a.id),
          a.nativeRef?.nativeId,
          a.nativeSubagent?.nativeId,
          ...(a.nativeSessions ?? []).map((s) => s.nativeId),
        ].filter(Boolean);
        return {
          group: "palette.groupAgents",
          label: a.title,
          ...(mode === "content" ? {} : { sub: subParts.join(" · ") }),
          searchText: [...subParts, ...idTokens].join(" "),
          mark: <AgentMark agent={a} label={a.executor} stateLabel={t(`state.${a.state}`)} />,
          run: () =>
            api.openTab(agentKey(a.id), {
              dest: "workbench",
              ...(palettePaneId ? { paneId: palettePaneId } : isCrossWs ? { beside: true } : {}),
            }),
        };
      });
    if (mode === "content") {
      return [
        ...agentItems,
        ...destCommands.filter((item) => item.group === "tab.terminal"),
        ...(ws
          ? [
              {
                group: "tab.terminal" as const,
                label: t("wb.newTerminal"),
                icon: "term" as const,
                run: () => api.actions.newTerminal(undefined, palettePaneId ? { paneId: palettePaneId } : undefined),
              },
            ]
          : []),
        ...fileItems,
      ];
    }
    const go: PaletteItem[] = DESTS.map((id) => ({
      group: "palette.groupGo",
      label: t(api.dests[id].label),
      icon: api.dests[id].icon,
      kbd: primaryChord(DEST_SHORTCUT_ID[id], shortcuts),
      run: () => api.go(id),
    }));
    go.push({
      group: "palette.groupGo",
      label: t(api.dests.companion.label),
      icon: api.dests.companion.icon,
      kbd: primaryChord("go-companion", shortcuts),
      run: () => api.go("companion"),
    });
    const activeConversationCommands: PaletteItem[] = [];
    if (activeAgent) {
      if (canSwitchAgentExecutor(api, activeAgent, activeAgentWs)) {
        activeConversationCommands.push({
          id: "switch-agent",
          group: "palette.groupCommands",
          label: t("palette.switchAgent"),
          sub: activeAgent.title,
          icon: "agent",
          searchText: "switch agent executor model change",
          run: () => triggerSwitchAgentForConversation(api, activeAgent),
        });
      }
      if (!activeAgent.nativeSubagent && !activeAgent.archived) {
        activeConversationCommands.push({
          id: "delegate-task",
          group: "palette.groupCommands",
          label: t("palette.delegateTask"),
          sub: activeAgent.title,
          icon: "child",
          searchText: "delegate task worker subagent assign orchestration",
          run: () =>
            void import("../workbench/WorktreeTransferWizard.tsx").then((m) =>
              m.openDelegateWizard(api, activeAgent, { fromPaneId: palettePaneId ?? undefined }),
            ),
        });
      }
      const coordId = resolveLatestCoordinationId(activeAgent, assignments);
      if (coordId) {
        activeConversationCommands.push({
          id: "open-graph",
          group: "palette.groupCommands",
          label: t("palette.wt.graph"),
          sub: activeAgent.title,
          icon: "diagram",
          searchText: "delegation graph orchestration topology coordination",
          run: () => api.openTab(graphKey(coordId), { dest: "workbench", beside: true }),
        });
      }
      const parentId = resolveParentAgentId(activeAgent, assignments);
      if (parentId) {
        const parentAgent = agents.find((a) => a.id === parentId);
        activeConversationCommands.push({
          id: "open-parent",
          group: "palette.groupCommands",
          label: t("orch.subagent.openParent"),
          ...(parentAgent?.title ? { sub: parentAgent.title } : {}),
          icon: "tree",
          searchText: "parent agent coordinator supervisor go back",
          run: () => api.openTab(agentKey(parentId), { dest: "workbench" }),
        });
      }
    }
    const common: PaletteItem[] = [
      ...windowCommands(api, windowList),
      ...activeConversationCommands,
      {
        group: "palette.groupCommands",
        label: t("wb.newAgent"),
        icon: "edit",
        kbd: primaryChord("new-agent", shortcuts),
        run: () => api.actions.newAgent(),
      },
      {
        group: "palette.groupCommands",
        label: t("wb.openFolder"),
        icon: "folder",
        kbd: primaryChord("open-folder", shortcuts),
        run: () => api.actions.addWorkspace(),
      },
      {
        group: "palette.groupCommands",
        label: t("wb.newProject"),
        icon: "tree",
        kbd: primaryChord("new-project", shortcuts),
        run: () => api.actions.createProject(),
      },
      {
        group: "palette.groupCommands",
        label: t("wb.newBrowser"),
        icon: "globe",
        kbd: primaryChord("new-browser", shortcuts),
        run: () => api.actions.newBrowser(),
      },
      {
        group: "palette.groupCommands",
        label: t("wb.newTerminal"),
        icon: "term",
        kbd: primaryChord("new-terminal", shortcuts),
        run: () => api.actions.newTerminal(),
      },
      {
        group: "palette.groupCommands",
        label: t("shell.reopenClosed"),
        icon: "reset",
        kbd: primaryChord("reopen-closed-tab", shortcuts),
        run: () => api.reopenClosed(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.nextAttention"),
        icon: "target",
        kbd: primaryChord("next-attention", shortcuts),
        run: () => api.jumpNextAttention(),
      },
      {
        group: "palette.groupCommands",
        label: isDndActive(api.ui.getState().prefs.notifications.dndUntil)
          ? t("notif.paletteResume")
          : t("notif.paletteMute1h"),
        icon: isDndActive(api.ui.getState().prefs.notifications.dndUntil) ? "bell" : "bellOff",
        run: () => {
          const curDnd = isDndActive(api.ui.getState().prefs.notifications.dndUntil);
          const nextUntil = computeDndUntilPreset(curDnd ? "off" : "1h", Date.now());
          api.ui.getState().set((s) => ({
            prefs: {
              ...s.prefs,
              notifications: { ...s.prefs.notifications, dndUntil: nextUntil },
            },
          }));
        },
      },
      ...((api.host.getState().notifications ?? []).some((n) => n.dismissedAt === null && n.readAt === null)
        ? [
            {
              group: "palette.groupCommands" as const,
              label: t("notif.paletteMarkAllRead"),
              icon: "check" as const,
              run: () => {
                void api.host.client.markAllNotificationsRead?.({}).catch(() => {});
                api.overlays.toast(t("notif.markedAllReadToast"), { kind: "ok" });
              },
            },
          ]
        : []),
      {
        group: "palette.groupCommands",
        label: t("palette.focusComposer"),
        icon: "edit",
        kbd: primaryChord("focus-composer", shortcuts),
        run: () => api.focusComposer(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.voiceDictate"),
        icon: "mic",
        kbd: primaryChord("voice-dictate", shortcuts),
        run: () => api.toggleVoiceDictation(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.openCheatsheet"),
        icon: "keyboard",
        kbd: primaryChord("shortcuts-cheatsheet", shortcuts),
        run: () => api.openCheatsheet(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.toggleDark"),
        icon: "moon",
        kbd: primaryChord("toggle-appearance", shortcuts),
        run: () =>
          transitionThemePrefs(
            api.ui,
            {
              appearance: document.documentElement.dataset.appearance === "dark" ? "light" : "dark",
            },
            undefined,
            { setWindowAppearance: api.platform.window?.setAppearance },
          ),
      },
      ...(hasQuery
        ? [
            {
              group: "palette.groupCommands" as const,
              label: t("palette.switchLanguage", { lang: t("locale.system") }),
              sub: t("palette.switchLanguageSub"),
              icon: "monitor" as const,
              searchText: `${GENERIC_LANGUAGE_SEARCH_KEYWORDS.join(" ")} system auto`,
              run: () =>
                api.ui.getState().set((s) => ({
                  prefs: { ...s.prefs, locale: "system" },
                })),
            },
            ...LOCALE_META_LIST.map<PaletteItem>((meta) => {
              const localized = t(meta.nameKey);
              return {
                group: "palette.groupCommands",
                label: t("palette.switchLanguage", { lang: meta.autonym }),
                sub:
                  localized !== meta.autonym
                    ? `${localized} · ${t("palette.switchLanguageSub")}`
                    : t("palette.switchLanguageSub"),
                icon: "globe",
                searchText: `${GENERIC_LANGUAGE_SEARCH_KEYWORDS.join(" ")} ${meta.code} ${meta.autonym} ${localized} ${meta.searchAliases.join(" ")}`,
                run: () =>
                  api.ui.getState().set((s) => ({
                    prefs: { ...s.prefs, locale: meta.code },
                  })),
              };
            }),
          ]
        : [
            {
              group: "palette.groupCommands" as const,
              label: t("palette.openLanguagePicker"),
              sub: getLocaleMeta(activeLocale).autonym,
              icon: "globe" as const,
              searchText: `${t("palette.switchLanguageSearch")} ${LANGUAGE_SEARCH_KEYWORDS.join(" ")}`,
              run: () => api.openSettings("general", "set.general.language"),
            },
          ]),
      ...(!mobile
        ? [
            {
              group: "palette.groupCommands" as MessageKey,
              label: railVisible ? t("palette.hideRail") : t("palette.showRail"),
              icon: "panelL" as const,
              kbd: primaryChord("toggle-rail", shortcuts),
              searchText: t("palette.toggleRailSearch"),
              run: () =>
                api.ui
                  .getState()
                  .set((s) => ({ prefs: { ...s.prefs, rail: { ...s.prefs.rail, visible: !s.prefs.rail.visible } } })),
            },
          ]
        : []),
      {
        group: "palette.groupCommands",
        label: t("palette.openSettings"),
        icon: "gear",
        kbd: primaryChord("open-settings", shortcuts),
        run: () => api.openSettings(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.openPermissions"),
        icon: "shield",
        run: () => api.openSettings("permissions"),
      },
      {
        group: "palette.groupCommands",
        label: t("ob.paletteCmd"),
        icon: "sparkles",
        run: () => api.openOnboarding(),
      },
      {
        group: "palette.groupCommands",
        label: t("palette.recheckHosts"),
        icon: "reload",
        searchText: t("palette.recheckHostsSearch"),
        run: () => {
          if (api.host.directory) {
            void api.host.directory.recheck(undefined, { reason: "manual" });
          } else {
            void api.host.recheck?.({ resetBackoff: true });
          }
        },
      },
      {
        group: "palette.groupCommands",
        label: t("palette.manageHosts"),
        icon: "server",
        searchText: t("palette.manageHostsSearch"),
        run: () => api.openSettings("host"),
      },
      {
        group: "palette.groupCommands",
        label: t("set.account"),
        sub: t("set.rootSub.account"),
        icon: "user",
        searchText: "ramulus account cloud login sign in github google email",
        run: () => {
          const curUser = activeCloudUser(cloudAcct);
          if (curUser || (cloudAcct.hostStatus && !cloudAcct.hostStatus.enabled)) {
            api.openSettings("account");
          } else {
            openCloudSignInDialog(api);
          }
        },
      },
      {
        group: "palette.groupCommands",
        label: t("cloudSync.title"),
        sub: t("cloudSync.lead"),
        icon: cloudAcct.syncState === "unlocked" ? "shield" : "lock",
        searchText: "e2ee cloud sync vault recovery key",
        run: () => api.openSettings("data", "cloudSync.title"),
      },
      ...(cloudAcct.syncState === "unlocked"
        ? [
            {
              group: "palette.groupCommands" as const,
              label: t("cloudSync.syncNow"),
              icon: "reload" as const,
              searchText: "cloud sync now refresh e2ee",
              run: () => {
                void runWorkbenchCloudE2eeSync(api.host, api.ui, { platform: api.platform, reconcileRoutes: true })
                  .then((res) => {
                    if (api.platform.distribution === "nightly" && (!res || res.conflicts?.length)) {
                      api.openSettings("data", "cloudSync.title");
                    } else if (res) {
                      api.overlays.toast(t("cloudSync.syncDone", { pulled: res.pulled, pushed: res.pushed }), {
                        kind: "ok",
                      });
                    }
                  })
                  .catch((err) => {
                    api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
                  });
              },
            },
          ]
        : []),
      {
        group: "palette.groupCommands",
        label: t("palette.browseBuiltinSkills"),
        icon: "sparkles",
        searchText: t("palette.browseBuiltinSkillsSearch"),
        run: () => {
          api.ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": "skills" } }));
          api.go("library");
        },
      },
    ];
    if (!isRemoteOnlyPlatform(api.platform)) {
      common.push(
        {
          group: "palette.groupCommands",
          label: t("palette.manageCli"),
          icon: "term",
          searchText: t("palette.manageCliSearch"),
          run: () => api.openSettings("system", "sys.cli.section"),
        },
        {
          group: "palette.groupCommands",
          label: t("palette.syncBuiltinSkills"),
          icon: "sliders",
          searchText: t("palette.syncBuiltinSkillsSearch"),
          run: () => {
            api.ui.getState().set((s) => ({
              filter: { ...s.filter, "library:sec": "skills", "library:openNativeSync": "builtins" },
            }));
            api.go("library");
          },
        },
      );
    }
    if (api.platform.remoteHosts) {
      common.push({
        group: "palette.groupCommands",
        label: t("host.addRemote"),
        icon: api.platform.device?.scanQrCode ? "camera" : "server",
        searchText: t("palette.addRemoteHostSearch"),
        run: () => void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api)),
      });
    }
    const isRemoteOnly = isRemoteOnlyPlatform(api.platform);
    if (ws && (!api.host.directory || api.host.directory.sourceForWorkspace(ws)?.local)) {
      common.push({
        id: "video-studio",
        group: "palette.groupCommands",
        label: t("studio.title"),
        icon: "film",
        searchText: t("studio.keywords"),
        run: () => void openVideoStudio(api, ws, activeAgent?.workspaceId === ws ? activeAgent.id : null),
      });
    }
    const themeItems: PaletteItem[] = [
      ...PALETTES.map((pal) => ({
        group: "palette.groupAppearance" as const,
        label: t("palette.switchTheme", { name: t(`appearance.palette.${pal}`) }),
        sub: `${t("appearance.theme")} · ${pal}`,
        icon: "palette" as const,
        run: () =>
          transitionThemePrefs(api.ui, resolveThemeSelection(api.ui.getState().prefs, appearance).selectPalette(pal)),
      })),
      ...TYPOGRAPHY_PRESETS.map((preset) => ({
        group: "palette.groupAppearance" as const,
        label: t("palette.typoPreset", { name: t(`set.typo.preset.${preset.id}` as MessageKey) }),
        sub: `${t("set.typography")} · ${t(`set.typo.preset.${preset.id}Desc` as MessageKey)}`,
        icon: "type" as const,
        searchText: `${t("palette.typoPresetSearch")} ${preset.id}`,
        run: () => api.ui.getState().set((s) => ({ prefs: applyTypographyPresetToPrefs(s.prefs, preset.id) })),
      })),
      {
        group: "palette.groupAppearance",
        label: t("palette.toggleLigatures"),
        sub: t("set.typo.ligaturesSub"),
        icon: "code",
        searchText: t("palette.toggleLigaturesSearch"),
        run: () =>
          api.ui.getState().set((s) => ({
            prefs: {
              ...s.prefs,
              typography: { ...s.prefs.typography, codeLigatures: !s.prefs.typography.codeLigatures },
            },
          })),
      },
    ];
    const hasSystemPermissions = Boolean(api.platform.systemPermissions);
    const settingPages = visibleSettingPages(virtualKbd, {
      remoteOnly: isRemoteOnly,
      hasSystemPermissions,
    }).map<PaletteItem>((pDef) => ({
      group: "palette.groupSettings",
      label: `${t("set.title")} › ${t(pDef.label)}`,
      sub: t(pDef.rootSub),
      ...(pDef.keywords?.length ? { searchText: pDef.keywords.join(" ") } : {}),
      icon: pDef.icon,
      run: () => api.openSettings(pDef.id),
    }));
    const settingRows: PaletteItem[] = hasQuery
      ? SETTING_ITEMS.filter(
          (item) =>
            !(virtualKbd && item.hideOnVirtualKb) &&
            (!item.platforms || item.platforms.includes(api.platform.kind)) &&
            !(isRemoteOnly && item.hideOnRemoteOnly) &&
            (!item.requiresSystemPermissions || hasSystemPermissions) &&
            !(mobile && item.desktopOnly),
        ).map((item) => {
          const pDef = SETTING_PAGE_BY_ID[item.page];
          return {
            group: "palette.groupSettings",
            label: t(item.label),
            sub: `${t("set.title")} › ${t(pDef.label)}`,
            ...(item.keywords?.length ? { searchText: item.keywords.join(" ") } : {}),
            icon: pDef.icon,
            run: () => api.openSettings(item.page, item.anchor ?? item.label),
          };
        })
      : [];
    const merged = [
      ...destCommands,
      ...common,
      ...go,
      ...agentItems,
      ...settingPages,
      ...settingRows,
      ...themeItems,
      ...fileItems,
    ];
    if (!mobile) return merged;
    return merged.filter(
      (item) => !desktopOnlyLabels.has(item.label) && !(item.icon && DESKTOP_ONLY_ICONS.has(item.icon)),
    );
  }, [
    mode,
    windowList,
    fileItems,
    agents,
    workspaces,
    api,
    t,
    activeLocale,
    appearance,
    ws,
    destCommands,
    shortcuts,
    railVisible,
    mobile,
    desktopOnlyLabels,
    virtualKbd,
    hasQuery,
    palettePaneId,
    cloudAcct,
    activeAgent,
    activeAgentWs,
    assignments,
  ]);

  const historyItems = useMemo<PaletteEntry[]>(() => {
    if (!hasHistorySearch || needle.length < 2) return [];
    if (historyState.query !== trimmedQ || historyState.hits.length === 0) return [];
    const activeHits = historyState.hits;
    const rows: PaletteEntry[] = activeHits.map((hit) => {
      const { session } = hit;
      const topSnippet = hit.snippets[0];
      const badge = session.archived
        ? t("history.badge.archived")
        : session.cachedOffline
          ? t("history.cachedOffline")
          : undefined;
      const sub = session.workspaceName ?? session.projectName ?? "";
      const snippet = topSnippet?.text ?? session.preview ?? undefined;
      return {
        group: "palette.groupHistory",
        label: session.title,
        ...(sub ? { sub } : {}),
        ...(badge ? { badge } : {}),
        ...(snippet ? { snippet } : {}),
        mark: <ExecMark executor={session.executor} />,
        run: () => {
          if (session.agentId) {
            requestConversationJump({
              agentId: session.agentId,
              turnIndex: topSnippet?.turnIndex ?? null,
              itemId: topSnippet?.itemId ?? null,
              query: trimmedQ,
            });
            api.openTab(agentKey(session.agentId), { dest: "workbench" });
          } else {
            useHistoryUi.getState().selectPreview(session, {
              turnIndex: topSnippet?.turnIndex ?? null,
              itemId: topSnippet?.itemId ?? null,
              query: trimmedQ,
            });
            api.go("history");
          }
        },
      };
    });
    rows.push({
      group: "palette.groupHistory",
      label: t("palette.searchAllHistory", { q: trimmedQ }),
      icon: "history",
      run: () => {
        requestHistoryFocus({ query: trimmedQ, focusInput: false });
        api.go("history");
      },
    });
    return rows;
  }, [api, hasHistorySearch, historyState.hits, historyState.query, needle.length, t, trimmedQ]);

  const directIdentifierEntry = useMemo<PaletteEntry | null>(() => {
    if (mode !== "command" || trimmedQ.length < 3 || /\s/.test(trimmedQ)) return null;
    const direct =
      resolveInlineRamulusIdentifier(trimmedQ, entityIndex) ??
      (() => {
        const parsedSess = parseSessionIdentifier(trimmedQ, {
          knownExecutors: entityIndex.knownExecutors,
          allowBareAgentId: false,
          allowUnknownExecutorPrefix: true,
        });
        return parsedSess ? resolveRamulusUriTarget({ kind: "session", session: parsedSess }, entityIndex) : null;
      })();
    if (!direct) return null;
    return {
      group: "palette.groupGo",
      label: direct.label,
      sub: direct.uri,
      ...(direct.badge ? { badge: direct.badge } : {}),
      ...(direct.executor ? { mark: <ExecMark executor={direct.executor} /> } : { icon: "link" as const }),
      run: () => {
        openRamulusUri(api, direct.target, { activeWorkspaceId: ws, beside: false });
      },
    };
  }, [api, entityIndex, mode, trimmedQ, ws]);

  const localShown: PaletteEntry[] = items
    .filter((x) => !needle || `${x.label} ${x.sub ?? ""} ${x.searchText ?? ""}`.toLowerCase().includes(needle))
    .slice(0, historyItems.length > 0 ? Math.max(20, 60 - historyItems.length) : 60);
  const shown: PaletteEntry[] = [
    ...(directIdentifierEntry ? [directIdentifierEntry] : []),
    ...localShown,
    ...historyItems,
  ];
  const cur = Math.max(0, Math.min(sel, shown.length - 1));
  const activeItem = shown[cur];
  useEffect(() => {
    const fn = activeItem?.prefetch;
    if (!fn) return;
    const timer = setTimeout(fn, HOVER_PREFETCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [activeItem]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-measure and scroll active option into view when selection or filtered list changes
  useLayoutEffect(() => {
    const region = list.current;
    const row = chosen.current;
    if (!region || !row) return;
    const frame = region.getBoundingClientRect();
    const bounds = row.getBoundingClientRect();
    const zoom = frame.height / region.offsetHeight || 1;
    if (bounds.bottom > frame.bottom) region.scrollTop += (bounds.bottom - frame.bottom) / zoom;
    else if (bounds.top < frame.top) region.scrollTop -= (frame.top - bounds.top) / zoom;
  }, [cur, shown[cur]?.label, shown.length]);
  const run = (i: number, beside = false) => {
    const x = shown[i];
    if (!x) return;
    triggerHaptic(api.platform, api.ui, "selection");
    close();
    x.run(beside);
  };
  let lastGroup = "";
  const seenRowKeys = new Map<string, number>();
  const content = (
    <div
      className={`veil pal centered${mobile ? " is-mobile" : ""}`}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className={`dlg${mobile ? " pal-mobile" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={mode === "content" ? t("shell.openContent") : t("palette.label")}
      >
        <div className="input-wrap pal-search-wrap">
          {showHistoryProgress && shown.length > 0 ? (
            <span className="spin" role="status" aria-label={t("palette.searchingHistory")} />
          ) : (
            <Icon name="search" cls="sm" />
          )}
          <input
            ref={input}
            value={q}
            placeholder={
              mode === "content"
                ? t("palette.contentPlaceholder")
                : mode === "file"
                  ? t("palette.filePlaceholder")
                  : t("palette.placeholder")
            }
            aria-label={t("palette.search")}
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={shown.length ? `${listId}-${cur}` : undefined}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "ArrowDown") {
                setSel(Math.min(cur + 1, Math.max(0, shown.length - 1)));
                e.preventDefault();
              } else if (e.key === "ArrowUp") {
                setSel(Math.max(cur - 1, 0));
                e.preventDefault();
              } else if (e.key === "Enter") {
                e.preventDefault();
                run(cur, e.ctrlKey);
              }
            }}
          />
          {mobile || virtualKbd ? (
            <button type="button" className="btn xs ghost" onClick={close}>
              {t("common.cancel")}
            </button>
          ) : (
            <Kbd k="Esc" />
          )}
        </div>
        <div ref={list} id={listId} className="pal-list" role="listbox" aria-label={t("palette.label")}>
          {shown.length ? (
            shown.map((x, i) => {
              const head = x.group !== lastGroup;
              lastGroup = x.group;
              const baseKey = `${x.group}:${x.label}:${x.sub ?? ""}:${x.badge ?? ""}:${x.snippet ?? ""}`;
              const occ = (seenRowKeys.get(baseKey) ?? 0) + 1;
              seenRowKeys.set(baseKey, occ);
              return (
                <div key={`${baseKey}#${occ}`}>
                  {head ? (
                    <div className="mgroup">
                      {x.group === "palette.groupFiles" ? t("palette.groupFilesOf", { ws: wsName }) : t(x.group)}
                    </div>
                  ) : null}
                  <button
                    type="button"
                    id={`${listId}-${i}`}
                    data-cmd-id={x.id}
                    ref={i === cur ? chosen : undefined}
                    className="mi"
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === cur}
                    onMouseMove={() => setSel(i)}
                    onPointerDown={() => x.prefetch?.()}
                    onClick={(e) => run(i, e.altKey)}
                  >
                    {x.mark ?? (x.icon ? <Icon name={x.icon} cls="sm" /> : null)}
                    {x.snippet || x.badge ? (
                      <span
                        className="grow"
                        style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 2, textAlign: "left" }}
                      >
                        <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                          <span className="ell">{x.label}</span>
                          {x.sub ? (
                            <span className="dim ell" style={{ fontSize: 12, flexShrink: 1 }}>
                              {x.sub}
                            </span>
                          ) : null}
                          {x.badge ? (
                            <span
                              className="tag"
                              style={{ fontSize: 10.5, padding: "0 6px", lineHeight: "18px", flex: "none" }}
                            >
                              {x.badge}
                            </span>
                          ) : null}
                        </span>
                        {x.snippet ? (
                          <span className="dim ell" style={{ fontSize: 11.5, opacity: 0.82 }}>
                            {x.snippet}
                          </span>
                        ) : null}
                      </span>
                    ) : (
                      <span className="grow ell">
                        {x.label}
                        {x.sub ? (
                          <>
                            {" "}
                            <span className="dim" style={{ fontSize: 12 }}>
                              {x.sub}
                            </span>
                          </>
                        ) : null}
                      </span>
                    )}
                    {x.kbd && !virtualKbd ? <Kbd k={x.kbd} /> : null}
                  </button>
                </div>
              );
            })
          ) : (
            <div className="empty-note" style={{ padding: 18 }}>
              {error ? (
                <>
                  {t("palette.fileFailed", { message: error })}{" "}
                  <button type="button" className="link-btn" disabled={!live} onClick={retry}>
                    {t("common.retry")}
                  </button>
                </>
              ) : ws && files === null && (mode !== "command" || needle) ? (
                live ? (
                  <SurfacePending variant="inline" labelKey="palette.loadingFiles" />
                ) : (
                  t("conn.reconnecting")
                )
              ) : historyLoading ? (
                <SurfacePending variant="inline" labelKey="palette.searchingHistory" />
              ) : (
                <>
                  {t("palette.noMatch", { q })}
                  {hasHistorySearch && needle.length >= 2 && historyState.query === trimmedQ ? (
                    <>
                      {" · "}
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => {
                          close();
                          requestHistoryFocus({ query: trimmedQ, focusInput: false });
                          api.go("history");
                        }}
                      >
                        {t("palette.searchAllHistory", { q: trimmedQ })}
                      </button>
                    </>
                  ) : null}
                </>
              )}
            </div>
          )}
        </div>
        {mode === "content" && shown.length > 0 && ws && !files ? (
          <div className="empty-note" role="status">
            {error ? (
              <>
                {t("palette.fileFailed", { message: error })}{" "}
                <button type="button" className="link-btn" disabled={!live} onClick={retry}>
                  {t("common.retry")}
                </button>
              </>
            ) : live ? (
              <SurfacePending variant="inline" labelKey="palette.loadingFiles" />
            ) : (
              t("conn.reconnecting")
            )}
          </div>
        ) : null}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(content, document.body) : content;
}
