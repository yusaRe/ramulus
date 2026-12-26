import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  BackupExportRequest,
  BackupRestoreRequest,
  BackupScheduleUpdate,
  ChatImportRequest,
  ComputerSettings,
  RemoteAccessConfigUpdate,
  RuntimeInstallInput,
} from "@ramulus/core";
import { z } from "zod";
import { readJsonInput } from "../framework/args.ts";
import { requireHostMethod } from "../framework/client.ts";
import { CliError, EXIT_ERROR } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { checked, checkVersion, invalid, management, missing, previewFlags, switches, values } from "./manage.ts";

const op = { operatorOnly: true };
const admin = { operatorOnly: true, mutating: true };
function secret() {
  const text = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  return checked(BackupExportRequest, { passphrase: text }).passphrase;
}
export function registerMaintenance(registry: CommandRegistry) {
  const add = management(registry, "settings");
  const push = RemoteAccessConfigUpdate.pick({ pushEnabled: true, pushGatewayUrl: true }).strict();
  add(
    "mobile-push",
    t("Read or configure the Host push gateway", "查看或配置 Host 移动推送网关"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, parsed, dry, value }) => {
      const current = (await requireHostMethod(client, "getRemoteAccess")()).config;
      const before = { enabled: current.pushEnabled, gatewayConfigured: !!current.pushGatewayUrl };
      if (!value("input")) return { data: before };
      if (value("input") !== "-") invalid("--input -");
      const patch = checked(push, readJsonInput(parsed));
      if (dry) return { data: { before, fields: Object.keys(patch) } };
      const saved = (await requireHostMethod(client, "updateRemoteAccess")(patch)).config;
      return { data: { enabled: saved.pushEnabled, gatewayConfigured: !!saved.pushGatewayUrl } };
    },
    { ...admin, inputSchema: push },
  );
  add(
    "doctor",
    t("Review system checks and runtime status", "查看系统检查与运行时状态"),
    [],
    async ({ client }) => ({ data: await client.getSystemDoctor() }),
    op,
  );
  add(
    "runtime install",
    t("Install a managed runtime using a selected mirror", "选择镜像并安装托管运行时"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, dry, parsed }) => {
      const input = checked(RuntimeInstallInput.strict(), readJsonInput(parsed));
      if (dry) return { data: input };
      const result = await client.installManagedRuntime(input);
      if (!result.ok) {
        const { id, status, source } = result.runtime;
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "runtime_install_failed",
          message: t("The managed runtime installation failed.", "托管运行时安装失败。"),
          detail: { runtimeId: id, status, source, mirror: input.mirror ?? "official" },
          hint: t("Check the current runtime and mirror before retrying.", "请核对当前运行时与下载镜像后重试。"),
          nextAction: { command: "ramulus settings doctor --json" },
        });
      }
      return { data: result };
    },
    {
      ...admin,
      inputSchema: RuntimeInstallInput,
      usage: "ramulus settings runtime install --input <json|file|-> [--dry-run]",
      examples: [`ramulus settings runtime install --input '{"runtimeId":"rg","mirror":"official"}' --dry-run`],
    },
  );
  add(
    "computer",
    t("Inspect or update one Computer settings group", "查看或修改一组电脑控制设置"),
    [...values("input", "group"), ...previewFlags],
    async ({ client, value, parsed, dry }) => {
      const computer = client.computer ?? missing("computer");
      const current = await computer.getSettings();
      const version = createHash("sha256").update(JSON.stringify(current)).digest("hex");
      const group = value("group");
      const section = group ? checked(ComputerSettings.unwrap().keyof(), group) : undefined;
      if (!value("input")) return { data: { version, settings: section ? current[section] : current } };
      if (!section) invalid("group");
      const patch = checked(z.record(z.string(), z.unknown()), readJsonInput(parsed));
      if (!Object.keys(patch).length || Object.keys(patch).some((k) => !Object.hasOwn(current[section], k)))
        invalid("input");
      const settings = checked(ComputerSettings, { ...current, [section]: { ...current[section], ...patch } });
      if (dry) return { data: { version, before: current[section], after: settings[section] } };
      checkVersion(version, value("if-version") ?? invalid("if-version"));
      const saved = await computer.updateSettings(settings);
      return { data: { group, settings: saved[section] } };
    },
    admin,
  );
  add(
    "import-chats",
    t("Import a conversation export into a workspace", "将导出的对话导入工作区"),
    [...values("source", "file", "workspace"), ...switches("dry-run")],
    async ({ client, value, dry }) => {
      const input = checked(ChatImportRequest, {
        source: value("source"),
        workspaceId: value("workspace") ?? invalid("workspace"),
        jsonText: readFileSync(value("file") ?? invalid("file"), "utf8"),
      });
      return {
        data: dry
          ? { ...(await requireHostMethod(client, "previewChats")(input)), bytes: Buffer.byteLength(input.jsonText) }
          : await requireHostMethod(client, "importChats")(input),
      };
    },
    {
      ...admin,
      usage: "ramulus settings import-chats --workspace <id> --source <chatgpt|claude> --file <path> [--dry-run]",
      examples: ["ramulus settings import-chats --workspace <id> --source claude --file conversations.json --dry-run"],
    },
  );
  add(
    "backup export",
    t("Export an encrypted backup with a passphrase from stdin", "从标准输入读取口令并导出加密备份"),
    [...values("out"), ...switches("dry-run", "secret-stdin")],
    async ({ client, value, parsed, dry }) => {
      const path = value("out") ?? invalid("out");
      if (dry) return { data: { path } };
      if (!parsed.flags.has("secret-stdin")) invalid("secret-stdin");
      const result = await requireHostMethod(client, "exportBackup")({ passphrase: secret() });
      const bytes = Buffer.from(result.archiveBase64, "base64");
      if (!bytes.length || bytes.length !== result.bytes) invalid("archive");
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      return { data: { path, bytes: result.bytes, meta: result.meta } };
    },
    admin,
  );
  add(
    "backup restore",
    t("Restore an encrypted backup using a passphrase from stdin", "从标准输入读取口令并恢复加密备份"),
    [...values("file", "mode", "if-version"), ...switches("dry-run", "secret-stdin")],
    async ({ client, value, dry, parsed }) => {
      const path = value("file") ?? invalid("file"),
        mode = checked(z.enum(["merge", "overwrite_settings"]), value("mode") ?? "merge");
      const bytes = readFileSync(path);
      if (dry && !parsed.flags.has("secret-stdin"))
        return { data: { bytes: bytes.length, mode, verified: false, followUp: "--secret-stdin --dry-run" } };
      if (!parsed.flags.has("secret-stdin")) invalid("secret-stdin");
      const input = checked(BackupRestoreRequest, {
        passphrase: secret(),
        archiveBase64: bytes.toString("base64"),
        mergeMode: mode,
      });
      const version = value("if-version");
      if (dry) {
        const review = await requireHostMethod(client, "previewBackup")(input);
        checkVersion(review.version, version);
        return { data: { ...review, bytes: bytes.length } };
      }
      return {
        data: version
          ? await requireHostMethod(client, "restoreReviewed")(input, version)
          : await requireHostMethod(client, "restoreBackup")(input),
      };
    },
    admin,
  );
  add(
    "backup schedule",
    t("Inspect a backup schedule or apply JSON on stdin", "查看备份计划或从标准输入更新"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, value, dry, parsed }) => {
      if (!value("input")) return { data: await requireHostMethod(client, "getBackupSchedule")() };
      if (value("input") !== "-") invalid("--input -");
      const update = checked(BackupScheduleUpdate.strict(), readJsonInput(parsed));
      return {
        data: dry ? { fields: Object.keys(update) } : await requireHostMethod(client, "updateBackupSchedule")(update),
      };
    },
    admin,
  );
  add(
    "backup run",
    t("Run the configured backup schedule", "运行已配置的备份计划"),
    [],
    async ({ client }) => {
      const result = await requireHostMethod(client, "runBackupSchedule")();
      if (!result.ok)
        throw new CliError({
          code: "backup_failed",
          exitCode: 1,
          message: t(
            "Backup failed. Inspect the backup schedule for the last status.",
            "备份失败，请检查备份计划中的最近状态。",
          ),
          detail: { target: result.target, ranAt: result.ranAt },
        });
      return { data: result };
    },
    admin,
  );
}
