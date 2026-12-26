// Keep the historical binary output for interactive account operations. Also expose their
// contracts to the registry, completions, in-process callers and pinned-session help.
import { AgentSoftwareExecutor, AgentSoftwareRequest } from "@ramulus/core";
import {
  type CliIo,
  readStdinText,
  runAgentsAccountsCommand,
  runAgentsLoginCommand,
  runAgentsLogoutCommand,
  runAgentsProfilesCommand,
  runAgentsSwitchAccountCommand,
  runVaultCommand,
} from "../agents-auth-vault.ts";
import { CliError } from "../framework/envelope.ts";
import type { CommandRegistry, FlagDoc } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { checked, invalid, management, missing, switches, values } from "./manage.ts";

export function registerOperatorExtensions(registry: CommandRegistry) {
  const auth = management(registry, "executors");
  const vault = management(registry, "vault");
  function existing(name: string, summary: string, run: typeof runVaultCommand, flags: FlagDoc[], mutating: boolean) {
    const isVault = run === runVaultCommand;
    const add = isVault ? vault : auth;
    add(
      name,
      summary,
      flags,
      async ({ client, args, parsed }) => {
        if (isVault && args.length !== (name === "verify" || name === "remove" ? 1 : 0)) invalid("id");
        if (isVault && name === "add" && !parsed.flags.has("secret-stdin")) invalid("--secret-stdin");
        const argv = isVault ? [name, ...args] : [...args];
        for (const flag of flags) {
          for (const v of parsed.flags.get(flag.name) ?? []) {
            if (v === true) argv.push(`--${flag.name}`);
            else if (typeof v === "string") argv.push(`--${flag.name}=${v}`);
          }
        }
        const lines: string[] = [],
          errors: string[] = [];
        let status = 0;
        const io: CliIo = {
          log: (l) => lines.push(l),
          error: (l) => errors.push(l),
          setExitCode: (n) => {
            status = n;
          },
          readStdin: () => readStdinText(),
        };
        const data = await run(argv, client, io);
        if (status)
          throw new CliError({
            exitCode: status,
            code: "operator_action_failed",
            message: errors.join("\n") || summary,
          });
        return { data: data ?? lines, renderText: () => lines.join("\n") };
      },
      { mutating, operatorOnly: true },
    );
  }
  existing("accounts", t("List native accounts", "列出原生账号"), runAgentsAccountsCommand, [], false);
  existing(
    "login",
    t("Start native sign-in", "发起原生登录"),
    runAgentsLoginCommand,
    [
      ...values("method", "resume", "profile", "provider", "email", "region", "base-url", "label"),
      ...switches("secret-stdin"),
    ],
    true,
  );
  existing(
    "logout",
    t("Sign out a native account", "退出原生账号"),
    runAgentsLogoutCommand,
    values("provider", "account-id", "profile"),
    true,
  );
  existing(
    "switch-account",
    t("Switch native account", "切换原生账号"),
    runAgentsSwitchAccountCommand,
    values("provider", "workspace-account", "profile"),
    true,
  );
  existing(
    "profiles",
    t("List, create, probe or delete an isolated login profile", "列出、创建、探测或删除隔离登录档案"),
    runAgentsProfilesCommand,
    [
      ...values("mode", "directory"),
      { name: "env", type: "string[]", description: "Launch environment" },
      ...switches("no-clone"),
    ],
    true,
  );
  existing("status", t("Inspect vault status", "查看凭据库状态"), runVaultCommand, [], false);
  existing("list", t("List credential summaries", "列出凭据摘要"), runVaultCommand, [], false);
  existing(
    "add",
    t("Add a credential via stdin", "从标准输入添加凭据"),
    runVaultCommand,
    [...values("label", "provider", "kind", "base-url", "region"), ...switches("secret-stdin")],
    true,
  );
  existing("verify", t("Verify a credential", "验证凭据"), runVaultCommand, [], true);
  existing("remove", t("Remove a credential", "移除凭据"), runVaultCommand, switches("force"), true);
  for (const action of ["update", "rollback", "uninstall"] as const) {
    auth(
      action,
      t("Manage an installed executor", "管理已安装的执行器"),
      action === "update" ? switches("when-idle") : [],
      async ({ client, args, parsed }) => {
        const service = client.agentSoftware ?? missing("agentSoftware");
        if (action === "update" && !args.length) {
          if (parsed.flags.has("when-idle")) invalid("executor");
          return { data: await service.updateAll(AbortSignal.timeout(60_000)) };
        }
        if (args.length > (action === "uninstall" ? 1 : 2)) invalid("executor");
        const id = checked(AgentSoftwareExecutor, args[0]);
        const request = checked(AgentSoftwareRequest, {
          action,
          ...(args[1] ? { version: args[1] } : {}),
          ...(parsed.flags.has("when-idle") ? { whenIdle: true } : {}),
        });
        return { data: await service.request(id, request) };
      },
      { mutating: true, operatorOnly: true },
    );
  }
}
