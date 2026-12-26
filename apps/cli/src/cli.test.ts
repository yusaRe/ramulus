import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CliIo,
  runAgentsLoginCommand,
  runAgentsLogoutCommand,
  runAgentsProfilesCommand,
  runAgentsSwitchAccountCommand,
} from "./agents-auth-vault.ts";
import { createCliRegistry, runCli } from "./cli.ts";
import { maybeRunAuthVaultOrSoftwareCommand } from "./commands/auth-vault-software.ts";
import { parseHistorySessionTarget } from "./commands/history.ts";
import { flagBool, flagStr, parseArgv } from "./framework/args.ts";
import { EXIT_AUTH, EXIT_NOT_FOUND, EXIT_OK, EXIT_USAGE } from "./framework/envelope.ts";
import { CommandRegistry } from "./framework/registry.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe("Ramulus CLI framework, 4-level help, Pinned Agent Mode & anti-corruption invariants", () => {
  it("anti-corruption: contains zero raw fetch() calls anywhere in apps/cli/src", () => {
    const srcRoot = fileURLToPath(new URL(".", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(full);
      }
    };
    walk(srcRoot);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      // Must route all HTTP through @ramulus/client, never raw global fetch()!
      expect(content, `raw fetch found in ${file}`).not.toMatch(/\bfetch\s*\(/);
    }
  });

  it("only grants Host maintenance to an existing device through a compatible local operator API", async () => {
    const grant = {
      id: "dev-1",
      name: "Studio",
      scope: "full",
      capabilities: ["read", "admin"],
      paths: [],
      devicePublicKey: "key",
      workspaceIds: [],
      expiresAt: Date.now() + 60000,
      revokedAt: null,
    };
    let supported = false;
    const writes: unknown[] = [];
    const mock = await startMockComputerHost((req, path, _query, body) => {
      if (path === "/api/host/devices") return { body: [supported ? { ...grant, hostMaintenance: false } : grant] };
      if (path === "/api/host/devices/dev-1" && req.method === "PUT") {
        writes.push(body);
        return { body: { ...grant, ...(body as object) } };
      }
      return { status: 404 };
    });
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const edit = (value: string, ...extra: string[]) =>
      runCli(["host", "device-permissions", grant.id, "--host-maintenance", value, ...extra, "--json"], env);
    expect((await edit("on")).exitCode).toBe(EXIT_USAGE);
    supported = true;
    expect((await edit("enable")).exitCode).toBe(EXIT_USAGE);
    expect((await edit("on", "--host", "remote")).exitCode).toBe(EXIT_USAGE);
    expect(writes).toHaveLength(0);
    for (const value of ["on", "off"]) expect((await edit(value)).exitCode).toBe(EXIT_OK);
    expect(writes).toEqual(
      [true, false].map((hostMaintenance) => ({ capabilities: grant.capabilities, hostMaintenance })),
    );
  });

  it("supports H0 Root, H1 Family, H2 Subcommand, H3 Topic Help, fuzzy typo suggestions, commands --json and schema", async () => {
    // H0 Root
    const root = await runCli(["--help"], {});
    expect(root.exitCode).toBe(EXIT_OK);
    expect(root.stdout).toContain("Projects, Workspaces & Git Worktrees");
    expect(root.stdout).toContain("Agents, Recursive Delegation & Graph");

    // H1 Family
    const fam = await runCli(["worktree", "--help"], {});
    expect(fam.exitCode).toBe(EXIT_OK);
    expect(fam.stdout).toContain("check-conflicts");

    // H2 Subcommand
    const sub = await runCli(["agent", "delegate", "--help"], {});
    expect(sub.exitCode).toBe(EXIT_OK);
    expect(sub.stdout).toContain("Required Agent Capabilities: agent.spawn");

    // H3 Topic (including topics whose ID also matches a command family: skills / spec)
    const topic = await runCli(["help", "orchestration"], {});
    expect(topic.exitCode).toBe(EXIT_OK);
    expect(topic.stdout).toContain("ContextBundle");

    const specTopic = await runCli(["help", "spec"], {});
    expect(specTopic.exitCode).toBe(EXIT_OK);
    expect(specTopic.stdout).toContain("Planning Boundary");
    expect(specTopic.stdout).toContain("ramulus spec --help");

    const skillsTopic = await runCli(["help", "skills"], {});
    expect(skillsTopic.exitCode).toBe(EXIT_OK);
    expect(skillsTopic.stdout).toContain("Self-Contained Packages");

    // Family help via `<family> --help` still renders subcommands cleanly
    const specFam = await runCli(["spec", "--help"], {});
    expect(specFam.exitCode).toBe(EXIT_OK);
    expect(specFam.stdout).toContain("Subcommands:");

    // Typo fuzzy suggestion
    const typo = await runCli(["worktre"], {});
    expect(typo.exitCode).toBe(EXIT_USAGE);
    expect(typo.stderr).toContain('Did you mean "worktree"');

    // Machine-readable catalog & schema
    const catalog = await runCli(["commands", "--json"], {});
    expect(catalog.exitCode).toBe(EXIT_OK);
    const parsedCat = JSON.parse(catalog.stdout) as { ok: boolean; data: { fullCommand: string }[] };
    expect(parsedCat.ok).toBe(true);
    expect(parsedCat.data.length).toBeGreaterThanOrEqual(55);
    expect(parsedCat.data.some((c) => c.fullCommand === "worktree check-conflicts")).toBe(true);
    expect(parsedCat.data.some((c) => c.fullCommand.startsWith("design "))).toBe(false);

    const schemaRes = await runCli(["schema", "assignment", "apply", "--json"], {});
    expect(schemaRes.exitCode).toBe(EXIT_OK);
    const parsedSchema = JSON.parse(schemaRes.stdout) as { ok: boolean; data: { inputSchema: unknown } };
    expect(parsedSchema.data.inputSchema).toBeTruthy();
  });

  it("enforces Pinned Agent Mode: forbids --host/--all-hosts/--hosts and operator commands with exit code 3", async () => {
    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: "http://127.0.0.1:4317",
      RAMULUS_AGENT_TOKEN: "a".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "w-1",
    };

    const offline = await runCli(["context", "--offline", "--json"], agentEnv);
    expect(offline.exitCode).toBe(EXIT_OK);
    const offJson = JSON.parse(offline.stdout) as { ok: boolean; data: { agentMode: boolean; agentId: string } };
    expect(offJson.data.agentMode).toBe(true);
    expect(offJson.data.agentId).toBe("a-1");

    const hostSwitch = await runCli(["--host", "tablet", "status", "--json"], agentEnv);
    expect(hostSwitch.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(hostSwitch.stdout).error.code).toBe("agent_mode_pinned");

    const allHosts = await runCli(["--all-hosts", "project", "list", "--json"], agentEnv);
    expect(allHosts.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(allHosts.stdout).error.code).toBe("agent_mode_pinned");

    const opOnly = await runCli(["host", "list", "--json"], agentEnv);
    expect(opOnly.exitCode).toBe(EXIT_AUTH);

    // Package read commands must also reject --host overrides in Pinned Agent Mode (never swallow EXIT_AUTH).
    for (const argv of [
      ["--host", "tablet", "skills", "list", "--json"],
      ["--host", "tablet", "skills", "get", "ramulus-core", "--json"],
      ["--host", "tablet", "profile", "list", "--json"],
      ["--host", "tablet", "suite", "list", "--json"],
    ]) {
      const res = await runCli(argv, agentEnv);
      expect(res.exitCode, argv.join(" ")).toBe(EXIT_AUTH);
      expect(JSON.parse(res.stdout).error.code).toBe("agent_mode_pinned");
    }
  });

  it("discovers Studio actions and operator boundaries offline without opening devices", async () => {
    const env = { RAMULUS_HOST_URL: "http://127.0.0.1:1", RAMULUS_LOCALE: "en" };
    const help = await runCli(["computer", "studio", "--help"], env);
    expect(help.exitCode).toBe(EXIT_OK);
    expect(help.stdout).toContain("local operator");
    expect(help.stdout).toContain("ramulus schema computer studio --json");
    const schema = await runCli(["schema", "computer", "studio", "--json"], env);
    expect(schema.exitCode).toBe(EXIT_OK);
    const data = JSON.parse(schema.stdout).data;
    expect(data.command).toEqual("computer studio");
    expect(data.summaryVersion).toBe(2);
    expect(data.flags).toContainEqual(expect.objectContaining({ name: "limit" }));
    expect(data.examples).toContainEqual(expect.stringContaining("--full --json"));
    expect(data.inputSchema.oneOf).toContainEqual(
      expect.objectContaining({
        properties: expect.objectContaining({ action: expect.objectContaining({ enum: ["save", "render"] }) }),
      }),
    );
  });

  it.each([
    ["skills", "ramulus-core"],
    ["profile", "writer"],
    ["suite", "bakeoff"],
  ])("rejects a stale %s package manifest before contacting a Host for import", async (family, name) => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-import-"));
    tempDirs.push(dir);
    const env = { HOME: dir, RAMULUS_HOME: dir, RAMULUS_HOST_URL: "http://127.0.0.1:1" };
    const out = join(dir, "export");
    expect((await runCli([family, "export", name, "--out", out, "--json"], env)).exitCode).toBe(EXIT_OK);
    writeFileSync(join(out, "manifest.json"), JSON.stringify({ digest: "invalid-private-input" }));
    for (const verb of ["validate", "import"]) {
      const result = await runCli([family, verb, out, "--json"], env);
      expect(result.exitCode).toBe(EXIT_USAGE);
      expect(result.stdout).toContain("manifest_digest_mismatch");
      expect(result.stdout).not.toContain("invalid-private-input");
    }
  });

  it("lists, exports, and validates built-in self-contained Skills, Profiles, and Suites", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "ramulus-cli-pkg-"));
    tempDirs.push(outDir);
    const offlineEnv: NodeJS.ProcessEnv = {
      HOME: outDir,
      RAMULUS_HOME: outDir,
      RAMULUS_HOST_URL: "http://127.0.0.1:1",
    };

    const skillsRes = await runCli(["skills", "list", "--json"], offlineEnv);
    expect(skillsRes.exitCode).toBe(EXIT_OK);
    const skillNames = (JSON.parse(skillsRes.stdout).data as { name: string }[]).map((s) => s.name);
    expect(skillNames).toEqual([
      "ramulus-browser",
      "ramulus-companion-delegate",
      "ramulus-companion-main",
      "ramulus-companion-worker",
      "ramulus-computer",
      "ramulus-computer-live",
      "ramulus-core",
      "ramulus-genui",
      "ramulus-help",
      "ramulus-history",
      "ramulus-library",
      "ramulus-orchestration",
      "ramulus-plans",
      "ramulus-settings",
      "ramulus-spec",
      "ramulus-video-studio",
      "ramulus-workspace-ops",
      "ramulus-worktree",
    ]);

    const profilesRes = await runCli(["profile", "list", "--json"], offlineEnv);
    expect(profilesRes.exitCode).toBe(EXIT_OK);
    const builtinProfileNames = (JSON.parse(profilesRes.stdout).data as { name: string; source: string }[])
      .filter((p) => p.source === "builtin")
      .map((p) => p.name);
    expect(builtinProfileNames).toEqual(["builder", "coordinator", "researcher", "reviewer", "writer"]);

    const suitesRes = await runCli(["suite", "list", "--json"], offlineEnv);
    expect(suitesRes.exitCode).toBe(EXIT_OK);
    const suites = JSON.parse(suitesRes.stdout).data as { name: string }[];
    expect(suites.map((s) => s.name)).toEqual([
      "bakeoff",
      "council",
      "cross-host",
      "goal-driven",
      "parallel-fanout",
      "pipeline",
      "spec-driven",
    ]);

    const exportDir = join(outDir, "pipeline-suite");
    const exp = await runCli(["suite", "export", "pipeline", "--out", exportDir, "--json"], offlineEnv);
    expect(exp.exitCode).toBe(EXIT_OK);

    const val = await runCli(["suite", "validate", exportDir, "--json"], offlineEnv);
    expect(val.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(val.stdout).data.ok).toBe(true);

    // Bundled export embeds referenced standalone Profiles into profiles/ and validates cleanly
    const bundledDir = join(outDir, "parallel-fanout-bundled");
    const bundledExp = await runCli(
      ["suite", "export", "parallel-fanout", "--bundle", "--out", bundledDir, "--json"],
      offlineEnv,
    );
    expect(bundledExp.exitCode).toBe(EXIT_OK);
    const bundledData = JSON.parse(bundledExp.stdout).data as { bundledProfiles: string[] };
    expect(bundledData.bundledProfiles).toEqual(expect.arrayContaining(["coordinator", "builder", "reviewer"]));
    const bundledVal = await runCli(["suite", "validate", bundledDir, "--json"], offlineEnv);
    expect(bundledVal.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(bundledVal.stdout).data.ok).toBe(true);

    const showRes = await runCli(["suite", "show", "parallel-fanout"], offlineEnv);
    expect(showRes.exitCode).toBe(EXIT_OK);
    expect(showRes.stdout).toContain("Requires profiles:");
    expect(showRes.stdout).toContain("coordinator");
    expect(showRes.stdout).toContain("builder");

    const reg = createCliRegistry();
    expect(reg.listFamilies().length).toBeGreaterThanOrEqual(20);
  });

  it("supports profile install & suite install via Host API and rejects them in Pinned Agent Mode", async () => {
    const requests: Array<{ path: string; body: unknown }> = [];
    const mock = await startMockComputerHost((_req, pathname, _search, body) => {
      requests.push({ path: pathname, body });
      if (pathname === "/api/library/packages/install") {
        const reqBody = (body ?? {}) as { source?: string; kinds?: string[]; replaceExisting?: boolean };
        return {
          body: {
            source: reqBody.source ?? "",
            installed: [
              {
                kind: reqBody.kinds?.[0] ?? "suite",
                name: reqBody.kinds?.[0] === "profile" ? "study-coach" : "study-loop",
                entryId: "lib-pkg-1",
                updated: Boolean(reqBody.replaceExisting),
              },
            ],
            skipped: [],
            missingProfiles: [],
            missingSkills: [],
          },
        };
      }
      return { status: 404, body: { error: "not_found" } };
    });

    const opEnv: NodeJS.ProcessEnv = {
      HOME: mock.home,
      RAMULUS_HOME: mock.home,
      RAMULUS_HOST_URL: mock.baseUrl,
    };
    const profRes = await runCli(["profile", "install", "acme/ramulus-packs", "--replace", "--json"], opEnv);
    expect(profRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(profRes.stdout).data.installed[0]).toMatchObject({
      kind: "profile",
      name: "study-coach",
      updated: true,
    });

    const suiteRes = await runCli(["suite", "install", "acme/ramulus-packs", "--json"], opEnv);
    expect(suiteRes.exitCode).toBe(EXIT_OK);
    expect(JSON.parse(suiteRes.stdout).data.installed[0]).toMatchObject({
      kind: "suite",
      name: "study-loop",
      updated: false,
    });

    expect(requests).toEqual([
      {
        path: "/api/library/packages/install",
        body: { source: "acme/ramulus-packs", kinds: ["profile"], replaceExisting: true },
      },
      {
        path: "/api/library/packages/install",
        body: { source: "acme/ramulus-packs", kinds: ["suite"], replaceExisting: false },
      },
    ]);

    // Pinned Agent Mode (RAMULUS_AGENT_TOKEN) must reject operator-only install commands with EXIT_AUTH (3)
    const agentEnv: NodeJS.ProcessEnv = {
      ...opEnv,
      RAMULUS_AGENT_TOKEN: "a".repeat(48),
      RAMULUS_HOST_ID: "host-test-1",
    };
    const deniedProf = await runCli(["profile", "install", "acme/ramulus-packs", "--json"], agentEnv);
    expect(deniedProf.exitCode).toBe(EXIT_AUTH);
    const deniedSuite = await runCli(["suite", "install", "acme/ramulus-packs", "--json"], agentEnv);
    expect(deniedSuite.exitCode).toBe(EXIT_AUTH);
  });
});

interface MockRouteResult {
  status?: number;
  body?: unknown;
  sse?: (res: ServerResponse) => void;
}

async function startMockComputerHost(
  handler: (
    req: IncomingMessage,
    pathname: string,
    search: URLSearchParams,
    body: unknown,
  ) => MockRouteResult | Promise<MockRouteResult>,
): Promise<{ baseUrl: string; home: string; close: () => Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), "ramulus-cli-comp-"));
  tempDirs.push(home);
  mkdirSync(join(home, "host"), { recursive: true });
  writeFileSync(join(home, "host", "token"), "op-test-token\n", "utf8");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody = rawBody ? JSON.parse(rawBody) : null;

    const result = await handler(req, url.pathname, url.searchParams, parsedBody);
    res.setHeader("x-ramulus-host-id", "host-test-1");
    res.setHeader("x-ramulus-data-epoch", "epoch-1");
    if (result.sse) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      result.sse(res);
      return;
    }
    const status = result.status ?? 200;
    if (status === 204) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(result.body ?? {}));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { baseUrl: `http://127.0.0.1:${port}`, home, close };
}

it("rejects ambiguous operator commands before dispatch and leaves structured output to the registry", async () => {
  const calls: string[] = [];
  const { baseUrl, home } = await startMockComputerHost((_req, path) => {
    calls.push(path);
    return { status: 404, body: {} };
  });
  const broken = join(home, "broken.json");
  writeFileSync(broken, '{"private-fixture": }');
  for (const args of [
    ["vault", "remove", "id", "extra"],
    ["vault", "verify"],
    ["vault", "add", "--provider", "demo", "--label", "demo"],
    ["executors", "update", "--when-idle"],
    ["agents", "upgrade", "codex", "--strategy", "native_default"],
    ["executors", "install", "codex", "--strategy", "unknown"],
    ["executors", "refresh", "codex", "claude"],
    ["executors", "custom-test", "cmd", "--args", '["private-fixture",]'],
    ["library", "project", "apply", "workspace", "--file", broken],
  ]) {
    const argv = [...args, "--json"];
    expect(await maybeRunAuthVaultOrSoftwareCommand(argv, parseArgv(argv))).toBe(false);
    const result = await runCli(argv, { RAMULUS_HOME: home, RAMULUS_HOST_URL: baseUrl });
    expect(result.exitCode, args.join(" ")).toBe(EXIT_USAGE);
    expect(result.stdout).not.toContain("private-fixture");
    expect(JSON.parse(result.stdout).ok).toBe(false);
  }
  expect(calls).toEqual([]);
});

it("reports failed custom ACP probes without returning the subprocess output", async () => {
  const { baseUrl, home } = await startMockComputerHost((_req, path) => {
    expect(path).toBe("/api/custom-agents/test");
    return {
      body: {
        ok: false,
        agentName: null,
        agentTitle: null,
        version: null,
        capabilities: null,
        resolvedBinary: null,
        protocolVersion: null,
        durationMs: 4,
        error: "private-fixture",
        stderrTail: "private-fixture",
      },
    };
  });
  const result = await runCli(["executors", "custom-test", "cmd", "--json"], {
    RAMULUS_HOME: home,
    RAMULUS_HOST_URL: baseUrl,
  });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({ code: "acp_handshake_failed", detail: { durationMs: 4 } });
  expect(result.stdout).not.toContain("private-fixture");
});

it("keeps a failed MCP pre-install out of the success envelope and hides installer output", async () => {
  const { baseUrl, home } = await startMockComputerHost((_req, path) => {
    expect(path).toBe("/api/library/mcp/local/preinstall");
    return { body: { ok: false, packageSpec: null, binPath: null, message: "private-fixture" } };
  });
  const result = await runCli(["library", "mcp", "preinstall", "local", "--json"], {
    RAMULUS_HOME: home,
    RAMULUS_HOST_URL: baseUrl,
  });
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: "mcp_preinstall_failed",
    detail: { entryId: "local" },
  });
  expect(result.stdout).not.toContain("private-fixture");
});

it("reports a failed runtime install even when the previous binary still works", async () => {
  const calls: string[] = [];
  const { baseUrl, home } = await startMockComputerHost((_req, path) => {
    calls.push(path);
    return {
      body: {
        ok: false,
        message: "private download location",
        runtime: {
          id: "rg",
          command: "rg",
          required: false,
          status: "ready",
          source: "system",
          path: "/private/bin/rg",
          version: "14",
          bundledAvailable: false,
          installable: true,
          sizeHintMb: 1,
        },
      },
    };
  });
  const env = { RAMULUS_HOME: home, RAMULUS_HOST_URL: baseUrl };
  const args = ["settings", "runtime", "install", "--input", '{"runtimeId":"rg","mirror":"cn"}', "--json"];
  expect((await runCli([...args, "--dry-run"], env)).exitCode).toBe(EXIT_OK);
  expect(calls).toEqual([]);
  const result = await runCli(args, env);
  expect(result.exitCode).toBe(1);
  expect(JSON.parse(result.stdout).error).toMatchObject({
    code: "runtime_install_failed",
    detail: { runtimeId: "rg", source: "system", status: "ready", mirror: "cn" },
  });
  expect(result.stdout).not.toContain("private");
  expect(calls).toEqual(["/api/system/runtime/install"]);
});

function makeSampleSession(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    id: "cs-1",
    targetId: "win-1",
    target: {
      id: "win-1",
      kind: "window",
      label: "Test App",
      detail: "Main",
      appName: "TestApp",
      pid: 1234,
      windowId: 5678,
      displayId: 1,
      bounds: { x: 0, y: 0, width: 1280, height: 800 },
      spaceId: 1,
      onCurrentSpace: true,
      backgroundCapable: true,
      geometryEpoch: 3,
    },
    workspaceId: "ws-1",
    agentId: "a-1",
    state: "observing",
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    transport: "local_ws",
    qualityPreset: "auto",
    recordingPath: null,
    handoff: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("ramulus computer CLI, Pinned Agent Mode & exit codes", () => {
  it("keeps Studio timelines available for editing while summarizing status and scoped lists", async () => {
    const project = {
      id: "vs-demo",
      workspaceId: "w-a",
      version: 2,
      title: "Demo",
      status: "ready",
      updatedAt: 1,
      takes: [],
      markers: [],
      speech: [],
      warnings: [],
      timeline: {
        fps: 30,
        aspect: "16:9",
        clips: [{ id: "clip", take: "take-1", startMs: 1000, endMs: 4000, rate: 2, caption: "PRIVATE" }],
      },
    };
    const capabilities = { recording: false, microphone: false, camera: false, systemAudio: false, region: false };
    const projects = [
      project,
      ...Array.from({ length: 9 }, (_, i) => ({ ...project, id: `vs-${i}` })),
      { ...project, id: "vs-review", status: "review" },
      { ...project, id: "vs-failed", status: "failed" },
    ];
    const requests: unknown[] = [];
    const mock = await startMockComputerHost((req, path, _search, body) => {
      requests.push([req.method, path, body]);
      const { action } = body as { action: string };
      return {
        body: {
          capabilities,
          projects: action === "get" ? [project] : projects,
          ...(action === "scan" ? { scan: { skipped: 2, failed: 1 } } : {}),
        },
      };
    });
    const env = {
      RAMULUS_HOME: mock.home,
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_WORKSPACE_ID: "w-a",
      RAMULUS_LOCALE: "en",
    };
    const args = (action: string, ...flags: string[]) => [
      "computer",
      "studio",
      "--input",
      JSON.stringify(action === "get" ? { action, id: project.id } : { action }),
      ...flags,
    ];
    const v2 = { ...env, RAMULUS_CLI_OUTPUT_VERSION: "2" };
    const status = await runCli(args("get", "--workspace", "current", "--json"), v2);
    expect(status.exitCode, status.stdout).toBe(EXIT_OK);
    expect(requests).toEqual([["POST", "/api/workspaces/w-a/studio", { action: "get", id: project.id }]]);
    expect(JSON.parse(status.stdout)).toMatchObject({
      viewVersion: 2,
      data: {
        capabilities,
        projects: [
          {
            workspaceId: "w-a",
            id: project.id,
            version: 2,
            durationMs: 1500,
            clipCount: 1,
            takeCount: 0,
          },
        ],
      },
    });
    expect(status.stdout).not.toMatch(/PRIVATE|timeline|speech|takes/);
    expect((await runCli(args("get"), env)).stdout).toContain("vs-demo  v2  ready  1500 ms");
    const original = await runCli(args("get", "--json"), env);
    expect(JSON.parse(original.stdout).data).toEqual({ capabilities, projects: [project] });
    for (const flags of [["--full"], ["--output-version", "1"]]) {
      expect((await runCli(args("get", "--json", ...flags), v2)).stdout).toBe(original.stdout);
    }
    const list = await runCli(args("list", "--json", "--limit", "1", "--output-version", "2"), env);
    expect(JSON.parse(list.stdout).data).toMatchObject({
      scope: "w-a",
      total: projects.length,
      truncated: true,
      omittedAttention: 1,
      items: [{ id: "vs-review" }],
    });
    expect(JSON.parse((await runCli(args("list", "--json"), v2)).stdout).data.items).toHaveLength(10);
    expect((await runCli(args("list", "--limit", "1", "-q"), env)).stdout).toBe("vs-review\n");
    expect(JSON.parse((await runCli(args("list", "--json"), env)).stdout).data).toEqual({ capabilities, projects });
    requests.length = 0;
    for (const argv of [
      args("list", "--limit", "0"),
      args("get", "--limit", "1"),
      args("scan", "--limit", "1"),
      args("scan", "--workspace", "current"),
      args("scan", "--workspace", "branch:main"),
      args("scan", "--workspace", "w-b", "--workspace", "w-a"),
      args("scan", "--host", "other", "--host", "local"),
      args("get", "--input", '{"action":"scan"}'),
      args("scan", "get"),
      args("list", "--limit", "0", "--limit", "1"),
    ]) {
      expect((await runCli(argv, env)).exitCode).toBe(EXIT_USAGE);
    }
    expect(requests).toEqual([]);
    const scan = await runCli(args("scan", "--json"), v2);
    expect(JSON.parse(scan.stdout).data).toMatchObject({
      scan: { skipped: 2, failed: 1 },
      projects: projects.map(({ id }) => ({ id })),
    });
    expect(requests).toEqual([["POST", "/api/workspaces/w-a/studio", { action: "scan" }]]);
  });

  it("only presents settled exports in Studio summaries while full reads retain prior output metadata", async () => {
    const outputs = { master: "demo/master.mp4", report: "demo/review.json" };
    const projects = ["processing", "failed", "cancelled", "review", "complete"].map((status) => ({
      id: `vs-${status}`,
      workspaceId: "w-a",
      version: 3,
      title: "Demo",
      status,
      updatedAt: 1,
      takes: [],
      markers: [],
      speech: [],
      warnings: [],
      timeline: { fps: 30, aspect: "16:9", clips: [] },
      outputs,
    }));
    const mock = await startMockComputerHost((_req, _path, _search, body) => ({
      body: {
        projects: projects.filter((project) => project.id === (body as { id: string }).id),
        capabilities: { recording: false, microphone: false, camera: false, systemAudio: false, region: false },
      },
    }));
    const env = { RAMULUS_HOME: mock.home, RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_WORKSPACE_ID: "w-a" };
    for (const { id, status } of projects) {
      const argv = ["computer", "studio", "--input", JSON.stringify({ action: "get", id })];
      const settled = status === "complete" || status === "review";
      const summary = await runCli([...argv, "--json", "--output-version", "2"], env);
      expect(JSON.parse(summary.stdout).data.projects[0].outputs).toEqual(settled ? outputs : undefined);
      expect((await runCli(argv, env)).stdout.includes(outputs.master)).toBe(settled);
      const full = await runCli([...argv, "--full", "--json"], env);
      expect(JSON.parse(full.stdout).data.projects[0].outputs).toEqual(outputs);
    }
  });

  it("executes computer subcommands via @ramulus/client with unified --json envelope and temp-file screenshots", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ramulus-cli-files-"));
    tempDirs.push(tmp);
    const stepsPath = join(tmp, "steps.json");
    const scriptPath = join(tmp, "flow.js");
    const mp4Path = join(tmp, "out.mp4");
    writeFileSync(stepsPath, JSON.stringify([{ kind: "click", nx: 0.25, ny: 0.25 }]), "utf8");
    writeFileSync(scriptPath, "return computer.inspect();", "utf8");

    const received: { path: string; method: string; body: unknown }[] = [];
    const sampleSession = makeSampleSession();
    const fakeJpegBase64 = Buffer.from("fake-jpeg-bytes").toString("base64");

    const mock = await startMockComputerHost((req, pathname, search, body) => {
      received.push({
        path: pathname + (search.toString() ? `?${search.toString()}` : ""),
        method: req.method ?? "GET",
        body,
      });

      if (pathname === "/api/snapshot") {
        return {
          body: {
            seq: 10,
            host: {
              id: "host-test-1",
              name: "TestHost",
              kind: "local",
              status: "online",
              version: "0.0.1",
              dataEpoch: "epoch-1",
            },
            executors: [],
            projects: [],
            workspaces: [],
            agents: [],
            library: [],
          },
        };
      }
      if (pathname === "/api/events") {
        return {
          sse: (res) => {
            const resumedSession = makeSampleSession({
              state: "agent_acting",
              handoff: {
                handoffId: "ho-1",
                agentId: "a-1",
                reason: "Login required",
                kind: "login",
                status: "resumed",
                requestedAt: Date.now() - 100,
                resolvedAt: Date.now(),
                resolutionNote: "Done",
              },
            });
            setTimeout(() => {
              if (!res.writableEnded) {
                res.write(
                  `id: 11\nevent: host\ndata: ${JSON.stringify({ seq: 11, type: "computer.session.upserted", session: resumedSession })}\n\n`,
                );
                res.end();
              }
            }, 25);
          },
        };
      }
      if (pathname === "/api/computer/status") {
        return {
          body: {
            ready: true,
            status: "ready",
            version: "2.0.0",
            message: null,
            connected: true,
            platform: "macos",
            arch: "arm64",
            encoders: ["videotoolbox"],
            capabilities: { pointerShape: true, backgroundInput: true },
            activeSessions: 1,
          },
        };
      }
      if (pathname === "/api/computer/targets") {
        return { body: [sampleSession.target] };
      }
      if (pathname === "/api/computer/sessions" && req.method === "GET") {
        return { body: [sampleSession] };
      }
      if (pathname === "/api/computer/sessions/cs-1/inspect") {
        return {
          body: {
            sessionId: "cs-1",
            targetId: "win-1",
            geometryEpoch: 3,
            revision: 7,
            appName: "TestApp",
            elements: [{ token: "tok-1", role: "AXTextField", title: "Name", value: "" }],
            screenshotBase64: fakeJpegBase64,
            screenshotMime: "image/jpeg",
            width: 1280,
            height: 800,
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-1/act") {
        return { body: { status: "confirmed", effect: "set-value", geometryEpoch: 3 } };
      }
      if (pathname === "/api/computer/sessions/cs-1/lease" && req.method === "POST") {
        return {
          status: 201,
          body: {
            id: "cl-1",
            sessionId: "cs-1",
            holderId: "local-operator",
            holderKind: "human",
            expiresAt: 3_000_000_000_000,
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-1/lease/cl-1" && req.method === "DELETE") {
        return { status: 204 };
      }
      if (pathname === "/api/computer/sessions/cs-1/input") {
        return (body as { leaseId?: string }).leaseId === "cl-1"
          ? { body: { status: "confirmed" } }
          : { status: 409, body: { error: { code: "lease_inactive", message: "Input lease is missing or expired" } } };
      }
      if (pathname === "/api/computer/sessions/cs-1/batch") {
        return { body: { sessionId: "cs-1", completedSteps: 1, totalSteps: 1, geometryEpoch: 3, diff: { added: 1 } } };
      }
      if (pathname === "/api/computer/sessions/cs-1/script") {
        return { body: { sessionId: "cs-1", ok: true, result: { clicked: true }, logs: ["ok"], error: null } };
      }
      if (pathname === "/api/computer/sessions/cs-1/wait") {
        return { body: { matched: true, geometryEpoch: 3, elapsedMs: 42 } };
      }
      if (pathname === "/api/computer/sessions/cs-1/handoff") {
        return {
          body: {
            handoffId: "ho-1",
            agentId: "a-1",
            reason: "Login required",
            kind: "login",
            status: "waiting",
            requestedAt: Date.now(),
            resolvedAt: null,
            resolutionNote: null,
          },
        };
      }
      if (pathname === "/api/computer/sessions/cs-1/record") {
        const b = body as { action: "start" | "startConfigured" | "stop"; outputPath?: string };
        return {
          body: {
            sessionId: "cs-1",
            recording: b.action !== "stop",
            path: b.outputPath ?? mp4Path,
            durationMs: b.action === "stop" ? 500 : undefined,
            sizeBytes: b.action === "stop" ? 2048 : undefined,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const env: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_HOME: mock.home,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
      TMPDIR: tmp,
    };

    // 1. status
    const st = await runCli(["computer", "status", "--json"], env);
    expect(st.exitCode, st.stderr).toBe(EXIT_OK);
    const stJson = JSON.parse(st.stdout) as {
      ok: boolean;
      schemaVersion: number;
      command: string;
      hostId: string;
      data: { status: string };
    };
    expect(stJson).toMatchObject({ ok: true, schemaVersion: 1, command: "computer status", hostId: "host-test-1" });
    expect(stJson.data.status).toBe("ready");

    // 2. targets
    const tg = await runCli(["computer", "targets", "--app", "TestApp", "--display", "1", "--json"], env);
    expect(tg.exitCode, tg.stderr).toBe(EXIT_OK);
    expect(received.some((r) => r.path === "/api/computer/targets?app=TestApp&displayId=1")).toBe(true);

    const beforeRemovedCommands = received.length;
    for (const args of [
      ["computer", "display", "create"],
      ["computer", "display", "list"],
      ["computer", "display", "resize", "2"],
      ["computer", "display", "remove", "2"],
      ["computer", "cursor", "rescue"],
      ["computer", "session", "open", "virtual:new"],
      ["computer", "session", "open", "virtual_display"],
      ["computer", "session", "open", "win-1", "--create-virtual-display"],
      ["computer", "session", "open", "win-1", "--isolation", "virtual_display"],
      ["browser", "open", "--backend", "virtual_display_cdp"],
      ["browser", "escalate", "browser-1"],
    ]) {
      const retired = await runCli([...args, "--json"], env);
      expect(retired.exitCode, args.join(" ")).toBe(EXIT_USAGE);
    }
    expect(received).toHaveLength(beforeRemovedCommands);

    // 4. inspect (must write screenshot to temp file and NEVER dump Base64 into stdout)
    const ins = await runCli(
      [
        "computer",
        "inspect",
        "win-1",
        "--since",
        "0",
        "--query",
        "Name",
        "--screenshot",
        "jpeg",
        "--max-elements",
        "50",
        "--json",
      ],
      env,
    );
    expect(ins.exitCode, ins.stderr).toBe(EXIT_OK);
    expect(ins.stdout).not.toContain(fakeJpegBase64);
    expect(ins.stdout).not.toContain("screenshotBase64");
    const insData = JSON.parse(ins.stdout).data as { screenshotPath: string; revision: number };
    expect(insData.revision).toBe(7);
    expect(insData.screenshotPath).toMatch(/\.jpg$/);
    expect(readFileSync(insData.screenshotPath, "utf8")).toBe("fake-jpeg-bytes");

    // 5. act
    const act = await runCli(
      ["computer", "act", "win-1", "--token", "tok-1", "--op", "set-value", "--value", "hello", "--json"],
      env,
    );
    expect(act.exitCode, act.stderr).toBe(EXIT_OK);
    expect(JSON.parse(act.stdout).data.status).toBe("confirmed");

    // 6. control take | click | type | key | hotkey | scroll | drag | control release
    const operatorEnv = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const withoutLease = await runCli(["computer", "type", "win-1", "--text", "hello", "--json"], operatorEnv);
    expect(withoutLease.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(withoutLease.stdout).error).toMatchObject({ code: "lease_required" });
    expect(received.some((r) => r.path.endsWith("/input") || r.path.endsWith("/lease"))).toBe(false);

    const take = await runCli(["computer", "control", "take", "win-1", "--json"], operatorEnv);
    expect(take.exitCode, take.stderr).toBe(EXIT_OK);
    expect(JSON.parse(take.stdout).data).toMatchObject({ id: "cl-1", sessionId: "cs-1" });
    const lease = ["--lease-id", "cl-1"];

    const stale = await runCli(
      ["computer", "type", "cs-1", "--text", "hello", "--lease-id", "expired", "--json"],
      operatorEnv,
    );
    expect(JSON.parse(stale.stdout).error).toMatchObject({
      code: "lease_inactive",
      hint: expect.stringContaining("computer control take"),
    });
    expect(
      (
        await runCli(
          [
            "computer",
            "click",
            "win-1",
            "--nx",
            "0.5",
            "--ny",
            "0.5",
            "--epoch",
            "3",
            "--button",
            "left",
            "--click-count",
            "2",
            ...lease,
            "--json",
          ],
          operatorEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (await runCli(["computer", "type", "cs-1", "--text", "你好世界", ...lease, "--json"], operatorEnv)).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          ["computer", "key", "cs-1", "--key", "Enter", "--modifiers", "meta,shift", ...lease, "--json"],
          operatorEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (await runCli(["computer", "hotkey", "cs-1", "--keys", "meta+shift+p", ...lease, "--json"], operatorEnv))
        .exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          [
            "computer",
            "scroll",
            "win-1",
            "--nx",
            "0.5",
            "--ny",
            "0.5",
            "--dx",
            "0",
            "--dy",
            "-120",
            "--epoch",
            "3",
            ...lease,
            "--json",
          ],
          operatorEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    expect(
      (
        await runCli(
          [
            "computer",
            "drag",
            "win-1",
            "--nx",
            "0.1",
            "--ny",
            "0.1",
            "--to-nx",
            "0.8",
            "--to-ny",
            "0.8",
            "--epoch",
            "3",
            ...lease,
            "--json",
          ],
          operatorEnv,
        )
      ).exitCode,
    ).toBe(EXIT_OK);
    const release = await runCli(["computer", "control", "release", "cs-1", ...lease, "--json"], operatorEnv);
    expect(release.exitCode, release.stderr).toBe(EXIT_OK);
    expect(received).toContainEqual({ path: "/api/computer/sessions/cs-1/lease/cl-1", method: "DELETE", body: null });

    // 7. batch
    const bat = await runCli(["computer", "batch", "win-1", "--input", stepsPath, "--json"], env);
    expect(bat.exitCode, bat.stderr).toBe(EXIT_OK);
    expect(JSON.parse(bat.stdout).data.completedSteps).toBe(1);

    // 8. script
    const scr = await runCli(["computer", "script", "win-1", "--file", scriptPath, "--json"], env);
    expect(scr.exitCode, scr.stderr).toBe(EXIT_OK);
    expect(JSON.parse(scr.stdout).data.ok).toBe(true);

    // 9. wait
    const wt = await runCli(
      ["computer", "wait", "win-1", "--until", "text", "--text", "Saved", "--timeout", "5s", "--json"],
      env,
    );
    expect(wt.exitCode, wt.stderr).toBe(EXIT_OK);
    expect(JSON.parse(wt.stdout).data.matched).toBe(true);

    // 10. handoff --wait (unblocks on SSE computer.session.upserted resumed)
    const ho = await runCli(
      [
        "computer",
        "handoff",
        "win-1",
        "--reason",
        "Login required",
        "--kind",
        "login",
        "--wait",
        "--timeout",
        "5s",
        "--json",
      ],
      env,
    );
    expect(ho.exitCode, ho.stderr).toBe(EXIT_OK);
    expect(JSON.parse(ho.stdout).data.resumed).toBe(true);

    // 11. record start|stop
    const rStart = await runCli(["computer", "record", "start", "win-1", "--output", mp4Path, "--json"], env);
    expect(rStart.exitCode, rStart.stderr).toBe(EXIT_OK);
    expect(JSON.parse(rStart.stdout).data.recording).toBe(true);

    const rStop = await runCli(["computer", "record", "stop", "win-1", "--json"], env);
    expect(rStop.exitCode, rStop.stderr).toBe(EXIT_OK);
    expect(JSON.parse(rStop.stdout).data.recording).toBe(false);
    expect(JSON.parse(rStop.stdout).data.path).toBe(mp4Path);
    expect(received.filter((r) => r.path.endsWith("/record")).map((r) => r.body)).toEqual([
      { action: "start", outputPath: mp4Path },
      { action: "stop" },
    ]);
    const high = await runCli(
      ["computer", "record", "start", "cs-1", "--fps", "120", "--codec", "hevc", "--quality", "high", "--json"],
      env,
    );
    expect(high.exitCode, high.stderr).toBe(EXIT_OK);
    expect(received.filter((r) => r.path.endsWith("/record")).at(-1)?.body).toEqual({
      action: "startConfigured",
      fps: 120,
      codec: "hevc",
      quality: "high",
    });
    const calls = received.length;
    for (const flags of [
      ["--fps", "90"],
      ["--fps", "6e1"],
      ["--fps"],
      ["--quality", "sharp"],
      ["--codec", "av1"],
      ["--output"],
    ]) {
      const bad = await runCli(["computer", "record", "start", "cs-1", ...flags, "--json"], env);
      expect(bad.exitCode, flags.join(" ")).toBe(EXIT_USAGE);
    }
    expect(received).toHaveLength(calls);
  });

  it("uses the explicit recording source even if another session has the same name", async () => {
    const targetId = "display:42";
    const target = {
      ...makeSampleSession().target,
      kind: "display",
      id: targetId,
      displayId: 42,
      windowId: null,
      pid: null,
    };
    const calls: string[] = [];
    const mock = await startMockComputerHost((_req, pathname, _search, body) => {
      if (pathname === "/api/computer/sessions") {
        return {
          body: [
            makeSampleSession({ name: targetId }),
            makeSampleSession({ id: "cs-2", targetId, target }),
            makeSampleSession({ id: "cs-3", targetId, target, recordingPath: "clip" }),
          ],
        };
      }
      const action = (body as { action: string }).action;
      calls.push(pathname);
      return { body: { sessionId: action === "stop" ? "cs-3" : "cs-2", recording: action !== "stop", path: "clip" } };
    });
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_AGENT_ID: "a-1", RAMULUS_AGENT_TOKEN: "t".repeat(48) };
    for (const action of ["stop", "start"]) {
      const result = await runCli(["computer", "record", action, targetId, "--json"], env);
      expect(result.exitCode, result.stderr).toBe(EXIT_OK);
    }
    expect(calls).toEqual(["/api/computer/sessions/cs-3/record", "/api/computer/sessions/cs-2/record"]);
  });

  it("advertises high cadence, quality, codec and the matching stop command", async () => {
    const help = await runCli(["computer", "record", "start", "--help"], {});
    expect(help.exitCode).toBe(EXIT_OK);
    for (const term of ["--fps", "120", "--quality", "high", "--codec", "hevc", "record stop"]) {
      expect(help.stdout).toContain(term);
    }
    for (const action of ["start", "stop"]) {
      const schema = await runCli(["schema", "computer", "record", action, "--json"], {});
      const input = JSON.parse(schema.stdout).data.inputSchema;
      expect(input.required).toEqual(["target"]);
      if (action === "start") {
        expect(input.properties.quality.enum).toEqual(["standard", "high"]);
        expect(input.properties.codec.enum).toEqual(["h264", "hevc"]);
        expect(input.properties.fps.anyOf.map((choice: { const: number }) => choice.const)).toEqual([30, 60, 120]);
      } else {
        expect(Object.keys(input.properties)).toEqual(["target"]);
      }
    }
  });

  it("enforces Pinned Agent Mode (exit 3), sensitive/auth blocks (exit 3), not-found (exit 4), unknown outcome (exit 5), timeout (exit 6), and usage (exit 2)", async () => {
    const sampleSession = makeSampleSession();
    const mock = await startMockComputerHost((_req, pathname) => {
      if (pathname === "/api/computer/sessions") return { body: [sampleSession] };
      if (pathname === "/api/computer/sessions/cs-1/act") {
        return {
          status: 403,
          body: { error: { code: "password_field_blocked", message: "Password field blocked by computerScope" } },
        };
      }
      if (pathname === "/api/computer/sessions/cs-1/input") {
        return {
          status: 409,
          body: { error: { code: "input_unknown", message: "Input outcome unknown; lease revoked" } },
        };
      }
      if (pathname === "/api/computer/sessions/cs-1/wait") {
        return { body: { matched: false, geometryEpoch: 3, elapsedMs: 150 } };
      }
      if (pathname === "/api/computer/targets") {
        return { status: 404, body: { error: { code: "target_not_found", message: "No such target" } } };
      }
      return { status: 404, body: { error: { code: "not_found", message: "Not found" } } };
    });

    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_AGENT_TOKEN: "t".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
    };

    // Pinned Agent Mode rejects --host / --hosts / --all-hosts with exit 3
    const pinnedHost = await runCli(["computer", "status", "--host", "remote-mac", "--json"], agentEnv);
    expect(pinnedHost.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(pinnedHost.stdout)).toMatchObject({
      ok: false,
      schemaVersion: 1,
      error: { code: "agent_mode_pinned" },
    });

    const pinnedAll = await runCli(["computer", "targets", "--all-hosts", "--json"], agentEnv);
    expect(pinnedAll.exitCode).toBe(EXIT_AUTH);

    const pinnedMulti = await runCli(["computer", "targets", "--hosts", "local,tablet", "--json"], agentEnv);
    expect(pinnedMulti.exitCode).toBe(EXIT_AUTH);

    // Sensitive block / 403 -> exit 3
    const sensitive = await runCli(
      ["computer", "act", "win-1", "--token", "tok-pwd", "--op", "set-value", "--value", "secret", "--json"],
      agentEnv,
    );
    expect(sensitive.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(sensitive.stdout).error.code).toBe("password_field_blocked");

    // 404 -> exit 4
    const notFound = await runCli(["computer", "targets", "--json"], agentEnv);
    expect(notFound.exitCode).toBe(EXIT_NOT_FOUND);

    // input_unknown -> exit 6 (canonical EXIT_UNKNOWN)
    const unknown = await runCli(
      ["computer", "click", "win-1", "--nx", "0.5", "--ny", "0.5", "--epoch", "3", "--json"],
      agentEnv,
    );
    expect(unknown.exitCode).toBe(6);
    expect(JSON.parse(unknown.stdout).error.code).toBe("input_unknown");

    // wait timeout -> exit 5 (canonical EXIT_CONFLICT)
    const timeout = await runCli(
      ["computer", "wait", "win-1", "--until", "change", "--timeout", "200ms", "--json"],
      agentEnv,
    );
    expect(timeout.exitCode).toBe(5);
    expect(JSON.parse(timeout.stdout).error.code).toBe("wait_timeout");

    // invalid usage (coord out of range) -> exit 2
    const badCoord = await runCli(["computer", "click", "win-1", "--nx", "1.5", "--ny", "0.5", "--json"], agentEnv);
    expect(badCoord.exitCode).toBe(EXIT_USAGE);
  });

  it("handles family help, nested prefix help, schema whitespace queries, unknown subcommands, and terminal --enter", async () => {
    // 1. `project --help` must render full family subcommands instead of executing default list
    const projHelp = await runCli(["project", "--help"], {});
    expect(projHelp.exitCode).toBe(EXIT_OK);
    expect(projHelp.stdout).toContain("ramulus project");
    expect(projHelp.stdout).toContain("create");
    expect(projHelp.stdout).toContain("rename");

    // 2. `project typo` must reject unknown subcommand rather than falling through to list
    const projTypo = await runCli(["project", "group", "--json"], {});
    expect(projTypo.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(projTypo.stdout).error.code).toBe("unknown_subcommand");

    // 3. Nested prefix help (`host peer --help`) lists peer subcommands
    const peerHelp = await runCli(["host", "peer", "--help"], {});
    expect(peerHelp.exitCode).toBe(EXIT_OK);
    expect(peerHelp.stdout).toContain("peer list");
    expect(peerHelp.stdout).toContain("peer add");

    // 4. `schema "agent delegate" --json` splits single-arg query and derives JSON Schema from declarative flags
    const schemaDeleg = await runCli(["schema", "agent delegate", "--json"], {});
    expect(schemaDeleg.exitCode).toBe(EXIT_OK);
    const parsedSchema = JSON.parse(schemaDeleg.stdout) as {
      ok: boolean;
      data: { flags: { name: string }[]; inputSchema: { properties: Record<string, unknown> } };
    };
    expect(parsedSchema.ok).toBe(true);
    expect(parsedSchema.data.flags.some((f) => f.name === "permission-mode")).toBe(true);
    expect(parsedSchema.data.inputSchema.properties["permission-mode"]).toBeTruthy();

    // 5. `terminal send --enter` appends carriage return and envelope captures Host identity headers
    const sentInputs: string[] = [];
    const mock = await startMockComputerHost((_req, pathname, _search, body) => {
      if (pathname === "/api/terminals/t-1/input") {
        sentInputs.push((body as { data: string }).data);
        return { status: 204 };
      }
      return { status: 404, body: { error: "not_found" } };
    });
    const opEnv = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const sendRes = await runCli(["terminal", "send", "t-1", "--text", "echo ok", "--enter", "--json"], opEnv);
    expect(sendRes.exitCode).toBe(EXIT_OK);
    expect(sentInputs).toEqual(["echo ok\r"]);
    const sendEnv = JSON.parse(sendRes.stdout) as { ok: boolean; hostId: string | null; dataEpoch: string | null };
    expect(sendEnv.hostId).toBe("host-test-1");
    expect(sendEnv.dataEpoch).toBe("epoch-1");
  });

  it("supports agent copy-context (markdown text + --json) and extended agent fork flags", async () => {
    const requests: { method: string; path: string; body: unknown }[] = [];
    const sampleBundle = {
      sourceAgentId: "a-1",
      sourceTitle: "Investigate bug",
      sourceExecutor: "codex",
      sourceModel: "gpt-5",
      sourceWorkspaceId: "ws-1",
      sourceWorkspaceName: "Repo",
      sourceBranch: "main",
      upToTurnId: "t-3",
      upToTurnIndex: 3,
      turnCount: 3,
      preset: "compact",
      estimatedTokens: 280,
      truncated: false,
      omittedChars: 0,
      modifiedFiles: ["src/parser.ts"],
      referencedFiles: [],
      previewLines: ["Parser fixed"],
      markdown: "# Carried Context\n\nParser fixed",
      createdAt: 1234,
    };

    const mock = await startMockComputerHost((req, pathname, search, body) => {
      requests.push({
        method: req.method ?? "GET",
        path: pathname + (search.toString() ? `?${search.toString()}` : ""),
        body,
      });
      if (pathname === "/api/agents/a-1/context-bundle") {
        return { body: sampleBundle };
      }
      if (pathname === "/api/commands") {
        const b = body as { commandId: string };
        return {
          body: {
            commandId: b.commandId,
            status: "accepted",
            result: { agentId: "a-2", forkOf: "a-1", forkMode: "context_carry" },
            error: null,
            at: 2000,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const opEnv = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };

    // H2 help confirms required capability context.read
    const helpRes = await runCli(["agent", "copy-context", "--help"], {});
    expect(helpRes.exitCode).toBe(EXIT_OK);
    expect(helpRes.stdout).toContain("Required Agent Capabilities: context.read");

    // 1. Default text output prints bundle.markdown directly (pipe-friendly)
    const copyText = await runCli(
      [
        "agent",
        "copy-context",
        "a-1",
        "--up-to-turn",
        "t-3",
        "--preset",
        "compact",
        "--executor",
        "claude",
        "--model",
        "claude-sonnet-4-5",
      ],
      opEnv,
    );
    expect(copyText.exitCode, copyText.stderr).toBe(EXIT_OK);
    expect(copyText.stdout).toBe("# Carried Context\n\nParser fixed\n");
    expect(requests[0]?.path).toBe(
      "/api/agents/a-1/context-bundle?upToTurnId=t-3&preset=compact&targetExecutor=claude&targetModel=claude-sonnet-4-5",
    );

    // 2. --json returns the full CarriedContextBundle inside the standard envelope
    const copyJson = await runCli(["agent", "copy-context", "--agent", "a-1", "--json"], opEnv);
    expect(copyJson.exitCode, copyJson.stderr).toBe(EXIT_OK);
    expect(JSON.parse(copyJson.stdout).data).toEqual(sampleBundle);
    expect(requests[1]?.path).toBe("/api/agents/a-1/context-bundle");

    // 3. Invalid --preset fails with exit 2
    const badPreset = await runCli(["agent", "copy-context", "a-1", "--preset", "huge", "--json"], opEnv);
    expect(badPreset.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badPreset.stdout).error.code).toBe("invalid_preset");

    // 4. Upgraded agent fork forwards all extended flags
    const forkAll = await runCli(
      [
        "agent",
        "fork",
        "a-1",
        "--title",
        "Branch B",
        "--turn",
        "t-3",
        "--mode",
        "context_carry",
        "--preset",
        "full",
        "--executor",
        "claude",
        "--model",
        "claude-sonnet-4-5",
        "--json",
      ],
      opEnv,
    );
    expect(forkAll.exitCode, forkAll.stderr).toBe(EXIT_OK);
    expect(requests[2]?.body).toMatchObject({
      type: "agent.fork",
      agentId: "a-1",
      title: "Branch B",
      fromTurnId: "t-3",
      mode: "context_carry",
      contextPreset: "full",
      targetExecutor: "claude",
      targetModel: "claude-sonnet-4-5",
    });

    // 5. Minimal agent fork omits undefined optional fields
    const forkMin = await runCli(["agent", "fork", "a-1", "--json"], opEnv);
    expect(forkMin.exitCode, forkMin.stderr).toBe(EXIT_OK);
    const minBody = requests[3]?.body as Record<string, unknown>;
    expect(minBody.type).toBe("agent.fork");
    expect(minBody.agentId).toBe("a-1");
    expect("fromTurnId" in minBody).toBe(false);
    expect("mode" in minBody).toBe(false);
    expect("contextPreset" in minBody).toBe(false);
    expect("targetExecutor" in minBody).toBe(false);
    expect("targetModel" in minBody).toBe(false);

    // 6. Invalid --mode fails with exit 2
    const badMode = await runCli(["agent", "fork", "a-1", "--mode", "bogus", "--json"], opEnv);
    expect(badMode.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badMode.stdout).error.code).toBe("invalid_mode");

    // 7. agent switch sends agent.switchExecutor with target executor, preset & no-context, and supports --revert
    const swExec = await runCli(
      [
        "agent",
        "switch",
        "a-1",
        "--executor",
        "codex",
        "--model",
        "gpt-5.4",
        "--effort",
        "high",
        "--permission",
        "auto",
        "--preset",
        "compact",
        "--no-context",
        "--json",
      ],
      opEnv,
    );
    expect(swExec.exitCode, swExec.stderr).toBe(EXIT_OK);
    expect(requests[4]?.body).toMatchObject({
      type: "agent.switchExecutor",
      agentId: "a-1",
      executor: "codex",
      model: "gpt-5.4",
      effort: "high",
      permissionMode: "auto",
      contextPreset: "compact",
      skipContext: true,
    });

    const swRevert = await runCli(["agent", "switch", "a-1", "--revert", "--json"], opEnv);
    expect(swRevert.exitCode, swRevert.stderr).toBe(EXIT_OK);
    expect(requests[5]?.body).toMatchObject({
      type: "agent.switchExecutor",
      agentId: "a-1",
      revert: true,
    });
  });

  it("parses host relay --enrollment-key value and exposes host relay help", async () => {
    const relayHelp = await runCli(["host", "relay", "--help"], {});
    expect(relayHelp.exitCode).toBe(EXIT_OK);
    expect(relayHelp.stdout).toContain("--enrollment-key");
    expect(relayHelp.stdout).toContain("--provision");

    const requests: { url: string; method: string; body: unknown }[] = [];
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? JSON.parse(raw) : null;
        requests.push({ url: req.url ?? "", method: req.method ?? "", body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            config: {
              lanEnabled: false,
              lanOrigin: null,
              tailscaleOrigin: null,
              relayMode: "self_hosted",
              relayUrl: "wss://relay.example.com",
              relayConfigured: true,
              pushEnabled: false,
              pushGatewayUrl: null,
            },
            envLocked: { lanOrigin: false, tailscaleOrigin: false, relay: false },
            lan: {
              listenHost: "127.0.0.1",
              port: 4317,
              lanIps: [],
              suggestedHttpUrls: [],
            },
            tailscale: {
              installed: false,
              running: false,
              dnsName: null,
              suggestedOrigin: null,
              httpsServeActive: false,
            },
            relay: {
              state: "connected",
              connected: true,
              error: null,
              hostId: "host-1",
              hostPublicKey: "pk-1",
              webAppUrl: "https://relay.example.com/invite",
            },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const home = mkdtempSync(join(tmpdir(), "ramulus-cli-relay-"));
    tempDirs.push(home);
    mkdirSync(join(home, "host"), { recursive: true });
    writeFileSync(join(home, "host", "token"), "op-secret-token");

    const res = await runCli(
      ["host", "relay", "--provision", "--url", "wss://relay.example.com", "--enrollment-key", "team-key-99", "--json"],
      { RAMULUS_HOME: home, RAMULUS_HOST_URL: `http://127.0.0.1:${port}` },
    );
    expect(res.exitCode, res.stderr).toBe(EXIT_OK);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("/api/host/remote-access/relay/provision");
    expect(requests[0]?.body).toEqual({
      relayMode: "self_hosted",
      relayUrl: "wss://relay.example.com",
      enrollmentKey: "team-key-99",
    });
  });

  it("renders agent context guidance scenario, L0 tokens, ramulus-env system router, and converged --grant-preset help", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    let systemRouter = true;
    const mock = await startMockComputerHost((_req, pathname) => {
      if (pathname === "/api/agents/a-ctx/context") {
        return {
          body: {
            hostId: "host-1",
            hostName: "Local",
            projectId: "p-1",
            projectName: "Ramulus",
            workspaceId: "ws-1",
            workspaceName: "main",
            workspacePath: "/tmp/repo",
            branch: "main",
            repoKey: null,
            agentId: "a-ctx",
            title: "Standard session",
            executor: "codex",
            model: "gpt-5",
            effort: "medium",
            permissionMode: "auto",
            state: "idle",
            attention: null,
            access: {
              readOnly: false,
              depth: 0,
              allowedPeerHostIds: [],
            },
            adoption: {
              adoptedAt: 1000,
              cliVersion: "0.1.0",
              guidanceScenario: "default",
              systemRouter,
              suite: null,
              profile: null,
              skills: [
                { name: "ramulus-core", source: "builtin", version: "1.0.0", digest, referenceCount: 1 },
                { name: "release-checklist", source: "library", version: "2.0.0", digest, referenceCount: 0 },
              ],
              instructionBytes: 340,
              l0Tokens: 96,
              mcpNames: [],
              hookNames: [],
            },
            assignment: null,
            latestReport: null,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const opEnv = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const withRouter = await runCli(["agent", "context", "a-ctx"], opEnv);
    expect(withRouter.exitCode, withRouter.stderr).toBe(EXIT_OK);
    expect(withRouter.stdout).toContain("Guidance: default · L0: ~96 tokens · Router: ramulus-env");
    expect(withRouter.stdout).toContain("Skills:   ramulus-core, release-checklist");
    expect(withRouter.stdout).toContain("Access:  mode=auto depth=0\n");

    systemRouter = false;
    const withoutRouter = await runCli(["agent", "context", "a-ctx"], opEnv);
    expect(withoutRouter.exitCode, withoutRouter.stderr).toBe(EXIT_OK);
    expect(withoutRouter.stdout).toContain("Guidance: default · L0: ~96 tokens\n");
    expect(withoutRouter.stdout).not.toContain("Router: ramulus-env");

    const createHelp = await runCli(["agent", "create", "--help"], {});
    expect(createHelp.exitCode).toBe(EXIT_OK);
    expect(createHelp.stdout).toContain("--permission-mode");
    expect(createHelp.stdout).toContain("read-only | ask | auto | full");
    expect(createHelp.stdout).not.toContain("--grant-preset");
  });

  it("supports suite preview, profile/suite metadata preservation on import, and library routing get/set/recommend", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ramulus-cli-routing-"));
    tempDirs.push(tmp);

    // Create portable profile & suite directories with full M1/M2 metadata to verify CLI import preservation.
    const profileDir = join(tmp, "custom-scout");
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(
      join(profileDir, "PROFILE.md"),
      [
        "---",
        "name: custom-scout",
        "version: 1.0.0",
        "description: Custom scout profile",
        "grantPreset: readonly",
        "archetype: scout",
        "executor: gemini",
        "preferHeterogeneousFrom: [builder]",
        "requiredHostTags: [fast-io]",
        "category: quality",
        "whenToUse: Inspect codebases quickly",
        "starters:",
        "  - label: Scan module",
        "    prompt: Map the module boundaries",
        "---",
        "",
        "Scout instructions.",
        "",
      ].join("\n"),
      "utf8",
    );

    const suiteDir = join(tmp, "custom-suite");
    mkdirSync(join(suiteDir, "profiles", "lead"), { recursive: true });
    writeFileSync(
      join(suiteDir, "SUITE.md"),
      [
        "---",
        "name: custom-suite",
        "version: 1.0.0",
        "description: Custom suite for testing",
        "category: quality",
        "whenToUse: When running structured reviews",
        "starters:",
        "  - label: Start review",
        "    prompt: Review the pending changes",
        "---",
        "",
        "Suite overview.",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(suiteDir, "orchestration.yaml"),
      [
        "schemaVersion: 1",
        "mode: council",
        "entryProfile: lead",
        "worktreePolicy: none",
        "delegationRules: []",
        "acceptanceGates: []",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(suiteDir, "profiles", "lead", "PROFILE.md"),
      [
        "---",
        "name: lead",
        "version: 1.0.0",
        "description: Lead planner",
        "grantPreset: coordinator",
        "archetype: planner",
        "executor: claude",
        "preferHeterogeneousFrom: [custom-scout]",
        "requiredHostTags: [peer:ready]",
        "---",
        "",
        "Lead instructions.",
        "",
      ].join("\n"),
      "utf8",
    );

    const requests: { method: string; path: string; body: unknown }[] = [];
    let currentSettings: Record<string, unknown> = {
      activeInstructionSetId: "default",
      instructionSets: [{ id: "default", name: "Default" }],
      mcpRouter: { enabled: false, onDemandOver: 10, allTools: false, codeMode: true, note: "" },
      skillRouter: { enabled: false, generateSlashStubs: true },
      nativeSync: {
        enabled: false,
        skillDelivery: "link",
        sharedAgentsSkillsDir: false,
        includeBuiltinSkills: false,
        executors: {},
      },
      capabilityRouting: {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {
          builder: { executor: "codex", model: "o3", effort: "high", fallback: "inherit" },
        },
        suiteOverrides: {},
      },
    };

    const samplePreview = {
      suite: "coding",
      category: "delivery",
      mode: "worktree-fanout",
      entryProfile: "coordinator",
      workspaceId: "ws-1",
      parentExecutor: "claude",
      readyExecutorCount: 2,
      roles: [
        {
          role: "coordinator",
          description: "Plans work",
          access: "workspace",
          archetype: "planner",
          isEntry: true,
          resolvedExecutor: "claude",
          resolvedModel: null,
          resolvedEffort: null,
          routingSource: "capability-slot",
          routingReason: "Capability slot (planner)",
          heterogeneousWith: null,
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
        {
          role: "reviewer",
          description: "Reviews changes",
          access: "read-only",
          archetype: "critic",
          isEntry: false,
          resolvedExecutor: "gemini",
          resolvedModel: "gemini-2.5-pro",
          resolvedEffort: "medium",
          routingSource: "heterogeneous-review",
          routingReason: "Heterogeneous review avoiding worker (codex)",
          heterogeneousWith: "worker",
          degradedReason: null,
          ready: true,
          requiredHostTags: [],
        },
      ],
    };

    const mock = await startMockComputerHost((req, pathname, search, body) => {
      requests.push({
        method: req.method ?? "GET",
        path: pathname + (search.toString() ? `?${search.toString()}` : ""),
        body,
      });
      if (pathname === "/api/snapshot") {
        return {
          body: {
            seq: 1,
            host: {
              id: "host-test-1",
              name: "TestHost",
              kind: "local",
              status: "online",
              version: "0.0.1",
              dataEpoch: "epoch-1",
            },
            executors: [],
            projects: [],
            workspaces: [],
            agents: [],
            library: [],
            librarySettings: currentSettings,
          },
        };
      }
      if (pathname === "/api/suites/coding/preview") {
        return { body: samplePreview };
      }
      if (pathname === "/api/library/routing/recommend") {
        const b = (body ?? {}) as { overwriteExisting?: boolean };
        return {
          body: {
            readyExecutors: ["claude", "codex"],
            recommended: {
              enabled: true,
              preferHeterogeneousReview: true,
              slots: {
                planner: { executor: "claude", model: null, effort: null, fallback: "inherit" },
                builder: b.overwriteExisting
                  ? { executor: "codex", model: null, effort: null, fallback: "inherit" }
                  : { executor: "codex", model: "o3", effort: "high", fallback: "inherit" },
                critic: { executor: "claude", model: null, effort: null, fallback: "inherit" },
              },
              suiteOverrides: {},
            },
            rationale: {
              planner: "Selected claude for planning",
              builder: "Selected codex for implementation",
              critic: "Selected claude for heterogeneous review",
            },
          },
        };
      }
      if (pathname === "/api/commands") {
        const b = body as { type: string; commandId: string; settings?: Record<string, unknown> };
        if (b.type === "library.settings.update" && b.settings) {
          currentSettings = b.settings;
        }
        return {
          body: {
            commandId: b.commandId,
            status: "accepted",
            result: { entryId: "lib-1" },
            error: null,
            at: 3000,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const opEnv = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };
    const agentEnv: NodeJS.ProcessEnv = {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_AGENT_TOKEN: "a".repeat(48),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
    };

    // 1. suite preview (--json & human-readable)
    const previewJson = await runCli(
      ["suite", "preview", "coding", "--workspace", "ws-1", "--parent-executor", "claude", "--json"],
      opEnv,
    );
    expect(previewJson.exitCode, previewJson.stderr).toBe(EXIT_OK);
    expect(JSON.parse(previewJson.stdout).data).toEqual(samplePreview);
    expect(requests.at(-1)?.path).toBe("/api/suites/coding/preview?workspaceId=ws-1&parentExecutor=claude");

    const previewText = await runCli(["suite", "preview", "coding"], opEnv);
    expect(previewText.exitCode, previewText.stderr).toBe(EXIT_OK);
    expect(previewText.stdout).toContain("Suite coding [delivery/worktree-fanout]");
    expect(previewText.stdout).toContain("coordinator");
    expect(previewText.stdout).toContain("[planner");
    expect(previewText.stdout).toContain("heteroWith=worker");
    expect(previewText.stdout).toContain("model=gemini-2.5-pro");

    // 2. profile import & suite import preserve archetype, executor, preferHeterogeneousFrom, requiredHostTags, category, whenToUse, starters
    const profImport = await runCli(["profile", "import", profileDir, "--json"], opEnv);
    expect(profImport.exitCode, profImport.stderr).toBe(EXIT_OK);
    const profCmd = requests.at(-1)?.body as { type: string; resource: Record<string, unknown> };
    expect(profCmd.type).toBe("library.add");
    expect(profCmd.resource).toMatchObject({
      kind: "profile",
      name: "custom-scout",
      archetype: "scout",
      executor: "gemini",
      preferHeterogeneousFrom: ["builder"],
      requiredHostTags: ["fast-io"],
      category: "quality",
      whenToUse: "Inspect codebases quickly",
      starters: [{ label: "Scan module", prompt: "Map the module boundaries" }],
    });

    const suiteImport = await runCli(["suite", "import", suiteDir, "--json"], opEnv);
    expect(suiteImport.exitCode, suiteImport.stderr).toBe(EXIT_OK);
    const suiteCmd = requests.at(-1)?.body as {
      type: string;
      resource: { profiles: Record<string, unknown>[]; [k: string]: unknown };
    };
    expect(suiteCmd.type).toBe("library.add");
    expect(suiteCmd.resource).toMatchObject({
      kind: "suite",
      name: "custom-suite",
      category: "quality",
      whenToUse: "When running structured reviews",
      starters: [{ label: "Start review", prompt: "Review the pending changes" }],
    });
    expect(suiteCmd.resource.profiles[0]).toMatchObject({
      name: "lead",
      archetype: "planner",
      executor: "claude",
      preferHeterogeneousFrom: ["custom-scout"],
      requiredHostTags: ["peer:ready"],
    });

    // 3. library routing get --json
    const getRes = await runCli(["library", "routing", "get", "--json"], opEnv);
    expect(getRes.exitCode, getRes.stderr).toBe(EXIT_OK);
    expect(JSON.parse(getRes.stdout).data).toMatchObject({
      enabled: true,
      preferHeterogeneousReview: true,
      slots: { builder: { executor: "codex", model: "o3", effort: "high", fallback: "inherit" } },
    });

    // 4. library routing set: omitting --model/--effort defaults them to null (User-Preference-First!)
    const setSlot = await runCli(
      [
        "library",
        "routing",
        "set",
        "--slot",
        "builder",
        "--executor",
        "claude",
        "--fallback",
        "any-ready",
        "--command-id",
        "cmd-set-slot-1",
        "--json",
      ],
      opEnv,
    );
    expect(setSlot.exitCode, setSlot.stderr).toBe(EXIT_OK);
    const setSlotJson = JSON.parse(setSlot.stdout) as {
      ok: boolean;
      receipt: { commandId: string };
      data: { slots: Record<string, unknown> };
    };
    expect(setSlotJson.receipt.commandId).toBe("cmd-set-slot-1");
    expect(setSlotJson.data.slots.builder).toEqual({
      executor: "claude",
      model: null,
      effort: null,
      fallback: "any-ready",
    });

    // 5. library routing set: "none" clears executor/model/effort to null
    const clearSlot = await runCli(
      [
        "library",
        "routing",
        "set",
        "--slot",
        "builder",
        "--executor",
        "none",
        "--model",
        "none",
        "--effort",
        "none",
        "--json",
      ],
      opEnv,
    );
    expect(clearSlot.exitCode, clearSlot.stderr).toBe(EXIT_OK);
    expect(JSON.parse(clearSlot.stdout).data.slots.builder).toEqual({
      executor: null,
      model: null,
      effort: null,
      fallback: "any-ready",
    });

    // 6. library routing set: --suite + --role override & global flags
    const setOverride = await runCli(
      [
        "library",
        "routing",
        "set",
        "--suite",
        "coding",
        "--role",
        "reviewer",
        "--executor",
        "gemini",
        "--model",
        "gemini-2.5-pro",
        "--enabled",
        "true",
        "--heterogeneous",
        "false",
        "--json",
      ],
      opEnv,
    );
    expect(setOverride.exitCode, setOverride.stderr).toBe(EXIT_OK);
    const ovData = JSON.parse(setOverride.stdout).data;
    expect(ovData.enabled).toBe(true);
    expect(ovData.preferHeterogeneousReview).toBe(false);
    expect(ovData.suiteOverrides.coding.reviewer).toEqual({
      executor: "gemini",
      model: "gemini-2.5-pro",
      effort: null,
      fallback: "inherit",
    });

    // 7. Pinned Agent Mode rejects library routing set & recommend with exit code 3
    const agentSet = await runCli(
      ["library", "routing", "set", "--slot", "planner", "--executor", "claude", "--json"],
      agentEnv,
    );
    expect(agentSet.exitCode).toBe(EXIT_AUTH);
    expect(JSON.parse(agentSet.stdout).error.code).toBe("operator_required");

    const agentRec = await runCli(["library", "routing", "recommend", "--json"], agentEnv);
    expect(agentRec.exitCode).toBe(EXIT_AUTH);

    // 8. library routing recommend without --apply (read-only)
    const cmdCountBeforeRec = requests.filter((r) => r.path === "/api/commands").length;
    const recOnly = await runCli(["library", "routing", "recommend", "--json"], opEnv);
    expect(recOnly.exitCode, recOnly.stderr).toBe(EXIT_OK);
    const recOnlyJson = JSON.parse(recOnly.stdout) as {
      receipt?: unknown;
      data: { readyExecutors: string[]; recommended: { slots: Record<string, unknown> } };
    };
    expect(recOnlyJson.receipt).toBeUndefined();
    expect(recOnlyJson.data.readyExecutors).toEqual(["claude", "codex"]);
    expect(requests.filter((r) => r.path === "/api/commands").length).toBe(cmdCountBeforeRec);

    // 9. library routing recommend --apply --overwrite
    const recApply = await runCli(
      ["library", "routing", "recommend", "--apply", "--overwrite", "--command-id", "cmd-rec-apply-1", "--json"],
      opEnv,
    );
    expect(recApply.exitCode, recApply.stderr).toBe(EXIT_OK);
    const recApplyJson = JSON.parse(recApply.stdout) as {
      receipt: { commandId: string };
      data: { applied: boolean; recommended: { slots: Record<string, { executor: string | null }> } };
    };
    expect(recApplyJson.receipt.commandId).toBe("cmd-rec-apply-1");
    expect(recApplyJson.data.applied).toBe(true);
    expect(recApplyJson.data.recommended.slots.planner?.executor).toBe("claude");
    expect(requests.filter((r) => r.path === "/api/commands").length).toBe(cmdCountBeforeRec + 1);
  });

  it("enforces Phase 1 CLI ergonomics: unknown flags return EXIT_USAGE, --quiet picks resource IDs, worktree ops works, and agent delegate parses --ref", async () => {
    const receivedCmds: Record<string, unknown>[] = [];
    const mock = await startMockComputerHost((_req, pathname, _search, body) => {
      if (pathname === "/api/snapshot") {
        return {
          body: {
            seq: 1,
            host: { id: "host-1", name: "H1", kind: "local", status: "online", version: "0.0.1", dataEpoch: "e1" },
            executors: [],
            projects: [],
            workspaces: [
              {
                id: "w-wt1",
                projectId: "p1",
                hostId: "host-1",
                name: "wt1",
                path: "/repo-wt1",
                primary: false,
                worktree: true,
                role: null,
                branch: "feat/x",
                unavailable: null,
                archived: false,
                createdAt: 1,
              },
            ],
            agents: [],
            library: [],
            worktreeOps: [
              {
                id: "wtop-9",
                commandId: "c-9",
                kind: "create",
                repoKey: "rk1",
                gitCommonDir: "/repo/.git",
                sourceWorkspaceId: "w-main",
                targetPath: "/repo-wt1",
                branch: "feat/x",
                status: "unknown",
                workspaceId: "w-wt1",
                projectId: "p1",
                error: "Needs reconcile",
                createdAt: 1,
                updatedAt: 2,
              },
            ],
          },
        };
      }
      if (pathname === "/api/host/fs/scan") {
        const b = body as { path?: string };
        return {
          body: {
            rootPath: b.path ?? "/tmp/umbrella",
            rootKind: "folder",
            rootBranch: null,
            rootGithub: null,
            rootAlreadyRegistered: false,
            truncated: false,
            scannedAt: 1000,
            entries: [
              {
                path: `${b.path ?? "/tmp/umbrella"}/a`,
                relativePath: "a",
                name: "a",
                kind: "git-primary",
                branch: "main",
                github: null,
                repoKey: "rk-a",
                alreadyRegistered: false,
                registeredWorkspaceId: null,
                registeredProjectId: null,
              },
            ],
          },
        };
      }
      if (pathname === "/api/commands") {
        const b = body as Record<string, unknown>;
        receivedCmds.push(b);
        if (b.type === "workspace.addBatch") {
          return {
            body: {
              commandId: b.commandId,
              status: "accepted",
              result: { projectId: "p-umb", createdWorkspaceIds: "w-a,w-b", skippedAlreadyRegistered: "" },
              error: null,
              at: 10,
            },
          };
        }
        const result =
          b.type === "worktree.create"
            ? { operationId: "wtop-10", workspaceId: "w-wt2", path: "/repo-wt2" }
            : { agentId: "a-new", assignmentId: "asgn-9" };
        return {
          body: {
            commandId: b.commandId,
            status: "accepted",
            result,
            error: null,
            at: 10,
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };

    // 1. Unknown flag on worktree create -> EXIT_USAGE (2)
    const badFlag = await runCli(["worktree", "create", "feat/x", "--bogus-flag", "1", "--json"], env);
    expect(badFlag.exitCode).toBe(EXIT_USAGE);
    expect(JSON.parse(badFlag.stdout).error.code).toBe("unknown_flag");

    // 2. worktree ops --pending --json returns pending/unknown operations
    const ops = await runCli(["worktree", "ops", "--pending", "--json"], env);
    expect(ops.exitCode, ops.stderr).toBe(EXIT_OK);
    expect(JSON.parse(ops.stdout).data).toHaveLength(1);
    expect(JSON.parse(ops.stdout).data[0].id).toBe("wtop-9");

    // 3. worktree create --quiet returns workspaceId (not operationId!)
    const quietWt = await runCli(["worktree", "create", "feat/q", "--workspace", "w-wt1", "--quiet"], env);
    expect(quietWt.exitCode, quietWt.stderr).toBe(EXIT_OK);
    expect(quietWt.stdout.trim()).toBe("w-wt2");

    // 4. agent delegate parses repeatable --ref into structured ContextBundle.refs and --quiet returns agentId
    const del = await runCli(
      [
        "agent",
        "delegate",
        "--from",
        "a-root",
        "--workspace",
        "w-wt1",
        "--title",
        "Check refs",
        "--objective",
        "Verify refs",
        "--ref",
        "file:src/index.ts",
        "--ref",
        "report:asgn-1:rep-1",
        "--quiet",
      ],
      env,
    );
    expect(del.exitCode, del.stderr).toBe(EXIT_OK);
    expect(del.stdout.trim()).toBe("a-new");
    const delCmd = receivedCmds.find((c) => c.type === "agent.delegate") as {
      context?: { refs?: Array<Record<string, unknown>> };
    };
    expect(delCmd.context?.refs).toEqual([
      { kind: "file", path: "src/index.ts", workspaceId: "w-wt1" },
      { kind: "report", assignmentId: "asgn-1", reportId: "rep-1" },
    ]);
  });

  it("supports Phase 2 git CLI commands (branches, push, pr status/create --quiet) and worktree remove --children", async () => {
    const receivedCmds: Record<string, unknown>[] = [];
    const mock = await startMockComputerHost((_req, pathname, search, body) => {
      if (pathname === "/api/workspaces/w-wt1/git/branches") {
        return {
          body: {
            current: "feat/x",
            defaultBranch: "main",
            defaultWorktreeDir: "/tmp/wt/rk1",
            local: [
              {
                name: "feat/x",
                current: true,
                isRemote: false,
                upstream: "origin/feat/x",
                ahead: 1,
                behind: 0,
                worktreePath: "/repo-wt1",
              },
            ],
            remote: [],
          },
        };
      }
      if (pathname === "/api/workspaces/w-wt1/git/pr-status") {
        return {
          body: {
            ghStatus: "ready",
            ghMessage: null,
            repoSlug: "org/repo",
            branch: "feat/x",
            defaultBaseBranch: "main",
            upstream: "origin/feat/x",
            upstreamAhead: 0,
            upstreamBehind: 0,
            pr: {
              number: 77,
              title: "Feat X",
              state: "OPEN",
              isDraft: false,
              url: "https://github.com/org/repo/pull/77",
              headRefName: "feat/x",
              baseRefName: "main",
            },
            compareUrl: "https://github.com/org/repo/compare/main...feat%2Fx?expand=1",
            fetchedAt: search.get("refresh") === "1" ? 200 : 100,
          },
        };
      }
      if (pathname === "/api/host/fs/scan") {
        const b = body as { path?: string };
        return {
          body: {
            rootPath: b.path ?? "/tmp/umbrella",
            rootKind: "folder",
            rootBranch: null,
            rootGithub: null,
            rootAlreadyRegistered: false,
            truncated: false,
            scannedAt: 1000,
            entries: [
              {
                path: `${b.path ?? "/tmp/umbrella"}/a`,
                relativePath: "a",
                name: "a",
                kind: "git-primary",
                branch: "main",
                github: null,
                repoKey: "rk-a",
                alreadyRegistered: false,
                registeredWorkspaceId: null,
                registeredProjectId: null,
              },
            ],
          },
        };
      }
      if (pathname === "/api/commands") {
        const b = body as Record<string, unknown>;
        receivedCmds.push(b);
        if (b.type === "workspace.addBatch") {
          return {
            body: {
              commandId: b.commandId,
              status: "accepted",
              result: { projectId: "p-umb", createdWorkspaceIds: "w-a,w-b", skippedAlreadyRegistered: "" },
              error: null,
              at: 10,
            },
          };
        }
        if (b.type === "git.pr.create") {
          return {
            body: {
              commandId: b.commandId,
              status: "accepted",
              result: { operationId: "wtop-pr", prUrl: "https://github.com/org/repo/pull/78", prNumber: "78" },
              error: null,
              at: 10,
            },
          };
        }
        return {
          body: {
            commandId: b.commandId,
            status: "accepted",
            result: { operationId: "wtop-rm", workspaceId: "w-wt1", branch: "feat/x", remote: "origin" },
            error: null,
            at: 10,
          },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };

    const br = await runCli(["git", "branches", "w-wt1", "--json"], env);
    expect(br.exitCode, br.stderr).toBe(EXIT_OK);
    expect(JSON.parse(br.stdout).data.current).toBe("feat/x");

    const prStat = await runCli(["git", "pr", "status", "w-wt1", "--refresh", "--json"], env);
    expect(prStat.exitCode, prStat.stderr).toBe(EXIT_OK);
    expect(JSON.parse(prStat.stdout).data.fetchedAt).toBe(200);

    const prCreate = await runCli(
      ["git", "pr", "create", "w-wt1", "--title", "Add X", "--base", "feat/base", "--draft", "--quiet"],
      env,
    );
    expect(prCreate.exitCode, prCreate.stderr).toBe(EXIT_OK);
    expect(prCreate.stdout.trim()).toBe("https://github.com/org/repo/pull/78");
    expect(receivedCmds.find((c) => c.type === "git.pr.create")).toMatchObject({
      workspaceId: "w-wt1",
      title: "Add X",
      baseBranch: "feat/base",
      draft: true,
    });

    const rm = await runCli(["worktree", "remove", "w-wt1", "--children", "block", "--json"], env);
    expect(rm.exitCode, rm.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "worktree.remove")).toMatchObject({
      workspaceId: "w-wt1",
      childWorktreePolicy: "block",
    });

    // Phase 3 CLI commands: worktree transfer --quiet, worktree create --carry-changes, agent delegate --new-worktree, agent fork --workspace
    const xfer = await runCli(
      [
        "worktree",
        "transfer",
        "a-main",
        "--new-worktree",
        "feat/xfer",
        "--carry-changes",
        "move",
        "--prompt",
        "Continue tests",
        "--quiet",
      ],
      env,
    );
    expect(xfer.exitCode, xfer.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "worktree.transfer")).toMatchObject({
      sourceAgentId: "a-main",
      createWorktree: {
        branch: "feat/xfer",
        carryChanges: "move",
        includeUntracked: true,
        runBootstrap: true,
      },
      initialPrompt: "Continue tests",
    });

    const wtCarry = await runCli(
      [
        "worktree",
        "create",
        "--workspace",
        "w-main",
        "--branch",
        "feat/carry",
        "--carry-changes",
        "copy",
        "--no-bootstrap",
        "--json",
      ],
      env,
    );
    expect(wtCarry.exitCode, wtCarry.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "worktree.create")).toMatchObject({
      sourceWorkspaceId: "w-main",
      branch: "feat/carry",
      carryChanges: "copy",
      runBootstrap: false,
    });

    const delNewWt = await runCli(
      [
        "agent",
        "delegate",
        "--workspace",
        "w-main",
        "--executor",
        "codex",
        "--new-worktree",
        "feat/del-wt",
        "--carry-changes",
        "copy",
        "--title",
        "Worker",
        "--objective",
        "Build it",
        "--json",
      ],
      env,
    );
    expect(delNewWt.exitCode, delNewWt.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "agent.delegate")).toMatchObject({
      targetWorkspaceId: "w-main",
      createWorktree: {
        sourceWorkspaceId: "w-main",
        branch: "feat/del-wt",
        carryChanges: "copy",
      },
    });

    const forkCross = await runCli(
      ["agent", "fork", "a-main", "--workspace", "w-wt1", "--mode", "context_carry", "--json"],
      env,
    );
    expect(forkCross.exitCode, forkCross.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "agent.fork")).toMatchObject({
      agentId: "a-main",
      targetWorkspaceId: "w-wt1",
      mode: "context_carry",
    });

    // Phase 4 CLI commands: workspace scan & workspace add-batch
    const scanOut = await runCli(["workspace", "scan", "/tmp/umbrella", "--depth", "2", "--json"], env);
    expect(scanOut.exitCode, scanOut.stderr).toBe(EXIT_OK);
    expect(JSON.parse(scanOut.stdout).data).toMatchObject({ rootPath: resolve("/tmp/umbrella") });

    const batchOut = await runCli(
      [
        "workspace",
        "add-batch",
        "/tmp/umbrella/a",
        "/tmp/umbrella/b",
        "--create-project",
        "Umbrella",
        "--group-key",
        "github:acme/umbrella",
        "--quiet",
      ],
      env,
    );
    expect(batchOut.exitCode, batchOut.stderr).toBe(EXIT_OK);
    expect(receivedCmds.find((c) => c.type === "workspace.addBatch")).toMatchObject({
      projectId: null,
      createProject: { name: "Umbrella", groupKey: "github:acme/umbrella" },
      items: [{ path: resolve("/tmp/umbrella/a") }, { path: resolve("/tmp/umbrella/b") }],
    });
  });

  it("supports custom-add extended flags, custom-update, custom-enable, custom-disable, install --confirm-external, and custom history keys", async () => {
    const received: { method: string; path: string; body: unknown }[] = [];
    const now = Date.now();
    const makeAgent = (overrides: Record<string, unknown> = {}) => ({
      id: "my-acp",
      name: "My ACP",
      tagline: "Custom agent",
      command: "my-bin",
      args: ["--acp"],
      env: {},
      icon: null,
      homepage: "https://example.com",
      docsUrl: "https://docs.example.com",
      loginArgs: ["auth", "login"],
      apiKeyEnvVar: "MY_ACP_KEY",
      authTopology: "single-account",
      modelCatalog: false,
      registryId: null,
      registryVersion: null,
      distribution: { kind: "local" },
      tags: ["ACP", "Custom"],
      enabled: true,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });
    const mock = await startMockComputerHost((req, pathname, _search, body) => {
      received.push({ method: req.method ?? "GET", path: pathname, body });
      if (pathname === "/api/custom-agents" && req.method === "POST") {
        const b = body as Record<string, unknown>;
        return { body: { agent: makeAgent(b) } };
      }
      if (pathname === "/api/custom-agents/my-acp" && req.method === "PUT") {
        const b = body as Record<string, unknown>;
        return { body: { agent: makeAgent(b) } };
      }
      if (pathname === "/api/agent-software/claude" && req.method === "POST") {
        return {
          body: {
            executor: "claude",
            source: "missing",
            provenance: null,
            available: true,
            canInstall: true,
            canUpdate: false,
            canRollback: false,
            canUninstall: false,
            requiresInstallConfirmation: true,
            installSummary: "curl -fsSL https://claude.ai/install.sh | bash",
            updateStrategyLabel: null,
            availableStrategies: ["native_default"],
            installedVersion: null,
            latestVersion: "2.1.0",
            comparison: "missing",
            updateAvailable: false,
            activeRunCount: 0,
            phase: "complete",
            operation: "install",
            operationId: "aaa3c367-7f36-4f39-9dad-eeea4d59f16b",
            progress: 100,
            downloadedBytes: null,
            totalBytes: null,
            bytesPerSecond: null,
            stepLabel: null,
            logTail: [],
            checkedAt: now,
            error: null,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });
    const env = { RAMULUS_HOST_URL: mock.baseUrl, RAMULUS_HOME: mock.home };

    const added = await runCli(
      [
        "executors",
        "custom-add",
        "my-acp",
        "--name",
        "My ACP",
        "--command",
        "my-bin",
        "--args=--acp",
        "--login-args",
        "auth login",
        "--api-key-env",
        "MY_ACP_KEY",
        "--auth-topology",
        "single-account",
        "--homepage",
        "https://example.com",
        "--docs-url",
        "https://docs.example.com",
        "--no-model-catalog",
        "--json",
      ],
      env,
    );
    expect(added.exitCode, added.stderr || added.stdout).toBe(EXIT_OK);
    expect(received.find((r) => r.path === "/api/custom-agents")?.body).toMatchObject({
      id: "my-acp",
      name: "My ACP",
      command: "my-bin",
      args: ["--acp"],
      loginArgs: ["auth", "login"],
      apiKeyEnvVar: "MY_ACP_KEY",
      authTopology: "single-account",
      homepage: "https://example.com",
      docsUrl: "https://docs.example.com",
      modelCatalog: false,
    });

    const updated = await runCli(
      [
        "executors",
        "custom-update",
        "my-acp",
        "--name",
        "Renamed ACP",
        "--docs-url=https://docs2.example.com",
        "--model-catalog",
        "--json",
      ],
      env,
    );
    expect(updated.exitCode, updated.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toMatchObject({
      name: "Renamed ACP",
      docsUrl: "https://docs2.example.com",
      modelCatalog: true,
    });

    const disabled = await runCli(["executors", "custom-disable", "my-acp", "--json"], env);
    expect(disabled.exitCode, disabled.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toEqual({ enabled: false });

    const enabled = await runCli(["executors", "custom-enable", "my-acp", "--json"], env);
    expect(enabled.exitCode, enabled.stderr).toBe(EXIT_OK);
    expect(received.at(-1)?.body).toEqual({ enabled: true });

    const installed = await runCli(
      ["executors", "install", "claude", "--strategy", "native_default", "--confirm-external", "--json"],
      env,
    );
    expect(installed.exitCode, installed.stderr).toBe(EXIT_OK);
    expect(received.find((r) => r.path === "/api/agent-software/claude")?.body).toEqual({
      action: "install",
      strategy: "native_default",
      confirmedExternalInstaller: true,
    });

    // History session keys accept Ramulus keys/refs/ids and reject removed native:* keys
    expect(parseHistorySessionTarget("ramulus:a-custom-1")).toEqual({
      kind: "ramulus",
      agentId: "a-custom-1",
    });
    expect(parseHistorySessionTarget("ramulus://agent/a-custom-2")).toEqual({
      kind: "ramulus",
      agentId: "a-custom-2",
    });
    expect(parseHistorySessionTarget("a-custom-3")).toEqual({
      kind: "ramulus",
      agentId: "a-custom-3",
    });
    expect(() => parseHistorySessionTarget("native:kiro:sess:1")).toThrow(/Invalid Ramulus session key/);
  });

  it("supports extended agents login/logout/switch-account/profiles and agents install --yes forwarding", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    let code = 0;
    const io: CliIo = {
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
      readStdin: async () => "",
      setExitCode: (c) => {
        code = c;
      },
    };

    const start = vi.fn(async () => ({
      id: "auth-9",
      executor: "kimi",
      profileId: "prof-1",
      methodId: "auth_pty",
      channel: "auth_pty" as const,
      state: "succeeded" as const,
      browserUrl: null,
      deviceCode: null,
      detectedAssist: null,
      account: null,
      modelCount: 3,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    }));
    const logout = vi.fn(async () => ({ ok: true }));
    const switchAccount = vi.fn(async () => ({ ok: true }));
    const profiles = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => ({
        id: "prof-1",
        executor: "codex",
        name: "Work",
        mode: "managed" as const,
        directory: "/tmp/prof-1",
        clonedFromDefault: true,
        envOverrides: {},
        lastAccountSummary: null,
        createdAt: 1,
        updatedAt: 1,
      })),
      update: vi.fn(),
      probe: vi.fn(async () => ({ state: "authenticated" as const, account: null })),
      remove: vi.fn(async () => {}),
    };

    const fakeClient = {
      snapshot: vi.fn(async () => ({
        host: { kind: "local" },
        executors: [
          {
            id: "kimi",
            name: "Kimi Code",
            auth: {
              methods: [
                {
                  id: "auth_pty",
                  channel: "auth_pty",
                  label: "Kimi",
                  description: null,
                  provider: "kimi",
                  remoteCompatible: true,
                  recommendedForLocal: true,
                  recommendedForRemote: true,
                  fields: [],
                },
              ],
            },
          },
        ],
      })),
      agentAuth: { start, logout, switchAccount },
      profiles,
    } as unknown as Parameters<typeof runAgentsLoginCommand>[1];

    await runAgentsLoginCommand(
      [
        "kimi",
        "--profile",
        "prof-1",
        "--provider",
        "kimi",
        "--email",
        "dev@example.com",
        "--host",
        "ghe.example.com",
        "--region",
        "global",
      ],
      fakeClient,
      io,
    );
    expect(code).toBe(0);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        executor: "kimi",
        methodId: "auth_pty",
        profileId: "prof-1",
        provider: "kimi",
        inputs: {
          provider: "kimi",
          email: "dev@example.com",
          host: "ghe.example.com",
          region: "global",
        },
      }),
    );

    await runAgentsLogoutCommand(
      ["codex", "--provider", "openai", "--account-id", "acct-1", "--profile", "prof-1"],
      fakeClient,
      io,
    );
    expect(logout).toHaveBeenCalledWith("codex", "openai", "acct-1", "prof-1");

    await runAgentsSwitchAccountCommand(
      ["codex", "acct-2", "--provider", "openai", "--workspace-account", "ws-acct-9", "--profile", "prof-1"],
      fakeClient,
      io,
    );
    expect(switchAccount).toHaveBeenCalledWith("codex", {
      accountId: "acct-2",
      provider: "openai",
      workspaceAccountId: "ws-acct-9",
      profileId: "prof-1",
    });

    await runAgentsProfilesCommand(["create", "codex", "Work"], fakeClient, io);
    expect(profiles.create).toHaveBeenCalledWith({
      mode: "managed",
      executor: "codex",
      name: "Work",
      cloneBaseConfig: true,
    });
    await runAgentsProfilesCommand(["probe", "prof-1"], fakeClient, io);
    expect(profiles.probe).toHaveBeenCalledWith("prof-1");
    await runAgentsProfilesCommand(["delete", "prof-1"], fakeClient, io);
    expect(profiles.remove).toHaveBeenCalledWith("prof-1");

    // Verify maybeRunAuthVaultOrSoftwareCommand passes confirmedExternalInstaller on `agents install claude --yes`
    let softwareReqBody: unknown = null;
    const mock = await startMockComputerHost((req, pathname, _search, body) => {
      if (pathname === "/api/agent-software/claude" && req.method === "POST") {
        softwareReqBody = body;
        return {
          body: {
            executor: "claude",
            source: "external",
            provenance: null,
            available: true,
            canInstall: false,
            canUpdate: true,
            canRollback: false,
            canUninstall: false,
            requiresInstallConfirmation: false,
            installSummary: null,
            updateStrategyLabel: null,
            availableStrategies: ["native_default"],
            installedVersion: "2.1.0",
            latestVersion: "2.1.0",
            comparison: "current",
            updateAvailable: false,
            activeRunCount: 0,
            phase: "complete",
            operation: "install",
            operationId: "aaa3c367-7f36-4f39-9dad-eeea4d59f16b",
            progress: 100,
            downloadedBytes: null,
            totalBytes: null,
            bytesPerSecond: null,
            stepLabel: null,
            logTail: [],
            checkedAt: Date.now(),
            error: null,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });
    const prevHome = process.env.RAMULUS_HOME;
    const prevUrl = process.env.RAMULUS_HOST_URL;
    process.env.RAMULUS_HOME = mock.home;
    process.env.RAMULUS_HOST_URL = mock.baseUrl;
    try {
      const argv = ["agents", "install", "claude", "--yes"];
      const handled = await maybeRunAuthVaultOrSoftwareCommand(argv, parseArgv(argv));
      expect(handled).toBe(true);
      expect(softwareReqBody).toEqual({ action: "install", confirmedExternalInstaller: true });
    } finally {
      if (prevHome === undefined) delete process.env.RAMULUS_HOME;
      else process.env.RAMULUS_HOME = prevHome;
      if (prevUrl === undefined) delete process.env.RAMULUS_HOST_URL;
      else process.env.RAMULUS_HOST_URL = prevUrl;
    }
  });

  it("defaults implicit `ramulus computer inspect <target>` session auto-open to lifecycle=task in Agent mode", async () => {
    const openBodies: Array<Record<string, unknown>> = [];
    const mock = await startMockComputerHost((req, pathname, _search, body) => {
      if (pathname === "/api/computer/sessions" && req.method === "GET") {
        return { body: [] };
      }
      if (pathname === "/api/computer/sessions" && req.method === "POST") {
        openBodies.push((body ?? {}) as Record<string, unknown>);
        const lifecycle = ((body ?? {}) as { lifecycle?: "task" | "workspace" }).lifecycle ?? "workspace";
        return {
          status: 201,
          body: makeSampleSession({
            id: "cs-auto-task",
            targetId: "primary",
            lifecycle,
          }),
        };
      }
      if (pathname === "/api/computer/sessions/cs-auto-task/inspect" && req.method === "POST") {
        return {
          body: {
            sessionId: "cs-auto-task",
            targetId: "primary",
            geometryEpoch: 1,
            revision: 1,
            appName: "Finder",
            elements: [],
            screenshotBase64: null,
            screenshotMime: null,
            width: 1280,
            height: 800,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const agentRes = await runCli(["computer", "inspect", "primary", "--screenshot", "none", "--json"], {
      RAMULUS_HOST_URL: mock.baseUrl,
      RAMULUS_AGENT_TOKEN: "a".repeat(32),
      RAMULUS_AGENT_ID: "a-1",
      RAMULUS_WORKSPACE_ID: "ws-1",
    });
    expect(agentRes.exitCode, agentRes.stderr || agentRes.stdout).toBe(EXIT_OK);
    expect(openBodies).toHaveLength(1);
    expect(openBodies[0]?.lifecycle).toBe("task");
  });

  it("forwards space-separated --backend headless_cdp (alongside --reuse and --appearance) cleanly to Host browser open", async () => {
    const receivedBodies: Array<Record<string, unknown>> = [];
    const mock = await startMockComputerHost((req, pathname, _search, body) => {
      if (pathname === "/api/browser/sessions" && req.method === "POST") {
        receivedBodies.push((body ?? {}) as Record<string, unknown>);
        const now = Date.now();
        return {
          status: 201,
          body: {
            id: "br-cli-1",
            workspaceId: "ws-1",
            agentId: "a-1",
            ownerKind: "agent",
            name: "accept-ws",
            customTitle: null,
            lifecycle: "task",
            url: "",
            title: "",
            favicon: null,
            profileId: "default",
            viewport: "custom",
            customViewport: { width: 1440, height: 900 },
            rotated: false,
            zoom: 1,
            appearance: "light",
            state: "idle",
            backend: "headless_cdp",
            loading: false,
            canGoBack: false,
            canGoForward: false,
            audible: false,
            muted: false,
            consoleErrorCount: 0,
            networkErrorCount: 0,
            lastError: null,
            controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
            handoff: null,
            createdAt: now,
            updatedAt: now,
            lastActivityAt: now,
          },
        };
      }
      return { status: 404, body: { error: { code: "not_found", message: `Unhandled ${pathname}` } } };
    });

    const res = await runCli(
      [
        "browser",
        "open",
        "about:blank",
        "--name",
        "accept-ws",
        "--reuse",
        "--backend",
        "headless_cdp",
        "--viewport",
        "custom",
        "--width",
        "1440",
        "--height",
        "900",
        "--appearance",
        "light",
        "--lifecycle",
        "task",
        "--json",
      ],
      {
        RAMULUS_HOST_URL: mock.baseUrl,
        RAMULUS_AGENT_TOKEN: "a".repeat(32),
        RAMULUS_AGENT_ID: "a-1",
        RAMULUS_WORKSPACE_ID: "ws-1",
      },
    );
    expect(res.exitCode, res.stderr || res.stdout).toBe(EXIT_OK);
    expect(receivedBodies).toHaveLength(1);
    expect(receivedBodies[0]).toMatchObject({
      workspaceId: "ws-1",
      url: "about:blank",
      name: "accept-ws",
      reuse: true,
      backend: "headless_cdp",
      viewport: "custom",
      customViewport: { width: 1440, height: 900 },
      appearance: "light",
      lifecycle: "task",
    });
  });

  it("re-parses argv against CommandDef.flags so future value flags and boolean/value name collisions always parse accurately", async () => {
    let seenFutureFlag: string | undefined;
    let seenContentBool = false;
    let seenArgs: string[] = [];

    const reg = new CommandRegistry([
      {
        families: [{ name: "demo", category: "domains", summary: "Demo" }],
        load: async () => (r) => {
          r.register({
            family: "demo",
            subcommand: "run",
            summary: "Test command-aware parsing",
            flags: [
              { name: "unlisted-future-opt", type: "string", description: "Not present in global VALUE_FLAGS" },
              { name: "content", type: "boolean", description: "Boolean flag colliding with global VALUE_FLAGS" },
            ],
            handler: async ({ parsed, args }) => {
              seenFutureFlag = flagStr(parsed, "unlisted-future-opt");
              seenContentBool = flagBool(parsed, "content");
              seenArgs = [...args];
              return { data: { ok: true } };
            },
          });
        },
      },
    ]);

    const argv = ["demo", "run", "--unlisted-future-opt", "hello", "--content", "my-positional-query"];
    await reg.dispatch(parseArgv(argv), {}, argv);
    expect(seenFutureFlag).toBe("hello");
    expect(seenContentBool).toBe(true);
    expect(seenArgs).toEqual(["my-positional-query"]);
  });

  it("catalog invariant: every registered non-boolean CLI flag parses space-separated values and boolean flags never swallow positionals", async () => {
    const registry = createCliRegistry();
    const catalog = await registry.exportCatalog();
    expect(catalog.length).toBeGreaterThan(50);

    for (const entry of catalog) {
      const cmd = registry.findCommand(entry.family, entry.subcommand);
      expect(cmd, `missing command ${entry.fullCommand}`).toBeTruthy();
      for (const flag of entry.flags) {
        const cleanName = flag.name.replace(/^--+/, "");
        const valueFlags = new Set<string>();
        const booleanFlags = new Set<string>();
        for (const f of entry.flags) {
          const names = [f.name, ...(f.aliases ?? [])].map((n) => n.replace(/^--+/, "")).filter(Boolean);
          const target = f.type === "boolean" ? booleanFlags : valueFlags;
          for (const n of names) target.add(n);
        }
        const argv = [
          entry.family,
          ...(entry.subcommand ? entry.subcommand.split(" ") : []),
          `--${cleanName}`,
          "sample-val",
        ];
        const parsed = parseArgv(argv, { valueFlags, booleanFlags });
        if (flag.type === "boolean") {
          expect(flagBool(parsed, cleanName), `${entry.fullCommand} --${cleanName} should be boolean`).toBe(true);
          expect(parsed.positionals.at(-1), `${entry.fullCommand} --${cleanName} swallowed positional`).toBe(
            "sample-val",
          );
        } else {
          expect(flagStr(parsed, cleanName), `${entry.fullCommand} --${cleanName} should capture value`).toBe(
            "sample-val",
          );
          // Also verify standalone parseArgv(argv) without command hints recognizes every registered value flag
          const standalone = parseArgv(argv);
          expect(
            flagStr(standalone, cleanName),
            `VALUE_FLAGS in args.ts is missing non-boolean flag "--${cleanName}" (${entry.fullCommand})`,
          ).toBe("sample-val");
        }
      }
    }
  });
});
