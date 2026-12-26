import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Command, DEFAULT_LIBRARY_SETTINGS, McpHealthReport } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { executeCommand } from "../commands.ts";
import { McpHealthService } from "./mcp-health.ts";
import { McpRouterService } from "./mcp-router.ts";

async function startMockHttpMcp(options: {
  tools: Array<{ name: string; description: string }>;
  requireAuth?: boolean;
}) {
  const server = createServer(async (req, res) => {
    if (options.requireAuth && !req.headers.authorization?.startsWith("Bearer ")) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method: string;
      params?: Record<string, unknown>;
    };
    if (body.method === "notifications/initialized") {
      res.writeHead(202).end();
      return;
    }
    let result: unknown = {};
    if (body.method === "initialize") {
      result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-http", title: "Mock HTTP MCP", description: "Test server" },
      };
    } else if (body.method === "tools/list") {
      result = {
        tools: options.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
        })),
      };
    } else if (body.method === "tools/call") {
      const name = String(body.params?.name ?? "");
      const args = (body.params?.arguments ?? {}) as Record<string, unknown>;
      result = {
        content: [{ type: "text", text: JSON.stringify({ tool: name, echo: args.q ?? "ok" }) }],
        isError: false,
      };
    }
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function createRouterHost(root: string) {
  const adapter = createControlledAdapter("opencode");
  return createHost(
    {
      home: root,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "MCP Router Test",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: root },
  );
}

it("probes a Windows stdio server with mixed-case env names and separate HOME and USERPROFILE", async () => {
  const root = mkdtempSync(join(tmpdir(), "MCP health "));
  const host = createRouterHost(root);
  try {
    writeFileSync(join(root, "local.cmd"), '@echo off\r\nnode "%~dp0\\local.cjs" %*\r\n');
    writeFileSync(
      join(root, "local.cjs"),
      [
        'require("node:readline").createInterface({input:process.stdin}).on("line", line => {',
        "  const { id } = JSON.parse(line);",
        "  if (id === undefined) return;",
        '  const title = [...process.argv.slice(2), process.env.LABEL].join("|");',
        '  console.log(JSON.stringify({jsonrpc:"2.0", id, result:{serverInfo:{title},tools:[]}}));',
        "});",
      ].join("\n"),
    );
    const added = await executeCommand(host, {
      type: "library.add",
      commandId: "mcp-add-local",
      resource: {
        kind: "mcp",
        name: "local",
        server: {
          transport: "stdio",
          command: "local",
          args: ["%USERPROFILE%", "$HOME"],
          env: [{ name: "LABEL", variable: "DEMO_LABEL" }],
        },
      },
      targets: [{ workspaceId: null, executor: "opencode" }],
    });
    const health = new McpHealthService({
      repo: host.repo,
      vault: host.vault,
      oauth: host.mcpOAuth,
      env: { Path: root, HOME: "D:\\home", UserProfile: "C:\\Users\\example", Demo_Label: "ready" },
    });
    if (process.platform !== "win32")
      vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const report = await health.checkOne(added.result?.entryId ?? "");
    expect(report.status, report.error ?? "").toBe("ok");
    expect(report.serverTitle).toBe("C:\\Users\\example|D:\\home|ready");
  } finally {
    vi.unstubAllGlobals();
    await host.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it("drops live and disk tool inventories when the selected credential changes or is removed", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-router-rotation-"));
  const tools = [{ name: "first", description: "before" }];
  const server = await startMockHttpMcp({ tools, requireAuth: true });
  const host = createRouterHost(root);
  try {
    const key = host.vault.create({
      label: "router",
      kind: "mcp_secret",
      provider: "fixture",
      secrets: { apiKey: "first" },
    });
    const saved = await executeCommand(host, {
      type: "library.add",
      commandId: "first",
      resource: {
        kind: "mcp",
        name: "selected",
        server: { transport: "http", url: server.url, bearerTokenEnv: null, bearerCredentialId: key.id },
      },
      targets: [{ workspaceId: null, executor: "opencode" }],
    });
    const id = saved.result!.entryId!;
    await executeCommand(host, {
      type: "library.settings.update",
      commandId: "enabled",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true, allTools: true },
      },
    });
    const list = async () =>
      (
        await host.mcpRouter.handleHttpRequest(
          new Request("http://localhost/mcp/router/opencode", {
            method: "POST",
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
          }),
          { executor: "opencode" },
        )
      ).text();
    expect(await list()).toContain("selected__first");
    expect((await host.mcpHealth.checkOne(id)).status).toBe("ok");
    tools[0] = { name: "second", description: "after" };
    host.vault.update(key.id, { secrets: { apiKey: "second" } });
    expect(host.mcpRouter.status().toolCount).toBe(0);
    expect(host.mcpHealth.getAllHealth().find((x) => x.entryId === id)?.status).toBe("unchecked");
    expect(await list()).toContain("selected__second");
    host.vault.remove(key.id, { force: true });
    expect(await list()).not.toContain("selected__second");
    expect(host.mcpRouter.status().activeBackends).toEqual([]);
  } finally {
    await host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("prunes only pooled backends and stops the timer after the last one expires", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-mcp-idle-"));
  const server = await startMockHttpMcp({ tools: [{ name: "echo", description: "Echo" }] });
  const host = createRouterHost(root);
  try {
    await executeCommand(host, {
      type: "library.add",
      commandId: "idle-add",
      resource: { kind: "mcp", name: "local", server: { transport: "http", url: server.url, bearerTokenEnv: null } },
      targets: [{ workspaceId: null, executor: "opencode" }],
    });
    await executeCommand(host, {
      type: "library.settings.update",
      commandId: "idle-enable",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { ...DEFAULT_LIBRARY_SETTINGS.mcpRouter, enabled: true, allTools: true },
      },
    });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const router = new McpRouterService({ repo: host.repo, vault: host.vault, oauth: host.mcpOAuth });
    const scan = vi.spyOn(host.repo, "library");
    const prune = vi.spyOn(router, "prune");
    const call = async (method: string) => {
      const params = { name: "local__echo", arguments: { q: "reconnected" } };
      const request = new Request("http://127.0.0.1/mcp/router/opencode", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const response = await router.handleHttpRequest(request, { executor: "opencode" });
      return response.text();
    };
    try {
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(prune).not.toHaveBeenCalled();
      expect(await call("tools/list")).toContain("local__echo");
      scan.mockClear();
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      expect(prune).toHaveBeenCalled();
      expect(scan).not.toHaveBeenCalled();
      prune.mockClear();
      vi.advanceTimersByTime(24 * 60 * 60_000);
      expect(prune).not.toHaveBeenCalled();
      expect(await call("tools/call")).toContain("reconnected");
      vi.advanceTimersByTime(15_000);
      expect(prune).toHaveBeenCalledOnce();
    } finally {
      scan.mockRestore();
      await router.closeAll();
      vi.useRealTimers();
    }
  } finally {
    await host.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("probes MCP health, detects 401 needs_auth, aggregates tools via MCP Router with disabledTools, on-demand search, and sandboxed run_code", async () => {
  const root = mkdtempSync(join(tmpdir(), "ramulus-mcp-router-"));
  const mockOk = await startMockHttpMcp({
    tools: [
      { name: "weather_get", description: "Get current weather forecast for a city" },
      { name: "screenshot_take", description: "Capture 截图 screenshot of a webpage" },
      { name: "secret_admin", description: "Dangerous admin tool that should be disabled" },
    ],
  });
  const mockAuth = await startMockHttpMcp({
    tools: [{ name: "private_read", description: "Read private docs" }],
    requireAuth: true,
  });
  const host = createRouterHost(root);
  const send = (command: Command) => executeCommand(host, command);

  try {
    await host.executors.refresh();

    // 1. Add mock HTTP MCP with one disabled tool + one 401 OAuth MCP
    const addedOk = await send({
      type: "library.add",
      commandId: "mcp-add-ok",
      resource: {
        kind: "mcp",
        name: "toolbox",
        server: {
          transport: "http",
          url: mockOk.url,
          bearerTokenEnv: null,
          disabledTools: ["secret_admin"],
        },
      },
      targets: [{ workspaceId: null, executor: "opencode" }],
    });
    const okId = addedOk.result?.entryId ?? "";

    const addedAuth = await send({
      type: "library.add",
      commandId: "mcp-add-auth",
      resource: {
        kind: "mcp",
        name: "locked",
        server: {
          transport: "http",
          url: mockAuth.url,
          bearerTokenEnv: null,
          routerPolicy: "direct",
          headerAccounts: [{ id: "work", label: "Work", headers: [] }],
          activeHeaderAccountId: "work",
        },
      },
      targets: [{ workspaceId: null, executor: "opencode" }],
    });
    const authId = addedAuth.result?.entryId ?? "";

    // 2. Live health probe
    const healthOk = await host.mcpHealth.checkOne(okId);
    expect(healthOk.status).toBe("ok");
    expect(healthOk.tools.map((t) => t.name)).toEqual(["weather_get", "screenshot_take", "secret_admin"]);

    const healthAuth = await host.mcpHealth.checkOne(authId);
    expect(healthAuth.status).toBe("needs_auth");

    // Reading the inventory, probing an unauthenticated server and returning a cached
    // report must never look up the private directories of installed Agent CLIs.
    const agentHome = vi.fn(() => root);
    const health = new McpHealthService({
      repo: host.repo,
      vault: host.vault,
      oauth: host.mcpOAuth,
      env: Object.defineProperties(
        { HOME: root },
        {
          CLAUDE_CONFIG_DIR: { get: agentHome },
          CODEX_HOME: { get: agentHome },
        },
      ),
    });
    const summary = { headerAccounts: [{ id: "work", label: "Work", active: true }], oauthAccounts: [] };
    const inventory = () => health.getAllHealth().find((entry) => entry.entryId === authId);
    expect(inventory()).toMatchObject({ ...summary, status: "unchecked" });
    const probe = await health.checkOne(authId);
    expect(probe).toMatchObject({ ...summary, status: "needs_auth" });
    expect(inventory()).toEqual(probe);
    expect(agentHome).not.toHaveBeenCalled();
    expect(probe).not.toHaveProperty("agentSignIns");
    expect(McpHealthReport.shape).not.toHaveProperty("agentSignIns");

    // 3. Router OFF returns 503
    const offRes = await host.mcpRouter.handleHttpRequest(
      new Request("http://127.0.0.1/mcp/router/opencode", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      { executor: "opencode" },
    );
    expect(offRes.status).toBe(503);

    // 4. Enable MCP Router with onDemandOver = 1 and codeMode = true
    host.setBoundPort(4388);
    await send({
      type: "library.settings.update",
      commandId: "mcp-router-on",
      settings: {
        ...DEFAULT_LIBRARY_SETTINGS,
        mcpRouter: { enabled: true, onDemandOver: 1, allTools: false, codeMode: true, note: "local-dev" },
      },
    });

    // Router status immediately reflects full endpoint URL + cached health tool count (excluding disabledTools!)
    const preStatus = host.mcpRouter.status();
    expect(preStatus.sharedEndpointPath).toBe("http://127.0.0.1:4388/mcp/router/shared");
    expect(preStatus.serverCount).toBe(1);
    expect(preStatus.toolCount).toBe(2);

    const rpc = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await host.mcpRouter.handleHttpRequest(
        new Request("http://127.0.0.1/mcp/router/opencode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        { executor: "opencode" },
      );
      expect(res.status).toBe(200);
      return (await res.json()) as { result: Record<string, unknown> };
    };

    // tools/list returns find_tools, call_tool, run_code (on-demand triggered because 2 > 1 and opencode lacks native search)
    const listed = await rpc("tools/list");
    const listedNames = (listed.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(listedNames).toEqual(["find_tools", "call_tool", "run_code"]);

    // find_tools bilingual CJK search finds screenshot_take, and never exposes disabled secret_admin
    const found = await rpc("tools/call", { name: "find_tools", arguments: { query: "帮我截个图" } });
    const foundText = ((found.result.content as Array<{ text: string }>)[0] ?? { text: "" }).text;
    expect(foundText).toContain("toolbox__screenshot_take");
    expect(foundText).not.toContain("secret_admin");

    // call_tool invokes active tool and rejects disabled tool
    const called = await rpc("tools/call", {
      name: "call_tool",
      arguments: { name: "toolbox__weather_get", arguments: { q: "Tokyo" } },
    });
    expect(((called.result.content as Array<{ text: string }>)[0] ?? { text: "" }).text).toContain("Tokyo");

    const blocked = await rpc("tools/call", {
      name: "call_tool",
      arguments: { name: "toolbox__secret_admin", arguments: {} },
    });
    expect(blocked.result.isError).toBe(true);

    // 5. Sandboxed run_code chains two MCP calls AND verifies zero Node/process escape & disabled tool absence!
    const coded = await rpc("tools/call", {
      name: "run_code",
      arguments: {
        code: `
          const a = await tools.toolbox__weather_get({ q: args.city });
          const b = await tools.toolbox__screenshot_take({ q: "page" });
          const escaped = typeof process !== "undefined" || typeof require !== "undefined";
          const keys = Object.keys(tools);
          const hasDisabled = typeof tools.toolbox__secret_admin !== "undefined";
          return { a, b, escaped, keys, hasDisabled };
        `,
        args: { city: "Shanghai" },
      },
    });
    expect(coded.result.isError).toBe(false);
    const codeOut = JSON.parse(((coded.result.content as Array<{ text: string }>)[0] ?? { text: "{}" }).text) as {
      a: { echo: string };
      b: { echo: string };
      escaped: boolean;
      keys: string[];
      hasDisabled: boolean;
    };
    expect(codeOut.a.echo).toBe("Shanghai");
    expect(codeOut.b.echo).toBe("page");
    expect(codeOut.escaped).toBe(false);
    expect(codeOut.hasDisabled).toBe(false);
    expect(codeOut.keys).toEqual(["toolbox__weather_get", "toolbox__screenshot_take"]);

    // 6. MCP Market featured + custom URL/npx parser
    const featured = await host.mcpMarket.search("context7");
    expect(featured.some((m) => m.name === "context7")).toBe(true);
    const parsedNpx = await host.mcpMarket.search("npx -y @acme/mcp-server-jira");
    expect(parsedNpx[0]?.source).toBe("custom");
    expect(parsedNpx[0]?.server.transport).toBe("stdio");
  } finally {
    await host.close();
    await mockOk.close();
    await mockAuth.close();
    rmSync(root, { recursive: true, force: true });
  }
});
