// Agent lifecycle, multi-level recursive delegation, DAG assignments, structured reports,
// cross-Agent Q&A, SSE blocking wait, compact conversation reads, search, and Graph queries.
import {
  type AgentReport,
  type Assignment,
  AssignmentDagNodeInput,
  type ContextBundle,
  ContextCarryPreset,
  ContextRef,
  type CrossAgentQuestion,
  contextRefFromRamulusUri,
  GuidanceScenario,
  normalizeAgentIdInput,
  PermissionMode,
  type Receipt,
  type ReportArtifact,
  type ReportFinding,
  type Snapshot,
} from "@ramulus/core";
import { z } from "zod";
import {
  flagBool,
  flagInt,
  flagList,
  flagStr,
  type ParsedArgs,
  parseDurationMs,
  readJsonInput,
  readPayloadText,
  readTextOption,
} from "../framework/args.ts";
import {
  isAgentMode,
  requireHostMethod,
  resolveSingleTarget,
  resolveTargets,
  waitUntilHostEvent,
} from "../framework/client.ts";
import {
  assertReceiptAccepted,
  CliError,
  EXIT_AUTH,
  EXIT_CONFLICT,
  EXIT_NOT_FOUND,
  EXIT_USAGE,
} from "../framework/envelope.ts";
import { listing, preview } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { selectWorkspace } from "../framework/workspace-selector.ts";
import { cliName, cliText } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { registerAgentConfig } from "./agent-config.ts";
import { registerAgentDefaults } from "./agent-defaults.ts";
import { formatSearchQualifier } from "./history.ts";

interface RefParseContext {
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  dataEpoch?: string | undefined;
  repoKey?: string | undefined;
}

const KNOWN_REF_SCHEMES = new Set(["file", "report", "artifact", "commit", "diff", "agent"]);

function parseContextRefShorthand(raw: string, ctx: RefParseContext): ContextRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    let jsonVal: unknown;
    try {
      jsonVal = JSON.parse(trimmed);
    } catch {
      throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_ref", message: `Invalid JSON in --ref: ${trimmed}` });
    }
    const parsedRef = ContextRef.safeParse(jsonVal);
    if (!parsedRef.success) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Invalid ContextRef in --ref: ${parsedRef.error.issues[0]?.message ?? "schema mismatch"}`,
      });
    }
    return parsedRef.data;
  }
  if (/^ramulus:\/\//i.test(trimmed)) {
    const fromUri = contextRefFromRamulusUri(trimmed, {
      hostId: ctx.hostId ?? "local",
      dataEpoch: ctx.dataEpoch ?? "local",
      workspaceId: ctx.workspaceId,
    });
    if (!fromUri) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: `Cannot convert --ref URI "${trimmed}" into a ContextRef (check required workspace/assignment/host parameters).`,
      });
    }
    return fromUri;
  }
  if (trimmed.startsWith("report:")) {
    const [assignmentId, reportId] = trimmed.slice("report:".length).split(":");
    if (!assignmentId || !reportId) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Use --ref report:<assignmentId>:<reportId>",
      });
    }
    return { kind: "report", assignmentId, reportId };
  }
  if (trimmed.startsWith("artifact:")) {
    const rest = trimmed.slice("artifact:".length).trim();
    const eq = rest.indexOf("=");
    const label = eq > 0 ? rest.slice(0, eq).trim() : rest;
    const uriOrPath = eq > 0 ? rest.slice(eq + 1).trim() : rest;
    if (!uriOrPath) return null;
    return { kind: "artifact", label: label || uriOrPath, uriOrPath };
  }
  if (trimmed.startsWith("commit:")) {
    const rest = trimmed.slice("commit:".length).trim();
    if (!rest) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Use --ref commit:<rev> or commit:<repoKey>:<rev>",
      });
    }
    const colon = rest.indexOf(":");
    const repoKey = colon > 0 ? rest.slice(0, colon).trim() : (ctx.repoKey ?? ctx.workspaceId ?? "default");
    const rev = colon > 0 ? rest.slice(colon + 1).trim() : rest;
    if (!repoKey || !rev) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Use --ref commit:<rev> or commit:<repoKey>:<rev>",
      });
    }
    return { kind: "commit", repoKey: repoKey.slice(0, 64), rev: rev.slice(0, 128) };
  }
  if (trimmed.startsWith("diff:")) {
    const rest = trimmed.slice("diff:".length).trim();
    const dots = rest.indexOf("..");
    const baseWorkspaceId = dots > 0 ? rest.slice(0, dots).trim() : "";
    const targetWorkspaceId = dots > 0 ? rest.slice(dots + 2).trim() : "";
    if (!baseWorkspaceId || !targetWorkspaceId) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Use --ref diff:<baseWorkspaceId>..<targetWorkspaceId>",
      });
    }
    return { kind: "diff", baseWorkspaceId, targetWorkspaceId };
  }
  if (trimmed.startsWith("agent:")) {
    const rest = trimmed.slice("agent:".length).trim();
    const isUri = /^ramulus:\/\//i.test(rest);
    const colon = isUri ? -1 : rest.indexOf(":");
    const rawAgentId = colon > 0 ? rest.slice(0, colon).trim() : rest;
    const summary =
      colon > 0
        ? rest
            .slice(colon + 1)
            .trim()
            .slice(0, 400)
        : "";
    const agentId = normalizeAgentIdInput(rawAgentId);
    if (!agentId) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_ref",
        message: "Use --ref agent:<agentId>[:<summary>]",
      });
    }
    return {
      kind: "agent",
      agentRef: {
        hostId: ctx.hostId ?? "local",
        dataEpoch: ctx.dataEpoch ?? "local",
        agentId,
        workspaceId: ctx.workspaceId ?? "local",
      },
      summary,
    };
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]+):/.exec(trimmed);
  if (schemeMatch?.[1] && !KNOWN_REF_SCHEMES.has(schemeMatch[1].toLowerCase())) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_ref",
      message: `Unknown --ref prefix "${schemeMatch[1]}:". Supported prefixes: file:, commit:, diff:, report:, agent:, artifact:, ramulus://, or JSON.`,
    });
  }
  const filePath = trimmed.startsWith("file:") ? trimmed.slice("file:".length).trim() : trimmed;
  if (!filePath) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_ref",
      message: "Use --ref file:<path>",
    });
  }
  if (!ctx.workspaceId) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_ref",
      message: "Provide --workspace when using shorthand file --ref",
    });
  }
  return { kind: "file", workspaceId: ctx.workspaceId, path: filePath };
}

function buildContextBundle(
  parsed: Parameters<typeof flagStr>[0],
  fallbackObjective?: string,
  refCtx: RefParseContext = {},
): ContextBundle {
  const fromJson = readJsonInput(parsed);
  if (fromJson && typeof fromJson === "object" && "objective" in (fromJson as Record<string, unknown>)) {
    const obj = fromJson as Record<string, unknown>;
    const expectedReportFormat =
      typeof obj.expectedReportFormat === "string"
        ? obj.expectedReportFormat
        : typeof obj.expectedOutput === "string"
          ? obj.expectedOutput
          : undefined;
    return {
      objective: String(obj.objective ?? ""),
      background: typeof obj.background === "string" ? obj.background : "",
      decisions: Array.isArray(obj.decisions) ? obj.decisions.map(String) : [],
      constraints: Array.isArray(obj.constraints) ? obj.constraints.map(String) : [],
      acceptanceCriteria: Array.isArray(obj.acceptanceCriteria) ? obj.acceptanceCriteria.map(String) : [],
      refs: Array.isArray(obj.refs) ? (obj.refs as ContextBundle["refs"]) : [],
      ...(expectedReportFormat ? { expectedReportFormat } : {}),
    };
  }
  const objective = flagStr(parsed, "objective", "brief") ?? readTextOption(parsed, fallbackObjective);
  if (!objective) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "missing_objective",
      message: "Provide --objective <text> (or --brief), --text-file <file>, or --input <bundle.json>",
    });
  }
  const rawRefs = flagList(parsed, "ref");
  const refs: ContextBundle["refs"] = [];
  for (const raw of rawRefs) {
    const parsedRef = parseContextRefShorthand(raw, refCtx);
    if (parsedRef) refs.push(parsedRef);
  }
  const expectedReportFormat = flagStr(parsed, "expected-output");
  return {
    objective,
    background: flagStr(parsed, "background") ?? "",
    decisions: flagList(parsed, "decision"),
    constraints: flagList(parsed, "constraint"),
    acceptanceCriteria: flagList(parsed, "criterion", "done-when"),
    refs,
    ...(expectedReportFormat ? { expectedReportFormat } : {}),
  };
}

function normalizeReportStatus(raw: string): "done" | "partial" | "blocked" | "failed" {
  const lower = raw.trim().toLowerCase();
  if (lower === "done" || lower === "completed" || lower === "complete" || lower === "ok" || lower === "success") {
    return "done";
  }
  if (lower === "partial") return "partial";
  if (lower === "blocked") return "blocked";
  if (lower === "failed" || lower === "error" || lower === "fail") return "failed";
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "invalid_status",
    message: `Invalid --status "${raw}". Expected done | partial | blocked | failed.`,
  });
}

function parseFindingShorthand(raw: string): ReportFinding {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_finding",
      message: "Empty --finding value. Use [severity:]title[:detail].",
    });
  }
  if (trimmed.startsWith("{")) {
    let parsedVal: unknown;
    try {
      parsedVal = JSON.parse(trimmed);
    } catch {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_finding",
        message: `Invalid JSON in --finding: ${trimmed}`,
      });
    }
    if (
      !parsedVal ||
      typeof parsedVal !== "object" ||
      typeof (parsedVal as Record<string, unknown>).title !== "string"
    ) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_finding",
        message: "JSON --finding must be an object with at least a `title` string.",
      });
    }
    const rec = parsedVal as Record<string, unknown>;
    const rawSev = typeof rec.severity === "string" ? rec.severity.toLowerCase() : "info";
    const severity: ReportFinding["severity"] =
      rawSev === "warn" || rawSev === "warning"
        ? "warn"
        : rawSev === "error" || rawSev === "blocker" || rawSev === "info"
          ? rawSev
          : "info";
    return {
      severity,
      title: String(rec.title).trim().slice(0, 200),
      detail: typeof rec.detail === "string" ? rec.detail.slice(0, 2_000) : "",
      ...(typeof rec.location === "string" && rec.location.trim()
        ? { location: rec.location.trim().slice(0, 300) }
        : {}),
    };
  }
  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return { severity: "info", title: trimmed.slice(0, 200), detail: "" };
  }
  const head = trimmed.slice(0, firstColon).trim();
  const rest = trimmed.slice(firstColon + 1).trim();
  const headLower = head.toLowerCase();
  if (
    headLower === "info" ||
    headLower === "warn" ||
    headLower === "warning" ||
    headLower === "error" ||
    headLower === "blocker"
  ) {
    const severity: ReportFinding["severity"] = headLower === "warning" ? "warn" : headLower;
    const secondColon = rest.indexOf(":");
    const title = (secondColon === -1 ? rest : rest.slice(0, secondColon)).trim();
    const detail = secondColon === -1 ? "" : rest.slice(secondColon + 1).trim();
    if (!title) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_finding",
        message: `Missing finding title in --finding "${raw}". Use severity:title[:detail].`,
      });
    }
    return { severity, title: title.slice(0, 200), detail: detail.slice(0, 2_000) };
  }
  if (!head) {
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_finding",
      message: `Missing finding title in --finding "${raw}". Use [severity:]title[:detail].`,
    });
  }
  return { severity: "info", title: head.slice(0, 200), detail: rest.slice(0, 2_000) };
}

function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function normalizeDagNodesInput(
  rawNodes: readonly unknown[],
  defaultWorkspaceId?: string,
  env?: NodeJS.ProcessEnv,
): AssignmentDagNodeInput[] {
  return rawNodes.map((raw, idx) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_dag_node",
        message: `DAG node at index ${idx} must be a JSON object.`,
      });
    }
    const node = raw as Record<string, unknown>;
    const rawKey = node.key ?? node.id ?? `n${idx + 1}`;
    const key = String(rawKey).trim();
    const rawTargetWs = node.targetWorkspaceId ?? node.workspaceId ?? defaultWorkspaceId;
    const targetWorkspaceId = typeof rawTargetWs === "string" ? rawTargetWs.trim() : "";
    if (!targetWorkspaceId) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "missing_workspace",
        message: `DAG node "${key}" is missing targetWorkspaceId (or workspaceId) and RAMULUS_WORKSPACE_ID is unset.`,
      });
    }
    const rawTargetHost = node.targetHostId !== undefined ? node.targetHostId : node.hostId;
    const rawPerm = node.permissionMode !== undefined ? node.permissionMode : node.permission;
    let permissionMode: PermissionMode | undefined;
    if (rawPerm !== undefined) {
      const parsedPerm = PermissionMode.safeParse(rawPerm);
      if (!parsedPerm.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_permission_mode",
          message: `DAG node "${key}" has invalid permissionMode "${String(rawPerm)}". Expected ${PermissionMode.options.join(" | ")}.`,
        });
      }
      permissionMode = parsedPerm.data;
    }
    const rawDeps = node.dependsOnKeys !== undefined ? node.dependsOnKeys : node.dependsOn;
    const dependsOnKeys = asStringList(rawDeps)
      .map((s) => s.trim())
      .filter(Boolean);

    const rawCtx =
      node.context && typeof node.context === "object" && !Array.isArray(node.context)
        ? (node.context as Record<string, unknown>)
        : {};
    const objectiveRaw = rawCtx.objective ?? node.objective ?? node.brief ?? "";
    const objective = typeof objectiveRaw === "string" ? objectiveRaw.trim() : String(objectiveRaw).trim();
    if (!objective) {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "missing_objective",
        message: `DAG node "${key}" is missing context.objective (or top-level objective).`,
      });
    }
    const backgroundRaw = rawCtx.background ?? node.background ?? "";
    const decisions = asStringList(rawCtx.decisions ?? node.decisions);
    const constraints = asStringList(rawCtx.constraints ?? node.constraints);
    const acceptanceCriteria = asStringList(rawCtx.acceptanceCriteria ?? node.acceptanceCriteria ?? node.criteria);
    const rawRefsList = Array.isArray(rawCtx.refs) ? rawCtx.refs : Array.isArray(node.refs) ? node.refs : [];
    const refs: ContextBundle["refs"] = [];
    for (const r of rawRefsList) {
      if (typeof r === "string") {
        const parsedRef = parseContextRefShorthand(r, {
          workspaceId: targetWorkspaceId,
          hostId: env?.RAMULUS_HOST_ID ?? "local",
          dataEpoch: env?.RAMULUS_DATA_EPOCH ?? "local",
        });
        if (parsedRef) refs.push(parsedRef);
      } else if (r && typeof r === "object") {
        refs.push(r as ContextBundle["refs"][number]);
      }
    }
    const expectedReportFormatRaw =
      rawCtx.expectedReportFormat ?? node.expectedReportFormat ?? rawCtx.expectedOutput ?? node.expectedOutput;
    const expectedReportFormat =
      typeof expectedReportFormatRaw === "string" && expectedReportFormatRaw.trim()
        ? expectedReportFormatRaw.trim()
        : undefined;

    const context: ContextBundle = {
      objective,
      background: typeof backgroundRaw === "string" ? backgroundRaw : String(backgroundRaw),
      decisions,
      constraints,
      acceptanceCriteria,
      refs,
      ...(expectedReportFormat ? { expectedReportFormat } : {}),
    };

    const rawTitle = typeof node.title === "string" ? node.title.trim() : "";
    const title = (rawTitle || objective).slice(0, 160);

    const rawGate = node.gate ?? "auto";
    if (rawGate !== "auto" && rawGate !== "human" && rawGate !== "coordinator") {
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_gate",
        message: `DAG node "${key}" has invalid gate "${String(rawGate)}". Expected auto | human | coordinator.`,
      });
    }

    let createWorktree = node.createWorktree as AssignmentDagNodeInput["createWorktree"];
    if (createWorktree && typeof createWorktree === "object" && !Array.isArray(createWorktree)) {
      const wt = createWorktree as Record<string, unknown>;
      if (!wt.sourceWorkspaceId) {
        createWorktree = { ...wt, sourceWorkspaceId: targetWorkspaceId } as AssignmentDagNodeInput["createWorktree"];
      }
    }

    const normalized: Record<string, unknown> = {
      key,
      title,
      targetWorkspaceId,
      model: node.model !== undefined ? node.model : null,
      effort: node.effort !== undefined ? node.effort : null,
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      dependsOnKeys,
      gate: rawGate,
      context,
      mentions: Array.isArray(node.mentions) ? node.mentions : [],
    };
    if (rawTargetHost !== undefined) normalized.targetHostId = rawTargetHost;
    if (createWorktree !== undefined) normalized.createWorktree = createWorktree;
    if (node.profile !== undefined) normalized.profile = node.profile;
    if (node.executor !== undefined) normalized.executor = node.executor;
    if (node.fast !== undefined) normalized.fast = node.fast;
    if (node.timeoutSec !== undefined) normalized.timeoutSec = node.timeoutSec;
    if (node.retryPolicy !== undefined) normalized.retryPolicy = node.retryPolicy;

    const checked = AssignmentDagNodeInput.safeParse(normalized);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
      throw new CliError({
        exitCode: EXIT_USAGE,
        code: "invalid_dag_node",
        message: `Invalid DAG node "${key}": ${path}${issue?.message ?? "schema validation failed"}`,
      });
    }
    return checked.data;
  });
}

function splitNormalizedAgentIds(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const id = normalizeAgentIdInput(part);
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

function splitIds(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    for (const part of raw.split(",")) {
      const id = part.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

const ACTIVE_WORK_RUN_STATUSES = new Set(["queued", "held", "starting", "running", "stopping"]);
const SETTLED_AGENT_STATES = new Set(["idle", "done", "failed", "interrupted", "unknown"]);
const TERMINAL_AGENT_STATES = new Set(["done", "failed", "interrupted"]);
const TERMINAL_ASSIGNMENT_STATUSES = new Set(["completed", "partial", "failed", "cancelled", "unknown"]);
const AGENT_WAIT_UNTIL_MODES = new Set(["settled", "attention", "idle", "terminal", "any-change"]);
const ASSIGNMENT_WAIT_UNTIL_MODES = new Set(["settled", "attention"]);

interface InlineReportSummary {
  id: string;
  status: AgentReport["status"];
  summary: string;
  findings?: ReportFinding[];
  artifacts?: ReportArtifact[];
  nextAction?: string;
}

function formatInlineReport(report: AgentReport | undefined): InlineReportSummary | null {
  if (!report) return null;
  return {
    id: report.id,
    status: report.status,
    summary: report.summary,
    ...(report.findings.length > 0 ? { findings: report.findings } : {}),
    ...(report.artifacts.length > 0 ? { artifacts: report.artifacts } : {}),
    ...(report.nextAction ? { nextAction: report.nextAction } : {}),
  };
}

function submission(receipt: Receipt, parsed: ParsedArgs, env: NodeJS.ProcessEnv) {
  const result = receipt.result;
  const follow = result?.assignmentId
    ? ["assignment", "wait", result.assignmentId]
    : result?.coordinationId
      ? ["assignment", "wait", "--coordination", result.coordinationId]
      : result?.agentId
        ? ["agent", "wait", result.agentId]
        : [];
  const host = flagStr(parsed, "host");
  const next = follow.length ? [...(host ? ["--host", host] : []), ...follow] : undefined;
  const ids = [
    result?.assignmentId,
    result?.assignmentIds,
    result?.coordinationId,
    result?.agentId,
    result?.workspaceId,
    receipt.commandId,
  ].filter(Boolean);
  const lines = [terminalText([cliText("Accepted", "已受理", env), ...ids].join(" · "))];
  if (next?.every((s) => /^[a-zA-Z0-9_.:-]+$/.test(s)))
    lines.push(`${cliText("Next", "下一步", env)}  ${cliName(env)} ${next.join(" ")}`);
  return { data: { ...result, commandId: receipt.commandId, next }, text: lines.join("\n") };
}

function waitView(
  wait: {
    wakeReason: string;
    agents?: Record<string, { state: string; attention: string | null; latestReport?: InlineReportSummary }>;
    assignments?: Record<
      string,
      {
        status: string;
        attention: string | null;
        latestReport: InlineReportSummary | null;
        toAgentId: string | null;
        blockerDetail: Assignment["blockerDetail"];
      }
    >;
    pending: string[];
    settled: string[];
    questions: ReturnType<typeof formatQuestionSummary>[];
    attention: unknown[];
    stalled?: unknown[];
    coordinationId?: string | null;
  },
  env: NodeJS.ProcessEnv,
  receipt?: Receipt,
) {
  const rows = Object.entries(wait.assignments ?? wait.agents ?? {}).map(([id, r]) => ({
    id,
    status: "state" in r ? r.state : r.status,
    attention: r.attention,
    ...("toAgentId" in r ? { agentId: r.toAgentId, blocker: r.blockerDetail?.kind } : {}),
    report: r.latestReport && {
      id: r.latestReport.id,
      status: r.latestReport.status,
      summary: preview(r.latestReport.summary, 180),
    },
  }));
  return {
    data: {
      ...receipt?.result,
      commandId: receipt?.commandId,
      wakeReason: wait.wakeReason,
      coordinationId: wait.coordinationId,
      settled: wait.settled,
      pending: wait.pending,
      items: rows,
      questions: wait.questions,
      attention: wait.attention,
      stalled: wait.stalled,
    },
    text: [
      [
        wait.wakeReason,
        `${cliText("settled", "已结束", env)}=${wait.settled.length}`,
        `${cliText("pending", "未结束", env)}=${wait.pending.length}`,
        receipt?.commandId,
      ]
        .filter(Boolean)
        .join(" · "),
      ...rows.map((r) =>
        [r.id, r.status, r.attention, r.blocker, r.agentId, r.report?.id, r.report?.status, r.report?.summary]
          .filter(Boolean)
          .join("  "),
      ),
      ...wait.questions.map((q) => `${q.id}  ${q.question}`),
      ...(wait.wakeReason === "attention"
        ? [cliText("Check the pending approval or blocker in the Workbench.", "请在工作台查看待审批或阻塞原因。", env)]
        : []),
    ]
      .map(terminalText)
      .join("\n"),
  };
}

function formatQuestionSummary(q: CrossAgentQuestion) {
  return {
    id: q.id,
    fromAgentId: q.fromAgent.agentId,
    toAgentId: q.toAgent.agentId,
    assignmentId: q.assignmentId,
    coordinationId: q.coordinationId,
    question: q.question,
    options: q.options,
    blocking: q.blocking,
  };
}

type OrchestrationHostClient = Awaited<ReturnType<typeof resolveSingleTarget>>["client"];

interface WaitForAssignmentsOptions {
  explicitIds: string[];
  coordinationId: string | null;
  questionCoordinationId?: string | null;
  mode: "all" | "any";
  untilKind: "settled" | "attention";
  ignoreAttention: boolean;
  timeoutMs: number;
  callerAgentId: string | null;
}

async function waitForAssignments(client: OrchestrationHostClient, options: WaitForAssignmentsOptions) {
  const { explicitIds, coordinationId, mode, untilKind, ignoreAttention, timeoutMs, callerAgentId } = options;
  const questionCoordinationId = options.questionCoordinationId ?? coordinationId;
  const explicitSet = new Set(explicitIds);

  const snap = await client.snapshot();
  const watched = new Map<string, Assignment>();
  const agentStates = new Map<string, { state: string; attention: string | null }>();
  const openQuestions = new Map<string, CrossAgentQuestion>();
  const reportsById = new Map<string, AgentReport>();

  const isWatchedAssignment = (a: Assignment): boolean =>
    explicitSet.has(a.id) || (coordinationId !== null && a.coordinationId === coordinationId);

  const watchedAgentIds = (): Set<string> => {
    const out = new Set<string>();
    for (const a of watched.values()) {
      if (a.toAgent?.agentId) out.add(a.toAgent.agentId);
    }
    return out;
  };

  const isRelevantQuestion = (q: CrossAgentQuestion): boolean => {
    if (q.status !== "open") return false;
    if (q.assignmentId && watched.has(q.assignmentId)) return true;
    if (questionCoordinationId && q.coordinationId === questionCoordinationId) return true;
    if (callerAgentId !== null && q.toAgent.agentId === callerAgentId) return true;
    return watchedAgentIds().has(q.toAgent.agentId);
  };

  const syncFromSnapshot = (source: Snapshot) => {
    for (const a of source.assignments ?? []) {
      if (isWatchedAssignment(a)) watched.set(a.id, a);
    }
    agentStates.clear();
    for (const ag of source.agents) {
      agentStates.set(ag.id, { state: ag.state, attention: ag.attention });
    }
    openQuestions.clear();
    for (const q of source.crossQuestions ?? []) {
      if (isRelevantQuestion(q)) openQuestions.set(q.id, q);
    }
    for (const r of source.reports ?? []) {
      reportsById.set(r.id, r);
    }
  };

  syncFromSnapshot(snap);
  for (const id of explicitIds) {
    if (!watched.has(id)) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "not_found",
        message: `Assignment ${id} not found`,
      });
    }
  }
  if (watched.size === 0) {
    throw new CliError({
      exitCode: EXIT_NOT_FOUND,
      code: "not_found",
      message: `No assignments found for coordination ${coordinationId}`,
    });
  }

  const buildSummary = () => {
    const assignmentsObj: Record<
      string,
      {
        status: Assignment["status"];
        title: string;
        toAgentId: string | null;
        targetHostId: string;
        latestReportId: string | null;
        latestReport: InlineReportSummary | null;
        deliverable: Assignment["deliverable"];
        attention: string | null;
        blockerDetail: Assignment["blockerDetail"];
      }
    > = {};
    const settled: string[] = [];
    const pending: string[] = [];
    const active: string[] = [];
    const stalled: Array<{
      assignmentId: string;
      status: Assignment["status"];
      reason: string | null;
      blockedBy: string[];
    }> = [];
    const attention: Array<{
      assignmentId: string;
      status: Assignment["status"];
      agentId: string | null;
      agentAttention: string | null;
      gate: Assignment["gate"];
      blockerDetail: Assignment["blockerDetail"];
    }> = [];
    for (const [id, asgn] of watched) {
      const linkedAgentId = asgn.toAgent?.agentId ?? null;
      const linkedAgent = linkedAgentId ? agentStates.get(linkedAgentId) : undefined;
      const agentAtt = linkedAgent?.attention ?? null;
      assignmentsObj[id] = {
        status: asgn.status,
        title: asgn.title,
        toAgentId: linkedAgentId,
        targetHostId: asgn.targetHostId,
        latestReportId: asgn.latestReportId,
        latestReport: formatInlineReport(asgn.latestReportId ? reportsById.get(asgn.latestReportId) : undefined),
        deliverable: asgn.deliverable ?? null,
        attention: agentAtt,
        blockerDetail: asgn.blockerDetail ?? null,
      };
      if (TERMINAL_ASSIGNMENT_STATUSES.has(asgn.status)) settled.push(id);
      else pending.push(id);
      if (asgn.status === "running" || asgn.status === "queued") active.push(id);
      const hasAgentAttention =
        agentAtt === "approval" || agentAtt === "question" || (untilKind === "attention" && Boolean(agentAtt));
      const needsAssignmentAttention =
        asgn.status === "blocked" ||
        asgn.status === "pending_gate" ||
        (!TERMINAL_ASSIGNMENT_STATUSES.has(asgn.status) && Boolean(asgn.blockerDetail)) ||
        hasAgentAttention;
      if (needsAssignmentAttention) {
        attention.push({
          assignmentId: id,
          status: asgn.status,
          agentId: linkedAgentId,
          agentAttention: agentAtt,
          gate: asgn.gate,
          blockerDetail: asgn.blockerDetail ?? null,
        });
      }
    }
    // Detect deadlocked pending_deps nodes whose upstream dependency settled in a non-completed terminal state
    // (partial/failed/cancelled/unknown) or blocked. Never treat another pending_deps node as a blocker,
    // because during multi-stage transitions (A->B->C) A's completion event arrives right before B's queued event.
    if (active.length === 0 && pending.length > 0) {
      for (const [id, asgn] of watched) {
        if (asgn.status === "pending_deps") {
          const blockedBy = asgn.dependsOn.filter((depId) => {
            const dep = watched.get(depId);
            return (
              dep !== undefined &&
              (dep.status === "partial" ||
                dep.status === "failed" ||
                dep.status === "cancelled" ||
                dep.status === "unknown" ||
                dep.status === "blocked")
            );
          });
          if (blockedBy.length > 0) {
            stalled.push({
              assignmentId: id,
              status: asgn.status,
              reason: asgn.reason,
              blockedBy,
            });
          }
        }
      }
    }
    const questions = [...openQuestions.values()].map(formatQuestionSummary);
    return { assignments: assignmentsObj, settled, pending, active, stalled, attention, questions };
  };

  const wakeOnAttention = untilKind === "attention" || !ignoreAttention;
  const reportedCoordinationId = coordinationId ?? questionCoordinationId ?? null;

  const evaluate = () => {
    const summary = buildSummary();
    if (wakeOnAttention) {
      if (summary.questions.length > 0) {
        return { wakeReason: "question" as const, coordinationId: reportedCoordinationId, ...summary };
      }
      if (summary.attention.length > 0) {
        return { wakeReason: "attention" as const, coordinationId: reportedCoordinationId, ...summary };
      }
      if (summary.stalled.length > 0) {
        const blockerIds = [...new Set(summary.stalled.flatMap((s) => s.blockedBy))];
        const hint = `Downstream pending_deps assignments are stalled on non-completed upstream assignment(s) (${blockerIds.join(", ")}). Inspect with "assignment show" / "agent read" and call "assignment reconcile <id>" or "assignment retry <id>".`;
        return { wakeReason: "stalled" as const, coordinationId: reportedCoordinationId, hint, ...summary };
      }
    }
    const total = watched.size;
    const matched = mode === "any" ? summary.settled.length > 0 : summary.settled.length === total;
    if (matched) {
      return { wakeReason: "settled" as const, coordinationId: reportedCoordinationId, ...summary };
    }
    return null;
  };

  const hydrateMissingReports = async () => {
    if (typeof client.listReports !== "function") return false;
    const missingIds: string[] = [];
    for (const asgn of watched.values()) {
      if (asgn.latestReportId && !reportsById.has(asgn.latestReportId)) {
        missingIds.push(asgn.latestReportId);
      }
    }
    if (missingIds.length === 0) return false;
    const beforeSize = reportsById.size;
    await Promise.allSettled(
      missingIds.map(async (reportId) => {
        const list = await client.listReports?.({ reportId });
        for (const r of list ?? []) reportsById.set(r.id, r);
      }),
    );
    return reportsById.size > beforeSize;
  };

  const immediate = evaluate();
  if (immediate) {
    return (await hydrateMissingReports()) ? { ...immediate, ...buildSummary() } : immediate;
  }

  const waited = await waitUntilHostEvent(client, {
    since: snap.seq,
    timeoutMs,
    check: (ev) => {
      if (ev.type === "report.created") {
        reportsById.set(ev.report.id, ev.report);
      } else if (ev.type === "assignment.upserted") {
        if (isWatchedAssignment(ev.assignment)) {
          watched.set(ev.assignment.id, ev.assignment);
          return evaluate();
        }
      } else if (ev.type === "agent.upserted") {
        agentStates.set(ev.agent.id, { state: ev.agent.state, attention: ev.agent.attention });
        if (watchedAgentIds().has(ev.agent.id)) {
          return evaluate();
        }
      } else if (ev.type === "crossQuestion.upserted") {
        if (isRelevantQuestion(ev.question)) {
          openQuestions.set(ev.question.id, ev.question);
        } else {
          openQuestions.delete(ev.question.id);
        }
        return evaluate();
      }
      return null;
    },
    checkSnapshot: (freshSnap) => {
      syncFromSnapshot(freshSnap);
      return evaluate();
    },
  });
  if (waited.timedOut) {
    const partial = buildSummary();
    const label = reportedCoordinationId ? `coordination ${reportedCoordinationId}` : [...watched.keys()].join(", ");
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "wait_timeout",
      message: `Timed out waiting for assignments (${label})`,
      detail: {
        assignments: partial.assignments,
        settled: partial.settled,
        pending: partial.pending,
        attention: partial.attention,
      },
    });
  }
  return (await hydrateMissingReports()) ? { ...waited.result, ...buildSummary() } : waited.result;
}

export function registerAgentOrchestrationCommands(registry: CommandRegistry): void {
  registerAgentConfig(registry);
  registerAgentDefaults(registry);
  // ── agent ──
  registry.register({
    family: "agent",
    subcommand: "list",
    examples: ["ramulus agent list --workspace current", "ramulus agent list --state running --limit 5"],
    view: "list",
    summary: "List Agents (supports --workspace, --state, --archived, --all-hosts)",
    usage: "ramulus agent list [--workspace <wsId>] [--state <state>] [--archived] [--all-hosts] [--json]",
    flags: [
      { name: "workspace", type: "string", description: "Filter by Workspace ID, current or branch:<name>" },
      { name: "state", type: "string", description: "Filter by Agent state" },
      { name: "archived", type: "boolean", description: "Include archived Agents" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const wsFilter = flagStr(parsed, "workspace");
      const stateFilter = flagStr(parsed, "state");
      const includeArchived = flagBool(parsed, "archived");
      const targets = await resolveTargets(parsed, env);
      try {
        const rows = (
          await Promise.all(
            targets.map(async (t) => {
              const snap = await t.client.snapshot();
              const workspace = wsFilter ? await selectWorkspace(wsFilter, t, env, snap.workspaces) : null;
              return snap.agents
                .filter(
                  (a) =>
                    (includeArchived || !a.archived) &&
                    (!workspace || a.workspaceId === workspace) &&
                    (!stateFilter || a.state === stateFilter),
                )
                .map((a) => ({ ...a, hostLabel: t.label, hostId: snap.host.id }));
            }),
          )
        ).flat();
        return {
          ...listing(
            rows,
            parsed,
            env,
            wsFilter ?? targets.map((t) => t.label).join(", "),
            (a) => ({
              id: a.id,
              hostId: a.hostId,
              hostLabel: a.hostLabel,
              workspaceId: a.workspaceId,
              status: a.state,
              attention: a.attention,
              title: preview(a.title),
              executor: a.executor,
              updatedAt: a.updatedAt,
            }),
            {
              priority: (a) =>
                a.attention || a.state === "failed" ? 0 : a.state === "running" || a.state === "waiting" ? 1 : 2,
              updated: (a) => a.updatedAt,
              line: (r) =>
                [targets.length > 1 ? r.hostLabel : "", r.id, r.attention || r.status, r.title]
                  .filter(Boolean)
                  .join("  "),
            },
          ),
          renderText: (data) =>
            (data as typeof rows)
              .map(
                (a) =>
                  `${a.id.padEnd(18)} ${a.state.padEnd(11)} ${(a.executor ?? "").padEnd(10)} ${(a.profile ?? "—").padEnd(13)} ${a.title}`,
              )
              .join("\n"),
        };
      } finally {
        for (const t of targets) t.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "show",
    summary: "Show detailed metadata for one Agent",
    usage: "ramulus agent show <agentId> [--json]",
    flags: [{ name: "agent", type: "string", description: "Agent ID (defaults to RAMULUS_AGENT_ID)" }],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent show <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const ctx = await requireHostMethod(target.client, "agentContext")(id);
        return {
          data: ctx,
          renderText: () =>
            `${ctx.agentId} · ${ctx.title}\nstate=${ctx.state} executor=${ctx.executor} model=${ctx.model ?? "default"} effort=${ctx.effort ?? "default"} workspace=${ctx.workspaceName} (${ctx.branch ?? "no-git"})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "context",
    summary: "Inspect an Agent's adopted Snapshot (Suite/Profile/Skills/L0 tokens), access scope, and latest Report",
    usage: "ramulus agent context [agentId] [--json]",
    flags: [{ name: "agent", type: "string", description: "Agent ID (defaults to RAMULUS_AGENT_ID)" }],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Provide <agentId> or set RAMULUS_AGENT_ID",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const ctx = await requireHostMethod(target.client, "agentContext")(id);
        return {
          data: ctx,
          renderText: () =>
            [
              `Agent:   ${ctx.agentId} (${ctx.title}) [${ctx.state}]`,
              `Suite:   ${ctx.adoption?.suite?.name ?? "none"} · Profile: ${ctx.adoption?.profile?.name ?? "none"}`,
              ctx.adoption
                ? `Guidance: ${ctx.adoption.guidanceScenario} · L0: ~${ctx.adoption.l0Tokens} tokens${ctx.adoption.systemRouter ? " · Router: ramulus-env" : ""}`
                : "Guidance: none",
              `Skills:   ${ctx.adoption?.skills.map((s) => s.name).join(", ") || "none"}`,
              `Access:  mode=${ctx.permissionMode} depth=${ctx.access.depth}${ctx.access.allowedPeerHostIds.length ? ` peers=${ctx.access.allowedPeerHostIds.join(",")}` : ""}${ctx.access.scopeFence ? ` fence=${ctx.access.scopeFence.kind}` : ""}`,
              `Report:  ${ctx.latestReport ? `${ctx.latestReport.status} — ${ctx.latestReport.summary.slice(0, 120)}` : "none"}`,
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "create",
    examples: ['ramulus agent create --executor codex "Review the change"'],
    view: "summary",
    summary: "Create and launch a new Agent (supports --permission-mode, --suite, --profile, --parent)",
    usage:
      "ramulus agent create --executor <exec> <prompt> [--workspace <wsId>] [--model <id>] [--effort <lvl>] [--permission <read-only|ask|auto|full>] [--suite <name>] [--profile <name>]",
    flags: [
      { name: "workspace", type: "string", description: "Target Workspace ID (defaults to RAMULUS_WORKSPACE_ID)" },
      { name: "executor", type: "string", required: true, description: "Executor ID (e.g. codex, claude, pi)" },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits parent on same executor when --parent is set)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits parent on same executor when --parent is set)",
      },
      {
        name: "permission-mode",
        choices: ["read-only", "ask", "auto", "full"],
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission)",
      },
      { name: "suite", type: "string", description: "Self-contained Suite package name" },
      { name: "profile", type: "string", description: "Self-contained Role Profile package name" },
      {
        name: "scenario",
        type: "string",
        description: "Optional guidance scenario: default | spec | orchestration | browser | computer",
      },
      {
        name: "browser-session",
        type: "string",
        description: "Optional bound Browser session ID (sets browser Co-Pilot context)",
      },
      {
        name: "computer-session",
        type: "string",
        description: "Optional bound Computer session ID (sets computer Co-Pilot context)",
      },
      {
        name: "parent",
        type: "string",
        description: "Optional same-workspace parent Agent ID (omit or use agent delegate across workspaces/projects)",
      },
      { name: "allow-peer", type: "string[]", description: "Host ID this Agent may dispatch to (operator only)" },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "carried-context-from",
        type: "string",
        description: "Source Agent ID whose ContextBundle should be attached on turn 0",
      },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      { name: "text", aliases: ["prompt"], type: "string", description: "Initial prompt" },
      { name: "text-file", type: "string", description: "Read initial prompt from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read initial prompt from stdin" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const workspaceId = flagStr(parsed, "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const executor = flagStr(parsed, "executor");
      const text = readTextOption(parsed, args.join(" ").trim() || undefined);
      if (!workspaceId || !executor || !text) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent create --executor <exec> <prompt> [--workspace <wsId>]",
        });
      }
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      const parsedPerm = PermissionMode.optional().safeParse(permRaw);
      if (!parsedPerm.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_permission_mode",
          message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
        });
      }
      const permissionMode = parsedPerm.data;
      const scenarioRaw = flagStr(parsed, "scenario");
      let guidanceScenario: GuidanceScenario | undefined;
      if (scenarioRaw) {
        const parsedScenario = GuidanceScenario.safeParse(scenarioRaw);
        if (!parsedScenario.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_scenario",
            message: `Invalid --scenario "${scenarioRaw}". Expected ${GuidanceScenario.options.join(" | ")}.`,
          });
        }
        guidanceScenario = parsedScenario.data;
      }
      const browserSessionId = flagStr(parsed, "browser-session") ?? null;
      const computerSessionId = flagStr(parsed, "computer-session") ?? null;
      const rawCarriedSourceId = flagStr(parsed, "carried-context-from");
      const carriedSourceId = rawCarriedSourceId ? normalizeAgentIdInput(rawCarriedSourceId) : undefined;
      const rawParentId = flagStr(parsed, "parent");
      const parentId = rawParentId ? normalizeAgentIdInput(rawParentId) : null;
      const presetRaw = flagStr(parsed, "preset");
      let carriedPreset: ContextCarryPreset | undefined;
      if (presetRaw) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `Invalid --preset "${presetRaw}". Expected compact | standard | full.`,
          });
        }
        carriedPreset = parsedPreset.data;
      }
      const allowedPeerHostIds = flagList(parsed, "allow-peer");
      if (allowedPeerHostIds.length && isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Peer authorization requires the Host operator",
        });
      }
      if (allowedPeerHostIds.length && permissionMode === "read-only") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "read_only_peer_forbidden",
          message: "Read-only Agents cannot be authorized to dispatch to Peer Hosts",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.create",
            {
              workspaceId,
              executor,
              model: flagStr(parsed, "model") ?? null,
              effort: flagStr(parsed, "effort") ?? null,
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              parentId,
              ...(guidanceScenario ? { guidanceScenario } : {}),
              ...(browserSessionId ? { browserSessionId } : {}),
              ...(computerSessionId ? { computerSessionId } : {}),
              text,
              mentions: [],
              profile: flagStr(parsed, "profile") ?? null,
              suite: flagStr(parsed, "suite") ?? null,
              ...(allowedPeerHostIds.length ? { allowedPeerHostIds } : {}),
              ...(carriedSourceId
                ? {
                    carriedContext: {
                      sourceAgentId: carriedSourceId,
                      ...(carriedPreset ? { preset: carriedPreset } : {}),
                    },
                  }
                : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent create",
        );
        return { data: receipt.result, receipt, summary: () => submission(receipt, parsed, env) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "send",
    examples: ['ramulus agent send <agentId> "Check the empty state"'],
    view: "summary",
    summary: "Send a message or steer an active Agent",
    usage: "ramulus agent send <agentId> [--mode queue|steer] <text>",
    flags: [
      {
        name: "agent",
        aliases: ["id"],
        type: "string",
        description: "Target Agent ID (or pass as first positional arg)",
      },
      {
        name: "mode",
        choices: ["queue", "steer"],
        type: "string",
        description: "Delivery mode while running: queue (default) | steer",
      },
      { name: "text", aliases: ["prompt"], type: "string", description: "Message text" },
      { name: "text-file", type: "string", description: "Read message text from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read message text from stdin" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const explicitAgent = flagStr(parsed, "agent", "id");
      const rawId = explicitAgent ?? args[0];
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      const positionalText = (explicitAgent ? args : args.slice(1)).join(" ").trim() || undefined;
      const text = readTextOption(parsed, positionalText);
      if (!id || !text)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent send <agentId> <text>",
        });
      const modeRaw = flagStr(parsed, "mode") ?? "queue";
      if (modeRaw !== "queue" && modeRaw !== "steer") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeRaw}". Expected queue | steer.`,
        });
      }
      const mode = modeRaw;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.send",
            { agentId: id, text, mentions: [], mode },
            flagStr(parsed, "command-id"),
          ),
          "agent send",
        );
        return {
          data: receipt.result ?? { agentId: id, sent: true },
          receipt,
          quietValue: id,
          summary: () => ({
            data: { agentId: id, mode, commandId: receipt.commandId, status: receipt.status },
            text: terminalText([cliText("Accepted", "已受理", env), id, mode, receipt.commandId].join(" · ")),
          }),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "read",
    summary: "Read compact conversation turns/messages for an Agent (bounded by --tail)",
    usage: "ramulus agent read <agentId> [--tail 20] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "tail", type: "integer", description: "Number of recent items to return (default 20)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent read <agentId>",
        });
      const tail = flagInt(parsed, "tail") ?? 20;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const conv = await target.client.conversation(id);
        const turnOrder = new Map<string, number>();
        for (const t of conv.turns) turnOrder.set(t.id, t.index);
        const sortedItems = conv.items.slice().sort((a, b) => {
          const ta = turnOrder.get(a.turnId) ?? Number.MAX_SAFE_INTEGER;
          const tb = turnOrder.get(b.turnId) ?? Number.MAX_SAFE_INTEGER;
          return ta - tb || a.order - b.order || a.createdAt - b.createdAt;
        });
        const items = sortedItems.slice(-tail);
        return {
          data: { agentId: id, turnCount: conv.turns.length, totalItems: conv.items.length, items },
          renderText: () =>
            items
              .map((i) => {
                if (i.kind === "user_message" || i.kind === "agent_message") return `[${i.kind}] ${i.text}`;
                if (i.kind === "agent_report") return `[report:${i.status}] ${i.summary}`;
                if (i.kind === "delegation") return `[delegation:${i.status}] ${i.title} (${i.scope})`;
                if (i.kind === "cross_question") return `[question:${i.status}] ${i.question}`;
                if (i.kind === "tool_call") return `[tool:${i.status}] ${i.title}`;
                return `[${i.kind}]`;
              })
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "wait",
    examples: ["ramulus agent wait <agentId> --timeout 60s"],
    view: "summary",
    summary: "Block via Host SSE until Agent(s) settle or request attention (zero polling)",
    usage:
      "ramulus agent wait <agentIds...> [--mode all|any] [--until settled|attention|idle|terminal|any-change] [--ignore-attention] [--timeout 300s] [--json]",
    flags: [
      { name: "agent", type: "string[]", description: "Agent ID(s) to wait for (repeatable or comma-separated)" },
      { name: "mode", choices: ["all", "any"], type: "string", description: "Wait mode: all (default) | any" },
      {
        name: "until",
        type: "string",
        description: "Stop condition: settled (default) | attention | idle | terminal | any-change",
      },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "Do not wake early on approval/question attention or incoming cross-Agent questions",
      },
      { name: "timeout", type: "string", description: "Max wait duration (default 300s, e.g. 30s, 5m)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const ids = splitNormalizedAgentIds([...args, ...flagList(parsed, "agent")]);
      if (!ids.length)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent wait <agentId...>",
        });
      const modeRaw = flagStr(parsed, "mode") ?? "all";
      if (modeRaw !== "all" && modeRaw !== "any") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeRaw}". Expected all | any.`,
        });
      }
      const mode: "all" | "any" = modeRaw;
      const untilRaw = flagStr(parsed, "until") ?? "settled";
      if (!AGENT_WAIT_UNTIL_MODES.has(untilRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_until",
          message: `Invalid --until "${untilRaw}". Expected settled | attention | idle | terminal | any-change.`,
        });
      }
      const untilKind = untilRaw as "settled" | "attention" | "idle" | "terminal" | "any-change";
      const ignoreAttention = flagBool(parsed, "ignore-attention");
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 300_000);
      const requested = new Set(ids);
      const callerAgentId = env.RAMULUS_AGENT_ID ? normalizeAgentIdInput(env.RAMULUS_AGENT_ID) : null;

      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const states = new Map<string, { state: string; attention: string | null }>();
        const initialStates = new Map<string, { state: string; attention: string | null }>();
        for (const agent of snap.agents) {
          if (!requested.has(agent.id)) continue;
          const entry = { state: agent.state, attention: agent.attention };
          states.set(agent.id, entry);
          initialStates.set(agent.id, { ...entry });
        }
        for (const id of ids) {
          if (states.has(id)) continue;
          if (typeof target.client.agentContext === "function") {
            try {
              const ctx = await target.client.agentContext(id);
              const entry = { state: ctx.state, attention: ctx.attention };
              states.set(id, entry);
              initialStates.set(id, { ...entry });
              continue;
            } catch {
              // Fall through to not_found below
            }
          }
          throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: `Agent ${id} not found` });
        }

        const runsById = new Map<string, { agentId: string | null; status: string }>();
        const loadRuns = (source: Snapshot) => {
          runsById.clear();
          for (const run of source.runs ?? []) {
            runsById.set(run.id, { agentId: run.agentId, status: run.status });
          }
        };
        loadRuns(snap);

        const isRelevantOpenQuestion = (q: CrossAgentQuestion): boolean =>
          q.status === "open" &&
          (requested.has(q.toAgent.agentId) || (callerAgentId !== null && q.toAgent.agentId === callerAgentId));

        const openQuestions = new Map<string, CrossAgentQuestion>();
        const loadQuestions = (source: Snapshot) => {
          openQuestions.clear();
          for (const q of source.crossQuestions ?? []) {
            if (isRelevantOpenQuestion(q)) openQuestions.set(q.id, q);
          }
        };
        loadQuestions(snap);

        const latestReportByAgent = new Map<string, AgentReport>();
        const recordAgentReport = (report: AgentReport) => {
          if (!requested.has(report.agentId)) return;
          const prev = latestReportByAgent.get(report.agentId);
          if (!prev || report.createdAt >= prev.createdAt) {
            latestReportByAgent.set(report.agentId, report);
          }
        };
        const loadReports = (source: Snapshot) => {
          latestReportByAgent.clear();
          for (const report of source.reports ?? []) recordAgentReport(report);
        };
        loadReports(snap);

        const hasActiveRun = (agentId: string): boolean => {
          for (const run of runsById.values()) {
            if (run.agentId === agentId && ACTIVE_WORK_RUN_STATUSES.has(run.status)) return true;
          }
          return false;
        };

        const isAgentConditionMet = (id: string): boolean => {
          const st = states.get(id);
          if (!st) return false;
          if (untilKind === "any-change") {
            const init = initialStates.get(id);
            return Boolean(init && (st.state !== init.state || st.attention !== init.attention));
          }
          if (hasActiveRun(id)) return false;
          if (untilKind === "idle") return st.state === "idle";
          if (untilKind === "terminal") return TERMINAL_AGENT_STATES.has(st.state);
          return SETTLED_AGENT_STATES.has(st.state);
        };

        const buildStatusSnapshot = () => {
          const agentsObj: Record<
            string,
            { state: string; attention: string | null; latestReport?: InlineReportSummary }
          > = {};
          const settledIds: string[] = [];
          const pendingIds: string[] = [];
          const attentionList: Array<{ agentId: string; state: string; attention: string }> = [];
          for (const id of ids) {
            const st = states.get(id);
            if (!st) continue;
            const inlineReport = formatInlineReport(latestReportByAgent.get(id));
            agentsObj[id] = inlineReport ? { ...st, latestReport: inlineReport } : st;
            if (isAgentConditionMet(id)) settledIds.push(id);
            else pendingIds.push(id);
            const hasBlockingAttention =
              st.attention === "approval" ||
              st.attention === "question" ||
              (untilKind === "attention" && Boolean(st.attention));
            if (hasBlockingAttention && st.attention) {
              attentionList.push({ agentId: id, state: st.state, attention: st.attention });
            }
          }
          const questions = [...openQuestions.values()].map(formatQuestionSummary);
          return { agents: agentsObj, settled: settledIds, pending: pendingIds, attention: attentionList, questions };
        };

        const wakeOnAttention = untilKind === "attention" || (untilKind === "settled" && !ignoreAttention);

        const evaluate = () => {
          const summary = buildStatusSnapshot();
          if (wakeOnAttention) {
            if (summary.questions.length > 0) {
              return { wakeReason: "question" as const, ...summary };
            }
            if (summary.attention.length > 0) {
              return { wakeReason: "attention" as const, ...summary };
            }
          }
          const matched = mode === "any" ? summary.settled.length > 0 : summary.settled.length === ids.length;
          if (matched) {
            return { wakeReason: "settled" as const, ...summary };
          }
          return null;
        };

        const immediate = evaluate();
        if (immediate) {
          return {
            data: { timedOut: false, ...immediate },
            summary: () => waitView(immediate, env),
            renderText: () => JSON.stringify(immediate),
          };
        }

        const waited = await waitUntilHostEvent(target.client, {
          since: snap.seq,
          timeoutMs,
          check: (ev) => {
            if (ev.type === "agent.upserted") {
              if (requested.has(ev.agent.id)) {
                states.set(ev.agent.id, { state: ev.agent.state, attention: ev.agent.attention });
                return evaluate();
              }
            } else if (ev.type === "run.upserted") {
              runsById.set(ev.run.id, { agentId: ev.run.agentId, status: ev.run.status });
              if (ev.run.agentId && requested.has(ev.run.agentId)) {
                return evaluate();
              }
            } else if (ev.type === "report.created") {
              recordAgentReport(ev.report);
            } else if (ev.type === "crossQuestion.upserted") {
              if (isRelevantOpenQuestion(ev.question)) {
                openQuestions.set(ev.question.id, ev.question);
              } else {
                openQuestions.delete(ev.question.id);
              }
              return evaluate();
            }
            return null;
          },
          checkSnapshot: (freshSnap) => {
            for (const agent of freshSnap.agents) {
              if (requested.has(agent.id)) {
                states.set(agent.id, { state: agent.state, attention: agent.attention });
              }
            }
            loadRuns(freshSnap);
            loadQuestions(freshSnap);
            loadReports(freshSnap);
            return evaluate();
          },
        });
        if (waited.timedOut) {
          const partial = buildStatusSnapshot();
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "wait_timeout",
            message: `Timed out waiting for agents (${ids.join(", ")})`,
            detail: {
              states: partial.agents,
              settled: partial.settled,
              pending: partial.pending,
              attention: partial.attention,
            },
          });
        }
        return {
          data: { timedOut: false, ...waited.result },
          summary: () => waitView(waited.result, env),
          renderText: () => JSON.stringify(waited.result),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "compact",
    summary: cliText(
      "Compact context after this turn or immediately if idle. To resume work, queue the next step with agent send before ending the turn.",
      "本轮结束后压缩上下文，空闲时立即执行。要在压缩后续做，请在本轮结束前用 agent send 排入下一步。",
    ),
    usage: "ramulus agent compact [agentId] [--instructions <text>]",
    examples: ["ramulus agent compact", 'ramulus agent compact --instructions "Keep decisions and next steps"'],
    flags: [
      {
        name: "agent",
        type: "string",
        description: cliText("Agent ID (defaults to RAMULUS_AGENT_ID)", "Agent ID（默认使用 RAMULUS_AGENT_ID）"),
      },
      {
        name: "instructions",
        type: "string",
        description: cliText("What to preserve during compaction", "压缩时需要保留的内容"),
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const agentId = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!agentId || args.length > 1 || (args.length && flagStr(parsed, "agent")))
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_argument",
          message: "Usage: ramulus agent compact [agentId] [--instructions <text>]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.compact",
            { agentId, instructions: flagStr(parsed, "instructions") },
            flagStr(parsed, "command-id"),
          ),
          "agent compact",
        );
        const queuedSelf = receipt.result?.queued === "true" && agentId === env.RAMULUS_AGENT_ID;
        const data = {
          agentId,
          ...receipt.result,
          ...(queuedSelf
            ? {
                hint: cliText(
                  'Compaction runs after you end this turn. If asked to continue, first queue the next step with agent send "$RAMULUS_AGENT_ID" --mode queue --text "<next step>", then end this turn without waiting or doing the work now.',
                  '压缩会在本轮结束后执行。如需继续，请先用 agent send "$RAMULUS_AGENT_ID" --mode queue --text "<下一步>" 排入任务，再结束本轮。不要在本轮等待或执行该任务。',
                  env,
                ),
              }
            : {}),
        };
        return { data, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "stop",
    summary: "Stop a running Agent (supports --cascade to stop descendant subtree)",
    usage: "ramulus agent stop <agentId> [--cascade]",
    flags: [
      { name: "agent", type: "string", description: "Target Agent ID (or pass as first positional arg)" },
      {
        name: "cascade",
        type: "boolean",
        description: "Also stop descendant Agents and cancel pending downstream work",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent");
      const agentId = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent stop <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.stop",
            { agentId, cascade: flagBool(parsed, "cascade") },
            flagStr(parsed, "command-id"),
          ),
          "agent stop",
        );
        return { data: receipt.result ?? { agentId, stopped: true }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "archive",
    summary: "Archive or restore (--restore) an Agent",
    usage: "ramulus agent archive <agentId> [--restore]",
    flags: [
      { name: "agent", type: "string", description: "Target Agent ID (or pass as first positional arg)" },
      { name: "restore", type: "boolean", description: "Restore an archived Agent instead of archiving" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent");
      const agentId = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent archive <agentId> [--restore]",
        });
      const archived = !flagBool(parsed, "restore");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.archive", { agentId, archived }, flagStr(parsed, "command-id")),
          "agent archive",
        );
        return { data: receipt.result ?? { agentId, archived }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "rename",
    summary: "Rename an Agent",
    usage: "ramulus agent rename <agentId> <title>",
    flags: [
      { name: "agent", type: "string", description: "Target Agent ID (or pass as first positional arg)" },
      { name: "title", type: "string", description: "New Agent title" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    handler: async ({ parsed, args, env }) => {
      const explicitAgent = flagStr(parsed, "agent");
      const rawId = explicitAgent ?? args[0];
      const agentId = rawId ? normalizeAgentIdInput(rawId) : "";
      const title = flagStr(parsed, "title") ?? (explicitAgent ? args : args.slice(1)).join(" ").trim();
      if (!agentId || !title)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent rename <agentId> <title>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.rename", { agentId, title }, flagStr(parsed, "command-id")),
          "agent rename",
        );
        return { data: { agentId, title }, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "delegate",
    examples: [
      'ramulus agent delegate "Review the change" --permission-mode read-only --wait',
      'ramulus agent delegate "Fix the tests" --new-worktree fix/tests',
    ],
    view: "summary",
    summary: "Delegate one task in this workspace, a worktree or an authorized Host",
    usage:
      "ramulus agent delegate <objective> [--workspace <targetWs>] [--title <t>] [--wait] [--executor <exec>] [--profile <role>] [--suite <name>] [--coordination <id>] [--model <id>] [--effort <lvl>] [--permission <read-only|ask|auto|full>] [--target-host <peer>] [--gate auto|human|coordinator]",
    flags: [
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Target Workspace or sibling Worktree (defaults to RAMULUS_WORKSPACE_ID)",
      },
      {
        name: "executor",
        type: "string",
        description: "Optional Executor ID (defaults to parent Agent's executor when delegating from an Agent)",
      },
      { name: "title", type: "string", description: "Short delegated task title" },
      {
        name: "objective",
        aliases: ["brief"],
        type: "string",
        description: "Bounded task objective (or pass --input <bundle.json>)",
      },
      { name: "background", type: "string", description: "Concise background context for the worker" },
      { name: "decision", type: "string[]", description: "Repeatable key decision constraint" },
      { name: "constraint", type: "string[]", description: "Repeatable hard constraint" },
      { name: "criterion", aliases: ["done-when"], type: "string[]", description: "Repeatable acceptance criterion" },
      { name: "expected-output", type: "string", description: "Expected output format or deliverable description" },
      {
        name: "ref",
        type: "string[]",
        description: "Repeatable structured ref: file|commit|diff|report|agent|artifact:<target>",
      },
      { name: "profile", type: "string", description: "Role Profile name (e.g. worker, reviewer, researcher)" },
      { name: "suite", type: "string", description: "Suite name governing orchestration rules" },
      { name: "coordination", type: "string", description: "Coordination group ID joining multiple delegated nodes" },
      { name: "assignment", type: "string", description: "Optional parent Assignment ID" },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits parent Agent's model on same executor when omitted)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits parent Agent's effort when omitted)",
      },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "permission-mode",
        choices: ["read-only", "ask", "auto", "full"],
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission, capped by parent)",
      },
      { name: "target-host", type: "string", description: "Optional peered remote Host ID for cross-Host delegation" },
      {
        name: "new-worktree",
        type: "string",
        description: "Create a new Git Worktree on this branch before launching the worker",
      },
      {
        name: "base-ref",
        aliases: ["from-ref"],
        type: "string",
        description: "Base Git ref when used with --new-worktree",
      },
      {
        name: "carry-changes",
        type: "string",
        description: "Carry dirty changes into --new-worktree: none | copy | move",
      },
      {
        name: "no-untracked",
        type: "boolean",
        description: "Exclude untracked files when carrying changes into --new-worktree",
      },
      { name: "no-bootstrap", type: "boolean", description: "Skip bootstrap when creating --new-worktree" },
      { name: "depends-on", type: "string[]", description: "Upstream Assignment ID(s) that must complete first" },
      { name: "gate", type: "string", description: "Launch gate: auto | human | coordinator" },
      {
        name: "confirm-graph",
        type: "boolean",
        description: "Stage without launching or creating local worktrees until the user confirms the graph",
      },
      {
        name: "timeout-sec",
        type: "integer",
        description: "Optional server-side execution timeout in seconds (10..86400; off by default)",
      },
      {
        name: "max-retries",
        type: "integer",
        description: "Optional automatic retry count on definite failure/timeout (0..10; off by default)",
      },
      {
        name: "fallback-executor",
        type: "string",
        description: "Optional fallback Executor ID used during automatic retries",
      },
      { name: "from", type: "string", description: "Parent Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "text", aliases: ["prompt"], type: "string", description: "Delegated task objective" },
      { name: "text-file", type: "string", description: "Read objective text from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read objective text from stdin" },
      { name: "input", type: "string", description: "Path to JSON ContextBundle file (or - for stdin)" },
      {
        name: "no-wake",
        type: "boolean",
        description: "Keep asynchronous reports in the thread without scheduling the parent Agent",
      },
      {
        name: "wait",
        type: "boolean",
        description:
          "Block via Host SSE until the delegated Assignment settles or needs attention (returns inline report)",
      },
      { name: "timeout", type: "string", description: "Max wait duration when --wait is set (default 300s)" },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "When --wait is set, do not wake early on attention/questions",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const targetWorkspaceId = flagStr(parsed, "target-workspace", "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const rawFromAgentId = flagStr(parsed, "from") ?? env.RAMULUS_AGENT_ID ?? null;
      const fromAgentId = rawFromAgentId ? normalizeAgentIdInput(rawFromAgentId) : null;
      const executor = flagStr(parsed, "executor");
      const context = buildContextBundle(parsed, args.join(" ").trim() || undefined, {
        workspaceId: targetWorkspaceId,
        hostId: env.RAMULUS_HOST_ID,
        dataEpoch: env.RAMULUS_DATA_EPOCH,
      });
      const title = flagStr(parsed, "title") ?? context.objective.slice(0, 80);
      if (!targetWorkspaceId || (!executor && !fromAgentId)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: !targetWorkspaceId
            ? "Provide --workspace <targetWs>"
            : "Provide --executor <exec> when delegating without a parent Agent (--from / RAMULUS_AGENT_ID)",
        });
      }
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      const parsedPerm = PermissionMode.optional().safeParse(permRaw);
      if (!parsedPerm.success) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_permission_mode",
          message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
        });
      }
      const permissionMode = parsedPerm.data;
      const gateRaw = flagStr(parsed, "gate") ?? "auto";
      if (gateRaw !== "auto" && gateRaw !== "human" && gateRaw !== "coordinator") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_gate",
          message: `Invalid --gate "${gateRaw}". Expected auto | human | coordinator.`,
        });
      }
      const gate = gateRaw;
      const newWtBranch = flagStr(parsed, "new-worktree");
      const carryRaw = flagStr(parsed, "carry-changes") ?? "none";
      if (carryRaw !== "none" && carryRaw !== "copy" && carryRaw !== "move") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_carry_changes",
          message: `Invalid --carry-changes "${carryRaw}". Expected none | copy | move.`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const needsSnapEnrich = context.refs.some(
          (r) =>
            (r.kind === "agent" && (r.agentRef.hostId === "local" || r.agentRef.dataEpoch === "local")) ||
            (r.kind === "commit" && (r.repoKey === targetWorkspaceId || r.repoKey === "default")),
        );
        if (needsSnapEnrich) {
          try {
            const snap = await target.client.snapshot();
            const wsRepoKey = snap.workspaces.find((w) => w.id === targetWorkspaceId)?.git?.repoKey ?? null;
            context.refs = context.refs.map((r) => {
              if (r.kind === "agent" && (r.agentRef.hostId === "local" || r.agentRef.dataEpoch === "local")) {
                const matched = snap.agents.find((a) => a.id === r.agentRef.agentId);
                return {
                  ...r,
                  agentRef: {
                    ...r.agentRef,
                    hostId: r.agentRef.hostId === "local" ? snap.host.id : r.agentRef.hostId,
                    dataEpoch:
                      r.agentRef.dataEpoch === "local"
                        ? (snap.host.dataEpoch ?? r.agentRef.dataEpoch)
                        : r.agentRef.dataEpoch,
                    workspaceId: matched?.workspaceId ?? r.agentRef.workspaceId,
                  },
                  summary: r.summary || matched?.title || "",
                };
              }
              if (r.kind === "commit" && wsRepoKey && (r.repoKey === targetWorkspaceId || r.repoKey === "default")) {
                return { ...r, repoKey: wsRepoKey };
              }
              return r;
            });
          } catch {
            // Fall back to pre-populated env/default metadata when snapshot is unavailable
          }
        }
        const shouldWait = flagBool(parsed, "wait");
        const timeoutMs = shouldWait ? parseDurationMs(flagStr(parsed, "timeout"), 300_000) : 0;
        const ignoreAttention = flagBool(parsed, "ignore-attention");
        const timeoutSec = flagInt(parsed, "timeout-sec");
        const maxRetries = flagInt(parsed, "max-retries");
        const fallbackExecutor = flagStr(parsed, "fallback-executor");
        const retryPolicy =
          maxRetries !== undefined || fallbackExecutor
            ? {
                maxRetries: maxRetries ?? 1,
                ...(fallbackExecutor ? { fallbackExecutor } : {}),
              }
            : undefined;
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.delegate",
            {
              fromAgentId,
              ...(!shouldWait && !flagBool(parsed, "no-wake") && fromAgentId === env.RAMULUS_AGENT_ID
                ? { wakeParent: true }
                : {}),
              coordinationId: flagStr(parsed, "coordination") ?? null,
              parentAssignmentId: flagStr(parsed, "assignment") ?? null,
              suite: flagStr(parsed, "suite") ?? null,
              targetHostId: flagStr(parsed, "target-host") ?? null,
              targetWorkspaceId,
              createWorktree: newWtBranch
                ? {
                    sourceWorkspaceId: targetWorkspaceId,
                    branch: newWtBranch,
                    createBranch: true,
                    baseRef: flagStr(parsed, "base-ref", "from-ref") ?? null,
                    carryChanges: carryRaw,
                    includeUntracked: !flagBool(parsed, "no-untracked"),
                    runBootstrap: !flagBool(parsed, "no-bootstrap"),
                  }
                : null,
              title,
              profile: flagStr(parsed, "profile") ?? null,
              ...(executor ? { executor } : {}),
              model: flagStr(parsed, "model") ?? null,
              effort: flagStr(parsed, "effort") ?? null,
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              dependsOn: flagList(parsed, "depends-on"),
              gate,
              ...(flagBool(parsed, "confirm-graph") ? { confirmGraph: true } : {}),
              ...(timeoutSec !== undefined ? { timeoutSec } : {}),
              ...(retryPolicy ? { retryPolicy } : {}),
              context,
              mentions: [],
            },
            flagStr(parsed, "command-id"),
          ),
          "agent delegate",
        );
        if (receipt.result?.awaitingGraphConfirmation === "true") {
          const staged = {
            ...(receipt.result ?? {}),
            awaitingGraphConfirmation: true,
            hint: "Graph staged for user review and confirmation. Summarize briefly and end your turn without waiting.",
          };
          return {
            data: staged,
            receipt,
            summary: () => ({
              data: staged,
              text: [
                cliText("Staged for review", "已暂存，等待审核", env),
                receipt.result?.coordinationId,
                receipt.commandId,
              ]
                .filter(Boolean)
                .join(" · "),
            }),
            renderText: () => JSON.stringify(staged),
          };
        }
        if (shouldWait) {
          const assignmentId = typeof receipt.result?.assignmentId === "string" ? receipt.result.assignmentId : "";
          const cordId = typeof receipt.result?.coordinationId === "string" ? receipt.result.coordinationId : null;
          if (assignmentId) {
            const waited = await waitForAssignments(target.client, {
              explicitIds: [assignmentId],
              coordinationId: null,
              questionCoordinationId: cordId,
              mode: "all",
              untilKind: "settled",
              ignoreAttention,
              timeoutMs,
              callerAgentId: fromAgentId,
            });
            const merged = { ...(receipt.result ?? {}), wait: { timedOut: false, ...waited } };
            return {
              data: merged,
              receipt,
              summary: () => waitView(waited, env, receipt),
              renderText: () => JSON.stringify(merged),
            };
          }
        }
        return { data: receipt.result, receipt, summary: () => submission(receipt, parsed, env) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "report",
    summary: "Submit a structured AgentReport (automatically advances dependent DAG nodes)",
    usage:
      "ramulus agent report --status done|partial|blocked|failed --summary <text> [--summary-file <path>|--stdin] [--finding [severity:]title[:detail]] [--finding-json <json>] [--artifact <path|json>] [--next-action <text>] [--agent <id>] [--assignment <id>] [--input <json|path|->]",
    flags: [
      {
        name: "status",
        type: "string",
        description:
          "Report status: done | partial | blocked | failed (safe aliases: completed/ok/success, error/fail)",
      },
      { name: "summary", type: "string", description: "Concise report summary" },
      { name: "summary-file", type: "string", description: "Read report summary from file (or - for stdin)" },
      { name: "stdin", type: "boolean", description: "Read report summary from stdin" },
      {
        name: "finding",
        type: "string[]",
        description: "Repeatable shorthand finding: [severity:]title[:detail] (severity: info|warn|error|blocker)",
      },
      { name: "finding-json", type: "string[]", description: "Repeatable JSON ReportFinding object" },
      {
        name: "artifact",
        type: "string[]",
        description: "Repeatable artifact file path or JSON ReportArtifact object",
      },
      { name: "next-action", type: "string", description: "Recommended next action for the coordinator" },
      { name: "input", type: "string", description: "JSON report payload file, `-` for stdin, or inline JSON" },
      { name: "agent", type: "string", description: "Reporting Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "assignment", type: "string", description: "Optional Assignment ID" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const fromJson = readJsonInput(parsed) as Record<string, unknown> | null;
      const rawAgentId = (fromJson?.agentId as string | undefined) ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : "";
      const statusRaw = (fromJson?.status as string | undefined) ?? flagStr(parsed, "status") ?? "done";
      const summaryFile = flagStr(parsed, "summary-file");
      const summary = (
        (typeof fromJson?.summary === "string" ? fromJson.summary : undefined) ??
        flagStr(parsed, "summary") ??
        (summaryFile ? readPayloadText(summaryFile) : undefined) ??
        (flagBool(parsed, "stdin") ? readPayloadText("-") : undefined) ??
        args.join(" ")
      ).trim();
      if (!agentId || !summary) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message:
            "Usage: ramulus agent report --status done|partial|blocked|failed --summary <text> (or --summary-file / --stdin)",
        });
      }
      const status = normalizeReportStatus(String(statusRaw));
      const findings: ReportFinding[] = Array.isArray(fromJson?.findings)
        ? [...(fromJson.findings as ReportFinding[])]
        : [];
      for (const rawShorthand of flagList(parsed, "finding")) {
        findings.push(parseFindingShorthand(rawShorthand));
      }
      for (const rawFinding of flagList(parsed, "finding-json")) {
        try {
          const parsedFinding = JSON.parse(rawFinding) as ReportFinding;
          if (parsedFinding && typeof parsedFinding === "object") findings.push(parsedFinding);
        } catch {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_finding_json",
            message: `Invalid --finding-json value: ${rawFinding}`,
          });
        }
      }
      const artifacts: ReportArtifact[] = Array.isArray(fromJson?.artifacts)
        ? [...(fromJson.artifacts as ReportArtifact[])]
        : [];
      for (const rawArtifact of flagList(parsed, "artifact")) {
        const trimmed = rawArtifact.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("{")) {
          try {
            const parsedArt = JSON.parse(trimmed) as ReportArtifact;
            if (parsedArt && typeof parsedArt === "object") {
              artifacts.push(parsedArt);
              continue;
            }
          } catch {
            // Fall through to path-based artifact parsing
          }
        }
        const label = trimmed.split("/").pop() || trimmed;
        artifacts.push({ kind: "file", label: label.slice(0, 160), ref: trimmed.slice(0, 512) });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.report",
            {
              agentId,
              assignmentId: (fromJson?.assignmentId as string | undefined) ?? flagStr(parsed, "assignment") ?? null,
              status,
              summary,
              findings,
              artifacts,
              nextAction: (fromJson?.nextAction as string | undefined) ?? flagStr(parsed, "next-action") ?? null,
            },
            flagStr(parsed, "command-id"),
          ),
          "agent report",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "reports",
    view: "list",
    summary: "Query structured AgentReports (supports --recursive, --coordination, --assignment, --report)",
    usage:
      "ramulus agent reports [agentId] [--recursive] [--coordination <id>] [--assignment <id>] [--report <id>] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Filter by Agent ID" },
      { name: "coordination", type: "string", description: "Filter by coordination ID" },
      { name: "assignment", type: "string", description: "Filter by Assignment ID" },
      { name: "report", type: "string", description: "Filter by Report ID" },
      { name: "recursive", type: "boolean", description: "Include reports from descendant Agents" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      if (args.length > 1)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "too_many_agents",
          message: cliText(
            "Pass one Agent ID or use --coordination for the group.",
            "请提供一个 Agent ID，或用 --coordination 查询整组。",
            env,
          ),
        });
      const rawAgentId = args[0] ?? flagStr(parsed, "agent");
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : undefined;
      const coordinationId = flagStr(parsed, "coordination");
      const assignmentId = flagStr(parsed, "assignment");
      const reportId = flagStr(parsed, "report");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const reports = await requireHostMethod(
          target.client,
          "listReports",
        )({
          ...(reportId ? { reportId } : {}),
          ...(agentId ? { agentId } : {}),
          ...(assignmentId ? { assignmentId } : {}),
          ...(coordinationId ? { coordinationId } : {}),
          recursive: flagBool(parsed, "recursive"),
        });
        return {
          ...listing(
            reports,
            parsed,
            env,
            agentId ?? assignmentId ?? coordinationId ?? target.label,
            (r) => ({ id: r.id, status: r.status, agentId: r.agentId, title: preview(r.summary, 140) }),
            { line: (r) => [r.id, r.agentId, r.status, r.title].join("  ") },
          ),
          renderText: (data) =>
            (data as typeof reports).map((r) => `${r.id} [${r.status}] agent=${r.agentId} — ${r.summary}`).join("\n") ||
            "No reports.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "ask",
    summary: "Ask a structured cross-Agent question",
    usage: "ramulus agent ask --to <targetAgentId> --question <text> [--option <opt>...]",
    flags: [
      {
        name: "from",
        aliases: ["agent"],
        type: "string",
        description: "Sender Agent ID (defaults to RAMULUS_AGENT_ID)",
      },
      { name: "to", type: "string", required: true, description: "Recipient Agent ID" },
      { name: "question", type: "string", required: true, description: "Question text" },
      { name: "option", type: "string[]", description: "Suggested answer option (repeatable)" },
      { name: "coordination", type: "string", description: "Optional coordination ID" },
      { name: "assignment", type: "string", description: "Optional assignment ID" },
      { name: "non-blocking", type: "boolean", description: "Mark question as non-blocking" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const rawFrom = flagStr(parsed, "from", "agent") ?? env.RAMULUS_AGENT_ID;
      const fromAgentId = rawFrom ? normalizeAgentIdInput(rawFrom) : "";
      const rawTo = flagStr(parsed, "to");
      const toAgentId = rawTo ? normalizeAgentIdInput(rawTo) : "";
      const question = flagStr(parsed, "question") ?? args.join(" ").trim();
      if (!fromAgentId || !toAgentId || !question) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent ask --to <targetAgentId> --question <text>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.ask",
            {
              fromAgentId,
              toAgentId,
              coordinationId: flagStr(parsed, "coordination") ?? null,
              assignmentId: flagStr(parsed, "assignment") ?? null,
              question,
              options: flagList(parsed, "option"),
              blocking: !flagBool(parsed, "non-blocking"),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent ask",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "reply",
    summary: "Reply to an open CrossAgentQuestion",
    usage: "ramulus agent reply <questionId> <replyText> [--answer <text>]",
    flags: [
      { name: "id", type: "string", description: "Question ID (or pass as first positional arg)" },
      { name: "reply", aliases: ["answer"], type: "string", description: "Reply text (alias --answer)" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const explicitId = flagStr(parsed, "id");
      const questionId = explicitId ?? args[0];
      const positionalReply = (explicitId ? args : args.slice(1)).join(" ").trim();
      const reply = flagStr(parsed, "reply", "answer") ?? positionalReply;
      if (!questionId || !reply)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent reply <questionId> <replyText>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("agent.reply", { questionId, reply }, flagStr(parsed, "command-id")),
          "agent reply",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "questions",
    summary: "List CrossAgentQuestions (filter by --coordination, --agent, --status)",
    usage: "ramulus agent questions [--coordination <id>] [--agent <id>] [--status open|answered|all] [--json]",
    flags: [
      { name: "coordination", type: "string", description: "Filter by coordination ID" },
      { name: "agent", type: "string", description: "Filter by sender or recipient Agent ID" },
      { name: "status", type: "string", description: "Filter by status: open | answered | all (default all)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const coordinationId = flagStr(parsed, "coordination");
      const rawAgentId = flagStr(parsed, "agent");
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : undefined;
      const statusFilter = flagStr(parsed, "status") ?? "all";
      const target = await resolveSingleTarget(parsed, env);
      try {
        const all = await requireHostMethod(
          target.client,
          "listCrossQuestions",
        )({
          ...(coordinationId ? { coordinationId } : {}),
          ...(agentId ? { agentId } : {}),
        });
        const filtered = statusFilter === "all" ? all : all.filter((q) => q.status === statusFilter);
        return {
          data: filtered,
          renderText: () =>
            filtered
              .map(
                (q) =>
                  `${q.id} [${q.status}] ${q.fromAgent.agentId} -> ${q.toAgent.agentId}: ${q.question}${q.reply ? ` => ${q.reply}` : ""}`,
              )
              .join("\n") || "No cross-Agent questions.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "handoff",
    summary: cliText(
      "Start a new session with a handoff summary, or use --target for an existing Agent",
      "用交接摘要启动新会话，或用 --target 指定已有 Agent",
    ),
    usage:
      "ramulus agent handoff --workspace <wsId> --summary <text> [--files a,b] [--target <agentId>] [--executor <exec>] [--model <id>] [--effort <lvl>] [--profile <role>]",
    flags: [
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Target Workspace ID (alias --target-workspace)",
      },
      { name: "summary", type: "string", description: "Reference-first handoff summary" },
      { name: "title", type: "string", description: "Optional title for the created handoff Agent" },
      {
        name: "files",
        aliases: ["file"],
        type: "string[]",
        description: "Relevant workspace-relative file paths (alias --file)",
      },
      { name: "target", type: "string", description: "Optional existing target Agent ID" },
      {
        name: "executor",
        type: "string",
        description: "Optional Executor ID override (inherits source Agent when omitted)",
      },
      {
        name: "model",
        type: "string",
        description: "Optional model ID override (inherits source Agent on same executor when omitted)",
      },
      {
        name: "effort",
        type: "string",
        description: "Optional reasoning effort override (inherits source Agent when omitted)",
      },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "permission-mode",
        choices: ["read-only", "ask", "auto", "full"],
        aliases: ["permission"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission)",
      },
      { name: "profile", type: "string", description: "Optional Role Profile name" },
      {
        name: "new-worktree",
        type: "string",
        description: "Create a new Git Worktree on this branch before launching the handoff Agent",
      },
      {
        name: "base-ref",
        aliases: ["from-ref"],
        type: "string",
        description: "Base Git ref when used with --new-worktree",
      },
      {
        name: "carry-changes",
        type: "string",
        description: "Carry dirty changes into --new-worktree: none | copy | move",
      },
      {
        name: "no-untracked",
        type: "boolean",
        description: "Exclude untracked files when carrying changes into --new-worktree",
      },
      { name: "no-bootstrap", type: "boolean", description: "Skip bootstrap when creating --new-worktree" },
      { name: "include-context", type: "boolean", description: "Attach source Agent's CarriedContextBundle on turn 0" },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      { name: "from", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      {
        name: "wait",
        type: "boolean",
        description: "Block via Host SSE until the target Agent finishes its turn or needs attention",
      },
      { name: "timeout", type: "string", description: "Max wait duration when --wait is set (default 300s)" },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "When --wait is set, do not wake early on approval/question attention",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn", "agent.communicate"],
    handler: async ({ parsed, args, env }) => {
      const targetWorkspaceId = flagStr(parsed, "target-workspace", "workspace") ?? env.RAMULUS_WORKSPACE_ID;
      const summary = flagStr(parsed, "summary") ?? args.join(" ").trim();
      if (!targetWorkspaceId || !summary)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent handoff --workspace <wsId> --summary <text>",
        });
      const files = flagList(parsed, "file", "files")
        .flatMap((s) => s.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      const modelFlag = flagStr(parsed, "model");
      const effortFlag = flagStr(parsed, "effort");
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      let permissionMode: PermissionMode | undefined;
      if (permRaw) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission_mode",
            message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `Invalid --preset "${presetRaw}". Expected compact | standard | full.`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const titleFlag = flagStr(parsed, "title");
      const executorFlag = flagStr(parsed, "executor");
      const newWtBranch = flagStr(parsed, "new-worktree");
      const carryRaw = flagStr(parsed, "carry-changes") ?? "none";
      if (carryRaw !== "none" && carryRaw !== "copy" && carryRaw !== "move") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_carry_changes",
          message: `Invalid --carry-changes "${carryRaw}". Expected none | copy | move.`,
        });
      }
      const shouldWait = flagBool(parsed, "wait");
      const timeoutMs = shouldWait ? parseDurationMs(flagStr(parsed, "timeout"), 300_000) : 0;
      const ignoreAttention = flagBool(parsed, "ignore-attention");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.handoff",
            {
              fromAgentId: (() => {
                const raw = flagStr(parsed, "from") ?? env.RAMULUS_AGENT_ID ?? null;
                return raw ? normalizeAgentIdInput(raw) : null;
              })(),
              targetWorkspaceId,
              ...(newWtBranch
                ? {
                    createWorktree: {
                      sourceWorkspaceId: targetWorkspaceId,
                      branch: newWtBranch,
                      createBranch: true,
                      baseRef: flagStr(parsed, "base-ref", "from-ref") ?? null,
                      carryChanges: carryRaw,
                      includeUntracked: !flagBool(parsed, "no-untracked"),
                      runBootstrap: !flagBool(parsed, "no-bootstrap"),
                    },
                  }
                : {}),
              targetAgentId: (() => {
                const raw = flagStr(parsed, "target") ?? null;
                return raw ? normalizeAgentIdInput(raw) : null;
              })(),
              ...(titleFlag ? { title: titleFlag } : {}),
              ...(executorFlag ? { executor: executorFlag } : {}),
              ...(modelFlag !== undefined ? { model: modelFlag } : {}),
              ...(effortFlag !== undefined ? { effort: effortFlag } : {}),
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              profile: flagStr(parsed, "profile") ?? null,
              summary,
              files,
              ...(flagBool(parsed, "include-context") ? { includeContextBundle: true } : {}),
              ...(contextPreset ? { contextPreset } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent handoff",
        );
        if (shouldWait) {
          const targetAgentId = typeof receipt.result?.agentId === "string" ? receipt.result.agentId : "";
          if (targetAgentId) {
            const snap = await target.client.snapshot();
            let cur = snap.agents.find((a) => a.id === targetAgentId);
            const checkHandoffState = () => {
              if (!cur) return null;
              if (!ignoreAttention && (cur.attention === "approval" || cur.attention === "question")) {
                return { wakeReason: "attention" as const, state: cur.state, attention: cur.attention };
              }
              if (SETTLED_AGENT_STATES.has(cur.state)) {
                return { wakeReason: "settled" as const, state: cur.state, attention: cur.attention };
              }
              return null;
            };
            const immediate = checkHandoffState();
            let waitedRes = immediate;
            if (!waitedRes) {
              const waited = await waitUntilHostEvent(target.client, {
                since: snap.seq,
                timeoutMs,
                check: (ev) => {
                  if (ev.type === "agent.upserted" && ev.agent.id === targetAgentId) {
                    cur = ev.agent;
                    return checkHandoffState();
                  }
                  return null;
                },
                checkSnapshot: (fresh) => {
                  cur = fresh.agents.find((a) => a.id === targetAgentId);
                  return checkHandoffState();
                },
              });
              if (waited.timedOut) {
                throw new CliError({
                  exitCode: EXIT_CONFLICT,
                  code: "wait_timeout",
                  message: `Timed out waiting for handoff agent ${targetAgentId}`,
                  detail: { agentId: targetAgentId, state: cur?.state ?? null, attention: cur?.attention ?? null },
                });
              }
              waitedRes = waited.result;
            }
            const merged = { ...(receipt.result ?? {}), wait: { timedOut: false, ...waitedRes } };
            return { data: merged, receipt, renderText: () => JSON.stringify(merged) };
          }
        }
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "copy-context",
    summary: "Export a structured CarriedContextBundle Markdown snapshot for an Agent",
    usage:
      "ramulus agent copy-context <agentId> [--up-to-turn <turnId>] [--preset compact|standard|full] [--executor <id>] [--model <m>] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "up-to-turn", type: "string", description: "Optional Turn ID cutoff (inclusive)" },
      { name: "preset", type: "string", description: "Context detail preset: compact | standard | full" },
      { name: "executor", type: "string", description: "Optional target Executor ID for budget sizing" },
      { name: "model", type: "string", description: "Optional target model ID for budget sizing" },
    ],
    requiredCapabilities: ["context.read"],
    handler: async ({ parsed, args, env }) => {
      const rawAgentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : "";
      if (!agentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent copy-context <agentId>",
        });
      }
      const upToTurnId = flagStr(parsed, "up-to-turn");
      const presetRaw = flagStr(parsed, "preset");
      let preset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        preset = parsedPreset.data;
      }
      const targetExecutor = flagStr(parsed, "executor");
      const targetModel = flagStr(parsed, "model");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const bundle = await requireHostMethod(target.client, "readAgentContextBundle")(agentId, {
          ...(upToTurnId !== undefined ? { upToTurnId } : {}),
          ...(preset !== undefined ? { preset } : {}),
          ...(targetExecutor !== undefined ? { targetExecutor } : {}),
          ...(targetModel !== undefined ? { targetModel } : {}),
        });
        return {
          data: bundle,
          renderText: () => bundle.markdown,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "fork",
    summary: "Fork a sibling Agent (supports native fork, turn-level fork, or context-carried fork)",
    usage:
      "ramulus agent fork <agentId> [--workspace <targetWsId>] [--title <title>] [--turn <turnId>] [--mode auto|native|context_carry] [--preset compact|standard|full] [--executor <id>] [--model <m>]",
    flags: [
      { name: "agent", type: "string", description: "Source Agent ID (defaults to RAMULUS_AGENT_ID)" },
      {
        name: "workspace",
        aliases: ["target-workspace"],
        type: "string",
        description: "Optional target Workspace / sibling Worktree ID for cross-worktree fork",
      },
      { name: "title", type: "string", description: "Optional title for the forked Agent" },
      { name: "turn", type: "string", description: "Optional source Turn ID to fork from" },
      { name: "mode", type: "string", description: "Fork mode: auto | native | context_carry" },
      { name: "preset", type: "string", description: "Context carry preset: compact | standard | full" },
      { name: "executor", type: "string", description: "Optional target Executor ID for the forked Agent" },
      { name: "model", type: "string", description: "Optional target model ID for the forked Agent" },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const rawAgentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : "";
      if (!agentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus agent fork <agentId>",
        });
      const fromTurnId = flagStr(parsed, "turn");
      const modeRaw = flagStr(parsed, "mode");
      let mode: "auto" | "native" | "context_carry" | undefined;
      if (modeRaw !== undefined) {
        if (modeRaw !== "auto" && modeRaw !== "native" && modeRaw !== "context_carry") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_mode",
            message: `--mode must be "auto", "native", or "context_carry" (got "${modeRaw}")`,
          });
        }
        mode = modeRaw;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const targetExecutor = flagStr(parsed, "executor");
      const targetModel = flagStr(parsed, "model");
      const targetWorkspaceId = flagStr(parsed, "workspace", "target-workspace");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.fork",
            {
              agentId,
              ...(targetWorkspaceId ? { targetWorkspaceId } : {}),
              title: flagStr(parsed, "title") ?? null,
              ...(fromTurnId !== undefined ? { fromTurnId } : {}),
              ...(mode !== undefined ? { mode } : {}),
              ...(contextPreset !== undefined ? { contextPreset } : {}),
              ...(targetExecutor !== undefined ? { targetExecutor } : {}),
              ...(targetModel !== undefined ? { targetModel } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent fork",
        );
        return { data: receipt.result, receipt, quietValue: receipt.result?.agentId ?? null };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "switch",
    summary:
      "Switch an Agent's executor in place (staging carried context or delta resume for the next turn, or reverting a pending switch)",
    usage:
      "ramulus agent switch <agentId> [--executor <id>] [--model <m>] [--effort <e>] [--fast] [--permission read-only|ask|auto|full] [--preset compact|standard|full] [--no-context] [--revert] [--host <id>] [--command-id <id>] [--json]",
    flags: [
      { name: "agent", type: "string", description: "Target Agent ID (defaults to RAMULUS_AGENT_ID)" },
      { name: "executor", type: "string", description: "Target executor ID (e.g. codex, claude, gemini, ramulus)" },
      { name: "model", type: "string", description: "Optional target model ID" },
      { name: "effort", type: "string", description: "Optional target effort level" },
      { name: "fast", type: "boolean", description: "Enable fast tier when supported by the target model" },
      {
        name: "permission",
        aliases: ["permission-mode"],
        type: "string",
        description: "Permission mode: read-only | ask | auto | full (alias --permission-mode)",
      },
      { name: "preset", type: "string", description: "Carried context budget preset: compact | standard | full" },
      {
        name: "no-context",
        aliases: ["skip-context"],
        type: "boolean",
        description: "Start fresh on the target executor without carrying context (alias --skip-context)",
      },
      {
        name: "revert",
        type: "boolean",
        description: "Revert an uncommitted pending executor switch back to the prior Agent",
      },
      { name: "host", type: "string", description: "Target Host ID" },
      { name: "command-id", type: "string", description: "Explicit idempotency command ID" },
    ],
    examples: [
      "ramulus agent switch a-123 --executor codex --json",
      "ramulus agent switch a-123 --executor claude --preset full --json",
      "ramulus agent switch a-123 --executor gemini --no-context --json",
      "ramulus agent switch a-123 --revert --json",
    ],
    mutating: true,
    requiredCapabilities: ["agent.control"],
    async handler({ parsed, args, env }) {
      const rawAgentId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const agentId = rawAgentId ? normalizeAgentIdInput(rawAgentId) : "";
      if (!agentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_agent",
          message: "Provide <agentId>",
        });
      }
      const revert = flagBool(parsed, "revert");
      const executorFlag = flagStr(parsed, "executor");
      const permRaw = flagStr(parsed, "permission", "permission-mode");
      let permissionMode: PermissionMode | undefined;
      if (permRaw !== undefined) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission",
            message: `--permission must be "read-only", "ask", "auto", or "full" (got "${permRaw}")`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const presetRaw = flagStr(parsed, "preset");
      let contextPreset: ContextCarryPreset | undefined;
      if (presetRaw !== undefined) {
        const parsedPreset = ContextCarryPreset.safeParse(presetRaw);
        if (!parsedPreset.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_preset",
            message: `--preset must be "compact", "standard", or "full" (got "${presetRaw}")`,
          });
        }
        contextPreset = parsedPreset.data;
      }
      const model = flagStr(parsed, "model");
      const effort = flagStr(parsed, "effort");
      const fast = parsed.flags.has("fast") ? flagBool(parsed, "fast") : undefined;
      const skipContext =
        parsed.flags.has("no-context") || parsed.flags.has("skip-context")
          ? flagBool(parsed, "no-context", "skip-context")
          : undefined;
      const hasSameExecutorOverride =
        model !== undefined || effort !== undefined || fast !== undefined || permissionMode !== undefined;
      if (!revert && !executorFlag && !hasSameExecutorOverride) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_executor",
          message:
            "Provide --executor <id>, --revert, or a same-executor override (--model / --effort / --fast / --permission)",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        let executor = executorFlag;
        if (!revert && !executor) {
          if (typeof target.client.agentContext === "function") {
            const ctx = await target.client.agentContext(agentId);
            executor = ctx.executor;
          } else {
            const snap = await target.client.snapshot();
            const found = snap.agents.find((a) => a.id === agentId);
            if (!found) {
              throw new CliError({
                exitCode: EXIT_NOT_FOUND,
                code: "not_found",
                message: `Agent ${agentId} not found`,
              });
            }
            executor = found.executor;
          }
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "agent.switchExecutor",
            {
              agentId,
              ...(executor !== undefined ? { executor } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(fast !== undefined ? { fast } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(contextPreset !== undefined ? { contextPreset } : {}),
              ...(skipContext !== undefined ? { skipContext } : {}),
              ...(revert ? { revert: true } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "agent switch",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "agent",
    subcommand: "search",
    summary: "Search Agents across Workspaces by title, branch, objective, report summary, or message content",
    usage:
      "ramulus agent search <query> [--workspace <wsId>] [--project <id>] [--state <s>] [--executor <id>] [--archived] [--messages|--content] [--file <path>] [--after <t>] [--before <t>] [--limit 30] [--json]",
    flags: [
      {
        name: "q",
        aliases: ["query"],
        type: "string",
        description: "Search query text (alternative to positional <query>, alias --query)",
      },
      { name: "workspace", type: "string", description: "Filter by Workspace ID" },
      { name: "project", type: "string", description: "Filter by Project ID" },
      { name: "state", type: "string", description: "Filter by Agent state" },
      { name: "attention", type: "string", description: "Filter by Attention kind" },
      { name: "executor", type: "string", description: "Filter by Executor ID" },
      { name: "archived", type: "boolean", description: "Include archived Agents in results" },
      { name: "messages", type: "boolean", description: "Search full conversation message content (alias --content)" },
      {
        name: "content",
        type: "boolean",
        description: "Alias for --messages (search full conversation message content)",
      },
      { name: "file", type: "string[]", description: "Filter by mentioned or modified file path (repeatable)" },
      { name: "after", type: "string", description: "Only include sessions after time (e.g. 7d, 2026-11-01)" },
      { name: "before", type: "string", description: "Only include sessions before time (e.g. 2026-12-01)" },
      { name: "limit", type: "integer", description: "Maximum number of hits (default 30)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const contentRaw = flagStr(parsed, "content");
      const contentSwallowed =
        contentRaw !== undefined && !["true", "false", "1", "0"].includes(contentRaw.toLowerCase())
          ? contentRaw
          : undefined;
      const baseQ = [flagStr(parsed, "q", "query")?.trim(), contentSwallowed, args.join(" ").trim()]
        .filter(Boolean)
        .join(" ")
        .trim();
      const qualifiers: string[] = [];
      for (const filePath of flagList(parsed, "file")) {
        const trimmed = filePath.trim();
        if (trimmed) qualifiers.push(formatSearchQualifier("file", trimmed));
      }
      const afterVal = flagStr(parsed, "after")?.trim();
      if (afterVal) qualifiers.push(formatSearchQualifier("after", afterVal));
      const beforeVal = flagStr(parsed, "before")?.trim();
      if (beforeVal) qualifiers.push(formatSearchQualifier("before", beforeVal));
      const q = [baseQ, ...qualifiers].filter(Boolean).join(" ").trim();

      const includeArchived = flagBool(parsed, "archived");
      const includeMessages = flagBool(parsed, "messages") || flagBool(parsed, "content");

      const target = await resolveSingleTarget(parsed, env);
      try {
        const ws = flagStr(parsed, "workspace");
        const proj = flagStr(parsed, "project");
        const state = flagStr(parsed, "state");
        const attention = flagStr(parsed, "attention");
        const executor = flagStr(parsed, "executor");
        const limit = flagInt(parsed, "limit");
        const hits = await requireHostMethod(target.client, "searchAgents")(q, {
          ...(ws ? { workspaceId: ws } : {}),
          ...(proj ? { projectId: proj } : {}),
          ...(state ? { state } : {}),
          ...(attention ? { attention } : {}),
          ...(executor ? { executor } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(includeArchived ? { includeArchived: true } : {}),
          ...(includeMessages ? { includeMessages: true } : {}),
        });
        return {
          data: hits,
          renderText: () =>
            hits
              .map((h) => {
                const archivedTag = h.archived ? " [archived]" : "";
                const turnTag = h.matchedTurnIndex != null ? ` #T${h.matchedTurnIndex}` : "";
                const header = `${h.agentId} [${h.state}]${archivedTag} (${h.workspaceName}) ${h.title} — ${h.matchedIn.join(",")}${turnTag}`;
                const excerpt = h.excerpt?.replace(/\s+/g, " ").trim();
                return excerpt && excerpt !== h.title ? `${header}\n  ${excerpt}` : header;
              })
              .join("\n") || "No matches.",
        };
      } finally {
        target.close();
      }
    },
  });

  // ── assignment ──
  registry.register({
    family: "assignment",
    subcommand: "list",
    examples: ["ramulus assignment list --limit 5"],
    view: "list",
    summary: "List delegation Assignments (supports --coordination, --status)",
    usage: "ramulus assignment list [--coordination <id>] [--status <status>] [--json]",
    flags: [
      { name: "coordination", type: "string", description: "Filter by coordination ID" },
      { name: "status", type: "string", description: "Filter by Assignment status" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, env }) => {
      const cord = flagStr(parsed, "coordination");
      const status = flagStr(parsed, "status");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const rows = (snap.assignments ?? []).filter(
          (a) => (!cord || a.coordinationId === cord) && (!status || a.status === status),
        );
        return {
          ...listing(
            rows,
            parsed,
            env,
            cord ?? target.label,
            (a) => ({
              id: a.id,
              status: a.status,
              hostId: a.targetHostId,
              workspaceId: a.targetWorkspaceId,
              title: preview(a.title),
              agentId: a.toAgent?.agentId,
              reportId: a.latestReportId,
              blocker: a.blockerDetail?.kind,
              coordinationId: a.coordinationId,
            }),
            {
              priority: (a) =>
                a.blockerDetail || ["blocked", "pending_gate", "failed", "unknown"].includes(a.status)
                  ? 0
                  : a.status === "running"
                    ? 1
                    : 2,
              updated: (a) => a.updatedAt,
            },
          ),
          renderText: (data) =>
            (data as typeof rows)
              .map((a) => `${a.id.padEnd(18)} ${a.status.padEnd(13)} ${a.scope.padEnd(17)} d=${a.depth} ${a.title}`)
              .join("\n") || "No assignments.",
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "show",
    summary: "Show detailed metadata and blocker status for one Assignment",
    usage: "ramulus assignment show <assignmentId> [--json]",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string",
        description: "Assignment ID (or pass as first positional arg)",
      },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment show <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const snap = await target.client.snapshot();
        const asgn = (snap.assignments ?? []).find((a) => a.id === assignmentId);
        if (!asgn)
          throw new CliError({
            exitCode: EXIT_NOT_FOUND,
            code: "not_found",
            message: `Assignment ${assignmentId} not found`,
          });
        return {
          data: asgn,
          renderText: () =>
            [
              `${asgn.id} · ${asgn.title}`,
              `status=${asgn.status} coordination=${asgn.coordinationId} scope=${asgn.scope} depth=${asgn.depth} gate=${asgn.gate}`,
              `targetHost=${asgn.targetHostId} targetWorkspace=${asgn.targetWorkspaceId} toAgent=${asgn.toAgent?.agentId ?? "pending"} report=${asgn.latestReportId ?? "none"}`,
              ...(asgn.blockerDetail ? [`blocker=${asgn.blockerDetail.kind}: ${asgn.blockerDetail.summary}`] : []),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "apply",
    examples: ["ramulus assignment apply --input dag.json --confirm-graph"],
    view: "summary",
    summary:
      "Atomically validate and launch a task DAG from JSON (`--input dag.json`, `-`, or inline JSON; supports --wait)",
    usage:
      "ramulus assignment apply --input <dag.json|-|inline-json> [--coordination <id>] [--suite <name>] [--from <agentId>] [--wait] [--wait-mode all|any] [--timeout 300s] [--ignore-attention] [--json]",
    flags: [
      {
        name: "input",
        aliases: ["file"],
        type: "string",
        description: "Path to DAG JSON file, `-` for stdin, or inline JSON object/array (alias --file)",
      },
      { name: "coordination", type: "string", description: "Optional coordination group ID override" },
      { name: "suite", type: "string", description: "Optional Suite name override" },
      { name: "from", type: "string", description: "Originating Agent ID (defaults to RAMULUS_AGENT_ID)" },
      {
        name: "max-concurrency",
        type: "integer",
        description: "Optional max parallel workers in this coordination (1..64; unbounded by default)",
      },
      {
        name: "confirm-graph",
        type: "boolean",
        description: "Stage the entire DAG for user review & editing before creating worktrees or launching",
      },
      {
        name: "no-wake",
        type: "boolean",
        description: "Keep asynchronous reports in the thread without scheduling the parent Agent",
      },
      {
        name: "wait",
        type: "boolean",
        description: "Block via Host SSE until the submitted DAG settles or needs attention (returns inline reports)",
      },
      { name: "wait-mode", type: "string", description: "Wait mode when --wait is set: all (default) | any" },
      { name: "timeout", type: "string", description: "Max wait duration when --wait is set (default 300s)" },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "When --wait is set, do not wake early on attention/questions",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    inputSchema: z.object({
      fromAgentId: z.string().nullable().optional(),
      coordinationId: z.string().nullable().optional(),
      suite: z.string().nullable().optional(),
      maxConcurrency: z.number().int().min(1).max(64).nullable().optional(),
      nodes: z.array(AssignmentDagNodeInput).min(1),
    }),
    handler: async ({ parsed, env }) => {
      const shouldWait = flagBool(parsed, "wait");
      const waitModeRaw = flagStr(parsed, "wait-mode") ?? "all";
      if (shouldWait && waitModeRaw !== "all" && waitModeRaw !== "any") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --wait-mode "${waitModeRaw}". Expected all | any.`,
        });
      }
      const waitMode: "all" | "any" = waitModeRaw === "any" ? "any" : "all";
      const timeoutMs = shouldWait ? parseDurationMs(flagStr(parsed, "timeout"), 300_000) : 0;
      const ignoreAttention = flagBool(parsed, "ignore-attention");
      const rawPayload = readJsonInput(parsed, ["input", "file"]);
      const payload: Record<string, unknown> | null = Array.isArray(rawPayload)
        ? { nodes: rawPayload }
        : rawPayload && typeof rawPayload === "object"
          ? (rawPayload as Record<string, unknown>)
          : null;
      if (!payload || !Array.isArray(payload.nodes) || payload.nodes.length === 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_input",
          message: "Provide --input <dag.json|-|inline-json> with a non-empty `nodes` array",
        });
      }
      const nodes = normalizeDagNodesInput(payload.nodes, env.RAMULUS_WORKSPACE_ID, env);
      const rawFromAgentId =
        flagStr(parsed, "from") ??
        (typeof payload.fromAgentId === "string" ? payload.fromAgentId : undefined) ??
        env.RAMULUS_AGENT_ID ??
        null;
      const fromAgentId = rawFromAgentId ? normalizeAgentIdInput(rawFromAgentId) : null;
      const coordinationId =
        flagStr(parsed, "coordination") ??
        (typeof payload.coordinationId === "string" ? payload.coordinationId : null) ??
        null;
      const suite = flagStr(parsed, "suite") ?? (typeof payload.suite === "string" ? payload.suite : null) ?? null;
      const maxConcurrency =
        flagInt(parsed, "max-concurrency") ??
        (typeof payload.maxConcurrency === "number" ? payload.maxConcurrency : undefined);
      const confirmGraph =
        flagBool(parsed, "confirm-graph") ||
        (typeof payload.confirmGraph === "boolean" ? payload.confirmGraph : undefined);
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.apply",
            {
              fromAgentId,
              ...(!shouldWait && !flagBool(parsed, "no-wake") && fromAgentId === env.RAMULUS_AGENT_ID
                ? { wakeParent: true }
                : {}),
              coordinationId,
              suite,
              ...(confirmGraph !== undefined ? { confirmGraph } : {}),
              ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
              nodes,
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment apply",
        );
        if (receipt.result?.awaitingGraphConfirmation === "true") {
          const staged = {
            ...(receipt.result ?? {}),
            awaitingGraphConfirmation: true,
            hint: "Graph staged for user review and confirmation. Summarize briefly and end your turn without waiting.",
          };
          return {
            data: staged,
            receipt,
            summary: () => ({
              data: staged,
              text: [
                cliText("Staged for review", "已暂存，等待审核", env),
                receipt.result?.coordinationId,
                receipt.commandId,
              ]
                .filter(Boolean)
                .join(" · "),
            }),
            renderText: () => JSON.stringify(staged),
          };
        }
        if (shouldWait) {
          const createdIds = splitIds(
            typeof receipt.result?.assignmentIds === "string" ? [receipt.result.assignmentIds] : [],
          );
          const createdCord =
            typeof receipt.result?.coordinationId === "string" ? receipt.result.coordinationId : coordinationId;
          if (createdIds.length > 0 || createdCord) {
            const waited = await waitForAssignments(target.client, {
              explicitIds: createdIds,
              coordinationId: createdIds.length > 0 ? null : createdCord,
              questionCoordinationId: createdCord,
              mode: waitMode,
              untilKind: "settled",
              ignoreAttention,
              timeoutMs,
              callerAgentId: fromAgentId,
            });
            const merged = { ...(receipt.result ?? {}), wait: { timedOut: false, ...waited } };
            return {
              data: merged,
              receipt,
              summary: () => waitView(waited, env, receipt),
              renderText: () => JSON.stringify(merged),
            };
          }
        }
        return { data: receipt.result, receipt, summary: () => submission(receipt, parsed, env) };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "wait",
    examples: ["ramulus assignment wait <assignmentId>"],
    view: "summary",
    summary: "Block via Host SSE until Assignment(s) or a coordination DAG settle or need attention (zero polling)",
    usage:
      "ramulus assignment wait [assignmentIds...] [--coordination <cordId>] [--mode all|any] [--until settled|attention] [--ignore-attention] [--timeout 300s] [--json]",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string[]",
        description: "Assignment ID(s) to wait for (repeatable or comma-separated)",
      },
      { name: "coordination", type: "string", description: "Wait for all Assignments in this coordination DAG" },
      { name: "mode", choices: ["all", "any"], type: "string", description: "Wait mode: all (default) | any" },
      { name: "until", type: "string", description: "Stop condition: settled (default) | attention" },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "Do not wake early on blocked/pending_gate assignments, child attention, or cross-Agent questions",
      },
      { name: "timeout", type: "string", description: "Max wait duration (default 300s, e.g. 30s, 5m)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const explicitIds = splitIds([...args, ...flagList(parsed, "assignment", "id")]);
      const coordinationId = flagStr(parsed, "coordination") ?? null;
      if (!explicitIds.length && !coordinationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment wait <assignmentId...> or --coordination <cordId>",
        });
      }
      const modeRaw = flagStr(parsed, "mode") ?? "all";
      if (modeRaw !== "all" && modeRaw !== "any") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_mode",
          message: `Invalid --mode "${modeRaw}". Expected all | any.`,
        });
      }
      const mode: "all" | "any" = modeRaw;
      const untilRaw = flagStr(parsed, "until") ?? "settled";
      if (!ASSIGNMENT_WAIT_UNTIL_MODES.has(untilRaw)) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_until",
          message: `Invalid --until "${untilRaw}". Expected settled | attention.`,
        });
      }
      const untilKind = untilRaw as "settled" | "attention";
      const ignoreAttention = flagBool(parsed, "ignore-attention");
      const timeoutMs = parseDurationMs(flagStr(parsed, "timeout"), 300_000);
      const callerAgentId = env.RAMULUS_AGENT_ID ? normalizeAgentIdInput(env.RAMULUS_AGENT_ID) : null;

      const target = await resolveSingleTarget(parsed, env);
      try {
        const finalRes = await waitForAssignments(target.client, {
          explicitIds,
          coordinationId,
          mode,
          untilKind,
          ignoreAttention,
          timeoutMs,
          callerAgentId,
        });
        return {
          data: { timedOut: false, ...finalRes },
          summary: () => waitView(finalRes, env),
          renderText: () => JSON.stringify(finalRes),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "approve",
    summary: "Approve a pending_gate Assignment and launch it",
    usage: "ramulus assignment approve <assignmentId>",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string",
        description: "Assignment ID (or pass as first positional arg)",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment approve <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.approve", { assignmentId }, flagStr(parsed, "command-id")),
          "assignment approve",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "launch-graph",
    summary: "Confirm and batch-launch all ready pending_gate nodes in a coordination graph",
    usage: "ramulus assignment launch-graph <coordinationId> [--json]",
    flags: [
      {
        name: "coordination",
        aliases: ["id"],
        type: "string",
        description: "Coordination ID (or pass as first positional arg)",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const coordinationId = args[0] ?? flagStr(parsed, "coordination", "id");
      if (!coordinationId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment launch-graph <coordinationId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.launchGraph", { coordinationId }, flagStr(parsed, "command-id")),
          "assignment launch-graph",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "cancel",
    summary: "Cancel an Assignment (supports --cascade for downstream & descendants, and --cleanup-worktree)",
    usage: "ramulus assignment cancel <assignmentId> [--cascade] [--cleanup-worktree]",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string",
        description: "Assignment ID (or pass as first positional arg)",
      },
      { name: "cascade", type: "boolean", description: "Also cancel downstream dependent Assignments and descendants" },
      {
        name: "cleanup-worktree",
        type: "boolean",
        description: "Also remove derived Git Worktrees created exclusively for cancelled Assignment(s)",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment cancel <assignmentId> [--cascade] [--cleanup-worktree]",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.cancel",
            {
              assignmentId,
              cascade: flagBool(parsed, "cascade"),
              ...(flagBool(parsed, "cleanup-worktree") ? { cleanupWorktree: true } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment cancel",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "update",
    summary: "Edit an unlaunched (pending_deps / pending_gate / queued) Assignment in place",
    usage:
      "ramulus assignment update <assignmentId> [--title <t>] [--objective <obj>] [--executor <exec>] [--model <id>] [--effort <lvl>] [--fast] [--permission-mode <mode>] [--gate auto|human|coordinator] [--timeout-sec <sec>] [--depends-on <id>...]",
    flags: [
      { name: "assignment", aliases: ["id"], type: "string", description: "Assignment ID (or first positional arg)" },
      { name: "title", type: "string", description: "Revised title" },
      { name: "objective", aliases: ["brief"], type: "string", description: "Revised objective" },
      { name: "executor", type: "string", description: "Revised Executor ID" },
      { name: "model", type: "string", description: "Revised model ID" },
      { name: "effort", type: "string", description: "Revised reasoning effort" },
      { name: "fast", type: "boolean", description: "Toggle fast mode" },
      {
        name: "permission-mode",
        choices: ["read-only", "ask", "auto", "full"],
        aliases: ["permission"],
        type: "string",
        description: "Revised permission mode: read-only | ask | auto | full",
      },
      { name: "gate", type: "string", description: "Revised launch gate: auto | human | coordinator" },
      { name: "timeout-sec", type: "integer", description: "Revised server-side timeout in seconds (10..86400)" },
      { name: "max-retries", type: "integer", description: "Revised auto-retry count (0..10)" },
      { name: "fallback-executor", type: "string", description: "Revised fallback Executor ID for auto-retries" },
      {
        name: "depends-on",
        type: "string[]",
        description: "Replace upstream dependency Assignment IDs (repeatable or comma-separated)",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment update <assignmentId> [options]",
        });
      }
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      let permissionMode: PermissionMode | undefined;
      if (permRaw !== undefined) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission_mode",
            message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const gateRaw = flagStr(parsed, "gate");
      let gate: "auto" | "human" | "coordinator" | undefined;
      if (gateRaw !== undefined) {
        if (gateRaw !== "auto" && gateRaw !== "human" && gateRaw !== "coordinator") {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_gate",
            message: `Invalid --gate "${gateRaw}". Expected auto | human | coordinator.`,
          });
        }
        gate = gateRaw;
      }
      const title = flagStr(parsed, "title");
      const objective = flagStr(parsed, "objective", "brief");
      const executor = flagStr(parsed, "executor");
      const model = flagStr(parsed, "model");
      const effort = flagStr(parsed, "effort");
      const fast = parsed.flags.has("fast") ? flagBool(parsed, "fast") : undefined;
      const timeoutSec = flagInt(parsed, "timeout-sec");
      const maxRetries = flagInt(parsed, "max-retries");
      const fallbackExecutor = flagStr(parsed, "fallback-executor");
      const retryPolicy =
        maxRetries !== undefined || fallbackExecutor !== undefined
          ? { maxRetries: maxRetries ?? 1, ...(fallbackExecutor ? { fallbackExecutor } : {}) }
          : undefined;
      const hasDependsOn = parsed.flags.has("depends-on");
      const dependsOn = hasDependsOn ? splitIds(flagList(parsed, "depends-on")) : undefined;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.update",
            {
              assignmentId,
              ...(title !== undefined ? { title } : {}),
              ...(objective !== undefined ? { objective } : {}),
              ...(executor !== undefined ? { executor } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(fast !== undefined ? { fast } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(gate !== undefined ? { gate } : {}),
              ...(timeoutSec !== undefined ? { timeoutSec } : {}),
              ...(retryPolicy !== undefined ? { retryPolicy } : {}),
              ...(dependsOn !== undefined ? { dependsOn } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment update",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "reconcile",
    summary: "Reconcile an unknown local or cross-Host Assignment via original receipt lookup",
    usage: "ramulus assignment reconcile <assignmentId>",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string",
        description: "Assignment ID (or pass as first positional arg)",
      },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment reconcile <assignmentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command("assignment.reconcile", { assignmentId }, flagStr(parsed, "command-id")),
          "assignment reconcile",
        );
        return { data: receipt.result, receipt };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "retry",
    view: "summary",
    summary:
      "Retry a failed, cancelled, unknown, partial, or blocked Assignment in place (supports executor/model/effort/objective overrides and --wait)",
    usage:
      "ramulus assignment retry <assignmentId> [--executor <exec>] [--model <id>] [--effort <lvl>] [--fast] [--permission-mode <mode>] [--objective <text>] [--wait] [--timeout 300s] [--ignore-attention] [--json]",
    flags: [
      {
        name: "assignment",
        aliases: ["id"],
        type: "string",
        description: "Assignment ID (or pass as first positional arg)",
      },
      { name: "executor", type: "string", description: "Optional fallback Executor ID override" },
      { name: "model", type: "string", description: "Optional model ID override" },
      { name: "effort", type: "string", description: "Optional reasoning effort override" },
      { name: "fast", type: "boolean", description: "Enable fast mode if supported by executor" },
      {
        name: "permission-mode",
        choices: ["read-only", "ask", "auto", "full"],
        aliases: ["permission"],
        type: "string",
        description: "Optional permission mode override (capped by parent)",
      },
      {
        name: "objective",
        aliases: ["brief"],
        type: "string",
        description: "Optional revised task objective",
      },
      {
        name: "wait",
        type: "boolean",
        description: "Block via Host SSE until the retried Assignment settles or needs attention",
      },
      { name: "timeout", type: "string", description: "Max wait duration when --wait is set (default 300s)" },
      {
        name: "ignore-attention",
        type: "boolean",
        description: "When --wait is set, do not wake early on attention/questions",
      },
    ],
    mutating: true,
    requiredCapabilities: ["agent.spawn"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment retry <assignmentId>",
        });
      const permRaw = flagStr(parsed, "permission-mode", "permission");
      let permissionMode: PermissionMode | undefined;
      if (permRaw) {
        const parsedPerm = PermissionMode.safeParse(permRaw);
        if (!parsedPerm.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_permission_mode",
            message: `Invalid --permission-mode "${permRaw}". Expected ${PermissionMode.options.join(" | ")}.`,
          });
        }
        permissionMode = parsedPerm.data;
      }
      const executorFlag = flagStr(parsed, "executor");
      const modelFlag = flagStr(parsed, "model");
      const effortFlag = flagStr(parsed, "effort");
      const objectiveFlag = flagStr(parsed, "objective", "brief");
      const shouldWait = flagBool(parsed, "wait");
      const timeoutMs = shouldWait ? parseDurationMs(flagStr(parsed, "timeout"), 300_000) : 0;
      const ignoreAttention = flagBool(parsed, "ignore-attention");
      const callerAgentId = env.RAMULUS_AGENT_ID ? normalizeAgentIdInput(env.RAMULUS_AGENT_ID) : null;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "assignment.retry",
            {
              assignmentId,
              ...(executorFlag ? { executor: executorFlag } : {}),
              ...(modelFlag !== undefined ? { model: modelFlag } : {}),
              ...(effortFlag !== undefined ? { effort: effortFlag } : {}),
              ...(flagBool(parsed, "fast") ? { fast: true } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(objectiveFlag ? { objective: objectiveFlag } : {}),
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment retry",
        );
        if (shouldWait) {
          const waited = await waitForAssignments(target.client, {
            explicitIds: [assignmentId],
            coordinationId: null,
            mode: "all",
            untilKind: "settled",
            ignoreAttention,
            timeoutMs,
            callerAgentId,
          });
          const merged = { ...(receipt.result ?? {}), wait: { timedOut: false, ...waited } };
          return {
            data: merged,
            receipt,
            summary: () => waitView(waited, env, receipt),
            renderText: () => JSON.stringify(merged),
          };
        }
        return { data: receipt.result, receipt, summary: () => submission(receipt, parsed, env) };
      } finally {
        target.close();
      }
    },
  });

  const resolveAssignmentWorktreePair = async (
    client: OrchestrationHostClient,
    assignmentId: string,
    explicitTargetWsId?: string,
  ) => {
    const snap = await client.snapshot();
    const asgn = (snap.assignments ?? []).find((a) => a.id === assignmentId);
    if (!asgn) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "not_found",
        message: `Assignment ${assignmentId} not found`,
      });
    }
    const sourceWs = snap.workspaces.find((w) => w.id === asgn.targetWorkspaceId);
    if (!sourceWs) {
      throw new CliError({
        exitCode: EXIT_NOT_FOUND,
        code: "not_found",
        message: `Target workspace ${asgn.targetWorkspaceId} for assignment ${assignmentId} not found`,
      });
    }
    const baseWsId =
      explicitTargetWsId ??
      asgn.originWorkspaceId ??
      sourceWs.originWorkspaceId ??
      (asgn.fromAgent.workspaceId !== sourceWs.id ? asgn.fromAgent.workspaceId : null);
    return { asgn, sourceWs, baseWsId };
  };

  registry.register({
    family: "assignment",
    subcommand: "diff",
    summary: "Inspect the Git diff produced by an Assignment's derived Worktree against its base Workspace",
    usage: "ramulus assignment diff <assignmentId> [--base-workspace <wsId>] [--stat] [--path <rel>] [--json]",
    flags: [
      { name: "assignment", aliases: ["id"], type: "string", description: "Assignment ID (or first positional arg)" },
      { name: "base-workspace", aliases: ["base"], type: "string", description: "Override base Workspace ID" },
      { name: "stat", type: "boolean", description: "Show diffstat summary only" },
      { name: "path", type: "string", description: "Limit diff to a specific relative path" },
      { name: "mode", type: "string", description: "Git diff mode: three-dot (default) | two-dot" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment diff <assignmentId>",
        });
      }
      const modeRaw = flagStr(parsed, "mode");
      const mode: "three-dot" | "two-dot" | undefined =
        modeRaw === "three-dot" || modeRaw === "two-dot" ? modeRaw : undefined;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { sourceWs, baseWsId } = await resolveAssignmentWorktreePair(
          target.client,
          assignmentId,
          flagStr(parsed, "base-workspace", "base"),
        );
        if (!baseWsId) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_base_workspace",
            message: `Assignment ${assignmentId} did not use a separate derived worktree; pass --base-workspace <wsId>.`,
          });
        }
        const pathArg = flagStr(parsed, "path");
        const diff = await requireHostMethod(target.client, "worktreeDiff")(baseWsId, sourceWs.id, {
          ...(mode ? { mode } : {}),
          stat: flagBool(parsed, "stat"),
          ...(pathArg ? { path: pathArg } : {}),
        });
        return {
          data: { assignmentId, sourceWorkspaceId: sourceWs.id, ...diff },
          renderText: () => (flagBool(parsed, "stat") ? diff.stat : (diff.patch ?? diff.stat)),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "conflicts",
    summary: "Run a zero-side-effect merge conflict probe for an Assignment's Worktree",
    usage: "ramulus assignment conflicts <assignmentId> [--into <targetWsId>] [--json]",
    flags: [
      { name: "assignment", aliases: ["id"], type: "string", description: "Assignment ID (or first positional arg)" },
      { name: "into", aliases: ["target-workspace", "target"], type: "string", description: "Target Workspace ID" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment conflicts <assignmentId> [--into <targetWsId>]",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { sourceWs, baseWsId } = await resolveAssignmentWorktreePair(
          target.client,
          assignmentId,
          flagStr(parsed, "into", "target-workspace", "target"),
        );
        if (!baseWsId) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_base_workspace",
            message: `Cannot infer target workspace for assignment ${assignmentId}; pass --into <targetWsId>.`,
          });
        }
        const report = await requireHostMethod(target.client, "worktreeCheckConflicts")(sourceWs.id, baseWsId);
        return {
          data: { assignmentId, ...report },
          renderText: () =>
            report.clean
              ? `✓ Clean merge (${sourceWs.branch ?? sourceWs.id} -> ${baseWsId})`
              : `✗ Conflicts (${report.conflictedFiles.length}): ${report.conflictedFiles.join(", ")}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "merge",
    summary: "Merge an Assignment's Worktree changes into its origin/base Workspace",
    usage:
      "ramulus assignment merge <assignmentId> [--into <targetWsId>] [--strategy ff|merge|squash] [--message <msg>] [--delete-worktree] [--delete-branch] [--json]",
    flags: [
      { name: "assignment", aliases: ["id"], type: "string", description: "Assignment ID (or first positional arg)" },
      { name: "into", aliases: ["target-workspace", "target"], type: "string", description: "Target Workspace ID" },
      { name: "strategy", type: "string", description: "Merge strategy: merge (default) | ff | squash" },
      { name: "message", type: "string", description: "Optional merge/squash commit message" },
      {
        name: "delete-worktree",
        aliases: ["delete-source"],
        type: "boolean",
        description: "Delete the Assignment's Worktree after a clean merge",
      },
      { name: "delete-branch", type: "boolean", description: "Delete the source branch after a clean merge" },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment merge <assignmentId> [--strategy ff|merge|squash]",
        });
      }
      const strategyRaw = flagStr(parsed, "strategy") ?? "merge";
      if (strategyRaw !== "ff" && strategyRaw !== "merge" && strategyRaw !== "squash") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_strategy",
          message: `Invalid --strategy "${strategyRaw}". Expected ff | merge | squash.`,
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { sourceWs, baseWsId } = await resolveAssignmentWorktreePair(
          target.client,
          assignmentId,
          flagStr(parsed, "into", "target-workspace", "target"),
        );
        if (!baseWsId) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "missing_base_workspace",
            message: `Cannot infer target workspace for assignment ${assignmentId}; pass --into <targetWsId>.`,
          });
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.merge",
            {
              sourceWorkspaceId: sourceWs.id,
              targetWorkspaceId: baseWsId,
              strategy: strategyRaw,
              message: flagStr(parsed, "message") ?? null,
              deleteSource: flagBool(parsed, "delete-worktree", "delete-source"),
              deleteBranch: flagBool(parsed, "delete-branch"),
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment merge",
        );
        return {
          data: {
            assignmentId,
            sourceWorkspaceId: sourceWs.id,
            targetWorkspaceId: baseWsId,
            ...(receipt.result ?? {}),
          },
          receipt,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "assignment",
    subcommand: "cleanup",
    summary: "Remove the derived Worktree created for an Assignment (refuses primary Workspaces)",
    usage: "ramulus assignment cleanup <assignmentId> [--keep-branch] [--json]",
    flags: [
      { name: "assignment", aliases: ["id"], type: "string", description: "Assignment ID (or first positional arg)" },
      { name: "keep-branch", type: "boolean", description: "Preserve the Git branch while removing the Worktree" },
    ],
    mutating: true,
    handler: async ({ parsed, args, env }) => {
      const assignmentId = args[0] ?? flagStr(parsed, "assignment", "id");
      if (!assignmentId) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus assignment cleanup <assignmentId>",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        const { sourceWs } = await resolveAssignmentWorktreePair(target.client, assignmentId);
        if (!sourceWs.worktree || sourceWs.primary) {
          throw new CliError({
            exitCode: EXIT_CONFLICT,
            code: "not_derived_worktree",
            message: `Assignment ${assignmentId} targets primary/non-worktree workspace ${sourceWs.id}; refusing to remove.`,
          });
        }
        const receipt = assertReceiptAccepted(
          await target.client.command(
            "worktree.remove",
            {
              workspaceId: sourceWs.id,
              deleteBranch: !flagBool(parsed, "keep-branch"),
              forceDirty: true,
              forceUnmerged: true,
              childWorktreePolicy: "cascade",
            },
            flagStr(parsed, "command-id"),
          ),
          "assignment cleanup",
        );
        return { data: { assignmentId, removedWorkspaceId: sourceWs.id, ...(receipt.result ?? {}) }, receipt };
      } finally {
        target.close();
      }
    },
  });

  // ── graph ──
  registry.register({
    family: "graph",
    subcommand: "tree",
    examples: ["ramulus graph tree --depth 2"],
    view: "summary",
    summary: "Query the recursive Agent & Assignment tree (supports --root, --depth)",
    usage: "ramulus graph tree [rootAgentId] [--depth 4] [--archived] [--json]",
    flags: [
      { name: "root", type: "string", description: "Optional root Agent ID" },
      { name: "depth", type: "integer", description: "Maximum tree traversal depth" },
      { name: "archived", type: "boolean", description: "Include archived Agents" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawRoot = args[0] ?? flagStr(parsed, "root");
      const root = rawRoot ? normalizeAgentIdInput(rawRoot) : undefined;
      const depth = flagInt(parsed, "depth");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const tree = await requireHostMethod(
          target.client,
          "graphTree",
        )({
          ...(root ? { root } : {}),
          ...(depth !== undefined ? { depth } : {}),
          includeArchived: flagBool(parsed, "archived"),
        });
        const render = (node: typeof tree, indent = 0): string[] => [
          `${"  ".repeat(indent)}${node.id}  ${node.title} [${node.state}${node.profile ? ` · ${node.profile}` : ""}${node.branch ? ` · ⎇ ${node.branch}` : ""}]`,
          ...node.children.flatMap((c) => render(c, indent + 1)),
        ];
        return {
          data: tree,
          summary: () => {
            const pending = [{ node: tree, depth: 0 }];
            const items = [];
            let total = 0;
            while (pending.length) {
              const next = pending.pop();
              if (!next) break;
              const { node, depth } = next;
              total++;
              if (items.length < 10)
                items.push({
                  id: node.id,
                  state: node.state,
                  title: preview(node.title),
                  children: node.children.length,
                  depth,
                });
              for (let k = node.children.length - 1; k >= 0; k--) {
                const child = node.children[k];
                if (child) pending.push({ node: child, depth: depth + 1 });
              }
            }
            const truncated = items.length < total;
            const lines = items.map((n) => terminalText(`${"  ".repeat(n.depth)}${n.id} [${n.state}] ${n.title}`));
            return {
              data: { total, items, truncated },
              text: [...lines, ...(truncated ? [`10/${total} · --full`] : [])].join("\n"),
            };
          },
          renderText: () => render(tree).join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "dag",
    view: "summary",
    summary: "Query a coordination DAG with critical path, blockers, and Suite acceptance gates",
    usage: "ramulus graph dag <coordinationId> [--json]",
    flags: [{ name: "coordination", type: "string", description: "Coordination ID (or pass as first positional arg)" }],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const cordId = args[0] ?? flagStr(parsed, "coordination");
      if (!cordId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph dag <coordinationId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const dag = await requireHostMethod(target.client, "graphDag")(cordId);
        return {
          data: dag,
          summary: () => {
            const { coordinationId, summary, criticalPathIds, blockingNodeIds } = dag;
            const pendingGates = dag.acceptanceGates.filter((g) => !g.satisfied).map((g) => g.id);
            return {
              data: { coordinationId, summary, criticalPathIds, blockingNodeIds, pendingGates },
              text: [
                coordinationId,
                ...Object.entries(summary).map(([key, count]) => `${key}=${count}`),
                ...blockingNodeIds.map((id) => `blocker=${id}`),
                ...pendingGates.map((id) => `gate=${id}`),
              ]
                .map(terminalText)
                .join(" · "),
            };
          },
          renderText: () =>
            [
              `DAG ${dag.coordinationId} (suite=${dag.suiteName ?? "none"}) · total=${dag.summary.total} running=${dag.summary.running} completed=${dag.summary.completed} blocked=${dag.summary.blocked}`,
              `Critical path: ${dag.criticalPathIds.join(" -> ") || "—"}`,
              ...dag.nodes.map((n) => `  ${n.id} [${n.state}] (${n.profile ?? n.executor}) ${n.title}`),
            ].join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "lineage",
    summary: "Query ancestors, siblings, descendants, assignment, and open questions for one Agent",
    usage: "ramulus graph lineage [agentId] [--json]",
    flags: [{ name: "agent", type: "string", description: "Agent ID (defaults to RAMULUS_AGENT_ID)" }],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const rawId = args[0] ?? flagStr(parsed, "agent") ?? env.RAMULUS_AGENT_ID;
      const id = rawId ? normalizeAgentIdInput(rawId) : "";
      if (!id)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph lineage <agentId>",
        });
      const target = await resolveSingleTarget(parsed, env);
      try {
        const lineage = await requireHostMethod(target.client, "graphLineage")(id);
        return {
          data: lineage,
          renderText: () =>
            `Self: ${lineage.self.id} (${lineage.self.title})\nAncestors: ${lineage.ancestors.map((a) => a.id).join(" -> ") || "root"}\nSiblings: ${lineage.siblings.length} · Descendants: ${lineage.descendants.length} · Open questions: ${lineage.openQuestions.length}`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "graph",
    subcommand: "impact",
    summary: "Compute pre-archive / pre-remove impact for an Agent or Workspace",
    usage: "ramulus graph impact [--kind agent|workspace] [--workspace <wsId> | --agent <agentId> | <id>] [--json]",
    flags: [
      {
        name: "kind",
        type: "string",
        description: "Target kind: agent | workspace (auto-inferred from --workspace or w-* prefix)",
      },
      { name: "workspace", type: "string", description: "Workspace ID to analyze (implies --kind workspace)" },
      { name: "agent", aliases: ["id"], type: "string", description: "Agent ID to analyze (implies --kind agent)" },
    ],
    requiredCapabilities: ["agent.observe"],
    handler: async ({ parsed, args, env }) => {
      const explicitKind = flagStr(parsed, "kind");
      const wsFlag = flagStr(parsed, "workspace");
      const agentFlag = flagStr(parsed, "agent");
      if (explicitKind && explicitKind !== "agent" && explicitKind !== "workspace") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_kind",
          message: `--kind must be "agent" or "workspace" (got "${explicitKind}")`,
        });
      }
      if (wsFlag && explicitKind === "agent") {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "conflicting_flags",
          message: "Cannot combine --workspace with --kind agent",
        });
      }
      const rawId = wsFlag ?? agentFlag ?? args[0] ?? flagStr(parsed, "id");
      if (!rawId)
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "missing_argument",
          message: "Usage: ramulus graph impact [--kind agent|workspace] <id>",
        });
      const kind: "agent" | "workspace" =
        explicitKind === "workspace" || explicitKind === "agent"
          ? explicitKind
          : wsFlag || rawId.startsWith("w-")
            ? "workspace"
            : "agent";
      const id = kind === "agent" ? normalizeAgentIdInput(rawId) : rawId;
      const target = await resolveSingleTarget(parsed, env);
      try {
        const impact = await requireHostMethod(target.client, "graphImpact")(kind, id);
        return {
          data: impact,
          renderText: () =>
            `Impact (${impact.targetKind} ${impact.targetId}): safeToArchive=${impact.safeToArchive} activeAgents=${impact.activeAgents.length} activeAssignments=${impact.activeAssignments.length} openAttention=${impact.openAttentionCount}`,
        };
      } finally {
        target.close();
      }
    },
  });
}
