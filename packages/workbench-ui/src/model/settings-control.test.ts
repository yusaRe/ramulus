import { type HostClient, HostRequestError, type HostStore } from "@ramulus/client";
import { type PreferenceOperation, type SettingsMessage, type SettingsQuery, SettingsReply } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import type { ShellApi } from "../shell/api.ts";
import { browserLibrary, createUiStore, updateBrowserLibrary } from "../state/ui-store.ts";
import { watchSettings, windowHandler } from "./remote-settings.tsx";
import { controlOptions, selectedControl, settingsControl } from "./settings-control.ts";

it("opts in to a single live binding without inheriting another client's consent", () => {
  const host = { name: "Test", id: "a", dataEpoch: "1", compatibility: { features: ["settings-v1"] } };
  const remote = {
    key: "paired",
    host,
    enabled: true,
    local: false,
    capabilities: ["read", "operate"],
    connection: "live",
  };
  const local = { ...remote, key: "local", local: true };
  const clients = new Map([
    ["local", { watchSettings: vi.fn() }],
    ["paired", { watchSettings: vi.fn() }],
  ]);
  const store = {
    directory: { clientForHost: (key: string) => clients.get(key) },
    getState: () => ({ hostSources: [remote, local] }),
  } as unknown as HostStore;
  const list = () => controlOptions(store);
  expect(selectedControl(list(), undefined)?.key).toBe("local");
  expect(selectedControl(list(), null)).toBeUndefined();
  const paired = list()[0]!;
  expect(selectedControl(list(), paired)?.local).toBe(false);
  remote.connection = "offline";
  expect(selectedControl(list(), paired)?.ready).toBe(false);
  remote.connection = "live";
  remote.capabilities = ["read"];
  expect(selectedControl(list(), paired)).toBeUndefined();
  remote.capabilities = ["operate"];
  host.dataEpoch = "2";
  expect(selectedControl(list(), paired)).toBeUndefined();
  host.dataEpoch = "1";
  clients.set("paired", { watchSettings: vi.fn() });
  expect(selectedControl(list(), paired)).toBeUndefined();
  remote.enabled = false;
  local.enabled = false;
  expect(list()).toEqual([]);
  local.enabled = true;
  host.compatibility.features = [];
  expect(list()).toEqual([]);
  expect(settingsControl(createUiStore(null))).not.toBe(settingsControl(createUiStore(null)));
});

it("ends the grant on an authorization refusal instead of reconnecting indefinitely", async () => {
  const watch = vi.fn().mockRejectedValue(new HostRequestError(403, "forbidden", "revoked"));
  const refused = vi.fn();
  const abort = new AbortController();
  const report = vi.fn();
  try {
    watchSettings(
      { platform: { kind: "mobile" } } as ShellApi,
      { watchSettings: watch } as unknown as HostClient,
      abort.signal,
      report,
      "phone",
      refused,
    );
    await vi.waitFor(() => expect(refused).toHaveBeenCalledOnce());
    expect(report).toHaveBeenCalledWith(null);
  } finally {
    abort.abort();
  }
});

function setup(remote: string | null = "Peer") {
  const ui = createUiStore(null);
  ui.flush = vi.fn(() => true);
  const confirm = vi.fn(async () => true);
  const api = { platform: { kind: "web" }, ui, overlays: { confirm }, t: (key: string) => key } as unknown as ShellApi;
  const handler = windowHandler(api, {} as HostClient, new AbortController().signal, remote);
  const authorize = vi.fn(async () => true);
  const call = (query: SettingsQuery, commandId?: string) =>
    handler(
      {
        actor: "operator",
        agent: false,
        expires: Date.now() + 20000,
        requestId: "test",
        commandId,
        query,
      } satisfies SettingsMessage,
      async () => new Blob(),
      authorize,
    );
  const query: SettingsQuery = { target: "target", action: "set", items: [{ key: "appearance.mode", value: "dark" }] };
  return { api, ui, authorize, confirm, call, query };
}

it("checks the actual history and live grant before clearing only the reviewed browser profile", async () => {
  const { call, ui, authorize, confirm } = setup(null);
  const profileId = ui.getState().browserData.activeProfileId;
  const visit = (url: string) =>
    ui.getState().set(({ browserData }) => ({
      browserData: updateBrowserLibrary(browserData, profileId, {
        history: [{ url, title: "Test", visitedAt: 1, visits: 1 }],
      }),
    }));
  const history = () => browserLibrary(ui.getState().browserData, profileId).history;
  const query: SettingsQuery = {
    target: "x",
    action: "manage",
    items: [],
    operation: { kind: "clear-history", profileId },
  };
  visit("https://first.invalid/");
  const preview = await call(query);
  expect(preview.result).toBe("preview");
  expect(JSON.stringify(preview)).not.toContain("first.invalid");
  visit("https://second.invalid/");
  expect((await call({ ...query, version: preview.version }, "stale")).result).toBe("command_conflict");
  expect(confirm).not.toHaveBeenCalled();
  const reviewed = { ...query, version: (await call(query)).version };
  confirm.mockResolvedValueOnce(false);
  expect((await call(reviewed, "cancel")).result).toBe("cancelled");
  expect(authorize).not.toHaveBeenCalled();
  authorize.mockResolvedValueOnce(false);
  expect((await call(reviewed, "revoked")).result).toBe("human_only");
  expect(history()[0]?.url).toBe("https://second.invalid/");
  authorize.mockImplementationOnce(async () => {
    visit("https://third.invalid/");
    return true;
  });
  expect((await call(reviewed, "changed")).result).toBe("command_conflict");
  expect(history()[0]?.url).toBe("https://third.invalid/");
  expect((await call({ ...query, version: (await call(query)).version }, "approved")).result).toBe("applied");
  expect(history()).toEqual([]);
  expect((await call(query)).result).toBe("unchanged");
});

it("does not export, reset or synchronize after losing access during confirmation", async () => {
  const { call, ui, authorize, confirm } = setup(null);
  ui.getState().set(({ prefs }) => ({ prefs: { ...prefs, syncEnabled: true } }));
  const before = ui.getState().prefs;
  authorize.mockResolvedValue(false);
  for (const kind of ["export-preferences", "reset-preferences", "sync-now"] as const) {
    const query: SettingsQuery = { target: "x", action: "manage", items: [], operation: { kind } };
    const preview = await call(query);
    expect(preview.result).toBe("preview");
    expect((await call({ ...query, version: preview.version }, kind)).result).toBe("human_only");
  }
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(ui.getState().prefs).toBe(before);
  expect(ui.flush).not.toHaveBeenCalled();
});

it("reports a rejected web installation prompt and a changed installation before launch", async () => {
  const { api, call, authorize } = setup(null);
  const prompt = vi.fn().mockRejectedValue(new DOMException("Gesture expired", "NotAllowedError"));
  let state = "ready";
  Object.assign(api.platform, { webApp: { getState: () => state, prompt } });
  const query: SettingsQuery = { target: "x", action: "manage", items: [], operation: { kind: "install-web" } };
  const preview = await call(query);
  expect(preview.result).toBe("preview");
  expect(prompt).not.toHaveBeenCalled();
  expect(await call({ ...query, version: preview.version }, "deny")).toMatchObject({
    result: "unsupported",
    followUp: "general.installWebApp",
  });
  authorize.mockImplementationOnce(async () => {
    state = "installed";
    return true;
  });
  expect((await call({ ...query, version: (await call(query)).version }, "race")).result).toBe("command_conflict");
  expect((await call(query)).result).toBe("unchanged");
  expect(prompt).toHaveBeenCalledOnce();
});

function fullscreenFixture() {
  const { api, call, confirm, authorize } = setup(null);
  const listeners = new Set<() => void>();
  let active = false;
  const toggle = vi.fn(async () => {});
  const fullscreen = {
    isActive: () => active,
    subscribe(callback: () => void) {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    toggle,
  };
  Object.assign(api.platform, { window: { fullscreen } });
  const query: SettingsQuery = {
    target: "x",
    action: "manage",
    operation: { kind: "fullscreen", active: true },
    items: [],
  };
  return {
    api,
    confirm,
    authorize,
    toggle,
    listeners,
    request: (id?: string) => call(query, id),
    changed(value: boolean) {
      active = value;
      for (const listener of listeners) listener();
    },
  };
}

it("distinguishes Web fullscreen refusal from a lost desktop response", async () => {
  const f = fullscreenFixture();
  expect((await f.request()).result).toBe("preview");
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.toggle).not.toHaveBeenCalled();
  f.toggle.mockRejectedValueOnce(new TypeError("not granted"));
  expect((await f.request("refused")).result).toBe("unsupported");
  f.toggle.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
  expect((await f.request("denied")).result).toBe("unsupported");
  Object.assign(f.api.platform, { kind: "desktop" });
  f.toggle.mockRejectedValueOnce(new TypeError("IPC closed"));
  expect((await f.request("lost")).result).toBe("outcome_unknown");
  expect(f.listeners.size).toBe(0);
});

it("rechecks authorization and the fullscreen state after confirmation", async () => {
  const f = fullscreenFixture();
  f.confirm.mockResolvedValueOnce(false);
  expect((await f.request("cancel")).result).toBe("cancelled");
  f.authorize.mockResolvedValueOnce(false);
  expect((await f.request("revoked")).result).toBe("human_only");
  f.authorize.mockImplementationOnce(async () => {
    f.changed(true);
    return true;
  });
  expect((await f.request("raced")).result).toBe("command_conflict");
  expect(f.toggle).not.toHaveBeenCalled();
});

it("waits for a delayed fullscreen change and releases the listener even when the event never arrives", async () => {
  vi.useFakeTimers();
  try {
    const f = fullscreenFixture();
    Object.assign(f.api.platform, { kind: "desktop" });
    const applied = f.request("delayed");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.listeners.size).toBe(1);
    f.changed(false);
    f.changed(true);
    expect((await applied).result).toBe("applied");
    expect(f.listeners.size).toBe(0);
    expect((await f.request("same")).result).toBe("unchanged");
    f.changed(false);
    const lost = f.request("timeout");
    await vi.advanceTimersByTimeAsync(3000);
    expect((await lost).result).toBe("outcome_unknown");
    expect(f.listeners.size).toBe(0);
    expect(f.toggle).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("supports versioned theme round trips, preserves active IDs and expands typography previews", async () => {
  const { call, ui } = setup(null);
  const use = async (operation: PreferenceOperation, apply = false) => {
    const q: SettingsQuery = { target: "x", action: "manage", operation, items: [] };
    const preview = SettingsReply.parse(await call(q));
    return apply ? SettingsReply.parse(await call({ ...q, version: preview.version }, "save")) : preview;
  };
  expect((await use({ kind: "theme-create", name: "Winter", palette: "iris" }, true)).result).toBe("applied");
  const first = ui.getState().prefs.customThemes[0]!;
  const code = (await use({ kind: "theme-export", id: first.id })).exportCode!;
  expect(code).toBeTruthy();
  expect((await use({ kind: "activate", id: first.id, slot: "light" }, true)).result).toBe("applied");
  expect((await use({ kind: "remove", id: first.id })).result).toBe("command_conflict");
  expect((await use({ kind: "theme-replace", id: first.id, code }, true)).result).toBe("applied");
  expect(ui.getState().prefs.customThemeId).toBe(first.id);
  expect((await use({ kind: "typography", preset: "comfort" })).changes?.length).toBeGreaterThan(0);
  const shortcuts = await use({ kind: "shortcuts" });
  expect(shortcuts.resources?.length).toBeGreaterThan(25);
  expect(shortcuts.resources?.every((x) => x.default !== undefined && x.conflicts !== undefined)).toBe(true);
});
it("does not prompt or change an OS permission during preview and reports an explicit handoff", async () => {
  const { api, call, confirm } = setup(null);
  const openSettings = vi.fn().mockResolvedValue(true);
  const inspect = vi
    .fn()
    .mockResolvedValue({ permissions: [{ id: "microphone", status: "denied", canOpenSettings: true }] });
  Object.assign(api.platform, { systemPermissions: { openSettings, inspect } });
  const q: SettingsQuery = {
    target: "x",
    action: "manage",
    operation: { kind: "permission", id: "microphone", action: "open" },
    items: [],
  };
  const preview = await call(q);
  expect(preview.result).toBe("preview");
  expect(openSettings).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(await call({ ...q, version: preview.version }, "op")).toMatchObject({
    persistence: "handoff",
    followUp: "permissions",
    resources: [{ value: "denied" }],
  });
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("microphone");
});
it("checks the OS grant again after the prompt and invalidates an earlier permission preview", async () => {
  const { api, call, confirm, authorize } = setup(null);
  let status = "not_determined";
  const inspect = async () => ({ permissions: [{ id: "camera", status, canRequest: true }] });
  const request = vi.fn(async () => {
    status = "granted";
    return { triggered: true };
  });
  Object.assign(api.platform, { systemPermissions: { inspect, request } });
  const q: SettingsQuery = {
    target: "x",
    action: "manage",
    operation: { kind: "permission", id: "camera", action: "request" },
    items: [],
  };
  const preview = await call(q);
  expect(preview.result).toBe("preview");
  const commit = () => call({ ...q, version: preview.version }, "op");
  confirm.mockResolvedValueOnce(false);
  expect((await commit()).result).toBe("cancelled");
  authorize.mockResolvedValueOnce(false);
  expect((await commit()).result).toBe("human_only");
  expect(request).not.toHaveBeenCalled();
  expect(await commit()).toMatchObject({
    result: "applied",
    persistence: "handoff",
    resources: [{ id: "camera", value: "granted" }],
  });
  expect((await commit()).result).toBe("command_conflict");
  expect(request).toHaveBeenCalledExactlyOnceWith("camera");
  expect(await call({ ...q, operation: { kind: "permissions" } })).toMatchObject({
    result: "read",
    resources: [{ id: "camera", value: "granted" }],
  });
});
it("returns a valid desktop catalog when the shell omits the silent patch default", async () => {
  const { api, call } = setup(null);
  const defaults = { closeToTray: true, autoUpgradeLocalHost: true };
  const current: typeof defaults & { silentHostPatches?: boolean } = { ...defaults, silentHostPatches: false };
  const setPreferences = vi.fn();
  Object.assign(api.platform, {
    kind: "desktop",
    desktop: {
      getPreferences: async () => ({ ...current }),
      inspectPreferences: async () => ({ defaults }),
      setPreferences,
    },
  });
  const item = { key: "desktop.silentHostPatches" };
  const catalog: SettingsQuery = {
    target: "x",
    action: "get",
    catalog: true,
    items: [{ key: "desktop.closeToTray" }, item],
  };
  const read = async () => SettingsReply.parse(JSON.parse(JSON.stringify(await call(catalog))));
  expect((await read()).changes).toMatchObject([
    { key: "desktop.closeToTray", default: true },
    { ...item, stored: false, effective: false, default: false },
  ]);
  const reset: SettingsQuery = { target: "x", action: "reset", items: [item] };
  const previous = await call(reset);
  expect(previous.result).toBe("unchanged");
  Object.assign(defaults, { silentHostPatches: true });
  expect((await call({ ...reset, version: previous.version }, "stale")).result).toBe("command_conflict");
  expect(await call(reset)).toMatchObject({ result: "preview", changes: [{ stored: true, default: true }] });
  delete current.silentHostPatches;
  expect((await read()).changes).toMatchObject([{ key: "desktop.closeToTray" }]);
  expect((await call(reset)).result).toBe("unsupported");
  expect(setPreferences).not.toHaveBeenCalled();
});
it("distinguishes saved desktop values from OS registration and a locked channel", async () => {
  const { api, call, confirm } = setup(null);
  const prefs = {
    launchAtLogin: false,
    quickEntryShortcut: "Option+Space",
    updateChannel: "stable",
    updateMode: "notify",
  };
  const set = vi.fn(async (patch: object) => ({ prefs: Object.assign(prefs, patch) }));
  const inspect = vi.fn(async () => ({
    launchAtLogin: false,
    quickEntryShortcut: null,
    channelLocked: true,
    validatedShortcut: null,
    defaults: { ...prefs },
  }));
  Object.assign(api.platform, {
    kind: "desktop",
    desktop: { getPreferences: async () => ({ ...prefs }), inspectPreferences: inspect, setPreferences: set },
  });
  const read: SettingsQuery = {
    target: "x",
    action: "get",
    items: [{ key: "desktop.quickEntryShortcut" }, { key: "desktop.updateChannel" }],
  };
  const status = await call(read);
  expect(status.changes).toMatchObject([
    { effective: null, reason: "registration_unknown" },
    { effective: "nightly", reason: "native_override" },
  ]);
  expect(
    (await call({ ...read, action: "set", items: [{ key: "desktop.updateChannel", value: "beta" }] })).result,
  ).toBe("unsupported");
  const q: SettingsQuery = { target: "x", action: "set", items: [{ key: "desktop.launchAtLogin", value: "true" }] };
  const dry = await call(q);
  expect(set).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  const written = await call({ ...q, version: dry.version }, "command");
  expect(written).toMatchObject({
    result: "applied",
    persistence: "saved",
    changes: [{ stored: true, effective: false, reason: "native_override" }],
  });
  expect(set).toHaveBeenCalledOnce();
});
it("rejects privileged reads, reviews remote edits and checks live authorization after consent", async () => {
  const { ui, authorize, confirm, call, query } = setup();
  const get = (key: string) => call({ action: "get", target: "target", items: [{ key }] });
  for (const key of ["desktop.closeToTray", "browser.defaultZoom", "notifications.dndUntil"])
    expect((await get(key)).result).toBe("human_only");
  expect(
    (await call({ action: "manage", target: "target", operation: { kind: "client-status" }, items: [] })).result,
  ).toBe("human_only");
  const version = (await call(query)).version;
  const change = () => call({ ...query, version }, "id");
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(false);
  expect((await change()).result).toBe("cancelled");
  expect(authorize).not.toHaveBeenCalled();
  authorize.mockResolvedValueOnce(false);
  expect((await change()).result).toBe("human_only");
  expect(ui.getState().prefs.appearance).toBe("light");
  expect((await change()).result).toBe("applied");
  expect(ui.getState().prefs.appearance).toBe("dark");
  expect((await change()).result).toBe("command_conflict");
  expect(confirm).toHaveBeenCalledTimes(3);
});
it("keeps a concurrent user edit and rolls back rejected storage writes", async () => {
  const { ui, confirm, call, query } = setup();
  const version = (await call(query)).version;
  confirm.mockImplementationOnce(async () => {
    ui.getState().set((s) => ({ prefs: { ...s.prefs, appearance: "system" } }));
    return true;
  });
  expect((await call({ ...query, version }, "stale")).result).toBe("command_conflict");
  ui.flush = vi.fn(() => false);
  expect((await call({ ...query, version: (await call(query)).version }, "storage")).result).toBe("temporary");
  expect(ui.getState().prefs.appearance).toBe("system");
});
it("restores browser preferences when storage fails", async () => {
  const { ui, call } = setup(null);
  const start = ui.getState().browserData;
  const query: SettingsQuery = { action: "set", target: "here", items: [{ key: "browser.defaultZoom", value: "125" }] };
  const version = (await call(query)).version;
  ui.flush = vi.fn(() => false);
  expect((await call({ ...query, version }, "storage")).result).toBe("temporary");
  expect(ui.getState().browserData).toBe(start);
});
