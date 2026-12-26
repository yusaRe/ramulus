import { createHash } from "node:crypto";
import { basename } from "node:path";
import { getNativeSyncSpec } from "@ramulus/agents";
import {
  type DeviceGrant,
  editLibraryEntry,
  type ManagementResult,
  type ManagementTask,
  normalizeBuiltinSkillsPolicy,
} from "@ramulus/core";
import {
  prepareInstructionWrite,
  writeReviewedInstructions,
} from "../application/library/native-sync/explicit-instructions.ts";
import { mergeInstructionBlock } from "../application/library/native-sync/markers.ts";
import type { HostInstance } from "../host.ts";
import { visibleLibraryEntry, visibleWorkspace } from "./scope.ts";

export class ManagementError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 409 | 410 | 429 | 503;
  constructor(code: string, status: ManagementError["status"] = 409) {
    super(code);
    this.code = code;
    this.status = status;
  }
}
export function requireManagement(
  value: unknown,
  code = "preview_changed",
  status: ManagementError["status"] = 409,
): asserts value {
  if (!value) throw new ManagementError(code, status);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const label = (value: string) => (/^[\p{L}\p{N}_ .+:-]{1,100}$/u.test(value) ? value : "…");
const repository = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;

/** Explicit projections. Never serialize a native status, plugin registry or account into a device response. */
export async function managementInventory(host: HostInstance, grant: DeviceGrant): Promise<ManagementResult> {
  const [inventory, connector] = await Promise.all([
    host.nativeSync.scanNativeInventory(),
    host.composio.status({ refresh: false }).catch(() => null),
  ]);
  const status = host.nativeSync.status();
  const problems = status.problems.filter((p) => p.kind !== "hook");
  return {
    inventory: {
      items: inventory.items
        .filter((i) => i.kind !== "hook")
        .map((i) => ({ executor: i.executor, kind: i.kind, name: label(i.name), managed: i.managedByRamulus })),
      plugins: host.libraryPlugins.list().map((p) => ({
        name: label(p.name),
        version: p.version && label(p.version),
        disabled: p.disabled,
        protected: p.counts.hooks > 0,
      })),
      sync: { enabled: status.enabled, lastSyncedAt: status.lastSyncedAt, conflicts: problems.length },
      conflicts: problems.flatMap((p) =>
        p.workspaceId && p.instructionIssue === "modified" && visibleWorkspace(host, grant, p.workspaceId)
          ? [{ workspaceId: p.workspaceId, file: basename(p.path), executor: p.executor }]
          : [],
      ),
      mcp: host.mcpHealth.getAllHealth().map((i) => ({ name: label(i.name), status: i.status })),
      connected: connector?.connected ?? null,
    },
  };
}

export async function managementCatalog(host: HostInstance, q: string, signal: AbortSignal): Promise<ManagementResult> {
  const [skills, servers] = await Promise.all([
    host.skillsSource.searchMarket(q, signal),
    host.mcpMarket.search(q, signal),
  ]);
  return {
    catalog: [
      ...skills
        .filter((s) => repository.test(s.repo))
        .slice(0, 50)
        .map((s) => ({ kind: "skill" as const, name: label(s.name), source: s.repo })),
      ...host.libraryPlugins
        .listMarket()
        .filter((p) => repository.test(p.source) && p.name.toLowerCase().includes(q.toLowerCase()))
        .map((p) => ({ kind: "plugin" as const, name: label(p.name), source: p.source })),
      ...servers.slice(0, 50).map((s) => ({ kind: "mcp" as const, name: label(s.name), source: s.source })),
    ],
  };
}

export interface PreparedAction {
  display: NonNullable<ManagementResult["preview"]>[number];
  sensitive: boolean;
  run: (authorize: () => void, signal: AbortSignal) => void | Promise<void>;
}

/** Keep the exact, validated target server-side. Only the review fields cross the transport. */
export async function prepareActions(
  host: HostInstance,
  grant: DeviceGrant,
  task: ManagementTask,
  signal: AbortSignal,
): Promise<PreparedAction[]> {
  const { repo } = host;
  switch (task.kind) {
    case "history":
      return [
        {
          display: { target: host.hostId, version: host.identity.identity.dataEpoch },
          sensitive: true,
          async run(authorize) {
            await host.history.reindex({ target: "all" }, { kind: "device", grant }, authorize);
          },
        },
      ];
    case "defaults": {
      const current = () => {
        const settings = repo.librarySettings();
        requireManagement(digest(settings.builtinSkills) === digest(task.expected));
        return settings;
      };
      const policy = normalizeBuiltinSkillsPolicy(task.value);
      const before = current();
      const version = digest([before.builtinSkills, before.nativeSync]);
      const sync = before.nativeSync.enabled && before.nativeSync.includeBuiltinSkills;
      return [
        {
          display: { target: "builtinSkills", version, code: sync },
          sensitive: sync,
          run(authorize) {
            repo.write(() => {
              const latest = current();
              requireManagement(digest([latest.builtinSkills, latest.nativeSync]) === version);
              authorize();
              repo.saveLibrarySettings({ ...latest, builtinSkills: policy });
            });
            // A full Host re-sync would also touch unrelated targets. Never schedule one here.
          },
        },
      ];
    }
    case "group": {
      const entries = () => {
        requireManagement(new Set(task.entries.map((e) => e.entryId)).size === task.entries.length);
        return task.entries.map(({ entryId, revision }) => {
          const entry = repo.libraryEntry(entryId);
          requireManagement(
            entry &&
              entry.resource.kind === "skill" &&
              entry.revision === revision &&
              visibleLibraryEntry(host, grant, entry),
          );
          return entry;
        });
      };
      entries();
      return [
        {
          display: { target: String(task.entries.length), version: digest(task) },
          sensitive: false,
          run(authorize) {
            repo.write(() => {
              const all = entries();
              authorize();
              for (const entry of all) {
                const next = editLibraryEntry(entry, { kind: "group", value: task.value });
                if (next !== entry)
                  repo.saveLibraryEntry({ ...next, revision: entry.revision + 1, updatedAt: Date.now() });
              }
            });
          },
        },
      ];
    }
    case "instructions": {
      const seen = new Set<string>();
      return task.files.map((input) => {
        const workspace = () => {
          const ws = repo.workspace(input.workspaceId);
          requireManagement(
            ws &&
              !ws.archived &&
              !ws.unavailable &&
              visibleWorkspace(host, grant, ws.id) &&
              getNativeSyncSpec(input.executor),
          );
          return ws;
        };
        const ws = workspace();
        const key = JSON.stringify([ws.id, input.file]);
        requireManagement(!seen.has(key));
        seen.add(key);
        const { version, preview } = prepareInstructionWrite(host.libraryCatalog, ws, input);
        const existing = preview.instructionBlocks[0]?.text ?? null;
        const { nextContent } = mergeInstructionBlock(existing, preview.instructions);
        requireManagement(nextContent && nextContent !== existing && preview.instructions.trim());
        return {
          display: {
            target: [label(ws.name), input.executor, input.file].join(" · "),
            version,
            before: Buffer.byteLength(existing ?? ""),
            after: Buffer.byteLength(nextContent),
          },
          sensitive: true,
          run(authorize) {
            const target = workspace();
            requireManagement(prepareInstructionWrite(host.libraryCatalog, target, input).version === version);
            authorize();
            writeReviewedInstructions(repo, host.libraryCatalog, host.nativeSync.backups, target, {
              ...input,
              version,
            });
          },
        };
      });
    }
    case "toggle": {
      const current = () => {
        const plugin = host.libraryPlugins.list().find((p) => p.name === task.name);
        requireManagement(
          plugin &&
            plugin.disabled !== task.disabled &&
            !plugin.counts.hooks &&
            plugin.entryIds.every((id) => visibleLibraryEntry(host, grant, repo.libraryEntry(id))),
        );
        return digest([plugin, plugin.entryIds.map((id) => repo.libraryEntry(id)?.revision)]);
      };
      const version = current();
      return [
        {
          display: { target: task.name, version, code: true },
          sensitive: true,
          run(authorize) {
            requireManagement(current() === version);
            authorize();
            host.libraryPlugins.toggle(task.name, task.disabled);
          },
        },
      ];
    }
    case "skill": {
      const probe = await host.skillsSource.probeSource(task.source, { signal });
      const matches = probe.candidates.filter((p) => p.name === task.name);
      const skill = matches[0],
        commit = probe.commit;
      requireManagement(
        skill && matches.length === 1 && !skill.alreadyInstalledEntryId && commit && probe.sourceKind === "github",
      );
      return [
        {
          display: { target: `${task.source} · ${task.name}`, version: commit, code: skill.hasCode === true },
          sensitive: true,
          async run(authorize, signal) {
            const result = await host.skillsSource.installFromSource({
              source: task.source,
              subpaths: [skill.subpath],
              coexistOnConflict: false,
              reviewed: { name: task.name, subpath: skill.subpath, commit, authorize },
              signal,
            });
            requireManagement(result.installed.length === 1);
          },
        },
      ];
    }
    case "plugin": {
      requireManagement(getNativeSyncSpec(task.executor));
      const probe = await host.libraryPlugins.probe(task.source, { signal });
      const matches = probe.candidates.filter((p) => p.name === task.name);
      const plugin = matches[0],
        commit = probe.commit;
      requireManagement(
        plugin &&
          matches.length === 1 &&
          !plugin.alreadyInstalled &&
          !plugin.counts.hooks &&
          !plugin.nativeDoubleLoadWarning &&
          commit,
      );
      return [
        {
          display: { target: [task.source, task.name, task.executor].join(" · "), version: commit, code: true },
          sensitive: true,
          async run(authorize, signal) {
            const result = await host.libraryPlugins.install({
              source: task.source,
              names: [task.name],
              executors: [task.executor],
              reviewed: { commit, name: task.name, authorize },
              signal,
            });
            requireManagement(result.installed.length === 1);
          },
        },
      ];
    }
  }
}
