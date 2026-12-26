import {
  type Agent,
  companionExecutorSettings,
  createDefaultHostCompanionDefaults,
  effectivePermissionMode,
  type HostPolicyProvider,
  type LaunchOptions,
  LaunchResolution,
  type LaunchSurface,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  permissionModeAvailable,
  preferredModelSelection,
  resolvePermission,
} from "@ramulus/core";
import { z } from "zod";
import { CommandError } from "../command-error.ts";
import type { LibraryCatalogService } from "../library/catalog.ts";
import type { CommandStore } from "../ports.ts";
import type { AgentPrincipal } from "./access.ts";
import { chooseLaunchExecutor, identitySource } from "./configuration.ts";
import { readComposerMemory, resolveExecutionWithRouting } from "./execution-defaults.ts";
import type { Executors } from "./executors.ts";
import { importedPermission, launchPermission, transferPermission } from "./launch-permission.ts";

const roles = z.object({
  orchByWorkspace: z.record(z.string(), z.object({ suite: z.string().nullable(), profile: z.string().nullable() })),
});
const lower = (a: PermissionMode, b?: PermissionMode) =>
  b && PERMISSION_MODE_RANK[a] > PERMISSION_MODE_RANK[b] ? b : a;

export function previewLaunch(
  deps: {
    hostId: string;
    repo: CommandStore & Required<Pick<CommandStore, "permissionSettings" | "userPreferences">>;
    executors: Executors;
    policyProvider?: HostPolicyProvider | undefined;
    libraryCatalog: Pick<LibraryCatalogService, "getSuite" | "getProfile">;
  },
  workspaceId: string,
  executor: string | undefined,
  surface: LaunchSurface,
  options: LaunchOptions,
  parent: Agent | null,
  caller: AgentPrincipal | null,
): LaunchResolution {
  const { repo, executors, libraryCatalog, policyProvider } = deps;
  const memory = readComposerMemory(repo);
  const list = executors.list();
  const companion = surface === "companion" || surface === "companion-worker";
  const delegated = surface === "graph" || surface === "delegate";
  const handoff = surface === "handoff";
  const routed = delegated || handoff || surface === "cli";
  const explicit = options.permissionMode;
  if (surface === "fork" && !parent) throw new CommandError("invalid", "Provide a source Agent");
  if (
    (parent && !routed && surface !== "fork") ||
    ((options.profile || options.suite) && !routed && surface !== "workbench") ||
    (options.suite && handoff) ||
    (explicit && (surface === "fork" || companion))
  )
    throw new CommandError("invalid", "Options do not apply to this launch surface");
  const defaults = companion ? (repo.companionDefaults() ?? createDefaultHostCompanionDefaults(deps.hostId, 0)) : null;
  const companionSettings = defaults
    ? companionExecutorSettings(defaults, null, surface === "companion" ? "main" : "worker", {
        executors: list,
        preferences: memory,
        ...(executor ? { override: { executor } } : {}),
      })
    : null;
  const pick = chooseLaunchExecutor(list, memory, workspaceId, executor);
  const workspaceDefaults =
    surface === "workbench" ? roles.safeParse(memory).data?.orchByWorkspace[workspaceId] : undefined;
  const suiteName = options.suite ?? workspaceDefaults?.suite ?? (delegated ? parent?.suite : null);
  const suite = suiteName ? libraryCatalog.getSuite(suiteName) : null;
  const profileName =
    options.profile ??
    (!options.suite ? workspaceDefaults?.profile : null) ??
    (surface === "cli" || surface === "workbench" ? suite?.orchestration.entryProfile : null);
  const profile = profileName ? libraryCatalog.getProfile(profileName, suiteName) : null;
  if ((options.profile && !profile) || (options.suite && !suite))
    throw new CommandError("not_found", "Role or Suite unavailable");
  const handoffFallback = handoff ? list.find((e) => ["ready", "partial"].includes(e.readiness.status))?.id : undefined;
  const route =
    routed || (surface === "workbench" && profile)
      ? resolveExecutionWithRouting({
          parent,
          requestedExecutor: executor || undefined,
          fallbackExecutor: handoffFallback ?? pick.info?.id,
          suiteName,
          profile,
          executors,
          workspaceId,
          capabilityRouting: repo.librarySettings().capabilityRouting,
          composerMemory: surface === "cli" && !parent ? null : memory,
        })
      : null;
  const chosen =
    companionSettings?.executor ??
    route?.executor ??
    (surface === "fork" ? executor || parent?.executor : surface === "plan-cli" ? executor || "codex" : pick.info?.id);
  const info = chosen ? executors.info(chosen) : null;
  if (!info) throw new CommandError("not_found", "Executor unavailable");
  const same = parent?.executor === info.id;
  const remembered = preferredModelSelection(memory, info, workspaceId);
  const model =
    companionSettings ??
    route ??
    (surface === "fork" ? (same ? parent : null) : surface === "import" || surface === "plan-cli" ? null : remembered);
  const source = companion
    ? "companion_defaults"
    : surface === "fork"
      ? same
        ? "source_session"
        : "native_default"
      : surface === "import"
        ? "native_history"
        : route
          ? route.model === null
            ? "native_default"
            : same && route.model === parent?.model
              ? "source_session"
              : route.model === remembered?.model
                ? remembered.source
                : route.routingSource
          : model
            ? remembered?.source
            : "native_default";
  const executorSource = executor
    ? "explicit"
    : companion
      ? "companion_defaults"
      : surface === "fork"
        ? "source_session"
        : surface === "plan-cli"
          ? "cli_default"
          : (route?.routingSource ?? pick.source);
  const prefs = repo.permissionSettings().prefs;
  const permission = resolvePermission({
    prefs,
    workspaceId,
    executor: info,
    surface: surface === "plans" ? "plans" : "workbench",
    explicit: explicit ?? null,
  });
  let desired = permission.desired;
  let permissionSource: string = permission.source;
  let effective: PermissionMode | null;
  let reason: string | undefined;
  const ceiling = caller?.permissionMode;
  try {
    if (defaults) {
      desired = defaults.permissionMode;
      permissionSource = "companion_defaults";
      effective = effectivePermissionMode(info.capabilities, desired);
    } else if (surface === "import") {
      desired = explicit ?? "auto";
      permissionSource = explicit ? "explicit" : "native_import";
      effective = importedPermission(info, explicit);
    } else if (surface === "plan-cli") {
      desired = explicit ?? "auto";
      permissionSource = explicit ? "explicit" : "cli_default";
      effective =
        explicit ??
        (["auto", "ask", "read-only"] as const).find((mode) => permissionModeAvailable(info.capabilities, mode)) ??
        null;
      if (!effective || !permissionModeAvailable(info.capabilities, effective)) {
        effective = null;
        reason = "unsupported";
      }
    } else if (surface === "fork" || handoff) {
      desired = explicit ?? parent?.permissionMode ?? "auto";
      permissionSource = explicit ? "explicit" : parent ? "source_session" : "surface_default";
      const mode = profile?.access === "read-only" ? "read-only" : desired;
      effective = surface === "fork" && same ? mode : transferPermission(mode, info);
      effective = lower(effective, ceiling);
    } else {
      const inherited =
        delegated && parent
          ? ceiling
            ? lower(ceiling, parent.permissionMode)
            : explicit
              ? undefined
              : parent.permissionMode
          : ceiling;
      effective = launchPermission(repo, executors, policyProvider, {
        action: surface === "delegate" ? "agent.delegate" : surface === "graph" ? "assignment.apply" : "agent.create",
        workspaceId,
        executor: info.id,
        explicit: surface === "plans" ? desired : explicit,
        ceiling: inherited,
        readOnly: profile?.access === "read-only" || !!caller?.readOnly,
      });
    }
    if (!reason && effective !== desired)
      reason =
        profile?.access === "read-only"
          ? "role_read_only"
          : effective && (effective === ceiling || effective === parent?.permissionMode)
            ? "parent_limit"
            : "policy_or_capability";
  } catch (err) {
    effective = null;
    reason = err instanceof CommandError ? err.code : "unavailable";
  }
  return LaunchResolution.parse({
    defaultsRevision: repo.userPreferences()?.revision ?? 0,
    executorSource,
    identity: identitySource(
      repo,
      workspaceId,
      info.id,
      same && (surface === "fork" || route?.authBindingOverride) ? parent : undefined,
    ),
    workspaceId,
    executor: info.id,
    surface,
    ready: info.readiness.status,
    model: model?.model ?? null,
    effort: model?.effort ?? null,
    fast: model?.fast,
    source: source ?? "native_default",
    permission: { source: permissionSource, desired, effective, reason },
    orchestration:
      surface === "fork" && parent
        ? { suite: parent.suite ?? null, profile: parent.profile ?? null }
        : suiteName || profileName
          ? { suite: suiteName ?? null, profile: profileName ?? null }
          : null,
  });
}
