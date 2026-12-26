import { type HostClient, HostRequestError } from "@ramulus/client";
import type { AuthSessionEvent, AuthSessionView, HostCredential, Snapshot } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  type CliIo,
  runAgentsAccountsCommand,
  runAgentsLoginCommand,
  runAgentsLogoutCommand,
  runAgentsSwitchAccountCommand,
  runVaultCommand,
} from "./agents-auth-vault.ts";

function makeIo(stdin = ""): { io: CliIo; logs: string[]; errors: string[]; exitCode: () => number } {
  const logs: string[] = [];
  const errors: string[] = [];
  let code = 0;
  return {
    logs,
    errors,
    exitCode: () => code,
    io: {
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
      readStdin: async () => stdin,
      setExitCode: (c) => {
        code = c;
      },
    },
  };
}

function fakeSnapshot(): Snapshot {
  return {
    seq: 1,
    host: {
      id: "h1",
      dataEpoch: "e1",
      instanceId: "i1",
      name: "Local",
      kind: "local",
      status: "online",
      version: "0.1.0",
    },
    executors: [
      {
        id: "codex",
        name: "Codex",
        kind: "external",
        protocol: "App Server",
        capabilities: {
          permissionRequests: true,
          permissionModes: ["ask", "auto"],
          questions: true,
          plans: true,
          cancel: true,
          steer: true,
          resume: true,
          fork: true,
          modelCatalog: true,
        },
        readiness: {
          status: "ready",
          version: "0.172.0",
          binary: "/usr/local/bin/codex",
          message: null,
          loginCommand: "codex login",
          models: [],
        },
        auth: {
          topology: "single-account",
          state: "authenticated",
          activeAccountId: "acct-1",
          accounts: [
            {
              id: "acct-1",
              provider: "openai",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              displayName: "Alice",
              email: "alice@example.com",
              orgOrWorkspace: null,
              plan: "Pro",
              endpoint: null,
              expiresAt: null,
              isActive: true,
              rateLimits: {
                ordinaryUsageAllowed: true,
                spendControlReached: false,
                updatedAt: 1,
                windows: [
                  { id: "5h", label: "5h", usedPercent: 42, resetsAt: null },
                  { id: "7d", label: "7d", usedPercent: 18, resetsAt: null },
                ],
              },
            },
          ],
          methods: [
            {
              id: "chatgpt_device",
              label: "Device Code",
              description: "Sign in with a one-time code",
              channel: "protocol_device_code",
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: true,
              fields: [],
            },
          ],
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          manualCommand: "codex login",
          lastCheckedAt: 1,
        },
      },
    ],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
    schedules: [],
    runs: [],
    companions: [],
    primaryCompanionId: null,
    vaultCredentials: [],
    agentProfiles: [],
    executorBindings: [],
  };
}

describe("CLI agents accounts, agents login, and vault commands", () => {
  it("keeps legacy acknowledgements distinct from native confirmations and contradictions", async () => {
    const client = {
      agentAuth: {
        switchAccount: vi
          .fn()
          .mockResolvedValueOnce({ ok: true })
          .mockResolvedValueOnce({ ok: true, readback: "mismatch" }),
        logout: vi.fn().mockResolvedValueOnce({ ok: true, readback: "observed" }),
      },
    } as unknown as HostClient;
    const legacy = makeIo();
    await runAgentsSwitchAccountCommand(["codex", "new", "--json"], client, legacy.io);
    expect(JSON.parse(legacy.logs[0]!)).toEqual({ ok: true, readback: "unknown" });
    const changed = makeIo();
    await runAgentsSwitchAccountCommand(["codex", "new"], client, changed.io);
    expect(changed.exitCode()).toBe(1);
    expect(changed.errors).toHaveLength(1);
    expect(changed.logs).toEqual([]);
    const logout = makeIo();
    await runAgentsLogoutCommand(["codex", "--json"], client, logout.io);
    expect(JSON.parse(logout.logs[0]!)).toEqual({ ok: true, readback: "observed" });
  });
  it("prints accounts in text and JSON formats", async () => {
    const client = { snapshot: vi.fn(async () => fakeSnapshot()) } as unknown as HostClient;

    const text = makeIo();
    await runAgentsAccountsCommand([], client, text.io);
    expect(text.logs.join("\n")).toContain("Alice (Pro)");
    expect(text.logs.join("\n")).toContain("5h 42%");

    const json = makeIo();
    await runAgentsAccountsCommand(["codex", "--json"], client, json.io);
    const parsed = JSON.parse(json.logs.join("\n")) as Array<{ executor: string; authState: string }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ executor: "codex", authState: "authenticated" });
  });

  it("uses the advertised local Magpie URL and keeps optional Factory login input out of the report", async () => {
    const snapshot = fakeSnapshot();
    const exec = snapshot.executors[0]!;
    exec.id = "factory-droid";
    const baseUrl = "http://127.0.0.1:3425/v1";
    exec.auth!.methods = [
      {
        id: "magpie_gateway",
        description: "Use local models",
        label: "Magpie",
        provider: "magpie",
        channel: "api_key",
        recommendedForLocal: false,
        recommendedForRemote: false,
        remoteCompatible: true,
        fields: [
          { key: "baseUrl", kind: "url", label: "URL", required: true, defaultValue: baseUrl },
          { key: "factoryApiKey", kind: "secret", label: "Factory", required: false },
        ],
      },
    ];
    const start = vi.fn(async () => ({ state: "succeeded", requiresLogin: true, modelCount: 3 }));
    const client = { snapshot: async () => snapshot, agentAuth: { start } } as unknown as HostClient;
    const out = makeIo("fk-fixture-secret");
    const args = ["factory-droid", "--method", "magpie_gateway"];
    await runAgentsLoginCommand(args, client, out.io);
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ inputs: { baseUrl } }));
    await runAgentsLoginCommand([...args, "--secret-stdin"], client, out.io);
    expect(start).toHaveBeenLastCalledWith(
      expect.objectContaining({ inputs: { baseUrl, factoryApiKey: "fk-fixture-secret" } }),
    );
    expect(out.logs.join(" ")).toContain("Factory Droid");
    expect(out.logs.join(" ")).not.toContain("fk-fixture-secret");
  });

  it("resumes an interrupted device login by session ID without creating another session or replaying a terminal code", async () => {
    const current = {
      executor: "codex",
      id: "auth-resume",
      deviceCode: { verificationUrl: "https://example.invalid", userCode: "private-device-code" },
      state: "awaiting_device_code",
    };
    const get = vi
      .fn()
      .mockResolvedValueOnce(current)
      .mockResolvedValue({ ...current, state: "succeeded" });
    const auth = {
      get,
      start: vi.fn(),
      events: vi.fn(async function* (): AsyncGenerator<AuthSessionEvent> {
        yield { type: "auth.state", session: current as AuthSessionView };
        throw new Error("stream interrupted");
      }),
    };
    const client = { agentAuth: auth } as unknown as HostClient;
    const first = makeIo();
    await runAgentsLoginCommand(["codex", "--resume", current.id], client, first.io);
    expect(get).toHaveBeenCalledTimes(2);
    expect(first.exitCode()).toBe(0);
    const second = makeIo();
    await runAgentsLoginCommand(["codex", "--resume", current.id], client, second.io);
    expect(second.logs.join(" ")).not.toContain("private-device-code");
    expect(auth.start).not.toHaveBeenCalled();
    expect(auth.events).toHaveBeenCalledTimes(1);
    await expect(runAgentsLoginCommand(["claude", "--resume", current.id], client, second.io)).rejects.toThrow();
  });

  it("streams device code auth session events until succeeded", async () => {
    const initial: AuthSessionView = {
      id: "auth-1",
      executor: "codex",
      profileId: null,
      methodId: "chatgpt_device",
      channel: "protocol_device_code",
      state: "awaiting_device_code",
      browserUrl: null,
      deviceCode: { verificationUrl: "https://auth.example.invalid/device", userCode: "ABCD-1234", expiresAt: null },
      detectedAssist: null,
      account: null,
      modelCount: null,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const done: AuthSessionView = {
      ...initial,
      state: "succeeded",
      account: {
        id: "a1",
        provider: "openai",
        source: "native_store",
        authKind: "subscription_oauth",
        status: "active",
        email: "alice@example.com",
        displayName: "Alice",
        orgOrWorkspace: null,
        plan: "Pro",
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
      modelCount: 5,
    };
    const client = {
      snapshot: vi.fn(async () => fakeSnapshot()),
      agentAuth: {
        start: vi.fn(async () => initial),
        async *events(): AsyncGenerator<AuthSessionEvent> {
          yield { type: "auth.state", session: done };
        },
        cancel: vi.fn(),
      },
    } as unknown as HostClient;

    const prevLocale = process.env.RAMULUS_LOCALE;
    process.env.RAMULUS_LOCALE = "en";
    try {
      const out = makeIo();
      await runAgentsLoginCommand(["codex"], client, out.io);
      expect(out.logs.join("\n")).toContain("ABCD-1234");
      expect(out.logs.join("\n")).toContain("signed in");
      expect(out.exitCode()).toBe(0);

      process.env.RAMULUS_LOCALE = "zh-CN";
      const outZh = makeIo();
      await runAgentsLoginCommand(["codex"], client, outZh.io);
      expect(outZh.logs.join("\n")).toContain("登录成功");
      expect(outZh.exitCode()).toBe(0);
    } finally {
      if (prevLocale === undefined) delete process.env.RAMULUS_LOCALE;
      else process.env.RAMULUS_LOCALE = prevLocale;
    }
  });

  it("reads vault secrets strictly from stdin, never echoes plaintext, and surfaces 409 credential_in_use", async () => {
    const secret = "sk-live-never-echo-this-secret-9999";
    const created: HostCredential = {
      id: "cred-1",
      label: "Primary Key",
      kind: "api_key",
      provider: "openai",
      hint: "sk-l…9999",
      baseUrl: null,
      region: null,
      headerNames: [],
      verifyStatus: "unverified",
      lastVerifiedAt: null,
      lastVerifyError: null,
      usedBy: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const remove = vi.fn(async (_id: string, opts?: { force?: boolean }) => {
      if (!opts?.force) {
        throw new HostRequestError(409, "credential_in_use", "in use", [
          { kind: "executor", id: "codex", label: "codex 默认" },
        ]);
      }
    });
    const client = {
      vault: {
        create: vi.fn(async () => created),
        remove,
      },
    } as unknown as HostClient;

    // Rejects plaintext secret in argv
    const bad = makeIo();
    await expect(
      runVaultCommand(["add", "--label", "Bad", "--provider", "openai", "--secret", secret], client, bad.io),
    ).rejects.toThrow("--secret-stdin");

    // Reads from stdin & prints only redacted hint
    const ok = makeIo(`${secret}\n`);
    await runVaultCommand(["add", "--label", "Primary Key", "--provider", "openai", "--secret-stdin"], client, ok.io);
    expect(client.vault?.create).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Primary Key", provider: "openai", secrets: { apiKey: secret } }),
    );
    expect(ok.logs.join("\n")).toContain("sk-l…9999");
    expect(ok.logs.join("\n")).not.toContain(secret);

    // 409 credential_in_use prints refs & sets exitCode=1; --force succeeds
    const blocked = makeIo();
    await runVaultCommand(["remove", "cred-1"], client, blocked.io);
    expect(blocked.exitCode()).toBe(1);
    expect(blocked.errors.join("\n")).toContain("codex 默认");

    const forced = makeIo();
    await runVaultCommand(["remove", "cred-1", "--force"], client, forced.io);
    expect(forced.exitCode()).toBe(0);
    expect(remove).toHaveBeenLastCalledWith("cred-1", { force: true });
  });
});
