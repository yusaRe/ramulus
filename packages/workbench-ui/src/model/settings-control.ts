import type { HostClient, HostStore } from "@ramulus/client";
import { useEffect } from "react";
import { createStore, useStore } from "zustand";
import type { ShellApi } from "../shell/api.ts";
import type { UiStore } from "../state/ui-store.ts";

// Trust belongs to this window and to one grant. Never persist it in imported or synced preferences.
interface Choice {
  client: HostClient;
  key: string;
  epoch: string;
  hostId: string;
}
interface ControlState {
  choice: Choice | null | undefined;
  windowId: string | null;
}
function makeControl() {
  return createStore<ControlState>(() => ({ choice: undefined, windowId: null }));
}
const controls = new WeakMap<UiStore, ReturnType<typeof makeControl>>();
export function settingsControl(ui: UiStore) {
  let control = controls.get(ui);
  if (!control) {
    control = makeControl();
    controls.set(ui, control);
  }
  return control;
}
export interface ControlOption extends Choice {
  name: string;
  local: boolean;
  ready: boolean;
}
export function controlOptions(store: HostStore): ControlOption[] {
  const state = store.getState();
  if (!store.directory) {
    if (!state.host?.compatibility?.features.includes("settings-v1") || !store.client.watchSettings) return [];
    return [
      {
        name: state.host.name,
        hostId: state.host.id,
        key: "local",
        epoch: state.host.dataEpoch ?? "",
        client: store.client,
        ready: state.connection === "live",
        local: true,
      },
    ];
  }
  return (state.hostSources ?? []).flatMap((s) => {
    if (
      !s.enabled ||
      !s.host?.compatibility?.features.includes("settings-v1") ||
      (!s.local && !s.capabilities?.includes("operate"))
    )
      return [];
    const client = store.directory?.clientForHost?.(s.key);
    if (!client?.watchSettings) return [];
    return [
      {
        name: s.alias ?? s.name ?? s.host.name,
        key: s.key,
        client,
        hostId: s.host.id,
        epoch: s.host.dataEpoch ?? "",
        ready: s.connection === "live",
        local: s.local,
      },
    ];
  });
}
export function selectedControl(options: ControlOption[], choice: ControlState["choice"]) {
  if (choice === undefined) return options.find((o) => o.local);
  if (!choice) return;
  return options.find(
    (o) => o.client === choice.client && o.key === choice.key && o.epoch === choice.epoch && o.hostId === choice.hostId,
  );
}

// Called by WorkbenchEffects, which also subscribes to connection, host and hostSources.
export function useSettingsControl(api: ShellApi) {
  const control = settingsControl(api.ui);
  const choice = useStore(control, (s) => s.choice);
  const selected = selectedControl(controlOptions(api.host), choice);
  const target = selected?.ready ? selected.client : undefined;
  const epoch = selected?.epoch;
  const missing = !selected && !!choice;
  useEffect(() => {
    // A later grant with the same name must require a new opt-in.
    if (missing && control.getState().choice === choice) control.setState({ choice: null, windowId: null });
  }, [missing, choice, control]);
  const remote = selected?.local ? null : selected?.name;
  useEffect(() => {
    if (!target?.watchSettings || api.synthetic || epoch === undefined) return;
    const abort = new AbortController();
    const report = (windowId: string | null) => {
      if (!abort.signal.aborted) control.setState({ windowId });
    };
    void import("./remote-settings.tsx").then(({ watchSettings }) =>
      watchSettings(api, target, abort.signal, report, remote ?? null, () => {
        if (!abort.signal.aborted) control.setState({ choice: null, windowId: null });
      }),
    );
    return () => {
      abort.abort();
      control.setState({ windowId: null });
    };
  }, [api, control, epoch, remote, target]);
}
