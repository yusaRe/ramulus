import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import {
  type CommandOf,
  type DeviceGrant,
  deviceProofPayload,
  HostAccessRoutes,
  type HostInvitation,
  type HostProof,
  type HostRoute,
  lanRoutesPayload,
  type Receipt,
  type RedeemInvite,
  type Snapshot,
} from "@ramulus/core";
import { afterEach, expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import type { HostConfig } from "../config.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function config(): HostConfig {
  const home = mkdtempSync(join(tmpdir(), "ramulus-device-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dataDir: join(home, "host"),
    personalDir: join(home, "personal"),
    host: "127.0.0.1",
    port: 0,
    webDist: null,
    hostName: "Device test Host",
  };
}

async function start(config: HostConfig, routes: HostRoute[] = [{ kind: "lan", origin: "https://host.invalid" }]) {
  const host = createHost(config, { adapters: [], routes });
  const server = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  const url = `http://127.0.0.1:${address.port}`;
  const stop = async () => {
    if (!server.listening) return;
    server.close();
    server.closeAllConnections();
    await once(server, "close");
    await host.close();
  };
  cleanup.push(stop);
  const operator = { authorization: `Ramulus-Host ${host.token}`, "content-type": "application/json" };
  const get = (path: string, headers: Record<string, string>) =>
    fetch(url + path, { headers, signal: AbortSignal.timeout(5000) });
  const post = (path: string, body: unknown, headers: Record<string, string> = operator) =>
    fetch(url + path, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  return { host, url, stop, operator, get, post };
}

async function prepare(invite: HostInvitation, name: string): Promise<RedeemInvite> {
  const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  if (!("publicKey" in key)) throw new Error("Expected an asymmetric key");
  const input = {
    id: invite.id,
    code: invite.code,
    name,
    deviceToken: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"),
    devicePublicKey: Buffer.from(await crypto.subtle.exportKey("spki", key.publicKey)).toString("base64url"),
  };
  return {
    ...input,
    proof: Buffer.from(
      await crypto.subtle.sign("Ed25519", key.privateKey, deviceProofPayload(invite.hostId, input)),
    ).toString("base64url"),
  };
}

it("binds invitations, projections and durable receipts to the original device across a Host restart", async () => {
  const cfg = config();
  const a = await start(cfg);
  const allowed = join(cfg.home, "allowed");
  const outside = join(cfg.home, "outside");
  mkdirSync(allowed);
  mkdirSync(outside);
  writeFileSync(join(outside, "private.txt"), "private");
  const allowedInvite = await a.post(HostAccessRoutes.invitations, {
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate", "admin"],
  });
  expect(allowedInvite.status).toBe(200);
  const invite = (await allowedInvite.json()) as HostInvitation;
  const original = await prepare(invite, "Allowed device");
  const first = await a.post(HostAccessRoutes.redeem, original, { "content-type": "application/json" });
  expect(first.status).toBe(200);
  const grant = (await first.json()) as DeviceGrant;
  expect(grant.scope).toBe("full");
  const auth = {
    "content-type": "application/json",
    authorization: `Ramulus-Device ${original.deviceToken}`,
    "x-ramulus-host": invite.hostId,
    "x-ramulus-epoch": invite.dataEpoch,
  };
  expect(await (await a.post(HostAccessRoutes.redeem, original)).json()).toEqual(grant);
  expect((await a.post(HostAccessRoutes.redeem, await prepare(invite, "Second device"))).status).toBe(401);
  expect((await a.post(HostAccessRoutes.preview, { id: invite.id, code: invite.code })).status).toBe(401);
  expect((await a.get(HostAccessRoutes.session, auth)).status).toBe(204);
  expect((await a.get(HostAccessRoutes.session, { ...auth, "x-ramulus-epoch": "another-epoch" })).status).toBe(409);
  const hidden = await executeCommand(a.host, {
    type: "workspace.add",
    commandId: "hidden",
    path: outside,
    projectId: null,
    name: "Hidden",
  });
  const hiddenId = hidden.result?.workspaceId;
  expect(hiddenId).toBeTruthy();
  const add: CommandOf<"workspace.add"> = {
    type: "workspace.add",
    commandId: "original-registration",
    path: allowed,
    projectId: null,
    name: "Visible",
  };
  const response = await a.post("/api/commands", add, auth);
  expect(response.status).toBe(200);
  const receipt = (await response.json()) as Receipt;
  const workspaceId = receipt.result?.workspaceId;
  expect(workspaceId).toBeTruthy();
  expect(await (await a.post("/api/commands", { ...add, name: "Different input" }, auth)).json()).toMatchObject({
    status: "rejected",
    error: { code: "command_conflict" },
  });

  // Also verify selected_workspaces fencing: only the selected workspace is visible in snapshot, file reads, and SSE
  const scopedInviteRes = await a.post(HostAccessRoutes.invitations, {
    scope: "selected_workspaces",
    workspaceIds: [workspaceId],
    capabilities: ["read"],
  });
  expect(scopedInviteRes.status).toBe(200);
  const scopedInvite = (await scopedInviteRes.json()) as HostInvitation;
  const scopedOriginal = await prepare(scopedInvite, "Scoped device");
  const scopedRedeem = await a.post(HostAccessRoutes.redeem, scopedOriginal, { "content-type": "application/json" });
  expect(scopedRedeem.status).toBe(200);
  const scopedAuth = {
    "content-type": "application/json",
    authorization: `Ramulus-Device ${scopedOriginal.deviceToken}`,
    "x-ramulus-host": scopedInvite.hostId,
    "x-ramulus-epoch": scopedInvite.dataEpoch,
  };
  const snapshot = (await (await a.get("/api/snapshot", scopedAuth)).json()) as Snapshot;
  expect(snapshot.workspaces.map((row) => row.id)).toEqual([workspaceId]);
  expect((await a.get(`/api/workspaces/${hiddenId}/file?path=private.txt`, scopedAuth)).status).toBe(404);
  const modelEffort = { executor: "opencode", model: "m" };
  expect((await a.post(`/api/workspaces/${hiddenId}/model-effort-options`, modelEffort, scopedAuth)).status).toBe(404);
  expect((await a.post(`/api/workspaces/${workspaceId}/model-effort-options`, modelEffort, scopedAuth)).status).toBe(
    403,
  );
  expect((await a.get(HostAccessRoutes.receipt("hidden"), auth)).status).toBe(404);
  const event = await a.get("/api/events?since=0", scopedAuth);
  const reader = event.body?.getReader();
  expect(reader).toBeTruthy();
  let seen = "";
  while (!seen.includes(": connected")) {
    const frame = await reader?.read();
    if (!frame || frame.done) throw new Error("Missing initial event replay");
    seen += new TextDecoder().decode(frame.value);
  }
  expect(seen).toMatch(/^id: [0-9]+$/m);
  expect(seen).not.toContain('"name":"Hidden"');
  expect(seen).toContain('"name":"Visible"');
  await reader?.cancel();
  await a.stop();

  const b = await start(cfg);
  expect(b.host.hostId).toBe(a.host.hostId);
  expect(b.host.identity.identity.dataEpoch).toBe(invite.dataEpoch);
  expect(b.host.identity.identity.instanceId).not.toBe(a.host.identity.identity.instanceId);
  expect(await (await b.get(HostAccessRoutes.receipt(add.commandId), auth)).json()).toEqual(receipt);
  expect(b.host.snapshot().workspaces.filter((row) => row.id === workspaceId)).toHaveLength(1);
  const replacement = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  expect((await b.post(HostAccessRoutes.rotate, { token: replacement }, auth)).status).toBe(204);
  expect((await b.get(HostAccessRoutes.session, auth)).status).toBe(401);
  const rotated = { ...auth, authorization: `Ramulus-Device ${replacement}` };
  expect(await (await b.get(HostAccessRoutes.receipt(add.commandId), rotated)).json()).toEqual(receipt);
  rmSync(allowed, { recursive: true });
  symlinkSync(outside, allowed);
  expect((await b.get(`/api/workspaces/${workspaceId}/file?path=private.txt`, rotated)).status).toBe(404);

  const subscription = await b.get(`/api/events?since=${b.host.repo.lastSeq()}`, rotated);
  const live = subscription.body?.getReader();
  expect(await live?.read()).toMatchObject({ done: false });
  expect((await fetch(b.url + HostAccessRoutes.device(grant.id), { method: "DELETE", headers: b.operator })).ok).toBe(
    true,
  );
  expect(await live?.read()).toMatchObject({ done: true });
  expect((await b.get(HostAccessRoutes.receipt(add.commandId), rotated)).status).toBe(401);
  expect((await b.post("/api/commands", add, rotated)).status).toBe(401);
});

it("supports full, all_workspaces, and selected_workspaces device grants across Host restarts", async () => {
  const cfg = config();
  const a = await start(cfg);
  const existingDir = join(cfg.home, "existing-ws");
  const laterDir = join(cfg.home, "later-ws");
  const unregisteredDir = join(cfg.home, "unregistered-ws");
  mkdirSync(existingDir);
  mkdirSync(laterDir);
  mkdirSync(unregisteredDir);
  writeFileSync(join(existingDir, "a.txt"), "alpha");
  writeFileSync(join(laterDir, "b.txt"), "beta");

  const existingAdded = await executeCommand(a.host, {
    type: "workspace.add",
    commandId: "ws-existing",
    path: existingDir,
    projectId: null,
    name: "Existing",
  });
  const existingWsId = existingAdded.result?.workspaceId;
  expect(existingWsId).toBeTruthy();

  // Issue an all_workspaces invitation without specifying workspaceIds
  const inviteRes = await a.post(HostAccessRoutes.invitations, {
    scope: "all_workspaces",
    workspaceIds: [],
    capabilities: ["read", "operate"],
  });
  expect(inviteRes.status).toBe(200);
  const invite = (await inviteRes.json()) as HostInvitation;

  // Preview reflects scope: "all_workspaces"
  const previewRes = await a.post(HostAccessRoutes.preview, { id: invite.id, code: invite.code });
  expect(previewRes.status).toBe(200);
  expect(await previewRes.json()).toMatchObject({ scope: "all_workspaces", workspaceIds: [] });

  // Redeem and confirm existing workspaces are visible
  const redeemedInput = await prepare(invite, "iPhone 16 Pro");
  const redeemRes = await a.post(HostAccessRoutes.redeem, redeemedInput, { "content-type": "application/json" });
  expect(redeemRes.status).toBe(200);
  const grant = (await redeemRes.json()) as DeviceGrant;
  expect(grant.scope).toBe("all_workspaces");

  const auth = {
    "content-type": "application/json",
    authorization: `Ramulus-Device ${redeemedInput.deviceToken}`,
    "x-ramulus-host": invite.hostId,
    "x-ramulus-epoch": invite.dataEpoch,
  };
  const snap1 = (await (await a.get("/api/snapshot", auth)).json()) as Snapshot;
  expect(snap1.workspaces.map((ws) => ws.id)).toContain(existingWsId);
  expect((await a.get(`/api/workspaces/${existingWsId}/file?path=a.txt`, auth)).status).toBe(200);

  // Adding a brand-new workspace later becomes visible automatically to the all_workspaces grant
  const laterAdded = await executeCommand(a.host, {
    type: "workspace.add",
    commandId: "ws-later",
    path: laterDir,
    projectId: null,
    name: "Later",
  });
  const laterWsId = laterAdded.result?.workspaceId;
  expect(laterWsId).toBeTruthy();
  const snap2 = (await (await a.get("/api/snapshot", auth)).json()) as Snapshot;
  expect(snap2.workspaces.map((ws) => ws.id)).toContain(laterWsId);
  expect((await a.get(`/api/workspaces/${laterWsId}/file?path=b.txt`, auth)).status).toBe(200);

  // Security fence: all_workspaces cannot register arbitrary disk folders
  const registerAttempt = await a.post(
    "/api/commands",
    {
      type: "workspace.add",
      commandId: "ws-unauth-register",
      path: unregisteredDir,
      projectId: null,
      name: "Unregistered",
    },
    auth,
  );
  expect(registerAttempt.status).toBe(403);

  // Admin capability requires scope: "full" (rejected for all_workspaces and selected_workspaces)
  const badRegisterAll = await a.post(HostAccessRoutes.invitations, {
    scope: "all_workspaces",
    workspaceIds: [],
    capabilities: ["read", "admin"],
  });
  expect(badRegisterAll.status).toBe(400);
  const badRegisterSelected = await a.post(HostAccessRoutes.invitations, {
    scope: "selected_workspaces",
    workspaceIds: [existingWsId],
    capabilities: ["read", "admin"],
  });
  expect(badRegisterSelected.status).toBe(400);
  const badEmptySelected = await a.post(HostAccessRoutes.invitations, {
    scope: "selected_workspaces",
    workspaceIds: [],
    capabilities: ["read"],
  });
  expect(badEmptySelected.status).toBe(400);

  // Persists across Host restart
  await a.stop();
  const b = await start(cfg);
  const snapAfterRestart = (await (await b.get("/api/snapshot", auth)).json()) as Snapshot;
  expect(snapAfterRestart.workspaces.map((ws) => ws.id)).toContain(laterWsId);
  expect((await (await b.get(HostAccessRoutes.devices, b.operator)).json()) as DeviceGrant[]).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: grant.id, scope: "all_workspaces" })]),
  );
});

it("short-code claim exchanges an 8-char code for the signed invitation, burns after redeem, and rate-limits guesses", async () => {
  const cfg = config();
  const a = await start(cfg);

  const inviteRes = await a.post(HostAccessRoutes.invitations, {
    scope: "full",
    workspaceIds: [],
    capabilities: ["read", "operate", "dispatch"],
    relay: false,
  });
  expect(inviteRes.status).toBe(200);
  const issued = (await inviteRes.json()) as HostInvitation;
  expect(issued.shortCode).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);

  // Claim works with lowercase and omitted hyphen (Crockford normalization)
  const looseCode = issued.shortCode!.replace("-", "").toLowerCase();
  const claimRes = await a.post(
    HostAccessRoutes.claim,
    { shortCode: looseCode },
    { "content-type": "application/json" },
  );
  expect(claimRes.status).toBe(200);
  const claimed = (await claimRes.json()) as HostInvitation;
  expect(claimed.id).toBe(issued.id);
  expect(claimed.code).toBe(issued.code);
  expect(claimed.publicKey).toBe(issued.publicKey);
  expect(claimed.shortCode).toBeUndefined();

  // Claimed invitation completes preview + Ed25519 redemption cleanly
  const previewRes = await a.post(
    HostAccessRoutes.preview,
    { id: claimed.id, code: claimed.code },
    { "content-type": "application/json" },
  );
  expect(previewRes.status).toBe(200);
  const redeemRes = await a.post(HostAccessRoutes.redeem, await prepare(claimed, "MacBook Pro"), {
    "content-type": "application/json",
  });
  expect(redeemRes.status).toBe(200);

  // Once redeemed, the short code is immediately burned and rejected
  const burnedRes = await a.post(
    HostAccessRoutes.claim,
    { shortCode: issued.shortCode },
    { "content-type": "application/json" },
  );
  expect(burnedRes.status).toBe(401);

  // Repeated invalid short-code attempts hit the sliding-window rate limiter (429)
  let sawRateLimit = false;
  for (let i = 0; i < 8; i++) {
    const res = await a.post(
      HostAccessRoutes.claim,
      { shortCode: `AAAA-222${i}` },
      { "content-type": "application/json" },
    );
    if (res.status === 429) {
      sawRateLimit = true;
      break;
    }
  }
  expect(sawRateLimit).toBe(true);
});

it("invitation claim/preview/redeem allow remote Web CORS preflight while invitation creation stays operator-only", async () => {
  const a = await start(config());
  const remoteOrigin = "https://ramulus.app";

  for (const path of [HostAccessRoutes.claim, HostAccessRoutes.preview, HostAccessRoutes.redeem]) {
    const preflight = await fetch(`${a.url}${path}`, {
      method: "OPTIONS",
      headers: {
        origin: remoteOrigin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  }

  // Operator-only invitation creation must NOT expose CORS to remote origins
  const createPreflight = await fetch(`${a.url}${HostAccessRoutes.invitations}`, {
    method: "OPTIONS",
    headers: {
      origin: remoteOrigin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    },
  });
  expect(createPreflight.status).toBe(204);
  expect(createPreflight.headers.get("access-control-allow-origin")).toBeNull();
});
it("signs current LAN addresses only for authorized devices and distinguishes withdrawal from listener startup", async () => {
  const a = await start(config(), [{ kind: "tailscale", origin: "https://studio.example.ts.net" }]);
  const pair = async () => {
    const invite = (await (
      await a.post(HostAccessRoutes.invitations, {
        scope: "all_workspaces",
        workspaceIds: [],
        capabilities: ["read"],
      })
    ).json()) as HostInvitation;
    const device = await prepare(invite, "Tablet");
    const grant = (await (await a.post(HostAccessRoutes.redeem, device)).json()) as DeviceGrant;
    return { grant, auth: { authorization: `Ramulus-Device ${device.deviceToken}` } };
  };
  const old = await pair();
  expect(old.grant.paths).toEqual(["tailscale"]);
  const origin = "http://192.168.1.42:4317";
  await a.host.remoteAccess.update({ lanOrigin: origin });
  const { grant, auth } = await pair();
  expect(grant.paths).toContain("lan");
  const path = `${HostAccessRoutes.proof}?nonce=${"n".repeat(43)}`;
  const proof = async (headers: Record<string, string>) =>
    (await (await a.get(`${path}&routes=1`, headers)).json()) as HostProof;
  expect(await (await a.get(path, auth)).json()).not.toHaveProperty("lan");
  for (const headers of [{}, old.auth, { ...auth, "x-ramulus-epoch": "wrong" }]) {
    expect(await proof(headers)).not.toHaveProperty("lan");
  }
  const result = await proof(auth);
  expect(result.lan?.origins).toEqual([origin]);
  const key = await crypto.subtle.importKey("spki", Buffer.from(result.publicKey, "base64url"), "Ed25519", false, [
    "verify",
  ]);
  expect(
    await crypto.subtle.verify(
      "Ed25519",
      key,
      Buffer.from(result.lan!.signature, "base64url"),
      lanRoutesPayload(result, result.nonce, grant.id, [origin]),
    ),
  ).toBe(true);
  await a.host.remoteAccess.update({ lanEnabled: true, lanOrigin: null });
  expect(await proof(auth)).not.toHaveProperty("lan");
  await a.host.remoteAccess.update({ lanEnabled: false });
  expect((await proof(auth)).lan?.origins).toBeNull();
  a.host.devices.revoke(grant.id);
  expect(await proof(auth)).not.toHaveProperty("lan");
});

it("lets an operator add Tailscale to a live invitation without issuing a new credential", async () => {
  const cfg = config();
  const a = await start(cfg);
  const invite = (await (
    await a.post(HostAccessRoutes.invitations, {
      scope: "all_workspaces",
      workspaceIds: [],
      capabilities: ["read"],
    })
  ).json()) as HostInvitation;
  const device = await prepare(invite, "Tablet");
  const grant = (await (await a.post(HostAccessRoutes.redeem, device)).json()) as DeviceGrant;
  expect(grant.paths).toEqual(["lan"]);
  const auth = { authorization: `Ramulus-Device ${device.deviceToken}` };
  const path = `${HostAccessRoutes.proof}?nonce=${"n".repeat(43)}&routes=1`;
  const approve = (headers: Record<string, string>) =>
    fetch(a.url + HostAccessRoutes.device(grant.id), {
      method: "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ capabilities: ["read"], addTailscale: true }),
    });
  expect((await approve(a.operator)).status).toBe(409);
  const origin = "https://studio.example.ts.net:8443";
  await a.host.remoteAccess.update({ tailscaleOrigin: origin });
  expect(await (await a.get(path, auth)).json()).not.toHaveProperty("tailscale");
  expect((await approve(auth)).ok).toBe(false);
  expect(await (await a.get(HostAccessRoutes.devices, a.operator)).json()).toMatchObject([
    { id: grant.id, canAddTailscale: true },
  ]);
  let closed = false;
  const unwatch = a.host.devices.watch(grant, () => {
    closed = true;
  });
  expect(await (await approve(a.operator)).json()).toMatchObject({
    id: grant.id,
    paths: ["lan", "tailscale"],
    capabilities: ["read"],
    scope: grant.scope,
  });
  expect(closed).toBe(false);
  a.host.devices.updateGrant(grant.id, { capabilities: ["read", "operate"], addTailscale: true });
  expect(closed).toBe(true);
  unwatch();
  expect(await (await a.get(path, {})).json()).not.toHaveProperty("tailscale");
  expect(await (await a.get(path, { ...auth, "x-ramulus-epoch": "stale" })).json()).not.toHaveProperty("tailscale");
  expect(await (await a.get(path, auth)).json()).toMatchObject({ sessionOk: true, tailscale: { origin } });
  await a.stop();
  const b = await start(cfg);
  expect(await (await b.get(path, auth)).json()).toMatchObject({ sessionOk: true, tailscale: { origin } });
  expect(b.host.devices.list()).toHaveLength(1);
  b.host.devices.revoke(grant.id);
  expect(await (await b.get(path, auth)).json()).not.toHaveProperty("tailscale");
});
