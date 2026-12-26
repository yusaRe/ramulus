import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { nodeRollout } from "./rollout.ts";

it("binds the CLI archive and persists the last signed revision across launches", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rollout-"));
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const key = keys.publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const candidate = {
    component: "cli",
    installed: "1.0.0",
    channel: "stable",
    version: "1.0.1",
    platform: "linux",
    sha256: "f".repeat(64),
  } as const;
  let revision = 2;
  const feed = vi.fn(async () => {
    const payload = JSON.stringify({
      schema: 1,
      revision,
      ttlHours: 1,
      issuedAt: 1_800_000_000_000,
      disabled: [],
      rules: [],
      rollouts: [
        { component: "cli", channel: "stable", version: candidate.version, percent: 100, sha256: [candidate.sha256] },
      ],
    });
    const signature = sign("sha256", Buffer.from(payload), {
      key: keys.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64");
    return Response.json({ payload, signature });
  });
  vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
  vi.stubGlobal("fetch", feed);
  try {
    expect(nodeRollout(dir, "")).toBeUndefined();
    const gate = nodeRollout(dir, key)!;
    const unavailable = new Response("busy", { status: 503, headers: { "retry-after": "0" } });
    feed.mockResolvedValueOnce(unavailable);
    expect(await gate(candidate)).toBe("offer");
    expect(unavailable.bodyUsed).toBe(true);
    expect(feed).toHaveBeenCalledTimes(2);
    feed.mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "60" } }));
    await expect(gate(candidate)).rejects.toThrow("download");
    expect(feed).toHaveBeenCalledTimes(3);
    expect(await gate({ ...candidate, sha256: "0".repeat(64) })).toBe("hold");
    revision = 1;
    await expect(nodeRollout(dir, key)!(candidate)).rejects.toThrow(/Stale/);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
});
