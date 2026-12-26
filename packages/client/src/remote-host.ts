import {
  type CloudHostDirectoryEntry,
  cloudClaimProofPayload,
  DeviceGrant,
  deviceProofPayload,
  HostAccessRoutes,
  type HostBindingsDocument,
  HostInvitation,
  HostProof,
  type HostProofDirectCapabilities,
  type HostProofRelayCapabilities,
  HostRoute,
  hostProofPayload,
  InvitePreview,
  isLoopbackHostname,
  isPrivateOrLocalHostname,
  isTailscaleIpv4Hostname,
  lanRoutesPayload,
  normalizeShortInviteCode,
  PeerRelayDescriptor,
  type PeerRelayTransport,
  type PendingRedemption,
  parseCloudHostRoutes,
  peerIceAddress,
  QWEN_PCM_TYPE,
  RELAY_INITIAL_PROOF,
  RELAY_INITIAL_READ,
  RELAY_RESUME_DIGEST_PREFERENCE,
  type RemoteHostBinding,
  type RouteKind,
  Routes,
  supportsDirectTransport,
  tailscaleRoutePayload,
} from "@ramulus/core";
import { createDirectPath, type DirectPathDiagnostics, type DirectRtc, type UdpPeerLink } from "./direct-path.ts";
import { createHostClient, HostRequestError } from "./host-client.ts";
import {
  computeAdaptiveTimeoutMs,
  computeDirectHedgeDelayMs,
  createLinkQualityTracker,
  type LinkQualitySummary,
  type LowBandwidthMode,
} from "./link-quality.ts";
import { PeerDownloadHistory, readWithStandby } from "./peer-downloads.ts";
import { SseTimeoutError } from "./sse.ts";

type BoundIdentity = Pick<HostInvitation, "hostId" | "dataEpoch" | "publicKey">;
export interface NativePeerDial {
  endpoint: string;
  hostId: string;
  hostPublicKey: string;
  instanceId: string;
  dataEpoch: string;
  grantId: string;
  headers: Record<string, string>;
  signal: AbortSignal;
  close: () => void;
}

export type { DirectRtc } from "./direct-path.ts";
export type RouteFetch = ((route: HostRoute, hostId: string) => typeof fetch) & {
  nativeDirect?: {
    policy: () => AbortSignal;
    create: (route: Extract<HostRoute, { kind: "relay" }>, hostId: string) => DirectRtc;
  };
  /** Host adapters can expose mux-only response timing without a browser transport import. */
  relayResponseTime?: (response: Response) => number | undefined;
  /** Optional non-dialing access to a native Relay session owned by the adapter. */
  relaySession?: (
    route: Extract<HostRoute, { kind: "relay" }>,
    hostId: string,
  ) =>
    | {
        connected?: () => boolean;
        pacingLegacyDownloads?: () => boolean;
        probe?: (timeoutMs: number) => Promise<number>;
        idle: () => Promise<void> | undefined;
        suspend: (graceMs: number) => boolean;
        ping?: (timeoutMs: number) => Promise<number>;
      }
    | undefined;
  peerRelay?: {
    endpoint: string;
    open: (route: Extract<HostRoute, { kind: "relay" }>, input: NativePeerDial) => Promise<UdpPeerLink>;
  };
};
export type { RemoteHostBinding } from "@ramulus/core";
export type { DirectPathDiagnostics } from "./direct-path.ts";
export type { LinkQualityGrade, LinkQualitySummary, LowBandwidthMode, WeakNetReason } from "./link-quality.ts";

const VIRTUAL_ORIGIN = "https://ramulus-host.invalid";
const ROUTE_GRACE_MS = 120;
const ROUTE_COOLDOWN_STEPS_MS = [15_000, 60_000, 300_000] as const;
const DIRECT_DISCOVERY_MS = [2_000, 8_000, 30_000, 60_000] as const;
const RECENT_DIRECT_RETRY_MS = 5_000;
const RECENT_DIRECT_WINDOW_MS = 5 * 60_000;
const ROUTE_PROBE_FRESH_MS = 60_000;
const PREFERRED_ROUTE_CONFIRM_MIN_MS = 1_500;
const WIFI_LAN_CONFIRM_MS = 350;
const NETWORK_RECHECK_COALESCE_MS = 1_000;
const LATENCY_QUICK_REFRESH_MS = 1_500;
const LATENCY_SPIKE_CONFIRM_MS = 3_500;
const LATENCY_DEGRADED_REFRESH_MS = 10_000;
const LATENCY_FOREGROUND_SETTLE_MS = 3_000;
const LATENCY_REFRESH_MS = 30_000;
const RELAY_LATENCY_REFRESH_MS = 180_000;
const LATENCY_SAMPLE_MAX_AGE_MS = 65_000;
const RELAY_LATENCY_SAMPLE_MAX_AGE_MS = 240_000;
const RELAY_SUSPEND_GRACE_MS = 60_000;
const LATENCY_AUTH_REVALIDATE_MS = 5 * 60_000;
const LATENCY_WINDOW_SIZE = 5;
const LATENCY_CONFIRM_MIN_CHANGE_MS = 100;
const LATENCY_DEGRADED_THRESHOLD_MS = 300;
const LATENCY_DEADBAND_MIN_MS = 8;
const LATENCY_DEADBAND_RATIO = 0.18;
// Leave room for a missed HTTP connection between 15s direct or 110s
// Relay heartbeats. Repeated failures still break through this protection.
const LIVE_SSE_ERROR_PROTECT_WINDOW_MS = 18_000;
const RELAY_SSE_ERROR_PROTECT_WINDOW_MS = 125_000;
const READ_CHECK_MS = 1_500;
const READ_CHECK_COOLDOWN_MS = 5_000;

/**
 * True only for local-network addresses (`192.168.x.x`, `10.x.x.x`, `172.16-31.x.x`, `.local`, loopback).
 * Public HTTPS origins (such as custom reverse-proxy HTTPS domains)
 * share `kind: "lan"` in the schema but are WAN-reachable over cellular and need WAN timeouts.
 */
function isPrivateLanRoute(route: HostRoute): boolean {
  if (route.kind !== "lan") return false;
  try {
    return isPrivateOrLocalHostname(new URL(route.origin).hostname);
  } catch {
    return false;
  }
}

const plainLan = (route: HostRoute) => route.kind === "lan" && route.origin.startsWith("http://");

function routeTimeoutMs(route: HostRoute): number {
  if (route.kind === "relay") return 8_000;
  if (route.kind === "tailscale") return 5_000;
  return isPrivateLanRoute(route) ? 2_500 : 6_000;
}

function routeRank(route: HostRoute, onCellular = false): number {
  if (onCellular) {
    if (route.kind === "tailscale") return 0;
    if (route.kind === "lan") return isPrivateLanRoute(route) ? 3 : 1;
    return 2; // relay
  }
  if (route.kind === "lan") return isPrivateLanRoute(route) ? 0 : 2;
  if (route.kind === "tailscale") return 1;
  return 3; // relay
}

function routeStaggerMs(route: HostRoute, onCellular = false, hasTailscale = true): number {
  if (onCellular) {
    if (route.kind === "tailscale") return 0;
    if (route.kind === "lan") return isPrivateLanRoute(route) ? 700 : 150;
    return hasTailscale ? 280 : 150; // relay (fast cellular handoff while giving healthy Tailscale grace)
  }
  if (route.kind === "lan") return isPrivateLanRoute(route) ? 0 : 200;
  if (route.kind === "tailscale") return 150;
  // When Tailscale is present, wait 350ms so healthy Tailscale (150ms + 120ms grace) settles without waking Relay DO.
  // Without Tailscale (common LAN + Relay pair), use RFC 8305 250ms Happy Eyeballs stagger.
  return hasTailscale ? 350 : 250;
}

function detectBrowserCellular(): boolean {
  const nav = globalThis.navigator as (Navigator & { connection?: { type?: string } }) | undefined;
  return nav?.connection?.type === "cellular";
}
const isLargeLatencyChange = (left: number, right: number) =>
  Math.abs(left - right) >= Math.max(LATENCY_CONFIRM_MIN_CHANGE_MS, Math.min(left, right));
const rttQualityBucket = (ms: number): 0 | 1 | 2 => (ms > 300 ? 2 : ms > 120 ? 1 : 0);
function stabilizeDisplayRtt(prevDisplayed: number | undefined, candidate: number): number {
  if (prevDisplayed === undefined) return candidate;
  if (rttQualityBucket(prevDisplayed) !== rttQualityBucket(candidate)) return candidate;
  const threshold = Math.max(
    LATENCY_DEADBAND_MIN_MS,
    Math.round(Math.min(prevDisplayed, candidate) * LATENCY_DEADBAND_RATIO),
  );
  return Math.abs(candidate - prevDisplayed) >= threshold ? candidate : prevDisplayed;
}
function computeFilteredLatency(
  prior: { ms: number; at: number; warmSamples: number[] } | null,
  sample: number,
): { ms: number; warmSamples: number[] } {
  const prevSamples = prior?.warmSamples ?? [];
  const prevDisplayed = prior?.ms;
  // Confirmed sustained degradation: two consecutive spaced slow probes (e.g. 3.5s apart) indicate
  // real link/Host slowdown rather than a single transient burst. Report the lower of the two spikes
  // and reset the window so recovery is equally responsive once the slowdown clears.
  if (
    prevDisplayed !== undefined &&
    sample > prevDisplayed &&
    isLargeLatencyChange(sample, prevDisplayed) &&
    prevSamples.length >= 1
  ) {
    const lastPrev = prevSamples.at(-1);
    if (lastPrev !== undefined && lastPrev > prevDisplayed && isLargeLatencyChange(lastPrev, prevDisplayed)) {
      const degradedSamples = [lastPrev, sample];
      return { ms: Math.min(lastPrev, sample), warmSamples: degradedSamples };
    }
  }
  // Fast recovery: once a degraded direct route produces two consecutive healthy samples,
  // drop straight to the healthy reading instead of waiting for old spikes to age out of the window.
  if (
    prevDisplayed !== undefined &&
    prevDisplayed >= LATENCY_DEGRADED_THRESHOLD_MS &&
    sample < prevDisplayed * 0.5 &&
    prevSamples.length >= 1
  ) {
    const lastPrev = prevSamples.at(-1);
    if (lastPrev !== undefined && lastPrev < prevDisplayed * 0.5) {
      const fastSamples = [lastPrev, sample];
      return { ms: Math.round((lastPrev + sample) / 2), warmSamples: fastSamples };
    }
  }
  const warmSamples = [...prevSamples.slice(-(LATENCY_WINDOW_SIZE - 1)), sample];
  let candidate = sample;
  if (warmSamples.length === 1) {
    // Replace a slow cold proof immediately with a fast warm sample, but confirm a sharp upward spike.
    if (prevDisplayed !== undefined && sample > prevDisplayed && isLargeLatencyChange(sample, prevDisplayed)) {
      candidate = prevDisplayed;
    }
  } else if (warmSamples.length === 2) {
    const first = warmSamples[0];
    if (first !== undefined && sample > first && isLargeLatencyChange(sample, first)) {
      candidate = first;
    } else if (prevDisplayed !== undefined && sample < prevDisplayed && isLargeLatencyChange(sample, prevDisplayed)) {
      // Wait for confirmation of a dramatic drop after sustained degradation (two healthy samples trigger fast recovery above).
      candidate = prevDisplayed;
    } else if (first !== undefined) {
      candidate = Math.round((first + sample) / 2);
    }
  } else {
    const sorted = [...warmSamples].sort((a, b) => a - b);
    // For 3..5 samples, lower-median / median rejects up to 2 one-sided Host CPU/GC stalls cleanly.
    candidate = sorted[Math.floor((sorted.length - 1) / 2)] ?? sample;
  }
  // Replace a slow cold proof immediately when the first warm sample drops sharply; otherwise apply display deadband.
  const isColdDrop =
    warmSamples.length === 1 &&
    prevDisplayed !== undefined &&
    sample < prevDisplayed &&
    isLargeLatencyChange(sample, prevDisplayed);
  const ms = isColdDrop ? candidate : stabilizeDisplayRtt(prevDisplayed, candidate);
  return { ms, warmSamples };
}
const encode = (value: Uint8Array) =>
  btoa(Array.from(value, (byte) => String.fromCharCode(byte)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const decode = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const secret = () => encode(crypto.getRandomValues(new Uint8Array(32)));
const originOf = (route: HostRoute) => (route.kind === "relay" ? VIRTUAL_ORIGIN : route.origin);
const deviceHeaders = (binding: RemoteHostBinding, token = binding.token) => ({
  authorization: `Ramulus-Device ${token}`,
  "x-ramulus-host": binding.hostId,
  "x-ramulus-epoch": binding.dataEpoch,
});

export function prepareHostTokenRotation(
  binding: RemoteHostBinding,
): NonNullable<HostBindingsDocument["pendingRotation"]> {
  return { hostId: binding.hostId, grantId: binding.grant.id, token: secret() };
}

export type ParsedHostInviteInput =
  | { kind: "invitation"; invitation: HostInvitation; source: "token" | "deeplink" | "json" | "embedded" }
  | { kind: "browser_pair_link"; code: string; url?: string }
  | { kind: "bare_url"; url: string }
  | { kind: "empty" }
  | { kind: "invalid"; reason: string };

const INVITE_PREFIX = "ramulus-invite:";
const INVITE_PAYLOAD_RE = /^[A-Za-z0-9_-]{1,12000}$/;
const INVITE_TOKEN_RE = /^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/;
const EMBEDDED_INVITE_TOKEN_RE = /ramulus-invite:([A-Za-z0-9_-]{1,12000})/g;
const EMBEDDED_URL_RE = /(?:ramulus|https?):\/\/[^\s"'<>()]+/gi;

function trimLeadingSlashes(value: string): string {
  let start = 0;
  while (start < value.length && value.charCodeAt(start) === 47) start++;
  return start === 0 ? value : value.slice(start);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return end === value.length ? value : value.slice(0, end);
}

function decodeUriStrict(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function decodeInvitationPayload(payload: string): HostInvitation | null {
  const normalized = payload.startsWith(INVITE_PREFIX) ? payload.slice(INVITE_PREFIX.length) : payload;
  if (!INVITE_PAYLOAD_RE.test(normalized)) return null;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(decode(normalized));
    const parsed = HostInvitation.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function encodeHostInvitation(invitation: HostInvitation): string {
  const { shortCode: _omit, ...wire } = invitation;
  return `${INVITE_PREFIX}${encode(new TextEncoder().encode(JSON.stringify(wire)))}`;
}

export function encodeHostInvitationDeepLink(invitation: HostInvitation): string {
  return `ramulus://invite#${encodeHostInvitation(invitation).slice(INVITE_PREFIX.length)}`;
}

/**
 * Encodes an invitation as a universal HTTPS/HTTP Web link (`https://<relay>/invite#<payload>`).
 * The invitation payload stays strictly in the URL `#fragment` so HTTP servers never receive it.
 * Both mobile browsers (zero-install Relay H5) and the Ramulus Mobile App QR scanner accept this link.
 */
export function encodeHostInvitationWebLink(invitation: HostInvitation, webInviteBaseUrl: string): string {
  const parsed = new URL(webInviteBaseUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TypeError("Web invitation base URL must use http:// or https://");
  }
  const cleanPath = trimTrailingSlashes(parsed.pathname);
  parsed.pathname = /\/invite$/i.test(cleanPath) ? cleanPath : `${cleanPath}/invite`;
  parsed.search = "";
  parsed.hash = encodeHostInvitation(invitation).slice(INVITE_PREFIX.length);
  return parsed.toString();
}

export function parseHostInviteInput(raw: string): ParsedHostInviteInput {
  const text = raw.trim();
  if (!text) return { kind: "empty" };

  if (INVITE_TOKEN_RE.test(text)) {
    const invitation = decodeInvitationPayload(text);
    if (invitation) return { kind: "invitation", invitation, source: "token" };
    return { kind: "invalid", reason: "Invalid Host invitation code" };
  }

  if (!/\s/.test(text) && /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(text);
    } catch {
      parsed = null;
    }
    if (parsed) {
      const protocol = parsed.protocol.toLowerCase();
      const rawHash = parsed.hash.replace(/^#/, "");
      const decodedHash = rawHash ? decodeUriStrict(rawHash) : "";
      if (rawHash && decodedHash === null) {
        return { kind: "invalid", reason: "Invalid link fragment encoding" };
      }
      const hashValue = (decodedHash ?? "").trim();

      if (protocol === "ramulus:") {
        const hostAction = parsed.hostname.toLowerCase();
        const pathParts = trimLeadingSlashes(parsed.pathname).split("/").filter(Boolean);
        const action = hostAction || (pathParts[0]?.toLowerCase() ?? "");
        const restParts = hostAction ? pathParts : pathParts.slice(1);

        if (action === "invite") {
          const pathCandidate = restParts[0] ? decodeUriStrict(restParts[0]) : "";
          const candidate =
            hashValue ||
            parsed.searchParams.get("invite")?.trim() ||
            parsed.searchParams.get("token")?.trim() ||
            pathCandidate?.trim() ||
            "";
          const invitation = candidate ? decodeInvitationPayload(candidate) : null;
          if (invitation) return { kind: "invitation", invitation, source: "deeplink" };
          return { kind: "invalid", reason: "Invalid Host invitation in invite link" };
        }

        if (action === "pair") {
          const pathCode = restParts[0] ? decodeUriStrict(restParts[0]) : "";
          const code = hashValue || parsed.searchParams.get("code")?.trim() || pathCode?.trim() || "";
          if (code) return { kind: "browser_pair_link", code, url: text };
          return { kind: "invalid", reason: "Pairing link is missing a pairing code" };
        }

        return { kind: "invalid", reason: "Unsupported Ramulus link type" };
      }

      if (protocol === "https:" || protocol === "http:") {
        if (/\/invite\/?$/i.test(parsed.pathname)) {
          const candidate =
            hashValue || parsed.searchParams.get("invite")?.trim() || parsed.searchParams.get("token")?.trim() || "";
          const invitation = candidate ? decodeInvitationPayload(candidate) : null;
          if (invitation) return { kind: "invitation", invitation, source: "deeplink" };
          return { kind: "invalid", reason: "Invalid Host invitation in invite link" };
        }

        if (/\/pair\/?$/i.test(parsed.pathname)) {
          const code = hashValue || parsed.searchParams.get("code")?.trim() || "";
          if (code) return { kind: "browser_pair_link", code, url: text };
          return { kind: "invalid", reason: "Pairing link is missing a pairing code" };
        }

        return { kind: "bare_url", url: text };
      }

      if (protocol === "wss:") {
        return { kind: "bare_url", url: text };
      }
    }
  }

  if (!/\s/.test(text)) {
    const relPair = /^\/?pair\/?#(.+)$/i.exec(text);
    if (relPair?.[1]) {
      const code = decodeUriStrict(relPair[1])?.trim() ?? "";
      if (code) return { kind: "browser_pair_link", code };
      return { kind: "invalid", reason: "Invalid pairing link encoding" };
    }
  }

  if (text.startsWith("{") && text.endsWith("}")) {
    try {
      const parsedJson = HostInvitation.safeParse(JSON.parse(text));
      if (parsedJson.success) {
        return { kind: "invitation", invitation: parsedJson.data, source: "json" };
      }
    } catch {
      // Fall through to embedded scan
    }
  }

  for (const match of text.matchAll(EMBEDDED_INVITE_TOKEN_RE)) {
    const payload = match[1];
    if (!payload) continue;
    const invitation = decodeInvitationPayload(payload);
    if (invitation) return { kind: "invitation", invitation, source: "embedded" };
  }
  for (const match of text.matchAll(EMBEDDED_URL_RE)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(match[0]);
    } catch {
      continue;
    }
    const isInviteLink =
      parsedUrl.protocol === "ramulus:"
        ? parsedUrl.hostname.toLowerCase() === "invite"
        : trimTrailingSlashes(parsedUrl.pathname).toLowerCase().endsWith("/invite");
    if (!isInviteLink) continue;
    const rawCandidate =
      (parsedUrl.hash ? parsedUrl.hash.slice(1).split(/[&#]/, 1)[0] : "") ||
      parsedUrl.searchParams.get("invite") ||
      parsedUrl.searchParams.get("token");
    if (!rawCandidate) continue;
    const decoded = decodeUriStrict(rawCandidate)?.trim();
    if (!decoded) continue;
    const invitation = decodeInvitationPayload(decoded);
    if (invitation) return { kind: "invitation", invitation, source: "embedded" };
  }

  return { kind: "invalid", reason: "Unrecognized Host invitation" };
}

export function parseHostInvitation(value: string): HostInvitation {
  const parsed = parseHostInviteInput(value);
  if (parsed.kind === "invitation") return parsed.invitation;
  throw new Error("Invalid Host invitation");
}

function ordered(routes: readonly HostRoute[], mode: "auto" | RouteKind = "auto", onCellular = false): HostRoute[] {
  return routes
    .filter((route) => mode === "auto" || mode === route.kind)
    .sort((a, b) => routeRank(a, onCellular) - routeRank(b, onCellular));
}

function deadline(signal?: AbortSignal | null, milliseconds = 4000): AbortSignal {
  const limit = AbortSignal.timeout(milliseconds);
  return signal ? AbortSignal.any([signal, limit]) : limit;
}

async function requireOk(response: Response) {
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as {
    error?: {
      code?: string;
      message?: string;
      detail?: Record<string, unknown>;
      nextAction?: Record<string, unknown> | string;
    };
  } | null;
  throw new HostRequestError(
    response.status,
    body?.error?.code ?? "http_error",
    body?.error?.message ?? `HTTP ${response.status}`,
    undefined,
    body?.error?.detail,
    body?.error?.nextAction,
  );
}

function isRelayTransportMessage(message: string): boolean {
  return (
    message === "Relay path unavailable" ||
    message === "Relay channel closed" ||
    message === "Relay channel disconnected" ||
    message === "Relay channel cancelled" ||
    message === "Relay HTTP channel timed out" ||
    message.startsWith("Relay HTTP channel closed") ||
    message === "Relay output buffer full" ||
    message === "Relay input buffer full" ||
    message === "Relay virtual channel buffer overflow" ||
    message === "Relay device disconnected"
  );
}

export function routeUnavailable(error: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = error;
  let unavailable = false;
  while (cur && typeof cur === "object" && !seen.has(cur) && seen.size < 8) {
    seen.add(cur);
    if (cur instanceof Error && cur.name === "RelayIdentityError") return false;
    if ("code" in cur && typeof cur.code === "string" && /CERT|TLS|SSL/.test(cur.code)) return false;
    if (
      cur instanceof TypeError ||
      cur instanceof SseTimeoutError ||
      (cur instanceof Error && cur.name === "SseTimeoutError") ||
      ((cur instanceof DOMException || cur instanceof Error) && cur.name === "TimeoutError") ||
      (cur instanceof Error && isRelayTransportMessage(cur.message)) ||
      (cur instanceof HostRequestError && cur.status >= 502 && cur.status <= 504)
    ) {
      unavailable = true;
    }
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return unavailable;
}

/** Whether an automatic read can keep displaying its previously verified data after a transport failure. */
export function isTransientHostReadError(error: unknown): boolean {
  if (error instanceof TypeError && !/fetch|network|^load failed$/i.test(error.message)) return false;
  if (error instanceof HostRequestError) {
    if (error.code === "host_disconnected" || error.code === "local_host_unavailable") return true;
    // A domain-specific failure (for example, a missing workspace) may also use HTTP 503.
    if (error.code !== "http_error" && error.code !== "unavailable" && error.code !== "service_unavailable")
      return false;
  }
  return routeUnavailable(error);
}

const relayFetches = new WeakMap<HostRoute, Promise<typeof fetch>>();
const relayFetchInstances = new WeakMap<HostRoute, typeof fetch>();
let relayTransportModulePromise: Promise<typeof import("@ramulus/relay-transport")> | null = null;
const NOISE_IK_STORAGE_PREFIX = "ramulus.relay.ik.v1:";

function readCachedNoiseIk(hostId: string, hostPublicKey: string): { key: string; sig: string } | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return null;
    const raw = ls.getItem(`${NOISE_IK_STORAGE_PREFIX}${hostId}:${hostPublicKey}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { key?: unknown; sig?: unknown };
    return typeof parsed.key === "string" && typeof parsed.sig === "string"
      ? { key: parsed.key, sig: parsed.sig }
      : null;
  } catch {
    return null;
  }
}

function writeCachedNoiseIk(hostId: string, hostPublicKey: string, key: string, sig: string): void {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return;
    ls.setItem(`${NOISE_IK_STORAGE_PREFIX}${hostId}:${hostPublicKey}`, JSON.stringify({ key, sig }));
  } catch {
    /* private mode / quota / non-browser */
  }
}

function parseServerTimingAppMs(response: Response): number {
  const header = response.headers.get("server-timing");
  if (!header) return 0;
  const match = /\bapp\s*;\s*dur\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(header);
  if (!match?.[1]) return 0;
  const dur = Number(match[1]);
  return Number.isFinite(dur) && dur > 0 ? dur : 0;
}

function loadRelayTransport() {
  relayTransportModulePromise ??= import("@ramulus/relay-transport");
  return relayTransportModulePromise;
}

let loadedRelay: typeof import("@ramulus/relay-transport") | undefined;

function closeRelayRouteTransport(route: HostRoute): void {
  if (route.kind !== "relay") return;
  const instance = relayFetchInstances.get(route);
  if (instance) loadedRelay?.closeRelayFetch(instance);
}

function getRelayTransport(route: Extract<HostRoute, { kind: "relay" }>, hostId: string) {
  let transport = relayFetches.get(route);
  if (!transport) {
    const created = loadRelayTransport()
      .then(async (mod) => {
        loadedRelay = mod;
        const fetchFn = mod.createRelayFetch({
          relayUrl: route.origin,
          hostId,
          hostPublicKey: route.hostPublicKey,
          accessToken: route.accessToken,
        });
        const cachedIk = readCachedNoiseIk(hostId, route.hostPublicKey);
        if (cachedIk) {
          await mod.setRelayNoiseIkKey(fetchFn, cachedIk.key, cachedIk.sig).catch(() => false);
        }
        relayFetchInstances.set(route, fetchFn);
        return fetchFn;
      })
      .catch((err) => {
        if (relayFetches.get(route) === created) relayFetches.delete(route);
        throw err;
      });
    relayFetches.set(route, created);
    transport = created;
  }
  return transport;
}

export const defaultRouteFetch: RouteFetch = (route, hostId) => {
  if (route.kind !== "relay") return globalThis.fetch.bind(globalThis);
  return async (input, init) => (await getRelayTransport(route, hostId))(input, init);
};

/** Native shell permission checks run before the proof/claim deadline, independently of other routes. */
export interface LocalNetworkAccess {
  ensureAccess(interactive: boolean): Promise<void>;
  allowLanWebSocket: boolean;
}

const localAccess = new WeakMap<RouteFetch, { transport: RouteFetch; access: LocalNetworkAccess }>();

export function withLocalNetworkAccess(transport: RouteFetch, access: LocalNetworkAccess): RouteFetch {
  const scoped = Object.assign((route: HostRoute, hostId: string) => transport(route, hostId), transport);
  localAccess.set(scoped, { transport, access });
  return scoped;
}

// Cancelling one probe must leave the system prompt available to other callers.
function waitForLocalAccess(access: LocalNetworkAccess, interactive: boolean, signal?: AbortSignal | null) {
  signal?.throwIfAborted();
  if (!signal) return access.ensureAccess(interactive);
  return new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    access
      .ensureAccess(interactive)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function needsLocalNetwork(origin: string): boolean {
  const { hostname } = new URL(origin);
  return (
    isPrivateOrLocalHostname(hostname) &&
    !isLoopbackHostname(hostname) &&
    !/^127\.\d+\.\d+\.\d+$/.test(hostname) &&
    !isTailscaleIpv4Hostname(hostname)
  );
}

const verifiedKeyCache = new Map<string, Promise<CryptoKey>>();
const MAX_VERIFIED_KEYS = 64;

function isSubtleEd25519Unavailable(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = "name" in error ? String((error as { name?: unknown }).name ?? "") : "";
  const message = "message" in error ? String((error as { message?: unknown }).message ?? "") : "";
  return name === "NotSupportedError" || /unrecognized name|not supported|unsupported|ed25519|subtle/i.test(message);
}

function importVerifyKey(publicKey: string): Promise<CryptoKey> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return Promise.reject(new DOMException("SubtleCrypto is unavailable", "NotSupportedError"));
  }
  const hit = verifiedKeyCache.get(publicKey);
  if (hit) return hit;
  const p = subtle.importKey("spki", decode(publicKey), "Ed25519", false, ["verify"]).catch((err) => {
    verifiedKeyCache.delete(publicKey);
    throw err;
  });
  if (verifiedKeyCache.size >= MAX_VERIFIED_KEYS) {
    const oldest = verifiedKeyCache.keys().next().value;
    if (oldest !== undefined) verifiedKeyCache.delete(oldest);
  }
  verifiedKeyCache.set(publicKey, p);
  return p;
}

async function verifyHostEd25519Signature(
  publicKey: string,
  signature: string,
  payload: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const sigBytes = decode(signature);
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const key = await importVerifyKey(publicKey);
      return await subtle.verify("Ed25519", key, sigBytes, payload);
    } catch (err) {
      if (!isSubtleEd25519Unavailable(err)) throw err;
    }
  }
  const { verifyEd25519Spki } = await import("@ramulus/relay-transport");
  return verifyEd25519Spki(decode(publicKey), sigBytes, payload);
}

interface InitialRead {
  url: URL;
  headers: Headers;
  signal?: AbortSignal | null | undefined;
  controller: AbortController;
  response?: Response;
  owner?: HostRoute;
}

async function prove(
  route: HostRoute,
  binding: BoundIdentity,
  fetchRoute: RouteFetch,
  signal?: AbortSignal | null,
  options?: {
    headers?: Record<string, string>;
    timeoutMs?: number;
    initial?: InitialRead | undefined;
    interactive?: boolean;
  },
) {
  const access = localAccess.get(fetchRoute)?.access;
  if (access && route.kind === "lan" && needsLocalNetwork(route.origin)) {
    await waitForLocalAccess(access, options?.interactive ?? true, signal);
    signal?.throwIfAborted();
  }
  const nonce = secret();
  const initial = options?.initial;
  const limit = options?.timeoutMs ?? routeTimeoutMs(route);
  const url = new URL(HostAccessRoutes.proof, originOf(route));
  const headers = initial?.headers ?? options?.headers;
  if (initial) {
    initial.owner = route;
    url.search = initial.url.search;
    if (route.kind === "relay") {
      initial.headers.set(RELAY_INITIAL_READ, initial.url.pathname);
    } else {
      // CORS-preflight-safe piggyback for direct LAN/Tailscale routes (backward-compatible with older Hosts).
      url.searchParams.set("initialRead", initial.url.pathname);
    }
    for (const [name, value] of Object.entries(options?.headers ?? {})) initial.headers.set(name, value);
  }
  url.searchParams.set("nonce", nonce);
  if (options?.headers) url.searchParams.set("routes", "1");
  // An initial read can be a long-lived SSE stream. Its open deadline
  // must not expire while the verified connection is streaming.
  const requestSignal = initial
    ? AbortSignal.any([
        initial.controller.signal,
        ...(initial.signal ? [initial.signal] : []),
        ...(signal ? [signal] : []),
      ])
    : deadline(signal, limit);
  const timer =
    initial && setTimeout(() => initial.controller.abort(new DOMException("Proof timed out", "TimeoutError")), limit);
  const startedAt = performance.now();
  try {
    const response = await fetchRoute(route, binding.hostId)(url.href, {
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      ...(headers ? { headers } : {}),
      signal: requestSignal,
    });
    const rawRttMs =
      fetchRoute.relayResponseTime?.(response) ??
      loadedRelay?.getRelayResponseTime(response) ??
      Math.max(0, Math.round(performance.now() - startedAt));
    const appMs = parseServerTimingAppMs(response);
    const rttMs = appMs > 0 && rawRttMs > appMs ? Math.max(1, Math.round(rawRttMs - appMs)) : rawRttMs;
    const inline = initial ? response.headers.get(RELAY_INITIAL_PROOF) : null;
    let payload: unknown;
    if (inline !== null) {
      try {
        payload = JSON.parse(new TextDecoder().decode(decode(inline)));
      } catch {
        payload = null;
      }
    } else {
      await requireOk(response);
      payload = await response.json().catch(() => null);
    }
    requestSignal.throwIfAborted();
    const proof = await verifyProof(payload, nonce, binding);
    requestSignal.throwIfAborted();
    if (inline !== null && initial) {
      if (proof.sessionOk !== true)
        throw new HostRequestError(401, "device_unauthorized", "Device authorization required");
      initial.response = response;
    }
    return { proof, rttMs };
  } catch (error) {
    initial?.controller.abort(error);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function verifyProof(payload: unknown, nonce: string, binding: BoundIdentity) {
  const parsed = HostProof.safeParse(payload);
  if (!parsed.success) throw new HostRequestError(409, "host_identity_changed", "Invalid Host identity proof");
  const proof = parsed.data;
  if (
    proof.hostId !== binding.hostId ||
    proof.dataEpoch !== binding.dataEpoch ||
    proof.publicKey !== binding.publicKey ||
    proof.nonce !== nonce
  ) {
    throw new HostRequestError(409, "host_identity_changed", "Host identity has changed");
  }
  if (!(await verifyHostEd25519Signature(proof.publicKey, proof.signature, hostProofPayload(proof, nonce)))) {
    throw new HostRequestError(409, "host_identity_changed", "Unable to verify Host identity");
  }
  return proof;
}

const ROUTE_HINT_STORAGE_PREFIX = "ramulus.route.hint.v1:";
const ROUTE_HINT_TTL_MS = 24 * 60 * 60 * 1000;
const RELAY_RTT_HINT_STORAGE_PREFIX = "ramulus.route.rtt.v1:";
const RELAY_RTT_HINT_TTL_MS = 6 * 60 * 60 * 1000;

function readRememberedRouteKey(hostId: string, netType: string): string | null {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return null;
    const raw = ls.getItem(`${ROUTE_HINT_STORAGE_PREFIX}${hostId}:${netType}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { key?: unknown; at?: unknown };
    if (typeof parsed.key !== "string" || typeof parsed.at !== "number") return null;
    if (Date.now() - parsed.at > ROUTE_HINT_TTL_MS) {
      ls.removeItem(`${ROUTE_HINT_STORAGE_PREFIX}${hostId}:${netType}`);
      return null;
    }
    return parsed.key;
  } catch {
    return null;
  }
}

function writeRememberedRouteKey(hostId: string, netType: string, key: string): void {
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return;
    ls.setItem(`${ROUTE_HINT_STORAGE_PREFIX}${hostId}:${netType}`, JSON.stringify({ key, at: Date.now() }));
  } catch {
    /* private mode / quota / non-browser */
  }
}

function readRememberedRelayRttHints(hostId: string, netType: string) {
  const hints = new Map<string, { rttMs: number; at: number }>();
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return hints;
    const storageKey = `${RELAY_RTT_HINT_STORAGE_PREFIX}${hostId}:${netType}`;
    const raw = ls.getItem(storageKey);
    if (!raw) return hints;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return hints;
    const now = Date.now();
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const key = "key" in item && typeof item.key === "string" ? item.key : "";
      const rttMs = "rttMs" in item && typeof item.rttMs === "number" ? item.rttMs : Number.NaN;
      const at = "at" in item && typeof item.at === "number" ? item.at : Number.NaN;
      if (
        !key ||
        !Number.isFinite(rttMs) ||
        rttMs <= 0 ||
        rttMs > 60_000 ||
        !Number.isFinite(at) ||
        at > now ||
        now - at >= RELAY_RTT_HINT_TTL_MS
      ) {
        continue;
      }
      hints.set(key, { rttMs: Math.round(rttMs), at });
    }
  } catch {
    /* private mode / malformed storage */
  }
  return hints;
}

function writeRememberedRelayRttHint(hostId: string, netType: string, key: string, rttMs: number): void {
  if (!Number.isFinite(rttMs) || rttMs <= 0 || rttMs > 60_000) return;
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (!ls) return;
    const hints = readRememberedRelayRttHints(hostId, netType);
    hints.delete(key);
    hints.set(key, { rttMs: Math.round(rttMs), at: Date.now() });
    const entries = [...hints].slice(-8).map(([key, sample]) => ({ key, ...sample }));
    ls.setItem(`${RELAY_RTT_HINT_STORAGE_PREFIX}${hostId}:${netType}`, JSON.stringify(entries));
  } catch {
    /* private mode / quota / non-browser */
  }
}

function isLocalNetworkDenial(error: unknown): error is HostRequestError {
  return error instanceof HostRequestError && error.code === "local_network_denied";
}

function exhaustedRoutes(cause: unknown): Error {
  if (isLocalNetworkDenial(cause)) return cause;
  return new Error("Unable to reach any authorized route for this Host", { cause });
}

/**
 * Staggered Happy Eyeballs route selection:
 * launches candidates with network-specific head starts,
 * promotes lower-priority routes immediately if all higher-priority probes fail early,
 * uses the first verified address of each kind and gives higher-priority kinds a ~120ms grace window,
 * and immediately aborts losing probes once a winner is selected.
 * Remembered direct routes settle immediately. A remembered relay can start right away
 * but still gives eligible direct paths the usual grace window.
 */
async function selectRoute<T>(
  candidates: readonly HostRoute[],
  probe: (route: HostRoute, signal: AbortSignal, isOnlyCandidate: () => boolean) => Promise<T>,
  signal?: AbortSignal | null,
  onCellular = false,
  preferredRouteKey: string | null = null,
  options?: {
    score?: (route: HostRoute, result: T) => number | null | undefined;
    sameRankRelayGraceMs?: number;
  },
): Promise<{ route: HostRoute; result: T }> {
  signal?.throwIfAborted();
  if (candidates.length === 0) throw new Error("Unable to reach any authorized route for this Host");
  if (candidates.length === 1) {
    const [only] = candidates;
    if (!only) throw new Error("Unable to reach any authorized route for this Host");
    const ctrl = new AbortController();
    const onParentAbort = () => ctrl.abort(signal?.reason);
    signal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const result = await probe(only, ctrl.signal, () => true);
      return { route: only, result };
    } catch (error) {
      if (!routeUnavailable(error)) throw error;
      throw exhaustedRoutes(error);
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
    }
  }

  return new Promise<{ route: HostRoute; result: T }>((resolve, reject) => {
    const hasTailscale = candidates.some((c) => c.kind === "tailscale");
    const isPreferred = (route: HostRoute) =>
      preferredRouteKey !== null && `${route.kind}\0${route.origin}` === preferredRouteKey;
    const warmRelay = candidates.some((route) => route.kind === "relay" && isPreferred(route));
    const effectiveRank = (route: HostRoute) =>
      isPreferred(route) && route.kind !== "relay" ? -1 : routeRank(route, onCellular);
    const effectiveStagger = (route: HostRoute) =>
      isPreferred(route) || (warmRelay && route.kind !== "relay" && !(onCellular && isPrivateLanRoute(route)))
        ? 0
        : routeStaggerMs(route, onCellular, hasTailscale);
    const baseStagger = Math.min(...candidates.map((c) => effectiveStagger(c)));
    const states: ("scheduled" | "running" | "failed" | "succeeded")[] = candidates.map(() => "scheduled");
    const controllers: (AbortController | null)[] = candidates.map(() => null);
    const timers: (ReturnType<typeof setTimeout> | null)[] = candidates.map(() => null);
    let best: { index: number; route: HostRoute; result: T; score: number | null } | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastCause: unknown;
    let settled = false;

    const cleanup = (winner?: HostRoute) => {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      for (let i = 0; i < timers.length; i++) {
        const timer = timers[i];
        if (timer != null) {
          clearTimeout(timer);
          timers[i] = null;
        }
      }
      signal?.removeEventListener("abort", onParentAbort);
      for (const [i, ctrl] of controllers.entries()) {
        // A winning Relay proof may already own the initial event stream.
        if (candidates[i] !== winner) ctrl?.abort();
      }
    };

    const finishResolve = (winner: { route: HostRoute; result: T }) => {
      if (settled) return;
      settled = true;
      cleanup(winner.route);
      resolve({ route: winner.route, result: winner.result });
    };

    const finishReject = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const onParentAbort = () => finishReject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", onParentAbort, { once: true });

    const hasHigherPending = ({ index, route }: { index: number; route: HostRoute }): boolean => {
      const rank = effectiveRank(route);
      for (const [earlierIndex, earlierRoute] of candidates.entries()) {
        if (earlierIndex === index) continue;
        if (effectiveRank(earlierRoute) >= rank) continue;
        if (states[earlierIndex] === "scheduled" || states[earlierIndex] === "running") return true;
      }
      return false;
    };

    const hasSameRankRelayPending = ({ index, route }: { index: number; route: HostRoute }): boolean => {
      if (!options?.sameRankRelayGraceMs || route.kind !== "relay") return false;
      const rank = effectiveRank(route);
      return candidates.some(
        (candidate, candidateIndex) =>
          candidateIndex !== index &&
          candidate.kind === "relay" &&
          effectiveRank(candidate) === rank &&
          (states[candidateIndex] === "scheduled" || states[candidateIndex] === "running"),
      );
    };

    const maybeSettleBest = () => {
      if (!best || settled) return;
      if (!hasHigherPending(best) && !hasSameRankRelayPending(best)) {
        finishResolve(best);
        return;
      }
      if (graceTimer === null) {
        graceTimer = setTimeout(
          () => {
            graceTimer = null;
            if (best) finishResolve(best);
          },
          hasHigherPending(best) ? ROUTE_GRACE_MS : (options?.sameRankRelayGraceMs ?? ROUTE_GRACE_MS),
        );
      }
    };

    const maybeLaunchNextEarly = () => {
      for (let i = 0; i < candidates.length; i++) {
        if (states[i] === "scheduled") {
          let allHigherFailed = true;
          for (let j = 0; j < i; j++) {
            if (states[j] !== "failed") {
              allHigherFailed = false;
              break;
            }
          }
          if (allHigherFailed) {
            const timer = timers[i];
            if (timer != null) {
              clearTimeout(timer);
              timers[i] = null;
            }
            launch(i);
          }
          break;
        }
      }
    };

    const launch = (i: number) => {
      if (settled || states[i] !== "scheduled") return;
      const route = candidates[i];
      if (!route) return;
      states[i] = "running";
      const ctrl = new AbortController();
      controllers[i] = ctrl;
      void Promise.resolve()
        .then(() => probe(route, ctrl.signal, () => states.every((state, j) => j === i || state === "failed")))
        .then(
          (result) => {
            if (settled) return;
            states[i] = "succeeded";
            const score = options?.score?.(route, result);
            const rank = effectiveRank(route);
            const bestRank = best ? effectiveRank(best.route) : Infinity;
            if (
              !best ||
              rank < bestRank ||
              (rank === bestRank && score != null && (best.score == null || score < best.score))
            ) {
              best = { index: i, route, result, score: score ?? null };
            }
            maybeSettleBest();
          },
          (error: unknown) => {
            if (settled) return;
            states[i] = "failed";
            if (!routeUnavailable(error)) {
              finishReject(error);
              return;
            }
            // A later transport timeout must not hide the permission recovery action.
            if (!isLocalNetworkDenial(lastCause)) lastCause = error;
            if (best) {
              maybeSettleBest();
              return;
            }
            if (states.every((st) => st === "failed")) {
              finishReject(exhaustedRoutes(lastCause));
              return;
            }
            maybeLaunchNextEarly();
          },
        );
    };

    for (const [i, candidate] of candidates.entries()) {
      const delayMs = Math.max(0, effectiveStagger(candidate) - baseStagger);
      if (delayMs === 0) {
        launch(i);
      } else {
        timers[i] = setTimeout(() => {
          timers[i] = null;
          launch(i);
        }, delayMs);
      }
    }
  });
}

export interface InspectedInvitation {
  invitation: HostInvitation;
  preview: InvitePreview;
  allowNatTraversal?: boolean;
}

export function assertReviewedDeviceGrant(binding: RemoteHostBinding, preview: InvitePreview): void {
  const actual = binding.grant;
  const matches = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((value) => right.includes(value));
  if (
    actual.revokedAt !== null ||
    actual.scope !== preview.scope ||
    !matches(actual.capabilities, preview.capabilities) ||
    !matches(actual.workspaceIds, preview.workspaceIds) ||
    !matches(actual.paths, preview.paths) ||
    !matches(actual.agentDispatchWorkspaceIds ?? [], preview.agentDispatchWorkspaceIds ?? [])
  ) {
    throw new HostRequestError(
      409,
      "host_grant_changed",
      "The Host returned different permissions from the reviewed invitation",
    );
  }
}

/**
 * Resolves a human-entered Host address (`192.168.1.88`, `studio.local`, `mac.tail123.ts.net`,
 * `100.64.0.10:4317`, `https://box.example.com`) into ordered candidate HTTP/HTTPS origins.
 * Public hostnames strictly resolve to `https://` only so credentials/claims never traverse plaintext WAN.
 */
export function resolveCandidateHostOrigins(addressInput: string): string[] {
  const trimmed = addressInput.trim();
  if (!trimmed || /\s/.test(trimmed)) return [];
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:") return [parsed.origin];
      if (parsed.protocol === "http:" && isPrivateOrLocalHostname(parsed.hostname)) return [parsed.origin];
      return [];
    } catch {
      return [];
    }
  }
  const withoutLeadingSlash = trimLeadingSlashes(trimmed);
  const slashIdx = withoutLeadingSlash.indexOf("/");
  const hostPort = slashIdx >= 0 ? withoutLeadingSlash.slice(0, slashIdx) : withoutLeadingSlash;
  if (!hostPort) return [];
  let parsed: URL;
  try {
    parsed = new URL(`http://${hostPort}`);
  } catch {
    return [];
  }
  if (!parsed.hostname || parsed.username || parsed.password) return [];
  const hostname = parsed.hostname;
  const formattedHost = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  const isPrivate = isPrivateOrLocalHostname(hostname);
  const isTsDns = hostname.toLowerCase().endsWith(".ts.net");
  const port = parsed.port;
  const candidates: string[] = [];
  if (port) {
    const authority = `${formattedHost}:${port}`;
    if (port === "443" || port === "8443" || (!isPrivate && !isTsDns)) {
      candidates.push(`https://${authority}`);
      if (isPrivate) candidates.push(`http://${authority}`);
    } else {
      if (isPrivate) candidates.push(`http://${authority}`);
      candidates.push(`https://${authority}`);
    }
  } else if (isTsDns) {
    candidates.push(`https://${formattedHost}:8443`, `https://${formattedHost}`);
  } else if (isPrivate) {
    candidates.push(`http://${formattedHost}:4317`, `https://${formattedHost}:8443`, `https://${formattedHost}:4317`);
  } else {
    candidates.push(`https://${formattedHost}`);
  }
  return [...new Set(candidates)];
}

/**
 * Exchanges a Host address + 8-character short pairing code (`XXXX-XXXX`) for the Host's signed invitation.
 * Stops immediately when a genuine Ramulus Host rejects the code (401/429) to avoid burning rate-limit attempts.
 */
export async function claimHostInvitationByShortCode(
  addressInput: string,
  shortCode: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
  access?: LocalNetworkAccess,
): Promise<{ invitation: HostInvitation; matchedOrigin: string }> {
  const normalized = normalizeShortInviteCode(shortCode);
  if (!normalized) {
    throw new HostRequestError(400, "invalid_short_code", "Enter a valid 8-character pairing code (e.g. ABCD-1234)");
  }
  const origins = resolveCandidateHostOrigins(addressInput);
  if (!origins.length) {
    throw new HostRequestError(
      400,
      "invalid_host_address",
      "Enter a valid Host address (IP, Tailscale name, or HTTPS URL)",
    );
  }
  const local = access && origins.some(needsLocalNetwork);
  if (local) await waitForLocalAccess(access, true, signal);
  let lastError: unknown = null;
  for (const origin of origins) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      const res = await fetchImpl(origin + HostAccessRoutes.claim, {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ shortCode: normalized }),
        signal: deadline(signal, 5_000),
      });
      if (res.ok) {
        const invitation = HostInvitation.parse(await res.json());
        return { invitation, matchedOrigin: origin };
      }
      const isRamulusHost = Boolean(res.headers.get("x-ramulus-host-id"));
      const body = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      const errCode = body?.error?.code ?? (res.status === 429 ? "rate_limited" : "invite_invalid");
      const errMsg = body?.error?.message ?? `Host returned ${res.status}`;
      if (isRamulusHost && (res.status === 400 || res.status === 401 || res.status === 429)) {
        throw new HostRequestError(res.status, errCode, errMsg);
      }
      lastError = new HostRequestError(res.status, errCode, errMsg);
    } catch (err) {
      if (err instanceof HostRequestError && (err.status === 400 || err.status === 401 || err.status === 429)) {
        throw err;
      }
      if (signal?.aborted) throw err;
      lastError = err;
    }
  }
  const pageIsHttps = typeof globalThis.location?.protocol === "string" && globalThis.location.protocol === "https:";
  if (!local && pageIsHttps && origins.every((o) => o.startsWith("http://"))) {
    throw new HostRequestError(
      503,
      "mixed_content_blocked",
      "This HTTPS page cannot connect directly to a plaintext LAN HTTP address. Use Tailscale HTTPS or paste the full invite.",
    );
  }
  if (lastError instanceof HostRequestError) throw lastError;
  throw new HostRequestError(503, "host_unreachable", "Could not reach a Ramulus Host at that address");
}

/**
 * Claims a signed invitation using a Host address + 8-character short code, then runs full Ed25519 identity
 * verification (`verifyHostProof`) and fetches the Host's `InvitePreview` for user confirmation.
 */
export async function inspectHostByShortCode(
  addressInput: string,
  shortCode: string,
  fetchRoute: RouteFetch,
  signal?: AbortSignal,
): Promise<InspectedInvitation> {
  const { invitation, matchedOrigin } = await claimHostInvitationByShortCode(
    addressInput,
    shortCode,
    fetch,
    signal,
    localAccess.get(fetchRoute)?.access,
  );
  const hasMatched = invitation.routes.some((r) => r.kind !== "relay" && r.origin === matchedOrigin);
  let effectiveInvitation = invitation;
  if (!hasMatched) {
    try {
      const hostname = new URL(matchedOrigin).hostname.toLowerCase();
      const kind = hostname.endsWith(".ts.net") || isTailscaleIpv4Hostname(hostname) ? "tailscale" : "lan";
      const parsedRoute = HostRoute.safeParse({ kind, origin: matchedOrigin });
      if (parsedRoute.success && invitation.routes.some((r) => r.kind === kind)) {
        effectiveInvitation = {
          ...invitation,
          routes: [parsedRoute.data, ...invitation.routes].slice(0, 8),
        };
      }
    } catch {
      // Keep original routes from the signed invitation.
    }
  }
  return inspectHostInvitation(effectiveInvitation, fetchRoute, signal);
}

export async function inspectHostInvitation(
  invitation: HostInvitation,
  fetchRoute: RouteFetch,
  signal?: AbortSignal,
): Promise<InspectedInvitation> {
  const { route } = await selectRoute(
    ordered(invitation.routes),
    (route, probeSignal) => prove(route, invitation, fetchRoute, probeSignal),
    signal,
  );
  const response = await requireOk(
    await fetchRoute(route, invitation.hostId)(originOf(route) + HostAccessRoutes.preview, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: invitation.id, code: invitation.code }),
      signal: deadline(signal),
    }),
  );
  const preview = InvitePreview.parse(await response.json());
  if (preview.id !== invitation.id || preview.hostId !== invitation.hostId) {
    throw new Error("Host for this invitation has changed");
  }
  return { invitation, preview };
}

/** Persist this exact redemption attempt in the platform's protected storage before sending. */
export async function prepareDeviceRedemption(
  inspected: InspectedInvitation,
  deviceName: string,
): Promise<PendingRedemption> {
  const base = {
    id: inspected.invitation.id,
    code: inspected.invitation.code,
    name: deviceName.trim(),
    deviceToken: secret(),
    ...(inspected.allowNatTraversal !== undefined && { allowNatTraversal: inspected.allowNatTraversal }),
  };
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const key = await subtle.generateKey("Ed25519", false, ["sign", "verify"]);
      if ("publicKey" in key && "privateKey" in key) {
        const input = {
          ...base,
          devicePublicKey: encode(new Uint8Array(await subtle.exportKey("spki", key.publicKey))),
        };
        const signature = await subtle.sign(
          "Ed25519",
          key.privateKey,
          deviceProofPayload(inspected.invitation.hostId, input),
        );
        return { ...input, proof: encode(new Uint8Array(signature)) };
      }
    } catch (err) {
      if (!isSubtleEd25519Unavailable(err)) throw err;
    }
  }
  const { generateAndSignEd25519Spki } = await import("@ramulus/relay-transport");
  let devicePublicKey = "";
  const { signature } = await generateAndSignEd25519Spki((spki) => {
    devicePublicKey = encode(spki);
    return deviceProofPayload(inspected.invitation.hostId, { ...base, devicePublicKey });
  });
  return { ...base, devicePublicKey, proof: encode(signature) };
}

export async function redeemHostInvitation(
  invitation: HostInvitation,
  pending: PendingRedemption,
  fetchRoute: RouteFetch,
  signal?: AbortSignal,
  name = invitation.hostId,
): Promise<RemoteHostBinding> {
  const { allowNatTraversal, ...input } = pending;
  const { route } = await selectRoute(
    ordered(invitation.routes),
    (route, probeSignal) => prove(route, invitation, fetchRoute, probeSignal),
    signal,
  );
  const response = await requireOk(
    await fetchRoute(route, invitation.hostId)(originOf(route) + HostAccessRoutes.redeem, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: deadline(signal),
    }),
  );
  const grant = DeviceGrant.parse(await response.json());
  if (grant.devicePublicKey !== input.devicePublicKey) {
    throw new Error("Device identity returned by Host does not match");
  }
  const { hostId, dataEpoch, publicKey } = invitation;
  return {
    hostId,
    dataEpoch,
    publicKey,
    name,
    grant,
    token: input.deviceToken,
    mode: "auto",
    ...(allowNatTraversal !== undefined && { allowNatTraversal }),
    routes: invitation.routes.filter((path) => grant.paths.includes(path.kind)),
  };
}

/**
 * 1-click zero-QR pairing for a Host discovered in the user's Layer 1 Cloud Host Directory.
 * Verifies the Host's Ed25519 identity over Happy Eyeballs (LAN → Tailscale → Noise XX Relay),
 * signs a fresh Ed25519 device proof, and exchanges the owner's Cloud access token via `POST /api/host/cloud-claim`.
 */
export async function claimCloudHost(
  entry: CloudHostDirectoryEntry,
  accessToken: string,
  deviceName: string,
  fetchRoute: RouteFetch = defaultRouteFetch,
  signal?: AbortSignal,
): Promise<RemoteHostBinding> {
  const routes = parseCloudHostRoutes(entry.routes);
  if (routes.length === 0) {
    throw new HostRequestError(503, "no_routes", "This Host has not published any reachable routes yet");
  }
  const boundIdentity: BoundIdentity = {
    hostId: entry.hostId,
    dataEpoch: entry.dataEpoch,
    publicKey: entry.hostPublicKey,
  };
  const onCellular = detectBrowserCellular();
  const { route } = await selectRoute(
    ordered(routes, "auto", onCellular),
    (candidate, probeSignal) => prove(candidate, boundIdentity, fetchRoute, probeSignal),
    signal,
    onCellular,
  );

  const cleanName = deviceName.trim() || "Ramulus Web";
  const deviceToken = secret();
  let devicePublicKey = "";
  let proof = "";

  const subtle = globalThis.crypto?.subtle;
  let signedWithSubtle = false;
  if (subtle) {
    try {
      const key = await subtle.generateKey("Ed25519", false, ["sign", "verify"]);
      if ("publicKey" in key && "privateKey" in key) {
        devicePublicKey = encode(new Uint8Array(await subtle.exportKey("spki", key.publicKey)));
        const sig = await subtle.sign(
          "Ed25519",
          key.privateKey,
          cloudClaimProofPayload(entry.hostId, { name: cleanName, devicePublicKey, deviceToken }),
        );
        proof = encode(new Uint8Array(sig));
        signedWithSubtle = true;
      }
    } catch (err) {
      if (!isSubtleEd25519Unavailable(err)) throw err;
    }
  }
  if (!signedWithSubtle) {
    const { generateAndSignEd25519Spki } = await import("@ramulus/relay-transport");
    const { signature } = await generateAndSignEd25519Spki((spki) => {
      devicePublicKey = encode(spki);
      return cloudClaimProofPayload(entry.hostId, { name: cleanName, devicePublicKey, deviceToken });
    });
    proof = encode(signature);
  }

  const response = await requireOk(
    await fetchRoute(route, entry.hostId)(originOf(route) + HostAccessRoutes.cloudClaim, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accessToken,
        name: cleanName,
        devicePublicKey,
        deviceToken,
        proof,
      }),
      signal: deadline(signal),
    }),
  );
  const grant = DeviceGrant.parse(await response.json());
  if (grant.devicePublicKey !== devicePublicKey) {
    throw new Error("Device identity returned by Host does not match");
  }
  return {
    hostId: entry.hostId,
    dataEpoch: entry.dataEpoch,
    publicKey: entry.hostPublicKey,
    name: entry.name,
    grant,
    token: deviceToken,
    mode: "auto",
    routes: routes.filter((path) => grant.paths.includes(path.kind)),
  };
}

export interface RouteObservation {
  kind: RouteKind;
  checkedAt: number;
  status: "reachable" | "unavailable" | "rejected";
  error?: string;
  localNetworkDenied?: boolean;
  rttMs?: number | null;
}

/** Recover by authenticating with the saved replacement before attempting the original rotation. */
export async function rotateHostToken(
  binding: RemoteHostBinding,
  token: string,
  fetchRoute: RouteFetch,
  signal?: AbortSignal,
): Promise<RemoteHostBinding> {
  if (binding.token === token) return binding;
  const { route } = await selectRoute(
    ordered(binding.routes, binding.mode),
    (route, probeSignal) => prove(route, binding, fetchRoute, probeSignal),
    signal,
  );
  const send = (path: string, init: RequestInit) =>
    fetchRoute(route, binding.hostId)(originOf(route) + path, {
      ...init,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: deadline(signal),
    });
  const verify = () => send(HostAccessRoutes.session, { headers: deviceHeaders(binding, token) });
  const observed = await verify();
  if (observed.status === 401) {
    await observed.body?.cancel();
    await requireOk(
      await send(HostAccessRoutes.rotate, {
        method: "POST",
        headers: { ...deviceHeaders(binding), "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }),
    );
    await requireOk(await verify());
  } else {
    await requireOk(observed);
  }
  return { ...binding, token };
}

export interface RemoteRecheckOptions {
  /** Skip probing the currently active route if activity (HTTP response or SSE heartbeat) was observed within this window. */
  skipCurrentIfActiveWithinMs?: number;
  /** Reset exponential backoff cooldowns on unreachable higher-priority routes before probing. */
  resetCooldowns?: boolean;
  /** Refresh signed addresses even when the active route has recent traffic. */
  refreshRoutes?: boolean;
}

interface ActiveRoute {
  route: HostRoute;
  /** After a network change, hold new requests until the old address answers a fresh challenge. */
  lanCheck?: Promise<void> | null;
  nextReadRetryAt?: number;
  pendingReads?: { pending: number; timer?: ReturnType<typeof setTimeout> };
  direct?: ReturnType<typeof createDirectPath> | undefined;
  nativeRelayAvailable?: boolean;
  traversalPolicy?: AbortSignal;
  browserRelay?: string | undefined;
  downloads?: PeerDownloadHistory | undefined;
  directCapabilities?: HostProofDirectCapabilities | undefined;
  relayCapabilities?: HostProofRelayCapabilities | undefined;
  controller: AbortController;
  instanceId: string;
  observedRtt: { ms: number; at: number } | null;
  relayMetered: boolean;
  latency: { ms: number; at: number; warmSamples: number[] } | null;
  lastAuthCheckedAt: number;
  probe: Promise<HostProof> | null;
  probeWithAuth: boolean;
  activeSseCount: number;
  pendingWrites: number;
  writesDrained?: Set<() => void>;
  confirmAfterWrite: boolean;
  consecutiveNonStreamFailures: number;
  firstNonStreamFailureAt: number;
}

function waitForWriteHeaders(current: ActiveRoute, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const finish = () => {
      current.writesDrained?.delete(finish);
      signal.removeEventListener("abort", finish);
      if (signal.aborted) reject(signal.reason);
      else resolve();
    };
    current.writesDrained ??= new Set();
    current.writesDrained.add(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Tailscale `magicsock`-inspired Make-Before-Break hedged read:
 * sends an idempotent GET/HEAD over the active Direct P2P channel, and if response headers do not
 * arrive within `hedgeDelayMs`, races a fallback read over the warm standby Relay channel.
 * Whichever returns headers first wins and aborts the losing leg cleanly.
 */
function fetchWithDirectHedge(
  directSend: typeof fetch,
  relaySend: typeof fetch,
  targetUrl: string,
  reqInit: RequestInit,
  parentSignal: AbortSignal,
  hedgeDelayMs: number,
  onRelayWon: () => void,
  onDirectFailure: () => void,
  watch: (onEchoStall: () => void) => (() => void) | undefined,
): Promise<{ response: Response; viaRelayHedge: boolean }> {
  parentSignal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    let relayStarted = false;
    let directFailed = false;
    let directErr: unknown = null;
    let relayFailed = false;
    const directCtrl = new AbortController();
    const relayCtrl = new AbortController();
    let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
    let unwatch: (() => void) | undefined;

    const cleanup = () => {
      unwatch?.();
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
      parentSignal.removeEventListener("abort", onParentAbort);
    };

    const finishResolve = (response: Response, viaRelayHedge: boolean) => {
      if (settled) {
        void response.body?.cancel().catch(() => {});
        return;
      }
      settled = true;
      cleanup();
      if (viaRelayHedge) {
        directCtrl.abort();
        onRelayWon();
      } else {
        relayCtrl.abort();
      }
      resolve({ response, viaRelayHedge });
    };

    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      directCtrl.abort();
      relayCtrl.abort();
      reject(err);
    };

    const onParentAbort = () => finishReject(parentSignal.reason ?? new DOMException("Aborted", "AbortError"));
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    const launchRelayHedge = () => {
      if (settled || relayStarted || parentSignal.aborted) return;
      if (hedgeTimer !== undefined) {
        clearTimeout(hedgeTimer);
        hedgeTimer = undefined;
      }
      relayStarted = true;
      void relaySend(targetUrl, { ...reqInit, signal: relayCtrl.signal }).then(
        (res) => {
          if (res.status >= 502 && res.status <= 504 && !directFailed) {
            relayFailed = true;
            void res.body?.cancel().catch(() => {});
            return;
          }
          finishResolve(res, true);
        },
        () => {
          relayFailed = true;
          if (directFailed) finishReject(directErr);
        },
      );
    };

    hedgeTimer = setTimeout(launchRelayHedge, hedgeDelayMs);
    unwatch = watch(launchRelayHedge);

    void directSend(targetUrl, { ...reqInit, signal: directCtrl.signal }).then(
      (res) => finishResolve(res, false),
      (err) => {
        // Relay winning the hedge deliberately aborts the still-pending Direct leg. That
        // cancellation is local to this request and must not tear down the healthy link.
        if (settled) return;
        directFailed = true;
        directErr = err;
        if (parentSignal.aborted) {
          finishReject(err);
        } else {
          onDirectFailure();
          if (!relayStarted) {
            // A hard Direct failure is stronger evidence than the hedge delay. Reuse the
            // already-authenticated Relay immediately instead of forcing a full route retry.
            launchRelayHedge();
          } else if (relayFailed) {
            finishReject(err);
          }
        }
      },
    );
  });
}

export function createRemoteHostConnection(
  binding: RemoteHostBinding,
  scopedFetch: RouteFetch,
  onTailscaleRoute?: (origin: string | null) => void,
  onLanRoutes?: (origins: string[] | null) => void,
) {
  // Relay capabilities depend on the original transport identity.
  const local = localAccess.get(scopedFetch);
  const fetchRoute = local?.transport ?? scopedFetch;
  // Keep the transport's candidate list independent of the directory's persisted binding.
  binding = { ...binding };
  let routeRevision = 0;
  let syncedOrigin = binding.syncedTailscaleOrigin;
  const verifiedOrigins = new WeakSet<HostRoute>();
  function learnRoute(proof: HostProof) {
    const current = active;
    if (!current || !proof.sessionOk || (!proof.tailscale && !proof.lan)) return;
    const revision = ++routeRevision;
    const network = networkScope;
    // Optional addresses have independent signatures. Keep their verification off
    // the initial snapshot path and discard results from superseded sessions.
    const verify = (signature: string, payload: Uint8Array<ArrayBuffer>, accept: () => void) => {
      void verifyHostEd25519Signature(proof.publicKey, signature, payload)
        .then((valid) => {
          if (
            valid &&
            revision === routeRevision &&
            active === current &&
            network === networkScope &&
            !stopped &&
            current.instanceId === proof.instanceId
          )
            accept();
        })
        .catch(() => {});
    };
    if (onTailscaleRoute && proof.tailscale) {
      const { origin, signature } = proof.tailscale;
      verify(signature, tailscaleRoutePayload(proof, proof.nonce, binding.grant.id, origin), () =>
        onTailscaleRoute(origin),
      );
    }
    if (onLanRoutes && proof.lan && binding.grant.paths.includes("lan")) {
      const { origins, signature } = proof.lan;
      verify(signature, lanRoutesPayload(proof, proof.nonce, binding.grant.id, origins), () => onLanRoutes(origins));
    }
  }
  let mode = binding.mode;
  let allowNatTraversal = binding.allowNatTraversal !== false;
  let active: ActiveRoute | null = null;
  let suspendedRelay: { route: HostRoute; until: number; timeoutMs: number } | null = null;

  function releaseSuspended(keep?: HostRoute) {
    if (suspendedRelay && suspendedRelay.route !== keep) closeRelayRouteTransport(suspendedRelay.route);
    suspendedRelay = null;
  }
  let failedRoute: Pick<ActiveRoute, "route" | "instanceId"> | null = null;
  let preferredCandidate: { route: HostRoute; instanceId: string; firstSeenAt: number; confirmMs: number } | null =
    null;
  let confirmationTimer: ReturnType<typeof setTimeout> | undefined;
  let networkGeneration = 0;
  let networkScope = new AbortController();
  let lastRoamCheckAt = -Infinity;
  let selecting: Promise<void> | null = null;
  let checking: Promise<void> | null = null;
  let switching: AbortController | null = null;
  let committingMode: Promise<void> | null = null;
  let probes = new AbortController();
  let stopped = false;
  let invalid: HostRequestError | null = null;
  let lastActivityAt = 0;
  let activityRevision = 0;
  let nextReadCheck = 0;
  let networkType: "wifi" | "cellular" | "none" | "unknown" = "unknown";
  let lastAllRoutesExhaustedAt = 0;
  let envMonitorCleanup: (() => void) | null = null;
  let latencyTimer: ReturnType<typeof setTimeout> | undefined;
  let discoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const routeKey = (route: HostRoute) => `${route.kind}\0${route.origin}`;
  const routeObservations = new Map<string, RouteObservation>();
  const prioritizeRelayRoutesByLatency = (routes: readonly HostRoute[]): HostRoute[] => {
    const relays = routes.filter((route) => route.kind === "relay");
    if (relays.length < 2) return [...routes];
    const now = Date.now();
    const rememberedRtts = readRememberedRelayRttHints(binding.hostId, networkType);
    const observedRtt = (route: HostRoute): number | null => {
      const observation = routeObservations.get(routeKey(route));
      if (
        route.kind !== "relay" ||
        observation?.status !== "reachable" ||
        typeof observation.rttMs !== "number" ||
        now - observation.checkedAt >= RELAY_LATENCY_SAMPLE_MAX_AGE_MS
      ) {
        return rememberedRtts.get(routeKey(route))?.rttMs ?? null;
      }
      return observation.rttMs;
    };
    // Tailscale keeps a measured home DERP per peer. Preserve route kind order,
    // but use the freshest successful Relay RTT when choosing among Relay edges.
    const sortedRelays = [...relays].sort((left, right) => {
      const leftRtt = observedRtt(left);
      const rightRtt = observedRtt(right);
      if (leftRtt === null && rightRtt === null) return 0;
      if (leftRtt === null) return 1;
      if (rightRtt === null) return -1;
      return leftRtt - rightRtt;
    });
    let relayIndex = 0;
    return routes.map((route) => {
      if (route.kind !== "relay") return route;
      return sortedRelays[relayIndex++] ?? route;
    });
  };
  let observationsSnapshot: RouteObservation[] = [];
  const listeners = new Set<(handoff: boolean) => void>();
  const viewers = new Set<() => void>();
  const cooldowns = new Map<string, { until: number; failures: number }>();
  const lastDirectUse = new Map<string, number>();
  const traversalSupported = new WeakSet<HostRoute>();
  const directCapsByRoute = new WeakMap<HostRoute, HostProofDirectCapabilities>();
  const relayCapsByRoute = new WeakMap<HostRoute, HostProofRelayCapabilities>();
  let backgroundIdle = false;
  let hiddenAt: number | null = null;
  let lowBandwidthMode: LowBandwidthMode = "auto";
  let roamTimer: ReturnType<typeof setTimeout> | undefined;
  const quality = createLinkQualityTracker();

  const isRelayMetered = () => active?.direct?.active?.metered ?? active?.relayMetered ?? false;
  const currentLinkQuality = (): LinkQualitySummary => {
    const direct = active?.direct?.active;
    return quality.snapshot({
      loopback: false,
      relayMetered: direct?.metered ?? Boolean(active?.relayMetered && (!direct || active.direct?.usingPeerRelay)),
      lowBandwidthMode,
      externalRttMs: direct ? direct.rttMs : (active?.latency?.ms ?? null),
      externalJitterMs: direct ? direct.jitterMs : null,
    });
  };

  const adaptiveRouteTimeoutMs = (route: HostRoute): number =>
    computeAdaptiveTimeoutMs(routeTimeoutMs(route), currentLinkQuality());

  function recordQuality(sample: number | null) {
    const previous = currentLinkQuality();
    if (sample === null) quality.recordOutcome(false);
    else quality.recordRtt(sample);
    const next = currentLinkQuality();
    if (
      previous.grade !== next.grade ||
      previous.reason !== next.reason ||
      previous.lossRate !== next.lossRate ||
      (previous.jitterMs == null) !== (next.jitterMs == null)
    )
      publish();
  }

  const rebuildObservationsSnapshot = () => {
    const byKind = new Map<RouteKind, RouteObservation>();
    const rank = (status: RouteObservation["status"]) => (status === "reachable" ? 0 : status === "rejected" ? 1 : 2);
    for (const obs of routeObservations.values()) {
      const prev = byKind.get(obs.kind);
      if (!prev) {
        byKind.set(obs.kind, obs);
        continue;
      }
      const prevRank = rank(prev.status);
      const nextRank = rank(obs.status);
      if (
        nextRank < prevRank ||
        (nextRank === prevRank &&
          ((obs.status === "reachable" &&
            typeof obs.rttMs === "number" &&
            (typeof prev.rttMs !== "number" || obs.rttMs < prev.rttMs)) ||
            obs.checkedAt > prev.checkedAt))
      ) {
        byKind.set(obs.kind, obs);
      }
    }
    observationsSnapshot = [...byKind.values()];
  };

  const publish = (handoff = false) => {
    for (const listener of listeners) listener(handoff);
  };

  const noteActivity = () => {
    activityRevision++;
    lastActivityAt = Date.now();
    quality.noteSync(lastActivityAt);
    if (active) {
      active.consecutiveNonStreamFailures = 0;
      active.firstNonStreamFailureAt = 0;
    }
  };

  const isCooledDown = (route: HostRoute) => (cooldowns.get(routeKey(route))?.until ?? 0) > Date.now();

  const markRouteCooldown = (route: HostRoute, error?: unknown) => {
    const key = routeKey(route);
    const prev = cooldowns.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    // Retry a network still warming up quickly, but don't immediately return to a
    // path that just dropped a live connection.
    const steps = route.kind === "relay" ? ROUTE_COOLDOWN_STEPS_MS : DIRECT_DISCOVERY_MS;
    const step = steps[failures - 1] ?? steps.at(-1) ?? steps[0];
    let delay: number = step;
    if (isLocalNetworkDenial(error)) delay = ROUTE_COOLDOWN_STEPS_MS[2];
    else if (route === active?.route) delay = Math.max(ROUTE_COOLDOWN_STEPS_MS[0], step);
    else if (
      route.kind !== "relay" &&
      lowBandwidthMode !== "on" &&
      Date.now() - (lastDirectUse.get(key) ?? -Infinity) < RECENT_DIRECT_WINDOW_MS
    ) {
      // A known address can recover without a physical interface change.
      // Only keep it warm briefly. Unused addresses retain normal backoff.
      delay = Math.min(step, RECENT_DIRECT_RETRY_MS);
    }
    cooldowns.set(key, { until: Date.now() + delay, failures });
  };

  const clearRouteCooldown = (route: HostRoute) => {
    cooldowns.delete(routeKey(route));
  };

  const resetCooldowns = () => {
    cooldowns.clear();
    lastAllRoutesExhaustedAt = 0;
  };

  const multiRelay = binding.routes.filter((route) => route.kind === "relay").length > 1;
  let nextRegionCheck = 0;
  let regionHoldUntil = 0;
  let lastRegionCheck = -Infinity;
  let slowReads: { count: number; since: number } | null = null;
  let lastLanComparison = -Infinity;
  let regionCursor = 0;

  function eligibleForRegion(current: ActiveRoute) {
    return (
      multiRelay &&
      Date.now() >= regionHoldUntil &&
      current.route.kind === "relay" &&
      mode === "auto" &&
      !current.direct?.active &&
      !backgroundIdle &&
      !stopped &&
      !invalid &&
      !switching &&
      online() &&
      networkType !== "none" &&
      globalThis.document?.visibilityState !== "hidden"
    );
  }

  // Probe one alternate at a time. Rotate even if one region was slow in
  // an old network. A previous winner only influences initial dialing.
  function nextRegion(current: ActiveRoute) {
    if (!eligibleForRegion(current) || Date.now() < nextRegionCheck) return;
    const routes = binding.routes;
    for (let n = 0; n < routes.length; n++) {
      const route = routes[regionCursor++ % routes.length];
      if (route?.kind === "relay" && route.origin !== current.route.origin && !isCooledDown(route)) return route;
    }
  }
  function freshRouteRtt(route: HostRoute) {
    const sample = routeObservations.get(routeKey(route));
    if (sample?.status !== "reachable" || sample.rttMs == null || Date.now() - sample.checkedAt >= ROUTE_PROBE_FRESH_MS)
      return Infinity;
    return sample.rttMs;
  }
  function regionWins(current: ActiveRoute, candidate: HostRoute) {
    if (!eligibleForRegion(current) || candidate.kind !== "relay" || current.route.origin === candidate.origin)
      return false;
    const base = freshRouteRtt(current.route);
    const alternative = freshRouteRtt(candidate);
    return materialImprovement(base, alternative);
  }
  function materialImprovement(base: number, alternative: number) {
    // Keep the regional pilot's 20 ms floor and netcheck's one-third gain.
    return (
      Number.isFinite(base) &&
      Number.isFinite(alternative) &&
      alternative >= 0 &&
      base - alternative >= 20 &&
      alternative * 3 <= base * 2
    );
  }

  // Repeated slow reads can wake a comparison early. Only fresh, paired
  // measurements may move traffic off a working LAN or between regions.
  function observePathDelay(current: ActiveRoute, ms: number, now: number) {
    const base = current.latency?.ms;
    const lan = isPrivateLanRoute(current.route);
    const eligible = lan
      ? mode === "auto" &&
        networkType !== "cellular" &&
        !switching &&
        !current.pendingWrites &&
        lowBandwidthMode !== "on" &&
        canProbeInForeground()
      : eligibleForRegion(current);
    if (
      !eligible ||
      !envMonitorCleanup ||
      checking ||
      confirmationTimer ||
      !apiRef ||
      base === undefined ||
      now - (lan ? lastLanComparison : lastRegionCheck) < LATENCY_REFRESH_MS ||
      ms < (lan ? LATENCY_DEGRADED_THRESHOLD_MS : Math.max(base + 40, base * 1.5))
    ) {
      slowReads = null;
      return;
    }
    if (!slowReads || now - slowReads.since > 10_000) slowReads = { since: now, count: 0 };
    if (++slowReads.count < 3) return;
    slowReads = null;
    if (lan) {
      const vpn = binding.routes.filter((route) => route.kind === "tailscale" && !isCooledDown(route));
      if (!vpn.length) return;
      lastLanComparison = now;
      void compareRoutes(current, vpn, false);
      return;
    }
    nextRegionCheck = 0;
    void apiRef.recheck(false).catch(() => {});
  }

  const clearNetworkConfirmation = () => {
    lastRoamCheckAt = -Infinity;
    lastLanComparison = -Infinity;
    nextReadCheck = 0;
    slowReads = null;
    lastRegionCheck = -Infinity;
    nextRegionCheck = 0;
    switching?.abort();
    networkGeneration++;
    clearTimeout(confirmationTimer);
    confirmationTimer = undefined;
    preferredCandidate = null;
  };

  function latencySampleMaxAge(route: HostRoute): number {
    return route.kind === "relay" ? RELAY_LATENCY_SAMPLE_MAX_AGE_MS : LATENCY_SAMPLE_MAX_AGE_MS;
  }

  function latencyRefreshInterval(route: HostRoute, displayedMs?: number | null): number {
    if (route.kind === "relay") {
      return !active?.direct?.active && displayedMs != null && displayedMs >= LATENCY_DEGRADED_THRESHOLD_MS
        ? LATENCY_REFRESH_MS
        : RELAY_LATENCY_REFRESH_MS;
    }
    if (typeof displayedMs === "number" && displayedMs >= LATENCY_DEGRADED_THRESHOLD_MS) {
      return LATENCY_DEGRADED_REFRESH_MS;
    }
    return LATENCY_REFRESH_MS;
  }

  function useRelayResponse(current: ActiveRoute, observed: { ms: number; at: number }) {
    const { ms, warmSamples } = computeFilteredLatency(current.latency, Math.round(observed.ms));
    const changed = current.latency?.ms !== ms;
    current.latency = { ms, at: observed.at, warmSamples };
    routeObservations.set(routeKey(current.route), {
      kind: "relay",
      status: "reachable",
      rttMs: ms,
      checkedAt: observed.at,
    });
    if (current.route.kind === "relay") {
      writeRememberedRelayRttHint(binding.hostId, networkType, routeKey(current.route), observed.ms);
    }
    rebuildObservationsSnapshot();
    if (changed) publish();
    scheduleLatencyRefresh(latencyRefreshInterval(current.route, ms), false);
  }

  function preferredDirect(route: HostRoute, current: ActiveRoute, cellular: boolean) {
    return (
      route.kind !== "relay" &&
      !(cellular && isPrivateLanRoute(route)) &&
      routeRank(route, cellular) < routeRank(current.route, cellular)
    );
  }

  function nextDiscoveryAt(route: HostRoute) {
    const key = routeKey(route);
    const observation = routeObservations.get(key);
    return cooldowns.get(key)?.until ?? (observation ? observation.checkedAt + LATENCY_REFRESH_MS : 0);
  }

  // LAN and VPN may become reachable without a browser network event.
  // Share one discovery timer independent of Relay latency sampling.
  function schedulePreferredCheck(minDelay = LATENCY_QUICK_REFRESH_MS) {
    clearTimeout(discoveryTimer);
    discoveryTimer = undefined;
    const current = active;
    if (
      !current ||
      !envMonitorCleanup ||
      mode !== "auto" ||
      !canProbeInForeground() ||
      globalThis.document?.visibilityState !== "visible"
    )
      return;
    const cellular = networkType === "cellular";
    const now = Date.now();
    let due = Infinity;
    for (const route of binding.routes) {
      if (!preferredDirect(route, current, cellular)) continue;
      // A cancelled cold race gets one early retry. Respect failed attempts
      // and leave a faster verified data channel alone between comparisons.
      due = Math.min(due, nextDiscoveryAt(route));
    }
    if (!Number.isFinite(due)) return;
    discoveryTimer = setTimeout(
      () => {
        discoveryTimer = undefined;
        if (active !== current || !canProbeInForeground() || mode !== "auto") return;
        if (checking || switching || current.confirmAfterWrite || confirmationTimer || roamTimer) {
          schedulePreferredCheck();
          return;
        }
        // Don't wake the metered Relay just to learn that LAN is still
        // unreachable. A successful candidate revalidates stale proofs.
        const ready = ordered(binding.routes, "auto", cellular).filter(
          (route) => preferredDirect(route, current, cellular) && nextDiscoveryAt(route) <= Date.now(),
        );
        if (!ready.length) {
          schedulePreferredCheck();
          return;
        }
        void compareRoutes(current, ready, true).then(() => {
          if (active === current) schedulePreferredCheck(RECENT_DIRECT_RETRY_MS);
        });
      },
      Math.max(minDelay, due - now),
    );
  }

  function scheduleLatencyRefresh(delay: number, allowConfirmation = true) {
    clearTimeout(latencyTimer);
    latencyTimer = undefined;
    const current = active;
    if (
      !current ||
      !envMonitorCleanup ||
      backgroundIdle ||
      networkType === "none" ||
      (globalThis.document?.visibilityState !== "visible" &&
        !(multiRelay && fetchRoute.relayResponseTime && !globalThis.document)) ||
      !online()
    )
      return;

    const maxAge = latencySampleMaxAge(current.route);
    const expiresAt = (current.latency?.at ?? Infinity) + maxAge;
    const untilExpiry = Math.max(0, expiresAt - Date.now());
    latencyTimer = setTimeout(
      () => {
        if (untilExpiry < delay) {
          current.latency = null;
          publish();
          scheduleLatencyRefresh(delay - untilExpiry, allowConfirmation);
          return;
        }
        // Periodic traffic must not keep a connection stuck on the original
        // region. Share the current proof with the recheck, including on Node.
        if (active === current && eligibleForRegion(current) && Date.now() >= nextRegionCheck && !checking && apiRef) {
          void apiRef.recheck(false).catch(() => {});
          return;
        }
        // Reuse recent Host responses for Relay latency. Edge keepalive only measures the first leg.
        const now = Date.now();
        const observed = current.direct?.active ? null : current.observedRtt;
        if (
          current.route.kind === "relay" &&
          observed &&
          observed.at > (current.latency?.at ?? 0) &&
          now - observed.at < RELAY_LATENCY_REFRESH_MS &&
          now - current.lastAuthCheckedAt < LATENCY_AUTH_REVALIDATE_MS
        ) {
          useRelayResponse(current, observed);
          return;
        }
        void checkActiveRoute(current, allowConfirmation).catch((error) => {
          if (active === current) invalidateForProofError(error);
        });
      },
      Math.min(delay, untilExpiry),
    );
  }

  // Native Wi-Fi and a live transport can coexist with an offline WebView.
  const online = () => globalThis.navigator?.onLine !== false || (networkType === "wifi" && active !== null);
  const canRefreshLan = (current: ActiveRoute) =>
    !!onLanRoutes &&
    binding.grant.paths.includes("lan") &&
    mode === "auto" &&
    current.route.kind !== "lan" &&
    networkType !== "cellular" &&
    networkType !== "none";

  function syncDirect(current: ActiveRoute, resetPath = false) {
    if (active !== current || current.route.kind !== "relay") return;
    const route = current.route;
    if (resetPath) current.downloads = undefined;
    const nativeDirect = fetchRoute.nativeDirect;
    const policy = nativeDirect?.policy();
    if (policy && !policy.aborted && current.traversalPolicy !== policy) {
      current.traversalPolicy = policy;
      policy.addEventListener(
        "abort",
        () => {
          if (active === current && current.traversalPolicy === policy) syncDirect(current);
        },
        { once: true, signal: current.controller.signal },
      );
    }
    const native = fetchRoute.peerRelay;
    const peerRelay =
      native &&
      current.relayCapabilities?.peerRelayUdpRtc === true &&
      current.relayCapabilities.peerRelayUdpEndpoint === native.endpoint
        ? native
        : null;
    const relay = peerRelay || nativeDirect ? fetchRoute(route, binding.hostId) : relayFetchInstances.get(route);
    const endpoint = current.relayCapabilities?.peerRelayUdpEndpoint;
    const address = endpoint && peerIceAddress(endpoint);
    const browserRelay =
      !peerRelay &&
      fetchRoute === defaultRouteFetch &&
      current.relayCapabilities?.peerRelayIce &&
      address &&
      (!isPrivateOrLocalHostname(address.ip) || address.ip === new URL(route.origin).hostname)
        ? endpoint
        : undefined;
    const allowed =
      allowNatTraversal &&
      mode === "auto" &&
      !stopped &&
      !invalid &&
      !policy?.aborted &&
      (peerRelay || envMonitorCleanup) &&
      binding.grant.paths.includes("relay") &&
      binding.routes.some(
        (r) =>
          r.kind === "relay" &&
          r.origin === route.origin &&
          r.hostPublicKey === route.hostPublicKey &&
          r.accessToken === route.accessToken,
      ) &&
      traversalSupported.has(current.route) &&
      (nativeDirect ||
        peerRelay ||
        (typeof globalThis.RTCPeerConnection === "function" && fetchRoute === defaultRouteFetch));
    const visible =
      !backgroundIdle && online() && networkType !== "none" && globalThis.document?.visibilityState !== "hidden";
    if (
      current.direct &&
      (resetPath ||
        !allowed ||
        !relay ||
        !!current.nativeRelayAvailable !== !!peerRelay ||
        current.browserRelay !== browserRelay)
    ) {
      const wasDirect = !!current.direct.active;
      current.direct.close();
      current.direct = undefined;
      current.nativeRelayAvailable = false;
      if (wasDirect) {
        current.observedRtt = null;
        scheduleLatencyRefresh(LATENCY_QUICK_REFRESH_MS);
        publish(true);
      } else publish();
    }
    if (!allowed || !relay) return;
    const starting = !current.direct;
    current.nativeRelayAvailable = !!peerRelay;
    current.browserRelay = browserRelay;
    current.direct ??= createDirectPath({
      ...(browserRelay ? { browserRelay } : {}),
      ...(nativeDirect ? { createNativeRtc: () => nativeDirect.create(route, binding.hostId) } : {}),
      ...(peerRelay
        ? {
            openPeerRelay: (signal: AbortSignal, close: () => void) =>
              peerRelay.open(route, {
                endpoint: peerRelay.endpoint,
                hostId: binding.hostId,
                hostPublicKey: route.hostPublicKey,
                instanceId: current.instanceId,
                dataEpoch: binding.dataEpoch,
                grantId: binding.grant.id,
                headers: deviceHeaders(binding),
                signal,
                close,
              }),
          }
        : {}),
      relay,
      origin: VIRTUAL_ORIGIN,
      instanceId: current.instanceId,
      grantId: binding.grant.id,
      headers: deviceHeaders(binding),
      capabilities: current.directCapabilities ?? directCapsByRoute.get(route),
      async beforeConnect(lastFailureAt) {
        requireAccess();
        // Never gather public candidates on a stale permission after a long
        // background period, a failed negotiation or a dropped channel.
        if (
          (lastFailureAt !== undefined && current.lastAuthCheckedAt <= lastFailureAt) ||
          Date.now() - current.lastAuthCheckedAt >= ROUTE_PROBE_FRESH_MS
        ) {
          try {
            await checkActiveRoute(current, false, true);
          } catch (error) {
            if (active === current) invalidateForProofError(error);
            throw error;
          }
        }
      },
      relayLatency: () => {
        const sample = current.latency;
        const recent = current.observedRtt;
        if (!current.direct?.active && recent && Date.now() - recent.at < ROUTE_PROBE_FRESH_MS) {
          return Math.min(sample?.ms ?? Infinity, recent.ms);
        }
        return sample && Date.now() - sample.at < RELAY_LATENCY_SAMPLE_MAX_AGE_MS ? sample.ms : null;
      },
      async confirmFallback() {
        if (current.pendingWrites || switching) return null;
        try {
          await checkActiveRoute(current, false, true);
          const fresh = routeObservations.get(routeKey(current.route));
          return !current.pendingWrites && fresh?.status === "reachable" ? (fresh.rttMs ?? null) : null;
        } catch (error) {
          if (active === current) invalidateForProofError(error);
          return null;
        }
      },
      async beforePromotion(signal) {
        while (current.pendingWrites) await waitForWriteHeaders(current, signal);
        if (switching || current !== active || mode !== "auto") throw new Error("Route changed");
        requireAccess();
      },
      async verify(send, signal) {
        requireAccess();
        const { proof, rttMs } = await prove(current.route, binding, () => send, signal, {
          headers: deviceHeaders(binding),
          timeoutMs: 4_000,
        });
        signal.throwIfAborted();
        if (proof.sessionOk !== true || current !== active) throw new Error("Direct session not authorized");
        assertMatchingInstance(current, proof);
        return rttMs;
      },
      changed(handoff) {
        if (current !== active) return;
        if (handoff) {
          // Keep reads and writes already sent on their original carrier.
          // Only the event stream resumes at the store's applied cursor.
          current.observedRtt = null;
          scheduleLatencyRefresh(current.direct?.active ? RELAY_LATENCY_REFRESH_MS : LATENCY_QUICK_REFRESH_MS);
        }
        publish(handoff);
      },
    });
    current.direct.foreground(visible);
    if (starting) publish();
  }

  const detachEnvMonitors = () => {
    envMonitorCleanup?.();
    envMonitorCleanup = null;
    hiddenAt = null;
    clearTimeout(discoveryTimer);
    discoveryTimer = undefined;
    clearTimeout(latencyTimer);
    latencyTimer = undefined;
    clearTimeout(roamTimer);
    roamTimer = undefined;
  };

  // Keep a fast failure path on healthy networks without treating ordinary
  // cellular jitter as a dead socket. Never spend the full cold-dial budget.
  function pathWakeBudget(current: ActiveRoute, minimumMs: number) {
    const { srttMs, jitterMs } = currentLinkQuality();
    const typical = current.latency?.ms ?? srttMs ?? 0;
    return Math.round(Math.min(4_000, Math.max(minimumMs, typical * 2.5 + 350 + 2 * (jitterMs ?? 0))));
  }

  function probeStandby(current: ActiveRoute, minimumMs: number) {
    const standby = relaySession(current.route);
    if (!standby?.probe || !standby.connected?.()) return;
    const generation = networkGeneration;
    const revision = activityRevision;
    void standby.probe(pathWakeBudget(current, minimumMs)).catch(() => {
      if (
        active === current &&
        generation === networkGeneration &&
        revision === activityRevision &&
        !current.direct?.active &&
        !current.pendingWrites
      )
        routeFailed(current);
    });
  }

  const triggerRoamRecovery = () => {
    if (stopped || invalid || !online() || networkType === "none") return;
    const cur = active;
    if (!cur) return;
    cur.direct?.roamReset();
    syncDirect(cur);
    cur.direct?.checkActive();
    if (backgroundIdle || globalThis.document?.visibilityState === "hidden") return;
    lastRoamCheckAt = Date.now();
    // Recent traffic may belong to the old interface. Check even a preferred
    // VPN path before waiting for the next user request to expose a dead link.
    const cellular = networkType === "cellular";
    const refreshRoutes = canRefreshLan(cur);
    if (
      !refreshRoutes &&
      (isPrivateLanRoute(cur.route) ||
        (cur.route.kind !== "relay" && !binding.routes.some((route) => preferredDirect(route, cur, cellular))))
    ) {
      if (!cur.latency) void checkFallback(cur, "roam");
      return;
    }
    // Check the existing WebSocket independently of the data channel.
    // A late failure on an old network cannot retire the new route.
    probeStandby(cur, networkType === "cellular" ? 2_000 : 1_200);
    if (mode === "auto" && !checking) {
      void apiRef?.recheck(false, { skipCurrentIfActiveWithinMs: 25_000, refreshRoutes }).catch(() => {});
    }
  };

  let apiRef: { recheck: (force?: boolean, opts?: RemoteRecheckOptions) => Promise<void> } | null = null;

  const notifyNetworkChange = () => {
    releaseSuspended();
    if (stopped || invalid) return;
    networkScope.abort();
    networkScope = new AbortController();
    // Retire only validation work. A live stream, an already submitted
    // command and a competing cold Relay dial have independent lifetimes.
    checking = null;
    if (active && plainLan(active.route)) active.lanCheck = null;
    clearNetworkConfirmation();
    clearTimeout(roamTimer);
    roamTimer = undefined;
    const reachable = online() && networkType !== "none";
    if (active) {
      active.probe = null;
      active.probeWithAuth = false;
      active.confirmAfterWrite = false;
      active.latency = null;
      active.observedRtt = null;
      active.downloads = undefined;
      // A VPN or interface change need not invalidate a working channel.
      // The debounced recovery checks it before considering a handoff.
      if (reachable) active.direct?.foreground(false);
      else syncDirect(active, true);
      publish();
    }
    if (reachable) {
      resetCooldowns();
      quality.resetForRouteChange();
      // Initial network information often arrives just before the first
      // connection. Its own race already probes the available addresses.
      const previous = active;
      if (previous) {
        roamTimer = setTimeout(() => {
          roamTimer = undefined;
          if (active === previous) triggerRoamRecovery();
        }, 150);
      }
    }
    schedulePreferredCheck();
    // A warm Relay gets an immediate liveness check above. Give a new
    // authenticated dial or fresh application response time to supply RTT.
    scheduleLatencyRefresh(
      reachable && active?.route.kind === "relay" ? LATENCY_FOREGROUND_SETTLE_MS : LATENCY_QUICK_REFRESH_MS,
    );
  };

  const attachEnvMonitors = () => {
    if (envMonitorCleanup) return;
    const cleanups: (() => void)[] = [];
    if (typeof globalThis.window !== "undefined" && typeof globalThis.window.addEventListener === "function") {
      const onNetworkChange = notifyNetworkChange;
      globalThis.window.addEventListener("online", onNetworkChange);
      globalThis.window.addEventListener("offline", onNetworkChange);
      cleanups.push(() => {
        globalThis.window.removeEventListener("online", onNetworkChange);
        globalThis.window.removeEventListener("offline", onNetworkChange);
      });
      // Detect Wi-Fi <-> 5G / interface switches even when `navigator.onLine` stays `true`.
      const navConn = (
        globalThis.navigator as
          | (Navigator & {
              connection?: {
                type?: string;
                addEventListener?: (type: string, cb: () => void) => void;
                removeEventListener?: (type: string, cb: () => void) => void;
              };
            })
          | undefined
      )?.connection;
      if (navConn?.addEventListener && navConn.removeEventListener) {
        // Chrome also fires "change" when its RTT/downlink estimate moves.
        // A quality hint alone must never close a healthy data channel or
        // interrupt a write. Recheck the live path on a bounded cadence.
        let interfaceType = navConn.type;
        let nextHintAt = 0;
        const onConnectionHint = () => {
          const previous = interfaceType;
          interfaceType = navConn.type;
          if (!online() || (previous && interfaceType && interfaceType !== previous)) {
            onNetworkChange();
            return;
          }
          if (
            Date.now() < nextHintAt ||
            stopped ||
            invalid ||
            backgroundIdle ||
            globalThis.document?.visibilityState === "hidden"
          )
            return;
          nextHintAt = Date.now() + 15_000;
          if (active?.direct?.active) {
            active.direct.checkActive();
          } else if (active && !roamTimer && !checking && !active.direct) {
            void apiRef?.recheck(false, { skipCurrentIfActiveWithinMs: 25_000 }).catch(() => {});
          }
        };
        navConn.addEventListener("change", onConnectionHint);
        cleanups.push(() => navConn.removeEventListener?.("change", onConnectionHint));
      }
    }
    if (typeof globalThis.document !== "undefined" && typeof globalThis.document.addEventListener === "function") {
      const onVisibility = () => {
        if (active) syncDirect(active);
        schedulePreferredCheck();
        if (globalThis.document.visibilityState === "hidden") {
          hiddenAt = Date.now();
          clearNetworkConfirmation();
          // The store pauses SSE separately. The Relay session keeps its normal idle deadline.
          clearTimeout(latencyTimer);
          latencyTimer = undefined;
          return;
        }
        const awayMs = hiddenAt !== null ? Date.now() - hiddenAt : 0;
        hiddenAt = null;
        // A simultaneous network switch already schedules its own wake probe.
        if (awayMs >= 10_000 && active && !backgroundIdle && !roamTimer && networkType !== "none" && online()) {
          probeStandby(active, awayMs >= 25_000 ? 1_000 : 1_500);
          if (canRefreshLan(active) && Date.now() - active.lastAuthCheckedAt >= 10_000)
            void apiRef?.recheck(false, { refreshRoutes: true }).catch(() => {});
        }
        // Do NOT wipe route cooldowns on ordinary tab/app switches (avoids doomed 1.5s LAN probes on cellular);
        // cooldowns reset on actual network changes or explicit recheck(true).
        // Stagger direct-route probes past foreground SSE reconnect & snapshot catch-up bursts so RTT stays accurate.
        scheduleLatencyRefresh(
          active?.route.kind === "relay" && (activeRttMs() ?? Infinity) < LATENCY_DEGRADED_THRESHOLD_MS
            ? RELAY_LATENCY_REFRESH_MS
            : LATENCY_FOREGROUND_SETTLE_MS,
        );
      };
      globalThis.document.addEventListener("visibilitychange", onVisibility);
      cleanups.push(() => {
        globalThis.document.removeEventListener("visibilitychange", onVisibility);
      });
    }
    envMonitorCleanup = () => {
      for (const fn of cleanups) fn();
    };
    schedulePreferredCheck();
    scheduleLatencyRefresh(LATENCY_QUICK_REFRESH_MS);
  };

  const retiring = new Set<() => void>();
  function relaySession(route: HostRoute) {
    if (route.kind !== "relay") return;
    if (fetchRoute !== defaultRouteFetch) return fetchRoute.relaySession?.(route, binding.hostId);
    const send = relayFetchInstances.get(route);
    const transport = loadedRelay;
    if (!send || !transport) return;
    return {
      connected: () => transport.getRelayFetchTelemetry(send)?.connected === true,
      pacingLegacyDownloads: () => transport.getRelayFetchTelemetry(send)?.pacingLegacyDownloads === true,
      probe: (ms: number) => transport.probeRelayFetch(send, ms),
      ping: (timeoutMs: number) => transport.pingRelayHost(send, timeoutMs),
      idle: () => transport.waitForRelayFetchIdle(send),
      suspend: (ms: number) => transport.suspendRelayFetch(send, ms),
    };
  }
  function suspendAlternates() {
    if (!multiRelay) return;
    for (const route of binding.routes) {
      if (route.kind === "relay" && route !== active?.route && route !== suspendedRelay?.route) {
        // A losing signed proof should not keep a second socket awake for
        // ten minutes. Allow a quick confirmation without another cold dial.
        relaySession(route)?.suspend(8_000);
      }
    }
  }
  function retireRegion(previous: ActiveRoute) {
    const idle = relaySession(previous.route)?.idle();
    if (!idle) {
      previous.controller.abort();
      return;
    }
    // SSE is replaced via publish(). Allow in-flight bodies to reach wire EOF.
    const finish = () => {
      if (!retiring.delete(finish)) return;
      clearTimeout(timeout);
      previous.controller.abort();
      if (active?.route !== previous.route) relaySession(previous.route)?.suspend(8_000);
    };
    const timeout = setTimeout(finish, 45_000);
    retiring.add(finish);
    void idle.then(finish, finish);
  }
  const change = (route: HostRoute | null, instanceId = "", controller?: AbortController) => {
    if ((active?.route === route && active.instanceId === instanceId) || (!active && !route)) return;
    const previous = active;
    if (previous && previous.route.kind !== "relay") lastDirectUse.set(routeKey(previous.route), lastActivityAt);
    nextReadCheck = 0;
    slowReads = null;
    const priorPath = previous ?? failedRoute;
    if (route) failedRoute = null;
    clearTimeout(confirmationTimer);
    confirmationTimer = undefined;
    preferredCandidate = null;
    const sample = route ? routeObservations.get(routeKey(route)) : undefined;
    active = route
      ? {
          route,
          directCapabilities: directCapsByRoute.get(route),
          relayCapabilities: relayCapsByRoute.get(route),
          controller: controller ?? new AbortController(),
          instanceId,
          observedRtt: null,
          relayMetered: route.kind === "relay" && relayCapsByRoute.get(route)?.unmeteredReprDigest !== true,
          latency: sample?.rttMs == null ? null : { ms: sample.rttMs, at: sample.checkedAt, warmSamples: [] },
          lastAuthCheckedAt: Date.now(),
          probe: null,
          probeWithAuth: false,
          activeSseCount: 0,
          pendingWrites: 0,
          confirmAfterWrite: false,
          consecutiveNonStreamFailures: 0,
          firstNonStreamFailureAt: 0,
        }
      : null;
    if (route) {
      releaseSuspended(route);
      quality.resetForRouteChange();
      noteActivity();
      writeRememberedRouteKey(binding.hostId, networkType, routeKey(route));
    }
    previous?.direct?.close();
    if (!route || previous?.instanceId !== instanceId) for (const finish of retiring) finish();
    if (
      previous?.route.kind === "relay" &&
      route?.kind === "relay" &&
      previous.route !== route &&
      previous.instanceId === instanceId
    ) {
      regionHoldUntil = Date.now() + 30_000;
      retireRegion(previous);
    } else {
      previous?.controller.abort();
      if (previous?.route.kind === "relay" && previous.route !== route && suspendedRelay?.route !== previous.route) {
        closeRelayRouteTransport(previous.route);
      }
    }
    suspendAlternates();
    if (active) syncDirect(active);
    schedulePreferredCheck();
    // A slow initial response deserves a warm check before the normal
    // metered Relay interval, including on transports without mux timings.
    scheduleLatencyRefresh(
      route?.kind === "relay" && sample?.rttMs != null && sample.rttMs < LATENCY_DEGRADED_THRESHOLD_MS
        ? RELAY_LATENCY_REFRESH_MS
        : LATENCY_QUICK_REFRESH_MS,
    );
    publish(Boolean(previous && route && previous.instanceId === instanceId));
    // A failed route can pass through null before a new proof succeeds. SSE
    // already retries in that case, but independent sockets can still be open.
    if (route && priorPath && priorPath.instanceId === instanceId && routeKey(priorPath.route) !== routeKey(route)) {
      for (const restart of viewers) restart();
    }
  };

  const reset = () => {
    switching?.abort();
    probes.abort();
    probes = new AbortController();
    selecting = null;
    checking = null;
    invalid = null;
    change(null);
    cooldowns.clear();
  };

  const routeFailed = (current: NonNullable<typeof active>) => {
    if (active !== current) return;
    failedRoute = { route: current.route, instanceId: current.instanceId };
    markRouteCooldown(current.route);
    change(null);
  };

  const activeRttMs = (): number | null => {
    const direct = active?.direct?.active;
    if (direct) return online() && Date.now() - direct.checkedAt < LATENCY_SAMPLE_MAX_AGE_MS ? direct.rttMs : null;
    const sample = active?.latency;
    if (!active || !sample || !online()) return null;
    return Date.now() - sample.at < latencySampleMaxAge(active.route) ? sample.ms : null;
  };

  const observedRttMs = (): number | null => {
    if (!active || !online()) return null;
    const sample = active.observedRtt;
    if (sample && Date.now() - sample.at < latencySampleMaxAge(active.route)) return Math.round(sample.ms);
    return activeRttMs();
  };

  const activeRouteKind = (): RouteKind | null => active?.route.kind ?? null;
  const activeDirectOrigin = (): string | null =>
    active && active.route.kind !== "relay" ? active.route.origin : null;

  function invalidateForProofError(error: unknown) {
    if (error instanceof HostRequestError && (error.status === 401 || error.code.startsWith("host_identity_"))) {
      invalid = error;
      change(null);
    }
  }

  function checkActiveRoute(current: ActiveRoute, allowConfirmation = true, requireAuth = false): Promise<HostProof> {
    if (current.probe && (!requireAuth || current.probeWithAuth)) {
      return current.probe;
    }
    // Periodic background RTT probes on an already-authenticated direct route omit custom device
    // headers so cross-origin Safari/iPadOS PWAs send a CORS-simple 1-RTT GET with zero OPTIONS preflight
    // while still verifying the Ed25519 HostProof. Full device auth revalidates every 5 minutes or on recheck().
    const skipAuth =
      !requireAuth &&
      current.route.kind !== "relay" &&
      current.consecutiveNonStreamFailures === 0 &&
      Date.now() - current.lastAuthCheckedAt < LATENCY_AUTH_REVALIDATE_MS;
    const withAuth = !skipAuth;
    let run: Promise<HostProof> | null = null;
    const signal = AbortSignal.any([current.controller.signal, networkScope.signal]);
    run = (async () => {
      let confirmDelayMs: number | null = null;
      try {
        const proof = await check(current.route, signal, current, { skipAuth });
        signal.throwIfAborted();
        if (active === current && withAuth) learnRoute(proof);
        const recent = current.latency;
        const latest = recent?.warmSamples.at(-1);
        if (allowConfirmation && recent && latest !== undefined && isLargeLatencyChange(latest, recent.ms)) {
          // Space upward spike confirmation further apart (3.5s) so a single transient 1-2s Host CPU/build
          // burst cannot lock two samples inside the same stall; confirm downward recoveries promptly (1.5s).
          confirmDelayMs = latest > recent.ms ? LATENCY_SPIKE_CONFIRM_MS : LATENCY_QUICK_REFRESH_MS;
        }
        return proof;
      } finally {
        if (current.probe === run) {
          current.probe = null;
          current.probeWithAuth = false;
        }
        if (active === current && !signal.aborted) {
          const nextDelay = confirmDelayMs ?? latencyRefreshInterval(current.route, current.latency?.ms);
          scheduleLatencyRefresh(nextDelay, confirmDelayMs === null);
        }
      }
    })();
    current.probe = run;
    current.probeWithAuth = withAuth;
    return run;
  }

  // Private HTTP addresses are reused across Wi-Fi networks. Challenge
  // without a device token or an inline read before trusting this address.
  async function challengeLan(route: HostRoute, signal: AbortSignal, interactive = false): Promise<void> {
    const network = networkScope;
    const scope = AbortSignal.any([signal, network.signal]);
    // Even a credential-free probe requires native LAN access. Preserve the
    // device's denial separately from errors returned by an unverified address.
    if (local && route.kind === "lan" && needsLocalNetwork(route.origin)) {
      await waitForLocalAccess(local.access, interactive, scope);
      scope.throwIfAborted();
    }
    try {
      await prove(route, binding, fetchRoute, scope);
      signal.throwIfAborted();
    } catch (error) {
      signal.throwIfAborted();
      // A login portal or another machine at the old IP cannot revoke the
      // pairing. An authenticated rejection below still stops selection.
      if (network !== networkScope || error instanceof HostRequestError)
        throw new HostRequestError(503, "unavailable", "Cannot verify this LAN address");
      throw error;
    }
    if (network !== networkScope) throw new HostRequestError(503, "unavailable", "LAN changed during verification");
  }

  async function confirmLanNetwork(current: ActiveRoute) {
    while (current.lanCheck !== undefined) {
      const network = networkScope;
      current.lanCheck ??= challengeLan(current.route, current.controller.signal);
      const pending = current.lanCheck;
      try {
        await pending;
      } catch (error) {
        if (network !== networkScope) continue;
        if (current.lanCheck === pending) current.lanCheck = null;
        throw error;
      }
      if (current.lanCheck === pending) delete current.lanCheck;
    }
  }

  async function check(
    route: HostRoute,
    signal: AbortSignal,
    current?: ActiveRoute,
    opts?: { skipAuth?: boolean; initial?: (() => InitialRead | undefined) | undefined; interactive?: boolean },
  ): Promise<HostProof> {
    const record = (row: Omit<RouteObservation, "kind" | "checkedAt">) => {
      if (signal.aborted || !binding.routes.some((r) => routeKey(r) === routeKey(route))) return;
      const checkedAt = Date.now();
      const key = routeKey(route);
      const prevObs = routeObservations.get(key);
      const prevLatencyMs = current?.latency?.ms;
      routeObservations.set(key, { kind: route.kind, checkedAt, ...row });
      if (route.kind === "relay" && row.status === "reachable" && row.rttMs != null) {
        writeRememberedRelayRttHint(binding.hostId, networkType, key, row.rttMs);
      }
      if (row.status !== "reachable" && preferredCandidate?.route === route) preferredCandidate = null;
      if (current && row.rttMs != null && online()) {
        const prior = current.latency;
        const recent = prior && checkedAt - prior.at < latencySampleMaxAge(route) ? prior : null;
        const { ms, warmSamples } = computeFilteredLatency(recent, row.rttMs);
        current.latency = { ms, at: checkedAt, warmSamples };
      }
      const nextLatencyMs = current?.latency?.ms;
      const sameHealth =
        prevObs !== undefined &&
        prevObs.status === row.status &&
        prevObs.error === row.error &&
        prevObs.localNetworkDenied === row.localNetworkDenied;
      if (sameHealth && prevLatencyMs === nextLatencyMs && (!current || prevObs.rttMs === row.rttMs)) return;
      rebuildObservationsSnapshot();
      // For the active route, avoid waking React subscribers on sub-deadband micro-jitter when displayed RTT is steady.
      if (current && sameHealth && prevLatencyMs === nextLatencyMs) return;
      publish();
    };
    const skipAuth = Boolean(opts?.skipAuth && current && route.kind !== "relay");
    // A dropped read can inflate the application timeout. Keep the small
    // credential-free LAN liveness check within the local discovery budget.
    const timeoutMs = skipAuth && isPrivateLanRoute(route) ? routeTimeoutMs(route) : adaptiveRouteTimeoutMs(route);
    try {
      // A fresh challenge and its authenticated proof share one access decision.
      const challengeRequired =
        (plainLan(route) && (!current || current.lanCheck !== undefined)) ||
        (!current && route.kind === "lan" && !!binding.syncedLanOrigins?.includes(route.origin));
      if (challengeRequired) {
        if (current) await confirmLanNetwork(current);
        else await challengeLan(route, signal, opts?.interactive);
        signal.throwIfAborted();
      }
      // Serve ports can be reassigned to a different Host. Challenge a newly learned origin
      // without device headers before sending this device's credential for the first time.
      if (route.kind === "tailscale" && route.origin === syncedOrigin && !verifiedOrigins.has(route)) {
        try {
          const result = await prove(route, binding, scopedFetch, signal, { timeoutMs });
          signal.throwIfAborted();
          if (active) assertMatchingInstance(active, result.proof);
        } catch (error) {
          signal.throwIfAborted();
          // An unverified address cannot revoke a session on another route.
          if (routeUnavailable(error)) throw error;
          throw new HostRequestError(503, "unavailable", "Cannot verify this Tailscale address");
        }
        if (route.origin !== syncedOrigin) throw new HostRequestError(503, "unavailable", "Tailscale address changed");
        verifiedOrigins.add(route);
      }
      const retained = suspendedRelay?.route === route ? suspendedRelay : null;
      const adapter = retained && relayFetchInstances.get(route);
      const warm =
        retained && retained.until > Date.now() && adapter && loadedRelay?.getRelayFetchTelemetry(adapter)?.connected;
      let budget = warm ? retained.timeoutMs : timeoutMs;
      let initial = opts?.initial?.();
      if (route.kind === "relay" && opts?.initial && !initial && !warm) {
        // A competing LAN or Tailscale probe may fail during the WebSocket
        // and Noise handshake. Recheck just before sending the first frame,
        // without adding another deadline or a speculative read.
        const started = performance.now();
        const opening = deadline(signal, budget);
        const transport = await getRelayTransport(route, binding.hostId);
        await loadedRelay?.prepareRelayFetch(transport, opening);
        opening.throwIfAborted();
        budget = Math.max(1, Math.ceil(budget - (performance.now() - started)));
        initial = opts.initial();
      }
      const run = (limit: number, read?: InitialRead) =>
        prove(route, binding, challengeRequired ? fetchRoute : scopedFetch, signal, {
          ...(skipAuth ? {} : { headers: deviceHeaders(binding) }),
          timeoutMs: limit,
          interactive: opts?.interactive ?? false,
          initial: read,
        });
      const { proof, rttMs } = await run(budget, initial).catch((error) => {
        signal.throwIfAborted();
        // A cancelled opening read does not cancel another caller's route selection.
        if (initial?.signal?.aborted && error === initial.signal.reason) return run(timeoutMs);
        // A frozen WebView may have lost its socket without a close event.
        // Retry only the idempotent proof/read. Never retry a rejection or a write.
        if (!warm || !routeUnavailable(error)) throw error;
        releaseSuspended();
        if (initial) initial.controller = new AbortController();
        return run(timeoutMs, initial);
      });
      if (!skipAuth) {
        if (proof.sessionOk !== true) {
          const sessionRes = await fetchRoute(route, binding.hostId)(originOf(route) + HostAccessRoutes.session, {
            headers: deviceHeaders(binding),
            credentials: "omit",
            redirect: "error",
            cache: "no-store",
            signal: deadline(signal, timeoutMs),
          });
          if (proof.sessionOk === false && sessionRes.status === 404) {
            void sessionRes.body?.cancel().catch(() => {});
            throw new HostRequestError(
              401,
              "device_unauthorized",
              "Device authorization is invalid, expired, or revoked",
            );
          }
          await requireOk(sessionRes);
          if (proof.sessionOk === false) {
            throw new HostRequestError(
              401,
              "device_unauthorized",
              "Device authorization is invalid, expired, or revoked",
            );
          }
        }
        if (current) current.lastAuthCheckedAt = Date.now();
      }
      signal.throwIfAborted();
      const instanceChanged = current && current.instanceId !== proof.instanceId;
      if (current?.direct?.active) assertMatchingInstance(current, proof);
      if (route.kind === "relay") {
        if (proof.sessionOk === true && proof.natTraversal === true) traversalSupported.add(route);
        else traversalSupported.delete(route);
      }
      if (proof.directCapabilities) {
        directCapsByRoute.set(route, proof.directCapabilities);
        if (current) current.directCapabilities = proof.directCapabilities;
      }
      if (!proof.relayCapabilities && route.kind === "relay") {
        relayCapsByRoute.delete(route);
        if (current) current.relayCapabilities = undefined;
      }
      if (proof.relayCapabilities) {
        relayCapsByRoute.set(route, proof.relayCapabilities);
        if (current) {
          if (proof.relayCapabilities.unmeteredReprDigest) current.relayMetered = false;
          else if (current.relayCapabilities?.unmeteredReprDigest) current.relayMetered = true;
          current.relayCapabilities = proof.relayCapabilities;
        }
        if (route.kind === "relay" && proof.relayCapabilities.noiseIkKey && proof.relayCapabilities.noiseIkSig) {
          writeCachedNoiseIk(
            binding.hostId,
            route.hostPublicKey,
            proof.relayCapabilities.noiseIkKey,
            proof.relayCapabilities.noiseIkSig,
          );
          const adapter = relayFetchInstances.get(route);
          if (adapter && loadedRelay) {
            void loadedRelay
              .setRelayNoiseIkKey(adapter, proof.relayCapabilities.noiseIkKey, proof.relayCapabilities.noiseIkSig)
              .catch(() => {});
          }
        }
      }
      if (instanceChanged) {
        current.instanceId = proof.instanceId;
        current.latency = null;
        current.observedRtt = null;
        preferredCandidate = null;
      }
      if (preferredCandidate?.route === route && preferredCandidate.instanceId !== proof.instanceId) {
        preferredCandidate = null;
      }
      clearRouteCooldown(route);
      record({ status: "reachable", rttMs });
      if (current) syncDirect(current, instanceChanged);
      return proof;
    } catch (error) {
      signal.throwIfAborted();
      const unavailable = routeUnavailable(error);
      record({
        status: unavailable ? "unavailable" : "rejected",
        ...(isLocalNetworkDenial(error) && { localNetworkDenied: true }),
        error: error instanceof Error ? error.message : String(error),
        rttMs: null,
      });
      if (unavailable && !current) markRouteCooldown(route, error);
      if (error instanceof Error && error.name === "RelayIdentityError") {
        throw new HostRequestError(409, "host_identity_changed", error.message);
      }
      throw error;
    }
  }

  async function revalidateActiveRoute(current: ActiveRoute): Promise<boolean> {
    const { signal } = current.controller;
    try {
      await checkActiveRoute(current, true, true);
      signal.throwIfAborted();
      noteActivity();
      return true;
    } catch (error) {
      signal.throwIfAborted();
      if (!routeUnavailable(error)) throw error;
      // A Relay outage must not tear down an independently verified direct session.
      return !!current.direct?.active;
    }
  }

  function assertMatchingInstance(current: ActiveRoute, alternate: HostProof) {
    if (current.instanceId !== alternate.instanceId) {
      throw new HostRequestError(
        409,
        "host_identity_conflict",
        "Two running instances detected with the same Host identity",
      );
    }
  }

  function compareRoutes(current: ActiveRoute, routes: HostRoute[], skipCurrent: boolean) {
    const attempt = promotePreferredRoute(current, routes, skipCurrent, () => true, networkType === "cellular")
      .catch((error) => {
        if (active === current) invalidateForProofError(error);
      })
      .finally(() => {
        if (checking === attempt) {
          checking = null;
          suspendAlternates();
        }
      });
    checking = attempt;
    return attempt;
  }

  function scheduleRouteConfirmation(candidate: NonNullable<typeof preferredCandidate>) {
    const current = active;
    if (!current || mode !== "auto" || !envMonitorCleanup || backgroundIdle) return;
    if (current.route.kind !== "relay" && !isPrivateLanRoute(candidate.route) && candidate.route.kind !== "tailscale")
      return;
    clearTimeout(confirmationTimer);
    confirmationTimer = setTimeout(() => {
      confirmationTimer = undefined;
      if (
        preferredCandidate !== candidate ||
        switching ||
        active !== current ||
        backgroundIdle ||
        !online() ||
        networkType === "none" ||
        globalThis.document?.visibilityState === "hidden" ||
        !binding.routes.includes(candidate.route) ||
        Date.now() - candidate.firstSeenAt >= ROUTE_PROBE_FRESH_MS
      )
        return;
      if (checking) {
        scheduleRouteConfirmation(candidate);
        return;
      }
      if (current.pendingWrites) {
        current.confirmAfterWrite = true;
        return;
      }
      // Direct candidates may reuse a fresh proof. A regional comparison
      // requires a new signed sample on both paths.
      if (candidate.route.kind === "relay" && !eligibleForRegion(current)) return;
      void compareRoutes(
        current,
        [candidate.route],
        candidate.route.kind !== "relay" && !isPrivateLanRoute(current.route),
      );
    }, candidate.confirmMs);
  }

  function preferredRouteConfirmed(route: HostRoute, instanceId: string): boolean {
    const now = Date.now();
    if (route.kind === "relay" && active?.route.kind === "relay" && !regionWins(active, route)) {
      if (preferredCandidate?.route === route) preferredCandidate = null;
      return false;
    }
    const direct = active?.direct?.active;
    const candidate = routeObservations.get(routeKey(route));
    if (active && networkType !== "cellular") {
      const base = freshRouteRtt(active.route);
      const next = freshRouteRtt(route);
      // Do not oscillate back to a slow Wi-Fi address on rank alone.
      const leavingLan = isPrivateLanRoute(active.route) && route.kind === "tailscale";
      const returning = active.route.kind === "tailscale" && isPrivateLanRoute(route);
      if (
        (leavingLan && (base < LATENCY_DEGRADED_THRESHOLD_MS || !materialImprovement(base, next))) ||
        (returning && next >= LATENCY_DEGRADED_THRESHOLD_MS && materialImprovement(next, base))
      ) {
        preferredCandidate = null;
        return false;
      }
    }
    // A configured WAN origin or a relayed Tailscale path can be slower
    // than the already active peer-to-peer channel.
    if (
      direct &&
      now - direct.checkedAt < ROUTE_PROBE_FRESH_MS &&
      candidate?.rttMs != null &&
      candidate.rttMs > direct.rttMs * 1.15 + 10
    ) {
      preferredCandidate = null;
      return false;
    }
    const previous = preferredCandidate;
    if (
      previous?.route !== route ||
      previous.instanceId !== instanceId ||
      now - previous.firstSeenAt >= ROUTE_PROBE_FRESH_MS
    ) {
      // Confirm a fast private address promptly on known Wi-Fi. Keep the
      // full settling interval for WAN, unknown interfaces and slow links.
      const fastLan =
        networkType === "wifi" && isPrivateLanRoute(route) && candidate?.rttMs != null && candidate.rttMs <= 80;
      preferredCandidate = {
        route,
        instanceId,
        firstSeenAt: now,
        confirmMs: fastLan ? WIFI_LAN_CONFIRM_MS : PREFERRED_ROUTE_CONFIRM_MIN_MS,
      };
      scheduleRouteConfirmation(preferredCandidate);
      return false;
    }
    return now - previous.firstSeenAt >= previous.confirmMs;
  }

  // The third window uses the authenticated Host mux, never the edge ping.
  // Legacy sessions can supply another signed proof instead.
  async function confirmRegion(current: ActiveRoute, route: HostRoute) {
    const pending = preferredCandidate;
    const generation = networkGeneration;
    if (!pending || pending.route !== route || !regionWins(current, route)) return false;
    const measure = async (path: HostRoute) => {
      const session = relaySession(path);
      if (session?.ping && relayCapsByRoute.get(path)?.muxPing) {
        return session.ping(3500).catch(() => Infinity);
      }
      const proof =
        path === current.route
          ? await checkActiveRoute(current, false, true)
          : await check(path, current.controller.signal);
      assertMatchingInstance(current, proof);
      return freshRouteRtt(path);
    };
    try {
      const [base, candidate] = await Promise.all([measure(current.route), measure(route)]);
      if (
        active === current &&
        generation === networkGeneration &&
        pending === preferredCandidate &&
        pending.instanceId === current.instanceId &&
        Date.now() - pending.firstSeenAt < ROUTE_PROBE_FRESH_MS &&
        eligibleForRegion(current) &&
        materialImprovement(base, candidate)
      )
        return true;
    } catch (error) {
      if (active === current && generation === networkGeneration && !routeUnavailable(error)) throw error;
    }
    if (preferredCandidate === pending) preferredCandidate = null;
    return false;
  }

  async function promotePreferredRoute(
    current: ActiveRoute,
    alternatives: HostRoute[],
    skipCurrent: boolean,
    recentlyActive: () => boolean,
    onCellular: boolean,
  ) {
    const generation = networkGeneration;
    const cancelAlternatives = new AbortController();
    const signal = AbortSignal.any([current.controller.signal, networkScope.signal, cancelAlternatives.signal]);
    let currentProbe: Promise<boolean> | undefined;
    const verifyCurrent = () => {
      if (!currentProbe) {
        currentProbe = revalidateActiveRoute(current);
        // A rejected proof ends the check, even while preferred addresses are still in flight.
        void currentProbe.catch((error) => cancelAlternatives.abort(error));
      }
      return currentProbe;
    };

    if (!skipCurrent) void verifyCurrent();
    try {
      const { route, result: proof } = await selectRoute(
        alternatives,
        async (candidate, candidateSignal) => {
          const proof = await check(candidate, candidateSignal);
          const observed = routeObservations.get(routeKey(current.route));
          const hasRecentProof =
            observed?.status === "reachable" && Date.now() - observed.checkedAt < ROUTE_PROBE_FRESH_MS;
          if ((!hasRecentProof || current.instanceId !== proof.instanceId) && (await verifyCurrent())) {
            assertMatchingInstance(current, proof);
          }
          return proof;
        },
        signal,
        onCellular,
      );
      signal.throwIfAborted();
      const currentVerified = !currentProbe || (await currentProbe);
      signal.throwIfAborted();
      if (networkGeneration !== generation || !binding.routes.includes(route)) return;
      if (currentVerified) assertMatchingInstance(current, proof);
      if (currentVerified || recentlyActive()) {
        if (current.instanceId !== proof.instanceId || !preferredRouteConfirmed(route, proof.instanceId)) return;
        if (route.kind === "relay" && current.route.kind === "relay" && !(await confirmRegion(current, route))) return;
        if (current.pendingWrites) {
          current.confirmAfterWrite = true;
          return;
        }
      } else {
        markRouteCooldown(current.route);
      }
      change(route, proof.instanceId);
    } catch (error) {
      signal.throwIfAborted();
      if (!routeUnavailable(error)) throw error;
      // Keep the active stream while a preferred path is being verified. Only drop
      // an unavailable route once there is no verified replacement or recent traffic.
      if (currentProbe && !(await currentProbe) && networkGeneration === generation && !recentlyActive()) {
        routeFailed(current);
      }
    }
  }

  function canProbeInForeground() {
    return (
      !stopped &&
      !invalid &&
      !backgroundIdle &&
      networkType !== "none" &&
      online() &&
      globalThis.document?.visibilityState !== "hidden"
    );
  }

  // One timer per route. A successful sibling read or SSE heartbeat
  // postpones the check, but must not strand requests still awaiting headers.
  function watchPendingRead(current: ActiveRoute) {
    current.pendingReads ??= { pending: 0 };
    const reads = current.pendingReads;
    reads.pending++;
    function arm(delay: number) {
      if (reads.timer !== undefined) return;
      const revision = activityRevision;
      reads.timer = setTimeout(() => {
        delete reads.timer;
        if (!reads.pending || current !== active || current.direct?.active || !canProbeInForeground()) return;
        const cooldown = nextReadCheck - Date.now();
        if (revision !== activityRevision || current.pendingWrites || switching || checking || cooldown > 0) {
          arm(Math.max(2_000, cooldown));
          return;
        }
        const probe = checkFallback(current, "read");
        // A failed backup may become available before the read times out.
        // Keep one watch for the whole batch, never one per waiting caller.
        void probe?.then((retry) => {
          if (reads.pending && current === active && (retry || activityRevision !== revision) && canProbeInForeground())
            arm(Math.max(READ_CHECK_MS, nextReadCheck - Date.now()));
        });
      }, delay);
    }
    arm(READ_CHECK_MS);
    return () => {
      if (--reads.pending) return;
      clearTimeout(reads.timer);
      delete current.pendingReads;
    };
  }

  // A network switch can silently strand HTTP or the Relay mux. Start
  // verifying alternatives if the separate health probe also stalls, but
  // let the original requests continue until a replacement is verified.
  function checkFallback(current: ActiveRoute, reason: "read" | "roam") {
    const generation = networkGeneration;
    const revision = activityRevision;
    const stillIdle = () =>
      active === current &&
      !current.direct?.active &&
      networkGeneration === generation &&
      (activityRevision === revision || (reason === "read" && Date.now() - lastActivityAt >= READ_CHECK_MS)) &&
      (reason === "roam" || !!current.pendingReads?.pending) &&
      !current.pendingWrites &&
      !switching &&
      canProbeInForeground();
    if (checking || !stillIdle() || Date.now() < nextReadCheck) return;
    const cellular = mode === "auto" && networkType === "cellular";
    const alternatives = ordered(binding.routes, mode, cellular).filter((r) => routeKey(r) !== routeKey(current.route));
    if (!alternatives.length) return;
    nextReadCheck = Date.now() + READ_CHECK_COOLDOWN_MS;
    const alternate = new AbortController();
    const signal = AbortSignal.any([current.controller.signal, networkScope.signal, alternate.signal]);
    let retry = false;
    const attempt = (async () => {
      const health = current.lanCheck !== undefined ? confirmLanNetwork(current) : checkActiveRoute(current, false);
      // A slow but responsive route can still win while the backup is
      // connecting. Never let a late callback affect a replacement stream.
      const checked = health.then(
        () => alternate.abort(),
        (error) => {
          if (routeUnavailable(error)) return;
          alternate.abort();
          if (active === current && generation === networkGeneration) invalidateForProofError(error);
        },
      );
      const privateLan = isPrivateLanRoute(current.route);
      if (privateLan && !cellular && (networkType !== "wifi" || current.lanCheck !== undefined)) {
        // Permission decisions may precede a private network challenge.
        await checked;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            checked,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, pathWakeBudget(current, privateLan ? 650 : 1_000));
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (signal.aborted || !stillIdle()) return;
      const available = alternatives.filter((route) => !isCooledDown(route));
      const { route, result } = await selectRoute(
        prioritizeRelayRoutesByLatency(available.length ? available : alternatives),
        (candidate, signal) => check(candidate, signal),
        signal,
        cellular,
      );
      if (signal.aborted || !stillIdle() || !binding.routes.includes(route)) return;
      requireAccess();
      assertMatchingInstance(current, result);
      markRouteCooldown(current.route);
      change(route, result.instanceId);
    })()
      .catch((error) => {
        if (signal.aborted || active !== current || generation !== networkGeneration) return;
        retry = routeUnavailable(error);
        if (!retry) invalidateForProofError(error);
      })
      .finally(() => {
        if (checking === attempt) {
          checking = null;
          suspendAlternates();
        }
      });
    checking = attempt;
    return attempt.then(() => retry);
  }

  const ALL_ROUTES_EXHAUSTED_COOLDOWN_MS = 1_500;

  async function ensureActiveRoute(initial?: InitialRead): Promise<NonNullable<typeof active>> {
    if (stopped) throw new Error("Host disconnected");
    requireAccess();
    if (active?.lanCheck !== undefined) {
      const current = active;
      try {
        await confirmLanNetwork(current);
      } catch (error) {
        // A verified handoff aborts the old address challenge. Requests
        // waiting here have not sent a single byte on either network yet.
        if (!active || active === current) {
          if (!routeUnavailable(error) || current.pendingWrites) throw error;
          routeFailed(current);
        } else if (active.instanceId !== current.instanceId) throw error;
      }
      if (stopped) throw new Error("Host disconnected");
      requireAccess();
    }
    const probe = probes.signal;
    if (!active && !selecting) {
      const onCellular = mode === "auto" && networkType === "cellular";
      const candidates = ordered(binding.routes, mode, onCellular);
      const available = candidates.filter((path) => !isCooledDown(path));
      if (available.length === 0 && Date.now() - lastAllRoutesExhaustedAt < ALL_ROUTES_EXHAUSTED_COOLDOWN_MS) {
        throw new HostRequestError(503, "unavailable", "Unable to reach any authorized route for this Host");
      }
      const pool = available.length ? available : candidates;
      const rememberedKey = mode === "auto" ? readRememberedRouteKey(binding.hostId, networkType) : null;
      const hintedRoute =
        rememberedKey && available.length > 0
          ? pool.find((r) => routeKey(r) === rememberedKey && !(onCellular && isPrivateLanRoute(r)))
          : undefined;
      const latencyOrderedPool = prioritizeRelayRoutesByLatency(pool);
      const orderedPool = hintedRoute
        ? [hintedRoute, ...latencyOrderedPool.filter((r) => r !== hintedRoute)]
        : latencyOrderedPool;
      const attempt = selectRoute(
        orderedPool,
        (route, routeSignal, isOnlyCandidate) =>
          check(route, routeSignal, undefined, {
            // Allow piggybacking initial snapshot/SSE on both Relay and Direct routes!
            // For SSE, require `isOnlyCandidate()` so we never open duplicate speculative streams;
            // for idempotent `/api/snapshot`, also allow a remembered Relay (`hintedRoute`) to piggyback
            // immediately instead of stalling 2.5s behind a blackholed LAN route.
            initial: initial
              ? () => {
                  if (initial.owner && initial.owner !== route) return undefined;
                  if (isOnlyCandidate()) return initial;
                  if (initial.url.pathname === Routes.snapshot && route === hintedRoute && route.kind === "relay") {
                    return initial;
                  }
                  return undefined;
                }
              : undefined,
          }),
        probe,
        onCellular,
        hintedRoute ? rememberedKey : null,
        {
          sameRankRelayGraceMs: ROUTE_GRACE_MS,
          score: (route) => routeObservations.get(routeKey(route))?.rttMs ?? null,
        },
      )
        .then(({ route, result: proof }) => {
          probe.throwIfAborted();
          lastAllRoutesExhaustedAt = 0;
          // A remembered Relay may have supplied a combined snapshot before a
          // faster region (or LAN) wins. Never deliver the losing response.
          if (initial?.owner && initial.owner !== route) {
            initial.controller.abort();
            void initial.response?.body?.cancel().catch(() => {});
            delete initial.response;
          }
          change(route, proof.instanceId, initial?.response ? initial.controller : undefined);
          learnRoute(proof);
        })
        .catch((error) => {
          initial?.controller.abort(error);
          if (!probe.aborted) releaseSuspended();
          if (routeUnavailable(error)) lastAllRoutesExhaustedAt = Date.now();
          throw error;
        })
        .finally(() => {
          if (selecting === attempt) selecting = null;
        });
      selecting = attempt;
    }
    if (!active) await selecting;
    const current = active;
    if (!current) throw new Error("Host disconnected");
    return current;
  }

  function requireAccess() {
    if (invalid) {
      releaseSuspended();
      throw invalid;
    }
    if (binding.grant.expiresAt <= Date.now() || binding.grant.revokedAt !== null) {
      releaseSuspended();
      throw new HostRequestError(401, "device_unauthorized", "Device authorization is invalid, expired, or revoked");
    }
  }

  function protectStream(route: ActiveRoute, streaming: boolean) {
    const now = Date.now();
    if (
      streaming ||
      active !== route ||
      route.activeSseCount === 0 ||
      now - lastActivityAt >=
        (route.route.kind === "relay" ? RELAY_SSE_ERROR_PROTECT_WINDOW_MS : LIVE_SSE_ERROR_PROTECT_WINDOW_MS)
    )
      return false;
    // Allow a single burst of concurrent resource failures without tearing down a healthy SSE stream,
    // but stop masking failures once 3+ non-stream failures span >= 3s without any intervening activity.
    if (route.consecutiveNonStreamFailures === 0) {
      route.firstNonStreamFailureAt = now;
    } else if (route.consecutiveNonStreamFailures >= 3 && now - route.firstNonStreamFailureAt >= 3_000) {
      return false;
    }
    route.consecutiveNonStreamFailures++;
    return true;
  }

  const downloads = new WeakMap<Response, (bytes: number, blob?: Blob) => void>();
  const busyDownloads = new WeakMap<typeof fetch, number>();
  function reserveDownload(send: typeof fetch, route: ActiveRoute, channelMs: number) {
    if (
      route.relayMetered ||
      !route.latency ||
      Date.now() - route.latency.at >= RELAY_LATENCY_SAMPLE_MAX_AGE_MS ||
      route.latency.ms > channelMs * 1.25 + 20
    )
      return;
    busyDownloads.set(send, (busyDownloads.get(send) ?? 0) + 1);
    return () => {
      const remaining = (busyDownloads.get(send) ?? 1) - 1;
      if (remaining) busyDownloads.set(send, remaining);
      else busyDownloads.delete(send);
    };
  }
  const binaryReaders = new WeakMap<Response, () => Promise<Blob>>();
  const routed: typeof fetch = async (input, init) => {
    if (stopped) throw new Error("Host disconnected");
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== VIRTUAL_ORIGIN) throw new Error("Invalid Host request URL");

    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const accept = new Headers(init?.headers).get("accept")?.toLowerCase() ?? "";
    const isEventStream = accept.includes("text/event-stream");
    const isStreaming =
      isEventStream || accept === QWEN_PCM_TYPE.toLowerCase() || url.pathname.includes("/stream-http");
    const canFailoverRetry = (method === "GET" || method === "HEAD") && !isStreaming;

    for (let attempt = 0; attempt < 2; attempt++) {
      init?.signal?.throwIfAborted();
      const initial: InitialRead | undefined =
        !active &&
        !selecting &&
        fetchRoute === defaultRouteFetch &&
        method === "GET" &&
        (url.pathname === Routes.snapshot || url.pathname === Routes.events)
          ? { url, headers: new Headers(init?.headers), signal: init?.signal, controller: new AbortController() }
          : undefined;
      let current = await ensureActiveRoute(initial);
      // Only the short persistence step holds new writes. The old route remains
      // fully usable while we verify the requested address.
      const writing = method !== "GET" && method !== "HEAD";
      while (writing && committingMode) {
        await committingMode;
        init?.signal?.throwIfAborted();
        current = await ensureActiveRoute();
      }
      init?.signal?.throwIfAborted();
      const hasOtherRoute = ordered(binding.routes, mode).some((r) => r !== current.route);
      const resource =
        current.route.kind === "relay" &&
        (current.direct || traversalSupported.has(current.route)) &&
        method === "GET" &&
        !isStreaming &&
        !url.searchParams.has("variant") &&
        !new Headers(init?.headers).has("range") &&
        (/^\/api\/workspaces\/[^/]+\/file-preview$/.test(url.pathname) ||
          /^\/api\/attachments\/[^/]+$/.test(url.pathname))
          ? url.pathname + url.search
          : null;
      const live = current.direct?.active;
      // A reliable ordered data channel cannot prioritize a small reply
      // ahead of file bytes already in SCTP. Use a comparable warm socket.
      const bypass =
        live &&
        !resource &&
        !current.relayMetered &&
        !isStreaming &&
        method === "GET" &&
        busyDownloads.has(live.send) &&
        !new Headers(init?.headers).has("range") &&
        relaySession(current.route)?.connected?.();
      // Direct can win on small requests but lose on a repeated file.
      // Use existing measurements only, without opening a standby or
      // diverting conditional requests, control streams or writes.
      const measuredDirectFile =
        attempt === 0 &&
        resource &&
        live &&
        !current.direct?.usingPeerRelay &&
        !current.relayMetered &&
        !live.metered &&
        networkType !== "none" &&
        mode === "auto" &&
        allowNatTraversal &&
        lowBandwidthMode !== "on" &&
        !backgroundIdle &&
        globalThis.document?.visibilityState !== "hidden" &&
        online() &&
        !new Headers(init?.headers).has("if-none-match") &&
        current.downloads?.preferWebSocket(resource, Date.now(), live.send) &&
        relaySession(current.route)?.connected?.();
      const useStandby =
        attempt === 0 &&
        (bypass ||
          measuredDirectFile ||
          (resource &&
            live &&
            !current.relayMetered &&
            current.downloads?.recentlyRescued(live.send, resource) &&
            relaySession(current.route)?.connected?.()) ||
          (resource && current.direct?.usingPeerRelay && live && current.downloads?.preferWebSocket(resource)));
      const link = !useStandby && supportsDirectTransport(url.pathname) ? current.direct?.active : null;
      const wasPeerRelay = !!link && current.direct?.usingPeerRelay;
      const send = link?.send ?? fetchRoute(current.route, binding.hostId);
      const unwatch = link && !isStreaming && !canFailoverRetry ? current.direct?.watchRequest(link) : undefined;
      // A file response can fill SCTP before its headers have crossed the
      // network. Cover that interval too, using recent latency from this path.
      const pendingDownload =
        link && resource && !new Headers(init?.headers).has("if-none-match")
          ? reserveDownload(
              send,
              current,
              current.observedRtt && Date.now() - current.observedRtt.at < ROUTE_PROBE_FRESH_MS
                ? current.observedRtt.ms
                : link.srttMs,
            )
          : undefined;
      const t0 = performance.now();
      const stopReadWatch =
        attempt === 0 && canFailoverRetry && hasOtherRoute && !live && url.pathname !== "/api/health"
          ? watchPendingRead(current)
          : undefined;
      // The SSE heartbeat watchdog starts after headers arrive.
      const opening = isEventStream ? new AbortController() : null;
      const openingTimer = opening
        ? setTimeout(
            () => opening.abort(new DOMException("Timed out waiting for Host event stream response", "TimeoutError")),
            adaptiveRouteTimeoutMs(current.route),
          )
        : undefined;
      if (writing) current.pendingWrites++;
      let viaRelayHedge = false;
      try {
        const control = current.controller.signal;
        const signals = [control];
        if (init?.signal) signals.push(init.signal);
        if (opening) signals.push(opening.signal);
        const signal = signals.length === 1 ? control : AbortSignal.any(signals);
        const targetUrl = originOf(current.route) + url.pathname + url.search;
        const reqInit: RequestInit = {
          ...init,
          signal,
          redirect: "error",
          credentials: "omit",
        };
        let response: Response;
        if (initial?.response) {
          response = initial.response;
        } else if (link && canFailoverRetry && current.route.kind === "relay") {
          const hedgeMs = current.direct?.usingPeerRelay
            ? Math.min(
                2500,
                Math.max(
                  150,
                  Math.round(link.srttMs * 4 + link.jitterMs * 4),
                  Math.round((current.latency?.ms ?? 0) * 1.5),
                ),
              )
            : computeDirectHedgeDelayMs(link.srttMs, link.jitterMs, current.latency?.ms);
          const relayFallbackSend = fetchRoute(current.route, binding.hostId);
          const hedged = await fetchWithDirectHedge(
            link.send,
            relayFallbackSend,
            targetUrl,
            reqInit,
            signal,
            hedgeMs,
            () => {
              quality.noteHedgedFallback();
              current.direct?.noteHedgedFallback(link);
            },
            () => current.direct?.fail(link),
            (launch) => current.direct?.watchRequest(link, current.direct.usingPeerRelay ? undefined : launch),
          );
          response = hedged.response;
          viaRelayHedge = hedged.viaRelayHedge;
        } else {
          response = await send(targetUrl, reqInit);
        }
        signal.throwIfAborted();
        if (response.status === 401) {
          const unauthorized = new HostRequestError(
            401,
            "device_unauthorized",
            "Device authorization is invalid, expired, or revoked",
          );
          invalid = unauthorized;
          change(null);
          void response.body?.cancel().catch(() => {});
          throw unauthorized;
        }
        const hostAnswered = response.headers.get("x-ramulus-instance-id") === current.instanceId;
        const relayMetered = response.headers.get("x-ramulus-relay-metered");
        if (active === current && current.route.kind === "relay" && (relayMetered === "0" || relayMetered === "1")) {
          if (link && !viaRelayHedge) link.metered = relayMetered === "1";
          else current.relayMetered = relayMetered === "1";
        }
        if (response.status >= 502 && response.status <= 504 && !hostAnswered) {
          recordQuality(null);
          if (link && !viaRelayHedge) {
            current.direct?.fail(link);
            if (attempt === 0 && canFailoverRetry && active === current && !init?.signal?.aborted) {
              void response.body?.cancel().catch(() => {});
              continue;
            }
            return response;
          }
          if (useStandby && active === current && current.direct?.active) {
            void response.body?.cancel().catch(() => {});
            current.downloads = undefined;
            continue;
          }
          if (current.direct?.active) return response;
          if (!protectStream(current, isStreaming)) {
            routeFailed(current);
            if (
              attempt === 0 &&
              canFailoverRetry &&
              (hasOtherRoute || current.route.kind === "relay") &&
              !init?.signal?.aborted &&
              !stopped &&
              !invalid
            ) {
              void response.body?.cancel().catch(() => {});
              continue;
            }
          }
          return response;
        }
        if (resource && response.status === 200 && !viaRelayHedge && active === current) {
          current.downloads ??= new PeerDownloadHistory();
          const history = current.downloads;
          const etag = relayMetered === "0" ? (response.headers.get("etag") ?? undefined) : undefined;
          const carrier = !link ? "ws" : wasPeerRelay ? "udp" : link.send;
          downloads.set(response, (bytes, blob) => {
            if (current.downloads !== history || active !== current || (link && current.direct?.active !== link))
              return;
            history.record(resource, carrier, bytes, performance.now() - t0, Date.now(), etag, blob);
          });
          const size = Number(response.headers.get("content-length"));
          if (link && !current.relayMetered && etag && attempt === 0 && size >= 1024 * 1024) {
            const instance = current.instanceId;
            const resumePlan = () => {
              const host =
                current.relayCapabilities?.unmeteredReprDigest &&
                current.latency &&
                Date.now() - current.latency.at < RELAY_LATENCY_SAMPLE_MAX_AGE_MS &&
                response.headers.get("x-ramulus-host-id") === binding.hostId &&
                response.headers.get("x-ramulus-data-epoch") === binding.dataEpoch
                  ? { instanceId: instance, relayMs: current.latency.ms }
                  : undefined;
              return history.resumePlan(resource, response.headers, Date.now(), host);
            };
            const plan = resumePlan();
            const headersMs = Math.max(0, performance.now() - t0 - parseServerTimingAppMs(response));
            binaryReaders.set(response, async () => {
              const send = link.send;
              const releaseDownload = reserveDownload(send, current, headersMs);
              try {
                if (!plan) return await response.blob();
                return await readWithStandby(
                  response,
                  plan,
                  signal,
                  async (offset, scope) => {
                    if (
                      active !== current ||
                      stopped ||
                      invalid ||
                      current.relayMetered ||
                      current.instanceId !== instance ||
                      current.downloads !== history ||
                      !allowNatTraversal ||
                      mode !== "auto" ||
                      fetchRoute.nativeDirect?.policy().aborted ||
                      resumePlan()?.digest !== plan.digest ||
                      lowBandwidthMode === "on" ||
                      !online() ||
                      backgroundIdle ||
                      globalThis.document?.visibilityState === "hidden" ||
                      !relaySession(current.route)?.connected?.()
                    )
                      return;
                    requireAccess();
                    downloads.delete(response);
                    const headers = new Headers(reqInit.headers);
                    headers.delete("if-none-match");
                    if (plan.digest === "host") headers.set("want-repr-digest", RELAY_RESUME_DIGEST_PREFERENCE);
                    headers.set("range", `bytes=${offset}-${plan.bytes - 1}`);
                    const alternate = await fetchRoute(current.route, binding.hostId)(targetUrl, {
                      ...reqInit,
                      headers,
                      signal: scope,
                    });
                    if (
                      scope.aborted ||
                      active !== current ||
                      current.instanceId !== instance ||
                      current.downloads !== history ||
                      stopped ||
                      invalid
                    ) {
                      void alternate.body?.cancel().catch(() => {});
                      return;
                    }
                    if (alternate.status === 401) {
                      invalidateForProofError(
                        new HostRequestError(401, "device_unauthorized", "Device authorization changed"),
                      );
                    }
                    return alternate;
                  },
                  () => history.markRescued(send, resource),
                  isTransientHostReadError,
                );
              } finally {
                releaseDownload?.();
              }
            });
          }
        }
        noteActivity();
        if (
          !isStreaming &&
          (response.ok || response.status === 304) &&
          active === current &&
          !viaRelayHedge &&
          (link ?? null) === (current.direct?.active ?? null)
        ) {
          const muxSample = fetchRoute.relayResponseTime?.(response) ?? loadedRelay?.getRelayResponseTime(response);
          const rawSample = muxSample ?? Math.max(0, Math.min(30_000, performance.now() - t0));
          const appDur = parseServerTimingAppMs(response);
          const sample = appDur > 0 && rawSample > appDur ? Math.max(1, rawSample - appDur) : rawSample;
          recordQuality(sample);
          const now = Date.now();
          const previous = current.observedRtt;
          const recent = previous && now - previous.at < latencySampleMaxAge(current.route) ? previous.ms : null;
          current.observedRtt = { ms: recent === null ? sample : recent * 0.7 + sample * 0.3, at: now };
          if (
            !link &&
            !writing &&
            (current.route.kind === "lan" || (multiRelay && muxSample !== undefined && Number.isFinite(muxSample)))
          ) {
            observePathDelay(current, Math.max(0, rawSample - appDur), now);
          }
          // A snapshot can take longer to prepare than an ordinary request.
          // Reuse the first faster response without adding a metered probe.
          if (
            current.route.kind === "relay" &&
            !link &&
            !current.probe &&
            current.latency?.warmSamples.length === 0 &&
            sample < current.latency.ms &&
            now - current.lastAuthCheckedAt < LATENCY_AUTH_REVALIDATE_MS
          ) {
            useRelayResponse(current, { ms: sample, at: now });
          } else if (
            !link &&
            !current.probe &&
            current.latency &&
            current.latency.ms >= LATENCY_DEGRADED_THRESHOLD_MS &&
            sample < 150 &&
            Date.now() - current.latency.at >= 2_000
          ) {
            scheduleLatencyRefresh(1_000, true);
          }
        }
        return response;
      } catch (error) {
        if (active === current && !init?.signal?.aborted && routeUnavailable(error)) recordQuality(null);
        if (
          link &&
          !viaRelayHedge &&
          !init?.signal?.aborted &&
          active === current &&
          (routeUnavailable(error) || current.direct?.active !== link)
        ) {
          current.direct?.fail(link);
          if (attempt === 0 && canFailoverRetry && !invalid && !stopped) continue;
          throw error;
        }
        if (
          useStandby &&
          active === current &&
          current.direct?.active &&
          !init?.signal?.aborted &&
          routeUnavailable(error)
        ) {
          current.downloads = undefined;
          continue;
        }
        // A verified handoff may have cancelled a read before its headers arrived.
        // Never replay commands or streams, or retry a caller cancellation.
        if (
          attempt === 0 &&
          canFailoverRetry &&
          !init?.signal?.aborted &&
          current.controller.signal.aborted &&
          active &&
          active !== current &&
          active.instanceId === current.instanceId &&
          !invalid &&
          !stopped
        )
          continue;
        if (routeUnavailable(error) && !init?.signal?.aborted && !current.direct?.active) {
          if (protectStream(current, isStreaming)) {
            // A pooled HTTP connection can go stale while SSE is still
            // receiving events. Limit a burst to one extra read in total.
            if (
              attempt === 0 &&
              canFailoverRetry &&
              error instanceof TypeError &&
              isTransientHostReadError(error) &&
              current.route.kind !== "relay" &&
              Date.now() >= (current.nextReadRetryAt ?? 0) &&
              canProbeInForeground()
            ) {
              current.nextReadRetryAt = Date.now() + READ_CHECK_COOLDOWN_MS;
              continue;
            }
          } else {
            routeFailed(current);
            if (
              attempt === 0 &&
              canFailoverRetry &&
              (hasOtherRoute || current.route.kind === "relay") &&
              !stopped &&
              !invalid
            ) {
              continue;
            }
          }
        }
        throw error;
      } finally {
        stopReadWatch?.();
        pendingDownload?.();
        unwatch?.();
        if (writing && --current.pendingWrites === 0) {
          for (const wake of current.writesDrained ?? []) wake();
          if (current.confirmAfterWrite) {
            current.confirmAfterWrite = false;
            if (active === current && preferredCandidate) scheduleRouteConfirmation(preferredCandidate);
          }
        }
        if (openingTimer !== undefined) clearTimeout(openingTimer);
      }
    }
    throw new Error("Host disconnected");
  };

  // Disable HostClient's inner GET retries because `routed` already handles route failover,
  // avoiding 3×2 retry amplification and repeated Happy Eyeballs probe storms on unreachable Hosts.
  const baseClient = createHostClient({
    baseUrl: VIRTUAL_ORIGIN,
    fetch: routed,
    ...(fetchRoute.peerRelay || fetchRoute.nativeDirect || fetchRoute === defaultRouteFetch
      ? {
          onBinaryRead: (response: Response, bytes: number, blob?: Blob) => downloads.get(response)?.(bytes, blob),
          readBinaryBlob: (response: Response) => binaryReaders.get(response)?.() ?? response.blob(),
        }
      : {}),
    device: binding,
    retryDelaysMs: [],
    getRouteKind: activeRouteKind,
    pacingLegacyDownloads: () =>
      !!active && !active.direct?.active && relaySession(active.route)?.pacingLegacyDownloads?.() === true,
    isRelayMetered,
    supportsTerminalDuplex: () => Boolean(active?.relayCapabilities?.terminalDuplex),
    getDirectBaseUrl: activeDirectOrigin,
    ...(local?.access.allowLanWebSocket && {
      getLanSocketOrigin: () =>
        active?.route.kind === "lan" && needsLocalNetwork(active.route.origin) ? active.route.origin : null,
    }),
    getLinkQuality: currentLinkQuality,
    getLowBandwidthMode: () => lowBandwidthMode,
    onRouteChange(restart, lifetime) {
      if (lifetime.aborted) return;
      viewers.add(restart);
      lifetime.addEventListener("abort", () => viewers.delete(restart), { once: true });
    },
  });

  const connection = {
    client: {
      ...baseClient,
      observedRttMs,
      async prepareRoute() {
        await ensureActiveRoute();
      },
      async createPeerRelayDescriptor(
        endpoint?: string,
        transport: PeerRelayTransport = "udp",
      ): Promise<PeerRelayDescriptor> {
        const current = await ensureActiveRoute();
        const resolvedEndpoint = current.relayCapabilities?.peerRelayUdpEndpoint;
        const route = current.route;
        if (
          route.kind !== "relay" ||
          !allowNatTraversal ||
          (endpoint && endpoint !== resolvedEndpoint) ||
          transport !== "udp"
        )
          throw new HostRequestError(403, "peer_relay_unavailable", "Peer Relay endpoint unavailable");
        if (!resolvedEndpoint)
          throw new HostRequestError(503, "peer_relay_unavailable", "UDP Peer Relay is unavailable");
        const response = await routed(`${VIRTUAL_ORIGIN}${HostAccessRoutes.peerRelay}`, {
          method: "POST",
          headers: {
            ...deviceHeaders(binding),
            "content-type": "application/json",
          },
          body: JSON.stringify({ endpoint: resolvedEndpoint, transport }),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          throw new HostRequestError(response.status, "peer_relay_unavailable", "Peer Relay descriptor was rejected");
        }
        const descriptor = PeerRelayDescriptor.parse(await response.json());
        const transportModule = await loadRelayTransport();
        if (
          descriptor.endpoint !== resolvedEndpoint ||
          descriptor.transport !== transport ||
          descriptor.instanceId !== current.instanceId ||
          descriptor.dataEpoch !== binding.dataEpoch ||
          descriptor.targetHostId !== binding.hostId ||
          descriptor.grantId !== binding.grant.id ||
          !(await transportModule.verifyPeerRelayDescriptor(descriptor, route.hostPublicKey)) ||
          current !== active
        ) {
          throw new HostRequestError(409, "peer_relay_unavailable", "Peer Relay binding changed");
        }
        requireAccess();
        return descriptor;
      },
      async snapshot(...args: Parameters<typeof baseClient.snapshot>) {
        const snapshot = await baseClient.snapshot(...args);
        if (snapshot.host.id !== binding.hostId || snapshot.host.dataEpoch !== binding.dataEpoch) {
          throw new HostRequestError(409, "host_identity_changed", "Host data timeline has changed");
        }
        return snapshot;
      },
      async *observe(...options: Parameters<typeof baseClient.observe>) {
        const openedRef: { current: ActiveRoute | null; direct: ReturnType<typeof createDirectPath>["active"] } = {
          current: null,
          direct: null,
        };
        let streamError: unknown = null;
        const [since, signal, onOpen, observeOpts] = options;
        const wrappedObserveOpts = {
          ...observeOpts,
          ...(mode === "auto" && binding.grant.paths.includes("relay")
            ? {
                onPathHint: () => {
                  const current = openedRef.current;
                  if (
                    signal.aborted ||
                    !current ||
                    current !== active ||
                    current.route.kind !== "relay" ||
                    openedRef.direct !== (current.direct?.active ?? null)
                  )
                    return;
                  if (
                    !roamTimer &&
                    mode === "auto" &&
                    allowNatTraversal &&
                    !backgroundIdle &&
                    !stopped &&
                    !invalid &&
                    online() &&
                    networkType !== "none" &&
                    globalThis.document?.visibilityState !== "hidden"
                  )
                    current.direct?.peerNetworkChanged();
                  observeOpts?.onPathHint?.();
                },
              }
            : {}),
          onEventId: (id: string) => {
            if (!signal.aborted && openedRef.current && openedRef.current === active) observeOpts?.onEventId?.(id);
          },
          onHeartbeat: () => {
            if (signal.aborted || !openedRef.current || openedRef.current !== active) return;
            noteActivity();
            observeOpts?.onHeartbeat?.();
          },
        };
        try {
          const events = baseClient.observe(
            since,
            signal,
            (meta) => {
              openedRef.current = active;
              openedRef.direct = active?.direct?.active ?? null;
              if (openedRef.current) openedRef.current.activeSseCount++;
              noteActivity();
              onOpen?.(meta);
            },
            wrappedObserveOpts,
          );
          for await (const event of events) {
            if (openedRef.current !== active || signal.aborted) break;
            noteActivity();
            if (openedRef.direct && event.type !== "host.cursor") active?.direct?.noteEvent(openedRef.direct);
            yield event;
          }
        } catch (error) {
          streamError = error;
          throw invalid ?? error;
        } finally {
          const opened = openedRef.current;
          if (opened) opened.activeSseCount = Math.max(0, opened.activeSseCount - 1);
          // Only penalize/cooldown the route on actual transport failure or watchdog timeout,
          // never on clean SSE EOF (e.g. brief Host restart or keepalive cycle).
          if (
            opened &&
            !openedRef.direct &&
            !opened.direct?.active &&
            !signal.aborted &&
            streamError !== null &&
            (routeUnavailable(streamError) || streamError instanceof SseTimeoutError)
          ) {
            routeFailed(opened);
          }
        }
        if (invalid && !signal.aborted) throw invalid;
      },
    },
    path: activeRouteKind,
    peerRelayState() {
      return active?.direct?.peerState;
    },
    directState() {
      if (active?.nativeRelayAvailable && !fetchRoute.nativeDirect) return undefined;
      if (mode !== "auto" || !allowNatTraversal || active?.route.kind !== "relay") return undefined;
      return active.direct?.state ?? ("unavailable" as const);
    },
    directDiagnostics(): DirectPathDiagnostics | undefined {
      if (active?.nativeRelayAvailable && !fetchRoute.nativeDirect) return undefined;
      if (mode !== "auto" || !allowNatTraversal || active?.route.kind !== "relay") return undefined;
      if (active.direct) return active.direct.diagnostics();
      return {
        state: "unavailable",
        reason:
          !fetchRoute.nativeDirect && typeof globalThis.RTCPeerConnection !== "function"
            ? "webrtc_unavailable"
            : traversalSupported.has(active.route)
              ? "signaling_error"
              : "host_unsupported",
        ...(active.latency ? { relayRttMs: active.latency.ms } : {}),
        attemptCount: 0,
      };
    },
    async retryDirect(): Promise<void> {
      if (active?.direct) {
        await active.direct.retry();
      } else if (active?.route.kind === "relay") {
        syncDirect(active, true);
        await active.direct?.retry();
      }
    },
    async pingHost(timeoutMs = 3_000): Promise<number | null> {
      const current = active;
      if (!current || current.route.kind !== "relay" || fetchRoute !== defaultRouteFetch) return null;
      if (!current.relayCapabilities?.muxPing) return null;
      const adapter = relayFetchInstances.get(current.route);
      if (!adapter || !loadedRelay) return null;
      try {
        return await loadedRelay.pingRelayHost(adapter, timeoutMs);
      } catch {
        return null;
      }
    },
    supportsEventsSnapshot(): boolean {
      return Boolean(active?.relayCapabilities?.eventsSnapshot);
    },
    supportsTerminalDuplex(): boolean {
      return Boolean(active?.relayCapabilities?.terminalDuplex);
    },
    setBackgroundIdle(idle: boolean) {
      if (backgroundIdle === idle) return;
      backgroundIdle = idle;
      if (active) syncDirect(active);
      schedulePreferredCheck();
      scheduleLatencyRefresh(LATENCY_FOREGROUND_SETTLE_MS);
    },
    setNatTraversal(enabled: boolean) {
      allowNatTraversal = enabled;
      if (active) syncDirect(active);
    },
    linkQuality: currentLinkQuality,
    setLowBandwidthMode(nextMode: LowBandwidthMode) {
      if (lowBandwidthMode === nextMode) return;
      lowBandwidthMode = nextMode;
      publish();
    },
    activeRouteKind,
    activeRttMs,
    activeDirectOrigin,
    lastActivityAt: () => lastActivityAt,
    noteActivity,
    resetCooldowns,
    observations: () => observationsSnapshot,
    subscribe(listener: (handoff: boolean) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async setMode(next: "auto" | RouteKind, save?: (validate: () => void) => Promise<void>) {
      while (committingMode) await committingMode;
      switching?.abort();
      if (next === mode) return;
      requireAccess();
      clearNetworkConfirmation();
      const controller = new AbortController();
      switching = controller;
      const generation = networkGeneration;
      const current = active;
      let signal = current ? AbortSignal.any([controller.signal, current.controller.signal]) : controller.signal;
      let target: { route: HostRoute; result: HostProof } | undefined;
      let release: (() => void) | undefined;
      const validate = () => {
        signal.throwIfAborted();
        requireAccess();
        if (generation !== networkGeneration || (target && !binding.routes.includes(target.route)))
          throw new DOMException("Host routes changed", "AbortError");
        if (current && target) assertMatchingInstance(current, target.result);
      };
      try {
        if (current && next !== "auto" && (current.route.kind !== next || current.direct?.active)) {
          target = await selectRoute(
            ordered(binding.routes, next),
            (route, scope) => check(route, scope, undefined, { interactive: true }),
            signal,
          );
          signal = deadline(signal, ROUTE_PROBE_FRESH_MS);
          validate();
        }
        // Do not interrupt a write already sent on the old path. Wait outside
        // the directory's shared persistence queue, bounded by the proof lifetime.
        if (current && target && current.pendingWrites) {
          while (current.pendingWrites) {
            await waitForWriteHeaders(current, signal);
            validate();
          }
        }
        committingMode = new Promise<void>((resolve) => {
          release = resolve;
        });
        if (save) await save(validate);
        mode = next;
        if (
          !current ||
          active !== current ||
          generation !== networkGeneration ||
          signal.aborted ||
          (target && (!binding.routes.includes(target.route) || current.instanceId !== target.result.instanceId))
        ) {
          if (!invalid) reset();
        } else if (target) {
          change(target.route, target.result.instanceId);
        }
        if (active) syncDirect(active);
      } finally {
        if (target?.route.kind === "relay" && active?.route !== target.route) closeRelayRouteTransport(target.route);
        if (switching === controller) switching = null;
        if (release) {
          committingMode = null;
          release();
        }
      }
      schedulePreferredCheck();
      if (next === "auto" && active)
        void this.recheck(false, { resetCooldowns: true, skipCurrentIfActiveWithinMs: 25_000 });
    },
    updateRoutes(nextRoutes: readonly HostRoute[], learnedOrigin?: string, lanOrigins?: string[] | null) {
      if (nextRoutes.length === 0) return;
      lastRoamCheckAt = -Infinity;
      releaseSuspended();
      switching?.abort();
      syncedOrigin = learnedOrigin;
      binding.syncedLanOrigins = lanOrigins;
      binding.routes = [...nextRoutes];
      for (const key of routeObservations.keys()) {
        if (!nextRoutes.some((route) => routeKey(route) === key)) {
          routeObservations.delete(key);
          lastDirectUse.delete(key);
        }
      }
      rebuildObservationsSnapshot();
      if (active) syncDirect(active);
      lastAllRoutesExhaustedAt = 0;
      resetCooldowns();
      schedulePreferredCheck();
      if (!active) {
        clearNetworkConfirmation();
      } else if (mode === "auto" && active.route.kind !== "lan" && !stopped) {
        // An authenticated recheck may itself discover the new address. Its candidate list
        // was already frozen, so wait for it to finish before probing the additions.
        void Promise.resolve(checking ?? selecting)
          .then(() =>
            this.recheck(false, {
              resetCooldowns: true,
              skipCurrentIfActiveWithinMs: 25_000,
            }),
          )
          .catch(() => {});
      }
      publish();
    },
    async recheck(force = false, recheckOpts?: RemoteRecheckOptions) {
      if (checking) return checking;
      // The shell also reports the same interface change after its own
      // debounce. Preserve the first proof and its scheduled confirmation.
      if (!force && recheckOpts?.resetCooldowns && Date.now() - lastRoamCheckAt < NETWORK_RECHECK_COALESCE_MS) return;
      if (force || recheckOpts?.resetCooldowns) resetCooldowns();
      if (!force && recheckOpts?.resetCooldowns) clearNetworkConfirmation();
      const current = active;
      if (!current || stopped || selecting || invalid || switching) return;
      const generation = networkGeneration;
      const activityAtStart = lastActivityAt;
      const lastProbeAt = routeObservations.get(routeKey(current.route))?.checkedAt ?? 0;
      const activityWindow = force ? 0 : (recheckOpts?.skipCurrentIfActiveWithinMs ?? 0);
      const recentlyActive = () =>
        lastActivityAt > activityAtStart || (lastActivityAt > 0 && Date.now() - lastActivityAt < activityWindow);
      const skipCurrent =
        !(recheckOpts?.refreshRoutes && canRefreshLan(current)) &&
        recentlyActive() &&
        Date.now() - lastProbeAt < ROUTE_PROBE_FRESH_MS;
      const onCellular = mode === "auto" && networkType === "cellular";
      const alternatives = force
        ? ordered(binding.routes, "auto", onCellular).filter((path) => path !== current.route)
        : mode === "auto"
          ? ordered(binding.routes, "auto", onCellular).filter(
              (path) => preferredDirect(path, current, onCellular) && !isCooledDown(path),
            )
          : [];
      const challenger = force ? undefined : nextRegion(current);
      if (challenger) alternatives.push(challenger);
      if (challenger || (force && multiRelay)) {
        slowReads = null;
        lastRegionCheck = Date.now();
        nextRegionCheck = lastRegionCheck + latencyRefreshInterval(current.route, current.latency?.ms);
      }
      if (skipCurrent && alternatives.length === 0) return;

      const signal = current.controller.signal;
      const probeScope = AbortSignal.any([probes.signal, networkScope.signal]);
      const checkCurrent = async (refreshSample = false) => {
        if ((await revalidateActiveRoute(current)) || (refreshSample && recentlyActive())) return true;
        if (networkGeneration === generation) routeFailed(current);
        return false;
      };

      const attempt = (async () => {
        try {
          if (!force && alternatives.length > 0) {
            await promotePreferredRoute(current, alternatives, skipCurrent && !challenger, recentlyActive, onCellular);
            return;
          }
          let currentHealthy = await checkCurrent(true);
          if (!force) return;
          if (currentHealthy && active === current) current.direct?.retry();

          let bestCandidate: { route: HostRoute; instanceId: string } | null = null;
          const settled = await Promise.allSettled(
            alternatives.map(async (path) => ({ path, detected: await check(path, probeScope) })),
          );
          probeScope.throwIfAborted();
          for (const outcome of settled) {
            if (outcome.status === "rejected") {
              if (!routeUnavailable(outcome.reason)) throw outcome.reason;
              continue;
            }
            const { path, detected } = outcome.value;
            if (!binding.routes.includes(path)) continue;
            if (currentHealthy && current.instanceId !== detected.instanceId) {
              // A saved proof can predate a restart. Confirm both paths before reporting a conflict.
              currentHealthy = await checkCurrent();
              if (currentHealthy) assertMatchingInstance(current, detected);
            }
            const allowedByMode = mode === "auto" || mode === path.kind;
            const strictlyBetter =
              !currentHealthy ||
              routeRank(path, onCellular) < routeRank(current.route, onCellular) ||
              regionWins(current, path);
            if (
              allowedByMode &&
              strictlyBetter &&
              (!bestCandidate ||
                routeRank(path, onCellular) < routeRank(bestCandidate.route, onCellular) ||
                (path.kind === "relay" &&
                  bestCandidate.route.kind === "relay" &&
                  freshRouteRtt(path) < freshRouteRtt(bestCandidate.route)))
            ) {
              bestCandidate = { route: path, instanceId: detected.instanceId };
            }
          }

          if (
            !bestCandidate &&
            preferredCandidate?.route.kind === "relay" &&
            active === current &&
            networkGeneration === generation
          ) {
            preferredCandidate = null;
          }
          if (
            bestCandidate &&
            !probeScope.aborted &&
            !invalid &&
            networkGeneration === generation &&
            (active === current || (!currentHealthy && active === null)) &&
            (!currentHealthy || preferredRouteConfirmed(bestCandidate.route, bestCandidate.instanceId))
          ) {
            if (
              currentHealthy &&
              bestCandidate.route.kind === "relay" &&
              current.route.kind === "relay" &&
              !(await confirmRegion(current, bestCandidate.route))
            )
              return;
            if (currentHealthy && current.pendingWrites) {
              current.confirmAfterWrite = true;
              return;
            }
            change(bestCandidate.route, bestCandidate.instanceId);
          }
        } catch (error) {
          if (probeScope.aborted || networkGeneration !== generation || (signal.aborted && (!force || active !== null)))
            return;
          invalidateForProofError(error);
        }
      })().finally(() => {
        if (checking === attempt) {
          checking = null;
          suspendAlternates();
        }
      });
      checking = attempt;
      return attempt;
    },
    notifyNetworkChange,
    setNetworkType(next: "wifi" | "cellular" | "none" | "unknown") {
      if (next === networkType) return;
      networkType = next;
      notifyNetworkChange();
    },
    start() {
      if (suspendedRelay && suspendedRelay.until <= Date.now()) releaseSuspended();
      stopped = false;
      attachEnvMonitors();
      if (active) syncDirect(active);
    },
    suspend() {
      if (stopped) return;
      stopped = true;
      failedRoute = null;
      detachEnvMonitors();
      const relay =
        active?.route.kind === "relay" && online() && networkType !== "none" && fetchRoute === defaultRouteFetch
          ? active.route
          : null;
      if (relay && active) {
        suspendedRelay = {
          route: relay,
          until: Date.now() + RELAY_SUSPEND_GRACE_MS,
          timeoutMs: pathWakeBudget(active, 1_200),
        };
      }
      reset();
      const adapter = relay && relayFetchInstances.get(relay);
      if (!adapter || !loadedRelay?.suspendRelayFetch(adapter, RELAY_SUSPEND_GRACE_MS)) releaseSuspended();
    },
    stop() {
      releaseSuspended();
      stopped = true;
      failedRoute = null;
      detachEnvMonitors();
      reset();
      lastDirectUse.clear();
    },
  };
  apiRef = connection;
  return connection;
}
