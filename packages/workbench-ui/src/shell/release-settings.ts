import { cacheKey, localBucket, readPolicy } from "@ramulus/client/release-policy";
import {
  acceptReleasePolicy,
  DEFAULT_RELEASE_SETTINGS,
  officialWebAppChannel,
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  type ReleaseAudience,
  releaseSettings,
  type VerifiedReleasePolicy,
  verifyReleasePolicy,
} from "@ramulus/core";
import { useEffect, useRef } from "react";
import type { WorkbenchPlatform } from "../platform.ts";
import type { ClientOS } from "./environment.ts";

const pollMs = 5 * 60_000;

export function watchReleaseSettings(key: string, accept: (policy: VerifiedReleasePolicy) => void) {
  let latest: VerifiedReleasePolicy | undefined;
  let stopped = false;
  let lastCheck = 0;
  let request: { controller: AbortController; timeout: number } | undefined;
  function clearRequest() {
    if (!request) return;
    window.clearTimeout(request.timeout);
    request = undefined;
  }
  async function restore() {
    try {
      const raw = localStorage.getItem(cacheKey);
      if (!raw || raw.length > RELEASE_POLICY_MAX_BYTES) return;
      const cached = await verifyReleasePolicy(JSON.parse(raw), key);
      if (!stopped && (!latest || cached.policy.revision > latest.policy.revision)) {
        latest = cached;
        accept(cached);
      }
    } catch {
      // Ignore local entries that cannot be authenticated.
    }
  }
  async function refresh() {
    if (request || stopped || document.hidden || navigator.onLine === false || Date.now() - lastCheck < 60_000) return;
    lastCheck = Date.now();
    const controller = new AbortController();
    request = { controller, timeout: window.setTimeout(() => controller.abort(), 8000) };
    try {
      const envelope = await readPolicy(controller.signal);
      if (stopped) return;
      const next = await verifyReleasePolicy(envelope, key);
      if (stopped) return;
      acceptReleasePolicy(next, latest);
      if (latest?.policy.revision === next.policy.revision) return;
      latest = next;
      accept(next);
      localStorage.setItem(cacheKey, JSON.stringify(next.envelope));
    } catch {
      // The last authenticated policy remains usable until its own deadline.
    } finally {
      clearRequest();
    }
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === cacheKey) void restore();
  };
  void restore().then(refresh);
  const timer = window.setInterval(refresh, pollMs);
  window.addEventListener("storage", onStorage);
  window.addEventListener("online", refresh);
  document.addEventListener("visibilitychange", refresh);
  return () => {
    stopped = true;
    // An aborted read can settle after the window has been torn down.
    request?.controller.abort();
    clearRequest();
    window.clearInterval(timer);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("online", refresh);
    document.removeEventListener("visibilitychange", refresh);
  };
}

/** Sample at gesture start. A policy arriving during an interaction cannot change its outcome. */
export function useReleaseSettings(platform: WorkbenchPlatform, os: ClientOS) {
  const current = useRef<VerifiedReleasePolicy | undefined>(undefined);
  const bucket = useRef(0);
  useEffect(() => {
    const key = RELEASE_POLICY_PUBLIC_KEY;
    if (
      !key ||
      (platform.kind === "web" && !officialWebAppChannel(location.hostname)) ||
      (platform.kind === "desktop" && !import.meta.env?.VITE_RAMULUS_RELEASE_VERSION)
    )
      return;
    bucket.current = localBucket();
    return watchReleaseSettings(key, (verified) => {
      current.current = verified;
    });
  }, [platform.kind]);
  return () => {
    if (!current.current) return DEFAULT_RELEASE_SETTINGS;
    let audience: ReleaseAudience;
    if (platform.kind === "mobile") {
      const state = platform.mobileUpdates?.getState();
      if (!state?.currentVersion || !["ios", "ipados", "android"].includes(os)) return DEFAULT_RELEASE_SETTINGS;
      audience = {
        platform: os === "android" ? "android" : "ios",
        channel: state.channel,
        version: state.currentVersion,
        bucket: bucket.current,
      };
    } else if (platform.kind === "desktop") {
      const version = import.meta.env?.VITE_RAMULUS_RELEASE_VERSION;
      if (!version || !["macos", "windows", "linux"].includes(os)) return DEFAULT_RELEASE_SETTINGS;
      audience = {
        platform: os === "macos" ? "darwin" : os === "windows" ? "win32" : "linux",
        channel: platform.distribution === "nightly" ? "nightly" : version.includes("-beta.") ? "beta" : "stable",
        version,
        bucket: bucket.current,
      };
    } else {
      const channel = officialWebAppChannel(location.hostname);
      if (!channel || platform.kind !== "web") return DEFAULT_RELEASE_SETTINGS;
      audience = {
        platform: "web",
        channel,
        version: platform.webRelease?.version ?? import.meta.env?.VITE_RAMULUS_RELEASE_VERSION ?? "",
        bucket: bucket.current,
      };
    }
    return releaseSettings(current.current.policy, audience);
  };
}
