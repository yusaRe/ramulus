import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import {
  createHostClient,
  defaultRouteFetch,
  inspectHostInvitation,
  prepareDeviceRedemption,
  redeemHostInvitation,
} from "@ramulus/client";
import { HostAccessRoutes, type ManagementDomain, type ManagementRequest, Routes } from "@ramulus/core";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { afterEach, expect, it, vi } from "vitest";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import * as gitClone from "../workspace/git-clone.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function fixture(path = "") {
  const home = mkdtempSync(join(tmpdir(), "trusted-device-"));
  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Test Host",
    },
    {
      adapters: [createControlledAdapter("codex")],
      nativeSyncHome: home,
      env: { HOME: home, PATH: path },
      probeOnStart: false,
      agentSoftware: { env: { HOME: home, PATH: "" }, autoCheckOnStart: false },
    },
  );
  const server = createServer(getRequestListener(createApp(host).fetch, { overrideGlobalObjects: false }));
  cleanup.push(async () => {
    server.closeAllConnections();
    server.close();
    await host.close();
    rmSync(home, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  host.setBoundPort(address.port);
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const operator = createHostClient({ baseUrl, token: host.token, retryDelaysMs: [] });
  const owner = operator.deviceAccess!;
  const capabilities = ["read", "admin", "operate"] as const;
  async function pair() {
    const invitation = await owner.invite({ scope: "full", capabilities: [...capabilities], lanOrigin: baseUrl });
    const inspected = await inspectHostInvitation(invitation, defaultRouteFetch);
    const device = await prepareDeviceRedemption(inspected, "Test tablet");
    const binding = await redeemHostInvitation(invitation, device, defaultRouteFetch);
    const client = createHostClient({ baseUrl, device: binding, retryDelaysMs: [] });
    const id = binding.grant.id;
    const session = randomUUID();
    const enable = async (domains: ManagementDomain[]) => {
      const result = await owner.update!(id, {
        capabilities: [...capabilities],
        management: { domains, expectedRevision: host.devices.liveGrant(id)?.management?.revision ?? null },
      });
      return result.management?.revision ?? "";
    };
    const send = (revision: string, request: ManagementRequest["request"], sessionId: string = session) =>
      client.deviceManagement!({ revision, session: sessionId, request });
    return { client, send, id, enable, binding };
  }
  return { owner, host, baseUrl, pair, ...(await pair()) };
}

it("does not upgrade a full grant, expose the operator API or restore trust on a later promotion", async () => {
  const { host, client, owner, id, send, enable, pair, baseUrl, binding } = await fixture();
  expect((await client.deviceGrant!()).management).toBeNull();
  await expect(send(randomUUID(), { kind: "inventory" })).rejects.toMatchObject({ status: 403 });
  const revision = await enable(["inventory", "defaults"]);
  const other = await pair();
  await expect(other.send(revision, { kind: "inventory" })).rejects.toMatchObject({ status: 403 });
  for (const path of [Routes.libraryNativeInventory, HostAccessRoutes.managementReview(id)]) {
    const response = await fetch(baseUrl + path, {
      method: path === Routes.libraryNativeInventory ? "GET" : "POST",
      headers: {
        authorization: `Ramulus-Device ${binding.token}`,
        "x-ramulus-host": binding.hostId,
        "x-ramulus-epoch": binding.dataEpoch,
        "content-type": "application/json",
      },
    });
    expect(response.status).toBe(403);
  }
  await expect(send(revision, { kind: "preview", task: { kind: "history" } })).rejects.toMatchObject({ status: 403 });
  vi.spyOn(host.nativeSync, "scanNativeInventory").mockResolvedValue({
    scannedAt: 1,
    plugins: [],
    items: [
      {
        name: "demo",
        executor: "codex",
        kind: "skill",
        path: "/private/redacted",
        summary: "hidden",
        meta: { secret: "private" },
        managedByRamulus: true,
        libraryEntryId: null,
      },
    ],
  });
  const view = await send(revision, { kind: "inventory" });
  expect(view.inventory?.items).toEqual([{ name: "demo", executor: "codex", kind: "skill", managed: true }]);
  expect(JSON.stringify(view)).not.toMatch(/private|hidden|redacted/);
  await owner.update!(id, { capabilities: ["read"] });
  await owner.update!(id, { capabilities: ["read", "admin", "operate"] });
  expect(host.devices.liveGrant(id)?.management).toBeNull();
  await expect(send(revision, { kind: "inventory" })).rejects.toMatchObject({ status: 403 });
});

it("binds narrow patches to one session, rejects stale writes and recovers a lost response without replay", async () => {
  const { host, send, enable, owner, id } = await fixture();
  const revision = await enable(["defaults"]);
  const settings = host.repo.librarySettings();
  const task = { kind: "defaults" as const, expected: settings.builtinSkills, value: { enabled: false, disabled: [] } };
  const preview = await send(revision, { kind: "preview", task });
  const apply = { kind: "apply" as const, id: preview.id!, index: 0 };
  await expect(send(revision, apply, randomUUID())).rejects.toMatchObject({ status: 410 });
  const result = await send(revision, apply);
  expect(result.receipt?.result).toBe("completed");
  expect(host.repo.librarySettings()).toEqual({ ...settings, builtinSkills: task.value });
  await expect(send(revision, apply)).rejects.toMatchObject({ status: 410 });
  expect((await send(revision, { ...apply, kind: "receipt" })).receipt).toEqual(result.receipt);
  await expect(send(revision, { kind: "preview", task })).rejects.toMatchObject({ status: 409 });
  const next = { ...task, expected: task.value, value: task.expected };
  const before = await send(revision, { kind: "preview", task: next });
  await owner.reviewManagement!(id, { kind: "end" });
  await expect(send(revision, { ...apply, id: before.id! })).rejects.toMatchObject({ status: 410 });
  const stale = await send(revision, { kind: "preview", task: next });
  await send(revision, { kind: "disable" });
  await expect(send(revision, { ...apply, id: stale.id! })).rejects.toMatchObject({ status: 403 });
  expect(host.repo.librarySettings().builtinSkills).toEqual(task.value);
});

it("rejects a late inventory result after revocation and denies external principals", async () => {
  const { host, send, enable, owner, id, baseUrl } = await fixture();
  const revision = await enable(["inventory"]);
  let started!: () => void;
  let release!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(host.nativeSync, "scanNativeInventory").mockImplementation(async () => {
    started();
    await wait;
    return { scannedAt: 0, plugins: [], items: [] };
  });
  const read = send(revision, { kind: "inventory" });
  await running;
  await owner.revoke(id);
  release();
  await expect(read).rejects.toMatchObject({ status: 403 });
  const raw = await fetch(baseUrl + HostAccessRoutes.management, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${host.token}` },
    body: "{}",
  });
  expect(raw.status).toBe(403);
});

// A synthetic authenticator signs the actual server challenges. This exercises the real verifier,
// including user verification flags and origin binding, without relying on an OS prompt.
function authenticator() {
  const origin = "https://device.example";
  const id = randomBytes(32);
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = pair.publicKey.export({ format: "jwk" });
  const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest();
  const data = (type: string, challenge: unknown) =>
    Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const encode = (value: Uint8Array) => Buffer.from(value).toString("base64url");
  const prefix = { id: encode(id), rawId: encode(id), type: "public-key", clientExtensionResults: {} };
  const rp = sha("device.example");
  let counter = 0;
  return {
    origin,
    register(challenge: unknown) {
      const publicKey = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
          [1, 2],
          [3, -7],
          [-1, 1],
          [-2, Buffer.from(x!, "base64url")],
          [-3, Buffer.from(y!, "base64url")],
        ]),
      );
      const authData = Buffer.concat([
        rp,
        Buffer.from([69, 0, 0, 0, 0]),
        Buffer.alloc(16),
        Buffer.from([0, id.length]),
        id,
        publicKey,
      ]);
      const attestation = isoCBOR.encode(
        new Map<string, string | Map<string, string> | Uint8Array>([
          ["fmt", "none"],
          ["attStmt", new Map<string, string>()],
          ["authData", authData],
        ]),
      );
      return {
        ...prefix,
        response: {
          clientDataJSON: encode(data("webauthn.create", challenge)),
          attestationObject: encode(attestation),
        },
      };
    },
    assert(challenge: unknown, verified = true) {
      const authData = Buffer.concat([rp, Buffer.from([verified ? 5 : 1, 0, 0, 0, ++counter])]);
      const client = data("webauthn.get", challenge);
      const signature = sign("sha256", Buffer.concat([authData, sha(client)]), pair.privateKey);
      return {
        ...prefix,
        response: { clientDataJSON: encode(client), authenticatorData: encode(authData), signature: encode(signature) },
      };
    },
  };
}
it("requires a separately approved passkey, UV and a fresh signed challenge before reindexing", async () => {
  const { host, owner, send, enable, id } = await fixture();
  const key = authenticator();
  const revision = await enable(["history"]);
  const preview = { kind: "preview" as const, task: { kind: "history" as const } };
  await expect(send(revision, preview)).rejects.toMatchObject({ code: "management_enroll" });
  const registration = await send(revision, { kind: "register", origin: key.origin });
  const pending = await send(revision, {
    kind: "enroll",
    id: registration.id!,
    credential: key.register(registration.options?.challenge),
  });
  expect(pending.code).toHaveLength(8);
  const review = await owner.reviewManagement!(id, { kind: "status" });
  expect(review.pending?.id).toBe(pending.id);
  expect(review.code).toBeUndefined();
  await owner.reviewManagement!(id, { kind: "approve", id: pending.id!, code: pending.code! });
  const reindex = vi.spyOn(host.history, "reindex");
  const bad = await send(revision, preview);
  await expect(
    send(revision, { kind: "apply", id: bad.id!, index: 0, credential: key.assert(bad.options?.challenge, false) }),
  ).rejects.toMatchObject({ status: 409 });
  expect(reindex).not.toHaveBeenCalled();
  const good = await send(revision, preview);
  const action = { kind: "apply" as const, id: good.id!, index: 0, credential: key.assert(good.options?.challenge) };
  const applied = await send(revision, action);
  expect(applied.receipt?.result).toBe("completed");
  await expect(send(revision, action)).rejects.toMatchObject({ status: 410 });
  expect(reindex).toHaveBeenCalledTimes(1);
});

async function enroll(f: Awaited<ReturnType<typeof fixture>>, revision: string) {
  const key = authenticator();
  const request = await f.send(revision, { kind: "register", origin: key.origin });
  const pending = await f.send(revision, {
    kind: "enroll",
    id: request.id!,
    credential: key.register(request.options?.challenge),
  });
  return {
    key,
    pending,
    approve: () => f.owner.reviewManagement!(f.id, { kind: "approve", id: pending.id!, code: pending.code! }),
  };
}
it("honors owner dismissal during source discovery and refuses probes before enrollment", async () => {
  const f = await fixture();
  const revision = await f.enable(["install"]);
  const preview = { kind: "preview" as const, task: { kind: "skill" as const, source: "ramulus/demo", name: "demo" } };
  const probe = vi.spyOn(f.host.skillsSource, "probeSource");
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  probe.mockImplementation(async () => {
    await waiting;
    return { commit: "abcd1234", sourceKind: "github", candidates: [{ name: "demo", subpath: "" }] } as Awaited<
      ReturnType<typeof f.host.skillsSource.probeSource>
    >;
  });
  await expect(f.send(revision, preview)).rejects.toMatchObject({ code: "management_enroll" });
  expect(probe).not.toHaveBeenCalled();
  const { approve } = await enroll(f, revision);
  await approve();
  const pending = f.send(revision, preview);
  await vi.waitFor(() => expect(probe).toHaveBeenCalledOnce());
  await f.owner.reviewManagement!(f.id, { kind: "forget" });
  release();
  await expect(pending).rejects.toMatchObject({ status: 410 });
  expect((await f.send(revision, { kind: "status" })).origin).toBeUndefined();
  await expect(f.send(revision, preview)).rejects.toMatchObject({ code: "management_enroll" });
  expect(probe).toHaveBeenCalledOnce();
});
it("binds owner approval to one pending request and enforces mute and a mismatched code", async () => {
  const f = await fixture();
  const revision = await f.enable(["history"]);
  const { pending, key } = await enroll(f, revision);
  await expect(f.send(revision, { kind: "register", origin: key.origin })).rejects.toMatchObject({
    code: "management_busy",
  });
  const wrong = pending.code === "00000000" ? "00000001" : "00000000";
  await expect(
    f.owner.reviewManagement!(f.id, { kind: "approve", code: wrong, id: pending.id! }),
  ).rejects.toMatchObject({ code: "management_mismatch" });
  const next = await enroll(f, revision);
  await f.owner.reviewManagement!(f.id, { kind: "deny", id: next.pending.id!, mute: true });
  await expect(next.approve()).rejects.toMatchObject({ status: 410 });
  await expect(f.send(revision, { kind: "register", origin: key.origin })).rejects.toMatchObject({ status: 403 });
});
it("writes only reviewed instruction files, rechecks each version and never replays the first result", async () => {
  const f = await fixture();
  const revision = await f.enable(["instructions"]);
  const { key, approve } = await enroll(f, revision);
  await approve();
  const ws = f.host.repo.workspaces()[0]!;
  const first = join(ws.path, "AGENTS.md");
  const second = join(ws.path, "CLAUDE.md");
  writeFileSync(first, "Existing content\n");
  const original = f.host.libraryCatalog.previewEffective.bind(f.host.libraryCatalog);
  vi.spyOn(f.host.libraryCatalog, "previewEffective").mockImplementation((...args) => ({
    ...original(...args),
    instructions: "Test instructions",
  }));
  const files = ["AGENTS.md", "CLAUDE.md"].map((file) => ({ workspaceId: ws.id, file, executor: "codex" }));
  const task = { kind: "instructions" as const, files };
  await expect(f.send(revision, { kind: "preview", task })).rejects.toMatchObject({ status: 403 });
  const preview = await f.send(revision, { kind: "preview", task, extended: true });
  expect(preview.preview).toHaveLength(2);
  expect(JSON.stringify(preview)).not.toContain("Existing content");
  const action = { kind: "apply" as const, id: preview.id!, index: 0 };
  const outcome = await f.send(revision, { ...action, credential: key.assert(preview.options?.challenge) });
  expect(outcome.expiresAt).toBeGreaterThan(Date.now() + 14 * 60_000);
  expect(readFileSync(first, "utf8")).toContain("Test instructions");
  expect(readFileSync(first, "utf8")).toContain("Existing content");
  writeFileSync(second, "Concurrent edit");
  const write = { ...action, index: 1 };
  await expect(f.send(revision, write)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(second, "utf8")).toBe("Concurrent edit");
  expect((await f.send(revision, { ...write, kind: "receipt" })).receipt?.result).toBe("failed");
  expect((await f.send(revision, { ...action, kind: "receipt" })).receipt?.result).toBe("completed");
  await expect(f.send(revision, action)).rejects.toMatchObject({ status: 410 });
});
it("expires an unused preview and requires verification if native sync can touch built-ins", async () => {
  const f = await fixture();
  const revision = await f.enable(["defaults"]);
  const settings = f.host.repo.librarySettings();
  const task = { kind: "defaults" as const, expected: settings.builtinSkills, value: { enabled: false, disabled: [] } };
  const result = await f.send(revision, { kind: "preview", task });
  const today = Date.now();
  const now = vi.spyOn(Date, "now").mockReturnValue(today + 125_000);
  try {
    await expect(f.send(revision, { kind: "apply", id: result.id!, index: 0 })).rejects.toMatchObject({ status: 410 });
  } finally {
    now.mockRestore();
  }
  f.host.repo.write(() =>
    f.host.repo.saveLibrarySettings({
      ...settings,
      nativeSync: { ...settings.nativeSync, enabled: true, includeBuiltinSkills: true },
    }),
  );
  await expect(f.send(revision, { kind: "preview", task })).rejects.toMatchObject({ code: "management_enroll" });
  expect(f.host.repo.librarySettings().builtinSkills).toEqual(settings.builtinSkills);
});

it("installs only reviewed resources, groups one skill and toggles a plugin without fetching a second time", async () => {
  const f = await fixture(process.env.PATH);
  const revision = await f.enable(["install", "defaults"]);
  const { key, approve } = await enroll(f, revision);
  await approve();
  // Supply deterministic clones at the Git transport boundary. Parsing, commit resolution,
  // package storage, the registry, grant checks and the signed requests are real.
  const clone = vi.spyOn(gitClone, "runGitClone").mockImplementation(async ({ targetPath: dir, url }) => {
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "user.email=test@example.com",
          "-c",
          "user.name=Test",
          ...args,
        ],
        { cwd: dir, stdio: "pipe" },
      );
    git("init", "-b", "main");
    if (url.endsWith("/plugins.git")) {
      mkdirSync(join(dir, ".claude-plugin"));
      writeFileSync(
        join(dir, ".claude-plugin", "plugin.json"),
        JSON.stringify({ name: "demo-plugin", description: "Demo", version: "1.0.0" }),
      );
    }
    const names = url.endsWith("/plugins.git") ? ["from-plugin"] : ["selected", "excluded"];
    for (const name of names) {
      const target = join(dir, "skills", name);
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "SKILL.md"), `---\nname: ${name}\ndescription: Example skill\n---\n\n# Example\n`);
    }
    git("add", ".");
    git("commit", "-m", "fixture");
  });
  const apply = async (task: Extract<ManagementRequest["request"], { kind: "preview" }>["task"]) => {
    const preview = await f.send(revision, { kind: "preview", task });
    expect(preview.preview).toHaveLength(1);
    const receipt = await f.send(revision, {
      kind: "apply",
      id: preview.id!,
      index: 0,
      ...(preview.options && { credential: key.assert(preview.options.challenge) }),
    });
    expect(receipt.receipt?.result).toBe("completed");
  };
  await expect(
    f.send(revision, { kind: "preview", task: { kind: "skill", source: "./local", name: "selected" } }),
  ).rejects.toMatchObject({ status: 400 });
  expect(clone).not.toHaveBeenCalled();
  const skill = { kind: "skill" as const, source: "example/skills", name: "selected" };
  await apply(skill);
  const entry = f.host.repo.library().find((e) => e.resource.name === "selected")!;
  expect(entry.resource.kind).toBe("skill");
  expect(f.host.repo.library().some((e) => e.resource.name === "excluded")).toBe(false);
  await expect(f.send(revision, { kind: "preview", task: skill })).rejects.toMatchObject({ status: 409 });
  await apply({ kind: "group", entries: [{ entryId: entry.id, revision: entry.revision }], value: "Team" });
  expect(f.host.repo.libraryEntry(entry.id)?.group).toBe("Team");
  await apply({ kind: "plugin", source: "example/plugins", name: "demo-plugin", executor: "codex" });
  expect(f.host.libraryPlugins.list().map((p) => p.name)).toEqual(["demo-plugin"]);
  await apply({ kind: "toggle", name: "demo-plugin", disabled: true });
  expect(f.host.libraryPlugins.list()[0]?.disabled).toBe(true);
  expect(clone).toHaveBeenCalledTimes(2);
});

it("preserves basic pairing when trusted management is disabled at startup", async () => {
  vi.stubEnv("RAMULUS_DEVICE_MANAGEMENT", "0");
  try {
    const f = await fixture();
    expect((await f.client.deviceGrant!()).management).toBeUndefined();
    await expect(f.enable(["defaults"])).rejects.toMatchObject({ status: 403 });
    await expect(f.send(randomUUID(), { kind: "inventory" })).rejects.toMatchObject({ status: 403 });
    expect((await f.client.deviceGrant!()).id).toBe(f.id);
  } finally {
    vi.unstubAllEnvs();
  }
});
