// Cross-platform Host SecretVault: AES-256-GCM encrypted secret blobs in <dataDir>/vault.enc (0o600),
// master key backed by macOS Keychain / Linux Secret Service / Windows DPAPI / explicit key file / 0o600 keyfile fallback.
// Plaintext secrets NEVER leave the Host process or appear in logs/events/snapshots.
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AgentError,
  isAnonymousMagpieKey,
  isLocalMagpieEndpoint,
  registerSecretRedactor,
  verifyLocalMagpieModels,
} from "@ramulus/agents";
import {
  type CredentialUsageRef,
  type CredentialVerifyResult,
  type ExecutorBinding,
  type HostCredential,
  type HostCredentialInput,
  type HostCredentialUpdate,
  type LibraryEntry,
  type Project,
  resolveProviderBaseUrl,
  resolveProviderProtocol,
  type VaultSecurityLevel,
  type Workspace,
} from "@ramulus/core";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";

interface EncryptedVaultFile {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface StoredSecretRecord {
  secrets: Record<string, string>;
  headers?: Record<string, string> | undefined;
  metadata?: Record<string, string> | undefined;
}

type VaultPayload = Record<string, StoredSecretRecord>;

const KEYCHAIN_SERVICE = "dev.ramulus.host.vault";
const LEGACY_KEYCHAIN_SERVICE = "ai.ramulus.host.vault";

const WIN_DPAPI_PROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$in = [Console]::In.ReadToEnd().Trim()",
  "$bytes = [Text.Encoding]::UTF8.GetBytes($in)",
  "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($enc))",
].join("; ");

const WIN_DPAPI_UNPROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$in = [Console]::In.ReadToEnd().Trim()",
  "$enc = [Convert]::FromBase64String($in)",
  "$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))",
].join("; ");

export type DpapiExecSync = (
  file: string,
  args: readonly string[],
  options: {
    input: string;
    encoding: "utf8";
    stdio: ["pipe", "pipe", "ignore"];
    timeout: number;
    windowsHide: boolean;
  },
) => string;

/**
 * Loads or creates a 32-byte master key protected by Windows DPAPI (`CurrentUser` scope) in `<dataDir>/vault.dpapi`.
 * Plaintext/ciphertext are passed strictly via stdin/stdout and NEVER appear in command-line arguments.
 * Returns `null` if PowerShell / DPAPI is unavailable so callers can fall back cleanly to `file_protected`.
 */
export function loadOrCreateWindowsDpapiMasterKey(
  dataDir: string,
  options: { exec?: DpapiExecSync } = {},
): { key: Buffer; securityLevel: "os_dpapi" } | null {
  const exec: DpapiExecSync = options.exec ?? ((file, args, opts) => execFileSync(file, args, opts));
  const dpapiPath = join(dataDir, "vault.dpapi");
  const psArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script];

  if (existsSync(dpapiPath)) {
    try {
      const blob = readFileSync(dpapiPath, "utf8").trim();
      if (!blob) return null;
      const plainHex = exec("powershell.exe", psArgs(WIN_DPAPI_UNPROTECT_PS), {
        input: blob,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 5_000,
        windowsHide: true,
      }).trim();
      const buf = Buffer.from(plainHex, "hex");
      if (buf.length === 32) return { key: buf, securityLevel: "os_dpapi" };
    } catch {
      // Do not overwrite an existing vault.dpapi on transient DPAPI failures; fall back cleanly.
      return null;
    }
    return null;
  }

  try {
    const created = randomBytes(32);
    const protectedBase64 = exec("powershell.exe", psArgs(WIN_DPAPI_PROTECT_PS), {
      input: created.toString("hex"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5_000,
      windowsHide: true,
    }).trim();
    if (!protectedBase64 || Buffer.from(protectedBase64, "base64").length === 0) {
      return null;
    }
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${dpapiPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${protectedBase64}\n`, { mode: 0o600 });
      renameSync(tmp, dpapiPath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    return { key: created, securityLevel: "os_dpapi" };
  } catch {
    return null;
  }
}

function maskSecretHint(
  kind: HostCredential["kind"],
  secrets: Record<string, string>,
  metadata?: Record<string, string>,
): string {
  const firstVal = Object.values(secrets)[0]?.trim() ?? "";
  if (firstVal.length >= 10) {
    const prefix = firstVal.slice(0, Math.min(7, Math.max(3, firstVal.indexOf("-") + 4 || 4)));
    const suffix = firstVal.slice(-4);
    return `${prefix}…${suffix}`;
  }
  if (firstVal.length > 0) return `••••${firstVal.slice(-2)}`;
  if (metadata?.profile) return `profile:${metadata.profile}`;
  return kind;
}

export type MacosSecurityExecSync = (
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    timeout: number;
    env?: NodeJS.ProcessEnv;
  },
) => string;

function execExitStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

function parseDefaultKeychainPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unquoted = trimmed.replace(/^"(.*)"$/, "$1").trim();
  return unquoted.length > 0 ? unquoted : null;
}

export function shouldSkipOsKeyring(env: NodeJS.ProcessEnv, ambientEnv: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.RAMULUS_VAULT_FILE_ONLY === "1" ||
    ambientEnv.RAMULUS_VAULT_FILE_ONLY === "1" ||
    env.VITEST === "true" ||
    ambientEnv.VITEST === "true" ||
    env.NODE_ENV === "test" ||
    ambientEnv.NODE_ENV === "test"
  );
}

/**
 * Loads or creates a 32-byte master key in the user's default macOS Keychain.
 *
 * Resolves an existing default keychain path via read-only `default-keychain` first and passes it
 * explicitly to `find-generic-password` / `add-generic-password` so macOS never shows a
 * "Keychain Not Found" modal when `HOME` is isolated or no default keychain exists. Only creates
 * a new entry when lookup definitively returns exit status `44` (`errSecItemNotFound`) and
 * `allowCreate` is not disabled — never on locked keychains, timeouts, or transient errors.
 */
export function loadOrCreateMacosKeychainMasterKey(
  accountName: string,
  options: {
    exec?: MacosSecurityExecSync;
    env?: NodeJS.ProcessEnv;
    keychainExists?: (path: string) => boolean;
    allowCreate?: boolean;
  } = {},
): { key: Buffer; securityLevel: "os_keychain" } | null {
  const exec: MacosSecurityExecSync = options.exec ?? ((file, args, opts) => execFileSync(file, args, opts));
  const keychainExists = options.keychainExists ?? existsSync;
  const execOpts = {
    encoding: "utf8" as const,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    ...(options.env ? { env: options.env } : {}),
  };

  let keychainPath: string | null = null;
  try {
    keychainPath = parseDefaultKeychainPath(exec("/usr/bin/security", ["default-keychain"], execOpts));
  } catch {
    return null;
  }
  if (!keychainPath || !keychainExists(keychainPath)) {
    return null;
  }

  try {
    const found = exec(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
      execOpts,
    ).trim();
    if (/^[0-9a-f]{64}$/i.test(found)) {
      const buf = Buffer.from(found, "hex");
      if (buf.length === 32) return { key: buf, securityLevel: "os_keychain" };
    }
    return null;
  } catch (error) {
    if (execExitStatus(error) !== 44) {
      return null;
    }
  }

  // Seamless one-way read migration for Hosts initialized under the pre-public Keychain service name.
  try {
    const legacyFound = exec(
      "/usr/bin/security",
      ["find-generic-password", "-s", LEGACY_KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
      execOpts,
    ).trim();
    if (/^[0-9a-f]{64}$/i.test(legacyFound)) {
      const buf = Buffer.from(legacyFound, "hex");
      if (buf.length === 32) {
        try {
          exec(
            "/usr/bin/security",
            ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", legacyFound, keychainPath],
            execOpts,
          );
        } catch {
          // Best-effort copy into the current service; returning the verified legacy key still succeeds.
        }
        return { key: buf, securityLevel: "os_keychain" };
      }
    }
  } catch (error) {
    if (execExitStatus(error) !== 44) {
      return null;
    }
  }

  if (options.allowCreate === false) {
    return null;
  }

  const created = randomBytes(32);
  try {
    exec(
      "/usr/bin/security",
      ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", created.toString("hex"), keychainPath],
      execOpts,
    );
    return { key: created, securityLevel: "os_keychain" };
  } catch (error) {
    // If another process created the same account concurrently (exit 45 = errSecDuplicateItem), read it back.
    if (execExitStatus(error) === 45) {
      try {
        const found = exec(
          "/usr/bin/security",
          ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
          execOpts,
        ).trim();
        if (/^[0-9a-f]{64}$/i.test(found)) {
          const buf = Buffer.from(found, "hex");
          if (buf.length === 32) return { key: buf, securityLevel: "os_keychain" };
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

function loadOrCreateMasterKey(
  dataDir: string,
  hostId: string,
  env: NodeJS.ProcessEnv,
): { key: Buffer; securityLevel: VaultSecurityLevel } {
  // 1. Explicit external key file (headless servers / Docker secrets / tests)
  const keyFileEnv = env.RAMULUS_VAULT_KEY_FILE?.trim();
  if (keyFileEnv) {
    if (existsSync(keyFileEnv)) {
      const hex = readFileSync(keyFileEnv, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) return { key: buf, securityLevel: "external_env_key" };
      throw new Error(
        `RAMULUS_VAULT_KEY_FILE (${keyFileEnv}) does not contain a valid 32-byte hex key; refusing to overwrite`,
      );
    }
    mkdirSync(dirname(keyFileEnv), { recursive: true, mode: 0o700 });
    const created = randomBytes(32);
    writeFileSync(keyFileEnv, `${created.toString("hex")}\n`, { mode: 0o600 });
    return { key: created, securityLevel: "external_env_key" };
  }

  const keyFilePath = join(dataDir, "vault.key");
  const hasLocalKeyFile = existsSync(keyFilePath);
  const accountName = `vault-${hostId}`;

  // Allow deterministic file-protected mode in automated tests / CI to avoid polluting host Keychain,
  // including tests that pass a minimal custom `env` omitting `VITEST` / `NODE_ENV`.
  const skipOsKeyring = shouldSkipOsKeyring(env);

  // 2. macOS Keychain
  if (!skipOsKeyring && process.platform === "darwin") {
    const keychain = loadOrCreateMacosKeychainMasterKey(accountName, {
      env,
      allowCreate: !hasLocalKeyFile,
    });
    if (keychain) return keychain;
  }

  // 3. Linux Secret Service (secret-tool)
  if (!skipOsKeyring && process.platform === "linux") {
    for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
      try {
        const found = execFileSync("secret-tool", ["lookup", "service", service, "account", accountName], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 2_500,
          env,
        }).trim();
        const buf = Buffer.from(found, "hex");
        if (buf.length === 32) {
          if (service === LEGACY_KEYCHAIN_SERVICE) {
            try {
              execFileSync(
                "secret-tool",
                ["store", "--label", "Ramulus Host Vault Key", "service", KEYCHAIN_SERVICE, "account", accountName],
                { input: found, stdio: ["pipe", "ignore", "ignore"], timeout: 2_500, env },
              );
            } catch {
              // Best-effort migration copy
            }
          }
          return { key: buf, securityLevel: "os_keyring" };
        }
      } catch {
        // Try next service or create below
      }
    }
    if (!hasLocalKeyFile) {
      try {
        const created = randomBytes(32);
        execFileSync(
          "secret-tool",
          ["store", "--label", "Ramulus Host Vault Key", "service", KEYCHAIN_SERVICE, "account", accountName],
          { input: created.toString("hex"), stdio: ["pipe", "ignore", "ignore"], timeout: 2_500, env },
        );
        return { key: created, securityLevel: "os_keyring" };
      } catch {
        // Fall back to 0o600 key file
      }
    }
  }

  // 4. Windows DPAPI (ProtectedData CurrentUser via PowerShell stdin/stdout)
  if (!skipOsKeyring && process.platform === "win32") {
    const dpapi = loadOrCreateWindowsDpapiMasterKey(dataDir);
    if (dpapi) return dpapi;
  }

  // 5. Explicit file-protected 0o600 master key in dataDir
  if (existsSync(keyFilePath)) {
    const hex = readFileSync(keyFilePath, "utf8").trim();
    const buf = Buffer.from(hex, "hex");
    if (buf.length === 32) return { key: buf, securityLevel: "file_protected" };
    // Never silently clobber an existing malformed vault.key; preserve a copy for manual inspection/recovery.
    const backupPath = `${keyFilePath}.corrupt-${Date.now()}`;
    try {
      renameSync(keyFilePath, backupPath);
      console.error(
        `[vault] Quarantined malformed vault.key to ${backupPath} before generating a fresh key (existing vault.enc may require manual recovery)`,
      );
    } catch (err) {
      console.error("[vault] Failed to quarantine malformed vault.key:", err);
    }
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const created = randomBytes(32);
  const tmp = `${keyFilePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${created.toString("hex")}\n`, { mode: 0o600 });
  renameSync(tmp, keyFilePath);
  try {
    chmodSync(keyFilePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return { key: created, securityLevel: "file_protected" };
}

export class SecretVaultError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  readonly usedBy: CredentialUsageRef[] | undefined;
  constructor(status: 400 | 404 | 409, code: string, message: string, usedBy?: CredentialUsageRef[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.usedBy = usedBy;
  }
}

// A pasted Claude token or credentials export is not an inference API key.
// Check incoming writes only, including custom providers and authorization headers.
function rejectClaudeOAuthAsApiKey(
  kind: HostCredential["kind"],
  input: Pick<HostCredentialUpdate, "secrets" | "headers">,
): void {
  if (kind !== "api_key" && kind !== "custom_gateway") return;
  const values = [...Object.values(input.secrets ?? {}), ...Object.values(input.headers ?? {})];
  if (values.some((value) => /\bsk-ant-(?:oat|ort)01-|"claudeAiOauth"\s*:/i.test(value))) {
    throw new SecretVaultError(
      400,
      "invalid_credentials",
      "Use an API key or gateway key here. Complete Claude account sign-in in Claude Code.",
    );
  }
}

export class SecretVault {
  readonly securityLevel: VaultSecurityLevel;
  readonly #repo: Repo;
  readonly #vaultPath: string;
  readonly #masterKey: Buffer;
  #secrets: VaultPayload = {};
  #cachedSecretValues: string[] | null = null;
  #unregisterRedactor: (() => void) | null = null;

  constructor(dataDir: string, hostId: string, repo: Repo, env: NodeJS.ProcessEnv = process.env) {
    this.#repo = repo;
    this.#vaultPath = join(dataDir, "vault.enc");
    const loaded = loadOrCreateMasterKey(dataDir, hostId, env);
    this.#masterKey = loaded.key;
    this.securityLevel = loaded.securityLevel;
    this.#loadEncrypted();
    this.#unregisterRedactor = registerSecretRedactor(() => this.#allSecretValues());
    this.#repo.setVaultCredentialsEnricher((credentials) => this.enrich(credentials));
  }

  close(): void {
    this.#repo.setVaultCredentialsEnricher(null);
    this.#unregisterRedactor?.();
    this.#unregisterRedactor = null;
    this.#secrets = {};
    this.#cachedSecretValues = null;
  }

  #allSecretValues(): string[] {
    if (this.#cachedSecretValues) return this.#cachedSecretValues;
    const out: string[] = [];
    for (const record of Object.values(this.#secrets)) {
      for (const v of Object.values(record.secrets)) {
        if (v && v.length >= 8) out.push(v);
      }
      for (const v of Object.values(record.headers ?? {})) {
        if (v && v.length >= 8) out.push(v);
      }
    }
    this.#cachedSecretValues = out;
    return out;
  }

  #loadEncrypted(): void {
    this.#cachedSecretValues = null;
    if (!existsSync(this.#vaultPath)) {
      this.#secrets = {};
      return;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.#vaultPath, "utf8")) as EncryptedVaultFile;
      if (parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.ciphertext) {
        throw new Error("Unsupported vault file format");
      }
      const decipher = createDecipheriv("aes-256-gcm", this.#masterKey, Buffer.from(parsed.iv, "base64"));
      decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(parsed.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
      this.#secrets = JSON.parse(plain) as VaultPayload;
    } catch (err) {
      console.error("[vault] Failed to decrypt vault.enc:", err instanceof Error ? err.message : String(err));
      this.#secrets = {};
    }
  }

  #persistEncrypted(): void {
    this.#cachedSecretValues = null;
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#masterKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(this.#secrets), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const file: EncryptedVaultFile = {
      v: 1,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    mkdirSync(dirname(this.#vaultPath), { recursive: true, mode: 0o700 });
    const tmp = `${this.#vaultPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
      renameSync(tmp, this.#vaultPath);
      try {
        chmodSync(this.#vaultPath, 0o600);
      } catch {
        // ignore
      }
    } catch (error) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
      throw error;
    }
  }

  private buildUsageIndex(preloaded?: {
    executorBindings?: readonly ExecutorBinding[];
    library?: readonly LibraryEntry[];
    projects?: readonly Project[];
    workspaces?: readonly Workspace[];
  }): {
    bindingsByCred: Map<string, ExecutorBinding[]>;
    mcpRefsByCred: Map<string, CredentialUsageRef[]>;
    projectsById: Map<string, Project>;
    workspacesById: Map<string, Workspace>;
  } {
    const bindingsByCred = new Map<string, ExecutorBinding[]>();
    let needsProjects = false;
    let needsWorkspaces = false;
    for (const binding of preloaded?.executorBindings ?? this.#repo.executorBindings()) {
      if (binding.target.kind !== "host_credential") continue;
      const list = bindingsByCred.get(binding.target.credentialId);
      if (list) list.push(binding);
      else bindingsByCred.set(binding.target.credentialId, [binding]);
      if (binding.scope.kind === "project") needsProjects = true;
      else if (binding.scope.kind === "workspace") needsWorkspaces = true;
    }

    const mcpRefsByCred = new Map<string, CredentialUsageRef[]>();
    for (const entry of preloaded?.library ?? this.#repo.library()) {
      if (entry.resource.kind !== "mcp") continue;
      const srv = entry.resource.server;
      const credIds = new Set<string>();
      if (srv.transport === "http" || srv.transport === "sse") {
        if (srv.bearerCredentialId) credIds.add(srv.bearerCredentialId);
        if (srv.oauth?.clientSecretCredentialId) credIds.add(srv.oauth.clientSecretCredentialId);
        for (const h of srv.headers ?? []) {
          if (h.credentialId) credIds.add(h.credentialId);
        }
      } else if (srv.transport === "stdio") {
        for (const envVar of srv.env) {
          if (envVar.credentialId) credIds.add(envVar.credentialId);
        }
      }
      if (credIds.size === 0) continue;
      const ref: CredentialUsageRef = { kind: "mcp", id: entry.id, label: `MCP: ${entry.resource.name}` };
      for (const credId of credIds) {
        const list = mcpRefsByCred.get(credId);
        if (list) list.push(ref);
        else mcpRefsByCred.set(credId, [ref]);
      }
    }

    const projectsById = needsProjects
      ? new Map((preloaded?.projects ?? this.#repo.projects()).map((p) => [p.id, p]))
      : new Map<string, Project>();
    const workspacesById = needsWorkspaces
      ? new Map((preloaded?.workspaces ?? this.#repo.workspaces()).map((w) => [w.id, w]))
      : new Map<string, Workspace>();

    return { bindingsByCred, mcpRefsByCred, projectsById, workspacesById };
  }

  private computeUsageRefs(
    credentialId: string,
    _cred: HostCredential,
    index?: ReturnType<SecretVault["buildUsageIndex"]>,
  ): CredentialUsageRef[] {
    const refs: CredentialUsageRef[] = [];
    if (index) {
      for (const binding of index.bindingsByCred.get(credentialId) ?? []) {
        if (binding.scope.kind === "executor_default") {
          refs.push({ kind: "executor", id: binding.executor, label: `${binding.executor} default` });
        } else if (binding.scope.kind === "project") {
          const proj = index.projectsById.get(binding.scope.projectId);
          refs.push({
            kind: "project",
            id: binding.scope.projectId,
            label: `${binding.executor} · ${proj?.name ?? "Project"}`,
          });
        } else {
          const ws = index.workspacesById.get(binding.scope.workspaceId);
          refs.push({
            kind: "workspace",
            id: binding.scope.workspaceId,
            label: `${binding.executor} · ${ws?.name ?? "Workspace"}`,
          });
        }
      }
      for (const mcpRef of index.mcpRefsByCred.get(credentialId) ?? []) {
        refs.push(mcpRef);
      }
    } else {
      for (const binding of this.#repo.executorBindings()) {
        if (binding.target.kind === "host_credential" && binding.target.credentialId === credentialId) {
          if (binding.scope.kind === "executor_default") {
            refs.push({ kind: "executor", id: binding.executor, label: `${binding.executor} default` });
          } else if (binding.scope.kind === "project") {
            const proj = this.#repo.project(binding.scope.projectId);
            refs.push({
              kind: "project",
              id: binding.scope.projectId,
              label: `${binding.executor} · ${proj?.name ?? "Project"}`,
            });
          } else {
            const ws = this.#repo.workspace(binding.scope.workspaceId);
            refs.push({
              kind: "workspace",
              id: binding.scope.workspaceId,
              label: `${binding.executor} · ${ws?.name ?? "Workspace"}`,
            });
          }
        }
      }
      for (const entry of this.#repo.library()) {
        if (entry.resource.kind !== "mcp") continue;
        const srv = entry.resource.server;
        const used =
          ((srv.transport === "http" || srv.transport === "sse") &&
            (srv.bearerCredentialId === credentialId ||
              srv.oauth?.clientSecretCredentialId === credentialId ||
              (srv.headers ?? []).some((h) => h.credentialId === credentialId))) ||
          (srv.transport === "stdio" && srv.env.some((e) => e.credentialId === credentialId));
        if (used) {
          refs.push({ kind: "mcp", id: entry.id, label: `MCP: ${entry.resource.name}` });
        }
      }
    }
    return refs;
  }

  private gatewayHint(cred: HostCredential): Pick<HostCredential, "gatewayAuth"> {
    if (cred.kind !== "custom_gateway" || cred.provider !== "magpie" || cred.headerNames.length) return {};
    const secrets = this.#secrets[cred.id]?.secrets;
    if (!secrets) return {};
    const key = secrets.apiKey ?? secrets.token ?? secrets.bearerToken;
    return {
      gatewayAuth: !isAnonymousMagpieKey(key) ? "api_key" : secrets.factoryApiKey ? "agent_key" : "anonymous",
    };
  }

  enrich(
    credentials: HostCredential[],
    preloaded?: {
      executorBindings?: readonly ExecutorBinding[];
      library?: readonly LibraryEntry[];
      projects?: readonly Project[];
      workspaces?: readonly Workspace[];
    },
  ): HostCredential[] {
    if (credentials.length === 0) return [];
    const index = this.buildUsageIndex(preloaded);
    return credentials.map((cred) => ({
      ...cred,
      ...this.gatewayHint(cred),
      usedBy: this.computeUsageRefs(cred.id, cred, index),
    }));
  }

  list(preloaded?: {
    executorBindings?: readonly ExecutorBinding[];
    library?: readonly LibraryEntry[];
    projects?: readonly Project[];
    workspaces?: readonly Workspace[];
  }): HostCredential[] {
    return this.enrich(this.#repo.vaultCredentials(), preloaded);
  }

  get(id: string): HostCredential | null {
    const cred = this.#repo.vaultCredential(id);
    return cred ? { ...cred, ...this.gatewayHint(cred), usedBy: this.computeUsageRefs(cred.id, cred) } : null;
  }

  /** Host-internal secret reader. Never serialize its return value to HTTP/SSE/SQLite. */
  readSecrets(id: string): StoredSecretRecord | null {
    const rec = this.#secrets[id];
    if (!rec) return null;
    return {
      secrets: { ...rec.secrets },
      ...(rec.headers ? { headers: { ...rec.headers } } : {}),
      ...(rec.metadata ? { metadata: { ...rec.metadata } } : {}),
    };
  }

  /** Host-internal encrypted secret reader stored only in vault.enc (never written to SQLite). */
  readInternalSecret(namespace: string, key: string): string | null {
    const rec = this.#secrets[`__internal__:${namespace}`];
    return rec?.secrets[key] ?? null;
  }

  /** Host-internal encrypted secret writer stored only in vault.enc; null or empty string clears the key. */
  setInternalSecret(namespace: string, key: string, value: string | null): void {
    const bucketKey = `__internal__:${namespace}`;
    const current = this.#secrets[bucketKey];
    const nextSecrets = { ...(current?.secrets ?? {}) };
    if (value === null || value === "") {
      delete nextSecrets[key];
    } else {
      nextSecrets[key] = value;
    }
    if (Object.keys(nextSecrets).length === 0) {
      delete this.#secrets[bucketKey];
    } else {
      this.#secrets[bucketKey] = { secrets: nextSecrets };
    }
    try {
      this.#persistEncrypted();
    } catch (error) {
      if (current) this.#secrets[bucketKey] = current;
      else delete this.#secrets[bucketKey];
      throw error;
    }
  }

  /** Synchronous outer write. Vault records are replaced, never mutated in place.
   * Compensate a rejected SQLite publication, including a failed COMMIT. */
  publishWithSecrets<T>(publish: () => T extends PromiseLike<unknown> ? never : T): T {
    const before = { ...this.#secrets };
    try {
      return this.#repo.write(publish);
    } catch (error) {
      this.#secrets = before;
      this.#persistEncrypted();
      throw error;
    }
  }

  create(input: HostCredentialInput): HostCredential {
    rejectClaudeOAuthAsApiKey(input.kind, input);
    const id = newId("cred");
    const now = Date.now();
    const record: StoredSecretRecord = {
      secrets: { ...input.secrets },
      ...(input.headers ? { headers: { ...input.headers } } : {}),
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    };
    const cred: HostCredential = {
      id,
      label: input.label,
      kind: input.kind,
      provider: input.provider,
      hint: maskSecretHint(input.kind, input.secrets, input.metadata),
      baseUrl: input.baseUrl ?? null,
      region: input.region ?? null,
      headerNames: Object.keys(input.headers ?? {}),
      verifyStatus: "unverified",
      lastVerifiedAt: null,
      lastVerifyError: null,
      usedBy: [],
      createdAt: now,
      updatedAt: now,
    };
    this.#secrets[id] = record;
    this.#persistEncrypted();
    this.#repo.write(() => this.#repo.saveVaultCredential(cred));
    return this.get(id) ?? cred;
  }

  update(id: string, patch: HostCredentialUpdate): HostCredential {
    const existing = this.#repo.vaultCredential(id);
    if (!existing) throw new SecretVaultError(404, "not_found", "Credential not found");
    rejectClaudeOAuthAsApiKey(existing.kind, patch);
    const currentSecrets = this.#secrets[id] ?? { secrets: {} };
    const nextSecrets: StoredSecretRecord = {
      secrets: patch.secrets ? { ...currentSecrets.secrets, ...patch.secrets } : currentSecrets.secrets,
      headers: patch.headers !== undefined ? { ...patch.headers } : currentSecrets.headers,
      metadata: currentSecrets.metadata,
    };
    const configChanged =
      !isDeepStrictEqual(nextSecrets.secrets, currentSecrets.secrets) ||
      !isDeepStrictEqual(nextSecrets.headers ?? {}, currentSecrets.headers ?? {}) ||
      (patch.provider !== undefined && patch.provider !== existing.provider) ||
      (patch.baseUrl !== undefined && patch.baseUrl !== existing.baseUrl) ||
      (patch.region !== undefined && patch.region !== existing.region);
    const next: HostCredential = {
      ...existing,
      ...(configChanged ? { configRevision: randomUUID() } : {}),
      label: patch.label ?? existing.label,
      provider: patch.provider ?? existing.provider,
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl,
      region: patch.region !== undefined ? patch.region : existing.region,
      headerNames: Object.keys(nextSecrets.headers ?? {}),
      hint: patch.secrets ? maskSecretHint(existing.kind, nextSecrets.secrets, nextSecrets.metadata) : existing.hint,
      verifyStatus: patch.secrets || patch.baseUrl !== undefined ? "unverified" : existing.verifyStatus,
      updatedAt: Date.now(),
    };
    this.#secrets[id] = nextSecrets;
    this.#persistEncrypted();
    this.#repo.write(() => this.#repo.saveVaultCredential(next));
    return this.get(id) ?? next;
  }

  remove(id: string, options?: { force?: boolean }): boolean {
    const existing = this.#repo.vaultCredential(id);
    if (!existing) return false;
    const blockingRefs = this.computeUsageRefs(id, existing).filter((ref) => ref.kind !== "builtin_engine");
    if (blockingRefs.length > 0 && !options?.force) {
      throw new SecretVaultError(
        409,
        "credential_in_use",
        "This credential is still in use; detach references or pass force=true to delete it",
        blockingRefs,
      );
    }
    delete this.#secrets[id];
    this.#persistEncrypted();
    this.#repo.write(() => {
      // Detach bindings that pointed to this credential so nothing dangles
      for (const binding of this.#repo.executorBindings()) {
        if (binding.target.kind === "host_credential" && binding.target.credentialId === id) {
          this.#repo.deleteExecutorBinding(binding.id);
        }
      }
      this.#repo.deleteVaultCredential(id);
    });
    return true;
  }

  async verify(id: string, signal?: AbortSignal): Promise<CredentialVerifyResult> {
    const cred = this.#repo.vaultCredential(id);
    if (!cred) throw new SecretVaultError(404, "not_found", "Credential not found");
    const stored = this.#secrets[id];
    const checkedAt = Date.now();
    const apiKey = stored?.secrets.apiKey ?? stored?.secrets.token ?? stored?.secrets.bearerToken ?? "";
    const headers = stored?.headers ?? {};

    let result: CredentialVerifyResult;
    try {
      const timeout = AbortSignal.timeout(10_000);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const proto = resolveProviderProtocol(cred.provider, cred.kind);
      if (cred.kind === "mcp_secret" || cred.kind === "cloud_iam") {
        result = {
          ok: Boolean(Object.keys(stored?.secrets ?? {}).length),
          status: Object.keys(stored?.secrets ?? {}).length ? "ok" : "invalid",
          message: Object.keys(stored?.secrets ?? {}).length
            ? "Credential is securely stored and ready for runtime injection"
            : "Missing secret payload",
          models: [],
          checkedAt,
        };
      } else if (
        cred.provider === "magpie" &&
        cred.baseUrl &&
        isLocalMagpieEndpoint(cred.baseUrl) &&
        !Object.keys(headers).length
      ) {
        try {
          const models = await verifyLocalMagpieModels(cred.baseUrl, apiKey, sig);
          result = {
            ok: models.length > 0,
            status: models.length ? "ok" : "invalid",
            message: models.length
              ? `Connected to Magpie (${models.length} models)`
              : "Magpie did not return any chat models",
            models,
            checkedAt,
          };
        } catch (error) {
          result = {
            ok: false,
            status: error instanceof AgentError && error.code === "auth_required" ? "invalid" : "unverified",
            message: error instanceof AgentError ? error.message : "Unable to load the local Magpie catalog",
            models: [],
            checkedAt,
          };
        }
      } else if (proto === "anthropic") {
        const base = (resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://api.anthropic.com").replace(
          /\/+$/,
          "",
        );
        const url = /\/v\d+$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        const res = await fetch(url, {
          headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", ...headers },
          signal: sig,
        });
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ id?: string }> };
          const models = (data.data ?? [])
            .map((m) => m.id ?? "")
            .filter(Boolean)
            .slice(0, 30);
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          const txt = await res.text().catch(() => "");
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}: ${txt.slice(0, 160) || res.statusText}`,
            models: [],
            checkedAt,
          };
        }
      } else if (proto === "gemini") {
        const base = (
          resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://generativelanguage.googleapis.com"
        ).replace(/\/+$/, "");
        const url = /\/v1(?:beta)?$/i.test(base)
          ? `${base}/models?key=${encodeURIComponent(apiKey)}`
          : `${base}/v1beta/models?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, { headers, signal: sig });
        if (res.ok) {
          const data = (await res.json()) as { models?: Array<{ name?: string }> };
          const models = (data.models ?? [])
            .map((m) => (m.name ?? "").replace(/^models\//, ""))
            .filter(Boolean)
            .slice(0, 30);
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          const txt = await res.text().catch(() => "");
          result = {
            ok: false,
            status: res.status === 400 || res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}: ${txt.slice(0, 160) || res.statusText}`,
            models: [],
            checkedAt,
          };
        }
      } else if (cred.provider === "github") {
        let base = (cred.baseUrl || "https://api.github.com").trim();
        while (base.endsWith("/")) base = base.slice(0, -1);
        let isPublicGitHubApi = false;
        try {
          isPublicGitHubApi = new URL(base).hostname.toLowerCase() === "api.github.com";
        } catch {
          isPublicGitHubApi = false;
        }
        const url = isPublicGitHubApi || base.endsWith("/api/v3") ? `${base}/user` : `${base}/api/v3/user`;
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "ramulus-host",
            ...headers,
          },
          signal: sig,
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as { login?: string };
          result = {
            ok: true,
            status: "ok",
            message: data.login ? `Connected as GitHub user ${data.login}` : "Connected to GitHub API",
            models: [],
            checkedAt,
          };
        } else {
          const txt = await res.text().catch(() => "");
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}: ${txt.slice(0, 160) || res.statusText}`,
            models: [],
            checkedAt,
          };
        }
      } else if (!cred.baseUrl && proto === "native") {
        // Never send third-party CLI tokens (Qoder / Devin) to OpenAI's endpoint.
        result = {
          ok: Boolean(apiKey),
          status: apiKey ? "unverified" : "invalid",
          message: apiKey
            ? "Stored encrypted in Host Vault (provider has no public /models probe endpoint)"
            : "Missing API key",
          models: [],
          checkedAt,
        };
      } else {
        // OpenAI & all OpenAI-compatible providers (DeepSeek / OpenRouter / Kimi / Zhipu / Qwen / MiniMax / SiliconFlow / Volcengine / xAI / Mistral / Groq / Together / Fireworks / Magpie / Ollama / LM Studio / custom gateway)
        const base = (resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://api.openai.com/v1").replace(
          /\/+$/,
          "",
        );
        const url = /\/v\d+(?:alpha|beta)?$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        const res = await fetch(url, {
          headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...headers },
          signal: sig,
        });
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ id?: string }> };
          const models = (data.data ?? [])
            .map((m) => m.id ?? "")
            .filter(Boolean)
            .slice(0, 40);
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          const txt = await res.text().catch(() => "");
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}: ${txt.slice(0, 160) || res.statusText}`,
            models: [],
            checkedAt,
          };
        }
      }
    } catch (error) {
      result = {
        ok: false,
        status: "unverified",
        message: error instanceof Error ? error.message : String(error),
        models: [],
        checkedAt,
      };
    }

    this.#repo.write(() => {
      const current = this.#repo.vaultCredential(id);
      if (!current || current.configRevision !== cred.configRevision) return;
      this.#repo.saveVaultCredential({
        ...current,
        verifyStatus: result.status,
        lastVerifiedAt: checkedAt,
        lastVerifyError: result.ok ? null : result.message,
        updatedAt: checkedAt,
      });
    });
    return result;
  }
}
