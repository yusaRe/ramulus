// Companion Settings: streamlined two-scope configuration (This Companion & Host Defaults) reusing
// shared `<PermissionModeCards>`, `<CompanionExecutorSettings>`, and `<Disclosure>` with zero duplicate controls.
import "./companion-dest-styles.ts";
import { COMPANION_TONE_PRESETS, getCompanionColorway } from "@ramulus/companion";
import {
  type CompanionBackdropPreset,
  type CompanionRef,
  companionExecutorSettings,
  DEFAULT_COMPANION_PERMISSION_MODE,
  defaultCompanionExecutor,
  type HostCompanionDefaults,
  type PermissionMode,
} from "@ramulus/core";
import { type ChangeEvent, type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useConnectionOverview } from "../host/use-connection-state.ts";
import { useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { confirmHostFullAccess, permissionHostKey } from "../model/host-permission-settings.ts";
import { formatWorkspacePath } from "../model/tree.ts";
import type { DesktopKeepAwakeMode } from "../platform.ts";
import { copyClientText } from "../platform-io.ts";
import { useFormTier, useShell } from "../shell/context.ts";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/lazy-chunk.tsx";
import { RemoteDirBrowser } from "../ui/RemoteDirBrowser.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { SessionIdBadge } from "../workbench/EntityIdChip.tsx";
import { effectivePermission } from "../workbench/model/composer.ts";
import { PermissionModeCards } from "../workbench/PermPicker.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionOfflineBanner } from "./CompanionCreateWizard.tsx";
import { CompanionExecutorSettings } from "./CompanionExecutorSettings.tsx";
import { PinStarIcon } from "./CompanionList.tsx";
import { COMPANION_BACKDROP_PRESETS, useCompanionBackdrop } from "./companion-backdrop.ts";
import { resolveCompanionDisplayStatus } from "./display-status.ts";
import { openCompanionViewTab } from "./keys.ts";
import {
  rawCompanionId,
  resolveCompanionFromList,
  useCompanionActions,
  useCompanionSummary,
  useCompanionsDirectory,
  useSelectedCompanionConfig,
} from "./use-companion.ts";

const KEEP_AWAKE_MODES: readonly DesktopKeepAwakeMode[] = ["off", "prevent_sleep", "prevent_lock"];
const COMPANION_KEEP_AWAKE_CACHE = new WeakMap<object, DesktopKeepAwakeMode>();
type CompanionSettingsTab = "identity" | "execution" | "lifecycle";

interface RuleDraftItem {
  id: number;
  text: string;
}

export interface CompanionSettingsViewProps {
  companionRef?: CompanionRef | null;
}

export function CompanionSettingsView({ companionRef }: CompanionSettingsViewProps) {
  const api = useShell();
  const phone = useFormTier() === "mobile";
  const t = useT();
  const conn = useConnectionOverview();
  const locale = useLocale();

  const { allCompanions, primaryCompanion } = useCompanionsDirectory();
  const summaryState = useCompanionSummary(companionRef);
  const companion =
    summaryState.companion ??
    resolveCompanionFromList(allCompanions, companionRef, primaryCompanion?.companionId) ??
    null;
  const companionId = companion?.companionId ?? (companionRef ? rawCompanionId(companionRef.companionId) : null);

  const { config, loading, error: configError, refresh } = useSelectedCompanionConfig(companionId);
  const {
    openStudio,
    openFile,
    openPanel,
    configure,
    togglePin,
    setPrimary,
    resetSession,
    pauseCompanion,
    resumeCompanion,
    archiveCompanion,
    deleteCompanion,
    bindDirectory,
    unbindDirectory,
    updateHostDefaults,
  } = useCompanionActions();

  const [scope, setScope] = useState<"companion" | "host">("companion");
  const [activeSettingsTab, setActiveSettingsTab] = useState<CompanionSettingsTab>("identity");
  const [showRelocate, setShowRelocate] = useState(false);
  const [relocateDraft, setRelocateDraft] = useState(() => config?.workspacePath ?? "");
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const wallpaperInputRef = useRef<HTMLInputElement>(null);
  const backdrop = useCompanionBackdrop(companionId ?? "", config?.appearance.backdropPreset ?? "none");

  const nextRuleId = useRef(1);
  const [nameDraft, setNameDraft] = useState(() => config?.persona.name ?? "");
  const [toneDraft, setToneDraft] = useState(() => config?.persona.tone ?? "");
  const [greetingDraft, setGreetingDraft] = useState(() => config?.persona.greeting ?? "");
  const [rulesDraft, setRulesDraft] = useState<RuleDraftItem[]>(() =>
    (config?.persona.rules ?? []).map((text) => ({
      id: nextRuleId.current++,
      text,
    })),
  );
  const [newRuleText, setNewRuleText] = useState("");
  const syncedConfigRef = useRef(config);

  useEffect(() => {
    if (!config || syncedConfigRef.current === config) return;
    syncedConfigRef.current = config;
    setNameDraft(config.persona.name ?? "");
    setToneDraft(config.persona.tone ?? "");
    setGreetingDraft(config.persona.greeting ?? "");
    setRulesDraft(
      config.persona.rules.map((text) => ({
        id: nextRuleId.current++,
        text,
      })),
    );
    setNewRuleText("");
    setRelocateDraft(config.workspacePath ?? "");
  }, [config]);

  const directory = api.host.directory;
  const source = useHostTree((s) => s.hostSources?.find((item) => item.host?.id === companion?.hostId));
  const hostDefaults = useHostTree((s) =>
    source && directory?.hostState ? (directory.hostState(source.key)?.companionDefaults ?? null) : s.companionDefaults,
  );
  const executors = useHostTree((s) => (source && directory ? directory.executors(source.key) : s.executors));
  const workspaces = useHostTree((s) => s.workspaces);

  const hostWorkspaces = useMemo(
    () =>
      companion
        ? workspaces.filter((ws) => (!ws.hostId || ws.hostId === companion.hostId) && !ws.archived && !ws.unavailable)
        : workspaces.filter((ws) => !ws.archived && !ws.unavailable),
    [companion, workspaces],
  );

  const workspace =
    workspaces.find((ws) => ws.hostId === companion?.hostId && ws.path === config?.workspacePath && !ws.archived) ??
    hostWorkspaces[0];

  if (!companion) return null;

  const hostOnline = source ? source.enabled && source.connection === "live" : conn.online;
  const permissionSelection = companionExecutorSettings(hostDefaults, scope === "companion" ? config : null, "main");
  const permissionExecutor =
    (permissionSelection.executor ? findExecutorByRawKey(executors, permissionSelection.executor) : undefined) ??
    defaultCompanionExecutor(executors);
  const storedPermissionMode: PermissionMode =
    (scope === "companion" ? config?.permissionMode : null) ??
    hostDefaults?.permissionMode ??
    DEFAULT_COMPANION_PERMISSION_MODE;
  const effectivePermissionMode = permissionExecutor
    ? effectivePermission(permissionExecutor, storedPermissionMode)
    : storedPermissionMode;
  const supportedPermissionModes = permissionExecutor?.capabilities.permissionModes;
  const permissionWasClamped = effectivePermissionMode !== storedPermissionMode;
  const colorway = getCompanionColorway(companion.appearance.speciesId, companion.appearance.colorwayId);
  const tintColor = companion.appearance.customCoatColor ?? colorway.palette.coat;
  const displayStatus = resolveCompanionDisplayStatus(companion, {
    phase: summaryState.phase,
    connection: source && !source.enabled ? "offline" : (source?.connection ?? conn.dotState),
  });

  const saveOutcome = async (promise: Promise<{ error?: string | null }>, toastMessage?: string) => {
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await promise;
      if (res.error) {
        setErrorMsg(res.error);
      } else {
        api.overlays.toast(toastMessage ?? t("companion.rules.saved"), { kind: "ok" });
        await refresh();
      }
    } catch (error) {
      setErrorMsg(formatUserError(error, t));
    } finally {
      setSaving(false);
    }
  };

  const confirmFullAccess = (scopeKey: string) =>
    confirmHostFullAccess(api, t, permissionHostKey(api.host, { hostId: companion?.hostId ?? null }), scopeKey);

  const permOverride = config?.permissionMode ?? null;
  const activeBackdropPreset: CompanionBackdropPreset = config?.appearance.backdropPreset ?? "none";
  const activeBackdropEntry = COMPANION_BACKDROP_PRESETS.find((p) => p.id === activeBackdropPreset);

  const handleSelectCompanionPerm = async (mode: PermissionMode) => {
    if (saving || !hostOnline) return;
    if (supportedPermissionModes && !supportedPermissionModes.includes(mode)) return;
    if (mode === "full" && effectivePermissionMode !== "full") {
      const ok = await confirmFullAccess(`companion:${rawCompanionId(companion.companionId)}`);
      if (!ok) return;
    }
    await saveOutcome(configure(companion.companionId, { permissionMode: mode }));
  };

  const handleWallpaperPick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || !companion) return;
    try {
      await backdrop.setCustomImage(file);
      await saveOutcome(
        configure(companion.companionId, { appearance: { backdropPreset: "custom" } }),
        t("companion.backdrop.saved"),
      );
    } catch (err) {
      setErrorMsg(formatUserError(err, t));
    }
  };

  const normalizedRules = rulesDraft.map((item) => item.text.trim()).filter(Boolean);
  const personaDirty = Boolean(
    config &&
      (nameDraft.trim() !== (config.persona.name ?? "").trim() ||
        toneDraft.trim() !== (config.persona.tone ?? "").trim() ||
        greetingDraft.trim() !== (config.persona.greeting ?? "").trim() ||
        normalizedRules.length !== config.persona.rules.length ||
        normalizedRules.some((r, idx) => r !== config.persona.rules[idx])),
  );

  const addRule = () => {
    const clean = newRuleText.trim();
    if (!clean) return;
    setRulesDraft((prev) => [...prev, { id: nextRuleId.current++, text: clean }]);
    setNewRuleText("");
  };

  const discardPersonaChanges = () => {
    if (!config) return;
    setNameDraft(config.persona.name ?? "");
    setToneDraft(config.persona.tone ?? "");
    setGreetingDraft(config.persona.greeting ?? "");
    setRulesDraft(config.persona.rules.map((text) => ({ id: nextRuleId.current++, text })));
    setNewRuleText("");
  };

  const executorSettings = (
    <CompanionExecutorSettings
      hostId={companion.hostId}
      key={`${companion.companionId}:${scope}`}
      defaults={hostDefaults}
      config={scope === "companion" ? config : null}
      executors={executors}
      workspaceId={workspace?.id ?? ""}
      disabled={saving || !hostOnline || (scope === "companion" && !config)}
      onSave={(role, spec) => {
        if (scope === "companion") {
          return saveOutcome(
            configure(
              rawCompanionId(companion.companionId),
              role === "main" ? { mainExec: spec } : { workerExec: spec },
              {
                hostId: companion.hostId,
              },
            ),
          );
        }
        const { executor, model, effort } = spec;
        const fast = spec.fast ?? null;
        return saveOutcome(
          updateHostDefaults(
            role === "main"
              ? { mainExecutor: executor, mainModel: model, mainEffort: effort, mainFast: fast }
              : { workerExecutor: executor, workerModel: model, workerEffort: effort, workerFast: fast },
            companion.hostId,
          ),
        );
      }}
    />
  );

  return (
    <div className="companion-doc-scroll">
      <div className="companion-doc companion-cfg-page">
        {!conn.online ? (
          <CompanionOfflineBanner message={conn.tipText || conn.statusText || t("companion.hostOfflineBanner")} />
        ) : null}

        <header className="companion-page-head">
          <div>
            <h1 className={phone ? "sr-only" : undefined}>{t("companion.settings")}</h1>
            <p className="lead">{t("companion.cfg.lead")}</p>
          </div>
          <div className="companion-page-head-acts">
            <fieldset className="seg" aria-label={t("companion.settings")}>
              <button type="button" aria-pressed={scope === "companion"} onClick={() => setScope("companion")}>
                {t("companion.cfg.scopeCompanionShort")} · {companion.name}
              </button>
              <button type="button" aria-pressed={scope === "host"} onClick={() => setScope("host")}>
                {t("companion.cfg.scopeHostShort")}
              </button>
            </fieldset>
          </div>
        </header>

        {errorMsg ? (
          <div className="notice err" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              {t("common.close")}
            </button>
          </div>
        ) : null}

        {scope === "companion" ? (
          <nav className="companion-card companion-cfg-group-nav" aria-label={t("companion.settings")}>
            <span className="companion-cfg-group-nav-title">
              <Icon name="sliders" cls="xs" />
              <b>{t("companion.settings")}</b>
            </span>
            <div className="companion-cfg-group-nav-items">
              <button
                type="button"
                className={activeSettingsTab === "identity" ? "is-active" : undefined}
                aria-current={activeSettingsTab === "identity" ? "page" : undefined}
                onClick={() => setActiveSettingsTab("identity")}
              >
                <Icon name="sparkles" cls="xs" />
                <span>{t("companion.rules.identity")}</span>
              </button>
              <button
                type="button"
                className={activeSettingsTab === "execution" ? "is-active" : undefined}
                aria-current={activeSettingsTab === "execution" ? "page" : undefined}
                onClick={() => setActiveSettingsTab("execution")}
              >
                <Icon name="agent" cls="xs" />
                <span>{t("companion.cfg.executors")}</span>
              </button>
              <button
                type="button"
                className="is-external"
                onClick={() => openCompanionViewTab(api, "capabilities", { companionId: companion.companionId })}
              >
                <Icon name="link" cls="xs" />
                <span>{t("companion.view.capabilities")}</span>
              </button>
              <button
                type="button"
                className={activeSettingsTab === "lifecycle" ? "is-active" : undefined}
                aria-current={activeSettingsTab === "lifecycle" ? "page" : undefined}
                onClick={() => setActiveSettingsTab("lifecycle")}
              >
                <Icon name="sliders" cls="xs" />
                <span>{t("companion.cfg.lifecycle")}</span>
              </button>
            </div>
          </nav>
        ) : null}

        {scope === "companion" && !config ? (
          configError ? (
            <div className="notice err" role="alert">
              <span>{configError}</span>
              <button type="button" className="btn xs ghost" onClick={() => void refresh()}>
                {t("common.retry")}
              </button>
            </div>
          ) : (
            <SurfacePending variant="list" />
          )
        ) : scope === "companion" ? (
          <>
            {/* 1. Companion Hero Card */}
            <section
              className="companion-card companion-cfg-hero"
              style={{ "--companion-tint": tintColor } as CSSProperties}
            >
              <div className="companion-cfg-look-left">
                <span className="companion-cfg-hero-av">
                  <CompanionAvatar appearance={companion.appearance} state={displayStatus.pose} size={60} />
                </span>
                <div className="companion-cfg-hero-copy">
                  <div className="companion-cfg-look-title">
                    <b>{companion.name}</b>
                    {companion.isPrimary ? (
                      <span className="companion-primary-pill">{t("companion.primary.badge")}</span>
                    ) : null}
                    <span className="companion-status-pill" data-status={companion.status}>
                      {t(displayStatus.labelKey, displayStatus.labelValues)}
                    </span>
                  </div>
                  <p className="companion-cfg-hero-sub">{t("companion.studio.lead")}</p>
                </div>
              </div>
              <div className="companion-cfg-hero-acts">
                <button
                  type="button"
                  className={`btn sm${companion.pinned ? "" : " ghost"}`}
                  disabled={saving || !hostOnline}
                  aria-pressed={companion.pinned}
                  onClick={() => void saveOutcome(togglePin(companion.companionId, !companion.pinned))}
                >
                  <PinStarIcon filled={companion.pinned} size={13} />
                  <span>{t(companion.pinned ? "companion.list.unpin" : "companion.list.pin")}</span>
                </button>
                <button type="button" className="btn sm primary" onClick={() => openStudio(companion.companionId)}>
                  <Icon name="palette" cls="xs" />
                  <span>{t("companion.cfg.openStudio")}</span>
                </button>
              </div>
            </section>

            {/* 2. Identity & Persona (SOUL.md) + Collapsible Backdrop */}
            <section
              id="companion-settings-identity"
              className="companion-card companion-cfg-section"
              data-settings-tab="identity"
              data-active={activeSettingsTab === "identity" ? "true" : "false"}
            >
              <div className="companion-section-head">
                <div className="companion-cfg-sec-title">
                  <span className="companion-cfg-sec-ic" aria-hidden="true">
                    <Icon name="sparkles" cls="xs" />
                  </span>
                  <h2>{t("companion.rules.identity")}</h2>
                </div>
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => openFile("SOUL.md", { companionId: companion.companionId })}
                >
                  <Icon name="file" cls="xs" />
                  <span>SOUL.md</span>
                </button>
              </div>

              <div className="companion-cfg-form-grid">
                <label className="companion-cfg-field">
                  <span className="companion-cfg-label">{t("companion.studio.nameLabel")}</span>
                  <input className="input" value={nameDraft} onChange={(e) => setNameDraft(e.target.value)} />
                </label>

                <label className="companion-cfg-field">
                  <span className="companion-cfg-label">{t("companion.rules.tone")}</span>
                  <input className="input" value={toneDraft} onChange={(e) => setToneDraft(e.target.value)} />
                </label>
              </div>

              <div className="companion-cfg-presets">
                <span className="companion-cfg-preset-label">{t("companion.rules.tonePresets")}</span>
                <div className="companion-cfg-preset-chips">
                  {COMPANION_TONE_PRESETS.map((preset) => {
                    const presetTone = preset.tone[locale];
                    const active = toneDraft.trim() === presetTone;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className="companion-cfg-preset-chip"
                        aria-pressed={active}
                        onClick={() => setToneDraft(presetTone)}
                      >
                        <b>{preset.label[locale]}</b>
                        <span>{presetTone}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <label className="companion-cfg-field">
                <span className="companion-cfg-label">{t("companion.rules.greeting")}</span>
                <textarea
                  className="input"
                  rows={2}
                  value={greetingDraft}
                  onChange={(e) => setGreetingDraft(e.target.value)}
                />
              </label>

              <div className="companion-cfg-field">
                <div className="companion-cfg-field-head">
                  <span className="companion-cfg-label">{t("companion.rules.permanent")}</span>
                  <span className="companion-cfg-hint">{t("companion.rules.sourceNote")}</span>
                </div>
                <div className="companion-rule-list">
                  {rulesDraft.map((rule) => (
                    <div key={rule.id} className="companion-rule-item">
                      <span className="companion-rule-bullet" aria-hidden="true" />
                      <input
                        className="input companion-rule-input"
                        value={rule.text}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setRulesDraft((prev) =>
                            prev.map((item) => (item.id === rule.id ? { ...item, text: nextVal } : item)),
                          );
                        }}
                      />
                      <button
                        type="button"
                        className="ibtn xs"
                        aria-label={t("companion.cfg.removeRule")}
                        title={t("companion.cfg.removeRule")}
                        onClick={() => setRulesDraft((prev) => prev.filter((item) => item.id !== rule.id))}
                      >
                        <Icon name="x" cls="xs" />
                      </button>
                    </div>
                  ))}
                  <div className="companion-rule-add">
                    <input
                      className="input"
                      placeholder={t("companion.rules.placeholder")}
                      value={newRuleText}
                      onChange={(e) => setNewRuleText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addRule();
                        }
                      }}
                    />
                    <button type="button" className="btn sm" disabled={!newRuleText.trim()} onClick={addRule}>
                      <Icon name="plus" cls="xs" />
                      <span>{t("companion.rules.add")}</span>
                    </button>
                  </div>
                </div>
              </div>

              <div className="companion-cfg-savebar">
                {personaDirty ? (
                  <span className="companion-cfg-dirty-pill">{t("companion.rules.dirty")}</span>
                ) : (
                  <span />
                )}
                <div className="companion-cfg-savebar-acts">
                  {personaDirty ? (
                    <button type="button" className="btn sm ghost" disabled={saving} onClick={discardPersonaChanges}>
                      {t("companion.cfg.resetChanges")}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={saving || loading || !personaDirty}
                    onClick={() =>
                      void saveOutcome(
                        configure(companion.companionId, {
                          persona: {
                            name: nameDraft.trim() || companion.name,
                            tone: toneDraft.trim(),
                            greeting: greetingDraft.trim(),
                            rules: normalizedRules,
                          },
                        }),
                      )
                    }
                  >
                    {t("common.save")}
                  </button>
                </div>
              </div>

              <Disclosure
                variant="card"
                summary={
                  <span className="companion-cfg-disc-summary">
                    <span>{t("companion.backdrop.sectionTitle")}</span>
                    {activeBackdropEntry ? (
                      <span className="pill">{t(activeBackdropEntry.labelKey as never)}</span>
                    ) : null}
                  </span>
                }
              >
                <div className="companion-cfg-backdrop-inner">
                  <input
                    ref={wallpaperInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: "none" }}
                    onChange={(e) => void handleWallpaperPick(e)}
                  />
                  <fieldset className="companion-backdrop-grid" aria-label={t("companion.backdrop.sectionTitle")}>
                    {COMPANION_BACKDROP_PRESETS.map((preset) => {
                      const selected = activeBackdropPreset === preset.id;
                      const isCustom = preset.id === "custom";
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          aria-pressed={selected}
                          className={`companion-backdrop-card${selected ? " is-selected" : ""}`}
                          disabled={saving || !hostOnline}
                          onClick={() => {
                            if (isCustom && !backdrop.customUrl) {
                              wallpaperInputRef.current?.click();
                              return;
                            }
                            void saveOutcome(
                              configure(companion.companionId, { appearance: { backdropPreset: preset.id } }),
                              t("companion.backdrop.saved"),
                            );
                          }}
                        >
                          <span
                            className="companion-backdrop-swatch"
                            data-preset={preset.id}
                            style={
                              isCustom && backdrop.customUrl
                                ? ({
                                    backgroundImage: `url(${backdrop.customUrl})`,
                                    backgroundSize: "cover",
                                  } as CSSProperties)
                                : undefined
                            }
                            aria-hidden="true"
                          >
                            {isCustom && !backdrop.customUrl ? <Icon name="camera" cls="sm" /> : null}
                          </span>
                          <span className="companion-backdrop-label ell">{t(preset.labelKey as never)}</span>
                        </button>
                      );
                    })}
                  </fieldset>
                  <div className="companion-cfg-head-btns">
                    <button
                      type="button"
                      className="btn xs"
                      disabled={saving || !hostOnline}
                      onClick={() => wallpaperInputRef.current?.click()}
                    >
                      <Icon name="camera" cls="xs" />
                      <span>{t("companion.backdrop.upload")}</span>
                    </button>
                    {activeBackdropPreset === "custom" ? (
                      <button
                        type="button"
                        className="btn xs ghost danger"
                        disabled={saving || !hostOnline}
                        onClick={async () => {
                          await backdrop.clearCustomImage();
                          await saveOutcome(
                            configure(companion.companionId, { appearance: { backdropPreset: "none" } }),
                          );
                        }}
                      >
                        {t("companion.backdrop.clearCustom")}
                      </button>
                    ) : null}
                  </div>
                  {activeBackdropPreset === "custom" && backdrop.customUrl ? (
                    <div className="companion-backdrop-sliders">
                      <label className="companion-backdrop-slider-row">
                        <span className="companion-cfg-label">{t("companion.backdrop.opacity")}</span>
                        <input
                          type="range"
                          min={12}
                          max={65}
                          value={Math.round(backdrop.style.opacity * 100)}
                          onChange={(e) =>
                            backdrop.setStyle({
                              ...backdrop.style,
                              opacity: Number(e.target.value) / 100,
                            })
                          }
                        />
                        <span className="num dim">{Math.round(backdrop.style.opacity * 100)}%</span>
                      </label>
                      <label className="companion-backdrop-slider-row">
                        <span className="companion-cfg-label">{t("companion.backdrop.blur")}</span>
                        <input
                          type="range"
                          min={0}
                          max={18}
                          value={Math.round(backdrop.style.blur)}
                          onChange={(e) =>
                            backdrop.setStyle({
                              ...backdrop.style,
                              blur: Number(e.target.value),
                            })
                          }
                        />
                        <span className="num dim">{Math.round(backdrop.style.blur)}px</span>
                      </label>
                    </div>
                  ) : null}
                </div>
              </Disclosure>
            </section>

            {/* 3. Model, Unified Execution Permission, Session & Directory */}
            <section
              id="companion-settings-execution"
              className="companion-card companion-cfg-section"
              data-settings-tab="execution"
              data-active={activeSettingsTab === "execution" ? "true" : "false"}
            >
              <div className="companion-section-head">
                <div className="companion-cfg-sec-title">
                  <span className="companion-cfg-sec-ic" aria-hidden="true">
                    <Icon name="agent" cls="xs" />
                  </span>
                  <h2>{t("companion.cfg.executors")}</h2>
                </div>
                <button type="button" className="btn xs ghost" onClick={() => api.openSettings("permissions")}>
                  <Icon name="shield" cls="xs" />
                  <span>{t("perm.menu.openSettings")}</span>
                </button>
              </div>

              <div className="companion-cfg-rows">
                {executorSettings}

                <div className="companion-cfg-perm-block">
                  <div className="companion-cfg-perm-head">
                    <div className="companion-cfg-copy">
                      <b>
                        {t("companion.cfg.permission")}
                        <span className={`companion-inherit-badge${permOverride ? " is-overridden" : ""}`}>
                          {permOverride ? t("set.companion.scopePerCompanion") : t("set.companion.inheritHost")}
                        </span>
                      </b>
                    </div>
                    {permOverride ? (
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={saving || !hostOnline}
                        onClick={() => void saveOutcome(configure(companion.companionId, { permissionMode: null }))}
                      >
                        <Icon name="reset" cls="xs" />
                        <span>{t("set.companion.inheritHost")}</span>
                      </button>
                    ) : null}
                  </div>
                  <PermissionModeCards
                    value={effectivePermissionMode}
                    label={t("companion.cfg.permission")}
                    disabled={saving || !hostOnline}
                    supportedModes={supportedPermissionModes}
                    onSelect={(mode) => void handleSelectCompanionPerm(mode)}
                  />
                  {permissionWasClamped ? <p className="perm-native-note">{t("perm.source.clamped")}</p> : null}
                </div>

                <div className="companion-cfg-row is-wrap">
                  <div className="companion-cfg-copy">
                    <b>
                      {t("companion.session.title")}
                      <span className={`companion-inherit-badge${config?.nativeRef ? " is-overridden" : ""}`}>
                        {config?.nativeRef ? t("companion.session.resumable") : t("companion.session.fresh")}
                      </span>
                    </b>
                    <span>{t("companion.session.desc")}</span>
                    {config?.nativeRef ? (
                      <div className="companion-session-badge-row" style={{ marginTop: 6 }}>
                        <SessionIdBadge
                          executor={config.nativeRef.executor}
                          nativeId={config.nativeRef.nativeId}
                          hostId={companion.hostId}
                          active
                        />
                      </div>
                    ) : null}
                  </div>
                  <div className="companion-cfg-ctl">
                    <button
                      type="button"
                      className="btn sm ghost"
                      disabled={
                        saving || !hostOnline || (!config?.nativeRef && companion.nativeSessionState === "dormant")
                      }
                      onClick={() =>
                        void saveOutcome(resetSession(companion.companionId), t("companion.session.resetDone"))
                      }
                    >
                      <Icon name="reload" cls="xs" />
                      <span>{t("companion.session.reset")}</span>
                    </button>
                  </div>
                </div>

                {companion.status === "workspace_unavailable" ? (
                  <div className="companion-unavailable-banner" style={{ margin: 0 }}>
                    <div className="companion-unavailable-copy">
                      <b>{t("companion.dir.unavailableTitle")}</b>
                      <span>{t("companion.dir.unavailableBody")}</span>
                    </div>
                    <button type="button" className="btn sm primary" onClick={() => setShowRelocate(true)}>
                      {t("companion.dir.rebind")}
                    </button>
                  </div>
                ) : null}

                <div className="companion-cfg-row is-wrap">
                  <div className="companion-cfg-copy">
                    <b>{t("companion.dir.path")}</b>
                    <span className="mono companion-cfg-path-val">
                      {config?.workspacePath ? formatWorkspacePath(config.workspacePath) || config.workspacePath : "-"}
                    </span>
                  </div>
                  <div className="companion-cfg-ctl">
                    {config?.workspacePath ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => {
                          void copyClientText(config.workspacePath, api.platform).then((ok) => {
                            if (ok) api.overlays.toast(t("companion.cfg.pathCopied"), { kind: "ok" });
                          });
                        }}
                      >
                        <Icon name="copy" cls="xs" />
                        <span>{t("common.copy")}</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn sm ghost"
                      onClick={() => {
                        openPanel("files");
                        api.setRight(true);
                      }}
                    >
                      <Icon name="folder" cls="xs" />
                      <span>{t("companion.panel.files")}</span>
                    </button>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={() => setShowRelocate((v) => !v)}
                    >
                      <Icon name="folderOpen" cls="xs" />
                      <span>{config?.isCustomDirectory ? t("companion.dir.rebind") : t("companion.dir.bind")}</span>
                    </button>
                    {config?.isCustomDirectory ? (
                      <button
                        type="button"
                        className="btn sm danger ghost"
                        disabled={saving || !hostOnline}
                        onClick={async () => {
                          const ok = await api.overlays.confirm({
                            title: t("companion.dir.unbindConfirm"),
                            body: t("companion.dir.unbindBody"),
                            ok: t("companion.dir.unbind"),
                            danger: true,
                          });
                          if (ok) void saveOutcome(unbindDirectory(companion.companionId));
                        }}
                      >
                        {t("companion.dir.unbind")}
                      </button>
                    ) : null}
                  </div>
                </div>

                {showRelocate ? (
                  <div className="companion-card is-subtle">
                    <RemoteDirBrowser
                      client={api.host.client}
                      value={relocateDraft}
                      onChange={setRelocateDraft}
                      onSelect={(dirPath) => {
                        setShowRelocate(false);
                        void saveOutcome(bindDirectory(companion.companionId, dirPath));
                      }}
                    />
                  </div>
                ) : null}

                <div className="companion-cfg-row companion-cfg-capability-link">
                  <div className="companion-cfg-copy">
                    <b>{t("companion.view.capabilities")}</b>
                    <span>{t("companion.settings.libraryBoundLead")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={() => openCompanionViewTab(api, "capabilities", { companionId: companion.companionId })}
                  >
                    <Icon name="link" cls="xs" />
                    <span>{t("companion.view.capabilities")}</span>
                  </button>
                </div>
              </div>
            </section>

            {/* 4. Lifecycle */}
            <section
              id="companion-settings-lifecycle"
              className="companion-card companion-cfg-section"
              data-settings-tab="lifecycle"
              data-active={activeSettingsTab === "lifecycle" ? "true" : "false"}
            >
              <div className="companion-section-head">
                <div className="companion-cfg-sec-title">
                  <span className="companion-cfg-sec-ic" aria-hidden="true">
                    <Icon name="sliders" cls="xs" />
                  </span>
                  <h2>{t("companion.cfg.lifecycle")}</h2>
                </div>
              </div>
              <div className="companion-cfg-rows">
                {!companion.isPrimary && companion.status !== "archived" ? (
                  <div className="companion-cfg-row">
                    <div className="companion-cfg-copy">
                      <b>{t("companion.primary.set")}</b>
                      <span>{t("companion.cfg.primaryDesc")}</span>
                    </div>
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={async () => {
                        const ok = await api.overlays.confirm({
                          title: t("companion.primary.transferConfirm", { name: companion.name }),
                          body: t("companion.primary.transferBody"),
                          ok: t("companion.primary.set"),
                        });
                        if (ok) void saveOutcome(setPrimary(companion.companionId));
                      }}
                    >
                      <Icon name="spark" cls="xs" />
                      <span>{t("companion.primary.set")}</span>
                    </button>
                  </div>
                ) : null}

                <div className="companion-cfg-row">
                  <div className="companion-cfg-copy">
                    <b>
                      {companion.status === "paused" ? t("companion.cfg.resumeAction") : t("companion.cfg.pauseAction")}
                    </b>
                    <span>
                      {companion.status === "paused" ? t("companion.cfg.resumeDesc") : t("companion.cfg.pauseDesc")}
                    </span>
                  </div>
                  {companion.status === "paused" ? (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={saving || !hostOnline}
                      onClick={() => void saveOutcome(resumeCompanion(companion.companionId))}
                    >
                      <Icon name="play" cls="xs" />
                      <span>{t("companion.cfg.resumeAction")}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={saving || !hostOnline}
                      onClick={() => void saveOutcome(pauseCompanion(companion.companionId))}
                    >
                      <Icon name="pause" cls="xs" />
                      <span>{t("companion.cfg.pauseAction")}</span>
                    </button>
                  )}
                </div>

                <div className="companion-cfg-row">
                  <div className="companion-cfg-copy">
                    <b>
                      {companion.status === "archived"
                        ? t("companion.cfg.unarchiveAction")
                        : t("companion.matters.archive")}
                    </b>
                    <span>
                      {companion.status === "archived"
                        ? t("companion.cfg.unarchiveDesc")
                        : t("companion.cfg.archiveDesc")}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`btn sm${companion.status === "archived" ? " primary" : ""}`}
                    disabled={saving || !hostOnline}
                    onClick={async () => {
                      if (companion.status === "archived") {
                        void saveOutcome(archiveCompanion(companion.companionId, false));
                        return;
                      }
                      const ok = await api.overlays.confirm({
                        title: t("companion.matters.archive"),
                        body: companion.name,
                        ok: t("companion.matters.archive"),
                      });
                      if (ok) void saveOutcome(archiveCompanion(companion.companionId, true));
                    }}
                  >
                    <Icon name={companion.status === "archived" ? "play" : "archive"} cls="xs" />
                    <span>
                      {companion.status === "archived"
                        ? t("companion.cfg.unarchiveAction")
                        : t("companion.matters.archive")}
                    </span>
                  </button>
                </div>

                <div className="companion-cfg-row is-danger">
                  <div className="companion-cfg-copy">
                    <b>{t("common.delete")}</b>
                    <span>{t("companion.cfg.deleteDesc")}</span>
                  </div>
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={saving || !hostOnline}
                    onClick={async () => {
                      const ok = await api.overlays.confirm({
                        title: t("companion.dir.deleteTitle", { name: companion.name }),
                        body: t(companion.isPrimary ? "companion.dir.deletePrimaryBody" : "companion.dir.deleteBody"),
                        ok: t("common.delete"),
                        danger: true,
                      });
                      if (!ok) return;
                      setSaving(true);
                      setErrorMsg(null);
                      try {
                        const res = await deleteCompanion(companion.companionId, false, {
                          successToast: t("companion.dir.deleted", { name: companion.name }),
                        });
                        if (res.error) setErrorMsg(res.error);
                      } catch (error) {
                        setErrorMsg(formatUserError(error, t));
                      } finally {
                        setSaving(false);
                      }
                    }}
                  >
                    <Icon name="trash" cls="xs" />
                    <span>{t("common.delete")}</span>
                  </button>
                </div>
              </div>
            </section>
          </>
        ) : (
          <HostDefaultsSections
            defaults={hostDefaults}
            executorSettings={executorSettings}
            effectivePermissionMode={effectivePermissionMode}
            supportedPermissionModes={supportedPermissionModes}
            permissionWasClamped={permissionWasClamped}
            saving={saving || !hostOnline}
            onConfirmFull={() => confirmFullAccess(`companion-host:${companion.hostId}`)}
            onSave={(patch) => void saveOutcome(updateHostDefaults(patch, companion.hostId))}
            onOpenCapabilities={() =>
              openCompanionViewTab(api, "capabilities", {
                companionId: companion.companionId,
              })
            }
          />
        )}
      </div>
    </div>
  );
}

function HostDefaultsSections({
  defaults,
  executorSettings,
  effectivePermissionMode,
  supportedPermissionModes,
  permissionWasClamped,
  saving,
  onConfirmFull,
  onSave,
  onOpenCapabilities,
}: {
  defaults: HostCompanionDefaults | null;
  executorSettings: ReactNode;
  effectivePermissionMode: PermissionMode;
  supportedPermissionModes?: readonly PermissionMode[] | undefined;
  permissionWasClamped: boolean;
  saving: boolean;
  onConfirmFull: () => Promise<boolean>;
  onSave: (patch: Parameters<ReturnType<typeof useCompanionActions>["updateHostDefaults"]>[0]) => void;
  onOpenCapabilities: () => void;
}) {
  const api = useShell();
  const t = useT();
  const desktopApi = api.platform.desktop;
  const cachedKeepAwake = desktopApi ? COMPANION_KEEP_AWAKE_CACHE.get(desktopApi) : undefined;
  const [keepAwakeMode, setKeepAwakeMode] = useState<DesktopKeepAwakeMode>(cachedKeepAwake ?? "off");
  const [keepAwakeBusy, setKeepAwakeBusy] = useState(false);

  useEffect(() => {
    if (!desktopApi?.getPreferences) return;
    let alive = true;
    void desktopApi
      .getPreferences()
      .then((prefs) => {
        if (alive && prefs.keepAwakeMode) {
          COMPANION_KEEP_AWAKE_CACHE.set(desktopApi, prefs.keepAwakeMode);
          setKeepAwakeMode(prefs.keepAwakeMode);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [desktopApi]);

  const updateKeepAwake = (mode: DesktopKeepAwakeMode) => {
    if (!desktopApi?.setPreferences || keepAwakeBusy) return;
    setKeepAwakeBusy(true);
    setKeepAwakeMode(mode);
    COMPANION_KEEP_AWAKE_CACHE.set(desktopApi, mode);
    void desktopApi
      .setPreferences({ keepAwakeMode: mode })
      .then((res) => {
        if (res.prefs.keepAwakeMode) {
          COMPANION_KEEP_AWAKE_CACHE.set(desktopApi, res.prefs.keepAwakeMode);
          setKeepAwakeMode(res.prefs.keepAwakeMode);
        }
        api.overlays.toast(t("companion.rules.saved"), { kind: "ok" });
      })
      .catch((err) => {
        api.overlays.toast(formatUserError(err, t), { kind: "err" });
      })
      .finally(() => setKeepAwakeBusy(false));
  };

  const perm: PermissionMode = effectivePermissionMode;
  const handleSelectHostPerm = async (mode: PermissionMode) => {
    if (saving || mode === perm) return;
    if (supportedPermissionModes && !supportedPermissionModes.includes(mode)) return;
    if (mode === "full") {
      const ok = await onConfirmFull();
      if (!ok) return;
    }
    onSave({ permissionMode: mode });
  };

  return (
    <>
      <section className="companion-card companion-cfg-section">
        <div className="companion-section-head">
          <div className="companion-cfg-sec-title">
            <span className="companion-cfg-sec-ic" aria-hidden="true">
              <Icon name="agent" cls="xs" />
            </span>
            <h2>{t("companion.cfg.executors")}</h2>
          </div>
          <button type="button" className="btn xs ghost" onClick={() => api.openSettings("permissions")}>
            <Icon name="shield" cls="xs" />
            <span>{t("perm.menu.openSettings")}</span>
          </button>
        </div>
        <div className="companion-cfg-rows">
          {executorSettings}

          <div className="companion-cfg-perm-block">
            <div className="companion-cfg-perm-head">
              <div className="companion-cfg-copy">
                <b>{t("companion.cfg.permission")}</b>
              </div>
            </div>
            <PermissionModeCards
              value={perm}
              label={t("companion.cfg.permission")}
              disabled={saving}
              supportedModes={supportedPermissionModes}
              onSelect={(mode) => void handleSelectHostPerm(mode)}
            />
            {permissionWasClamped ? <p className="perm-native-note">{t("perm.source.clamped")}</p> : null}
          </div>

          <WizardToggleList>
            <WizardToggleRow
              checked={defaults?.allowCrossHostDelegation ?? true}
              disabled={saving}
              onChange={(next) => onSave({ allowCrossHostDelegation: next })}
              icon="server"
              title={t("set.companion.allowCrossHost")}
              description={t("companion.cfg.crossHostSub")}
            />
            <WizardToggleRow
              checked={defaults?.autoMemoryExtract ?? true}
              disabled={saving}
              onChange={(next) => onSave({ autoMemoryExtract: next })}
              icon="spark"
              title={t("companion.settings.autoMemoryExtract")}
              description={t("companion.settings.autoMemoryExtractSub")}
            />
          </WizardToggleList>

          <div className="companion-cfg-row companion-cfg-capability-link">
            <div className="companion-cfg-copy">
              <b>{t("companion.view.capabilities")}</b>
              <span>{t("companion.settings.libraryBoundLead")}</span>
            </div>
            <button type="button" className="btn sm primary" onClick={onOpenCapabilities}>
              <Icon name="link" cls="xs" />
              <span>{t("companion.view.capabilities")}</span>
            </button>
          </div>
        </div>
      </section>

      {desktopApi ? (
        <section className="companion-card companion-cfg-section">
          <div className="companion-section-head">
            <div className="companion-cfg-sec-title">
              <span className="companion-cfg-sec-ic" aria-hidden="true">
                <Icon name="bolt" cls="xs" />
              </span>
              <h2>{t("companion.power.sectionTitle")}</h2>
            </div>
          </div>
          <div className="companion-cfg-rows">
            <div className="companion-cfg-row is-wrap">
              <div className="companion-cfg-copy">
                <b>{t("companion.power.keepAwake")}</b>
                <span>{t(`companion.power.desc.${keepAwakeMode}`)}</span>
              </div>
              <div className="companion-cfg-ctl">
                <div className="seg">
                  {KEEP_AWAKE_MODES.map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      disabled={keepAwakeBusy}
                      aria-pressed={keepAwakeMode === mode}
                      onClick={() => updateKeepAwake(mode)}
                    >
                      {t(`companion.power.mode.${mode}`)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </section>
      ) : null}
    </>
  );
}
