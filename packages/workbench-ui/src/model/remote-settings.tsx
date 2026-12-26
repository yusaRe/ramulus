import { type HostClient, HostRequestError, newCommandId } from "@ramulus/client";
import {
  ClientSettingOperation,
  pairedSetting,
  parsePreference,
  preferenceIndex,
  type SettingsMessage,
  type SettingsReply,
  type SettingsTarget,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import type { FullscreenControl } from "../platform.ts";
import { saveClientFileDetailed } from "../platform-io.ts";
import { applyPreferenceImport, groupTitles, previewPreferences } from "../settings/preference-import.ts";
import { SETTING_ITEMS } from "../settings/registry.ts";
import type { ShellApi } from "../shell/api.ts";
import {
  backdropRevision,
  clearWorkbenchCustomBackdrop,
  MAX_WORKBENCH_BACKDROP_BYTES,
  MICA_BACKDROP_META,
  prepareBackdropForReview,
  readStoredBackdrop,
  saveWorkbenchCustomBackdrop,
} from "../state/ambient-backdrop.ts";
import { isMacPlatform } from "../state/shortcuts.ts";
import type { Prefs } from "../state/ui-store.ts";
import {
  browserLibrary,
  defaultBrowserSettings,
  defaultPrefs,
  exportPreferencesBundle,
  parsePreferencesBundle,
  updateBrowserLibrary,
} from "../state/ui-store.ts";
import { createClientSettingsHandler } from "./client-settings.tsx";
import { preferenceOperation } from "./preference-operation.ts";
import { evaluateSettings } from "./setting-values.ts";
import { getCloudAccountSnapshot, isCloudE2eePreferencesActive } from "./use-cloud-account.ts";
import { isNightlyDistribution } from "./use-cloud-e2ee-sync.ts";
import { syncPreferencesNow } from "./use-prefs-sync.ts";
import { readReducedTransparency } from "./use-resolved-theme.ts";

const labels: Record<string, MessageKey> = {
  "desktop.quickEntryShortcut": "set.desktop.quickEntryShortcut",
  "desktop.updateChannel": "set.desktop.updateChannel",
  "desktop.silentHostPatches": "host.silentPatches",
  "desktop.closeToTray": "set.desktop.closeToTray",
  "desktop.launchAtLogin": "set.desktop.launchAtLogin",
  "desktop.keepAwakeMode": "companion.power.keepAwake",
  "desktop.autoUpgradeLocalHost": "host.autoUpgrade",
  "desktop.updateMode": "set.desktop.updateMode",
  "appearance.backdropOpacity": "set.appearance.backdropOpacity",
  "appearance.backdropBlur": "set.appearance.backdropBlur",
};
function changeRows(api: ShellApi, changes: SettingsReply["changes"]) {
  return changes?.map((change) => {
    const field = preferenceIndex.get(change.key);
    const key = labels[change.key] ?? SETTING_ITEMS.find((item) => item.id === field?.item)?.label;
    function format(v: typeof change.stored) {
      const backdrop = change.key === "appearance.backdrop" && MICA_BACKDROP_META.find((meta) => meta.id === v);
      if (backdrop) return api.t(backdrop.labelKey);
      if (change.key === "appearance.mode" && (v === "light" || v === "dark" || v === "system"))
        return api.t(`appearance.${v}`);
      if (v === "auto") return api.t("effort.auto");
      if (typeof v === "boolean") return api.t(v ? "effort.on" : "effort.off");
      if (typeof v === "number")
        return new Intl.NumberFormat(document.documentElement.lang || undefined).format(v) + (field?.unit ?? "");
      return String(v);
    }
    return (
      <div key={change.key}>
        {key ? api.t(key) : change.key} · {format(change.before)} → {format(change.stored)}
      </div>
    );
  });
}
// Electron can acknowledge the toggle before the window finishes its native transition.
async function waitForFullscreen(control: FullscreenControl, active: boolean, signal: AbortSignal, expires: number) {
  if (control.isActive() === active || signal.aborted) return;
  let unsubscribe: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    await new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(resolve, Math.min(2500, Math.max(0, expires - Date.now() - 250)));
      const check = () => {
        if (control.isActive() === active) resolve();
      };
      unsubscribe = control.subscribe(check);
      check();
    });
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    clearTimeout(timer);
    unsubscribe?.();
  }
}

interface Undo {
  actor: string;
  version: string;
  id: string;
  inverse: Partial<Prefs>;
  keys: string[];
  expires: number;
}
export function windowHandler(api: ShellApi, client: HostClient, signal: AbortSignal, remote: string | null = null) {
  let undo: Undo | undefined;
  const handleClientSetting = createClientSettingsHandler(api);
  let stamp = "",
    version = "";
  let history: ReturnType<typeof browserLibrary>["history"] | undefined;
  const externalVersions = new Map<string, { signature: string; version: string }>();
  function persist(previous: Pick<ReturnType<typeof api.ui.getState>, "prefs" | "browserData">) {
    if (api.ui.flush?.()) return true;
    api.ui.getState().set(() => ({ prefs: previous.prefs, browserData: previous.browserData }));
    api.ui.flush?.();
    return false;
  }
  function state() {
    const p = api.ui.getState().prefs;
    const cloud = isCloudE2eePreferencesActive(isNightlyDistribution(api.platform));
    const env = {
      native: !!api.platform.window?.translucency,
      mica: !!api.platform.window?.setMica,
      compact: document.documentElement.dataset.tier === "mobile",
      touch: document.documentElement.dataset.formFactor !== "desktop",
      reduced: readReducedTransparency(),
      dark: !!window.matchMedia?.("(prefers-color-scheme: dark)").matches,
      sync: p.syncEnabled || cloud,
    };
    // A version is an opaque, per-connection compare token. It never contains any preferences.
    const browser = api.ui.getState().browserData;
    const currentHistory = browserLibrary(browser, browser.activeProfileId).history;
    const key = JSON.stringify([
      p,
      env,
      cloud,
      backdropRevision(),
      browser.settings,
      browser.activeProfileId,
      api.platform.window?.fullscreen?.isActive(),
    ]);
    // A full history can replace a record without changing its length. Keep URLs out of the stamp.
    if (key !== stamp || history !== currentHistory) {
      history = currentHistory;
      stamp = key;
      version = newCommandId();
    }
    return { p, env, version };
  }
  return async (
    message: SettingsMessage,
    takePhoto: () => Promise<Blob>,
    authorize: () => Promise<boolean>,
  ): Promise<SettingsReply> => {
    const { query: q, actor, agent, commandId } = message;
    const expired = () => signal.aborted || Date.now() >= message.expires;
    // Never let a paired Host expand its grant through local platform or data-management controls.
    if (remote !== null && (q.operation || q.items.some(({ key }) => !pairedSetting(key))))
      return { result: "human_only" };
    if (q.operation) {
      const op = q.operation,
        snapshot = state();
      const local = ClientSettingOperation.safeParse(op);
      if (local.success) {
        if (agent || remote !== null) return { result: "human_only" };
        return handleClientSetting(local.data, message, signal, authorize, () => state().version);
      }
      if (expired() || (q.version && q.version !== snapshot.version)) return { result: "command_conflict" };
      if (op.kind === "client-status") {
        const { syncState, syncMode } = getCloudAccountSnapshot();
        const browser = api.ui.getState().browserData;
        return {
          result: "read",
          version: snapshot.version,
          resources: [
            { id: "account", label: api.t("set.account"), value: syncState },
            {
              id: "sync",
              label: api.t("set.sync.section"),
              value: syncMode ?? (snapshot.p.syncEnabled ? "host" : "off"),
            },
            {
              id: "fullscreen",
              label: api.t("fullscreen.title"),
              value: String(api.platform.window?.fullscreen?.isActive() ?? "unsupported"),
            },
            {
              id: "installation",
              label: api.t("webApp.install"),
              value: api.platform.webApp?.getState() ?? "unsupported",
            },
            { id: "browser", label: api.t("tab.browser"), value: browser.activeProfileId },
          ],
        };
      }
      if (op.kind === "permissions") {
        const system = api.platform.systemPermissions;
        if (!system) return { result: "unsupported" };
        const { permissions } = await system.inspect();
        return {
          result: "read",
          resources: permissions.map((entry) => ({ id: entry.id, label: entry.id, value: entry.status })),
        };
      }
      if (op.kind === "fullscreen") {
        if (agent) return { result: "human_only" };
        const control = api.platform.window?.fullscreen;
        if (!control) return { result: "unsupported" };
        if (control.isActive() === op.active) return { result: "unchanged" };
        if (!commandId) return { result: "preview", version: snapshot.version };
        if (
          !(await api.overlays.confirm({
            title: api.t("fullscreen.title"),
            body: api.t(op.active ? "effort.on" : "effort.off"),
            ok: api.t("common.confirm"),
          }))
        )
          return { result: "cancelled" };
        if (expired() || state().version !== snapshot.version) return { result: "command_conflict" };
        if (!(await authorize())) return { result: "human_only" };
        if (expired() || state().version !== snapshot.version) return { result: "command_conflict" };
        try {
          await control.toggle();
        } catch (error) {
          // A rejected Web Fullscreen API request is definitive. A lost native IPC reply isn't.
          if (
            api.platform.kind === "web" &&
            control.isActive() !== op.active &&
            (error instanceof TypeError || (error instanceof DOMException && error.name === "NotAllowedError"))
          )
            return { result: "unsupported" };
          return { result: "outcome_unknown" };
        }
        await waitForFullscreen(control, op.active, signal, message.expires);
        return { result: !expired() && control.isActive() === op.active ? "applied" : "outcome_unknown" };
      }
      if (op.kind === "clear-history") {
        if (agent) return { result: "human_only" };
        const browser = api.ui.getState().browserData;
        if (browser.activeProfileId !== op.profileId) return { result: "command_conflict" };
        const count = browserLibrary(browser, op.profileId).history.length;
        if (!count) return { result: "unchanged" };
        if (!commandId)
          return {
            result: "preview",
            version: snapshot.version,
            resources: [{ id: op.profileId, label: api.t("set.browser.clearHistory"), value: String(count) }],
          };
        if (
          !(await api.overlays.confirm({
            title: api.t("set.browser.clearHistoryTitle"),
            body: api.t("set.browser.clearHistoryBody", { count }),
            ok: api.t("set.browser.clearHistory"),
            danger: true,
          }))
        )
          return { result: "cancelled" };
        if (expired() || browser !== api.ui.getState().browserData) return { result: "command_conflict" };
        if (!(await authorize())) return { result: "human_only" };
        if (expired() || browser !== api.ui.getState().browserData || state().version !== snapshot.version)
          return { result: "command_conflict" };
        const previous = api.ui.getState();
        api.ui.getState().set(() => ({ browserData: updateBrowserLibrary(browser, op.profileId, { history: [] }) }));
        return { result: persist(previous) ? "applied" : "temporary" };
      }
      if (
        op.kind === "import-preferences" ||
        op.kind === "export-preferences" ||
        op.kind === "reset-preferences" ||
        op.kind === "sync-now"
      ) {
        if (agent) return { result: "human_only" };
        const browser = api.ui.getState().browserData.settings;
        const parsed = op.kind === "import-preferences" ? parsePreferencesBundle(op.bundle, snapshot.p, browser) : null;
        if (op.kind === "import-preferences" && !parsed) return { result: "invalid_setting" };
        if (op.kind === "sync-now" && !snapshot.p.syncEnabled) return { result: "unsupported" };
        const preview = parsed
          ? previewPreferences(api.ui, actor, parsed.prefs, parsed.browserSettings, parsed.skippedFields)
          : null;
        const resources = preview?.selected.map((key) => ({ id: key, label: api.t(groupTitles[key]) })) ?? [];
        if (preview && !resources.length) return { result: "unchanged", resources };
        const syncing = !!preview && snapshot.env.sync;
        if (!commandId)
          return {
            result: "preview",
            version: snapshot.version,
            resources,
            sync: syncing ? "confirmation_required" : "local_only",
          };
        if (syncing && !q.allowSync) return { result: "human_only" };
        const reset = op.kind === "reset-preferences";
        const accepted = await api.overlays.confirm({
          title: api.t(
            reset
              ? "set.backup.resetAllTitle"
              : preview
                ? "set.backup.importTitle"
                : op.kind === "sync-now"
                  ? "cloudSync.nightlySyncNow"
                  : "set.backup.export",
          ),
          body: reset
            ? api.t("set.backup.resetAllBody")
            : preview
              ? resources.map((item) => <div key={item.id}>{item.label}</div>)
              : api.t("companion.trigger.channel.cli"),
          ok: api.t("common.confirm"),
          danger: reset,
        });
        if (!accepted) return { result: "cancelled" };
        if (expired() || state().version !== snapshot.version) return { result: "command_conflict" };
        if (!(await authorize())) return { result: "human_only" };
        if (expired() || state().version !== snapshot.version || browser !== api.ui.getState().browserData.settings)
          return { result: "command_conflict" };
        if (op.kind === "export-preferences") {
          const result = await saveClientFileDetailed(
            {
              filename: "ramulus-preferences.json",
              text: JSON.stringify(exportPreferencesBundle(snapshot.p, browser)),
              mimeType: "application/json;charset=utf-8",
            },
            api.platform,
          );
          return { result: result.saved ? "applied" : result.canceled ? "cancelled" : "outcome_unknown" };
        }
        if (op.kind === "sync-now") {
          const result = await syncPreferencesNow(api.host, api.ui, api.platform);
          return { result: result === "review" ? "command_conflict" : "applied" };
        }
        const previous = api.ui.getState();
        if (preview && !applyPreferenceImport(api.ui, preview)) return { result: "command_conflict" };
        if (reset)
          api.ui
            .getState()
            .set(() => ({ prefs: { ...defaultPrefs(snapshot.env.native), prefsUpdatedAt: Date.now() } }));
        return {
          result: persist(previous) ? "applied" : "temporary",
          resources,
          version: state().version,
          sync: syncing ? "pending" : "local_only",
        };
      }
      const { reply, next, open } = preferenceOperation(api, snapshot.p, op);
      const sync =
        !!next &&
        op.kind !== "bind" &&
        op.kind !== "terminal-keys" &&
        snapshot.env.sync &&
        (op.kind !== "typography" || !!reply.changes?.some((c) => c.scope === "portable"));
      const preview = {
        ...reply,
        version: snapshot.version,
        sync: sync ? ("confirmation_required" as const) : ("local_only" as const),
      };
      if (!commandId || reply.result !== "preview") return preview;
      if (open) {
        open();
        return {
          ...preview,
          result: "applied",
          persistence: "handoff",
          ...(op.kind === "open" ? { followUp: op.item } : {}),
        };
      }
      if (!next) return { result: "invalid_setting" };
      if (sync && !agent && !q.allowSync) return { result: "human_only" };
      if ((sync && agent) || op.kind === "remove" || op.kind === "theme-replace") {
        const key =
          op.kind === "activate" || op.kind === "remove" || op.kind === "theme-replace"
            ? snapshot.p.customThemes.find((t) => t.id === op.id)?.name
            : op.kind === "typography"
              ? op.preset
              : "";
        if (
          !(await api.overlays.confirm({
            title: api.t(
              op.kind === "remove" || op.kind === "theme-replace" ? "set.appearance.customThemes" : "set.sync.section",
            ),
            body: key ?? "",
            danger: op.kind === "remove",
            ok: api.t("common.confirm"),
          }))
        )
          return { result: "cancelled" };
      }
      if (!(await authorize())) return { result: "human_only" };
      if (expired() || state().version !== snapshot.version) return { result: "command_conflict" };
      const previous = api.ui.getState();
      api.ui.getState().set(() => ({ prefs: next }));
      if (!persist(previous)) return { result: "temporary" };
      return { ...preview, result: "applied", sync: sync ? "pending" : "local_only", version: state().version };
    }
    const external = q.items.find((i) => /^(desktop|browser)\./.test(i.key));
    if (external) {
      const desktop = external.key.startsWith("desktop.");
      const prefix = desktop ? "desktop." : "browser.";
      if (q.items.some((i) => !i.key.startsWith(prefix))) return { result: "invalid_setting" };
      if (desktop && (!api.platform.desktop || agent)) return { result: "unsupported" };
      const current = desktop ? await api.platform.desktop?.getPreferences() : api.ui.getState().browserData.settings;
      if (!current) return { result: "unsupported" };
      const shortcut = q.items.find((i) => i.key === "desktop.quickEntryShortcut")?.value;
      const nativeStatus = desktop ? await api.platform.desktop?.inspectPreferences?.(shortcut) : undefined;
      const defaults = desktop
        ? {
            closeToTray: true,
            quickEntryShortcut: isMacPlatform() ? "Option+Space" : "Ctrl+Alt+Space",
            updateChannel: "stable",
            launchAtLogin: false,
            keepAwakeMode: "off",
            autoUpgradeLocalHost: true,
            updateMode: "auto",
            ...nativeStatus?.defaults,
            // Legacy and development profiles can expose the switch without opting in by default.
            silentHostPatches: nativeStatus?.defaults.silentHostPatches ?? false,
          }
        : defaultBrowserSettings();
      const nativeSignature = (s: typeof nativeStatus) =>
        s && [s.launchAtLogin, s.quickEntryShortcut, s.channelLocked, s.defaults];
      const signature = JSON.stringify([current, nativeSignature(nativeStatus)]);
      const previousVersion = externalVersions.get(prefix);
      const externalVersion = previousVersion?.signature === signature ? previousVersion.version : newCommandId();
      externalVersions.set(prefix, { signature, version: externalVersion });
      if (q.version && externalVersion !== q.version) return { result: "command_conflict" };
      const patch: Record<string, string | number | boolean> = {};
      const changes: NonNullable<SettingsReply["changes"]> = [];
      for (const item of q.items) {
        const f = preferenceIndex.get(item.key);
        if (!f || (agent && f.operator)) return { result: "human_only" };
        const key = f.path;
        if (!Object.hasOwn(current, key) || Reflect.get(current, key) === undefined) {
          if (q.catalog && q.action === "get") continue;
          return { result: "unsupported" };
        }
        const convert = (v: string | number | boolean) =>
          key === "defaultZoom" || key === "devToolsSize" ? Math.round(Number(v) * 1000) / 10 : v;
        const before = convert(Reflect.get(current, key)),
          base = convert(Reflect.get(defaults, key));
        let stored = q.action === "get" ? before : q.action === "reset" ? base : parsePreference(f, item.value ?? "");
        if (key === "quickEntryShortcut" && q.action === "set" && nativeStatus)
          stored = nativeStatus.validatedShortcut ?? undefined;
        if (q.action !== "get" && key === "updateChannel" && nativeStatus?.channelLocked)
          return { result: "unsupported" };
        if (stored === undefined) return { result: "invalid_setting" };
        if (before !== stored)
          patch[key] = key === "defaultZoom" || key === "devToolsSize" ? Number(stored) / 100 : stored;
        const actual =
          key === "launchAtLogin"
            ? (nativeStatus?.launchAtLogin ?? null)
            : key === "quickEntryShortcut"
              ? (nativeStatus?.quickEntryShortcut ?? null)
              : key === "updateChannel" && nativeStatus?.channelLocked
                ? "nightly"
                : before;
        changes.push({
          key: item.key,
          scope: f.scope,
          before,
          default: base,
          stored,
          effective: actual,
          ...(actual !== before ? { reason: actual === null ? "registration_unknown" : "native_override" } : {}),
        });
      }
      if (
        desktop &&
        patch.silentHostPatches === true &&
        (patch.autoUpgradeLocalHost ?? Reflect.get(current, "autoUpgradeLocalHost")) === false
      )
        return { result: "invalid_setting" };
      if (
        desktop &&
        patch.autoUpgradeLocalHost === false &&
        Reflect.get(current, "silentHostPatches") &&
        !changes.some((c) => c.key === "desktop.silentHostPatches")
      ) {
        patch.silentHostPatches = false;
        changes.push({
          key: "desktop.silentHostPatches",
          before: true,
          stored: false,
          effective: true,
          scope: "device",
          default: true,
        });
      }
      const result = q.action === "get" ? "read" : !Object.keys(patch).length ? "unchanged" : "preview";
      if (!commandId || result !== "preview") return { result, version: externalVersion, changes };
      if (!desktop && !(await authorize())) return { result: "human_only" };
      if (expired()) return { result: "command_conflict" };
      if (desktop && api.platform.desktop) {
        if (
          !(await api.overlays.confirm({
            title: api.t("set.desktop.section"),
            body: changeRows(api, changes),
            ok: api.t("common.confirm"),
          }))
        )
          return { result: "cancelled" };
        const check = await api.platform.desktop.getPreferences();
        const observed = await api.platform.desktop.inspectPreferences?.();
        if (expired() || JSON.stringify([check, nativeSignature(observed)]) !== signature)
          return { result: "command_conflict" };
        if (!(await authorize())) return { result: "human_only" };
        if (expired()) return { result: "command_conflict" };
        const result = await api.platform.desktop.setPreferences(patch);
        if (result.shortcutError || (result.shortcutRegistered === false && patch.quickEntryShortcut !== undefined))
          return { result: "command_conflict" };
        const saved = await api.platform.desktop.getPreferences();
        if (Object.entries(patch).some(([k, v]) => Reflect.get(saved, k) !== v)) return { result: "outcome_unknown" };
        const final = await api.platform.desktop.inspectPreferences?.();
        externalVersions.delete(prefix);
        return {
          result: "applied",
          persistence: "saved",
          changes: changes.map((c) => {
            const actual =
              c.key === "desktop.launchAtLogin"
                ? (final?.launchAtLogin ?? null)
                : c.key === "desktop.quickEntryShortcut"
                  ? (final?.quickEntryShortcut ?? null)
                  : c.stored;
            return {
              ...c,
              effective: actual,
              reason: actual === c.stored ? undefined : actual === null ? "registration_unknown" : "native_override",
            };
          }),
        };
      } else {
        const previous = api.ui.getState();
        if (JSON.stringify([previous.browserData.settings, undefined]) !== signature)
          return { result: "command_conflict" };
        api.ui
          .getState()
          .set((s) => ({ browserData: { ...s.browserData, settings: { ...s.browserData.settings, ...patch } } }));
        if (!persist(previous)) return { result: "temporary" };
      }
      externalVersions.delete(prefix);
      return { result: "applied", changes: changes.map((c) => ({ ...c, effective: c.stored })) };
    }
    const touchesPhoto =
      q.action === "photo" || q.action === "clear" || q.items.some((i) => i.key.startsWith("appearance.backdrop"));
    const original = touchesPhoto || q.action === "undo" ? await readStoredBackdrop() : null;
    const snapshot = state();
    if (expired() || (q.version && snapshot.version !== q.version)) return { result: "command_conflict" };
    const back = q.action === "undo" ? undo : undefined;
    if (
      q.action === "undo" &&
      (!back ||
        back.actor !== actor ||
        back.id !== q.ref ||
        back.version !== snapshot.version ||
        Date.now() >= back.expires)
    )
      return { result: "command_conflict" };
    const { reply, next, inverse } = evaluateSettings(
      snapshot.p,
      back ? { ...q, items: back.keys.map((key) => ({ key })) } : q,
      { ...snapshot.env, photo: q.action === "photo" || !!original, agent },
      back?.inverse,
    );
    if (!commandId || !next || reply.result !== "preview") return { ...reply, version: snapshot.version };
    const confirmSync = reply.sync === "confirmation_required";
    if (confirmSync && !agent) return { result: "human_only" };
    if (agent && q.action === "clear") return { result: "human_only" };
    let image: Blob | undefined;
    if (q.action === "photo") {
      if (!(await authorize())) return { result: "human_only" };
      try {
        const bytes = agent && q.ref ? await client.readAttachment?.(q.ref, { signal }) : await takePhoto();
        if (!bytes || bytes.size > MAX_WORKBENCH_BACKDROP_BYTES) return { result: "invalid_setting" };
        image = await prepareBackdropForReview(bytes);
      } catch (error) {
        if (error instanceof HostRequestError && [401, 403].includes(error.status)) return { result: "human_only" };
        return { result: "invalid_setting" };
      }
      if (expired() || snapshot.version !== state().version) return { result: "command_conflict" };
    }
    if (confirmSync || image || q.action === "clear" || remote !== null) {
      const url = image ? URL.createObjectURL(image) : null;
      try {
        const ok = await api.overlays.confirm({
          title: api.t(
            confirmSync
              ? "set.sync.section"
              : image
                ? "set.appearance.backdropReplace"
                : q.action === "clear"
                  ? "set.appearance.backdropClear"
                  : "set.control.section",
          ),
          body: (
            <>
              <strong>{remote ?? (agent ? actor : api.t("companion.trigger.channel.cli"))}</strong>
              {url ? (
                <img
                  src={url}
                  alt={api.t("appearance.backdrop")}
                  style={{
                    display: "block",
                    marginBlock: "0.75em",
                    maxWidth: "100%",
                    maxHeight: "30vh",
                    borderRadius: "var(--radius-nav)",
                  }}
                />
              ) : null}
              {changeRows(api, reply.changes)}
            </>
          ),
          ok: api.t("common.confirm"),
          danger: q.action === "clear",
        });
        if (!ok) return { result: "cancelled" };
      } finally {
        if (url) URL.revokeObjectURL(url);
      }
    }
    if (!(await authorize())) return { result: "human_only" };
    if (expired() || snapshot.version !== state().version) return { result: "command_conflict" };
    const photoAction = !!image || q.action === "clear";
    let stored = true;
    if (photoAction) {
      try {
        stored = image
          ? await saveWorkbenchCustomBackdrop(image, {
              durable: true,
              reviewed: true,
              current: () => !expired() && snapshot.version === state().version,
            })
          : await clearWorkbenchCustomBackdrop(true);
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return { result: "command_conflict" };
        return {
          result:
            error instanceof DOMException &&
            ["QuotaExceededError", "InvalidStateError", "UnknownError"].includes(error.name)
              ? "temporary"
              : "invalid_setting",
        };
      }
      if (!stored) return { result: "temporary" };
    }
    if (expired() || snapshot.p !== api.ui.getState().prefs) {
      if (photoAction) {
        if (original) await saveWorkbenchCustomBackdrop(original);
        else await clearWorkbenchCustomBackdrop();
      }
      return { result: "command_conflict" };
    }
    api.ui.getState().set(() => ({ prefs: next }));
    const flushed = api.ui.flush?.();
    if (!flushed) {
      api.ui.getState().set(() => ({ prefs: snapshot.p }));
      if (photoAction) {
        if (original) await saveWorkbenchCustomBackdrop(original);
        else await clearWorkbenchCustomBackdrop();
      }
      api.ui.flush?.();
      return { result: "temporary" };
    }
    const after = state();
    undo =
      !photoAction && inverse && !back
        ? {
            id: commandId,
            actor,
            version: after.version,
            keys: reply.changes?.map((c) => c.key) ?? q.items.map((i) => i.key),
            inverse,
            expires: Date.now() + 300000,
          }
        : undefined;
    return {
      ...reply,
      version: after.version,
      result: "applied",
      persistence: "saved",
      sync: confirmSync ? "pending" : reply.sync,
    };
  };
}

export function watchSettings(
  api: ShellApi,
  client: HostClient,
  signal: AbortSignal,
  report: (id: string | null) => void,
  remote: string | null,
  denied: () => void,
) {
  if (!client.watchSettings) return;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener("abort", () => clearTimeout(retry), { once: true });
  const start = async () => {
    if (signal.aborted) return;
    const id = newCommandId();
    const target: SettingsTarget = { id, window: id.slice(2, 10), platform: api.platform.kind };
    const handler = windowHandler(api, client, signal, remote);
    try {
      await client.watchSettings?.(
        target,
        signal,
        async (message, photo, authorize) => {
          failures = 0;
          // An abandoned dialog or background image decoder must not stall the stream.
          const run = () => handler(message, photo, authorize);
          const expires = Math.max(0, message.expires - Date.now() - 200);
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<SettingsReply>((resolve) => {
            timer = setTimeout(() => resolve({ result: "outcome_unknown" }), expires);
          });
          const execute = () => Promise.race([run(), deadline]);
          try {
            return navigator.locks
              ? await navigator.locks.request("ramulus-window-settings", { ifAvailable: true }, (lock) =>
                  lock ? execute() : { result: "command_conflict" as const },
                )
              : await execute();
          } finally {
            clearTimeout(timer);
          }
        },
        () => report(target.window),
      );
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof HostRequestError && [401, 403, 404].includes(error.status)) {
        denied();
        return;
      }
    } finally {
      report(null);
    }
    if (!signal.aborted) retry = setTimeout(() => void start(), Math.min(30000, 1000 * 2 ** failures++));
  };
  void start();
}
