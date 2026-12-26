import { useStore } from "zustand";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { controlOptions, selectedControl, settingsControl } from "../model/settings-control.ts";
import { useShell } from "../shell/context.ts";
import { Row, SetSection } from "./controls.tsx";

export function SettingsAccessSection() {
  const api = useShell();
  const t = useT();
  useHostTree((s) => s.hostSources);
  useHostTree((s) => s.connection);
  useHostTree((s) => s.host?.id);
  const control = settingsControl(api.ui);
  const { choice, windowId } = useStore(control);
  const options = controlOptions(api.host);
  const selected = selectedControl(options, choice);
  if (api.synthetic || !options.length) return null;
  return (
    <SetSection setting="set.control.section" title={t("set.control.section")}>
      {options.map((option) => {
        const active = option === selected;
        const toggle = async () => {
          if (active) {
            control.setState({ choice: null, windowId: null });
            return;
          }
          if (!option.ready) return;
          if (!option.local) {
            const allowed = await api.overlays.confirm({
              title: t("set.control.allow", { host: option.name }),
              body: t("set.control.review"),
              ok: t("common.confirm"),
            });
            if (!allowed || control.getState().choice !== choice) return;
          }
          const checked = selectedControl(controlOptions(api.host), option);
          if (checked?.ready) control.setState({ choice: checked, windowId: null });
        };
        return (
          <Row
            key={option.key}
            title={option.name}
            sub={
              active
                ? windowId
                  ? t("set.control.active", { id: windowId })
                  : t("set.control.waiting")
                : t("set.control.off")
            }
          >
            <button
              type="button"
              role="switch"
              className="switch"
              aria-checked={active}
              aria-label={t("set.control.allow", { host: option.name })}
              disabled={!active && !option.ready}
              onClick={() => void toggle()}
            />
          </Row>
        );
      })}
    </SetSection>
  );
}
