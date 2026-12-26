import type { SettingsReply } from "@ramulus/core";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_NOT_FOUND, EXIT_USAGE } from "../framework/envelope.ts";
import { cliText as t } from "../i18n.ts";

/** Queries include previews. Only a submitted command can require receipt reconciliation. */
export function checkedSettingsQuery(reply: SettingsReply) {
  const { result } = reply;
  if (result === "applied" || result === "read" || result === "preview" || result === "unchanged") return reply;
  if (result === "outcome_unknown")
    throw new CliError({
      code: "workbench_unavailable",
      exitCode: EXIT_NOT_FOUND,
      retryable: true,
      message: t("The Workbench did not return a read or preview result.", "工作台未返回读取或预览结果。"),
      hint: t(
        "Reconnect the original window and check the values again before applying a change.",
        "请重新连接原窗口，核对当前值后再提交变更。",
      ),
    });
  throw new CliError({
    code: result,
    exitCode:
      result === "command_conflict"
        ? EXIT_CONFLICT
        : result === "human_only"
          ? EXIT_AUTH
          : result === "invalid_setting"
            ? EXIT_USAGE
            : EXIT_NOT_FOUND,
    message: `${t("Workbench request failed", "工作台请求未完成")} · ${result}`,
    ...(reply.followUp
      ? { hint: `${t("Continue in the selected Workbench", "请在目标工作台继续")} · ${reply.followUp}` }
      : {}),
  });
}
