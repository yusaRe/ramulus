import { randomInt, randomUUID } from "node:crypto";
import {
  type DeviceGrant,
  type ManagementRecord,
  type ManagementRequest,
  type ManagementResult,
  type ManagementReview,
  mayTrustDevice,
  taskDomain,
} from "@ramulus/core";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { HostInstance } from "../host.ts";
import {
  ManagementError,
  managementCatalog,
  managementInventory,
  type PreparedAction,
  prepareActions,
  requireManagement,
} from "./management-tasks.ts";

interface Key {
  origin: string;
  id: string;
  publicKey: string;
  counter: number;
  binding: string;
}
interface State {
  key?: Key;
  log: ManagementRecord[];
  mutedUntil?: number;
}
interface Ticket {
  id: string;
  revision: string;
  session: string;
  expiresAt: number;
  action: string;
  origin?: string;
  challenge?: string;
  approval?: { code: string; key: Key };
  actions?: PreparedAction[];
  extended?: boolean;
  verified?: boolean;
  used: Set<number>;
  running?: boolean;
}

const services = new WeakMap<HostInstance, DeviceManagementService>();
export function deviceManagement(host: HostInstance) {
  let service = services.get(host);
  if (!service) {
    service = new DeviceManagementService(host);
    services.set(host, service);
  }
  return service;
}

function relyingParty(origin: string) {
  const url = URL.parse(origin);
  requireManagement(
    url &&
      url.origin === origin &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost")),
    "management_origin",
    400,
  );
  return url.hostname;
}

/** One pending ceremony per device across all direct and Relay entry points.
 * Only the approved public key and bounded audit history survive a restart. */
class DeviceManagementService {
  private readonly host: HostInstance;
  private readonly tickets = new Map<string, Ticket>();
  private readonly attempts = new Map<string, number[]>();
  constructor(host: HostInstance) {
    this.host = host;
  }

  private read(id: string): State {
    const raw = this.host.vault.readInternalSecret("device-management", id);
    return raw ? (JSON.parse(raw) as State) : { log: [] };
  }
  private save(id: string, state: State) {
    this.host.vault.setInternalSecret("device-management", id, JSON.stringify(state));
  }
  private log(
    id: string,
    ticket: Pick<Ticket, "revision" | "id" | "action">,
    result: ManagementRecord["result"],
    index = -1,
    target = "",
  ) {
    const state = this.read(id);
    const record = {
      time: Date.now(),
      id: ticket.id,
      index,
      revision: ticket.revision,
      action: ticket.action,
      result,
      target,
    };
    state.log = [record, ...state.log.slice(0, 127)];
    this.save(id, state);
    return record;
  }
  changed(grant: DeviceGrant | null, previous: DeviceGrant | null) {
    const id = grant?.id ?? previous?.id;
    if (!id || (!previous?.management && !grant?.management)) return;
    this.end(id, "revoked");
    if (!grant?.management) {
      const state = this.read(id);
      delete state.key;
      this.save(id, state);
    }
    this.log(
      id,
      {
        id: randomUUID(),
        revision: grant?.management?.revision ?? previous?.management?.revision ?? "",
        action: "trust",
      },
      grant?.management ? "approved" : "revoked",
    );
  }
  credentialRotated(id: string) {
    this.end(id, "revoked");
  }
  private end(id: string, result: ManagementRecord["result"] = "ended") {
    const ticket = this.tickets.get(id);
    if (!ticket) return;
    this.tickets.delete(id);
    this.log(id, ticket, result);
  }
  private active(id: string) {
    const ticket = this.tickets.get(id);
    if (ticket && ticket.expiresAt <= Date.now()) this.end(id, "expired");
    return this.tickets.get(id);
  }
  private live(id: string, revision: string) {
    const grant = this.host.devices.liveGrant(id);
    requireManagement(
      grant &&
        grant.management &&
        grant.management.revision === revision &&
        grant.management.hostId === this.host.hostId &&
        grant.management.dataEpoch === this.host.identity.identity.dataEpoch &&
        grant.management.expiresAt > Date.now() &&
        mayTrustDevice(grant.scope, grant.capabilities),
      "management_forbidden",
      403,
    );
    return grant as DeviceGrant & { management: NonNullable<DeviceGrant["management"]> };
  }
  private limit(id: string) {
    const now = Date.now();
    const recent = (this.attempts.get(id) ?? []).filter((t) => t > now - 60_000);
    requireManagement(recent.length < 12, "management_limited", 429);
    this.attempts.set(id, [...recent, now]);
  }
  review(id: string, input: ManagementReview): ManagementResult {
    const grant = this.host.devices.liveGrant(id);
    const ticket = this.active(id);
    const state = this.read(id);
    if (input.kind === "approve" || input.kind === "deny") {
      requireManagement(ticket?.approval && input.id === ticket.id, "management_expired", 410);
      this.live(id, ticket.revision);
      if (input.kind === "deny") {
        if (input.mute) {
          state.mutedUntil = Date.now() + 3600_000;
          this.save(id, state);
        }
        this.end(id, "denied");
      } else {
        if (ticket.approval.code !== input.code) {
          this.end(id, "denied");
          throw new ManagementError("management_mismatch", 403);
        }
        state.key = ticket.approval.key;
        this.save(id, state);
        this.end(id, "approved");
      }
    }
    if (input.kind === "forget") {
      delete state.key;
      this.save(id, state);
      this.log(id, { id: randomUUID(), action: "register", revision: grant?.management?.revision ?? "" }, "revoked");
    }
    if (input.kind === "end" || input.kind === "forget") this.end(id);
    const current = this.read(id);
    const pending = this.active(id);
    return {
      log: current.log,
      ...(current.key && current.key.binding === grant?.management?.binding && { origin: current.key.origin }),
      ...(current.mutedUntil && { mutedUntil: current.mutedUntil }),
      ...(pending && { expiresAt: pending.expiresAt }),
      ...(pending?.approval && {
        pending: { id: pending.id, origin: pending.approval.key.origin, expiresAt: pending.expiresAt },
      }),
    };
  }

  async execute(id: string, input: ManagementRequest, signal: AbortSignal): Promise<ManagementResult> {
    const { revision, session, request } = input;
    const grant = this.live(id, revision);
    const trust = grant.management;
    const state = this.read(id);
    const key = state.key?.binding === trust.binding ? state.key : undefined;
    const current = this.active(id);
    const check = (ticket?: Ticket) => {
      signal.throwIfAborted();
      this.live(id, revision);
      if (ticket)
        requireManagement(
          this.active(id) === ticket && ticket.session === session && ticket.revision === revision,
          "management_expired",
          410,
        );
    };
    if (request.kind === "status")
      return {
        ...(key && { origin: key.origin }),
        ...(current?.session === session &&
          current.revision === revision && { expiresAt: current.expiresAt, id: current.id }),
        ...(state.mutedUntil && { mutedUntil: state.mutedUntil }),
        log: state.log.filter((e) => e.revision === revision).slice(0, 12),
      };
    if (request.kind === "receipt") {
      const receipt = state.log.find(
        (e) => e.id === request.id && e.index === request.index && e.revision === revision,
      );
      return receipt ? { receipt } : {};
    }
    if (request.kind === "end") {
      if (current?.session === session) this.end(id);
      return {};
    }
    if (request.kind === "disable") {
      const updated = this.host.devices.updateGrant(id, {
        capabilities: grant.capabilities,
        agentDispatchWorkspaceIds: grant.agentDispatchWorkspaceIds ?? [],
        management: { expectedRevision: revision, domains: [] },
      });
      requireManagement(updated);
      this.changed(updated, grant);
      return {};
    }
    if (request.kind === "inventory" || request.kind === "catalog") {
      requireManagement(trust.domains.includes("inventory"), "management_forbidden", 403);
      const result =
        request.kind === "inventory"
          ? await managementInventory(this.host, grant)
          : await managementCatalog(this.host, request.query, signal);
      check();
      return result;
    }
    if (request.kind === "register" || request.kind === "preview") {
      this.limit(id);
      requireManagement(!current?.running && !current?.approval, "management_busy");
      if (current) this.end(id);
      const ticket: Ticket = {
        id: randomUUID(),
        session,
        revision,
        action: request.kind === "register" ? "register" : request.task.kind,
        expiresAt: Math.min(Date.now() + 120_000, trust.expiresAt, grant.expiresAt),
        used: new Set(),
      };
      // Reserve before the first asynchronous step so that end, forget, expiry
      // and grant changes also invalidate work which has not returned a preview yet.
      ticket.running = true;
      this.tickets.set(id, ticket);
      try {
        if (request.kind === "register") {
          requireManagement(
            !key && (state.mutedUntil ?? 0) <= Date.now() && trust.domains.some((d) => d !== "inventory"),
            "management_forbidden",
            403,
          );
          const rpID = relyingParty(request.origin);
          const { generateRegistrationOptions } = await import("@simplewebauthn/server");
          const options = await generateRegistrationOptions({
            rpID,
            rpName: "Ramulus",
            userName: grant.name,
            authenticatorSelection: { userVerification: "required" },
            timeout: 90_000,
          });
          check(ticket);
          ticket.origin = request.origin;
          ticket.challenge = options.challenge;
          this.log(id, ticket, "requested");
          return { id: ticket.id, expiresAt: ticket.expiresAt, options: { ...options } };
        }
        requireManagement(trust.domains.includes(taskDomain(request.task)), "management_forbidden", 403);
        if (request.task.kind !== "defaults" && request.task.kind !== "group")
          requireManagement(key, "management_enroll", 403);
        ticket.extended =
          request.extended === true && request.task.kind === "instructions" && request.task.files.length > 1;
        ticket.actions = await prepareActions(this.host, grant, request.task, signal);
        requireManagement(ticket.actions.length === 1 || ticket.extended, "management_forbidden", 403);
        const result: ManagementResult = {
          id: ticket.id,
          expiresAt: ticket.expiresAt,
          preview: ticket.actions.map((a) => a.display),
        };
        if (ticket.actions.some((a) => a.sensitive)) {
          requireManagement(key, "management_enroll", 403);
          const { generateAuthenticationOptions } = await import("@simplewebauthn/server");
          const options = await generateAuthenticationOptions({
            rpID: relyingParty(key.origin),
            allowCredentials: [{ id: key.id }],
            userVerification: "required",
            timeout: 90_000,
          });
          ticket.challenge = options.challenge;
          result.options = { ...options };
          result.origin = key.origin;
        }
        check(ticket);
        this.log(id, ticket, "requested");
        return result;
      } catch (error) {
        if (this.tickets.get(id) === ticket) this.end(id, "denied");
        throw error;
      } finally {
        ticket.running = false;
      }
    }

    requireManagement(current && current.id === request.id && !current.running, "management_expired", 410);
    check(current);
    current.running = true;
    try {
      if (request.kind === "enroll") {
        requireManagement(
          !key && current.origin && current.challenge && current.action === "register" && !current.approval,
        );
        const { verifyRegistrationResponse } = await import("@simplewebauthn/server");
        const registration = await verifyRegistrationResponse({
          response: request.credential as unknown as RegistrationResponseJSON,
          expectedChallenge: current.challenge,
          expectedOrigin: current.origin,
          expectedRPID: relyingParty(current.origin),
          requireUserVerification: true,
        });
        check(current);
        requireManagement(
          registration.verified && registration.registrationInfo?.userVerified,
          "management_verification",
          403,
        );
        const { credential } = registration.registrationInfo;
        const code = String(randomInt(100_000_000)).padStart(8, "0");
        current.approval = {
          code,
          key: {
            id: credential.id,
            origin: current.origin,
            binding: trust.binding,
            publicKey: Buffer.from(credential.publicKey).toString("base64url"),
            counter: credential.counter,
          },
        };
        delete current.challenge;
        current.expiresAt = Math.min(Date.now() + 300_000, grant.expiresAt, trust.expiresAt);
        return { id: current.id, code, expiresAt: current.expiresAt };
      }
      const { index } = request;
      const action = current.actions?.[index];
      requireManagement(action && !current.used.has(index), "management_expired", 410);
      if (action.sensitive && !current.verified) {
        requireManagement(
          key && current.challenge && request.credential && request.credential.id === key.id,
          "management_verification",
          403,
        );
        const { verifyAuthenticationResponse } = await import("@simplewebauthn/server");
        const assertion = await verifyAuthenticationResponse({
          response: request.credential as unknown as AuthenticationResponseJSON,
          credential: {
            id: key.id,
            publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
            counter: key.counter,
          },
          expectedChallenge: current.challenge,
          expectedOrigin: key.origin,
          expectedRPID: relyingParty(key.origin),
          requireUserVerification: true,
        });
        check(current);
        requireManagement(
          assertion.verified && assertion.authenticationInfo.userVerified && this.read(id).key?.id === key.id,
          "management_verification",
          403,
        );
        key.counter = assertion.authenticationInfo.newCounter;
        this.save(id, { ...this.read(id), key });
        current.verified = true;
        if (current.extended) current.expiresAt = Math.min(Date.now() + 900_000, grant.expiresAt, trust.expiresAt);
        this.log(id, current, "approved");
      }
      check(current);
      current.used.add(index);
      const target = action.display.version.slice(0, 12);
      this.log(id, current, "pending", index, target);
      try {
        await action.run(() => check(current), signal);
      } catch (error) {
        this.log(id, current, error instanceof ManagementError ? "failed" : "unknown", index, target);
        throw error;
      }
      const receipt = this.log(id, current, "completed", index, target);
      const more = current.actions && current.used.size < current.actions.length;
      if (!more && this.tickets.get(id) === current) this.tickets.delete(id);
      return { receipt, ...(more && { expiresAt: current.expiresAt }) };
    } catch (error) {
      if (this.tickets.get(id) === current) this.end(id, "denied");
      if (error instanceof ManagementError) throw error;
      throw new ManagementError(current.used.size ? "management_unknown" : "management_verification", 409);
    } finally {
      current.running = false;
    }
  }
}
