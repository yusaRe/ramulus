import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { redact } from "@ramulus/agents";
import { createHostClient } from "@ramulus/client";
import {
  AccountVaultRoutes,
  AuthSessionRoutes,
  ConnectivityRoutes,
  deviceProofPayload,
  type HostInvitation,
  Routes,
} from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { profileLaunchConfig } from "./agents/profiles.ts";
import { buildAllowlistedPtyArgs, validateTerminalAuthArgs } from "./application/agents/auth-service.ts";
import { prepareWork } from "./application/agents/dispatch.ts";
import { executeCommand } from "./application/commands.ts";
import { createHost } from "./host.ts";
import { createApp } from "./server.ts";
import { createControlledAdapter, fullCaps } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function startFixture(
  opts: { env?: NodeJS.ProcessEnv; adapter?: ReturnType<typeof createControlledAdapter> } = {},
) {
  const home = mkdtempSync(join(tmpdir(), "ramulus-auth-vault-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const adapter = opts.adapter ?? createControlledAdapter("codex");
  const env = { PATH: "", HOME: home, ...opts.env };
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Auth Vault Fixture",
    },
    {
      adapters: [adapter],
      probeOnStart: false,
      routes: [{ kind: "lan", origin: "https://host.invalid" }],
      env,
    },
  );
  cleanup.push(() => host.close());
  await host.executors.refresh();

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  cleanup.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;
  const operator = {
    authorization: `Ramulus-Host ${host.token}`,
    "content-type": "application/json",
  };
  const wsId = host.repo.workspaces()[0]?.id;
  if (!wsId) throw new Error("Missing workspace");
  return { home, host, adapter, origin, operator, wsId };
}

async function redeemDevice(
  devices: ReturnType<typeof createHost>["devices"],
  invite: HostInvitation | null,
  name: string,
): Promise<string> {
  if (!invite) throw new Error("Missing invite");
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected Ed25519 key pair");
  const input = {
    id: invite.id,
    code: invite.code,
    name,
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  const proof = Buffer.from(
    await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
  ).toString("base64url");
  const grant = devices.redeem({ ...input, proof }, false);
  if (!grant) throw new Error("Failed to redeem invite");
  return input.deviceToken;
}

describe("SecretVault, Isolated Profiles, AuthResolver, and AuthService", () => {
  it("keeps the default catalog during workspace edits and metadata checks, invalidating only its launch configuration", async () => {
    const h = await startFixture();
    const { host } = h;
    const initial = host.executors.info("codex");
    const bind = (scope: Record<string, string>) =>
      fetch(h.origin + AccountVaultRoutes.bindings, {
        method: "POST",
        headers: h.operator,
        body: JSON.stringify({ executor: "codex", scope, target: { kind: "native_default" } }),
      });
    expect((await bind({ kind: "workspace", workspaceId: h.wsId })).status).toBe(200);
    expect(host.executors.info("codex")).toBe(initial);
    expect((await bind({ kind: "executor_default" })).status).toBe(200);
    expect(host.executors.info("codex")).not.toBe(initial);
    await host.executors.refreshOne("codex");
    const changed = host.executors.info("codex");
    expect((await bind({ kind: "executor_default" })).status).toBe(200);
    expect(host.executors.info("codex")).toBe(changed);

    const credential = host.vault.create({
      label: "key",
      kind: "mcp_secret",
      provider: "test",
      secrets: { token: "fixture" },
    });
    const rotated = host.vault.update(credential.id, { secrets: { token: "rotated" } });
    expect(rotated.configRevision).toBeTruthy();
    await host.vault.verify(credential.id);
    expect(host.vault.update(credential.id, { label: "renamed" }).configRevision).toBe(rotated.configRevision);
    const profile = await host.profiles.create({
      executor: "codex",
      mode: "managed",
      name: "First",
      cloneBaseConfig: false,
    });
    const edited = host.profiles.update(profile.id, { envOverrides: { CONFIG: "other" } });
    expect(edited.configRevision).toBeTruthy();
    expect(host.profiles.update(profile.id, { name: "Renamed" }).configRevision).toBe(edited.configRevision);
  });

  it("encrypts credentials at rest, registers redaction, verifies live endpoints, and never leaks plaintext", async () => {
    const mockProvider = createServer((req, res) => {
      if (req.url === "/v1/models" && req.headers.authorization === "Bearer sk-super-secret-value-99999") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "codex/gpt-6-luna" }] }));
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    mockProvider.listen(0, "127.0.0.1");
    cleanup.push(() => {
      const closed = once(mockProvider, "close");
      mockProvider.close();
      return closed;
    });
    await once(mockProvider, "listening");
    const mockAddr = mockProvider.address();
    if (!mockAddr || typeof mockAddr === "string") throw new Error("Missing mock address");
    const baseUrl = `http://127.0.0.1:${mockAddr.port}/v1`;

    const h = await startFixture();
    const secret = "sk-super-secret-value-99999";

    const createRes = await fetch(h.origin + AccountVaultRoutes.vaultCredentials, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        label: "Mock Gateway",
        provider: "openai-compatible",
        kind: "api_key",
        secrets: { apiKey: secret },
        baseUrl,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; hint: string };
    expect(created.hint).not.toContain("super-secret");

    // Plaintext secret is never stored in vault.enc or snapshot or logs
    const encRaw = readFileSync(join(h.host.config.dataDir, "vault.enc"), "utf8");
    expect(encRaw).not.toContain(secret);
    const snapRes = await fetch(h.origin + Routes.snapshot, { headers: { authorization: `Bearer ${h.host.token}` } });
    const snapText = await snapRes.text();
    expect(snapText).not.toContain(secret);
    expect(redact(`Error: failed with token ${secret} in header`)).not.toContain(secret);

    // Live verify succeeds against local mock server
    const verifyRes = await fetch(h.origin + AccountVaultRoutes.vaultVerify(created.id), {
      method: "POST",
      headers: h.operator,
    });
    expect(verifyRes.status).toBe(200);
    const verified = (await verifyRes.json()) as { ok: boolean; models: string[] };
    expect(verified.ok).toBe(true);
    expect(verified.models).toContain("codex/gpt-6-luna");

    // Bind credential to codex executor default and verify usedBy reflects it both via REST and live SSE vault.updated
    const vaultEvents: Array<Array<{ id: string; usedBy: Array<{ kind: string; id: string }> }>> = [];
    const unsubscribe = h.host.repo.subscribe((ev) => {
      if (ev.type === "vault.updated") vaultEvents.push(ev.credentials);
    });
    cleanup.push(unsubscribe);

    const bindRes = await fetch(h.origin + AccountVaultRoutes.bindings, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "host_credential", credentialId: created.id },
      }),
    });
    expect(bindRes.status).toBe(200);
    const lastVaultEvent = vaultEvents.at(-1);
    expect(lastVaultEvent?.find((c) => c.id === created.id)?.usedBy.some((u) => u.kind === "executor")).toBe(true);

    const listRes = await fetch(h.origin + AccountVaultRoutes.vaultCredentials, { headers: h.operator });
    const items = (await listRes.json()) as Array<{ id: string; usedBy: unknown[] }>;
    expect(items.find((i) => i.id === created.id)?.usedBy.length).toBeGreaterThan(0);

    // Deleting credential while bound returns 409 credential_in_use with usedBy refs
    const conflictRes = await fetch(h.origin + AccountVaultRoutes.vaultCredential(created.id), {
      method: "DELETE",
      headers: h.operator,
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { error: { code: string }; usedBy: Array<{ kind: string }> };
    expect(conflictBody.error.code).toBe("credential_in_use");
    expect(conflictBody.usedBy.some((u) => u.kind === "executor")).toBe(true);

    // Deleting credential with ?force=true detaches bindings cleanly
    const delRes = await fetch(`${h.origin}${AccountVaultRoutes.vaultCredential(created.id)}?force=true`, {
      method: "DELETE",
      headers: h.operator,
    });
    expect(delRes.status).toBe(200);
    expect(h.host.repo.executorBindings()).toHaveLength(0);
  });

  it("creates isolated profiles with 0o700 + cloneBaseConfig (excluding auth/sessions) and preserves mounted external dirs on delete", async () => {
    const h = await startFixture();
    // Seed a realistic ~/.codex native dir containing config + MCP + secrets + sessions
    const nativeCodex = join(h.home, ".codex");
    mkdirSync(join(nativeCodex, "sessions"), { recursive: true });
    writeFileSync(join(nativeCodex, "config.toml"), 'model = "gpt-5"\n');
    writeFileSync(join(nativeCodex, "auth.json"), JSON.stringify({ access_token: "TOP_SECRET_OAUTH" }));
    writeFileSync(join(nativeCodex, "sessions", "old.jsonl"), "{}\n");

    const createManaged = await fetch(h.origin + AccountVaultRoutes.profiles, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        mode: "managed",
        executor: "codex",
        name: "Work Profile",
        cloneBaseConfig: true,
      }),
    });
    expect(createManaged.status).toBe(201);
    const managed = (await createManaged.json()) as { id: string; directory: string };
    expect(statSync(managed.directory).mode & 0o777).toBe(0o700);
    // Non-secret config cloned
    expect(existsSync(join(managed.directory, "config.toml"))).toBe(true);
    // Auth & sessions strictly excluded!
    expect(existsSync(join(managed.directory, "auth.json"))).toBe(false);
    expect(existsSync(join(managed.directory, "sessions"))).toBe(false);
    const client = createHostClient({ baseUrl: h.origin, token: h.host.token });
    await expect(client.profiles!.probe(managed.id)).resolves.toEqual({ state: "unknown", account: null });

    // Mount an external directory and verify deleting the profile NEVER deletes files on disk
    const externalDir = join(h.home, "my-external-codex");
    mkdirSync(externalDir, { recursive: true });
    const marker = join(externalDir, "keep-me.toml");
    writeFileSync(marker, "safe = true\n");

    const createMounted = await fetch(h.origin + AccountVaultRoutes.profiles, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        mode: "external",
        executor: "codex",
        name: "External Mount",
        directory: externalDir,
      }),
    });
    expect(createMounted.status).toBe(201);
    const mounted = (await createMounted.json()) as { id: string };

    const delMounted = await fetch(h.origin + AccountVaultRoutes.profile(mounted.id), {
      method: "DELETE",
      headers: h.operator,
    });
    expect(delMounted.status).toBe(200);
    expect(existsSync(marker)).toBe(true);

    // Deleting managed profile cleans up its managed directory
    const delManaged = await fetch(h.origin + AccountVaultRoutes.profile(managed.id), {
      method: "DELETE",
      headers: h.operator,
    });
    expect(delManaged.status).toBe(200);
    expect(existsSync(managed.directory)).toBe(false);
  });

  it("separates Antigravity profiles from each other, inherited API keys and the native keyring", async () => {
    const { host, home } = await startFixture({ adapter: createControlledAdapter("agy") });
    const native = join(home, ".gemini", "antigravity-cli");
    mkdirSync(native, { recursive: true });
    const original = JSON.stringify({ modelProvider: "gemini", theme: "system", apiKey: "synthetic" });
    writeFileSync(join(native, "settings.json"), original);
    for (const name of ["Work", "Personal"]) {
      const profile = await host.profiles.create({ mode: "managed", executor: "agy", name, cloneBaseConfig: true });
      const launch = profileLaunchConfig(profile);
      const dataDir = join(profile.directory, "antigravity-cli");
      expect(launch.env).toMatchObject({
        AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
        ANTIGRAVITY_APP_DATA_DIR: dataDir,
        GEMINI_API_KEY: "",
        GOOGLE_API_KEY: "",
      });
      expect(launch.extraArgs).toEqual(["--gemini-dir", profile.directory, "--app-data-dir", "antigravity-cli"]);
      expect(JSON.parse(readFileSync(join(dataDir, "settings.json"), "utf8"))).toEqual({ theme: "system" });
    }
    expect(new Set(host.profiles.list("agy").map((p) => p.directory)).size).toBe(2);
    expect(readFileSync(join(native, "settings.json"), "utf8")).toBe(original);
  });

  it("checks the exact signed-in profile after CLI success, including a concurrent older probe and an empty second profile", async () => {
    const adapter = createControlledAdapter("codex");
    let release!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    let firstPath = "";
    let secondState: "unknown" | "unauthenticated" = "unauthenticated";
    adapter.auth = {
      startProtocolLogin: async () => ({
        browserUrl: null,
        deviceCode: null,
        completed: Promise.resolve({ success: true, error: null }),
        cancel: async () => {},
      }),
      async probeProfile(env) {
        if (++calls === 1) {
          await firstRead;
          return { state: "unauthenticated", account: null };
        }
        if (env.CODEX_HOME !== firstPath) return { state: secondState, account: null };
        return {
          state: "authenticated",
          account: {
            id: "alice",
            provider: "openai",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: "alice@example.org",
            displayName: null,
            orgOrWorkspace: null,
            plan: null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
        };
      },
    };
    const nativeProbe = adapter.probe.bind(adapter);
    adapter.probe = async (...args) => ({ ...(await nativeProbe(...args)), status: "needs-login" });
    const { host, origin, wsId } = await startFixture({ adapter });
    const client = createHostClient({ baseUrl: origin, token: host.token });
    const input = { executor: "codex", mode: "managed" as const, cloneBaseConfig: false, name: "Work" };
    const first = await client.profiles!.create(input);
    const second = await client.profiles!.create(input);
    firstPath = first.directory;
    const previous = host.profiles.probe(first.id);
    const login = async (profileId: string) => {
      const auth = client.agentAuth!;
      const session = await auth.start({ executor: "codex", methodId: "chatgpt_oauth", profileId });
      const signal = AbortSignal.timeout(5000);
      for await (const ev of auth.events(session.id, signal)) {
        if (ev.type === "auth.state" && ["succeeded", "failed"].includes(ev.session.state)) return ev.session;
      }
      throw new Error("missing auth session result");
    };
    await expect(login(first.id)).resolves.toMatchObject({
      state: "succeeded",
      account: { email: "alice@example.org" },
    });
    release();
    await expect(previous).rejects.toMatchObject({ code: "profile_changed" });
    await expect(login(second.id)).resolves.toMatchObject({ state: "failed", profileId: second.id, account: null });
    secondState = "unknown";
    await expect(login(second.id)).resolves.toMatchObject({ state: "failed", profileId: second.id, account: null });
    const send = (profileId?: string) =>
      prepareWork(host, {
        type: "agent.create",
        workspaceId: wsId,
        executor: "codex",
        permissionMode: "ask",
        text: "test",
        mentions: [],
        parentId: null,
        model: null,
        effort: null,
        commandId: "qa-verified-login",
        ...(profileId ? { authBindingOverride: { kind: "isolated_profile" as const, profileId } } : {}),
      });
    expect(() => send()).toThrow(/unavailable/);
    expect(() => send(second.id)).toThrow(/unavailable/);
    expect(() => send(first.id)).not.toThrow();
    expect(host.profiles.get(first.id)?.lastAccountSummary?.email).toBe("alice@example.org");
    expect(host.profiles.get(second.id)?.lastAccountSummary).toBeNull();
    expect(host.repo.executorBindings("codex")).toEqual([]);
  });

  it("shares an isolated profile probe across callers and rejects results for a removed profile", async () => {
    const adapter = createControlledAdapter("codex");
    let nativeProbes = 0;
    let probeSignal: AbortSignal | undefined;
    let finish!: () => void;
    let pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    adapter.auth = {
      async probeProfile(_env, _args, signal) {
        nativeProbes++;
        probeSignal = signal;
        await pending;
        return { state: "authenticated", account: null };
      },
    };
    const { host } = await startFixture({ adapter });
    const profile = await host.profiles.create({
      executor: "codex",
      name: "Concurrent profile",
      mode: "managed",
      cloneBaseConfig: false,
    });

    const firstCaller = new AbortController();
    const aborting = host.profiles.probe(profile.id, firstCaller.signal);
    const staying = host.profiles.probe(profile.id);
    expect(nativeProbes).toBe(1);
    firstCaller.abort();
    await expect(aborting).rejects.toThrow();
    expect(probeSignal?.aborted).toBe(false);
    finish();
    await expect(staying).resolves.toEqual({ state: "authenticated", account: null });

    pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const removing = host.profiles.probe(profile.id);
    expect(nativeProbes).toBe(2);
    await host.profiles.remove(profile.id);
    finish();
    await expect(removing).rejects.toMatchObject({ status: 404 });
    expect(host.repo.agentProfile(profile.id)).toBeNull();
  });

  it("refreshes warm snapshots across native account switches without changing the model catalog", async () => {
    const adapter = createControlledAdapter("codex");
    let selected = "first";
    const probe = adapter.probe.bind(adapter);
    adapter.probe = async (...args) => ({
      ...(await probe(...args)),
      auth: {
        topology: "single-account",
        state: "authenticated",
        activeAccountId: selected,
        canSwitchAccount: true,
        canLogout: true,
        supportsIsolatedProfiles: true,
        manualCommand: null,
        methods: [],
        lastCheckedAt: 100,
        accounts: [
          {
            id: selected,
            provider: "openai",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: null,
            displayName: null,
            orgOrWorkspace: null,
            plan: null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
        ],
      },
    });
    adapter.auth = {
      switchAccount: async ({ accountId }) => {
        selected = accountId;
      },
    };
    const h = await startFixture({ adapter });
    const client = createHostClient({ baseUrl: h.origin, token: h.host.token });
    const read = async () => (await client.snapshot()).executors.find((e) => e.id === "codex")?.auth?.activeAccountId;
    expect(await read()).toBe("first");
    const pinned = () =>
      h.host.authResolver.resolveForTarget(
        {
          workspaceId: "example",
          executor: "codex",
          authBindingOverride: { kind: "native_account", accountId: "first" },
        },
        null,
      );
    expect(pinned().resolvedTargetKey).toBe("native:first");
    expect((await client.agentAuth!.switchAccount("codex", { accountId: "second" })).readback).toBe("observed");
    expect(await read()).toBe("second");
    expect(pinned).toThrow(/native account/);
    await client.agentAuth!.switchAccount("codex", { accountId: "first" });
    expect(await read()).toBe("first");
    let logoutCalls = 0;
    adapter.auth = {
      switchAccount: async () => {},
      logout: async () => {
        logoutCalls++;
      },
    };
    for (const body of ['{"accountId":', '{"acountId":"first"}', '{"accountId":"  "}', "null"]) {
      const res = await fetch(h.origin + AccountVaultRoutes.executorAccountLogout("codex"), {
        method: "POST",
        headers: h.operator,
        body,
      });
      expect(res.status).toBe(400);
    }
    expect(logoutCalls).toBe(0);
    expect((await client.agentAuth!.switchAccount("codex", { accountId: "second" })).readback).toBe("mismatch");
    expect((await client.agentAuth!.logout("codex")).readback).toBe("mismatch");
    expect(logoutCalls).toBe(1);
    const profile = await client.profiles!.create({
      executor: "codex",
      mode: "managed",
      name: "test",
      cloneBaseConfig: false,
    });
    expect(
      (await client.agentAuth!.switchAccount("codex", { accountId: "first", profileId: profile.id })).readback,
    ).toBe("unknown");
    adapter.auth.probeProfile = async () => ({ state: "unauthenticated", account: null });
    expect((await client.agentAuth!.logout("codex", null, null, profile.id)).readback).toBe("observed");
    adapter.auth.logout = async () => {
      h.host.profiles.update(profile.id, { envOverrides: { EXAMPLE_SETTING: "new" } });
    };
    expect((await client.agentAuth!.logout("codex", null, null, profile.id)).readback).toBe("unknown");
    expect(await read()).toBe("first");
  });

  it("ignores a late device approval after cancellation without replacing the new sign-in", async () => {
    const adapter = createControlledAdapter("codex");
    const approvals: (() => void)[] = [];
    let cancellations = 0;
    adapter.auth = {
      startProtocolLogin: async () => ({
        browserUrl: null,
        deviceCode: { verificationUrl: "https://example.invalid/device", userCode: "TEST-0000", expiresAt: null },
        completed: new Promise((resolve) => {
          approvals.push(() => resolve({ success: true, error: null }));
        }),
        cancel: async () => {
          cancellations++;
        },
      }),
    };
    const { host } = await startFixture({ adapter });
    const auth = host.authService;
    const start = () => auth.start({ executor: "codex", methodId: "chatgpt_device_code" });
    const first = await start();
    await auth.cancel(first.id);
    const second = await start();
    expect(second.id).not.toBe(first.id);
    approvals[0]!();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(auth.get(first.id)).toMatchObject({ state: "cancelled", deviceCode: null, detectedAssist: null });
    expect(auth.pending("codex")).toMatchObject({ id: second.id, state: "awaiting_device_code" });
    await auth.cancel(first.id);
    expect(cancellations).toBe(1);
    expect(auth.pending("codex")?.id).toBe(second.id);
    await auth.cancel(second.id);
    expect(cancellations).toBe(2);
    expect(auth.pending("codex")).toBeNull();
  });

  it("enforces manage_auth on remote devices, single-flight auth sessions, and SSRF-hardened loopback callback relay", async () => {
    let cancellations = 0;
    let relayedQuery: string | null = null;
    const callbackServer = createServer((req, res) => {
      relayedQuery = req.url ?? null;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    callbackServer.listen(0, "127.0.0.1");
    cleanup.push(() => {
      const closed = once(callbackServer, "close");
      callbackServer.close();
      return closed;
    });
    await once(callbackServer, "listening");
    const cbAddr = callbackServer.address();
    if (!cbAddr || typeof cbAddr === "string") throw new Error("Missing callback address");

    const adapter = createControlledAdapter("codex");
    adapter.auth = {
      startProtocolLogin: async (req) => {
        if (req.methodId === "chatgpt_device_code") {
          return {
            browserUrl: null,
            deviceCode: { verificationUrl: "https://auth.example.com/device", userCode: "DEMO-0000", expiresAt: null },
            completed: new Promise(() => {}),
            cancel: async () => {
              cancellations++;
            },
          };
        }
        if (req.methodId === "api_key") {
          return {
            browserUrl: null,
            deviceCode: null,
            completed: Promise.resolve({ success: true, error: null }),
            cancel: async () => {},
          };
        }
        return {
          browserUrl: `https://auth.example.com/authorize?redirect_uri=${encodeURIComponent(`http://127.0.0.1:${cbAddr.port}/cb`)}`,
          deviceCode: null,
          completed: new Promise(() => {}),
          cancel: async () => {},
        };
      },
    };

    const h = await startFixture({ adapter });
    const hostHeaders = {
      "x-ramulus-host": h.host.hostId,
      "x-ramulus-epoch": h.host.identity.identity.dataEpoch,
      "content-type": "application/json",
    };

    const roToken = await redeemDevice(
      h.host.devices,
      h.host.devices.issue({
        scope: "selected_workspaces",
        capabilities: ["read", "operate"],
        workspaceIds: [h.wsId],
        relay: false,
      }),
      "Phone RO",
    );
    expect(
      (
        await fetch(h.origin + AccountVaultRoutes.vaultCredentials, {
          headers: { ...hostHeaders, authorization: `Ramulus-Device ${roToken}` },
        })
      ).status,
    ).toBe(403);

    const authToken = await redeemDevice(
      h.host.devices,
      h.host.devices.issue({
        scope: "full",
        capabilities: ["read", "admin"],
        workspaceIds: [],
        relay: false,
      }),
      "Phone Auth Admin",
    );
    const authHeaders = { ...hostHeaders, authorization: `Ramulus-Device ${authToken}` };
    expect((await fetch(h.origin + AccountVaultRoutes.vaultCredentials, { headers: authHeaders })).status).toBe(200);

    // API key AuthSession saves to Vault and finishes cleanly
    const startApiKey = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        executor: "codex",
        methodId: "api_key",
        provider: "openai",
        inputs: { apiKey: "sk-remote-test-1234567890" },
        saveToVault: true,
        vaultLabel: "Remote Key",
      }),
    });
    expect(startApiKey.status).toBe(201);
    const apiKeySession = (await startApiKey.json()) as { id: string; state: string };
    expect(apiKeySession.state).toBe("succeeded");

    const device = await h.host.authService.start({ executor: "codex", methodId: "chatgpt_device_code" });
    expect(device.deviceCode?.userCode).toBe("DEMO-0000");
    await expect(
      h.host.authService.relayCallback(device.id, `http://127.0.0.1:${cbAddr.port}/cb`),
    ).rejects.toMatchObject({ code: "invalid_callback_url" });
    expect(relayedQuery).toBeNull();
    const cancelled = await h.host.authService.cancel(device.id);
    expect(cancelled).toMatchObject({ state: "cancelled", detectedAssist: null, deviceCode: null, browserUrl: null });
    expect(cancellations).toBe(1);

    // Closing a single observer leaves the login available. Losing its initiating grant cancels it.
    const remote = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ executor: "codex", methodId: "chatgpt_device_code" }),
    });
    expect(remote.status).toBe(201);
    const remoteId = ((await remote.json()) as { id: string }).id;
    const pending = async (profile?: string) =>
      await (
        await fetch(`${h.origin}${AuthSessionRoutes.pending}?executor=codex${profile ? `&profile=${profile}` : ""}`, {
          headers: h.operator,
        })
      ).json();
    const lookup = await pending();
    expect(lookup).toMatchObject({ pending: { id: remoteId, state: "awaiting_device_code" } });
    expect(JSON.stringify(lookup)).not.toMatch(/auth.example.com|DEMO-0000|deviceCode|browserUrl/);
    expect(await pending("other")).toEqual({ pending: null });
    const stateUrl = h.origin + AuthSessionRoutes.get(remoteId);
    expect((await fetch(stateUrl, { headers: authHeaders })).status).toBe(200);
    const owner = h.host.devices.list().find((d) => d.name === "Phone Auth Admin")!;
    expect(h.host.devices.revoke(owner.id)).toBe(true);
    expect((await fetch(stateUrl, { headers: authHeaders })).status).toBe(401);
    expect(await (await fetch(stateUrl, { headers: h.operator })).json()).toMatchObject({
      state: "cancelled",
      deviceCode: null,
      detectedAssist: null,
      browserUrl: null,
    });
    expect(cancellations).toBe(2);
    expect(await pending()).toEqual({ pending: null });

    // Start active protocol OAuth session (remote loopback callback relay + single-flight lock)
    const oauthRes = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({ executor: "codex", methodId: "chatgpt_oauth" }),
    });
    expect(oauthRes.status).toBe(201);
    const oauthSession = (await oauthRes.json()) as { id: string; state: string };
    expect(oauthSession.state).toBe("awaiting_browser");

    // Single-flight lock rejects concurrent session for same executor
    const conflictRes = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({ executor: "codex", methodId: "chatgpt_oauth" }),
    });
    expect(conflictRes.status).toBe(409);

    // SSRF-hardened callback relay rejects non-loopback, privileged port, and mismatched port
    expect(
      (
        await fetch(h.origin + AuthSessionRoutes.callbackRelay(oauthSession.id), {
          method: "POST",
          headers: h.operator,
          body: JSON.stringify({ callbackUrl: "https://evil.example.com/callback?code=123" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(h.origin + AuthSessionRoutes.callbackRelay(oauthSession.id), {
          method: "POST",
          headers: h.operator,
          body: JSON.stringify({ callbackUrl: "http://127.0.0.1:22/cb?code=123" }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(h.origin + AuthSessionRoutes.callbackRelay(oauthSession.id), {
          method: "POST",
          headers: h.operator,
          body: JSON.stringify({
            callbackUrl: `http://127.0.0.1:${cbAddr.port === 19999 ? 19998 : 19999}/cb?code=123`,
          }),
        })
      ).status,
    ).toBe(400);

    // Exact captured loopback port succeeds and relays query cleanly
    const goodRelay = await fetch(h.origin + AuthSessionRoutes.callbackRelay(oauthSession.id), {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({ callbackUrl: `http://localhost:${cbAddr.port}/cb?code=ok-code&state=s1` }),
    });
    expect(goodRelay.status).toBe(200);
    expect(relayedQuery).toBe("/cb?code=ok-code&state=s1");

    // Cancel frees single-flight lock
    expect(
      (await fetch(h.origin + AuthSessionRoutes.cancel(oauthSession.id), { method: "POST", headers: h.operator }))
        .status,
    ).toBe(200);
    expect(h.host.authService.get(oauthSession.id)).toMatchObject({
      state: "cancelled",
      browserUrl: null,
      detectedAssist: null,
    });
  });

  it("persists turn usage, handles auth_required hot recovery, and supports compact/fork/resetNativeSession/importNativeSession", async () => {
    const adapter = createControlledAdapter("codex", { ...fullCaps, fork: true });
    const origStart = adapter.start.bind(adapter);
    let closedCount = 0;
    let compactedCount = 0;
    adapter.listNativeSessions = async () => [
      {
        executor: "codex",
        nativeId: "native-ref-1",
        title: "Imported CLI Session",
        cwd: null,
        updatedAt: Date.now(),
        turnCount: 1,
        preview: "Hello from native CLI",
      },
    ];
    adapter.readNativeHistory = async () => [
      {
        userText: "Hello from native CLI",
        assistantText: "Hi back!",
        status: "completed",
        timestamp: Date.now(),
      },
    ];
    adapter.fork = async (_ref, opts) => {
      const s = await origStart(opts);
      return { ...s, nativeRef: () => ({ executor: "codex", nativeId: "forked-ref-1" }) };
    };
    adapter.start = async (opts) => {
      const s = await origStart(opts);
      const origClose = s.close.bind(s);
      s.compact = async () => {
        compactedCount += 1;
      };
      s.close = async () => {
        closedCount += 1;
        await origClose();
      };
      return s;
    };

    const h = await startFixture({ adapter });
    const created = await executeCommand(h.host, {
      type: "agent.create",
      commandId: "c-create",
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check usage & recovery",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId;
    if (!agentId) throw new Error("Missing agentId");

    const session = await adapter.waitForSend(1);
    session.emit({
      type: "usage",
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 400,
      contextWindow: 128_000,
      costUsd: 0.012,
    });
    session.emit({ type: "turn.done", status: "completed", message: null });

    // Wait for turn to finish and verify usage persisted
    await new Promise((r) => setTimeout(r, 30));
    const agentAfter = h.host.repo.agent(agentId);
    expect(agentAfter?.lastContextUsage?.inputTokens).toBe(1200);
    expect(agentAfter?.lastContextUsage?.contextWindow).toBe(128_000);
    const turnsAfter = h.host.repo.turns(agentId);
    expect(turnsAfter[0]?.usage?.inputTokens).toBe(1200);

    // Compact command succeeds
    const compactRes = await executeCommand(h.host, {
      type: "agent.compact",
      commandId: "c-compact",
      agentId,
    });
    expect(compactRes.status).toBe("accepted");
    expect(compactedCount).toBe(1);

    // Fork command creates forked agent preserving workspace
    const forkRes = await executeCommand(h.host, {
      type: "agent.fork",
      commandId: "c-fork",
      agentId,
    });
    expect(forkRes.status).toBe("accepted");
    expect(forkRes.result?.agentId).toBeTruthy();

    // auth_required error closes session, sets recoveryAction="reauth" on error item, and marks executor needs-login
    const send2 = await executeCommand(h.host, {
      type: "agent.send",
      commandId: "c-send-2",
      agentId,
      text: "Trigger auth error",
      mentions: [],
      mode: "queue",
    });
    expect(send2.status).toBe("accepted");
    await adapter.waitForSend(1, 2);
    session.emit({
      type: "error",
      code: "auth_required",
      message: "401 Unauthorized: token expired",
      retryable: false,
    });
    session.emit({ type: "turn.done", status: "failed", message: "401 Unauthorized: token expired" });
    await new Promise((r) => setTimeout(r, 50));

    const items = h.host.repo.items(agentId);
    const errItem = items.find((i) => i.kind === "error" && i.recoveryAction === "reauth");
    expect(errItem).toBeTruthy();
    expect(closedCount).toBeGreaterThanOrEqual(1);

    // Reset native session clears nativeRef and records an audit note item
    const resetRes = await executeCommand(h.host, {
      type: "agent.resetNativeSession",
      commandId: "c-reset",
      agentId,
    });
    expect(resetRes.status).toBe("accepted");
    expect(h.host.repo.agent(agentId)?.nativeRef).toBeNull();
    expect(h.host.repo.items(agentId).some((i) => i.kind === "note" && i.text.includes("Native session reset"))).toBe(
      true,
    );

    // Import native session pulls CLI history into a new Agent
    const importRes = await executeCommand(h.host, {
      type: "agent.importNativeSession",
      commandId: "c-import",
      workspaceId: h.wsId,
      nativeRef: { executor: "codex", nativeId: "native-ref-1" },
      permissionMode: "ask",
    });
    expect(importRes.status).toBe("accepted");
    const importedId = importRes.result?.agentId;
    if (!importedId) throw new Error("Missing imported agentId");
    expect(h.host.repo.agent(importedId)?.nativeRef?.nativeId).toBe("native-ref-1");
    expect(h.host.repo.items(importedId).length).toBeGreaterThanOrEqual(2);
  });

  it("reconcileUnknown backfills missing assistant reply from readNativeHistory and settles the unknown turn & run", async () => {
    const adapter = createControlledAdapter("codex", fullCaps);
    adapter.readNativeHistory = async () => [
      {
        userText: "Finish while disconnected",
        assistantText: "Recovered answer from native CLI transcript",
        status: "completed",
        timestamp: null,
      },
    ];
    const h = await startFixture({ adapter });

    const created = await executeCommand(h.host, {
      type: "agent.create",
      commandId: "c-unk-create",
      workspaceId: h.wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Finish while disconnected",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result?.agentId;
    if (!agentId) throw new Error("Missing agentId");

    const session = await adapter.waitForSend(1);
    session.emit({ type: "session.ref", ref: { executor: "codex", nativeId: "native-unk-1" } });
    session.emit({ type: "error", code: "transport_lost", message: "Pipe broken", retryable: true });
    await new Promise((r) => setTimeout(r, 40));

    expect(h.host.repo.agent(agentId)?.state).toBe("unknown");
    expect(h.host.repo.turns(agentId).at(-1)?.status).toBe("unknown");

    const rec = await executeCommand(h.host, {
      type: "agent.reconcileUnknown",
      commandId: "c-unk-reconcile",
      agentId,
    });
    expect(rec.status).toBe("accepted");
    expect(rec.result).toEqual({
      settledAs: "completed",
      backfilled: "true",
      runId: created.result?.runId,
    });
    expect(h.host.repo.agent(agentId)?.state).toBe("idle");
    expect(h.host.repo.turns(agentId).at(-1)?.status).toBe("completed");
    expect(
      h.host.repo
        .items(agentId)
        .some((i) => i.kind === "agent_message" && i.text.includes("Recovered answer from native CLI transcript")),
    ).toBe(true);
  });

  it("only selects Claude.ai for an explicit subscription sign-in and rejects unknown channel aliases", async () => {
    expect(buildAllowlistedPtyArgs("claude", "auth_pty", {})).toEqual(["auth", "login"]);
    expect(buildAllowlistedPtyArgs("claude", "claudeai_oauth", {})).toEqual(["auth", "login", "--claudeai"]);
    expect(buildAllowlistedPtyArgs("claude", "console_oauth", {})).toEqual(["auth", "login", "--console"]);
    expect(() => buildAllowlistedPtyArgs("claude", "unknown", {})).toThrow("Unsupported Claude Code");
    const h = await startFixture({ adapter: createControlledAdapter("claude") });
    for (const methodId of ["unknown", "chatgpt_oauth", "custom_api_key"]) {
      await expect(
        h.host.authService.start({ executor: "claude", methodId, inputs: { apiKey: "fixture" } }),
      ).rejects.toMatchObject({ status: 400, code: "unsupported" });
    }
    expect(h.host.vault.list()).toHaveLength(0);
    expect(h.host.repo.executorBindings("claude")).toHaveLength(0);
  });

  it("rejects Claude OAuth material in API key and gateway writes without changing existing credentials", async () => {
    const h = await startFixture({ adapter: createControlledAdapter("claude") });
    const submit = (path: string, body: unknown, method = "POST") =>
      fetch(h.origin + path, { method, headers: h.operator, body: JSON.stringify(body) });
    const token = "sk-ant-oat01-fixture";
    const session = { executor: "claude", methodId: "api_key" };
    const rejected = await submit(AuthSessionRoutes.create, {
      ...session,
      provider: "custom",
      inputs: { apiKey: token, baseUrl: "https://gateway.invalid" },
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toContain(token);
    const vault = AccountVaultRoutes.vaultCredentials;
    const key = { label: "Fixture", kind: "api_key", provider: "anthropic" };
    for (const apiKey of ["sk-ant-ort01-fixture", JSON.stringify({ claudeAiOauth: { accessToken: "fixture" } })]) {
      expect((await submit(vault, { ...key, secrets: { apiKey } })).status).toBe(400);
    }
    expect(h.host.vault.list()).toHaveLength(0);
    expect(h.host.repo.executorBindings("claude")).toHaveLength(0);

    const inputs = { apiKey: "sk-ant-api03-fixture" };
    expect((await submit(AuthSessionRoutes.create, { ...session, inputs })).status).toBe(201);
    const [credential] = h.host.vault.list();
    if (!credential) throw new Error("Missing Claude API key");
    const path = `${vault}/${credential.id}`;
    const before = readFileSync(join(h.home, "host", "vault.enc"));
    for (const patch of [{ secrets: { apiKey: token } }, { headers: { Authorization: `Bearer ${token}` } }]) {
      expect((await submit(path, patch, "PUT")).status).toBe(400);
    }
    expect(h.host.vault.readSecrets(credential.id)?.secrets).toEqual(inputs);
    expect(readFileSync(join(h.home, "host", "vault.enc"))).toEqual(before);
    expect((await submit(path, { secrets: { apiKey: "rotated-gateway-key" } }, "PUT")).status).toBe(200);
  });

  it("builds exact allowlisted PTY args with correct subcommand profile flag placement for all 14 external CLIs", () => {
    expect(
      buildAllowlistedPtyArgs("agy", "auth_pty", {}, ["--gemini-dir", "/tmp/p", "--app-data-dir", "antigravity-cli"]),
    ).toEqual(["acp", "--login", "--gemini-dir", "/tmp/p", "--app-data-dir", "antigravity-cli"]);
    expect(buildAllowlistedPtyArgs("cline", "auth_pty", { provider: "openrouter" }, ["--config", "/tmp/c"])).toEqual([
      "auth",
      "openrouter",
      "--config",
      "/tmp/c",
    ]);
    expect(buildAllowlistedPtyArgs("claude", "sso_oauth", { email: "eng@corp.example" })).toEqual([
      "auth",
      "login",
      "--sso",
      "--email",
      "eng@corp.example",
    ]);
    expect(buildAllowlistedPtyArgs("pi", "pi_device_code", { provider: "anthropic" })).toEqual([
      "auth",
      "login",
      "anthropic",
      "--no-browser",
    ]);
    expect(buildAllowlistedPtyArgs("copilot", "copilot_device_code", { host: "ghe.corp.example" })).toEqual([
      "login",
      "--device-code",
      "--host",
      "ghe.corp.example",
    ]);
    expect(buildAllowlistedPtyArgs("copilot", "copilot_web", {})).toEqual(["login", "--web-flow"]);
    expect(buildAllowlistedPtyArgs("devin", "devin_manual_token", {})).toEqual([
      "auth",
      "login",
      "--force-manual-token-flow",
    ]);
    expect(buildAllowlistedPtyArgs("opencode", "auth_pty", { provider: "openai" })).toEqual([
      "auth",
      "login",
      "openai",
    ]);
    expect(buildAllowlistedPtyArgs("qoder", "auth_pty", {}, ["--config-dir", "/tmp/q"])).toEqual([
      "--config-dir",
      "/tmp/q",
      "login",
    ]);
  });

  it("keeps the Factory account credential separate from the Magpie catalog and its authentication", async () => {
    const adapter = createControlledAdapter("factory-droid");
    adapter.probe = async () => ({
      status: "needs-login",
      version: "1.34.0",
      binary: "/fake/droid",
      message: null,
      loginCommand: "droid",
      models: [
        {
          id: "custom:magpie/fixture",
          label: "Fixture",
          provider: "magpie",
          efforts: [],
          defaultEffort: null,
          isDefault: true,
        },
      ],
      auth: {
        topology: "single-account",
        state: "unauthenticated",
        accounts: [],
        activeAccountId: null,
        methods: [
          {
            id: "magpie_gateway",
            description: "Use local models",
            label: "Magpie",
            channel: "api_key",
            provider: "magpie",
            recommendedForLocal: false,
            recommendedForRemote: false,
            remoteCompatible: true,
            fields: [],
          },
        ],
        canLogout: false,
        canSwitchAccount: false,
        supportsIsolatedProfiles: true,
        manualCommand: "droid",
        lastCheckedAt: Date.now(),
      },
    });
    const { host, wsId, origin, operator } = await startFixture({ adapter });
    const target = { executor: "factory-droid", workspaceId: wsId };
    let accept = true;
    const seenAuth: Array<string | undefined> = [];
    const endpoint = createServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(accept ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
    });
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    cleanup.push(
      () =>
        new Promise<void>((r) => {
          endpoint.close(() => r());
          endpoint.closeAllConnections();
        }),
    );
    const addr = endpoint.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const gateway = { executor: target.executor, methodId: "magpie_gateway", verify: true };
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
    const factoryApiKey = "fk-fixture-only-factory-secret";
    await expect(
      host.authService.start({ ...gateway, inputs: { baseUrl, apiKey: factoryApiKey } }),
    ).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(
      host.authService.start({ ...gateway, provider: "factory", inputs: { baseUrl, factoryApiKey } }),
    ).rejects.toMatchObject({ code: "invalid_credentials" });
    await expect(
      host.authService.start({ ...gateway, inputs: { baseUrl: "https://example.org/v1", factoryApiKey } }),
    ).rejects.toMatchObject({ code: "invalid_credentials" });
    const session = await host.authService.start({ ...gateway, inputs: { baseUrl, factoryApiKey } });
    expect(session).toMatchObject({ state: "succeeded", requiresLogin: true, modelCount: 1 });
    expect(JSON.stringify(session)).not.toContain(factoryApiKey);
    const auth = host.authResolver.resolveForTarget(target, null);
    expect(auth.env).toMatchObject({
      FACTORY_API_KEY: factoryApiKey,
      RAMULUS_MAGPIE_ACP_URL: baseUrl,
      RAMULUS_MAGPIE_API_KEY: "local-no-key",
    });
    const bound = host.repo.executorBindings(target.executor)[0]?.target;
    if (bound?.kind !== "host_credential") throw new Error("Missing gateway credential");
    await host.authService.start({ ...gateway, inputs: { baseUrl, factoryApiKey } });
    expect(host.repo.vaultCredentials()).toHaveLength(1);
    expect(host.vault.list()[0]?.gatewayAuth).toBe("agent_key");
    expect(seenAuth).toEqual([undefined, undefined]);
    accept = false;
    await expect(host.authService.start({ ...gateway, inputs: { baseUrl, factoryApiKey } })).rejects.toMatchObject({
      code: "invalid_credentials",
    });
    await expect(host.authService.start({ ...gateway, inputs: { baseUrl } })).rejects.toMatchObject({
      code: "invalid_credentials",
    });
    expect(host.repo.vaultCredentials()).toHaveLength(1);
    expect(host.repo.executorBindings(target.executor)[0]?.target).toEqual(bound);
    const reuse = host.authResolver.resolveForTarget({ ...target, executor: "kilo", authBindingOverride: bound }, null);
    expect(JSON.stringify(reuse)).not.toContain(factoryApiKey);
    const disconnect = () =>
      fetch(origin + AccountVaultRoutes.executorAccountLogout(target.executor), {
        method: "POST",
        headers: operator,
        body: JSON.stringify({ provider: "magpie", accountId: bound.credentialId }),
      });
    // No native logout API is present on this adapter. Only the exact binding can be removed.
    expect((await disconnect()).status).toBe(200);
    expect(host.repo.executorBindings(target.executor)).toEqual([]);
    expect(host.vault.get(bound.credentialId)).not.toBeNull();
    expect((await disconnect()).status).toBe(409);
    accept = true;
    await host.authService.start({ ...gateway, inputs: { baseUrl, apiKey: "magpie", factoryApiKey } });
    expect(host.repo.vaultCredentials()).toHaveLength(1);
    expect(host.repo.executorBindings(target.executor)[0]?.target).toEqual(bound);
  });

  it("verifies API keys honestly, preserves existing proxy/customBinary bindings, clears stale API binding on OAuth, and keeps vault.verify safe for non-OpenAI providers", async () => {
    let openaiHitCount = 0;
    const mockProvider = createServer((req, res) => {
      if (req.url === "/v1/models") {
        openaiHitCount += 1;
        const auth = req.headers.authorization;
        if (auth === "Bearer sk-valid-key") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "gpt-4.1" }, { id: "o4-mini" }] }));
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      if (req.url === "/api/v3/user") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ login: "octocat" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    mockProvider.listen(0, "127.0.0.1");
    await once(mockProvider, "listening");
    cleanup.push(() => new Promise<void>((r) => mockProvider.close(() => r())));
    const addr = mockProvider.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const mockBase = `http://127.0.0.1:${addr.port}`;

    let resolveOAuth!: (res: { success: boolean; error: string | null }) => void;
    const adapter = createControlledAdapter("codex");
    adapter.probe = async () => ({
      status: "ready",
      version: "1.0.0",
      binary: "/fake/codex",
      message: null,
      loginCommand: "codex login",
      models: [{ id: "gpt-5", label: "GPT-5", efforts: [], defaultEffort: null, isDefault: true }],
      auth: {
        topology: "single-account",
        state: "authenticated",
        accounts: [
          {
            id: "acct-oauth",
            provider: "openai",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: "oauth-user@example.com",
            displayName: "oauth-user@example.com",
            orgOrWorkspace: null,
            plan: "pro",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
        ],
        activeAccountId: "acct-oauth",
        canSwitchAccount: false,
        canLogout: true,
        supportsIsolatedProfiles: true,
        methods: [],
        manualCommand: "codex login",
        lastCheckedAt: Date.now(),
      },
    });
    adapter.auth = {
      startProtocolLogin: async () => ({
        browserUrl: "https://auth.example.com/oauth",
        deviceCode: null,
        completed: new Promise((resolve) => {
          resolveOAuth = resolve;
        }),
        cancel: async () => {},
      }),
    };

    const h = await startFixture({ adapter });

    // Pre-configure proxy & customBinary on codex executor_default binding
    await fetch(h.origin + AccountVaultRoutes.bindings, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "native_default" },
        envOverrides: { HTTPS_PROXY: "http://127.0.0.1:7890" },
        customBinary: "/opt/custom/codex",
      }),
    });

    // 1. Invalid API key with verify: true is rejected and rolled back from Vault
    const badRes = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        executor: "codex",
        methodId: "api_key",
        provider: "openai",
        inputs: { apiKey: "sk-bad-key", baseUrl: `${mockBase}/v1` },
        verify: true,
      }),
    });
    expect(badRes.status).toBe(400);
    expect(h.host.vault.list()).toHaveLength(0);

    // 2. Valid API key succeeds and preserves existing proxy & customBinary on executor_default binding
    const goodRes = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({
        executor: "codex",
        methodId: "api_key",
        provider: "openai",
        inputs: { apiKey: "sk-valid-key", baseUrl: `${mockBase}/v1` },
        verify: true,
      }),
    });
    expect(goodRes.status).toBe(201);
    const bindingAfterApi = h.host.repo.executorBindings("codex").find((b) => b.scope.kind === "executor_default");
    expect(bindingAfterApi?.target.kind).toBe("host_credential");
    expect(bindingAfterApi?.envOverrides).toEqual({ HTTPS_PROXY: "http://127.0.0.1:7890" });
    expect(bindingAfterApi?.customBinary).toBe("/opt/custom/codex");

    // 3. Completing OAuth transitions verifying -> succeeded WITH refreshed account & modelCount before SSE closes,
    //    AND clears stale host_credential binding while keeping HTTPS_PROXY & customBinary intact!
    const oauthStart = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({ executor: "codex", methodId: "chatgpt_oauth" }),
    });
    expect(oauthStart.status).toBe(201);
    const oauthView = (await oauthStart.json()) as { id: string };

    const sseRes = await fetch(h.origin + AuthSessionRoutes.events(oauthView.id), { headers: h.operator });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const seenStates: Array<{ state: string; email?: string | null; modelCount?: number | null }> = [];
    const readAll = (async () => {
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (const frame of buf.split("\n\n")) {
          const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          const ev = JSON.parse(dataLine.slice(6)) as {
            type: string;
            session?: { state: string; account?: { email?: string | null } | null; modelCount?: number | null };
          };
          if (ev.type === "auth.state" && ev.session) {
            seenStates.push({
              state: ev.session.state,
              email: ev.session.account?.email ?? null,
              modelCount: ev.session.modelCount ?? null,
            });
          }
        }
        buf = buf.slice(buf.lastIndexOf("\n\n") + 2);
      }
    })();

    resolveOAuth({ success: true, error: null });
    await readAll;
    expect(seenStates.map((s) => s.state)).toContain("verifying");
    const finalState = seenStates.at(-1);
    expect(finalState).toEqual({ state: "succeeded", email: "oauth-user@example.com", modelCount: 1 });

    const bindingAfterOAuth = h.host.repo.executorBindings("codex").find((b) => b.scope.kind === "executor_default");
    expect(bindingAfterOAuth?.target.kind).toBe("native_default");
    expect(bindingAfterOAuth?.envOverrides).toEqual({ HTTPS_PROXY: "http://127.0.0.1:7890" });
    expect(bindingAfterOAuth?.customBinary).toBe("/opt/custom/codex");

    // 4. vault.verify checks GitHub against /api/v3/user and does NOT leak qoder/devin native keys to OpenAI
    const ghCred = h.host.vault.create({
      label: "GHE Copilot",
      kind: "api_key",
      provider: "github",
      baseUrl: mockBase,
      secrets: { apiKey: "gho_testtoken" },
    });
    const ghVerify = await h.host.vault.verify(ghCred.id);
    expect(ghVerify.status).toBe("ok");
    expect(ghVerify.message).toContain("octocat");

    const hitsBefore = openaiHitCount;
    const qoderCred = h.host.vault.create({
      label: "Qoder Key",
      kind: "api_key",
      provider: "qoder",
      baseUrl: null,
      secrets: { apiKey: "key_qoder_secret" },
    });
    const qoderVerify = await h.host.vault.verify(qoderCred.id);
    expect(qoderVerify.status).toBe("unverified");
    expect(openaiHitCount).toBe(hitsBefore);

    // 5. MCP OAuth stores tokens in internal vault secrets and never pollutes Vault list
    h.host.vault.setInternalSecret("mcp-oauth", "mcp-entry-1", JSON.stringify({ activeId: "a1", accounts: [] }));
    expect(h.host.vault.list().some((c) => c.provider.startsWith("mcp-oauth:"))).toBe(false);
  });

  it("enforces local-operator-only access on /api/auth/step-up/pending and supports browser session listing, logout, and revocation", async () => {
    const h = await startFixture();

    // Pair two browsers with distinct User-Agents
    const pair1 = h.host.auth.createPairCode()!;
    const pairRes1 = await fetch(h.origin + Routes.pair, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/130.0",
      },
      body: JSON.stringify({ code: pair1.code }),
    });
    expect(pairRes1.status).toBe(200);
    const cookie1 = pairRes1.headers.get("set-cookie")!.split(";")[0]!;

    const pair2 = h.host.auth.createPairCode()!;
    const pairRes2 = await fetch(h.origin + Routes.pair, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS) Safari/604.1" },
      body: JSON.stringify({ code: pair2.code }),
    });
    expect(pairRes2.status).toBe(200);
    const cookie2 = pairRes2.headers.get("set-cookie")!.split(";")[0]!;

    // Remote browser (simulated via X-Forwarded-For so includeCode is false) requests Step-Up
    const startRes = await fetch(h.origin + ConnectivityRoutes.stepUpStart, {
      method: "POST",
      headers: {
        cookie: cookie1,
        origin: h.origin,
        "content-type": "application/json",
        "x-forwarded-for": "100.64.0.12",
      },
      body: "{}",
    });
    expect(startRes.status).toBe(200);
    const started = (await startRes.json()) as { challengeId: string; code?: string };
    expect(started.code).toBeUndefined();

    // Remote browser CANNOT read /api/auth/step-up/pending
    const browserPending = await fetch(h.origin + ConnectivityRoutes.stepUpPending, {
      headers: { cookie: cookie1, origin: h.origin },
    });
    expect(browserPending.status).toBe(403);

    // Local Desktop operator CAN read /api/auth/step-up/pending and retrieve the 6-digit code
    const opPending = await fetch(h.origin + ConnectivityRoutes.stepUpPending, { headers: h.operator });
    expect(opPending.status).toBe(200);
    const pendingList = (await opPending.json()) as Array<{ challengeId: string; code: string }>;
    expect(pendingList).toHaveLength(1);
    const code = pendingList[0]!.code;
    expect(code).toMatch(/^\d{6}$/);

    // Browser verifies Step-Up with code and gains elevated admin access (e.g. vault + browser sessions list)
    const verifyRes = await fetch(h.origin + ConnectivityRoutes.stepUpVerify, {
      method: "POST",
      headers: { cookie: cookie1, origin: h.origin, "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(verifyRes.status).toBe(200);
    expect(((await verifyRes.json()) as { elevated: boolean }).elevated).toBe(true);

    // Even AFTER elevation, browser STILL CANNOT read /api/auth/step-up/pending (strictly local-operator only!)
    const elevatedPending = await fetch(h.origin + ConnectivityRoutes.stepUpPending, {
      headers: { cookie: cookie1, origin: h.origin },
    });
    expect(elevatedPending.status).toBe(403);

    // Elevated browser CAN call Vault API and list paired browser sessions
    const vaultRes = await fetch(h.origin + AccountVaultRoutes.vaultCredentials, {
      headers: { cookie: cookie1, origin: h.origin },
    });
    expect(vaultRes.status).toBe(200);

    const sessionsRes = await fetch(h.origin + ConnectivityRoutes.browserSessions, {
      headers: { cookie: cookie1, origin: h.origin },
    });
    expect(sessionsRes.status).toBe(200);
    const sessions = (await sessionsRes.json()) as Array<{ id: string; label: string; current?: boolean }>;
    expect(sessions).toHaveLength(2);
    expect(sessions.some((s) => s.label === "Chrome · macOS" && s.current === true)).toBe(true);
    const safariSession = sessions.find((s) => s.label === "Safari · iPhone")!;
    expect(safariSession).toBeTruthy();

    // Revoking Safari session immediately invalidates cookie2
    const revokeRes = await fetch(h.origin + ConnectivityRoutes.browserSession(safariSession.id), {
      method: "DELETE",
      headers: { cookie: cookie1, origin: h.origin },
    });
    expect(revokeRes.status).toBe(200);
    const revokedCheck = await fetch(h.origin + Routes.snapshot, { headers: { cookie: cookie2 } });
    expect(revokedCheck.status).toBe(401);

    // Self-logout immediately invalidates cookie1
    const logoutRes = await fetch(h.origin + ConnectivityRoutes.browserLogout, {
      method: "POST",
      headers: { cookie: cookie1, origin: h.origin, "content-type": "application/json" },
      body: "{}",
    });
    expect(logoutRes.status).toBe(200);
    const afterLogout = await fetch(h.origin + Routes.snapshot, { headers: { cookie: cookie1 } });
    expect(afterLogout.status).toBe(401);
  });

  it("runs real node-pty cli_device_code flow against fake CLI, detects device code & URL, and settles via verifying -> succeeded", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ramulus-pty 登录 "));
    cleanup.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const fakeCopilot = join(tmpDir, "fake-copilot.mjs");
    const launcher = join(tmpDir, "copilot");
    if (process.platform === "win32") {
      writeFileSync(launcher, "#!/bin/sh\nexit 1");
      writeFileSync(
        `${launcher}.cmd`,
        '@echo off\r\nSET "PTY_SETUP=ok"\r\n"%NODE_FIXTURE%" "%~dp0fake-copilot.mjs" %*\r\n',
      );
    }
    writeFileSync(
      fakeCopilot,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (process.platform === "win32" && process.env.PTY_SETUP !== "ok") process.exit(9);
if (args[0] === "login" && args.includes("--device-code")) {
  // Emit a wrapped URL and a real one-time device code plus a date that must NOT be misparsed as a code.
  process.stdout.write("Build date 2026-1206\\n");
  process.stdout.write("Please visit https://github.com/login/\\ndevice\\n");
  process.stdout.write("First copy your one-time code: GHCP-7788\\n");
  setTimeout(() => process.exit(0), 120);
} else {
  process.exit(0);
}
`,
      { mode: 0o755 },
    );

    const adapter = createControlledAdapter("copilot");
    adapter.probe = async () => ({
      status: "ready",
      version: "1.0.0",
      binary: fakeCopilot,
      message: null,
      loginCommand: "copilot login",
      models: [{ id: "gpt-4.1", label: "GPT-4.1", efforts: [], defaultEffort: null, isDefault: true }],
      auth: {
        topology: "single-account",
        state: "authenticated",
        accounts: [
          {
            id: "github:octocat",
            provider: "github",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: null,
            displayName: "octocat",
            orgOrWorkspace: "github.com",
            plan: null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
        ],
        activeAccountId: "github:octocat",
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: [
          {
            id: "copilot_device_code",
            channel: "cli_device_code",
            label: "GitHub Device Code",
            description: null,
            provider: "github",
            remoteCompatible: true,
            recommendedForLocal: true,
            recommendedForRemote: true,
            fields: [],
          },
        ],
        manualCommand: "copilot login",
        lastCheckedAt: Date.now(),
      },
    });

    const h = await startFixture({
      adapter,
      env: {
        PATH: process.env.PATH,
        RAMULUS_AGENT_COPILOT_BIN: process.platform === "win32" ? launcher : fakeCopilot,
        NODE_FIXTURE: process.execPath,
        SystemRoot: process.env.SystemRoot,
      },
    });

    const startRes = await fetch(h.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: h.operator,
      body: JSON.stringify({ executor: "copilot", methodId: "copilot_device_code" }),
    });
    expect(startRes.status).toBe(201);
    const created = (await startRes.json()) as { id: string; channel: string };
    expect(created.channel).toBe("cli_device_code");

    const sseRes = await fetch(h.origin + AuthSessionRoutes.events(created.id), { headers: h.operator });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const states: Array<{ state: string; code?: string | null; url?: string | null; account?: string | null }> = [];
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";
      for (const frame of parts) {
        const line = frame.split("\n").find((l) => l.startsWith("data: "));
        if (!line) continue;
        const ev = JSON.parse(line.slice(6)) as {
          type: string;
          session?: {
            state: string;
            deviceCode?: { userCode: string; verificationUrl: string } | null;
            account?: { displayName: string | null } | null;
          };
        };
        if (ev.type === "auth.state" && ev.session) {
          states.push({
            state: ev.session.state,
            code: ev.session.deviceCode?.userCode ?? null,
            url: ev.session.deviceCode?.verificationUrl ?? null,
            account: ev.session.account?.displayName ?? null,
          });
        }
      }
    }

    expect(states.some((s) => s.code === "GHCP-7788" && s.url === "https://github.com/login/device")).toBe(true);
    expect(states.some((s) => s.state === "verifying")).toBe(true);
    expect(states.at(-1)).toMatchObject({ state: "succeeded", account: "octocat", code: null, url: null });
    const replay = await fetch(h.origin + AuthSessionRoutes.events(created.id), { headers: h.operator });
    const replayText = await replay.text();
    expect(replayText).toContain("succeeded");
    expect(replayText).not.toMatch(/GHCP-7788|login\/device|auth\.pty\.data/);
  });

  it("supports grok_device_code fallback channel, grok/hermes provider fallbacks, and ACP AuthMethodTerminal terminalArgs", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "ramulus-term-auth-"));
    cleanup.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    // Fake grok CLI for verifying grok_device_code channel fallback without pre-populated auth methods
    const fakeGrok = join(tmpDir, "fake-grok.mjs");
    writeFileSync(
      fakeGrok,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "login" && args.includes("--device-auth")) {
  process.stdout.write("Visit https://x.ai/device and enter code: GROK-1234\\n");
  setTimeout(() => process.exit(0), 60);
} else {
  process.exit(1);
}
`,
      { mode: 0o755 },
    );

    const grokAdapter = createControlledAdapter("grok");
    const hGrok = await startFixture({
      adapter: grokAdapter,
      env: { PATH: process.env.PATH, RAMULUS_AGENT_GROK_BIN: fakeGrok },
    });

    // grok_device_code resolves to cli_device_code even when adapter.probe does not populate auth.methods
    const grokDevRes = await fetch(hGrok.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hGrok.operator,
      body: JSON.stringify({ executor: "grok", methodId: "grok_device_code" }),
    });
    expect(grokDevRes.status).toBe(201);
    const grokDev = (await grokDevRes.json()) as { id: string; channel: string };
    expect(grokDev.channel).toBe("cli_device_code");
    await fetch(hGrok.origin + AuthSessionRoutes.cancel(grokDev.id), { method: "POST", headers: hGrok.operator });

    // Fallback provider mapping when methodProvider is null: grok -> xai, hermes -> openrouter, hermes_portal -> nous
    const grokKeyRes = await fetch(hGrok.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hGrok.operator,
      body: JSON.stringify({
        executor: "grok",
        methodId: "api_key",
        inputs: { apiKey: "xai-fallback-test-123456" },
      }),
    });
    expect(grokKeyRes.status).toBe(201);
    expect(hGrok.host.vault.list().find((c) => c.provider === "xai")).toBeTruthy();

    const hermesAdapter = createControlledAdapter("hermes");
    hermesAdapter.probe = async () => ({
      status: "needs-login",
      version: "1.0.0",
      binary: "/fake/hermes",
      message: null,
      loginCommand: "hermes setup",
      models: [],
      auth: {
        topology: "multi-provider",
        state: "unauthenticated",
        accounts: [],
        activeAccountId: null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: [
          {
            id: "hermes_portal",
            channel: "api_key",
            label: "Nous Portal Key",
            description: null,
            provider: null,
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: true,
            fields: [],
          },
        ],
        manualCommand: "hermes setup",
        lastCheckedAt: Date.now(),
      },
    });
    const hHermes = await startFixture({ adapter: hermesAdapter });
    const hermesDefaultKey = await fetch(hHermes.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hHermes.operator,
      body: JSON.stringify({
        executor: "hermes",
        methodId: "api_key",
        inputs: { apiKey: "sk-or-fallback-test-123456" },
      }),
    });
    expect(hermesDefaultKey.status).toBe(201);
    expect(hHermes.host.vault.list().some((c) => c.provider === "openrouter")).toBe(true);

    const hermesPortalKey = await fetch(hHermes.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hHermes.operator,
      body: JSON.stringify({
        executor: "hermes",
        methodId: "hermes_portal",
        inputs: { apiKey: "nous-fallback-test-123456" },
      }),
    });
    expect(hermesPortalKey.status).toBe(201);
    expect(hHermes.host.vault.list().some((c) => c.provider === "nous")).toBe(true);

    // validateTerminalAuthArgs strictly rejects shell metacharacters and control characters
    expect(validateTerminalAuthArgs(["auth", "login", "--web"])).toEqual(["auth", "login", "--web"]);
    for (const bad of [
      [],
      ["login; rm -rf /"],
      ["login", "$(whoami)"],
      ["login", "`id`"],
      ["login", "a|b"],
      ["login", "a&b"],
      ["login\nsh"],
      ["login", ">out"],
    ]) {
      expect(() => validateTerminalAuthArgs(bad)).toThrow();
    }

    // Real ACP AuthMethodTerminal with terminalArgs on a custom ACP agent WITHOUT static loginArgs
    const fakeCustom = join(tmpDir, "fake-custom-acp.mjs");
    const markerFile = join(tmpDir, "custom-login-args.json");
    writeFileSync(
      fakeCustom,
      `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write("Custom terminal sign-in ok\\n");
setTimeout(() => process.exit(0), 50);
`,
      { mode: 0o755 },
    );

    const hCustom = await startFixture({ env: { PATH: process.env.PATH } });
    await hCustom.host.customAgents.create(
      {
        id: "demo-term-acp",
        name: "Demo Terminal ACP",
        command: fakeCustom,
        args: ["--acp"],
      },
      { probe: false },
    );
    // Register a custom adapter whose probe advertises an ACP AuthMethodTerminal with terminalArgs (and an unsafe one)
    const termAdapter = createControlledAdapter("demo-term-acp");
    termAdapter.probe = async () => ({
      status: "needs-login",
      version: "1.0.0",
      binary: fakeCustom,
      message: null,
      loginCommand: null,
      models: [],
      auth: {
        topology: "multi-provider",
        state: "unauthenticated",
        accounts: [],
        activeAccountId: null,
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: false,
        methods: [
          {
            id: "acp_term_login",
            channel: "auth_pty",
            label: "Terminal Login",
            description: null,
            provider: "custom",
            remoteCompatible: true,
            recommendedForLocal: true,
            recommendedForRemote: false,
            fields: [],
            terminalArgs: ["auth", "login", "--web"],
          },
          {
            id: "acp_term_unsafe",
            channel: "auth_pty",
            label: "Unsafe Login",
            description: null,
            provider: "custom",
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: false,
            fields: [],
            terminalArgs: ["auth", "$(id)"],
          },
          {
            id: "acp_no_args",
            channel: "auth_pty",
            label: "No Args Login",
            description: null,
            provider: "custom",
            remoteCompatible: true,
            recommendedForLocal: false,
            recommendedForRemote: false,
            fields: [],
          },
        ],
        manualCommand: null,
        lastCheckedAt: Date.now(),
      },
    });
    await hCustom.host.executors.registerAdapter(termAdapter, { probe: true, publish: true });

    // Unsafe terminalArgs rejected with 400
    const unsafeRes = await fetch(hCustom.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hCustom.operator,
      body: JSON.stringify({ executor: "demo-term-acp", methodId: "acp_term_unsafe" }),
    });
    expect(unsafeRes.status).toBe(400);

    // Custom agent with neither loginArgs nor terminalArgs still fails with 400 unsupported
    const noArgsRes = await fetch(hCustom.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hCustom.operator,
      body: JSON.stringify({ executor: "demo-term-acp", methodId: "acp_no_args" }),
    });
    expect(noArgsRes.status).toBe(400);

    // Valid ACP terminalArgs spawns the registered binary directly with those args
    const okRes = await fetch(hCustom.origin + AuthSessionRoutes.create, {
      method: "POST",
      headers: hCustom.operator,
      body: JSON.stringify({ executor: "demo-term-acp", methodId: "acp_term_login" }),
    });
    expect(okRes.status).toBe(201);
    const okSession = (await okRes.json()) as { id: string };
    // Drain SSE until completion
    const sse = await fetch(hCustom.origin + AuthSessionRoutes.events(okSession.id), { headers: hCustom.operator });
    await sse.text();
    expect(JSON.parse(readFileSync(markerFile, "utf8"))).toEqual(["auth", "login", "--web"]);
  });

  it("clones copilot profiles cleanly into config/copilot, honors USERPROFILE fallback, and normalizes POSIX cloneExclude paths", async () => {
    const winHome = mkdtempSync(join(tmpdir(), "ramulus-win-prof-"));
    cleanup.push(() => rmSync(winHome, { recursive: true, force: true }));

    // Seed Copilot base config + secrets under USERPROFILE (with HOME unset)
    mkdirSync(join(winHome, ".copilot", "skills", "demo"), { recursive: true });
    mkdirSync(join(winHome, ".copilot", "sessions"), { recursive: true });
    writeFileSync(join(winHome, ".copilot", "config.json"), JSON.stringify({ theme: "warm" }));
    writeFileSync(join(winHome, ".copilot", "mcp-config.json"), JSON.stringify({ mcpServers: {} }));
    writeFileSync(join(winHome, ".copilot", "skills", "demo", "SKILL.md"), "# Demo Skill\n");
    writeFileSync(join(winHome, ".copilot", "hosts.json"), JSON.stringify({ "github.com": { oauth_token: "secret" } }));
    writeFileSync(join(winHome, ".copilot", "oauth.json"), JSON.stringify({ token: "secret" }));
    writeFileSync(join(winHome, ".copilot", "sessions", "s1.json"), "{}");

    // Seed Cline base config including POSIX-slash excluded data/secrets.json
    mkdirSync(join(winHome, ".cline", "data", "settings"), { recursive: true });
    writeFileSync(join(winHome, ".cline", "data", "settings", "ui.json"), JSON.stringify({ compact: true }));
    writeFileSync(
      join(winHome, ".cline", "data", "settings", "providers.json"),
      JSON.stringify({ apiKey: "private-fixture" }),
    );
    writeFileSync(join(winHome, ".cline", "data", "secrets.json"), JSON.stringify({ apiKey: "top-secret" }));

    const h = await startFixture({
      env: { HOME: "", USERPROFILE: winHome },
    });

    const copilotProfile = await h.host.profiles.create({
      mode: "managed",
      executor: "copilot",
      name: "Work Copilot",
      cloneBaseConfig: true,
    });
    expect(copilotProfile.clonedFromDefault).toBe(true);
    const launch = profileLaunchConfig(copilotProfile);
    expect(launch.env.XDG_CONFIG_HOME).toBe(join(copilotProfile.directory, "config"));
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "config.json"))).toBe(true);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "mcp-config.json"))).toBe(true);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "skills", "demo", "SKILL.md"))).toBe(true);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "hosts.json"))).toBe(false);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "oauth.json"))).toBe(false);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "sessions"))).toBe(false);
    // Must not write at root or double-nest config/copilot/copilot
    expect(existsSync(join(copilotProfile.directory, "config.json"))).toBe(false);
    expect(existsSync(join(copilotProfile.directory, "config", "copilot", "copilot"))).toBe(false);

    const clineProfile = await h.host.profiles.create({
      mode: "managed",
      executor: "cline",
      name: "Work Cline",
      cloneBaseConfig: true,
    });
    expect(clineProfile.clonedFromDefault).toBe(true);
    expect(existsSync(join(clineProfile.directory, "data", "settings", "ui.json"))).toBe(true);
    expect(existsSync(join(clineProfile.directory, "data", "secrets.json"))).toBe(false);
    expect(existsSync(join(clineProfile.directory, "data", "settings", "providers.json"))).toBe(false);
  });

  it("reserves all built-in manifest IDs, avoids local slug collision, flags non-semver updates, and prunes stale binary versions on upgrade", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ramulus-custom-reg-fixes-"));
    cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));

    const buildArchive = (label: string) => {
      const src = join(tmp, `src-${label}`);
      mkdirSync(join(src, "bin"), { recursive: true });
      writeFileSync(join(src, "bin", "demo-bin"), `#!/bin/sh\necho ${label}\n`, { mode: 0o755 });
      const tgz = join(tmp, `demo-${label}.tar.gz`);
      execFileSync("tar", ["-czf", tgz, "-C", src, "bin"]);
      const bytes = readFileSync(tgz);
      return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
    };
    const v1 = buildArchive("v1");
    const v2 = buildArchive("v2");
    const platformKey = `${process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux"}-${process.arch === "arm64" ? "aarch64" : "x86_64"}`;

    let demoVersion = "nightly-2026-01";
    let demoArchive = v1;
    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("registry.json")) {
        return new Response(
          JSON.stringify({
            version: "1.0.0",
            agents: [
              {
                // Built-in manifest ID NOT in ACP_REGISTRY_BUILTIN_MAP -> must auto-disambiguate cleanly
                id: "pi",
                name: "Registry Pi",
                version: "1.0.0",
                description: "Pi registry entry",
                distribution: {
                  binary: {
                    [platformKey]: {
                      archive: "https://example.com/pi.tar.gz",
                      cmd: "./bin/demo-bin",
                      args: [],
                      sha256: v1.sha256,
                    },
                  },
                },
              },
              {
                id: "local-slug-demo",
                name: "Local Slug Demo",
                version: demoVersion,
                description: "Non-semver demo agent",
                distribution: {
                  binary: {
                    [platformKey]: {
                      archive: `https://example.com/demo-${demoVersion}.tar.gz`,
                      cmd: "./bin/demo-bin",
                      args: [],
                      sha256: demoArchive.sha256,
                    },
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("pi.tar.gz")) return new Response(v1.bytes, { status: 200 });
      if (url.includes("demo-")) return new Response(demoArchive.bytes, { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const hostHome = join(tmp, "host-home");
    mkdirSync(hostHome, { recursive: true });
    const host = createHost(
      {
        home: hostHome,
        dataDir: join(hostHome, "data"),
        personalDir: join(hostHome, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Custom Reg Fixes",
      },
      {
        adapters: [],
        probeOnStart: false,
        acpRegistryFetch: fetchMock,
      },
    );
    cleanup.push(() => host.close());

    // 1. Unrelated local custom agent with same id ("local-slug-demo", registryId: null) must NOT match registry entry
    await host.customAgents.create(
      {
        id: "local-slug-demo",
        name: "My Unrelated Local Agent",
        command: "/bin/echo",
        args: [],
      },
      { probe: false },
    );
    const catBefore = await host.customAgents.registryCatalog({ refresh: true });
    const slugEntry = catBefore.agents.find((a) => a.id === "local-slug-demo")!;
    expect(slugEntry.installedCustomId).toBeNull();
    expect(slugEntry.installedVersion).toBeNull();

    // 2. Installing registry entry whose id ("pi") collides with a built-in manifest auto-disambiguates to "pi-2"
    const piInstalled = await host.customAgents.installFromRegistry({ registryId: "pi", channel: "binary" });
    expect(piInstalled.agent.id).toBe("pi-2");
    expect(piInstalled.agent.registryId).toBe("pi");

    // 3. Install non-semver binary v1 (auto-disambiguates to local-slug-demo-2 because local-slug-demo is taken)
    const demo1 = await host.customAgents.installFromRegistry({ registryId: "local-slug-demo", channel: "binary" });
    expect(demo1.agent.id).toBe("local-slug-demo-2");
    const binRoot = join(hostHome, "data", "custom-acp-binaries", demo1.agent.id);
    expect(readdirSync(binRoot)).toEqual(["nightly-2026-01"]);

    // 4. Registry updates to another non-semver version -> updateAvailable MUST be true!
    demoVersion = "nightly-2026-02";
    demoArchive = v2;
    const catUpdated = await host.customAgents.registryCatalog({ refresh: true });
    const updatedEntry = catUpdated.agents.find((a) => a.id === "local-slug-demo")!;
    expect(updatedEntry.installedCustomId).toBe("local-slug-demo-2");
    expect(updatedEntry.updateAvailable).toBe(true);

    // 5. Upgrading removes stale version directory while keeping the active version directory!
    const demo2 = await host.customAgents.installFromRegistry({ registryId: "local-slug-demo", channel: "binary" });
    expect(demo2.updated).toBe(true);
    expect(demo2.agent.registryVersion).toBe("nightly-2026-02");
    expect(readdirSync(binRoot)).toEqual(["nightly-2026-02"]);
    expect(existsSync(join(binRoot, "nightly-2026-02", "bin", "demo-bin"))).toBe(true);
  });
});
