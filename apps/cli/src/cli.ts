// CLI runner shared by the entry point and in-process callers.

import { commandGroups } from "./command-groups.ts";
import { flagBool, parseArgv } from "./framework/args.ts";
import { EXIT_OK, formatErrorEnvelope, formatSuccessEnvelope } from "./framework/envelope.ts";
import { getObservedHostIdentity, withTrackedHostClients } from "./framework/host-identity.ts";
import { outputMode, receiptSummary } from "./framework/output.ts";
import { CommandRegistry } from "./framework/registry.ts";
import { cliName } from "./i18n.ts";

export function createCliRegistry(): CommandRegistry {
  return new CommandRegistry(commandGroups);
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  io?: { writeOut?: (s: string) => void; writeErr?: (s: string) => void },
): Promise<CliRunResult> {
  const registry = createCliRegistry();
  const parsed = parseArgv(argv);
  const json = flagBool(parsed, "json");
  const quiet = flagBool(parsed, "quiet");
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const emitOut = (s: string) => {
    outChunks.push(s);
    io?.writeOut?.(s);
  };
  const emitErr = (s: string) => {
    errChunks.push(s);
    io?.writeErr?.(s);
  };

  return withTrackedHostClients(async () => {
    let selected: string | undefined;
    try {
      const mode = outputMode(parsed, env);
      const { commandName, outcome } = await registry.dispatch(parsed, env, argv, (command) => {
        selected = command;
      });
      if (!outcome) {
        return { exitCode: EXIT_OK, stdout: outChunks.join(""), stderr: errChunks.join("") };
      }
      const summary =
        mode.summary && (!quiet || json) ? (outcome.summary?.() ?? receiptSummary(outcome, env)) : undefined;
      const observed = getObservedHostIdentity();
      if (json) {
        const envelope = formatSuccessEnvelope({
          command: commandName,
          hostId: outcome.hostId ?? observed.hostId,
          dataEpoch: outcome.dataEpoch ?? observed.dataEpoch,
          receipt: outcome.receipt ?? null,
          data: summary ? summary.data : outcome.data,
        });
        emitOut(`${summary ? JSON.stringify({ ...envelope, viewVersion: 2 }) : JSON.stringify(envelope, null, 2)}\n`);
      } else if (quiet) {
        if (outcome.quietValue !== undefined) {
          const value = typeof outcome.quietValue === "function" ? outcome.quietValue() : outcome.quietValue;
          if (value) emitOut(`${value}\n`);
        } else if (outcome.receipt?.result) {
          const r = outcome.receipt.result;
          const primaryVal =
            r.agentId ??
            r.workspaceId ??
            r.projectId ??
            r.assignmentId ??
            (mode.legacy ? Object.values(r)[0] : undefined);
          if (primaryVal) emitOut(`${primaryVal}\n`);
        } else if (typeof outcome.data === "string") {
          emitOut(`${outcome.data}\n`);
        }
      } else if (summary?.text !== undefined || outcome.renderText) {
        const text = summary?.text ?? outcome.renderText?.(outcome.data);
        if (text) emitOut(`${text}\n`);
        for (const w of outcome.warnings ?? []) {
          emitErr(`Warning: ${w}\n`);
        }
      } else if (outcome.data !== undefined && outcome.data !== null) {
        emitOut(`${JSON.stringify(outcome.data, null, 2)}\n`);
        for (const w of outcome.warnings ?? []) {
          emitErr(`Warning: ${w}\n`);
        }
      }
      return { exitCode: EXIT_OK, stdout: outChunks.join(""), stderr: errChunks.join("") };
    } catch (err) {
      const cmdLabel = selected ?? (parsed.positionals.slice(0, 2).join(" ") || cliName(env));
      const { exitCode, envelope } = formatErrorEnvelope(cmdLabel, err);
      if (json) {
        emitOut(`${JSON.stringify(envelope, null, 2)}\n`);
      } else {
        emitErr(`Error [${envelope.error.code}]: ${envelope.error.message}\n`);
        if (envelope.error.hint) emitErr(`Hint: ${envelope.error.hint}\n`);
      }
      return { exitCode, stdout: outChunks.join(""), stderr: errChunks.join("") };
    }
  });
}
