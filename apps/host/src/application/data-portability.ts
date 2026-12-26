// ChatGPT & Claude conversation importer + AES-256-GCM encrypted `.ramulus-backup` export/restore and scheduled backups.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  type Agent,
  AutoResumeSettings,
  BackupArchiveMeta,
  BackupExportRequest,
  type BackupExportResult,
  BackupRestoreRequest,
  type BackupRestoreResult,
  type BackupReview,
  BackupScheduleConfig,
  type BackupScheduleInterval,
  BackupScheduleRunResult,
  type BackupScheduleTarget,
  BackupScheduleUpdate,
  ChatImportRequest,
  type ChatImportResult,
  type ChatImportReview,
  LibraryEntry,
  LibrarySettings,
  PermissionPrefs,
  titleFromText,
  UsageBudgetConfig,
  UserPreferencesDocument,
} from "@ramulus/core";
import { z } from "zod";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import { LibraryFileStage } from "./library/file-stage.ts";
import {
  assertSafeSkillRelPath,
  computeSkillDirDigest,
  copySkillDirFiltered,
  SkillStoreService,
  walkSkillDirFiles,
} from "./library/skill-store.ts";
import type { UsageAnalyticsService } from "./usage.ts";

const BACKUP_MAGIC = Buffer.from("RMBK0002", "ascii");
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_PARAMS = { N: 16_384, r: 8, p: 1 } as const;
export const BACKUP_REQUEST_LIMIT = 2;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

function backupKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, KEY_BYTES, SCRYPT_PARAMS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}
const MAX_GUNZIP_BYTES = 128 * 1024 * 1024; // 128 MiB
const MAX_IMPORT_CONVERSATIONS = 5_000;
const MAX_IMPORT_MESSAGES_PER_CHAT = 4_000;
const BACKUP_SCHEDULE_KV_KEY = "backup_schedule";
const BACKUP_VAULT_NAMESPACE = "backup_schedule";
const BACKUP_FILE_PREFIX = "ramulus-backup-";
const BACKUP_FILE_EXT = ".ramulus-backup";
const BACKUP_SCHEDULER_CHECK_MS = 60 * 60 * 1000;
const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const WEEKLY_INTERVAL_MS = 7 * DAILY_INTERVAL_MS;
const WEBDAV_TIMEOUT_MS = 60_000;

interface StoredBackupSchedule {
  target: BackupScheduleTarget;
  interval: BackupScheduleInterval;
  localDir: string | null;
  webdavUrl: string | null;
  webdavUsername: string | null;
  keepLast: number;
  lastRunAt: number | null;
  lastStatus: "never" | "ok" | "error";
  lastError: string | null;
}

const DEFAULT_STORED_SCHEDULE: StoredBackupSchedule = {
  target: "off",
  interval: "daily",
  localDir: null,
  webdavUrl: null,
  webdavUsername: null,
  keepLast: 7,
  lastRunAt: null,
  lastStatus: "never",
  lastError: null,
};

function formatBackupTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function validateWebdavUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DataPortabilityError(400, "invalid_url", "Invalid WebDAV URL");
  }
  if (parsed.username || parsed.password) {
    throw new DataPortabilityError(
      400,
      "invalid_url",
      "WebDAV URL must not include embedded credentials; provide webdavUsername and webdavPassword separately",
    );
  }
  if (parsed.protocol === "https:") {
    return trimmed.replace(/\/+$/, "");
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (parsed.protocol === "http:" && isLoopback) {
    return trimmed.replace(/\/+$/, "");
  }
  throw new DataPortabilityError(
    400,
    "invalid_url",
    "WebDAV URL must use https:// (or loopback http:// for local servers)",
  );
}

function backupStem(fileName: string): string {
  return fileName.endsWith(BACKUP_FILE_EXT) ? fileName.slice(0, -BACKUP_FILE_EXT.length) : fileName;
}

export class DataPortabilityError extends Error {
  readonly status: 400 | 404 | 409 | 413 | 429;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 413 | 429, code: string, message: string) {
    super(message);
    this.name = "DataPortabilityError";
    this.status = status;
    this.code = code;
  }
}

export interface DataPortabilityServiceOptions {
  repo: Repo;
  usage: UsageAnalyticsService;
  vault: SecretVault;
  hostId: string;
  hostName: string;
  skillStore?: SkillStoreService;
  onLibraryRestored?: () => void;
  now?: () => number;
  fetchFn?: typeof fetch;
}

const MAX_BACKUP_SKILL_ASSETS_BYTES = 8 * 1024 * 1024;
const MAX_BACKUP_SINGLE_ASSET_BYTES = 512 * 1024;

interface ParsedChatMessage {
  role: "user" | "assistant";
  text: string;
  timestamp: number | null;
  model: string | null;
}

interface ParsedConversation {
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string | null;
  messages: ParsedChatMessage[];
}

const BackupSkillAssetSchema = z.object({
  skillName: z.string().min(1).max(64),
  files: z.record(z.string().min(1).max(260), z.string()),
});

const BackupPayloadSchema = z.object({
  meta: BackupArchiveMeta,
  usageBudget: UsageBudgetConfig,
  preferences: UserPreferencesDocument.nullable().optional(),
  autoResumeSettings: AutoResumeSettings.optional(),
  permissionPrefs: PermissionPrefs.optional(),
  libraryEntries: z.array(LibraryEntry).optional(),
  librarySettings: LibrarySettings.optional(),
  skillAssets: z.array(BackupSkillAssetSchema).optional(),
});

type BackupPayload = z.infer<typeof BackupPayloadSchema>;

function sanitizeEntryForPortableBackup(entry: LibraryEntry): LibraryEntry {
  const { offHere: _offHere, homeOrigin: _homeOrigin, ...base } = entry;
  let resource = entry.resource;
  if (resource.kind === "mcp" && resource.server.transport === "stdio" && resource.server.localOverride) {
    const { localOverride: _lo, ...portableServer } = resource.server;
    resource = { ...resource, server: portableServer };
  } else if (resource.kind === "skill" && resource.linkedDir) {
    const { linkedDir: _ld, ...portableSkill } = resource;
    resource = portableSkill;
  }
  return {
    ...base,
    resource,
    // Keep only global targets portable (workspace IDs are host-local)
    targets: entry.targets.filter((t) => t.workspaceId === null),
  };
}

function parseTimestamp(raw: unknown, fallback: number): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    // ChatGPT exports Unix seconds (e.g. 1700000000.123); convert to ms.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
    const num = Number(raw.trim());
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
  }
  return fallback;
}

function extractChatGptMessageText(content: unknown): string {
  if (!content || typeof content !== "object") return "";
  const obj = content as Record<string, unknown>;
  if (Array.isArray(obj.parts)) {
    const pieces: string[] = [];
    for (const part of obj.parts) {
      if (typeof part === "string") {
        if (part.trim()) pieces.push(part);
      } else if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) {
          pieces.push(rec.text);
        }
      }
    }
    if (pieces.length > 0) return pieces.join("\n").trim();
  }
  if (typeof obj.text === "string" && obj.text.trim()) {
    return obj.text.trim();
  }
  return "";
}

function parseChatGptExport(rawJson: unknown, fallbackNow: number, warnings: string[]): ParsedConversation[] {
  let items: unknown[];
  if (Array.isArray(rawJson)) {
    items = rawJson;
  } else if (rawJson && typeof rawJson === "object") {
    const rec = rawJson as Record<string, unknown>;
    if (Array.isArray(rec.conversations)) {
      items = rec.conversations;
    } else if (rec.mapping && typeof rec.mapping === "object") {
      items = [rec];
    } else {
      throw new DataPortabilityError(400, "invalid_format", "Expected ChatGPT conversations.json array or object");
    }
  } else {
    throw new DataPortabilityError(400, "invalid_format", "Invalid ChatGPT export JSON");
  }

  const out: ParsedConversation[] = [];
  for (let idx = 0; idx < Math.min(items.length, MAX_IMPORT_CONVERSATIONS); idx++) {
    const rawConv = items[idx];
    if (!rawConv || typeof rawConv !== "object") {
      warnings.push(`Skipped malformed ChatGPT entry at index ${idx}`);
      continue;
    }
    const conv = rawConv as Record<string, unknown>;
    const mapping =
      conv.mapping && typeof conv.mapping === "object"
        ? (conv.mapping as Record<string, Record<string, unknown>>)
        : null;
    if (!mapping) {
      continue;
    }

    // Walk backward from current_node to root (with cycle guard) for active branch order.
    const chain: Array<Record<string, unknown>> = [];
    const currentNodeId = typeof conv.current_node === "string" ? conv.current_node : null;

    if (currentNodeId && mapping[currentNodeId]) {
      const visited = new Set<string>();
      let cursor: string | null = currentNodeId;
      while (cursor && !visited.has(cursor) && chain.length < MAX_IMPORT_MESSAGES_PER_CHAT * 2) {
        visited.add(cursor);
        const node: Record<string, unknown> | undefined = mapping[cursor];
        if (!node) break;
        chain.push(node);
        cursor = typeof node.parent === "string" ? node.parent : null;
      }
      chain.reverse();
    } else {
      // Fallback: walk forward from root node taking the last/first child.
      const roots = Object.keys(mapping).filter((id) => {
        const node = mapping[id];
        const parent = node && typeof node.parent === "string" ? node.parent : null;
        return !parent || !mapping[parent];
      });
      const visited = new Set<string>();
      let cursor: string | null = roots[0] ?? null;
      while (cursor && !visited.has(cursor) && chain.length < MAX_IMPORT_MESSAGES_PER_CHAT * 2) {
        visited.add(cursor);
        const node: Record<string, unknown> | undefined = mapping[cursor];
        if (!node) break;
        chain.push(node);
        const children = Array.isArray(node.children) ? node.children : [];
        const nextChild = children.find((c): c is string => typeof c === "string" && !visited.has(c));
        cursor = nextChild ?? null;
      }
    }

    const messages: ParsedChatMessage[] = [];
    let detectedModel: string | null = null;
    for (const node of chain) {
      const msg = node.message && typeof node.message === "object" ? (node.message as Record<string, unknown>) : null;
      if (!msg) continue;
      const author = msg.author && typeof msg.author === "object" ? (msg.author as Record<string, unknown>) : null;
      const role = author?.role;
      if (role !== "user" && role !== "assistant") continue;
      const text = extractChatGptMessageText(msg.content);
      if (!text) continue;
      const meta = msg.metadata && typeof msg.metadata === "object" ? (msg.metadata as Record<string, unknown>) : null;
      const modelSlug = typeof meta?.model_slug === "string" && meta.model_slug.trim() ? meta.model_slug.trim() : null;
      if (modelSlug && !detectedModel) detectedModel = modelSlug;
      messages.push({
        role,
        text,
        timestamp: msg.create_time != null ? parseTimestamp(msg.create_time, fallbackNow) : null,
        model: modelSlug,
      });
      if (messages.length >= MAX_IMPORT_MESSAGES_PER_CHAT) break;
    }

    const createdAt = parseTimestamp(conv.create_time, messages[0]?.timestamp ?? fallbackNow);
    const updatedAt = parseTimestamp(conv.update_time, messages.at(-1)?.timestamp ?? createdAt);
    const titleRaw = typeof conv.title === "string" && conv.title.trim() ? conv.title.trim() : "";
    const title = titleRaw || titleFromText(messages[0]?.text || "Imported ChatGPT Conversation");

    out.push({
      title,
      createdAt,
      updatedAt: Math.max(createdAt, updatedAt),
      model: detectedModel,
      messages,
    });
  }
  return out;
}

function extractClaudeMessageText(msg: Record<string, unknown>): string {
  if (typeof msg.text === "string" && msg.text.trim()) {
    return msg.text.trim();
  }
  if (Array.isArray(msg.content)) {
    const pieces: string[] = [];
    for (const block of msg.content) {
      if (typeof block === "string" && block.trim()) {
        pieces.push(block.trim());
      } else if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (typeof rec.text === "string" && rec.text.trim()) {
          pieces.push(rec.text.trim());
        }
      }
    }
    return pieces.join("\n").trim();
  }
  return "";
}

function parseClaudeExport(rawJson: unknown, fallbackNow: number, warnings: string[]): ParsedConversation[] {
  let items: unknown[];
  if (Array.isArray(rawJson)) {
    items = rawJson;
  } else if (rawJson && typeof rawJson === "object") {
    const rec = rawJson as Record<string, unknown>;
    if (Array.isArray(rec.conversations)) {
      items = rec.conversations;
    } else if (Array.isArray(rec.chat_messages)) {
      items = [rec];
    } else {
      throw new DataPortabilityError(400, "invalid_format", "Expected Claude conversations JSON array or object");
    }
  } else {
    throw new DataPortabilityError(400, "invalid_format", "Invalid Claude export JSON");
  }

  const out: ParsedConversation[] = [];
  for (let idx = 0; idx < Math.min(items.length, MAX_IMPORT_CONVERSATIONS); idx++) {
    const rawConv = items[idx];
    if (!rawConv || typeof rawConv !== "object") {
      warnings.push(`Skipped malformed Claude entry at index ${idx}`);
      continue;
    }
    const conv = rawConv as Record<string, unknown>;
    const rawMsgs = Array.isArray(conv.chat_messages) ? conv.chat_messages : [];
    const messages: ParsedChatMessage[] = [];
    for (const rawMsg of rawMsgs) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const msg = rawMsg as Record<string, unknown>;
      const sender = typeof msg.sender === "string" ? msg.sender.toLowerCase() : "";
      const role = sender === "human" || sender === "user" ? "user" : sender === "assistant" ? "assistant" : null;
      if (!role) continue;
      const text = extractClaudeMessageText(msg);
      if (!text) continue;
      messages.push({
        role,
        text,
        timestamp: msg.created_at != null ? parseTimestamp(msg.created_at, fallbackNow) : null,
        model: null,
      });
      if (messages.length >= MAX_IMPORT_MESSAGES_PER_CHAT) break;
    }

    const createdAt = parseTimestamp(conv.created_at, messages[0]?.timestamp ?? fallbackNow);
    const updatedAt = parseTimestamp(conv.updated_at, messages.at(-1)?.timestamp ?? createdAt);
    const nameRaw =
      (typeof conv.name === "string" && conv.name.trim()) ||
      (typeof conv.title === "string" && conv.title.trim()) ||
      "";
    const title = nameRaw || titleFromText(messages[0]?.text || "Imported Claude Conversation");

    out.push({
      title,
      createdAt,
      updatedAt: Math.max(createdAt, updatedAt),
      model: typeof conv.model === "string" && conv.model.trim() ? conv.model.trim() : null,
      messages,
    });
  }
  return out;
}

export class DataPortabilityService {
  readonly #repo: Repo;
  readonly #usage: UsageAnalyticsService;
  readonly #vault: SecretVault;
  readonly #hostId: string;
  readonly #hostName: string;
  readonly #skillStore: SkillStoreService | undefined;
  readonly #onLibraryRestored: (() => void) | undefined;
  readonly #now: () => number;
  readonly #fetchFn: typeof fetch | undefined;
  #schedulerTimer: ReturnType<typeof setInterval> | null = null;
  #scheduledFinished: Promise<void> | null = null;
  #archiveTail: Promise<void> = Promise.resolve();
  #archiveRequests = 0;

  constructor(options: DataPortabilityServiceOptions) {
    this.#repo = options.repo;
    this.#usage = options.usage;
    this.#vault = options.vault;
    this.#hostId = options.hostId;
    this.#hostName = options.hostName;
    this.#skillStore = options.skillStore;
    this.#onLibraryRestored = options.onLibraryRestored;
    this.#now = options.now ?? (() => Date.now());
    this.#fetchFn = options.fetchFn;
  }

  #resolveTargetWorkspaceId(requestedWorkspaceId?: string): string {
    if (requestedWorkspaceId) {
      const ws = this.#repo.workspace(requestedWorkspaceId);
      if (!ws) throw new DataPortabilityError(404, "not_found", `Workspace not found: ${requestedWorkspaceId}`);
      if (ws.archived) throw new DataPortabilityError(400, "archived", "Cannot import into an archived workspace");
      return ws.id;
    }
    const workspaces = this.#repo.workspaces();
    const homeWs = workspaces.find((w) => w.role === "home" && !w.archived);
    if (homeWs) return homeWs.id;
    const personalProject = this.#repo.projects().find((p) => p.personal);
    if (personalProject) {
      const personalWs = workspaces.find((w) => w.projectId === personalProject.id && !w.archived);
      if (personalWs) return personalWs.id;
    }
    const firstActive = workspaces.find((w) => !w.archived);
    if (firstActive) return firstActive.id;
    throw new DataPortabilityError(400, "no_workspace", "No available workspace found for chat import");
  }

  #parseChats(rawInput: ChatImportRequest) {
    const parsed = ChatImportRequest.safeParse(rawInput);
    if (!parsed.success) {
      throw new DataPortabilityError(400, "invalid_input", parsed.error.issues[0]?.message ?? "Invalid import payload");
    }
    const input = parsed.data;
    const workspaceId = this.#resolveTargetWorkspaceId(input.workspaceId);

    let json: unknown;
    try {
      json = JSON.parse(input.jsonText);
    } catch {
      throw new DataPortabilityError(400, "invalid_json", "Import file is not valid JSON");
    }

    const now = this.#now();
    const warnings: string[] = [];
    const conversations =
      input.source === "chatgpt" ? parseChatGptExport(json, now, warnings) : parseClaudeExport(json, now, warnings);

    return { input, workspaceId, warnings, conversations };
  }

  previewChats(rawInput: ChatImportRequest): ChatImportReview {
    const { input, workspaceId, warnings, conversations } = this.#parseChats(rawInput);
    const usable = conversations.filter((c) => c.messages.length > 0);
    return {
      source: input.source,
      workspaceId,
      conversations: usable.length,
      messages: usable.reduce((count, c) => count + c.messages.length, 0),
      skipped: conversations.length - usable.length,
      warnings: warnings.length,
    };
  }

  importChats(rawInput: ChatImportRequest): ChatImportResult {
    const { input, workspaceId, warnings, conversations } = this.#parseChats(rawInput);
    const agentIds: string[] = [];
    let skippedCount = 0;

    this.#repo.write(() => {
      for (const conv of conversations) {
        if (conv.messages.length === 0) {
          skippedCount += 1;
          continue;
        }
        const agentId = newId("a");
        const agent: Agent = {
          id: agentId,
          workspaceId,
          title: conv.title.slice(0, 160),
          executor: input.source === "claude" ? "claude" : "chatgpt",
          model: conv.model ?? input.source,
          effort: null,
          permissionMode: "ask",
          parentId: null,
          forkOf: null,
          state: "done",
          attention: null,
          unread: false,
          archived: true,
          archivedAt: conv.updatedAt,
          pinned: false,
          nativeRef: null,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt,
        };
        this.#repo.saveAgent(agent);

        // Group sequential user -> assistant messages into completed Turns.
        let turnIndex = 0;
        let currentTurnId: string | null = null;
        let order = 0;

        for (const msg of conv.messages) {
          const ts = msg.timestamp ?? conv.createdAt;
          if (msg.role === "user" || currentTurnId === null) {
            turnIndex += 1;
            currentTurnId = newId("t");
            order = 0;
            this.#repo.saveTurn({
              id: currentTurnId,
              agentId,
              index: turnIndex,
              status: "completed",
              startedAt: ts,
              endedAt: ts,
              message: null,
            });
          }

          if (msg.role === "user") {
            this.#repo.saveItem({
              id: newId("i"),
              agentId,
              turnId: currentTurnId,
              order: order++,
              createdAt: ts,
              kind: "user_message",
              text: msg.text,
              mentions: [],
            });
          } else {
            this.#repo.saveItem({
              id: newId("i"),
              agentId,
              turnId: currentTurnId,
              order: order++,
              createdAt: ts,
              kind: "agent_message",
              text: msg.text,
              streaming: false,
            });
          }
        }
        agentIds.push(agentId);
      }
    });

    return {
      source: input.source,
      importedCount: agentIds.length,
      skippedCount,
      agentIds,
      warnings,
    };
  }

  // Manual and scheduled requests share a single archive workspace and one waiting slot.
  async #withArchiveSlot<T>(run: () => Promise<T>): Promise<T> {
    if (this.#archiveRequests >= BACKUP_REQUEST_LIMIT)
      throw new DataPortabilityError(429, "backup_busy", "Backup queue is full; retry shortly");
    this.#archiveRequests++;
    const task = this.#archiveTail.then(run);
    const release = () => {
      this.#archiveRequests--;
    };
    this.#archiveTail = task.then(release, release);
    return task;
  }

  exportBackup(rawInput: BackupExportRequest): Promise<BackupExportResult> {
    return this.#withArchiveSlot(async () => {
      const { fileName, meta, binary } = await this.#encodeBackup(rawInput);
      return { fileName, meta, archiveBase64: binary.toString("base64"), bytes: binary.byteLength };
    });
  }

  async #encodeBackup(rawInput: BackupExportRequest) {
    const parsed = BackupExportRequest.safeParse(rawInput);
    if (!parsed.success) {
      throw new DataPortabilityError(
        400,
        "invalid_input",
        parsed.error.issues[0]?.message ?? "Passphrase must be at least 8 characters",
      );
    }
    const { passphrase } = parsed.data;
    const now = this.#now();

    const usageBudget = this.#usage.getBudget();
    const preferences = this.#repo.userPreferences();
    const autoResumeSettings = this.#repo.autoResumeSettings();
    const permissionSettings = this.#repo.permissionSettings();
    const librarySettings = this.#repo.librarySettings();
    const portableEntries = this.#repo
      .library()
      .filter((e) => !e.localOnly)
      .map(sanitizeEntryForPortableBackup);

    const skillAssets: Array<{ skillName: string; files: Record<string, string> }> = [];
    let totalAssetBytes = 0;
    if (this.#skillStore) {
      for (const entry of portableEntries) {
        if (entry.resource.kind !== "skill") continue;
        const skillName = entry.resource.name;
        if (!this.#skillStore.exists(skillName) || this.#skillStore.linkedTarget(skillName)) continue;
        const dirPath = this.#skillStore.skillDirPath(skillName);
        const filesMap: Record<string, string> = {};
        for (const f of walkSkillDirFiles(dirPath)) {
          if (f.path === "SKILL.md" || f.path === "manifest.json") continue;
          if (f.size > MAX_BACKUP_SINGLE_ASSET_BYTES) continue;
          if (totalAssetBytes + f.size > MAX_BACKUP_SKILL_ASSETS_BYTES) break;
          try {
            const buf = readFileSync(join(dirPath, f.path));
            filesMap[f.path] = buf.toString("base64");
            totalAssetBytes += buf.byteLength;
          } catch {
            // skip unreadable
          }
        }
        if (Object.keys(filesMap).length > 0) {
          skillAssets.push({ skillName, files: filesMap });
        }
      }
    }

    const meta = BackupArchiveMeta.parse({
      formatVersion: 3,
      createdAt: now,
      hostId: this.#hostId,
      hostName: this.#hostName,
      encrypted: true,
      counts: {
        agents: this.#repo.agentCount(),
        preferences: preferences ? Object.keys(preferences.data).length : 0,
        libraryEntries: portableEntries.length,
        skillAssets: skillAssets.reduce((acc, s) => acc + Object.keys(s.files).length, 0),
      },
    });

    const payload: BackupPayload = {
      meta,
      usageBudget,
      preferences,
      autoResumeSettings,
      ...(permissionSettings.revision > 0 ? { permissionPrefs: permissionSettings.prefs } : {}),
      libraryEntries: portableEntries,
      librarySettings,
      ...(skillAssets.length > 0 ? { skillAssets } : {}),
    };

    const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), "utf8"));
    const salt = randomBytes(SALT_BYTES);
    const iv = randomBytes(IV_BYTES);
    const key = await backupKey(passphrase, salt);

    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(BACKUP_MAGIC);
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const authTag = cipher.getAuthTag();

    const binary = Buffer.concat([BACKUP_MAGIC, salt, iv, authTag, ciphertext]);
    const dayStamp = new Date(now).toISOString().slice(0, 10);

    return {
      fileName: `ramulus-backup-${dayStamp}.ramulus-backup`,
      meta,
      binary,
    };
  }

  restoreBackup(rawInput: BackupRestoreRequest): Promise<BackupRestoreResult> {
    return this.#withArchiveSlot(() => this.#restoreBackup(rawInput));
  }

  previewRestore(rawInput: BackupRestoreRequest): Promise<BackupReview> {
    return this.#withArchiveSlot(async () => (await this.#planRestore(rawInput)).preview);
  }

  restoreReviewed(rawInput: BackupRestoreRequest, version: string): Promise<BackupRestoreResult> {
    return this.#withArchiveSlot(() => this.#restoreBackup(rawInput, version));
  }

  async #restoreBackup(rawInput: BackupRestoreRequest, expected?: string): Promise<BackupRestoreResult> {
    const { preview, apply } = await this.#planRestore(rawInput);
    if (expected !== undefined && expected !== preview.version)
      throw new DataPortabilityError(409, "command_conflict", "Backup or destination changed. Preview again.");
    return apply();
  }

  async #planRestore(rawInput: BackupRestoreRequest) {
    const parsed = BackupRestoreRequest.safeParse(rawInput);
    if (!parsed.success) {
      throw new DataPortabilityError(
        400,
        "invalid_input",
        parsed.error.issues[0]?.message ?? "Invalid backup restore request",
      );
    }
    const { passphrase, archiveBase64, mergeMode } = parsed.data;

    let binary: Buffer;
    try {
      binary = Buffer.from(archiveBase64, "base64");
    } catch {
      throw new DataPortabilityError(400, "invalid_backup", "Backup archive is not valid base64");
    }

    const headerLen = BACKUP_MAGIC.length + SALT_BYTES + IV_BYTES + AUTH_TAG_BYTES;
    if (binary.byteLength <= headerLen) {
      throw new DataPortabilityError(400, "invalid_backup", "Backup archive is truncated or invalid");
    }
    if (!binary.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) {
      throw new DataPortabilityError(
        400,
        "invalid_backup",
        "Unsupported backup format. This Host restores version 2 archives.",
      );
    }

    let offset = BACKUP_MAGIC.length;
    const salt = binary.subarray(offset, offset + SALT_BYTES);
    offset += SALT_BYTES;
    const iv = binary.subarray(offset, offset + IV_BYTES);
    offset += IV_BYTES;
    const authTag = binary.subarray(offset, offset + AUTH_TAG_BYTES);
    offset += AUTH_TAG_BYTES;
    const ciphertext = binary.subarray(offset);

    let compressed: Buffer;
    try {
      const key = await backupKey(passphrase, salt);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAAD(BACKUP_MAGIC);
      decipher.setAuthTag(authTag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new DataPortabilityError(
        400,
        "decrypt_failed",
        "Failed to decrypt backup: incorrect passphrase or tampered archive",
      );
    }

    let jsonObj: unknown;
    try {
      const plain = await gunzipAsync(compressed, { maxOutputLength: MAX_GUNZIP_BYTES });
      jsonObj = JSON.parse(plain.toString("utf8"));
    } catch {
      throw new DataPortabilityError(400, "corrupt_backup", "Backup payload could not be decompressed or parsed");
    }

    const validated = BackupPayloadSchema.safeParse(jsonObj);
    if (!validated.success) {
      throw new DataPortabilityError(
        400,
        "corrupt_backup",
        `Backup payload failed schema validation: ${validated.error.issues[0]?.message ?? "invalid payload"}`,
      );
    }
    const data = validated.data;
    const now = this.#now();
    const actions: Array<() => void> = [];
    // Restore usage budget.
    let budgetRestored = false;
    const currentBudget = this.#usage.getBudget();
    if (mergeMode === "overwrite_settings" || currentBudget.monthlyLimitUsd === null) {
      if (
        mergeMode === "overwrite_settings" ||
        data.usageBudget.monthlyLimitUsd !== null ||
        data.usageBudget.warnAtPercent !== currentBudget.warnAtPercent
      ) {
        actions.push(() => this.#usage.updateBudget(data.usageBudget));
        budgetRestored = true;
      }
    }

    // Restore user preferences.
    let preferencesRestored = false;
    const incomingPrefs = data.preferences;
    if (incomingPrefs) {
      const existingPrefs = this.#repo.userPreferences();
      if (mergeMode === "overwrite_settings" || !existingPrefs) {
        actions.push(() => this.#repo.saveUserPreferences(incomingPrefs));
        preferencesRestored = true;
      }
    }

    const incomingAutoResume = data.autoResumeSettings;
    if (incomingAutoResume) {
      const hasExistingAutoResume = this.#repo.getKv("host.auto_resume") !== null;
      if (mergeMode === "overwrite_settings" || !hasExistingAutoResume) {
        actions.push(() => this.#repo.saveAutoResumeSettings(incomingAutoResume));
        preferencesRestored = true;
      }
    }

    const permissionPrefs = data.permissionPrefs;
    if (permissionPrefs && (mergeMode === "overwrite_settings" || this.#repo.permissionSettings().revision === 0)) {
      const prefs =
        data.meta.hostId === this.#hostId
          ? permissionPrefs
          : {
              ...permissionPrefs,
              lastUsed: null,
              byWorkspace: {},
              confirmedFullWorkspaces: {},
            };
      actions.push(() => this.#repo.savePermissionSettings(prefs));
      preferencesRestored = true;
    }

    // Restore Library settings (portable subset)
    let librarySettingsRestored = false;
    const incomingSettings = data.librarySettings;
    if (incomingSettings) {
      const curSettings = this.#repo.librarySettings();
      const nextSettings = {
        ...curSettings,
        // A portable import must never activate native prompts or environment bindings.
        ...(incomingSettings.nativeAssets
          ? {
              nativeAssets: incomingSettings.nativeAssets
                .filter(
                  (asset) =>
                    asset.workspaceId === null ||
                    (data.meta.hostId === this.#hostId && this.#repo.workspace(asset.workspaceId)),
                )
                .map((asset) => ({ ...asset, disabled: true })),
            }
          : {}),
        activeInstructionSetId: incomingSettings.activeInstructionSetId,
        instructionSets: incomingSettings.instructionSets,
        mcpRouter: incomingSettings.mcpRouter,
        skillRouter: incomingSettings.skillRouter,
        builtinSkills: incomingSettings.builtinSkills,
        capabilityRouting: incomingSettings.capabilityRouting,
        nativeSync: {
          ...curSettings.nativeSync,
          skillDelivery: incomingSettings.nativeSync.skillDelivery,
          sharedAgentsSkillsDir: incomingSettings.nativeSync.sharedAgentsSkillsDir,
          projectSync: incomingSettings.nativeSync.projectSync,
          skillAutoUpdate: incomingSettings.nativeSync.skillAutoUpdate,
        },
      };
      if (
        !isDeepStrictEqual(curSettings, nextSettings) &&
        (mergeMode === "overwrite_settings" || this.#repo.library().length === 0)
      ) {
        actions.push(() => this.#repo.saveLibrarySettings(nextSettings));
        librarySettingsRestored = true;
      }
    }

    const incomingLibraryEntries = data.libraryEntries ?? [];
    const toSave: LibraryEntry[] = [];
    let created = 0,
      replaced = 0;
    const existing = this.#repo.library();
    const byKindName = new Map(existing.map((e) => [`${e.resource.kind}:${e.resource.name}`, e]));
    const seen = new Set<string>();
    for (const item of incomingLibraryEntries) {
      const incoming = sanitizeEntryForPortableBackup(item);
      const key = `${incoming.resource.kind}:${incoming.resource.name}`;
      if (seen.has(key)) throw new DataPortabilityError(400, "invalid_backup", "Duplicate Library entry");
      seen.add(key);
      const prev = byKindName.get(key);
      const safeTargets =
        incoming.resource.kind === "hook" ? [] : incoming.targets.filter((t) => t.workspaceId === null);
      if (prev) {
        if (
          mergeMode !== "overwrite_settings" ||
          prev.localOnly ||
          (prev.resource.kind === "skill" && prev.resource.linkedDir)
        )
          continue;
        // Preserve local machine overrides on overwrite
        let nextRes = incoming.resource;
        if (
          nextRes.kind === "mcp" &&
          nextRes.server.transport === "stdio" &&
          prev.resource.kind === "mcp" &&
          prev.resource.server.transport === "stdio" &&
          prev.resource.server.localOverride
        ) {
          nextRes = {
            ...nextRes,
            server: { ...nextRes.server, localOverride: prev.resource.server.localOverride },
          };
        }
        const next = {
          ...prev,
          resource: nextRes,
          ...(incoming.note !== undefined ? { note: incoming.note } : {}),
          ...(incoming.group !== undefined ? { group: incoming.group } : {}),
          ...(incoming.disabled !== undefined ? { disabled: incoming.disabled } : {}),
          targets:
            incoming.resource.kind === "hook"
              ? []
              : safeTargets.length > 0
                ? [...safeTargets, ...prev.targets.filter((t) => t.workspaceId !== null)]
                : prev.targets,
        };
        if (isDeepStrictEqual(prev, next)) continue;
        toSave.push({
          ...next,
          revision: prev.revision + 1,
          updatedAt: now,
        });
        replaced++;
      } else {
        toSave.push({
          ...incoming,
          id: newId("lib"),
          revision: 1,
          createdAt: incoming.createdAt || now,
          updatedAt: now,
          targets: safeTargets,
        });
        created++;
      }
    }

    const savedSkills = toSave.flatMap((e) => (e.resource.kind === "skill" ? [e.resource] : []));
    const skillStore = this.#skillStore;
    const files = savedSkills.map((skill) => {
      if (!skillStore) return null;
      if (skillStore.linkedTarget(skill.name))
        throw new DataPortabilityError(409, "command_conflict", "Cannot replace a linked Skill directory");
      if (!skillStore.exists(skill.name)) return null;
      if (!byKindName.has(`skill:${skill.name}`))
        throw new DataPortabilityError(409, "command_conflict", "Local Skill folder already exists");
      return computeSkillDirDigest(skillStore.skillDirPath(skill.name));
    });
    const version = createHash("sha256")
      .update(binary)
      .update(
        JSON.stringify([
          this.#hostId,
          mergeMode,
          currentBudget,
          this.#repo.userPreferences()?.revision,
          this.#repo.getKv("host.auto_resume"),
          this.#repo.permissionSettings().revision,
          this.#repo.librarySettings(),
          existing.map((e) => [e.id, e.revision]),
          files,
        ]),
      )
      .digest("hex");
    const preview: BackupReview = {
      verified: true,
      version,
      mergeMode,
      formatVersion: data.meta.formatVersion,
      sameHost: data.meta.hostId === this.#hostId,
      preferences: preferencesRestored,
      budget: budgetRestored,
      librarySettings: librarySettingsRestored,
      created,
      replaced,
      skipped: incomingLibraryEntries.length - created - replaced,
      untargetedHooks: toSave.filter((e) => e.resource.kind === "hook").length,
      skillDirectories: savedSkills.length,
    };
    const apply = (): BackupRestoreResult => {
      const stage = skillStore && savedSkills.length ? new LibraryFileStage(dirname(skillStore.rootDir)) : null;
      try {
        if (stage && skillStore) {
          const staging = new SkillStoreService(stage.root);
          const assetByName = new Map((data.skillAssets ?? []).map((a) => [a.skillName, a.files]));
          for (const skill of savedSkills) {
            if (skillStore.exists(skill.name))
              copySkillDirFiltered(skillStore.skillDirPath(skill.name), staging.skillDirPath(skill.name));
            const generated = staging.syncFromResource(skill);
            const directory = generated.dirPath;
            for (const [rel, b64] of Object.entries(assetByName.get(skill.name) ?? {})) {
              const safeRel = assertSafeSkillRelPath(rel);
              if (safeRel === "SKILL.md" || safeRel === "manifest.json") continue;
              const dest = join(directory, safeRel);
              mkdirSync(dirname(dest), { recursive: true });
              writeFileSync(dest, Buffer.from(b64, "base64"));
            }
            stage.replace(skillStore.skillDirPath(skill.name), directory);
          }
        }
        this.#repo.write(() => {
          stage?.publish();
          for (const action of actions) action();
          for (const entry of toSave) this.#repo.saveLibraryEntry(entry);
        });
      } catch (error) {
        stage?.rollback();
        throw error;
      } finally {
        stage?.close();
      }
      if (toSave.length || librarySettingsRestored) this.#onLibraryRestored?.();
      return {
        restoredAt: now,
        meta: data.meta,
        restored: {
          preferencesRestored,
          budgetRestored,
          ...(toSave.length ? { libraryEntriesRestored: toSave.length } : {}),
          ...(librarySettingsRestored ? { librarySettingsRestored } : {}),
        },
      };
    };
    return { preview, apply };
  }

  #readStoredSchedule(): StoredBackupSchedule {
    const raw = this.#repo.getKv<Partial<StoredBackupSchedule>>(BACKUP_SCHEDULE_KV_KEY);
    const parsed = BackupScheduleConfig.safeParse({
      ...DEFAULT_STORED_SCHEDULE,
      ...(raw && typeof raw === "object" ? raw : {}),
      passphraseConfigured: false,
      webdavPasswordConfigured: false,
    });
    if (!parsed.success) return { ...DEFAULT_STORED_SCHEDULE };
    const cfg = parsed.data;
    return {
      target: cfg.target,
      interval: cfg.interval,
      localDir: cfg.localDir,
      webdavUrl: cfg.webdavUrl,
      webdavUsername: cfg.webdavUsername,
      keepLast: cfg.keepLast,
      lastRunAt: cfg.lastRunAt,
      lastStatus: cfg.lastStatus,
      lastError: cfg.lastError,
    };
  }

  #saveStoredSchedule(stored: StoredBackupSchedule): void {
    this.#repo.write(() => this.#repo.setKv(BACKUP_SCHEDULE_KV_KEY, stored, this.#now()));
  }

  getBackupSchedule(): BackupScheduleConfig {
    const stored = this.#readStoredSchedule();
    const passphraseConfigured = Boolean(this.#vault.readInternalSecret(BACKUP_VAULT_NAMESPACE, "passphrase"));
    const webdavPasswordConfigured = Boolean(this.#vault.readInternalSecret(BACKUP_VAULT_NAMESPACE, "webdavPassword"));
    return BackupScheduleConfig.parse({
      ...stored,
      passphraseConfigured,
      webdavPasswordConfigured,
    });
  }

  updateBackupSchedule(patch: BackupScheduleUpdate): BackupScheduleConfig {
    const parsed = BackupScheduleUpdate.safeParse(patch);
    if (!parsed.success) {
      throw new DataPortabilityError(
        400,
        "invalid_input",
        parsed.error.issues[0]?.message ?? "Invalid backup schedule update",
      );
    }
    const input = parsed.data;
    const current = this.#readStoredSchedule();

    const nextTarget = input.target ?? current.target;
    const nextLocalDir = input.localDir !== undefined ? input.localDir?.trim() || null : current.localDir;
    const rawWebdavUrl = input.webdavUrl !== undefined ? input.webdavUrl?.trim() || null : current.webdavUrl;
    const nextWebdavUsername =
      input.webdavUsername !== undefined ? input.webdavUsername?.trim() || null : current.webdavUsername;

    let normalizedWebdavUrl = rawWebdavUrl;
    if (normalizedWebdavUrl !== null) {
      normalizedWebdavUrl = validateWebdavUrl(normalizedWebdavUrl);
    }

    if (nextTarget === "local_dir" && !nextLocalDir) {
      throw new DataPortabilityError(
        400,
        "invalid_input",
        "Local backup directory is required when local directory backup is enabled",
      );
    }
    if (nextTarget === "webdav" && !normalizedWebdavUrl) {
      throw new DataPortabilityError(400, "invalid_url", "WebDAV URL is required when WebDAV backup is enabled");
    }

    if (input.passphrase !== undefined) {
      this.#vault.setInternalSecret(BACKUP_VAULT_NAMESPACE, "passphrase", input.passphrase);
    }
    if (input.webdavPassword !== undefined) {
      this.#vault.setInternalSecret(BACKUP_VAULT_NAMESPACE, "webdavPassword", input.webdavPassword);
    }

    const next: StoredBackupSchedule = {
      ...current,
      target: nextTarget,
      interval: input.interval ?? current.interval,
      localDir: nextLocalDir,
      webdavUrl: normalizedWebdavUrl,
      webdavUsername: nextWebdavUsername,
      keepLast: input.keepLast ?? current.keepLast,
    };
    this.#saveStoredSchedule(next);
    return this.getBackupSchedule();
  }

  async runScheduledBackup(options?: { fetchFn?: typeof fetch }): Promise<BackupScheduleRunResult> {
    const ranAt = this.#now();
    const stored = this.#readStoredSchedule();

    if (stored.target === "off") {
      return BackupScheduleRunResult.parse({
        ok: false,
        ranAt,
        target: "off",
        destination: null,
        bytes: 0,
        prunedCount: 0,
        error: "Scheduled backup is disabled",
      });
    }

    if (this.#scheduledFinished) {
      return BackupScheduleRunResult.parse({
        ok: false,
        ranAt,
        target: stored.target,
        destination: null,
        bytes: 0,
        prunedCount: 0,
        error: "A scheduled backup is already in progress",
      });
    }

    const recordFailure = (destination: string | null, message: string): BackupScheduleRunResult => {
      this.#saveStoredSchedule({
        ...stored,
        lastRunAt: ranAt,
        lastStatus: "error",
        lastError: message,
      });
      return BackupScheduleRunResult.parse({
        ok: false,
        ranAt,
        target: stored.target,
        destination,
        bytes: 0,
        prunedCount: 0,
        error: message,
      });
    };

    let finishScheduled: (() => void) | undefined;
    this.#scheduledFinished = new Promise<void>((resolve) => {
      finishScheduled = resolve;
    });
    try {
      const passphrase = this.#vault.readInternalSecret(BACKUP_VAULT_NAMESPACE, "passphrase");
      if (!passphrase || passphrase.length < 8) {
        return recordFailure(null, "Backup encryption passphrase is not configured");
      }

      const { binary } = await this.#withArchiveSlot(() => this.#encodeBackup({ passphrase }));
      const baseStamp = `${BACKUP_FILE_PREFIX}${formatBackupTimestamp(ranAt)}`;
      let fileName = `${baseStamp}${BACKUP_FILE_EXT}`;

      if (stored.target === "local_dir") {
        if (!stored.localDir?.trim()) {
          return recordFailure(null, "Local backup directory is not configured");
        }
        const targetDir = resolve(stored.localDir.trim());
        let destPath = join(targetDir, fileName);
        try {
          mkdirSync(targetDir, { recursive: true, mode: 0o700 });
          let suffix = 1;
          while (existsSync(destPath)) {
            fileName = `${baseStamp}-${String(suffix).padStart(2, "0")}${BACKUP_FILE_EXT}`;
            destPath = join(targetDir, fileName);
            suffix += 1;
          }
          const tmpPath = join(targetDir, `.${fileName}.${randomUUID()}.tmp`);
          try {
            writeFileSync(tmpPath, binary, { mode: 0o600 });
            renameSync(tmpPath, destPath);
          } catch (err) {
            try {
              unlinkSync(tmpPath);
            } catch {
              // ignore cleanup error
            }
            throw err;
          }

          const existingBackups = readdirSync(targetDir)
            .filter((name) => name.startsWith(BACKUP_FILE_PREFIX) && name.endsWith(BACKUP_FILE_EXT))
            .sort((a, b) => backupStem(a).localeCompare(backupStem(b)));

          let prunedCount = 0;
          const excess = existingBackups.length - stored.keepLast;
          if (excess > 0) {
            for (const oldFile of existingBackups.slice(0, excess)) {
              try {
                unlinkSync(join(targetDir, oldFile));
                prunedCount += 1;
              } catch {
                // ignore individual prune errors so the fresh backup remains recorded as ok
              }
            }
          }

          this.#saveStoredSchedule({
            ...stored,
            lastRunAt: ranAt,
            lastStatus: "ok",
            lastError: null,
          });
          return BackupScheduleRunResult.parse({
            ok: true,
            ranAt,
            target: "local_dir",
            destination: destPath,
            bytes: binary.byteLength,
            prunedCount,
            error: null,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return recordFailure(destPath, `Local directory backup failed: ${message}`);
        }
      }

      // WebDAV upload
      if (!stored.webdavUrl?.trim()) {
        return recordFailure(null, "WebDAV URL is not configured");
      }
      let normalizedUrl: string;
      try {
        normalizedUrl = validateWebdavUrl(stored.webdavUrl);
      } catch (err) {
        return recordFailure(stored.webdavUrl, err instanceof Error ? err.message : String(err));
      }
      const uploadUrl = `${normalizedUrl}/${encodeURIComponent(fileName)}`;
      const headers: Record<string, string> = {
        "Content-Type": "application/octet-stream",
      };
      const webdavPassword = this.#vault.readInternalSecret(BACKUP_VAULT_NAMESPACE, "webdavPassword");
      if (stored.webdavUsername || webdavPassword) {
        const encoded = Buffer.from(`${stored.webdavUsername ?? ""}:${webdavPassword ?? ""}`, "utf8").toString(
          "base64",
        );
        headers.Authorization = `Basic ${encoded}`;
      }

      const fetchImpl = options?.fetchFn ?? this.#fetchFn ?? globalThis.fetch;
      try {
        const res = await fetchImpl(uploadUrl, {
          method: "PUT",
          headers,
          body: new Uint8Array(binary),
          signal: AbortSignal.timeout(WEBDAV_TIMEOUT_MS),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          // Never persist arbitrary server response text in settings, logs or status events.
          const reason =
            res.status === 507
              ? "Storage quota exceeded"
              : res.status === 401 || res.status === 403
                ? "Access denied"
                : "Upload rejected";
          return recordFailure(uploadUrl, `WebDAV upload failed with HTTP ${res.status}: ${reason}`);
        }
      } catch (err) {
        return recordFailure(
          uploadUrl,
          err instanceof Error && err.name === "TimeoutError" ? "WebDAV upload timed out" : "WebDAV connection failed",
        );
      }

      this.#saveStoredSchedule({
        ...stored,
        lastRunAt: ranAt,
        lastStatus: "ok",
        lastError: null,
      });
      return BackupScheduleRunResult.parse({
        ok: true,
        ranAt,
        target: "webdav",
        destination: uploadUrl,
        bytes: binary.byteLength,
        prunedCount: 0,
        error: null,
      });
    } finally {
      this.#scheduledFinished = null;
      finishScheduled?.();
    }
  }

  startScheduler(checkIntervalMs = BACKUP_SCHEDULER_CHECK_MS): void {
    if (this.#schedulerTimer) return;
    const interval = Math.max(1_000, checkIntervalMs);
    this.#schedulerTimer = setInterval(() => {
      void this.#checkAndRunScheduledBackup().catch((err) => {
        console.error("[backup] Scheduled backup check failed:", err instanceof Error ? err.message : String(err));
      });
    }, interval);
    this.#schedulerTimer.unref();
  }

  async stopScheduler(): Promise<void> {
    if (this.#schedulerTimer) {
      clearInterval(this.#schedulerTimer);
      this.#schedulerTimer = null;
    }
    await Promise.all([this.#archiveTail, this.#scheduledFinished]);
  }

  async #checkAndRunScheduledBackup(): Promise<void> {
    if (this.#scheduledFinished) return;
    const schedule = this.getBackupSchedule();
    if (schedule.target === "off") return;
    const intervalMs = schedule.interval === "weekly" ? WEEKLY_INTERVAL_MS : DAILY_INTERVAL_MS;
    if (this.#now() - (schedule.lastRunAt ?? 0) < intervalMs) return;
    await this.runScheduledBackup();
  }
}
