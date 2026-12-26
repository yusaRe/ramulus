// Unified 4-channel Agent Auth Session orchestrator:
// 1. Native protocol login (Codex app-server OAuth / Device Code / API key, ACP authenticate)
// 2. Structured headless CLI device code (e.g. GitHub Copilot CLI)
// 3. Host SecretVault API Key / Custom Gateway direct save + binding
// 4. Strictly allowlisted Auth PTY (no arbitrary shell execution!) with Smart Assist URL/code/loopback detector
//    and SSRF-hardened loopback callback relay for remote/mobile OAuth completion.
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import {
  findAgentBinary,
  getAgentManifest,
  isAnonymousMagpieKey,
  isLocalMagpieEndpoint,
  prepareAgentSpawn,
  redact,
} from "@ramulus/agents";
import type {
  AccountSummary,
  AgentProtocolLoginHandle,
  AuthSessionEvent,
  AuthSessionStartRequest,
  AuthSessionState,
  AuthSessionView,
  ExecutorBinding,
  ExecutorId,
} from "@ramulus/core";
import * as pty from "node-pty";
import { accountCommandEnv, type ProfileService, profileLaunchConfig } from "../../agents/profiles.ts";
import { agentSoftwareRoot } from "../../agents/software.ts";
import type { SecretVault } from "../../security/vault.ts";
import type { Repo } from "../../storage/repo.ts";
import { stripHostInternalChildEnv } from "../../util/child-env.ts";
import { ensureSpawnHelper } from "../../util/pty-spawn.ts";
import type { Executors } from "./executors.ts";

export class AuthSessionError extends Error {
  readonly status: 400 | 404 | 409 | 503;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 503, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const SESSION_TIMEOUT_MS = 10 * 60_000;
const FINISHED_SESSION_RETENTION_MS = 10 * 60_000;
const MAX_STORED_SESSIONS = 128;
const POST_AUTH_REFRESH_TIMEOUT_MS = 12_000;
const TERMINAL_STATES = new Set<AuthSessionState>(["succeeded", "failed", "cancelled", "expired"]);
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const DEVICE_CODE_RE = /(?:^|[\s:(["'=])([A-Z0-9]{4}-[A-Z0-9]{4})(?=$|[\s.,;:)\]"'])/g;
const DEVICE_CODE_CONTEXT_RE = /\b(?:code|device|enter|paste|verify|activation|one[- ]time|login|auth|authorize)\b/i;
const DATE_LIKE_CODE_RE = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])\d{2}$/;
const UNSAFE_TERMINAL_ARG_RE = /[;&|`$<>()]/;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Validates ACP `AuthMethodTerminal` CLI arguments against shell metacharacters and control bytes. */
export function validateTerminalAuthArgs(rawArgs: readonly string[]): string[] {
  if (rawArgs.length === 0 || rawArgs.length > 32) {
    throw new AuthSessionError(400, "invalid_terminal_args", "Invalid ACP terminal sign-in arguments");
  }
  const validated: string[] = [];
  for (const arg of rawArgs) {
    if (
      typeof arg !== "string" ||
      arg.length === 0 ||
      arg.length > 256 ||
      hasControlChar(arg) ||
      UNSAFE_TERMINAL_ARG_RE.test(arg)
    ) {
      throw new AuthSessionError(400, "invalid_terminal_args", "Agent advertised unsafe terminal sign-in arguments");
    }
    validated.push(arg);
  }
  return validated;
}

function stripAnsi(text: string): string {
  return stripVTControlCharacters(text);
}

/** Joins soft-wrapped URL lines (e.g. a long OAuth URL wrapped across terminal column boundary). */
function unfoldWrappedUrls(cleanText: string): string {
  const lines = cleanText.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const prev = out.at(-1);
    const trimmedLine = line.trim();
    const looksLikeContinuation =
      trimmedLine.length > 0 &&
      !/^\s/.test(line) &&
      !/^https?:\/\//i.test(line) &&
      (/^[/?&#=%]/.test(line) || !/\s/.test(trimmedLine) || (prev !== undefined && prev.length >= 72));
    if (
      prev !== undefined &&
      /https?:\/\/[^\s]+$/.test(prev) &&
      looksLikeContinuation &&
      /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/.test(line)
    ) {
      const cont = line.match(/^([^\s<>"'`)\]]+)(.*)$/);
      if (cont) {
        out[out.length - 1] = prev + cont[1];
        if (cont[2]?.trim()) out.push(cont[2].trim());
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

function extractLoopbackPort(urlStr: string): number | null {
  try {
    const parsed = new URL(urlStr);
    const candidates = [urlStr];
    for (const key of ["redirect_uri", "callback", "return_to"]) {
      const val = parsed.searchParams.get(key);
      if (val) candidates.push(val);
    }
    for (const raw of candidates) {
      try {
        const u = new URL(raw);
        if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost") && u.port) {
          const port = Number.parseInt(u.port, 10);
          if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
        }
      } catch {
        // continue
      }
    }
  } catch {
    // ignore
  }
  return null;
}

// The generic terminal fallback delegates the choice to Claude Code itself.
const CLAUDE_LOGIN_FLAGS = new Map<string, string[]>([
  ["auth_pty", []],
  ["claudeai_oauth", ["--claudeai"]],
  ["console_oauth", ["--console"]],
  ["sso_oauth", ["--sso"]],
]);

function claudeLoginFlags(methodId: string): string[] {
  const flags = CLAUDE_LOGIN_FLAGS.get(methodId);
  if (!flags) throw new AuthSessionError(400, "unsupported", "Unsupported Claude Code sign-in method");
  return flags;
}

/**
 * Strict allowlist mapping `(executor, methodId, profileArgs)` → exact CLI argv for Auth PTY.
 * Never accepts arbitrary user shell commands, and places subcommand-scoped profile flags accurately
 * (e.g. `agy acp --login --gemini-dir <dir>`, `cline auth --config <dir>`).
 */
export function buildAllowlistedPtyArgs(
  executor: ExecutorId,
  methodId: string,
  inputs: Record<string, string>,
  profileArgs: readonly string[] = [],
): string[] {
  const safeEmail = inputs.email?.trim();
  const emailArgs =
    safeEmail && safeEmail.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(safeEmail) ? ["--email", safeEmail] : [];
  const safeHost = inputs.host?.trim();
  const hostArgs = safeHost && safeHost.length <= 253 && /^[a-z0-9.-]+$/i.test(safeHost) ? ["--host", safeHost] : [];
  const rawProvider = inputs.provider?.trim();
  const safeProvider = rawProvider && /^[a-z0-9._-]{1,64}$/i.test(rawProvider) ? rawProvider : null;

  switch (executor) {
    case "codex":
      return [...profileArgs, ...(methodId === "chatgpt_device_code" ? ["login", "--device-auth"] : ["login"])];
    case "claude":
      return [...profileArgs, "auth", "login", ...claudeLoginFlags(methodId), ...emailArgs];
    case "kilo":
      return [...profileArgs, "auth", "login"];
    case "factory-droid":
      return [...profileArgs];
    case "minimax-code":
      return [...profileArgs, "login", "--region", methodId === "minimax-code-login" ? "cn" : "global"];
    case "opencode":
      return [...profileArgs, "auth", "login", ...(safeProvider ? [safeProvider] : [])];
    case "gemini":
      return [...profileArgs];
    case "pi": {
      const targetProvider = safeProvider ?? "anthropic";
      if (rawProvider && !safeProvider) {
        throw new AuthSessionError(400, "invalid_provider", "Invalid Pi provider name");
      }
      return [
        ...profileArgs,
        "auth",
        "login",
        targetProvider,
        ...(methodId === "pi_device_code" ? ["--no-browser"] : []),
      ];
    }
    case "copilot": {
      const base =
        methodId === "copilot_device_code"
          ? ["login", "--device-code"]
          : methodId === "copilot_web"
            ? ["login", "--web-flow"]
            : ["login"];
      return [...profileArgs, ...base, ...hostArgs];
    }
    case "cline":
      // `cline auth` accepts `--config <dir>` as an option of `auth` rather than before `auth`.
      return ["auth", ...(safeProvider ? [safeProvider] : []), ...profileArgs];
    case "grok": {
      const flag = methodId === "grok_device_code" ? "--device-auth" : "--oauth";
      return [...profileArgs, "login", flag];
    }
    case "qoder":
      return [...profileArgs, "login"];
    case "goose":
      return [...profileArgs, "configure"];
    case "omp":
      return [...profileArgs, "login"];
    case "deepseek-harness":
      return [...profileArgs];
    case "devin":
      return [
        ...profileArgs,
        "auth",
        "login",
        ...(methodId === "devin_manual_token" ? ["--force-manual-token-flow"] : []),
      ];
    case "agy":
      // `--gemini-dir` and `--app-data-dir` are flags of `agy acp`, not root `agy` flags.
      return ["acp", "--login", ...profileArgs];
    case "kiro":
      return [...profileArgs, "login", ...(methodId === "kiro_device_code" ? ["--use-device-flow"] : [])];
    case "kimi": {
      const region = inputs.region?.trim();
      const regionArgs = region === "mainland-cn" || region === "global" ? ["--region", region] : [];
      return [...profileArgs, "login", ...regionArgs];
    }
    case "codebuddy":
      return [...profileArgs];
    case "hermes":
      return [...profileArgs, "setup", ...(methodId === "hermes_portal" ? ["--portal"] : [])];
    default:
      throw new AuthSessionError(400, "unsupported", `${executor} does not support terminal sign-in`);
  }
}

interface LiveSession {
  id: string;
  lockKey: string;
  executor: ExecutorId;
  methodId: string;
  channel: AuthSessionView["channel"];
  profileId: string | null;
  state: AuthSessionState;
  browserUrl: string | null;
  deviceCode: AuthSessionView["deviceCode"];
  detectedUrl: string | null;
  detectedCode: string | null;
  requiresLoopbackRelay: boolean;
  expectedCallbackPort: number | null;
  account: AccountSummary | null;
  modelCount: number | null;
  requiresLogin?: boolean;
  warning: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  pty: pty.IPty | null;
  protocolHandle: AgentProtocolLoginHandle | null;
  buffer: string;
  cleanBuffer: string;
  completing: boolean;
  unwatch?: (() => void) | undefined;
  initialBinding: ExecutorBinding | undefined;
  listeners: Set<(ev: AuthSessionEvent) => void>;
  timer: ReturnType<typeof setTimeout>;
  evictTimer: ReturnType<typeof setTimeout> | null;
}

export class AgentAuthService {
  readonly #repo: Repo;
  readonly #executors: Executors;
  readonly #vault: SecretVault;
  readonly #profiles: ProfileService;
  readonly #dataDir: string;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #resolveCustomLogin:
    | ((executor: ExecutorId) => { command: string; loginArgs: string[]; name: string } | null)
    | null;
  readonly #onAuthCompleted: ((executor: ExecutorId) => void) | null;
  readonly #sessions = new Map<string, LiveSession>();
  readonly #activeByKey = new Map<string, string>();
  #closed = false;

  constructor(options: {
    repo: Repo;
    executors: Executors;
    vault: SecretVault;
    profiles: ProfileService;
    dataDir: string;
    env: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
    resolveCustomLogin?: (executor: ExecutorId) => { command: string; loginArgs: string[]; name: string } | null;
    onAuthCompleted?: (executor: ExecutorId) => void;
  }) {
    this.#repo = options.repo;
    this.#executors = options.executors;
    this.#vault = options.vault;
    this.#profiles = options.profiles;
    this.#dataDir = options.dataDir;
    const { env } = options;
    this.#getBaseEnv = typeof env === "function" ? env : () => env;
    this.#resolveCustomLogin = options.resolveCustomLogin ?? null;
    this.#onAuthCompleted = options.onAuthCompleted ?? null;
  }

  private baseEnv(executor: ExecutorId): NodeJS.ProcessEnv {
    return accountCommandEnv(this.#repo, executor, stripHostInternalChildEnv(this.#getBaseEnv()));
  }

  private viewOf(s: LiveSession): AuthSessionView {
    return {
      id: s.id,
      executor: s.executor,
      profileId: s.profileId,
      methodId: s.methodId,
      channel: s.channel,
      state: s.state,
      browserUrl: s.browserUrl,
      deviceCode: s.deviceCode,
      detectedAssist:
        s.detectedUrl || s.detectedCode || s.requiresLoopbackRelay
          ? {
              url: s.detectedUrl,
              code: s.detectedCode,
              expectsLoopbackCallback: s.requiresLoopbackRelay,
            }
          : null,
      account: s.account,
      modelCount: s.modelCount,
      ...(s.requiresLogin ? { requiresLogin: true } : {}),
      warning: s.warning,
      error: s.error,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
    };
  }

  private emit(s: LiveSession, ev: AuthSessionEvent): void {
    s.updatedAt = Date.now();
    for (const listener of s.listeners) {
      try {
        listener(ev);
      } catch {
        // ignore listener failure
      }
    }
  }

  private emitState(s: LiveSession): void {
    this.emit(s, { type: "auth.state", session: this.viewOf(s) });
  }

  private scheduleEviction(s: LiveSession): void {
    if (s.evictTimer) clearTimeout(s.evictTimer);
    s.evictTimer = setTimeout(() => {
      s.evictTimer = null;
      if (this.#sessions.get(s.id) === s && TERMINAL_STATES.has(s.state) && s.listeners.size === 0) {
        this.#sessions.delete(s.id);
      }
    }, FINISHED_SESSION_RETENTION_MS);
    s.evictTimer.unref?.();
  }

  private pruneExpiredSessions(now = Date.now()): void {
    for (const [id, s] of this.#sessions) {
      if (!TERMINAL_STATES.has(s.state) || s.listeners.size > 0) continue;
      if (now - s.updatedAt >= FINISHED_SESSION_RETENTION_MS) {
        if (s.evictTimer) clearTimeout(s.evictTimer);
        s.evictTimer = null;
        this.#sessions.delete(id);
      }
    }
    if (this.#sessions.size > MAX_STORED_SESSIONS) {
      for (const [id, s] of this.#sessions) {
        if (this.#sessions.size <= MAX_STORED_SESSIONS) break;
        if (!TERMINAL_STATES.has(s.state) || s.listeners.size > 0) continue;
        if (s.evictTimer) clearTimeout(s.evictTimer);
        s.evictTimer = null;
        this.#sessions.delete(id);
      }
    }
  }

  private transition(s: LiveSession, state: AuthSessionState, error: string | null = null): void {
    if (TERMINAL_STATES.has(s.state)) return;
    s.state = state;
    s.error = error;
    if (TERMINAL_STATES.has(state)) {
      clearTimeout(s.timer);
      s.unwatch?.();
      s.unwatch = undefined;
      // Keep the result available for reconnects without replaying sign-in material.
      s.browserUrl = null;
      s.deviceCode = null;
      s.detectedUrl = null;
      s.detectedCode = null;
      s.requiresLoopbackRelay = false;
      s.expectedCallbackPort = null;
      s.buffer = "";
      s.cleanBuffer = "";
      s.protocolHandle = null;
      if (this.#activeByKey.get(s.lockKey) === s.id) {
        this.#activeByKey.delete(s.lockKey);
      }
      this.scheduleEviction(s);
    }
    this.emitState(s);
  }

  private restoreNativeDefault(binding: ExecutorBinding) {
    this.#repo.write(() => {
      if (Object.keys(binding.envOverrides).length || binding.customBinary) {
        this.#repo.saveExecutorBinding({ ...binding, target: { kind: "native_default" }, updatedAt: Date.now() });
      } else {
        this.#repo.deleteExecutorBinding(binding.id);
      }
    });
  }

  /** Deactivate the selected gateway without signing out an unrelated CLI account or deleting its Vault entry. */
  disconnectMagpie(executor: ExecutorId, provider?: string | null, accountId?: string | null): boolean {
    if (!["kilo", "factory-droid", "minimax-code"].includes(executor) || this.#resolveCustomLogin?.(executor))
      return false;
    const binding = this.#repo.executorBindings(executor).find((b) => b.scope.kind === "executor_default");
    const cred =
      binding?.target.kind === "host_credential" ? this.#repo.vaultCredential(binding.target.credentialId) : null;
    if (binding && cred?.kind === "custom_gateway" && cred.provider === "magpie") {
      if (
        (accountId && accountId !== cred.id && accountId !== `${executor}:magpie`) ||
        (provider && provider !== "magpie")
      ) {
        throw new AuthSessionError(409, "binding_changed", "Refresh the Agent account before disconnecting");
      }
      this.restoreNativeDefault(binding);
      return true;
    }
    if (provider === "magpie" || accountId === `${executor}:magpie` || accountId?.startsWith("cred-")) {
      throw new AuthSessionError(409, "binding_changed", "Magpie is no longer the active account");
    }
    return false;
  }

  /**
   * Transitions through `verifying`, reconciles conflicting default Vault bindings on native login,
   * then checks readiness. A profile must confirm its own login before SSE reports success.
   */
  private async completeSession(s: LiveSession): Promise<void> {
    if (s.completing || TERMINAL_STATES.has(s.state)) return;
    s.completing = true;
    s.state = "verifying";
    this.emitState(s);

    // If the user just completed a native sign-in (OAuth / device code / PTY), clear any conflicting
    // executor_default `host_credential` binding while preserving proxy envOverrides and customBinary.
    if (!s.profileId && s.channel !== "api_key") {
      const existingDefault = this.#repo.executorBindings(s.executor).find((b) => b.scope.kind === "executor_default");
      if (!isDeepStrictEqual(existingDefault, s.initialBinding)) {
        this.transition(
          s,
          "failed",
          "Executor binding changed during sign-in. Check the native account and current binding.",
        );
        return;
      }
      const keepDroidModels =
        s.executor === "factory-droid" &&
        existingDefault?.target.kind === "host_credential" &&
        this.#repo.vaultCredential(existingDefault.target.credentialId)?.provider === "magpie";
      if (existingDefault?.target.kind === "host_credential" && !keepDroidModels) {
        this.restoreNativeDefault(existingDefault);
      }
    }

    const withBoundedWait = async <T>(task: Promise<T>) => {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      try {
        return await Promise.race([
          task,
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, POST_AUTH_REFRESH_TIMEOUT_MS);
            timeout.unref?.();
          }),
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    };

    if (s.profileId) {
      // A zero exit or protocol acknowledgement does not establish which account the CLI used.
      const result = await withBoundedWait(this.#profiles.probeAfterSignIn(s.profileId)).catch(() => null);
      if (TERMINAL_STATES.has(s.state)) return;
      if (!result || result.state === "unknown") {
        this.transition(s, "failed", "Could not verify the isolated profile after sign-in.");
        return;
      }
      if (
        result.state === "unauthenticated" ||
        result.account?.status === "expired" ||
        result.account?.status === "invalid" ||
        (result.state === "partial" && !result.account)
      ) {
        s.requiresLogin = true;
        this.transition(s, "failed", "No valid sign-in was found in the isolated profile.");
        return;
      }
      s.account = result.account;
    } else {
      // A native login may succeed on a runtime without account introspection.
      const refreshed = await withBoundedWait(
        this.#executors
          .refreshOne(s.executor, { invalidate: true })
          .then(() => {
            const updated = this.#executors.info(s.executor);
            s.account = updated?.auth?.accounts.find((a) => a.isActive) ?? updated?.auth?.accounts[0] ?? null;
            s.modelCount = updated?.readiness.models.length ?? null;
            if (s.executor === "factory-droid" && updated?.readiness.status === "needs-login") {
              s.requiresLogin = true;
            }
            return updated;
          })
          .catch(() => {}),
      );
      if (s.executor === "agy" && s.channel !== "api_key" && refreshed?.readiness.status === "needs-login") {
        this.transition(s, "failed", null);
        return;
      }
    }

    try {
      this.#onAuthCompleted?.(s.executor);
    } catch {
      // ignore runtime invalidation hook errors
    }

    if (!TERMINAL_STATES.has(s.state)) {
      this.transition(s, "succeeded");
    }
  }

  pending(executor: ExecutorId, profileId?: string) {
    this.pruneExpiredSessions();
    const id = this.#activeByKey.get(`${executor}:${profileId ?? "native"}`);
    const s = id ? this.#sessions.get(id) : undefined;
    if (!s || s.executor !== executor || s.profileId !== (profileId ?? null) || TERMINAL_STATES.has(s.state))
      return null;
    return {
      id: s.id,
      executor: s.executor,
      methodId: s.methodId,
      channel: s.channel,
      state: s.state,
      updatedAt: s.updatedAt,
    };
  }

  get(sessionId: string): AuthSessionView | null {
    this.pruneExpiredSessions();
    const s = this.#sessions.get(sessionId);
    return s ? this.viewOf(s) : null;
  }

  subscribe(
    sessionId: string,
    listener: (ev: AuthSessionEvent) => void,
  ): { initial: AuthSessionView; buffer: string; unsubscribe: () => void } | null {
    const s = this.#sessions.get(sessionId);
    if (!s) return null;
    s.listeners.add(listener);
    return {
      initial: this.viewOf(s),
      buffer: s.buffer,
      unsubscribe: () => {
        s.listeners.delete(listener);
        if (s.listeners.size === 0 && TERMINAL_STATES.has(s.state)) {
          this.scheduleEviction(s);
        }
      },
    };
  }

  async start(
    req: AuthSessionStartRequest,
    watchAuthority?: (onLoss: () => void) => () => void,
  ): Promise<AuthSessionView> {
    if (this.#closed) throw new AuthSessionError(503, "host_closing", "Host is shutting down");
    // Reject unrelated protocol IDs and API-key aliases before generic channel inference.
    if (req.executor === "claude" && req.methodId !== "api_key") claudeLoginFlags(req.methodId);
    this.pruneExpiredSessions();
    const inputs = req.inputs ?? {};
    const profileId = req.profileId ?? null;
    const lockKey = `${req.executor}:${profileId ?? "native"}`;
    const existingId = this.#activeByKey.get(lockKey);
    if (existingId) {
      const existing = this.#sessions.get(existingId);
      if (existing && !["succeeded", "failed", "cancelled", "expired"].includes(existing.state)) {
        throw new AuthSessionError(409, "auth_session_busy", "An auth session is already in progress for this Agent");
      }
      this.#activeByKey.delete(lockKey);
    }

    const info = this.#executors.info(req.executor);
    const method = info?.auth?.methods.find((m) => m.id === req.methodId);
    if (req.methodId === "magpie_gateway" && (method?.channel !== "api_key" || method.provider !== "magpie")) {
      throw new AuthSessionError(400, "invalid_credentials", "This Agent does not offer a Magpie gateway binding");
    }
    const channel: AuthSessionView["channel"] =
      method?.channel ??
      (req.methodId.includes("api_key")
        ? "api_key"
        : req.methodId === "chatgpt_oauth"
          ? "protocol_oauth"
          : req.methodId === "chatgpt_device_code"
            ? "protocol_device_code"
            : req.methodId === "copilot_device_code" ||
                req.methodId === "pi_device_code" ||
                req.methodId === "grok_device_code"
              ? "cli_device_code"
              : "auth_pty");

    let profileEnv: Record<string, string> = {};
    let profileArgs: string[] = [];
    if (profileId) {
      const profile = this.#profiles.get(profileId);
      if (!profile || profile.executor !== req.executor) {
        throw new AuthSessionError(404, "not_found", "Isolated account profile not found");
      }
      const cfg = profileLaunchConfig(profile, this.#vault);
      profileEnv = cfg.env;
      profileArgs = cfg.extraArgs;
    }

    const sessionId = `auth_${randomUUID().slice(0, 12)}`;
    const now = Date.now();
    const session: LiveSession = {
      id: sessionId,
      lockKey,
      executor: req.executor,
      methodId: req.methodId,
      channel,
      profileId,
      state: "starting",
      browserUrl: null,
      deviceCode: null,
      detectedUrl: null,
      detectedCode: null,
      requiresLoopbackRelay: false,
      expectedCallbackPort: null,
      account: null,
      modelCount: null,
      warning: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      pty: null,
      protocolHandle: null,
      buffer: "",
      cleanBuffer: "",
      completing: false,
      initialBinding: profileId
        ? undefined
        : this.#repo.executorBindings(req.executor).find((b) => b.scope.kind === "executor_default"),
      listeners: new Set(),
      timer: setTimeout(() => {
        void this.terminateSession(session, "expired", "Auth session timed out (10 minutes)");
      }, SESSION_TIMEOUT_MS),
      evictTimer: null,
    };
    session.timer.unref?.();

    this.#sessions.set(sessionId, session);
    this.#activeByKey.set(lockKey, sessionId);

    try {
      if (watchAuthority) {
        session.unwatch = watchAuthority(() => {
          void this.terminateSession(session, "cancelled", null);
        });
        if (TERMINAL_STATES.has(session.state)) {
          session.unwatch();
          session.unwatch = undefined;
          return this.viewOf(session);
        }
      }
      if (channel === "api_key") {
        await this.runApiKeyFlow(session, req, inputs, method?.provider ?? null);
      } else if (channel === "protocol_oauth" || channel === "protocol_device_code" || channel === "acp_authenticate") {
        await this.runProtocolFlow(session, req, inputs, profileEnv, profileArgs, method?.terminalArgs);
      } else {
        await this.runPtyFlow(session, req, inputs, profileEnv, profileArgs, method?.terminalArgs);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.transition(session, "failed", redact(msg));
      if (error instanceof AuthSessionError) throw error;
      throw new AuthSessionError(400, "auth_failed", redact(msg));
    }

    return this.viewOf(session);
  }

  private async runApiKeyFlow(
    session: LiveSession,
    req: AuthSessionStartRequest,
    inputs: Record<string, string>,
    methodProvider: string | null,
  ): Promise<void> {
    const apiKey = inputs.apiKey?.trim() ?? "";
    const baseUrl = inputs.baseUrl?.trim() || null;
    const provider =
      req.provider?.trim() ||
      inputs.provider?.trim() ||
      methodProvider?.trim() ||
      (req.executor === "claude"
        ? "anthropic"
        : req.executor === "codex"
          ? "openai"
          : req.executor === "gemini" || req.executor === "agy"
            ? "google"
            : req.executor === "deepseek-harness"
              ? "deepseek"
              : req.executor === "copilot"
                ? "github"
                : req.executor === "grok"
                  ? "xai"
                  : req.executor === "hermes"
                    ? req.methodId === "hermes_portal"
                      ? "nous"
                      : "openrouter"
                    : req.executor);

    const nativeAgent = !this.#resolveCustomLogin?.(req.executor);
    const localGateway =
      nativeAgent && provider === "magpie" && ["factory-droid", "minimax-code", "kilo"].includes(req.executor);
    const factoryApiKey = inputs.factoryApiKey?.trim();
    if (
      (req.methodId === "magpie_gateway" && !localGateway) ||
      (factoryApiKey && !(req.executor === "factory-droid" && req.methodId === "magpie_gateway")) ||
      (nativeAgent &&
        !localGateway &&
        (req.executor === "minimax-code" ||
          (req.executor === "factory-droid" && (provider !== "factory" || baseUrl || !apiKey))))
    ) {
      throw new AuthSessionError(400, "invalid_credentials", "Unsupported provider or credential for this Agent");
    }
    if (localGateway) {
      if (!baseUrl || !isLocalMagpieEndpoint(baseUrl))
        throw new AuthSessionError(400, "invalid_credentials", "A local Magpie base URL is required");
      if (req.executor !== "kilo" && !isAnonymousMagpieKey(apiKey)) {
        throw new AuthSessionError(
          400,
          "invalid_credentials",
          "Use a keyless local Magpie gateway or native sign-in with this Agent",
        );
      }
    }
    if (!apiKey && !baseUrl) {
      throw new AuthSessionError(400, "missing_credentials", "Provide an API key or custom gateway URL");
    }

    const adapter = this.#executors.adapter(req.executor);
    let persistedNatively = false;
    if (req.executor === "codex" && !baseUrl && apiKey && adapter?.auth?.startProtocolLogin) {
      const profile = session.profileId ? this.#profiles.get(session.profileId) : null;
      if (session.profileId && (!profile || profile.executor !== req.executor))
        throw new AuthSessionError(404, "not_found", "Isolated account profile not found");
      const pCfg = profile ? profileLaunchConfig(profile, this.#vault) : { env: {}, extraArgs: [] };
      const handle = await adapter.auth.startProtocolLogin({
        methodId: "api_key",
        inputs: { apiKey },
        env: { ...this.baseEnv(req.executor), ...pCfg.env },
        extraArgs: pCfg.extraArgs,
      });
      if (TERMINAL_STATES.has(session.state)) {
        void handle.completed.catch(() => {});
        await handle.cancel().catch(() => {});
        return;
      }
      session.protocolHandle = handle;
      const done = await handle.completed;
      session.protocolHandle = null;
      if (TERMINAL_STATES.has(session.state)) return;
      if (!done.success) throw new AuthSessionError(400, "auth_failed", done.error ?? "Codex API key sign-in failed");
      persistedNatively = true;
    }

    if (session.profileId && !persistedNatively) {
      throw new AuthSessionError(
        400,
        "profile_api_key_unsupported",
        "Isolated profiles store native sign-in sessions; bind Vault API keys at executor, project, or workspace scope instead",
      );
    }

    if (req.saveToVault === false && !persistedNatively) {
      throw new AuthSessionError(
        400,
        "vault_required",
        "Saving to the Host secret vault is required so Ramulus can securely inject this API key at launch",
      );
    }

    if (req.saveToVault !== false) {
      const label =
        req.vaultLabel?.trim() ||
        inputs.label?.trim() ||
        `${getAgentManifest(req.executor)?.name ?? req.executor} (${provider})`;
      // A repeated gateway connection must preserve the native profile (especially MiniMax history).
      // Prefer the active binding, then an identical saved account, including after disconnect.
      const existingDefault = this.#repo
        .executorBindings(req.executor)
        .find((b) => b.scope.kind === "executor_default");
      if (!session.profileId && !isDeepStrictEqual(existingDefault, session.initialBinding))
        throw new AuthSessionError(409, "binding_changed", "Executor binding changed during sign-in");
      const currentId = existingDefault?.target.kind === "host_credential" ? existingDefault.target.credentialId : null;
      const secrets = {
        apiKey: !apiKey || (localGateway && isAnonymousMagpieKey(apiKey)) ? "local-no-key" : apiKey,
        ...(factoryApiKey ? { factoryApiKey } : {}),
      };
      const reusable = localGateway
        ? this.#repo
            .vaultCredentials()
            .sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId))
            .find((c) => {
              if (
                c.kind !== "custom_gateway" ||
                c.provider !== provider ||
                c.baseUrl !== baseUrl ||
                c.label !== label ||
                c.headerNames.length
              )
                return false;
              const stored = this.#vault.readSecrets(c.id)?.secrets;
              if (!stored) return false;
              if (isAnonymousMagpieKey(stored.apiKey)) stored.apiKey = "local-no-key";
              return isDeepStrictEqual(stored, secrets);
            })
        : undefined;
      const cred =
        reusable ??
        this.#vault.create({
          label,
          kind: baseUrl ? "custom_gateway" : "api_key",
          provider,
          // The Factory account key is only consumed by Droid. Never present it to the model gateway.
          secrets,
          baseUrl,
        });

      if (req.verify) {
        session.state = "verifying";
        this.emitState(session);
        const vr = await this.#vault.verify(cred.id);
        if (
          TERMINAL_STATES.has(session.state) ||
          (!session.profileId &&
            !isDeepStrictEqual(
              existingDefault,
              this.#repo.executorBindings(req.executor).find((b) => b.scope.kind === "executor_default"),
            ))
        ) {
          if (!reusable && !this.#vault.get(cred.id)?.usedBy.length) this.#vault.remove(cred.id);
          if (TERMINAL_STATES.has(session.state)) return;
          throw new AuthSessionError(409, "binding_changed", "Executor binding changed during verification");
        }
        if (vr.status === "invalid" || (localGateway && vr.status !== "ok")) {
          if (!reusable) this.#vault.remove(cred.id, { force: true });
          throw new AuthSessionError(
            400,
            "invalid_credentials",
            vr.message || "API key or gateway credentials were rejected by the provider",
          );
        }
        if (vr.status === "unverified") {
          session.warning = vr.message;
        } else if (vr.models.length > 0) {
          session.modelCount = vr.models.length;
        }
      }

      if (!session.profileId && cred.id !== currentId) {
        this.#repo.write(() =>
          this.#repo.saveExecutorBinding({
            id: existingDefault?.id ?? `bind_${randomUUID().slice(0, 10)}`,
            executor: req.executor,
            scope: { kind: "executor_default" },
            target: { kind: "host_credential", credentialId: cred.id },
            envOverrides: existingDefault?.envOverrides ?? {},
            customBinary: existingDefault?.customBinary ?? null,
            updatedAt: Date.now(),
          }),
        );
      }
    }

    await this.completeSession(session);
  }

  private async runProtocolFlow(
    session: LiveSession,
    req: AuthSessionStartRequest,
    inputs: Record<string, string>,
    profileEnv: Record<string, string>,
    profileArgs: string[],
    terminalArgs?: readonly string[],
  ): Promise<void> {
    const adapter = this.#executors.adapter(req.executor);
    if (!adapter?.auth?.startProtocolLogin) {
      await this.runPtyFlow(session, req, inputs, profileEnv, profileArgs, terminalArgs);
      return;
    }
    const handle = await adapter.auth.startProtocolLogin({
      methodId: req.methodId,
      inputs,
      env: { ...this.baseEnv(req.executor), ...profileEnv },
      extraArgs: profileArgs,
    });
    if (TERMINAL_STATES.has(session.state)) {
      void handle.completed.catch(() => {});
      await handle.cancel().catch(() => {});
      return;
    }
    session.protocolHandle = handle;

    if (handle.deviceCode) {
      session.deviceCode = handle.deviceCode;
      session.detectedUrl = handle.deviceCode.verificationUrl;
      session.detectedCode = handle.deviceCode.userCode;
      session.state = "awaiting_device_code";
      this.emitState(session);
    } else if (handle.browserUrl) {
      session.browserUrl = handle.browserUrl;
      session.detectedUrl = handle.browserUrl;
      const port = extractLoopbackPort(handle.browserUrl);
      if (port) {
        session.expectedCallbackPort = port;
        session.requiresLoopbackRelay = true;
      }
      session.state = "awaiting_browser";
      this.emitState(session);
    } else {
      session.state = "awaiting_browser";
      this.emitState(session);
    }

    void handle.completed
      .then((res) => {
        if (res.success) {
          void this.completeSession(session).catch((err) => {
            this.transition(session, "failed", redact(err instanceof Error ? err.message : String(err)));
          });
        } else {
          this.transition(session, "failed", redact(res.error ?? "Sign-in did not complete"));
        }
      })
      .catch((err) => {
        this.transition(session, "failed", redact(err instanceof Error ? err.message : String(err)));
      });
  }

  private async runPtyFlow(
    session: LiveSession,
    req: AuthSessionStartRequest,
    inputs: Record<string, string>,
    profileEnv: Record<string, string>,
    profileArgs: string[],
    terminalArgs?: readonly string[],
  ): Promise<void> {
    const customLogin = this.#resolveCustomLogin?.(req.executor) ?? null;
    const manifest = customLogin ? undefined : getAgentManifest(req.executor);
    const command = manifest?.command ?? customLogin?.command ?? null;
    const displayName = manifest?.name ?? customLogin?.name ?? req.executor;
    if (!command) {
      throw new AuthSessionError(400, "unsupported", `${req.executor} does not support terminal sign-in`);
    }

    const validatedTerminalArgs =
      terminalArgs && terminalArgs.length > 0 ? validateTerminalAuthArgs(terminalArgs) : null;
    let args: string[];
    if (profileArgs.length && req.executor === "agy") {
      // Profile switches belong to the acp subcommand even if ACP advertises terminal args.
      args = buildAllowlistedPtyArgs(req.executor, req.methodId, inputs, profileArgs);
    } else if (validatedTerminalArgs) {
      args = [...profileArgs, ...validatedTerminalArgs];
    } else if (customLogin) {
      if (!customLogin.loginArgs.length)
        throw new AuthSessionError(400, "unsupported", `${req.executor} does not support terminal sign-in`);
      args = [...profileArgs, ...customLogin.loginArgs];
    } else {
      args = buildAllowlistedPtyArgs(req.executor, req.methodId, inputs, profileArgs);
    }

    const baseEnv = this.baseEnv(req.executor);
    const found = await findAgentBinary(req.executor, command, baseEnv, agentSoftwareRoot(this.#dataDir));
    if (TERMINAL_STATES.has(session.state)) return;
    if (!found) {
      throw new AuthSessionError(400, "not_installed", `${displayName} executable not found; install it first`);
    }
    const launch = prepareAgentSpawn(found.path, args, { ...baseEnv, ...profileEnv });
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(launch.env)) {
      if (typeof v === "string") env[k] = v;
    }
    env.TERM = "xterm-256color";
    if (req.clientContext?.remoteHost) {
      env.BROWSER = "true";
      env.NO_OPEN_BROWSER = "1";
    }

    ensureSpawnHelper();
    // node-pty accepts a verbatim Windows command line only through its string overload.
    const proc = pty.spawn(launch.binary, launch.windowsVerbatimArguments ? launch.args.join(" ") : [...launch.args], {
      name: "xterm-256color",
      cols: 110,
      rows: 34,
      cwd: homedir(),
      env,
    });
    session.pty = proc;
    session.state = session.channel === "cli_device_code" ? "awaiting_device_code" : "awaiting_terminal";
    this.emitState(session);

    proc.onData((chunk) => {
      if (TERMINAL_STATES.has(session.state)) return;
      const safeChunk = redact(chunk);
      session.buffer = (session.buffer + safeChunk).slice(-64 * 1024);
      this.emit(session, { type: "auth.pty.data", data: safeChunk });
      this.scanSmartAssist(session, stripAnsi(safeChunk));
    });

    proc.onExit(({ exitCode }) => {
      session.pty = null;
      this.emit(session, { type: "auth.pty.exit", exitCode });
      if (session.state === "cancelled" || session.state === "expired") return;
      if (exitCode === 0) {
        void this.completeSession(session).catch((err) => {
          this.transition(session, "failed", redact(err instanceof Error ? err.message : String(err)));
        });
      } else {
        this.transition(session, "failed", `Sign-in command exited (exit code ${exitCode})`);
      }
    });
  }

  private scanSmartAssist(session: LiveSession, cleanChunk: string): void {
    session.cleanBuffer = (session.cleanBuffer + cleanChunk).slice(-16 * 1024);
    const unfolded = unfoldWrappedUrls(session.cleanBuffer);
    let changed = false;

    const urls = unfolded.match(URL_RE);
    if (urls) {
      for (const rawUrl of urls) {
        const cleaned = rawUrl.replace(/[.,;:'")\]}]+$/, "");
        if (!/^https?:\/\//i.test(cleaned)) continue;
        const port = extractLoopbackPort(cleaned);
        if (port && !session.expectedCallbackPort) {
          session.expectedCallbackPort = port;
          session.requiresLoopbackRelay = true;
          changed = true;
        }
        if (
          cleaned !== session.detectedUrl &&
          !cleaned.startsWith("http://127.0.0.1") &&
          !cleaned.startsWith("http://localhost")
        ) {
          session.detectedUrl = cleaned;
          if (!session.browserUrl || cleaned.length > session.browserUrl.length) {
            session.browserUrl = cleaned;
          }
          changed = true;
        }
      }
    }

    const allowCode = session.channel === "cli_device_code" || DEVICE_CODE_CONTEXT_RE.test(unfolded);
    if (allowCode) {
      for (const match of unfolded.matchAll(DEVICE_CODE_RE)) {
        const candidate = match[1];
        if (!candidate || DATE_LIKE_CODE_RE.test(candidate)) continue;
        // Skip hyphenated segments that are part of a longer UUID or multi-hyphen token
        const afterIdx = match.index + match[0].length;
        if (unfolded[afterIdx] === "-") continue;
        if (session.detectedCode !== candidate) {
          session.detectedCode = candidate;
          changed = true;
        }
      }
    }

    if (session.detectedCode) {
      const verificationUrl =
        session.detectedUrl ??
        session.browserUrl ??
        (session.executor === "copilot" ? "https://github.com/login/device" : null);
      if (
        verificationUrl &&
        (!session.deviceCode ||
          session.deviceCode.userCode !== session.detectedCode ||
          session.deviceCode.verificationUrl !== verificationUrl)
      ) {
        session.deviceCode = { verificationUrl, userCode: session.detectedCode, expiresAt: null };
        changed = true;
      }
    }

    if (changed) this.emitState(session);
  }

  writeInput(sessionId: string, data: string): void {
    const s = this.#sessions.get(sessionId);
    if (!s || !s.pty) throw new AuthSessionError(404, "not_found", "Auth terminal session has ended");
    s.pty.write(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const s = this.#sessions.get(sessionId);
    if (!s || !s.pty) throw new AuthSessionError(404, "not_found", "Auth terminal session has ended");
    s.pty.resize(cols, rows);
  }

  /**
   * SSRF-hardened loopback callback relay: strictly allows `http://127.0.0.1:<port>/...` or
   * `http://localhost:<port>/...` matching the captured callback port (1024-65535), with `redirect: "manual"`.
   */
  async relayCallback(sessionId: string, callbackUrl: string): Promise<{ status: number; ok: boolean }> {
    const s = this.#sessions.get(sessionId);
    if (!s || ["succeeded", "failed", "cancelled", "expired"].includes(s.state)) {
      throw new AuthSessionError(404, "not_found", "Auth session not found or has ended");
    }

    let parsed: URL;
    try {
      parsed = new URL(callbackUrl);
    } catch {
      throw new AuthSessionError(400, "invalid_callback_url", "Invalid callback URL format");
    }

    if (parsed.protocol !== "http:") {
      throw new AuthSessionError(
        400,
        "invalid_callback_url",
        "Only local http loopback callback URLs may be forwarded",
      );
    }
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new AuthSessionError(
        400,
        "invalid_callback_url",
        "Security restriction: only localhost / 127.0.0.1 callbacks are allowed",
      );
    }
    if (parsed.username || parsed.password) {
      throw new AuthSessionError(400, "invalid_callback_url", "Callback URL must not contain credentials");
    }
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new AuthSessionError(400, "invalid_callback_url", "Callback URL must specify a valid unprivileged port");
    }
    if (s.expectedCallbackPort === null || port !== s.expectedCallbackPort) {
      throw new AuthSessionError(
        400,
        "invalid_callback_url",
        "Callback must match the port advertised by the active sign-in",
      );
    }

    const safeTarget = new URL(`http://127.0.0.1:${port}`);
    safeTarget.pathname = parsed.pathname;
    safeTarget.search = parsed.search;
    try {
      const response = await fetch(safeTarget, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel().catch(() => undefined);
      return { status: response.status, ok: response.status >= 200 && response.status < 400 };
    } catch (error) {
      throw new AuthSessionError(
        400,
        "callback_relay_failed",
        `Unable to connect to local auth callback port ${port}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async cancel(sessionId: string): Promise<AuthSessionView> {
    const s = this.#sessions.get(sessionId);
    if (!s) throw new AuthSessionError(404, "not_found", "Auth session not found");
    await this.terminateSession(s, "cancelled", null);
    return this.viewOf(s);
  }

  private async terminateSession(s: LiveSession, state: "cancelled" | "expired", error: string | null): Promise<void> {
    const handle = s.protocolHandle;
    this.transition(s, state, error);
    if (s.pty) {
      const proc = s.pty;
      s.pty = null;
      try {
        proc.kill();
      } catch {
        // already exited
      }
    }
    if (handle) await handle.cancel().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.#closed = true;
    const active = Array.from(this.#sessions.values());
    for (const s of active) {
      if (s.evictTimer) {
        clearTimeout(s.evictTimer);
        s.evictTimer = null;
      }
    }
    await Promise.all(active.map((s) => this.terminateSession(s, "cancelled", null)));
    this.#sessions.clear();
    this.#activeByKey.clear();
  }
}
