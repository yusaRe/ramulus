// Cross-Worktree virtualized Diff viewer (`wtdiff:<baseWs>|<targetWs>[:<path>]`):
// compares two sibling Git Worktrees via `GET /api/worktrees/diff` in three-dot or two-dot mode,
// sharing VirtualizedDiff for constant-DOM scrolling, syntax highlighting, collapsible hunks,
// in-diff search, and click-to-open-at-line in either the base or target Worktree.

import { fileRevealItems } from "../model/file-reveal.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./orchestration-cards.css";
import type { WorktreeConflictReport, WorktreeDiffResult } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";
import { useUi } from "../state/ui-store.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { useReloadFeedback } from "../ui/ReloadButton.tsx";
import {
  deleteWorktreeImmediately,
  deviceCapabilityReason,
  toggleWorkspaceArchive,
  writeClipboardText,
} from "./actions.tsx";
import { diffKey, wtDiffKey } from "./keys.ts";
import { findWorktreeFamily, openWorkspaceFile } from "./model/file-navigation.ts";
import {
  buildDiffHunkSelection,
  deliverSelectionToTarget,
  type FileSelectionPayload,
  formatSelectionCopyRef,
  LARGE_SELECTION_INLINE_CHARS,
  MAX_STORED_SNIPPET_CHARS,
  resolveHandoffTargets,
} from "./model/selection-handoff.ts";
import { useWorktreePrStatus } from "./model/worktree-telemetry.ts";
import { FileNameCopyButton } from "./preview/Controls.tsx";
import {
  buildSelectionTargetMenuItems,
  type SelectionAnchorRect,
  SelectionHandoffBar,
} from "./preview/SelectionHandoffBar.tsx";
import "./changes.css";
import { type DiffHunk, parseUnifiedDiff } from "./preview/diff.ts";
import { type DiffLayout, VirtualizedDiff, type VirtualizedDiffHandle } from "./preview/VirtualizedDiff.tsx";
import {
  openWorktreeMergeDialog,
  openWorktreePushPrDialog,
  openWorktreeSyncDialog,
} from "./WorktreeDeliveryDialogs.tsx";

type CompareMode = "three-dot" | "two-dot";
const DISPLAY_LINES = 5000;

export function WorktreeDiffView({
  baseWs,
  targetWs,
  path: initialPath,
  paneId,
}: {
  baseWs: string;
  targetWs: string;
  path: string | null;
  paneId?: string | undefined;
}) {
  const host = useHostStore();
  const api = useShell();
  const hidden = useTabHidden();
  const tier = useFormTier();
  const t = useT();

  const workspaces = useHostTree((s) => s.workspaces);
  const baseWorkspace = workspaces.find((w) => w.id === baseWs);
  const targetWorkspace = workspaces.find((w) => w.id === targetWs);
  const baseConnection = useHostTree((s) => host.connectionForWorkspace?.(baseWs) ?? s.connection);
  const targetConnection = useHostTree((s) => host.connectionForWorkspace?.(targetWs) ?? s.connection);
  const live = baseConnection === "live" && targetConnection === "live";
  const unauthorized = baseConnection === "unauthorized" || targetConnection === "unauthorized";

  const [compareMode, setCompareMode] = useState<CompareMode>("three-dot");
  const [selectedPath, setSelectedPath] = useState<string | null>(initialPath);
  const defaultDiffLayout = useUi((s) => s.prefs.editor.diffLayout);
  const [layout, setLayout] = useState<DiffLayout>(() => defaultDiffLayout);
  const userToggledLayoutRef = useRef(false);
  const [narrowSplit, setNarrowSplit] = useState(false);
  const [wrap, setWrap] = useState(
    () => tier === "mobile" || (typeof window !== "undefined" && window.innerWidth < 640),
  );
  const userToggledWrapRef = useRef(false);
  const [activeHunk, setActiveHunk] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatches, setSearchMatches] = useState<number[]>([]);
  const [searchIdx, setSearchIdx] = useState(0);
  const [conflictCheck, setConflictCheck] = useState<WorktreeConflictReport | null>(null);
  const [checkingConflicts, setCheckingConflicts] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const diffRef = useRef<VirtualizedDiffHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const family = useMemo(
    () => (targetWorkspace ? findWorktreeFamily(targetWorkspace, workspaces) : []),
    [targetWorkspace, workspaces],
  );
  const prStatus = useWorktreePrStatus(targetWorkspace, {
    enabled: !hidden && Boolean(targetWorkspace?.git),
    backgroundPoll: true,
  });

  const [prevDiffTarget, setPrevDiffTarget] = useState({ baseWs, targetWs, initialPath });
  if (
    prevDiffTarget.baseWs !== baseWs ||
    prevDiffTarget.targetWs !== targetWs ||
    prevDiffTarget.initialPath !== initialPath
  ) {
    setPrevDiffTarget({ baseWs, targetWs, initialPath });
    setSelectedPath(initialPath);
    setConflictCheck(null);
  }

  useEffect(() => {
    if (!userToggledLayoutRef.current) setLayout(defaultDiffLayout);
  }, [defaultDiffLayout]);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let pendingWidth: number | null = null;
    const sync = (width: number) => {
      if (width <= 0) return;
      // 24px hysteresis deadband around 660px prevents divider-drag mode oscillation.
      setNarrowSplit((prev) => (prev ? width < 672 : width < 648));
      if (width < 640 && !userToggledWrapRef.current) setWrap(true);
    };
    if (el.clientWidth > 0) {
      setNarrowSplit(el.clientWidth < 660);
      if (el.clientWidth < 640 && !userToggledWrapRef.current) setWrap(true);
    }
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      if (isShellResizing()) {
        pendingWidth = w;
        return;
      }
      sync(w);
    });
    const stopShellResize = subscribeShellResizing((resizing) => {
      if (!resizing && pendingWidth !== null) {
        const w = pendingWidth;
        pendingWidth = null;
        sync(w);
      }
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      stopShellResize();
    };
  }, []);

  const canRead = !unauthorized && Boolean(host.client.worktreeDiff && baseWs && targetWs);
  const canFetch = canRead && live && !hidden;
  const tags = useMemo(() => ["changes", `changes:${baseWs}`, `changes:${targetWs}`], [baseWs, targetWs]);

  const worktreeDiff = host.client.worktreeDiff;

  // 1. Overview stat query (piggybacks the first file's patch so initial open takes 1 RTT instead of 2).
  const overview = useHostResource<WorktreeDiffResult>(
    host,
    canRead && initialPath === null ? `wtdiff-stat:${baseWs}:${targetWs}:${compareMode}` : null,
    async (signal) => {
      if (!worktreeDiff) return Promise.reject(new Error("worktreeDiff unavailable"));
      const res = await worktreeDiff.call(host.client, baseWs, targetWs, {
        mode: compareMode,
        stat: true,
        includeFirstPatch: true,
        signal,
      });
      if (res.firstPatchPath && res.patch !== null) {
        host.resources?.prime(`wtdiff:${baseWs}:${targetWs}:${compareMode}:${res.firstPatchPath}`, res, {
          staleTimeMs: 5_000,
          tags,
        });
      }
      return res;
    },
    { staleTimeMs: 5_000, tags, enabled: canFetch && initialPath === null, keepPreviousData: true },
  );

  const fileList = overview.data?.files ?? [];
  const effectivePath = initialPath ?? selectedPath ?? fileList[0]?.path ?? null;

  // 2. Active file patch query.
  const patchResource = useHostResource<WorktreeDiffResult>(
    host,
    canRead && effectivePath ? `wtdiff:${baseWs}:${targetWs}:${compareMode}:${effectivePath}` : null,
    (signal) => {
      if (!worktreeDiff) return Promise.reject(new Error("worktreeDiff unavailable"));
      return worktreeDiff.call(host.client, baseWs, targetWs, {
        mode: compareMode,
        ...(effectivePath ? { path: effectivePath } : {}),
        signal,
      });
    },
    { staleTimeMs: 5_000, tags, enabled: canFetch && Boolean(effectivePath), keepPreviousData: true },
  );

  const prefetchWorktreeFile = useCallback(
    (filePath: string) => {
      if (!canFetch || !worktreeDiff || !filePath || !host.resources) return;
      const key = `wtdiff:${baseWs}:${targetWs}:${compareMode}:${filePath}`;
      const cached = host.resources.peek<WorktreeDiffResult>(key);
      if (cached && !cached.stale) return;
      void host.resources
        .read<WorktreeDiffResult>(
          key,
          (signal) => worktreeDiff.call(host.client, baseWs, targetWs, { mode: compareMode, path: filePath, signal }),
          { staleTimeMs: 5_000, tags },
        )
        .catch(() => {});
    },
    [baseWs, canFetch, compareMode, host.client, host.resources, tags, targetWs, worktreeDiff],
  );

  const activeData = patchResource.data ?? overview.data;
  const activeError = patchResource.error ?? overview.error;
  const parsed = useMemo(
    () => (patchResource.data?.patch ? parseUnifiedDiff(patchResource.data.patch, DISPLAY_LINES) : null),
    [patchResource.data?.patch],
  );

  const baseLabel = activeData?.baseBranch ?? baseWorkspace?.branch ?? baseWorkspace?.name ?? baseWs;
  const targetLabel = activeData?.targetBranch ?? targetWorkspace?.branch ?? targetWorkspace?.name ?? targetWs;
  const effectiveLayout: DiffLayout = narrowSplit ? "unified" : layout;
  const targetDirtyCount = activeData?.targetDirtyFiles.length ?? 0;

  const canSendToAgent = Boolean(effectivePath && targetWorkspace && !targetWorkspace.archived);
  const [diffSelection, setDiffSelection] = useState<{
    payload: FileSelectionPayload;
    rect: SelectionAnchorRect | null;
  } | null>(null);

  const syncDiffSelection = useCallback(() => {
    if (!canSendToAgent || !effectivePath) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const container = scrollRef.current;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    if (!container.contains(sel.anchorNode) || !container.contains(sel.focusNode)) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const text = sel.toString().replace(/\r\n?/g, "\n").trim();
    if (text.length < 2) {
      setDiffSelection((prev) => (prev === null ? prev : null));
      return;
    }
    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const lineOfNode = (node: Node | null): number | null => {
      const el = node instanceof Element ? node : node?.parentElement;
      const rowEl = el?.closest<HTMLElement>("[data-new-line], [data-old-line]");
      if (!rowEl) return null;
      const raw = rowEl.getAttribute("data-new-line") ?? rowEl.getAttribute("data-old-line");
      const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const l1 = lineOfNode(range.startContainer);
    const l2 = lineOfNode(range.endContainer);
    const fromLine = l1 != null && l2 != null ? Math.min(l1, l2) : (l1 ?? l2 ?? undefined);
    const toLine = l1 != null && l2 != null ? Math.max(l1, l2) : (l1 ?? l2 ?? undefined);
    const fileName = effectivePath.split("/").at(-1) ?? effectivePath;
    const charCount = text.length;
    setDiffSelection({
      payload: {
        sourceWorkspaceId: targetWs,
        path: effectivePath,
        name: fileName,
        ...(fromLine != null ? { fromLine } : {}),
        ...(toLine != null ? { toLine } : {}),
        text: text.slice(0, MAX_STORED_SNIPPET_CHARS),
        charCount,
        lang: "diff",
        referenceOnly: charCount > LARGE_SELECTION_INLINE_CHARS,
        sourceBranch: targetWorkspace?.branch ?? null,
        origin: "diff",
      },
      rect:
        rect.width > 0 || rect.height > 0
          ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
          : null,
    });
  }, [canSendToAgent, effectivePath, targetWorkspace?.branch, targetWs]);

  useEffect(() => {
    if (!canSendToAgent || typeof document === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (rootRef.current?.querySelector(".sel-ask-card")) return;
        const container = scrollRef.current;
        const sel = window.getSelection();
        if (!container || !sel || sel.isCollapsed) {
          setDiffSelection((prev) => (prev === null ? prev : null));
          return;
        }
        if (container.contains(sel.anchorNode) && container.contains(sel.focusNode)) {
          syncDiffSelection();
        }
      }, 90);
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", onSelectionChange);
      if (timer) clearTimeout(timer);
    };
  }, [canSendToAgent, syncDiffSelection]);

  useEffect(() => {
    if (!diffSelection) return;
    const onDown = (ev: PointerEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest(".sel-handoff-float, .sel-handoff-dock, .pop, .menu")) return;
      if (!scrollRef.current?.contains(target)) setDiffSelection(null);
    };
    window.addEventListener("pointerdown", onDown);
    return () => window.removeEventListener("pointerdown", onDown);
  }, [diffSelection]);

  const openBaseAtLine = useCallback(
    (line?: number) => {
      if (!effectivePath) return;
      openWorkspaceFile(api, { workspaceId: baseWs, path: effectivePath, line, paneId });
    },
    [api, baseWs, effectivePath, paneId],
  );

  const openTargetAtLine = useCallback(
    (line?: number) => {
      if (!effectivePath) return;
      openWorkspaceFile(api, { workspaceId: targetWs, path: effectivePath, line, paneId });
    },
    [api, effectivePath, paneId, targetWs],
  );

  const swapDirection = () => {
    api.replaceKey(
      wtDiffKey(baseWs, targetWs, initialPath ?? undefined),
      wtDiffKey(targetWs, baseWs, initialPath ?? undefined),
    );
  };

  const openPairPicker = (which: "base" | "target", el: HTMLElement) => {
    if (family.length < 2) return;
    const currentId = which === "base" ? baseWs : targetWs;
    const otherId = which === "base" ? targetWs : baseWs;
    const items: MenuItem[] = family
      .filter((sib) => sib.id !== otherId)
      .map((sib) => ({
        label: sib.branch ? `${sib.name} (${sib.branch})` : sib.name,
        checked: sib.id === currentId,
        run: () => {
          const nextBase = which === "base" ? sib.id : baseWs;
          const nextTarget = which === "target" ? sib.id : targetWs;
          api.replaceKey(wtDiffKey(baseWs, targetWs, initialPath ?? undefined), wtDiffKey(nextBase, nextTarget));
        },
      }));
    api.overlays.menu(el, items, { align: "start" });
  };

  const runConflictCheck = async () => {
    if (!host.client.worktreeCheckConflicts || checkingConflicts) return;
    setCheckingConflicts(true);
    try {
      const report = await host.client.worktreeCheckConflicts(targetWs, baseWs);
      setConflictCheck(report);
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setCheckingConflicts(false);
    }
  };

  const widenToAllFiles = () => {
    api.replaceKey(wtDiffKey(baseWs, targetWs, initialPath ?? undefined), wtDiffKey(baseWs, targetWs));
  };

  const jumpHunk = (dir: -1 | 1) => {
    const total = parsed?.hunks.length ?? 0;
    if (!total) return;
    const next = (activeHunk + dir + total) % total;
    setActiveHunk(next);
    diffRef.current?.scrollToHunk(next);
  };

  const handleMatchesChange = useCallback((indices: number[]) => {
    setSearchMatches(indices);
    setSearchIdx(0);
    if (indices[0] !== undefined) diffRef.current?.scrollToRow(indices[0]);
  }, []);

  const stepSearch = (dir: -1 | 1) => {
    if (!searchMatches.length) return;
    const next = (searchIdx + dir + searchMatches.length) % searchMatches.length;
    setSearchIdx(next);
    const target = searchMatches[next];
    if (target !== undefined) diffRef.current?.scrollToRow(target);
  };

  const activeName = effectivePath?.split("/").at(-1) ?? "";
  const activeDir = effectivePath ? effectivePath.slice(0, -activeName.length) : "";
  const reloadFeedback = useReloadFeedback(wtDiffKey(baseWs, targetWs, effectivePath ?? undefined), {
    onDone: () =>
      api.overlays.toast(activeName ? t("file.reloadedToast", { name: activeName }) : t("file.reloaded"), {
        kind: "ok",
        ms: 1600,
      }),
  });

  const reload = () => {
    if (!live) return;
    triggerHaptic(api.platform, api.ui, "light");
    void reloadFeedback.run(async () => {
      const tasks: Promise<boolean>[] = [];
      if (initialPath === null) tasks.push(overview.refresh(true));
      if (effectivePath) tasks.push(patchResource.refresh(true));
      if (tasks.length === 0) return false;
      const results = await Promise.all(tasks);
      return results.every(Boolean);
    });
  };

  const openDeliveryMenu = (anchor: HTMLElement) => {
    const items: MenuItem[] = [];
    if (initialPath) {
      items.push({
        label: t("wt.diffAllFiles"),
        icon: "list",
        run: widenToAllFiles,
      });
    }
    items.push(
      {
        label: t("wt.diffModeThreeDot"),
        checked: compareMode === "three-dot",
        run: () => setCompareMode("three-dot"),
      },
      {
        label: t("wt.diffModeTwoDot"),
        checked: compareMode === "two-dot",
        run: () => setCompareMode("two-dot"),
      },
    );
    if (parsed && parsed.hunks.length > 0) {
      items.push(
        { sep: true },
        {
          label: t("preview.find"),
          icon: "search",
          kbd: "⌘F",
          run: () => {
            setSearchOpen(true);
            requestAnimationFrame(() => {
              searchInputRef.current?.focus();
              searchInputRef.current?.select();
            });
          },
        },
        {
          label: t("preview.wrap"),
          checked: wrap,
          run: () => {
            userToggledWrapRef.current = true;
            setWrap((v) => !v);
          },
        },
      );
      if (parsed.hunks.length > 1) {
        items.push(
          {
            label: `${t("diff.prevHunk")} (${Math.min(activeHunk + 1, parsed.hunks.length)}/${parsed.hunks.length})`,
            icon: "arrowUp",
            run: () => jumpHunk(-1),
          },
          {
            label: t("diff.nextHunk"),
            icon: "arrowDown",
            run: () => jumpHunk(1),
          },
        );
      }
    }
    if (targetWorkspace && !targetWorkspace.archived && !targetWorkspace.unavailable) {
      items.push(
        { sep: true },
        {
          label: t("wt.delivery.sync"),
          icon: "reload",
          disabled: !live,
          run: () => openWorktreeSyncDialog(api, targetWorkspace, reload),
        },
      );
      if (host.client.worktreeCheckConflicts) {
        items.push({
          label: t("wt.checkConflicts"),
          icon: "checks",
          disabled: !live || checkingConflicts,
          run: () => void runConflictCheck(),
        });
      }
      items.push({
        label:
          prStatus.data?.pr?.state === "OPEN"
            ? t("wt.pr.openPr", { n: prStatus.data.pr.number })
            : t("wt.delivery.pushPr"),
        icon: prStatus.data?.pr?.state === "OPEN" ? "link" : "arrowUp",
        disabled: !live,
        run: () => openWorktreePushPrDialog(api, targetWorkspace, () => void prStatus.forceRefresh()),
      });
    }
    items.push({ sep: true });
    if (effectivePath) {
      items.push(
        { label: t("wt.openTargetFile", { branch: targetLabel }), icon: "file", run: () => openTargetAtLine() },
        ...(fileList.find((file) => file.path === effectivePath)?.status === "D"
          ? []
          : fileRevealItems(api, targetWs, effectivePath)),
        { label: t("wt.openBaseFile", { branch: baseLabel }), icon: "file", run: () => openBaseAtLine() },
      );
    }
    items.push({
      label: t("file.reload"),
      icon: "reload",
      disabled: !live,
      run: reload,
    });
    if (targetWorkspace && targetWorkspace.worktree && !targetWorkspace.primary) {
      const targetSource = api.host.directory?.sourceForWorkspace(targetWorkspace.id);
      const disabled = !live || deviceCapabilityReason(t, targetSource, "operate");
      items.push({ sep: true });
      if (
        prStatus.data?.pr?.state === "MERGED" &&
        !targetWorkspace.archived &&
        !targetWorkspace.unavailable &&
        !targetWorkspace.role
      ) {
        items.push({
          label: t("ws.archive"),
          sub: t("ws.archiveSub"),
          icon: "archive",
          disabled,
          run: () => void toggleWorkspaceArchive(api, targetWorkspace),
        });
      }
      items.push({
        label: t("wt.remove.action"),
        icon: "trash",
        danger: true,
        disabled,
        run: () => void deleteWorktreeImmediately(api, targetWorkspace),
      });
    }
    if (items.length > 0) api.overlays.menu(anchor, items, { align: "end" });
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: handles ⌘F in-diff search
    <div
      ref={rootRef}
      className="file-preview diff-view wtdiff-view"
      tabIndex={-1}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f" && parsed?.hunks.length) {
          e.preventDefault();
          e.stopPropagation();
          setSearchOpen(true);
          requestAnimationFrame(() => {
            searchInputRef.current?.focus();
            searchInputRef.current?.select();
          });
        }
      }}
    >
      {overview.refreshing || patchResource.refreshing ? <div className="swr-bar" aria-hidden="true" /> : null}
      <div className="fv-head wtdiff-head">
        <div className="wtdiff-pair-group">
          <button
            type="button"
            className="fv-wt-pill is-cross"
            aria-label={t("wt.delivery.selectBase")}
            data-tip={t("wt.delivery.selectBase")}
            onClick={(e) => (family.length > 1 ? openPairPicker("base", e.currentTarget) : swapDirection())}
          >
            <Icon name="branch" cls="xs" />
            <span className="fv-wt-lbl">{baseLabel}</span>
            {family.length > 1 ? <Icon name="down" cls="xs" /> : null}
          </button>
          <button
            type="button"
            className="ibtn xs"
            data-tip={`${baseLabel} ↔ ${targetLabel}`}
            aria-label={`${baseLabel} ↔ ${targetLabel}`}
            onClick={swapDirection}
          >
            <span className="wtdiff-arrow" aria-hidden="true">
              ↔
            </span>
          </button>
          <button
            type="button"
            className="fv-wt-pill is-cross"
            aria-label={t("wt.delivery.selectTarget")}
            data-tip={t("wt.delivery.selectTarget")}
            onClick={(e) => (family.length > 1 ? openPairPicker("target", e.currentTarget) : swapDirection())}
          >
            <span className="fv-wt-lbl">{targetLabel}</span>
            {family.length > 1 ? <Icon name="down" cls="xs" /> : null}
          </button>
        </div>

        {effectivePath ? (
          <span className="fv-path" title={effectivePath}>
            <span className="fv-icon" aria-hidden="true">
              <FileIcon name={activeName} />
            </span>
            {activeDir ? <span className="fv-dir">{activeDir}</span> : null}
            <FileNameCopyButton name={activeName} resetKey={wtDiffKey(baseWs, targetWs, effectivePath)} />
          </span>
        ) : (
          <span className="fv-path">
            <b>{t("wt.diffFilesCount", { n: fileList.length })}</b>
          </span>
        )}

        {parsed && (parsed.additions > 0 || parsed.deletions > 0) ? (
          <span className="diff-stat-pill">
            <span className="diffn num">
              {parsed.additions > 0 ? <span className="p">+{parsed.additions}</span> : null}
              {parsed.deletions > 0 ? <span className="m">−{parsed.deletions}</span> : null}
            </span>
          </span>
        ) : null}

        <div className="wtdiff-head-acts">
          {parsed && !narrowSplit ? (
            <fieldset className="seg diff-mode-seg" aria-label={t("diff.layout")}>
              <button
                type="button"
                aria-pressed={layout === "unified"}
                onClick={() => {
                  userToggledLayoutRef.current = true;
                  setLayout("unified");
                }}
              >
                {t("diff.unified")}
              </button>
              <button
                type="button"
                aria-pressed={layout === "split"}
                onClick={() => {
                  userToggledLayoutRef.current = true;
                  setLayout("split");
                }}
              >
                {t("diff.split")}
              </button>
            </fieldset>
          ) : null}
          {targetWorkspace && !targetWorkspace.archived && !targetWorkspace.unavailable && targetWorkspace.worktree ? (
            <button
              type="button"
              className="btn xs primary"
              disabled={!live}
              onClick={() => openWorktreeMergeDialog(api, targetWorkspace, reload)}
            >
              <Icon name="commit" cls="xs" />
              <span>{t("wt.delivery.merge")}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn"
            aria-label={t("common.more")}
            aria-haspopup="menu"
            data-tip={t("common.more")}
            onClick={(e) => openDeliveryMenu(e.currentTarget)}
          >
            <Icon name="more" cls="sm" />
          </button>
        </div>
      </div>

      {conflictCheck ? (
        <div className={`wtdiff-conflict-bar${conflictCheck.clean ? " is-clean" : " is-err"}`} role="status">
          <Icon name={conflictCheck.clean ? "check" : "info"} cls="xs" />
          <span className="wtdiff-conflict-copy">
            {conflictCheck.clean
              ? t("wt.delivery.conflictCleanBanner", { base: baseLabel })
              : t("wt.delivery.conflictBanner", { n: conflictCheck.conflictedFiles.length, base: baseLabel })}
          </span>
          {!conflictCheck.clean && conflictCheck.conflictedFiles.length > 0 ? (
            <div className="orch-artifacts">
              {conflictCheck.conflictedFiles.map((file) => (
                <button
                  key={file}
                  type="button"
                  className="orch-artifact-pill is-err"
                  onClick={() =>
                    api.openTab(diffKey(targetWs, "unstaged", file), {
                      dest: api.ui.getState().dest === "companion" ? "companion" : "workbench",
                      beside: true,
                    })
                  }
                >
                  <Icon name="commit" cls="xs" />
                  <span className="mono">{file}</span>
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            className="ibtn xs"
            aria-label={t("common.close")}
            onClick={() => setConflictCheck(null)}
          >
            <Icon name="x" cls="xs" />
          </button>
        </div>
      ) : null}

      {searchOpen && parsed && parsed.hunks.length > 0 ? (
        <div className="preview-subbar">
          <label className="preview-search-box">
            <Icon name="search" cls="sm" />
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder={t("diff.searchPlaceholder")}
              aria-label={t("preview.find")}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape") {
                  setSearchOpen(false);
                  setSearchQuery("");
                }
              }}
            />
          </label>
          <span className="preview-meta num">
            {searchQuery.trim()
              ? searchMatches.length > 0
                ? t("diff.matchCount", { current: searchIdx + 1, total: searchMatches.length })
                : t("right.noMatch")
              : ""}
          </span>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findPrevious")}
            onClick={() => stepSearch(-1)}
          >
            <Icon name="chev" cls="sm preview-prev" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            disabled={!searchMatches.length}
            aria-label={t("preview.findNext")}
            onClick={() => stepSearch(1)}
          >
            <Icon name="chev" cls="sm" />
          </button>
          <button
            type="button"
            className="ibtn sm"
            aria-label={t("common.close")}
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery("");
            }}
          >
            <Icon name="x" cls="sm" />
          </button>
        </div>
      ) : null}

      {targetDirtyCount > 0 ? (
        <div className="preview-notice" role="status">
          {t("wt.diffDirtyNote", { branch: targetLabel, n: targetDirtyCount })}
        </div>
      ) : null}

      {!live ? (
        <div className="preview-notice" role="status">
          {t("changes.offline")}
        </div>
      ) : null}

      {initialPath === null && fileList.length > 1 ? (
        <div className="wtdiff-files" role="listbox" aria-label={t("wt.diffFilesCount", { n: fileList.length })}>
          {fileList.map((f) => {
            const active = f.path === effectivePath;
            return (
              <button
                key={f.path}
                type="button"
                role="option"
                aria-selected={active}
                className={`wtdiff-file-chip${active ? " is-active" : ""}`}
                title={f.path}
                onPointerEnter={() => prefetchWorktreeFile(f.path)}
                onFocus={() => prefetchWorktreeFile(f.path)}
                onClick={() => {
                  setSelectedPath(f.path);
                  setActiveHunk(0);
                }}
              >
                <span className="fv-icon" aria-hidden="true">
                  <FileIcon name={f.path.split("/").at(-1) ?? f.path} />
                </span>
                <span className="mono ell">{f.path}</span>
                <span className="diffn num">
                  {f.additions ? <span className="p">+{f.additions}</span> : null}
                  {f.deletions ? <span className="m">−{f.deletions}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* biome-ignore lint/a11y/noStaticElementInteractions: captures diff line selection for Agent handoff */}
      <div ref={scrollRef} className="change-diff" data-wrap={wrap ? "true" : undefined} onMouseUp={syncDiffSelection}>
        {activeError ? (
          <EmptyState
            surface="stage"
            scene="error"
            tone="error"
            title={t("file.error")}
            body={activeError}
            actions={
              <button type="button" className="btn sm" onClick={reload}>
                {t("common.retry")}
              </button>
            }
          />
        ) : parsed && parsed.hunks.length > 0 ? (
          <VirtualizedDiff
            ref={diffRef}
            parsed={parsed}
            path={effectivePath ?? ""}
            layout={effectiveLayout}
            wrap={wrap}
            scrollRef={scrollRef}
            searchQuery={searchOpen ? searchQuery : ""}
            activeMatchIndex={searchIdx}
            onSearchMatchesChange={handleMatchesChange}
            onActiveHunkChange={setActiveHunk}
            onOpenLine={openTargetAtLine}
            onOpenBaseLine={openBaseAtLine}
            onSendHunk={
              effectivePath && targetWorkspace && !targetWorkspace.archived
                ? (hunk: DiffHunk, anchor: HTMLElement) => {
                    const resolved = resolveHandoffTargets(api, targetWs, paneId);
                    if (!resolved.defaultTarget) return;
                    const payload = buildDiffHunkSelection({
                      sourceWorkspaceId: targetWs,
                      path: effectivePath,
                      hunk,
                      sourceBranch: targetWorkspace.branch ?? null,
                    });
                    const copyRef = formatSelectionCopyRef(payload);
                    const items = buildSelectionTargetMenuItems({
                      api,
                      selection: payload,
                      resolved,
                      paneId,
                      onSelectTarget: (target, extra) => {
                        deliverSelectionToTarget(api, payload, target, {
                          paneId,
                          stayInFile: extra?.stayInFile,
                          adjacentTabKey: resolved.adjacentTabKey,
                        });
                      },
                      onCopyRef: () => {
                        void writeClipboardText(copyRef).then((ok) => {
                          if (ok) api.overlays.toast(t("sel.refCopied", { ref: copyRef }), { kind: "ok", ms: 2000 });
                        });
                      },
                      includeAuxiliary: true,
                    });
                    if (items.length > 0) api.overlays.menu(anchor, items, { align: "end" });
                  }
                : undefined
            }
            baseLabel={baseLabel}
            targetLabel={targetLabel}
            truncatedLabel={t("changes.diffLimited", { n: DISPLAY_LINES })}
          />
        ) : patchResource.data || (overview.data && fileList.length === 0) ? (
          <EmptyState
            surface="stage"
            scene="changes-clean"
            tone="accepted"
            title={t("wt.diffEmpty", { base: baseLabel, target: targetLabel })}
          />
        ) : live ? (
          <SurfacePending variant="pane" labelKey="changes.loadingDiff" />
        ) : null}
      </div>

      {canSendToAgent ? (
        <SelectionHandoffBar
          selection={diffSelection?.payload ?? null}
          anchorRect={diffSelection?.rect ?? null}
          containerRef={rootRef}
          paneId={paneId}
          onDelivered={() => {
            setDiffSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
          onDismiss={() => {
            setDiffSelection(null);
            window.getSelection()?.removeAllRanges();
          }}
        />
      ) : null}
    </div>
  );
}
