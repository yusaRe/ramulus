import { isDeepStrictEqual } from "node:util";
import {
  changeLibraryTarget,
  LibraryBatchChange,
  type LibraryEntry,
  LibraryExecutor,
  LibraryInstructionSet,
  LibraryResource,
  LibrarySettings,
} from "@ramulus/core";
import { z } from "zod";
import { flagBool, readJsonInput, readPayloadText } from "../framework/args.ts";
import { isAgentMode, requireHostMethod } from "../framework/client.ts";
import { assertReceiptAccepted, CliError } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { registerLibraryOperations } from "./library-operations.ts";
import {
  checked,
  checkVersion,
  invalid,
  management,
  missing,
  previewFlags,
  reviewedVersion,
  switches,
  values,
} from "./manage.ts";

const one = (args: string[]) => (args.length === 1 && args[0] ? args[0] : invalid("entryId"));
const revision = (s: string | undefined) => checked(z.coerce.number().int().positive(), s);
const entryInput = z.strictObject({ entryId: z.string().min(1), revision: z.number().int().positive() });
const batch = z.array(entryInput).min(1).max(200);
const changes = z
  .array(z.strictObject({ executor: LibraryExecutor, enabled: z.boolean(), inherit: z.boolean().optional() }))
  .min(1)
  .max(256);
function view(e: LibraryEntry) {
  return {
    entryId: e.id,
    revision: e.revision,
    kind: e.resource.kind,
    name: e.resource.name,
    group: e.group,
    note: e.note,
    disabled: !!e.disabled,
    offHere: !!e.offHere,
    localOnly: !!e.localOnly,
    ...(e.serverRedacted ? { serverRedacted: true } : {}),
    targets: e.targets,
    origin: e.origin?.kind,
  };
}
function delta(before: LibraryResource, after: LibraryResource) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => !isDeepStrictEqual(Reflect.get(before, key), Reflect.get(after, key)),
  );
}
function references(resource: LibraryResource) {
  const refs = new Set<string>();
  function fromProfile(profile: Extract<LibraryResource, { kind: "profile" }>) {
    for (const name of profile.optionalLibrarySkills ?? []) refs.add(`skill:${name}`);
    for (const name of profile.optionalLibraryMcp ?? []) refs.add(`mcp:${name}`);
  }
  if (resource.kind === "profile") fromProfile(resource);
  if (resource.kind === "suite") {
    for (const p of resource.profiles) fromProfile(p);
    for (const s of resource.requiresSkills ?? []) refs.add(`skill:${s}`);
    const names = new Set(resource.requiresProfiles ?? []);
    names.add(resource.orchestration.entryProfile);
    for (const rule of resource.orchestration.delegationRules) {
      names.add(rule.fromProfile);
      for (const role of rule.toProfiles) names.add(role);
    }
    for (const role of names) if (!resource.profiles.some((p) => p.name === role)) refs.add(`profile:${role}`);
  }
  return refs;
}
const metadata = z.strictObject({
  note: z.string().trim().min(1).max(200).nullable().optional(),
  group: z.string().trim().min(1).max(128).nullable().optional(),
  offHere: z.boolean().optional(),
  localOnly: z.boolean().optional(),
});
const op = { operatorOnly: true };
const write = { mutating: true };
const admin = { ...op, ...write };
export function registerLibraryManagement(registry: CommandRegistry) {
  registerLibraryOperations(registry);
  const add = management(registry, "library");
  add("show", t("Inspect one resource by ID", "查看指定资源"), [], async ({ client, args, env }) => {
    const id = one(args);
    const e = (await client.snapshot()).library.find((e) => e.id === id) ?? missing("entry");
    return { data: env.RAMULUS_AGENT_TOKEN && ["mcp", "hook"].includes(e.resource.kind) ? view(e) : e };
  });
  add(
    "consumers",
    t("Inspect recorded session revisions, Companion bindings and plans", "核对会话采用修订、伙伴绑定和计划"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryConsumers")(one(args)) }),
    { ...op, usage: "ramulus library consumers <entryId>" },
  );
  add(
    "references",
    t("Find declared dependencies and references in the visible Library", "查找可见资源库中声明的依赖和引用"),
    [],
    async ({ client, args }) => {
      const id = one(args);
      const snapshot = await client.snapshot();
      const entry = snapshot.library.find((e) => e.id === id) ?? missing("entry");
      const byName = new Map(snapshot.library.map((e) => [`${e.resource.kind}:${e.resource.name}`, e]));
      const key = `${entry.resource.kind}:${entry.resource.name}`;
      const dependencies = Array.from(references(entry.resource), (ref) => {
        const found = byName.get(ref);
        return { ref, entryId: found?.id ?? null, revision: found?.revision ?? null };
      });
      const referencedBy = snapshot.library
        .filter((e) => references(e.resource).has(key))
        .map((e) => ({ entryId: e.id, kind: e.resource.kind, name: e.resource.name, revision: e.revision }));
      return { data: { entryId: id, revision: entry.revision, dependencies, referencedBy, targets: entry.targets } };
    },
  );
  add(
    "metadata",
    t("Review or update Library notes, groups or local flags", "预览或修改资源备注、分组和本机选项"),
    [...values("input", "if-revision"), ...switches("dry-run")],
    async ({ client, args, env, parsed, value, dry, commandId }) => {
      const id = one(args);
      const patch = checked(metadata, readJsonInput(parsed));
      if (!Object.keys(patch).length) invalid("metadata");
      const e = (await client.snapshot()).library.find((entry) => entry.id === id) ?? missing("entry");
      if (
        isAgentMode(env) &&
        (patch.offHere !== undefined || patch.localOnly !== undefined || e.resource.kind === "hook")
      )
        throw new CliError({ code: "human_only", exitCode: 3, message: t("Operator required.", "需要操作者权限。") });
      checkVersion(e.revision, value("if-revision"));
      const current = view(e);
      const fields = Object.entries(patch)
        .filter(([k, v]) => (Reflect.get(current, k) ?? null) !== v)
        .map(([key]) => key);
      const data = { ...current, fields, patch, result: fields.length ? "preview" : "unchanged" };
      if (dry || !fields.length) return { data };
      if (!value("if-revision")) invalid("if-revision");
      const receipt = assertReceiptAccepted(
        await client.command(
          "library.update",
          { entryId: id, revision: e.revision, resource: e.resource, ...patch },
          commandId,
        ),
        "library metadata",
      );
      return { data: { entryId: id, previousRevision: e.revision, fields, result: "committed" }, receipt };
    },
    { mutating: true, inputSchema: metadata },
  );
  add(
    "revisions",
    t("List resource versions", "查看历史版本"),
    [],
    async ({ client, args }) => ({
      data: (await requireHostMethod(client, "libraryRevisions")(one(args))).map(({ revision, resource }) => ({
        revision,
        kind: resource.kind,
        name: resource.name,
      })),
    }),
    op,
  );
  for (const action of ["update", "diff", "restore"] as const) {
    add(
      action,
      t("Review or commit a versioned resource change", "检查或提交资源版本变更"),
      [...values("revision", "if-revision", "input"), ...switches("dry-run")],
      async ({ client, args, parsed, value, dry, commandId }) => {
        const id = one(args),
          e = (await client.snapshot()).library.find((e) => e.id === id) ?? missing("entry");
        checkVersion(e.revision, value("if-revision"));
        let resource: LibraryResource;
        if (action === "update") {
          if (value("revision")) invalid("revision");
          const patch = checked(z.record(z.string(), z.unknown()), readJsonInput(parsed));
          const schema = LibraryResource.options.find((o) => o.shape.kind.value === e.resource.kind) ?? invalid("kind");
          if (
            Object.keys(patch).some((k) => !Object.hasOwn(schema.shape, k)) ||
            (patch.kind !== undefined && patch.kind !== e.resource.kind)
          )
            invalid("resource");
          resource = checked(LibraryResource, { ...e.resource, ...patch });
        } else {
          if (value("input")) invalid("input");
          const rev = revision(value("revision"));
          resource =
            (await requireHostMethod(client, "libraryRevisions")(id)).find((r) => r.revision === rev)?.resource ??
            missing("revision");
        }
        const fields = delta(e.resource, resource);
        const data = {
          ...view(e),
          fields,
          sourceRevision: value("revision"),
          result: !fields.length ? "unchanged" : "preview",
        };
        if (action === "diff") return { data: { ...data, before: e.resource, after: resource } };
        if (dry || !fields.length) return { data };
        if (!value("if-revision")) invalid("if-revision");
        const receipt = assertReceiptAccepted(
          await client.command("library.update", { entryId: id, revision: e.revision, resource }, commandId),
          `library ${action}`,
        );
        return { data: { entryId: id, previousRevision: e.revision, fields, result: "committed" }, receipt };
      },
      { operatorOnly: action !== "update", mutating: action !== "diff" },
    );
  }
  add(
    "assign",
    t("Assign a resource to several executors", "将一项资源分配到多个执行器"),
    [...values("workspace", "if-revision", "input"), ...switches("global", "dry-run")],
    async ({ client, args, value, parsed, dry, commandId }) => {
      const id = one(args),
        workspaceId = value("workspace") ?? null;
      if (!!workspaceId === flagBool(parsed, "global")) invalid("workspace | global");
      const items = checked(changes, readJsonInput(parsed));
      if (new Set(items.map((i) => i.executor)).size !== items.length) invalid("duplicate executor");
      const e = (await client.snapshot()).library.find((e) => e.id === id) ?? missing("entry");
      if (e.resource.kind === "hook" || e.resource.kind === "suite") invalid("kind");
      checkVersion(e.revision, value("if-revision"));
      const targets = items.reduce(
        (current, item) =>
          changeLibraryTarget(current, { executor: item.executor, workspaceId }, item.enabled, item.inherit),
        e.targets,
      );
      const data = { entryId: id, revision: e.revision, workspaceId, changes: items, targets };
      if (dry) return { data };
      if (!value("if-revision")) invalid("if-revision");
      return {
        data,
        receipt: assertReceiptAccepted(
          await client.command(
            "library.assign",
            { entryId: id, workspaceId, changes: items, revision: e.revision },
            commandId,
          ),
          "library assign",
        ),
      };
    },
    { ...write, inputSchema: changes },
  );
  for (const action of ["target-batch", "edit-batch", "remove-batch"] as const) {
    const schema =
      action === "target-batch"
        ? z
            .strictObject({
              entries: batch,
              workspaceId: z.string().min(1).nullable(),
              executor: LibraryExecutor,
              enabled: z.boolean(),
              inherit: z.boolean().optional(),
            })
            .transform((data) => ({ ...data, mode: "target" as const }))
        : action === "edit-batch"
          ? z
              .strictObject({ entries: batch, change: LibraryBatchChange })
              .transform((data) => ({ ...data, mode: "edit" as const }))
          : z.strictObject({ entries: batch }).transform((data) => ({ ...data, mode: "remove" as const }));
    add(
      action,
      t("Apply a reviewed batch of up to 200 entries", "提交最多 200 个已核对的条目"),
      [...values("input"), ...switches("dry-run")],
      async ({ client, parsed, dry, commandId }) => {
        const parsedBatch = schema.safeParse(readJsonInput(parsed));
        if (!parsedBatch.success) invalid("input");
        const data = parsedBatch.data,
          entries = data.entries;
        if (new Set(entries.map((e) => e.entryId)).size !== entries.length) invalid("duplicate entry");
        const byId = new Map((await client.snapshot()).library.map((e) => [e.id, e]));
        for (const e of entries) {
          const entry = byId.get(e.entryId) ?? missing("entry");
          checkVersion(entry.revision, String(e.revision));
          if (entry.resource.kind === "hook" && ("executor" in data || "change" in data)) invalid("hook");
        }
        if (dry) return { data };
        const receipt =
          data.mode === "target"
            ? await client.command(
                "library.targetBatch",
                {
                  entryIds: entries.map((e) => e.entryId),
                  executor: data.executor,
                  workspaceId: data.workspaceId,
                  enabled: data.enabled,
                  inherit: data.inherit,
                  revisions: Object.fromEntries(entries.map((e) => [e.entryId, e.revision])),
                },
                commandId,
              )
            : data.mode === "edit"
              ? await client.command("library.editBatch", { entries, change: data.change }, commandId)
              : await client.command("library.removeBatch", { entries }, commandId);
        return { data: receipt.result, receipt: assertReceiptAccepted(receipt, `library ${action}`) };
      },
      { ...write, operatorOnly: action === "edit-batch", inputSchema: schema.in },
    );
  }
  for (const action of ["list", "save", "remove"]) {
    add(
      `instruction-set ${action}`,
      t("List, save or remove a named instruction set", "列出、保存或移除指令集"),
      [...values("input"), ...previewFlags],
      async ({ client, value, parsed, dry, args, commandId }) => {
        const settings = (await client.snapshot()).librarySettings ?? missing("librarySettings");
        const version = reviewedVersion(settings);
        if (action === "list")
          return { data: { version, active: settings.activeInstructionSetId, sets: settings.instructionSets } };
        const edit = action === "save" ? checked(LibraryInstructionSet.strict(), readJsonInput(parsed)) : null;
        const id = edit?.id ?? one(args);
        const sets = settings.instructionSets.filter((s) => s.id !== id);
        if (
          !edit &&
          (sets.length === settings.instructionSets.length ||
            settings.activeInstructionSetId === id ||
            id === "default")
        )
          invalid("setId");
        if (edit) sets.push(edit);
        const next = checked(LibrarySettings, { ...settings, instructionSets: sets });
        const data = { version, id, sets };
        if (dry) return { data };
        checkVersion(version, value("if-version") ?? invalid("if-version"));
        return {
          data,
          receipt: assertReceiptAccepted(
            await client.command(
              "library.settings.update",
              {
                settings: next,
                expectedVersion: version,
                expectedActiveSetId: settings.activeInstructionSetId,
                ...(!edit ? { removeEmptySetId: id } : {}),
              },
              commandId,
            ),
            `library instruction-set ${action}`,
          ),
        };
      },
      { ...op, mutating: action !== "list" },
    );
  }
  add(
    "instruction-set preview",
    t("Preview instruction set impact", "预览指令集影响"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryInstructionSetPreview")(one(args)) }),
    op,
  );
  add(
    "instruction-set switch",
    t("Apply a reviewed instruction set", "切换已确认的指令集"),
    previewFlags,
    async ({ client, args, value, dry, commandId }) => {
      const setId = one(args),
        data = await requireHostMethod(client, "libraryInstructionSetPreview")(setId);
      if (dry) return { data };
      checkVersion(data.version, value("if-version") ?? invalid("if-version"));
      return {
        data: { setId },
        receipt: assertReceiptAccepted(
          await client.command("library.switchInstructionSet", { setId, version: data.version }, commandId),
          "library instruction-set switch",
        ),
      };
    },
    admin,
  );
  add(
    "settings",
    t("Read or patch Library policy and native assets", "读取或修改资源库策略和原生资源"),
    [...values("input"), ...previewFlags],
    async ({ client, parsed, value, dry, commandId }) => {
      const current = (await client.snapshot()).librarySettings ?? missing("librarySettings");
      const version = reviewedVersion(current);
      if (!value("input")) return { data: { version, settings: current } };
      checkVersion(version, value("if-version"));
      const patch = checked(z.record(z.string(), z.unknown()), readJsonInput(parsed));
      const merged = { ...current };
      for (const [key, edit] of Object.entries(patch)) {
        if (!Object.hasOwn(LibrarySettings.shape, key) || key === "instructionSets" || key === "activeInstructionSetId")
          invalid(key);
        const old = Reflect.get(current, key);
        if (old && typeof old === "object" && !Array.isArray(old)) {
          const values = checked(z.record(z.string(), z.unknown()), edit);
          Reflect.set(merged, key, { ...old, ...values });
        } else Reflect.set(merged, key, edit);
      }
      const settings = checked(LibrarySettings.strict(), merged);
      if (dry) return { data: { version, before: current, after: settings } };
      if (!value("if-version")) invalid("if-version");
      return {
        data: { updated: Object.keys(patch) },
        receipt: assertReceiptAccepted(
          await client.command("library.settings.update", { settings, expectedVersion: version }, commandId),
          "library settings",
        ),
      };
    },
    admin,
  );
  add(
    "sync resolve",
    t("Resolve a native sync conflict", "解决原生同步冲突"),
    [...values("action"), ...switches("dry-run")],
    async ({ client, args, value, dry }) => {
      const id = one(args),
        action = checked(z.enum(["use_ramulus", "keep_mine", "import", "take_edits"]), value("action"));
      return {
        data: dry
          ? { id, action }
          : action === "take_edits"
            ? await requireHostMethod(client, "libraryNativeSyncTakeEdits")(id)
            : await requireHostMethod(client, "libraryNativeSyncResolve")(id, action),
      };
    },
    admin,
  );
  add(
    "sync restore",
    t("Restore a native sync backup", "恢复原生同步备份"),
    switches("dry-run"),
    async ({ client, args, dry }) => ({
      data: dry ? { backup: one(args) } : await requireHostMethod(client, "libraryNativeSyncRestore")(one(args)),
    }),
    admin,
  );
  add(
    "project sync",
    t("Sync a single workspace", "同步一个工作区"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryProjectSync")(one(args)) }),
    admin,
  );
  add(
    "skill files",
    t("List or read a Skill file", "列出或读取技能文件"),
    values("path"),
    async ({ client, args, value }) => {
      const path = value("path");
      return {
        data: path
          ? await requireHostMethod(client, "librarySkillFileRead")(one(args), path)
          : await requireHostMethod(client, "librarySkillFiles")(one(args)),
      };
    },
    op,
  );
  add(
    "skill write",
    t("Create a Skill file or replace it with its reviewed hash", "新建技能文件，或核对哈希后替换已有文件"),
    [...values("path", "file", "hash"), ...switches("dry-run")],
    async ({ client, args, value, dry }) => {
      const id = one(args),
        path = value("path") ?? invalid("path"),
        text = readPayloadText(value("file") ?? invalid("file")),
        hash = value("hash");
      const data = await requireHostMethod(client, "librarySkillFileChange")(id, {
        action: "write",
        path,
        text,
        ...(dry ? {} : { expectedHash: hash ?? null }),
      });
      if (dry && hash) checkVersion(data.hash ?? "", hash);
      return { data };
    },
    {
      ...admin,
      usage: "ramulus library skill write <entryId> --path <relative> --file <path|-> [--dry-run | --hash <hash>]",
    },
  );
  add(
    "skill delete-file",
    t("Delete a reviewed Skill file", "删除已核对的技能文件"),
    [...values("path", "hash"), ...switches("dry-run")],
    async ({ client, args, value, dry }) => {
      const id = one(args),
        path = value("path") ?? invalid("path");
      const hash = value("hash");
      const data = await requireHostMethod(client, "librarySkillFileChange")(id, {
        action: "delete",
        path,
        ...(dry ? {} : { expectedHash: hash ?? invalid("hash") }),
      });
      if (dry && hash) checkVersion(data.hash ?? "", hash);
      return { data };
    },
    { ...admin, usage: "ramulus library skill delete-file <entryId> --path <relative> (--dry-run | --hash <hash>)" },
  );
  add(
    "skill update",
    t("Update a Skill without replacing local edits", "更新技能并保留本地修改"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "librarySkillsUpdate")(one(args)) }),
    admin,
  );
  add(
    "mcp accounts",
    t("List MCP OAuth accounts", "查看 MCP 授权账号"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryMcpOAuthAccounts")(one(args)) }),
    op,
  );
  add(
    "mcp use-account",
    t("Select an authorized MCP account", "选择 MCP 授权账号"),
    values("account"),
    async ({ client, args, value }) => ({
      data: await requireHostMethod(client, "libraryMcpOAuthUseAccount")(
        one(args),
        value("account") ?? invalid("account"),
      ),
    }),
    admin,
  );
  add(
    "mcp remove-account",
    t("Remove an OAuth account", "移除 OAuth 账号"),
    values("account"),
    async ({ client, args, value }) => ({
      data: await requireHostMethod(client, "libraryMcpOAuthRemoveAccount")(
        one(args),
        value("account") ?? invalid("account"),
      ),
    }),
    admin,
  );
  for (const name of ["mcp login-status", "connector login-status"]) {
    add(
      name,
      t("Read the status of an authorization request", "查询指定授权请求的状态"),
      values("flow-id"),
      async ({ client, args, value }) => ({
        data: await requireHostMethod(client, "libraryMcpOAuthStatus")(
          one(args),
          value("flow-id") ?? invalid("flow-id"),
        ),
      }),
      { ...op, usage: `ramulus library ${name} <entryId> --flow-id <id>` },
    );
  }
  add(
    "connector cancel",
    t("Cancel one pending connector authorization", "取消指定连接器的待处理授权"),
    values("flow-id"),
    async ({ client, args, value }) => ({
      data: await requireHostMethod(client, "libraryMcpOAuthCancel")(one(args), value("flow-id") ?? invalid("flow-id")),
    }),
    { ...admin, usage: "ramulus library connector cancel <entryId> --flow-id <id>" },
  );
  add(
    "mcp authorize",
    t("Start interactive MCP sign-in", "发起 MCP 交互式登录"),
    [],
    async ({ client, args }) => {
      const entryId = one(args);
      const { authUrl, expiresAt, flowId } = await requireHostMethod(client, "libraryMcpOAuthStart")(entryId);
      return { data: { entryId, authUrl, expiresAt, flowId, status: "pending" } };
    },
    admin,
  );
  add(
    "connector status",
    t("Inspect connector status", "查看连接器状态"),
    [],
    async ({ client }) => ({ data: await requireHostMethod(client, "libraryComposioStatus")() }),
    op,
  );
  add(
    "plugin market",
    t("Browse the plugin market", "浏览插件市场"),
    [],
    async ({ client }) => ({ data: await requireHostMethod(client, "libraryPluginsMarket")() }),
    op,
  );
}
