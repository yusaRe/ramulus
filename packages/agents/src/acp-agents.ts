// Additional ACP v1 Agents with native login probes,
// accurate auth methods, and zero fake-ready states.
import { access, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AccountSummary,
  type AuthMethodDescriptor,
  type ExecutorAuthInfo,
  type ModelEffortOptions,
  type RateLimitSummary,
  resolveProviderBaseUrl,
  sortByExecutorOrder,
} from "@ramulus/core";
import stripJsonComments from "strip-json-comments";
import { type AcpAgentConfig, buildDefaultAcpAuthMethods } from "./acp.ts";
import { normalizeEffortOptions } from "./internal/acp-catalog.ts";
import {
  AGY_API_KEY_MODE_ENV,
  agyUsesFileStore,
  isolateAgyDiscovery,
  isolateClineDiscovery,
  isolateCodebuddyDiscovery,
  isolateCopilotDiscovery,
  isolateDevinDiscovery,
  isolateDroidDiscovery,
  isolateDshDiscovery,
  isolateGooseDiscovery,
  isolateGrokDiscovery,
  isolateHermesDiscovery,
  isolateKiloDiscovery,
  isolateKimiDiscovery,
  isolateKiroDiscovery,
  isolateMiniMaxDiscovery,
  isolateOmpDiscovery,
  isolateQoderDiscovery,
  parseAgyDirArgs,
  sanitizeAgyChildEnv,
} from "./internal/acp-discovery.ts";
import { MAGPIE_ACP_URL_ENV } from "./internal/acp-magpie.ts";
import { arr, type JsonObject, num, obj, str } from "./internal/json.ts";
import { mergeOpenCodePermissionConfig } from "./internal/library.ts";
import {
  detectClineGateway,
  isLoopbackUrl,
  isMeaningfulGatewaySecret,
  parseOmpDefaultProvider,
  parseOmpModelsYamlProviders,
  readCodebuddySharedAuthSessionSync,
  readGooseCustomProviders,
} from "./internal/native-gateways.ts";
import type { ProbeLoginReport } from "./internal/probe.ts";
import { runCommand, signalAgentGroup, spawnAgentProcess } from "./internal/process.ts";

const DEVIN_EFFORT_SUFFIX_RE =
  /^-(off|none|minimal|low|medium|high|xhigh|max|ultra)(?:-(lightning|fast|priority))?(?:-(?:1m|200k))?$/i;
const DEVIN_BARE_SPEED_SUFFIX_RE = /^-(lightning|fast|priority)(?:-(?:1m|200k))?$/i;
const DEVIN_FUSION_UID_RE =
  /^fusion-(.+)-(off|none|minimal|low|medium|high|xhigh|max|ultra)(?:-(fast|priority|lightning))?-sidekick-(.+)$/i;
const DEVIN_LABEL_EFFORT_RE =
  /^(?:no\s+thinking|off|none|minimal|low|medium|high|xhigh|max|ultra)(?:\s+(?:thinking|1m|200k))?$/i;

function extractDevinLabelEffort(familyLabel: string, variantLabel: string): string | null {
  const fNorm = familyLabel.trim().toLowerCase();
  const vNorm = variantLabel.trim().toLowerCase();
  if (!fNorm || !vNorm.startsWith(`${fNorm} `)) return null;
  let rem = vNorm.slice(fNorm.length).trim();
  rem = rem
    .replace(/\b(?:ultrafast|fast|priority|lightning)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  rem = rem.replace(/\s+(?:1m|200k)$/i, "").trim();
  if (!rem || !DEVIN_LABEL_EFFORT_RE.test(rem)) return null;
  if (/^no\s+thinking$/i.test(rem)) return "off";
  const token = rem.split(/\s+/)[0];
  return token ? token.toLowerCase() : null;
}

/**
 * Parses `devin models list --format json` into a `model_uid -> { efforts, defaultEffort, supportsFast }`
 * map using exact `family_uid`-prefix remainder matching (handling dot-vs-hyphen prefixes like
 * `claude-opus-4.7`, bare-variant labels like `GLM-5.2 High` / `SWE-1.7 Max`, and `fusion-*`
 * main+sidekick buckets) so model names like `qwen3-max` never false-match.
 */
export function parseDevinModelsCatalogEfforts(rawJson: string): Record<string, ModelEffortOptions> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  const families = arr(obj(parsed).families);
  if (families.length === 0) return null;
  const result: Record<string, ModelEffortOptions> = {};
  for (const rawFam of families) {
    const fam = obj(rawFam);
    const rawFamilyUid = str(fam.family_uid).trim().toLowerCase();
    const familyLabel = str(fam.family_label).trim();
    const variants = arr(fam.variants)
      .map((v) => {
        const rec = obj(v);
        return { uid: str(rec.model_uid).trim(), label: str(rec.label).trim() };
      })
      .filter((v) => Boolean(v.uid));
    if (variants.length === 0) continue;

    // Special case: Devin's `fusion` family packs many `(mainModel, sidekick)` pairs under one family.
    // Group by `(mainModel, sidekickBase)` so each fusion pair gets its own exact effort & Fast matrix.
    if (rawFamilyUid === "fusion") {
      const buckets = new Map<
        string,
        { entries: Array<{ uid: string; effort: string }>; efforts: string[]; supportsFast: boolean }
      >();
      const unmatched: string[] = [];
      for (const { uid } of variants) {
        const m = DEVIN_FUSION_UID_RE.exec(uid);
        if (!m?.[1] || !m[2] || !m[4]) {
          unmatched.push(uid);
          continue;
        }
        const mainModel = m[1].toLowerCase();
        const effort = m[2].toLowerCase();
        const hasFast = Boolean(m[3]);
        const sidekickBase = m[4].toLowerCase().replace(/-(?:fast|priority|lightning)$/i, "");
        const bucketKey = `${mainModel}::${sidekickBase}`;
        let bucket = buckets.get(bucketKey);
        if (!bucket) {
          bucket = { entries: [], efforts: [], supportsFast: false };
          buckets.set(bucketKey, bucket);
        }
        bucket.entries.push({ uid, effort });
        bucket.efforts.push(effort);
        if (hasFast) bucket.supportsFast = true;
      }
      for (const bucket of buckets.values()) {
        const normalized = normalizeEffortOptions(bucket.efforts, null);
        const supportsFast = bucket.supportsFast || normalized.supportsFast;
        for (const { uid, effort } of bucket.entries) {
          const canonicalVariant = normalizeEffortOptions([effort], null).efforts[0] ?? null;
          const defaultEffort =
            canonicalVariant && normalized.efforts.includes(canonicalVariant)
              ? canonicalVariant
              : (normalized.efforts[0] ?? null);
          result[uid] = {
            efforts: normalized.efforts,
            defaultEffort: normalized.efforts.length > 0 ? defaultEffort : null,
            supportsFast,
          };
        }
      }
      for (const uid of unmatched) {
        result[uid] = { efforts: [], defaultEffort: null, supportsFast: false };
      }
      continue;
    }

    const familyPrefixes = rawFamilyUid ? [...new Set([rawFamilyUid, rawFamilyUid.replace(/\./g, "-")])] : [];
    const extractedEfforts: string[] = [];
    const uidEffortMap = new Map<string, string | null>();
    let familySupportsFast = false;
    for (const { uid, label } of variants) {
      const lowerUid = uid.toLowerCase();
      let matchedEffort: string | null = null;
      const prefix = familyPrefixes.find((p) => lowerUid === p || lowerUid.startsWith(`${p}-`));
      if (prefix) {
        const remainder = lowerUid.slice(prefix.length);
        if (remainder) {
          const m = DEVIN_EFFORT_SUFFIX_RE.exec(remainder);
          if (m?.[1]) {
            matchedEffort = m[1].toLowerCase();
            extractedEfforts.push(matchedEffort);
            if (m[2]) familySupportsFast = true;
          } else if (DEVIN_BARE_SPEED_SUFFIX_RE.test(remainder)) {
            familySupportsFast = true;
          } else if (/^-(?:1m|200k)$/i.test(remainder)) {
            const fromLabel = extractDevinLabelEffort(familyLabel, label);
            if (fromLabel) {
              matchedEffort = fromLabel;
              extractedEfforts.push(fromLabel);
            }
          }
        } else {
          const fromLabel = extractDevinLabelEffort(familyLabel, label);
          if (fromLabel) {
            matchedEffort = fromLabel;
            extractedEfforts.push(fromLabel);
          }
        }
      }
      uidEffortMap.set(uid, matchedEffort);
    }

    const normalized = normalizeEffortOptions(extractedEfforts, null);
    const supportsFast = familySupportsFast || normalized.supportsFast;
    for (const [uid, variantEffort] of uidEffortMap.entries()) {
      const canonicalVariant = variantEffort
        ? (normalizeEffortOptions([variantEffort], null).efforts[0] ?? null)
        : null;
      const defaultEffort =
        canonicalVariant && normalized.efforts.includes(canonicalVariant)
          ? canonicalVariant
          : (normalized.efforts[0] ?? null);
      result[uid] = {
        efforts: normalized.efforts,
        defaultEffort: normalized.efforts.length > 0 ? defaultEffort : null,
        supportsFast,
      };
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

async function enrichDevinCatalogEfforts(
  binary: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  extraArgs?: readonly string[],
): Promise<Record<string, ModelEffortOptions> | null> {
  const res = await runCommand(binary, [...(extraArgs ?? []), "models", "list", "--format", "json"], {
    env,
    timeoutMs: 12_000,
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.stdout.trim()) return null;
  return parseDevinModelsCatalogEfforts(res.stdout);
}

async function resolveHermesSessionModel(env: NodeJS.ProcessEnv): Promise<{ id: string; label: string } | null> {
  const hermesHome = env.HERMES_HOME?.trim() || join(env.HOME || homedir(), ".hermes");
  const cfgYaml =
    (await readTextFile(join(hermesHome, "config.yaml"))) ?? (await readTextFile(join(hermesHome, "config.yml")));
  if (!cfgYaml) return null;
  const provider = cfgYaml.match(/^\s*provider:\s*["']?([^"'\s#]+)["']?/m)?.[1]?.trim();
  const model = cfgYaml.match(/^\s*default:\s*["']?([^"'\s#]+)["']?/m)?.[1]?.trim();
  if (provider && model) {
    return { id: `${provider.toLowerCase()}:${model}`, label: `${provider.toLowerCase()} · ${model}` };
  }
  if (model) {
    return { id: model, label: model };
  }
  return null;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function nonEmptyFileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function readJsonFile(path: string): Promise<unknown | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(stripJsonComments(raw)) as unknown;
  } catch {
    return null;
  }
}

async function readTextFile(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Runs a CLI command expected to print a single JSON object to stdout, settling immediately
 * once stdout parses as valid JSON (handles CLIs like `qodercli status -o json` that leave
 * background handles open after emitting JSON).
 */
async function runJsonStatusCommand(
  binary: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
): Promise<{ parsed: JsonObject | null; stdout: string; stderr: string; ok: boolean }> {
  if (options.signal?.aborted) return { parsed: null, stdout: "", stderr: "", ok: false };
  return new Promise((done) => {
    const child = spawnAgentProcess(binary, args, options, false);
    let stdout = "";
    let stderr = "";
    let settled = false;

    const killTree = (sig: NodeJS.Signals = "SIGTERM") => {
      signalAgentGroup(child, sig);
      if (sig === "SIGTERM") {
        setTimeout(() => killTree("SIGKILL"), 250).unref?.();
      }
    };

    const finish = (parsed: JsonObject | null, ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      done({ parsed, stdout, stderr, ok });
    };

    const parseObjectJson = (text: string): JsonObject | null => {
      try {
        const value = JSON.parse(text) as unknown;
        return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
      } catch {
        return null;
      }
    };

    const tryParseJson = (): JsonObject | null => {
      const trimmed = stdout.trim();
      if (!trimmed) return null;
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const direct = parseObjectJson(trimmed);
        if (direct) return direct;
      }
      const firstBrace = trimmed.indexOf("{");
      const lastBrace = trimmed.lastIndexOf("}");
      if (firstBrace < 0 || lastBrace <= firstBrace) return null;
      const sliced = parseObjectJson(trimmed.slice(firstBrace, lastBrace + 1));
      if (sliced) return sliced;
      for (
        let idx = trimmed.indexOf("\n{", firstBrace);
        idx >= 0 && idx < lastBrace;
        idx = trimmed.indexOf("\n{", idx + 1)
      ) {
        const candidate = parseObjectJson(trimmed.slice(idx + 1, lastBrace + 1));
        if (candidate) return candidate;
      }
      return null;
    };

    const onAbort = () => {
      killTree();
      finish(null, false);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      const parsed = tryParseJson();
      killTree();
      finish(parsed, parsed !== null);
    }, options.timeoutMs ?? 6_000);
    timer.unref?.();

    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout = (stdout + chunk).slice(-256 * 1024);
      if (chunk.includes("}")) {
        const parsed = tryParseJson();
        if (parsed) {
          killTree();
          finish(parsed, true);
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
    });
    child.once("error", () => finish(null, false));
    child.once("close", (code) => {
      const parsed = tryParseJson();
      finish(parsed, code === 0 || parsed !== null);
    });
  });
}

/** Reads active provider credentials from Oh My Pi's SQLite store without modifying the file. */
async function readOmpSqliteProviders(dbPath: string): Promise<Array<{ provider: string; type: string }>> {
  if (!(await nonEmptyFileExists(dbPath))) return [];
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT DISTINCT provider, credential_type FROM auth_credentials WHERE disabled_cause IS NULL LIMIT 24",
        )
        .all() as Array<{ provider?: unknown; credential_type?: unknown }>;
      return rows
        .map((row) => ({
          provider: typeof row.provider === "string" ? row.provider.trim() : "",
          type: typeof row.credential_type === "string" ? row.credential_type.trim() : "",
        }))
        .filter((row) => Boolean(row.provider));
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** Extracts top-level provider names nested under a `providers:` block in a YAML file (non-secret). */
function parseYamlProviderNames(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  const providers: string[] = [];
  let inProviders = false;
  let providersIndent = -1;
  let childIndent = -1;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (!inProviders) {
      if (/^providers\s*:\s*$/.test(trimmed)) {
        inProviders = true;
        providersIndent = indent;
        childIndent = -1;
      }
      continue;
    }
    if (indent <= providersIndent) {
      inProviders = false;
      if (/^providers\s*:\s*$/.test(trimmed)) {
        inProviders = true;
        providersIndent = indent;
        childIndent = -1;
      }
      continue;
    }
    if (childIndent === -1) childIndent = indent;
    if (indent === childIndent) {
      const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*:/);
      if (match?.[1] && !providers.includes(match[1])) providers.push(match[1]);
    }
  }
  return providers;
}

const CREDENTIAL_KEY_RE =
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|oauth[_-]?token|id[_-]?token|session[_-]?token|client[_-]?secret|api[_-]?secret|^(?:token|secret|password|credential|credentials)|[_-](?:token|secret|password|credential))$/i;

function isMeaningfulCredentialValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^(?:null|~|none|undefined)$/i.test(trimmed)) return false;
  if (/^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|env:[A-Za-z_][A-Za-z0-9_]*)$/.test(trimmed)) return false;
  return true;
}

function hasNonEmptyValue(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.values(value as Record<string, unknown>).some(hasNonEmptyValue);
  return false;
}

async function hasNonEmptyJsonSecrets(path: string): Promise<boolean> {
  const raw = await readTextFile(path);
  if (!raw || !raw.trim()) return false;
  try {
    const parsed = JSON.parse(stripJsonComments(raw)) as unknown;
    return hasNonEmptyValue(parsed);
  } catch {
    // Non-JSON encrypted/opaque secret files still count when non-empty.
    return true;
  }
}

function jsonObjectHasCredential(value: unknown, depth = 0): boolean {
  if (depth > 4 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => jsonObjectHasCredential(item, depth + 1));
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (CREDENTIAL_KEY_RE.test(key)) {
      if (isMeaningfulCredentialValue(val)) return true;
      if (val && typeof val === "object" && !Array.isArray(val)) {
        if (Object.values(val as Record<string, unknown>).some((nested) => isMeaningfulCredentialValue(nested))) {
          return true;
        }
      }
    }
    if (val && typeof val === "object" && jsonObjectHasCredential(val, depth + 1)) return true;
  }
  return false;
}

function yamlHasInlineCredential(raw: string): boolean {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(trimmed);
    if (!match?.[1] || !match[2]) continue;
    if (!CREDENTIAL_KEY_RE.test(match[1])) continue;
    const rawVal = match[2].trim();
    const val =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal.replace(/\s+#.*$/, "");
    if (isMeaningfulCredentialValue(val)) return true;
  }
  return false;
}

function hasYamlKeyValue(raw: string | null): boolean {
  if (!raw) return false;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "{}" || trimmed === "---") continue;
    const match = /^[A-Za-z0-9_.-]+\s*:\s*(.+)$/.exec(trimmed);
    if (!match?.[1]) continue;
    const rawVal = match[1].trim();
    const val =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal.replace(/\s+#.*$/, "");
    if (val.length > 0 && !/^(?:null|~|\{\}|\[\])$/i.test(val)) return true;
  }
  return false;
}

function parseFlagValue(extraArgs: readonly string[] | undefined, flag: string): string | null {
  if (!extraArgs?.length) return null;
  for (let i = 0; i < extraArgs.length; i++) {
    const arg = extraArgs[i];
    if (arg === flag && i + 1 < extraArgs.length) {
      return extraArgs[i + 1]?.trim() || null;
    }
    if (arg?.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1).trim() || null;
    }
  }
  return null;
}

interface KimiTomlProviderInfo {
  id: string;
  hasApiKey: boolean;
  hasEnvKey: boolean;
  baseUrl: string | null;
  oauthStorage: string | null;
}

function parseKimiConfigTomlProviders(toml: string, env: NodeJS.ProcessEnv = {}): KimiTomlProviderInfo[] {
  const providers: KimiTomlProviderInfo[] = [];
  const byId = new Map<string, KimiTomlProviderInfo>();
  let current: KimiTomlProviderInfo | null = null;
  let inOauthSubtable = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const provMatch = /^\[providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_:-]+))\]\s*(?:#.*)?$/.exec(line);
      if (provMatch) {
        const rawId = (provMatch[1] ?? provMatch[2] ?? provMatch[3] ?? "").trim();
        if (rawId) {
          let entry = byId.get(rawId);
          if (!entry) {
            entry = { id: rawId, hasApiKey: false, hasEnvKey: false, baseUrl: null, oauthStorage: null };
            byId.set(rawId, entry);
            providers.push(entry);
          }
          current = entry;
          inOauthSubtable = false;
          continue;
        }
      }
      const oauthMatch = /^\[providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_:-]+))\.oauth\]\s*(?:#.*)?$/.exec(line);
      if (oauthMatch) {
        const rawId = (oauthMatch[1] ?? oauthMatch[2] ?? oauthMatch[3] ?? "").trim();
        current = rawId ? (byId.get(rawId) ?? null) : null;
        inOauthSubtable = current !== null;
        continue;
      }
      current = null;
      inOauthSubtable = false;
      continue;
    }
    if (!current) continue;
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv?.[1] || !kv[2]) continue;
    const key = kv[1];
    const rawVal = kv[2].trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1)
        : rawVal.replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "");
    if (inOauthSubtable) {
      if (key === "storage" && unquoted.trim()) current.oauthStorage = unquoted.trim().toLowerCase();
      continue;
    }
    if (/^(?:api_key_env|apiKeyEnv|env_key)$/i.test(key) && unquoted.trim()) {
      if (isMeaningfulCredentialValue(env[unquoted.trim()] ?? "")) {
        current.hasEnvKey = true;
      }
    } else if (CREDENTIAL_KEY_RE.test(key) && isMeaningfulCredentialValue(unquoted)) {
      current.hasApiKey = true;
    } else if (/^(?:base_url|baseUrl)$/i.test(key) && unquoted.trim()) {
      current.baseUrl = unquoted.trim();
    } else if (key === "oauth") {
      const storageMatch = /storage\s*=\s*["']([^"']+)["']/.exec(rawVal);
      if (storageMatch?.[1]) current.oauthStorage = storageMatch[1].trim().toLowerCase();
    }
  }
  return providers;
}

function makeAuth(
  topology: "single-account" | "multi-provider",
  state: ExecutorAuthInfo["state"],
  accounts: AccountSummary[],
  methods: AuthMethodDescriptor[],
  manualCommand: string | null,
  canLogout = false,
): ExecutorAuthInfo {
  return {
    topology,
    state,
    accounts,
    activeAccountId: accounts[0]?.id ?? null,
    canSwitchAccount: false,
    canLogout: canLogout && state === "authenticated",
    supportsIsolatedProfiles: true,
    methods,
    manualCommand,
    lastCheckedAt: Date.now(),
  };
}

const MULTI_PROVIDER_OPTIONS = [
  { value: "openrouter", label: "OpenRouter" },
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI / Compatible Gateway" },
  { value: "google", label: "Google Gemini" },
  { value: "deepseek", label: "DeepSeek" },
];

const copilotMethods: AuthMethodDescriptor[] = [
  {
    id: "copilot_device_code",
    channel: "cli_device_code",
    label: "GitHub Device Code Sign-In",
    description: "Generate a one-time GitHub device code (`copilot login --device-code`) to authorize in any browser.",
    provider: "github",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: true,
    fields: [
      {
        key: "host",
        label: "GitHub Host (optional, for GHE)",
        kind: "text",
        required: false,
        placeholder: "github.com",
      },
    ],
  },
  {
    id: "copilot_web",
    channel: "auth_pty",
    label: "GitHub Browser OAuth (copilot login --web-flow)",
    description: "Sign in via GitHub's web OAuth flow on a local Host.",
    provider: "github",
    remoteCompatible: false,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "host",
        label: "GitHub Host (optional, for GHE)",
        kind: "text",
        required: false,
        placeholder: "github.com",
      },
    ],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "GitHub Token (COPILOT_GITHUB_TOKEN)",
    description: "Store a GitHub Personal Access Token encrypted in the Host secret vault.",
    provider: "github",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "apiKey",
        label: "GitHub Token",
        kind: "secret",
        required: true,
        placeholder: "gho_... / github_pat_...",
      },
    ],
  },
];

const clineMethods = buildDefaultAcpAuthMethods("cline", "Cline", "cline auth", {
  provider: "openrouter",
  label: "Provider API Key",
  baseUrl: true,
  providerOptions: MULTI_PROVIDER_OPTIONS,
  ptyFields: [
    {
      key: "provider",
      label: "Provider (optional, leave empty for interactive menu)",
      kind: "text",
      required: false,
      placeholder: "openrouter / anthropic / openai",
    },
  ],
});

const grokMethods: AuthMethodDescriptor[] = [
  {
    id: "grok_oauth",
    channel: "auth_pty",
    label: "Grok Browser Sign-In (grok login --oauth)",
    description: "Sign in to your Grok / SpaceXSI account in your browser via a managed terminal.",
    provider: "xai",
    remoteCompatible: false,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [],
  },
  {
    id: "grok_device_code",
    channel: "cli_device_code",
    label: "Grok Device Code Sign-In (Remote / Headless)",
    description: "Generate a one-time device code (`grok login --device-auth`) to authorize in any browser.",
    provider: "xai",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: true,
    fields: [],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "xAI / Gateway API Key (XAI_API_KEY)",
    description: "Store an xAI API key or OpenAI-compatible gateway key encrypted in the Host secret vault.",
    provider: "xai",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [
      {
        key: "provider",
        label: "Provider",
        kind: "select",
        required: true,
        options: [
          { value: "xai", label: "xAI (Grok)" },
          { value: "magpie", label: "Magpie Gateway" },
          { value: "openai-compatible", label: "OpenAI-Compatible Gateway" },
        ],
      },
      { key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "xai-..." },
      {
        key: "baseUrl",
        label: "Custom Models Base URL (optional)",
        kind: "url",
        required: false,
        placeholder: "https://api.x.ai/v1",
      },
    ],
  },
];

const qoderMethods = buildDefaultAcpAuthMethods("qoder", "Qoder", "qodercli login", {
  provider: "qoder",
  label: "Qoder API Key",
});

const gooseMethods = buildDefaultAcpAuthMethods("goose", "Goose", "goose configure", {
  provider: "openai",
  label: "Provider API Key",
  baseUrl: true,
  providerOptions: [
    { value: "openai", label: "OpenAI / Compatible Gateway" },
    { value: "anthropic", label: "Anthropic" },
    { value: "google", label: "Google Gemini" },
    { value: "openrouter", label: "OpenRouter" },
  ],
});

const ompMethods = buildDefaultAcpAuthMethods("omp", "Oh My Pi", "omp login", {
  provider: "anthropic",
  label: "Provider API Key",
  baseUrl: true,
  providerOptions: [
    { value: "anthropic", label: "Anthropic" },
    { value: "openai", label: "OpenAI / Compatible Gateway" },
    { value: "openrouter", label: "OpenRouter" },
    { value: "google", label: "Google Gemini" },
  ],
});

const dshMethods = buildDefaultAcpAuthMethods("deepseek-harness", "DeepSeek Harness", "dsh", {
  provider: "deepseek",
  label: "DeepSeek API Key (DEEPSEEK_API_KEY)",
  placeholder: "sk-...",
  baseUrl: true,
  recommendedForLocal: true,
  recommendedForRemote: true,
});

const devinMethods: AuthMethodDescriptor[] = [
  {
    id: "auth_pty",
    channel: "auth_pty",
    label: "Devin Browser Sign-In (devin auth login)",
    description: "Run the official Devin CLI login flow in a managed terminal.",
    provider: "devin",
    remoteCompatible: false,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [],
  },
  {
    id: "devin_manual_token",
    channel: "auth_pty",
    label: "Devin Manual Token Sign-In (Remote / Headless)",
    description: "Run `devin auth login --force-manual-token-flow` without requiring a localhost redirect.",
    provider: "devin",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: true,
    fields: [],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "Devin API Key (DEVIN_API_KEY)",
    description: "Store a Devin API key encrypted in the Host secret vault.",
    provider: "devin",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [{ key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "apk_..." }],
  },
];

const agyMethods = buildDefaultAcpAuthMethods("agy", "Antigravity", "agy acp --login", {
  provider: "google",
  label: "Gemini API Key",
  placeholder: "AIza...",
  baseUrl: true,
});

const kiroMethods: AuthMethodDescriptor[] = [
  {
    id: "auth_pty",
    channel: "auth_pty",
    label: "Kiro Browser Sign-In (kiro-cli login)",
    description: "Sign in with AWS Builder ID, IAM Identity Center, GitHub, or Google in a managed terminal.",
    provider: "kiro",
    remoteCompatible: false,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [],
  },
  {
    id: "kiro_device_code",
    channel: "auth_pty",
    label: "Kiro Device Code Sign-In (Remote / Headless)",
    description: "Run `kiro-cli login --use-device-flow` for browser-less or remote sign-in.",
    provider: "kiro",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: true,
    fields: [],
  },
  {
    id: "api_key",
    channel: "api_key",
    label: "Kiro API Key (KIRO_API_KEY)",
    description: "Store a Kiro API key encrypted in the Host secret vault.",
    provider: "kiro",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [{ key: "apiKey", label: "API Key", kind: "secret", required: true, placeholder: "..." }],
  },
];

const kimiMethods: AuthMethodDescriptor[] = [
  {
    id: "auth_pty",
    channel: "auth_pty",
    label: "Kimi Account Sign-In (kimi login)",
    description: "Sign in with your Kimi account via RFC 8628 device-code flow in a managed terminal.",
    provider: "kimi",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: true,
    fields: [
      {
        key: "region",
        label: "Region (optional)",
        kind: "select",
        required: false,
        defaultValue: "",
        options: [
          { value: "", label: "Default" },
          { value: "mainland-cn", label: "Mainland China (kimi.com)" },
          { value: "global", label: "Global (kimi.ai)" },
        ],
      },
    ],
  },
  ...buildDefaultAcpAuthMethods("kimi", "Kimi Code", null, {
    provider: "kimi",
    label: "Kimi / Provider API Key",
    placeholder: "sk-...",
    baseUrl: true,
    providerOptions: [{ value: "kimi", label: "Kimi (Moonshot)" }, ...MULTI_PROVIDER_OPTIONS],
  }),
];

const codebuddyMethods = buildDefaultAcpAuthMethods("codebuddy", "CodeBuddy", "codebuddy", {
  provider: "codebuddy",
  label: "CodeBuddy API Key (CODEBUDDY_API_KEY)",
  placeholder: "...",
  baseUrl: true,
});

const hermesMethods: AuthMethodDescriptor[] = [
  {
    id: "hermes_portal",
    channel: "auth_pty",
    label: "Nous Portal Sign-In (hermes setup --portal)",
    description: "Sign in via Nous Portal OAuth for model routing and built-in tool gateways.",
    provider: "nous",
    remoteCompatible: true,
    recommendedForLocal: true,
    recommendedForRemote: false,
    fields: [],
  },
  {
    id: "auth_pty",
    channel: "auth_pty",
    label: "Interactive Setup (hermes setup)",
    description: "Run the interactive Hermes provider & gateway setup wizard in a managed terminal.",
    provider: "openrouter",
    remoteCompatible: true,
    recommendedForLocal: false,
    recommendedForRemote: false,
    fields: [],
  },
  ...buildDefaultAcpAuthMethods("hermes", "Hermes Agent", null, {
    provider: "openrouter",
    label: "Provider API Key",
    placeholder: "sk-...",
    baseUrl: true,
    recommendedForRemote: true,
    providerOptions: [
      { value: "openrouter", label: "OpenRouter" },
      { value: "nous", label: "Nous Portal" },
      { value: "anthropic", label: "Anthropic" },
      { value: "openai", label: "OpenAI / Compatible Gateway" },
      { value: "google", label: "Google Gemini" },
      { value: "deepseek", label: "DeepSeek" },
    ],
  }),
];

async function dirHasFiles(path: string): Promise<boolean> {
  try {
    const entries = await readdir(path);
    return entries.some((name) => !name.startsWith("."));
  } catch {
    return false;
  }
}

function parseKimiProviderList(stdout: string): Array<{ id: string; type: string; models: number; source: string }> {
  const results: Array<{ id: string; type: string; models: number; source: string }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^default model:/i.test(line) || /^no providers/i.test(line)) continue;
    const match = /^(\S+)\s+type=(\S+)(?:\s+models=(\d+))?(?:\s+source=(\S+))?/i.exec(line);
    if (!match?.[1]) continue;
    results.push({
      id: match[1],
      type: match[2] ?? "kimi",
      models: match[3] ? Number.parseInt(match[3], 10) : 0,
      source: match[4] ?? "inline",
    });
  }
  return results;
}

function parseDotEnvSecretProviders(text: string): string[] {
  const providers: string[] = [];
  const mapping: Array<[RegExp, string]> = [
    [/^OPENROUTER_API_KEY\s*=\s*.+/, "openrouter"],
    [/^NOUS_API_KEY\s*=\s*.+/, "nous"],
    [/^ANTHROPIC_API_KEY\s*=\s*.+/, "anthropic"],
    [/^OPENAI_API_KEY\s*=\s*.+/, "openai"],
    [/^GEMINI_API_KEY\s*=\s*.+/, "google"],
    [/^GOOGLE_API_KEY\s*=\s*.+/, "google"],
    [/^DEEPSEEK_API_KEY\s*=\s*.+/, "deepseek"],
  ];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let matched = false;
    for (const [re, name] of mapping) {
      if (re.test(line)) {
        if (!providers.includes(name)) providers.push(name);
        matched = true;
        break;
      }
    }
    if (!matched && /^[A-Z][A-Z0-9_]*_(?:API_KEY|TOKEN)\s*=\s*\S+/.test(line)) {
      const key = line.split("=")[0]?.trim() ?? "";
      const name = key.replace(/_(?:API_KEY|TOKEN)$/, "").toLowerCase();
      if (name && !providers.includes(name)) providers.push(name);
    }
  }
  return providers;
}

function parseIsoTimestampMs(raw: string): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.trunc(parsed);
}

/**
 * Parses `agy usage --json` output into a normalized `RateLimitSummary`.
 * Converts `remaining_fraction` (0..1) into `usedPercent` (0..100), preserves per-model-group headings,
 * and strips epoch-zero (`1970-01-01T00:00:00Z`) placeholder reset timestamps.
 */
export function parseAgyUsageOutput(raw: JsonObject | null, now = Date.now()): RateLimitSummary | null {
  if (!raw) return null;
  const commandData = obj(obj(raw.command).data);
  const rawGroups = arr(commandData.groups ?? raw.groups);
  if (rawGroups.length === 0) return null;

  const windows: RateLimitSummary["windows"] = [];
  const groupExhausted: boolean[] = [];

  for (let gIdx = 0; gIdx < rawGroups.length; gIdx++) {
    const group = obj(rawGroups[gIdx]);
    const groupName = str(group.name) || null;
    const buckets = arr(group.buckets);
    let anyBucket = false;
    let thisGroupExhausted = false;
    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
      const bucket = obj(buckets[bIdx]);
      const rem = num(bucket.remaining_fraction ?? bucket.remainingFraction);
      const usedFrac = num(bucket.used_fraction ?? bucket.usedFraction);
      let usedPercent: number | null = null;
      if (rem !== null) {
        const clampedRem = Math.max(0, Math.min(1, rem));
        usedPercent = Math.round((1 - clampedRem) * 1000) / 10;
      } else if (usedFrac !== null) {
        usedPercent = Math.round(Math.max(0, Math.min(1, usedFrac)) * 1000) / 10;
      }
      if (usedPercent === null) continue;
      anyBucket = true;
      if (usedPercent >= 100) thisGroupExhausted = true;
      const winKind = str(bucket.window).toLowerCase();
      const label =
        winKind === "5h"
          ? "5-hour window"
          : winKind === "weekly" || winKind === "7d"
            ? "7-day window"
            : str(bucket.name) || str(bucket.id) || "Quota window";
      const resetsAt = parseIsoTimestampMs(str(bucket.reset_time) || str(bucket.resetTime));
      windows.push({
        id: str(bucket.id) || `agy-${gIdx}-${bIdx}`,
        label,
        ...(groupName ? { group: groupName } : {}),
        usedPercent: Math.max(0, Math.min(100, usedPercent)),
        resetsAt,
      });
    }
    if (anyBucket) groupExhausted.push(thisGroupExhausted);
  }

  if (windows.length === 0) return null;
  const allGroupsExhausted = groupExhausted.length > 0 && groupExhausted.every(Boolean);
  return {
    ordinaryUsageAllowed: !allGroupsExhausted,
    windows,
    spendControlReached: null,
    updatedAt: now,
  };
}

function parseDevinStatusText(text: string): {
  name: string | null;
  email: string | null;
  tier: string | null;
  plan: string | null;
  teamId: string | null;
} {
  const field = (label: string): string | null => {
    const re = new RegExp(`^\\s*${label}\\s*:\\s*(.+)$`, "im");
    const m = re.exec(text);
    const val = m?.[1]?.trim() ?? "";
    return val || null;
  };
  const email = field("Email") ?? text.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/)?.[0] ?? null;
  return {
    name: field("Name"),
    email,
    tier: field("Tier"),
    plan: field("Plan"),
    teamId: field("Team ID"),
  };
}

function magpieMethod(key?: "apiKey" | "factoryApiKey"): AuthMethodDescriptor {
  return {
    id: "magpie_gateway",
    channel: "api_key",
    provider: "magpie",
    label: "Magpie",
    description: "Use the local Magpie model catalog.",
    recommendedForLocal: false,
    recommendedForRemote: false,
    remoteCompatible: true,
    fields: [
      {
        key: "baseUrl",
        label: "Magpie URL",
        kind: "url",
        required: true,
        defaultValue: resolveProviderBaseUrl("magpie") ?? "",
      },
      ...(key
        ? [
            {
              key,
              label: key === "factoryApiKey" ? "Factory API Key" : "Gateway key",
              ...(key === "factoryApiKey" ? { placeholder: "fk-…" } : {}),
              kind: "secret" as const,
              required: false,
            },
          ]
        : []),
    ],
  };
}
const kiloMethods = buildDefaultAcpAuthMethods("kilo", "Kilo", "kilo auth login", {
  provider: "openai",
  label: "Provider API Key",
  providerOptions: MULTI_PROVIDER_OPTIONS,
});
kiloMethods.push(magpieMethod("apiKey"));
const droidMethods = buildDefaultAcpAuthMethods("factory-droid", "Factory Droid", "droid", {
  provider: "factory",
  label: "Factory API Key",
  placeholder: "fk-…",
  recommendedForRemote: true,
});
droidMethods.push(magpieMethod("factoryApiKey"));
const miniMaxMethods: AuthMethodDescriptor[] = (["global", "cn"] as const).map((region) => ({
  id: region === "global" ? "minimax-code-login-global" : "minimax-code-login",
  channel: "auth_pty",
  provider: "minimax",
  label: region === "global" ? "MiniMax Code (Global)" : "MiniMax Code (Mainland China)",
  description: `mcode login --region ${region}`,
  remoteCompatible: true,
  recommendedForLocal: region === "global",
  recommendedForRemote: region === "global",
  fields: [],
}));

miniMaxMethods.push(magpieMethod());

/** The default Kilo catalog includes paid models even on a signed-out machine. */
async function probeKiloLogin(_binary: string, env: NodeJS.ProcessEnv): Promise<ProbeLoginReport> {
  const home = env.HOME || env.USERPROFILE || homedir();
  const data = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "kilo");
  const configDir = env.KILO_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(home, ".config"), "kilo");
  const authPath = join(data, "auth.json");
  const configPaths = env.KILO_CONFIG
    ? [env.KILO_CONFIG]
    : [join(configDir, "kilo.json"), join(configDir, "kilo.jsonc")];
  const accounts: AccountSummary[] = [];
  const add = (provider: string, authKind: AccountSummary["authKind"], source: AccountSummary["source"]) => {
    if (!provider || accounts.some((a) => a.provider === provider)) return;
    accounts.push({
      id: `kilo:${provider}`,
      provider,
      source,
      authKind,
      status: "active",
      email: null,
      displayName: provider,
      orgOrWorkspace: null,
      plan: null,
      endpoint: null,
      expiresAt: null,
      rateLimits: null,
      isActive: accounts.length === 0,
    });
  };
  if (env[MAGPIE_ACP_URL_ENV]) add("magpie", "custom_gateway", "host_env");
  for (const [key, provider] of [
    ["KILO_API_KEY", "kilo"],
    ["OPENAI_API_KEY", "openai"],
    ["ANTHROPIC_API_KEY", "anthropic"],
    ["OPENROUTER_API_KEY", "openrouter"],
    ["GEMINI_API_KEY", "google"],
    ["DEEPSEEK_API_KEY", "deepseek"],
  ] as const) {
    if (env[key]?.trim()) add(provider, "api_key", "host_env");
  }
  const parseInline = (text: string) => {
    try {
      return JSON.parse(stripJsonComments(text)) as unknown;
    } catch {
      return null;
    }
  };
  const auth = obj(env.KILO_AUTH_CONTENT ? parseInline(env.KILO_AUTH_CONTENT) : await readJsonFile(authPath));
  for (const [provider, value] of Object.entries(auth)) {
    const entry = obj(value);
    if (str(entry.access) || str(entry.refresh)) add(provider, "subscription_oauth", "native_store");
    else if (str(entry.key) || str(entry.token)) add(provider, "api_key", "native_store");
  }
  for (const doc of [
    ...(await Promise.all(configPaths.map(readJsonFile))),
    parseInline(env.KILO_CONFIG_CONTENT || ""),
  ]) {
    for (const [provider, value] of Object.entries(obj(obj(doc).provider))) {
      const opts = obj(obj(value).options);
      if (isLoopbackUrl(str(opts.baseURL))) add(provider, "custom_gateway", "native_store");
      else if (isMeaningfulGatewaySecret(str(opts.apiKey))) add(provider, "api_key", "native_store");
    }
  }
  return accounts.length
    ? { state: "ready", auth: makeAuth("multi-provider", "authenticated", accounts, kiloMethods, "kilo auth login") }
    : { state: "needs-login", message: "Run kilo auth login or configure a model provider." };
}

const rawAdditionalAcpAgents: readonly AcpAgentConfig[] = [
  {
    id: "kilo",
    name: "Kilo",
    command: "kilo",
    args: ["acp"],
    loginCommand: "kilo auth login",
    authTopology: "multi-provider",
    authMethods: kiloMethods,
    preferHandshakeVersion: true,
    modelCatalog: true,
    modelEffortOptions: true,
    catalogTimeoutMs: 22_000,
    defaultEnv: { KILO_DISABLE_AUTOUPDATE: "1" },
    isolateDiscovery: isolateKiloDiscovery,
    probeLogin: probeKiloLogin,
    modes: { "read-only": "plan", ask: "code", auto: "code", full: "code" },
    launchModes: {
      "read-only": {
        env: (env) =>
          mergeOpenCodePermissionConfig(
            env,
            { "*": "deny", read: "allow", glob: "allow", grep: "allow", list: "allow", question: "ask" },
            "kilo",
          ),
      },
      ask: {
        env: (env) =>
          mergeOpenCodePermissionConfig(
            env,
            { "*": "ask", read: "allow", glob: "allow", grep: "allow", list: "allow" },
            "kilo",
          ),
      },
      full: { env: (env) => mergeOpenCodePermissionConfig(env, "allow", "kilo") },
    },
  },
  {
    id: "factory-droid",
    name: "Factory Droid",
    command: "droid",
    args: ["exec", "--output-format", "acp-daemon"],
    defaultEnv: { DROID_DISABLE_AUTO_UPDATE: "true", FACTORY_DROID_AUTO_UPDATE_ENABLED: "false" },
    loginCommand: "droid",
    authTopology: "single-account",
    authMethods: droidMethods,
    preferHandshakeVersion: true,
    modelCatalog: true,
    dynamicModelEffortOptions: true,
    catalogTimeoutMs: 20_000,
    isolateDiscovery: isolateDroidDiscovery,
    // Keep the ACP channel interactive. Only a user-selected Full launch may skip approvals.
    modes: { "read-only": ["spec", "plan"], ask: ["default", "manual", "normal"], auto: ["auto-low", "auto"] },
    nativeModes: ["ask"],
    launchModes: {
      "read-only": { args: ["--use-spec"] },
      auto: { args: ["--auto", "low"] },
      full: { args: ["--skip-permissions-unsafe"] },
    },
  },
  {
    id: "minimax-code",
    name: "MiniMax Code",
    command: "mcode",
    args: ["acp"],
    defaultEnv: { MCODE_DISABLE_TELEMETRY: "1" },
    loginCommand: "mcode login",
    authTopology: "multi-provider",
    authMethods: miniMaxMethods,
    logoutArgs: ["logout"],
    preferHandshakeVersion: true,
    modelCatalog: true,
    modelEffortOptions: true,
    catalogTimeoutMs: 28_000,
    isolateDiscovery: isolateMiniMaxDiscovery,
    supportsCompactSlash: true,
    modes: { "read-only": "plan", ask: "default", auto: "default", full: "default" },
    permissionConfigOption: {
      id: "permissionMode",
      type: "select",
      values: { "read-only": "default", ask: "default", auto: "auto", full: "bypassPermissions" },
    },
  },
  {
    id: "copilot",
    liveEffort: true,
    name: "GitHub Copilot CLI",
    command: "copilot",
    args: ["--acp", "--stdio"],
    loginCommand: "copilot login",
    supportsCompactSlash: true,
    authTopology: "single-account",
    authMethods: copilotMethods,
    modelCatalog: true,
    dynamicModelEffortOptions: true,
    catalogTimeoutMs: 14_000,
    isolateDiscovery: isolateCopilotDiscovery,
    modes: {},
    // Copilot CLI ACP exposes Permissions (`allow_all`: off=Manual, auto=Assisted, on=Allow All).
    permissionConfigOption: {
      id: "allow_all",
      type: "select",
      values: { ask: "off", auto: "auto", full: "on" },
    },
    probeLogin: async (_binary, env, signal): Promise<ProbeLoginReport> => {
      const token = env.COPILOT_GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
      const home = env.HOME || homedir();
      const defaultHome = resolve(homedir());
      const explicitCopilotHome = env.COPILOT_HOME?.trim() || "";
      const explicitXdgConfig = env.XDG_CONFIG_HOME?.trim() || "";
      const isIsolated = Boolean(explicitCopilotHome || explicitXdgConfig);
      const isCustomHome = isIsolated || resolve(home) !== defaultHome;

      const candidateDirs: string[] = [];
      const ghCopilotHostsPaths: string[] = [];
      const ghCliHostsPaths: string[] = [];
      if (isIsolated) {
        if (explicitCopilotHome) candidateDirs.push(explicitCopilotHome);
        if (explicitXdgConfig) {
          candidateDirs.push(join(explicitXdgConfig, "copilot"), explicitXdgConfig);
          ghCopilotHostsPaths.push(join(explicitXdgConfig, "github-copilot", "hosts.json"));
          ghCliHostsPaths.push(join(explicitXdgConfig, "gh", "hosts.yml"));
        }
      } else {
        const defaultConfigRoot = join(home, ".config");
        candidateDirs.push(join(home, ".copilot"), join(defaultConfigRoot, "copilot"));
        ghCopilotHostsPaths.push(join(defaultConfigRoot, "github-copilot", "hosts.json"));
        ghCliHostsPaths.push(join(defaultConfigRoot, "gh", "hosts.yml"));
      }
      const dirs = [...new Set(candidateDirs)];

      let hasStored = false;
      for (const dir of dirs) {
        if ((await fileExists(join(dir, "hosts.json"))) || (await fileExists(join(dir, "oauth.json")))) {
          hasStored = true;
          break;
        }
      }
      if (!hasStored) {
        for (const hostsPath of ghCopilotHostsPaths) {
          if (await fileExists(hostsPath)) {
            hasStored = true;
            break;
          }
        }
      }
      let ghCliUser: string | null = null;
      if (!hasStored && !token) {
        for (const ghPath of ghCliHostsPaths) {
          const ghYaml = await readTextFile(ghPath);
          if (!ghYaml) continue;
          if (/^\s*(?:oauth_token|user)\s*:\s*\S+/m.test(ghYaml)) {
            hasStored = true;
            ghCliUser = ghYaml.match(/^\s*user\s*:\s*["']?([^"'\s#]+)["']?/m)?.[1]?.trim() || null;
            break;
          }
        }
      }

      const accounts: AccountSummary[] = [];
      if (token || hasStored) {
        accounts.push({
          id: ghCliUser ? `github:${ghCliUser}` : "github-copilot",
          provider: "github",
          source: token ? "host_env" : "native_store",
          authKind: token ? "api_key" : "subscription_oauth",
          status: "active",
          email: null,
          displayName: token ? "GitHub Token" : ghCliUser || "GitHub Copilot",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        });
      }

      // Check Copilot CLI config.json (`logged_in_users` / `last_logged_in_user`)
      let hasConfigJson = false;
      for (const dir of dirs) {
        const parsed = await readJsonFile(join(dir, "config.json"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        hasConfigJson = true;
        const cfg = parsed as JsonObject;
        const lastUser = obj(cfg.last_logged_in_user);
        const loggedInUsers = Array.isArray(cfg.logged_in_users) ? cfg.logged_in_users : [];
        const login =
          str(lastUser.login) ||
          loggedInUsers.map((entry) => str(obj(entry).login)).find((name) => Boolean(name)) ||
          "";
        if (login && !accounts.some((a) => a.id === `github:${login}`)) {
          accounts.push({
            id: `github:${login}`,
            provider: "github",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: null,
            displayName: login,
            orgOrWorkspace: str(lastUser.host) || null,
            plan: null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: accounts.length === 0,
          });
          break;
        }
      }

      // Check BYOK / custom provider configuration (`providers.json`, e.g. Magpie gateway)
      for (const dir of dirs) {
        const parsed = await readJsonFile(join(dir, "providers.json"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        const rawProviders = (parsed as JsonObject).providers;
        const entries: Array<{ id: string; data: JsonObject }> = Array.isArray(rawProviders)
          ? rawProviders.map((item, idx) => {
              const rec = obj(item);
              return { id: str(rec.id) || str(rec.name) || `provider-${idx}`, data: rec };
            })
          : Object.entries(obj(rawProviders)).map(([id, item]) => ({ id, data: obj(item) }));
        for (const entry of entries) {
          const baseUrl = str(entry.data.baseUrl) || str(entry.data.base_url) || null;
          const hasAuth = Boolean(
            baseUrl ||
              str(entry.data.apiKey) ||
              str(entry.data.api_key) ||
              str(entry.data.apiKeyEnv) ||
              str(entry.data.type),
          );
          if (!hasAuth) continue;
          const acctId = `copilot-provider:${entry.id}`;
          if (accounts.some((a) => a.id === acctId)) continue;
          accounts.push({
            id: acctId,
            provider: entry.id,
            source: "native_store",
            authKind: baseUrl ? "custom_gateway" : "api_key",
            status: "active",
            email: null,
            displayName: entry.id === "provider-0" ? "Copilot Custom Provider" : `Copilot · ${entry.id}`,
            orgOrWorkspace: null,
            plan: null,
            endpoint: baseUrl,
            expiresAt: null,
            rateLimits: null,
            isActive: accounts.length === 0,
          });
        }
      }

      if (accounts.length > 0) {
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", accounts, copilotMethods, "copilot login"),
        };
      }
      // On non-isolated default homes, Copilot CLI v1+ can store OAuth credentials exclusively in OS Keychain /
      // Credential Manager (without plaintext hosts.json). Check macOS Keychain attributes safely (no `-w` prompt),
      // or let ACP probe decide when a local config.json already exists.
      if (!isCustomHome) {
        if (process.platform === "darwin") {
          const kc = await runCommand("/usr/bin/security", ["find-generic-password", "-s", "copilot-cli"], {
            env,
            timeoutMs: 2_500,
            ...(signal ? { signal } : {}),
          });
          if (kc.code === 0) {
            return {
              state: "ready",
              auth: makeAuth(
                "single-account",
                "authenticated",
                [
                  {
                    id: "github-copilot-keychain",
                    provider: "github",
                    source: "native_store",
                    authKind: "subscription_oauth",
                    status: "active",
                    email: null,
                    displayName: "GitHub Copilot",
                    orgOrWorkspace: null,
                    plan: null,
                    endpoint: null,
                    expiresAt: null,
                    rateLimits: null,
                    isActive: true,
                  },
                ],
                copilotMethods,
                "copilot login",
              ),
            };
          }
        }
        if (hasConfigJson) {
          return {
            state: "unknown",
            auth: makeAuth("single-account", "unknown", [], copilotMethods, "copilot login"),
          };
        }
      }
      return {
        state: "needs-login",
        message: "GitHub Copilot CLI is not signed in. Run device-code sign-in or configure a GitHub token.",
        auth: makeAuth("single-account", "unauthenticated", [], copilotMethods, "copilot login"),
      };
    },
  },
  {
    id: "cline",
    name: "Cline",
    command: "cline",
    args: ["--acp"],
    loginCommand: "cline auth",
    authTopology: "multi-provider",
    authMethods: clineMethods,
    modelCatalog: true,
    dynamicModelEffortOptions: true,
    catalogTimeoutMs: 14_000,
    isolateDiscovery: isolateClineDiscovery,
    // Live-verified against Cline CLI v3.0.76+: ACP advertises `modes: [plan, act]` alongside
    // boolean `configOptions: auto_approve`.
    modes: {
      "read-only": "plan",
      ask: "act",
      full: "act",
    },
    permissionConfigOption: {
      id: "auto_approve",
      type: "boolean",
      values: { "read-only": false, ask: false, full: true },
    },
    probeLogin: async (_binary, env, _signal, extraArgs): Promise<ProbeLoginReport> => {
      const home =
        env.CLINE_DIR?.trim() || parseFlagValue(extraArgs, "--config") || join(env.HOME || homedir(), ".cline");
      const [providerStore, hasDataSecrets, hasRootSecrets, globalStateExists, hasSettingsOrDb] = await Promise.all([
        readJsonFile(join(home, "data", "settings", "providers.json")),
        hasNonEmptyJsonSecrets(join(home, "data", "secrets.json")),
        hasNonEmptyJsonSecrets(join(home, "secrets.json")),
        fileExists(join(home, "data", "globalState.json")),
        Promise.all([fileExists(join(home, "data", "state.vscdb")), fileExists(join(home, "settings.json"))]).then(
          (hits) => hits.some(Boolean),
        ),
      ]);
      const globalStateJson = globalStateExists ? await readJsonFile(join(home, "data", "globalState.json")) : null;
      const hasGlobalStateCreds = jsonObjectHasCredential(globalStateJson);
      const clineGateway = detectClineGateway(globalStateJson, providerStore);
      const isLoopbackGateway = Boolean(clineGateway.baseUrl && isLoopbackUrl(clineGateway.baseUrl));
      const hasGatewayCreds = Boolean(clineGateway.baseUrl && (clineGateway.hasAuthHeader || isLoopbackGateway));
      const hasSecrets =
        hasDataSecrets ||
        hasRootSecrets ||
        hasGlobalStateCreds ||
        hasGatewayCreds ||
        jsonObjectHasCredential(providerStore);
      const hasEnv = Boolean(
        env.CLINE_API_KEY?.trim() ||
          env.ANTHROPIC_API_KEY?.trim() ||
          env.OPENAI_API_KEY?.trim() ||
          env.OPENROUTER_API_KEY?.trim() ||
          env.GEMINI_API_KEY?.trim() ||
          env.GOOGLE_API_KEY?.trim() ||
          env.DEEPSEEK_API_KEY?.trim() ||
          env.XAI_API_KEY?.trim() ||
          env.MISTRAL_API_KEY?.trim() ||
          env.GROQ_API_KEY?.trim() ||
          env.TOGETHER_API_KEY?.trim() ||
          env.AWS_PROFILE?.trim() ||
          env.AWS_ACCESS_KEY_ID?.trim() ||
          env.OLLAMA_HOST?.trim(),
      );
      if (hasSecrets || hasEnv) {
        const endpoint = env.OPENAI_BASE_URL?.trim() || clineGateway.baseUrl || null;
        const providerName = clineGateway.provider || "cline";
        const account: AccountSummary = {
          id: endpoint ? `cline:gateway:${providerName}` : "cline-provider",
          provider: providerName,
          source: hasEnv && !hasSecrets ? "host_env" : "native_store",
          authKind: endpoint ? "custom_gateway" : "api_key",
          status: "active",
          email: null,
          displayName:
            hasEnv && !hasSecrets
              ? "Environment API Key"
              : endpoint
                ? `Cline · ${providerName}`
                : "Cline Native Config",
          orgOrWorkspace: null,
          plan: null,
          endpoint,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", [account], clineMethods, "cline auth"),
        };
      }
      if (providerStore || globalStateExists || hasSettingsOrDb) {
        return {
          state: "unknown",
          auth: makeAuth("multi-provider", "unknown", [], clineMethods, "cline auth"),
        };
      }
      return {
        state: "needs-login",
        message: "Cline has no model provider or credentials configured. Run `cline auth`.",
        auth: makeAuth("multi-provider", "unauthenticated", [], clineMethods, "cline auth"),
      };
    },
  },
  {
    id: "grok",
    liveEffort: true,
    name: "Grok Build",
    command: "grok",
    args: ["agent", "--no-leader", "stdio"],
    loginCommand: "grok login",
    supportsCompactSlash: true,
    authTopology: "multi-provider",
    authMethods: grokMethods,
    logoutArgs: ["logout"],
    modelCatalog: true,
    supportsGoalState: true,
    isolateDiscovery: isolateGrokDiscovery,
    loginTimeoutMs: 20_000,
    catalogTimeoutMs: 10_000,
    modes: {},
    // Grok Build applies `ask` / `auto` / `full` natively via ACP session `_meta` (`autoMode` / `yoloMode`)
    // on `session/new`, `session/load`, and `session/resume`.
    launchModes: {
      ask: {},
      auto: {},
      full: {},
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      const home = env.HOME || homedir();
      const grokHome = env.GROK_HOME?.trim() || join(home, ".grok");
      const endpoint = env.GROK_MODELS_BASE_URL?.trim() || env.GROK_CLI_CHAT_PROXY_BASE_URL?.trim() || null;
      const accounts: AccountSummary[] = [];

      if (env.XAI_API_KEY?.trim()) {
        accounts.push({
          id: "xai-api-key",
          provider: "xai",
          source: "host_env",
          authKind: endpoint ? "custom_gateway" : "api_key",
          status: "active",
          email: null,
          displayName: endpoint ? "Grok Custom Models Gateway" : "xAI API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        });
      }

      if (env.GROK_AUTH_PROVIDER_COMMAND?.trim()) {
        accounts.push({
          id: "grok-auth-provider",
          provider: "xai",
          source: "host_env",
          authKind: "custom_gateway",
          status: "active",
          email: null,
          displayName: "External Auth Provider",
          orgOrWorkspace: null,
          plan: null,
          endpoint,
          expiresAt: null,
          rateLimits: null,
          isActive: accounts.length === 0,
        });
      }

      // Inspect `~/.grok/auth.json` without ever exposing secret token values.
      const authRaw = await readJsonFile(join(grokHome, "auth.json"));
      if (authRaw && typeof authRaw === "object" && !Array.isArray(authRaw)) {
        const authObj = authRaw as JsonObject;
        const nowSec = Math.floor(Date.now() / 1000);
        for (const [issuer, rawEntry] of Object.entries(authObj)) {
          const entry = obj(rawEntry);
          const hasToken = Boolean(
            str(entry.key) || str(entry.token) || str(entry.access_token) || str(entry.accessToken),
          );
          if (!hasToken) continue;
          const rawExp = num(entry.expires_at ?? entry.expiresAt);
          const expiresAt = rawExp !== null ? (rawExp > 1e12 ? Math.trunc(rawExp) : Math.trunc(rawExp * 1000)) : null;
          const hasRefreshToken = Boolean(str(entry.refresh_token) || str(entry.refreshToken));
          // An expired access token with a valid refresh token is auto-refreshed by Grok CLI on launch.
          const expired =
            !hasRefreshToken && rawExp !== null && (rawExp > 1e12 ? rawExp < Date.now() : rawExp < nowSec);
          const email = str(entry.email) || str(obj(entry.user).email) || null;
          const isGrokAccount = /x\.ai|grok\.com/i.test(issuer);
          accounts.push({
            id: email || (isGrokAccount ? "grok-account" : `grok-auth:${issuer}`),
            provider: "xai",
            source: "native_store",
            authKind: "subscription_oauth",
            status: expired ? "expired" : "active",
            email,
            displayName: email || (isGrokAccount ? "Grok Account" : issuer),
            orgOrWorkspace: str(entry.team_name) || str(entry.teamName) || null,
            plan: str(entry.plan) || null,
            endpoint,
            expiresAt,
            rateLimits: null,
            isActive: accounts.length === 0,
          });
        }
      }

      // Inspect `~/.grok/config.toml` for custom `[model.*]`, `[endpoints]`, OIDC, or external auth provider
      // (e.g. Magpie gateway routing into Grok Build) without leaking any API keys.
      const configText = await readTextFile(join(grokHome, "config.toml"));
      if (configText) {
        const hasCustomModels = /^\s*\[(?:model|models|providers|endpoints)\.[^\]]+\]/m.test(configText);
        const hasInlineApiKey = /^\s*(?:api_key|xai_api_key)\s*=\s*["'][^"']{4,}["']/m.test(configText);
        const hasOidc = /^\s*\[grok_com_config\.oidc\]/m.test(configText);
        const hasAuthProviderCmd = /^\s*auth_provider_command\s*=/m.test(configText);
        const baseUrlMatch = configText.match(/^\s*(?:models_base_url|base_url)\s*=\s*"([^"]+)"/m);
        const cfgEndpoint = baseUrlMatch?.[1]?.trim() || endpoint;
        if (
          (hasCustomModels || hasInlineApiKey || hasOidc || hasAuthProviderCmd) &&
          !accounts.some((a) => a.id === "grok-config-models")
        ) {
          const isMagpie = Boolean(
            (cfgEndpoint && /127\.0\.0\.1|localhost|magpie/i.test(cfgEndpoint)) ||
              /\[model\."?magpie\//i.test(configText),
          );
          accounts.push({
            id: isMagpie ? "grok-magpie-gateway" : "grok-config-models",
            provider: isMagpie ? "magpie" : "xai",
            source: "native_store",
            authKind: "custom_gateway",
            status: "active",
            email: null,
            displayName: isMagpie ? "Grok Build · Magpie" : hasOidc ? "Grok OIDC SSO" : "Grok Custom Models",
            orgOrWorkspace: null,
            plan: null,
            endpoint: cfgEndpoint,
            expiresAt: null,
            rateLimits: null,
            isActive: accounts.length === 0,
          });
        }
      }

      const hasActive = accounts.some((a) => a.status === "active");
      const hasAny = accounts.length > 0;
      const canLogout = accounts.some((a) => a.source === "native_store" && a.authKind === "subscription_oauth");
      if (hasActive) {
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", accounts, grokMethods, "grok login", canLogout),
        };
      }
      if (hasAny) {
        return {
          state: "needs-login",
          message: "Grok Build session token has expired. Run `grok login` to re-authenticate.",
          auth: makeAuth("multi-provider", "unauthenticated", accounts, grokMethods, "grok login", canLogout),
        };
      }
      return {
        state: "needs-login",
        message: "Grok Build is not signed in. Run `grok login`, set `XAI_API_KEY`, or configure ~/.grok/config.toml.",
        auth: makeAuth("multi-provider", "unauthenticated", [], grokMethods, "grok login", false),
      };
    },
  },
  {
    id: "qoder",
    name: "Qoder",
    command: "qodercli",
    preferHandshakeVersion: true,
    args: ["--acp"],
    loginCommand: "qodercli login",
    authTopology: "single-account",
    authMethods: qoderMethods,
    logoutArgs: ["logout"],
    modelCatalog: true,
    modelEffortOptions: true,
    parallelLoginAndCatalog: true,
    catalogTimeoutMs: 45_000,
    loginTimeoutMs: 58_000,
    isolateDiscovery: isolateQoderDiscovery,
    // Qoder CLI ACP advertises Default (`default`), Accept Edits (`acceptEdits`), Auto (`auto`), Don't Ask (`dontAsk`), and Bypass Permissions (`yolo`).
    modes: {
      ask: "default",
      auto: ["auto", "acceptEdits", "accept_edits"],
      full: ["yolo", "bypassPermissions", "bypass_permissions"],
    },
    probeLogin: async (binary, env, signal, extraArgs): Promise<ProbeLoginReport> => {
      if (env.QODER_API_KEY?.trim()) {
        const account: AccountSummary = {
          id: "qoder-api-key",
          provider: "qoder",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "Qoder API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], qoderMethods, "qodercli login", false),
        };
      }
      const res = await runJsonStatusCommand(binary, [...(extraArgs ?? []), "status", "-o", "json"], {
        env,
        timeoutMs: 20_000,
        ...(signal ? { signal } : {}),
      });
      if (res.parsed) {
        const parsed = res.parsed;
        const loggedIn =
          parsed.logged_in === true ||
          parsed.loggedIn === true ||
          parsed.authenticated === true ||
          Boolean(str(parsed.email) || str(parsed.username));
        if (loggedIn) {
          const email = str(parsed.email) || null;
          const display = email || str(parsed.username) || "Qoder Account";
          const account: AccountSummary = {
            id: email || str(parsed.userId) || str(parsed.username) || "qoder-account",
            provider: "qoder",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email,
            displayName: display,
            orgOrWorkspace: str(parsed.org) || null,
            plan: str(parsed.plan) || str(parsed.user_type) || null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          };
          return {
            state: "ready",
            auth: makeAuth("single-account", "authenticated", [account], qoderMethods, "qodercli login", true),
          };
        }
        if (parsed.logged_in === false || parsed.loggedIn === false || parsed.authenticated === false) {
          return {
            state: "needs-login",
            auth: makeAuth("single-account", "unauthenticated", [], qoderMethods, "qodercli login", true),
          };
        }
      } else {
        const text = `${res.stdout}\n${res.stderr}`;
        if (/not logged in|unauthenticated|please login/i.test(text)) {
          return {
            state: "needs-login",
            auth: makeAuth("single-account", "unauthenticated", [], qoderMethods, "qodercli login", true),
          };
        }
      }
      return {
        state: "unknown",
        auth: makeAuth("single-account", "unknown", [], qoderMethods, "qodercli login", true),
      };
    },
  },
  {
    id: "goose",
    liveEffort: true,
    name: "Goose",
    command: "goose",
    args: ["acp"],
    loginCommand: "goose configure",
    supportsCompactSlash: true,
    authTopology: "multi-provider",
    authMethods: gooseMethods,
    modelCatalog: true,
    modelEffortOptions: true,
    inlineEffortSweep: { maxBudgetMs: 3_500 },
    catalogTimeoutMs: 14_000,
    isolateDiscovery: isolateGooseDiscovery,
    // Goose ACP: `chat` is read-only chat mode (falling back to `approve` on older builds), `approve` asks before every tool (`ask`), `smart_approve` asks only for sensitive calls (`auto`), and `auto` auto-approves all calls (`full`).
    modes: {
      "read-only": ["chat", "approve"],
      ask: "approve",
      auto: "smart_approve",
      full: "auto",
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      const configRoot = env.XDG_CONFIG_HOME?.trim() || join(env.HOME || homedir(), ".config");
      const gooseDir = join(configRoot, "goose");
      const [configYaml, secretsYaml] = await Promise.all([
        readTextFile(join(gooseDir, "config.yaml")),
        readTextFile(join(gooseDir, "secrets.yaml")),
      ]);
      const hasSecretsFile = hasYamlKeyValue(secretsYaml);
      const configProvider = configYaml?.match(/^\s*GOOSE_PROVIDER\s*:\s*["']?([^"'\s#]+)["']?/m)?.[1]?.trim() || null;
      const envProvider = env.GOOSE_PROVIDER?.trim() || null;
      const effectiveProvider = envProvider || configProvider;
      const customProviders = await readGooseCustomProviders(gooseDir, effectiveProvider, env);
      const usableCustomProviders = customProviders.filter(
        (cp) => Boolean(cp.baseUrl) && (!cp.requiresAuth || cp.hasAuthHeader || cp.hasEnvKey),
      );
      const localProviders = new Set(["ollama", "lmstudio", "lm_studio", "local", "vllm", "llamafile", "ramalama"]);
      const isLocalProvider = Boolean(effectiveProvider && localProviders.has(effectiveProvider.toLowerCase()));
      const envApiKeyProvider = env.ANTHROPIC_API_KEY?.trim()
        ? "anthropic"
        : env.OPENAI_API_KEY?.trim()
          ? "openai"
          : env.GOOGLE_API_KEY?.trim() || env.GEMINI_API_KEY?.trim()
            ? "google"
            : env.OPENROUTER_API_KEY?.trim()
              ? "openrouter"
              : env.AWS_PROFILE?.trim()
                ? "bedrock"
                : null;
      const hasEnvProviderAndModel = Boolean(envProvider && env.GOOSE_MODEL?.trim());
      const hasEnvAuth = Boolean(envApiKeyProvider || hasEnvProviderAndModel);

      if (usableCustomProviders.length > 0 || hasSecretsFile || hasEnvAuth || isLocalProvider) {
        const accounts: AccountSummary[] = [];
        for (const cp of usableCustomProviders) {
          accounts.push({
            id: `goose:custom:${cp.id}`,
            provider: cp.id,
            source: cp.hasEnvKey && !cp.hasAuthHeader && cp.requiresAuth ? "host_env" : "native_store",
            authKind: "custom_gateway",
            status: "active",
            email: null,
            displayName: `Goose · ${cp.displayName}`,
            orgOrWorkspace: null,
            plan: null,
            endpoint: cp.baseUrl,
            expiresAt: null,
            rateLimits: null,
            isActive: cp.isActive || accounts.length === 0,
          });
        }
        if (hasSecretsFile || hasEnvAuth || isLocalProvider) {
          const provider = effectiveProvider || envApiKeyProvider || "goose";
          const alreadyListed = accounts.some((a) => a.provider.toLowerCase() === provider.toLowerCase());
          if (!alreadyListed) {
            const fromEnv = (hasEnvAuth || Boolean(envProvider)) && !hasSecretsFile;
            const endpoint = env.OPENAI_HOST || env.OPENAI_BASE_URL || null;
            const authKind: AccountSummary["authKind"] =
              endpoint || (isLocalProvider && !hasSecretsFile && !envApiKeyProvider)
                ? "custom_gateway"
                : envApiKeyProvider === "bedrock" && !hasSecretsFile
                  ? "cloud_iam"
                  : "api_key";
            accounts.push({
              id: "goose-provider",
              provider,
              source: fromEnv ? "host_env" : "native_store",
              authKind,
              status: "active",
              email: null,
              displayName: effectiveProvider
                ? `Goose (${effectiveProvider})`
                : envApiKeyProvider
                  ? `Goose (${envApiKeyProvider})`
                  : "Goose Local Config",
              orgOrWorkspace: null,
              plan: null,
              endpoint,
              expiresAt: null,
              rateLimits: null,
              isActive: accounts.length === 0,
            });
          }
        }
        accounts.sort((a, b) => Number(b.isActive) - Number(a.isActive));
        const firstAccount = accounts[0];
        if (firstAccount && !accounts.some((a) => a.isActive)) {
          accounts[0] = { ...firstAccount, isActive: true };
        }
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", accounts, gooseMethods, "goose configure"),
        };
      }
      // Return unknown so ACP discoverCatalog still runs and catches Goose's explicit GOOSE_PROVIDER error,
      // and so cloned config.yaml without secrets never falsely reports authenticated.
      return { state: "unknown", auth: makeAuth("multi-provider", "unknown", [], gooseMethods, "goose configure") };
    },
  },
  {
    id: "omp",
    name: "Oh My Pi",
    command: "omp",
    args: ["acp"],
    loginCommand: "omp login",
    authTopology: "multi-provider",
    authMethods: ompMethods,
    modelCatalog: true,
    modelEffortOptions: true,
    preferHandshakeVersion: true,
    catalogTimeoutMs: 24_000,
    isolateDiscovery: isolateOmpDiscovery,
    // Live-verified against Oh My Pi v19.5+: ACP advertises `modes: [default, plan]` (`plan` is read-only planning),
    // while `--approval-mode` (`always-ask`, `write`, `yolo`) sets process-level tool approval policy.
    modes: {
      "read-only": "plan",
      ask: "default",
      auto: "default",
      full: "default",
    },
    launchModes: {
      "read-only": { args: ["--approval-mode=always-ask"] },
      ask: { args: ["--approval-mode=always-ask"] },
      auto: { args: ["--approval-mode=write"] },
      full: { args: ["--approval-mode=yolo"] },
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      const home = env.HOME || homedir();
      const configRoot = env.XDG_CONFIG_HOME || join(home, ".config");
      const explicitOmpDir = env.OMP_AGENT_DIR?.trim() || env.PI_CODING_AGENT_DIR?.trim();
      const candidateDirs = explicitOmpDir
        ? [explicitOmpDir]
        : [join(home, ".omp", "agent"), join(home, ".omp"), join(configRoot, "omp")];

      let defaultProvider: string | null = null;
      for (const dir of candidateDirs) {
        const cfgText = await readTextFile(join(dir, "config.yml"));
        if (cfgText) {
          defaultProvider = parseOmpDefaultProvider(cfgText);
          if (defaultProvider) break;
        }
      }

      const accounts: AccountSummary[] = [];
      const addAccount = (
        provider: string,
        source: AccountSummary["source"],
        authKind: AccountSummary["authKind"],
        displayName: string,
        endpoint: string | null = env.OPENAI_BASE_URL?.trim() || env.ANTHROPIC_BASE_URL?.trim() || null,
      ) => {
        const id = `omp:${provider}`;
        if (accounts.some((a) => a.id === id)) return;
        const matchesDefault = Boolean(defaultProvider && provider.toLowerCase() === defaultProvider.toLowerCase());
        accounts.push({
          id,
          provider,
          source,
          authKind,
          status: "active",
          email: null,
          displayName,
          orgOrWorkspace: null,
          plan: null,
          endpoint,
          expiresAt: null,
          rateLimits: null,
          isActive: matchesDefault,
        });
      };

      for (const dir of candidateDirs) {
        // 1. Custom gateways / providers in `models.yml` / `models.yaml` / `models.json` with explicit credentials
        // (or keyless loopback + models in default home). Cloned `models.yml` in an isolated `OMP_AGENT_DIR` without apiKey never triggers false ready.
        const modelsRaw =
          (await readTextFile(join(dir, "models.yml"))) ?? (await readTextFile(join(dir, "models.yaml")));
        if (modelsRaw) {
          const yamlProviders = parseOmpModelsYamlProviders(modelsRaw, env);
          for (const prov of yamlProviders) {
            const hasExplicitCred = prov.hasInlineApiKey || prov.hasResolvedEnvKey || prov.hasAuthHeader;
            const isDefaultHomeLoopback = !explicitOmpDir && prov.isLoopback && prov.modelCount > 0;
            if (!hasExplicitCred && !isDefaultHomeLoopback) continue;
            addAccount(
              prov.id,
              prov.hasResolvedEnvKey && !prov.hasInlineApiKey && !prov.hasAuthHeader ? "host_env" : "native_store",
              prov.baseUrl ? "custom_gateway" : "api_key",
              `Oh My Pi · ${prov.id}`,
              prov.baseUrl,
            );
          }
        }
        const modelsJsonRaw = await readJsonFile(join(dir, "models.json"));
        if (modelsJsonRaw && typeof modelsJsonRaw === "object" && !Array.isArray(modelsJsonRaw)) {
          const providersObj = obj((modelsJsonRaw as JsonObject).providers);
          for (const [provId, rawCfg] of Object.entries(providersObj)) {
            const cfg = obj(rawCfg);
            const baseUrl = str(cfg.baseUrl) || str(cfg.base_url) || null;
            const hasKey = isMeaningfulGatewaySecret(str(cfg.apiKey) || str(cfg.api_key));
            const isDefaultHomeLoopback =
              !explicitOmpDir &&
              Boolean(baseUrl && isLoopbackUrl(baseUrl) && Array.isArray(cfg.models) && cfg.models.length > 0);
            if (!hasKey && !isDefaultHomeLoopback) continue;
            addAccount(provId, "native_store", baseUrl ? "custom_gateway" : "api_key", `Oh My Pi · ${provId}`, baseUrl);
          }
        }

        // 2. SQLite auth_credentials in `agent.db`
        const dbCreds = await readOmpSqliteProviders(join(dir, "agent.db"));
        for (const cred of dbCreds) {
          addAccount(
            cred.provider,
            "native_store",
            cred.type.includes("oauth") ? "subscription_oauth" : "api_key",
            `Oh My Pi · ${cred.provider}`,
          );
        }

        // 3. Non-empty `auth.json` entries
        const authJson = await readJsonFile(join(dir, "auth.json"));
        if (authJson && typeof authJson === "object" && !Array.isArray(authJson)) {
          for (const [key, val] of Object.entries(authJson as Record<string, unknown>)) {
            if (!hasNonEmptyValue(val)) continue;
            addAccount(key, "native_store", "api_key", `Oh My Pi · ${key}`);
          }
        }
      }

      const anthropicEndpoint = env.ANTHROPIC_BASE_URL?.trim() || null;
      const openaiEndpoint = env.OPENAI_BASE_URL?.trim() || null;
      if (env.ANTHROPIC_API_KEY?.trim()) {
        addAccount(
          "anthropic",
          "host_env",
          anthropicEndpoint ? "custom_gateway" : "api_key",
          anthropicEndpoint ? "Anthropic Gateway" : "Anthropic API Key",
          anthropicEndpoint,
        );
      }
      if (env.OPENAI_API_KEY?.trim()) {
        addAccount(
          "openai",
          "host_env",
          openaiEndpoint ? "custom_gateway" : "api_key",
          openaiEndpoint ? "OpenAI Gateway" : "OpenAI API Key",
          openaiEndpoint,
        );
      }
      if (env.OPENROUTER_API_KEY?.trim()) addAccount("openrouter", "host_env", "api_key", "OpenRouter API Key", null);
      if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) {
        addAccount("google", "host_env", "api_key", "Google Gemini API Key", null);
      }
      const extraOmpEnvs: Array<[string | undefined, string, string]> = [
        [env.DEEPSEEK_API_KEY, "deepseek", "DeepSeek API Key"],
        [env.XAI_API_KEY, "xai", "xAI API Key"],
        [env.GROQ_API_KEY, "groq", "Groq API Key"],
        [env.MISTRAL_API_KEY, "mistral", "Mistral API Key"],
        [env.CEREBRAS_API_KEY, "cerebras", "Cerebras API Key"],
        [env.TOGETHER_API_KEY, "together", "Together API Key"],
        [env.ZHIPU_API_KEY, "zhipu", "Zhipu API Key"],
        [env.MOONSHOT_API_KEY, "moonshot", "Moonshot API Key"],
        [env.MINIMAX_API_KEY, "minimax", "MiniMax API Key"],
        [env.DASHSCOPE_API_KEY, "dashscope", "DashScope API Key"],
      ];
      for (const [val, prov, label] of extraOmpEnvs) {
        if (val?.trim()) addAccount(prov, "host_env", "api_key", label, null);
      }

      if (accounts.length > 0) {
        accounts.sort((a, b) => Number(b.isActive) - Number(a.isActive));
        const firstAccount = accounts[0];
        if (firstAccount && !accounts.some((a) => a.isActive)) {
          accounts[0] = { ...firstAccount, isActive: true };
        }
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", accounts, ompMethods, "omp login"),
        };
      }
      return {
        state: "needs-login",
        message: "Oh My Pi has no model authentication configured. Run `omp login`.",
        auth: makeAuth("multi-provider", "unauthenticated", [], ompMethods, "omp login"),
      };
    },
  },
  {
    id: "deepseek-harness",
    liveEffort: true,
    name: "DeepSeek Harness",
    command: "dsh",
    args: ["--profile", "acp"],
    loginCommand: "dsh",
    authTopology: "single-account",
    authMethods: dshMethods,
    modelCatalog: true,
    catalogTimeoutMs: 26_000,
    modelEffortOptions: true,
    inlineEffortSweep: { maxBudgetMs: 3_500 },
    isolateDiscovery: isolateDshDiscovery,
    modes: {},
    // DeepSeek Harness `acp` profile reads `DSH_PERMISSION_MODE` for sandbox + approval presets.
    launchModes: {
      "read-only": { env: { DSH_PERMISSION_MODE: "read-only" } },
      ask: { env: { DSH_PERMISSION_MODE: "read-only" } },
      auto: { env: { DSH_PERMISSION_MODE: "workspace-write" } },
      full: { env: { DSH_PERMISSION_MODE: "danger-full-access" } },
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      const dshHome = env.DSH_HOME?.trim() || join(env.HOME || homedir(), ".dsh");
      const hasEnv = Boolean(env.DEEPSEEK_API_KEY?.trim());
      const [hasAuthJson, hasCredJson, configJson, hasYamlCreds, dotEnvText, settingsText, acpSettingsText] =
        await Promise.all([
          hasNonEmptyJsonSecrets(join(dshHome, "auth.json")),
          hasNonEmptyJsonSecrets(join(dshHome, "credentials.json")),
          readJsonFile(join(dshHome, "config.json")),
          Promise.all([
            nonEmptyFileExists(join(dshHome, ".credentials.yaml")),
            nonEmptyFileExists(join(dshHome, ".credentials.yml")),
            nonEmptyFileExists(join(dshHome, "credentials.yaml")),
            nonEmptyFileExists(join(dshHome, "credentials.yml")),
          ]).then((checks) => checks.some(Boolean)),
          readTextFile(join(dshHome, ".env")),
          readTextFile(join(dshHome, "settings.yaml"))
            .then((v) => v ?? readTextFile(join(dshHome, "settings.yml")))
            .then((v) => v ?? readTextFile(join(dshHome, "models.yaml")))
            .then((v) => v ?? readTextFile(join(dshHome, "models.yml"))),
          readTextFile(join(dshHome, "profiles", "acp", "settings.yaml")).then(
            (v) => v ?? readTextFile(join(dshHome, "profiles", "acp", "settings.yml")),
          ),
        ]);
      const combinedSettingsText = [settingsText, acpSettingsText].filter(Boolean).join("\n") || null;
      const hasConfigJsonCreds = jsonObjectHasCredential(configJson);
      const hasJsonCreds = hasAuthJson || hasCredJson || hasConfigJsonCreds;
      const hasDotEnvKey = Boolean(
        dotEnvText?.split(/\r?\n/).some((line) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) return false;
          const m = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.+)$/.exec(trimmed);
          if (!m?.[1]) return false;
          const val = m[1].trim().replace(/^["']|["']$/g, "");
          return val.length > 0;
        }),
      );
      const yamlProviders = combinedSettingsText ? parseYamlProviderNames(combinedSettingsText) : [];
      const hasSettingsCreds = Boolean(combinedSettingsText && yamlHasInlineCredential(combinedSettingsText));

      if (hasEnv || hasJsonCreds || hasYamlCreds || hasDotEnvKey || hasSettingsCreds) {
        const providerName = yamlProviders[0] || "deepseek";
        const isGateway = Boolean(
          env.DEEPSEEK_BASE_URL || (combinedSettingsText && /baseURL\s*:/i.test(combinedSettingsText)),
        );
        const hasNativeCreds = hasJsonCreds || hasYamlCreds || hasDotEnvKey || hasSettingsCreds;
        const account: AccountSummary = {
          id: `deepseek:${providerName}`,
          provider: providerName,
          source: hasEnv && !hasNativeCreds ? "host_env" : "native_store",
          authKind: isGateway ? "custom_gateway" : "api_key",
          status: "active",
          email: null,
          displayName:
            hasEnv && !hasNativeCreds
              ? "DeepSeek API Key"
              : yamlProviders.length > 0
                ? `DeepSeek Harness · ${yamlProviders.join(", ")}`
                : "DeepSeek Harness Config",
          orgOrWorkspace: null,
          plan: null,
          endpoint: env.DEEPSEEK_BASE_URL || null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return { state: "ready", auth: makeAuth("single-account", "authenticated", [account], dshMethods, "dsh") };
      }
      if (
        (await nonEmptyFileExists(join(dshHome, "cordis.patch.yml"))) ||
        (await nonEmptyFileExists(join(dshHome, "profiles", "acp", "cordis.patch.yml")))
      ) {
        return { state: "unknown" };
      }
      return {
        state: "needs-login",
        message: "DeepSeek Harness requires DEEPSEEK_API_KEY.",
        auth: makeAuth("single-account", "unauthenticated", [], dshMethods, "dsh"),
      };
    },
  },
  {
    id: "devin",
    name: "Devin",
    command: "devin",
    preferHandshakeVersion: true,
    args: ["acp"],
    loginCommand: "devin auth login",
    supportsCompactSlash: true,
    authTopology: "single-account",
    authMethods: devinMethods,
    logoutArgs: ["auth", "logout"],
    modelCatalog: true,
    modelEffortOptions: true,
    supportsGoalState: true,
    parallelLoginAndCatalog: true,
    enrichCatalogEfforts: enrichDevinCatalogEfforts,
    catalogTimeoutMs: 14_000,
    isolateDiscovery: isolateDevinDiscovery,
    // Live-verified against Devin CLI v3000.17+: ACP advertises `plan` ("Plan"), `ask` ("Ask"),
    // `smart` ("Smart"), `accept-edits` ("Code"), and `bypass` ("Bypass Permissions").
    modes: {
      "read-only": "plan",
      ask: "ask",
      auto: ["smart", "accept-edits"],
      full: "bypass",
    },
    probeLogin: async (binary, env, signal, extraArgs): Promise<ProbeLoginReport> => {
      if (env.DEVIN_API_KEY?.trim()) {
        const account: AccountSummary = {
          id: "devin-api-key",
          provider: "devin",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "Devin API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], devinMethods, "devin auth login", false),
        };
      }
      const res = await runCommand(binary, [...(extraArgs ?? []), "auth", "status"], {
        env,
        timeoutMs: 10_000,
        ...(signal ? { signal } : {}),
      });
      const text = `${res.stdout}\n${res.stderr}`.trim();
      if (/not logged in|unauthenticated|no active session|expired/i.test(text)) {
        return {
          state: "needs-login",
          auth: makeAuth("single-account", "unauthenticated", [], devinMethods, "devin auth login", true),
        };
      }
      if (res.ok && /logged in|authenticated|@/i.test(text)) {
        const parsed = parseDevinStatusText(text);
        const email = parsed.email;
        const plan = parsed.tier || parsed.plan || null;
        const display = email || parsed.name || "Devin Account";
        const account: AccountSummary = {
          id: email || parsed.name || "devin-account",
          provider: "devin",
          source: "native_store",
          authKind: "subscription_oauth",
          status: "active",
          email,
          displayName: display,
          orgOrWorkspace: parsed.name && email && parsed.name !== email ? parsed.name : null,
          plan,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], devinMethods, "devin auth login", true),
        };
      }
      return {
        state: "unknown",
        auth: makeAuth("single-account", "unknown", [], devinMethods, "devin auth login", true),
      };
    },
  },
  {
    id: "agy",
    name: "Antigravity",
    command: "agy",
    args: ["acp", "--disable-telemetry"],
    defaultEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
    loginCommand: "agy acp --login",
    supportsCompactSlash: true,
    authTopology: "single-account",
    authMethods: agyMethods,
    modelCatalog: true,
    catalogTimeoutMs: 14_000,
    modelEffortOptions: true,
    isolateDiscovery: isolateAgyDiscovery,
    modes: { "read-only": ["plan", "default"], ask: ["default"], auto: ["auto", "accept-edits", "auto_edit"] },
    launchModes: { full: { args: ["--dangerously-skip-permissions"], liveModeFallback: "yolo" } },
    readRateLimits: async (binary, env, signal, extraArgs): Promise<RateLimitSummary | null> => {
      if (env[AGY_API_KEY_MODE_ENV] === "1") return null;
      let parsedDirs: ReturnType<typeof parseAgyDirArgs>;
      try {
        parsedDirs = parseAgyDirArgs(env, extraArgs);
      } catch {
        return null;
      }
      // `agy usage` accepts only `--json` / `--output-format` (rejects `--gemini-dir` / `--app-data-dir`
      // both before and after `usage`, and ignores `ANTIGRAVITY_APP_DATA_DIR`). For isolated profiles
      // with stored OAuth files, use the same private view as discovery.
      if (agyUsesFileStore(env, parsedDirs)) {
        const hasIsolatedFiles =
          (await nonEmptyFileExists(join(parsedDirs.appDataPath, "antigravity-oauth-token"))) ||
          (await nonEmptyFileExists(join(parsedDirs.geminiHome, "jetski-standalone-oauth-token"))) ||
          (await nonEmptyFileExists(join(parsedDirs.appDataPath, "auth.json"))) ||
          (await nonEmptyFileExists(join(parsedDirs.geminiHome, "oauth_creds.json"))) ||
          (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true" &&
            (await nonEmptyFileExists(join(parsedDirs.appDataPath, "user_settings.pb"))));
        if (!hasIsolatedFiles) return null;

        let shimHome: string | null = null;
        try {
          shimHome = await mkdtemp(join(tmpdir(), "ramulus-agy-usage-"));
          const view = await isolateAgyDiscovery(
            shimHome,
            process.cwd(),
            { env, extraArgs: extraArgs ?? [] },
            "catalog",
          );
          const isolatedEnv: NodeJS.ProcessEnv = { ...view.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
          delete isolatedEnv.ANTIGRAVITY_APP_DATA_DIR;
          const res = await runJsonStatusCommand(binary, ["usage", "--json"], {
            env: isolatedEnv,
            timeoutMs: 16_000,
            ...(signal ? { signal } : {}),
          });
          return parseAgyUsageOutput(res.parsed);
        } catch {
          return null;
        } finally {
          if (shimHome) await rm(shimHome, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
        }
      }
      const res = await runJsonStatusCommand(binary, ["usage", "--json"], {
        env: sanitizeAgyChildEnv(env),
        timeoutMs: 16_000,
        ...(signal ? { signal } : {}),
      });
      return parseAgyUsageOutput(res.parsed);
    },
    probeLogin: async (_binary, env, signal, extraArgs): Promise<ProbeLoginReport> => {
      const parsedDirs = parseAgyDirArgs(env, extraArgs);
      const agyDir = parsedDirs.appDataPath;
      const geminiHome = parsedDirs.geminiHome;
      const defaultHome = resolve(homedir());
      const effectiveHome = resolve(env.HOME || env.USERPROFILE || defaultHome);
      const isCustomHome =
        parsedDirs.hasExplicitArgs || Boolean(env.ANTIGRAVITY_APP_DATA_DIR?.trim()) || effectiveHome !== defaultHome;

      const hasApiKey = Boolean(env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim());
      const explicitApiKey = env[AGY_API_KEY_MODE_ENV] === "1" && hasApiKey;
      const settingsJson = await readJsonFile(join(agyDir, "settings.json"));
      const settingsProvider =
        settingsJson && typeof settingsJson === "object" && !Array.isArray(settingsJson)
          ? str((settingsJson as JsonObject).modelProvider)
              .trim()
              .toLowerCase()
          : "";
      const usesApiKey = explicitApiKey || (settingsProvider === "gemini" && hasApiKey);

      const hasStoredFiles =
        (await nonEmptyFileExists(join(agyDir, "antigravity-oauth-token"))) ||
        (await nonEmptyFileExists(join(geminiHome, "jetski-standalone-oauth-token"))) ||
        (await nonEmptyFileExists(join(agyDir, "auth.json"))) ||
        (await nonEmptyFileExists(join(geminiHome, "oauth_creds.json"))) ||
        (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "true" &&
          (await nonEmptyFileExists(join(agyDir, "user_settings.pb"))));

      const forcesFileStore = Boolean(
        env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "true" ||
          env.SSH_TTY ||
          env.SSH_CLIENT ||
          env.SSH_CONNECTION ||
          env.WSL_DISTRO_NAME ||
          env.WSL_INTEROP,
      );
      let keychainPresence: "present" | "absent" | "unknown" = "absent";
      if (!usesApiKey && !hasStoredFiles && !isCustomHome && !forcesFileStore) {
        if (process.platform === "darwin") {
          // Read attributes only (no `-w`), so macOS never raises a Keychain unlock/authorization dialog.
          const res = await runCommand(
            "/usr/bin/security",
            ["find-generic-password", "-s", "gemini", "-a", "antigravity"],
            { env, timeoutMs: 3_000, ...(signal ? { signal } : {}) },
          );
          keychainPresence = res.code === 0 ? "present" : res.code === 44 ? "absent" : "unknown";
        } else if (process.platform === "win32") {
          // Windows Credential Manager may hold agy's login without a token file; let ACP probe decide.
          keychainPresence = "unknown";
        } else if (
          process.platform === "linux" &&
          !["", "none:", "disabled:"].includes(env.DBUS_SESSION_BUS_ADDRESS ?? "")
        ) {
          // Desktop Linux Secret Service may hold agy's login; let ACP probe decide.
          keychainPresence = "unknown";
        }
      }

      if (usesApiKey || hasStoredFiles || keychainPresence === "present") {
        const apiKeyAuth = usesApiKey;
        const account: AccountSummary = {
          id: "agy-account",
          provider: "google",
          source: apiKeyAuth ? "host_env" : "native_store",
          authKind: apiKeyAuth ? "api_key" : "subscription_oauth",
          status: "active",
          email: null,
          displayName: apiKeyAuth ? "Gemini API Key" : "Antigravity Account",
          orgOrWorkspace: null,
          plan: null,
          endpoint: env.GOOGLE_GEMINI_BASE_URL?.trim() || null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], agyMethods, "agy acp --login"),
        };
      }
      if (keychainPresence === "unknown") {
        return {
          state: "unknown",
          auth: makeAuth("single-account", "unknown", [], agyMethods, "agy acp --login"),
        };
      }
      return {
        state: "needs-login",
        message: "Antigravity is not signed in. Run `agy acp --login`.",
        auth: makeAuth("single-account", "unauthenticated", [], agyMethods, "agy acp --login"),
      };
    },
  },
  {
    id: "kiro",
    name: "Kiro",
    command: "kiro-cli",
    args: ["acp"],
    loginCommand: "kiro-cli login",
    authTopology: "single-account",
    authMethods: kiroMethods,
    logoutArgs: ["logout"],
    modelCatalog: true,
    modelEffortOptions: true,
    catalogTimeoutMs: 14_000,
    loginTimeoutMs: 12_000,
    isolateDiscovery: isolateKiroDiscovery,
    // Kiro ACP v3 handles native approval policies by default (`ask`/`auto`) and switches `full` live when advertised;
    // `--trust-all-tools` is v2-only (silently downgrades v3 -> v2), so prefer live mode first and only fall back on v2.
    nativeModes: ["ask", "auto"],
    modes: {
      ask: ["default", "ask", "manual"],
      auto: ["auto", "smart", "accept_edits", "acceptEdits"],
      full: ["trust-all", "yolo", "bypass", "full"],
    },
    launchModes: {
      full: {
        args: ["--trust-all-tools"],
        liveModeFallback: ["trust-all", "yolo", "bypass", "full"],
        preferLiveOverLaunch: true,
      },
    },
    probeLogin: async (binary, env, signal): Promise<ProbeLoginReport> => {
      if (env.KIRO_API_KEY?.trim()) {
        const account: AccountSummary = {
          id: "kiro-api-key",
          provider: "kiro",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "Kiro API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], kiroMethods, "kiro-cli login", false),
        };
      }
      const res = await runJsonStatusCommand(binary, ["whoami", "-f", "json"], {
        env,
        timeoutMs: 10_000,
        ...(signal ? { signal } : {}),
      });
      const text = `${res.stdout}\n${res.stderr}`.trim();
      if (res.parsed) {
        const parsed = res.parsed;
        const accountRec =
          parsed.account && typeof parsed.account === "object" && !Array.isArray(parsed.account)
            ? (parsed.account as JsonObject)
            : null;
        const accountProfile = obj(accountRec?.profile ?? parsed.profile);
        const email =
          str(parsed.email) ||
          str(obj(parsed.user).email) ||
          str(accountRec?.email) ||
          str(obj(accountRec?.user).email) ||
          null;
        const username =
          str(parsed.username) ||
          str(parsed.user) ||
          str(parsed.account) ||
          str(parsed.name) ||
          str(parsed.arn) ||
          str(accountRec?.username) ||
          str(accountRec?.user) ||
          str(accountRec?.name) ||
          str(accountRec?.arn) ||
          str(accountRec?.profileArn) ||
          str(accountRec?.profile_arn) ||
          str(accountProfile.name) ||
          str(accountProfile.arn) ||
          null;
        const accountType =
          str(accountRec?.accountType) ||
          str(accountRec?.account_type) ||
          str(accountRec?.type) ||
          str(accountRec?.authMethod) ||
          str(accountRec?.auth_method) ||
          str(accountRec?.provider) ||
          null;
        const profileLabel =
          str(parsed.profile) ||
          str(accountRec?.profile) ||
          str(accountProfile.name) ||
          str(accountProfile.arn) ||
          null;
        const hasAccountObj = Boolean(accountRec && hasNonEmptyValue(accountRec));
        const loggedIn =
          parsed.logged_in === true ||
          parsed.loggedIn === true ||
          parsed.authenticated === true ||
          hasAccountObj ||
          Boolean(email || username || profileLabel);
        if (loggedIn) {
          const isApiKeyAccount = /api[_ -]?key/i.test(accountType || "");
          const orgOrWorkspace =
            profileLabel ||
            str(parsed.region) ||
            str(parsed.startUrl) ||
            str(parsed.start_url) ||
            str(accountRec?.region) ||
            str(accountRec?.startUrl) ||
            str(accountRec?.start_url) ||
            null;
          const plan =
            str(parsed.license) ||
            str(parsed.plan) ||
            str(parsed.provider) ||
            str(accountRec?.license) ||
            str(accountRec?.plan) ||
            accountType ||
            null;
          const account: AccountSummary = {
            id: email || username || profileLabel || accountType || "kiro-account",
            provider: "kiro",
            source: "native_store",
            authKind: isApiKeyAccount ? "api_key" : "subscription_oauth",
            status: "active",
            email,
            displayName: email || username || accountType || "Kiro Account",
            orgOrWorkspace,
            plan,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          };
          return {
            state: "ready",
            auth: makeAuth("single-account", "authenticated", [account], kiroMethods, "kiro-cli login", true),
          };
        }
        if (
          parsed.logged_in === false ||
          parsed.loggedIn === false ||
          parsed.authenticated === false ||
          ("account" in parsed && parsed.account === null)
        ) {
          return {
            state: "needs-login",
            message: "Kiro CLI is not signed in. Run kiro-cli login or set KIRO_API_KEY.",
            auth: makeAuth("single-account", "unauthenticated", [], kiroMethods, "kiro-cli login", true),
          };
        }
      }
      if (/not logged in|unauthenticated|login required|no active session/i.test(text)) {
        return {
          state: "needs-login",
          message: "Kiro CLI is not signed in. Run kiro-cli login or set KIRO_API_KEY.",
          auth: makeAuth("single-account", "unauthenticated", [], kiroMethods, "kiro-cli login", true),
        };
      }
      if (res.ok && text.length > 0) {
        const emailMatch = text.match(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/);
        const firstLine =
          text
            .split(/\r?\n/)
            .find((l) => l.trim().length > 0)
            ?.trim() ?? "Kiro Account";
        const account: AccountSummary = {
          id: emailMatch?.[0] || "kiro-account",
          provider: "kiro",
          source: "native_store",
          authKind: "subscription_oauth",
          status: "active",
          email: emailMatch?.[0] ?? null,
          displayName: emailMatch?.[0] ?? firstLine.slice(0, 80),
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], kiroMethods, "kiro-cli login", true),
        };
      }
      return {
        state: "unknown",
        auth: makeAuth("single-account", "unknown", [], kiroMethods, "kiro-cli login", true),
      };
    },
  },
  {
    id: "kimi",
    name: "Kimi Code",
    command: "kimi",
    args: ["acp"],
    defaultEnv: { KIMI_DISABLE_TELEMETRY: "1" },
    loginCommand: "kimi login",
    supportsCompactSlash: true,
    authTopology: "multi-provider",
    authMethods: kimiMethods,
    logoutArgs: ["logout"],
    modelCatalog: true,
    modelEffortOptions: true,
    inlineEffortSweep: { maxBudgetMs: 5_000 },
    preferHandshakeVersion: true,
    catalogTimeoutMs: 24_000,
    isolateDiscovery: isolateKimiDiscovery,
    // Verified against Kimi Code CLI v2.8+: ACP advertises `plan` (read-only planning), `default` (manual), `auto` (safe ops), and `yolo` (everything).
    modes: {
      "read-only": ["plan", "default", "manual"],
      ask: ["default", "manual"],
      auto: ["auto", "accept_edits", "acceptEdits"],
      full: ["yolo", "bypass"],
    },
    probeLogin: async (binary, env, signal): Promise<ProbeLoginReport> => {
      const accounts: AccountSummary[] = [];
      const addAccount = (acct: AccountSummary) => {
        if (!accounts.some((a) => a.id === acct.id)) accounts.push(acct);
      };

      const explicitKimiHome = env.KIMI_CODE_HOME?.trim() || "";
      const home = env.HOME || homedir();
      const kimiDirs = explicitKimiHome ? [explicitKimiHome] : [join(home, ".kimi-code"), join(home, ".kimi")];

      let diskState: {
        hasStoredCreds: boolean;
        configProviders: Map<string, KimiTomlProviderInfo>;
      } | null = null;

      const inspectKimiDisk = async () => {
        if (diskState) return diskState;
        const configProviders = new Map<string, KimiTomlProviderInfo>();
        let anyStoredCreds = false;
        for (const kimiHome of kimiDirs) {
          const [hasOauthDir, hasCredsDir, hasAuthJson, hasCredsJson, configToml] = await Promise.all([
            dirHasFiles(join(kimiHome, "oauth")),
            dirHasFiles(join(kimiHome, "credentials")),
            hasNonEmptyJsonSecrets(join(kimiHome, "auth.json")),
            hasNonEmptyJsonSecrets(join(kimiHome, "credentials.json")),
            readTextFile(join(kimiHome, "config.toml")),
          ]);
          const hasStoredCreds = hasOauthDir || hasCredsDir || hasAuthJson || hasCredsJson;
          if (hasStoredCreds) anyStoredCreds = true;
          const beforeCount = accounts.length;
          if (configToml) {
            for (const prov of parseKimiConfigTomlProviders(configToml, env)) {
              if (!configProviders.has(prov.id)) configProviders.set(prov.id, prov);
              const isOauth = prov.id.startsWith("managed:");
              const hasKeyringOauth = !explicitKimiHome && prov.oauthStorage === "keyring";
              const isDefaultHomeLoopback = !explicitKimiHome && Boolean(prov.baseUrl && isLoopbackUrl(prov.baseUrl));
              if (prov.hasApiKey || prov.hasEnvKey || isDefaultHomeLoopback) {
                addAccount({
                  id: `kimi:${prov.id}`,
                  provider: prov.id.replace(/^managed:/, ""),
                  source: prov.hasEnvKey && !prov.hasApiKey ? "host_env" : "native_store",
                  authKind: prov.baseUrl ? "custom_gateway" : "api_key",
                  status: "active",
                  email: null,
                  displayName: `Kimi · ${prov.id}`,
                  orgOrWorkspace: null,
                  plan: null,
                  endpoint: prov.baseUrl || env.KIMI_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim() || null,
                  expiresAt: null,
                  rateLimits: null,
                  isActive: accounts.length === 0,
                });
              } else if (isOauth && (hasStoredCreds || hasKeyringOauth)) {
                addAccount({
                  id: `kimi:${prov.id}`,
                  provider: prov.id.replace(/^managed:/, ""),
                  source: "native_store",
                  authKind: "subscription_oauth",
                  status: "active",
                  email: null,
                  displayName: "Kimi Account",
                  orgOrWorkspace: null,
                  plan: null,
                  endpoint: prov.baseUrl,
                  expiresAt: null,
                  rateLimits: null,
                  isActive: accounts.length === 0,
                });
              }
            }
          }
          if (accounts.length === beforeCount && hasStoredCreds) {
            addAccount({
              id: "kimi-oauth",
              provider: "kimi",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              email: null,
              displayName: "Kimi Account",
              orgOrWorkspace: null,
              plan: null,
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              isActive: accounts.length === 0,
            });
          }
        }
        diskState = { hasStoredCreds: anyStoredCreds, configProviders };
        return diskState;
      };

      // Fast zero-process disk check first (<1ms) when using the real binary; avoids spawning `kimi provider list`
      // (~500ms) sequentially before `kimi acp` catalog discovery.
      if (!env.RAMULUS_AGENT_KIMI_BIN?.trim()) {
        await inspectKimiDisk();
      }

      if (accounts.length === 0) {
        const res = await runCommand(binary, ["provider", "list"], {
          env: { ...env, KIMI_DISABLE_TELEMETRY: env.KIMI_DISABLE_TELEMETRY || "1" },
          timeoutMs: 6_000,
          ...(signal ? { signal } : {}),
        });
        if (res.ok && res.stdout.trim()) {
          const parsedProviders = parseKimiProviderList(res.stdout);
          if (parsedProviders.length > 0) {
            const disk = await inspectKimiDisk();
            for (const p of parsedProviders) {
              const cfgProv = disk.configProviders.get(p.id);
              const isOauth = p.source.toLowerCase().includes("oauth") || p.id.startsWith("managed:");
              if (cfgProv && !cfgProv.hasApiKey && !cfgProv.hasEnvKey) {
                const hasKeyringOauth = !explicitKimiHome && cfgProv.oauthStorage === "keyring";
                const isDefaultHomeLoopback =
                  !explicitKimiHome && Boolean(cfgProv.baseUrl && isLoopbackUrl(cfgProv.baseUrl));
                if (!isDefaultHomeLoopback && !(isOauth && (disk.hasStoredCreds || hasKeyringOauth))) {
                  // Skip cloned `config.toml` [providers.*] headers that have no inline api_key or local credentials.
                  continue;
                }
              }
              addAccount({
                id: `kimi:${p.id}`,
                provider: p.id.replace(/^managed:/, ""),
                source: "native_store",
                authKind: isOauth ? "subscription_oauth" : p.source === "inline" ? "custom_gateway" : "api_key",
                status: "active",
                email: null,
                displayName: isOauth ? "Kimi Account" : `Kimi · ${p.id}`,
                orgOrWorkspace: null,
                plan: p.models > 0 ? `${p.models} models` : null,
                endpoint: cfgProv?.baseUrl ?? null,
                expiresAt: null,
                rateLimits: null,
                isActive: accounts.length === 0,
              });
            }
          }
        }
      }

      if (accounts.length === 0) {
        await inspectKimiDisk();
      }

      if (env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim()) {
        addAccount({
          id: "kimi-api-key",
          provider: "kimi",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "Kimi API Key",
          orgOrWorkspace: null,
          plan: null,
          endpoint: env.KIMI_BASE_URL?.trim() || env.OPENAI_BASE_URL?.trim() || null,
          expiresAt: null,
          rateLimits: null,
          isActive: accounts.length === 0,
        });
      }

      if (accounts.length > 0) {
        const canLogout = accounts.some((a) => a.authKind === "subscription_oauth");
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", accounts, kimiMethods, "kimi login", canLogout),
        };
      }
      return {
        state: "needs-login",
        message: "Kimi Code is not signed in. Run `kimi login` or configure a provider in ~/.kimi-code/config.toml.",
        auth: makeAuth("multi-provider", "unauthenticated", [], kimiMethods, "kimi login", false),
      };
    },
  },
  {
    id: "codebuddy",
    liveEffort: true,
    name: "CodeBuddy",
    command: "codebuddy",
    args: ["--acp"],
    loginCommand: "codebuddy",
    authTopology: "single-account",
    authMethods: codebuddyMethods,
    modelCatalog: true,
    modelEffortOptions: true,
    supportsGoalState: true,
    inlineEffortSweep: { maxBudgetMs: 3_500 },
    catalogTimeoutMs: 14_000,
    isolateDiscovery: isolateCodebuddyDiscovery,
    // CodeBuddy Code supports Claude-style permission modes (`plan`, `default`, `acceptEdits`,
    // `bypassPermissions`/`fullAccess`/`yolo`) and `--dangerously-skip-permissions` for full access.
    nativeModes: ["ask", "auto"],
    modes: {
      "read-only": ["plan", "default"],
      ask: ["default", "ask"],
      auto: ["acceptEdits", "accept_edits", "auto"],
      full: ["bypassPermissions", "bypass_permissions", "fullAccess", "yolo"],
    },
    launchModes: {
      full: {
        args: ["--dangerously-skip-permissions"],
        liveModeFallback: ["bypassPermissions", "bypass_permissions", "fullAccess", "yolo"],
      },
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      if (env.CODEBUDDY_AUTH_TOKEN?.trim()) {
        const account: AccountSummary = {
          id: "codebuddy-auth-token",
          provider: "codebuddy",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "CodeBuddy Auth Token",
          orgOrWorkspace: env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim() || null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
        };
      }

      if (env.CODEBUDDY_API_KEY_DISABLED !== "1" && env.CODEBUDDY_API_KEY?.trim()) {
        const account: AccountSummary = {
          id: "codebuddy-api-key",
          provider: "codebuddy",
          source: "host_env",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: "CodeBuddy API Key",
          orgOrWorkspace: env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim() || null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
        };
      }

      const cbDir = env.CODEBUDDY_CONFIG_DIR?.trim() || join(env.HOME || homedir(), ".codebuddy");
      for (const credFile of ["auth.json", "credentials.json", ".credentials.json", "token.json"]) {
        const parsed = await readJsonFile(join(cbDir, credFile));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && hasNonEmptyValue(parsed)) {
          const rec = parsed as JsonObject;
          const email = str(rec.email) || str(obj(rec.user).email) || null;
          const username = str(rec.username) || str(rec.nickname) || str(obj(rec.user).name) || null;
          const account: AccountSummary = {
            id: email || username || "codebuddy-account",
            provider: "codebuddy",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email,
            displayName: email || username || "CodeBuddy Account",
            orgOrWorkspace: env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim() || str(rec.env) || null,
            plan: str(rec.plan) || null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          };
          return {
            state: "ready",
            auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
          };
        }
      }

      // CodeBuddy CLI v2 stores native OAuth sessions under <AppData>/CodeBuddyExtension/Data/Public/auth/*.info.
      const sharedSession = readCodebuddySharedAuthSessionSync(env);
      if (sharedSession) {
        const account: AccountSummary = {
          id: sharedSession.email || sharedSession.uid || sharedSession.nickname || "codebuddy-account",
          provider: "codebuddy",
          source: "native_store",
          authKind: "subscription_oauth",
          status: "active",
          email: sharedSession.email,
          displayName: sharedSession.email || sharedSession.nickname || "CodeBuddy Account",
          orgOrWorkspace: sharedSession.enterpriseName || env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim() || null,
          plan: sharedSession.authType,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
        };
      }

      const settingsJson = await readJsonFile(join(cbDir, "settings.json"));
      const settingsObj = obj(settingsJson);
      const settingsEnv = obj(settingsObj.env);
      const settingsAuthToken = str(settingsEnv.CODEBUDDY_AUTH_TOKEN);
      const settingsApiKey = env.CODEBUDDY_API_KEY_DISABLED !== "1" ? str(settingsEnv.CODEBUDDY_API_KEY) : "";
      const hasApiKeyHelper =
        env.CODEBUDDY_API_KEY_HELPER_DISABLED !== "1" && str(settingsObj.apiKeyHelper).trim().length > 0;
      if (
        isMeaningfulGatewaySecret(settingsAuthToken) ||
        isMeaningfulGatewaySecret(settingsApiKey) ||
        hasApiKeyHelper
      ) {
        const account: AccountSummary = {
          id: hasApiKeyHelper ? "codebuddy-api-key-helper" : "codebuddy-settings-auth",
          provider: "codebuddy",
          source: "native_store",
          authKind: "api_key",
          status: "active",
          email: null,
          displayName: isMeaningfulGatewaySecret(settingsAuthToken)
            ? "CodeBuddy Auth Token"
            : hasApiKeyHelper
              ? "CodeBuddy API Key Helper"
              : "CodeBuddy API Key",
          orgOrWorkspace:
            str(settingsEnv.CODEBUDDY_INTERNET_ENVIRONMENT) || env.CODEBUDDY_INTERNET_ENVIRONMENT?.trim() || null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
        };
      }

      const modelsJson = await readJsonFile(join(cbDir, "models.json"));
      if (modelsJson && typeof modelsJson === "object" && jsonObjectHasCredential(modelsJson)) {
        const rawList = Array.isArray(modelsJson) ? modelsJson : arr((modelsJson as JsonObject).models);
        const activeModelId = str(settingsObj.model)
          .trim()
          .replace(/^custom-local:/, "");
        const matchedEntry =
          (activeModelId ? rawList.map(obj).find((m) => str(m.id).trim() === activeModelId) : null) ??
          rawList.map(obj).find((m) => /^https?:\/\//i.test(str(m.url) || str(m.baseUrl))) ??
          null;
        const endpointUrl = matchedEntry ? str(matchedEntry.url) || str(matchedEntry.baseUrl) || null : null;
        const account: AccountSummary = {
          id: "codebuddy-models",
          provider: "codebuddy",
          source: "native_store",
          authKind: "custom_gateway",
          status: "active",
          email: null,
          displayName: "CodeBuddy Custom Models",
          orgOrWorkspace: null,
          plan: rawList.length > 0 ? `${rawList.length} models` : null,
          endpoint: endpointUrl && /^https?:\/\//i.test(endpointUrl) ? endpointUrl : null,
          expiresAt: null,
          rateLimits: null,
          isActive: true,
        };
        return {
          state: "ready",
          auth: makeAuth("single-account", "authenticated", [account], codebuddyMethods, "codebuddy"),
        };
      }

      if (await fileExists(join(cbDir, "settings.json"))) {
        // Credentials may reside in OS keychain; let ACP probe confirm readiness or report authRequired.
        return {
          state: "unknown",
          auth: makeAuth("single-account", "unknown", [], codebuddyMethods, "codebuddy"),
        };
      }

      return {
        state: "needs-login",
        message: "CodeBuddy is not signed in. Run codebuddy in a terminal to sign in or set CODEBUDDY_API_KEY.",
        auth: makeAuth("single-account", "unauthenticated", [], codebuddyMethods, "codebuddy"),
      };
    },
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    command: "hermes",
    args: ["acp"],
    defaultEnv: { HERMES_DISABLE_LAZY_INSTALLS: "1" },
    loginCommand: "hermes setup",
    authTopology: "multi-provider",
    authMethods: hermesMethods,
    modelCatalog: true,
    modelEffortOptions: true,
    sessionOnlyModel: true,
    resolveSessionModel: resolveHermesSessionModel,
    preferHandshakeVersion: true,
    // A cold local gateway loads plugins before session/new can return the catalog.
    catalogTimeoutMs: 55_000,
    loginTimeoutMs: 65_000,
    isolateDiscovery: isolateHermesDiscovery,
    nativeModes: ["auto"],
    modes: {
      ask: ["ask", "manual", "approve", "default"],
      auto: ["auto", "smart", "smart_approve", "accept_edits", "acceptEdits"],
      full: ["dont_ask", "yolo", "bypass", "full", "auto_approve"],
    },
    probeLogin: async (_binary, env): Promise<ProbeLoginReport> => {
      const explicitHermesHome = env.HERMES_HOME?.trim() || "";
      const home = env.HOME || homedir();
      const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
      const hermesDirs = explicitHermesHome ? [explicitHermesHome] : [join(home, ".hermes"), join(xdgConfig, "hermes")];
      const accounts: AccountSummary[] = [];
      const addAccount = (
        provider: string,
        source: AccountSummary["source"],
        authKind: AccountSummary["authKind"],
        displayName: string,
      ) => {
        const id = `hermes:${provider}`;
        if (accounts.some((a) => a.id === id)) return;
        accounts.push({
          id,
          provider,
          source,
          authKind,
          status: "active",
          email: null,
          displayName,
          orgOrWorkspace: null,
          plan: null,
          endpoint: env.OPENAI_BASE_URL?.trim() || env.ANTHROPIC_BASE_URL?.trim() || null,
          expiresAt: null,
          rateLimits: null,
          isActive: accounts.length === 0,
        });
      };

      let cfgYaml: string | null = null;
      for (const hermesHome of hermesDirs) {
        const [authChecks, dotEnvText, dirCfgYaml] = await Promise.all([
          Promise.all(
            ["portal_auth.json", "auth.json", "oauth.json"].map((f) => nonEmptyFileExists(join(hermesHome, f))),
          ),
          readTextFile(join(hermesHome, ".env")),
          readTextFile(join(hermesHome, "config.yaml")).then((v) => v ?? readTextFile(join(hermesHome, "config.yml"))),
        ]);

        if (authChecks.some(Boolean)) {
          addAccount("nous", "native_store", "subscription_oauth", "Nous Portal");
        }

        if (dotEnvText) {
          for (const provider of parseDotEnvSecretProviders(dotEnvText)) {
            addAccount(provider, "native_store", "api_key", `Hermes · ${provider}`);
          }
        }

        if (!cfgYaml && dirCfgYaml) cfgYaml = dirCfgYaml;
      }

      const envChecks: Array<[string | undefined, string, string]> = [
        [env.OPENROUTER_API_KEY, "openrouter", "OpenRouter API Key"],
        [env.NOUS_API_KEY, "nous", "Nous API Key"],
        [env.ANTHROPIC_API_KEY, "anthropic", "Anthropic API Key"],
        [env.OPENAI_API_KEY, "openai", "OpenAI API Key"],
        [env.GEMINI_API_KEY || env.GOOGLE_API_KEY, "google", "Google Gemini API Key"],
        [env.DEEPSEEK_API_KEY, "deepseek", "DeepSeek API Key"],
        [env.XAI_API_KEY, "xai", "xAI API Key"],
        [env.MISTRAL_API_KEY, "mistral", "Mistral API Key"],
        [env.GROQ_API_KEY, "groq", "Groq API Key"],
        [env.TOGETHER_API_KEY, "together", "Together API Key"],
        [env.MOONSHOT_API_KEY, "moonshot", "Moonshot API Key"],
        [env.ZHIPU_API_KEY, "zhipu", "Zhipu API Key"],
        [env.DASHSCOPE_API_KEY, "dashscope", "DashScope API Key"],
        [env.AWS_PROFILE, "bedrock", "AWS Bedrock"],
        [env.OLLAMA_HOST, "ollama", "Ollama Local"],
      ];
      for (const [val, provider, label] of envChecks) {
        if (val?.trim()) addAccount(provider, "host_env", "api_key", label);
      }

      const cfgBaseUrl = cfgYaml?.match(/^\s*base_url\s*:\s*["']?(https?:\/\/[^"'\s#]+)["']?/m)?.[1]?.trim() || null;
      const effectiveEndpoint = env.OPENAI_BASE_URL?.trim() || env.ANTHROPIC_BASE_URL?.trim() || cfgBaseUrl || null;
      if (effectiveEndpoint) {
        for (const acct of accounts) {
          if (!acct.endpoint) acct.endpoint = effectiveEndpoint;
          if (acct.authKind === "api_key") acct.authKind = "custom_gateway";
        }
      }

      if (accounts.length > 0) {
        return {
          state: "ready",
          auth: makeAuth("multi-provider", "authenticated", accounts, hermesMethods, "hermes setup"),
        };
      }

      if (cfgYaml && /(?:provider|model|base_url)\s*:/i.test(cfgYaml)) {
        // Local endpoint or portal profile may be configured in config.yaml without keys in .env.
        return {
          state: "unknown",
          auth: makeAuth("multi-provider", "unknown", [], hermesMethods, "hermes setup"),
        };
      }

      return {
        state: "needs-login",
        message: "Hermes Agent has no model provider configured. Run `hermes setup` or configure an API key.",
        auth: makeAuth("multi-provider", "unauthenticated", [], hermesMethods, "hermes setup"),
      };
    },
  },
];

export const additionalAcpAgents: readonly AcpAgentConfig[] = sortByExecutorOrder(rawAdditionalAcpAgents);
