// Settings › System & Environment: Environment Doctor, Managed Runtimes, and Host environment diagnostics.
import { HostRequestError } from "@ramulus/client";
import {
  type CliBinaryState,
  type CliBinaryStatus,
  type CliInstallStatus,
  type DoctorCheckItem,
  MANAGED_RUNTIME_IDS,
  type ManagedRuntimeId,
  type RuntimeHealthStatus,
  type RuntimeMirrorPreset,
  type RuntimeSource,
  type RuntimeStatusEntry,
  type SystemDoctorReport,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useDelayedPending } from "../ui/use-delayed-pending.ts";
import { CommandLine, HostPicker, PageHead, Row, Seg, SetSection } from "./controls.tsx";
import type { SettingPageId } from "./registry.ts";

const MIRROR_STORAGE_KEY = "ramulus.runtimeMirror";

function readSavedMirror(): RuntimeMirrorPreset {
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(MIRROR_STORAGE_KEY) : null;
    if (raw === "official" || raw === "cn") return raw;
  } catch {
    // Ignore restricted storage environments.
  }
  return "official";
}

function saveMirror(preset: RuntimeMirrorPreset): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(MIRROR_STORAGE_KEY, preset);
  } catch {
    // Ignore restricted storage environments.
  }
}

const RUNTIME_ICONS: Record<ManagedRuntimeId, IconName> = {
  bun: "bolt",
  uv: "code",
  rg: "search",
  git: "branch",
  ffmpeg: "film",
};

const CHECK_CODE_KEYS: Readonly<Record<string, MessageKey>> = {
  runtime_ready: "sys.checkCode.runtime_ready",
  runtime_missing: "sys.checkCode.runtime_missing",
  runtime_optional_missing: "sys.checkCode.runtime_optional_missing",
  runtime_installing: "sys.checkCode.runtime_installing",
  runtime_outdated: "sys.checkCode.runtime_outdated",
  runtime_error: "sys.checkCode.runtime_error",
  vault_os_protected: "sys.checkCode.vault_os_protected",
  security_vault_protected: "sys.checkCode.vault_os_protected",
  vault_env_key: "sys.checkCode.vault_env_key",
  vault_file_fallback: "sys.checkCode.vault_file_fallback",
  security_vault_file_fallback: "sys.checkCode.vault_file_fallback",
  disk_ok: "sys.checkCode.disk_ok",
  storage_disk_ok: "sys.checkCode.disk_ok",
  disk_low: "sys.checkCode.disk_low",
  storage_disk_low: "sys.checkCode.disk_low",
  disk_critical: "sys.checkCode.disk_critical",
  storage_disk_critical: "sys.checkCode.disk_critical",
  disk_unknown: "sys.checkCode.disk_unknown",
  storage_disk_unknown: "sys.checkCode.disk_unknown",
  network_ok: "sys.checkCode.network_ok",
  network_degraded: "sys.checkCode.network_degraded",
  permissions_ok: "sys.checkCode.permissions_ok",
  permissions_missing: "sys.checkCode.permissions_missing",
  host_resilience_healthy: "sys.checkCode.host_resilience_healthy",
  host_storage_auto_repaired: "sys.checkCode.host_storage_auto_repaired",
  host_storage_degraded: "sys.checkCode.host_storage_degraded",
  host_runtime_faults_isolated: "sys.checkCode.host_runtime_faults_isolated",
  cli_installed: "sys.checkCode.cli_installed",
  cli_path_missing: "sys.checkCode.cli_path_missing",
  cli_missing: "sys.checkCode.cli_missing",
  cli_outdated: "sys.checkCode.cli_outdated",
  cli_shadowed: "sys.checkCode.cli_shadowed",
  cli_conflict: "sys.checkCode.cli_conflict",
};

function cliCommandLabels(cli: CliInstallStatus) {
  return { cli: cli.ramulus.command, computer: cli.computer.command };
}

function cliStatusTone(status: CliBinaryState, onPath: boolean): string {
  switch (status) {
    case "installed":
      return onPath ? "ok" : "att";
    case "missing":
      return "";
    case "outdated":
    case "shadowed":
    case "unavailable":
      return "att";
    case "conflict":
      return "err";
  }
}

function cliTileTone(status: CliBinaryState, onPath: boolean, bundled: boolean): string | undefined {
  switch (status) {
    case "installed":
      return onPath ? "ok" : "att";
    case "missing":
      return bundled ? "bundled" : undefined;
    case "outdated":
    case "shadowed":
    case "unavailable":
      return "att";
    case "conflict":
      return "err";
  }
}

function cliStatusLabelKey(status: CliBinaryState, onPath: boolean): MessageKey {
  if (status === "installed" && !onPath) return "sys.cli.status.linkedPendingPath";
  return `sys.cli.status.${status}` as MessageKey;
}

type CliBannerAction = "install" | "repair" | "replace" | "sync-computer" | null;

interface CliSectionPresentation {
  summaryTone: "ok" | "att" | "err";
  summaryKey: MessageKey;
  summaryIcon: IconName;
  bannerTone: "ready" | "ok" | "att" | "err";
  bannerIcon: IconName;
  bannerTitleKey: MessageKey;
  bannerDescKey: MessageKey;
  primaryAction: CliBannerAction;
  showCopyDoctor: boolean;
  showRemove: boolean;
  showPathCmd: boolean;
}

function resolveCliSectionPresentation(cli: CliInstallStatus): CliSectionPresentation {
  const ramulusConflict = cli.ramulus.status === "conflict";
  const computerConflict = cli.computer.status === "conflict";
  const hasConflict = ramulusConflict || computerConflict;
  const hasOutdated = cli.ramulus.status === "outdated" || cli.computer.status === "outdated";
  const hasShadowed = cli.ramulus.status === "shadowed" || cli.computer.status === "shadowed";
  const ramulusInstalled = cli.ramulus.status === "installed";
  const computerBundled = Boolean(cli.computer.sourcePath);
  const computerInstalled = cli.computer.status === "installed";
  const computerNeedsSync = ramulusInstalled && computerBundled && cli.computer.status === "missing";
  const canRemove = cli.ramulus.managedByRamulus || cli.computer.managedByRamulus;

  if (hasConflict) {
    return {
      summaryTone: "err",
      summaryKey: "sys.cli.summary.needsRepair",
      summaryIcon: "info",
      bannerTone: "err",
      bannerIcon: "info",
      bannerTitleKey: "sys.cli.banner.conflictTitle",
      bannerDescKey: "sys.cli.banner.conflictDesc",
      primaryAction: "replace",
      showCopyDoctor: false,
      showRemove: canRemove,
      showPathCmd: false,
    };
  }

  if (hasOutdated) {
    return {
      summaryTone: "att",
      summaryKey: "sys.cli.summary.needsRepair",
      summaryIcon: "wrench",
      bannerTone: "att",
      bannerIcon: "wrench",
      bannerTitleKey: "sys.cli.banner.repairTitle",
      bannerDescKey: "sys.cli.banner.repairDesc",
      primaryAction: "repair",
      showCopyDoctor: false,
      showRemove: canRemove,
      showPathCmd: false,
    };
  }

  if (hasShadowed) {
    return {
      summaryTone: "att",
      summaryKey: "sys.cli.summary.shadowed",
      summaryIcon: "info",
      bannerTone: "att",
      bannerIcon: "term",
      bannerTitleKey: "sys.cli.banner.shadowedTitle",
      bannerDescKey: "sys.cli.banner.shadowedDesc",
      primaryAction: null,
      showCopyDoctor: false,
      showRemove: canRemove,
      showPathCmd: Boolean(cli.pathHint),
    };
  }

  if (ramulusInstalled && !cli.installDirOnPath) {
    return {
      summaryTone: "att",
      summaryKey: "sys.cli.summary.pathPending",
      summaryIcon: "info",
      bannerTone: "att",
      bannerIcon: "term",
      bannerTitleKey: "sys.cli.banner.pathStepTitle",
      bannerDescKey: "sys.cli.banner.pathStepDesc",
      primaryAction: computerNeedsSync ? "sync-computer" : null,
      showCopyDoctor: false,
      showRemove: canRemove,
      showPathCmd: Boolean(cli.pathHint),
    };
  }

  if (ramulusInstalled && computerNeedsSync) {
    return {
      summaryTone: "ok",
      summaryKey: "sys.cli.summary.pathReady",
      summaryIcon: "check",
      bannerTone: "ready",
      bannerIcon: "check",
      bannerTitleKey: "sys.cli.banner.syncComputerTitle",
      bannerDescKey: "sys.cli.banner.syncComputerDesc",
      primaryAction: "sync-computer",
      showCopyDoctor: true,
      showRemove: canRemove,
      showPathCmd: false,
    };
  }

  if (ramulusInstalled) {
    return {
      summaryTone: "ok",
      summaryKey: "sys.cli.summary.pathReady",
      summaryIcon: "check",
      bannerTone: "ok",
      bannerIcon: "check",
      bannerTitleKey: "sys.cli.banner.pathReadyTitle",
      bannerDescKey: computerInstalled ? "sys.cli.banner.pathReadyDesc" : "sys.cli.banner.pathReadyDescRamulusOnly",
      primaryAction: null,
      showCopyDoctor: true,
      showRemove: canRemove,
      showPathCmd: false,
    };
  }

  return {
    summaryTone: "ok",
    summaryKey: "sys.cli.summary.inAppReady",
    summaryIcon: "check",
    bannerTone: "ready",
    bannerIcon: "check",
    bannerTitleKey: "sys.cli.banner.inAppTitle",
    bannerDescKey: computerBundled ? "sys.cli.banner.inAppDesc" : "sys.cli.banner.inAppDescRamulusOnly",
    primaryAction: "install",
    showCopyDoctor: false,
    showRemove: false,
    showPathCmd: false,
  };
}

function runtimeStatusTone(status: RuntimeHealthStatus): string {
  switch (status) {
    case "ready":
      return "ok";
    case "installing":
      return "run";
    case "missing":
    case "outdated":
      return "att";
    case "error":
      return "err";
  }
}

function checkStatusTone(status: DoctorCheckItem["status"]): string {
  switch (status) {
    case "ok":
      return "ok";
    case "warn":
      return "att";
    case "error":
      return "err";
  }
}

function checkStatusIcon(status: DoctorCheckItem["status"]): IconName {
  switch (status) {
    case "ok":
      return "check";
    case "warn":
      return "info";
    case "error":
      return "x";
  }
}

function formatPlatform(platform: string, arch: string): string {
  const pretty =
    platform === "darwin"
      ? "macOS (darwin)"
      : platform === "win32"
        ? "Windows (win32)"
        : platform === "linux"
          ? "Linux"
          : platform;
  return `${pretty} · ${arch}`;
}

function formatDiskBytes(bytes: number | null, unknownLabel: string): string {
  if (bytes === null || !Number.isFinite(bytes)) return unknownLabel;
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  if (bytes >= gib) return `${(bytes / gib).toFixed(bytes >= 10 * gib ? 1 : 2)} GB`;
  if (bytes >= mib) return `${Math.round(bytes / mib)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
}

function humanizeCheckCode(code: string): string {
  return code.replace(/[._-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

function orderRuntimes(entries: readonly RuntimeStatusEntry[]): RuntimeStatusEntry[] {
  const rank = new Map<ManagedRuntimeId, number>(MANAGED_RUNTIME_IDS.map((id, i) => [id, i]));
  return [...entries].sort((a, b) => (rank.get(a.id) ?? 99) - (rank.get(b.id) ?? 99));
}

function isForbiddenError(err: unknown): boolean {
  return err instanceof HostRequestError && err.status === 403;
}

interface InstallFeedback {
  ok: boolean;
  message: string;
}

function routeForDoctorCheck(code: string): SettingPageId {
  const normalized = code.replaceAll(".", "_");
  if (normalized.includes("vault")) return "providers";
  if (normalized.includes("permissions")) return "systemPermissions";
  return "host";
}

export function SystemDoctorPage({
  hostKey: hostKeyProp,
  setHostKey: setHostKeyProp,
  onNavigate,
}: {
  hostKey?: string;
  setHostKey?: (key: string) => void;
  onNavigate?: (id: SettingPageId, key?: string) => void;
} = {}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const env = useDeviceEnvironment();
  const sources = useHostTree((s) => s.hostSources);
  const defaultConnected = useHostTree((s) => s.connection === "live");

  const [localHostKey, setLocalHostKey] = useState(
    () => sources?.find((s) => s.local)?.key ?? sources?.[0]?.key ?? "local",
  );
  const hostKey = hostKeyProp ?? localHostKey;
  const setHostKey = setHostKeyProp ?? setLocalHostKey;
  const activeSource = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const effectiveKey = activeSource?.key ?? "local";
  const local = !activeSource || activeSource.local;
  const connected = activeSource ? activeSource.connection === "live" : defaultConnected;
  const targetClient = api.host.directory?.clientForHost?.(effectiveKey) ?? api.host.client;

  const doctorCacheKey = `systemDoctor:${effectiveKey}`;
  const cachedDoctor = api.host.resources?.peek<SystemDoctorReport>(doctorCacheKey)?.data ?? null;

  const [mirror, setMirror] = useState<RuntimeMirrorPreset>(readSavedMirror);
  const [report, setReport] = useState<SystemDoctorReport | null>(() => cachedDoctor);
  const [loading, setLoading] = useState(() => cachedDoctor === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [readOnly, setReadOnly] = useState(false);
  const [installForbidden, setInstallForbidden] = useState(false);
  const [installingId, setInstallingId] = useState<ManagedRuntimeId | null>(null);
  const [feedbackByRuntime, setFeedbackByRuntime] = useState<Partial<Record<ManagedRuntimeId, InstallFeedback>>>({});
  const [cliBusy, setCliBusy] = useState<"install" | "uninstall" | null>(null);
  const [cliFeedback, setCliFeedback] = useState<InstallFeedback | null>(null);
  const [exportingDiag, setExportingDiag] = useState(false);
  const [lastDiagExport, setLastDiagExport] = useState<{ savedPath: string; filesIncluded: number } | null>(null);
  const canExportDiagnostics = typeof api.platform.desktop?.exportDiagnostics === "function";

  const mountedRef = useRef(true);
  const loadAbortRef = useRef<AbortController | null>(null);
  const hostKeyRef = useRef(effectiveKey);
  hostKeyRef.current = effectiveKey;
  const reportRef = useRef(report);
  reportRef.current = report;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadDoctor = useCallback(
    async (silent = false, fresh = false) => {
      loadAbortRef.current?.abort();
      const controller = new AbortController();
      loadAbortRef.current = controller;
      const requestedHostKey = effectiveKey;

      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
        setReadOnly(false);
      }

      try {
        const next = await targetClient.getSystemDoctor(
          fresh ? { fresh: true, signal: controller.signal } : controller.signal,
        );
        if (!mountedRef.current || controller.signal.aborted || hostKeyRef.current !== requestedHostKey) return;
        api.host.resources?.prime(`systemDoctor:${requestedHostKey}`, next, { staleTimeMs: 30_000 });
        setReport(next);
        setError(null);
        setReadOnly(false);
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted || hostKeyRef.current !== requestedHostKey) return;
        if (isForbiddenError(err)) {
          setReadOnly(true);
          setError(null);
        } else if (!silent || !reportRef.current) {
          setError(err);
        }
      } finally {
        if (mountedRef.current && loadAbortRef.current === controller && hostKeyRef.current === requestedHostKey) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [api.host.resources, effectiveKey, targetClient],
  );

  // Load when mounted or when switching target Host.
  useEffect(() => {
    const cached = api.host.resources?.peek<SystemDoctorReport>(`systemDoctor:${effectiveKey}`)?.data ?? null;
    setReport(cached);
    setError(null);
    setReadOnly(false);
    setInstallForbidden(false);
    setFeedbackByRuntime({});
    setCliFeedback(null);
    void loadDoctor(cached !== null);
  }, [api.host.resources, effectiveKey, loadDoctor]);

  const handleMirrorChange = (next: RuntimeMirrorPreset) => {
    setMirror(next);
    saveMirror(next);
  };

  const handleExportDiagnostics = async () => {
    const exporter = api.platform.desktop?.exportDiagnostics;
    if (!exporter || exportingDiag) return;
    setExportingDiag(true);
    try {
      const result = await exporter();
      if (!mountedRef.current) return;
      if (!result?.savedPath) return;
      const savedPath = result.savedPath;
      setLastDiagExport({ savedPath, filesIncluded: result.filesIncluded });
      const msg = t("sys.diag.saved", { path: savedPath, count: result.filesIncluded });
      api.overlays.toast(msg, {
        kind: "ok",
        ...(api.platform.revealPath
          ? {
              action: {
                label: t("ws.reveal"),
                run: () => api.platform.revealPath?.(savedPath),
              },
            }
          : {}),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      api.overlays.toast(t("sys.diag.failed", { message: formatUserError(err, t) }), { kind: "err" });
    } finally {
      if (mountedRef.current) setExportingDiag(false);
    }
  };

  const copyText = (text: string) => {
    void copyClientText(text, api.platform).then((ok) => {
      if (ok) api.overlays.toast(t("sys.cli.action.copied"), { kind: "ok" });
    });
  };

  const applyCliStatus = (nextCli: CliInstallStatus) => {
    setReport((prev) => (prev ? { ...prev, cli: nextCli } : prev));
  };

  const openBuiltinSkills = () => {
    api.ui.getState().set((s) => ({
      settings: null,
      settingsTarget: null,
      filter: { ...s.filter, "library:sec": "skills" },
    }));
    api.go("library");
  };

  const handleInstallCli = async (force = false) => {
    if (!targetClient.installCliToPath || cliBusy || readOnly) return;
    const conflictPath =
      report?.cli?.ramulus.status === "conflict"
        ? report.cli.ramulus.targetPath
        : report?.cli?.computer.status === "conflict"
          ? report.cli.computer.targetPath
          : null;
    if (conflictPath && !force) {
      const ok = await api.overlays.confirm({
        title: t("sys.cli.replaceConfirmTitle"),
        body: t("sys.cli.replaceConfirmBody", { path: conflictPath }),
        ok: t("sys.cli.action.replace"),
        danger: true,
      });
      if (!ok) return;
      force = true;
    }
    const requestedHostKey = effectiveKey;
    setCliBusy("install");
    setCliFeedback(null);
    try {
      const res = await targetClient.installCliToPath({ force, includeComputer: true });
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;
      applyCliStatus(res.status);
      const feedbackMsg = res.ok
        ? t(
            res.status.computer.status === "installed"
              ? "sys.cli.feedback.installedBoth"
              : "sys.cli.feedback.installedRamulus",
            { dir: res.status.installDir, ...cliCommandLabels(res.status) },
          )
        : res.message;
      setCliFeedback({ ok: res.ok, message: feedbackMsg });
      api.overlays.toast(feedbackMsg, { kind: res.ok ? "ok" : "err" });
      void loadDoctor(true, true);
    } catch (err) {
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;
      const msg = isForbiddenError(err) ? t("sys.installReadOnly") : formatUserError(err, t);
      setCliFeedback({ ok: false, message: msg });
      api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current && hostKeyRef.current === requestedHostKey) setCliBusy(null);
    }
  };

  const handleUninstallCli = async () => {
    if (!targetClient.uninstallCliFromPath || cliBusy || readOnly) return;
    const requestedHostKey = effectiveKey;
    const hadManaged = Boolean(report?.cli?.ramulus.managedByRamulus || report?.cli?.computer.managedByRamulus);
    setCliBusy("uninstall");
    setCliFeedback(null);
    try {
      const res = await targetClient.uninstallCliFromPath();
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;
      applyCliStatus(res.status);
      const feedbackMsg = res.ok
        ? t(hadManaged ? "sys.cli.feedback.removed" : "sys.cli.feedback.nothingRemoved", {
            dir: res.status.installDir,
          })
        : res.message;
      setCliFeedback({ ok: res.ok, message: feedbackMsg });
      api.overlays.toast(feedbackMsg, { kind: res.ok ? "ok" : "err" });
      void loadDoctor(true, true);
    } catch (err) {
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;
      const msg = isForbiddenError(err) ? t("sys.installReadOnly") : formatUserError(err, t);
      setCliFeedback({ ok: false, message: msg });
      api.overlays.toast(msg, { kind: "err" });
    } finally {
      if (mountedRef.current && hostKeyRef.current === requestedHostKey) setCliBusy(null);
    }
  };

  const handleInstall = async (runtimeId: ManagedRuntimeId, force = false) => {
    if (installingId || readOnly) return;
    const requestedHostKey = effectiveKey;
    const runtimeLabel = t(`sys.runtime.${runtimeId}.name`);
    setInstallingId(runtimeId);
    setInstallForbidden(false);
    setFeedbackByRuntime((prev) => {
      const copy = { ...prev };
      delete copy[runtimeId];
      return copy;
    });

    try {
      const result = await targetClient.installManagedRuntime({
        runtimeId,
        mirror,
        ...(force ? { force: true } : {}),
      });
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;

      setReport((prev) => {
        if (!prev) return prev;
        const exists = prev.runtimes.some((r) => r.id === result.runtime.id);
        const nextRuntimes = exists
          ? prev.runtimes.map((r) => (r.id === result.runtime.id ? result.runtime : r))
          : [...prev.runtimes, result.runtime];
        return { ...prev, runtimes: nextRuntimes };
      });

      const msg = result.ok
        ? result.message || t("sys.installSuccess", { runtime: runtimeLabel })
        : result.message || t("sys.installFailed", { runtime: runtimeLabel, message: t("err.generic") });

      setFeedbackByRuntime((prev) => ({ ...prev, [runtimeId]: { ok: result.ok, message: msg } }));
      api.overlays.toast(msg, { kind: result.ok ? "ok" : "err" });
      void loadDoctor(true, true);
    } catch (err) {
      if (!mountedRef.current || hostKeyRef.current !== requestedHostKey) return;
      if (isForbiddenError(err)) {
        setInstallForbidden(true);
        const notice = t("sys.installReadOnly");
        setFeedbackByRuntime((prev) => ({ ...prev, [runtimeId]: { ok: false, message: notice } }));
        api.overlays.toast(notice, { kind: "err" });
      } else {
        const reason = formatUserError(err, t);
        const msg = t("sys.installFailed", { runtime: runtimeLabel, message: reason });
        setFeedbackByRuntime((prev) => ({ ...prev, [runtimeId]: { ok: false, message: msg } }));
        api.overlays.toast(msg, { kind: "err" });
      }
    } finally {
      if (mountedRef.current && hostKeyRef.current === requestedHostKey) {
        setInstallingId(null);
      }
    }
  };

  const orderedRuntimes = useMemo(() => (report ? orderRuntimes(report.runtimes) : []), [report]);
  const runtimeById = useMemo(
    () => new Map<ManagedRuntimeId, RuntimeStatusEntry>(orderedRuntimes.map((r) => [r.id, r])),
    [orderedRuntimes],
  );

  const checkSummary = useMemo(() => {
    const checks = report?.checks ?? [];
    let ok = 0;
    let warn = 0;
    let err = 0;
    for (const c of checks) {
      if (c.status === "ok") ok++;
      else if (c.status === "warn") warn++;
      else err++;
    }
    return { ok, warn, err, total: checks.length };
  }, [report?.checks]);

  const checkedTime = useMemo(() => {
    if (!report?.checkedAt) return null;
    try {
      return new Date(report.checkedAt).toLocaleTimeString(locale);
    } catch {
      return null;
    }
  }, [report?.checkedAt, locale]);

  const vaultTone = report?.vaultSecurityLevel === "file_protected" ? "att" : "ok";
  const issueChecks = useMemo(() => (report?.checks ?? []).filter((c) => c.status !== "ok"), [report?.checks]);
  const okChecks = useMemo(() => (report?.checks ?? []).filter((c) => c.status === "ok"), [report?.checks]);
  const showCliDiag = env.formFactor === "desktop";
  const hostCommand =
    report?.cli?.ramulus.command ?? (local && api.platform.distribution === "nightly" ? "ramulus-nightly" : "ramulus");

  const renderCheckRow = (check: DoctorCheckItem) => {
    const codeKey = CHECK_CODE_KEYS[check.code] ?? CHECK_CODE_KEYS[check.code.replaceAll(".", "_")];
    const codeLabel = codeKey ? t(codeKey) : humanizeCheckCode(check.code);
    const runtimeName = check.runtimeId ? t(`sys.runtime.${check.runtimeId}.name`) : null;
    const title = runtimeName ? `${runtimeName} · ${codeLabel}` : codeLabel;
    const linkedRuntime = check.runtimeId ? runtimeById.get(check.runtimeId) : undefined;
    const checkRuntimeId = check.runtimeId;
    const canInstallCheck =
      check.action === "install_runtime" && checkRuntimeId !== null && (!linkedRuntime || linkedRuntime.installable);

    return (
      <div className="set-row sys-check-row" key={check.id}>
        <span className="sys-check-ic" data-tone={checkStatusTone(check.status)} aria-hidden="true">
          <Icon name={checkStatusIcon(check.status)} cls="xs" />
        </span>
        <div className="rt">
          <b>{title}</b>
          {check.detail ? <span className="set-sub sys-mono-detail">{check.detail}</span> : null}
        </div>
        <div className="ctl">
          {canInstallCheck && checkRuntimeId ? (
            <button
              type="button"
              className="btn xs primary"
              disabled={installingId !== null}
              onClick={() => void handleInstall(checkRuntimeId, check.code === "runtime.error")}
            >
              {installingId === checkRuntimeId ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <Icon name={check.code === "runtime.error" ? "wrench" : "download"} cls="xs" />
              )}
              <span>
                {installingId === checkRuntimeId
                  ? t("sys.action.installing")
                  : t(check.code === "runtime.error" ? "sys.checks.repairRuntime" : "sys.checks.fixRuntime", {
                      runtime: runtimeName ?? checkRuntimeId,
                    })}
              </span>
            </button>
          ) : check.action === "install_cli" && targetClient.installCliToPath ? (
            <button
              type="button"
              className={check.status === "ok" ? "btn xs ghost" : "btn xs primary"}
              disabled={cliBusy !== null}
              onClick={() => void handleInstallCli()}
            >
              {cliBusy === "install" ? (
                <span className="spin" aria-hidden="true" />
              ) : (
                <Icon name={check.code === "cli_missing" ? "download" : "wrench"} cls="xs" />
              )}
              <span>
                {cliBusy === "install"
                  ? t("sys.cli.action.installing")
                  : check.code === "cli_missing"
                    ? t("sys.checks.installCli")
                    : check.code === "cli_conflict"
                      ? t("sys.cli.action.replace")
                      : t("sys.checks.repairCli")}
              </span>
            </button>
          ) : check.action === "open_settings" && onNavigate ? (
            <button type="button" className="btn xs ghost" onClick={() => onNavigate(routeForDoctorCheck(check.code))}>
              <span>{t("sys.checks.openHost")}</span>
              <Icon name="arrowR" cls="xs" />
            </button>
          ) : check.action === "refresh" ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={refreshing || installingId !== null}
              onClick={() => void loadDoctor(true, true)}
            >
              <Icon name="reload" cls="xs" />
              <span>{t("sys.refresh")}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="sys-doc-page">
      <PageHead
        title={t("set.system")}
        lead={t("set.system.lead")}
        actions={<HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />}
      />

      <div className="sys-toolbar">
        <div className="sys-toolbar-meta">
          {checkedTime ? <span className="sys-checked-at num">{t("sys.checkedAt", { time: checkedTime })}</span> : null}
        </div>
        <div className="sys-toolbar-acts">
          <div data-setting="sys.mirror.label" tabIndex={-1}>
            <Seg
              label={t("sys.mirror.label")}
              value={mirror}
              options={[
                ["official", t("sys.mirror.official")],
                ["cn", t("sys.mirror.cn")],
              ]}
              onChange={handleMirrorChange}
            />
          </div>
          <button
            type="button"
            className="btn sm"
            disabled={loading || refreshing || installingId !== null}
            aria-busy={loading || refreshing}
            aria-label={loading || refreshing ? t("sys.refreshing") : undefined}
            onClick={() => void loadDoctor(Boolean(report), true)}
          >
            {loading || refreshing ? <span className="spin" aria-hidden="true" /> : <Icon name="reload" cls="xs" />}
            <span>{t("sys.refresh")}</span>
          </button>
        </div>
      </div>

      {!connected && !report && !loading ? (
        <div className="set-note warn" role="status">
          <Icon name="info" cls="sm" />
          <span>{t("sys.offlineNotice")}</span>
        </div>
      ) : null}

      {readOnly ? (
        <div className="set-note warn sys-readonly" role="status">
          <Icon name="lock" cls="sm" />
          <span>{t("sys.readOnlyNotice")}</span>
        </div>
      ) : null}

      {error && !readOnly ? (
        <div className="set-note err sys-error-banner" role="alert">
          <Icon name="info" cls="sm" />
          <div className="sys-error-copy">
            <span>{formatUserError(error, t) || t("sys.loadError")}</span>
            <button type="button" className="btn xs" onClick={() => void loadDoctor(false, true)}>
              <Icon name="reload" cls="xs" />
              <span>{t("common.retry")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {loading && !report && !readOnly ? <DelayedDoctorSkeleton label={t("sys.loading")} /> : null}

      {report ? (
        <>
          {/* 1. Health Checks Summary Band (issues inline, passing checks collapsed) */}
          <SetSection
            setting="sys.checks.section"
            title={t("sys.checks.section")}
            actions={
              <div className="sys-summary-pills" aria-live="polite">
                {checkSummary.total > 0 && checkSummary.warn === 0 && checkSummary.err === 0 ? (
                  <span className="set-status ok">
                    <Icon name="check" cls="xs" />
                    {t("sys.checks.allOk")}
                  </span>
                ) : (
                  <>
                    {checkSummary.ok > 0 ? (
                      <span className="set-status ok num">{t("sys.checks.okCount", { count: checkSummary.ok })}</span>
                    ) : null}
                    {checkSummary.warn > 0 ? (
                      <span className="set-status att num">
                        {t("sys.checks.warnCount", { count: checkSummary.warn })}
                      </span>
                    ) : null}
                    {checkSummary.err > 0 ? (
                      <span className="set-status err num">
                        {t("sys.checks.errCount", { count: checkSummary.err })}
                      </span>
                    ) : null}
                  </>
                )}
              </div>
            }
          >
            {report.checks.length > 0 ? (
              <>
                {issueChecks.map(renderCheckRow)}
                {okChecks.length > 0 ? (
                  <Disclosure
                    variant="section"
                    className="set-disc-in-group"
                    summary={t("sys.checks.passedToggle", { count: okChecks.length })}
                  >
                    {okChecks.map(renderCheckRow)}
                  </Disclosure>
                ) : null}
              </>
            ) : (
              <div className="set-row">
                <div className="rt">
                  <span className="set-sub">{t("sys.checks.empty")}</span>
                </div>
              </div>
            )}
          </SetSection>

          {/* 1.5. Command Line & Built-in Capabilities Card */}
          {report.cli
            ? (() => {
                const cli = report.cli;
                const pres = resolveCliSectionPresentation(cli);
                const commands = cliCommandLabels(cli);
                const hasBuiltins =
                  cli.builtins.skills + cli.builtins.profiles + cli.builtins.suites + cli.builtins.topics > 0;
                const renderCliBinaryRow = (
                  binary: CliBinaryStatus,
                  icon: IconName,
                  descKey: MessageKey,
                  trailing?: ReactNode,
                ) => {
                  const bundled = binary === cli.ramulus || Boolean(binary.sourcePath);
                  const tone = cliStatusTone(binary.status, cli.installDirOnPath);
                  const tileTone = cliTileTone(binary.status, cli.installDirOnPath, bundled);
                  const showOptionalTag = binary.status === "missing" && bundled;
                  const pathLabelKey: MessageKey =
                    binary.status === "installed"
                      ? "sys.cli.meta.shim"
                      : binary.status === "shadowed" && binary.resolvedPath
                        ? "sys.cli.meta.active"
                        : "sys.cli.meta.target";
                  const displayedPath =
                    binary.status === "shadowed" && binary.resolvedPath ? binary.resolvedPath : binary.targetPath;
                  const detailText =
                    binary.status === "unavailable"
                      ? t("sys.cli.computerUnavailableDetail")
                      : binary.status === "installed" && !cli.installDirOnPath
                        ? null
                        : binary.detail;

                  return (
                    <div className="set-row sys-rt-row" data-cli={binary.command} data-cli-status={binary.status}>
                      <span className="sys-rt-tile" data-tone={tileTone} aria-hidden="true">
                        <Icon name={icon} cls="sm" />
                      </span>
                      <div className="rt">
                        <div className="rt-title">
                          <b className="mono">{binary.command}</b>
                          {bundled ? (
                            <span className="sys-src-pill" data-source="bundled">
                              {t("sys.cli.badge.builtinReady")}
                            </span>
                          ) : null}
                          <span className={`set-status${tone ? ` ${tone}` : ""}`}>
                            {cliBusy === "install" && binary.status !== "unavailable" ? (
                              <span className="spin" aria-hidden="true" />
                            ) : null}
                            {t(cliStatusLabelKey(binary.status, cli.installDirOnPath))}
                          </span>
                          {showOptionalTag ? (
                            <span className="sys-req-tag">{t("sys.cli.tag.optionalTerminal")}</span>
                          ) : null}
                        </div>
                        <span className="set-sub">{t(descKey)}</span>
                        {binary.status !== "unavailable" ? (
                          <div className="sys-rt-meta">
                            <span className="sys-cli-meta-label">{t(pathLabelKey)}</span>
                            <code className="sys-path" title={displayedPath}>
                              {displayedPath}
                            </code>
                          </div>
                        ) : null}
                        {detailText ? (
                          <div className={`sys-rt-msg${binary.status === "conflict" ? " err" : ""}`}>{detailText}</div>
                        ) : null}
                      </div>
                      {trailing ? <div className="ctl">{trailing}</div> : null}
                    </div>
                  );
                };

                const primaryBtnLabel: MessageKey | null =
                  pres.primaryAction === "install"
                    ? "sys.cli.action.install"
                    : pres.primaryAction === "replace"
                      ? "sys.cli.action.replace"
                      : pres.primaryAction === "repair"
                        ? "sys.cli.action.repair"
                        : pres.primaryAction === "sync-computer"
                          ? "sys.cli.action.syncComputer"
                          : null;

                return (
                  <SetSection
                    setting="sys.cli.section"
                    title={t("sys.cli.section")}
                    tip={t("sys.cli.tip")}
                    actions={
                      <div className="sys-summary-pills" aria-live="polite">
                        <span className={`set-status ${pres.summaryTone}`}>
                          <Icon name={pres.summaryIcon} cls="xs" />
                          {t(pres.summaryKey)}
                        </span>
                      </div>
                    }
                  >
                    {/* Guided overview & unified PATH action banner */}
                    <div className="sys-cli-banner" data-tone={pres.bannerTone} data-cli-banner={pres.bannerTone}>
                      <div className="sys-cli-banner-top">
                        <span className="sys-cli-banner-ic" data-tone={pres.bannerTone} aria-hidden="true">
                          <Icon name={pres.bannerIcon} cls="sm" />
                        </span>
                        <div className="sys-cli-banner-copy">
                          <b>{t(pres.bannerTitleKey, commands)}</b>
                          <p>{t(pres.bannerDescKey, { dir: cli.installDir, ...commands })}</p>
                        </div>
                        {targetClient.installCliToPath ? (
                          <div className="sys-cli-ctl">
                            {pres.primaryAction && primaryBtnLabel ? (
                              <button
                                type="button"
                                className="btn sm primary"
                                disabled={cliBusy !== null || readOnly}
                                aria-busy={cliBusy === "install" || undefined}
                                onClick={() => void handleInstallCli()}
                              >
                                {cliBusy === "install" ? (
                                  <span className="spin" aria-hidden="true" />
                                ) : (
                                  <Icon
                                    name={
                                      pres.primaryAction === "install" || pres.primaryAction === "sync-computer"
                                        ? "download"
                                        : "wrench"
                                    }
                                    cls="xs"
                                  />
                                )}
                                <span>
                                  {cliBusy === "install"
                                    ? t("sys.cli.action.installing")
                                    : t(primaryBtnLabel, commands)}
                                </span>
                              </button>
                            ) : null}
                            {pres.showCopyDoctor ? (
                              <button
                                type="button"
                                className="btn sm ghost"
                                onClick={() => copyText(`${commands.cli} doctor`)}
                              >
                                <Icon name="copy" cls="xs" />
                                <span>{t("sys.cli.action.copyDoctor", commands)}</span>
                              </button>
                            ) : null}
                            {pres.showRemove && targetClient.uninstallCliFromPath ? (
                              <button
                                type="button"
                                className="btn sm ghost"
                                disabled={cliBusy !== null || readOnly}
                                aria-busy={cliBusy === "uninstall" || undefined}
                                onClick={() => void handleUninstallCli()}
                              >
                                <span>{t("sys.cli.action.remove")}</span>
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>

                      {pres.showPathCmd && cli.pathHint ? (
                        <div className="sys-cli-banner-cmd" data-cli-path-hint="true">
                          <CommandLine command={cli.pathHint} toastText={t("sys.cli.action.copied")} />
                        </div>
                      ) : null}

                      {cliFeedback ? (
                        <div className={`sys-cli-banner-fb ${cliFeedback.ok ? "ok" : "err"}`} role="status">
                          <Icon name={cliFeedback.ok ? "check" : "info"} cls="xs" />
                          <span>{cliFeedback.message}</span>
                        </div>
                      ) : null}
                    </div>

                    {/* ramulus CLI row */}
                    {renderCliBinaryRow(cli.ramulus, "term", "sys.cli.ramulusDesc")}

                    {/* ramulus-computer driver CLI row */}
                    {renderCliBinaryRow(
                      cli.computer,
                      "monitor",
                      "sys.cli.computerDesc",
                      onNavigate && cli.computer.sourcePath ? (
                        <button type="button" className="btn xs ghost" onClick={() => onNavigate("computer")}>
                          <span>{t("sys.cli.action.openComputer")}</span>
                          <Icon name="arrowR" cls="xs" />
                        </button>
                      ) : null,
                    )}

                    {/* Built-in Capabilities catalog row */}
                    {hasBuiltins ? (
                      <div className="set-row sys-rt-row" data-cli="builtins">
                        <span className="sys-rt-tile" data-tone="bundled" aria-hidden="true">
                          <Icon name="sparkles" cls="sm" />
                        </span>
                        <div className="rt">
                          <div className="rt-title">
                            <b>{t("sys.cli.builtinsTitle")}</b>
                            <span className="sys-src-pill" data-source="bundled">
                              {t("sys.cli.badge.autoLoaded")}
                            </span>
                          </div>
                          <span className="set-sub">{t("sys.cli.builtinsDesc")}</span>
                          <div className="sys-rt-meta">
                            <span className="num">
                              {t("sys.cli.builtinsSummary", {
                                skills: cli.builtins.skills,
                                profiles: cli.builtins.profiles,
                                suites: cli.builtins.suites,
                                topics: cli.builtins.topics,
                              })}
                            </span>
                          </div>
                        </div>
                        <div className="ctl">
                          <button type="button" className="btn xs ghost" onClick={openBuiltinSkills}>
                            <span>{t("sys.cli.openSkills")}</span>
                            <Icon name="arrowR" cls="xs" />
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </SetSection>
                );
              })()
            : null}

          {/* 2. Managed Runtimes Card List */}
          <SetSection setting="sys.runtimes.section" title={t("sys.runtimes.section")} tip={t("sys.runtimes.tip")}>
            {installForbidden ? (
              <div className="set-note warn" role="status">
                <Icon name="lock" cls="sm" />
                <span>{t("sys.installReadOnly")}</span>
              </div>
            ) : null}

            {orderedRuntimes.map((rt) => {
              const isInstalling = installingId === rt.id || rt.status === "installing";
              const effectiveStatus: RuntimeHealthStatus = isInstalling ? "installing" : rt.status;
              const tone = runtimeStatusTone(effectiveStatus);
              const sourceKey = `sys.runtimeSource.${rt.source as RuntimeSource}` as MessageKey;
              const feedback = feedbackByRuntime[rt.id];
              const needsInstall = rt.status === "missing" || rt.status === "outdated" || rt.status === "error";

              return (
                <div className="set-row sys-rt-row" key={rt.id} data-runtime={rt.id}>
                  <span className="sys-rt-tile" data-tone={tone} aria-hidden="true">
                    <Icon name={RUNTIME_ICONS[rt.id]} cls="sm" />
                  </span>
                  <div className="rt">
                    <div className="rt-title">
                      <b>{t(`sys.runtime.${rt.id}.name`)}</b>
                      <span className={`set-status ${tone}`}>
                        {isInstalling ? <span className="spin" aria-hidden="true" /> : null}
                        {t(`sys.runtimeStatus.${effectiveStatus}`)}
                      </span>
                      {rt.source !== "missing" ? (
                        <span className="sys-src-pill" data-source={rt.source}>
                          {t(sourceKey)}
                        </span>
                      ) : null}
                      <span className="sys-req-tag">
                        {rt.required ? t("sys.runtime.required") : t("sys.runtime.optional")}
                      </span>
                    </div>
                    <span className="set-sub">{t(`sys.runtime.${rt.id}.desc`)}</span>
                    <div className="sys-rt-meta">
                      {rt.version ? <span className="num">v{rt.version.replace(/^v/i, "")}</span> : null}
                      {rt.aliases.length > 0 ? (
                        <span>{t("sys.runtime.aliases", { aliases: rt.aliases.join(", ") })}</span>
                      ) : null}
                      {needsInstall && rt.sizeHintMb > 0 ? (
                        <span className="num">{t("sys.runtime.sizeHint", { mb: rt.sizeHintMb })}</span>
                      ) : null}
                      {rt.path ? (
                        <code className="sys-path" title={rt.path}>
                          {rt.path}
                        </code>
                      ) : (
                        <span className="sys-no-path">{t("sys.runtime.noPath")}</span>
                      )}
                    </div>
                    {rt.error ? <div className="sys-rt-msg err">{rt.error}</div> : null}
                    {feedback ? (
                      <div className={`sys-rt-msg ${feedback.ok ? "ok" : "err"}`} role="status">
                        {feedback.message}
                      </div>
                    ) : null}
                  </div>
                  <div className="ctl">
                    {isInstalling ? (
                      <button type="button" className="btn sm" disabled aria-busy="true">
                        <span className="spin" aria-hidden="true" />
                        <span>{t("sys.action.installing")}</span>
                      </button>
                    ) : rt.installable ? (
                      needsInstall ? (
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={installingId !== null}
                          onClick={() => void handleInstall(rt.id, rt.status === "error")}
                        >
                          <Icon name={rt.status === "error" ? "wrench" : "download"} cls="xs" />
                          <span>{rt.status === "error" ? t("sys.action.repair") : t("sys.action.install")}</span>
                        </button>
                      ) : rt.source === "managed" ? (
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={installingId !== null}
                          onClick={() => void handleInstall(rt.id, true)}
                        >
                          <Icon name="reload" cls="xs" />
                          <span>{t("sys.action.reinstall")}</span>
                        </button>
                      ) : null
                    ) : needsInstall ? (
                      <span className="set-status">{t("sys.runtime.notInstallable")}</span>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </SetSection>

          {/* 3. System Environment Facts (collapsed technical facts with inline summary) */}
          <div className="set-section" data-setting="sys.env.section">
            <Disclosure
              variant="section"
              className="set-disc-standalone"
              summary={t("sys.env.section")}
              trailing={
                <span className="set-sub num">
                  {formatPlatform(report.platform, report.arch)} ·{" "}
                  {formatDiskBytes(report.diskFreeBytes, t("sys.env.unknown"))}
                </span>
              }
            >
              <dl className="set-facts sys-env-facts">
                <div>
                  <dt>{t("sys.env.platform")}</dt>
                  <dd>{formatPlatform(report.platform, report.arch)}</dd>
                </div>
                <div>
                  <dt>{t("sys.env.node")}</dt>
                  <dd className="sys-fact-inline">
                    <code className="num">{report.nodeVersion}</code>
                    {report.electronAsNode ? (
                      <span className="set-status ok">{t("sys.env.electronAsNode")}</span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt>{t("sys.env.vault")}</dt>
                  <dd>
                    <span className={`set-status ${vaultTone}`}>
                      <Icon name="shield" cls="xs" />
                      {t(`accounts.vaultLevel.${report.vaultSecurityLevel}`)}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>{t("sys.env.diskFree")}</dt>
                  <dd className="num">{formatDiskBytes(report.diskFreeBytes, t("sys.env.unknown"))}</dd>
                </div>
                <div>
                  <dt>{t("sys.env.managedBinDir")}</dt>
                  <dd>
                    <code className="sys-path" title={report.managedBinDir}>
                      {report.managedBinDir}
                    </code>
                  </dd>
                </div>
                {report.bundledRuntimesDir ? (
                  <div>
                    <dt>{t("sys.env.bundledDir")}</dt>
                    <dd>
                      <code className="sys-path" title={report.bundledRuntimesDir}>
                        {report.bundledRuntimesDir}
                      </code>
                    </dd>
                  </div>
                ) : null}
              </dl>
            </Disclosure>
          </div>
        </>
      ) : null}

      {/* 4. Diagnostics Bundle & CLI */}
      {(canExportDiagnostics || showCliDiag) && (!loading || Boolean(report)) ? (
        <SetSection setting="sys.diag.section" title={t("sys.diag.section")}>
          {canExportDiagnostics ? (
            <div className="set-row sys-diag-row" data-setting="sys.diag.title">
              <span className="sys-rt-tile" data-tone={lastDiagExport ? "ok" : undefined} aria-hidden="true">
                <Icon name="archive" cls="sm" />
              </span>
              <div className="rt">
                <b>{t("sys.diag.title")}</b>
                <span className="set-sub">{t("sys.diag.sub")}</span>
                {lastDiagExport ? (
                  <div className="sys-rt-msg ok" role="status">
                    {t("sys.diag.saved", { path: lastDiagExport.savedPath, count: lastDiagExport.filesIncluded })}
                  </div>
                ) : null}
              </div>
              <div className="ctl">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={exportingDiag}
                  aria-busy={exportingDiag || undefined}
                  onClick={() => void handleExportDiagnostics()}
                >
                  {exportingDiag ? <span className="spin" aria-hidden="true" /> : <Icon name="download" cls="xs" />}
                  <span>{exportingDiag ? t("sys.diag.exporting") : t("sys.diag.export")}</span>
                </button>
              </div>
            </div>
          ) : null}
          {showCliDiag ? (
            <Row
              setting="set.host.diagCmd"
              title={t("set.host.diagCmd")}
              sub={local ? t("set.host.diagSub") : `${t("set.host.diagSub")} · ${t("set.remoteOnlyCliHint")}`}
              extra={<CommandLine command={`${hostCommand} host status --json`} />}
            />
          ) : null}
        </SetSection>
      ) : null}
    </div>
  );
}

function DelayedDoctorSkeleton({ label }: { label: string }) {
  const show = useDelayedPending(true, 150);
  if (!show) return null;
  return (
    <div className="set-section" role="status" aria-label={label}>
      <div className="set-group sys-skel-group">
        {[0, 1, 2].map((idx) => (
          <div className="set-row" key={idx}>
            <div className="set-ent skel grow2">
              <i />
              <i />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
