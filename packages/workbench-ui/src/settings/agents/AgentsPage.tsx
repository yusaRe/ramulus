// Unified single-column Agents management page:
// Multi-Host switcher, single-row search & actions toolbar, interactive status filter + Update All strip,
// unified Installed & Available-to-Install list with 7-state Morphing Action Pill, More Agents (ACP Registry + Custom ACP),
// and Tier 3 slide-over sheets for Agent Detail & Official ACP Registry.
import { readComposerMemory } from "../../model/host-composer-memory.ts";
import "./agent-store.css";
import {
  type AgentSoftwareRequest,
  type AgentSoftwareStatus,
  type CustomAcpAgent,
  type ExecutorInfo,
  getProviderCatalogEntry,
  type InstallStrategy,
  sortByExecutorOrder,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../../errors.ts";
import { useHostTree } from "../../host.tsx";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, syncCustomExecutorIcons } from "../../icons.tsx";
import { copyClientText } from "../../platform-io.ts";
import { draftKey } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import { findExecutorByRawKey, resolvePreferredModelConfig } from "../../state/composer-memory.ts";
import { composerOf } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { catalogStatus } from "../../workbench/model/catalog-status.ts";
import { permissionDescription } from "../../workbench/model/composer.ts";
import { useActiveExecutorCatalog, useExecutorInventory } from "../../workbench/use-executor-catalog.ts";
import { CommandLine, HostPicker, PageHead } from "../controls.tsx";
import { StepUpInlinePanel } from "../host/StepUpInlinePanel.tsx";
import { AcpRegistrySheet } from "./AcpRegistrySheet.tsx";
import { AgentActionPill, freshManagedVersion } from "./AgentActionPill.tsx";
import { AgentSoftwareMeta, AgentTransferInline, softwareProvenanceLabel } from "./AgentSoftware.tsx";
import { openAuthWizard } from "./AuthWizard.tsx";
import { openCustomAcpWizard } from "./CustomAcpWizard.tsx";
import { statusChip } from "./readiness.ts";
import { canManageAgentAuth, canManageAgentSoftware, softwareBusy, useAgentSoftware } from "./use-agent-software.ts";
import { useWebStepUpStatus } from "./use-step-up.ts";

const CAPS: [keyof ExecutorInfo["capabilities"], MessageKey][] = [
  ["permissionRequests", "cap.permissionRequests"],
  ["questions", "cap.questions"],
  ["plans", "cap.plans"],
  ["goals", "cap.goals"],
  ["goalState", "cap.goalState"],
  ["cancel", "cap.cancel"],
  ["steer", "cap.steer"],
  ["resume", "cap.resume"],
  ["fork", "cap.fork"],
  ["forkFromTurn", "cap.forkFromTurn"],
  ["modelCatalog", "cap.modelCatalog"],
  ["compact", "cap.compact"],
  ["fastTier", "cap.fastTier"],
  ["review", "cap.review"],
  ["nativeSubagents", "cap.nativeSubagents"],
  ["imageInput", "cap.imageInput"],
  ["slashCommands", "cap.slashCommands"],
  ["nativeSessions", "cap.nativeSessions"],
  ["nativeTitles", "cap.nativeTitles"],
  ["renameNativeSession", "cap.renameNativeSession"],
];

type AgentFilter = "all" | "ready" | "updates" | "needs_login" | "error" | "available" | "custom";

function installStrategyLabel(t: ReturnType<typeof useT>, strategy: InstallStrategy): string {
  switch (strategy) {
    case "native_default":
      return t("agents.store.strategyOfficial");
    case "homebrew":
      return t("agents.store.strategyHomebrew");
    case "npm_global":
      return t("agents.store.strategyNpmGlobal");
    case "ramulus_managed":
      return t("agents.store.strategyManaged");
  }
}

function formatCommandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");
}

function rawExecId(id: string): string {
  const idx = id.indexOf("~");
  if (idx < 0) return id;
  try {
    return decodeURIComponent(id.slice(idx + 1));
  } catch {
    return id.slice(idx + 1);
  }
}

function execIconHint(e: ExecutorInfo): string | null {
  return e.manifest?.icon ?? e.manifest?.registryId ?? null;
}

function provenanceLabel(t: ReturnType<typeof useT>, e: ExecutorInfo, status?: AgentSoftwareStatus): string | null {
  if (e.manifest?.registryId) return t("agents.store.sourceRegistry");
  if (e.manifest?.category === "custom") return t("agents.store.sourceCustom");
  const prov = status?.provenance ?? e.readiness.provenance;
  if (prov) return softwareProvenanceLabel(t, prov, true) ?? null;
  if (status?.source === "managed") return t("agents.store.sourceManaged");
  if (status?.source === "external") return t("agents.store.sourceNative");
  return null;
}

function formatVersion(version: string | null | undefined): string {
  if (!version || version === "builtin") return "";
  return /^\d/.test(version) ? `v${version}` : version;
}

function isExecutorInstalled(e: ExecutorInfo, st: AgentSoftwareStatus | undefined): boolean {
  return (
    e.manifest?.category === "custom" ||
    e.readiness.status === "error" ||
    (st ? st.source !== "missing" : e.readiness.status !== "not-installed")
  );
}

export function AgentsPage({
  hostKey: hostKeyProp,
  setHostKey: setHostKeyProp,
  onNavigateAccounts,
}: {
  hostKey?: string;
  setHostKey?: (key: string) => void;
  onNavigateAccounts?: (section?: string) => void;
} = {}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const env = useDeviceEnvironment();
  const [openCatalog, setOpenCatalog] = useState<string | null>(null);
  const sources = useHostTree((s) => s.hostSources);
  const defaultHostKind = useHostTree((s) => s.host?.kind);
  const defaultConnection = useHostTree((s) => s.connection);
  const [localHostKey, setLocalHostKey] = useState("local");
  const hostKey = hostKeyProp ?? localHostKey;
  const setHostKey = setHostKeyProp ?? setLocalHostKey;

  const activeSource = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const effectiveKey = activeSource?.key ?? "local";
  const hostState = useHostTree((s) => api.host.directory?.hostState?.(effectiveKey) ?? s);
  const executors = useMemo(() => sortByExecutorOrder(hostState.executors), [hostState.executors]);
  useEffect(() => {
    syncCustomExecutorIcons(executors, `host:${effectiveKey}`);
  }, [executors, effectiveKey]);
  const connection = activeSource ? activeSource.connection : defaultConnection;
  const connected = connection === "live";
  const local = !activeSource || activeSource.local;
  const hostKind = activeSource ? (activeSource.local ? "local" : "remote") : defaultHostKind;
  const targetClient = api.host.directory?.clientForHost?.(effectiveKey) ?? api.host.client;
  const webStepUp = useWebStepUpStatus(targetClient, api.platform.kind, connected && local);

  const canSoftware = canManageAgentSoftware(
    api.platform.kind,
    hostKind,
    targetClient.baseUrl,
    activeSource,
    webStepUp.elevated,
  );
  const canAuth = canManageAgentAuth(
    api.platform.kind,
    hostKind,
    targetClient.baseUrl,
    activeSource,
    webStepUp.elevated,
  );
  const showWebStepUpBanner =
    api.platform.kind === "web" &&
    local &&
    connected &&
    Boolean(targetClient.startStepUp) &&
    webStepUp.status !== null &&
    !webStepUp.elevated;
  const [loggingOutId, setLoggingOutId] = useState<string | null>(null);
  const softwareClient = canSoftware ? targetClient.agentSoftware : undefined;
  const software = useAgentSoftware(softwareClient, connected, hostState.agentSoftware, {
    host: api.host,
    cacheKey: `agentSoftware:${effectiveKey}`,
    liveStreamActive: connected,
  });

  const softwareByExecutor = useMemo(
    () => new Map<string, AgentSoftwareStatus>(software.statuses?.map((status) => [status.executor, status])),
    [software.statuses],
  );

  const [statusFilter, setStatusFilter] = useState<AgentFilter>("all");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [registryOpen, setRegistryOpen] = useState(false);
  const [registrySeedQuery, setRegistrySeedQuery] = useState("");
  const [q, setQ] = useState("");
  const [customBinaryDraft, setCustomBinaryDraft] = useState("");
  const [proxyDraft, setProxyDraft] = useState("");
  const [savingAdv, setSavingAdv] = useState(false);
  const [customAgents, setCustomAgents] = useState<CustomAcpAgent[]>([]);
  const [removingCustomId, setRemovingCustomId] = useState<string | null>(null);

  const customAgentsById = useMemo(() => new Map(customAgents.map((a) => [a.id, a])), [customAgents]);

  const loadCustomAgents = useCallback(async () => {
    if (!targetClient.customAgents || !connected || !canSoftware) {
      setCustomAgents([]);
      return;
    }
    try {
      const list = await targetClient.customAgents.list();
      setCustomAgents(list);
    } catch {
      // Keep current list on transient failures or when Host lacks custom agent management.
    }
  }, [targetClient, connected, canSoftware]);

  const loadedHostKeyRef = useRef<{ key: string; load: typeof loadCustomAgents } | null>(null);
  useEffect(() => {
    if (loadedHostKeyRef.current?.key === effectiveKey && loadedHostKeyRef.current.load === loadCustomAgents) return;
    loadedHostKeyRef.current = { key: effectiveKey, load: loadCustomAgents };
    void loadCustomAgents();
  }, [effectiveKey, loadCustomAgents]);

  const anchorRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const sheetCloseRef = useRef<HTMLButtonElement>(null);

  const selected = selectedId ? (executors.find((e) => e.id === selectedId) ?? null) : null;
  const selectedRawId = selected ? rawExecId(selected.id) : null;
  const catalogId =
    selectedRawId && api.host.directory
      ? api.host.directory.executors(effectiveKey).find((entry) => rawExecId(entry.id) === selectedRawId)?.id
      : selectedRawId;
  const catalogOpen = !!catalogId && openCatalog === catalogId;
  useExecutorInventory(connected, undefined, effectiveKey);
  const catalog = useActiveExecutorCatalog(selected, !!catalogId && connected, {
    hydrate: catalogOpen,
    id: catalogId ?? undefined,
  });

  // Populate advanced binding fields when opening a detail sheet.
  useEffect(() => {
    if (!selectedRawId) return;
    const binding = (hostState.executorBindings ?? []).find(
      (b) => b.executor === selectedRawId && b.scope.kind === "executor_default",
    );
    setCustomBinaryDraft(binding?.customBinary ?? "");
    setProxyDraft(binding?.envOverrides?.HTTPS_PROXY ?? binding?.envOverrides?.HTTP_PROXY ?? "");
  }, [selectedRawId, hostState.executorBindings]);

  const restoreOpenerFocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (openerRef.current && document.contains(openerRef.current)) {
        openerRef.current.focus({ preventScroll: true });
      }
    });
  }, []);

  const closeSheet = useCallback(() => {
    setOpenCatalog(null);
    setSelectedId(null);
    restoreOpenerFocus();
  }, [restoreOpenerFocus]);

  const closeRegistry = useCallback(() => {
    setRegistryOpen(false);
    restoreOpenerFocus();
  }, [restoreOpenerFocus]);

  const openRegistrySheet = useCallback((trigger?: HTMLElement | null, seedQuery = "") => {
    if (trigger) openerRef.current = trigger;
    setSelectedId(null);
    setRegistrySeedQuery(seedQuery);
    setRegistryOpen(true);
  }, []);

  useEffect(() => {
    if (!selected) return;
    sheetCloseRef.current?.focus({ preventScroll: true });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      closeSheet();
    };
    const onSettingsBack = (e: Event) => {
      e.preventDefault();
      closeSheet();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
    };
  }, [selected, api.overlays, closeSheet]);

  const refresh = async () => {
    setBusy(true);
    setErr(null);
    try {
      await Promise.all([
        api.host.directory?.refreshExecutors
          ? api.host.directory.refreshExecutors(effectiveKey)
          : targetClient.refreshExecutors(),
        software.refresh(),
        loadCustomAgents(),
      ]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const openCustomWizard = (existing?: CustomAcpAgent) => {
    if (!targetClient.customAgents) return;
    openCustomAcpWizard(api, {
      client: targetClient,
      ...(existing ? { existing } : {}),
      onSaved: () => {
        void loadCustomAgents();
      },
      onOpenChat: (executorId) => {
        const match = executors.find((item) => rawExecId(item.id) === executorId);
        if (match) {
          openChatWith(match);
        } else {
          setStatusFilter("all");
        }
      },
    });
  };

  const removeCustomAgent = async (e: ExecutorInfo, customAgent: CustomAcpAgent) => {
    if (!targetClient.customAgents || removingCustomId) return;
    const ok = await api.overlays.confirm({
      title: `${t("agents.store.removeCustom")} · ${e.name}`,
      body: t("agents.store.removeCustomConfirm", { name: e.name }),
      ok: t("agents.store.removeCustom"),
      danger: true,
    });
    if (!ok) return;
    setRemovingCustomId(customAgent.id);
    try {
      await targetClient.customAgents.remove(customAgent.id);
      api.overlays.toast(t("agents.store.customRemoved", { name: e.name }), { kind: "ok" });
      if (selectedId === e.id) closeSheet();
      await loadCustomAgents();
    } catch (removeErr) {
      api.overlays.toast(formatUserError(removeErr, t), { kind: "err" });
    } finally {
      setRemovingCustomId(null);
    }
  };

  const refreshOne = (e: ExecutorInfo) => {
    const request = api.host.directory?.refreshExecutor
      ? api.host.directory.refreshExecutor(effectiveKey, rawExecId(e.id))
      : api.host.refreshExecutorModels?.(e.id);
    void request?.then(
      (info) => {
        const notice = catalogStatus(info?.readiness.catalogFallback, t, locale);
        if (notice) {
          api.overlays.toast(notice);
        } else if (!info || info.readiness.probeFailure || info.readiness.status === "error") {
          api.overlays.toast(t("changes.refreshFailed"), { kind: "err" });
        }
      },
      (error: unknown) => api.overlays.toast(formatUserError(error, t), { kind: "err" }),
    );
  };

  const openChatWith = (e: ExecutorInfo) => {
    const allWs = api.host.getState().workspaces;
    const hostWs =
      !local && api.host.directory
        ? (allWs.find(
            (w) => !w.archived && !w.unavailable && api.host.directory?.sourceForWorkspace(w.id)?.key === effectiveKey,
          )?.id ?? null)
        : null;
    const targetWs = hostWs ?? currentWs(api);
    api.ui.getState().set(() => ({ settings: null }));
    if (targetWs) {
      const key = draftKey(targetWs);
      const wsExecutors = api.host.executorsForWorkspace?.(targetWs) ?? api.host.getState().executors;
      const targetExec = findExecutorByRawKey(wsExecutors, e.id) ?? e;
      const preferred = resolvePreferredModelConfig({
        prefs: readComposerMemory(api, targetWs),
        exec: targetExec,
        workspaceId: targetWs,
      });
      api.ui.getState().set((s) => ({
        comp: {
          ...s.comp,
          [key]: {
            ...composerOf(s, key),
            workspaceId: targetWs,
            executor: targetExec.id,
            model: preferred.model,
            effort: preferred.effort,
            fast: preferred.fast,
            executorTouched: true,
          },
        },
      }));
      api.openTab(key, { dest: "workbench" });
    } else {
      api.actions.newAgent();
    }
  };

  const triggerSignIn = (e: ExecutorInfo) => {
    openAuthWizard(api, {
      executor: e,
      hostKey: effectiveKey,
      remoteHost: !local,
      onDonePrimary: () => openChatWith(e),
    });
  };

  const requestSoftware = useCallback(
    async (e: ExecutorInfo, status: AgentSoftwareStatus, req: AgentSoftwareRequest) => {
      let nextReq: AgentSoftwareRequest = req;
      if (req.action === "install") {
        const effectiveStrategy = req.strategy ?? status.availableStrategies[0] ?? "native_default";
        const safeVersion =
          req.version !== undefined ? freshManagedVersion(status, "install", effectiveStrategy) : undefined;
        const baseInstall: Extract<AgentSoftwareRequest, { action: "install" }> = {
          action: "install",
          ...(req.strategy ? { strategy: req.strategy } : {}),
          ...(req.channel ? { channel: req.channel } : {}),
          ...(safeVersion ? { version: safeVersion } : {}),
          ...(req.confirmedExternalInstaller ? { confirmedExternalInstaller: true } : {}),
        };
        if (
          status.requiresInstallConfirmation &&
          !baseInstall.confirmedExternalInstaller &&
          effectiveStrategy === "native_default"
        ) {
          const ok = await api.overlays.confirm({
            title: t("agents.store.confirmExternalInstallerTitle", { name: e.name }),
            body: (
              <>
                <p>{t("agents.store.confirmExternalInstallerBody", { name: e.name })}</p>
                {status.installSummary ? <pre className="ag-log-box">{status.installSummary}</pre> : null}
              </>
            ),
            ok: t("agents.store.confirmExternalInstallerConfirm"),
          });
          if (!ok) return;
          nextReq = { ...baseInstall, confirmedExternalInstaller: true };
        } else {
          nextReq = baseInstall;
        }
      } else if (req.action === "update" && req.version !== undefined) {
        const safeVersion = freshManagedVersion(status, "update");
        nextReq = {
          action: "update",
          ...(req.channel ? { channel: req.channel } : {}),
          ...(req.whenIdle !== undefined ? { whenIdle: req.whenIdle } : {}),
          ...(safeVersion ? { version: safeVersion } : {}),
        };
      }
      await software.request(status.executor, nextReq);
    },
    [api.overlays, software, t],
  );

  // Unified external executor catalog (never shows disconnected built-in engine)
  const allExternal = useMemo(
    () => executors.filter((item) => item.kind !== "builtin" && rawExecId(item.id) !== "ramulus"),
    [executors],
  );

  const classified = useMemo(() => {
    const installed: ExecutorInfo[] = [];
    const available: ExecutorInfo[] = [];
    const ready: ExecutorInfo[] = [];
    const updatable: ExecutorInfo[] = [];
    const needsLogin: ExecutorInfo[] = [];
    const errored: ExecutorInfo[] = [];
    const custom: ExecutorInfo[] = [];

    for (const e of allExternal) {
      const rawId = rawExecId(e.id);
      const st = softwareByExecutor.get(rawId);
      const isInst = isExecutorInstalled(e, st);
      if (isInst) {
        installed.push(e);
        if (e.readiness.status === "ready" || e.readiness.status === "partial") ready.push(e);
        if (st?.updateAvailable && st.canUpdate && canSoftware) updatable.push(e);
        if (e.readiness.status === "needs-login") needsLogin.push(e);
        if (e.readiness.status === "error" || (st && (software.errors[st.executor] ?? st.error))) {
          errored.push(e);
        }
      } else {
        available.push(e);
      }
      if (e.manifest?.category === "custom" || e.manifest?.registryId) {
        custom.push(e);
      }
    }

    return { installed, available, ready, updatable, needsLogin, errored, custom };
  }, [allExternal, softwareByExecutor, canSoftware, software.errors]);

  const filterPills = useMemo(() => {
    const pills: Array<{
      id: AgentFilter;
      labelKey: MessageKey;
      count: number;
      tone?: "ok" | "accent" | "att" | "err" | "muted";
    }> = [];
    if (classified.ready.length > 0 && classified.ready.length < allExternal.length) {
      pills.push({ id: "ready", labelKey: "agents.store.filterReady", count: classified.ready.length, tone: "ok" });
    }
    if (classified.updatable.length > 0) {
      pills.push({
        id: "updates",
        labelKey: "agents.store.filterUpdates",
        count: classified.updatable.length,
        tone: "accent",
      });
    }
    if (classified.needsLogin.length > 0) {
      pills.push({
        id: "needs_login",
        labelKey: "agents.store.filterNeedsLogin",
        count: classified.needsLogin.length,
        tone: "att",
      });
    }
    if (classified.errored.length > 0) {
      pills.push({ id: "error", labelKey: "agents.store.filterError", count: classified.errored.length, tone: "err" });
    }
    if (classified.available.length > 0 && classified.installed.length > 0) {
      pills.push({
        id: "available",
        labelKey: "agents.store.filterAvailable",
        count: classified.available.length,
        tone: "muted",
      });
    }
    if (classified.custom.length > 0) {
      pills.push({ id: "custom", labelKey: "agents.store.filterCustom", count: classified.custom.length });
    }
    return pills;
  }, [classified, allExternal.length]);

  const effectiveFilter: AgentFilter =
    statusFilter !== "all" && !filterPills.some((p) => p.id === statusFilter) ? "all" : statusFilter;

  const needle = q.trim().toLowerCase();
  const matchesQuery = useCallback(
    (e: ExecutorInfo) => {
      if (!needle) return true;
      const st = softwareByExecutor.get(rawExecId(e.id));
      return `${e.name} ${e.id} ${e.protocol} ${e.manifest?.tagline ?? ""} ${st?.provenance?.label ?? ""}`
        .toLowerCase()
        .includes(needle);
    },
    [needle, softwareByExecutor],
  );

  const installedVisible = useMemo(
    () => classified.installed.filter(matchesQuery),
    [classified.installed, matchesQuery],
  );
  const availableVisible = useMemo(
    () => classified.available.filter(matchesQuery),
    [classified.available, matchesQuery],
  );
  const filteredVisible = useMemo(() => {
    switch (effectiveFilter) {
      case "ready":
        return classified.ready.filter(matchesQuery);
      case "updates":
        return classified.updatable.filter(matchesQuery);
      case "needs_login":
        return classified.needsLogin.filter(matchesQuery);
      case "error":
        return classified.errored.filter(matchesQuery);
      case "available":
        return classified.available.filter(matchesQuery);
      case "custom":
        return classified.custom.filter(matchesQuery);
      default:
        return [];
    }
  }, [effectiveFilter, classified, matchesQuery]);

  const hasRegistry = Boolean(targetClient.acpRegistry);
  const hasCustom = Boolean(canSoftware && targetClient.customAgents);
  const hasBothAddOptions = hasRegistry && hasCustom;
  const showStatusStrip = filterPills.length > 0 || (classified.updatable.length > 0 && canSoftware);

  const setupMessage = (e: ExecutorInfo) => {
    if (e.manifest?.tier !== "custom" && e.readiness.status === "needs-login") {
      switch (rawExecId(e.id)) {
        case "factory-droid":
          return t("agents.droidNeedsLogin");
        case "kilo":
        case "minimax-code":
          return t("agents.loginOrMagpie");
      }
    }
    return e.readiness.message;
  };
  const tagline = (e: ExecutorInfo) => {
    if (e.manifest?.tier !== "custom") {
      switch (rawExecId(e.id)) {
        case "kilo":
          return t("agents.kiloDesc");
        case "factory-droid":
          return t("agents.droidDesc");
        case "minimax-code":
          return t("agents.miniMaxDesc");
      }
    }
    return e.manifest?.tagline;
  };
  const readMeta = (e: ExecutorInfo) => {
    const rawId = rawExecId(e.id);
    const status = softwareByExecutor.get(rawId);
    const version = status?.installedVersion ?? e.readiness.version;
    const showReadiness =
      e.readiness.status === "error" ||
      (status?.source !== "missing" && !(status?.installedVersion && e.readiness.status === "not-installed"));
    // During detection the action pill already conveys readiness in both views.
    const chip = showReadiness && e.readiness.status !== "probing" ? statusChip(t, e) : null;
    const activeAcct = e.auth?.accounts.find((a) => a.isActive) ?? e.auth?.accounts[0];
    const acctText = activeAcct?.displayName ?? activeAcct?.email ?? null;
    const meta = [formatVersion(version), e.protocol, acctText ?? ""].filter(Boolean).join(" · ");
    const redundantMsg = e.readiness.status === "unsupported" && chip != null && e.readiness.message === chip[0];
    const showAlert =
      showReadiness &&
      e.readiness.status !== "ready" &&
      e.readiness.status !== "partial" &&
      e.readiness.status !== "probing" &&
      !!e.readiness.message &&
      !redundantMsg;
    return { rawId, status, version, chip, meta, showAlert, activeAcct };
  };

  const saveAdvancedBinding = async (e: ExecutorInfo) => {
    if (!targetClient.bindings || savingAdv) return;
    setSavingAdv(true);
    try {
      const rawId = rawExecId(e.id);
      const existing = (hostState.executorBindings ?? []).find(
        (b) => b.executor === rawId && b.scope.kind === "executor_default",
      );
      const envOverrides: Record<string, string> = { ...(existing?.envOverrides ?? {}) };
      if (proxyDraft.trim()) {
        envOverrides.HTTP_PROXY = proxyDraft.trim();
        envOverrides.HTTPS_PROXY = proxyDraft.trim();
      } else {
        delete envOverrides.HTTP_PROXY;
        delete envOverrides.HTTPS_PROXY;
      }
      await targetClient.bindings.upsert({
        executor: rawId,
        scope: { kind: "executor_default" },
        target: existing?.target ?? { kind: "native_default" },
        envOverrides,
        customBinary: customBinaryDraft.trim() || null,
      });
      api.overlays.toast(t("set.saved"), { kind: "ok" });
    } catch (error) {
      api.overlays.toast(error instanceof Error ? error.message : String(error), { kind: "err" });
    } finally {
      setSavingAdv(false);
    }
  };

  const renderAgentRow = (e: ExecutorInfo, options: { installed: boolean; preferUpdate?: boolean }) => {
    const { installed, preferUpdate = false } = options;
    const { rawId, status, chip, meta, showAlert } = readMeta(e);
    const pending = !!status && software.pendingSet.has(status.executor);
    const error = status ? (software.errors[status.executor] ?? status.error) : null;
    const isSelected = selectedId === e.id;
    const isWorking = Boolean(
      status && (softwareBusy(status) || status.phase === "queued_until_idle") && status.operation !== "check",
    );
    const availableSub = !installed
      ? [
          tagline(e) ?? status?.installSummary ?? e.protocol,
          status?.latestVersion ? formatVersion(status.latestVersion) : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;
    const showStatusChip = installed ? Boolean(chip) : e.readiness.status === "unsupported" && Boolean(chip);
    const showInlineAlert = installed && showAlert;

    return (
      <div
        className={`set-ent ag-row${!installed ? " is-available" : ""}`}
        data-od-id={`agents.${rawId}`}
        data-setting={`agents.${rawId}`}
        data-selected={isSelected ? "true" : undefined}
        tabIndex={-1}
        key={e.id}
      >
        <div className="eh">
          <button
            type="button"
            className="eh-main"
            aria-haspopup="dialog"
            onClick={(event) => {
              openerRef.current = event.currentTarget;
              setRegistryOpen(false);
              setSelectedId(e.id);
            }}
          >
            <span className={`ag-logo${!installed ? " is-muted" : ""}`}>
              <ExecLogo executor={e.id} icon={execIconHint(e)} />
            </span>
            <span className="grow2">
              <span className="ag-row-title">
                <b>{e.name}</b>
                {e.manifest?.registryId ? (
                  <span className="ag-prov-badge">{t("agents.store.sourceRegistry")}</span>
                ) : e.manifest?.category === "custom" ? (
                  <span className="ag-prov-badge">{t("agents.store.sourceCustom")}</span>
                ) : null}
                {showStatusChip && chip ? <span className={`set-status ${chip[1]}`}>{chip[0]}</span> : null}
              </span>
              <span className="set-sub ag-row-sub" role="status" aria-live="polite">
                {isWorking && status ? (
                  <AgentTransferInline status={status} />
                ) : installed ? (
                  status ? (
                    <AgentSoftwareMeta status={status} fallback={meta} />
                  ) : (
                    meta
                  )
                ) : (
                  availableSub
                )}
              </span>
            </span>
          </button>
          <div className="ag-row-end">
            <AgentActionPill
              executor={e}
              status={status}
              pending={pending}
              canManageSoftware={canSoftware}
              canManageAuth={canAuth}
              preferUpdate={preferUpdate}
              onSoftwareRequest={(req) => {
                if (status) void requestSoftware(e, status, req);
              }}
              onSignIn={() => triggerSignIn(e)}
              onOpenChat={() => openChatWith(e)}
              onRetryProbe={() => refreshOne(e)}
            />
            <span className="ent-chev ag-row-chev" aria-hidden="true">
              <Icon name="chev" cls="sm" />
            </span>
          </div>
        </div>
        {error || showInlineAlert ? (
          <div className="eb">
            {error ? (
              <div className="set-error" role="alert">
                <Icon name="info" cls="sm" />
                <span>{error}</span>
              </div>
            ) : null}
            {showInlineAlert ? (
              <div
                className={`set-error${e.readiness.status === "error" ? "" : e.readiness.status === "needs-login" ? " att" : " muted"}`}
              >
                <Icon name="info" cls="sm" />
                <span>{setupMessage(e)}</span>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const sheetHost =
    (selected || registryOpen) && typeof document !== "undefined"
      ? (anchorRef.current?.closest(".set-stage") ?? document.body)
      : null;

  const renderDetailSheet = (e: ExecutorInfo) => {
    const { rawId, status, version, chip, meta, showAlert, activeAcct } = readMeta(e);
    const installed = isExecutorInstalled(e, status);
    const pending = !!status && software.pendingSet.has(status.executor);
    const customAgent = customAgentsById.get(rawId) ?? null;
    const prov = provenanceLabel(t, e, status);
    const noteKind = e.readiness.status === "error" ? "err" : e.readiness.status === "needs-login" ? "warn" : "";
    const magpie = activeAcct?.source === "host_vault" && activeAcct.provider === "magpie";
    const rl = activeAcct?.rateLimits;
    const numericWins = rl?.windows.filter((w) => !w.textOnly) ?? [];
    const maxPct = numericWins.length ? Math.max(...numericWins.map((w) => w.usedPercent)) : null;

    const overflowItems: MenuItem[] = [];
    if (canSoftware && customAgent && targetClient.customAgents) {
      overflowItems.push({
        label: t("agents.store.editCustom"),
        icon: "sliders",
        run: () => openCustomWizard(customAgent),
      });
    }
    if (canSoftware && status && e.kind === "external") {
      overflowItems.push({
        label: t("agents.store.checkUpdates"),
        icon: "reload",
        run: () => void software.request(status.executor, { action: "check" }),
      });
    }
    if (canSoftware && status?.canRollback) {
      overflowItems.push({
        label: t("agents.store.rollback"),
        icon: "undo",
        run: () => void software.request(status.executor, { action: "rollback" }),
      });
    }
    if (e.readiness.loginCommand) {
      const cmdText = e.readiness.loginCommand;
      overflowItems.push({
        label: t("set.agents.copyCmd"),
        icon: "copy",
        run: () => {
          void copyClientText(cmdText, api.platform);
          api.overlays.toast(t("set.agents.copied"));
        },
      });
    }
    if (canSoftware && customAgent && targetClient.customAgents) {
      overflowItems.push({ sep: true });
      overflowItems.push({
        label: t("agents.store.removeCustom"),
        icon: "trash",
        danger: true,
        run: () => void removeCustomAgent(e, customAgent),
      });
    }
    if (canSoftware && status?.canUninstall) {
      overflowItems.push({ sep: true });
      overflowItems.push({
        label: t("agents.store.uninstall"),
        icon: "trash",
        danger: true,
        run: async () => {
          const ok = await api.overlays.confirm({
            title: `${t("agents.store.uninstall")} ${e.name}`,
            body:
              status.source === "managed"
                ? t("agents.store.sourceManaged")
                : softwareProvenanceLabel(t, status.provenance),
            ok: t("agents.store.uninstall"),
            danger: true,
          });
          if (ok) void software.request(status.executor, { action: "uninstall" });
        },
      });
    }

    const groupedModels = (() => {
      const groups = new Map<string, ExecutorInfo["readiness"]["models"]>();
      if (!catalogOpen) return [];
      for (const m of e.readiness.models) {
        const prefix = m.id.includes("/") ? (m.id.split("/", 1)[0] ?? "") : "";
        const key = m.provider?.trim() || prefix || e.name;
        const list = groups.get(key) ?? [];
        list.push(m);
        groups.set(key, list);
      }
      const current = activeAcct?.provider.toLowerCase();
      return [...groups.entries()].sort(
        ([a], [b]) => Number(b.toLowerCase() === current) - Number(a.toLowerCase() === current),
      );
    })();
    const profiles = hostState.agentProfiles?.filter((p) => p.executor === rawId) ?? [];
    const authedProviders = new Set((e.auth?.accounts ?? []).map((a) => a.provider.toLowerCase()));

    const isSheetWorking = Boolean(
      status && (softwareBusy(status) || status.phase === "queued_until_idle") && status.operation !== "check",
    );

    return (
      <>
        <div className="set-sheet-backdrop" aria-hidden="true" onClick={closeSheet} />
        <div className="set-sheet wide" role="dialog" aria-label={e.name}>
          <div className="sheet-h ag-sheet-h">
            <div className="ag-sheet-id">
              <span className="ag-logo is-lg">
                <ExecLogo executor={e.id} icon={execIconHint(e)} />
              </span>
              <div className="grow2">
                <div className="sheet-h-title">
                  <b>{e.name}</b>
                  {chip ? <span className={`set-status ${chip[1]}`}>{chip[0]}</span> : null}
                  {prov ? (
                    <span
                      className="ag-prov-badge ell"
                      title={softwareProvenanceLabel(t, status?.provenance ?? e.readiness.provenance) ?? prov}
                    >
                      <span className="ell">{prov}</span>
                    </span>
                  ) : null}
                </div>
                <span
                  className="set-sub"
                  role={isSheetWorking ? "status" : undefined}
                  aria-live={isSheetWorking ? "polite" : undefined}
                >
                  {isSheetWorking && status ? (
                    <AgentTransferInline status={status} />
                  ) : (
                    (tagline(e) ??
                    (status ? <AgentSoftwareMeta status={status} showSource={!prov} fallback={meta} /> : meta))
                  )}
                </span>
              </div>
            </div>
            <div className="ag-sheet-acts">
              <AgentActionPill
                executor={e}
                status={status}
                pending={pending}
                canManageSoftware={canSoftware}
                canManageAuth={canAuth}
                preferUpdate={installed}
                onSoftwareRequest={(req) => {
                  if (status) void requestSoftware(e, status, req);
                }}
                onSignIn={() => triggerSignIn(e)}
                onOpenChat={() => openChatWith(e)}
                onRetryProbe={() => refreshOne(e)}
              />
              {overflowItems.length > 0 ? (
                <button
                  type="button"
                  className="ibtn"
                  aria-label={t("agents.store.moreActions")}
                  aria-haspopup="menu"
                  onClick={(event) => api.overlays.menu(event.currentTarget, overflowItems, { align: "end" })}
                >
                  <Icon name="more" />
                </button>
              ) : null}
              <button
                ref={sheetCloseRef}
                type="button"
                className="ibtn ag-sheet-close"
                data-sheet-close
                aria-label={t("common.close")}
                onClick={closeSheet}
              >
                <Icon name="x" />
              </button>
            </div>
          </div>

          <div className="sheet-b">
            {/* 4-cell Metric Strip */}
            <div className="ag-metrics">
              <div className="ag-metric">
                <small>{t("agents.store.versionCurrent")}</small>
                <b>{formatVersion(version) || "—"}</b>
              </div>
              <div className="ag-metric">
                <small>{t("agents.store.versionLatest")}</small>
                <b>{formatVersion(status?.latestVersion) || "—"}</b>
              </div>
              <div className="ag-metric">
                <small>{t("agents.store.protocol")}</small>
                <b>{e.protocol}</b>
              </div>
              <div className="ag-metric">
                <small>{t("set.agents.models")}</small>
                <b>
                  {(e.readiness.modelCount ?? e.readiness.models.length)
                    ? t("agents.store.modelsCount", { n: e.readiness.modelCount ?? e.readiness.models.length })
                    : "—"}
                </b>
              </div>
            </div>

            {showAlert ? (
              <div className={`set-note${noteKind ? ` ${noteKind}` : ""}`}>
                <Icon name="info" cls="sm" />
                <span>{setupMessage(e)}</span>
              </div>
            ) : null}

            {/* Auth & Quota block (for installed agents) OR Installation card (for not-installed agents) */}
            {installed || activeAcct ? (
              <div className="set-group">
                <div className="set-row">
                  <div className="rt">
                    <b>
                      {activeAcct
                        ? (activeAcct.displayName ?? activeAcct.email ?? activeAcct.provider)
                        : t("accounts.nativeSection")}
                    </b>
                    <span className="set-sub">
                      {activeAcct
                        ? magpie
                          ? t("auth.magpieLocal")
                          : [activeAcct.provider, activeAcct.plan, activeAcct.orgOrWorkspace]
                              .filter(Boolean)
                              .join(" · ")
                        : (chip?.[0] ?? t("set.agents.ready"))}
                    </span>
                    {maxPct !== null ? (
                      <div className="acct-quota-wrap">
                        <div className="acct-quota-bar">
                          <div
                            className={`acct-quota-fill${maxPct >= 90 ? " is-crit" : maxPct >= 75 ? " is-high" : ""}`}
                            style={{ width: `${Math.min(100, Math.max(2, maxPct))}%` }}
                          />
                        </div>
                        <small className="set-sub">
                          {t("accounts.quotaLabel")} · {Math.round(maxPct)}%
                        </small>
                      </div>
                    ) : null}
                  </div>
                  <div className="ctl" style={{ display: "flex", gap: 6 }}>
                    {canAuth ? (
                      <button type="button" className="btn sm primary" onClick={() => triggerSignIn(e)}>
                        {activeAcct ? t("accounts.relogin") : t("accounts.signIn")}
                      </button>
                    ) : null}
                    {canAuth && activeAcct && e.auth?.canLogout && targetClient.agentAuth ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        disabled={loggingOutId === rawId}
                        onClick={async () => {
                          const ok = await api.overlays.confirm({
                            title: magpie
                              ? t("auth.disconnectMagpie")
                              : t("accounts.logoutConfirmTitle", { name: e.name }),
                            body: magpie ? t("auth.disconnectMagpieNote") : t("accounts.logoutConfirmBody"),
                            ok: magpie ? t("host.disconnect") : t("accounts.logout"),
                            danger: true,
                          });
                          if (!ok) return;
                          setLoggingOutId(rawId);
                          try {
                            await targetClient.agentAuth?.logout(
                              rawId,
                              magpie || e.auth?.topology === "multi-provider" ? activeAcct.provider : null,
                              activeAcct.id,
                            );
                            api.overlays.toast(
                              magpie ? t("auth.magpieDisconnected") : t("accounts.logoutOk", { name: e.name }),
                              { kind: "ok" },
                            );
                          } catch (logoutErr) {
                            api.overlays.toast(t("accounts.logoutFailed", { error: formatUserError(logoutErr, t) }), {
                              kind: "err",
                            });
                          } finally {
                            setLoggingOutId(null);
                          }
                        }}
                      >
                        {magpie ? t("host.disconnect") : t("accounts.logout")}
                      </button>
                    ) : null}
                  </div>
                </div>
                {onNavigateAccounts &&
                e.auth?.supportsIsolatedProfiles !== false &&
                e.manifest?.supportsIsolatedProfiles !== false &&
                (profiles.length > 0 || (canAuth && targetClient.profiles)) ? (
                  <button
                    type="button"
                    className="set-row hit"
                    onClick={() => {
                      closeSheet();
                      onNavigateAccounts("accounts.profilesSection");
                    }}
                  >
                    <Icon name="shield" cls="sm" />
                    <span className="rt">
                      <b>{t("accounts.profilesSection")}</b>
                      <span className="set-sub">
                        {profiles.length ? profiles.map((p) => p.name).join(" · ") : t("accounts.profilesSubtitle")}
                      </span>
                    </span>
                    <Icon name="chev" cls="sm" />
                  </button>
                ) : null}
              </div>
            ) : status?.availableStrategies.length && canSoftware ? (
              <div className="set-group">
                <div className="set-row ag-install-row">
                  <div className="rt">
                    <b>{t("agents.store.installSectionTitle")}</b>
                    <span className={status.installSummary ? "set-sub mono" : "set-sub"}>
                      {status.installSummary ?? t("agents.store.installSectionDesc")}
                    </span>
                  </div>
                  <div className="ctl ag-install-strats">
                    {status.availableStrategies.map((strategy: InstallStrategy) => {
                      const safeVer = freshManagedVersion(status, "install", strategy);
                      return (
                        <button
                          key={strategy}
                          type="button"
                          className="btn xs"
                          disabled={pending || softwareBusy(status)}
                          onClick={() =>
                            void requestSoftware(e, status, {
                              action: "install",
                              strategy,
                              ...(safeVer ? { version: safeVer } : {}),
                            })
                          }
                        >
                          {installStrategyLabel(t, strategy)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Custom ACP Configuration */}
            {customAgent ? (
              <div className="set-section" style={{ marginTop: 16 }}>
                <div className="sec-h">
                  {customAgent.registryId ? t("agents.store.sourceRegistry") : t("agents.store.sourceCustom")}
                </div>
                <div className="set-group">
                  <div className="set-row">
                    <div className="rt" style={{ width: "100%" }}>
                      <b>{t("agents.store.customLaunchCommand")}</b>
                      <div style={{ marginTop: 6 }}>
                        <CommandLine
                          command={formatCommandLine(customAgent.command, customAgent.args)}
                          ariaLabel={t("set.agents.copyCmd")}
                          toastText={t("set.agents.copied")}
                        />
                      </div>
                      {customAgent.env && Object.keys(customAgent.env).length > 0 ? (
                        <div style={{ marginTop: 10 }}>
                          <span className="set-sub">
                            {t("agents.store.customEnvVars")}:{" "}
                            <span className="mono">{Object.keys(customAgent.env).join(", ")}</span>
                          </span>
                        </div>
                      ) : null}
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Collapsible Model Catalog */}
            {e.readiness.models.length > 0 ? (
              <div className="set-section" style={{ marginTop: 16 }}>
                <Disclosure
                  variant="section"
                  className="set-disc-standalone"
                  key={catalogId}
                  onToggle={(open) => setOpenCatalog(open ? (catalogId ?? null) : null)}
                  summary={t("agents.store.modelsCatalogToggle", {
                    n: e.readiness.modelCount ?? e.readiness.models.length,
                  })}
                >
                  <div className="ag-models-wrap">
                    {e.readiness.catalogFallback ? (
                      <small role="status">{catalogStatus(e.readiness.catalogFallback, t, locale)}</small>
                    ) : null}
                    {groupedModels.map(([groupName, models]) => {
                      const multiGroup = groupedModels.length > 1;
                      const unauthed =
                        multiGroup &&
                        canAuth &&
                        authedProviders.size > 0 &&
                        !authedProviders.has(groupName.toLowerCase());
                      return (
                        <div className="ag-model-group" key={groupName}>
                          {multiGroup ? (
                            <div className="ag-model-group-head">
                              <span>{getProviderCatalogEntry(groupName)?.name ?? groupName}</span>
                              {unauthed ? (
                                <button type="button" className="btn xs ghost" onClick={() => triggerSignIn(e)}>
                                  {t("agents.store.providerNeedsAuth")}
                                </button>
                              ) : null}
                            </div>
                          ) : null}
                          <div className="ag-models-grid">
                            {models.map((m) => (
                              <span
                                className={`ag-model-chip${m.isDefault ? " is-default" : ""}`}
                                key={m.id}
                                title={m.resolvedModel ?? m.id}
                              >
                                <span>{m.label}</span>
                                {m.efforts.length > 0 ? <small>{m.efforts.join("/")}</small> : null}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </Disclosure>
              </div>
            ) : e.readiness.status === "ready" || e.readiness.status === "partial" ? (
              <div className="set-section" style={{ marginTop: 14 }}>
                <div className="set-group">
                  <div className="set-row">
                    <div className="rt">
                      {e.capabilities.modelCatalog && catalog.loading ? (
                        <SurfacePending variant="inline" labelKey="agents.store.probing" />
                      ) : (
                        <span className="set-sub" role="status">
                          {t(
                            !e.capabilities.modelCatalog
                              ? "set.agents.noCatalog"
                              : catalog.failed || e.readiness.probeFailure
                                ? "changes.refreshFailed"
                                : "model.emptyDefault",
                          )}
                        </span>
                      )}
                    </div>
                    {e.capabilities.modelCatalog && connected && !catalog.loading ? (
                      <div className="ctl">
                        <button type="button" className="btn xs ghost" onClick={() => refreshOne(e)}>
                          {t("common.retry")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            {/* Native Environment & Config Files */}
            {e.environment &&
            (e.environment.detectedGateway ||
              e.environment.detectedCloudAuth ||
              e.environment.nativeMcpCount !== null ||
              e.environment.nativeSkillCount !== null ||
              e.environment.configFiles.length > 0) ? (
              <div className="set-section" style={{ marginTop: 14 }}>
                <Disclosure variant="section" className="set-disc-standalone" summary={t("agents.store.nativeEnv")}>
                  {e.environment.detectedGateway ? (
                    <div className="set-row">
                      <div className="rt">
                        <b>{t("agents.store.detectedGateway")}</b>
                        <span className="set-sub mono">{e.environment.detectedGateway}</span>
                      </div>
                    </div>
                  ) : null}
                  {e.environment.detectedCloudAuth ? (
                    <div className="set-row">
                      <div className="rt">
                        <b>{t("agents.store.detectedCloudAuth")}</b>
                        <span className="set-sub">{e.environment.detectedCloudAuth}</span>
                      </div>
                    </div>
                  ) : null}
                  {e.environment.nativeMcpCount !== null || e.environment.nativeSkillCount !== null ? (
                    <div className="set-row">
                      <div className="rt">
                        <b>
                          {t("agents.store.nativeMcpSkills", {
                            mcp: e.environment.nativeMcpCount ?? 0,
                            skills: e.environment.nativeSkillCount ?? 0,
                          })}
                        </b>
                      </div>
                    </div>
                  ) : null}
                  {e.environment.configFiles.map((cfg) => (
                    <div className="set-row" key={cfg.path}>
                      <div className="rt">
                        <b>{cfg.label}</b>
                        <span className="set-sub mono" style={{ overflowWrap: "anywhere" }}>
                          {cfg.path}
                        </span>
                      </div>
                      {local && cfg.exists && api.platform.revealPath ? (
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => void api.platform.revealPath?.(cfg.path)}
                        >
                          {t("agents.store.openInFinder")}
                        </button>
                      ) : (
                        <span className="set-status">{cfg.exists ? t("set.agents.ready") : "—"}</span>
                      )}
                    </div>
                  ))}
                </Disclosure>
              </div>
            ) : null}

            {/* Executable Path & Capabilities */}
            <div className="set-section" style={{ marginTop: 14 }}>
              <Disclosure
                variant="section"
                className="set-disc-standalone"
                summary={t("agents.store.capabilitiesAndBinary")}
                trailing={
                  <span className="num">
                    {CAPS.filter(([k]) => e.capabilities[k]).length}/{CAPS.length}
                  </span>
                }
              >
                <dl className="set-facts">
                  <div>
                    <dt>{t("set.agents.binary")}</dt>
                    <dd className="mono">{e.readiness.binary ?? "—"}</dd>
                  </div>
                </dl>
                {e.capabilities.permissionModes.includes("read-only") ? (
                  <p className="set-sub">{t(permissionDescription("read-only", e.capabilities.readOnlyEnforcement))}</p>
                ) : null}
                <div className="set-caps">
                  {CAPS.map(([k, labelKey]) => (
                    <span className={`cap${e.capabilities[k] ? " on" : ""}`} key={k}>
                      <Icon name={e.capabilities[k] ? "check" : "minus"} cls="xs" />
                      {t(labelKey)}
                    </span>
                  ))}
                </div>
              </Disclosure>
            </div>

            {e.readiness.loginCommand && (local || env.formFactor === "desktop") ? (
              <div className="set-section" style={{ marginTop: 14 }}>
                <div className="sec-h">
                  <span className="sec-h-title">{t("set.agents.loginWith")}</span>
                </div>
                {!local ? <p className="set-sub">{t("set.remoteOnlyCliHint")}</p> : null}
                <CommandLine
                  command={e.readiness.loginCommand}
                  ariaLabel={t("set.agents.copyCmd")}
                  toastText={t("set.agents.copied")}
                />
              </div>
            ) : null}

            {/* Collapsible Advanced: Custom Binary, Proxy, Profiles */}
            {e.kind === "external" ? (
              <div className="set-section" style={{ marginTop: 14 }}>
                <Disclosure variant="section" className="set-disc-standalone" summary={t("agents.store.advanced")}>
                  {canAuth && targetClient.bindings ? (
                    <>
                      <div className="set-row">
                        <div className="rt">
                          <b>{t("agents.store.customBinary")}</b>
                          <input
                            className="input mono"
                            style={{ marginTop: 6, width: "100%" }}
                            value={customBinaryDraft}
                            placeholder="/usr/local/bin/..."
                            onChange={(ev) => setCustomBinaryDraft(ev.target.value)}
                          />
                        </div>
                      </div>
                      <div className="set-row">
                        <div className="rt">
                          <b>{t("agents.store.proxyEnv")}</b>
                          <input
                            className="input mono"
                            style={{ marginTop: 6, width: "100%" }}
                            value={proxyDraft}
                            placeholder="http://127.0.0.1:7890"
                            onChange={(ev) => setProxyDraft(ev.target.value)}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={savingAdv}
                          onClick={() => void saveAdvancedBinding(e)}
                        >
                          {t("common.save")}
                        </button>
                      </div>
                    </>
                  ) : null}
                </Disclosure>
              </div>
            ) : null}
          </div>
        </div>
      </>
    );
  };

  const renderEmptySearch = () => (
    <div className="set-section ag-list-section">
      <div className="set-group">
        <div className="set-row ag-empty-row">
          <div className="rt">
            <b>{t("set.agents.noMatch", { q: q.trim() })}</b>
            {hasRegistry ? <span className="set-sub">{t("agents.store.registryDesc")}</span> : null}
          </div>
          <div className="ctl ag-empty-acts">
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setQ("");
                setStatusFilter("all");
              }}
            >
              {t("agents.store.noMatchReset")}
            </button>
            {hasRegistry ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={(event) => openRegistrySheet(event.currentTarget, q.trim())}
              >
                <Icon name="globe" cls="xs" />
                {t("agents.store.registrySearchCta", { q: q.trim() })}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <div ref={anchorRef} className="ag-page">
      <PageHead
        title={t("set.agents")}
        lead={t("set.agents.lead")}
        actions={<HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />}
      />

      {!local && !canSoftware ? (
        <div className="set-note warn" role="status">
          <Icon name="lock" cls="sm" />
          <span>{t("agents.store.remoteRestricted")}</span>
        </div>
      ) : null}

      {showWebStepUpBanner ? (
        <StepUpInlinePanel
          client={targetClient}
          onUnlocked={() => {
            void software.refresh();
            void loadCustomAgents();
          }}
        />
      ) : null}

      {/* Single-Row Unified Toolbar: Search + Check Updates + Re-detect + Add */}
      <div className="ag-toolbar">
        <label className="set-search ag-search">
          <Icon name="search" cls="sm" />
          <input
            ref={searchRef}
            value={q}
            placeholder={t("set.agents.search")}
            onChange={(e) => setQ(e.target.value)}
          />
          {q ? (
            <button type="button" className="set-search-clear" aria-label={t("common.clear")} onClick={() => setQ("")}>
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </label>

        <div className="ag-toolbar-acts">
          {canSoftware ? (
            <button
              type="button"
              className="btn sm"
              disabled={software.checkingAll || !connected}
              onClick={() => void software.checkAll()}
            >
              <Icon
                name={software.checkingAll ? "reload" : "download"}
                cls={`xs${software.checkingAll ? " ag-spin" : ""}`}
              />
              {software.checkingAll ? t("agents.store.checkingUpdates") : t("agents.store.checkUpdates")}
            </button>
          ) : null}

          {hasRegistry || hasCustom ? (
            <button
              type="button"
              className="btn sm"
              aria-haspopup={hasBothAddOptions ? "menu" : "dialog"}
              disabled={!connected}
              onClick={(event) => {
                if (hasBothAddOptions) {
                  const anchor = event.currentTarget;
                  api.overlays.menu(
                    anchor,
                    [
                      {
                        label: t("agents.store.registryTitle"),
                        sub: t("agents.store.registryDesc"),
                        icon: "globe",
                        run: () => openRegistrySheet(anchor),
                      },
                      {
                        label: t("agents.store.customTitle"),
                        sub: t("agents.store.customDesc"),
                        icon: "term",
                        run: () => openCustomWizard(),
                      },
                    ],
                    { align: "end" },
                  );
                } else if (hasCustom) {
                  openCustomWizard();
                } else {
                  openRegistrySheet(event.currentTarget);
                }
              }}
            >
              <Icon name={hasCustom ? "plus" : "globe"} cls="xs" />
              <span>
                {hasBothAddOptions
                  ? t("agents.store.addAgent")
                  : hasCustom
                    ? t("agents.store.addCustom")
                    : t("agents.store.tabRegistry")}
              </span>
              {hasBothAddOptions ? <Icon name="down" cls="xs" /> : null}
            </button>
          ) : null}

          <button
            type="button"
            className="ibtn sm ag-tool-icon"
            aria-label={t("agents.store.refreshAll")}
            data-tip={t("agents.store.refreshAll")}
            disabled={busy || !connected}
            onClick={() => void refresh()}
          >
            <Icon name="reload" cls={`sm${busy ? " ag-spin" : ""}`} />
          </button>
        </div>
      </div>

      {err || software.listError ? (
        <div className="notice err" role="alert" style={{ marginTop: 12 }}>
          <Icon name="info" cls="sm" />
          <span>{err ?? software.listError}</span>
        </div>
      ) : null}

      {/* Unified Status Filter & Bulk Update Strip */}
      {showStatusStrip ? (
        <div className="ag-status-strip">
          {filterPills.length > 0 ? (
            <fieldset className="ag-filter-pills" aria-label={t("agents.store.statusFiltersLabel")}>
              <button
                type="button"
                className="ag-filter-pill"
                aria-pressed={effectiveFilter === "all"}
                onClick={() => setStatusFilter("all")}
              >
                <span>{t("agents.store.filterAll")}</span>
                <span className="ag-filter-count">{allExternal.length}</span>
              </button>
              {filterPills.map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  className={`ag-filter-pill${pill.tone ? ` is-${pill.tone}` : ""}`}
                  aria-pressed={effectiveFilter === pill.id}
                  onClick={() => setStatusFilter(pill.id)}
                >
                  {pill.tone ? <i className={`ag-filter-dot is-${pill.tone}`} aria-hidden="true" /> : null}
                  <span>{t(pill.labelKey)}</span>
                  <span className="ag-filter-count">{pill.count}</span>
                </button>
              ))}
            </fieldset>
          ) : (
            <span />
          )}

          {classified.updatable.length > 0 && canSoftware ? (
            <button
              type="button"
              className="btn xs primary ag-update-all-btn"
              disabled={software.updatingAll || !connected}
              onClick={() => void software.updateAll()}
            >
              <Icon name="sparkles" cls="xs" />
              {software.updatingAll
                ? t("agents.store.updatingAll")
                : `${t("agents.store.updateAll")} (${classified.updatable.length})`}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Single-Column Unified Agent List */}
      {effectiveFilter === "all" ? (
        allExternal.length === 0 ? (
          <div className="set-section ag-list-section">
            <div className="set-group">
              <div className="set-row">
                <div className="rt">
                  <b>{t("set.agents.none")}</b>
                </div>
              </div>
            </div>
          </div>
        ) : installedVisible.length === 0 && availableVisible.length === 0 ? (
          renderEmptySearch()
        ) : (
          <>
            {classified.installed.length === 0 && !needle ? (
              <div className="notice muted ag-zero-notice" role="status">
                <Icon name="agent" cls="sm" />
                <div className="ag-zero-copy">
                  <b>{t("agents.store.zeroReadyTitle")}</b>
                  <span>{t("agents.store.zeroReadyDesc")}</span>
                </div>
              </div>
            ) : null}

            {installedVisible.length > 0 ? (
              <section className="set-section ag-list-section" aria-label={t("agents.store.sectionInstalled")}>
                {availableVisible.length > 0 ? (
                  <div className="sec-h">
                    <span className="sec-h-title">{t("agents.store.sectionInstalled")}</span>
                    <span className="ag-sec-count">{installedVisible.length}</span>
                  </div>
                ) : null}
                <div className="set-group">{installedVisible.map((e) => renderAgentRow(e, { installed: true }))}</div>
              </section>
            ) : null}

            {availableVisible.length > 0 ? (
              <section className="set-section ag-list-section" aria-label={t("agents.store.sectionAvailable")}>
                <div className="sec-h">
                  <span className="sec-h-title">{t("agents.store.sectionAvailable")}</span>
                  <span className="ag-sec-count">{availableVisible.length}</span>
                </div>
                <div className="set-group">{availableVisible.map((e) => renderAgentRow(e, { installed: false }))}</div>
              </section>
            ) : null}
          </>
        )
      ) : filteredVisible.length > 0 ? (
        <section className="set-section ag-list-section">
          <div className="set-group">
            {filteredVisible.map((e) => {
              const st = softwareByExecutor.get(rawExecId(e.id));
              return renderAgentRow(e, {
                installed: isExecutorInstalled(e, st),
                preferUpdate: effectiveFilter === "updates",
              });
            })}
          </div>
        </section>
      ) : (
        renderEmptySearch()
      )}

      {/* Calm More Agents section (Official ACP Registry + Custom ACP) */}
      {!needle && (hasRegistry || hasCustom) ? (
        <section className="set-section ag-more-section" aria-label={t("agents.store.sectionMore")}>
          <div className="sec-h">
            <span className="sec-h-title">{t("agents.store.sectionMore")}</span>
          </div>
          <div className="set-group">
            {hasRegistry ? (
              <div className="set-ent ag-row ag-more-row">
                <div className="eh">
                  <button
                    type="button"
                    className="eh-main"
                    aria-haspopup="dialog"
                    disabled={!connected}
                    onClick={(event) => openRegistrySheet(event.currentTarget)}
                  >
                    <span className="ag-logo-tile is-accent" aria-hidden="true">
                      <Icon name="globe" cls="sm" />
                    </span>
                    <span className="grow2">
                      <span className="ag-row-title">
                        <b>{t("agents.store.registryTitle")}</b>
                      </span>
                      <span className="set-sub ag-row-sub">{t("agents.store.registryDesc")}</span>
                    </span>
                  </button>
                  <div className="ag-row-end">
                    <span className="ag-more-cta" aria-hidden="true">
                      {t("agents.store.registryBrowse")}
                    </span>
                    <span className="ent-chev ag-row-chev" aria-hidden="true">
                      <Icon name="chev" cls="sm" />
                    </span>
                  </div>
                </div>
              </div>
            ) : null}
            {hasCustom ? (
              <div className="set-ent ag-row ag-more-row">
                <div className="eh">
                  <button
                    type="button"
                    className="eh-main"
                    aria-haspopup="dialog"
                    disabled={!connected}
                    onClick={() => openCustomWizard()}
                  >
                    <span className="ag-logo-tile" aria-hidden="true">
                      <Icon name="term" cls="sm" />
                    </span>
                    <span className="grow2">
                      <span className="ag-row-title">
                        <b>{t("agents.store.customTitle")}</b>
                      </span>
                      <span className="set-sub ag-row-sub">{t("agents.store.customDesc")}</span>
                    </span>
                  </button>
                  <div className="ag-row-end">
                    <span className="ag-more-cta" aria-hidden="true">
                      {t("agents.store.customAddCta")}
                    </span>
                    <span className="ent-chev ag-row-chev" aria-hidden="true">
                      <Icon name="chev" cls="sm" />
                    </span>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      ) : needle &&
        hasRegistry &&
        (installedVisible.length > 0 || availableVisible.length > 0 || filteredVisible.length > 0) ? (
        <div className="ag-search-reg-bar">
          <button
            type="button"
            className="btn xs ghost"
            onClick={(event) => openRegistrySheet(event.currentTarget, q.trim())}
          >
            <Icon name="globe" cls="xs" />
            <span>{t("agents.store.registrySearchCta", { q: q.trim() })}</span>
            <Icon name="arrowR" cls="xs" />
          </button>
        </div>
      ) : null}

      {/* Quick Navigation Footer */}
      <div className="set-quick-links">
        {onNavigateAccounts ? (
          <button type="button" className="set-quick-link" onClick={() => onNavigateAccounts()}>
            <span>{t("accounts.title")}</span>
            <Icon name="arrowR" cls="xs" />
          </button>
        ) : null}
        <button
          type="button"
          className="set-quick-link"
          onClick={() => {
            api.ui.getState().set((s) => ({
              settings: null,
              settingsTarget: null,
              filter: { ...s.filter, "library:sec": "routing" },
            }));
            api.go("library");
          }}
        >
          <span>{t("set.agents.routingCardTitle")}</span>
          <Icon name="arrowR" cls="xs" />
        </button>
      </div>

      {selected && sheetHost ? createPortal(renderDetailSheet(selected), sheetHost) : null}
      {registryOpen && sheetHost
        ? createPortal(
            <AcpRegistrySheet
              api={api}
              client={targetClient}
              initialQuery={registrySeedQuery}
              connected={connected}
              canManage={canSoftware}
              onClose={closeRegistry}
              onOpenExecutor={(rawId) => {
                const match = executors.find((item) => rawExecId(item.id) === rawId);
                setRegistryOpen(false);
                if (match) {
                  setSelectedId(match.id);
                } else {
                  setStatusFilter("all");
                  void loadCustomAgents();
                }
              }}
              onInstalled={() => {
                void loadCustomAgents();
              }}
            />,
            sheetHost,
          )
        : null}
    </div>
  );
}
