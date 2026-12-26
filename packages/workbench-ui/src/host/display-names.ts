import type { HostSourceSummary, HostState } from "@ramulus/client";
import type { CloudHostDirectoryEntry, Project, Workspace } from "@ramulus/core";
import { useMemo, useSyncExternalStore } from "react";
import { useHostTree } from "../host.tsx";
import { type T, useT } from "../i18n.tsx";
import { getCloudAccountSnapshot, subscribeCloudAccount } from "../model/use-cloud-account.ts";

/** Preserve edited names and ordinary workspaces that happen to share the built-in name. */
export function workspaceLabel(ws: Pick<Workspace, "role" | "name">, t: T): string {
  return ws.role === "home" && ws.name === "Personal Space" ? t("ws.personalSpace") : ws.name;
}

interface NamedHost {
  key: string;
  name: string | null;
  alias?: string | undefined;
  local?: boolean;
  platform?: string | null | undefined;
}

export function sourceDisplayName(source: HostSourceSummary | undefined): string {
  return source?.alias?.trim() || source?.name?.trim() || source?.host?.name?.trim() || "";
}

// Only the exact defaults produced by the Host are relative to the machine running it.
// A saved alias is literal, even if it looks like one of those defaults.
function deviceLabel(row: NamedHost, t: T): string {
  const alias = row.alias?.trim();
  if (alias) return alias;
  const name = row.name?.trim() ?? "";
  // Match archived zh-CN wire values ("此 Mac" and "此电脑") even in a different client locale.
  const match = /^(?:Ramulus Nightly · )?(This Mac|\u6b64 Mac|This Computer|\u6b64\u7535\u8111)$/.exec(name);
  if (name && !match) return name;
  if (row.local && match) return match[1] ?? name;
  switch (row.platform) {
    case "darwin":
      return "Mac";
    case "win32":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return name.endsWith(" Mac") ? "Mac" : t(row.local ? "create.ws.hostLocal" : "create.ws.hostRemote");
  }
}

/** Assign numbers independently of connection state, list order or filtering. Never expose binding IDs. */
export function deviceNames(rows: readonly NamedHost[], t: T): ReadonlyMap<string, string> {
  const groups = new Map<string, NamedHost[]>();
  for (const row of rows) {
    const name = deviceLabel(row, t);
    const group = groups.get(name);
    if (group) group.push(row);
    else groups.set(name, [row]);
  }
  const names = new Map<string, string>();
  for (const [name, group] of groups) {
    if (group.length === 1 && group[0]) {
      names.set(group[0].key, name);
      continue;
    }
    // Reserve literal names such as "Linux 1" before assigning any generated suffix.
    let index = 1;
    for (const row of group.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
      while (groups.has(`${name} ${index}`)) index++;
      names.set(row.key, `${name} ${index++}`);
    }
  }
  return names;
}

export function buildHostLabels(
  sources: readonly HostSourceSummary[] | undefined,
  capacity: HostState["capacityByHost"],
  t: T,
  directory?: readonly Pick<CloudHostDirectoryEntry, "hostId" | "hostPublicKey" | "platform">[],
) {
  const rows = sources ?? [];
  // Capacity is optional at startup. Reuse the signed-in directory when available.
  const cloud = new Map(directory?.map((entry) => [entry.hostId, entry]));
  const names = deviceNames(
    rows.map((source) => {
      const id = source.host?.id ?? source.key;
      const known = cloud.get(id);
      const platform =
        (capacity?.[id] ?? capacity?.[source.key])?.platform.os ??
        (known && (!source.publicKey || source.publicKey === known.hostPublicKey) ? known.platform : null);
      return {
        key: source.key,
        alias: source.alias,
        name: source.name ?? source.host?.name ?? null,
        local: source.local,
        platform,
      };
    }),
    t,
  );
  const multiple = rows.filter((s) => s.enabled).length > 1;
  const name = (source: HostSourceSummary | undefined) =>
    (source && names.get(source.key)) || sourceDisplayName(source);
  const personal = (project: Project | undefined, source: HostSourceSummary | undefined) =>
    multiple && project?.personal && project.name === "Personal" && source ? names.get(source.key) : undefined;
  const workspace = (ws: Workspace) => workspaceLabel(ws, t);
  return { name, personal, multiple, workspace };
}

export type HostLabels = ReturnType<typeof buildHostLabels>;

function directorySnapshot() {
  return getCloudAccountSnapshot().hosts;
}

const noHosts = () => undefined;
const noSubscription = () => () => {};

export function useHostLabels(enabled = true): HostLabels {
  const sources = useHostTree((s) => (enabled ? s.hostSources : undefined));
  const capacity = useHostTree((s) => (enabled ? s.capacityByHost : undefined));
  const read = sources?.length ? directorySnapshot : noHosts;
  const directory = useSyncExternalStore(sources?.length ? subscribeCloudAccount : noSubscription, read, read);
  const t = useT();
  return useMemo(() => buildHostLabels(sources, capacity, t, directory), [sources, capacity, t, directory]);
}

/** Use the entire directory, including already paired rows, when numbering cloud choices. */
export function useCloudHostName(entries: readonly CloudHostDirectoryEntry[], sources?: readonly HostSourceSummary[]) {
  const t = useT();
  return useMemo(() => {
    const paired = new Map(sources?.map((s) => [s.host?.id ?? s.key, s]));
    const names = deviceNames(
      entries.map((entry) => ({
        key: entry.hostId,
        name: entry.name,
        alias: paired.get(entry.hostId)?.alias,
        platform: entry.platform,
      })),
      t,
    );
    return (entry: CloudHostDirectoryEntry) => names.get(entry.hostId) ?? entry.name;
  }, [entries, sources, t]);
}
