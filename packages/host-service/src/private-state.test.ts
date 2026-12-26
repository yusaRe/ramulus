import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createLocalHostControl } from "./client.ts";
import { localObservationResponse, observe, requestSupervisor } from "./private-state.ts";

it("authenticates observations without sending the local operator credential to the listener", async () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus-local-observation-"));
  const token = randomUUID();
  const info = {
    hostId: randomUUID(),
    instanceId: randomUUID(),
    version: "0.0.1",
    activeAgents: 1,
    pendingAgents: 0,
  };
  let credential: string | undefined;
  let stale = false;
  let probes = 0;
  const server = createServer((request, response) => {
    probes += 1;
    credential = request.headers.authorization;
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const proof = localObservationResponse(stale ? randomUUID() : url.searchParams.get("nonce"), token, info);
    response.writeHead(proof.status, Object.fromEntries(proof.headers.entries()));
    void proof.text().then((text) => response.end(text));
  });
  try {
    mkdirSync(join(home, "host"));
    writeFileSync(join(home, "host", "token"), token, { mode: 0o600 });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
    const config = { home, baseUrl: `http://127.0.0.1:${address.port}`, entry: "", node: "" };
    expect(await observe(config)).toMatchObject({
      kind: "connected",
      instance: { id: info.instanceId, hostId: info.hostId, managed: false },
    });
    const control = createLocalHostControl("", { RAMULUS_HOME: home, RAMULUS_HOST_URL: config.baseUrl });
    const metadata = { baseUrl: config.baseUrl, token: null };
    expect(await control.connection(false)).toEqual(metadata);
    expect(probes).toBe(1);
    expect(await Promise.all([control.connection(), control.connection()])).toEqual([
      { ...metadata, token },
      { ...metadata, token },
    ]);
    expect(probes).toBe(2);
    // Warm cached connection avoids redundant loopback observation probes until invalidated.
    expect(await control.connection()).toEqual({ ...metadata, token });
    expect(probes).toBe(2);
    stale = true;
    expect(await observe(config)).toMatchObject({ kind: "unconfirmed" });
    control.invalidateConnection();
    expect(await control.connection()).toEqual(metadata);
    expect(credential).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

it("treats a reset during handoff as inconclusive without setting socket priority", async () => {
  const server = createServer((req) => req.socket.destroy());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
  const config = { home: "", baseUrl: `http://127.0.0.1:${address.port}`, entry: "", node: "" };
  // A real EINVAL here escapes the fetch promise on affected Node releases.
  const priority =
    typeof Socket.prototype.setTypeOfService === "function"
      ? vi.spyOn(Socket.prototype, "setTypeOfService").mockReturnThis()
      : undefined;
  try {
    expect(await observe(config, { baseUrl: config.baseUrl, token: "test" })).toMatchObject({
      kind: "unconfirmed",
      reason: "unreachable_timeout",
    });
    if (priority) expect(priority).not.toHaveBeenCalled();
  } finally {
    priority?.mockRestore();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  expect(await observe(config, { baseUrl: config.baseUrl, token: "test" })).toEqual({ kind: "absent" });
});

it("keeps control requests on the discovered origin and bounds the entire response", async () => {
  const token = randomUUID();
  const requests: Array<[string | undefined, string | undefined, string | undefined]> = [];
  const server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    if (req.url === "/redirect") {
      res.writeHead(307, { location: "/unexpected" }).end();
    } else if (req.url === "/stall") {
      res.writeHead(200).write("{");
    } else if (req.url === "/invalid") {
      res.writeHead(409).end(JSON.stringify({ error: "Stale review" }));
    } else {
      res.end(JSON.stringify({ pid: 123 }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const found = { baseUrl, target: baseUrl, pid: 123, token };
    await expect(requestSupervisor(found, "/redirect", {})).rejects.toThrow(/redirect/);
    await expect(requestSupervisor(found, "/invalid", {})).rejects.toThrow("Stale review");
    await expect(requestSupervisor(found, "/status")).resolves.toEqual({ pid: 123 });
    expect(requests).toEqual([
      ["POST", "/redirect", `Bearer ${token}`],
      ["POST", "/invalid", `Bearer ${token}`],
      ["GET", "/status", `Bearer ${token}`],
    ]);
    await expect(requestSupervisor(found, "/stall", undefined, 250)).rejects.toThrow(/abort/i);
    await expect(requestSupervisor({ ...found, baseUrl: "http://example.invalid" }, "/status")).rejects.toThrow(
      /loopback/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("rejects an authenticated observation beyond the UTF-8 byte budget", async () => {
  const token = randomUUID();
  const server = createServer((req, res) => {
    const nonce = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("nonce");
    const reply = localObservationResponse(nonce, token, {
      hostId: randomUUID(),
      instanceId: randomUUID(),
      version: "あ".repeat(1500),
      activeAgents: 0,
      pendingAgents: 0,
    });
    res.writeHead(reply.status, Object.fromEntries(reply.headers.entries()));
    void reply.text().then((text) => res.end(text));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected an IPv4 listen address");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    expect(await observe({ home: "", baseUrl, entry: "", node: "" }, { baseUrl, token })).toMatchObject({
      kind: "unconfirmed",
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
