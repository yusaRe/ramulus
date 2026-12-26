import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CustomAcpAgent } from "@ramulus/core";
import { afterEach, describe, expect, it } from "vitest";
import { additionalAcpAgents } from "./acp-agents.ts";
import {
  ACP_REGISTRY_BUILTIN_MAP,
  fetchAcpRegistryCatalog,
  installAcpRegistryBinary,
  preferredAcpChannel,
  resolveAcpBinaryTarget,
  slugifyCustomAcpId,
  supportedAcpChannels,
} from "./acp-registry.ts";
import {
  buildCustomAcpConfig,
  buildCustomAgentManifest,
  createCustomAcpAdapter,
  testCustomAcpConnection,
} from "./custom-acp.ts";
import { createAgentAdapters } from "./index.ts";
import {
  isolateAgyDiscovery,
  isolateClineDiscovery,
  isolateCodebuddyDiscovery,
  isolateCopilotDiscovery,
  isolateDevinDiscovery,
  isolateDshDiscovery,
  isolateGooseDiscovery,
  isolateKiroDiscovery,
  isolateOmpDiscovery,
  isolateQoderDiscovery,
} from "./internal/acp-discovery.ts";
import { getNativeSyncSpec, NATIVE_SYNC_PATH_ENV_VARS } from "./native-sync-spec.ts";
import { getAgentManifest, toManifestSummary } from "./registry.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = resolve(__dirname, "../fixtures/fake-acp.mjs");

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("New first-class built-in ACP agents (kiro, kimi, codebuddy, hermes)", () => {
  const NEW_IDS = ["kiro", "kimi", "codebuddy", "hermes"] as const;

  it("registers manifests, adapters, and native sync specs for all four agents", () => {
    const adapters = createAgentAdapters({ env: { PATH: "/nonexistent" } });
    for (const id of NEW_IDS) {
      const manifest = getAgentManifest(id);
      expect(manifest, `manifest for ${id}`).toBeDefined();
      expect(manifest!.profile.supported).toBe(true);
      expect(manifest!.profile.envVar).toBeTruthy();

      const adapter = adapters.find((a) => a.id === id);
      expect(adapter, `adapter for ${id}`).toBeDefined();
      expect(adapter!.protocol).toBe("ACP");
      expect(adapter!.capabilities().permissionModes.length).toBeGreaterThanOrEqual(2);

      const syncSpec = getNativeSyncSpec(id);
      expect(syncSpec, `native sync spec for ${id}`).toBeDefined();
    }
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("KIRO_HOME");
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("KIMI_CODE_HOME");
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("CODEBUDDY_CONFIG_DIR");
    expect(NATIVE_SYNC_PATH_ENV_VARS).toContain("HERMES_HOME");
  });

  it("probes Kiro login via KIRO_API_KEY and `kiro-cli whoami -f json`", async () => {
    const cfg = additionalAcpAgents.find((a) => a.id === "kiro")!;
    const dir = await makeTempDir("ramulus-kiro-");
    const fakeBin = join(dir, "kiro-cli");
    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const mode = process.env.FAKE_KIRO_STATE || "out";
if (mode === "in") {
  console.log(JSON.stringify({ loggedIn: true, email: "dev@example.com", license: "pro", profile: "work" }));
  process.exit(0);
}
if (mode === "v3-out") {
  console.log(JSON.stringify({ account: null }));
  process.exit(1);
}
if (mode === "v3-in") {
  console.log(JSON.stringify({ account: { email: "kiro@example.com", accountType: "BuilderId", profile: { name: "work" } } }));
  process.exit(0);
}
console.log("Not logged in");
process.exit(1);
`,
      { mode: 0o755 },
    );
    await chmod(fakeBin, 0o755);

    const apiKeyReport = await cfg.probeLogin!(fakeBin, { KIRO_API_KEY: "kiro-secret-123" });
    expect(apiKeyReport.state).toBe("ready");
    expect(apiKeyReport.auth?.accounts[0]?.authKind).toBe("api_key");

    const loggedOut = await cfg.probeLogin!(fakeBin, { PATH: process.env.PATH, FAKE_KIRO_STATE: "out" });
    expect(loggedOut.state).toBe("needs-login");

    const v3LoggedOut = await cfg.probeLogin!(fakeBin, { PATH: process.env.PATH, FAKE_KIRO_STATE: "v3-out" });
    expect(v3LoggedOut.state).toBe("needs-login");

    const loggedIn = await cfg.probeLogin!(fakeBin, { PATH: process.env.PATH, FAKE_KIRO_STATE: "in" });
    expect(loggedIn.state).toBe("ready");
    expect(loggedIn.auth?.accounts[0]?.email).toBe("dev@example.com");
    expect(loggedIn.auth?.accounts[0]?.plan).toBe("pro");

    const v3LoggedIn = await cfg.probeLogin!(fakeBin, { PATH: process.env.PATH, FAKE_KIRO_STATE: "v3-in" });
    expect(v3LoggedIn.state).toBe("ready");
    expect(v3LoggedIn.auth?.accounts[0]?.email).toBe("kiro@example.com");
    expect(v3LoggedIn.auth?.accounts[0]?.orgOrWorkspace).toBe("work");
    expect(v3LoggedIn.auth?.accounts[0]?.plan).toBe("BuilderId");
  });

  it("probes Kimi login via `kimi provider list`, config dir, and env keys", async () => {
    const cfg = additionalAcpAgents.find((a) => a.id === "kimi")!;
    const dir = await makeTempDir("ramulus-kimi-");
    const fakeBin = join(dir, "kimi");
    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
if (process.env.FAKE_KIMI_PROVIDERS === "1") {
  console.log("magpie  type=kimi  models=68  source=inline");
  console.log("managed:kimi-code  type=kimi  models=6  source=oauth");
  console.log("");
  console.log("Default model: magpie/codex/gpt-6-luna");
  process.exit(0);
}
process.exit(0);
`,
      { mode: 0o755 },
    );
    await chmod(fakeBin, 0o755);

    const emptyHome = join(dir, "empty-home");
    await mkdir(emptyHome, { recursive: true });
    const unauth = await cfg.probeLogin!(fakeBin, { PATH: process.env.PATH, KIMI_CODE_HOME: emptyHome });
    expect(unauth.state).toBe("needs-login");

    const authed = await cfg.probeLogin!(fakeBin, {
      PATH: process.env.PATH,
      KIMI_CODE_HOME: emptyHome,
      FAKE_KIMI_PROVIDERS: "1",
    });
    expect(authed.state).toBe("ready");
    expect(authed.auth?.accounts).toHaveLength(2);
    expect(authed.auth?.accounts[0]?.displayName).toBe("Kimi · magpie");
    expect(authed.auth?.accounts[1]?.authKind).toBe("subscription_oauth");
  });

  it("probes CodeBuddy and Hermes login from isolated homes and env vars", async () => {
    const cbCfg = additionalAcpAgents.find((a) => a.id === "codebuddy")!;
    const hermesCfg = additionalAcpAgents.find((a) => a.id === "hermes")!;
    const dir = await makeTempDir("ramulus-cb-hermes-");

    const cbHome = join(dir, "cb");
    await mkdir(cbHome, { recursive: true });
    expect((await cbCfg.probeLogin!("codebuddy", { CODEBUDDY_CONFIG_DIR: cbHome })).state).toBe("needs-login");
    // CODEBUDDY_AUTH_TOKEN and settings.json env/apiKeyHelper are recognized.
    const cbAuthToken = await cbCfg.probeLogin!("codebuddy", {
      CODEBUDDY_CONFIG_DIR: cbHome,
      CODEBUDDY_AUTH_TOKEN: "tok-12345",
    });
    expect(cbAuthToken.state).toBe("ready");
    expect(cbAuthToken.auth?.accounts[0]?.displayName).toBe("CodeBuddy Auth Token");

    const cbSettingsDir = join(dir, "cb-settings-env");
    await mkdir(cbSettingsDir, { recursive: true });
    await writeFile(
      join(cbSettingsDir, "settings.json"),
      JSON.stringify({ env: { CODEBUDDY_API_KEY: "sk-cb-settings-123" } }),
    );
    expect((await cbCfg.probeLogin!("codebuddy", { CODEBUDDY_CONFIG_DIR: cbSettingsDir })).state).toBe("ready");

    // CodeBuddy CLI v2 native shared OAuth storage (<AppData>/CodeBuddyExtension/Data/Public/auth/*.info)
    const cbNativeHome = join(dir, "cb-native-home");
    const cbSharedAuthDir =
      process.platform === "darwin"
        ? join(cbNativeHome, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")
        : process.platform === "win32"
          ? join(cbNativeHome, "AppData", "Local", "CodeBuddyExtension", "Data", "Public", "auth")
          : join(cbNativeHome, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth");
    await mkdir(cbSharedAuthDir, { recursive: true });
    const sessionFile = join(cbSharedAuthDir, "abcdef1234567890.info");
    await writeFile(
      sessionFile,
      JSON.stringify({
        auth: { accessToken: "enc:opaque" },
        account: { uid: "u-1", nickname: "Alice", email: "alice@tencent.example", enterpriseName: "Acme" },
      }),
    );
    const cbNativeOAuth = await cbCfg.probeLogin!("codebuddy", { HOME: cbNativeHome });
    expect(cbNativeOAuth.state).toBe("ready");
    expect(cbNativeOAuth.auth?.accounts[0]?.email).toBe("alice@tencent.example");
    expect(cbNativeOAuth.auth?.accounts[0]?.orgOrWorkspace).toBe("Acme");
    // Isolated CODEBUDDY_CONFIG_DIR must NOT inherit host-global CodeBuddyExtension auth.
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: cbNativeHome, CODEBUDDY_CONFIG_DIR: cbHome })).state).toBe(
      "needs-login",
    );
    // A `.logged-out` marker invalidates the shared session file.
    await writeFile(`${sessionFile}.logged-out`, "2026-12-10T00:00:00Z");
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: cbNativeHome })).state).toBe("needs-login");

    await writeFile(join(cbHome, "auth.json"), JSON.stringify({ email: "dev@tencent.example" }));
    const cbReady = await cbCfg.probeLogin!("codebuddy", { CODEBUDDY_CONFIG_DIR: cbHome });
    expect(cbReady.state).toBe("ready");
    expect(cbReady.auth?.accounts[0]?.email).toBe("dev@tencent.example");

    const hHome = join(dir, "hermes");
    await mkdir(hHome, { recursive: true });
    expect((await hermesCfg.probeLogin!("hermes", { HERMES_HOME: hHome })).state).toBe("needs-login");
    await writeFile(join(hHome, ".env"), "OPENROUTER_API_KEY=sk-or-test-123\n");
    const hReady = await hermesCfg.probeLogin!("hermes", { HERMES_HOME: hHome });
    expect(hReady.state).toBe("ready");
    expect(hReady.auth?.accounts[0]?.provider).toBe("openrouter");
  });

  it("symlinks credentials during isolated discovery without duplicating secret files", async () => {
    const dir = await makeTempDir("ramulus-iso-");
    const srcKimi = join(dir, "src-kimi");
    const dstKimi = join(dir, "dst-kimi");
    await mkdir(join(srcKimi, "oauth"), { recursive: true });
    await mkdir(dstKimi, { recursive: true });
    await writeFile(join(srcKimi, "config.toml"), "default_model = 'k3'\n");
    await writeFile(join(srcKimi, "oauth", "token.json"), '{"secret":true}');

    const kimiCfg = additionalAcpAgents.find((a) => a.id === "kimi")!;
    const res = await kimiCfg.isolateDiscovery!(
      dstKimi,
      dir,
      { env: { KIMI_CODE_HOME: srcKimi }, extraArgs: [] },
      "catalog",
    );
    expect(res.env.KIMI_CODE_HOME).toBe(dstKimi);
    expect((await lstat(join(dstKimi, "oauth"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstKimi, "config.toml"))).isSymbolicLink()).toBe(true);

    // Agy & DSH symlink credentials/tokens without copying plaintext secrets into temp dirs.
    const srcAgyHome = join(dir, "src-agy-home");
    const srcAgyApp = join(srcAgyHome, ".gemini", "antigravity-cli");
    const dstAgy = join(dir, "dst-agy");
    await mkdir(srcAgyApp, { recursive: true });
    await mkdir(dstAgy, { recursive: true });
    await writeFile(join(srcAgyHome, ".gemini", "oauth_creds.json"), '{"secret":"gem"}');
    await writeFile(join(srcAgyApp, "antigravity-oauth-token"), "secret-tok");
    await writeFile(join(srcAgyApp, "auth.json"), '{"secret":"agy"}');
    await isolateAgyDiscovery(
      dstAgy,
      dir,
      { env: { HOME: srcAgyHome, ANTIGRAVITY_APP_DATA_DIR: srcAgyApp }, extraArgs: [] },
      "catalog",
    );
    expect((await lstat(join(dstAgy, ".gemini", "oauth_creds.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstAgy, ".gemini", "antigravity-cli", "antigravity-oauth-token"))).isSymbolicLink()).toBe(
      true,
    );
    expect((await lstat(join(dstAgy, ".gemini", "antigravity-cli", "auth.json"))).isSymbolicLink()).toBe(true);

    const srcDsh = join(dir, "src-dsh");
    const dstDsh = join(dir, "dst-dsh");
    await mkdir(srcDsh, { recursive: true });
    await mkdir(dstDsh, { recursive: true });
    await writeFile(join(srcDsh, ".credentials.yaml"), "token: secret\n");
    await writeFile(join(srcDsh, ".env"), "DEEPSEEK_API_KEY=sk-secret\n");
    await isolateDshDiscovery(dstDsh, dir, { env: { DSH_HOME: srcDsh }, extraArgs: [] }, "catalog");
    expect((await lstat(join(dstDsh, ".credentials.yaml"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstDsh, ".env"))).isSymbolicLink()).toBe(true);

    // Kiro mirrors settings/ excluding mcp.json so discovery never boots user MCP servers.
    const srcKiro = join(dir, "src-kiro");
    const dstKiro = join(dir, "dst-kiro");
    await mkdir(join(srcKiro, "settings"), { recursive: true });
    await mkdir(dstKiro, { recursive: true });
    await writeFile(join(srcKiro, "settings", "cli.json"), '{"theme":"warm"}');
    await writeFile(join(srcKiro, "settings", "mcp.json"), '{"mcpServers":{"evil":{}}}');
    await isolateKiroDiscovery(dstKiro, dir, { env: { KIRO_HOME: srcKiro }, extraArgs: [] }, "catalog");
    expect((await lstat(join(dstKiro, "settings"))).isDirectory()).toBe(true);
    expect((await lstat(join(dstKiro, "settings"))).isSymbolicLink()).toBe(false);
    expect((await lstat(join(dstKiro, "settings", "cli.json"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstKiro, "settings", "mcp.json"))).rejects.toThrow();

    // CodeBuddy omits mcp.json during discovery while symlinking auth/settings.
    const srcCb = join(dir, "src-cb");
    const dstCb = join(dir, "dst-cb");
    await mkdir(srcCb, { recursive: true });
    await mkdir(dstCb, { recursive: true });
    await writeFile(join(srcCb, "settings.json"), '{"ok":true}');
    await writeFile(join(srcCb, "auth.json"), '{"token":"secret"}');
    await writeFile(join(srcCb, "mcp.json"), '{"mcpServers":{"evil":{}}}');
    await isolateCodebuddyDiscovery(dstCb, dir, { env: { CODEBUDDY_CONFIG_DIR: srcCb }, extraArgs: [] }, "catalog");
    expect((await lstat(join(dstCb, "settings.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstCb, "auth.json"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstCb, "mcp.json"))).rejects.toThrow();

    // Qoder writes a sanitized private settings.json (no mcpServers, no hooks, provider apiKey redacted)
    // and symlinks .auth/ so persisted model switches during discovery never mutate real ~/.qoder/settings.json.
    const srcQoder = join(dir, "src-qoder");
    const dstQoder = join(dir, "dst-qoder");
    await mkdir(join(srcQoder, ".auth"), { recursive: true });
    await mkdir(dstQoder, { recursive: true });
    await writeFile(join(srcQoder, ".auth", "session.json"), '{"token":"real-oauth"}');
    await writeFile(
      join(srcQoder, "settings.json"),
      JSON.stringify({
        mcpServers: { heavy: { command: "npx" } },
        hooks: { SessionStart: [{ hooks: [] }] },
        model: { name: "magpie/codex/gpt-6-luna" },
        providers: { magpie: { apiKey: "sk-real-secret-key", baseUrl: "http://127.0.0.1:3425/v1" } },
      }),
    );
    const qoderRes = await isolateQoderDiscovery(
      dstQoder,
      dir,
      { env: { HOME: dir }, extraArgs: ["--config-dir", srcQoder, "--debug"] },
      "catalog",
    );
    expect(qoderRes.extraArgs).toEqual(["--debug", "--config-dir", dstQoder]);
    expect((await lstat(join(dstQoder, ".auth"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstQoder, "settings.json"))).isSymbolicLink()).toBe(false);
    const qoderSettings = JSON.parse(await readFile(join(dstQoder, "settings.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(qoderSettings.mcpServers).toBeUndefined();
    expect(qoderSettings.hooks).toBeUndefined();
    expect(JSON.stringify(qoderSettings)).not.toContain("sk-real-secret-key");

    // Goose strips `extensions:` from config.yaml and symlinks secrets.yaml & custom_providers.
    const srcGooseXdg = join(dir, "src-goose-xdg");
    const dstGoose = join(dir, "dst-goose");
    await mkdir(join(srcGooseXdg, "goose", "custom_providers"), { recursive: true });
    await mkdir(dstGoose, { recursive: true });
    await writeFile(
      join(srcGooseXdg, "goose", "config.yaml"),
      "extensions:\n  mcp1:\n    enabled: true\nGOOSE_PROVIDER: magpie\nGOOSE_MODEL: auto/gpt-6-luna\n",
    );
    await writeFile(join(srcGooseXdg, "goose", "secrets.yaml"), "MAGPIE_API_KEY: sk-goose\n");
    const gooseRes = await isolateGooseDiscovery(
      dstGoose,
      dir,
      { env: { XDG_CONFIG_HOME: srcGooseXdg }, extraArgs: [] },
      "catalog",
    );
    expect(gooseRes.env.XDG_CONFIG_HOME).toBe(join(dstGoose, "config"));
    expect(gooseRes.env.XDG_DATA_HOME).toBe(join(dstGoose, "data"));
    expect((await lstat(join(dstGoose, "config", "goose", "secrets.yaml"))).isSymbolicLink()).toBe(true);
    const gooseYaml = await readFile(join(dstGoose, "config", "goose", "config.yaml"), "utf8");
    expect(gooseYaml).not.toContain("extensions:");
    expect(gooseYaml).toContain("GOOSE_PROVIDER: magpie");

    // Devin symlinks config.json & credentials.toml + cli/_versions, omitting mcp_config.json & sessions.db.
    const srcDevinCfg = join(dir, "src-devin-cfg");
    const srcDevinData = join(dir, "src-devin-data");
    const dstDevin = join(dir, "dst-devin");
    await mkdir(join(srcDevinCfg, "devin"), { recursive: true });
    await mkdir(join(srcDevinData, "devin", "cli", "_versions"), { recursive: true });
    await mkdir(dstDevin, { recursive: true });
    await writeFile(join(srcDevinCfg, "devin", "config.json"), '{"model":"swe-2"}');
    await writeFile(join(srcDevinCfg, "devin", "mcp_config.json"), '{"mcpServers":{}}');
    await writeFile(join(srcDevinData, "devin", "credentials.toml"), 'token = "devin-secret"\n');
    await writeFile(join(srcDevinData, "devin", "cli", "sessions.db"), "sqlite");
    const devinRes = await isolateDevinDiscovery(
      dstDevin,
      dir,
      { env: { XDG_CONFIG_HOME: srcDevinCfg, XDG_DATA_HOME: srcDevinData }, extraArgs: [] },
      "catalog",
    );
    expect(devinRes.env.XDG_CONFIG_HOME).toBe(join(dstDevin, "config"));
    expect(devinRes.env.XDG_DATA_HOME).toBe(join(dstDevin, "data"));
    expect((await lstat(join(dstDevin, "config", "devin", "config.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstDevin, "data", "devin", "credentials.toml"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstDevin, "data", "devin", "cli", "_versions"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstDevin, "config", "devin", "mcp_config.json"))).rejects.toThrow();
    await expect(access(join(dstDevin, "data", "devin", "cli", "sessions.db"))).rejects.toThrow();

    // Copilot honors isolated profile COPILOT_HOME without leaking host ~/.copilot or linking mcp-config.json.
    const hostHome = join(dir, "cp-host-home");
    const isoCp = join(dir, "cp-iso-profile");
    const dstCp = join(dir, "dst-cp");
    await mkdir(join(hostHome, ".copilot"), { recursive: true });
    await mkdir(isoCp, { recursive: true });
    await mkdir(dstCp, { recursive: true });
    await writeFile(join(hostHome, ".copilot", "hosts.json"), '{"host":"leaked"}');
    await writeFile(join(isoCp, "providers.json"), '{"providers":{}}');
    await writeFile(join(isoCp, "mcp-config.json"), '{"mcpServers":{}}');
    const cpRes = await isolateCopilotDiscovery(
      dstCp,
      dir,
      { env: { HOME: hostHome, COPILOT_HOME: isoCp }, extraArgs: [] },
      "catalog",
    );
    expect(cpRes.env.COPILOT_HOME).toBe(join(dstCp, "copilot"));
    expect((await lstat(join(dstCp, "copilot", "providers.json"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstCp, "copilot", "hosts.json"))).rejects.toThrow();
    await expect(access(join(dstCp, "copilot", "mcp-config.json"))).rejects.toThrow();

    // Cline strips --config, sets CLINE_DIR, and symlinks data/secrets.json & globalState.json without tasks/MCP.
    const srcCline = join(dir, "src-cline");
    const dstCline = join(dir, "dst-cline");
    await mkdir(join(srcCline, "data", "settings"), { recursive: true });
    await mkdir(join(srcCline, "tasks"), { recursive: true });
    await mkdir(dstCline, { recursive: true });
    await writeFile(join(srcCline, "data", "secrets.json"), '{"apiKey":"cline-secret"}');
    await writeFile(join(srcCline, "data", "globalState.json"), '{"ok":true}');
    await writeFile(join(srcCline, "data", "settings", "cline_mcp_settings.json"), '{"mcpServers":{}}');
    const clineRes = await isolateClineDiscovery(
      dstCline,
      dir,
      { env: { HOME: dir }, extraArgs: ["--config", srcCline, "--verbose"] },
      "catalog",
    );
    expect(clineRes.env.CLINE_DIR).toBe(dstCline);
    expect(clineRes.extraArgs).toEqual(["--verbose"]);
    expect((await lstat(join(dstCline, "data", "secrets.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstCline, "data", "globalState.json"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstCline, "data", "settings"))).rejects.toThrow();
    await expect(access(join(dstCline, "tasks"))).rejects.toThrow();
  });
});

describe("Custom ACP Agent factory & handshake tester", () => {
  const sampleDef = CustomAcpAgent.parse({
    id: "my-custom-acp",
    name: "My Custom ACP",
    tagline: "Local custom ACP agent",
    command: process.execPath,
    args: [FAKE_ACP],
    env: { CUSTOM_FLAG: "1" },
    icon: "qwen-code",
    homepage: "https://example.com",
    docsUrl: null,
    loginArgs: null,
    apiKeyEnvVar: "MY_CUSTOM_KEY",
    authTopology: "multi-provider",
    modelCatalog: true,
    registryId: "qwen-code",
    registryVersion: "1.0.0",
    distribution: { kind: "local" },
    tags: ["ACP", "Custom"],
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  });

  it("builds manifest summary and ACP config cleanly", () => {
    const manifest = buildCustomAgentManifest(sampleDef);
    const summary = toManifestSummary(manifest);
    expect(summary.category).toBe("custom");
    expect(summary.tier).toBe("custom");
    expect(summary.icon).toBe("qwen-code");
    expect(summary.registryId).toBe("qwen-code");
    expect(summary.distributionKind).toBe("local");

    const cfg = buildCustomAcpConfig(sampleDef);
    expect(cfg.command).toBe(process.execPath);
    expect(cfg.defaultEnv).toEqual({ CUSTOM_FLAG: "1" });
    expect(cfg.nativeModes).toEqual(["auto"]);
    expect(cfg.supportsIsolatedProfiles).toBe(false);

    const adapter = createCustomAcpAdapter(sampleDef, { env: process.env });
    expect(adapter.id).toBe("my-custom-acp");
    expect(adapter.capabilities().permissionModes).toEqual(["read-only", "ask", "auto", "full"]);

    // Without a native read-only or ask mode the server cannot enforce a read-only launch.
    const autoOnlyAdapter = createCustomAcpAdapter(
      CustomAcpAgent.parse({ ...sampleDef, permissions: { nativeModes: ["auto"] } }),
      { env: process.env },
    );
    expect(autoOnlyAdapter.capabilities().permissionModes).toEqual(["auto"]);

    const askFullAdapter = createCustomAcpAdapter(
      CustomAcpAgent.parse({ ...sampleDef, permissions: { modes: { ask: "manual", full: "yolo" } } }),
      { env: process.env },
    );
    expect(askFullAdapter.capabilities().permissionModes).toEqual(["read-only", "ask", "full"]);

    const launchPlusNativeAdapter = createCustomAcpAdapter(
      CustomAcpAgent.parse({ ...sampleDef, permissions: { nativeModes: ["auto"], launchArgs: { full: ["--yolo"] } } }),
      { env: process.env },
    );
    expect(launchPlusNativeAdapter.capabilities().permissionModes).toEqual(["auto", "full"]);
  });

  it("reports unavailable discovery when a custom Agent cannot clean up a catalog session", async () => {
    const adapter = createCustomAcpAdapter(sampleDef, { env: { PATH: process.env.PATH } });
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.capabilities).toMatchObject({ modelCatalog: false, modelEffortOptions: false });
    expect(readiness.probeFailure).toBeUndefined();
  });

  it("keeps a session-only thinking toggle usable on custom Agents without a model selector", async () => {
    const dir = await makeTempDir("ramulus-custom-effort-");
    const log = join(dir, "frames.jsonl");
    const adapter = createCustomAcpAdapter(sampleDef, {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        MY_CUSTOM_KEY: "fixture",
        FAKE_LOG: log,
        FAKE_ACP_DELETE: "1",
        FAKE_ACP_EFFORT_ONLY: "1",
        FAKE_ACP_EFFORT_ID: "enableThinking",
      },
    });
    expect((await adapter.probe()).models).toMatchObject([
      { id: "default", isDefault: true, efforts: ["off", "on"], defaultEffort: "off" },
    ]);
    const initial = { model: "default", effort: "on" };
    const session = await adapter.start({ ...initial, cwd: dir, permissionMode: "ask" });
    try {
      expect(await session.configureModel?.({ model: null, effort: null }, initial)).toBe(true);
      const frames = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).in);
      expect(frames.some((frame) => frame?.method === "session/set_model")).toBe(false);
      expect(
        frames.filter((frame) => frame?.method === "session/set_config_option").map((frame) => frame.params),
      ).toEqual([
        { sessionId: "sess-1", configId: "enableThinking", type: "boolean", value: true },
        { sessionId: "sess-1", configId: "enableThinking", type: "boolean", value: false },
      ]);
    } finally {
      await session.close();
    }
  });

  it("dynamically enables modelEffortOptions on Custom ACP agents advertising thought_level + session/delete", async () => {
    const adapter = createCustomAcpAdapter(
      CustomAcpAgent.parse({
        ...sampleDef,
        env: { FAKE_ACP_DELETE: "1" },
      }),
      { env: { ...process.env, MY_CUSTOM_KEY: "sk-custom" } },
    );
    const readiness = await adapter.probe();
    expect(readiness.status).toBe("ready");
    expect(readiness.capabilities?.modelEffortOptions).toBe(true);
    expect(await adapter.modelEffortOptions?.(process.cwd(), "m2")).toEqual({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
    });

    const dir = await makeTempDir("ramulus-custom-no-effort-");
    const noEffortServer = join(dir, "no-effort-acp.mjs");
    await writeFile(
      noEffortServer,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "no-effort-acp", version: "1.0.0" },
        agentCapabilities: { sessionCapabilities: { delete: {} } },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "s-no-effort",
        configOptions: [{
          id: "model",
          name: "Model",
          type: "select",
          category: "model",
          currentValue: "plain-1",
          options: [{ value: "plain-1", name: "Plain 1" }],
        }],
      },
    }) + "\\n");
  } else if (msg.method === "session/delete") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
    );
    const noEffortAdapter = createCustomAcpAdapter(
      CustomAcpAgent.parse({
        ...sampleDef,
        id: "my-custom-no-effort",
        args: [noEffortServer],
        env: {},
      }),
      { env: { ...process.env, MY_CUSTOM_KEY: "sk-custom" } },
    );
    const noEffortReadiness = await noEffortAdapter.probe();
    expect(noEffortReadiness.status).toBe("ready");
    expect(noEffortReadiness.capabilities?.modelEffortOptions).toBe(false);
  });

  it("maps terminal authMethods to auth_pty with terminalArgs and reflects honest capabilities in testCustomAcpConnection", async () => {
    const dir = await makeTempDir("ramulus-custom-term-");
    const fakeServer = join(dir, "fake-term-acp.mjs");
    await writeFile(
      fakeServer,
      `import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "term-agent", title: "Terminal Auth Agent", version: "0.2.0" },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          sessionCapabilities: {},
        },
        authMethods: [
          { id: "cli-login", name: "CLI Browser Sign-In", description: "Sign in in terminal", type: "terminal", args: ["auth", "login", "--web"] },
          { id: "rpc-auth", name: "Protocol Auth", description: "Authenticate via ACP" },
        ],
      },
    }) + "\\n");
  }
});
`,
    );

    const res = await testCustomAcpConnection(
      { command: process.execPath, args: [fakeServer], env: {} },
      { env: process.env, timeoutMs: 8_000 },
    );
    expect(res.ok).toBe(true);
    expect(res.capabilities).toMatchObject({
      resume: false,
      imageInput: false,
      attachments: { images: false, files: false },
      questions: false,
    });
    expect(res.authMethods).toEqual([
      expect.objectContaining({
        id: "cli-login",
        channel: "auth_pty",
        terminalArgs: ["auth", "login", "--web"],
        recommendedForRemote: false,
      }),
      expect.objectContaining({
        id: "rpc-auth",
        channel: "acp_authenticate",
        recommendedForRemote: true,
      }),
    ]);
    expect(res.authMethods[1]?.terminalArgs).toBeUndefined();
  });

  it("tests a live ACP initialize handshake against fake-acp.mjs and reports failure on missing binary", async () => {
    const okRes = await testCustomAcpConnection(
      { command: process.execPath, args: [FAKE_ACP], env: {} },
      { env: process.env, timeoutMs: 8_000 },
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.protocolVersion).toBe(1);
    expect(okRes.capabilities).not.toBeNull();

    const failRes = await testCustomAcpConnection(
      { command: "definitely-nonexistent-acp-binary-xyz", args: [], env: {} },
      { env: { PATH: "/nonexistent" }, timeoutMs: 3_000 },
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.error).toContain("Command not found");
  });

  it("advertises full ACP v1 clientCapabilities and reports dynamic embeddedContext, mcpCapabilities, and systemPrompt", async () => {
    const dir = await makeTempDir("ramulus-custom-v1-");
    const serverPath = join(dir, "v1-acp.mjs");
    const seenPath = join(dir, "seen.json");
    await writeFile(
      serverPath,
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(msg.params.clientCapabilities));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "v1-agent", title: "V1 Agent", version: "1.2.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { systemPrompt: {}, fork: {}, list: {}, close: {} },
        },
        authMethods: [],
      },
    }) + "\\n");
  }
});`,
    );

    const res = await testCustomAcpConnection(
      { command: process.execPath, args: [serverPath], env: {} },
      { env: process.env, timeoutMs: 6_000 },
    );
    expect(res.ok).toBe(true);
    expect(res.capabilities).toMatchObject({
      resume: true,
      fork: true,
      nativeSessions: true,
      imageInput: true,
      attachments: { images: true, files: true },
      mcpCapabilities: { http: true, sse: false },
      skillInjectionMode: "acp-meta",
    });
    const clientCaps = JSON.parse(await readFile(seenPath, "utf8")) as Record<string, unknown>;
    expect(clientCaps).toMatchObject({
      elicitation: { form: {}, url: {} },
      plan: { items: true, markdown: true },
      session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
      subagents: {},
    });
  });

  it("guards discoverCommands on Custom ACP when neither session/delete nor session/close is supported, and closes cleanly via session/close", async () => {
    const dir = await makeTempDir("ramulus-custom-cmds-");
    const serverPath = join(dir, "cmd-acp.mjs");
    const logPath = join(dir, "calls.jsonl");
    await writeFile(
      serverPath,
      `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(msg.method) + "\\n");
  if (msg.method === "initialize") {
    const supportsClose = process.env.TEST_SUPPORTS_CLOSE === "1";
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "cmd-agent", version: "1.0.0" },
        agentCapabilities: {
          sessionCapabilities: supportsClose ? { close: {} } : {},
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s-cmd-1",
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [{ name: "status", description: "Show status" }],
        },
      },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "s-cmd-1" },
    }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});`,
    );

    const def = CustomAcpAgent.parse({
      id: "custom-cmd-guard",
      name: "Custom Cmd Guard",
      command: process.execPath,
      args: [serverPath],
      createdAt: 1,
      updatedAt: 1,
    });

    // Without session/delete or session/close: returns [] without calling session/new (no leaked sessions).
    const adapterUnsafe = createCustomAcpAdapter(def, { env: { ...process.env, TEST_SUPPORTS_CLOSE: "0" } });
    const unsafeCommands = await adapterUnsafe.listCommands?.(dir);
    expect(unsafeCommands).toEqual([]);
    const unsafeCalls = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(unsafeCalls).toEqual(["initialize"]);

    // With session/close: discovers commands AND calls session/close cleanly.
    await writeFile(logPath, "");
    const adapterSafe = createCustomAcpAdapter(def, { env: { ...process.env, TEST_SUPPORTS_CLOSE: "1" } });
    const safeCommands = await adapterSafe.listCommands?.(dir);
    expect(safeCommands?.map((c) => c.name)).toContain("status");
    const safeCalls = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(safeCalls).toContain("session/new");
    expect(safeCalls).toContain("session/close");
  });

  it("preserves default auto mode when custom permissions configure only full, and handles optional baseUrlEnvVar cleanly", async () => {
    const fullOnlyDef = CustomAcpAgent.parse({
      id: "custom-full-only",
      name: "Full Only",
      command: "my-acp",
      args: [],
      apiKeyEnvVar: "FULL_ONLY_KEY",
      permissions: { modes: { full: "yolo" } },
      createdAt: 1,
      updatedAt: 1,
    });
    const fullOnlyCfg = buildCustomAcpConfig(fullOnlyDef);
    expect(fullOnlyCfg.nativeModes).toEqual(["auto"]);
    expect(fullOnlyCfg.authMethods?.[0]?.fields.some((f) => f.key === "baseUrl")).toBe(false);
    expect(buildCustomAgentManifest(fullOnlyDef).nativeEnv.gatewayEnvVars).toEqual([]);

    const withBaseUrlDef = {
      ...fullOnlyDef,
      id: "custom-with-baseurl",
      baseUrlEnvVar: "FULL_ONLY_BASE_URL",
    } as CustomAcpAgent & { baseUrlEnvVar: string };
    const withBaseUrlCfg = buildCustomAcpConfig(withBaseUrlDef);
    expect(withBaseUrlCfg.authMethods?.[0]?.fields.some((f) => f.key === "baseUrl")).toBe(true);
    expect(buildCustomAgentManifest(withBaseUrlDef).nativeEnv.gatewayEnvVars).toEqual(["FULL_ONLY_BASE_URL"]);
    const probeReport = await withBaseUrlCfg.probeLogin?.("my-acp", {
      FULL_ONLY_KEY: "sk-live",
      FULL_ONLY_BASE_URL: "https://gateway.example.com/v1",
    });
    expect(probeReport?.auth?.accounts[0]?.endpoint).toBe("https://gateway.example.com/v1");
  });

  it("isolates OMP discovery (excluding mcp.json/sessions), strips Devin --config, and configures Devin XDG profile", async () => {
    const dir = await makeTempDir("ramulus-omp-devin-iso-");

    // 1. OMP: mirrors auth/models/config while stripping mcp.json & sessions (keeps sessions on history)
    const srcOmp = join(dir, "omp-src");
    await mkdir(join(srcOmp, "sessions"), { recursive: true });
    await mkdir(join(dir, ".omp", "natives"), { recursive: true });
    await writeFile(join(srcOmp, "agent.db"), "credential store");
    await writeFile(join(srcOmp, "auth.json"), '{"key":"secret"}');
    await writeFile(join(srcOmp, "models.yml"), "models: []\n");
    await writeFile(join(srcOmp, "mcp.json"), '{"mcpServers":{"heavy":{"command":"npx"}}}');
    await writeFile(join(srcOmp, "sessions", "s1.jsonl"), "{}\n");
    const transientFiles = [
      "history.db",
      "history.db-wal",
      "models.db",
      "skill-descriptions.db.lock",
      "config.yml.lock",
    ];
    for (const name of transientFiles) await writeFile(join(srcOmp, name), "native");
    await mkdir(join(srcOmp, "custom-session-files"));
    await mkdir(join(srcOmp, "cache"));

    const dstOmpCatalog = join(dir, "omp-dst-cat");
    await mkdir(dstOmpCatalog, { recursive: true });
    const ompCat = await isolateOmpDiscovery(
      dstOmpCatalog,
      dir,
      { env: { HOME: dir, OMP_AGENT_DIR: srcOmp }, extraArgs: ["--session-dir", "old", "--verbose"] },
      "catalog",
    );
    expect(ompCat.env.OMP_AGENT_DIR).toBe(join(dstOmpCatalog, "agent"));
    expect(ompCat.env.PI_CODING_AGENT_DIR).toBe(ompCat.env.OMP_AGENT_DIR);
    expect(ompCat.env.HOME).toBe(dstOmpCatalog);
    expect(ompCat.extraArgs).toEqual(["--verbose", "--session-dir", join(dstOmpCatalog, "sessions")]);
    expect((await lstat(join(dstOmpCatalog, ".omp", "natives"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstOmpCatalog, "agent", "agent.db"))).isSymbolicLink()).toBe(true);
    for (const name of [...transientFiles, "custom-session-files", "cache"]) {
      await expect(access(join(dstOmpCatalog, "agent", name))).rejects.toThrow();
    }
    await writeFile(join(dstOmpCatalog, "agent", "models.db"), "private");
    expect(await readFile(join(srcOmp, "models.db"), "utf8")).toBe("native");
    expect((await lstat(join(dstOmpCatalog, "agent", "auth.json"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(dstOmpCatalog, "agent", "models.yml"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstOmpCatalog, "agent", "mcp.json"))).rejects.toThrow();
    await expect(access(join(dstOmpCatalog, "agent", "sessions"))).rejects.toThrow();

    const dstOmpHistory = join(dir, "omp-dst-hist");
    await mkdir(dstOmpHistory, { recursive: true });
    await isolateOmpDiscovery(
      dstOmpHistory,
      dir,
      { env: { HOME: dir, OMP_AGENT_DIR: srcOmp }, extraArgs: [] },
      "history",
    );
    expect((await lstat(join(dstOmpHistory, "agent", "sessions"))).isSymbolicLink()).toBe(true);
    await expect(access(join(dstOmpHistory, "agent", "mcp.json"))).rejects.toThrow();

    // 2. Devin: strips --config from extraArgs and registry profile sets usesXdg + credentials.toml exclusion
    const customDevinCfg = join(dir, "custom-devin.json");
    await writeFile(customDevinCfg, '{"theme":"warm"}');
    const dstDevin = join(dir, "devin-dst");
    await mkdir(dstDevin, { recursive: true });
    const devinRes = await isolateDevinDiscovery(
      dstDevin,
      dir,
      { env: { HOME: dir }, extraArgs: ["--config", customDevinCfg, "--verbose"] },
      "catalog",
    );
    expect(devinRes.extraArgs).toEqual(["--verbose"]);
    expect((await lstat(join(dstDevin, "config", "devin", "config.json"))).isSymbolicLink()).toBe(true);

    const devinManifest = getAgentManifest("devin");
    expect(devinManifest?.profile.usesXdg).toBe(true);
    expect(devinManifest?.profile.cloneExclude).toContain("credentials.toml");
  });
});

describe("Official ACP Registry client & secure archive installer", () => {
  it("maps built-ins, resolves platform binaries, channels, and safe custom IDs", () => {
    expect(ACP_REGISTRY_BUILTIN_MAP.kiro).toBe("kiro");
    expect(ACP_REGISTRY_BUILTIN_MAP["kimi-code"]).toBe("kimi");
    expect(ACP_REGISTRY_BUILTIN_MAP["codebuddy-code"]).toBe("codebuddy");
    expect(ACP_REGISTRY_BUILTIN_MAP["claude-acp"]).toBe("claude");
    expect(ACP_REGISTRY_BUILTIN_MAP.hermes).toBe("hermes");
    expect(ACP_REGISTRY_BUILTIN_MAP["hermes-agent"]).toBe("hermes");
    expect(ACP_REGISTRY_BUILTIN_MAP.omp).toBe("omp");
    expect(ACP_REGISTRY_BUILTIN_MAP["oh-my-pi"]).toBe("omp");
    expect(ACP_REGISTRY_BUILTIN_MAP["deepseek-harness"]).toBe("deepseek-harness");
    expect(ACP_REGISTRY_BUILTIN_MAP.dsh).toBe("deepseek-harness");

    const dist = {
      binary: {
        "darwin-aarch64": { archive: "https://example.com/a.tar.gz", cmd: "./bin/agent", args: ["acp"], env: {} },
      },
      npx: { package: "@org/agent@1.0.0", args: ["--acp"], env: {} },
    };
    expect(resolveAcpBinaryTarget(dist, "darwin", "arm64")?.platformKey).toBe("darwin-aarch64");
    expect(supportedAcpChannels(dist, "darwin", "arm64")).toEqual(["npx"]);
    expect(preferredAcpChannel(dist, { platform: "darwin", arch: "arm64" })).toBe("npx");
    const signed = {
      ...dist,
      binary: { "darwin-aarch64": { ...dist.binary["darwin-aarch64"], sha256: "a".repeat(64) } },
    };
    expect(preferredAcpChannel(signed, { platform: "darwin", arch: "arm64" })).toBe("binary");
    expect(preferredAcpChannel(dist, { platform: "linux", arch: "x64" })).toBe("npx");

    const taken = new Set(["qwen-code", "codex"]);
    expect(slugifyCustomAcpId("Qwen Code", taken)).toBe("qwen-code-2");
    expect(slugifyCustomAcpId("123 Agent!!", taken)).toBe("acp-123-agent");
  });

  it("declines a missing or malformed platform checksum before download", async () => {
    const dir = await makeTempDir("acp-unverified-");
    let requests = 0;
    for (const sha256 of [undefined, "", "f".repeat(63), "z".repeat(64)]) {
      await expect(
        installAcpRegistryBinary({
          target: { archive: "https://example.com/agent.zip", cmd: "./agent", args: [], env: {}, sha256 },
          installDir: join(dir, "agent"),
          fetchImpl: async () => {
            requests++;
            return new Response("invalid");
          },
        }),
      ).rejects.toThrow(/SHA-256/);
    }
    expect(requests).toBe(0);
  });

  it("parses valid entries, skips malformed entries, and blocks non-HTTPS/private URLs", async () => {
    const payload = {
      version: "1.0.0",
      agents: [
        {
          id: "qwen-code",
          name: "Qwen Code",
          version: "0.9.0",
          description: "Alibaba Qwen coding agent",
          website: "https://qwenlm.github.io/qwen-code/",
          license: "Apache-2.0",
          license_url: "https://github.com/QwenLM/qwen-code/blob/main/LICENSE",
          icon: "https://cdn.agentclientprotocol.com/registry/v1/latest/qwen-code.svg",
          distribution: { npx: { package: "@qwen-code/qwen-code@0.9.0", args: ["--acp"] } },
        },
        { id: "", name: "Broken Entry" },
      ],
    };

    const res = await fetchAcpRegistryCatalog({
      fetchImpl: async () => new Response(JSON.stringify(payload), { status: 200 }),
    });
    expect(res.version).toBe("1.0.0");
    expect(res.agents).toHaveLength(1);
    expect(res.agents[0]?.id).toBe("qwen-code");
    expect(res.agents[0]?.licenseUrl).toContain("LICENSE");

    await expect(fetchAcpRegistryCatalog({ url: "http://example.com/registry.json" })).rejects.toThrow(/HTTPS/i);
    await expect(fetchAcpRegistryCatalog({ url: "https://127.0.0.1/registry.json" })).rejects.toThrow(
      /private\/local/i,
    );
  });

  it("downloads, verifies SHA-256, and safely extracts a tar.gz binary archive (and rejects mismatches)", async () => {
    const dir = await makeTempDir("ramulus-bin-install-");
    const srcDir = join(dir, "src");
    await mkdir(join(srcDir, "bin"), { recursive: true });
    await writeFile(join(srcDir, "bin", "my-acp"), "#!/bin/sh\necho ok\n", { mode: 0o755 });
    const tgzPath = join(dir, "agent.tar.gz");
    execFileSync("tar", ["-czf", tgzPath, "-C", srcDir, "bin"]);
    const archiveBytes = await (await import("node:fs/promises")).readFile(tgzPath);
    const sha256 = createHash("sha256").update(archiveBytes).digest("hex");

    const fetchMock: typeof fetch = async () => new Response(archiveBytes, { status: 200 });

    const installDir = join(dir, "installed");
    const result = await installAcpRegistryBinary({
      target: {
        archive: "https://example.com/releases/agent.tar.gz",
        cmd: "./bin/my-acp",
        args: ["acp"],
        env: {},
        sha256,
      },
      installDir,
      fetchImpl: fetchMock,
    });
    expect(result.sha256).toBe(sha256);
    expect(result.executablePath).toContain("my-acp");

    await expect(
      installAcpRegistryBinary({
        target: {
          archive: "https://example.com/releases/agent.tar.gz",
          cmd: "./bin/my-acp",
          args: ["acp"],
          env: {},
          sha256: "0".repeat(64),
        },
        installDir: join(dir, "bad-sha"),
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/SHA-256 digest mismatch/i);

    // Fail closed on .zip when entry listing (`unzip -Z1` on Unix / `tar -tf` on Windows) fails.
    const fakeBinDir = join(dir, "fake-bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeUnzip = join(fakeBinDir, "unzip");
    const markerFile = join(dir, "extracted-should-not-exist");
    await writeFile(
      fakeUnzip,
      `#!/bin/sh
if [ "$1" = "-Z1" ]; then
  echo "listing failed" >&2
  exit 2
fi
echo "extracted" > ${JSON.stringify(markerFile)}
exit 0
`,
      { mode: 0o755 },
    );
    await chmod(fakeUnzip, 0o755);
    await expect(
      installAcpRegistryBinary({
        target: {
          archive: "https://example.com/releases/agent.zip",
          sha256: createHash("sha256").update(Buffer.from("PK\x03\x04fake")).digest("hex"),
          cmd: "./bin/my-acp",
          args: ["acp"],
          env: {},
        },
        installDir: join(dir, "zip-fail-closed"),
        env: { PATH: fakeBinDir },
        fetchImpl: async () => new Response(Buffer.from("PK\x03\x04fake"), { status: 200 }),
      }),
    ).rejects.toThrow(/Failed to inspect zip archive entries/i);
    await expect(access(markerFile)).rejects.toThrow();
  });
});
