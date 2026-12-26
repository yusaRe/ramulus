// Named namespace access lets the offline worker bundle only the validators used here.
import * as z from "zod";

// An offline, reviewed trust anchor. Never learn this key from the feed or a device preference.
// Publisher and clients use the same base64 DER SPKI (P-256).
export const RELEASE_POLICY_PUBLIC_KEY: string =
  "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEG+Ftx3aKhE/2Lg2kJEjwxSQ0DJIFvtbEU0V/Sof5/Epsj0CUS0FCMMakRR00keeA6/qFkfhujruyF0Ey5pnO7A==";
export const RELEASE_POLICY_MAX_BYTES = 64 * 1024;

/** Allow a single retry for transient policy reads under the original request deadline. */
export function policyReadBackoff(status: number, retryAfter: string | null) {
  if (![502, 503, 504].includes(status)) return null;
  if (retryAfter === null) return 250;
  return /^[01]$/.test(retryAfter) ? Number(retryAfter) * 1000 : null;
}

const Channel = z.enum(["stable", "beta", "nightly"]);
const Platform = z.enum(["darwin", "win32", "linux", "ios", "android", "web"]);
const Version = z.string().regex(/^[0-9][0-9a-z.-]{0,49}$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const Component = z.enum(["desktop", "web", "android", "ios", "cli"]);
const Rollout = z
  .strictObject({
    component: Component,
    channel: Channel,
    version: Version,
    percent: z.int().min(0).max(100),
    sha256: z.array(Digest).min(1).max(12).optional(),
    revision: z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .optional(),
    platforms: z.array(Platform).min(1).max(6).optional(),
    versions: z.array(Version).min(1).max(100).optional(),
    prefetch: z.boolean().optional(),
  })
  .superRefine((rule, ctx) => {
    const reject = (message: string) => ctx.addIssue({ code: "custom", message });
    if (rule.component === "web") {
      if (!rule.revision || rule.sha256) reject("Web updates must pin their deployed commit");
    } else {
      const expected = rule.version.includes("-nightly.")
        ? "nightly"
        : rule.version.includes("-beta.")
          ? "beta"
          : "stable";
      if (rule.channel !== expected || !/^\d+\.\d+\.\d+(?:-(?:nightly|beta)\.\d+)?$/.test(rule.version))
        reject("Update channel and version disagree");
      if (
        (rule.component === "desktop" ||
          rule.component === "cli" ||
          (rule.component === "android" && rule.channel === "nightly")) &&
        !rule.sha256
      )
        reject("Pin the approved installer digests");
      if ((rule.component === "cli" || rule.component === "ios") && rule.channel === "nightly")
        reject("Unsupported Nightly component");
      if (rule.component !== "desktop" && rule.revision) reject("Unexpected commit");
      if (rule.component === "ios" && rule.sha256) reject("iOS updates use the store version");
    }
    if (rule.prefetch !== undefined && !(rule.component === "android" && rule.channel === "nightly"))
      reject("Only direct Nightly APKs support background staging");
  });
const Patch = z.strictObject({
  scope: z.enum(["desktop", "standalone", "all"]).optional(),
  version: z
    .string()
    .regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-beta\.(0|[1-9]\d{0,8})|-nightly\.[1-9]\d{0,8})?$/),
  sha256: z.array(Digest).min(1).max(8),
});
const Rule = z
  .strictObject({
    platforms: z.array(Platform).min(1).max(6).optional(),
    channels: z.array(Channel).min(1).max(3).optional(),
    versions: z.array(Version).min(1).max(100).optional(),
    percent: z.int().min(0).max(100).optional(),
    mobileSwipeBack: z.boolean().optional(),
    swipeBackPercent: z.int().min(25).max(60).optional(),
    hostPatch: Patch.nullable().optional(),
  })
  .refine(
    (rule) => rule.mobileSwipeBack !== undefined || rule.swipeBackPercent !== undefined || rule.hostPatch !== undefined,
  )
  .refine(
    (rule) =>
      !rule.hostPatch?.version.includes("-nightly.") || (rule.channels?.length === 1 && rule.channels[0] === "nightly"),
    "Nightly Host patches require an explicit Nightly-only rule",
  );

export const ReleasePolicyConfig = z.strictObject({
  schema: z.literal(1),
  revision: z.int().positive(),
  ttlHours: z
    .int()
    .min(1)
    .max(24 * 30),
  rules: z.array(Rule).max(100),
  rollouts: z
    .array(Rollout)
    .max(64)
    .refine(
      (rows) => new Set(rows.map((row) => `${row.component}:${row.channel}`)).size === rows.length,
      "Only one target per component and channel",
    )
    .optional(),
  paused: z
    .array(z.union([Component, z.literal("host")]))
    .max(6)
    .optional(),
  disabled: z.array(z.enum(["mobileSwipeBack", "hostPatch"])).max(2),
});
const Policy = ReleasePolicyConfig.extend({ issuedAt: z.int().positive() });
export type ReleasePolicy = z.infer<typeof Policy>;
export interface ReleaseAudience {
  platform: z.infer<typeof Platform>;
  channel: z.infer<typeof Channel>;
  version: string;
  /** Local, stable percentile in [0, 100). Never sent to the publisher. */
  bucket: number;
}
export interface UpdateCandidate {
  component: z.infer<typeof Component>;
  channel: ReleaseAudience["channel"];
  platform: ReleaseAudience["platform"];
  installed: string;
  version: string;
  sha256?: string | undefined;
  revision?: string | undefined;
}

export type UpdateDisposition = "hold" | "offer" | "prefetch";
export type CheckRollout = (candidate: UpdateCandidate) => Promise<UpdateDisposition>;

/** Narrow an existing, independently validated offer. No policy can supply a URL or start an install. */
export function updateDisposition(
  policy: ReleasePolicy,
  candidate: UpdateCandidate,
  bucket: number,
  now = Date.now(),
): UpdateDisposition {
  if (now < policy.issuedAt || now >= policyExpiry(policy) || policy.paused?.includes(candidate.component))
    return "hold";
  const rule = policy.rollouts?.find(
    (item) => item.component === candidate.component && item.channel === candidate.channel,
  );
  if (!rule) return "offer";
  if (
    !(bucket >= 0 && bucket < rule.percent) ||
    rule.version !== candidate.version ||
    (rule.platforms && !rule.platforms.includes(candidate.platform)) ||
    (rule.versions && !rule.versions.includes(candidate.installed)) ||
    (rule.revision && rule.revision !== candidate.revision) ||
    (candidate.sha256 ? !rule.sha256?.includes(candidate.sha256) : rule.sha256 !== undefined)
  )
    return "hold";
  return rule.prefetch ? "prefetch" : "offer";
}

export interface ReleaseSettings {
  mobileSwipeBack: boolean;
  swipeBackPercent: number;
  hostPatch: z.infer<typeof Patch> | null;
}
export const DEFAULT_RELEASE_SETTINGS: Readonly<ReleaseSettings> = {
  mobileSwipeBack: true,
  swipeBackPercent: 36,
  hostPatch: null,
};

export function policyExpiry(policy: ReleasePolicy) {
  return policy.issuedAt + policy.ttlHours * 3600_000;
}

export function releaseSettings(policy: ReleasePolicy, audience: ReleaseAudience, now = Date.now()): ReleaseSettings {
  const result = { ...DEFAULT_RELEASE_SETTINGS };
  if (policy.issuedAt > now || policyExpiry(policy) <= now || !(audience.bucket >= 0 && audience.bucket < 100))
    return result;
  for (const rule of policy.rules) {
    if (rule.platforms && !rule.platforms.includes(audience.platform)) continue;
    if (rule.channels && !rule.channels.includes(audience.channel)) continue;
    if (rule.versions && !rule.versions.includes(audience.version)) continue;
    if (audience.bucket >= (rule.percent ?? 100)) continue;
    if (rule.mobileSwipeBack !== undefined) result.mobileSwipeBack = rule.mobileSwipeBack;
    if (rule.swipeBackPercent !== undefined) result.swipeBackPercent = rule.swipeBackPercent;
    if (rule.hostPatch !== undefined) result.hostPatch = rule.hostPatch;
  }
  if (policy.disabled.includes("mobileSwipeBack")) result.mobileSwipeBack = false;
  if (policy.disabled.includes("hostPatch") || policy.paused?.includes("host")) result.hostPatch = null;
  return result;
}

const Envelope = z.strictObject({ payload: z.string().max(48 * 1024), signature: z.string().length(88) });
function decode(encoded: string) {
  return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
}
/** Verify exact signed bytes before parsing. An expired policy still establishes the replay floor. */
export async function verifyReleasePolicy(value: unknown, publicKey = RELEASE_POLICY_PUBLIC_KEY) {
  if (!publicKey) throw new Error("Release policy key unavailable");
  const envelope = Envelope.parse(value);
  const key = await crypto.subtle.importKey("spki", decode(publicKey), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
  if (
    !(await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      decode(envelope.signature),
      new TextEncoder().encode(envelope.payload),
    ))
  )
    throw new Error("Invalid release policy signature");
  const policy = Policy.parse(JSON.parse(envelope.payload));
  return { policy, envelope };
}

export type VerifiedReleasePolicy = Awaited<ReturnType<typeof verifyReleasePolicy>>;
export function acceptReleasePolicy(next: VerifiedReleasePolicy, prior?: VerifiedReleasePolicy, now = Date.now()) {
  if (
    next.policy.issuedAt > now ||
    policyExpiry(next.policy) <= now ||
    (prior &&
      (next.policy.revision < prior.policy.revision ||
        (next.policy.revision === prior.policy.revision && next.envelope.payload !== prior.envelope.payload)))
  ) {
    throw new Error("Stale or conflicting release policy");
  }
  return next;
}
