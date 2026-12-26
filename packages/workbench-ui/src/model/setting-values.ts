import {
  type PreferenceField,
  parsePreference,
  preferenceIndex,
  type SettingsQuery,
  type SettingsReply,
  type SettingValue,
} from "@ramulus/core";
import {
  AMBIENT_BACKDROP_META,
  defaultBackdropOpacity,
  MICA_BACKDROP_META,
  NATIVE_BACKDROP_META,
} from "../state/ambient-backdrop.ts";
import { applyShortcutPreset, detectShortcutPreset } from "../state/shortcuts.ts";
import { defaultPrefs, type Prefs, sanitizePrefs } from "../state/ui-store.ts";
import { resolveEffectiveStageGlass } from "../theme-chrome.ts";

export interface SettingEnvironment {
  native: boolean;
  mica: boolean;
  compact: boolean;
  touch?: boolean;
  reduced: boolean;
  dark: boolean;
  photo: boolean;
  sync: boolean;
  agent: boolean;
}
type Scalar = SettingValue | null;
function raw(p: Prefs, path: string): Scalar {
  if (path === "shortcuts.preset") return detectShortcutPreset(p.shortcuts);
  const [key, sub, leaf] = path.split(".");
  if (!key) throw new Error("Invalid preference field");
  const v = Reflect.get(p, key);
  const x: unknown = leaf && sub ? Reflect.get(Reflect.get(v, sub), leaf) : sub ? Reflect.get(v, sub) : v;
  if (typeof x === "boolean" || typeof x === "number" || typeof x === "string" || x === null) return x;
  throw new Error("Non-scalar preference");
}
function display(p: Prefs, f: PreferenceField): Scalar {
  const v = raw(p, f.path);
  if (f.key === "notifications.dndUntil") return v === null ? "off" : v === -1 ? "always" : v;
  if (f.key === "editor.indent" && v === "tab") return v;
  if (f.unit === "%" && (f.path === "zoom" || f.path === "stageScale")) return Math.round(Number(v) * 100);
  if (v === null) return f.path === "accentColor" ? "default" : f.path === "backdropOpacity" ? "auto" : "follow";
  return v;
}
function assign(p: Prefs, f: PreferenceField, value: Scalar) {
  const [key, sub, leaf] = f.path.split(".");
  if (!key) throw new Error("Missing preference key");
  const v =
    value === "default" || value === "follow" || (value === "auto" && f.path === "backdropOpacity")
      ? null
      : f.key === "notifications.dndUntil"
        ? value === "off"
          ? null
          : value === "always"
            ? -1
            : value
        : f.path === "zoom" || f.path === "stageScale"
          ? Number(value) / 100
          : value;
  if (f.key === "keys.preset") {
    if (value === "ramulus" || value === "web-safe" || value === "vscode")
      p.shortcuts = applyShortcutPreset(p.shortcuts, value);
  } else if (leaf && sub)
    p.notifications = { ...p.notifications, quietHours: { ...p.notifications.quietHours, [leaf]: v } };
  else if (sub) Reflect.set(p, key, { ...Reflect.get(p, key), [sub]: v });
  else Reflect.set(p, key, v);
  if (key === "theme") p.customThemeId = null;
  if (key === "darkTheme") p.darkCustomThemeId = null;
}
function actual(p: Prefs, f: PreferenceField, env: SettingEnvironment): { effective: Scalar; reason?: string } {
  const dark = p.appearance === "system" ? env.dark : p.appearance === "dark";
  const stage = resolveEffectiveStageGlass(
    p.glass,
    p.darkGlass,
    p.stageGlass,
    p.darkStageGlass,
    dark ? "dark" : "light",
  );
  const glass = dark ? p.darkGlass : p.glass;
  if (
    f.key === "notifications.dndUntil" &&
    p.notifications.dndUntil !== null &&
    p.notifications.dndUntil !== -1 &&
    p.notifications.dndUntil <= Date.now()
  )
    return { effective: "off", reason: "expired" };
  if (f.path === "appearance") return { effective: dark ? "dark" : "light" };
  if (f.key.startsWith("appearance.glass.") || f.key.startsWith("appearance.stageGlass.")) {
    if (f.key.endsWith(".dark") !== dark) return { effective: null, reason: "inactive_mode" };
    if (env.reduced) return { effective: 0, reason: "reduced_transparency" };
    return { effective: f.key.startsWith("appearance.glass.") || env.compact ? glass : stage };
  }
  if (f.touch && env.touch === false) return { effective: null, reason: "touch_only" };
  if (f.path === "accentColor" && (dark && p.darkTheme ? p.darkCustomThemeId : p.customThemeId))
    return { effective: null, reason: "custom_theme" };
  if (f.path === "theme" || f.path === "darkTheme") {
    const custom = dark && p.darkTheme ? p.darkCustomThemeId : p.customThemeId;
    if (custom) return { effective: "custom", reason: "custom_theme" };
    return { effective: dark ? (p.darkTheme ?? p.theme) : p.theme };
  }
  if (f.path === "backdrop" && p.backdrop !== "none") {
    if (env.reduced || (!glass && (env.compact || !stage)))
      return { effective: "none", reason: env.reduced ? "reduced_transparency" : "opaque" };
    if (p.backdrop === "custom" && !env.photo) return { effective: "none", reason: "missing_photo" };
    if (p.backdrop === "mica") return { effective: null, reason: "native_material" };
  }
  if (f.path === "backdropOpacity" || f.path === "backdropBlur") {
    if (p.backdrop !== "custom" || !env.photo) return { effective: null, reason: "inactive_photo" };
    if (f.path === "backdropOpacity") return { effective: p.backdropOpacity ?? defaultBackdropOpacity(env.native) };
  }
  if (f.wide && env.compact) return { effective: null, reason: "compact" };
  return { effective: display(p, f) };
}

export function typographyChanges(prefs: Prefs, next: Prefs): NonNullable<SettingsReply["changes"]> {
  const base = defaultPrefs();
  return Array.from(preferenceIndex.values()).flatMap((f) => {
    if (!f.key.startsWith("typography.") && !f.key.startsWith("editor.") && !f.key.startsWith("terminal.")) return [];
    const before = display(prefs, f),
      stored = display(next, f);
    if (before === stored) return [];
    return [{ key: f.key, scope: f.scope, before, stored, default: display(base, f), effective: stored }];
  });
}

export function evaluateSettings(
  p: Prefs,
  q: SettingsQuery,
  env: SettingEnvironment,
  restore?: Partial<Prefs>,
): { reply: SettingsReply; next?: Prefs; inverse?: Partial<Prefs> } {
  const defaults = defaultPrefs(env.native);
  const backdrop = (env.native ? NATIVE_BACKDROP_META : env.mica ? MICA_BACKDROP_META : AMBIENT_BACKDROP_META)
    .map((m) => m.id)
    .filter((id) => id !== "custom" || env.photo);
  const edit = q.action !== "get";
  const draft = { ...p, ...restore };
  const fields: PreferenceField[] = [];
  const touched = new Set<string>();
  const items =
    q.action === "clear"
      ? ["appearance.backdrop", "appearance.backdropOpacity", "appearance.backdropBlur"].map((key) => ({
          key,
          value: undefined,
        }))
      : q.action === "photo"
        ? [{ key: "appearance.backdrop", value: "custom" }]
        : q.items;
  for (const { key, value } of items) {
    const f = preferenceIndex.get(key);
    if (!f || key.startsWith("desktop.") || key.startsWith("browser.") || touched.has(key))
      return { reply: { result: "invalid_setting" } };
    touched.add(key);
    if (env.agent && f.operator) return { reply: { result: "human_only" } };
    fields.push(f);
    if (!edit || restore) continue;
    if ((f.touch && env.touch === false) || (f.wide && env.compact)) return { reply: { result: "unsupported" } };
    const proposed = value !== undefined ? parsePreference(f, value) : display(defaults, f);
    if (proposed === undefined) return { reply: { result: "invalid_setting" } };
    assign(draft, f, proposed);
  }
  if (edit && touched.has("appearance.backdrop") && !backdrop.includes(draft.backdrop) && q.action !== "photo")
    return { reply: { result: "unsupported" } };
  if (
    q.action === "set" &&
    (touched.has("appearance.backdropOpacity") || touched.has("appearance.backdropBlur")) &&
    (draft.backdrop !== "custom" || !env.photo)
  )
    return { reply: { result: "invalid_setting" } };
  // Use the same linked size as TypographyPage. An explicit unlink keeps the last separate values.
  const linked = edit && !restore && draft.typography.syncCodeSizes;
  if (linked && (touched.has("typography.monoSize") || touched.has("typography.syncCodeSizes"))) {
    const size = draft.typography.monoSize;
    for (const name of ["editor", "terminal"] as const) {
      const key = `${name}.fontSize`;
      if (touched.has(key) && draft[name].fontSize !== size) return { reply: { result: "invalid_setting" } };
      if (!touched.has(key)) {
        const field = preferenceIndex.get(key);
        if (field) {
          fields.push(field);
          assign(draft, field, size);
        }
      }
    }
  } else if (linked && ["editor.fontSize", "terminal.fontSize"].some((key) => touched.has(key)) && q.action === "set") {
    return { reply: { result: "invalid_setting" } };
  }
  const validated = edit ? sanitizePrefs(draft, p) : p;
  for (const f of fields)
    if (raw(validated, f.path) !== raw(draft, f.path)) return { reply: { result: "invalid_setting" } };
  const changes = fields.map((f) => ({
    key: f.key,
    scope: f.scope,
    before: display(p, f),
    stored: display(draft, f),
    default: display(defaults, f),
    ...actual(draft, f, env),
    ...(f.path === "backdrop" ? { choices: backdrop } : {}),
  }));
  const inverse: Partial<Prefs> = {};
  for (const k of Object.keys(draft) as (keyof Prefs)[]) {
    if (p[k] !== draft[k] && JSON.stringify(p[k]) !== JSON.stringify(draft[k])) Reflect.set(inverse, k, p[k]);
  }
  const changed = Object.keys(inverse).length > 0 || q.action === "photo" || (q.action === "clear" && env.photo);
  const sync = changed && env.sync && fields.some((f) => f.scope === "portable");
  return {
    reply: {
      changes,
      result: !edit ? "read" : changed ? "preview" : "unchanged",
      sync:
        !edit && env.sync && fields.some((f) => f.scope === "portable")
          ? "active"
          : sync
            ? q.allowSync && !env.agent
              ? "pending"
              : "confirmation_required"
            : "local_only",
    },
    next: draft,
    inverse,
  };
}
