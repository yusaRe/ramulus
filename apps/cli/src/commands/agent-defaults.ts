import {
  AgentAutoResumeOverride,
  applyPermissionPreset,
  Command,
  clearPermissionMemory,
  forgetExecutorSelections,
  forgetWorkspacePermission,
  LaunchOptions,
  LaunchSurface,
  PackageSlug,
  PermissionPrefs,
  PermissionPresetId,
  pendingFollowUps,
  rawExecutorKey,
} from "@ramulus/core";
import { z } from "zod";
import { flagBool, readJsonInput } from "../framework/args.ts";
import { requireHostMethod } from "../framework/client.ts";
import { assertReceiptAccepted } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { checked, checkVersion, invalid, management, missing, previewFlags, switches, values } from "./manage.ts";

const record = z.record(z.string(), z.unknown());
const memoryShape = z.looseObject({
  defaultExecutor: z.string().nullable().optional(),
  memoryMode: z.enum(["workspace", "global", "off"]).optional(),
  rememberFromConversations: z.boolean().optional(),
  executorDefaults: record.optional(),
  orchByWorkspace: record.optional(),
  byWorkspace: record.optional(),
  byExecutor: record.optional(),
  byModel: record.optional(),
});
const admin = { operatorOnly: true, mutating: true };
export function registerAgentDefaults(registry: CommandRegistry) {
  const add = management(registry, "agent");
  add(
    "queue list",
    t("Read pending follow-ups and their current revisions", "查看待发队列和当前修订"),
    switches("include-text"),
    async ({ client, args, env, parsed }) => {
      if (args.length > 1) invalid("agentId");
      const agentId = args[0] ?? env.RAMULUS_AGENT_ID ?? invalid("agentId");
      const items = pendingFollowUps((await client.conversation(agentId)).items);
      return {
        data: {
          agentId,
          items: items.map((i) => ({
            itemId: i.id,
            position: i.position,
            action: i.action ?? "message",
            revision: i.revision,
            held: i.afterTurnId === null,
            mentions: i.mentions.length,
            attachments: i.attachments?.length ?? 0,
            ...(flagBool(parsed, "include-text") ? { text: i.text } : {}),
          })),
        },
      };
    },
  );
  add(
    "carry",
    t("Review or update pending carried context", "复核或更改待移交上下文"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, parsed, dry, commandId }) => {
      const body = checked(record, readJsonInput(parsed));
      const cmd = checked(Command, {
        ...body,
        type: "agent.carriedContext.update",
        commandId: commandId ?? "preview-carry",
      });
      if (
        cmd.type !== "agent.carriedContext.update" ||
        (cmd.preset === undefined && cmd.skipContext === undefined && cmd.markdown === undefined)
      )
        invalid("carry");
      const { type, commandId: _id, ...data } = cmd;
      if (dry) return { data: { agentId: data.agentId, itemId: data.itemId, fields: Object.keys(data) } };
      const receipt = assertReceiptAccepted(await client.command(type, data, commandId), "agent carry");
      return { receipt, data: receipt.result };
    },
    { mutating: true },
  );
  for (const action of ["pause", "move", "withdraw", "continue", "steer", "edit"] as const) {
    add(
      `queue ${action}`,
      t("Review or update a queued message", "检查或更新队列消息"),
      [...values("input"), ...switches("dry-run")],
      async ({ client, parsed, dry, commandId }) => {
        const type = `agent.followUp.${action}`;
        const input = checked(record, readJsonInput(parsed));
        const cmd = checked(Command, { ...input, type, commandId: commandId ?? "preview-queue" });
        if (!cmd.type.startsWith("agent.followUp.")) invalid("queue");
        const { type: kind, commandId: _command, ...data } = cmd;
        if (dry) return { data: { action, fields: Object.keys(data) } };
        const receipt = assertReceiptAccepted(await client.command(kind, data, commandId), `agent queue ${action}`);
        return { data: receipt.result, receipt };
      },
      { mutating: true },
    );
  }
  add(
    "resolve",
    t("Explain model and permission defaults for an executor", "解释目标执行器的模型和权限默认值"),
    values("executor", "workspace", "surface", "from-agent", "profile", "suite", "permission-mode"),
    async ({ client, value, env, readWorkspace }) => {
      const ws = await readWorkspace(value("workspace") ?? env.RAMULUS_WORKSPACE_ID ?? invalid("workspace"));
      const exec = value("executor") ?? "";
      const surface = checked(LaunchSurface, value("surface") ?? "workbench");
      const options = checked(LaunchOptions, {
        fromAgent: value("from-agent"),
        profile: value("profile"),
        suite: value("suite"),
        permissionMode: value("permission-mode"),
      });
      return { data: await requireHostMethod(client, "resolveLaunch")(ws, exec, surface, options) };
    },
    {
      usage: `ramulus agent resolve --workspace <id> [--executor <id>] [--surface ${LaunchSurface.options.join("|")}] [--from-agent <id>] [--suite <name>] [--profile <name>] [--permission-mode <mode>]`,
    },
  );
  add(
    "workspace-defaults",
    t("Read or set launch roles for a workspace", "查询或设置工作区默认编排角色"),
    [...values("workspace", "suite", "profile"), ...switches("clear"), ...previewFlags],
    async ({ client, parsed, env, value, dry, commandId }) => {
      const workspaceId = value("workspace") ?? env.RAMULUS_WORKSPACE_ID ?? invalid("workspace");
      const current = await requireHostMethod(client, "resolveLaunch")(workspaceId, "", "workbench");
      const before = current.orchestration;
      const baseRevision = current.defaultsRevision;
      const clear = flagBool(parsed, "clear");
      if (!clear && !value("suite") && !value("profile")) return { data: { workspaceId, baseRevision, before } };
      if (clear && (value("suite") || value("profile"))) invalid("clear");
      const suite = clear ? null : (value("suite") ?? before?.suite ?? null);
      const profile = clear ? null : (value("profile") ?? (value("suite") ? null : (before?.profile ?? null)));
      if (suite) await requireHostMethod(client, "getSuite")(suite);
      if (profile) await requireHostMethod(client, "getProfile")(profile, suite);
      checkVersion(baseRevision, value("if-version"));
      const data = { workspaceId, baseRevision, suite, profile };
      if (dry) return { data: { before, after: data } };
      if (!value("if-version")) invalid("if-version");
      const receipt = assertReceiptAccepted(
        await client.command("agent.workspaceDefaults", data, commandId),
        "agent workspace-defaults",
      );
      return { receipt, data: { ...data, revision: receipt.result?.revision } };
    },
    { mutating: true },
  );
  add(
    "defaults",
    t("Read, set, clear or forget launch preferences", "查询、修改或清除启动偏好"),
    [
      ...values("scope", "executor", "workspace", "model", "effort", "fast", "suite", "profile", "memory", "learn"),
      ...previewFlags,
    ],
    async ({ client, args, parsed, value, dry }) => {
      const action = checked(z.enum(["get", "set", "clear", "forget"]), args[0] ?? "get");
      if (args.length > 1) invalid("defaults");
      const doc = await requireHostMethod(client, "getPreferences")();
      const revision = doc?.revision ?? 0;
      checkVersion(revision, value("if-version"));
      const before = checked(memoryShape, doc?.data.composer ?? {});
      if (action === "get") return { data: { revision, settings: before } };
      const scope = checked(z.enum(["host", "executor", "workspace", "memory"]), value("scope"));
      const workspace = value("workspace"),
        exec = value("executor"),
        now = Date.now();
      const next = structuredClone(before);
      const pick = (key: string) => checked(z.enum(["on", "off"]), value(key)) === "on";
      if ((scope !== "workspace" && workspace) || (scope !== "executor" && scope !== "host" && exec)) invalid("scope");
      const fields =
        scope === "host"
          ? ["executor"]
          : scope === "executor"
            ? ["executor", "model", "effort", "fast"]
            : scope === "workspace"
              ? ["workspace", "suite", "profile"]
              : ["memory", "learn"];
      for (const name of ["executor", "workspace", "model", "effort", "fast", "suite", "profile", "memory", "learn"])
        if (parsed.flags.has(name) && !fields.includes(name)) invalid(name);
      if (action === "forget") {
        if (scope === "workspace" && workspace) {
          if (next.byWorkspace) delete next.byWorkspace[workspace];
        } else if (scope === "executor" && exec) {
          const byWorkspace = checked(
            z.record(
              z.string(),
              z.looseObject({ executor: z.string().nullable(), byExecutor: record.optional(), updatedAt: z.number() }),
            ),
            next.byWorkspace ?? {},
          );
          Object.assign(
            next,
            forgetExecutorSelections(
              {
                lastExecutor: typeof next.lastExecutor === "string" ? next.lastExecutor : null,
                byExecutor: next.byExecutor ?? {},
                byModel: next.byModel ?? {},
                byWorkspace,
              },
              rawExecutorKey(exec) ?? invalid("executor"),
            ),
          );
        } else if (scope === "memory") {
          next.lastExecutor = null;
          next.byWorkspace = {};
          next.byExecutor = {};
          next.byModel = {};
        } else invalid("scope");
      } else if (scope === "memory") {
        if (action !== "set" || !(value("memory") || value("learn"))) invalid("memory");
        if (value("memory")) next.memoryMode = checked(z.enum(["workspace", "global", "off"]), value("memory"));
        if (value("learn")) next.rememberFromConversations = pick("learn");
      } else if (scope === "workspace") {
        if (!workspace || !(await client.snapshot()).workspaces.some((w) => w.id === workspace)) missing("workspace");
        next.orchByWorkspace ??= {};
        const list = next.orchByWorkspace;
        if (action === "clear") delete list[workspace];
        else {
          const old = checked(
            z.object({ profile: PackageSlug.nullable().optional(), suite: PackageSlug.nullable().optional() }),
            list[workspace] ?? {},
          );
          if (!value("suite") && !value("profile")) invalid("suite | profile");
          const suite = value("suite") ?? old.suite ?? null,
            profile = value("profile") ?? (value("suite") ? null : (old.profile ?? null));
          if (suite) await requireHostMethod(client, "getSuite")(suite);
          if (profile) await requireHostMethod(client, "getProfile")(profile, suite);
          list[workspace] = { suite, profile, updatedAt: now };
        }
      } else if (scope === "host" && action === "clear") next.defaultExecutor = null;
      else {
        if (!exec || !(await client.snapshot()).executors.some((e) => e.id === exec)) missing("executor");
        if (scope === "host") next.defaultExecutor = exec;
        else {
          next.executorDefaults ??= {};
          const list = next.executorDefaults;
          if (action === "clear") delete list[exec];
          else {
            const model = value("model") ?? invalid("model");
            const catalog = (await requireHostMethod(client, "executorModels")(exec)).executors[exec];
            const option = catalog?.find((m) => m.id === model);
            if (!option) missing("model");
            const effort = value("effort") ?? null,
              fast = value("fast") ? pick("fast") : false;
            if (
              (fast && option.supportsFast === false) ||
              (effort && option.efforts.length && !option.efforts.includes(effort))
            )
              invalid("effort | fast");
            list[exec] = { model, effort, fast, updatedAt: now };
          }
        }
      }
      if (dry) return { data: { revision, before, after: next, scope } };
      if (!value("if-version")) invalid("if-version");
      const after = await requireHostMethod(
        client,
        "patchPreferences",
      )({ version: 1, baseRevision: revision, updatedAt: now, data: { composer: next } });
      return { data: { revision: after.revision, settings: after.data.composer } };
    },
    admin,
  );
  add(
    "permissions",
    t("Inspect or conditionally edit Host permissions", "查看或按版本更改 Host 权限"),
    [...values("input", "preset", "forget-workspace"), ...previewFlags, ...switches("clear-memory")],
    async ({ client, parsed, value, dry }) => {
      const before = await requireHostMethod(client, "getPermissionSettings")();
      checkVersion(before.revision, value("if-version"));
      const keys = ["input", "preset", "forget-workspace", "clear-memory"].filter((k) => parsed.flags.has(k));
      if (!keys.length) return { data: before };
      if (keys.length !== 1) invalid("permissions");
      const preset = value("preset") ? checked(PermissionPresetId, value("preset")) : undefined;
      const prefs = preset
        ? applyPermissionPreset(before.prefs, preset)
        : flagBool(parsed, "clear-memory")
          ? clearPermissionMemory(before.prefs)
          : value("forget-workspace")
            ? forgetWorkspacePermission(before.prefs, value("forget-workspace") ?? invalid("forget-workspace"))
            : checked(PermissionPrefs, { ...before.prefs, ...checked(record, readJsonInput(parsed)) });
      if (dry) return { data: { before, prefs, preset, affectsCompanion: !!preset } };
      if (!value("if-version")) invalid("if-version");
      return {
        data: await requireHostMethod(
          client,
          "updatePermissionSettings",
        )({ revision: before.revision, prefs, ...(preset ? { preset } : {}) }),
      };
    },
    admin,
  );
  add(
    "auto-resume",
    t("Set a conversation recovery override", "设置会话自动恢复选项"),
    [...values("mode"), ...switches("dry-run")],
    async ({ client, args, value, dry, commandId }) => {
      const data = { agentId: args[0] ?? invalid("agentId"), mode: checked(AgentAutoResumeOverride, value("mode")) };
      return dry
        ? { data }
        : {
            data,
            receipt: assertReceiptAccepted(
              await client.command("agent.setAutoResume", data, commandId),
              "agent auto-resume",
            ),
          };
    },
    admin,
  );
}
