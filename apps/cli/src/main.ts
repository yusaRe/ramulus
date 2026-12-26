#!/usr/bin/env node
// Ramulus CLI entrypoint. Every Host operation runs through @ramulus/client.
import { runCli } from "./cli.ts";
import { flagBool, parseArgv } from "./framework/args.ts";
import { CliError } from "./framework/envelope.ts";
import { cliText } from "./i18n.ts";
import { terminalText } from "./terminal-text.ts";

const argv = process.argv.slice(2);
try {
  const parsed = parseArgv(argv);
  const [family, subcommand] = parsed.positionals;
  const wantsHelp = flagBool(parsed, "help") || flagBool(parsed, "h");
  const mayUseExtension =
    family === "vault" || ((family === "agents" || family === "executors") && subcommand && !wantsHelp);
  const handled =
    mayUseExtension &&
    !process.env.RAMULUS_AGENT_TOKEN &&
    (await (await import("./commands/auth-vault-software.ts")).maybeRunAuthVaultOrSoftwareCommand(argv, parsed));
  if (!handled) {
    const result = await runCli(argv, process.env, {
      writeOut: (s) => process.stdout.write(s),
      writeErr: (s) => process.stderr.write(s),
    });
    if (result.exitCode !== 0) process.exitCode = result.exitCode;
  }
} catch (err: unknown) {
  if (err instanceof CliError) {
    console.error(`Error [${err.code}]: ${err.message}`);
    if (err.hint) console.error(`Hint: ${err.hint}`);
    process.exitCode = err.exitCode;
  } else {
    const { formatClientErrorMessage, HostEventDecodeError, HostProtocolDecodeError, HostRequestError } = await import(
      "@ramulus/client/errors"
    );
    const rawMsg = formatClientErrorMessage(err);
    const message = terminalText(
      rawMsg.replace(/ramulus-invite:[A-Za-z0-9_-]+/g, cliText("[invitation redacted]", "〔邀请已隐藏〕")),
    );
    if (err instanceof HostRequestError) {
      console.error(cliText(`Host rejected request: ${message}`, `Host 拒绝了请求：${message}`));
    } else if (err instanceof HostProtocolDecodeError || err instanceof HostEventDecodeError) {
      console.error(cliText(`Host protocol decode failed: ${message}`, `Host 协议解码失败：${message}`));
      console.error(
        cliText(
          "Hint: Ensure Host and CLI versions match, or run 'ramulus host doctor' to inspect local Host health.",
          "Hint: 请确认 Host 与 CLI 版本一致，或运行 'ramulus host doctor' 检查运行状态。",
        ),
      );
    } else if (err instanceof TypeError && /fetch failed/.test(message)) {
      console.error(
        cliText(
          "Unable to reach the selected Host. Check connectivity or run 'ramulus host list'.",
          "无法连接所选 Host。请检查连接或使用 ramulus host list。",
        ),
      );
    } else {
      console.error(message);
    }
    process.exitCode = 1;
  }
}
