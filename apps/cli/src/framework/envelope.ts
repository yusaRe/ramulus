// Unified CLI JSON envelope, structured error types, and canonical exit codes (0..6).
import {
  CommandOutcomeUnknownError,
  formatClientErrorMessage,
  HostEventDecodeError,
  HostProtocolDecodeError,
  HostRequestError,
} from "@ramulus/client/errors";
import type { Receipt } from "@ramulus/core";
import { ZodError } from "zod";
import { cliText } from "../i18n.ts";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH = 3;
export const EXIT_NOT_FOUND = 4;
export const EXIT_CONFLICT = 5;
export const EXIT_UNKNOWN = 6;

export class CliError extends Error {
  readonly exitCode: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly hint: string | null;
  readonly commandId: string | null;
  readonly detail: Record<string, unknown> | undefined;
  readonly nextAction: Record<string, unknown> | string | undefined;

  constructor(options: {
    exitCode: number;
    code: string;
    message: string;
    retryable?: boolean;
    hint?: string | null;
    commandId?: string | null;
    detail?: Record<string, unknown> | undefined;
    nextAction?: Record<string, unknown> | string | undefined;
  }) {
    super(options.message);
    this.name = "CliError";
    this.exitCode = options.exitCode;
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.hint = options.hint ?? null;
    this.commandId = options.commandId ?? null;
    this.detail = options.detail;
    this.nextAction = options.nextAction;
  }
}

function classifyError(err: unknown): {
  exitCode: number;
  code: string;
  message: string;
  retryable: boolean;
  hint: string | null;
  commandId: string | null;
  detail?: Record<string, unknown> | undefined;
  nextAction?: Record<string, unknown> | string | undefined;
} {
  if (err instanceof CliError) {
    return {
      exitCode: err.exitCode,
      code: err.code,
      message: err.message,
      retryable: err.retryable,
      hint: err.hint,
      commandId: err.commandId,
      detail: err.detail,
      nextAction: err.nextAction,
    };
  }
  if (err instanceof CommandOutcomeUnknownError) {
    return {
      exitCode: EXIT_UNKNOWN,
      code: "outcome_unknown",
      message: err.message,
      retryable: false,
      hint: `Run 'ramulus receipt get ${err.commandId} --json' before retrying.`,
      commandId: err.commandId,
      nextAction: { command: `ramulus receipt get ${err.commandId} --json` },
    };
  }
  if (err instanceof HostRequestError) {
    const exitCode =
      err.status === 401 || err.status === 403
        ? EXIT_AUTH
        : err.status === 404
          ? EXIT_NOT_FOUND
          : err.status === 409 || err.status === 429
            ? EXIT_CONFLICT
            : err.status === 400
              ? EXIT_USAGE
              : EXIT_ERROR;
    const nextActionHint =
      typeof err.nextAction === "string"
        ? err.nextAction
        : err.nextAction && typeof err.nextAction.command === "string"
          ? `Run '${err.nextAction.command}'`
          : null;
    return {
      exitCode,
      code: err.code,
      message: err.message,
      retryable: err.status >= 500 || err.status === 429,
      hint:
        err.code === "permission_answer_human_only" || err.code === "human_only"
          ? "This action requires the human operator and cannot be performed with a Ramulus-Agent token."
          : nextActionHint,
      commandId: null,
      detail: err.detail,
      nextAction: err.nextAction,
    };
  }
  if (err instanceof HostProtocolDecodeError || err instanceof HostEventDecodeError || err instanceof ZodError) {
    return {
      exitCode: EXIT_ERROR,
      code: "protocol_decode_error",
      message: formatClientErrorMessage(err),
      retryable: true,
      hint: "Host returned a payload that does not match this CLI schema. Check that Host and CLI versions match and run 'ramulus host doctor'.",
      commandId: null,
    };
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return {
      exitCode: EXIT_CONFLICT,
      code: "timeout",
      message: err.message || "The operation timed out.",
      retryable: true,
      hint: "The Host or backend did not complete before the request timeout. Run 'ramulus host doctor' or retry.",
      commandId: null,
    };
  }
  if (err instanceof Error) {
    return {
      exitCode: EXIT_ERROR,
      code: "internal_error",
      message: err.message,
      retryable: false,
      hint: null,
      commandId: null,
    };
  }
  return {
    exitCode: EXIT_ERROR,
    code: "unknown_error",
    message: String(err),
    retryable: false,
    hint: null,
    commandId: null,
  };
}

export interface SuccessEnvelope {
  ok: true;
  schemaVersion: 1;
  command: string;
  hostId: string | null;
  dataEpoch: string | null;
  receipt?: Receipt;
  data: unknown;
}

export interface ErrorEnvelope {
  ok: false;
  schemaVersion: 1;
  command: string;
  error: {
    code: string;
    message: string;
    retryable: boolean;
    hint?: string;
    commandId?: string;
    detail?: Record<string, unknown>;
    nextAction?: Record<string, unknown> | string;
  };
}

export function formatSuccessEnvelope(options: {
  command: string;
  hostId?: string | null;
  dataEpoch?: string | null;
  receipt?: Receipt | null;
  data: unknown;
}): SuccessEnvelope {
  return {
    ok: true,
    schemaVersion: 1,
    command: options.command,
    hostId: options.hostId ?? null,
    dataEpoch: options.dataEpoch ?? null,
    ...(options.receipt ? { receipt: options.receipt } : {}),
    data: options.data,
  };
}

export function formatErrorEnvelope(command: string, err: unknown): { exitCode: number; envelope: ErrorEnvelope } {
  // A pre-feature Host falls through its /api/* handler. A missing live target has a different diagnostic.
  const unavailable =
    /^(?:settings |agent (?:config|resolve|workspace-defaults)|library |executors )/.test(command) &&
    err instanceof HostRequestError &&
    err.status === 404 &&
    err.code === "not_found" &&
    err.message === "Endpoint not found";
  const info = classifyError(
    unavailable
      ? new CliError({
          code: "unsupported",
          exitCode: EXIT_NOT_FOUND,
          message: cliText("This Host does not support the requested operation.", "当前 Host 不支持此操作。"),
          hint: cliText(
            "Check Host and Workbench versions or use the corresponding settings page.",
            "请检查 Host 和工作台版本，或前往对应设置页。",
          ),
        })
      : err,
  );
  return {
    exitCode: info.exitCode,
    envelope: {
      ok: false,
      schemaVersion: 1,
      command,
      error: {
        code: info.code,
        message: info.message,
        retryable: info.retryable,
        ...(info.hint ? { hint: info.hint } : {}),
        ...(info.commandId ? { commandId: info.commandId } : {}),
        ...(info.detail ? { detail: info.detail } : {}),
        ...(info.nextAction ? { nextAction: info.nextAction } : {}),
      },
    },
  };
}

export function assertReceiptAccepted(receipt: Receipt, commandName: string): Receipt {
  if (receipt.status === "accepted") return receipt;
  const code = receipt.error?.code ?? "command_rejected";
  const message = receipt.error?.message ?? `Command ${commandName} rejected`;
  if (code === "outcome_unknown") {
    throw new CliError({
      exitCode: EXIT_UNKNOWN,
      code,
      message,
      commandId: receipt.commandId,
      hint: `Run 'ramulus receipt get ${receipt.commandId} --json' to check final outcome.`,
    });
  }
  const exitCode =
    code === "not_found"
      ? EXIT_NOT_FOUND
      : code === "dag_cycle_detected" ||
          code === "duplicate_key" ||
          code === "invalid_dependency" ||
          code.startsWith("invalid_")
        ? EXIT_USAGE
        : code === "forbidden" ||
            code.includes("forbidden") ||
            code === "human_only" ||
            code === "permission_answer_human_only"
          ? EXIT_AUTH
          : code === "busy" ||
              code === "workspace_busy" ||
              code === "command_conflict" ||
              code === "library_changed" ||
              code === "preferences_changed" ||
              code.includes("conflict") ||
              code.includes("fenced") ||
              code.includes("quota")
            ? EXIT_CONFLICT
            : EXIT_ERROR;
  throw new CliError({ exitCode, code, message, commandId: receipt.commandId });
}
