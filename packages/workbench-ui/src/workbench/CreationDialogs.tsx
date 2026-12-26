// Guided creation & multi-source import dialogs (DESIGN.md Interaction surfaces).
// Supports local multi-folder pick, bounded root-folder scanning (3 strategies),
// GitHub / Git URL cloning, new folder/Git init, target-Host selection, and cross-Host linking.
import { SurfacePending } from "../ui/SurfacePending.tsx";
import "./creation-dialogs.css";
import { findGitCloneProgress, type HostSourceSummary, newCommandId } from "@ramulus/client";
import {
  type CommandOf,
  type EntityAvatar as EntityAvatarModel,
  type GitCloneProgressEvent,
  type GitHubRepoListResult,
  type HostFsScanEntry,
  type HostFsScanResult,
  normalizeGitCloneInput,
  resolveProjectGitHub,
  type Workspace,
  workspaceNameFromPath,
} from "@ramulus/core";
import { type FormEvent, type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import { useHostLabels } from "../host/display-names.ts";
import { runCommand, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useUi } from "../state/ui-store.ts";
import { CloneProgressCard } from "../ui/CloneProgressCard.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { EntityAvatar, ProjectAvatar } from "../ui/EntityAvatar.tsx";
import { RemoteDirBrowser } from "../ui/RemoteDirBrowser.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import {
  WizardDone,
  WizardFacts,
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardRail,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../ui/Wizard.tsx";
import { openIdentityPickerDialog } from "./IdentityPickerDialog.tsx";

type CloneField = "url" | "parent" | "depth";
type ImportMode = "local" | "scan" | "clone" | "empty";
type ScanStrategy = "subs" | "root" | "both";
const EMPTY_HOST_SOURCES: readonly HostSourceSummary[] = [];

interface StagedFolder {
  path: string;
  name: string;
  githubSlug?: string | null;
}

function isClonePhaseActive(phase: GitCloneProgressEvent["phase"]): boolean {
  return phase !== "completed" && phase !== "failed" && phase !== "cancelled";
}

function parentDirectoryOf(rawPath: string): string | null {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return null;
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  const idx = trimmed.lastIndexOf(sep);
  if (idx <= 0) return null;
  const parent = trimmed.slice(0, idx);
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}${sep}`;
  return parent;
}

const activeBackgroundWatchers = new Set<string>();

function watchBackgroundWorkspaceClone(api: ShellApi, meta: { commandId: string; name: string }): void {
  if (activeBackgroundWatchers.has(meta.commandId)) return;
  activeBackgroundWatchers.add(meta.commandId);
  let settled = false;

  const finish = () => {
    if (settled) return;
    settled = true;
    activeBackgroundWatchers.delete(meta.commandId);
    unsub();
    clearTimeout(timeoutId);
  };

  const check = () => {
    const state = api.host.getState();
    const prog = findGitCloneProgress(state.gitCloneProgress, meta.commandId);
    const op = state.worktreeOps?.find((candidate) => candidate.commandId === meta.commandId);

    if (prog?.phase === "completed" || op?.status === "completed") {
      const wsId = prog?.workspaceId ?? op?.workspaceId ?? null;
      finish();
      api.overlays.toast(api.t("clone.backgroundDone", { name: meta.name }), {
        kind: "ok",
        ...(wsId
          ? {
              action: {
                label: api.t("host.openWorkspace"),
                run: () => {
                  api.setWs(wsId);
                  api.go("workbench");
                },
              },
            }
          : {}),
      });
      return;
    }

    if (prog?.phase === "cancelled") {
      finish();
      api.overlays.toast(api.t("clone.cancelledNotice"), { kind: "info" });
      return;
    }

    if (prog?.phase === "failed" || op?.status === "failed") {
      const errMsg = prog?.error || op?.error || api.t("clone.phase.failed");
      finish();
      api.overlays.toast(api.t("clone.backgroundFailed", { name: meta.name, error: errMsg }), { kind: "err" });
    }
  };

  const unsub = (api.host.subscribeTree ?? api.host.subscribe)(check);
  const timeoutId = setTimeout(finish, 25 * 60_000);
  check();
}

function joinHostPath(parent: string, child: string): string {
  const p = parent.trim().replace(/[\\/]+$/, "");
  const c = child.trim().replace(/^[\\/]+/, "");
  if (!p) return c;
  if (!c) return p;
  const sep = p.includes("\\") && !p.includes("/") ? "\\" : "/";
  return `${p}${sep}${c}`;
}

function compactDisplayPath(raw: string, maxChars = 52): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const sep = trimmed.includes("\\") && !trimmed.includes("/") ? "\\" : "/";
  const parts = trimmed.split(sep).filter(Boolean);
  if (parts.length <= 2) return trimmed;
  const tail = parts.slice(-2).join(sep);
  const head = trimmed.startsWith(sep) ? `${sep}${parts[0]}` : parts[0];
  const candidate = `${head}${sep}…${sep}${tail}`;
  return candidate.length < trimmed.length ? candidate : `…${sep}${tail}`;
}

export function openCreateProjectDialog(api: ShellApi) {
  const t = api.t;
  api.overlays.dialog((close) => <CreateProjectDialog api={api} close={close} />, {
    title: t("create.project.title"),
    cls: "wiz wiz-compact",
  });
}

function CreateProjectDialog({ api, close }: { api: ShellApi; close: () => void }) {
  const t = useT();
  const inputId = useId();
  const groupKeyId = useId();
  const directory = api.host.directory;
  const labels = useHostLabels();
  const hostSources = useHostTree((s) => s.hostSources ?? EMPTY_HOST_SOURCES);
  const liveProjectHosts = useMemo(
    () =>
      hostSources.filter(
        (s) =>
          s.enabled &&
          s.connection === "live" &&
          (!s.capabilities || s.capabilities.includes("operate") || s.capabilities.includes("admin")),
      ),
    [hostSources],
  );
  const canCreateAnyHost = !directory || liveProjectHosts.length > 0;
  const defaultHostKey =
    liveProjectHosts.find((s) => s.local)?.key ?? liveProjectHosts[0]?.key ?? hostSources[0]?.key ?? "local";

  const [hostKey, setHostKey] = useState(defaultHostKey);
  const [name, setName] = useState("");
  const [groupKey, setGroupKey] = useState("");
  const [avatar, setAvatar] = useState<EntityAvatarModel | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<{ id: string | null; name: string } | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !canCreateAnyHost) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError(t("create.project.required"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const selected = hostSources.find((s) => s.key === hostKey);
      const runner: Pick<typeof api.host, "command"> =
        directory && selected
          ? {
              command: (cmdType, cmdInput, id) =>
                directory.commandOn(selected.key, cmdType, cmdInput, id, selected.reference ?? undefined),
            }
          : api.host;
      const r = await runCommand(runner, "project.create", {
        name: trimmed,
        ...(groupKey.trim() ? { groupKey: groupKey.trim() } : {}),
        ...(avatar ? { avatar } : {}),
      });
      if (r.error) {
        setError(r.error);
        return;
      }
      setCreated({ id: r.receipt?.result?.projectId ?? null, name: trimmed });
    } finally {
      setBusy(false);
    }
  };

  if (!canCreateAnyHost) {
    return (
      <div className="wiz-form">
        <WizardHead title={t("create.project.title")} sub={t("create.project.sub")} />
        <div className="wiz-body">
          <div className="notice att" role="status">
            <Icon name="info" cls="sm" />
            <span>{t("create.project.remoteUnavailable")}</span>
          </div>
        </div>
        <WizardFooter
          onCancel={close}
          primaryType="button"
          primaryLabel={t("create.addWorkspace")}
          onPrimary={() => {
            close();
            api.actions.addWorkspace();
          }}
        />
      </div>
    );
  }

  if (created) {
    return (
      <div className="wiz-form">
        <WizardDone
          icon="folder"
          title={t("create.project.done", { name: created.name })}
          sub={t("create.project.doneSub")}
          actions={
            <>
              <button type="button" className="btn ghost" onClick={close}>
                {t("wizard.done")}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  close();
                  api.actions.addWorkspace(created.id);
                }}
              >
                <Icon name="plus" cls="sm" />
                {t("create.addWorkspace")}
              </button>
            </>
          }
        />
      </div>
    );
  }

  return (
    <form className="wiz-form" onSubmit={(event) => void submit(event)}>
      <WizardHead title={t("create.project.title")} sub={t("create.project.sub")} />
      <div className="wiz-body">
        {directory && liveProjectHosts.length > 1 ? (
          <div className="field">
            <span className="lbl">{t("create.ws.hostLabel")}</span>
            <WizardOptionGroup mode="radio" layout="grid" label={t("create.ws.hostLabel")}>
              {liveProjectHosts.map((src) => (
                <WizardOptionCard
                  key={src.key}
                  compact
                  icon={src.local ? "monitor" : "server"}
                  title={labels.name(src) || t("host.localService")}
                  selected={hostKey === src.key}
                  onSelect={() => setHostKey(src.key)}
                />
              ))}
            </WizardOptionGroup>
          </div>
        ) : null}

        <div className="id-draft-bar">
          <EntityAvatar avatar={avatar} name={name.trim() || t("create.project.title")} size="lg" />
          <div className="id-draft-copy">
            <b className="ell">{name.trim() || t("create.project.placeholder")}</b>
            <span>{t("avatar.createHint")}</span>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() =>
              openIdentityPickerDialog(api, {
                kind: "project",
                name: name.trim() || t("create.project.title"),
                currentAvatar: avatar,
                onSave: async (next) => {
                  setAvatar(next);
                  return null;
                },
              })
            }
          >
            <Icon name="palette" cls="xs" />
            <span>{t("avatar.customizeShort")}</span>
          </button>
        </div>

        <div className="field">
          <label htmlFor={inputId}>{t("create.project.name")}</label>
          <input
            id={inputId}
            className="input"
            value={name}
            placeholder={t("create.project.placeholder")}
            aria-invalid={!!error || undefined}
            onChange={(event) => {
              setName(event.currentTarget.value);
              if (error) setError(null);
            }}
          />
        </div>

        {directory && hostSources.length > 1 ? (
          <div className="field">
            <label htmlFor={groupKeyId}>
              {t("create.multi.groupKey")} <span className="dim">({t("common.optional")})</span>
            </label>
            <input
              id={groupKeyId}
              className="input mono"
              value={groupKey}
              placeholder={t("create.multi.groupKeyPlaceholder")}
              onChange={(event) => setGroupKey(event.currentTarget.value)}
            />
          </div>
        ) : null}

        {error ? (
          <div className="err" role="alert">
            <Icon name="info" cls="xs" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("create.project.ok")}
        primaryDisabled={busy}
      />
    </form>
  );
}

export function openAddWorkspaceDialog(
  api: ShellApi,
  projectId?: string | null,
  opts?: {
    initialPath?: string | null;
    initialMode?: ImportMode;
    initialCloneUrl?: string | null;
    initialCloneBranch?: string | null;
  },
) {
  const t = api.t;
  api.overlays.dialog(
    (close) => (
      <AddWorkspaceDialog
        api={api}
        projectId={projectId ?? null}
        initialPath={opts?.initialPath ?? null}
        initialMode={opts?.initialMode ?? "local"}
        initialCloneUrl={opts?.initialCloneUrl ?? null}
        initialCloneBranch={opts?.initialCloneBranch ?? null}
        close={close}
      />
    ),
    {
      title: t("create.ws.title"),
      cls: "wiz wiz-open-folder",
    },
  );
}

interface ActiveWorkspaceCloneState {
  commandId: string;
  targetPath: string;
  hostKey: string;
  hostName: string;
  name: string;
  label: string;
  targetProjectId: string | null;
  startedAt: number;
  reconnecting: boolean;
}

function AddWorkspaceDialog({
  api,
  projectId,
  initialPath,
  initialMode,
  initialCloneUrl,
  initialCloneBranch,
  close,
}: {
  api: ShellApi;
  projectId: string | null;
  initialPath: string | null;
  initialMode: ImportMode;
  initialCloneUrl: string | null;
  initialCloneBranch: string | null;
  close: () => void;
}) {
  const t = useT();
  const pathId = useId();
  const nameId = useId();
  const newProjId = useId();
  const hostState = useHostTree((s) => s);
  const pending = useUi((s) => s.workspaceRegistration);
  const directory = api.host.directory;
  const labels = useHostLabels();
  const hostSources = hostState.hostSources ?? [];
  const pick = api.platform.pickFolder;
  const pickMany = api.platform.pickFolders;

  const defaultHostKey = useMemo(() => {
    if (pending?.host) return pending.host;
    if (projectId) {
      const fromProject = directory?.sourceForProject(projectId)?.key;
      if (fromProject) return fromProject;
    }
    const localSrc = hostSources.find((s) => s.local);
    if (localSrc) return localSrc.key;
    const liveRegister = hostSources.find(
      (s) =>
        s.enabled &&
        s.connection === "live" &&
        (!s.capabilities || s.capabilities.includes("admin")) &&
        (!s.authorization || s.authorization.scope === "full"),
    );
    if (liveRegister) return liveRegister.key;
    const liveAny = hostSources.find((s) => s.enabled && s.connection === "live");
    if (liveAny) return liveAny.key;
    return hostSources[0]?.key ?? "local";
  }, [directory, hostSources, pending?.host, projectId]);

  const eligibleProjects = useMemo(
    () => hostState.projects.filter((p) => !p.personal || p.id === projectId),
    [hostState.projects, projectId],
  );
  const initialProject = pending?.command.projectId ?? eligibleProjects.find((p) => p.id === projectId)?.id ?? "__new";

  const [step, setStep] = useState(pending ? 1 : 0);
  const [highest, setHighest] = useState(pending ? 1 : 0);
  const [host, setHost] = useState(defaultHostKey);
  const [mode, setMode] = useState<ImportMode>(initialMode);

  // Mode 1: Local folders (single path input + optional extra staged folders)
  const [path, setPath] = useState(pending?.command.path ?? initialPath ?? "");
  const [stagedFolders, setStagedFolders] = useState<StagedFolder[]>([]);

  // Mode 2: Root folder scan
  const [scanRootPath, setScanRootPath] = useState(initialPath ?? "");
  const [scanDepth, setScanDepth] = useState<1 | 2>(1);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<HostFsScanResult | null>(null);
  const [scanSelected, setScanSelected] = useState<Set<string>>(() => new Set());
  const [scanStrategy, setScanStrategy] = useState<ScanStrategy>("subs");

  // Mode 3: Clone GitHub / Git URL
  const [cloneUrl, setCloneUrl] = useState(initialCloneUrl ?? "");
  const [cloneParent, setCloneParent] = useState("");
  const [cloneBranch, setCloneBranch] = useState(initialCloneBranch ?? "");
  const [cloneDepth, setCloneDepth] = useState("");
  const [cloneIssue, setCloneIssue] = useState<{ field: CloneField } | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const cloneErrorId = `${pathId}-clone-error`;
  useEffect(() => {
    if (!cloneIssue) return;
    const input = document.getElementById(`${pathId}-clone-${cloneIssue.field}`);
    input?.focus({ preventScroll: true });
    input?.scrollIntoView?.({ block: "center", behavior: "instant" });
  }, [cloneIssue, pathId]);

  const [cloneProtocol, setCloneProtocol] = useState<"https" | "ssh">("https");
  const [ghQuery, setGhQuery] = useState("");
  const [ghState, setGhState] = useState<{ loading: boolean; data: GitHubRepoListResult | null }>({
    loading: false,
    data: null,
  });
  const [activeClone, setActiveClone] = useState<ActiveWorkspaceCloneState | null>(null);
  const [cancellingClone, setCancellingClone] = useState(false);
  const [fencedOpId, setFencedOpId] = useState<string | null>(null);
  const [reconcilingFence, setReconcilingFence] = useState(false);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Mode 4: New empty folder / git init
  const [emptyParent, setEmptyParent] = useState("");
  const [emptyFolderName, setEmptyFolderName] = useState("");
  const [emptyInitGit, setEmptyInitGit] = useState(true);
  const [emptyBranch, setEmptyBranch] = useState("main");

  // Remote inline directory browsers for scan/clone/empty when native OS picker is absent
  const [remoteBrowserSlot, setRemoteBrowserSlot] = useState<"scan" | "clone" | "empty" | null>(null);

  // Step 2: Project organization & cross-Host link
  const [project, setProject] = useState(initialProject);
  const [newProjectName, setNewProjectName] = useState("");
  const [name, setName] = useState(pending?.command.name ?? "");
  const [linkRemoteMatch, setLinkRemoteMatch] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{
    workspaceId: string | null;
    name: string;
    path: string;
    hostName: string;
    batchCount?: number;
    skippedCount?: number;
  } | null>(null);

  const steps = useMemo(
    () => [
      { id: "folder", label: t("create.ws.stepFolder") },
      { id: "organise", label: t("create.ws.stepOrganise") },
    ],
    [t],
  );

  const selectedSource = hostSources.find((source) => source.key === host) ?? hostSources[0];
  const resolvedHostKey = selectedSource?.key ?? host;
  const hostName = labels.name(selectedSource) || hostState.host?.name || t("host.localService");
  const multiHost = !!directory && hostSources.length > 1;
  const hostProjects = useMemo(
    () =>
      eligibleProjects.filter(
        (p) => !p.personal && (!directory || directory.sourceForProject(p.id)?.key === resolvedHostKey),
      ),
    [directory, eligibleProjects, resolvedHostKey],
  );
  const wsCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of hostState.workspaces) {
      if (!w.archived) counts.set(w.projectId, (counts.get(w.projectId) ?? 0) + 1);
    }
    return counts;
  }, [hostState.workspaces]);

  const effectiveProject = project === "__new" || hostProjects.some((p) => p.id === project) ? project : "__new";
  const targetClient = directory?.clientForHost?.(resolvedHostKey) ?? api.host.client;
  const isLocalHost = !directory || (selectedSource ? selectedSource.local : resolvedHostKey === "local");
  const canPick = !!pick && isLocalHost;
  const canBrowseRemote = !canPick && typeof targetClient.listDirectories === "function";
  const canScan = Boolean(targetClient.fsScan);
  const canCreateOnHost = true;

  const strategyThumb = useSlidingThumb<HTMLFieldSetElement>(scanStrategy, {
    active: step === 0 && mode === "scan" && Boolean(scanResult),
    measureDeps: `${resolvedHostKey}:${scanResult?.rootPath ?? ""}`,
  });

  const modeOptions = useMemo(
    () =>
      [
        {
          id: "local" as const,
          icon: "folderOpen" as IconName,
          label: t("create.multi.local"),
          desc: t("create.multi.localShortDesc"),
        },
        ...(canScan
          ? [
              {
                id: "scan" as const,
                icon: "search" as IconName,
                label: t("create.multi.scan"),
                desc: t("create.multi.scanShortDesc"),
              },
            ]
          : []),
        ...(canCreateOnHost
          ? [
              {
                id: "clone" as const,
                icon: "globe" as IconName,
                label: t("create.multi.clone"),
                desc: t("create.multi.cloneShortDesc"),
              },
              {
                id: "empty" as const,
                icon: "folderPlus" as IconName,
                label: t("create.multi.empty"),
                desc: t("create.multi.emptyShortDesc"),
              },
            ]
          : []),
      ] as const,
    [canScan, t],
  );

  const activeModeIcon: IconName =
    mode === "scan" ? "search" : mode === "clone" ? "globe" : mode === "empty" ? "folderPlus" : "folderOpen";

  const step1Heading = useMemo(() => {
    if (mode === "scan") return { title: t("create.scan.stepTitle"), sub: t("create.scan.stepSub") };
    if (mode === "clone") return { title: t("create.clone.stepTitle"), sub: t("create.clone.stepSub") };
    if (mode === "empty") return { title: t("create.empty.stepTitle"), sub: t("create.empty.stepSub") };
    return { title: t("create.ws.stepFolderTitle"), sub: t("create.ws.stepFolderSub") };
  }, [mode, t]);

  const onModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
    if (buttons.length < 2) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (idx < 0) return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = buttons[(idx + delta + buttons.length) % buttons.length];
    next?.focus();
    next?.click();
  };

  const addLocalPaths = (incoming: readonly string[]) => {
    const cleaned = incoming.map((p) => p.trim()).filter(Boolean);
    if (cleaned.length === 0) return;
    const currentSingle = path.trim();
    if (stagedFolders.length === 0 && !currentSingle && cleaned.length === 1 && cleaned[0]) {
      setPath(cleaned[0]);
      setError(null);
      return;
    }
    setStagedFolders((prev) => {
      const seen = new Set(prev.map((x) => x.path));
      const next = [...prev];
      if (currentSingle && !seen.has(currentSingle)) {
        seen.add(currentSingle);
        next.push({ path: currentSingle, name: workspaceNameFromPath(currentSingle) });
      }
      for (const p of cleaned) {
        if (!seen.has(p)) {
          seen.add(p);
          next.push({ path: p, name: workspaceNameFromPath(p) });
        }
      }
      return next;
    });
    setPath("");
    setError(null);
  };

  // Fetch GitHub repos lazily (debounced) when switching to clone mode
  useEffect(() => {
    if (mode !== "clone" || !targetClient.githubRepos) return;
    const ac = new AbortController();
    let cancelled = false;
    const trimmedQuery = ghQuery.trim();
    const delayMs = trimmedQuery ? 220 : 0;
    const timer = setTimeout(() => {
      if (cancelled) return;
      setGhState((prev) => ({ loading: prev.data === null, data: prev.data }));
      void targetClient
        .githubRepos?.({ ...(trimmedQuery ? { query: trimmedQuery } : {}), limit: 40, signal: ac.signal })
        .then((res) => {
          if (!cancelled) setGhState({ loading: false, data: res });
        })
        .catch(() => {
          if (!cancelled && !ac.signal.aborted) {
            setGhState((prev) => ({
              loading: false,
              data: prev.data ?? { available: false, reason: "error", repos: [] },
            }));
          }
        });
    }, delayMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      ac.abort();
    };
  }, [mode, targetClient, ghQuery]);

  // Recent parent directories on the selected Host for 1-click destination selection
  const recentParentDirs = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const w of hostState.workspaces) {
      if (w.archived || w.worktree) continue;
      if (directory && directory.sourceForWorkspace(w.id)?.key !== resolvedHostKey) continue;
      const parent = parentDirectoryOf(w.path);
      if (!parent || seen.has(parent)) continue;
      seen.add(parent);
      out.push(parent);
      if (out.length >= 4) break;
    }
    return out;
  }, [directory, hostState.workspaces, resolvedHostKey]);

  const activeBackgroundWorkspaceClones = useMemo(
    () =>
      Object.values(hostState.gitCloneProgress ?? {}).filter(
        (ev) => ev.scope === "workspace" && isClonePhaseActive(ev.phase) && ev.commandId !== activeClone?.commandId,
      ),
    [activeClone?.commandId, hostState.gitCloneProgress],
  );

  // Compute resolved items for batch/single registration or create
  const plannedLocalItems = useMemo<StagedFolder[]>(() => {
    const map = new Map<string, StagedFolder>();
    for (const item of stagedFolders) {
      const p = item.path.trim();
      if (p)
        map.set(p, {
          path: p,
          name: item.name.trim() || workspaceNameFromPath(p),
          githubSlug: item.githubSlug ?? null,
        });
    }
    if (path.trim() && !map.has(path.trim())) {
      map.set(path.trim(), { path: path.trim(), name: workspaceNameFromPath(path.trim()) });
    }
    return [...map.values()];
  }, [path, stagedFolders]);

  const plannedScanItems = useMemo<StagedFolder[]>(() => {
    if (!scanResult) return [];
    const out: StagedFolder[] = [];
    if (scanStrategy === "root" || scanStrategy === "both") {
      if (!scanResult.rootAlreadyRegistered) {
        out.push({
          path: scanResult.rootPath,
          name: workspaceNameFromPath(scanResult.rootPath),
          githubSlug: scanResult.rootGithub
            ? `${scanResult.rootGithub.owner}/${scanResult.rootGithub.repo}`.toLowerCase()
            : null,
        });
      }
    }
    if (scanStrategy === "subs" || scanStrategy === "both") {
      for (const entry of scanResult.entries) {
        if (!entry.alreadyRegistered && scanSelected.has(entry.path)) {
          out.push({
            path: entry.path,
            name: entry.name,
            githubSlug: entry.github ? `${entry.github.owner}/${entry.github.repo}`.toLowerCase() : null,
          });
        }
      }
    }
    return out;
  }, [scanResult, scanSelected, scanStrategy]);

  const cloneParsed = useMemo(() => normalizeGitCloneInput(cloneUrl), [cloneUrl]);
  const selectedGhRepo = useMemo(
    () =>
      cloneParsed.slug
        ? (ghState.data?.repos.find((r) => r.nameWithOwner.toLowerCase() === cloneParsed.slug) ?? null)
        : null,
    [cloneParsed.slug, ghState.data?.repos],
  );
  const cloneTargetPath = useMemo(
    () => (cloneParent.trim() && cloneParsed.repoName ? joinHostPath(cloneParent, cloneParsed.repoName) : ""),
    [cloneParent, cloneParsed.repoName],
  );
  const emptyTargetPath = useMemo(
    () => (emptyParent.trim() && emptyFolderName.trim() ? joinHostPath(emptyParent, emptyFolderName) : ""),
    [emptyParent, emptyFolderName],
  );

  // Detect GitHub repo matches on OTHER connected Hosts for Cross-Host CompositeProject link suggestion
  const detectedSlugs = useMemo(() => {
    const slugs = new Set<string>();
    if (mode === "clone" && cloneParsed.slug) slugs.add(cloneParsed.slug);
    if (mode === "scan") {
      for (const it of plannedScanItems) if (it.githubSlug) slugs.add(it.githubSlug);
    }
    return slugs;
  }, [mode, cloneParsed.slug, plannedScanItems]);

  const remoteGitHubMatch = useMemo(() => {
    if (!directory || detectedSlugs.size === 0) return null;
    for (const otherProj of hostState.projects) {
      if (otherProj.personal) continue;
      const otherSrc = directory.sourceForProject(otherProj.id);
      if (!otherSrc || otherSrc.key === resolvedHostKey) continue;
      const gh = resolveProjectGitHub(otherProj, hostState.workspaces);
      if (!gh) continue;
      const slug = `${gh.owner}/${gh.repo}`.toLowerCase();
      if (detectedSlugs.has(slug)) {
        return {
          project: otherProj,
          hostName: labels.name(otherSrc) || otherSrc.name,
          repo: `${gh.owner}/${gh.repo}`,
          groupKey: otherProj.groupKey || `github:${slug}`,
        };
      }
    }
    return null;
  }, [directory, detectedSlugs, hostState.projects, hostState.workspaces, resolvedHostKey, labels.name]);

  const derivedName = useMemo(() => {
    if (mode === "local") return plannedLocalItems[0]?.name ?? (path.trim() ? workspaceNameFromPath(path.trim()) : "");
    if (mode === "scan") return scanResult ? workspaceNameFromPath(scanResult.rootPath) : "";
    if (mode === "clone") return cloneParsed.repoName;
    return emptyFolderName.trim();
  }, [mode, plannedLocalItems, path, scanResult, cloneParsed.repoName, emptyFolderName]);

  const summaryPathLabel = useMemo(() => {
    if (mode === "local") {
      return plannedLocalItems.length > 1
        ? t("create.multi.stagedCount", { n: plannedLocalItems.length })
        : (plannedLocalItems[0]?.path ?? path.trim());
    }
    if (mode === "scan") {
      return `${scanResult?.rootPath ?? scanRootPath} (${plannedScanItems.length})`;
    }
    if (mode === "clone") return `${cloneParsed.displayUrl} → ${cloneTargetPath}`;
    return emptyTargetPath;
  }, [
    mode,
    plannedLocalItems,
    path,
    scanResult,
    scanRootPath,
    plannedScanItems.length,
    cloneParsed.displayUrl,
    cloneTargetPath,
    emptyTargetPath,
    t,
  ]);

  const openWorkspace = (id: string) => {
    api.setWs(id);
    api.go("workbench");
  };

  const runRootScan = async (explicitRoot?: string, explicitDepth?: 1 | 2) => {
    const rootToScan = (explicitRoot ?? scanRootPath).trim();
    if (!rootToScan || !targetClient.fsScan) return;
    setScanning(true);
    setError(null);
    try {
      const res = await targetClient.fsScan(rootToScan, { maxDepth: explicitDepth ?? scanDepth });
      setScanResult(res);
      const defaultSelected = new Set<string>();
      for (const e of res.entries) {
        if (!e.alreadyRegistered && (e.kind === "git-primary" || e.kind === "git-worktree")) {
          defaultSelected.add(e.path);
        }
      }
      if (defaultSelected.size === 0) {
        for (const e of res.entries) {
          if (!e.alreadyRegistered) defaultSelected.add(e.path);
        }
      }
      setScanSelected(defaultSelected);
      if (res.entries.length === 0) setScanStrategy("root");
      else setScanStrategy("subs");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setScanning(false);
    }
  };

  const reportCloneIssue = (field: CloneField) => {
    setError(null);
    if (field === "depth") setOptionsOpen(true);
    // Each submission must refocus the field, even when the same error persists.
    setCloneIssue({ field });
    return false;
  };

  const cloneFieldProps = (field: CloneField) => ({
    id: `${pathId}-clone-${field}`,
    "aria-invalid": cloneIssue?.field === field || undefined,
    "aria-describedby": cloneIssue?.field === field ? cloneErrorId : undefined,
  });

  const cloneFeedback = (field: CloneField) =>
    cloneIssue?.field === field ? (
      <span id={cloneErrorId} className="ws-clone-error" role="alert">
        <Icon name="info" cls="xs" />
        <span>
          {field === "url"
            ? t("create.clone.urlRequired")
            : field === "parent"
              ? t("create.clone.parentRequired")
              : t("clone.depthInvalid")}
        </span>
      </span>
    ) : null;

  const clearCloneIssue = (field: CloneField) => {
    if (cloneIssue?.field === field) setCloneIssue(null);
    if (error) setError(null);
  };

  const updateCloneParent = (value: string) => {
    setCloneParent(value);
    if (value.trim()) clearCloneIssue("parent");
  };

  const validateHostAndSource = () => {
    if (
      !pending &&
      directory &&
      (!selectedSource?.reference ||
        selectedSource.connection !== "live" ||
        (selectedSource.capabilities && !selectedSource.capabilities.includes("admin")) ||
        (selectedSource.authorization && selectedSource.authorization.scope !== "full"))
    ) {
      setError(t("host.registrationUnavailable"));
      return false;
    }
    if (mode === "local") {
      if (plannedLocalItems.length === 0) {
        setError(t("create.ws.pathRequired"));
        return false;
      }
    } else if (mode === "scan") {
      if (!scanResult) {
        setError(t("create.ws.pathRequired"));
        return false;
      }
      if (plannedScanItems.length === 0) {
        setError(t("create.scan.selectSome"));
        return false;
      }
    } else if (mode === "clone") {
      if (!cloneUrl.trim() || !cloneParsed.url || !cloneParsed.repoName) {
        return reportCloneIssue("url");
      }
      if (!cloneParent.trim()) {
        return reportCloneIssue("parent");
      }
      if (cloneDepth.trim()) {
        const parsedDepth = Number(cloneDepth.trim());
        if (!Number.isInteger(parsedDepth) || parsedDepth < 1 || parsedDepth > 1000) {
          return reportCloneIssue("depth");
        }
      }
    } else if (mode === "empty") {
      if (!emptyParent.trim() || !emptyFolderName.trim()) {
        setError(t("create.ws.pathRequired"));
        return false;
      }
    }
    setError(null);
    return true;
  };

  const advanceToOrganise = () => {
    if (!validateHostAndSource()) return;
    setCloneIssue(null);
    setStep(1);
    setHighest((prev) => Math.max(prev, 1));
  };

  const discardPending = () => {
    if (!pending || pending.sending) return;
    void api.overlays
      .confirm({
        title: t("host.discardWorkspaceRegistration"),
        body: t("host.discardWorkspaceRegistrationBody"),
        ok: t("host.discardWorkspaceRegistration"),
        danger: true,
      })
      .then((ok) => {
        if (!ok) return;
        api.ui.getState().set((state) => ({
          workspaceRegistration:
            state.workspaceRegistration?.command.commandId === pending.command.commandId
              ? null
              : state.workspaceRegistration,
        }));
        setError(null);
        setStep(0);
      });
  };

  const maybeLinkRemoteProject = async (createdProjId: string | null) => {
    if (!remoteGitHubMatch || !linkRemoteMatch || !createdProjId) return;
    const sharedKey = remoteGitHubMatch.groupKey;
    if (!remoteGitHubMatch.project.groupKey) {
      await runCommand(api.host, "project.setGroupKey", {
        projectId: remoteGitHubMatch.project.id,
        groupKey: sharedKey,
      }).catch(() => {});
    }
    await runCommand(api.host, "project.setGroupKey", {
      projectId: createdProjId,
      groupKey: sharedKey,
    }).catch(() => {});
  };

  const maybeLinkRemoteProjectRef = useRef(maybeLinkRemoteProject);
  maybeLinkRemoteProjectRef.current = maybeLinkRemoteProject;

  const activeCloneProgress = useMemo(
    () => findGitCloneProgress(hostState.gitCloneProgress, activeClone?.commandId),
    [activeClone?.commandId, hostState.gitCloneProgress],
  );
  const activeCloneOp = useMemo(
    () => (activeClone ? (hostState.worktreeOps?.find((op) => op.commandId === activeClone.commandId) ?? null) : null),
    [activeClone, hostState.worktreeOps],
  );

  // Seamless SSE + status-poll recovery when the HTTP POST for `workspace.create` drops mid-clone (`transportUnknown`).
  useEffect(() => {
    if (!activeClone?.reconnecting) return;

    const finalizeFromRecovery = (wsId: string | null, projId: string | null, finalPath: string) => {
      void maybeLinkRemoteProjectRef.current(projId ?? activeClone.targetProjectId);
      setActiveClone(null);
      setCancellingClone(false);
      setBusy(false);
      setDone({
        workspaceId: wsId,
        name: activeClone.name,
        path: finalPath,
        hostName: activeClone.hostName,
      });
    };

    if (activeCloneProgress?.phase === "completed" || activeCloneOp?.status === "completed") {
      finalizeFromRecovery(
        activeCloneProgress?.workspaceId ?? activeCloneOp?.workspaceId ?? null,
        activeCloneProgress?.projectId ?? activeCloneOp?.projectId ?? null,
        activeCloneProgress?.targetPath ?? activeCloneOp?.targetPath ?? activeClone.targetPath,
      );
      return;
    }

    if (activeCloneProgress?.phase === "cancelled") {
      setActiveClone(null);
      setCancellingClone(false);
      setBusy(false);
      setInfoNotice(t("clone.cancelledNotice"));
      return;
    }

    if (activeCloneProgress?.phase === "failed" || activeCloneOp?.status === "failed") {
      setActiveClone(null);
      setCancellingClone(false);
      setBusy(false);
      setError(activeCloneProgress?.error || activeCloneOp?.error || t("clone.phase.failed"));
      return;
    }

    if (activeCloneOp?.status === "unknown") {
      setActiveClone(null);
      setCancellingClone(false);
      setBusy(false);
      setFencedOpId(activeCloneOp.id);
      setError(activeCloneOp.error || t("host.registrationUnknown"));
      return;
    }

    let cancelled = false;
    const pollClient = directory?.clientForHost?.(activeClone.hostKey) ?? api.host.client;
    const poll = async () => {
      if (cancelled || !mountedRef.current) return;
      try {
        const receipt = (await pollClient.getReceipt?.(activeClone.commandId).catch(() => null)) ?? null;
        if (cancelled || !mountedRef.current) return;
        if (receipt?.status === "accepted") {
          finalizeFromRecovery(
            receipt.result?.workspaceId ?? null,
            receipt.result?.projectId ?? null,
            activeClone.targetPath,
          );
          return;
        }
        if (receipt?.status === "rejected" && receipt.error?.code !== "outcome_unknown") {
          setActiveClone(null);
          setCancellingClone(false);
          setBusy(false);
          if (receipt.error?.code === "git_clone_cancelled") {
            setInfoNotice(t("clone.cancelledNotice"));
          } else {
            if (receipt.error?.code === "worktree_destination_fenced" && receipt.result?.operationId) {
              setFencedOpId(receipt.result.operationId);
            }
            setError(receipt.error?.message ?? t("clone.phase.failed"));
          }
          return;
        }
        const statusRes = await pollClient.gitCloneStatus?.().catch(() => null);
        if (cancelled || !mountedRef.current || !statusRes) return;
        const found = statusRes.operations.find((op) => op.commandId === activeClone.commandId);
        if (found?.phase === "completed") {
          finalizeFromRecovery(
            found.workspaceId ?? null,
            found.projectId ?? null,
            found.targetPath ?? activeClone.targetPath,
          );
        } else if (found?.phase === "cancelled") {
          setActiveClone(null);
          setCancellingClone(false);
          setBusy(false);
          setInfoNotice(t("clone.cancelledNotice"));
        } else if (found?.phase === "failed") {
          setActiveClone(null);
          setCancellingClone(false);
          setBusy(false);
          setError(found.error || t("clone.phase.failed"));
        }
      } catch {
        // Keep waiting until Host reconnects or user cancels.
      }
    };

    const timer = setInterval(() => void poll(), 2_500);
    void poll();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeClone, activeCloneOp, activeCloneProgress, api.host.client, directory, t]);

  const handleCancelActiveClone = async () => {
    if (!activeClone || cancellingClone) return;
    setCancellingClone(true);
    const cancelClient = directory?.clientForHost?.(activeClone.hostKey) ?? api.host.client;
    try {
      await cancelClient.cancelGitClone?.({
        ...(activeCloneProgress?.operationId ? { operationId: activeCloneProgress.operationId } : {}),
        commandId: activeClone.commandId,
        hostKey: activeClone.hostKey,
      });
    } catch {
      // If cancel RPC failed because Host is already gone, exit reconnecting state cleanly.
      if (mountedRef.current && activeClone.reconnecting) {
        setActiveClone(null);
        setBusy(false);
        setCancellingClone(false);
      }
    }
  };

  const handleRunCloneInBackground = () => {
    if (!activeClone) return;
    watchBackgroundWorkspaceClone(api, { commandId: activeClone.commandId, name: activeClone.name });
    api.overlays.toast(t("clone.backgroundToast", { name: activeClone.name }), { kind: "info" });
    close();
  };

  const handleReconcileFence = async () => {
    if (!fencedOpId || reconcilingFence) return;
    setReconcilingFence(true);
    setError(null);
    try {
      const current = api.host.getState();
      const selected = current.hostSources?.find((row) => row.key === resolvedHostKey);
      const ref = selected?.reference ?? undefined;
      const runner: Pick<typeof api.host, "command"> = directory
        ? { command: (cmdType, cmdInput, id) => directory.commandOn(resolvedHostKey, cmdType, cmdInput, id, ref) }
        : api.host;
      const res = await runCommand(runner, "workspace.reconcile", { operationId: fencedOpId });
      if (res.error) {
        setError(res.error);
        return;
      }
      setFencedOpId(null);
      const wsId = res.receipt?.result?.workspaceId ?? null;
      if (wsId) {
        setDone({
          workspaceId: wsId,
          name: name.trim() || derivedName || workspaceNameFromPath(cloneTargetPath),
          path: cloneTargetPath,
          hostName,
        });
      } else {
        api.overlays.toast(t("orch.reconciled"), { kind: "ok" });
      }
    } finally {
      if (mountedRef.current) setReconcilingFence(false);
    }
  };

  const submitRegistration = async () => {
    if (busy) return;
    const current = api.host.getState();
    const activePending = api.ui.getState().workspaceRegistration;
    if (activePending?.sending) {
      setError(t("plans.waitingReceipt"));
      return;
    }
    const targetHost = activePending?.host ?? resolvedHostKey;
    const selected = current.hostSources?.find((row) => row.key === targetHost);
    const currentReference =
      selected?.reference ?? (current.host ? JSON.stringify([current.host.id, current.host.dataEpoch]) : null);
    const reference = activePending ? activePending.reference : currentReference;
    const targetRunner: Pick<typeof api.host, "command"> = directory
      ? {
          command: (cmdType, cmdInput, id) =>
            directory.commandOn(targetHost, cmdType, cmdInput, id, reference ?? undefined),
        }
      : api.host;
    const targetProjectId = !effectiveProject || effectiveProject === "__new" ? null : effectiveProject;
    const resolvedHostName =
      labels.name(current.hostSources?.find((source) => source.key === targetHost)) ||
      current.host?.name ||
      t("host.localService");

    // Batch paths (multi-folder local OR root scan)
    if (!activePending && ((mode === "local" && plannedLocalItems.length > 1) || mode === "scan")) {
      const items = mode === "scan" ? plannedScanItems : plannedLocalItems;
      const firstItem = items[0];
      if (!firstItem) {
        setError(t("create.scan.selectSome"));
        return;
      }
      setBusy(true);
      setError(null);
      try {
        const res = await runCommand(targetRunner, "workspace.addBatch", {
          projectId: targetProjectId,
          createProject: !targetProjectId
            ? {
                name: newProjectName.trim() || derivedName || firstItem.name,
                ...(remoteGitHubMatch && linkRemoteMatch ? { groupKey: remoteGitHubMatch.groupKey } : {}),
              }
            : null,
          items: items.map((it) => ({ path: it.path, name: it.name })),
        });
        if (res.error || !res.receipt) {
          setError(res.error ?? t("host.registrationUnavailable"));
          return;
        }
        const createdIds = (res.receipt.result?.createdWorkspaceIds ?? "").split(",").filter(Boolean);
        const skippedIds = (res.receipt.result?.skippedAlreadyRegistered ?? "").split(",").filter(Boolean);
        const outProjId = res.receipt.result?.projectId ?? targetProjectId;
        await maybeLinkRemoteProject(outProjId);
        setDone({
          workspaceId: createdIds[0] ?? skippedIds[0] ?? null,
          name: newProjectName.trim() || derivedName || firstItem.name,
          path: summaryPathLabel,
          hostName: resolvedHostName,
          batchCount: createdIds.length,
          skippedCount: skippedIds.length,
        });
      } finally {
        setBusy(false);
      }
      return;
    }

    // Two-phase workspace.create (clone or empty/git-init)
    if (!activePending && (mode === "clone" || mode === "empty")) {
      const targetPath = mode === "clone" ? cloneTargetPath : emptyTargetPath;
      if (!targetPath) {
        setError(t("create.ws.pathRequired"));
        return;
      }
      const trimmedDepth = cloneDepth.trim();
      const explicitDepth = trimmedDepth ? Number(trimmedDepth) : undefined;
      if (
        mode === "clone" &&
        trimmedDepth &&
        (!Number.isInteger(explicitDepth) || (explicitDepth ?? 0) < 1 || (explicitDepth ?? 0) > 1000)
      ) {
        setError(t("clone.depthInvalid"));
        return;
      }
      const effectiveBranch = cloneBranch.trim() || cloneParsed.branch || undefined;
      const effectiveDepth = explicitDepth ?? cloneParsed.depth ?? undefined;
      const resolvedName = name.trim() || derivedName || workspaceNameFromPath(targetPath);
      const cmdId = newCommandId();

      setBusy(true);
      setError(null);
      setInfoNotice(null);
      setFencedOpId(null);
      setCancellingClone(false);
      if (mode === "clone") {
        setActiveClone({
          commandId: cmdId,
          targetPath,
          hostKey: targetHost,
          hostName: resolvedHostName,
          name: resolvedName,
          label: cloneParsed.slug ?? cloneParsed.displayUrl,
          targetProjectId,
          startedAt: Date.now(),
          reconnecting: false,
        });
      }

      let handoffToRecovery = false;
      try {
        const res = await runCommand(
          targetRunner,
          "workspace.create",
          {
            projectId: targetProjectId,
            path: targetPath,
            name: name.trim() || (mode === "clone" ? cloneParsed.repoName : emptyFolderName.trim()) || null,
            mode:
              mode === "clone"
                ? {
                    kind: "clone",
                    url: cloneParsed.url,
                    ...(effectiveBranch ? { branch: effectiveBranch } : {}),
                    ...(effectiveDepth ? { depth: effectiveDepth } : {}),
                  }
                : {
                    kind: "empty",
                    initGit: emptyInitGit,
                    ...(emptyInitGit && emptyBranch.trim() ? { defaultBranch: emptyBranch.trim() } : {}),
                  },
          },
          cmdId,
        );
        if (!mountedRef.current) return;
        if (res.transportUnknown) {
          if (mode === "clone") {
            handoffToRecovery = true;
            setActiveClone((prev) => (prev && prev.commandId === cmdId ? { ...prev, reconnecting: true } : prev));
            return;
          }
          setError(t("host.registrationUnknown"));
          return;
        }
        if (res.receipt?.error?.code === "git_clone_cancelled") {
          setInfoNotice(t("clone.cancelledNotice"));
          return;
        }
        if (res.receipt?.error?.code === "worktree_destination_fenced") {
          const opIdFromErr =
            res.receipt.result?.operationId ??
            api.host
              .getState()
              .worktreeOps?.find(
                (op) => op.kind === "workspace_create" && (op.status === "pending" || op.status === "unknown"),
              )?.id ??
            null;
          setFencedOpId(opIdFromErr);
          setError(res.error ?? t("clone.fencedHint"));
          return;
        }
        if (res.error || !res.receipt) {
          setError(res.error ?? t("host.registrationUnavailable"));
          return;
        }
        const wsId = res.receipt.result?.workspaceId ?? null;
        const projId = res.receipt.result?.projectId ?? targetProjectId;
        await maybeLinkRemoteProject(projId);
        if (!mountedRef.current) return;
        setDone({
          workspaceId: wsId,
          name: resolvedName,
          path: targetPath,
          hostName: resolvedHostName,
        });
      } finally {
        if (mountedRef.current && !handoffToRecovery) {
          setActiveClone(null);
          setCancellingClone(false);
          setBusy(false);
        }
      }
      return;
    }

    // Classic single-folder workspace.add with full durable workspaceRegistration recovery
    const singlePath = activePending?.command.path ?? plannedLocalItems[0]?.path ?? path.trim();
    const command: CommandOf<"workspace.add"> = activePending?.command ?? {
      type: "workspace.add",
      commandId: newCommandId(),
      path: singlePath,
      projectId: targetProjectId,
      name: name.trim() || null,
    };
    if (!command.path) {
      setError(t("create.ws.pathRequired"));
      setStep(0);
      return;
    }
    if (
      !activePending &&
      directory &&
      (!selected?.reference ||
        selected.connection !== "live" ||
        (selected.capabilities && !selected.capabilities.includes("admin")) ||
        (selected.authorization && selected.authorization.scope !== "full"))
    ) {
      setError(t("host.registrationUnavailable"));
      return;
    }
    if (!directory && activePending && reference !== currentReference) {
      setError(t("host.registrationUnavailable"));
      return;
    }

    setBusy(true);
    setError(null);
    try {
      let receipt = activePending
        ? directory && reference
          ? await directory.recoverOn(targetHost, reference, command.commandId)
          : ((await api.host.recoverReceipt?.(command)) ?? null)
        : null;
      if (
        activePending &&
        !receipt &&
        !(await api.overlays.confirm({
          title: t("host.sendOriginal"),
          body: t("host.sendOriginalBody"),
          ok: t("host.sendOriginal"),
        }))
      ) {
        setError(t("host.receiptNotFound"));
        return;
      }
      if (!receipt) {
        const { type, commandId, ...input } = command;
        api.ui
          .getState()
          .set(() => ({ workspaceRegistration: { host: targetHost, reference, command, sending: true } }));
        const r = await runCommand(
          directory
            ? {
                command: (cmdType, cmdInput, id) =>
                  directory.commandOn(targetHost, cmdType, cmdInput, id, reference ?? undefined),
              }
            : api.host,
          type,
          input,
          commandId,
        );
        if (r.transportUnknown) {
          api.ui
            .getState()
            .set(() => ({ workspaceRegistration: { host: targetHost, reference, command, sending: false } }));
          setError(t("host.registrationUnknown"));
          return;
        }
        api.ui.getState().set(() => ({ workspaceRegistration: null }));
        receipt = r.receipt;
        if (!receipt) {
          setError(r.error ?? t("host.registrationUnavailable"));
          return;
        }
      }
      api.ui.getState().set(() => ({ workspaceRegistration: null }));
      const wsId = receipt.result?.workspaceId ?? null;
      if (receipt.status !== "accepted") {
        if (receipt.error?.code === "already_registered" && wsId) {
          api.overlays.toast(receipt.error.message, {
            action: { label: t("host.openWorkspace"), run: () => openWorkspace(wsId) },
          });
          close();
          return;
        }
        setError(receipt.error?.message ?? t("host.registrationUnavailable"));
        return;
      }
      const finalName = command.name || workspaceNameFromPath(command.path);
      setDone({ workspaceId: wsId, name: finalName, path: command.path, hostName: resolvedHostName });
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <div className="wiz-form">
        <WizardDone
          icon="folder"
          title={
            done.batchCount !== undefined
              ? t("create.batch.doneTitle", { n: done.batchCount })
              : t("create.ws.doneTitle")
          }
          sub={
            done.batchCount !== undefined
              ? t("create.batch.doneSub", { host: done.hostName, skipped: done.skippedCount ?? 0 })
              : t("create.ws.doneSub", { name: done.name, host: done.hostName })
          }
          detail={
            <WizardFacts
              items={[
                { label: t("create.ws.path"), value: done.path, mono: true },
                { label: t("create.ws.hostLabel"), value: done.hostName },
              ]}
            />
          }
          actions={
            <>
              <button
                type="button"
                className="btn ghost"
                onClick={() => {
                  if (done.workspaceId) openWorkspace(done.workspaceId);
                  close();
                }}
              >
                {t("wizard.done")}
              </button>
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  close();
                  if (done.workspaceId) {
                    api.setWs(done.workspaceId);
                    api.actions.newAgent(done.workspaceId);
                  } else {
                    api.go("workbench");
                  }
                }}
              >
                <Icon name="sparkles" cls="sm" />
                {t("create.ws.startAgent")}
              </button>
            </>
          }
        />
      </div>
    );
  }

  if (activeClone) {
    return (
      <div className="wiz-form">
        <WizardHead title={t("clone.progressTitle")} sub={t("clone.progressSub", { host: activeClone.hostName })} />
        <div className="wiz-body">
          <CloneProgressCard
            progress={activeCloneProgress}
            fallbackLabel={activeClone.label}
            targetPath={activeClone.targetPath}
            startedAt={activeClone.startedAt}
            statusHint={activeClone.reconnecting ? t("clone.reconnecting", { host: activeClone.hostName }) : null}
            cancelling={cancellingClone}
            onCancel={() => void handleCancelActiveClone()}
            onBackground={handleRunCloneInBackground}
          />
          <WizardFacts
            items={[
              { label: t("create.clone.destPreview"), value: activeClone.targetPath, mono: true },
              { label: t("create.ws.hostLabel"), value: activeClone.hostName },
            ]}
          />
        </div>
      </div>
    );
  }

  if (pending) {
    return (
      <form
        className="wiz-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submitRegistration();
        }}
      >
        <WizardHead title={t("create.ws.pendingTitle")} sub={t("host.registrationUnknown")} />
        <div className="wiz-body">
          <WizardFacts
            items={[
              { label: t("create.ws.path"), value: pending.command.path, mono: true },
              {
                label: t("create.ws.hostLabel"),
                value: labels.name(hostSources.find((s) => s.key === pending.host)) || hostName,
              },
              { label: t("host.operation"), value: pending.command.commandId, mono: true },
            ]}
          />
          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
        </div>
        <WizardFooter
          left={
            <button type="button" className="btn danger" disabled={busy || pending.sending} onClick={discardPending}>
              {t("host.discardWorkspaceRegistration")}
            </button>
          }
          onCancel={close}
          cancelDisabled={busy}
          primaryLabel={t("host.operationQuery")}
          primaryDisabled={busy || pending.sending}
        />
      </form>
    );
  }

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (step === 0) advanceToOrganise();
    else void submitRegistration();
  };

  const renderScanGroup = (title: string, entries: HostFsScanEntry[]) => {
    if (entries.length === 0) return null;
    return (
      <div className="scan-group">
        <div className="scan-group-h">{title}</div>
        <div className="scan-group-list">
          {entries.map((entry) => {
            const checked = !entry.alreadyRegistered && scanSelected.has(entry.path);
            return (
              <button
                key={entry.path}
                type="button"
                aria-pressed={checked}
                disabled={entry.alreadyRegistered}
                className={`scan-item${checked ? " is-checked" : ""}${entry.alreadyRegistered ? " is-reg" : ""}`}
                onClick={() => {
                  setScanSelected((prev) => {
                    const next = new Set(prev);
                    if (next.has(entry.path)) next.delete(entry.path);
                    else next.add(entry.path);
                    return next;
                  });
                }}
              >
                <span className="wiz-check" aria-hidden="true">
                  {checked ? <Icon name="check" cls="xs" /> : null}
                </span>
                <Icon name={entry.kind === "folder" ? "folder" : "branch"} cls="xs" />
                <span className="ell">{entry.relativePath}</span>
                {entry.branch ? <span className="scan-pill mono">{entry.branch}</span> : null}
                {entry.alreadyRegistered ? <span className="scan-pill">{t("create.scan.registered")}</span> : null}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  const selectableScanEntries = (scanResult?.entries ?? []).filter((e) => !e.alreadyRegistered);
  const allScanSelected =
    selectableScanEntries.length > 0 && selectableScanEntries.every((e) => scanSelected.has(e.path));
  const selectedScanCount = selectableScanEntries.filter((e) => scanSelected.has(e.path)).length;
  const scanStrategyDesc =
    scanStrategy === "root"
      ? t("create.scan.stratRootDesc")
      : scanStrategy === "both"
        ? t("create.scan.stratBothDesc")
        : t("create.scan.stratSubsDesc");
  const trimmedLocalPath = path.trim();
  const resolvedLocalName = trimmedLocalPath ? workspaceNameFromPath(trimmedLocalPath) : "";
  const effectiveCloneBranchPreview = cloneBranch.trim() || cloneParsed.branch;
  const effectiveCloneDepthPreview = cloneDepth.trim() || (cloneParsed.depth ? String(cloneParsed.depth) : "");
  const cloneOptionsSummary = [
    effectiveCloneBranchPreview ? effectiveCloneBranchPreview : null,
    effectiveCloneDepthPreview ? `depth ${effectiveCloneDepthPreview}` : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const isBatchCommit = (mode === "local" && plannedLocalItems.length > 1) || mode === "scan";
  const batchCount = mode === "scan" ? plannedScanItems.length : plannedLocalItems.length;
  const step2PrimaryLabel =
    mode === "clone"
      ? t("create.ws.okClone")
      : mode === "empty"
        ? t("create.ws.okEmpty")
        : isBatchCommit
          ? t("create.ws.okBatch", { n: batchCount })
          : t("create.ws.ok");
  const step2Notice =
    mode === "clone"
      ? t("create.ws.noticeClone", { host: hostName, path: cloneTargetPath || cloneParsed.repoName })
      : mode === "empty"
        ? t(emptyInitGit ? "create.ws.noticeEmptyGit" : "create.ws.noticeEmptyPlain", {
            host: hostName,
            path: emptyTargetPath || emptyFolderName.trim(),
          })
        : isBatchCommit
          ? t("create.ws.noticeBatch", { host: hostName, n: batchCount })
          : t("create.ws.notice", { host: hostName });

  const hostStatusMeta = (
    source: HostSourceSummary,
    usable: boolean,
  ): { tone: "live" | "warn" | "off"; label: string } => {
    if (usable) {
      return { tone: "live", label: t(source.local ? "create.ws.hostLocal" : "create.ws.hostRemote") };
    }
    if (source.connection === "connecting" || source.connection === "reconnecting") {
      return { tone: "warn", label: t("create.ws.hostConnecting") };
    }
    if (source.connection !== "live") {
      return { tone: "off", label: t("create.ws.hostOffline") };
    }
    if (
      (source.capabilities && !source.capabilities.includes("admin")) ||
      (source.authorization && source.authorization.scope !== "full")
    ) {
      return { tone: "off", label: t("create.ws.hostNoAdmin") };
    }
    return { tone: "off", label: t("create.ws.hostUnavailable") };
  };

  return (
    <form className="wiz-form" onSubmit={handleSubmit}>
      <WizardRail
        steps={steps}
        current={step}
        highest={highest}
        disabled={busy}
        onSelect={(index) => {
          if (step === 0 && index === 1 && mode === "clone") {
            advanceToOrganise();
            return;
          }
          setError(null);
          setStep(index);
        }}
      />

      {step === 0 ? (
        <WizardStep stepKey="folder">
          <WizardHead
            title={step1Heading.title}
            sub={mode === "clone" ? undefined : step1Heading.sub}
            badge={
              mode === "clone" && !multiHost ? <span title={t("create.ws.hostLabel")}>{hostName}</span> : undefined
            }
          />

          {activeBackgroundWorkspaceClones.length > 0 ? (
            <div className="ws-bg-clones">
              {activeBackgroundWorkspaceClones.map((bg) => (
                <CloneProgressCard
                  key={bg.operationId}
                  compact
                  progress={bg}
                  fallbackTitle={t("clone.activeInBackground", { host: hostName })}
                  onCancel={() =>
                    void targetClient.cancelGitClone?.({
                      operationId: bg.operationId,
                      ...(bg.commandId ? { commandId: bg.commandId } : {}),
                    })
                  }
                />
              ))}
            </div>
          ) : null}

          {multiHost ? (
            <div className="field">
              <span className="lbl">{t("create.ws.hostLabel")}</span>
              <WizardOptionGroup mode="radio" layout="grid" label={t("create.ws.hostLabel")}>
                {hostSources.map((source) => {
                  const usable =
                    !!source.reference &&
                    source.connection === "live" &&
                    (!source.capabilities || source.capabilities.includes("admin")) &&
                    (!source.authorization || source.authorization.scope === "full");
                  const status = hostStatusMeta(source, usable);
                  return (
                    <WizardOptionCard
                      key={source.key}
                      compact
                      icon={source.local ? "monitor" : "server"}
                      title={labels.name(source) || t("host.localService")}
                      description={
                        <span className="ws-host-status">
                          <span className={`ws-host-dot is-${status.tone}`} aria-hidden="true" />
                          <span>{status.label}</span>
                        </span>
                      }
                      selected={resolvedHostKey === source.key}
                      disabled={!usable}
                      onSelect={() => {
                        setHost(source.key);
                        setCloneIssue(null);
                        setScanResult(null);
                        setScanSelected(new Set());
                        setRemoteBrowserSlot(null);
                        setError(null);
                      }}
                    />
                  );
                })}
              </WizardOptionGroup>
            </div>
          ) : mode !== "clone" ? (
            <div className="wiz-host-pill">
              <Icon name={isLocalHost ? "monitor" : "server"} cls="xs" />
              <span>{t("create.ws.hostLabel")}</span>
              <b>{hostName}</b>
            </div>
          ) : null}

          {modeOptions.length > 1 ? (
            <div className="field">
              <span className="lbl">{t("create.multi.sourceMode")}</span>
              <div
                className="ws-mode-grid"
                data-compact={mode === "clone" || undefined}
                role="radiogroup"
                aria-label={t("create.multi.sourceMode")}
                data-count={modeOptions.length}
                onKeyDown={onModeKeyDown}
              >
                {modeOptions.map((opt) => {
                  const active = mode === opt.id;
                  return (
                    // biome-ignore lint/a11y/useSemanticElements: visual mode choice card with roving arrow-key navigation
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className="ws-mode-card"
                      onClick={() => {
                        setMode(opt.id);
                        if (!active) setCloneIssue(null);
                        setRemoteBrowserSlot(null);
                        setError(null);
                      }}
                    >
                      <span className="ws-mode-ic" aria-hidden="true">
                        <Icon name={opt.icon} cls="xs" />
                      </span>
                      <span className="ws-mode-copy">
                        <span className="ws-mode-title ell">{opt.label}</span>
                        <span className="ws-mode-desc ell">{opt.desc}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="ws-mode-panel" key={mode}>
            {mode === "local" ? (
              <div className="ws-panel-stack">
                {canPick ? (
                  <>
                    <div className="ws-field-head">
                      <label htmlFor={pathId}>{t("create.ws.pathField")}</label>
                      {pickMany ? (
                        <button
                          type="button"
                          className="ws-head-act"
                          onClick={() =>
                            void pickMany().then((pickedList) => {
                              if (!pickedList?.length) return;
                              addLocalPaths(pickedList);
                            })
                          }
                        >
                          <Icon name="plus" cls="xs" />
                          <span>
                            {stagedFolders.length > 0 ? t("create.multi.addMore") : t("create.multi.pickMany")}
                          </span>
                        </button>
                      ) : null}
                    </div>
                    <div className="ws-path-row">
                      <input
                        id={pathId}
                        className="input mono"
                        value={path}
                        placeholder={t("create.ws.pathPlaceholder")}
                        aria-invalid={!!error || undefined}
                        onChange={(event) => {
                          setPath(event.currentTarget.value);
                          if (error) setError(null);
                        }}
                      />
                      {stagedFolders.length > 0 && trimmedLocalPath ? (
                        <button
                          type="button"
                          className="btn ws-pick-btn"
                          onClick={() => addLocalPaths([trimmedLocalPath])}
                        >
                          <Icon name="plus" cls="xs" />
                          <span>{t("create.multi.addTyped")}</span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn ws-pick-btn"
                        onClick={() =>
                          void pick?.().then((picked) => {
                            if (!picked) return;
                            if (stagedFolders.length > 0) addLocalPaths([picked]);
                            else {
                              setPath(picked);
                              setError(null);
                            }
                          })
                        }
                      >
                        <Icon name="folder" cls="xs" />
                        <span>{t("create.ws.pick")}</span>
                      </button>
                    </div>
                    {stagedFolders.length === 0 && resolvedLocalName ? (
                      <div className="ws-path-preview">
                        <Icon name="folderOpen" cls="xs" />
                        <span className="ws-path-preview-lbl">{t("create.ws.willName")}</span>
                        <b className="ell">{resolvedLocalName}</b>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div className="ws-field-head">
                      <span className="lbl">{t("create.ws.pathField")}</span>
                    </div>
                    <RemoteDirBrowser
                      key={resolvedHostKey}
                      client={targetClient}
                      value={path}
                      onChange={(nextPath) => {
                        setPath(nextPath);
                        if (error) setError(null);
                      }}
                      placeholder={t("create.ws.pathPlaceholder")}
                    />
                    {typeof targetClient.listDirectories !== "function" ? (
                      <span className="help">{t("create.ws.noPicker")}</span>
                    ) : null}
                  </>
                )}
                {stagedFolders.length > 0 ? (
                  <div className="staged-folders">
                    <div className="staged-folders-bar">
                      <span className="staged-folders-h">
                        <span>{t("create.multi.selectedFolders")}</span>
                        <span className="ws-count-pill num">{stagedFolders.length}</span>
                      </span>
                      <button
                        type="button"
                        className="ws-text-btn"
                        onClick={() => {
                          setStagedFolders([]);
                          setError(null);
                        }}
                      >
                        {t("create.multi.clearAll")}
                      </button>
                    </div>
                    <div className="staged-folders-list">
                      {stagedFolders.map((item) => (
                        <div key={item.path} className="staged-folder-row">
                          <span className="staged-folder-ic" aria-hidden="true">
                            <Icon name="folder" cls="xs" />
                          </span>
                          <span className="staged-folder-copy">
                            <b className="ell">{item.name}</b>
                            <span className="mono ell" title={item.path}>
                              {compactDisplayPath(item.path, 48)}
                            </span>
                          </span>
                          <button
                            type="button"
                            className="ibtn xs"
                            aria-label={t("create.multi.removeFolder")}
                            onClick={() => setStagedFolders((prev) => prev.filter((x) => x.path !== item.path))}
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === "scan" ? (
              <div className="ws-panel-stack">
                <div className="ws-field-head">
                  <label htmlFor={`${pathId}-scan`}>{t("create.scan.root")}</label>
                  <div className="ws-depth-wrap">
                    <span className="ws-depth-lbl">{t("create.scan.depthLabel")}</span>
                    <div className="seg ws-depth-seg">
                      <button
                        type="button"
                        aria-pressed={scanDepth === 1}
                        onClick={() => {
                          setScanDepth(1);
                          if (scanRootPath.trim()) void runRootScan(scanRootPath, 1);
                        }}
                      >
                        {t("create.scan.depth1")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={scanDepth === 2}
                        onClick={() => {
                          setScanDepth(2);
                          if (scanRootPath.trim()) void runRootScan(scanRootPath, 2);
                        }}
                      >
                        {t("create.scan.depth2")}
                      </button>
                    </div>
                  </div>
                </div>
                <div className="ws-path-row">
                  <input
                    id={`${pathId}-scan`}
                    className="input mono"
                    value={scanRootPath}
                    placeholder={t("create.ws.pathPlaceholder")}
                    onChange={(e) => {
                      setScanRootPath(e.currentTarget.value);
                      if (error) setError(null);
                    }}
                  />
                  {canPick ? (
                    <button
                      type="button"
                      className="btn ws-pick-btn"
                      onClick={() =>
                        void pick?.().then((picked) => {
                          if (!picked) return;
                          setScanRootPath(picked);
                          void runRootScan(picked, scanDepth);
                        })
                      }
                    >
                      <Icon name="folder" cls="xs" />
                      <span>{t("create.ws.pick")}</span>
                    </button>
                  ) : canBrowseRemote ? (
                    <button
                      type="button"
                      className="btn ws-pick-btn"
                      aria-expanded={remoteBrowserSlot === "scan"}
                      onClick={() => setRemoteBrowserSlot((prev) => (prev === "scan" ? null : "scan"))}
                    >
                      <Icon name="folder" cls="xs" />
                      <span>
                        {remoteBrowserSlot === "scan" ? t("create.ws.hideBrowser") : t("create.ws.browseRemote")}
                      </span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn primary ws-scan-btn"
                    disabled={scanning || !scanRootPath.trim()}
                    onClick={() => void runRootScan()}
                  >
                    {scanning ? <span className="spin" /> : <Icon name="search" cls="xs" />}
                    <span>{scanning ? t("create.scan.scanning") : t("create.scan.run")}</span>
                  </button>
                </div>
                {canBrowseRemote && remoteBrowserSlot === "scan" ? (
                  <RemoteDirBrowser
                    key={`scan:${resolvedHostKey}`}
                    client={targetClient}
                    value={scanRootPath}
                    onChange={(nextPath) => {
                      setScanRootPath(nextPath);
                      if (error) setError(null);
                    }}
                    onSelect={(picked) => {
                      setScanRootPath(picked);
                      setRemoteBrowserSlot(null);
                      void runRootScan(picked, scanDepth);
                    }}
                    placeholder={t("create.ws.pathPlaceholder")}
                  />
                ) : null}

                {scanResult ? (
                  <div className="ws-scan-results">
                    <div className="ws-scan-strategy">
                      <span className="ws-sub-lbl">{t("create.scan.strategy")}</span>
                      <fieldset
                        ref={strategyThumb.trackRef}
                        className="seg wiz-mode-tabs ws-strategy-seg"
                        aria-label={t("create.scan.strategy")}
                      >
                        <span ref={strategyThumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
                        <button
                          ref={strategyThumb.setItemRef("subs")}
                          type="button"
                          aria-pressed={scanStrategy === "subs"}
                          onClick={() => setScanStrategy("subs")}
                        >
                          <Icon name="tree" cls="xs" />
                          <span>{t("create.scan.stratSubs")}</span>
                        </button>
                        <button
                          ref={strategyThumb.setItemRef("root")}
                          type="button"
                          aria-pressed={scanStrategy === "root"}
                          onClick={() => setScanStrategy("root")}
                        >
                          <Icon name="folder" cls="xs" />
                          <span>{t("create.scan.stratRoot")}</span>
                        </button>
                        <button
                          ref={strategyThumb.setItemRef("both")}
                          type="button"
                          aria-pressed={scanStrategy === "both"}
                          onClick={() => setScanStrategy("both")}
                        >
                          <Icon name="panels" cls="xs" />
                          <span>{t("create.scan.stratBoth")}</span>
                        </button>
                      </fieldset>
                      <span className="ws-sub-help">{scanStrategyDesc}</span>
                    </div>

                    {scanStrategy !== "root" ? (
                      scanResult.entries.length === 0 ? (
                        <div className="help">{t("create.scan.empty")}</div>
                      ) : (
                        <>
                          {selectableScanEntries.length > 0 ? (
                            <div className="ws-scan-bar">
                              <span className="ws-scan-summary num">
                                {t("create.scan.summary", {
                                  selected: selectedScanCount,
                                  total: selectableScanEntries.length,
                                })}
                              </span>
                              <button
                                type="button"
                                className="ws-text-btn"
                                onClick={() => {
                                  if (allScanSelected) setScanSelected(new Set());
                                  else setScanSelected(new Set(selectableScanEntries.map((e) => e.path)));
                                }}
                              >
                                {allScanSelected ? t("create.scan.deselectAll") : t("create.scan.selectAll")}
                              </button>
                            </div>
                          ) : null}
                          <div className="wiz-scroll">
                            {renderScanGroup(
                              t("create.scan.groupRepos", {
                                n: scanResult.entries.filter((e) => e.kind === "git-primary").length,
                              }),
                              scanResult.entries.filter((e) => e.kind === "git-primary"),
                            )}
                            {renderScanGroup(
                              t("create.scan.groupWorktrees", {
                                n: scanResult.entries.filter((e) => e.kind === "git-worktree").length,
                              }),
                              scanResult.entries.filter((e) => e.kind === "git-worktree"),
                            )}
                            {renderScanGroup(
                              t("create.scan.groupFolders", {
                                n: scanResult.entries.filter((e) => e.kind === "folder").length,
                              }),
                              scanResult.entries.filter((e) => e.kind === "folder"),
                            )}
                          </div>
                          {scanResult.truncated ? <span className="help">{t("create.scan.truncated")}</span> : null}
                        </>
                      )
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            {mode === "clone" ? (
              <div className="ws-panel-stack">
                <div className="ws-panel-field">
                  <div className="ws-field-head">
                    <label htmlFor={`${pathId}-clone-url`}>{t("create.clone.url")}</label>
                    {ghState.data?.available ? (
                      <fieldset className="seg ws-gh-proto" aria-label={t("clone.protocolLabel")}>
                        <button
                          type="button"
                          aria-pressed={cloneProtocol === "https"}
                          onClick={() => {
                            setCloneProtocol("https");
                            if (selectedGhRepo) setCloneUrl(selectedGhRepo.url);
                          }}
                        >
                          HTTPS
                        </button>
                        <button
                          type="button"
                          aria-pressed={cloneProtocol === "ssh"}
                          onClick={() => {
                            setCloneProtocol("ssh");
                            if (selectedGhRepo?.sshUrl) setCloneUrl(selectedGhRepo.sshUrl);
                          }}
                        >
                          SSH
                        </button>
                      </fieldset>
                    ) : null}
                  </div>
                  <input
                    {...cloneFieldProps("url")}
                    className="input mono"
                    value={cloneUrl}
                    placeholder={t("create.clone.urlPlaceholder")}
                    onChange={(e) => {
                      setCloneUrl(e.currentTarget.value);
                      if (e.currentTarget.value.trim()) clearCloneIssue("url");
                    }}
                  />
                  {cloneFeedback("url")}
                </div>

                <div className="ws-panel-field">
                  <label htmlFor={`${pathId}-clone-parent`}>{t("create.clone.parent")}</label>
                  <div className="ws-path-row">
                    <input
                      {...cloneFieldProps("parent")}
                      className="input mono"
                      value={cloneParent}
                      placeholder={t("create.ws.pathPlaceholder")}
                      onChange={(e) => {
                        updateCloneParent(e.currentTarget.value);
                      }}
                    />
                    {canPick ? (
                      <button
                        type="button"
                        className="btn ws-pick-btn"
                        onClick={() =>
                          void pick?.().then((picked) => {
                            if (!picked) return;
                            updateCloneParent(picked);
                          })
                        }
                      >
                        <Icon name="folder" cls="xs" />
                        <span>{t("create.ws.pick")}</span>
                      </button>
                    ) : canBrowseRemote ? (
                      <button
                        type="button"
                        className="btn ws-pick-btn"
                        aria-expanded={remoteBrowserSlot === "clone"}
                        onClick={() => setRemoteBrowserSlot((prev) => (prev === "clone" ? null : "clone"))}
                      >
                        <Icon name="folder" cls="xs" />
                        <span>
                          {remoteBrowserSlot === "clone" ? t("create.ws.hideBrowser") : t("create.ws.browseRemote")}
                        </span>
                      </button>
                    ) : null}
                  </div>
                  {cloneFeedback("parent")}
                  {cloneTargetPath ? (
                    <div className="ws-path-preview">
                      <Icon name="download" cls="xs" />
                      <span className="ws-path-preview-lbl">{t("create.clone.destPreview")}</span>
                      <code className="mono ws-clone-target" title={cloneTargetPath}>
                        {cloneTargetPath}
                      </code>
                    </div>
                  ) : null}

                  {canBrowseRemote && remoteBrowserSlot === "clone" ? (
                    <RemoteDirBrowser
                      key={`clone:${resolvedHostKey}`}
                      client={targetClient}
                      value={cloneParent}
                      onChange={(nextPath) => {
                        updateCloneParent(nextPath);
                      }}
                      onSelect={(picked) => {
                        updateCloneParent(picked);
                        setRemoteBrowserSlot(null);
                      }}
                      placeholder={t("create.ws.pathPlaceholder")}
                    />
                  ) : null}
                  {recentParentDirs.length > 0 ? (
                    <div className="ws-recent-parents">
                      <span className="ws-recent-lbl">{t("clone.recentParents")}</span>
                      {recentParentDirs.map((dir) => (
                        <button
                          key={dir}
                          type="button"
                          className={`ws-recent-chip mono${cloneParent.trim() === dir ? " is-active" : ""}`}
                          title={dir}
                          onClick={() => {
                            updateCloneParent(dir);
                            setRemoteBrowserSlot(null);
                          }}
                        >
                          <Icon name="folder" cls="xs" />
                          <span className="ell">{compactDisplayPath(dir, 30)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                {ghState.loading ? (
                  <div className="ws-gh-loading">
                    <SurfacePending variant="lines" labelKey="create.clone.ghLoading" />
                  </div>
                ) : ghState.data?.available ? (
                  <div className="gh-repo-picker">
                    <div className="ws-gh-head">
                      <span className="ws-sub-lbl">{t("create.clone.ghHeading")}</span>
                      <div className="ws-gh-head-right">
                        <input
                          type="text"
                          className="input sm ws-gh-search"
                          value={ghQuery}
                          aria-label={t("create.clone.searchGh")}
                          placeholder={t("create.clone.searchGh")}
                          onChange={(e) => setGhQuery(e.currentTarget.value)}
                        />
                      </div>
                    </div>
                    <div className="wiz-scroll">
                      {ghState.data.repos.length === 0 ? (
                        <span className="help" role="status">
                          {t("create.clone.noRepos")}
                        </span>
                      ) : (
                        <WizardOptionGroup mode="radio" label={t("create.clone.ghHeading")}>
                          {ghState.data.repos.slice(0, 12).map((repo) => (
                            <WizardOptionCard
                              key={repo.nameWithOwner}
                              compact
                              icon="globe"
                              title={repo.nameWithOwner}
                              badge={repo.isPrivate ? t("git.repoPrivate") : undefined}
                              meta={repo.defaultBranch ?? undefined}
                              selected={cloneParsed.slug === repo.nameWithOwner.toLowerCase()}
                              onSelect={() => {
                                const nextUrl = cloneProtocol === "ssh" && repo.sshUrl ? repo.sshUrl : repo.url;
                                setCloneUrl(nextUrl);
                                setCloneBranch("");
                                clearCloneIssue("url");
                              }}
                            />
                          ))}
                        </WizardOptionGroup>
                      )}
                    </div>
                  </div>
                ) : (
                  <span className="help">{t("create.clone.ghUnavailable")}</span>
                )}

                <Disclosure
                  variant="pill"
                  open={optionsOpen}
                  onToggle={setOptionsOpen}
                  summary={t("create.clone.options")}
                  trailing={cloneOptionsSummary ? <span className="scan-pill mono">{cloneOptionsSummary}</span> : null}
                >
                  <div className="wiz-field-grid">
                    <label className="wiz-field">
                      <span className="wiz-field-lbl">{t("create.clone.branch")}</span>
                      <input
                        className="input mono"
                        value={cloneBranch}
                        placeholder={selectedGhRepo?.defaultBranch || cloneParsed.branch || "main"}
                        onChange={(e) => setCloneBranch(e.currentTarget.value)}
                      />
                    </label>
                    <div className="wiz-field">
                      <label className="wiz-field-lbl" htmlFor={`${pathId}-clone-depth`}>
                        {t("create.clone.depth")}
                      </label>
                      <input
                        className="input mono"
                        inputMode="numeric"
                        {...cloneFieldProps("depth")}
                        value={cloneDepth}
                        placeholder={cloneParsed.depth ? String(cloneParsed.depth) : "1"}
                        onChange={(e) => {
                          setCloneDepth(e.currentTarget.value);
                          clearCloneIssue("depth");
                        }}
                      />
                      {cloneFeedback("depth")}
                    </div>
                  </div>
                </Disclosure>
              </div>
            ) : null}

            {mode === "empty" ? (
              <div className="ws-panel-stack">
                <div className="ws-panel-field">
                  <label htmlFor={`${pathId}-empty-parent`}>{t("create.empty.parent")}</label>
                  <div className="ws-path-row">
                    <input
                      id={`${pathId}-empty-parent`}
                      className="input mono"
                      value={emptyParent}
                      placeholder={t("create.ws.pathPlaceholder")}
                      onChange={(e) => {
                        setEmptyParent(e.currentTarget.value);
                        if (error) setError(null);
                      }}
                    />
                    {canPick ? (
                      <button
                        type="button"
                        className="btn ws-pick-btn"
                        onClick={() =>
                          void pick?.().then((picked) => {
                            if (!picked) return;
                            setEmptyParent(picked);
                            if (error) setError(null);
                          })
                        }
                      >
                        <Icon name="folder" cls="xs" />
                        <span>{t("create.ws.pick")}</span>
                      </button>
                    ) : canBrowseRemote ? (
                      <button
                        type="button"
                        className="btn ws-pick-btn"
                        aria-expanded={remoteBrowserSlot === "empty"}
                        onClick={() => setRemoteBrowserSlot((prev) => (prev === "empty" ? null : "empty"))}
                      >
                        <Icon name="folder" cls="xs" />
                        <span>
                          {remoteBrowserSlot === "empty" ? t("create.ws.hideBrowser") : t("create.ws.browseRemote")}
                        </span>
                      </button>
                    ) : null}
                  </div>
                  {canBrowseRemote && remoteBrowserSlot === "empty" ? (
                    <RemoteDirBrowser
                      key={`empty:${resolvedHostKey}`}
                      client={targetClient}
                      value={emptyParent}
                      onChange={(nextPath) => {
                        setEmptyParent(nextPath);
                        if (error) setError(null);
                      }}
                      onSelect={(picked) => {
                        setEmptyParent(picked);
                        setRemoteBrowserSlot(null);
                      }}
                      placeholder={t("create.ws.pathPlaceholder")}
                    />
                  ) : null}
                  {recentParentDirs.length > 0 ? (
                    <div className="ws-recent-parents">
                      <span className="ws-recent-lbl">{t("clone.recentParents")}</span>
                      {recentParentDirs.map((dir) => (
                        <button
                          key={dir}
                          type="button"
                          className={`ws-recent-chip mono${emptyParent.trim() === dir ? " is-active" : ""}`}
                          title={dir}
                          onClick={() => {
                            setEmptyParent(dir);
                            setRemoteBrowserSlot(null);
                            if (error) setError(null);
                          }}
                        >
                          <Icon name="folder" cls="xs" />
                          <span className="ell">{compactDisplayPath(dir, 30)}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="ws-panel-field">
                  <label htmlFor={`${pathId}-empty-name`}>{t("create.empty.folderName")}</label>
                  <input
                    id={`${pathId}-empty-name`}
                    className="input mono"
                    value={emptyFolderName}
                    placeholder="my-project"
                    onChange={(e) => {
                      setEmptyFolderName(e.currentTarget.value);
                      if (error) setError(null);
                    }}
                  />
                </div>

                {emptyTargetPath ? (
                  <div className="ws-path-preview">
                    <Icon name="folderPlus" cls="xs" />
                    <span className="ws-path-preview-lbl">{t("create.empty.destPreview")}</span>
                    <code className="mono ell" title={emptyTargetPath}>
                      {compactDisplayPath(emptyTargetPath)}
                    </code>
                  </div>
                ) : null}

                <WizardToggleList>
                  <WizardToggleRow
                    icon="branch"
                    title={t("create.empty.initGit")}
                    description={t("create.empty.initGitDesc")}
                    checked={emptyInitGit}
                    onChange={setEmptyInitGit}
                  />
                  {emptyInitGit ? (
                    <label className="wiz-row ws-git-branch-row">
                      <span className="ws-git-branch-lbl">{t("create.empty.defaultBranch")}</span>
                      <input
                        className="input sm mono ws-git-branch-input"
                        value={emptyBranch}
                        onChange={(e) => setEmptyBranch(e.currentTarget.value)}
                      />
                    </label>
                  ) : null}
                </WizardToggleList>
              </div>
            ) : null}
          </div>

          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
        </WizardStep>
      ) : (
        <WizardStep stepKey="organise">
          <WizardHead title={t("create.ws.stepOrganiseTitle")} sub={t("create.ws.stepOrganiseSub")} />

          <div className="ws-summary-card">
            <span className="ws-summary-ic" aria-hidden="true">
              <Icon name={activeModeIcon} cls="sm" />
            </span>
            <div className="ws-summary-copy">
              <b className="mono ell" title={summaryPathLabel}>
                {mode === "clone"
                  ? `${cloneParsed.displayUrl} → ${compactDisplayPath(cloneTargetPath, 34)}`
                  : compactDisplayPath(summaryPathLabel, 48)}
              </b>
              <span className="ws-summary-host">
                <Icon name={isLocalHost ? "monitor" : "server"} cls="xs" />
                <span className="ell">{hostName}</span>
              </span>
            </div>
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep(0);
              }}
            >
              {t("create.ws.changeSelection")}
            </button>
          </div>

          <div className="field">
            <span className="lbl">{t("create.ws.project")}</span>
            <div className="wiz-scroll">
              <WizardOptionGroup mode="radio" label={t("create.ws.project")}>
                <WizardOptionCard
                  compact
                  icon="plus"
                  title={t("create.ws.newProject")}
                  description={
                    derivedName
                      ? t("create.ws.newProjectDesc", { name: derivedName })
                      : t("create.ws.newProjectDescFallback")
                  }
                  selected={effectiveProject === "__new"}
                  onSelect={() => setProject("__new")}
                />
                {hostProjects.map((p) => (
                  <WizardOptionCard
                    key={p.id}
                    compact
                    leading={<ProjectAvatar project={p} workspaces={hostState.workspaces} size="lg" />}
                    title={p.name}
                    meta={t("create.ws.projectCount", { n: wsCounts.get(p.id) ?? 0 })}
                    selected={effectiveProject === p.id}
                    onSelect={() => setProject(p.id)}
                  />
                ))}
              </WizardOptionGroup>
            </div>
          </div>

          {effectiveProject === "__new" && ((mode === "local" && plannedLocalItems.length > 1) || mode === "scan") ? (
            <div className="field">
              <label htmlFor={newProjId}>{t("create.multi.newProjectName")}</label>
              <input
                id={newProjId}
                className="input"
                value={newProjectName}
                placeholder={derivedName || t("create.project.placeholder")}
                onChange={(e) => setNewProjectName(e.currentTarget.value)}
              />
            </div>
          ) : null}

          {mode !== "scan" && plannedLocalItems.length <= 1 ? (
            <div className="field">
              <label htmlFor={nameId}>
                {t("create.ws.name")} <span className="dim">({t("common.optional")})</span>
              </label>
              <input
                id={nameId}
                className="input"
                value={name}
                placeholder={derivedName || t("create.ws.namePlaceholder")}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </div>
          ) : null}

          {remoteGitHubMatch ? (
            <WizardToggleList>
              <WizardToggleRow
                icon="link"
                title={t("create.multi.crossHostLinkTitle", {
                  project: remoteGitHubMatch.project.name,
                  host: remoteGitHubMatch.hostName,
                })}
                description={t("create.multi.crossHostLinkDesc", { repo: remoteGitHubMatch.repo })}
                checked={linkRemoteMatch}
                onChange={setLinkRemoteMatch}
              />
            </WizardToggleList>
          ) : null}

          <div className="notice">
            <Icon name="shield" cls="sm" />
            <span>{step2Notice}</span>
          </div>

          {infoNotice ? (
            <div className="notice" role="status">
              <Icon name="info" cls="sm" />
              <span>{infoNotice}</span>
            </div>
          ) : null}

          {fencedOpId ? (
            <div className="ws-clone-fence-bar" role="alert">
              <span>{t("clone.fencedHint")}</span>
              <div className="acts">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={reconcilingFence}
                  onClick={() => void handleReconcileFence()}
                >
                  {reconcilingFence ? <span className="spin" /> : <Icon name="reload" cls="xs" />}
                  <span>{reconcilingFence ? t("clone.reconciling") : t("clone.reconcile")}</span>
                </button>
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="notice err" role="alert">
              <Icon name="info" cls="sm" />
              <span>{error}</span>
            </div>
          ) : null}
        </WizardStep>
      )}

      <WizardFooter
        onBack={
          step > 0
            ? () => {
                setError(null);
                setStep(0);
              }
            : undefined
        }
        backDisabled={busy}
        stepLabel={t("wizard.stepOf", { current: step + 1, total: steps.length })}
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={step === 0 ? t("wizard.next") : step2PrimaryLabel}
        primaryArrow={step === 0}
        primaryDisabled={busy}
      />
    </form>
  );
}

export function openMoveWorkspaceDialog(api: ShellApi, workspace: Workspace) {
  const t = api.t;
  const directory = api.host.directory;
  const wsSourceKey = directory?.sourceForWorkspace(workspace.id)?.key;
  const targets = api.host
    .getState()
    .projects.filter(
      (p) =>
        p.id !== workspace.projectId &&
        !p.personal &&
        (!directory || !wsSourceKey || directory.sourceForProject(p.id)?.key === wsSourceKey),
    );
  if (!targets.length) {
    api.overlays.toast(t("ws.moveNone"));
    return;
  }
  api.overlays.dialog((close) => <MoveWorkspaceDialog api={api} workspace={workspace} close={close} />, {
    title: t("ws.moveTitle", { name: workspace.name }),
    cls: "wiz wiz-compact",
  });
}

function MoveWorkspaceDialog({ api, workspace, close }: { api: ShellApi; workspace: Workspace; close: () => void }) {
  const t = useT();
  const projects = useHostTree((s) => s.projects);
  const workspaces = useHostTree((s) => s.workspaces);
  const directory = api.host.directory;
  const wsSourceKey = directory?.sourceForWorkspace(workspace.id)?.key;
  const targets = useMemo(
    () =>
      projects.filter(
        (p) =>
          p.id !== workspace.projectId &&
          !p.personal &&
          (!directory || !wsSourceKey || directory.sourceForProject(p.id)?.key === wsSourceKey),
      ),
    [directory, projects, workspace.projectId, wsSourceKey],
  );
  const wsCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const w of workspaces) {
      if (!w.archived) counts.set(w.projectId, (counts.get(w.projectId) ?? 0) + 1);
    }
    return counts;
  }, [workspaces]);
  const [selected, setSelected] = useState(targets[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || !selected) return;
    setBusy(true);
    setError(null);
    try {
      const r = await runCommand(api.host, "workspace.move", { workspaceId: workspace.id, projectId: selected });
      if (r.error) {
        setError(r.error);
        return;
      }
      close();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="wiz-form" onSubmit={(event) => void submit(event)}>
      <WizardHead title={t("ws.moveChooseTitle")} sub={t("ws.moveSub")} />
      <div className="wiz-body">
        <div className="wiz-scroll">
          <WizardOptionGroup mode="radio" label={t("create.ws.project")}>
            {targets.map((project) => (
              <WizardOptionCard
                key={project.id}
                leading={<ProjectAvatar project={project} workspaces={workspaces} size="lg" />}
                title={project.name}
                meta={t("create.ws.projectCount", { n: wsCounts.get(project.id) ?? 0 })}
                selected={selected === project.id}
                onSelect={() => {
                  setSelected(project.id);
                  if (error) setError(null);
                }}
              />
            ))}
          </WizardOptionGroup>
        </div>
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryLabel={t("ws.moveOk")}
        primaryDisabled={busy || !selected}
      />
    </form>
  );
}
