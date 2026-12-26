// Session state for open workspace files: unsaved drafts survive tab switches, multiple panes stay
// synchronized, external disk conflicts are tracked explicitly, and file-tree mutations broadcast refreshes.
import { FileConflictError, type HostStore } from "@ramulus/client";
import { type FileContent, isCompanionFsWorkspaceId, isHostFsWorkspaceId } from "@ramulus/core";
import { useCallback, useSyncExternalStore } from "react";
import { fileKey, wsAndRest } from "../keys.ts";

export type FileViewMode = "preview" | "split" | "source";

export interface FileViewState {
  scrollTop: number;
  cursorOffset?: number | undefined;
  preview?: { version: string; top: number; left: number; section?: { index: number; offset: number } };
  pdf?: {
    fingerprint: string;
    page: number;
    fraction: number;
    center: number;
    zoom: "fit" | "fit-width" | number;
    rotation: number;
    layout: "continuous" | "single";
  };
}

export interface FileJumpRequest {
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  anchor?: string | undefined;
  seq: number;
}

export interface FileSession {
  snapshot?: boolean;
  ws: string;
  path: string;
  diskText: string;
  diskVersion: string;
  diskSize: number;
  truncated: boolean;
  draftText: string;
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
  savedAt: number | null;
  /** Present when a save or refresh detected that the file changed externally while dirty. */
  conflict: FileContent | null;
  /** User-chosen temporary read-only lock for this file session. */
  locked: boolean;
  /** One-shot navigation request (line / column / range / Markdown heading anchor). */
  pendingLine: FileJumpRequest | null;
  /** Incremented whenever the editor should replace its document from draftText (reload/discard). */
  syncSeq: number;
}

function normalizeSessionPath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

const MAX_CLEAN_SESSIONS = 32;
const MAX_VIEW_STATES = 64;
const MAX_VIEW_MODES = 256;
const MAX_DIRTY_CACHE = 64;
const MAX_PENDING_PRELOAD_LINES = 64;
const EMPTY_DIRTY_SET: ReadonlySet<string> = Object.freeze(new Set<string>());

const sessions = new Map<string, FileSession>();
export function fileWindowState(key: string, copy = false) {
  const session = sessions.get(key);
  if (session?.saving) throw Error("Save in progress");
  return {
    session:
      session && (session.dirty || session.snapshot)
        ? { ...session, ...(copy ? { locked: true, snapshot: true, dirty: false } : {}) }
        : undefined,
    view: viewStates.get(key),
    mode: viewModes.get(key),
  };
}

export function restoreFileWindowState(key: string, state: ReturnType<typeof fileWindowState>) {
  if (state.view) viewStates.set(key, state.view);
  if (state.mode) viewModes.set(key, state.mode);
  if (state.session) setSession(key, state.session);
  emitKey(key, true);
}
const viewModes = new Map<string, FileViewMode>();
const viewStates = new Map<string, FileViewState>();
const keyListeners = new Map<string, Set<() => void>>();
const dirtyListeners = new Set<() => void>();
const fsListeners = new Set<(event: { ws: string; paths?: string[] }) => void>();
const dirtyCache = new Map<string, { version: number; set: ReadonlySet<string> }>();
let dirtyVersion = 0;
let lineSeq = 0;

function notifyMapKey(map: Map<string, Set<() => void>>, key: string) {
  const set = map.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function notifyAllMapKeys(map: Map<string, Set<() => void>>) {
  for (const set of map.values()) {
    for (const listener of set) listener();
  }
}

function emitKey(key: string, dirtyChanged = false) {
  notifyMapKey(keyListeners, key);
  if (dirtyChanged) {
    dirtyVersion++;
    for (const listener of dirtyListeners) listener();
  }
}

function emitKeys(keys: Iterable<string>, dirtyChanged = false) {
  for (const key of keys) {
    notifyMapKey(keyListeners, key);
  }
  if (dirtyChanged) {
    dirtyVersion++;
    for (const listener of dirtyListeners) listener();
  }
}

function emitAll(dirtyChanged = false) {
  notifyAllMapKeys(keyListeners);
  if (dirtyChanged) {
    dirtyVersion++;
    for (const listener of dirtyListeners) listener();
  }
}

function subscribeKey(map: Map<string, Set<() => void>>, key: string, listener: () => void) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(listener);
  return () => {
    const cur = map.get(key);
    if (!cur) return;
    cur.delete(listener);
    if (cur.size === 0) map.delete(key);
  };
}

export function subscribeDirty(listener: () => void) {
  dirtyListeners.add(listener);
  return () => {
    dirtyListeners.delete(listener);
  };
}

function setSession(key: string, session: FileSession) {
  // Refresh LRU recency in Map insertion order.
  sessions.delete(key);
  sessions.set(key, session);
  evictCleanOverflow();
}

function evictCleanOverflow() {
  let cleanCount = 0;
  for (const s of sessions.values()) {
    if (!s.dirty && !s.saving && !s.snapshot) cleanCount++;
  }
  if (cleanCount <= MAX_CLEAN_SESSIONS) return;
  for (const [k, s] of sessions) {
    if (cleanCount <= MAX_CLEAN_SESSIONS) break;
    if (s.dirty || s.saving || s.snapshot) continue;
    sessions.delete(k);
    cleanCount--;
  }
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) {
    if (!b.has(v)) return false;
  }
  return true;
}

function getDirtyFilePathsSnapshot(ws: string): ReadonlySet<string> {
  const cached = dirtyCache.get(ws);
  if (cached && cached.version === dirtyVersion) return cached.set;
  let set: Set<string> | null = null;
  for (const session of sessions.values()) {
    if (session.ws === ws && session.dirty) {
      if (!set) set = new Set<string>();
      set.add(session.path);
    }
  }
  const result: ReadonlySet<string> = set ?? EMPTY_DIRTY_SET;
  if (cached && setsEqual(cached.set, result)) {
    cached.version = dirtyVersion;
    return cached.set;
  }
  if (dirtyCache.has(ws)) dirtyCache.delete(ws);
  else if (dirtyCache.size >= MAX_DIRTY_CACHE) {
    const oldest = dirtyCache.keys().next().value;
    if (oldest !== undefined) dirtyCache.delete(oldest);
  }
  dirtyCache.set(ws, { version: dirtyVersion, set: result });
  return result;
}

export function subscribeWorkspaceFilesChanged(listener: (event: { ws: string; paths?: string[] }) => void) {
  fsListeners.add(listener);
  return () => {
    fsListeners.delete(listener);
  };
}

export function parentDirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx > 0 ? path.slice(0, idx) : "";
}

export function notifyWorkspaceFilesChanged(host: HostStore, ws: string, paths?: string[]) {
  host.invalidateWorkspaceFiles?.(ws, paths);
  if (host.invalidateWorkspaceFiles && host.subscribeWorkspaceFilesInvalidated) return;
  const payload = paths ? { ws, paths } : { ws };
  for (const listener of fsListeners) listener(payload);
}

export function getFileSession(ws: string, path: string): FileSession | undefined {
  return sessions.get(fileKey(ws, normalizeSessionPath(path)));
}

export function useFileSession(ws: string, path: string): FileSession | undefined {
  const key = fileKey(ws, normalizeSessionPath(path));
  const subscribe = useCallback((listener: () => void) => subscribeKey(keyListeners, key, listener), [key]);
  const getSnapshot = useCallback(() => sessions.get(key), [key]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAnyDirtyFileSession(): boolean {
  return useSyncExternalStore(subscribeDirty, hasAnyDirtyFileSession, hasAnyDirtyFileSession);
}

export function useFileDirty(key: string): boolean {
  return useSyncExternalStore(
    subscribeDirty,
    () => !!sessions.get(key)?.dirty,
    () => !!sessions.get(key)?.dirty,
  );
}

export function useDirtyFilePaths(ws: string): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribeDirty,
    () => getDirtyFilePathsSnapshot(ws),
    () => EMPTY_DIRTY_SET,
  );
}

export function getFileViewMode(ws: string, path: string): FileViewMode | undefined {
  return viewModes.get(fileKey(ws, normalizeSessionPath(path)));
}

export function setFileViewMode(ws: string, path: string, mode: FileViewMode) {
  const key = fileKey(ws, normalizeSessionPath(path));
  viewModes.delete(key);
  viewModes.set(key, mode);
  while (viewModes.size > MAX_VIEW_MODES) {
    const oldest = viewModes.keys().next().value;
    if (oldest === undefined) break;
    viewModes.delete(oldest);
  }
}

export function getFileViewState(ws: string, path: string): FileViewState | undefined {
  return viewStates.get(fileKey(ws, normalizeSessionPath(path)));
}

export function setFileViewState(ws: string, path: string, state: FileViewState) {
  const key = fileKey(ws, normalizeSessionPath(path));
  viewStates.delete(key);
  viewStates.set(key, state);
  while (viewStates.size > MAX_VIEW_STATES) {
    const oldest = viewStates.keys().next().value;
    if (oldest === undefined) break;
    viewStates.delete(oldest);
  }
}

export function dirtyFileKeysOf(keys: readonly string[]): string[] {
  return keys.filter((key) => !!sessions.get(key)?.dirty);
}

export function windowFileWorkspaces() {
  const workspaces = new Set<string>();
  for (const file of sessions.values()) {
    if (file.dirty || file.snapshot) workspaces.add(file.ws);
  }
  return workspaces;
}

export function releaseClosedSnapshots(keys: ReadonlySet<string>) {
  for (const [key, file] of sessions) if (file.snapshot && !keys.has(key)) clearFileSession(key);
}

/** Returns true when any open workspace file editor currently holds unsaved in-memory edits. */
export function hasAnyDirtyFileSession(): boolean {
  for (const session of sessions.values()) {
    if (session.dirty) return true;
  }
  return false;
}

/**
 * Hydrates a file session from freshly read Host content.
 * Preserves an existing unsaved draft (flagging a conflict if disk content changed meanwhile).
 */
export function hydrateFileSession(ws: string, content: FileContent): FileSession | null {
  if (content.text === null) return null;
  const normPath = normalizeSessionPath(content.path);
  const key = fileKey(ws, normPath);
  const existing = sessions.get(key);
  if (existing) {
    if (existing.snapshot) return existing;
    if (existing.dirty) {
      const changedOnDisk = existing.diskVersion !== content.version;
      const next: FileSession = {
        ...existing,
        ...(changedOnDisk ? { conflict: content } : {}),
      };
      setSession(key, next);
      emitKey(key, false);
      return next;
    }
    if (existing.diskVersion === content.version && existing.diskText === content.text) {
      // Touch LRU recency without notifying listeners.
      sessions.delete(key);
      sessions.set(key, existing);
      return existing;
    }
    const next: FileSession = {
      ...existing,
      diskText: content.text,
      diskVersion: content.version,
      diskSize: content.size,
      truncated: content.truncated,
      draftText: content.text,
      dirty: false,
      saveError: null,
      conflict: null,
      syncSeq: existing.syncSeq + 1,
    };
    setSession(key, next);
    emitKey(key, false);
    return next;
  }
  const created: FileSession = {
    ws,
    path: normPath,
    diskText: content.text,
    diskVersion: content.version,
    diskSize: content.size,
    truncated: content.truncated,
    draftText: content.text,
    dirty: false,
    saving: false,
    saveError: null,
    savedAt: null,
    conflict: null,
    locked: false,
    pendingLine: null,
    syncSeq: 1,
  };
  setSession(key, created);
  emitKey(key, false);
  return created;
}

/** Explicitly replaces both disk snapshot and active draft (used on user-confirmed reload). */
export function reloadFileSession(ws: string, content: FileContent): FileSession | null {
  if (content.text === null) return null;
  const normPath = normalizeSessionPath(content.path);
  const key = fileKey(ws, normPath);
  const existing = sessions.get(key);
  if (existing?.snapshot) return existing;
  const wasDirty = !!existing?.dirty;
  const next: FileSession = {
    ws,
    path: normPath,
    diskText: content.text,
    diskVersion: content.version,
    diskSize: content.size,
    truncated: content.truncated,
    draftText: content.text,
    dirty: false,
    saving: false,
    saveError: null,
    savedAt: existing?.savedAt ?? null,
    conflict: null,
    locked: existing?.locked ?? false,
    pendingLine: existing?.pendingLine ?? null,
    syncSeq: (existing?.syncSeq ?? 0) + 1,
  };
  setSession(key, next);
  emitKey(key, wasDirty);
  return next;
}

export function setFileDraft(ws: string, path: string, text: string, options?: { syncEditor?: boolean }) {
  const key = fileKey(ws, path);
  const existing = sessions.get(key);
  if (!existing || existing.snapshot) return;
  if (existing.draftText === text && !options?.syncEditor) return;
  const nextDirty = text !== existing.diskText;
  const dirtyChanged = nextDirty !== existing.dirty;
  const next: FileSession = {
    ...existing,
    draftText: text,
    dirty: nextDirty,
    saveError: null,
    ...(options?.syncEditor ? { syncSeq: existing.syncSeq + 1 } : {}),
  };
  setSession(key, next);
  emitKey(key, dirtyChanged);
}

export function discardFileDraft(ws: string, path: string) {
  const key = fileKey(ws, path);
  const existing = sessions.get(key);
  if (!existing || existing.snapshot) return;
  const wasDirty = existing.dirty;
  const next: FileSession = {
    ...existing,
    draftText: existing.diskText,
    dirty: false,
    saveError: null,
    conflict: null,
    syncSeq: existing.syncSeq + 1,
  };
  setSession(key, next);
  emitKey(key, wasDirty);
}

export function toggleFileLock(ws: string, path: string) {
  const key = fileKey(ws, path);
  const existing = sessions.get(key);
  if (!existing || existing.snapshot) return;
  setSession(key, { ...existing, locked: !existing.locked });
  emitKey(key, false);
}

export function requestFileJump(
  ws: string,
  path: string,
  target: {
    line?: number | undefined;
    col?: number | undefined;
    endLine?: number | undefined;
    anchor?: string | undefined;
  },
) {
  const line = target.line != null && Number.isFinite(target.line) ? Math.max(1, Math.floor(target.line)) : undefined;
  const col = target.col != null && Number.isFinite(target.col) ? Math.max(1, Math.floor(target.col)) : undefined;
  const endLine =
    target.endLine != null && Number.isFinite(target.endLine)
      ? Math.max(line ?? 1, Math.floor(target.endLine))
      : undefined;
  const anchor = target.anchor?.trim() || undefined;
  if (line === undefined && !anchor) return;

  const key = fileKey(ws, normalizeSessionPath(path));
  const existing = sessions.get(key);
  const req: FileJumpRequest = {
    ...(line !== undefined ? { line } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(anchor ? { anchor } : {}),
    seq: ++lineSeq,
  };
  if (existing) {
    setSession(key, { ...existing, pendingLine: req });
  } else {
    // Store a lightweight pending jump placeholder until the file finishes hydrating.
    pendingLinesBeforeLoad.delete(key);
    pendingLinesBeforeLoad.set(key, req);
    while (pendingLinesBeforeLoad.size > MAX_PENDING_PRELOAD_LINES) {
      const oldest = pendingLinesBeforeLoad.keys().next().value;
      if (oldest === undefined) break;
      pendingLinesBeforeLoad.delete(oldest);
    }
  }
  emitKey(key, false);
}

export function requestFileLine(
  ws: string,
  path: string,
  line: number,
  extra?: { col?: number | undefined; endLine?: number | undefined },
) {
  requestFileJump(ws, path, { line, ...extra });
}

const pendingLinesBeforeLoad = new Map<string, FileJumpRequest>();

export function takePreloadLine(ws: string, path: string): FileJumpRequest | null {
  const key = fileKey(ws, normalizeSessionPath(path));
  const req = pendingLinesBeforeLoad.get(key) ?? null;
  if (req) pendingLinesBeforeLoad.delete(key);
  return req;
}

export function consumeFileLine(ws: string, path: string, seq: number) {
  const key = fileKey(ws, normalizeSessionPath(path));
  const existing = sessions.get(key);
  if (!existing || existing.pendingLine?.seq !== seq) return;
  setSession(key, { ...existing, pendingLine: null });
  emitKey(key, false);
}

export async function saveFileSession(
  host: HostStore,
  ws: string,
  path: string,
  options?: { force?: boolean },
): Promise<{ ok: true; content: FileContent } | { ok: false; conflict: boolean; error: string }> {
  const key = fileKey(ws, path);
  const current = sessions.get(key);
  if (!current || current.snapshot) return { ok: false, conflict: false, error: "File session unavailable" };
  if (current.saving) return { ok: false, conflict: false, error: "Save already in progress" };

  const textToSave = current.draftText;
  const expectedVersion = options?.force ? undefined : current.diskVersion;
  setSession(key, { ...current, saving: true, saveError: null });
  emitKey(key, false);

  try {
    const saved = await host.client.writeFile(ws, path, textToSave, {
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
    const latest = sessions.get(key);
    if (latest) {
      const stillDirty = latest.draftText !== textToSave;
      const dirtyChanged = stillDirty !== latest.dirty;
      setSession(key, {
        ...latest,
        diskText: saved.text ?? textToSave,
        diskVersion: saved.version,
        diskSize: saved.size,
        truncated: saved.truncated,
        dirty: stillDirty,
        saving: false,
        saveError: null,
        savedAt: Date.now(),
        conflict: null,
      });
      emitKey(key, dirtyChanged);
    }
    if (!isCompanionFsWorkspaceId(ws) && !isHostFsWorkspaceId(ws))
      host.loadWorkspaceChanges(ws, { force: true, silent: true });
    return { ok: true, content: saved };
  } catch (err: unknown) {
    const latest = sessions.get(key);
    const message = err instanceof Error ? err.message : String(err);
    const conflict = err instanceof FileConflictError;
    if (latest) {
      setSession(key, {
        ...latest,
        saving: false,
        saveError: message,
        conflict: conflict ? (err.current ?? latest.conflict) : latest.conflict,
      });
      emitKey(key, false);
    }
    return { ok: false, conflict, error: message };
  }
}

export function clearFileSession(key: string) {
  const wasDirty = !!sessions.get(key)?.dirty;
  const deletedSession = sessions.delete(key);
  pendingLinesBeforeLoad.delete(key);
  if (deletedSession) emitKey(key, wasDirty);
}

export function renameFileSessions(ws: string, from: string, to: string, isDir: boolean) {
  let dirtyChanged = false;
  const affectedKeys = new Set<string>();
  const prefix = `${from}/`;
  const moves: [string, string, FileSession][] = [];
  for (const [key, session] of sessions.entries()) {
    if (session.ws !== ws) continue;
    if (session.path === from) {
      moves.push([key, fileKey(ws, to), { ...session, path: to }]);
    } else if (isDir && session.path.startsWith(prefix)) {
      const nextPath = `${to}/${session.path.slice(prefix.length)}`;
      moves.push([key, fileKey(ws, nextPath), { ...session, path: nextPath }]);
    }
  }
  for (const [oldKey, newKey, nextSession] of moves) {
    if (nextSession.dirty) dirtyChanged = true;
    sessions.delete(oldKey);
    sessions.set(newKey, nextSession);
    const mode = viewModes.get(oldKey);
    if (mode) {
      viewModes.delete(oldKey);
      viewModes.set(newKey, mode);
    }
    const viewState = viewStates.get(oldKey);
    if (viewState) {
      viewStates.delete(oldKey);
      viewStates.set(newKey, viewState);
    }
    affectedKeys.add(oldKey);
    affectedKeys.add(newKey);
  }
  if (affectedKeys.size > 0) emitKeys(affectedKeys, dirtyChanged);
}

export function removeFileSessions(ws: string, path: string, isDir: boolean) {
  let dirtyChanged = false;
  const affectedKeys = new Set<string>();
  const prefix = `${path}/`;
  for (const [key, session] of Array.from(sessions.entries())) {
    if (session.ws !== ws) continue;
    if (session.path === path || (isDir && session.path.startsWith(prefix))) {
      if (session.dirty) dirtyChanged = true;
      sessions.delete(key);
      viewModes.delete(key);
      viewStates.delete(key);
      affectedKeys.add(key);
    }
  }
  if (affectedKeys.size > 0) emitKeys(affectedKeys, dirtyChanged);
}

export function describeDirtyFileKey(key: string): string {
  return wsAndRest(key).rest || key;
}

/** Clears all cached file sessions, view modes and preload line requests (e.g. on Host scope purge/switch). */
export function clearFileSessions(options?: { preserveWindowEdits: boolean }) {
  if (
    sessions.size === 0 &&
    viewModes.size === 0 &&
    viewStates.size === 0 &&
    pendingLinesBeforeLoad.size === 0 &&
    dirtyCache.size === 0
  ) {
    return;
  }
  let hadDirty = false;
  for (const s of sessions.values()) {
    if (s.dirty) {
      hadDirty = true;
      break;
    }
  }
  for (const [key, session] of sessions) {
    if (options?.preserveWindowEdits && (session.dirty || session.snapshot)) continue;
    sessions.delete(key);
  }
  for (const key of viewModes.keys()) if (!sessions.has(key)) viewModes.delete(key);
  for (const key of viewStates.keys()) if (!sessions.has(key)) viewStates.delete(key);
  pendingLinesBeforeLoad.clear();
  dirtyCache.clear();
  emitAll(hadDirty);
}

/** Test helper: clears all in-memory file sessions between isolated test runs. */
export function resetFileSessionsForTest() {
  sessions.clear();
  viewModes.clear();
  viewStates.clear();
  pendingLinesBeforeLoad.clear();
  dirtyCache.clear();
  emitAll(true);
}
