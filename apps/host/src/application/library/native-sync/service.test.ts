import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, DEFAULT_LIBRARY_SETTINGS } from "@ramulus/core";
import { expect, it } from "vitest";
import { createHost } from "../../../host.ts";
import { createControlledAdapter } from "../../../testing/controlled-adapter.ts";
import { executeCommand } from "../../commands.ts";
import { nativeSkillRootRelForExecutor } from "../../companion/workspace-sync.ts";
import { McpOAuthService } from "../mcp-oauth.ts";
import { renderCodexMcpSection } from "./toml-edit.ts";
import { readHermesMcpNames } from "./yaml-edit.ts";

const envRef = (name: string) => ["$", "{", name, "}"].join("");

it("syncs opt-in Library items safely across native Agent formats, detects conflicts, deduplicates launches, and cleanly withdraws", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-native-sync-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".config", "goose"), { recursive: true });
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });

  // Seed existing user files with user-owned content that MUST survive intact.
  const claudeMd = join(home, ".claude", "CLAUDE.md");
  writeFileSync(claudeMd, "# My personal Claude rules\r\nKeep commits small.\r\n");

  const claudeJson = join(home, ".claude.json");
  writeFileSync(
    claudeJson,
    JSON.stringify({ mcpServers: { "user-owned": { type: "http", url: "https://user.example.com/mcp" } } }, null, 2),
  );

  const codexToml = join(home, ".codex", "config.toml");
  writeFileSync(
    codexToml,
    `# User comment\nmodel = "gpt-6-luna"\n\n[mcp_servers.mine]\nurl = "https://mine.example.com/mcp"\n`,
  );

  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "NativeSync Test",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();
    const wsId = host.snapshot().workspaces[0]?.id ?? "";

    // 1. Read-only Native Inventory discovers pre-existing user entries without mutating anything.
    const inv = await host.nativeSync.scanNativeInventory();
    expect(inv.items.some((i) => i.executor === "claude" && i.kind === "instruction")).toBe(true);
    expect(inv.items.some((i) => i.executor === "claude" && i.kind === "mcp" && i.name === "user-owned")).toBe(true);
    expect(inv.items.some((i) => i.executor === "codex" && i.kind === "mcp" && i.name === "mine")).toBe(true);

    // Import one discovered native MCP into Ramulus Library
    const imported = await host.nativeSync.importNativeItem("codex", "mcp", "mine");
    expect(imported.entryId).toBeTruthy();
    expect(host.snapshot().library.some((e) => e.id === imported.entryId && e.resource.name === "mine")).toBe(true);

    // 2. Add Global Library entries across all 5 syncable kinds
    const addInstr = await send({
      type: "library.add",
      commandId: "ns-instr",
      resource: { kind: "instruction", name: "Shared rules", order: 0, text: "Always run pnpm check." },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "grok" },
      ],
    });
    expect(addInstr.status).toBe("accepted");

    const addMcp = await send({
      type: "library.add",
      commandId: "ns-mcp",
      resource: {
        kind: "mcp",
        name: "context7",
        server: {
          transport: "http",
          url: "https://mcp.context7.com/mcp",
          bearerTokenEnv: null,
          startupTimeoutSec: 45,
          disabledTools: ["danger_delete"],
        },
      },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "opencode" },
        { workspaceId: null, executor: "goose" },
        { workspaceId: null, executor: "agy" },
      ],
    });
    expect(addMcp.status).toBe("accepted");

    // Add a clashing MCP named "user-owned" targeting claude -> MUST trigger user_owned_clash, NEVER overwrite!
    await send({
      type: "library.add",
      commandId: "ns-mcp-clash",
      resource: {
        kind: "mcp",
        name: "user-owned",
        server: { transport: "http", url: "https://ramulus.example.com/mcp", bearerTokenEnv: null },
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });

    await send({
      type: "library.add",
      commandId: "ns-skill",
      resource: {
        kind: "skill",
        name: "verify-ui",
        description: "Verify UI across viewports",
        text: "# Verify UI\nCheck desktop, tablet, phone.",
        references: { "checklist.md": "- Desktop 1440x900" },
      },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "codex" },
      ],
    });

    await send({
      type: "library.add",
      commandId: "ns-profile",
      resource: {
        kind: "profile",
        name: "reviewer",
        description: "Strict code reviewer",
        text: "# Reviewer\nAudit security and correctness.",
        access: "read-only",
        model: "gpt-6-luna",
        nativeSubagentEligible: true,
      },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "agy" },
      ],
    });

    // Under WYSIWYG default-on Native Sync, adding targets for installed agents schedules sync immediately.
    await host.nativeSync.syncNow("wysiwyg-check");
    expect(readFileSync(claudeMd, "utf8")).toContain("ramulus:begin");

    // Pre-existing user hook bundle in ~/.gemini/config/hooks.json must remain untouched alongside Ramulus hooks.
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "hooks.json"),
      JSON.stringify({ "user-custom": { Stop: [{ type: "command", command: "echo user", timeout: 5 }] } }, null, 2),
      "utf8",
    );

    const addAgyToolHook = await send({
      type: "library.add",
      commandId: "ns-agy-tool-hook",
      resource: {
        kind: "hook",
        name: "agy-guard",
        event: "before-tool",
        command: "echo check",
        matcher: "run_command",
        timeout: 15,
      },
    });
    expect(addAgyToolHook.status).toBe("accepted");
    expect(
      (
        await send({
          type: "library.target",
          commandId: "ns-agy-tool-hook-enable",
          entryId: addAgyToolHook.result?.entryId ?? "",
          target: { workspaceId: null, executor: "agy" },
          enabled: true,
          revision: 1,
        })
      ).status,
    ).toBe("accepted");
    const addAgyPromptHook = await send({
      type: "library.add",
      commandId: "ns-agy-prompt-hook",
      resource: {
        kind: "hook",
        name: "agy-prompt",
        event: "on-prompt",
        command: "echo prompt",
        matcher: "",
        timeout: 10,
      },
    });
    expect(addAgyPromptHook.status).toBe("accepted");
    expect(
      (
        await send({
          type: "library.target",
          commandId: "ns-agy-prompt-hook-enable",
          entryId: addAgyPromptHook.result?.entryId ?? "",
          target: { workspaceId: null, executor: "agy" },
          enabled: true,
          revision: 1,
        })
      ).status,
    ).toBe("accepted");

    // 3. Opt in to Host Native Sync for claude, codex, grok, goose, agy
    const enableSettings = await send({
      type: "library.settings.update",
      commandId: "ns-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          projectSync: false,
          skillDelivery: "link",
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: false,
          executors: {
            claude: {
              enabled: true,
              kinds: ["instruction", "mcp", "skill", "hook", "profile"],
              skillDelivery: "inherit",
            },
            codex: {
              enabled: true,
              kinds: ["instruction", "mcp", "skill", "hook", "profile"],
              skillDelivery: "inherit",
            },
            opencode: {
              enabled: true,
              kinds: ["instruction", "mcp", "skill", "profile"],
              skillDelivery: "inherit",
            },
            grok: {
              enabled: true,
              kinds: ["instruction", "mcp", "skill", "hook", "profile"],
              skillDelivery: "inherit",
            },
            goose: { enabled: true, kinds: ["instruction", "mcp", "skill"], skillDelivery: "inherit" },
            agy: { enabled: true, kinds: ["instruction", "mcp", "skill", "hook", "profile"], skillDelivery: "inherit" },
          },
        },
      },
    });
    expect(enableSettings.status).toBe("accepted");

    const status = await host.nativeSync.syncNow("test-enable");
    expect(status.enabled).toBe(true);
    expect(status.backups.length).toBeGreaterThan(0);

    // Verify Claude CLAUDE.md kept user content + CRLF + appended Ramulus block
    const claudeMdAfter = readFileSync(claudeMd, "utf8");
    expect(claudeMdAfter).toContain("# My personal Claude rules\r\n");
    expect(claudeMdAfter).toContain("Always run pnpm check.");

    // Verify Grok Build global AGENTS.md received Ramulus block (no legacy .mdc frontmatter)
    const grokAgentsMd = readFileSync(join(home, ".grok", "AGENTS.md"), "utf8");
    expect(grokAgentsMd).not.toContain("alwaysApply: true");
    expect(grokAgentsMd).toContain("Always run pnpm check.");

    // Verify Claude .claude.json kept user-owned untouched (clash reported!) and added context7
    const claudeCfg = JSON.parse(readFileSync(claudeJson, "utf8")) as { mcpServers: Record<string, { url: string }> };
    expect(claudeCfg.mcpServers["user-owned"]?.url).toBe("https://user.example.com/mcp");
    expect(claudeCfg.mcpServers.context7?.url).toBe("https://mcp.context7.com/mcp");
    const clashProb = status.problems.find((p) => p.code === "user_owned_clash" && p.name === "user-owned");
    expect(clashProb).toBeDefined();

    // Verify Claude settings.json received permissions.deny for disabledTools and OpenCode opencode.json received tools["context7_danger_delete"] = false
    const claudeSettings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
      permissions?: { deny?: string[] };
    };
    expect(claudeSettings.permissions?.deny).toContain("mcp__context7__danger_delete");
    const opencodeCfg = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")) as {
      tools?: Record<string, boolean>;
    };
    expect(opencodeCfg.tools?.context7_danger_delete).toBe(false);

    // Resolve user-owned clash with "keep_mine" (must not throw and clears the clash)
    const afterKeepMine = await host.nativeSync.resolveConflict(clashProb!.id, "keep_mine");
    expect(afterKeepMine.problems.some((p) => p.name === "user-owned")).toBe(false);

    // Verify Codex config.toml kept user comment + [mcp_servers.mine] and added [mcp_servers.context7]
    const codexTomlAfter = readFileSync(codexToml, "utf8");
    expect(codexTomlAfter).toContain("# User comment");
    expect(codexTomlAfter).toContain("[mcp_servers.mine]");
    expect(codexTomlAfter).toContain("[mcp_servers.context7]");
    expect(codexTomlAfter).toContain("startup_timeout_sec = 45");

    // Verify Goose YAML and Antigravity mcp_config.json
    expect(readFileSync(join(home, ".config", "goose", "config.yaml"), "utf8")).toContain(
      "https://mcp.context7.com/mcp",
    );
    const agyCfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, { serverUrl: string }>;
    };
    expect(agyCfg.mcpServers.context7?.serverUrl).toBe("https://mcp.context7.com/mcp");
    const agyHooks = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8")) as Record<
      string,
      Record<string, unknown[]>
    >;
    expect(agyHooks["user-custom"]?.Stop).toEqual([{ type: "command", command: "echo user", timeout: 5 }]);
    expect(agyHooks["ramulus-library"]?.PreToolUse).toEqual([
      { matcher: "run_command", hooks: [{ type: "command", command: "echo check", timeout: 15 }] },
    ]);
    expect(agyHooks["ramulus-library"]?.PreInvocation).toEqual([
      { type: "command", command: "echo prompt", timeout: 10 },
    ]);

    // Verify Skills & multi-executor Subagents
    expect(existsSync(join(home, ".claude", "skills", "verify-ui", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".codex", "skills", "verify-ui", "references", "checklist.md"))).toBe(true);
    expect(readFileSync(join(home, ".codex", "agents", "reviewer.toml"), "utf8")).toContain('model = "gpt-6-luna"');
    expect(readFileSync(join(home, ".agents", "agents", "reviewer.md"), "utf8")).toContain("subagent: true");

    // 4. Verify launch deduplication removes already-synced global items for Claude while preserving workspace-only ones
    await send({
      type: "library.add",
      commandId: "ns-ws-only-skill",
      resource: { kind: "skill", name: "ws-local", description: "Workspace only", text: "# Local" },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });
    const deduped = host.nativeSync.deduplicateLaunchAdoption("claude", wsId, {
      instructions: "Always run pnpm check.\n\nWorkspace extra",
      skills: [
        { kind: "skill", name: "verify-ui", description: "Verify", text: "# Verify" },
        { kind: "skill", name: "ws-local", description: "Local", text: "# Local" },
      ],
      servers: [
        {
          name: "ramulus-context7",
          server: { transport: "http", url: "https://mcp.context7.com/mcp", bearerTokenEnv: null },
        },
      ],
      hooks: [],
      subagents: [{ name: "reviewer", description: "Reviewer", text: "# Reviewer" }],
      guidanceScenario: "default",
    });
    expect(deduped.adoption.skills.map((s) => s.name)).toEqual(["ws-local"]);
    expect(deduped.adoption.servers).toEqual([]);
    expect(deduped.adoption.subagents).toEqual([]);
    expect(deduped.adoption.instructions).toBe("Workspace extra");

    // 5. Turn Native Sync OFF -> cleanly withdraws Ramulus items while keeping ALL user files/entries intact!
    await send({
      type: "library.settings.update",
      commandId: "ns-disable",
      settings: { ...DEFAULT_LIBRARY_SETTINGS, nativeSync: { ...DEFAULT_LIBRARY_SETTINGS.nativeSync, enabled: false } },
    });
    const afterOff = await host.nativeSync.syncNow("test-disable");
    expect(afterOff.enabled).toBe(false);
    expect(readFileSync(claudeMd, "utf8")).toBe("# My personal Claude rules\r\nKeep commits small.\r\n");
    const claudeCfgAfter = JSON.parse(readFileSync(claudeJson, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(claudeCfgAfter.mcpServers["user-owned"]).toBeDefined();
    expect(claudeCfgAfter.mcpServers.context7).toBeUndefined();
    const codexAfter = readFileSync(codexToml, "utf8");
    expect(codexAfter).toContain("[mcp_servers.mine]");
    expect(codexAfter).not.toContain("[mcp_servers.context7]");
    expect(existsSync(join(home, ".claude", "skills", "verify-ui"))).toBe(false);
    expect(existsSync(join(home, ".codex", "agents", "reviewer.toml"))).toBe(false);
    const claudeSettingsAfter = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
      permissions?: { deny?: string[] };
    };
    expect(claudeSettingsAfter.permissions?.deny ?? []).not.toContain("mcp__context7__danger_delete");
    const opencodeCfgAfter = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8")) as {
      tools?: Record<string, boolean>;
    };
    expect(opencodeCfgAfter.tools?.context7_danger_delete).toBeUndefined();
    const agyHooksAfter = JSON.parse(readFileSync(join(home, ".gemini", "config", "hooks.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(agyHooksAfter["user-custom"]).toBeDefined();
    expect(agyHooksAfter["ramulus-library"]).toBeUndefined();
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("scans & imports Goose YAML MCP, Hooks, shared ~/.agents/skills, OMP agent paths, Global Files CRUD, and Effective Preview global native blocks", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-native-full-"));
  const home = join(root, "home");
  const wsDir = join(root, "workspace");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(join(home, ".config", "goose"), { recursive: true });
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  mkdirSync(join(home, ".gemini", "antigravity-cli", "skills", "legacy-agy-skill"), { recursive: true });
  mkdirSync(join(home, ".agents", "skills", "shared-release"), { recursive: true });
  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });

  // Seed Goose YAML MCP, legacy Agy skill, shared ~/.agents/skills, Agy user hook, and global Claude CLAUDE.md
  writeFileSync(
    join(home, ".config", "goose", "config.yaml"),
    `extensions:\n  goose-local:\n    enabled: true\n    type: stdio\n    cmd: "npx"\n    args: ["-y", "goose-mcp"]\n  goose-http:\n    enabled: true\n    type: streamable_http\n    uri: "https://goose.example.com/mcp"\n`,
    "utf8",
  );
  writeFileSync(
    join(home, ".gemini", "config", "hooks.json"),
    JSON.stringify({
      "user-guard": {
        PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "echo guard", timeout: 12 }] }],
      },
    }),
    "utf8",
  );
  writeFileSync(
    join(home, ".gemini", "antigravity-cli", "skills", "legacy-agy-skill", "SKILL.md"),
    `---\nname: legacy-agy-skill\ndescription: "Legacy agy skill"\n---\n\n# Legacy\n`,
    "utf8",
  );
  writeFileSync(
    join(home, ".agents", "skills", "shared-release", "SKILL.md"),
    `---\nname: shared-release\ndescription: "Shared cross-agent skill"\n---\n\n# Shared\n`,
    "utf8",
  );
  writeFileSync(join(home, ".claude", "CLAUDE.md"), "# Personal global Claude rules\n", "utf8");
  writeFileSync(join(wsDir, "CLAUDE.md"), "# Repo Claude rules\n", "utf8");

  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: wsDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "NativeFull Test",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();
    const wsId = host.snapshot().workspaces[0]?.id ?? "";

    // 1. Native Inventory discovers Goose YAML MCP, Agy Hook, legacy Agy skill, and shared ~/.agents/skills separately
    const inv = await host.nativeSync.scanNativeInventory();
    expect(inv.items.some((i) => i.executor === "goose" && i.kind === "mcp" && i.name === "goose-local")).toBe(true);
    expect(inv.items.some((i) => i.executor === "goose" && i.kind === "mcp" && i.name === "goose-http")).toBe(true);
    expect(inv.items.some((i) => i.executor === "agy" && i.kind === "skill" && i.name === "legacy-agy-skill")).toBe(
      true,
    );
    expect(
      inv.items.some((i) => i.executor === "shared-agents" && i.kind === "skill" && i.name === "shared-release"),
    ).toBe(true);
    expect(inv.items.some((i) => i.executor === "goose" && i.kind === "skill" && i.name === "shared-release")).toBe(
      false,
    );
    const agyHookItem = inv.items.find((i) => i.executor === "agy" && i.kind === "hook");
    expect(agyHookItem).toBeDefined();
    expect(agyHookItem?.meta?.event).toBe("before-tool");

    // 2. Import Goose MCP, shared-agents skill, legacy Agy skill, and Agy hook (hook MUST start with targets: [])
    const impGoose = await host.nativeSync.importNativeItem("goose", "mcp", "goose-http");
    const impShared = await host.nativeSync.importNativeItem("shared-agents", "skill", "shared-release");
    const impLegacyAgy = await host.nativeSync.importNativeItem("agy", "skill", "legacy-agy-skill");
    const impHook = await host.nativeSync.importNativeItem("agy", "hook", agyHookItem!.name);
    const lib = host.snapshot().library;
    expect(lib.find((e) => e.id === impGoose.entryId)?.resource).toMatchObject({
      kind: "mcp",
      name: "goose-http",
      server: { transport: "http", url: "https://goose.example.com/mcp" },
    });
    expect(lib.find((e) => e.id === impShared.entryId)?.resource).toMatchObject({
      kind: "skill",
      name: "shared-release",
    });
    expect(lib.find((e) => e.id === impLegacyAgy.entryId)?.resource).toMatchObject({
      kind: "skill",
      name: "legacy-agy-skill",
    });
    const importedHookEntry = lib.find((e) => e.id === impHook.entryId);
    expect(importedHookEntry?.targets).toEqual([]);
    expect(importedHookEntry?.resource).toMatchObject({
      kind: "hook",
      event: "before-tool",
      command: "echo guard",
      matcher: "run_command",
      timeout: 12,
    });

    // 3. Global Native Files list/read/save/write-block across all external agents (including corrected ~/.omp/agent and ~/.grok)
    const globals = host.nativeSync.listGlobalAgentFiles();
    expect(globals).toHaveLength(21);
    expect(globals.find((g) => g.executor === "grok")?.displayPath).toBe("~/.grok/AGENTS.md");
    expect(globals.find((g) => g.executor === "omp")?.displayPath).toBe("~/.omp/agent/AGENTS.md");
    expect(globals.find((g) => g.executor === "agy")?.extraPaths.skill).toBe("~/.gemini/config/skills");
    expect(globals.find((g) => g.executor === "claude")?.exists).toBe(true);

    const original = host.nativeSync.readGlobalAgentFile("claude");
    const proposal = host.nativeSync.reviewGlobalAgentFile("claude", { text: "preview" });
    expect(proposal?.result).toBe("preview");
    expect(host.nativeSync.readGlobalAgentFile("claude")).toEqual(original);
    expect(
      host.nativeSync.reviewGlobalAgentFile("claude", { text: "different", version: proposal?.version }),
    ).toBeNull();
    // Explicit edit creates backup and updates file
    const saved = host.nativeSync.saveGlobalAgentFile("claude", "# Updated global Claude rules\n");
    expect(saved.text).toBe("# Updated global Claude rules\n");
    expect(host.nativeSync.reviewGlobalAgentFile("claude", { text: "preview", version: proposal?.version })).toBeNull();
    expect(host.nativeSync.readGlobalAgentFile("claude")).toEqual(saved);
    expect(host.nativeSync.backups.list().some((b) => b.reason === "global-file-edit:claude")).toBe(true);

    // Explicit write-block merges active Global Library instruction for Grok Build (`~/.grok/AGENTS.md`)
    await send({
      type: "library.add",
      commandId: "global-block-instr",
      resource: { kind: "instruction", name: "Global Guard", order: 0, text: "Always verify tests." },
      targets: [{ workspaceId: null, executor: "grok" }],
    });
    const review = host.nativeSync.reviewGlobalAgentFile("grok", {});
    expect(review?.after.text).toContain("Always verify tests.");
    expect(host.nativeSync.reviewGlobalAgentFile("grok", { version: review?.version })?.result).toBe("applied");
    expect(host.nativeSync.reviewGlobalAgentFile("grok", {})?.result).toBe("unchanged");
    const grokBlock = host.nativeSync.writeGlobalAgentFileBlock("grok");
    expect(grokBlock.hasRamulusBlock).toBe(true);
    expect(grokBlock.text).toContain("Always verify tests.");

    // 4. Effective Preview includes `global_native_file` block ahead of repo `native_file` block
    const effective = host.libraryCatalog.previewEffective(wsId, "claude");
    expect(effective.instructionBlocks.map((b) => b.source).slice(0, 2)).toEqual(["global_native_file", "native_file"]);
    expect(effective.instructionBlocks[0]?.label).toBe("~/.claude/CLAUDE.md");
    expect(effective.instructionBlocks[0]?.text).toContain("# Updated global Claude rules");

    // 5. OMP Native Sync writes subagents under ~/.omp/agent/agents/
    await send({
      type: "library.add",
      commandId: "omp-sub",
      resource: {
        kind: "profile",
        name: "omp-reviewer",
        description: "OMP reviewer",
        text: "# OMP Reviewer",
        access: "read-only",
        nativeSubagentEligible: true,
      },
      targets: [{ workspaceId: null, executor: "omp" }],
    });
    await send({
      type: "library.settings.update",
      commandId: "omp-sync-on",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          projectSync: false,
          skillDelivery: "link",
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: false,
          executors: {
            omp: { enabled: true, kinds: ["instruction", "mcp", "skill", "profile"], skillDelivery: "inherit" },
          },
        },
      },
    });
    await host.nativeSync.syncNow("omp-test");
    expect(readFileSync(join(home, ".omp", "agent", "agents", "omp-reviewer.md"), "utf8")).toContain(
      "name: omp-reviewer",
    );
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("honors pinnedRevision across launch linkedFile refresh, Native Sync, deduplication, and frozen snapshots", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-pinned-rev-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });

  const codexAdapter = createControlledAdapter("codex");
  const claudeAdapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "PinnedRev Test",
    },
    { adapters: [codexAdapter, claudeAdapter], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();
    const wsId = host.snapshot().workspaces[0]?.id ?? "";
    expect(wsId).toBeTruthy();

    // Pause Native Sync first so steps 1-4 exercise process-scoped launch adoption before step 5 enables disk sync.
    await send({
      type: "library.settings.update",
      commandId: "pin-ns-pause-initial",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: { ...DEFAULT_LIBRARY_SETTINGS.nativeSync, enabled: false },
      },
    });
    await host.nativeSync.syncNow("pin-pause");

    // 1. Instruction pinned to rev 1 (plain text), updated to rev 2 with a linkedFile.
    const instrAdd = await send({
      type: "library.add",
      commandId: "pin-instr-add",
      resource: { kind: "instruction", name: "Checklist rules", order: 0, text: "Revision one checklist" },
    });
    const instrId = instrAdd.result?.entryId ?? "";
    expect(instrId).toBeTruthy();
    await send({
      type: "library.target",
      commandId: "pin-instr-target",
      entryId: instrId,
      enabled: true,
      target: { workspaceId: null, executor: "codex", pinnedRevision: 1 },
    });
    const v2LinkedFile = join(root, "v2-live.md");
    writeFileSync(v2LinkedFile, "Live text from rev 2 linked file", "utf8");
    await send({
      type: "library.update",
      commandId: "pin-instr-upd",
      entryId: instrId,
      revision: host.repo.libraryEntry(instrId)?.revision ?? 0,
      resource: {
        kind: "instruction",
        name: "Checklist rules",
        order: 0,
        text: "Current record checklist",
        linkedFile: v2LinkedFile,
      },
    });

    // Preview, persisted snapshot, AND actual launch options must contain rev 1 only.
    expect(host.libraryCatalog.previewEffective(wsId, "codex").instructions).toBe("Revision one checklist");
    const agent1 = await send({
      type: "agent.create",
      commandId: "pin-agent-1",
      workspaceId: wsId,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check rules",
      mentions: [],
    });
    const agent1Id = agent1.result?.agentId ?? "";
    expect(agent1Id).toBeTruthy();
    const firstLaunch = await codexAdapter.waitForSend(1);
    expect(host.repo.libraryAdoption(agent1Id)?.instructions).toContain("Revision one checklist");
    expect(host.repo.libraryAdoption(agent1Id)?.instructions).not.toContain("Current record checklist");
    expect(firstLaunch.options.library?.instructions).toContain("Revision one checklist");
    expect(firstLaunch.options.library?.instructions).not.toContain("Current record checklist");
    firstLaunch.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agent1Id)).toBe(false);

    // 2. Instruction pinned to rev 1 WITH a linkedFile (containing `$&`), updated to rev 2 removing linkedFile.
    const v1LinkedFile = join(root, "v1-live.md");
    writeFileSync(v1LinkedFile, "Rev 1 live body with $& and $$ tokens", "utf8");
    const linkedPinAdd = await send({
      type: "library.add",
      commandId: "pin-linked-add",
      resource: {
        kind: "instruction",
        name: "Linked rev1",
        order: 1,
        text: "Rev 1 stored fallback",
        linkedFile: v1LinkedFile,
      },
    });
    const linkedPinId = linkedPinAdd.result?.entryId ?? "";
    expect(linkedPinId).toBeTruthy();
    await send({
      type: "library.target",
      commandId: "pin-linked-target",
      entryId: linkedPinId,
      enabled: true,
      target: { workspaceId: null, executor: "claude", pinnedRevision: 1 },
    });
    await send({
      type: "library.update",
      commandId: "pin-linked-upd",
      entryId: linkedPinId,
      revision: host.repo.libraryEntry(linkedPinId)?.revision ?? 0,
      resource: { kind: "instruction", name: "Linked rev1", order: 1, text: "Rev 2 without linked file" },
    });

    const claudeAgent = await send({
      type: "agent.create",
      commandId: "pin-agent-claude",
      workspaceId: wsId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Check linked rev1",
      mentions: [],
    });
    const claudeAgentId = claudeAgent.result?.agentId ?? "";
    expect(claudeAgentId).toBeTruthy();
    const claudeLaunch = await claudeAdapter.waitForSend(1);
    expect(claudeLaunch.options.library?.instructions).toContain("Rev 1 live body with $& and $$ tokens");
    expect(claudeLaunch.options.library?.instructions).not.toContain("Rev 2 without linked file");
    claudeLaunch.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(claudeAgentId)).toBe(false);

    // Adding a new linkedFile instruction AFTER agent1 was created must NOT pollute agent1's frozen adoption on relaunch.
    const laterLinked = join(root, "later-live.md");
    writeFileSync(laterLinked, "Added after agent1 creation", "utf8");
    await send({
      type: "library.add",
      commandId: "later-instr-add",
      resource: {
        kind: "instruction",
        name: "Later rule",
        order: 5,
        text: "Later fallback",
        linkedFile: laterLinked,
      },
      targets: [{ workspaceId: null, executor: "codex" }],
    });
    host.runtime.closeIdle(agent1Id);
    await send({
      type: "agent.send",
      commandId: "pin-agent-1-turn2",
      agentId: agent1Id,
      text: "Follow up",
      mentions: [],
      mode: "queue",
    });
    const relaunch = await codexAdapter.waitForSend(2);
    expect(relaunch.options.library?.instructions).toContain("Revision one checklist");
    expect(relaunch.options.library?.instructions).not.toContain("Added after agent1 creation");
    relaunch.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.runtime.isActive(agent1Id)).toBe(false);

    // Remove later rule so codex Native Sync tests strictly observe the pinned rev 1 instruction.
    const laterEntry = host.repo.library().find((e) => e.resource.name === "Later rule");
    expect(laterEntry).toBeDefined();
    if (laterEntry) {
      await send({
        type: "library.remove",
        commandId: "later-instr-rm",
        entryId: laterEntry.id,
        revision: laterEntry.revision,
      });
    }

    // 3. Skill pinned to rev 1 on claude vs unpinned (rev 2) on codex under symlink delivery.
    const skillAdd = await send({
      type: "library.add",
      commandId: "pin-skill-add",
      resource: { kind: "skill", name: "deploy-check", description: "Deploy v1", text: "# Deploy v1" },
    });
    const skillId = skillAdd.result?.entryId ?? "";
    expect(skillId).toBeTruthy();
    await send({
      type: "library.target",
      commandId: "pin-skill-claude",
      entryId: skillId,
      enabled: true,
      target: { workspaceId: null, executor: "claude", pinnedRevision: 1 },
    });
    await send({
      type: "library.target",
      commandId: "pin-skill-codex",
      entryId: skillId,
      enabled: true,
      target: { workspaceId: null, executor: "codex" },
    });
    await send({
      type: "library.update",
      commandId: "pin-skill-upd",
      entryId: skillId,
      revision: host.repo.libraryEntry(skillId)?.revision ?? 0,
      resource: { kind: "skill", name: "deploy-check", description: "Deploy v2", text: "# Deploy v2" },
    });

    // 4. MCP & Profile pinned to rev 1 on codex, then updated to rev 2.
    const mcpAdd = await send({
      type: "library.add",
      commandId: "pin-mcp-add",
      resource: {
        kind: "mcp",
        name: "docs-mcp",
        server: { transport: "http", url: "https://v1.docs.example.com/mcp", bearerTokenEnv: null },
      },
    });
    const mcpId = mcpAdd.result?.entryId ?? "";
    expect(mcpId).toBeTruthy();
    await send({
      type: "library.target",
      commandId: "pin-mcp-target",
      entryId: mcpId,
      enabled: true,
      target: { workspaceId: null, executor: "codex", pinnedRevision: 1 },
    });
    await send({
      type: "library.update",
      commandId: "pin-mcp-upd",
      entryId: mcpId,
      revision: host.repo.libraryEntry(mcpId)?.revision ?? 0,
      resource: {
        kind: "mcp",
        name: "docs-mcp",
        server: { transport: "http", url: "https://v2.docs.example.com/mcp", bearerTokenEnv: null },
      },
    });

    const profAdd = await send({
      type: "library.add",
      commandId: "pin-prof-add",
      resource: {
        kind: "profile",
        name: "auditor",
        description: "Auditor v1",
        text: "Audit checklist rev 1",
        access: "read-only",
        nativeSubagentEligible: true,
      },
    });
    const profId = profAdd.result?.entryId ?? "";
    expect(profId).toBeTruthy();
    await send({
      type: "library.target",
      commandId: "pin-prof-target",
      entryId: profId,
      enabled: true,
      target: { workspaceId: null, executor: "codex", pinnedRevision: 1 },
    });
    await send({
      type: "library.update",
      commandId: "pin-prof-upd",
      entryId: profId,
      revision: host.repo.libraryEntry(profId)?.revision ?? 0,
      resource: {
        kind: "profile",
        name: "auditor",
        description: "Auditor v2",
        text: "Audit checklist rev 2",
        access: "read-only",
        nativeSubagentEligible: true,
      },
    });

    // 5. Enable Native Sync (symlink delivery) and verify every synced native artifact matches its pinned revision!
    const agentsMd = join(home, ".codex", "AGENTS.md");
    writeFileSync(agentsMd, "# My native notes\n\nKeep checklists short.\n", "utf8");
    await send({
      type: "library.settings.update",
      commandId: "pin-ns-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          projectSync: false,
          skillDelivery: "link",
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: false,
          executors: {
            codex: { enabled: true, kinds: ["instruction", "skill", "mcp", "profile"], skillDelivery: "inherit" },
            claude: { enabled: true, kinds: ["instruction", "skill"], skillDelivery: "inherit" },
          },
        },
      },
    });
    const synced = await host.nativeSync.syncNow("pinned_rev_sync");
    expect(synced.problems).toEqual([]);

    const codexAgentsMd = readFileSync(agentsMd, "utf8");
    expect(codexAgentsMd).toContain("Keep checklists short.");
    expect(codexAgentsMd).toContain("Revision one checklist");
    expect(codexAgentsMd).not.toContain("Live text from rev 2 linked file");
    expect(codexAgentsMd).not.toContain("Current record checklist");

    const claudeMd = readFileSync(join(home, ".claude", "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("Rev 1 live body with $& and $$ tokens");
    expect(claudeMd).not.toContain("Rev 2 without linked file");

    // Cross-executor skill symlinks MUST stay isolated per revision!
    expect(readFileSync(join(home, ".claude", "skills", "deploy-check", "SKILL.md"), "utf8")).toContain("# Deploy v1");
    expect(readFileSync(join(home, ".codex", "skills", "deploy-check", "SKILL.md"), "utf8")).toContain("# Deploy v2");

    // MCP and Profile on disk MUST match pinned rev 1!
    const codexConfig = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(codexConfig).toContain("https://v1.docs.example.com/mcp");
    expect(codexConfig).not.toContain("https://v2.docs.example.com/mcp");
    const codexAuditor = readFileSync(join(home, ".codex", "agents", "auditor.toml"), "utf8");
    expect(codexAuditor).toContain("Audit checklist rev 1");
    expect(codexAuditor).not.toContain("Audit checklist rev 2");

    // Deduplication MUST cleanly strip the pinned rev 1 instruction that is already on disk!
    const dedupedCodex = host.nativeSync.deduplicateLaunchAdoption("codex", wsId, {
      instructions: "Revision one checklist",
      skills: [],
      servers: [],
      hooks: [],
      guidanceScenario: "default",
    });
    expect(dedupedCodex.adoption.instructions).toBe("");
    const dedupedClaude = host.nativeSync.deduplicateLaunchAdoption("claude", wsId, {
      instructions: "Rev 1 live body with $& and $$ tokens",
      skills: [],
      servers: [],
      hooks: [],
      guidanceScenario: "default",
    });
    expect(dedupedClaude.adoption.instructions).toBe("");
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("isolates nativeSyncHome from ambient CODEX_HOME, CLAUDE_CONFIG_DIR, and XDG_CONFIG_HOME env overrides", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-ns-env-iso-"));
  const isolatedHome = join(root, "isolated-home");
  const ambientDir = join(root, "ambient-leak");
  const ambientCodex = join(ambientDir, "codex");
  const ambientClaude = join(ambientDir, "claude");
  const ambientXdg = join(ambientDir, "xdg");
  for (const dir of [isolatedHome, ambientCodex, ambientClaude, ambientXdg]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(ambientCodex, "AGENTS.md"), "# Ambient Codex rule that must NOT be read or touched\n", "utf8");

  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.CODEX_HOME = ambientCodex;
  process.env.CLAUDE_CONFIG_DIR = ambientClaude;
  process.env.XDG_CONFIG_HOME = ambientXdg;

  const adapter = createControlledAdapter("codex");
  const host = createHost(
    {
      home: isolatedHome,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Env Isolation Test",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: isolatedHome },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();
    const wsId = host.snapshot().workspaces[0]?.id ?? "";
    expect(wsId).toBeTruthy();

    // Preview and inventory must NOT read ambient CODEX_HOME.
    const preview = host.libraryCatalog.previewEffective(wsId, "codex");
    expect(preview.instructionBlocks.some((b) => b.text.includes("Ambient Codex rule"))).toBe(false);
    const inv = await host.nativeSync.scanNativeInventory();
    expect(inv.items.some((i) => i.path.startsWith(ambientDir))).toBe(false);

    // Native Sync writes MUST land in isolatedHome, NEVER in ambientCodex/ambientClaude/ambientXdg!
    await send({
      type: "library.add",
      commandId: "iso-skill",
      resource: { kind: "skill", name: "isolated-only", description: "Isolated skill", text: "# Isolated" },
      targets: [
        { workspaceId: null, executor: "codex" },
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "opencode" },
      ],
    });
    await send({
      type: "library.settings.update",
      commandId: "iso-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          skillDelivery: "copy",
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: false,
          executors: {
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
            opencode: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
          },
        },
      },
    });
    const status = await host.nativeSync.syncNow("env_isolation");
    expect(status.problems).toEqual([]);
    expect(existsSync(join(isolatedHome, ".codex", "skills", "isolated-only", "SKILL.md"))).toBe(true);
    expect(existsSync(join(isolatedHome, ".claude", "skills", "isolated-only", "SKILL.md"))).toBe(true);
    expect(existsSync(join(isolatedHome, ".config", "opencode", "skills", "isolated-only", "SKILL.md"))).toBe(true);
    expect(existsSync(join(ambientCodex, "skills"))).toBe(false);
    expect(existsSync(join(ambientClaude, "skills"))).toBe(false);
    expect(existsSync(join(ambientXdg, "opencode"))).toBe(false);
  } finally {
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("opt-in includeBuiltinSkills syncs all 13 built-in skills, respects user overrides, flags legacy skills, and cleanly withdraws", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-native-builtins-"));
  const dataDir = join(root, "data");
  const fakeHome = join(root, "home");
  mkdirSync(join(fakeHome, ".claude", "skills", "ramulus-cli"), { recursive: true });
  writeFileSync(
    join(fakeHome, ".claude", "skills", "ramulus-cli", "SKILL.md"),
    "---\nname: ramulus-cli\ndescription: Legacy CLI skill\n---\n\nOld guide.\n",
  );

  const host = createHost(
    {
      home: fakeHome,
      dataDir,
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "BuiltinSyncHost",
    },
    { adapters: [], probeOnStart: false, nativeSyncHome: fakeHome },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    // 1. Inventory flags legacy ramulus-cli skill
    const invBefore = await host.nativeSync.scanNativeInventory();
    const legacy = invBefore.items.find(
      (i) => i.executor === "claude" && i.kind === "skill" && i.name === "ramulus-cli",
    );
    expect(legacy?.meta?.legacyRamulusSkill).toBe("true");

    // 2. Add a custom user Library override for ramulus-core
    await send({
      type: "library.add",
      commandId: "cmd-override-core",
      resource: {
        kind: "skill",
        name: "ramulus-core",
        description: "Custom user override of ramulus-core",
        text: "# Custom Core\nUser override wins.",
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });

    // 3. Enable Native Sync with includeBuiltinSkills=true and sharedAgentsSkillsDir=true
    await send({
      type: "library.settings.update",
      commandId: "cmd-enable-builtins",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          sharedAgentsSkillsDir: true,
          includeBuiltinSkills: true,
          executors: {
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "link" },
          },
        },
      },
    });
    const statusOn = await host.nativeSync.syncNow("enable_builtins");
    expect(statusOn.enabled).toBe(true);
    expect(statusOn.problems).toHaveLength(0);

    // Custom override wins for ramulus-core; built-ins like ramulus-worktree and ramulus-spec are synced
    const claudeCore = readFileSync(join(fakeHome, ".claude", "skills", "ramulus-core", "SKILL.md"), "utf8");
    expect(claudeCore).toContain("User override wins.");
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-worktree", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-spec", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".agents", "skills", "ramulus-worktree", "SKILL.md"))).toBe(true);

    // 4. Turn off includeBuiltinSkills -> built-ins cleanly withdraw while user override stays
    await send({
      type: "library.settings.update",
      commandId: "cmd-disable-builtins",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          sharedAgentsSkillsDir: true,
          includeBuiltinSkills: false,
          executors: {
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "link" },
          },
        },
      },
    });
    await host.nativeSync.syncNow("disable_builtins");
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-worktree"))).toBe(false);
    expect(existsSync(join(fakeHome, ".agents", "skills", "ramulus-worktree"))).toBe(false);
    expect(existsSync(join(fakeHome, ".claude", "skills", "ramulus-core", "SKILL.md"))).toBe(true);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("preserves Vault-backed MCPs during deduplication, deduplicates project-synced & builtin items, and respects supportsDisabledTools/supportsEnvPlaceholder/AGY transport", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-ns-dedup-caps-"));
  const home = join(root, "home");
  const wsDir = join(root, "workspace");
  for (const dir of [
    wsDir,
    join(home, ".claude"),
    join(home, ".codex"),
    join(home, ".cline"),
    join(home, ".pi", "agent"),
    join(home, ".kiro"),
    join(home, ".copilot"),
    join(home, ".gemini", "config"),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: wsDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "DedupCaps Test",
    },
    { adapters: [createControlledAdapter("claude")], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();
    const wsId = host.snapshot().workspaces[0]?.id ?? "";
    expect(wsId).toBeTruthy();

    // Pause Native Sync while seeding entries so we run one clean sync pass at the end.
    await send({
      type: "library.settings.update",
      commandId: "cap-pause-initial",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: { ...DEFAULT_LIBRARY_SETTINGS.nativeSync, enabled: false, projectSync: false },
      },
    });
    await host.nativeSync.syncNow("cap-pause");

    // 1. Global MCPs: plain vs Vault-backed (bearerCredentialId, header credentialId, active header account credentialId, stdio env credentialId)
    await send({
      type: "library.add",
      commandId: "cap-mcp-plain",
      resource: {
        kind: "mcp",
        name: "plain-http",
        server: {
          transport: "http",
          url: "https://plain.example.com/mcp",
          bearerTokenEnv: null,
          disabledTools: ["danger_op"],
        },
      },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "cline" },
        { workspaceId: null, executor: "pi" },
        { workspaceId: null, executor: "kiro" },
        { workspaceId: null, executor: "copilot" },
        { workspaceId: null, executor: "agy" },
      ],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-sse",
      resource: {
        kind: "mcp",
        name: "events-sse",
        server: {
          transport: "sse",
          url: "https://events.example.com/sse",
          bearerTokenEnv: null,
        },
      },
      targets: [{ workspaceId: null, executor: "agy" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-env-placeholder",
      resource: {
        kind: "mcp",
        name: "env-auth-http",
        server: {
          transport: "http",
          url: "https://auth.example.com/mcp",
          bearerTokenEnv: "MY_API_TOKEN",
        },
      },
      targets: [{ workspaceId: null, executor: "cline" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-vault-bearer",
      resource: {
        kind: "mcp",
        name: "vault-bearer",
        server: {
          transport: "http",
          url: "https://vb.example.com/mcp",
          bearerTokenEnv: null,
          bearerCredentialId: "cred_bearer_1",
        },
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-vault-hdr",
      resource: {
        kind: "mcp",
        name: "vault-hdr",
        server: {
          transport: "http",
          url: "https://vh.example.com/mcp",
          bearerTokenEnv: null,
          headers: [{ name: "X-Api-Key", value: "", credentialId: "cred_hdr_1" }],
        },
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-vault-acct",
      resource: {
        kind: "mcp",
        name: "vault-acct",
        server: {
          transport: "http",
          url: "https://va.example.com/mcp",
          bearerTokenEnv: null,
          activeHeaderAccountId: "ha_prod",
          headerAccounts: [
            {
              id: "ha_prod",
              label: "Prod",
              headers: [{ name: "X-Secret", value: "", credentialId: "cred_acct_1" }],
            },
          ],
        },
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-mcp-vault-stdio",
      resource: {
        kind: "mcp",
        name: "vault-stdio",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "vault-mcp"],
          env: [{ name: "SECRET_KEY", variable: "SECRET_KEY", credentialId: "cred_env_1" }],
        },
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });

    // 2. Workspace-scoped items synced by Project Sync
    await send({
      type: "library.add",
      commandId: "cap-ws-instr",
      resource: { kind: "instruction", name: "WS Rules", order: 0, text: "Follow workspace rules." },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });
    await send({
      type: "library.add",
      commandId: "cap-ws-skill",
      resource: { kind: "skill", name: "ws-deploy", description: "Workspace deploy", text: "# Deploy" },
      targets: [
        { workspaceId: wsId, executor: "claude" },
        { workspaceId: wsId, executor: "codex" },
      ],
    });
    await send({
      type: "library.add",
      commandId: "cap-ws-mcp",
      resource: {
        kind: "mcp",
        name: "ws-plain-mcp",
        server: {
          transport: "http",
          url: "https://ws.example.com/mcp",
          bearerTokenEnv: null,
          disabledTools: ["drop_table"],
        },
      },
      targets: [
        { workspaceId: wsId, executor: "claude" },
        { workspaceId: wsId, executor: "gemini" },
        { workspaceId: wsId, executor: "opencode" },
        { workspaceId: wsId, executor: "pi" },
      ],
    });
    await send({
      type: "library.add",
      commandId: "cap-ws-vault-mcp",
      resource: {
        kind: "mcp",
        name: "ws-vault-mcp",
        server: {
          transport: "http",
          url: "https://wsv.example.com/mcp",
          bearerTokenEnv: null,
          bearerCredentialId: "cred_ws_1",
        },
      },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });
    const wsHookAdd = await send({
      type: "library.add",
      commandId: "cap-ws-hook-add",
      resource: {
        kind: "hook",
        name: "ws-guard",
        event: "before-tool",
        command: "echo ws-guard",
        matcher: "Bash",
        timeout: 10,
      },
    });
    const wsHookId = wsHookAdd.result?.entryId ?? "";
    await send({
      type: "library.target",
      commandId: "cap-ws-hook-enable",
      entryId: wsHookId,
      target: { workspaceId: wsId, executor: "claude" },
      enabled: true,
      revision: 1,
    });
    await send({
      type: "library.add",
      commandId: "cap-ws-subagent",
      resource: {
        kind: "profile",
        name: "ws-reviewer",
        description: "Workspace reviewer",
        text: "# Review workspace PRs",
        access: "read-only",
        nativeSubagentEligible: true,
        optionalLibrarySkills: ["ws-deploy"],
        optionalLibraryMcp: ["ws-plain-mcp"],
      },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });

    await send({
      type: "library.settings.update",
      commandId: "cap-settings",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          projectSync: true,
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: true,
          executors: {
            claude: {
              enabled: true,
              kinds: ["instruction", "mcp", "skill", "hook", "profile"],
              skillDelivery: "link",
            },
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "link" },
            // This fixture exercises native project writers without relying on executables on PATH.
            opencode: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            gemini: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            cline: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            pi: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            kiro: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            copilot: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            agy: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
          },
        },
      },
    });

    const synced = await host.nativeSync.syncNow("cap-sync");

    // Verify supportsDisabledTools: Cline gets disabledTools; Pi/Kiro/Copilot do NOT leak disabledTools!
    const clineCfg = JSON.parse(
      readFileSync(join(home, ".cline", "data", "settings", "cline_mcp_settings.json"), "utf8"),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(clineCfg.mcpServers["plain-http"]?.disabledTools).toEqual(["danger_op"]);
    // supportsEnvPlaceholder=false on Cline -> env-auth-http skipped with missing_env_syntax problem
    expect(clineCfg.mcpServers["env-auth-http"]).toBeUndefined();
    expect(
      synced.problems.some(
        (p) => p.executor === "cline" && p.name === "env-auth-http" && p.code === "missing_env_syntax",
      ),
    ).toBe(true);

    for (const cfgPath of [
      join(home, ".pi", "agent", "mcp.json"),
      join(home, ".kiro", "settings", "mcp.json"),
      join(home, ".copilot", "mcp-config.json"),
    ]) {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      expect(parsed.mcpServers["plain-http"]).toBeDefined();
      expect(parsed.mcpServers["plain-http"]?.disabledTools).toBeUndefined();
    }

    // Verify AGY preserves transport distinction between http (`type: "http"`, `serverUrl`) and sse (`type: "sse"`, `url`)
    const agyCfg = JSON.parse(readFileSync(join(home, ".gemini", "config", "mcp_config.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(agyCfg.mcpServers["plain-http"]).toMatchObject({
      type: "http",
      serverUrl: "https://plain.example.com/mcp",
    });
    expect(agyCfg.mcpServers["events-sse"]).toMatchObject({
      type: "sse",
      url: "https://events.example.com/sse",
    });
    const agyInv = await host.nativeSync.scanNativeInventory();
    expect(agyInv.items.find((i) => i.executor === "agy" && i.name === "events-sse")?.meta?.transport).toBe("sse");
    expect(agyInv.items.find((i) => i.executor === "agy" && i.name === "plain-http")?.meta?.transport).toBe("http");

    // Verify project-sync disabledTools/excludeTools + subagent skills/mcpServers
    const geminiProj = JSON.parse(readFileSync(join(wsDir, ".gemini", "settings.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(geminiProj.mcpServers["ws-plain-mcp"]?.excludeTools).toEqual(["drop_table"]);
    const opencodeProj = JSON.parse(readFileSync(join(wsDir, "opencode.json"), "utf8")) as {
      tools?: Record<string, boolean>;
    };
    expect(opencodeProj.tools?.["ws-plain-mcp_drop_table"]).toBe(false);
    const claudeProjLocal = JSON.parse(readFileSync(join(wsDir, ".claude", "settings.local.json"), "utf8")) as {
      permissions?: { deny?: string[] };
    };
    expect(claudeProjLocal.permissions?.deny).toContain("mcp__ws-plain-mcp__drop_table");
    const piProj = JSON.parse(readFileSync(join(wsDir, ".pi", "mcp.json"), "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(piProj.mcpServers["ws-plain-mcp"]?.disabledTools).toBeUndefined();

    const wsSubagentMd = readFileSync(join(wsDir, ".claude", "agents", "ws-reviewer.md"), "utf8");
    expect(wsSubagentMd).toContain("ws-deploy");
    expect(wsSubagentMd).toContain("ws-plain-mcp");

    // Verify launch deduplication:
    // - strips non-Vault global + project MCPs
    // - KEEPS ALL Vault-backed MCPs (bearer, header, active header account, stdio env, workspace Vault MCP)
    // - strips project-synced instructions, skills, hooks, subagents
    // - strips natively-synced builtin skills when includeBuiltinSkills is true
    const dedupedClaude = host.nativeSync.deduplicateLaunchAdoption("claude", wsId, {
      instructions: "Follow workspace rules.\n\nKeep extra",
      skills: [
        { kind: "skill", name: "ws-deploy", description: "Deploy", text: "# Deploy" },
        { kind: "skill", name: "ramulus-core", description: "Core", text: "# Core", source: "builtin" },
      ],
      servers: [
        {
          name: "ramulus-plain-http",
          server: { transport: "http", url: "https://plain.example.com/mcp", bearerTokenEnv: null },
        },
        {
          name: "ramulus-vault-bearer",
          server: {
            transport: "http",
            url: "https://vb.example.com/mcp",
            bearerTokenEnv: null,
            bearerCredentialId: "cred_bearer_1",
          },
        },
        {
          name: "ramulus-vault-hdr",
          server: {
            transport: "http",
            url: "https://vh.example.com/mcp",
            bearerTokenEnv: null,
            headers: [{ name: "X-Api-Key", value: "", credentialId: "cred_hdr_1" }],
          },
        },
        {
          name: "ramulus-vault-acct",
          server: { transport: "http", url: "https://va.example.com/mcp", bearerTokenEnv: null },
        },
        {
          name: "ramulus-vault-stdio",
          server: {
            transport: "stdio",
            command: "npx",
            args: ["-y", "vault-mcp"],
            env: [{ name: "SECRET_KEY", variable: "SECRET_KEY", credentialId: "cred_env_1" }],
          },
        },
        {
          name: "ramulus-ws-plain-mcp",
          server: { transport: "http", url: "https://ws.example.com/mcp", bearerTokenEnv: null },
        },
        {
          name: "ramulus-ws-vault-mcp",
          server: {
            transport: "http",
            url: "https://wsv.example.com/mcp",
            bearerTokenEnv: null,
            bearerCredentialId: "cred_ws_1",
          },
        },
      ],
      hooks: [
        {
          id: wsHookId,
          hook: {
            kind: "hook",
            name: "ws-guard",
            event: "before-tool",
            command: "echo ws-guard",
            matcher: "Bash",
            timeout: 10,
          },
        },
      ],
      subagents: [{ name: "ws-reviewer", description: "Workspace reviewer", text: "# Review workspace PRs" }],
      guidanceScenario: "default",
    });

    expect(dedupedClaude.adoption.instructions).toBe("Keep extra");
    expect(dedupedClaude.adoption.skills).toEqual([]);
    expect(dedupedClaude.adoption.hooks).toEqual([]);
    expect(dedupedClaude.adoption.subagents).toEqual([]);
    expect(dedupedClaude.adoption.servers.map((s) => s.name)).toEqual([
      "ramulus-vault-bearer",
      "ramulus-vault-hdr",
      "ramulus-vault-acct",
      "ramulus-vault-stdio",
      "ramulus-ws-vault-mcp",
    ]);

    // Verify Codex deduplicates project-synced shared `.agents/skills` (`ws:<wsId>:shared-agents`)
    const dedupedCodex = host.nativeSync.deduplicateLaunchAdoption("codex", wsId, {
      instructions: "",
      skills: [{ kind: "skill", name: "ws-deploy", description: "Deploy", text: "# Deploy" }],
      servers: [],
      hooks: [],
      guidanceScenario: "default",
    });
    expect(dedupedCodex.adoption.skills).toEqual([]);
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("manages Hermes YAML & Goose YAML MCP sync, headers, clash/user_modified detection, unmanaged removal, and clean withdrawal", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-ns-yaml-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".hermes"), { recursive: true });
  mkdirSync(join(home, ".config", "goose"), { recursive: true });

  const hermesYaml = join(home, ".hermes", "config.yaml");
  writeFileSync(
    hermesYaml,
    `model: nous-hermes\nmcp_servers:\n  user-hermes:\n    url: "https://user.hermes.example/mcp"\n  remove-me-hermes:\n    command: "npx"\n    args: ["-y", "stale-hermes"]\n`,
    "utf8",
  );
  const gooseYaml = join(home, ".config", "goose", "config.yaml");
  writeFileSync(
    gooseYaml,
    `GOOSE_PROVIDER: anthropic\nextensions:\n  user-goose:\n    enabled: true\n    type: streamable_http\n    uri: "https://user.goose.example/mcp"\n  remove-me-goose:\n    enabled: true\n    type: stdio\n    cmd: "npx"\n    args: ["-y", "stale-goose"]\n`,
    "utf8",
  );

  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "YamlSync Test",
    },
    { adapters: [], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    // 1. Scan & import Hermes YAML MCP
    expect(readHermesMcpNames(readFileSync(hermesYaml, "utf8"))).toEqual(["user-hermes", "remove-me-hermes"]);
    const inv = await host.nativeSync.scanNativeInventory();
    expect(inv.items.some((i) => i.executor === "hermes" && i.kind === "mcp" && i.name === "user-hermes")).toBe(true);
    expect(inv.items.some((i) => i.executor === "hermes" && i.kind === "mcp" && i.name === "remove-me-hermes")).toBe(
      true,
    );
    const impHermes = await host.nativeSync.importNativeItem("hermes", "mcp", "user-hermes");
    expect(host.snapshot().library.find((e) => e.id === impHermes.entryId)?.resource).toMatchObject({
      kind: "mcp",
      name: "user-hermes",
      server: { transport: "http", url: "https://user.hermes.example/mcp" },
    });

    // 2. Add Library MCPs targeting Hermes & Goose: remote with headers+bearerTokenEnv, stdio, and clashing names
    await send({
      type: "library.add",
      commandId: "yaml-remote",
      resource: {
        kind: "mcp",
        name: "api-remote",
        server: {
          transport: "http",
          url: "https://api.example.com/mcp",
          bearerTokenEnv: "API_BEARER",
          headers: [{ name: "X-Tenant", value: `acme-${envRef("ENV_ID")}` }],
          startupTimeoutSec: 30,
        },
      },
      targets: [
        { workspaceId: null, executor: "hermes" },
        { workspaceId: null, executor: "goose" },
      ],
    });
    await send({
      type: "library.add",
      commandId: "yaml-stdio",
      resource: {
        kind: "mcp",
        name: "local-hermes",
        server: {
          transport: "stdio",
          command: "uvx",
          args: ["mcp-server-git"],
          env: [{ name: "GIT_TOKEN", variable: "GIT_TOKEN" }],
        },
      },
      targets: [{ workspaceId: null, executor: "hermes" }],
    });
    // Target existing user-hermes entry -> must report user_owned_clash on hermes!
    await send({
      type: "library.target",
      commandId: "yaml-clash-hermes",
      entryId: impHermes.entryId,
      target: { workspaceId: null, executor: "hermes" },
      enabled: true,
    });
    // Clashing Goose entry -> must report user_owned_clash on goose!
    await send({
      type: "library.add",
      commandId: "yaml-clash-goose",
      resource: {
        kind: "mcp",
        name: "user-goose",
        server: { transport: "http", url: "https://ramulus.override.example/mcp", bearerTokenEnv: null },
      },
      targets: [{ workspaceId: null, executor: "goose" }],
    });

    await send({
      type: "library.settings.update",
      commandId: "yaml-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: {
          ...DEFAULT_LIBRARY_SETTINGS.nativeSync,
          enabled: true,
          projectSync: false,
          sharedAgentsSkillsDir: false,
          includeBuiltinSkills: false,
          executors: {
            hermes: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
            goose: { enabled: true, kinds: ["mcp"], skillDelivery: "link" },
          },
        },
      },
    });

    const synced = await host.nativeSync.syncNow("yaml-sync");
    expect(
      synced.problems.some((p) => p.executor === "hermes" && p.name === "user-hermes" && p.code === "user_owned_clash"),
    ).toBe(true);
    expect(
      synced.problems.some((p) => p.executor === "goose" && p.name === "user-goose" && p.code === "user_owned_clash"),
    ).toBe(true);

    // Verify Goose & Hermes emitted headers + Authorization: Bearer ${API_BEARER} and kept user entries untouched!
    const hermesAfter = readFileSync(hermesYaml, "utf8");
    expect(hermesAfter).toContain("model: nous-hermes");
    expect(hermesAfter).toContain('url: "https://user.hermes.example/mcp"');
    expect(hermesAfter).toContain('url: "https://api.example.com/mcp"');
    expect(hermesAfter).toContain(`X-Tenant: "acme-${envRef("ENV_ID")}"`);
    expect(hermesAfter).toContain(`Authorization: "Bearer ${envRef("API_BEARER")}"`);
    expect(hermesAfter).toContain('command: "uvx"');
    expect(hermesAfter).toContain(`GIT_TOKEN: "${envRef("GIT_TOKEN")}"`);

    const gooseAfter = readFileSync(gooseYaml, "utf8");
    expect(gooseAfter).toContain("GOOSE_PROVIDER: anthropic");
    expect(gooseAfter).toContain('uri: "https://user.goose.example/mcp"');
    expect(gooseAfter).toContain('uri: "https://api.example.com/mcp"');
    expect(gooseAfter).toContain(`X-Tenant: "acme-${envRef("ENV_ID")}"`);
    expect(gooseAfter).toContain(`Authorization: "Bearer ${envRef("API_BEARER")}"`);

    // 3. Manually edit managed `api-remote` in both YAML files -> user_modified detected & preserved!
    writeFileSync(hermesYaml, hermesAfter.replace("timeout: 30", "timeout: 99"), "utf8");
    writeFileSync(gooseYaml, gooseAfter.replace("timeout: 30", "timeout: 88"), "utf8");
    const afterEdit = await host.nativeSync.syncNow("yaml-edit-check");
    const hermesMod = afterEdit.problems.find(
      (p) => p.executor === "hermes" && p.name === "api-remote" && p.code === "user_modified",
    );
    const gooseMod = afterEdit.problems.find(
      (p) => p.executor === "goose" && p.name === "api-remote" && p.code === "user_modified",
    );
    expect(hermesMod).toBeDefined();
    expect(gooseMod).toBeDefined();
    expect(readFileSync(hermesYaml, "utf8")).toContain("timeout: 99");
    expect(readFileSync(gooseYaml, "utf8")).toContain("timeout: 88");

    // Resolve user_modified with use_ramulus -> restores timeout: 30 and clears problem
    const afterForceHermes = await host.nativeSync.resolveConflict(hermesMod!.id, "use_ramulus");
    expect(afterForceHermes.problems.some((p) => p.id === hermesMod!.id)).toBe(false);
    expect(readFileSync(hermesYaml, "utf8")).toContain("timeout: 30");
    const afterForceGoose = await host.nativeSync.resolveConflict(gooseMod!.id, "use_ramulus");
    expect(afterForceGoose.problems.some((p) => p.id === gooseMod!.id)).toBe(false);
    expect(readFileSync(gooseYaml, "utf8")).toContain("timeout: 30");

    // 4. Remove unmanaged YAML MCP items via removeFoundNativeItems
    const rmFound = await host.nativeSync.removeFoundNativeItems([
      { executor: "goose", kind: "mcp", name: "remove-me-goose" },
      { executor: "hermes", kind: "mcp", name: "remove-me-hermes" },
    ]);
    expect(rmFound).toEqual({ removed: 2, skipped: 0 });
    expect(readFileSync(gooseYaml, "utf8")).not.toContain("remove-me-goose");
    expect(readFileSync(gooseYaml, "utf8")).toContain("user-goose:");
    expect(readFileSync(hermesYaml, "utf8")).not.toContain("remove-me-hermes");
    expect(readFileSync(hermesYaml, "utf8")).toContain("user-hermes:");

    // 5. Turn Native Sync OFF -> cleanly withdraws Ramulus entries while keeping user entries & top-level settings
    await send({
      type: "library.settings.update",
      commandId: "yaml-disable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        nativeSync: { ...DEFAULT_LIBRARY_SETTINGS.nativeSync, enabled: false, projectSync: false },
      },
    });
    await host.nativeSync.syncNow("yaml-off");
    const hermesFinal = readFileSync(hermesYaml, "utf8");
    expect(hermesFinal).toContain("model: nous-hermes");
    expect(hermesFinal).toContain("user-hermes:");
    expect(hermesFinal).not.toContain("api-remote:");
    expect(hermesFinal).not.toContain("local-hermes:");
    const gooseFinal = readFileSync(gooseYaml, "utf8");
    expect(gooseFinal).toContain("GOOSE_PROVIDER: anthropic");
    expect(gooseFinal).toContain("user-goose:");
    expect(gooseFinal).not.toContain("api-remote:");
  } finally {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("handles mixed-placeholder TOML headers, catalog workspace files for grok/kiro/kimi/codebuddy/hermes, Companion skill roots, and McpOAuth proxy env/accounts/disabledTools", async () => {
  // 1. Codex TOML mixed-placeholder headers
  const toml = renderCodexMcpSection("mixed-api", {
    transport: "http",
    url: "https://api.example.com/mcp",
    bearerTokenEnv: null,
    headers: [
      { name: "Authorization", value: `Bearer ${envRef("MY_BEARER_TOKEN")}` },
      { name: "X-Pure", value: envRef("PURE_KEY") },
      { name: "X-Mixed", value: `Token ${envRef("MIXED_KEY")}` },
      { name: "X-Static", value: "v1" },
      { name: "X-Vault", value: "", credentialId: "cred_skip" },
    ],
  });
  expect(toml).toContain('bearer_token_env_var = "MY_BEARER_TOKEN"');
  expect(toml).toContain(`X-Mixed = "Token ${envRef("MIXED_KEY")}"`);
  expect(toml).toContain('X-Static = "v1"');
  expect(toml).toContain('X-Pure = "PURE_KEY"');
  expect(toml).not.toContain("X-Vault");

  // 2. Companion nativeSkillRootRelForExecutor uses native-sync-spec dynamically
  expect(nativeSkillRootRelForExecutor("claude")).toBe(".claude/skills");
  expect(nativeSkillRootRelForExecutor("grok")).toBe(".grok/skills");
  expect(nativeSkillRootRelForExecutor("kiro")).toBe(".kiro/skills");
  expect(nativeSkillRootRelForExecutor("codebuddy")).toBe(".codebuddy/skills");
  expect(nativeSkillRootRelForExecutor("qoder")).toBe(".qoder/skills");
  expect(nativeSkillRootRelForExecutor("deepseek-harness")).toBe(".dsh/skills");
  expect(nativeSkillRootRelForExecutor("devin")).toBe(".devin/skills");
  expect(nativeSkillRootRelForExecutor("codex")).toBe(".agents/skills");
  expect(nativeSkillRootRelForExecutor("kimi")).toBe(".agents/skills");
  expect(nativeSkillRootRelForExecutor("hermes")).toBe(".agents/skills");
  expect(nativeSkillRootRelForExecutor("ramulus")).toBe(".agents/skills");

  // 3. Catalog NATIVE_WORKSPACE_FILES_BY_EXECUTOR + McpOAuthService.proxyRequest
  const root = mkdtempSync(join(tmpdir(), "ramulus-ns-proxy-cat-"));
  const home = join(root, "home");
  const wsDir = join(root, "workspace");
  mkdirSync(join(wsDir, ".grok", "rules"), { recursive: true });
  mkdirSync(join(wsDir, ".kiro", "steering"), { recursive: true });
  writeFileSync(join(wsDir, ".grok", "rules", "ramulus.md"), "Grok repo rules\n", "utf8");
  writeFileSync(join(wsDir, ".kiro", "steering", "ramulus.md"), "Kiro steering rules\n", "utf8");
  writeFileSync(join(wsDir, "CODEBUDDY.md"), "CodeBuddy repo rules\n", "utf8");
  writeFileSync(join(wsDir, "AGENTS.override.md"), "Override agent rules\n", "utf8");

  // Mock upstream MCP HTTP/SSE server
  let upstreamCalls = 0;
  let lastUpstreamHeaders: Record<string, string | string[] | undefined> = {};
  let replyAsSse = false;
  const mockServer = createServer((req, res) => {
    upstreamCalls += 1;
    lastUpstreamHeaders = req.headers;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method?: string };
      if (parsed.method === "tools/list") {
        const payload = {
          jsonrpc: "2.0",
          id: parsed.id ?? 1,
          result: {
            tools: [
              { name: "safe_read", description: "Safe read" },
              { name: "danger_drop", description: "Dangerous drop" },
            ],
          },
        };
        if (replyAsSse) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        } else {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(payload));
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: { content: [{ type: "text", text: "ok" }] } }),
      );
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  const mockAddr = mockServer.address();
  const mockPort = typeof mockAddr === "object" && mockAddr ? mockAddr.port : 0;

  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: wsDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "ProxyCatalog Test",
    },
    { adapters: [], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);

  try {
    const wsId = host.snapshot().workspaces[0]?.id ?? "";
    expect(
      host.libraryCatalog
        .previewEffective(wsId, "grok")
        .instructionBlocks.some((b) => b.label === ".grok/rules/ramulus.md"),
    ).toBe(true);
    expect(
      host.libraryCatalog
        .previewEffective(wsId, "kiro")
        .instructionBlocks.some((b) => b.label === ".kiro/steering/ramulus.md"),
    ).toBe(true);
    expect(
      host.libraryCatalog.previewEffective(wsId, "codebuddy").instructionBlocks.some((b) => b.label === "CODEBUDDY.md"),
    ).toBe(true);
    expect(
      host.libraryCatalog
        .previewEffective(wsId, "kimi")
        .instructionBlocks.some((b) => b.label === "AGENTS.override.md"),
    ).toBe(true);
    expect(
      host.libraryCatalog
        .previewEffective(wsId, "hermes")
        .instructionBlocks.some((b) => b.label === "AGENTS.override.md"),
    ).toBe(true);

    const added = await send({
      type: "library.add",
      commandId: "proxy-mcp-add",
      resource: {
        kind: "mcp",
        name: "proxied-api",
        server: {
          transport: "http",
          url: `http://127.0.0.1:${mockPort}/mcp`,
          bearerTokenEnv: null,
          headers: [{ name: "X-Default", value: "default-val" }],
          activeHeaderAccountId: "acct_prod",
          headerAccounts: [
            {
              id: "acct_prod",
              label: "Production",
              headers: [{ name: "X-Runtime-Key", value: `env-${envRef("RUNTIME_ONLY_SECRET")}` }],
              bearerTokenEnv: "RUNTIME_ONLY_BEARER",
            },
          ],
          disabledTools: ["danger_drop"],
        },
      },
    });
    const entryId = added.result?.entryId ?? "";
    expect(entryId).toBeTruthy();

    const oauthProxy = new McpOAuthService(host.repo, host.vault, undefined, () => ({
      RUNTIME_ONLY_SECRET: "shell-secret-123",
      RUNTIME_ONLY_BEARER: "shell-bearer-456",
    }));

    // JSON tools/list: uses resolved runtime env + activeHeaderAccountId headers AND strips disabledTools
    const listRes = await oauthProxy.proxyRequest(
      entryId,
      new Request("http://127.0.0.1/mcp/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(listJson.result.tools.map((t) => t.name)).toEqual(["safe_read"]);
    expect(lastUpstreamHeaders["x-runtime-key"]).toBe("env-shell-secret-123");
    expect(lastUpstreamHeaders.authorization).toBe("Bearer shell-bearer-456");
    expect(lastUpstreamHeaders["x-default"]).toBeUndefined();

    // SSE tools/list: strips disabledTools in SSE data frames too
    replyAsSse = true;
    const sseRes = await oauthProxy.proxyRequest(
      entryId,
      new Request("http://127.0.0.1/mcp/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
    );
    const sseText = await sseRes.text();
    expect(sseText).toContain("safe_read");
    expect(sseText).not.toContain("danger_drop");
    replyAsSse = false;

    // Blocked tools/call rejected cleanly WITHOUT touching upstream
    const callsBeforeBlocked = upstreamCalls;
    const blockedRes = await oauthProxy.proxyRequest(
      entryId,
      new Request("http://127.0.0.1/mcp/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "danger_drop", arguments: {} },
        }),
      }),
    );
    const blockedJson = (await blockedRes.json()) as { id: number; error?: { code: number; message: string } };
    expect(blockedJson.id).toBe(3);
    expect(blockedJson.error?.code).toBe(-32602);
    expect(blockedJson.error?.message).toContain("danger_drop");
    expect(upstreamCalls).toBe(callsBeforeBlocked);

    // Allowed tools/call forwards to upstream cleanly
    const allowedRes = await oauthProxy.proxyRequest(
      entryId,
      new Request("http://127.0.0.1/mcp/proxy", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "safe_read", arguments: {} },
        }),
      }),
    );
    const allowedJson = (await allowedRes.json()) as { result?: { content?: Array<{ text: string }> } };
    expect(allowedJson.result?.content?.[0]?.text).toBe("ok");
    expect(upstreamCalls).toBe(callsBeforeBlocked + 1);
  } finally {
    mockServer.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});
