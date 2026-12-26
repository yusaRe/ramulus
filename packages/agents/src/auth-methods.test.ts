import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpAdapter, geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { claudeAuthMethods, createClaudeAdapter } from "./claude.ts";
import { codexAuthMethods, createCodexAdapter } from "./codex.ts";
import { AGY_API_KEY_MODE_ENV } from "./internal/acp-discovery.ts";
import {
  discoverNativeLoopbackGateways,
  stripJsonProviderSecrets,
  stripYamlInlineApiKeys,
} from "./internal/native-gateways.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { createPiAdapter, piAuthMethods } from "./pi.ts";
import { inspectNativeEnvironment } from "./software/provenance.ts";
import { fixtureEnv } from "./testing/harness.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe("Built-in Agent Auth Method Descriptors & Native Mock Flows", () => {
  it("exposes complete auth method metadata across Codex, Claude, Pi, Gemini, OpenCode, and additional ACP agents", () => {
    expect(codexAuthMethods.map((m) => m.id)).toEqual(["chatgpt_oauth", "chatgpt_device_code", "api_key", "auth_pty"]);
    expect(claudeAuthMethods.map((m) => m.id)).toEqual(["claudeai_oauth", "console_oauth", "sso_oauth", "api_key"]);
    expect(claudeAuthMethods.find((m) => m.id === "sso_oauth")?.fields.some((f) => f.key === "email")).toBe(true);

    expect(piAuthMethods.map((m) => m.id)).toEqual(["auth_pty", "pi_device_code", "api_key"]);
    expect(piAuthMethods.find((m) => m.id === "auth_pty")?.fields.find((f) => f.key === "provider")?.required).toBe(
      true,
    );
    expect(piAuthMethods.find((m) => m.id === "pi_device_code")?.channel).toBe("cli_device_code");

    const geminiApiKey = geminiConfig.authMethods?.find((m) => m.id === "api_key");
    expect(geminiApiKey?.fields.some((f) => f.key === "baseUrl")).toBe(true);

    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    expect(byId.get("copilot")?.authMethods?.map((m) => m.id)).toEqual([
      "copilot_device_code",
      "copilot_web",
      "api_key",
    ]);
    expect(byId.get("grok")?.logoutArgs).toEqual(["logout"]);
    expect(byId.get("grok")?.authMethods?.map((m) => m.id)).toEqual(["grok_oauth", "grok_device_code", "api_key"]);
    expect(
      byId
        .get("grok")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "baseUrl"),
    ).toBe(true);
    expect(byId.get("devin")?.authMethods?.map((m) => m.id)).toEqual(["auth_pty", "devin_manual_token", "api_key"]);
    expect(byId.get("deepseek-harness")?.authMethods?.find((m) => m.id === "api_key")?.recommendedForLocal).toBe(true);
    expect(
      byId
        .get("cline")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
    expect(
      byId
        .get("goose")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
    expect(
      byId
        .get("omp")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
  });

  it("supports Codex protocol OAuth, device code, API key login, account switch, and logout against fake-codex", async () => {
    const dir = makeTempDir("ramulus-codex-auth-");
    const stateFile = join(dir, "codex-auth.json");
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_AUTH_STATE_FILE: stateFile });
    const adapter = createCodexAdapter({ env: fx.env });

    const oauth = await adapter.auth!.startProtocolLogin!({
      methodId: "chatgpt_oauth",
      inputs: {},
      env: fx.env,
    });
    expect(oauth.browserUrl).toContain("https://auth.openai.com/oauth/authorize");
    await expect(oauth.completed).resolves.toEqual({ success: true, error: null });

    const dev = await adapter.auth!.startProtocolLogin!({
      methodId: "chatgpt_device_code",
      inputs: {},
      env: fx.env,
    });
    expect(dev.deviceCode?.userCode).toBe("CDEX-9042");
    await expect(dev.completed).resolves.toEqual({ success: true, error: null });

    await adapter.auth!.switchAccount!({ accountId: "work-org", env: fx.env });
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ accountId: "work-org" });

    await adapter.auth!.logout!({ env: fx.env });
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ loggedIn: false });
  });

  it("supports OpenCode multi-account isActive detection, switchAccount, and targeted logout against fake-acp", async () => {
    const dir = makeTempDir("ramulus-oc-auth-");
    const stateFile = join(dir, "oc-auth.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        providers: [
          {
            provider: "openai",
            name: "OpenAI",
            connections: [
              { id: "acct-personal", email: "me@example.com", method: "oauth", active: false },
              { id: "acct-work", email: "work@example.com", method: "oauth", active: true },
            ],
          },
        ],
      }),
    );
    const fx = fixtureEnv("opencode", "fake-acp.mjs", {
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: stateFile,
    });
    const bin = fx.env[binaryOverrideVar("opencode")]!;
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });

    const probe1 = await adapter.auth!.probeProfile!(fx.env);
    expect(probe1.state).toBe("authenticated");

    const rawReport = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawReport.auth?.activeAccountId).toBe("acct-work");
    expect(rawReport.auth?.canSwitchAccount).toBe(true);

    await adapter.auth!.switchAccount!({ accountId: "acct-personal", provider: "openai", env: fx.env });
    const rawAfterSwitch = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawAfterSwitch.auth?.activeAccountId).toBe("acct-personal");

    await adapter.auth!.logout!({ provider: "openai", accountId: "acct-work", env: fx.env });
    const rawAfterLogout = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawAfterLogout.auth?.accounts.map((a) => a.id)).toEqual(["acct-personal"]);
  });

  it("supports Grok Build native logout and Pi provider-targeted logout against fake CLIs", async () => {
    const dir = makeTempDir("ramulus-grok-pi-auth-");
    const grokHome = join(dir, ".grok");
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(
      join(grokHome, "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "tok_grok", email: "grok@example.com" } }),
    );
    const grokState = join(dir, "grok-auth-state.json");
    writeFileSync(grokState, JSON.stringify({ loggedIn: true, email: "grok@example.com" }));
    const grokConfig = additionalAcpAgents.find((c) => c.id === "grok")!;
    const grokFx = fixtureEnv("grok", "fake-acp.mjs", {
      GROK_HOME: grokHome,
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: grokState,
    });
    const grokBin = grokFx.env[binaryOverrideVar("grok")]!;
    const grokAdapter = createAcpAdapter(grokConfig, { env: grokFx.env });
    const before = await grokConfig.probeLogin!(grokBin, grokFx.env);
    expect(before.state).toBe("ready");
    expect(before.auth?.canLogout).toBe(true);
    await grokAdapter.auth!.logout!({ env: grokFx.env });
    expect(JSON.parse(readFileSync(grokState, "utf8"))).toMatchObject({ loggedIn: false });

    const piState = join(dir, "pi-auth.json");
    writeFileSync(piState, JSON.stringify({ providers: { anthropic: "oauth", openai: "api_key" } }));
    const piFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_AUTH_STATE_FILE: piState });
    const piAdapter = createPiAdapter({ env: piFx.env });
    await piAdapter.auth!.logout!({ provider: "anthropic", env: piFx.env });
    expect(JSON.parse(readFileSync(piState, "utf8"))).toEqual({ providers: { openai: "api_key" } });

    const claudeState = join(dir, "claude-auth.json");
    writeFileSync(claudeState, JSON.stringify({ loggedIn: true, email: "claude@example.com" }));
    const claudeFx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_AUTH_STATE_FILE: claudeState });
    const claudeAdapter = createClaudeAdapter({ env: claudeFx.env });
    await claudeAdapter.auth!.logout!({ env: claudeFx.env });
    expect(JSON.parse(readFileSync(claudeState, "utf8"))).toMatchObject({ loggedIn: false });
  });

  it("configures liveModeFallback arrays, slow-start timeouts, and hermes defaultEnv accurately", () => {
    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    expect(byId.get("kiro")?.launchModes?.full?.liveModeFallback).toEqual(["trust-all", "yolo", "bypass", "full"]);
    expect(byId.get("kiro")?.launchModes?.full?.preferLiveOverLaunch).toBe(true);
    expect(byId.get("codebuddy")?.launchModes?.full?.liveModeFallback).toEqual([
      "bypassPermissions",
      "bypass_permissions",
      "fullAccess",
      "yolo",
    ]);
    expect(byId.get("qoder")?.catalogTimeoutMs).toBe(45_000);
    expect(byId.get("qoder")?.loginTimeoutMs).toBe(58_000);
    expect(byId.get("deepseek-harness")?.catalogTimeoutMs).toBe(26_000);
    expect(byId.get("hermes")?.catalogTimeoutMs).toBe(55_000);
    expect(byId.get("hermes")?.loginTimeoutMs).toBe(65_000);
    expect(byId.get("hermes")?.defaultEnv).toEqual({ HERMES_DISABLE_LAZY_INSTALLS: "1" });
    expect(byId.get("kiro")?.authMethods?.find((m) => m.id === "kiro_device_code")?.channel).toBe("auth_pty");
    expect(byId.get("kimi")?.authMethods?.find((m) => m.id === "auth_pty")?.channel).toBe("auth_pty");
  });

  it("passes extraArgs before subcommands in qoder/devin probeLogin, sets canLogout=false on env API key, and tolerates JSON banners", {
    timeout: 15_000,
  }, async () => {
    const dir = makeTempDir("ramulus-qoder-devin-extra-");
    const qoderCfg = additionalAcpAgents.find((c) => c.id === "qoder")!;
    const devinCfg = additionalAcpAgents.find((c) => c.id === "devin")!;

    const qoderApiKey = await qoderCfg.probeLogin!("/bin/true", { QODER_API_KEY: "qdr_test" });
    expect(qoderApiKey.state).toBe("ready");
    expect(qoderApiKey.auth?.canLogout).toBe(false);

    const devinApiKey = await devinCfg.probeLogin!("/bin/true", { DEVIN_API_KEY: "apk_test" });
    expect(devinApiKey.state).toBe("ready");
    expect(devinApiKey.auth?.canLogout).toBe(false);

    const fakeQoder = join(dir, "qodercli");
    writeFileSync(
      fakeQoder,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "--config-dir" || args[1] !== ${JSON.stringify(join(dir, "q-prof"))} || args[2] !== "status" || args[3] !== "-o" || args[4] !== "json") {
  console.error("bad argv:", JSON.stringify(args));
  process.exit(2);
}
console.log("[warn] update notice {non-json}");
console.log(JSON.stringify({ logged_in: true, email: "qoder@example.com", plan: "Pro" }));
`,
      "utf8",
    );
    chmodSync(fakeQoder, 0o755);

    const qoderReport = await qoderCfg.probeLogin!(fakeQoder, { HOME: dir, PATH: process.env.PATH }, undefined, [
      "--config-dir",
      join(dir, "q-prof"),
    ]);
    expect(qoderReport.state).toBe("ready");
    expect(qoderReport.auth?.canLogout).toBe(true);
    expect(qoderReport.auth?.accounts[0]).toMatchObject({ email: "qoder@example.com", plan: "Pro" });

    const fakeDevin = join(dir, "devin");
    writeFileSync(
      fakeDevin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "--config" || args[1] !== ${JSON.stringify(join(dir, "d-prof", "config.json"))} || args[2] !== "auth" || args[3] !== "status") {
  console.error("bad argv:", JSON.stringify(args));
  process.exit(2);
}
console.log("Logged in (via Devin).\\n  Email: devin@example.com\\n  Tier: Devin Pro");
`,
      "utf8",
    );
    chmodSync(fakeDevin, 0o755);

    const devinReport = await devinCfg.probeLogin!(fakeDevin, { HOME: dir, PATH: process.env.PATH }, undefined, [
      "--config",
      join(dir, "d-prof", "config.json"),
    ]);
    expect(devinReport.state).toBe("ready");
    expect(devinReport.auth?.accounts[0]).toMatchObject({ email: "devin@example.com", plan: "Devin Pro" });
  });

  it("prevents isolated profile leakage and cloned non-secret false-ready across copilot, omp, cline, goose, dsh, kimi, codebuddy, and agy", async () => {
    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    const dir = makeTempDir("ramulus-isolation-");
    const hostHome = join(dir, "host-home");
    mkdirSync(hostHome, { recursive: true });

    // 1. Copilot: host ~/.copilot has login; isolated COPILOT_HOME / XDG_CONFIG_HOME must NOT leak it.
    mkdirSync(join(hostHome, ".copilot"), { recursive: true });
    writeFileSync(join(hostHome, ".copilot", "hosts.json"), JSON.stringify({ "github.com": { oauth_token: "gho_1" } }));
    writeFileSync(
      join(hostHome, ".copilot", "config.json"),
      JSON.stringify({ last_logged_in_user: { login: "alice" } }),
    );
    const copilotCfg = byId.get("copilot")!;
    const isoCopilotHome = join(dir, "iso-copilot-home");
    const isoCopilotXdg = join(dir, "iso-copilot-xdg");
    mkdirSync(isoCopilotHome, { recursive: true });
    mkdirSync(isoCopilotXdg, { recursive: true });
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, COPILOT_HOME: isoCopilotHome })).state).toBe(
      "needs-login",
    );
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, XDG_CONFIG_HOME: isoCopilotXdg })).state).toBe(
      "needs-login",
    );
    writeFileSync(join(isoCopilotXdg, "hosts.json"), JSON.stringify({ "github.com": { oauth_token: "gho_2" } }));
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, XDG_CONFIG_HOME: isoCopilotXdg })).state).toBe(
      "ready",
    );
    writeFileSync(join(isoCopilotHome, "oauth.json"), JSON.stringify({ token: "gho_3" }));
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, COPILOT_HOME: isoCopilotHome })).state).toBe(
      "ready",
    );

    // 2. OMP: host ~/.omp/agent/auth.json exists; isolated OMP_AGENT_DIR with cloned models.yml must NOT be ready.
    mkdirSync(join(hostHome, ".omp", "agent"), { recursive: true });
    writeFileSync(join(hostHome, ".omp", "agent", "auth.json"), JSON.stringify({ openai: { key: "sk-host" } }));
    const isoOmp = join(dir, "iso-omp");
    mkdirSync(isoOmp, { recursive: true });
    writeFileSync(join(isoOmp, "models.yml"), "providers:\n  magpie:\n    baseUrl: http://127.0.0.1:4100/v1\n");
    const ompCfg = byId.get("omp")!;
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, PI_CODING_AGENT_DIR: isoOmp })).state).toBe(
      "needs-login",
    );
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("needs-login");
    expect(
      (await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp, GEMINI_API_KEY: "AIza-omp" })).state,
    ).toBe("ready");
    writeFileSync(join(isoOmp, "auth.json"), JSON.stringify({}));
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("needs-login");
    writeFileSync(join(isoOmp, "auth.json"), JSON.stringify({ anthropic: { key: "sk-ant" } }));
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("ready");

    // 3. Cline: globalState.json without secrets -> unknown (not ready); GEMINI_API_KEY & secrets.json -> ready.
    const isoCline = join(dir, "iso-cline");
    mkdirSync(join(isoCline, "data"), { recursive: true });
    writeFileSync(join(isoCline, "data", "globalState.json"), JSON.stringify({ apiProvider: "openrouter" }));
    const clineCfg = byId.get("cline")!;
    expect((await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline })).state).toBe("unknown");
    expect(
      (await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline, GEMINI_API_KEY: "AIza-cline" }))
        .state,
    ).toBe("ready");
    writeFileSync(join(isoCline, "data", "secrets.json"), JSON.stringify({ openRouterApiKey: "sk-or-1" }));
    expect((await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline })).state).toBe("ready");

    // 4. Goose: cloned config.yaml with cloud provider and no secrets.yaml -> unknown; ollama/secrets/GEMINI_API_KEY -> ready.
    const isoGooseXdg = join(dir, "iso-goose-xdg");
    mkdirSync(join(isoGooseXdg, "goose"), { recursive: true });
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: openai\nGOOSE_MODEL: gpt-4o\n");
    const gooseCfg = byId.get("goose")!;
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe(
      "unknown",
    );
    expect(
      (
        await gooseCfg.probeLogin!("goose", {
          HOME: hostHome,
          XDG_CONFIG_HOME: isoGooseXdg,
          GEMINI_API_KEY: "AIza-goose",
        })
      ).state,
    ).toBe("ready");
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: ollama\nGOOSE_MODEL: qwen2.5\n");
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe("ready");
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: openai\n");
    writeFileSync(join(isoGooseXdg, "goose", "secrets.yaml"), "OPENAI_API_KEY: sk-goose\n");
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe("ready");

    // 5. DeepSeek Harness: cloned non-secret settings.yaml & config.json -> needs-login; inline apiKey -> ready.
    const isoDsh = join(dir, "iso-dsh");
    mkdirSync(isoDsh, { recursive: true });
    const placeholder = `$${"{DEEPSEEK_API_KEY}"}`;
    writeFileSync(
      join(isoDsh, "settings.yaml"),
      `providers:\n  deepseek:\n    baseURL: https://api.deepseek.com\n    apiKey: "${placeholder}"\n`,
    );
    writeFileSync(join(isoDsh, "config.json"), JSON.stringify({ theme: "dark", maxTokens: 4096 }));
    const dshCfg = byId.get("deepseek-harness")!;
    expect((await dshCfg.probeLogin!("dsh", { HOME: hostHome, DSH_HOME: isoDsh })).state).toBe("needs-login");
    writeFileSync(join(isoDsh, "config.json"), JSON.stringify({ apiKey: "sk-dsh-inline" }));
    expect((await dshCfg.probeLogin!("dsh", { HOME: hostHome, DSH_HOME: isoDsh })).state).toBe("ready");

    // 6. Kimi: cloned config.toml without api_key/oauth must NOT be ready (even when `kimi provider list` echoes it);
    //    legacy ~/.kimi fallback works when KIMI_CODE_HOME is unset.
    const isoKimi = join(dir, "iso-kimi");
    mkdirSync(isoKimi, { recursive: true });
    writeFileSync(
      join(isoKimi, "config.toml"),
      '[providers."managed:kimi-code"]\ntype = "kimi"\napi_key = ""\n\n[providers."managed:kimi-code".oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n',
    );
    const fakeKimi = join(dir, "kimi");
    writeFileSync(
      fakeKimi,
      `#!/usr/bin/env node
console.log("managed:kimi-code  type=kimi  models=0  source=oauth");
`,
      "utf8",
    );
    chmodSync(fakeKimi, 0o755);
    const kimiCfg = byId.get("kimi")!;
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: hostHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi })).state,
    ).toBe("needs-login");

    // Legacy ~/.kimi fallback when KIMI_CODE_HOME is unset
    const legacyHome = join(dir, "legacy-kimi-home");
    mkdirSync(join(legacyHome, ".kimi", "oauth"), { recursive: true });
    writeFileSync(join(legacyHome, ".kimi", "oauth", "kimi-code.json"), JSON.stringify({ access_token: "tok" }));
    expect((await kimiCfg.probeLogin!(fakeKimi, { HOME: legacyHome, PATH: process.env.PATH })).state).toBe("ready");
    // Isolated KIMI_CODE_HOME must NOT leak legacy ~/.kimi credentials
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: legacyHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi }))
        .state,
    ).toBe("needs-login");

    // Inline api_key in config.toml IS authenticated
    writeFileSync(
      join(isoKimi, "config.toml"),
      '[providers.custom]\ntype = "kimi"\nbase_url = "https://example.invalid/v1"\napi_key = "sk-kimi-real"\n',
    );
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: hostHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi })).state,
    ).toBe("ready");

    // 7. CodeBuddy: cloned non-secret models.json must NOT mark ready; models.json with apiKey -> ready.
    const isoCb = join(dir, "iso-codebuddy");
    mkdirSync(isoCb, { recursive: true });
    writeFileSync(join(isoCb, "models.json"), JSON.stringify({ models: [{ id: "glm-4.5", name: "GLM 4.5" }] }));
    const cbCfg = byId.get("codebuddy")!;
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: hostHome, CODEBUDDY_CONFIG_DIR: isoCb })).state).toBe(
      "needs-login",
    );
    writeFileSync(join(isoCb, "models.json"), JSON.stringify({ models: [{ id: "glm-4.5", apiKey: "cb-key-123" }] }));
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: hostHome, CODEBUDDY_CONFIG_DIR: isoCb })).state).toBe("ready");

    // 8. Agy: unrelated shell GEMINI_API_KEY must NOT mark OAuth-mode agy as ready.
    const isoAgy = join(dir, "iso-agy");
    mkdirSync(join(isoAgy, "antigravity-cli"), { recursive: true });
    writeFileSync(join(isoAgy, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "antigravity" }));
    const agyCfg = byId.get("agy")!;
    const agyArgs = ["--gemini-dir", isoAgy, "--app-data-dir", "antigravity-cli"];
    const isolatedEnv = { HOME: hostHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
    const settings = join(isoAgy, "antigravity-cli", "user_settings.pb");
    writeFileSync(settings, "preferences only");
    expect((await agyCfg.probeLogin!("agy", isolatedEnv, undefined, agyArgs)).state).toBe("needs-login");
    writeFileSync(settings, "");
    expect(
      (await agyCfg.probeLogin!("agy", { HOME: hostHome, GEMINI_API_KEY: "AIza-shell" }, undefined, agyArgs)).state,
    ).toBe("needs-login");
    expect(
      (
        await agyCfg.probeLogin!(
          "agy",
          { HOME: hostHome, GEMINI_API_KEY: "AIza-shell", [AGY_API_KEY_MODE_ENV]: "1" },
          undefined,
          agyArgs,
        )
      ).state,
    ).toBe("ready");
    writeFileSync(join(isoAgy, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
    const agyGeminiMode = await agyCfg.probeLogin!(
      "agy",
      { HOME: hostHome, GEMINI_API_KEY: "AIza-shell" },
      undefined,
      agyArgs,
    );
    expect(agyGeminiMode.state).toBe("ready");
    expect(agyGeminiMode.auth?.accounts[0]?.authKind).toBe("api_key");
  });

  it("detects OMP models.yml, Goose custom_providers, OpenCode settings.baseURL, Cline loopback gateway, Claude settings.json, Codex config.toml, and provenance detectedGateway", async () => {
    const dir = makeTempDir("ramulus-native-gateways-");
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    const byId = new Map(additionalAcpAgents.map((a) => [a.id, a]));

    // 1. OMP: models.yml with Magpie gateway + config.yml default role + empty auth.json -> ready custom_gateway!
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    writeFileSync(join(home, ".omp", "agent", "auth.json"), "{}");
    const ompModelsYaml = [
      "providers:",
      "  magpie:",
      "    api: openai-completions",
      "    apiKey: mp_live_secret_12345",
      "    baseUrl: http://127.0.0.1:3425/v1",
      "    models:",
      "      - id: codex/gpt-6-luna",
      "        name: GPT-6 Luna",
      "",
    ].join("\n");
    writeFileSync(join(home, ".omp", "agent", "models.yml"), ompModelsYaml);
    writeFileSync(join(home, ".omp", "agent", "config.yml"), "modelRoles:\n  default: magpie/codex/gpt-6-luna:max\n");
    const ompRes = await byId.get("omp")!.probeLogin!("omp", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(ompRes.state).toBe("ready");
    expect(ompRes.auth?.accounts[0]).toMatchObject({
      id: "omp:magpie",
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
      isActive: true,
    });
    // Secret stripping helper keeps isolated profiles credential-free
    const strippedYaml = stripYamlInlineApiKeys(ompModelsYaml);
    expect(strippedYaml).not.toContain("mp_live_secret_12345");
    expect(strippedYaml).toContain("baseUrl: http://127.0.0.1:3425/v1");
    const strippedJson = stripJsonProviderSecrets(
      JSON.stringify({ providers: { magpie: { baseUrl: "http://127.0.0.1:3425/v1", apiKey: "sk-secret" } } }),
    );
    expect(strippedJson).not.toContain("sk-secret");

    // 2. Goose: custom_providers/magpie.json + config.yaml GOOSE_PROVIDER: magpie -> ready custom_gateway!
    mkdirSync(join(xdg, "goose", "custom_providers"), { recursive: true });
    writeFileSync(join(xdg, "goose", "config.yaml"), "GOOSE_PROVIDER: magpie\nGOOSE_MODEL: gpt-6\n");
    writeFileSync(
      join(xdg, "goose", "custom_providers", "magpie.json"),
      JSON.stringify({
        name: "magpie",
        display_name: "Magpie",
        base_url: "http://127.0.0.1:3425/v1",
        requires_auth: false,
        headers: { Authorization: "Bearer mp_test_tok" },
        models: [{ name: "gpt-6" }],
      }),
    );
    const gooseRes = await byId.get("goose")!.probeLogin!("goose", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(gooseRes.state).toBe("ready");
    expect(gooseRes.auth?.accounts[0]).toMatchObject({
      id: "goose:custom:magpie",
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
    });

    // 3. OpenCode: providers.magpie.settings.baseURL + model prefix -> detects endpoint and marks active!
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    writeFileSync(
      join(xdg, "opencode", "opencode.json"),
      JSON.stringify({
        model: "magpie/codex/gpt-6",
        providers: {
          magpie: {
            name: "Magpie",
            settings: { baseURL: "http://127.0.0.1:4199/v1" },
          },
        },
      }),
    );
    const ocRes = await opencodeConfig.probeLogin!("opencode", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(ocRes.state).toBe("ready");
    expect(ocRes.auth?.accounts[0]).toMatchObject({
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:4199/v1",
      isActive: true,
    });

    // 4. Cline: globalState.json with loopback openAiBaseUrl -> ready custom_gateway!
    mkdirSync(join(home, ".cline", "data"), { recursive: true });
    writeFileSync(
      join(home, ".cline", "data", "globalState.json"),
      JSON.stringify({ actModeApiProvider: "openai", openAiBaseUrl: "http://127.0.0.1:3425/v1" }),
    );
    const clineRes = await byId.get("cline")!.probeLogin!("cline", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(clineRes.state).toBe("ready");
    expect(clineRes.auth?.accounts[0]).toMatchObject({
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
    });

    // 5. Claude settings.json + Codex config.toml -> inspectNativeEnvironment().detectedGateway & loopback discovery!
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "mp_tok" } }),
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"\n');

    const env = { HOME: home, XDG_CONFIG_HOME: xdg };
    expect((await inspectNativeEnvironment("omp", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("goose", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("claude", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("codex", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("opencode", env)).detectedGateway).toBe("127.0.0.1:4199");

    const loopbacks = await discoverNativeLoopbackGateways(env);
    expect(loopbacks.map((l) => l.baseUrl)).toEqual(
      expect.arrayContaining(["http://127.0.0.1:3425/v1", "http://127.0.0.1:4199/v1"]),
    );
  });
});
