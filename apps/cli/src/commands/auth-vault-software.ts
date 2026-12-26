import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import type { HostClient } from "@ramulus/client";
import {
  AgentSoftwareExecutor,
  type AgentSoftwareRequest,
  type AgentSoftwareStatus,
  AgentVersion,
  InstallStrategy,
} from "@ramulus/core";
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
import { flagBool, type ParsedArgs } from "../framework/args.ts";
import { resolveSingleTarget } from "../framework/client.ts";
import { cliList, cliText, isCliZh } from "../i18n.ts";
import { terminalText } from "../terminal-text.ts";

function vaultHelp(): string {
  return cliText(
    `Usage: ramulus [--host <alias|local>] vault <subcommand>

  vault status                   Inspect credential Vault security level and local services
  vault list                     List credential summaries (never prints plaintext secrets)
  vault add --label <name> --provider <p> [--kind <k>] [--base-url <url>] [--region <r>] --secret-stdin  Add a credential securely
  vault verify <id>              Test credential connectivity
  vault remove <id> [--force]    Remove a credential and unbind references`,
    `用法：ramulus [--host <名称|local>] vault <子命令>

  vault status                   查看凭据保险库安全等级与本机发现服务
  vault list                     列出凭据摘要（永不输出明文密钥）
  vault add --label <名> --provider <商> [--kind <类>] [--base-url <址>] [--region <区>] --secret-stdin  安全添加凭据
  vault verify <id>              测试凭据连通性
  vault remove <id> [--force]    删除凭据并解除绑定`,
  );
}

const SOFTWARE_SOURCE_EN: Record<AgentSoftwareStatus["source"], string> = {
  missing: "not installed",
  external: "external CLI",
  managed: "Ramulus managed",
};

const SOFTWARE_SOURCE_ZH: Record<AgentSoftwareStatus["source"], string> = {
  missing: "未安装",
  external: "外部 CLI",
  managed: "Ramulus 受管",
};

const SOFTWARE_PHASE_EN: Record<AgentSoftwareStatus["phase"], string> = {
  idle: "idle",
  checking: "checking",
  resolving: "resolving",
  downloading: "downloading",
  installing: "installing",
  verifying: "verifying",
  activating: "activating",
  queued_until_idle: "queued until idle",
  complete: "complete",
  cancelling: "cancelling",
  cancelled: "cancelled",
  failed: "failed",
};

const SOFTWARE_PHASE_ZH: Record<AgentSoftwareStatus["phase"], string> = {
  idle: "空闲",
  checking: "正在检查",
  resolving: "正在解析",
  downloading: "正在下载",
  installing: "正在安装",
  verifying: "正在验证",
  activating: "正在切换版本",
  queued_until_idle: "等待任务结束",
  complete: "已完成",
  cancelling: "正在取消",
  cancelled: "已取消",
  failed: "失败",
};

function printSoftware(row: AgentSoftwareStatus) {
  const zh = isCliZh();
  const prov = row.provenance?.label ?? (zh ? SOFTWARE_SOURCE_ZH : SOFTWARE_SOURCE_EN)[row.source];
  const upd = row.updateAvailable ? (zh ? " ↑有更新" : " ↑update available") : "";
  const phase = (zh ? SOFTWARE_PHASE_ZH : SOFTWARE_PHASE_EN)[row.phase];
  console.log(
    terminalText(
      zh
        ? `${row.executor.padEnd(16)} · ${prov} · 当前 ${row.installedVersion ?? "—"} · 官方 ${row.latestVersion ?? "—"}${upd} · ${phase}`
        : `${row.executor.padEnd(16)} · ${prov} · installed ${row.installedVersion ?? "—"} · latest ${row.latestVersion ?? "—"}${upd} · ${phase}`,
    ),
  );
  if (row.error) console.error(terminalText(`  ${row.error}`));
}

const cliIo: CliIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
  readStdin: () => readStdinText(),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

function extractSubArgs(
  rawArgv: readonly string[],
  skipPositionals: number,
  options?: { preserveHostAfterSkip?: boolean },
): string[] {
  const out: string[] = [];
  let skipped = 0;
  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i];
    if (arg === undefined) continue;
    const stripHost = !options?.preserveHostAfterSkip || skipped < skipPositionals;
    if (stripHost && arg === "--host") {
      i++;
      continue;
    }
    if (stripHost && arg.startsWith("--host=")) continue;
    if (skipped < skipPositionals && !arg.startsWith("-")) {
      skipped++;
      continue;
    }
    out.push(arg);
  }
  return out;
}

/** Extracts only `--host` specified BEFORE the subcommand so `agents login <exec> --host <ghe>` targets local Host. */
function parsedWithLeadingHostOnly(
  rawArgv: readonly string[],
  skipPositionals: number,
  parsed: ParsedArgs,
): ParsedArgs {
  const leadingHosts: string[] = [];
  let skipped = 0;
  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i];
    if (arg === undefined) continue;
    if (skipped >= skipPositionals) break;
    if (arg === "--host") {
      const next = rawArgv[i + 1];
      if (next !== undefined) leadingHosts.push(next);
      i++;
      continue;
    }
    if (arg.startsWith("--host=")) {
      leadingHosts.push(arg.slice("--host=".length));
      continue;
    }
    if (!arg.startsWith("-")) skipped++;
  }
  const flags = new Map(parsed.flags);
  if (leadingHosts.length > 0) flags.set("host", leadingHosts);
  else flags.delete("host");
  return { positionals: parsed.positionals, flags };
}

async function runAgentSoftwareExtension(action: string, args: string[], client: HostClient): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      yes: { type: "boolean", short: "y" },
      "confirm-external": { type: "boolean" },
      strategy: { type: "string" },
      "when-idle": { type: "boolean" },
    },
  });
  const [inputId, version, ...rest] = positionals;
  if (
    (action !== "install" && (values.strategy !== undefined || values.yes || values["confirm-external"])) ||
    (values["when-idle"] && (!inputId || (action !== "update" && action !== "upgrade")))
  ) {
    console.error(cliText("Check the action, executor and flags.", "请检查操作、执行器和参数。"));
    process.exitCode = 2;
    return;
  }
  const software = client.agentSoftware;
  if (!software) {
    throw new Error(
      cliText(
        "Software management requires the local Host or a device grant with manage_software.",
        "软件管理需要本机 Host 或具备 manage_software 权限的设备授权。",
      ),
    );
  }
  if (action === "check" && inputId === undefined) {
    for (const row of await software.checkAll(AbortSignal.timeout(60_000))) printSoftware(row);
    return;
  }
  if ((action === "update" || action === "upgrade") && inputId === undefined) {
    const res = await software.updateAll(AbortSignal.timeout(60_000));
    console.log(
      cliText(
        `Started updates: ${cliList(res.started) || "none"}; queued until idle: ${cliList(res.queued) || "none"}; skipped: ${cliList(res.skipped) || "none"}`,
        `已开始更新：${cliList(res.started) || "无"}；等待空闲更新：${cliList(res.queued) || "无"}；已跳过：${cliList(res.skipped) || "无"}`,
      ),
    );
    return;
  }

  const parsed = AgentSoftwareExecutor.safeParse(inputId);
  const strategyParsed = values.strategy ? InstallStrategy.safeParse(values.strategy) : null;
  if (strategyParsed && !strategyParsed.success) {
    console.error(cliText(`Invalid install strategy: ${values.strategy}`, `无效的安装策略：${values.strategy}`));
    process.exitCode = 2;
    return;
  }
  let operation: Exclude<AgentSoftwareRequest, { action: "cancel" }> | undefined;
  if (action === "install") {
    const confirmExternal = Boolean(values.yes || values["confirm-external"]);
    if (version === undefined) {
      operation = {
        action: "install",
        ...(strategyParsed?.success ? { strategy: strategyParsed.data } : {}),
        ...(confirmExternal ? { confirmedExternalInstaller: true } : {}),
      };
    } else {
      const target = AgentVersion.safeParse(version);
      if (target.success) {
        operation = {
          action: "install",
          version: target.data,
          ...(strategyParsed?.success ? { strategy: strategyParsed.data } : {}),
          ...(confirmExternal ? { confirmedExternalInstaller: true } : {}),
        };
      }
    }
  } else if (action === "upgrade" || action === "update") {
    const whenIdle = values["when-idle"] ? true : undefined;
    if (version === undefined) {
      operation = { action: "update", ...(whenIdle ? { whenIdle } : {}) };
    } else {
      const target = AgentVersion.safeParse(version);
      if (target.success) operation = { action: "update", version: target.data, ...(whenIdle ? { whenIdle } : {}) };
    }
  } else if (action === "rollback") {
    if (version === undefined) operation = { action: "rollback" };
    else {
      const target = AgentVersion.safeParse(version);
      if (target.success) operation = { action: "rollback", version: target.data };
    }
  } else if (action === "uninstall" && version === undefined) {
    operation = { action: "uninstall" };
  }

  if (!parsed.success || !operation || rest.length) {
    console.error(
      cliText(
        "Invalid software command or version. Usage: ramulus agents <install|update|rollback|uninstall> <id> [version] [--yes|--confirm-external] [--strategy <name>]",
        "软件命令或版本格式不正确。用法：ramulus agents <install|update|rollback|uninstall> <id> [version] [--yes|--confirm-external] [--strategy <name>]",
      ),
    );
    process.exitCode = 2;
    return;
  }
  const id = parsed.data;
  const signal = AbortSignal.timeout(15 * 60_000);
  let row = await software.request(id, operation, signal);
  printSoftware(row);
  const operationId = row.operationId;

  while (!["complete", "failed", "cancelled", "queued_until_idle"].includes(row.phase)) {
    await delay(500, undefined, { signal });
    const next = (await software.list(signal)).find((entry) => entry.executor === id);
    if (!next?.operationId) {
      throw new Error(
        cliText(
          "Host lost track of the software operation; check the installed version.",
          "Host 已丢失操作状态，请查看当前安装版本",
        ),
      );
    }
    if (next.operationId !== operationId) {
      throw new Error(
        cliText(
          "Software operation state changed; check the installed version.",
          "软件操作状态已变化，请查看当前安装版本",
        ),
      );
    }
    if (next.phase !== row.phase) printSoftware(next);
    row = next;
  }
  if (row.phase !== "complete" && row.phase !== "queued_until_idle") process.exitCode = 1;
}

export async function maybeRunAuthVaultOrSoftwareCommand(
  argv: readonly string[],
  parsed: ParsedArgs,
): Promise<boolean> {
  const [cmd, sub, ...restPos] = parsed.positionals;
  const wantsHelp = flagBool(parsed, "help") || flagBool(parsed, "h");
  // These text extensions predate the registry. Let structured callers get the
  // same typed results and flag checks as in-process and pinned-session clients.
  if (
    flagBool(parsed, "json") &&
    sub &&
    !wantsHelp &&
    (cmd === "vault" ||
      ((cmd === "agents" || cmd === "executors") &&
        ["refresh", "check", "install", "upgrade", "update", "rollback", "uninstall"].includes(sub)))
  )
    return false;

  if (cmd === "vault") {
    if (wantsHelp || sub === "help") {
      console.log(vaultHelp());
      return true;
    }
    const target = await resolveSingleTarget(parsed, process.env);
    try {
      await runVaultCommand(extractSubArgs(argv, 1), target.client, cliIo);
    } finally {
      target.close();
    }
    return true;
  }

  if ((cmd === "agents" || cmd === "executors") && sub && !wantsHelp) {
    const subArgs = extractSubArgs(argv, 2);
    if (sub === "accounts") {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        await runAgentsAccountsCommand(subArgs, target.client, cliIo);
      } finally {
        target.close();
      }
      return true;
    }
    if (sub === "login") {
      const loginParsed = parsedWithLeadingHostOnly(argv, 2, parsed);
      const loginArgs = extractSubArgs(argv, 2, { preserveHostAfterSkip: true });
      const target = await resolveSingleTarget(loginParsed, process.env);
      try {
        await runAgentsLoginCommand(loginArgs, target.client, cliIo);
      } finally {
        target.close();
      }
      return true;
    }
    if (sub === "logout") {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        await runAgentsLogoutCommand(subArgs, target.client, cliIo);
      } finally {
        target.close();
      }
      return true;
    }
    if (sub === "switch-account") {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        await runAgentsSwitchAccountCommand(subArgs, target.client, cliIo);
      } finally {
        target.close();
      }
      return true;
    }
    if (sub === "profiles") {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        await runAgentsProfilesCommand(subArgs, target.client, cliIo);
      } finally {
        target.close();
      }
      return true;
    }
    if (sub === "refresh" && restPos.length === 1 && restPos[0]) {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        const id = restPos[0];
        const info = await target.client.refreshExecutor?.(id);
        if (
          !info ||
          info.readiness.probeFailure ||
          info.readiness.catalogFallback ||
          info.readiness.status === "error"
        ) {
          throw new Error(terminalText(cliText(`Failed to refresh executor ${id}`, `刷新执行器 ${id} 失败`)));
        }
        console.log(terminalText(`${cliText("Refreshed executor ", "已刷新执行器 ")}${id}`));
      } finally {
        target.close();
      }
      return true;
    }
    const isExtendedSoftware =
      sub === "update" ||
      sub === "rollback" ||
      sub === "uninstall" ||
      (sub === "check" && restPos.length === 0) ||
      (sub === "upgrade" && restPos.length <= 1) ||
      (sub === "install" && restPos.length >= 1 && restPos.length <= 2);
    if (isExtendedSoftware) {
      const target = await resolveSingleTarget(parsed, process.env);
      try {
        await runAgentSoftwareExtension(sub, subArgs, target.client);
      } finally {
        target.close();
      }
      return true;
    }
  }

  return false;
}
