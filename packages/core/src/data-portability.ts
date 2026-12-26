import { z } from "zod";
import { Id } from "./model.ts";

export const ChatImportSource = z.enum(["chatgpt", "claude"]);
export type ChatImportSource = z.infer<typeof ChatImportSource>;

export const ChatImportRequest = z.object({
  source: ChatImportSource,
  workspaceId: Id.optional(),
  /** Raw JSON string of ChatGPT conversations.json or Claude conversations export. */
  jsonText: z.string().min(2),
});
export type ChatImportRequest = z.infer<typeof ChatImportRequest>;

export const ChatImportResult = z.object({
  source: ChatImportSource,
  importedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  agentIds: z.array(Id),
  warnings: z.array(z.string()),
});
export type ChatImportResult = z.infer<typeof ChatImportResult>;

export const BackupExportRequest = z.object({
  /** Passphrase used to derive an AES-256-GCM key via scrypt (min 8 chars). */
  passphrase: z.string().min(8).max(256),
});
export type BackupExportRequest = z.input<typeof BackupExportRequest>;

export const BackupArchiveMeta = z.object({
  formatVersion: z.union([z.literal(2), z.literal(3)]),
  createdAt: z.number().int(),
  hostId: z.string(),
  hostName: z.string(),
  encrypted: z.literal(true),
  counts: z.object({
    agents: z.number().int().nonnegative(),
    preferences: z.number().int().nonnegative(),
    libraryEntries: z.number().int().nonnegative().optional(),
    skillAssets: z.number().int().nonnegative().optional(),
  }),
});
export type BackupArchiveMeta = z.infer<typeof BackupArchiveMeta>;

export const BackupExportResult = z.object({
  fileName: z.string(),
  meta: BackupArchiveMeta,
  /** Base64-encoded encrypted `.ramulus-backup` binary payload. */
  archiveBase64: z.string(),
  bytes: z.number().int().nonnegative(),
});
export type BackupExportResult = z.infer<typeof BackupExportResult>;

export const BackupRestoreRequest = z.object({
  passphrase: z.string().min(8).max(256),
  archiveBase64: z.string().min(1),
  mergeMode: z.enum(["merge", "overwrite_settings"]).default("merge"),
});
export type BackupRestoreRequest = z.input<typeof BackupRestoreRequest>;

export const BackupRestoreResult = z.object({
  restoredAt: z.number().int(),
  meta: BackupArchiveMeta,
  restored: z.object({
    preferencesRestored: z.boolean(),
    budgetRestored: z.boolean(),
    libraryEntriesRestored: z.number().int().nonnegative().optional(),
    librarySettingsRestored: z.boolean().optional(),
  }),
});
export type BackupRestoreResult = z.infer<typeof BackupRestoreResult>;

export const BackupScheduleTarget = z.enum(["off", "local_dir", "webdav"]);
export type BackupScheduleTarget = z.infer<typeof BackupScheduleTarget>;

export const BackupScheduleInterval = z.enum(["daily", "weekly"]);
export type BackupScheduleInterval = z.infer<typeof BackupScheduleInterval>;

export const BackupScheduleConfig = z.object({
  target: BackupScheduleTarget.default("off"),
  interval: BackupScheduleInterval.default("daily"),
  localDir: z.string().trim().max(2048).nullable().default(null),
  webdavUrl: z.string().trim().max(1024).nullable().default(null),
  webdavUsername: z.string().trim().max(256).nullable().default(null),
  webdavPasswordConfigured: z.boolean().default(false),
  passphraseConfigured: z.boolean().default(false),
  keepLast: z.number().int().min(1).max(30).default(7),
  lastRunAt: z.number().int().nullable().default(null),
  lastStatus: z.enum(["never", "ok", "error"]).default("never"),
  lastError: z.string().nullable().default(null),
});
export type BackupScheduleConfig = z.infer<typeof BackupScheduleConfig>;

export const BackupScheduleUpdate = z.object({
  target: BackupScheduleTarget.optional(),
  interval: BackupScheduleInterval.optional(),
  localDir: z.string().trim().max(2048).nullable().optional(),
  webdavUrl: z.string().trim().max(1024).nullable().optional(),
  webdavUsername: z.string().trim().max(256).nullable().optional(),
  /** Write-only WebDAV password stored in Host SecretVault; null clears it. */
  webdavPassword: z.string().max(256).nullable().optional(),
  /** Write-only encryption passphrase (min 8 chars) stored in Host SecretVault; null clears it. */
  passphrase: z.string().min(8).max(256).nullable().optional(),
  keepLast: z.number().int().min(1).max(30).optional(),
});
export type BackupScheduleUpdate = z.input<typeof BackupScheduleUpdate>;

export const BackupScheduleRunResult = z.object({
  ok: z.boolean(),
  ranAt: z.number().int(),
  target: BackupScheduleTarget,
  destination: z.string().nullable(),
  bytes: z.number().int().nonnegative(),
  prunedCount: z.number().int().nonnegative().default(0),
  error: z.string().nullable().default(null),
});
export type BackupScheduleRunResult = z.infer<typeof BackupScheduleRunResult>;

export const ChatImportReview = z.object({
  source: ChatImportSource,
  workspaceId: Id,
  conversations: z.number().int(),
  messages: z.number().int(),
  skipped: z.number().int(),
  warnings: z.number().int(),
});
export type ChatImportReview = z.infer<typeof ChatImportReview>;
export const BackupReview = z.object({
  verified: z.literal(true),
  version: z.string().length(64),
  mergeMode: z.enum(["merge", "overwrite_settings"]),
  formatVersion: z.number().int(),
  sameHost: z.boolean(),
  preferences: z.boolean(),
  budget: z.boolean(),
  librarySettings: z.boolean(),
  created: z.number().int(),
  replaced: z.number().int(),
  skipped: z.number().int(),
  untargetedHooks: z.number().int(),
  skillDirectories: z.number().int(),
});
export type BackupReview = z.infer<typeof BackupReview>;

export const DataPortabilityRoutes = {
  previewChats: "/api/data/import/preview",
  previewBackup: "/api/data/backup/preview",
  restoreReviewed: "/api/data/backup/restore-reviewed",
  importChats: "/api/data/import",
  exportBackup: "/api/data/backup/export",
  restoreBackup: "/api/data/backup/restore",
  backupSchedule: "/api/data/backup/schedule",
  runBackupSchedule: "/api/data/backup/schedule/run",
} as const;
