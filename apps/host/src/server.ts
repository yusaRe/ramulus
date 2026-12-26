// HTTP surface of the Host: commands, reads, SSE observation, terminals, pairing and Web/H5 assets.

import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { access, open, readdir, readFile, realpath, stat } from "node:fs/promises";
import type { Server as HttpServer, IncomingMessage } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { type Duplex, Readable } from "node:stream";
import { isDeepStrictEqual, promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import { getConnInfo } from "@hono/node-server/conninfo";
import {
  AccessSecret,
  AccountChange,
  AccountPoolCreateInput,
  AccountPoolUpdateInput,
  AccountVaultRoutes,
  AcpRegistryInstallRequest,
  AgentFailure,
  AgentProfileCreateInput,
  AgentProfileUpdateInput,
  AgentSoftwareExecutor,
  AgentSoftwareRequest,
  AgentSoftwareRoutes,
  AttachmentKind,
  AuthCallbackRelayRequest,
  AuthSessionRoutes,
  AuthSessionStartRequest,
  AutoResumeSettings,
  applyPermissionPreset,
  BrowserRoutes,
  binaryFilePreview,
  binaryFileStreamMaxBytes,
  ChangeArea,
  ChangesCommitInput,
  ChangesDiscardInput,
  ChangesPathsInput,
  CheckpointRevertInput,
  ClaimInviteByShortCode,
  CliInstallInput,
  CloudAccountRoutes,
  CloudBindRequest,
  CloudClaimRequest,
  CloudDevicePollRequest,
  CloudLocalSessionRequest,
  CloudUnbindRequest,
  Command,
  type CompanionStreamPhase,
  type CompanionTokenPrincipal,
  type CompanionTraceStreamEvent,
  type CompanionTurnRole,
  ComposioApiKeyInput,
  ComposioOAuthInput,
  ComputerRoutes,
  ConnectivityRoutes,
  ContextCarryPreset,
  CustomAcpAgentCreateInput,
  CustomAcpAgentId,
  CustomAcpAgentUpdateInput,
  CustomAcpRoutes,
  CustomAcpTestRequest,
  canMaintainHost,
  DataPortabilityRoutes,
  type DeviceGrant,
  DictationChunk,
  DirectIceBatch,
  DirectOffer,
  decodeTerminalClientPacket,
  ExecutorBindingUpsertInput,
  ExecutorId,
  encodeTerminalDataPacket,
  encodeTerminalExitPacket,
  extendedSttModel,
  FileCreateInput,
  FileRenameInput,
  FileWriteInput,
  GenuiPublishInput,
  type GitCloneProgressEvent,
  GlobalFileChange,
  type HistoryIndexStreamEvent,
  HOST_MAINTENANCE_PATH,
  HostAccessRoutes,
  HostConnections,
  HostCredentialInput,
  HostCredentialUpdate,
  type HostEvent,
  HostExtensionsRoute,
  HostMaintenanceCommand,
  HostMaintenanceStatus,
  HostPermissionUpdate,
  HostWorktreeDiscoverySettingsUpdate,
  Id,
  IdentityRequest,
  InviteCode,
  InviteRequest,
  isCompanionPrincipalReadOnly,
  isHostFsWorkspaceId,
  isLoopbackHostname,
  KOKORO_EN_TTS_MODEL_ID,
  LaunchOptions,
  LaunchSurface,
  LibrarySyncKind,
  LibraryTarget,
  type LocalVoiceStatus,
  lanRoutesPayload,
  MAX_WORKSPACE_DOWNLOAD_BYTES,
  ManagementRequest,
  ManagementResult,
  ManagementReview,
  McpMarketView,
  type McpOAuthStreamEvent,
  mayTrustDevice,
  NativeImportItemSpec,
  NativeInventorySource,
  NotificationClearInput,
  NotificationReadAllInput,
  NotificationRoutes,
  normalizePersistedHostConnections,
  PackageInitialTargets,
  PeerHostRoutes,
  PermissionPrefs,
  PluginChange,
  ProfileImportPreviewRequest,
  ProfileImportRequest,
  ProjectExportBundle,
  ProjectImportItemSpec,
  ProjectMcpSelection,
  PushTokenRegistration,
  parseCompanionFsWorkspaceId,
  parseHostFsWorkspaceId,
  parseSpecFsWorkspaceId,
  presetCompanionDefaultsPatch,
  projectAgentReports,
  projectCompactExecutor,
  projectCompactSnapshotAgent,
  projectCompactToolCallItem,
  projectReadItem,
  projectReadItems,
  QWEN_PCM_TYPE,
  RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
  RELAY_INITIAL_PROOF,
  RELAY_INITIAL_READ,
  RELAY_PATH_HINT,
  RELAY_RESUME_DIGEST_PREFERENCE,
  RELAY_SPEECH_ACCEPT,
  RecentTabEntry,
  RedeemInvite,
  RelayProvisionInput,
  RemoteAccessConfigUpdate,
  RotateDeviceToken,
  Routes,
  RuntimeInstallInput,
  RuntimeSessionLifecycle,
  requiredDeviceManagementCapability,
  requiresExtendedVocabulary,
  resolveCompanionWorkspaceAccess,
  resumableBinarySuffix,
  ScheduleForecastInput,
  SettingsQuery,
  SettingsReply,
  SettingsRoutes,
  SettingsTarget,
  SkillFileChange,
  type SlashCommandsStreamEvent,
  type SoftwareStreamEvent,
  StepUpVerifyInput,
  type StreamDelta,
  StreamProfile,
  StudioRequest,
  SystemDoctorRoutes,
  TailscaleServeEnableInput,
  TERMINAL_INPUT_MAX_LENGTH,
  TERMINAL_WS_PING_PACKET,
  TERMINAL_WS_PONG_PACKET,
  TerminalActivityState,
  tailscaleRoutePayload,
  UpdateDeviceGrant,
  UsageRoutes,
  UserPreferencesDocument,
  UserPreferencesPatch,
  VOICE_CATALOG_ACCEPT,
  VOICE_KOKORO_ACCEPT,
  VOICE_VOCABULARY_ACCEPT,
  type VoiceConfig,
  VoiceConfigUpdate,
  VoiceDownloadMirror,
  VoiceRoutes,
  VoiceSynthesizeRequest,
  type VoiceTranscribeResult,
  type WorkspaceChangesStreamEvent,
  type WorktreeDiscoveryStreamEvent,
} from "@ramulus/core";
import type { MaintenancePort } from "@ramulus/host-service/runtime";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { AccountPoolError } from "./agents/account-pools.ts";
import { CustomAgentError } from "./agents/custom-agents.ts";
import { discoverLocalServices } from "./agents/local-services.ts";
import { accountCommandEnv, ProfileError, profileLaunchConfig } from "./agents/profiles.ts";
import { AgentSoftwareError } from "./agents/software.ts";
import {
  type AgentPrincipal,
  agentWithoutAccounts,
  executorForAgent,
  visibleReports,
} from "./application/agents/access.ts";
import {
  accountChange,
  accountReadback,
  prepareBinding,
  probesNativeAccount,
} from "./application/agents/account-change.ts";
import { AuthSessionError } from "./application/agents/auth-service.ts";
import { sessionConfig, sessionIdentity } from "./application/agents/configuration.ts";
import { buildCarriedContextBundle } from "./application/agents/context-bundle.ts";
import {
  readComposerMemory,
  recommendCapabilityRouting,
  resolveSuitePreview,
} from "./application/agents/execution-defaults.ts";
import { previewLaunch } from "./application/agents/launch-preview.ts";
import { libraryAccountSnapshot } from "./application/agents/library-account.ts";
import { RuntimeError } from "./application/agents/runtime.ts";
import { CommandError, executeCommand } from "./application/commands.ts";
import { registerCompanionRoutes } from "./application/companion/http-routes.ts";
import { BACKUP_REQUEST_LIMIT, DataPortabilityError } from "./application/data-portability.ts";
import { libraryConsumers } from "./application/library/consumers.ts";
import { runHookDryRun } from "./application/library/hook-test.ts";
import { preinstallNpxMcp } from "./application/library/mcp-npx.ts";
import {
  InstructionWriteError,
  prepareInstructionWrite,
  writeReviewedInstructions,
} from "./application/library/native-sync/explicit-instructions.ts";
import { previewProjectMcp } from "./application/library/native-sync/project-mcp-preview.ts";
import { settingsConnections } from "./application/settings.ts";
import { UsageError } from "./application/usage.ts";
import { LEGACY_SESSION_COOKIE, SESSION_MAX_AGE } from "./auth.ts";
import { BrowserError } from "./browser/coordinator.ts";
import { browserHttpRoutes } from "./browser/http.ts";
import { ComputerError } from "./computer/coordinator.ts";
import { computerHttpRoutes } from "./computer/http.ts";
import { CloudAccountError } from "./connections/cloud-account.ts";
import { deviceManagement } from "./connections/device-management.ts";
import { isDirectPeerRequest, type RelayPeer } from "./connections/direct.ts";
import { ManagementError } from "./connections/management-tasks.ts";
import { isInternalRelayWebhookRequest, markInternalRelayWebhookRequest } from "./connections/relay-runtime.ts";
import { RemoteAccessError } from "./connections/remote-access.ts";
import {
  allowsCommand,
  permissionConfirmationVisible,
  scopePermissionSettings,
  scopeSnapshot,
  usableWorkspace,
  visibleAgent,
  visibleEvent,
  visibleNotification,
  visibleProject,
  visibleSpec,
  visibleWorkspace,
} from "./connections/scope.ts";
import { checkCommandPolicy, checkRoutePolicy, emitHostAudit } from "./extensions/policy-guard.ts";
import { registerHistoryRoutes } from "./history-routes.ts";
import type { HostInstance } from "./host.ts";
import { hostPerfEnd, hostPerfStart } from "./perf-instrumentation.ts";
import { buildDoctorReport } from "./runtime/doctor.ts";
import { SecretVaultError } from "./security/vault.ts";
import { registerSpecRoutes } from "./spec-routes.ts";
import { AttachmentError, SAFE_INLINE_IMAGE_MIMES } from "./storage/attachments.ts";
import { createWorkspaceLocalAssetResolver, GenuiConflictError, GenuiValidationError } from "./storage/genui.ts";
import { queryReadOnlySqlite } from "./storage/readonly-sqlite.ts";
import { studioFor, studioResponse } from "./studio/service.ts";
import { StudioStore } from "./studio/store.ts";
import { createStreamingVoiceWsHandler, StreamingVoiceCoordinator } from "./voice/streaming-stt.ts";
import { VoiceError } from "./voice/stt-manager.ts";
import {
  commitChanges,
  discardChanges,
  GitActionError,
  GitReadError,
  invalidateChangesCache,
  readChanges,
  readCommitDetail,
  readCommitDiff,
  readCommits,
  readDiff,
  stageChanges,
  unstageChanges,
} from "./workspace/changes.ts";
import { CheckpointError } from "./workspace/checkpoints.ts";
import {
  createEntry,
  deleteEntry,
  FileAccessError,
  listDir,
  MAX_TEXT_BYTES,
  openPreviewRange,
  readImageThumbnail,
  readText,
  readWorkspaceTree,
  renameEntry,
  writeText,
} from "./workspace/files.ts";
import { readMediaPlayback } from "./workspace/media-playback.ts";
import {
  attachmentDispositionHeader,
  isStreamableAttachmentMime,
  MediaStreamTicketService,
  parseByteRange,
} from "./workspace/media-stream.ts";
import { ServiceProxyError } from "./workspace/service-proxy.ts";
import { resolveSiteIconQuery, SITE_ICON_CSP } from "./workspace/site-icon.ts";
import { TerminalUnavailableError } from "./workspace/terminals.ts";
import { withGitAbortSignal } from "./workspace/worktree.ts";

const gzipAsync = promisify(gzip);
const brotliRawAsync = promisify(brotliCompress);
const brotliAsync = (buf: Buffer): Promise<Buffer> =>
  brotliRawAsync(buf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
const brotliDynamicAsync = (buf: Buffer): Promise<Buffer> =>
  brotliRawAsync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
      [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
    },
  });
const GZIP_MIN_BYTES = 1024;
const STATIC_COMPRESSED_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const STATIC_COMPRESSED_CACHE_MAX_ENTRIES = 64;
const STATIC_COMPRESSED_MAX_RAW_BYTES = 6 * 1024 * 1024;
const staticCompressedCache = new Map<string, Buffer>();
const staticCompressedInFlight = new Map<string, Promise<Buffer>>();
let staticCompressedBytes = 0;

function trimStaticCompressedCache(): void {
  for (const [key, buf] of staticCompressedCache) {
    if (
      staticCompressedCache.size <= STATIC_COMPRESSED_CACHE_MAX_ENTRIES &&
      staticCompressedBytes <= STATIC_COMPRESSED_CACHE_MAX_BYTES
    ) {
      break;
    }
    staticCompressedCache.delete(key);
    staticCompressedBytes -= buf.byteLength;
  }
}

async function getCachedStaticCompressed(
  filePath: string,
  mtimeMs: number,
  encoding: "br" | "gzip",
  cacheable: boolean,
): Promise<Buffer> {
  const key = `${filePath}\0${Math.trunc(mtimeMs)}\0${encoding}`;
  if (cacheable) {
    const hit = staticCompressedCache.get(key);
    if (hit) {
      // Touch for LRU order
      staticCompressedCache.delete(key);
      staticCompressedCache.set(key, hit);
      return hit;
    }
    const existing = staticCompressedInFlight.get(key);
    if (existing) return existing;
  }
  const work = (async () => {
    const raw = await readFile(filePath);
    const compressed = encoding === "br" ? await brotliAsync(raw) : await gzipAsync(raw);
    if (cacheable && compressed.byteLength <= STATIC_COMPRESSED_CACHE_MAX_BYTES) {
      const prev = staticCompressedCache.get(key);
      if (prev) staticCompressedBytes -= prev.byteLength;
      staticCompressedCache.set(key, compressed);
      staticCompressedBytes += compressed.byteLength;
      trimStaticCompressedCache();
    }
    return compressed;
  })();
  if (cacheable) {
    staticCompressedInFlight.set(key, work);
    try {
      return await work;
    } finally {
      if (staticCompressedInFlight.get(key) === work) staticCompressedInFlight.delete(key);
    }
  }
  return work;
}
const CURSOR_COLLAPSE_MS = 100;
const REPLAY_BATCH_SIZE = 500;
const REPLAY_READ_BYTES = 512 * 1024;
const NON_LOCAL_REPLAY_MAX_EVENTS = 400;
const REPLAY_WRITE_CHUNK_BYTES = 24 * 1024;
const CONSTRAINED_DELTA_WINDOW_MS = 120;
const SNAPSHOT_CACHE_MAX_ENTRIES = 16;
const SNAPSHOT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SNAPSHOT_CACHE_TTL_MS = 60_000;

interface DeferredSlicesCacheEntry {
  contentVersion: string;
  seq: number;
  createdAt: number;
  body: Buffer;
  gzipped: Buffer | null;
  compressing?: Promise<Buffer> | undefined;
  brotli: Buffer | null;
  compressingBr?: Promise<Buffer> | undefined;
  etag: string;
}

interface SnapshotCacheEntry extends DeferredSlicesCacheEntry {
  bodyRest: Buffer | null;
  baseHash: string;
}

interface SharedSnapshotState {
  cache: Map<string, SnapshotCacheEntry>;
  inFlight: Map<string, Promise<SnapshotCacheEntry>>;
  deferredCache: Map<string, DeferredSlicesCacheEntry>;
  deferredInFlight: Map<string, Promise<DeferredSlicesCacheEntry>>;
  executorModels: Map<string, DeferredSlicesCacheEntry>;
  mutationEpoch: number;
}

const sharedSnapshotStates = new WeakMap<HostInstance, SharedSnapshotState>();
// Account switches can leave readiness, binary version and the model catalog unchanged.
// Executor projections are replaced on probe. Track their identity across all HTTP
// entry points without putting any account data in cache keys.
const executorGenerations = new WeakMap<object, number>();
let nextExecutorGeneration = 0;
function executorGeneration(info: object) {
  let n = executorGenerations.get(info);
  if (n === undefined) {
    n = ++nextExecutorGeneration;
    executorGenerations.set(info, n);
  }
  return n;
}
const changesResponseCache = new WeakMap<object, { body: string; etag: string }>();

function isAlwaysVisibleAllWorkspaceEventJson(rawJson: string): boolean {
  return (
    rawJson.startsWith('{"type":"item.upserted"') ||
    rawJson.startsWith('{"type":"turn.upserted"') ||
    rawJson.startsWith('{"type":"turn.usage.updated"') ||
    rawJson.startsWith('{"type":"item.removed"') ||
    rawJson.startsWith('{"type":"agent.upserted"') ||
    rawJson.startsWith('{"type":"workspace.upserted"') ||
    rawJson.startsWith('{"type":"workspace.deleted"') ||
    rawJson.startsWith('{"type":"project.upserted"') ||
    rawJson.startsWith('{"type":"project.deleted"')
  );
}

const PING_MS = 15_000;
// On Relay surfaces, outer `ramulus-relay-v2` already maintains a zero-wake 55s edge `"ping"->"pong"` keepalive.
// Stretching inner encrypted SSE `: ping` comments from 15s -> 110s cuts idle Cloudflare DO wakeups by ~86%.
const RELAY_PING_MS = 110_000;
const RELAY_DEFAULT_DELTA_WINDOW_MS = 50;
// Free-tier Official Relay guardrails for media previews: clamp thumbnails <= 960px and pause
// automatic full-file downloads above 5 MiB until explicitly confirmed with `?allowLarge=1`.
const RELAY_FREE_THUMB_MAX_EDGE = 960;
const MAX_STREAMS = 64;
const MAX_PENDING_FRAMES = 256;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const CONTROL_BODY_BYTES = 4 * 1024;
// 500 rows × (term, 10 aliases, pronunciation) × 64 UTF-16 units, plus JSON framing.
const VOICE_CONFIG_BODY_BYTES = 2 * 1024 * 1024;
const VAULT_BODY_BYTES = 64 * 1024;
const COMMAND_BODY_BYTES = 1024 * 1024;
const FILE_WRITE_BODY_BYTES = MAX_TEXT_BYTES * 2 + 64 * 1024;
const TERMINAL_INPUT_BODY_BYTES = 512 * 1024;
const ATTACHMENT_UPLOAD_BODY_BYTES = 70 * 1024 * 1024;

const fail = (
  c: Context,
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 500 | 501 | 502 | 503,
  code: string,
  message: string,
) => c.json({ error: { code, message } }, status, status === 413 ? { connection: "close" } : undefined);

const RAW_ZOD_ISSUE_RE =
  /^(?:Invalid input\b|Too (?:small|big):|Invalid (?:string|number|boolean|enum|option|format|type|union|discriminator)|Expected\s+\w+,\s+received\s+\w+|Required$|Unrecognized key)/i;

function formatZodIssue(error: z.ZodError, fallback: string): string {
  const issue = error.issues[0];
  if (!issue) return fallback;
  if (issue.message && !RAW_ZOD_ISSUE_RE.test(issue.message)) return issue.message;
  const field = issue.path.length ? String(issue.path[issue.path.length - 1]) : "";
  if (issue.code === "too_small") {
    const min = "minimum" in issue && typeof issue.minimum === "number" ? issue.minimum : null;
    if (field && min !== null) return `Field "${field}" is too short (minimum ${min})`;
    return field ? `Field "${field}" cannot be empty or too short` : "Input cannot be empty or too short";
  }
  if (issue.code === "too_big") {
    const max = "maximum" in issue && typeof issue.maximum === "number" ? issue.maximum : null;
    if (field && max !== null) return `Field "${field}" exceeds the maximum length (${max})`;
    return field ? `Field "${field}" exceeds the maximum length` : "Input exceeds the maximum length";
  }
  if (issue.code === "invalid_type") {
    return field ? `Missing or invalid required parameter (${field})` : fallback;
  }
  return field ? `Invalid parameter "${field}"` : fallback;
}

const limitBody = (maxSize: number) =>
  bodyLimit({ maxSize, onError: (c) => fail(c, 413, "body_too_large", "Request body is too large") });

const isJson = (c: Context) =>
  c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
const isMultipart = (c: Context) =>
  c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "multipart/form-data";
const isBinaryAvatarUpload = (c: Context) => {
  const ct = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return ct === "application/zip" || ct === "application/octet-stream" || ct === "application/x-ramulus-companion";
};
const isAttachmentUploadPath = (path: string) =>
  /^\/api\/workspaces\/[^/]+\/attachments$/.test(path) || /^\/api\/companions\/[^/]+\/attachments$/.test(path);
const isCompanionAvatarUploadPath = (path: string) => /^\/api\/companions\/[^/]+\/avatar$/.test(path);
const isStudioUpload = (path: string) => /^\/api\/workspaces\/[^/]+\/studio\/(assets|camera|wallpaper)$/.test(path);
const isVoiceTranscribePath = (path: string) => path === VoiceRoutes.transcribe;

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (origin === "null" || origin === "file://") return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function isPublicInvitePairingRoute(path: string): boolean {
  return (
    path === HostAccessRoutes.claim ||
    path === HostAccessRoutes.preview ||
    path === HostAccessRoutes.redeem ||
    path === HostAccessRoutes.cloudClaim
  );
}

function isOperatorOnlyRoute(path: string, method?: string): boolean {
  if (isPublicInvitePairingRoute(path)) return false;
  if (path === ConnectivityRoutes.remoteAccess && method === "PUT") return true;
  if (path === ConnectivityRoutes.relayProvision && method === "POST") return true;
  if (path === ConnectivityRoutes.tailscaleServe && method === "POST") return true;
  if ((path === CloudAccountRoutes.status || path.startsWith(`${CloudAccountRoutes.status}/`)) && method !== "GET") {
    return true;
  }
  return [
    HostAccessRoutes.invitations,
    HostAccessRoutes.devices,
    HostAccessRoutes.connections,
    ConnectivityRoutes.stepUpPending,
    ConnectivityRoutes.browserSessions,
    PeerHostRoutes.list,
    SystemDoctorRoutes.doctor,
    SystemDoctorRoutes.installRuntime,
    SystemDoctorRoutes.cliStatus,
    SystemDoctorRoutes.cliInstall,
    SystemDoctorRoutes.cliUninstall,
    DataPortabilityRoutes.previewChats,
    DataPortabilityRoutes.previewBackup,
    DataPortabilityRoutes.restoreReviewed,
    DataPortabilityRoutes.importChats,
    DataPortabilityRoutes.exportBackup,
    DataPortabilityRoutes.restoreBackup,
    DataPortabilityRoutes.backupSchedule,
    DataPortabilityRoutes.runBackupSchedule,
  ].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function isSoftwareRoute(path: string): boolean {
  return (
    path === AgentSoftwareRoutes.list ||
    path.startsWith(`${AgentSoftwareRoutes.list}/`) ||
    path === CustomAcpRoutes.list ||
    path.startsWith(`${CustomAcpRoutes.list}/`) ||
    path === CustomAcpRoutes.registry ||
    path.startsWith(`${CustomAcpRoutes.registry}/`)
  );
}

function isAuthAdminRoute(path: string): boolean {
  return (
    path === AuthSessionRoutes.create ||
    path.startsWith(`${AuthSessionRoutes.create}/`) ||
    path === "/api/vault" ||
    path.startsWith("/api/vault/") ||
    path === AccountVaultRoutes.profiles ||
    path.startsWith(`${AccountVaultRoutes.profiles}/`) ||
    path === AccountVaultRoutes.bindings ||
    path.startsWith(`${AccountVaultRoutes.bindings}/`) ||
    path === AccountVaultRoutes.pools ||
    path.startsWith(`${AccountVaultRoutes.pools}/`) ||
    /^\/api\/executors\/[^/]+\/account\/(?:switch|logout)$/.test(path)
  );
}

function remoteClientKey(c: Context): string {
  const env = c.env as
    | {
        incoming?: { socket?: { remoteAddress?: string } };
        server?: { incoming?: { socket?: { remoteAddress?: string } } };
      }
    | undefined;
  const direct = env?.incoming?.socket?.remoteAddress ?? env?.server?.incoming?.socket?.remoteAddress;
  if (direct) return direct;
  try {
    return getConnInfo(c).remote.address ?? "unknown";
  } catch {
    return "unknown";
  }
}

function isSocketLoopback(c: Context): boolean {
  const env = c.env as
    | {
        incoming?: { socket?: { remoteAddress?: string } };
        server?: { incoming?: { socket?: { remoteAddress?: string } } };
      }
    | undefined;
  const direct = env?.incoming?.socket?.remoteAddress ?? env?.server?.incoming?.socket?.remoteAddress;
  if (direct) {
    return direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1";
  }
  try {
    const { address } = getConnInfo(c).remote;
    return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
  } catch {
    return false;
  }
}

function summarizeBrowserUserAgent(ua: string | undefined): string {
  if (!ua) return "Web Browser";
  const browser = /Edg\//i.test(ua)
    ? "Edge"
    : /OPR\//i.test(ua)
      ? "Opera"
      : /Chrome\/|CriOS\//i.test(ua)
        ? "Chrome"
        : /Firefox\/|FxiOS\//i.test(ua)
          ? "Firefox"
          : /Safari\//i.test(ua)
            ? "Safari"
            : "Web Browser";
  const os = /iPhone/i.test(ua)
    ? "iPhone"
    : /iPad/i.test(ua)
      ? "iPad"
      : /Android/i.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/i.test(ua)
          ? "macOS"
          : /Windows/i.test(ua)
            ? "Windows"
            : /Linux/i.test(ua)
              ? "Linux"
              : "";
  return os ? `${browser} · ${os}` : browser;
}

const Size = z.object({
  cols: z.number().int().positive().max(1000),
  rows: z.number().int().positive().max(1000),
  claim: z.boolean().optional(),
  clientId: z.string().min(1).max(128).optional(),
});

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((tag) => tag.trim().replace(/^W\//i, "") === target);
}

/** An omitted options body is valid for legacy clients. Malformed JSON must not trigger a default action. */
async function optionalJsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text().catch(() => null);
  if (text === "") return {};
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function jsonWithEtag(c: Context, data: unknown): Response {
  const startedAt = hostPerfStart();
  const body = JSON.stringify(data);
  hostPerfEnd("host.serialization", startedAt, { bytes: Buffer.byteLength(body), count: 1 });
  const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
  if (etagMatches(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, { etag, "cache-control": "private, no-cache", vary: "Accept-Encoding" });
  }
  return c.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-cache",
    etag,
    vary: "Accept-Encoding",
  });
}

function isCompressibleContentType(contentType: string): boolean {
  const ct = contentType.toLowerCase();
  if (!ct || ct.startsWith("text/event-stream")) return false;
  return (
    ct.startsWith("application/json") ||
    ct.startsWith("application/manifest+json") ||
    ct.startsWith("text/") ||
    ct.startsWith("application/javascript") ||
    ct.startsWith("image/svg+xml")
  );
}

function acceptsEncoding(header: string | undefined, target: string): boolean {
  return (
    header?.split(",").some((value) => {
      const [coding, ...params] = value.trim().toLowerCase().split(";");
      const weight = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
      return coding?.trim() === target && (weight === undefined || Number(weight.slice(2)) > 0);
    }) ?? false
  );
}

function acceptsGzip(header: string | undefined): boolean {
  return acceptsEncoding(header, "gzip");
}

function acceptsBrotli(header: string | undefined): boolean {
  return acceptsEncoding(header, "br");
}

const frame = (event: string, data: unknown, seq?: number) => {
  const startedAt = hostPerfStart();
  const payload = JSON.stringify(data);
  const value = `event: ${event}\ndata: ${payload}\n${seq === undefined ? "" : `id: ${seq}\n`}\n`;
  hostPerfEnd("host.serialization", startedAt, { bytes: Buffer.byteLength(value), count: 1 });
  return value;
};

const hostFrame = (
  e:
    | HostEvent
    | StreamDelta
    | CompanionStreamPhase
    | CompanionTraceStreamEvent
    | SoftwareStreamEvent
    | SlashCommandsStreamEvent
    | WorkspaceChangesStreamEvent
    | WorktreeDiscoveryStreamEvent
    | HistoryIndexStreamEvent
    | McpOAuthStreamEvent
    | GitCloneProgressEvent,
) =>
  "seq" in e
    ? frame("host", e, e.seq)
    : e.type === "companion.phase" || e.type === "companion.trace.entry"
      ? frame("companion", e)
      : e.type === "agentSoftware.updated" || e.type === "agentSoftware.log"
        ? frame("software", e)
        : e.type === "agent.commands.updated"
          ? frame("commands", e)
          : e.type === "workspace.changes.dirty"
            ? frame("workspace", e)
            : e.type === "worktree.discovery.updated"
              ? frame("worktree_discovery", e)
              : e.type === "history.index.updated"
                ? frame("history", e)
                : e.type === "mcp.oauth.updated"
                  ? frame("mcp_oauth", e)
                  : e.type === "git.clone.progress"
                    ? frame("git_clone", e)
                    : frame("delta", e);

/** Builds an SSE `event: host` frame from a raw SQLite JSON payload without JSON.parse/stringify. */
function rawHostFrame(seq: number, rawData: string): string {
  const startedAt = hostPerfStart();
  let payload = rawData;
  if (rawData === "{}") {
    payload = `{"seq":${seq}}`;
  } else if (rawData.startsWith("{") && !rawData.startsWith('{"seq":')) {
    payload = `{"seq":${seq},${rawData.slice(1)}`;
  }
  const value = `event: host\ndata: ${payload}\nid: ${seq}\n\n`;
  hostPerfEnd("host.serialization", startedAt, { bytes: Buffer.byteLength(value), count: 1 });
  return value;
}

interface StreamPushMeta {
  bytes?: number;
  seq?: number;
  droppable?: boolean;
}

interface ReplayFrame {
  value: string;
  seq?: number;
}

type StreamPush = (frame: string, meta?: StreamPushMeta) => void;
type Subscribe = (push: StreamPush, finish: () => void, abort: () => void) => () => void;

interface QueuedFrame {
  value: string;
  bytes: number;
  seq: number | undefined;
  droppable: boolean;
}

/**
 * Bounds the live backlog while waiting for a reader using an O(1) head-index queue.
 * Under backpressure, sheds stale droppable `item.delta` frames before disconnecting slow clients,
 * and deduplicates live frames against replayed durable sequences.
 */
function createEventStream(defaultPingMs = PING_MS) {
  let active = 0;
  return (
    c: Context,
    subscribe: Subscribe,
    replay?: () => Iterable<ReplayFrame>,
    options?: { onBackpressure?: (paused: boolean) => void; pingMs?: number | undefined },
  ) => {
    const pingMs = options?.pingMs ?? defaultPingMs;
    const signal = c.req.raw.signal;
    // Hono dispatches HEAD through GET and discards its body without cancelling it.
    if (c.req.method === "HEAD" || signal.aborted) return c.body(null, 200, { "content-type": "text/event-stream" });
    if (active >= MAX_STREAMS) return fail(c, 503, "streams_busy", "Too many open event streams");
    let slotClaimed = false;
    const releaseSlot = () => {
      if (!slotClaimed) return;
      slotClaimed = false;
      active = Math.max(0, active - 1);
    };
    return streamSSE(c, async (stream) => {
      if (active >= MAX_STREAMS) {
        await stream.close();
        return;
      }
      active++;
      slotClaimed = true;
      let queue: (QueuedFrame | undefined)[] = [];
      let head = 0;
      let count = 0;
      let pendingBytes = 0;
      let droppedSinceDrain = 0;
      let backpressured = false;
      let finished = false;
      const updateBackpressure = () => {
        const onBp = options?.onBackpressure;
        if (!onBp) return;
        if (!backpressured && (count >= 128 || pendingBytes >= 512 * 1024)) {
          backpressured = true;
          onBp(true);
        } else if (backpressured && count <= 32 && pendingBytes <= 128 * 1024) {
          backpressured = false;
          onBp(false);
        }
      };
      let replayDone = !replay;
      let lastReplayedSeq = -1;
      let wake: (() => void) | undefined;
      let off: (() => void) | undefined;
      const abort = () => stream.abort();
      let cancelWrite: (() => void) | undefined;
      stream.onAbort(() => {
        wake?.();
        cancelWrite?.();
      });
      // Hono's writer can stay blocked after the request is gone. Release just
      // this subscription, including its queue and stream slot, on abort or stall.
      async function writeFrame(frame: string) {
        if (stream.aborted) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            stream.write(frame),
            new Promise<void>((resolve) => {
              cancelWrite = resolve;
              timer = setTimeout(() => {
                abort();
                resolve();
              }, 30_000);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
          cancelWrite = undefined;
        }
      }
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener("abort", abort);
        releaseSlot();
        await stream.close();
        return;
      }

      const softFrameLimit = Math.floor(MAX_PENDING_FRAMES * 0.75);
      const softByteLimit = Math.floor(MAX_PENDING_BYTES * 0.75);

      const shedDroppable = (): number => {
        if (count === 0) return 0;
        const kept: QueuedFrame[] = [];
        let nextBytes = 0;
        let dropped = 0;
        for (let i = head; i < queue.length; i++) {
          const item = queue[i];
          if (!item) continue;
          if (item.droppable) {
            dropped++;
            continue;
          }
          kept.push(item);
          nextBytes += item.bytes;
        }
        if (dropped > 0) {
          queue = kept;
          head = 0;
          count = kept.length;
          pendingBytes = nextBytes;
          droppedSinceDrain += dropped;
        }
        return dropped;
      };

      const dequeue = (): QueuedFrame | undefined => {
        if (count === 0) return undefined;
        const next = queue[head];
        queue[head] = undefined;
        head++;
        count--;
        if (count === 0) {
          queue.length = 0;
          head = 0;
        } else if (head >= 64 && head * 2 >= queue.length) {
          queue = queue.slice(head);
          head = 0;
        }
        if (next) {
          pendingBytes -= next.bytes;
          updateBackpressure();
        }
        return next;
      };

      try {
        off = subscribe(
          (value, meta) => {
            if (stream.aborted || finished) return;
            const pushStartedAt = hostPerfStart();
            const seq = meta?.seq;
            if (replayDone && seq !== undefined && seq <= lastReplayedSeq) return;
            const bytes = meta?.bytes ?? Buffer.byteLength(value);
            const droppable = meta?.droppable === true;
            // Proactively shed stale ephemeral deltas under backpressure so durable frames stay deliverable.
            if (
              count >= softFrameLimit ||
              pendingBytes + bytes > softByteLimit ||
              (droppedSinceDrain > 0 && droppedSinceDrain + count >= MAX_PENDING_FRAMES)
            ) {
              shedDroppable();
            }
            if (
              count >= MAX_PENDING_FRAMES ||
              pendingBytes + bytes > MAX_PENDING_BYTES ||
              droppedSinceDrain >= MAX_PENDING_FRAMES
            ) {
              if (droppable && droppedSinceDrain < MAX_PENDING_FRAMES) {
                droppedSinceDrain++;
                return;
              }
              abort();
              return;
            }
            queue.push({ value, bytes, seq, droppable });
            count++;
            pendingBytes += bytes;
            updateBackpressure();
            hostPerfEnd("host.sse.push", pushStartedAt, { bytes, count });
            wake?.();
          },
          () => {
            finished = true;
            wake?.();
          },
          abort,
        );
        if (replay) {
          let chunk = "";
          let chunkBytes = 0;
          let scannedSinceYield = 0;
          const flushReplayChunk = async () => {
            if (!chunk || stream.aborted) return;
            const out = chunk;
            chunk = "";
            chunkBytes = 0;
            scannedSinceYield = 0;
            await writeFrame(out);
          };
          for (const item of replay()) {
            if (stream.aborted) break;
            if (!item.value) {
              // Cooperative yield point emitted by scoped replay when filtering many hidden events.
              await flushReplayChunk();
              await new Promise<void>((resolveYield) => setImmediate(resolveYield));
              scannedSinceYield = 0;
              continue;
            }
            if (item.seq !== undefined && item.seq > lastReplayedSeq) {
              lastReplayedSeq = item.seq;
            }
            const itemBytes = Buffer.byteLength(item.value);
            if (chunkBytes > 0 && chunkBytes + itemBytes > REPLAY_WRITE_CHUNK_BYTES) {
              await flushReplayChunk();
              if (stream.aborted) break;
            }
            chunk += item.value;
            chunkBytes += itemBytes;
            scannedSinceYield += 1;
            if (chunkBytes >= REPLAY_WRITE_CHUNK_BYTES) {
              await flushReplayChunk();
            } else if (scannedSinceYield >= 250) {
              scannedSinceYield = 0;
              await new Promise<void>((resolveYield) => setImmediate(resolveYield));
            }
          }
          replayDone = true;
          if (!stream.aborted) {
            chunk += ": connected\n\n";
            await flushReplayChunk();
          }
        }
        while (!stream.aborted) {
          let liveChunk = "";
          let liveChunkBytes = 0;
          while (liveChunkBytes < REPLAY_WRITE_CHUNK_BYTES) {
            const next = dequeue();
            if (!next) break;
            if (next.seq !== undefined && next.seq <= lastReplayedSeq) continue;
            if (next.seq !== undefined && next.seq > lastReplayedSeq) lastReplayedSeq = next.seq;
            liveChunk += next.value;
            liveChunkBytes += next.bytes;
          }
          if (liveChunkBytes > 0) {
            await writeFrame(liveChunk);
            droppedSinceDrain = 0;
            continue;
          }
          if (finished) break;
          const ping = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(true), pingMs);
            wake = () => {
              clearTimeout(timer);
              resolve(false);
            };
          });
          wake = undefined;
          if (ping && !stream.aborted && !finished && count === 0) await writeFrame(": ping\n\n");
        }
      } finally {
        signal.removeEventListener("abort", abort);
        if (backpressured) {
          backpressured = false;
          options?.onBackpressure?.(false);
        }
        releaseSlot();
        off?.();
      }
    });
  };
}

async function resolveWebFile(
  root: string,
  path: string,
): Promise<{ file: string; size: number; mtimeMs: number } | null> {
  try {
    const file = await realpath(join(root, path));
    const rel = relative(root, file);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    const st = await stat(file);
    return st.isFile() ? { file, size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
};

const STATIC_ASSET_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".css",
  ".map",
  ".wasm",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".ico",
  ".bcmap",
  ".txt",
  ".webmanifest",
  ".json",
]);

function isStaticAssetPath(rel: string): boolean {
  if (rel === "assets" || rel.startsWith("assets/") || rel.startsWith("assets\\")) return true;
  const ext = extname(rel).toLowerCase();
  return ext !== "" && STATIC_ASSET_EXTENSIONS.has(ext);
}

export { markInternalRelayWebhookRequest };

type RequestAccess = {
  authorityId: string;
  actorKind: "local-operator" | "browser" | "device" | "agent" | "companion_turn";
  grant: DeviceGrant | null;
  agentPrincipal?: AgentPrincipal | null;
  companionPrincipal?: CompanionTokenPrincipal | null;
  externalPrincipal?: {
    kind: "operator" | "scoped_device";
    orgId?: string | undefined;
    readOnly?: boolean | undefined;
    allowedWorkspaceIds?: readonly string[] | undefined;
  } | null;
};
type HostEnv = {
  Bindings: { relayPeer?: RelayPeer | undefined };
  Variables: { access?: RequestAccess; browserSessionId?: string };
};
const grantOf = (c: Context<HostEnv>) => c.get("access")?.grant;
const agentPrincipalOf = (c: Context<HostEnv>) => c.get("access")?.agentPrincipal ?? null;
const companionPrincipalOf = (c: Context<HostEnv>) => c.get("access")?.companionPrincipal ?? null;
const allowedWorkspace = (c: Context<HostEnv>, host: HostInstance, id: string) => {
  const grant = grantOf(c);
  if (grant && !visibleWorkspace(host, grant, id)) return false;
  const extAllowed = c.get("access")?.externalPrincipal?.allowedWorkspaceIds;
  if (extAllowed && !extAllowed.includes(id)) return false;
  const ap = agentPrincipalOf(c);
  if (ap && !host.agentAccess.workspaceVisible(ap, id)) return false;
  const companionPrincipal = companionPrincipalOf(c);
  if (companionPrincipal) {
    const ws = host.repo.workspace(id);
    if (!ws) return false;
    const access = resolveCompanionWorkspaceAccess(
      companionPrincipal.workspaceGrants,
      { workspaceId: ws.id, projectId: ws.projectId },
      host.repo.companionDefaults()?.defaultWorkspacePolicy ?? "all_workspaces",
    );
    if (access === "none") return false;
  }
  return true;
};

export function createApp(
  host: HostInstance,
  options: {
    relay?: boolean;
    agentSocket?: boolean;
    maintenance?: MaintenancePort;
    previousAsset?: (root: string, relative: string) => Promise<Buffer | null>;
  } = {},
): Hono<HostEnv> {
  const { repo, auth, terminals, config } = host;
  const windows = settingsConnections(host);
  const app = new Hono<HostEnv>();
  const relay = options.relay === true;
  const agentSocket = options.agentSocket === true;
  const mediaStream = new MediaStreamTicketService({
    isGrantActive: (grantId) => Boolean(host.devices.liveGrant(grantId)),
  });
  // Only the paired WebSocket can supply an on-demand full representation
  // digest. Direct data channels have no Relay control-session context.
  const wantsResumeDigest = (c: Context<HostEnv>) =>
    Boolean(
      relay &&
        c.env?.relayPeer &&
        grantOf(c) &&
        c.req.method === "GET" &&
        !c.req.query("variant") &&
        c.req.header("range") &&
        c.req.header("want-repr-digest") === RELAY_RESUME_DIGEST_PREFERENCE,
    );
  const resumeDenied = (c: Context<HostEnv>) => {
    const grant = grantOf(c);
    if (!grant || host.devices.check(c.req.header("authorization") ?? "", true)?.id !== grant.id)
      return fail(c, 401, "device_unauthorized", "Device authorization changed");
    if (host.remoteAccess.isFreeRelayTier() || host.remoteAccess.natTraversalSignal.aborted)
      return fail(c, 403, "forbidden", "Relay resume unavailable");
  };
  const resolveStudioFile = (c: Context<HostEnv>, root: string, rel: string) => {
    if (rel !== ".ramulus-studio" && !rel.startsWith(".ramulus-studio/")) return { root, rel };
    return new StudioStore(host.config.dataDir, c.req.param("id") ?? "", root).virtualFile(rel) ?? { root, rel };
  };

  const hasProxyForwardingHeaders = (c: Context): boolean =>
    ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-visitor"].some(
      (header) => c.req.header(header) !== undefined,
    );

  // Proxies can connect over loopback on behalf of remote clients.
  const isLoopback = (c: Context): boolean =>
    isSocketLoopback(c) && isLoopbackHostname(new URL(c.req.url).hostname) && !hasProxyForwardingHeaders(c);

  const effectiveRequestOrigin = (c: Context): string => {
    const url = new URL(c.req.url);
    if (url.protocol === "https:") return url.origin;
    const forwardedProto = c.req.header("x-forwarded-proto")?.split(",", 1)[0]?.trim().toLowerCase();
    const cfVisitor = c.req.header("cf-visitor") ?? "";
    const httpsForwarded = forwardedProto === "https" || /"scheme"\s*:\s*"https"/i.test(cfVisitor);
    const rawForwardedHost = c.req.header("x-forwarded-host")?.split(",", 1)[0]?.trim();
    const forwardedHost = rawForwardedHost && !/[\s/\\@]/.test(rawForwardedHost) ? rawForwardedHost : null;
    if (isSocketLoopback(c) && httpsForwarded) {
      const hostHeader = forwardedHost ?? url.host;
      if (!isLoopbackHostname(hostHeader.split(":", 1)[0] ?? "")) {
        return `https://${hostHeader}`;
      }
    }
    return url.origin;
  };

  const sameOrigin = (c: Context): boolean => {
    const origin = c.req.header("origin");
    return origin === undefined || origin === effectiveRequestOrigin(c);
  };

  const strictSameOrigin = (c: Context): boolean => {
    if (!sameOrigin(c)) return false;
    const fetchSite = c.req.header("sec-fetch-site")?.trim().toLowerCase();
    if (fetchSite !== undefined && fetchSite !== "same-origin" && fetchSite !== "none") {
      return false;
    }
    const referer = c.req.header("referer");
    if (referer !== undefined) {
      try {
        if (new URL(referer).origin !== effectiveRequestOrigin(c)) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  const streamEvents = createEventStream(relay ? RELAY_PING_MS : PING_MS);
  const activeStreams = new Map<
    string,
    {
      authorityId: string;
      focusAgents: Set<string> | null;
      profile: StreamProfile;
      deltaWindowMs: number | null;
    }
  >();

  // Shared broadcast fan-out: subscribes to repo lazily while SSE listeners exist and
  // pre-serializes each event at most once across all connected streams.
  type BroadcastEvent =
    | HostEvent
    | StreamDelta
    | CompanionStreamPhase
    | CompanionTraceStreamEvent
    | SoftwareStreamEvent
    | SlashCommandsStreamEvent
    | WorkspaceChangesStreamEvent
    | WorktreeDiscoveryStreamEvent
    | HistoryIndexStreamEvent
    | McpOAuthStreamEvent
    | GitCloneProgressEvent;
  type BroadcastListener = (
    raw: BroadcastEvent,
    getSerialized: () => { value: string; bytes: number },
    getCompactSerialized: () => { value: string; bytes: number } | null,
  ) => void;
  const RAW_EVENT_JSON_SYM = Symbol.for("@ramulus/host/rawEventJson");
  const broadcastListeners = new Set<BroadcastListener>();
  let unsubscribeRepoBroadcast: (() => void) | null = null;
  const subscribeBroadcast = (listener: BroadcastListener): (() => void) => {
    broadcastListeners.add(listener);
    if (!unsubscribeRepoBroadcast) {
      unsubscribeRepoBroadcast = repo.subscribe((raw) => {
        const publishStartedAt = hostPerfStart();
        let cached: { value: string; bytes: number } | null = null;
        let compactComputed = false;
        let cachedCompact: { value: string; bytes: number } | null = null;
        const getSerialized = () => {
          if (!cached) {
            const rawJson = (raw as unknown as Record<symbol, unknown>)[RAW_EVENT_JSON_SYM];
            const value = "seq" in raw && typeof rawJson === "string" ? rawHostFrame(raw.seq, rawJson) : hostFrame(raw);
            cached = { value, bytes: Buffer.byteLength(value) };
          }
          return cached;
        };
        const getCompactSerialized = () => {
          if (!compactComputed) {
            compactComputed = true;
            if ("seq" in raw) {
              if (raw.type === "item.upserted" && raw.item.kind === "tool_call" && raw.item.status !== "running") {
                const compactItem = projectCompactToolCallItem(raw.item);
                if (compactItem !== raw.item) {
                  const value = hostFrame({ ...raw, item: compactItem });
                  cachedCompact = { value, bytes: Buffer.byteLength(value) };
                }
              } else if (raw.type === "executors.updated") {
                let compactedAny = false;
                const compactExecutors = raw.executors.map((exec) => {
                  const next = projectCompactExecutor(exec);
                  if (next !== exec) compactedAny = true;
                  return next;
                });
                if (compactedAny) {
                  const value = hostFrame({ ...raw, executors: compactExecutors });
                  cachedCompact = { value, bytes: Buffer.byteLength(value) };
                }
              }
            }
          }
          return cachedCompact;
        };
        for (const l of broadcastListeners) {
          try {
            l(raw, getSerialized, getCompactSerialized);
          } catch (err) {
            console.error("[server] broadcast listener error:", err);
          }
        }
        hostPerfEnd("host.publish", publishStartedAt, { count: broadcastListeners.size });
      });
    }
    return () => {
      broadcastListeners.delete(listener);
      if (broadcastListeners.size === 0 && unsubscribeRepoBroadcast) {
        unsubscribeRepoBroadcast();
        unsubscribeRepoBroadcast = null;
      }
    };
  };

  app.onError((err, c) => {
    if (c.req.raw.signal.aborted || (err instanceof Error && err.name === "AbortError")) {
      return c.body(null, 204);
    }
    if (err instanceof ComputerError) return fail(c, err.status, err.code, err.message);
    if (err instanceof AgentSoftwareError) return fail(c, err.status, err.code, err.message);
    if (err instanceof CustomAgentError) return fail(c, err.status, err.code, err.message);
    if (err instanceof AttachmentError) return fail(c, err.status, err.code, err.message);
    if (err instanceof CheckpointError) return fail(c, err.status, err.code, err.message);
    if (err instanceof SecretVaultError) {
      return c.json(
        {
          error: { code: err.code, message: err.message },
          ...(err.usedBy ? { usedBy: err.usedBy } : {}),
        },
        err.status,
      );
    }
    if (err instanceof ProfileError) return fail(c, err.status, err.code, err.message);
    if (err instanceof AccountPoolError) return fail(c, err.status, err.code, err.message);
    if (err instanceof AuthSessionError) return fail(c, err.status, err.code, err.message);
    if (err instanceof RemoteAccessError) return fail(c, err.status, err.code, err.message);
    if (err instanceof CloudAccountError) return fail(c, err.status, err.code, err.message);
    if (err instanceof VoiceError) return fail(c, err.status, err.code, err.message);
    if (err instanceof UsageError) return fail(c, err.status, err.code, err.message);
    if (err instanceof DataPortabilityError) return fail(c, err.status, err.code, err.message);
    if (err instanceof AgentFailure) {
      const status = err.code === "auth_required" ? 401 : err.code === "unsupported" ? 400 : 503;
      return fail(c, status, err.code, err.message);
    }
    if (err instanceof RuntimeError) {
      const status = err.code === "not_found" ? 404 : err.code === "forbidden" ? 403 : 400;
      return fail(c, status, err.code, err.message);
    }
    if (err instanceof CommandError) {
      const status =
        err.code === "not_found"
          ? 404
          : err.code === "forbidden" || err.code === "agent_scope_forbidden" || err.code === "human_only"
            ? 403
            : err.code === "parent_interrupted" ||
                err.code === "command_conflict" ||
                (err.code === "busy" && c.req.path === SettingsRoutes.query)
              ? 409
              : err.code === "render_unavailable" || err.code === "executor_not_ready"
                ? 503
                : 400;
      return fail(c, status, err.code, err.message);
    }
    if (err instanceof FileAccessError) {
      return c.json(
        {
          error: { code: err.code, message: err.message },
          ...(err.current !== undefined ? { current: err.current } : {}),
        },
        err.status,
      );
    }
    if (err instanceof GitActionError) return fail(c, err.status, err.code, err.message);
    if (err instanceof GitReadError) return fail(c, 503, "git_read", err.message);
    if (err instanceof ComputerError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.detail ? { detail: err.detail } : {}),
          },
        },
        err.status,
      );
    }
    if (err instanceof BrowserError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.detail ? { detail: err.detail } : {}),
          },
        },
        err.status,
      );
    }
    if (err instanceof TerminalUnavailableError) return fail(c, 503, "terminal_unavailable", err.message);
    console.error("[server]", err);
    return fail(c, 500, "internal", "Host internal error");
  });

  // Emit `Server-Timing: app;dur=<ms>` on non-streaming `/api/*` responses so remote clients
  // subtract Host compute latency from network RTT estimates (avoiding false weak-net downgrades).
  app.use("/api/*", async (c, next) => {
    const started = performance.now();
    await next();
    const res = c.res;
    if (!res) return;
    const ct = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (ct.includes("text/event-stream") || res.headers.has("x-ramulus-stream")) return;
    const dur = Math.max(0, Math.round((performance.now() - started) * 10) / 10);
    if (!res.headers.has("server-timing")) {
      res.headers.set("server-timing", `app;dur=${dur}`);
    }
  });

  // Lightweight async Brotli (quality 4, text mode) / gzip compression for compressible responses >= 1 KiB (never compresses SSE).
  // Skip on direct local loopback `/api/*` sockets where memory copy beats compression CPU + libuv threadpool latency.
  app.use("*", async (c, next) => {
    const acceptEnc = c.req.header("accept-encoding");
    const wantBr = acceptsBrotli(acceptEnc);
    const wantGzip = acceptsGzip(acceptEnc);
    if (
      c.req.method === "HEAD" ||
      c.req.method === "OPTIONS" ||
      c.req.path === HostAccessRoutes.proof ||
      (!wantBr && !wantGzip) ||
      (!relay && isSocketLoopback(c) && !hasProxyForwardingHeaders(c) && c.req.path.startsWith("/api/"))
    ) {
      return next();
    }
    await next();
    const res = c.res;
    if (!res?.body || res.status < 200 || res.status === 204 || res.status === 206 || res.status === 304) return;
    if (res.headers.has("content-encoding")) return;
    const contentType = res.headers.get("content-type") ?? "";
    if (!isCompressibleContentType(contentType)) return;
    const clHeader = res.headers.get("content-length");
    if (clHeader !== null) {
      const declaredLen = Number(clHeader);
      if (Number.isFinite(declaredLen) && declaredLen < GZIP_MIN_BYTES) return;
    }
    const raw = Buffer.from(await res.arrayBuffer());
    if (raw.byteLength < GZIP_MIN_BYTES) {
      c.res = new Response(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
      return;
    }
    const encoding = wantBr ? "br" : "gzip";
    const compressed = encoding === "br" ? await brotliDynamicAsync(raw) : await gzipAsync(raw);
    const headers = new Headers(res.headers);
    headers.set("content-encoding", encoding);
    headers.set("content-length", String(compressed.byteLength));
    const existingVary = headers.get("vary");
    if (!existingVary) {
      headers.set("vary", "Accept-Encoding");
    } else if (!existingVary.toLowerCase().includes("accept-encoding")) {
      headers.set("vary", `${existingVary}, Accept-Encoding`);
    }
    const etag = headers.get("etag");
    if (etag && !etag.startsWith("W/")) {
      headers.set("etag", `W/${etag}`);
    }
    c.res = new Response(
      new Uint8Array(compressed.buffer as ArrayBuffer, compressed.byteOffset, compressed.byteLength),
      {
        status: res.status,
        statusText: res.statusText,
        headers,
      },
    );
    // Hono merges the previous response headers when replacing the body. Keep the encoded representation's metadata.
    for (const key of ["content-length", "etag", "vary"]) {
      const value = headers.get(key);
      if (value !== null) c.res.headers.set(key, value);
    }
  });

  const writeBrowserCookie = (c: Context<HostEnv>, name: string, value: string, maxAge: number) => {
    setCookie(c, name, value, {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: effectiveRequestOrigin(c).startsWith("https://"),
      maxAge,
    });
  };
  const retireOldBrowserCookie = (c: Context<HostEnv>) => {
    // A different Host on this hostname may still need its old cookie.
    const old = getCookie(c, LEGACY_SESSION_COOKIE);
    if (old && auth.legacyCookieMaxAge(old)) {
      auth.confirmCookieUpgrade(createHash("sha256").update(old).digest("hex"));
      writeBrowserCookie(c, LEGACY_SESSION_COOKIE, "", 0);
    }
  };
  const scopedCookiePresent = new RegExp(`(?:^|;)\\s*${auth.sessionCookieName}\\s*=`);
  const verifyBrowser = (c: Context<HostEnv>) => {
    if (relay || c.req.header("authorization") !== undefined) return null;
    let id = getCookie(c, auth.sessionCookieName);
    let legacyMaxAge = 0;
    if (id === undefined) {
      // A malformed scoped credential must never trigger fallback to a different account.
      if (scopedCookiePresent.test(c.req.header("cookie") ?? "")) return null;
      id = getCookie(c, LEGACY_SESSION_COOKIE);
      legacyMaxAge = auth.legacyCookieMaxAge(id);
      if (!legacyMaxAge) return null;
    }
    if (!id) return null;
    const verified = auth.verifySession(id);
    return verified.ok ? { id, idHash: verified.idHash, legacyMaxAge } : null;
  };
  const useBrowser = (c: Context<HostEnv>, session: NonNullable<ReturnType<typeof verifyBrowser>>): RequestAccess => {
    const { id, idHash, legacyMaxAge } = session;
    c.set("browserSessionId", id);
    if (legacyMaxAge) {
      const selfRevoke =
        c.req.method === "DELETE" &&
        c.req.path.toLowerCase() === `${ConnectivityRoutes.browserSessions}/${idHash.slice(0, 16)}`.toLowerCase();
      if (c.req.path !== ConnectivityRoutes.browserLogout && !selfRevoke) {
        writeBrowserCookie(c, auth.sessionCookieName, id, legacyMaxAge);
      }
      writeBrowserCookie(c, LEGACY_SESSION_COOKIE, "", 0);
    } else {
      auth.confirmCookieUpgrade(idHash);
    }
    return { authorityId: `browser:${idHash}`, actorKind: "browser", grant: null };
  };
  const currentBrowserId = (c: Context<HostEnv>) => c.get("browserSessionId") ?? getCookie(c, auth.sessionCookieName);

  // Desktop bearer requests can be cross-origin. Browser sessions use the Host's origin.
  // Operator-only loopback routes only allow loopback origins or packaged Desktop (`null`) origins.
  const stepUpBrowserAccess = (c: Context<HostEnv>): RequestAccess | null => {
    if (!strictSameOrigin(c)) return null;
    const session = verifyBrowser(c);
    if (!session) return null;
    if ((c.req.method === "POST" || c.req.method === "PUT") && !isJson(c)) return null;
    // Paired non-proxied loopback browsers (127.0.0.1 / localhost) are auto-elevated;
    // remote / LAN / proxied browsers require explicit 12-hour Step-Up verification.
    if (!isLoopback(c) && !auth.isStepUpElevated(session.id).elevated) return null;
    return useBrowser(c, session);
  };

  const auditActor = (c: Context<HostEnv>) => {
    const access = c.get("access");
    if (!access) return { actorKind: "anonymous", actorId: "anonymous" };
    return {
      actorKind: access.externalPrincipal ? `external:${access.externalPrincipal.kind}` : access.actorKind,
      actorId: access.authorityId,
    };
  };
  const auditDeny = (
    c: Context<HostEnv>,
    status: 401 | 403,
    code: string,
    message: string,
    extra?: { action?: string; resourceType?: string; resourceId?: string; metadata?: Record<string, unknown> },
  ) => {
    const actor = auditActor(c);
    emitHostAudit(host.auditSink, {
      ...actor,
      action: extra?.action ?? `${c.req.method} ${c.req.path}`,
      resourceType: extra?.resourceType ?? "http_route",
      resourceId: extra?.resourceId ?? c.req.path,
      outcome: "denied",
      reason: code,
      ...(extra?.metadata ? { metadata: extra.metadata } : {}),
    });
    return fail(c, status, code, message);
  };
  const tryExternalAuth = async (
    c: Context<HostEnv>,
  ): Promise<{ status: "matched"; access: RequestAccess } | { status: "denied" } | { status: "abstained" }> => {
    if (!host.externalAuth) return { status: "abstained" };
    const headers: Record<string, string | undefined> = {};
    c.req.raw.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    let result: Awaited<ReturnType<NonNullable<HostInstance["externalAuth"]>["verifyRequest"]>>;
    try {
      result = await host.externalAuth.verifyRequest({
        authorization: c.req.header("authorization"),
        headers,
        method: c.req.method,
        path: c.req.path,
      });
    } catch {
      return { status: "denied" };
    }
    if (result === null) return { status: "abstained" };
    if (!result.ok) return { status: "denied" };
    const externalPrincipal = {
      kind: result.kind,
      ...(result.orgId ? { orgId: result.orgId } : {}),
      ...(result.readOnly !== undefined ? { readOnly: result.readOnly } : {}),
      ...(result.allowedWorkspaceIds ? { allowedWorkspaceIds: result.allowedWorkspaceIds } : {}),
    };
    if (result.kind === "scoped_device") {
      const syntheticGrant: DeviceGrant = {
        id: result.authorityId,
        name: result.orgId ? `External (${result.orgId})` : "External",
        devicePublicKey: "external",
        expiresAt: Date.now() + 60_000,
        scope: result.allowedWorkspaceIds ? "selected_workspaces" : "all_workspaces",
        workspaceIds: result.allowedWorkspaceIds ? [...result.allowedWorkspaceIds] : [],
        capabilities: result.readOnly ? ["read"] : ["read", "operate", "dispatch"],
        paths: ["lan", "tailscale", "relay"],
        revokedAt: null,
        origin: "cloud",
      };
      return {
        status: "matched",
        access: {
          authorityId: result.authorityId,
          actorKind: "device",
          grant: syntheticGrant,
          externalPrincipal,
        },
      };
    }
    return {
      status: "matched",
      access: {
        authorityId: result.authorityId,
        actorKind: "local-operator",
        grant: null,
        externalPrincipal,
      },
    };
  };

  app.use("/api/*", async (c, next) => {
    const maintenance = c.req.path === HOST_MAINTENANCE_PATH;
    const operatorOnly = isOperatorOnlyRoute(c.req.path, c.req.method);
    const softwareRoute = isSoftwareRoute(c.req.path);
    const authAdminRoute = isAuthAdminRoute(c.req.path);
    const requestOrigin = c.req.header("origin");
    const allowOrigin = operatorOnly ? (isLoopbackOrigin(requestOrigin) ? requestOrigin : undefined) : "*";
    if (c.req.method === "OPTIONS") {
      const headers: Record<string, string> = {
        "access-control-allow-headers":
          "accept, authorization, content-type, if-none-match, last-event-id, range, x-ramulus-connection-id, x-ramulus-host, x-ramulus-epoch, x-ramulus-initial-read, x-ramulus-long-op, x-ramulus-window",
        "access-control-allow-methods": "GET, HEAD, POST, PUT, PATCH, DELETE",
        "access-control-max-age": "7200",
      };
      if (operatorOnly) headers.vary = "origin";
      if (allowOrigin !== undefined) headers["access-control-allow-origin"] = allowOrigin;
      return c.body(null, 204, headers);
    }
    const authorization = c.req.header("authorization");
    if (
      authorization !== undefined ||
      [
        HostAccessRoutes.proof,
        HostAccessRoutes.claim,
        HostAccessRoutes.preview,
        HostAccessRoutes.redeem,
        HostAccessRoutes.cloudClaim,
      ].includes(c.req.path as typeof HostAccessRoutes.proof)
    ) {
      if (operatorOnly) c.header("vary", "origin");
      if (allowOrigin !== undefined) c.header("access-control-allow-origin", allowOrigin);
      c.header(
        "access-control-expose-headers",
        "x-ramulus-instance-id, x-ramulus-attachment-id, x-ramulus-host-id, x-ramulus-data-epoch, x-ramulus-seq, x-ramulus-tts-provider, x-ramulus-tts-voice, x-ramulus-mime, x-ramulus-variant, x-ramulus-relay-lite, x-ramulus-relay-metered, x-ramulus-initial-proof, server-timing, accept-ranges, content-range, content-length, etag",
      );
    }
    c.header("x-ramulus-host-id", host.hostId);
    c.header("x-ramulus-data-epoch", host.identity.identity.dataEpoch);
    if (agentSocket) {
      c.header("cache-control", "no-store");
      if (
        operatorOnly ||
        maintenance ||
        isPublicInvitePairingRoute(c.req.path) ||
        softwareRoute ||
        authAdminRoute ||
        !authorization?.startsWith("Ramulus-Agent ")
      ) {
        return fail(
          c,
          403,
          "agent_socket_only",
          "Local Agent socket only accepts scoped API calls with a Ramulus-Agent token",
        );
      }
      const agentPrincipal = host.agentAccess.verifyHeader(authorization);
      if (agentPrincipal) {
        if (!host.agentAccess.allowsRoute(agentPrincipal, c.req.method, c.req.path)) {
          return fail(c, 403, "agent_scope_forbidden", "Current Agent token is not authorized for this endpoint");
        }
        c.set("access", {
          authorityId: `agent:${agentPrincipal.agentId}`,
          actorKind: "agent",
          grant: null,
          agentPrincipal,
        });
        return next();
      }
      const companionPrincipal = host.agentAccess.verifyCompanionHeader(authorization);
      if (companionPrincipal) {
        if (!host.agentAccess.allowsCompanionRoute(companionPrincipal, c.req.method, c.req.path)) {
          return fail(
            c,
            403,
            "companion_scope_forbidden",
            "Current Companion token is not authorized for this endpoint",
          );
        }
        c.set("access", {
          authorityId: `companion:${companionPrincipal.companionId}:${companionPrincipal.turnId}`,
          actorKind: "companion_turn",
          grant: null,
          companionPrincipal,
        });
        return next();
      }
      return fail(c, 401, "agent_unauthorized", "Agent token is invalid, expired, or revoked");
    }
    const termActivityMatch = c.req.method === "POST" ? /^\/api\/terminals\/([^/]+)\/activity$/.exec(c.req.path) : null;
    if (termActivityMatch && authorization?.startsWith("Ramulus-Terminal-Activity ")) {
      if (relay || !isLoopback(c)) {
        return fail(c, 403, "forbidden", "Terminal activity hooks are loopback-only");
      }
      let targetTermId: string;
      try {
        targetTermId = decodeURIComponent(termActivityMatch[1] ?? "");
      } catch {
        return fail(c, 400, "bad_request", "Invalid terminal identifier encoding");
      }
      const activityToken = authorization.slice("Ramulus-Terminal-Activity ".length).trim();
      if (!terminals.verifyActivityToken(targetTermId, activityToken)) {
        return fail(c, 401, "unauthorized", "Invalid terminal activity token");
      }
      c.set("access", {
        authorityId: `terminal-activity:${targetTermId}`,
        actorKind: "local-operator",
        grant: null,
      });
      return next();
    }
    if (/^\/api\/hooks\/public\/[^/]+$/.test(c.req.path)) {
      const hookPolicy = checkRoutePolicy(host.policyProvider, c.req.path);
      if (!hookPolicy.allowed) {
        return auditDeny(c, 403, hookPolicy.code, hookPolicy.message);
      }
      if (isInternalRelayWebhookRequest(c.req.raw)) {
        return next();
      }
      return auditDeny(c, 403, "forbidden", "Public hook bridge endpoint is internal-only");
    }
    if (c.req.method === "POST" && /^\/api\/hooks\/companion\/[^/]+$/.test(c.req.path)) {
      return next();
    }
    if (c.req.method === "GET" && c.req.path === HostAccessRoutes.proof) return next();
    if (
      c.req.method === "POST" &&
      (c.req.path === HostAccessRoutes.claim ||
        c.req.path === HostAccessRoutes.preview ||
        c.req.path === HostAccessRoutes.redeem ||
        c.req.path === HostAccessRoutes.cloudClaim)
    ) {
      return next();
    }
    if (operatorOnly) {
      c.header("cache-control", "no-store");
      if (!relay && auth.checkOperator(authorization) && isLoopback(c)) {
        c.set("access", { authorityId: "local-operator", actorKind: "local-operator", grant: null });
        return next();
      }
      const elevated = stepUpBrowserAccess(c);
      if (elevated) {
        c.set("access", elevated);
        return next();
      }
      if (host.externalAuth) {
        const ext = await tryExternalAuth(c);
        if (ext.status === "matched") {
          c.set("access", ext.access);
          if (ext.access.externalPrincipal?.kind !== "operator") {
            return auditDeny(c, 403, "operator_required", "This operation requires operator authorization");
          }
          if (ext.access.externalPrincipal.readOnly && c.req.method !== "GET" && c.req.method !== "HEAD") {
            return auditDeny(c, 403, "read_only_enforced", "External principal is read-only");
          }
          return next();
        }
        if (ext.status === "denied") {
          return auditDeny(c, 401, "unauthorized", "External authentication rejected");
        }
      }
      return auditDeny(
        c,
        403,
        "operator_required",
        "This operation requires the local Host token or an elevated browser session",
      );
    }
    if (maintenance) {
      c.header("cache-control", "no-store");
      if (!relay && auth.checkOperator(authorization) && isLoopback(c)) {
        c.set("access", { authorityId: "local-operator", actorKind: "local-operator", grant: null });
        return next();
      }
      if (!relay && authorization === undefined) {
        const elevated = stepUpBrowserAccess(c);
        if (elevated) {
          c.set("access", elevated);
          return next();
        }
        return fail(c, 403, "operator_required", "An elevated same-origin browser session is required");
      }
      if (!authorization?.startsWith("Ramulus-Device ")) {
        if (!relay && auth.checkBearer(authorization))
          return fail(c, 403, "maintenance_local_required", "Open the paired Web client on the Host");
        return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
      }
      const grant = host.devices.check(authorization, relay);
      if (!grant) return fail(c, 401, "device_unauthorized", "Device grant is invalid, expired, or revoked");
      if (
        c.req.header("x-ramulus-host") !== host.hostId ||
        c.req.header("x-ramulus-epoch") !== host.identity.identity.dataEpoch
      ) {
        return fail(c, 409, "host_identity_changed", "Host identity has changed");
      }
      if (!canMaintainHost(grant)) return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
      c.set("access", { authorityId: grant.id, actorKind: "device", grant });
      return next();
    }
    if (softwareRoute || authAdminRoute) {
      c.header("cache-control", "no-store");
      if (!relay && auth.checkOperator(authorization) && isLoopback(c)) {
        c.set("access", { authorityId: "local-operator", actorKind: "local-operator", grant: null });
        return next();
      }
      const elevated = stepUpBrowserAccess(c);
      if (elevated) {
        c.set("access", elevated);
        return next();
      }
      if (authorization?.startsWith("Ramulus-Device ")) {
        const grant = host.devices.check(authorization, relay);
        if (!grant) return fail(c, 401, "device_unauthorized", "Device grant is invalid, expired, or revoked");
        if (
          c.req.header("x-ramulus-host") !== host.hostId ||
          c.req.header("x-ramulus-epoch") !== host.identity.identity.dataEpoch
        ) {
          return fail(c, 409, "host_identity_changed", "Host identity has changed");
        }
        const allowed =
          grant.capabilities.includes("admin") ||
          (softwareRoute && c.req.method === "GET" && grant.capabilities.includes("read"));
        if (!allowed) {
          return fail(
            c,
            403,
            "forbidden",
            softwareRoute
              ? "This device does not have Host admin permission for Agent software management"
              : "This device does not have Host admin permission for account and credential management",
          );
        }
        c.set("access", { authorityId: grant.id, actorKind: "device", grant });
        return next();
      }
      if (host.externalAuth) {
        const ext = await tryExternalAuth(c);
        if (ext.status === "matched") {
          c.set("access", ext.access);
          const isOperator = ext.access.externalPrincipal?.kind === "operator";
          const allowed = isOperator || (softwareRoute && c.req.method === "GET");
          if (!allowed) {
            return auditDeny(
              c,
              403,
              "operator_required",
              "External principal does not have management permission for this endpoint",
            );
          }
          if (ext.access.externalPrincipal?.readOnly && c.req.method !== "GET" && c.req.method !== "HEAD") {
            return auditDeny(c, 403, "read_only_enforced", "External principal is read-only");
          }
          return next();
        }
        if (ext.status === "denied") {
          return auditDeny(c, 401, "unauthorized", "External authentication rejected");
        }
      }
      return auditDeny(
        c,
        403,
        "operator_required",
        "This operation requires the local Host token or a device grant with the required management capability",
      );
    }
    if (!relay && auth.checkBearer(authorization)) {
      c.set("access", { authorityId: "local-operator", actorKind: "local-operator", grant: null });
      return next();
    }
    if (!relay && auth.checkOperator(authorization) && isLoopback(c)) {
      c.set("access", { authorityId: "local-operator", actorKind: "local-operator", grant: null });
      return next();
    }
    if (!relay && authorization?.startsWith("Ramulus-Agent ")) {
      if (!isLoopback(c))
        return fail(c, 403, "agent_scope_forbidden", "Agent-scoped tokens are only allowed over loopback");
      const agentPrincipal = host.agentAccess.verifyHeader(authorization);
      if (agentPrincipal) {
        if (!host.agentAccess.allowsRoute(agentPrincipal, c.req.method, c.req.path)) {
          return fail(c, 403, "agent_scope_forbidden", "Current Agent token is not authorized for this endpoint");
        }
        c.set("access", {
          authorityId: `agent:${agentPrincipal.agentId}`,
          actorKind: "agent",
          grant: null,
          agentPrincipal,
        });
        c.header("cache-control", "no-store");
        return next();
      }
      const companionPrincipal = host.agentAccess.verifyCompanionHeader(authorization);
      if (companionPrincipal) {
        if (!host.agentAccess.allowsCompanionRoute(companionPrincipal, c.req.method, c.req.path)) {
          return fail(
            c,
            403,
            "companion_scope_forbidden",
            "Current Companion token is not authorized for this endpoint",
          );
        }
        c.set("access", {
          authorityId: `companion:${companionPrincipal.companionId}:${companionPrincipal.turnId}`,
          actorKind: "companion_turn",
          grant: null,
          companionPrincipal,
        });
        c.header("cache-control", "no-store");
        return next();
      }
      return fail(c, 401, "agent_unauthorized", "Agent token is invalid, expired, or revoked");
    }
    if (authorization?.startsWith("Ramulus-Device ")) {
      const grant = host.devices.check(authorization, relay);
      if (!grant) return fail(c, 401, "device_unauthorized", "Device grant is invalid, expired, or revoked");
      if (
        c.req.header("x-ramulus-host") !== host.hostId ||
        c.req.header("x-ramulus-epoch") !== host.identity.identity.dataEpoch
      ) {
        return fail(c, 409, "host_identity_changed", "Host identity has changed");
      }
      c.set("access", { authorityId: grant.id, actorKind: "device", grant });
      if (relay) {
        const metered = !isDirectPeerRequest(c.req.raw) && host.remoteAccess.isFreeRelayTier();
        c.header("x-ramulus-relay-metered", metered ? "1" : "0");
      }
      c.header("cache-control", "no-store");
      if (
        c.req.path === Routes.pairCodes ||
        c.req.path === Routes.pair ||
        c.req.path === Routes.powerResume ||
        c.req.path === Routes.powerSuspend
      ) {
        return fail(c, 403, "forbidden", "Device grant does not include Host configuration");
      }
      if (
        (c.req.path === Routes.executorsRefresh || /^\/api\/executors\/[^/]+\/refresh$/.test(c.req.path)) &&
        !grant.capabilities.includes("read") &&
        !grant.capabilities.includes("operate")
      ) {
        return fail(c, 403, "forbidden", "Device grant does not include refreshing executor status");
      }
      return next();
    }
    if (relay) {
      if (host.externalAuth) {
        const ext = await tryExternalAuth(c);
        if (ext.status === "matched") {
          c.set("access", ext.access);
          c.header("cache-control", "no-store");
          if (ext.access.externalPrincipal?.readOnly && c.req.method !== "GET" && c.req.method !== "HEAD") {
            return auditDeny(c, 403, "read_only_enforced", "External principal is read-only");
          }
          return next();
        }
        if (ext.status === "denied") {
          return auditDeny(c, 401, "unauthorized", "External authentication rejected");
        }
      }
      return auditDeny(c, 401, "device_unauthorized", "Relay connections require a device grant");
    }
    if (c.req.method === "POST" && c.req.path === Routes.pair) {
      if (!strictSameOrigin(c)) return auditDeny(c, 403, "forbidden", "Cross-site request rejected");
      return next();
    }
    if (c.req.path === Routes.pairCodes) {
      const elevated = stepUpBrowserAccess(c);
      if (elevated) {
        c.set("access", elevated);
        return next();
      }
      return auditDeny(
        c,
        403,
        "forbidden",
        "Only the local Host operator or an elevated admin session can create pairing codes",
      );
    }
    const verified = verifyBrowser(c);
    if (!verified) {
      if (host.externalAuth) {
        const ext = await tryExternalAuth(c);
        if (ext.status === "matched") {
          c.set("access", ext.access);
          c.header("cache-control", "no-store");
          if (ext.access.externalPrincipal?.readOnly && c.req.method !== "GET" && c.req.method !== "HEAD") {
            return auditDeny(c, 403, "read_only_enforced", "External principal is read-only");
          }
          return next();
        }
        if (ext.status === "denied") {
          return auditDeny(c, 401, "unauthorized", "External authentication rejected");
        }
      }
      return auditDeny(c, 401, "unauthorized", "This browser is not paired with the Host");
    }
    if (!strictSameOrigin(c)) return fail(c, 403, "forbidden", "Cross-site request rejected");
    if (
      (c.req.method === "POST" || c.req.method === "PUT" || c.req.method === "PATCH") &&
      !isJson(c) &&
      !(
        c.req.method === "POST" &&
        ((isStudioUpload(c.req.path) && c.req.header("content-type") === "application/octet-stream") ||
          ((isAttachmentUploadPath(c.req.path) || isVoiceTranscribePath(c.req.path)) && isMultipart(c)) ||
          (isCompanionAvatarUploadPath(c.req.path) && (isMultipart(c) || isBinaryAvatarUpload(c))))
      )
    ) {
      return fail(c, 400, "bad_request", "Request must be JSON");
    }
    c.set("access", useBrowser(c, verified));
    return next();
  });

  app.use("/api/*", async (c, next) => {
    if (c.get("access") && c.req.path !== "/api/health") host.eventLoopMonitor.noteActivity();
    return next();
  });

  app.get(HostAccessRoutes.proof, async (c) => {
    const nonce = AccessSecret.safeParse(c.req.query("nonce"));
    if (!nonce.success) return fail(c, 400, "bad_request", "Invalid identity challenge");
    c.header("cache-control", "no-store");
    const proof = host.identity.prove(nonce.data);
    const authorization = c.req.header("authorization");
    let payload: object = proof;
    if (authorization !== undefined) {
      const headerHost = c.req.header("x-ramulus-host");
      const headerEpoch = c.req.header("x-ramulus-epoch");
      const identityHeaderOk =
        (headerHost === undefined || headerHost === host.hostId) &&
        (headerEpoch === undefined || headerEpoch === host.identity.identity.dataEpoch);
      const grant =
        authorization.startsWith("Ramulus-Device ") && identityHeaderOk
          ? host.devices.check(authorization, relay)
          : null;
      const sessionOk = Boolean(grant);
      const shareRoutes = c.req.query("routes") === "1";
      const origin =
        shareRoutes && grant?.paths.includes("tailscale") ? host.devices.tailscaleHttpsOrigin() : undefined;
      let origins: string[] | null | undefined;
      if (shareRoutes && grant?.paths.includes("lan")) {
        const addresses = host.devices.lanOrigins();
        if (addresses.length) origins = addresses;
        else {
          // A network change can temporarily leave an enabled listener without an IP.
          const config = host.remoteAccess.getConfig();
          if (!config.lanEnabled && !config.lanOrigin) origins = null;
        }
      }
      const natAllowed = Boolean(
        relay && sessionOk && c.env?.relayPeer && !host.remoteAccess.natTraversalSignal.aborted,
      );
      payload = {
        ...proof,
        sessionOk,
        ...(grant &&
          origins !== undefined && {
            lan: {
              origins,
              signature: host.identity.signRaw(lanRoutesPayload(proof, nonce.data, grant.id, origins)),
            },
          }),
        ...(grant &&
          origin !== undefined && {
            tailscale: {
              origin,
              signature: host.identity.signRaw(tailscaleRoutePayload(proof, nonce.data, grant.id, origin)),
            },
          }),
        ...(relay && sessionOk && c.env?.relayPeer
          ? {
              natTraversal: !host.remoteAccess.natTraversalSignal.aborted,
              ...(natAllowed ? { directCapabilities: { dtlsBound: true, trickleIce: true, dtls13: true } } : {}),
            }
          : {}),
        ...(sessionOk
          ? {
              relayCapabilities: {
                muxPing: true,
                ...(natAllowed && !host.remoteAccess.isFreeRelayTier() ? { unmeteredReprDigest: true } : {}),
                eventsSnapshot: true,
                terminalDuplex: true,
                ...(c.env?.relayPeer?.noiseIk ?? {}),
                ...(natAllowed && c.env?.relayPeer?.issuePeerRelay && c.env.relayPeer.peerRelayUdpEndpoint
                  ? {
                      peerRelayUdpEndpoint: c.env.relayPeer.peerRelayUdpEndpoint,
                      peerRelayUdpRtc: true,
                      ...(c.env.relayPeer.answerPeerIce ? { peerRelayIce: true } : {}),
                    }
                  : {}),
              },
            }
          : {}),
      };
      const first = c.req.header(RELAY_INITIAL_READ) ?? (!relay ? c.req.query("initialRead") : undefined);
      if (
        (!relay || Boolean(c.env?.relayPeer)) &&
        sessionOk &&
        headerHost === host.hostId &&
        headerEpoch === host.identity.identity.dataEpoch &&
        (first === Routes.snapshot || first === Routes.events)
      ) {
        // Combine identity proof with the initial snapshot or event stream on both Relay (bound peer) and Direct routes.
        // Run the ordinary handler with its own grant checks, scoping, ETag and cursor rules.
        const target = new URL(c.req.url);
        target.pathname = first;
        target.searchParams.delete("nonce");
        target.searchParams.delete("initialRead");
        target.searchParams.delete("routes");
        const headers = new Headers(c.req.raw.headers);
        headers.delete(RELAY_INITIAL_READ);
        const read = new Request(target, { headers, signal: c.req.raw.signal });
        const response = await app.fetch(read, c.env);
        response.headers.set(RELAY_INITIAL_PROOF, Buffer.from(JSON.stringify(payload)).toString("base64url"));
        return response;
      }
    }
    const body = JSON.stringify(payload);
    return c.body(body, 200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
    });
  });
  app.post(HostAccessRoutes.invitations, limitBody(32 * 1024), async (c) => {
    const input = InviteRequest.safeParse(await c.req.json().catch(() => null));
    if (
      !input.success ||
      (input.data.scope === "selected_workspaces" &&
        (!input.data.workspaceIds.length || !input.data.workspaceIds.every((id) => repo.workspace(id))))
    ) {
      return fail(c, 400, "invalid_invite", "Invalid invitation authorization scope");
    }
    if (input.data.scope !== "full" && input.data.capabilities.includes("admin")) {
      return fail(c, 400, "invalid_invite", "Host administration requires full access scope");
    }
    const dispatch = input.data.agentDispatchWorkspaceIds ?? [];
    if (
      dispatch.length &&
      (!input.data.capabilities.includes("dispatch") ||
        dispatch.some(
          (id) =>
            !repo.workspace(id) ||
            (input.data.scope === "selected_workspaces" && !input.data.workspaceIds.includes(id)),
        ))
    ) {
      return fail(c, 400, "invalid_invite", "Agent dispatch requires dispatch capability and valid workspace access");
    }
    const issued = host.devices.issueDetailed({
      ...input.data,
      workspaceIds: input.data.scope === "selected_workspaces" ? input.data.workspaceIds : [],
    });
    if (issued.ok) return c.json(issued.invitation);
    if (issued.reason === "too_many_invitations") {
      return fail(c, 503, "too_many_invitations", "Too many unused invitations are currently active");
    }
    return fail(
      c,
      503,
      "no_reachable_routes",
      "No reachable remote routes configured (enable LAN, Tailscale HTTPS, or Relay first)",
    );
  });
  app.post(HostAccessRoutes.claim, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = ClaimInviteByShortCode.safeParse(await c.req.json().catch(() => null));
    c.header("cache-control", "no-store");
    if (!parsed.success) {
      return fail(c, 400, "invalid_short_code", "Enter an 8-character pairing code (e.g. ABCD-1234)");
    }
    const claimed = host.devices.claimByShortCode(parsed.data.shortCode, remoteClientKey(c), relay);
    if (!claimed.ok) {
      if (claimed.reason === "rate_limited") {
        return fail(
          c,
          429,
          "rate_limited",
          "Too many invalid pairing code attempts. Wait a few minutes or generate a new invitation.",
        );
      }
      return fail(c, 401, "invite_invalid", "Pairing code is invalid, expired, or already used");
    }
    return c.json(claimed.invitation);
  });
  app.post(HostAccessRoutes.preview, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const code = InviteCode.safeParse(await c.req.json().catch(() => null));
    const preview = code.success && host.devices.inspect(code.data, relay);
    c.header("cache-control", "no-store");
    if (!preview) return fail(c, 401, "invite_invalid", "Invitation is invalid or expired");
    const workspaces = [...new Set([...preview.workspaceIds, ...(preview.agentDispatchWorkspaceIds ?? [])])].flatMap(
      (id) => {
        const workspace = repo.workspace(id);
        return workspace ? [{ id, name: workspace.name }] : [];
      },
    );
    return c.json({ ...preview, workspaces });
  });
  app.post(HostAccessRoutes.redeem, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = RedeemInvite.safeParse(await c.req.json().catch(() => null));
    const grant = input.success && host.devices.redeem(input.data, relay);
    c.header("cache-control", "no-store");
    return grant ? c.json(grant) : fail(c, 401, "invite_invalid", "Unable to verify device registration");
  });
  app.post(HostAccessRoutes.cloudClaim, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = CloudClaimRequest.safeParse(await c.req.json().catch(() => null));
    c.header("cache-control", "no-store");
    if (!input.success) {
      return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid cloud claim payload"));
    }
    const verified = await host.cloudAccount.verifyOwnerAccessToken(input.data.accessToken);
    if (!verified.ok) {
      return fail(c, verified.status, verified.code, verified.message);
    }
    const grant = host.devices.issueForVerifiedCloudOwner(input.data, relay);
    if (!grant) {
      return fail(c, 401, "cloud_claim_invalid", "Unable to verify device proof or Relay access for cloud claim");
    }
    return c.json(grant);
  });
  app.on(["GET", "POST"], HOST_MAINTENANCE_PATH, limitBody(2048), async (c) => {
    const access = c.get("access");
    if (
      !access ||
      c.req.path !== HOST_MAINTENANCE_PATH ||
      agentSocket ||
      !["local-operator", "browser", "device"].includes(access.actorKind)
    )
      return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
    if (!options.maintenance) return fail(c, 501, "maintenance_unsupported", "Host maintenance is unavailable");
    const read = c.req.method === "GET";
    const parsed = HostMaintenanceCommand.safeParse(
      read ? { type: "status", ...c.req.query() } : isJson(c) ? await c.req.json().catch(() => null) : null,
    );
    if (!parsed.success || read !== (parsed.data.type === "status"))
      return fail(c, 400, "bad_request", "Invalid maintenance request");
    const session = c.get("browserSessionId");
    const loopback = !relay && isLoopback(c);
    const epoch = host.identity.identity.dataEpoch;
    const revision = access.actorKind === "device" ? host.devices.maintenanceRevision(access.authorityId) : "";
    const authorized = () => {
      if (epoch !== host.identity.identity.dataEpoch) return false;
      if (access.actorKind === "device") {
        const live = host.devices.liveGrant(access.authorityId);
        return (
          !!live &&
          canMaintainHost(live) &&
          host.devices.maintenanceRevision(live.id) === revision &&
          (!relay || live.paths.includes("relay"))
        );
      }
      if (access.actorKind === "browser") {
        return !!session && auth.verifySession(session).ok && (loopback || auth.isStepUpElevated(session).elevated);
      }
      return access.actorKind === "local-operator" && loopback;
    };
    if (!authorized()) return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
    const actor = createHash("sha256")
      .update(JSON.stringify([host.hostId, epoch, access.actorKind, access.authorityId, revision]))
      .digest("hex");
    const result = await options.maintenance(parsed.data, actor, authorized);
    if ("error" in result) {
      if (result.error === "denied")
        return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
      if (result.error === "changed") return fail(c, 409, "maintenance_changed", "Review the current Host again");
      if (result.error === "check_failed")
        return fail(c, 502, "maintenance_check_failed", "Cannot verify the release feed");
      if (result.error === "preflight_timeout" || result.error === "database_check" || result.error === "storage_full")
        return fail(c, 503, `maintenance_${result.error}`, "The installed Host did not pass the preflight check");
      if (result.error === "unsupported") return fail(c, 501, "maintenance_unsupported", "Manage this Host locally");
      return fail(c, 503, "maintenance_unavailable", "Supervisor unavailable");
    }
    if (!authorized()) return fail(c, 403, "maintenance_forbidden", "Host maintenance permission required");
    const status = HostMaintenanceStatus.safeParse(result.status);
    return status.success ? c.json(status.data) : fail(c, 503, "maintenance_unavailable", "Supervisor unavailable");
  });

  const managementEnabled = process.env.RAMULUS_DEVICE_MANAGEMENT !== "0";
  const localManager = (c: Context<HostEnv>) =>
    managementEnabled &&
    !relay &&
    isLoopback(c) &&
    !c.get("access")?.externalPrincipal &&
    ["local-operator", "browser"].includes(c.get("access")?.actorKind ?? "");
  const managementError = (c: Context, error: unknown) => {
    if (error instanceof ManagementError) {
      if (error.status === 429) c.header("Retry-After", "60");
      return fail(c, error.status, error.code, "Device management request rejected");
    }
    return fail(c, 409, "management_unavailable", "Review the requested task on this Host");
  };
  app.post(HostAccessRoutes.management, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const access = c.get("access");
    if (!managementEnabled || access?.actorKind !== "device" || access.externalPrincipal || !access.grant)
      return fail(c, 403, "management_forbidden", "Paired device required");
    const parsed = ManagementRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid management request");
    try {
      const result = await deviceManagement(host).execute(access.grant.id, parsed.data, c.req.raw.signal);
      if (parsed.data.request.kind === "disable") invalidateSnapshotCache();
      return c.json(ManagementResult.parse(result));
    } catch (error) {
      return managementError(c, error);
    }
  });
  app.post(`${HostAccessRoutes.devices}/:id/management`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (!localManager(c)) return fail(c, 403, "management_forbidden", "Local device review required");
    const parsed = ManagementReview.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid management review");
    try {
      return c.json(ManagementResult.parse(deviceManagement(host).review(c.req.param("id"), parsed.data)));
    } catch (error) {
      return managementError(c, error);
    }
  });

  app.get(HostAccessRoutes.devices, (c) => {
    const available = Boolean(host.devices.tailscaleHttpsOrigin());
    return c.json(
      host.devices.list().map((grant) => ({
        ...grant,
        hostMaintenance: grant.hostMaintenance ?? false,
        management: localManager(c) ? (grant.management ?? null) : undefined,
        ...(available && !grant.paths.includes("tailscale") && { canAddTailscale: true }),
      })),
    );
  });
  app.get(HostAccessRoutes.sessionGrant, (c) => {
    const grant = grantOf(c);
    c.header("cache-control", "no-store");
    return grant
      ? c.json({
          ...grant,
          management: managementEnabled
            ? grant.management &&
              grant.management.dataEpoch === host.identity.identity.dataEpoch &&
              grant.management.hostId === host.hostId &&
              grant.management.expiresAt > Date.now()
              ? grant.management
              : null
            : undefined,
        })
      : fail(c, 403, "device_required", "This operation requires a device grant");
  });
  app.get(HostAccessRoutes.session, (c) =>
    grantOf(c) ? c.body(null, 204) : fail(c, 403, "device_required", "This operation requires a device grant"),
  );
  app.post(HostAccessRoutes.directOffer, limitBody(48 * 1024), async (c) => {
    const peer = relay && c.env?.relayPeer;
    const grant = grantOf(c);
    if (!peer || !grant || host.remoteAccess.natTraversalSignal.aborted) {
      return fail(c, 403, "forbidden", "Direct connection unavailable");
    }
    const offer = DirectOffer.safeParse(await c.req.json().catch(() => null));
    if (!offer.success) return fail(c, 400, "bad_request", "Invalid direct connection offer");
    const live = host.devices.check(c.req.header("authorization") ?? "", true);
    if (live?.id !== grant.id) return fail(c, 401, "device_unauthorized", "Device authorization changed");
    if (offer.data.grantId !== grant.id || offer.data.instanceId !== host.identity.identity.instanceId) {
      return fail(c, 409, "session_changed", "Host session changed");
    }
    return peer.answer(live, peer.key, offer.data, c.req.raw.signal);
  });
  app.post(HostAccessRoutes.directIce, limitBody(24 * 1024), async (c) => {
    const peer = relay && c.env?.relayPeer;
    const grant = grantOf(c);
    if (!peer || !grant || host.remoteAccess.natTraversalSignal.aborted) {
      return fail(c, 403, "forbidden", "Direct connection unavailable");
    }
    const batch = DirectIceBatch.safeParse(await c.req.json().catch(() => null));
    if (!batch.success) return fail(c, 400, "bad_request", "Invalid direct ICE batch");
    const live = host.devices.check(c.req.header("authorization") ?? "", true);
    if (live?.id !== grant.id) return fail(c, 401, "device_unauthorized", "Device authorization changed");
    if (batch.data.grantId !== grant.id || batch.data.instanceId !== host.identity.identity.instanceId) {
      return fail(c, 409, "session_changed", "Host session changed");
    }
    return peer.addIceCandidates(live, peer.key, batch.data);
  });
  app.post(HostAccessRoutes.peerRelay, limitBody(48 * 1024), async (c) => {
    const peer = relay && c.env?.relayPeer;
    const grant = grantOf(c);
    if (
      !peer ||
      !grant ||
      !peer.issuePeerRelay ||
      !peer.peerRelayUdpEndpoint ||
      host.remoteAccess.natTraversalSignal.aborted
    ) {
      return fail(c, 403, "forbidden", "Peer Relay is unavailable on this Host session");
    }
    const input = z
      .object({
        endpoint: z.literal(peer.peerRelayUdpEndpoint),
        transport: z.enum(["udp", "webrtc"]),
        offer: DirectOffer.optional(),
        renew: AccessSecret.optional(),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid Peer Relay descriptor request");
    const live = host.devices.check(c.req.header("authorization") ?? "", true);
    if (live?.id !== grant.id) return fail(c, 401, "device_unauthorized", "Device authorization changed");
    const { offer, renew } = input.data;
    if (offer && renew) return fail(c, 400, "bad_request", "Invalid Peer Relay renewal");
    if (offer && (offer.grantId !== live.id || offer.instanceId !== host.identity.identity.instanceId)) {
      return fail(c, 409, "session_changed", "Host session changed");
    }
    if (input.data.transport === "webrtc") {
      if (!peer.answerPeerIce || !offer || offer.mode !== "noise" || offer.trickle || offer.clientBinding)
        return fail(c, 403, "forbidden", "Peer ICE unavailable");
      return peer.answerPeerIce(live, offer, c.req.raw.signal);
    }
    return peer.issuePeerRelay(live, c.req.raw.signal, offer, renew);
  });
  app.post(HostAccessRoutes.rotate, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const grant = grantOf(c);
    const authorization = c.req.header("authorization");
    if (!grant || !authorization) return fail(c, 403, "device_required", "This operation requires a device grant");
    const input = RotateDeviceToken.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid device credential format");
    const rotated = host.devices.rotateWithGrant(grant.id, authorization, input.data.token);
    if (!rotated) return fail(c, 409, "device_token_changed", "Device credential changed or could not be rotated");
    if (grant.management) deviceManagement(host).credentialRotated(grant.id);
    c.header("x-ramulus-grant-expires-at", String(rotated.expiresAt));
    return c.body(null, 204);
  });
  app.put(`${HostAccessRoutes.devices}/:id`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = UpdateDeviceGrant.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid device authorization");
    const id = c.req.param("id");
    const grant = host.devices.liveGrant(id);
    if (!grant) return fail(c, 404, "not_found", "Device authorization is no longer active");
    if (parsed.data.addTailscale && !host.devices.tailscaleHttpsOrigin()) {
      return fail(c, 409, "tailscale_unavailable", "Tailscale HTTPS is no longer configured");
    }
    const capabilities = parsed.data.capabilities;
    if (grant.scope !== "full" && capabilities.includes("admin")) {
      return fail(c, 400, "bad_request", "Host administration requires full access scope");
    }
    if (parsed.data.management) {
      if (!localManager(c)) return fail(c, 403, "management_forbidden", "Local device review required");
      if (parsed.data.management.expectedRevision !== (grant.management?.revision ?? null))
        return fail(c, 409, "preview_changed", "Review the current grant");
      if (parsed.data.management.domains.length && !mayTrustDevice(grant.scope, capabilities))
        return fail(c, 400, "invalid", "Full scope, admin and operate required");
    }
    if (parsed.data.hostMaintenance && (grant.scope !== "full" || !capabilities.includes("admin"))) {
      return fail(c, 400, "bad_request", "Host maintenance requires full Host administration");
    }
    const dispatch =
      parsed.data.agentDispatchWorkspaceIds ??
      (capabilities.includes("dispatch") ? (grant.agentDispatchWorkspaceIds ?? []) : []);
    if (
      dispatch.length &&
      (!capabilities.includes("dispatch") ||
        dispatch.some(
          (workspaceId) =>
            !repo.workspace(workspaceId) ||
            (grant.scope === "selected_workspaces" && !grant.workspaceIds.includes(workspaceId)),
        ))
    ) {
      return fail(c, 400, "bad_request", "Agent dispatch requires dispatch capability and valid workspace access");
    }
    const updated = host.devices.updateGrant(id, { ...parsed.data, agentDispatchWorkspaceIds: dispatch });
    if (updated) {
      invalidateSnapshotCache();
      if (updated.management?.revision !== grant.management?.revision) deviceManagement(host).changed(updated, grant);
    }
    return updated ? c.json(updated) : fail(c, 404, "not_found", "Device authorization is no longer active");
  });
  app.delete(`${HostAccessRoutes.devices}/:id`, (c) => {
    const id = c.req.param("id");
    const previous = host.devices.liveGrant(id);
    if (!host.devices.revoke(id)) return fail(c, 404, "not_found", "Device not found");
    deviceManagement(host).changed(null, previous);
    host.push.removeTokensForGrant(id);
    mediaStream.revokeGrant(id);
    return c.json({ ok: true });
  });

  const readHostConnections = (): HostConnections => {
    const saved = host.vault.readInternalSecret("host-connections", "state");
    if (!saved) return { revision: 0, hosts: [], reviews: [] };
    const normalized = normalizePersistedHostConnections(JSON.parse(saved));
    const parsed = HostConnections.parse(normalized.value);
    if (normalized.migrated) {
      host.vault.setInternalSecret("host-connections", "state", JSON.stringify(parsed));
    }
    return parsed;
  };

  app.get(HostAccessRoutes.connections, (c) => {
    if (c.get("access")?.actorKind !== "local-operator") {
      return fail(c, 403, "operator_required", "Paired connections require the local Host operator");
    }
    return c.json(readHostConnections());
  });
  app.put(HostAccessRoutes.connections, limitBody(384 * 1024), async (c) => {
    if (c.get("access")?.actorKind !== "local-operator") {
      return fail(c, 403, "operator_required", "Paired connections require the local Host operator");
    }
    const parsed = HostConnections.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid paired Host connections");
    const candidate = parsed.data;
    const ids = new Set(candidate.hosts.map(({ binding }) => binding.hostId));
    const reviewIds = new Set(candidate.reviews.map(({ invitation }) => invitation.id));
    if (ids.has(host.hostId) || ids.size !== candidate.hosts.length || reviewIds.size !== candidate.reviews.length) {
      return fail(c, 400, "bad_request", "Invalid Host identity or target selection");
    }
    const current = readHostConnections();
    if (candidate.revision !== current.revision) {
      return fail(c, 409, "host_connections_changed", "Paired Host connections changed. Refresh the original update.");
    }
    const saved = { ...candidate, revision: current.revision + 1 };
    host.vault.setInternalSecret("host-connections", "state", JSON.stringify(saved));
    host.peers.syncPairedConnections(saved.hosts);
    return c.json(saved);
  });

  // ── optional Ramulus Cloud Account binding, Layer 1 Host Directory & Device Code flow ──
  app.get(CloudAccountRoutes.status, (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot access Ramulus Account settings");
    }
    c.header("cache-control", "no-store");
    return c.json(host.cloudAccount.getStatus());
  });
  app.get(CloudAccountRoutes.providers, async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot access Ramulus Account settings");
    }
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.getProviders());
  });
  app.post(CloudAccountRoutes.bind, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = CloudBindRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid cloud account bind request"));
    }
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.bind(parsed.data));
  });
  app.post(CloudAccountRoutes.unbind, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CloudUnbindRequest.safeParse(raw ?? {});
    if (!parsed.success) {
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid cloud account unbind request"));
    }
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.unbind(parsed.data));
  });
  app.post(CloudAccountRoutes.localAccess, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const access = c.get("access");
    if (
      relay ||
      !isLoopback(c) ||
      access?.actorKind !== "local-operator" ||
      access.externalPrincipal ||
      !auth.checkOperator(c.req.header("authorization"))
    ) {
      return fail(c, 403, "operator_required", "Requires the local Host operator");
    }
    const input = CloudLocalSessionRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid local session request");
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.localAccess(input.data));
  });
  app.post(CloudAccountRoutes.refresh, limitBody(CONTROL_BODY_BYTES), async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.refresh());
  });
  app.get(CloudAccountRoutes.hosts, async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot list account Hosts");
    }
    c.header("cache-control", "no-store");
    return c.json({ hosts: await host.cloudAccount.listHosts() });
  });
  app.post(CloudAccountRoutes.mesh, limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot modify Cloud Peer Mesh settings");
    }
    const body = (await c.req.json().catch(() => null)) as { meshOptIn?: unknown } | null;
    if (!body || typeof body.meshOptIn !== "boolean") {
      return fail(c, 400, "bad_request", "Pass { meshOptIn: boolean }");
    }
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.setMeshOptIn(body.meshOptIn));
  });
  app.post(CloudAccountRoutes.meshSync, limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot sync Cloud Peer Mesh nodes");
    }
    const accessToken = await host.cloudAccount.getFreshAccessToken();
    const directoryHosts = await host.cloudAccount.listHosts();
    const eligible = directoryHosts.filter(
      (entry) => entry.hostId !== host.hostId && entry.meshOptIn === true && entry.routes.length > 0,
    );
    const added: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ hostId: string; name: string; error: string }> = [];
    const queue = [...eligible];
    const workerCount = Math.min(3, queue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (queue.length > 0) {
          const entry = queue.shift();
          if (!entry) break;
          if (host.peers.hasPeer(entry.hostId)) {
            skipped.push(entry.hostId);
            continue;
          }
          try {
            await host.peers.addCloudMeshPeer({ entry, accessToken });
            added.push(entry.hostId);
          } catch (err) {
            failed.push({
              hostId: entry.hostId,
              name: entry.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }),
    );
    c.header("cache-control", "no-store");
    return c.json({ added, skipped, failed, totalEligible: eligible.length });
  });
  app.post(CloudAccountRoutes.deviceStart, limitBody(CONTROL_BODY_BYTES), async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.startDeviceAuth());
  });
  app.post(CloudAccountRoutes.devicePoll, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = CloudDevicePollRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid device poll request"));
    }
    c.header("cache-control", "no-store");
    return c.json(await host.cloudAccount.pollDeviceAuth(parsed.data.deviceCode));
  });

  // ── remote access config, push tokens, step-up elevation & cross-device continuity ──
  app.get(ConnectivityRoutes.remoteAccess, async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot access remote access settings");
    }
    c.header("cache-control", "no-store");
    const fresh = c.req.query("fresh") === "1" || c.req.query("fresh") === "true";
    return c.json(await host.remoteAccess.getStatus(fresh ? { fresh: true } : undefined));
  });
  app.put(ConnectivityRoutes.remoteAccess, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = RemoteAccessConfigUpdate.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid remote access configuration"));
    c.header("cache-control", "no-store");
    return c.json(await host.remoteAccess.update(parsed.data));
  });
  app.post(ConnectivityRoutes.relayProvision, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = RelayProvisionInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid Relay provisioning request"));
    c.header("cache-control", "no-store");
    return c.json(await host.remoteAccess.provisionRelay(parsed.data));
  });
  app.post(ConnectivityRoutes.tailscaleServe, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = TailscaleServeEnableInput.safeParse(raw ?? {});
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid Tailscale Serve configuration"));
    c.header("cache-control", "no-store");
    return c.json(await host.remoteAccess.enableTailscaleServe(parsed.data));
  });

  app.post(ConnectivityRoutes.pushToken, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const access = c.get("access");
    if (access?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot register push credentials");
    }
    const parsed = PushTokenRegistration.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid push credential parameters"));
    const ownerId = access?.grant?.id ?? access?.authorityId ?? "local-operator";
    const stored = host.push.registerToken(ownerId, parsed.data);
    c.header("cache-control", "no-store");
    return c.json({
      ok: true,
      platform: stored.platform,
      deviceLabel: stored.deviceLabel,
      mutedEvents: stored.mutedEvents,
      mutedKinds: stored.mutedKinds,
      locale: stored.locale,
      dndUntil: stored.dndUntil,
      quietHours: stored.quietHours,
      updatedAt: stored.updatedAt,
    });
  });
  app.delete(ConnectivityRoutes.pushToken, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const access = c.get("access");
    if (access?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot unregister push credentials");
    }
    let token = c.req.query("token")?.trim() ?? "";
    if (!token) {
      const body = z
        .object({ token: z.string().trim().min(1).max(512) })
        .safeParse(await c.req.json().catch(() => null));
      if (body.success) token = body.data.token;
    }
    if (!token) return fail(c, 400, "bad_request", "Provide the push token to unregister");
    const ownerId = access?.grant?.id ?? access?.authorityId ?? "local-operator";
    const removed = host.push.unregisterToken(ownerId, token);
    c.header("cache-control", "no-store");
    return c.json({ ok: true, removed });
  });

  app.get(ConnectivityRoutes.stepUpStatus, (c) => {
    const access = c.get("access");
    if (access?.actorKind === "agent" || access?.actorKind === "device") {
      return fail(c, 403, "forbidden", "Only browser sessions or the local operator can query elevation status");
    }
    c.header("cache-control", "no-store");
    if (access?.actorKind === "local-operator") {
      return c.json({ elevated: true, expiresAt: null, loopback: isLoopback(c) });
    }
    const cookie = currentBrowserId(c);
    const loopback = isLoopback(c);
    if (loopback && cookie && auth.checkSession(cookie)) {
      return c.json({ elevated: true, expiresAt: null, loopback: true });
    }
    const state = auth.isStepUpElevated(cookie);
    return c.json({ elevated: state.elevated, expiresAt: state.expiresAt, loopback });
  });
  app.post(ConnectivityRoutes.stepUpStart, limitBody(CONTROL_BODY_BYTES), (c) => {
    const access = c.get("access");
    if (relay || access?.actorKind === "agent" || access?.actorKind === "device") {
      return fail(c, 403, "forbidden", "This session does not support Web step-up authentication");
    }
    if (!strictSameOrigin(c)) return fail(c, 403, "forbidden", "Cross-site request rejected");
    const cookie = currentBrowserId(c);
    if (!cookie) return fail(c, 400, "bad_request", "A paired browser session is required");
    const includeCode = isLoopback(c) || access?.actorKind === "local-operator";
    const started = auth.startStepUp(cookie, { includeCode });
    c.header("cache-control", "no-store");
    if (!started.ok) {
      return started.reason === "rate_limited"
        ? fail(c, 429, "step_up_rate_limited", "Too many verification code requests; retry shortly")
        : fail(c, 401, "unauthorized", "Browser session is invalid or expired");
    }
    if (!includeCode) {
      // Surface the single-use step-up code on the Host terminal (and via local-operator-only /pending endpoint).
      // Never publish it to NotificationService because notifications sync to remote browsers.
      console.info(
        `[auth] Web step-up verification code: ${started.code} (expires ${new Date(started.result.expiresAt).toISOString()})`,
      );
    }
    return c.json(started.result);
  });
  app.get(ConnectivityRoutes.stepUpPending, (c) => {
    // Strictly local-operator only: never readable by remote/elevated browsers, devices, or agents.
    if (relay || c.get("access")?.actorKind !== "local-operator") {
      return fail(c, 403, "operator_required", "Only the local Host operator can inspect pending step-up codes");
    }
    c.header("cache-control", "no-store");
    return c.json(auth.listPendingStepUpChallenges());
  });
  app.post(ConnectivityRoutes.browserLogout, limitBody(CONTROL_BODY_BYTES), (c) => {
    if (!strictSameOrigin(c)) return fail(c, 403, "forbidden", "Cross-site request rejected");
    const cookie = currentBrowserId(c);
    const revoked = auth.logoutSession(cookie);
    if (revoked && c.get("browserSessionId")) retireOldBrowserCookie(c);
    writeBrowserCookie(c, auth.sessionCookieName, "", 0);
    c.header("cache-control", "no-store");
    return c.json({ ok: true, revoked });
  });
  app.get(ConnectivityRoutes.browserSessions, (c) => {
    const cookie = currentBrowserId(c);
    c.header("cache-control", "no-store");
    return c.json(auth.listBrowserSessions(cookie));
  });
  app.delete(`${ConnectivityRoutes.browserSessions}/:id`, (c) => {
    const id = c.req.param("id");
    const cookie = currentBrowserId(c);
    const isSelf = !!cookie && createHash("sha256").update(cookie).digest("hex").slice(0, 16) === id.toLowerCase();
    const ok = auth.revokeBrowserSession(id);
    if (!ok) return fail(c, 404, "not_found", "Browser session not found");
    if (isSelf) {
      if (c.get("browserSessionId")) retireOldBrowserCookie(c);
      writeBrowserCookie(c, auth.sessionCookieName, "", 0);
    }
    c.header("cache-control", "no-store");
    return c.json({ ok: true });
  });
  app.post(ConnectivityRoutes.stepUpVerify, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const access = c.get("access");
    if (relay || access?.actorKind === "agent" || access?.actorKind === "device") {
      return fail(c, 403, "forbidden", "This session does not support Web step-up authentication");
    }
    if (!strictSameOrigin(c)) return fail(c, 403, "forbidden", "Cross-site request rejected");
    const cookie = currentBrowserId(c);
    if (!cookie) return fail(c, 401, "unauthorized", "Browser session is invalid or expired");
    const parsed = StepUpVerifyInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid verification code format"));
    const verified = auth.verifyStepUp(cookie, parsed.data.code);
    c.header("cache-control", "no-store");
    if (!verified.ok) {
      if (verified.reason === "too_many_attempts") {
        return fail(c, 429, "too_many_attempts", "Too many attempts; request a new verification code");
      }
      return fail(c, 401, verified.reason ?? "invalid_code", "Verification code is invalid or expired");
    }
    return c.json({ elevated: true, expiresAt: verified.expiresAt, loopback: isLoopback(c) });
  });

  app.get("/api/continuity/read-anchor/:agentId", (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot access reading anchors");
    }
    const agentId = c.req.param("agentId");
    const agent = repo.agent(agentId);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    c.header("cache-control", "no-store");
    return c.json(host.continuity.getReadAnchor(agentId));
  });
  app.put("/api/continuity/read-anchor/:agentId", limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot write reading anchors");
    }
    const agentId = c.req.param("agentId");
    const agent = repo.agent(agentId);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    const parsed = z.object({ lastReadTurnId: Id.nullable() }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid reading anchor format"));
    if (parsed.data.lastReadTurnId !== null) {
      const turn = repo.turn(parsed.data.lastReadTurnId);
      if (turn && turn.agentId !== agentId) {
        return fail(c, 400, "bad_request", "Reading anchor turn does not belong to this Agent");
      }
    }
    c.header("cache-control", "no-store");
    return c.json(host.continuity.saveReadAnchor(agentId, parsed.data.lastReadTurnId));
  });
  app.get(ConnectivityRoutes.recentTabs, (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot access recent tabs");
    }
    const grant = grantOf(c);
    return jsonWithEtag(
      c,
      host.continuity.listRecentTabs(grant ? (wsId) => visibleWorkspace(host, grant, wsId) : undefined),
    );
  });
  app.put(ConnectivityRoutes.recentTabs, limitBody(64 * 1024), async (c) => {
    if (c.get("access")?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot update recent tabs");
    }
    const parsed = z
      .union([z.array(RecentTabEntry).max(64), z.object({ tabs: z.array(RecentTabEntry).max(64) })])
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid recent tabs format"));
    const tabs = Array.isArray(parsed.data) ? parsed.data : parsed.data.tabs;
    const grant = grantOf(c);
    if (grant && tabs.some((tab) => tab.workspaceId !== null && !visibleWorkspace(host, grant, tab.workspaceId))) {
      return fail(c, 403, "forbidden", "Tabs include a workspace outside device grant scope");
    }
    c.header("cache-control", "no-store");
    return c.json(
      host.continuity.saveRecentTabs(tabs, grant ? (wsId) => visibleWorkspace(host, grant, wsId) : undefined),
    );
  });
  app.get("/api/receipts/:id", (c) => {
    const id = c.req.param("id");
    const binding = repo.receiptBinding(id);
    const authorityId = c.get("access")?.authorityId;
    const receipt =
      binding && (binding.authorityId === authorityId || authorityId === "local-operator") && repo.receipt(id);
    c.header("cache-control", "no-store");
    return receipt ? c.json(receipt) : fail(c, 404, "receipt_not_found", "Original command receipt not found");
  });

  app.post(Routes.pair, limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const body = z
      .object({ code: z.string().regex(/^[A-Za-z0-9_-]{16}$/) })
      .safeParse(await c.req.json().catch(() => null));
    const label = summarizeBrowserUserAgent(c.req.header("user-agent"));
    const session = body.success ? auth.redeem(body.data.code, Date.now(), label) : null;
    if (!session) return fail(c, 401, "pair_failed", "Pairing code is invalid or expired; generate a new one");
    writeBrowserCookie(c, auth.sessionCookieName, session, SESSION_MAX_AGE);
    retireOldBrowserCookie(c);
    c.header("cache-control", "no-store");
    return c.json({ ok: true });
  });

  app.post(Routes.pairCodes, (c) => {
    c.header("cache-control", "no-store");
    const code = auth.createPairCode();
    return code ? c.json(code) : fail(c, 429, "pair_codes_busy", "Too many unused pairing codes");
  });

  // ── reads ──
  // Share one SnapshotCache + mutationEpoch per HostInstance across local, agent-socket, and relay apps.
  let sharedSnap = sharedSnapshotStates.get(host);
  if (!sharedSnap) {
    sharedSnap = {
      cache: new Map<string, SnapshotCacheEntry>(),
      inFlight: new Map<string, Promise<SnapshotCacheEntry>>(),
      deferredCache: new Map<string, DeferredSlicesCacheEntry>(),
      deferredInFlight: new Map<string, Promise<DeferredSlicesCacheEntry>>(),
      executorModels: new Map(),
      mutationEpoch: 0,
    };
    sharedSnapshotStates.set(host, sharedSnap);
  }
  const snapshotCache = sharedSnap.cache;
  const snapshotInFlight = sharedSnap.inFlight;
  const deferredCache = sharedSnap.deferredCache;
  const deferredInFlight = sharedSnap.deferredInFlight;
  const modelCache = sharedSnap.executorModels;
  const trimSnapshotCache = () => {
    // Bound all three projections together, including their compressed variants.
    const entries = [
      ...Array.from(snapshotCache, ([key, entry]) => ({ cache: snapshotCache, key, entry })),
      ...Array.from(modelCache, ([key, entry]) => ({ cache: modelCache, key, entry })),
      ...Array.from(deferredCache, ([key, entry]) => ({ cache: deferredCache, key, entry })),
    ];
    const size = (entry: DeferredSlicesCacheEntry) =>
      entry.body.length + (entry.gzipped?.length ?? 0) + (entry.brotli?.length ?? 0);
    let bytes = entries.reduce((sum, { entry }) => sum + size(entry), 0);
    if (bytes <= SNAPSHOT_CACHE_MAX_BYTES && entries.length <= SNAPSHOT_CACHE_MAX_ENTRIES) return;
    for (const { cache, key, entry } of entries.sort((a, b) => a.entry.createdAt - b.entry.createdAt)) {
      if (
        bytes <= SNAPSHOT_CACHE_MAX_BYTES &&
        snapshotCache.size + deferredCache.size + modelCache.size <= SNAPSHOT_CACHE_MAX_ENTRIES
      )
        break;
      cache.delete(key);
      bytes -= size(entry);
    }
  };
  const serveSnapshot = async (c: Context, entry: DeferredSlicesCacheEntry) => {
    const seqHeader = String(entry.seq);
    if (etagMatches(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304, { etag: entry.etag, "x-ramulus-seq": seqHeader, vary: "Accept-Encoding" });
    }
    const skipLoopbackCompress = !relay && isSocketLoopback(c) && !hasProxyForwardingHeaders(c);
    const acceptEnc = c.req.header("accept-encoding");
    if (c.req.method !== "HEAD" && !skipLoopbackCompress && entry.body.byteLength >= GZIP_MIN_BYTES) {
      if (acceptsBrotli(acceptEnc)) {
        if (!entry.brotli) {
          try {
            entry.compressingBr ??= brotliAsync(entry.body);
            entry.brotli = await entry.compressingBr;
            trimSnapshotCache();
          } finally {
            entry.compressingBr = undefined;
          }
        }
        return c.body(
          new Uint8Array(entry.brotli.buffer as ArrayBuffer, entry.brotli.byteOffset, entry.brotli.byteLength),
          200,
          {
            "content-type": "application/json; charset=UTF-8",
            "content-encoding": "br",
            "content-length": String(entry.brotli.byteLength),
            "x-ramulus-seq": seqHeader,
            vary: "Accept-Encoding",
            etag: entry.etag,
          },
        );
      }
      if (acceptsGzip(acceptEnc)) {
        if (!entry.gzipped) {
          try {
            entry.compressing ??= gzipAsync(entry.body);
            entry.gzipped = await entry.compressing;
            trimSnapshotCache();
          } finally {
            entry.compressing = undefined;
          }
        }
        return c.body(
          new Uint8Array(entry.gzipped.buffer as ArrayBuffer, entry.gzipped.byteOffset, entry.gzipped.byteLength),
          200,
          {
            "content-type": "application/json; charset=UTF-8",
            "content-encoding": "gzip",
            "content-length": String(entry.gzipped.byteLength),
            "x-ramulus-seq": seqHeader,
            vary: "Accept-Encoding",
            etag: entry.etag,
          },
        );
      }
    }
    return c.body(new Uint8Array(entry.body.buffer as ArrayBuffer, entry.body.byteOffset, entry.body.byteLength), 200, {
      "content-type": "application/json; charset=UTF-8",
      "content-length": String(entry.body.byteLength),
      "x-ramulus-seq": seqHeader,
      vary: "Accept-Encoding",
      etag: entry.etag,
    });
  };
  const invalidateSnapshotCache = (opts?: { keepExecutorModels?: boolean }) => {
    sharedSnap.mutationEpoch++;
    snapshotCache.clear();
    deferredCache.clear();
    if (!opts?.keepExecutorModels) {
      sharedSnap.executorModels.clear();
    }
  };
  const executorsStampOf = (): string =>
    host.executors
      .list()
      .map(
        (e) =>
          `${e.id}:${executorGeneration(e)}:${e.readiness.status}:${e.readiness.modelRevision ?? e.readiness.models.length}:${e.readiness.version ?? ""}:${e.readiness.message ?? ""}:${e.readiness.probeFailure ?? ""}:${e.readiness.catalogFallback?.reason ?? ""}:${e.readiness.catalogFallback?.verifiedAt ?? ""}`,
      )
      .join("|");
  const snapshotContentVersion = (): string => {
    const revision = repo.db.snapshotRevision();
    const executorsStamp = executorsStampOf();
    const terminalsStamp = terminals
      .list()
      .map((t) => `${t.id}:${t.updatedAt ?? 0}:${t.running ? 1 : 0}:${t.customTitle ?? ""}:${t.oscTitle ?? ""}`)
      .join("|");
    return `${revision}:${repo.pendingRequestsVersion}:${sharedSnap.mutationEpoch}:${executorsStamp}:${terminalsStamp}`;
  };

  app.get(Routes.snapshot, async (c) => {
    const grant = grantOf(c);
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);
    const reportProjection = c.req.query("reports") === "all" ? "all" : "latest";
    const compact = c.req.query("compact") === "1" || c.req.query("compact") === "true";
    const deferHeavy = c.req.query("deferHeavy") === "1" || c.req.query("deferHeavy") === "true";
    const archivedLimitRaw = c.req.query("archivedLimit");
    const archivedLimitParsed = archivedLimitRaw === undefined ? 200 : Number.parseInt(archivedLimitRaw, 10);
    const archivedLimit = Number.isFinite(archivedLimitParsed) ? Math.max(0, Math.min(200, archivedLimitParsed)) : 200;
    const principalKey = grant
      ? `device:${grant.id}:${grant.scope}:${grant.scope === "selected_workspaces" ? grant.workspaceIds.join(",") : "*"}:${grant.capabilities.join(",")}`
      : ap
        ? `agent:${ap.agentId}:${ap.workspaceId}:${ap.permissionMode}:${host.agentAccess.getProjectScope()}:${ap.scopeFence ? JSON.stringify(ap.scopeFence) : "none"}:${ap.allowedPeerHostIds.join(",")}`
        : companionPrincipal
          ? `companion:${companionPrincipal.companionId}:${companionPrincipal.turnId}:${companionPrincipal.role}:${isCompanionPrincipalReadOnly(companionPrincipal) ? "ro" : "rw"}`
          : "full";
    const scopeKey = `${reportProjection}:${compact ? "compact" : "full"}:${deferHeavy ? "defer" : "all"}:${archivedLimit}:${principalKey}`;
    const contentVersion = snapshotContentVersion();
    const seq = repo.lastSeq();
    const now = Date.now();
    let entry = snapshotCache.get(scopeKey);
    const contentFresh =
      !!entry && entry.contentVersion === contentVersion && now - entry.createdAt < SNAPSHOT_CACHE_TTL_MS;
    // Fast-path 304 before patching `seq` into `entry.body` so conditional revalidations during streaming
    // never copy the snapshot buffer or invalidate cached gzip/brotli payloads.
    if (contentFresh && entry && etagMatches(c.req.header("if-none-match"), entry.etag)) {
      return c.body(null, 304, { etag: entry.etag, "x-ramulus-seq": String(seq), vary: "Accept-Encoding" });
    }
    if (contentFresh && entry && entry.seq !== seq && entry.bodyRest) {
      // If compressed buffers already exist and seq is well within the replay window, preserve compressed
      // cache and deliver the authoritative cursor via `x-ramulus-seq` (avoiding repeated full-snapshot zlib).
      if ((entry.gzipped || entry.brotli) && seq - entry.seq <= 200) {
        return serveSnapshot(c, { ...entry, seq });
      }
      // Only seq changed (e.g. streaming item/turn events); splice the new seq while keeping the structural ETag stable so clients get 304 + X-Ramulus-Seq.
      const patchedBody = Buffer.concat([Buffer.from(`{"seq":${seq}`, "utf8"), entry.bodyRest]);
      entry = {
        contentVersion,
        seq,
        createdAt: entry.createdAt,
        body: patchedBody,
        bodyRest: patchedBody.subarray(patchedBody.length - entry.bodyRest.length),
        baseHash: entry.baseHash,
        gzipped: null,
        brotli: null,
        etag: entry.etag,
      };
      snapshotCache.delete(scopeKey);
      if (patchedBody.length <= SNAPSHOT_CACHE_MAX_BYTES) {
        snapshotCache.set(scopeKey, entry);
        trimSnapshotCache();
      }
    } else if (!contentFresh || !entry || (entry.seq !== seq && !entry.bodyRest)) {
      const flightKey = `${scopeKey}\0${contentVersion}`;
      const existingFlight = snapshotInFlight.get(flightKey);
      if (existingFlight) {
        entry = await existingFlight;
      } else {
        const buildPromise = Promise.resolve().then(() => {
          const snapshot = host.snapshot(reportProjection, {
            archivedLimit,
            deferHeavy,
            ...(deferHeavy && !grant && !ap && !companionPrincipal ? { notificationsLimit: 25 } : {}),
          });
          let payload = grant
            ? scopeSnapshot(host, grant, snapshot)
            : ap
              ? {
                  ...host.agentAccess.scopeSnapshot(ap, snapshot),
                  vaultCredentials: [],
                  agentProfiles: [],
                  executorBindings: [],
                  accountPools: [],
                  userPreferences: null,
                  autoResumeSettings: undefined,
                  permissionSettings: undefined,
                  worktreeDiscoverySettings: undefined,
                }
              : companionPrincipal
                ? {
                    ...host.agentAccess.scopeSnapshotForCompanion(companionPrincipal, snapshot),
                    vaultCredentials: [],
                    agentProfiles: [],
                    executorBindings: [],
                    accountPools: [],
                    userPreferences: null,
                    autoResumeSettings: undefined,
                    permissionSettings: undefined,
                    worktreeDiscoverySettings: undefined,
                  }
                : snapshot;
          if (payload !== snapshot && reportProjection === "latest") {
            payload.reports = projectAgentReports(payload.reports ?? [], payload.assignments ?? []);
          }
          if (compact) {
            const keepModelIds = new Set<string>();
            for (const agent of payload.agents) {
              if (!agent.archived && agent.model) keepModelIds.add(agent.model);
            }
            if (payload.companionDefaults?.mainModel) keepModelIds.add(payload.companionDefaults.mainModel);
            if (payload.companionDefaults?.workerModel) keepModelIds.add(payload.companionDefaults.workerModel);
            payload = {
              ...payload,
              executors: payload.executors.map((exec) => projectCompactExecutor(exec, keepModelIds)),
              agents: payload.agents.map((agent) => projectCompactSnapshotAgent(agent)),
            };
          }
          if (deferHeavy) {
            // Keep unread + newest notifications (up to 25) so badges and recent alerts paint accurately on frame 0,
            // while deferring heavy/churny secondary slices to GET /api/snapshot/deferred.
            const allNotifications = payload.notifications ?? [];
            const unread = allNotifications.filter((n) => !n.readAt && !n.dismissedAt);
            const recentRead = allNotifications.filter((n) => Boolean(n.readAt || n.dismissedAt));
            const trimmedNotifications =
              unread.length >= 25
                ? unread.slice(0, 25)
                : [...unread, ...recentRead.slice(0, Math.max(0, 25 - unread.length))];
            payload = {
              ...payload,
              library: [],
              reports: [],
              runs: [],
              vaultCredentials: [],
              agentProfiles: [],
              executorBindings: [],
              accountPools: [],
              specs: [],
              notifications: trimmedNotifications,
              deferredSlices: true,
            };
          }
          const body = Buffer.from(JSON.stringify(payload), "utf8");
          const commaIdx = body.indexOf(0x2c);
          const bodyRest =
            commaIdx > 7 && body.subarray(0, 7).toString("utf8") === '{"seq":' ? body.subarray(commaIdx) : null;
          const baseHash = createHash("sha256")
            .update(bodyRest ?? body)
            .digest("base64url")
            .slice(0, 20);
          // Structural ETag decoupled from `seq`; clients receive the latest cursor in `x-ramulus-seq` on both 200 and 304.
          const etag = `W/"${baseHash}"`;
          const built: SnapshotCacheEntry = {
            contentVersion,
            seq: payload.seq,
            createdAt: now,
            body,
            bodyRest,
            baseHash,
            gzipped: null,
            brotli: null,
            etag,
          };
          snapshotCache.delete(scopeKey);
          if (body.length <= SNAPSHOT_CACHE_MAX_BYTES) {
            snapshotCache.set(scopeKey, built);
            trimSnapshotCache();
          }
          return built;
        });
        snapshotInFlight.set(flightKey, buildPromise);
        try {
          entry = await buildPromise;
        } finally {
          if (snapshotInFlight.get(flightKey) === buildPromise) snapshotInFlight.delete(flightKey);
        }
      }
    }
    return serveSnapshot(c, entry);
  });

  app.get(Routes.snapshotDeferred, async (c) => {
    const grant = grantOf(c);
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);
    const reportProjection = c.req.query("reports") === "all" ? "all" : "latest";
    const principalKey = grant
      ? `device:${grant.id}:${grant.scope}:${grant.scope === "selected_workspaces" ? grant.workspaceIds.join(",") : "*"}:${grant.capabilities.join(",")}`
      : ap
        ? `agent:${ap.agentId}:${ap.workspaceId}:${ap.permissionMode}:${host.agentAccess.getProjectScope()}:${ap.scopeFence ? JSON.stringify(ap.scopeFence) : "none"}:${ap.allowedPeerHostIds.join(",")}`
        : companionPrincipal
          ? `companion:${companionPrincipal.companionId}:${companionPrincipal.turnId}:${companionPrincipal.role}:${isCompanionPrincipalReadOnly(companionPrincipal) ? "ro" : "rw"}`
          : "full";
    const scopeKey = `${reportProjection}:${principalKey}`;
    const contentVersion = snapshotContentVersion();
    const now = Date.now();
    let cached = deferredCache.get(scopeKey);
    const isFresh =
      !!cached && cached.contentVersion === contentVersion && now - cached.createdAt < SNAPSHOT_CACHE_TTL_MS;
    // Unrelated durable events may advance the cursor without changing this payload.
    if (isFresh && cached) cached.seq = repo.lastSeq();
    if (!isFresh || !cached) {
      const flightKey = `${scopeKey}\0${contentVersion}`;
      const existingFlight = deferredInFlight.get(flightKey);
      if (existingFlight) {
        cached = await existingFlight;
      } else {
        const buildPromise = Promise.resolve().then(() => {
          const snapshot = host.snapshot(reportProjection, {
            onlyDeferred: grant || ap || companionPrincipal ? "scoped" : "operator",
          });
          const scoped = grant
            ? scopeSnapshot(host, grant, snapshot)
            : ap
              ? {
                  ...host.agentAccess.scopeSnapshot(ap, snapshot),
                  vaultCredentials: [],
                  agentProfiles: [],
                  executorBindings: [],
                  accountPools: [],
                }
              : companionPrincipal
                ? {
                    ...host.agentAccess.scopeSnapshotForCompanion(companionPrincipal, snapshot),
                    vaultCredentials: [],
                    agentProfiles: [],
                    executorBindings: [],
                    accountPools: [],
                  }
                : snapshot;
          const reports =
            scoped !== snapshot && reportProjection === "latest"
              ? projectAgentReports(scoped.reports ?? [], scoped.assignments ?? [])
              : (scoped.reports ?? []);
          const deferredPayload = {
            library: scoped.library ?? [],
            reports,
            runs: scoped.runs ?? [],
            vaultCredentials: scoped.vaultCredentials ?? [],
            agentProfiles: scoped.agentProfiles ?? [],
            executorBindings: scoped.executorBindings ?? [],
            accountPools: scoped.accountPools ?? [],
            specs: scoped.specs ?? [],
            notifications: scoped.notifications ?? [],
          };
          const body = Buffer.from(JSON.stringify(deferredPayload), "utf8");
          const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
          const built: DeferredSlicesCacheEntry = {
            seq: snapshot.seq,
            contentVersion,
            createdAt: now,
            body,
            etag,
            gzipped: null,
            brotli: null,
          };
          deferredCache.delete(scopeKey);
          if (body.length <= SNAPSHOT_CACHE_MAX_BYTES) {
            deferredCache.set(scopeKey, built);
            trimSnapshotCache();
          }
          return built;
        });
        deferredInFlight.set(flightKey, buildPromise);
        try {
          cached = await buildPromise;
        } finally {
          if (deferredInFlight.get(flightKey) === buildPromise) deferredInFlight.delete(flightKey);
        }
      }
    }
    return serveSnapshot(c, cached);
  });

  app.get(Routes.executorModels, async (c) => {
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const requested = c.req.query("executor");
    const selected = requested === undefined ? null : host.executors.info(requested);
    if (requested !== undefined && !selected) return fail(c, 404, "not_found", "Executor not found");
    const key = requested ?? "";
    const inventory = selected ? [selected] : host.executors.list();
    const catalogs = Object.fromEntries(
      inventory.map(({ id, readiness: r, capabilities }) => [
        id,
        {
          supported: !!capabilities.modelCatalog,
          readiness: r.status,
          fallback: r.catalogFallback?.reason,
          verifiedAt: r.catalogFallback?.verifiedAt,
          expiresAt: r.catalogExpiresAt,
        },
      ]),
    );
    const stamp = JSON.stringify([selected?.readiness.modelRevision ?? executorsStampOf(), catalogs]);
    let cached = modelCache.get(key);
    if (!cached || cached.contentVersion !== stamp) {
      const executors: Record<string, ReturnType<typeof host.executors.list>[number]["readiness"]["models"]> = {};
      const revisions: Record<string, string> = {};
      for (const exec of inventory) {
        executors[exec.id] = exec.readiness.models;
        if (exec.readiness.modelRevision) revisions[exec.id] = exec.readiness.modelRevision;
      }
      const body = Buffer.from(JSON.stringify({ executors, revisions, catalogs }), "utf8");
      const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
      cached = {
        contentVersion: stamp,
        seq: repo.lastSeq(),
        createdAt: Date.now(),
        body,
        etag,
        gzipped: null,
        brotli: null,
      };
      modelCache.delete(key);
      if (body.length <= SNAPSHOT_CACHE_MAX_BYTES) {
        modelCache.set(key, cached);
        trimSnapshotCache();
      }
    }
    return serveSnapshot(c, cached);
  });

  app.get(Routes.context, (c) => {
    const access = c.get("access");
    c.header("cache-control", "no-store");
    return c.json(
      host.agentAccess.buildActorContext({
        kind: access?.actorKind ?? "local-operator",
        authorityId: access?.authorityId ?? "local-operator",
        agentPrincipal: agentPrincipalOf(c),
        companionPrincipal: companionPrincipalOf(c),
        deviceGrant: grantOf(c) ?? null,
        hostVersion: host.cliVersion,
        dataEpoch: host.identity.identity.dataEpoch,
        instanceId: host.identity.identity.instanceId,
      }),
    );
  });

  app.get(Routes.capacity, (c) => {
    c.header("cache-control", "no-store");
    return c.json(host.peers.localCapacity());
  });

  const COMPANION_ROLE_SKILLS = new Set([
    "ramulus-companion-main",
    "ramulus-companion-worker",
    "ramulus-companion-delegate",
  ]);
  const COMPANION_SKILL_BY_ROLE: Record<CompanionTurnRole, string> = {
    main: "ramulus-companion-main",
    worker: "ramulus-companion-worker",
    delegate: "ramulus-companion-delegate",
  };

  app.get(Routes.skills, (c) => {
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);
    const all = host.libraryCatalog.listSkills();
    if (!ap && !companionPrincipal) return c.json(all);
    const activeCompanionRole: CompanionTurnRole | null = companionPrincipal ? companionPrincipal.role : null;
    return c.json(
      all.filter((s) => {
        if (!COMPANION_ROLE_SKILLS.has(s.name)) return true;
        return activeCompanionRole !== null && COMPANION_SKILL_BY_ROLE[activeCompanionRole] === s.name;
      }),
    );
  });

  app.get("/api/skills/:name", (c) => {
    const skill = host.libraryCatalog.getSkill(c.req.param("name"));
    if (!skill) return fail(c, 404, "not_found", "Skill not found");
    return c.json(skill);
  });

  app.get(Routes.profiles, (c) => {
    return c.json(host.libraryCatalog.listProfiles());
  });

  app.get("/api/profiles/:name", (c) => {
    const suiteName = c.req.query("suite") ?? null;
    const prof = host.libraryCatalog.getProfile(c.req.param("name"), suiteName);
    if (!prof) return fail(c, 404, "not_found", "Profile not found");
    return c.json(prof);
  });

  app.get(Routes.suites, (c) => {
    return c.json(host.libraryCatalog.listSuites());
  });

  app.get("/api/suites/:name", (c) => {
    const suite = host.libraryCatalog.getSuite(c.req.param("name"));
    if (!suite) return fail(c, 404, "not_found", "Suite not found");
    return c.json(suite);
  });

  app.get("/api/suites/:name/preview", (c) => {
    const suite = host.libraryCatalog.getSuite(c.req.param("name"));
    if (!suite) return fail(c, 404, "not_found", "Suite not found");
    const rawWorkspaceId = c.req.query("workspaceId")?.trim() ?? "";
    const workspaceId = rawWorkspaceId.length > 0 ? rawWorkspaceId : null;
    if (workspaceId) {
      const g = grantOf(c);
      if (g && !visibleWorkspace(host, g, workspaceId)) {
        return fail(c, 403, "forbidden", "Access denied for this workspace");
      }
      if (!allowedWorkspace(c, host, workspaceId)) {
        return fail(c, 403, "forbidden", "Access denied for this workspace");
      }
    }
    const rawParentExec = c.req.query("parentExecutor")?.trim() ?? "";
    let parentExecutor: ExecutorId | null = null;
    if (rawParentExec.length > 0) {
      const parsedExec = ExecutorId.safeParse(rawParentExec);
      if (!parsedExec.success) {
        return fail(c, 400, "invalid", "Invalid parentExecutor");
      }
      parentExecutor = parsedExec.data;
    }
    const settings = repo.librarySettings();
    c.header("cache-control", "no-store");
    return c.json(
      resolveSuitePreview({
        suite,
        getProfile: (name, suiteName) => host.libraryCatalog.getProfile(name, suiteName),
        executors: host.executors,
        capabilityRouting: settings.capabilityRouting,
        composerMemory: readComposerMemory(repo),
        workspaceId,
        parentExecutor,
      }),
    );
  });

  app.post(Routes.libraryRoutingRecommend, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "human_only", "This Library Host operation requires a human operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include Library read permission");
    }
    const rawBody = await c.req.json().catch(() => ({}));
    const parsed = z.object({ overwriteExisting: z.boolean().optional() }).safeParse(rawBody ?? {});
    if (!parsed.success) {
      return fail(c, 400, "invalid", "Invalid routing recommendation options");
    }
    const current = repo.librarySettings().capabilityRouting;
    c.header("cache-control", "no-store");
    return c.json(
      recommendCapabilityRouting({
        executors: host.executors,
        current,
        overwriteExisting: parsed.data.overwriteExisting,
      }),
    );
  });

  function settingsActor(c: Context<HostEnv>) {
    const a = c.get("access");
    const agent = a?.agentPrincipal;
    return {
      operator: a?.actorKind === "local-operator" && !a.externalPrincipal,
      owner: a?.authorityId ?? "",
      agentId: agent?.agentId,
      turn: agent ? host.runtime.activeTurnId(agent.agentId) : undefined,
      readOnly: agent?.readOnly,
    };
  }
  const isWindow = (c: Context<HostEnv>) => {
    const a = c.get("access");
    return (
      !!a &&
      !a.externalPrincipal &&
      (a.actorKind === "local-operator" ||
        a.actorKind === "browser" ||
        (a.actorKind === "device" && a.grant?.capabilities.includes("operate")))
    );
  };
  app.get(SettingsRoutes.list, (c) => {
    const actor = settingsActor(c);
    if (!actor.operator) return fail(c, 403, "human_only", "Operator required");
    c.header("cache-control", "no-store");
    return c.json(windows.list(actor));
  });
  app.post(SettingsRoutes.stream, limitBody(1024), async (c) => {
    if (!isWindow(c)) return fail(c, 403, "forbidden", "Workbench connection required");
    const input = z
      .object({ key: z.string().min(20).max(200), target: SettingsTarget })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "invalid", "Invalid target");
    const { key, target } = input.data;
    const owner = settingsActor(c).owner;
    const grantId = grantOf(c)?.id;
    const active = () =>
      !c.req.raw.signal.aborted &&
      (!grantId || Boolean(host.devices.liveGrant(grantId)?.capabilities.includes("operate")));
    c.header("cache-control", "no-store");
    return streamSSE(c, async (stream) => {
      const disconnect = windows.connect({
        active,
        owner,
        key,
        target: { ...target, remote: !!grantId },
        send: (m) => stream.writeSSE({ data: JSON.stringify(m) }),
      });
      let end = () => {};
      const done = new Promise<void>((resolve) => {
        end = resolve;
      });
      stream.onAbort(() => end());
      c.req.raw.signal.addEventListener("abort", end, { once: true });
      const timer = setInterval(() => {
        if (!active()) {
          end();
          return;
        }
        void stream.write(": keepalive\n\n").catch(() => end());
      }, 15000);
      try {
        await stream.writeSSE({ data: "ready" });
        await done;
      } finally {
        clearInterval(timer);
        c.req.raw.signal.removeEventListener("abort", end);
        disconnect();
      }
    });
  });
  app.post(SettingsRoutes.authorize, limitBody(1024), async (c) => {
    const data = z.object({ key: z.string(), requestId: z.string() }).safeParse(await c.req.json().catch(() => null));
    if (!isWindow(c) || !data.success) return fail(c, 403, "forbidden", "Workbench connection required");
    return c.json({ ok: windows.authorize(settingsActor(c).owner, data.data.key, data.data.requestId) });
  });
  app.post(SettingsRoutes.reply, limitBody(65536), async (c) => {
    const input = z
      .object({ key: z.string(), requestId: z.string(), reply: SettingsReply })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success || !isWindow(c)) return fail(c, 403, "forbidden", "Invalid reply");
    const { key, requestId, reply } = input.data;
    return c.json({ ok: windows.reply(settingsActor(c).owner, key, requestId, reply) });
  });
  app.post(SettingsRoutes.query, limitBody(256 * 1024), async (c) => {
    const query = SettingsQuery.safeParse(await c.req.json().catch(() => null));
    if (!query.success) return fail(c, 400, "invalid", "Invalid settings query");
    c.header("cache-control", "no-store");
    const actor = settingsActor(c);
    return c.json(
      await windows.request(actor, query.data, undefined, () => {
        if (!actor.agentId) return actor.operator;
        const live = host.agentAccess.verifyHeader(c.req.header("authorization") ?? "");
        return (
          !!live &&
          live.agentId === actor.agentId &&
          !live.scopeFence &&
          host.runtime.activeTurnId(live.agentId) === actor.turn &&
          (!live.readOnly || query.data.action === "get" || query.data.operation?.kind === "themes")
        );
      }),
    );
  });
  app.post(SettingsRoutes.photo, limitBody(12 * 1024 * 1024), async (c) => {
    const type = c.req.header("content-type") ?? "";
    if (!settingsActor(c).operator || !/^image\/(jpeg|webp|png|gif|avif)$/.test(type))
      return fail(c, 403, "forbidden", "Local photo required");
    const ref = windows.stage(c.req.query("target") ?? "", new Uint8Array(await c.req.arrayBuffer()), type);
    if (!ref) return fail(c, 409, "unavailable", "Photo target unavailable");
    return c.json({ ref });
  });
  app.post(`${SettingsRoutes.photo}/take`, limitBody(1024), async (c) => {
    const parsed = z
      .object({ key: z.string(), requestId: z.string(), ref: z.string() })
      .safeParse(await c.req.json().catch(() => null));
    if (!isWindow(c) || !parsed.success) return fail(c, 403, "forbidden", "Workbench connection required");
    const { key, requestId, ref } = parsed.data;
    const photo = windows.take(settingsActor(c).owner, key, requestId, ref);
    if (!photo) return fail(c, 404, "not_found", "Photo expired");
    return new Response(new Uint8Array(photo.bytes), {
      headers: { "content-type": photo.type, "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  });

  app.get("/api/library/consumers/:id", (c) => {
    if (!settingsActor(c).operator) return fail(c, 403, "human_only", "Local operator required");
    c.header("cache-control", "no-store");
    const impact = libraryConsumers(repo, c.req.param("id"), host.scheduler.schedules());
    if (!impact.head && !impact.sessions.length && !impact.companions.length)
      return fail(c, 404, "not_found", "Entry unavailable");
    return c.json(impact);
  });
  app.get(Routes.libraryResolution, (c) => {
    const { workspaceId, executor, agentId } = c.req.query();
    const principal = agentPrincipalOf(c);
    if (!workspaceId || !executor || !allowedWorkspace(c, host, workspaceId) || !repo.workspace(workspaceId))
      return fail(c, 404, "not_found", "Workspace not found");
    if (!host.executors.info(executor)) return fail(c, 404, "not_found", "Executor not found");
    const agent = agentId ? repo.agent(agentId) : null;
    if (
      agentId &&
      (!agent ||
        agent.workspaceId !== workspaceId ||
        agent.executor !== executor ||
        (principal && !host.agentAccess.agentVisible(principal, agentId)))
    )
      return fail(c, 404, "not_found", "No matching session");
    c.header("cache-control", "no-store");
    const captured = agent ? libraryAccountSnapshot(repo, agent) : null;
    return c.json({
      workspaceId,
      executor,
      entries: host.libraryCatalog.resolution(
        workspaceId,
        executor,
        captured?.adoption?.entryRevisions,
        captured?.profileId,
      ),
      adopted: agent ? (host.orchestration.agentContext(agent.id).adoption ?? null) : null,
      pendingRefresh: !!captured?.adoption?.promptContextRefreshPending,
    });
  });

  app.get(Routes.libraryEffective, (c) => {
    const workspaceId = c.req.query("workspaceId")?.trim() ?? "";
    const executor = c.req.query("executor")?.trim() ?? "";
    if (!workspaceId || !executor) {
      return fail(c, 400, "invalid", "Provide workspaceId and executor");
    }
    const g = grantOf(c);
    if (g && !visibleWorkspace(host, g, workspaceId)) {
      return fail(c, 403, "forbidden", "Access denied for this workspace's Library configuration");
    }
    const parsedExec = ExecutorId.safeParse(executor);
    if (!parsedExec.success) {
      return fail(c, 400, "invalid", "Invalid executor");
    }
    return c.json(host.libraryCatalog.previewEffective(workspaceId, parsedExec.data));
  });

  app.get("/api/library/entries/:id/revisions", (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "This operation requires a human operator");
    }
    const id = c.req.param("id");
    const entry = repo.libraryEntry(id);
    if (!entry) return fail(c, 404, "not_found", "Library entry not found");
    const g = grantOf(c);
    if (g) {
      if (entry.resource.kind === "hook") {
        return fail(c, 403, "forbidden", "Access denied for this resource's revision history");
      }
      const allowed =
        entry.targets.length === 0 ||
        entry.targets.some((t) => t.workspaceId === null || visibleWorkspace(host, g, t.workspaceId));
      if (!allowed) return fail(c, 403, "forbidden", "Access denied for this resource's revision history");
    }
    const revisions = repo.listLibraryEntryRevisions(id);
    if (revisions.length === 0) {
      return c.json([{ revision: entry.revision, resource: entry.resource }]);
    }
    return c.json(revisions);
  });

  app.get(Routes.preferences, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Preferences can only be read or written by a client operator");
    }
    c.header("cache-control", "no-store");
    return c.json(repo.userPreferences());
  });

  app.put(Routes.preferences, limitBody(128 * 1024), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Preferences can only be read or written by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include preference write permission");
    }
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const body = UserPreferencesDocument.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid preferences document format");
    const saved = repo.write(() => repo.saveUserPreferences(body.data));
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json(saved);
  });

  app.patch(Routes.preferences, limitBody(128 * 1024), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Preferences can only be read or written by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include preference write permission");
    }
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const body = UserPreferencesPatch.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid preferences patch format");
    const saved = repo.write(() => {
      const { baseRevision } = body.data;
      if (baseRevision !== undefined && (repo.userPreferences()?.revision ?? 0) !== baseRevision) return null;
      return repo.patchUserPreferences(body.data);
    });
    if (!saved) return fail(c, 409, "preferences_changed", "Review the newer preferences before syncing");
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json(saved);
  });

  app.get(Routes.hostPermissionSettings, (c) => {
    if (agentPrincipalOf(c) || companionPrincipalOf(c)) {
      return fail(c, 403, "human_only", "Permission settings require a client operator");
    }
    const grant = grantOf(c);
    const settings = repo.permissionSettings();
    c.header("cache-control", "no-store");
    return c.json(grant ? scopePermissionSettings(host, grant, settings) : settings);
  });

  app.put(Routes.hostPermissionSettings, limitBody(128 * 1024), async (c) => {
    if (agentPrincipalOf(c) || companionPrincipalOf(c)) {
      return fail(c, 403, "human_only", "Permission settings require a client operator");
    }
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include permission settings writes");
    }
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const rawBody = await c.req.json().catch(() => null);
    const parsed = HostPermissionUpdate.safeParse(rawBody);
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid Host permission settings");
    const { revision, preset } = parsed.data;
    const current = repo.permissionSettings();
    if (revision !== current.revision) {
      return fail(c, 409, "permission_settings_changed", "Host permission settings changed");
    }

    const rawPrefs =
      rawBody && typeof rawBody === "object" && "prefs" in rawBody && rawBody.prefs && typeof rawBody.prefs === "object"
        ? (rawBody.prefs as Record<string, unknown>)
        : null;
    // Preserve saved agentProjectScope when an older client omits the field on PUT.
    const incomingPrefs =
      rawPrefs && !Object.hasOwn(rawPrefs, "agentProjectScope")
        ? { ...parsed.data.prefs, agentProjectScope: current.prefs.agentProjectScope }
        : parsed.data.prefs;
    let next = preset ? applyPermissionPreset(current.prefs, preset) : incomingPrefs;
    if (grant && (grant.scope !== "full" || !grant.capabilities.includes("admin"))) {
      const { byWorkspace, confirmedFullWorkspaces, ...policy } = next;
      const {
        byWorkspace: storedMemory,
        confirmedFullWorkspaces: storedConfirmations,
        ...storedPolicy
      } = current.prefs;
      const canAccess = (id: string) => visibleWorkspace(host, grant, id);
      const canConfirm = (id: string) => permissionConfirmationVisible(host, grant, id);
      if (
        preset ||
        !isDeepStrictEqual(policy, storedPolicy) ||
        Object.keys(byWorkspace).some((id) => !canAccess(id)) ||
        Object.keys(confirmedFullWorkspaces).some((id) => !canConfirm(id))
      ) {
        return fail(c, 403, "forbidden", "This device may only update permission memory for its workspaces");
      }
      const merged = PermissionPrefs.safeParse({
        ...storedPolicy,
        byWorkspace: {
          ...Object.fromEntries(Object.entries(storedMemory).filter(([id]) => !canAccess(id))),
          ...byWorkspace,
        },
        confirmedFullWorkspaces: {
          ...Object.fromEntries(Object.entries(storedConfirmations).filter(([id]) => !canConfirm(id))),
          ...confirmedFullWorkspaces,
        },
      });
      if (!merged.success) return fail(c, 400, "invalid", "Host permission memory is full");
      next = merged.data;
    }
    const saved = repo.write(() => {
      if (preset) host.companion.defaults.update(presetCompanionDefaultsPatch(preset));
      return repo.savePermissionSettings(next);
    });
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json(grant ? scopePermissionSettings(host, grant, saved) : saved);
  });

  app.get(Routes.hostAutoResume, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Host auto-resume settings can only be read or written by a client operator");
    }
    c.header("cache-control", "no-store");
    return c.json(repo.autoResumeSettings());
  });

  app.put(Routes.hostAutoResume, limitBody(16 * 1024), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Host auto-resume settings can only be read or written by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include Host auto-resume write permission");
    }
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const body = AutoResumeSettings.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid Host auto-resume settings");
    const saved = repo.write(() => repo.saveAutoResumeSettings(body.data));
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json(saved);
  });

  app.get(Routes.hostWorktreeDiscovery, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Host worktree discovery settings can only be accessed by a client operator");
    }
    c.header("cache-control", "no-store");
    return c.json(repo.worktreeDiscoverySettings());
  });

  app.put(Routes.hostWorktreeDiscovery, limitBody(32 * 1024), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Host worktree discovery settings can only be updated by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include worktree discovery configuration permission");
    }
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const body = HostWorktreeDiscoverySettingsUpdate.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid Host worktree discovery settings");
    const saved = host.worktreeDiscovery.updateSettings(body.data);
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json(saved);
  });

  // ── Unified Notification Inbox routes (cross-device read & dismiss sync) ──
  app.get(NotificationRoutes.notifications, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Notifications can only be accessed by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 150;
    const unreadOnly = c.req.query("unreadOnly") === "1" || c.req.query("unreadOnly") === "true";
    const includeDismissed = c.req.query("includeDismissed") === "1" || c.req.query("includeDismissed") === "true";
    const res = host.notifications.list({
      limit: Number.isFinite(limit) && limit > 0 ? limit : 150,
      unreadOnly,
      includeDismissed,
      ...(g ? { filter: (n) => visibleNotification(host, g, n) } : {}),
    });
    return jsonWithEtag(c, res);
  });

  app.post(NotificationRoutes.notificationsReadAll, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Notifications can only be updated by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = NotificationReadAllInput.safeParse(raw ?? {});
    if (!parsed.success) return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid input"));
    const result = host.notifications.markAllRead(parsed.data, g ? (n) => visibleNotification(host, g, n) : undefined);
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json({ ok: true, updated: result.updated });
  });

  app.post("/api/notifications/:id/read", limitBody(CONTROL_BODY_BYTES), (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Notifications can only be updated by a client operator");
    }
    const g = grantOf(c);
    const id = c.req.param("id");
    const existing = repo.notification(id);
    if (!existing || (g && !visibleNotification(host, g, existing))) {
      return fail(c, 404, "not_found", "Notification not found");
    }
    const updated = host.notifications.markRead(id);
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json({ ok: true, notification: updated });
  });

  app.post("/api/notifications/:id/dismiss", limitBody(CONTROL_BODY_BYTES), (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Notifications can only be updated by a client operator");
    }
    const g = grantOf(c);
    const id = c.req.param("id");
    const existing = repo.notification(id);
    if (!existing || (g && !visibleNotification(host, g, existing))) {
      return fail(c, 404, "not_found", "Notification not found");
    }
    const updated = host.notifications.dismiss(id);
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json({ ok: true, notification: updated });
  });

  app.post(NotificationRoutes.notificationsClear, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "Notifications can only be updated by a client operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = NotificationClearInput.safeParse(raw ?? {});
    if (!parsed.success) return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid input"));
    const result = host.notifications.clear(parsed.data, g ? (n) => visibleNotification(host, g, n) : undefined);
    invalidateSnapshotCache();
    c.header("cache-control", "no-store");
    return c.json({ ok: true, cleared: result.cleared, ids: result.ids });
  });

  // ── Opt-in Host Native Sync & Read-only Native Inventory (operator-only) ──
  const requireOperator = (c: Context) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "human_only", "This Library Host operation requires a human operator");
    }
    if (grantOf(c)) {
      return fail(c, 403, "forbidden", "This operation requires the local operator");
    }
    return null;
  };

  app.get(Routes.libraryNativeStatus, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.nativeSync.status());
  });

  app.post(Routes.libraryNativeSyncRun, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const status = await host.nativeSync.syncNow("manual");
    return c.json(status);
  });

  app.post(Routes.libraryNativeSyncResolve, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        problemId: z.string().min(1),
        action: z.enum(["use_ramulus", "keep_mine", "import", "take_edits"]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide problemId and a valid action");
    const status = await host.nativeSync.resolveConflict(body.data.problemId, body.data.action);
    return c.json(status);
  });

  app.post(Routes.libraryNativeSyncTakeEdits, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ problemId: z.string().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide problemId");
    const status = await host.nativeSync.takeEdits(body.data.problemId);
    return c.json(status);
  });

  app.post(Routes.libraryNativeSyncRestore, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ backupId: z.string().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide backupId");
    try {
      const status = await host.nativeSync.restoreBackup(body.data.backupId);
      return c.json(status);
    } catch (err) {
      return fail(c, 400, "restore_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.get(Routes.libraryNativeInventory, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(await host.nativeSync.scanNativeInventory());
  });

  app.post(Routes.libraryNativeImport, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        executor: NativeInventorySource,
        kind: LibrarySyncKind,
        name: z.string().min(1),
        targetExecutors: z.array(ExecutorId).max(32).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide executor, kind, and name");
    try {
      const res = await host.nativeSync.importNativeItem(
        body.data.executor,
        body.data.kind,
        body.data.name,
        body.data.targetExecutors ? { targetExecutors: body.data.targetExecutors } : undefined,
      );
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "import_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryNativeImportBatch, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        items: z.array(NativeImportItemSpec).min(1).max(200),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide items to import");
    try {
      const res = await host.nativeSync.importNativeBatch(body.data.items);
      if (res.imported.length > 0) host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "import_batch_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryNativeHandOver, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        items: z
          .array(z.object({ executor: NativeInventorySource, name: z.string().min(1) }))
          .min(1)
          .max(200),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide items to hand over");
    try {
      const res = await host.nativeSync.handOverNativeSkills(body.data.items);
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "hand_over_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryNativeRemoveFound, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        items: z
          .array(z.object({ executor: NativeInventorySource, kind: LibrarySyncKind, name: z.string().min(1) }))
          .min(1)
          .max(200),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide unmanaged native items to remove");
    try {
      const res = await host.nativeSync.removeFoundNativeItems(body.data.items);
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "remove_found_failed", err instanceof Error ? err.message : String(err));
    }
  });

  // ── Global Native Agent Instruction Files (operator-only, explicit read/save/write-block) ──
  app.get(Routes.libraryGlobalFiles, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.nativeSync.listGlobalAgentFiles());
  });

  app.get("/api/library/global-files/:executor", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const parsedExec = ExecutorId.safeParse(c.req.param("executor"));
    if (!parsedExec.success) return fail(c, 400, "invalid", "Invalid executor");
    try {
      c.header("cache-control", "no-store");
      return c.json(host.nativeSync.readGlobalAgentFile(parsedExec.data));
    } catch (err) {
      return fail(c, 400, "read_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/global-files/:executor/review", limitBody(600 * 1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const executor = ExecutorId.safeParse(c.req.param("executor"));
    const input = GlobalFileChange.safeParse(await c.req.json().catch(() => null));
    if (!executor.success || !input.success) return fail(c, 400, "invalid", "Invalid file request");
    c.header("cache-control", "no-store");
    try {
      const result = host.nativeSync.reviewGlobalAgentFile(executor.data, input.data);
      if (!result) return fail(c, 409, "command_conflict", "Instructions changed. Review again.");
      return c.json(result);
    } catch {
      return fail(c, 400, "file_unavailable", "Check the executor and global instruction file");
    }
  });

  app.put("/api/library/global-files/:executor", limitBody(600 * 1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const parsedExec = ExecutorId.safeParse(c.req.param("executor"));
    if (!parsedExec.success) return fail(c, 400, "invalid", "Invalid executor");
    const body = z.object({ text: z.string() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide text");
    try {
      return c.json(host.nativeSync.saveGlobalAgentFile(parsedExec.data, body.data.text));
    } catch (err) {
      return fail(c, 400, "write_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/global-files/:executor/write-block", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const parsedExec = ExecutorId.safeParse(c.req.param("executor"));
    if (!parsedExec.success) return fail(c, 400, "invalid", "Invalid executor");
    try {
      return c.json(host.nativeSync.writeGlobalAgentFileBlock(parsedExec.data));
    } catch (err) {
      return fail(c, 400, "write_block_failed", err instanceof Error ? err.message : String(err));
    }
  });

  // ── MCP Health, Market, Router Status & OAuth Management (operator-only) ──
  app.get(Routes.libraryMcpHealth, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.mcpHealth.getAllHealth());
  });

  app.post(Routes.libraryProjectMcpPreview, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    const parsed = ProjectMcpSelection.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid MCP selection");
    if (!host.executors.info(parsed.data.executor)) return fail(c, 400, "unsupported", "Unavailable project target");
    const preview = previewProjectMcp(host.repo, parsed.data, (spec) => host.nativeSync.isExecutorInstalled(spec));
    if (!preview) return fail(c, 400, "unsupported", "Unavailable project target");
    return c.json(preview);
  });
  app.post(Routes.libraryInstructionSetPreview, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    const parsed = z.object({ setId: z.string().min(1).max(64) }).safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid instruction set");
    if (!host.repo.librarySettings().instructionSets.some((s) => s.id === parsed.data.setId))
      return fail(c, 409, "library_changed", "Instruction set no longer available");
    return c.json(host.nativeSync.instructionSetPreview(parsed.data.setId));
  });

  app.post(Routes.libraryMcpCheck, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const id = z.string().trim().min(1);
    const body = z
      .object({
        entryId: id.optional(),
        entryIds: z.array(id).min(1).optional(),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success || (body.data.entryId && body.data.entryIds))
      return fail(c, 400, "invalid", "Specify one MCP entry, a non-empty selection, or {} for all entries");
    const ids = body.data.entryId ? [body.data.entryId] : body.data.entryIds;
    const reports = await host.mcpHealth.checkMany(ids, c.req.raw.signal);
    return c.json(reports);
  });

  app.get(Routes.libraryMcpMarket, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const q = c.req.query("q") ?? "";
    const parsedView = McpMarketView.safeParse(c.req.query("view"));
    const view = parsedView.success ? parsedView.data : undefined;
    return c.json(await host.mcpMarket.search(q, c.req.raw.signal, view ? { view } : undefined));
  });

  app.get(Routes.libraryMcpMarketPage, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const q = c.req.query("q") ?? "";
    const parsedView = McpMarketView.safeParse(c.req.query("view"));
    const view = parsedView.success ? parsedView.data : undefined;
    const cursor = c.req.query("cursor") || undefined;
    return c.json(
      await host.mcpMarket.searchPage(q, c.req.raw.signal, {
        ...(view ? { view } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    );
  });

  // ── Composio Managed Connectors (zero-API-key OAuth + optional Vault API Key + per-app Connect Link) ──
  app.get(Routes.libraryComposioStatus, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    return c.json(await host.composio.status({ refresh }));
  });

  app.post(Routes.libraryComposioConnectOAuth, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = ComposioOAuthInput.safeParse(await optionalJsonBody(c));
    try {
      if (!body.success) return fail(c, 400, "invalid", "Invalid connector settings");
      const flow = await host.composio.connectOAuth(body.data);
      return c.json(flow);
    } catch (err) {
      return fail(c, 400, "composio_oauth_error", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryComposioConnectApiKey, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = ComposioApiKeyInput.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide a valid Composio API key");
    try {
      return c.json(await host.composio.connectApiKey(body.data));
    } catch (err) {
      return fail(c, 400, "composio_api_key_error", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryComposioDisconnect, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.strictObject({ removeEntry: z.boolean().optional() }).safeParse(await optionalJsonBody(c));
    if (!body.success) return fail(c, 400, "invalid", "Invalid disconnect options");
    return c.json(await host.composio.disconnect(body.data));
  });

  app.post(Routes.libraryComposioAppConnect, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        toolkit: z.string().min(1).max(80),
        callbackUrl: z.string().url().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide a valid app slug");
    try {
      return c.json(
        await host.composio.connectApp(
          body.data.toolkit,
          body.data.callbackUrl ? { callbackUrl: body.data.callbackUrl } : undefined,
        ),
      );
    } catch (err) {
      return fail(c, 400, "composio_connect_app_error", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryComposioAppRefresh, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .strictObject({ toolkits: z.array(z.string().min(1).max(80)).max(32).optional() })
      .safeParse(await optionalJsonBody(c));
    try {
      if (!body.success) return fail(c, 400, "invalid", "Invalid app list");
      return c.json(await host.composio.refreshApps(body.data.toolkits));
    } catch (err) {
      return fail(c, 400, "composio_refresh_error", err instanceof Error ? err.message : String(err));
    }
  });

  app.get(Routes.libraryMcpRouterStatus, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.mcpRouter.status());
  });

  app.get(Routes.libraryMcpRouterConnect, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.mcpRouter.connectInfo());
  });

  app.post("/api/library/mcp/:id/preinstall", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "mcp") return fail(c, 404, "not_found", "MCP entry not found");
    const res = await preinstallNpxMcp(host.config.dataDir, entry.resource.server);
    return c.json(res);
  });

  app.post("/api/library/mcp/:id/oauth/start", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry) return fail(c, 404, "not_found", "MCP entry not found");
    const body = z.strictObject({ label: z.string().max(120).optional() }).safeParse(await optionalJsonBody(c));
    if (!body.success) return fail(c, 400, "invalid", "Invalid sign-in options");
    try {
      const flow = await host.mcpOAuth.startSignIn(entry, body.data.label);
      return c.json(flow);
    } catch (err) {
      return fail(c, 400, "oauth_error", err instanceof Error ? err.message : String(err));
    }
  });

  app.get("/api/library/mcp/:id/oauth/status/:flowId", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const status = host.mcpOAuth.signInStatus(c.req.param("id"), c.req.param("flowId"));
    if (!status) return fail(c, 404, "not_found", "Sign-in unavailable. Check the connected accounts.");
    c.header("cache-control", "no-store");
    return c.json(status);
  });

  app.post("/api/library/mcp/:id/oauth/cancel", limitBody(1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.strictObject({ flowId: z.string().min(1).max(80) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide a pending authorization ID");
    return c.json({ cancelled: host.mcpOAuth.cancelSignIn(c.req.param("id"), body.data.flowId) });
  });

  app.get("/api/library/mcp/:id/oauth/accounts", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    return c.json(host.mcpOAuth.listAccounts(c.req.param("id")));
  });

  app.post("/api/library/mcp/:id/oauth/use", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ accountId: z.string().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide accountId");
    try {
      const accounts = host.mcpOAuth.useAccount(c.req.param("id"), body.data.accountId);
      host.mcpHealth.invalidate(c.req.param("id"));
      return c.json(accounts);
    } catch (err) {
      return fail(c, 404, "not_found", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/mcp/:id/oauth/remove", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ accountId: z.string().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide accountId");
    const accounts = host.mcpOAuth.removeAccount(c.req.param("id"), body.data.accountId);
    host.mcpHealth.invalidate(c.req.param("id"));
    return c.json(accounts);
  });

  // ── Local MCP Router & OAuth Proxy endpoints (loopback or Bearer-authenticated, browser Origin-guarded) ──
  const checkMcpEndpointAccess = (c: Context): Response | null => {
    const origin = c.req.header("origin");
    if (origin && !isLoopbackOrigin(origin)) {
      return c.json({ error: "Cross-origin MCP requests are forbidden" }, 403);
    }
    const authHeader = c.req.header("authorization");
    if (isLoopback(c)) return null;
    if (auth.checkOperator(authHeader)) return null;
    return c.json({ error: "Unauthorized MCP endpoint caller" }, 401);
  };

  const mcpRouterMethodNotAllowed = (c: Context) => {
    const blocked = checkMcpEndpointAccess(c);
    if (blocked) return blocked;
    return c.json(
      { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Use POST for MCP Streamable HTTP requests" } },
      405,
      { Allow: "POST" },
    );
  };

  app.post("/mcp/router/shared", async (c) => {
    const blocked = checkMcpEndpointAccess(c);
    if (blocked) return blocked;
    const forceOnDemand = c.req.query("tools") === "on-demand";
    return host.mcpRouter.handleHttpRequest(c.req.raw, { forceOnDemand });
  });
  app.on(["GET", "DELETE"], "/mcp/router/shared", mcpRouterMethodNotAllowed);

  app.post("/mcp/router/:executor", async (c) => {
    const blocked = checkMcpEndpointAccess(c);
    if (blocked) return blocked;
    const forceOnDemand = c.req.query("tools") === "on-demand";
    return host.mcpRouter.handleHttpRequest(c.req.raw, { executor: c.req.param("executor"), forceOnDemand });
  });
  app.on(["GET", "DELETE"], "/mcp/router/:executor", mcpRouterMethodNotAllowed);

  app.post("/mcp/router/:executor/:workspaceId", async (c) => {
    const blocked = checkMcpEndpointAccess(c);
    if (blocked) return blocked;
    const forceOnDemand = c.req.query("tools") === "on-demand";
    return host.mcpRouter.handleHttpRequest(c.req.raw, {
      executor: c.req.param("executor"),
      workspaceId: c.req.param("workspaceId"),
      forceOnDemand,
    });
  });
  app.on(["GET", "DELETE"], "/mcp/router/:executor/:workspaceId", mcpRouterMethodNotAllowed);

  app.all("/mcp/proxy/:entryId", async (c) => {
    const blocked = checkMcpEndpointAccess(c);
    if (blocked) return blocked;
    return host.mcpOAuth.proxyRequest(c.req.param("entryId"), c.req.raw);
  });

  // ── Skills Market, Source Probe/Install, Updates, Package Import/Export, Hook Dry-run, Agent File Block Write ──
  app.get(Routes.librarySkillsMarket, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const q = c.req.query("q") ?? "";
    const rawTab = c.req.query("tab");
    const tab =
      rawTab === "popular" || rawTab === "trending" || rawTab === "hot" || rawTab === "official" ? rawTab : undefined;
    const rawPage = c.req.query("page");
    const page = rawPage != null && /^\d+$/.test(rawPage) ? Number(rawPage) : undefined;
    return c.json(await host.skillsSource.searchMarket(q, c.req.raw.signal, { tab, page }));
  });

  app.get(Routes.librarySkillsMarketPreview, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const repo = c.req.query("repo") ?? "";
    const name = c.req.query("name") ?? "";
    const ref = c.req.query("ref") ?? undefined;
    const subpath = c.req.query("subpath") ?? undefined;
    if (!repo.trim() || !name.trim()) return fail(c, 400, "invalid", "Provide repo and name");
    try {
      return c.json(await host.skillsSource.previewMarketSkill({ repo, name, ref, subpath }, c.req.raw.signal));
    } catch (err) {
      return fail(c, 400, "preview_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.librarySkillsProbe, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({ source: z.string().trim().min(1), operationId: z.string().trim().min(1).max(128).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide a repository URL or local directory path");
    try {
      return c.json(
        await host.skillsSource.probeSource(body.data.source, {
          operationId: body.data.operationId,
          signal: c.req.raw.signal,
        }),
      );
    } catch (err) {
      return fail(c, 400, "probe_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.librarySkillsInstall, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        source: z.string().trim().min(1),
        subpaths: z.array(z.string()).optional(),
        skillName: z.string().trim().min(1).max(128).optional(),
        targets: z.array(LibraryTarget).optional(),
        replaceExisting: z.boolean().optional(),
        linkLocal: z.boolean().optional(),
        coexistOnConflict: z.boolean().optional(),
        operationId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid Skill installation parameters");
    try {
      const res = await host.skillsSource.installFromSource({
        source: body.data.source,
        ...(body.data.subpaths !== undefined ? { subpaths: body.data.subpaths } : {}),
        ...(body.data.skillName !== undefined ? { skillName: body.data.skillName } : {}),
        ...(body.data.targets !== undefined ? { targets: body.data.targets } : {}),
        ...(body.data.replaceExisting !== undefined ? { replaceExisting: body.data.replaceExisting } : {}),
        ...(body.data.linkLocal !== undefined ? { linkLocal: body.data.linkLocal } : {}),
        ...(body.data.coexistOnConflict !== undefined ? { coexistOnConflict: body.data.coexistOnConflict } : {}),
        operationId: body.data.operationId,
        signal: c.req.raw.signal,
      });
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "install_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.get(Routes.librarySkillsUpdates, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    return c.json(await host.skillsSource.checkUpdates(c.req.raw.signal));
  });

  app.post(Routes.librarySkillsUpdate, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        entryId: z.string().min(1),
        replaceEdits: z.boolean().optional(),
        operationId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide entryId");
    try {
      const res = await host.skillsSource.applyUpdate(body.data.entryId, {
        ...(body.data.replaceEdits ? { replaceEdits: true } : {}),
        operationId: body.data.operationId,
        signal: c.req.raw.signal,
      });
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "update_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.librarySkillsRemoveGone, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const res = host.skillsSource.removeGoneSkills();
    if (res.removed.length > 0) host.onLibraryChanged();
    return c.json(res);
  });

  // ── Skill Directory File Reader / Multi-file Editor (operator-only) ──
  app.get("/api/library/skills/:id/files", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "skill") return fail(c, 404, "not_found", "Skill entry not found");
    c.header("cache-control", "no-store");
    return c.json(
      host.skillStore.listFiles(
        entry as typeof entry & { resource: Extract<typeof entry.resource, { kind: "skill" }> },
      ),
    );
  });

  app.get("/api/library/skills/:id/file", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "skill") return fail(c, 404, "not_found", "Skill entry not found");
    const relPath = c.req.query("path") ?? "SKILL.md";
    try {
      c.header("cache-control", "no-store");
      return c.json(
        host.skillStore.readFile(
          entry as typeof entry & { resource: Extract<typeof entry.resource, { kind: "skill" }> },
          relPath,
        ),
      );
    } catch (err) {
      return fail(c, 400, "read_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/skills/:id/file/review", limitBody(600 * 1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const input = SkillFileChange.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "invalid", "Invalid Skill file change");
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "skill") return fail(c, 404, "not_found", "Skill entry not found");
    try {
      const result = host.skillStore.changeFile({ ...entry, resource: entry.resource }, input.data, (resource) => {
        host.repo.write(() => {
          host.repo.saveLibraryEntry({ ...entry, resource, revision: entry.revision + 1, updatedAt: Date.now() });
        });
      });
      if (!result) return fail(c, 409, "command_conflict", "Skill file changed. Review again.");
      if (result.result === "written" || result.result === "deleted") host.onLibraryChanged();
      return c.json(result);
    } catch {
      return fail(c, 400, "skill_file_failed", "Check the Skill file path, size and edit permissions");
    }
  });

  app.put("/api/library/skills/:id/file", limitBody(600 * 1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({ path: z.string().min(1), text: z.string(), expectedHash: z.string().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide path and text");
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "skill") return fail(c, 404, "not_found", "Skill entry not found");
    try {
      const written = host.skillStore.writeFile(
        entry as typeof entry & { resource: Extract<typeof entry.resource, { kind: "skill" }> },
        body.data.path,
        body.data.text,
        body.data.expectedHash ? { expectedHash: body.data.expectedHash } : {},
      );
      host.repo.write(() => {
        host.repo.saveLibraryEntry({
          ...entry,
          resource: written.updatedSkill,
          revision: entry.revision + 1,
          updatedAt: Date.now(),
        });
      });
      host.onLibraryChanged();
      return c.json(written.file);
    } catch (err) {
      return fail(c, 400, "write_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.delete("/api/library/skills/:id/file", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "skill") return fail(c, 404, "not_found", "Skill entry not found");
    const relPath = c.req.query("path") ?? "";
    if (!relPath) return fail(c, 400, "invalid", "Provide path query parameter");
    try {
      const res = host.skillStore.deleteFile(
        entry as typeof entry & { resource: Extract<typeof entry.resource, { kind: "skill" }> },
        relPath,
      );
      host.repo.write(() => {
        host.repo.saveLibraryEntry({
          ...entry,
          resource: res.updatedSkill,
          revision: entry.revision + 1,
          updatedAt: Date.now(),
        });
      });
      host.onLibraryChanged();
      return c.json({ ok: true });
    } catch (err) {
      return fail(c, 400, "delete_failed", err instanceof Error ? err.message : String(err));
    }
  });

  // ── Workspace / Project-level Native Sync, Export & Apply (operator-only) ──
  app.get(Routes.libraryProjects, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.projectSync.listStatuses());
  });

  app.post("/api/library/projects/:workspaceId/sync", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    try {
      return c.json(host.projectSync.syncWorkspace(c.req.param("workspaceId")));
    } catch (err) {
      return fail(c, 400, "project_sync_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.get("/api/library/projects/:workspaceId/export", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    try {
      return c.json(host.projectSync.exportProject(c.req.param("workspaceId")));
    } catch (err) {
      return fail(c, 400, "project_export_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/projects/:workspaceId/apply", limitBody(2 * 1024 * 1024), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = ProjectExportBundle.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", body.error.issues[0]?.message ?? "Invalid project bundle");
    try {
      const res = host.projectSync.applyProject(c.req.param("workspaceId"), body.data);
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "project_apply_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/projects/:workspaceId/import-own", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        items: z.array(ProjectImportItemSpec).min(1).max(200),
        scope: z.enum(["workspace", "global"]).default("workspace"),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide project items to import");
    try {
      const res = host.projectSync.importOwnItems(c.req.param("workspaceId"), body.data);
      if (res.imported.length > 0) host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "project_import_failed", err instanceof Error ? err.message : String(err));
    }
  });

  // ── Claude / Codex / Pi Plugin Bundles (operator-only) ──
  app.get(Routes.libraryPlugins, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.libraryPlugins.list());
  });

  app.get(Routes.libraryPluginsMarket, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.libraryPlugins.listMarket());
  });

  app.post(Routes.libraryPluginsProbe, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({ source: z.string().trim().min(1), operationId: z.string().trim().min(1).max(128).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      return fail(c, 400, "invalid", "Provide plugin source (GitHub repo, git URL, or local directory)");
    try {
      return c.json(
        await host.libraryPlugins.probe(body.data.source, {
          operationId: body.data.operationId,
          signal: c.req.raw.signal,
        }),
      );
    } catch (err) {
      return fail(c, 400, "probe_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryPluginChange, limitBody(2048), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const change = PluginChange.safeParse(await c.req.json().catch(() => null));
    if (!change.success) return fail(c, 400, "invalid", "Invalid plugin change");
    c.header("cache-control", "no-store");
    const impact = await host.libraryPlugins.review(change.data, c.req.raw.signal);
    if (impact.status === "applied") host.onLibraryChanged();
    return c.json(impact);
  });

  app.post(Routes.libraryPluginsInstall, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        source: z.string().trim().min(1),
        names: z.array(z.string().min(1)).optional(),
        executors: z.array(ExecutorId).optional(),
        replaceExisting: z.boolean().optional(),
        operationId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid plugin install parameters");
    try {
      const res = await host.libraryPlugins.install({
        source: body.data.source,
        ...(body.data.names ? { names: body.data.names } : {}),
        ...(body.data.executors ? { executors: body.data.executors } : {}),
        ...(body.data.replaceExisting ? { replaceExisting: true } : {}),
        operationId: body.data.operationId,
        signal: c.req.raw.signal,
      });
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      return fail(c, 400, "install_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/plugins/:name/update", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const rawBody = await c.req.json().catch(() => null);
    const parsed = z.object({ operationId: z.string().trim().min(1).max(128).optional() }).safeParse(rawBody ?? {});
    try {
      const updated = await host.libraryPlugins.update(c.req.param("name"), {
        operationId: parsed.success ? parsed.data.operationId : undefined,
        signal: c.req.raw.signal,
      });
      host.onLibraryChanged();
      return c.json(updated);
    } catch (err) {
      if (err instanceof CommandError) throw err;
      return fail(c, 400, "update_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/plugins/:name/toggle", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ disabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide disabled boolean");
    try {
      const updated = host.libraryPlugins.toggle(c.req.param("name"), body.data.disabled);
      host.onLibraryChanged();
      return c.json(updated);
    } catch (err) {
      return fail(c, 404, "not_found", err instanceof Error ? err.message : String(err));
    }
  });

  app.delete("/api/library/plugins/:name", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const res = host.libraryPlugins.remove(c.req.param("name"));
    host.onLibraryChanged();
    return c.json(res);
  });

  app.post("/api/library/packages/:id/export", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        outDir: z.string().trim().min(1),
        bundleDependencies: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide export directory path outDir");
    try {
      return c.json(
        host.skillsSource.exportLibraryPackage(c.req.param("id"), body.data.outDir, {
          ...(body.data.bundleDependencies ? { bundleDependencies: true } : {}),
          catalog: host.libraryCatalog,
        }),
      );
    } catch (err) {
      return fail(c, 400, "export_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryPackageExportCatalog, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        kind: z.enum(["skill", "profile", "suite"]),
        name: z.string().trim().min(1),
        outDir: z.string().trim().min(1),
        bundleDependencies: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide kind, name, and outDir");
    try {
      return c.json(
        host.skillsSource.exportCatalogPackage({
          kind: body.data.kind,
          name: body.data.name,
          outDir: body.data.outDir,
          ...(body.data.bundleDependencies ? { bundleDependencies: true } : {}),
          catalog: host.libraryCatalog,
        }),
      );
    } catch (err) {
      return fail(c, 400, "export_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryPackageImport, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z.object({ dirPath: z.string().trim().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide package directory path dirPath");
    try {
      const knownProfileNames = new Set(host.libraryCatalog.listProfiles().map((p) => p.name));
      const res = host.skillsSource.importLibraryPackage(body.data.dirPath, { knownProfileNames });
      host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "import_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryPackagesProbe, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        source: z.string().trim().min(1),
        kinds: z.array(z.enum(["skill", "profile", "suite"])).optional(),
        operationId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success)
      return fail(c, 400, "invalid", "Provide package source (GitHub owner/repo, Git URL, or local directory)");
    try {
      const knownProfileNames = new Set(host.libraryCatalog.listProfiles().map((p) => p.name));
      const res = await host.skillsSource.probePackageSource(body.data.source, {
        ...(body.data.kinds?.length ? { kinds: body.data.kinds } : {}),
        knownProfileNames,
        operationId: body.data.operationId,
        signal: c.req.raw.signal,
      });
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "probe_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post(Routes.libraryPackagesInstall, async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = z
      .object({
        source: z.string().trim().min(1),
        kinds: z.array(z.enum(["skill", "profile", "suite"])).optional(),
        subpaths: z.array(z.string()).optional(),
        initialTargets: z.array(PackageInitialTargets).max(256).optional(),
        replaceExisting: z.boolean().optional(),
        skipCache: z.boolean().optional(),
        operationId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Provide package source to install");
    try {
      const knownProfileNames = new Set(host.libraryCatalog.listProfiles().map((p) => p.name));
      const knownSkillNames = new Set(host.libraryCatalog.listSkills().map((s) => s.name));
      const res = await host.skillsSource.installPackageFromSource({
        ...(body.data.initialTargets?.length ? { initialTargets: body.data.initialTargets } : {}),
        source: body.data.source,
        ...(body.data.kinds?.length ? { kinds: body.data.kinds } : {}),
        ...(body.data.subpaths?.length ? { subpaths: body.data.subpaths } : {}),
        ...(body.data.replaceExisting !== undefined ? { replaceExisting: body.data.replaceExisting } : {}),
        ...(body.data.skipCache !== undefined ? { skipCache: body.data.skipCache } : {}),
        knownProfileNames,
        knownSkillNames,
        operationId: body.data.operationId,
        signal: c.req.raw.signal,
      });
      if (res.installed.length > 0) host.onLibraryChanged();
      return c.json(res);
    } catch (err) {
      return fail(c, 400, "install_failed", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/library/hooks/:id/test", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const entry = host.repo.libraryEntry(c.req.param("id"));
    if (!entry || entry.resource.kind !== "hook") {
      return fail(c, 404, "not_found", "Hook entry not found");
    }
    const body = z
      .object({ workspaceId: z.string().min(1).optional() })
      .safeParse(await c.req.json().catch(() => ({})));
    const ws = body.success && body.data.workspaceId ? host.repo.workspace(body.data.workspaceId) : null;
    const cwd = ws && !ws.unavailable ? ws.path : host.config.personalDir;
    const result = await runHookDryRun(entry.resource, cwd);
    return c.json(result);
  });

  const blockTarget = z.object({ file: z.string().trim().min(1).max(120), executor: ExecutorId });
  app.get("/api/workspaces/:id/agent-files/write-block", (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const ws = host.repo.workspace(c.req.param("id"));
    if (!ws || ws.unavailable || ws.archived) return fail(c, 404, "not_found", "Available workspace not found");
    const query = blockTarget.safeParse(c.req.query());
    if (!query.success) return fail(c, 400, "invalid", "Invalid instruction preview target");
    c.header("cache-control", "no-store");
    try {
      return c.json(prepareInstructionWrite(host.libraryCatalog, ws, query.data));
    } catch (err) {
      return fail(c, 400, "invalid", err instanceof Error ? err.message : String(err));
    }
  });

  app.post("/api/workspaces/:id/agent-files/write-block", async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const body = blockTarget
      .extend({
        version: z
          .string()
          .regex(/^sha256:[0-9a-f]{64}$/)
          .optional(),
        addToGitExclude: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "invalid", "Invalid instruction write target");
    const ws = host.repo.workspace(c.req.param("id"));
    if (!ws || ws.unavailable || ws.archived) return fail(c, 404, "not_found", "Available workspace not found");
    let written: ReturnType<typeof writeReviewedInstructions>;
    try {
      written = writeReviewedInstructions(host.repo, host.libraryCatalog, host.nativeSync.backups, ws, body.data);
    } catch (err) {
      if (err instanceof InstructionWriteError)
        return fail(c, err.code === "preview_changed" ? 409 : 400, err.code, err.message);
      return fail(c, 400, "write_block_failed", err instanceof Error ? err.message : String(err));
    }
    const { existed, bytes } = written;
    host.projectSync.dismissFile(ws.id, body.data.file);
    let excluded = false;
    if (!existed && body.data.addToGitExclude) {
      const gitExclude = join(ws.git?.gitCommonDir ?? join(ws.path, ".git"), "info", "exclude");
      try {
        if (existsSync(dirname(gitExclude))) {
          const curEx = existsSync(gitExclude) ? readFileSync(gitExclude, "utf8") : "";
          const normPath = body.data.file.replaceAll("\\", "/");
          if (!curEx.split(/\r?\n/).some((line) => line.trim() === normPath)) {
            writeFileSync(gitExclude, `${curEx.trimEnd()}\n${normPath}\n`, "utf8");
          }
          excluded = true;
        }
      } catch {
        // non-fatal
      }
    }
    host.caches.invalidateWorkspace(ws.path);
    invalidateChangesCache(ws.path);
    host.workspaceWatcher.acknowledgeMutation(ws.id);
    repo.delta({ type: "workspace.changes.dirty", workspaceId: ws.id, reason: "file_api", at: Date.now() });
    return c.json({ path: body.data.file, existed, excluded, bytes });
  });

  // ── workspace locate, host directory browse, worktrees & diff/conflict probes ──
  const HOST_FS_MAX_ENTRIES = 200;
  const isGitDir = async (dirPath: string): Promise<boolean> => {
    try {
      await access(join(dirPath, ".git"));
      return true;
    } catch {
      return false;
    }
  };

  app.get(Routes.hostDirs, async (c) => {
    c.header("cache-control", "no-store");
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") {
      return fail(c, 403, "agent_scope_forbidden", "Agent token cannot browse Host directories");
    }
    const grant = grantOf(c);
    const showHidden = c.req.query("showHidden") === "1";
    const rawQuery = c.req.query("path")?.trim() ?? "";

    if (grant) {
      if (grant.scope !== "full" || !grant.capabilities.includes("admin")) {
        return fail(c, 403, "forbidden", "This device does not have Host directory browsing permission");
      }
    }

    const home = await realpath(homedir()).catch(() => homedir());
    const expandInput = (input: string): string => {
      if (!input) return home ?? process.cwd();
      if (home && (input === "~" || input.startsWith("~/") || input.startsWith(`~${sep}`))) {
        return join(home, input.slice(1));
      }
      return input;
    };

    const candidate = expandInput(rawQuery);
    let resolved: string;
    try {
      resolved = await realpath(candidate);
      const info = await stat(resolved);
      if (!info.isDirectory()) return fail(c, 400, "not_a_directory", "Target path is not a directory");
    } catch {
      return fail(c, 404, "not_found", "Directory not found or inaccessible");
    }

    let rawEntries: Dirent[];
    try {
      rawEntries = await readdir(resolved, { withFileTypes: true });
    } catch {
      return fail(c, 403, "forbidden", "Unable to read directory");
    }

    const candidates: Array<{ name: string; path: string }> = [];
    for (const dirent of rawEntries) {
      const name = String(dirent.name);
      if (!showHidden && name.startsWith(".")) continue;
      const fullPath = join(resolved, name);
      if (dirent.isDirectory()) {
        candidates.push({ name, path: fullPath });
      } else if (dirent.isSymbolicLink()) {
        try {
          const realChild = await realpath(fullPath);
          const childStat = await stat(realChild);
          if (!childStat.isDirectory()) continue;
          candidates.push({ name, path: realChild });
        } catch {
          // Skip broken or unreadable symlinks
        }
      }
    }

    candidates.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    const truncated = candidates.length > HOST_FS_MAX_ENTRIES;
    const sliced = truncated ? candidates.slice(0, HOST_FS_MAX_ENTRIES) : candidates;
    const entries = await Promise.all(
      sliced.map(async (entry) => ({
        name: entry.name,
        path: entry.path,
        isGitRepo: await isGitDir(entry.path),
      })),
    );

    const parentCandidate = dirname(resolved);
    const parent: string | null = parentCandidate !== resolved ? parentCandidate : null;

    return c.json({
      path: resolved,
      parent,
      home,
      entries,
      truncated,
    });
  });

  app.post(Routes.hostFsScan, limitBody(CONTROL_BODY_BYTES), async (c) => {
    c.header("cache-control", "no-store");
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "agent_scope_forbidden", "Root folder scanning is restricted to Host operators");
    }
    const grant = grantOf(c);
    if (grant && (grant.scope !== "full" || !grant.capabilities.includes("admin"))) {
      return fail(c, 403, "forbidden", "This device does not have Host workspace registration permission");
    }
    const input = z
      .object({
        path: z.string().trim().min(1).max(4096),
        maxDepth: z.union([z.literal(1), z.literal(2)]).optional(),
        includeHidden: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Provide a valid root folder path");
    const home = await realpath(homedir()).catch(() => homedir());
    const raw = input.data.path;
    const expanded =
      home && (raw === "~" || raw.startsWith("~/") || raw.startsWith(`~${sep}`)) ? join(home, raw.slice(1)) : raw;
    return c.json(
      host.worktrees.scanRoot(expanded, {
        ...(input.data.maxDepth ? { maxDepth: input.data.maxDepth } : {}),
        ...(input.data.includeHidden !== undefined ? { includeHidden: input.data.includeHidden } : {}),
      }),
    );
  });

  app.get(Routes.githubRepos, async (c) => {
    c.header("cache-control", "no-store");
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "agent_scope_forbidden", "GitHub repository listing is restricted to Host operators");
    }
    const grant = grantOf(c);
    if (grant && (grant.scope !== "full" || !grant.capabilities.includes("admin"))) {
      return fail(c, 403, "forbidden", "This device does not have Host workspace registration permission");
    }
    const query = c.req.query("query") ?? undefined;
    const limitRaw = Number.parseInt(c.req.query("limit") ?? "30", 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(limitRaw, 100)) : 30;
    return c.json(
      await withGitAbortSignal(c.req.raw.signal, () =>
        host.worktrees.listGitHubRepos({ ...(query ? { query } : {}), limit }),
      ),
    );
  });

  app.get(Routes.gitCloneStatus, (c) => {
    c.header("cache-control", "no-store");
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "agent_scope_forbidden", "Git clone status is restricted to Host operators");
    }
    const grant = grantOf(c);
    const operations = host.gitClones.list().filter((op) => {
      if (!grant) return true;
      return visibleEvent(host, grant, op);
    });
    return c.json({ operations });
  });

  app.post(Routes.gitCloneCancel, async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "agent_scope_forbidden", "Cancelling Git clones is restricted to Host operators");
    }
    const body = z
      .object({
        operationId: z.string().trim().min(1).max(128).optional(),
        commandId: z.string().trim().min(1).max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success || (!body.data.operationId && !body.data.commandId)) {
      return fail(c, 400, "invalid", "Provide operationId or commandId");
    }
    const lookupId = body.data.operationId ?? body.data.commandId ?? "";
    const targetOp = host.gitClones.get(lookupId);
    const grant = grantOf(c);
    if (grant) {
      if (targetOp) {
        if (targetOp.scope === "workspace") {
          if (grant.scope !== "full" || !grant.capabilities.includes("admin")) {
            return fail(c, 403, "forbidden", "Device grant cannot cancel workspace clone operations");
          }
        } else if (!grant.capabilities.includes("operate") && !grant.capabilities.includes("admin")) {
          return fail(c, 403, "forbidden", "Device grant requires operate permission");
        }
      } else if (!grant.capabilities.includes("operate") && !grant.capabilities.includes("admin")) {
        return fail(c, 403, "forbidden", "Device grant requires operate permission");
      }
    }
    const cancelled = host.gitClones.cancel(lookupId);
    return c.json({ cancelled });
  });

  app.get(Routes.workspaceLocate, (c) => {
    const rawPath = c.req.query("path") ?? process.cwd();
    const located = host.worktrees.locate(rawPath);
    const grant = grantOf(c);
    const ap = agentPrincipalOf(c);
    if (located.matchedWorkspace && !allowedWorkspace(c, host, located.matchedWorkspace.id)) {
      return fail(c, 403, "forbidden", "Workspace is outside current authorization scope");
    }
    if (!located.matchedWorkspace) {
      if (grant && grant.scope !== "full") {
        return fail(c, 403, "forbidden", "Path is outside current authorization scope");
      }
      if (ap) {
        if (
          located.unregisteredWorktree &&
          !host.agentAccess.workspaceVisible(ap, located.unregisteredWorktree.primaryWorkspaceId)
        ) {
          located.unregisteredWorktree = null;
          located.git = null;
          located.branch = null;
          located.worktree = false;
          located.relativePath = null;
          located.siblingWorktrees = [];
        }
      }
    }
    located.siblingWorktrees = located.siblingWorktrees.filter(
      (s) => !s.workspaceId || allowedWorkspace(c, host, s.workspaceId),
    );
    return c.json(located);
  });

  app.get("/api/workspaces/:id/worktrees", async (c) => {
    const id = c.req.param("id");
    if (!allowedWorkspace(c, host, id)) return fail(c, 404, "not_found", "Workspace not found");
    return c.json(await withGitAbortSignal(c.req.raw.signal, () => host.worktrees.listWorktrees(id)));
  });

  app.get("/api/workspaces/:id/worktree-bootstrap", async (c) => {
    const id = c.req.param("id");
    if (!allowedWorkspace(c, host, id)) return fail(c, 404, "not_found", "Workspace not found");
    return c.json(host.worktrees.inspectBootstrap(id));
  });

  app.get("/api/workspaces/:id/git/branches", async (c) => {
    const id = c.req.param("id");
    if (!allowedWorkspace(c, host, id)) return fail(c, 404, "not_found", "Workspace not found");
    return c.json(await withGitAbortSignal(c.req.raw.signal, () => host.worktrees.getGitBranches(id)));
  });

  app.get("/api/workspaces/:id/git/pr-status", async (c) => {
    const id = c.req.param("id");
    if (!allowedWorkspace(c, host, id)) return fail(c, 404, "not_found", "Workspace not found");
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    return c.json(
      await withGitAbortSignal(c.req.raw.signal, () => host.worktrees.getPrStatus(id, { forceRefresh: refresh })),
    );
  });

  app.get(Routes.worktreeDiscovery, (c) => {
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const ap = agentPrincipalOf(c);
    const projectId = c.req.query("projectId")?.trim() || null;
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const canAutoAdopt = refresh && !ap && (!g || g.capabilities.includes("operate"));

    const canSeeProject = (pid: string): boolean => {
      if (g && !visibleProject(host, g, pid)) return false;
      if (ap) {
        return host.agentAccess.projectVisible(ap, pid);
      }
      return true;
    };

    if (projectId) {
      if (!canSeeProject(projectId)) return fail(c, 404, "not_found", "Project not found");
      const one = host.worktreeDiscovery.scanProject(projectId, { refresh, runAutoAdopt: canAutoAdopt });
      const payload = {
        settings: repo.worktreeDiscoverySettings(),
        projects: [one],
        scannedAt: one.scannedAt,
        scanDurationMs: one.scanDurationMs,
      };
      return refresh ? c.json(payload) : jsonWithEtag(c, payload);
    }

    const visibleIds = repo
      .projects()
      .filter((p) => !p.personal && canSeeProject(p.id))
      .map((p) => p.id);
    const payload = host.worktreeDiscovery.scanAll({
      projectIds: visibleIds,
      refresh,
      runAutoAdopt: canAutoAdopt,
    });
    return refresh ? c.json(payload) : jsonWithEtag(c, payload);
  });

  app.get(Routes.worktreeDiff, async (c) => {
    const base = c.req.query("base") ?? "";
    const target = c.req.query("target") ?? "";
    if (!base || !target) return fail(c, 400, "bad_request", "Provide base and target workspace IDs");
    if (!allowedWorkspace(c, host, base) || !allowedWorkspace(c, host, target)) {
      return fail(c, 403, "forbidden", "Worktree is outside current authorization scope");
    }
    const mode = c.req.query("mode") === "two-dot" ? "two-dot" : "three-dot";
    const statOnly = c.req.query("statOnly") === "1" || c.req.query("stat") === "1";
    const includeFirstPatch = statOnly && c.req.query("includeFirstPatch") === "1";
    const filePath = c.req.query("path") || undefined;
    const diffResult = await withGitAbortSignal(c.req.raw.signal, () =>
      host.worktrees.diffWorktrees({
        baseWorkspaceId: base,
        targetWorkspaceId: target,
        mode,
        statOnly,
        ...(filePath ? { path: filePath } : {}),
      }),
    );
    if (includeFirstPatch && !filePath && diffResult.files.length > 0) {
      const firstPath = diffResult.files[0]?.path;
      if (firstPath) {
        const firstPatchResult = await withGitAbortSignal(c.req.raw.signal, () =>
          host.worktrees.diffWorktrees({
            baseWorkspaceId: base,
            targetWorkspaceId: target,
            mode,
            statOnly: false,
            path: firstPath,
          }),
        ).catch(() => null);
        if (firstPatchResult) {
          return c.json({
            ...diffResult,
            firstPatchPath: firstPath,
            patch: firstPatchResult.patch,
          });
        }
      }
    }
    return c.json(diffResult);
  });

  app.post(Routes.worktreeCheckConflicts, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = z
      .object({ sourceWorkspaceId: z.string().min(1), targetWorkspaceId: z.string().min(1) })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Provide sourceWorkspaceId and targetWorkspaceId");
    if (
      !allowedWorkspace(c, host, input.data.sourceWorkspaceId) ||
      !allowedWorkspace(c, host, input.data.targetWorkspaceId)
    ) {
      return fail(c, 403, "forbidden", "Worktree is outside current authorization scope");
    }
    return c.json(
      await withGitAbortSignal(c.req.raw.signal, () =>
        host.worktrees.checkConflicts(input.data.sourceWorkspaceId, input.data.targetWorkspaceId),
      ),
    );
  });

  // ── orchestration, graph & search queries ──
  app.get(Routes.launchResolution, (c) => {
    const { workspaceId, executor, surface, ...options } = c.req.query();
    if (!workspaceId || !allowedWorkspace(c, host, workspaceId) || !repo.workspace(workspaceId))
      return fail(c, 404, "not_found", "Workspace unavailable");
    const mode = LaunchSurface.safeParse(surface);
    const input = LaunchOptions.safeParse(options);
    if (!mode.success || !input.success) return fail(c, 400, "invalid", "Unsupported launch request");
    if (mode.data.startsWith("companion") && !settingsActor(c).operator)
      return fail(c, 403, "human_only", "Operator required");
    const principal = agentPrincipalOf(c);
    const parent = input.data.fromAgent ? repo.agent(input.data.fromAgent) : null;
    if (
      input.data.fromAgent &&
      (!parent ||
        !allowedWorkspace(c, host, parent.workspaceId) ||
        (principal && !host.agentAccess.agentVisible(principal, parent.id)))
    )
      return fail(c, 404, "not_found", "Source Agent unavailable");
    c.header("cache-control", "no-store");
    return c.json(previewLaunch(host, workspaceId, executor, mode.data, input.data, parent, principal ?? null));
  });

  app.post("/api/agents/:id/identity", limitBody(4096), async (c) => {
    if (!settingsActor(c).operator) return fail(c, 403, "human_only", "Local operator required");
    const agent = repo.agent(c.req.param("id"));
    if (!agent) return fail(c, 404, "not_found", "Agent not found");
    const input = IdentityRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "invalid", "Invalid identity request");
    c.header("cache-control", "no-store");
    return c.json(sessionIdentity(repo, host.runtime, agent, input.data, host.authResolver));
  });
  app.get("/api/agents/:id/config", (c) => {
    const id = c.req.param("id"),
      agent = repo.agent(id),
      principal = agentPrincipalOf(c);
    if (
      !agent ||
      !allowedWorkspace(c, host, agent.workspaceId) ||
      (principal && !host.agentAccess.agentVisible(principal, id))
    )
      return fail(c, 404, "not_found", "Agent not found");
    c.header("cache-control", "no-store");
    return c.json(sessionConfig(repo, agent, host.runtime.hasActiveTurn(id)));
  });
  app.get("/api/agents/:id/context", (c) => {
    const id = c.req.param("id");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    return c.json(host.orchestration.agentContext(id));
  });

  app.get("/api/agents/:id/context-detail", (c) => {
    const id = c.req.param("id");
    const agent = repo.agent(id);
    if (!agent) return fail(c, 404, "not_found", "Agent not found");
    const ap = agentPrincipalOf(c);
    if (ap) {
      if (!host.agentAccess.agentVisible(ap, id)) {
        return fail(c, 403, "agent_scope_forbidden", "Access denied for this Agent's context detail");
      }
    } else if (!allowedWorkspace(c, host, agent.workspaceId)) {
      return fail(c, 404, "not_found", "Agent not found");
    }
    return c.json(host.orchestration.agentContextDetail(id));
  });

  app.post("/api/agents/:id/warm", (c) => {
    if (agentPrincipalOf(c)) return fail(c, 403, "agent_scope_forbidden", "Session prewarm is reserved for client UIs");
    const id = c.req.param("id");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    return c.json(host.runtime.prewarm(id), 202);
  });

  app.get("/api/agents/:id/context-bundle", (c) => {
    const id = c.req.param("id");
    const agent = repo.agent(id);
    if (!agent) return fail(c, 404, "not_found", "Agent not found");
    const ap = agentPrincipalOf(c);
    if (ap) {
      if (!host.agentAccess.agentVisible(ap, id)) {
        return fail(c, 403, "agent_scope_forbidden", "Access denied for this Agent's context bundle");
      }
    } else if (!allowedWorkspace(c, host, agent.workspaceId)) {
      return fail(c, 404, "not_found", "Agent not found");
    }
    const upToTurnId = c.req.query("upToTurnId")?.trim() || null;
    const presetRaw = c.req.query("preset")?.trim();
    let preset: ContextCarryPreset = "standard";
    if (presetRaw) {
      const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
      if (!parsedPreset.success) {
        return fail(c, 400, "invalid", "Invalid context preset; expected compact, standard, or full");
      }
      preset = parsedPreset.data;
    }
    const targetExecutor = c.req.query("targetExecutor")?.trim() || null;
    const targetModel = c.req.query("targetModel")?.trim() || null;
    const targetWindowRaw = c.req.query("targetContextWindow")?.trim();
    const parsedWindow =
      targetWindowRaw !== undefined && targetWindowRaw !== "" ? Number.parseInt(targetWindowRaw, 10) : undefined;
    const hasExplicitTarget = Boolean(targetExecutor || targetModel);
    const targetContextWindow =
      parsedWindow !== undefined && Number.isFinite(parsedWindow) && parsedWindow > 0
        ? parsedWindow
        : hasExplicitTarget &&
            (!targetExecutor || targetExecutor === agent.executor) &&
            (!targetModel || targetModel === agent.model)
          ? (agent.lastContextUsage?.contextWindow ?? agent.usage?.contextWindow ?? null)
          : null;
    const ws = repo.workspace(agent.workspaceId);
    const bundle = buildCarriedContextBundle({
      agent,
      workspace: ws,
      turns: repo.turns(agent.id),
      items: host.runtimeItems(agent.id),
      upToTurnId,
      preset,
      targetContextWindow,
    });
    c.header("cache-control", "no-store");
    return c.json(bundle);
  });

  const isNodeVisible = (
    c: Context<HostEnv>,
    node: { hostId: string; agentId: string | null; workspaceId: string },
  ): boolean => {
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return true;
    if (node.hostId !== host.hostId) {
      if (ap) return ap.allowedPeerHostIds.includes(node.hostId);
      if (cp) return cp.allowCrossHostDelegation;
      return true;
    }
    if (node.agentId) {
      if (ap) return host.agentAccess.agentVisible(ap, node.agentId);
      if (cp) return host.agentAccess.companionAgentVisible(cp, node.agentId);
      if (dg) return visibleAgent(host, dg, node.agentId);
    }
    return allowedWorkspace(c, host, node.workspaceId);
  };

  const filterGraphTree = <T extends { hostId: string; agentId: string | null; workspaceId: string; children: T[] }>(
    c: Context<HostEnv>,
    nodes: readonly T[],
  ): T[] => {
    const out: T[] = [];
    for (const node of nodes) {
      const children = filterGraphTree(c, node.children);
      if (isNodeVisible(c, node)) {
        out.push({ ...node, children });
      } else if (children.length > 0) {
        out.push(...children);
      }
    }
    return out;
  };

  app.get(Routes.graphTree, (c) => {
    const root = c.req.query("root") || undefined;
    const depthRaw = c.req.query("depth");
    const maxDepth = depthRaw ? Number.parseInt(depthRaw, 10) : undefined;
    const includeArchived = c.req.query("includeArchived") === "1";
    const tree = host.orchestration.graphTree({
      ...(root ? { root } : {}),
      ...(maxDepth !== undefined && Number.isFinite(maxDepth) ? { maxDepth } : {}),
      includeArchived,
    });
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return c.json(tree);
    return c.json({
      ...tree,
      children: filterGraphTree(c, tree.children),
    });
  });

  app.get("/api/orchestration/graph/dag/:coordinationId", (c) => {
    const dag = host.orchestration.graphDag(c.req.param("coordinationId"));
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return c.json(dag);
    const nodes = dag.nodes.filter((n) => isNodeVisible(c, n));
    const visibleIds = new Set(nodes.map((n) => n.id));
    const edges = dag.edges.filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to));
    return c.json({
      ...dag,
      nodes,
      edges,
      criticalPathIds: dag.criticalPathIds.filter((id) => visibleIds.has(id)),
      blockingNodeIds: dag.blockingNodeIds.filter((id) => visibleIds.has(id)),
    });
  });

  app.get("/api/orchestration/graph/lineage/:agentId", (c) => {
    const id = c.req.param("agentId");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    const lineage = host.orchestration.graphLineage(id);
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return c.json(lineage);
    return c.json({
      ...lineage,
      ancestors: lineage.ancestors.filter((n) => isNodeVisible(c, n)),
      siblings: lineage.siblings.filter((n) => isNodeVisible(c, n)),
      descendants: lineage.descendants.filter((n) => isNodeVisible(c, n)),
      openQuestions: lineage.openQuestions.filter(
        (q) =>
          isNodeVisible(c, {
            hostId: q.fromAgent.hostId,
            agentId: q.fromAgent.agentId,
            workspaceId: q.fromAgent.workspaceId,
          }) ||
          isNodeVisible(c, {
            hostId: q.toAgent.hostId,
            agentId: q.toAgent.agentId,
            workspaceId: q.toAgent.workspaceId,
          }),
      ),
    });
  });

  app.get(Routes.graphImpact, (c) => {
    const targetKind = c.req.query("targetKind") === "workspace" ? "workspace" : "agent";
    const targetId = c.req.query("targetId") ?? "";
    if (!targetId) return fail(c, 400, "bad_request", "Provide targetId");
    if (targetKind === "workspace") {
      if (!allowedWorkspace(c, host, targetId)) return fail(c, 404, "not_found", "Workspace not found");
    } else {
      const targetAgent = repo.agent(targetId);
      if (!targetAgent || !allowedWorkspace(c, host, targetAgent.workspaceId)) {
        return fail(c, 404, "not_found", "Agent not found");
      }
    }
    const impact = host.orchestration.graphImpact(targetKind, targetId);
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return c.json(impact);
    return c.json({
      ...impact,
      activeAgents: impact.activeAgents.filter((n) => isNodeVisible(c, n)),
      activeAssignments: impact.activeAssignments.filter((a) =>
        isNodeVisible(c, {
          hostId: a.targetHostId,
          agentId: a.toAgent?.agentId ?? null,
          workspaceId: a.targetWorkspaceId,
        }),
      ),
      waitingDownstream: impact.waitingDownstream.filter((a) =>
        isNodeVisible(c, {
          hostId: a.targetHostId,
          agentId: a.toAgent?.agentId ?? null,
          workspaceId: a.targetWorkspaceId,
        }),
      ),
    });
  });

  app.get(Routes.orchestrationReports, (c) => {
    const reportId = c.req.query("reportId") || undefined;
    const agentId = c.req.query("agentId") || undefined;
    const assignmentId = c.req.query("assignmentId") || undefined;
    const coordinationId = c.req.query("coordinationId") || undefined;
    const recursive = c.req.query("recursive") === "1";
    const reports = host.orchestration.listReports({
      ...(reportId ? { reportId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(assignmentId ? { assignmentId } : {}),
      ...(coordinationId ? { coordinationId } : {}),
      recursive,
    });
    const device = grantOf(c);
    const agent = agentPrincipalOf(c);
    const companion = companionPrincipalOf(c);
    if (companion)
      return c.json(visibleReports(reports, (id) => host.agentAccess.companionAgentVisible(companion, id)));
    if (device) return c.json(visibleReports(reports, (id) => visibleAgent(host, device, id)));
    if (agent)
      return c.json(visibleReports(reports, (id) => host.agentAccess.agentVisible(agent, id), agent.rootAgentId));
    return c.json(reports);
  });

  app.get(Routes.orchestrationQuestions, (c) => {
    const agentId = c.req.query("agentId") || undefined;
    const coordinationId = c.req.query("coordinationId") || undefined;
    const statusRaw = c.req.query("status");
    const status =
      statusRaw === "open" || statusRaw === "answered" || statusRaw === "cancelled" || statusRaw === "expired"
        ? statusRaw
        : undefined;
    const questions = host.orchestration.listCrossQuestions({
      ...(agentId ? { agentId } : {}),
      ...(coordinationId ? { coordinationId } : {}),
      ...(status ? { status } : {}),
    });
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    if (!ap && !dg && !cp) return c.json(questions);
    return c.json(
      questions.filter(
        (q) =>
          isNodeVisible(c, {
            hostId: q.fromAgent.hostId,
            agentId: q.fromAgent.agentId,
            workspaceId: q.fromAgent.workspaceId,
          }) ||
          isNodeVisible(c, {
            hostId: q.toAgent.hostId,
            agentId: q.toAgent.agentId,
            workspaceId: q.toAgent.workspaceId,
          }),
      ),
    );
  });

  app.get(Routes.searchAgents, (c) => {
    const q = c.req.query("q") ?? "";
    const workspaceId = c.req.query("workspaceId") || undefined;
    const projectId = c.req.query("projectId") || undefined;
    const state = c.req.query("state") || undefined;
    const attention = c.req.query("attention") || undefined;
    const executor = c.req.query("executor") || undefined;
    const includeArchivedRaw = c.req.query("includeArchived");
    const includeArchived = includeArchivedRaw === "1" || includeArchivedRaw === "true";
    const includeMessagesRaw = c.req.query("includeMessages");
    const includeMessages = includeMessagesRaw === "0" || includeMessagesRaw === "false" ? false : q.trim().length > 0;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
    const ap = agentPrincipalOf(c);
    const dg = grantOf(c);
    const cp = companionPrincipalOf(c);
    const hits = host.orchestration.searchAgents({
      q,
      ...(workspaceId ? { workspaceId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(state ? { state } : {}),
      ...(attention ? { attention } : {}),
      ...(executor ? { executor } : {}),
      includeArchived,
      includeMessages,
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    });
    const scoped = cp
      ? hits.filter((h) => host.agentAccess.companionAgentVisible(cp, h.agentId))
      : ap
        ? hits.filter((h) => host.agentAccess.agentVisible(ap, h.agentId))
        : dg
          ? hits.filter((h) => visibleWorkspace(host, dg, h.workspaceId))
          : hits;
    return c.json(scoped);
  });

  app.post(Routes.schedulingRecommend, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = z
      .object({
        executor: z.string().optional(),
        preferredHostId: z.string().optional(),
        tags: z.array(z.string()).optional(),
        allowedPeerHostIds: z.array(z.string()).optional(),
        workspaceId: z.string().optional(),
      })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid scheduling advice parameters");
    return c.json(
      host.peers.recommend({
        ...(input.data.executor ? { executor: input.data.executor } : {}),
        ...(input.data.preferredHostId ? { preferredHostId: input.data.preferredHostId } : {}),
        ...(input.data.tags ? { tags: input.data.tags } : {}),
        ...(input.data.allowedPeerHostIds ? { allowedPeerHostIds: input.data.allowedPeerHostIds } : {}),
        ...(input.data.workspaceId ? { workspaceId: input.data.workspaceId } : {}),
      }),
    );
  });

  // ── operator-only Peer Host management ──
  app.get(PeerHostRoutes.list, (c) => c.json(host.peers.list()));
  app.post(PeerHostRoutes.inspect, limitBody(32 * 1024), async (c) => {
    const input = z.object({ invitation: z.string().min(1) }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Provide a valid Peer Host invitation");
    return c.json(await host.peers.inspectInvitation(input.data.invitation));
  });
  app.post(PeerHostRoutes.list, limitBody(32 * 1024), async (c) => {
    const input = z
      .object({ invitation: z.string().min(1), alias: z.string().max(64).optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Provide a valid Peer Host invitation");
    return c.json(
      await host.peers.addPeer({
        invitation: input.data.invitation,
        ...(input.data.alias ? { alias: input.data.alias } : {}),
      }),
    );
  });
  app.delete(`${PeerHostRoutes.list}/:id`, (c) =>
    host.peers.removePeer(c.req.param("id")) ? c.json({ ok: true }) : fail(c, 404, "not_found", "Peer Host not found"),
  );
  app.post(`${PeerHostRoutes.list}/:id/enable`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = z.object({ enabled: z.boolean() }).safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Provide an enabled boolean");
    return c.json(host.peers.setEnabled(c.req.param("id"), input.data.enabled));
  });
  app.post(`${PeerHostRoutes.list}/:id/test`, async (c) => c.json(await host.peers.testPeer(c.req.param("id"))));
  app.get(HostExtensionsRoute, async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await host.extensions.list());
  });
  // ── operator-only System Environment Doctor, CLI PATH & Managed Runtime installation ──
  app.get(SystemDoctorRoutes.doctor, async (c) => {
    await host.eventLoopMonitor.prepareDiagnostics();
    const fresh = c.req.query("fresh") === "1" || c.req.query("fresh") === "true";
    const cliOpts = host.cliInstallOptions();
    const report = await buildDoctorReport({
      runtimeManager: host.runtimeManager,
      dataDir: host.config.dataDir,
      vaultSecurityLevel: host.vault.securityLevel,
      profileCatalog: host.profileCatalog,
      ...(cliOpts.home ? { home: cliOpts.home } : {}),
      ...(cliOpts.installDir ? { cliInstallDir: cliOpts.installDir } : {}),
      env: host.runtimeManager.resolveEnv(cliOpts.env),
      cliStatus: host.getCliInstallStatus(fresh),
      fresh,
      signal: c.req.raw.signal,
      extraChecks: [
        ...host.health.toDoctorChecks(),
        host.terminals.toDoctorCheck(),
        host.agentHolderDoctorCheck(),
        host.eventLoopMonitor.toDoctorCheck(),
      ],
    });
    return c.json(report);
  });
  app.get("/api/health", (c) => {
    c.header("cache-control", "no-store");
    return c.json({
      ok: true,
      hostId: host.hostId,
      instanceId: host.identity.identity.instanceId,
      seq: repo.lastSeq(),
      uptimeSec: Math.round(process.uptime()),
    });
  });
  app.get("/api/runtime/telemetry", async (c) => {
    c.header("cache-control", "no-store");
    await host.eventLoopMonitor.prepareDiagnostics();
    const sample = await host.resourceTelemetry.sampleNow();
    const includeHistory = c.req.query("history") === "1" || c.req.query("history") === "true";
    return c.json({
      sample,
      ...(includeHistory ? { history: host.resourceTelemetry.getHistory() } : {}),
      stats: host.resourceTelemetry.getHistoryStats(),
    });
  });
  const serviceProxyReadAccess = (c: Context<HostEnv>, workspaceId: string): boolean => {
    const grant = grantOf(c);
    if (grant) return grant.capabilities.includes("read") && visibleWorkspace(host, grant, workspaceId);
    const ap = agentPrincipalOf(c);
    if (ap) return host.agentAccess.workspaceVisible(ap, workspaceId);
    if (companionPrincipalOf(c)) return false;
    return true;
  };
  const serviceProxyWriteAccess = (c: Context<HostEnv>, workspaceId: string): boolean => {
    const grant = grantOf(c);
    if (grant) return grant.capabilities.includes("operate") && usableWorkspace(host, grant, workspaceId);
    const ap = agentPrincipalOf(c);
    if (ap) return host.agentAccess.canMutateWorkspace(ap) && host.agentAccess.workspaceVisible(ap, workspaceId);
    if (companionPrincipalOf(c)) return false;
    return true;
  };
  app.get("/api/service-proxy/routes", (c) => {
    c.header("cache-control", "no-store");
    const workspaceId = c.req.query("workspaceId")?.trim() || undefined;
    if (workspaceId && !serviceProxyReadAccess(c, workspaceId)) {
      return fail(c, 404, "not_found", "Workspace not found");
    }
    const routes = host.serviceProxy.list(workspaceId).filter((r) => serviceProxyReadAccess(c, r.workspaceId));
    return c.json({ routes });
  });
  app.post("/api/service-proxy/routes", limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (relay) {
      return fail(c, 403, "forbidden", "Service proxy registration is local-host only");
    }
    const parsed = z
      .object({
        workspaceId: z.string().min(1),
        service: z.string().min(1).max(64),
        port: z.number().int().min(1).max(65535),
        branch: z.string().max(120).nullable().optional(),
        project: z.string().min(1).max(80).optional(),
        targetHost: z.enum(["127.0.0.1", "::1"]).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid service proxy route payload");
    const ws = repo.workspace(parsed.data.workspaceId);
    if (!ws || ws.archived || !serviceProxyWriteAccess(c, ws.id)) {
      return fail(c, 404, "not_found", "Workspace not found");
    }
    const project = repo.project(ws.projectId);
    try {
      const route = host.serviceProxy.register({
        workspaceId: ws.id,
        service: parsed.data.service,
        branch: parsed.data.branch !== undefined ? parsed.data.branch : (ws.branch ?? null),
        project: parsed.data.project ?? project?.name ?? ws.name,
        port: parsed.data.port,
        ...(parsed.data.targetHost ? { targetHost: parsed.data.targetHost } : {}),
      });
      return c.json({ ok: true, route }, 201);
    } catch (err) {
      if (err instanceof ServiceProxyError) {
        return fail(c, err.status as 400 | 409, err.code, err.message);
      }
      throw err;
    }
  });
  app.delete("/api/service-proxy/routes/:hostname", (c) => {
    if (relay) {
      return fail(c, 403, "forbidden", "Service proxy management is local-host only");
    }
    let hostname: string;
    try {
      hostname = decodeURIComponent(c.req.param("hostname"));
    } catch {
      return fail(c, 400, "bad_request", "Invalid service proxy hostname encoding");
    }
    const existing = host.serviceProxy.get(hostname);
    if (!existing || !serviceProxyWriteAccess(c, existing.workspaceId)) {
      return fail(c, 404, "not_found", "Service proxy route not found");
    }
    const removed = host.serviceProxy.unregister(hostname);
    if (!removed) return fail(c, 404, "not_found", "Service proxy route not found");
    return c.json({ ok: true, hostname });
  });
  app.get("/api/agents/:id/commands/:toolUseId/output", (c) => {
    c.header("cache-control", "no-store");
    const agentId = c.req.param("id");
    const toolUseId = c.req.param("toolUseId");
    const agent = repo.agent(agentId);
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Read capability required");
    }
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) {
      return fail(c, 404, "not_found", "Agent not found");
    }
    if (c.req.method === "HEAD") {
      return c.body(null, 200);
    }
    const wantStream = c.req.query("stream") === "1" || c.req.query("stream") === "true";
    if (!wantStream) {
      const snap = host.commandOutputs.snapshot(agentId, toolUseId);
      if (!snap) return fail(c, 404, "not_found", "Command output not active");
      return c.json(snap);
    }
    return streamSSE(c, async (stream) => {
      if (c.req.raw.signal.aborted) return;
      await new Promise<void>((resolveStream) => {
        let done = false;
        let initialized = false;
        let snapshotSeq = 0;
        const buffered: Array<{ type: "delta" | "complete"; seq: number; completed: boolean; payload: string }> = [];
        let keepalive: ReturnType<typeof setInterval> | null = null;
        let unwatchGrant: (() => void) | null = null;
        let unsub: (() => void) | null = null;

        const finish = () => {
          if (done) return;
          done = true;
          if (keepalive !== null) {
            clearInterval(keepalive);
            keepalive = null;
          }
          unwatchGrant?.();
          unwatchGrant = null;
          unsub?.();
          unsub = null;
          c.req.raw.signal.removeEventListener("abort", finish);
          resolveStream();
        };

        const emitEvent = (ev: { type: "delta" | "complete"; seq: number; completed: boolean; payload: string }) => {
          if (done || ev.seq <= snapshotSeq) return;
          void stream
            .writeSSE({ event: ev.type, data: ev.payload })
            .then(() => {
              if (ev.completed) finish();
            })
            .catch(finish);
        };

        // Subscribe BEFORE snapshotting so deltas or completion during `writeSSE(snapshot)` are never lost.
        unsub = host.commandOutputs.subscribe(agentId, toolUseId, (ev) => {
          const item = { type: ev.type, seq: ev.seq, completed: ev.completed, payload: JSON.stringify(ev) };
          if (!initialized) {
            buffered.push(item);
            return;
          }
          emitEvent(item);
        });
        if (grant) {
          unwatchGrant = host.devices.watch(grant, finish);
        }
        stream.onAbort(finish);
        c.req.raw.signal.addEventListener("abort", finish, { once: true });
        if (c.req.raw.signal.aborted) {
          finish();
          return;
        }
        keepalive = setInterval(() => {
          if (done) return;
          void stream.writeSSE({ event: "ping", data: "" }).catch(finish);
        }, 15_000);
        keepalive.unref?.();

        const initial = host.commandOutputs.snapshot(agentId, toolUseId);
        void (async () => {
          if (initial) {
            snapshotSeq = initial.seq;
            await stream.writeSSE({ event: "snapshot", data: JSON.stringify(initial) });
            if (initial.completed || done) {
              finish();
              return;
            }
          }
          initialized = true;
          for (const queued of buffered.splice(0)) {
            emitEvent(queued);
          }
        })().catch(finish);
      });
    });
  });
  app.post(SystemDoctorRoutes.installRuntime, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = RuntimeInstallInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid runtime install request"));
    }
    const result = await host.runtimeManager.installRuntime(parsed.data, c.req.raw.signal);
    return c.json(result);
  });
  app.get(SystemDoctorRoutes.cliStatus, (c) => {
    c.header("cache-control", "no-store");
    return c.json(host.getCliInstallStatus());
  });
  app.post(SystemDoctorRoutes.cliInstall, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const raw = await c.req.json().catch(() => ({}));
    const parsed = CliInstallInput.safeParse(raw ?? {});
    if (!parsed.success) {
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid CLI install request"));
    }
    const result = host.installCliToPath(parsed.data);
    return c.json(result, result.ok ? 200 : 409);
  });
  app.post(SystemDoctorRoutes.cliUninstall, limitBody(CONTROL_BODY_BYTES), (c) => {
    const result = host.uninstallCliFromPath();
    return c.json(result);
  });
  const enforceRoutePolicy: MiddlewareHandler<HostEnv> = async (c, next) => {
    const policy = checkRoutePolicy(host.policyProvider, c.req.path);
    if (!policy.allowed) {
      return auditDeny(c, 403, policy.code, policy.message);
    }
    return next();
  };
  app.use(ComputerRoutes.base, enforceRoutePolicy);
  app.use(`${ComputerRoutes.base}/*`, enforceRoutePolicy);
  app.use(BrowserRoutes.base, enforceRoutePolicy);
  app.use(`${BrowserRoutes.base}/*`, enforceRoutePolicy);
  app.route(ComputerRoutes.base, computerHttpRoutes(host, { relay }));
  app.route(BrowserRoutes.base, browserHttpRoutes(host, relay));
  app.get("/api/workspaces/:id/dev-servers", async (c) => {
    const ws = localWorkspace(c.req.param("id"));
    if (!ws || !allowedWorkspace(c, host, ws.id)) return fail(c, 404, "not_found", "Workspace not found");
    const access = c.get("access");
    const actor = access?.agentPrincipal
      ? { kind: "agent" as const, actorId: access.agentPrincipal.agentId, agentPrincipal: access.agentPrincipal }
      : access?.grant
        ? { kind: "device" as const, actorId: access.authorityId, deviceGrant: access.grant }
        : { kind: "local-operator" as const, actorId: access?.authorityId ?? "local-operator" };
    return c.json({ servers: await host.browser.discoverDevServers(ws.id, actor) });
  });

  app.get("/api/agents/:id/conversation", (c) => {
    const id = c.req.param("id");
    const storedAgent = repo.agent(id);
    if (!storedAgent || !allowedWorkspace(c, host, storedAgent.workspaceId))
      return fail(c, 404, "not_found", "Agent not found");
    const scopedAgent = !!(agentPrincipalOf(c) || companionPrincipalOf(c));
    const agent = scopedAgent ? agentWithoutAccounts(storedAgent) : storedAgent;
    const aroundRaw = c.req.query("aroundTurn");
    const afterRaw = c.req.query("afterTurn");
    const beforeRaw = c.req.query("beforeTurn");
    const limitRaw = c.req.query("limit");
    const maxBytesRaw = c.req.query("maxBytes");
    const sinceSeqRaw = c.req.query("sinceSeq");
    const includeAgentParam = c.req.query("includeAgent");
    const compactParam = c.req.query("compact");
    const incrementalParam = c.req.query("incremental");
    const includeAgent = includeAgentParam === "1" || includeAgentParam === "true" || agent.archived;
    const compact = compactParam === "1" || compactParam === "true";
    const incremental = incrementalParam === "1" || incrementalParam === "true";
    const aroundTurn = aroundRaw !== undefined ? Number.parseInt(aroundRaw, 10) : undefined;
    const afterTurn = afterRaw !== undefined ? Number.parseInt(afterRaw, 10) : undefined;
    const beforeTurn = beforeRaw !== undefined ? Number.parseInt(beforeRaw, 10) : undefined;
    const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
    const maxBytes = maxBytesRaw === undefined ? undefined : Number(maxBytesRaw);
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 4 * 1024 * 1024)) {
      return fail(c, 400, "bad_request", "Invalid conversation byte budget");
    }
    const sinceSeq = sinceSeqRaw !== undefined ? Number.parseInt(sinceSeqRaw, 10) : undefined;
    const isCacheableConvRead =
      sinceSeq === undefined && (!host.runtime.hasLiveConversationState(id) || beforeTurn !== undefined);
    let convEtag: string | null = null;
    if (isCacheableConvRead) {
      const currentSeqEarly = repo.lastSeq();
      const agentSeq = repo.agentLastSeq(id);
      const etagBasis = [
        id,
        agentSeq,
        includeAgent ? agent.updatedAt : 0,
        includeAgent && scopedAgent ? "scoped" : "full",
        compact ? 1 : 0,
        includeAgent ? 1 : 0,
        aroundTurn ?? "",
        afterTurn ?? "",
        beforeTurn ?? "",
        limit ?? "",
        maxBytes ?? "",
      ].join("|");
      convEtag = `W/"conv-${createHash("sha256").update(etagBasis).digest("base64url").slice(0, 16)}"`;
      if (etagMatches(c.req.header("if-none-match"), convEtag)) {
        return c.body(null, 304, {
          etag: convEtag,
          "x-ramulus-seq": String(currentSeqEarly),
          "cache-control": "private, no-cache",
          vary: "Accept-Encoding",
        });
      }
    }

    const payload = repo.db.transaction(() => {
      const currentSeq = repo.lastSeq();
      if (
        aroundTurn === undefined &&
        afterTurn === undefined &&
        beforeTurn === undefined &&
        sinceSeq !== undefined &&
        Number.isSafeInteger(sinceSeq) &&
        sinceSeq >= 0 &&
        sinceSeq <= currentSeq &&
        repo.agentLastSeq(id) <= sinceSeq &&
        !host.runtime.hasLiveConversationState(id)
      ) {
        return {
          agentId: id,
          turns: [],
          items: [],
          ...(includeAgent ? { agent } : {}),
          hasMore: false,
          oldestTurnIndex: null,
          hasNewer: false,
          newestTurnIndex: null,
          seq: currentSeq,
          unchanged: true,
        };
      }
      if (
        incremental &&
        aroundTurn === undefined &&
        afterTurn === undefined &&
        beforeTurn === undefined &&
        sinceSeq !== undefined &&
        Number.isSafeInteger(sinceSeq) &&
        sinceSeq >= 0
      ) {
        const delta = repo.conversationDeltaSince(id, sinceSeq);
        if (delta) {
          const liveItems = host.runtimeLiveItems(id);
          const itemMap = new Map(host.runtime.overlayLive(delta.items).map((item) => [item.id, item]));
          const turnMap = new Map(delta.turns.map((turn) => [turn.id, turn]));
          const removedSet = new Set(delta.removedItemIds);
          for (const live of liveItems) {
            removedSet.delete(live.id);
            itemMap.set(live.id, live);
            if (!turnMap.has(live.turnId)) {
              const liveTurn = repo.turn(live.turnId);
              if (liveTurn && liveTurn.agentId === id) turnMap.set(liveTurn.id, liveTurn);
            }
          }
          if (turnMap.size <= 20 && itemMap.size <= 200) {
            const turns = [...turnMap.values()].sort((a, b) => a.index - b.index);
            const items = projectReadItems([...itemMap.values()], { compact });
            const removedItemIds = [...removedSet];
            return {
              agentId: id,
              turns,
              items,
              ...(removedItemIds.length > 0 ? { removedItemIds } : {}),
              ...(includeAgent ? { agent } : {}),
              seq: currentSeq,
              incremental: true,
            };
          }
        }
      }
      const hasPagination =
        (aroundTurn !== undefined && Number.isFinite(aroundTurn)) ||
        (afterTurn !== undefined && Number.isFinite(afterTurn)) ||
        (beforeTurn !== undefined && Number.isFinite(beforeTurn)) ||
        (limit !== undefined && Number.isFinite(limit)) ||
        maxBytes !== undefined;
      if (!hasPagination) {
        const turns = repo.turns(id);
        return {
          agentId: id,
          turns,
          items: projectReadItems(host.runtimeItems(id), { compact }),
          ...(includeAgent ? { agent } : {}),
          hasMore: false,
          oldestTurnIndex: turns[0]?.index ?? null,
          hasNewer: false,
          newestTurnIndex: turns.at(-1)?.index ?? null,
          seq: currentSeq,
        };
      }
      let page = repo.turnsWindow(id, {
        ...(aroundTurn !== undefined && Number.isFinite(aroundTurn) ? { aroundTurn } : {}),
        ...(afterTurn !== undefined && Number.isFinite(afterTurn) ? { afterTurn } : {}),
        ...(beforeTurn !== undefined && Number.isFinite(beforeTurn) ? { beforeTurn } : {}),
        ...(limit !== undefined && Number.isFinite(limit) && limit > 0
          ? { limit }
          : maxBytes !== undefined
            ? { limit: 40 }
            : {}),
      });
      const anchor =
        aroundTurn !== undefined && Number.isFinite(aroundTurn)
          ? Math.max(
              0,
              page.turns.findLastIndex((turn) => turn.index <= aroundTurn),
            )
          : afterTurn !== undefined && Number.isFinite(afterTurn)
            ? 0
            : Math.max(0, page.turns.length - 1);
      if (!compact && maxBytes !== undefined && page.turns.length > 1) {
        page = repo.fitConversationWindow(id, page, maxBytes, anchor);
      }
      const includePendingFollowUps = beforeTurn === undefined && !page.hasNewer;
      let items = projectReadItems(
        host.runtimeItemsForTurns(
          id,
          page.turns.map((t) => t.id),
          includePendingFollowUps,
        ),
        { compact },
      );
      let preSerializedBody: string | null = null;
      if (compact && maxBytes !== undefined && page.turns.length > 1) {
        // Serialize each item and turn once to measure UTF-8 byte sizes, then reuse those strings
        // for the HTTP response instead of letting `c.json()` run a second full `JSON.stringify`.
        const itemJson = items.map((item) => JSON.stringify(item));
        const turnJson = page.turns.map((turn) => JSON.stringify(turn));
        const bytesByTurn = new Map<string, number>();
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const raw = itemJson[i];
          if (!item || raw === undefined) continue;
          bytesByTurn.set(item.turnId, (bytesByTurn.get(item.turnId) ?? 0) + Buffer.byteLength(raw));
        }
        const sizes = page.turns.map(
          (turn, idx) => Buffer.byteLength(turnJson[idx] ?? "") + (bytesByTurn.get(turn.id) ?? 0),
        );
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
        let keptTurnJson = turnJson;
        let keptItemJson = itemJson;
        if (start > 0 || end + 1 < page.turns.length) {
          const sliced = page.turns.slice(start, end + 1);
          keptTurnJson = turnJson.slice(start, end + 1);
          const keptTurnIds = new Set(sliced.map((t) => t.id));
          page = {
            turns: sliced,
            hasMore: page.hasMore || start > 0,
            hasNewer: page.hasNewer || end + 1 < page.turns.length,
            oldestTurnIndex: sliced[0]?.index ?? page.oldestTurnIndex,
            newestTurnIndex: sliced.at(-1)?.index ?? page.newestTurnIndex,
          };
          const keepPending = beforeTurn === undefined && !page.hasNewer;
          const nextItems: typeof items = [];
          const nextItemJson: string[] = [];
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const raw = itemJson[i];
            if (!item || raw === undefined) continue;
            if (
              keptTurnIds.has(item.turnId) ||
              (keepPending && item.kind === "follow_up" && item.status === "pending")
            ) {
              nextItems.push(item);
              nextItemJson.push(raw);
            }
          }
          items = nextItems;
          keptItemJson = nextItemJson;
        }
        preSerializedBody =
          `{"agentId":${JSON.stringify(id)},"turns":[${keptTurnJson.join(",")}],"items":[${keptItemJson.join(",")}]` +
          (includeAgent ? `,"agent":${JSON.stringify(agent)}` : "") +
          `,"hasMore":${page.hasMore},"oldestTurnIndex":${JSON.stringify(page.oldestTurnIndex)}` +
          `,"hasNewer":${page.hasNewer},"newestTurnIndex":${JSON.stringify(page.newestTurnIndex)}` +
          `,"seq":${currentSeq}}`;
      }
      return {
        preSerializedBody,
        payload: {
          agentId: id,
          turns: page.turns,
          items,
          ...(includeAgent ? { agent } : {}),
          hasMore: page.hasMore,
          oldestTurnIndex: page.oldestTurnIndex,
          hasNewer: page.hasNewer,
          newestTurnIndex: page.newestTurnIndex,
          seq: currentSeq,
        },
      };
    })();
    const resolvedPayload = "payload" in payload ? payload.payload : payload;
    const preSerialized = "preSerializedBody" in payload ? payload.preSerializedBody : null;
    if (convEtag) {
      c.header("etag", convEtag);
      c.header("x-ramulus-seq", String(resolvedPayload.seq));
      c.header("cache-control", "private, no-cache");
    }
    if (preSerialized !== null) {
      c.header("content-type", "application/json; charset=UTF-8");
      return c.body(preSerialized, 200);
    }
    return c.json(resolvedPayload);
  });

  app.get("/api/agents/:id/items/:itemId", (c) => {
    const id = c.req.param("id");
    const itemId = c.req.param("itemId");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    const rawItem = host.runtimeItem(id, itemId);
    if (!rawItem) return fail(c, 404, "not_found", "Conversation item not found");
    const projected = projectReadItem(rawItem, { compact: false });
    const isLive =
      (projected.kind === "tool_call" && projected.status === "running") ||
      (projected.kind === "question" && projected.status === "pending") ||
      ((projected.kind === "agent_message" || projected.kind === "reasoning") && projected.streaming);
    c.header("cache-control", isLive ? "no-store" : "private, max-age=300");
    return c.json(projected);
  });

  app.get("/api/agents/:id/items/:itemId/output", async (c) => {
    const id = c.req.param("id");
    const itemId = c.req.param("itemId");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    const offset = Number.parseInt(c.req.query("offset") ?? "0", 10);
    const limit = Number.parseInt(c.req.query("limit") ?? "65536", 10);
    c.header("cache-control", "no-store");
    return c.json(await host.runtime.readToolOutput(id, itemId, offset, limit));
  });

  const localWorkspace = (id: string) => {
    const ws = repo.workspace(id);
    return ws?.hostId === host.hostId ? ws : null;
  };
  const companionFileSystemRoot = (
    c: Context<HostEnv>,
    companionId: string,
    writable: boolean,
    requestedPath?: string,
  ) => {
    const grant = grantOf(c);
    if (grant && (writable ? !grant.capabilities.includes("operate") : !grant.capabilities.includes("read"))) {
      throw new FileAccessError(403, "Device grant does not include Companion file permission", { code: "forbidden" });
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      throw new FileAccessError(403, "Agent tokens cannot access Companion files", {
        code: "agent_scope_forbidden",
      });
    }
    const companionPrincipal = companionPrincipalOf(c);
    if (companionPrincipal && companionPrincipal.companionId !== companionId) {
      throw new FileAccessError(403, "Companion token cannot access another Companion", {
        code: "agent_scope_forbidden",
      });
    }
    if (writable && companionPrincipal && isCompanionPrincipalReadOnly(companionPrincipal)) {
      throw new FileAccessError(403, "Read-only Companion token cannot modify Companion files", {
        code: "agent_scope_forbidden",
      });
    }
    try {
      const companion = host.companion.registry.checkAvailability(companionId, { throwIfUnavailable: true });
      if (writable && companion.status === "archived") {
        throw new FileAccessError(400, "Companion is archived", { code: "archived" });
      }
      if (!writable && requestedPath) {
        const clean = requestedPath.replace(/\\/g, "/").replace(/^\/+/, "");
        const delegMatch = /^state\/companions\/([^/]+)\/delegations\/([^/]+)\/(artifacts|attachments)\/[^/]+$/.exec(
          clean,
        );
        if (delegMatch && !clean.includes("..")) {
          const ownerId = delegMatch[1];
          const delegationId = delegMatch[2];
          if (ownerId === companionId) {
            return host.config.dataDir;
          }
          const delegation = delegationId ? repo.companionDelegation(delegationId) : null;
          if (
            delegation &&
            ((delegation.fromCompanion.hostId === host.hostId &&
              delegation.fromCompanion.companionId === companionId) ||
              (delegation.toCompanion.hostId === host.hostId && delegation.toCompanion.companionId === companionId))
          ) {
            return host.config.dataDir;
          }
        }
      }
      return companion.workspacePath;
    } catch (err) {
      if (err instanceof FileAccessError) throw err;
      if (err instanceof CommandError) {
        if (err.code === "not_found") throw new FileAccessError(404, err.message, { code: err.code });
        if (err.code === "workspace_unavailable") throw new FileAccessError(503, err.message, { code: err.code });
        throw new FileAccessError(400, err.message, { code: err.code });
      }
      throw err;
    }
  };
  const workspaceRoot = (c: Context<HostEnv>) => {
    const ws = localWorkspace(c.req.param("id") ?? "");
    const grant = grantOf(c);
    if (!ws || !allowedWorkspace(c, host, ws.id) || (grant && !usableWorkspace(host, grant, ws.id))) {
      throw new FileAccessError(404, "Workspace not found");
    }
    return ws.path;
  };
  const writableWorkspaceRoot = (c: Context<HostEnv>) => {
    const grant = grantOf(c);
    const root = workspaceRoot(c);
    if (grant && !grant.capabilities.includes("operate")) {
      throw new FileAccessError(403, "Device grant does not include permission to modify files in this workspace", {
        code: "forbidden",
      });
    }
    const ap = agentPrincipalOf(c);
    if (ap && !host.agentAccess.canMutateWorkspace(ap)) {
      throw new FileAccessError(403, "Modifying workspace files is blocked in read-only or fenced permission mode", {
        code: "agent_scope_forbidden",
      });
    }
    return root;
  };
  // Host filesystem roots (`hostfs_root`, `hostfs_<drive>`) let authenticated operator browsers and paired
  // human devices open files outside registered Workspaces (e.g. verification screenshots and local artifacts).
  // Agent and Companion tokens never reach them.
  const hostFileSystemRoot = (c: Context<HostEnv>, root: string, writable: boolean) => {
    const access = c.get("access");
    if (
      access?.actorKind === "agent" ||
      access?.actorKind === "companion_turn" ||
      agentPrincipalOf(c) ||
      companionPrincipalOf(c)
    ) {
      throw new FileAccessError(403, "Agent tokens cannot access Host files outside registered workspaces", {
        code: "agent_scope_forbidden",
      });
    }
    const grant = grantOf(c);
    if (grant) {
      if (!grant.capabilities.includes("read")) {
        throw new FileAccessError(403, "This device does not have Host file access permission", { code: "forbidden" });
      }
      if (writable && !grant.capabilities.includes("operate")) {
        throw new FileAccessError(403, "Device grant does not include permission to modify Host files", {
          code: "forbidden",
        });
      }
    }
    const windows = process.platform === "win32";
    if (windows ? root === "posix" : root !== "posix") {
      throw new FileAccessError(404, "Host filesystem root not found", { code: "not_found" });
    }
    return windows ? `${root.toUpperCase()}:\\` : "/";
  };
  const specFileSystemRoot = (c: Context<HostEnv>, specId: string, writable: boolean, requestedPath?: string) => {
    const resolved = host.specs.resolveSpecFsRoot(specId);
    if (!resolved) throw new FileAccessError(404, "Spec not found");
    const grant = grantOf(c);
    if (grant) {
      if (!visibleSpec(host, grant, resolved.spec)) throw new FileAccessError(404, "Spec not found");
      if (writable && !grant.capabilities.includes("operate")) {
        throw new FileAccessError(403, "Device grant does not include Spec write permission", { code: "forbidden" });
      }
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      if (!host.specs.specVisibleToAgent(ap, resolved.spec)) {
        throw new FileAccessError(403, "Spec is outside this Agent's scope", { code: "agent_scope_forbidden" });
      }
      const inSpecFence =
        ap.scopeFence?.kind === "spec" && (!ap.scopeFence.specId || ap.scopeFence.specId === resolved.spec.id);
      if (writable && !host.agentAccess.canMutateWorkspace(ap) && !inSpecFence) {
        throw new FileAccessError(403, "Modifying Spec files is blocked in read-only mode", {
          code: "agent_scope_forbidden",
        });
      }
    }
    const cp = companionPrincipalOf(c);
    if (cp) {
      if (cp.role !== "main") {
        throw new FileAccessError(403, "Companion token cannot access Spec files", { code: "agent_scope_forbidden" });
      }
      if (resolved.spec.workspaceId) {
        const wsAccess = host.agentAccess.companionWorkspaceAccessFor(cp, resolved.spec.workspaceId);
        if (wsAccess === "none" || (writable && (isCompanionPrincipalReadOnly(cp) || wsAccess !== "workspace"))) {
          throw new FileAccessError(403, "Companion lacks access for this Spec's workspace", {
            code: "agent_scope_forbidden",
          });
        }
      } else if (writable && isCompanionPrincipalReadOnly(cp)) {
        throw new FileAccessError(403, "Read-only Companion token cannot modify Spec files", {
          code: "agent_scope_forbidden",
        });
      }
    }
    if (resolved.allowedSingleFile && requestedPath !== undefined) {
      const clean = requestedPath.replace(/\\/g, "/").replace(/^\/+/, "");
      if (clean !== resolved.allowedSingleFile) {
        throw new FileAccessError(403, "Single-file Spec restricts access to its primary file", {
          code: "forbidden",
        });
      }
    }
    return resolved.rootDir;
  };
  app.post("/api/workspaces/:id/studio", limitBody(4 * 1024 * 1024), async (c) => {
    const access = c.get("access");
    if (!access || access.externalPrincipal || access.companionPrincipal || access.grant)
      return fail(c, 403, "studio_forbidden", "Studio requires a local workspace");
    const parsed = StudioRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "studio_invalid_request", "Invalid Studio request");
    const read = parsed.data.action === "list" || parsed.data.action === "get";
    const root = read ? workspaceRoot(c) : writableWorkspaceRoot(c);
    if (!access.agentPrincipal && parsed.data.action === "list" && !host.computerIpc.helloInfo())
      await host.computer.status(c.req.raw.signal).catch(() => null);
    const cursorEffects = c.req.query("cursorEffects") === "1";
    const fps120 =
      c.req.query("fps120") === "1" ||
      ("capture" in parsed.data && parsed.data.capture.fps === 120) ||
      ("timeline" in parsed.data && parsed.data.timeline.fps === 120);
    return c.json(
      await studioResponse(
        await studioFor(host).request(
          c.req.param("id"),
          root,
          parsed.data,
          {
            kind: access.actorKind,
            actorId: access.authorityId,
            agentPrincipal: access.agentPrincipal ?? null,
          },
          cursorEffects,
          fps120,
        ),
        cursorEffects,
        !access.agentPrincipal && ["browser", "local-operator"].includes(access.actorKind),
        fps120,
      ),
    );
  });
  app.get("/api/workspaces/:id/studio/assets", async (c) => {
    const a = c.get("access");
    if (!a || a.externalPrincipal || a.companionPrincipal || a.grant)
      return fail(c, 403, "studio_forbidden", "Studio requires a local workspace");
    return c.json({ assets: await studioFor(host).listAssets(c.req.param("id"), workspaceRoot(c)) });
  });
  app.post("/api/workspaces/:id/studio/assets", limitBody(512 * 1024 * 1024), async (c) => {
    const a = c.get("access");
    if (!a || a.externalPrincipal || a.grant || !["browser", "local-operator"].includes(a.actorKind))
      return fail(c, 403, "studio_forbidden", "Studio asset import requires a local operator");
    const form = await c.req.formData().catch(() => null);
    if (!form) return fail(c, 400, "bad_request", "Unable to parse Studio asset upload");
    const file = form.get("file");
    if (!(file instanceof Blob)) return fail(c, 400, "bad_request", "Missing Studio asset file");
    const name = "name" in file && typeof file.name === "string" && file.name ? file.name : "asset";
    return c.json(
      await studioFor(host).importAsset(
        c.req.param("id"),
        writableWorkspaceRoot(c),
        name,
        file.type || "application/octet-stream",
        await file.arrayBuffer(),
      ),
      201,
    );
  });
  app.delete("/api/workspaces/:id/studio/assets/:assetId", async (c) => {
    const a = c.get("access");
    if (!a || a.externalPrincipal || a.grant || !["browser", "local-operator"].includes(a.actorKind))
      return fail(c, 403, "studio_forbidden", "Studio asset deletion requires a local operator");
    await studioFor(host).deleteAsset(c.req.param("id"), writableWorkspaceRoot(c), c.req.param("assetId"));
    return c.body(null, 204);
  });
  app.post("/api/workspaces/:id/studio/wallpaper", limitBody(32 * 1024 * 1024), async (c) => {
    const a = c.get("access");
    if (!a || a.externalPrincipal || a.grant || !["browser", "local-operator"].includes(a.actorKind))
      return fail(c, 403, "studio_forbidden", "Wallpaper import requires a local operator");
    return c.json(
      await studioFor(host).wallpaper(
        c.req.param("id"),
        writableWorkspaceRoot(c),
        c.req.query("id") ?? "",
        await c.req.arrayBuffer(),
      ),
    );
  });
  app.post("/api/workspaces/:id/studio/camera", limitBody(256 * 1024 * 1024), async (c) => {
    const a = c.get("access");
    if (!a || a.externalPrincipal || a.grant || !["browser", "local-operator"].includes(a.actorKind))
      return fail(c, 403, "studio_forbidden", "Camera upload requires a local operator");
    const root = writableWorkspaceRoot(c);
    return c.json(
      await studioResponse(
        await studioFor(host).camera(
          c.req.param("id"),
          root,
          c.req.query("id") ?? "",
          c.req.query("takeId") ?? "",
          await c.req.arrayBuffer(),
          Number(c.req.query("offsetMs")),
        ),
        c.req.query("cursorEffects") === "1",
        true,
        c.req.query("fps120") === "1",
      ),
    );
  });
  const fileSystemRoot = (c: Context<HostEnv>, requestedPath?: string) => {
    const id = c.req.param("id") ?? "";
    const hostFs = parseHostFsWorkspaceId(id);
    if (hostFs) return hostFileSystemRoot(c, hostFs.root, false);
    const companionId = parseCompanionFsWorkspaceId(id);
    if (companionId) return companionFileSystemRoot(c, companionId, false, requestedPath);
    const specId = parseSpecFsWorkspaceId(id);
    if (specId) return specFileSystemRoot(c, specId, false, requestedPath);
    return workspaceRoot(c);
  };
  const writableFileSystemRoot = (c: Context<HostEnv>, requestedPath?: string) => {
    const id = c.req.param("id") ?? "";
    const hostFs = parseHostFsWorkspaceId(id);
    if (hostFs) return hostFileSystemRoot(c, hostFs.root, true);
    const companionId = parseCompanionFsWorkspaceId(id);
    if (companionId) return companionFileSystemRoot(c, companionId, true);
    const specId = parseSpecFsWorkspaceId(id);
    if (specId) return specFileSystemRoot(c, specId, true, requestedPath);
    return writableWorkspaceRoot(c);
  };
  const invalidateWorkspaceFiles = (
    root: string,
    workspaceId?: string,
    reason: WorkspaceChangesStreamEvent["reason"] = "file_api",
    paths?: string[],
  ) => {
    if (workspaceId && isHostFsWorkspaceId(workspaceId)) return;
    host.caches.invalidateWorkspace(root);
    invalidateChangesCache(root);
    // Routine file edits/staging never alter SQLite snapshot tables or executor models;
    // only invalidate snapshot cache on git/worktree actions that can move HEAD/branch metadata.
    if (reason === "git" || reason === "worktree") {
      invalidateSnapshotCache({ keepExecutorModels: true });
    }
    const specId = workspaceId ? parseSpecFsWorkspaceId(workspaceId) : null;
    if (specId) {
      host.specs.syncSpecFromDisk(specId);
      return;
    }
    if (workspaceId && !parseCompanionFsWorkspaceId(workspaceId)) {
      const affectedPaths = host.workspaceWatcher.acknowledgeMutation(workspaceId, paths, reason);
      host.specs.syncInRepoSpecsForWorkspace(workspaceId, paths);
      repo.delta({
        type: "workspace.changes.dirty",
        workspaceId,
        reason,
        ...(affectedPaths ? { paths: affectedPaths } : {}),
        at: Date.now(),
      });
    }
  };
  app.get("/api/agents/:id/checkpoints", async (c) => {
    const id = c.req.param("id");
    const agent = repo.agent(id);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) return fail(c, 404, "not_found", "Agent not found");
    c.header("cache-control", "no-store");
    const first = c.req.query("fromTurn");
    const last = c.req.query("toTurn");
    await host.checkpoints.waitForSettled(id);
    if (first === undefined && last === undefined) return c.json(host.checkpoints.listForAgent(id));
    const fromTurn = Number(first);
    const toTurn = Number(last);
    if (
      !first?.trim() ||
      !last?.trim() ||
      !Number.isSafeInteger(fromTurn) ||
      !Number.isSafeInteger(toTurn) ||
      fromTurn < 0 ||
      toTurn < fromTurn
    ) {
      return fail(c, 400, "invalid_input", "Expected an inclusive range of non-negative turn indices");
    }
    return c.json(host.checkpoints.listForAgent(id, { fromTurn, toTurn }));
  });
  app.post("/api/checkpoints/:id/revert", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const checkpoint = host.checkpoints.get(id);
    if (!checkpoint) return fail(c, 404, "not_found", "Turn checkpoint not found");
    const ws = localWorkspace(checkpoint.workspaceId);
    const grant = grantOf(c);
    if (!ws || !allowedWorkspace(c, host, ws.id) || (grant && !usableWorkspace(host, grant, ws.id))) {
      return fail(c, 404, "not_found", "Workspace not found");
    }
    if (ws.archived) return fail(c, 400, "archived", "Workspace is archived");
    if (ws.unavailable) return fail(c, 400, "workspace_unavailable", ws.unavailable);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include permission to modify files in this workspace");
    }
    const ap = agentPrincipalOf(c);
    if (ap && !host.agentAccess.canMutateWorkspace(ap)) {
      return fail(
        c,
        403,
        "agent_scope_forbidden",
        "Modifying workspace files is blocked in read-only or fenced permission mode",
      );
    }
    const rawBody = await c.req.text().catch(() => "");
    let parsedJson: unknown = {};
    if (rawBody.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return fail(c, 400, "bad_request", "Invalid undo request parameters");
      }
    }
    const input = CheckpointRevertInput.safeParse(parsedJson);
    if (!input.success)
      return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid undo request parameters"));
    c.header("cache-control", "no-store");
    const result = await host.checkpoints.revert(
      checkpoint.id,
      ws.path,
      input.data.force !== undefined ? { force: input.data.force } : undefined,
    );
    if (result.ok) {
      invalidateWorkspaceFiles(ws.path, ws.id, "fs");
    }
    return c.json(result);
  });
  app.get("/api/workspaces/:id/files", async (c) =>
    c.json(await listDir(fileSystemRoot(c), c.req.query("path") ?? "")),
  );
  app.get("/api/workspaces/:id/tree", async (c) => {
    const root = fileSystemRoot(c);
    if (isHostFsWorkspaceId(c.req.param("id"))) {
      return fail(c, 400, "tree_unavailable", "Host filesystem roots do not support recursive file trees");
    }
    const maxFilesRaw = c.req.query("maxFiles");
    const maxDepthRaw = c.req.query("maxDepth");
    const maxFiles = maxFilesRaw ? Math.min(20_000, Math.max(1, Number.parseInt(maxFilesRaw, 10) || 5_000)) : 5_000;
    const maxDepth = maxDepthRaw ? Math.min(20, Math.max(0, Number.parseInt(maxDepthRaw, 10) || 10)) : 10;
    const key = `${root}\0${maxFiles}:${maxDepth}`;
    const result = await host.caches.workspaceTree.get(
      key,
      (signal) => readWorkspaceTree(root, { maxFiles, maxDepth, signal }),
      c.req.raw.signal,
    );
    if (etagMatches(c.req.header("if-none-match"), result.etag)) {
      return c.body(null, 304, { etag: result.etag, "cache-control": "private, no-cache" });
    }
    c.header("etag", result.etag);
    c.header("cache-control", "private, no-cache");
    return c.json(result.tree);
  });
  app.get("/api/workspaces/:id/file", async (c) => {
    const reqPath = c.req.query("path") ?? "";
    const content = await readText(fileSystemRoot(c, reqPath), reqPath);
    const etag = `"${content.version}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag });
    }
    c.header("etag", etag);
    return c.json(content);
  });
  app.put("/api/workspaces/:id/file", limitBody(FILE_WRITE_BODY_BYTES), async (c) => {
    writableFileSystemRoot(c);
    const input = FileWriteInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid file write request");
    const root = writableFileSystemRoot(c, input.data.path);
    c.header("cache-control", "no-store");
    const written = await writeText(root, input.data.path, input.data.text, input.data.expectedVersion);
    invalidateWorkspaceFiles(root, c.req.param("id"), "file_api", [written.path]);
    return c.json(written);
  });
  app.delete("/api/workspaces/:id/file", async (c) => {
    const reqPath = c.req.query("path") ?? "";
    const root = writableFileSystemRoot(c, reqPath);
    c.header("cache-control", "no-store");
    const deleted = await deleteEntry(root, reqPath);
    invalidateWorkspaceFiles(root, c.req.param("id"), "file_api", [deleted.path]);
    return c.json(deleted);
  });
  app.post("/api/workspaces/:id/files/create", limitBody(FILE_WRITE_BODY_BYTES), async (c) => {
    writableFileSystemRoot(c);
    const input = FileCreateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid create request");
    const root = writableFileSystemRoot(c, input.data.path);
    c.header("cache-control", "no-store");
    const created = await createEntry(root, input.data.path, input.data.kind, input.data.text);
    invalidateWorkspaceFiles(root, c.req.param("id"), "file_api", [created.entry.path]);
    return c.json(created);
  });
  app.post("/api/workspaces/:id/files/rename", limitBody(CONTROL_BODY_BYTES), async (c) => {
    writableFileSystemRoot(c);
    const input = FileRenameInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid rename request");
    const root = writableFileSystemRoot(c, input.data.from);
    c.header("cache-control", "no-store");
    const renamed = await renameEntry(root, input.data.from, input.data.to);
    invalidateWorkspaceFiles(root, c.req.param("id"), "file_api", [renamed.from, renamed.to]);
    return c.json(renamed);
  });
  app.on(["GET", "HEAD"], "/api/workspaces/:id/attachments/hash/:sha256", (c) => {
    const wsId = c.req.param("id");
    if (!localWorkspace(wsId) || !allowedWorkspace(c, host, wsId)) {
      return fail(c, 404, "not_found", "Workspace not found");
    }
    const ref = host.attachments.findByHash(wsId, c.req.param("sha256"));
    if (!ref) return fail(c, 404, "not_found", "Attachment not found");
    c.header("x-ramulus-attachment-id", ref.id);
    c.header("cache-control", "no-store");
    if (c.req.method === "HEAD") return c.body(null, 200);
    return c.json(ref);
  });

  const JsonAttachmentUpload = z.object({
    kind: AttachmentKind.default("image"),
    name: z.string().min(1).max(260),
    mime: z
      .string()
      .min(1)
      .max(160)
      .regex(/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+(?:\s*;.*)?$/i, "Invalid MIME type"),
    dataBase64: z.string().min(1),
    thumbBase64: z.string().nullable().optional(),
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    width: z.number().int().positive().nullable().optional(),
    height: z.number().int().positive().nullable().optional(),
    lqip: z
      .string()
      .max(8_192)
      .regex(/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/, "Invalid thumbnail placeholder")
      .nullable()
      .optional(),
    sourcePath: z.string().max(1024).nullable().optional(),
    lineStart: z.number().int().positive().nullable().optional(),
    lineEnd: z.number().int().positive().nullable().optional(),
    language: z.string().max(64).nullable().optional(),
    url: z.string().max(2048).nullable().optional(),
    selector: z.string().max(512).nullable().optional(),
    lineCount: z.number().int().nonnegative().nullable().optional(),
  });

  const MultipartAttachmentMeta = JsonAttachmentUpload.omit({ dataBase64: true, thumbBase64: true }).partial();

  app.post("/api/workspaces/:id/attachments", limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const wsId = c.req.param("id");
    const ws = host.repo.workspace(wsId);
    if (!ws || ws.archived)
      return fail(
        c,
        ws?.archived ? 400 : 404,
        ws?.archived ? "archived" : "not_found",
        ws?.archived ? "Workspace is archived" : "Workspace not found",
      );
    writableWorkspaceRoot(c);
    if (isMultipart(c)) {
      const form = await c.req.formData().catch(() => null);
      if (!form) return fail(c, 400, "bad_request", "Unable to parse upload form");
      const file = form.get("file");
      if (!(file instanceof Blob)) return fail(c, 400, "bad_request", "Missing upload file field");
      const thumbField = form.get("thumb");
      const metaRaw = form.get("meta");
      let metaParsed: z.infer<typeof MultipartAttachmentMeta> = {};
      if (typeof metaRaw === "string" && metaRaw.trim()) {
        let metaJson: unknown;
        try {
          metaJson = JSON.parse(metaRaw);
        } catch {
          return fail(c, 400, "bad_request", "Invalid attachment metadata JSON");
        }
        const res = MultipartAttachmentMeta.safeParse(metaJson);
        if (!res.success) return fail(c, 400, "bad_request", "Invalid attachment metadata format");
        metaParsed = res.data;
      }
      const bytes = Buffer.from(await file.arrayBuffer());
      const thumbBytes = thumbField instanceof Blob ? Buffer.from(await thumbField.arrayBuffer()) : null;
      const fileName = "name" in file && typeof file.name === "string" && file.name ? file.name : "attachment";
      const ref = await host.attachments.createAsync(wsId, {
        kind: metaParsed.kind ?? "image",
        name: metaParsed.name ?? fileName,
        mime: metaParsed.mime ?? (file.type || "application/octet-stream"),
        bytes,
        thumbBytes,
        sha256: metaParsed.sha256 ?? null,
        width: metaParsed.width ?? null,
        height: metaParsed.height ?? null,
        lqip: metaParsed.lqip ?? null,
        sourcePath: metaParsed.sourcePath ?? null,
        lineStart: metaParsed.lineStart ?? null,
        lineEnd: metaParsed.lineEnd ?? null,
        language: metaParsed.language ?? null,
        url: metaParsed.url ?? null,
        selector: metaParsed.selector ?? null,
        lineCount: metaParsed.lineCount ?? null,
      });
      c.header("cache-control", "no-store");
      return c.json(ref, 201);
    }

    const parsed = JsonAttachmentUpload.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid attachment upload parameters"));
    const data = parsed.data;
    const bytes = Buffer.from(data.dataBase64, "base64");
    const thumbBytes = data.thumbBase64 ? Buffer.from(data.thumbBase64, "base64") : null;
    const ref = await host.attachments.createAsync(wsId, {
      kind: data.kind,
      name: data.name,
      mime: data.mime,
      bytes,
      thumbBytes,
      sha256: data.sha256 ?? null,
      width: data.width ?? null,
      height: data.height ?? null,
      lqip: data.lqip ?? null,
      sourcePath: data.sourcePath ?? null,
      lineStart: data.lineStart ?? null,
      lineEnd: data.lineEnd ?? null,
      language: data.language ?? null,
      url: data.url ?? null,
      selector: data.selector ?? null,
      lineCount: data.lineCount ?? null,
    });
    c.header("cache-control", "no-store");
    return c.json(ref, 201);
  });

  app.on(["GET", "HEAD"], "/api/attachments/:id", async (c) => {
    const id = c.req.param("id");
    const stored = host.attachments.get(id);
    const ap = agentPrincipalOf(c);
    const agentAllowed =
      !ap || (stored !== null && stored.agentId !== null && host.agentAccess.agentVisible(ap, stored.agentId));
    if (!stored || !allowedWorkspace(c, host, stored.workspaceId) || !agentAllowed) {
      return fail(c, 404, "not_found", "Attachment not found");
    }
    if (relay && grantOf(c)) c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
    const wantsThumb = c.req.query("variant") === "thumb" && stored.thumbPath !== null;
    const variant = wantsThumb ? "thumb" : "full";
    const etag = `"${stored.ref.sha256}-${variant}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, {
        etag,
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=31536000, immutable",
      });
    }
    const filePath = wantsThumb && stored.thumbPath ? stored.thumbPath : stored.filePath;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fh = await open(filePath, flags).catch(() => null);
    if (!fh) {
      return fail(c, 404, "not_found", "Attachment content unavailable");
    }
    let handoff = false;
    try {
      c.req.raw.signal.throwIfAborted();
      const st = await fh.stat();
      if (!st.isFile()) {
        return fail(c, 404, "not_found", "Attachment content unavailable");
      }
      const size = st.size;
      const rawMime = wantsThumb ? (stored.thumbMime ?? "image/webp") : stored.ref.mime;
      const normalizedMime = rawMime.split(";", 1)[0]?.trim().toLowerCase() ?? "application/octet-stream";
      const wantsDownload = c.req.query("download") === "1";
      const safeInline = !wantsDownload && SAFE_INLINE_IMAGE_MIMES.has(normalizedMime);
      // Only safe raster images may render inline; SVG, download mode, and all other types are forced as sandboxed downloads.
      const contentType =
        !wantsDownload && (safeInline || normalizedMime === "image/svg+xml")
          ? normalizedMime
          : "application/octet-stream";
      const headers: Record<string, string> = {
        "content-type": contentType,
        "accept-ranges": "bytes",
        etag,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      };
      if (!safeInline) {
        headers["content-disposition"] = attachmentDispositionHeader(stored.ref.name);
        headers["content-security-policy"] = "sandbox; default-src 'none'";
      }
      const rangeHeader = c.req.header("range") ?? null;
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, size);
        if (!parsed.ok) {
          headers["content-range"] = `bytes */${size}`;
          return c.body(null, 416, headers);
        }
        const length = parsed.end - parsed.start + 1;
        headers["content-range"] = `bytes ${parsed.start}-${parsed.end}/${size}`;
        headers["content-length"] = String(length);
        if (c.req.method === "HEAD") {
          return c.body(null, 206, headers);
        }
        c.req.raw.signal.throwIfAborted();
        if (wantsResumeDigest(c) && !wantsThumb && resumableBinarySuffix(size, parsed.start, parsed.end)) {
          const denied = resumeDenied(c);
          if (denied) return denied;
          if (/^[a-f0-9]{64}$/.test(stored.ref.sha256)) {
            headers["repr-digest"] = `sha-256=:${Buffer.from(stored.ref.sha256, "hex").toString("base64")}:`;
          }
        }
        const stream = fh.createReadStream({
          start: parsed.start,
          end: parsed.end,
          signal: c.req.raw.signal,
          autoClose: true,
        });
        const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        handoff = true;
        return c.body(body, 206, headers);
      }
      headers["content-length"] = String(size);
      if (c.req.method === "HEAD" || size === 0) {
        return c.body(null, 200, headers);
      }
      c.req.raw.signal.throwIfAborted();
      const stream = fh.createReadStream({
        start: 0,
        end: size - 1,
        signal: c.req.raw.signal,
        autoClose: true,
      });
      const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      handoff = true;
      return c.body(body, 200, headers);
    } finally {
      if (!handoff) await fh.close().catch(() => {});
    }
  });

  app.post("/api/attachments/:id/stream-ticket", async (c) => {
    const id = c.req.param("id");
    const stored = host.attachments.get(id);
    if (!stored || !allowedWorkspace(c, host, stored.workspaceId)) {
      return fail(c, 404, "not_found", "Attachment not found");
    }
    const rawBody = await c.req.json().catch(() => null);
    const wantsDownload =
      c.req.query("download") === "1" ||
      (rawBody !== null && typeof rawBody === "object" && (rawBody as { download?: unknown }).download === true);
    const normalizedMime = stored.ref.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "application/octet-stream";
    if (!wantsDownload && !isStreamableAttachmentMime(normalizedMime)) {
      return fail(c, 400, "invalid_stream_mime", "Attachment type does not support direct media streaming");
    }
    const st = await stat(stored.filePath).catch(() => null);
    if (!st?.isFile()) {
      return fail(c, 404, "not_found", "Attachment content unavailable");
    }
    const ticket = mediaStream.issueAttachmentTicket({
      absPath: stored.filePath,
      filename: stored.ref.name,
      mime: normalizedMime,
      etag: `"${stored.ref.sha256}-full"`,
      size: st.size,
      grantId: grantOf(c)?.id ?? null,
      forceDownload: wantsDownload,
    });
    c.header("cache-control", "no-store");
    return c.json(ticket);
  });

  const isForkAncestor = (agentId: string, candidateAncestorId: string): boolean => {
    let curId: string | null = agentId;
    const seen = new Set<string>();
    for (let hop = 0; hop < 32 && curId; hop++) {
      if (curId === candidateAncestorId) return true;
      if (seen.has(curId)) break;
      seen.add(curId);
      curId = repo.agent(curId)?.forkOf ?? null;
    }
    return false;
  };

  app.post(
    "/api/agents/:id/genui",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => fail(c, 413, "payload_too_large", "GenUI payload exceeds 1 MiB limit"),
    }),
    async (c) => {
      const agentId = c.req.param("id");
      const agent = repo.agent(agentId);
      if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) {
        return fail(c, 404, "not_found", "Agent not found");
      }
      const ap = agentPrincipalOf(c);
      if (ap) {
        if (ap.agentId !== agentId) {
          return fail(c, 403, "agent_scope_forbidden", "Agent cannot publish GenUI to another session");
        }
      }
      if (companionPrincipalOf(c)) {
        return fail(c, 403, "agent_scope_forbidden", "Companion tokens must publish GenUI via Companion routes");
      }
      const grant = grantOf(c);
      if (grant && !grant.capabilities.includes("operate")) {
        return fail(c, 403, "forbidden", "Device grant requires operate permission to publish GenUI");
      }
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return fail(c, 400, "invalid_json", "Expected JSON body");
      }
      const parsed = GenuiPublishInput.safeParse(rawBody);
      if (!parsed.success) {
        return fail(c, 400, "invalid_genui", parsed.error.issues[0]?.message ?? "Invalid GenUI payload");
      }
      const ws = repo.workspace(agent.workspaceId);
      const resolveAgentLocalAsset = createWorkspaceLocalAssetResolver(ws?.path);
      try {
        const meta = host.genui.publish({
          ownerKind: "agent",
          ownerId: agent.id,
          workspaceId: agent.workspaceId,
          turnId: parsed.data.turnId ?? null,
          title: parsed.data.title,
          html: parsed.data.html,
          summary: parsed.data.summary ?? null,
          kind: parsed.data.kind,
          libs: parsed.data.libs,
          heightHint: parsed.data.heightHint ?? null,
          opId: parsed.data.opId ?? null,
          bundleAssets: parsed.data.bundleAssets ?? true,
          resolveLocalAssetPath: resolveAgentLocalAsset,
        });
        c.header("cache-control", "no-store");
        return c.json(meta, 201);
      } catch (err) {
        if (err instanceof GenuiConflictError) return fail(c, 409, err.code, err.message);
        if (err instanceof GenuiValidationError) return fail(c, 400, err.code, err.message);
        throw err;
      }
    },
  );

  app.get("/api/agents/:id/genui", (c) => {
    const agentId = c.req.param("id");
    const agent = repo.agent(agentId);
    if (!agent || !allowedWorkspace(c, host, agent.workspaceId)) {
      return fail(c, 404, "not_found", "Agent not found");
    }
    const ap = agentPrincipalOf(c);
    if (ap && !host.agentAccess.agentVisible(ap, agentId)) {
      return fail(c, 404, "not_found", "Agent not found");
    }
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
    return c.json({ items: host.genui.listByOwner("agent", agentId, Number.isFinite(limit) ? limit : 100) });
  });

  app.post(
    "/api/companions/:companionId/genui",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => fail(c, 413, "payload_too_large", "GenUI payload exceeds 1 MiB limit"),
    }),
    async (c) => {
      const companionId = c.req.param("companionId");
      const grant = grantOf(c);
      if (grant && !grant.capabilities.includes("operate")) {
        return fail(c, 403, "forbidden", "Device grant does not include Companion write permission");
      }
      const ap = agentPrincipalOf(c);
      if (ap) {
        return fail(c, 403, "agent_scope_forbidden", "Agent tokens cannot publish Companion GenUI surfaces");
      }
      const companionPrincipal = companionPrincipalOf(c);
      if (
        companionPrincipal &&
        (companionPrincipal.companionId !== companionId || companionPrincipal.role !== "main")
      ) {
        return fail(c, 403, "agent_scope_forbidden", "Companion token is not permitted to publish GenUI here");
      }
      const companion = host.companion.repo.companion(companionId);
      if (!companion) return fail(c, 404, "not_found", "Companion not found");
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return fail(c, 400, "invalid_json", "Expected JSON body");
      }
      const parsed = GenuiPublishInput.safeParse(rawBody);
      if (!parsed.success) {
        return fail(c, 400, "invalid_genui", parsed.error.issues[0]?.message ?? "Invalid GenUI payload");
      }
      const resolveCompanionLocalAsset = createWorkspaceLocalAssetResolver(companion.workspacePath);
      try {
        const meta = host.genui.publish({
          ownerKind: "companion",
          ownerId: companionId,
          workspaceId: null,
          turnId: parsed.data.turnId ?? companionPrincipal?.turnId ?? null,
          title: parsed.data.title,
          html: parsed.data.html,
          summary: parsed.data.summary ?? null,
          kind: parsed.data.kind,
          libs: parsed.data.libs,
          heightHint: parsed.data.heightHint ?? null,
          opId: parsed.data.opId ?? null,
          bundleAssets: parsed.data.bundleAssets ?? true,
          resolveLocalAssetPath: resolveCompanionLocalAsset,
        });
        c.header("cache-control", "no-store");
        return c.json(meta, 201);
      } catch (err) {
        if (err instanceof GenuiConflictError) return fail(c, 409, err.code, err.message);
        if (err instanceof GenuiValidationError) return fail(c, 400, err.code, err.message);
        throw err;
      }
    },
  );

  app.get("/api/companions/:companionId/genui", (c) => {
    const companionId = c.req.param("companionId");
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      return fail(c, 403, "agent_scope_forbidden", "Agent tokens cannot read Companion GenUI surfaces");
    }
    const companionPrincipal = companionPrincipalOf(c);
    if (companionPrincipal && companionPrincipal.companionId !== companionId) {
      return fail(c, 403, "agent_scope_forbidden", "Companion token cannot access another Companion");
    }
    if (!host.companion.repo.companion(companionId)) return fail(c, 404, "not_found", "Companion not found");
    const limitRaw = c.req.query("limit");
    const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
    return c.json({ items: host.genui.listByOwner("companion", companionId, Number.isFinite(limit) ? limit : 100) });
  });

  const authorizeGenuiRead = (
    c: Context<HostEnv>,
    meta: NonNullable<ReturnType<typeof host.genui.getMeta>>,
  ): Response | null => {
    const grant = grantOf(c);
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);

    if (meta.ownerKind === "companion") {
      if (grant && !grant.capabilities.includes("read")) {
        return fail(c, 403, "forbidden", "Device grant does not include read permission");
      }
      if (ap) {
        return fail(c, 404, "not_found", "GenUI surface not found");
      }
      if (companionPrincipal && companionPrincipal.companionId !== meta.ownerId) {
        return fail(c, 404, "not_found", "GenUI surface not found");
      }
      return null;
    }

    const queryAgentId = c.req.query("agentId")?.trim() || null;
    let permitted = Boolean(meta.workspaceId && allowedWorkspace(c, host, meta.workspaceId));
    if (!permitted && queryAgentId) {
      const queryAgent = repo.agent(queryAgentId);
      if (
        queryAgent &&
        allowedWorkspace(c, host, queryAgent.workspaceId) &&
        isForkAncestor(queryAgentId, meta.ownerId)
      ) {
        permitted = true;
      }
    }
    if (ap) {
      permitted = host.agentAccess.agentVisible(ap, meta.ownerId) || isForkAncestor(ap.agentId, meta.ownerId);
    }
    if (!permitted) return fail(c, 404, "not_found", "GenUI surface not found");
    return null;
  };

  app.get("/api/genui/:id", (c) => {
    const id = c.req.param("id");
    const meta = host.genui.getMeta(id);
    if (!meta) return fail(c, 404, "not_found", "GenUI surface not found");
    const denied = authorizeGenuiRead(c, meta);
    if (denied) return denied;

    const etag = `"genui-${meta.sha256}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, {
        etag,
        "cache-control": "private, max-age=31536000, immutable",
      });
    }
    const doc = host.genui.getDocument(id);
    if (!doc) return fail(c, 404, "not_found", "GenUI surface content unavailable");
    return c.json(doc, 200, {
      etag,
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    });
  });

  app.post("/api/genui/:id/assets/:assetKey/download-ticket", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const meta = host.genui.getMeta(id);
    if (!meta) return fail(c, 404, "not_found", "GenUI surface not found");
    const denied = authorizeGenuiRead(c, meta);
    if (denied) return denied;
    const asset = host.genui.getAsset(id, c.req.param("assetKey"), meta);
    if (!asset || !/^(video|audio)\//.test(asset.mime)) return fail(c, 404, "not_found", "GenUI media not found");
    if (asset.size > MAX_WORKSPACE_DOWNLOAD_BYTES) return fail(c, 413, "file_access", "File exceeds download limit");
    // The suggested name cannot change the archived format or select a different source.
    const input = z.object({ filename: z.string().min(1).max(180) }).safeParse(await c.req.json().catch(() => null));
    if (
      !input.success ||
      /[/\\\r\n\0]/.test(input.data.filename) ||
      extname(input.data.filename).toLowerCase() !== extname(asset.filePath)
    ) {
      return fail(c, 400, "bad_request", "Invalid media filename");
    }
    const ticket = mediaStream.issueWorkspaceTicket({
      root: dirname(asset.filePath),
      rel: basename(asset.filePath),
      filename: input.data.filename,
      mime: asset.mime,
      maxBytes: MAX_WORKSPACE_DOWNLOAD_BYTES,
      size: asset.size,
      etag: asset.etag,
      grantId: grantOf(c)?.id ?? null,
      forceDownload: true,
    });
    c.header("cache-control", "no-store");
    return c.json(ticket);
  });

  app.on(["GET", "HEAD"], "/api/genui/:id/assets/:assetKey", async (c) => {
    const id = c.req.param("id");
    const assetKey = c.req.param("assetKey");
    const meta = host.genui.getMeta(id);
    if (!meta) return fail(c, 404, "not_found", "GenUI surface not found");
    const denied = authorizeGenuiRead(c, meta);
    if (denied) return denied;

    const asset = host.genui.getAsset(id, assetKey, meta);
    if (!asset) return fail(c, 404, "not_found", "GenUI asset not found");

    if (c.req.query("playback") === "1") {
      const kind = asset.mime.startsWith("video/") ? "video" : asset.mime.startsWith("audio/") ? "audio" : null;
      if (!kind) return fail(c, 400, "invalid_stream_mime", "GenUI asset does not support segmented playback");
      const query = c.req.query();
      const index = Number(query.part);
      if (query.part !== undefined && (!query.etag || !Number.isInteger(index) || index < 0 || index >= 27000)) {
        return fail(c, 400, "bad_request", "Invalid media part");
      }
      const freeRelay = relay && !isDirectPeerRequest(c.req.raw) && host.remoteAccess.isFreeRelayTier();
      const result = await readMediaPlayback(dirname(asset.filePath), basename(asset.filePath), {
        env: host.runtimeManager.resolveEnv(),
        signal: c.req.raw.signal,
        requireConfirmation: Boolean(freeRelay) && query.allowLarge !== "1",
        autoLimit: RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
        largeOnly: query.largeOnly === "1",
        part: query.part !== undefined && query.etag ? { index, etag: query.etag } : undefined,
      });
      c.header("cache-control", "no-store");
      if (!result) return c.body(null, 204);
      if (!(result instanceof Uint8Array)) return c.json(result);
      return c.body(new Uint8Array(result), 200, {
        "content-type": "application/octet-stream",
        "content-length": String(result.byteLength),
        "x-content-type-options": "nosniff",
      });
    }

    if (etagMatches(c.req.header("if-none-match"), asset.etag)) {
      return c.body(null, 304, {
        etag: asset.etag,
        "accept-ranges": "bytes",
        "cache-control": "private, max-age=31536000, immutable",
      });
    }

    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fh = await open(asset.filePath, flags).catch(() => null);
    if (!fh) return fail(c, 404, "not_found", "GenUI asset unavailable");

    let handoff = false;
    try {
      c.req.raw.signal.throwIfAborted();
      const st = await fh.stat();
      if (!st.isFile()) return fail(c, 404, "not_found", "GenUI asset unavailable");
      const size = st.size;
      const headers: Record<string, string> = {
        "content-type": asset.mime,
        "accept-ranges": "bytes",
        etag: asset.etag,
        "cache-control": "private, max-age=31536000, immutable",
        "x-content-type-options": "nosniff",
      };
      if (asset.mime === "image/svg+xml") {
        headers["content-security-policy"] = "sandbox; default-src 'none'";
      }
      const rangeHeader = c.req.header("range") ?? null;
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, size);
        if (!parsed.ok) {
          headers["content-range"] = `bytes */${size}`;
          return c.body(null, 416, headers);
        }
        const length = parsed.end - parsed.start + 1;
        headers["content-range"] = `bytes ${parsed.start}-${parsed.end}/${size}`;
        headers["content-length"] = String(length);
        if (c.req.method === "HEAD") return c.body(null, 206, headers);
        c.req.raw.signal.throwIfAborted();
        const stream = fh.createReadStream({
          start: parsed.start,
          end: parsed.end,
          signal: c.req.raw.signal,
          autoClose: true,
        });
        const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        handoff = true;
        return c.body(body, 206, headers);
      }
      headers["content-length"] = String(size);
      if (c.req.method === "HEAD" || size === 0) return c.body(null, 200, headers);
      c.req.raw.signal.throwIfAborted();
      const stream = fh.createReadStream({
        start: 0,
        end: size - 1,
        signal: c.req.raw.signal,
        autoClose: true,
      });
      const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
      handoff = true;
      return c.body(body, 200, headers);
    } finally {
      if (!handoff) await fh.close().catch(() => {});
    }
  });

  app.get("/api/avatars/github/:owner", async (c) => {
    const owner = c.req.param("owner");
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const resolved = await host.githubAvatars.resolve(owner, {
      refresh,
      signal: c.req.raw.signal,
    });
    if (resolved.kind === "not_found") {
      return fail(c, 404, "avatar_not_found", "Unable to fetch avatar from GitHub");
    }
    if (resolved.kind === "transient_error") {
      c.header("retry-after", String(resolved.retryAfterSec));
      return fail(c, 503, "avatar_upstream_unavailable", "GitHub avatar upstream temporarily unavailable");
    }
    const result = resolved.avatar;
    if (!refresh && etagMatches(c.req.header("if-none-match"), result.etag)) {
      return c.body(null, 304, {
        etag: result.etag,
        "cache-control": "private, no-cache",
      });
    }
    return c.body(new Uint8Array(result.bytes), 200, {
      "content-type": result.mime,
      "content-length": String(result.bytes.byteLength),
      etag: result.etag,
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
    });
  });

  app.get("/api/avatars/site", async (c) => {
    const url = c.req.query("url");
    const domain = c.req.query("domain");
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    if (!resolveSiteIconQuery({ url, domain })) {
      return fail(c, 400, "invalid_site_icon_query", "Provide a valid public HTTPS url or domain");
    }
    const result = await host.siteIcons.get({
      url,
      domain,
      refresh,
      signal: c.req.raw.signal,
    });
    if (!result) {
      return fail(c, 404, "site_icon_not_found", "Unable to fetch site icon");
    }
    if (!refresh && etagMatches(c.req.header("if-none-match"), result.etag)) {
      return c.body(null, 304, {
        etag: result.etag,
        "cache-control": "private, max-age=86400",
      });
    }
    return c.body(new Uint8Array(result.bytes), 200, {
      "content-type": result.mime,
      "content-length": String(result.bytes.byteLength),
      etag: result.etag,
      "cache-control": "private, max-age=86400",
      "x-content-type-options": "nosniff",
      "content-security-policy": SITE_ICON_CSP,
    });
  });

  app.on(["GET", "HEAD"], "/api/workspaces/:id/file-preview", async (c) => {
    if (relay && grantOf(c)) c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
    const target = resolveStudioFile(c, fileSystemRoot(c), c.req.query("path") ?? "");
    const root = target.root;
    const rel = target.rel;
    const ifNoneMatch = c.req.header("if-none-match") ?? null;
    const rangeHeader = c.req.header("range") ?? null;
    const headOnly = c.req.method === "HEAD";
    const freeRelay = relay && !isDirectPeerRequest(c.req.raw) && host.remoteAccess.isFreeRelayTier();

    const download = c.req.query("download") === "1";
    if (!download && c.req.query("variant") === "thumb") {
      const rawEdge = Number(c.req.query("maxEdge"));
      const requestedEdge = Number.isFinite(rawEdge) && rawEdge > 0 ? rawEdge : 1280;
      const maxEdge = freeRelay ? Math.min(requestedEdge, RELAY_FREE_THUMB_MAX_EDGE) : requestedEdge;
      const thumb = await readImageThumbnail(root, rel, c.req.raw.signal, maxEdge);
      if (thumb) {
        if (etagMatches(ifNoneMatch ?? undefined, thumb.etag)) {
          return c.body(null, 304, {
            etag: thumb.etag,
            "x-ramulus-mime": thumb.mime,
            "x-ramulus-variant": "thumb",
            "cache-control": "private, no-cache",
          });
        }
        const headers = {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment",
          "x-ramulus-mime": thumb.mime,
          "x-ramulus-variant": "thumb",
          "content-length": String(thumb.bytes.byteLength),
          etag: thumb.etag,
          "cache-control": "private, no-cache",
          "x-content-type-options": "nosniff",
        };
        return headOnly ? c.body(null, 200, headers) : c.body(new Uint8Array(thumb.bytes), 200, headers);
      }
    }

    const format = binaryFilePreview(rel);
    const maxBytesOverride = download
      ? MAX_WORKSPACE_DOWNLOAD_BYTES
      : rangeHeader && format
        ? binaryFileStreamMaxBytes(format.kind)
        : undefined;
    const disposition = download ? attachmentDispositionHeader(rel.split("/").at(-1)) : "attachment";
    const wantReprDigest = wantsResumeDigest(c);
    if (wantReprDigest) {
      const denied = resumeDenied(c);
      if (denied) return denied;
    }
    const result = await openPreviewRange(root, rel, c.req.raw.signal, {
      wantReprDigest,
      rangeHeader,
      ifNoneMatch,
      headOnly,
      allowAnyFormat: download,
      ...(maxBytesOverride !== undefined ? { maxBytesOverride } : {}),
    });
    if (result.status === 304) {
      return c.body(null, 304, {
        etag: result.etag,
        "accept-ranges": "bytes",
        "cache-control": "no-store",
      });
    }
    if (result.status === 416) {
      return c.body(null, 416, {
        "content-range": `bytes */${result.size}`,
        "accept-ranges": "bytes",
        etag: result.etag,
        "cache-control": "no-store",
      });
    }
    if (download) c.header("content-security-policy", "sandbox; default-src 'none'");
    if (result.status === 206) {
      if (result.reprDigest) {
        const denied = resumeDenied(c);
        if (denied) {
          void result.body?.cancel().catch(() => {});
          return denied;
        }
        c.header("repr-digest", result.reprDigest);
      }
      const headers = {
        "content-type": "application/octet-stream",
        "content-disposition": disposition,
        "content-length": String(result.length),
        "content-range": `bytes ${result.start}-${result.end}/${result.size}`,
        "accept-ranges": "bytes",
        "x-ramulus-mime": result.mime,
        etag: result.etag,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      return result.body ? c.body(result.body, 206, headers) : c.body(null, 206, headers);
    }
    if (
      freeRelay &&
      !headOnly &&
      !rangeHeader &&
      c.req.query("allowLarge") !== "1" &&
      result.length > RELAY_FREE_AUTO_PREVIEW_MAX_BYTES
    ) {
      void result.body?.cancel().catch(() => {});
      return c.json(
        {
          error: {
            code: "relay_large_media",
            message: `Large media (${Math.max(1, Math.round(result.length / (1024 * 1024)))} MB) requires confirmation over Free Relay`,
            size: result.length,
            limit: RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
          },
        },
        413,
      );
    }
    const headers = {
      "content-type": "application/octet-stream",
      "content-disposition": disposition,
      "content-length": String(result.length),
      "accept-ranges": "bytes",
      "x-ramulus-mime": result.mime,
      etag: result.etag,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    return result.body ? c.body(result.body, 200, headers) : c.body(null, 200, headers);
  });

  app.get("/api/workspaces/:id/file-preview/playback", async (c) => {
    const root = fileSystemRoot(c);
    const query = c.req.query();
    const index = Number(query.part);
    if (query.part !== undefined && (!query.etag || !Number.isInteger(index) || index < 0 || index >= 27000)) {
      return fail(c, 400, "bad_request", "Invalid media part");
    }
    const freeRelay = relay && !isDirectPeerRequest(c.req.raw) && host.remoteAccess.isFreeRelayTier();
    const result = await readMediaPlayback(root, query.path ?? "", {
      env: host.runtimeManager.resolveEnv(),
      signal: c.req.raw.signal,
      requireConfirmation: freeRelay && query.allowLarge !== "1",
      autoLimit: RELAY_FREE_AUTO_PREVIEW_MAX_BYTES,
      largeOnly: query.largeOnly === "1",
      part: query.part !== undefined && query.etag ? { index, etag: query.etag } : undefined,
    });
    c.header("cache-control", "no-store");
    if (!result) return c.body(null, 204);
    if (!(result instanceof Uint8Array)) return c.json(result);
    return c.body(new Uint8Array(result), 200, {
      "content-type": "application/octet-stream",
      "content-length": String(result.byteLength),
      "x-content-type-options": "nosniff",
    });
  });
  app.post("/api/workspaces/:id/file-preview/ticket", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = z
      .object({ path: z.string().min(1), download: z.boolean().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Provide a valid file path");
    const target = resolveStudioFile(c, fileSystemRoot(c), parsed.data.path);
    const root = target.root;
    const rel = target.rel;
    const wantsDownload = parsed.data.download === true || c.req.query("download") === "1";
    const format = binaryFilePreview(rel);
    if (!format && !wantsDownload) {
      return fail(c, 400, "invalid_preview", "No dedicated preview is available for this file format");
    }
    const maxBytes = wantsDownload || !format ? MAX_WORKSPACE_DOWNLOAD_BYTES : binaryFileStreamMaxBytes(format.kind);
    const probed = await openPreviewRange(root, rel, c.req.raw.signal, {
      headOnly: true,
      maxBytesOverride: maxBytes,
      allowAnyFormat: wantsDownload,
    });
    const ticket = mediaStream.issueWorkspaceTicket({
      root,
      rel,
      mime: format?.mime ?? "application/octet-stream",
      maxBytes,
      size: probed.size,
      etag: probed.etag,
      grantId: grantOf(c)?.id ?? null,
      forceDownload: wantsDownload,
    });
    c.header("cache-control", "no-store");
    return c.json(ticket);
  });
  app.get("/api/workspaces/:id/changes", async (c) => {
    const wsId = c.req.param("id");
    const root = workspaceRoot(c);
    const fresh = c.req.query("fresh") === "1" || c.req.query("fresh") === "true";
    host.workspaceWatcher.touchWorkspace(wsId);
    const changes = await readChanges(root, c.req.raw.signal, host.caches.workspaceMutationEpoch(root), {
      fresh,
      env: host.runtimeManager.resolveEnv(),
    });
    let encoded = changesResponseCache.get(changes);
    if (!encoded) {
      const body = JSON.stringify(changes);
      const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
      encoded = { body, etag };
      changesResponseCache.set(changes, encoded);
    }
    const { body, etag } = encoded;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": "private, no-cache" });
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, no-cache",
      etag,
    });
  });
  app.post("/api/workspaces/:id/changes/stage", limitBody(COMMAND_BODY_BYTES), async (c) => {
    const wsId = c.req.param("id");
    const root = writableWorkspaceRoot(c);
    const parsed = ChangesPathsInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid stage request");
    c.header("cache-control", "no-store");
    const changes = await stageChanges(root, parsed.data.paths, c.req.raw.signal, host.runtimeManager.resolveEnv());
    invalidateWorkspaceFiles(root, wsId, "git");
    return c.json(changes);
  });
  app.post("/api/workspaces/:id/changes/unstage", limitBody(COMMAND_BODY_BYTES), async (c) => {
    const wsId = c.req.param("id");
    const root = writableWorkspaceRoot(c);
    const parsed = ChangesPathsInput.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid unstage request");
    c.header("cache-control", "no-store");
    const changes = await unstageChanges(root, parsed.data.paths, c.req.raw.signal, host.runtimeManager.resolveEnv());
    invalidateWorkspaceFiles(root, wsId, "git");
    return c.json(changes);
  });
  app.post("/api/workspaces/:id/changes/discard", limitBody(COMMAND_BODY_BYTES), async (c) => {
    const wsId = c.req.param("id");
    const root = writableWorkspaceRoot(c);
    const parsed = ChangesDiscardInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid discard request");
    c.header("cache-control", "no-store");
    const changes = await discardChanges(root, parsed.data, c.req.raw.signal, host.runtimeManager.resolveEnv());
    invalidateWorkspaceFiles(root, wsId, "fs");
    return c.json(changes);
  });
  app.post("/api/workspaces/:id/changes/commit", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const wsId = c.req.param("id");
    const root = writableWorkspaceRoot(c);
    const parsed = ChangesCommitInput.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Provide a valid commit message");
    c.header("cache-control", "no-store");
    const result = await commitChanges(
      root,
      parsed.data.message,
      c.req.raw.signal,
      host.runtimeManager.resolveEnv(),
      parsed.data.stageAll ? { stageAll: true } : undefined,
    );
    invalidateWorkspaceFiles(root, wsId, "git");
    return c.json(result);
  });
  app.get("/api/workspaces/:id/commits", async (c) => {
    const wsId = c.req.param("id");
    const root = workspaceRoot(c);
    const rawLimit = Number(c.req.query("limit") ?? 30);
    const rawSkip = Number(c.req.query("skip") ?? 0);
    const limit = Number.isFinite(rawLimit) ? rawLimit : 30;
    const skip = Number.isFinite(rawSkip) ? rawSkip : 0;
    host.workspaceWatcher.touchWorkspace(wsId);
    const data = await readCommits(root, { limit, skip }, c.req.raw.signal, host.runtimeManager.resolveEnv());
    const body = JSON.stringify(data);
    const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": "private, no-cache" });
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, no-cache",
      etag,
    });
  });
  app.get("/api/workspaces/:id/commits/:hash", async (c) => {
    const root = workspaceRoot(c);
    const detail = await readCommitDetail(
      root,
      c.req.param("hash") ?? "",
      c.req.raw.signal,
      host.runtimeManager.resolveEnv(),
    );
    const body = JSON.stringify(detail);
    const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": "private, max-age=300" });
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, max-age=300",
      etag,
    });
  });
  app.get("/api/workspaces/:id/commits/:hash/diff", async (c) => {
    const root = workspaceRoot(c);
    const diff = await readCommitDiff(
      root,
      c.req.param("hash") ?? "",
      c.req.query("path") ?? "",
      c.req.raw.signal,
      host.runtimeManager.resolveEnv(),
    );
    const body = JSON.stringify(diff);
    const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": "private, max-age=300" });
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, max-age=300",
      etag,
    });
  });
  app.get("/api/workspaces/:id/diff", async (c) => {
    const wsId = c.req.param("id");
    const area = ChangeArea.safeParse(c.req.query("area"));
    if (!area.success) return fail(c, 400, "bad_request", "Invalid change area");
    const root = workspaceRoot(c);
    host.workspaceWatcher.touchWorkspace(wsId);
    const diff = await readDiff(
      root,
      c.req.query("path") ?? "",
      area.data,
      c.req.raw.signal,
      host.runtimeManager.resolveEnv(),
    );
    const body = JSON.stringify(diff);
    const etag = `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 20)}"`;
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return c.body(null, 304, { etag, "cache-control": "private, no-cache" });
    }
    return c.body(body, 200, {
      "content-type": "application/json; charset=UTF-8",
      "cache-control": "private, no-cache",
      etag,
    });
  });
  app.post("/api/workspaces/:id/schedule-forecast", limitBody(CONTROL_BODY_BYTES), async (c) => {
    workspaceRoot(c);
    const input = ScheduleForecastInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid schedule rule");
    try {
      c.header("cache-control", "no-store");
      return c.json(host.scheduler.forecast(input.data));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return fail(c, 400, "invalid_timezone", "Time zone must be a valid IANA time zone");
    }
  });
  app.get("/api/workspaces/:id/slash-commands", async (c) => {
    const wsId = c.req.param("id");
    workspaceRoot(c);
    const executor = ExecutorId.safeParse(c.req.query("executor"));
    if (!executor.success) return fail(c, 400, "bad_request", "Specify a valid executor");
    const agentId = c.req.query("agentId")?.trim() || null;
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include running Agents in this workspace");
    }
    if (agentId) {
      const ag = host.repo.agent(agentId);
      if (!ag || ag.workspaceId !== wsId || ag.executor !== executor.data)
        return fail(c, 404, "not_found", "Agent not found");
    }
    const catalog = await host.slashCommands.resolve({
      workspaceId: wsId,
      executor: executor.data,
      agentId,
      refresh,
      signal: c.req.raw.signal,
    });
    if (refresh) {
      c.header("cache-control", "no-store");
      return c.json(catalog);
    }
    return jsonWithEtag(c, catalog);
  });
  app.post("/api/workspaces/:id/model-effort-options", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const input = z
      .object({
        executor: z.string().min(1).max(128),
        model: z.string().min(1).max(1024),
        refresh: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid model selection");
    const grant = grantOf(c);
    const cwd = workspaceRoot(c);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include starting Agents in this workspace");
    }
    try {
      const wsId = c.req.param("id");
      const { executor, model } = input.data;
      const launch = host.authResolver.resolveForTarget({ workspaceId: wsId, executor }, null);
      const effortOpts =
        Object.keys(launch.env).length > 0 || launch.extraArgs.length > 0 || launch.binaryOverride
          ? {
              ...(Object.keys(launch.env).length > 0 ? { env: { ...host.executors.runtimeEnv(), ...launch.env } } : {}),
              ...(launch.extraArgs.length > 0 ? { extraArgs: launch.extraArgs } : {}),
              ...(launch.binaryOverride ? { binaryOverride: launch.binaryOverride } : {}),
            }
          : undefined;
      c.header("cache-control", "no-store");
      return c.json(await host.executors.modelEffortOptions(executor, cwd, model, effortOpts, input.data.refresh));
    } catch (error) {
      if (error instanceof AgentFailure) {
        const status = error.code === "model_unavailable" ? 409 : 503;
        return fail(c, status, error.code, error.message);
      }
      throw error;
    }
  });

  // ── commands ──
  app.post(Routes.commands, limitBody(COMMAND_BODY_BYTES), async (c) => {
    const parsed = Command.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return fail(c, 400, "invalid_command", formatZodIssue(parsed.error, "Invalid command parameters"));
    const access = c.get("access");
    const cmdAuditMeta = {
      action: parsed.data.type,
      resourceType: "command",
      resourceId: parsed.data.commandId,
    };
    const grant = access?.grant;
    if (grant && !allowsCommand(host, grant, parsed.data)) {
      const required = requiredDeviceManagementCapability(parsed.data.type);
      if (required && !grant.capabilities.includes(required)) {
        return auditDeny(
          c,
          403,
          "command_forbidden",
          `Device grant requires "${required}" for "${parsed.data.type}"`,
          cmdAuditMeta,
        );
      }
      return auditDeny(c, 403, "command_forbidden", "Device grant does not include this operation", cmdAuditMeta);
    }
    const agentPrincipal = agentPrincipalOf(c);
    if (agentPrincipal) {
      const denied = host.agentAccess.checkCommand(agentPrincipal, parsed.data);
      if (denied) {
        emitHostAudit(host.auditSink, {
          ...auditActor(c),
          ...cmdAuditMeta,
          outcome: "denied",
          reason: denied.code,
        });
        return fail(c, denied.status, denied.code, denied.message);
      }
    }
    const companionPrincipal = companionPrincipalOf(c);
    if (companionPrincipal) {
      const denied = host.agentAccess.checkCompanionCommand(companionPrincipal, parsed.data);
      if (denied) {
        emitHostAudit(host.auditSink, {
          ...auditActor(c),
          ...cmdAuditMeta,
          outcome: "denied",
          reason: denied.code,
        });
        return fail(c, denied.status, denied.code, denied.message);
      }
    }
    const policyDecision = checkCommandPolicy(host.policyProvider, parsed.data);
    if (!policyDecision.allowed) {
      return auditDeny(c, 403, policyDecision.code, policyDecision.message, cmdAuditMeta);
    }
    const initialWindowKey =
      isWindow(c) &&
      (parsed.data.type === "agent.create" || parsed.data.type === "agent.send") &&
      !repo.receiptBinding(parsed.data.commandId)
        ? c.req.header("x-ramulus-window")
        : undefined;
    let receipt: Awaited<ReturnType<typeof executeCommand>>;
    try {
      receipt = await executeCommand(
        {
          ...host,
          applySettings: async (command) => {
            const actor = settingsActor(c);
            // A user may revoke the originating Agent while the review dialog is open.
            const reply = await windows.request(actor, command.query, command.commandId, () => {
              if (!actor.agentId) return actor.operator;
              const live = host.agentAccess.verifyHeader(c.req.header("authorization") ?? "");
              return (
                !!live &&
                live.agentId === actor.agentId &&
                host.runtime.activeTurnId(live.agentId) === actor.turn &&
                !host.agentAccess.checkCommand(live, command)
              );
            });
            if (reply.result !== "applied" && reply.result !== "unchanged")
              throw new CommandError(reply.result, `Workbench settings · ${reply.result}`);
            return { settings: JSON.stringify(reply) };
          },
          authority: {
            id: access?.authorityId ?? "local-operator",
            ...(grant
              ? {
                  workspaceIds: grant.workspaceIds,
                  capabilities: grant.capabilities,
                  deviceGrant: grant,
                }
              : {}),
            ...(agentPrincipal ? { agentPrincipal } : {}),
            ...(companionPrincipal ? { companionPrincipal } : {}),
          },
        },
        parsed.data,
      );
    } catch (error) {
      emitHostAudit(host.auditSink, {
        ...auditActor(c),
        ...cmdAuditMeta,
        outcome: "error",
        reason: error instanceof Error ? error.message.slice(0, 200) : "command_error",
      });
      throw error;
    }
    emitHostAudit(host.auditSink, {
      ...auditActor(c),
      ...cmdAuditMeta,
      outcome: receipt.status === "accepted" ? "allowed" : "error",
      ...(receipt.error?.code ? { reason: receipt.error.code } : {}),
    });
    if (
      (parsed.data.type === "companion.publish" || parsed.data.type === "companion.turn.silence") &&
      receipt.status === "rejected" &&
      receipt.error?.code === "command_conflict"
    ) {
      return fail(c, 409, "command_conflict", receipt.error.message);
    }
    const key = initialWindowKey;
    if (
      key &&
      isWindow(c) &&
      receipt.status === "accepted" &&
      receipt.result?.turnId &&
      (parsed.data.type === "agent.create" || parsed.data.type === "agent.send")
    ) {
      const id = parsed.data.type === "agent.create" ? receipt.result.agentId : parsed.data.agentId;
      if (id && host.runtime.activeTurnId(id) === receipt.result.turnId)
        windows.bind(
          settingsActor(c).owner,
          key,
          id,
          receipt.result.turnId,
          parsed.data.attachments?.map((a) => a.id) ?? [],
        );
    }
    if (parsed.data.type.startsWith("worktree.") || parsed.data.type.startsWith("workspace.")) {
      host.caches.invalidateWorkspace();
      invalidateChangesCache();
    }
    return c.json(receipt);
  });

  app.post(Routes.powerResume, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || grantOf(c)) {
      return fail(c, 403, "forbidden", "Power-resume notification is restricted to the local Host operator");
    }
    const result = host.autoResume.onPowerResume("desktop_ipc");
    void host.executors.checkChanges().catch((error) => console.error("[host] executor wake check failed:", error));
    host.remoteAccess.refreshRuntimeOnPowerWake();
    host.cloudAccount.notifyPowerWake();
    c.header("cache-control", "no-store");
    return c.json({ ok: true, ...result });
  });

  app.post(Routes.powerSuspend, async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || grantOf(c)) {
      return fail(c, 403, "forbidden", "Power-suspend notification is restricted to the local Host operator");
    }
    await host.cloudAccount.notifyPowerSuspend();
    c.header("cache-control", "no-store");
    return c.json({ ok: true });
  });

  app.post(Routes.executorsRefresh, async (c) => {
    if (c.req.query("changes") === "1") {
      void host.executors.checkChanges().catch((error) => console.error("[host] executor check failed:", error));
      return c.json({ ok: true }, 202);
    }
    if (grantOf(c)) await host.executors.refreshRemote();
    else await host.executors.refresh();
    host.caches.nativeSessions.clear();
    invalidateSnapshotCache();
    return c.json({ ok: true });
  });
  app.post("/api/executors/:id/refresh", async (c) => {
    const id = ExecutorId.safeParse(c.req.param("id"));
    if (!id.success) return fail(c, 404, "not_found", "Executor not found");
    if (!host.executors.info(id.data)) return fail(c, 404, "not_found", "Executor not found");
    const before = host.executors.info(id.data);
    if (c.req.query("auto") === "1") await host.executors.refreshForUse(id.data);
    else await host.executors.refreshOne(id.data);
    if (host.executors.info(id.data) !== before) {
      host.caches.nativeSessions.clear();
      invalidateSnapshotCache();
    }
    return c.json({ ok: true, executor: host.executors.info(id.data), seq: repo.lastSeq() });
  });

  // ── native sessions ──
  const DISK_NATIVE_SESSION_EXECUTORS = new Set([
    "claude",
    "codex",
    "pi",
    "grok",
    "agy",
    "kilo",
    "minimax-code",
    "gemini",
    "codebuddy",
    "cline",
  ]);
  const NATIVE_SESSIONS_DISK_TIMEOUT_MS = 5_000;
  const NATIVE_SESSIONS_MULTI_ACP_TIMEOUT_MS = 3_500;
  const NATIVE_SESSIONS_SINGLE_ACP_TIMEOUT_MS = 10_000;

  app.get("/api/workspaces/:id/native-sessions", async (c) => {
    const wsId = c.req.param("id");
    const cwd = workspaceRoot(c);
    const scopeParam = c.req.query("scope")?.trim().toLowerCase();
    const scope: "workspace" | "all" = scopeParam === "all" ? "all" : "workspace";
    if (scope === "all") {
      const grant = grantOf(c);
      if (agentPrincipalOf(c) || companionPrincipalOf(c) || (grant && grant.scope !== "full")) {
        return fail(
          c,
          403,
          "forbidden",
          "Listing local CLI sessions outside this workspace requires local operator or full Host scope",
        );
      }
    }
    const execParam = ExecutorId.safeParse(c.req.query("executor"));
    const profileId = c.req.query("profileId")?.trim() || null;
    const explicitProfile = profileId ? host.profiles.get(profileId) : null;
    if (profileId && !explicitProfile) {
      return fail(c, 404, "not_found", "Isolated account profile not found");
    }
    if (explicitProfile && execParam.success && explicitProfile.executor !== execParam.data) {
      return fail(c, 400, "bad_request", "Isolated account profile does not match this executor");
    }
    const targetExecutor = execParam.success ? execParam.data : explicitProfile ? explicitProfile.executor : null;
    const limit = Math.min(100, Math.max(1, Number.parseInt(c.req.query("limit") ?? "20", 10) || 20));
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const unimportedOnly = c.req.query("unimported") === "1" || c.req.query("unimported") === "true";
    const execKey = targetExecutor ?? "*";
    const cacheKey = `${wsId}|${scope}|${execKey}|${profileId ?? ""}|${limit}`;
    if (refresh) host.caches.nativeSessions.invalidate(cacheKey);
    const merged = await host.caches.nativeSessions.get(
      cacheKey,
      async (fetchSignal) => {
        const eligibleInfos = targetExecutor
          ? [host.executors.info(targetExecutor)].filter((e): e is NonNullable<typeof e> => Boolean(e))
          : host.executors.list();
        const targets = eligibleInfos
          .filter(
            (e) =>
              (e.readiness.status === "ready" || e.readiness.status === "partial") &&
              e.capabilities.nativeSessions === true &&
              // Cross-directory `scope=all` without an explicit executor scans disk-backed CLIs only
              // (ACP `session/list` requires a single `cwd` and spawns cold subprocesses).
              (scope !== "all" || targetExecutor !== null || DISK_NATIVE_SESSION_EXECUTORS.has(e.id)),
          )
          .map((e) => host.executors.adapter(e.id))
          .filter((a): a is NonNullable<typeof a> => Boolean(a?.listNativeSessions));
        const lists = await Promise.all(
          targets.map(async (a) => {
            if (fetchSignal.aborted) return [];
            const launch = host.authResolver.resolveForTarget(
              {
                workspaceId: wsId,
                executor: a.id,
                ...(explicitProfile && explicitProfile.executor === a.id
                  ? { authBindingOverride: { kind: "isolated_profile" as const, profileId: explicitProfile.id } }
                  : {}),
              },
              null,
            );
            const isDiskFast = DISK_NATIVE_SESSION_EXECUTORS.has(a.id);
            const timeoutMs = isDiskFast
              ? NATIVE_SESSIONS_DISK_TIMEOUT_MS
              : targetExecutor
                ? NATIVE_SESSIONS_SINGLE_ACP_TIMEOUT_MS
                : NATIVE_SESSIONS_MULTI_ACP_TIMEOUT_MS;
            const adapterController = new AbortController();
            const onParentAbort = () => adapterController.abort(fetchSignal.reason);
            fetchSignal.addEventListener("abort", onParentAbort, { once: true });
            let timer: ReturnType<typeof setTimeout> | null = null;
            const timeoutPromise = new Promise<[]>((resolve) => {
              timer = setTimeout(() => {
                adapterController.abort(new Error(`${a.id} native session discovery timed out`));
                resolve([]);
              }, timeoutMs);
            });
            try {
              const listOpts = {
                limit,
                scope,
                signal: adapterController.signal,
                queryReadOnlySqlite,
                ...(Object.keys(launch.env).length > 0
                  ? { env: { ...host.executors.runtimeEnv(), ...launch.env } }
                  : {}),
                ...(launch.extraArgs.length > 0 ? { extraArgs: launch.extraArgs } : {}),
              };
              const listCall = a.listNativeSessions?.(cwd, listOpts).catch(() => []) ?? Promise.resolve([]);
              return await Promise.race([listCall, timeoutPromise]);
            } finally {
              if (timer) clearTimeout(timer);
              fetchSignal.removeEventListener("abort", onParentAbort);
            }
          }),
        );
        return lists.flat().sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      },
      c.req.raw.signal,
    );
    let result = merged;
    if (unimportedOnly && merged.length > 0) {
      const linked = new Set<string>();
      for (const row of host.repo.db
        .stmt<[], { native_executor: string; native_id: string }>(
          "SELECT native_executor, native_id FROM agents WHERE native_executor IS NOT NULL AND native_id IS NOT NULL",
        )
        .all()) {
        linked.add(`${row.native_executor.toLowerCase()}:${row.native_id}`);
      }
      for (const row of host.repo.db
        .stmt<[], { executor: string; native_id: string }>("SELECT executor, native_id FROM agent_native_sessions")
        .all()) {
        linked.add(`${row.executor.toLowerCase()}:${row.native_id}`);
      }
      result = merged.filter((s) => !linked.has(`${s.executor.toLowerCase()}:${s.nativeId}`));
    }
    c.header("cache-control", "no-store");
    return c.json(result);
  });

  app.get(AgentSoftwareRoutes.list, async (c) => {
    if (!host.agentSoftware) return fail(c, 503, "software_unavailable", "Executor software management is unavailable");
    return c.json(await host.agentSoftware.list());
  });
  app.post(AgentSoftwareRoutes.checkAll, async (c) => {
    if (!host.agentSoftware) return fail(c, 503, "software_unavailable", "Executor software management is unavailable");
    return c.json(await host.agentSoftware.checkAll());
  });
  app.post(AgentSoftwareRoutes.updateAll, async (c) => {
    if (!host.agentSoftware) return fail(c, 503, "software_unavailable", "Executor software management is unavailable");
    return c.json(await host.agentSoftware.updateAll(), 202);
  });
  app.post(`${AgentSoftwareRoutes.list}/:executor`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    if (!host.agentSoftware) return fail(c, 503, "software_unavailable", "Executor software management is unavailable");
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const id = AgentSoftwareExecutor.safeParse(c.req.param("executor"));
    if (!id.success) return fail(c, 404, "not_found", "Executor not found");
    const input = AgentSoftwareRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", "Invalid software action or version format");
    return c.json(await host.agentSoftware.request(id.data, input.data), 202);
  });

  // ── custom ACP agents & official ACP Registry ──
  const requireManageSoftware = (c: Context) => {
    const access = c.get("access");
    if (access.actorKind === "device" && !access.grant?.capabilities.includes("admin")) {
      return fail(c, 403, "forbidden", "This device does not have Host admin permission for Agent software management");
    }
    return null;
  };
  app.get(CustomAcpRoutes.list, (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    return c.json({ agents: host.customAgents.list() });
  });
  app.post(CustomAcpRoutes.test, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const input = CustomAcpTestRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid ACP test request"));
    return c.json(await host.customAgents.test(input.data, c.req.raw.signal));
  });
  app.post(CustomAcpRoutes.list, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const input = CustomAcpAgentCreateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid custom ACP agent"));
    const agent = await host.customAgents.create(input.data);
    return c.json({ agent }, 201);
  });
  app.put(`${CustomAcpRoutes.list}/:id`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const id = CustomAcpAgentId.safeParse(c.req.param("id"));
    if (!id.success) return fail(c, 400, "bad_request", "Invalid custom ACP agent ID");
    const input = CustomAcpAgentUpdateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success)
      return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid custom ACP agent update"));
    const agent = await host.customAgents.update(id.data, input.data);
    return c.json({ agent });
  });
  app.delete(`${CustomAcpRoutes.list}/:id`, async (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    const id = CustomAcpAgentId.safeParse(c.req.param("id"));
    if (!id.success) return fail(c, 400, "bad_request", "Invalid custom ACP agent ID");
    const removed = await host.customAgents.remove(id.data);
    if (!removed) return fail(c, 404, "not_found", "Custom ACP agent not found");
    return c.json({ ok: true, id: id.data });
  });
  app.get(CustomAcpRoutes.registry, async (c) => {
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const query = c.req.query("q") ?? "";
    const catalog = await host.customAgents.registryCatalog({
      refresh,
      query,
      signal: c.req.raw.signal,
    });
    return c.json(catalog);
  });
  app.post(CustomAcpRoutes.registryInstall, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireManageSoftware(c);
    if (denied) return denied;
    if (!isJson(c)) return fail(c, 400, "bad_request", "Request must be JSON");
    const input = AcpRegistryInstallRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success)
      return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid ACP Registry install request"));
    const result = await host.customAgents.installFromRegistry(input.data, c.req.raw.signal);
    return c.json(result, result.updated ? 200 : 201);
  });

  // ── unified auth sessions ──
  app.post(AuthSessionRoutes.create, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = AuthSessionStartRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid auth session request"));
    const grant = grantOf(c);
    const view = await host.authService.start(
      input.data,
      grant ? (onLoss) => host.devices.watch(grant, onLoss) : undefined,
    );
    if (grant && !host.devices.liveGrant(grant.id)?.capabilities.includes("admin"))
      return fail(c, 403, "forbidden", "Device authorization ended during sign-in");
    return c.json(view, 201);
  });
  app.get(AuthSessionRoutes.pending, (c) => {
    const query = z
      .strictObject({ executor: ExecutorId, profile: z.string().min(1).optional() })
      .safeParse(c.req.query());
    if (!query.success) return fail(c, 400, "invalid", "Specify the executor and optional isolated profile");
    return c.json({ pending: host.authService.pending(query.data.executor, query.data.profile) });
  });
  app.get(`${AuthSessionRoutes.create}/:id`, (c) => {
    const view = host.authService.get(c.req.param("id"));
    return view ? c.json(view) : fail(c, 404, "not_found", "Auth session not found");
  });
  app.get(`${AuthSessionRoutes.create}/:id/events`, (c) => {
    const id = c.req.param("id");
    const view = host.authService.get(id);
    if (!view) return fail(c, 404, "not_found", "Auth session not found");
    const grant = grantOf(c);
    return streamEvents(c, (push, finish, abort) => {
      const unwatch = grant ? host.devices.watch(grant, abort) : undefined;
      const sub = host.authService.subscribe(id, (ev) => {
        push(frame("auth", ev));
        if (ev.type === "auth.state" && ["succeeded", "failed", "cancelled", "expired"].includes(ev.session.state)) {
          finish();
        }
      });
      if (!sub) {
        finish();
        return () => unwatch?.();
      }
      push(frame("auth", { type: "auth.state", session: sub.initial }));
      if (sub.buffer) push(frame("auth", { type: "auth.pty.data", data: sub.buffer }));
      if (["succeeded", "failed", "cancelled", "expired"].includes(sub.initial.state)) finish();
      return () => {
        sub.unsubscribe();
        unwatch?.();
      };
    });
  });
  app.post(`${AuthSessionRoutes.create}/:id/input`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const body = z.object({ data: z.string().max(4096) }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Invalid input payload");
    host.authService.writeInput(c.req.param("id"), body.data.data);
    return c.json({ ok: true });
  });
  app.post(`${AuthSessionRoutes.create}/:id/resize`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const body = Size.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Invalid terminal dimensions");
    host.authService.resize(c.req.param("id"), body.data.cols, body.data.rows);
    return c.json({ ok: true });
  });
  app.post(`${AuthSessionRoutes.create}/:id/callback-relay`, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const body = AuthCallbackRelayRequest.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Invalid callback URL");
    return c.json(await host.authService.relayCallback(c.req.param("id"), body.data.callbackUrl));
  });
  app.post(`${AuthSessionRoutes.create}/:id/cancel`, async (c) => {
    return c.json(await host.authService.cancel(c.req.param("id")));
  });
  app.delete(`${AuthSessionRoutes.create}/:id`, async (c) => {
    return c.json(await host.authService.cancel(c.req.param("id")));
  });

  // ── accounts, vault, isolated profiles, bindings ──
  app.get(AccountVaultRoutes.vaultStatus, async (c) => {
    const localServices = await discoverLocalServices(host.executors.runtimeEnv()).catch(() => []);
    const credentialCount =
      repo.db.stmt<[], { n: number }>("SELECT COUNT(*) AS n FROM vault_credentials").get()?.n ?? 0;
    return c.json({
      securityLevel: host.vault.securityLevel,
      credentialCount,
      localServices,
    });
  });
  app.get(AccountVaultRoutes.vaultCredentials, (c) => c.json(host.vault.list()));
  app.post(AccountVaultRoutes.vaultCredentials, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = HostCredentialInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid credential format"));
    const created = host.vault.create(input.data);
    void host.executors.refreshOne("ramulus").catch(() => {});
    return c.json(created, 201);
  });
  const credentialBindings = (id: string) => {
    const affected = new Map<string, boolean>([["ramulus", true]]);
    for (const b of repo.executorBindings()) {
      if (b.target.kind !== "host_credential" || b.target.credentialId !== id) continue;
      affected.set(b.executor, b.scope.kind === "executor_default" || affected.get(b.executor) === true);
    }
    return affected;
  };
  const invalidateBinding = (execId: string, affectsDefault: boolean) => {
    host.runtime.invalidateIdleSessionsForExecutor(execId);
    if (affectsDefault) void host.executors.refreshOne(execId, { invalidate: true }).catch(() => {});
  };
  app.put(`${AccountVaultRoutes.vaultCredentials}/:id`, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = HostCredentialUpdate.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", formatZodIssue(input.error, "Invalid update format"));
    const id = c.req.param("id");
    const before = repo.vaultCredential(id);
    const updated = host.vault.update(id, input.data);
    if (before?.configRevision === updated.configRevision) return c.json(updated);
    const affected = credentialBindings(id);
    for (const [executor, affectsDefault] of affected) invalidateBinding(executor, affectsDefault);
    return c.json(updated);
  });
  app.delete(`${AccountVaultRoutes.vaultCredentials}/:id`, (c) => {
    const id = c.req.param("id");
    const force = c.req.query("force") === "true" || c.req.query("force") === "1";
    const affected = credentialBindings(id);
    const ok = host.vault.remove(id, { force });
    if (!ok) return fail(c, 404, "not_found", "Credential not found");
    host.accountPools.handleCredentialRemoved(id);
    for (const [executor, affectsDefault] of affected) invalidateBinding(executor, affectsDefault);
    return c.json({ ok: true });
  });

  app.post(`${AccountVaultRoutes.vaultCredentials}/:id/verify`, async (c) => {
    return c.json(await host.vault.verify(c.req.param("id"), c.req.raw.signal));
  });

  const isDefaultProfile = (executor: string, id: string) =>
    repo
      .executorBindings(executor)
      .some(
        (b) => b.scope.kind === "executor_default" && b.target.kind === "isolated_profile" && b.target.profileId === id,
      );
  app.get(AccountVaultRoutes.profiles, (c) => c.json(host.profiles.list(c.req.query("executor") || undefined)));
  app.post(AccountVaultRoutes.profileDiscover, async (c) => {
    return c.json(await host.profileDiscovery.discover(c.req.raw.signal));
  });
  app.post(AccountVaultRoutes.profileImportPreview, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = ProfileImportPreviewRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success)
      return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid import preview format");
    return c.json(await host.profileImport.preview(input.data, c.req.raw.signal));
  });
  app.post(AccountVaultRoutes.profileImport, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = ProfileImportRequest.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid import format");
    const result = await host.profileImport.import(input.data, c.req.raw.signal);
    host.usage.invalidateQuotas();
    invalidateBinding(result.profile.executor, isDefaultProfile(result.profile.executor, result.profile.id));
    return c.json(result, result.updatedExisting ? 200 : 201);
  });
  app.post(AccountVaultRoutes.profiles, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = AgentProfileCreateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid profile format");
    return c.json(await host.profiles.create(input.data), 201);
  });
  app.put(`${AccountVaultRoutes.profiles}/:id`, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = AgentProfileUpdateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid update format");
    const before = host.profiles.get(c.req.param("id"));
    const updated = host.profiles.update(c.req.param("id"), input.data);
    if (before?.configRevision !== updated.configRevision) {
      invalidateBinding(updated.executor, isDefaultProfile(updated.executor, updated.id));
    }
    return c.json(updated);
  });
  app.delete(`${AccountVaultRoutes.profiles}/:id`, async (c) => {
    const profileId = c.req.param("id");
    const existingProfile = host.profiles.get(profileId);
    const affectsDefault = existingProfile && isDefaultProfile(existingProfile.executor, existingProfile.id);
    const ok = await host.profiles.remove(profileId);
    if (ok) {
      host.accountPools.handleProfileRemoved(profileId);
      if (existingProfile) invalidateBinding(existingProfile.executor, Boolean(affectsDefault));
    }
    return ok ? c.json({ ok: true }) : fail(c, 404, "not_found", "Isolated account profile not found");
  });
  app.post(`${AccountVaultRoutes.profiles}/:id/probe`, async (c) => {
    const probed = await host.profiles.probe(c.req.param("id"), c.req.raw.signal);
    host.usage.invalidateQuotas();
    return c.json(probed);
  });

  app.post(AccountVaultRoutes.accountChange, limitBody(VAULT_BODY_BYTES), async (c) => {
    const request = AccountChange.safeParse(await c.req.json().catch(() => null));
    if (!request.success) return fail(c, 400, "bad_request", "Invalid account change");
    const input = request.data;
    const origin = JSON.stringify([host.hostId, host.identity.identity.dataEpoch]);
    const run = () => accountChange(repo, host.accountPools, origin, input);
    const impact = "version" in input && input.version ? repo.write(run) : run();
    if (impact.status === "applied") {
      host.caches.nativeSessions.clear();
      invalidateBinding(impact.executor, true);
    }
    c.header("cache-control", "no-store");
    return c.json(impact);
  });
  app.get(AccountVaultRoutes.bindings, (c) => c.json(repo.executorBindings(c.req.query("executor") || undefined)));
  app.post(AccountVaultRoutes.bindings, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = ExecutorBindingUpsertInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success) return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid binding format");
    const { next: binding, changed } = prepareBinding(repo, input.data);
    if (!changed) return c.json(binding);
    repo.write(() => repo.saveExecutorBinding(binding));
    host.caches.nativeSessions.clear();
    invalidateBinding(input.data.executor, input.data.scope.kind === "executor_default");
    return c.json(binding);
  });
  app.delete(`${AccountVaultRoutes.bindings}/:id`, (c) => {
    const existing = repo.executorBinding(c.req.param("id"));
    if (!existing) return fail(c, 404, "not_found", "Auth binding not found");
    repo.write(() => repo.deleteExecutorBinding(existing.id));
    host.caches.nativeSessions.clear();
    invalidateBinding(existing.executor, existing.scope.kind === "executor_default");
    return c.json({ ok: true });
  });

  app.get(AccountVaultRoutes.pools, (c) => c.json(host.accountPools.list(c.req.query("executor") || undefined)));
  app.post(AccountVaultRoutes.pools, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = AccountPoolCreateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success)
      return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid account pool format");
    return c.json(host.accountPools.create(input.data), 201);
  });
  app.put(`${AccountVaultRoutes.pools}/:id`, limitBody(VAULT_BODY_BYTES), async (c) => {
    const input = AccountPoolUpdateInput.safeParse(await c.req.json().catch(() => null));
    if (!input.success)
      return fail(c, 400, "bad_request", input.error.issues[0]?.message ?? "Invalid account pool update");
    const before = repo.accountPool(c.req.param("id"));
    const updated = host.accountPools.update(c.req.param("id"), input.data);
    if (before && before.configRevision === updated.configRevision) return c.json(updated);
    const affectsDefault = repo
      .executorBindings(updated.executor)
      .some(
        (b) =>
          b.scope.kind === "executor_default" && b.target.kind === "account_pool" && b.target.poolId === updated.id,
      );
    invalidateBinding(updated.executor, affectsDefault);
    return c.json(updated);
  });
  app.delete(`${AccountVaultRoutes.pools}/:id`, (c) => {
    const existing = host.accountPools.get(c.req.param("id"));
    const affectsDefault =
      existing &&
      repo
        .executorBindings(existing.executor)
        .some(
          (b) =>
            b.scope.kind === "executor_default" && b.target.kind === "account_pool" && b.target.poolId === existing.id,
        );
    const ok = host.accountPools.remove(c.req.param("id"));
    if (ok && existing) invalidateBinding(existing.executor, Boolean(affectsDefault));
    return ok ? c.json({ ok: true }) : fail(c, 404, "not_found", "Account pool not found");
  });
  app.post(`${AccountVaultRoutes.pools}/:id/probe`, async (c) => {
    const force = c.req.query("force") === "true";
    const probed = await host.accountPools.probeAll(c.req.param("id"), c.req.raw.signal, { force });
    host.usage.invalidateQuotas();
    return c.json(probed);
  });
  app.post(`${AccountVaultRoutes.pools}/:id/members/:memberId/clear-cooldown`, (c) => {
    return c.json(host.accountPools.clearCooldown(c.req.param("id"), c.req.param("memberId")));
  });

  async function observeAccountAction(
    executorId: string,
    profileId: string | null,
    profileRevision: string | number | undefined,
    action: "switch" | "logout",
    target: Parameters<typeof accountReadback>[1],
  ) {
    host.caches.nativeSessions.clear();
    host.runtime.invalidateIdleSessionsForExecutor(executorId);
    const profile = profileId ? host.profiles.get(profileId) : null;
    // A probe itself updates updatedAt. Profiles without a configuration revision keep their creation identity until the first launch configuration edit.
    const matches = profile && (profile.configRevision ?? profile.createdAt) === profileRevision;
    const probe = matches ? await host.profiles.probeAfterSignIn(profile.id).catch(() => null) : null;
    await host.executors.refreshOne(executorId, { invalidate: true });
    const executor = host.executors.info(executorId);
    const liveProfile = profileId ? host.profiles.get(profileId) : null;
    const auth = profileId
      ? liveProfile && (liveProfile.configRevision ?? liveProfile.createdAt) === profileRevision
        ? probe
        : null
      : !executor?.readiness.catalogFallback && probesNativeAccount(repo, executorId)
        ? executor?.auth
        : null;
    return { ok: true, readback: accountReadback(action, target, auth), ...(executor ? { executor } : {}) };
  }
  app.post("/api/executors/:executor/account/switch", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const execId = ExecutorId.safeParse(c.req.param("executor"));
    if (!execId.success) return fail(c, 404, "not_found", "Executor not found");
    const adapter = host.executors.adapter(execId.data);
    if (!adapter?.auth?.switchAccount)
      return fail(c, 400, "unsupported", "This executor does not support native account switching");
    const body = z
      .object({
        accountId: z.string().min(1),
        provider: z.string().nullable().optional(),
        workspaceAccountId: z.string().nullable().optional(),
        profileId: z.string().min(1).nullable().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Specify a target account");
    let env: NodeJS.ProcessEnv = accountCommandEnv(host.repo, execId.data, host.executors.runtimeEnv());
    let extraArgs: string[] | undefined;
    const profileId = body.data.profileId ?? null;
    let profileRevision: string | number | undefined;
    if (profileId) {
      const profile = host.profiles.get(profileId);
      profileRevision = profile?.configRevision ?? profile?.createdAt;
      if (!profile) return fail(c, 404, "not_found", "Isolated account profile not found");
      if (profile.executor !== execId.data) {
        return fail(c, 400, "bad_request", "Isolated account profile does not match this executor");
      }
      const launch = profileLaunchConfig(profile, host.vault);
      env = { ...env, ...launch.env };
      if (launch.extraArgs.length > 0) extraArgs = launch.extraArgs;
    }
    await adapter.auth.switchAccount({
      accountId: body.data.accountId,
      provider: body.data.provider ?? null,
      workspaceAccountId: body.data.workspaceAccountId ?? null,
      env,
      ...(extraArgs ? { extraArgs } : {}),
    });
    return c.json(await observeAccountAction(execId.data, profileId, profileRevision, "switch", body.data));
  });
  app.post("/api/executors/:executor/account/logout", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const execId = ExecutorId.safeParse(c.req.param("executor"));
    if (!execId.success) return fail(c, 404, "not_found", "Executor not found");
    const adapter = host.executors.adapter(execId.data);
    const body = z
      .strictObject({
        provider: z.string().trim().min(1).nullable().optional(),
        accountId: z.string().trim().min(1).nullable().optional(),
        profileId: z.string().min(1).nullable().optional(),
      })
      .safeParse(await optionalJsonBody(c));
    let env: NodeJS.ProcessEnv = accountCommandEnv(host.repo, execId.data, host.executors.runtimeEnv());
    let extraArgs: string[] | undefined;
    if (!body.success) return fail(c, 400, "bad_request", "Invalid sign-out target");
    const profileId = body.data.profileId ?? null;
    let profileRevision: string | number | undefined;
    if (!profileId && host.authService.disconnectMagpie(execId.data, body.data.provider, body.data.accountId)) {
      host.caches.nativeSessions.clear();
      host.runtime.invalidateIdleSessionsForExecutor(execId.data);
      await host.executors.refreshOne(execId.data, { invalidate: true });
      return c.json({ ok: true, readback: "unknown", executor: host.executors.info(execId.data) });
    }
    if (!adapter?.auth?.logout)
      return fail(c, 400, "unsupported", "This executor does not support one-click sign-out yet");
    if (profileId) {
      const profile = host.profiles.get(profileId);
      profileRevision = profile?.configRevision ?? profile?.createdAt;
      if (!profile) return fail(c, 404, "not_found", "Isolated account profile not found");
      if (profile.executor !== execId.data) {
        return fail(c, 400, "bad_request", "Isolated account profile does not match this executor");
      }
      const launch = profileLaunchConfig(profile, host.vault);
      env = { ...env, ...launch.env };
      if (launch.extraArgs.length > 0) extraArgs = launch.extraArgs;
    }
    await adapter.auth.logout({
      provider: body.data.provider ?? null,
      accountId: body.data.accountId ?? null,
      env,
      ...(extraArgs ? { extraArgs } : {}),
    });
    return c.json(await observeAccountAction(execId.data, profileId, profileRevision, "logout", body.data));
  });

  // ── observation ──
  const FocusBody = z.object({
    streamId: z.string().min(1).max(128),
    agentIds: z.array(z.string().min(1).max(128)).max(32).nullable(),
    profile: StreamProfile.optional(),
    workspaceId: z.string().min(1).max(128).nullable().optional(),
    deltaWindowMs: z.number().int().min(0).max(250).nullable().optional(),
  });
  app.post(Routes.eventsFocus, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const parsed = FocusBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", "Invalid focus update request");
    const authorityId = c.get("access")?.authorityId ?? "local-operator";
    const streamKey = `${authorityId}:${parsed.data.streamId}`;
    const entry = activeStreams.get(streamKey);
    if (!entry || entry.authorityId !== authorityId) return fail(c, 404, "not_found", "Event stream not found");
    entry.focusAgents = parsed.data.agentIds === null ? null : new Set(parsed.data.agentIds);
    if (parsed.data.profile) entry.profile = parsed.data.profile;
    if (parsed.data.deltaWindowMs !== undefined) entry.deltaWindowMs = parsed.data.deltaWindowMs;
    if (parsed.data.workspaceId !== undefined) {
      const grant = grantOf(c);
      const nextWsId = parsed.data.workspaceId;
      if (nextWsId === null) {
        host.workspaceWatcher.setStreamWorkspace(streamKey, null);
      } else if (!grant || visibleWorkspace(host, grant, nextWsId)) {
        host.workspaceWatcher.setStreamWorkspace(streamKey, nextWsId);
      }
    }
    return c.json({ ok: true });
  });

  app.get(Routes.events, async (c) => {
    const includeSnapshot = c.req.query("includeSnapshot") === "1";
    let initialSnapshotFrame: { event: "snapshot" | "snapshot.unchanged"; payload: string; seq: number } | null = null;
    let since = Number(c.req.query("since") ?? "0");
    if (includeSnapshot) {
      // Single-stream combined cold-boot: fetch/reuse authorized snapshot via the existing snapshot route
      // (preserving ETag 304, compact, deferHeavy, archivedLimit, and scope rules) and emit it as frame 0.
      const snapUrl = new URL(c.req.url);
      snapUrl.pathname = Routes.snapshot;
      snapUrl.searchParams.delete("includeSnapshot");
      snapUrl.searchParams.delete("since");
      snapUrl.searchParams.delete("streamId");
      snapUrl.searchParams.delete("focus");
      snapUrl.searchParams.delete("workspaceId");
      snapUrl.searchParams.delete("profile");
      snapUrl.searchParams.delete("deltaMs");
      const snapHeaders = new Headers(c.req.raw.headers);
      snapHeaders.delete("accept");
      snapHeaders.delete("accept-encoding");
      snapHeaders.delete("last-event-id");
      const snapRes = await app.fetch(new Request(snapUrl, { headers: snapHeaders, signal: c.req.raw.signal }), c.env);
      if (snapRes.status === 304) {
        const hdrSeq = Number(snapRes.headers.get("x-ramulus-seq") ?? repo.lastSeq());
        const resolvedSeq = Number.isSafeInteger(hdrSeq) ? hdrSeq : repo.lastSeq();
        const etag = snapRes.headers.get("etag") ?? null;
        initialSnapshotFrame = {
          event: "snapshot.unchanged",
          payload: JSON.stringify({ seq: resolvedSeq, etag }),
          seq: resolvedSeq,
        };
        since = resolvedSeq;
      } else if (snapRes.ok) {
        const text = await snapRes.text();
        const hdrSeq = Number(snapRes.headers.get("x-ramulus-seq") ?? "");
        const etag = snapRes.headers.get("etag") ?? null;
        let parsedSeq = Number.isSafeInteger(hdrSeq) ? hdrSeq : repo.lastSeq();
        try {
          const parsed = JSON.parse(text) as { seq?: unknown };
          if (typeof parsed.seq === "number" && Number.isSafeInteger(parsed.seq)) {
            parsedSeq = Math.max(parsedSeq, parsed.seq);
          }
        } catch {
          // Keep header/repo seq
        }
        initialSnapshotFrame = {
          event: "snapshot",
          payload: `{"etag":${JSON.stringify(etag)},"seq":${parsedSeq},"snapshot":${text}}`,
          seq: parsedSeq,
        };
        since = parsedSeq;
      } else {
        return snapRes;
      }
    }
    const lastSeqNow = repo.lastSeq();
    if (!Number.isSafeInteger(since) || since < repo.oldestResumableSeq() || since > lastSeqNow) {
      return fail(c, 410, "resync", "Full resync required");
    }
    const parsedProfileEarly = StreamProfile.safeParse(c.req.query("profile"));
    const initialProfile: StreamProfile = parsedProfileEarly.success
      ? parsedProfileEarly.data
      : relay
        ? "constrained"
        : "local";
    if (initialProfile !== "local" && lastSeqNow - since > NON_LOCAL_REPLAY_MAX_EVENTS) {
      return fail(c, 410, "resync", "Full resync required");
    }
    const grant = grantOf(c);
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);
    const isScoped = Boolean(grant || ap || companionPrincipal);
    const authorityId = c.get("access")?.authorityId ?? "local-operator";
    const streamId = c.req.query("streamId")?.slice(0, 128) || "";
    const streamKey = streamId ? `${authorityId}:${streamId}` : "";
    const rawInitialWsId = c.req.query("workspaceId")?.trim().slice(0, 128) || "";
    const initialWorkspaceId = rawInitialWsId.length > 0 ? rawInitialWsId : null;
    const allWorkspacesGrant = Boolean(
      grant && !ap && !companionPrincipal && (grant.scope === "all_workspaces" || grant.scope === "full"),
    );
    const focusParam = c.req.query("focus");
    const initialFocus: Set<string> | null =
      focusParam === undefined
        ? null
        : new Set(
            focusParam
              .split(",")
              .map((part) => part.trim())
              .filter(Boolean)
              .slice(0, 32),
          );
    const deltaMsRaw = c.req.query("deltaMs");
    const parsedDeltaMs = deltaMsRaw !== undefined ? Number.parseInt(deltaMsRaw, 10) : Number.NaN;
    const initialDeltaWindowMs =
      Number.isSafeInteger(parsedDeltaMs) && parsedDeltaMs >= 0 && parsedDeltaMs <= 250 ? parsedDeltaMs : null;
    const streamState = {
      authorityId,
      focusAgents: initialFocus,
      profile: initialProfile,
      deltaWindowMs: initialDeltaWindowMs,
    };

    const isVisible = (
      event:
        | HostEvent
        | StreamDelta
        | CompanionStreamPhase
        | CompanionTraceStreamEvent
        | SoftwareStreamEvent
        | SlashCommandsStreamEvent
        | WorkspaceChangesStreamEvent
        | WorktreeDiscoveryStreamEvent
        | HistoryIndexStreamEvent
        | McpOAuthStreamEvent
        | GitCloneProgressEvent,
    ): boolean => {
      if (grant && !visibleEvent(host, grant, event)) return false;
      if (ap) {
        if (
          !("seq" in event) &&
          event.type !== "item.delta" &&
          event.type !== "companion.phase" &&
          event.type !== "companion.trace.entry"
        )
          return false;
        if (!host.agentAccess.visibleEvent(ap, event)) return false;
      }
      if (companionPrincipal) {
        if (!("seq" in event) && event.type !== "companion.phase" && event.type !== "companion.trace.entry")
          return false;
        if (!host.agentAccess.visibleEventForCompanion(companionPrincipal, event)) return false;
      }
      return true;
    };

    c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
    const pushOwnerId = grant ? grant.id : authorityId;
    return streamEvents(
      c,
      (push, _finish, abort) => {
        if (streamKey) {
          activeStreams.set(streamKey, streamState);
          if (initialWorkspaceId && (!grant || visibleWorkspace(host, grant, initialWorkspaceId))) {
            host.workspaceWatcher.setStreamWorkspace(streamKey, initialWorkspaceId);
          }
        }
        host.push.noteStreamOpen(pushOwnerId);
        const batch = new Map<string, StreamDelta>();
        let batchTimer: ReturnType<typeof setTimeout> | null = null;
        let lastBatchFlushAt = 0;
        let pendingCursorSeq: number | null = null;
        let cursorTimer: ReturnType<typeof setTimeout> | null = null;

        const flushBatch = () => {
          if (batchTimer) {
            clearTimeout(batchTimer);
            batchTimer = null;
          }
          if (!batch.size) return;
          lastBatchFlushAt = Date.now();
          const deltas = [...batch.values()];
          batch.clear();
          push(frame("deltas", { type: "item.deltas", deltas }), { droppable: true });
        };

        const flushPendingCursor = () => {
          if (cursorTimer) {
            clearTimeout(cursorTimer);
            cursorTimer = null;
          }
          if (pendingCursorSeq === null) return;
          const seq = pendingCursorSeq;
          pendingCursorSeq = null;
          push(hostFrame({ type: "host.cursor", seq }), { seq });
        };

        const durableConversationAgentId = (raw: HostEvent): string | null => {
          if (raw.type === "item.upserted") {
            // Always forward permission_request & question items even for unfocused agents so Mobile Hub / badges
            // keep 1-tap pending previews fresh in real time without N+1 conversation fetches.
            if (raw.item.kind === "permission_request" || raw.item.kind === "question") return null;
            return raw.item.agentId;
          }
          if (raw.type === "turn.upserted") return raw.turn.agentId;
          if (raw.type === "item.removed") return raw.agentId;
          return null;
        };

        const collapseDurableCursor = (seq: number) => {
          pendingCursorSeq = pendingCursorSeq === null ? seq : Math.max(pendingCursorSeq, seq);
          cursorTimer ??= setTimeout(() => {
            flushBatch();
            flushPendingCursor();
          }, CURSOR_COLLAPSE_MS);
        };

        const unwatch = grant ? host.devices.watch(grant, abort) : undefined;
        const unsubscribeHints =
          relay &&
          grant &&
          !ap &&
          !companionPrincipal &&
          grant.paths.includes("relay") &&
          c.req.query("pathHints") === "1" &&
          !isDirectPeerRequest(c.req.raw)
            ? host.remoteAccess.watchPathHints(() => push(`${RELAY_PATH_HINT}\n\n`, { droppable: true }))
            : undefined;
        const unsubscribeCursor =
          ap || companionPrincipal || (grant && !grant.capabilities.includes("read"))
            ? undefined
            : host.browser.subscribeCursor((event, workspaceId) => {
                if (grant && workspaceId && !visibleWorkspace(host, grant, workspaceId)) return;
                push(frame("browser-cursor", event), { droppable: true });
              });
        const unsubscribe = subscribeBroadcast((raw, getSerialized, getCompactSerialized) => {
          if (isScoped && !isVisible(raw)) {
            if ("seq" in raw) collapseDurableCursor(raw.seq);
            return;
          }
          if ("seq" in raw) {
            if (streamState.profile !== "local") {
              if (streamState.focusAgents !== null) {
                const cid = durableConversationAgentId(raw);
                if (cid !== null && !streamState.focusAgents.has(cid)) {
                  collapseDurableCursor(raw.seq);
                  return;
                }
              }
            }
            flushBatch();
            // The visible durable event itself advances seq past any pending hidden cursor; discard redundant host.cursor.
            if (cursorTimer) {
              clearTimeout(cursorTimer);
              cursorTimer = null;
            }
            pendingCursorSeq = null;
            if ((ap || companionPrincipal) && raw.type === "executors.updated") {
              push(hostFrame({ ...raw, executors: raw.executors.map(executorForAgent) }), { seq: raw.seq });
              return;
            }
            if ((ap || companionPrincipal) && raw.type === "agent.upserted") {
              push(hostFrame({ ...raw, agent: agentWithoutAccounts(raw.agent) }), { seq: raw.seq });
              return;
            }
            if (grant && raw.type === "host.permissions.updated") {
              push(hostFrame({ ...raw, settings: scopePermissionSettings(host, grant, raw.settings) }), {
                seq: raw.seq,
              });
              return;
            }
            if (streamState.profile !== "local") {
              const compact = getCompactSerialized();
              if (compact) {
                push(compact.value, { bytes: compact.bytes, seq: raw.seq });
                return;
              }
            }
            const serialized = getSerialized();
            push(serialized.value, { bytes: serialized.bytes, seq: raw.seq });
            return;
          }
          if (raw.type !== "item.delta") {
            if (grant && raw.type === "worktree.discovery.updated") {
              const scopedIds = raw.projectIds.filter((pid) => visibleProject(host, grant, pid));
              if (raw.projectIds.length > 0 && scopedIds.length === 0) return;
              push(hostFrame({ ...raw, projectIds: scopedIds }));
              return;
            }
            const serialized = getSerialized();
            push(serialized.value, { bytes: serialized.bytes });
            return;
          }
          // Ephemeral delta: drop unfocused agents when client registered a focus list.
          if (streamState.focusAgents !== null && !streamState.focusAgents.has(raw.agentId)) return;
          const windowMs =
            streamState.deltaWindowMs !== null
              ? streamState.deltaWindowMs
              : relay
                ? RELAY_DEFAULT_DELTA_WINDOW_MS
                : streamState.profile === "constrained"
                  ? CONSTRAINED_DELTA_WINDOW_MS
                  : streamState.profile === "lan"
                    ? 16
                    : 0;
          if (windowMs <= 0) {
            flushBatch();
            const serialized = getSerialized();
            push(serialized.value, { bytes: serialized.bytes, droppable: true });
            return;
          }
          const key = `${raw.itemId}:${raw.field}`;
          const prev = batch.get(key);
          if (prev && prev.offset + prev.delta.length === raw.offset) {
            prev.delta += raw.delta;
          } else {
            if (prev) {
              // Flush only the single gapped key instead of forcing unrelated streaming items out of the batch.
              batch.delete(key);
              push(frame("deltas", { type: "item.deltas", deltas: [prev] }), { droppable: true });
            }
            batch.set(key, { ...raw });
          }
          if (!batchTimer && Date.now() - lastBatchFlushAt >= windowMs) {
            flushBatch();
            return;
          }
          batchTimer ??= setTimeout(flushBatch, windowMs);
        });
        return () => {
          if (batchTimer) clearTimeout(batchTimer);
          if (cursorTimer) clearTimeout(cursorTimer);
          batch.clear();
          if (streamKey && activeStreams.get(streamKey) === streamState) {
            activeStreams.delete(streamKey);
            host.workspaceWatcher.removeStream(streamKey);
          }
          host.push.noteStreamClosed(pushOwnerId);
          unsubscribeCursor?.();
          unsubscribeHints?.();
          unsubscribe();
          unwatch?.();
        };
      },
      function* () {
        if (initialSnapshotFrame) {
          yield {
            value: `event: ${initialSnapshotFrame.event}\ndata: ${initialSnapshotFrame.payload}\n\n`,
            seq: initialSnapshotFrame.seq,
          };
        }
        // Subscribe before freezing the replay boundary. The live queue covers later commits.
        const replayThrough = repo.lastSeq();
        let cursor = since;
        let hiddenCursorSeq: number | null = null;
        const compactRemoteReplay = initialProfile !== "local";
        const replayFocus = compactRemoteReplay ? streamState.focusAgents : null;
        const projectReplayRow = (
          seq: number,
          data: string,
          parsedEvent?: Record<string, unknown> | null,
        ): string | null => {
          if (!compactRemoteReplay) return rawHostFrame(seq, data);
          const mayProject =
            data.includes('"turn.upserted"') ||
            data.includes('"item.upserted"') ||
            data.includes('"item.removed"') ||
            data.includes('"executors.updated"');
          if (!mayProject) return rawHostFrame(seq, data);
          let parsed = parsedEvent ?? null;
          if (!parsed) {
            try {
              const rawParsed: unknown = JSON.parse(data);
              if (rawParsed && typeof rawParsed === "object" && !Array.isArray(rawParsed)) {
                parsed = rawParsed as Record<string, unknown>;
              }
            } catch {
              return rawHostFrame(seq, data);
            }
          }
          if (!parsed) return rawHostFrame(seq, data);
          const ev = { ...parsed, seq } as HostEvent;
          if (replayFocus !== null) {
            const cid =
              ev.type === "item.upserted"
                ? ev.item.kind === "permission_request" || ev.item.kind === "question"
                  ? null
                  : ev.item.agentId
                : ev.type === "turn.upserted"
                  ? ev.turn.agentId
                  : ev.type === "item.removed"
                    ? ev.agentId
                    : null;
            if (cid !== null && !replayFocus.has(cid)) return null;
          }
          if (ev.type === "item.upserted" && ev.item.kind === "tool_call" && ev.item.status !== "running") {
            const compactItem = projectCompactToolCallItem(ev.item);
            if (compactItem !== ev.item) return hostFrame({ ...ev, item: compactItem });
          }
          if (ev.type === "executors.updated") {
            let compactedAny = false;
            const compactExecutors = ev.executors.map((exec) => {
              const next = projectCompactExecutor(exec);
              if (next !== exec) compactedAny = true;
              return next;
            });
            if (compactedAny) return hostFrame({ ...ev, executors: compactExecutors });
          }
          return rawHostFrame(seq, data);
        };
        while (cursor < replayThrough) {
          const replayStartedAt = hostPerfStart();
          const rows = repo.replayBatch(cursor, replayThrough, REPLAY_BATCH_SIZE, REPLAY_READ_BYTES);
          hostPerfEnd("host.replay", replayStartedAt, { count: rows.length });
          if (rows.length === 0) break;
          if (!isScoped) {
            for (const row of rows) {
              const frameText = projectReplayRow(row.seq, row.data);
              if (frameText !== null) {
                hiddenCursorSeq = null;
                yield { value: frameText, seq: row.seq };
              } else {
                hiddenCursorSeq = row.seq;
              }
            }
          } else {
            let filteredInBatch = 0;
            for (const row of rows) {
              if (allWorkspacesGrant && isAlwaysVisibleAllWorkspaceEventJson(row.data)) {
                const frameText = projectReplayRow(row.seq, row.data);
                if (frameText !== null) {
                  hiddenCursorSeq = null;
                  yield { value: frameText, seq: row.seq };
                } else {
                  hiddenCursorSeq = row.seq;
                }
                continue;
              }
              filteredInBatch += 1;
              if (filteredInBatch >= 250) {
                filteredInBatch = 0;
                yield { value: "" };
              }
              let parsedEvent: Record<string, unknown> | null = null;
              try {
                const rawParsed: unknown = JSON.parse(row.data);
                if (rawParsed && typeof rawParsed === "object" && !Array.isArray(rawParsed)) {
                  parsedEvent = rawParsed as Record<string, unknown>;
                }
              } catch (error) {
                host.health.record({
                  subsystem: "storage",
                  code: "corrupt_row_events",
                  severity: "warn",
                  repaired: true,
                  detail: `Skipped malformed SSE replay event seq=${row.seq}: ${error instanceof Error ? error.message : String(error)}`,
                });
              }
              if (!parsedEvent) {
                hiddenCursorSeq = row.seq;
                continue;
              }
              const event = { ...parsedEvent, seq: row.seq } as HostEvent;
              if (isVisible(event)) {
                const frameText =
                  (ap || companionPrincipal) && event.type === "executors.updated"
                    ? hostFrame({ ...event, executors: event.executors.map(executorForAgent) })
                    : (ap || companionPrincipal) && event.type === "agent.upserted"
                      ? hostFrame({ ...event, agent: agentWithoutAccounts(event.agent) })
                      : grant && event.type === "host.permissions.updated"
                        ? hostFrame({ ...event, settings: scopePermissionSettings(host, grant, event.settings) })
                        : projectReplayRow(row.seq, row.data, parsedEvent);
                if (frameText !== null) {
                  // Visible durable event supersedes any prior hidden cursor seq without emitting a redundant host.cursor frame.
                  hiddenCursorSeq = null;
                  yield { value: frameText, seq: row.seq };
                } else {
                  hiddenCursorSeq = row.seq;
                }
              } else {
                hiddenCursorSeq = row.seq;
              }
            }
          }
          const lastRow = rows.at(-1);
          if (!lastRow) break;
          cursor = lastRow.seq;
        }
        if (hiddenCursorSeq !== null) {
          yield { value: hostFrame({ type: "host.cursor", seq: hiddenCursorSeq }), seq: hiddenCursorSeq };
        }
      },
      { pingMs: isDirectPeerRequest(c.req.raw) ? PING_MS : undefined },
    );
  });

  // ── terminals ──
  const terminalReadAccess = (c: Context<HostEnv>, workspaceId?: string): boolean => {
    if (!workspaceId) return false;
    const grant = grantOf(c);
    if (grant) {
      return grant.capabilities.includes("read") && visibleWorkspace(host, grant, workspaceId);
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      return host.agentAccess.workspaceVisible(ap, workspaceId);
    }
    const companionPrincipal = companionPrincipalOf(c);
    if (companionPrincipal) {
      if (companionPrincipal.role !== "main" || isCompanionPrincipalReadOnly(companionPrincipal)) {
        return false;
      }
      const access = host.agentAccess.companionWorkspaceAccessFor(companionPrincipal, workspaceId);
      return access !== "none";
    }
    return true;
  };
  const terminalWriteAccess = (c: Context<HostEnv>, workspaceId?: string): boolean => {
    if (!workspaceId) return false;
    const grant = grantOf(c);
    if (grant) {
      return grant.capabilities.includes("operate") && visibleWorkspace(host, grant, workspaceId);
    }
    const ap = agentPrincipalOf(c);
    if (ap) {
      return host.agentAccess.canMutateWorkspace(ap) && host.agentAccess.workspaceVisible(ap, workspaceId);
    }
    const companionPrincipal = companionPrincipalOf(c);
    if (companionPrincipal) {
      if (companionPrincipal.role !== "main" || isCompanionPrincipalReadOnly(companionPrincipal)) return false;
      const access = host.agentAccess.companionWorkspaceAccessFor(companionPrincipal, workspaceId);
      return access === "workspace";
    }
    return true;
  };
  const CreateTerminalBody = z.object({
    cols: z.number().int().positive().max(1000).optional(),
    rows: z.number().int().positive().max(1000).optional(),
    name: z.string().trim().max(80).nullable().optional(),
    customTitle: z.string().trim().max(160).nullable().optional(),
    cwd: z.string().trim().max(1024).nullable().optional(),
    command: z.string().max(4096).nullable().optional(),
    lifecycle: RuntimeSessionLifecycle.optional(),
    reuse: z.boolean().optional(),
  });
  const UpdateTerminalBody = z.object({
    name: z.string().trim().max(80).nullable().optional(),
    customTitle: z.string().trim().max(160).nullable().optional(),
  });
  const SignalTerminalBody = z.object({
    signal: z.enum(["SIGINT", "SIGTERM", "SIGKILL"]),
  });
  const TerminalInputBody = z.object({
    data: z.string().max(TERMINAL_INPUT_MAX_LENGTH),
  });
  const resolveContainedTerminalCwd = async (workspaceRoot: string, requestedCwd: string): Promise<string | null> => {
    try {
      const rootReal = await realpath(workspaceRoot);
      const candidate = isAbsolute(requestedCwd) ? requestedCwd : join(rootReal, requestedCwd);
      const candReal = await realpath(candidate);
      const rel = relative(rootReal, candReal);
      if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
      const st = await stat(candReal);
      return st.isDirectory() ? candReal : null;
    } catch {
      return null;
    }
  };
  app.get(Routes.allTerminals, (c) => {
    const runningOnly = c.req.query("running") === "1" || c.req.query("running") === "true";
    const list = terminals.list().filter((t) => terminalReadAccess(c, t.workspaceId) && (!runningOnly || t.running));
    return c.json(list);
  });
  app.get("/api/workspaces/:id/terminals", (c) => {
    const ws = localWorkspace(c.req.param("id"));
    if (!ws || !terminalReadAccess(c, ws.id)) return fail(c, 404, "not_found", "Workspace not found");
    return c.json(terminals.list(ws.id));
  });
  app.get("/api/terminals/:id", (c) => {
    const id = c.req.param("id");
    const info = terminals.info(id);
    if (!info || !terminalReadAccess(c, info.workspaceId)) return fail(c, 404, "not_found", "Terminal not found");
    return c.json(info);
  });
  app.patch("/api/terminals/:id", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal not found");
    }
    const ap = agentPrincipalOf(c);
    if (ap && term.info.ownerKind !== "agent" && term.info.agentId !== ap.agentId) {
      return fail(c, 403, "not_owner", "Agents can only rename their own terminals");
    }
    const parsed = UpdateTerminalBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "bad_request", formatZodIssue(parsed.error, "Invalid terminal update"));
    const updated = terminals.rename(id, {
      ...(parsed.data.customTitle !== undefined ? { customTitle: parsed.data.customTitle } : {}),
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    });
    return updated ? c.json(updated) : fail(c, 404, "not_found", "Terminal not found");
  });
  app.get("/api/terminals/:id/buffer", (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalReadAccess(c, term.info.workspaceId)) return fail(c, 404, "not_found", "Terminal not found");
    const tailRaw = c.req.query("tailLines");
    const tailLines = tailRaw ? Number.parseInt(tailRaw, 10) : undefined;
    const sinceRaw = c.req.query("since");
    const since = sinceRaw !== undefined ? Number.parseInt(sinceRaw, 10) : undefined;
    const stripAnsi = c.req.query("stripAnsi") === "1";
    const buf = terminals.readBuffer(id, {
      ...(tailLines !== undefined && Number.isFinite(tailLines) ? { tailLines } : {}),
      ...(since !== undefined && Number.isFinite(since) ? { since } : {}),
      stripAnsi,
    });
    return buf ? c.json(buf) : fail(c, 404, "not_found", "Terminal not found");
  });
  app.post("/api/workspaces/:id/terminals", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const ws = localWorkspace(c.req.param("id"));
    if (!ws || !terminalWriteAccess(c, ws.id)) return fail(c, 404, "not_found", "Workspace not found");
    if (ws.unavailable) return fail(c, 400, "workspace_unavailable", ws.unavailable);
    const signal = c.req.raw.signal;
    if (signal.aborted) return c.body(null, 204);
    const text = await c.req.text().catch(() => null);
    let parsedBody: z.infer<typeof CreateTerminalBody> = {};
    if (text !== "") {
      try {
        parsedBody = CreateTerminalBody.parse(JSON.parse(text ?? ""));
      } catch {
        return fail(c, 400, "bad_request", "Invalid terminal options or dimensions");
      }
    }
    const grant = grantOf(c);
    if (grant && (!terminalWriteAccess(c, ws.id) || !usableWorkspace(host, grant, ws.id))) {
      return fail(c, 403, "forbidden", "Device grant is invalid or workspace path changed");
    }
    let cwd = ws.path;
    if (parsedBody.cwd) {
      const contained = await resolveContainedTerminalCwd(ws.path, parsedBody.cwd);
      if (!contained) {
        return fail(c, 400, "invalid_cwd", "Terminal working directory must stay inside the workspace");
      }
      cwd = contained;
    }
    const ap = agentPrincipalOf(c);
    const companionPrincipal = companionPrincipalOf(c);
    const ownerKind = ap || companionPrincipal ? "agent" : "user";
    const agentId = ap?.agentId ?? companionPrincipal?.companionId ?? null;
    const revoke = grant ? new AbortController() : null;
    const release = grant && revoke ? host.devices.watch(grant, () => revoke.abort()) : undefined;
    const lifetime = revoke ? AbortSignal.any([signal, revoke.signal]) : signal;
    try {
      return c.json(
        await terminals.create(
          ws.id,
          cwd,
          {
            cols: parsedBody.cols ?? 80,
            rows: parsedBody.rows ?? 24,
            ...(parsedBody.name !== undefined ? { name: parsedBody.name } : {}),
            ...(parsedBody.customTitle !== undefined ? { customTitle: parsedBody.customTitle } : {}),
            ...(parsedBody.command !== undefined ? { command: parsedBody.command } : {}),
            ownerKind,
            agentId,
            lifecycle: parsedBody.lifecycle ?? (ownerKind === "agent" ? "task" : "workspace"),
            reuse: parsedBody.reuse ?? false,
          },
          lifetime,
        ),
      );
    } catch (err) {
      if (signal.aborted) return c.body(null, 204);
      if (revoke?.signal.aborted) return fail(c, 401, "device_unauthorized", "Device grant is invalid or revoked");
      throw err;
    } finally {
      release?.();
    }
  });
  app.delete("/api/terminals/:id", (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const ap = agentPrincipalOf(c);
    if (ap && term.info.ownerKind !== "agent" && term.info.agentId !== ap.agentId) {
      return fail(c, 403, "not_owner", "Agents can only close their own terminals");
    }
    terminals.close(id);
    return c.json({ ok: true });
  });
  app.post("/api/terminals/:id/input", limitBody(TERMINAL_INPUT_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const body = TerminalInputBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Invalid input format");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    if (!terminals.write(id, body.data.data)) return fail(c, 404, "not_found", "Terminal is closed");
    return c.json({ ok: true });
  });
  app.post("/api/terminals/:id/resize", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const size = Size.safeParse(await c.req.json().catch(() => null));
    if (!size.success) return fail(c, 400, "bad_request", "Invalid terminal dimensions");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    if (
      !terminals.resize(id, size.data.cols, size.data.rows, {
        clientId: size.data.clientId,
        claim: size.data.claim,
      })
    ) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    return c.json({ ok: true });
  });
  app.post("/api/terminals/:id/activity", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const body = z
      .object({
        state: TerminalActivityState,
        source: z.string().max(40).nullable().optional(),
        summary: z.string().max(160).nullable().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", "Invalid terminal activity payload");
    const term = terminals.get(id);
    const access = c.get("access");
    const scopedMatch = access?.authorityId === `terminal-activity:${id}`;
    if (!term || (!scopedMatch && !terminalWriteAccess(c, term.info.workspaceId))) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const updated = terminals.reportActivity(id, body.data);
    if (!updated) return fail(c, 404, "not_found", "Terminal is closed");
    return c.json({ ok: true, terminal: updated });
  });
  app.post("/api/terminals/:id/activity/read", limitBody(CONTROL_BODY_BYTES), (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalReadAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const updated = terminals.markActivityRead(id);
    if (!updated) return fail(c, 404, "not_found", "Terminal is closed");
    return c.json({ ok: true, terminal: updated });
  });
  app.post("/api/terminals/:id/restart", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal not found");
    }
    const ap = agentPrincipalOf(c);
    if (ap && term.info.ownerKind !== "agent" && term.info.agentId !== ap.agentId) {
      return fail(c, 403, "not_owner", "Agents can only restart their own terminals");
    }
    const raw = await c.req.json().catch(() => ({}));
    const body = z
      .object({
        cols: z.number().int().positive().max(1000).optional(),
        rows: z.number().int().positive().max(1000).optional(),
        command: z.string().max(4096).nullable().optional(),
      })
      .safeParse(raw ?? {});
    if (!body.success) return fail(c, 400, "bad_request", formatZodIssue(body.error, "Invalid restart options"));
    const restartOpts: { cols?: number; rows?: number; command?: string | null } = {
      ...(body.data.cols !== undefined ? { cols: body.data.cols } : {}),
      ...(body.data.rows !== undefined ? { rows: body.data.rows } : {}),
      ...(body.data.command !== undefined ? { command: body.data.command } : {}),
    };
    const next = await terminals.restart(id, restartOpts);
    return next ? c.json(next) : fail(c, 404, "not_found", "Terminal not found");
  });
  app.post("/api/terminals/:id/signal", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const id = c.req.param("id");
    const term = terminals.get(id);
    if (!term || !terminalWriteAccess(c, term.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const body = SignalTerminalBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", formatZodIssue(body.error, "Invalid terminal signal"));
    if (!terminals.sendSignal(id, body.data.signal)) return fail(c, 404, "not_found", "Terminal is closed");
    return c.json({ ok: true });
  });
  app.post("/api/terminals/:id/stream-ticket", limitBody(CONTROL_BODY_BYTES), (c) => {
    const id = c.req.param("id");
    const terminal = terminals.get(id);
    if (!terminal || !terminalReadAccess(c, terminal.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const grant = grantOf(c);
    const writable = terminalWriteAccess(c, terminal.info.workspaceId);
    const ticket = host.terminalWs.issueStreamTicket(id, {
      workspaceId: terminal.info.workspaceId,
      writable,
      deviceGrantId: grant?.id ?? null,
    });
    return c.json(ticket);
  });
  app.get("/api/terminals/:id/stream", (c) => {
    const id = c.req.param("id");
    const terminal = terminals.get(id);
    if (!terminal || !terminalReadAccess(c, terminal.info.workspaceId))
      return fail(c, 404, "not_found", "Terminal is closed");
    const sinceRaw = c.req.query("since") ?? c.req.header("last-event-id");
    const since = sinceRaw !== undefined ? Number.parseInt(sinceRaw, 10) : undefined;
    const grant = grantOf(c);
    c.header("x-ramulus-instance-id", host.identity.identity.instanceId);
    const bpToken = Symbol(`term-sse:${id}`);
    return streamEvents(
      c,
      (push, finish, abort) => {
        const unwatch = grant ? host.devices.watch(grant, abort) : undefined;
        const detach = terminals.attach(
          id,
          (m) => {
            if (m.type === "data") push(frame("data", m.data, m.cursor));
            else {
              push(frame("exit", m.exitCode));
              finish();
            }
          },
          since !== undefined && Number.isFinite(since) ? { since } : undefined,
        );
        return () => {
          terminals.setBackpressure(id, bpToken, false);
          detach();
          unwatch?.();
        };
      },
      undefined,
      {
        onBackpressure: (paused) => terminals.setBackpressure(id, bpToken, paused),
        pingMs: isDirectPeerRequest(c.req.raw) ? PING_MS : undefined,
      },
    );
  });

  // Full-duplex binary terminal stream over HTTP/RelayMux (`ramulus-terminal-v1` framed with 4B u32_be length prefix).
  // Eliminates per-keystroke serial HTTP POSTs over Relay and WebRTC Direct DataChannel.
  app.post("/api/terminals/:id/stream-duplex", (c) => {
    const id = c.req.param("id");
    const terminal = terminals.get(id);
    if (!terminal || !terminalReadAccess(c, terminal.info.workspaceId)) {
      return fail(c, 404, "not_found", "Terminal is closed");
    }
    const writable = terminalWriteAccess(c, terminal.info.workspaceId);
    const sinceRaw = c.req.query("since");
    const since = sinceRaw !== undefined ? Number.parseInt(sinceRaw, 10) : undefined;
    const grant = grantOf(c);
    const signal = c.req.raw.signal;
    const bpToken = Symbol(`term-duplex:${id}`);
    const clientId = `duplex:${randomUUID()}`;
    const pingIntervalMs = isDirectPeerRequest(c.req.raw) || !relay ? PING_MS : 55_000;

    const framePacket = (pkt: Uint8Array): Uint8Array<ArrayBuffer> => {
      const out = new Uint8Array(4 + pkt.byteLength);
      new DataView(out.buffer).setUint32(0, pkt.byteLength >>> 0, false);
      out.set(pkt, 4);
      return out;
    };

    let cancelOutput = () => {};
    const output = new ReadableStream<Uint8Array>({
      start(controller) {
        let cleanup = () => {};
        let closed = false;
        let pingTimer: ReturnType<typeof setInterval> | null = null;
        const closeAll = () => {
          if (closed) return;
          closed = true;
          if (pingTimer !== null) {
            clearInterval(pingTimer);
            pingTimer = null;
          }
          cleanup();
          try {
            controller.close();
          } catch {
            // Already closed
          }
        };
        cancelOutput = closeAll;
        const enqueuePkt = (pkt: Uint8Array) => {
          if (closed) return;
          try {
            controller.enqueue(framePacket(pkt));
            const desired = controller.desiredSize;
            terminals.setBackpressure(id, bpToken, desired !== null && desired <= 0);
          } catch {
            closeAll();
          }
        };

        const unwatch = grant ? host.devices.watch(grant, closeAll) : undefined;
        const detach = terminals.attach(
          id,
          (m) => {
            if (m.type === "data") enqueuePkt(encodeTerminalDataPacket(m.cursor, m.data));
            else {
              enqueuePkt(encodeTerminalExitPacket(m.exitCode, m.cursor ?? 0));
              closeAll();
            }
          },
          since !== undefined && Number.isFinite(since) ? { since } : undefined,
        );
        const onAbort = () => closeAll();
        signal.addEventListener("abort", onAbort, { once: true });

        cleanup = () => {
          signal.removeEventListener("abort", onAbort);
          terminals.releaseSizeOwner(id, clientId);
          terminals.setBackpressure(id, bpToken, false);
          detach();
          unwatch?.();
        };

        if (closed) {
          cleanup();
          return;
        }
        if (signal.aborted) return closeAll();

        pingTimer = setInterval(() => {
          enqueuePkt(TERMINAL_WS_PING_PACKET);
        }, pingIntervalMs);
        pingTimer.unref?.();

        // Pump length-prefixed client packets (input, resize, ping, ack) from request.body concurrently!
        const reqBody = c.req.raw.body;
        if (reqBody) {
          const reader = reqBody.getReader();
          void (async () => {
            let rx = new Uint8Array(0);
            try {
              while (!closed && !signal.aborted) {
                const { done, value } = await reader.read();
                if (done || closed || signal.aborted) break;
                if (!value || value.byteLength === 0) continue;
                if (rx.byteLength === 0) {
                  rx = value.slice();
                } else {
                  const merged = new Uint8Array(rx.byteLength + value.byteLength);
                  merged.set(rx, 0);
                  merged.set(value, rx.byteLength);
                  rx = merged;
                }
                let offset = 0;
                while (rx.byteLength - offset >= 4) {
                  const pktLen = new DataView(rx.buffer, rx.byteOffset + offset, 4).getUint32(0, false);
                  if (pktLen === 0 || pktLen > 256 * 1024) {
                    closeAll();
                    return;
                  }
                  if (rx.byteLength - offset < 4 + pktLen) break;
                  const pkt = rx.subarray(offset + 4, offset + 4 + pktLen);
                  offset += 4 + pktLen;
                  const decoded = decodeTerminalClientPacket(pkt, TERMINAL_INPUT_MAX_LENGTH * 4);
                  if (!decoded) continue;
                  if (decoded.type === "ping") {
                    enqueuePkt(TERMINAL_WS_PONG_PACKET);
                  } else if (decoded.type === "input" && writable) {
                    terminals.claimSize(id, clientId);
                    terminals.write(id, decoded.data);
                  } else if (decoded.type === "resize" && writable) {
                    terminals.resize(id, decoded.cols, decoded.rows, { clientId, claim: decoded.claim ?? true });
                  }
                }
                if (offset > 0) {
                  rx = offset >= rx.byteLength ? new Uint8Array(0) : rx.slice(offset);
                }
              }
            } catch {
              // Request body closed or aborted
            } finally {
              reader.releaseLock();
            }
          })();
        }
      },
      pull() {
        terminals.setBackpressure(id, bpToken, false);
      },
      cancel() {
        cancelOutput();
      },
    });

    return c.body(output, 200, {
      "content-type": "application/octet-stream",
      "x-ramulus-stream": "1",
      "x-ramulus-instance-id": host.identity.identity.instanceId,
      "cache-control": "no-store",
    });
  });

  registerSpecRoutes(app, host, {
    grantOf: (c) => grantOf(c as Context<HostEnv>),
    agentPrincipalOf: (c) => agentPrincipalOf(c as Context<HostEnv>),
    companionPrincipalOf: (c) => companionPrincipalOf(c as Context<HostEnv>),
    fail: (c, status, code, message) => fail(c, status, code, message),
  });

  registerHistoryRoutes(app, host, {
    grantOf: (c) => grantOf(c as Context<HostEnv>),
    agentPrincipalOf: (c) => agentPrincipalOf(c as Context<HostEnv>),
    companionPrincipalOf: (c) => companionPrincipalOf(c as Context<HostEnv>),
    fail: (c, status, code, message) => fail(c, status, code, message),
  });

  const internalRelayHookContexts = new WeakSet<Context>();
  app.use("/api/hooks/companion/*", limitBody(32 * 1024));
  app.use("/api/hooks/public/*", async (c, next) => {
    if (isInternalRelayWebhookRequest(c.req.raw)) {
      internalRelayHookContexts.add(c);
    }
    await next();
  });
  app.use("/api/hooks/public/*", limitBody(32 * 1024));
  registerCompanionRoutes(app, host.companion, {
    grantOf: (c) => grantOf(c as Context<HostEnv>),
    agentPrincipalOf: (c) => agentPrincipalOf(c as Context<HostEnv>),
    companionPrincipalOf: (c) => companionPrincipalOf(c as Context<HostEnv>),
    isInternalRelayHook: (c) => internalRelayHookContexts.has(c) || isInternalRelayWebhookRequest(c.req.raw),
    fail: (c, status, code, message) => fail(c, status, code, message),
  });

  // ── Local Offline Voice (STT Multi-Model Manager & Local Transcription) ──
  const requireVoiceAdmin = (c: Context<HostEnv>) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "human_only", "Voice settings require a human operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("operate") && !g.capabilities.includes("admin")) {
      return fail(c, 403, "forbidden", "Device grant does not include operate or admin permission");
    }
    return null;
  };
  const parseVoiceDownloadBody = (raw: unknown) => {
    const record = raw && typeof raw === "object" ? (raw as { mirror?: unknown; background?: unknown }) : {};
    const mirrorParsed =
      "mirror" in record && record.mirror !== undefined ? VoiceDownloadMirror.safeParse(record.mirror) : null;
    if (mirrorParsed && !mirrorParsed.success) {
      return { ok: false as const };
    }
    return {
      ok: true as const,
      mirror: mirrorParsed?.success ? mirrorParsed.data : undefined,
      background: record.background === true,
    };
  };
  // Older SDKs validate model IDs with a closed enum. Keep their response shape usable.
  const supportsVocabulary = (c: Context<HostEnv>) => c.req.header("accept")?.includes(VOICE_VOCABULARY_ACCEPT);
  const supportsKokoroPair = (c: Context<HostEnv>) =>
    supportsVocabulary(c) || c.req.header("accept")?.includes(VOICE_KOKORO_ACCEPT);
  const extendedVoice = (c: Context<HostEnv>) =>
    supportsKokoroPair(c) || c.req.header("accept")?.includes(VOICE_CATALOG_ACCEPT);
  const voiceConfigFor = (c: Context<HostEnv>, config: VoiceConfig) => {
    const { terms, ...rest } = config;
    return {
      ...rest,
      ttsLocalModelId:
        !supportsKokoroPair(c) && config.ttsLocalModelId === KOKORO_EN_TTS_MODEL_ID ? null : config.ttsLocalModelId,
      ...(terms &&
      extendedVoice(c) &&
      !requireVoiceAdmin(c) &&
      (supportsVocabulary(c) || !requiresExtendedVocabulary(terms))
        ? { terms }
        : {}),
      activeModelId: !extendedVoice(c) && extendedSttModel(config.activeModelId) ? null : config.activeModelId,
    };
  };
  const voiceStatusFor = (c: Context<HostEnv>, status: LocalVoiceStatus) => ({
    ...status,
    extendedVocabulary: true,
    config: voiceConfigFor(c, status.config),
    ttsModels: supportsKokoroPair(c)
      ? status.ttsModels
      : status.ttsModels.filter((m) => m.id !== KOKORO_EN_TTS_MODEL_ID),
    models: extendedVoice(c) ? status.models : status.models.filter((m) => !extendedSttModel(m.id)),
  });
  const transcriptionFor = (c: Context<HostEnv>, result: VoiceTranscribeResult) =>
    !extendedVoice(c) && extendedSttModel(result.modelId) ? { ...result, modelId: null } : result;
  app.get(VoiceRoutes.status, (c) => {
    c.header("cache-control", "no-store");
    return c.json(voiceStatusFor(c, host.voice.getStatus()));
  });
  app.put(VoiceRoutes.config, limitBody(VOICE_CONFIG_BODY_BYTES), async (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const parsed = VoiceConfigUpdate.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", formatZodIssue(parsed.error, "Invalid voice config"));
    if (
      parsed.data.terms &&
      !supportsVocabulary(c) &&
      (requiresExtendedVocabulary(parsed.data.terms) || requiresExtendedVocabulary(host.voice.getConfig().terms ?? []))
    ) {
      return fail(c, 409, "voice_vocabulary_upgrade_required", "Update the client before editing this vocabulary");
    }
    return c.json(voiceConfigFor(c, host.voice.updateConfig(parsed.data)));
  });
  app.post(VoiceRoutes.installRuntime, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const parsed = parseVoiceDownloadBody(await c.req.json().catch(() => ({})));
    if (!parsed.ok) return fail(c, 400, "invalid", "Invalid download mirror preset");
    if (parsed.background) {
      return c.json(host.voice.startInstallSherpaRuntime(parsed.mirror), 202);
    }
    const runtimeStatus = await host.voice.installSherpaRuntime(parsed.mirror);
    return c.json(runtimeStatus);
  });
  app.post("/api/voice/models/:id/download", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const parsed = parseVoiceDownloadBody(await c.req.json().catch(() => ({})));
    if (!parsed.ok) return fail(c, 400, "invalid", "Invalid download mirror preset");
    if (parsed.background) {
      return c.json(host.voice.startDownloadModel(c.req.param("id"), parsed.mirror), 202);
    }
    const status = await host.voice.downloadModel(c.req.param("id"), parsed.mirror);
    return c.json(status);
  });
  app.delete("/api/voice/models/:id", (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const { deleted, status } = host.voice.deleteModel(c.req.param("id"));
    return c.json({ deleted, status: voiceStatusFor(c, status) });
  });
  app.post("/api/voice/tts-models/:id/download", limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const parsed = parseVoiceDownloadBody(await c.req.json().catch(() => ({})));
    if (!parsed.ok) return fail(c, 400, "invalid", "Invalid download mirror preset");
    if (parsed.background) {
      return c.json(host.voice.startDownloadTtsModel(c.req.param("id"), parsed.mirror), 202);
    }
    const status = await host.voice.downloadTtsModel(c.req.param("id"), parsed.mirror);
    return c.json(status);
  });
  app.delete("/api/voice/tts-models/:id", (c) => {
    const denied = requireVoiceAdmin(c);
    if (denied) return denied;
    const { deleted, status } = host.voice.deleteTtsModel(c.req.param("id"));
    return c.json({ deleted, status: voiceStatusFor(c, status) });
  });
  app.post(VoiceRoutes.synthesize, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "human_only", "Voice synthesis requires a human operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    const parsed = VoiceSynthesizeRequest.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return fail(c, 400, "invalid", formatZodIssue(parsed.error, "Invalid speech synthesis request"));
    }
    if (c.req.header("accept") === QWEN_PCM_TYPE) {
      const { pcm, voice } = await host.voice.streamQwenSpeech(parsed.data, c.req.raw.signal);
      return new Response(pcm, {
        headers: {
          "content-type": QWEN_PCM_TYPE,
          "cache-control": "no-store, no-transform",
          "x-accel-buffering": "no",
          "x-ramulus-tts-provider": "local_neural",
          "x-ramulus-tts-voice": voice,
        },
      });
    }
    const synthesized = await host.voice.synthesizeSpeech(
      parsed.data,
      c.req.raw.signal,
      c.req.header("accept") === RELAY_SPEECH_ACCEPT,
    );
    return new Response(new Uint8Array(synthesized.bytes), {
      status: 200,
      headers: {
        "content-type": synthesized.mime,
        "cache-control": "no-store",
        "x-ramulus-tts-provider": synthesized.provider,
        "x-ramulus-tts-voice": synthesized.voice,
      },
    });
  });
  const requireTranscription = (c: Context<HostEnv>) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent" || accessInfo?.actorKind === "companion_turn") {
      return fail(c, 403, "human_only", "Voice transcription requires a human operator");
    }
    const g = grantOf(c);
    if (g && !g.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    return null;
  };
  app.post(VoiceRoutes.preview, limitBody(260000), async (c) => {
    const denied = requireTranscription(c);
    if (denied) return denied;
    const parsed = DictationChunk.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return fail(c, 400, "invalid", "Invalid preview audio");
    const text = await host.voice.previewDictation(grantOf(c)?.id ?? "local", parsed.data, c.req.raw.signal);
    c.header("cache-control", "no-store");
    return c.json({ text });
  });
  app.post(VoiceRoutes.prepare, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireTranscription(c);
    if (denied) return denied;
    return c.json({ ok: await host.voice.prepareDictation() });
  });
  app.post(VoiceRoutes.transcribe, limitBody(35 * 1024 * 1024), async (c) => {
    const denied = requireTranscription(c);
    if (denied) return denied;
    if (isMultipart(c)) {
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!(file instanceof File)) return fail(c, 400, "bad_request", "Missing 'file' field in multipart audio upload");
      const languageRaw = form?.get("language");
      const language = typeof languageRaw === "string" && languageRaw.trim() ? languageRaw.trim() : undefined;
      const bytes = Buffer.from(await file.arrayBuffer());
      const result = await host.voice.transcribeAudio({
        bytes,
        mime: file.type || "audio/wav",
        fileName: file.name || "recording.wav",
        language,
        signal: c.req.raw.signal,
      });
      return c.json(transcriptionFor(c, result));
    }
    const body = z
      .object({
        audioBase64: z.string().min(1),
        mime: z.string().min(1).max(160).default("audio/wav"),
        fileName: z.string().max(260).optional(),
        language: z.string().max(16).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return fail(c, 400, "bad_request", formatZodIssue(body.error, "Invalid transcription request"));
    const bytes = Buffer.from(body.data.audioBase64, "base64");
    const result = await host.voice.transcribeAudio({
      bytes,
      mime: body.data.mime,
      fileName: body.data.fileName,
      language: body.data.language,
      signal: c.req.raw.signal,
    });
    return c.json(transcriptionFor(c, result));
  });
  // ── Aggregate Usage, Cost & Quota Analytics ──
  function requireUsageRead(c: Context<HostEnv>) {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent")
      return fail(c, 403, "human_only", "Usage analytics require a human operator");
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("read")) {
      return fail(c, 403, "forbidden", "Device grant does not include read permission");
    }
    c.header("cache-control", "no-store");
    return null;
  }
  app.get(UsageRoutes.quotas, async (c) => {
    const denied = requireUsageRead(c);
    if (denied) return denied;
    return c.json(await host.usage.getQuotas(c.req.raw.signal));
  });
  app.get(UsageRoutes.summary, async (c) => {
    const denied = requireUsageRead(c);
    if (denied) return denied;
    const grant = grantOf(c);
    const range = c.req.query("range") ?? "30d";
    const source = c.req.query("source") ?? "ramulus";
    const rawTz = c.req.query("tzOffset");
    const parsedTz = rawTz !== undefined ? Number(rawTz) : undefined;
    const tzOffsetMinutes = parsedTz !== undefined && Number.isFinite(parsedTz) ? Math.trunc(parsedTz) : undefined;
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const allowedWorkspaceIds = grant
      ? new Set(
          repo
            .workspaces()
            .filter((ws) => visibleWorkspace(host, grant, ws.id))
            .map((ws) => ws.id),
        )
      : null;
    return c.json(
      await host.usage.getSummary(range, {
        source,
        ...(tzOffsetMinutes !== undefined ? { tzOffsetMinutes } : {}),
        refresh,
        allowedWorkspaceIds,
        signal: c.req.raw.signal,
      }),
    );
  });
  app.get(UsageRoutes.budget, (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent") return fail(c, 403, "human_only", "Usage budget requires a human operator");
    c.header("cache-control", "no-store");
    return c.json(host.usage.getBudget());
  });
  app.put(UsageRoutes.budget, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const accessInfo = c.get("access");
    if (accessInfo?.actorKind === "agent")
      return fail(c, 403, "human_only", "Updating usage budget requires a human operator");
    const grant = grantOf(c);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include operate permission");
    }
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object") return fail(c, 400, "bad_request", "Invalid budget payload");
    return c.json(host.usage.updateBudget(raw));
  });

  // ── Data Portability: Chat Import (ChatGPT / Claude) & Encrypted Backup / Restore (operator-only) ──
  app.post(DataPortabilityRoutes.previewChats, limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.dataPortability.previewChats(await c.req.json().catch(() => null)));
  });
  app.post(DataPortabilityRoutes.importChats, limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object") return fail(c, 400, "bad_request", "Invalid chat import request");
    const result = host.dataPortability.importChats(raw as Parameters<typeof host.dataPortability.importChats>[0]);
    invalidateSnapshotCache();
    return c.json(result);
  });
  let archiveRequests = 0;
  // Admit before bodyLimit reads a chunked upload or the handler parses its base64 JSON.
  const admitArchive: MiddlewareHandler<HostEnv> = async (c, next) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    if (archiveRequests >= BACKUP_REQUEST_LIMIT)
      return fail(c, 429, "backup_busy", "Backup queue is full; retry shortly");
    archiveRequests++;
    try {
      await next();
    } finally {
      archiveRequests--;
    }
  };
  app.post(DataPortabilityRoutes.exportBackup, admitArchive, limitBody(32 * 1024), async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object") return fail(c, 400, "bad_request", "Invalid backup export request");
    c.header("cache-control", "no-store");
    return c.json(
      await host.dataPortability.exportBackup(raw as Parameters<typeof host.dataPortability.exportBackup>[0]),
    );
  });
  app.post(DataPortabilityRoutes.previewBackup, admitArchive, limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    c.header("cache-control", "no-store");
    return c.json(await host.dataPortability.previewRestore(await c.req.json().catch(() => null)));
  });
  app.post(DataPortabilityRoutes.restoreReviewed, admitArchive, limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.version !== "string" || body.version.length !== 64)
      return fail(c, 400, "invalid", "Supply the reviewed backup version");
    c.header("cache-control", "no-store");
    const result = await host.dataPortability.restoreReviewed(body, body.version);
    invalidateSnapshotCache();
    return c.json(result);
  });
  app.post(DataPortabilityRoutes.restoreBackup, admitArchive, limitBody(ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object") return fail(c, 400, "bad_request", "Invalid backup restore request");
    const result = await host.dataPortability.restoreBackup(
      raw as Parameters<typeof host.dataPortability.restoreBackup>[0],
    );
    invalidateSnapshotCache();
    return c.json(result);
  });
  app.get(DataPortabilityRoutes.backupSchedule, (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(host.dataPortability.getBackupSchedule());
  });
  app.put(DataPortabilityRoutes.backupSchedule, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    const raw = await c.req.json().catch(() => null);
    if (!raw || typeof raw !== "object") return fail(c, 400, "bad_request", "Invalid backup schedule request");
    c.header("cache-control", "no-store");
    return c.json(
      host.dataPortability.updateBackupSchedule(raw as Parameters<typeof host.dataPortability.updateBackupSchedule>[0]),
    );
  });
  app.post(DataPortabilityRoutes.runBackupSchedule, limitBody(CONTROL_BODY_BYTES), async (c) => {
    const denied = requireOperator(c);
    if (denied) return denied;
    c.header("cache-control", "no-store");
    return c.json(await host.dataPortability.runScheduledBackup());
  });

  app.all("/api/*", (c) => fail(c, 404, "not_found", "Endpoint not found"));

  // Ticket-authenticated media & document streaming (outside /api/*, zero cookies, live containment + grant revocation, HTTP Range 206).
  app.options("/media-stream/:ticket", (c) => {
    if (relay || agentSocket) return c.body(null, 404);
    return c.body(null, 204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "range, if-none-match",
      "access-control-max-age": "600",
    });
  });
  app.on(["GET", "HEAD"], "/media-stream/:ticket", async (c) => {
    if (relay || agentSocket) return c.body(null, 404);
    const ticket = c.req.param("ticket");
    const out = await mediaStream.serveRequest(
      ticket,
      c.req.method,
      c.req.header("range") ?? null,
      c.req.header("if-none-match") ?? null,
      c.req.raw.signal,
      { download: c.req.query("download") === "1" },
    );
    if (out.body === null) return c.body(null, out.status, out.headers);
    return c.body(out.body as ReadableStream, out.status, out.headers);
  });

  // ── Web/H5 assets (single-page app) ──
  const dist = config.webDist;
  const immutableAsset = "public, max-age=31536000, immutable";
  app.get("*", async (c) => {
    if (relay || agentSocket)
      return fail(
        c,
        404,
        "not_found",
        agentSocket ? "Agent socket only serves scoped Host APIs" : "Relay only serves authorized Host APIs",
      );
    if (!dist) return c.text("Ramulus Host is running. Web/H5 is not built yet: pnpm --filter @ramulus/web build", 200);
    let root: string;
    let rel: string;
    try {
      rel = normalize(decodeURIComponent(new URL(c.req.url).pathname)).replace(/^([/\\])+/, "");
    } catch {
      return fail(c, 400, "bad_request", "Invalid path format");
    }
    try {
      root = await realpath(dist);
    } catch {
      return fail(c, 404, "not_found", "Web/H5 asset not found");
    }
    let resolved = await resolveWebFile(root, rel);
    if (!resolved) {
      if (isStaticAssetPath(rel)) {
        const bytes = rel.startsWith(`assets${sep}`) && (await options.previousAsset?.(root, rel));
        if (bytes) {
          return new Response(c.req.method === "HEAD" ? null : new Uint8Array(bytes), {
            headers: {
              "cache-control": immutableAsset,
              "content-type": MIME[extname(rel)] ?? "application/octet-stream",
              "content-length": String(bytes.length),
            },
          });
        }
        c.header("cache-control", "no-store");
        return fail(c, 404, "not_found", "Web/H5 asset not found");
      }
      resolved = await resolveWebFile(root, "index.html");
    }
    if (!resolved) return fail(c, 404, "not_found", "Web/H5 asset not found");
    const immutable = resolved.file.includes(`${sep}assets${sep}`);
    const cacheControl = immutable ? immutableAsset : "no-cache";
    const etag = `W/"${resolved.size.toString(16)}-${Math.trunc(resolved.mtimeMs).toString(16)}"`;
    const contentType = MIME[extname(resolved.file)] ?? "application/octet-stream";
    const compressible = resolved.size >= GZIP_MIN_BYTES && isCompressibleContentType(contentType);
    const headers = new Headers({ "cache-control": cacheControl, etag });
    if (contentType.startsWith("text/html")) headers.set("x-robots-tag", "noindex, nofollow, nosnippet");
    if (compressible) headers.set("vary", "Accept-Encoding");
    if (etagMatches(c.req.header("if-none-match"), etag)) {
      return new Response(null, { status: 304, headers });
    }
    const acceptEnc = c.req.header("accept-encoding");
    const encoding: "br" | "gzip" | null = compressible
      ? acceptsBrotli(acceptEnc) && resolved.size <= STATIC_COMPRESSED_MAX_RAW_BYTES
        ? "br"
        : acceptsGzip(acceptEnc)
          ? "gzip"
          : null
      : null;
    headers.set("content-type", contentType);
    if (encoding) headers.set("content-encoding", encoding);
    else headers.set("content-length", String(resolved.size));
    if (c.req.method === "HEAD") return new Response(null, { headers });
    if (encoding && resolved.size <= STATIC_COMPRESSED_MAX_RAW_BYTES) {
      const compressed = await getCachedStaticCompressed(resolved.file, resolved.mtimeMs, encoding, immutable);
      headers.set("content-length", String(compressed.byteLength));
      return new Response(
        new Uint8Array(compressed.buffer as ArrayBuffer, compressed.byteOffset, compressed.byteLength),
        {
          headers,
        },
      );
    }
    const file = await open(resolved.file);
    const stream = Readable.toWeb(file.createReadStream(), {
      strategy: { highWaterMark: 64 * 1024, size: (chunk: Buffer) => chunk.byteLength },
    }) as ReadableStream<Uint8Array<ArrayBuffer>>;
    return new Response(encoding === "gzip" ? stream.pipeThrough(new CompressionStream("gzip")) : stream, { headers });
  });

  return app;
}

/** Attaches HTTP WebSocket upgrade handling for Computer, Browser, Voice, and Terminal streams. */
export function attachServerUpgrade(server: Pick<HttpServer, "on" | "off">, host: HostInstance): () => void {
  // Dictation metadata is not an authorization grant. Live microphone input,
  // interruption and playback use the authenticated Computer connection.
  const streamingVoice = new StreamingVoiceCoordinator({ voice: host.voice });
  const voiceStreamWs = createStreamingVoiceWsHandler({
    coordinator: streamingVoice,
    allowedOrigins: () => {
      const cfg = host.remoteAccess.getConfig();
      return cfg.tailscaleOrigin ? [cfg.tailscaleOrigin] : [];
    },
  });
  const upgraded = new Set<Duplex>();
  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => {
      if (!socket.destroyed) socket.destroy();
    });
    let handled = false;
    try {
      handled =
        host.serviceProxy.handleUpgrade(req, socket, head) ||
        host.terminalWs.handleUpgrade(req, socket, head) ||
        host.mediaBroker.handleUpgrade(req, socket, head) ||
        host.browser.handleUpgrade(req, socket, head) ||
        voiceStreamWs.handleUpgrade(req, socket, head);
    } catch (error) {
      host.health.record({
        subsystem: "transport",
        code: "ws_upgrade_error",
        severity: "warn",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    if (handled) {
      if (!socket.destroyed) {
        upgraded.add(socket);
        socket.once("close", () => upgraded.delete(socket));
      }
      return;
    }
    try {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    } catch {
      // ignore
    }
    socket.destroy();
  };
  server.on("upgrade", onUpgrade);
  return () => {
    server.off("upgrade", onUpgrade);
    void voiceStreamWs.close().finally(() => streamingVoice.close());
    // The HTTP server does not close upgraded sockets in closeAllConnections().
    // Retire the streams belonging to this listener so server.close() can finish.
    for (const socket of upgraded) socket.destroy();
    upgraded.clear();
  };
}
