import { type PreferenceOperation, preferenceIndex, type SettingsReply } from "@ramulus/core";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { SETTING_ITEMS } from "../settings/registry.ts";
import type { ShellApi } from "../shell/api.ts";
import { getInputModality } from "../shell/environment.ts";
import {
  CUSTOM_THEME_MAX_COUNT,
  createCustomThemeFromPalette,
  decodeCustomThemeCode,
  encodeCustomThemeCode,
  sanitizeCustomThemePreset,
} from "../state/custom-themes.ts";
import {
  defaultChords,
  effectiveChords,
  effectiveTerminalAllowIds,
  findShortcutConflicts,
  normalizeChord,
  reservedChordKind,
  resetShortcut,
  SHORTCUTS,
  setShortcutChords,
  TERMINAL_ALLOWLIST_CANDIDATES,
  toggleTerminalAllowId,
} from "../state/shortcuts.ts";
import {
  applyTypographyPresetToPrefs,
  type Prefs,
  sanitizeRailPrefs,
  sanitizeSidebarOrderPrefs,
} from "../state/ui-store.ts";
import { typographyChanges } from "./setting-values.ts";

export function preferenceOperation(
  api: ShellApi,
  prefs: Prefs,
  op: PreferenceOperation,
): { reply: SettingsReply; next?: Prefs; open?: () => void } {
  const invalid = { reply: { result: "invalid_setting" as const } };
  const draft = { ...prefs };
  const themes = prefs.customThemes;
  switch (op.kind) {
    case "rail": {
      const rail = sanitizeRailPrefs({
        ...prefs.rail,
        ...(op.hidden ? { hidden: op.hidden } : {}),
        ...(op.order ? { order: op.order } : {}),
      });
      if (
        (op.order && JSON.stringify(op.order) !== JSON.stringify(rail.order)) ||
        (op.hidden && JSON.stringify(op.hidden) !== JSON.stringify(rail.hidden))
      )
        return invalid;
      const resources = rail.order.map((id) => ({
        id,
        label: id,
        value: rail.hidden.includes(id) ? "hidden" : "visible",
      }));
      if (!op.hidden && !op.order) return { reply: { result: "read", resources } };
      return {
        reply: { result: JSON.stringify(rail) === JSON.stringify(prefs.rail) ? "unchanged" : "preview", resources },
        next: { ...draft, rail },
      };
    }
    case "open": {
      const touch = document.documentElement.dataset.formFactor !== "desktop";
      const virtual = getInputModality().keyboardMode === "virtual";
      if (op.item.startsWith("keys:")) {
        const def = SHORTCUTS.find((d) => d.id === op.item.slice(5));
        if (virtual || !def || (def.id === "new-window" && !api.platform.desktop?.windows))
          return { reply: { result: "unsupported" } };
        return {
          reply: { result: "preview", resources: [{ id: op.item, label: api.t(def.label) }] },
          open: () => api.openSettings("keys", `keys.${def.id}`),
        };
      }
      if (op.item.startsWith("agent:")) {
        const exec = api.host.getState().executors.find((e) => e.id === op.item.slice(6));
        if (!exec) return { reply: { result: "unsupported" } };
        return {
          reply: { result: "preview", resources: [{ id: op.item, label: exec.name }] },
          open: () => api.openSettings("agents", `agents.${exec.id}`),
        };
      }
      const item = SETTING_ITEMS.find((i) => i.id === (preferenceIndex.get(op.item)?.item ?? op.item));
      if (
        !item ||
        (item.platforms && !item.platforms.includes(api.platform.kind)) ||
        (item.requiresSystemPermissions && !api.platform.systemPermissions) ||
        (item.desktopOnly && touch) ||
        (item.touchOnly && !touch) ||
        (item.hideOnVirtualKb && virtual) ||
        (item.hideOnRemoteOnly && isRemoteOnlyPlatform(api.platform))
      )
        return { reply: { result: "unsupported" } };
      return {
        reply: { result: "preview", resources: [{ id: item.id, label: api.t(item.label) }] },
        open: () => api.openSettings(item.page, item.anchor ?? item.label),
      };
    }
    case "theme-export": {
      const preset = themes.find((t) => t.id === op.id);
      if (!preset) return invalid;
      return { reply: { result: "read", exportCode: encodeCustomThemeCode(preset) } };
    }
    case "theme-create": {
      if (themes.length >= CUSTOM_THEME_MAX_COUNT || themes.some((t) => t.name === op.name)) return invalid;
      const preset = sanitizeCustomThemePreset(createCustomThemeFromPalette(op.palette, op.name));
      if (!preset || preset.name !== op.name) return invalid;
      draft.customThemes = [...themes, preset];
      break;
    }
    case "theme-replace": {
      const old = themes.find((t) => t.id === op.id);
      const incoming = decodeCustomThemeCode(op.code);
      if (!old || !incoming) return invalid;
      const replacement = { ...incoming, id: old.id, name: old.name, updatedAt: Date.now() };
      draft.customThemes = themes.map((t) => (t === old ? replacement : t));
      break;
    }
    case "themes": {
      return {
        reply: {
          result: "read",
          resources: themes.map((t) => ({
            id: t.id,
            label: t.name,
            value: [prefs.customThemeId === t.id ? "light" : "", prefs.darkCustomThemeId === t.id ? "dark" : ""]
              .filter(Boolean)
              .join(","),
          })),
        },
      };
    }
    case "import": {
      const theme = decodeCustomThemeCode(op.code);
      if (!theme || themes.length >= CUSTOM_THEME_MAX_COUNT || themes.some((t) => t.name === theme.name))
        return invalid;
      draft.customThemes = [...themes, theme];
      break;
    }
    case "rename":
    case "remove":
    case "activate": {
      const found = themes.find((t) => t.id === op.id);
      if (!found) return invalid;
      if (op.kind === "activate") {
        if (op.slot === "dark") {
          draft.darkTheme ??= prefs.theme;
          draft.darkCustomThemeId = found.id;
        } else draft.customThemeId = found.id;
      } else if (op.kind === "remove") {
        if (prefs.customThemeId === op.id || prefs.darkCustomThemeId === op.id)
          return { reply: { result: "command_conflict" } };
        draft.customThemes = themes.filter((t) => t.id !== op.id);
      } else {
        if (themes.some((t) => t.name === op.name && t.id !== op.id)) return invalid;
        const update = sanitizeCustomThemePreset({ ...found, name: op.name, updatedAt: Date.now() });
        if (!update) return invalid;
        draft.customThemes = themes.map((t) => (t.id === op.id ? update : t));
      }
      break;
    }
    case "typography": {
      const next = applyTypographyPresetToPrefs(prefs, op.preset);
      const changes = typographyChanges(prefs, next);
      return { reply: { result: changes?.length ? "preview" : "unchanged", changes }, next };
    }
    case "sidebar": {
      const { collection, parent, order } = op;
      if ((collection === "projects") === !!parent) return invalid;
      const host = api.host.getState();
      const rows =
        collection === "projects"
          ? host.projects.map((p) => ({ id: p.id, label: p.name }))
          : collection === "workspaces"
            ? host.workspaces.filter((w) => w.projectId === parent).map((w) => ({ id: w.id, label: w.name }))
            : host.agents
                .filter((a) => parent === (a.parentId ? `a:${a.parentId}` : `w:${a.workspaceId}`))
                .map((a) => ({ id: a.id, label: a.title }));
      const ref = parent ?? "";
      const previous =
        collection === "projects" ? prefs.sidebarOrder.projects : (prefs.sidebarOrder[collection][ref] ?? []);
      const ids = new Set(rows.map((r) => r.id));
      if (order && (new Set(order).size !== order.length || order.some((id) => !ids.has(id)))) return invalid;
      const nextOrder = order ?? previous;
      const rank = new Map(nextOrder.map((id, i) => [id, i]));
      const resources = rows
        .sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity))
        .slice(0, 256)
        .map((r) => ({ ...r, label: r.label.slice(0, 100) }));
      if (!order) return { reply: { result: "read", resources } };
      const sidebarOrder = sanitizeSidebarOrderPrefs({
        ...prefs.sidebarOrder,
        [collection]: collection === "projects" ? order : { ...prefs.sidebarOrder[collection], [ref]: order },
      });
      if (
        JSON.stringify((collection === "projects" ? sidebarOrder.projects : sidebarOrder[collection][ref]) ?? []) !==
        JSON.stringify(order)
      )
        return invalid;
      return {
        reply: { result: JSON.stringify(previous) === JSON.stringify(order) ? "unchanged" : "preview", resources },
        next: { ...draft, sidebarOrder },
      };
    }
    case "terminal-keys": {
      const before = effectiveTerminalAllowIds(prefs.shortcuts);
      const requested = op.allow === null ? effectiveTerminalAllowIds() : op.allow;
      if (
        requested &&
        (new Set(requested).size !== requested.length ||
          requested.some((id) => !TERMINAL_ALLOWLIST_CANDIDATES.some((c) => c === id)))
      )
        return invalid;
      let shortcuts = prefs.shortcuts;
      if (requested) {
        for (const id of TERMINAL_ALLOWLIST_CANDIDATES)
          if (before.includes(id) !== requested.includes(id)) shortcuts = toggleTerminalAllowId(shortcuts, id);
      }
      const allow = effectiveTerminalAllowIds(shortcuts);
      const resources = TERMINAL_ALLOWLIST_CANDIDATES.map((id) => ({
        id,
        label: id,
        value: String(allow.includes(id)),
        default: String(effectiveTerminalAllowIds().includes(id)),
      }));
      if (!requested) return { reply: { result: "read", resources } };
      return {
        reply: { result: shortcuts === prefs.shortcuts ? "unchanged" : "preview", resources },
        next: { ...draft, shortcuts },
      };
    }
    case "shortcuts": {
      const conflicts = findShortcutConflicts(prefs.shortcuts);
      return {
        reply: {
          result: "read",
          resources: SHORTCUTS.filter((def) => def.id !== "new-window" || !!api.platform.desktop?.windows).map(
            (def) => ({
              id: def.id,
              label: api.t(def.label),
              value: effectiveChords(def.id, prefs.shortcuts).join(", "),
              default: defaultChords(def.id).join(", "),
              overridden: Object.hasOwn(prefs.shortcuts.bindings, def.id),
              conflicts: conflicts.get(def.id) ?? [],
              available: getInputModality().keyboardMode !== "virtual",
            }),
          ),
        },
      };
    }
    case "bind": {
      const def = SHORTCUTS.find((d) => d.id === op.id);
      if (!def || (def.id === "new-window" && !api.platform.desktop?.windows)) return invalid;
      if (getInputModality().keyboardMode === "virtual") return { reply: { result: "unsupported" } };
      const chords = op.chords?.map((c) => normalizeChord(c));
      if (chords?.some((c) => !c || !!reservedChordKind(c, { isWeb: api.platform.kind === "web" }))) return invalid;
      draft.shortcuts = chords
        ? setShortcutChords(
            prefs.shortcuts,
            def.id,
            chords.filter((c): c is string => !!c),
          )
        : resetShortcut(prefs.shortcuts, def.id);
      const conflict = findShortcutConflicts(draft.shortcuts).get(def.id);
      if (conflict?.length)
        return { reply: { result: "command_conflict", resources: conflict.map((id) => ({ id, label: id })) } };
      const before = effectiveChords(def.id, prefs.shortcuts).join(", "),
        stored = effectiveChords(def.id, draft.shortcuts).join(", ");
      return {
        next: draft,
        reply: {
          result: before === stored ? "unchanged" : "preview",
          changes: [
            {
              key: op.id,
              scope: "device",
              before,
              stored,
              effective: stored,
              default: defaultChords(def.id).join(", "),
            },
          ],
        },
      };
    }
  }
  if (!["activate", "remove", "rename", "import", "theme-create", "theme-replace"].some((kind) => kind === op.kind))
    return invalid;
  const unchanged = JSON.stringify(draft) === JSON.stringify(prefs);
  return {
    next: draft,
    reply: {
      result: unchanged ? "unchanged" : "preview",
      resources: draft.customThemes.map((t) => ({ id: t.id, label: t.name })),
    },
  };
}
