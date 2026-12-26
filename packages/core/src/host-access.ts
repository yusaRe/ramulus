import { z } from "zod";
import type { CommandType } from "./commands.ts";
import { DeviceManagement, ManagementDomains } from "./device-management.ts";
import { Snapshot } from "./events.ts";
import { DeviceAccessScope, DeviceCapability, Id, RouteKind } from "./model.ts";

const Key = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/)
  .max(256);
export const AccessSecret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export { DeviceAccessScope, DeviceCapability, RouteKind };

/** Capability shared by the project and workspace management commands. */
export function requiredDeviceManagementCapability(type: CommandType): DeviceCapability | undefined {
  switch (type) {
    case "project.create":
    case "project.rename":
    case "project.setGroupKey":
    case "project.delete":
    case "workspace.rename":
    case "workspace.move":
    case "workspace.archive":
    case "workspace.setAvatar":
    case "worktree.adoptBatch":
    case "worktree.linkAgent":
      return "operate";
    case "workspace.add":
    case "workspace.addBatch":
    case "workspace.create":
    case "workspace.reconcile":
      return "admin";
  }
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

/** True when hostname refers to loopback (`localhost`, `127.0.0.1`, `[::1]`). */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

/** True when hostname is a Tailscale CGNAT IPv4 address (`100.64.0.0/10`, WireGuard-encrypted at L3). */
export function isTailscaleIpv4Hostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  const ipv4 = parseIpv4Octets(normalized);
  if (!ipv4) return false;
  const [a, b] = ipv4;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * True when hostname is on a private local network, Tailscale CGNAT, mDNS `.local`,
 * or loopback interface — safe for direct LAN HTTP without exposing credentials on the public internet.
 */
export function isPrivateOrLocalHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized === "::1") return true;
  if (normalized.endsWith(".local") && normalized.length > ".local".length && !normalized.includes("..")) {
    return true;
  }
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return true;
    if (a === 10) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (normalized.includes(":")) {
    // IPv6 ULA (fc00::/7) or link-local (fe80::/10)
    if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;
    if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;
  }
  return false;
}

function parseUrlSafe(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const tailscaleOrigin = z.url().refine((value) => {
  const url = parseUrlSafe(value);
  if (!url || value !== url.origin) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isTailscaleIpv4Hostname(url.hostname);
}, "Expected an HTTPS Tailscale origin or Tailscale 100.64.0.0/10 HTTP origin");

const lanOrigin = z.url().refine((value) => {
  const url = parseUrlSafe(value);
  if (!url || value !== url.origin) return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && isPrivateOrLocalHostname(url.hostname);
}, "Expected an HTTPS origin or private LAN HTTP origin");

const relayEndpoint = z.url().refine((value) => {
  const url = parseUrlSafe(value);
  if (!url) return false;
  const protocolOk = url.protocol === "wss:" || (url.protocol === "ws:" && isLoopbackHostname(url.hostname));
  return (
    protocolOk &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    (url.pathname === "/" || url.pathname === "/v1/relay")
  );
}, "Expected a WSS Relay endpoint (or loopback ws://)");

export const HostRoute = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("lan"), origin: lanOrigin }),
  z.object({ kind: z.literal("tailscale"), origin: tailscaleOrigin }),
  z.object({ kind: z.literal("relay"), origin: relayEndpoint, hostPublicKey: Key, accessToken: Key }),
]);
export type HostRoute = z.infer<typeof HostRoute>;

export const HostIdentity = z.object({
  hostId: Id,
  dataEpoch: Id,
  instanceId: Id,
  publicKey: Key,
});
export type HostIdentity = z.infer<typeof HostIdentity>;

export const DirectFailureReason = z.enum([
  "nat_blocked",
  "symmetric_nat",
  "udp_blocked",
  "slower_than_relay",
  "host_unsupported",
  "timeout",
  "webrtc_unavailable",
  "signaling_error",
]);
export type DirectFailureReason = z.infer<typeof DirectFailureReason>;

/**
 * Tailscale `netcheck`-style NAT mapping classification derived locally from gathered
 * STUN reflexive (`srflx`) ICE candidates across multiple STUN servers at zero extra packet cost.
 */
export const NatMappingProfile = z.enum(["easy", "hard_symmetric", "udp_blocked", "unknown"]);
export type NatMappingProfile = z.infer<typeof NatMappingProfile>;

export const HostProofDirectCapabilities = z.object({
  dtlsBound: z.boolean().optional(),
  trickleIce: z.boolean().optional(),
  dtls13: z.boolean().optional(),
});
export type HostProofDirectCapabilities = z.infer<typeof HostProofDirectCapabilities>;

export const HostProofRelayCapabilities = z.object({
  muxPing: z.boolean().optional(),
  /** This paired, unmetered Relay session supports SHA-256 on eligible suffixes. */
  unmeteredReprDigest: z.boolean().optional(),
  eventsSnapshot: z.boolean().optional(),
  terminalDuplex: z.boolean().optional(),
  sseCompress: z.boolean().optional(),
  noiseIkKey: Key.optional(),
  noiseIkSig: Key.optional(),
  peerRelayIce: z.boolean().optional(),
  peerRelayUdpRtc: z.boolean().optional(),
  peerRelayUdpEndpoint: z.string().trim().min(1).max(512).optional(),
});
export type HostProofRelayCapabilities = z.infer<typeof HostProofRelayCapabilities>;

const httpsTailscaleOrigin = tailscaleOrigin.refine((origin) => origin.startsWith("https://") && origin.length <= 512);

// Omission means unknown (including older Hosts and a listener still starting).
// Only an authenticated, signed null withdraws previously published LAN addresses.
const publishedLanOrigins = z.array(lanOrigin.max(512)).min(1).max(8).nullable();

export const HostProof = HostIdentity.extend({
  lan: z.object({ origins: publishedLanOrigins, signature: Key }).optional().catch(undefined),
  /** Optional, separately signed for compatibility with the original identity proof. */
  tailscale: z.object({ origin: httpsTailscaleOrigin.nullable(), signature: Key }).optional().catch(undefined),
  nonce: AccessSecret,
  signature: Key,
  sessionOk: z.boolean().optional(),
  /** Only advertised inside an authenticated Relay session. Absent on older Hosts. */
  natTraversal: z.boolean().optional(),
  /** Optional direct-path capabilities advertised by newer Hosts. */
  directCapabilities: HostProofDirectCapabilities.optional(),
  /** Optional transport capabilities advertised by newer Hosts for 0-RTT & single-stream boot. */
  relayCapabilities: HostProofRelayCapabilities.optional(),
});
export type HostProof = z.infer<typeof HostProof>;

export const DIRECT_CHANNEL_LABEL = "ramulus-direct-v1";
/** Optional headers on the paired identity exchange. Older Hosts return a standalone proof. */
export const RELAY_INITIAL_READ = "x-ramulus-initial-read";
export const RELAY_INITIAL_PROOF = "x-ramulus-initial-proof";
export const RELAY_PROOF_NONCE = "x-ramulus-proof-nonce";
export const RELAY_SSE_COMPRESS = "x-ramulus-sse-compress";
/** Optional SSE comment on a paired Relay event stream. No event ID or address. */
export const RELAY_PATH_HINT = ": ramulus-path-change";

/** A data channel does not confer permission to switch either viewer or negotiate another peer. */
export function supportsDirectTransport(path: string): boolean {
  return (
    path !== HostAccessRoutes.directOffer &&
    path !== HostAccessRoutes.directIce &&
    path !== HostAccessRoutes.peerRelay &&
    !/^\/api\/(?:computer|browser)(?:\/|$)/.test(path)
  );
}

// Negotiate only one reliable data channel. Viewer media has separate authorization.
const directSdp = z
  .string()
  .min(1)
  .max(32 * 1024)
  .refine((sdp) => {
    const lines = sdp.split(/\r?\n/);
    if (lines.length > 256 || lines.filter((line) => line.startsWith("a=candidate:")).length > 64) return false;
    const media = lines.filter((line) => line.startsWith("m="));
    return media.length === 1 && /^m=application \d+ UDP\/DTLS\/SCTP webrtc-datachannel$/.test(media[0] ?? "");
  });
/** Return only the single data-channel SDP. ICE routing for this transport
 * is installed locally on both peers and cannot be supplied by a remote offer. */
export function peerIceSdp(sdp: string, endpoint?: string) {
  const lines = directSdp
    .parse(sdp)
    .split(/\r?\n/)
    .filter(Boolean)
    .filter((line) => !/^\s*a\s*=\s*(?:candidate|end-of-candidates|remote-candidates)\b/i.test(line));
  for (const [i, line] of lines.entries()) {
    if (/[\r\0]/.test(line)) throw new Error("Malformed Peer Relay SDP");
    // Only the injected relay candidate may carry a routable address.
    if (line.startsWith("c=")) lines[i] = "c=IN IP4 0.0.0.0";
    if (line.startsWith("o=")) lines[i] = line.replace(/ IN IP[46] \S+$/, " IN IP4 0.0.0.0");
    if (line.startsWith("m=")) lines[i] = line.replace(/^m=application \d+ /, "m=application 9 ");
  }
  if (endpoint) {
    const addr = peerIceAddress(endpoint);
    if (!addr) throw new Error("Invalid Peer Relay ICE endpoint");
    lines.push(
      `a=candidate:1 1 UDP 16777215 ${addr.ip} ${addr.port} typ relay raddr 0.0.0.0 rport 0`,
      "a=end-of-candidates",
    );
  }
  return [...lines, ""].join("\r\n");
}

export function peerIceAddress(endpoint: string) {
  const match = /^udp:\/\/(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(endpoint);
  const ip = match?.[1];
  const port = Number(match?.[2]);
  if (!ip || !port || port > 65535) return;
  const octets = parseIpv4Octets(ip);
  if (
    !octets ||
    octets[0] === 0 ||
    octets[0] >= 224 ||
    (octets[0] === 169 && octets[1] === 254) ||
    octets.join(".") !== ip
  )
    return;
  return { ip, port };
}

export const DirectTransportMode = z.enum(["noise", "dtls-bound"]);
export type DirectTransportMode = z.infer<typeof DirectTransportMode>;

export const DirectOffer = z.object({
  type: z.literal("offer"),
  sdp: directSdp,
  instanceId: Id,
  grantId: Id,
  mode: DirectTransportMode.optional(),
  trickle: z.boolean().optional(),
  clientBinding: AccessSecret.optional(),
});
export type DirectOffer = z.infer<typeof DirectOffer>;
export const DirectAnswer = z.object({
  type: z.literal("answer"),
  sdp: directSdp,
  mode: DirectTransportMode.optional(),
  sessionId: Id.optional(),
  channelBinding: AccessSecret.optional(),
  /** Only DTLS-bound channels can opt into larger client-to-Host frames. */
  maxReceiveFrameBytes: z.number().int().positive().optional(),
});
export type DirectAnswer = z.infer<typeof DirectAnswer>;

const directCandidateLine = z
  .string()
  .min(1)
  .max(512)
  .refine((line) => /^(?:a=)?candidate:/.test(line.trim()));

export const DirectIceBatch = z.object({
  sessionId: Id,
  instanceId: Id,
  grantId: Id,
  candidates: z.array(directCandidateLine).max(32),
  /** Candidates received by the client in a prior response and now durably applied. */
  receivedCandidates: z.array(directCandidateLine).max(8).optional(),
  endOfCandidates: z.boolean().optional(),
});
export type DirectIceBatch = z.infer<typeof DirectIceBatch>;

export const DirectIceResponse = z.object({
  candidates: z.array(directCandidateLine).max(32),
  endOfCandidates: z.boolean().optional(),
});
export type DirectIceResponse = z.infer<typeof DirectIceResponse>;

export function hostProofPayload(identity: HostIdentity, nonce: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify([
      "ramulus-host-v1",
      identity.hostId,
      identity.dataEpoch,
      identity.instanceId,
      identity.publicKey,
      nonce,
    ]),
  );
}

/** Bind route discovery to the requesting device and this particular identity challenge. */
export function tailscaleRoutePayload(identity: HostIdentity, nonce: string, grantId: string, origin: string | null) {
  return new TextEncoder().encode(
    JSON.stringify([
      "ramulus-tailscale-route-v1",
      identity.hostId,
      identity.dataEpoch,
      identity.instanceId,
      identity.publicKey,
      nonce,
      grantId,
      origin,
    ]),
  );
}

export function lanRoutesPayload(
  identity: HostIdentity,
  nonce: string,
  grantId: string,
  origins: readonly string[] | null,
) {
  return new TextEncoder().encode(
    JSON.stringify([
      "ramulus-lan-routes-v1",
      identity.hostId,
      identity.dataEpoch,
      identity.instanceId,
      identity.publicKey,
      nonce,
      grantId,
      origins,
    ]),
  );
}

export const InviteRequest = z.object({
  scope: DeviceAccessScope.default("selected_workspaces"),
  workspaceIds: z.array(Id).max(100).default([]),
  capabilities: z.array(DeviceCapability).min(1).max(DeviceCapability.options.length),
  agentDispatchWorkspaceIds: z.array(Id).max(100).optional(),
  relay: z.boolean().default(false),
  lanOrigin: lanOrigin.optional(),
  extraOrigins: z.array(lanOrigin).max(4).optional(),
});
export type InviteRequest = z.input<typeof InviteRequest>;

export const SHORT_INVITE_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const ShortInviteCode = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
export const ClaimInviteByShortCode = z.object({ shortCode: z.string().trim().min(4).max(24) });
export type ClaimInviteByShortCode = z.infer<typeof ClaimInviteByShortCode>;

/** Normalizes a user-entered 8-char Crockford Base32 short pairing code to `XXXX-XXXX` (or null if invalid). */
export function normalizeShortInviteCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(cleaned)) return null;
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

/** Live-formats partial or full short pairing code input as `XXXX-XXXX` while typing. */
export function formatShortInviteCodeInput(raw: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-HJKMNP-TV-Z]/g, "")
    .slice(0, 8);
  return cleaned.length > 4 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4)}` : cleaned;
}

const ED25519_SPKI_B64_PREFIX = "MCowBQYDK2VwAyEA";

/**
 * Formats an Ed25519 SPKI public key into a human-verifiable 4×4 fingerprint (`AAAA · 1111 · BBBB · 2222`),
 * stripping the constant ASN.1 SPKI header so distinct keys never share an identical visual prefix.
 */
export function formatHostPublicKeyFingerprint(publicKey: string): string {
  const trimmed = publicKey.trim();
  const body = trimmed.startsWith(ED25519_SPKI_B64_PREFIX) ? trimmed.slice(ED25519_SPKI_B64_PREFIX.length) : trimmed;
  const cleaned = body.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!cleaned) return "—";
  return (cleaned.slice(0, 16).match(/.{1,4}/g) ?? [cleaned]).join(" · ");
}

export const HostInvitation = z.object({
  id: Id,
  code: AccessSecret,
  hostId: Id,
  dataEpoch: Id,
  publicKey: Key,
  routes: z.array(HostRoute).min(1).max(8),
  expiresAt: z.number().int(),
  shortCode: ShortInviteCode.optional(),
});
export type HostInvitation = z.infer<typeof HostInvitation>;

export const InvitePreview = z.object({
  id: Id,
  hostId: Id,
  name: z.string(),
  expiresAt: z.number().int(),
  scope: DeviceAccessScope,
  workspaceIds: z.array(Id),
  workspaces: z.array(z.object({ id: Id, name: z.string() })).optional(),
  capabilities: z.array(DeviceCapability),
  agentDispatchWorkspaceIds: z.array(Id).max(100).optional(),
  paths: z.array(RouteKind),
});
export type InvitePreview = z.infer<typeof InvitePreview>;

export const DeviceGrantOrigin = z.enum(["invite", "cloud", "lan"]);
export type DeviceGrantOrigin = z.infer<typeof DeviceGrantOrigin>;

export const DeviceGrant = InvitePreview.omit({ hostId: true, paths: true, workspaces: true }).extend({
  id: Id,
  devicePublicKey: Key,
  paths: z.array(RouteKind),
  revokedAt: z.number().int().nullable(),
  origin: DeviceGrantOrigin.optional(),
  /** Offered by the operator's device list when this Host can extend an existing invitation. */
  canAddTailscale: z.boolean().optional(),
  /** Post-pairing opt-in. Never inferred from admin, cloud account ownership or invitation presets. */
  hostMaintenance: z.boolean().optional(),
  /** Only advertised after pairing. Null means supported but disabled. */
  management: DeviceManagement.nullable().optional(),
});
export type DeviceGrant = z.infer<typeof DeviceGrant>;

export const UpdateDeviceGrant = InviteRequest.pick({
  capabilities: true,
  agentDispatchWorkspaceIds: true,
}).extend({
  management: z.strictObject({ domains: ManagementDomains, expectedRevision: z.uuid().nullable() }).optional(),
  hostMaintenance: z.boolean().optional(),
  addTailscale: z.literal(true).optional(),
});
export type UpdateDeviceGrant = z.infer<typeof UpdateDeviceGrant>;

export const InviteCode = z.object({ id: Id, code: AccessSecret });
export type InviteCode = z.infer<typeof InviteCode>;
export const RedeemInvite = InviteCode.extend({
  name: z.string().trim().min(1).max(120),
  devicePublicKey: Key,
  deviceToken: AccessSecret,
  proof: Key,
});
export type RedeemInvite = z.infer<typeof RedeemInvite>;

// Device-local routing policy survives an interrupted review. It is excluded
// from the invitation, the signed device proof and the redeem request.
const PendingRedemption = RedeemInvite.extend({ allowNatTraversal: z.boolean().optional() });
export type PendingRedemption = z.infer<typeof PendingRedemption>;

export const RemoteHostBinding = HostInvitation.pick({
  hostId: true,
  dataEpoch: true,
  publicKey: true,
  routes: true,
}).extend({
  name: z.string().max(120),
  alias: z.string().trim().max(120).optional(),
  grant: DeviceGrant,
  /** Tracks only addresses learned from the authenticated Host, preserving manual invitation routes. */
  syncedTailscaleOrigin: httpsTailscaleOrigin.optional(),
  syncedLanOrigins: publishedLanOrigins.optional(),
  token: AccessSecret,
  mode: z.union([z.literal("auto"), RouteKind]),
  allowNatTraversal: z.boolean().optional(),
});
export type RemoteHostBinding = z.infer<typeof RemoteHostBinding>;
export const RotateDeviceToken = z.object({ token: AccessSecret });

export const CachedHostTree = z.object({
  observedAt: z.number().int(),
  grantId: Id,
  tree: Snapshot.pick({ host: true, executors: true, projects: true, workspaces: true, agents: true }),
});
export type CachedHostTree = z.infer<typeof CachedHostTree>;

export const HostBindingsDocument = z.object({
  // Local device choice. Absent until a decision is saved. Never sent in a grant.
  aiSharing: z.boolean().optional(),
  hosts: z
    .array(
      z.object({
        binding: RemoteHostBinding,
        enabled: z.boolean(),
        cached: CachedHostTree.optional(),
      }),
    )
    .max(32),
  pending: z
    .object({
      invitation: HostInvitation,
      input: PendingRedemption,
      name: z.string().max(120),
      aiSharing: z.boolean().optional(),
    })
    .nullable(),
  pendingRotation: z.object({ hostId: Id, grantId: Id, token: AccessSecret }).optional(),
});
export type HostBindingsDocument = z.infer<typeof HostBindingsDocument>;

const ConnectionReview = z.object({
  invitation: HostInvitation,
  input: PendingRedemption,
  preview: InvitePreview,
  alias: z.string().min(1).max(120).optional(),
});
export type ConnectionReview = z.infer<typeof ConnectionReview>;

export const HostConnections = z.object({
  revision: z.number().int().nonnegative(),
  desktopImported: z.boolean().optional(),
  hosts: z.array(z.object({ binding: RemoteHostBinding, enabled: z.boolean(), reviewId: Id.optional() })).max(32),
  reviews: z.array(ConnectionReview).max(32),
  pendingRotation: HostBindingsDocument.shape.pendingRotation,
});
export type HostConnections = z.infer<typeof HostConnections>;

const LEGACY_OPERATE_CAPS = new Set([
  "operate",
  "run",
  "answer",
  "stop",
  "configure",
  "terminal",
  "companion",
  "plans",
  "library",
  "projects",
  "worktrees",
]);
const LEGACY_COMPUTER_CAPS = new Set(["computer", "computer.view", "computer.control"]);
const LEGACY_ADMIN_CAPS = new Set(["admin", "register", "manage_software", "manage_auth"]);
const CANONICAL_CAP_ORDER: readonly DeviceCapability[] = ["read", "operate", "computer", "admin", "dispatch"];

/**
 * Normalizes pre-v22 persisted device grant capabilities into the converged 5-item `DeviceCapability` set.
 * Unknown/unrecognized capability strings are preserved untouched so strict Zod validation still rejects corruption.
 */
export function normalizePersistedDeviceCapabilities(
  rawCaps: unknown,
  dispatchWorkspaceIds?: unknown,
): { capabilities: unknown; migrated: boolean } {
  if (!Array.isArray(rawCaps)) return { capabilities: rawCaps, migrated: false };
  const mapped = new Set<DeviceCapability>();
  const unknownItems: unknown[] = [];
  let sawLegacy = false;
  for (const item of rawCaps) {
    if (typeof item !== "string") {
      unknownItems.push(item);
      continue;
    }
    if (item === "read") {
      mapped.add("read");
    } else if (LEGACY_OPERATE_CAPS.has(item)) {
      if (item !== "operate") sawLegacy = true;
      mapped.add("operate");
    } else if (LEGACY_COMPUTER_CAPS.has(item)) {
      if (item !== "computer") sawLegacy = true;
      mapped.add("computer");
    } else if (LEGACY_ADMIN_CAPS.has(item)) {
      if (item !== "admin") sawLegacy = true;
      mapped.add("admin");
    } else if (item === "dispatch") {
      mapped.add("dispatch");
    } else {
      unknownItems.push(item);
    }
  }
  if (unknownItems.length > 0) {
    return { capabilities: rawCaps, migrated: false };
  }
  const hasDispatchWorkspaces = Array.isArray(dispatchWorkspaceIds) && dispatchWorkspaceIds.length > 0;
  if (hasDispatchWorkspaces && !mapped.has("dispatch")) {
    mapped.add("dispatch");
    sawLegacy = true;
  }
  if (mapped.size > 0 && !mapped.has("read")) {
    mapped.add("read");
    sawLegacy = true;
  }
  const canonical = CANONICAL_CAP_ORDER.filter((cap) => mapped.has(cap));
  const migrated =
    sawLegacy || canonical.length !== rawCaps.length || canonical.some((cap, idx) => rawCaps[idx] !== cap);
  return { capabilities: migrated ? canonical : rawCaps, migrated };
}

function normalizePersistedGrantObject(rawGrant: unknown): { grant: unknown; migrated: boolean } {
  if (!rawGrant || typeof rawGrant !== "object" || Array.isArray(rawGrant)) {
    return { grant: rawGrant, migrated: false };
  }
  const record = rawGrant as Record<string, unknown>;
  const { capabilities, migrated } = normalizePersistedDeviceCapabilities(
    record.capabilities,
    record.agentDispatchWorkspaceIds,
  );
  if (!migrated) return { grant: rawGrant, migrated: false };
  return { grant: { ...record, capabilities }, migrated: true };
}

function normalizePersistedHostRows(rawHosts: unknown): { hosts: unknown; migrated: boolean } {
  if (!Array.isArray(rawHosts)) return { hosts: rawHosts, migrated: false };
  let migrated = false;
  const nextHosts = rawHosts.map((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return row;
    const rowRec = row as Record<string, unknown>;
    const binding = rowRec.binding;
    if (!binding || typeof binding !== "object" || Array.isArray(binding)) return row;
    const bindingRec = binding as Record<string, unknown>;
    const normalizedGrant = normalizePersistedGrantObject(bindingRec.grant);
    if (!normalizedGrant.migrated) return row;
    migrated = true;
    return { ...rowRec, binding: { ...bindingRec, grant: normalizedGrant.grant } };
  });
  return { hosts: migrated ? nextHosts : rawHosts, migrated };
}

/** Migrates pre-v22 capability names inside a persisted `HostBindingsDocument` before Zod validation. */
export function normalizePersistedHostBindingsDocument(raw: unknown): { value: unknown; migrated: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { value: raw, migrated: false };
  const record = raw as Record<string, unknown>;
  const { hosts, migrated } = normalizePersistedHostRows(record.hosts);
  if (!migrated) return { value: raw, migrated: false };
  return { value: { ...record, hosts }, migrated: true };
}

/** Migrates pre-v22 capability names inside a persisted `HostConnections` vault document before Zod validation. */
export function normalizePersistedHostConnections(raw: unknown): { value: unknown; migrated: boolean } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { value: raw, migrated: false };
  const record = raw as Record<string, unknown>;
  const hostsRes = normalizePersistedHostRows(record.hosts);
  let reviewsMigrated = false;
  const nextReviews = Array.isArray(record.reviews)
    ? record.reviews.map((review) => {
        if (!review || typeof review !== "object" || Array.isArray(review)) return review;
        const revRec = review as Record<string, unknown>;
        const normalizedPreview = normalizePersistedGrantObject(revRec.preview);
        if (!normalizedPreview.migrated) return review;
        reviewsMigrated = true;
        return { ...revRec, preview: normalizedPreview.grant };
      })
    : record.reviews;
  const migrated = hostsRes.migrated || reviewsMigrated;
  if (!migrated) return { value: raw, migrated: false };
  return {
    value: {
      ...record,
      hosts: hostsRes.hosts,
      ...(Array.isArray(record.reviews) ? { reviews: nextReviews } : {}),
    },
    migrated: true,
  };
}

export function deviceProofPayload(
  hostId: string,
  input: Omit<RedeemInvite, "proof" | "code">,
): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(
    JSON.stringify(["ramulus-device-v1", hostId, input.id, input.name, input.devicePublicKey, input.deviceToken]),
  );
}

export const HostAccessRoutes = {
  connections: "/api/host/connections",
  proof: "/api/host/identity",
  invitations: "/api/host/invitations",
  claim: "/api/host/invitations/claim",
  preview: "/api/host/invitations/preview",
  redeem: "/api/host/invitations/redeem",
  cloudClaim: "/api/host/cloud-claim",
  devices: "/api/host/devices",
  management: "/api/host/device-session/management",
  managementReview: (id: string) => `/api/host/devices/${encodeURIComponent(id)}/management`,
  sessionGrant: "/api/host/device-session/grant",
  device: (id: string) => `/api/host/devices/${encodeURIComponent(id)}`,
  session: "/api/host/session",
  directOffer: "/api/host/session/direct",
  directIce: "/api/host/session/direct/ice",
  peerRelay: "/api/host/session/peer-relay",
  rotate: "/api/host/session/rotate",
  receipt: (id: string) => `/api/receipts/${encodeURIComponent(id)}`,
} as const;
