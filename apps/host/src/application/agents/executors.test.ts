import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, HostEvent, Readiness } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecutorEventStore } from "../ports.ts";
import { Executors } from "./executors.ts";

// Make the loaded multicore case reproducible on both laptops and CI runners.
vi.mock(import("node:os"), async (original) => ({
  ...(await original()),
  availableParallelism: () => 10,
  loadavg: vi.fn<typeof loadavg>(() => [30, 20, 10]),
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.mocked(loadavg).mockReset();
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-executors-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pendingReadiness() {
  let resolve!: (value: Readiness) => void;
  const promise = new Promise<Readiness>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function makeStore() {
  const events: Extract<HostEvent, { type: "executors.updated" }>[] = [];
  let seq = 0;
  const repo: ExecutorEventStore = {
    write: (fn) => fn(),
    executorsChanged(event) {
      events.push({ ...event, seq: ++seq });
    },
  };
  return { repo, events };
}

function makeAdapter(
  id: string,
  probe: (signal?: AbortSignal) => Promise<Readiness>,
  modelCatalog = true,
): AgentAdapter {
  return {
    id,
    name: id,
    protocol: "test",
    capabilities: () => ({
      permissionRequests: false,
      permissionModes: ["ask"],
      questions: false,
      plans: false,
      cancel: false,
      steer: false,
      resume: false,
      fork: false,
      modelCatalog,
    }),
    probe,
    start: () => Promise.reject(new Error("not used")),
    resume: () => Promise.reject(new Error("not used")),
  };
}

function ready(binary: string | null = null, version = "1.0.0"): Readiness {
  return {
    status: "ready",
    version,
    binary,
    message: null,
    loginCommand: null,
    models: [{ id: "m1", label: "Model 1", efforts: ["medium"], defaultEffort: "medium", isDefault: true }],
  };
}

describe("Executors discovery and warm cache", () => {
  it("uses local checks on startup and installation changes, and loads the catalog on selection", async () => {
    const probe = vi.fn(async () => ready("second"));
    let binary = "first";
    const probeBackground = vi.fn(
      async (): Promise<Readiness> => ({
        ...ready(binary),
        status: "partial",
        models: [],
      }),
    );
    const host = new Executors([{ ...makeAdapter("agy", probe), probeBackground }], makeStore().repo, {
      locateBinary: async () => binary,
    });
    try {
      await host.refresh({ startup: true });
      expect(host.info("agy")?.readiness).toMatchObject({ status: "partial", binary: "first" });
      binary = "second";
      await host.checkChanges();
      expect(probeBackground).toHaveBeenCalledTimes(2);
      expect(probe).not.toHaveBeenCalled();
      await Promise.all([host.refreshForUse("agy"), host.refreshForUse("agy")]);
      expect(probe).toHaveBeenCalledTimes(1);
      expect(host.info("agy")?.readiness.models).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it("keeps a full refresh that joins startup and avoids unattended retries after a failure", async () => {
    vi.useFakeTimers();
    const probeBackground = async (): Promise<Readiness> => ({ ...ready(), status: "partial", models: [] });
    const probe = vi.fn(
      async (): Promise<Readiness> => ({
        ...ready(),
        status: "error",
        models: [],
        probeFailure: "handshake",
      }),
    );
    const host = new Executors([{ ...makeAdapter("agy", probe), probeBackground }], makeStore().repo);
    try {
      await Promise.all([host.refresh({ startup: true }), host.refresh()]);
      expect(probe).toHaveBeenCalledOnce();
      await host.refreshForUse("agy");
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("promotes a pending background check without letting its late result replace the user request", async () => {
    let finish!: (result: Readiness) => void;
    const pending = new Promise<Readiness>((resolve) => {
      finish = resolve;
    });
    const probeBackground = vi.fn((_signal?: AbortSignal) => pending);
    const probe = vi.fn(async () => ready());
    const host = new Executors([{ ...makeAdapter("agy", probe), probeBackground }], makeStore().repo);
    try {
      const startup = host.refresh({ startup: true });
      expect(probeBackground).toHaveBeenCalledOnce();
      await host.refreshForUse("agy");
      expect(probeBackground.mock.calls[0]?.[0]?.aborted).toBe(true);
      finish({ ...ready(), status: "partial", models: [] });
      await startup;
      expect(probe).toHaveBeenCalledOnce();
      expect(host.info("agy")?.readiness.models).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it.each(["needs-login", "ready", "error"] as const)(
    "rechecks %s with no models once in a new login",
    async (status) => {
      const cachePath = join(makeTempDir(), "executors.json");
      const probe = vi.fn(async (): Promise<Readiness> => ready());
      probe.mockResolvedValueOnce({
        ...ready(),
        status,
        models: [],
        ...(status === "error" ? { probeFailure: "timeout" as const } : {}),
      });
      const adapters = [makeAdapter("pi", probe), makeAdapter("codex", async () => ready())];
      const create = (loginSessionId: string) =>
        new Executors(adapters, makeStore().repo, { cachePath, loginSessionId });
      const original = create("a");
      await original.refresh();
      await original.close();
      const same = create("a");
      await same.refresh({ startup: true });
      expect(probe).toHaveBeenCalledTimes(1);
      await same.close();
      const next = create("b");
      expect(next.info("pi")?.readiness.status).toBe("probing");
      expect(next.info("codex")?.readiness.status).toBe("ready");
      await next.refresh({ startup: true });
      expect(next.info("pi")?.readiness.models).toHaveLength(1);
      expect(probe).toHaveBeenCalledTimes(2);
      await next.close();
    },
  );

  it("drops a late signed-out result from the retired login while keeping a verified catalog", async () => {
    let oldSignal: AbortSignal | undefined;
    let finish!: (value: Readiness) => void;
    const probe = vi.fn(async (): Promise<Readiness> => ready());
    probe.mockImplementationOnce((signal?: AbortSignal) => {
      oldSignal = signal;
      return new Promise<Readiness>((resolve) => {
        finish = resolve;
      });
    });
    const stable = vi.fn(async () => ready());
    const registry = new Executors([makeAdapter("agy", probe), makeAdapter("codex", stable)], makeStore().repo);
    await registry.refreshOne("codex");
    const inflight = registry.refreshOne("agy");
    await registry.recoverLoginSession("b");
    expect(oldSignal?.aborted).toBe(true);
    finish({ ...ready(), status: "needs-login", models: [] });
    await inflight;
    expect(registry.info("agy")?.readiness.status).toBe("ready");
    expect(probe).toHaveBeenCalledTimes(2);
    expect(stable).toHaveBeenCalledTimes(1);
    await registry.close();
  });

  it("promotes an empty registration immediately, coalesces selections and retries only once", async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async () => ({ ...ready(), models: [] }));
    const peer = vi.fn(async () => ready());
    const host = new Executors([makeAdapter("peer", peer)], makeStore().repo);
    try {
      await host.registerAdapter(makeAdapter("grove", probe));
      await Promise.all([host.refreshForUse("grove"), host.refreshForUse("grove")]);
      expect(probe).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(5_001);
      expect(probe).toHaveBeenCalledTimes(3);
      await host.refreshForUse("grove");
      expect(probe).toHaveBeenCalledTimes(3);
      await host.refreshOne("grove");
      expect(probe).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probe).toHaveBeenCalledTimes(4);
      await host.refreshForUse("grove");
      expect(probe).toHaveBeenCalledTimes(5);
      host.unregisterAdapter("grove");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probe).toHaveBeenCalledTimes(5);
      expect(peer).not.toHaveBeenCalled();
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("shares concurrent login failures, but cancels pre-failure probes and respects account changes", async () => {
    const { repo, events } = makeStore();
    let scope = "first";
    const signals: AbortSignal[] = [];
    const gate = pendingReadiness();
    const probe = vi.fn(async (signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return gate.promise;
    });
    probe.mockResolvedValueOnce(ready());
    const host = new Executors([makeAdapter("codex", probe)], repo, { cacheScope: () => scope });
    try {
      await host.refreshOne("codex");
      const stale = host.refreshOne("codex");
      for (let i = 0; i < 64; i++) {
        host.markNeedsLoginAndRefresh("codex");
        if (i % 8 === 7) await Promise.resolve();
      }
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);
      expect(host.info("codex")?.readiness).toMatchObject({ status: "needs-login", models: [] });
      expect(events).toHaveLength(2);
      scope = "second";
      host.markNeedsLoginAndRefresh("codex");
      await stale;
      host.markNeedsLoginAndRefresh("codex");
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true, false]);
      probe.mockResolvedValueOnce(ready(null, "new"));
      await host.refreshOne("codex", { invalidate: true });
      expect(signals[2]?.aborted).toBe(true);
      gate.resolve(ready(null, "stale"));
      expect(host.info("codex")?.readiness.version).toBe("new");
      host.markNeedsLoginAndRefresh("codex");
      await host.refreshOne("codex");
      expect(probe).toHaveBeenCalledTimes(6);
    } finally {
      gate.resolve(ready());
      await host.close();
    }
  });

  it("marks all failed logins immediately and bounds rechecks across executors during a turn", async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const adapters = Array.from({ length: 12 }, (_, index) => {
      const id = `agent-${index}`;
      return makeAdapter(id, async () => {
        starts.push(id);
        await new Promise((resolve) => setTimeout(resolve, 40));
        return ready();
      });
    });
    const host = new Executors(adapters, makeStore().repo, { hasInteractiveWork: () => true });
    try {
      for (let round = 0; round < 3; round++) {
        for (const { id } of adapters) host.markNeedsLoginAndRefresh(id);
      }
      expect(host.list().every((info) => info.readiness.status === "needs-login")).toBe(true);
      expect(starts).toEqual(["agent-0"]);
      host.unregisterAdapter("agent-1");
      await vi.advanceTimersByTimeAsync(41);
      expect(starts).toEqual(["agent-0", "agent-2"]);
      await vi.advanceTimersByTimeAsync(500);
      expect(starts).toHaveLength(11);
      expect(host.list().every((info) => info.readiness.status === "ready")).toBe(true);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("bounds simultaneous catalog recoveries and lets a selected executor jump the queue once", async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    const starts: string[] = [];
    const host = new Executors([], makeStore().repo);
    try {
      for (let index = 0; index < 21; index++) {
        const id = `agent-${index}`;
        const probe = vi.fn(async () => {
          starts.push(id);
          if (index !== 20) {
            peak = Math.max(peak, ++active);
            await new Promise((resolve) => setTimeout(resolve, 100));
            active--;
          }
          return ready();
        });
        probe.mockResolvedValueOnce({ ...ready(), models: [] });
        await host.registerAdapter(makeAdapter(id, probe));
      }
      await vi.advanceTimersByTimeAsync(5_001);
      expect(starts).toEqual(["agent-0", "agent-1"]);
      await host.refreshForUse("agent-20");
      expect(starts.at(-1)).toBe("agent-20");
      expect(active).toBe(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(peak).toBe(2);
      expect(starts).toHaveLength(21);
      expect(host.list().every((info) => info.readiness.models.length === 1)).toBe(true);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("gives a queued sign-in check the next slot and starts its timeout only on dispatch", async () => {
    vi.useFakeTimers();
    const starts: string[] = [];
    const host = new Executors([], makeStore().repo);
    try {
      for (const id of ["slow", "other", "optional", "login"]) {
        const probe = vi.fn(async () => {
          starts.push(id);
          await new Promise((resolve) => setTimeout(resolve, id === "login" ? 10_000 : 40_000));
          return ready();
        });
        probe.mockResolvedValueOnce({ ...ready(), models: id === "login" ? ready().models : [] });
        await host.registerAdapter(makeAdapter(id, probe));
      }
      await vi.advanceTimersByTimeAsync(5_001);
      host.markNeedsLoginAndRefresh("login");
      host.markNeedsLoginAndRefresh("login");
      expect(starts).toEqual(["slow", "other"]);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(starts).toEqual(["slow", "other", "login", "optional"]);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(host.info("login")?.readiness.status).toBe("ready");
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("counts other probes and discards superseded, busy and closed catalog recoveries", async () => {
    vi.useFakeTimers();
    let busy = false;
    let scope = "first";
    const gate = pendingReadiness();
    const stuck = makeAdapter("slow", () => gate.promise);
    const fresh = vi.fn(async () => ready());
    const host = new Executors([stuck], makeStore().repo, {
      hasInteractiveWork: () => busy,
      cacheScope: (id) => (id === "switch" ? scope : undefined),
    });
    const starts: string[] = [];
    try {
      for (const id of ["first", "switch", "removed", "replaced", "next", "last"]) {
        const probe = vi.fn(async () => {
          starts.push(id);
          return gate.promise;
        });
        probe.mockResolvedValueOnce({ ...ready(), models: [] });
        await host.registerAdapter(makeAdapter(id, probe));
      }
      const slow = host.refreshOne("slow");
      await vi.advanceTimersByTimeAsync(5_001);
      expect(starts).toEqual(["first"]);
      scope = "second";
      host.unregisterAdapter("removed");
      await host.registerAdapter(makeAdapter("replaced", fresh), { probe: false });
      host.unregisterAdapter("first");
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual(["first", "next"]);
      busy = true;
      gate.resolve(ready());
      await slow;
      await vi.advanceTimersByTimeAsync(1);
      busy = false;
      await host.close();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(starts).toEqual(["first", "next"]);
      expect(fresh).not.toHaveBeenCalled();
    } finally {
      gate.resolve(ready());
      await host.close();
      vi.useRealTimers();
    }
  });

  it("recovers a first empty registration without user action and checks expiry only on demand", async () => {
    vi.useFakeTimers();
    const probe = vi.fn(async (): Promise<Readiness> => ready()).mockResolvedValueOnce({ ...ready(), models: [] });
    const host = new Executors([], makeStore().repo, { cacheTtlMs: 60_000 });
    try {
      await host.registerAdapter(makeAdapter("grove", probe));
      await vi.advanceTimersByTimeAsync(5_001);
      expect(host.info("grove")?.readiness.models[0]?.id).toBe("m1");
      await host.refreshForUse("grove");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(probe).toHaveBeenCalledTimes(2);
      await host.refreshForUse("grove");
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("publishes an installed Agent before an unrelated lookup times out, even when a refresh joins", async () => {
    vi.useFakeTimers();
    const { repo, events } = makeStore();
    const healthy = vi.fn(async () => ready());
    const slow = vi.fn(async () => ready());
    const host = new Executors([makeAdapter("slow", slow), makeAdapter("healthy", healthy)], repo, {
      locateBinary: async (id) => (id === "slow" ? new Promise<never>(() => {}) : id),
    });
    try {
      const scan = host.refresh({ startup: true });
      await vi.advanceTimersByTimeAsync(10);
      expect(events[0]?.executors.map((e) => e.readiness.status)).toEqual(["probing", "ready"]);
      expect(slow).not.toHaveBeenCalled();
      const manual = host.refresh();
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all([scan, manual]);
      expect(healthy).toHaveBeenCalledTimes(1);
      expect(slow).toHaveBeenCalledTimes(1);
      expect(host.info("healthy")?.readiness.status).toBe("ready");
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("does not hold a sign-in change behind the warm catalog debounce or a slower peer", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    const initial = new Executors(
      ["fast", "slow"].map((id) => makeAdapter(id, async () => ready())),
      makeStore().repo,
      { cachePath },
    );
    await initial.refresh();
    await initial.close();
    const { repo, events } = makeStore();
    const host = new Executors(
      [
        makeAdapter("fast", async () => ({ ...ready(), status: "needs-login", models: [] })),
        makeAdapter("slow", async () => new Promise<never>(() => {})),
      ],
      repo,
      { cachePath },
    );
    vi.useFakeTimers();
    const refresh = host.refresh();
    try {
      await vi.advanceTimersByTimeAsync(10);
      expect(events[0]?.executors.map((e) => e.readiness.status)).toEqual(["needs-login", "ready"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events).toHaveLength(1);
    } finally {
      await host.close();
      await refresh;
      vi.useRealTimers();
    }
  });

  it("checks external installation and login changes without touching healthy or unsupported catalogs", async () => {
    const binary = join(makeTempDir(), "external");
    writeFileSync(binary, "v1");
    const installed = vi
      .fn(async (): Promise<Readiness> => ready(binary))
      .mockResolvedValueOnce({ ...ready(), status: "not-installed", models: [] });
    const login = vi
      .fn(async (): Promise<Readiness> => ready())
      .mockResolvedValueOnce({ ...ready(), status: "needs-login", models: [] });
    const healthy = vi.fn(async () => ready());
    const unsupported = vi.fn(async () => ({ ...ready(), models: [] }));
    const host = new Executors(
      [
        makeAdapter("external", installed),
        makeAdapter("login", login),
        makeAdapter("healthy", healthy),
        makeAdapter("unsupported", unsupported, false),
      ],
      makeStore().repo,
      { locateBinary: async (id) => (id === "external" ? binary : undefined) },
    );
    try {
      await host.refresh();
      await host.refreshForUse("unsupported");
      await host.refreshForUse("login");
      expect(login).toHaveBeenCalledTimes(1);
      await Promise.all([host.checkChanges(), host.checkChanges()]);
      expect(host.info("external")?.readiness.status).toBe("ready");
      expect(host.info("login")?.readiness.models).toHaveLength(1);
      expect(installed).toHaveBeenCalledTimes(2);
      expect(login).toHaveBeenCalledTimes(2);
      expect(healthy).toHaveBeenCalledTimes(1);
      expect(unsupported).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  });

  it("fills gaps without rechecking warm catalogs or scheduling a second sweep", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    const warm = vi.fn(async () => ready());
    const manual = vi.fn(async () => ready());
    const missing = vi.fn(async () => ready());
    const adapters = [makeAdapter("pi", warm), makeAdapter("gemini", manual)];
    const first = new Executors(adapters, makeStore().repo, { cachePath });
    await first.refresh();
    await first.close();
    const restart = new Executors([...adapters, makeAdapter("cline", missing)], makeStore().repo, { cachePath });
    vi.useFakeTimers();
    try {
      await restart.refresh({ startup: true });
      expect(missing).toHaveBeenCalledTimes(1);
      expect(warm).toHaveBeenCalledTimes(1);
      await restart.refreshOne("gemini");
      await vi.advanceTimersByTimeAsync(48 * 60 * 60_000);
      expect(warm).toHaveBeenCalledTimes(1);
      expect(missing).toHaveBeenCalledTimes(1);
      expect(manual).toHaveBeenCalledTimes(2);
    } finally {
      await restart.close();
      vi.useRealTimers();
    }
  });

  it("uses spare cores for a fourth check and reduces concurrency when load rises", async () => {
    vi.useFakeTimers();
    vi.mocked(loadavg).mockReturnValue([2, 2, 2]);
    let active = 0;
    const starts: number[] = [];
    const adapters = Array.from({ length: 8 }, (_, index) =>
      makeAdapter(`agent-${index}`, async () => {
        starts.push(++active);
        await new Promise((resolve) => setTimeout(resolve, 100));
        active--;
        return ready();
      }),
    );
    const host = new Executors(adapters, makeStore().repo);
    const refresh = host.refresh();
    try {
      expect(starts).toEqual([1, 2, 3, 4]);
      vi.mocked(loadavg).mockReturnValue([8, 5, 5]);
      await vi.advanceTimersByTimeAsync(110);
      expect(starts.slice(4)).toEqual([3, 3, 3]);
      vi.mocked(loadavg).mockReturnValue([20, 10, 10]);
      await vi.advanceTimersByTimeAsync(200);
      await refresh;
      expect(starts.slice(7)).toEqual([2]);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("fills available slots at startup and publishes fast results while a slow CLI is still probing", async () => {
    vi.useFakeTimers();
    const { repo, events } = makeStore();
    const starts: string[] = [];
    const adapters = ["slow", "fast", "next", "absent", "missing"].map((id) =>
      makeAdapter(id, async () => {
        starts.push(id);
        if (id === "slow") return new Promise<never>(() => {});
        if (id === "fast") await new Promise((resolve) => setTimeout(resolve, 50));
        if (id === "absent" || id === "missing") return { ...ready(), status: "not-installed", models: [] };
        return ready();
      }),
    );
    const host = new Executors(adapters, repo, {
      locateBinary: async (id) => (id === "absent" || id === "missing" ? null : id),
    });
    const sweep = host.refresh({ startup: true });
    try {
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual(["slow", "fast"]);
      await vi.advanceTimersByTimeAsync(250);
      expect(starts).toEqual(["slow", "fast", "next", "absent", "missing"]);
      expect(events.at(-1)?.executors.map((e) => e.readiness.status)).toEqual([
        "probing",
        "ready",
        "ready",
        "not-installed",
        "not-installed",
      ]);
    } finally {
      await host.close();
      await sweep;
      vi.useRealTimers();
    }
  });

  it("checks pending logins alongside changed installations and shares work with a full refresh", async () => {
    vi.useFakeTimers();
    let installed = false;
    const starts: string[] = [];
    const adapters = ["login", "changed", "other"].map((id) =>
      makeAdapter(id, async () => {
        if (!installed) return { ...ready(), status: id === "changed" ? "not-installed" : "needs-login", models: [] };
        starts.push(id);
        await new Promise((resolve) => setTimeout(resolve, id === "changed" ? 500 : 50));
        return ready();
      }),
    );
    const host = new Executors(adapters, makeStore().repo, {
      locateBinary: async (id) => (id === "changed" && installed ? id : undefined),
    });
    try {
      await host.refresh();
      installed = true;
      const checks = host.checkChanges();
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toEqual(["changed", "login"]);
      const manual = host.refresh();
      await vi.advanceTimersByTimeAsync(1);
      expect(starts).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(150);
      expect(host.info("other")?.readiness.status).toBe("ready");
      expect(host.info("changed")?.readiness.status).toBe("not-installed");
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([checks, manual]);
      expect(starts).toEqual(["changed", "login", "other"]);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("spaces native starts during a turn and lets a targeted refresh bypass the queue", async () => {
    vi.useFakeTimers();
    const starts: Array<[string, number]> = [];
    const t0 = Date.now();
    const adapters = ["a", "b", "c", "d"].map((id) =>
      makeAdapter(id, async () => {
        starts.push([id, Date.now() - t0]);
        return ready();
      }),
    );
    const host = new Executors(adapters, makeStore().repo, { hasInteractiveWork: () => true });
    try {
      const discovery = host.refresh({ startup: true });
      await vi.advanceTimersByTimeAsync(100);
      expect(starts).toEqual([["a", 0]]);
      await host.refreshOne("d");
      expect(starts[1]).toEqual(["d", 100]);
      await vi.advanceTimersByTimeAsync(14_000);
      await discovery;
      expect(starts.map(([id]) => id)).toEqual(["a", "d", "b", "c"]);
      expect(starts[2]![1]).toBeGreaterThanOrEqual(2_250);
      expect(starts[3]![1] - starts[2]![1]).toBeGreaterThanOrEqual(2_250);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("paces a busy Host, then releases the gate for explicit refresh or close", async () => {
    vi.useFakeTimers();
    try {
      for (const manual of [true, false]) {
        const probe = vi.fn(async () => ready());
        const host = new Executors(
          ["pi", "kiro", "gemini"].map((id) => makeAdapter(id, probe)),
          makeStore().repo,
          { hasInteractiveWork: () => true },
        );
        const discovery = host.refresh({ startup: true });
        await vi.advanceTimersByTimeAsync(2000);
        expect(probe).toHaveBeenCalledTimes(1);
        if (manual) await host.refreshRemote();
        else await host.close();
        await discovery;
        expect(probe).toHaveBeenCalledTimes(manual ? 3 : 1);
        await host.close();
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses stable per-adapter windows, keeps negative observations quiet, and never extends auth", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    const hour = 60 * 60_000;
    let clock = 100;
    const healthy = vi.fn(
      async (): Promise<Readiness> => ({
        ...ready(),
        auth: {
          state: "authenticated",
          activeAccountId: "one",
          topology: "single-account",
          accounts: [],
          methods: [],
          manualCommand: null,
          canLogout: true,
          canSwitchAccount: false,
          supportsIsolatedProfiles: true,
          lastCheckedAt: clock,
        },
      }),
    );
    const missing = vi.fn(async (): Promise<Readiness> => ({ ...ready(), status: "not-installed", models: [] }));
    const login = vi.fn(async (): Promise<Readiness> => ({ ...ready(), status: "needs-login", models: [] }));
    const adapters = [
      ...Array.from({ length: 32 }, (_, i) => makeAdapter(`adapter${i}`, healthy)),
      makeAdapter("missing", missing),
      makeAdapter("login", login),
    ];
    const boot = () => new Executors(adapters, makeStore().repo, { cachePath, now: () => clock });
    const first = boot();
    await first.refresh();
    await first.close();
    clock += 5 * hour;
    const warm = boot();
    await warm.refresh({ startup: true });
    expect(healthy).toHaveBeenCalledTimes(32);
    expect(missing).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(1);
    expect(warm.info("adapter1")?.auth).toBeUndefined();
    expect(warm.info("adapter1")?.readiness.status).toBe("ready");
    await warm.close();
    clock += 13 * hour;
    const snapshot = async () => {
      const host = boot();
      const probing = host
        .list()
        .filter((e) => e.readiness.status === "probing")
        .map((e) => e.id);
      await host.close();
      return probing;
    };
    const due = await snapshot();
    expect(due).toContain("missing");
    expect(due).toContain("login");
    expect(due).toHaveLength(2);
    // 18h since the successful probe. All healthy catalogs are fresh until at least 24h.
    clock += 6 * hour - 1;
    expect(await snapshot()).toEqual(due);
    clock += 12 * hour + 1;
    const staggered = await snapshot();
    expect(staggered.length).toBeGreaterThan(2);
    expect(staggered.length).toBeLessThan(adapters.length);
    expect(await snapshot()).toEqual(staggered);
    clock += 12 * hour;
    expect(await snapshot()).toHaveLength(adapters.length);
  });

  it("reuses effort results for 24 hours per workspace and binding and bypasses learned tiers on refresh", async () => {
    let clock = 100;
    const adapter = makeAdapter("opencode", async () => ready());
    const latest = { efforts: ["low", "high"], defaultEffort: "high" };
    const read = vi.fn(async () => latest);
    adapter.modelEffortOptions = read;
    const host = new Executors([adapter], makeStore().repo, { now: () => clock });
    await host.refresh();
    const binding = { env: { PROFILE: "one" } };
    const lookup = (refresh = false) => host.modelEffortOptions(adapter.id, "/repo", "m1", binding, refresh);
    await lookup();
    clock += 24 * 60 * 60_000 - 1;
    await lookup();
    expect(read).toHaveBeenCalledTimes(1);
    await host.modelEffortOptions(adapter.id, "/other", "m1", binding);
    await host.modelEffortOptions(adapter.id, "/repo", "m1", { env: { PROFILE: "two" } });
    expect(read).toHaveBeenCalledTimes(3);
    read.mockRejectedValueOnce(new Error("unavailable"));
    await expect(lookup(true)).rejects.toThrow("unavailable");
    expect(await lookup()).toEqual(latest);
    expect(read).toHaveBeenCalledTimes(4);
    clock += 1;
    await Promise.all([lookup(), lookup()]);
    expect(read).toHaveBeenCalledTimes(5);
    expect((await host.modelEffortOptions(adapter.id, "/repo", "m1")).efforts).toEqual(["medium"]);
    await host.modelEffortOptions(adapter.id, "/repo", "m1", undefined, true);
    expect((await host.modelEffortOptions(adapter.id, "/repo", "m1")).efforts).toEqual(latest.efforts);
    expect(read).toHaveBeenCalledTimes(6);
    await host.close();
  });

  it("persists failure cooldowns without extending successful timestamps or blocking manual recovery", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    let clock = 50;
    const failed: Readiness = { ...ready(), status: "error", probeFailure: "handshake", models: [] };
    const probe = vi.fn(async () => failed).mockResolvedValueOnce(ready());
    const boot = () =>
      new Executors(
        ["pi", "cold"].map((id) => makeAdapter(id, probe)),
        makeStore().repo,
        { cachePath, now: () => clock },
      );
    const first = boot();
    await first.refreshOne("pi");
    clock += 100;
    await first.refresh();
    await first.close();
    clock += 20 * 60_000;
    const warm = boot();
    await warm.refresh({ startup: true });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(warm.info("pi")?.readiness.catalogFallback).toEqual({ reason: "failed", verifiedAt: 50 });
    expect(warm.info("cold")?.readiness.status).toBe("error");
    probe.mockResolvedValueOnce(ready());
    await warm.refreshOne("pi");
    expect(warm.info("pi")?.readiness.catalogFallback).toBeUndefined();
    await warm.close();
    clock += 60 * 60_000;
    const due = boot();
    await due.refresh({ startup: true });
    expect(probe).toHaveBeenCalledTimes(5);
    await due.close();
  });

  it("does not retry a manual failure or interrupt a turn to fill a missing list", async () => {
    vi.useFakeTimers();
    let busy = true;
    const probe = vi.fn(
      async (): Promise<Readiness> => ({ ...ready(), status: "partial", models: [], probeFailure: "catalog" }),
    );
    const host = new Executors([makeAdapter("pi", probe)], makeStore().repo, { hasInteractiveWork: () => busy });
    try {
      await host.refresh({ startup: true });
      await vi.advanceTimersByTimeAsync(6 * 60_000);
      expect(probe).toHaveBeenCalledTimes(1);
      await host.refreshOne("pi");
      busy = false;
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(probe).toHaveBeenCalledTimes(2);
      await host.refresh();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(probe).toHaveBeenCalledTimes(3);
    } finally {
      await host.close();
      vi.useRealTimers();
    }
  });

  it("refreshes an updated installation without waiting for unrelated discovery", async () => {
    const stalled = makeAdapter("stalled", async () => new Promise(() => {}));
    const updated = vi.fn(async () => ready());
    const host = new Executors([stalled, makeAdapter("pi", updated)], makeStore().repo, {
      hasInteractiveWork: () => true,
    });
    const discovery = host.refresh({ startup: true });
    try {
      await host.refreshAfterCurrent("pi");
      expect(updated).toHaveBeenCalledTimes(1);
      expect(host.info("pi")?.readiness.status).toBe("ready");
    } finally {
      await host.close();
      await discovery;
    }
  });

  it("serializes background work during a turn and skips optional prewarm", async () => {
    let active = 0;
    let peak = 0;
    const prewarm = vi.fn(async () => ({ complete: true }));
    const adapters = ["one", "two", "three"].map((id) => {
      const adapter = makeAdapter(id, async () => {
        peak = Math.max(peak, ++active);
        await Promise.resolve();
        active--;
        const info = ready();
        info.models[0]!.efforts = [];
        info.capabilities = { ...adapter.capabilities(), modelEffortOptions: true };
        return info;
      });
      adapter.prewarmModelEfforts = prewarm;
      return adapter;
    });
    const current = new Executors(adapters, makeStore().repo, { hasInteractiveWork: () => true });
    await current.refresh();
    expect(peak).toBe(1);
    expect(prewarm).not.toHaveBeenCalled();
    await current.close();
  });

  it("keeps the last catalog across repeated deadlines beyond the readiness TTL, never across invalidation", async () => {
    vi.useFakeTimers();
    const slow = vi.fn(async (): Promise<Readiness> => new Promise(() => {})).mockResolvedValueOnce(ready());
    const current = new Executors([makeAdapter("pi", slow)], makeStore().repo, { cacheTtlMs: 60_000 });
    try {
      await current.refreshOne("pi");
      const timeout = current.refreshOne("pi");
      await vi.advanceTimersByTimeAsync(45_001);
      await timeout;
      expect(current.info("pi")?.readiness).toMatchObject({
        status: "partial",
        probeFailure: "timeout",
        models: ready().models,
      });
      const expired = current.refreshOne("pi");
      await vi.advanceTimersByTimeAsync(45_001);
      await expired;
      expect(current.info("pi")?.readiness).toMatchObject({
        status: "error",
        models: ready().models,
        catalogFallback: { reason: "failed" },
      });
      slow.mockResolvedValueOnce(ready());
      await current.refreshOne("pi");
      const changed = current.refreshOne("pi", { invalidate: true });
      await vi.advanceTimersByTimeAsync(45_001);
      await changed;
      expect(current.info("pi")?.readiness.models).toHaveLength(0);
    } finally {
      await current.close();
      vi.useRealTimers();
    }
  });

  it("serves an interactive request ahead of queued probes without repeating it or broadcasting the full list", async () => {
    let release!: () => void;
    const busy = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocked = ["one", "two", "three"].map((id) =>
      makeAdapter(id, async () => {
        await busy;
        return ready();
      }),
    );
    const catalog = ready();
    catalog.models = Array.from({ length: 900 }, (_, i) => ({
      ...catalog.models[0]!,
      id: String(i),
      isDefault: i === 0,
    }));
    const foreground = vi.fn(async () => catalog);
    const { repo, events } = makeStore();
    const executors = new Executors([...blocked, makeAdapter("pi", foreground)], repo);
    const sweep = executors.refresh();
    expect(foreground).not.toHaveBeenCalled();
    await executors.refreshOne("pi");
    expect(executors.info("pi")?.readiness.models).toHaveLength(900);
    const projected = events.at(-1)?.executors.find((e) => e.id === "pi");
    expect(projected?.readiness.models).toHaveLength(1);
    expect(projected?.readiness.modelCount).toBe(900);
    release();
    await sweep;
    expect(foreground).toHaveBeenCalledTimes(1);
    await executors.close();
  });

  it("retains a valid catalog across transient discovery failure without renewing its original TTL", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    let clock = 10;
    const options = { cachePath, now: () => clock, cacheTtlMs: 100 };
    const good = ready();
    const failed: Readiness = { ...good, status: "partial", models: [], probeFailure: "catalog" };
    const probe = vi.fn(async () => failed).mockResolvedValueOnce(good);
    const adapters = [makeAdapter("pi", probe)];
    const current = new Executors(adapters, makeStore().repo, options);
    await current.refreshOne("pi");
    clock = 80;
    await current.refreshOne("pi");
    expect(current.info("pi")?.readiness.probeFailure).toBe("catalog");
    expect(current.info("pi")?.readiness.models).toHaveLength(1);
    await current.close();
    const warm = new Executors(adapters, makeStore().repo, options);
    expect(warm.info("pi")?.readiness.models).toHaveLength(1);
    await warm.close();
    clock = 181;
    const stale = new Executors(adapters, makeStore().repo, options);
    expect(stale.hasHydrated()).toBe(false);
    expect(stale.info("pi")?.readiness).toMatchObject({
      models: good.models,
      status: "probing",
      catalogFallback: { verifiedAt: 10, reason: "rechecking" },
    });
    await stale.refreshOne("pi");
    expect(stale.info("pi")?.readiness.catalogFallback).toEqual({ reason: "failed", verifiedAt: 10 });
    await stale.close();
  });

  it("preserves last good models for months without carrying auth, and never blesses an empty read", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    let clock = 123;
    const options = { cachePath, now: () => clock };
    const good: Readiness = {
      ...ready(),
      auth: {
        state: "authenticated",
        activeAccountId: "one",
        topology: "single-account",
        accounts: [],
        methods: [],
        manualCommand: null,
        canLogout: true,
        canSwitchAccount: false,
        supportsIsolatedProfiles: true,
        lastCheckedAt: clock,
      },
    };
    let value = good;
    const adapters = [makeAdapter("pi", async () => value), makeAdapter("other", async () => ready())];
    const boot = () => new Executors(adapters, makeStore().repo, options);
    let host = boot();
    await host.refresh();
    await host.close();
    clock += 180 * 86400_000;
    host = boot();
    expect(host.info("pi")?.auth).toBeUndefined();
    expect(host.info("pi")?.readiness).toMatchObject({
      status: "probing",
      models: good.models,
      catalogFallback: { verifiedAt: 123 },
    });
    await host.refreshOne("other");
    for (const result of [
      { ...ready(), models: [] },
      { ...ready(), models: [] },
      { ...ready(), version: null, status: "error" as const, probeFailure: "version-timeout" as const, models: [] },
    ]) {
      value = result;
      await host.refreshOne("pi");
      expect(host.info("pi")?.readiness.catalogFallback?.verifiedAt).toBe(123);
      await host.close();
      host = boot();
      expect(host.info("pi")?.readiness.models).toEqual(good.models);
      expect(host.info("pi")?.auth).toBeUndefined();
    }
    value = { ...good, models: good.models.map((model) => ({ ...model, id: "fresh" })) };
    await host.refreshOne("pi");
    expect(host.info("pi")?.readiness.catalogFallback).toBeUndefined();
    await host.close();
    host = boot();
    expect(host.info("pi")?.readiness.models[0]?.id).toBe("fresh");
    value = { ...good, status: "needs-login", models: [] };
    await host.refreshOne("pi");
    await host.close();
    host = boot();
    expect(host.info("pi")?.readiness.models).toEqual([]);
    await host.close();
  });

  it("parks a missing installation across restart, without showing its list until the binary returns", async () => {
    const options = { cachePath: join(makeTempDir(), "executor-cache.json") };
    const found = ready("/opt/pi");
    const probe = vi
      .fn(async (): Promise<Readiness> => ({ ...found, models: [] }))
      .mockResolvedValueOnce(found)
      .mockResolvedValueOnce({ ...ready(), status: "not-installed", models: [] })
      .mockRejectedValueOnce(new Error("unavailable"));
    const open = () => new Executors([makeAdapter("pi", probe)], makeStore().repo, options);
    const host = open();
    await host.refreshOne("pi");
    await host.refreshOne("pi");
    expect(host.info("pi")?.readiness.models).toHaveLength(0);
    await host.close();
    const next = open();
    expect(next.info("pi")?.readiness.models).toHaveLength(0);
    await next.refreshOne("pi");
    expect(next.info("pi")?.readiness.models).toHaveLength(0);
    await next.refreshOne("pi");
    expect(next.info("pi")?.readiness.models).toEqual(found.models);
    expect(next.info("pi")?.readiness.catalogFallback?.reason).toBe("empty");
    await next.close();
  });

  it("needs two matching nonempty reductions, including across upgrade and restart", async () => {
    const options = { cachePath: join(makeTempDir(), "executor-cache.json") };
    const full = ready();
    full.models.push({ ...full.models[0]!, id: "m2", isDefault: false });
    const probe = vi.fn(async () => ready(null, "2.0")).mockResolvedValueOnce(full);
    const open = () => new Executors([makeAdapter("pi", probe)], makeStore().repo, options);
    const host = open();
    await host.refreshOne("pi");
    await host.refreshOne("pi");
    expect(host.info("pi")?.readiness.catalogFallback?.reason).toBe("reduced");
    await host.close();
    const restored = open();
    expect(restored.info("pi")?.readiness.models).toHaveLength(2);
    await restored.refreshOne("pi");
    expect(restored.info("pi")?.readiness.models).toEqual(ready().models);
    expect(restored.info("pi")?.readiness.catalogFallback).toBeUndefined();
    await restored.close();
  });

  it("restores late custom registrations independently and rejects changed bindings and corrupt rows", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    let scope = "binding-1";
    const options = { cachePath, cacheScope: () => scope };
    const custom = makeAdapter("custom", async () => ready());
    const other = makeAdapter("other", async () => ready());
    const first = new Executors([custom, other], makeStore().repo, options);
    await first.refresh();
    await first.close();
    const file = JSON.parse(readFileSync(cachePath, "utf8"));
    file.entries.other.readiness.models = "invalid";
    writeFileSync(cachePath, JSON.stringify(file));
    const second = new Executors([other], makeStore().repo, options);
    second.registerAdapterSync(custom);
    expect(second.info("other")?.readiness.models).toHaveLength(0);
    expect(second.info("custom")?.readiness.models).toHaveLength(1);
    await second.close();
    scope = "binding-2";
    const switched = new Executors([custom], makeStore().repo, options);
    expect(switched.info("custom")?.readiness.models).toEqual([]);
    await switched.close();
  });

  it("checkpoints fast adapters before a stalled sweep finishes and flushes invalidation on close", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    const good = makeAdapter("good", async () => ready());
    const stalled = makeAdapter("slow", async () => new Promise(() => {}));
    const first = new Executors([good, stalled], makeStore().repo, { cachePath });
    const sweep = first.refresh();
    await expect
      .poll(() => JSON.parse(readFileSync(cachePath, "utf8")).entries.good.readiness.models.length, { timeout: 4000 })
      .toBe(1);
    await first.close();
    await sweep;
    const next = new Executors([makeAdapter("good", stalled.probe)], makeStore().repo, { cachePath });
    expect(next.info("good")?.readiness.models).toHaveLength(1);
    const invalidation = next.refreshOne("good", { invalidate: true });
    await next.close();
    await invalidation;
    const last = new Executors([good], makeStore().repo, { cachePath });
    expect(last.info("good")?.readiness.models).toHaveLength(0);
    await last.close();
  });

  it("shares native work with a simultaneous manual refresh and retries only failed discovery once", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = vi.fn(async () => {
      await pending;
      return ready();
    });
    const failed: Readiness = { ...ready(), status: "partial", models: [], probeFailure: "catalog" };
    const retry = vi.fn(async () => ready()).mockResolvedValueOnce(failed);
    const empty = vi.fn(async () => ({ ...ready(), models: [] }));
    const login = vi.fn(async () => ({ ...ready(), status: "needs-login" as const, models: [] }));
    const persistent = vi.fn(async () => failed);
    const executors = new Executors(
      [
        makeAdapter("pi", slow),
        makeAdapter("opencode", retry),
        makeAdapter("cline", empty),
        makeAdapter("kiro", login),
        makeAdapter("gemini", persistent),
      ],
      makeStore().repo,
    );
    vi.useFakeTimers();
    cleanup.push(() => {
      vi.useRealTimers();
    });
    const sweep = executors.refresh({ startup: true });
    const manual = executors.refreshOne("pi");
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([sweep, manual]);
    expect(slow).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(persistent).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(retry).toHaveBeenCalledTimes(2);
    expect(empty).toHaveBeenCalledTimes(1);
    expect(login).toHaveBeenCalledTimes(1);
    expect(persistent).toHaveBeenCalledTimes(2);
    expect(executors.info("opencode")?.readiness.models).toHaveLength(1);
    expect(executors.info("gemini")?.readiness.probeFailure).toBe("catalog");
    expect(failed.modelRevision).toBeUndefined();
    await executors.close();
  });

  it("discards an in-flight probe on credential change, even when the previous adapter ignores abort", async () => {
    let finish!: (r: Readiness) => void;
    const old = new Promise<Readiness>((resolve) => {
      finish = resolve;
    });
    const check = vi.fn(async () => ready(null, "new")).mockReturnValueOnce(old);
    const executors = new Executors([makeAdapter("pi", check)], makeStore().repo);
    const sweep = executors.refresh();
    await executors.refreshOne("pi", { invalidate: true });
    finish(ready(null, "old"));
    await sweep;
    expect(executors.info("pi")?.readiness.version).toBe("new");
    await executors.close();
  });

  it("does not renew other adapters' cache TTL and detects a same-count catalog replacement", async () => {
    const cachePath = join(makeTempDir(), "executor-cache.json");
    let clock = 1;
    const options = { cachePath, now: () => clock, cacheTtlMs: 100 };
    const adapters = [
      makeAdapter("pi", async () => {
        const report = ready();
        report.models = report.models.map((m) => ({ ...m, label: String(clock) }));
        return report;
      }),
      makeAdapter("codex", async () => ready()),
    ];
    const executors = new Executors(adapters, makeStore().repo, options);
    await executors.refresh();
    const initial = executors.info("pi")?.readiness.modelRevision;
    clock = 90;
    await executors.refreshOne("pi");
    expect(executors.info("pi")?.readiness.modelRevision).not.toBe(initial);
    await executors.close();
    clock = 110;
    const restored = new Executors(adapters, makeStore().repo, options);
    expect(restored.info("pi")?.readiness.status).toBe("ready");
    expect(restored.info("codex")?.readiness.status).toBe("probing");
    await restored.close();
  });

  it("publishes fast adapters incrementally before slow adapters finish", async () => {
    const { repo, events } = makeStore();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    const fast = makeAdapter("fast", async () => ready(null, "2.0.0"));
    const slow = makeAdapter("slow", async () => {
      await slowGate;
      return ready(null, "3.0.0");
    });

    const executors = new Executors([fast, slow], repo, { publishDebounceMs: 25 });
    const refresh = executors.refresh();

    await expect.poll(() => executors.info("fast")?.readiness.status, { timeout: 1_000 }).toBe("ready");
    await expect.poll(() => events.length, { timeout: 1_000 }).toBe(1);
    expect(events[0]?.executors.find((e) => e.id === "fast")?.readiness.status).toBe("ready");
    expect(events[0]?.executors.find((e) => e.id === "slow")?.readiness.message).toBe("Checking…");

    releaseSlow();
    await refresh;
    expect(events).toHaveLength(2);
    expect(events[1]?.executors.find((e) => e.id === "slow")?.readiness.status).toBe("ready");
  });

  it("hydrates from a valid warm cache, invalidates on binary change, and aborts probes on close", async () => {
    const dir = makeTempDir();
    const binary = join(dir, "fake-cli");
    const cachePath = join(dir, "executor-cache.json");
    writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");

    let clock = 10_000;
    const now = () => clock;

    // 1. Cold run populates cache
    const firstStore = makeStore();
    const first = new Executors([makeAdapter("codex", async () => ready(binary, "1.0.0"))], firstStore.repo, {
      cachePath,
      managedRoot: join(dir, "managed"),
      now,
    });
    expect(first.hasHydrated()).toBe(false);
    await first.refresh();
    expect(firstStore.events).toHaveLength(1);

    // 2. Warm startup serves the catalog without a follow-up native probe.
    const secondStore = makeStore();
    const secondProbe = vi.fn(async () => ready(binary, "1.0.0"));
    const second = new Executors([makeAdapter("codex", secondProbe)], secondStore.repo, {
      cachePath,
      managedRoot: join(dir, "managed"),
      now,
    });
    expect(second.hasHydrated()).toBe(true);
    expect(second.info("codex")?.readiness).toEqual({
      ...ready(binary, "1.0.0"),
      modelRevision: first.info("codex")?.readiness.modelRevision,
      catalogExpiresAt: first.info("codex")?.readiness.catalogExpiresAt,
    });
    vi.useFakeTimers();
    try {
      await second.refresh({ startup: true });
      expect(secondProbe).not.toHaveBeenCalled();
      expect(secondStore.events).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(secondProbe).not.toHaveBeenCalled();
      expect(secondStore.events).toHaveLength(0);
    } finally {
      await second.close();
      vi.useRealTimers();
    }

    // 3. Modifying the binary invalidates the cached entry on startup
    writeFileSync(binary, "#!/bin/sh\necho 1.1.0-updated\n");
    utimesSync(binary, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
    const thirdStore = makeStore();
    const third = new Executors([makeAdapter("codex", async () => ready(binary, "1.1.0"))], thirdStore.repo, {
      cachePath,
      managedRoot: join(dir, "managed"),
      now,
    });
    expect(third.hasHydrated()).toBe(false);
    expect(third.hasProbing()).toBe(true);
    expect(third.info("codex")?.readiness.status).toBe("probing");
    expect(third.info("codex")?.readiness.models).toEqual(ready().models);

    // 3b. refreshOne only re-probes the targeted executor, markNeedsLoginAndRefresh transitions state
    const oneProbe = vi.fn(async () => ready(binary, "1.2.0"));
    const otherProbe = vi.fn(async () => ready(binary, "2.0.0"));
    const targetedStore = makeStore();
    const targeted = new Executors(
      [makeAdapter("codex", oneProbe), makeAdapter("claude", otherProbe)],
      targetedStore.repo,
      { now },
    );
    await targeted.refreshOne("codex");
    expect(oneProbe).toHaveBeenCalledTimes(1);
    expect(otherProbe).toHaveBeenCalledTimes(0);
    expect(targeted.info("codex")?.readiness.version).toBe("1.2.0");
    targeted.markNeedsLoginAndRefresh("codex", "登录已失效");
    expect(targeted.info("codex")?.readiness.status).toBe("needs-login");

    await targeted.refreshOne("codex"); // Join the check started by markNeedsLoginAndRefresh.

    // 3c. refreshRemote enforces a 2s cooldown
    const callsBefore = oneProbe.mock.calls.length;
    await targeted.refreshRemote();
    expect(oneProbe.mock.calls.length).toBe(callsBefore + 1);
    clock += 1_000;
    await targeted.refreshRemote();
    expect(oneProbe.mock.calls.length).toBe(callsBefore + 1);
    clock += 1_500;
    await targeted.refreshRemote();
    expect(oneProbe.mock.calls.length).toBe(callsBefore + 2);

    // 4. Closing aborts in-flight probe AbortSignal
    let observedSignal: AbortSignal | undefined;
    const aborting = new Executors(
      [
        makeAdapter("codex", (signal) => {
          observedSignal = signal;
          return new Promise(() => {});
        }),
      ],
      makeStore().repo,
      { now },
    );
    const pending = aborting.refresh();
    await aborting.close();
    await pending;
    expect(observedSignal?.aborted).toBe(true);

    // 5. Expired readiness cannot grant access, but the previous catalog remains visible.
    clock += 25 * 60 * 60_000;
    writeFileSync(binary, "#!/bin/sh\necho 1.0.0\n");
    const expired = new Executors([makeAdapter("codex", async () => ready(binary, "1.0.0"))], makeStore().repo, {
      cachePath,
      managedRoot: join(dir, "managed"),
      now,
    });
    expect(expired.hasHydrated()).toBe(false);
    expect(expired.info("codex")?.readiness.models).toEqual(ready().models);
  });

  it("guards against transient empty or degraded model catalogs while honoring account switches and confirmed reductions", async () => {
    const model = (id: string, isDefault = false) => ({
      id,
      label: id.toUpperCase(),
      efforts: ["low", "high"],
      defaultEffort: isDefault ? "high" : null,
      isDefault,
    });
    const fullModels = [model("gemini-4-neon", true), model("gemini-4-carbon"), model("claude-opus-5-5")];
    const degradedModels = [model("gemini-4-carbon", true)];

    let currentReadiness: Readiness = {
      status: "ready",
      version: "1.5.22",
      binary: "/usr/local/bin/agy",
      message: null,
      loginCommand: "agy acp --login",
      models: fullModels,
      auth: {
        topology: "single-account",
        state: "authenticated",
        accounts: [
          {
            id: "acct-1",
            provider: "google",
            source: "native_store",
            authKind: "subscription_oauth",
            status: "active",
            email: null,
            displayName: "Antigravity",
            orgOrWorkspace: null,
            plan: null,
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
        ],
        activeAccountId: "acct-1",
        canSwitchAccount: false,
        canLogout: false,
        supportsIsolatedProfiles: true,
        methods: [],
        manualCommand: "agy acp --login",
        lastCheckedAt: 1,
      },
    };

    const executors = new Executors([makeAdapter("agy", async () => currentReadiness)], makeStore().repo);
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
    ]);

    // 1. Transient empty catalog on same binary/version/account preserves prior models.
    currentReadiness = { ...currentReadiness, models: [] };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
    ]);

    // 1b. Transient login/catalog timeout (auth omitted or unknown + empty models) preserves both auth and models.
    const { auth: savedAuth, ...withoutAuth } = currentReadiness;
    if (!savedAuth?.accounts[0]) throw new Error("expected fixture auth");
    const firstAccount = savedAuth.accounts[0];
    currentReadiness = { ...withoutAuth, models: [] };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
    ]);
    expect(executors.info("agy")?.auth?.activeAccountId).toBe("acct-1");
    expect(executors.info("agy")?.auth?.state).toBe("authenticated");

    currentReadiness = {
      ...withoutAuth,
      models: [],
      auth: { ...savedAuth, state: "unknown", accounts: [], activeAccountId: null },
    };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
    ]);
    expect(executors.info("agy")?.auth?.activeAccountId).toBe("acct-1");

    // Restore authenticated readiness before testing shorter-catalog convergence.
    currentReadiness = { ...withoutAuth, auth: savedAuth, models: fullModels };

    // 2. First degraded shorter list merges instead of wiping known models.
    currentReadiness = { ...currentReadiness, models: degradedModels };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "claude-opus-5-5",
    ]);

    // 3. Second consecutive identical shorter list is accepted as authoritative.
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual(["gemini-4-carbon"]);

    // 4. Explicit account switch replaces models and auth immediately.
    currentReadiness = {
      ...withoutAuth,
      models: [model("acct2-model", true)],
      auth: {
        ...savedAuth,
        activeAccountId: "acct-2",
        accounts: [{ ...firstAccount, id: "acct-2", displayName: "Account 2" }],
      },
    };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.auth?.activeAccountId).toBe("acct-2");
    expect(executors.info("agy")?.readiness.models.map((m) => m.id)).toEqual(["acct2-model"]);

    // 5. Full list immediately replaces shorter catalog, and markNeedsLoginAndRefresh clears stale models.
    currentReadiness = { ...currentReadiness, models: fullModels };
    await executors.refreshOne("agy");
    expect(executors.info("agy")?.readiness.models).toHaveLength(3);
    currentReadiness = { ...currentReadiness, status: "needs-login", models: [] };
    executors.markNeedsLoginAndRefresh("agy", "Expired");
    expect(executors.info("agy")?.readiness.models).toEqual([]);
  });

  it("lists external executors in canonical display order without injecting a built-in fallback", () => {
    const { repo } = makeStore();
    const executors = new Executors(
      [
        makeAdapter("opencode", async () => ready()),
        makeAdapter("pi", async () => ready()),
        makeAdapter("agy", async () => ready()),
        makeAdapter("claude", async () => ready()),
        makeAdapter("codex", async () => ready()),
        makeAdapter("grok", async () => ready()),
      ],
      repo,
    );
    expect(executors.list().map((e) => e.id)).toEqual(["codex", "claude", "agy", "pi", "opencode", "grok"]);
    expect(executors.info("ramulus")).toBeNull();
  });

  it("forwards resolveProbeOptions env, extraArgs, and binaryOverride to probe, refreshOne, and modelEffortOptions", async () => {
    const { repo } = makeStore();
    const probeCalls: Array<{
      env?: NodeJS.ProcessEnv | undefined;
      probeOptions?: { extraArgs?: string[]; binaryOverride?: string | null } | undefined;
    }> = [];
    const effortCalls: Array<{
      cwd: string;
      model: string;
      options?: { env?: NodeJS.ProcessEnv; extraArgs?: string[]; binaryOverride?: string | null } | undefined;
    }> = [];

    const cline: AgentAdapter = {
      ...makeAdapter("cline", async () => ready("/custom/bin/cline", "2.1.0")),
      probe: async (_signal, envOverride, probeOptions) => {
        probeCalls.push({ env: envOverride, probeOptions });
        return ready(probeOptions?.binaryOverride ?? "/usr/bin/cline", "2.1.0");
      },
      modelEffortOptions: async (cwd, model, options) => {
        effortCalls.push({ cwd, model, options });
        return { efforts: ["low", "high"], defaultEffort: "high" };
      },
    };
    const fallbackCalls: Array<{ env?: NodeJS.ProcessEnv | undefined }> = [];
    const codex: AgentAdapter = {
      ...makeAdapter("codex", async () => ready("/usr/bin/codex", "1.0.0")),
      probe: async (_signal, envOverride) => {
        fallbackCalls.push({ env: envOverride });
        return ready("/usr/bin/codex", "1.0.0");
      },
    };

    const executors = new Executors([cline, codex], repo, {
      resolveProbeEnv: (id) => (id === "codex" ? { OPENAI_API_KEY: "fallback-key" } : undefined),
      resolveProbeOptions: (id) =>
        id === "cline"
          ? {
              env: { CLINE_DIR: "/profiles/cline-work" },
              extraArgs: ["--config", "/profiles/cline-work"],
              binaryOverride: "/custom/bin/cline",
            }
          : undefined,
    });

    await executors.refresh();
    expect(probeCalls).toEqual([
      {
        env: { CLINE_DIR: "/profiles/cline-work" },
        probeOptions: { extraArgs: ["--config", "/profiles/cline-work"], binaryOverride: "/custom/bin/cline" },
      },
    ]);
    expect(fallbackCalls).toEqual([{ env: { OPENAI_API_KEY: "fallback-key" } }]);
    expect(executors.info("cline")?.readiness.binary).toBe("/custom/bin/cline");

    await executors.refreshOne("cline");
    expect(probeCalls).toHaveLength(2);
    expect(probeCalls[1]).toEqual(probeCalls[0]);

    const efforts = await executors.modelEffortOptions("cline", "/repo", "claude-4");
    expect(efforts).toEqual({ efforts: ["low", "high"], defaultEffort: "high" });
    expect(effortCalls).toEqual([
      {
        cwd: "/repo",
        model: "claude-4",
        options: {
          env: { CLINE_DIR: "/profiles/cline-work" },
          extraArgs: ["--config", "/profiles/cline-work"],
          binaryOverride: "/custom/bin/cline",
        },
      },
    ]);

    // Explicit callOptions override default probe options and use a distinct cache key
    await executors.modelEffortOptions("cline", "/repo", "claude-4", {
      env: { CLINE_DIR: "/profiles/cline-ws" },
      extraArgs: ["--config", "/profiles/cline-ws"],
      binaryOverride: "/ws/bin/cline",
    });
    expect(effortCalls).toHaveLength(2);
    expect(effortCalls[1]?.options).toEqual({
      env: { CLINE_DIR: "/profiles/cline-ws" },
      extraArgs: ["--config", "/profiles/cline-ws"],
      binaryOverride: "/ws/bin/cline",
    });
  });

  it("prewarms dynamic ACP efforts in background, persists across disk cache & refreshes, and serves instant hits without cold spawns", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "executor-cache.json");
    const fakeBin = join(dir, "opencode");
    writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    const { repo } = makeStore();
    let prewarmCalls = 0;
    let coldLookupCalls = 0;
    const makeDynamicOpencode = (): AgentAdapter => {
      const base = makeAdapter("opencode", async () => ({
        status: "ready",
        version: "2.3.2",
        binary: fakeBin,
        message: null,
        loginCommand: "opencode auth login",
        models: [
          { id: "m1", label: "M1", efforts: ["low", "high"], defaultEffort: "low", isDefault: true },
          { id: "m2", label: "M2", efforts: [], defaultEffort: null, isDefault: false },
          { id: "m3", label: "M3", efforts: [], defaultEffort: null, isDefault: false },
        ],
      }));
      return {
        ...base,
        capabilities: () => ({ ...base.capabilities(), modelEffortOptions: true }),
        modelEffortOptions: async (_cwd, model) => {
          coldLookupCalls += 1;
          return model === "m2"
            ? { efforts: ["medium", "high"], defaultEffort: "medium" }
            : { efforts: [], defaultEffort: null };
        },
        prewarmModelEfforts: async ({ models, onBatch }) => {
          prewarmCalls += 1;
          expect(models).toEqual(["m2", "m3"]);
          onBatch({
            m2: { efforts: ["medium", "high"], defaultEffort: "medium", supportsFast: true },
            m3: { efforts: [], defaultEffort: null, supportsFast: false },
          });
          return { complete: true };
        },
      };
    };

    const executors = new Executors([makeDynamicOpencode()], repo, { cachePath, publishDebounceMs: 10 });
    await executors.refresh();
    // Wait briefly for the background prewarm microtask + saveCache to settle
    await new Promise((r) => setTimeout(r, 80));

    expect(prewarmCalls).toBe(1);
    expect(executors.info("opencode")?.capabilities.fastTier).toBe(true);
    const models = executors.info("opencode")?.readiness.models ?? [];
    expect(models.find((m) => m.id === "m1")?.supportsFast).toBe(false);
    expect(models.find((m) => m.id === "m2")).toMatchObject({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
      supportsFast: true,
    });
    expect(models.find((m) => m.id === "m3")).toMatchObject({
      efforts: [],
      defaultEffort: null,
      effortsKnown: true,
      supportsFast: false,
    });

    // Instant 0-spawn hit for both populated m2 and verified-empty m3 across any workspace cwd
    expect(await executors.modelEffortOptions("opencode", "/workspace-a", "m2")).toEqual({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
      supportsFast: true,
    });
    expect(await executors.modelEffortOptions("opencode", "/workspace-b", "m3")).toEqual({
      efforts: [],
      defaultEffort: null,
      supportsFast: false,
    });
    expect(coldLookupCalls).toBe(0);

    // Subsequent refresh carries forward prewarmed efforts and fastTier instead of wiping them or re-prewarming
    await executors.refresh();
    await new Promise((r) => setTimeout(r, 50));
    expect(prewarmCalls).toBe(1);
    expect(executors.info("opencode")?.capabilities.fastTier).toBe(true);
    expect(executors.info("opencode")?.readiness.models.find((m) => m.id === "m2")).toMatchObject({
      efforts: ["medium", "high"],
      supportsFast: true,
    });
    await executors.close();

    // New Host instance hydrates prewarmed efforts and fastTier immediately from disk cache without re-prewarming
    const { repo: repo2 } = makeStore();
    const restored = new Executors([makeDynamicOpencode()], repo2, { cachePath, publishDebounceMs: 10 });
    expect(restored.hasHydrated()).toBe(true);
    expect(restored.info("opencode")?.capabilities.fastTier).toBe(true);
    expect(restored.info("opencode")?.readiness.models.find((m) => m.id === "m2")).toMatchObject({
      efforts: ["medium", "high"],
      defaultEffort: "medium",
      supportsFast: true,
    });
    expect(restored.info("opencode")?.readiness.models.find((m) => m.id === "m3")?.effortsKnown).toBe(true);
    await restored.close();
  });

  it("recovers cached needs-login entries on foreground checkChanges when external terminal login completes", async () => {
    const cachePath = join(makeTempDir(), "executors-login-recovery.json");
    let clock = 1_700_000_000_000;
    const probe = vi
      .fn<() => Promise<Readiness>>()
      .mockResolvedValueOnce({ ...ready(), status: "needs-login", models: [] })
      .mockResolvedValueOnce(ready());

    const first = new Executors([makeAdapter("codex", probe)], makeStore().repo, {
      cachePath,
      now: () => clock,
    });
    await first.refresh();
    expect(first.info("codex")?.readiness.status).toBe("needs-login");
    await first.close();

    // Reopening Host hydrates cached needs-login quietly, then foreground checkChanges picks up external login immediately
    clock += 5 * 60_000;
    const restored = new Executors([makeAdapter("codex", probe)], makeStore().repo, {
      cachePath,
      now: () => clock,
    });
    expect(restored.info("codex")?.readiness.status).toBe("needs-login");
    await restored.checkChanges();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(restored.info("codex")?.readiness.status).toBe("ready");
    await restored.close();
  });
});
