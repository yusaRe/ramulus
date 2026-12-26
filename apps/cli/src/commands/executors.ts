// Executor readiness, software management, and custom ACP registry CLI commands.
import {
  AcpRegistryChannel,
  AgentSoftwareExecutor,
  type AgentSoftwareRequest,
  type AgentSoftwareStatus,
  AgentVersion,
  CustomAcpAgentId,
  type CustomAcpAgentUpdateInput,
  InstallStrategy,
} from "@ramulus/core";
import { flagBool, flagList, flagStr, type ParsedArgs } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { listing } from "../framework/output.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";
import { checked, invalid } from "./manage.ts";
import { registerOperatorExtensions } from "./operator-extensions.ts";

const READINESS: Record<string, string> = {
  ready: "ready",
  "needs-login": "needs-login",
  "not-installed": "not-installed",
  unsupported: "unsupported",
  error: "error",
};

import { registerExecutorConfig } from "./executor-config.ts";
export function registerExecutorCommands(registry: CommandRegistry): void {
  registerExecutorConfig(registry);
  registerOperatorExtensions(registry);
  // ── executors (and legacy `agents` alias) ──
  const listExecutorsHandler: Parameters<CommandRegistry["register"]>[0]["handler"] = async ({ parsed, env }) => {
    const target = await resolveSingleTarget(parsed, env);
    try {
      const snap = await target.client.snapshot();
      return {
        ...listing(
          snap.executors,
          parsed,
          env,
          target.label,
          (e) => ({ id: e.id, status: e.readiness.status, title: e.name, version: e.readiness.version }),
          { priority: (e) => (e.readiness.status === "ready" ? 1 : 2) },
        ),
        renderText: (data) =>
          (data as typeof snap.executors)
            .map((e) =>
              terminalText(
                `${e.name.padEnd(16)} ${(READINESS[e.readiness.status] ?? e.readiness.status).padEnd(14)} ${(e.readiness.version ?? "—").padEnd(12)} inject=${e.capabilities.skillInjectionMode ?? "env-only"}`,
              ),
            )
            .join("\n"),
      };
    } finally {
      target.close();
    }
  };
  registry.register({
    family: "executors",
    subcommand: "",
    summary: "List detected Executors, versions, and Skill injection modes",
    view: "list",
    handler: listExecutorsHandler,
  });
  registry.register({
    family: "executors",
    subcommand: "list",
    summary: "List detected Executors",
    view: "list",
    handler: listExecutorsHandler,
  });
  registry.register({
    family: "executors",
    subcommand: "refresh",
    summary: "Re-probe installed Executors on Host",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      if (args.length > 1) invalid("executor");
      const target = await resolveSingleTarget(parsed, env);
      try {
        const id = args[0];
        if (id) {
          const info = await target.client.refreshExecutor?.(id);
          if (
            !info ||
            info.readiness.probeFailure ||
            info.readiness.catalogFallback ||
            info.readiness.status === "error"
          )
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "executor_refresh_failed",
              message: t("Executor refresh failed.", "执行器刷新失败。"),
            });
          return { data: { refreshed: true, executor: id, status: info.readiness.status } };
        }
        await target.client.refreshExecutors();
        return { data: { refreshed: true }, renderText: () => "Executors refreshed." };
      } finally {
        target.close();
      }
    },
  });
  for (const swAction of ["software", "check", "install", "upgrade", "cancel"] as const) {
    registry.register({
      family: "executors",
      subcommand: swAction,
      mutating: swAction !== "software",
      flags:
        swAction === "install"
          ? [
              { name: "strategy", type: "string", description: t("Installation strategy", "安装策略") },
              {
                name: "yes",
                aliases: ["confirm-external"],
                type: "boolean",
                description: t("Confirm external software management", "确认使用外部安装程序"),
              },
            ]
          : swAction === "upgrade"
            ? [{ name: "when-idle", type: "boolean", description: t("Wait for idle", "空闲时更新") }]
            : [],
      summary: `Managed Agent software action: ${swAction} (local operator only)`,
      operatorOnly: true,
      handler: async ({ parsed, args, env }) => {
        const target = await resolveSingleTarget(parsed, env);
        try {
          const sw = target.client.agentSoftware;
          if (!sw)
            throw new CliError({
              exitCode: EXIT_AUTH,
              code: "operator_required",
              message: "Software management requires local operator mode.",
            });
          if (args.length > (swAction === "software" ? 0 : swAction === "install" || swAction === "upgrade" ? 2 : 1))
            invalid("executor");
          if (swAction === "check" && !args.length) return { data: await sw.checkAll(AbortSignal.timeout(60_000)) };
          if (swAction === "upgrade" && !args.length) {
            if (parsed.flags.has("when-idle")) invalid("executor");
            return { data: await sw.updateAll(AbortSignal.timeout(60_000)) };
          }
          if (swAction === "software") {
            const list = await sw.list();
            return {
              data: list,
              renderText: () =>
                list
                  .map(
                    (r: AgentSoftwareStatus) =>
                      `${r.executor} · ${r.source} · ${r.installedVersion ?? "—"} · ${r.phase}`,
                  )
                  .join("\n"),
            };
          }
          const execId = AgentSoftwareExecutor.safeParse(args[0]);
          if (!execId.success)
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_executor",
              message: "Provide a valid managed executor id",
            });
          if (swAction === "cancel") {
            const cur = (await sw.list()).find((e) => e.executor === execId.data);
            if (!cur)
              throw new CliError({ exitCode: EXIT_NOT_FOUND, code: "not_found", message: "Executor not found" });
            const out = cur.operationId
              ? await sw.request(execId.data, { action: "cancel", operationId: cur.operationId })
              : cur;
            return { data: out };
          }
          let req: Exclude<AgentSoftwareRequest, { action: "cancel" }>;
          if (swAction === "check") req = { action: "check" };
          else {
            const ver = args[1] === undefined ? undefined : checked(AgentVersion, args[1]);
            if (swAction === "install") {
              const rawStrategy = flagStr(parsed, "strategy");
              const strategy = parsed.flags.has("strategy") ? checked(InstallStrategy, rawStrategy) : undefined;
              const confirmExternal = flagBool(parsed, "yes") || flagBool(parsed, "confirm-external");
              req = {
                action: "install",
                ...(ver ? { version: ver } : {}),
                ...(strategy ? { strategy } : {}),
                ...(confirmExternal ? { confirmedExternalInstaller: true } : {}),
              };
            } else {
              req = {
                action: "update",
                ...(flagBool(parsed, "when-idle") ? { whenIdle: true } : {}),
                ...(ver ? { version: ver } : {}),
              };
            }
          }
          const out = await sw.request(execId.data, req);
          return { data: out };
        } finally {
          target.close();
        }
      },
    });
  }

  // ── custom ACP agents & official ACP Registry ──
  const parseEnvFlags = (pairs: string[]): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const pair of pairs) {
      const idx = pair.indexOf("=");
      if (idx <= 0) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_env",
          message: t("Expected --env KEY=VALUE.", "请使用 --env KEY=VALUE。"),
        });
      }
      out[pair.slice(0, idx).trim()] = pair.slice(idx + 1);
    }
    return out;
  };
  const parseArgList = (raw: string | undefined, repeated: string[]): string[] => {
    if (repeated.length > 0) return repeated;
    if (!raw?.trim()) return [];
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        invalid("--args");
      }
      if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
        throw new CliError({
          exitCode: EXIT_USAGE,
          code: "invalid_args",
          message: "--args JSON must be a string array",
        });
      }
      return parsed;
    }
    return trimmed.split(/\s+/).filter(Boolean);
  };

  registry.register({
    family: "executors",
    subcommand: "custom-list",
    summary: "List user-registered Custom ACP Agents",
    operatorOnly: true,
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const list = await api.list();
        return {
          data: list,
          renderText: () =>
            list.length === 0
              ? "No custom ACP agents registered."
              : list
                  .map((a) =>
                    terminalText(
                      `${a.id.padEnd(20)} ${a.name.padEnd(22)} ${a.distribution.kind.padEnd(8)} ${a.command} ${a.args.join(" ")}`.trim(),
                    ),
                  )
                  .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
  const NON_VALUE_STRING_FLAGS = new Set(["login-args", "api-key-env", "auth-topology", "docs-url"]);

  /**
   * Resolves custom-agent string flags that support both `--flag=value` and space-separated `--flag value`
   * even when the flag name is not listed in the shared parser's `VALUE_FLAGS`.
   */
  const resolveCustomStringFlags = (
    parsed: ParsedArgs,
    args: string[],
    opts: { allowPositionalCommand?: boolean } = {},
  ): { idArg: string | undefined; commandArg: string | undefined; extras: Map<string, string> } => {
    const missingOrder: string[] = [];
    const extras = new Map<string, string>();
    for (const [key, vals] of parsed.flags.entries()) {
      if (!NON_VALUE_STRING_FLAGS.has(key)) continue;
      const last = vals.at(-1);
      if (typeof last === "string") {
        extras.set(key, last);
      } else if (last === true) {
        missingOrder.push(key);
      }
    }
    let idx = 0;
    const idFromFlag = flagStr(parsed, "id");
    const idArg = idFromFlag ?? args[idx++];
    const cmdFromFlag = flagStr(parsed, "command");
    let commandArg = cmdFromFlag;
    if (!commandArg && opts.allowPositionalCommand && args.length - idx > missingOrder.length) {
      commandArg = args[idx++]?.trim();
    }
    for (const key of missingOrder) {
      const val = args[idx++];
      if (val !== undefined) extras.set(key, val);
    }
    return { idArg, commandArg, extras };
  };

  const parseAuthTopology = (raw: string | undefined): "single-account" | "multi-provider" | undefined => {
    if (raw === undefined) return undefined;
    if (raw === "single-account" || raw === "multi-provider") return raw;
    throw new CliError({
      exitCode: EXIT_USAGE,
      code: "invalid_auth_topology",
      message: `--auth-topology must be "single-account" or "multi-provider" (got "${raw}")`,
    });
  };

  registry.register({
    family: "executors",
    subcommand: "custom-add",
    summary: "Register a Custom ACP Agent",
    mutating: true,
    operatorOnly: true,
    flags: [
      { name: "id", type: "string", description: "Custom executor ID (2–48 lowercase letters/digits/hyphens)" },
      { name: "name", type: "string", description: "Display name" },
      { name: "command", type: "string", required: true, description: "Executable name or absolute path" },
      { name: "args", type: "string", description: "Space-separated or JSON array of CLI arguments" },
      { name: "arg", type: "string", description: "Single CLI argument (repeatable)" },
      { name: "env", type: "string", description: "Environment variable KEY=VALUE (repeatable)" },
      { name: "icon", type: "string", description: "Logo slug, icon name, or HTTPS icon URL" },
      { name: "tagline", type: "string", description: "Short one-line description" },
      { name: "login-args", type: "string", description: "Space-separated or JSON array of terminal login arguments" },
      { name: "api-key-env", type: "string", description: "Environment variable name holding an API key" },
      { name: "auth-topology", type: "string", description: "Account model: single-account | multi-provider" },
      { name: "homepage", type: "string", description: "Homepage URL" },
      { name: "docs-url", type: "string", description: "Documentation URL" },
      { name: "isolate-home", type: "boolean", description: "Allow separate HOME and XDG profiles for this command" },
      { name: "no-model-catalog", type: "boolean", description: "Disable automatic ACP model catalog probing" },
      { name: "tag", type: "string[]", description: "Tag label (repeatable)" },
    ],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const resolved = resolveCustomStringFlags(parsed, args, { allowPositionalCommand: true });
        const idParsed = CustomAcpAgentId.safeParse(resolved.idArg);
        if (!idParsed.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_id",
            message: idParsed.error.issues[0]?.message ?? "Provide a valid custom agent ID",
          });
        }
        const command = resolved.commandArg?.trim();
        if (!command)
          throw new CliError({ exitCode: EXIT_USAGE, code: "missing_command", message: "--command is required" });
        const name = flagStr(parsed, "name") ?? idParsed.data;
        const tagline = flagStr(parsed, "tagline");
        const icon = flagStr(parsed, "icon");
        const homepage = flagStr(parsed, "homepage")?.trim();
        const docsUrl = resolved.extras.get("docs-url")?.trim();
        const loginArgsRaw = resolved.extras.get("login-args");
        const loginArgs = loginArgsRaw !== undefined ? parseArgList(loginArgsRaw, []) : undefined;
        const apiKeyEnvVar = resolved.extras.get("api-key-env")?.trim();
        const authTopology = parseAuthTopology(resolved.extras.get("auth-topology")?.trim());
        const noModelCatalog = flagBool(parsed, "no-model-catalog");
        const tags = flagList(parsed, "tag")
          .flatMap((t) => t.split(","))
          .map((t) => t.trim())
          .filter(Boolean);
        const cmdArgs = parseArgList(flagStr(parsed, "args"), flagList(parsed, "arg"));
        const envMap = parseEnvFlags(flagList(parsed, "env"));
        const agent = await api.create({
          id: idParsed.data,
          name,
          command,
          args: cmdArgs,
          env: envMap,
          ...(tagline ? { tagline } : {}),
          ...(icon ? { icon } : {}),
          ...(homepage ? { homepage } : {}),
          ...(docsUrl ? { docsUrl } : {}),
          ...(loginArgs && loginArgs.length > 0 ? { loginArgs } : {}),
          ...(apiKeyEnvVar ? { apiKeyEnvVar } : {}),
          ...(authTopology ? { authTopology } : {}),
          ...(noModelCatalog ? { modelCatalog: false } : {}),
          ...(flagBool(parsed, "isolate-home") ? { isolateHome: true } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        });
        return { data: agent, renderText: () => `Registered custom ACP agent "${agent.name}" (${agent.id}).` };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "custom-update",
    summary: "Update configuration of a registered Custom ACP Agent",
    mutating: true,
    operatorOnly: true,
    flags: [
      { name: "id", type: "string", description: "Custom executor ID" },
      { name: "name", type: "string", description: "Display name" },
      { name: "command", type: "string", description: "Executable name or absolute path" },
      { name: "args", type: "string", description: "Space-separated or JSON array of CLI arguments" },
      { name: "arg", type: "string", description: "Single CLI argument (repeatable)" },
      { name: "env", type: "string", description: "Environment variable KEY=VALUE (repeatable)" },
      { name: "icon", type: "string", description: "Logo slug, icon name, or HTTPS icon URL (empty to clear)" },
      { name: "tagline", type: "string", description: "Short one-line description" },
      { name: "login-args", type: "string", description: "Terminal login arguments (empty to clear)" },
      { name: "api-key-env", type: "string", description: "API key env var name (empty to clear)" },
      { name: "auth-topology", type: "string", description: "Account model: single-account | multi-provider" },
      { name: "homepage", type: "string", description: "Homepage URL (empty to clear)" },
      { name: "docs-url", type: "string", description: "Documentation URL (empty to clear)" },
      { name: "isolate-home", type: "boolean", description: "Allow separate HOME and XDG profiles for this command" },
      { name: "no-model-catalog", type: "boolean", description: "Disable automatic ACP model catalog probing" },
      { name: "model-catalog", type: "boolean", description: "Enable automatic ACP model catalog probing" },
      { name: "tag", type: "string[]", description: "Tag label (repeatable)" },
      { name: "enabled", type: "string", description: "Enable or disable the custom agent (true | false)" },
    ],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const resolved = resolveCustomStringFlags(parsed, args);
        const idParsed = CustomAcpAgentId.safeParse(resolved.idArg);
        if (!idParsed.success) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "invalid_id",
            message: idParsed.error.issues[0]?.message ?? "Provide a valid custom agent ID",
          });
        }
        const patch: CustomAcpAgentUpdateInput = {};
        const name = flagStr(parsed, "name");
        if (name !== undefined) patch.name = name;
        const command = flagStr(parsed, "command");
        if (command !== undefined) patch.command = command;
        const tagline = flagStr(parsed, "tagline");
        if (tagline !== undefined) patch.tagline = tagline;
        if (parsed.flags.has("args") || parsed.flags.has("arg")) {
          patch.args = parseArgList(flagStr(parsed, "args"), flagList(parsed, "arg"));
        }
        if (parsed.flags.has("env")) {
          patch.env = parseEnvFlags(flagList(parsed, "env"));
        }
        if (parsed.flags.has("icon")) {
          const icon = flagStr(parsed, "icon")?.trim() ?? "";
          patch.icon = icon || null;
        }
        if (parsed.flags.has("homepage")) {
          const homepage = flagStr(parsed, "homepage")?.trim() ?? "";
          patch.homepage = homepage || null;
        }
        if (parsed.flags.has("docs-url")) {
          const docsUrl = resolved.extras.get("docs-url")?.trim() ?? "";
          patch.docsUrl = docsUrl || null;
        }
        if (parsed.flags.has("login-args")) {
          const loginArgsRaw = resolved.extras.get("login-args") ?? "";
          const list = parseArgList(loginArgsRaw, []);
          patch.loginArgs = list.length > 0 ? list : null;
        }
        if (parsed.flags.has("api-key-env")) {
          const apiKeyEnvVar = resolved.extras.get("api-key-env")?.trim() ?? "";
          patch.apiKeyEnvVar = apiKeyEnvVar || null;
        }
        if (parsed.flags.has("auth-topology")) {
          const topo = parseAuthTopology(resolved.extras.get("auth-topology")?.trim());
          if (!topo) {
            throw new CliError({
              exitCode: EXIT_USAGE,
              code: "invalid_auth_topology",
              message: '--auth-topology must be "single-account" or "multi-provider"',
            });
          }
          patch.authTopology = topo;
        }
        if (parsed.flags.has("isolate-home")) patch.isolateHome = flagBool(parsed, "isolate-home");
        if (flagBool(parsed, "no-model-catalog")) {
          patch.modelCatalog = false;
        } else if (parsed.flags.has("model-catalog")) {
          patch.modelCatalog = flagBool(parsed, "model-catalog");
        }
        if (parsed.flags.has("tag")) {
          patch.tags = flagList(parsed, "tag")
            .flatMap((t) => t.split(","))
            .map((t) => t.trim())
            .filter(Boolean);
        }
        if (parsed.flags.has("enabled")) {
          patch.enabled = flagBool(parsed, "enabled");
        }
        if (Object.keys(patch).length === 0) {
          throw new CliError({
            exitCode: EXIT_USAGE,
            code: "no_updates",
            message: "Specify at least one field to update (e.g. --name, --command, --args, --docs-url).",
          });
        }
        const agent = await api.update(idParsed.data, patch);
        return { data: agent, renderText: () => `Updated custom ACP agent "${agent.name}" (${agent.id}).` };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "custom-enable",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Enable a registered Custom ACP Agent",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const idParsed = CustomAcpAgentId.safeParse(args[0] ?? flagStr(parsed, "id"));
        if (!idParsed.success)
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_id", message: "Provide a valid custom agent ID" });
        const agent = await api.update(idParsed.data, { enabled: true });
        return { data: agent, renderText: () => `Enabled custom ACP agent "${agent.name}" (${agent.id}).` };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "custom-disable",
    flags: [{ name: "id", type: "string", description: "Resource ID" }],
    summary: "Disable a registered Custom ACP Agent without deleting it",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const idParsed = CustomAcpAgentId.safeParse(args[0] ?? flagStr(parsed, "id"));
        if (!idParsed.success)
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_id", message: "Provide a valid custom agent ID" });
        const agent = await api.update(idParsed.data, { enabled: false });
        return { data: agent, renderText: () => `Disabled custom ACP agent "${agent.name}" (${agent.id}).` };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "custom-remove",
    summary: "Remove a Custom ACP Agent",
    mutating: true,
    operatorOnly: true,
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent management requires local operator or manage_software.",
          });
        const idParsed = CustomAcpAgentId.safeParse(args[0]);
        if (!idParsed.success)
          throw new CliError({ exitCode: EXIT_USAGE, code: "invalid_id", message: "Provide a valid custom agent ID" });
        await api.remove(idParsed.data);
        return {
          data: { removed: true, id: idParsed.data },
          renderText: () => `Removed custom ACP agent "${idParsed.data}".`,
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "custom-test",
    summary: "Test an ACP initialize handshake against a command without saving",
    operatorOnly: true,
    flags: [
      { name: "command", type: "string", required: true, description: "Executable name or absolute path" },
      { name: "args", type: "string", description: "Space-separated or JSON array of CLI arguments" },
      { name: "arg", type: "string", description: "Single CLI argument (repeatable)" },
      { name: "env", type: "string", description: "Environment variable KEY=VALUE (repeatable)" },
    ],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.customAgents;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "Custom Agent testing requires local operator or manage_software.",
          });
        const command = flagStr(parsed, "command") ?? args[0]?.trim();
        if (!command)
          throw new CliError({ exitCode: EXIT_USAGE, code: "missing_command", message: "--command is required" });
        const cmdArgs = parseArgList(flagStr(parsed, "args"), flagList(parsed, "arg"));
        const envMap = parseEnvFlags(flagList(parsed, "env"));
        const result = await api.test({ command, args: cmdArgs, env: envMap });
        if (!result.ok) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "acp_handshake_failed",
            message: t(
              "ACP handshake failed. Check the command and its arguments.",
              "ACP 握手失败，请检查命令及参数。",
            ),
            detail: { durationMs: result.durationMs },
          });
        }
        return {
          data: { ...result, stderrTail: null, error: null },
          renderText: () =>
            terminalText(
              `${t("ACP handshake succeeded", "ACP 握手成功")} (${result.agentName ?? command} ${result.version ?? ""} · v${result.protocolVersion ?? 1} · ${result.durationMs}ms)`,
            ),
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "registry",
    summary: "Browse or search the official ACP Registry catalog",
    operatorOnly: true,
    flags: [
      { name: "query", type: "string", description: "Search query" },
      { name: "refresh", type: "boolean", description: "Force refresh from live official ACP Registry" },
    ],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.acpRegistry;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "ACP Registry requires local operator or manage_software.",
          });
        const query = args.join(" ").trim() || flagStr(parsed, "query") || "";
        const refresh = flagBool(parsed, "refresh");
        const catalog = await api.catalog({ ...(query ? { query } : {}), refresh });
        return {
          data: catalog,
          renderText: () =>
            catalog.agents
              .map((a) => {
                const status = a.builtinExecutorId
                  ? `built-in:${a.builtinExecutorId}`
                  : a.installedCustomId
                    ? `installed:${a.installedCustomId}`
                    : (a.supportedChannels ?? []).join("/") || "unsupported";
                const verification =
                  a.binaryDigestAvailable === false && !a.builtinExecutorId ? " · binary: SHA-256 unavailable" : "";
                return terminalText(
                  `${a.id.padEnd(22)} ${a.version.padEnd(10)} ${status.padEnd(22)} ${a.name}${verification}`,
                );
              })
              .join("\n"),
        };
      } finally {
        target.close();
      }
    },
  });
  registry.register({
    family: "executors",
    subcommand: "registry-install",
    summary: "Install an agent from the official ACP Registry",
    mutating: true,
    operatorOnly: true,
    flags: [
      { name: "channel", type: "string", description: "Distribution channel: binary | npx | uvx" },
      { name: "id", type: "string", description: "Custom executor ID override" },
      { name: "name", type: "string", description: "Display name override" },
      { name: "env", type: "string", description: "Environment variable KEY=VALUE (repeatable)" },
      { name: "overwrite", type: "boolean", description: "Overwrite existing custom agent with same ID" },
    ],
    handler: async ({ parsed, args, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        const api = target.client.acpRegistry;
        if (!api)
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "operator_required",
            message: "ACP Registry install requires local operator or manage_software.",
          });
        const registryId = args[0]?.trim();
        if (!registryId)
          throw new CliError({ exitCode: EXIT_USAGE, code: "missing_id", message: "Provide an ACP Registry agent ID" });
        const rawChannel = flagStr(parsed, "channel");
        const channel = rawChannel ? AcpRegistryChannel.parse(rawChannel) : undefined;
        const rawCustomId = flagStr(parsed, "id");
        const customId = rawCustomId ? CustomAcpAgentId.parse(rawCustomId) : undefined;
        const name = flagStr(parsed, "name");
        const overwrite = flagBool(parsed, "overwrite");
        const envMap = parseEnvFlags(flagList(parsed, "env"));
        const res = await api.install({
          registryId,
          ...(channel ? { channel } : {}),
          ...(customId ? { customId } : {}),
          ...(name ? { name } : {}),
          ...(Object.keys(envMap).length > 0 ? { env: envMap } : {}),
          ...(overwrite ? { overwrite: true } : {}),
        });
        return {
          data: res,
          renderText: () =>
            `${res.updated ? "Updated" : "Installed"} "${res.agent.name}" (${res.agent.id}) via ${res.agent.distribution.kind}.`,
        };
      } finally {
        target.close();
      }
    },
  });
}
