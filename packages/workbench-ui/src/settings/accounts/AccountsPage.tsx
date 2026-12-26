// Unified Accounts, Providers, Local Services Discovery, Model Gateways / SecretVault & Isolated Multi-Account Profiles page.

import { readComposerMemory } from "../../model/host-composer-memory.ts";
import { SurfacePending } from "../../ui/SurfacePending.tsx";
import "../agents/agent-store.css";
import { type HostClient, HostRequestError } from "@ramulus/client";
import {
  type AgentProfile,
  type CredentialUsageRef,
  type DiscoveredAccountCandidate,
  type DiscoveredLocalService,
  detectProviderFromApiKey,
  type ExecutorBinding,
  type ExecutorInfo,
  getProviderCatalogEntry,
  getProviderLinks,
  type HostCredential,
  type HostCredentialKind,
  type HostCredentialUpdate,
  isExecutorCompatibleWithProvider,
  PROVIDER_CATALOG,
  type ProviderCategory,
  type VaultStatus,
} from "@ramulus/core";
import { formatList } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useHostTree } from "../../host.tsx";
import { type T, useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, ProviderLogo } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { openExternalUrl } from "../../platform-io.ts";
import { draftKey, type ShellApi } from "../../shell/api.ts";
import { useShell } from "../../shell/context.ts";
import { findExecutorByRawKey, resolvePreferredModelConfig } from "../../state/composer-memory.ts";
import { composerOf } from "../../state/ui-store.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { formDialog } from "../../ui/form-dialog.tsx";
import type { MenuItem } from "../../ui/overlays.tsx";
import { RemoteDirBrowser } from "../../ui/RemoteDirBrowser.tsx";
import { useDelayedPending } from "../../ui/use-delayed-pending.ts";
import {
  WizardFooter,
  WizardHead,
  WizardOptionCard,
  WizardOptionGroup,
  WizardStep,
  WizardToggleList,
  WizardToggleRow,
} from "../../ui/Wizard.tsx";
import { currentWs, writeClipboardText } from "../../workbench/actions.tsx";
import { openAuthWizard } from "../agents/AuthWizard.tsx";
import { canManageAgentAuth } from "../agents/use-agent-software.ts";
import { useWebStepUpStatus } from "../agents/use-step-up.ts";
import { HostPicker, PageHead, SetSection } from "../controls.tsx";
import { StepUpInlinePanel } from "../host/StepUpInlinePanel.tsx";
import { AccountPoolsSection } from "./AccountPoolsSection.tsx";
import { AccountQuotaList } from "./AccountQuotaList.tsx";
import { accountQuotaResource, quotaProfile } from "./account-quotas.ts";
import { openDiscoverAccountsWizard, openImportCredentialWizard } from "./ProfileImportWizards.tsx";

const MAX_INLINE_MODELS = 18;

function rawExecId(id: string): string {
  const idx = id.indexOf("~");
  if (idx < 0) return id;
  try {
    return decodeURIComponent(id.slice(idx + 1));
  } catch {
    return id.slice(idx + 1);
  }
}

function normalizeBaseUrl(url: string | null | undefined): string | null {
  const trimmed = url?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${path}`;
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

function isLoopbackUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function isLocalServiceCred(cred: HostCredential): boolean {
  const p = cred.provider.toLowerCase();
  return (
    p === "magpie" ||
    p === "ollama" ||
    p === "lmstudio" ||
    (cred.kind === "custom_gateway" && isLoopbackUrl(cred.baseUrl))
  );
}

function localServiceKindLabel(t: T, kind: DiscoveredLocalService["kind"] | string): string {
  switch (kind.toLowerCase()) {
    case "magpie":
      return t("accounts.localServicesKind.magpie");
    case "ollama":
      return t("accounts.localServicesKind.ollama");
    case "lmstudio":
      return t("accounts.localServicesKind.lmstudio");
    default:
      return t("accounts.localServicesKind.openai-compatible");
  }
}

function isExecutorCompatibleWithCredential(execRawId: string, cred: HostCredential): boolean {
  return isExecutorCompatibleWithProvider(execRawId, cred.provider, cred.kind);
}

interface CredentialModelItem {
  id: string;
  display: string;
  effort: string | null;
}

function modelsForCredential(
  cred: HostCredential,
  matchedService: DiscoveredLocalService | undefined,
  verifiedModels: readonly string[] | undefined,
): CredentialModelItem[] {
  const out: CredentialModelItem[] = [];
  const seen = new Set<string>();
  const prefix = `${cred.id}/`;
  const rawList = verifiedModels && verifiedModels.length > 0 ? verifiedModels : (matchedService?.models ?? []);
  for (const raw of rawList) {
    const id = `${prefix}${raw}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, display: raw, effort: null });
  }
  return out;
}

function formatUsageRefLabel(ref: CredentialUsageRef, _t: T, executors: readonly ExecutorInfo[]): string {
  if (ref.kind === "executor") {
    const exec = executors.find((e) => rawExecId(e.id) === ref.id);
    return exec?.name ?? ref.label;
  }
  return ref.label;
}

interface ProviderPreset {
  id: string;
  label: string;
  category: ProviderCategory;
  kind: HostCredentialKind;
  defaultUrl?: string;
  placeholder: string;
  desc: string;
  apiKeyUrl?: string;
  billingUrl?: string;
  docsUrl?: string;
  keylessAllowed?: boolean;
}

export interface AddCredentialInitial {
  provider?: string;
  label?: string;
  baseUrl?: string;
  kind?: HostCredentialKind;
  hint?: string;
}

interface JustAdoptedNotice {
  credentialId: string;
  baseUrl: string;
  name: string;
  modelCount: number;
}

function presetDescription(t: T, id: string): string {
  switch (id) {
    case "openai-compatible":
      return t("accounts.preset.gatewayDesc");
    case "anthropic":
      return t("accounts.preset.anthropicDesc");
    case "openai":
      return t("accounts.preset.openaiDesc");
    case "google":
      return t("accounts.preset.googleDesc");
    case "deepseek":
      return t("accounts.preset.deepseekDesc");
    case "openrouter":
      return t("accounts.preset.openrouterDesc");
    case "kimi":
      return t("accounts.preset.kimiDesc");
    case "zhipu":
      return t("accounts.preset.zhipuDesc");
    case "qwen":
      return t("accounts.preset.qwenDesc");
    case "minimax":
      return t("accounts.preset.minimaxDesc");
    case "siliconflow":
      return t("accounts.preset.siliconflowDesc");
    case "volcengine":
      return t("accounts.preset.volcengineDesc");
    case "xai":
      return t("accounts.preset.xaiDesc");
    case "mistral":
      return t("accounts.preset.mistralDesc");
    case "groq":
      return t("accounts.preset.groqDesc");
    case "together":
      return t("accounts.preset.togetherDesc");
    case "fireworks":
      return t("accounts.preset.fireworksDesc");
    case "anthropic-compatible":
      return t("accounts.preset.anthropicCompatDesc");
    case "gemini-compatible":
      return t("accounts.preset.geminiCompatDesc");
    case "magpie":
      return t("accounts.preset.magpieDesc");
    case "ollama":
      return t("accounts.preset.ollamaDesc");
    case "lmstudio":
      return t("accounts.preset.lmstudioDesc");
    case "azure":
      return t("accounts.preset.azureDesc");
    default:
      return id;
  }
}

function getProviderPresets(t: T, isRemote: boolean): readonly ProviderPreset[] {
  return PROVIDER_CATALOG.filter((entry) => entry.showInWizard).map((entry) => {
    const label =
      entry.id === "openai-compatible"
        ? t("accounts.preset.gatewayLabel")
        : entry.id === "anthropic-compatible"
          ? t("accounts.preset.anthropicCompatLabel")
          : entry.id === "gemini-compatible"
            ? t("accounts.preset.geminiCompatLabel")
            : entry.name;
    const defaultUrl =
      entry.id === "openai-compatible" ? (isRemote ? undefined : "http://127.0.0.1:3425/v1") : entry.defaultBaseUrl;
    return {
      id: entry.id,
      label,
      category: entry.category,
      kind: entry.kind,
      ...(defaultUrl ? { defaultUrl } : {}),
      placeholder: entry.keyPlaceholder,
      desc: presetDescription(t, entry.id),
      ...(entry.apiKeyUrl ? { apiKeyUrl: entry.apiKeyUrl } : {}),
      ...(entry.billingUrl ? { billingUrl: entry.billingUrl } : {}),
      ...(entry.docsUrl ? { docsUrl: entry.docsUrl } : {}),
      ...(entry.keylessAllowed ? { keylessAllowed: true } : {}),
    };
  });
}

/** Shared entry point so Onboarding and Settings open the exact same multi-provider credential wizard. */
export function openAddCredentialDialog(
  api: ShellApi,
  opts: {
    client?: HostClient;
    isRemote?: boolean;
    initial?: AddCredentialInitial;
    onSaved?: (created: HostCredential, models: string[]) => void;
  } = {},
): boolean {
  const client = opts.client ?? api.host.client;
  const vault = client.vault;
  if (!vault) return false;
  const t = api.t;
  api.overlays.dialog(
    (close) => (
      <AddCredentialWizardBody
        isRemote={Boolean(opts.isRemote)}
        initial={opts.initial}
        onCreate={async (input, createOpts) => {
          const created = await vault.create(input);
          let verifiedModels: string[] = [];
          if (!createOpts?.skipVerify) {
            try {
              const res = await vault.verify(created.id);
              if (res.status === "invalid") {
                await vault.remove(created.id, { force: true }).catch(() => {});
                throw new Error(t("accounts.vaultVerifyFailedKeepOpen", { message: res.message }));
              }
              if (res.models.length > 0) verifiedModels = res.models;
            } catch (verifyErr) {
              if (
                verifyErr instanceof Error &&
                verifyErr.message.includes(t("accounts.vaultVerifyFailedKeepOpen", { message: "" }).slice(0, 6))
              ) {
                throw verifyErr;
              }
            }
          }
          api.overlays.toast(t("set.saved"), { kind: "ok" });
          opts.onSaved?.(created, verifiedModels);
          close();
        }}
        close={close}
      />
    ),
    { title: t("accounts.vaultWizardTitle"), cls: "wiz", sticky: true },
  );
  return true;
}

export function AccountsPage({
  hostKey,
  setHostKey,
  onNavigateAgents,
}: {
  hostKey: string;
  setHostKey: (key: string) => void;
  onNavigateAgents?: () => void;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const sources = useHostTree((s) => s.hostSources);
  const defaultHostKind = useHostTree((s) => s.host?.kind);
  const defaultConnected = useHostTree((s) => s.connection === "live");

  const activeSource = sources?.find((s) => s.key === hostKey) ?? sources?.[0];
  const effectiveKey = activeSource?.key ?? "local";
  const hostState = useHostTree((s) => api.host.directory?.hostState?.(effectiveKey) ?? s);
  const executors = hostState.executors;
  const credentials = hostState.vaultCredentials ?? [];
  const profiles = hostState.agentProfiles ?? [];
  const bindings = hostState.executorBindings ?? [];
  const accountPools = hostState.accountPools ?? [];
  const connected = activeSource ? activeSource.connection === "live" : defaultConnected;
  const local = !activeSource || activeSource.local;
  const hostKind = activeSource ? (activeSource.local ? "local" : "remote") : defaultHostKind;
  const targetClient = api.host.directory?.clientForHost?.(effectiveKey) ?? api.host.client;
  const webStepUp = useWebStepUpStatus(targetClient, api.platform.kind, connected && local);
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
  const projects = hostState.projects ?? [];
  const workspaces = useMemo(
    () => (hostState.workspaces ?? []).filter((w) => !w.archived && w.role !== "companion"),
    [hostState.workspaces],
  );
  const quotaResource = accountQuotaResource(activeSource);
  const canReadQuotas = !activeSource?.capabilities || activeSource.capabilities.includes("read");
  const getQuotas = targetClient.getUsageQuotas;
  const quotas = useHostResource(
    api.host,
    getQuotas && canReadQuotas ? quotaResource.key : null,
    async (signal) => {
      if (!getQuotas) return null;
      try {
        return await getQuotas(signal);
      } catch (err) {
        if (err instanceof HostRequestError && (err.status === 401 || err.status === 403)) return null;
        throw err;
      }
    },
    { ...quotaResource, enabled: connected && canReadQuotas && Boolean(getQuotas) },
  );

  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [profileSearch, setProfileSearch] = useState("");
  const [probingProfileId, setProbingProfileId] = useState<string | null>(null);
  const [adoptingId, setAdoptingId] = useState<string | null>(null);
  const [justAdopted, setJustAdopted] = useState<JustAdoptedNotice | null>(null);
  const [highlightedCredId, setHighlightedCredId] = useState<string | null>(null);
  const [openDrawer, setOpenDrawer] = useState<{ credId: string; kind: "models" | "assign" } | null>(null);
  const [verifiedModelsById, setVerifiedModelsById] = useState<Record<string, string[]>>({});
  const [bindingBusyKey, setBindingBusyKey] = useState<string | null>(null);
  const [authActionBusy, setAuthActionBusy] = useState<string | null>(null);
  const [retryingOverview, setRetryingOverview] = useState(false);
  const [discoveredCandidates, setDiscoveredCandidates] = useState<DiscoveredAccountCandidate[]>([]);
  const [discoveringAccounts, setDiscoveringAccounts] = useState(false);

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pageRootRef = useRef<HTMLDivElement>(null);

  const prevEffectiveKeyRef = useRef(effectiveKey);
  useEffect(() => {
    if (prevEffectiveKeyRef.current === effectiveKey) return;
    prevEffectiveKeyRef.current = effectiveKey;
    setJustAdopted(null);
    setHighlightedCredId(null);
    setOpenDrawer(null);
    setVerifiedModelsById({});
    setRetryingOverview(false);
    setDiscoveredCandidates([]);
  }, [effectiveKey]);

  const targetProfilesClient = targetClient.profiles;
  const runAccountDiscovery = useCallback(
    async (opts?: { openWizardOnResult?: boolean; signal?: AbortSignal }) => {
      if (!connected || !canAuth || !targetProfilesClient) return;
      setDiscoveringAccounts(true);
      try {
        const res = await targetProfilesClient.discover(opts?.signal);
        if (opts?.signal?.aborted) return;
        setDiscoveredCandidates(res.candidates);
        if (opts?.openWizardOnResult) {
          if (res.candidates.length === 0) {
            api.overlays.toast(t("accounts.discoverEmpty"), { kind: "info" });
          } else {
            openDiscoverAccountsWizard(api, {
              title: t("accounts.discoverTitle"),
              candidates: res.candidates,
              profilesClient: targetProfilesClient,
              onAdopted: () => void runAccountDiscovery(),
            });
          }
        }
      } catch (err) {
        if (opts?.signal?.aborted) return;
        if (opts?.openWizardOnResult) {
          api.overlays.toast(formatUserError(err, t), { kind: "err" });
        }
      } finally {
        if (!opts?.signal?.aborted) setDiscoveringAccounts(false);
      }
    },
    [api, canAuth, connected, t, targetProfilesClient],
  );

  // Silent file-only local multi-account scan when Accounts page opens (never prompts OS Keychain).
  useEffect(() => {
    if (!connected || !canAuth || !targetProfilesClient) return;
    const ac = new AbortController();
    void runAccountDiscovery({ signal: ac.signal });
    return () => ac.abort();
  }, [connected, canAuth, targetProfilesClient, runAccountDiscovery]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    },
    [],
  );

  const pulseCredential = useCallback((credId: string, scroll = false) => {
    setHighlightedCredId(credId);
    if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedCredId((cur) => (cur === credId ? null : cur));
    }, 2600);
    if (scroll) {
      requestAnimationFrame(() => {
        const el = pageRootRef.current?.querySelector<HTMLElement>(`[data-od-id="vault.${CSS.escape(credId)}"]`);
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    }
  }, []);

  const targetVault = targetClient.vault;
  const vaultRes = useHostResource<VaultStatus>(
    api.host,
    connected && canAuth && targetVault ? `vault:status:${effectiveKey}` : null,
    (signal) => {
      if (!targetVault) return Promise.reject(new Error("Vault unavailable"));
      return targetVault.status(signal);
    },
    {
      staleTimeMs: 15_000,
      tags: ["vault:status"],
      enabled: Boolean(connected && canAuth && targetVault),
    },
  );
  const vaultStatus = vaultRes.data;
  const loadVaultStatus = useCallback(() => {
    void vaultRes.refresh(true);
  }, [vaultRes.refresh]);

  const installedExternal = useMemo(
    () => executors.filter((e) => e.kind === "external" && e.readiness.status !== "not-installed"),
    [executors],
  );

  const localServices = vaultStatus?.localServices ?? [];
  const secLevel = vaultStatus?.securityLevel;

  const localServiceByUrl = useMemo(() => {
    const map = new Map<string, DiscoveredLocalService>();
    for (const svc of localServices) {
      const norm = normalizeBaseUrl(svc.baseUrl);
      if (norm) map.set(norm, svc);
    }
    return map;
  }, [localServices]);

  const adoptedUrlSet = useMemo(() => {
    const set = new Set<string>();
    for (const cred of credentials) {
      const norm = normalizeBaseUrl(cred.baseUrl);
      if (norm) set.add(norm);
    }
    if (justAdopted) {
      const norm = normalizeBaseUrl(justAdopted.baseUrl);
      if (norm) set.add(norm);
    }
    return set;
  }, [credentials, justAdopted]);

  const pendingLocalServices = useMemo(
    () =>
      localServices.filter((svc) => {
        const norm = normalizeBaseUrl(svc.baseUrl);
        return !norm || !adoptedUrlSet.has(norm);
      }),
    [localServices, adoptedUrlSet],
  );

  // Map executor rawId -> executor_default binding for fast lookups in both sections.
  const defaultBindingByExec = useMemo(() => {
    const map = new Map<string, ExecutorBinding>();
    for (const b of bindings) {
      if (b.scope.kind === "executor_default") map.set(b.executor, b);
    }
    return map;
  }, [bindings]);

  const credentialById = useMemo(() => new Map(credentials.map((c) => [c.id, c])), [credentials]);

  const isRemoteVault = !local || api.platform.kind !== "desktop";

  const openEditCredentialDialog = (cred: HostCredential, customHint?: string) => {
    if (!targetClient.vault) return;
    const vault = targetClient.vault;
    api.overlays.dialog(
      (close) => (
        <EditCredentialDialogBody
          cred={cred}
          hint={customHint}
          onSave={async (patch) => {
            await vault.update(cred.id, patch);
            if (patch.secrets || patch.baseUrl !== undefined) {
              try {
                const res = await vault.verify(cred.id);
                if (res.models.length > 0) {
                  setVerifiedModelsById((prev) => ({ ...prev, [cred.id]: res.models }));
                }
              } catch {
                // Saved cleanly; verification remains optional.
              }
            }
            api.overlays.toast(t("set.saved"), { kind: "ok" });
            loadVaultStatus();
            close();
          }}
          close={close}
        />
      ),
      { title: t("accounts.vaultEditTitle"), cls: "wiz", sticky: true },
    );
  };

  const openAddCredentialWizard = (initial?: AddCredentialInitial, fromLocalService?: DiscoveredLocalService) => {
    if (!targetClient.vault) return;
    const vault = targetClient.vault;
    api.overlays.dialog(
      (close) => (
        <AddCredentialWizardBody
          isRemote={isRemoteVault}
          initial={initial}
          onCreate={async (input, opts) => {
            const created = await vault.create(input);
            let verifiedModels: string[] = fromLocalService?.models ?? [];
            if (!opts?.skipVerify) {
              try {
                const res = await vault.verify(created.id);
                if (res.status === "invalid") {
                  await vault.remove(created.id, { force: true }).catch(() => {});
                  throw new Error(t("accounts.vaultVerifyFailedKeepOpen", { message: res.message }));
                }
                if (res.models.length > 0) {
                  verifiedModels = res.models;
                  setVerifiedModelsById((prev) => ({ ...prev, [created.id]: res.models }));
                }
              } catch (verifyErr) {
                if (
                  verifyErr instanceof Error &&
                  verifyErr.message.includes(t("accounts.vaultVerifyFailedKeepOpen", { message: "" }).slice(0, 6))
                ) {
                  throw verifyErr;
                }
                // Non-fatal network error: credential is saved and can be re-tested from the card.
              }
            }
            api.overlays.toast(t("set.saved"), { kind: "ok" });
            loadVaultStatus();
            if (fromLocalService) {
              setJustAdopted({
                credentialId: created.id,
                baseUrl: created.baseUrl ?? fromLocalService.baseUrl,
                name: created.label,
                modelCount: verifiedModels.length,
              });
            }
            pulseCredential(created.id, false);
            close();
          }}
          close={close}
        />
      ),
      { title: t("accounts.vaultWizardTitle"), cls: "wiz", sticky: true },
    );
  };

  const adoptLocalService = async (svc: DiscoveredLocalService) => {
    if (!targetClient.vault || adoptingId) return;
    // If probe already detected auth required (401/403), route directly to the pre-filled wizard for the Gateway Key.
    if (svc.requiresAuth) {
      openAddCredentialWizard(
        {
          provider: svc.kind === "magpie" ? "magpie" : svc.kind === "ollama" ? "ollama" : "openai-compatible",
          label: svc.name,
          baseUrl: svc.baseUrl,
          kind: "custom_gateway",
          hint: t("accounts.vaultNeedsKeyHint"),
        },
        svc,
      );
      return;
    }

    setAdoptingId(svc.id);
    try {
      const created = await targetClient.vault.create({
        label: svc.name,
        kind: "custom_gateway",
        provider: svc.kind === "magpie" ? "magpie" : svc.kind === "ollama" ? "ollama" : "openai-compatible",
        secrets: { apiKey: "local" },
        baseUrl: svc.baseUrl,
      });
      let models = svc.models;
      let needsKey = false;
      try {
        const verified = await targetClient.vault.verify(created.id);
        if (verified.models.length > 0) {
          models = verified.models;
          setVerifiedModelsById((prev) => ({ ...prev, [created.id]: verified.models }));
        }
        if (verified.status === "invalid") needsKey = true;
      } catch {
        // Non-fatal: the credential is already persisted and usable.
      }
      loadVaultStatus();
      if (needsKey) {
        api.overlays.toast(t("accounts.vaultNeedsKeyHint"), { kind: "info" });
        openEditCredentialDialog(created, t("accounts.vaultNeedsKeyHint"));
      } else {
        setJustAdopted({
          credentialId: created.id,
          baseUrl: created.baseUrl ?? svc.baseUrl,
          name: created.label,
          modelCount: models.length,
        });
        pulseCredential(created.id, false);
        api.overlays.toast(
          models.length > 0
            ? `${svc.name} · ${t("accounts.localServicesReadyModels", { n: models.length })}`
            : t("accounts.localServicesReadyTitle", { name: svc.name }),
          { kind: "ok" },
        );
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setAdoptingId(null);
    }
  };

  const unmanagedDiscovered = useMemo(
    () => discoveredCandidates.filter((c) => !c.alreadyManagedProfileId),
    [discoveredCandidates],
  );

  const openDiscoverWizard = () => {
    if (!targetClient.profiles) return;
    if (discoveredCandidates.length > 0) {
      openDiscoverAccountsWizard(api, {
        title: t("accounts.discoverTitle"),
        candidates: discoveredCandidates,
        profilesClient: targetClient.profiles,
        onAdopted: () => void runAccountDiscovery(),
      });
      return;
    }
    void runAccountDiscovery({ openWizardOnResult: true });
  };

  const openImportWizard = () => {
    if (!targetClient.profiles) return;
    openImportCredentialWizard(api, {
      title: t("accounts.importTitle"),
      profilesClient: targetClient.profiles,
      existingProfiles: profiles,
      onImported: () => void runAccountDiscovery(),
    });
  };

  const needle = profileSearch.trim().toLocaleLowerCase(locale);
  const visibleProfiles = !needle
    ? profiles
    : profiles.filter((p) =>
        [
          p.name,
          p.executor,
          executors.find((e) => rawExecId(e.id) === p.executor)?.name,
          p.lastAccountSummary?.email,
          p.lastAccountSummary?.displayName,
        ].some((value) => value?.toLocaleLowerCase(locale).includes(needle)),
      );
  const chatWorkspace = () => {
    const ws = currentWs(api);
    if (!api.host.directory) return ws;
    const matches = (id: string) => api.host.directory?.sourceForWorkspace(id)?.key === effectiveKey;
    if (ws && matches(ws)) return ws;
    return api.host.getState().workspaces.find((w) => !w.archived && !w.unavailable && matches(w.id))?.id;
  };
  const canOpenChat = !!chatWorkspace();
  const startChat = (executor: ExecutorInfo, profile?: AgentProfile) => {
    const ws = chatWorkspace();
    if (!ws) return;
    const key = draftKey(ws);
    const exec =
      findExecutorByRawKey(api.host.executorsForWorkspace?.(ws) ?? api.host.getState().executors, executor.id) ??
      executor;
    const preferred = resolvePreferredModelConfig({ prefs: readComposerMemory(api, ws), exec, workspaceId: ws });
    api.ui.getState().set((s) => ({
      settings: null,
      settingsTarget: null,
      comp: {
        ...s.comp,
        [key]: {
          ...composerOf(s, key),
          executor: exec.id,
          executorTouched: true,
          workspaceId: ws,
          model: preferred.model,
          effort: preferred.effort,
          fast: preferred.fast,
        },
      },
      draftAccountRequest: { key, executor: rawExecId(exec.id), profileId: profile?.id ?? null, hostKey: effectiveKey },
    }));
    api.openTab(key, { dest: "workbench" });
  };
  const signInProfile = (executor: ExecutorInfo, profile: AgentProfile) => {
    openAuthWizard(api, {
      executor,
      hostKey: effectiveKey,
      remoteHost: !local,
      profileId: profile.id,
      profileName: profile.name,
      profileMode: profile.mode,
      onSuccess: () => void quotas.refresh(),
      ...(canOpenChat ? { onDonePrimary: () => startChat(executor, profile) } : {}),
    });
  };
  const openAddProfileWizard = (initialExecutor?: string) => {
    if (!targetClient.profiles) return;
    const profilesClient = targetClient.profiles;
    const installed = installedExternal.length > 0 ? installedExternal : executors.filter((e) => e.kind === "external");
    const availableExecs = initialExecutor
      ? [...installed].sort(
          (a, b) => Number(rawExecId(b.id) === initialExecutor) - Number(rawExecId(a.id) === initialExecutor),
        )
      : installed;
    api.overlays.dialog(
      (close) => (
        <AddProfileWizardBody
          executors={availableExecs}
          existing={profiles}
          initialExecutor={initialExecutor}
          targetClient={targetClient}
          pickFolder={local ? api.platform.pickFolder : undefined}
          onCreate={async (input) => {
            const created = await profilesClient.create(input);
            setProfileSearch("");
            close();
            const exec = executors.find((e) => rawExecId(e.id) === created.executor);
            if (exec && canAuth) {
              signInProfile(exec, created);
            }
          }}
          close={close}
        />
      ),
      { title: t("accounts.profilesAdd"), cls: "wiz profile-setup", sticky: true },
    );
  };

  const verifyCred = async (cred: HostCredential) => {
    if (!targetClient.vault || verifyingId) return;
    setVerifyingId(cred.id);
    try {
      const res = await targetClient.vault.verify(cred.id);
      if (res.models.length > 0) {
        setVerifiedModelsById((prev) => ({ ...prev, [cred.id]: res.models }));
      }
      api.overlays.toast(res.message, { kind: res.ok ? "ok" : "err" });
      loadVaultStatus();
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setVerifyingId(null);
    }
  };

  const removeCred = async (cred: HostCredential) => {
    if (!targetClient.vault) return;
    const blockingRefs = cred.usedBy.filter((u) => u.kind !== "builtin_engine");
    const ok = await api.overlays.confirm({
      title: `${t("common.delete")} ${cred.label}`,
      body: blockingRefs.length
        ? t("accounts.vaultUsedBy", {
            items: formatList(
              blockingRefs.map((u) => formatUsageRefLabel(u, t, executors)),
              locale,
            ),
          })
        : undefined,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await targetClient.vault.remove(cred.id);
      api.overlays.toast(t("common.delete"), { kind: "ok" });
      setOpenDrawer((cur) => (cur?.credId === cred.id ? null : cur));
      setJustAdopted((cur) => (cur?.credentialId === cred.id ? null : cur));
      loadVaultStatus();
    } catch (err) {
      if (err instanceof HostRequestError && err.code === "credential_in_use") {
        const refs =
          formatList(
            (err.usedBy ?? []).map((u) => formatUsageRefLabel(u, t, executors)),
            locale,
          ) ||
          formatList(
            blockingRefs.map((u) => formatUsageRefLabel(u, t, executors)),
            locale,
          );
        const forceOk = await api.overlays.confirm({
          title: t("accounts.vaultForceDeleteTitle"),
          body: t("accounts.vaultForceDeleteBody", { items: refs }),
          ok: t("accounts.vaultForceDeleteOk"),
          danger: true,
        });
        if (!forceOk) return;
        try {
          await targetClient.vault.remove(cred.id, { force: true });
          api.overlays.toast(t("common.delete"), { kind: "ok" });
          setOpenDrawer((cur) => (cur?.credId === cred.id ? null : cur));
          setJustAdopted((cur) => (cur?.credentialId === cred.id ? null : cur));
          loadVaultStatus();
        } catch (forceErr) {
          api.overlays.toast(forceErr instanceof Error ? forceErr.message : String(forceErr), { kind: "err" });
        }
        return;
      }
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const toggleCredentialAgentBinding = async (cred: HostCredential, exec: ExecutorInfo, isBound: boolean) => {
    if (!targetClient.bindings) return;
    const execRaw = rawExecId(exec.id);
    const busyKey = `${cred.id}:${execRaw}`;
    if (bindingBusyKey) return;
    setBindingBusyKey(busyKey);
    try {
      const existing = defaultBindingByExec.get(execRaw);
      const hasExtraOverrides = Boolean(existing?.customBinary || Object.keys(existing?.envOverrides ?? {}).length > 0);
      if (isBound) {
        if (existing) {
          if (hasExtraOverrides) {
            await targetClient.bindings.upsert({
              executor: execRaw,
              scope: { kind: "executor_default" },
              target: { kind: "native_default" },
              envOverrides: existing.envOverrides,
              customBinary: existing.customBinary,
            });
          } else {
            await targetClient.bindings.remove(existing.id);
          }
        }
        api.overlays.toast(t("accounts.vaultAssignSavedOff", { agent: exec.name }), { kind: "ok" });
      } else {
        await targetClient.bindings.upsert({
          executor: execRaw,
          scope: { kind: "executor_default" },
          target: { kind: "host_credential", credentialId: cred.id },
          ...(existing?.envOverrides ? { envOverrides: existing.envOverrides } : {}),
          ...(existing?.customBinary !== undefined ? { customBinary: existing.customBinary } : {}),
        });
        api.overlays.toast(t("accounts.vaultAssignSavedOn", { label: cred.label, agent: exec.name }), { kind: "ok" });
      }
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBindingBusyKey(null);
    }
  };

  const toggleDefaultProfile = async (profile: AgentProfile, isDefault: boolean) => {
    if (!targetClient.bindings) return;
    try {
      const existing = bindings.find((b) => b.executor === profile.executor && b.scope.kind === "executor_default");
      const hasExtraOverrides = Boolean(existing?.customBinary || Object.keys(existing?.envOverrides ?? {}).length > 0);
      if (isDefault) {
        if (existing) {
          if (hasExtraOverrides) {
            await targetClient.bindings.upsert({
              executor: profile.executor,
              scope: { kind: "executor_default" },
              target: { kind: "native_default" },
              envOverrides: existing.envOverrides,
              customBinary: existing.customBinary,
            });
          } else {
            await targetClient.bindings.remove(existing.id);
          }
        }
      } else {
        await targetClient.bindings.upsert({
          executor: profile.executor,
          scope: { kind: "executor_default" },
          target: { kind: "isolated_profile", profileId: profile.id },
          ...(existing?.envOverrides ? { envOverrides: existing.envOverrides } : {}),
          ...(existing?.customBinary !== undefined ? { customBinary: existing.customBinary } : {}),
        });
      }
      api.overlays.toast(t("set.saved"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const removeProfile = async (profile: AgentProfile) => {
    if (!targetClient.profiles) return;
    const ok = await api.overlays.confirm({
      title: `${t("common.delete")} ${profile.name}`,
      body: profile.mode === "external" ? t("accounts.profileExternalDeleteSafe") : profile.directory,
      ok: t("common.delete"),
      danger: true,
    });
    if (!ok) return;
    try {
      await targetClient.profiles.remove(profile.id);
      api.overlays.toast(t("common.delete"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    }
  };

  const addScopedCredentialBinding = async (
    cred: HostCredential,
    exec: ExecutorInfo,
    scope:
      | { kind: "project"; projectId: string; label: string }
      | { kind: "workspace"; workspaceId: string; label: string },
  ) => {
    if (!targetClient.bindings || bindingBusyKey) return;
    const execRaw = rawExecId(exec.id);
    const busyKey = `${cred.id}:scope:${scope.kind}:${scope.kind === "project" ? scope.projectId : scope.workspaceId}`;
    setBindingBusyKey(busyKey);
    try {
      await targetClient.bindings.upsert({
        executor: execRaw,
        scope:
          scope.kind === "project"
            ? { kind: "project", projectId: scope.projectId }
            : { kind: "workspace", workspaceId: scope.workspaceId },
        target: { kind: "host_credential", credentialId: cred.id },
      });
      api.overlays.toast(t("accounts.scopeBindingSaved", { scope: scope.label, agent: exec.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBindingBusyKey(null);
    }
  };

  const addScopedProfileBinding = async (
    profile: AgentProfile,
    scope:
      | { kind: "project"; projectId: string; label: string }
      | { kind: "workspace"; workspaceId: string; label: string },
  ) => {
    if (!targetClient.bindings || bindingBusyKey) return;
    const busyKey = `${profile.id}:scope:${scope.kind}:${scope.kind === "project" ? scope.projectId : scope.workspaceId}`;
    setBindingBusyKey(busyKey);
    try {
      await targetClient.bindings.upsert({
        executor: profile.executor,
        scope:
          scope.kind === "project"
            ? { kind: "project", projectId: scope.projectId }
            : { kind: "workspace", workspaceId: scope.workspaceId },
        target: { kind: "isolated_profile", profileId: profile.id },
      });
      api.overlays.toast(t("accounts.profileScopeAdded", { scope: scope.label, name: profile.name }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBindingBusyKey(null);
    }
  };

  const removeScopedBinding = async (bindingId: string) => {
    if (!targetClient.bindings || bindingBusyKey) return;
    setBindingBusyKey(`rm:${bindingId}`);
    try {
      await targetClient.bindings.remove(bindingId);
      api.overlays.toast(t("common.delete"), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(formatUserError(err, t), { kind: "err" });
    } finally {
      setBindingBusyKey(null);
    }
  };

  const confirmAndLogoutExecutor = async (
    exec: ExecutorInfo,
    rawId: string,
    provider?: string | null,
    accountId?: string | null,
  ) => {
    if (!targetClient.agentAuth || authActionBusy) return;
    const magpie = exec.auth?.accounts.some(
      (a) => a.id === accountId && a.source === "host_vault" && a.provider === "magpie",
    );
    const ok = await api.overlays.confirm({
      title: magpie ? t("auth.disconnectMagpie") : t("accounts.logoutConfirmTitle", { name: exec.name }),
      body: magpie
        ? t("auth.disconnectMagpieNote")
        : provider
          ? t("accounts.logoutProviderConfirmBody", { name: exec.name, provider })
          : t("accounts.logoutConfirmBody"),
      ok: magpie ? t("host.disconnect") : t("accounts.logout"),
      danger: true,
    });
    if (!ok) return;
    setAuthActionBusy(rawId);
    try {
      await targetClient.agentAuth.logout(rawId, provider ?? null, accountId ?? null);
      api.overlays.toast(magpie ? t("auth.magpieDisconnected") : t("accounts.logoutOk", { name: exec.name }), {
        kind: "ok",
      });
    } catch (err) {
      api.overlays.toast(t("accounts.logoutFailed", { error: formatUserError(err, t) }), { kind: "err" });
    } finally {
      setAuthActionBusy(null);
    }
  };

  const vaultSectionNode = (
    <SetSection
      key="vault"
      setting="accounts.vaultSection"
      title={t("accounts.vaultSection")}
      actions={
        <div className="acct-sec-acts">
          {secLevel ? (
            <span className={`acct-sec-badge${secLevel === "file_protected" ? " is-warn" : ""}`}>
              <Icon name="shield" cls="xs" />
              {t(`accounts.vaultLevel.${secLevel}`)}
            </span>
          ) : null}
          {canAuth && targetClient.vault ? (
            <button type="button" className="btn xs primary" onClick={() => openAddCredentialWizard()}>
              <Icon name="plus" cls="xs" />
              {t("accounts.vaultAdd")}
            </button>
          ) : null}
        </div>
      }
    >
      {credentials.length > 0 ? (
        credentials.map((cred) => {
          const normUrl = normalizeBaseUrl(cred.baseUrl);
          const matchedSvc = normUrl ? localServiceByUrl.get(normUrl) : undefined;
          const isLocalCred = isLocalServiceCred(cred);
          const isModelCred = cred.kind === "api_key" || cred.kind === "custom_gateway";
          const models = isModelCred ? modelsForCredential(cred, matchedSvc, verifiedModelsById[cred.id]) : [];

          const boundExternalExecs = installedExternal.filter((e) => {
            const b = defaultBindingByExec.get(rawExecId(e.id));
            return b?.target.kind === "host_credential" && b.target.credentialId === cred.id;
          });
          const compatibleExternalExecs = isModelCred
            ? installedExternal.filter((e) => {
                const raw = rawExecId(e.id);
                const b = defaultBindingByExec.get(raw);
                const alreadyBound = b?.target.kind === "host_credential" && b.target.credentialId === cred.id;
                return alreadyBound || isExecutorCompatibleWithCredential(raw, cred);
              })
            : [];
          const otherRefs = cred.usedBy.filter((u) => u.kind !== "builtin_engine" && u.kind !== "executor");

          const modelsDrawerOpen = openDrawer?.credId === cred.id && openDrawer.kind === "models";
          const assignDrawerOpen = openDrawer?.credId === cred.id && openDrawer.kind === "assign";
          const isHighlighted = highlightedCredId === cred.id;

          // Honest combined status badge (live loopback health + vault verify status).
          let statusLabel: string;
          let statusCls = "";
          let showLiveDot = false;
          if (cred.verifyStatus === "invalid" || (matchedSvc?.requiresAuth && cred.verifyStatus !== "ok")) {
            statusLabel = matchedSvc?.requiresAuth ? t("accounts.localServicesNeedsKey") : t("accounts.vaultInvalid");
            statusCls = "err";
          } else if (matchedSvc?.healthy) {
            statusLabel = t("accounts.vaultRunningConnected");
            statusCls = "ok";
            showLiveDot = true;
          } else if (cred.verifyStatus === "ok") {
            statusLabel = t("accounts.vaultVerified");
            statusCls = "ok";
          } else if (isLocalCred && vaultStatus && !matchedSvc) {
            statusLabel = t("accounts.vaultLocalStopped");
          } else {
            statusLabel = t("accounts.vaultUnverified");
          }

          const iconTone = statusCls === "ok" ? " is-ok" : statusCls === "err" ? " is-err" : "";

          const openMoreMenu = (anchor: HTMLElement) => {
            const items: MenuItem[] = [
              {
                label: t("accounts.vaultEdit"),
                icon: "edit",
                run: () => openEditCredentialDialog(cred),
              },
            ];
            const credBaseUrl = cred.baseUrl;
            if (credBaseUrl) {
              items.push({
                label: t("accounts.vaultCopyBaseUrl"),
                icon: "copy",
                run: async () => {
                  await writeClipboardText(credBaseUrl);
                  api.overlays.toast(t("accounts.vaultCopiedBaseUrl"), { kind: "ok" });
                },
              });
            }
            const provLinks = getProviderLinks(cred.provider);
            const provName = getProviderCatalogEntry(cred.provider)?.name ?? cred.provider;
            if (provLinks.apiKeyUrl) {
              const url = provLinks.apiKeyUrl;
              items.push({
                label: t("accounts.getApiKeyLink", { name: provName }),
                icon: "externalLink",
                run: () => openExternalUrl(url, api.platform),
              });
            }
            if (provLinks.billingUrl) {
              const url = provLinks.billingUrl;
              items.push({
                label: t("accounts.openBillingLink"),
                icon: "externalLink",
                run: () => openExternalUrl(url, api.platform),
              });
            }
            items.push({ sep: true });
            items.push({
              label: t("common.delete"),
              icon: "trash",
              danger: true,
              run: () => void removeCred(cred),
            });
            api.overlays.menu(anchor, items, { align: "end" });
          };

          return (
            <div
              className={`acct-cred-item${isHighlighted ? " is-highlighted" : ""}`}
              key={cred.id}
              data-od-id={`vault.${cred.id}`}
            >
              <div className="set-row acct-cred-row">
                <span className={`acct-cred-ico is-brand${iconTone}`} aria-hidden="true">
                  <ProviderLogo provider={cred.provider} kind={cred.kind} />
                </span>
                <div className="rt">
                  <div className="rt-title">
                    <b>{cred.label}</b>
                    <span className={`set-status${statusCls ? ` ${statusCls}` : ""}`}>
                      {showLiveDot ? <i className="acct-live-dot" aria-hidden="true" /> : null}
                      {statusLabel}
                    </span>
                  </div>
                  <span className="set-sub acct-cred-sub">
                    {isLocalCred && cred.baseUrl ? (
                      <>
                        <span className="mono">{cred.baseUrl}</span>
                        <span> · {localServiceKindLabel(t, matchedSvc?.kind ?? cred.provider)}</span>
                      </>
                    ) : (
                      <span className="mono">
                        {cred.provider} · {cred.hint}
                        {cred.baseUrl ? ` · ${cred.baseUrl}` : ""}
                      </span>
                    )}
                  </span>
                  {cred.verifyStatus === "invalid" && cred.lastVerifyError ? (
                    <span className="set-sub acct-cred-err">{cred.lastVerifyError}</span>
                  ) : null}

                  {(isModelCred &&
                    (models.length > 0 || (canAuth && targetClient.bindings && installedExternal.length > 0))) ||
                  otherRefs.length > 0 ? (
                    <div className="acct-usage-row">
                      {isModelCred && models.length > 0 ? (
                        <button
                          type="button"
                          className={`acct-chip is-active${modelsDrawerOpen ? " is-open" : ""}`}
                          aria-expanded={modelsDrawerOpen}
                          onClick={() => {
                            setOpenDrawer((cur) =>
                              cur?.credId === cred.id && cur.kind === "models"
                                ? null
                                : { credId: cred.id, kind: "models" },
                            );
                          }}
                        >
                          <span className="num">{t("accounts.localServicesModelsCount", { n: models.length })}</span>
                          <Icon name={modelsDrawerOpen ? "down" : "chev"} cls="xs" />
                        </button>
                      ) : null}

                      {isModelCred && canAuth && targetClient.bindings && installedExternal.length > 0 ? (
                        <button
                          type="button"
                          className={`acct-chip${boundExternalExecs.length > 0 ? " is-bound" : ""}${assignDrawerOpen ? " is-open" : ""}`}
                          aria-expanded={assignDrawerOpen}
                          onClick={() =>
                            setOpenDrawer((cur) =>
                              cur?.credId === cred.id && cur.kind === "assign"
                                ? null
                                : { credId: cred.id, kind: "assign" },
                            )
                          }
                        >
                          <span>
                            {boundExternalExecs.length > 0
                              ? t("accounts.vaultAssignedAgents", {
                                  items: formatList(
                                    boundExternalExecs.map((e) => e.name),
                                    locale,
                                  ),
                                })
                              : t("accounts.vaultAssignAgents")}
                          </span>
                          <Icon name={assignDrawerOpen ? "down" : "chev"} cls="xs" />
                        </button>
                      ) : null}

                      {otherRefs.map((ref) => (
                        <span className="ag-prov-badge" key={`${ref.kind}:${ref.id}`}>
                          {formatUsageRefLabel(ref, t, executors)}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>

                <div className="ctl acct-cred-ctl">
                  {canAuth && targetClient.vault ? (
                    <>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={verifyingId === cred.id}
                        onClick={() => void verifyCred(cred)}
                      >
                        {verifyingId === cred.id ? t("accounts.vaultTesting") : t("accounts.vaultTest")}
                      </button>
                      <button
                        type="button"
                        className="ibtn xs acct-more-btn"
                        aria-label={t("accounts.vaultMoreActions")}
                        aria-haspopup="menu"
                        onClick={(ev) => openMoreMenu(ev.currentTarget)}
                      >
                        <Icon name="more" cls="sm" />
                      </button>
                    </>
                  ) : null}
                </div>
              </div>

              {modelsDrawerOpen && models.length > 0 ? (
                <div className="acct-drawer">
                  <div className="acct-drawer-head">
                    <span>{t("accounts.vaultModelsDrawerTitle")}</span>
                  </div>
                  <div className="acct-model-grid">
                    {models.slice(0, MAX_INLINE_MODELS).map((m) => (
                      <button
                        type="button"
                        key={m.id}
                        className="acct-model-chip"
                        onClick={() => {
                          void writeClipboardText(m.display).then(() => {
                            api.overlays.toast(t("set.copied"), { kind: "ok" });
                          });
                        }}
                      >
                        <span className="mono">{m.display}</span>
                        <Icon name="copy" cls="xs" />
                      </button>
                    ))}
                  </div>
                  {models.length > MAX_INLINE_MODELS ? (
                    <small className="acct-drawer-foot num">
                      {t("accounts.vaultModelsMore", { total: models.length })}
                    </small>
                  ) : null}
                </div>
              ) : null}

              {assignDrawerOpen ? (
                <div className="acct-drawer">
                  <div className="acct-drawer-head">
                    <span>{t("accounts.vaultAssignDrawerTitle")}</span>
                  </div>
                  {compatibleExternalExecs.length > 0 ? (
                    <div className="acct-bind-list">
                      {compatibleExternalExecs.map((exec) => {
                        const raw = rawExecId(exec.id);
                        const existing = defaultBindingByExec.get(raw);
                        const existingTarget = existing?.target;
                        const isBoundToThis =
                          existingTarget?.kind === "host_credential" && existingTarget.credentialId === cred.id;
                        const otherBoundLabel =
                          !isBoundToThis && existingTarget?.kind === "host_credential"
                            ? (credentialById.get(existingTarget.credentialId)?.label ?? null)
                            : !isBoundToThis && existingTarget?.kind === "isolated_profile"
                              ? (profiles.find((p) => p.id === existingTarget.profileId)?.name ?? null)
                              : null;
                        const busy = bindingBusyKey === `${cred.id}:${raw}`;
                        const subText = isBoundToThis
                          ? t("accounts.vaultAssignStatusBoundThis")
                          : otherBoundLabel
                            ? t("accounts.vaultAssignStatusBoundOther", { label: otherBoundLabel })
                            : exec.readiness.status === "needs-login"
                              ? t("set.agents.needsLogin")
                              : t("accounts.vaultAssignStatusNative");
                        return (
                          <div className="acct-bind-row" key={exec.id}>
                            <span className="set-logo" style={{ width: 22, height: 22 }}>
                              <ExecLogo executor={exec.id} />
                            </span>
                            <div className="acct-bind-copy">
                              <b>{exec.name}</b>
                              <small
                                className={exec.readiness.status === "needs-login" && !isBoundToThis ? "is-att" : ""}
                              >
                                {subText}
                              </small>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              className="switch"
                              aria-checked={isBoundToThis}
                              aria-label={`${cred.label} · ${exec.name}`}
                              disabled={busy || bindingBusyKey !== null}
                              onClick={() => void toggleCredentialAgentBinding(cred, exec, isBoundToThis)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <small className="acct-drawer-foot">{t("accounts.vaultAssignEmpty")}</small>
                  )}

                  {compatibleExternalExecs.length > 0 && (projects.length > 0 || workspaces.length > 0) ? (
                    <div className="acct-scope-block">
                      <div className="acct-scope-head">
                        <span className="acct-drawer-head">{t("accounts.scopeBindingsTitle")}</span>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={bindingBusyKey !== null}
                          onClick={(ev) => {
                            const items: MenuItem[] = [];
                            for (const exec of compatibleExternalExecs) {
                              for (const proj of projects.slice(0, 8)) {
                                items.push({
                                  label: `${exec.name} · ${proj.name}`,
                                  sub: t("accounts.scopeProject"),
                                  icon: "folder",
                                  run: () =>
                                    void addScopedCredentialBinding(cred, exec, {
                                      kind: "project",
                                      projectId: proj.id,
                                      label: proj.name,
                                    }),
                                });
                              }
                              for (const ws of workspaces.slice(0, 8)) {
                                items.push({
                                  label: `${exec.name} · ${ws.name}`,
                                  sub: t("accounts.scopeWorkspace"),
                                  icon: "branch",
                                  run: () =>
                                    void addScopedCredentialBinding(cred, exec, {
                                      kind: "workspace",
                                      workspaceId: ws.id,
                                      label: ws.name,
                                    }),
                                });
                              }
                            }
                            if (items.length > 0) {
                              api.overlays.menu(ev.currentTarget, items.slice(0, 20), { align: "end" });
                            }
                          }}
                        >
                          <Icon name="plus" cls="xs" />
                          {t("accounts.scopeBindingAdd")}
                        </button>
                      </div>
                      {(() => {
                        const scopedBindings = bindings.filter(
                          (b) =>
                            b.scope.kind !== "executor_default" &&
                            b.target.kind === "host_credential" &&
                            b.target.credentialId === cred.id,
                        );
                        if (scopedBindings.length === 0) return null;
                        return (
                          <div className="acct-scope-chips">
                            {scopedBindings.map((b) => {
                              const execName =
                                executors.find((e) => rawExecId(e.id) === b.executor)?.name ?? b.executor;
                              const scope = b.scope;
                              const scopeName =
                                scope.kind === "project"
                                  ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                                  : scope.kind === "workspace"
                                    ? (workspaces.find((w) => w.id === scope.workspaceId)?.name ?? scope.workspaceId)
                                    : "";
                              return (
                                <span className="acct-scope-pill" key={b.id}>
                                  <span>
                                    {execName} · {scopeName}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label={t("accounts.scopeBindingRemove")}
                                    onClick={() => void removeScopedBinding(b.id)}
                                  >
                                    <Icon name="x" cls="xs" />
                                  </button>
                                </span>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })
      ) : (
        <div className="set-row">
          <div className="rt">
            <span className="set-sub">{t("accounts.vaultEmpty")}</span>
          </div>
        </div>
      )}
    </SetSection>
  );

  const nativeSectionNode = (
    <SetSection
      key="native"
      setting="accounts.nativeSection"
      title={t("accounts.nativeSection")}
      actions={
        onNavigateAgents ? (
          <button type="button" className="btn xs ghost" onClick={onNavigateAgents}>
            {t("set.providers.openAgents")}
            <Icon name="arrowR" cls="xs" />
          </button>
        ) : undefined
      }
    >
      {installedExternal.length > 0 ? (
        installedExternal.map((e) => {
          const rawId = rawExecId(e.id);
          const activeAcct = e.auth?.accounts.find((a) => a.isActive) ?? e.auth?.accounts[0];
          const accounts = e.auth?.accounts ?? [];
          const magpie = activeAcct?.source === "host_vault" && activeAcct.provider === "magpie";
          const execBinding = defaultBindingByExec.get(rawId);
          const boundCred =
            execBinding?.target.kind === "host_credential"
              ? (credentialById.get(execBinding.target.credentialId) ?? null)
              : null;
          const nativeGatewayHost = (() => {
            if (boundCred) return null;
            const rawUrl = activeAcct?.endpoint || null;
            if (rawUrl) {
              try {
                return new URL(rawUrl).host || rawUrl;
              } catch {
                return rawUrl.replace(/^https?:\/\//i, "").split("/")[0] || rawUrl;
              }
            }
            return e.environment?.detectedGateway ?? null;
          })();
          return (
            <div className="set-row" key={e.id}>
              <span className="set-logo" style={{ width: 28, height: 28 }}>
                <ExecLogo executor={e.id} />
              </span>
              <div className="rt">
                <div className="rt-title">
                  <b>{e.name}</b>
                  <span
                    className={`set-status ${e.readiness.status === "ready" || e.readiness.status === "partial" ? "ok" : e.readiness.status === "needs-login" ? "att" : ""}`}
                  >
                    {e.readiness.status === "ready"
                      ? t("set.agents.ready")
                      : e.readiness.status === "needs-login"
                        ? t("set.agents.needsLogin")
                        : e.readiness.status}
                  </span>
                  {boundCred ? (
                    <span className="ag-prov-badge is-native">
                      {t("accounts.nativeBoundBadge", { label: boundCred.label })}
                    </span>
                  ) : nativeGatewayHost ? (
                    <span className="ag-prov-badge is-native">
                      {t("accounts.nativeGatewayBadge", { host: nativeGatewayHost })}
                    </span>
                  ) : null}
                </div>
                <span className="set-sub">
                  {activeAcct
                    ? [
                        activeAcct.email ?? activeAcct.displayName,
                        activeAcct.provider,
                        activeAcct.plan,
                        activeAcct.orgOrWorkspace,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : (e.readiness.message ?? e.protocol)}
                </span>
                {accounts.length > 1 ? (
                  <div className="acct-provider-pills">
                    {accounts.map((a) => (
                      <span className={`ag-prov-badge${a.isActive ? " is-native" : ""}`} key={a.id}>
                        {a.email ?? a.displayName ?? a.provider}
                      </span>
                    ))}
                  </div>
                ) : null}
              </div>
              <div className="ctl">
                {canAuth && accounts.length > 1 && e.auth?.canSwitchAccount && targetClient.agentAuth ? (
                  <button
                    type="button"
                    className="btn xs"
                    disabled={authActionBusy === rawId}
                    onClick={(event) =>
                      api.overlays.menu(
                        event.currentTarget,
                        [...accounts]
                          .sort((a, b) => {
                            const rank = (s: typeof a.status) =>
                              s === "active" || s === "available"
                                ? 2
                                : s === "rate_limited"
                                  ? 0
                                  : s === "expired" || s === "invalid"
                                    ? -1
                                    : 1;
                            const diff = rank(b.status) - rank(a.status);
                            return diff !== 0 ? diff : Number(b.isActive) - Number(a.isActive);
                          })
                          .map((a) => {
                            const statusLabel =
                              a.status === "rate_limited"
                                ? t("accounts.statusRateLimited")
                                : a.status === "expired"
                                  ? t("accounts.statusExpired")
                                  : null;
                            return {
                              label: a.email ?? a.displayName ?? a.id,
                              sub: [statusLabel, a.plan, a.orgOrWorkspace].filter(Boolean).join(" · ") || a.provider,
                              checked: a.isActive,
                              run: async () => {
                                setAuthActionBusy(rawId);
                                try {
                                  await targetClient.agentAuth?.switchAccount(rawId, {
                                    accountId: a.id,
                                    provider: a.provider,
                                  });
                                  api.overlays.toast(
                                    t("accounts.switchOk", { account: a.email ?? a.displayName ?? a.id }),
                                    { kind: "ok" },
                                  );
                                } catch (err) {
                                  api.overlays.toast(t("accounts.switchFailed", { error: formatUserError(err, t) }), {
                                    kind: "err",
                                  });
                                } finally {
                                  setAuthActionBusy(null);
                                }
                              },
                            };
                          }),
                        { align: "end" },
                      )
                    }
                  >
                    {t("accounts.switchAccount")}
                  </button>
                ) : null}
                {canAuth ? (
                  <button
                    type="button"
                    className={`btn xs${e.readiness.status === "needs-login" ? " primary" : ""}`}
                    onClick={() =>
                      openAuthWizard(api, {
                        executor: e,
                        hostKey: effectiveKey,
                        remoteHost: !local,
                      })
                    }
                  >
                    {activeAcct ? t("accounts.relogin") : t("accounts.signIn")}
                  </button>
                ) : null}
                {canAuth && activeAcct && e.auth?.canLogout && targetClient.agentAuth ? (
                  <button
                    type="button"
                    className="btn xs ghost"
                    disabled={authActionBusy === rawId}
                    onClick={(event) => {
                      if (e.auth?.topology === "multi-provider" && accounts.length > 1) {
                        api.overlays.menu(
                          event.currentTarget,
                          accounts.map((a) => ({
                            label: `${t("accounts.logout")} · ${a.displayName ?? a.provider}`,
                            sub: a.provider,
                            danger: true,
                            run: () => void confirmAndLogoutExecutor(e, rawId, a.provider, a.id),
                          })),
                          { align: "end" },
                        );
                        return;
                      }
                      void confirmAndLogoutExecutor(
                        e,
                        rawId,
                        magpie || e.auth?.topology === "multi-provider" ? activeAcct.provider : null,
                        activeAcct.id,
                      );
                    }}
                  >
                    {magpie ? t("host.disconnect") : t("accounts.logout")}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })
      ) : (
        <div className="set-row">
          <div className="rt">
            <span className="set-sub">{t("accounts.nativeEmpty")}</span>
          </div>
        </div>
      )}
    </SetSection>
  );

  const overviewQuotas = useMemo(() => {
    const list = quotas.data ?? [];
    if (!credentials.length) return list;
    return list.filter(
      (q) =>
        q.source !== "host_vault" ||
        q.windows.length > 0 ||
        Boolean(q.balanceDisplay) ||
        q.resetCreditsAvailable != null ||
        q.status === "expired" ||
        q.status === "error" ||
        q.status === "rate_limited",
    );
  }, [quotas.data, credentials.length]);

  const showOverviewLoading = useDelayedPending(quotas.loading, 150);
  const showOverviewSection =
    !connected ||
    Boolean(quotas.error) ||
    overviewQuotas.length > 0 ||
    showOverviewLoading ||
    (retryingOverview && quotas.loading) ||
    (credentials.length === 0 && !quotas.loading);

  return (
    <div ref={pageRootRef}>
      <PageHead
        title={t("accounts.title")}
        lead={t("accounts.subtitle")}
        actions={<HostPicker sources={sources} value={effectiveKey} onChange={setHostKey} />}
      />

      {showWebStepUpBanner ? <StepUpInlinePanel client={targetClient} onUnlocked={() => loadVaultStatus()} /> : null}

      {/* 1. Native CLI sign-ins */}
      {nativeSectionNode}

      {/* 2. Pending-Only Local AI Services Discovery Banner (auto-hides once all discovered services are connected) */}
      {pendingLocalServices.length > 0 ? (
        <section className="acct-service-banner" aria-label={t("accounts.localServices")}>
          <div className="ag-focus-head">
            <span className="ag-focus-head-title">
              <Icon name="sparkles" cls="sm" />
              {t("accounts.localServices")}
            </span>
            <span className="acct-banner-hint">{t("accounts.localServicesHint")}</span>
          </div>
          {pendingLocalServices.map((svc) => {
            const busy = adoptingId === svc.id;
            return (
              <div className="acct-service-row" key={svc.id}>
                <span className="acct-cred-ico is-brand" aria-hidden="true">
                  <ProviderLogo provider={svc.kind} kind="custom_gateway" />
                </span>
                <div className="acct-service-copy">
                  <div className="acct-service-title">
                    <b>{svc.name}</b>
                    {svc.requiresAuth ? (
                      <span className="set-status att">{t("accounts.localServicesNeedsKey")}</span>
                    ) : (
                      <span className="set-status ok num">
                        <i className="acct-live-dot" aria-hidden="true" />
                        {svc.models.length > 0
                          ? `${t("accounts.localServicesRunning")} · ${t("accounts.localServicesModelsCount", { n: svc.models.length })}`
                          : t("accounts.localServicesRunning")}
                      </span>
                    )}
                  </div>
                  <small>
                    <span className="mono">{svc.baseUrl}</span>
                    <span> · {localServiceKindLabel(t, svc.kind)}</span>
                  </small>
                </div>
                <button
                  type="button"
                  className="btn xs primary"
                  disabled={!canAuth || adoptingId !== null}
                  onClick={() => void adoptLocalService(svc)}
                >
                  {busy
                    ? t("accounts.localServicesAdopting")
                    : svc.requiresAuth
                      ? t("accounts.localServicesAdoptWithKey")
                      : t("accounts.localServicesAdopt")}
                </button>
              </div>
            );
          })}
        </section>
      ) : null}

      {/* 2b. Transient Just-Adopted Ready Banner (dismissible; absent on subsequent visits) */}
      {justAdopted ? (
        <section className="acct-ready-banner" aria-live="polite">
          <div className="acct-service-row acct-ready-row">
            <span className="acct-cred-ico is-ok" aria-hidden="true">
              <Icon name="check" cls="sm" />
            </span>
            <div className="acct-service-copy">
              <div className="acct-service-title">
                <b>{t("accounts.localServicesReadyTitle", { name: justAdopted.name })}</b>
                {justAdopted.modelCount > 0 ? (
                  <span className="set-status ok num">
                    {t("accounts.localServicesReadyModels", { n: justAdopted.modelCount })}
                  </span>
                ) : null}
              </div>
              <small className="acct-ready-sub">{t("accounts.localServicesReadySub")}</small>
            </div>
            <div className="acct-ready-acts">
              <button type="button" className="btn xs" onClick={() => pulseCredential(justAdopted.credentialId, true)}>
                {t("accounts.localServicesLocate")}
              </button>
              <button
                type="button"
                className="ibtn xs"
                aria-label={t("accounts.localServicesDismiss")}
                onClick={() => setJustAdopted(null)}
              >
                <Icon name="x" cls="xs" />
              </button>
            </div>
          </div>
        </section>
      ) : null}

      {/* 2c. Model Gateways & API Credentials */}
      {vaultSectionNode}

      {/* 3. Isolated Multi-Account Profiles, Auto-Discovery & Safe RT Import */}
      {profiles.length > 0 || (canAuth && targetClient.profiles) ? (
        <SetSection
          setting="accounts.profilesSection"
          title={t("accounts.profilesSection")}
          tip={t("accounts.profilesSubtitle")}
          actions={
            canAuth && targetClient.profiles ? (
              <div className="acct-prof-actions">
                <button
                  type="button"
                  className="btn xs ghost"
                  disabled={discoveringAccounts}
                  onClick={() => void runAccountDiscovery({ openWizardOnResult: true })}
                >
                  <Icon name="search" cls="xs" />
                  {discoveringAccounts ? t("accounts.discoverScanning") : t("accounts.discoverBtn")}
                </button>
                <button type="button" className="btn xs ghost" onClick={openImportWizard}>
                  <Icon name="key" cls="xs" />
                  {t("accounts.importBtn")}
                </button>
                <button type="button" className="btn sm primary" onClick={() => openAddProfileWizard()}>
                  <Icon name="plus" cls="xs" />
                  {t("accounts.profilesAdd")}
                </button>
              </div>
            ) : undefined
          }
        >
          {unmanagedDiscovered.length > 0 && canAuth && targetClient.profiles ? (
            <div className="acct-discover-banner" data-testid="accounts-discover-banner">
              <div className="acct-discover-banner-main">
                <div className="acct-discover-logos" aria-hidden="true">
                  {[...new Set(unmanagedDiscovered.map((c) => c.executor))].map((ex) => (
                    <span className="set-logo" key={ex} style={{ width: 22, height: 22 }}>
                      <ExecLogo executor={ex} />
                    </span>
                  ))}
                </div>
                <div className="acct-discover-copy">
                  <b>{t("accounts.discoverBannerTitle", { count: unmanagedDiscovered.length })}</b>
                  <span className="set-sub">{t("accounts.discoverBannerSub")}</span>
                </div>
              </div>
              <button type="button" className="btn xs primary" onClick={openDiscoverWizard}>
                {t("accounts.discoverReview")}
              </button>
            </div>
          ) : null}
          {profiles.length === 0 ? (
            <div className="set-row acct-profiles-empty">
              <span className="set-sub">{t("accounts.profilesEmpty")}</span>
            </div>
          ) : null}
          {profiles.length > 3 || profileSearch ? (
            <div className="acct-profile-search">
              <input
                className="input"
                type="search"
                aria-label={t("accounts.profileSearch")}
                placeholder={t("accounts.profileSearch")}
                value={profileSearch}
                onChange={(e) => setProfileSearch(e.target.value)}
              />
              <span className="num">
                {visibleProfiles.length} / {profiles.length}
              </span>
              {profileSearch ? (
                <button
                  type="button"
                  className="ibtn"
                  aria-label={t("common.clear")}
                  onClick={() => setProfileSearch("")}
                >
                  <Icon name="x" cls="xs" />
                </button>
              ) : null}
            </div>
          ) : null}
          {visibleProfiles.map((prof) => {
            const isDefault = bindings.some(
              (b) =>
                b.executor === prof.executor &&
                b.scope.kind === "executor_default" &&
                b.target.kind === "isolated_profile" &&
                b.target.profileId === prof.id,
            );
            const exec = executors.find((e) => rawExecId(e.id) === prof.executor);
            const execInstalled = Boolean(exec && exec.readiness.status !== "not-installed");
            const profAcct = prof.lastAccountSummary;
            const profSignedIn = Boolean(profAcct && profAcct.status !== "expired" && profAcct.status !== "invalid");
            const profStatusBadge =
              profAcct?.status === "expired"
                ? { cls: "err", label: t("accounts.statusExpired") }
                : profAcct?.status === "invalid"
                  ? { cls: "err", label: t("accounts.poolStatusInvalid") }
                  : profAcct?.status === "rate_limited"
                    ? { cls: "att", label: t("accounts.statusRateLimited") }
                    : profSignedIn
                      ? { cls: "ok", label: t("set.agents.ready") }
                      : { cls: "att", label: t("accounts.vaultUnverified") };
            const profileScopedBindings = bindings.filter(
              (b) =>
                b.executor === prof.executor &&
                b.scope.kind !== "executor_default" &&
                b.target.kind === "isolated_profile" &&
                b.target.profileId === prof.id,
            );
            const rename = () =>
              formDialog(api.overlays, {
                title: t("common.rename"),
                sub: exec?.name ?? prof.executor,
                ok: t("common.save"),
                fields: [{ id: "name", label: t("common.name"), value: prof.name }],
                submit: async (values) => {
                  const name = values.name?.trim();
                  if (!name) return { field: "name", message: t("common.nameRequired") };
                  if (profiles.some((p) => p.executor === prof.executor && p.id !== prof.id && p.name === name))
                    return { field: "name", message: t("accounts.profileDuplicate") };
                  await targetClient.profiles?.update(prof.id, { name });
                  setProfileSearch("");
                  void quotas.refresh();
                  return null;
                },
              });
            const openProfileMenu = (anchor: HTMLElement) => {
              const items: MenuItem[] = [];
              if (targetClient.profiles) {
                items.push({
                  label: t("common.rename"),
                  icon: "edit",
                  run: () => {
                    rename();
                  },
                });
                if (execInstalled)
                  items.push({
                    label: t("accounts.profileAddAnother"),
                    icon: "plus",
                    run: () => openAddProfileWizard(prof.executor),
                  });
              }
              if (targetClient.bindings && (projects.length > 0 || workspaces.length > 0)) {
                items.push({
                  label: t("accounts.profileScopeAssign"),
                  icon: "plus",
                  submenu: () => [
                    ...projects.map((p) => ({
                      label: p.name,
                      sub: t("accounts.scopeProject"),
                      icon: "folder" as const,
                      run: () =>
                        void addScopedProfileBinding(prof, {
                          kind: "project",
                          projectId: p.id,
                          label: p.name,
                        }),
                    })),
                    ...(projects.length && workspaces.length ? [{ sep: true as const }] : []),
                    ...workspaces.slice(0, 12).map((w) => ({
                      label: w.name,
                      sub: t("accounts.scopeWorkspace"),
                      icon: "branch" as const,
                      run: () =>
                        void addScopedProfileBinding(prof, {
                          kind: "workspace",
                          workspaceId: w.id,
                          label: w.name,
                        }),
                    })),
                  ],
                });
              }
              if (targetClient.profiles) {
                items.push({
                  label: t("accounts.profileProbe"),
                  icon: "reload",
                  disabled: probingProfileId === prof.id,
                  run: async () => {
                    setProbingProfileId(prof.id);
                    try {
                      const res = await targetClient.profiles?.probe(prof.id);
                      if (res?.state === "authenticated") {
                        api.overlays.toast(
                          t("accounts.profileProbeAuthed", {
                            name: prof.name,
                            account: res.account?.email ?? res.account?.displayName ?? "OK",
                          }),
                          { kind: "ok" },
                        );
                      } else if (res?.state === "unauthenticated") {
                        api.overlays.toast(t("accounts.profileProbeUnauthed", { name: prof.name }), {
                          kind: "info",
                        });
                      } else {
                        api.overlays.toast(t("accounts.profileProbeUnknown", { name: prof.name }), {
                          kind: "info",
                        });
                      }
                    } catch (err) {
                      api.overlays.toast(formatUserError(err, t), { kind: "err" });
                    } finally {
                      setProbingProfileId(null);
                    }
                  },
                });
              }
              if (targetClient.bindings) {
                items.push({
                  label: isDefault ? t("accounts.profileUnbind") : t("accounts.profileBindDefault"),
                  icon: "check",
                  checked: isDefault,
                  run: () => void toggleDefaultProfile(prof, isDefault),
                });
              }
              if (local && api.platform.revealPath) {
                items.push({
                  label: t("accounts.profileRevealDir"),
                  icon: "folder",
                  run: () => void api.platform.revealPath?.(prof.directory),
                });
              }
              items.push({ sep: true });
              items.push({
                label: t("common.delete"),
                icon: "trash",
                danger: true,
                run: () => void removeProfile(prof),
              });
              api.overlays.menu(anchor, items, { align: "end" });
            };
            return (
              <div className="set-row acct-profile-row" key={prof.id} data-od-id={`profile.${prof.id}`}>
                <span className="set-logo" style={{ width: 26, height: 26 }}>
                  <ExecLogo executor={prof.executor} />
                </span>
                <div className="rt">
                  <div className="rt-title">
                    <b>{prof.name}</b>
                    {profiles.some((p) => p.id !== prof.id && p.executor === prof.executor && p.name === prof.name) ? (
                      <span className="set-sub mono">{prof.id.slice(-6)}</span>
                    ) : null}
                    <span className={`set-status ${profStatusBadge.cls}`}>{profStatusBadge.label}</span>
                    <span className={`ag-prov-badge${prof.mode === "managed" ? " is-native" : ""}`}>
                      {prof.mode === "managed" ? t("accounts.profileManaged") : t("accounts.profileExternal")}
                    </span>
                    {prof.vaultSecretBacked ? (
                      <span className="ag-prov-badge is-native">{t("accounts.profileVaultBadge")}</span>
                    ) : null}
                    {isDefault ? <span className="set-status ok">{t("accounts.scopeDefault")}</span> : null}
                  </div>
                  <span className="set-sub acct-profile-id">
                    {[
                      exec?.name ?? prof.executor,
                      profAcct?.email ?? prof.authCredentialHint ?? profAcct?.displayName ?? prof.sourceHint,
                      profAcct?.plan,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                  {profileScopedBindings.length > 0 ? (
                    <div className="acct-scope-chips" style={{ marginTop: 6 }}>
                      {profileScopedBindings.map((b) => {
                        const scope = b.scope;
                        const scopeName =
                          scope.kind === "project"
                            ? (projects.find((p) => p.id === scope.projectId)?.name ?? scope.projectId)
                            : scope.kind === "workspace"
                              ? (workspaces.find((w) => w.id === scope.workspaceId)?.name ?? scope.workspaceId)
                              : "";
                        return (
                          <span className="acct-scope-pill" key={b.id}>
                            <span>{scopeName}</span>
                            {canAuth && targetClient.bindings ? (
                              <button
                                type="button"
                                aria-label={t("accounts.scopeBindingRemove")}
                                onClick={() => void removeScopedBinding(b.id)}
                              >
                                <Icon name="x" cls="xs" />
                              </button>
                            ) : null}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
                {canAuth ? (
                  <div className="ctl">
                    {exec && execInstalled && profSignedIn && canOpenChat ? (
                      <button
                        type="button"
                        className="btn sm"
                        disabled={!connected}
                        onClick={() => startChat(exec, prof)}
                      >
                        {t("accounts.quotaActionChat")}
                      </button>
                    ) : null}
                    {exec && execInstalled ? (
                      <button
                        type="button"
                        className={profSignedIn || prof.vaultSecretBacked ? "btn sm ghost" : "btn sm primary"}
                        disabled={!connected || probingProfileId === prof.id}
                        onClick={() => signInProfile(exec, prof)}
                      >
                        {probingProfileId === prof.id ? <span className="spin" aria-hidden="true" /> : null}
                        {profSignedIn ? t("accounts.relogin") : t("accounts.profileLogin")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="ibtn sm"
                      aria-label={t("agents.store.moreActions")}
                      aria-haspopup="menu"
                      onClick={(ev) => openProfileMenu(ev.currentTarget)}
                    >
                      <Icon name="more" cls="sm" />
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </SetSection>
      ) : (
        <div className="set-section" data-setting="accounts.profilesSection">
          <Disclosure variant="section" className="set-disc-standalone" summary={t("accounts.profilesSection")}>
            <div className="set-row">
              <div className="rt">
                <span className="set-sub">{t("accounts.profilesSubtitle")}</span>
              </div>
              {canAuth && targetClient.profiles ? (
                <div className="ctl">
                  <button type="button" className="btn sm primary" onClick={() => openAddProfileWizard()}>
                    <Icon name="plus" cls="xs" />
                    {t("accounts.profilesAdd")}
                  </button>
                </div>
              ) : null}
            </div>
          </Disclosure>
        </div>
      )}

      {/* 3b. Account Pools & Auto-Failover */}
      {accountPools.length > 0 || (canAuth && targetClient.pools) ? (
        <AccountPoolsSection
          api={api}
          targetClient={targetClient}
          canAuth={canAuth}
          pools={accountPools}
          profiles={profiles}
          credentials={credentials}
          bindings={bindings}
          executors={executors}
          quotas={quotas.data ?? []}
          projects={projects}
          workspaces={workspaces}
        />
      ) : null}

      {/* 4. Accounts & subscriptions (quota & subscription overview at the bottom) */}
      {showOverviewSection ? (
        <SetSection setting="accounts.overview" title={t("accounts.overview")}>
          {!connected ? (
            <div className="usage-empty-box" role="status">
              {t("host.disconnected")}
            </div>
          ) : null}
          {quotas.error ? (
            <div className="set-note err voice-error-row" role="alert">
              <span>{quotas.error}</span>
              <button
                type="button"
                className="btn sm"
                disabled={!connected}
                onClick={() => {
                  setRetryingOverview(true);
                  void quotas.refresh().finally(() => setRetryingOverview(false));
                }}
              >
                {t("common.retry")}
              </button>
            </div>
          ) : null}
          {overviewQuotas.length ? (
            <AccountQuotaList
              quotas={overviewQuotas}
              now={Date.now()}
              showAll
              actions={{
                busyId: authActionBusy,
                canRelogin: (q) =>
                  canAuth &&
                  q.source !== "gateway_live" &&
                  quotaProfile(q, profiles) !== null &&
                  executors.some((e) => rawExecId(e.id) === q.executor && e.readiness.status !== "not-installed"),
                onRelogin: (q) => {
                  const executor = executors.find((e) => rawExecId(e.id) === q.executor);
                  const profile = quotaProfile(q, profiles);
                  if (!executor || profile === null) return;
                  if (profile) signInProfile(executor, profile);
                  else
                    openAuthWizard(api, {
                      executor,
                      hostKey: effectiveKey,
                      remoteHost: !local,
                      onSuccess: () => void quotas.refresh(),
                    });
                },
                canSwitch: (q) => {
                  if (
                    !canAuth ||
                    !targetClient.agentAuth ||
                    q.source === "gateway_live" ||
                    quotaProfile(q, profiles) !== undefined
                  )
                    return false;
                  const exec = executors.find((e) => rawExecId(e.id) === q.executor);
                  if (!exec?.auth?.canSwitchAccount || exec.auth.accounts.length <= 1) return false;
                  const match = exec.auth.accounts.find(
                    (a) =>
                      (q.email && a.email === q.email) ||
                      (q.accountLabel && a.displayName === q.accountLabel) ||
                      a.id === q.id,
                  );
                  return Boolean(match && !match.isActive);
                },
                onSwitch: async (q) => {
                  const exec = executors.find((e) => rawExecId(e.id) === q.executor);
                  const match = exec?.auth?.accounts.find(
                    (a) =>
                      (q.email && a.email === q.email) ||
                      (q.accountLabel && a.displayName === q.accountLabel) ||
                      a.id === q.id,
                  );
                  if (!exec || !match || !targetClient.agentAuth) return;
                  setAuthActionBusy(q.id);
                  try {
                    await targetClient.agentAuth.switchAccount(rawExecId(exec.id), {
                      accountId: match.id,
                      ...(match.provider ? { provider: match.provider } : {}),
                    });
                    api.overlays.toast(t("accounts.quotaSwitched", { name: exec.name }), { kind: "ok" });
                    void quotas.refresh();
                  } catch (err) {
                    api.overlays.toast(t("accounts.switchFailed", { error: formatUserError(err, t) }), { kind: "err" });
                  } finally {
                    setAuthActionBusy(null);
                  }
                },
                canStartChat: (q) =>
                  q.source !== "gateway_live" &&
                  quotaProfile(q, profiles) !== null &&
                  canOpenChat &&
                  executors.some((e) => rawExecId(e.id) === q.executor && e.readiness.status !== "not-installed"),
                onStartChat: (q) => {
                  const executor = executors.find((e) => rawExecId(e.id) === q.executor);
                  const profile = quotaProfile(q, profiles);
                  if (executor && profile !== null) startChat(executor, profile);
                },
              }}
            />
          ) : connected && !quotas.error ? (
            <div className="usage-empty-box" role="status" aria-busy={quotas.loading}>
              {quotas.loading ? (
                <SurfacePending variant="inline" labelKey="accounts.loading" />
              ) : !getQuotas ? (
                t("accounts.unavailable")
              ) : !canReadQuotas || quotas.data === null ? (
                t("accounts.readDenied")
              ) : (
                t("accounts.empty")
              )}
            </div>
          ) : null}
        </SetSection>
      ) : null}
    </div>
  );
}

let nextCustomHeaderRowId = 0;
function makeCustomHeaderRowId(): string {
  nextCustomHeaderRowId += 1;
  return `hdr-${nextCustomHeaderRowId}`;
}

function AddCredentialWizardBody({
  isRemote,
  initial,
  onCreate,
  close,
}: {
  isRemote: boolean;
  initial?: AddCredentialInitial | undefined;
  onCreate: (
    input: {
      label: string;
      kind: HostCredentialKind;
      provider: string;
      secrets: Record<string, string>;
      baseUrl?: string | null;
      region?: string | null;
      headers?: Record<string, string>;
    },
    opts?: { skipVerify?: boolean },
  ) => Promise<void>;
  close: () => void;
}) {
  const api = useShell();
  const t = useT();
  const providers = useMemo(() => getProviderPresets(t, isRemote), [t, isRemote]);
  const fallbackPreset: ProviderPreset = providers[0] ?? {
    id: "openai-compatible",
    category: "gateway",
    label: t("accounts.preset.openaiCompatible"),
    kind: "api_key",
    placeholder: "sk-...",
    desc: "",
  };
  const initialPreset = useMemo(() => {
    if (!initial?.provider) return fallbackPreset;
    const exact = providers.find((p) => p.id === initial.provider);
    if (exact) return exact;
    const cat = getProviderCatalogEntry(initial.provider);
    return (
      (cat && providers.find((p) => p.id === cat.id)) ??
      providers.find((p) => p.id === "openai-compatible") ??
      fallbackPreset
    );
  }, [fallbackPreset, initial?.provider, providers]);

  const [category, setCategory] = useState<ProviderCategory>(initialPreset.category);
  const [provider, setProvider] = useState(initialPreset.id);
  const [gatewayProtocol, setGatewayProtocol] = useState<"openai" | "anthropic" | "gemini">(
    initialPreset.id === "anthropic-compatible"
      ? "anthropic"
      : initialPreset.id === "gemini-compatible"
        ? "gemini"
        : "openai",
  );
  const [explicitProvider, setExplicitProvider] = useState<string | null>(initial?.provider ?? null);
  const selected = providers.find((p) => p.id === provider) ?? fallbackPreset;
  const [label, setLabel] = useState(initial?.label ?? selected.label);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [baseUrl, setBaseUrl] = useState(initial?.baseUrl ?? selected.defaultUrl ?? "");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [region, setRegion] = useState("");
  const [customHeaders, setCustomHeaders] = useState<Array<{ id: string; key: string; value: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [allowSkipVerify, setAllowSkipVerify] = useState(false);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (initial?.baseUrl || initial?.hint) {
      requestAnimationFrame(() => secretInputRef.current?.focus());
    }
  }, [initial?.baseUrl, initial?.hint]);

  const selectProvider = (id: string) => {
    setProvider(id);
    setExplicitProvider(null);
    setAllowSkipVerify(false);
    setError(null);
    const next = providers.find((p) => p.id === id);
    if (next) {
      setCategory(next.category);
      setLabel(next.label);
      setBaseUrl(next.defaultUrl ?? "");
      if (next.id === "anthropic-compatible") setGatewayProtocol("anthropic");
      else if (next.id === "gemini-compatible") setGatewayProtocol("gemini");
      else if (next.id === "openai-compatible") setGatewayProtocol("openai");
    }
  };

  const detectedKey = useMemo(() => detectProviderFromApiKey(secret), [secret]);
  const detectedPreset = useMemo(() => {
    if (!detectedKey) return null;
    if (detectedKey.provider === provider) return null;
    if (selected.kind === "custom_gateway") return null;
    return providers.find((p) => p.id === detectedKey.provider) ?? null;
  }, [detectedKey, provider, providers, selected.kind]);

  const isCustomGatewayCard =
    provider === "openai-compatible" || provider === "anthropic-compatible" || provider === "gemini-compatible";
  const effectiveProviderId = useMemo(() => {
    if (explicitProvider) return explicitProvider;
    if (isCustomGatewayCard) {
      if (gatewayProtocol === "anthropic") return "anthropic-compatible";
      if (gatewayProtocol === "gemini") return "gemini-compatible";
      return "openai-compatible";
    }
    return selected.id;
  }, [explicitProvider, gatewayProtocol, isCustomGatewayCard, selected.id]);

  const allowsKeyless =
    Boolean(selected.keylessAllowed) ||
    (Boolean(baseUrl.trim()) &&
      (selected.kind === "custom_gateway" || isLoopbackUrl(baseUrl.trim()) || initial?.kind === "custom_gateway"));
  const canSubmit = Boolean(label.trim() && (secret.trim() || allowsKeyless));

  const submit = async (skipVerify = false) => {
    if (busy || !canSubmit) return;
    setBusy(true);
    setError(null);
    const headerRecord: Record<string, string> = {};
    for (const row of customHeaders) {
      const k = row.key.trim();
      const v = row.value.trim();
      if (k && v) headerRecord[k] = v;
    }
    try {
      await onCreate(
        {
          label: label.trim(),
          kind: explicitProvider && initial?.kind ? initial.kind : selected.kind,
          provider: effectiveProviderId,
          secrets: { apiKey: secret.trim() || "local" },
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : { baseUrl: null }),
          ...(region.trim() ? { region: region.trim() } : {}),
          ...(Object.keys(headerRecord).length > 0 ? { headers: headerRecord } : {}),
        },
        { skipVerify },
      );
    } catch (err) {
      setError(formatUserError(err, t));
      if (!skipVerify) setAllowSkipVerify(true);
    } finally {
      setBusy(false);
    }
  };

  const visiblePresets = useMemo(() => providers.filter((p) => p.category === category), [category, providers]);
  const categories: Array<{ id: ProviderCategory; label: string }> = [
    { id: "popular", label: t("accounts.cat.popular") },
    { id: "china", label: t("accounts.cat.china") },
    { id: "global", label: t("accounts.cat.global") },
    { id: "gateway", label: t("accounts.cat.gateway") },
  ];

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="cred">
        <WizardHead
          title={t("accounts.vaultWizardTitle")}
          sub={
            initial?.hint
              ? initial.hint
              : isRemote
                ? `${t("ob.accounts.remoteHint")} · ${t("accounts.vaultSecretNote")}`
                : t("accounts.vaultSecretNote")
          }
        />
        <div className="acct-cat-tabs" role="tablist" aria-label={t("accounts.vaultProvider")}>
          {categories.map((cat) => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={category === cat.id}
              className={`acct-cat-pill${category === cat.id ? " is-active" : ""}`}
              onClick={() => setCategory(cat.id)}
            >
              {cat.label}
            </button>
          ))}
        </div>
        <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.vaultProvider")}>
          {visiblePresets.map((p) => (
            <WizardOptionCard
              key={p.id}
              compact
              leading={
                <span className="acct-preset-logo">
                  <ProviderLogo provider={p.id} kind={p.kind} />
                </span>
              }
              title={p.label}
              description={p.desc}
              selected={provider === p.id}
              onSelect={() => selectProvider(p.id)}
            />
          ))}
        </WizardOptionGroup>
        {isCustomGatewayCard ? (
          <div className="field">
            <span className="field-l">{t("accounts.gatewayProtocol")}</span>
            <div className="acct-proto-pills">
              {(["openai", "anthropic", "gemini"] as const).map((proto) => (
                <button
                  key={proto}
                  type="button"
                  aria-pressed={gatewayProtocol === proto}
                  className={`acct-cat-pill${gatewayProtocol === proto ? " is-active" : ""}`}
                  onClick={() => setGatewayProtocol(proto)}
                >
                  {t(`accounts.gatewayProtocol.${proto}`)}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        <div className="field">
          <label htmlFor="vault-label">{t("accounts.vaultLabel")}</label>
          <input id="vault-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <div className="acct-field-head">
            <label htmlFor="vault-secret">{t("accounts.vaultSecret")}</label>
            {selected.apiKeyUrl || selected.billingUrl || selected.docsUrl ? (
              <div className="acct-official-links">
                {selected.apiKeyUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.apiKeyUrl) openExternalUrl(selected.apiKeyUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.getApiKeyLink", { name: selected.label.split(" ")[0] ?? selected.label })}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
                {selected.billingUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.billingUrl) openExternalUrl(selected.billingUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.openBillingLink")}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
                {selected.docsUrl && !selected.apiKeyUrl ? (
                  <button
                    type="button"
                    className="acct-ext-link"
                    onClick={() => {
                      if (selected.docsUrl) openExternalUrl(selected.docsUrl, api.platform);
                    }}
                  >
                    <span>{t("accounts.openDocsLink")}</span>
                    <Icon name="externalLink" cls="xs" />
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="auth-secret-wrap">
            <input
              ref={secretInputRef}
              id="vault-secret"
              type={showSecret ? "text" : "password"}
              autoComplete="off"
              className="input mono"
              placeholder={allowsKeyless ? t("accounts.vaultSecretOptionalLocal") : selected.placeholder}
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
                if (allowSkipVerify) setAllowSkipVerify(false);
              }}
            />
            <button
              type="button"
              className="ibtn sm auth-secret-eye"
              aria-pressed={showSecret}
              aria-label={t(showSecret ? "auth.hideSecret" : "auth.showSecret")}
              onClick={() => setShowSecret((v) => !v)}
            >
              <Icon name={showSecret ? "unlock" : "read"} cls="sm" />
            </button>
          </div>
          {detectedPreset ? (
            <div className="acct-detect-bar" role="status">
              <span className="acct-preset-logo is-xs">
                <ProviderLogo provider={detectedPreset.id} kind={detectedPreset.kind} />
              </span>
              <span>{t("accounts.keyDetectedHint", { provider: detectedPreset.label })}</span>
              <button type="button" className="btn xs" onClick={() => selectProvider(detectedPreset.id)}>
                {t("accounts.keyDetectedSwitch", { provider: detectedPreset.label })}
              </button>
            </div>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor="vault-baseurl">{t("accounts.vaultBaseUrl")}</label>
          <input
            id="vault-baseurl"
            className="input mono"
            placeholder={selected.defaultUrl ?? t("ob.accounts.hostAddressPlaceholder")}
            value={baseUrl}
            onChange={(e) => {
              setBaseUrl(e.target.value);
              if (allowSkipVerify) setAllowSkipVerify(false);
            }}
          />
        </div>
        <div className="acct-adv-wrap">
          <button
            type="button"
            className="btn xs ghost"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <Icon name={showAdvanced ? "down" : "chev"} cls="xs" />
            {t("accounts.advancedToggle")}
          </button>
          {showAdvanced ? (
            <div className="acct-adv-body">
              <div className="field">
                <label htmlFor="vault-region">{t("accounts.regionLabel")}</label>
                <input
                  id="vault-region"
                  className="input mono"
                  placeholder={t("accounts.regionPlaceholder")}
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="acct-field-head">
                  <span className="field-l">{t("accounts.customHeaders")}</span>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() =>
                      setCustomHeaders((prev) => [...prev, { id: makeCustomHeaderRowId(), key: "", value: "" }])
                    }
                  >
                    <Icon name="plus" cls="xs" />
                    {t("accounts.addHeader")}
                  </button>
                </div>
                {customHeaders.map((row) => (
                  <div className="acct-header-row" key={row.id}>
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerNamePlaceholder")}
                      value={row.key}
                      onChange={(e) =>
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                        )
                      }
                    />
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerValuePlaceholder")}
                      value={row.value}
                      onChange={(e) =>
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                        )
                      }
                    />
                    <button
                      type="button"
                      className="ibtn xs"
                      aria-label={t("accounts.removeHeader")}
                      onClick={() => setCustomHeaders((prev) => prev.filter((r) => r.id !== row.id))}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
        {allowSkipVerify ? (
          <div className="auth-alt-action">
            <button type="button" className="btn sm" disabled={busy || !canSubmit} onClick={() => void submit(true)}>
              {t("auth.saveAnyway")}
            </button>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={busy || !canSubmit}
        onPrimary={() => void submit(false)}
      />
    </div>
  );
}

function EditCredentialDialogBody({
  cred,
  hint,
  onSave,
  close,
}: {
  cred: HostCredential;
  hint?: string | undefined;
  onSave: (patch: HostCredentialUpdate) => Promise<void>;
  close: () => void;
}) {
  const t = useT();
  const [label, setLabel] = useState(cred.label);
  const [baseUrl, setBaseUrl] = useState(cred.baseUrl ?? "");
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [region, setRegion] = useState(cred.region ?? "");
  const [customHeaders, setCustomHeaders] = useState<Array<{ id: string; key: string; value: string }>>([]);
  const [headersTouched, setHeadersTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const secretInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (hint) {
      requestAnimationFrame(() => secretInputRef.current?.focus());
    }
  }, [hint]);

  const submit = async () => {
    if (busy || !label.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const headersObj: Record<string, string> = {};
      for (const row of customHeaders) {
        const k = row.key.trim();
        if (k) headersObj[k] = row.value.trim();
      }
      await onSave({
        label: label.trim(),
        baseUrl: baseUrl.trim() || null,
        region: region.trim() || null,
        ...(headersTouched ? { headers: headersObj } : {}),
        ...(secret.trim() ? { secrets: { apiKey: secret.trim() } } : {}),
      });
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="edit-cred">
        <WizardHead title={cred.label} sub={hint ?? t("accounts.vaultRotateHint")} />
        <div className="field">
          <label htmlFor="vault-edit-label">{t("accounts.vaultLabel")}</label>
          <input id="vault-edit-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="vault-edit-baseurl">{t("accounts.vaultBaseUrl")}</label>
          <input
            id="vault-edit-baseurl"
            className="input mono"
            placeholder="https://..."
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="vault-edit-secret">{t("accounts.vaultSecret")}</label>
          <div className="auth-secret-wrap">
            <input
              ref={secretInputRef}
              id="vault-edit-secret"
              type={showSecret ? "text" : "password"}
              autoComplete="off"
              className="input mono"
              placeholder={cred.hint}
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
            <button
              type="button"
              className="ibtn sm auth-secret-eye"
              aria-pressed={showSecret}
              aria-label={t(showSecret ? "auth.hideSecret" : "auth.showSecret")}
              onClick={() => setShowSecret((v) => !v)}
            >
              <Icon name={showSecret ? "unlock" : "read"} cls="sm" />
            </button>
          </div>
        </div>
        <div className="acct-adv-wrap">
          <Disclosure
            variant="pill"
            summary={t("accounts.advancedToggle")}
            open={Boolean(cred.region || cred.headerNames.length > 0) || undefined}
          >
            <div className="acct-adv-body">
              <div className="field">
                <label htmlFor="vault-edit-region">{t("accounts.regionLabel")}</label>
                <input
                  id="vault-edit-region"
                  className="input mono"
                  placeholder={t("accounts.regionPlaceholder")}
                  value={region}
                  onChange={(e) => setRegion(e.target.value)}
                />
              </div>
              <div className="field">
                <div className="acct-field-head">
                  <span className="field-l">
                    {t("accounts.customHeaders")}
                    {cred.headerNames.length > 0 && !headersTouched ? ` (${cred.headerNames.join(", ")})` : ""}
                  </span>
                  <button
                    type="button"
                    className="btn xs"
                    onClick={() => {
                      setHeadersTouched(true);
                      setCustomHeaders((prev) => [...prev, { id: makeCustomHeaderRowId(), key: "", value: "" }]);
                    }}
                  >
                    <Icon name="plus" cls="xs" />
                    {t("accounts.addHeader")}
                  </button>
                </div>
                {customHeaders.map((row) => (
                  <div className="acct-header-row" key={row.id}>
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerNamePlaceholder")}
                      value={row.key}
                      onChange={(e) => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                        );
                      }}
                    />
                    <input
                      className="input mono"
                      placeholder={t("accounts.headerValuePlaceholder")}
                      value={row.value}
                      onChange={(e) => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) =>
                          prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                        );
                      }}
                    />
                    <button
                      type="button"
                      className="ibtn xs"
                      aria-label={t("accounts.removeHeader")}
                      onClick={() => {
                        setHeadersTouched(true);
                        setCustomHeaders((prev) => prev.filter((r) => r.id !== row.id));
                      }}
                    >
                      <Icon name="x" cls="xs" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          </Disclosure>
        </div>
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        primaryType="button"
        primaryLabel={t("common.save")}
        primaryDisabled={busy || !label.trim()}
        onPrimary={() => void submit()}
      />
    </div>
  );
}

function AddProfileWizardBody({
  executors,
  existing,
  initialExecutor,
  targetClient,
  pickFolder,
  onCreate,
  close,
}: {
  executors: ExecutorInfo[];
  existing: readonly AgentProfile[];
  initialExecutor?: string | undefined;
  targetClient: HostClient;
  pickFolder?: (() => Promise<string | null>) | undefined;
  onCreate: (
    input:
      | { mode: "managed"; executor: string; name: string; cloneBaseConfig: boolean }
      | { mode: "external"; executor: string; name: string; directory: string },
  ) => Promise<void>;
  close: () => void;
}) {
  const t = useT();
  const [executor, setExecutor] = useState(
    initialExecutor ??
      rawExecId(
        executors.find(
          (e) => e.auth?.supportsIsolatedProfiles !== false && e.manifest?.supportsIsolatedProfiles !== false,
        )?.id ?? "",
      ),
  );
  const [search, setSearch] = useState("");
  const matches = executors.filter((e) =>
    [e.name, rawExecId(e.id)].some((v) => v.toLowerCase().includes(search.trim().toLowerCase())),
  );
  const selected = executors.find((e) => rawExecId(e.id) === executor);
  const available =
    !!selected &&
    selected.auth?.supportsIsolatedProfiles !== false &&
    selected.manifest?.supportsIsolatedProfiles !== false &&
    selected.readiness.status !== "not-installed";
  const [customName, setCustomName] = useState<string | null>(null);
  const names = new Set(existing.filter((p) => p.executor === executor).map((p) => p.name));
  const base = t("accounts.profileDefaultName");
  let suggestion = base;
  for (let i = 2; names.has(suggestion); i++) suggestion = `${base} ${i}`;
  const name = customName ?? suggestion;
  const duplicate = names.has(name.trim());
  const [mode, setMode] = useState<"managed" | "external">("managed");

  const [cloneBaseConfig, setCloneBaseConfig] = useState(true);
  const [directory, setDirectory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!available || duplicate || busy || !name.trim() || (mode === "external" && !directory.trim())) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "managed") {
        await onCreate({ mode: "managed", executor, name: name.trim(), cloneBaseConfig });
      } else {
        await onCreate({ mode: "external", executor, name: name.trim(), directory: directory.trim() });
      }
    } catch (err) {
      setError(formatUserError(err, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="wiz-shell">
      <WizardStep stepKey="profile">
        <WizardHead title={selected?.name ?? t("set.agents")} sub={t("accounts.profilesSubtitle")} />
        {executors.length > 6 ? (
          <input
            type="search"
            className="input"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label={t("set.agents.search")}
            placeholder={t("set.agents.search")}
          />
        ) : null}
        <fieldset className="acct-profile-options" aria-label={t("set.agents")}>
          {matches.map((e) => {
            const id = rawExecId(e.id);
            const supported =
              e.auth?.supportsIsolatedProfiles !== false && e.manifest?.supportsIsolatedProfiles !== false;
            return (
              <button
                type="button"
                className="btn"
                key={id}
                disabled={busy || !supported || e.readiness.status === "not-installed"}
                aria-pressed={id === executor}
                onClick={() => {
                  setExecutor(id);
                  setSearch("");
                  setError(null);
                }}
              >
                <ExecLogo executor={id} />
                <span className="ell">{e.name}</span>
                {id === executor ? <Icon name="check" cls="xs" /> : null}
              </button>
            );
          })}
          {!matches.length ? <span className="set-sub">{t("set.agents.noMatch", { q: search })}</span> : null}
        </fieldset>
        <div className="field">
          <label htmlFor="prof-name">{t("common.name")}</label>
          <input
            id="prof-name"
            className="input"
            maxLength={80}
            value={name}
            aria-invalid={duplicate}
            onChange={(e) => setCustomName(e.target.value)}
          />
          {duplicate ? (
            <span className="set-sub" role="alert">
              {t("accounts.profileDuplicate")}
            </span>
          ) : null}
        </div>
        <WizardOptionGroup mode="radio" layout="grid" label={t("accounts.profilesAdd")}>
          <WizardOptionCard
            compact
            icon="shield"
            title={t("accounts.profileManaged")}
            description={t("accounts.profileManagedDesc")}
            selected={mode === "managed"}
            onSelect={() => setMode("managed")}
          />
          <WizardOptionCard
            compact
            icon="folder"
            title={t("accounts.profileExternal")}
            description={t("accounts.profileExternalDesc")}
            selected={mode === "external"}
            onSelect={() => setMode("external")}
          />
        </WizardOptionGroup>
        {mode === "managed" ? (
          <WizardToggleList>
            <WizardToggleRow
              icon="copy"
              title={t("accounts.profileCloneOption")}
              description={t("accounts.profileCloneDesc")}
              checked={cloneBaseConfig}
              onChange={setCloneBaseConfig}
            />
          </WizardToggleList>
        ) : (
          <div className="field">
            <label htmlFor="prof-dir">{t("accounts.profileExternal")}</label>
            {pickFolder ? (
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  id="prof-dir"
                  className="input mono"
                  style={{ flex: 1 }}
                  value={directory}
                  onChange={(e) => setDirectory(e.target.value)}
                />
                <button
                  type="button"
                  className="btn sm"
                  onClick={async () => {
                    const picked = await pickFolder();
                    if (picked) setDirectory(picked);
                  }}
                >
                  <Icon name="folder" cls="xs" />
                </button>
              </div>
            ) : (
              <RemoteDirBrowser client={targetClient} value={directory} onChange={setDirectory} />
            )}
          </div>
        )}
        {error ? (
          <div className="notice err" role="alert">
            <Icon name="info" cls="sm" />
            <span>{error}</span>
          </div>
        ) : null}
        {!available ? (
          <div className="notice att" role="status">
            {t("accounts.profileUnsupportedHint")}
          </div>
        ) : null}
      </WizardStep>
      <WizardFooter
        onCancel={close}
        cancelDisabled={busy}
        primaryType="button"
        primaryBusy={busy}
        primaryLabel={t("accounts.profileCreateAndLogin")}
        primaryDisabled={
          !available ||
          busy ||
          duplicate ||
          !name.trim() ||
          (mode === "external" && !directory.trim()) ||
          !selected ||
          !matches.includes(selected)
        }
        onPrimary={() => void submit()}
      />
    </div>
  );
}
