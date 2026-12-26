import { createHash } from "node:crypto";
import type { HostClient } from "@ramulus/client/host-client";
import type { z } from "zod";
import { flagBool, flagStr, type ParsedArgs, readJsonInput } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_CONFLICT, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import type { CommandDef, CommandOutcome, CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { selectWorkspace } from "../framework/workspace-selector.ts";
import { cliText } from "../i18n.ts";

export function requireOperator(env: NodeJS.ProcessEnv) {
  if (isAgentMode(env))
    throw new CliError({
      exitCode: 3,
      code: "human_only",
      message: cliText("This action requires an operator.", "此操作需要用户本人完成。", env),
    });
}
export function invalid(field: string): never {
  throw new CliError({
    exitCode: EXIT_USAGE,
    code: "invalid_argument",
    message: cliText("Check the value and scope for ", "请检查以下参数的值和范围 ") + field,
  });
}
export function missing(resource: string): never {
  throw new CliError({
    exitCode: EXIT_NOT_FOUND,
    code: "not_found",
    message: `${cliText("Unavailable on this Host", "当前 Host 不可用")} · ${resource}`,
  });
}
export function reviewedVersion(input: object) {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
export function checkVersion(actual: string | number, expected?: string) {
  if (expected !== undefined && expected !== String(actual))
    throw new CliError({
      exitCode: EXIT_CONFLICT,
      code: "command_conflict",
      message: cliText("Configuration changed. Read it again.", "配置已变更，请重新读取。"),
    });
}
export function checked<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) invalid(result.error.issues.map((i) => i.path.join(".")).join(", ") || "input");
  return result.data;
}
type Handler = (args: {
  client: HostClient;
  args: string[];
  env: NodeJS.ProcessEnv;
  parsed: ParsedArgs;
  value: (k: string) => string | undefined;
  readWorkspace: (selector: string) => Promise<string>;
  dry: boolean;
  commandId: string | undefined;
}) => Promise<CommandOutcome>;
export function management(registry: CommandRegistry, family: string) {
  return (
    subcommand: string,
    summary: string,
    flags: FlagDoc[],
    handler: Handler,
    options: Partial<Pick<CommandDef, "operatorOnly" | "mutating" | "usage" | "inputSchema" | "examples">> & {
      stdinOnly?: boolean;
    } = {},
  ) => {
    const { stdinOnly, ...definition } = options;
    registry.register({
      family,
      subcommand,
      summary,
      flags,
      ...definition,
      handler: async ({ parsed, args, env }) => {
        if (options.operatorOnly) requireOperator(env);
        for (const f of flags) {
          const values = parsed.flags.get(f.name);
          if (
            values &&
            f.type !== "string[]" &&
            (values.length !== 1 || (f.type !== "boolean" && (typeof values[0] !== "string" || !values[0].trim())))
          )
            invalid(`--${f.name}`);
        }
        // Reject malformed inline input before opening a Host or reading its operator token.
        // Files and stdin are consumed exactly once by the command.
        const input = flagStr(parsed, "input");
        if (stdinOnly && input !== "-") invalid("--input -");
        const start = input?.trimStart()[0];
        if (options.inputSchema && (start === "{" || start === "[")) readJsonInput(parsed);
        const target = await resolveSingleTarget(parsed, env);
        try {
          return await handler({
            client: target.client,
            args,
            env,
            parsed,
            value: (k) => flagStr(parsed, k),
            readWorkspace: (selector) => selectWorkspace(selector, target, env),
            dry: flagBool(parsed, "dry-run"),
            commandId: flagStr(parsed, "command-id"),
          });
        } finally {
          target.close();
        }
      },
    });
  };
}
export function values(...names: string[]): FlagDoc[] {
  return names.map((name) => ({ name, type: "string", description: name.replaceAll("-", " ") }));
}
export function switches(...names: string[]): FlagDoc[] {
  return names.map((name) => ({ name, type: "boolean", description: name.replaceAll("-", " ") }));
}
export const previewFlags = [...switches("dry-run"), ...values("if-version")];
