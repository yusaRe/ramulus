import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Command,
  DEFAULT_LIBRARY_SETTINGS,
  type LibraryEntry,
  type LibrarySkill,
  McpRouterConnectInfo,
  Routes,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";

function makeIsolatedHost(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".agents", "skills"), { recursive: true });
  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "WYSIWYG Test",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home },
  );
  const send = (command: Command) => executeCommand(host, command);
  const cleanup = async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, home, host, send, cleanup };
}

it("checks file creation, replacement and deletion at the Host and compensates failed metadata saves", async () => {
  const { host, send, cleanup } = makeIsolatedHost("ramulus-reviewed-files-");
  try {
    const added = await send({
      type: "library.add",
      commandId: "review-files",
      resource: { kind: "skill", name: "demo", description: "Example", text: "# Demo" },
    });
    const id = added.result?.entryId ?? "";
    const app = createApp(host);
    const path = "references/demo.md";
    const request = (input: object) =>
      app.request(Routes.librarySkillFileChange(id), {
        method: "POST",
        headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path, ...input }),
      });
    const file = join(host.skillStore.skillDirPath("demo"), path);
    const write = { action: "write", text: "first" };
    expect(await (await request(write)).json()).toMatchObject({ result: "preview", hash: null });
    expect(existsSync(file)).toBe(false);
    const created = (await (await request({ ...write, expectedHash: null })).json()) as { hash: string };
    const rev = host.repo.libraryEntry(id)?.revision;
    expect((await request({ ...write, expectedHash: null })).status).toBe(409);
    expect(await (await request({ ...write, expectedHash: created.hash })).json()).toMatchObject({
      result: "unchanged",
    });
    expect(host.repo.libraryEntry(id)?.revision).toBe(rev);
    const remove = { action: "delete", expectedHash: created.hash };
    writeFileSync(file, "local edit");
    expect((await request(remove)).status).toBe(409);
    expect((await request({ ...write, expectedHash: created.hash })).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe("local edit");
    const review = (await (await request({ action: "delete" })).json()) as { hash: string };
    const current = { ...remove, expectedHash: review.hash };
    const spy = vi.spyOn(host.repo, "saveLibraryEntry").mockImplementationOnce(() => {
      throw new Error("fail save");
    });
    expect((await request(current)).status).toBe(400);
    spy.mockRestore();
    expect(readFileSync(file, "utf8")).toBe("local edit");
    expect(host.repo.libraryEntry(id)?.revision).toBe(rev);
    expect((await request(current)).status).toBe(200);
    expect(existsSync(file)).toBe(false);
    expect((await request({ ...write, expectedHash: review.hash })).status).toBe(409);
    expect((await request({ action: "delete", path: "SKILL.md" })).status).toBe(400);
    expect((await request({ action: "delete", expectedHash: null })).status).toBe(400);
  } finally {
    vi.restoreAllMocks();
    await cleanup();
  }
});

it("WYSIWYG default-on sync, full-directory SkillStore, ~/.agents/skills deduplication, and Copy-mode takeEdits pull-back", async () => {
  const { home, host, send, cleanup } = makeIsolatedHost("ramulus-wysiwyg-skills-");
  try {
    // 1. Native Sync & Project Sync are ON by default
    const initialSettings = host.snapshot().librarySettings;
    expect(initialSettings?.nativeSync.enabled).toBe(true);
    expect(initialSettings?.nativeSync.projectSync).toBe(true);

    // 2. Add a Skill targeting claude + codex
    const addSkill = await send({
      type: "library.add",
      commandId: "ws-add-skill",
      resource: {
        kind: "skill",
        name: "release-check",
        description: "Run release verification",
        text: "# Release Check\nStep 1: run tests.",
      },
      targets: [
        { workspaceId: null, executor: "claude" },
        { workspaceId: null, executor: "codex" },
      ],
    });
    expect(addSkill.status).toBe("accepted");
    const entryId = addSkill.result?.entryId ?? "";
    expect(entryId).toBeTruthy();
    const getSkill = () =>
      host.snapshot().library.find((e) => e.id === entryId) as LibraryEntry & { resource: LibrarySkill };

    // 3. Multi-file SkillStore: write scripts/check.sh & code.js, enforce optimistic expectedHash
    const list1 = host.skillStore.listFiles(getSkill());
    expect(list1.files.some((f) => f.path === "SKILL.md")).toBe(true);
    expect(list1.hasCode).toBe(false);

    host.skillStore.writeFile(getSkill(), "scripts/check.sh", "#!/bin/sh\necho ok\n");
    const codeWrite = host.skillStore.writeFile(
      getSkill(),
      "code.js",
      "export default async function(args) { return { ok: true, n: args?.n ?? 0 }; }\n",
    );
    expect(codeWrite.file.hash).toBeTruthy();

    // Optimistic concurrency conflict check
    expect(() =>
      host.skillStore.writeFile(getSkill(), "code.js", "// stale", { expectedHash: "0000000000000000" }),
    ).toThrow(/modified|conflict|mismatch/i);

    const list2 = host.skillStore.listFiles(getSkill());
    expect(list2.hasCode).toBe(true);
    expect(list2.files.map((f) => f.path)).toEqual(expect.arrayContaining(["SKILL.md", "scripts/check.sh", "code.js"]));

    // 4. Shared ~/.agents/skills deduplication:
    // Codex reads ~/.agents/skills directly -> NO duplicate under ~/.codex/skills; Claude DOES get ~/.claude/skills.
    const sharedSettings = host.repo.librarySettings();
    await send({
      type: "library.settings.update",
      commandId: "ws-shared-on",
      settings: {
        ...sharedSettings,
        nativeSync: {
          ...sharedSettings.nativeSync,
          enabled: true,
          sharedAgentsSkillsDir: true,
          skillDelivery: "link",
          executors: {
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
          },
        },
      },
    });
    const statusShared = await host.nativeSync.syncNow();
    expect(existsSync(join(home, ".agents", "skills", "release-check", "scripts", "check.sh"))).toBe(true);
    expect(existsSync(join(home, ".claude", "skills", "release-check", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".codex", "skills", "release-check"))).toBe(false);
    expect(statusShared.executors.find((e) => e.executor === "codex")?.readsSharedSkills).toBe(true);

    // 5. Switch to Copy mode, edit ~/.claude/skills/release-check/SKILL.md directly on disk -> conflict -> takeEdits!
    const copySettings = host.repo.librarySettings();
    await send({
      type: "library.settings.update",
      commandId: "ws-copy-mode",
      settings: {
        ...copySettings,
        nativeSync: {
          ...copySettings.nativeSync,
          sharedAgentsSkillsDir: false,
          skillDelivery: "copy",
          executors: {
            claude: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
            codex: { enabled: true, kinds: ["skill"], skillDelivery: "inherit" },
          },
        },
      },
    });
    await host.nativeSync.syncNow();
    const claudeSkillFile = join(home, ".claude", "skills", "release-check", "SKILL.md");
    const codexSkillFile = join(home, ".codex", "skills", "release-check", "SKILL.md");
    expect(lstatSync(join(home, ".claude", "skills", "release-check")).isSymbolicLink()).toBe(false);
    expect(existsSync(codexSkillFile)).toBe(true);

    // Simulate user editing the copied skill file directly inside Claude's folder
    writeFileSync(
      claudeSkillFile,
      "---\nname: release-check\ndescription: Run release verification\n---\n\n# Release Check\nStep 1: run tests.\nStep 2: user edited locally!\n",
    );
    const conflictStatus = await host.nativeSync.syncNow();
    const modProblem = conflictStatus.problems.find(
      (p) => p.kind === "skill" && p.name === "release-check" && p.code === "user_modified",
    );
    expect(modProblem).toBeTruthy();

    // Take edits back into Ramulus -> propagates to Codex and clears conflict!
    const afterTake = await host.nativeSync.takeEdits(modProblem!.id);
    expect(afterTake.problems.some((p) => p.id === modProblem!.id)).toBe(false);
    expect(readFileSync(codexSkillFile, "utf8")).toContain("user edited locally!");
    const updatedEntry = host.snapshot().library.find((e) => e.id === entryId);
    expect(updatedEntry?.resource.kind === "skill" ? updatedEntry.resource.text : "").toContain("user edited locally!");
  } finally {
    await cleanup();
  }
});

it("Hand Over ('Manage in Ramulus'), reversible Put Back on remove, and Remove Found Native", async () => {
  const { home, host, send, cleanup } = makeIsolatedHost("ramulus-wysiwyg-handover-");
  try {
    // Seed unmanaged skill in ~/.claude/skills/my-handover with a helper script
    const nativeSkillDir = join(home, ".claude", "skills", "my-handover");
    mkdirSync(join(nativeSkillDir, "scripts"), { recursive: true });
    writeFileSync(
      join(nativeSkillDir, "SKILL.md"),
      "---\nname: my-handover\ndescription: Existing local skill\n---\n\n# My Handover\nKeep my scripts.\n",
    );
    writeFileSync(join(nativeSkillDir, "scripts", "run.sh"), "#!/bin/sh\necho hello\n");

    // Seed unmanaged MCP in ~/.claude.json alongside a second one
    const claudeJson = join(home, ".claude.json");
    writeFileSync(
      claudeJson,
      JSON.stringify(
        {
          mcpServers: {
            "stale-mcp": { type: "http", url: "https://stale.example.com/mcp" },
            "keep-mcp": { type: "http", url: "https://keep.example.com/mcp" },
          },
        },
        null,
        2,
      ),
    );

    const inv = await host.nativeSync.scanNativeInventory();
    const skillInv = inv.items.find((i) => i.executor === "claude" && i.kind === "skill" && i.name === "my-handover");
    expect(skillInv?.homeOriginEligible).toBe(true);

    // Hand over to Ramulus
    const ho = await host.nativeSync.handOverNativeSkills([{ executor: "claude", name: "my-handover" }]);
    expect(ho.handedOver.length).toBe(1);
    const entryId = ho.handedOver[0]!.entryId;
    const entry = host.snapshot().library.find((e) => e.id === entryId);
    expect(entry?.homeOrigin?.path).toBe(nativeSkillDir);
    // Original path is now a symlink pointing back to Ramulus SkillStore, with scripts intact
    expect(lstatSync(nativeSkillDir).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(nativeSkillDir, "scripts", "run.sh"), "utf8")).toContain("echo hello");

    // Remove with putBack: true -> restores real directory back to ~/.claude/skills/my-handover!
    const rmRes = await send({
      type: "library.remove",
      commandId: "ws-rm-putback",
      entryId,
      revision: entry!.revision,
      putBack: true,
    });
    expect(rmRes.status).toBe("accepted");
    expect(existsSync(nativeSkillDir)).toBe(true);
    expect(lstatSync(nativeSkillDir).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(nativeSkillDir, "scripts", "run.sh"), "utf8")).toContain("echo hello");

    // Remove unmanaged MCP via removeFoundNativeItems -> removes stale-mcp only, preserves keep-mcp
    const rmFound = await host.nativeSync.removeFoundNativeItems([
      { executor: "claude", kind: "mcp", name: "stale-mcp" },
    ]);
    expect(rmFound.removed).toBe(1);
    const parsedClaude = JSON.parse(readFileSync(claudeJson, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(parsedClaude.mcpServers["stale-mcp"]).toBeUndefined();
    expect(parsedClaude.mcpServers["keep-mcp"]).toBeTruthy();
  } finally {
    await cleanup();
  }
});

it("Workspace Project Sync writes native project files, manages .git/info/exclude (never .gitignore), follows Git worktrees, and exports/applies bundles", async () => {
  const { root, host, send, cleanup } = makeIsolatedHost("ramulus-wysiwyg-project-");
  try {
    // Create a real git repo and a linked git worktree
    const repoDir = join(root, "demo-repo");
    const wtDir = join(root, "demo-repo-wt");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@ramulus.local"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Ramulus Test"], { cwd: repoDir, stdio: "ignore" });
    writeFileSync(join(repoDir, "README.md"), "# Demo Repo\n");
    writeFileSync(join(repoDir, "CLAUDE.md"), "# Project's own instructions\n");
    execFileSync("git", ["add", "README.md", "CLAUDE.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "feat/wt", wtDir], { cwd: repoDir, stdio: "ignore" });

    // Register repo as a Ramulus workspace
    const addWs = await send({
      type: "workspace.add",
      commandId: "proj-add",
      projectId: null,
      path: repoDir,
      name: "Demo Repo",
    });
    expect(addWs.status).toBe("accepted");
    const wsId = addWs.result?.workspaceId ?? "";
    expect(wsId).toBeTruthy();

    const settings = host.repo.librarySettings();
    await send({
      type: "library.settings.update",
      commandId: "follow-linked-worktrees",
      settings: { ...settings, nativeSync: { ...settings.nativeSync, followWorktrees: [wsId] } },
    });
    // Add a workspace-scoped Skill & MCP
    await send({
      type: "library.add",
      commandId: "proj-skill",
      resource: {
        kind: "skill",
        name: "repo-helper",
        description: "Repo helper skill",
        text: "# Repo Helper\n",
      },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });
    await send({
      type: "library.add",
      commandId: "proj-mcp",
      resource: {
        kind: "mcp",
        name: "repo-db",
        server: { transport: "http", url: "https://db.internal/mcp", bearerTokenEnv: null },
      },
      targets: [{ workspaceId: wsId, executor: "claude" }],
    });

    const pStatus = await host.projectSync.syncWorkspace(wsId);
    expect(pStatus.isGitRepo).toBe(true);
    expect(pStatus.appliedCount).toBeGreaterThanOrEqual(2);
    expect(pStatus.worktreeSiblings.some((w) => w.path.endsWith("demo-repo-wt"))).toBe(true);
    expect(pStatus.ownItems.some((o) => o.kind === "instruction" && o.path === "CLAUDE.md")).toBe(true);

    // Both main repo AND sibling worktree receive materialized files
    expect(existsSync(join(repoDir, ".claude", "skills", "repo-helper", "SKILL.md"))).toBe(true);
    expect(existsSync(join(wtDir, ".claude", "skills", "repo-helper", "SKILL.md"))).toBe(true);
    expect(existsSync(join(repoDir, ".mcp.json"))).toBe(true);
    expect(existsSync(join(wtDir, ".mcp.json"))).toBe(true);

    // .git/info/exclude updated; .gitignore NEVER touched!
    expect(existsSync(join(repoDir, ".gitignore"))).toBe(false);
    const excludeText = readFileSync(join(repoDir, ".git", "info", "exclude"), "utf8");
    expect(excludeText).toContain("# >>> ramulus-library");
    expect(excludeText).toContain(".mcp.json");

    // Export and apply round-trip
    const bundle = host.projectSync.exportProject(wsId);
    expect(bundle.entries.some((e) => e.name === "repo-helper")).toBe(true);
    expect(bundle.entries.some((e) => e.name === "repo-db")).toBe(true);
    const applied = await host.projectSync.applyProject(wsId, bundle);
    expect(applied.applied + applied.created).toBeGreaterThanOrEqual(2);
  } finally {
    await cleanup();
  }
});

it("Claude Plugin Bundle importer expands CLAUDE_PLUGIN_ROOT, keeps hooks untargeted, detects double-load, and cleans up on remove", async () => {
  const { root, home, host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-plugins-");
  try {
    // Seed a local Claude plugin directory
    const pluginSrc = join(root, "sample-plugin");
    mkdirSync(join(pluginSrc, ".claude-plugin"), { recursive: true });
    mkdirSync(join(pluginSrc, "skills", "plug-skill"), { recursive: true });
    mkdirSync(join(pluginSrc, "agents"), { recursive: true });
    mkdirSync(join(pluginSrc, "hooks"), { recursive: true });
    writeFileSync(
      join(pluginSrc, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "sample-plug", version: "1.2.0", description: "Sample plugin" }),
    );
    writeFileSync(
      join(pluginSrc, "skills", "plug-skill", "SKILL.md"),
      "---\nname: plug-skill\ndescription: Skill from plugin\n---\n\n# Plug Skill\n",
    );
    const pluginRootVar = "$" + "{CLAUDE_PLUGIN_ROOT}";
    writeFileSync(
      join(pluginSrc, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "plug-mcp": { command: "node", args: [`${pluginRootVar}/server.js`] },
        },
      }),
    );
    writeFileSync(
      join(pluginSrc, "agents", "plug-reviewer.md"),
      "---\nname: plug-reviewer\ndescription: Plugin reviewer\n---\n\nReview carefully.\n",
    );
    writeFileSync(
      join(pluginSrc, "hooks", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo safe" }] }],
        },
      }),
    );

    // Seed native Claude enabledPlugins so double-load warning triggers
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({ enabledPlugins: { "sample-plug@official": true } }),
    );

    const probed = await host.libraryPlugins.probe(pluginSrc);
    expect(probed.candidates.length).toBe(1);
    expect(probed.candidates[0]!.counts).toMatchObject({ skills: 1, mcp: 1, profiles: 1, hooks: 1 });

    const installed = await host.libraryPlugins.install({ source: pluginSrc, executors: ["claude"] });
    expect(installed.installed.length).toBe(1);
    const plug = installed.installed[0]!;
    expect(plug.nativeDoubleLoadWarning).toBeTruthy();

    // Check ${CLAUDE_PLUGIN_ROOT} expansion on MCP entry
    const mcpEntry = host.snapshot().library.find((e) => e.resource.kind === "mcp" && e.resource.name === "plug-mcp");
    expect(mcpEntry?.resource.kind === "mcp" && mcpEntry.resource.server.transport === "stdio").toBe(true);
    if (mcpEntry?.resource.kind === "mcp" && mcpEntry.resource.server.transport === "stdio") {
      expect(mcpEntry.resource.server.args[0]).not.toContain(pluginRootVar);
      expect(mcpEntry.resource.server.args[0]).toContain(plug.dirPath);
    }

    // Security invariant: plugin hooks start UNTARGETED!
    const hookEntry = host
      .snapshot()
      .library.find((e) => e.resource.kind === "hook" && e.pluginBundle === "sample-plug");
    expect(hookEntry?.targets).toEqual([]);

    // Native plugin inventory detects enabled Claude plugin
    const inv = await host.nativeSync.scanNativeInventory();
    expect(inv.plugins.some((p) => p.format === "claude" && p.name.includes("sample-plug"))).toBe(true);

    // Toggle plugin OFF then remove
    const disabled = await host.libraryPlugins.toggle("sample-plug", true);
    expect(disabled.disabled).toBe(true);
    const removed = await host.libraryPlugins.remove("sample-plug");
    expect(removed.removedEntries).toBeGreaterThanOrEqual(4);
    expect(host.snapshot().library.some((e) => e.pluginBundle === "sample-plug")).toBe(false);
  } finally {
    await cleanup();
  }
});

it("reviews plugin changes against both revisions, keeps target pins and rolls back staged files and the registry", async () => {
  const { home, root, host, send, cleanup } = makeIsolatedHost("plugin-safety-");
  try {
    const dir = join(root, "incoming");
    const skills = join(dir, "skills", "sample");
    const manifest = join(dir, ".claude-plugin", "plugin.json");
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    mkdirSync(skills, { recursive: true });
    const publish = (v: number) => {
      writeFileSync(manifest, JSON.stringify({ name: "example", version: String(v) }));
      writeFileSync(join(skills, "SKILL.md"), `---\nname: sample\ndescription: Example\n---\n\nRelease ${v}\n`);
    };
    publish(1);
    const record = (await host.libraryPlugins.install({ source: dir, executors: ["codex"] })).installed[0]!;
    const id = record.entryIds[0]!;
    const disk = join(host.skillStore.skillDirPath("sample"), "SKILL.md");
    const entry = () => host.repo.libraryEntry(id)!;
    const target = { workspaceId: null, executor: "codex", pinnedRevision: 1 };
    expect(
      (await send({ type: "library.target", entryId: id, enabled: true, target, revision: 1, commandId: "plugin-pin" }))
        .status,
    ).toBe("accepted");
    const op = { name: "example", action: "update" as const };
    publish(2);
    const preview = await host.libraryPlugins.review(op);
    expect(preview.changes).toMatchObject([{ id, revision: 2, action: "update", targets: [target], edited: false }]);
    expect(readFileSync(disk, "utf8")).toContain("Release 1");
    publish(3);
    await expect(host.libraryPlugins.review({ ...op, version: preview.version })).rejects.toMatchObject({
      code: "command_conflict",
    });
    const current = await host.libraryPlugins.review(op);
    const fail = vi.spyOn(host.repo, "saveLibraryEntry").mockImplementationOnce(() => {
      throw new Error("Injected failure");
    });
    await expect(host.libraryPlugins.review({ ...op, version: current.version })).rejects.toThrow("Injected failure");
    fail.mockRestore();
    expect(readFileSync(disk, "utf8")).toContain("Release 1");
    expect(host.libraryPlugins.list()[0]?.version).toBe("1");
    expect(entry().revision).toBe(2);
    expect((await host.libraryPlugins.review({ ...op, version: current.version })).status).toBe("applied");
    expect(entry()).toMatchObject({ id, revision: 3, targets: [target], resource: { text: "Release 3" } });
    expect(host.repo.libraryEntryRevision(id, 1)).toMatchObject({ text: "Release 1" });
    expect((await host.libraryPlugins.review(op)).status).toBe("unchanged");
    const before = entry().revision;
    host.libraryPlugins.toggle("example", true);
    expect(entry()).toMatchObject({ disabled: true, revision: before + 1 });
    publish(4);
    expect((await host.libraryPlugins.update("example")).disabled).toBe(true);
    expect(entry()).toMatchObject({ id, disabled: true, targets: [target] });
    host.libraryPlugins.toggle("example", false);
    expect(entry().disabled).toBe(false);
    writeFileSync(disk, "Local changes");
    const conflict = await host.libraryPlugins.review(op);
    expect(conflict.changes[0]?.edited).toBe(true);
    await expect(host.libraryPlugins.update("example")).rejects.toMatchObject({ code: "command_conflict" });
    expect(() => host.libraryPlugins.remove("example")).toThrow(/Local edits/);
    expect(readFileSync(disk, "utf8")).toBe("Local changes");
    await host.libraryPlugins.review({ ...op, version: conflict.version, replaceLocal: true });
    expect(readFileSync(disk, "utf8")).toContain("Release 4");
    expect(host.libraryPlugins.remove("example")).toEqual({ removedEntries: 1 });
    expect(existsSync(join(home, ".claude", "skills", "sample"))).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await cleanup();
  }
});

it("lists a useful plugin market catalog and installs only the selected marketplace plugin", async () => {
  const { root, host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-plugin-market-");
  try {
    const market = host.libraryPlugins.listMarket();
    expect(market.length).toBeGreaterThanOrEqual(12);
    expect(market.map((item) => item.name)).toEqual(
      expect.arrayContaining(["agent-sdk-dev", "frontend-design", "feature-dev", "plugin-dev", "security-guidance"]),
    );

    const marketplaceRoot = join(root, "sample-marketplace");
    for (const name of ["alpha-plugin", "beta-plugin"]) {
      mkdirSync(join(marketplaceRoot, "plugins", name, ".claude-plugin"), { recursive: true });
      writeFileSync(
        join(marketplaceRoot, "plugins", name, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name, version: "1.0.0", description: `${name} description` }),
      );
    }
    mkdirSync(join(marketplaceRoot, ".claude-plugin"), { recursive: true });
    writeFileSync(
      join(marketplaceRoot, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "sample-marketplace",
        plugins: [
          { name: "alpha-plugin", source: "./plugins/alpha-plugin" },
          { name: "beta-plugin", source: "./plugins/beta-plugin" },
        ],
      }),
    );

    const result = await host.libraryPlugins.install({
      source: marketplaceRoot,
      names: ["alpha-plugin"],
      executors: ["claude"],
    });
    expect(result.installed.map((item) => item.name)).toEqual(["alpha-plugin"]);
    expect(result.skipped).toEqual([]);
    expect(host.libraryPlugins.list().map((item) => item.name)).toContain("alpha-plugin");
    expect(host.libraryPlugins.list().map((item) => item.name)).not.toContain("beta-plugin");
  } finally {
    await cleanup();
  }
});

it("MCP Router runs skills.<name>(args) in run_code, supports save_as, and exposes connectInfo()", async () => {
  const { host, send, cleanup } = makeIsolatedHost("ramulus-wysiwyg-router-");
  try {
    const addSkill = await send({
      type: "library.add",
      commandId: "rt-skill",
      resource: {
        kind: "skill",
        name: "math-double",
        description: "Double a number",
        text: "# Math Double\n",
      },
      targets: [{ workspaceId: null, executor: "claude" }],
    });
    const skillId = addSkill.result?.entryId ?? "";
    const skillEntry = host.snapshot().library.find((e) => e.id === skillId) as LibraryEntry & {
      resource: LibrarySkill;
    };
    const written = host.skillStore.writeFile(
      skillEntry,
      "code.js",
      "export default async function(args) { return { doubled: Number(args?.n ?? 0) * 2 }; }\n",
    );
    await send({
      type: "library.update",
      commandId: "rt-skill-code",
      entryId: skillId,
      revision: skillEntry.revision,
      resource: written.updatedSkill,
      note: null,
    });

    // Enable MCP Router with codeMode
    await send({
      type: "library.settings.update",
      commandId: "rt-on",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true, codeMode: true },
      },
    });

    // Call run_code invoking skills.math_double({ n: 21 }) AND save_as: "saved-math-helper"
    const httpRes = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "run_code",
            arguments: {
              code: "const out = await skills.math_double({ n: 21 }); return out;",
              save_as: "saved-math-helper",
            },
          },
        }),
      }),
      { workspaceId: null, executor: "claude" },
    );
    const res = (await httpRes.json()) as { result?: { content?: Array<{ text?: string }>; isError?: boolean } };

    expect(res.result?.isError).not.toBe(true);
    const text = res.result?.content?.[0]?.text ?? "";
    expect(text).toContain("42");

    // save_as created a new Library Skill with code.js!
    const savedSkill = host
      .snapshot()
      .library.find((e) => e.resource.kind === "skill" && e.resource.name === "saved-math-helper") as
      | (LibraryEntry & { resource: LibrarySkill })
      | undefined;
    expect(savedSkill).toBeTruthy();
    expect(host.skillStore.listFiles(savedSkill!).hasCode).toBe(true);

    // connectInfo() returns local agents and external editor snippets
    const info = McpRouterConnectInfo.parse(await host.mcpRouter.connectInfo());
    expect(info.enabled).toBe(true);
    expect(info.externalClients.map((c) => c.id)).toEqual(
      expect.arrayContaining(["grok", "vscode", "windsurf", "generic"]),
    );
    expect(info.agents.some((a) => a.executor === "claude" && a.installed)).toBe(true);
  } finally {
    await cleanup();
  }
});

it("Encrypted Backup v3 exports/restores Library entries & skill assets while excluding localOnly/offHere/localOverride and keeping Hooks untargeted", async () => {
  const src = makeIsolatedHost("ramulus-wysiwyg-bk-src-");
  const dst = makeIsolatedHost("ramulus-wysiwyg-bk-dst-");
  try {
    // 1. Portable skill with scripts/tool.sh
    const addSkill = await src.send({
      type: "library.add",
      commandId: "bk-skill",
      resource: { kind: "skill", name: "portable-skill", description: "Portable", text: "# Portable\n" },
      targets: [{ workspaceId: null, executor: "claude" }],
    });
    const srcSkillEntry = src.host
      .snapshot()
      .library.find((e) => e.id === addSkill.result!.entryId!) as LibraryEntry & { resource: LibrarySkill };
    src.host.skillStore.writeFile(srcSkillEntry, "scripts/tool.sh", "#!/bin/sh\necho portable\n");

    // 2. localOnly MCP -> MUST NOT be exported
    await src.send({
      type: "library.add",
      commandId: "bk-local-only",
      resource: {
        kind: "mcp",
        name: "secret-local-mcp",
        server: { transport: "stdio", command: "/opt/private/mcp", args: [], env: [] },
      },
      localOnly: true,
    });

    // 3. Portable MCP with offHere + localOverride -> MUST export without offHere or localOverride
    await src.send({
      type: "library.add",
      commandId: "bk-mcp-ov",
      resource: {
        kind: "mcp",
        name: "portable-mcp",
        server: {
          transport: "stdio",
          command: "npx",
          args: ["-y", "demo-mcp"],
          env: [],
          localOverride: { command: "/opt/homebrew/bin/node", args: ["/tmp/local.js"] },
        },
      },
      offHere: true,
      targets: [{ workspaceId: null, executor: "claude" }],
    });

    // 4. Enabled Hook -> MUST restore with targets: []
    const addHook = await src.send({
      type: "library.add",
      commandId: "bk-hook",
      resource: {
        kind: "hook",
        name: "audit-hook",
        event: "before-tool",
        command: "echo hi",
        matcher: "shell",
        timeout: 15,
      },
    });
    const hookEntry = src.host.snapshot().library.find((e) => e.id === addHook.result!.entryId)!;
    await src.send({
      type: "library.target",
      commandId: "bk-hook-on",
      entryId: hookEntry.id,
      target: { workspaceId: null, executor: "claude" },
      enabled: true,
      revision: hookEntry.revision,
    });

    const exported = await src.host.dataPortability.exportBackup({ passphrase: "test-passphrase-123" });
    expect(exported.meta.formatVersion).toBe(3);

    const restored = await dst.host.dataPortability.restoreBackup({
      archiveBase64: exported.archiveBase64,
      passphrase: "test-passphrase-123",
    });
    expect(restored.restored.libraryEntriesRestored).toBe(3);

    const dstEntries = dst.host.snapshot().library;
    // localOnly omitted
    expect(dstEntries.some((e) => e.resource.name === "secret-local-mcp")).toBe(false);
    // portable skill + scripts/tool.sh restored
    const dstSkill = dstEntries.find((e) => e.resource.name === "portable-skill") as LibraryEntry & {
      resource: LibrarySkill;
    };
    expect(dstSkill).toBeTruthy();
    expect(dst.host.skillStore.readFile(dstSkill, "scripts/tool.sh").text).toContain("echo portable");
    // portable MCP stripped offHere & localOverride
    const dstMcp = dstEntries.find((e) => e.resource.name === "portable-mcp")!;
    expect(dstMcp.offHere).toBeFalsy();
    if (dstMcp.resource.kind === "mcp" && dstMcp.resource.server.transport === "stdio") {
      expect(dstMcp.resource.server.localOverride).toBeUndefined();
    }
    // Hook restored untargeted
    const dstHook = dstEntries.find((e) => e.resource.name === "audit-hook")!;
    expect(dstHook.targets).toEqual([]);

    const overwrite = {
      archiveBase64: exported.archiveBase64,
      passphrase: "test-passphrase-123",
      mergeMode: "overwrite_settings" as const,
    };
    expect((await dst.host.dataPortability.restoreBackup(overwrite)).restored.libraryEntriesRestored).toBeUndefined();
    if (dstHook.resource.kind !== "hook") throw new Error("Expected restored hook");
    const edited = {
      ...dstHook,
      resource: { ...dstHook.resource, command: "echo edited" },
      revision: dstHook.revision + 1,
    };
    dst.host.repo.write(() => dst.host.repo.saveLibraryEntry(edited));
    expect((await dst.host.dataPortability.restoreBackup(overwrite)).restored.libraryEntriesRestored).toBe(1);
    expect(dst.host.repo.libraryEntry(dstHook.id)).toMatchObject({
      resource: dstHook.resource,
      revision: edited.revision + 1,
    });
    expect((await dst.host.dataPortability.restoreBackup(overwrite)).restored.libraryEntriesRestored).toBeUndefined();
    expect(dst.host.repo.libraryEntry(dstHook.id)?.revision).toBe(edited.revision + 1);
  } finally {
    await src.cleanup();
    await dst.cleanup();
  }
});

it("Enforces Ramulus-Agent 403 security redlines across all new WYSIWYG Library HTTP endpoints", async () => {
  const { host, send, cleanup } = makeIsolatedHost("ramulus-wysiwyg-sec-");
  try {
    await host.executors.refresh();
    const app = createApp(host);
    // Create an agent session so we obtain a valid Ramulus-Agent token
    const wsId = host.snapshot().workspaces[0]!.id;
    const createAgent = await send({
      type: "agent.create",
      commandId: "sec-agent",
      workspaceId: wsId,
      executor: "claude",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Hello",
      mentions: [],
    });
    expect(createAgent.status).toBe("accepted");
    const agentId = createAgent.result!.agentId!;
    const token = host.agentAccess.issueSessionToken(agentId)!;
    expect(token).toBeTruthy();
    const agentHeaders = { Authorization: `Ramulus-Agent ${token}`, "Content-Type": "application/json" };

    // Every privileged WYSIWYG endpoint MUST reject Ramulus-Agent with 403
    const checks: Array<{ method: string; path: string; body?: string }> = [
      { method: "POST", path: Routes.libraryNativeImportBatch, body: JSON.stringify({ items: [] }) },
      { method: "POST", path: Routes.libraryNativeHandOver, body: JSON.stringify({ items: [] }) },
      { method: "POST", path: Routes.libraryNativeRemoveFound, body: JSON.stringify({ items: [] }) },
      { method: "POST", path: Routes.libraryNativeSyncTakeEdits, body: JSON.stringify({ problemId: "x" }) },
      { method: "GET", path: Routes.libraryMcpRouterConnect },
      { method: "POST", path: Routes.librarySkillsRemoveGone, body: "{}" },
      { method: "GET", path: Routes.libraryProjects },
      {
        method: "POST",
        path: Routes.libraryProjectImportOwn("fake-ws"),
        body: JSON.stringify({ items: [], scope: "workspace" }),
      },
      { method: "GET", path: Routes.libraryPlugins },
      { method: "POST", path: Routes.libraryPluginsInstall, body: JSON.stringify({ source: "foo/bar" }) },
      { method: "GET", path: Routes.librarySkillFiles("fake-id") },
      { method: "POST", path: Routes.librarySkillFileChange("fake-id"), body: "{}" },
      { method: "GET", path: `${Routes.librarySkillsMarketPreview}?repo=foo/bar&name=baz` },
    ];

    for (const check of checks) {
      const res = await app.request(check.path, {
        method: check.method,
        headers: agentHeaders,
        ...(check.body ? { body: check.body } : {}),
      });
      expect(res.status, `${check.method} ${check.path} should return 403 for Ramulus-Agent`).toBe(403);
    }

    // Local operator succeeds!
    const opRes = await app.request(Routes.libraryPlugins, {
      method: "GET",
      headers: { Authorization: `Bearer ${host.token}` },
    });
    expect(opRes.status).toBe(200);
  } finally {
    await cleanup();
  }
});

it("Aggregates multi-agent handOverNativeSkills without conflicts and preserves Hook untargeted invariant on multi-agent importNativeItem", async () => {
  const { home, host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-agg-");
  try {
    // Seed identical skill copies across ~/.agents/skills, ~/.claude/skills, ~/.codex/skills
    for (const dir of [
      join(home, ".agents", "skills", "shared-audit"),
      join(home, ".claude", "skills", "shared-audit"),
      join(home, ".codex", "skills", "shared-audit"),
    ]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "SKILL.md"),
        "---\nname: shared-audit\ndescription: Shared audit checklist\n---\n# Shared Audit\nCheck everything.\n",
      );
    }
    // Seed an identical MCP server in Claude & Codex settings plus a Claude hook
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          context7: { command: "npx", args: ["-y", "@upstash/context7-mcp"] },
        },
      }),
    );
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo guard" }] }],
        },
      }),
    );

    const inv = await host.nativeSync.scanNativeInventory();
    const skillCopies = inv.items.filter((i) => i.kind === "skill" && i.name === "shared-audit" && !i.managedByRamulus);
    expect(skillCopies.length).toBeGreaterThanOrEqual(2);

    const handed = await host.nativeSync.handOverNativeSkills(
      skillCopies.map((i) => ({ executor: i.executor, name: i.name })),
    );
    expect(handed.handedOver.length).toBe(1);

    const entry = host
      .snapshot()
      .library.find((e) => e.resource.kind === "skill" && e.resource.name === "shared-audit");
    expect(entry).toBeTruthy();
    const executors = new Set(entry!.targets.map((t) => t.executor));
    expect(executors.has("claude")).toBe(true);
    expect(executors.has("codex")).toBe(true);

    // No clash conflicts left behind after multi-agent hand-over
    const problems = host.nativeSync.status().problems;
    expect(problems.some((p) => p.name === "shared-audit")).toBe(false);

    // Multi-agent importNativeItem for MCP enables requested targetExecutors
    const mcpItem = inv.items.find((i) => i.kind === "mcp" && i.name === "context7");
    expect(mcpItem).toBeTruthy();
    const { entryId: mcpEntryId } = await host.nativeSync.importNativeItem(mcpItem!.executor, "mcp", mcpItem!.name, {
      targetExecutors: ["claude", "codex"],
    });
    const importedMcp = host.snapshot().library.find((e) => e.id === mcpEntryId);
    expect(importedMcp?.targets.map((t) => t.executor).sort()).toEqual(["claude", "codex"]);
    expect(host.nativeSync.status().problems.some((p) => p.name === "context7")).toBe(false);

    // Hook security invariant: even if targetExecutors are passed, imported Hooks stay untargeted
    const hookItem = inv.items.find((i) => i.kind === "hook");
    expect(hookItem).toBeTruthy();
    const { entryId: hookEntryId } = await host.nativeSync.importNativeItem(
      hookItem!.executor,
      "hook",
      hookItem!.name,
      {
        targetExecutors: ["claude", "codex"],
      },
    );
    const importedHook = host.snapshot().library.find((e) => e.id === hookEntryId);
    expect(importedHook?.targets).toEqual([]);
  } finally {
    await cleanup();
  }
});

it("Fetches skills.sh leaderboards/official and Official MCP Registry v0.1 with filtering, envSpecs, and JSON paste", async () => {
  const { host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-market-");
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://skills.sh/api/skills/trending/")) {
        return new Response(
          JSON.stringify({
            skills: [
              {
                source: "vercel-labs/agent-skills",
                skillId: "vercel-react-best-practices",
                name: "vercel-react-best-practices",
                installs: 256000,
                weeklyInstalls: 4200,
                isOfficial: true,
                change: 18,
              },
              {
                source: "community/custom-pack",
                skillId: "cool-helper",
                name: "cool-helper",
                installs: 1200,
                weeklyInstalls: 310,
                isOfficial: false,
                change: 5,
              },
            ],
            hasMore: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("https://skills.sh/api/skills/all-time/")) {
        return new Response(
          JSON.stringify({
            skills: [
              {
                source: "anthropics/skills",
                skillId: "frontend-design",
                name: "frontend-design",
                installs: 180000,
                weeklyInstalls: 2800,
                isOfficial: true,
                change: 4,
              },
              {
                source: "community/other",
                skillId: "unofficial-one",
                name: "unofficial-one",
                installs: 9000,
                isOfficial: false,
              },
            ],
            hasMore: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("https://registry.modelcontextprotocol.io/v0.1/servers")) {
        return new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "ai.smithery/noise-proxy",
                  title: "Smithery Proxy Noise",
                  description: "Should be filtered out by default",
                  version: "1.0.0",
                  remotes: [{ type: "streamable-http", url: "https://server.smithery.ai/noise/mcp" }],
                },
                _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
              },
              {
                server: {
                  name: "io.github.acme/acme-db",
                  title: "Acme DB",
                  description: "Old version should be skipped",
                  version: "0.9.0",
                  packages: [{ registryType: "npm", identifier: "@acme/db-mcp" }],
                },
                _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: false } },
              },
              {
                server: {
                  name: "io.github.acme/acme-db",
                  title: "Acme DB",
                  description: "Query Postgres databases safely",
                  version: "1.2.0",
                  packages: [
                    {
                      registryType: "npm",
                      identifier: "@acme/db-mcp",
                      environmentVariables: [
                        {
                          name: "DATABASE_URL",
                          description: "Postgres connection string",
                          isRequired: true,
                          isSecret: true,
                        },
                      ],
                    },
                  ],
                },
                _meta: { "io.modelcontextprotocol.registry/official": { status: "active", isLatest: true } },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const trending = await host.skillsSource.searchMarket("", undefined, { tab: "trending", page: 0 });
    expect(trending[0]).toMatchObject({
      source: "skills_sh",
      name: "vercel-react-best-practices",
      repo: "vercel-labs/agent-skills",
      official: true,
      installs: 256000,
    });

    const official = await host.skillsSource.searchMarket("", undefined, { tab: "official", page: 0 });
    expect(official.every((item) => item.official === true)).toBe(true);
    expect(official.some((item) => item.name === "frontend-design")).toBe(true);
    expect(official.some((item) => item.name === "unofficial-one")).toBe(false);

    const registry = await host.mcpMarket.search("", undefined, { view: "registry" });
    expect(registry.some((i) => i.name.includes("noise-proxy"))).toBe(false);
    const acme = registry.find((i) => i.name === "acme-db" || i.title === "Acme DB");
    expect(acme).toBeTruthy();
    expect(acme?.version).toBe("1.2.0");
    expect(acme?.requiredEnv).toEqual(["DATABASE_URL"]);
    expect(acme?.envSpecs?.[0]).toMatchObject({ name: "DATABASE_URL", secret: true, required: true });

    // Smart pasted JSON snippet parsing
    const pasted = await host.mcpMarket.search(
      JSON.stringify({ mcpServers: { linear: { url: "https://mcp.linear.app/mcp" } } }),
    );
    expect(pasted[0]).toMatchObject({
      source: "custom",
      name: "linear",
      server: { transport: "http", url: "https://mcp.linear.app/mcp" },
    });
  } finally {
    globalThis.fetch = origFetch;
    await cleanup();
  }
});

it("Resolves libraryEntryId via slugified names after importing native instructions so inventory never double-counts", async () => {
  const { host, home, cleanup } = makeIsolatedHost("ramulus-wysiwyg-instr-slug-");
  try {
    const claudeDir = join(home, ".claude");
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, "CLAUDE.md"), "# User rules\nAlways write clear tests.\n", "utf8");

    const before = await host.nativeSync.scanNativeInventory();
    const instrBefore = before.items.find((i) => i.kind === "instruction" && i.executor === "claude");
    expect(instrBefore).toBeTruthy();
    expect(instrBefore?.libraryEntryId).toBeNull();

    const { entryId } = await host.nativeSync.importNativeItem("claude", "instruction", instrBefore!.name);
    const after = await host.nativeSync.scanNativeInventory();
    const instrAfter = after.items.find((i) => i.kind === "instruction" && i.executor === "claude");
    expect(instrAfter?.libraryEntryId).toBe(entryId);
  } finally {
    await cleanup();
  }
});

it("Imports native items in one batch, preserves safe MCP env/headers without leaking literal secrets, expands shared-agents targets, and resolves native plugin importSource", async () => {
  const { root, home, host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-batch-");
  const app = createApp(host);
  const authHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
  try {
    // 1. Seed a symlinked skill ONLY in ~/.agents/skills (so it falls into import rather than hand-over)
    const externalSkill = join(root, "external-skill-src");
    mkdirSync(externalSkill, { recursive: true });
    writeFileSync(
      join(externalSkill, "SKILL.md"),
      "---\nname: linked-helper\ndescription: Symlinked shared skill\n---\n# Linked Helper\n",
      "utf8",
    );
    symlinkSync(externalSkill, join(home, ".agents", "skills", "linked-helper"));

    const envPlaceholder = (name: string) => `\${${name}}`;
    // 2. Seed Claude JSON MCPs (stdio with ${VAR} + raw secret; HTTP with Bearer ${VAR}, literal secret, safe header)
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          "db-stdio": {
            command: "npx",
            args: ["-y", "@acme/db-mcp"],
            env: {
              DATABASE_URL: envPlaceholder("DATABASE_URL"),
              RAW_SECRET: "super-secret-literal",
            },
            timeout: 45,
          },
          "docs-http": {
            type: "http",
            url: "https://docs.example.dev/mcp",
            headers: {
              Authorization: `Bearer ${envPlaceholder("DOCS_TOKEN")}`,
              "X-Api-Key": "raw-api-key-must-not-copy",
              "X-Env-Key": envPlaceholder("EXTRA_KEY"),
              "X-Tenant": "acme-team",
            },
          },
        },
      }),
      "utf8",
    );

    // 3. Seed two Claude Hooks
    writeFileSync(
      join(home, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo pre-check", timeout: 12 }] },
            { matcher: "Write", hooks: [{ type: "command", command: "echo write-check", timeout: 15 }] },
          ],
        },
        enabledPlugins: {
          "ghost-only@official": true,
        },
      }),
      "utf8",
    );

    // 4. Seed a real native Codex plugin dir
    const codexPlug = join(home, ".codex", "plugins", "audit-kit");
    mkdirSync(join(codexPlug, ".codex-plugin"), { recursive: true });
    mkdirSync(join(codexPlug, "skills", "audit-one"), { recursive: true });
    writeFileSync(
      join(codexPlug, ".codex-plugin", "plugin.json"),
      JSON.stringify({ name: "audit-kit", version: "0.2.0", description: "Native audit kit" }),
      "utf8",
    );
    writeFileSync(
      join(codexPlug, "skills", "audit-one", "SKILL.md"),
      "---\nname: audit-one\ndescription: Audit helper\n---\n# Audit One\n",
      "utf8",
    );

    const inv = await host.nativeSync.scanNativeInventory();
    const hooks = inv.items.filter((i) => i.kind === "hook");
    expect(hooks.length).toBe(2);

    // Native plugin importSource resolution
    const codexPlugInv = inv.plugins.find((p) => p.format === "codex" && p.name === "audit-kit");
    expect(codexPlugInv?.importSource).toBe(codexPlug);
    const ghostPlugInv = inv.plugins.find((p) => p.format === "claude" && p.name === "ghost-only@official");
    expect(ghostPlugInv?.importSource).toBeNull();

    // Batch import via HTTP
    const batchRes = await app.request(Routes.libraryNativeImportBatch, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        items: [
          { executor: "shared-agents", kind: "skill", name: "linked-helper" },
          { executor: "claude", kind: "mcp", name: "db-stdio", targetExecutors: ["claude"] },
          { executor: "claude", kind: "mcp", name: "docs-http", targetExecutors: ["claude"] },
          ...hooks.map((h) => ({
            executor: h.executor,
            kind: "hook" as const,
            name: h.name,
            targetExecutors: ["claude"],
          })),
          // Duplicate entry in same batch should be skipped cleanly without aborting
          { executor: "claude", kind: "mcp", name: "db-stdio", targetExecutors: ["claude"] },
        ],
      }),
    });
    expect(batchRes.status).toBe(200);
    const body = (await batchRes.json()) as {
      imported: Array<{ entryId: string; kind: string; name: string }>;
      skipped: Array<{ kind: string; name: string; reason: string }>;
    };
    expect(body.imported.length).toBe(5);
    expect(body.skipped.length).toBe(1);
    expect(body.skipped[0]?.name).toBe("db-stdio");

    const lib = host.snapshot().library;

    // Symlinked shared-agents skill automatically targeted codex (shared-skills reader)
    const linkedEntry = lib.find((e) => e.resource.kind === "skill" && e.resource.name === "linked-helper");
    expect(linkedEntry).toBeTruthy();
    expect(linkedEntry?.targets.some((t) => t.executor === "codex")).toBe(true);

    // MCP stdio preserved ${DATABASE_URL} and startupTimeoutSec, skipped literal RAW_SECRET
    const stdioEntry = lib.find((e) => e.resource.kind === "mcp" && e.resource.name === "db-stdio");
    expect(stdioEntry?.resource.kind).toBe("mcp");
    if (stdioEntry?.resource.kind === "mcp" && stdioEntry.resource.server.transport === "stdio") {
      expect(stdioEntry.resource.server.env).toEqual([{ name: "DATABASE_URL", variable: "DATABASE_URL" }]);
      expect(stdioEntry.resource.server.startupTimeoutSec).toBe(45);
    }

    // MCP http preserved Bearer ${DOCS_TOKEN}, ${EXTRA_KEY}, and safe X-Tenant; dropped raw X-Api-Key
    const httpEntry = lib.find((e) => e.resource.kind === "mcp" && e.resource.name === "docs-http");
    expect(httpEntry?.resource.kind).toBe("mcp");
    if (httpEntry?.resource.kind === "mcp" && httpEntry.resource.server.transport === "http") {
      expect(httpEntry.resource.server.bearerTokenEnv).toBe("DOCS_TOKEN");
      expect(httpEntry.resource.server.headers).toEqual([
        { name: "X-Env-Key", value: envPlaceholder("EXTRA_KEY") },
        { name: "X-Tenant", value: "acme-team" },
      ]);
    }

    // Hooks security invariant: BOTH batch-imported hooks have zero targets
    const importedHooks = lib.filter((e) => e.resource.kind === "hook");
    expect(importedHooks.length).toBe(2);
    expect(importedHooks.every((h) => h.targets.length === 0)).toBe(true);

    // Bring in native Codex plugin directly via importSource
    const plugRes = await app.request(Routes.libraryPluginsInstall, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ source: codexPlugInv!.importSource }),
    });
    expect(plugRes.status).toBe(200);
    const plugBody = (await plugRes.json()) as { installed: Array<{ name: string }> };
    expect(plugBody.installed[0]?.name).toBe("audit-kit");
  } finally {
    await cleanup();
  }
});

it("Imports project-own native assets via HTTP in workspace scope without mutating repo files and blocks path/symlink escapes", async () => {
  const { root, host, cleanup } = makeIsolatedHost("ramulus-wysiwyg-proj-import-");
  const app = createApp(host);
  const authHeaders = { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" };
  try {
    const ws = host.snapshot().workspaces[0]!;
    mkdirSync(ws.path, { recursive: true });
    const claudeMdPath = join(ws.path, "CLAUDE.md");
    const origClaudeMd = "# Repo Guidelines\nAlways keep PRs small.\n";
    writeFileSync(claudeMdPath, origClaudeMd, "utf8");
    mkdirSync(join(ws.path, ".agents", "skills", "repo-lint"), { recursive: true });
    writeFileSync(
      join(ws.path, ".agents", "skills", "repo-lint", "SKILL.md"),
      "---\nname: repo-lint\ndescription: Repo lint rules\n---\n# Repo Lint\n",
      "utf8",
    );
    const envRef = (name: string) => `\${${name}}`;
    writeFileSync(
      join(ws.path, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-api": {
            type: "http",
            url: "https://api.example.dev/mcp",
            headers: { Authorization: `Bearer ${envRef("REPO_API_KEY")}` },
          },
        },
      }),
      "utf8",
    );
    mkdirSync(join(ws.path, ".claude", "agents"), { recursive: true });
    writeFileSync(
      join(ws.path, ".claude", "agents", "qa-check.md"),
      "---\ndescription: Run repo QA checklist\nmodel: sonnet\n---\nCheck every endpoint.\n",
      "utf8",
    );

    // Outside file & escaping symlink
    const secretFile = join(root, "outside-secret.md");
    writeFileSync(secretFile, "TOP SECRET", "utf8");
    symlinkSync(secretFile, join(ws.path, "escape-link.md"));

    const res = await app.request(Routes.libraryProjectImportOwn(ws.id), {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scope: "workspace",
        items: [
          {
            kind: "instruction",
            executor: "claude",
            name: "CLAUDE.md",
            path: "CLAUDE.md",
            targetExecutors: ["claude"],
          },
          { kind: "skill", executor: "shared-agents", name: "repo-lint", path: ".agents/skills/repo-lint" },
          { kind: "mcp", executor: "claude", name: "repo-api", path: ".mcp.json", targetExecutors: ["claude"] },
          {
            kind: "profile",
            executor: "claude",
            name: "qa-check",
            path: ".claude/agents/qa-check.md",
            targetExecutors: ["claude"],
          },
          // Security boundary checks: traversal + symlink escape MUST be skipped/rejected
          { kind: "instruction", executor: "claude", name: "escape", path: "../outside-secret.md" },
          { kind: "instruction", executor: "claude", name: "sym-escape", path: "escape-link.md" },
        ],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      imported: Array<{ entryId: string; kind: string; name: string }>;
      skipped: Array<{ kind: string; name: string; reason: string }>;
    };
    expect(body.imported.length).toBe(4);
    expect(body.skipped.length).toBe(2);
    expect(body.skipped.every((s) => /escapes workspace root/i.test(s.reason))).toBe(true);

    // Tracked repo file was NOT mutated
    expect(readFileSync(claudeMdPath, "utf8")).toBe(origClaudeMd);

    // All imported entries are scoped to this workspace and preserve MCP bearerTokenEnv
    const lib = host.snapshot().library;
    const mcp = lib.find((e) => e.resource.kind === "mcp" && e.resource.name === "repo-api");
    expect(mcp?.targets).toEqual([{ workspaceId: ws.id, executor: "claude" }]);
    if (mcp?.resource.kind === "mcp" && mcp.resource.server.transport === "http") {
      expect(mcp.resource.server.bearerTokenEnv).toBe("REPO_API_KEY");
    }
    const prof = lib.find((e) => e.resource.kind === "profile" && e.resource.name === "qa-check");
    expect(prof?.resource.kind === "profile" && prof.resource.model).toBe("sonnet");
  } finally {
    await cleanup();
  }
});
