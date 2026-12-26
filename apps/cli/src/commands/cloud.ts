// Optional Ramulus Cloud Account CLI commands (`ramulus cloud status|login|hosts|sync|logout`).
// Supports headless Linux / SSH Host binding via RFC 8628 Device Authorization Grant.
import { flagBool, flagStr } from "../framework/args.ts";
import { isAgentMode, resolveSingleTarget } from "../framework/client.ts";
import { CliError, EXIT_AUTH, EXIT_ERROR } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText } from "../i18n.ts";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerCloudCommands(registry: CommandRegistry): void {
  registry.register({
    family: "cloud",
    subcommand: "status",
    summary: "Show optional Ramulus Cloud Account binding, plan, and offline entitlement status",
    usage: "ramulus cloud status [--json]",
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.getCloudAccount) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Ramulus Cloud Account is not supported by this Host",
          });
        }
        const status = await target.client.getCloudAccount();
        return {
          data: status,
          renderText: () => {
            if (!status.enabled) return "Ramulus Cloud: disabled (RAMULUS_CLOUD_URL=off)";
            if (!status.bound || !status.user) {
              return `Ramulus Cloud: not bound (${status.controlPlaneUrl ?? "https://api.ramulus.app"})\nRun \`ramulus cloud login\` to link this Host via device code.\nLearn more: https://ramulus.dev/cloud/ · Web Workbench: https://ramulus.app`;
            }
            return [
              `Ramulus Account: ${status.user.displayName}${status.user.email ? ` <${status.user.email}>` : ""}`,
              `Plan: ${status.user.plan} · Entitlements: ${status.entitlementsSource}`,
              `Control Plane: ${status.controlPlaneUrl}`,
              status.lastHeartbeatAt ? `Last heartbeat: ${new Date(status.lastHeartbeatAt).toISOString()}` : null,
            ]
              .filter(Boolean)
              .join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "cloud",
    subcommand: "login",
    flags: [{ name: "no-wait", type: "boolean", description: "Return before login completes" }],
    summary: "Link this Host to a Ramulus Account via RFC 8628 Device Code Flow (ideal for headless Linux/SSH)",
    usage: "ramulus cloud login [--no-wait] [--timeout <sec>] [--json]",
    mutating: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Linking a Host to a Ramulus Cloud Account requires human operator access",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.startCloudDeviceAuth || !target.client.pollCloudDeviceAuth) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Device code login is not supported by this Host",
          });
        }
        const t = (en: string, zh: string) => cliText(en, zh, env);
        const noWait = flagBool(parsed, "no-wait");
        const timeoutRaw = Number.parseInt(flagStr(parsed, "timeout") ?? "300", 10);
        const timeoutMs = (Number.isFinite(timeoutRaw) ? Math.max(15, Math.min(900, timeoutRaw)) : 300) * 1000;
        const started = await target.client.startCloudDeviceAuth();
        if (noWait) {
          return {
            data: started,
            renderText: () =>
              [
                t(`Open: ${started.verificationUriComplete}`, `打开 ${started.verificationUriComplete}`),
                t(`Code: ${started.userCode}`, `登录码 ${started.userCode}`),
                t(`Expires in ${started.expiresIn}s.`, `${started.expiresIn} 秒后过期。`),
              ].join("\n"),
          };
        }

        if (!flagBool(parsed, "json") && !flagBool(parsed, "quiet")) {
          process.stderr.write(
            t(
              `\nOpen ${started.verificationUriComplete}\nCheck the sign-in code: ${started.userCode}\nYou can also enter this code in Settings → Ramulus Account → Approve sign-in on another computer.\nWaiting for approval…\n`,
              `\n打开 ${started.verificationUriComplete}\n核对登录码 ${started.userCode}\n也可以在已登录的设备上打开「设置 → Ramulus 账号 → 用登录码授权另一台电脑」，输入上面的登录码。\n等待你在另一台设备上允许登录…\n`,
            ),
          );
        }

        const deadline = Date.now() + Math.min(timeoutMs, started.expiresIn * 1000);
        const intervalMs = Math.max(3, started.interval) * 1000;
        while (Date.now() < deadline) {
          await sleep(intervalMs);
          const res = await target.client.pollCloudDeviceAuth(started.deviceCode);
          if (res.poll.status === "approved") {
            return {
              data: res.status,
              renderText: () => {
                const user = res.status.user;
                const name = `${user?.displayName ?? ""} (${user?.email ?? user?.id ?? ""})`;
                const plan = user?.plan ?? "free";
                return t(
                  `Linked Host to Ramulus Account ${name} · Plan: ${plan}`,
                  `这台主机已登录 Ramulus 账号 ${name} · 套餐 ${plan}`,
                );
              },
            };
          }
          if (res.poll.status === "denied") {
            throw new CliError({
              exitCode: EXIT_AUTH,
              code: "access_denied",
              message: "Device sign-in request was denied",
            });
          }
          if (res.poll.status === "expired") {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "expired_token",
              message: "Device sign-in code expired before approval",
            });
          }
        }
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "timeout",
          message: "Timed out waiting for device code approval",
        });
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "cloud",
    subcommand: "hosts",
    summary: "List all Hosts registered in your Ramulus Account directory (Layer 1 discovery)",
    usage: "ramulus cloud hosts [--json]",
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.listCloudAccountHosts) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Cloud Host directory is not supported by this Host",
          });
        }
        const hosts = await target.client.listCloudAccountHosts();
        return {
          data: { hosts },
          renderText: () => {
            if (hosts.length === 0) return "No Hosts bound to this Ramulus Account.";
            return hosts
              .map((h) => {
                const state = h.online ? "online" : "offline";
                const routes = [...new Set(h.routes.map((r) => r.kind))].join(",") || "none";
                const edge = h.relayEdge ? ` · edge:${h.relayEdge}` : "";
                return `${h.name} (${h.hostId}) [${state}] · routes:${routes}${edge}`;
              })
              .join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "cloud",
    subcommand: "sync",
    summary: "Refresh Host cloud binding, signed entitlements, and publish latest routes immediately",
    usage: "ramulus cloud sync [--json]",
    mutating: true,
    handler: async ({ parsed, env }) => {
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.refreshCloudAccount) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Cloud refresh is not supported by this Host",
          });
        }
        const status = await target.client.refreshCloudAccount();
        return {
          data: status,
          renderText: () =>
            `Synced Host binding for ${status.user?.displayName ?? "account"} · Plan: ${status.user?.plan ?? "free"} (${status.entitlementsSource})`,
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "cloud",
    subcommand: "mesh",
    flags: [
      { name: "enable", type: "boolean", description: "Enable the target" },
      { name: "disable", type: "boolean", description: "Disable the target" },
      { name: "sync", type: "boolean", description: "Synchronize the mesh" },
    ],
    summary: "Toggle Cloud Peer Mesh discovery for this Host or sync mesh peers now",
    usage: "ramulus cloud mesh [--enable | --disable] [--sync] [--json]",
    mutating: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Managing Cloud Peer Mesh requires human operator access",
        });
      }
      const enable = flagBool(parsed, "enable");
      const disable = flagBool(parsed, "disable");
      const sync = flagBool(parsed, "sync");
      if (enable && disable) {
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "invalid_arguments",
          message: "Pass either --enable or --disable, not both",
        });
      }
      if (!enable && !disable && !sync) {
        throw new CliError({
          exitCode: EXIT_ERROR,
          code: "invalid_arguments",
          message: "Specify --enable, --disable, and/or --sync",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        let optInResult: { ok: boolean; hostId: string; meshOptIn: boolean } | null = null;
        if (enable || disable) {
          if (!target.client.setCloudMeshOptIn) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Cloud Peer Mesh opt-in is not supported by this Host",
            });
          }
          optInResult = await target.client.setCloudMeshOptIn(enable);
        }
        let syncResult: Awaited<ReturnType<NonNullable<typeof target.client.syncCloudMeshPeers>>> | null = null;
        if (sync) {
          if (!target.client.syncCloudMeshPeers) {
            throw new CliError({
              exitCode: EXIT_ERROR,
              code: "unsupported",
              message: "Cloud Peer Mesh sync is not supported by this Host",
            });
          }
          syncResult = await target.client.syncCloudMeshPeers();
        }
        return {
          data: {
            ...(optInResult ? { mesh: optInResult } : {}),
            ...(syncResult ? { sync: syncResult } : {}),
          },
          renderText: () => {
            const lines: string[] = [];
            if (optInResult) {
              lines.push(
                `Cloud Peer Mesh ${optInResult.meshOptIn ? "enabled" : "disabled"} for Host ${optInResult.hostId}.`,
              );
            }
            if (syncResult) {
              lines.push(
                `Mesh sync: ${syncResult.added.length} added, ${syncResult.skipped.length} existing, ${syncResult.failed.length} failed (${syncResult.totalEligible} eligible).`,
              );
            }
            return lines.join("\n");
          },
        };
      } finally {
        target.close();
      }
    },
  });

  registry.register({
    family: "cloud",
    subcommand: "logout",
    flags: [{ name: "keep-remote", type: "boolean", description: "Preserve remote session" }],
    summary: "Unbind this Host from its Ramulus Cloud Account and revoke local Vault tokens",
    usage: "ramulus cloud logout [--keep-remote] [--json]",
    mutating: true,
    handler: async ({ parsed, env }) => {
      if (isAgentMode(env)) {
        throw new CliError({
          exitCode: EXIT_AUTH,
          code: "operator_required",
          message: "Unbinding a Host from a Ramulus Cloud Account requires human operator access",
        });
      }
      const target = await resolveSingleTarget(parsed, env);
      try {
        if (!target.client.unbindCloudAccount) {
          throw new CliError({
            exitCode: EXIT_ERROR,
            code: "unsupported",
            message: "Cloud unbind is not supported by this Host",
          });
        }
        const keepRemote = flagBool(parsed, "keep-remote");
        const status = await target.client.unbindCloudAccount({ revokeRemote: !keepRemote });
        return {
          data: status,
          renderText: () => "Unbound this Host from Ramulus Cloud Account.",
        };
      } finally {
        target.close();
      }
    },
  });
}
