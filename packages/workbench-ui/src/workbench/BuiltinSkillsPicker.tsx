import { useDeviceAccess } from "../device-management/access.ts";
import { openManagement } from "../device-management/DevicePanel.tsx";
// Built-in Ramulus capability skills controls:
// - New Agent tray trigger and a picker shared with the conversation Add menu.
// - Unified Tier-4 frosted-glass Popover (auto-upgraded to BottomSheet on mobile) with
//   a master toggle, categorized per-skill switches, global default persistence, and Library jump.
import "./new-agent-orchestration.css";
import { newCommandId } from "@ramulus/client";
import {
  BUILTIN_GENERAL_SKILL_SLUGS,
  type BuiltinSkillsPolicy,
  builtinSkillsPoliciesEqual,
  COMPANION_ROLE_SKILL_SLUGS,
  countEnabledBuiltinSkills,
  DEFAULT_LIBRARY_SETTINGS,
  isBuiltinSkillEnabled,
  normalizeBuiltinSkillsPolicy,
  type SkillPackage,
  toggleAllBuiltinSkillsInPolicy,
  toggleBuiltinSkillInPolicy,
} from "@ramulus/core";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { localizeBuiltinSkillMeta } from "../destinations/library/builtin-l10n.ts";
import { runCommand, useOptionalHostStore, useOptionalHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import { useListScrollFade } from "./use-list-scroll-fade.ts";

export type BuiltinSkillGroupId = "interactive" | "workflow" | "core";

export interface BuiltinSkillDisplayItem {
  name: string;
  group: BuiltinSkillGroupId;
  icon: IconName;
  description: string;
}

const COMPANION_ROLE_SET = new Set<string>(COMPANION_ROLE_SKILL_SLUGS);

const BUILTIN_SKILL_GROUP_BY_NAME: Readonly<Record<string, BuiltinSkillGroupId>> = {
  "ramulus-genui": "interactive",
  "ramulus-browser": "interactive",
  "ramulus-computer": "interactive",
  "ramulus-computer-live": "interactive",
  "ramulus-video-studio": "interactive",
  "ramulus-orchestration": "workflow",
  "ramulus-worktree": "workflow",
  "ramulus-spec": "workflow",
  "ramulus-plans": "workflow",
  "ramulus-workspace-ops": "core",
  "ramulus-history": "core",
  "ramulus-library": "core",
  "ramulus-settings": "core",
  "ramulus-core": "core",
  "ramulus-help": "core",
};

const BUILTIN_SKILL_ICON_BY_NAME: Readonly<Record<string, IconName>> = {
  "ramulus-genui": "design",
  "ramulus-browser": "globe",
  "ramulus-computer": "monitor",
  "ramulus-computer-live": "sparkles",
  "ramulus-video-studio": "film",
  "ramulus-orchestration": "suites",
  "ramulus-worktree": "branch",
  "ramulus-spec": "spec",
  "ramulus-plans": "calendarClock",
  "ramulus-workspace-ops": "term",
  "ramulus-history": "history",
  "ramulus-library": "puzzle",
  "ramulus-settings": "gear",
  "ramulus-core": "code",
  "ramulus-help": "info",
};

const GROUP_ORDER: readonly BuiltinSkillGroupId[] = ["interactive", "workflow", "core"];

export function builtinSkillIcon(name: string): IconName {
  return BUILTIN_SKILL_ICON_BY_NAME[name] ?? "puzzle";
}

export function resolveBuiltinSkillItems(
  skillsCatalog?: readonly SkillPackage[] | null | undefined,
): BuiltinSkillDisplayItem[] {
  const catalogByName = new Map<string, SkillPackage>();
  for (const sk of skillsCatalog ?? []) {
    if (sk.source === "builtin" && !COMPANION_ROLE_SET.has(sk.name)) {
      catalogByName.set(sk.name, sk);
    }
  }
  const seen = new Set<string>();
  const out: BuiltinSkillDisplayItem[] = [];
  for (const slug of BUILTIN_GENERAL_SKILL_SLUGS) {
    seen.add(slug);
    const pkg = catalogByName.get(slug);
    out.push({
      name: slug,
      group: BUILTIN_SKILL_GROUP_BY_NAME[slug] ?? "core",
      icon: builtinSkillIcon(slug),
      description: pkg?.description ?? "",
    });
  }
  for (const [name, pkg] of catalogByName) {
    if (seen.has(name)) continue;
    out.push({
      name,
      group: BUILTIN_SKILL_GROUP_BY_NAME[name] ?? "core",
      icon: builtinSkillIcon(name),
      description: pkg.description ?? "",
    });
  }
  return out;
}

export interface BuiltinSkillsPopoverProps {
  /** Current effective policy for this draft or conversation. */
  initialPolicy: BuiltinSkillsPolicy;
  /** Current Host global default policy (`librarySettings.builtinSkills`). */
  globalDefault: BuiltinSkillsPolicy;
  skillsCatalog?: readonly SkillPackage[] | null | undefined;
  disabled?: boolean;
  /** Called whenever the user toggles the master switch, an individual skill, or resets to global default. */
  onChange: (next: BuiltinSkillsPolicy) => void | Promise<string | null | void>;
  /** Optional explicit reset callback (e.g. clearing draft override back to inheriting live global default). */
  onResetToGlobal?: (() => void | Promise<string | null | void>) | undefined;
  /** Optional callback after saving current policy as Host global default. */
  onSavedAsGlobal?: ((saved: BuiltinSkillsPolicy) => void) | undefined;
  close: () => void;
}

export function BuiltinSkillsPopover(p: BuiltinSkillsPopoverProps) {
  const t = useT();
  const api = useShell();
  const rootRef = useRef<HTMLDivElement>(null);
  const isVirtualKb = useDeviceEnvironment().input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";
  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [isVirtualKb, isMobileTier]);

  const hostStore = useOptionalHostStore();
  const management = useDeviceAccess();
  const liveLibrarySettings = useOptionalHostTree((s) => s.librarySettings, undefined);
  const computerSettings = useOptionalHostTree((s) => s.computerSettings, undefined);
  const hostLiveDisabled = computerSettings?.live?.enabled === false;
  const effectiveGlobal = useMemo(
    () => normalizeBuiltinSkillsPolicy(liveLibrarySettings?.builtinSkills ?? p.globalDefault),
    [liveLibrarySettings?.builtinSkills, p.globalDefault],
  );

  const items = useMemo(() => resolveBuiltinSkillItems(p.skillsCatalog), [p.skillsCatalog]);
  const allNames = useMemo(() => items.map((item) => item.name), [items]);
  const grouped = useMemo(
    () =>
      GROUP_ORDER.map((group) => ({
        group,
        items: items.filter((item) => item.group === group),
      })).filter((g) => g.items.length > 0),
    [items],
  );

  const [policy, setPolicy] = useState<BuiltinSkillsPolicy>(() => normalizeBuiltinSkillsPolicy(p.initialPolicy));
  const [savingGlobal, setSavingGlobal] = useState(false);
  const [busy, setBusy] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const { fade, onScroll } = useListScrollFade(listRef, String(items.length));

  const enabledCount = useMemo(() => countEnabledBuiltinSkills(allNames, policy), [allNames, policy]);
  const totalCount = allNames.length;
  const masterOn = enabledCount > 0;
  const allOn = enabledCount === totalCount && totalCount > 0;
  const matchesGlobal = useMemo(
    () => builtinSkillsPoliciesEqual(policy, effectiveGlobal, allNames),
    [policy, effectiveGlobal, allNames],
  );

  const commitPolicy = useCallback(
    (nextRaw: BuiltinSkillsPolicy, haptic: "selection" | "light" = "selection") => {
      const next = normalizeBuiltinSkillsPolicy(nextRaw);
      const prev = policy;
      if (builtinSkillsPoliciesEqual(prev, next, allNames)) return;
      triggerHaptic(api.platform, api.ui, haptic);
      setPolicy(next);
      const res = p.onChange(next);
      if (res && typeof (res as Promise<unknown>).then === "function") {
        setBusy(true);
        void (res as Promise<string | null | void>).then(
          (err) => {
            setBusy(false);
            if (typeof err === "string" && err) setPolicy(prev);
          },
          () => {
            setBusy(false);
            setPolicy(prev);
          },
        );
      }
    },
    [allNames, api.platform, api.ui, p, policy],
  );

  const handleReset = () => {
    const prev = policy;
    triggerHaptic(api.platform, api.ui, "light");
    setPolicy(effectiveGlobal);
    const res = p.onResetToGlobal ? p.onResetToGlobal() : p.onChange(effectiveGlobal);
    if (res && typeof (res as Promise<unknown>).then === "function") {
      setBusy(true);
      void (res as Promise<string | null | void>).then(
        (err) => {
          setBusy(false);
          if (typeof err === "string" && err) setPolicy(prev);
        },
        () => {
          setBusy(false);
          setPolicy(prev);
        },
      );
    }
  };

  const handleSaveGlobalDefault = async () => {
    if (!hostStore || savingGlobal || p.disabled) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setSavingGlobal(true);
    try {
      const baseSettings = liveLibrarySettings ?? hostStore.getState().librarySettings ?? DEFAULT_LIBRARY_SETTINGS;
      const normalized = normalizeBuiltinSkillsPolicy(policy);
      if (management.remote) {
        openManagement(api, {
          task: { kind: "defaults", expected: baseSettings.builtinSkills, value: normalized },
          saved: () => p.onSavedAsGlobal?.(normalized),
        });
        return;
      }
      const res = await runCommand(
        hostStore,
        "library.settings.update",
        { settings: { ...baseSettings, builtinSkills: normalized } },
        newCommandId(),
      );
      if (res.error) {
        api.overlays.toast(res.error, { kind: "err" });
        return;
      }
      p.onSavedAsGlobal?.(normalized);
      api.overlays.toast(t("draft.builtins.setDefaultToast"), { kind: "ok" });
    } finally {
      setSavingGlobal(false);
    }
  };

  const openLibraryBuiltins = () => {
    p.close();
    api.ui.getState().set((s) => ({
      filter: {
        ...s.filter,
        "library:sec": "skills",
        "library:openBuiltins": "1",
      },
    }));
    api.go("library");
  };

  const controlsDisabled = Boolean(p.disabled || busy);

  return (
    <div ref={rootRef} className="builtin-pop" tabIndex={-1} data-busy={busy ? "true" : undefined}>
      {/* Concentric Master Switch Header */}
      <div className={`builtin-pop-head${masterOn ? "" : " is-off"}`}>
        <span className="builtin-pop-head-ic" aria-hidden="true">
          <Icon name="puzzle" cls="sm" />
        </span>
        <div className="builtin-pop-head-copy">
          <div className="builtin-pop-head-title">
            <strong>{t("draft.builtins.title")}</strong>
            <span className={`builtin-pop-badge num${!masterOn ? " is-off" : !allOn ? " is-partial" : ""}`}>
              {masterOn ? `${enabledCount}/${totalCount}` : t("draft.builtins.offShort")}
            </span>
          </div>
          <span className="builtin-pop-head-sub">
            {matchesGlobal ? t("draft.builtins.scopeDefault") : t("draft.builtins.scopeOverride")}
          </span>
        </div>
        <div className="builtin-pop-head-right">
          {masterOn && !allOn ? (
            <button
              type="button"
              className="builtin-enable-all"
              disabled={controlsDisabled}
              onClick={() => commitPolicy(toggleAllBuiltinSkillsInPolicy(true), "selection")}
            >
              {t("draft.builtins.enableAll")}
            </button>
          ) : null}
          <button
            type="button"
            role="switch"
            aria-checked={masterOn}
            aria-label={t("draft.builtins.masterAria")}
            className="switch builtin-master-switch"
            disabled={controlsDisabled}
            onClick={() => commitPolicy(toggleAllBuiltinSkillsInPolicy(!masterOn), "selection")}
          />
        </div>
      </div>

      <div
        ref={listRef}
        className="builtin-pop-list"
        data-fade-top={fade.top ? "true" : "false"}
        data-fade-bottom={fade.bottom ? "true" : "false"}
        onScroll={onScroll}
      >
        {grouped.map(({ group, items: groupItems }) => (
          <div key={group} className="builtin-grp">
            <div className="builtin-grp-lbl">{t(`draft.builtins.group.${group}`)}</div>
            <div className="builtin-grp-card">
              {groupItems.map((item) => {
                const isOn = isBuiltinSkillEnabled(item.name, policy);
                const loc = localizeBuiltinSkillMeta(
                  { name: item.name, source: "builtin", description: item.description },
                  t,
                );
                const showLiveOffHint = item.name === "ramulus-computer-live" && hostLiveDisabled;
                return (
                  <Fragment key={item.name}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isOn}
                      disabled={controlsDisabled}
                      data-builtin-toggle={item.name}
                      className={`builtin-row${isOn ? " is-on" : " is-off"}`}
                      onClick={() =>
                        commitPolicy(toggleBuiltinSkillInPolicy(policy, item.name, !isOn, allNames), "selection")
                      }
                    >
                      <span className="builtin-row-ic" aria-hidden="true">
                        <Icon name={item.icon} cls="xs" />
                      </span>
                      <span className="builtin-row-copy">
                        <span className="builtin-row-head">
                          <span className="builtin-row-title ell">{loc.title}</span>
                          <span className="builtin-row-slug mono ell">{item.name}</span>
                        </span>
                        <span className="builtin-row-desc ell">{loc.description}</span>
                      </span>
                      <span className="builtin-row-switch" aria-hidden="true" />
                    </button>
                    {showLiveOffHint ? (
                      <div
                        className="builtin-row-sub"
                        style={{
                          display: "flex",
                          alignItems: "center",
                          flexWrap: "wrap",
                          gap: "8px",
                          padding: "4px 10px 6px 43px",
                          borderTop: "1px solid color-mix(in oklab, var(--hairline) 45%, transparent)",
                        }}
                      >
                        <span className="builtin-pop-badge is-off" data-live-disabled-hint="true">
                          {t("draft.builtins.liveDisabledHint")}
                        </span>
                        <button
                          type="button"
                          className="orch-foot-link"
                          onClick={() => {
                            p.close();
                            api.openSettings?.("computer", "computer.settings.live");
                          }}
                        >
                          <Icon name="sliders" cls="xs" />
                          <span>{t("draft.builtins.openComputerSettings")}</span>
                        </button>
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Unified Footer (mirrors SessionOrchStudio rhythm) */}
      <div className="orch-studio-foot builtin-pop-foot">
        <div className="orch-studio-foot-left">
          <button type="button" className="orch-foot-link" onClick={openLibraryBuiltins}>
            <Icon name="puzzle" cls="xs" />
            <span>{t("draft.builtins.manageLibrary")}</span>
          </button>
        </div>
        <div className="orch-studio-foot-right">
          {!matchesGlobal ? (
            <>
              <button
                type="button"
                className="orch-foot-icon"
                disabled={controlsDisabled}
                aria-label={t("draft.builtins.resetDefault")}
                data-tip={t("draft.builtins.resetDefault")}
                onClick={handleReset}
              >
                <Icon name="reset" cls="xs" />
              </button>
              {management.remote && !management.trust?.domains.includes("defaults") ? (
                <button className="builtin-foot-default" type="button" onClick={() => openManagement(api)}>
                  {t("management.access")}
                </button>
              ) : hostStore ? (
                <button
                  type="button"
                  className="builtin-foot-default"
                  disabled={controlsDisabled || savingGlobal}
                  onClick={() => void handleSaveGlobalDefault()}
                >
                  {savingGlobal ? <span className="spin" /> : null}
                  <span>{t("draft.builtins.setDefault")}</span>
                </button>
              ) : null}
            </>
          ) : null}
          <button type="button" className="orch-foot-done" onClick={p.close}>
            {t("draft.orch.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ── NewAgent Bottom Tray Capsule Trigger ─────────────────────────────────── */

export interface DraftBuiltinSkillsChipProps {
  /** Effective policy for this draft (`draftOverride ?? globalDefault`). */
  policy: BuiltinSkillsPolicy;
  /** Host global default policy (`librarySettings.builtinSkills`). */
  globalDefault: BuiltinSkillsPolicy;
  skillsCatalog?: readonly SkillPackage[] | null | undefined;
  disabled?: boolean;
  onChange: (next: BuiltinSkillsPolicy) => void;
  onResetToGlobal?: () => void;
  onSavedAsGlobal?: (saved: BuiltinSkillsPolicy) => void;
}

export function DraftBuiltinSkillsChip(p: DraftBuiltinSkillsChipProps) {
  const api = useShell();
  const t = useT();
  const [open, setOpen] = useState(false);

  const latestRef = useRef(p);
  latestRef.current = p;

  const items = useMemo(() => resolveBuiltinSkillItems(p.skillsCatalog), [p.skillsCatalog]);
  const allNames = useMemo(() => items.map((i) => i.name), [items]);
  const total = allNames.length;
  const enabled = useMemo(() => countEnabledBuiltinSkills(allNames, p.policy), [allNames, p.policy]);
  const isAllOff = enabled === 0;
  const isPartial = enabled > 0 && enabled < total;

  const tip = isAllOff
    ? t("draft.builtins.tipOff")
    : isPartial
      ? t("draft.builtins.tipPartial", { enabled, total })
      : t("draft.builtins.tipAll", { total });

  const openPopover = (anchor: HTMLElement) => {
    if (p.disabled) return;
    triggerHaptic(api.platform, api.ui, "selection");
    setOpen(true);
    const cur = latestRef.current;
    api.overlays.popover(
      anchor,
      (close) => (
        <BuiltinSkillsPopover
          initialPolicy={cur.policy}
          globalDefault={cur.globalDefault}
          skillsCatalog={cur.skillsCatalog}
          disabled={Boolean(cur.disabled)}
          onChange={(next) => latestRef.current.onChange(next)}
          onResetToGlobal={cur.onResetToGlobal ? () => latestRef.current.onResetToGlobal?.() : undefined}
          onSavedAsGlobal={cur.onSavedAsGlobal ? (saved) => latestRef.current.onSavedAsGlobal?.(saved) : undefined}
          close={close}
        />
      ),
      {
        side: "top",
        align: "start",
        cls: "orch-pop builtin-skills-pop",
        role: "dialog",
        focus: false,
        lockX: true,
        onClose: () => setOpen(false),
      },
    );
  };

  return (
    <button
      type="button"
      className={`new-orch-aux is-builtins${isAllOff ? " is-off" : isPartial ? " is-active" : ""}`}
      disabled={Boolean(p.disabled)}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-label={t("draft.builtins.aria", { enabled, total })}
      data-tip={tip}
      data-act="draft-builtins"
      onClick={(e) => openPopover(e.currentTarget)}
    >
      <Icon name="puzzle" cls="xs" />
      <span className="tray-lbl-full">{t(isAllOff ? "draft.builtins.off" : "draft.builtins.label")}</span>
      <span className="tray-lbl-short">{t(isAllOff ? "draft.builtins.offShort" : "draft.builtins.short")}</span>
      {isPartial ? (
        <span className="orch-dock-count num">
          {enabled}/{total}
        </span>
      ) : null}
      <Icon name="down" cls="xs orch-chip-chev" />
    </button>
  );
}
