// Single-form dialog body: errors from the Host's receipt show at the field; the dialog closes only on success.
import { type ReactNode, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useDeviceEnvironment } from "../shell/environment.ts";
import type { Overlays } from "./overlays.tsx";

interface FieldSpec {
  id: string;
  label: string;
  value?: string;
  placeholder?: string;
  maxLength?: number;
  help?: ReactNode;
  mono?: boolean;
  optional?: boolean;
  /** Renders a select instead of a text input. */
  options?:
    | { value: string; label: string }[]
    | ((values: Record<string, string>) => { value: string; label: string }[]);
  /** A button beside the input (e.g. a native folder picker). */
  action?: { label: string; run: () => Promise<string | null>; enabled?: (values: Record<string, string>) => boolean };
}

export interface FormDialogOptions {
  title: string;
  sub?: ReactNode;
  ok: string;
  fields: FieldSpec[];
  /** Returns an error per field id (or "_" for the form), or null on success. */
  submit: (values: Record<string, string>) => Promise<{ field: string; message: string } | null>;
  extra?: (values: Record<string, string>) => ReactNode;
}

export function formDialog(overlays: Overlays, o: FormDialogOptions) {
  return overlays.dialog((close) => <FormBody o={o} close={close} />, {
    title: o.title,
    ...(o.sub ? { sub: o.sub } : {}),
  });
}

function FormBody({ o, close }: { o: FormDialogOptions; close: () => void }) {
  const t = useT();
  const env = useDeviceEnvironment();
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      o.fields.map((f) => [
        f.id,
        Array.isArray(f.options)
          ? ((f.options.find((op) => op.value === f.value) ?? f.options[0])?.value ?? "")
          : (f.value ?? ""),
      ]),
    ),
  );
  const [error, setError] = useState<{ field: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (id: string, v: string) => {
    setValues((x) => ({ ...x, [id]: v }));
    if (error?.field === id) setError(null);
  };
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    const resolved = { ...values };
    for (const field of o.fields) {
      if (typeof field.options !== "function") continue;
      const options = field.options(values);
      if (!options.some((option) => option.value === values[field.id])) resolved[field.id] = options[0]?.value ?? "";
    }
    let err: { field: string; message: string } | null;
    try {
      err = await o.submit(resolved);
    } catch (error) {
      err = { field: "_", message: formatUserError(error, t) };
    }
    setBusy(false);
    if (err) setError(err);
    else close();
  };
  return (
    <form
      className="dlg-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="dlg-form-fields">
        {o.fields.map((f, i) => {
          const err = error?.field === f.id ? error.message : null;
          const options = typeof f.options === "function" ? f.options(values) : f.options;
          const action = f.action && (f.action.enabled?.(values) ?? true) ? f.action : undefined;
          const input = options ? (
            <select
              id={`fd-${f.id}`}
              className="input"
              value={options.some((option) => option.value === values[f.id]) ? values[f.id] : (options[0]?.value ?? "")}
              onChange={(e) => set(f.id, e.target.value)}
            >
              {options.map((op) => (
                <option key={op.value} value={op.value}>
                  {op.label}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={`fd-${f.id}`}
              className={action ? `${f.mono ? "mono" : ""}` : `input${f.mono ? " mono" : ""}`}
              value={values[f.id] ?? ""}
              placeholder={f.placeholder}
              maxLength={f.maxLength}
              aria-invalid={!!err}
              autoComplete="off"
              // biome-ignore lint/a11y/noAutofocus: desktop keyboard-first dialog entry; gated off on virtual-keyboard devices
              autoFocus={i === 0 && !env.keyboardAware}
              onChange={(e) => set(f.id, e.target.value)}
            />
          );
          return (
            <div className="field" key={f.id}>
              <label htmlFor={`fd-${f.id}`}>
                {f.label}
                {f.optional ? (
                  <span className="dim" style={{ fontWeight: 400 }}>
                    {" "}
                    {t("common.optional")}
                  </span>
                ) : null}
              </label>
              {action ? (
                <div className="input-wrap">
                  {input}
                  <button
                    type="button"
                    className="btn sm"
                    onClick={async () => {
                      const v = await action.run();
                      if (v) set(f.id, v);
                    }}
                  >
                    {action.label}
                  </button>
                </div>
              ) : (
                input
              )}
              {f.help ? <div className="help">{f.help}</div> : null}
              {err ? (
                <div className="err">
                  <Icon name="info" cls="xs" />
                  {err}
                </div>
              ) : null}
            </div>
          );
        })}
        {o.extra?.(values)}
        {error?.field === "_" ? (
          <div className="notice err">
            <Icon name="info" cls="sm" />
            <div>{error.message}</div>
          </div>
        ) : null}
      </div>
      <div className="dlg-f">
        <span className="sp" />
        <button type="button" className="btn ghost" onClick={close}>
          {t("common.cancel")}
        </button>
        <button type="submit" className="btn primary" disabled={busy}>
          {busy ? <span className="spin" /> : null}
          {o.ok}
        </button>
      </div>
    </form>
  );
}
