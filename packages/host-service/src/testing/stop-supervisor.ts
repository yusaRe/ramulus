import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Discovery,
  discoveryPath,
  processExists,
  readJournal,
  readJson,
  requestSupervisor,
} from "../private-state.ts";

/**
 * Gracefully stops any supervisor (and managed Host) running for `home` across POSIX and Windows.
 * Uses the authenticated loopback `POST /shutdown` control endpoint first, falling back to `SIGTERM`,
 * while releasing any `testing/host.ts` closing gate so teardown never leaks handles.
 */
export async function stopTestSupervisor(home: string, timeoutMs = 8_000): Promise<void> {
  const disc = readJson<Discovery>(discoveryPath(home));
  const managedPid = readJournal(home).managed?.pid ?? null;
  const trackedPids = new Set<number>();
  if (disc?.pid && processExists(disc.pid)) trackedPids.add(disc.pid);
  if (managedPid && processExists(managedPid)) trackedPids.add(managedPid);
  if (trackedPids.size === 0) return;

  let requestedGracefully = false;
  if (disc?.pid && processExists(disc.pid) && disc.baseUrl && disc.token) {
    try {
      await requestSupervisor(disc, "/shutdown", { pid: disc.pid }, 2_000);
      requestedGracefully = true;
    } catch {
      requestedGracefully = false;
    }
  }

  if (!requestedGracefully) {
    for (const pid of trackedPids) {
      if (!processExists(pid)) continue;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already exited concurrently.
      }
    }
  }

  const closing = join(home, "closing");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(closing)) {
      try {
        writeFileSync(closing, "allow exit");
      } catch {
        // Ignore transient write races during shutdown.
      }
    }
    const latestManagedPid = readJournal(home).managed?.pid ?? null;
    if (latestManagedPid && processExists(latestManagedPid)) trackedPids.add(latestManagedPid);
    if ([...trackedPids].every((pid) => !processExists(pid))) return;
    await delay(30);
  }

  for (const pid of trackedPids) {
    if (!processExists(pid)) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited concurrently.
    }
  }
  const killDeadline = Date.now() + 2_000;
  while (Date.now() < killDeadline && [...trackedPids].some((pid) => processExists(pid))) {
    await delay(30);
  }
}

export function removeTestDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}
