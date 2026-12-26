import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import {
  AutoResumeSettings,
  agentPreferenceOperation,
  type PreferenceField,
  PreferenceOperation,
  preferenceFields,
  preferenceIndex,
  RAMULUS_URLS,
  SettingsQuery,
  SettingsReply,
} from "@ramulus/core";
import { resolveRamulusDistribution } from "@ramulus/host-service/paths";
import { z } from "zod";
import { flagBool, flagStr, readJsonInput } from "../framework/args.ts";
import { isAgentMode, requireHostMethod, resolveSingleTarget } from "../framework/client.ts";
import { assertReceiptAccepted, CliError } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { registerMaintenance } from "./maintenance.ts";
import { checked, invalid, management, previewFlags, switches, values } from "./manage.ts";
import { commandKeywords, relatedActions, settingLinks } from "./settings-directory.ts";
import { registerSettingsPlan } from "./settings-plan.ts";
import { checkedSettingsQuery } from "./settings-query.ts";

function descriptor({ path: _internal, ...f }: PreferenceField) {
  const operations = relatedActions[f.key] ?? relatedActions[f.item];
  return {
    ...f,
    ...(operations ? { operations } : {}),
    domain: "settings",
    operatorOnly: !!f.operator,
    command: `settings get ${f.key}`,
    type:
      f.unit === "HH:mm"
        ? "time"
        : f.key === "appearance.accent"
          ? "color"
          : f.key === "desktop.quickEntryShortcut"
            ? "accelerator"
            : f.min !== undefined
              ? "number"
              : f.values?.every((v) => typeof v === "boolean")
                ? "boolean"
                : "enum",
    actions: ["get", "set", "reset"],
  };
}
function preferenceGroup({ key }: { key: string }) {
  return key.startsWith("desktop.") ? "desktop" : key.startsWith("browser.") ? "browser" : "preferences";
}
function localPhoto(path: string) {
  const type = (
    {
      ".jpeg": "image/jpeg",
      ".jpg": "image/jpeg",
      ".png": "image/png",
      ".gif": "image/gif",
      ".webp": "image/webp",
      ".avif": "image/avif",
    } as Record<string, string>
  )[extname(path).toLowerCase()];
  try {
    const stat = statSync(path);
    if (!stat.isFile() || !type || stat.size > 12 * 1024 * 1024 || !stat.size) invalid("photo");
    const bytes = readFileSync(path);
    if (bytes.length !== stat.size) invalid("photo");
    return new Blob([bytes], { type });
  } catch {
    return invalid("photo");
  }
}
export function registerSettings(registry: CommandRegistry) {
  registry.register({
    family: "settings",
    subcommand: "about",
    summary: t(
      "Show official links and legal resources without opening a browser",
      "查看官方链接和法律资料，不启动浏览器",
    ),
    handler: async ({ args, env }) => {
      if (args.length) invalid("about");
      const nightly = resolveRamulusDistribution(env) === "nightly";
      const { website, docs, cloud, github, changelog, privacy, terms } = RAMULUS_URLS;
      return {
        data: {
          website,
          docs,
          cloud,
          webApp: nightly ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp,
          source: github,
          changelog,
          privacy,
          terms,
        },
      };
    },
  });
  registerMaintenance(registry);
  registerSettingsPlan(registry);
  const add = management(registry, "settings");
  add(
    "controls",
    t("Find live shortcut and executor settings on the selected Host", "查询目标 Host 的动态快捷键和执行器设置"),
    values("target", "group", "search"),
    async ({ client, value, env }) => {
      const group = checked(z.enum(["agent", "keys"]), value("group"));
      const needle = value("search")?.toLowerCase();
      const filter = (r: unknown) => !needle || JSON.stringify(r).toLowerCase().includes(needle);
      if (group === "agent") {
        const snap = await client.snapshot();
        return {
          data: {
            hostId: snap.host.id,
            items: snap.executors
              .map((e) => ({
                key: `agent:${e.id}`,
                label: e.name,
                protocol: e.protocol,
                ready: e.readiness.status,
                scope: "host",
                commands: [
                  `executors models ${e.id}`,
                  `executors capabilities ${e.id}`,
                  ...(!isAgentMode(env) ? [`executors diagnose ${e.id}`] : []),
                ],
              }))
              .filter(filter),
          },
        };
      }
      if (isAgentMode(env))
        throw new CliError({ code: "human_only", exitCode: 3, message: t("Operator required", "需要操作者权限") });
      const target = value("target") ?? invalid("target");
      const reply = checkedSettingsQuery(
        await requireHostMethod(
          client,
          "settingsQuery",
        )({ target, action: "manage", items: [], operation: { kind: "shortcuts" } }),
      );
      return {
        data: {
          target,
          version: reply.version,
          items: reply.resources
            ?.map((r) => ({
              ...r,
              key: `keys:${r.id}`,
              scope: "device",
              command: "settings manage",
              operation: { kind: "bind", id: r.id, chords: null },
            }))
            .filter(filter),
        },
      };
    },
    { usage: "ramulus settings controls --group agent|keys [--target <id>] [--search <text>]" },
  );
  registry.register({
    family: "settings",
    subcommand: "actions",
    summary: t("Inspect individual Workbench actions and their input schemas", "查看工作台动作和输入结构"),
    flags: values("search"),
    handler: async ({ args, env, parsed }) => {
      if (args.length > 1) invalid("action");
      const search = flagStr(parsed, "search")?.toLowerCase();
      const all = PreferenceOperation.options.map((op) => {
        const kind = op.shape.kind.value;
        const operatorOnly = !agentPreferenceOperation(kind);
        return {
          kind,
          operatorOnly,
          access: operatorOnly ? (isAgentMode(env) ? "human_only" : "operator") : "check_target",
          targetRequired: !isAgentMode(env),
          command: "settings manage",
          schema: z.toJSONSchema(op, { io: "input" }),
        };
      });
      if (args[0]) return { data: all.find((r) => r.kind === args[0]) ?? invalid("action") };
      return { data: all.filter((r) => !search || JSON.stringify(r).toLowerCase().includes(search)) };
    },
  });
  const label = t("Find a preference or management command", "查找偏好或管理命令");
  for (const action of ["list", "describe"]) {
    registry.register({
      family: "settings",
      subcommand: action,
      summary: label,
      flags: action === "list" ? values("domain", "group", "search", "target") : values("target"),
      handler: async ({ parsed, args, env }) => {
        const domain = flagStr(parsed, "domain"),
          group = flagStr(parsed, "group"),
          needle = flagStr(parsed, "search")?.trim().toLowerCase();
        if (domain && !["settings", "agent", "library"].includes(domain)) invalid("domain");
        if ((action === "describe" && args.length !== 1) || (action === "list" && args.length)) invalid("key");
        const keys = preferenceFields.map(descriptor);
        const filter = (row: { domain: string; key: string }) =>
          (!domain || row.domain === domain) &&
          (!group || row.key.startsWith(`${group}.`)) &&
          (!needle || JSON.stringify(row).toLowerCase().includes(needle));
        const commands =
          domain === "settings" ||
          (action === "describe" && preferenceIndex.has(args[0] ?? "")) ||
          (group && !["library", "agent", "executors", "skills", "profile", "suite", "vault"].includes(group))
            ? []
            : (await registry.exportCatalog()).flatMap((c) => {
                const domain = ["library", "skills", "suite", "profile"].includes(c.family)
                  ? "library"
                  : ["agent", "executors", "vault"].includes(c.family)
                    ? "agent"
                    : null;
                return domain
                  ? [
                      {
                        domain,
                        key: c.fullCommand.replaceAll(" ", "."),
                        command: c.fullCommand,
                        summary: c.summary,
                        keywords: commandKeywords(c.family, c.fullCommand),
                        operatorOnly: c.operatorOnly,
                      },
                    ]
                  : [];
              });
        const rows = [...keys, ...settingLinks, ...commands].filter(filter).map((row) => ({
          ...row,
          access: row.operatorOnly ? (isAgentMode(env) ? "human_only" : "operator") : "check_target",
        }));
        if (action === "list") {
          const target = flagStr(parsed, "target");
          if (target) {
            const connection = await resolveSingleTarget(parsed, env);
            try {
              const lookup = keys.filter((f) => filter(f) && !(f.operatorOnly && isAgentMode(env)));
              // Browser and native preferences each have a separate compare token. Keep them out of ordinary batches.
              const snapshots = new Map<string, SettingsReply>();
              for (const scope of ["preferences", "browser", "desktop"]) {
                const fields = lookup.filter((f) => preferenceGroup(f) === scope);
                if (!fields.length) continue;
                const q = checked(SettingsQuery, {
                  action: "get",
                  target,
                  catalog: true,
                  items: fields.map(({ key }) => ({ key })),
                });
                const reply = await requireHostMethod(connection.client, "settingsQuery")(q);
                if (reply.result !== "unsupported") checkedSettingsQuery(reply);
                snapshots.set(scope, reply);
              }
              return {
                data: {
                  target,
                  version: (
                    snapshots.get("preferences") ?? (snapshots.size === 1 ? snapshots.values().next().value : undefined)
                  )?.version,
                  items: rows.map((row) => {
                    if (!preferenceIndex.has(row.key) || row.access === "human_only") return row;
                    const reply = snapshots.get(preferenceGroup(row));
                    const current = reply?.changes?.find((c) => c.key === row.key);
                    return current
                      ? { ...row, access: "read", current, version: reply?.version }
                      : { ...row, access: "unavailable" };
                  }),
                },
              };
            } finally {
              connection.close();
            }
          }
          return {
            data: rows,
            renderText: () =>
              rows.map((r) => `${r.key}  ${r.command}${r.operatorOnly ? " · operator" : ""}`).join("\n"),
          };
        }
        const key = args[0] ?? invalid("key"),
          row = rows.find((r) => r.key === key) ?? invalid("key");
        const target = flagStr(parsed, "target");
        if (!target || !preferenceIndex.has(key)) return { data: row };
        const connection = await resolveSingleTarget(parsed, env);
        try {
          return {
            data: {
              ...row,
              ...checkedSettingsQuery(
                await requireHostMethod(
                  connection.client,
                  "settingsQuery",
                )({ target, action: "get", items: [{ key }] }),
              ),
            },
          };
        } finally {
          connection.close();
        }
      },
    });
  }
  add(
    "manage",
    t(
      "Review client actions, account access, sync, themes and shortcuts",
      "复核客户端操作、账号访问、同步、主题和快捷键",
    ),
    [...values("target", "input"), ...previewFlags, ...switches("allow-sync")],
    async ({ client, parsed, value, args, env, dry, commandId }) => {
      if (args.length) invalid("manage");
      const operation = checked(PreferenceOperation, readJsonInput(parsed));
      const target = value("target") ?? (isAgentMode(env) ? "current" : invalid("target"));
      const q = checked(SettingsQuery, {
        target,
        action: "manage",
        operation,
        items: [],
        version: value("if-version"),
        allowSync: flagBool(parsed, "allow-sync"),
      });
      const preview = checkedSettingsQuery(await requireHostMethod(client, "settingsQuery")(q));
      if (dry || preview.result === "read" || preview.result === "unchanged") return { data: preview };
      if (preview.sync === "confirmation_required" && !q.allowSync && !isAgentMode(env)) invalid("--allow-sync");
      const receipt = assertReceiptAccepted(
        await client.command("settings.apply", { query: { ...q, version: preview.version } }, commandId),
        "settings manage",
      );
      return { receipt, data: checked(SettingsReply, JSON.parse(receipt.result?.settings ?? "null")) };
    },
    {
      mutating: true,
      inputSchema: PreferenceOperation,
      examples: [
        `ramulus settings manage --target <id> --input '{"kind":"themes"}'`,
        `ramulus settings manage --target <id> --input '{"kind":"shortcuts"}'`,
        `ramulus settings manage --target <id> --input '{"kind":"sync"}'`,
        `ramulus settings manage --target <id> --input '{"kind":"sessions"}'`,
      ],
    },
  );
  add(
    "targets",
    t("List connected workbench windows", "查看已连接的工作台窗口"),
    [],
    async ({ client }) => ({ data: await requireHostMethod(client, "settingsTargets")() }),
    { operatorOnly: true },
  );
  for (const action of ["get", "set", "reset", "undo", "photo", "clear"] as const) {
    const read = action === "get",
      wall = action === "photo" || action === "clear";
    const command = wall ? `wallpaper ${action === "photo" ? "set" : "clear"}` : action;
    add(
      command,
      t("Read or change settings in one connected workbench", "读取或修改指定工作台的设置"),
      [
        ...values("target"),
        ...(!read ? [...previewFlags, ...switches("allow-sync")] : []),
        ...(action === "photo" ? values("file", "attachment") : []),
      ],
      async ({ client, args, env, value, parsed, dry, commandId }) => {
        const target = value("target") ?? (isAgentMode(env) ? "current" : invalid("target"));
        if (read && !args.length)
          throw new CliError({
            code: "invalid_argument",
            exitCode: 2,
            message: t("Specify at least one settings key.", "请至少指定一个设置键。"),
            hint: t(
              "Use settings list --target <id> for all available keys.",
              "用 settings list --target <id> 查看所有可用设置键。",
            ),
          });
        if ((wall && args.length) || (action === "undo" && args.length !== 1)) invalid("arguments");
        const file = value("file"),
          attachment = value("attachment");
        if (action === "photo" && !!file === !!attachment) invalid("file | attachment");
        if (file && isAgentMode(env))
          throw new CliError({
            exitCode: 3,
            code: "human_only",
            message: t("Use an attachment from this turn", "请使用本轮附件"),
          });
        if (attachment && !isAgentMode(env)) invalid("file");
        const items =
          action === "undo"
            ? []
            : args.map((a) => {
                const pos = a.indexOf("=");
                if (action === "set") {
                  if (pos <= 0) invalid("key=value");
                  return { key: a.slice(0, pos), value: a.slice(pos + 1) };
                }
                return { key: a };
              });
        const ref = action === "undo" ? args[0] : file ? "local" : attachment;
        const q = checked(SettingsQuery, {
          target,
          action,
          items,
          version: value("if-version"),
          allowSync: flagBool(parsed, "allow-sync"),
          ref,
        });
        const query = requireHostMethod(client, "settingsQuery");
        const scopes = read ? new Set(q.items.map(preferenceGroup)) : undefined;
        if (scopes && scopes.size > 1) {
          // Separate stores cannot share a compare token. Never split a write or return a partial read.
          const groups: Record<string, Pick<SettingsReply, "version" | "sync">> = {};
          const changes = new Map<string, NonNullable<SettingsReply["changes"]>[number]>();
          for (const scope of scopes) {
            const items = q.items.filter((item) => preferenceGroup(item) === scope);
            const reply = checkedSettingsQuery(await query({ ...q, items }));
            for (const row of reply.changes ?? []) {
              if (preferenceGroup(row) === scope) changes.set(row.key, row);
            }
            if (reply.result !== "read" || items.some(({ key }) => !changes.has(key)))
              checkedSettingsQuery({ result: "outcome_unknown" });
            groups[scope] = { version: reply.version, sync: reply.sync };
          }
          return { data: { target, result: "read", groups, changes: q.items.map(({ key }) => changes.get(key)) } };
        }
        const photo = file ? localPhoto(file) : undefined;
        const preview = checkedSettingsQuery(await query(q));
        if (read || dry || preview.result === "unchanged") return { data: { target, ...preview } };
        if (preview.sync === "confirmation_required" && !q.allowSync && !isAgentMode(env)) invalid("--allow-sync");
        if (photo) q.ref = (await requireHostMethod(client, "stagePhoto")(target, photo)).ref;
        const receipt = assertReceiptAccepted(
          await client.command("settings.apply", { query: { ...q, version: preview.version } }, commandId),
          `settings ${command}`,
        );
        const result = checked(SettingsReply, JSON.parse(receipt.result?.settings ?? "null"));
        return { data: { target, ...result }, receipt };
      },
      {
        mutating: !read,
        operatorOnly: action === "clear",
        usage:
          "ramulus settings " +
          command +
          (action === "set"
            ? " <key=value>..."
            : action === "undo"
              ? " <commandId>"
              : action === "photo"
                ? " (--file <image>|--attachment <id>)"
                : wall
                  ? ""
                  : " <key>...") +
          " --target <id>" +
          (read ? "" : " [--dry-run] [--if-version <version>]"),
      },
    );
  }
  add(
    "auto-resume",
    t("Inspect or change Host auto-resume policy", "查看或调整 Host 自动恢复策略"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, value, parsed, dry }) => {
      const before = await requireHostMethod(client, "getAutoResumeSettings")();
      if (!value("input")) return { data: before };
      const input = readJsonInput(parsed);
      if (!input || typeof input !== "object" || Array.isArray(input)) invalid("input");
      const after = checked(AutoResumeSettings.strict(), { ...before, ...input });
      return { data: dry ? { before, after } : await requireHostMethod(client, "updateAutoResumeSettings")(after) };
    },
    { operatorOnly: true, mutating: true },
  );
}
