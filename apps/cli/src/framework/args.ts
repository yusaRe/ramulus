// Deterministic CLI argument parser, duration parser, and file/stdin payload reader.
import { readFileSync } from "node:fs";
import { cliText } from "../i18n.ts";
import { CliError, EXIT_USAGE } from "./envelope.ts";

export interface ParsedArgs {
  positionals: string[];
  flags: Map<string, (string | boolean)[]>;
}

const VALUE_FLAGS = new Set([
  "graph-launch",
  "builtins",
  "account-input",
  "if-version",
  "member",
  "pool",
  "surface",
  "memory",
  "learn",
  "forget-workspace",
  "domain",
  "search",
  "if-revision",
  "action",
  "hash",
  "account",
  "pin",
  "compare-agent",
  "flow-id",
  "from-agent",
  "mirror",
  "method",
  "resume",
  "email",
  "region",
  "base-url",
  "account-id",
  "workspace-account",
  "output-version",
  "host",
  "hosts",
  "data-dir",
  "db",
  "command-id",
  "timeout",
  "input",
  "text-file",
  "workspace",
  "project",
  "create-project",
  "agent",
  "report",
  "agents",
  "executor",
  "model",
  "effort",
  "permission-mode",
  "permission",
  "profile",
  "suite",
  "parent",
  "branch",
  "base",
  "base-ref",
  "base-workspace",
  "watch",
  "detached",
  "ignore",
  "unignore",
  "carry-changes",
  "to-workspace",
  "new-worktree",
  "turn",
  "preset",
  "carried-context-from",
  "remote",
  "children",
  "body",
  "from",
  "from-ref",
  "into",
  "target",
  "target-host",
  "allow-peer",
  "dispatch-workspace",
  "host-maintenance",
  "target-workspace",
  "source",
  "path",
  "name",
  "title",
  "group",
  "group-key",
  "mode",
  "strategy",
  "message",
  "note",
  "summary",
  "summary-file",
  "status",
  "objective",
  "background",
  "decision",
  "constraint",
  "criterion",
  "done-when",
  "ref",
  "depends-on",
  "gate",
  "timeout-sec",
  "max-retries",
  "fallback-executor",
  "max-concurrency",
  "wait-mode",
  "to",
  "option",
  "reply",
  "answer",
  "question",
  "cadence",
  "hour",
  "minute",
  "weekday",
  "missed",
  "missed-policy",
  "file",
  "files",
  "out",
  "kind",
  "fidelity",
  "work",
  "variant",
  "version",
  "format",
  "vibe",
  "url",
  "remote",
  "depth",
  "limit",
  "tail",
  "tail-lines",
  "pattern",
  "until",
  "state",
  "attention",
  "query",
  "q",
  "root",
  "coordination",
  "assignment",
  "capability",
  "confirm",
  "route",
  "alias",
  "invitation",
  "cron",
  "at",
  "observe-after",
  "settle-ms",
  "max-edge",
  "observed-frame-seq",
  "expected-geometry-epoch",
  "live-sub-mode",
  "sub-mode",
  "nw",
  "nh",
  "ttl-ms",
  "confirm-timeout-ms",
  "ids",
  "timezone",
  "prompt",
  "text",
  "cols",
  "rows",
  "area",
  "extension",
  "id",
  "key",
  "value",
  "tag",
  "preferred-host",
  "next-action",
  "finding",
  "finding-json",
  "artifact",
  "audio",
  "pronunciation",
  "entry-file",
  "directory",
  "revision",
  "content",
  "event",
  "matcher",
  "command",
  "description",
  "after",
  "before",
  "range",
  "carried-context-from",
  "preset",
  "requested-capability",
  "warn",
  "app",
  "display",
  "width",
  "height",
  "since",
  "screenshot",
  "max-elements",
  "token",
  "op",
  "menu-path",
  "lease-id",
  "nx",
  "ny",
  "epoch",
  "keys",
  "dx",
  "dy",
  "to-nx",
  "to-ny",
  "button",
  "click-count",
  "modifiers",
  "reason",
  "output",
  "session",
  "turn",
  "before-turn",
  "after-turn",
  "up-to-turn",
  "preset",
  "bucket",
  "origin",
  "has",
  "sort",
  "cursor",
  "cwd",
  "companion",
  "intent",
  "mood",
  "mime",
  "choice",
  "matter",
  "urgency",
  "before-seq",
  "after-seq",
  "seq",
  "decision",
  "request",
  "message",
  "brief",
  "task",
  "worker",
  "delegation",
  "attachment",
  "needs-input",
  "slug",
  "notes",
  "tier",
  "topic",
  "keywords",
  "workspace-ref",
  "workspace-branch",
  "workspace-path",
  "imp",
  "importance",
  "conf",
  "confidence",
  "expires",
  "supersedes",
  "proposal",
  "rollback",
  "type",
  "event-type",
  "event-types",
  "base-path",
  "glob",
  "globs",
  "filter",
  "field",
  "fields",
  "instruction-brief",
  "grant-cap",
  "debounce",
  "cooldown",
  "coalesce",
  "overlap",
  "quiet-hours",
  "trigger",
  "data-file",
  "data",
  "enrollment-key",
  "html",
  "lib",
  "libs",
  "op-id",
  "parent-executor",
  "slot",
  "role",
  "fallback",
  "enabled",
  "heterogeneous",
  "args",
  "arg",
  "env",
  "icon",
  "tagline",
  "channel",
  "homepage",
  "cmd",
  "lifecycle",
  "signal",
  "selector",
  "max-nodes",
  "viewport",
  "appearance",
  "zoom",
  "level",
  "expr",
  "quality",
  "fps",
  "codec",
  "settle",
  "isolation",
  "backend",
  "color",
  "handoff-id",
  "scale",
  "pid",
  "window-id",
  "image",
  "max-depth",
  "display-name",
  "browser",
  "scenario",
  "browser-session",
  "computer-session",
  "expected-output",
  "login-args",
  "api-key-env",
  "auth-topology",
  "docs-url",
  "port",
  "bearer-env",
  "names",
  "frame",
  "species",
  "eyes",
  "focus",
  "outline",
  "crop",
  "effects",
  "coat",
  "accent",
  "eye-color",
  "eye-style",
  "accessories",
  "colorway",
  "backup",
  "motion",
  "glow",
  "label",
  "spec",
  "scope",
  "template",
  "subpath",
  "outcome",
  "instructions",
  "provider",
  "voice",
  "endpoint-url",
  "max-fps",
]);

export interface ParseArgvOptions {
  /** Additional flag names that consume the next argument as their value. */
  valueFlags?: ReadonlySet<string>;
  /** Flag names explicitly declared boolean for the active command (overrides global VALUE_FLAGS). */
  booleanFlags?: ReadonlySet<string>;
}

const GLOBAL_FLAGS_SET = new Set([
  "full",
  "json",
  "quiet",
  "q",
  "host",
  "hosts",
  "all-hosts",
  "command-id",
  "timeout",
  "help",
  "h",
  "version",
]);

export function parseArgv(argv: readonly string[], options?: ParseArgvOptions): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, (string | boolean)[]>();
  const add = (key: string, val: string | boolean) => {
    const arr = flags.get(key) ?? [];
    arr.push(val);
    flags.set(key, arr);
  };
  const takesValue = (key: string): boolean => {
    if (options?.booleanFlags?.has(key)) return false;
    // Keep --fast as a switch for creation. Configuration needs explicit on/off.
    if (key === "fast" && positionals[0] === "agent" && ["configure", "defaults"].includes(positionals[1] ?? ""))
      return true;
    return Boolean(options?.valueFlags?.has(key) || VALUE_FLAGS.has(key));
  };
  const isKnownFlagToken = (tok: string): boolean => {
    if (tok === "--") return true;
    if (!tok.startsWith("--")) return false;
    const eq = tok.indexOf("=");
    const name = eq > 2 ? tok.slice(2, eq) : tok.slice(2);
    return Boolean(
      GLOBAL_FLAGS_SET.has(name) ||
        VALUE_FLAGS.has(name) ||
        options?.valueFlags?.has(name) ||
        options?.booleanFlags?.has(name),
    );
  };

  let stopFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? "";
    if (stopFlags) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopFlags = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      add("help", true);
      continue;
    }
    if (token === "-V" || (token === "--version" && positionals.length === 0)) {
      add("version", true);
      continue;
    }
    if (token === "-q" || token === "--quiet") {
      add("quiet", true);
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq > 2) {
        const key = token.slice(2, eq);
        const val = token.slice(eq + 1);
        add(key, val);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (takesValue(key) && next !== undefined && (!next.startsWith("--") || !isKnownFlagToken(next))) {
          add(key, next);
          i++;
        } else {
          add(key, true);
        }
      }
      continue;
    }
    positionals.push(token);
  }
  return { positionals, flags };
}

export function flagBool(parsed: ParsedArgs, ...names: string[]): boolean {
  for (const name of names) {
    const vals = parsed.flags.get(name);
    if (!vals?.length) continue;
    const last = vals.at(-1);
    if (typeof last === "boolean") return last;
    return last !== "false" && last !== "0";
  }
  return false;
}

export function flagStr(parsed: ParsedArgs, ...names: string[]): string | undefined {
  for (const name of names) {
    const vals = parsed.flags.get(name);
    if (!vals?.length) continue;
    const last = vals.at(-1);
    if (typeof last === "string") return last;
  }
  return undefined;
}

export function flagList(parsed: ParsedArgs, ...names: string[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const vals = parsed.flags.get(name);
    if (!vals) continue;
    for (const v of vals) {
      if (typeof v === "string") out.push(v);
    }
  }
  return out;
}

export function flagInt(parsed: ParsedArgs, name: string): number | undefined {
  const raw = flagStr(parsed, name);
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) {
    throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_flag", message: `--${name} must be an integer` });
  }
  return n;
}

export function parseDurationMs(raw: string | undefined, defaultMs: number): number {
  if (!raw) return defaultMs;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i.exec(raw.trim());
  const rawValue = m?.[1];
  if (!m || rawValue === undefined) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_duration",
      message: `Invalid duration "${raw}" (examples: 30s, 5m, 500ms)`,
    });
  }
  const value = Number.parseFloat(rawValue);
  const unit = (m[2] ?? "s").toLowerCase();
  if (unit === "ms") return Math.round(value);
  if (unit === "s") return Math.round(value * 1000);
  if (unit === "m") return Math.round(value * 60_000);
  return Math.round(value * 3_600_000);
}

export function readPayloadText(pathOrDash: string): string {
  if (pathOrDash === "-") return readFileSync(0, "utf8");
  try {
    return readFileSync(pathOrDash, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "file_not_found",
        message: `File not found: ${pathOrDash}`,
        hint: "Provide an existing file path or `-` to read from stdin.",
      });
    }
    throw err;
  }
}

export function readJsonInput(parsed: ParsedArgs, flagNames: readonly string[] = ["input"]): unknown | null {
  const inputVal = flagStr(parsed, ...flagNames);
  if (!inputVal) return null;
  const trimmed = inputVal.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_json_input",
        message: cliText("Invalid inline JSON in --input", "--input 中的 JSON 格式无效"),
      });
    }
  }
  let raw: string;
  try {
    raw = inputVal === "-" ? readFileSync(0, "utf8") : readFileSync(inputVal, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "file_not_found",
        message: `Input file not found: ${inputVal}`,
        hint: "Pass an existing file path, `--input -` for stdin, or inline JSON starting with `{` or `[`.",
      });
    }
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "input_read_error",
      message: `Cannot read --input ${inputVal}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_json_input",
      message: cliText("Invalid JSON in --input", "--input 中的 JSON 格式无效"),
    });
  }
}

export function readTextOption(parsed: ParsedArgs, positionalFallback?: string): string | undefined {
  const file = flagStr(parsed, "text-file");
  if (file) return readPayloadText(file);
  if (flagBool(parsed, "stdin")) return readFileSync(0, "utf8");
  return flagStr(parsed, "text", "prompt") ?? positionalFallback;
}
