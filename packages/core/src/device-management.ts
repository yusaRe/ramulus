import { z } from "zod";
import { Id } from "./model.ts";
import { BuiltinSkillsPolicy } from "./skills-meta.ts";

/** Deliberately separate from invitation capabilities and Agent permissions. */
export const ManagementDomain = z.enum(["inventory", "defaults", "install", "instructions", "history"]);
export type ManagementDomain = z.infer<typeof ManagementDomain>;
export const ManagementDomains = z
  .array(ManagementDomain)
  .max(5)
  .refine((items) => new Set(items).size === items.length);
export const DeviceManagement = z.object({
  domains: ManagementDomains,
  binding: z.uuid(),
  revision: z.uuid(),
  hostId: Id,
  dataEpoch: Id,
  expiresAt: z.number().int(),
});
export type DeviceManagement = z.infer<typeof DeviceManagement>;

export function mayTrustDevice(scope: string, caps: readonly string[]): boolean {
  return scope === "full" && caps.includes("admin") && caps.includes("operate");
}

const name = z.string().trim().min(1).max(128);
const repository = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/);
const instruction = z.strictObject({ workspaceId: Id, file: name, executor: name });
const task = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("history") }),
  z.strictObject({ kind: z.literal("skill"), source: repository, name }),
  z.strictObject({ kind: z.literal("plugin"), source: repository, name, executor: name }),
  z.strictObject({ kind: z.literal("toggle"), name, disabled: z.boolean() }),
  z.strictObject({ kind: z.literal("instructions"), files: z.array(instruction).min(1).max(12) }),
  z.strictObject({ kind: z.literal("defaults"), expected: BuiltinSkillsPolicy, value: BuiltinSkillsPolicy }),
  z.strictObject({
    kind: z.literal("group"),
    entries: z
      .array(z.strictObject({ entryId: Id, revision: z.number().int().positive() }))
      .min(1)
      .max(128),
    value: name.nullable(),
  }),
]);
export type ManagementTask = z.infer<typeof task>;
export function taskDomain(input: ManagementTask): ManagementDomain {
  switch (input.kind) {
    case "defaults":
    case "group":
      return "defaults";
    case "skill":
    case "plugin":
    case "toggle":
      return "install";
    default:
      return input.kind;
  }
}

const credential = z.record(z.string(), z.unknown());
export const ManagementRequest = z.strictObject({
  revision: z.uuid(),
  session: z.union([z.uuid(), z.string().regex(/^c-(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/)]),
  request: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("status") }),
    z.strictObject({ kind: z.literal("inventory") }),
    z.strictObject({ kind: z.literal("catalog"), query: z.string().max(80) }),
    z.strictObject({ kind: z.literal("register"), origin: z.string().max(256) }),
    z.strictObject({ kind: z.literal("enroll"), id: z.uuid(), credential }),
    z.strictObject({ kind: z.literal("preview"), task, extended: z.boolean().optional() }),
    z.strictObject({
      kind: z.literal("apply"),
      id: z.uuid(),
      index: z.number().int().min(0).max(11),
      credential: credential.optional(),
    }),
    z.strictObject({ kind: z.literal("receipt"), id: z.uuid(), index: z.number().int().min(0).max(11) }),
    z.strictObject({ kind: z.literal("end") }),
    z.strictObject({ kind: z.literal("disable") }),
  ]),
});
export type ManagementRequest = z.infer<typeof ManagementRequest>;
export const ManagementReview = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("status") }),
  z.strictObject({ kind: z.literal("approve"), id: z.uuid(), code: z.string().regex(/^\d{8}$/) }),
  z.strictObject({ kind: z.literal("deny"), id: z.uuid(), mute: z.boolean() }),
  z.strictObject({ kind: z.literal("end") }),
  z.strictObject({ kind: z.literal("forget") }),
]);
export type ManagementReview = z.infer<typeof ManagementReview>;
export const ManagementRecord = z.object({
  time: z.number(),
  revision: z.string(),
  id: z.uuid(),
  index: z.number().int(),
  action: z.string(),
  result: z.enum([
    "requested",
    "approved",
    "denied",
    "ended",
    "expired",
    "revoked",
    "pending",
    "completed",
    "failed",
    "unknown",
  ]),
  target: z.string(),
});
export type ManagementRecord = z.infer<typeof ManagementRecord>;
export const ManagementResult = z.object({
  id: z.uuid().optional(),
  expiresAt: z.number().optional(),
  options: credential.optional(),
  code: z.string().optional(),
  origin: z.string().optional(),
  pending: z.object({ id: z.uuid(), origin: z.string(), expiresAt: z.number() }).optional(),
  mutedUntil: z.number().optional(),
  log: z.array(ManagementRecord).optional(),
  receipt: ManagementRecord.optional(),
  preview: z
    .array(
      z.object({
        target: z.string(),
        version: z.string(),
        before: z.number().optional(),
        after: z.number().optional(),
        code: z.boolean().optional(),
      }),
    )
    .optional(),
  inventory: z
    .object({
      items: z.array(z.object({ executor: z.string(), kind: z.string(), name: z.string(), managed: z.boolean() })),
      plugins: z.array(
        z.object({ name: z.string(), version: z.string().nullable(), disabled: z.boolean(), protected: z.boolean() }),
      ),
      sync: z.object({ enabled: z.boolean(), lastSyncedAt: z.number().nullable(), conflicts: z.number() }),
      conflicts: z.array(instruction),
      mcp: z.array(
        z.object({
          name: z.string(),
          status: z.enum(["ok", "error", "timeout", "unchecked", "checking", "needs_auth"]),
        }),
      ),
      connected: z.boolean().nullable(),
    })
    .optional(),
  catalog: z
    .array(z.object({ kind: z.enum(["skill", "plugin", "mcp"]), name: z.string(), source: z.string() }))
    .optional(),
});
export type ManagementResult = z.infer<typeof ManagementResult>;
