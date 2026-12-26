import { newCommandId } from "@ramulus/client";
import type {
  CapabilityRoutingSettings,
  CapabilitySlotBinding,
  ExecutorId,
  ExecutorInfo,
  LibraryEntry,
  LibrarySuite,
  ProfilePackage,
  RoleArchetype,
  SuitePackage,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { useEnsureExecutorModels, useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useComposerMemory } from "../../model/host-composer-memory.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { rawExecutorKey } from "../../state/permissions.ts";
import { Disclosure } from "../../ui/Disclosure.tsx";
import { useOverlays } from "../../ui/overlays.tsx";
import { WizardToggleList, WizardToggleRow } from "../../ui/Wizard.tsx";
import { currentWs } from "../../workbench/actions.tsx";
import { suiteShortTitle } from "../../workbench/DraftOrchPickers.tsx";
import { collectResolvedSuiteProfiles, computeLocalSuitePreview } from "./SuiteDetailSheet.tsx";
import {
  ARCHETYPE_ICON,
  getOrderedExternalExecutors,
  inferArchetype,
  type OrderedExecutorOption,
  profileDisplayTitle,
  ROLE_ARCHETYPES,
  resolvePreviewParentExecutor,
  useHorizontalFade,
} from "./SuiteMiniTopology.tsx";
import { EXECUTOR_NAMES, LibraryError, useLibraryMutation, useLibrarySettings } from "./shared.tsx";

const DEFAULT_SLOT_BINDING: CapabilitySlotBinding = {
  executor: null,
  model: null,
  effort: null,
  fallback: "inherit",
};

function findOrderedExecutor(
  executors: readonly OrderedExecutorOption[],
  id: string | null | undefined,
): OrderedExecutorOption | undefined {
  if (!id) return undefined;
  const raw = rawExecutorKey(id) ?? id;
  return executors.find((e) => e.id === raw || e.id === id);
}

function libraryEntryToPreviewSuite(entry: LibraryEntry): SuitePackage | null {
  if (entry.resource.kind !== "suite") return null;
  const r: LibrarySuite = entry.resource;
  return {
    kind: "suite",
    name: r.name,
    source: "library",
    version: r.version ?? `${entry.revision}.0.0`,
    digest: r.digest ?? `sha256:${"0".repeat(64)}`,
    description: r.description,
    category: r.category ?? "delivery",
    ...(r.whenToUse ? { whenToUse: r.whenToUse } : {}),
    ...(r.starters ? { starters: r.starters } : {}),
    entryMarkdown: r.text,
    orchestration: r.orchestration,
    profiles: r.profiles.map((p) => ({
      kind: "profile",
      name: p.name,
      source: "suite",
      version: p.version ?? "1.0.0",
      digest: p.digest ?? `sha256:${"0".repeat(64)}`,
      description: p.description,
      category: p.category ?? r.category ?? "delivery",
      entryMarkdown: p.text,
      references: p.references ?? {},
      bundledSkills: [],
      bundledMcp: p.bundledMcp ?? [],
      optionalLibrarySkills: p.optionalLibrarySkills ?? [],
      optionalLibraryMcp: p.optionalLibraryMcp ?? [],
      access: p.access ?? "workspace",
      ...(p.archetype ? { archetype: p.archetype } : {}),
      ...(p.executor !== undefined ? { executor: p.executor } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
      ...(p.preferHeterogeneousFrom ? { preferHeterogeneousFrom: p.preferHeterogeneousFrom } : {}),
      ...(p.requiredHostTags ? { requiredHostTags: p.requiredHostTags } : {}),
      nativeSubagentEligible: p.nativeSubagentEligible ?? true,
      readOnly: false,
    })),
    ...(r.requiresProfiles?.length ? { requiresProfiles: r.requiresProfiles } : {}),
    ...(r.requiresSkills?.length ? { requiresSkills: r.requiresSkills } : {}),
    sharedSkills: [],
    references: r.references ?? {},
    templates: r.templates ?? {},
    readOnly: false,
  };
}

function handleRadioGroupArrows(e: KeyboardEvent<HTMLDivElement>) {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)')];
  if (items.length < 2) return;
  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
  if (idx < 0) return;
  e.preventDefault();
  const next = items[(idx + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length];
  next?.focus();
  next?.click();
}

function SlotBindingPicker({
  archetype,
  titleOverride,
  initial,
  executors,
  onSave,
  close,
}: {
  archetype: RoleArchetype;
  titleOverride?: string | undefined;
  initial: CapabilitySlotBinding;
  executors: readonly OrderedExecutorOption[];
  onSave: (next: CapabilitySlotBinding) => Promise<void> | void;
  close: () => void;
}) {
  const t = useT();
  const [executor, setExecutor] = useState<ExecutorId | null>(initial.executor ?? null);
  const [model, setModel] = useState<string | null>(initial.model ?? null);
  const [effort, setEffort] = useState<string | null>(initial.effort ?? null);

  const selectedExec = useMemo(() => findOrderedExecutor(executors, executor), [executors, executor]);
  const models = selectedExec?.info?.readiness.models ?? [];
  const selectedModel = useMemo(
    () => (model ? models.find((m) => m.id === model) : models.find((m) => m.isDefault)),
    [model, models],
  );
  const efforts = selectedModel?.efforts ?? [];

  const selectExecutor = (nextId: ExecutorId | null) => {
    if (nextId !== executor) {
      setExecutor(nextId);
      setModel(null);
      setEffort(null);
    }
  };

  const showOverrides = Boolean(executor && (models.length > 0 || efforts.length > 0));

  return (
    <div className="routing-pop">
      <div className="routing-pop-head">
        <span className="routing-slot-tile" data-archetype={archetype}>
          <Icon name={ARCHETYPE_ICON[archetype]} cls="xs" />
        </span>
        <strong>
          {titleOverride ?? t("library.routing.pickExecutorTitle", { archetype: t(`library.archetype.${archetype}`) })}
        </strong>
      </div>

      <div
        className="routing-pop-list"
        role="radiogroup"
        aria-label={t("library.routing.slotExecutor")}
        onKeyDown={handleRadioGroupArrows}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: custom visual radio row inside radiogroup */}
        <button
          type="button"
          role="radio"
          aria-checked={executor === null}
          className={`routing-pop-row${executor === null ? " is-selected" : ""}`}
          onClick={() => selectExecutor(null)}
        >
          <span className="routing-pop-row-ic">
            <Icon name="reset" cls="xs" />
          </span>
          <span className="routing-pop-row-copy">
            <strong>{t("library.routing.followInherit")}</strong>
            <small>{t("library.routing.statusInherited")}</small>
          </span>
          {executor === null ? <Icon name="check" cls="xs" /> : null}
        </button>

        {executors.map((exec) => {
          const active = executor === exec.id;
          return (
            // biome-ignore lint/a11y/useSemanticElements: custom visual radio row inside radiogroup
            <button
              key={exec.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`routing-pop-row${active ? " is-selected" : ""}`}
              onClick={() => selectExecutor(exec.id)}
            >
              <span className="routing-pop-row-ic">
                <ExecLogo executor={exec.id} />
              </span>
              <span className="routing-pop-row-copy">
                <strong>{exec.name}</strong>
                <small>
                  <span className={`routing-dot ${exec.ready ? "is-ready" : "is-warn"}`} aria-hidden="true" />
                  <span>{exec.ready ? t("library.routing.statusReady") : t("library.routing.statusUnavailable")}</span>
                </small>
              </span>
              {active ? <Icon name="check" cls="xs" /> : null}
            </button>
          );
        })}
      </div>

      {showOverrides ? (
        <div className="routing-pop-overrides">
          {models.length > 0 ? (
            <div className="routing-pop-field">
              <span className="lbl">{t("library.routing.slotModel")}</span>
              <fieldset className="routing-pop-pills" aria-label={t("library.routing.slotModel")}>
                <button
                  type="button"
                  aria-pressed={model === null}
                  className={`lib-mini-pill${model === null ? " is-on" : ""}`}
                  onClick={() => {
                    setModel(null);
                    setEffort(null);
                  }}
                >
                  {t("library.routing.followDefault")}
                </button>
                {models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={model === m.id}
                    className={`lib-mini-pill${model === m.id ? " is-on" : ""}`}
                    onClick={() => {
                      setModel(m.id);
                      if (effort && m.efforts.length > 0 && !m.efforts.includes(effort)) {
                        setEffort(null);
                      }
                    }}
                  >
                    {m.label || m.id}
                  </button>
                ))}
              </fieldset>
            </div>
          ) : null}

          {efforts.length > 0 ? (
            <div className="routing-pop-field">
              <span className="lbl">{t("library.routing.slotEffort")}</span>
              <fieldset className="routing-pop-pills" aria-label={t("library.routing.slotEffort")}>
                <button
                  type="button"
                  aria-pressed={effort === null}
                  className={`lib-mini-pill${effort === null ? " is-on" : ""}`}
                  onClick={() => setEffort(null)}
                >
                  {t("library.routing.followDefault")}
                </button>
                {efforts.map((eff) => (
                  <button
                    key={eff}
                    type="button"
                    aria-pressed={effort === eff}
                    className={`lib-mini-pill${effort === eff ? " is-on" : ""}`}
                    onClick={() => setEffort(eff)}
                  >
                    {eff}
                  </button>
                ))}
              </fieldset>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="routing-pop-foot">
        <button type="button" className="btn sm ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn sm primary"
          onClick={() => {
            void onSave({
              executor,
              model: executor ? model : null,
              effort: executor ? effort : null,
              fallback: initial.fallback ?? "inherit",
            });
            close();
          }}
        >
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}

function AddSuiteOverridePopover({
  suites,
  profileCatalog,
  existingOverrides,
  executors,
  onSave,
  close,
}: {
  suites: readonly SuitePackage[];
  profileCatalog: readonly ProfilePackage[] | null | undefined;
  existingOverrides: CapabilityRoutingSettings["suiteOverrides"] | undefined;
  executors: readonly OrderedExecutorOption[];
  onSave: (suiteName: string, roleName: string, binding: CapabilitySlotBinding) => Promise<void> | void;
  close: () => void;
}) {
  const t = useT();
  const [suiteName, setSuiteName] = useState<string>(suites[0]?.name ?? "");
  const activeSuite = useMemo(() => suites.find((s) => s.name === suiteName) ?? suites[0] ?? null, [suiteName, suites]);
  const suiteRoles = useMemo(
    () => (activeSuite ? collectResolvedSuiteProfiles(activeSuite, profileCatalog) : []),
    [activeSuite, profileCatalog],
  );
  const [roleName, setRoleName] = useState<string>(() => suiteRoles[0]?.name ?? "");
  const effectiveRoleName = suiteRoles.some((r) => r.name === roleName) ? roleName : (suiteRoles[0]?.name ?? "");

  const existing = existingOverrides?.[activeSuite?.name ?? ""]?.[effectiveRoleName];
  const [executor, setExecutor] = useState<ExecutorId | null>(existing?.executor ?? executors[0]?.id ?? null);
  const [model, setModel] = useState<string | null>(existing?.model ?? null);
  const [effort, setEffort] = useState<string | null>(existing?.effort ?? null);

  const selectedExec = useMemo(() => findOrderedExecutor(executors, executor), [executors, executor]);
  const models = selectedExec?.info?.readiness.models ?? [];
  const selectedModel = useMemo(
    () => (model ? models.find((m) => m.id === model) : models.find((m) => m.isDefault)),
    [model, models],
  );
  const efforts = selectedModel?.efforts ?? [];

  const selectSuite = (nextSuiteName: string) => {
    setSuiteName(nextSuiteName);
    const nextSuite = suites.find((s) => s.name === nextSuiteName);
    const nextRoles = nextSuite ? collectResolvedSuiteProfiles(nextSuite, profileCatalog) : [];
    const nextRole = nextRoles[0]?.name ?? "";
    setRoleName(nextRole);
    const prev = existingOverrides?.[nextSuiteName]?.[nextRole];
    setExecutor(prev?.executor ?? executors[0]?.id ?? null);
    setModel(prev?.model ?? null);
    setEffort(prev?.effort ?? null);
  };

  const selectRole = (nextRole: string) => {
    setRoleName(nextRole);
    const prev = existingOverrides?.[activeSuite?.name ?? ""]?.[nextRole];
    setExecutor(prev?.executor ?? executors[0]?.id ?? null);
    setModel(prev?.model ?? null);
    setEffort(prev?.effort ?? null);
  };

  const selectExecutor = (nextId: ExecutorId) => {
    if (nextId !== executor) {
      setExecutor(nextId);
      setModel(null);
      setEffort(null);
    }
  };

  const showOverrides = Boolean(executor && (models.length > 0 || efforts.length > 0));

  return (
    <div className="routing-pop">
      <div className="routing-pop-head">
        <span className="routing-strip-ic" aria-hidden="true">
          <Icon name="suites" cls="xs" />
        </span>
        <strong>{t("library.routing.addOverride")}</strong>
      </div>

      <div className="routing-pop-field">
        <span className="lbl">{t("library.concept.suiteLabel")}</span>
        <div className="routing-pop-pills">
          {suites.map((s) => (
            <button
              key={s.name}
              type="button"
              className={`lib-mini-pill${activeSuite?.name === s.name ? " is-on" : ""}`}
              aria-pressed={activeSuite?.name === s.name}
              onClick={() => selectSuite(s.name)}
            >
              {suiteShortTitle(t, s.name)}
            </button>
          ))}
        </div>
      </div>

      {suiteRoles.length > 0 ? (
        <div className="routing-pop-field">
          <span className="lbl">{t("library.suite.wizard.roleName")}</span>
          <div className="routing-pop-pills">
            {suiteRoles.map((r) => {
              const arch = inferArchetype(r.name, r.archetype);
              const active = effectiveRoleName === r.name;
              return (
                <button
                  key={r.name}
                  type="button"
                  className={`lib-mini-pill${active ? " is-on" : ""}`}
                  data-archetype={arch}
                  aria-pressed={active}
                  onClick={() => selectRole(r.name)}
                >
                  <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
                  <span>{profileDisplayTitle(t, r.name)}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <div
        className="routing-pop-list"
        role="radiogroup"
        aria-label={t("library.routing.slotExecutor")}
        onKeyDown={handleRadioGroupArrows}
      >
        {executors.map((exec) => {
          const active = executor === exec.id;
          return (
            // biome-ignore lint/a11y/useSemanticElements: custom visual radio row inside radiogroup
            <button
              key={exec.id}
              type="button"
              role="radio"
              aria-checked={active}
              className={`routing-pop-row${active ? " is-selected" : ""}`}
              onClick={() => selectExecutor(exec.id)}
            >
              <span className="routing-pop-row-ic">
                <ExecLogo executor={exec.id} />
              </span>
              <span className="routing-pop-row-copy">
                <strong>{exec.name}</strong>
                <small>
                  <span className={`routing-dot ${exec.ready ? "is-ready" : "is-warn"}`} aria-hidden="true" />
                  <span>{exec.ready ? t("library.routing.statusReady") : t("library.routing.statusUnavailable")}</span>
                </small>
              </span>
              {active ? <Icon name="check" cls="xs" /> : null}
            </button>
          );
        })}
      </div>

      {showOverrides ? (
        <div className="routing-pop-overrides">
          {models.length > 0 ? (
            <div className="routing-pop-field">
              <span className="lbl">{t("library.routing.slotModel")}</span>
              <fieldset className="routing-pop-pills" aria-label={t("library.routing.slotModel")}>
                <button
                  type="button"
                  aria-pressed={model === null}
                  className={`lib-mini-pill${model === null ? " is-on" : ""}`}
                  onClick={() => {
                    setModel(null);
                    setEffort(null);
                  }}
                >
                  {t("library.routing.followDefault")}
                </button>
                {models.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={model === m.id}
                    className={`lib-mini-pill${model === m.id ? " is-on" : ""}`}
                    onClick={() => {
                      setModel(m.id);
                      if (effort && m.efforts.length > 0 && !m.efforts.includes(effort)) setEffort(null);
                    }}
                  >
                    {m.label || m.id}
                  </button>
                ))}
              </fieldset>
            </div>
          ) : null}

          {efforts.length > 0 ? (
            <div className="routing-pop-field">
              <span className="lbl">{t("library.routing.slotEffort")}</span>
              <fieldset className="routing-pop-pills" aria-label={t("library.routing.slotEffort")}>
                <button
                  type="button"
                  aria-pressed={effort === null}
                  className={`lib-mini-pill${effort === null ? " is-on" : ""}`}
                  onClick={() => setEffort(null)}
                >
                  {t("library.routing.followDefault")}
                </button>
                {efforts.map((eff) => (
                  <button
                    key={eff}
                    type="button"
                    aria-pressed={effort === eff}
                    className={`lib-mini-pill${effort === eff ? " is-on" : ""}`}
                    onClick={() => setEffort(eff)}
                  >
                    {eff}
                  </button>
                ))}
              </fieldset>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="routing-pop-foot">
        <button type="button" className="btn sm ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="btn sm primary"
          disabled={!activeSuite || !effectiveRoleName || !executor}
          onClick={() => {
            if (!activeSuite || !effectiveRoleName || !executor) return;
            void onSave(activeSuite.name, effectiveRoleName, {
              executor,
              model,
              effort,
              fallback: existing?.fallback ?? "inherit",
            });
            close();
          }}
        >
          {t("common.save")}
        </button>
      </div>
    </div>
  );
}

export function CapabilityRoutingStrip({ onOpenRouting }: { onOpenRouting: () => void }) {
  const t = useT();
  const settings = useLibrarySettings();
  const executorsRaw = useHostTree((s) => s.executors);
  const executors = useMemo(() => getOrderedExternalExecutors(executorsRaw), [executorsRaw]);
  const routing = settings.capabilityRouting;
  const readyCount = useMemo(() => executors.filter((e) => e.ready).length, [executors]);
  const boundCount = useMemo(
    () => (routing.enabled ? ROLE_ARCHETYPES.filter((arch) => Boolean(routing.slots?.[arch]?.executor)).length : 0),
    [routing.enabled, routing.slots],
  );

  return (
    <section className="routing-strip is-compact" aria-label={t("library.routing.stripTitle")}>
      <div className="routing-strip-main">
        <span className="routing-strip-ic" aria-hidden="true">
          <Icon name="sliders" cls="xs" />
        </span>
        <div className="routing-strip-copy">
          <div className="routing-strip-title-row">
            <strong>{t("library.routing.stripTitle")}</strong>
            <span className="routing-strip-summary">
              {!routing.enabled
                ? t("library.routing.statusInherited")
                : boundCount > 0
                  ? t("library.routing.boundSummary", { bound: boundCount, total: ROLE_ARCHETYPES.length })
                  : t("library.routing.allInherited", { total: ROLE_ARCHETYPES.length })}
            </span>
          </div>
          {readyCount <= 1 ? <p className="routing-strip-hint dim">{t("library.routing.stripSingleHint")}</p> : null}
        </div>
      </div>

      <fieldset className="routing-strip-dots" aria-label={t("library.routing.stripTitle")}>
        {ROLE_ARCHETYPES.map((arch) => {
          const binding = routing.enabled ? routing.slots?.[arch] : undefined;
          const execId = binding?.executor ?? null;
          const execInfo = findOrderedExecutor(executors, execId);
          const ready = Boolean(execInfo?.ready);
          const label = t(`library.archetype.${arch}` as "library.archetype.planner");
          const tip = execId
            ? `${label}: ${execInfo?.name ?? EXECUTOR_NAMES[execId] ?? execId}`
            : `${label}: ${t("library.routing.followInherit")}`;
          return (
            <button
              key={arch}
              type="button"
              className={`routing-mini-slot${execId ? " is-bound" : ""}`}
              data-archetype={arch}
              title={tip}
              aria-label={tip}
              onClick={onOpenRouting}
            >
              <Icon name={ARCHETYPE_ICON[arch]} cls="xs" />
              {execId ? (
                <>
                  <ExecLogo executor={execId} />
                  <span className={`routing-dot ${ready ? "is-ready" : "is-warn"}`} aria-hidden="true" />
                </>
              ) : null}
            </button>
          );
        })}
      </fieldset>

      <button type="button" className="btn xs" onClick={onOpenRouting}>
        <span>{t("library.routing.stripEdit")}</span>
        <Icon name="arrowR" cls="xs" />
      </button>
    </section>
  );
}

export function CapabilityRoutingPage({
  title,
  lead,
  headerSwitch,
}: {
  title: string;
  lead?: string | undefined;
  headerSwitch?: React.ReactNode;
  nativeStatus?: { enabled: boolean; applied: number; conflicts: number } | null;
  onOpenNativeSync?: (tab?: "sync" | "conflicts" | "inventory") => void;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const overlays = useOverlays();
  const settings = useLibrarySettings();
  const routing = settings.capabilityRouting;
  const executorsRaw = useHostTree((s) => s.executors);
  useEnsureExecutorModels(true);
  const executors = useMemo(() => getOrderedExternalExecutors(executorsRaw), [executorsRaw]);
  const library = useHostTree((s) => s.library);
  const baseMutation = useLibraryMutation(null);
  const supportsSettings = !!host.client.libraryNativeStatus;
  const mutation = { ...baseMutation, locked: baseMutation.locked || !supportsSettings };
  const [recommending, setRecommending] = useState(false);
  const [expandedRefs, setExpandedRefs] = useState<Set<RoleArchetype>>(() => new Set());
  const [previewSuiteName, setPreviewSuiteName] = useState<string | null>(null);
  const previewBarRef = useRef<HTMLDivElement>(null);

  const suitesRes = useHostResource<SuitePackage[]>(
    host,
    host.client.listSuites ? "library:suites" : null,
    (signal) => (host.client.listSuites ? host.client.listSuites(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:suites"], enabled: Boolean(host.client.listSuites) },
  );
  const profilesRes = useHostResource<ProfilePackage[]>(
    host,
    host.client.listProfiles ? "library:profiles" : null,
    (signal) => (host.client.listProfiles ? host.client.listProfiles(signal) : Promise.resolve([])),
    { staleTimeMs: 60_000, tags: ["library:profiles"], enabled: Boolean(host.client.listProfiles) },
  );

  const readyCount = useMemo(() => executors.filter((e) => e.ready).length, [executors]);

  const allSuites = useMemo<SuitePackage[]>(() => {
    const byName = new Map<string, SuitePackage>();
    for (const pkg of suitesRes.data ?? []) {
      byName.set(pkg.name, pkg);
    }
    for (const entry of library) {
      const converted = libraryEntryToPreviewSuite(entry);
      if (converted) byName.set(converted.name, converted);
    }
    return [...byName.values()];
  }, [library, suitesRes.data]);

  const selectedPreviewSuite = useMemo(() => {
    if (allSuites.length === 0) return null;
    if (previewSuiteName) {
      const exact = allSuites.find((s) => s.name === previewSuiteName);
      if (exact) return exact;
    }
    return allSuites.find((s) => s.name === "parallel-fanout") ?? allSuites[0] ?? null;
  }, [allSuites, previewSuiteName]);

  const activeWs = currentWs(api);
  const composerMemory = useComposerMemory(activeWs);
  const parentExecutor = useMemo<ExecutorId | null>(
    () => resolvePreviewParentExecutor({ executors: executorsRaw, composerMemory, workspaceId: activeWs }),
    [activeWs, composerMemory, executorsRaw],
  );

  const liveSuitePreview = useMemo(() => {
    if (!selectedPreviewSuite) return null;
    return computeLocalSuitePreview(
      selectedPreviewSuite,
      routing,
      executorsRaw as readonly ExecutorInfo[],
      parentExecutor,
      profilesRes.data,
    );
  }, [executorsRaw, parentExecutor, profilesRes.data, routing, selectedPreviewSuite]);

  const { fade: previewFade, onScroll: onPreviewScroll } = useHorizontalFade(previewBarRef, [allSuites.length]);

  const usedByArchetype = useMemo(() => {
    const map = new Map<RoleArchetype, Array<{ suiteName: string; roleName: string }>>();
    for (const arch of ROLE_ARCHETYPES) map.set(arch, []);

    const standaloneArchetypes = new Map<string, RoleArchetype>();
    for (const prof of profilesRes.data ?? []) {
      if (prof.archetype) standaloneArchetypes.set(prof.name, prof.archetype);
    }
    for (const entry of library) {
      if (entry.resource.kind === "profile" && entry.resource.archetype) {
        standaloneArchetypes.set(entry.resource.name, entry.resource.archetype);
      }
    }

    for (const suite of allSuites) {
      const seenRoles = new Set<string>();
      const explicitByRole = new Map<string, RoleArchetype | undefined>();
      for (const prof of suite.profiles) {
        explicitByRole.set(prof.name, prof.archetype);
      }
      const addRole = (roleName: string | undefined) => {
        if (!roleName || seenRoles.has(roleName)) return;
        seenRoles.add(roleName);
        const explicit = explicitByRole.get(roleName) ?? standaloneArchetypes.get(roleName);
        const arch = inferArchetype(roleName, explicit);
        map.get(arch)?.push({ suiteName: suite.name, roleName });
      };

      addRole(suite.orchestration.entryProfile);
      for (const prof of suite.profiles) addRole(prof.name);
      for (const req of suite.requiresProfiles ?? []) addRole(req);
      for (const rule of suite.orchestration.delegationRules) {
        addRole(rule.fromProfile);
        for (const target of rule.toProfiles) addRole(target);
      }
      for (const gate of suite.orchestration.acceptanceGates) {
        addRole(gate.requiredProfile);
      }
    }
    return map;
  }, [allSuites, library, profilesRes.data]);

  const saveRouting = async (nextRouting: CapabilityRoutingSettings, toastKey?: MessageKey) => {
    const ok = await mutation.perform({
      type: "library.settings.update",
      commandId: newCommandId(),
      settings: { ...settings, capabilityRouting: nextRouting },
    });
    if (ok && toastKey) {
      overlays.toast(t(toastKey), { kind: "ok" });
    }
    return ok;
  };

  const handleRecommend = async () => {
    if (!host.client.recommendCapabilityRouting || recommending || mutation.locked) return;
    const confirmed = await overlays.confirm({
      title: t("library.routing.recommendConfirmTitle"),
      body: t("library.routing.recommendConfirmBody"),
      ok: t("library.routing.recommendBtn"),
    });
    if (!confirmed) return;
    setRecommending(true);
    try {
      const res = await host.client.recommendCapabilityRouting();
      await saveRouting(res.recommended, "library.routing.recommendDone");
    } catch (err) {
      overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setRecommending(false);
    }
  };

  const handleReset = async () => {
    if (mutation.locked) return;
    const confirmed = await overlays.confirm({
      title: t("library.routing.resetBtn"),
      body: t("library.routing.resetConfirm"),
      ok: t("library.routing.resetBtn"),
      danger: true,
    });
    if (!confirmed) return;
    await saveRouting(
      {
        enabled: true,
        preferHeterogeneousReview: true,
        slots: {},
        suiteOverrides: {},
      },
      "library.routing.resetDone",
    );
  };

  const updateSlot = async (archetype: RoleArchetype, binding: CapabilitySlotBinding) => {
    const nextSlots = { ...routing.slots, [archetype]: binding };
    await saveRouting({ ...routing, slots: nextSlots }, "library.routing.saved");
  };

  const saveSuiteOverride = async (suiteName: string, roleName: string, binding: CapabilitySlotBinding | null) => {
    const prevForSuite = { ...(routing.suiteOverrides?.[suiteName] ?? {}) };
    if (binding && (binding.executor || binding.model || binding.effort)) {
      prevForSuite[roleName] = binding;
    } else {
      delete prevForSuite[roleName];
    }
    const nextOverrides = { ...(routing.suiteOverrides ?? {}) };
    if (Object.keys(prevForSuite).length > 0) {
      nextOverrides[suiteName] = prevForSuite;
    } else {
      delete nextOverrides[suiteName];
    }
    await saveRouting({ ...routing, suiteOverrides: nextOverrides }, "library.routing.saved");
  };

  const openSlotPicker = (anchor: HTMLElement, archetype: RoleArchetype, current: CapabilitySlotBinding) => {
    overlays.popover(
      anchor,
      (close) => (
        <SlotBindingPicker
          archetype={archetype}
          initial={current}
          executors={executors}
          onSave={(next) => updateSlot(archetype, next)}
          close={close}
        />
      ),
      { cls: "routing-pop-wrap", align: "start" },
    );
  };

  const openEditSuiteOverride = (
    anchor: HTMLElement,
    suiteName: string,
    roleName: string,
    current: CapabilitySlotBinding,
  ) => {
    const targetSuite = allSuites.find((s) => s.name === suiteName);
    const resolvedRole = targetSuite
      ? collectResolvedSuiteProfiles(targetSuite, profilesRes.data).find((p) => p.name === roleName)
      : profilesRes.data?.find((p) => p.name === roleName);
    const arch = inferArchetype(roleName, resolvedRole?.archetype);
    overlays.popover(
      anchor,
      (close) => (
        <SlotBindingPicker
          archetype={arch}
          titleOverride={`${suiteShortTitle(t, suiteName)} · ${profileDisplayTitle(t, roleName)}`}
          initial={current}
          executors={executors}
          onSave={(next) =>
            saveSuiteOverride(suiteName, roleName, next.executor || next.model || next.effort ? next : null)
          }
          close={close}
        />
      ),
      { cls: "routing-pop-wrap", align: "end" },
    );
  };

  const openAddSuiteOverride = (anchor: HTMLElement) => {
    if (allSuites.length === 0) return;
    overlays.popover(
      anchor,
      (close) => (
        <AddSuiteOverridePopover
          suites={allSuites}
          profileCatalog={profilesRes.data}
          existingOverrides={routing.suiteOverrides}
          executors={executors}
          onSave={(sName, rName, next) => saveSuiteOverride(sName, rName, next)}
          close={close}
        />
      ),
      { cls: "routing-pop-wrap", align: "end" },
    );
  };

  const focusSuite = (suiteName: string) => {
    api.ui.getState().set((s) => ({
      filter: { ...s.filter, "library:sec": "suites", "library:focusSuite": suiteName },
    }));
  };

  const activeOverrides = useMemo(() => {
    const list: Array<{ suiteName: string; roleName: string; binding: CapabilitySlotBinding }> = [];
    for (const [suiteName, roles] of Object.entries(routing.suiteOverrides ?? {})) {
      for (const [roleName, binding] of Object.entries(roles ?? {})) {
        list.push({ suiteName, roleName, binding });
      }
    }
    return list;
  }, [routing.suiteOverrides]);

  const precedenceSteps = useMemo(
    () =>
      t("library.routing.precedenceSteps")
        .split("→")
        .map((s) => s.trim())
        .filter(Boolean),
    [t],
  );

  const isPaused = !routing.enabled;

  return (
    <section className="doc library-page">
      <div className="head-row">
        <div className="lib-head-title-group">
          <h1>{title}</h1>
          {headerSwitch}
        </div>
        <div className="acts">
          <button
            type="button"
            className="btn ghost"
            disabled={mutation.locked || recommending}
            onClick={() => void handleReset()}
          >
            <Icon name="reset" cls="xs" />
            <span>{t("library.routing.resetBtn")}</span>
          </button>
          {host.client.recommendCapabilityRouting ? (
            <button
              type="button"
              className="btn primary"
              disabled={mutation.locked || recommending}
              onClick={() => void handleRecommend()}
            >
              {recommending ? <span className="spin" /> : <Icon name="sparkles" cls="xs" />}
              <span>{recommending ? t("library.routing.recommending") : t("library.routing.recommendBtn")}</span>
            </button>
          ) : null}
        </div>
      </div>

      <p className="routing-lead">{lead ?? t("library.routing.lead")}</p>

      <Disclosure variant="section" className="routing-precedence" summary={t("library.routing.precedenceTitle")}>
        <ol className="routing-precedence-flow">
          {precedenceSteps.map((stepText, idx) => (
            <li key={stepText} className="routing-precedence-step">
              <span className="routing-precedence-idx num">{idx + 1}</span>
              <span>{stepText}</span>
            </li>
          ))}
        </ol>
      </Disclosure>

      <LibraryError mutation={mutation} />

      {isPaused ? (
        <div className="routing-paused-banner" role="status">
          <Icon name="pause" cls="xs" />
          <span>{t("library.routing.pausedBanner")}</span>
        </div>
      ) : null}

      {readyCount <= 1 ? (
        <div className="routing-single-banner" role="status">
          <div className="lib-inline-title">
            <Icon name="info" cls="sm" />
            <span>{t("library.routing.singleAgentHint", { count: readyCount })}</span>
          </div>
          <button type="button" className="btn xs" onClick={() => api.openSettings("agents")}>
            <span>{t("library.routing.singleAgentCta")}</span>
            <Icon name="arrowR" cls="xs" />
          </button>
        </div>
      ) : null}

      <WizardToggleList cls="routing-global-toggles">
        <WizardToggleRow
          icon="sliders"
          title={t("library.routing.globalEnabled")}
          description={t("library.routing.globalEnabledDesc")}
          checked={routing.enabled}
          disabled={mutation.locked}
          onChange={(enabled) => void saveRouting({ ...routing, enabled }, "library.routing.saved")}
        />
        <WizardToggleRow
          icon="shield"
          title={t("library.routing.heteroTitle")}
          description={t("library.routing.heteroDesc")}
          checked={routing.preferHeterogeneousReview}
          disabled={mutation.locked || isPaused}
          onChange={(preferHeterogeneousReview) =>
            void saveRouting({ ...routing, preferHeterogeneousReview }, "library.routing.saved")
          }
        />
      </WizardToggleList>

      <div className={`routing-slot-grid${isPaused ? " is-paused" : ""}`}>
        {ROLE_ARCHETYPES.map((arch) => {
          const binding: CapabilitySlotBinding = routing.slots?.[arch] ?? DEFAULT_SLOT_BINDING;
          const execId = binding.executor ?? null;
          const execInfo = findOrderedExecutor(executors, execId);
          const ready = Boolean(execInfo?.ready);
          const usedBy = usedByArchetype.get(arch) ?? [];
          const refsExpanded = expandedRefs.has(arch);
          const visibleUsedBy = refsExpanded ? usedBy : usedBy.slice(0, 3);
          const hiddenRefCount = Math.max(0, usedBy.length - visibleUsedBy.length);

          return (
            <article
              key={arch}
              className={`routing-slot-card${execId ? " is-bound" : ""}`}
              data-archetype={arch}
              data-bound={execId ? "true" : undefined}
            >
              <div className="routing-slot-head">
                <span className="routing-slot-tile" data-archetype={arch}>
                  <Icon name={ARCHETYPE_ICON[arch]} cls="sm" />
                </span>
                <div className="routing-slot-title">
                  <strong>{t(`library.archetype.${arch}`)}</strong>
                  <small>{t(`library.archetype.${arch}.desc`)}</small>
                </div>
                {execId ? (
                  <span className={`orch-pill ${ready ? "is-ok" : "is-warn"}`}>
                    {ready ? t("library.routing.statusReady") : t("library.routing.statusUnavailable")}
                  </span>
                ) : null}
              </div>

              <button
                type="button"
                className="routing-slot-pick"
                disabled={mutation.locked || isPaused}
                aria-haspopup="dialog"
                onClick={(e) => openSlotPicker(e.currentTarget, arch, binding)}
              >
                <span className="routing-slot-pick-main">
                  {execId ? (
                    <>
                      <ExecLogo executor={execId} />
                      <span>{execInfo?.name ?? EXECUTOR_NAMES[execId] ?? execId}</span>
                    </>
                  ) : (
                    <>
                      <Icon name="reset" cls="xs" />
                      <span className="dim">{t("library.routing.followInherit")}</span>
                    </>
                  )}
                </span>
                <span className="routing-slot-meta">
                  {execId ? (
                    <span>
                      {binding.model ?? t("library.routing.followDefault")}
                      {binding.effort ? ` · ${binding.effort}` : ""}
                    </span>
                  ) : null}
                  <Icon name="down" cls="xs" />
                </span>
              </button>

              <div className="routing-slot-foot">
                {execId ? (
                  <div className="routing-slot-fallback">
                    <span className="dim">{t("library.routing.fallbackLabel")}</span>
                    <fieldset className="seg" aria-label={t("library.routing.fallbackLabel")}>
                      <button
                        type="button"
                        aria-pressed={binding.fallback !== "any-ready"}
                        className={binding.fallback !== "any-ready" ? "on" : undefined}
                        disabled={mutation.locked || isPaused}
                        onClick={() => void updateSlot(arch, { ...binding, fallback: "inherit" })}
                      >
                        {t("library.routing.fallbackInherit")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={binding.fallback === "any-ready"}
                        className={binding.fallback === "any-ready" ? "on" : undefined}
                        disabled={mutation.locked || isPaused}
                        onClick={() => void updateSlot(arch, { ...binding, fallback: "any-ready" })}
                      >
                        {t("library.routing.fallbackAnyReady")}
                      </button>
                    </fieldset>
                  </div>
                ) : null}

                <div className="routing-slot-roles">
                  <span className="dim">{t("library.routing.usedBy")}:</span>
                  {visibleUsedBy.length > 0 ? (
                    <>
                      {visibleUsedBy.map((item) => (
                        <button
                          key={`${item.suiteName}:${item.roleName}`}
                          type="button"
                          className="orch-chip is-btn routing-slot-role-chip"
                          onClick={() => focusSuite(item.suiteName)}
                        >
                          <span className="mono">{item.suiteName}</span>
                          <span className="dim">/ {item.roleName}</span>
                        </button>
                      ))}
                      {hiddenRefCount > 0 ? (
                        <button
                          type="button"
                          className="routing-slot-more-btn num"
                          onClick={() =>
                            setExpandedRefs((prev) => {
                              const next = new Set(prev);
                              next.add(arch);
                              return next;
                            })
                          }
                        >
                          {t("library.routing.moreRefs", { count: hiddenRefCount })}
                        </button>
                      ) : refsExpanded && usedBy.length > 3 ? (
                        <button
                          type="button"
                          className="routing-slot-more-btn"
                          onClick={() =>
                            setExpandedRefs((prev) => {
                              const next = new Set(prev);
                              next.delete(arch);
                              return next;
                            })
                          }
                        >
                          {t("library.routing.lessRefs")}
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <span className="dim">{t("library.routing.usedByEmpty")}</span>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {selectedPreviewSuite && liveSuitePreview ? (
        <section
          className={`routing-preview-card${isPaused ? " is-paused" : ""}`}
          aria-label={t("library.routing.previewTitle")}
        >
          <div className="routing-preview-head">
            <div className="routing-preview-copy">
              <strong>{t("library.routing.previewTitle")}</strong>
              <small>{t("library.routing.previewSub")}</small>
            </div>
            <button type="button" className="btn xs ghost" onClick={() => focusSuite(selectedPreviewSuite.name)}>
              <span>{t("library.suite.gallery.details")}</span>
              <Icon name="arrowR" cls="xs" />
            </button>
          </div>

          <div
            ref={previewBarRef}
            className="prof-filter-bar"
            data-fade-left={previewFade.left ? "true" : undefined}
            data-fade-right={previewFade.right ? "true" : undefined}
            onScroll={onPreviewScroll}
          >
            <div className="prof-filter-tabs" role="tablist" aria-label={t("library.routing.previewTitle")}>
              {allSuites.map((s) => {
                const active = selectedPreviewSuite.name === s.name;
                return (
                  <button
                    key={s.name}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    className={`prof-filter-pill${active ? " is-on" : ""}`}
                    onClick={() => setPreviewSuiteName(s.name)}
                  >
                    <span>{suiteShortTitle(t, s.name)}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="routing-preview-roles">
            {liveSuitePreview.roles.map((role) => {
              const arch = role.archetype ?? inferArchetype(role.role);
              const execInfo = findOrderedExecutor(executors, role.resolvedExecutor);
              const roleTitle = profileDisplayTitle(t, role.role);
              return (
                <div key={role.role} className="routing-preview-role" data-archetype={arch}>
                  <span className="routing-preview-role-head">
                    <span className="suite-flow-dot" data-archetype={arch} aria-hidden="true" />
                    <strong className="ell">{roleTitle}</strong>
                    {role.isEntry ? (
                      <span className="orch-pill is-run">{t("library.suite.detail.entryBadge")}</span>
                    ) : null}
                  </span>
                  <span className="routing-preview-role-exec">
                    {role.resolvedExecutor ? (
                      <>
                        <span className="orch-chip-logo">
                          <ExecLogo executor={role.resolvedExecutor} />
                        </span>
                        <span>{execInfo?.name ?? EXECUTOR_NAMES[role.resolvedExecutor] ?? role.resolvedExecutor}</span>
                      </>
                    ) : (
                      <span className="dim">{t("library.routing.statusNone")}</span>
                    )}
                    {role.resolvedModel ? <span className="dim mono">· {role.resolvedModel}</span> : null}
                  </span>
                  <span className="routing-preview-role-src">
                    <span
                      className={`orch-pill ${role.degradedReason ? "is-warn" : role.heterogeneousWith ? "is-ok" : "is-muted"}`}
                    >
                      {t(`library.routingSource.${role.routingSource}`)}
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

      <div className={`routing-overrides${isPaused ? " is-paused" : ""}`}>
        <div className="lib-subhead">
          <h2>{t("library.routing.suiteOverridesTitle")}</h2>
          <span className="orch-pill is-muted num">{activeOverrides.length}</span>
          <span className="sp" />
          <button
            type="button"
            className="btn xs"
            disabled={mutation.locked || isPaused || allSuites.length === 0}
            onClick={(e) => openAddSuiteOverride(e.currentTarget)}
          >
            <Icon name="plus" cls="xs" />
            <span>{t("library.routing.addOverride")}</span>
          </button>
        </div>
        {activeOverrides.length === 0 ? (
          <p className="dim">{t("library.routing.suiteOverridesEmpty")}</p>
        ) : (
          <ul className="library-rows routing-overrides-list">
            {activeOverrides.map(({ suiteName, roleName, binding }) => {
              const execId = binding.executor;
              const execInfo = findOrderedExecutor(executors, execId);
              return (
                <li key={`${suiteName}:${roleName}`} className="routing-override-row">
                  <div className="lib-flat-row">
                    <button type="button" className="orch-chip is-btn" onClick={() => focusSuite(suiteName)}>
                      <span>{suiteShortTitle(t, suiteName)}</span>
                      <span className="dim">/ {profileDisplayTitle(t, roleName)}</span>
                    </button>
                    <span className="routing-override-target">
                      {execId ? (
                        <>
                          <ExecLogo executor={execId} />
                          <span>{execInfo?.name ?? EXECUTOR_NAMES[execId] ?? execId}</span>
                        </>
                      ) : (
                        <span className="dim">{t("library.routing.followInherit")}</span>
                      )}
                      {binding.model || binding.effort ? (
                        <span className="orch-pill is-muted mono">
                          {[binding.model, binding.effort].filter(Boolean).join(" · ")}
                        </span>
                      ) : null}
                    </span>
                    <span className="sp" />
                    <div className="routing-override-acts">
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={mutation.locked || isPaused}
                        onClick={(e) => openEditSuiteOverride(e.currentTarget, suiteName, roleName, binding)}
                      >
                        <Icon name="edit" cls="xs" />
                        <span>{t("library.routing.editOverride")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn xs ghost"
                        disabled={mutation.locked}
                        onClick={() => void saveSuiteOverride(suiteName, roleName, null)}
                      >
                        {t("library.routing.suiteOverrideRemove")}
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
