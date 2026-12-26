import {
  ComposioApiKeyInput,
  ComposioOAuthInput,
  ExecutorId,
  LibraryAsset,
  LibraryAssets,
  libraryAssetKey,
  McpMarketView,
  NativeImportItemSpec,
  PackageKind,
  ProjectImportItemSpec,
  ProjectMcpSelection,
  supportsLibraryAsset,
} from "@ramulus/core";
import { z } from "zod";
import { flagBool, readJsonInput, readPayloadText } from "../framework/args.ts";
import { requireHostMethod } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, EXIT_ERROR } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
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

const read = { operatorOnly: true };
const change = { operatorOnly: true, mutating: true };
const one = (args: string[]) => (args.length === 1 && args[0] ? args[0] : invalid("arguments"));
const input = values("input");
const dryRun = switches("dry-run");
const review = [...input, ...previewFlags];
const name = z.string().trim().min(1);
const selector = z.strictObject({
  kind: z.enum(["environment", "command", "rule"]),
  workspaceId: name.nullable(),
  name,
});
const assetPatch = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("save"), asset: LibraryAsset }),
  z.strictObject({ action: z.literal("remove"), asset: selector }),
  z.strictObject({ action: z.literal("disable"), asset: selector, disabled: z.boolean() }),
]);
const projectImport = z.strictObject({
  scope: z.enum(["global", "workspace"]),
  items: z.array(ProjectImportItemSpec.strict()).min(1).max(200),
});
const marketSkill = z.strictObject({ repo: name, name, ref: name.optional(), subpath: name.optional() });
function previewConnector(body: ComposioOAuthInput) {
  return {
    data: {
      result: "preview",
      targets: body.targets ?? null,
      targetSource: body.targets ? "explicit" : "host_defaults",
      replaceGlobalTargets: body.replaceGlobalTargets ?? false,
      companionTarget: body.companionTarget ?? "host_shared",
      companionId: body.companionTarget === "companion_scoped" ? body.companionId : null,
    },
  };
}
const nativeImport = z.array(NativeImportItemSpec.strict()).min(1).max(200);
const nativeRemove = z
  .array(NativeImportItemSpec.omit({ targetExecutors: true }).strict())
  .min(1)
  .max(200);

export function registerLibraryOperations(registry: CommandRegistry) {
  const add = management(registry, "library");
  add(
    "assets",
    t("Inspect native commands, rules and exported variable references", "检查原生命令、规则和导出变量引用"),
    values("executor", "workspace", "kind"),
    async ({ client, value }) => {
      const settings = (await client.snapshot()).librarySettings ?? missing("librarySettings");
      const status = await requireHostMethod(client, "libraryNativeStatus")();
      const workspace = value("workspace"),
        executor = value("executor"),
        kind = value("kind");
      const assets = settings.nativeAssets ?? [];
      const states = new Map(status.nativeAssets?.map((s) => [s.key, s]));
      const items = assets
        .filter(
          (a) =>
            (!kind || a.kind === kind) &&
            (!workspace || a.workspaceId === null || a.workspaceId === workspace) &&
            (!executor || a.executors.includes(executor)),
        )
        .map((a) => {
          const overridden =
            workspace && a.workspaceId === null
              ? assets.find((b) => !b.disabled && b.kind === a.kind && b.name === a.name && b.workspaceId === workspace)
              : undefined;
          return {
            asset: a,
            status: states.get(libraryAssetKey(a)) ?? null,
            overriddenOn: a.executors.filter((id) => overridden?.executors.includes(id)),
            ...(executor ? { supported: supportsLibraryAsset(a, executor) } : {}),
          };
        });
      return { data: { version: reviewedVersion(settings), items } };
    },
    read,
  );
  add(
    "asset",
    t("Edit one scoped command, rule or variable reference", "按范围编辑单条命令、规则或变量引用"),
    review,
    async ({ client, value, parsed, dry, commandId }) => {
      const patch = checked(assetPatch, readJsonInput(parsed));
      const current = (await client.snapshot()).librarySettings ?? missing("librarySettings");
      const version = reviewedVersion(current);
      checkVersion(version, value("if-version"));
      const assets = current.nativeAssets ?? [];
      const key = libraryAssetKey(patch.asset);
      const before = assets.find((a) => libraryAssetKey(a) === key) ?? null;
      const after =
        patch.action === "save"
          ? patch.asset
          : patch.action === "remove"
            ? null
            : { ...(before ?? missing("asset")), disabled: patch.disabled };
      if (!before && !after) missing("asset");
      const list = assets.filter((a) => libraryAssetKey(a) !== key);
      if (after) list.splice(before ? assets.indexOf(before) : list.length, 0, after);
      const nativeAssets = checked(LibraryAssets, list);
      const data = { version, before, after, nativeSync: current.nativeSync.enabled };
      if (JSON.stringify(before) === JSON.stringify(after)) return { data: { ...data, result: "unchanged" } };
      if (dry) return { data: { ...data, result: "preview" } };
      if (!value("if-version")) invalid("if-version");
      const receipt = assertReceiptAccepted(
        await client.command(
          "library.settings.update",
          { settings: { ...current, nativeAssets }, expectedVersion: version },
          commandId,
        ),
        "library asset",
      );
      return { receipt, data: { ...data, result: "committed" } };
    },
    { ...change, inputSchema: assetPatch },
  );

  add(
    "global list",
    t("List global native instruction files", "列出全局原生指令文件"),
    [],
    async ({ client }) => ({ data: await requireHostMethod(client, "libraryGlobalFiles")() }),
    read,
  );
  add(
    "global read",
    t("Read one executor's global instructions", "读取执行器全局指令"),
    [],
    async ({ client, args }) => ({
      data: await requireHostMethod(client, "libraryGlobalFileRead")(checked(ExecutorId, one(args))),
    }),
    read,
  );
  for (const verb of ["write", "block"] as const) {
    const full = verb === "write";
    add(
      `global ${verb}`,
      full
        ? t("Review or replace a native instruction file", "复核或替换原生指令文件")
        : t("Review or update only the managed block", "复核或更新托管块"),
      [...previewFlags, ...(full ? values("file") : [])],
      async ({ client, args, dry, value }) => {
        const executor = checked(ExecutorId, one(args));
        const text = full ? readPayloadText(value("file") ?? invalid("file")) : undefined;
        const version = value("if-version");
        if (!dry && !version) invalid("if-version");
        const result = await requireHostMethod(client, "libraryGlobalFileChange")(executor, {
          text,
          version: dry ? undefined : version,
        });
        checkVersion(result.version, version);
        return { data: result };
      },
      {
        ...change,
        usage: `ramulus library global ${verb} <executor>${full ? " --file <path|->" : ""} (--dry-run | --if-version <version>)`,
      },
    );
  }
  add(
    "files block",
    t("Review or write the managed workspace instruction block", "复核或写入工作区指令托管块"),
    [...values("executor", "file"), ...previewFlags, ...switches("exclude")],
    async ({ client, args, dry, parsed, value }) => {
      const workspace = one(args),
        executor = checked(ExecutorId, value("executor")),
        file = value("file") ?? invalid("file");
      const addToGitExclude = flagBool(parsed, "exclude");
      const result = await requireHostMethod(client, "libraryAgentFilesPreviewBlock")(workspace, { executor, file });
      checkVersion(result.version, value("if-version"));
      if (dry) return { data: { ...result, workspace, file, executor, addToGitExclude } };
      if (!value("if-version")) invalid("if-version");
      return {
        data: await requireHostMethod(client, "libraryAgentFilesWriteBlock")(workspace, {
          file,
          executor,
          addToGitExclude,
          version: result.version,
        }),
      };
    },
    {
      ...change,
      usage:
        "ramulus library files block <workspace> --file <file> --executor <id> [--exclude] (--dry-run | --if-version <version>)",
    },
  );
  add(
    "native import-batch",
    t("Import a selection from native inventory", "批量导入原生库存"),
    [...input, ...dryRun],
    async ({ client, parsed, dry }) => {
      const items = checked(nativeImport, readJsonInput(parsed));
      return { data: dry ? { items } : await requireHostMethod(client, "libraryNativeImportBatch")(items) };
    },
    { ...change, inputSchema: nativeImport },
  );
  add(
    "native remove-found",
    t("Remove selected unmanaged native items", "移除选定的未托管原生项"),
    [...input, ...dryRun],
    async ({ client, parsed, dry }) => {
      const items = checked(nativeRemove, readJsonInput(parsed));
      return { data: dry ? { items } : await requireHostMethod(client, "libraryNativeRemoveFound")(items) };
    },
    { ...change, inputSchema: nativeRemove },
  );
  add(
    "project import",
    t("Import selected native items from a workspace", "从工作区导入选定的原生项"),
    [...input, ...dryRun],
    async ({ client, args, parsed, dry }) => {
      const workspace = one(args),
        body = checked(projectImport, readJsonInput(parsed));
      return {
        data: dry
          ? { workspace, ...body }
          : await requireHostMethod(client, "libraryProjectImportOwn")(workspace, body),
      };
    },
    { ...change, inputSchema: projectImport },
  );
  add(
    "project mcp-preview",
    t("Preview the project MCP file changes", "预览项目 MCP 文件变更"),
    input,
    async ({ client, parsed }) => ({
      data: await requireHostMethod(
        client,
        "libraryProjectMcpPreview",
      )(checked(ProjectMcpSelection, readJsonInput(parsed))),
    }),
    { ...read, inputSchema: ProjectMcpSelection },
  );
  add(
    "mcp market",
    t("Search a page of the MCP market", "分页搜索 MCP 市场"),
    values("query", "kind", "cursor"),
    async ({ client, value }) => ({
      data: await requireHostMethod(client, "libraryMcpMarketPage")(value("query"), undefined, {
        view: checked(McpMarketView.optional(), value("kind")),
        cursor: value("cursor"),
      }),
    }),
    read,
  );
  const policy = z.strictObject({
    enable: z.array(name).max(256).optional(),
    disable: z.array(name).max(256).optional(),
  });
  add(
    "mcp tools",
    t("Read or change enabled tools without contacting the server", "查看或调整可用工具，不触发远程探测"),
    [...input, ...values("if-revision"), ...dryRun],
    async ({ client, args, parsed, value, dry, commandId }) => {
      const id = one(args);
      const [snap, reports] = await Promise.all([client.snapshot(), requireHostMethod(client, "libraryMcpHealth")()]);
      const entry = snap.library.find((e) => e.id === id) ?? missing("entry");
      if (entry.resource.kind !== "mcp") invalid("entry");
      checkVersion(entry.revision, value("if-revision"));
      const report = reports.find((r) => r.entryId === id);
      const before = new Set(entry.resource.server.disabledTools ?? []);
      const disabled = new Set(before);
      if (value("input")) {
        const patch = checked(policy, readJsonInput(parsed));
        if (!patch.disable?.length && !patch.enable?.length) invalid("input");
        if (patch.enable?.some((n) => patch.disable?.includes(n))) invalid("tool");
        for (const tool of patch.disable ?? []) disabled.add(tool);
        for (const tool of patch.enable ?? []) disabled.delete(tool);
      }
      if (disabled.size > 256) invalid("tool");
      const enabled = !entry.disabled && !entry.offHere;
      const observed = report?.status === "ok" ? report.tools.map((t) => t.name) : null;
      const data = {
        entryId: id,
        revision: entry.revision,
        status: report?.status ?? "unchecked",
        checkedAt: report?.checkedAt ?? null,
        observed,
        enabled: !enabled ? [] : (observed?.filter((n) => !disabled.has(n)) ?? null),
        disabled: [...disabled],
        paused: !!entry.disabled,
        offHere: !!entry.offHere,
      };
      if (!value("input")) return { data };
      if (before.size === disabled.size && [...before].every((n) => disabled.has(n)))
        return { data: { ...data, result: "unchanged" } };
      if (dry) return { data: { ...data, result: "preview" } };
      if (!value("if-revision")) invalid("if-revision");
      const resource = { ...entry.resource, server: { ...entry.resource.server, disabledTools: [...disabled] } };
      const receipt = assertReceiptAccepted(
        await client.command("library.update", { entryId: id, revision: entry.revision, resource }, commandId),
        "library mcp tools",
      );
      // The write invalidates the probe. Do not advertise the preview as freshly observed.
      const current = await client.snapshot().then(
        (s) => s.library.find((e) => e.id === id),
        () => undefined,
      );
      if (current?.resource.kind !== "mcp")
        return { receipt, data: { entryId: id, result: "committed", readback: "unavailable" } };
      const paused = !!current.disabled,
        offHere = !!current.offHere;
      return {
        receipt,
        data: {
          entryId: id,
          result: "committed",
          revision: current.revision,
          status: "unchecked",
          checkedAt: null,
          observed: null,
          enabled: paused || offHere ? [] : null,
          disabled: current.resource.server.disabledTools ?? [],
          paused,
          offHere,
        },
      };
    },
    {
      ...change,
      inputSchema: policy,
      usage: "ramulus library mcp tools <entryId> [--input <json> --dry-run | --input <json> --if-revision <revision>]",
    },
  );
  add(
    "mcp preinstall",
    t("Prepare an MCP package on this Host", "在此 Host 预安装 MCP 软件包"),
    dryRun,
    async ({ client, args, dry }) => {
      const entryId = one(args);
      if (dry) {
        const entry = (await client.snapshot()).library.find((e) => e.id === entryId) ?? missing("entry");
        if (entry.resource.kind !== "mcp") invalid("entry");
        return {
          data: {
            entryId,
            name: entry.resource.name,
            revision: entry.revision,
            transport: entry.resource.server.transport,
          },
        };
      }
      const result = await requireHostMethod(client, "libraryMcpPreinstall")(entryId);
      if (!result.ok)
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "mcp_preinstall_failed",
          message: t(
            "MCP pre-installation failed. Check the npx package and npm availability.",
            "MCP 预安装失败，请检查 npx 包和 npm 是否可用。",
          ),
          detail: { entryId },
        });
      return { data: result };
    },
    change,
  );
  add(
    "mcp cancel",
    t("Cancel a pending MCP login", "取消待处理的 MCP 登录"),
    values("flow-id"),
    async ({ client, args, value }) => ({
      data: await requireHostMethod(client, "libraryMcpOAuthCancel")(one(args), value("flow-id") ?? invalid("flow-id")),
    }),
    change,
  );
  add(
    "connector connect",
    t("Preview assignments or start connector authorization", "预览分配或开始连接器授权"),
    [...input, ...dryRun],
    async ({ client, args, value, parsed, dry }) => {
      if (args.length) invalid("arguments");
      const body = checked(ComposioOAuthInput, value("input") ? readJsonInput(parsed) : {});
      if (dry) return previewConnector(body);
      const { entryId, flowId, authUrl, expiresAt } = await requireHostMethod(
        client,
        "libraryComposioConnectOAuth",
      )(body);
      return { data: { entryId, flowId, authUrl, expiresAt, status: "pending" } };
    },
    {
      ...change,
      inputSchema: ComposioOAuthInput,
      usage: "ramulus library connector connect [--input <json|->] [--dry-run]",
    },
  );
  add(
    "connector disconnect",
    t("Disconnect the connector and optionally remove its entry", "断开连接器，可同时移除资源"),
    switches("remove-entry"),
    async ({ client, parsed, args }) => {
      if (args.length) invalid("arguments");
      return {
        data: await requireHostMethod(
          client,
          "libraryComposioDisconnect",
        )({ removeEntry: flagBool(parsed, "remove-entry") }),
      };
    },
    { ...change, usage: "ramulus library connector disconnect [--remove-entry]" },
  );
  add(
    "connector refresh",
    t("Refresh connector availability for selected apps", "刷新指定应用的连接状态"),
    [],
    async ({ client, args }) => {
      const toolkits = checked(z.array(name.max(80)).max(32), args);
      return {
        data: await requireHostMethod(client, "libraryComposioAppRefresh")(toolkits.length ? { toolkits } : {}),
      };
    },
    { ...change, usage: "ramulus library connector refresh [<app> ...]" },
  );
  add(
    "connector key",
    t("Connect using credentials from standard input", "从标准输入读取凭据并连接"),
    [...input, ...dryRun],
    async ({ client, parsed, dry, args }) => {
      if (args.length) invalid("--input -");
      const body = checked(ComposioApiKeyInput, readJsonInput(parsed));
      if (dry) return previewConnector(body);
      return { data: await requireHostMethod(client, "libraryComposioConnectApiKey")(body) };
    },
    {
      ...change,
      stdinOnly: true,
      inputSchema: ComposioApiKeyInput,
      usage: "ramulus library connector key --input - [--dry-run]",
    },
  );
  add(
    "connector app",
    t("Request an application sign-in link", "获取应用授权链接"),
    [],
    async ({ client, args }) => ({
      data: await requireHostMethod(client, "libraryComposioAppConnect")({ toolkit: one(args) }),
    }),
    change,
  );
  add(
    "skill preview",
    t("Preview a market Skill", "预览市场技能"),
    input,
    async ({ client, parsed }) => ({
      data: await requireHostMethod(client, "librarySkillsMarketPreview")(checked(marketSkill, readJsonInput(parsed))),
    }),
    { ...read, inputSchema: marketSkill },
  );
  add(
    "plugin probe",
    t("Inspect a plugin source before installation", "安装前检测插件来源"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryPluginsProbe")(one(args)) }),
    read,
  );
  add(
    "package probe",
    t("Inspect a Skill, Profile or Suite source", "检查技能、角色或套件来源"),
    [],
    async ({ client, args }) => ({ data: await requireHostMethod(client, "libraryPackagesProbe")(one(args)) }),
    read,
  );
  add(
    "package export",
    t("Export a Library entry or catalog package", "导出资源条目或目录包"),
    [...values("kind", "out"), ...switches("dependencies", "dry-run")],
    async ({ client, args, value, dry, parsed }) => {
      const ref = one(args),
        outDir = value("out") ?? invalid("out"),
        kind = checked(PackageKind.optional(), value("kind")),
        bundleDependencies = flagBool(parsed, "dependencies");
      if (dry) return { data: { ref, kind, outDir, bundleDependencies } };
      return {
        data: kind
          ? await requireHostMethod(
              client,
              "libraryPackageExportCatalog",
            )({ name: ref, kind, outDir, bundleDependencies })
          : await requireHostMethod(client, "libraryPackageExport")(ref, outDir, { bundleDependencies }),
      };
    },
    change,
  );
  add(
    "package import",
    t("Import a local Skill, Profile or Suite directory", "导入本地技能、角色或套件目录"),
    dryRun,
    async ({ client, args, dry }) => ({
      data: dry
        ? await requireHostMethod(client, "libraryPackagesProbe")(one(args))
        : await requireHostMethod(client, "libraryPackageImport")(one(args)),
    }),
    change,
  );
}
