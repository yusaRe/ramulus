import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from "node:crypto";
import {
  AccessSecret,
  type CloudClaimRequest,
  canMaintainHost,
  cloudClaimProofPayload,
  type DeviceCapability,
  DeviceGrant,
  deviceProofPayload,
  type HostIdentity,
  type HostInvitation,
  HostRoute,
  type InviteCode,
  InvitePreview,
  InviteRequest,
  isTailscaleIpv4Hostname,
  mayTrustDevice,
  normalizeShortInviteCode,
  type RedeemInvite,
  SHORT_INVITE_CODE_ALPHABET,
  type UpdateDeviceGrant,
} from "@ramulus/core";
import type { Db } from "../storage/db.ts";

const INVITE_TTL = 10 * 60_000;
const SHORT_CODE_RATE_WINDOW_MS = 5 * 60_000;
const SHORT_CODE_MAX_FAILS_PER_CLIENT = 6;
const SHORT_CODE_MAX_FAILS_GLOBAL = 12;
export const GRANT_TTL = 30 * 24 * 60 * 60_000;
export const MAX_GRANT_LIFETIME = 365 * 24 * 60 * 60_000;
const MAX_ACTIVE_INVITES = 128;
const MAX_TIMEOUT_MS = 2_147_483_647;
const digest = (secret: string) => createHash("sha256").update(secret).digest("hex");
const equal = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

type InviteRecord = { code_hash: string; expires_at: number; grant_id: string | null; data: string };
type GrantRecord = { token_hash: string; revoked_at: number | null; data: string };

export class DeviceAccess {
  private readonly disconnect = new Map<string, Set<() => void>>();
  /** Bounded tokenHash -> DeviceGrant LRU cache; invalidated synchronously on revoke/update/rotate. */
  private readonly grantCache = new Map<string, DeviceGrant>();
  // Reviews and queued authorizations are private to this Host instance. Re-enabling a device
  // must never revive an earlier review, even if the edit happened between two idle ticks.
  private readonly maintenanceRevisions = new Map<string, string>();

  maintenanceRevision(id: string) {
    return this.maintenanceRevisions.get(id) ?? "";
  }
  /** Ephemeral 10-minute short-code claim map (sha256(XXXX-XXXX) -> signed HostInvitation). */
  private readonly shortCodes = new Map<string, { id: string; invitation: HostInvitation; expiresAt: number }>();
  private readonly claimFailuresByClient = new Map<string, number[]>();
  private claimFailuresGlobal: number[] = [];
  private static readonly MAX_GRANT_CACHE = 128;

  private generateShortCode(): string {
    for (let attempt = 0; attempt < 16; attempt++) {
      const bytes = randomBytes(8);
      let raw = "";
      for (let i = 0; i < 8; i++) {
        raw += SHORT_INVITE_CODE_ALPHABET[(bytes[i] ?? 0) & 31];
      }
      const formatted = `${raw.slice(0, 4)}-${raw.slice(4)}`;
      if (!this.shortCodes.has(digest(formatted))) return formatted;
    }
    const fallback = randomBytes(8);
    let raw = "";
    for (let i = 0; i < 8; i++) raw += SHORT_INVITE_CODE_ALPHABET[(fallback[i] ?? 0) & 31];
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  }

  private pruneShortCodes(now: number): void {
    for (const [hash, entry] of this.shortCodes) {
      if (entry.expiresAt <= now) this.shortCodes.delete(hash);
    }
    const cutoff = now - SHORT_CODE_RATE_WINDOW_MS;
    this.claimFailuresGlobal = this.claimFailuresGlobal.filter((ts) => ts > cutoff);
    for (const [client, timestamps] of this.claimFailuresByClient) {
      const recent = timestamps.filter((ts) => ts > cutoff);
      if (recent.length) this.claimFailuresByClient.set(client, recent);
      else this.claimFailuresByClient.delete(client);
    }
  }

  private deleteShortCodeForInvite(inviteId: string): void {
    for (const [hash, entry] of this.shortCodes) {
      if (entry.id === inviteId) this.shortCodes.delete(hash);
    }
  }

  private evictGrantFromCache(grantId: string): void {
    for (const [hash, grant] of this.grantCache) {
      if (grant.id === grantId) this.grantCache.delete(hash);
    }
  }
  private readonly db: Db;
  private readonly host: HostIdentity;
  private readonly name: string;
  private readonly routes: () => readonly HostRoute[];

  constructor(db: Db, host: HostIdentity, name: string, routes: () => readonly HostRoute[]) {
    this.db = db;
    this.host = host;
    this.name = name;
    this.routes = routes;
  }

  lanOrigins(): string[] {
    return this.routes()
      .filter((route) => route.kind === "lan" && route.origin.length <= 512)
      .slice(0, 8)
      .map((route) => route.origin);
  }

  tailscaleHttpsOrigin(): string | null {
    return (
      this.routes().find(
        (route) => route.kind === "tailscale" && route.origin.startsWith("https://") && route.origin.length <= 512,
      )?.origin ?? null
    );
  }

  issueDetailed(
    input: InviteRequest,
    now = Date.now(),
  ): { ok: true; invitation: HostInvitation } | { ok: false; reason: "no_routes" | "too_many_invitations" } {
    const request = InviteRequest.parse(input);
    const baseRoutes = this.routes().filter((route) => route.kind !== "relay" || request.relay);
    const rawRoutes: HostRoute[] = request.lanOrigin
      ? [{ kind: "lan", origin: request.lanOrigin }, ...baseRoutes.filter((route) => route.kind !== "lan")]
      : [...baseRoutes];
    if (request.extraOrigins?.length) {
      for (const origin of request.extraOrigins) {
        let hostname = "";
        try {
          hostname = new URL(origin).hostname.toLowerCase();
        } catch {
          continue;
        }
        const isTs =
          (hostname.endsWith(".ts.net") || isTailscaleIpv4Hostname(hostname)) &&
          HostRoute.safeParse({ kind: "tailscale", origin }).success;
        const parsed = HostRoute.safeParse({ kind: isTs ? "tailscale" : "lan", origin });
        if (parsed.success) rawRoutes.push(parsed.data);
      }
    }
    const routeOrder: Record<HostRoute["kind"], number> = { lan: 0, tailscale: 1, relay: 2 };
    const seen = new Set<string>();
    const directRoutes: HostRoute[] = [];
    const relayRoutes: HostRoute[] = [];
    for (const route of [...rawRoutes].sort((a, b) => routeOrder[a.kind] - routeOrder[b.kind])) {
      const key = `${route.kind}\0${route.origin}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (route.kind === "relay") {
        relayRoutes.push(route);
      } else {
        directRoutes.push(route);
      }
    }
    const maxDirect = Math.max(0, 8 - relayRoutes.length);
    const routes: HostRoute[] = [...directRoutes.slice(0, maxDirect), ...relayRoutes].slice(0, 8);
    if (!routes.length) return { ok: false, reason: "no_routes" };
    return this.db
      .transaction((): { ok: true; invitation: HostInvitation } | { ok: false; reason: "too_many_invitations" } => {
        this.db.stmt<[number]>("DELETE FROM device_invites WHERE expires_at <= ? AND grant_id IS NULL").run(now);
        this.db
          .stmt<[number]>(
            "DELETE FROM device_invites WHERE grant_id IN (SELECT id FROM device_grants WHERE expires_at <= ?)",
          )
          .run(now);
        const { count } = this.db
          .stmt<[], { count: number }>("SELECT COUNT(*) AS count FROM device_invites WHERE grant_id IS NULL")
          .get() as { count: number };
        if (count >= MAX_ACTIVE_INVITES) return { ok: false, reason: "too_many_invitations" };
        const id = randomUUID();
        const code = randomBytes(32).toString("base64url");
        const expiresAt = now + INVITE_TTL;
        const preview: InvitePreview = {
          id,
          hostId: this.host.hostId,
          name: this.name,
          expiresAt,
          scope: request.scope,
          workspaceIds: request.scope === "selected_workspaces" ? [...new Set(request.workspaceIds)] : [],
          capabilities: [...new Set<DeviceCapability>(["read", ...request.capabilities])],
          ...(request.agentDispatchWorkspaceIds?.length && {
            agentDispatchWorkspaceIds: [...new Set(request.agentDispatchWorkspaceIds)],
          }),
          paths: [...new Set(routes.map((route) => route.kind))],
        };
        this.db
          .stmt<[string, string, number, string]>(
            "INSERT INTO device_invites (id, code_hash, expires_at, data) VALUES (?, ?, ?, ?)",
          )
          .run(id, digest(code), expiresAt, JSON.stringify(preview));
        const { hostId, dataEpoch, publicKey } = this.host;
        this.pruneShortCodes(now);
        const coreInvitation: HostInvitation = { id, code, hostId, dataEpoch, publicKey, routes, expiresAt };
        const shortCode = this.generateShortCode();
        this.shortCodes.set(digest(shortCode), { id, invitation: coreInvitation, expiresAt });
        return { ok: true, invitation: { ...coreInvitation, shortCode } };
      })
      .immediate();
  }

  issue(input: InviteRequest, now = Date.now()): HostInvitation | null {
    const result = this.issueDetailed(input, now);
    return result.ok ? result.invitation : null;
  }

  private parseInvitePreview(raw: string): InvitePreview | null {
    try {
      const parsed = InvitePreview.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private parseDeviceGrant(raw: string, revokedAtOverride?: number | null): DeviceGrant | null {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const input = revokedAtOverride !== undefined ? { ...obj, revokedAt: revokedAtOverride } : obj;
      const parsed = DeviceGrant.safeParse(input);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private invite(input: InviteCode) {
    const row = this.db.stmt<[string], InviteRecord>("SELECT * FROM device_invites WHERE id = ?").get(input.id);
    if (!row || !equal(digest(input.code), row.code_hash)) return null;
    const preview = this.parseInvitePreview(row.data);
    return preview ? { row, preview } : null;
  }

  claimByShortCode(
    rawCode: string,
    clientKey: string,
    relay: boolean,
    now = Date.now(),
  ): { ok: true; invitation: HostInvitation } | { ok: false; reason: "invalid" | "rate_limited" } {
    this.pruneShortCodes(now);
    const clientFails = this.claimFailuresByClient.get(clientKey) ?? [];
    if (
      clientFails.length >= SHORT_CODE_MAX_FAILS_PER_CLIENT ||
      this.claimFailuresGlobal.length >= SHORT_CODE_MAX_FAILS_GLOBAL
    ) {
      return { ok: false, reason: "rate_limited" };
    }
    const recordFailure = () => {
      this.claimFailuresGlobal.push(now);
      const next = [...clientFails, now];
      this.claimFailuresByClient.set(clientKey, next);
      if (this.claimFailuresByClient.size > 256) {
        const oldestKey = this.claimFailuresByClient.keys().next().value;
        if (oldestKey !== undefined) this.claimFailuresByClient.delete(oldestKey);
      }
    };
    const normalized = normalizeShortInviteCode(rawCode);
    if (!normalized) {
      recordFailure();
      return { ok: false, reason: "invalid" };
    }
    const hash = digest(normalized);
    const entry = this.shortCodes.get(hash);
    if (!entry || entry.expiresAt <= now) {
      if (entry) this.shortCodes.delete(hash);
      recordFailure();
      return { ok: false, reason: "invalid" };
    }
    const preview = this.inspect({ id: entry.id, code: entry.invitation.code }, relay, now);
    if (!preview) {
      this.shortCodes.delete(hash);
      recordFailure();
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, invitation: entry.invitation };
  }

  inspect(input: InviteCode, relay: boolean, now = Date.now()): InvitePreview | null {
    const invite = this.invite(input);
    if (
      !invite ||
      invite.row.expires_at <= now ||
      invite.row.grant_id ||
      (relay && !invite.preview.paths.includes("relay"))
    )
      return null;
    return invite.preview;
  }

  redeem(input: RedeemInvite, relay: boolean, now = Date.now()): DeviceGrant | null {
    try {
      const key = createPublicKey({
        key: Buffer.from(input.devicePublicKey, "base64url"),
        format: "der",
        type: "spki",
      });
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, deviceProofPayload(this.host.hostId, input), key, Buffer.from(input.proof, "base64url"))
      )
        return null;
    } catch {
      return null;
    }
    return this.db
      .transaction(() => {
        const invite = this.invite(input);
        if (!invite || (relay && !invite.preview.paths.includes("relay"))) return null;
        const tokenHash = digest(input.deviceToken);
        if (invite.row.grant_id) {
          const row = this.db
            .stmt<[string, number], GrantRecord>(
              "SELECT token_hash, data, revoked_at FROM device_grants WHERE id = ? AND expires_at > ?",
            )
            .get(invite.row.grant_id, now);
          if (!row || row.revoked_at !== null || !equal(tokenHash, row.token_hash)) return null;
          const grant = this.parseDeviceGrant(row.data);
          return grant && grant.devicePublicKey === input.devicePublicKey && grant.name === input.name ? grant : null;
        }
        if (
          invite.row.expires_at <= now ||
          this.db.stmt<[string]>("SELECT 1 FROM device_grants WHERE token_hash = ?").get(tokenHash)
        ) {
          return null;
        }
        const grant: DeviceGrant = {
          id: randomUUID(),
          name: input.name,
          devicePublicKey: input.devicePublicKey,
          scope: invite.preview.scope,
          workspaceIds: invite.preview.scope === "selected_workspaces" ? invite.preview.workspaceIds : [],
          capabilities: invite.preview.capabilities,
          ...(invite.preview.agentDispatchWorkspaceIds && {
            agentDispatchWorkspaceIds: invite.preview.agentDispatchWorkspaceIds,
          }),
          paths: invite.preview.paths,
          expiresAt: now + GRANT_TTL,
          revokedAt: null,
        };
        this.db
          .stmt<[string, string, number, string]>(
            "INSERT INTO device_grants (id, token_hash, expires_at, data) VALUES (?, ?, ?, ?)",
          )
          .run(grant.id, tokenHash, grant.expiresAt, JSON.stringify({ ...grant, createdAt: now }));
        this.db.stmt<[string, string]>("UPDATE device_invites SET grant_id = ? WHERE id = ?").run(grant.id, input.id);
        this.deleteShortCodeForInvite(input.id);
        return grant;
      })
      .immediate();
  }

  /**
   * Issues a full-scope device grant to a client that has cryptographically proven ownership
   * of the same Ramulus Cloud Account bound to this Host (`POST /api/host/cloud-claim`).
   */
  issueForVerifiedCloudOwner(
    input: Pick<CloudClaimRequest, "name" | "devicePublicKey" | "deviceToken" | "proof">,
    relay: boolean,
    now = Date.now(),
  ): DeviceGrant | null {
    try {
      const key = createPublicKey({
        key: Buffer.from(input.devicePublicKey, "base64url"),
        format: "der",
        type: "spki",
      });
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(null, cloudClaimProofPayload(this.host.hostId, input), key, Buffer.from(input.proof, "base64url"))
      ) {
        return null;
      }
    } catch {
      return null;
    }
    const paths: DeviceGrant["paths"] = ["lan", "tailscale", "relay"];
    if (relay && !paths.includes("relay")) return null;
    return this.db
      .transaction(() => {
        const tokenHash = digest(input.deviceToken);
        const existing = this.db
          .stmt<[string, number], GrantRecord>(
            "SELECT token_hash, data, revoked_at FROM device_grants WHERE token_hash = ? AND expires_at > ?",
          )
          .get(tokenHash, now);
        if (existing) {
          if (existing.revoked_at !== null) return null;
          const grant = this.parseDeviceGrant(existing.data);
          return grant && grant.devicePublicKey === input.devicePublicKey && grant.name === input.name ? grant : null;
        }
        const grant: DeviceGrant = {
          id: randomUUID(),
          name: input.name,
          devicePublicKey: input.devicePublicKey,
          scope: "full",
          workspaceIds: [],
          capabilities: ["read", "operate", "computer", "dispatch", "admin"],
          paths,
          expiresAt: now + GRANT_TTL,
          revokedAt: null,
          origin: "cloud",
        };
        this.db
          .stmt<[string, string, number, string]>(
            "INSERT INTO device_grants (id, token_hash, expires_at, data) VALUES (?, ?, ?, ?)",
          )
          .run(grant.id, tokenHash, grant.expiresAt, JSON.stringify({ ...grant, createdAt: now }));
        return grant;
      })
      .immediate();
  }

  liveGrant(id: string, now = Date.now()): DeviceGrant | null {
    const row = this.db
      .stmt<[string, number], { data: string }>(
        "SELECT data FROM device_grants WHERE id = ? AND revoked_at IS NULL AND expires_at > ?",
      )
      .get(id, now);
    return row ? this.parseDeviceGrant(row.data) : null;
  }

  check(header: string, relay: boolean, now = Date.now()): DeviceGrant | null {
    if (!header.startsWith("Ramulus-Device ")) return null;
    const secret = AccessSecret.safeParse(header.slice("Ramulus-Device ".length));
    if (!secret.success) return null;
    const tokenHash = digest(secret.data);
    const cached = this.grantCache.get(tokenHash);
    if (cached) {
      if (cached.expiresAt > now && cached.revokedAt === null) {
        this.grantCache.delete(tokenHash);
        this.grantCache.set(tokenHash, cached);
        return !relay || cached.paths.includes("relay") ? cached : null;
      }
      this.grantCache.delete(tokenHash);
    }
    const row = this.db
      .stmt<[string, number], { data: string }>(
        "SELECT data FROM device_grants WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
      )
      .get(tokenHash, now);
    if (!row) return null;
    const grant = this.parseDeviceGrant(row.data);
    if (!grant) return null;
    if (grant.expiresAt > now && grant.revokedAt === null) {
      if (this.grantCache.size >= DeviceAccess.MAX_GRANT_CACHE) {
        const oldest = this.grantCache.keys().next().value;
        if (oldest !== undefined) this.grantCache.delete(oldest);
      }
      this.grantCache.set(tokenHash, grant);
    }
    return !relay || grant.paths.includes("relay") ? grant : null;
  }

  list(): DeviceGrant[] {
    const rows = this.db.stmt<[], GrantRecord>("SELECT data, revoked_at FROM device_grants ORDER BY rowid DESC").all();
    const out: DeviceGrant[] = [];
    for (const row of rows) {
      const grant = this.parseDeviceGrant(row.data, row.revoked_at);
      if (grant) out.push(grant);
    }
    return out;
  }

  revoke(id: string, now = Date.now()): boolean {
    this.evictGrantFromCache(id);
    this.maintenanceRevisions.delete(id);
    const result = this.db
      .stmt<[number, string]>("UPDATE device_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?")
      .run(now, id);
    for (const stop of this.disconnect.get(id) ?? []) {
      try {
        stop();
      } catch {
        // Isolate failing disconnect listener so all remaining streams for this grant still close.
      }
    }
    return result.changes > 0;
  }

  updateGrant(id: string, input: UpdateDeviceGrant, now = Date.now()): DeviceGrant | null {
    let routeOnly = false;
    const updated = this.db
      .transaction(() => {
        const row = this.db
          .stmt<[string, number], { data: string }>(
            "SELECT data FROM device_grants WHERE id = ? AND revoked_at IS NULL AND expires_at > ?",
          )
          .get(id, now);
        if (!row) return null;
        let stored: Record<string, unknown>;
        try {
          stored = JSON.parse(row.data) as Record<string, unknown>;
        } catch {
          return null;
        }
        const prior = DeviceGrant.parse(stored);
        if (input.management && input.management.expectedRevision !== (prior.management?.revision ?? null)) return null;
        const eligible = mayTrustDevice(prior.scope, input.capabilities);
        if (input.management?.domains.length && !eligible) return null;
        const current = prior.management;
        const valid =
          current &&
          current.dataEpoch === this.host.dataEpoch &&
          current.hostId === this.host.hostId &&
          current.expiresAt > now;
        const domains = input.management?.domains ?? (valid ? current.domains : []);
        const management =
          eligible && domains.length
            ? {
                domains,
                binding: valid ? current.binding : randomUUID(),
                revision: randomUUID(),
                hostId: this.host.hostId,
                dataEpoch: this.host.dataEpoch,
                expiresAt: input.management ? prior.expiresAt : Math.min(prior.expiresAt, current?.expiresAt ?? now),
              }
            : null;
        const next = DeviceGrant.parse({
          ...stored,
          management,
          capabilities: [...new Set(["read", ...input.capabilities])],
          hostMaintenance: canMaintainHost({
            scope: stored.scope === "full" ? "full" : "restricted",
            capabilities: input.capabilities,
            hostMaintenance: input.hostMaintenance ?? stored.hostMaintenance === true,
          }),
          agentDispatchWorkspaceIds: [...new Set(input.agentDispatchWorkspaceIds ?? [])],
        });
        if (input.addTailscale) {
          // The existing stream can keep its original scope when only adding a direct address.
          // Any simultaneous permission edit still tears down all sessions under this grant.
          routeOnly =
            !input.management &&
            JSON.stringify(stored.capabilities) === JSON.stringify(next.capabilities) &&
            JSON.stringify(stored.agentDispatchWorkspaceIds ?? []) === JSON.stringify(next.agentDispatchWorkspaceIds) &&
            (stored.hostMaintenance === true) === next.hostMaintenance;
          if (routeOnly) next.management = prior.management ?? null;
          if (!next.paths.includes("tailscale")) next.paths.push("tailscale");
        }
        this.db
          .stmt<[string, string]>("UPDATE device_grants SET data = ? WHERE id = ?")
          .run(JSON.stringify({ ...stored, ...next }), id);
        return next;
      })
      .immediate();
    if (updated) {
      this.evictGrantFromCache(id);
      if (routeOnly) return updated;
      if (canMaintainHost(updated)) this.maintenanceRevisions.set(id, randomUUID());
      else this.maintenanceRevisions.delete(id);
      for (const stop of this.disconnect.get(id) ?? []) {
        try {
          stop();
        } catch {
          // Isolate failing disconnect listener.
        }
      }
    }
    return updated;
  }

  rotateWithGrant(id: string, header: string, token: string, now = Date.now()): DeviceGrant | null {
    const original = AccessSecret.safeParse(header.slice("Ramulus-Device ".length));
    if (!original.success || !header.startsWith("Ramulus-Device ") || original.data === token) return null;
    const nextTokenHash = digest(token);
    const prevTokenHash = digest(original.data);
    const updated = this.db
      .transaction((): DeviceGrant | null => {
        if (this.db.stmt<[string]>("SELECT 1 FROM device_grants WHERE token_hash = ?").get(nextTokenHash)) {
          return null;
        }
        const row = this.db
          .stmt<[string, string, number], { data: string }>(
            "SELECT data FROM device_grants WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
          )
          .get(id, prevTokenHash, now);
        if (!row) return null;
        let raw: Record<string, unknown>;
        let current: DeviceGrant;
        try {
          raw = JSON.parse(row.data) as Record<string, unknown>;
          const parsed = DeviceGrant.safeParse(raw);
          if (!parsed.success) return null;
          current = parsed.data;
        } catch {
          return null;
        }
        const createdAt =
          typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
            ? raw.createdAt
            : current.expiresAt - GRANT_TTL;
        const nextExpiresAt = Math.min(now + GRANT_TTL, createdAt + MAX_GRANT_LIFETIME);
        if (nextExpiresAt <= now) return null;
        const nextGrant: DeviceGrant = {
          ...current,
          expiresAt: nextExpiresAt,
          ...(current.management && { management: { ...current.management, revision: randomUUID() } }),
        };
        const storedData = JSON.stringify({ ...nextGrant, createdAt });
        const result = this.db
          .stmt<[string, number, string, string, string, number]>(
            "UPDATE device_grants SET token_hash = ?, expires_at = ?, data = ? WHERE id = ? AND token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
          )
          .run(nextTokenHash, nextExpiresAt, storedData, id, prevTokenHash, now);
        return result.changes > 0 ? nextGrant : null;
      })
      .immediate();
    if (updated) {
      this.evictGrantFromCache(id);
      for (const stop of this.disconnect.get(id) ?? []) {
        try {
          stop();
        } catch {
          // Isolate failing disconnect listener.
        }
      }
    }
    return updated;
  }

  rotate(id: string, header: string, token: string, now = Date.now()): boolean {
    return this.rotateWithGrant(id, header, token, now) !== null;
  }

  watch(grant: DeviceGrant, stop: () => void): () => void {
    if (!this.liveGrant(grant.id)) {
      stop();
      return () => {};
    }
    const stops = this.disconnect.get(grant.id) ?? new Set();
    this.disconnect.set(grant.id, stops);
    stops.add(stop);
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleExpiry = () => {
      if (closed) return;
      const remaining = grant.expiresAt - Date.now();
      if (remaining <= 0) {
        stop();
        return;
      }
      timer = setTimeout(
        () => {
          timer = null;
          scheduleExpiry();
        },
        Math.min(Math.max(1, remaining), MAX_TIMEOUT_MS),
      );
      timer.unref();
    };
    scheduleExpiry();
    return () => {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      stops.delete(stop);
      if (!stops.size) this.disconnect.delete(grant.id);
    };
  }
}
