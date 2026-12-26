import type { ClientSettingOperation, SettingsMessage } from "@ramulus/core";
import { beforeEach, expect, it, vi } from "vitest";
import type { ShellApi } from "../shell/api.ts";
import { createClientSettingsHandler } from "./client-settings.tsx";

const f = vi.hoisted(() => ({
  account: "sample-account",
  sessionId: "test-login",
  listIdentities: vi.fn(),
  startOAuthLink: vi.fn(),
  listSessions: vi.fn(),
  listPushSubscriptions: vi.fn(),
  registerPushSubscription: vi.fn(),
  getPushVapidKey: vi.fn(),
  dispatchPushNotification: vi.fn(),
  revokeSession: vi.fn(),
  getAccountPreferences: vi.fn(),
  updateAccountPreferences: vi.fn(),
  state: {
    syncEnabled: false,
    pushEnabled: false,
    enabledNamespaces: { preferences: true },
    pendingConflicts: [],
    cursor: 0,
    vaultVersion: 0,
    lastSyncedAt: null as null | number,
  },
  run: vi.fn(),
}));
vi.mock("@ramulus/client", async (original) => {
  const actual = await original<typeof import("@ramulus/client")>();
  return {
    ...actual,
    createCloudClient: () => f,
    loadStoredCloudSession: () => ({ user: { id: f.account } }),
    loadStoredSyncKey: () => ({}),
    loadLocalSyncState: () => structuredClone(f.state),
    saveLocalSyncState: (_id: string, next: typeof f.state) => {
      f.state = structuredClone(next);
    },
  };
});
vi.mock("./use-cloud-account.ts", () => ({
  ensureFreshCloudSession: async () => ({
    sessionId: f.sessionId,
    user: { id: f.account, plan: "free" },
    accessToken: "token-value",
  }),
  getCloudAccountSnapshot: () => ({ session: { sessionId: f.sessionId, user: { id: f.account } } }),
  setCloudSyncSnapshot: vi.fn(),
  oauthRedirectUriForPlatform: () => "https://example.invalid/callback",
}));
vi.mock("./use-cloud-e2ee-sync.ts", () => ({
  isNightlyDistribution: () => true,
  VISIBLE_CLOUD_SYNC_NAMESPACES: ["preferences"],
  runWorkbenchCloudE2eeSync: f.run,
}));
function windowFixture() {
  const confirm = vi.fn(async () => true);
  const request = createClientSettingsHandler({
    t: (key: string) => key,
    platform: { kind: "web" },
    overlays: { confirm },
  } as unknown as ShellApi);
  const invoke = async (operation: ClientSettingOperation, version?: string, agent = false, allowSync = false) => {
    const message: SettingsMessage = {
      query: { action: "manage", operation, target: "example", items: [], version, allowSync },
      requestId: "request",
      agent,
      actor: "operator",
      expires: Date.now() + 10000,
      ...(version ? { commandId: "test" } : {}),
    };
    return request(
      operation,
      message,
      new AbortController().signal,
      async () => true,
      () => "revision",
    );
  };
  return { invoke, confirm };
}
beforeEach(() => {
  vi.clearAllMocks();
  f.account = "sample-account";
  f.sessionId = "test-login";
  f.listSessions.mockResolvedValue([
    { deviceName: "My phone", id: "sensitive-session", clientKind: "mobile", isCurrent: false },
    { deviceName: "Local", id: "local-session", clientKind: "web", isCurrent: true },
  ]);
});
it("keeps account identifiers in the window, refuses a changed identity and never revokes this session", async () => {
  const { invoke, confirm } = windowFixture();
  const list = await invoke({ kind: "sessions" });
  expect(JSON.stringify(list)).not.toMatch(/token-value|sample-account|sensitive-session|local-session/);
  const [other, local] = list.resources!;
  expect((await invoke({ kind: "revoke-session", id: local!.id })).result).toBe("human_only");
  const op = { kind: "revoke-session" as const, id: other!.id };
  const preview = await invoke(op);
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockImplementationOnce(async () => {
    f.account = "another";
    return true;
  });
  expect((await invoke(op, preview.version)).result).toBe("command_conflict");
  expect(f.revokeSession).not.toHaveBeenCalled();
  expect((await invoke({ kind: "sessions" }, undefined, true)).result).toBe("human_only");
});
it("keeps previews across unrelated reads but invalidates references on re-login to the same account", async () => {
  const { invoke } = windowFixture();
  const sessions = await invoke({ kind: "sessions" });
  const id = sessions.resources![0]!.id;
  const op = { kind: "revoke-session" as const, id };
  const preview = await invoke(op);
  await invoke({ kind: "account-status" });
  expect((await invoke(op)).version).toBe(preview.version);
  f.sessionId = "new-login";
  expect((await invoke(op, preview.version)).result).toBe("command_conflict");
  expect(f.revokeSession).not.toHaveBeenCalled();
  const next = await invoke({ kind: "sessions" });
  expect(next.resources![0]!.id).not.toBe(id);
  expect(JSON.stringify(next)).not.toMatch(/new-login|sample-account/);
});
it("does not return private rows or redirect to an old sign-in after a session changes in flight", async () => {
  const { invoke } = windowFixture();
  f.listSessions.mockImplementationOnce(async () => {
    f.sessionId = "another-login";
    return [{ id: "private", deviceName: "private", clientKind: "mobile", isCurrent: false }];
  });
  expect(await invoke({ kind: "sessions" })).toEqual({ result: "command_conflict" });
  const op = { kind: "link" as const, provider: "github" as const };
  f.listIdentities.mockResolvedValue({ identities: [] });
  const preview = await invoke(op);
  f.startOAuthLink.mockImplementationOnce(async () => {
    f.sessionId = "third-login";
    return { authorizeUrl: "https://example.invalid/private" };
  });
  expect(await invoke(op, preview.version)).toEqual({ result: "command_conflict" });
  expect(f.startOAuthLink).toHaveBeenCalledTimes(1);
});
it("requires confirmation and checks the account readback for email preferences", async () => {
  const { invoke, confirm } = windowFixture();
  f.getAccountPreferences.mockResolvedValue({ emailSecurityAlerts: true, emailTaskDigest: false });
  f.updateAccountPreferences.mockResolvedValue({ emailSecurityAlerts: false, emailTaskDigest: false });
  expect((await invoke({ kind: "email", digest: true })).result).toBe("unsupported");
  const op = { kind: "email" as const, security: false };
  const preview = await invoke(op);
  confirm.mockResolvedValueOnce(false);
  expect((await invoke(op, preview.version)).result).toBe("cancelled");
  expect(f.updateAccountPreferences).not.toHaveBeenCalled();
  expect((await invoke(op, preview.version)).result).toBe("applied");
  expect(f.updateAccountPreferences).toHaveBeenCalledTimes(1);
});
it("keeps browser subscription keys private, checks permission, then verifies the registered device", async () => {
  const { invoke, confirm } = windowFixture();
  const request = vi.fn(async () => "granted");
  const subscription = {
    endpoint: "https://private-endpoint.invalid",
    getKey: () => new Uint8Array([4, 3, 2, 1]).buffer,
  };
  const subscribe = vi.fn(async () => subscription);
  vi.stubGlobal("window", { PushManager: {} });
  vi.stubGlobal("Notification", { permission: "default", requestPermission: request });
  vi.stubGlobal("navigator", {
    platform: "Test browser",
    serviceWorker: {
      getRegistration: async () => ({ active: {}, pushManager: { subscribe, getSubscription: async () => null } }),
    },
  });
  try {
    f.getPushVapidKey.mockResolvedValue({ configured: true, publicKey: "AQIDBA" });
    f.registerPushSubscription.mockResolvedValue({ ok: true, id: "private-id" });
    f.listPushSubscriptions.mockResolvedValue([{ id: "private-id", platform: "web", deviceLabel: "Test browser" }]);
    const op = { kind: "push-enable" as const };
    const preview = await invoke(op);
    expect(preview.result).toBe("preview");
    expect(request).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(false);
    expect((await invoke(op, preview.version)).result).toBe("cancelled");
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValueOnce("denied");
    expect((await invoke(op, preview.version)).result).toBe("cancelled");
    expect(subscribe).not.toHaveBeenCalled();
    const ok = await invoke(op, (await invoke(op)).version);
    expect(ok.result).toBe("applied");
    expect(f.registerPushSubscription).toHaveBeenCalledOnce();
    expect(JSON.stringify([ok, preview])).not.toMatch(/private-|token-value|AQIDBA|BAMCAQ/);
    request.mockImplementationOnce(async () => {
      f.account = "changed";
      return "granted";
    });
    expect((await invoke(op, (await invoke(op)).version)).result).toBe("command_conflict");
    expect(f.registerPushSubscription).toHaveBeenCalledOnce();
    expect((await invoke(op, undefined, true)).result).toBe("human_only");
  } finally {
    vi.unstubAllGlobals();
  }
});
it("checks the test recipient list after confirmation and reports only the accepted dispatch count", async () => {
  const { invoke, confirm } = windowFixture();
  const op = { kind: "push-test" as const };
  f.listPushSubscriptions.mockResolvedValue([]);
  expect((await invoke(op)).result).toBe("unsupported");
  const item = { id: "private-id", endpointOrigin: "https://example.invalid", deviceLabel: "Device", platform: "web" };
  f.listPushSubscriptions.mockResolvedValue([item]);
  const preview = await invoke(op);
  expect(JSON.stringify(preview)).not.toMatch(/private-id|example.invalid/);
  confirm.mockImplementationOnce(async () => {
    f.listPushSubscriptions.mockResolvedValue([{ ...item, id: "another" }]);
    return true;
  });
  expect((await invoke(op, preview.version)).result).toBe("command_conflict");
  expect(f.dispatchPushNotification).not.toHaveBeenCalled();
  f.dispatchPushNotification.mockResolvedValue({ ok: true, sentPush: 1, pruned: 0, sentEmail: false });
  const result = await invoke(op, (await invoke(op)).version);
  expect(result.resources?.[0]).toMatchObject({ id: "dispatched", value: "1" });
  expect(f.dispatchPushNotification).toHaveBeenCalledTimes(1);
  expect((await invoke(op, undefined, true)).result).toBe("human_only");
});

it("separates Nightly download consent from upload consent and rejects stale choices", async () => {
  const { invoke, confirm } = windowFixture();
  const pull = { kind: "cloud-sync" as const, mode: "pull" as const };
  const preview = await invoke(pull);
  expect(preview.sync).toBe("confirmation_required");
  expect((await invoke(pull, preview.version)).result).toBe("human_only");
  expect(confirm).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  f.run.mockResolvedValue({ conflicts: [], pulled: 1, pushed: 0 });
  expect((await invoke(pull, preview.version, false, true)).result).toBe("applied");
  expect(f.state.syncEnabled).toBe(true);
  expect(f.state.pushEnabled).toBe(false);
  const push = { kind: "cloud-sync" as const, mode: "twoWay" as const };
  expect((await invoke(push)).result).toBe("command_conflict");
  f.state.lastSyncedAt = Date.now();
  const old = await invoke(push);
  confirm.mockImplementationOnce(async () => {
    f.state.cursor++;
    return true;
  });
  expect((await invoke(push, old.version, false, true)).result).toBe("command_conflict");
  expect(f.state.pushEnabled).toBe(false);
});
