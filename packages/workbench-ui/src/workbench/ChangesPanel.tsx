// Workbench right sidebar: unified Changes (single clean file tree with optional partial-commit selection,
// smart direct Commit dock) and inline Commits history (expandable recent commits with clickable file diffs).

import { fileCopyItems } from "../model/entity-copy.ts";
import { fileRevealItems } from "../model/file-reveal.ts";
import { LoadMoreButton } from "../ui/LoadMoreButton.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./changes.css";
import type {
  ChangedFile,
  Workspace,
  WorkspaceChanges,
  WorkspaceCommit,
  WorkspaceCommitDetail,
  WorkspaceCommitFile,
  WorkspaceCommits,
} from "@ramulus/core";
import {
  type CSSProperties,
  memo,
  type RefObject,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";
import { type T, useLocale, useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { useFormTier, useShell, useStageSplitCapability } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { TAB_DRAG_TYPE, treeKeyDown } from "../shell/TreeRow.tsx";
import { useTouchDragLongPress } from "../shell/touch-drag.ts";
import { useUi } from "../state/ui-store.ts";
import { Collapsible } from "../ui/Collapsible.tsx";
import { EmptyState } from "../ui/EmptyState.tsx";
import { hoverCard, useHoverCard } from "../ui/HoverCard.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { PullToRefresh } from "../ui/PullToRefresh.tsx";
import { ReloadButton, useReloadFeedback } from "../ui/ReloadButton.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { openAgentDraftWithContext, writeClipboardText } from "./actions.tsx";
import { ChangeFileHoverPeek, CommitHoverPeek } from "./HoverPeeks.tsx";
import { InspectorLoading } from "./InspectorLoading.tsx";
import { InspectorTreeRows } from "./InspectorTreeRows.tsx";
import { commitDiffKey, diffKey, diffTarget, fileKey } from "./keys.ts";
import {
  HOVER_PREFETCH_DELAY_MS,
  prefetchWorkspaceCommitDiff,
  prefetchWorkspaceDiff,
  preloadDiffViewForPath,
} from "./model/file-preload.ts";
import { notifyWorkspaceFilesChanged } from "./model/file-sessions.ts";
import { fileMentionToken } from "./model/mentions.ts";
import { fileTransferMenu, workspaceFileSource } from "./rich/FileActions.tsx";
import { useSidebarScroll } from "./use-sidebar-scroll.ts";

const panelTabs = ["changes", "commits"] as const;
type PanelTab = (typeof panelTabs)[number];

const noFiles: ChangedFile[] = [];
const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
const MAX_VISUAL_DEPTH = 6;
const VISUAL_GUIDE_LEVELS = [1, 2, 3, 4, 5, 6] as const;
const FOCUS_THROTTLE_MS = 1_500;
const POLL_ACTIVE_MS = 5_000;
const POLL_IDLE_MS = 15_000;
const COMMITS_PAGE_SIZE = 30;

function formatCommitTime(ts: number, t: T): string {
  const diff = Math.max(0, Date.now() - ts);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (diff < min) return t("time.relativeJustNow");
  if (diff < hour) return t("time.minsAgo", { n: Math.floor(diff / min) });
  if (diff < day) return t("time.hoursAgo", { n: Math.floor(diff / hour) });
  if (diff < 2 * day) return t("time.yesterday");
  return t("time.daysAgo", { n: Math.floor(diff / day) });
}

interface UnifiedChangeFile {
  path: string;
  /** Primary entry opened on click (prefers working-tree unstaged diff when present, else staged). */
  primary: ChangedFile;
  staged: ChangedFile | null;
  unstaged: ChangedFile | null;
  status: ChangedFile["status"];
  untracked: boolean;
  additions: number | null;
  deletions: number | null;
  stageState: "staged" | "partial" | "unstaged";
}

function unifyChanges(files: readonly ChangedFile[]): UnifiedChangeFile[] {
  const byPath = new Map<string, { staged: ChangedFile | null; unstaged: ChangedFile | null }>();
  for (const file of files) {
    let slot = byPath.get(file.path);
    if (!slot) {
      slot = { staged: null, unstaged: null };
      byPath.set(file.path, slot);
    }
    if (file.area === "staged") slot.staged = file;
    else slot.unstaged = file;
  }
  const unified: UnifiedChangeFile[] = [];
  for (const [path, { staged, unstaged }] of byPath) {
    const primary = unstaged ?? staged;
    if (!primary) continue;
    const hasAdd =
      (staged?.additions !== null && staged?.additions !== undefined) ||
      (unstaged?.additions !== null && unstaged?.additions !== undefined);
    const hasDel =
      (staged?.deletions !== null && staged?.deletions !== undefined) ||
      (unstaged?.deletions !== null && unstaged?.deletions !== undefined);
    const additions = hasAdd ? (staged?.additions ?? 0) + (unstaged?.additions ?? 0) : null;
    const deletions = hasDel ? (staged?.deletions ?? 0) + (unstaged?.deletions ?? 0) : null;
    const stageState = staged && unstaged ? "partial" : staged ? "staged" : "unstaged";
    unified.push({
      path,
      primary,
      staged,
      unstaged,
      status: primary.status,
      untracked: Boolean(unstaged?.untracked && !staged),
      additions,
      deletions,
      stageState,
    });
  }
  return unified;
}

function useOpenPrefix(prefix: string): Record<string, boolean> {
  const allOpen = useUi((s) => s.open);
  const cacheRef = useRef<{
    source: Record<string, boolean>;
    prefix: string;
    filtered: Record<string, boolean>;
  } | null>(null);
  return useMemo(() => {
    const cached = cacheRef.current;
    if (cached && cached.source === allOpen && cached.prefix === prefix) {
      return cached.filtered;
    }
    const next: Record<string, boolean> = {};
    let count = 0;
    for (const [k, v] of Object.entries(allOpen)) {
      if (k.startsWith(prefix)) {
        next[k] = v;
        count += 1;
      }
    }
    const prev = cached && cached.prefix === prefix ? cached.filtered : null;
    if (prev) {
      const prevKeys = Object.keys(prev);
      if (prevKeys.length === count && prevKeys.every((k) => prev[k] === next[k])) {
        cacheRef.current = { source: allOpen, prefix, filtered: prev };
        return prev;
      }
    }
    cacheRef.current = { source: allOpen, prefix, filtered: next };
    return next;
  }, [allOpen, prefix]);
}

type FlatChangeItem =
  | {
      kind: "directory";
      key: string;
      dirPath: string;
      name: string;
      depth: number;
      expanded: boolean;
      fileCount: number;
      filePaths: string[];
      allStaged: boolean;
    }
  | {
      kind: "file";
      key: string;
      name: string;
      dirPath: string;
      depth: number;
      file: UnifiedChangeFile;
    };

interface Folder {
  path: string;
  name: string;
  folders: Map<string, Folder>;
  files: UnifiedChangeFile[];
}

interface CompactFolderNode {
  kind: "directory";
  key: string;
  dirPath: string;
  name: string;
  depth: number;
  fileCount: number;
  filePaths: string[];
  allStaged: boolean;
  children: ChangeTreeNode[];
}

interface ChangeFileNode {
  kind: "file";
  key: string;
  name: string;
  dirPath: string;
  depth: number;
  file: UnifiedChangeFile;
}

type ChangeTreeNode = CompactFolderNode | ChangeFileNode;

function splitDirAndName(path: string): { dirPath: string; name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dirPath: "", name: path };
  return { dirPath: path.slice(0, idx), name: path.slice(idx + 1) };
}

function buildChangeTree(workspaceId: string, files: readonly UnifiedChangeFile[]): ChangeTreeNode[] {
  const root: Folder = { path: "", name: "", folders: new Map(), files: [] };
  for (const file of files) {
    let folder = root;
    for (const name of file.path.split("/").slice(0, -1)) {
      let child = folder.folders.get(name);
      if (!child) {
        child = { name, path: folder.path ? `${folder.path}/${name}` : name, folders: new Map(), files: [] };
        folder.folders.set(name, child);
      }
      folder = child;
    }
    folder.files.push(file);
  }

  function collectFiles(folder: Folder, out: UnifiedChangeFile[]) {
    for (const file of folder.files) out.push(file);
    for (const sub of folder.folders.values()) collectFiles(sub, out);
  }

  function convert(folder: Folder, depth: number): ChangeTreeNode[] {
    const out: ChangeTreeNode[] = [];
    for (let child of [...folder.folders.values()].sort(byName)) {
      let name = child.name;
      while (!child.files.length && child.folders.size === 1) {
        const nested = child.folders.values().next().value;
        if (!nested) break;
        child = nested;
        name += `/${child.name}`;
      }
      const nestedFiles: UnifiedChangeFile[] = [];
      collectFiles(child, nestedFiles);
      const filePaths = nestedFiles.map((f) => f.path);
      const allStaged = nestedFiles.length > 0 && nestedFiles.every((f) => f.stageState === "staged");
      out.push({
        kind: "directory",
        key: child.path,
        dirPath: child.path,
        name,
        depth,
        fileCount: filePaths.length,
        filePaths,
        allStaged,
        children: convert(child, depth + 1),
      });
    }
    for (const file of [...folder.files].sort((a, b) => a.path.localeCompare(b.path))) {
      const { dirPath, name } = splitDirAndName(file.path);
      out.push({
        kind: "file",
        key: diffKey(workspaceId, file.primary.area, file.path),
        name,
        dirPath,
        depth,
        file,
      });
    }
    return out;
  }

  return convert(root, 0);
}

function flattenChangeTree(
  nodes: readonly ChangeTreeNode[],
  folderPrefix: string,
  open: Record<string, boolean>,
  out: FlatChangeItem[],
): void {
  for (const node of nodes) {
    if (node.kind === "directory") {
      const expanded = !open[folderPrefix + node.key];
      out.push({
        kind: "directory",
        key: node.key,
        dirPath: node.dirPath,
        name: node.name,
        depth: node.depth,
        expanded,
        fileCount: node.fileCount,
        filePaths: node.filePaths,
        allStaged: node.allStaged,
      });
      if (expanded) flattenChangeTree(node.children, folderPrefix, open, out);
    } else {
      out.push({
        kind: "file",
        key: node.key,
        name: node.name,
        dirPath: node.dirPath,
        depth: node.depth,
        file: node.file,
      });
    }
  }
}

function sumDiffStats(files: readonly { additions: number | null; deletions: number | null }[]): {
  add: number;
  remove: number;
  hasStats: boolean;
} {
  let add = 0;
  let remove = 0;
  let hasStats = false;
  for (const file of files) {
    if (file.additions !== null || file.deletions !== null) hasStats = true;
    add += file.additions ?? 0;
    remove += file.deletions ?? 0;
  }
  return { add, remove, hasStats };
}

function HighlightMatch({ text, needle }: { text: string; needle: string }) {
  if (!needle) return <>{text}</>;
  const lower = text.toLowerCase();
  const idx = lower.indexOf(needle);
  if (idx < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="f-hit">{text.slice(idx, idx + needle.length)}</mark>
      {text.slice(idx + needle.length)}
    </>
  );
}

function DiffCounts({ add, remove, bar }: { add: number; remove: number; bar?: boolean }) {
  if (add === 0 && remove === 0) return null;
  const total = add + remove;
  const addPct = total > 0 ? Math.round((add / total) * 100) : 0;
  return (
    <span className="diffn num">
      {add > 0 ? <span className="p">+{add}</span> : null}
      {remove > 0 ? <span className="m">−{remove}</span> : null}
      {bar && total > 0 ? (
        <span className="diff-meter" aria-hidden="true">
          {add > 0 ? <span className="diff-meter-p" style={{ width: `${addPct}%` }} /> : null}
          {remove > 0 ? <span className="diff-meter-m" style={{ width: `${100 - addPct}%` }} /> : null}
        </span>
      ) : null}
    </span>
  );
}

export const ChangesPanel = memo(function ChangesPanel({
  workspace,
  activeKey,
  overlay,
  visible = true,
  openDest = "workbench",
}: {
  workspace: Workspace;
  activeKey: string | null;
  overlay: boolean;
  visible?: boolean;
  openDest?: import("../state/ui-store.ts").DestId;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const tier = useFormTier();
  const splitCap = useStageSplitCapability();
  const env = useDeviceEnvironment();
  const pullEnabled = tier === "mobile" || env.input.primaryPointer === "coarse";
  const ws = workspace.id;
  const readData = useHostTree((s) => s.changesByWorkspace[ws]?.data ?? null);
  const readError = useHostTree((s) => s.changesByWorkspace[ws]?.error ?? null);
  const readPending = useHostTree((s) => Boolean(s.changesByWorkspace[ws]?.pending));
  const connection = useHostTree((s) => host.connectionForWorkspace?.(ws) ?? s.connection);
  const live = connection === "live";
  const hasActiveAgent = useHostTree((s) =>
    s.agents.some((a) => a.workspaceId === ws && !a.archived && (a.state === "running" || a.state === "waiting")),
  );
  const activeTab: PanelTab = useUi((s) => s.changeTab[ws] ?? "changes");
  const commitDraftKey = `commit:${ws}`;
  const commitDraft = useUi((s) => s.drafts[commitDraftKey] ?? "");
  const folderPrefix = `changes:${ws}:`;
  const filterKey = `changes:${ws}`;
  const open = useOpenPrefix(folderPrefix);
  const query = useUi((s) => s.filter[filterKey] ?? "");
  const deferredQuery = useDeferredValue(query);
  const [commitQuery, setCommitQuery] = useState("");
  const deferredCommitQuery = useDeferredValue(commitQuery);
  const [expandedCommits, setExpandedCommits] = useState<Record<string, boolean>>({});
  const [extraCommits, setExtraCommits] = useState<WorkspaceCommit[]>([]);
  const [extraHasMore, setExtraHasMore] = useState<boolean | null>(null);
  const commitPage = useRef<AbortController | null>(null);
  const [loadingMoreCommits, setLoadingMoreCommits] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const tree = useRef<HTMLDivElement>(null);
  const filter = useRef<HTMLInputElement>(null);
  const commitInputRef = useRef<HTMLTextAreaElement>(null);
  const commitHeightStyledRef = useRef(false);
  const mountedRef = useRef(true);
  const wsRef = useRef(ws);
  wsRef.current = ws;
  const prevWsRef = useRef(ws);
  const lastAutoRefreshRef = useRef(0);
  const [errorExpanded, setErrorExpanded] = useState(false);
  const [menuRowKey, setMenuRowKey] = useState<string | null>(null);
  const [recheckingHost, setRecheckingHost] = useState(false);
  const reloadFeedback = useReloadFeedback(ws);
  const manualRefreshIdRef = useRef<number | null>(null);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);

  const resetCommitPages = useCallback(() => {
    commitPage.current?.abort();
    commitPage.current = null;
    setExtraCommits((previous) => (previous.length ? [] : previous));
    setExtraHasMore(null);
    setLoadingMoreCommits(false);
  }, []);

  // Reset ephemeral workspace-local UI state in place when switching workspaces without remounting.
  useEffect(() => {
    if (prevWsRef.current === ws) return;
    prevWsRef.current = ws;
    manualRefreshIdRef.current = null;
    setCommitQuery("");
    setExpandedCommits({});
    resetCommitPages();
    setErrorExpanded(false);
    setMenuRowKey(null);
    setRecheckingHost(false);
    setBusyKeys(new Set());
    setCommitting(false);
    setCommitError(null);
  }, [resetCommitPages, ws]);

  const canWrite =
    !workspace.unavailable &&
    !workspace.archived &&
    live &&
    (host.canWriteWorkspace ? host.canWriteWorkspace(ws) : true) &&
    Boolean(host.client.stageChanges);

  const rawFiles = readData?.files ?? noFiles;
  const branch = readData?.branch ?? null;
  const needle = deferredQuery.trim().toLowerCase();
  const commitNeedle = deferredCommitQuery.trim().toLowerCase();

  const unifiedFiles = useMemo(() => unifyChanges(rawFiles), [rawFiles]);
  const stagedFiles = useMemo(
    () => unifiedFiles.filter((file) => file.stageState === "staged" || file.stageState === "partial"),
    [unifiedFiles],
  );
  const hasSelection = stagedFiles.length > 0;

  const filteredFiles = useMemo(
    () => (needle ? unifiedFiles.filter((file) => file.path.toLowerCase().includes(needle)) : unifiedFiles),
    [unifiedFiles, needle],
  );
  const totals = useMemo(() => sumDiffStats(filteredFiles), [filteredFiles]);

  const changeTree = useMemo(() => buildChangeTree(ws, filteredFiles), [filteredFiles, ws]);
  const flatItems = useMemo<FlatChangeItem[]>(() => {
    const out: FlatChangeItem[] = [];
    flattenChangeTree(changeTree, folderPrefix, open, out);
    return out;
  }, [changeTree, folderPrefix, open]);

  const commitsTags = useMemo(() => ["commits", `commits:${ws}`], [ws]);
  const commitsAvailable = Boolean(host.client.workspaceCommits);
  const commitsResource = useHostResource<WorkspaceCommits>(
    host,
    commitsAvailable && !workspace.unavailable ? `commits:${ws}` : null,
    (signal) => {
      const reader = host.client.workspaceCommits;
      if (!reader) return Promise.resolve({ branch: null, commits: [], hasMore: false });
      return reader(ws, { limit: COMMITS_PAGE_SIZE, skip: 0 }, signal);
    },
    {
      staleTimeMs: 15_000,
      tags: commitsTags,
      enabled: visible && activeTab === "commits" && live && !workspace.unavailable && commitsAvailable,
    },
  );

  // Reset paginated extra commits whenever the first page reloads with fresh data.
  const firstPageHeadHash = commitsResource.data?.commits[0]?.hash ?? null;
  const prevFirstPageRef = useRef(firstPageHeadHash);
  useEffect(() => {
    if (prevFirstPageRef.current !== firstPageHeadHash) {
      prevFirstPageRef.current = firstPageHeadHash;
      resetCommitPages();
    }
  }, [firstPageHeadHash, resetCommitPages]);

  const allCommits = useMemo(() => {
    const base = commitsResource.data?.commits ?? [];
    if (extraCommits.length === 0) return base;
    const seen = new Set(base.map((c) => c.hash));
    const merged = [...base];
    for (const c of extraCommits) {
      if (!seen.has(c.hash)) {
        seen.add(c.hash);
        merged.push(c);
      }
    }
    return merged;
  }, [commitsResource.data?.commits, extraCommits]);

  const hasMoreCommits = extraHasMore ?? Boolean(commitsResource.data?.hasMore);

  const visibleCommits = useMemo(() => {
    if (!commitNeedle) return allCommits;
    return allCommits.filter(
      (c) =>
        c.subject.toLowerCase().includes(commitNeedle) ||
        c.shortHash.toLowerCase().includes(commitNeedle) ||
        c.hash.toLowerCase().includes(commitNeedle) ||
        c.authorName.toLowerCase().includes(commitNeedle),
    );
  }, [allCommits, commitNeedle]);

  const activeTarget = useMemo(() => (activeKey ? diffTarget(activeKey) : null), [activeKey]);
  const activeWorkingPath = activeTarget && !activeTarget.commit && activeTarget.ws === ws ? activeTarget.path : null;

  const firstFocusKey = useMemo(() => {
    if (activeWorkingPath) {
      const hit = filteredFiles.find((f) => f.path === activeWorkingPath);
      if (hit) return diffKey(ws, hit.primary.area, hit.path);
    }
    return changeTree[0]?.key ?? null;
  }, [activeWorkingPath, changeTree, filteredFiles, ws]);

  useEffect(() => {
    if (visible) preloadDiffViewForPath();
  }, [visible]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      commitPage.current?.abort();
    };
  }, []);

  // Re-check disk state when returning to the window or tab (catches external editors & CLI).
  useEffect(() => {
    if (!visible || !live || workspace.unavailable) return;
    lastAutoRefreshRef.current = Date.now();
    const triggerAutoRefresh = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastAutoRefreshRef.current < FOCUS_THROTTLE_MS) return;
      lastAutoRefreshRef.current = now;
      host.loadWorkspaceChanges(ws, { force: true, silent: true, whileObserved: true });
      if (activeTab === "commits" && commitsAvailable) {
        void commitsResource.refresh(true);
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") triggerAutoRefresh();
    };
    window.addEventListener("focus", triggerAutoRefresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", triggerAutoRefresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [activeTab, commitsAvailable, commitsResource.refresh, host, live, visible, workspace.unavailable, ws]);

  // Adaptive low-cost ETag/304 safety-net timer while Changes panel is visible and active.
  useEffect(() => {
    if (!visible || !live || workspace.unavailable || activeTab !== "changes") return;
    const intervalMs = hasActiveAgent ? POLL_ACTIVE_MS : POLL_IDLE_MS;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      if (committing) return;
      const now = Date.now();
      const current = host.getState().changesByWorkspace[ws];
      if (current?.refreshing || (current?.updatedAt != null && now - current.updatedAt < intervalMs / 2)) {
        return;
      }
      lastAutoRefreshRef.current = now;
      host.loadWorkspaceChanges(ws, { force: true, silent: true, whileObserved: true });
    }, intervalMs);
    return () => clearInterval(timer);
  }, [activeTab, committing, hasActiveAgent, host, live, visible, workspace.unavailable, ws]);

  const savedTop = useSidebarScroll(scrollRef, ws, activeTab, activeTab === "changes" ? needle : commitNeedle, visible);

  // Auto-resize commit textarea before paint up to 4 lines (skip forced reflow on empty mount).
  useLayoutEffect(() => {
    const el = commitInputRef.current;
    if (!el) return;
    if (!commitDraft) {
      if (commitHeightStyledRef.current) {
        el.style.height = "";
        commitHeightStyledRef.current = false;
      }
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 92)}px`;
    commitHeightStyledRef.current = true;
  }, [commitDraft]);

  // Settle manual reload feedback once the active fetch completes without re-rendering on silent refreshes.
  useEffect(() => {
    const sub = host.subscribeTree ?? host.subscribe;
    const checkSettled = () => {
      if (manualRefreshIdRef.current === null) return;
      const cur = host.getState().changesByWorkspace[ws];
      const conn = host.connectionForWorkspace?.(ws) ?? host.getState().connection;
      const fetching = Boolean(conn === "live" && (cur?.pending || cur?.refreshing));
      if (!fetching) {
        const id = manualRefreshIdRef.current;
        manualRefreshIdRef.current = null;
        reloadFeedback.finish(!cur?.error, id);
      }
    };
    checkSettled();
    return sub(checkSettled);
  }, [host, reloadFeedback.finish, ws]);

  const setQuery = useCallback(
    (value: string) => api.ui.getState().set((s) => ({ filter: { ...s.filter, [filterKey]: value } })),
    [api.ui, filterKey],
  );
  const setActiveTab = useCallback(
    (value: PanelTab) => api.ui.getState().set((s) => ({ changeTab: { ...s.changeTab, [ws]: value } })),
    [api.ui, ws],
  );
  const setCommitDraft = useCallback(
    (value: string) => {
      setCommitError(null);
      api.ui.getState().set((s) => ({
        drafts: value ? { ...s.drafts, [commitDraftKey]: value } : { ...s.drafts, [commitDraftKey]: "" },
      }));
    },
    [api.ui, commitDraftKey],
  );

  const closeOverlayFocus = useCallback(() => {
    if (!overlay) return;
    api.setRight(false);
    requestAnimationFrame(() =>
      (
        document.querySelector<HTMLElement>('.topbar [data-act="toggle-right"]') ??
        document.querySelector<HTMLElement>('.mob-top [data-act="toggle-right"]')
      )?.focus(),
    );
  }, [api, overlay]);

  const openDiff = useCallback(
    (key: string, split?: "right" | "down" | "up") => {
      api.openTab(key, { dest: openDest, ...(split ? { split } : { beside: true }) });
      closeOverlayFocus();
    },
    [api, closeOverlayFocus, openDest],
  );

  const openCurrentFile = useCallback(
    (path: string) => {
      api.openTab(fileKey(ws, path), { dest: openDest, beside: true });
      closeOverlayFocus();
    },
    [api, closeOverlayFocus, openDest, ws],
  );

  const runMutation = useCallback(
    async (key: string, task: () => Promise<WorkspaceChanges>, opts?: { notifyFiles?: boolean; toast?: string }) => {
      if (!canWrite) return;
      setBusyKeys((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        const fresh = await task();
        if (!mountedRef.current) return;
        host.primeWorkspaceChanges?.(ws, fresh);
        if (opts?.notifyFiles) {
          notifyWorkspaceFilesChanged(host, ws);
        }
        if (opts?.toast) api.overlays.toast(opts.toast, { kind: "ok" });
      } catch (err: unknown) {
        if (!mountedRef.current) return;
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      } finally {
        if (mountedRef.current && wsRef.current === ws) {
          setBusyKeys((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [api.overlays, canWrite, host, t, ws],
  );

  const stagePaths = useCallback(
    (paths: readonly string[] | undefined, key: string) => {
      const stageChanges = host.client.stageChanges;
      if (!stageChanges) return;
      triggerHaptic(api.platform, api.ui, "light");
      void runMutation(key, () => stageChanges.call(host.client, ws, paths));
    },
    [api.platform, api.ui, host.client, runMutation, ws],
  );

  const unstagePaths = useCallback(
    (paths: readonly string[] | undefined, key: string) => {
      const unstageChanges = host.client.unstageChanges;
      if (!unstageChanges) return;
      triggerHaptic(api.platform, api.ui, "light");
      void runMutation(key, () => unstageChanges.call(host.client, ws, paths));
    },
    [api.platform, api.ui, host.client, runMutation, ws],
  );

  const toggleSelectFile = useCallback(
    (file: UnifiedChangeFile, key: string) => {
      if (file.stageState === "staged") {
        unstagePaths([file.path], key);
      } else {
        // Both "unstaged" and "partial" advance cleanly to fully staged.
        stagePaths([file.path], key);
      }
    },
    [stagePaths, unstagePaths],
  );

  const confirmDiscardFile = useCallback(
    async (file: UnifiedChangeFile, rowKey: string) => {
      const discardChanges = host.client.discardChanges;
      if (!canWrite || !discardChanges || !file.unstaged) return;
      const ok = await api.overlays.confirm({
        title: t("changes.discardTitle"),
        body: file.untracked
          ? t("changes.discardUntrackedBody", { path: file.path })
          : t("changes.discardFileBody", { path: file.path }),
        ok: t("changes.discardOk"),
        danger: true,
      });
      if (!ok) return;
      triggerHaptic(api.platform, api.ui, "medium");
      await runMutation(rowKey, () => discardChanges.call(host.client, ws, { paths: [file.path] }), {
        notifyFiles: true,
        toast: t("changes.discarded"),
      });
    },
    [api.overlays, api.platform, api.ui, canWrite, host.client, runMutation, t, ws],
  );

  const handleCommit = useCallback(async () => {
    const message = commitDraft.trim();
    if (!canWrite || !host.client.commitChanges || committing || unifiedFiles.length === 0 || !message) return;
    setCommitting(true);
    setCommitError(null);
    triggerHaptic(api.platform, api.ui, "medium");
    try {
      const result = await host.client.commitChanges(
        ws,
        message,
        undefined,
        hasSelection ? undefined : { stageAll: true },
      );
      if (!mountedRef.current) return;
      host.primeWorkspaceChanges?.(ws, result.changes);
      host.resources?.invalidate(`commits:${ws}`);
      api.ui.getState().set((s) => {
        const nextDrafts = { ...s.drafts };
        delete nextDrafts[commitDraftKey];
        return { drafts: nextDrafts };
      });
      api.overlays.toast(t("changes.committed", { hash: result.commit || "HEAD", summary: result.summary }), {
        kind: "ok",
      });
    } catch (err: unknown) {
      if (!mountedRef.current || wsRef.current !== ws) return;
      setCommitError(formatUserError(err, t));
    } finally {
      if (mountedRef.current && wsRef.current === ws) setCommitting(false);
    }
  }, [
    api.overlays,
    api.platform,
    api.ui,
    canWrite,
    commitDraft,
    commitDraftKey,
    committing,
    hasSelection,
    host,
    t,
    unifiedFiles.length,
    ws,
  ]);

  const giveFileToAgent = useCallback(
    (file: UnifiedChangeFile) => {
      if (workspace.archived) return;
      const stats =
        file.additions !== null && file.deletions !== null ? ` (+${file.additions} −${file.deletions})` : "";
      openAgentDraftWithContext(api, ws, `${fileMentionToken(file.path)}${stats ? ` [${stats.trim()}]` : ""} `);
      closeOverlayFocus();
    },
    [api, closeOverlayFocus, workspace.archived, ws],
  );

  const buildFileMenuItems = useCallback(
    (file: UnifiedChangeFile, key: string): MenuItem[] => {
      const items: MenuItem[] = [
        {
          label: t("tool.openDiff"),
          icon: "compare",
          run: () => openDiff(key),
        },
        ...(splitCap.mode !== "single"
          ? [
              {
                label: splitCap.allowRow ? t("agent.openBeside") : t("shell.openBelow"),
                icon: (splitCap.allowRow ? "splitR" : "splitD") as "splitR" | "splitD",
                run: () => openDiff(key, splitCap.allowRow ? "right" : "down"),
              },
            ]
          : []),
        {
          label: t("changes.openFile"),
          icon: "file",
          disabled: file.status === "D",
          run: () => openCurrentFile(file.path),
        },
      ];
      if (canWrite) {
        items.push({ sep: true });
        if (file.stageState !== "staged") {
          items.push({
            label: t("changes.selectFile"),
            icon: "check",
            run: () => stagePaths([file.path], key),
          });
        }
        if (file.stageState === "staged" || file.stageState === "partial") {
          items.push({
            label: t("changes.unselectFile"),
            icon: "minus",
            run: () => unstagePaths([file.path], key),
          });
        }
        if (file.unstaged) {
          items.push({
            label: t("changes.discard"),
            icon: "undo",
            danger: true,
            run: () => void confirmDiscardFile(file, key),
          });
        }
      }
      if (!workspace.archived) {
        items.push(
          { sep: true },
          {
            label: t("file.giveToAgent"),
            icon: "agent",
            run: () => giveFileToAgent(file),
          },
        );
      }
      items.push(
        { sep: true },
        ...fileCopyItems(
          api,
          { kind: "diff", workspaceId: ws, path: file.path, area: file.primary.area },
          workspace.path,
        ),
      );
      if (file.status !== "D") items.push(...fileTransferMenu(workspaceFileSource(api, ws, file.path)));
      if (file.status !== "D") items.push(...fileRevealItems(api, ws, file.path));
      return items;
    },
    [
      api,
      canWrite,
      confirmDiscardFile,
      giveFileToAgent,
      openCurrentFile,
      openDiff,
      splitCap.allowRow,
      splitCap.mode,
      stagePaths,
      t,
      unstagePaths,
      workspace.archived,
      workspace.path,
      ws,
    ],
  );

  const handleOpenFileMenu = useCallback(
    (file: UnifiedChangeFile, rowKey: string, anchor: HTMLElement, point?: { x: number; y: number }) => {
      setMenuRowKey(rowKey);
      api.overlays.menu(anchor, buildFileMenuItems(file, rowKey), {
        ...(point ? { point } : { align: "end" as const }),
        onClose: () => setMenuRowKey((cur) => (cur === rowKey ? null : cur)),
      });
    },
    [api.overlays, buildFileMenuItems],
  );

  const toggleDir = useCallback(
    (dirKey: string) => {
      const key = `${folderPrefix}${dirKey}`;
      api.ui.getState().set((s) => ({ open: { ...s.open, [key]: !s.open[key] } }));
    },
    [api.ui, folderPrefix],
  );

  const refresh = useCallback(() => {
    if (!live) return;
    triggerHaptic(api.platform, api.ui, "light");
    lastAutoRefreshRef.current = Date.now();
    if (activeTab === "commits" && commitsAvailable) {
      resetCommitPages();
      void reloadFeedback.run(() => commitsResource.refresh(true));
      host.loadWorkspaceChanges(ws, { force: true, silent: true });
      return;
    }
    manualRefreshIdRef.current = reloadFeedback.begin();
    host.loadWorkspaceChanges(ws, { force: true });
  }, [
    activeTab,
    api.platform,
    api.ui,
    commitsAvailable,
    commitsResource.refresh,
    host,
    live,
    reloadFeedback,
    resetCommitPages,
    ws,
  ]);

  const recheckHostAndRefresh = useCallback(async () => {
    if (recheckingHost) return;
    setRecheckingHost(true);
    try {
      const hostKey = host.directory?.sourceForWorkspace(ws)?.key;
      if (host.directory && hostKey) {
        await host.directory.recheck(hostKey).catch(() => {});
      }
      refresh();
    } finally {
      if (mountedRef.current) setRecheckingHost(false);
    }
  }, [host.directory, recheckingHost, refresh, ws]);

  const loadMoreCommits = useCallback(async () => {
    if (commitPage.current || !live || !host.client.workspaceCommits) return;
    const controller = new AbortController();
    commitPage.current = controller;
    const { signal } = controller;
    setLoadingMoreCommits(true);
    try {
      const next = await host.client.workspaceCommits(
        ws,
        { limit: COMMITS_PAGE_SIZE, skip: allCommits.length },
        signal,
      );
      if (signal.aborted) return;
      setExtraCommits((prev) => [...prev, ...next.commits]);
      setExtraHasMore(next.hasMore);
    } catch (err: unknown) {
      if (signal.aborted) return;
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      if (!signal.aborted) {
        commitPage.current = null;
        setLoadingMoreCommits(false);
      }
    }
  }, [allCommits.length, api.overlays, host.client, live, t, ws]);

  const toggleCommitExpanded = useCallback((hash: string) => {
    setExpandedCommits((prev) => ({ ...prev, [hash]: !prev[hash] }));
  }, []);

  const countLabel =
    filteredFiles.length === 1 ? t("changes.fileCountOne") : t("changes.fileCount", { n: filteredFiles.length });
  const commitsCountLabel =
    visibleCommits.length === 1
      ? t("changes.commitsCountOne")
      : t("changes.commitsCount", { n: visibleCommits.length });

  const tabThumbSig = `${unifiedFiles.length}:${activeTab}`;
  const tabThumb = useSlidingThumb<HTMLFieldSetElement>(activeTab, {
    active: visible && Boolean(branch),
    measureDeps: tabThumbSig,
  });

  const showChangesFilter = activeTab === "changes" && Boolean(branch) && (unifiedFiles.length > 0 || Boolean(query));
  const showCommitsFilter =
    activeTab === "commits" && Boolean(branch) && (allCommits.length > 0 || Boolean(commitQuery));

  return (
    <div className="fpanel cpanel">
      <div className="fhead chead">
        {branch ? (
          <fieldset ref={tabThumb.trackRef} className="seg cseg" aria-label={t("changes.scope")}>
            <span ref={tabThumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
            {panelTabs.map((value) => {
              const label = value === "changes" ? t("changes.tabChanges") : t("changes.tabCommits");
              return (
                <button
                  key={value}
                  ref={tabThumb.setItemRef(value)}
                  type="button"
                  aria-pressed={activeTab === value}
                  onClick={() => {
                    triggerHaptic(api.platform, api.ui, "selection");
                    setActiveTab(value);
                  }}
                >
                  <span>{label}</span>
                  {value === "changes" && unifiedFiles.length > 0 ? (
                    <span className="cseg-n num">{unifiedFiles.length}</span>
                  ) : null}
                </button>
              );
            })}
          </fieldset>
        ) : null}

        <div className="ftoolbar ctoolbar">
          <div className="ftoolbar-meta csummary">
            {branch && activeTab === "changes" && filteredFiles.length > 0 ? (
              <>
                <span className="ftoolbar-count num">{countLabel}</span>
                {totals.hasStats ? <DiffCounts add={totals.add} remove={totals.remove} bar /> : null}
              </>
            ) : branch && activeTab === "commits" && visibleCommits.length > 0 ? (
              <span className="ftoolbar-count num">{commitsCountLabel}</span>
            ) : null}
          </div>
          <div className="ftoolbar-acts">
            <ReloadButton
              cls="sm"
              phase={reloadFeedback.phase}
              disabled={!live}
              label={t("right.refresh")}
              busyLabel={t("right.refreshing")}
              doneLabel={t("right.refreshed")}
              onClick={refresh}
            />
          </div>
        </div>

        {showChangesFilter ? (
          <div className="fbar">
            <label className="ff fsearch">
              <Icon name="search" />
              <input
                ref={filter}
                autoComplete="off"
                placeholder={t("changes.filter")}
                aria-label={t("changes.filter")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") {
                    if (query) setQuery("");
                    else event.currentTarget.blur();
                    event.preventDefault();
                    event.stopPropagation();
                  } else if (event.key === "ArrowDown") {
                    event.preventDefault();
                    tree.current?.querySelector<HTMLElement>('[tabindex="0"], .row')?.focus();
                  } else if (event.key === "Enter" && needle) {
                    const first = filteredFiles.reduce<UnifiedChangeFile | undefined>(
                      (best, file) => (!best || file.path.localeCompare(best.path) < 0 ? file : best),
                      undefined,
                    );
                    if (first) {
                      event.preventDefault();
                      openDiff(diffKey(ws, first.primary.area, first.path));
                    }
                  }
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="sb-filter-clear"
                  aria-label={t("sidebar.clearFilter")}
                  onClick={(e) => {
                    e.preventDefault();
                    setQuery("");
                    filter.current?.focus();
                  }}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
            </label>
          </div>
        ) : showCommitsFilter ? (
          <div className="fbar">
            <label className="ff fsearch">
              <Icon name="search" />
              <input
                autoComplete="off"
                placeholder={t("changes.commitsFilter")}
                aria-label={t("changes.commitsFilter")}
                value={commitQuery}
                onChange={(event) => setCommitQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Escape") {
                    if (commitQuery) setCommitQuery("");
                    else event.currentTarget.blur();
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
              />
              {commitQuery ? (
                <button
                  type="button"
                  className="sb-filter-clear"
                  aria-label={t("sidebar.clearFilter")}
                  onClick={(e) => {
                    e.preventDefault();
                    setCommitQuery("");
                  }}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
            </label>
          </div>
        ) : null}
      </div>

      {activeTab === "changes" && readError && readData ? (
        <div className="changes-stale" role="status">
          <Icon name="info" cls="sm" />
          <button
            type="button"
            className="link-btn changes-stale-copy"
            aria-expanded={errorExpanded}
            onClick={() => setErrorExpanded((v) => !v)}
          >
            <span>{t("changes.refreshFailed")}</span>
            <span className="dim changes-stale-err">
              {errorExpanded || readError.length <= 96 ? readError : `${readError.slice(0, 94)}…`}
            </span>
          </button>
          <button
            type="button"
            className="btn xs ghost"
            disabled={recheckingHost || readPending}
            onClick={() => void recheckHostAndRefresh()}
          >
            {recheckingHost ? <span className="spin" /> : null}
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      <PullToRefresh
        className="ftree ctree"
        scrollRef={scrollRef}
        disabled={!pullEnabled || !live}
        onRefresh={() => refresh()}
        onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      >
        <div ref={tree} className="ftree-inner">
          {!readData ? (
            readError || workspace.unavailable || !live ? (
              <EmptyState
                surface="rail"
                scene={readError ? "error" : "offline"}
                tone={readError ? "error" : "attention"}
                role="status"
                title={
                  readError
                    ? t("changes.refreshFailed")
                    : workspace.unavailable
                      ? t("right.unavailableTitle")
                      : t("changes.offline")
                }
                body={readError ?? workspace.unavailable ?? undefined}
                actions={
                  !workspace.unavailable ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={recheckingHost}
                      onClick={() => void recheckHostAndRefresh()}
                    >
                      {t("common.retry")}
                    </button>
                  ) : undefined
                }
              />
            ) : (
              <InspectorLoading label={t("changes.loading")} />
            )
          ) : !branch ? (
            <EmptyState surface="rail" scene="changes-nogit" title={t("changes.noGit")} body={t("changes.noGitBody")} />
          ) : activeTab === "commits" ? (
            <CommitsTabContent
              ws={ws}
              live={live}
              visible={visible}
              available={commitsAvailable}
              commits={visibleCommits}
              totalLoaded={allCommits.length}
              hasMore={hasMoreCommits}
              loadingMore={loadingMoreCommits}
              pending={commitsResource.loading && !commitsResource.data}
              error={commitsResource.error}
              needle={commitNeedle}
              expandedCommits={expandedCommits}
              activeKey={activeKey}
              onToggleCommit={toggleCommitExpanded}
              onOpenCommitDiff={openDiff}
              onLoadMore={() => void loadMoreCommits()}
              onClearFilter={() => setCommitQuery("")}
              onRetry={() => void commitsResource.refresh(true)}
            />
          ) : filteredFiles.length > 0 ? (
            <div
              className="clist"
              role="tree"
              aria-label={t("changes.files")}
              onKeyDown={(event) => {
                if (
                  event.key === "ArrowUp" &&
                  event.target === event.currentTarget.querySelector(".row") &&
                  filter.current
                ) {
                  event.preventDefault();
                  filter.current.focus();
                } else treeKeyDown(event);
              }}
            >
              <ChangeTreeList
                key={`${ws}:${needle}`}
                savedTop={savedTop}
                items={flatItems}
                scrollRef={scrollRef}
                visible={visible}
                needle={needle}
                selectedPath={activeWorkingPath}
                focusKey={firstFocusKey}
                menuRowKey={menuRowKey}
                canWrite={canWrite}
                hasSelection={hasSelection}
                busyKeys={busyKeys}
                onToggleDir={toggleDir}
                onOpenDiff={openDiff}
                onOpenFile={openCurrentFile}
                onToggleSelect={toggleSelectFile}
                onStagePaths={stagePaths}
                onUnstagePaths={unstagePaths}
                onDiscardFile={confirmDiscardFile}
                onOpenMenu={handleOpenFileMenu}
              />
            </div>
          ) : !unifiedFiles.length && !needle ? (
            <EmptyState
              surface="rail"
              scene="changes-clean"
              tone="accepted"
              title={t("changes.clean")}
              body={t("changes.cleanBody")}
              actions={
                commitsAvailable ? (
                  <button type="button" className="btn sm" onClick={() => setActiveTab("commits")}>
                    <Icon name="commit" cls="sm" />
                    {t("changes.viewCommits")}
                  </button>
                ) : undefined
              }
            />
          ) : (
            <EmptyState
              surface="rail"
              scene="search"
              title={t("changes.empty")}
              actions={
                needle ? (
                  <button type="button" className="btn sm" onClick={() => setQuery("")}>
                    {t("changes.resetFilter")}
                  </button>
                ) : undefined
              }
            />
          )}
        </div>
      </PullToRefresh>

      {branch && activeTab === "changes" && unifiedFiles.length > 0 ? (
        canWrite && host.client.commitChanges ? (
          <div className="ccommit">
            <div className="ccommit-box">
              <textarea
                ref={commitInputRef}
                className="ccommit-input"
                rows={1}
                placeholder={t("changes.commitPlaceholder")}
                aria-label={t("changes.commitPlaceholder")}
                value={commitDraft}
                disabled={committing}
                onChange={(e) => setCommitDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void handleCommit();
                  }
                }}
              />
              {commitError ? (
                <div className="ccommit-err" role="alert">
                  <Icon name="info" cls="xs" />
                  <span>{commitError}</span>
                </div>
              ) : null}
              <div className="ccommit-foot">
                <div className="ccommit-status">
                  {hasSelection ? (
                    <>
                      <span className="ccommit-sel-dot" aria-hidden="true" />
                      <span className="ccommit-meta num">{t("changes.selectedCount", { n: stagedFiles.length })}</span>
                      <button
                        type="button"
                        className="link-btn ccommit-clear"
                        disabled={busyKeys.has("bulk:unstage-all") || committing}
                        onClick={() => unstagePaths(undefined, "bulk:unstage-all")}
                      >
                        {t("changes.clearSelection")}
                      </button>
                    </>
                  ) : (
                    <span className="ccommit-meta num">
                      {unifiedFiles.length === 1
                        ? t("changes.commitAllMetaOne")
                        : t("changes.commitAllMeta", { n: unifiedFiles.length })}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="btn sm primary ccommit-btn"
                  disabled={committing || !commitDraft.trim()}
                  onClick={() => void handleCommit()}
                >
                  {committing ? <span className="spin" /> : <Icon name="commit" cls="sm" />}
                  <span>
                    {hasSelection ? t("changes.commitWithCount", { n: stagedFiles.length }) : t("changes.commit")}
                  </span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="cwrite">
            <span>
              {hasSelection
                ? t("changes.selectedCount", { n: stagedFiles.length })
                : unifiedFiles.length === 1
                  ? t("changes.commitAllMetaOne")
                  : t("changes.commitAllMeta", { n: unifiedFiles.length })}
            </span>
          </div>
        )
      ) : null}
    </div>
  );
});

const ChangeDirRow = memo(function ChangeDirRow({
  dirKey,
  dirPath,
  name,
  depth,
  expanded,
  fileCount,
  filePaths,
  allStaged,
  tabIndex,
  needle,
  canWrite,
  busy,
  onToggleDir,
  onStagePaths,
  onUnstagePaths,
}: {
  dirKey: string;
  dirPath: string;
  name: string;
  depth: number;
  expanded: boolean;
  fileCount: number;
  filePaths: readonly string[];
  allStaged: boolean;
  tabIndex: number;
  needle: string;
  canWrite: boolean;
  busy: boolean;
  onToggleDir: (dirKey: string) => void;
  onStagePaths: (paths: readonly string[] | undefined, key: string) => void;
  onUnstagePaths: (paths: readonly string[] | undefined, key: string) => void;
}) {
  const t = useT();
  const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const dirBusyKey = `dir:${dirPath}`;
  return (
    <div
      tabIndex={tabIndex}
      aria-level={depth + 1}
      data-d={depth}
      style={{ "--d": visualDepth } as CSSProperties}
      role="treeitem"
      className="row frow cdir is-dir"
      aria-expanded={expanded}
      title={dirKey}
      onClick={(event) => {
        if ((event.target as Element).closest(".frow-acts")) return;
        onToggleDir(dirKey);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onToggleDir(dirKey);
        } else if ((event.key === "ArrowLeft" && expanded) || (event.key === "ArrowRight" && !expanded)) {
          event.preventDefault();
          onToggleDir(dirKey);
        }
      }}
    >
      {visualDepth > 0
        ? VISUAL_GUIDE_LEVELS.slice(0, visualDepth).map((level) => (
            <span
              key={level}
              className="guide"
              data-g={level}
              style={{ "--g": level } as CSSProperties}
              aria-hidden="true"
            />
          ))
        : null}
      <span className="row-pill">
        <span className="tw" data-open={String(expanded)} aria-hidden="true">
          <Icon name="chev" />
        </span>
        <span className="fi f-dir-ic" data-open={String(expanded)} aria-hidden="true">
          <Icon name={expanded ? "folderOpen" : "folder"} />
        </span>
        <span className="lbl">
          <span className="t">
            <HighlightMatch text={name} needle={needle} />
          </span>
        </span>
        <span className="meta cdir-count num">{fileCount}</span>
        {canWrite ? (
          <span className="frow-acts">
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              disabled={busy}
              data-tip={allStaged ? t("changes.unselectFolder") : t("changes.selectFolder")}
              aria-label={allStaged ? t("changes.unselectFolder") : t("changes.selectFolder")}
              onClick={(event) => {
                event.stopPropagation();
                if (allStaged) onUnstagePaths(filePaths, dirBusyKey);
                else onStagePaths(filePaths, dirBusyKey);
              }}
            >
              <Icon name={allStaged ? "minus" : "check"} cls="sm" />
            </button>
          </span>
        ) : null}
      </span>
    </div>
  );
});

function changeItemKey(item: FlatChangeItem) {
  return item.kind === "file" ? item.file.path : item.key;
}

const ChangeTreeList = memo(function ChangeTreeList({
  savedTop,
  items,
  scrollRef,
  visible,
  needle,
  selectedPath,
  focusKey,
  menuRowKey,
  canWrite,
  hasSelection,
  busyKeys,
  onToggleDir,
  onOpenDiff,
  onOpenFile,
  onToggleSelect,
  onStagePaths,
  onUnstagePaths,
  onDiscardFile,
  onOpenMenu,
}: {
  items: readonly FlatChangeItem[];
  savedTop: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  visible: boolean;
  needle: string;
  selectedPath: string | null;
  focusKey: string | null;
  menuRowKey: string | null;
  canWrite: boolean;
  hasSelection: boolean;
  busyKeys: ReadonlySet<string>;
  onToggleDir: (dirKey: string) => void;
  onOpenDiff: (key: string) => void;
  onOpenFile: (path: string) => void;
  onToggleSelect: (file: UnifiedChangeFile, key: string) => void;
  onStagePaths: (paths: readonly string[] | undefined, key: string) => void;
  onUnstagePaths: (paths: readonly string[] | undefined, key: string) => void;
  onDiscardFile: (file: UnifiedChangeFile, rowKey: string) => Promise<void>;
  onOpenMenu: (file: UnifiedChangeFile, rowKey: string, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  const renderItem = (item: FlatChangeItem) => {
    if (item.kind === "directory") {
      return (
        <ChangeDirRow
          key={item.key}
          dirKey={item.key}
          dirPath={item.dirPath}
          name={item.name}
          depth={item.depth}
          expanded={item.expanded}
          fileCount={item.fileCount}
          filePaths={item.filePaths}
          allStaged={item.allStaged}
          tabIndex={item.key === focusKey ? 0 : -1}
          needle={needle}
          canWrite={canWrite}
          busy={busyKeys.has(`dir:${item.dirPath}`)}
          onToggleDir={onToggleDir}
          onStagePaths={onStagePaths}
          onUnstagePaths={onUnstagePaths}
        />
      );
    }
    return (
      <ChangeFileRow
        key={item.file.path}
        rowKey={item.key}
        name={item.name}
        depth={item.depth}
        needle={needle}
        file={item.file}
        selected={item.file.path === selectedPath}
        menuOpen={item.key === menuRowKey}
        tabIndex={item.key === focusKey ? 0 : -1}
        canWrite={canWrite}
        hasSelection={hasSelection}
        busy={busyKeys.has(item.key)}
        onOpen={onOpenDiff}
        onOpenFile={onOpenFile}
        onToggleSelect={onToggleSelect}
        onDiscard={onDiscardFile}
        onOpenMenu={onOpenMenu}
      />
    );
  };

  return (
    <InspectorTreeRows
      savedTop={savedTop}
      scrollRef={scrollRef}
      visible={visible}
      items={items}
      itemKey={changeItemKey}
      renderItem={renderItem}
      revealPath={selectedPath}
    />
  );
});

const ChangeFileRow = memo(function ChangeFileRow({
  rowKey,
  name,
  depth,
  needle,
  file,
  selected,
  menuOpen,
  tabIndex,
  canWrite,
  hasSelection,
  busy,
  onOpen,
  onOpenFile,
  onToggleSelect,
  onDiscard,
  onOpenMenu,
}: {
  rowKey: string;
  name: string;
  depth: number;
  needle: string;
  file: UnifiedChangeFile;
  selected: boolean;
  menuOpen: boolean;
  tabIndex: number;
  canWrite: boolean;
  hasSelection: boolean;
  busy: boolean;
  onOpen: (key: string) => void;
  onOpenFile: (path: string) => void;
  onToggleSelect: (file: UnifiedChangeFile, key: string) => void;
  onDiscard: (file: UnifiedChangeFile, rowKey: string) => Promise<void>;
  onOpenMenu: (file: UnifiedChangeFile, rowKey: string, anchor: HTMLElement, point?: { x: number; y: number }) => void;
}) {
  const api = useShell();
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const visualDepth = Math.min(depth, MAX_VISUAL_DEPTH);
  const rowWsId = diffTarget(rowKey).ws;

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    },
    [],
  );

  const cancelHoverPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };
  const statusLabel = file.untracked ? t("changes.untracked") : t(`changes.status.${file.status}`);
  const description = `${file.path} · ${statusLabel}`;
  const selectLabel =
    file.stageState === "staged"
      ? t("changes.unselectFile")
      : file.stageState === "partial"
        ? t("changes.selectPartial")
        : t("changes.selectFile");

  const longPress = useTouchDragLongPress({
    dragToward: "left",
    getDragPayload: () => ({
      tabKey: rowKey,
      title: name,
      fromPaneId: null,
      mention: {
        kind: "file",
        ref: file.path,
        label: name,
        token: fileMentionToken(file.path),
        ...(file.status ? { gitStatus: file.status } : {}),
      },
      origin: "right-sheet",
    }),
    onLongPress: ({ x, y }) => {
      const el = rowRef.current;
      if (!el) return;
      onOpenMenu(file, rowKey, el, { x, y });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <div
      ref={rowRef}
      role="treeitem"
      tabIndex={tabIndex}
      aria-level={depth + 1}
      data-d={depth}
      data-stage={file.stageState}
      data-touch-drag=""
      data-pressing={longPress.pressing ? "true" : undefined}
      data-drag-armed={longPress.dragArmed ? "true" : undefined}
      style={{ "--d": visualDepth } as CSSProperties}
      className={`row frow cfile is-file${menuOpen ? " menu-open" : ""}${busy ? " is-busy" : ""}`}
      aria-selected={selected}
      aria-label={description}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(TAB_DRAG_TYPE, rowKey);
        event.dataTransfer.setData("text/plain", file.path);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
        cancelHoverPrefetch();
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null;
          prefetchWorkspaceDiff(api.host, rowWsId, file.primary.area, file.path, { priority: "hover" });
        }, HOVER_PREFETCH_DELAY_MS);
        const anchor = event.currentTarget;
        hoverCard.schedule({
          pointer: event,
          key: `chg-file-peek:${rowWsId}:${file.primary.area}:${file.path}`,
          anchor,
          side: "left",
          size: "wide",
          ariaLabel: file.path,
          group: "list",
          render: (ctx) => (
            <ChangeFileHoverPeek
              wsId={rowWsId}
              path={file.path}
              area={file.primary.area}
              statusLabel={statusLabel}
              additions={file.additions}
              deletions={file.deletions}
              onOpenDiff={() => onOpen(rowKey)}
              ctx={ctx}
            />
          ),
        });
      }}
      onPointerLeave={(event) => {
        cancelHoverPrefetch();
        if (event.pointerType !== "touch") {
          hoverCard.scheduleClose(`chg-file-peek:${rowWsId}:${file.primary.area}:${file.path}`);
        }
      }}
      onPointerDown={(event) => {
        if ((event.target as Element | null)?.closest(".frow-acts, .cfile-sel")) return;
        hoverCard.close(`chg-file-peek:${rowWsId}:${file.primary.area}:${file.path}`);
        if (event.button === 0) {
          cancelHoverPrefetch();
          prefetchWorkspaceDiff(api.host, rowWsId, file.primary.area, file.path, { priority: "commit" });
        }
        longPress.onPointerDown(event);
      }}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}
      onPointerCancel={longPress.onPointerCancel}
      onClick={(event) => {
        if ((event.target as Element).closest(".frow-acts, .cfile-sel")) return;
        onOpen(rowKey);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenMenu(file, rowKey, event.currentTarget, { x: event.clientX, y: event.clientY });
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(rowKey);
        }
      }}
    >
      {visualDepth > 0
        ? VISUAL_GUIDE_LEVELS.slice(0, visualDepth).map((level) => (
            <span
              key={level}
              className="guide"
              data-g={level}
              style={{ "--g": level } as CSSProperties}
              aria-hidden="true"
            />
          ))
        : null}
      <span className="row-pill">
        <span className="tw sp" aria-hidden="true" />
        <span className="fi" aria-hidden="true">
          <FileIcon name={name} />
        </span>
        <span className="lbl cfile-lbl">
          <span className="t">
            <HighlightMatch text={name} needle={needle} />
          </span>
        </span>
        <span className="meta">
          {file.additions !== null && file.deletions !== null ? (
            <DiffCounts add={file.additions} remove={file.deletions} />
          ) : null}
        </span>
        {hasSelection && canWrite ? (
          <button
            type="button"
            className={`cfile-sel is-${file.stageState}`}
            tabIndex={-1}
            disabled={busy}
            aria-pressed={file.stageState !== "unstaged"}
            aria-label={selectLabel}
            data-tip={selectLabel}
            onClick={(event) => {
              event.stopPropagation();
              onToggleSelect(file, rowKey);
            }}
          >
            {file.stageState === "staged" ? (
              <Icon name="check" cls="xs" />
            ) : file.stageState === "partial" ? (
              <span className="cfile-sel-dot" aria-hidden="true" />
            ) : null}
          </button>
        ) : null}
        <span className={`fs ${file.status}${file.untracked ? " is-untracked" : ""}`} aria-hidden="true">
          {file.status}
        </span>
        <span className="frow-acts">
          {canWrite ? (
            <>
              {file.unstaged ? (
                <button
                  type="button"
                  className="ibtn sm"
                  tabIndex={-1}
                  disabled={busy}
                  data-tip={t("changes.discard")}
                  aria-label={t("changes.discard")}
                  onClick={(event) => {
                    event.stopPropagation();
                    void onDiscard(file, rowKey);
                  }}
                >
                  <Icon name="undo" cls="sm" />
                </button>
              ) : null}
              <button
                type="button"
                className="ibtn sm"
                tabIndex={-1}
                disabled={busy}
                data-tip={selectLabel}
                aria-label={selectLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleSelect(file, rowKey);
                }}
              >
                <Icon name={file.stageState === "staged" ? "minus" : "check"} cls="sm" />
              </button>
            </>
          ) : file.status !== "D" ? (
            <button
              type="button"
              className="ibtn sm"
              tabIndex={-1}
              data-tip={t("changes.openFile")}
              aria-label={t("changes.openFile")}
              onClick={(event) => {
                event.stopPropagation();
                onOpenFile(file.path);
              }}
            >
              <Icon name="file" cls="sm" />
            </button>
          ) : null}
          <button
            type="button"
            className="ibtn sm"
            tabIndex={-1}
            aria-label={t("file.actions")}
            aria-haspopup="menu"
            onClick={(event) => {
              event.stopPropagation();
              onOpenMenu(file, rowKey, event.currentTarget);
            }}
          >
            <Icon name="more" cls="sm" />
          </button>
        </span>
      </span>
    </div>
  );
});

function CommitsTabContent({
  ws,
  live,
  visible,
  available,
  commits,
  totalLoaded,
  hasMore,
  loadingMore,
  pending,
  error,
  needle,
  expandedCommits,
  activeKey,
  onToggleCommit,
  onOpenCommitDiff,
  onLoadMore,
  onClearFilter,
  onRetry,
}: {
  ws: string;
  live: boolean;
  visible: boolean;
  available: boolean;
  commits: readonly WorkspaceCommit[];
  totalLoaded: number;
  hasMore: boolean;
  loadingMore: boolean;
  pending: boolean;
  error: string | null;
  needle: string;
  expandedCommits: Record<string, boolean>;
  activeKey: string | null;
  onToggleCommit: (hash: string) => void;
  onOpenCommitDiff: (key: string) => void;
  onLoadMore: () => void;
  onClearFilter: () => void;
  onRetry: () => void;
}) {
  const t = useT();

  if (!available) {
    return (
      <EmptyState
        surface="rail"
        scene="changes-clean"
        title={t("changes.commitsEmpty")}
        body={t("changes.commitsEmptyBody")}
      />
    );
  }
  if (pending) {
    return <InspectorLoading label={t("changes.commitsLoading")} />;
  }
  if (error && totalLoaded === 0) {
    return (
      <EmptyState
        surface="rail"
        scene="error"
        tone="error"
        role="status"
        title={t("changes.refreshFailed")}
        body={error}
        actions={
          <button type="button" className="btn sm" disabled={!live} onClick={onRetry}>
            {t("common.retry")}
          </button>
        }
      />
    );
  }
  if (totalLoaded === 0) {
    return (
      <EmptyState
        surface="rail"
        scene="changes-clean"
        title={t("changes.commitsEmpty")}
        body={t("changes.commitsEmptyBody")}
      />
    );
  }
  if (commits.length === 0) {
    return (
      <EmptyState
        surface="rail"
        scene="search"
        title={t("changes.commitsNoMatch")}
        actions={
          needle ? (
            <button type="button" className="btn sm" onClick={onClearFilter}>
              {t("right.clearFilter")}
            </button>
          ) : undefined
        }
      />
    );
  }

  return (
    <div className="ccomm-wrap">
      <ul className="ccomm-list" aria-label={t("changes.tabCommits")}>
        {commits.map((commit) => (
          <CommitListRow
            key={commit.hash}
            ws={ws}
            commit={commit}
            expanded={Boolean(expandedCommits[commit.hash])}
            live={live}
            visible={visible}
            needle={needle}
            activeKey={activeKey}
            onToggle={onToggleCommit}
            onOpenFileDiff={onOpenCommitDiff}
          />
        ))}
      </ul>
      {hasMore && !needle ? (
        <div className="ccomm-more">
          <LoadMoreButton
            className="sm ghost"
            pending={loadingMore}
            disabled={!live}
            label={t("changes.commitsLoadMore")}
            onClick={onLoadMore}
          />
        </div>
      ) : null}
    </div>
  );
}

const CommitListRow = memo(function CommitListRow({
  ws,
  commit,
  expanded,
  live,
  visible,
  needle,
  activeKey,
  onToggle,
  onOpenFileDiff,
}: {
  ws: string;
  commit: WorkspaceCommit;
  expanded: boolean;
  live: boolean;
  visible: boolean;
  needle: string;
  activeKey: string | null;
  onToggle: (hash: string) => void;
  onOpenFileDiff: (key: string) => void;
}) {
  const api = useShell();
  const host = useHostStore();
  const t = useT();
  const locale = useLocale();
  const relTime = commit.authoredAt > 0 ? formatCommitTime(commit.authoredAt, t) : "";
  const exactTime = commit.authoredAt > 0 ? new Date(commit.authoredAt).toLocaleString(locale) : "";

  const detailTags = useMemo(() => ["commits", `commits:${ws}`], [ws]);
  const detail = useHostResource<WorkspaceCommitDetail>(
    host,
    expanded && host.client.workspaceCommitDetail ? `commit:${ws}:${commit.hash}` : null,
    (signal) => {
      const reader = host.client.workspaceCommitDetail;
      if (!reader) {
        return Promise.resolve({ ...commit, body: "", files: [] });
      }
      return reader(ws, commit.hash, signal);
    },
    {
      staleTimeMs: 300_000,
      tags: detailTags,
      enabled: expanded && visible && live && Boolean(host.client.workspaceCommitDetail),
    },
  );

  const detailStats = useMemo(() => sumDiffStats(detail.data?.files ?? []), [detail.data?.files]);
  const fileCountLabel =
    detail.data?.files.length === 1
      ? t("changes.fileCountOne")
      : t("changes.fileCount", { n: detail.data?.files.length ?? 0 });

  const copyHash = useCallback(() => {
    void writeClipboardText(commit.hash).then((ok) => {
      if (ok) {
        triggerHaptic(api.platform, api.ui, "light");
        api.overlays.toast(t("changes.commitHashCopied"), { kind: "ok", ms: 1600 });
      } else {
        api.overlays.toast(t("common.copyFailed"), { kind: "err" });
      }
    });
  }, [api.overlays, api.platform, api.ui, commit.hash, t]);

  const { triggerProps: commitHoverProps } = useHoverCard({
    key: `commit-peek:${ws}:${commit.hash}`,
    disabled: expanded,
    side: "left",
    size: "default",
    ariaLabel: commit.subject,
    group: "list",
    render: (ctx) => (
      <CommitHoverPeek
        wsId={ws}
        commit={commit}
        onOpenFileDiff={(filePath) => onOpenFileDiff(commitDiffKey(ws, commit.hash, filePath))}
        onCopyHash={copyHash}
        ctx={ctx}
      />
    ),
  });

  return (
    <li className={`ccomm-item${expanded ? " is-open" : ""}`}>
      <button
        type="button"
        className="ccomm-head"
        aria-expanded={expanded}
        onClick={() => {
          triggerHaptic(api.platform, api.ui, "selection");
          onToggle(commit.hash);
        }}
        {...commitHoverProps}
      >
        <span className="tw" data-open={String(expanded)} aria-hidden="true">
          <Icon name="chev" />
        </span>
        <span className="ccomm-main">
          <span className="ccomm-subj">
            <HighlightMatch text={commit.subject} needle={needle} />
          </span>
          <span className="ccomm-meta">
            <span className="ccomm-hash num">
              <HighlightMatch text={commit.shortHash} needle={needle} />
            </span>
            {commit.authorName ? (
              <span className="ccomm-author">
                <HighlightMatch text={commit.authorName} needle={needle} />
              </span>
            ) : null}
            {relTime ? (
              <time className="ccomm-time num" title={exactTime}>
                {relTime}
              </time>
            ) : null}
          </span>
        </span>
      </button>

      <Collapsible open={expanded}>
        <div className="ccomm-body">
          {detail.loading && !detail.data ? (
            <div className="ccomm-loading">
              <SurfacePending variant="lines" labelKey="changes.loading" />
            </div>
          ) : detail.error && !detail.data ? (
            <div className="ccomm-err">
              <span>{detail.error}</span>
              <button type="button" className="btn xs ghost" disabled={!live} onClick={() => void detail.refresh(true)}>
                {t("common.retry")}
              </button>
            </div>
          ) : detail.data ? (
            <>
              {detail.data.body ? <p className="ccomm-note">{detail.data.body}</p> : null}
              <div className="ccomm-bar">
                <span className="ccomm-bar-meta num">
                  <span>{fileCountLabel}</span>
                  {detailStats.hasStats ? <DiffCounts add={detailStats.add} remove={detailStats.remove} /> : null}
                </span>
                <button
                  type="button"
                  className="ibtn sm"
                  data-tip={t("changes.commitCopyHash")}
                  aria-label={t("changes.commitCopyHash")}
                  onClick={copyHash}
                >
                  <Icon name="copy" cls="xs" />
                </button>
              </div>
              {detail.data.files.length > 0 ? (
                <div className="ccomm-files">
                  {detail.data.files.map((file) => (
                    <CommitFileRow
                      key={file.path}
                      ws={ws}
                      commitHash={commit.hash}
                      file={file}
                      selected={activeKey === commitDiffKey(ws, commit.hash, file.path)}
                      onOpen={onOpenFileDiff}
                    />
                  ))}
                </div>
              ) : (
                <div className="ccomm-empty">{t("changes.commitFilesEmpty")}</div>
              )}
            </>
          ) : null}
        </div>
      </Collapsible>
    </li>
  );
});

const CommitFileRow = memo(function CommitFileRow({
  ws,
  commitHash,
  file,
  selected,
  onOpen,
}: {
  ws: string;
  commitHash: string;
  file: WorkspaceCommitFile;
  selected: boolean;
  onOpen: (key: string) => void;
}) {
  const api = useShell();
  const { name, dirPath } = splitDirAndName(file.path);
  const key = commitDiffKey(ws, commitHash, file.path);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (hoverTimerRef.current !== null) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    },
    [],
  );

  const cancelHoverPrefetch = () => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  };

  return (
    <button
      type="button"
      className="row frow cfile is-file is-flat ccomm-file"
      aria-current={selected ? "true" : undefined}
      title={file.path}
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
        cancelHoverPrefetch();
        hoverTimerRef.current = setTimeout(() => {
          hoverTimerRef.current = null;
          prefetchWorkspaceCommitDiff(api.host, ws, commitHash, file.path, { priority: "hover" });
        }, HOVER_PREFETCH_DELAY_MS);
      }}
      onPointerLeave={cancelHoverPrefetch}
      onPointerDown={(event) => {
        if (event.button === 0) {
          cancelHoverPrefetch();
          prefetchWorkspaceCommitDiff(api.host, ws, commitHash, file.path, { priority: "commit" });
        }
      }}
      onClick={() => onOpen(key)}
    >
      <span className="row-pill">
        <span className="fi" aria-hidden="true">
          <FileIcon name={name} />
        </span>
        <span className="lbl cfile-lbl">
          <span className="t">{name}</span>
          {dirPath ? <span className="cfile-dir">{dirPath}</span> : null}
        </span>
        <span className="meta">
          {file.additions !== null && file.deletions !== null ? (
            <DiffCounts add={file.additions} remove={file.deletions} />
          ) : null}
        </span>
        <span className={`fs ${file.status}`} aria-hidden="true">
          {file.status}
        </span>
      </span>
    </button>
  );
});
