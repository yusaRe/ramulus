import {
  defaultPermissionPrefs,
  type ExecutorInfo,
  effectivePermissionMode,
  type HostPolicyBaseline,
  type HostPolicyProvider,
  isPermissionElevated,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  permissionModeAvailable,
  resolvePermission,
  shouldConfirmFullAccess,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import type { Executors } from "./executors.ts";

export function importedPermission(info: ExecutorInfo, requested?: PermissionMode) {
  const modes = info.capabilities.permissionModes;
  return requested && modes.includes(requested) ? requested : modes.includes("auto") ? "auto" : (modes[0] ?? "ask");
}

export function transferPermission(mode: PermissionMode, info: ExecutorInfo | undefined | null) {
  if (!info || permissionModeAvailable(info.capabilities, mode)) return mode;
  if (mode === "read-only")
    throw new CommandError("unsupported", `${info.name} does not support read-only permission mode`);
  return (
    (["auto", "ask", "full", "read-only"] as const).find((m) => permissionModeAvailable(info.capabilities, m)) ?? mode
  );
}

export function checkExecutionPolicy(
  provider: HostPolicyProvider | undefined,
  baseline: HostPolicyBaseline | null,
  action: string,
  executors: string[],
  permissionModes: PermissionMode[],
  workspaceId?: string,
): { allowed: true } | { allowed: false; code: string; message: string } {
  if (baseline) {
    if (
      baseline.readOnlyEnforced &&
      (action === "agent.create" || action === "agent.delegate" || action === "assignment.apply")
    )
      return { allowed: false, code: "policy_read_only", message: "Host policy enforces read-only mode" };
    if (baseline.disallowedExecutors?.length) {
      const blocked = new Set(baseline.disallowedExecutors);
      for (const executor of executors) {
        if (blocked.has(executor)) {
          return {
            allowed: false,
            code: "policy_executor_disallowed",
            message: `Executor "${executor}" is disallowed by Host policy`,
          };
        }
      }
    }

    if (baseline.maxPermissionMode) {
      const maxRank = PERMISSION_MODE_RANK[baseline.maxPermissionMode];
      for (const mode of permissionModes) {
        if (PERMISSION_MODE_RANK[mode] > maxRank) {
          return {
            allowed: false,
            code: "policy_permission_exceeded",
            message: `Permission mode "${mode}" exceeds Host policy maximum "${baseline.maxPermissionMode}"`,
          };
        }
      }
    }
  }

  if (provider?.checkAction) {
    const decision = provider.checkAction({
      action,
      ...(executors[0] ? { executor: executors[0] } : {}),
      ...(permissionModes[0] ? { permissionMode: permissionModes[0] } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    });
    if (!decision.allowed) return decision;
  }

  return { allowed: true };
}

/** Resolve once, after routing and receipt lookup. Only concrete modes reach Agents and Assignments. */
export function launchPermission(
  repo: Pick<CommandStore, "permissionSettings">,
  executors: Pick<Executors, "info">,
  policy: HostPolicyProvider | undefined,
  input: {
    action: "agent.create" | "agent.delegate" | "assignment.apply";
    workspaceId: string;
    executor: string;
    explicit: PermissionMode | undefined;
    ceiling: PermissionMode | undefined;
    readOnly: boolean;
    remote?: boolean;
    newWorktree?: boolean;
  },
): PermissionMode {
  const { executor, workspaceId, ceiling, explicit, remote } = input;
  let mode = explicit;
  if (input.readOnly) mode = "read-only";
  if (!mode) {
    if (remote) {
      // A peer has its own settings and capabilities. Preserve the existing wire default.
      mode = "auto";
    } else {
      const prefs = repo.permissionSettings?.().prefs ?? defaultPermissionPrefs();
      const scope = input.newWorktree ? null : workspaceId;
      mode = resolvePermission({ prefs, workspaceId: scope, executorId: executor, surface: "workbench" }).desired;
      // No interactive confirmation channel here. A new tree cannot reuse the source's consent.
      if (
        mode === "full" &&
        (input.newWorktree ? prefs.fullConfirm !== "never" : shouldConfirmFullAccess(prefs, scope))
      )
        mode = "ask";
    }
  }
  if (ceiling && isPermissionElevated(mode, ceiling)) mode = ceiling;
  if (!remote) {
    const info = executors.info(executor);
    if (!info) throw new CommandError("not_found", "Executor not found");
    const fallback = effectivePermissionMode(info.capabilities, mode);
    if (!permissionModeAvailable(info.capabilities, mode)) {
      if (explicit || isPermissionElevated(fallback, mode) || fallback === mode)
        throw new CommandError("unsupported", "Executor does not support this permission mode");
      mode = fallback;
    }
  }
  if (policy && (input.action !== "agent.create" || !explicit)) {
    const decision = checkExecutionPolicy(policy, policy.getBaseline(), input.action, [executor], [mode], workspaceId);
    if (!decision.allowed) throw new CommandError(decision.code, decision.message);
  }
  return mode;
}
