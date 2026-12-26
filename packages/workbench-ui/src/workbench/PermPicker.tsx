// Composer permission mode picker: concentric Tier-4 frosted-glass popover matching AgentPicker
// and DraftOrchPickers, with tonal mode cards, immediate-effect live badge, pending-approval cue,
// full keyboard navigation, and a compact workspace-default + Settings footer.
import type { PermissionMode, PermissionPrefs } from "@ramulus/core";
import { type RefObject, useEffect, useMemo, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { triggerHaptic, useDeviceEnvironment } from "../shell/environment.ts";
import type { ResolvedPermission } from "../state/permissions.ts";
import { usePickerCursor } from "../ui/use-picker-cursor.ts";
import { WizardOptionCard, WizardOptionGroup } from "../ui/Wizard.tsx";
import { type ComposerGates, PERMISSION_MODES, permissionDescription } from "./model/composer.ts";

export const PERM_ICON: Record<PermissionMode, IconName> = {
  "read-only": "read",
  ask: "lock",
  auto: "checks",
  full: "unlock",
};

type PermTone = "readonly" | "calm" | "accent" | "elevated";

const PERM_TONE: Record<PermissionMode, PermTone> = {
  "read-only": "readonly",
  ask: "calm",
  auto: "accent",
  full: "elevated",
};

export interface PermChipProps {
  btnRef?: RefObject<HTMLButtonElement | null>;
  gates: ComposerGates;
  perm: PermissionMode;
  resolved: ResolvedPermission | null;
  permPrefs?: PermissionPrefs | undefined;
  workspaceId?: string | undefined;
  /** True for an existing conversation where changes apply live to the active session. */
  isConversation?: boolean;
  /** Pending approval card count in the active conversation. */
  pendingApprovals?: number;
  /** True while a live configure request is in flight. */
  busy?: boolean;
  showMemoryActions: boolean;
  confirmFull: () => Promise<boolean>;
  onPick: (m: PermissionMode) => void;
  onSaveWorkspaceDefault?: (() => void) | undefined;
  onForgetWorkspaceMemory?: (() => void) | undefined;
  /** Optional reset action for surfaces that can inherit a Host/global default (e.g. Companion). */
  onResetToDefault?: (() => void) | undefined;
  resetToDefaultLabel?: string | undefined;
}

/** Shared 4-card 2×2 radio selector (`read-only` / `ask` / `auto` / `full`) reused across Settings › Permissions & Companion Settings. */
export function PermissionModeCards({
  value,
  label,
  disabled = false,
  supportedModes,
  onSelect,
}: {
  value: PermissionMode;
  label: string;
  disabled?: boolean;
  supportedModes?: readonly PermissionMode[] | undefined;
  onSelect: (mode: PermissionMode) => void;
}) {
  const t = useT();
  return (
    <WizardOptionGroup mode="radio" layout="grid" cls="perm-mode-grid" label={label}>
      {PERMISSION_MODES.map((mode) => (
        <WizardOptionCard
          key={mode}
          mode="radio"
          compact
          disabled={disabled || (supportedModes !== undefined && !supportedModes.includes(mode))}
          icon={PERM_ICON[mode]}
          title={t(`perm.${mode}`)}
          description={
            supportedModes !== undefined && !supportedModes.includes(mode)
              ? t("composer.perm.unsupported")
              : t(`perm.${mode}.desc`)
          }
          badge={mode === "full" ? t("set.perm.elevatedBadge") : undefined}
          selected={value === mode}
          onSelect={() => {
            if (!disabled) onSelect(mode);
          }}
        />
      ))}
    </WizardOptionGroup>
  );
}

function resolveSourceNote(t: ReturnType<typeof useT>, resolved: ResolvedPermission | null): string | null {
  if (!resolved) return null;
  if (resolved.clampedByExecutor) return t("perm.source.clamped");
  if (resolved.source === "workspace_memory") return t("perm.source.workspace");
  if (resolved.source === "global_memory") return t("perm.source.globalMemory");
  if (resolved.source === "executor_override") return t("perm.source.executor");
  return null;
}

export function PermChip(p: PermChipProps) {
  const api = useShell();
  const t = useT();
  const label = t(`perm.${p.perm}`);
  const sourceNote = resolveSourceNote(t, p.resolved);
  const tip = p.isConversation
    ? `${t("perm.tip", { label })} · ${t("perm.liveBadge")}`
    : sourceNote
      ? `${t("perm.tip", { label })} · ${sourceNote}`
      : t("perm.tip", { label });

  const latestRef = useRef(p);
  latestRef.current = p;

  return (
    <button
      ref={p.btnRef}
      type="button"
      className={`chip icon perm-chip${p.perm === "full" ? " perm-full" : ""}`}
      data-perm={p.perm}
      data-tone={PERM_TONE[p.perm]}
      data-busy={p.busy ? "true" : undefined}
      aria-haspopup="menu"
      aria-busy={p.busy || undefined}
      data-tip={tip}
      aria-label={t("perm.aria", { label })}
      onClick={(e) => {
        const cur = latestRef.current;
        api.overlays.popover(e.currentTarget, (close) => <PermPickerPopover {...cur} close={close} />, {
          side: "top",
          align: "start",
          cls: "perm-picker",
          role: "menu",
          focus: false,
        });
      }}
    >
      <Icon name={PERM_ICON[p.perm]} />
    </button>
  );
}

function PermPickerPopover(p: PermChipProps & { close: () => void }) {
  const api = useShell();
  const t = useT();
  const env = useDeviceEnvironment();
  const isVirtualKb = env.input.keyboardMode === "virtual";
  const isMobileTier = useFormTier() === "mobile";

  const rootRef = useRef<HTMLDivElement>(null);
  const wsMemory = p.workspaceId && p.permPrefs ? p.permPrefs.byWorkspace[p.workspaceId] : undefined;
  const sourceNote = resolveSourceNote(t, p.resolved);
  const pendingCount = p.pendingApprovals ?? 0;

  const rows = useMemo(
    () =>
      PERMISSION_MODES.map((mode) => {
        const gate = p.gates.permission[mode];
        const disabled = !gate.enabled;
        return {
          mode,
          tone: PERM_TONE[mode],
          checked: p.perm === mode,
          disabled,
          label: t(`perm.${mode}`),
          desc: disabled
            ? t(gate.reason ?? "composer.perm.unsupported")
            : t(permissionDescription(mode, p.gates.readOnlyEnforcement)),
          isWorkspaceDefault: Boolean(p.showMemoryActions && wsMemory?.mode === mode),
        };
      }),
    [p.gates.permission, p.gates.readOnlyEnforcement, p.perm, p.showMemoryActions, t, wsMemory?.mode],
  );

  const defaultFocusIdx = useMemo(() => {
    const checkedIdx = rows.findIndex((r) => r.checked && !r.disabled);
    if (checkedIdx >= 0) return checkedIdx;
    return rows.findIndex((r) => !r.disabled);
  }, [rows]);

  const [focusIdx, setFocusIdx] = usePickerCursor(defaultFocusIdx, -1);

  useEffect(() => {
    if (isVirtualKb || isMobileTier) return;
    rootRef.current?.focus({ preventScroll: true });
  }, [isVirtualKb, isMobileTier]);

  const pickMode = (mode: PermissionMode) => {
    if (!p.gates.permission[mode].enabled) return;
    triggerHaptic(api.platform, api.ui, mode === "full" ? "warning" : "selection");
    p.close();
    if (mode === p.perm) return;
    if (mode !== "full") {
      p.onPick(mode);
      return;
    }
    void p.confirmFull().then((ok) => {
      if (ok) p.onPick("full");
    });
  };
  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return;
      const root = rootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) return;
      const enabledIndices = rows.flatMap((r, i) => (r.disabled ? [] : [i]));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (enabledIndices.length === 0) return;
        e.preventDefault();
        const curPos = enabledIndices.indexOf(focusIdx);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextPos =
          curPos < 0
            ? delta > 0
              ? 0
              : enabledIndices.length - 1
            : (curPos + delta + enabledIndices.length) % enabledIndices.length;
        const nextIdx = enabledIndices[nextPos];
        if (nextIdx !== undefined) setFocusIdx(nextIdx);
      } else if (e.key === "Home") {
        const first = enabledIndices[0];
        if (first !== undefined) {
          e.preventDefault();
          setFocusIdx(first);
        }
      } else if (e.key === "End") {
        const last = enabledIndices[enabledIndices.length - 1];
        if (last !== undefined) {
          e.preventDefault();
          setFocusIdx(last);
        }
      } else if (e.key === "Enter" || e.key === " ") {
        if (e.target instanceof HTMLButtonElement && !e.target.classList.contains("pp-row")) return;
        const row = rows[focusIdx];
        if (row && !row.disabled) {
          e.preventDefault();
          pickModeRef.current(row.mode);
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [rows, focusIdx, setFocusIdx]);

  const showPendingHint =
    Boolean(p.isConversation) && pendingCount > 0 && p.perm !== "full" && p.gates.permission.full.enabled;
  const savedForWorkspace = Boolean(wsMemory && wsMemory.mode === p.perm);
  const currentLabel = t(`perm.${p.perm}`);

  return (
    <div ref={rootRef} className="pp-view" tabIndex={-1}>
      <div className="pp-head">
        <h3>{t("perm.pickerTitle")}</h3>
        {p.isConversation ? (
          <span className="pp-badge is-live">
            <span className="pp-live-dot" aria-hidden="true" />
            <span>{t("perm.liveBadge")}</span>
          </span>
        ) : sourceNote ? (
          <span className="pp-badge">{sourceNote}</span>
        ) : (
          <span className="pp-badge">{t("perm.draftBadge")}</span>
        )}
      </div>

      <div className="pp-list">
        {rows.map((row, idx) => {
          const highlighted = idx === focusIdx && !row.disabled;
          return (
            <button
              key={row.mode}
              type="button"
              className="mi opt pp-row"
              role="menuitemradio"
              aria-checked={row.checked}
              aria-disabled={row.disabled ? true : undefined}
              data-perm={row.mode}
              data-tone={row.tone}
              data-active={highlighted ? "true" : undefined}
              title={row.disabled ? row.desc : undefined}
              onPointerMove={(e) => {
                if (e.pointerType === "mouse" && !row.disabled && idx !== focusIdx) setFocusIdx(idx);
              }}
              onClick={() => pickMode(row.mode)}
            >
              <span className={`pp-tile${row.checked ? " is-checked" : ""}`} data-tone={row.tone} aria-hidden="true">
                <Icon name={PERM_ICON[row.mode]} cls="sm" />
              </span>
              <span className="ot pp-main">
                <span className="pp-row-top">
                  <b>{row.label}</b>
                  {row.isWorkspaceDefault ? <span className="pp-pill">{t("perm.workspaceDefaultTag")}</span> : null}
                </span>
                <small className="pp-desc">{row.desc}</small>
              </span>
              <span className="pp-check-slot" aria-hidden={!row.checked || undefined}>
                <Icon name="check" cls="sm ck" />
              </span>
            </button>
          );
        })}
      </div>

      {showPendingHint ? (
        <div className="pp-note" data-tone="elevated">
          <Icon name="info" cls="xs" />
          <span>{pendingCount > 1 ? t("perm.pendingHint", { count: pendingCount }) : t("perm.pendingHintSingle")}</span>
        </div>
      ) : null}

      <div className="pp-foot">
        {p.showMemoryActions && p.workspaceId ? (
          savedForWorkspace ? (
            <button
              type="button"
              className="pp-foot-btn"
              role="menuitem"
              data-tip={t("perm.menu.workspaceSavedTip")}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                p.close();
                p.onForgetWorkspaceMemory?.();
              }}
            >
              <Icon name="reset" cls="xs" />
              <span className="grow ell">{t("perm.menu.forgetWorkspace")}</span>
            </button>
          ) : (
            <button
              type="button"
              className="pp-foot-btn"
              role="menuitem"
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                p.close();
                p.onSaveWorkspaceDefault?.();
              }}
            >
              <Icon name="pin" cls="xs" />
              <span className="grow ell">{t("perm.menu.saveWorkspace")}</span>
              <span className="pp-foot-pill">{currentLabel}</span>
            </button>
          )
        ) : p.onResetToDefault && p.resetToDefaultLabel ? (
          <button
            type="button"
            className="pp-foot-btn"
            role="menuitem"
            onClick={() => {
              triggerHaptic(api.platform, api.ui, "selection");
              p.close();
              p.onResetToDefault?.();
            }}
          >
            <Icon name="reset" cls="xs" />
            <span className="grow ell">{p.resetToDefaultLabel}</span>
          </button>
        ) : null}
        <button
          type="button"
          className="pp-foot-btn"
          role="menuitem"
          onClick={() => {
            triggerHaptic(api.platform, api.ui, "selection");
            p.close();
            api.openSettings("permissions");
          }}
        >
          <Icon name="shield" cls="xs" />
          <span className="grow ell">{t("perm.menu.openSettings")}</span>
          <Icon name="chev" cls="xs pp-foot-chev" />
        </button>
      </div>
    </div>
  );
}
