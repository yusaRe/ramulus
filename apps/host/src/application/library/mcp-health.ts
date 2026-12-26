// Live MCP health probe & tool inventory cache backed by @ramulus/mcp-client + Vault + OAuth + Login Shell env.
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { windowsEnv } from "@ramulus/agents";
import type { LibraryEntry, LibraryMcp, McpHealthReport } from "@ramulus/core";
import { type McpServerConfig, probeMcpServer } from "@ramulus/mcp-client";
import type { SecretVault } from "../../security/vault.ts";
import type { CommandStore } from "../ports.ts";
import type { McpOAuthService } from "./mcp-oauth.ts";

const execFileAsync = promisify(execFile);
let loginShellEnvCache: { at: number; env: Record<string, string> } | null = null;
let loginShellEnvFlight: Promise<Record<string, string>> | null = null;
const LOGIN_SHELL_TTL_MS = 5 * 60_000;

/** Reads user login shell env asynchronously (5m cache, single-flight) so GUI/launchd Hosts inherit PATH without blocking the event loop. */
export async function loadLoginShellEnv(baseEnv: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  if (process.platform === "win32" || process.env.VITEST || baseEnv.RAMULUS_SKIP_LOGIN_SHELL === "1") {
    return {};
  }
  const now = Date.now();
  if (loginShellEnvCache && now - loginShellEnvCache.at < LOGIN_SHELL_TTL_MS) {
    return loginShellEnvCache.env;
  }
  if (loginShellEnvFlight) return loginShellEnvFlight;
  const shell = baseEnv.SHELL?.trim() || "/bin/zsh";
  loginShellEnvFlight = (async () => {
    const parsed: Record<string, string> = {};
    try {
      const { stdout } = await execFileAsync(shell, ["-ilc", "env -0"], {
        timeout: 2_000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      });
      for (const pair of stdout.split("\0")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        parsed[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    } catch {
      // non-fatal fallback
    }
    loginShellEnvCache = { at: Date.now(), env: parsed };
    return parsed;
  })().finally(() => {
    loginShellEnvFlight = null;
  });
  return loginShellEnvFlight;
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  return process.platform === "win32" ? windowsEnv(env, key.toUpperCase()) : env[key];
}

/** Expands leading `~/` and `$HOME` / `${HOME}` / `%USERPROFILE%` in MCP stdio command/args. */
function expandMcpPathVars(value: string, env: NodeJS.ProcessEnv): string {
  const profile = envValue(env, "USERPROFILE")?.trim();
  const home = envValue(env, "HOME")?.trim() || profile || homedir();
  let out = value;
  if (out === "~") out = home;
  else if (out.startsWith("~/") || out.startsWith("~\\")) out = `${home}${out.slice(1)}`;
  out = out.replace(/\$\{HOME\}|\$HOME|%USERPROFILE%/g, (token) =>
    token === "%USERPROFILE%" ? profile || home : home,
  );
  return out;
}

export interface ResolvedMcpLaunch {
  config: McpServerConfig;
  baseEnv: NodeJS.ProcessEnv;
  httpFetch?: typeof fetch;
}

export async function resolveLibraryMcpConfig(
  entry: LibraryEntry,
  server: LibraryMcp,
  deps: { vault: SecretVault; oauth?: McpOAuthService; env: NodeJS.ProcessEnv; httpFetch?: typeof fetch | undefined },
): Promise<ResolvedMcpLaunch> {
  const shellEnv = deps.env === process.env ? await loadLoginShellEnv(deps.env) : {};
  const mergedEnv: NodeJS.ProcessEnv = { ...shellEnv, ...deps.env };

  if (server.transport === "stdio") {
    const effectiveCommand = expandMcpPathVars(server.localOverride?.command ?? server.command, mergedEnv);
    const effectiveArgs = server.localOverride?.args ?? server.args;
    const effectiveEnvList = server.localOverride?.env ?? server.env;
    const envMap: Record<string, string> = {};
    for (const item of effectiveEnvList) {
      let val: string | undefined;
      if (item.credentialId) {
        const rec = deps.vault.readSecrets(item.credentialId);
        const field = item.credentialField ?? "apiKey";
        val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
      } else {
        val = envValue(mergedEnv, item.variable);
      }
      if (!val) throw new Error(`Missing environment variable or Vault credential: ${item.variable}`);
      envMap[item.name] = val;
    }
    const resolvedArgs = effectiveArgs.map((arg) =>
      expandMcpPathVars(
        arg.replace(/vault:([A-Za-z0-9_-]+):([A-Za-z0-9_.-]+)/g, (_m, credId: string, field: string) => {
          const rec = deps.vault.readSecrets(credId);
          const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
          if (!val) throw new Error(`Missing Vault credential argument reference: ${credId}`);
          return val;
        }),
        mergedEnv,
      ),
    );
    return {
      config: { transport: "stdio", command: effectiveCommand, args: resolvedArgs, env: envMap },
      baseEnv: mergedEnv,
    };
  }

  const activeAcct = server.activeHeaderAccountId
    ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
    : undefined;
  if (server.activeHeaderAccountId && !activeAcct) throw new Error("MCP header account is unavailable");
  const effectiveHeaders = activeAcct && activeAcct.headers.length > 0 ? activeAcct.headers : (server.headers ?? []);
  const effectiveBearerEnv =
    activeAcct && activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv;
  const effectiveBearerCredId =
    activeAcct && activeAcct.bearerCredentialId !== undefined
      ? activeAcct.bearerCredentialId
      : server.bearerCredentialId;

  const headers: Record<string, string> = {};
  for (const h of effectiveHeaders) {
    if (h.credentialId) {
      const rec = deps.vault.readSecrets(h.credentialId);
      const field = h.credentialField ?? "apiKey";
      const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
      if (!val) throw new Error(`Missing Vault credential header: ${h.name}`);
      headers[h.name] = val;
    } else {
      headers[h.name] = h.value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => {
        const val = envValue(mergedEnv, k);
        if (!val) throw new Error(`Missing environment variable: ${k}`);
        return val;
      });
    }
  }

  let httpFetch = deps.httpFetch;
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) {
    if (server.oauth && deps.oauth) {
      const token = await deps.oauth.getAccessToken(entry.id, false, server.url);
      if (!token) {
        if (deps.oauth.listAccounts(entry.id).some((a) => a.active && !a.expired))
          throw new Error("MCP authorization refresh is temporarily unavailable");
        throw new McpSignInRequired();
      }
      if (server.transport === "http")
        httpFetch = deps.oauth.authorizedHttpFetch(entry.id, server.url, token, httpFetch);
      headers.Authorization = `Bearer ${token}`;
    } else if (effectiveBearerCredId) {
      const rec = deps.vault.readSecrets(effectiveBearerCredId);
      const val = rec?.secrets.bearerToken ?? rec?.secrets.apiKey ?? Object.values(rec?.secrets ?? {})[0];
      if (!val) throw new Error("Missing Vault Bearer Token credential");
      headers.Authorization = `Bearer ${val}`;
    } else if (effectiveBearerEnv) {
      const val = envValue(mergedEnv, effectiveBearerEnv);
      if (!val) throw new Error(`Missing Bearer environment variable: ${effectiveBearerEnv}`);
      headers.Authorization = `Bearer ${val}`;
    }
  }

  return {
    config: { transport: server.transport, url: server.url, headers },
    baseEnv: mergedEnv,
    ...(httpFetch ? { httpFetch } : {}),
  };
}

/** A connection cannot outlive its selected account, access token or Vault revision. */
export function mcpConnectionIdentity(
  repo: Pick<CommandStore, "vaultCredential">,
  oauth: McpOAuthService,
  entry: LibraryEntry,
) {
  if (entry.resource.kind !== "mcp") return "";
  const s = entry.resource.server;
  const revisions: string[] = [];
  function credential(id?: string | null) {
    if (!id) return;
    const row = repo.vaultCredential(id);
    revisions.push(id, row?.configRevision ?? String(row?.updatedAt ?? "unavailable"));
  }
  if (s.transport === "stdio") {
    for (const item of s.localOverride?.env ?? s.env) credential(item.credentialId);
  } else {
    if (s.oauth) {
      const account = oauth.listAccounts(entry.id).find((a) => a.active);
      revisions.push("oauth", account?.id ?? "none", String(account?.expired));
    }
    const selected = s.headerAccounts?.find((a) => a.id === s.activeHeaderAccountId);
    credential(selected?.bearerCredentialId ?? s.bearerCredentialId);
    for (const item of selected?.headers.length ? selected.headers : (s.headers ?? [])) credential(item.credentialId);
  }
  return revisions.length ? JSON.stringify(revisions) : "";
}

class McpSignInRequired extends Error {
  constructor() {
    super("Sign in to the MCP server before checking its tools");
  }
}

function headerAccountSummary(entry: LibraryEntry): Pick<McpHealthReport, "headerAccounts"> {
  if (entry.resource.kind !== "mcp") return {};
  const srv = entry.resource.server;
  if (srv.transport === "stdio" || !srv.headerAccounts?.length) return {};
  return {
    headerAccounts: srv.headerAccounts.map(({ id, label }) => ({
      id,
      label,
      active: srv.activeHeaderAccountId === id,
    })),
  };
}

interface CachedHealth {
  key: string;
  report: McpHealthReport;
}

export class McpHealthService {
  readonly #repo: CommandStore;
  readonly #vault: SecretVault;
  readonly #oauth: McpOAuthService;
  readonly #httpFetch: typeof fetch | undefined;
  readonly #getEnv: () => NodeJS.ProcessEnv;
  readonly #now: () => number;
  readonly #cache = new Map<string, CachedHealth>();
  readonly #inFlight = new Map<string, { key: string; promise: Promise<McpHealthReport> }>();

  constructor(options: {
    repo: CommandStore;
    vault: SecretVault;
    oauth: McpOAuthService;
    httpFetch?: typeof fetch;
    env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
    now?: () => number;
  }) {
    this.#repo = options.repo;
    this.#vault = options.vault;
    this.#oauth = options.oauth;
    this.#httpFetch = options.httpFetch;
    const envOpt = options.env;
    this.#getEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#now = options.now ?? (() => Date.now());
  }

  private cacheKey(entry: LibraryEntry): string {
    if (entry.resource.kind !== "mcp") return String(entry.revision);
    const srv = entry.resource.server;
    const connSig =
      srv.transport === "stdio"
        ? JSON.stringify({
            t: srv.transport,
            c: srv.command,
            a: srv.args,
            e: srv.env,
            lo: srv.localOverride,
            s: srv.startupTimeoutSec,
          })
        : JSON.stringify({
            t: srv.transport,
            u: srv.url,
            b: srv.bearerTokenEnv,
            bc: srv.bearerCredentialId,
            h: srv.headers,
            ha: srv.headerAccounts,
            aha: srv.activeHeaderAccountId,
            o: srv.oauth,
            s: srv.startupTimeoutSec,
          });
    return `${connSig}:${mcpConnectionIdentity(this.#repo, this.#oauth, entry)}`;
  }

  private projectTools(entry: LibraryEntry, report: McpHealthReport): McpHealthReport {
    if (entry.resource.kind !== "mcp") return report;
    const disabled = new Set(entry.resource.server.disabledTools ?? []);
    const availability = entry.disabled ? "paused" : entry.offHere ? "disabled_here" : "enabled";
    return {
      ...report,
      name: entry.resource.name,
      availability,
      disabledToolNames: [...disabled],
      enabledToolNames:
        availability !== "enabled"
          ? []
          : report.status === "ok"
            ? report.tools.map((t) => t.name).filter((name) => !disabled.has(name))
            : null,
    };
  }

  getAllHealth(): McpHealthReport[] {
    const entries = this.#repo
      .library()
      .filter(
        (e): e is LibraryEntry & { resource: Extract<LibraryEntry["resource"], { kind: "mcp" }> } =>
          e.resource.kind === "mcp",
      );
    return entries.map((entry) => {
      const key = this.cacheKey(entry);
      const cached = this.#cache.get(entry.id);
      const oauthAccounts = this.#oauth.listAccounts(entry.id);
      const extra = headerAccountSummary(entry);
      if (cached && cached.key === key) {
        return this.projectTools(entry, { ...cached.report, oauthAccounts, ...extra });
      }
      const server = entry.resource.server;
      const expired =
        server.transport !== "stdio" &&
        server.oauth &&
        !entry.disabled &&
        !entry.offHere &&
        oauthAccounts.some((account) => account.active && account.expired);
      return this.projectTools(entry, {
        entryId: entry.id,
        name: entry.resource.name,
        status: this.#inFlight.get(entry.id)?.key === key ? "checking" : expired ? "needs_auth" : "unchecked",
        step: null,
        latencyMs: null,
        checkedAt: null,
        tools: [],
        error: null,
        oauthAccounts,
        ...extra,
      });
    });
  }

  invalidate(entryId?: string): void {
    if (entryId) this.#cache.delete(entryId);
    else this.#cache.clear();
  }

  async checkOne(entryId: string, signal?: AbortSignal): Promise<McpHealthReport> {
    const entry = this.#repo.libraryEntry(entryId);
    if (!entry || entry.resource.kind !== "mcp") {
      throw new Error(`MCP entry not found: ${entryId}`);
    }
    if (entry.disabled || entry.offHere)
      return this.projectTools(entry, {
        entryId,
        name: entry.resource.name,
        status: "unchecked",
        step: null,
        latencyMs: null,
        checkedAt: null,
        tools: [],
        error: null,
      });
    const key = this.cacheKey(entry);
    const existing = this.#inFlight.get(entryId);
    if (existing?.key === key) return existing.promise;

    const srv = entry.resource;
    const promise = (async (): Promise<McpHealthReport> => {
      try {
        const resolved = await resolveLibraryMcpConfig(entry, srv.server, {
          vault: this.#vault,
          oauth: this.#oauth,
          env: this.#getEnv(),
          httpFetch: this.#httpFetch,
        });
        const timeoutMs = srv.server.startupTimeoutSec
          ? srv.server.startupTimeoutSec * 1000
          : srv.server.transport === "stdio"
            ? 30_000
            : 60_000;
        const probe = await probeMcpServer(srv.name, resolved.config, {
          baseEnv: resolved.baseEnv,
          httpFetch: resolved.httpFetch,
          timeoutMs,
          signal,
        });
        const report: McpHealthReport = {
          entryId: entry.id,
          name: srv.name,
          status: probe.status,
          step: probe.step,
          latencyMs: probe.latencyMs,
          checkedAt: this.#now(),
          serverTitle: probe.serverInfo?.title ?? probe.serverInfo?.name ?? null,
          serverDescription: probe.serverInfo?.description ?? probe.serverInfo?.instructions?.split("\n")[0] ?? null,
          tools: probe.tools.map((t) => ({
            name: t.name,
            description: t.description.split(/\n\s*\n/)[0]?.slice(0, 300) ?? "",
            inputSchema: t.inputSchema,
          })),
          error: probe.httpStatus ? `MCP HTTP ${probe.httpStatus}` : probe.error,
          oauthAccounts: this.#oauth.listAccounts(entry.id),
          ...headerAccountSummary(entry),
        };
        // Don't cache transient timeouts so the next check retries fresh.
        const latest = this.#repo.libraryEntry(entryId);
        if (
          probe.status !== "timeout" &&
          latest &&
          this.cacheKey(latest) === key &&
          this.#inFlight.get(entryId)?.key === key
        ) {
          this.#cache.set(entry.id, { key, report });
        }
        if (!latest || this.cacheKey(latest) !== key)
          return this.projectTools(latest ?? entry, {
            ...report,
            status:
              probe.status === "needs_auth" && report.oauthAccounts?.some((a) => a.active && a.expired)
                ? "needs_auth"
                : "unchecked",
            tools: [],
            enabledToolNames: null,
            oauthAccounts: [],
            error: null,
          });
        return this.projectTools(latest, report);
      } catch (err) {
        const report: McpHealthReport = {
          entryId: entry.id,
          name: srv.name,
          status: err instanceof McpSignInRequired ? "needs_auth" : "error",
          step: "connect",
          latencyMs: 0,
          checkedAt: this.#now(),
          tools: [],
          error: err instanceof Error ? err.message : String(err),
          oauthAccounts: this.#oauth.listAccounts(entry.id),
        };
        return this.projectTools(entry, report);
      }
    })();

    this.#inFlight.set(entryId, { key, promise });
    try {
      return await promise;
    } finally {
      if (this.#inFlight.get(entryId)?.promise === promise) this.#inFlight.delete(entryId);
    }
  }

  async checkMany(entryIds?: readonly string[], signal?: AbortSignal): Promise<McpHealthReport[]> {
    const entries = this.#repo.library().filter((e) => e.resource.kind === "mcp" && !e.disabled && !e.offHere);
    const requested = entryIds ? new Set(entryIds) : undefined;
    const targets = requested
      ? entries.filter((e) => requested.has(e.id))
      : entries.filter((e) => e.targets.some((t) => (t.mode ?? "enable") !== "disable"));
    return Promise.all(targets.map((e) => this.checkOne(e.id, signal)));
  }
}
