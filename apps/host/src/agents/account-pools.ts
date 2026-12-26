// Host-authoritative Account Pool management, sticky selection, persistent cooldown tracking,
// and TTL-cached member probing across isolated profiles, native default, and Vault API key fallbacks.
import { isDeepStrictEqual } from "node:util";
import type {
  AccountPool,
  AccountPoolCreateInput,
  AccountPoolMember,
  AccountPoolMemberHealth,
  AccountPoolMemberTarget,
  AccountPoolUpdateInput,
  AgentPoolLease,
  RateLimitSummary,
} from "@ramulus/core";
import type { Executors } from "../application/agents/executors.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import type { ProfileService } from "./profiles.ts";
import { accountCommandEnv } from "./profiles.ts";

export class AccountPoolError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  constructor(status: 400 | 404 | 409, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const BACKOFF_COOLDOWN_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
const PROBE_POOL_TTL_MS = 15_000;

export function accountPoolMemberTargetKey(target: AccountPoolMemberTarget): string {
  switch (target.kind) {
    case "isolated_profile":
      return `profile:${target.profileId}`;
    case "host_credential":
      return `cred:${target.credentialId}`;
    case "native_default":
      return "native_default";
  }
}

export type PoolSelectionResult =
  | {
      kind: "selected";
      pool: AccountPool;
      member: AccountPoolMember;
      targetKey: string;
      label: string;
      sticky: boolean;
    }
  | {
      kind: "exhausted";
      pool: AccountPool;
      earliestRecoveryAt: number | null;
      earliestMemberLabel: string | null;
    };

export interface AccountPoolServiceDeps {
  repo: Repo;
  profiles: ProfileService;
  vault: SecretVault;
  executors?: Executors;
  onNativeRateLimit?: (executor: string, rateLimits: RateLimitSummary) => void;
  onProbeComplete?: () => void;
  now?: () => number;
}

export class AccountPoolService {
  readonly #repo: Repo;
  readonly #profiles: ProfileService;
  readonly #vault: SecretVault;
  readonly #executors: Executors | null;
  readonly #onNativeRateLimit: ((executor: string, rateLimits: RateLimitSummary) => void) | null;
  readonly #onProbeComplete: (() => void) | null;
  readonly #nativeRateLimits = new Map<string, RateLimitSummary>();
  readonly #now: () => number;
  readonly #probeInFlight = new Map<
    string,
    { key: string; signal: AbortSignal | undefined; promise: Promise<AccountPool> }
  >();
  readonly #lastProbeAt = new Map<string, { key: string; at: number }>();

  constructor(deps: AccountPoolServiceDeps) {
    this.#repo = deps.repo;
    this.#profiles = deps.profiles;
    this.#vault = deps.vault;
    this.#executors = deps.executors ?? null;
    this.#onNativeRateLimit = deps.onNativeRateLimit ?? null;
    this.#onProbeComplete = deps.onProbeComplete ?? null;
    this.#now = deps.now ?? Date.now;
  }

  list(executor?: string): AccountPool[] {
    return this.#repo.accountPools(executor);
  }

  get(id: string): AccountPool | null {
    return this.#repo.accountPool(id);
  }

  describeMember(member: AccountPoolMember): string {
    if (member.label?.trim()) return member.label.trim();
    if (member.target.kind === "isolated_profile") {
      const prof = this.#repo.agentProfile(member.target.profileId);
      if (prof) return prof.name;
      return member.target.profileId;
    }
    if (member.target.kind === "host_credential") {
      const cred = this.#repo.vaultCredential(member.target.credentialId);
      if (cred) return cred.label;
      return member.target.credentialId;
    }
    return "Native default";
  }

  #normalizeAndValidateMembers(
    executor: AccountPool["executor"],
    rawMembers: AccountPoolCreateInput["members"],
    previous: AccountPoolMember[] = [],
  ): AccountPoolMember[] {
    const seenIds = new Set<string>();
    const reserved = new Set(rawMembers.map((m) => m.id?.trim()).filter(Boolean));
    const seenTargetKeys = new Set<string>();
    const out: AccountPoolMember[] = [];

    for (let i = 0; i < rawMembers.length; i += 1) {
      const m = rawMembers[i];
      if (!m) continue;
      const targetKey = accountPoolMemberTargetKey(m.target);
      if (seenTargetKeys.has(targetKey)) {
        throw new AccountPoolError(400, "duplicate_member", "Each account can only appear once in the same pool");
      }
      seenTargetKeys.add(targetKey);

      if (m.target.kind === "isolated_profile") {
        const profile = this.#repo.agentProfile(m.target.profileId);
        if (!profile) {
          throw new AccountPoolError(404, "profile_not_found", `Isolated profile ${m.target.profileId} not found`);
        }
        if (profile.executor !== executor) {
          throw new AccountPoolError(
            400,
            "executor_mismatch",
            `Isolated profile "${profile.name}" belongs to ${profile.executor}, not ${executor}`,
          );
        }
      } else if (m.target.kind === "host_credential") {
        const cred = this.#repo.vaultCredential(m.target.credentialId);
        if (!cred) {
          throw new AccountPoolError(
            404,
            "credential_not_found",
            `Vault credential ${m.target.credentialId} not found`,
          );
        }
        if (cred.kind === "mcp_secret") {
          throw new AccountPoolError(400, "invalid_credential", "MCP credentials cannot be used for executor sign-in");
        }
      }

      // A client may resend a target list without server-assigned IDs. Retain leases and cooldowns.
      const same = previous.find((item) => accountPoolMemberTargetKey(item.target) === targetKey);
      let id = m.id?.trim() || (same && !reserved.has(same.id) ? same.id : `mem_${i + 1}_${newId("m").slice(-6)}`);
      while (seenIds.has(id)) {
        id = `mem_${newId("m").slice(-8)}`;
      }
      seenIds.add(id);

      out.push({
        id,
        target: m.target,
        enabled: m.enabled ?? true,
        priority: m.priority ?? i,
        ...(m.label !== undefined ? { label: m.label } : {}),
      });
    }

    if (out.length === 0) {
      throw new AccountPoolError(400, "empty_pool", "Account pool must contain at least one member");
    }
    return out;
  }

  create(input: AccountPoolCreateInput): AccountPool {
    const now = this.#now();
    const members = this.#normalizeAndValidateMembers(input.executor, input.members);
    const pool: AccountPool = {
      configRevision: newId("cfg"),
      id: newId("pool"),
      executor: input.executor,
      name: input.name.trim(),
      strategy: input.strategy ?? "priority",
      members,
      autoSwitchOnRateLimit: input.autoSwitchOnRateLimit ?? true,
      autoSwitchOnAuthFailure: input.autoSwitchOnAuthFailure ?? true,
      maxSwitchesPerTurn: input.maxSwitchesPerTurn ?? 2,
      health: {},
      createdAt: now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAccountPool(pool));
    return this.#repo.accountPool(pool.id) ?? pool;
  }

  prepareUpdate(existing: AccountPool, patch: AccountPoolUpdateInput): AccountPool {
    const nextMembers = patch.members
      ? this.#normalizeAndValidateMembers(existing.executor, patch.members, existing.members)
      : existing.members;
    const next: AccountPool = {
      ...existing,
      name: patch.name !== undefined ? patch.name.trim() : existing.name,
      strategy: patch.strategy ?? existing.strategy,
      members: nextMembers,
      autoSwitchOnRateLimit: patch.autoSwitchOnRateLimit ?? existing.autoSwitchOnRateLimit,
      autoSwitchOnAuthFailure: patch.autoSwitchOnAuthFailure ?? existing.autoSwitchOnAuthFailure,
      maxSwitchesPerTurn: patch.maxSwitchesPerTurn ?? existing.maxSwitchesPerTurn,
    };
    return isDeepStrictEqual(existing, next)
      ? existing
      : { ...next, configRevision: newId("cfg"), updatedAt: this.#now() };
  }

  update(id: string, patch: AccountPoolUpdateInput): AccountPool {
    const existing = this.#repo.accountPool(id);
    if (!existing) throw new AccountPoolError(404, "not_found", "Account pool not found");
    const next = this.prepareUpdate(existing, patch);
    if (next === existing) return existing;
    const oldTargets = new Map(existing.members.map((m) => [m.id, accountPoolMemberTargetKey(m.target)]));
    this.#repo.write(() => {
      for (const member of next.members) {
        if (existing.health?.[member.id] && oldTargets.get(member.id) !== accountPoolMemberTargetKey(member.target))
          this.#repo.clearAccountPoolMemberHealth(id, member.id);
      }
      this.#repo.saveAccountPool(next);
    });
    this.#lastProbeAt.delete(id);
    return this.#repo.accountPool(id) ?? next;
  }

  remove(id: string): boolean {
    const existing = this.#repo.accountPool(id);
    if (!existing) return false;
    this.#repo.write(() => {
      for (const binding of this.#repo.executorBindings()) {
        if (binding.target.kind === "account_pool" && binding.target.poolId === id) {
          this.#repo.deleteExecutorBinding(binding.id);
        }
      }
      this.#repo.deleteAccountPool(id);
    });
    this.#lastProbeAt.delete(id);
    return true;
  }

  /** Cascade cleanup when an isolated profile is deleted. */
  handleProfileRemoved(profileId: string): void {
    const pools = this.#repo.accountPools();
    for (const pool of pools) {
      const remaining = pool.members.filter(
        (m) => !(m.target.kind === "isolated_profile" && m.target.profileId === profileId),
      );
      if (remaining.length === pool.members.length) continue;
      if (remaining.length === 0) {
        this.remove(pool.id);
      } else {
        this.#repo.write(() =>
          this.#repo.saveAccountPool({
            ...pool,
            configRevision: newId("cfg"),
            members: remaining.map((m, i) => ({ ...m, priority: i })),
            updatedAt: this.#now(),
          }),
        );
      }
    }
  }

  /** Cascade cleanup when a Vault credential is deleted. */
  handleCredentialRemoved(credentialId: string): void {
    const pools = this.#repo.accountPools();
    for (const pool of pools) {
      const remaining = pool.members.filter(
        (m) => !(m.target.kind === "host_credential" && m.target.credentialId === credentialId),
      );
      if (remaining.length === pool.members.length) continue;
      if (remaining.length === 0) {
        this.remove(pool.id);
      } else {
        this.#repo.write(() =>
          this.#repo.saveAccountPool({
            ...pool,
            configRevision: newId("cfg"),
            members: remaining.map((m, i) => ({ ...m, priority: i })),
            updatedAt: this.#now(),
          }),
        );
      }
    }
  }

  #memberExists(member: AccountPoolMember): boolean {
    if (member.target.kind === "isolated_profile") {
      return Boolean(this.#repo.agentProfile(member.target.profileId));
    }
    if (member.target.kind === "host_credential") {
      return Boolean(this.#repo.vaultCredential(member.target.credentialId));
    }
    return true;
  }

  #isHealthyAt(health: AccountPoolMemberHealth | undefined, now: number): boolean {
    if (!health) return true;
    if (health.status === "invalid") return false;
    if (health.status === "cooling_down") {
      return health.cooldownUntil !== null && health.cooldownUntil <= now;
    }
    return true;
  }

  #headroomScore(member: AccountPoolMember, executor?: AccountPool["executor"]): number {
    if (member.target.kind === "isolated_profile") {
      const profile = this.#repo.agentProfile(member.target.profileId);
      const rl = profile?.lastAccountSummary?.rateLimits;
      if (rl) {
        if (rl.ordinaryUsageAllowed === false) return 0;
        const pctWindows = rl.windows.filter((w) => !w.textOnly);
        if (pctWindows.length > 0) {
          const maxUsed = Math.max(...pctWindows.map((w) => w.usedPercent));
          return Math.max(0, 100 - maxUsed);
        }
      }
      return 50;
    }
    if (member.target.kind === "native_default" && executor) {
      const exInfo = this.#executors?.list().find((e) => e.id === executor);
      const activeAcct = exInfo?.auth?.accounts.find((a) => a.isActive) ?? exInfo?.auth?.accounts[0];
      const seeded = this.#nativeRateLimits.get(executor);
      const rl =
        seeded && (!activeAcct?.rateLimits || seeded.updatedAt >= activeAcct.rateLimits.updatedAt)
          ? seeded
          : activeAcct?.rateLimits;
      if (rl) {
        if (rl.ordinaryUsageAllowed === false) return 0;
        const pctWindows = rl.windows.filter((w) => !w.textOnly);
        if (pctWindows.length > 0) {
          const maxUsed = Math.max(...pctWindows.map((w) => w.usedPercent));
          return Math.max(0, 100 - maxUsed);
        }
      }
      return 50;
    }
    if (member.target.kind === "host_credential") {
      // API keys act as fallback when headroom is compared against OAuth subscriptions.
      return 25;
    }
    return 50;
  }

  selectMember(
    poolId: string,
    opts: {
      currentLease?: AgentPoolLease | null | undefined;
      excludeMemberIds?: readonly string[] | undefined;
      activeLeaseCounts?: ReadonlyMap<string, number> | undefined;
      now?: number | undefined;
    } = {},
  ): PoolSelectionResult | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const now = opts.now ?? this.#now();
    const excluded = new Set(opts.excludeMemberIds ?? []);
    const healthMap = pool.health ?? {};

    const enabledMembers = pool.members.filter((m) => m.enabled && this.#memberExists(m));

    // 1. Strict Sticky affinity: preserve current member as long as it is enabled, healthy, and not excluded.
    if (opts.currentLease && opts.currentLease.poolId === pool.id && !excluded.has(opts.currentLease.memberId)) {
      const stickyMember = enabledMembers.find((m) => m.id === opts.currentLease?.memberId);
      if (
        stickyMember &&
        accountPoolMemberTargetKey(stickyMember.target) === opts.currentLease.targetKey &&
        this.#isHealthyAt(healthMap[stickyMember.id], now)
      ) {
        return {
          kind: "selected",
          pool,
          member: stickyMember,
          targetKey: accountPoolMemberTargetKey(stickyMember.target),
          label: this.describeMember(stickyMember),
          sticky: true,
        };
      }
    }

    // 2. Choose among remaining healthy enabled members according to pool strategy.
    const candidates = enabledMembers
      .map((member, index) => ({ member, index }))
      .filter(({ member }) => !excluded.has(member.id) && this.#isHealthyAt(healthMap[member.id], now));

    if (candidates.length > 0) {
      const activeCount = (memberId: string) => opts.activeLeaseCounts?.get(memberId) ?? 0;
      candidates.sort((a, b) => {
        if (pool.strategy === "highest_headroom") {
          const diff = this.#headroomScore(b.member, pool.executor) - this.#headroomScore(a.member, pool.executor);
          if (diff !== 0) return diff;
          const loadDiff = activeCount(a.member.id) - activeCount(b.member.id);
          if (loadDiff !== 0) return loadDiff;
        } else if (pool.strategy === "round_robin") {
          const aUsed = healthMap[a.member.id]?.lastUsedAt ?? 0;
          const bUsed = healthMap[b.member.id]?.lastUsedAt ?? 0;
          if (aUsed !== bUsed) return aUsed - bUsed;
          const loadDiff = activeCount(a.member.id) - activeCount(b.member.id);
          if (loadDiff !== 0) return loadDiff;
        }
        if (a.member.priority !== b.member.priority) return a.member.priority - b.member.priority;
        return a.index - b.index;
      });
      const first = candidates[0];
      if (first) {
        const chosen = first.member;
        return {
          kind: "selected",
          pool,
          member: chosen,
          targetKey: accountPoolMemberTargetKey(chosen.target),
          label: this.describeMember(chosen),
          sticky: false,
        };
      }
    }

    // 3. All enabled members are cooling down or invalid — report earliest recovery timestamp.
    let earliestRecoveryAt: number | null = null;
    let earliestMemberLabel: string | null = null;
    for (const member of enabledMembers) {
      const h = healthMap[member.id];
      if (!h || h.status !== "cooling_down" || h.cooldownUntil === null || h.cooldownUntil <= now) continue;
      if (earliestRecoveryAt === null || h.cooldownUntil < earliestRecoveryAt) {
        earliestRecoveryAt = h.cooldownUntil;
        earliestMemberLabel = this.describeMember(member);
      }
    }
    return {
      kind: "exhausted",
      pool,
      earliestRecoveryAt,
      earliestMemberLabel,
    };
  }

  recordFailure(
    poolId: string,
    memberId: string,
    info: {
      code: string;
      retryAfterSec?: number | null | undefined;
      resetsAtMs?: number | null | undefined;
      message?: string | null | undefined;
      now?: number | undefined;
    },
  ): AccountPoolMemberHealth | null {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) return null;
    const member = pool.members.find((m) => m.id === memberId);
    if (!member) return null;
    const now = info.now ?? this.#now();
    const prev = pool.health?.[memberId];
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;

    let status: AccountPoolMemberHealth["status"] = "cooling_down";
    let cooldownUntil: number | null = null;

    if (info.code === "auth_required") {
      status = "invalid";
      cooldownUntil = null;
    } else {
      if (info.resetsAtMs !== undefined && info.resetsAtMs !== null && info.resetsAtMs > now) {
        cooldownUntil = Math.trunc(info.resetsAtMs);
      } else if (info.retryAfterSec !== undefined && info.retryAfterSec !== null && info.retryAfterSec > 0) {
        cooldownUntil = Math.trunc(now + info.retryAfterSec * 1000);
      } else {
        // Fallback to cached profile window reset time if available, else exponential backoff (5m -> 15m -> 60m).
        let profileReset: number | null = null;
        if (member.target.kind === "isolated_profile") {
          const prof = this.#repo.agentProfile(member.target.profileId);
          const futureResets = (prof?.lastAccountSummary?.rateLimits?.windows ?? [])
            .map((w) => w.resetsAt)
            .filter((ts): ts is number => ts !== null && ts > now);
          if (futureResets.length > 0) profileReset = Math.min(...futureResets);
        }
        const backoff =
          BACKOFF_COOLDOWN_MS[Math.min(consecutiveFailures - 1, BACKOFF_COOLDOWN_MS.length - 1)] ??
          BACKOFF_COOLDOWN_MS[BACKOFF_COOLDOWN_MS.length - 1] ??
          3_600_000;
        cooldownUntil = profileReset ?? now + backoff;
      }
    }

    const next: AccountPoolMemberHealth = {
      poolId,
      memberId,
      status,
      cooldownUntil,
      lastErrorCode: info.code.slice(0, 64),
      lastErrorMessage: info.message ? info.message.slice(0, 512) : null,
      lastRateLimitedAt: info.code === "rate_limited" ? now : (prev?.lastRateLimitedAt ?? null),
      consecutiveFailures,
      lastUsedAt: prev?.lastUsedAt ?? now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAccountPoolMemberHealth(next, { emit: true }));
    return next;
  }

  recordSuccess(poolId: string, memberId: string, now = this.#now()): void {
    const pool = this.#repo.accountPool(poolId);
    if (!pool || !pool.members.some((m) => m.id === memberId)) return;
    const prev = pool.health?.[memberId];
    const wasUnhealthy = Boolean(prev && (prev.status !== "healthy" || prev.consecutiveFailures > 0));
    const next: AccountPoolMemberHealth = {
      poolId,
      memberId,
      status: "healthy",
      cooldownUntil: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: prev?.lastRateLimitedAt ?? null,
      consecutiveFailures: 0,
      lastUsedAt: now,
      updatedAt: now,
    };
    this.#repo.write(() => this.#repo.saveAccountPoolMemberHealth(next, { emit: wasUnhealthy }));
  }

  clearCooldown(poolId: string, memberId: string): AccountPool {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) throw new AccountPoolError(404, "not_found", "Account pool not found");
    if (!pool.members.some((m) => m.id === memberId)) {
      throw new AccountPoolError(404, "member_not_found", "Account pool member not found");
    }
    this.#repo.write(() => this.#repo.clearAccountPoolMemberHealth(poolId, memberId));
    return this.#repo.accountPool(poolId) ?? pool;
  }

  #probeIdentity(executor: string, target: AccountPoolMemberTarget) {
    if (target.kind === "host_credential") {
      const row = this.#repo.vaultCredential(target.credentialId);
      return row?.configRevision ?? row?.updatedAt;
    }
    if (target.kind === "isolated_profile") return this.#repo.agentProfile(target.profileId)?.configRevision;
    const info = this.#executors?.info(executor);
    const binding = this.#repo.executorBindings(executor).find((b) => b.scope.kind === "executor_default");
    return JSON.stringify([binding?.updatedAt, info?.auth?.activeAccountId, info?.auth?.state]);
  }

  async probeAll(poolId: string, signal?: AbortSignal, opts: { force?: boolean } = {}): Promise<AccountPool> {
    const pool = this.#repo.accountPool(poolId);
    if (!pool) throw new AccountPoolError(404, "not_found", "Account pool not found");
    signal?.throwIfAborted();
    const identities = pool.members.map((m) => this.#probeIdentity(pool.executor, m.target));
    const key = JSON.stringify([pool.configRevision ?? pool.updatedAt, identities]);
    const last = this.#lastProbeAt.get(poolId);
    if (!opts.force && last?.key === key && this.#now() - last.at < PROBE_POOL_TTL_MS) {
      return pool;
    }
    const existing = this.#probeInFlight.get(poolId);
    if (existing?.key === key && !existing.signal?.aborted) return existing.promise;

    const run = (async () => {
      let stale = false;
      let probedProfile = false;
      let probedNative = false;
      await Promise.all(
        pool.members.map(async (member, index) => {
          if (signal?.aborted || !member.enabled) return;
          // A reused member ID can point at a different credential after an edit.
          // A turn may also have recorded a newer access failure while we waited.
          const current = () => {
            const live = this.#repo.accountPool(poolId);
            if (
              !signal?.aborted &&
              live &&
              (live.configRevision ?? live.updatedAt) === (pool.configRevision ?? pool.updatedAt) &&
              this.#probeIdentity(pool.executor, member.target) === identities[index] &&
              isDeepStrictEqual(live.health?.[member.id], pool.health?.[member.id])
            )
              return true;
            stale = true;
            return false;
          };
          if (member.target.kind === "isolated_profile") {
            try {
              const res = await this.#profiles.probe(member.target.profileId, signal, { emit: false });
              if (!current()) return;
              probedProfile = true;
              if (res.state === "unauthenticated") {
                this.recordFailure(poolId, member.id, {
                  code: "auth_required",
                  message: "Profile is not signed in",
                });
              } else if (res.account?.rateLimits?.ordinaryUsageAllowed === false) {
                const resets = res.account.rateLimits.windows
                  .map((w) => w.resetsAt)
                  .filter((ts): ts is number => ts !== null && ts > this.#now());
                this.recordFailure(poolId, member.id, {
                  code: "rate_limited",
                  resetsAtMs: resets.length > 0 ? Math.min(...resets) : null,
                  message: "Rate limit reached",
                });
              } else if (res.state === "authenticated") {
                const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                if (prev?.status === "invalid") {
                  this.recordSuccess(poolId, member.id);
                }
              }
            } catch {
              // ignore transient probe errors
            }
          } else if (member.target.kind === "host_credential") {
            try {
              const res = await this.#vault.verify(member.target.credentialId, signal);
              if (!current()) return;
              if (!res.ok && res.status === "invalid") {
                this.recordFailure(poolId, member.id, { code: "auth_required", message: res.message });
              } else if (res.ok) {
                const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                if (prev?.status === "invalid") {
                  this.recordSuccess(poolId, member.id);
                }
              }
            } catch {
              // ignore transient verify errors
            }
          } else if (member.target.kind === "native_default" && this.#executors) {
            try {
              const adapter = this.#executors.adapter(pool.executor);
              const runtimeEnv = accountCommandEnv(this.#repo, pool.executor, this.#executors.runtimeEnv());
              if (adapter?.auth?.probeProfile) {
                const res = await adapter.auth.probeProfile(runtimeEnv, undefined, signal);
                if (!current()) return;
                probedNative = true;
                if (res.account?.rateLimits) {
                  this.#nativeRateLimits.set(pool.executor, res.account.rateLimits);
                  this.#onNativeRateLimit?.(pool.executor, res.account.rateLimits);
                }
                if (res.state === "unauthenticated") {
                  this.recordFailure(poolId, member.id, {
                    code: "auth_required",
                    message: "Native default login is not signed in",
                  });
                } else if (res.account?.rateLimits?.ordinaryUsageAllowed === false) {
                  const resets = res.account.rateLimits.windows
                    .map((w) => w.resetsAt)
                    .filter((ts): ts is number => ts !== null && ts > this.#now());
                  this.recordFailure(poolId, member.id, {
                    code: "rate_limited",
                    resetsAtMs: resets.length > 0 ? Math.min(...resets) : null,
                    message: "Rate limit reached",
                  });
                } else if (res.state === "authenticated") {
                  const prev = this.#repo.accountPoolHealth(poolId)[member.id];
                  if (prev?.status === "invalid") {
                    this.recordSuccess(poolId, member.id);
                  }
                }
              }
            } catch {
              // ignore transient native probe errors
            }
          }
        }),
      );
      const live = this.#repo.accountPool(poolId);
      if (!live) throw new AccountPoolError(404, "not_found", "Account pool not found");
      if (signal?.aborted || (live.configRevision ?? live.updatedAt) !== (pool.configRevision ?? pool.updatedAt))
        return live;
      this.#onProbeComplete?.();
      if (probedProfile) {
        this.#repo.emitProfilesUpdated();
      } else if (probedNative) {
        this.#repo.emitAccountPoolsUpdated();
      }
      if (!stale) this.#lastProbeAt.set(poolId, { key, at: this.#now() });
      return live;
    })();

    this.#probeInFlight.set(poolId, { key, signal, promise: run });
    try {
      return await run;
    } finally {
      if (this.#probeInFlight.get(poolId)?.promise === run) this.#probeInFlight.delete(poolId);
    }
  }
}
