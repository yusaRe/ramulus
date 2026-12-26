// Unified four-channel AuthSession lifecycle contract (Protocol / Headless CLI / Allowlisted Auth PTY / Vault).
import { z } from "zod";
import { AccountSummary, AuthMethodChannel } from "./accounts.ts";
import { ExecutorId, Id } from "./model.ts";

export const AuthSessionState = z.enum([
  "starting",
  "awaiting_browser",
  "awaiting_device_code",
  "awaiting_terminal",
  "awaiting_input",
  "verifying",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);
export type AuthSessionState = z.infer<typeof AuthSessionState>;

export const AuthSessionStartRequest = z.object({
  executor: ExecutorId,
  methodId: z.string().min(1).max(128),
  profileId: Id.nullable().default(null),
  provider: z.string().trim().max(64).nullable().default(null),
  /** Form/credential fields submitted over HTTPS/loopback. Never logged or persisted verbatim. */
  inputs: z.record(z.string().min(1).max(64), z.string().max(8192)).default({}),
  /** Save submitted API key / gateway into Host Vault for cross-executor reuse. */
  saveToVault: z.boolean().default(true),
  vaultLabel: z.string().trim().max(120).nullable().optional(),
  /** When true, verify submitted API key / gateway connectivity before accepting. */
  verify: z.boolean().default(false),
  clientContext: z
    .object({
      platform: z.enum(["desktop", "web", "mobile"]),
      remoteHost: z.boolean(),
    })
    .default({ platform: "desktop", remoteHost: false }),
});
export type AuthSessionStartRequest = z.input<typeof AuthSessionStartRequest>;

export const AuthSessionDeviceCode = z.object({
  verificationUrl: z.string().url(),
  userCode: z.string().min(1),
  expiresAt: z.number().int().nullable(),
});
export type AuthSessionDeviceCode = z.infer<typeof AuthSessionDeviceCode>;

export const AuthSessionAssist = z.object({
  url: z.string().url().nullable(),
  code: z.string().nullable(),
  expectsLoopbackCallback: z.boolean(),
});
export type AuthSessionAssist = z.infer<typeof AuthSessionAssist>;

export const AuthSessionView = z.object({
  id: Id,
  executor: ExecutorId,
  profileId: Id.nullable(),
  methodId: z.string(),
  channel: AuthMethodChannel,
  state: AuthSessionState,
  browserUrl: z.string().url().nullable(),
  deviceCode: AuthSessionDeviceCode.nullable(),
  detectedAssist: AuthSessionAssist.nullable(),
  account: AccountSummary.nullable(),
  modelCount: z.number().int().nullable(),
  /** A model gateway was saved but native Agent authentication is still required. */
  requiresLogin: z.boolean().optional(),
  warning: z.string().nullable().optional(),
  error: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AuthSessionView = z.infer<typeof AuthSessionView>;

/** Safe to return when the response that started the sign-in was lost. */
export const PendingSignIn = AuthSessionView.pick({
  id: true,
  executor: true,
  methodId: true,
  channel: true,
  state: true,
  updatedAt: true,
});
export type PendingSignIn = z.infer<typeof PendingSignIn>;

export const AuthSessionEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auth.state"), session: AuthSessionView }),
  z.object({ type: z.literal("auth.pty.data"), data: z.string() }),
  z.object({ type: z.literal("auth.pty.exit"), exitCode: z.number().int().nullable() }),
]);
export type AuthSessionEvent = z.infer<typeof AuthSessionEvent>;

export const AuthCallbackRelayRequest = z.object({
  callbackUrl: z.string().trim().min(1).max(8192),
});
export type AuthCallbackRelayRequest = z.infer<typeof AuthCallbackRelayRequest>;

export const AuthSessionRoutes = {
  create: "/api/auth-sessions",
  pending: "/api/auth-sessions/pending",
  get: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}`,
  events: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}/events`,
  input: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}/input`,
  resize: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}/resize`,
  callbackRelay: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}/callback-relay`,
  cancel: (id: string) => `/api/auth-sessions/${encodeURIComponent(id)}/cancel`,
} as const;
