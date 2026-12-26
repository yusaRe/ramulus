import { isDeepStrictEqual } from "node:util";
import {
  AgentAuthOverride,
  BUILTIN_GENERAL_SKILL_SLUGS,
  type CommandOf,
  GraphLaunchMode,
  matchCatalogEffort,
  matchModelOption,
  normalizeBuiltinSkillsPolicy,
  PackageSlug,
  PermissionMode,
  type SessionConfig,
  type SessionIdentity,
} from "@ramulus/core";
import { readJsonInput } from "../framework/args.ts";
import { isAgentMode, requireHostMethod } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_AUTH } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";
import { checked, checkVersion, invalid, management, missing, previewFlags, switches, values } from "./manage.ts";

function toggle(v: string | undefined) {
  if (v === "on" || v === "off") return v === "on";
  return invalid("on | off");
}
function effect(config: SessionConfig) {
  return {
    stored: config.stored,
    identity: config.identity,
    source: "session",
    runtime: config.observedTurn?.model
      ? config.observedTurn.active
        ? "observed_current_turn"
        : "observed_last_turn"
      : "unknown",
    observedTurn: config.observedTurn,
    busy: config.busy,
    adoptedAt: config.adoptedAt,
    pendingRefresh: config.pendingRefresh,
    pendingSwitch: config.pendingSwitch,
    hasNativeSession: config.hasNativeSession,
  };
}

export function registerAgentConfig(registry: CommandRegistry) {
  const add = management(registry, "agent");
  add(
    "config",
    cliText("Read conversation settings and adoption time", "查看会话配置和采用时间"),
    switches("explain"),
    async ({ client, args, env, parsed }) => {
      if (args.length > 1) invalid("agentId");
      const id = args[0] ?? env.RAMULUS_AGENT_ID ?? invalid("agentId");
      const config = await requireHostMethod(client, "agentConfig")(id);
      if (!parsed.flags.has("explain")) return { data: config };
      const comparison = await requireHostMethod(client, "libraryResolution")(config.workspaceId, config.executor, id);
      const entries = comparison.entries.filter((e) => e.reason !== "unassigned" || e.adoptedRevision != null);
      return {
        data: {
          ...config,
          ...effect(config),
          adoption: comparison.adopted,
          library: entries,
          refresh: comparison.pendingRefresh ? "next_turn" : "not_scheduled",
        },
      };
    },
  );
  const flags = [
    ...values(
      "model",
      "effort",
      "fast",
      "permission-mode",
      "suite",
      "profile",
      "graph-launch",
      "builtins",
      "account-input",
    ),
    ...previewFlags,
  ];
  add(
    "configure",
    cliText("Change only the specified conversation options", "仅修改指定的会话配置"),
    flags,
    async ({ client, args, env, parsed, value, dry, commandId }) => {
      const [agentId] = args;
      if (!agentId || args.length !== 1) invalid("agentId");
      const get = requireHostMethod(client, "agentConfig");
      const before = await get(agentId);
      checkVersion(before.version, value("if-version"));
      const s = before.stored;
      if (before.archived) invalid("archived");
      const patch: Partial<CommandOf<"agent.configure">> = {};
      for (const key of ["model", "effort", "suite", "profile"] as const) {
        const raw = value(key);
        if (raw !== undefined)
          patch[key] =
            raw === "default" ? null : key === "suite" || key === "profile" ? checked(PackageSlug, raw) : raw;
      }
      if (value("fast")) patch.fast = value("fast") === "default" ? false : toggle(value("fast"));
      if (value("permission-mode")) patch.permissionMode = checked(PermissionMode, value("permission-mode"));
      if (value("graph-launch"))
        patch.graphLaunchMode =
          value("graph-launch") === "default" ? "direct" : checked(GraphLaunchMode, value("graph-launch"));
      const b = value("builtins");
      if (b) {
        const names = b.split(",");
        if (
          b !== "default" &&
          b !== "all" &&
          b !== "none" &&
          names.some((n) => !BUILTIN_GENERAL_SKILL_SLUGS.some((v) => v === n))
        )
          invalid("builtins");
        patch.builtinSkills =
          b === "default"
            ? null
            : {
                enabled: b !== "none",
                disabled:
                  b === "all" || b === "none" ? [] : BUILTIN_GENERAL_SKILL_SLUGS.filter((n) => !names.includes(n)),
              };
      }
      let identity: SessionIdentity | undefined;
      if (value("account-input")) {
        if (isAgentMode(env))
          throw new CliError({
            exitCode: EXIT_AUTH,
            code: "human_only",
            message: cliText("Operator required", "需要操作者权限"),
          });
        patch.authBindingOverride =
          value("account-input") === "default"
            ? null
            : checked(AgentAuthOverride, readJsonInput(parsed, ["account-input"]));
        identity = await requireHostMethod(client, "agentIdentity")(agentId, { override: patch.authBindingOverride });
        checkVersion(identity.version, before.version);
        if (!dry && ["exhausted", "unavailable"].includes(identity.proposed.status)) invalid("identity");
      }
      if (!Object.keys(patch).length) invalid("configure");
      if (patch.suite && !(await requireHostMethod(client, "getSuite")(patch.suite))) missing("suite");
      if (patch.profile)
        await requireHostMethod(client, "getProfile")(patch.profile, patch.suite === undefined ? s.suite : patch.suite);
      if (patch.model || patch.effort || patch.fast) {
        const catalog = await requireHostMethod(client, "executorModels")(before.executor);
        const models = catalog.executors[before.executor] ?? [];
        const model = patch.model === undefined ? s.model : patch.model;
        const opt = model ? matchModelOption(model, models) : null;
        if (patch.model && models.length && !opt) invalid("model");
        if (patch.model && opt) patch.model = opt.id;
        if (opt && (patch.fast ?? s.fast) && opt.supportsFast === false) invalid("fast");
        const tier = patch.effort === undefined ? s.effort : patch.effort;
        if (opt && tier && opt.efforts.length && !matchCatalogEffort(opt.efforts, tier)) invalid("effort");
      }
      const desired = { ...s, ...patch };
      if (patch.builtinSkills === null) desired.builtinSkills = before.defaultSkills;
      if (patch.suite !== undefined && patch.profile === undefined) desired.profile = null;
      const changed = Object.keys(patch).filter((k) => {
        if (k === "builtinSkills")
          return !isDeepStrictEqual(
            normalizeBuiltinSkillsPolicy(desired.builtinSkills),
            normalizeBuiltinSkillsPolicy(s.builtinSkills),
          );
        return k === "authBindingOverride"
          ? patch.authBindingOverride === null
            ? identity?.current.source === "session"
            : true
          : !isDeepStrictEqual(Reflect.get(s, k) ?? (k === "fast" ? false : null), Reflect.get(desired, k));
      });
      const preview = {
        agentId,
        version: before.version,
        changed,
        before: s,
        requested: patch,
        ...(identity ? { identity } : {}),
        scope: "session",
        busy: before.busy,
      };
      if (!changed.length || dry) return { data: { ...preview, result: changed.length ? "preview" : "unchanged" } };
      const receipt = assertReceiptAccepted(
        await client.command(
          "agent.configure",
          {
            agentId,
            model: s.model,
            effort: s.effort,
            permissionMode: s.permissionMode,
            ...patch,
            expectedConfig: before.version,
          },
          commandId,
        ),
        "agent configure",
      );
      const current = await get(agentId).catch(() => null);
      return {
        receipt,
        data: {
          agentId,
          changed,
          current: current ? effect(current) : null,
          readback: current ? "observed" : "unavailable",
          effects: receipt.result,
          version: current?.version,
        },
      };
    },
    {
      mutating: true,
      usage:
        "ramulus agent configure <agentId> [--model <id|default>] [--effort <level|default>] [--fast on|off|default] [--suite <name|default>] [--profile <name|default>] [--builtins all|none|default|slug,...] [--graph-launch direct|confirm|default] [--permission-mode <mode>] [--dry-run] [--if-version <version>]",
    },
  );
  add(
    "pin",
    cliText("Pin or unpin a conversation", "置顶或取消置顶会话"),
    switches("clear", "dry-run"),
    async ({ client, args, parsed, dry, commandId }) => {
      if (!args[0] || args.length !== 1) invalid("agentId");
      const data = { agentId: args[0], pinned: !parsed.flags.has("clear") };
      return dry
        ? { data }
        : { data, receipt: assertReceiptAccepted(await client.command("agent.pin", data, commandId), "agent pin") };
    },
    { mutating: true },
  );
  add(
    "mark-read",
    cliText("Mark a conversation read", "标记会话已读"),
    [],
    async ({ client, args, commandId }) => {
      if (!args[0] || args.length !== 1) invalid("agentId");
      const data = { agentId: args[0] };
      return {
        data,
        receipt: assertReceiptAccepted(await client.command("agent.markRead", data, commandId), "agent mark-read"),
      };
    },
    { mutating: true },
  );
  add(
    "archive-batch",
    cliText("Archive or restore selected conversations", "批量归档或恢复会话"),
    switches("restore", "dry-run"),
    async ({ client, args, parsed, dry, commandId }) => {
      if (!args.length || args.length > 200 || new Set(args).size !== args.length) invalid("agentIds");
      const data = { agentIds: args, archived: !parsed.flags.has("restore") };
      return dry
        ? { data }
        : {
            data,
            receipt: assertReceiptAccepted(
              await client.command("agent.archiveBatch", data, commandId),
              "agent archive-batch",
            ),
          };
    },
    { mutating: true },
  );
  add(
    "identity",
    cliText(
      "Inspect identity inheritance and pool availability without acquiring a lease",
      "查看身份继承和账号池可用性，不占用租约",
    ),
    [],
    async ({ client, args }) => {
      const id = args.length === 1 ? (args[0] ?? invalid("agentId")) : invalid("agentId");
      return { data: await requireHostMethod(client, "agentIdentity")(id, {}) };
    },
    { operatorOnly: true, usage: "ramulus agent identity <agentId>" },
  );
  add(
    "account",
    cliText("Switch a conversation's pool member", "切换会话账号池成员"),
    [...values("member", "pool"), ...previewFlags],
    async ({ client, args, value, dry, commandId }) => {
      const agentId = args.length === 1 ? (args[0] ?? invalid("agentId")) : invalid("agentId");
      const memberId = value("member") ?? invalid("member");
      const read = requireHostMethod(client, "agentIdentity");
      const before = await read(agentId, { memberId });
      checkVersion(before.version, value("if-version"));
      if (
        before.current.kind !== "account_pool" ||
        !before.current.reference ||
        (value("pool") && value("pool") !== before.current.reference)
      )
        invalid("pool");
      const poolId = before.current.reference;
      const ready = before.proposed.selectedMemberId === memberId && !before.busy && !before.archived;
      const data = {
        agentId,
        memberId,
        poolId,
        ready,
        version: before.version,
        current: before.lease,
        next: before.proposed,
      };
      if (dry) return { data };
      if (!ready)
        throw new CliError({
          code: "account_unavailable",
          exitCode: 5,
          message: cliText(
            "Inspect this conversation and pool member before switching.",
            "切换前请检查会话状态和账号池成员。",
          ),
        });
      const receipt = assertReceiptAccepted(
        await client.command(
          "agent.switchAccount",
          { agentId, memberId, poolId, expectedConfig: before.version },
          commandId,
        ),
        "agent account",
      );
      const observed = await read(agentId, {}).catch(() => null);
      return {
        receipt,
        data: {
          agentId,
          poolId,
          memberId,
          readback: !observed
            ? "unavailable"
            : observed.lease?.poolId === poolId && observed.lease.memberId === memberId
              ? "observed"
              : "changed",
          lease: observed?.lease ?? null,
          version: observed?.version,
        },
      };
    },
    {
      operatorOnly: true,
      mutating: true,
      usage: "ramulus agent account <agentId> --member <id> [--pool <id>] [--dry-run] [--if-version <version>]",
    },
  );
}
