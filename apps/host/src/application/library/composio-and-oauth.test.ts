import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Routes } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createHost } from "../../host.ts";
import { createApp } from "../../server.ts";
import { createControlledAdapter } from "../../testing/controlled-adapter.ts";
import { COMPOSIO_POPULAR_TOOLKITS, ComposioService } from "./composio.ts";
import { McpMarketService } from "./mcp-market.ts";
import { CURATED_MCP_SERVERS } from "./mcp-market-catalog.ts";
import {
  buildAuthServerMetadataCandidates,
  extractIdentityFromTokenResponse,
  McpOAuthService,
  parseWwwAuthenticateHeader,
} from "./mcp-oauth.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeIsolatedHost(prefix: string, env?: NodeJS.ProcessEnv) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, "home");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const adapter = createControlledAdapter("claude");
  const host = createHost(
    {
      home,
      dataDir: join(root, "host"),
      personalDir: join(root, "workspace"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Composio Test Host",
    },
    { adapters: [adapter], probeOnStart: false, nativeSyncHome: home, ...(env ? { env } : {}) },
  );
  const app = createApp(host);
  const headers = {
    authorization: `Bearer ${host.token}`,
    "content-type": "application/json",
  };
  const cleanup = async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, host, app, headers, cleanup };
}

describe("MCP OAuth 2.1 RFC 9728 / RFC 8414 / OIDC helpers", () => {
  it("rejects malformed connector requests and stale targets before touching credentials or assignments", async () => {
    const { host, app, headers, cleanup } = makeIsolatedHost("connector-options-");
    try {
      const disconnect = vi.spyOn(host.composio, "disconnect");
      const refresh = vi.spyOn(host.composio, "refreshApps");
      const login = vi.spyOn(host.mcpOAuth, "startSignIn");
      for (const path of [
        Routes.libraryComposioDisconnect,
        Routes.libraryComposioAppRefresh,
        Routes.libraryComposioConnectOAuth,
      ]) {
        for (const body of ['{"bad":', '{"typo":true}', "null"]) {
          const res = await app.request(path, { method: "POST", headers, body });
          expect(res.status).toBe(400);
        }
      }
      expect(disconnect).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      await expect(
        host.composio.connectOAuth({ targets: [{ workspaceId: "missing", executor: "codex" }] }),
      ).rejects.toThrow(/workspace/);
      await expect(
        host.composio.connectApiKey({ apiKey: "test", companionTarget: "companion_scoped", companionId: "missing" }),
      ).rejects.toThrow(/Companion/);
      await expect(
        host.composio.connectOAuth({ targets: [{ workspaceId: null, executor: "codex", pinnedRevision: 80 }] }),
      ).rejects.toThrow(/revision/);
      expect(login).not.toHaveBeenCalled();
      expect(host.composio.findEntry()).toBeNull();
      expect((await app.request(Routes.libraryComposioDisconnect, { method: "POST", headers })).status).toBe(200);
    } finally {
      await cleanup();
    }
  });
  it("cancels exactly one pending MCP login without exposing OAuth state as its identifier", async () => {
    const { host, app, headers, cleanup } = makeIsolatedHost("oauth-cancel-");
    try {
      const service = host.mcpOAuth;
      vi.spyOn(service, "discoverMetadata").mockResolvedValue({
        authorizationEndpoint: "https://login.invalid/auth",
        tokenEndpoint: "https://login.invalid/token",
      });
      const input = {
        id: "test-mcp",
        createdAt: 1,
        revision: 1,
        targets: [],
        resource: {
          kind: "mcp" as const,
          name: "demo",
          server: {
            transport: "http" as const,
            url: "https://mcp.invalid",
            bearerTokenEnv: null,
            oauth: { mode: "app" as const, clientId: "test-client" },
          },
        },
      };
      host.repo.write(() => host.repo.saveLibraryEntry(input));
      const malformed = await app.request(Routes.libraryMcpOAuthStart(input.id), {
        method: "POST",
        headers,
        body: '{"label":',
      });
      expect(malformed.status).toBe(400);
      expect(service.discoverMetadata).not.toHaveBeenCalled();
      const flow = await service.startSignIn(input);
      expect(flow.flowId).not.toEqual(flow.state);
      expect(service.signInStatus(input.id, flow.flowId)?.state).toBe("pending");
      expect(service.signInStatus("another", flow.flowId)).toBeNull();
      expect(service.cancelSignIn("another", flow.flowId)).toBe(false);
      expect(service.cancelSignIn(input.id, flow.flowId)).toBe(true);
      expect(service.cancelSignIn(input.id, flow.flowId)).toBe(false);
      expect(service.signInStatus(input.id, flow.flowId)?.state).toBe("cancelled");
      expect(service.listAccounts(input.id)).toEqual([]);
    } finally {
      await cleanup();
      vi.restoreAllMocks();
    }
  });

  it("completes a callback, coalesces rotating refreshes and ignores a late response after disconnect", async () => {
    const { host, cleanup } = makeIsolatedHost("oauth-refresh-");
    const renewal = deferred<Response>();
    const called = deferred<void>();
    let rotations = 0;
    const service = new McpOAuthService(host.repo, host.vault, undefined, {}, undefined, async (_url, init) => {
      if (String(init?.body).includes("grant_type=refresh_token")) {
        rotations++;
        called.resolve();
        return renewal.promise;
      }
      return Response.json({ access_token: "private-first", refresh_token: "private-renewal", expires_in: 90 });
    });
    const entry = {
      id: "sample",
      createdAt: 1,
      revision: 1,
      targets: [],
      resource: {
        kind: "mcp" as const,
        name: "sample",
        server: {
          transport: "http" as const,
          url: "https://sample.invalid/mcp",
          bearerTokenEnv: null,
          oauth: { mode: "app" as const, clientId: "example" },
        },
      },
    };
    try {
      host.repo.write(() => host.repo.saveLibraryEntry(entry));
      vi.spyOn(service, "discoverMetadata").mockResolvedValue({
        authorizationEndpoint: "https://provider.invalid/auth",
        tokenEndpoint: "https://provider.invalid/token",
      });
      const flow = await service.startSignIn(entry);
      const url = new URL(flow.redirectUri);
      url.hostname = "127.0.0.1";
      url.searchParams.set("code", "test-only");
      url.searchParams.set("state", flow.state);
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      expect(response.ok).toBe(true);
      expect(await response.text()).not.toContain("private-first");
      expect(service.signInStatus(entry.id, flow.flowId)?.state).toBe("connected");
      expect(JSON.stringify(service.listAccounts(entry.id))).not.toContain("private");
      expect(await service.getAccessToken(entry.id)).toBe("private-first");
      host.repo.write(() =>
        host.repo.saveLibraryEntry({
          ...entry,
          revision: 2,
          resource: { ...entry.resource, server: { ...entry.resource.server, url: "https://replacement.invalid/mcp" } },
        }),
      );
      const [old] = service.listAccounts(entry.id);
      expect(old).toMatchObject({ active: false, endpointMatches: false, expired: false });
      expect(() => service.useAccount(entry.id, old!.id)).toThrow(/current server/);
      expect(await service.getAccessToken(entry.id, true)).toBeNull();
      expect(rotations).toBe(0);
      host.repo.write(() => host.repo.saveLibraryEntry({ ...entry, revision: 3 }));
      expect(service.listAccounts(entry.id)[0]).toMatchObject({ active: true, endpointMatches: true });
      const first = service.getAccessToken(entry.id, true);
      const second = service.getAccessToken(entry.id, true);
      await called.promise;
      expect(rotations).toBe(1);
      service.clearAccounts(entry.id);
      renewal.resolve(
        Response.json({ access_token: "private-late", refresh_token: "private-second", expires_in: 3600 }),
      );
      expect(await Promise.all([first, second])).toEqual([null, null]);
      expect(service.listAccounts(entry.id)).toEqual([]);
    } finally {
      service.closeAll();
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("cannot finish an in-flight exchange after cancellation, or expose a remote error payload", async () => {
    const { host, cleanup } = makeIsolatedHost("oauth-exchange-");
    const started = deferred<void>();
    const exchange = deferred<Response>();
    let first = true;
    const service = new McpOAuthService(host.repo, host.vault, undefined, {}, undefined, async () => {
      started.resolve();
      if (first) {
        first = false;
        return exchange.promise;
      }
      return Response.json({ error: "denied", error_description: "sensitive-provider-detail" }, { status: 400 });
    });
    const events: unknown[] = [];
    service.onAuthUpdate((e) => events.push(e));
    const entry = {
      id: "test",
      createdAt: 1,
      revision: 1,
      targets: [],
      resource: {
        kind: "mcp" as const,
        name: "demo",
        server: {
          transport: "http" as const,
          url: "https://demo.invalid",
          bearerTokenEnv: null,
          oauth: { mode: "app" as const, clientId: "example" },
        },
      },
    };
    const callback = (flow: { redirectUri: string; state: string }) => {
      const url = new URL(flow.redirectUri);
      url.hostname = "127.0.0.1";
      url.searchParams.set("state", flow.state);
      url.searchParams.set("code", "fixture");
      return fetch(url, { signal: AbortSignal.timeout(5000) });
    };
    try {
      host.repo.write(() => host.repo.saveLibraryEntry(entry));
      vi.spyOn(service, "discoverMetadata").mockResolvedValue({
        authorizationEndpoint: "https://provider.invalid/auth",
        tokenEndpoint: "https://provider.invalid/token",
      });
      const flow = await service.startSignIn(entry);
      const answer = callback(flow);
      await started.promise;
      expect(service.signInStatus(entry.id, flow.flowId)?.state).toBe("exchanging");
      expect(service.cancelSignIn(entry.id, flow.flowId)).toBe(true);
      exchange.resolve(Response.json({ access_token: "private-late" }));
      expect((await answer).status).toBe(410);
      expect(service.listAccounts(entry.id)).toEqual([]);
      expect(service.signInStatus(entry.id, flow.flowId)?.state).toBe("cancelled");
      const next = await service.startSignIn(entry);
      const failed = await callback(next);
      expect(failed.status).toBe(502);
      expect(await failed.text()).not.toContain("sensitive-provider-detail");
      expect(JSON.stringify(events)).not.toContain("sensitive-provider-detail");
      expect(service.signInStatus(entry.id, next.flowId)?.state).toBe("failed");
    } finally {
      service.closeAll();
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("reports discovery failures without disclosing URLs, response bodies or raw network errors", async () => {
    const { host, cleanup } = makeIsolatedHost("ramulus-oauth-errors-");
    try {
      const oauth = new McpOAuthService(host.repo, host.vault, undefined, undefined, undefined, async (url) => {
        if (String(url).endsWith("/openid-configuration")) return new Response("private details", { status: 503 });
        throw new TypeError("private proxy URL", { cause: { code: "ECONNRESET" } });
      });
      await expect(oauth.discoverMetadata("https://connect.composio.dev/mcp?secret=private")).rejects.toThrow(
        /^Unable to discover OAuth metadata for https:\/\/connect\.composio\.dev \(ECONNRESET, HTTP 503\)$/,
      );
    } finally {
      await cleanup();
    }
  });

  it("uses the Host proxy for Composio discovery and never replays registration after a tunnel breaks", async () => {
    const destinations: string[] = [];
    const proxy = createServer();
    proxy.on("connect", (req, socket) => {
      destinations.push(req.url ?? "");
      // Refuse discovery tunnels before dispatch, then drop the registration tunnel after CONNECT.
      if (req.url === "login.composio.dev:443") {
        socket.once("data", () => socket.destroy());
        socket.write("HTTP/1.1 200 OK\r\n\r\n");
      } else {
        socket.resume();
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      }
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const addr = proxy.address();
    if (!addr || typeof addr === "string") throw new Error("Expected a TCP proxy");
    const directRequests: string[] = [];
    const direct = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.hostname.endsWith(".composio.dev")) directRequests.push(`${request.method} ${url.pathname}`);
      if (url.pathname === "/mcp") return new Response(null, { status: 401 });
      if (url.pathname.includes("oauth-protected-resource")) {
        return Response.json({ resource: request.url, authorization_servers: [url.origin] });
      }
      return Response.json({
        authorization_endpoint: "https://connect.composio.dev/oauth/authorize",
        token_endpoint: "https://login.composio.dev/oauth2/token",
        registration_endpoint: "https://login.composio.dev/oauth2/register",
      });
    });
    const { host, cleanup } = makeIsolatedHost("ramulus-composio-proxy-", {
      HTTPS_PROXY: `http://127.0.0.1:${addr.port}`,
      NO_PROXY: "backend.composio.dev",
    });
    try {
      await expect(host.composio.connectOAuth({ targets: [], companionTarget: "none" })).rejects.toThrow();
      expect(destinations).toEqual([
        "connect.composio.dev:443",
        "connect.composio.dev:443",
        "connect.composio.dev:443",
        "login.composio.dev:443",
      ]);
      expect(directRequests).toEqual([
        "GET /mcp",
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
      ]);
      await host.mcpOAuth.discoverMetadata("https://other.example.org/mcp");
      await host.mcpOAuth.discoverMetadata("https://backend.composio.dev/mcp");
      expect(destinations).toHaveLength(4);
    } finally {
      direct.mockRestore();
      await cleanup();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("parses WWW-Authenticate resource_metadata and scope attributes", () => {
    const parsed = parseWwwAuthenticateHeader(
      'Bearer realm="composio", resource_metadata="https://connect.composio.dev/.well-known/oauth-protected-resource", scope="openid email"',
    );
    expect(parsed.resourceMetadata).toBe("https://connect.composio.dev/.well-known/oauth-protected-resource");
    expect(parsed.scope).toBe("openid email");
    expect(parseWwwAuthenticateHeader(null)).toEqual({});
  });

  it("prioritizes RFC 8414 path insertion before suffixing for issuer paths like GitHub /login/oauth", () => {
    const candidates = buildAuthServerMetadataCandidates("https://github.com/login/oauth");
    expect(candidates[0]).toBe("https://github.com/.well-known/oauth-authorization-server/login/oauth");
    expect(candidates).toContain("https://github.com/.well-known/openid-configuration/login/oauth");
    expect(candidates).toContain("https://github.com/login/oauth/.well-known/oauth-authorization-server");
  });

  it("extracts email and display name from OIDC id_token JWT payload", () => {
    const payload = Buffer.from(JSON.stringify({ email: "alex@ramulus.dev", name: "Alex Chen" })).toString("base64url");
    const fakeJwt = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;
    expect(extractIdentityFromTokenResponse({ id_token: fakeJwt })).toEqual({
      email: "alex@ramulus.dev",
      name: "Alex Chen",
    });
    expect(extractIdentityFromTokenResponse({})).toEqual({ email: null, name: null });
  });
});

describe("Curated MCP Market & paginated searchPage", () => {
  it("includes featured:composio, removes dead mcp.googleapis.com URLs, and fixes Asana v2 endpoint", () => {
    const composio = CURATED_MCP_SERVERS.find((x) => x.id === "featured:composio");
    expect(composio).toBeDefined();
    expect(composio?.server.transport).toBe("http");
    if (composio?.server.transport === "http") {
      expect(composio.server.oauth?.mode).toBe("auto");
    }

    const deadGoogle = CURATED_MCP_SERVERS.filter(
      (x) => x.server.transport !== "stdio" && x.server.url.includes("mcp.googleapis.com"),
    );
    expect(deadGoogle).toEqual([]);

    const asana = CURATED_MCP_SERVERS.find((x) => x.id === "featured:asana");
    expect(asana?.server.transport === "http" && asana.server.url).toBe("https://mcp.asana.com/v2/mcp");

    const github = CURATED_MCP_SERVERS.find((x) => x.id === "featured:github");
    expect(github?.composioToolkit).toBe("github");
    expect(github?.envSpecs?.[0]?.docsUrl).toContain("github.com");
  });

  it("returns MarketMcpPage over HTTP route with runtimes metadata", async () => {
    const { app, headers, cleanup } = makeIsolatedHost("ramulus-mcp-page-");
    try {
      const res = await app.request(`${Routes.libraryMcpMarketPage}?view=popular`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: Array<{ id: string }>; nextCursor: string | null };
      expect(body.items.some((i) => i.id === "featured:composio")).toBe(true);
      expect(body.nextCursor).toBeNull();
    } finally {
      await cleanup();
    }
  });

  it("preserves nextCursor pagination from Official MCP Registry in McpMarketService.searchPage", async () => {
    const { host, cleanup } = makeIsolatedHost("ramulus-mcp-cursor-");
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            servers: [
              {
                server: {
                  name: "io.example/demo-remote",
                  title: "Demo Remote",
                  description: "Example remote MCP server from registry",
                  version: "1.2.0",
                  remotes: [{ type: "streamable-http", url: "https://mcp.example.dev/mcp" }],
                },
              },
            ],
            metadata: { nextCursor: "cursor-page-2" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch;

      const market = new McpMarketService(host.repo);
      const page = await market.searchPage("", undefined, { view: "registry" });
      expect(page.nextCursor).toBe("cursor-page-2");
      expect(page.items.some((i) => i.name === "demo-remote")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      await cleanup();
    }
  });
});

describe("ComposioService lifecycle, SecretVault encryption, Connect Links, and Companion binding", () => {
  it("rolls back credentials and assignments together on a rejected first connection or key rotation", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-rejected-");
    const bind = vi.fn(() => {
      throw new Error("rejected assignment");
    });
    const connector = new ComposioService({
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: host.mcpOAuth,
      mcpHealth: host.mcpHealth,
      bindToCompanion: bind,
      fetchImpl: async (url) =>
        String(url).endsWith("/session")
          ? Response.json({ mcp: { url: "https://connect.composio.dev/mcp" } })
          : Response.json({ items: [] }),
    });
    vi.spyOn(host.mcpHealth, "checkOne").mockRejectedValue(new Error("unused"));
    try {
      const initial = host.vault.list();
      const connect = () => connector.connectApiKey({ apiKey: "fixture-new" });
      await expect(connect()).rejects.toThrow("rejected assignment");
      expect(host.vault.list()).toEqual(initial);
      expect(connector.findEntry()).toBeNull();
      await connector.connectApiKey({ apiKey: "fixture-old", companionTarget: "none" });
      const entry = connector.findEntry();
      const old = host.vault.list().find((c) => c.provider === "composio")!;
      await expect(connect()).rejects.toThrow("rejected assignment");
      expect(host.vault.list().find((c) => c.id === old.id)).toEqual(old);
      expect(host.vault.readSecrets(old.id)?.secrets.apiKey).toBe("fixture-old");
      expect(connector.findEntry()).toEqual(entry);
      expect(bind).toHaveBeenCalledTimes(2);
    } finally {
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("never substitutes a stored API key for an unavailable or revoked OAuth login", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-login-");
    const send = vi.fn(async (url: Parameters<typeof fetch>[0]) =>
      String(url).endsWith("/session")
        ? Response.json({ mcp: { url: "https://connect.composio.dev/mcp" } })
        : Response.json({ items: [] }),
    );
    const connector = new ComposioService({
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: host.mcpOAuth,
      mcpHealth: host.mcpHealth,
      fetchImpl: send,
    });
    vi.spyOn(host.mcpHealth, "checkOne").mockRejectedValue(new Error("unused"));
    try {
      await connector.connectApiKey({ apiKey: "fixture", companionTarget: "none" });
      send.mockClear();
      const account = {
        id: "chosen",
        active: true,
        label: "chosen",
        expiresAt: null,
        expired: false,
        endpointMatches: true,
      };
      vi.spyOn(host.mcpOAuth, "listAccounts").mockReturnValue([account]);
      vi.spyOn(host.mcpOAuth, "getAccessToken").mockResolvedValue(null);
      expect((await connector.status()).mode).toBe("oauth");
      await expect(connector.refreshApps(["gmail"])).rejects.toThrow(/temporarily unavailable/);
      await expect(connector.connectApp("gmail")).rejects.toThrow(/temporarily unavailable/);
      account.expired = true;
      expect(await connector.status()).toMatchObject({ mode: null, connected: false, healthStatus: "needs_auth" });
      expect((await connector.refreshApps()).connected).toBe(false);
      await expect(connector.connectApp("gmail")).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("keeps OAuth app status scoped to the requested toolkit with batch and single-toolkit servers", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-toolkit-");
    const deps = {
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: host.mcpOAuth,
      mcpHealth: host.mcpHealth,
    };
    const connector = new ComposioService({
      ...deps,
      fetchImpl: async (url) =>
        String(url).endsWith("/session")
          ? Response.json({ mcp: { url: "https://connect.composio.dev/mcp" } })
          : Response.json({ items: [] }),
    });
    vi.spyOn(host.mcpHealth, "checkOne").mockRejectedValue(new Error("unused"));
    try {
      await connector.connectApiKey({ apiKey: "fixture", companionTarget: "none" });
      const entry = connector.findEntry()!;
      host.repo.write(() =>
        host.repo.saveLibraryEntry({
          ...entry,
          revision: entry.revision + 1,
          resource: {
            kind: "mcp",
            name: "composio",
            server: { transport: "http", url: "https://connect.composio.dev/mcp", bearerTokenEnv: null },
          },
        }),
      );
      vi.spyOn(host.mcpOAuth, "listAccounts").mockReturnValue([
        { id: "test", active: true, label: "test", expiresAt: null, expired: false, endpointMatches: true },
      ]);
      vi.spyOn(host.mcpOAuth, "getAccessToken").mockResolvedValue("fixture");
      for (const batch of [true, false]) {
        const callTool = vi.fn(async () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({ results: { gmail: { status: "ACTIVE" }, slack: { status: "EXPIRED" } } }),
            },
          ],
          isError: false,
          text: "",
        }));
        const scoped = new ComposioService({
          ...deps,
          connectMcpImpl: async () => ({
            serverName: "test",
            protocolVersion: "test",
            listResources: async () => [],
            readResource: async () => "",
            listTools: async () => [
              {
                name: "COMPOSIO_MANAGE_CONNECTIONS",
                description: "test",
                inputSchema: { properties: { [batch ? "toolkits" : "toolkit"]: {} } },
              },
            ],
            callTool,
            close: async () => {},
          }),
        });
        const refreshed = await scoped.refreshApps(["gmail", "slack", "gmail"]);
        expect(callTool).toHaveBeenCalledTimes(batch ? 1 : 2);
        expect(refreshed.toolkits.filter((app) => app.status === "connected").map((app) => app.slug)).toEqual([
          "gmail",
        ]);
      }
    } finally {
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("publishes reviewed OAuth assignments only on completion and preserves the old connection on cancel, conflict or disconnect", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-publication-");
    const service = new McpOAuthService(host.repo, host.vault, undefined, {}, undefined, async (url) =>
      String(url).endsWith("/register")
        ? Response.json({ client_id: "fixture-client" })
        : Response.json({ access_token: "private-token", expires_in: 3600 }),
    );
    const bind = vi.fn();
    const connector = new ComposioService({
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: service,
      mcpHealth: host.mcpHealth,
      bindToCompanion: bind,
    });
    vi.spyOn(service, "discoverMetadata").mockResolvedValue({
      authorizationEndpoint: "https://example.invalid/auth",
      tokenEndpoint: "https://example.invalid/token",
      registrationEndpoint: "https://example.invalid/register",
    });
    const complete = async (flow: { state: string; redirectUri: string }) => {
      const url = new URL(flow.redirectUri);
      url.searchParams.set("code", "example");
      url.searchParams.set("state", flow.state);
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      return response.status;
    };
    try {
      const first = await connector.connectOAuth({ targets: [{ workspaceId: null, executor: "codex" }] });
      expect(connector.findEntry()).toBeNull();
      expect(bind).not.toHaveBeenCalled();
      expect(await complete(first)).toBe(200);
      const before = connector.findEntry()!;
      expect(before.id).toBe(first.entryId);
      expect(bind).toHaveBeenCalledTimes(1);
      const next = await connector.connectOAuth({
        targets: [{ workspaceId: null, executor: "claude" }],
        replaceGlobalTargets: true,
      });
      expect(service.cancelSignIn(next.entryId, next.flowId!)).toBe(true);
      expect(connector.findEntry()).toEqual(before);
      expect((await connector.status()).connected).toBe(true);
      const interrupted = await connector.connectOAuth();
      host.repo.write(() => host.repo.saveLibraryEntry({ ...before, revision: before.revision + 1, disabled: true }));
      expect(await complete(interrupted)).toBe(410);
      expect(service.listAccounts(before.id)).toHaveLength(1);
      expect(connector.findEntry()?.disabled).toBe(true);
      const pending = await connector.connectOAuth();
      await connector.disconnect();
      expect(service.signInStatus(pending.entryId, pending.flowId!)?.state).toBe("cancelled");
      expect(bind).toHaveBeenCalledTimes(1);
      expect((await connector.status()).connected).toBe(false);
      const broken = await connector.connectOAuth();
      bind.mockImplementationOnce(() => {
        throw new Error("publication failed");
      });
      expect(await complete(broken)).toBe(500);
      expect(service.listAccounts(before.id)).toEqual([]);
      expect(connector.findEntry()?.disabled).toBe(true);
    } finally {
      service.closeAll();
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("rejects duplicate callbacks and never publishes a token returned after cancellation", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-cancel-");
    const response = deferred<Response>();
    let exchanges = 0;
    const service = new McpOAuthService(host.repo, host.vault, undefined, {}, undefined, async (url) => {
      if (String(url).endsWith("/register")) return Response.json({ client_id: "fixture-client" });
      exchanges++;
      // Model a provider that finishes the exchange even after the caller aborts.
      return response.promise;
    });
    const bind = vi.fn();
    const connector = new ComposioService({
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: service,
      mcpHealth: host.mcpHealth,
      bindToCompanion: bind,
    });
    const discovery = vi.spyOn(service, "discoverMetadata").mockResolvedValue({
      authorizationEndpoint: "https://example.invalid/auth",
      tokenEndpoint: "https://example.invalid/token",
      registrationEndpoint: "https://example.invalid/register",
    });
    try {
      const flow = await connector.connectOAuth();
      const url = new URL(flow.redirectUri);
      url.searchParams.set("code", "example");
      url.searchParams.set("state", flow.state);
      const callback = () => fetch(url, { signal: AbortSignal.timeout(5000) });
      const pending = callback();
      await vi.waitFor(() => expect(exchanges).toBe(1));
      expect((await callback()).status).toBe(410);
      expect(service.cancelSignIn(flow.entryId, flow.flowId!)).toBe(true);
      response.resolve(Response.json({ access_token: "late-token", expires_in: 3600 }));
      expect((await pending).status).toBe(410);
      expect(service.signInStatus(flow.entryId, flow.flowId!)?.state).toBe("cancelled");
      expect(exchanges).toBe(1);
      expect(service.listAccounts(flow.entryId)).toEqual([]);
      expect(connector.findEntry()).toBeNull();
      expect(bind).not.toHaveBeenCalled();
    } finally {
      response.resolve(new Response(null, { status: 503 }));
      discovery.mockRestore();
      service.closeAll();
      await cleanup();
    }
  });

  it("renews a rejected OAuth token once and distinguishes a temporary outage from revoked access", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-recovery-");
    let mode = "renew";
    let rotations = 0;
    let calls = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/register")) return Response.json({ client_id: "fixture-client" });
      if (String(url).endsWith("/token")) {
        const refresh = String(init?.body).includes("grant_type=refresh_token");
        if (refresh) {
          rotations++;
          if (mode === "offline") return new Response("private upstream", { status: 503 });
          if (mode === "revoked") return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return Response.json({
          access_token: refresh ? "renewed" : "initial",
          refresh_token: "private",
          expires_in: 3600,
        });
      }
      const auth = new Headers(init?.headers).get("Authorization");
      if (mode !== "renew" || auth !== "Bearer renewed") return new Response("private upstream", { status: 401 });
      const { method, id } = JSON.parse(String(init?.body));
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      if (method === "tools/call") calls++;
      return Response.json({
        jsonrpc: "2.0",
        id,
        result:
          method === "tools/list"
            ? { tools: [{ name: "COMPOSIO_MANAGE_CONNECTIONS", inputSchema: { properties: { toolkit: {} } } }] }
            : { content: [{ type: "text", text: '{"gmail":{"status":"ACTIVE"}}' }] },
      });
    };
    let now = Date.now();
    const oauth = new McpOAuthService(host.repo, host.vault, () => now, {}, undefined, fetchImpl);
    vi.spyOn(oauth, "discoverMetadata").mockResolvedValue({
      authorizationEndpoint: "https://example.invalid/auth",
      tokenEndpoint: "https://example.invalid/token",
      registrationEndpoint: "https://example.invalid/register",
    });
    const deps = {
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: oauth,
      mcpHealth: host.mcpHealth,
      fetchImpl,
    };
    const connector = new ComposioService(deps);
    try {
      const flow = await connector.connectOAuth({ companionTarget: "none" });
      const callback = new URL(flow.redirectUri);
      callback.searchParams.set("state", flow.state);
      callback.searchParams.set("code", "fixture");
      const response = await fetch(callback, { signal: AbortSignal.timeout(5000) });
      await response.body?.cancel();
      expect(response.ok).toBe(true);
      expect((await connector.connectApp("gmail")).status).toBe("connected");
      expect([rotations, calls]).toEqual([1, 1]);
      mode = "offline";
      await expect(connector.refreshApps(["gmail"])).rejects.toThrow(/503/);
      expect(await connector.status()).toMatchObject({ connected: true, connectedCount: 1 });
      now += 3_601_000;
      const request = new Request("http://localhost/mcp");
      const outage = await oauth.proxyRequest(flow.entryId, request, {});
      expect(outage.status).toBe(503);
      expect(await outage.text()).toBe("");
      expect(oauth.listAccounts(flow.entryId)[0]?.expired).toBe(false);
      now -= 3_601_000;
      mode = "revoked";
      await expect(connector.refreshApps(["gmail"])).rejects.toThrow(/sign in again/i);
      expect((await oauth.proxyRequest(flow.entryId, request, {})).status).toBe(401);
      expect([rotations, calls]).toEqual([4, 1]);
      expect(oauth.listAccounts(flow.entryId)[0]?.expired).toBe(true);
      expect(await new ComposioService(deps).status()).toMatchObject({
        connected: false,
        connectedCount: 0,
        healthStatus: "needs_auth",
        toolCount: 0,
      });
    } finally {
      oauth.closeAll();
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("rejects unverifiable keys and discards delayed toolkit reads after disconnect", async () => {
    const { host, cleanup } = makeIsolatedHost("connector-stale-");
    const waiting = deferred<Response>(),
      pending = deferred<void>();
    const initial = host.vault.list().length;
    let mode = "offline";
    let rejected = 0;
    const fetchImpl: typeof fetch = async (url) => {
      if (mode === "offline") return new Response("private upstream", { status: 503 });
      if (mode === "revoked") {
        rejected++;
        return new Response("private upstream", { status: 401 });
      }
      if (String(url).endsWith("/session")) return Response.json({ mcp: { url: "https://connect.composio.dev/mcp" } });
      if (mode === "waiting") {
        pending.resolve();
        return waiting.promise;
      }
      return Response.json({ items: [{ status: "ACTIVE", toolkit: { slug: "gmail" } }] });
    };
    const connector = new ComposioService({
      repo: host.repo,
      vault: host.vault,
      hostId: host.hostId,
      mcpOAuth: host.mcpOAuth,
      mcpHealth: host.mcpHealth,
      fetchImpl,
    });
    vi.spyOn(host.mcpHealth, "checkOne").mockRejectedValue(new Error("unused"));
    try {
      await expect(connector.connectApiKey({ apiKey: "fixture" })).rejects.toThrow(/could not verify/);
      expect(host.vault.list()).toHaveLength(initial);
      expect(connector.findEntry()).toBeNull();
      mode = "ok";
      const result = await connector.connectApiKey({
        apiKey: "fixture",
        userId: "fixture-user",
        companionTarget: "none",
      });
      expect(result.connectedCount).toBe(1);
      mode = "offline";
      await expect(connector.refreshApps()).rejects.toThrow(/^Composio refresh failed \(HTTP 503\)$/);
      expect((await connector.status()).connectedCount).toBe(1);
      mode = "revoked";
      await expect(connector.connectApp("slack")).rejects.toThrow(/Sign in again/);
      expect(rejected).toBe(1);
      expect(await connector.status()).toMatchObject({
        connected: false,
        connectedCount: 0,
        healthStatus: "needs_auth",
      });
      await expect(connector.refreshApps()).rejects.toThrow(/Sign in again/);
      expect(await connector.status()).toMatchObject({
        connected: false,
        healthStatus: "needs_auth",
        connectedCount: 0,
      });
      mode = "ok";
      expect((await connector.refreshApps()).connectedCount).toBe(1);
      const entry = connector.findEntry()!;
      host.repo.write(() => host.repo.saveLibraryEntry({ ...entry, offHere: true }));
      const paused = await connector.status();
      expect(paused).toMatchObject({ offHere: true, disabled: false, connected: false });
      expect(paused.toolkits.some((item) => item.status === "connected")).toBe(false);
      host.repo.write(() => host.repo.saveLibraryEntry(entry));
      mode = "waiting";
      const late = connector.refreshApps();
      await pending.promise;
      await connector.disconnect();
      waiting.resolve(Response.json({ items: [{ status: "ACTIVE", toolkit: { slug: "slack" } }] }));
      await expect(late).rejects.toThrow(/Connector changed/);
      expect((await connector.status()).connectedCount).toBe(0);
    } finally {
      vi.restoreAllMocks();
      await cleanup();
    }
  });

  it("supports API key validation, Vault storage without plaintext, app Connect Link, refresh, Companion binding, and disconnect", async () => {
    const { host, app, headers, cleanup } = makeIsolatedHost("ramulus-composio-");
    try {
      const primaryCompanionId = host.snapshot().primaryCompanionId!;
      const connectedApps = new Set<string>(["gmail"]);

      const mockFetch = (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const key = (init?.headers as Record<string, string> | undefined)?.["x-api-key"];
        if (key === "bad_key") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        if (url.endsWith("/api/v3.1/tool_router/session") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              session_id: "sess_test_1",
              mcp: { url: "https://connect.composio.dev/tool-router/sess_test_1/mcp" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/v3.1/tool_router/session/sess_test_1/link")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { toolkit?: string };
          return new Response(
            JSON.stringify({
              redirect_url: `https://connect.composio.dev/link/lk_${payload.toolkit ?? "app"}`,
              status: "INITIATED",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/v3/connected_accounts")) {
          const parsedUrl = new URL(url);
          const filterSlug = parsedUrl.searchParams.get("toolkit_slugs")?.toLowerCase();
          const slugs = [...connectedApps].filter((s) => !filterSlug || s === filterSlug);
          const items = slugs.map((slug) => ({
            id: `ca_${slug}`,
            status: "ACTIVE",
            toolkit: { slug },
          }));
          return new Response(JSON.stringify({ items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const svc = new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        defaultTargets: () => [{ workspaceId: null, executor: "claude", mode: "enable" }],
        bindToCompanion: (entryId, companionId, target) =>
          host.companion.registry.bindLibraryEntry(entryId, companionId, target),
        fetchImpl: mockFetch,
      });

      // 1. Initially disconnected with all popular toolkits
      const initial = await svc.status();
      expect(initial.connected).toBe(false);
      expect(initial.toolkits.length).toBe(COMPOSIO_POPULAR_TOOLKITS.length);

      // 2. Rejects invalid API key cleanly
      await expect(svc.connectApiKey({ apiKey: "bad_key" })).rejects.toThrow(/Invalid Composio API key/i);

      // 3. Connects with valid API key -> stored in SecretVault (never plaintext in LibraryEntry),
      //    auto-applies default Workbench targets AND binds to Companion cleanly
      const connected = await svc.connectApiKey({
        apiKey: "ak_live_super_secret_12345",
        companionId: primaryCompanionId,
        companionTarget: "companion_scoped",
      });
      expect(connected.connected).toBe(true);
      expect(connected.mode).toBe("api_key");
      expect(connected.connectedCount).toBe(1);
      expect(connected.toolkits.find((t) => t.slug === "gmail")?.status).toBe("connected");

      const entry = svc.findEntry()!;
      expect(entry).toBeTruthy();
      expect(JSON.stringify(entry)).not.toContain("ak_live_super_secret_12345");
      expect(entry.targets.some((t) => t.executor === "claude" && t.mode === "enable")).toBe(true);
      expect(entry.resource.kind === "mcp" && entry.resource.server.transport === "http").toBe(true);
      if (entry.resource.kind === "mcp" && entry.resource.server.transport === "http") {
        expect(entry.resource.server.headers?.[0]?.credentialId).toBeTruthy();
      }
      expect(
        host.companion
          .getCompanion(primaryCompanionId)!
          .libraryBindings.some((b) => b.entryId === entry.id && b.mode === "enable"),
      ).toBe(true);

      // 4. Connect Slack -> generates Connect Link URL
      const slackRes = await svc.connectApp("slack");
      expect(slackRes.status).toBe("pending");
      expect(slackRes.redirectUrl).toBe("https://connect.composio.dev/link/lk_slack");

      // 5. Simulate user completing Slack OAuth -> refreshApps reflects active status
      connectedApps.add("slack");
      const refreshed = await svc.refreshApps(["slack"]);
      expect(refreshed.connectedCount).toBe(2);
      expect(refreshed.toolkits.find((t) => t.slug === "slack")?.status).toBe("connected");

      // 5b. Restart resilience: a fresh ComposioService hydrated from the same SecretVault remembers connected apps!
      const restartedSvc = new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        fetchImpl: mockFetch,
      });
      const afterRestart = await restartedSvc.status();
      expect(afterRestart.connected).toBe(true);
      expect(afterRestart.connectedCount).toBe(2);
      expect(afterRestart.toolkits.find((t) => t.slug === "gmail")?.status).toBe("connected");
      expect(afterRestart.toolkits.find((t) => t.slug === "slack")?.status).toBe("connected");

      // 6. Verify HTTP status route returns current state
      const httpRes = await app.request(Routes.libraryComposioStatus, { headers });
      expect(httpRes.status).toBe(200);
      const httpStatus = (await httpRes.json()) as { connected: boolean; mode: string | null };
      expect(httpStatus.connected).toBe(true);
      expect(httpStatus.mode).toBe("api_key");

      // 7. Disconnect clears session and persisted toolkit cache
      const disconnected = await svc.disconnect();
      expect(disconnected.connected).toBe(false);
      expect(disconnected.connectedCount).toBe(0);
      const afterDisconnectRestart = await new ComposioService({
        repo: host.repo,
        vault: host.vault,
        mcpOAuth: host.mcpOAuth,
        mcpHealth: host.mcpHealth,
        hostId: host.hostId,
        fetchImpl: mockFetch,
      }).status();
      expect(afterDisconnectRestart.connectedCount).toBe(0);

      // 8. Connecting from Library (no companionTarget specified) auto-binds host_shared so all Companions get Composio immediately
      await svc.connectApiKey({ apiKey: "ak_live_super_secret_12345" });
      await svc.connectApiKey({
        apiKey: "ak_live_super_secret_12345",
        targets: [{ executor: "codex", workspaceId: null }],
        replaceGlobalTargets: true,
      });
      expect(
        svc
          .findEntry()
          ?.targets.filter((t) => t.workspaceId === null)
          .map((t) => t.executor),
      ).toEqual(["codex"]);
      await svc.connectApiKey({ apiKey: "ak_live_super_secret_12345", targets: [], replaceGlobalTargets: true });
      expect(svc.findEntry()?.targets.filter((t) => t.workspaceId === null)).toEqual([]);
      const defaults = host.snapshot().companionDefaults;
      expect(defaults?.libraryBindings.some((b) => b.entryId === entry.id && b.mode === "enable")).toBe(true);
    } finally {
      await cleanup();
    }
  });
});
