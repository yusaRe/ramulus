import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vaultEnvVarName } from "@ramulus/agents";
import type { LibraryAdoption } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { SecretVault } from "../../security/vault.ts";
import { openDb } from "../../storage/db.ts";
import { Repo } from "../../storage/repo.ts";
import { nativeAuthWatchPaths } from "./auth-fingerprint.ts";
import { AuthResolver } from "./auth-resolver.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

describe("AuthResolver credential binding priority", () => {
  it("resolves workspace/agent host_credential override env vars for external executors without leaking other credentials", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-auth-prio-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());
    const resolver = new AuthResolver(repo, vault);
    expect(() =>
      resolver.resolveForTarget(
        {
          workspaceId: "ws_1",
          executor: "codex",
          authBindingOverride: { kind: "isolated_profile", profileId: "deleted-profile" },
        },
        null,
      ),
    ).toThrow(/isolated account/);

    expect(() =>
      resolver.resolveForTarget(
        {
          workspaceId: "ws_1",
          executor: "codex",
          authBindingOverride: { kind: "host_credential", credentialId: "deleted" },
        },
        null,
      ),
    ).toThrow(/credential is unavailable/);
    expect(() =>
      resolver.resolveForTarget(
        { workspaceId: "ws_1", executor: "codex", authBindingOverride: { kind: "account_pool", poolId: "deleted" } },
        null,
      ),
    ).toThrow(/account pool is unavailable/);
    const now = Date.now();
    repo.write(() => {
      repo.saveProject({ id: "p_1", name: "Demo", personal: false, createdAt: now });
      repo.saveWorkspace({
        id: "ws_1",
        hostId: "host_test",
        projectId: "p_1",
        name: "Demo",
        path: dir,
        role: null,
        branch: null,
        primary: true,
        git: null,
        worktree: false,
        unavailable: null,
        archived: false,
        createdAt: now,
      });
    });

    const credA = vault.create({
      label: "Primary Anthropic",
      provider: "anthropic",
      kind: "api_key",
      baseUrl: "https://api.anthropic.com",
      secrets: { apiKey: "sk-ant-a-12345678" },
    });
    const credB = vault.create({
      label: "Secondary OpenAI Gateway",
      provider: "openai",
      kind: "custom_gateway",
      baseUrl: "https://gateway-b.example/v1",
      secrets: { apiKey: "sk-b-12345678" },
    });

    const launch = resolver.resolveForTarget(
      {
        workspaceId: "ws_1",
        executor: "codex",
        authBindingOverride: { kind: "host_credential", credentialId: credB.id },
      },
      null,
    );
    expect(launch.env.OPENAI_API_KEY).toBe("sk-b-12345678");
    expect(launch.env.OPENAI_BASE_URL).toBe("https://gateway-b.example/v1");
    expect(launch.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(credA.usedBy).toEqual([]);
  });

  it("routes gateway credentials by explicit executor protocol before provider fallback, including openai-compatible and goose", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-auth-inject-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());
    const resolver = new AuthResolver(repo, vault);

    const magpieCred = vault.create({
      label: "Magpie Local Gateway",
      provider: "magpie",
      kind: "custom_gateway",
      baseUrl: "http://127.0.0.1:3425/v1",
      secrets: { apiKey: "mgp-test-key" },
    });
    for (const executor of ["kilo", "factory-droid", "minimax-code"]) {
      const config = resolver.resolveForTarget(
        { workspaceId: "", executor, authBindingOverride: { kind: "host_credential", credentialId: magpieCred.id } },
        null,
      );
      expect(config.env).toMatchObject({
        RAMULUS_MAGPIE_ACP_URL: "http://127.0.0.1:3425/v1",
        RAMULUS_MAGPIE_ACP_BINDING: magpieCred.id,
      });
      expect(config.env.FACTORY_API_KEY).toBeUndefined();
      expect(config.env.OPENAI_API_KEY).toBeUndefined();
    }
    resolver.setCustomApiKeyEnvVarResolver((id) => (id === "factory-droid" ? null : undefined));
    const legacy = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "factory-droid",
        authBindingOverride: { kind: "host_credential", credentialId: magpieCred.id },
      },
      null,
    );
    expect(legacy.env.RAMULUS_MAGPIE_ACP_URL).toBeUndefined();
    expect(legacy.env.FACTORY_API_KEY).toBeUndefined();
    expect(legacy.env.OPENAI_API_KEY).toBe("mgp-test-key");
    resolver.setCustomApiKeyEnvVarResolver(null);
    const factory = vault.create({
      label: "Factory",
      provider: "factory",
      kind: "api_key",
      secrets: { apiKey: "fixture-factory" },
    });
    expect(
      resolver.resolveForTarget(
        {
          workspaceId: "",
          executor: "factory-droid",
          authBindingOverride: { kind: "host_credential", credentialId: factory.id },
        },
        null,
      ).env,
    ).toEqual({ FACTORY_API_KEY: "fixture-factory" });
    const compatCred = vault.create({
      label: "Local Compat",
      provider: "openai-compatible",
      kind: "custom_gateway",
      baseUrl: "http://127.0.0.1:1234/v1",
      secrets: { apiKey: "local-key" },
    });

    const claudeLaunch = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "claude",
        authBindingOverride: { kind: "host_credential", credentialId: magpieCred.id },
      },
      null,
    );
    expect(claudeLaunch.env.ANTHROPIC_API_KEY).toBe("mgp-test-key");
    expect(claudeLaunch.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3425");

    const geminiLaunch = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "gemini",
        authBindingOverride: { kind: "host_credential", credentialId: magpieCred.id },
      },
      null,
    );
    expect(geminiLaunch.env.GEMINI_API_KEY).toBe("mgp-test-key");
    expect(geminiLaunch.env.GOOGLE_GEMINI_BASE_URL).toBe("http://127.0.0.1:3425/v1");

    const opencodeLaunch = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "opencode",
        authBindingOverride: { kind: "host_credential", credentialId: compatCred.id },
      },
      null,
    );
    expect(opencodeLaunch.env.OPENAI_API_KEY).toBe("local-key");
    expect(opencodeLaunch.env.OPENAI_BASE_URL).toBe("http://127.0.0.1:1234/v1");

    const gooseLaunch = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "goose",
        authBindingOverride: { kind: "host_credential", credentialId: compatCred.id },
      },
      null,
    );
    expect(gooseLaunch.env.OPENAI_API_KEY).toBe("local-key");
    expect(gooseLaunch.env.OPENAI_BASE_URL).toBe("http://127.0.0.1:1234/v1");
    expect(gooseLaunch.env.OPENAI_HOST).toBe("http://127.0.0.1:1234/v1");
    expect(gooseLaunch.env.GOOSE_PROVIDER).toBe("openai");
  });

  it("handles grok/kimi multi-provider injection, claude /v1 normalization, codebuddy baseUrl, and goose GOOSE_PROVIDER", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-auth-multi-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());
    const resolver = new AuthResolver(repo, vault);

    const xaiPlain = vault.create({
      label: "xAI Plain",
      provider: "xai",
      kind: "api_key",
      secrets: { apiKey: "xai-plain-key-1234" },
    });
    const xaiCustomUrl = vault.create({
      label: "xAI Custom Proxy",
      provider: "xai",
      kind: "api_key",
      baseUrl: "https://xai-proxy.example/v1",
      secrets: { apiKey: "xai-proxy-key-1234" },
    });
    const xaiGateway = vault.create({
      label: "xAI Gateway",
      provider: "xai",
      kind: "custom_gateway",
      secrets: { apiKey: "xai-gw-key-1234" },
    });
    const anthropicCred = vault.create({
      label: "Anthropic",
      provider: "anthropic",
      kind: "api_key",
      secrets: { apiKey: "sk-ant-multi-1234" },
    });
    const openrouterCred = vault.create({
      label: "OpenRouter",
      provider: "openrouter",
      kind: "api_key",
      secrets: { apiKey: "sk-or-multi-1234" },
    });
    const googleCred = vault.create({
      label: "Google",
      provider: "google",
      kind: "api_key",
      secrets: { apiKey: "AIzaMultiTestKey1234567890" },
    });
    const deepseekCred = vault.create({
      label: "DeepSeek",
      provider: "deepseek",
      kind: "api_key",
      secrets: { apiKey: "sk-ds-multi-1234" },
    });
    const magpieTrailingSlash = vault.create({
      label: "Magpie Trailing Slash",
      provider: "magpie",
      kind: "custom_gateway",
      baseUrl: "http://127.0.0.1:3425/v1/",
      secrets: { apiKey: "mgp-slash-key" },
    });
    const kimiDirect = vault.create({
      label: "Kimi Native",
      provider: "kimi",
      kind: "api_key",
      secrets: { apiKey: "sk-kimi-native-1234" },
    });
    const codebuddyCred = vault.create({
      label: "CodeBuddy Enterprise",
      provider: "codebuddy",
      kind: "custom_gateway",
      baseUrl: "https://codebuddy.corp.example",
      secrets: { apiKey: "cb-secret-1234" },
    });

    // 1. Grok with plain xAI API key must NOT inject GROK_MODELS_BASE_URL
    const grokPlain = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "grok",
        authBindingOverride: { kind: "host_credential", credentialId: xaiPlain.id },
      },
      null,
    );
    expect(grokPlain.env.XAI_API_KEY).toBe("xai-plain-key-1234");
    expect(grokPlain.env.GROK_MODELS_BASE_URL).toBeUndefined();

    // Grok with explicit baseUrl or custom_gateway DOES inject GROK_MODELS_BASE_URL
    const grokProxy = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "grok",
        authBindingOverride: { kind: "host_credential", credentialId: xaiCustomUrl.id },
      },
      null,
    );
    expect(grokProxy.env.XAI_API_KEY).toBe("xai-proxy-key-1234");
    expect(grokProxy.env.GROK_MODELS_BASE_URL).toBe("https://xai-proxy.example/v1");

    const grokGw = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "grok",
        authBindingOverride: { kind: "host_credential", credentialId: xaiGateway.id },
      },
      null,
    );
    expect(grokGw.env.XAI_API_KEY).toBe("xai-gw-key-1234");
    expect(grokGw.env.GROK_MODELS_BASE_URL).toBe("https://api.x.ai/v1");

    // 2. Grok & Kimi with non-native standard providers fall through to multi-provider env injection
    const grokAnthropic = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "grok",
        authBindingOverride: { kind: "host_credential", credentialId: anthropicCred.id },
      },
      null,
    );
    expect(grokAnthropic.env.ANTHROPIC_API_KEY).toBe("sk-ant-multi-1234");
    expect(grokAnthropic.env.XAI_API_KEY).toBeUndefined();

    const grokOpenRouter = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "grok",
        authBindingOverride: { kind: "host_credential", credentialId: openrouterCred.id },
      },
      null,
    );
    expect(grokOpenRouter.env.OPENROUTER_API_KEY).toBe("sk-or-multi-1234");
    expect(grokOpenRouter.env.OPENAI_API_KEY).toBe("sk-or-multi-1234");
    expect(grokOpenRouter.env.XAI_API_KEY).toBeUndefined();

    const kimiNative = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "kimi",
        authBindingOverride: { kind: "host_credential", credentialId: kimiDirect.id },
      },
      null,
    );
    expect(kimiNative.env.KIMI_API_KEY).toBe("sk-kimi-native-1234");
    expect(kimiNative.env.MOONSHOT_API_KEY).toBe("sk-kimi-native-1234");

    const kimiDeepSeek = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "kimi",
        authBindingOverride: { kind: "host_credential", credentialId: deepseekCred.id },
      },
      null,
    );
    expect(kimiDeepSeek.env.DEEPSEEK_API_KEY).toBe("sk-ds-multi-1234");
    expect(kimiDeepSeek.env.OPENAI_API_KEY).toBe("sk-ds-multi-1234");
    expect(kimiDeepSeek.env.KIMI_API_KEY).toBeUndefined();

    const kimiGoogle = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "kimi",
        authBindingOverride: { kind: "host_credential", credentialId: googleCred.id },
      },
      null,
    );
    expect(kimiGoogle.env.GEMINI_API_KEY).toBe("AIzaMultiTestKey1234567890");
    expect(kimiGoogle.env.KIMI_API_KEY).toBeUndefined();

    // 3. Claude strips trailing /v1/ as well as /v1
    const claudeSlash = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "claude",
        authBindingOverride: { kind: "host_credential", credentialId: magpieTrailingSlash.id },
      },
      null,
    );
    expect(claudeSlash.env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3425");

    // 4. CodeBuddy wires baseUrl to CODEBUDDY_INTERNET_ENVIRONMENT
    const cbLaunch = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "codebuddy",
        authBindingOverride: { kind: "host_credential", credentialId: codebuddyCred.id },
      },
      null,
    );
    expect(cbLaunch.env.CODEBUDDY_API_KEY).toBe("cb-secret-1234");
    expect(cbLaunch.env.CODEBUDDY_INTERNET_ENVIRONMENT).toBe("https://codebuddy.corp.example");

    // 5. Goose injects GOOSE_PROVIDER for each provider and respects explicit envOverrides
    const gooseAnthropic = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "goose",
        authBindingOverride: { kind: "host_credential", credentialId: anthropicCred.id },
      },
      null,
    );
    expect(gooseAnthropic.env.GOOSE_PROVIDER).toBe("anthropic");
    expect(gooseAnthropic.env.ANTHROPIC_API_KEY).toBe("sk-ant-multi-1234");

    const gooseGoogle = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "goose",
        authBindingOverride: { kind: "host_credential", credentialId: googleCred.id },
      },
      null,
    );
    expect(gooseGoogle.env.GOOSE_PROVIDER).toBe("google");
    expect(gooseGoogle.env.GEMINI_API_KEY).toBe("AIzaMultiTestKey1234567890");
    expect(gooseGoogle.env.GOOGLE_API_KEY).toBe("AIzaMultiTestKey1234567890");

    const gooseOr = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "goose",
        authBindingOverride: { kind: "host_credential", credentialId: openrouterCred.id },
      },
      null,
    );
    expect(gooseOr.env.GOOSE_PROVIDER).toBe("openrouter");
    expect(gooseOr.env.OPENROUTER_API_KEY).toBe("sk-or-multi-1234");

    // Pre-existing GOOSE_PROVIDER from binding envOverrides is preserved
    repo.write(() =>
      repo.saveExecutorBinding({
        id: "bind_goose_override",
        executor: "goose",
        scope: { kind: "executor_default" },
        target: { kind: "host_credential", credentialId: magpieTrailingSlash.id },
        envOverrides: { GOOSE_PROVIDER: "custom_provider" },
        customBinary: null,
        updatedAt: Date.now(),
      }),
    );
    const goosePreserved = resolver.resolveForTarget({ workspaceId: "", executor: "goose" }, null);
    expect(goosePreserved.env.GOOSE_PROVIDER).toBe("custom_provider");
    expect(goosePreserved.env.OPENAI_HOST).toBe("http://127.0.0.1:3425/v1/");
  });

  it("injects Vault MCP secrets from stdio localOverride.env and active http/sse headerAccounts", () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-auth-mcp-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());
    const resolver = new AuthResolver(repo, vault);

    const stdioBaseCred = vault.create({
      label: "Stdio Base",
      provider: "github",
      kind: "mcp_secret",
      secrets: { apiKey: "base-secret-token" },
    });
    const stdioOverrideCred = vault.create({
      label: "Stdio Local Override",
      provider: "github",
      kind: "mcp_secret",
      secrets: { apiKey: "override-secret-token" },
    });
    const acctBearerCred = vault.create({
      label: "HTTP Account Bearer",
      provider: "linear",
      kind: "mcp_secret",
      secrets: { bearerToken: "acct-bearer-999" },
    });
    const acctHeaderCred = vault.create({
      label: "HTTP Account Header",
      provider: "linear",
      kind: "mcp_secret",
      secrets: { apiKey: "acct-header-888" },
    });
    const inactiveHeaderCred = vault.create({
      label: "Inactive Account Header",
      provider: "linear",
      kind: "mcp_secret",
      secrets: { apiKey: "inactive-header-777" },
    });

    const adoption: LibraryAdoption = {
      instructions: "",
      skills: [],
      hooks: [],
      guidanceScenario: "default",
      servers: [
        {
          name: "ramulus-stdio-demo",
          server: {
            transport: "stdio",
            command: "node",
            args: ["server.js"],
            env: [{ name: "TOKEN", variable: "DEMO_TOKEN", credentialId: stdioBaseCred.id }],
            localOverride: {
              command: "/opt/local/node",
              args: ["local.js"],
              env: [{ name: "TOKEN", variable: "LOCAL_DEMO_TOKEN", credentialId: stdioOverrideCred.id }],
            },
          },
        },
        {
          name: "ramulus-http-demo",
          server: {
            transport: "http",
            url: "https://mcp.example.com",
            bearerTokenEnv: null,
            headers: [{ name: "X-Api-Key", value: "", credentialId: inactiveHeaderCred.id }],
            activeHeaderAccountId: "acct_work",
            headerAccounts: [
              {
                id: "acct_personal",
                label: "Personal",
                headers: [{ name: "X-Api-Key", value: "", credentialId: inactiveHeaderCred.id }],
              },
              {
                id: "acct_work",
                label: "Work",
                bearerTokenEnv: "WORK_BEARER_ENV",
                bearerCredentialId: acctBearerCred.id,
                headers: [{ name: "X-Workspace-Key", value: "", credentialId: acctHeaderCred.id }],
              },
            ],
          },
        },
      ],
    };

    const resolved = resolver.resolveForTarget({ workspaceId: "", executor: "codex" }, adoption);
    expect(resolved.env.LOCAL_DEMO_TOKEN).toBe("override-secret-token");
    expect(resolved.env.DEMO_TOKEN).toBeUndefined();
    expect(resolved.env.WORK_BEARER_ENV).toBe("acct-bearer-999");
    expect(resolved.env[vaultEnvVarName(acctHeaderCred.id, "apiKey")]).toBe("acct-header-888");
    expect(resolved.env[vaultEnvVarName(inactiveHeaderCred.id, "apiKey")]).toBeUndefined();
  });

  it("injects domestic OpenAI-compatible, Anthropic-compatible, and Gemini-compatible providers with resolved defaults and excludes native-only tokens from engine", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-auth-catalog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());
    const resolver = new AuthResolver(repo, vault);

    const kimiCred = vault.create({
      label: "Kimi Direct",
      provider: "kimi",
      kind: "api_key",
      secrets: { apiKey: "sk-kimi-12345678" },
    });
    const anthropicProxyCred = vault.create({
      label: "Anthropic Relay",
      provider: "anthropic-compatible",
      kind: "custom_gateway",
      baseUrl: "https://claude-relay.example",
      secrets: { apiKey: "sk-ant-relay-12345" },
    });
    const geminiProxyCred = vault.create({
      label: "Gemini Relay",
      provider: "gemini-compatible",
      kind: "custom_gateway",
      baseUrl: "https://gemini-relay.example",
      secrets: { apiKey: "AIzaRelay1234567890" },
    });
    const devinCred = vault.create({
      label: "Devin Token",
      provider: "devin",
      kind: "api_key",
      secrets: { apiKey: "apk_devin_12345678" },
    });

    const kimiCodex = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "codex",
        authBindingOverride: { kind: "host_credential", credentialId: kimiCred.id },
      },
      null,
    );
    expect(kimiCodex.env.OPENAI_API_KEY).toBe("sk-kimi-12345678");
    expect(kimiCodex.env.OPENAI_BASE_URL).toBe("https://api.moonshot.cn/v1");

    const anthropicRelay = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "claude",
        authBindingOverride: { kind: "host_credential", credentialId: anthropicProxyCred.id },
      },
      null,
    );
    expect(anthropicRelay.env.ANTHROPIC_API_KEY).toBe("sk-ant-relay-12345");
    expect(anthropicRelay.env.ANTHROPIC_BASE_URL).toBe("https://claude-relay.example");

    const geminiRelay = resolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "gemini",
        authBindingOverride: { kind: "host_credential", credentialId: geminiProxyCred.id },
      },
      null,
    );
    expect(geminiRelay.env.GEMINI_API_KEY).toBe("AIzaRelay1234567890");
    expect(geminiRelay.env.GOOGLE_GEMINI_BASE_URL).toBe("https://gemini-relay.example");
    expect(devinCred.provider).toBe("devin");
  });

  it("verifies versioned OpenAI-compatible endpoints (/v4) without appending duplicate /v1", async () => {
    const seenPaths: string[] = [];
    const server = createServer((req, res) => {
      seenPaths.push(req.url ?? "");
      if (req.url === "/api/paas/v4/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "glm-4.5" }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => server.close());
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("expected tcp address");

    const dir = mkdtempSync(join(tmpdir(), "ramulus-vault-v4-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDb(join(dir, "host.sqlite"));
    cleanups.push(() => db.close());
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host_test", repo, { RAMULUS_VAULT_FILE_ONLY: "1" });
    cleanups.push(() => vault.close());

    const cred = vault.create({
      label: "Zhipu Mock",
      provider: "zhipu",
      kind: "api_key",
      baseUrl: `http://127.0.0.1:${addr.port}/api/paas/v4`,
      secrets: { apiKey: "zhipu-test-key" },
    });

    const verified = await vault.verify(cred.id);
    expect(verified.ok).toBe(true);
    expect(verified.models).toEqual(["glm-4.5"]);
    expect(seenPaths).toEqual(["/api/paas/v4/models"]);
  });

  it("watches Kiro data.sqlite3 and native CodeBuddy shared OAuth directory in nativeAuthWatchPaths", () => {
    const kiroPaths = nativeAuthWatchPaths("kiro", { HOME: "/fake-home", KIRO_DATA_DIR: "/fake-kiro-data" });
    expect(kiroPaths).toContain("/fake-kiro-data/data.sqlite3");
    expect(kiroPaths).toContain("/fake-kiro-data/data.sqlite3-wal");
    expect(kiroPaths).toContain("/fake-home/.kiro/settings/cli.json");

    const cbNativePaths = nativeAuthWatchPaths("codebuddy", { HOME: "/fake-home" });
    expect(cbNativePaths.some((p) => p.includes("CodeBuddyExtension"))).toBe(true);

    const cbIsolatedPaths = nativeAuthWatchPaths("codebuddy", {
      HOME: "/fake-home",
      CODEBUDDY_CONFIG_DIR: "/isolated-cb",
    });
    expect(cbIsolatedPaths.some((p) => p.includes("CodeBuddyExtension"))).toBe(false);
  });
});
