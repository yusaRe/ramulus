import { RAMULUS_URLS } from "@ramulus/core/official-urls";
import {
  acceptReleasePolicy,
  type CheckRollout,
  policyReadBackoff,
  RELEASE_POLICY_MAX_BYTES,
  RELEASE_POLICY_PUBLIC_KEY,
  updateDisposition,
  type VerifiedReleasePolicy,
  verifyReleasePolicy,
} from "@ramulus/core/release-policy";

export const cacheKey = "ramulus.release-policy.v1";
const bucketKey = "ramulus.release-bucket.v1";

export function localBucket() {
  const random = Math.floor(Math.random() * 100);
  try {
    const stored = localStorage.getItem(bucketKey);
    if (stored !== null && /^\d{1,2}$/.test(stored)) return Number(stored);
    localStorage.setItem(bucketKey, String(random));
  } catch {
    // Storage may be disabled. Keep the cohort stable for the lifetime of this shell.
  }
  return random;
}

export async function readPolicy(signal: AbortSignal) {
  const request = () =>
    fetch(RAMULUS_URLS.releasePolicy, {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      cache: "no-store",
      signal,
    });
  let response = await request();
  const backoff = policyReadBackoff(response.status, response.headers.get("retry-after"));
  if (backoff !== null) {
    await response.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, backoff));
    signal.throwIfAborted();
    response = await request();
  }
  if (!response.ok || !response.body) throw new Error("Policy unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > RELEASE_POLICY_MAX_BYTES) {
      await reader.cancel();
      throw new Error("Oversized policy");
    }
    text += decoder.decode(value, { stream: true });
  }
  return JSON.parse(text + decoder.decode());
}

/** A store or APK handoff always needs current approval. A cached signature sets the rollback floor. */
export function browserRollout(key = RELEASE_POLICY_PUBLIC_KEY): CheckRollout | undefined {
  if (!key) return undefined;
  const bucket = localBucket();
  let latest: VerifiedReleasePolicy | undefined;
  return async (candidate) => {
    const value = await readPolicy(AbortSignal.timeout(8000));
    const next = await verifyReleasePolicy(value, key);
    const raw = localStorage.getItem(cacheKey);
    if (raw) {
      const saved = await verifyReleasePolicy(JSON.parse(raw), key);
      if (!latest || saved.policy.revision > latest.policy.revision) latest = saved;
    }
    latest = acceptReleasePolicy(next, latest);
    localStorage.setItem(cacheKey, JSON.stringify(next.envelope));
    return updateDisposition(next.policy, candidate, bucket);
  };
}
