// Pure detection, argument extraction, nested-call summarization, and output envelope parsing
// for Pi `codemode` and MCP Router `run_code` scripted tool calls.
import type { ItemOf, NestedToolCall } from "@ramulus/core";

export type CodemodeToolItem = Pick<ItemOf<"tool_call">, "title" | "input" | "nestedCalls">;

export interface CodemodeScriptOptions {
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export interface ParsedCodemodeInput {
  code: string | null;
  options: CodemodeScriptOptions | null;
  saveAs: string | null;
  extraJson: string | null;
}

export interface ParsedCodemodeOutput {
  statusHeader: "completed" | "failed" | null;
  wallTimeSec: number | null;
  mainOutput: string;
  consoleOutput: string | null;
  scriptError: string | null;
  fullOutputPath: string | null;
  savedImages: Array<{ path: string; meta: string }>;
}

export interface NestedCallsHeaderSummary {
  primary: string;
  secondary: string | null;
  runningCount: number;
  failedCount: number;
  totalCount: number;
  modelCostUsd: number;
}

const TOOL_NAMESPACE_PREFIX_RE = /^(?:default_api:|platform__|tool:|functions\.|mcp__(?:[^_]|_(?!_))+__)+/i;
const CODEMODE_TOOL_NAMES = new Set(["codemode", "code_mode", "run_code"]);
const OPTIONS_LINE_RE = /^\/\/\s*@options:\s*(\{[\s\S]*\})\s*$/;
const SCRIPT_HEADER_RE = /^Script (completed|failed)\r?\nWall time ([\d.]+) seconds\r?\nOutput:\r?\n?/;
const CONSOLE_BLOCK_RE = /(?:^|\r?\n)<console_output>\r?\n([\s\S]*?)\r?\n<\/console_output>(?=\r?\n|$)/;
const SCRIPT_ERROR_RE = /(?:^|\r?\n)Script error:\r?\n([\s\S]*)$/;
const FULL_OUTPUT_RE = /\[Full output:\s*([^\]]+?)(?:\s*\(read with offset\/limit\))?\]/g;
const SAVED_IMAGE_RE = /\[Image saved to\s+([^\s\]]+)\s+\(([^)]+)\)\]/g;

function normalizeToolName(raw: string): string {
  const head = raw.trimStart().split(/[\s:(]/, 1)[0] ?? "";
  return head.replace(TOOL_NAMESPACE_PREFIX_RE, "").toLowerCase();
}

/** True when a `tool_call` is a Pi `codemode`, MCP Router `run_code`, or nested-tool container call. */
export function isCodemodeToolCall(item: CodemodeToolItem): boolean {
  if (item.nestedCalls && item.nestedCalls.length > 0) return true;
  const norm = normalizeToolName(item.title);
  if (CODEMODE_TOOL_NAMES.has(norm)) return true;
  if (item.input && typeof item.input === "object" && !Array.isArray(item.input)) {
    const rec = item.input as Record<string, unknown>;
    if (typeof rec.code === "string" && /(?:^|\b)(?:codemode|code_mode|run_code)(?:\b|$)/i.test(item.title)) {
      return true;
    }
  }
  return false;
}

/** Extracts raw JS source, optional `// @options:` header, MCP `save_as`, and any extra input fields. */
export function extractCodemodeInput(input: unknown): ParsedCodemodeInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { code: null, options: null, saveAs: null, extraJson: null };
  }
  const rec = input as Record<string, unknown>;
  const rawCode = typeof rec.code === "string" ? rec.code.replace(/\r\n/g, "\n") : null;
  let code = rawCode;
  let options: CodemodeScriptOptions | null = null;

  if (rawCode !== null) {
    const firstNl = rawCode.indexOf("\n");
    const firstLine = firstNl >= 0 ? rawCode.slice(0, firstNl) : rawCode;
    const match = OPTIONS_LINE_RE.exec(firstLine.trim());
    if (match?.[1]) {
      try {
        const parsed = JSON.parse(match[1]) as Record<string, unknown>;
        const next: CodemodeScriptOptions = {};
        if (typeof parsed.timeout_ms === "number" && Number.isFinite(parsed.timeout_ms) && parsed.timeout_ms > 0) {
          next.timeoutMs = parsed.timeout_ms;
        }
        if (
          typeof parsed.max_output_tokens === "number" &&
          Number.isFinite(parsed.max_output_tokens) &&
          parsed.max_output_tokens > 0
        ) {
          next.maxOutputTokens = parsed.max_output_tokens;
        }
        if (next.timeoutMs !== undefined || next.maxOutputTokens !== undefined) {
          options = next;
          code = firstNl >= 0 ? rawCode.slice(firstNl + 1).replace(/^\n/, "") : "";
        }
      } catch {
        // Keep malformed options line inside the displayed script so errors remain debuggable.
      }
    }
    code = code !== null ? code.trimEnd() : null;
  }

  const saveAs = typeof rec.save_as === "string" && rec.save_as.trim() ? rec.save_as.trim() : null;
  const extraEntries = Object.entries(rec).filter(([k]) => k !== "code" && k !== "save_as");
  let extraJson: string | null = null;
  if (extraEntries.length > 0) {
    try {
      extraJson = JSON.stringify(Object.fromEntries(extraEntries), null, 2);
    } catch {
      extraJson = null;
    }
  }
  return { code, options, saveAs, extraJson };
}

/** Extracts a concise single-line preview from JS script source when no nested calls are present. */
export function extractScriptSummary(code: string | null, maxLen = 90): string | null {
  if (!code) return null;
  let start = 0;
  while (start < code.length) {
    const end = code.indexOf("\n", start);
    const rawLine = code.slice(start, end === -1 ? code.length : end);
    start = end === -1 ? code.length : end + 1;
    const trimmed = rawLine.trim();
    if (!trimmed || OPTIONS_LINE_RE.test(trimmed)) continue;
    const clean = trimmed
      .replace(/^\/\/\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
  }
  return null;
}

/** Read timing without scanning or normalizing a potentially large output body. */
export function codemodeOutputHeader(raw: string) {
  const match = SCRIPT_HEADER_RE.exec(raw);
  if (!match) return { statusHeader: null, wallTimeSec: null, offset: 0 };
  const statusHeader = match[1] === "failed" ? "failed" : "completed";
  const time = Number(match[2]);
  return {
    statusHeader,
    wallTimeSec: Number.isFinite(time) && time >= 0 ? time : null,
    offset: match[0].length,
  } as const;
}

/** Strips Pi's protocol envelope (`Script completed / Wall time / Output:`) and structures console/error/paths. */
export function parseCodemodeOutput(raw: string): ParsedCodemodeOutput {
  const { statusHeader, wallTimeSec, offset } = codemodeOutputHeader(raw);
  let body = raw.slice(offset).replace(/\r\n/g, "\n");

  let scriptError: string | null = null;
  const errMatch = SCRIPT_ERROR_RE.exec(body);
  if (errMatch) {
    scriptError = (errMatch[1] ?? "").trim() || null;
    body = body.slice(0, errMatch.index);
  }

  let consoleOutput: string | null = null;
  const consoleMatch = CONSOLE_BLOCK_RE.exec(body);
  if (consoleMatch) {
    consoleOutput = (consoleMatch[1] ?? "").trimEnd() || null;
    body = `${body.slice(0, consoleMatch.index)}${body.slice(consoleMatch.index + consoleMatch[0].length)}`;
  }

  let fullOutputPath: string | null = null;
  body = body.replace(FULL_OUTPUT_RE, (_m, path: string) => {
    const clean = path.trim();
    if (clean) fullOutputPath = clean;
    return "";
  });

  const savedImages: Array<{ path: string; meta: string }> = [];
  body = body.replace(SAVED_IMAGE_RE, (_m, path: string, meta: string) => {
    const cleanPath = path.trim();
    const cleanMeta = meta.trim();
    if (cleanPath) savedImages.push({ path: cleanPath, meta: cleanMeta });
    return "";
  });

  return {
    statusHeader,
    wallTimeSec,
    mainOutput: body.trim(),
    consoleOutput,
    scriptError,
    fullOutputPath,
    savedImages,
  };
}

/** Compact display label for a nested tool name (strips noisy `mcp__server__` prefixes gently). */
export function compactNestedToolName(name: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/i.exec(name);
  if (m?.[1] && m[2]) return `${m[1]}.${m[2]}`;
  return name;
}

/** Summarizes nested calls into a scannable one-line header digest. */
export function summarizeNestedCallsForHeader(
  calls: readonly NestedToolCall[],
  running: boolean,
): NestedCallsHeaderSummary {
  const totalCount = calls.length;
  let runningCount = 0;
  let failedCount = 0;
  let modelCostUsd = 0;
  const active: NestedToolCall[] = [];
  for (const c of calls) {
    if (c.status === "running") {
      runningCount++;
      active.push(c);
    } else if (c.status === "failed") {
      failedCount++;
    }
    if (typeof c.costUsd === "number" && c.costUsd > 0) {
      modelCostUsd += c.costUsd;
    }
  }

  if (running && active.length > 0) {
    if (active.length === 1 && active[0]) {
      return {
        primary: compactNestedToolName(active[0].name),
        secondary: active[0].summary ?? null,
        runningCount,
        failedCount,
        totalCount,
        modelCostUsd,
      };
    }
    const latestNames = active.slice(-3).map((c) => compactNestedToolName(c.name));
    return {
      primary: latestNames.join(" · "),
      secondary: null,
      runningCount,
      failedCount,
      totalCount,
      modelCostUsd,
    };
  }

  if (calls.length === 1 && calls[0]) {
    return {
      primary: compactNestedToolName(calls[0].name),
      secondary: calls[0].summary ?? null,
      runningCount,
      failedCount,
      totalCount,
      modelCostUsd,
    };
  }

  const ordered: Array<{ name: string; count: number }> = [];
  const indexByName = new Map<string, number>();
  for (const c of calls) {
    const label = compactNestedToolName(c.name);
    const idx = indexByName.get(label);
    if (idx !== undefined && ordered[idx]) {
      ordered[idx].count += 1;
    } else {
      indexByName.set(label, ordered.length);
      ordered.push({ name: label, count: 1 });
    }
  }
  const MAX_GROUPS = 4;
  const shown = ordered.slice(0, MAX_GROUPS).map((g) => (g.count > 1 ? `${g.name} ×${g.count}` : g.name));
  const extra = ordered.length - shown.length;
  if (extra > 0) shown.push(`+${extra}`);
  return {
    primary: shown.join(" · "),
    secondary: null,
    runningCount,
    failedCount,
    totalCount,
    modelCostUsd,
  };
}

/** Formats nested call duration in concise tabular units (`5ms`, `119ms`, `1.4s`, `1m 05s`). */
export function formatNestedDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

/** Formats model call cost (`$0.03`, `$0.0021`). */
export function formatNestedCost(usd: number): string {
  return `$${usd >= 0.01 ? usd.toFixed(2) : usd.toPrecision(2)}`;
}

/** Formats wall time seconds parsed from Pi's header (`0.2s`, `12.4s`, `1m 05s`). */
export function formatWallTimeSec(sec: number): string {
  if (sec < 60) return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m ${String(s).padStart(2, "0")}s`;
}
