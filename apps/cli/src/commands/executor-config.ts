import type { HostClient } from "@ramulus/client/host-client";
import {
  type AccountChange,
  AccountPoolCreateInput,
  AccountPoolUpdateInput,
  AgentProfileUpdateInput,
  type AuthSessionView,
  ExecutorBindingUpsertInput,
  HostCredentialUpdate,
  ProfileImportPreviewRequest,
  ProfileImportRequest,
  selectExecutorBinding,
} from "@ramulus/core";
import { readJsonInput } from "../framework/args.ts";
import { requireHostMethod } from "../framework/client.ts";
import { CliError, EXIT_ERROR } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { checked, invalid, management, missing, previewFlags, switches, values } from "./manage.ts";

async function review(client: HostClient, change: AccountChange) {
  const bindings = client.bindings ?? missing("bindings");
  if (!bindings.review) missing("bindings.review");
  return bindings.review(change);
}
function expected(dry: boolean, token?: string) {
  if (token !== undefined && (dry || !/^[a-f0-9]{64}$/.test(token))) invalid("if-version");
  return token;
}
function loginState(flow: AuthSessionView) {
  return {
    id: flow.id,
    executor: flow.executor,
    methodId: flow.methodId,
    channel: flow.channel,
    state: flow.state,
    requiresLogin: flow.requiresLogin,
    updatedAt: flow.updatedAt,
    handoff: ["succeeded", "failed", "expired", "cancelled"].includes(flow.state)
      ? null
      : flow.deviceCode
        ? "device_code"
        : flow.browserUrl
          ? "browser"
          : flow.detectedAssist
            ? "terminal"
            : null,
    expiresAt: flow.deviceCode?.expiresAt ?? null,
  };
}
const admin = { operatorOnly: true, mutating: true };
export function registerExecutorConfig(registry: CommandRegistry) {
  const add = management(registry, "executors");
  add(
    "login-start",
    t("Begin native browser or device sign-in and return its tracking ID", "发起原生浏览器或设备码登录并返回跟踪 ID"),
    values("method", "profile", "provider"),
    async ({ client, args, value }) => {
      const executor = args.length === 1 ? (args[0] ?? invalid("executor")) : invalid("executor");
      const methodId = value("method") ?? invalid("method");
      const snap = await client.snapshot();
      const method = snap.executors.find((e) => e.id === executor)?.auth?.methods.find((m) => m.id === methodId);
      if (!method || method.channel === "api_key" || method.fields.some((f) => f.kind === "secret")) invalid("method");
      const session = await (client.agentAuth ?? missing("agentAuth")).start({
        executor,
        methodId,
        profileId: value("profile") ?? null,
        provider: value("provider") ?? null,
        clientContext: { platform: "desktop", remoteHost: snap.host.kind === "remote" },
      });
      return { data: loginState(session) };
    },
    {
      ...admin,
      usage: "ramulus executors login-start <executor> --method <methodId> [--profile <id>] [--provider <provider>]",
    },
  );
  for (const action of ["status", "cancel"] as const) {
    add(
      `login-${action}`,
      action === "cancel"
        ? t("Cancel a pending native sign-in", "取消待处理的原生登录")
        : t("Inspect a native sign-in without authentication codes", "查看原生登录状态，隐藏验证码"),
      action === "status" ? values("executor", "profile") : [],
      async ({ client, args, value }) => {
        const auth = client.agentAuth ?? missing("agentAuth");
        const executor = value("executor");
        if (action === "status" && executor) {
          if (args.length) invalid("sessionId");
          if (!auth.pending) missing("agentAuth.pending");
          return { data: await auth.pending(executor, value("profile")) };
        }
        if (value("profile")) invalid("executor");
        const id = args.length === 1 ? (args[0] ?? invalid("sessionId")) : invalid("sessionId");
        const flow = action === "cancel" ? await auth.cancel(id) : await auth.get(id);
        return { data: loginState(flow) };
      },
      {
        operatorOnly: true,
        mutating: action === "cancel",
        usage:
          action === "status"
            ? "ramulus executors login-status <sessionId> | --executor <id> [--profile <id>]"
            : "ramulus executors login-cancel <sessionId>",
      },
    );
  }
  add(
    "references",
    t("Find affected bindings, pool memberships and visible sessions", "查找关联绑定、账号池成员和可见会话"),
    values("kind"),
    async ({ client, args, value }) => {
      if (args.length !== 1) invalid("id");
      const id = args[0] ?? invalid("id");
      const kind = value("kind");
      if (!kind || !["profile", "credential", "pool"].includes(kind)) invalid("kind");
      const [bindings, pools, snap] = await Promise.all([
        (client.bindings ?? missing("bindings")).list(),
        (client.pools ?? missing("pools")).list(),
        client.snapshot(),
      ]);
      const matches = (
        target: { kind: string; profileId?: string; credentialId?: string; poolId?: string } | null | undefined,
      ) =>
        !!target &&
        (kind === "profile"
          ? target.kind === "isolated_profile" && target.profileId === id
          : kind === "credential"
            ? target.kind === "host_credential" && target.credentialId === id
            : target.kind === "account_pool" && target.poolId === id);
      const memberships = pools.flatMap((p) =>
        p.members
          .filter((m) => matches(m.target) || (kind === "pool" && p.id === id))
          .map((m) => ({ poolId: p.id, memberId: m.id, enabled: m.enabled, executor: p.executor })),
      );
      const usedIn = (target: { kind: string; poolId?: string }) =>
        target.kind === "account_pool" && memberships.some((m) => m.poolId === target.poolId);
      const bound = bindings
        .filter((b) => matches(b.target) || usedIn(b.target))
        .map((b) => ({ bindingId: b.id, scope: b.scope, executor: b.executor }));
      const projects = new Map(snap.workspaces.map((w) => [w.id, w.projectId]));
      const visible = snap.agents.flatMap((a) => {
        const lease = a.poolLease;
        const held =
          !!lease &&
          (kind === "pool"
            ? lease.poolId === id
            : lease.targetKey === (kind === "credential" ? `cred:${id}` : `profile:${id}`));
        const binding = selectExecutorBinding(bindings, a.executor, a.workspaceId, projects.get(a.workspaceId));
        const source = a.authBindingOverride ? "session" : (binding?.scope.kind ?? "native_default");
        const effective = a.authBindingOverride ?? binding?.target;
        return matches(effective) || held || (effective && usedIn(effective))
          ? [{ agentId: a.id, leased: held, archived: a.archived, source }]
          : [];
      });
      return { data: { id, kind, bindings: bound, memberships, visibleSessions: visible } };
    },
    { operatorOnly: true, usage: "ramulus executors references <id> --kind profile|credential|pool" },
  );
  add(
    "diagnose",
    t("Review installation source, model catalog and launch overrides", "核对安装来源、模型目录及启动覆盖"),
    [],
    async ({ client, args }) => {
      const executor = args.length === 1 ? (args[0] ?? invalid("executor")) : invalid("executor");
      const [software, bindings, snapshot] = await Promise.all([
        (client.agentSoftware ?? missing("agentSoftware")).list(),
        (client.bindings ?? missing("bindings")).list(executor),
        client.snapshot(),
      ]);
      const item = snapshot.executors.find((e) => e.id === executor) ?? missing("executor");
      const installation = software.find((s) => s.executor === executor);
      return {
        data: {
          executor,
          hostId: snapshot.host.id,
          status: item.readiness.status,
          capabilities: item.capabilities,
          installation: installation
            ? {
                source: installation.source,
                version: installation.installedVersion,
                phase: installation.phase,
                operationId: installation.operationId,
                canRollback: installation.canRollback,
                canUpdate: installation.canUpdate,
                canUninstall: installation.canUninstall,
                checkedAt: installation.checkedAt,
              }
            : null,
          overrides: bindings.map((b) => ({
            id: b.id,
            scope: b.scope,
            customBinary: b.customBinary,
            environmentKeys: Object.keys(b.envOverrides),
          })),
        },
      };
    },
    { operatorOnly: true, usage: "ramulus executors diagnose <executor>" },
  );
  add(
    "models",
    t("Read the model catalog and reasoning tiers", "查询模型目录和推理档位"),
    [],
    async ({ client, args }) => {
      if (args.length > 1) invalid("executor");
      const data = await requireHostMethod(client, "executorModels")(args[0]);
      if (args[0] && !data.executors[args[0]]) missing("executor");
      return {
        data: {
          ...data,
          availability: Object.fromEntries(
            Object.keys(data.executors).map((id) => {
              const m = data.catalogs?.[id];
              const status = !m
                ? "unknown"
                : !m.supported
                  ? "unsupported"
                  : m.readiness === "probing"
                    ? "loading"
                    : m.fallback || (m.expiresAt !== undefined && m.expiresAt <= Date.now())
                      ? "stale"
                      : m.readiness !== "ready" && m.readiness !== "partial"
                        ? "unavailable"
                        : data.executors[id]?.length
                          ? "available"
                          : "unknown";
              return [id, { status, ...m }];
            }),
          ),
        },
      };
    },
  );
  add(
    "capabilities",
    t("Read supported modes and runtime capabilities", "查看支持的模式和运行能力"),
    [],
    async ({ client, args }) => {
      const items = (await client.snapshot()).executors.filter((e) => !args.length || args.includes(e.id));
      if (!items.length && args.length) missing("executor");
      return {
        data: items.map((e) => ({
          id: e.id,
          status: e.readiness.status,
          version: e.readiness.version,
          capabilities: e.capabilities,
          modelsOmitted: e.readiness.modelsOmitted ?? false,
        })),
      };
    },
  );
  add(
    "bindings",
    t("Inspect execution identity and startup overrides", "查看运行身份与启动覆盖"),
    values("executor"),
    async ({ client, value }) => {
      const all = await (client.bindings ?? missing("bindings")).list(value("executor"));
      return {
        data: all.map(({ envOverrides, ...rest }) => ({ ...rest, environmentKeys: Object.keys(envOverrides) })),
      };
    },
    { operatorOnly: true },
  );
  add(
    "bindings resolve",
    t("Resolve a workspace binding and the next inherited source", "解析工作区的生效绑定与下一层继承来源"),
    values("workspace", "executor"),
    async ({ client, value, args, readWorkspace }) => {
      if (args.length) invalid("arguments");
      const workspaceId = await readWorkspace(value("workspace") ?? invalid("workspace"));
      const result = await review(client, {
        action: "resolve",
        workspaceId,
        executor: value("executor") ?? invalid("executor"),
      });
      return {
        data: {
          ...result,
          workspaceId,
          source: result.binding?.scope.kind ?? "native_default",
          inheritedSource: result.inherited?.scope.kind ?? "native_default",
        },
      };
    },
    { operatorOnly: true, usage: "ramulus executors bindings resolve --executor <id> --workspace <id>" },
  );
  add(
    "bindings set",
    t("Set an executor, project or workspace binding", "设置执行器、项目或工作区绑定"),
    [...values("input"), ...previewFlags],
    async ({ client, parsed, dry, value, args }) => {
      if (args.length) invalid("arguments");
      const input = checked(ExecutorBindingUpsertInput.strict(), readJsonInput(parsed));
      const version = expected(dry, value("if-version"));
      if (dry || version) {
        const impact = await review(client, { action: "bind", input, version });
        return {
          data: {
            ...impact,
            scope: input.scope,
            kind: input.target.kind,
            environmentKeys: input.envOverrides
              ? Object.keys(input.envOverrides)
              : (impact.binding?.environmentKeys ?? []),
            customBinary:
              input.customBinary === undefined ? (impact.binding?.customBinary ?? false) : !!input.customBinary,
          },
        };
      }
      const binding = await (client.bindings ?? missing("bindings")).upsert(input);
      return { data: { id: binding.id, scope: binding.scope, kind: binding.target.kind } };
    },
    { ...admin, inputSchema: ExecutorBindingUpsertInput },
  );
  add(
    "pools",
    t("List account pools and member health", "查看账号池与成员健康状态"),
    values("executor"),
    async ({ client, value }) => ({ data: await (client.pools ?? missing("pools")).list(value("executor")) }),
    { operatorOnly: true },
  );
  for (const action of ["create", "update", "probe", "clear-cooldown", "remove"]) {
    add(
      `pools ${action}`,
      t("Manage an account pool", "管理账号池"),
      [
        ...values("input", "member"),
        ...(action === "update" || action === "remove" ? previewFlags : switches("dry-run")),
      ],
      async ({ client, parsed, args, value, dry }) => {
        if (args.length !== (action === "create" ? 0 : 1)) invalid("arguments");
        const version = expected(dry, value("if-version"));
        const pools = client.pools ?? missing("pools");
        const id = action === "create" ? "" : (args[0] ?? invalid("poolId"));
        if (action === "create") {
          const input = checked(AccountPoolCreateInput.strict(), readJsonInput(parsed));
          return { data: dry ? input : await pools.create(input) };
        }
        if (action === "update") {
          const patch = checked(AccountPoolUpdateInput.strict(), readJsonInput(parsed));
          if (dry || version)
            return {
              data: { id, patch, ...(await review(client, { action: "updatePool", input: patch, id, version })) },
            };
          return { data: await pools.update(id, patch) };
        }
        if (action === "remove" && (dry || version))
          return { data: { id, ...(await review(client, { action: "removePool", id, version })) } };
        if (action === "clear-cooldown" && !value("member")) invalid("member");
        if (dry) return { data: { action, id, member: value("member") } };
        if (action === "probe") return { data: await pools.probe(id, { force: true }) };
        if (action === "clear-cooldown")
          return { data: await pools.clearCooldown(id, value("member") ?? invalid("member")) };
        await pools.remove(id);
        return { data: { removed: id } };
      },
      admin,
    );
  }
  add(
    "bindings remove",
    t("Remove a binding", "移除绑定"),
    previewFlags,
    async ({ client, args, dry, value }) => {
      if (args.length !== 1) invalid("bindingId");
      const id = args[0] ?? invalid("bindingId");
      const version = expected(dry, value("if-version"));
      if (dry || version) return { data: { id, ...(await review(client, { action: "unbind", id, version })) } };
      await (client.bindings ?? missing("bindings")).remove(id);
      return { data: { removed: id } };
    },
    admin,
  );
  add(
    "profile-discover",
    t("Discover isolated account sources", "查找隔离账号来源"),
    [],
    async ({ client }) => ({ data: await (client.profiles ?? missing("profiles")).discover() }),
    { operatorOnly: true },
  );
  add(
    "profile-import",
    t("Preview or import an account profile from stdin", "从标准输入预览或导入账号档案"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, value, dry, parsed }) => {
      if (value("input") !== "-") invalid("--input -");
      const profiles = client.profiles ?? missing("profiles");
      if (dry) {
        const preview = await profiles.previewImport(checked(ProfileImportPreviewRequest, readJsonInput(parsed)));
        if (!preview.ok)
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "profile_preview_failed",
            message: t(
              "Cannot import this profile. Check the executor and input format.",
              "无法导入该档案，请检查执行器和输入格式。",
            ),
            detail: { executor: preview.executor, detectedFormat: preview.detectedFormat },
          });
        return { data: preview };
      }
      return { data: await profiles.import(checked(ProfileImportRequest, readJsonInput(parsed))) };
    },
    admin,
  );
  add(
    "profile-update",
    t("Update an isolated login profile", "更新隔离登录档案"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, args, dry, parsed }) => {
      const id = args[0] ?? invalid("profileId"),
        patch = checked(AgentProfileUpdateInput.strict(), readJsonInput(parsed));
      if (!dry) await (client.profiles ?? missing("profiles")).update(id, patch);
      return { data: { id, fields: Object.keys(patch), applied: !dry } };
    },
    admin,
  );
  add(
    "credential-update",
    t("Update a credential using standard input", "通过标准输入更新凭据"),
    [...values("input"), ...switches("dry-run")],
    async ({ client, args, value, dry, parsed }) => {
      if (value("input") !== "-") invalid("--input -");
      const id = args[0] ?? invalid("credentialId"),
        patch = checked(HostCredentialUpdate.strict(), readJsonInput(parsed));
      if (!dry) await (client.vault ?? missing("vault")).update(id, patch);
      return { data: { id, fields: Object.keys(patch), applied: !dry } };
    },
    admin,
  );
}
