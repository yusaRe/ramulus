import { randomUUID } from "node:crypto";
import {
  agentPreferenceOperation,
  pairedSetting,
  preferenceIndex,
  type SettingsMessage,
  type SettingsQuery,
  type SettingsReply,
  type SettingsTarget,
} from "@ramulus/core";
import { CommandError } from "./command-error.ts";

type Client = {
  active?: () => boolean;
  target: SettingsTarget;
  key: string;
  owner: string;
  send: (m: SettingsMessage) => Promise<void>;
};
type Pending = {
  read: boolean;
  photoRef?: string | undefined;
  client: Client;
  authorized: () => boolean;
  complete: (result: SettingsReply) => void;
};
export interface SettingsActor {
  owner: string;
  agentId?: string | undefined;
  turn?: string | undefined;
  readOnly?: boolean | undefined;
  operator: boolean;
}
export class SettingsConnections {
  private clients = new Map<string, Client>();
  private pending = new Map<string, Pending>();
  private turns = new Map<string, { turn: string; client: Client; attachments: Set<string> }>();
  private photos = new Map<
    string,
    { target: string; bytes: Uint8Array; type: string; expiry: ReturnType<typeof setTimeout> }
  >();
  list(actor: SettingsActor) {
    if (!actor.operator) return [];
    return Array.from(this.clients.values())
      .filter((c) => c.active?.() !== false)
      .map((c) => c.target);
  }
  connect(client: Client) {
    if (
      this.clients.has(client.target.id) ||
      Array.from(this.clients.values()).some((c) => c.key === client.key && c.owner === client.owner) ||
      this.clients.size >= 64
    )
      throw new CommandError("busy", "Window unavailable");
    this.clients.set(client.target.id, client);
    return () => {
      if (this.clients.get(client.target.id) !== client) return;
      this.clients.delete(client.target.id);
      for (const [key, value] of this.turns) if (value.client === client) this.turns.delete(key);
      for (const pending of this.pending.values())
        if (pending.client === client) pending.complete({ result: "outcome_unknown" });
      this.dropPhoto(client.target.id);
    };
  }
  bind(owner: string, key: string, agentId: string, turn: string, attachments: string[]) {
    const client = Array.from(this.clients.values()).find((c) => c.owner === owner && c.key === key);
    if (!client || client.active?.() === false || this.turns.get(agentId)?.turn === turn) return;
    this.turns.set(agentId, { turn, client, attachments: new Set(attachments) });
    const oldest = this.turns.keys().next().value;
    if (oldest && this.turns.size > 1024) this.turns.delete(oldest);
  }
  authorize(owner: string, key: string, id: string) {
    const pending = this.pending.get(id);
    return (
      !!pending &&
      pending.client.key === key &&
      pending.client.owner === owner &&
      pending.client.active?.() !== false &&
      pending.authorized()
    );
  }
  reply(owner: string, key: string, id: string, reply: SettingsReply) {
    const request = this.pending.get(id);
    if (!request || request.client.key !== key || request.client.owner !== owner) return false;
    request.complete(
      request.client.active?.() === false || !request.authorized() ? { result: "outcome_unknown" } : reply,
    );
    return true;
  }
  private dropPhoto(target: string) {
    const file = this.photos.get(target);
    if (file) clearTimeout(file.expiry);
    this.photos.delete(target);
  }
  stage(target: string, bytes: Uint8Array, type: string) {
    const client = this.clients.get(target);
    if (!client || client.active?.() === false || (this.photos.size >= 4 && !this.photos.has(target))) return null;
    this.dropPhoto(target);
    const id = randomUUID();
    this.photos.set(target, {
      bytes,
      type,
      target: id,
      expiry: setTimeout(() => this.dropPhoto(target), 60000).unref(),
    });
    return id;
  }
  take(owner: string, key: string, requestId: string, ref: string) {
    const pending = this.pending.get(requestId);
    if (!pending || pending.photoRef !== ref || !pending.authorized()) return null;
    const client = pending.client;
    if (!client || client.owner !== owner || client.key !== key || client.active?.() === false) return null;
    const file = this.photos.get(client.target.id);
    if (file?.target !== ref) return null;
    this.dropPhoto(client.target.id);
    return file;
  }
  async request(
    actor: SettingsActor,
    query: SettingsQuery,
    commandId?: string,
    authorized: () => boolean = () => true,
  ): Promise<SettingsReply> {
    const binding = actor.agentId ? this.turns.get(actor.agentId) : undefined;
    if (!actor.operator) {
      if (
        !actor.agentId ||
        query.target !== "current" ||
        !binding ||
        !actor.turn ||
        binding.turn !== actor.turn ||
        (actor.readOnly && query.action !== "get" && query.operation?.kind !== "themes") ||
        query.items.some((i) => preferenceIndex.get(i.key)?.operator) ||
        query.action === "clear" ||
        (query.operation && !agentPreferenceOperation(query.operation.kind)) ||
        (query.action === "photo" && !binding.attachments.has(query.ref ?? ""))
      )
        throw new CommandError("agent_scope_forbidden", "No authorized workbench target for this turn");
    }
    const client = binding?.client ?? this.clients.get(query.target);
    if (!authorized()) throw new CommandError("forbidden", "Settings authorization expired");
    if (!client || client.active?.() === false)
      throw new CommandError("not_found", "Open the target workbench and list settings targets");
    if (query.catalog && query.action === "get") {
      const { catalog: _catalog, ...read } = query;
      const items = read.items.filter(
        ({ key }) =>
          (!client.target.remote || pairedSetting(key)) &&
          (client.target.platform === "desktop" || !key.startsWith("desktop.")),
      );
      if (!items.length) return { result: "read", changes: [] };
      query = { ...read, items, catalog: true };
    }
    if (client.target.remote && (query.operation || query.items.some(({ key }) => !pairedSetting(key))))
      throw new CommandError("human_only", "This setting requires a local Workbench");
    if (commandId && (!query.version || query.action === "get"))
      throw new CommandError("invalid_setting", "Review this change before applying it");
    // The SDK drains each window stream in order. Independent scalar reads may queue
    // together, while confirmation dialogs, previews and writes remain exclusive.
    const read = !commandId && query.action === "get";
    let waiting = 0;
    for (const pending of this.pending.values()) {
      if (pending.client !== client) continue;
      if (!read || !pending.read) throw new CommandError("busy", "The window has another pending change");
      if (++waiting >= 16) throw new CommandError("busy", "The window has too many pending settings reads");
    }
    const requestId = randomUUID(),
      timeout = commandId ? 45000 : 8000;
    return new Promise((resolve) => {
      const complete = (reply: SettingsReply) => {
        clearTimeout(timer);
        this.pending.delete(requestId);
        resolve(reply);
      };
      const timer = setTimeout(() => complete({ result: "outcome_unknown" }), timeout).unref();
      this.pending.set(requestId, {
        read,
        client,
        photoRef: commandId && actor.operator && query.action === "photo" ? query.ref : undefined,
        complete,
        authorized: () => authorized() && (!actor.agentId || this.turns.get(actor.agentId) === binding),
      });
      void client
        .send({
          requestId,
          actor: actor.owner,
          agent: !!actor.agentId,
          expires: Date.now() + timeout,
          query,
          ...(commandId ? { commandId } : {}),
        })
        .catch(() => complete({ result: "outcome_unknown" }));
    });
  }
}

// Operator HTTP, Agent sockets and authenticated browser sessions can use different app instances.
const connections = new WeakMap<object, SettingsConnections>();
export function settingsConnections(host: object) {
  let current = connections.get(host);
  if (!current) {
    current = new SettingsConnections();
    connections.set(host, current);
  }
  return current;
}
