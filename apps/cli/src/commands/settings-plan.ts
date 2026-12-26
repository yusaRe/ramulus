import { createHash } from "node:crypto";
import type { HostClient } from "@ramulus/client/host-client";
import { newCommandId } from "@ramulus/client/host-client";
import {
  LibraryBatchChange,
  matchCatalogEffort,
  matchModelOption,
  type Receipt,
  type SessionConfig,
  SettingsQuery,
  type SettingsReply,
} from "@ramulus/core";
import { z } from "zod";
import { readJsonInput } from "../framework/args.ts";
import { isAgentMode, requireHostMethod } from "../framework/client.ts";
import { assertReceiptAccepted, CliError, formatErrorEnvelope } from "../framework/envelope.ts";
import type { CommandRegistry } from "../framework/registry.ts";
import { cliText as t } from "../i18n.ts";
import { checked, checkVersion, invalid, management, missing, values } from "./manage.ts";
import { checkedSettingsQuery } from "./settings-query.ts";

const id = z.string().trim().min(1).max(256);
const version = z.string().min(1).max(128);
const request = z.strictObject({
  window: z
    .strictObject({
      target: id,
      items: z
        .array(z.strictObject({ key: id, value: z.string() }))
        .min(1)
        .max(80),
      allowSync: z.boolean().optional(),
    })
    .optional(),
  assignment: z
    .strictObject({ workspaceId: id, executor: id, entryIds: z.array(id).min(1).max(2000), enabled: z.boolean() })
    .optional(),
  resources: z
    .discriminatedUnion("action", [
      z.strictObject({ action: z.literal("edit"), entryIds: z.array(id).min(1).max(2000), change: LibraryBatchChange }),
      z.strictObject({ action: z.literal("remove"), entryIds: z.array(id).min(1).max(2000) }),
    ])
    .optional(),
  session: z.strictObject({ agentId: id, effort: id.optional(), fast: z.boolean().optional() }).optional(),
});
const review = z.strictObject({
  hostId: id,
  epoch: id,
  actor: id,
  id,
  request,
  windowVersion: version.optional(),
  sessionVersion: version.optional(),
  revisions: z.array(z.number().positive().int()).max(2000),
  version,
});
type Review = z.infer<typeof review>;

function signature(plan: Omit<Review, "version">) {
  return createHash("sha256").update(JSON.stringify(plan)).digest("hex");
}
type Step = {
  label: string;
  id: string;
  done?: Receipt;
  prepare: () => Promise<void> | void;
  send: (id: string) => Promise<Receipt>;
};
function describe(steps: Step[]) {
  return steps.map((s) => ({
    step: s.label,
    commandId: s.id,
    status: s.done?.error?.code === "outcome_unknown" ? "unknown" : (s.done?.status ?? "not_started"),
    result: s.done?.result ?? null,
  }));
}
function failedStep(steps: Step[], row: Step, phase: "receipt" | "preview" | "apply", error: unknown): never {
  const failure = formatErrorEnvelope(row.label, error);
  const e = failure.envelope.error;
  const status = describe(steps);
  const index = steps.indexOf(row);
  if (phase === "receipt" && !row.done) {
    for (const item of status.slice(index)) item.status = "unverified";
  } else if (phase === "apply" && !row.done && status[index])
    status[index].status = failure.exitCode === 6 ? "unknown" : "failed";
  throw new CliError({
    code: e.code,
    exitCode: failure.exitCode,
    message: e.message,
    commandId: row.id,
    hint: e.hint ?? null,
    detail: { failed: row.label, phase, steps: status },
  });
}
async function base(client: HostClient) {
  const snap = await client.snapshot();
  return { hostId: snap.host.id, epoch: snap.host.dataEpoch ?? missing("dataEpoch"), snap };
}
export function registerSettingsPlan(registry: CommandRegistry) {
  const add = management(registry, "settings");
  for (const action of ["plan", "apply-plan"] as const) {
    const applying = action === "apply-plan";
    add(
      action,
      applying
        ? t("Apply a reviewed settings plan or reconcile its receipts", "提交已预览的变更并核对原回执")
        : t(
            "Preview window preferences, Library changes and a session together",
            "联合预览窗口偏好、资源变更和会话修改",
          ),
      values("input"),
      async ({ client, env, parsed }) => {
        const input = readJsonInput(parsed);
        const approved = applying ? checked(review, input) : undefined;
        const intent = approved?.request ?? checked(request, input);
        const { window, assignment, resources, session } = intent;
        if (!window && !assignment && !session && !resources) invalid("input");
        if (assignment && resources) invalid("assignment | resources");
        if (resources?.action === "edit" && isAgentMode(env))
          throw new CliError({
            code: "human_only",
            exitCode: 3,
            message: t("Bulk metadata edits require an operator.", "批量编辑元数据需要操作者权限。"),
          });
        const { hostId, epoch, snap } = await base(client);
        const actor = env.RAMULUS_AGENT_ID ?? "operator";
        if (approved) {
          const { version: prior, ...plan } = approved;
          checkVersion(signature(plan), prior);
          if (hostId !== approved.hostId || epoch !== approved.epoch || actor !== approved.actor) invalid("origin");
        }
        const batchId = approved?.id ?? newCommandId();
        const steps: Step[] = [];
        let sessionConfig: SessionConfig | undefined;
        let windowPreview: SettingsReply | undefined;
        const revisions: number[] = [];
        function step(label: string, send: Step["send"], prepare: Step["prepare"]) {
          steps.push({ label, id: `${batchId}-${label}`, send, prepare });
        }
        if (window) {
          const q = checked(SettingsQuery, { action: "set", ...window });
          step(
            "window",
            (id) => client.command("settings.apply", { query: { ...q, version: windowPreview?.version } }, id),
            async () => {
              windowPreview = checkedSettingsQuery(await requireHostMethod(client, "settingsQuery")(q));
              if (!["preview", "unchanged"].includes(windowPreview.result) || !windowPreview.version)
                invalid(windowPreview.result);
              if (approved) {
                checkVersion(windowPreview.version, approved.windowVersion ?? invalid("windowVersion"));
                if (windowPreview.sync === "confirmation_required" && !q.allowSync && !isAgentMode(env))
                  invalid("allowSync");
              }
            },
          );
        }
        const selection = assignment ?? resources;
        const impact: { entryId: string; name: string; kind: string; revision: number; targets: number }[] = [];
        if (selection) {
          const { entryIds } = selection;
          if (new Set(entryIds).size !== entryIds.length) invalid("duplicate entry");
          const entries = new Map(snap.library.map((e) => [e.id, e]));
          for (let offset = 0; offset < entryIds.length; offset += 200) {
            const ids = entryIds.slice(offset, offset + 200);
            const expected: Record<string, number> = Object.create(null);
            step(
              `library-${offset / 200 + 1}`,
              (commandId) => {
                if (resources) {
                  const batch = ids.map((entryId) => ({ entryId, revision: expected[entryId] ?? invalid("revision") }));
                  return resources.action === "edit"
                    ? client.command("library.editBatch", { entries: batch, change: resources.change }, commandId)
                    : client.command("library.removeBatch", { entries: batch }, commandId);
                }
                if (!assignment) invalid("assignment");
                const { workspaceId, executor, enabled } = assignment;
                return client.command(
                  "library.targetBatch",
                  { entryIds: ids, workspaceId, executor, enabled, revisions: expected },
                  commandId,
                );
              },
              () => {
                if (
                  assignment &&
                  (!snap.workspaces.some((w) => w.id === assignment.workspaceId && !w.archived) ||
                    !snap.executors.some((e) => e.id === assignment.executor))
                )
                  missing("workspace | executor");
                for (const [index, entryId] of ids.entries()) {
                  const item = entries.get(entryId) ?? missing("entry");
                  if (item.resource.kind === "hook" || (assignment && item.resource.kind === "suite")) invalid("kind");
                  if (!approved)
                    impact.push({
                      entryId,
                      name: item.resource.name,
                      kind: item.resource.kind,
                      revision: item.revision,
                      targets: item.targets?.length ?? 0,
                    });
                  if (approved) checkVersion(item.revision, String(approved.revisions[offset + index]));
                  expected[entryId] = item.revision;
                  revisions.push(item.revision);
                }
              },
            );
          }
        }
        if (session) {
          if (session.fast === undefined && !session.effort) invalid("session");
          step(
            "session",
            async (commandId) => {
              if (!sessionConfig) invalid("session");
              const { stored } = sessionConfig;
              return client.command(
                "agent.configure",
                {
                  agentId: session.agentId,
                  model: stored.model,
                  permissionMode: stored.permissionMode,
                  effort: session.effort ?? stored.effort,
                  ...(session.fast !== undefined ? { fast: session.fast } : {}),
                  expectedConfig: sessionConfig.version,
                },
                commandId,
              );
            },
            async () => {
              sessionConfig = await requireHostMethod(client, "agentConfig")(session.agentId);
              if (approved) checkVersion(sessionConfig.version, approved.sessionVersion ?? invalid("sessionVersion"));
              if (
                sessionConfig.archived ||
                (assignment &&
                  (assignment.workspaceId !== sessionConfig.workspaceId ||
                    assignment.executor !== sessionConfig.executor))
              )
                invalid("session target");
              const exec = snap.executors.find((e) => e.id === sessionConfig?.executor) ?? missing("executor");
              const opt = sessionConfig.stored.model
                ? matchModelOption(sessionConfig.stored.model, exec.readiness.models)
                : null;
              if (session.fast && (!exec.capabilities.fastTier || opt?.supportsFast === false)) invalid("fast");
              if (session.effort && opt?.efforts.length && !matchCatalogEffort(opt.efforts, session.effort))
                invalid("effort");
            },
          );
        }
        // Reconcile the whole plan before looking up mutable resources. Earlier steps can
        // have removed entries, closed windows, or changed the configuration themselves.
        if (approved) {
          for (const row of steps) {
            try {
              const receipt = await requireHostMethod(client, "getReceipt")(row.id);
              if (receipt) row.done = receipt;
            } catch (error) {
              failedStep(steps, row, "receipt", error);
            }
          }
          for (const row of steps) {
            if (row.done) {
              try {
                assertReceiptAccepted(row.done, row.label);
              } catch (error) {
                failedStep(steps, row, "receipt", error);
              }
            }
          }
        }
        for (const row of steps) {
          if (row.done) continue;
          try {
            await row.prepare();
          } catch (error) {
            if (!approved) throw error;
            failedStep(steps, row, "preview", error);
          }
        }
        if (!approved) {
          const plan = checked(review.omit({ version: true }), {
            hostId,
            epoch,
            actor,
            id: batchId,
            request: intent,
            windowVersion: windowPreview?.version,
            sessionVersion: sessionConfig?.version,
            revisions,
          });
          return {
            data: {
              plan: { ...plan, version: signature(plan) },
              windowPreview,
              stored: sessionConfig?.stored,
              steps: describe(steps),
              ...(impact.length ? { impact } : {}),
              nativeSync: selection ? snap.librarySettings?.nativeSync.enabled : undefined,
            },
          };
        }
        for (const row of steps) {
          if (row.done) continue;
          try {
            row.done = await row.send(row.id);
            assertReceiptAccepted(row.done, row.label);
          } catch (error) {
            failedStep(steps, row, "apply", error);
          }
        }
        return { data: { id: batchId, steps: describe(steps) } };
      },
      { mutating: applying, inputSchema: applying ? review : request },
    );
  }
}
