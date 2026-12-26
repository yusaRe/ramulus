// Durable state and the event log. Every state change and the event describing it commit in
// one transaction; subscribers are notified after the commit.
import {
  type AccountPool,
  type AccountPoolMemberHealth,
  type Agent,
  type AgentPendingPreview,
  type AgentProfile,
  type AgentReport,
  type Assignment,
  AutoResumeSettings,
  assignmentReportIds,
  BrowserBackendKind,
  type BrowserHandoffState,
  type BrowserSession,
  type CompanionArtifact,
  type CompanionDelegation,
  type CompanionExecutorSpec,
  type CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryRun,
  type CompanionMemoryStat,
  type CompanionNotificationDelivery,
  type CompanionNotificationRule,
  type CompanionPendingPermission,
  type CompanionPublicMessage,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTraceStreamEvent,
  type CompanionTriggerRule,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  type ComputerAuditEvent,
  type ComputerHandoffState,
  ComputerScope,
  type ComputerSession,
  ComputerSettings,
  type CrossAgentQuestion,
  clampText,
  companionMessagePreview,
  DEFAULT_COMPANION_APPEARANCE,
  DEFAULT_COMPANION_PERSONA,
  DEFAULT_COMPUTER_SETTINGS,
  DEFAULT_LIBRARY_SETTINGS,
  defaultPermissionPrefs,
  EntityAvatar,
  type ExecutorBinding,
  type GitCloneProgressEvent,
  type HistoryIndexStreamEvent,
  type HostCompanionDefaults,
  type HostCredential,
  type HostEvent,
  HostPermissionSettings,
  HostWorktreeDiscoverySettings,
  type Item,
  type LibraryAdoption,
  type LibraryEntry,
  type LibraryResource,
  type LibraryRevisionItem,
  LibrarySettings,
  type McpOAuthStreamEvent,
  NotificationRecord,
  normalizeAssignmentBlockerDetail,
  type PeerHostSummary,
  PermissionPrefs,
  type Project,
  projectAgentPendingPreview,
  type Receipt,
  type SlashCommandsStreamEvent,
  type SoftwareStreamEvent,
  type Spec,
  type StreamDelta,
  sanitizeAutoResumeSettings,
  sanitizeHostWorktreeDiscoverySettings,
  type Turn,
  type TurnUsage,
  toCompanionSummary,
  trimAndClampText,
  UserPreferencesDocument,
  UserPreferencesPatch,
  type Workspace,
  type WorkspaceChangesStreamEvent,
  WorktreeBootstrapSettings,
  type WorktreeDiscoveryStreamEvent,
  type WorktreeOperation,
} from "@ramulus/core";
import type {
  AgentRuntimeStore,
  CommandStore,
  CompanionDelegationDirection,
  CompanionMessagesDelta,
  CompanionMessagesPage,
  CompanionMessagesQuery,
  CompanionPublishOpRecord,
  ExecutorEventStore,
  NativeAppliedRecord,
  WorkspaceDetails,
} from "../application/ports.ts";
import type { Db } from "./db.ts";
import { type CorruptRowReporter, safeParseStoredJson, safeParseStoredRow, safeParseStoredRows } from "./safe-json.ts";

const HOST_AUTO_RESUME_KV_KEY = "host.auto_resume";
const HOST_PERMISSION_SETTINGS_KV_KEY = "host.permission_settings";
const HOST_WORKTREE_DISCOVERY_KV_KEY = "host.worktree_discovery";

// Host-authoritative policy (`autoResume`) and device-local UI/hardware/notification keys must never
// persist into cross-device portable `user_preferences`, even if submitted by an older client.
const NON_PORTABLE_PREFERENCE_KEYS = new Set<string>([
  "autoResume",
  "permissions",
  "appearance",
  "locale",
  "notifications",
  "shortcuts",
  "openMode",
  "sendKey",
  "zoom",
  "glass",
  "darkGlass",
  "textScale",
  "cornerFit",
  "fontSmoothing",
  "hapticsEnabled",
  "scrollDismissKeyboard",
  "showConnectionTips",
  "tabRows",
  "syncEnabled",
  "syncHostId",
  "draftSyncEnabled",
  "prefsUpdatedAt",
  "prefsSyncRevision",
  "prefsSyncHostId",
  "prefsSyncAcknowledgedAt",
  "prefsSyncNeedsReview",
]);

function stripNonPortablePreferenceKeys(data: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (!NON_PORTABLE_PREFERENCE_KEYS.has(key)) cleaned[key] = value;
  }
  return cleaned;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** Non-enumerable symbol attaching the already-serialized event JSON from `Repo.write()` for zero-restringify SSE framing. */
export const RAW_EVENT_JSON = Symbol.for("@ramulus/host/rawEventJson");

export type NewEvent = DistributiveOmit<HostEvent, "seq">;
export type EphemeralEvent =
  | StreamDelta
  | SoftwareStreamEvent
  | SlashCommandsStreamEvent
  | WorkspaceChangesStreamEvent
  | WorktreeDiscoveryStreamEvent
  | HistoryIndexStreamEvent
  | McpOAuthStreamEvent
  | GitCloneProgressEvent
  | CompanionStreamPhase
  | CompanionTraceStreamEvent;
export type Listener = (e: HostEvent | EphemeralEvent) => void;

export interface HistoryIndexerHook {
  onAgentSaved?(agent: Agent): void;
  onItemSaved?(item: Item): void;
  onItemsSaved?(items: readonly Item[]): void;
  onItemDeleted?(agentId: string, itemId: string): void;
}

export interface AgentUsageTotal {
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
}

export interface TurnsWindowResult {
  turns: Turn[];
  hasMore: boolean;
  oldestTurnIndex: number | null;
  hasNewer: boolean;
  newestTurnIndex: number | null;
}

type DataRow = { data: string };

function supportedComputerSession(session: ComputerSession): boolean {
  return (
    (session.target?.kind === "display" || session.target?.kind === "window") &&
    !("ownedVirtualDisplayId" in session && session.ownedVirtualDisplayId != null)
  );
}

function supportedBrowserSession(session: BrowserSession): boolean {
  return BrowserBackendKind.safeParse(session.backend).success;
}

function readComputerSettings(raw: unknown): ComputerSettings {
  if (!raw || typeof raw !== "object") return DEFAULT_COMPUTER_SETTINGS;
  const isolation = "isolation" in raw && raw.isolation && typeof raw.isolation === "object" ? raw.isolation : {};
  const safety = "safety" in raw && raw.safety && typeof raw.safety === "object" ? raw.safety : {};
  const needsReview =
    ("mode" in isolation && isolation.mode === "virtual_display") ||
    ("scopeMode" in safety && safety.scopeMode === "virtual_display_only");
  const parsed = ComputerSettings.safeParse(
    needsReview
      ? {
          ...raw,
          isolation: { mode: "background_only" },
          safety: { ...safety, scopeMode: "disabled" },
        }
      : raw,
  );
  if (parsed.success) return parsed.data;
  return needsReview ? ComputerSettings.parse({ safety: { scopeMode: "disabled" } }) : DEFAULT_COMPUTER_SETTINGS;
}

interface ProjectRow {
  id: string;
  name: string;
  personal: number;
  group_key: string | null;
  avatar: string | null;
  worktree_bootstrap?: string | null;
  created_at: number;
}

interface WorkspaceRow {
  id: string;
  project_id: string;
  host_id: string;
  name: string;
  path: string;
  role: string | null;
  origin_workspace_id: string | null;
  created_by_agent_id?: string | null;
  linked_agent_id?: string | null;
  base_ref: string | null;
  avatar: string | null;
  worktree_bootstrap?: string | null;
  archived: number;
  created_at: number;
}

function parseStoredAvatar(raw: string | null | undefined): EntityAvatar | null {
  if (!raw) return null;
  try {
    const parsed = EntityAvatar.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function itemIndexStatus(item: Item): string | null {
  switch (item.kind) {
    case "agent_message":
    case "reasoning":
      return item.streaming ? "streaming" : null;
    case "tool_call":
    case "subagent":
    case "permission_request":
    case "question":
    case "follow_up":
    case "worktree_op":
    case "delegation":
    case "agent_report":
    case "cross_question":
    case "computer_activity":
      return item.status;
    case "carried_context":
      return item.deliveryStatus;
    default:
      return null;
  }
}

function agentSeqOwner(event: NewEvent): string | null {
  switch (event.type) {
    case "turn.upserted":
      return event.turn.agentId;
    case "item.upserted":
      return event.item.agentId;
    case "item.removed":
      return event.agentId;
    case "turn.usage.updated":
      return event.usage.agentId;
    default:
      return null;
  }
}

export class Repo implements CommandStore, AgentRuntimeStore, ExecutorEventStore {
  readonly db: Db;
  private readonly readWorkspaceDetails: WorkspaceDetails;
  private readonly invalidateWorkspaceDetails: ((path?: string) => void) | null;
  private readonly listeners = new Set<Listener>();
  private historyHook: HistoryIndexerHook | null = null;
  private vaultEnricher: ((credentials: HostCredential[]) => HostCredential[]) | null = null;
  private corruptRowReporter: CorruptRowReporter | null = null;
  private pending: { events: NewEvent[]; afterCommit: (() => void)[] } | null = null;
  private publishQueue: Array<HostEvent | EphemeralEvent> = [];
  private publishHead = 0;
  private drainingPublish = false;
  private afterCommitDepth = 0;
  private cachedLibrary: LibraryEntry[] | null = null;
  private cachedLibraryById: Map<string, LibraryEntry> | null = null;
  private cachedLibrarySettings: LibrarySettings | null = null;
  private cachedWorktreeDiscoverySettings: HostWorktreeDiscoverySettings | null = null;

  constructor(
    db: Db,
    readWorkspaceDetails: WorkspaceDetails,
    corruptRowReporter?: CorruptRowReporter,
    invalidateWorkspaceDetails?: (path?: string) => void,
  ) {
    this.db = db;
    this.readWorkspaceDetails = readWorkspaceDetails;
    this.corruptRowReporter = corruptRowReporter ?? null;
    this.invalidateWorkspaceDetails = invalidateWorkspaceDetails ?? null;
  }

  setCorruptRowReporter(reporter: CorruptRowReporter | null): void {
    this.corruptRowReporter = reporter;
  }

  private readonly onCorruptRow: CorruptRowReporter = (table, detail) => {
    if (this.corruptRowReporter) {
      this.corruptRowReporter(table, detail);
    } else {
      console.warn(`[repo] Skipping malformed JSON row in ${table}: ${detail}`);
    }
  };

  private parseRow<T>(row: DataRow | undefined | null, table: string, normalize?: (value: T) => T): T | null {
    return safeParseStoredRow<T>(row, table, this.onCorruptRow, normalize);
  }

  private parseRows<T>(rows: readonly DataRow[], table: string, normalize?: (value: T) => T): T[] {
    return safeParseStoredRows<T>(rows, table, this.onCorruptRow, normalize);
  }

  private parseJson<T>(raw: string, table: string): T | null {
    return safeParseStoredJson<T>(raw, table, this.onCorruptRow);
  }

  setHistoryIndexerHook(hook: HistoryIndexerHook | null): void {
    this.historyHook = hook;
  }

  setVaultCredentialsEnricher(enricher: ((credentials: HostCredential[]) => HostCredential[]) | null): void {
    this.vaultEnricher = enricher;
  }

  private enrichedVaultCredentials(): HostCredential[] {
    const raw = this.vaultCredentials();
    return this.vaultEnricher ? this.vaultEnricher(raw) : raw;
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /**
   * Runs `fn` in a transaction; events emitted inside are appended to the log and published in
   * strictly monotonic commit/seq order after `afterCommit` hooks install in-memory state.
   */
  write<T>(fn: () => T): T {
    if (this.pending) return fn();
    const pending = { events: [] as NewEvent[], afterCommit: [] as (() => void)[] };
    this.pending = pending;
    let committed: HostEvent[] = [];
    let result: T;
    try {
      result = this.db.transaction(() => {
        const r = fn();
        const insert = this.db.stmt<[string]>("INSERT INTO events (data) VALUES (?)");
        const updateAgentSeq = this.db.stmt<[number, string]>("UPDATE agents SET last_seq = ? WHERE id = ?");
        const latestAgentSeq = new Map<string, number>();
        committed = pending.events.map((e) => {
          const json = JSON.stringify(e);
          const seq = Number(insert.run(json).lastInsertRowid);
          const owner = agentSeqOwner(e);
          if (owner) latestAgentSeq.set(owner, seq);
          const ev = { ...e, seq } as HostEvent;
          Object.defineProperty(ev, RAW_EVENT_JSON, { value: json, enumerable: false });
          return ev;
        });
        for (const [agentId, seq] of latestAgentSeq) {
          updateAgentSeq.run(seq, agentId);
        }
        return r;
      })();
    } catch (error) {
      // Clear memoized read caches on transaction rollback so uncommitted state can never linger.
      this.cachedLibrary = null;
      this.cachedLibraryById = null;
      this.cachedLibrarySettings = null;
      throw error;
    } finally {
      this.pending = null;
    }
    // Enqueue committed events before running afterCommit hooks so nested Repo.write() calls
    // (e.g. notifications.record inside onTurnFinished/onAgentStateChanged) or subscriber writes
    // always queue behind these lower-seq events and can never publish out of seq order.
    if (committed.length > 0) {
      this.publishQueue.push(...committed);
    }
    this.afterCommitDepth++;
    try {
      for (const hook of pending.afterCommit) {
        try {
          hook();
        } catch (err) {
          console.error("[repo] afterCommit hook failed:", err);
        }
      }
    } finally {
      this.afterCommitDepth--;
      if (this.afterCommitDepth === 0) {
        this.drainPublishQueue();
      }
    }
    return result;
  }

  /** Installs in-memory state or schedules work once the enclosing write has committed. */
  afterCommit(fn: () => void) {
    if (!this.pending) throw new Error("afterCommit outside of Repo.write");
    this.pending.afterCommit.push(fn);
  }

  private emit(e: NewEvent) {
    if (!this.pending) throw new Error("emit outside of Repo.write");
    this.pending.events.push(e);
  }

  schedulingChanged(event: Extract<NewEvent, { type: "schedule.upserted" | "run.upserted" }>) {
    this.emit(event);
  }

  terminalChanged(event: Extract<NewEvent, { type: "terminal.upserted" | "terminal.removed" }>) {
    this.write(() => this.emit(event));
  }

  private drainPublishQueue() {
    if (this.drainingPublish) return;
    this.drainingPublish = true;
    try {
      while (this.publishHead < this.publishQueue.length) {
        const event = this.publishQueue[this.publishHead++];
        if (this.publishHead >= 64 && this.publishHead * 2 >= this.publishQueue.length) {
          this.publishQueue = this.publishQueue.slice(this.publishHead);
          this.publishHead = 0;
        }
        if (event) this.publish(event);
      }
      this.publishQueue.length = 0;
      this.publishHead = 0;
    } finally {
      if (this.publishHead >= this.publishQueue.length) {
        this.publishQueue.length = 0;
        this.publishHead = 0;
      }
      this.drainingPublish = false;
    }
  }

  private publish(e: HostEvent | EphemeralEvent) {
    for (const listener of this.listeners) {
      try {
        listener(e);
      } catch (err) {
        console.error("[repo] event subscriber failed:", err);
      }
    }
  }

  /** Ephemeral streaming delta or software status frame; not logged to SQLite. */
  delta(d: EphemeralEvent) {
    this.publishQueue.push(d);
    if (this.afterCommitDepth === 0) {
      this.drainPublishQueue();
    }
  }

  library(): LibraryEntry[] {
    if (!this.cachedLibrary) {
      const rows = this.db.stmt<[], DataRow>("SELECT data FROM library_entries ORDER BY created_at, id").all();
      const entries = this.parseRows<LibraryEntry>(rows, "library_entries");
      this.cachedLibrary = entries;
      this.cachedLibraryById = new Map(entries.map((entry) => [entry.id, entry]));
    }
    return [...this.cachedLibrary];
  }

  libraryEntry(id: string): LibraryEntry | null {
    if (this.cachedLibraryById) {
      return this.cachedLibraryById.get(id) ?? null;
    }
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM library_entries WHERE id = ?").get(id);
    return this.parseRow<LibraryEntry>(row, "library_entries");
  }

  saveLibraryEntry(entry: LibraryEntry) {
    this.db
      .stmt<[string, number, string]>(
        "INSERT INTO library_entries (id, created_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(entry.id, entry.createdAt, JSON.stringify(entry));
    this.cachedLibrary = null;
    this.cachedLibraryById = null;
    this.saveLibraryEntryRevision(entry.id, entry.revision, entry.resource);
    this.emit({ type: "library.upserted", entry });
  }

  deleteLibraryEntry(id: string) {
    this.db.stmt<[string]>("DELETE FROM library_entries WHERE id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM library_entry_revisions WHERE entry_id = ?").run(id);
    this.cachedLibrary = null;
    this.cachedLibraryById = null;
    this.emit({ type: "library.removed", entryId: id });
  }

  libraryEntryRevision(entryId: string, revision: number): LibraryResource | null {
    const row = this.db
      .stmt<[string, number], DataRow>("SELECT data FROM library_entry_revisions WHERE entry_id = ? AND revision = ?")
      .get(entryId, revision);
    return this.parseRow<LibraryResource>(row, "library_entry_revisions");
  }

  listLibraryEntryRevisions(entryId: string): LibraryRevisionItem[] {
    const rows = this.db
      .stmt<[string], { revision: number; data: string }>(
        "SELECT revision, data FROM library_entry_revisions WHERE entry_id = ? ORDER BY revision DESC",
      )
      .all(entryId);
    const out: LibraryRevisionItem[] = [];
    for (const row of rows) {
      const resource = this.parseJson<LibraryResource>(row.data, "library_entry_revisions");
      if (resource) out.push({ revision: row.revision, resource });
    }
    return out;
  }

  saveLibraryEntryRevision(entryId: string, revision: number, resource: LibraryResource) {
    this.db
      .stmt<[string, number, string]>(
        "INSERT INTO library_entry_revisions (entry_id, revision, data) VALUES (?, ?, ?) ON CONFLICT(entry_id, revision) DO UPDATE SET data = excluded.data",
      )
      .run(entryId, revision, JSON.stringify(resource));
  }

  userPreferences(): UserPreferencesDocument | null {
    const row = this.db
      .stmt<[], { updated_at: number; data: string }>("SELECT updated_at, data FROM user_preferences WHERE slot = 1")
      .get();
    if (!row) return null;
    try {
      const parsed = UserPreferencesDocument.safeParse(JSON.parse(row.data));
      if (!parsed.success) return null;
      return {
        version: 1,
        updatedAt: parsed.data.updatedAt,
        revision: parsed.data.revision ?? 1,
        data: stripNonPortablePreferenceKeys(parsed.data.data),
      };
    } catch {
      return null;
    }
  }

  saveUserPreferences(doc: UserPreferencesDocument): UserPreferencesDocument {
    const parsed = UserPreferencesDocument.parse(doc);
    const existing = this.userPreferences();
    const saved: UserPreferencesDocument = {
      version: 1,
      updatedAt: Math.max(parsed.updatedAt, existing?.updatedAt ?? 0),
      revision: (existing?.revision ?? 0) + 1,
      data: stripNonPortablePreferenceKeys(parsed.data),
    };
    this.db
      .stmt<[number, string]>(
        "INSERT INTO user_preferences (slot, updated_at, data) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(saved.updatedAt, JSON.stringify(saved));
    this.emit({ type: "preferences.updated", preferences: saved });
    return saved;
  }

  patchUserPreferences(patch: UserPreferencesPatch): UserPreferencesDocument {
    const parsed = UserPreferencesPatch.parse(patch);
    const existing = this.userPreferences();
    const cleanedPatch = stripNonPortablePreferenceKeys(parsed.data);
    const saved: UserPreferencesDocument = {
      version: 1,
      updatedAt: Math.max(parsed.updatedAt, existing?.updatedAt ?? 0),
      revision: (existing?.revision ?? 0) + 1,
      data: { ...(existing?.data ?? {}), ...cleanedPatch },
    };
    this.db
      .stmt<[number, string]>(
        "INSERT INTO user_preferences (slot, updated_at, data) VALUES (1, ?, ?) ON CONFLICT(slot) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data",
      )
      .run(saved.updatedAt, JSON.stringify(saved));
    this.emit({ type: "preferences.updated", preferences: saved });
    return saved;
  }

  permissionSettings(): HostPermissionSettings {
    const stored = HostPermissionSettings.safeParse(this.getKv(HOST_PERMISSION_SETTINGS_KV_KEY));
    return stored.success ? stored.data : { revision: 0, prefs: defaultPermissionPrefs() };
  }

  savePermissionSettings(prefs: PermissionPrefs): HostPermissionSettings {
    const settings = HostPermissionSettings.parse({ revision: this.permissionSettings().revision + 1, prefs });
    this.setKv(HOST_PERMISSION_SETTINGS_KV_KEY, settings);
    this.emit({ type: "host.permissions.updated", settings });
    return settings;
  }

  migrateLegacyPermissionSettings(): void {
    try {
      if (this.getKv(HOST_PERMISSION_SETTINGS_KV_KEY) !== null) return;
      const row = this.db.stmt<[], DataRow>("SELECT data FROM user_preferences WHERE slot = 1").get();
      if (!row) return;
      const doc = JSON.parse(row.data) as { data?: { permissions?: unknown } } | null;
      const prefs = PermissionPrefs.omit({ confirmedFullWorkspaces: true }).safeParse(doc?.data?.permissions);
      if (prefs.success) this.write(() => this.savePermissionSettings({ ...prefs.data, confirmedFullWorkspaces: {} }));
    } catch {
      // Permission preferences are optional during startup.
    }
  }

  autoResumeSettings(): AutoResumeSettings {
    const stored = this.getKv<unknown>(HOST_AUTO_RESUME_KV_KEY);
    if (stored !== null) return sanitizeAutoResumeSettings(stored);
    // Seamless fallback to any pre-decoupling legacy autoResume entry in user_preferences.
    const row = this.db.stmt<[], { data: string }>("SELECT data FROM user_preferences WHERE slot = 1").get();
    if (row) {
      try {
        const raw = JSON.parse(row.data) as { data?: { autoResume?: unknown } };
        if (raw?.data?.autoResume !== undefined) {
          return sanitizeAutoResumeSettings(raw.data.autoResume);
        }
      } catch {
        // Ignore malformed legacy payload.
      }
    }
    return sanitizeAutoResumeSettings(null);
  }

  saveAutoResumeSettings(settings: AutoResumeSettings): AutoResumeSettings {
    const parsed = AutoResumeSettings.parse(settings);
    this.setKv(HOST_AUTO_RESUME_KV_KEY, parsed);
    this.emit({ type: "host.autoResume.updated", settings: parsed });
    return parsed;
  }

  worktreeDiscoverySettings(): HostWorktreeDiscoverySettings {
    if (this.cachedWorktreeDiscoverySettings) return this.cachedWorktreeDiscoverySettings;
    const stored = this.getKv<unknown>(HOST_WORKTREE_DISCOVERY_KV_KEY);
    const parsed = sanitizeHostWorktreeDiscoverySettings(stored);
    this.cachedWorktreeDiscoverySettings = parsed;
    return parsed;
  }

  saveWorktreeDiscoverySettings(settings: HostWorktreeDiscoverySettings): HostWorktreeDiscoverySettings {
    const parsed = sanitizeHostWorktreeDiscoverySettings(HostWorktreeDiscoverySettings.parse(settings));
    this.setKv(HOST_WORKTREE_DISCOVERY_KV_KEY, parsed);
    this.cachedWorktreeDiscoverySettings = parsed;
    this.emit({ type: "host.worktreeDiscovery.updated", settings: parsed });
    return parsed;
  }

  private parseNotificationRow(raw: string): NotificationRecord | null {
    const parsed = this.parseJson<NotificationRecord>(raw, "notifications");
    if (
      !parsed ||
      typeof parsed.id !== "string" ||
      typeof parsed.kind !== "string" ||
      typeof parsed.title !== "string" ||
      typeof parsed.createdAt !== "number"
    ) {
      return null;
    }
    return parsed;
  }

  notifications(opts: { limit?: number; unreadOnly?: boolean; includeDismissed?: boolean } = {}): NotificationRecord[] {
    const limit = Math.max(1, Math.min(500, Math.trunc(opts.limit ?? 200)));
    const where: string[] = [];
    if (!opts.includeDismissed) where.push("dismissed_at IS NULL");
    if (opts.unreadOnly) where.push("read_at IS NULL");
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .stmt<[number], DataRow>(
        `SELECT data FROM notifications ${clause} ORDER BY updated_at DESC, created_at DESC LIMIT ?`,
      )
      .all(limit);
    const out: NotificationRecord[] = [];
    for (const row of rows) {
      const parsed = this.parseNotificationRow(row.data);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  notification(id: string): NotificationRecord | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM notifications WHERE id = ?").get(id);
    return row ? this.parseNotificationRow(row.data) : null;
  }

  activeUnreadNotificationByGroup(groupKey: string): NotificationRecord | null {
    // Unary `+` keeps SQLite on the selective `notifications_group(group_key)` index instead of scanning all unread rows.
    const row = this.db
      .stmt<[string], DataRow>(
        "SELECT data FROM notifications WHERE group_key = ? AND +read_at IS NULL AND +dismissed_at IS NULL ORDER BY updated_at DESC LIMIT 1",
      )
      .get(groupKey);
    return row ? this.parseNotificationRow(row.data) : null;
  }

  saveNotification(record: NotificationRecord): NotificationRecord {
    const clean = NotificationRecord.parse(record);
    this.db
      .stmt<
        [
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          number,
          number,
          number | null,
          number | null,
          string,
        ]
      >(
        `INSERT INTO notifications (
          id, kind, priority, workspace_id, agent_id, companion_id, group_key,
          created_at, updated_at, read_at, dismissed_at, data
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          priority = excluded.priority,
          workspace_id = excluded.workspace_id,
          agent_id = excluded.agent_id,
          companion_id = excluded.companion_id,
          group_key = excluded.group_key,
          updated_at = excluded.updated_at,
          read_at = excluded.read_at,
          dismissed_at = excluded.dismissed_at,
          data = excluded.data`,
      )
      .run(
        clean.id,
        clean.kind,
        clean.priority,
        clean.workspaceId,
        clean.agentId,
        clean.companionId,
        clean.groupKey,
        clean.createdAt,
        clean.updatedAt,
        clean.readAt,
        clean.dismissedAt,
        JSON.stringify(clean),
      );
    this.emit({ type: "notification.upserted", notification: clean });
    return clean;
  }

  deleteNotifications(ids: readonly string[]): string[] {
    const cleanIds = [...new Set(ids.filter((id) => typeof id === "string" && id.length > 0))];
    if (cleanIds.length === 0) return [];
    const stmt = this.db.stmt<[string]>("DELETE FROM notifications WHERE id = ?");
    const removed: string[] = [];
    for (const id of cleanIds) {
      if (stmt.run(id).changes > 0) removed.push(id);
    }
    if (removed.length > 0) {
      this.emit({ type: "notifications.cleared", ids: removed });
    }
    return removed;
  }

  pruneNotifications(keep = 200): string[] {
    const cap = Math.max(20, Math.trunc(keep));
    const overflow = this.db
      .stmt<[number], { id: string }>(
        "SELECT id FROM notifications ORDER BY CASE WHEN dismissed_at IS NULL THEN 0 ELSE 1 END, updated_at DESC LIMIT -1 OFFSET ?",
      )
      .all(cap)
      .map((row) => row.id);
    if (overflow.length === 0) return [];
    return this.deleteNotifications(overflow);
  }

  librarySettings(): LibrarySettings {
    if (this.cachedLibrarySettings) return this.cachedLibrarySettings;
    const row = this.db.stmt<[], DataRow>("SELECT data FROM library_settings WHERE id = 1").get();
    if (!row) {
      this.cachedLibrarySettings = DEFAULT_LIBRARY_SETTINGS;
      return DEFAULT_LIBRARY_SETTINGS;
    }
    const raw = this.parseJson<unknown>(row.data, "library_settings");
    const parsed = raw ? LibrarySettings.safeParse(raw) : null;
    const resolved = parsed?.success ? parsed.data : DEFAULT_LIBRARY_SETTINGS;
    this.cachedLibrarySettings = resolved;
    return resolved;
  }

  saveLibrarySettings(settings: LibrarySettings) {
    const clean = LibrarySettings.parse(settings);
    this.db
      .stmt<[string]>(
        "INSERT INTO library_settings (id, data) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(JSON.stringify(clean));
    this.cachedLibrarySettings = clean;
    this.emit({ type: "library.settings.updated", settings: clean });
  }

  nativeApplied(executor?: string): NativeAppliedRecord[] {
    const rows = executor
      ? this.db
          .stmt<[string], DataRow>(
            "SELECT data FROM library_native_applied WHERE executor = ? ORDER BY kind, entry_key",
          )
          .all(executor)
      : this.db.stmt<[], DataRow>("SELECT data FROM library_native_applied ORDER BY executor, kind, entry_key").all();
    return this.parseRows<NativeAppliedRecord>(rows, "library_native_applied");
  }

  saveNativeApplied(record: NativeAppliedRecord) {
    this.db
      .stmt<[string, string, string, string, string]>(
        "INSERT INTO library_native_applied (id, executor, kind, entry_key, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET executor = excluded.executor, kind = excluded.kind, entry_key = excluded.entry_key, data = excluded.data",
      )
      .run(record.id, record.executor, record.kind, record.entryKey, JSON.stringify(record));
  }

  deleteNativeApplied(id: string) {
    this.db.stmt<[string]>("DELETE FROM library_native_applied WHERE id = ?").run(id);
  }

  saveLibraryAdoption(agentId: string, library: LibraryAdoption) {
    this.db
      .stmt<[string, string]>(
        "INSERT INTO library_adoptions (agent_id, data) VALUES (?, ?) ON CONFLICT(agent_id) DO UPDATE SET data = excluded.data",
      )
      .run(agentId, JSON.stringify(library));
  }

  libraryAdoption(agentId: string): LibraryAdoption | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM library_adoptions WHERE agent_id = ?").get(agentId);
    return this.parseRow<LibraryAdoption>(row, "library_adoptions");
  }

  /** Select only revision evidence for one entry. Do not load all captured prompts into the operator process. */
  libraryAdopters(entryId: string) {
    type Row = {
      agentId: string;
      revision: number;
      profileId: string | null;
      adoptedAt: number | null;
      pending: number | null;
    };
    return this.db
      .stmt<[string, string], Row>(`
      SELECT a.agent_id AS agentId, e.value AS revision, NULL AS profileId,
        json_extract(a.data,'$.adoptedAt') AS adoptedAt,json_extract(a.data,'$.promptContextRefreshPending') AS pending
        FROM library_adoptions a,json_each(a.data,'$.entryRevisions') e
        WHERE json_valid(a.data) AND e.key=? AND e.type='integer'
      UNION ALL
      SELECT a.agent_id AS agentId, e.value AS revision,json_extract(p.value,'$.profileId') AS profileId,
        json_extract(a.data,'$.adoptedAt') AS adoptedAt,json_extract(a.data,'$.promptContextRefreshPending') AS pending
        FROM library_adoptions a,json_each(a.data,'$.accountAdditions') p,json_each(p.value,'$.entryRevisions') e
        WHERE json_valid(a.data) AND e.key=? AND e.type='integer'
    `)
      .all(entryId, entryId);
  }

  deleteLibraryAdoption(agentId: string) {
    this.db.stmt<[string]>("DELETE FROM library_adoptions WHERE agent_id = ?").run(agentId);
  }

  lastSeq(): number {
    return (this.db.stmt<[], { s: number }>("SELECT coalesce(max(seq), 0) AS s FROM events").get() as { s: number }).s;
  }

  /** Smallest seq a client may resume from (events before it were pruned). */
  oldestResumableSeq(): number {
    const row = this.db.stmt<[], { s: number | null }>("SELECT min(seq) AS s FROM events").get() as {
      s: number | null;
    };
    return row.s === null ? this.lastSeq() : row.s - 1;
  }

  eventsSince(seq: number): HostEvent[] {
    const out: HostEvent[] = [];
    for (const r of this.eventsSinceRaw(seq)) {
      const parsed = this.parseJson<Record<string, unknown>>(r.data, "events");
      if (parsed) out.push({ ...parsed, seq: r.seq } as HostEvent);
    }
    return out;
  }

  // Drain the SQLite iterator synchronously before yielding to the network. Always
  // return the first event even if it alone exceeds the target, so cursors advance.
  replayBatch(since: number, through: number, limit: number, maxBytes: number) {
    const rows: { seq: number; data: string }[] = [];
    let bytes = 0;
    for (const row of this.db
      .stmt<[number, number, number], { seq: number; data: string }>(
        "SELECT seq, data FROM events WHERE seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
      )
      .iterate(since, through, limit)) {
      rows.push(row);
      bytes += Buffer.byteLength(row.data);
      if (bytes >= maxBytes) break;
    }
    return rows;
  }

  eventsSinceRaw(seq: number, limit?: number): Array<{ seq: number; data: string }> {
    if (limit !== undefined && Number.isFinite(limit) && limit > 0) {
      return this.db
        .stmt<[number, number], { seq: number; data: string }>(
          "SELECT seq, data FROM events WHERE seq > ? ORDER BY seq LIMIT ?",
        )
        .all(seq, Math.trunc(limit));
    }
    return this.db
      .stmt<[number], { seq: number; data: string }>("SELECT seq, data FROM events WHERE seq > ? ORDER BY seq")
      .all(seq);
  }

  pruneEvents(keep: number, maxBytes = 32 * 1024 * 1024, minKeep = 500) {
    this.db.stmt<[number]>("DELETE FROM events WHERE seq <= (SELECT max(seq) FROM events) - ?").run(keep);
    if (maxBytes <= 0) return;
    const stats = this.db
      .stmt<[], { total_bytes: number; row_count: number }>(
        "SELECT COALESCE(SUM(length(CAST(data AS BLOB))), 0) AS total_bytes, count(*) AS row_count FROM events",
      )
      .get();
    if (!stats || stats.total_bytes <= maxBytes || stats.row_count <= minKeep) return;
    const rows = this.db
      .stmt<[], { seq: number; bytes: number }>(
        "SELECT seq, length(CAST(data AS BLOB)) AS bytes FROM events ORDER BY seq DESC",
      )
      .all();
    let accBytes = 0;
    let keepFromSeq: number | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row) continue;
      accBytes += row.bytes;
      if (i >= minKeep && accBytes > maxBytes) {
        keepFromSeq = row.seq;
        break;
      }
    }
    if (keepFromSeq !== null) {
      this.db.stmt<[number]>("DELETE FROM events WHERE seq <= ?").run(keepFromSeq);
    }
  }

  /** Reads only the first nonblank user and assistant message text for native title generation without loading full items. */
  firstAgentMessagePair(agentId: string): { userText: string | null; assistantText: string | null } {
    const pick = (kind: "user_message" | "agent_message"): string | null => {
      const rows = this.db
        .stmt<[string, string], { data: string }>(
          `SELECT i.data
             FROM items i
             LEFT JOIN turns t ON t.id = i.turn_id
            WHERE i.agent_id = ? AND i.kind = ?
            ORDER BY COALESCE(t.idx, 0) ASC, json_extract(i.data, '$.order') ASC
            LIMIT 8`,
        )
        .all(agentId, kind);
      for (const row of rows) {
        try {
          const item = JSON.parse(row.data) as Item;
          if ((item.kind === "user_message" || item.kind === "agent_message") && item.text.trim().length > 0) {
            return item.text;
          }
        } catch {
          // Ignore malformed rows
        }
      }
      return null;
    };
    return {
      userText: pick("user_message"),
      assistantText: pick("agent_message"),
    };
  }

  // ── projects ──
  private parseWorktreeBootstrap(raw: string | null | undefined): Project["worktreeBootstrap"] {
    if (!raw) return null;
    try {
      const parsed = WorktreeBootstrapSettings.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
  private toProject(r: ProjectRow): Project {
    const worktreeBootstrap = this.parseWorktreeBootstrap(r.worktree_bootstrap);
    return {
      id: r.id,
      name: r.name,
      personal: !!r.personal,
      ...(typeof r.group_key === "string" ? { groupKey: r.group_key } : { groupKey: null }),
      avatar: parseStoredAvatar(r.avatar),
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      createdAt: r.created_at,
    };
  }
  projects(): Project[] {
    return this.db
      .stmt<[], ProjectRow>("SELECT * FROM projects ORDER BY created_at")
      .all()
      .map((r) => this.toProject(r));
  }
  project(id: string): Project | null {
    const r = this.db.stmt<[string], ProjectRow>("SELECT * FROM projects WHERE id = ?").get(id);
    return r ? this.toProject(r) : null;
  }
  saveProject(p: Project) {
    const avatarJson = p.avatar ? JSON.stringify(p.avatar) : null;
    const bootstrapJson = p.worktreeBootstrap ? JSON.stringify(p.worktreeBootstrap) : null;
    const normalized: Project = {
      ...p,
      groupKey: p.groupKey ?? null,
      avatar: p.avatar ?? null,
      ...(p.worktreeBootstrap ? { worktreeBootstrap: p.worktreeBootstrap } : {}),
    };
    this.db
      .stmt<[string, string, number, string | null, string | null, string | null, number]>(
        "INSERT INTO projects (id, name, personal, group_key, avatar, worktree_bootstrap, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, group_key = excluded.group_key, avatar = excluded.avatar, worktree_bootstrap = excluded.worktree_bootstrap",
      )
      .run(
        normalized.id,
        normalized.name,
        normalized.personal ? 1 : 0,
        normalized.groupKey ?? null,
        avatarJson,
        bootstrapJson,
        normalized.createdAt,
      );
    this.emit({ type: "project.upserted", project: normalized });
  }
  deleteProject(id: string): {
    deletedWorkspaceIds: string[];
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedSpecIds: string[];
  } {
    const wsRows = this.db
      .stmt<[string], { id: string }>("SELECT id FROM workspaces WHERE project_id = ? ORDER BY created_at DESC")
      .all(id);
    const deletedWorkspaceIds: string[] = [];
    const deletedAgentIds: string[] = [];
    const deletedScheduleIds: string[] = [];
    const deletedSpecIds: string[] = [];

    for (const row of wsRows) {
      const res = this.deleteWorkspace(row.id);
      deletedWorkspaceIds.push(row.id);
      deletedAgentIds.push(...res.deletedAgentIds);
      deletedScheduleIds.push(...res.deletedScheduleIds);
      deletedSpecIds.push(...res.deletedSpecIds);
    }

    const projectSpecRows = this.db.stmt<[string], { id: string }>("SELECT id FROM specs WHERE project_id = ?").all(id);
    for (const row of projectSpecRows) {
      this.deleteSpec(row.id);
      deletedSpecIds.push(row.id);
    }

    this.db.stmt<[string]>("DELETE FROM executor_bindings WHERE scope_kind = 'project' AND scope_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM projects WHERE id = ?").run(id);
    this.emit({ type: "project.deleted", projectId: id });
    return {
      deletedWorkspaceIds,
      deletedAgentIds,
      deletedScheduleIds,
      deletedSpecIds,
    };
  }

  private deleteConvFtsForAgent(agentId: string) {
    const rows = this.db
      .stmt<[string], { rowid: number; has_primary: number; has_aux: number }>(
        "SELECT rowid, has_primary, has_aux FROM conv_fts_docs WHERE agent_id = ?",
      )
      .all(agentId);
    if (rows.length === 0) return;
    try {
      this.db.exec("SAVEPOINT rm_conv_fts_del");
      const delPrimary = this.db.stmt<[number]>("DELETE FROM conv_fts WHERE rowid = ?");
      const delAux = this.db.stmt<[number]>("DELETE FROM conv_fts_aux WHERE rowid = ?");
      const delDoc = this.db.stmt<[number]>("DELETE FROM conv_fts_docs WHERE rowid = ?");
      for (const row of rows) {
        if (row.has_primary) delPrimary.run(row.rowid);
        if (row.has_aux) delAux.run(row.rowid);
        delDoc.run(row.rowid);
      }
      this.db.exec("RELEASE SAVEPOINT rm_conv_fts_del");
    } catch {
      try {
        this.db.exec("ROLLBACK TO SAVEPOINT rm_conv_fts_del");
        this.db.exec("RELEASE SAVEPOINT rm_conv_fts_del");
      } catch {
        // ignore savepoint cleanup failure
      }
      this.db.stmt<[string]>("DELETE FROM conv_fts_docs WHERE agent_id = ?").run(agentId);
    }
  }

  // ── workspaces ──
  private toWorkspace(r: WorkspaceRow): Workspace {
    const worktreeBootstrap = this.parseWorktreeBootstrap(r.worktree_bootstrap);
    const details = this.readWorkspaceDetails(r.path);
    const inferredWorktree =
      details.worktree ||
      Boolean(details.unavailable && !details.primary && (r.origin_workspace_id !== null || r.base_ref !== null));
    return {
      id: r.id,
      projectId: r.project_id,
      hostId: r.host_id,
      name: r.name,
      path: r.path,
      ...details,
      worktree: inferredWorktree,
      role: (r.role as Workspace["role"]) ?? null,
      originWorkspaceId: r.origin_workspace_id ?? null,
      createdByAgentId: r.created_by_agent_id ?? null,
      linkedAgentId: r.linked_agent_id ?? null,
      baseRef: r.base_ref ?? null,
      avatar: parseStoredAvatar(r.avatar),
      ...(worktreeBootstrap ? { worktreeBootstrap } : {}),
      archived: !!r.archived,
      createdAt: r.created_at,
    };
  }
  workspaces(): Workspace[] {
    return this.db
      .stmt<[], WorkspaceRow>("SELECT * FROM workspaces ORDER BY created_at")
      .all()
      .map((r) => this.toWorkspace(r));
  }
  workspace(id: string): Workspace | null {
    const r = this.db.stmt<[string], WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?").get(id);
    return r ? this.toWorkspace(r) : null;
  }
  workspaceByPath(hostId: string, path: string): Workspace | null {
    const r = this.db
      .stmt<[string, string], WorkspaceRow>("SELECT * FROM workspaces WHERE host_id = ? AND path = ?")
      .get(hostId, path);
    return r ? this.toWorkspace(r) : null;
  }
  saveWorkspace(w: Workspace) {
    const avatarJson = w.avatar ? JSON.stringify(w.avatar) : null;
    const bootstrapJson = w.worktreeBootstrap ? JSON.stringify(w.worktreeBootstrap) : null;
    this.db
      .stmt<
        [
          string,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          string | null,
          number,
          number,
        ]
      >(
        `INSERT INTO workspaces (id, project_id, host_id, name, path, role, origin_workspace_id, created_by_agent_id, linked_agent_id, base_ref, avatar, worktree_bootstrap, archived, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, name = excluded.name, origin_workspace_id = excluded.origin_workspace_id, created_by_agent_id = excluded.created_by_agent_id, linked_agent_id = excluded.linked_agent_id, base_ref = excluded.base_ref, avatar = excluded.avatar, worktree_bootstrap = excluded.worktree_bootstrap, archived = excluded.archived`,
      )
      .run(
        w.id,
        w.projectId,
        w.hostId,
        w.name,
        w.path,
        w.role,
        w.originWorkspaceId ?? null,
        w.createdByAgentId ?? null,
        w.linkedAgentId ?? null,
        w.baseRef ?? null,
        avatarJson,
        bootstrapJson,
        w.archived ? 1 : 0,
        w.createdAt,
      );
    this.invalidateWorkspaceDetails?.(w.path);
    this.emit({ type: "workspace.upserted", workspace: this.workspace(w.id) ?? { ...w, avatar: w.avatar ?? null } });
  }

  deleteWorkspace(id: string): {
    deletedAgentIds: string[];
    deletedScheduleIds: string[];
    deletedSpecIds: string[];
  } {
    const agentRows = this.db.stmt<[string], { id: string }>("SELECT id FROM agents WHERE workspace_id = ?").all(id);
    const deletedAgentIds = agentRows.map((r) => r.id);
    const linked = this.db
      .stmt<[string], { id: string }>(
        "SELECT id FROM workspaces WHERE linked_agent_id IN (SELECT id FROM agents WHERE workspace_id = ?)",
      )
      .all(id);
    for (const row of linked) {
      const workspace = this.workspace(row.id);
      if (workspace) this.saveWorkspace({ ...workspace, linkedAgentId: null });
    }
    const scheduleRows = this.db
      .stmt<[string], { id: string }>("SELECT id FROM schedules WHERE workspace_id = ?")
      .all(id);
    const deletedScheduleIds = scheduleRows.map((r) => r.id);
    const specRows = this.db.stmt<[string], { id: string }>("SELECT id FROM specs WHERE workspace_id = ?").all(id);
    const deletedSpecIds = specRows.map((r) => r.id);

    // 1. Delete work_runs before schedules, turns, agents, and workspace (FK order).
    this.db.stmt<[string]>("DELETE FROM work_runs WHERE workspace_id = ?").run(id);
    for (const scheduleId of deletedScheduleIds) {
      this.db.stmt<[string]>("DELETE FROM work_runs WHERE schedule_id = ?").run(scheduleId);
    }
    for (const agentId of deletedAgentIds) {
      this.db.stmt<[string]>("DELETE FROM work_runs WHERE agent_id = ?").run(agentId);
      this.db
        .stmt<[string]>("DELETE FROM work_runs WHERE turn_id IN (SELECT id FROM turns WHERE agent_id = ?)")
        .run(agentId);
    }
    this.db.stmt<[string]>("DELETE FROM schedules WHERE workspace_id = ?").run(id);

    // 2. Delete agent-owned records & FTS5 entries before deleting agents.
    for (const agentId of deletedAgentIds) {
      this.deleteConvFtsForAgent(agentId);
      this.db.stmt<[string]>("DELETE FROM turn_usage WHERE agent_id = ?").run(agentId);
      this.db
        .stmt<[string]>("DELETE FROM turn_usage WHERE turn_id IN (SELECT id FROM turns WHERE agent_id = ?)")
        .run(agentId);
      this.db.stmt<[string]>("DELETE FROM items WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM turns WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM library_adoptions WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM agent_native_sessions WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM agent_read_anchors WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM turn_checkpoints WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM genui_surfaces WHERE owner_kind = 'agent' AND owner_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM notifications WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM attachments WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM computer_sessions WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM runtime_browser_sessions WHERE agent_id = ?").run(agentId);
      this.db.stmt<[string]>("DELETE FROM agent_reports WHERE agent_id = ?").run(agentId);
      this.db
        .stmt<[string, string]>(
          "DELETE FROM cross_questions WHERE json_extract(data, '$.fromAgent.agentId') = ? OR json_extract(data, '$.toAgent.agentId') = ?",
        )
        .run(agentId, agentId);
      this.db
        .stmt<[string, string]>(
          "DELETE FROM assignments WHERE json_extract(data, '$.fromAgent.agentId') = ? OR json_extract(data, '$.toAgent.agentId') = ?",
        )
        .run(agentId, agentId);
      this.db.stmt<[string]>("DELETE FROM agents WHERE id = ?").run(agentId);
    }

    // 3. Delete workspace-owned records.
    for (const specId of deletedSpecIds) {
      this.deleteSpec(specId);
    }
    this.db.stmt<[string]>("DELETE FROM attachments WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM turn_checkpoints WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM computer_sessions WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM runtime_browser_sessions WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM notifications WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM recent_tabs WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM genui_surfaces WHERE workspace_id = ?").run(id);
    this.db.stmt<[string]>("DELETE FROM executor_bindings WHERE scope_kind = 'workspace' AND scope_id = ?").run(id);
    // Before deleting this workspace's assignments, mark surviving downstream pending_deps assignments in sibling workspaces as blocked.
    const doomedAsgnRows = this.parseRows<Assignment>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM assignments WHERE json_extract(data, '$.targetWorkspaceId') = ?")
        .all(id),
      "assignments",
    );
    if (doomedAsgnRows.length > 0) {
      const doomedIds = new Set(doomedAsgnRows.map((a) => a.id));
      const nowTs = Date.now();
      for (const candidate of this.assignments()) {
        if (doomedIds.has(candidate.id) || candidate.status !== "pending_deps") continue;
        if (!candidate.dependsOn.some((dep) => doomedIds.has(dep))) continue;
        this.saveAssignment({
          ...candidate,
          status: "blocked",
          reason: "Upstream workspace was deleted",
          updatedAt: nowTs,
        });
      }
    }
    this.db.stmt<[string]>("DELETE FROM assignments WHERE json_extract(data, '$.targetWorkspaceId') = ?").run(id);
    this.db.stmt<[string]>("UPDATE workspaces SET origin_workspace_id = NULL WHERE origin_workspace_id = ?").run(id);

    const r = this.db.stmt<[string]>("DELETE FROM workspaces WHERE id = ?").run(id);
    if (r.changes > 0) {
      this.emit({ type: "workspace.deleted", workspaceId: id });
    }
    return {
      deletedAgentIds,
      deletedScheduleIds,
      deletedSpecIds,
    };
  }

  // ── companion v2.0 ──
  private normalizeCompanionDefaults(raw: HostCompanionDefaults): HostCompanionDefaults {
    const mainExecutor = raw.mainExecutor ?? null;
    const mainModel = raw.mainModel ?? null;
    const mainEffort = raw.mainEffort ?? null;
    const workerExecutor = raw.workerExecutor ?? null;
    const workerModel = raw.workerModel ?? null;
    const workerEffort = raw.workerEffort ?? null;
    const permissionMode = raw.permissionMode ?? "full";
    const defaultWorkspacePolicy = raw.defaultWorkspacePolicy ?? "all_workspaces";
    const rawQuietHours = raw.quietHours && typeof raw.quietHours === "object" ? raw.quietHours : null;
    const quietHours =
      rawQuietHours &&
      typeof rawQuietHours.enabled === "boolean" &&
      typeof rawQuietHours.start === "string" &&
      typeof rawQuietHours.end === "string" &&
      typeof rawQuietHours.timeZone === "string"
        ? rawQuietHours
        : {
            enabled: typeof rawQuietHours?.enabled === "boolean" ? rawQuietHours.enabled : true,
            start: typeof rawQuietHours?.start === "string" ? rawQuietHours.start : "23:00",
            end: typeof rawQuietHours?.end === "string" ? rawQuietHours.end : "08:00",
            timeZone: typeof rawQuietHours?.timeZone === "string" ? rawQuietHours.timeZone : "UTC",
          };
    const defaultPace = raw.defaultPace ?? "normal";
    const maxConcurrentWorkersPerCompanion =
      typeof raw.maxConcurrentWorkersPerCompanion === "number" ? raw.maxConcurrentWorkersPerCompanion : 3;
    const maxHostCompanionSlots = typeof raw.maxHostCompanionSlots === "number" ? raw.maxHostCompanionSlots : 6;
    const reservedForegroundSlots = typeof raw.reservedForegroundSlots === "number" ? raw.reservedForegroundSlots : 1;
    const idleCloseMs = typeof raw.idleCloseMs === "number" ? raw.idleCloseMs : 300_000;
    const allowCrossHostDelegation =
      typeof raw.allowCrossHostDelegation === "boolean" ? raw.allowCrossHostDelegation : true;
    const allowRelayWebhooks = typeof raw.allowRelayWebhooks === "boolean" ? raw.allowRelayWebhooks : true;
    const rawVoice = raw.voice && typeof raw.voice === "object" ? raw.voice : null;
    const voice =
      rawVoice &&
      typeof rawVoice.sttEnabled === "boolean" &&
      typeof rawVoice.ttsEnabled === "boolean" &&
      typeof rawVoice.autoReadReplies === "boolean" &&
      (rawVoice.defaultVoiceId === null || typeof rawVoice.defaultVoiceId === "string")
        ? rawVoice
        : {
            sttEnabled: typeof rawVoice?.sttEnabled === "boolean" ? rawVoice.sttEnabled : true,
            ttsEnabled: typeof rawVoice?.ttsEnabled === "boolean" ? rawVoice.ttsEnabled : false,
            autoReadReplies: typeof rawVoice?.autoReadReplies === "boolean" ? rawVoice.autoReadReplies : false,
            defaultVoiceId: typeof rawVoice?.defaultVoiceId === "string" ? rawVoice.defaultVoiceId : null,
          };
    const autoMemoryExtract = typeof raw.autoMemoryExtract === "boolean" ? raw.autoMemoryExtract : true;
    const autoMemoryEveryNTurns =
      typeof raw.autoMemoryEveryNTurns === "number" &&
      Number.isFinite(raw.autoMemoryEveryNTurns) &&
      raw.autoMemoryEveryNTurns >= 1
        ? Math.trunc(raw.autoMemoryEveryNTurns)
        : 6;
    const libraryBindings = Array.isArray(raw.libraryBindings) ? raw.libraryBindings : [];
    const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;

    if (
      mainExecutor === raw.mainExecutor &&
      mainModel === raw.mainModel &&
      mainEffort === raw.mainEffort &&
      workerExecutor === raw.workerExecutor &&
      workerModel === raw.workerModel &&
      workerEffort === raw.workerEffort &&
      permissionMode === raw.permissionMode &&
      defaultWorkspacePolicy === raw.defaultWorkspacePolicy &&
      quietHours === raw.quietHours &&
      defaultPace === raw.defaultPace &&
      maxConcurrentWorkersPerCompanion === raw.maxConcurrentWorkersPerCompanion &&
      maxHostCompanionSlots === raw.maxHostCompanionSlots &&
      reservedForegroundSlots === raw.reservedForegroundSlots &&
      idleCloseMs === raw.idleCloseMs &&
      allowCrossHostDelegation === raw.allowCrossHostDelegation &&
      allowRelayWebhooks === raw.allowRelayWebhooks &&
      autoMemoryExtract === raw.autoMemoryExtract &&
      autoMemoryEveryNTurns === raw.autoMemoryEveryNTurns &&
      voice === raw.voice &&
      libraryBindings === raw.libraryBindings &&
      updatedAt === raw.updatedAt
    ) {
      return raw;
    }

    return {
      ...raw,
      mainExecutor,
      mainModel,
      mainEffort,
      workerExecutor,
      workerModel,
      workerEffort,
      permissionMode,
      defaultWorkspacePolicy,
      quietHours,
      defaultPace,
      maxConcurrentWorkersPerCompanion,
      maxHostCompanionSlots,
      reservedForegroundSlots,
      idleCloseMs,
      allowCrossHostDelegation,
      allowRelayWebhooks,
      autoMemoryExtract,
      autoMemoryEveryNTurns,
      voice,
      libraryBindings,
      updatedAt,
    };
  }

  private normalizeCompanionExecSpec(spec: CompanionExecutorSpec | undefined | null): CompanionExecutorSpec {
    if (
      spec &&
      typeof spec === "object" &&
      (spec.mode === "inherit" || spec.mode === "override") &&
      (spec.executor === null || typeof spec.executor === "string") &&
      (spec.model === null || typeof spec.model === "string") &&
      (spec.effort === null || typeof spec.effort === "string")
    ) {
      return spec;
    }
    return {
      mode: spec?.mode === "override" ? "override" : "inherit",
      executor: typeof spec?.executor === "string" ? spec.executor : null,
      model: typeof spec?.model === "string" ? spec.model : null,
      effort: typeof spec?.effort === "string" ? spec.effort : null,
      ...(typeof spec?.fast === "boolean" ? { fast: spec.fast } : {}),
    };
  }

  private normalizeCompanion(raw: CompanionInstanceConfig): CompanionInstanceConfig {
    const pinned = typeof raw.pinned === "boolean" ? raw.pinned : false;
    const workspaceUnavailableReason =
      typeof raw.workspaceUnavailableReason === "string" ? raw.workspaceUnavailableReason : null;
    const runtimeRevision = typeof raw.runtimeRevision === "string" ? raw.runtimeRevision : null;
    const memoryRevision = typeof raw.memoryRevision === "string" ? raw.memoryRevision : null;
    const rawAppearance = raw.appearance && typeof raw.appearance === "object" ? raw.appearance : null;
    const appearance =
      rawAppearance &&
      typeof rawAppearance.speciesId === "string" &&
      typeof rawAppearance.colorwayId === "string" &&
      typeof rawAppearance.accessoryId === "string" &&
      (rawAppearance.customCoatColor === null || typeof rawAppearance.customCoatColor === "string") &&
      (rawAppearance.customImage === null || typeof rawAppearance.customImage === "string") &&
      (rawAppearance.customImageKind === null ||
        rawAppearance.customImageKind === "still" ||
        rawAppearance.customImageKind === "atlas")
        ? rawAppearance
        : {
            ...DEFAULT_COMPANION_APPEARANCE,
            ...(rawAppearance ?? {}),
            customCoatColor: typeof rawAppearance?.customCoatColor === "string" ? rawAppearance.customCoatColor : null,
            customImage: typeof rawAppearance?.customImage === "string" ? rawAppearance.customImage : null,
            customImageKind:
              rawAppearance?.customImageKind === "still" || rawAppearance?.customImageKind === "atlas"
                ? rawAppearance.customImageKind
                : null,
          };
    const rawPersona = raw.persona && typeof raw.persona === "object" ? raw.persona : null;
    const persona =
      rawPersona &&
      typeof rawPersona.name === "string" &&
      typeof rawPersona.tone === "string" &&
      typeof rawPersona.greeting === "string" &&
      Array.isArray(rawPersona.rules)
        ? rawPersona
        : {
            ...DEFAULT_COMPANION_PERSONA,
            ...(rawPersona ?? {}),
            rules: Array.isArray(rawPersona?.rules) ? rawPersona.rules : [...DEFAULT_COMPANION_PERSONA.rules],
          };
    const mainExec = this.normalizeCompanionExecSpec(raw.mainExec);
    const workerExec = this.normalizeCompanionExecSpec(raw.workerExec);
    const permissionMode = raw.permissionMode ?? null;
    const quiet = typeof raw.quiet === "boolean" ? raw.quiet : false;
    const paceOverride = raw.paceOverride ?? null;
    const quietHoursOverride = raw.quietHoursOverride ?? "inherit";
    const workspaceGrants = Array.isArray(raw.workspaceGrants) ? raw.workspaceGrants : [];
    const libraryBindings = Array.isArray(raw.libraryBindings) ? raw.libraryBindings : [];
    const parsedScope = raw.computerScope ? ComputerScope.safeParse(raw.computerScope) : null;
    const computerScope = parsedScope?.success ? parsedScope.data : null;
    const nativeSessionState = raw.nativeSessionState ?? "dormant";
    const rawRef = raw.nativeRef;
    const nativeRef =
      rawRef &&
      typeof rawRef === "object" &&
      typeof rawRef.executor === "string" &&
      rawRef.executor.length > 0 &&
      typeof rawRef.nativeId === "string" &&
      rawRef.nativeId.length > 0
        ? rawRef
        : null;
    const nativeSessionConfigHash =
      typeof raw.nativeSessionConfigHash === "string" ? raw.nativeSessionConfigHash : null;
    const lastReadSeq =
      typeof raw.lastReadSeq === "number" && Number.isFinite(raw.lastReadSeq) && raw.lastReadSeq >= 0
        ? Math.trunc(raw.lastReadSeq)
        : 0;

    if (
      pinned === raw.pinned &&
      workspaceUnavailableReason === raw.workspaceUnavailableReason &&
      runtimeRevision === raw.runtimeRevision &&
      memoryRevision === raw.memoryRevision &&
      appearance === raw.appearance &&
      persona === raw.persona &&
      mainExec === raw.mainExec &&
      workerExec === raw.workerExec &&
      permissionMode === raw.permissionMode &&
      quiet === raw.quiet &&
      paceOverride === raw.paceOverride &&
      quietHoursOverride === raw.quietHoursOverride &&
      workspaceGrants === raw.workspaceGrants &&
      libraryBindings === raw.libraryBindings &&
      computerScope === raw.computerScope &&
      nativeSessionState === raw.nativeSessionState &&
      nativeRef === raw.nativeRef &&
      nativeSessionConfigHash === raw.nativeSessionConfigHash &&
      lastReadSeq === raw.lastReadSeq
    ) {
      return raw;
    }

    return {
      ...raw,
      pinned,
      workspaceUnavailableReason,
      runtimeRevision,
      memoryRevision,
      appearance,
      persona,
      mainExec,
      workerExec,
      permissionMode,
      quiet,
      paceOverride,
      quietHoursOverride,
      workspaceGrants,
      libraryBindings,
      computerScope,
      nativeSessionState,
      nativeRef,
      nativeSessionConfigHash,
      lastReadSeq,
    };
  }

  companionDefaults(): HostCompanionDefaults | null {
    const r = this.db.stmt<[], DataRow>("SELECT data FROM companion_defaults WHERE slot = 1").get();
    return this.parseRow<HostCompanionDefaults>(r, "companion_defaults", (d) => this.normalizeCompanionDefaults(d));
  }

  saveCompanionDefaults(rawDefaults: HostCompanionDefaults) {
    const defaults = this.normalizeCompanionDefaults(rawDefaults);
    this.db
      .stmt<[string]>(
        "INSERT INTO companion_defaults (slot, data) VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET data = excluded.data",
      )
      .run(JSON.stringify(defaults));
    this.emit({ type: "companion.defaults.updated", defaults });
  }

  companions(): CompanionInstanceConfig[] {
    return this.parseRows<CompanionInstanceConfig>(
      this.db
        .stmt<[], DataRow>("SELECT data FROM companions ORDER BY is_primary DESC, updated_at DESC, companion_id ASC")
        .all(),
      "companions",
      (p) => this.normalizeCompanion(p),
    );
  }

  companion(companionId: string): CompanionInstanceConfig | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companions WHERE companion_id = ?").get(companionId);
    return this.parseRow<CompanionInstanceConfig>(r, "companions", (p) => this.normalizeCompanion(p));
  }

  companionBySlug(slug: string): CompanionInstanceConfig | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companions WHERE slug = ?").get(slug);
    return this.parseRow<CompanionInstanceConfig>(r, "companions", (p) => this.normalizeCompanion(p));
  }

  companionByWorkspacePath(workspacePath: string): CompanionInstanceConfig | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companions WHERE workspace_path = ?")
      .get(workspacePath);
    return this.parseRow<CompanionInstanceConfig>(r, "companions", (p) => this.normalizeCompanion(p));
  }

  primaryCompanion(): CompanionInstanceConfig | null {
    const r = this.db.stmt<[], DataRow>("SELECT data FROM companions WHERE is_primary = 1 LIMIT 1").get();
    return this.parseRow<CompanionInstanceConfig>(r, "companions", (p) => this.normalizeCompanion(p));
  }

  private buildCompanionSummary(config: CompanionInstanceConfig): CompanionSummary {
    const activeWorkerCount =
      this.db
        .stmt<[string], { n: number }>(
          "SELECT count(*) AS n FROM companion_workers WHERE companion_id = ? AND status IN ('queued', 'running')",
        )
        .get(config.companionId)?.n ?? 0;
    const delegationCounts = this.db
      .stmt<[string, string], { active: number | null; needs: number | null }>(
        `SELECT
           SUM(CASE WHEN status IN ('pending_delivery', 'accepted', 'running', 'needs_input') THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'needs_input' THEN 1 ELSE 0 END) AS needs
         FROM (
           SELECT delegation_id, status FROM companion_delegations WHERE from_companion_id = ?
           UNION
           SELECT delegation_id, status FROM companion_delegations WHERE to_companion_id = ?
         )`,
      )
      .get(config.companionId, config.companionId);
    const activeDelegationCount = delegationCounts?.active ?? 0;
    const needsInputDelegations = delegationCounts?.needs ?? 0;
    const pendingQuestions = this.parseRows<CompanionPublicMessage>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM companion_messages WHERE companion_id = ? AND intent = 'question'")
        .all(config.companionId),
      "companion_messages",
    ).reduce((count, msg) => {
      if (Array.isArray(msg.choices) && msg.choices.length > 0 && !msg.choices.some((c) => c.chosen)) return count + 1;
      return count;
    }, 0);
    const latestActivityAt =
      this.db
        .stmt<[string], { ts: number | null }>(
          "SELECT max(created_at) AS ts FROM companion_messages WHERE companion_id = ?",
        )
        .get(config.companionId)?.ts ?? null;
    const latestRow = this.db
      .stmt<[string], DataRow>(
        "SELECT data FROM companion_messages WHERE companion_id = ? AND role != 'system' AND (intent IS NULL OR intent != 'progress') ORDER BY seq DESC LIMIT 1",
      )
      .get(config.companionId);
    const latestParsed = this.parseRow<CompanionPublicMessage>(latestRow, "companion_messages");
    const latestMessage = latestParsed ? companionMessagePreview(latestParsed) : null;
    const lastReadSeq = config.lastReadSeq ?? 0;
    const unreadCount =
      this.db
        .stmt<[string, number], { n: number }>(
          "SELECT count(*) AS n FROM companion_messages WHERE companion_id = ? AND role = 'companion' AND (intent IS NULL OR intent != 'progress') AND seq > ?",
        )
        .get(config.companionId, lastReadSeq)?.n ?? 0;
    return toCompanionSummary(config, {
      activeWorkerCount,
      activeDelegationCount,
      unreadCount,
      blockingCount: needsInputDelegations + pendingQuestions,
      latestActivityAt,
      latestMessage,
    });
  }

  companionSummary(companionId: string): CompanionSummary | null {
    const config = this.companion(companionId);
    return config ? this.buildCompanionSummary(config) : null;
  }

  companionSummaries(): CompanionSummary[] {
    return this.companions().map((config) => this.buildCompanionSummary(config));
  }

  saveCompanion(rawConfig: CompanionInstanceConfig, options?: { emit?: boolean; summary?: CompanionSummary }) {
    const config = this.normalizeCompanion(rawConfig);
    this.db
      .stmt<[string, string, number, string, string, number, string]>(
        `INSERT INTO companions (companion_id, slug, is_primary, status, workspace_path, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(companion_id) DO UPDATE SET
           slug = excluded.slug,
           is_primary = excluded.is_primary,
           status = excluded.status,
           workspace_path = excluded.workspace_path,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        config.companionId,
        config.slug,
        config.isPrimary ? 1 : 0,
        config.status,
        config.workspacePath,
        config.updatedAt,
        JSON.stringify(config),
      );
    if (options?.emit !== false) {
      const summary = options?.summary ?? this.buildCompanionSummary(config);
      this.emit({ type: "companion.upserted", companion: summary, config });
    }
  }

  deleteCompanion(companionId: string): boolean {
    const r = this.db.stmt<[string]>("DELETE FROM companions WHERE companion_id = ?").run(companionId);
    if (r.changes > 0) {
      this.db
        .stmt<[string]>("DELETE FROM genui_surfaces WHERE owner_kind = 'companion' AND owner_id = ?")
        .run(companionId);
      const notifIds = this.db
        .stmt<[string], { id: string }>("SELECT id FROM notifications WHERE companion_id = ?")
        .all(companionId)
        .map((row) => row.id);
      if (notifIds.length > 0) {
        this.deleteNotifications(notifIds);
      }
      this.emit({ type: "companion.removed", companionId });
      return true;
    }
    return false;
  }

  companionMessages(companionId: string, opts?: CompanionMessagesQuery): CompanionMessagesPage {
    const limit = Math.min(200, Math.max(1, Math.trunc(opts?.limit ?? 50)));
    const matterId = opts?.matterId;
    const existsOlder = (seq: number) =>
      Boolean(
        matterId
          ? this.db
              .stmt<[string, string, number], { ok: number }>(
                "SELECT 1 AS ok FROM companion_messages WHERE companion_id = ? AND matter_id = ? AND seq < ? LIMIT 1",
              )
              .get(companionId, matterId, seq)
          : this.db
              .stmt<[string, number], { ok: number }>(
                "SELECT 1 AS ok FROM companion_messages WHERE companion_id = ? AND seq < ? LIMIT 1",
              )
              .get(companionId, seq),
      );
    const existsNewer = (seq: number) =>
      Boolean(
        matterId
          ? this.db
              .stmt<[string, string, number], { ok: number }>(
                "SELECT 1 AS ok FROM companion_messages WHERE companion_id = ? AND matter_id = ? AND seq > ? LIMIT 1",
              )
              .get(companionId, matterId, seq)
          : this.db
              .stmt<[string, number], { ok: number }>(
                "SELECT 1 AS ok FROM companion_messages WHERE companion_id = ? AND seq > ? LIMIT 1",
              )
              .get(companionId, seq),
      );

    if (opts?.afterSeq !== undefined && Number.isFinite(opts.afterSeq)) {
      const cutoff = Math.trunc(opts.afterSeq);
      const rows = matterId
        ? this.db
            .stmt<[string, string, number, number], DataRow>(
              "SELECT data FROM companion_messages WHERE companion_id = ? AND matter_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
            )
            .all(companionId, matterId, cutoff, limit + 1)
        : this.db
            .stmt<[string, number, number], DataRow>(
              "SELECT data FROM companion_messages WHERE companion_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
            )
            .all(companionId, cutoff, limit + 1);
      const hasNewer = rows.length > limit;
      const messages = this.parseRows<CompanionPublicMessage>(
        hasNewer ? rows.slice(0, limit) : rows,
        "companion_messages",
      );
      const oldestSeq = messages[0]?.seq ?? null;
      const newestSeq = messages.at(-1)?.seq ?? null;
      return {
        messages,
        hasMore: oldestSeq !== null ? existsOlder(oldestSeq) : existsOlder(cutoff + 1),
        hasNewer,
        oldestSeq,
        newestSeq,
      };
    }

    if (opts?.beforeSeq !== undefined && Number.isFinite(opts.beforeSeq)) {
      const cutoff = Math.trunc(opts.beforeSeq);
      const rows = matterId
        ? this.db
            .stmt<[string, string, number, number], DataRow>(
              "SELECT data FROM companion_messages WHERE companion_id = ? AND matter_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
            )
            .all(companionId, matterId, cutoff, limit + 1)
        : this.db
            .stmt<[string, number, number], DataRow>(
              "SELECT data FROM companion_messages WHERE companion_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
            )
            .all(companionId, cutoff, limit + 1);
      const hasMore = rows.length > limit;
      const messages = this.parseRows<CompanionPublicMessage>(
        hasMore ? rows.slice(0, limit) : rows,
        "companion_messages",
      ).reverse();
      const oldestSeq = messages[0]?.seq ?? null;
      const newestSeq = messages.at(-1)?.seq ?? null;
      return {
        messages,
        hasMore,
        hasNewer: newestSeq !== null ? existsNewer(newestSeq) : existsNewer(cutoff - 1),
        oldestSeq,
        newestSeq,
      };
    }

    const rows = matterId
      ? this.db
          .stmt<[string, string, number], DataRow>(
            "SELECT data FROM companion_messages WHERE companion_id = ? AND matter_id = ? ORDER BY seq DESC LIMIT ?",
          )
          .all(companionId, matterId, limit + 1)
      : this.db
          .stmt<[string, number], DataRow>(
            "SELECT data FROM companion_messages WHERE companion_id = ? ORDER BY seq DESC LIMIT ?",
          )
          .all(companionId, limit + 1);
    const hasMore = rows.length > limit;
    const messages = this.parseRows<CompanionPublicMessage>(
      hasMore ? rows.slice(0, limit) : rows,
      "companion_messages",
    ).reverse();
    return {
      messages,
      hasMore,
      hasNewer: false,
      oldestSeq: messages[0]?.seq ?? null,
      newestSeq: messages.at(-1)?.seq ?? null,
    };
  }

  companionMessagesDeltaSince(
    companionId: string,
    sinceSeq: number,
    matterId?: string,
    maxEventScan = 1500,
  ): CompanionMessagesDelta | null {
    const currentSeq = this.lastSeq();
    if (
      !Number.isSafeInteger(sinceSeq) ||
      sinceSeq < 0 ||
      sinceSeq > currentSeq ||
      sinceSeq < this.oldestResumableSeq() ||
      currentSeq - sinceSeq > maxEventScan
    ) {
      return null;
    }
    if (sinceSeq === currentSeq) {
      return { unchanged: true, messages: [], removedMessageIds: [], seq: currentSeq };
    }
    const rows = this.eventsSinceRaw(sinceSeq, maxEventScan + 1);
    if (rows.length > maxEventScan) return null;
    const changedIds = new Set<string>();
    const removedIds = new Set<string>();
    for (const row of rows) {
      if (!row.data.includes(companionId) || !row.data.includes("companion.message.")) continue;
      const parsed = this.parseJson<Record<string, unknown>>(row.data, "events");
      if (!parsed) continue;
      if (parsed.type === "companion.message.upserted") {
        const msg = parsed.message as { companionId?: unknown; messageId?: unknown } | undefined;
        if (msg?.companionId === companionId && typeof msg.messageId === "string") {
          removedIds.delete(msg.messageId);
          changedIds.add(msg.messageId);
        }
      } else if (parsed.type === "companion.message.removed") {
        if (parsed.companionId === companionId && typeof parsed.messageId === "string") {
          changedIds.delete(parsed.messageId);
          removedIds.add(parsed.messageId);
        }
      }
    }
    if (changedIds.size === 0 && removedIds.size === 0) {
      return { unchanged: true, messages: [], removedMessageIds: [], seq: currentSeq };
    }
    const messages: CompanionPublicMessage[] = [];
    for (const messageId of changedIds) {
      const msg = this.companionMessage(messageId);
      if (!msg || msg.companionId !== companionId) {
        removedIds.add(messageId);
        continue;
      }
      if (matterId !== undefined && msg.matterId !== matterId) {
        removedIds.add(messageId);
        continue;
      }
      messages.push(msg);
    }
    messages.sort((a, b) => a.seq - b.seq);
    if (messages.length === 0 && removedIds.size === 0) {
      return { unchanged: true, messages: [], removedMessageIds: [], seq: currentSeq };
    }
    return {
      unchanged: false,
      messages,
      removedMessageIds: [...removedIds],
      seq: currentSeq,
    };
  }

  companionMessage(messageId: string): CompanionPublicMessage | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_messages WHERE message_id = ?")
      .get(messageId);
    return this.parseRow<CompanionPublicMessage>(r, "companion_messages");
  }

  latestCompanionTurnMessageId(companionId: string, turnId: string): string | null {
    const row = this.db
      .stmt<[string, string], { message_id: string }>(
        "SELECT message_id FROM companion_messages WHERE companion_id = ? AND turn_id = ? ORDER BY seq DESC LIMIT 1",
      )
      .get(companionId, turnId);
    return row?.message_id ?? null;
  }

  nextCompanionMessageSeq(companionId: string): number {
    const row = this.db
      .stmt<[string], { next_seq: number }>(
        "SELECT coalesce(max(seq), 0) + 1 AS next_seq FROM companion_messages WHERE companion_id = ?",
      )
      .get(companionId);
    return row?.next_seq ?? 1;
  }

  saveCompanionMessage(message: CompanionPublicMessage) {
    this.db
      .stmt<[string, string, number, string | null, string | null, string, string | null, number, string]>(
        `INSERT INTO companion_messages (message_id, companion_id, seq, turn_id, matter_id, role, intent, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           turn_id = excluded.turn_id,
           matter_id = excluded.matter_id,
           intent = excluded.intent,
           data = excluded.data`,
      )
      .run(
        message.messageId,
        message.companionId,
        message.seq,
        message.turnId,
        message.matterId,
        message.role,
        message.intent,
        message.createdAt,
        JSON.stringify(message),
      );
    this.emit({ type: "companion.message.upserted", message });
  }

  deleteCompanionMessage(companionId: string, messageId: string): boolean {
    const r = this.db
      .stmt<[string, string]>("DELETE FROM companion_messages WHERE companion_id = ? AND message_id = ?")
      .run(companionId, messageId);
    if (r.changes > 0) {
      this.emit({ type: "companion.message.removed", companionId, messageId });
      return true;
    }
    return false;
  }

  companionPermissionUpserted(permission: CompanionPendingPermission) {
    this.emit({ type: "companion.permission.upserted", permission });
  }

  companionPermissionResolved(
    companionId: string,
    turnId: string,
    requestId: string,
    decision: "allow" | "allow_always" | "deny" | "cancelled",
  ) {
    this.emit({ type: "companion.permission.resolved", companionId, turnId, requestId, decision });
  }

  companionArtifacts(companionId: string, opts?: { messageId?: string; turnId?: string }): CompanionArtifact[] {
    if (opts?.messageId) {
      return this.parseRows<CompanionArtifact>(
        this.db
          .stmt<[string, string], DataRow>(
            "SELECT data FROM companion_artifacts WHERE companion_id = ? AND message_id = ? ORDER BY created_at, artifact_id",
          )
          .all(companionId, opts.messageId),
        "companion_artifacts",
      );
    }
    if (opts?.turnId) {
      return this.parseRows<CompanionArtifact>(
        this.db
          .stmt<[string, string], DataRow>(
            "SELECT data FROM companion_artifacts WHERE companion_id = ? AND turn_id = ? ORDER BY created_at, artifact_id",
          )
          .all(companionId, opts.turnId),
        "companion_artifacts",
      );
    }
    return this.parseRows<CompanionArtifact>(
      this.db
        .stmt<[string], DataRow>(
          "SELECT data FROM companion_artifacts WHERE companion_id = ? ORDER BY created_at DESC, artifact_id",
        )
        .all(companionId),
      "companion_artifacts",
    );
  }

  companionArtifact(artifactId: string): CompanionArtifact | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_artifacts WHERE artifact_id = ?")
      .get(artifactId);
    return this.parseRow<CompanionArtifact>(r, "companion_artifacts");
  }

  saveCompanionArtifact(artifact: CompanionArtifact) {
    this.db
      .stmt<[string, string, string, string, string, number, string]>(
        `INSERT INTO companion_artifacts (artifact_id, companion_id, message_id, turn_id, sha256, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET data = excluded.data`,
      )
      .run(
        artifact.artifactId,
        artifact.companionId,
        artifact.messageId,
        artifact.turnId,
        artifact.sha256,
        artifact.createdAt,
        JSON.stringify(artifact),
      );
  }

  companionTurns(companionId: string, limit = 100): CompanionTurn[] {
    const bounded = Math.min(500, Math.max(1, Math.trunc(limit)));
    return this.parseRows<CompanionTurn>(
      this.db
        .stmt<[string, number], DataRow>(
          "SELECT data FROM companion_turns WHERE companion_id = ? ORDER BY queued_at DESC, turn_id DESC LIMIT ?",
        )
        .all(companionId, bounded),
      "companion_turns",
    );
  }

  companionTurn(turnId: string): CompanionTurn | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companion_turns WHERE turn_id = ?").get(turnId);
    return this.parseRow<CompanionTurn>(r, "companion_turns");
  }

  runningCompanionTurns(companionId?: string): CompanionTurn[] {
    const rows = companionId
      ? this.db
          .stmt<[string], DataRow>(
            "SELECT data FROM companion_turns WHERE companion_id = ? AND status IN ('queued', 'running') ORDER BY queued_at ASC",
          )
          .all(companionId)
      : this.db
          .stmt<[], DataRow>(
            "SELECT data FROM companion_turns WHERE status IN ('queued', 'running') ORDER BY queued_at ASC",
          )
          .all();
    return this.parseRows<CompanionTurn>(rows, "companion_turns");
  }

  saveCompanionTurn(turn: CompanionTurn, opts?: { emit?: boolean }) {
    this.db
      .stmt<[string, string, string, string, number, number | null, string]>(
        `INSERT INTO companion_turns (turn_id, companion_id, priority, status, queued_at, ended_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET
           priority = excluded.priority,
           status = excluded.status,
           ended_at = excluded.ended_at,
           data = excluded.data`,
      )
      .run(
        turn.turnId,
        turn.companionId,
        turn.priority,
        turn.status,
        turn.queuedAt,
        turn.endedAt,
        JSON.stringify(turn),
      );
    if (opts?.emit !== false) {
      this.emit({ type: "companion.turn.upserted", turn });
    }
  }

  companionPublishOp(companionId: string, opId: string): CompanionPublishOpRecord | null {
    const row = this.db
      .stmt<
        [string, string],
        {
          companion_id: string;
          op_id: string;
          payload_hash: string;
          message_id: string;
          created_at: number;
          data: string;
        }
      >(
        "SELECT companion_id, op_id, payload_hash, message_id, created_at, data FROM companion_publish_ops WHERE companion_id = ? AND op_id = ?",
      )
      .get(companionId, opId);
    if (!row) return null;
    const data = this.parseJson<Record<string, unknown>>(row.data, "companion_publish_ops");
    if (!data) return null;
    return {
      companionId: row.companion_id,
      opId: row.op_id,
      payloadHash: row.payload_hash,
      messageId: row.message_id,
      createdAt: row.created_at,
      data,
    };
  }

  saveCompanionPublishOp(record: CompanionPublishOpRecord) {
    this.db
      .stmt<[string, string, string, string, number, string]>(
        `INSERT INTO companion_publish_ops (companion_id, op_id, payload_hash, message_id, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(companion_id, op_id) DO UPDATE SET data = excluded.data`,
      )
      .run(
        record.companionId,
        record.opId,
        record.payloadHash,
        record.messageId,
        record.createdAt,
        JSON.stringify(record.data),
      );
  }

  companionWorkers(
    companionId: string,
    opts?: { matterId?: string; status?: CompanionWorkerSession["status"] },
  ): CompanionWorkerSession[] {
    if (opts?.matterId && opts?.status) {
      return this.parseRows<CompanionWorkerSession>(
        this.db
          .stmt<[string, string, string], DataRow>(
            "SELECT data FROM companion_workers WHERE companion_id = ? AND matter_id = ? AND status = ? ORDER BY updated_at DESC",
          )
          .all(companionId, opts.matterId, opts.status),
        "companion_workers",
      );
    }
    if (opts?.matterId) {
      return this.parseRows<CompanionWorkerSession>(
        this.db
          .stmt<[string, string], DataRow>(
            "SELECT data FROM companion_workers WHERE companion_id = ? AND matter_id = ? ORDER BY updated_at DESC",
          )
          .all(companionId, opts.matterId),
        "companion_workers",
      );
    }
    if (opts?.status) {
      return this.parseRows<CompanionWorkerSession>(
        this.db
          .stmt<[string, string], DataRow>(
            "SELECT data FROM companion_workers WHERE companion_id = ? AND status = ? ORDER BY updated_at DESC",
          )
          .all(companionId, opts.status),
        "companion_workers",
      );
    }
    return this.parseRows<CompanionWorkerSession>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM companion_workers WHERE companion_id = ? ORDER BY updated_at DESC")
        .all(companionId),
      "companion_workers",
    );
  }

  companionWorker(workerId: string): CompanionWorkerSession | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companion_workers WHERE worker_id = ?").get(workerId);
    return this.parseRow<CompanionWorkerSession>(r, "companion_workers");
  }

  runningCompanionWorkers(companionId?: string): CompanionWorkerSession[] {
    const rows = companionId
      ? this.db
          .stmt<[string], DataRow>(
            "SELECT data FROM companion_workers WHERE companion_id = ? AND status IN ('queued', 'running') ORDER BY updated_at ASC",
          )
          .all(companionId)
      : this.db
          .stmt<[], DataRow>(
            "SELECT data FROM companion_workers WHERE status IN ('queued', 'running') ORDER BY updated_at ASC",
          )
          .all();
    return this.parseRows<CompanionWorkerSession>(rows, "companion_workers");
  }

  saveCompanionWorker(worker: CompanionWorkerSession, opts?: { emit?: boolean }) {
    const wasActive =
      opts?.emit !== false &&
      !!this.db
        .stmt<[string]>("SELECT 1 FROM companion_workers WHERE worker_id = ? AND status IN ('queued', 'running')")
        .get(worker.workerId);
    this.db
      .stmt<[string, string, string | null, string, number, string]>(
        `INSERT INTO companion_workers (worker_id, companion_id, matter_id, status, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(worker_id) DO UPDATE SET
           matter_id = excluded.matter_id,
           status = excluded.status,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        worker.workerId,
        worker.companionId,
        worker.matterId,
        worker.status,
        worker.updatedAt,
        JSON.stringify(worker),
      );
    if (opts?.emit !== false) {
      this.emit({ type: "companion.worker.upserted", worker });
      // The chat header subscribes to summaries even when the Work panel is closed.
      if (wasActive !== (worker.status === "queued" || worker.status === "running")) {
        const companion = this.companionSummary(worker.companionId);
        if (companion) this.emit({ type: "companion.upserted", companion });
      }
    }
  }

  companionDelegations(companionId?: string): CompanionDelegation[] {
    const rows = companionId
      ? this.db
          .stmt<[string, string], DataRow>(
            "SELECT data FROM companion_delegations WHERE from_companion_id = ? OR to_companion_id = ? ORDER BY updated_at DESC",
          )
          .all(companionId, companionId)
      : this.db.stmt<[], DataRow>("SELECT data FROM companion_delegations ORDER BY updated_at DESC").all();
    return this.parseRows<CompanionDelegation>(rows, "companion_delegations");
  }

  companionDelegation(delegationId: string): CompanionDelegation | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_delegations WHERE delegation_id = ?")
      .get(delegationId);
    return this.parseRow<CompanionDelegation>(r, "companion_delegations");
  }

  companionDelegationByOpId(fromHostId: string, fromCompanionId: string, opId: string): CompanionDelegation | null {
    const r = this.db
      .stmt<[string, string, string], DataRow>(
        "SELECT data FROM companion_delegations WHERE from_host_id = ? AND from_companion_id = ? AND op_id = ?",
      )
      .get(fromHostId, fromCompanionId, opId);
    return this.parseRow<CompanionDelegation>(r, "companion_delegations");
  }

  saveCompanionDelegation(
    delegation: CompanionDelegation,
    meta?: { direction?: CompanionDelegationDirection; opId?: string | null },
  ) {
    const direction: CompanionDelegationDirection =
      meta?.direction ?? (delegation.transportMode === "local" ? "local" : "outbound");
    const opId = meta?.opId ?? null;
    this.db
      .stmt<[string, string, string, string, string, string, string | null, string, number, number, string]>(
        `INSERT INTO companion_delegations (
           delegation_id, direction, from_host_id, from_companion_id, to_host_id, to_companion_id,
           op_id, status, version, updated_at, data
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(delegation_id) DO UPDATE SET
           status = excluded.status,
           version = excluded.version,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        delegation.delegationId,
        direction,
        delegation.fromCompanion.hostId,
        delegation.fromCompanion.companionId,
        delegation.toCompanion.hostId,
        delegation.toCompanion.companionId,
        opId,
        delegation.status,
        delegation.version,
        delegation.updatedAt,
        JSON.stringify(delegation),
      );
    this.emit({ type: "companion.delegation.upserted", delegation });
  }

  deleteCompanionDelegationsForCompanion(companionId: string) {
    this.db
      .stmt<[string, string]>("DELETE FROM companion_delegations WHERE from_companion_id = ? OR to_companion_id = ?")
      .run(companionId, companionId);
  }

  companionMatters(companionId: string): CompanionMatter[] {
    return this.parseRows<CompanionMatter>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM companion_matters WHERE companion_id = ? ORDER BY updated_at DESC")
        .all(companionId),
      "companion_matters",
    );
  }

  companionMatter(matterId: string): CompanionMatter | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companion_matters WHERE matter_id = ?").get(matterId);
    return this.parseRow<CompanionMatter>(r, "companion_matters");
  }

  companionMatterBySlug(companionId: string, slug: string): CompanionMatter | null {
    const r = this.db
      .stmt<[string, string], DataRow>("SELECT data FROM companion_matters WHERE companion_id = ? AND slug = ?")
      .get(companionId, slug);
    return this.parseRow<CompanionMatter>(r, "companion_matters");
  }

  saveCompanionMatter(matter: CompanionMatter) {
    this.db
      .stmt<[string, string, string, string, number, string]>(
        `INSERT INTO companion_matters (matter_id, companion_id, slug, status, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(matter_id) DO UPDATE SET
           slug = excluded.slug,
           status = excluded.status,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(matter.matterId, matter.companionId, matter.slug, matter.status, matter.updatedAt, JSON.stringify(matter));
    this.emit({ type: "companion.matter.upserted", matter });
  }

  recordCompanionMemoryAccess(companionId: string, relPath: string, accessedAt: number) {
    this.db
      .stmt<[string, string, number]>(
        `INSERT INTO companion_memory_stats (companion_id, rel_path, last_accessed_at, access_count)
         VALUES (?, ?, ?, 1)
         ON CONFLICT(companion_id, rel_path) DO UPDATE SET
           last_accessed_at = MAX(companion_memory_stats.last_accessed_at, excluded.last_accessed_at),
           access_count = companion_memory_stats.access_count + 1`,
      )
      .run(companionId, relPath, accessedAt);
  }

  companionMemoryStats(companionId: string): CompanionMemoryStat[] {
    const rows = this.db
      .stmt<[string], { companion_id: string; rel_path: string; last_accessed_at: number; access_count: number }>(
        `SELECT companion_id, rel_path, last_accessed_at, access_count
         FROM companion_memory_stats
         WHERE companion_id = ?
         ORDER BY last_accessed_at DESC`,
      )
      .all(companionId);
    return rows.map((r) => ({
      companionId: r.companion_id,
      relPath: r.rel_path,
      lastAccessedAt: r.last_accessed_at,
      accessCount: r.access_count,
    }));
  }

  companionMemoryRuns(companionId: string, limit = 50): CompanionMemoryRun[] {
    return this.parseRows<CompanionMemoryRun>(
      this.db
        .stmt<[string, number], DataRow>(
          "SELECT data FROM companion_memory_runs WHERE companion_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(companionId, limit),
      "companion_memory_runs",
    );
  }

  companionMemoryRun(runId: string): CompanionMemoryRun | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM companion_memory_runs WHERE run_id = ?").get(runId);
    return this.parseRow<CompanionMemoryRun>(r, "companion_memory_runs");
  }

  saveCompanionMemoryRun(run: CompanionMemoryRun) {
    this.db
      .stmt<[string, string, string, string, number, string]>(
        `INSERT INTO companion_memory_runs (run_id, companion_id, kind, status, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET
           kind = excluded.kind,
           status = excluded.status,
           data = excluded.data`,
      )
      .run(run.runId, run.companionId, run.kind, run.status, run.createdAt, JSON.stringify(run));
    this.emit({ type: "companion.memory.run.upserted", run });
  }

  emitCompanionMemoryUpdated(companionId: string, memoryRevision: string | null, changedFiles: string[]) {
    this.emit({ type: "companion.memory.updated", companionId, memoryRevision, changedFiles });
  }

  companionTriggers(companionId?: string): CompanionTriggerRule[] {
    const rows = companionId
      ? this.db
          .stmt<[string], DataRow>("SELECT data FROM companion_triggers WHERE companion_id = ? ORDER BY slug ASC")
          .all(companionId)
      : this.db.stmt<[], DataRow>("SELECT data FROM companion_triggers ORDER BY companion_id ASC, slug ASC").all();
    return this.parseRows<CompanionTriggerRule>(rows, "companion_triggers");
  }

  companionTrigger(triggerId: string): CompanionTriggerRule | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_triggers WHERE trigger_id = ?")
      .get(triggerId);
    return this.parseRow<CompanionTriggerRule>(r, "companion_triggers");
  }

  companionTriggerBySlug(companionId: string, slug: string): CompanionTriggerRule | null {
    const r = this.db
      .stmt<[string, string], DataRow>("SELECT data FROM companion_triggers WHERE companion_id = ? AND slug = ?")
      .get(companionId, slug);
    return this.parseRow<CompanionTriggerRule>(r, "companion_triggers");
  }

  companionTriggerByPublicHookId(publicHookId: string): CompanionTriggerRule | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_triggers WHERE public_hook_id = ?")
      .get(publicHookId);
    return this.parseRow<CompanionTriggerRule>(r, "companion_triggers");
  }

  saveCompanionTrigger(trigger: CompanionTriggerRule) {
    const publicHookId = trigger.source.type === "webhook" ? (trigger.source.relayPublicHookId ?? null) : null;
    this.db
      .stmt<[string, string, string, string | null, number, string]>(
        `INSERT INTO companion_triggers (trigger_id, companion_id, slug, public_hook_id, enabled, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(trigger_id) DO UPDATE SET
           slug = excluded.slug,
           public_hook_id = excluded.public_hook_id,
           enabled = excluded.enabled,
           data = excluded.data`,
      )
      .run(
        trigger.triggerId,
        trigger.companionId,
        trigger.slug,
        publicHookId,
        trigger.enabled ? 1 : 0,
        JSON.stringify(trigger),
      );
    this.emit({ type: "companion.trigger.upserted", trigger });
  }

  deleteCompanionTrigger(triggerId: string): boolean {
    const r = this.db.stmt<[string]>("DELETE FROM companion_triggers WHERE trigger_id = ?").run(triggerId);
    return r.changes > 0;
  }

  companionTriggerRuns(companionId: string, opts?: { triggerId?: string; limit?: number }): CompanionTriggerRun[] {
    const limit = Math.min(500, Math.max(1, Math.trunc(opts?.limit ?? 100)));
    const rows = opts?.triggerId
      ? this.db
          .stmt<[string, string, number], DataRow>(
            "SELECT data FROM companion_trigger_runs WHERE companion_id = ? AND trigger_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(companionId, opts.triggerId, limit)
      : this.db
          .stmt<[string, number], DataRow>(
            "SELECT data FROM companion_trigger_runs WHERE companion_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(companionId, limit);
    return this.parseRows<CompanionTriggerRun>(rows, "companion_trigger_runs");
  }

  companionTriggerRunByEvent(companionId: string, triggerId: string, eventId: string): CompanionTriggerRun | null {
    const r = this.db
      .stmt<[string, string, string], DataRow>(
        "SELECT data FROM companion_trigger_runs WHERE companion_id = ? AND trigger_id = ? AND event_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(companionId, triggerId, eventId);
    return this.parseRow<CompanionTriggerRun>(r, "companion_trigger_runs");
  }

  saveCompanionTriggerRun(run: CompanionTriggerRun) {
    this.db
      .stmt<[string, string, string, string | null, string, number, string]>(
        `INSERT INTO companion_trigger_runs (run_id, trigger_id, companion_id, event_id, outcome, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id) DO UPDATE SET outcome = excluded.outcome, data = excluded.data`,
      )
      .run(run.runId, run.triggerId, run.companionId, run.eventId, run.outcome, run.createdAt, JSON.stringify(run));
    this.emit({ type: "companion.triggerRun.created", run });
  }

  companionNotificationRules(companionId?: string | null): CompanionNotificationRule[] {
    const rows =
      companionId === undefined
        ? this.db.stmt<[], DataRow>("SELECT data FROM companion_notification_rules").all()
        : companionId === null
          ? this.db.stmt<[], DataRow>("SELECT data FROM companion_notification_rules WHERE companion_id IS NULL").all()
          : this.db
              .stmt<[string], DataRow>("SELECT data FROM companion_notification_rules WHERE companion_id = ?")
              .all(companionId);
    return this.parseRows<CompanionNotificationRule>(rows, "companion_notification_rules");
  }

  companionNotificationRule(ruleId: string): CompanionNotificationRule | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM companion_notification_rules WHERE rule_id = ?")
      .get(ruleId);
    return this.parseRow<CompanionNotificationRule>(r, "companion_notification_rules");
  }

  companionNotificationRuleForCompanion(companionId: string | null): CompanionNotificationRule | null {
    const r =
      companionId === null
        ? this.db
            .stmt<[], DataRow>("SELECT data FROM companion_notification_rules WHERE companion_id IS NULL LIMIT 1")
            .get()
        : this.db
            .stmt<[string], DataRow>("SELECT data FROM companion_notification_rules WHERE companion_id = ? LIMIT 1")
            .get(companionId);
    return this.parseRow<CompanionNotificationRule>(r, "companion_notification_rules");
  }

  saveCompanionNotificationRule(rule: CompanionNotificationRule) {
    this.db
      .stmt<[string, string | null, string]>(
        `INSERT INTO companion_notification_rules (rule_id, companion_id, data)
         VALUES (?, ?, ?)
         ON CONFLICT(rule_id) DO UPDATE SET companion_id = excluded.companion_id, data = excluded.data`,
      )
      .run(rule.ruleId, rule.companionId, JSON.stringify(rule));
  }

  companionNotificationDeliveries(companionId: string, limit = 100): CompanionNotificationDelivery[] {
    const bounded = Math.min(500, Math.max(1, Math.trunc(limit)));
    return this.parseRows<CompanionNotificationDelivery>(
      this.db
        .stmt<[string, number], DataRow>(
          "SELECT data FROM companion_notification_deliveries WHERE companion_id = ? ORDER BY created_at DESC LIMIT ?",
        )
        .all(companionId, bounded),
      "companion_notification_deliveries",
    );
  }

  saveCompanionNotificationDelivery(delivery: CompanionNotificationDelivery) {
    this.db
      .stmt<[string, string, string, number, string]>(
        `INSERT INTO companion_notification_deliveries (delivery_id, companion_id, message_id, created_at, data)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET data = excluded.data`,
      )
      .run(delivery.deliveryId, delivery.companionId, delivery.messageId, delivery.createdAt, JSON.stringify(delivery));
    this.emit({ type: "companion.notification.delivered", delivery });
  }

  // ── agents ──
  agentCount(): number {
    return this.db.stmt<[], { n: number }>("SELECT COUNT(*) AS n FROM agents").get()?.n ?? 0;
  }

  /** Read only subagent cards of parents with a potential call-ID placeholder. Never load entire transcripts. */
  legacyCodexSubagentCards(): Extract<Item, { kind: "subagent" }>[] {
    const rows = this.db
      .stmt<[], DataRow>(
        `SELECT data FROM items WHERE kind = 'subagent' AND agent_id IN (
         SELECT json_extract(data, '$.parentId') FROM agents
         WHERE executor = 'codex' AND archived = 0 AND pinned = 0 AND native_id IS NULL AND turn_count = 1
           AND CASE WHEN json_valid(data) THEN
             json_extract(data, '$.nativeSubagent.nativeId') = json_extract(data, '$.nativeSubagent.parentToolCallId')
           END
       )`,
      )
      .all();
    return this.parseRows<Extract<Item, { kind: "subagent" }>>(rows, "items");
  }

  /** Verify a lost spawn link without deserializing other tool inputs or outputs. */
  hasCodexSpawn(agentId: string, turnId: string, callId: string, order: number): boolean {
    return !!this.db
      .stmt<[string, string, string, string, number]>(
        `SELECT 1 FROM items WHERE agent_id = ? AND turn_id = ? AND kind = 'tool_call'
        AND instr(data, ?) > 0 AND CASE WHEN json_valid(data) THEN
          json_extract(data, '$.callId') = ? AND json_extract(data, '$.order') = ?
          AND json_extract(data, '$.title') = 'spawnAgent' AND json_extract(data, '$.status') = 'completed'
        END LIMIT 1`,
      )
      .get(agentId, turnId, callId, callId, order);
  }

  nativeSubagentAgent(ownerAgentId: string, nativeId: string): Agent | null {
    const row = this.db
      .stmt<[string, string], DataRow>(
        `SELECT data FROM agents
         WHERE json_extract(data, '$.nativeSubagent.ownerAgentId') = ?
           AND json_extract(data, '$.nativeSubagent.nativeId') = ?
         LIMIT 1`,
      )
      .get(ownerAgentId, nativeId);
    return this.parseRow<Agent>(row, "agents", (a) => this.normalizeAgent(a));
  }

  /** Fast SQL COUNT(*) snapshot for L0 Environment Guidance — avoids full-table JSON.parse scans on agent.create. */
  workspaceEnvAssetCounts(
    workspaceId: string,
    repoKey: string | null,
  ): {
    activeSpecCount: number;
    peerHostCount: number;
  } {
    const activeSpecCount = repoKey
      ? (this.db
          .stmt<[string, string], { n: number }>(
            "SELECT COUNT(*) AS n FROM specs WHERE (workspace_id = ? OR repo_key = ?) AND status = 'active'",
          )
          .get(workspaceId, repoKey)?.n ?? 0)
      : (this.db
          .stmt<[string], { n: number }>("SELECT COUNT(*) AS n FROM specs WHERE workspace_id = ? AND status = 'active'")
          .get(workspaceId)?.n ?? 0);

    const peerHostCount =
      this.db
        .stmt<[], { n: number }>("SELECT COUNT(*) AS n FROM peer_hosts WHERE json_extract(data, '$.enabled') = 1")
        .get()?.n ?? 0;

    return { activeSpecCount, peerHostCount };
  }

  private normalizeAgent(agent: Agent): Agent {
    if (
      agent.nativeGoal &&
      (agent.nativeRef?.nativeId !== agent.nativeGoal.nativeId || agent.nativeRef.executor !== agent.executor)
    ) {
      agent = { ...agent, nativeGoal: null };
    }
    if (
      agent.nativeTasks &&
      (agent.archived ||
        agent.nativeRef?.nativeId !== agent.nativeTasks.nativeId ||
        agent.nativeRef.executor !== agent.executor)
    ) {
      agent = { ...agent, nativeTasks: null };
    }
    if (typeof agent.pendingNativeTitle !== "string") return agent;
    const normalized = clampText(agent.pendingNativeTitle.trim(), 200) || null;
    return normalized === agent.pendingNativeTitle ? agent : { ...agent, pendingNativeTitle: normalized };
  }
  agents(): Agent[] {
    return this.parseRows<Agent>(this.db.stmt<[], DataRow>("SELECT data FROM agents").all(), "agents", (a) =>
      this.normalizeAgent(a),
    ).sort((a, b) => a.createdAt - b.createdAt);
  }
  activeAgents(): Agent[] {
    return this.parseRows<Agent>(
      this.db.stmt<[], DataRow>("SELECT data FROM agents WHERE archived = 0").all(),
      "agents",
      (a) => this.normalizeAgent(a),
    ).sort((a, b) => a.createdAt - b.createdAt);
  }
  agentsToRecover(): Agent[] {
    return this.parseRows<Agent>(
      this.db
        .stmt<[], DataRow>(
          `SELECT data FROM agents WHERE archived = 0 AND (
           state IN ('running', 'waiting', 'pending') OR
           CASE WHEN json_valid(data) THEN json_extract(data, '$.compacting') OR json_type(data, '$.nativeTasks') = 'object' ELSE 0 END
         ) ORDER BY created_at`,
        )
        .all(),
      "agents",
      (a) => this.normalizeAgent(a),
    );
  }

  activeAgentsById(ids: ReadonlySet<string>): Agent[] {
    if (!ids.size) return [];
    return this.parseRows<Agent>(
      this.db
        .stmt<[string], DataRow>(
          "SELECT data FROM agents WHERE id IN (SELECT value FROM json_each(?)) AND archived = 0",
        )
        .all(JSON.stringify([...ids])),
      "agents",
      (a) => this.normalizeAgent(a),
    );
  }
  activeAgentStatusRows(): Array<{ id: string; executor: string; state: string }> {
    return this.db
      .stmt<[], { id: string; executor: string; state: string }>(
        "SELECT id, executor, state FROM agents WHERE archived = 0",
      )
      .all();
  }
  countArchivedAgentsForScope(agentId: string, rootAgentId: string, workspaceIds: readonly string[]): number {
    return (
      this.db
        .stmt<[string, string, string, string], { n: number }>(
          `SELECT COUNT(*) AS n FROM agents a
           WHERE a.archived = 1
             AND (
               a.id IN (?, ?)
               OR a.workspace_id IN (SELECT value FROM json_each(?))
               OR json_extract(a.data, '$.coordinationId') = ?
             )`,
        )
        .get(agentId, rootAgentId, JSON.stringify(workspaceIds), rootAgentId)?.n ?? 0
    );
  }
  agentsByWorkspace(workspaceId: string, opts?: { includeArchived?: boolean }): Agent[] {
    const rows = opts?.includeArchived
      ? this.db.stmt<[string], DataRow>("SELECT data FROM agents WHERE workspace_id = ?").all(workspaceId)
      : this.db
          .stmt<[string], DataRow>("SELECT data FROM agents WHERE workspace_id = ? AND archived = 0")
          .all(workspaceId);
    return this.parseRows<Agent>(rows, "agents", (a) => this.normalizeAgent(a)).sort(
      (a, b) => a.createdAt - b.createdAt,
    );
  }
  agent(id: string): Agent | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM agents WHERE id = ?").get(id);
    return this.parseRow<Agent>(r, "agents", (a) => this.normalizeAgent(a));
  }
  agentByNativeRef(workspaceId: string, executor: string, nativeId: string): Agent | null {
    // Use UNION so SQLite seeks `agents_native_ref` and `agent_native_sessions` indexes instead of scanning `agents`.
    const r = this.db
      .stmt<[string, string, string, string, string, string], DataRow>(
        `SELECT data FROM (
           SELECT id, archived, updated_at, data FROM agents
           WHERE workspace_id = ? AND native_executor = ? AND native_id = ?
           UNION
           SELECT a.id, a.archived, a.updated_at, a.data FROM agents a
           JOIN agent_native_sessions s ON s.agent_id = a.id
           WHERE a.workspace_id = ? AND s.executor = ? AND s.native_id = ?
         )
         ORDER BY archived ASC, updated_at DESC
         LIMIT 1`,
      )
      .get(workspaceId, executor, nativeId, workspaceId, executor, nativeId);
    return this.parseRow<Agent>(r, "agents", (a) => this.normalizeAgent(a));
  }
  agentsByNativeRef(executor: string, nativeId: string): Agent[] {
    return this.parseRows<Agent>(
      this.db
        .stmt<[string, string, string, string], DataRow>(
          `SELECT data FROM (
             SELECT id, archived, updated_at, data FROM agents
             WHERE native_executor = ? AND native_id = ?
             UNION
             SELECT a.id, a.archived, a.updated_at, a.data FROM agents a
             JOIN agent_native_sessions s ON s.agent_id = a.id
             WHERE s.executor = ? AND s.native_id = ?
           )
           ORDER BY archived ASC, updated_at DESC`,
        )
        .all(executor, nativeId, executor, nativeId),
      "agents",
      (a) => this.normalizeAgent(a),
    );
  }
  snapshotAgents(archivedLimit = 200): { agents: Agent[]; archivedAgentTotal: number } {
    const limit = Math.max(0, Math.trunc(archivedLimit));
    const active = this.parseRows<Agent>(
      this.db.stmt<[], DataRow>("SELECT data FROM agents WHERE archived = 0").all(),
      "agents",
      (a) => this.normalizeAgent(a),
    );
    const archivedAgentTotal =
      this.db.stmt<[], { n: number }>("SELECT count(*) AS n FROM agents WHERE archived = 1").get()?.n ?? 0;
    const archived =
      limit > 0
        ? this.parseRows<Agent>(
            this.db
              .stmt<[number], DataRow>(
                "SELECT data FROM agents WHERE archived = 1 ORDER BY updated_at DESC, id DESC LIMIT ?",
              )
              .all(limit),
            "agents",
            (a) => this.normalizeAgent(a),
          )
        : [];
    const agents = [...active, ...archived].sort((a, b) => a.createdAt - b.createdAt);
    return { agents, archivedAgentTotal };
  }
  archivedAgentCountForWorkspaces(workspaceIds: ReadonlySet<string> | readonly string[]): number {
    const ids = Array.isArray(workspaceIds) ? workspaceIds : [...workspaceIds];
    if (ids.length === 0) return 0;
    return (
      this.db
        .stmt<[string], { n: number }>(
          "SELECT count(*) AS n FROM agents WHERE archived = 1 AND workspace_id IN (SELECT value FROM json_each(?))",
        )
        .get(JSON.stringify(ids))?.n ?? 0
    );
  }
  agentLastSeq(agentId: string): number {
    const r = this.db.stmt<[string], { last_seq: number }>("SELECT last_seq FROM agents WHERE id = ?").get(agentId);
    return r?.last_seq ?? 0;
  }
  saveAgent(rawAgent: Agent) {
    const a = this.normalizeAgent(rawAgent);
    this.db
      .stmt<
        [
          string,
          string,
          string,
          string,
          number,
          number | null,
          number,
          string,
          string | null,
          string | null,
          number,
          number,
          string,
        ]
      >(
        `INSERT INTO agents (
           id, workspace_id, executor, state, archived, archived_at, pinned, title,
           native_executor, native_id, created_at, updated_at, data
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           executor = excluded.executor,
           state = excluded.state,
           archived = excluded.archived,
           archived_at = excluded.archived_at,
           pinned = excluded.pinned,
           title = excluded.title,
           native_executor = excluded.native_executor,
           native_id = excluded.native_id,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        a.id,
        a.workspaceId,
        a.executor,
        a.state,
        a.archived ? 1 : 0,
        a.archived ? (a.archivedAt ?? a.updatedAt) : null,
        a.pinned ? 1 : 0,
        a.title,
        a.nativeRef?.executor ?? null,
        a.nativeRef?.nativeId ?? null,
        a.createdAt,
        a.updatedAt,
        JSON.stringify(a),
      );
    const upsertNativeSession = this.db.stmt<[string, string, string, number]>(
      `INSERT INTO agent_native_sessions (agent_id, executor, native_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(agent_id, executor, native_id) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)`,
    );
    if (a.nativeRef) {
      upsertNativeSession.run(a.id, a.nativeRef.executor, a.nativeRef.nativeId, a.updatedAt);
    }
    if (a.nativeSessions?.length) {
      for (const s of a.nativeSessions) {
        upsertNativeSession.run(a.id, s.executor, s.nativeId, s.updatedAt);
      }
    }
    this.historyHook?.onAgentSaved?.(a);
    this.emit({ type: "agent.upserted", agent: a });
  }

  // ── conversation ──
  turn(id: string): Turn | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM turns WHERE id = ?").get(id);
    return this.parseRow<Turn>(r, "turns");
  }
  turns(agentId: string): Turn[] {
    return this.parseRows<Turn>(
      this.db.stmt<[string], DataRow>("SELECT data FROM turns WHERE agent_id = ? ORDER BY idx").all(agentId),
      "turns",
    );
  }
  latestTurn(agentId: string): Turn | null {
    const r = this.db
      .stmt<[string], DataRow>("SELECT data FROM turns WHERE agent_id = ? ORDER BY idx DESC LIMIT 1")
      .get(agentId);
    return this.parseRow<Turn>(r, "turns");
  }
  recentTurnsBefore(agentId: string, beforeIndex: number, limit: number): Turn[] {
    const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.parseRows<Turn>(
      this.db
        .stmt<[string, number, number], DataRow>(
          "SELECT data FROM turns WHERE agent_id = ? AND idx > 0 AND idx < ? ORDER BY idx DESC LIMIT ?",
        )
        .all(agentId, beforeIndex, safeLimit),
      "turns",
    );
  }
  turnsWindow(
    agentId: string,
    opts?: { aroundTurn?: number; afterTurn?: number; beforeTurn?: number; limit?: number },
  ): TurnsWindowResult {
    const aroundTurn =
      opts?.aroundTurn !== undefined && Number.isFinite(opts.aroundTurn) ? Math.trunc(opts.aroundTurn) : null;
    const afterTurn =
      opts?.afterTurn !== undefined && Number.isFinite(opts.afterTurn) ? Math.trunc(opts.afterTurn) : null;
    const beforeTurn =
      opts?.beforeTurn !== undefined && Number.isFinite(opts.beforeTurn) ? Math.trunc(opts.beforeTurn) : null;
    const rawLimit = opts?.limit !== undefined && Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : null;

    if (aroundTurn === null && afterTurn === null && beforeTurn === null && rawLimit === null) {
      const all = this.turns(agentId);
      return {
        turns: all,
        hasMore: false,
        oldestTurnIndex: all[0]?.index ?? null,
        hasNewer: false,
        newestTurnIndex: all.at(-1)?.index ?? null,
      };
    }

    const limit = rawLimit !== null ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 40;
    const existsOlder = (idx: number) =>
      Boolean(
        this.db
          .stmt<[string, number], { ok: number }>("SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx < ? LIMIT 1")
          .get(agentId, idx),
      );
    const existsNewer = (idx: number) =>
      Boolean(
        this.db
          .stmt<[string, number], { ok: number }>("SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx > ? LIMIT 1")
          .get(agentId, idx),
      );

    if (aroundTurn !== null) {
      const center = aroundTurn;
      const leftAsc = this.parseRows<Turn>(
        this.db
          .stmt<[string, number, number], DataRow>(
            "SELECT data FROM turns WHERE agent_id = ? AND idx <= ? ORDER BY idx DESC LIMIT ?",
          )
          .all(agentId, center, limit + 1),
        "turns",
      ).reverse();
      const rightAsc = this.parseRows<Turn>(
        this.db
          .stmt<[string, number, number], DataRow>(
            "SELECT data FROM turns WHERE agent_id = ? AND idx > ? ORDER BY idx ASC LIMIT ?",
          )
          .all(agentId, center, limit + 1),
        "turns",
      );

      let wantLeft = Math.min(leftAsc.length, Math.ceil(limit / 2));
      let wantRight = Math.min(rightAsc.length, limit - wantLeft);
      if (wantLeft + wantRight < limit) {
        wantLeft = Math.min(leftAsc.length, limit - wantRight);
      }
      if (wantLeft + wantRight < limit) {
        wantRight = Math.min(rightAsc.length, limit - wantLeft);
      }

      const turns = [...leftAsc.slice(leftAsc.length - wantLeft), ...rightAsc.slice(0, wantRight)];
      const oldestTurnIndex = turns[0]?.index ?? null;
      const newestTurnIndex = turns.at(-1)?.index ?? null;
      return {
        turns,
        hasMore: oldestTurnIndex !== null ? existsOlder(oldestTurnIndex) : false,
        oldestTurnIndex,
        hasNewer: newestTurnIndex !== null ? existsNewer(newestTurnIndex) : false,
        newestTurnIndex,
      };
    }

    if (afterTurn !== null) {
      const cutoff = afterTurn;
      const rows = this.db
        .stmt<[string, number, number], DataRow>(
          "SELECT data FROM turns WHERE agent_id = ? AND idx > ? ORDER BY idx ASC LIMIT ?",
        )
        .all(agentId, cutoff, limit + 1);
      const hasNewer = rows.length > limit;
      const pageRows = hasNewer ? rows.slice(0, limit) : rows;
      const turns = this.parseRows<Turn>(pageRows, "turns");
      const oldestTurnIndex = turns[0]?.index ?? null;
      const newestTurnIndex = turns.at(-1)?.index ?? null;
      return {
        turns,
        hasMore:
          oldestTurnIndex !== null
            ? existsOlder(oldestTurnIndex)
            : Boolean(
                this.db
                  .stmt<[string, number], { ok: number }>(
                    "SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx <= ? LIMIT 1",
                  )
                  .get(agentId, cutoff),
              ),
        oldestTurnIndex,
        hasNewer,
        newestTurnIndex,
      };
    }

    const rows =
      beforeTurn !== null
        ? this.db
            .stmt<[string, number, number], DataRow>(
              "SELECT data FROM turns WHERE agent_id = ? AND idx < ? ORDER BY idx DESC LIMIT ?",
            )
            .all(agentId, beforeTurn, limit + 1)
        : this.db
            .stmt<[string, number], DataRow>("SELECT data FROM turns WHERE agent_id = ? ORDER BY idx DESC LIMIT ?")
            .all(agentId, limit + 1);
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const turns = this.parseRows<Turn>(pageRows, "turns").reverse();
    const oldestTurnIndex = turns[0]?.index ?? null;
    const newestTurnIndex = turns.at(-1)?.index ?? null;
    const hasNewer =
      beforeTurn !== null
        ? newestTurnIndex !== null
          ? existsNewer(newestTurnIndex)
          : Boolean(
              this.db
                .stmt<[string, number], { ok: number }>(
                  "SELECT 1 AS ok FROM turns WHERE agent_id = ? AND idx >= ? LIMIT 1",
                )
                .get(agentId, beforeTurn),
            )
        : false;
    return { turns, hasMore, oldestTurnIndex, hasNewer, newestTurnIndex };
  }

  /** Fit a contiguous window to the stored JSON size before parsing items or overlaying the live tail. */
  fitConversationWindow(agentId: string, page: TurnsWindowResult, maxBytes: number, anchor: number): TurnsWindowResult {
    if (page.turns.length <= 1) return page;
    const itemSizes = this.db
      .stmt<[string, string], { turn_id: string; bytes: number }>(
        `SELECT turn_id, SUM(length(CAST(data AS BLOB))) AS bytes
         FROM items WHERE agent_id = ? AND turn_id IN (SELECT value FROM json_each(?))
         GROUP BY turn_id`,
      )
      .all(agentId, JSON.stringify(page.turns.map((turn) => turn.id)));
    const byTurn = new Map(itemSizes.map(({ turn_id, bytes }) => [turn_id, bytes]));
    const sizes = page.turns.map((turn) => Buffer.byteLength(JSON.stringify(turn)) + (byTurn.get(turn.id) ?? 0));
    let start = anchor;
    let end = anchor;
    let remaining = maxBytes - (sizes[anchor] ?? 0);
    while (remaining > 0) {
      const older = sizes[start - 1] ?? Infinity;
      const newer = sizes[end + 1] ?? Infinity;
      if (older > remaining && newer > remaining) break;
      if (older <= remaining && (newer > remaining || anchor - start <= end - anchor)) {
        start--;
        remaining -= older;
      } else {
        end++;
        remaining -= newer;
      }
    }
    const sliced = page.turns.slice(start, end + 1);
    return {
      turns: sliced,
      hasMore: page.hasMore || start > 0,
      hasNewer: page.hasNewer || end + 1 < page.turns.length,
      oldestTurnIndex: sliced[0]?.index ?? page.oldestTurnIndex,
      newestTurnIndex: sliced.at(-1)?.index ?? page.newestTurnIndex,
    };
  }

  conversationDeltaSince(
    agentId: string,
    sinceSeq: number,
    maxEventScan = 1500,
  ): { turns: Turn[]; items: Item[]; removedItemIds: string[] } | null {
    const currentSeq = this.lastSeq();
    if (
      !Number.isSafeInteger(sinceSeq) ||
      sinceSeq < 0 ||
      sinceSeq > currentSeq ||
      sinceSeq < this.oldestResumableSeq() ||
      currentSeq - sinceSeq > maxEventScan
    ) {
      return null;
    }
    const rows = sinceSeq === currentSeq ? [] : this.eventsSinceRaw(sinceSeq, maxEventScan + 1);
    if (rows.length > maxEventScan) return null;
    const changedTurnIds = new Set<string>();
    const changedItemIds = new Set<string>();
    const removedItemIds = new Set<string>();
    for (const row of rows) {
      if (!row.data.includes(agentId)) continue;
      if (
        !row.data.includes("turn.upserted") &&
        !row.data.includes("item.upserted") &&
        !row.data.includes("item.removed")
      ) {
        continue;
      }
      const parsed = this.parseJson<Record<string, unknown>>(row.data, "events");
      if (!parsed) continue;
      if (parsed.type === "turn.upserted") {
        const turn = parsed.turn as { agentId?: unknown; id?: unknown } | undefined;
        if (turn?.agentId === agentId && typeof turn.id === "string") {
          changedTurnIds.add(turn.id);
        }
      } else if (parsed.type === "item.upserted") {
        const item = parsed.item as { agentId?: unknown; id?: unknown; turnId?: unknown } | undefined;
        if (item?.agentId === agentId && typeof item.id === "string") {
          removedItemIds.delete(item.id);
          changedItemIds.add(item.id);
          if (typeof item.turnId === "string") changedTurnIds.add(item.turnId);
        }
      } else if (parsed.type === "item.removed") {
        if (parsed.agentId === agentId && typeof parsed.itemId === "string") {
          changedItemIds.delete(parsed.itemId);
          removedItemIds.add(parsed.itemId);
        }
      }
    }
    const turns: Turn[] = [];
    for (const turnId of changedTurnIds) {
      const turn = this.turn(turnId);
      if (turn && turn.agentId === agentId) turns.push(turn);
    }
    turns.sort((a, b) => a.index - b.index);
    const items: Item[] = [];
    for (const itemId of changedItemIds) {
      const item = this.item(itemId);
      if (item && item.agentId === agentId) items.push(item);
      else removedItemIds.add(itemId);
    }
    return { turns, items, removedItemIds: [...removedItemIds] };
  }

  turnsPage(
    agentId: string,
    opts?: { beforeTurn?: number; limit?: number },
  ): { turns: Turn[]; hasMore: boolean; oldestTurnIndex: number | null } {
    const win = this.turnsWindow(agentId, opts);
    return { turns: win.turns, hasMore: win.hasMore, oldestTurnIndex: win.oldestTurnIndex };
  }
  turnsWithStatus(status: Turn["status"]): Turn[] {
    return this.parseRows<Turn>(
      this.db.stmt<[Turn["status"]], DataRow>("SELECT data FROM turns WHERE status = ?").all(status),
      "turns",
    );
  }
  runningTurns(): Turn[] {
    return this.turnsWithStatus("running");
  }
  saveTurn(t: Turn) {
    this.db
      .stmt<[string, string, number, string, string]>(
        "INSERT INTO turns (id, agent_id, idx, status, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data",
      )
      .run(t.id, t.agentId, t.index, t.status, JSON.stringify(t));
    if (t.index > 0) {
      this.db
        .stmt<[number, string, number]>("UPDATE agents SET turn_count = ? WHERE id = ? AND turn_count < ?")
        .run(t.index, t.agentId, t.index);
    }
    this.emit({ type: "turn.upserted", turn: t });
  }
  item(id: string): Item | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM items WHERE id = ?").get(id);
    return this.parseRow<Item>(r, "items");
  }
  items(agentId: string): Item[] {
    return this.parseRows<Item>(
      this.db.stmt<[string], DataRow>("SELECT data FROM items WHERE agent_id = ?").all(agentId),
      "items",
    );
  }
  delegationItem(agentId: string, assignmentId: string): Extract<Item, { kind: "delegation" }> | null {
    const row = this.db
      .stmt<[string, string], DataRow>(
        "SELECT data FROM items WHERE kind = 'delegation' AND agent_id = ? AND json_extract(data, '$.assignmentId') = ? LIMIT 1",
      )
      .get(agentId, assignmentId);
    return this.parseRow<Extract<Item, { kind: "delegation" }>>(row, "items");
  }
  crossQuestionItem(agentId: string, questionId: string): Extract<Item, { kind: "cross_question" }> | null {
    const row = this.db
      .stmt<[string, string], DataRow>(
        "SELECT data FROM items WHERE kind = 'cross_question' AND agent_id = ? AND json_extract(data, '$.questionId') = ? LIMIT 1",
      )
      .get(agentId, questionId);
    return this.parseRow<Extract<Item, { kind: "cross_question" }>>(row, "items");
  }
  maxItemOrder(agentId: string, turnId: string): number {
    return (
      this.db
        .stmt<[string, string], { n: number }>(
          "SELECT COALESCE(MAX(json_extract(data, '$.order')), 0) AS n FROM items WHERE agent_id = ? AND turn_id = ?",
        )
        .get(agentId, turnId)?.n ?? 0
    );
  }
  itemsForTurns(agentId: string, turnIds: readonly string[], includePendingFollowUps = true): Item[] {
    if (turnIds.length === 0) {
      return includePendingFollowUps ? this.pendingFollowUps(agentId) : [];
    }
    const items = this.parseRows<Item>(
      this.db
        .stmt<[string, string], DataRow>(
          "SELECT data FROM items WHERE agent_id = ? AND turn_id IN (SELECT value FROM json_each(?))",
        )
        .all(agentId, JSON.stringify(turnIds)),
      "items",
    );
    if (!includePendingFollowUps) return items;
    const wantedTurns = new Set(turnIds);
    for (const followUp of this.pendingFollowUps(agentId)) {
      if (!wantedTurns.has(followUp.turnId)) items.push(followUp);
    }
    return items;
  }
  pendingCarriedContext(agentId: string): Extract<Item, { kind: "carried_context" }> | null {
    const row = this.db
      .stmt<[string], DataRow>(
        "SELECT data FROM items WHERE kind = 'carried_context' AND status = 'pending' AND agent_id = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(agentId);
    return this.parseRow<Extract<Item, { kind: "carried_context" }>>(row, "items");
  }
  allItems(): Item[] {
    return this.parseRows<Item>(this.db.stmt<[], DataRow>("SELECT data FROM items").all(), "items");
  }
  activeStreamingItems(): Item[] {
    return this.parseRows<Item>(
      this.db
        .stmt<[], DataRow>(
          `SELECT data FROM items
           WHERE (kind IN ('agent_message', 'reasoning') AND status = 'streaming')
              OR (kind IN ('tool_call', 'subagent') AND status = 'running')
              OR (kind IN ('permission_request', 'question', 'follow_up') AND status = 'pending')`,
        )
        .all(),
      "items",
    );
  }
  pendingFollowUps(agentId: string): Extract<Item, { kind: "follow_up" }>[] {
    return this.parseRows<Extract<Item, { kind: "follow_up" }>>(
      this.db
        .stmt<[string], DataRow>(
          "SELECT data FROM items WHERE agent_id = ? AND kind = 'follow_up' AND status = 'pending'",
        )
        .all(agentId),
      "items",
    ).sort((a, b) => a.position - b.position);
  }
  openRequests(agentId: string): Extract<Item, { kind: "permission_request" | "question" }>[] {
    return this.parseRows<Extract<Item, { kind: "permission_request" | "question" }>>(
      this.db
        .stmt<[string], DataRow>(
          "SELECT data FROM items WHERE agent_id = ? AND kind IN ('permission_request', 'question') AND status = 'pending'",
        )
        .all(agentId),
      "items",
    );
  }
  /** Monotonic in-memory version bumped whenever any permission_request or question item is written. */
  pendingRequestsVersion = 0;
  /** Compact pending approval/question previews keyed by agentId in one query for zero-N+1 Mobile Hub rendering. */
  openPendingPreviews(agentIds?: ReadonlySet<string>): Record<string, AgentPendingPreview> {
    const rows = this.parseRows<Extract<Item, { kind: "permission_request" | "question" }>>(
      this.db
        .stmt<[], DataRow>(
          "SELECT data FROM items WHERE kind IN ('permission_request', 'question') AND status = 'pending' ORDER BY rowid ASC",
        )
        .all(),
      "items",
    );
    const out: Record<string, AgentPendingPreview> = {};
    for (const item of rows) {
      if (agentIds && !agentIds.has(item.agentId)) continue;
      const preview = projectAgentPendingPreview(item);
      if (preview) out[item.agentId] = preview;
    }
    return out;
  }
  saveItem(i: Item) {
    if (i.kind === "permission_request" || i.kind === "question") {
      this.pendingRequestsVersion++;
    }
    this.db
      .stmt<[string, string, string, string, string | null, string]>(
        `INSERT INTO items (id, agent_id, turn_id, kind, status, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, status = excluded.status, data = excluded.data`,
      )
      .run(i.id, i.agentId, i.turnId, i.kind, itemIndexStatus(i), JSON.stringify(i));
    if (i.kind === "tool_call" && i.diffs.length > 0) {
      const curRow = this.db
        .stmt<[string], { has_diff: number; modified_files: string | null }>(
          "SELECT has_diff, modified_files FROM agents WHERE id = ?",
        )
        .get(i.agentId);
      if (curRow) {
        let files: string[] = [];
        if (curRow.modified_files) {
          try {
            const parsed = JSON.parse(curRow.modified_files);
            if (Array.isArray(parsed)) files = parsed.filter((p): p is string => typeof p === "string");
          } catch {
            files = [];
          }
        }
        let changed = curRow.has_diff === 0;
        if (files.length < 32) {
          for (const d of i.diffs) {
            if (d.path && !files.includes(d.path) && files.length < 32) {
              files.push(d.path);
              changed = true;
            }
          }
        }
        if (changed) {
          this.db
            .stmt<[string, string]>("UPDATE agents SET has_diff = 1, modified_files = ? WHERE id = ?")
            .run(JSON.stringify(files), i.agentId);
        }
      }
    }
    if (i.kind === "error" || (i.kind === "tool_call" && i.status === "failed")) {
      this.db.stmt<[string]>("UPDATE agents SET has_error = 1 WHERE id = ? AND has_error = 0").run(i.agentId);
    }
    this.historyHook?.onItemSaved?.(i);
    this.emit({ type: "item.upserted", item: i });
  }
  deleteItem(agentId: string, itemId: string): boolean {
    const r = this.db.stmt<[string, string]>("DELETE FROM items WHERE id = ? AND agent_id = ?").run(itemId, agentId);
    if (r.changes) {
      this.historyHook?.onItemDeleted?.(agentId, itemId);
      this.emit({ type: "item.removed", agentId, itemId });
      return true;
    }
    return false;
  }
  /**
   * Bulk-persists initial copied history for a brand-new forked Agent inside an active transaction:
   * inserts all turns and items, updates denormalized agent stats once, indexes FTS5 in a single
   * SAVEPOINT batch, and skips redundant per-item SSE events for the unopened Agent.
   */
  saveForkedHistory(agentId: string, turns: readonly Turn[], items: readonly Item[]): void {
    const insertTurn = this.db.stmt<[string, string, number, string, string]>(
      "INSERT INTO turns (id, agent_id, idx, status, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data",
    );
    let maxTurnIndex = 0;
    for (const t of turns) {
      insertTurn.run(t.id, t.agentId, t.index, t.status, JSON.stringify(t));
      if (t.index > maxTurnIndex) maxTurnIndex = t.index;
    }
    const insertItem = this.db.stmt<[string, string, string, string, string | null, string]>(
      `INSERT INTO items (id, agent_id, turn_id, kind, status, data)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, status = excluded.status, data = excluded.data`,
    );
    let hasDiff = 0;
    let hasError = 0;
    const modifiedFiles: string[] = [];
    const modifiedFileSet = new Set<string>();
    for (const i of items) {
      if (i.kind === "permission_request" || i.kind === "question") {
        this.pendingRequestsVersion++;
      }
      insertItem.run(i.id, i.agentId, i.turnId, i.kind, itemIndexStatus(i), JSON.stringify(i));
      if (i.kind === "tool_call" && i.diffs.length > 0) {
        hasDiff = 1;
        if (modifiedFiles.length < 32) {
          for (const d of i.diffs) {
            if (d.path && !modifiedFileSet.has(d.path) && modifiedFiles.length < 32) {
              modifiedFileSet.add(d.path);
              modifiedFiles.push(d.path);
            }
          }
        }
      }
      if (i.kind === "error" || (i.kind === "tool_call" && i.status === "failed")) {
        hasError = 1;
      }
    }
    if (maxTurnIndex > 0 || hasDiff > 0 || hasError > 0) {
      const modifiedFilesJson = modifiedFiles.length > 0 ? JSON.stringify(modifiedFiles) : null;
      this.db
        .stmt<[number, number, number, string | null, string | null, number, string]>(
          `UPDATE agents
             SET turn_count = CASE WHEN turn_count < ? THEN ? ELSE turn_count END,
                 has_diff = CASE WHEN ? = 1 THEN 1 ELSE has_diff END,
                 modified_files = CASE WHEN ? IS NOT NULL THEN ? ELSE modified_files END,
                 has_error = CASE WHEN ? = 1 THEN 1 ELSE has_error END
           WHERE id = ?`,
        )
        .run(maxTurnIndex, maxTurnIndex, hasDiff, modifiedFilesJson, modifiedFilesJson, hasError, agentId);
    }
    if (items.length > 0) {
      if (this.historyHook?.onItemsSaved) {
        this.historyHook.onItemsSaved(items);
      } else if (this.historyHook?.onItemSaved) {
        for (const i of items) this.historyHook.onItemSaved(i);
      }
    }
  }
  checkpointItem(i: Item) {
    this.db
      .stmt<[string, string, string, string, string | null, string]>(
        `INSERT INTO items (id, agent_id, turn_id, kind, status, data)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, status = excluded.status, data = excluded.data`,
      )
      .run(i.id, i.agentId, i.turnId, i.kind, itemIndexStatus(i), JSON.stringify(i));
  }

  // ── receipts ──
  receiptBinding(commandId: string): { authorityId: string; digest: string } | null {
    const row = this.db
      .stmt<[string], { authority_id: string; digest: string }>(
        "SELECT authority_id, digest FROM receipt_bindings WHERE command_id = ?",
      )
      .get(commandId);
    return row ? { authorityId: row.authority_id, digest: row.digest } : null;
  }
  bindReceipt(commandId: string, authorityId: string, digest: string): void {
    this.db
      .stmt<[string, string, string]>("INSERT INTO receipt_bindings VALUES (?, ?, ?)")
      .run(commandId, authorityId, digest);
  }

  receipt(commandId: string): Receipt | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM receipts WHERE command_id = ?").get(commandId);
    return this.parseRow<Receipt>(r, "receipts");
  }
  saveReceipt(r: Receipt) {
    this.db
      .stmt<[string, string]>("INSERT INTO receipts (command_id, data) VALUES (?, ?)")
      .run(r.commandId, JSON.stringify(r));
  }

  finishReceipt(r: Receipt) {
    this.db
      .stmt<[string, string]>("UPDATE receipts SET data = ? WHERE command_id = ?")
      .run(JSON.stringify(r), r.commandId);
  }

  pruneReceipts(keepCount: number): number {
    const keep = Math.max(0, Math.trunc(keepCount));
    return this.db.transaction(() => {
      const cutoff = this.db
        .stmt<[number], { rowid: number }>("SELECT rowid FROM receipts ORDER BY rowid DESC LIMIT 1 OFFSET ?")
        .get(keep);
      if (!cutoff) return 0;
      this.db
        .stmt<[number]>(
          "DELETE FROM receipt_bindings WHERE command_id IN (SELECT command_id FROM receipts WHERE rowid <= ?)",
        )
        .run(cutoff.rowid);
      return this.db.stmt<[number]>("DELETE FROM receipts WHERE rowid <= ?").run(cutoff.rowid).changes;
    })();
  }

  executorsChanged(e: Extract<NewEvent, { type: "executors.updated" }>) {
    this.emit(e);
  }

  // ── worktree operations ──
  worktreeOps(): WorktreeOperation[] {
    return this.parseRows<WorktreeOperation>(
      this.db.stmt<[], DataRow>("SELECT data FROM worktree_operations ORDER BY created_at DESC").all(),
      "worktree_operations",
    );
  }
  worktreeOp(id: string): WorktreeOperation | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM worktree_operations WHERE id = ?").get(id);
    return this.parseRow<WorktreeOperation>(r, "worktree_operations");
  }
  saveWorktreeOp(op: WorktreeOperation) {
    this.db
      .stmt<[string, number, string]>(
        "INSERT INTO worktree_operations (id, created_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(op.id, op.createdAt, JSON.stringify(op));
    this.emit({ type: "worktreeOp.upserted", operation: op });
  }

  // ── orchestration: assignments, reports, cross-questions ──
  private normalizeAssignment(assignment: Assignment): Assignment {
    if (!assignment.blockerDetail) return assignment;
    const normalized = normalizeAssignmentBlockerDetail(assignment.blockerDetail);
    return normalized === assignment.blockerDetail ? assignment : { ...assignment, blockerDetail: normalized };
  }
  assignments(): Assignment[] {
    return this.parseRows<Assignment>(
      this.db.stmt<[], DataRow>("SELECT data FROM assignments ORDER BY created_at").all(),
      "assignments",
      (a) => this.normalizeAssignment(a),
    );
  }
  // Only the issuing Host can attribute a legacy operator sentinel, using
  // the bound authority of the creation receipt. Never infer from the target.
  snapshotAssignments(hostId: string, dataEpoch: string): Assignment[] {
    const assignments = this.assignments();
    const legacy = new Map(
      assignments
        .filter(
          (a) =>
            !a.fromCompanionId &&
            a.fromAgent.agentId === "operator" &&
            a.fromAgent.hostId === hostId &&
            a.fromAgent.dataEpoch === dataEpoch,
        )
        .map((a) => [a.id, a]),
    );
    if (!legacy.size) return assignments;
    const sources = this.assignmentOrigins(legacy);
    return assignments.map((a) => {
      const fromCompanionId = sources.get(a.id)?.companionId;
      return fromCompanionId ? { ...a, fromCompanionId } : a;
    });
  }

  assignmentCompanionOrigin(assignment: Assignment) {
    return this.assignmentOrigins(new Map([[assignment.id, assignment]])).get(assignment.id) ?? null;
  }

  private assignmentOrigins(assignments: Map<string, Assignment>) {
    const rows = this.db
      .stmt<[], { authority_id: string; data: string }>(
        "SELECT b.authority_id, r.data FROM receipt_bindings b JOIN receipts r ON b.command_id=r.command_id " +
          "WHERE b.authority_id GLOB 'companion:*:*' AND json_valid(r.data) AND json_extract(r.data,'$.status')='accepted' " +
          "AND json_extract(r.data,'$.result.coordinationId') IS NOT NULL",
      )
      .all();
    const sources = new Map<string, { companionId: string; turnId: string } | null>();
    for (const row of rows) {
      const [, id, turnId] = /^companion:([^:]+):([^:]+)$/.exec(row.authority_id) ?? [];
      const result = (JSON.parse(row.data) as Receipt).result;
      if (!id || !turnId || !result) continue;
      const ids =
        result.assignmentId && result.status
          ? [result.assignmentId]
          : result.count && result.assignmentIds
            ? result.assignmentIds.split(",")
            : [];
      for (const key of ids) {
        const assignment = assignments.get(key);
        if (!assignment || assignment.coordinationId !== result.coordinationId) continue;
        const prev = sources.get(key);
        sources.set(
          key,
          prev === undefined || (prev?.companionId === id && prev.turnId === turnId)
            ? { companionId: id, turnId }
            : null,
        );
      }
    }
    return sources;
  }
  assignmentForTarget(hostId: string, agentId: string): Assignment | null {
    const row = this.db
      .stmt<[string, string], DataRow>(
        "SELECT data FROM assignments WHERE json_extract(data, '$.toAgent.hostId') = ? AND json_extract(data, '$.toAgent.agentId') = ? LIMIT 1",
      )
      .get(hostId, agentId);
    return this.parseRow<Assignment>(row, "assignments", (a) => this.normalizeAssignment(a));
  }
  activeTurnAssignments(workspaceId: string): Assignment[] {
    return this.parseRows<Assignment>(
      this.db
        .stmt<[string], DataRow>(`
        SELECT assignment.data FROM turns AS t
        JOIN agents AS a ON a.id = t.agent_id
        JOIN assignments AS assignment ON assignment.id = json_extract(a.data, '$.assignmentId')
        WHERE t.status IN ('running', 'unknown') AND a.workspace_id = ?
      `)
        .all(workspaceId),
      "assignments",
      (a) => this.normalizeAssignment(a),
    );
  }
  queuedLocalAssignments(hostId: string, workspaceId: string): Assignment[] {
    return this.parseRows<Assignment>(
      this.db
        .stmt<[string, string], DataRow>(`
        SELECT data FROM assignments WHERE json_extract(data, '$.status') = 'queued'
        AND json_extract(data, '$.targetHostId') = ? AND json_extract(data, '$.targetWorkspaceId') = ?
        ORDER BY created_at, id
      `)
        .all(hostId, workspaceId),
      "assignments",
      (a) => this.normalizeAssignment(a),
    );
  }
  assignmentsByCoordination(coordinationId: string): Assignment[] {
    return this.parseRows<Assignment>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM assignments WHERE coordination_id = ? ORDER BY created_at")
        .all(coordinationId),
      "assignments",
      (a) => this.normalizeAssignment(a),
    );
  }
  assignment(id: string): Assignment | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM assignments WHERE id = ?").get(id);
    return this.parseRow<Assignment>(r, "assignments", (a) => this.normalizeAssignment(a));
  }
  saveAssignment(rawAssignment: Assignment) {
    const assignment = this.normalizeAssignment(rawAssignment);
    this.db
      .stmt<[string, string, number, string]>(
        "INSERT INTO assignments (id, coordination_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(assignment.id, assignment.coordinationId, assignment.createdAt, JSON.stringify(assignment));
    this.emit({ type: "assignment.upserted", assignment });
  }

  snapshotReports(assignments: Assignment[]): AgentReport[] {
    const pinned = new Set(assignments.flatMap(assignmentReportIds));
    return this.parseRows<AgentReport>(
      this.db
        .stmt<[string], DataRow>(`
        WITH ranked AS (
          SELECT id, row_number() OVER (
            PARTITION BY agent_id, coordination_id, json_extract(data, '$.assignmentId')
            ORDER BY created_at DESC, id DESC
          ) AS position FROM agent_reports
        )
        SELECT data FROM agent_reports WHERE id IN (
          SELECT id FROM ranked WHERE position = 1 UNION SELECT value FROM json_each(?)
        ) ORDER BY created_at, id
      `)
        .all(JSON.stringify([...pinned])),
      "agent_reports",
    );
  }

  reports(): AgentReport[] {
    return this.parseRows<AgentReport>(
      this.db.stmt<[], DataRow>("SELECT data FROM agent_reports ORDER BY created_at").all(),
      "agent_reports",
    );
  }
  reportsByCoordination(coordinationId: string): AgentReport[] {
    return this.parseRows<AgentReport>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM agent_reports WHERE coordination_id = ? ORDER BY created_at")
        .all(coordinationId),
      "agent_reports",
    );
  }
  reportsByAgent(agentId: string): AgentReport[] {
    return this.parseRows<AgentReport>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM agent_reports WHERE agent_id = ? ORDER BY created_at")
        .all(agentId),
      "agent_reports",
    );
  }
  report(id: string): AgentReport | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM agent_reports WHERE id = ?").get(id);
    return this.parseRow<AgentReport>(r, "agent_reports");
  }
  saveReport(report: AgentReport) {
    this.db
      .stmt<[string, string, string | null, number, string]>(
        "INSERT INTO agent_reports (id, agent_id, coordination_id, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(report.id, report.agentId, report.coordinationId, report.createdAt, JSON.stringify(report));
    this.emit({ type: "report.created", report });
  }

  crossQuestions(): CrossAgentQuestion[] {
    return this.parseRows<CrossAgentQuestion>(
      this.db.stmt<[], DataRow>("SELECT data FROM cross_questions ORDER BY created_at").all(),
      "cross_questions",
    );
  }
  crossQuestionsByCoordination(coordinationId: string): CrossAgentQuestion[] {
    return this.parseRows<CrossAgentQuestion>(
      this.db
        .stmt<[string], DataRow>("SELECT data FROM cross_questions WHERE coordination_id = ? ORDER BY created_at")
        .all(coordinationId),
      "cross_questions",
    );
  }
  crossQuestion(id: string): CrossAgentQuestion | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM cross_questions WHERE id = ?").get(id);
    return this.parseRow<CrossAgentQuestion>(r, "cross_questions");
  }
  saveCrossQuestion(question: CrossAgentQuestion) {
    this.db
      .stmt<[string, string | null, number, string]>(
        "INSERT INTO cross_questions (id, coordination_id, created_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(question.id, question.coordinationId, question.createdAt, JSON.stringify(question));
    this.emit({ type: "crossQuestion.upserted", question });
  }

  // ── peer hosts ──
  peerHosts(): PeerHostSummary[] {
    return this.parseRows<PeerHostSummary>(
      this.db.stmt<[], DataRow>("SELECT data FROM peer_hosts ORDER BY created_at").all(),
      "peer_hosts",
    );
  }
  peerHost(hostId: string): PeerHostSummary | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM peer_hosts WHERE host_id = ?").get(hostId);
    return this.parseRow<PeerHostSummary>(r, "peer_hosts");
  }
  savePeerHost(peer: PeerHostSummary) {
    this.db
      .stmt<[string, number, string]>(
        "INSERT INTO peer_hosts (host_id, created_at, data) VALUES (?, ?, ?) ON CONFLICT(host_id) DO UPDATE SET data = excluded.data",
      )
      .run(peer.hostId, Date.now(), JSON.stringify(peer));
    this.emit({ type: "peer.upserted", peer });
  }
  deletePeerHost(hostId: string) {
    const r = this.db.stmt<[string]>("DELETE FROM peer_hosts WHERE host_id = ?").run(hostId);
    if (r.changes) this.emit({ type: "peer.removed", hostId });
  }

  // ── computer sessions, audit & settings ──
  private normalizeComputerSession(session: ComputerSession): ComputerSession {
    const rawLabel = session.target?.label;
    const rawDetail = session.target?.detail;
    const label = typeof rawLabel === "string" ? trimAndClampText(rawLabel, 250) || "Window" : "Window";
    const detail = typeof rawDetail === "string" ? trimAndClampText(rawDetail, 250) || null : (rawDetail ?? null);
    if (session.target && label === session.target.label && detail === session.target.detail) {
      return session;
    }
    return { ...session, target: { ...session.target, label, detail } };
  }
  computerSessions(): ComputerSession[] {
    return this.parseRows<ComputerSession>(
      this.db.stmt<[], DataRow>("SELECT data FROM computer_sessions ORDER BY updated_at DESC").all(),
      "computer_sessions",
      (s) => this.normalizeComputerSession(s),
    ).filter(supportedComputerSession);
  }
  computerSession(id: string): ComputerSession | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM computer_sessions WHERE id = ?").get(id);
    const session = this.parseRow<ComputerSession>(r, "computer_sessions", (s) => this.normalizeComputerSession(s));
    return session && supportedComputerSession(session) ? session : null;
  }
  saveComputerSession(rawSession: ComputerSession) {
    const session = this.normalizeComputerSession(rawSession);
    this.db
      .stmt<[string, string | null, string | null, string, number, number, string]>(
        `INSERT INTO computer_sessions (id, agent_id, workspace_id, state, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           agent_id = excluded.agent_id,
           workspace_id = excluded.workspace_id,
           state = excluded.state,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        session.id,
        session.agentId,
        session.workspaceId,
        session.state,
        session.createdAt,
        session.updatedAt,
        JSON.stringify(session),
      );
    this.emit({ type: "computer.session.upserted", session });
  }
  deleteComputerSession(id: string) {
    const r = this.db.stmt<[string]>("DELETE FROM computer_sessions WHERE id = ?").run(id);
    if (r.changes) this.emit({ type: "computer.session.removed", sessionId: id });
  }
  computerHandoffRequested(sessionId: string, handoff: ComputerHandoffState) {
    this.emit({ type: "computer.handoff.requested", sessionId, handoff });
  }

  // ── runtime browser sessions ──
  private normalizeBrowserSession(session: BrowserSession): BrowserSession {
    const title = typeof session.title === "string" ? trimAndClampText(session.title, 250) : "";
    const customTitle =
      typeof session.customTitle === "string" ? trimAndClampText(session.customTitle, 160) || null : null;
    const name = typeof session.name === "string" ? trimAndClampText(session.name, 80) || null : null;
    const lastError = typeof session.lastError === "string" ? trimAndClampText(session.lastError, 400) || null : null;
    if (
      title === session.title &&
      customTitle === session.customTitle &&
      name === session.name &&
      lastError === session.lastError
    ) {
      return session;
    }
    return { ...session, title, customTitle, name, lastError };
  }
  browserSessions(): BrowserSession[] {
    return this.parseRows<BrowserSession>(
      this.db.stmt<[], DataRow>("SELECT data FROM runtime_browser_sessions ORDER BY updated_at DESC").all(),
      "runtime_browser_sessions",
      (s) => this.normalizeBrowserSession(s),
    ).filter(supportedBrowserSession);
  }
  browserSession(id: string): BrowserSession | null {
    const r = this.db.stmt<[string], DataRow>("SELECT data FROM runtime_browser_sessions WHERE id = ?").get(id);
    const session = this.parseRow<BrowserSession>(r, "runtime_browser_sessions", (s) =>
      this.normalizeBrowserSession(s),
    );
    return session && supportedBrowserSession(session) ? session : null;
  }
  saveBrowserSession(rawSession: BrowserSession) {
    const session = this.normalizeBrowserSession(rawSession);
    this.db
      .stmt<[string, string | null, string | null, string, number, number, string]>(
        `INSERT INTO runtime_browser_sessions (id, workspace_id, agent_id, state, created_at, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           workspace_id = excluded.workspace_id,
           agent_id = excluded.agent_id,
           state = excluded.state,
           updated_at = excluded.updated_at,
           data = excluded.data`,
      )
      .run(
        session.id,
        session.workspaceId,
        session.agentId,
        session.state,
        session.createdAt,
        session.updatedAt,
        JSON.stringify(session),
      );
    this.emit({ type: "browser.session.upserted", session });
  }
  deleteBrowserSession(id: string) {
    const r = this.db.stmt<[string]>("DELETE FROM runtime_browser_sessions WHERE id = ?").run(id);
    if (r.changes) this.emit({ type: "browser.session.removed", sessionId: id });
  }
  browserHandoffRequested(sessionId: string, handoff: BrowserHandoffState) {
    this.emit({ type: "browser.handoff.requested", sessionId, handoff });
  }
  computerAuditEvents(sessionId?: string, limit = 200): ComputerAuditEvent[] {
    const bounded = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const rows = sessionId
      ? this.db
          .stmt<[string, number], DataRow>(
            "SELECT data FROM computer_audit_events WHERE session_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(sessionId, bounded)
      : this.db
          .stmt<[number], DataRow>("SELECT data FROM computer_audit_events ORDER BY created_at DESC LIMIT ?")
          .all(bounded);
    return this.parseRows<ComputerAuditEvent>(rows, "computer_audit_events");
  }
  saveComputerAuditEvent(event: ComputerAuditEvent) {
    this.db
      .stmt<[string, string, string, string, string, number, string]>(
        `INSERT INTO computer_audit_events (id, session_id, actor_id, event_type, outcome, created_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET outcome = excluded.outcome, data = excluded.data`,
      )
      .run(
        event.id,
        event.sessionId,
        event.actorId,
        event.eventType,
        event.outcome,
        event.createdAt,
        JSON.stringify(event),
      );
  }
  pruneComputerAuditEvents(keepCount: number): number {
    const keep = Math.max(0, Math.trunc(keepCount));
    const cutoff = this.db
      .stmt<[number], { created_at: number; rowid: number }>(
        "SELECT created_at, rowid FROM computer_audit_events ORDER BY created_at DESC, rowid DESC LIMIT 1 OFFSET ?",
      )
      .get(keep);
    if (!cutoff) return 0;
    return this.db
      .stmt<[number, number, number]>(
        "DELETE FROM computer_audit_events WHERE created_at < ? OR (created_at = ? AND rowid <= ?)",
      )
      .run(cutoff.created_at, cutoff.created_at, cutoff.rowid).changes;
  }
  computerSettings(): ComputerSettings {
    const r = this.db.stmt<[], DataRow>("SELECT data FROM computer_settings WHERE slot = 1").get();
    const raw = r ? this.parseJson<unknown>(r.data, "computer_settings") : null;
    return readComputerSettings(raw);
  }
  saveComputerSettings(settings: ComputerSettings) {
    const parsed = ComputerSettings.parse(settings);
    this.db
      .stmt<[string]>(
        "INSERT INTO computer_settings (slot, data) VALUES (1, ?) ON CONFLICT(slot) DO UPDATE SET data = excluded.data",
      )
      .run(JSON.stringify(parsed));
    this.emit({ type: "computer.settings.upserted", settings: parsed });
  }

  // ── turn usage ──
  turnUsageTotals(agentIds?: readonly string[]): Map<string, AgentUsageTotal> {
    const rows = this.db
      .stmt<
        string[],
        {
          agent_id: string;
          input_tokens: number;
          output_tokens: number;
          cost_usd: number | null;
        }
      >(
        `SELECT agent_id,
                SUM(input_tokens) AS input_tokens,
                SUM(output_tokens) AS output_tokens,
                CASE WHEN COUNT(cost_usd) > 0 THEN SUM(cost_usd) ELSE NULL END AS cost_usd
         FROM turn_usage
         ${agentIds ? "WHERE agent_id IN (SELECT value FROM json_each(?))" : ""}
         GROUP BY agent_id`,
      )
      .all(...(agentIds ? [JSON.stringify(agentIds)] : []));
    const out = new Map<string, AgentUsageTotal>();
    for (const row of rows) {
      out.set(row.agent_id, {
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        costUsd: row.cost_usd,
      });
    }
    return out;
  }

  turnUsageForAgent(agentId: string): Array<{
    turnId: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    contextWindow: number | null;
    costUsd: number | null;
    recordedAt: number;
  }> {
    const rows = this.db
      .stmt<
        [string],
        {
          turn_id: string;
          input_tokens: number;
          output_tokens: number;
          cache_read_tokens: number;
          cache_write_tokens: number;
          context_window: number | null;
          cost_usd: number | null;
          recorded_at: number;
        }
      >(
        `SELECT turn_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_window, cost_usd, recorded_at
         FROM turn_usage
         WHERE agent_id = ?
         ORDER BY recorded_at ASC, turn_id ASC`,
      )
      .all(agentId);
    return rows.map((r) => ({
      turnId: r.turn_id,
      inputTokens: r.input_tokens,
      outputTokens: r.output_tokens,
      cacheReadTokens: r.cache_read_tokens,
      cacheWriteTokens: r.cache_write_tokens,
      contextWindow: r.context_window,
      costUsd: r.cost_usd,
      recordedAt: r.recorded_at,
    }));
  }

  saveTurnUsage(turnId: string, agentId: string, usage: TurnUsage) {
    this.db
      .stmt<[string, string, number, number, number, number, number | null, number | null, number]>(
        `INSERT INTO turn_usage (turn_id, agent_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_window, cost_usd, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(turn_id) DO UPDATE SET
           input_tokens = excluded.input_tokens,
           output_tokens = excluded.output_tokens,
           cache_read_tokens = excluded.cache_read_tokens,
           cache_write_tokens = excluded.cache_write_tokens,
           context_window = excluded.context_window,
           cost_usd = excluded.cost_usd,
           recorded_at = excluded.recorded_at`,
      )
      .run(
        turnId,
        agentId,
        usage.inputTokens,
        usage.outputTokens,
        usage.cacheReadTokens ?? 0,
        usage.cacheWriteTokens ?? 0,
        usage.contextWindow,
        usage.costUsd ?? null,
        Date.now(),
      );
    this.emit({ type: "turn.usage.updated", usage });
  }

  // ── vault credentials metadata (secrets live encrypted in vault.enc) ──
  vaultCredentials(): HostCredential[] {
    return this.parseRows<HostCredential>(
      this.db.stmt<[], DataRow>("SELECT data FROM vault_credentials ORDER BY created_at, id").all(),
      "vault_credentials",
    );
  }

  vaultCredential(id: string): HostCredential | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM vault_credentials WHERE id = ?").get(id);
    return this.parseRow<HostCredential>(row, "vault_credentials");
  }

  saveVaultCredential(cred: HostCredential) {
    this.db
      .stmt<[string, string, string, string, number, number]>(
        `INSERT INTO vault_credentials (id, kind, provider, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, provider = excluded.provider, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(cred.id, cred.kind, cred.provider, JSON.stringify(cred), cred.createdAt, cred.updatedAt);
    this.emit({ type: "vault.updated", credentials: this.enrichedVaultCredentials() });
  }

  deleteVaultCredential(id: string) {
    const r = this.db.stmt<[string]>("DELETE FROM vault_credentials WHERE id = ?").run(id);
    if (r.changes) this.emit({ type: "vault.updated", credentials: this.enrichedVaultCredentials() });
  }

  // ── isolated agent profiles ──
  agentProfiles(executor?: string): AgentProfile[] {
    const rows = executor
      ? this.db
          .stmt<[string], DataRow>("SELECT data FROM agent_profiles WHERE executor = ? ORDER BY created_at, id")
          .all(executor)
      : this.db.stmt<[], DataRow>("SELECT data FROM agent_profiles ORDER BY created_at, id").all();
    return this.parseRows<AgentProfile>(rows, "agent_profiles");
  }

  agentProfile(id: string): AgentProfile | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM agent_profiles WHERE id = ?").get(id);
    return this.parseRow<AgentProfile>(row, "agent_profiles");
  }

  saveAgentProfile(profile: AgentProfile, opts: { emit?: boolean } = {}) {
    this.db
      .stmt<[string, string, string, number, number]>(
        `INSERT INTO agent_profiles (id, executor, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET executor = excluded.executor, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(profile.id, profile.executor, JSON.stringify(profile), profile.createdAt, profile.updatedAt);
    if (opts.emit !== false) this.emit({ type: "profiles.updated", profiles: this.agentProfiles() });
  }

  deleteAgentProfile(id: string, opts: { emit?: boolean } = {}) {
    const r = this.db.stmt<[string]>("DELETE FROM agent_profiles WHERE id = ?").run(id);
    if (r.changes && opts.emit !== false) this.emit({ type: "profiles.updated", profiles: this.agentProfiles() });
  }

  emitProfilesUpdated() {
    if (this.pending) {
      this.emit({ type: "profiles.updated", profiles: this.agentProfiles() });
    } else {
      this.write(() => this.emit({ type: "profiles.updated", profiles: this.agentProfiles() }));
    }
  }

  // ── executor bindings ──
  executorBindings(executor?: string): ExecutorBinding[] {
    const rows = executor
      ? this.db
          .stmt<[string], DataRow>("SELECT data FROM executor_bindings WHERE executor = ? ORDER BY updated_at DESC")
          .all(executor)
      : this.db.stmt<[], DataRow>("SELECT data FROM executor_bindings ORDER BY updated_at DESC").all();
    return this.parseRows<ExecutorBinding>(rows, "executor_bindings");
  }

  executorBinding(id: string): ExecutorBinding | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM executor_bindings WHERE id = ?").get(id);
    return this.parseRow<ExecutorBinding>(row, "executor_bindings");
  }

  saveExecutorBinding(binding: ExecutorBinding) {
    const scopeId =
      binding.scope.kind === "project"
        ? binding.scope.projectId
        : binding.scope.kind === "workspace"
          ? binding.scope.workspaceId
          : "default";
    // Upsert by (executor, scope_kind, scope_id) so one scope never holds duplicate bindings
    const existing = this.db
      .stmt<[string, string, string], { id: string; data: string }>(
        "SELECT id, data FROM executor_bindings WHERE executor = ? AND scope_kind = ? AND scope_id = ?",
      )
      .get(binding.executor, binding.scope.kind, scopeId);
    const prevTargetKind = existing
      ? (this.parseJson<ExecutorBinding>(existing.data, "executor_bindings")?.target?.kind ?? null)
      : null;
    const effective = existing && existing.id !== binding.id ? { ...binding, id: existing.id } : binding;
    this.db
      .stmt<[string, string, string, string, string, number]>(
        `INSERT INTO executor_bindings (id, executor, scope_kind, scope_id, data, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(
        effective.id,
        effective.executor,
        effective.scope.kind,
        scopeId,
        JSON.stringify(effective),
        effective.updatedAt,
      );
    this.emit({ type: "bindings.updated", bindings: this.executorBindings() });
    if (effective.target.kind === "host_credential" || prevTargetKind === "host_credential") {
      this.emit({ type: "vault.updated", credentials: this.enrichedVaultCredentials() });
    }
  }

  deleteExecutorBinding(id: string) {
    const existing = this.executorBinding(id);
    const r = this.db.stmt<[string]>("DELETE FROM executor_bindings WHERE id = ?").run(id);
    if (r.changes) {
      this.emit({ type: "bindings.updated", bindings: this.executorBindings() });
      if (existing?.target.kind === "host_credential") {
        this.emit({ type: "vault.updated", credentials: this.enrichedVaultCredentials() });
      }
    }
  }

  // ── account pools & member cooldown health ──
  private mapPoolHealthRow(row: {
    pool_id: string;
    member_id: string;
    status: string;
    cooldown_until: number | null;
    last_error_code: string | null;
    last_error_message: string | null;
    last_rate_limited_at: number | null;
    consecutive_failures: number;
    last_used_at: number | null;
    updated_at: number;
  }): AccountPoolMemberHealth {
    const status = row.status === "cooling_down" || row.status === "invalid" ? row.status : ("healthy" as const);
    return {
      poolId: row.pool_id,
      memberId: row.member_id,
      status,
      cooldownUntil: row.cooldown_until ?? null,
      lastErrorCode: row.last_error_code ?? null,
      lastErrorMessage: row.last_error_message ?? null,
      lastRateLimitedAt: row.last_rate_limited_at ?? null,
      consecutiveFailures: row.consecutive_failures ?? 0,
      lastUsedAt: row.last_used_at ?? null,
      updatedAt: row.updated_at,
    };
  }

  private allPoolHealthByPool(): Map<string, Record<string, AccountPoolMemberHealth>> {
    const rows = this.db
      .stmt<
        [],
        {
          pool_id: string;
          member_id: string;
          status: string;
          cooldown_until: number | null;
          last_error_code: string | null;
          last_error_message: string | null;
          last_rate_limited_at: number | null;
          consecutive_failures: number;
          last_used_at: number | null;
          updated_at: number;
        }
      >(
        `SELECT pool_id, member_id, status, cooldown_until, last_error_code, last_error_message,
                last_rate_limited_at, consecutive_failures, last_used_at, updated_at
         FROM account_pool_member_health`,
      )
      .all();
    const byPool = new Map<string, Record<string, AccountPoolMemberHealth>>();
    for (const row of rows) {
      const h = this.mapPoolHealthRow(row);
      const bucket = byPool.get(h.poolId) ?? {};
      bucket[h.memberId] = h;
      byPool.set(h.poolId, bucket);
    }
    return byPool;
  }

  accountPoolHealth(poolId: string): Record<string, AccountPoolMemberHealth> {
    const rows = this.db
      .stmt<
        [string],
        {
          pool_id: string;
          member_id: string;
          status: string;
          cooldown_until: number | null;
          last_error_code: string | null;
          last_error_message: string | null;
          last_rate_limited_at: number | null;
          consecutive_failures: number;
          last_used_at: number | null;
          updated_at: number;
        }
      >(
        `SELECT pool_id, member_id, status, cooldown_until, last_error_code, last_error_message,
                last_rate_limited_at, consecutive_failures, last_used_at, updated_at
         FROM account_pool_member_health WHERE pool_id = ?`,
      )
      .all(poolId);
    const out: Record<string, AccountPoolMemberHealth> = {};
    for (const row of rows) {
      const h = this.mapPoolHealthRow(row);
      out[h.memberId] = h;
    }
    return out;
  }

  accountPools(executor?: string): AccountPool[] {
    const rows = executor
      ? this.db
          .stmt<[string], DataRow>("SELECT data FROM account_pools WHERE executor = ? ORDER BY created_at, id")
          .all(executor)
      : this.db.stmt<[], DataRow>("SELECT data FROM account_pools ORDER BY created_at, id").all();
    const pools = this.parseRows<AccountPool>(rows, "account_pools");
    if (pools.length === 0) return pools;
    const healthByPool = this.allPoolHealthByPool();
    return pools.map((p) => ({ ...p, health: healthByPool.get(p.id) ?? {} }));
  }

  accountPool(id: string): AccountPool | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM account_pools WHERE id = ?").get(id);
    const pool = this.parseRow<AccountPool>(row, "account_pools");
    if (!pool) return null;
    return { ...pool, health: this.accountPoolHealth(pool.id) };
  }

  saveAccountPool(pool: AccountPool) {
    const { health: _health, ...stored } = pool;
    this.db
      .stmt<[string, string, string, number, number]>(
        `INSERT INTO account_pools (id, executor, data, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET executor = excluded.executor, data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(pool.id, pool.executor, JSON.stringify(stored), pool.createdAt, pool.updatedAt);
    // Prune health rows for removed members.
    const validIds = new Set(pool.members.map((m) => m.id));
    for (const existingId of Object.keys(this.accountPoolHealth(pool.id))) {
      if (!validIds.has(existingId)) {
        this.db
          .stmt<[string, string]>("DELETE FROM account_pool_member_health WHERE pool_id = ? AND member_id = ?")
          .run(pool.id, existingId);
      }
    }
    this.emit({ type: "pools.updated", pools: this.accountPools() });
  }

  deleteAccountPool(id: string) {
    const r = this.db.stmt<[string]>("DELETE FROM account_pools WHERE id = ?").run(id);
    if (r.changes) this.emit({ type: "pools.updated", pools: this.accountPools() });
  }

  saveAccountPoolMemberHealth(health: AccountPoolMemberHealth, opts: { emit?: boolean } = {}) {
    this.db
      .stmt<
        [
          string,
          string,
          string,
          number | null,
          string | null,
          string | null,
          number | null,
          number,
          number | null,
          number,
        ]
      >(
        `INSERT INTO account_pool_member_health (
           pool_id, member_id, status, cooldown_until, last_error_code, last_error_message,
           last_rate_limited_at, consecutive_failures, last_used_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pool_id, member_id) DO UPDATE SET
           status = excluded.status,
           cooldown_until = excluded.cooldown_until,
           last_error_code = excluded.last_error_code,
           last_error_message = excluded.last_error_message,
           last_rate_limited_at = excluded.last_rate_limited_at,
           consecutive_failures = excluded.consecutive_failures,
           last_used_at = excluded.last_used_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        health.poolId,
        health.memberId,
        health.status,
        health.cooldownUntil,
        health.lastErrorCode,
        health.lastErrorMessage,
        health.lastRateLimitedAt,
        health.consecutiveFailures,
        health.lastUsedAt,
        health.updatedAt,
      );
    if (opts.emit !== false) {
      this.emit({ type: "pools.updated", pools: this.accountPools() });
    }
  }

  clearAccountPoolMemberHealth(poolId: string, memberId: string) {
    const r = this.db
      .stmt<[string, string]>("DELETE FROM account_pool_member_health WHERE pool_id = ? AND member_id = ?")
      .run(poolId, memberId);
    if (r.changes) this.emit({ type: "pools.updated", pools: this.accountPools() });
  }

  emitAccountPoolsUpdated() {
    if (this.pending) {
      this.emit({ type: "pools.updated", pools: this.accountPools() });
    } else {
      this.write(() => this.emit({ type: "pools.updated", pools: this.accountPools() }));
    }
  }

  // ── specs (1 durable table; disk Markdown is source of truth) ──
  specs(): Spec[] {
    const rows = this.db.stmt<[], DataRow>("SELECT data FROM specs ORDER BY updated_at DESC, id").all();
    return this.parseRows<Spec>(rows, "specs");
  }

  spec(id: string): Spec | null {
    const row = this.db.stmt<[string], DataRow>("SELECT data FROM specs WHERE id = ?").get(id);
    return this.parseRow<Spec>(row, "specs");
  }

  saveSpec(spec: Spec) {
    this.db
      .stmt<
        [
          string,
          string,
          string | null,
          string | null,
          string | null,
          string,
          string,
          string,
          string,
          string,
          number,
          string,
        ]
      >(
        `INSERT INTO specs
          (id, scope, project_id, workspace_id, repo_key, storage_kind, root_path, slug, title, status, updated_at, data)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          scope = excluded.scope, project_id = excluded.project_id, workspace_id = excluded.workspace_id,
          repo_key = excluded.repo_key, storage_kind = excluded.storage_kind, root_path = excluded.root_path,
          slug = excluded.slug, title = excluded.title, status = excluded.status,
          updated_at = excluded.updated_at, data = excluded.data`,
      )
      .run(
        spec.id,
        spec.scope,
        spec.projectId,
        spec.workspaceId,
        spec.repoKey,
        spec.storageKind,
        spec.rootPath,
        spec.slug,
        spec.title,
        spec.status,
        spec.updatedAt,
        JSON.stringify(spec),
      );
    this.emit({ type: "spec.upserted", spec });
  }

  deleteSpec(id: string) {
    const r = this.db.stmt<[string]>("DELETE FROM specs WHERE id = ?").run(id);
    if (r.changes) this.emit({ type: "spec.removed", specId: id });
  }

  // ── host_kv settings store ──
  getKv<T = unknown>(key: string): T | null {
    const row = this.db.stmt<[string], { value: string }>("SELECT value FROM host_kv WHERE key = ?").get(key);
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  setKv(key: string, value: unknown, now = Date.now()): void {
    this.db
      .stmt<[string, string, number]>(
        "INSERT INTO host_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      )
      .run(key, JSON.stringify(value), now);
  }

  deleteKv(key: string): void {
    this.db.stmt<[string]>("DELETE FROM host_kv WHERE key = ?").run(key);
  }
}
