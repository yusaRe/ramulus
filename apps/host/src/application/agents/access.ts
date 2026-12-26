// Unified Agent-scoped access control without persisted grant tables.
// Combines live AgentPrincipal derivation (unified PermissionMode + dynamic workspace/tree scope +
// minimal hard-redline interception + internal Design/Spec fences) with short-lived in-memory
// SHA-256 session tokens, sliding TTL renewal, and role-disjoint Companion turn token principals.

import { createHash, randomBytes } from "node:crypto";
import {
  type ActorContext,
  type Agent,
  type AgentAccessSummary,
  type AgentProjectScope,
  type AgentReport,
  type AgentScopeFence,
  BrowserRoutes,
  type Command,
  type CompanionGrantCap,
  type CompanionStreamPhase,
  type CompanionTokenPrincipal,
  type CompanionTokenWorkspaceGrant,
  type CompanionTraceStreamEvent,
  type CompanionTurnRole,
  type CompanionWorkspaceAccess,
  ComputerRoutes,
  type ComputerScope,
  type DeviceGrant,
  defaultCompanionComputerScope,
  type ExecutorInfo,
  type HostEvent,
  isCompanionPrincipalReadOnly,
  type LibraryEntry,
  type LibraryMcp,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  parseSpecFsWorkspaceId,
  Routes,
  resolveCompanionWorkspaceAccess,
  SettingsRoutes,
  type Snapshot,
  type StreamDelta,
  type TerminalInfo,
  type Workspace,
} from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import { restoresGlobalTarget } from "../library/target-policy.ts";
import type { CommandStore } from "../ports.ts";
import { computeWorktreeDepth } from "./env-context.ts";

const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60_000; // 4 hours sliding window

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

interface SessionTokenEntry {
  agentId: string;
  token: string;
  hash: string;
  issuedAt: number;
  expiresAt: number;
}

interface CompanionTurnTokenEntry {
  principal: CompanionTokenPrincipal;
  token: string;
  hash: string;
  active: boolean;
  issuedAt: number;
  expiresAt: number;
}

/** Live computed access principal for a `Ramulus-Agent` caller (derived on demand from Agent + Workspace + Tree). */
export interface AgentPrincipal {
  agentId: string;
  hostId: string;
  projectId: string;
  workspaceId: string;
  rootAgentId: string;
  parentAgentId: string | null;
  permissionMode: PermissionMode;
  readOnly: boolean;
  depth: number;
  allowedPeerHostIds: readonly string[];
  scopeFence: AgentScopeFence | null;
  suiteName: string | null;
  profileName: string | null;
}

export interface WorkspaceScopeRecord {
  id: string;
  hostId: string;
  projectId: string;
  path: string;
  gitCommonDir: string | null;
  archived: boolean;
}

/** True when the Agent carries an internal domain fence that restricts general workspace actions. */
export function isAgentDomainFenced(fence: AgentScopeFence | null): boolean {
  if (!fence) return false;
  // Spec implementation agents (allowCodeWrite: true) retain full workspace/worktree/orchestration abilities.
  if (fence.kind === "spec" && fence.allowCodeWrite) return false;
  return true;
}

export interface AgentWorkspaceScopeLookup {
  workspace(id: string): { projectId: string; gitCommonDir: string | null; archived: boolean } | null;
  projectPersonal(projectId: string): boolean | null;
}

/**
 * Single-source visibility rule shared by AgentAccessService, BrowserCoordinator, and ComputerCoordinator.
 * Always keeps the Personal project isolated from other workspaces and honors internal domain fences.
 */
export function isAgentWorkspaceVisibleInScope(
  lookup: AgentWorkspaceScopeLookup,
  p: Pick<AgentPrincipal, "workspaceId" | "projectId" | "scopeFence">,
  workspaceId: string,
  projectScope: AgentProjectScope,
): boolean {
  if (workspaceId === p.workspaceId) return true;
  if (isAgentDomainFenced(p.scopeFence)) return false;
  const ws = lookup.workspace(workspaceId);
  if (!ws) return false;
  const ownWs = lookup.workspace(p.workspaceId);
  if (ownWs?.gitCommonDir && ws.gitCommonDir && ownWs.gitCommonDir === ws.gitCommonDir) {
    return true;
  }
  if (ws.archived) return false;
  const personal = lookup.projectPersonal(ws.projectId);
  if (personal !== false) return false;
  if (projectScope === "all_projects") return true;
  return ws.projectId === p.projectId;
}

/** Snapshot, history and exact-ID reads must use the same visibility even for Agents outside the archived window. */
export function visibleReports(reports: AgentReport[], agentVisible: (id: string) => boolean, coordinationId?: string) {
  const checked = new Map<string, boolean>();
  return reports.filter((report) => {
    if (coordinationId !== undefined && report.coordinationId === coordinationId) return true;
    let allowed = checked.get(report.agentId);
    if (allowed === undefined) {
      allowed = agentVisible(report.agentId);
      checked.set(report.agentId, allowed);
    }
    return allowed;
  });
}

/** Keep identity material out of both the live and replayed Agent views. */
export function agentWithoutAccounts(agent: Agent): Agent {
  const {
    authBindingOverride: _override,
    poolLease: _lease,
    pendingExecutorSwitch,
    nativeSessions,
    ...publicAgent
  } = agent;
  const result: Agent = publicAgent;
  if (pendingExecutorSwitch) {
    const { fromAuthBindingOverride: _from, fromPoolLease: _prior, ...pending } = pendingExecutorSwitch;
    result.pendingExecutorSwitch = pending;
  } else if (pendingExecutorSwitch === null) result.pendingExecutorSwitch = null;
  if (nativeSessions) result.nativeSessions = nativeSessions.map(({ authTargetKey: _key, ...s }) => s);
  return result;
}

/** Preserve discovery and readiness without publishing the native account roster or launch environment. */
export function executorForAgent(info: ExecutorInfo): ExecutorInfo {
  const { auth, installation: _installation, environment: _environment, readiness, ...rest } = info;
  const { auth: reported, environment: _env, provenance: _provenance, ...safe } = readiness;
  const state = auth ?? reported;
  return {
    ...rest,
    readiness: { ...safe, binary: null, message: null, loginCommand: null },
    ...(state
      ? {
          auth: {
            ...state,
            accounts: [],
            activeAccountId: null,
            manualCommand: null,
            methods: [],
            canSwitchAccount: false,
            canLogout: false,
          },
        }
      : {}),
  };
}

function privateConnection(server: LibraryMcp) {
  return server.transport === "stdio"
    ? !!server.localOverride || server.env.some((item) => !!item.credentialId)
    : !!(
        server.oauth ||
        server.bearerTokenEnv ||
        server.bearerCredentialId ||
        server.headers?.length ||
        server.headerAccounts?.length ||
        server.activeHeaderAccountId ||
        server.url.includes("?")
      );
}

function scopedLibrary(entries: LibraryEntry[], wsIds: Set<string>): LibraryEntry[] {
  return entries.flatMap((entry) => {
    const targets = entry.targets.filter((t) => t.workspaceId === null || wsIds.has(t.workspaceId));
    if (entry.targets.length && !targets.length) return [];
    const resource = entry.resource;
    if (resource.kind !== "mcp" || !privateConnection(resource.server))
      return [targets.length === entry.targets.length ? entry : { ...entry, targets }];
    const server = resource.server;
    const safe: LibraryMcp =
      server.transport === "stdio"
        ? { transport: server.transport, command: server.command, args: [], env: [] }
        : { transport: server.transport, url: new URL(server.url).origin, bearerTokenEnv: null };
    return [{ ...entry, targets, serverRedacted: true, resource: { ...resource, server: safe } }];
  });
}

export class AgentAccessService {
  private readonly repo: CommandStore;
  private readonly hostId: string;
  private readonly hostName: string;
  private readonly hostOrigin: () => string;
  private readonly agentSocketPath: () => string | null;
  private readonly cliShimPath: string | null;
  private readonly scheduleWorkspaceId: (scheduleId: string) => string | null;
  private listTerminalsFn: () => TerminalInfo[] = () => [];
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly byHash = new Map<string, SessionTokenEntry>();
  private readonly byAgent = new Map<string, SessionTokenEntry>();
  private readonly companionByHash = new Map<string, CompanionTurnTokenEntry>();
  private readonly companionByTurn = new Map<string, CompanionTurnTokenEntry>();
  private onCompanionTurnInactiveFn: ((companionId: string) => void) | null = null;
  private onCompanionSessionsDrainedFn: ((companionId: string) => void) | null = null;
  /** O(1) RAM scope caches updated on project/workspace/agent events so SSE item.delta checks do zero SQLite/git I/O. */
  private readonly workspaceScopeCache = new Map<string, WorkspaceScopeRecord>();
  private readonly projectPersonalCache = new Map<string, boolean>();
  private readonly agentWorkspaceCache = new Map<string, string>();
  private readonly agentRootCache = new Map<string, string | null>();
  private static readonly MAX_WORKSPACE_SCOPE_CACHE = 512;
  private static readonly MAX_PROJECT_SCOPE_CACHE = 512;
  private static readonly MAX_AGENT_SCOPE_CACHE = 2_000;
  private computerEnabled: boolean;
  private projectScope: AgentProjectScope;
  private readonly unsubscribeRepo: (() => void) | null;

  private putBounded<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
    if (map.has(key)) map.delete(key);
    else if (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, value);
  }

  constructor(options: {
    repo: CommandStore;
    hostId: string;
    hostName: string;
    hostOrigin: () => string;
    agentSocketPath?: () => string | null;
    cliShimPath?: string;
    scheduleWorkspaceId?: (scheduleId: string) => string | null;
    listTerminals?: () => TerminalInfo[];
    now?: () => number;
    sessionTtlMs?: number;
  }) {
    this.repo = options.repo;
    this.computerEnabled = this.repo.computerSettings().safety.scopeMode !== "disabled";
    this.projectScope = this.repo.permissionSettings?.().prefs.agentProjectScope ?? "all_projects";
    this.hostId = options.hostId;
    this.hostName = options.hostName;
    this.hostOrigin = options.hostOrigin;
    this.agentSocketPath = options.agentSocketPath ?? (() => null);
    this.cliShimPath = options.cliShimPath ?? null;
    this.scheduleWorkspaceId = options.scheduleWorkspaceId ?? (() => null);
    if (options.listTerminals) this.listTerminalsFn = options.listTerminals;
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.unsubscribeRepo =
      typeof options.repo.subscribe === "function"
        ? options.repo.subscribe((ev) => {
            if (ev.type === "computer.settings.upserted") {
              this.computerEnabled = ev.settings.safety.scopeMode !== "disabled";
            } else if (ev.type === "host.permissions.updated") {
              this.projectScope = ev.settings.prefs.agentProjectScope;
            } else if (ev.type === "project.upserted") {
              this.putBounded(
                this.projectPersonalCache,
                ev.project.id,
                ev.project.personal,
                AgentAccessService.MAX_PROJECT_SCOPE_CACHE,
              );
            } else if (ev.type === "project.deleted") {
              this.projectPersonalCache.delete(ev.projectId);
            } else if (ev.type === "workspace.upserted") {
              this.noteWorkspace(ev.workspace);
            } else if (ev.type === "workspace.deleted") {
              this.workspaceScopeCache.delete(ev.workspaceId);
            } else if (ev.type === "agent.upserted") {
              this.noteAgent(ev.agent);
              if (ev.agent.archived) {
                this.revokeSession(ev.agent.id);
              }
            }
          })
        : null;
  }

  setListTerminals(fn: () => TerminalInfo[]): void {
    this.listTerminalsFn = fn;
  }

  noteWorkspace(ws: Workspace): void {
    this.putBounded(
      this.workspaceScopeCache,
      ws.id,
      {
        id: ws.id,
        hostId: ws.hostId,
        projectId: ws.projectId,
        path: ws.path,
        gitCommonDir: ws.git?.gitCommonDir ?? null,
        archived: ws.archived,
      },
      AgentAccessService.MAX_WORKSPACE_SCOPE_CACHE,
    );
  }

  noteAgent(agent: Agent): void {
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    this.putBounded(
      this.agentRootCache,
      agent.id,
      this.resolveRootAgentId(agent),
      AgentAccessService.MAX_AGENT_SCOPE_CACHE,
    );
  }

  private cachedWorkspaceScope(workspaceId: string): WorkspaceScopeRecord | null {
    const cached = this.workspaceScopeCache.get(workspaceId);
    if (cached) return cached;
    const ws = this.repo.workspace(workspaceId);
    if (!ws) return null;
    const entry: WorkspaceScopeRecord = {
      id: ws.id,
      hostId: ws.hostId,
      projectId: ws.projectId,
      path: ws.path,
      gitCommonDir: ws.git?.gitCommonDir ?? null,
      archived: ws.archived,
    };
    this.putBounded(this.workspaceScopeCache, ws.id, entry, AgentAccessService.MAX_WORKSPACE_SCOPE_CACHE);
    return entry;
  }

  private cachedProjectPersonal(projectId: string): boolean | null {
    const cached = this.projectPersonalCache.get(projectId);
    if (cached !== undefined) return cached;
    const project = this.repo.project(projectId);
    if (!project) return null;
    this.putBounded(
      this.projectPersonalCache,
      project.id,
      project.personal,
      AgentAccessService.MAX_PROJECT_SCOPE_CACHE,
    );
    return project.personal;
  }

  private readonly scopeLookup: AgentWorkspaceScopeLookup = {
    workspace: (id) => this.cachedWorkspaceScope(id),
    projectPersonal: (projectId) => this.cachedProjectPersonal(projectId),
  };

  /** Current Host-wide project scope for unfenced `Ramulus-Agent` sessions. */
  getProjectScope(): AgentProjectScope {
    return this.projectScope;
  }

  private cachedAgentWorkspaceId(agentId: string): string | null {
    const cached = this.agentWorkspaceCache.get(agentId);
    if (cached !== undefined) return cached;
    const agent = this.repo.agent(agentId);
    if (!agent) return null;
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    return agent.workspaceId;
  }

  private resolveParentAgentId(agent: Agent): string | null {
    if (agent.parentId) return agent.parentId;
    if (agent.spawnedByAgentId) return agent.spawnedByAgentId;
    if (agent.assignmentId) {
      const fromId = this.repo.assignment(agent.assignmentId)?.fromAgent.agentId;
      if (fromId && fromId !== "operator") return fromId;
    }
    return null;
  }

  private resolveRootAgentId(agent: Agent): string {
    if (agent.coordinationId) return agent.coordinationId;
    let cur: Agent = agent;
    const visited = new Set<string>([cur.id]);
    while (true) {
      const parentId = this.resolveParentAgentId(cur);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = this.repo.agent(parentId);
      if (!parent) break;
      if (parent.coordinationId) return parent.coordinationId;
      cur = parent;
    }
    return cur.id;
  }

  private resolveDepth(agent: Agent): number {
    if (agent.assignmentId) {
      const asgn = this.repo.assignment(agent.assignmentId);
      if (asgn) return asgn.depth;
    }
    let depth = 0;
    let cur: Agent = agent;
    const visited = new Set<string>([cur.id]);
    while (true) {
      const parentId = this.resolveParentAgentId(cur);
      if (!parentId || visited.has(parentId)) break;
      visited.add(parentId);
      const parent = this.repo.agent(parentId);
      if (!parent) break;
      depth += 1;
      if (parent.assignmentId) {
        const asgn = this.repo.assignment(parent.assignmentId);
        if (asgn) return depth + asgn.depth;
      }
      cur = parent;
    }
    return depth;
  }

  private cachedAgentRootId(agentId: string): string | null {
    const cached = this.agentRootCache.get(agentId);
    if (cached !== undefined) return cached;
    const agent = this.repo.agent(agentId);
    const rootId = agent ? this.resolveRootAgentId(agent) : null;
    this.putBounded(this.agentRootCache, agentId, rootId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    return rootId;
  }

  /** Validates explicit cross-Host peer IDs supplied at Agent creation. */
  validateAllowedPeerHostIds(peerHostIds: readonly string[], permissionMode: PermissionMode): string[] {
    const unique = [...new Set(peerHostIds.filter(Boolean))];
    if (unique.length === 0) return [];
    if (permissionMode === "read-only" || unique.some((id) => !this.repo.peerHost(id))) {
      throw new CommandError(
        "agent_scope_forbidden",
        "Choose configured Peer Hosts and a non-read-only permission mode for cross-Host dispatch",
      );
    }
    return unique;
  }

  /** True when the Agent carries an internal domain fence that restricts general workspace actions. */
  private isDomainFenced(fence: AgentScopeFence | null): boolean {
    return isAgentDomainFenced(fence);
  }

  /** Derives the live AgentPrincipal for an Agent directly from persisted Agent + Workspace + Tree state. */
  principalForAgent(agentId: string, opts?: { includeArchived?: boolean }): AgentPrincipal | null {
    const agent = this.repo.agent(agentId);
    if (!agent) return null;
    if (!opts?.includeArchived && agent.archived) return null;
    const ws = this.cachedWorkspaceScope(agent.workspaceId);
    if (!ws) return null;
    const scopeFence = agent.scopeFence ?? null;
    const readOnly = agent.permissionMode === "read-only";
    const depth = this.resolveDepth(agent);
    const rootAgentId = this.resolveRootAgentId(agent);
    this.putBounded(this.agentWorkspaceCache, agent.id, agent.workspaceId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);
    this.putBounded(this.agentRootCache, agent.id, rootAgentId, AgentAccessService.MAX_AGENT_SCOPE_CACHE);

    const canOrchestrate = !readOnly && !this.isDomainFenced(scopeFence);
    const allowedPeerHostIds = canOrchestrate ? [...(agent.allowedPeerHostIds ?? [])] : [];

    return {
      agentId: agent.id,
      hostId: this.hostId,
      projectId: ws.projectId,
      workspaceId: ws.id,
      rootAgentId,
      parentAgentId: this.resolveParentAgentId(agent),
      permissionMode: agent.permissionMode,
      readOnly,
      depth,
      allowedPeerHostIds,
      scopeFence,
      suiteName: agent.suite ?? null,
      profileName: agent.profile ?? null,
    };
  }

  /** Concise derived access summary returned by `GET /api/agents/:id/context`. */
  accessSummary(agentId: string): AgentAccessSummary | null {
    const p = this.principalForAgent(agentId, { includeArchived: true });
    if (!p) return null;
    return {
      readOnly: p.readOnly,
      depth: p.depth,
      allowedPeerHostIds: [...p.allowedPeerHostIds],
      projectScope: this.projectScope,
      ...(p.scopeFence ? { scopeFence: p.scopeFence } : {}),
    };
  }

  /** Issues or returns a valid in-memory session token for the given active Agent. */
  issueSessionToken(agentId: string): string | null {
    const principal = this.principalForAgent(agentId);
    if (!principal) return null;
    const now = this.now();
    const existing = this.byAgent.get(agentId);
    if (existing && existing.expiresAt > now) {
      existing.expiresAt = now + this.sessionTtlMs;
      return existing.token;
    }
    if (existing) this.byHash.delete(existing.hash);
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const entry: SessionTokenEntry = {
      agentId,
      token,
      hash,
      issuedAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.byHash.set(hash, entry);
    this.byAgent.set(agentId, entry);
    return token;
  }

  /** Sliding TTL renewal when a turn starts or continues. */
  renewSession(agentId: string): void {
    const existing = this.byAgent.get(agentId);
    if (!existing) return;
    existing.expiresAt = this.now() + this.sessionTtlMs;
  }

  /** Immediately revokes the in-memory session token when a native session closes or Agent archives. */
  revokeSession(agentId: string): void {
    const existing = this.byAgent.get(agentId);
    if (!existing) return;
    this.byHash.delete(existing.hash);
    this.byAgent.delete(agentId);
  }

  clearSessions(): void {
    this.byHash.clear();
    this.byAgent.clear();
    this.companionByHash.clear();
    this.companionByTurn.clear();
    this.workspaceScopeCache.clear();
    this.projectPersonalCache.clear();
    this.agentWorkspaceCache.clear();
    this.agentRootCache.clear();
    this.unsubscribeRepo?.();
  }

  /** Issues an in-memory `Ramulus-Agent` token bound to a Companion turn principal (zero SQLite FK dependency). */
  issueCompanionToken(input: {
    companionId: string;
    turnId: string;
    role: CompanionTurnRole;
    workerId?: string | null;
    delegationId?: string | null;
    grantCap?: CompanionGrantCap | null;
    untrustedSource?: boolean;
    readOnly?: boolean;
    workspaceGrants?: readonly CompanionTokenWorkspaceGrant[];
    computerScope?: ComputerScope | null;
    allowCrossHostDelegation?: boolean;
  }): { token: string; principal: CompanionTokenPrincipal } {
    this.revokeCompanionTurn(input.turnId, { silent: true });
    const now = this.now();
    const readOnly = Boolean(input.readOnly || input.untrustedSource || input.grantCap === "readonly_triage");
    const principal: CompanionTokenPrincipal = {
      actorKind: "companion_turn",
      companionId: input.companionId,
      turnId: input.turnId,
      role: input.role,
      workerId: input.workerId ?? null,
      delegationId: input.delegationId ?? null,
      grantCap: input.grantCap ?? null,
      untrustedSource: input.untrustedSource ?? false,
      readOnly,
      allowCrossHostDelegation: input.allowCrossHostDelegation !== false,
      workspaceGrants: [...(input.workspaceGrants ?? [])],
      computerScope: input.computerScope === undefined ? defaultCompanionComputerScope() : input.computerScope,
    };
    const token = randomBytes(32).toString("base64url");
    const hash = hashToken(token);
    const entry: CompanionTurnTokenEntry = {
      principal,
      token,
      hash,
      active: true,
      issuedAt: now,
      expiresAt: now + this.sessionTtlMs,
    };
    this.companionByHash.set(hash, entry);
    this.companionByTurn.set(input.turnId, entry);
    return { token, principal };
  }

  /** Rebinds an existing warm Companion session token to a new turnId while refreshing TTL and access state. */
  rebindCompanionTurn(
    previousTurnId: string,
    input: {
      companionId: string;
      turnId: string;
      role: CompanionTurnRole;
      workerId?: string | null;
      delegationId?: string | null;
      grantCap?: CompanionGrantCap | null;
      untrustedSource?: boolean;
      readOnly?: boolean;
      workspaceGrants?: readonly CompanionTokenWorkspaceGrant[];
      computerScope?: ComputerScope | null;
      allowCrossHostDelegation?: boolean;
    },
  ): CompanionTokenPrincipal | null {
    const entry = this.companionByTurn.get(previousTurnId);
    const now = this.now();
    if (
      !entry ||
      entry.expiresAt <= now ||
      entry.principal.companionId !== input.companionId ||
      entry.principal.role !== input.role
    ) {
      return null;
    }
    const readOnly = Boolean(input.readOnly || input.untrustedSource || input.grantCap === "readonly_triage");
    const nextPrincipal: CompanionTokenPrincipal = {
      actorKind: "companion_turn",
      companionId: input.companionId,
      turnId: input.turnId,
      role: input.role,
      workerId: input.workerId ?? null,
      delegationId: input.delegationId ?? null,
      grantCap: input.grantCap ?? null,
      untrustedSource: input.untrustedSource ?? false,
      readOnly,
      allowCrossHostDelegation: input.allowCrossHostDelegation !== false,
      workspaceGrants: [...(input.workspaceGrants ?? [])],
      computerScope: input.computerScope === undefined ? defaultCompanionComputerScope() : input.computerScope,
    };
    this.companionByTurn.delete(previousTurnId);
    entry.principal = nextPrincipal;
    entry.active = true;
    entry.expiresAt = now + this.sessionTtlMs;
    this.companionByTurn.set(input.turnId, entry);
    return nextPrincipal;
  }

  setCompanionLifecycleHooks(hooks: {
    onCompanionTurnInactive?: (companionId: string) => void;
    onCompanionSessionsDrained?: (companionId: string) => void;
  }): void {
    this.onCompanionTurnInactiveFn = hooks.onCompanionTurnInactive ?? null;
    this.onCompanionSessionsDrainedFn = hooks.onCompanionSessionsDrained ?? null;
  }

  private hasActiveCompanionTurn(companionId: string): boolean {
    for (const entry of this.companionByTurn.values()) {
      if (entry.principal.companionId === companionId) return true;
    }
    return false;
  }

  setCompanionTurnActive(turnId: string, active: boolean): void {
    const entry = this.companionByTurn.get(turnId);
    if (!entry) return;
    entry.active = active;
    if (active) {
      entry.expiresAt = this.now() + this.sessionTtlMs;
    } else {
      this.onCompanionTurnInactiveFn?.(entry.principal.companionId);
    }
  }

  revokeCompanionTurn(turnId: string, options?: { silent?: boolean }): void {
    const entry = this.companionByTurn.get(turnId);
    if (!entry) return;
    this.companionByTurn.delete(turnId);
    this.companionByHash.delete(entry.hash);
    if (!options?.silent && !this.hasActiveCompanionTurn(entry.principal.companionId)) {
      this.onCompanionSessionsDrainedFn?.(entry.principal.companionId);
    }
  }

  revokeCompanionTokensForCompanion(companionId: string): void {
    let removed = false;
    for (const [turnId, entry] of this.companionByTurn.entries()) {
      if (entry.principal.companionId === companionId) {
        this.companionByTurn.delete(turnId);
        this.companionByHash.delete(entry.hash);
        removed = true;
      }
    }
    if (removed) {
      this.onCompanionSessionsDrainedFn?.(companionId);
    }
  }

  /** Verifies `Authorization: Ramulus-Agent <token>` for a Companion turn principal. */
  verifyCompanionHeader(header: string | undefined): CompanionTokenPrincipal | null {
    const m = /^Ramulus-Agent\s+([A-Za-z0-9_-]{32,128})$/.exec(header ?? "");
    if (!m?.[1]) return null;
    const entry = this.companionByHash.get(hashToken(m[1]));
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.companionByHash.delete(entry.hash);
      if (this.companionByTurn.get(entry.principal.turnId)?.hash === entry.hash) {
        this.companionByTurn.delete(entry.principal.turnId);
      }
      return null;
    }
    if (!entry.active) return null;
    return entry.principal;
  }

  /** Clean minimal environment injected into a Companion turn subprocess. */
  envForCompanionTurn(
    principal: CompanionTokenPrincipal,
    token: string,
    extra?: { outputDir?: string; scratchRelDir?: string | null },
  ): Record<string, string> {
    const socketPath = this.agentSocketPath();
    return {
      RAMULUS_HOST_URL: this.hostOrigin(),
      ...(socketPath ? { RAMULUS_HOST_SOCKET: socketPath } : {}),
      RAMULUS_AGENT_TOKEN: token,
      RAMULUS_COMPANION_ID: principal.companionId,
      RAMULUS_COMPANION_ROLE: principal.role,
      ...(principal.workerId ? { RAMULUS_COMPANION_WORKER_ID: principal.workerId } : {}),
      ...(principal.delegationId ? { RAMULUS_COMPANION_DELEGATION_ID: principal.delegationId } : {}),
      ...(extra?.scratchRelDir ? { RAMULUS_COMPANION_SCRATCH_DIR: extra.scratchRelDir } : {}),
      ...(this.cliShimPath ? { RAMULUS_CLI_BIN: this.cliShimPath } : {}),
    };
  }

  /** Verifies `Authorization: Ramulus-Agent <token>` against live in-memory TTL and active Agent state. */
  verifyHeader(header: string | undefined): AgentPrincipal | null {
    const m = /^Ramulus-Agent\s+([A-Za-z0-9_-]{32,128})$/.exec(header ?? "");
    if (!m?.[1]) return null;
    const entry = this.byHash.get(hashToken(m[1]));
    if (!entry) return null;
    const now = this.now();
    if (entry.expiresAt <= now) {
      this.byHash.delete(entry.hash);
      if (this.byAgent.get(entry.agentId)?.hash === entry.hash) this.byAgent.delete(entry.agentId);
      return null;
    }
    const principal = this.principalForAgent(entry.agentId);
    if (!principal) {
      this.revokeSession(entry.agentId);
      return null;
    }
    return principal;
  }

  /** Clean minimal environment injected into every Host-spawned Agent subprocess. */
  envForAgent(agentId: string): Record<string, string> | undefined {
    const principal = this.principalForAgent(agentId);
    if (!principal) return undefined;
    const token = this.issueSessionToken(agentId);
    if (!token) return undefined;
    const socketPath = this.agentSocketPath();
    const fence = principal.scopeFence;
    return {
      RAMULUS_HOST_URL: this.hostOrigin(),
      ...(socketPath ? { RAMULUS_HOST_SOCKET: socketPath } : {}),
      RAMULUS_AGENT_TOKEN: token,
      RAMULUS_AGENT_ID: principal.agentId,
      RAMULUS_WORKSPACE_ID: principal.workspaceId,
      RAMULUS_PROJECT_ID: principal.projectId,
      ...(this.cliShimPath ? { RAMULUS_CLI_BIN: this.cliShimPath } : {}),
      ...(fence?.kind === "spec" && fence.specId ? { RAMULUS_SPEC_ID: fence.specId } : {}),
    };
  }

  // ── Scope & capability helpers (pure derived rules, zero capability tables) ──

  /** Full workspace write/orchestration mode (non-read-only, no internal domain fence). */
  canMutateWorkspace(p: AgentPrincipal): boolean {
    return !p.readOnly && !this.isDomainFenced(p.scopeFence);
  }

  /** Can observe/list Computer sessions (general workspace Agents only, not domain-fenced internal Agents). */
  canObserveComputer(p: AgentPrincipal): boolean {
    return this.computerEnabled && !this.isDomainFenced(p.scopeFence);
  }

  /** Can drive Computer sessions (mutating non-fenced workspace Agents). */
  canActComputer(p: AgentPrincipal): boolean {
    return !p.readOnly && this.canObserveComputer(p);
  }

  /** Can act on Browser sessions (mutating unfenced workspace Agents). */
  canActBrowser(p: AgentPrincipal): boolean {
    return !p.readOnly && !this.isDomainFenced(p.scopeFence);
  }

  /** Can observe Browser sessions (all Agents). */
  canObserveBrowser(_p: AgentPrincipal): boolean {
    return true;
  }

  /** True when an unfenced Agent can view and target non-personal Projects beyond its own. */
  isCrossProjectEnabled(p: Pick<AgentPrincipal, "scopeFence">): boolean {
    return this.projectScope === "all_projects" && !this.isDomainFenced(p.scopeFence);
  }

  /** Checks whether a non-personal Project is visible to this Agent under the active Host project scope. */
  projectVisible(p: Pick<AgentPrincipal, "projectId" | "scopeFence">, projectId: string): boolean {
    if (this.isDomainFenced(p.scopeFence)) return false;
    const personal = this.cachedProjectPersonal(projectId);
    if (personal !== false) return false;
    if (this.projectScope === "all_projects") return true;
    return projectId === p.projectId;
  }

  /** Checks whether a Workspace is dynamically visible to this Agent (own workspace, sibling worktrees, or permitted non-personal Project). */
  workspaceVisible(p: AgentPrincipal, workspaceId: string): boolean {
    return isAgentWorkspaceVisibleInScope(this.scopeLookup, p, workspaceId, this.projectScope);
  }

  /** Checks whether an Agent is visible to this Agent (self, same coordination tree, or allowed workspace). */
  agentVisible(p: AgentPrincipal, targetAgentId: string): boolean {
    if (targetAgentId === p.agentId || targetAgentId === p.rootAgentId) return true;
    const targetRoot = this.cachedAgentRootId(targetAgentId);
    if (targetRoot && targetRoot === p.rootAgentId) return true;
    const workspaceId = this.cachedAgentWorkspaceId(targetAgentId);
    return !!workspaceId && this.workspaceVisible(p, workspaceId);
  }

  /** Checks whether a Command is authorized for a `Ramulus-Agent` caller. Returns null if allowed or { status: 403, code, message }. */
  checkCommand(p: AgentPrincipal, cmd: Command): { status: 403; code: string; message: string } | null {
    const deny = (code: string, message: string) => ({ status: 403 as const, code, message });
    const fence = p.scopeFence;
    const fullWorkspace = this.canMutateWorkspace(p);
    const crossProject = this.isCrossProjectEnabled(p);
    const denyOutOfScope = (label: string) => {
      if (this.isDomainFenced(fence)) {
        return deny("agent_scope_forbidden", `${label} is outside this Agent's scope (domain-fenced session)`);
      }
      if (this.projectScope === "current_project") {
        return deny(
          "agent_scope_forbidden",
          `${label} is outside this Agent's scope (Agent project scope is limited to the current project)`,
        );
      }
      return deny("agent_scope_forbidden", `${label} is outside this Agent's scope`);
    };
    const checkTargetProject = (projectId: string, opts?: { personalAsHumanOnly?: boolean }) => {
      const personal = this.cachedProjectPersonal(projectId);
      if (personal === true) {
        return opts?.personalAsHumanOnly
          ? deny("human_only", "Modifying the Personal project requires a human operator")
          : deny("agent_scope_forbidden", "Cannot attach or move workspaces into the Personal project");
      }
      if (personal === null) {
        // Avoid enumerating nonexistent foreign project IDs when isolated to the current project.
        return crossProject || projectId === p.projectId ? null : denyOutOfScope("Target project");
      }
      return this.projectVisible(p, projectId) ? null : denyOutOfScope("Target project");
    };

    if (cmd.type === "settings.apply")
      return fullWorkspace && cmd.query.target === "current"
        ? null
        : deny("agent_scope_forbidden", "Only the originating workbench may be changed");
    // ── 1. Hard human-only security redlines (never allowed for any Agent) ──
    // Native goal changes carry explicit user provenance and can start autonomous work.
    if (cmd.type === "agent.goal" || (cmd.type === "agent.create" && cmd.startAsGoal))
      return deny("human_only", "Native goal controls require a human operator");
    if (cmd.type === "agent.answer") {
      return deny(
        "permission_answer_human_only",
        "Native permission approvals and question answers require a human operator",
      );
    }
    if (cmd.type === "schedule.setExecution") {
      return deny("human_only", "Scheduled task execution policy requires a human operator");
    }
    if (
      cmd.type === "library.add" &&
      cmd.targets?.some((t) => t.workspaceId !== null && !this.workspaceVisible(p, t.workspaceId))
    )
      return denyOutOfScope("Workspace");
    if (cmd.type === "library.target" || cmd.type === "library.assign" || cmd.type === "library.targetBatch") {
      const workspaceId = cmd.type === "library.target" ? cmd.target.workspaceId : cmd.workspaceId;
      if (workspaceId !== null && !this.workspaceVisible(p, workspaceId)) return denyOutOfScope("Workspace");
    }
    if (
      cmd.type === "library.update" ||
      cmd.type === "library.remove" ||
      cmd.type === "library.target" ||
      cmd.type === "library.assign" ||
      cmd.type === "library.setDisabled"
    ) {
      const entry = this.repo.libraryEntry(cmd.entryId);
      if (
        entry?.targets.length &&
        !entry.targets.some((t) => t.workspaceId === null || this.workspaceVisible(p, t.workspaceId))
      )
        return denyOutOfScope("Library entry");
    }
    if (cmd.type === "library.add" || cmd.type === "library.update") {
      if (cmd.resource.kind === "mcp") {
        const old = cmd.type === "library.update" ? this.repo.libraryEntry(cmd.entryId)?.resource : null;
        const server = old?.kind === "mcp" ? old.server : null;
        if (
          privateConnection(cmd.resource.server) ||
          (server && privateConnection(server)) ||
          (cmd.resource.server.routerPolicy ?? "shared") !== (server?.routerPolicy ?? "shared")
        )
          return deny("human_only", "Changing a protected MCP connection or its routing requires an operator");
      }
      if (cmd.offHere !== undefined || cmd.localOnly !== undefined || cmd.homeOrigin !== undefined)
        return deny("human_only", "Local Library file and sync controls require an operator");
      if (cmd.resource.kind === "skill") {
        const original = cmd.type === "library.update" ? this.repo.libraryEntry(cmd.entryId)?.resource : null;
        if ((cmd.resource.linkedDir ?? null) !== (original?.kind === "skill" ? (original.linkedDir ?? null) : null))
          return deny("human_only", "Linking an external Skill directory requires an operator");
      }
      if (cmd.resource.kind === "instruction") {
        const original = cmd.type === "library.update" ? this.repo.libraryEntry(cmd.entryId)?.resource : null;
        if (
          (cmd.resource.linkedFile ?? null) !==
          (original?.kind === "instruction" ? (original.linkedFile ?? null) : null)
        )
          return deny("human_only", "Linking an external instruction file requires an operator");
      }
    }
    if ((cmd.type === "library.add" || cmd.type === "library.update") && cmd.resource.kind === "hook") {
      return deny("human_only", "Library Hook script approval requires a human operator");
    }
    if (cmd.type === "library.editBatch")
      return deny("human_only", "Editing Library metadata in bulk requires a human operator");
    if (
      cmd.type === "library.switchInstructionSet" ||
      cmd.type === "library.settings.update" ||
      cmd.type === "library.setOffHere"
    ) {
      return deny("human_only", "Library global routing and Host sync settings require a human operator");
    }
    if (
      cmd.type === "library.setDisabled" &&
      !cmd.disabled &&
      this.repo.libraryEntry(cmd.entryId)?.resource.kind === "hook"
    )
      return deny("human_only", "Resuming a Library Hook requires human operator approval");
    if (cmd.type === "library.target" && (cmd.enabled || cmd.inherit)) {
      const targetEntry = this.repo.libraryEntry(cmd.entryId);
      if (
        targetEntry?.resource.kind === "hook" &&
        (cmd.enabled || restoresGlobalTarget(targetEntry, cmd.target.workspaceId, cmd.target.executor))
      ) {
        return deny("human_only", "Enabling a Library Hook requires human operator approval");
      }
    }
    if (cmd.type === "library.targetBatch") {
      if (cmd.workspaceId !== null && !this.workspaceVisible(p, cmd.workspaceId)) return denyOutOfScope("Workspace");
      for (const entryId of cmd.entryIds) {
        const targetEntry = this.repo.libraryEntry(entryId);
        if (
          targetEntry?.targets.length &&
          !targetEntry.targets.some((t) => t.workspaceId === null || this.workspaceVisible(p, t.workspaceId))
        )
          return denyOutOfScope("Library entry");
        if (
          targetEntry?.resource.kind === "hook" &&
          (cmd.enabled || (cmd.inherit && restoresGlobalTarget(targetEntry, cmd.workspaceId, cmd.executor)))
        ) {
          return deny("human_only", "Enabling a Library Hook requires human operator approval");
        }
      }
    }
    if (cmd.type === "library.removeBatch") {
      for (const { entryId } of cmd.entries) {
        const item = this.repo.libraryEntry(entryId);
        if (item?.targets.some((t) => t.workspaceId !== null && !this.workspaceVisible(p, t.workspaceId)))
          return denyOutOfScope("Library entry");
      }
    }
    if (cmd.type === "project.delete") {
      return deny("human_only", "Deleting a project requires a human operator");
    }
    if (cmd.type === "worktree.bootstrap.trust") {
      return deny("human_only", "Trusting a worktree bootstrap setup command requires a human operator");
    }
    if (
      cmd.type === "computer.handoff.resume" ||
      cmd.type === "computer.session.resume" ||
      cmd.type === "computer.emergencyStop" ||
      cmd.type === "computer.settings.update" ||
      cmd.type === "browser.handoff.resume"
    ) {
      return deny("human_only", "This Computer/Browser control operation requires a human operator");
    }
    if (cmd.type === "spec.delete") {
      return deny("human_only", "Deleting a Spec requires a human operator");
    }
    if (cmd.type === "spec.update" && cmd.status === "archived") {
      return deny("human_only", "Archiving a Spec requires a human operator");
    }

    // ── 2. Spec commands (honor internal Spec fence & read-only mode) ──
    if (cmd.type.startsWith("spec.")) {
      if (cmd.type === "spec.dispatch" && cmd.mode === "implement") {
        const canDispatch = !p.readOnly && (fence === null || (fence.kind === "spec" && fence.allowCodeWrite));
        if (!canDispatch) {
          return deny("agent_scope_forbidden", "Dispatching Spec implementation is not permitted in this mode");
        }
        return null;
      }
      const canWriteSpec = fence?.kind === "spec" || fullWorkspace;
      if (!canWriteSpec) {
        return deny("agent_scope_forbidden", "Modifying Specs is blocked in read-only or fenced mode");
      }
      if (fence?.kind === "spec" && fence.specId && "specId" in cmd && cmd.specId !== fence.specId) {
        return deny("agent_scope_forbidden", "Target Spec is outside this Agent's Spec fence");
      }
      return null;
    }

    // ── 3. Computer commands ──
    if (cmd.type === "computer.session.open") {
      if (!this.canObserveComputer(p)) {
        return deny("agent_scope_forbidden", "Computer access is disabled by the Host or this session’s scope");
      }
      if (p.readOnly) {
        return deny("agent_scope_forbidden", "Opening Computer sessions is blocked in read-only permission mode");
      }
      if (cmd.workspaceId && !this.workspaceVisible(p, cmd.workspaceId)) {
        return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "computer.session.close" || cmd.type === "computer.session.update") {
      if (!this.canActComputer(p)) {
        return deny("agent_scope_forbidden", "Modifying Computer sessions is blocked in read-only or fenced mode");
      }
      const session = this.repo.computerSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Computer session is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "computer.handoff.request" || cmd.type === "computer.handoff.cancel") {
      if (!this.canObserveComputer(p)) {
        return deny("agent_scope_forbidden", "Computer access is disabled by the Host or this session’s scope");
      }
      const session = this.repo.computerSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Computer session is outside this Agent's scope");
      }
      return null;
    }

    // ── 4. Browser commands ──
    if (cmd.type === "browser.session.open") {
      if (!this.canActBrowser(p)) {
        return deny("agent_scope_forbidden", "Opening Browser sessions is blocked in read-only mode");
      }
      if (cmd.workspaceId && !this.workspaceVisible(p, cmd.workspaceId)) {
        return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "browser.session.close" || cmd.type === "browser.session.update") {
      if (!this.canActBrowser(p)) {
        return deny("agent_scope_forbidden", "Modifying Browser sessions is blocked in read-only mode");
      }
      const session = this.repo.browserSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Browser session is outside this Agent's scope");
      }
      return null;
    }
    if (cmd.type === "browser.handoff.request" || cmd.type === "browser.handoff.cancel") {
      const session = this.repo.browserSession(cmd.sessionId);
      if (
        session &&
        session.agentId !== p.agentId &&
        (!session.workspaceId || !this.workspaceVisible(p, session.workspaceId))
      ) {
        return deny("agent_scope_forbidden", "Browser session is outside this Agent's scope");
      }
      return null;
    }

    if (cmd.type === "agent.workspaceDefaults") {
      if (!fullWorkspace || cmd.workspaceId !== p.workspaceId)
        return deny("agent_scope_forbidden", "Only the current workspace's launch defaults can be changed");
      return null;
    }

    // ── 5. Orchestration & Agent lifecycle ──
    switch (cmd.type) {
      case "agent.create":
        if (cmd.authBindingOverride !== undefined) return deny("human_only", "Account bindings require the operator");
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Spawning subagents is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.workspaceId)) {
          return denyOutOfScope("Target workspace");
        }
        if (cmd.carriedContext && !this.agentVisible(p, cmd.carriedContext.sourceAgentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        return null;

      case "agent.delegate":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Delegating subagents is blocked in read-only or fenced mode");
        }
        if (cmd.targetHostId && cmd.targetHostId !== this.hostId) {
          if (!p.allowedPeerHostIds.includes(cmd.targetHostId)) {
            return deny("agent_scope_forbidden", "Cross-Host delegation to target Host is not authorized");
          }
          return null;
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return denyOutOfScope("Target workspace");
        }
        if (cmd.createWorktree?.sourceWorkspaceId && !this.workspaceVisible(p, cmd.createWorktree.sourceWorkspaceId)) {
          return denyOutOfScope("Worktree source workspace");
        }
        return null;

      case "assignment.apply":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Applying delegation DAGs is blocked in read-only or fenced mode");
        }
        for (const node of cmd.nodes) {
          if (node.targetHostId && node.targetHostId !== this.hostId) {
            if (!p.allowedPeerHostIds.includes(node.targetHostId)) {
              return deny("agent_scope_forbidden", `Cross-Host delegation to ${node.targetHostId} is not authorized`);
            }
          } else {
            if (node.targetWorkspaceId && !this.workspaceVisible(p, node.targetWorkspaceId)) {
              return denyOutOfScope("DAG node target workspace");
            }
            if (
              node.createWorktree?.sourceWorkspaceId &&
              !this.workspaceVisible(p, node.createWorktree.sourceWorkspaceId)
            ) {
              return denyOutOfScope("DAG node worktree source workspace");
            }
          }
        }
        return null;

      case "assignment.launchGraph": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Launching task graphs is blocked in read-only or fenced mode");
        }
        const nodes = this.repo.assignmentsByCoordination(cmd.coordinationId);
        if (nodes.some((n) => n.status === "pending_gate" && (n.gate === "human" || n.graphConfirmGate))) {
          return deny("human_only", "Confirming and launching a human-gated task graph requires a human operator");
        }
        return null;
      }

      case "assignment.approve":
      case "assignment.cancel":
      case "assignment.reconcile":
      case "assignment.update":
      case "assignment.retry": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Controlling assignments is blocked in read-only or fenced mode");
        }
        const asgn = this.repo.assignment(cmd.assignmentId);
        if (asgn) {
          const isVisible =
            this.agentVisible(p, asgn.fromAgent.agentId) ||
            (asgn.toAgent ? this.agentVisible(p, asgn.toAgent.agentId) : false) ||
            this.workspaceVisible(p, asgn.targetWorkspaceId);
          if (!isVisible) {
            return deny("agent_scope_forbidden", "Target assignment is outside this Agent's scope");
          }
        }
        return null;
      }

      case "agent.report": {
        if (cmd.agentId !== p.agentId) {
          return deny("agent_scope_forbidden", "Agents can only submit reports on their own behalf");
        }
        if (cmd.assignmentId) {
          const asgn = this.repo.assignment(cmd.assignmentId);
          if (asgn?.toAgent?.agentId && asgn.toAgent.agentId !== p.agentId) {
            return deny("agent_scope_forbidden", "Cannot submit a report for an assignment owned by another Agent");
          }
        }
        return null;
      }

      case "agent.ask": {
        if (cmd.fromAgentId !== p.agentId) {
          return deny("agent_scope_forbidden", "Agents can only ask cross-agent questions as themselves");
        }
        if (!this.agentVisible(p, cmd.toAgentId)) {
          return deny("agent_scope_forbidden", "Question target Agent is outside current scope");
        }
        return null;
      }

      case "agent.reply": {
        const q = this.repo.crossQuestion(cmd.questionId);
        if (q) {
          const isTarget = q.toAgent.agentId === p.agentId;
          const canSupervisorReply = fullWorkspace && this.agentVisible(p, q.toAgent.agentId);
          if (!isTarget && !canSupervisorReply) {
            return deny("agent_scope_forbidden", "Cross-agent question is outside this Agent's scope");
          }
        }
        return null;
      }

      case "agent.handoff":
        if (cmd.targetAgentId) {
          if (!fullWorkspace) {
            return deny("agent_scope_forbidden", "Handing off to another Agent is blocked in read-only or fenced mode");
          }
          if (!this.agentVisible(p, cmd.targetAgentId)) {
            return deny("agent_scope_forbidden", "Handoff target Agent is outside current scope");
          }
          return null;
        }
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Creating a handoff Agent is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return denyOutOfScope("Handoff target workspace");
        }
        if (cmd.createWorktree?.sourceWorkspaceId && !this.workspaceVisible(p, cmd.createWorktree.sourceWorkspaceId)) {
          return denyOutOfScope("Handoff worktree source workspace");
        }
        return null;

      case "agent.fork":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Forking Agents is blocked in read-only or fenced mode");
        }
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return denyOutOfScope("Target workspace");
        }
        return null;

      case "agent.archiveBatch":
        for (const targetId of cmd.agentIds) {
          if (!this.agentVisible(p, targetId)) {
            return deny("agent_scope_forbidden", "Target Agent is outside current scope");
          }
          if (targetId !== p.agentId && !fullWorkspace) {
            return deny("agent_scope_forbidden", "Controlling other Agents is blocked in read-only or fenced mode");
          }
        }
        return null;

      case "agent.configure":
        if (cmd.authBindingOverride !== undefined) return deny("human_only", "Account bindings require the operator");
        if (!fullWorkspace) return deny("agent_scope_forbidden", "Session configuration requires a writable workspace");
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Target Agent is outside current scope");
        }
        // Prevent an Agent from changing its own permissionMode or escalating any Agent above its own level.
        if (cmd.agentId === p.agentId && cmd.permissionMode !== p.permissionMode) {
          return deny("human_only", "Changing an Agent's permission mode requires a human operator");
        }
        if (PERMISSION_MODE_RANK[cmd.permissionMode] > PERMISSION_MODE_RANK[p.permissionMode]) {
          return deny("human_only", "Escalating an Agent's permission mode requires a human operator");
        }
        return null;

      case "agent.switchExecutor":
        if (!fullWorkspace) return deny("agent_scope_forbidden", "Changing executors requires a writable workspace");
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Target Agent is outside current scope");
        }
        if (cmd.permissionMode !== undefined) {
          if (cmd.agentId === p.agentId && cmd.permissionMode !== p.permissionMode) {
            return deny("human_only", "Changing an Agent's permission mode requires a human operator");
          }
          if (PERMISSION_MODE_RANK[cmd.permissionMode] > PERMISSION_MODE_RANK[p.permissionMode]) {
            return deny("human_only", "Escalating an Agent's permission mode requires a human operator");
          }
        }
        return null;

      case "agent.switchAccount":
        return deny("human_only", "Switching an Agent's account pool member requires a human operator");

      case "agent.send":
      case "agent.stop":
      case "agent.rename":
      case "agent.archive":
      case "agent.pin":
      case "agent.carriedContext.update":
      case "agent.markRead":
      case "agent.followUp.edit":
      case "agent.followUp.move":
      case "agent.followUp.withdraw":
      case "agent.followUp.continue":
      case "agent.followUp.pause":
      case "agent.followUp.steer":
      case "agent.compact":
      case "agent.review":
        if (!this.agentVisible(p, cmd.agentId)) {
          return deny("agent_scope_forbidden", "Target Agent is outside current scope");
        }
        if (cmd.agentId !== p.agentId && !fullWorkspace) {
          return deny("agent_scope_forbidden", "Controlling other Agents is blocked in read-only or fenced mode");
        }
        return null;

      // ── 7. Project, Workspace & Worktree ──
      case "project.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Creating projects is blocked in read-only or fenced mode");
        }
        return crossProject
          ? null
          : deny(
              "agent_scope_forbidden",
              "Creating projects is disabled while Agent project scope is limited to the current project",
            );

      case "project.rename":
      case "project.setGroupKey":
      case "project.setAvatar":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Project management is blocked in read-only or fenced mode");
        }
        return checkTargetProject(cmd.projectId, { personalAsHumanOnly: true });

      case "workspace.add":
      case "workspace.addBatch":
      case "workspace.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Registering workspaces is blocked in read-only or fenced mode");
        }
        if (cmd.projectId === null) {
          return crossProject
            ? null
            : deny(
                "agent_scope_forbidden",
                "Creating a new project via workspace registration is disabled while Agent project scope is limited to the current project; specify --project with your current project ID or enable all-projects scope",
              );
        }
        return checkTargetProject(cmd.projectId);

      case "workspace.reconcile": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Registering workspaces is blocked in read-only or fenced mode");
        }
        const op = this.repo.worktreeOp(cmd.operationId);
        if (op?.workspaceId && !this.workspaceVisible(p, op.workspaceId)) {
          return denyOutOfScope("Workspace");
        }
        return null;
      }

      case "workspace.rename":
      case "workspace.setAvatar":
      case "workspace.archive":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Workspace management is blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.workspaceId) ? null : denyOutOfScope("Workspace");

      case "workspace.move":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Workspace management is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.workspaceId)) {
          return denyOutOfScope("Workspace");
        }
        return checkTargetProject(cmd.projectId);

      case "worktree.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Managing worktrees is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.sourceWorkspaceId)) {
          return denyOutOfScope("Base workspace");
        }
        return cmd.projectId ? checkTargetProject(cmd.projectId) : null;

      case "worktree.linkAgent":
        if (!fullWorkspace || !this.workspaceVisible(p, cmd.workspaceId)) return denyOutOfScope("Worktree");
        if (cmd.agentId && !this.agentVisible(p, cmd.agentId)) return denyOutOfScope("Agent");
        return null;

      case "worktree.transfer": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Transferring worktrees is blocked in read-only or fenced mode");
        }
        if (!this.agentVisible(p, cmd.sourceAgentId)) {
          return deny("agent_scope_forbidden", "Source Agent is outside current scope");
        }
        if (cmd.createWorktree) {
          const srcAgent = this.repo.agent(cmd.sourceAgentId);
          const srcWsId = cmd.createWorktree.sourceWorkspaceId ?? srcAgent?.workspaceId ?? "";
          if (srcWsId && !this.workspaceVisible(p, srcWsId)) {
            return deny("agent_scope_forbidden", "Base workspace is outside this Agent's scope");
          }
        }
        if (cmd.targetWorkspaceId && !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Target workspace is outside this Agent's scope");
        }
        return null;
      }

      case "worktree.adopt":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Adopting worktrees is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.sourceWorkspaceId)) {
          return denyOutOfScope("Source workspace");
        }
        return cmd.projectId ? checkTargetProject(cmd.projectId) : null;

      case "worktree.adoptBatch": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Adopting worktrees is blocked in read-only or fenced mode");
        }
        const projectDenied = checkTargetProject(cmd.projectId);
        if (projectDenied) return projectDenied;
        return cmd.items.every((item) => this.workspaceVisible(p, item.sourceWorkspaceId))
          ? null
          : denyOutOfScope("Source workspace");
      }

      case "worktree.reconcile": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Reconciling worktrees is blocked in read-only or fenced mode");
        }
        const op = this.repo.worktreeOp(cmd.operationId);
        if (op) {
          const scopeWs = op.workspaceId ?? op.sourceWorkspaceId;
          if (scopeWs && !this.workspaceVisible(p, scopeWs)) {
            return deny("agent_scope_forbidden", "Worktree operation is outside this Agent's scope");
          }
        }
        return null;
      }

      case "worktree.remove": {
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Git/worktree mutations are blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.workspaceId)) {
          return deny("agent_scope_forbidden", "Target worktree is outside this Agent's scope");
        }
        if ((cmd.childWorktreePolicy ?? "cascade") === "cascade") {
          const all = this.repo.workspaces();
          const childrenByOrigin = new Map<string, string[]>();
          for (const w of all) {
            if (!w.originWorkspaceId || w.originWorkspaceId === w.id || w.primary) continue;
            const list = childrenByOrigin.get(w.originWorkspaceId) ?? [];
            list.push(w.id);
            childrenByOrigin.set(w.originWorkspaceId, list);
          }
          const queue = [...(childrenByOrigin.get(cmd.workspaceId) ?? [])];
          const visited = new Set<string>([cmd.workspaceId]);
          while (queue.length > 0) {
            const nextId = queue.shift();
            if (!nextId || visited.has(nextId)) continue;
            visited.add(nextId);
            if (!this.workspaceVisible(p, nextId)) {
              return deny("agent_scope_forbidden", "Descendant worktree is outside this Agent's scope");
            }
            for (const kid of childrenByOrigin.get(nextId) ?? []) queue.push(kid);
          }
        }
        return null;
      }

      case "worktree.sync":
      case "git.fetch":
      case "git.push":
      case "git.pr.create":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Git/worktree mutations are blocked in read-only or fenced mode");
        }
        return this.workspaceVisible(p, cmd.workspaceId)
          ? null
          : deny("agent_scope_forbidden", "Target worktree is outside this Agent's scope");

      case "worktree.merge":
        if (!fullWorkspace) {
          return deny("agent_scope_forbidden", "Merging worktrees is blocked in read-only or fenced mode");
        }
        if (!this.workspaceVisible(p, cmd.sourceWorkspaceId) || !this.workspaceVisible(p, cmd.targetWorkspaceId)) {
          return deny("agent_scope_forbidden", "Both worktrees in a merge must be within this Agent's scope");
        }
        return null;

      // ── 8. Schedules & Runs ──
      case "schedule.create":
      case "schedule.update":
      case "schedule.enable":
      case "schedule.remove":
      case "schedule.run":
      case "workRun.cancel":
      case "workRun.resume":
        return fullWorkspace
          ? null
          : deny("agent_scope_forbidden", "Managing schedules and runs is blocked in read-only or fenced mode");

      // ── 9. Library (non-hook entries only; hooks & global settings blocked above) ──
      case "library.add":
      case "library.update":
      case "library.remove":
      case "library.removeBatch":
      case "library.setDisabled":
      case "library.target":
      case "library.assign":
      case "library.targetBatch":
        return fullWorkspace
          ? null
          : deny("agent_scope_forbidden", "Managing Library entries is blocked in read-only or fenced mode");

      // ── 10. Companion (reserved for human operator and Companion turn tokens) ──
      case "companion.configure":
      case "companion.matter.create":
      case "companion.matter.update":
      case "companion.matter.resolve":
      case "companion.matter.archive":
      case "companion.memory.write":
      case "companion.memory.pin":
      case "companion.memory.archive":
      case "companion.memory.delete":
      case "companion.memory.organize":
      case "companion.memory.rollback":
      case "companion.memory.resolve_conflict":
      case "companion.trigger.upsert":
      case "companion.trigger.remove":
      case "companion.trigger.enable":
      case "companion.trigger.test":
        return deny("agent_scope_forbidden", "Companion mutations require a human operator or Companion turn token");

      default:
        return deny(
          "agent_scope_forbidden",
          `Agent token is not allowed to execute command ${(cmd as { type: string }).type}`,
        );
    }
  }

  /** Checks whether an HTTP route is permitted for a `Ramulus-Agent` caller. */
  allowsRoute(p: AgentPrincipal, method: string, path: string): boolean {
    const fence = p.scopeFence;
    const fullWorkspace = this.canMutateWorkspace(p);

    if (
      path === Routes.context ||
      path === Routes.skills ||
      path.startsWith(`${Routes.skills}/`) ||
      path === Routes.profiles ||
      path.startsWith(`${Routes.profiles}/`) ||
      path === Routes.suites ||
      path.startsWith(`${Routes.suites}/`)
    ) {
      return true;
    }
    if (path === SettingsRoutes.query) return method === "POST" && fence === null;
    if (path === Routes.launchResolution) return method === "GET" && fence === null;
    if (path === Routes.libraryResolution || /^\/api\/agents\/[^/]+\/config$/.test(path))
      return method === "GET" && fence === null;
    if (path === Routes.capacity) return true;
    if (path.startsWith("/api/avatars/github/") && method === "GET") return true;
    if (path === Routes.commands && method === "POST") return true;
    if (path.startsWith("/api/receipts/") && method === "GET") return true;
    if (path === Routes.events && method === "GET") return true;
    if (
      (path === Routes.snapshot || path === Routes.snapshotDeferred || path === Routes.executorModels) &&
      method === "GET"
    )
      return fence === null;
    if (path === Routes.workspaceLocate && method === "GET") return true;
    if (path === Routes.worktreeDiscovery) {
      return method === "GET";
    }
    if (path === Routes.worktreeDiff || path === Routes.worktreeCheckConflicts) {
      return fence === null;
    }
    if (path.startsWith("/api/orchestration/") || path === Routes.searchAgents) {
      return fence === null;
    }
    if (path === Routes.historySessions || path === Routes.historySearch || path === Routes.historyExport) {
      return method === "GET" && fence === null;
    }
    if (path.startsWith("/api/history/")) {
      return false;
    }
    if (path === Routes.schedulingRecommend) {
      return fence === null;
    }
    // Studio validates the parsed action and enforces workspace and read-only access.
    if (method === "POST" && /^\/api\/workspaces\/[^/]+\/studio$/.test(path)) return fence === null;
    // This POST only reads the calendar. workspaceRoot checks the caller's workspace visibility.
    if (method === "POST" && /^\/api\/workspaces\/[^/]+\/schedule-forecast$/.test(path)) {
      return fence === null;
    }
    if (/^\/api\/agents\/([^/]+)\/genui$/.test(path)) {
      const m = /^\/api\/agents\/([^/]+)\/genui$/.exec(path);
      const targetId = m?.[1] ? decodeURIComponent(m[1]) : "";
      if (method === "POST") return targetId === p.agentId;
      if (method === "GET") return true;
      return false;
    }
    if (/^\/api\/genui\/[^/]+$/.test(path) && method === "GET") {
      return true;
    }
    if (/^\/api\/attachments\/[^/]+$/.test(path) && (method === "GET" || method === "HEAD")) {
      return true;
    }
    if (/^\/api\/agents\/[^/]+\/context-bundle$/.test(path) && method === "GET") {
      return true;
    }
    if (/^\/api\/agents\/[^/]+\/(conversation|context|context-detail|search)$/.test(path) && method === "GET") {
      return fence === null;
    }
    if (/^\/api\/agents\/[^/]+$/.test(path) && method === "GET") {
      return fence === null;
    }
    const wsFileMatch =
      /^\/api\/workspaces\/([^/]+)\/(files(\/(create|rename))?|file|tree|changes(\/(stage|unstage|discard|commit))?|diff|worktrees|worktree-bootstrap|git\/(branches|fetch|push|pr|pr-status))$/.exec(
        path,
      );
    if (wsFileMatch) {
      const wsId = decodeURIComponent(wsFileMatch[1] ?? "");
      const specId = parseSpecFsWorkspaceId(wsId);
      if (specId) {
        const inSpecFence = fence?.kind === "spec" && (!fence.specId || fence.specId === specId);
        if (method === "GET") return fence === null || inSpecFence;
        return fullWorkspace || inSpecFence;
      }
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (path === Routes.allTerminals) {
      return method === "GET";
    }
    if (/^\/api\/workspaces\/[^/]+\/terminals$/.test(path)) {
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (/^\/api\/terminals\/[^/]+/.test(path)) {
      if (method === "GET") return true;
      return fullWorkspace;
    }
    if (/^\/api\/workspaces\/[^/]+\/dev-servers$/.test(path)) {
      return method === "GET";
    }
    if (path === BrowserRoutes.base || path.startsWith(`${BrowserRoutes.base}/`)) {
      if (path === BrowserRoutes.status) return method === "GET";
      if (path === BrowserRoutes.sessions) {
        if (method === "GET") return true;
        if (method === "POST") return this.canActBrowser(p);
        return false;
      }
      if (path === BrowserRoutes.profiles) {
        return method === "GET";
      }
      if (/^\/api\/browser\/sessions\/[^/]+$/.test(path)) {
        if (method === "GET") return true;
        if (method === "PATCH" || method === "DELETE") return this.canActBrowser(p);
        return false;
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/(handoff\/resume|emergency-stop|sync)$/.test(path)) {
        return false; // Human-only / UI renderer boundary
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/(snapshot|console|network|har|screenshot|wait)$/.test(path)) {
        return true;
      }
      if (
        /^\/api\/browser\/sessions\/[^/]+\/(navigate|back|forward|reload|act|batch|input|eval|viewport|lease)(\/[^/]+)*$/.test(
          path,
        )
      ) {
        return this.canActBrowser(p);
      }
      if (/^\/api\/browser\/sessions\/[^/]+\/handoff(\/cancel)?$/.test(path)) {
        return true;
      }
      return false;
    }
    if (
      path === "/api/companions" ||
      path === "/api/companions/defaults" ||
      path === "/api/companions/delegation-targets"
    ) {
      return method === "GET";
    }
    if (path === "/api/specs" || path.startsWith("/api/specs/")) {
      return method === "GET" && (fence === null || fence.kind === "spec");
    }
    if (path === ComputerRoutes.base || path.startsWith(`${ComputerRoutes.base}/`)) {
      if (!this.canObserveComputer(p)) return false;
      if (
        path === ComputerRoutes.status ||
        path === ComputerRoutes.targets ||
        path === ComputerRoutes.settings ||
        path === ComputerRoutes.telemetry ||
        path === ComputerRoutes.liveCredentials
      ) {
        return method === "GET";
      }
      if (/^\/api\/computer\/displays\/[^/]+\/windows$/.test(path)) return method === "GET";
      if (/^\/api\/computer\/displays\/[^/]+\/(move-window|launch)$/.test(path)) {
        return method === "POST" && this.canActComputer(p);
      }
      if (path === ComputerRoutes.sessions) {
        if (method === "GET") return true;
        if (method === "POST") return this.canActComputer(p);
        return false;
      }
      if (/^\/api\/computer\/sessions\/[^/]+$/.test(path)) {
        if (method === "GET") return true;
        if (method === "PATCH" || method === "DELETE") return this.canActComputer(p);
        return false;
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(handoff\/resume|emergency-stop|resume|approval|clipboard|files)$/.test(
          path,
        )
      ) {
        return false; // Human-only boundary
      }
      if (/^\/api\/computer\/sessions\/[^/]+\/live-loop$/.test(path)) {
        return method === "GET";
      }
      if (/^\/api\/computer\/sessions\/[^/]+\/live-loop\/(start|stop)$/.test(path)) {
        return method === "POST" && this.canActComputer(p);
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(inspect|wait|audit|stream-ticket|stream-http|webrtc\/(offer|ice)|ai-frame|telemetry)$/.test(
          path,
        )
      ) {
        return true;
      }
      if (
        /^\/api\/computer\/sessions\/[^/]+\/(script|act|input|batch|lease|control|attach-browser|record|annotations|mode|barge-in)(\/[^/]+)*$/.test(
          path,
        )
      ) {
        return this.canActComputer(p);
      }
      if (/^\/api\/computer\/sessions\/[^/]+\/handoff(\/cancel)?$/.test(path)) {
        return true;
      }
      return false;
    }
    return false;
  }

  /** Filters snapshot strictly to resources visible to this AgentPrincipal. */
  scopeSnapshot(p: AgentPrincipal, snapshot: Snapshot): Snapshot {
    const workspaces = snapshot.workspaces.filter((ws) => this.workspaceVisible(p, ws.id));
    const wsIds = new Set(workspaces.map((ws) => ws.id));
    const projectIds = new Set(workspaces.map((ws) => ws.projectId));
    const agents = snapshot.agents.filter((a) => this.agentVisible(p, a.id)).map(agentWithoutAccounts);
    const agentIds = new Set(agents.map((a) => a.id));
    const scopedArchivedTotal =
      snapshot.archivedAgentTotal !== undefined
        ? this.repo.countArchivedAgentsForScope(p.agentId, p.rootAgentId, [...wsIds])
        : undefined;
    const fence = p.scopeFence;
    const unfenced = fence === null;
    const canSpec = unfenced || fence?.kind === "spec";
    const canComputer = this.canObserveComputer(p);
    const canTerminal = true;
    const { computerSettings, ...rest } = snapshot;

    return {
      ...rest,
      executors: snapshot.executors.map(executorForAgent),
      workspaces,
      projects: snapshot.projects.filter((proj) => projectIds.has(proj.id) || this.projectVisible(p, proj.id)),
      agents,
      ...(snapshot.pendingPreviews
        ? {
            pendingPreviews: Object.fromEntries(
              Object.entries(snapshot.pendingPreviews).filter(([id]) => agentIds.has(id)),
            ),
          }
        : {}),
      ...(scopedArchivedTotal !== undefined ? { archivedAgentTotal: scopedArchivedTotal } : {}),
      library: unfenced ? scopedLibrary(snapshot.library, wsIds) : [],
      schedules: unfenced
        ? (snapshot.schedules ?? []).filter((s) => s.workspaceId === null || wsIds.has(s.workspaceId))
        : [],
      runs: unfenced ? (snapshot.runs ?? []).filter((r) => r.workspaceId === null || wsIds.has(r.workspaceId)) : [],
      companionDefaults: undefined,
      companions: [],
      primaryCompanionId: null,
      assignments: (snapshot.assignments ?? []).filter(
        (a) =>
          a.coordinationId === p.rootAgentId ||
          (!!a.toAgent && agentIds.has(a.toAgent.agentId)) ||
          agentIds.has(a.fromAgent.agentId),
      ),
      reports: visibleReports(
        snapshot.reports ?? [],
        (id) => agentIds.has(id) || this.agentVisible(p, id),
        p.rootAgentId,
      ),
      crossQuestions: (snapshot.crossQuestions ?? []).filter(
        (q) =>
          q.coordinationId === p.rootAgentId || agentIds.has(q.fromAgent.agentId) || agentIds.has(q.toAgent.agentId),
      ),
      worktreeOps: (snapshot.worktreeOps ?? []).filter(
        (op) =>
          (op.sourceWorkspaceId && wsIds.has(op.sourceWorkspaceId)) || (op.workspaceId && wsIds.has(op.workspaceId)),
      ),
      peerHosts: unfenced
        ? (snapshot.peerHosts ?? []).filter(
            (peer) => p.allowedPeerHostIds.length === 0 || p.allowedPeerHostIds.includes(peer.hostId),
          )
        : [],
      computerSessions: canComputer
        ? (snapshot.computerSessions ?? []).filter(
            (s) => s.agentId === p.agentId || (!!s.workspaceId && this.workspaceVisible(p, s.workspaceId)),
          )
        : [],
      ...(canComputer && computerSettings ? { computerSettings } : {}),
      terminals: canTerminal ? (snapshot.terminals ?? []).filter((t) => this.workspaceVisible(p, t.workspaceId)) : [],
      browserSessions: (snapshot.browserSessions ?? []).filter(
        (s) => s.agentId === p.agentId || (!!s.workspaceId && this.workspaceVisible(p, s.workspaceId)),
      ),
      vaultCredentials: [],
      agentProfiles: [],
      executorBindings: [],
      accountPools: [],
      specs: canSpec
        ? (snapshot.specs ?? []).filter(
            (s) =>
              (s.scope === "global" ||
                (s.workspaceId
                  ? wsIds.has(s.workspaceId)
                  : s.projectId
                    ? s.projectId === p.projectId || this.projectVisible(p, s.projectId)
                    : true)) &&
              (fence?.kind !== "spec" || !fence.specId || fence.specId === s.id),
          )
        : [],
      notifications: [],
    };
  }

  /** Filters durable SSE events strictly to resources visible to this AgentPrincipal. */
  visibleEvent(
    p: AgentPrincipal,
    event: HostEvent | StreamDelta | CompanionStreamPhase | CompanionTraceStreamEvent,
  ): boolean {
    const fence = p.scopeFence;
    const unfenced = fence === null;
    switch (event.type) {
      case "host.cursor":
      case "executors.updated":
        return true;
      case "workspace.upserted":
        return this.workspaceVisible(p, event.workspace.id);
      case "workspace.deleted":
        return true;
      case "project.upserted":
        return event.project.id === p.projectId || (!event.project.personal && this.isCrossProjectEnabled(p));
      case "project.deleted":
        return event.projectId === p.projectId || this.isCrossProjectEnabled(p);
      case "agent.upserted":
        return this.agentVisible(p, event.agent.id);
      case "turn.upserted":
        return this.agentVisible(p, event.turn.agentId);
      case "turn.usage.updated":
        return this.agentVisible(p, event.usage.agentId);
      case "item.upserted":
        return this.agentVisible(p, event.item.agentId);
      case "item.delta":
      case "item.removed":
        return this.agentVisible(p, event.agentId);
      case "assignment.upserted":
        return (
          event.assignment.coordinationId === p.rootAgentId ||
          this.agentVisible(p, event.assignment.fromAgent.agentId) ||
          (!!event.assignment.toAgent && this.agentVisible(p, event.assignment.toAgent.agentId))
        );
      case "report.created":
        return event.report.coordinationId === p.rootAgentId || this.agentVisible(p, event.report.agentId);
      case "crossQuestion.upserted":
        return (
          event.question.coordinationId === p.rootAgentId ||
          this.agentVisible(p, event.question.fromAgent.agentId) ||
          this.agentVisible(p, event.question.toAgent.agentId)
        );
      case "worktreeOp.upserted":
        return (
          (!!event.operation.sourceWorkspaceId && this.workspaceVisible(p, event.operation.sourceWorkspaceId)) ||
          (!!event.operation.workspaceId && this.workspaceVisible(p, event.operation.workspaceId))
        );
      case "schedule.upserted":
        return (
          unfenced && (event.schedule.workspaceId === null || this.workspaceVisible(p, event.schedule.workspaceId))
        );
      case "run.upserted":
        return unfenced && (event.run.workspaceId === null || this.workspaceVisible(p, event.run.workspaceId));
      case "peer.upserted":
        return unfenced && (p.allowedPeerHostIds.length === 0 || p.allowedPeerHostIds.includes(event.peer.hostId));
      case "computer.session.upserted":
        return (
          this.canObserveComputer(p) &&
          (event.session.agentId === p.agentId ||
            (!!event.session.workspaceId && this.workspaceVisible(p, event.session.workspaceId)))
        );
      case "computer.session.removed":
      case "computer.settings.upserted":
        return this.canObserveComputer(p);
      case "computer.handoff.requested":
        return this.canObserveComputer(p) && event.handoff.agentId === p.agentId;
      case "terminal.upserted":
        return this.workspaceVisible(p, event.terminal.workspaceId);
      case "terminal.removed":
        return true;
      case "browser.session.upserted":
        return (
          event.session.agentId === p.agentId ||
          (!!event.session.workspaceId && this.workspaceVisible(p, event.session.workspaceId))
        );
      case "browser.session.removed":
        return true;
      case "browser.handoff.requested":
        return event.handoff.agentId === p.agentId;
      case "spec.upserted":
        return (
          (unfenced || (fence?.kind === "spec" && (!fence.specId || fence.specId === event.spec.id))) &&
          (event.spec.scope === "global" ||
            (event.spec.workspaceId
              ? this.workspaceVisible(p, event.spec.workspaceId)
              : event.spec.projectId
                ? event.spec.projectId === p.projectId || this.projectVisible(p, event.spec.projectId)
                : true))
        );
      case "spec.removed":
        return unfenced || fence?.kind === "spec";
      default:
        return false;
    }
  }

  // ── Companion v2.0 turn token enforcement (independent from Agent access) ──

  companionWorkspaceAccessFor(
    principal: CompanionTokenPrincipal,
    workspaceId: string,
  ): CompanionWorkspaceAccess | "none" {
    const ws = this.repo.workspace(workspaceId);
    return resolveCompanionWorkspaceAccess(
      principal.workspaceGrants,
      { workspaceId, projectId: ws?.projectId ?? null },
      this.companionDefaultWorkspacePolicy(),
    );
  }

  companionProjectAccessFor(principal: CompanionTokenPrincipal, projectId: string): CompanionWorkspaceAccess | "none" {
    return resolveCompanionWorkspaceAccess(
      principal.workspaceGrants,
      { workspaceId: "", projectId },
      this.companionDefaultWorkspacePolicy(),
    );
  }

  private companionDefaultWorkspacePolicy() {
    return this.repo.companionDefaults()?.defaultWorkspacePolicy ?? "all_workspaces";
  }

  companionAgentVisible(principal: CompanionTokenPrincipal, agentId: string): boolean {
    if (principal.role !== "main") return false;
    const wsId = this.cachedAgentWorkspaceId(agentId);
    return Boolean(wsId && this.companionWorkspaceAccessFor(principal, wsId) !== "none");
  }

  companionCanWriteAgent(principal: CompanionTokenPrincipal, agentId: string): boolean {
    if (principal.role !== "main" || isCompanionPrincipalReadOnly(principal)) return false;
    const wsId = this.cachedAgentWorkspaceId(agentId);
    return Boolean(wsId && this.companionWorkspaceAccessFor(principal, wsId) === "workspace");
  }

  private companionSpecVisible(principal: CompanionTokenPrincipal, specId: string): boolean {
    if (principal.role !== "main") return false;
    const spec = this.repo.spec(specId);
    if (!spec) return false;
    if (spec.scope === "global" || !spec.workspaceId) return true;
    return this.companionWorkspaceAccessFor(principal, spec.workspaceId) !== "none";
  }

  private companionCanWriteSpec(principal: CompanionTokenPrincipal, specId: string): boolean {
    if (principal.role !== "main" || isCompanionPrincipalReadOnly(principal)) return false;
    const spec = this.repo.spec(specId);
    if (!spec) return false;
    if (!spec.workspaceId) return true;
    return this.companionWorkspaceAccessFor(principal, spec.workspaceId) === "workspace";
  }

  /** Evaluates whether a Companion turn token may execute a Command. */
  checkCompanionCommand(
    principal: CompanionTokenPrincipal,
    cmd: Command,
  ): { status: 403 | 404 | 409; code: string; message: string } | null {
    const deny = (code: string, message: string, status: 403 | 404 | 409 = 403) => ({ status, code, message });
    const readOnly = isCompanionPrincipalReadOnly(principal);
    const isMainWritable = principal.role === "main" && !readOnly;
    const matchesCompanionId = (companionId: string) => companionId === principal.companionId;

    if ("companionId" in cmd && typeof cmd.companionId === "string" && !matchesCompanionId(cmd.companionId)) {
      return deny(
        "companion_scope_forbidden",
        `Companion token is scoped to ${principal.companionId}, not ${cmd.companionId}`,
      );
    }
    if (
      "fromCompanionId" in cmd &&
      typeof cmd.fromCompanionId === "string" &&
      !matchesCompanionId(cmd.fromCompanionId)
    ) {
      return deny(
        "companion_scope_forbidden",
        `Companion token is scoped to ${principal.companionId}, not ${cmd.fromCompanionId}`,
      );
    }

    // Hard human-only redlines (never allowed for any Companion token)
    if (
      cmd.type === "agent.answer" ||
      cmd.type === "agent.goal" ||
      (cmd.type === "agent.create" && cmd.startAsGoal) ||
      (cmd.type === "agent.configure" && cmd.authBindingOverride !== undefined) ||
      cmd.type === "schedule.setExecution" ||
      cmd.type === "project.delete" ||
      cmd.type === "worktree.bootstrap.trust" ||
      cmd.type === "computer.handoff.resume" ||
      cmd.type === "computer.session.resume" ||
      cmd.type === "computer.emergencyStop" ||
      cmd.type === "computer.settings.update" ||
      cmd.type === "browser.handoff.resume" ||
      cmd.type === "spec.delete" ||
      cmd.type === "library.switchInstructionSet" ||
      cmd.type === "library.settings.update" ||
      cmd.type === "library.editBatch" ||
      cmd.type === "library.setOffHere" ||
      cmd.type === "companion.permission.answer"
    ) {
      return deny("companion_scope_forbidden", `Companion tokens cannot execute human-only command ${cmd.type}`);
    }
    if (cmd.type === "spec.update" && cmd.status === "archived") {
      return deny("companion_scope_forbidden", "Archiving Specs requires a human operator");
    }

    // Spec mutations (Main writable + workspace grant on owning workspace)
    if (cmd.type.startsWith("spec.")) {
      if (!isMainWritable)
        return deny("companion_scope_forbidden", "Spec mutations require a writable Companion Main turn");
      if ("specId" in cmd && typeof cmd.specId === "string" && !this.companionCanWriteSpec(principal, cmd.specId)) {
        return deny("companion_workspace_forbidden", `Companion lacks workspace write access for Spec ${cmd.specId}`);
      }
      if (
        cmd.type === "spec.create" &&
        cmd.workspaceId &&
        this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace"
      ) {
        return deny(
          "companion_workspace_forbidden",
          `Companion lacks workspace write access for workspace ${cmd.workspaceId}`,
        );
      }
      return null;
    }

    switch (cmd.type) {
      case "companion.publish":
        if (principal.role !== "main") {
          return deny("companion_scope_forbidden", "Only the Companion Main turn may execute companion.publish");
        }
        if (cmd.turnId && cmd.turnId !== principal.turnId) {
          return deny(
            "companion_scope_forbidden",
            `companion.publish turnId (${cmd.turnId}) does not match token turnId (${principal.turnId})`,
          );
        }
        return null;

      case "companion.turn.silence":
        if (principal.role !== "main") {
          return deny("companion_scope_forbidden", "Only the Companion Main turn may execute companion.turn.silence");
        }
        if (cmd.turnId && cmd.turnId !== principal.turnId) {
          return deny(
            "companion_scope_forbidden",
            `companion.turn.silence turnId (${cmd.turnId}) does not match token turnId (${principal.turnId})`,
          );
        }
        return null;

      case "companion.worker.start":
      case "companion.worker.send":
      case "companion.worker.stop":
      case "companion.worker.archive":
        return isMainWritable
          ? null
          : deny("companion_scope_forbidden", "Companion workers require a writable Companion Main turn");

      case "companion.worker.report":
        if (principal.role !== "worker") {
          return deny("companion_scope_forbidden", "Only a Companion Worker turn may execute companion.worker.report");
        }
        if (principal.workerId && cmd.workerId !== principal.workerId) {
          return deny("companion_scope_forbidden", "companion.worker.report workerId does not match token workerId");
        }
        return null;

      case "companion.delegate.start":
      case "companion.delegate.cancel":
      case "companion.delegate.reply":
        return isMainWritable
          ? null
          : deny("companion_scope_forbidden", "Companion delegation requires a writable Companion Main turn");

      case "companion.delegate.report":
        if (principal.role !== "delegate") {
          return deny(
            "companion_scope_forbidden",
            "Only a Companion Delegate turn may execute companion.delegate.report",
          );
        }
        if (principal.delegationId && cmd.delegationId !== principal.delegationId) {
          return deny("companion_scope_forbidden", "companion.delegate.report delegationId does not match token");
        }
        return null;

      case "companion.memory.write":
      case "companion.memory.pin":
      case "companion.memory.archive":
      case "companion.memory.delete":
      case "companion.memory.organize":
        return isMainWritable
          ? null
          : deny("companion_scope_forbidden", "Companion memory edits require a writable Main turn");

      case "companion.matter.create":
      case "companion.matter.update":
      case "companion.matter.resolve":
      case "companion.matter.archive":
      case "companion.trigger.upsert":
      case "companion.trigger.remove":
      case "companion.trigger.enable":
      case "companion.trigger.test":
      case "companion.configure":
        return isMainWritable
          ? null
          : deny("companion_scope_forbidden", "Companion management requires a writable Main turn");

      case "schedule.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Scheduling requires a writable Companion Main turn");
        }
        if (cmd.workspaceId && this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "schedule.update":
      case "schedule.enable":
      case "schedule.remove":
      case "schedule.run": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Scheduling requires a writable Companion Main turn");
        }
        const wsId = this.scheduleWorkspaceId(cmd.scheduleId);
        if (wsId && this.companionWorkspaceAccessFor(principal, wsId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${wsId}`);
        }
        return null;
      }

      case "agent.create": {
        if (cmd.authBindingOverride !== undefined) return deny("human_only", "Account bindings require the operator");
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Spawning agents requires a writable Companion Main turn");
        }
        if (this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "agent.send":
      case "agent.stop":
      case "agent.archive":
      case "agent.rename":
      case "agent.configure":
      case "agent.compact":
      case "agent.review":
      case "agent.followUp.edit":
      case "agent.followUp.move":
      case "agent.followUp.withdraw":
      case "agent.followUp.continue":
      case "agent.followUp.pause":
      case "agent.followUp.steer": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Controlling agents requires a writable Companion Main turn");
        }
        if (!this.companionCanWriteAgent(principal, cmd.agentId)) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on agent ${cmd.agentId}`,
          );
        }
        return null;
      }

      case "agent.delegate": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Delegating agents requires a writable Companion Main turn");
        }
        if (cmd.targetHostId && cmd.targetHostId !== this.hostId && !principal.allowCrossHostDelegation) {
          return deny("companion_scope_forbidden", "Cross-Host delegation is disabled for this Companion");
        }
        if (cmd.fromAgentId && !this.companionCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on agent ${cmd.fromAgentId}`,
          );
        }
        const isRemoteTarget = Boolean(cmd.targetHostId && cmd.targetHostId !== this.hostId);
        if (
          !isRemoteTarget &&
          cmd.targetWorkspaceId &&
          this.companionWorkspaceAccessFor(principal, cmd.targetWorkspaceId) !== "workspace"
        ) {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.targetWorkspaceId}`);
        }
        if (
          !isRemoteTarget &&
          cmd.createWorktree?.sourceWorkspaceId &&
          this.companionWorkspaceAccessFor(principal, cmd.createWorktree.sourceWorkspaceId) !== "workspace"
        ) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace access on ${cmd.createWorktree.sourceWorkspaceId}`,
          );
        }
        return null;
      }

      case "assignment.apply": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Orchestration DAGs require a writable Companion Main turn");
        }
        if (cmd.fromAgentId && !this.companionCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on agent ${cmd.fromAgentId}`,
          );
        }
        for (const node of cmd.nodes) {
          if (node.targetHostId && node.targetHostId !== this.hostId && !principal.allowCrossHostDelegation) {
            return deny("companion_scope_forbidden", "Cross-Host delegation is disabled for this Companion");
          }
          const nodeIsRemote = Boolean(node.targetHostId && node.targetHostId !== this.hostId);
          if (
            !nodeIsRemote &&
            node.targetWorkspaceId &&
            this.companionWorkspaceAccessFor(principal, node.targetWorkspaceId) !== "workspace"
          ) {
            return deny(
              "companion_workspace_forbidden",
              `Companion lacks workspace access on ${node.targetWorkspaceId}`,
            );
          }
          if (
            !nodeIsRemote &&
            node.createWorktree?.sourceWorkspaceId &&
            this.companionWorkspaceAccessFor(principal, node.createWorktree.sourceWorkspaceId) !== "workspace"
          ) {
            return deny(
              "companion_workspace_forbidden",
              `Companion lacks workspace access on ${node.createWorktree.sourceWorkspaceId}`,
            );
          }
        }
        return null;
      }

      case "assignment.launchGraph": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Launching task graphs requires a writable Companion Main turn");
        }
        const nodes = this.repo.assignmentsByCoordination(cmd.coordinationId);
        if (nodes.some((n) => n.status === "pending_gate" && (n.gate === "human" || n.graphConfirmGate))) {
          return deny("human_only", "Confirming and launching a human-gated task graph requires a human operator");
        }
        return null;
      }

      case "assignment.approve":
      case "assignment.cancel":
      case "assignment.update":
      case "assignment.retry":
      case "assignment.reconcile": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Managing assignments requires a writable Companion Main turn");
        }
        const assignment = this.repo.assignment(cmd.assignmentId);
        if (
          !assignment ||
          (!this.companionCanWriteAgent(principal, assignment.fromAgent.agentId) &&
            !(assignment.toAgent && this.companionCanWriteAgent(principal, assignment.toAgent.agentId)))
        ) {
          return deny(
            "companion_workspace_forbidden",
            "Assignment is outside this Companion's writable workspace scope",
          );
        }
        if (cmd.type === "assignment.approve" && assignment.gate === "human") {
          return deny("human_only", "Approving a human-gated assignment requires a human operator");
        }
        return null;
      }

      case "agent.ask": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Cross-agent questions require a writable Companion Main turn");
        }
        if (cmd.fromAgentId && !this.companionCanWriteAgent(principal, cmd.fromAgentId)) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on agent ${cmd.fromAgentId}`,
          );
        }
        if (!this.companionCanWriteAgent(principal, cmd.toAgentId)) {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on agent ${cmd.toAgentId}`,
          );
        }
        return null;
      }

      case "agent.reply": {
        if (!isMainWritable) {
          return deny(
            "agent_scope_forbidden",
            "Replying to cross-agent questions requires a writable Companion Main turn",
          );
        }
        const q = this.repo.crossQuestion(cmd.questionId);
        if (
          !q ||
          (!this.companionCanWriteAgent(principal, q.toAgent.agentId) &&
            !this.companionCanWriteAgent(principal, q.fromAgent.agentId))
        ) {
          return deny(
            "companion_workspace_forbidden",
            "Cross-agent question is outside this Companion's writable scope",
          );
        }
        return null;
      }

      case "browser.session.open": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Opening Browser sessions requires a writable Companion Main turn");
        }
        if (cmd.workspaceId && this.companionWorkspaceAccessFor(principal, cmd.workspaceId) === "none") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "browser.session.close":
      case "browser.session.update":
      case "browser.handoff.request":
      case "browser.handoff.cancel": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Managing Browser sessions requires a writable Companion Main turn");
        }
        const session = this.repo.browserSession(cmd.sessionId);
        const companionActorId = `companion:${principal.companionId}`;
        if (
          session &&
          session.agentId !== companionActorId &&
          (!session.workspaceId || this.companionWorkspaceAccessFor(principal, session.workspaceId) === "none")
        ) {
          return deny("companion_scope_forbidden", "Browser session is outside this Companion's scope");
        }
        return null;
      }

      case "computer.session.open": {
        if (!this.computerEnabled || !isMainWritable || !principal.computerScope) {
          return deny(
            "companion_scope_forbidden",
            "Computer control requires a writable Companion Main turn with Computer access",
          );
        }
        if (cmd.isolationMode === "allow_foreground" && principal.computerScope.isolationMode !== "allow_foreground") {
          return deny(
            "companion_scope_forbidden",
            "Foreground Computer mode is not permitted by this Companion's Computer scope",
          );
        }
        if (cmd.workspaceId && this.companionWorkspaceAccessFor(principal, cmd.workspaceId) === "none") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "computer.session.close":
      case "computer.session.update":
      case "computer.handoff.request":
      case "computer.handoff.cancel": {
        if (!this.computerEnabled || !isMainWritable || !principal.computerScope) {
          return deny(
            "companion_scope_forbidden",
            "Computer control requires a writable Companion Main turn with Computer access",
          );
        }
        const session = this.repo.computerSession(cmd.sessionId);
        const companionActorId = `companion:${principal.companionId}`;
        if (
          session &&
          session.agentId !== companionActorId &&
          (!session.workspaceId || this.companionWorkspaceAccessFor(principal, session.workspaceId) === "none")
        ) {
          return deny("companion_scope_forbidden", "Computer session is outside this Companion's scope");
        }
        return null;
      }

      case "project.create": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Creating projects requires a writable Companion Main turn");
        }
        if (this.companionDefaultWorkspacePolicy() !== "all_workspaces") {
          return deny(
            "companion_workspace_forbidden",
            "Creating projects requires Companion default workspace access set to all workspaces",
          );
        }
        return null;
      }

      case "project.rename":
      case "project.setGroupKey":
      case "project.setAvatar": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Project management requires a writable Companion Main turn");
        }
        if (this.cachedProjectPersonal(cmd.projectId) === true) {
          return deny("companion_scope_forbidden", "Modifying the Personal project requires a human operator");
        }
        if (this.companionProjectAccessFor(principal, cmd.projectId) !== "workspace") {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on project ${cmd.projectId}`,
          );
        }
        return null;
      }

      case "workspace.add":
      case "workspace.addBatch":
      case "workspace.create": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Registering workspaces requires a writable Companion Main turn");
        }
        if (cmd.projectId === null) {
          if (this.companionDefaultWorkspacePolicy() !== "all_workspaces") {
            return deny(
              "companion_workspace_forbidden",
              "Creating a new project via workspace registration requires Companion default workspace access set to all workspaces",
            );
          }
          return null;
        }
        if (this.cachedProjectPersonal(cmd.projectId) === true) {
          return deny("companion_scope_forbidden", "Cannot attach workspaces into the Personal project");
        }
        if (this.companionProjectAccessFor(principal, cmd.projectId) !== "workspace") {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on project ${cmd.projectId}`,
          );
        }
        return null;
      }

      case "workspace.reconcile": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Registering workspaces requires a writable Companion Main turn");
        }
        const op = this.repo.worktreeOp(cmd.operationId);
        if (op?.workspaceId && this.companionWorkspaceAccessFor(principal, op.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${op.workspaceId}`);
        }
        return null;
      }

      case "workspace.rename":
      case "workspace.setAvatar":
      case "workspace.archive": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Workspace management requires a writable Companion Main turn");
        }
        if (this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "workspace.move": {
        if (!isMainWritable) {
          return deny("companion_scope_forbidden", "Workspace management requires a writable Companion Main turn");
        }
        if (this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        if (this.cachedProjectPersonal(cmd.projectId) === true) {
          return deny("companion_scope_forbidden", "Cannot move workspaces into the Personal project");
        }
        if (this.companionProjectAccessFor(principal, cmd.projectId) !== "workspace") {
          return deny(
            "companion_workspace_forbidden",
            `Companion lacks workspace write access on project ${cmd.projectId}`,
          );
        }
        return null;
      }

      case "worktree.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Companion Main turn");
        }
        if (this.companionWorkspaceAccessFor(principal, cmd.sourceWorkspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.sourceWorkspaceId}`);
        }
        return null;
      }

      case "worktree.remove":
      case "worktree.sync":
      case "git.fetch":
      case "git.push":
      case "git.pr.create": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Companion Main turn");
        }
        if (this.companionWorkspaceAccessFor(principal, cmd.workspaceId) !== "workspace") {
          return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${cmd.workspaceId}`);
        }
        return null;
      }

      case "worktree.merge": {
        if (!isMainWritable) {
          return deny("agent_scope_forbidden", "Worktree management requires a writable Companion Main turn");
        }
        for (const wsId of [cmd.sourceWorkspaceId, cmd.targetWorkspaceId]) {
          if (this.companionWorkspaceAccessFor(principal, wsId) !== "workspace") {
            return deny("companion_workspace_forbidden", `Companion lacks workspace access on ${wsId}`);
          }
        }
        return null;
      }

      default:
        return deny(
          "companion_scope_forbidden",
          `Companion token is not authorized to execute command ${(cmd as { type: string }).type}`,
        );
    }
  }

  /** Evaluates whether an HTTP route is permitted for a Companion turn token. */
  allowsCompanionRoute(principal: CompanionTokenPrincipal, method: string, path: string): boolean {
    const readOnly = isCompanionPrincipalReadOnly(principal);
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !readOnly;
    if (
      path === Routes.context ||
      path === Routes.capacity ||
      path === Routes.skills ||
      path.startsWith(`${Routes.skills}/`) ||
      path === Routes.profiles ||
      path.startsWith(`${Routes.profiles}/`) ||
      path === Routes.suites ||
      path.startsWith(`${Routes.suites}/`)
    ) {
      return true;
    }
    if (path === Routes.commands && method === "POST") return true;
    if (path === Routes.events && method === "GET") return true;
    if ((path === Routes.snapshot || path === Routes.executorModels) && method === "GET") return true;
    if (path.startsWith("/api/receipts/") && method === "GET") return true;
    if (
      path === "/api/companions" ||
      path === "/api/companions/defaults" ||
      path === "/api/companions/delegation-targets"
    ) {
      return method === "GET";
    }

    const companionMatch = /^\/api\/companions\/([^/]+)(?:\/(.*))?$/.exec(path);
    if (companionMatch) {
      const targetCompanionId = decodeURIComponent(companionMatch[1] ?? "");
      if (targetCompanionId !== principal.companionId) return false;
      const sub = companionMatch[2] ?? "";
      if (method === "GET") {
        if (
          principal.role === "delegate" &&
          (sub.startsWith("messages") ||
            sub.startsWith("memory") ||
            sub.startsWith("triggers") ||
            sub.startsWith("files") ||
            sub.startsWith("workers") ||
            sub.startsWith("turns") ||
            sub.startsWith("matters") ||
            sub.startsWith("compactions") ||
            sub.startsWith("notifications"))
        ) {
          return false;
        }
        return true;
      }
      if (method === "DELETE" && sub.startsWith("memory/")) {
        return isMainWritable;
      }
      if (method === "POST" && sub === "genui") {
        return isMain;
      }
      if (method === "POST" && sub === "avatar") {
        return isMainWritable;
      }
      if (method === "POST" && /^triggers\/[^/]+\/(test|preview)$/.test(sub)) {
        return isMainWritable;
      }
      return false;
    }

    const wsMatch =
      /^\/api\/workspaces\/([^/]+)\/(files(\/(create|rename))?|file|tree|changes|diff|worktrees|terminals)$/.exec(path);
    if (wsMatch) {
      const workspaceId = decodeURIComponent(wsMatch[1] ?? "");
      const sub = wsMatch[2] ?? "";
      const specId = parseSpecFsWorkspaceId(workspaceId);
      if (specId) {
        if (method === "GET") return this.companionSpecVisible(principal, specId);
        return this.companionCanWriteSpec(principal, specId);
      }
      const access = this.companionWorkspaceAccessFor(principal, workspaceId);
      if (access === "none" || principal.role === "delegate") return false;
      if (sub === "terminals") {
        return isMainWritable && access === "workspace";
      }
      if (method === "GET") return true;
      return isMainWritable && access === "workspace";
    }

    if (path.startsWith("/api/terminals/")) {
      return isMainWritable;
    }
    if (/^\/api\/genui\/[^/]+$/.test(path) && method === "GET") {
      return true;
    }
    if (path === Routes.workspaceLocate && method === "GET") {
      return principal.role !== "delegate";
    }
    if (
      (path.startsWith("/api/agents/") ||
        path.startsWith("/api/orchestration/") ||
        path.startsWith("/api/graph/") ||
        path === Routes.searchAgents) &&
      method === "GET"
    ) {
      return isMain;
    }
    if (path.startsWith("/api/history/") && method === "GET") {
      if (path === "/api/history/status" || path.startsWith("/api/history/native/")) return false;
      return isMain;
    }
    if ((path === "/api/specs" || path.startsWith("/api/specs/")) && method === "GET") {
      return isMain;
    }
    if (path.startsWith("/api/browser/")) {
      if (!isMain) return false;
      if (/^\/api\/browser\/sessions\/[^/]+\/(sync|handoff\/resume)$/.test(path)) return false;
      if (method === "GET") return true;
      if (method === "POST" && /^\/api\/browser\/sessions\/[^/]+\/(snapshot|wait)$/.test(path)) return true;
      return isMainWritable;
    }
    if (path.startsWith("/api/computer/")) {
      if (!this.computerEnabled || !isMainWritable || !principal.computerScope) return false;
      if (
        path === "/api/computer/settings" ||
        (path === "/api/computer/live-credentials" && method !== "GET") ||
        path === "/api/computer/reconnect" ||
        path === "/api/computer/emergency-stop" ||
        /^\/api\/computer\/sessions\/[^/]+\/(resume|handoff\/resume)$/.test(path) ||
        (method === "POST" && /^\/api\/computer\/sessions\/[^/]+\/clipboard$/.test(path))
      ) {
        return false;
      }
      return true;
    }
    return false;
  }

  scopeSnapshotForCompanion(principal: CompanionTokenPrincipal, snapshot: Snapshot): Snapshot {
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !isCompanionPrincipalReadOnly(principal);
    const companionActorId = `companion:${principal.companionId}`;
    const visibleWorkspaces =
      principal.role === "delegate"
        ? []
        : snapshot.workspaces.filter(
            (ws) =>
              resolveCompanionWorkspaceAccess(
                principal.workspaceGrants,
                { workspaceId: ws.id, projectId: ws.projectId },
                snapshot.companionDefaults?.defaultWorkspacePolicy ?? "all_workspaces",
              ) !== "none",
          );
    const wsIds = new Set(visibleWorkspaces.map((w) => w.id));
    const projectIds = new Set(visibleWorkspaces.map((w) => w.projectId));
    const agents = isMain ? snapshot.agents.filter((a) => wsIds.has(a.workspaceId)).map(agentWithoutAccounts) : [];
    const agentIds = new Set(agents.map((a) => a.id));
    const canComputer = this.computerEnabled && isMainWritable && Boolean(principal.computerScope);
    const { computerSettings, ...rest } = snapshot;
    return {
      ...rest,
      ...(canComputer && computerSettings ? { computerSettings } : {}),
      executors: snapshot.executors.map(executorForAgent),
      workspaces: visibleWorkspaces,
      projects: snapshot.projects.filter(
        (p) =>
          projectIds.has(p.id) || (isMain && !p.personal && this.companionProjectAccessFor(principal, p.id) !== "none"),
      ),
      agents,
      ...(snapshot.pendingPreviews
        ? {
            pendingPreviews: isMain
              ? Object.fromEntries(Object.entries(snapshot.pendingPreviews).filter(([id]) => agentIds.has(id)))
              : {},
          }
        : {}),
      assignments: isMain
        ? (snapshot.assignments ?? []).filter(
            (a) => agentIds.has(a.fromAgent.agentId) || (!!a.toAgent && agentIds.has(a.toAgent.agentId)),
          )
        : [],
      reports: isMain
        ? visibleReports(snapshot.reports ?? [], (id) => agentIds.has(id) || this.companionAgentVisible(principal, id))
        : [],
      crossQuestions: isMain
        ? (snapshot.crossQuestions ?? []).filter(
            (q) => agentIds.has(q.fromAgent.agentId) || agentIds.has(q.toAgent.agentId),
          )
        : [],
      worktreeOps: isMain
        ? (snapshot.worktreeOps ?? []).filter(
            (op) =>
              (op.sourceWorkspaceId && wsIds.has(op.sourceWorkspaceId)) ||
              (op.workspaceId && wsIds.has(op.workspaceId)),
          )
        : [],
      specs: isMain ? (snapshot.specs ?? []).filter((s) => this.companionSpecVisible(principal, s.id)) : [],
      terminals: isMain ? (snapshot.terminals ?? []).filter((t) => wsIds.has(t.workspaceId)) : [],
      browserSessions: isMain
        ? (snapshot.browserSessions ?? []).filter(
            (s) => s.agentId === companionActorId || (!!s.workspaceId && wsIds.has(s.workspaceId)),
          )
        : [],
      computerSessions: canComputer
        ? (snapshot.computerSessions ?? []).filter(
            (s) => s.agentId === companionActorId || (!!s.workspaceId && wsIds.has(s.workspaceId)),
          )
        : [],
      peerHosts: isMain && principal.allowCrossHostDelegation ? (snapshot.peerHosts ?? []) : [],
      library: isMain ? scopedLibrary(snapshot.library, wsIds) : [],
      schedules: isMain
        ? (snapshot.schedules ?? []).filter((s) => s.workspaceId === null || wsIds.has(s.workspaceId))
        : [],
      runs: isMain ? (snapshot.runs ?? []).filter((r) => r.workspaceId === null || wsIds.has(r.workspaceId)) : [],
      companionDefaults: snapshot.companionDefaults,
      companions: (snapshot.companions ?? []).filter((p) => p.companionId === principal.companionId),
      primaryCompanionId: snapshot.primaryCompanionId,
      vaultCredentials: [],
      agentProfiles: [],
      executorBindings: [],
      accountPools: [],
      notifications: [],
      userPreferences: null,
    };
  }

  visibleEventForCompanion(
    principal: CompanionTokenPrincipal,
    event: HostEvent | StreamDelta | CompanionStreamPhase | CompanionTraceStreamEvent,
  ): boolean {
    const isMain = principal.role === "main";
    const isMainWritable = isMain && !isCompanionPrincipalReadOnly(principal);
    const companionActorId = `companion:${principal.companionId}`;
    switch (event.type) {
      case "host.cursor":
      case "executors.updated":
      case "companion.defaults.updated":
        return true;
      case "companion.upserted":
        return event.companion.companionId === principal.companionId;
      case "companion.removed":
        return event.companionId === principal.companionId;
      case "companion.message.upserted":
        return event.message.companionId === principal.companionId;
      case "companion.message.removed":
        return event.companionId === principal.companionId;
      case "companion.turn.upserted":
        return event.turn.companionId === principal.companionId;
      case "companion.permission.upserted":
        return event.permission.companionId === principal.companionId;
      case "companion.permission.resolved":
        return event.companionId === principal.companionId;
      case "companion.worker.upserted":
        return event.worker.companionId === principal.companionId;
      case "companion.matter.upserted":
        return event.matter.companionId === principal.companionId;
      case "companion.trigger.upserted":
        return event.trigger.companionId === principal.companionId;
      case "companion.triggerRun.created":
        return event.run.companionId === principal.companionId;
      case "companion.delegation.upserted":
        return (
          event.delegation.fromCompanion.companionId === principal.companionId ||
          event.delegation.toCompanion.companionId === principal.companionId
        );
      case "companion.memory.run.upserted":
        return event.run.companionId === principal.companionId;
      case "companion.memory.updated":
        return event.companionId === principal.companionId;
      case "companion.notification.delivered":
        return event.delivery.companionId === principal.companionId;
      case "companion.phase":
      case "companion.trace.entry":
        return event.companionId === principal.companionId;
      case "workspace.upserted":
        return (
          principal.role !== "delegate" && this.companionWorkspaceAccessFor(principal, event.workspace.id) !== "none"
        );
      case "workspace.deleted":
        return principal.role !== "delegate";
      case "project.upserted":
        return (
          isMain && !event.project.personal && this.companionProjectAccessFor(principal, event.project.id) !== "none"
        );
      case "project.deleted":
        return isMain;
      case "agent.upserted":
        return isMain && this.companionWorkspaceAccessFor(principal, event.agent.workspaceId) !== "none";
      case "turn.upserted":
        return this.companionAgentVisible(principal, event.turn.agentId);
      case "turn.usage.updated":
        return this.companionAgentVisible(principal, event.usage.agentId);
      case "item.upserted":
        return this.companionAgentVisible(principal, event.item.agentId);
      case "item.delta":
      case "item.removed":
        return this.companionAgentVisible(principal, event.agentId);
      case "assignment.upserted":
        return (
          this.companionAgentVisible(principal, event.assignment.fromAgent.agentId) ||
          Boolean(event.assignment.toAgent && this.companionAgentVisible(principal, event.assignment.toAgent.agentId))
        );
      case "report.created":
        return this.companionAgentVisible(principal, event.report.agentId);
      case "crossQuestion.upserted":
        return (
          this.companionAgentVisible(principal, event.question.fromAgent.agentId) ||
          this.companionAgentVisible(principal, event.question.toAgent.agentId)
        );
      case "worktreeOp.upserted":
        return (
          isMain &&
          Boolean(
            (event.operation.workspaceId &&
              this.companionWorkspaceAccessFor(principal, event.operation.workspaceId) !== "none") ||
              (event.operation.sourceWorkspaceId &&
                this.companionWorkspaceAccessFor(principal, event.operation.sourceWorkspaceId) !== "none"),
          )
        );
      case "spec.upserted":
        return this.companionSpecVisible(principal, event.spec.id);
      case "spec.removed":
        return isMain;
      case "terminal.upserted":
        return isMain && this.companionWorkspaceAccessFor(principal, event.terminal.workspaceId) !== "none";
      case "terminal.removed":
        return isMain;
      case "browser.session.upserted":
        return (
          isMain &&
          (event.session.agentId === companionActorId ||
            (!!event.session.workspaceId &&
              this.companionWorkspaceAccessFor(principal, event.session.workspaceId) !== "none"))
        );
      case "browser.session.removed":
        return isMain;
      case "browser.handoff.requested":
        return isMain && event.handoff.agentId === companionActorId;
      case "computer.session.upserted":
        return (
          this.computerEnabled &&
          isMainWritable &&
          Boolean(principal.computerScope) &&
          (event.session.agentId === companionActorId ||
            (!!event.session.workspaceId &&
              this.companionWorkspaceAccessFor(principal, event.session.workspaceId) !== "none"))
        );
      case "computer.session.removed":
        return this.computerEnabled && isMainWritable && Boolean(principal.computerScope);
      case "computer.handoff.requested":
        return (
          this.computerEnabled &&
          isMainWritable &&
          Boolean(principal.computerScope) &&
          event.handoff.agentId === companionActorId
        );
      case "schedule.upserted":
        return (
          isMain &&
          (event.schedule.workspaceId === null ||
            this.companionWorkspaceAccessFor(principal, event.schedule.workspaceId) !== "none")
        );
      case "run.upserted":
        return (
          isMain &&
          (event.run.workspaceId === null ||
            this.companionWorkspaceAccessFor(principal, event.run.workspaceId) !== "none")
        );
      default:
        return false;
    }
  }

  /** Builds the compact ActorContext returned by `GET /api/context`. */
  buildActorContext(options: {
    kind: ActorContext["actor"]["kind"];
    authorityId: string;
    agentPrincipal?: AgentPrincipal | null;
    companionPrincipal?: CompanionTokenPrincipal | null;
    deviceGrant?: DeviceGrant | null;
    hostVersion: string;
    dataEpoch: string;
    instanceId: string;
  }): ActorContext {
    const { kind, authorityId, agentPrincipal, companionPrincipal, deviceGrant, hostVersion, dataEpoch, instanceId } =
      options;
    const actorAgent = agentPrincipal ? this.repo.agent(agentPrincipal.agentId) : null;
    const workspace = agentPrincipal ? this.repo.workspace(agentPrincipal.workspaceId) : null;
    const peers = this.repo.peerHosts();
    const visiblePeers = agentPrincipal
      ? agentPrincipal.scopeFence === null
        ? peers.filter(
            (peer) =>
              agentPrincipal.allowedPeerHostIds.length === 0 || agentPrincipal.allowedPeerHostIds.includes(peer.hostId),
          )
        : []
      : kind === "local-operator" || kind === "browser"
        ? peers
        : [];

    const allWorkspaces = workspace || companionPrincipal ? this.repo.workspaces() : [];
    const workspaceProject = workspace ? this.repo.project(workspace.projectId) : null;
    const companionVisibleWorkspaces =
      companionPrincipal && companionPrincipal.role !== "delegate"
        ? allWorkspaces.filter((w) => this.companionWorkspaceAccessFor(companionPrincipal, w.id) !== "none")
        : [];
    const companionVisibleWsIds = new Set(companionVisibleWorkspaces.map((w) => w.id));
    const visibleWorkspaceIds = agentPrincipal
      ? allWorkspaces.filter((w) => this.workspaceVisible(agentPrincipal, w.id)).map((w) => w.id)
      : companionPrincipal
        ? [...companionVisibleWsIds]
        : null;
    const allProjects = agentPrincipal || companionPrincipal ? this.repo.projects() : [];
    const companionVisibleProjectIds = new Set(companionVisibleWorkspaces.map((w) => w.projectId));
    const visibleProjectIds = agentPrincipal
      ? allProjects.filter((proj) => this.projectVisible(agentPrincipal, proj.id)).map((proj) => proj.id)
      : companionPrincipal
        ? allProjects
            .filter(
              (proj) =>
                companionVisibleProjectIds.has(proj.id) ||
                (companionPrincipal.role === "main" &&
                  !proj.personal &&
                  this.companionProjectAccessFor(companionPrincipal, proj.id) !== "none"),
            )
            .map((proj) => proj.id)
        : null;

    const workspaceSummary = workspace
      ? (() => {
          const gitCommonDir = workspace.git?.gitCommonDir ?? null;
          const siblingWorktreeCount = gitCommonDir
            ? allWorkspaces.filter((w) => w.id !== workspace.id && !w.archived && w.git?.gitCommonDir === gitCommonDir)
                .length
            : 0;
          const projectWorkspaceCount = allWorkspaces.filter(
            (w) => !w.archived && w.projectId === workspace.projectId,
          ).length;
          const { depth: worktreeDepth } = computeWorktreeDepth(workspace, allWorkspaces);
          return {
            name: workspace.name,
            path: workspace.path,
            branch: workspace.branch ?? null,
            isGit: Boolean(workspace.git),
            isPrimary: Boolean(workspace.primary),
            isWorktree: Boolean(workspace.worktree),
            worktreeDepth,
            originWorkspaceId: workspace.originWorkspaceId ?? null,
            baseRef: workspace.baseRef ?? null,
            projectName: workspaceProject && !workspaceProject.personal ? workspaceProject.name : null,
            siblingWorktreeCount,
            projectWorkspaceCount,
            peersCount: visiblePeers.filter((peer) => peer.enabled).length,
          };
        })()
      : null;

    const fence = agentPrincipal?.scopeFence ?? null;

    return {
      actor: {
        kind,
        authorityId,
        agentId: agentPrincipal?.agentId ?? null,
        deviceGrantId: deviceGrant?.id ?? null,
        ...(actorAgent
          ? {
              executor: actorAgent.executor,
              model: actorAgent.model,
              effort: actorAgent.effort,
              fast: actorAgent.fast ?? null,
              permissionMode: actorAgent.permissionMode,
              profile: actorAgent.profile ?? null,
              suite: actorAgent.suite ?? null,
            }
          : {}),
        ...(companionPrincipal
          ? {
              companionId: companionPrincipal.companionId,
              turnId: companionPrincipal.turnId,
              companionRole: companionPrincipal.role,
            }
          : {}),
      },
      host: {
        id: this.hostId,
        dataEpoch,
        instanceId,
        name: this.hostName,
        version: hostVersion,
        kind: "local",
      },
      scope: {
        projectId: workspace?.projectId ?? agentPrincipal?.projectId ?? null,
        workspaceId: workspace?.id ?? agentPrincipal?.workspaceId ?? null,
        repoKey: workspace?.git?.repoKey ?? null,
        ...(agentPrincipal
          ? { readOnly: agentPrincipal.readOnly }
          : companionPrincipal
            ? { readOnly: isCompanionPrincipalReadOnly(companionPrincipal) }
            : {}),
        allowedWorkspaceIds: agentPrincipal
          ? visibleWorkspaceIds
          : companionPrincipal
            ? visibleWorkspaceIds
            : deviceGrant
              ? deviceGrant.scope === "selected_workspaces"
                ? deviceGrant.workspaceIds
                : null
              : null,
        allowedProjectIds: visibleProjectIds,
        projectScope: agentPrincipal ? this.projectScope : null,
        allowedPeerHostIds: agentPrincipal ? [...agentPrincipal.allowedPeerHostIds] : null,
        capabilities: agentPrincipal
          ? [agentPrincipal.readOnly ? "read-only" : "workspace"]
          : companionPrincipal
            ? [isCompanionPrincipalReadOnly(companionPrincipal) ? "read-only" : companionPrincipal.role]
            : deviceGrant
              ? deviceGrant.capabilities
              : ["*"],
        depth: agentPrincipal ? agentPrincipal.depth : null,
        scopeFence: fence,
        computerScope: this.computerEnabled ? (companionPrincipal?.computerScope ?? null) : null,
        specId: fence?.kind === "spec" ? (fence.specId ?? null) : null,
      },
      runtimeSurfaces: (() => {
        const companionIsMain = companionPrincipal?.role === "main";
        const companionActorId = companionPrincipal ? `companion:${companionPrincipal.companionId}` : null;
        const canSeeTerminals = agentPrincipal
          ? true
          : companionPrincipal
            ? companionIsMain
            : deviceGrant
              ? deviceGrant.capabilities.includes("read")
              : true;
        const canSeeBrowsers = agentPrincipal
          ? true
          : companionPrincipal
            ? companionIsMain
            : deviceGrant
              ? deviceGrant.capabilities.includes("read")
              : true;
        const canSeeComputers = agentPrincipal
          ? this.canObserveComputer(agentPrincipal)
          : companionPrincipal
            ? this.computerEnabled &&
              companionIsMain &&
              !isCompanionPrincipalReadOnly(companionPrincipal) &&
              Boolean(companionPrincipal.computerScope)
            : deviceGrant
              ? deviceGrant.capabilities.includes("computer")
              : true;
        const terminals = canSeeTerminals
          ? this.listTerminalsFn()
              .filter((t) =>
                agentPrincipal
                  ? this.workspaceVisible(agentPrincipal, t.workspaceId)
                  : companionPrincipal
                    ? companionVisibleWsIds.has(t.workspaceId)
                    : deviceGrant
                      ? deviceGrant.scope !== "selected_workspaces" || deviceGrant.workspaceIds.includes(t.workspaceId)
                      : true,
              )
              .slice(0, 32)
              .map((t) => ({
                id: t.id,
                workspaceId: t.workspaceId,
                name: t.name ?? null,
                title: t.customTitle || t.oscTitle || t.title,
                running: t.running,
                exitCode: t.exitCode,
                ownerKind: t.ownerKind ?? "user",
                agentId: t.agentId ?? null,
                cwd: t.cwd ?? null,
                lastActivityAt: t.lastActivityAt ?? null,
              }))
          : [];
        const browsers = canSeeBrowsers
          ? this.repo
              .browserSessions()
              .filter((b) =>
                agentPrincipal
                  ? b.agentId === agentPrincipal.agentId ||
                    (!!b.workspaceId && this.workspaceVisible(agentPrincipal, b.workspaceId))
                  : companionPrincipal
                    ? b.agentId === companionActorId || (!!b.workspaceId && companionVisibleWsIds.has(b.workspaceId))
                    : deviceGrant
                      ? !b.workspaceId ||
                        deviceGrant.scope !== "selected_workspaces" ||
                        deviceGrant.workspaceIds.includes(b.workspaceId)
                      : true,
              )
              .slice(0, 32)
              .map((b) => ({
                id: b.id,
                workspaceId: b.workspaceId,
                name: b.name ?? null,
                url: b.url,
                title: b.customTitle || b.title,
                state: b.state,
                ownerKind: b.ownerKind ?? "user",
                agentId: b.agentId ?? null,
                profileId: b.profileId,
                consoleErrorCount: b.consoleErrorCount ?? 0,
                networkErrorCount: b.networkErrorCount ?? 0,
                handoffStatus: b.handoff?.status ?? null,
              }))
          : [];
        const computers = canSeeComputers
          ? this.repo
              .computerSessions()
              .filter(
                (c) =>
                  c.state !== "closed" &&
                  (agentPrincipal
                    ? c.agentId === agentPrincipal.agentId ||
                      (!!c.workspaceId && this.workspaceVisible(agentPrincipal, c.workspaceId))
                    : companionPrincipal
                      ? c.agentId === companionActorId || (!!c.workspaceId && companionVisibleWsIds.has(c.workspaceId))
                      : deviceGrant
                        ? !c.workspaceId ||
                          deviceGrant.scope !== "selected_workspaces" ||
                          deviceGrant.workspaceIds.includes(c.workspaceId)
                        : true),
              )
              .slice(0, 32)
              .map((c) => ({
                id: c.id,
                workspaceId: c.workspaceId,
                name: c.name ?? null,
                targetId: c.targetId,
                targetLabel: c.customTitle || c.target.label,
                targetKind: c.target.kind,
                state: c.state,
                ownerKind: c.ownerKind ?? "user",
                agentId: c.agentId ?? null,
                handoffStatus: c.handoff?.status ?? null,
              }))
          : [];
        return { terminals, browsers, computers };
      })(),
      workspaceSummary,
      peers: visiblePeers,
    };
  }
}
