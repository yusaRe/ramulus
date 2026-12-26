import { preferenceFields, SettingsQuery } from "@ramulus/core";
import { expect, it } from "vitest";
import { defaultPrefs, extractSyncedPrefs } from "../state/ui-store.ts";
import { evaluateSettings } from "./setting-values.ts";

const env = {
  agent: false,
  sync: false,
  reduced: false,
  native: false,
  dark: false,
  compact: false,
  photo: false,
  mica: false,
};
const query = (pairs: Record<string, string>) =>
  SettingsQuery.parse({
    target: "example",
    action: "set",
    items: Object.entries(pairs).map(([key, value]) => ({ key, value })),
  });

it("applies linked font sizes as one change and rejects conflicting or unavailable combinations", () => {
  const prefs = defaultPrefs();
  const linked = evaluateSettings(
    prefs,
    query({ "typography.syncCodeSizes": "true", "typography.monoSize": "17" }),
    env,
  );
  expect(linked.reply.changes?.map((c) => c.key)).toEqual([
    "typography.syncCodeSizes",
    "typography.monoSize",
    "editor.fontSize",
    "terminal.fontSize",
  ]);
  expect(linked.next?.editor.fontSize).toBe(17);
  expect(linked.next?.terminal.fontSize).toBe(17);
  expect(evaluateSettings(linked.next!, query({ "editor.fontSize": "12" }), env).reply.result).toBe("invalid_setting");
  expect(
    evaluateSettings(
      prefs,
      query({ "typography.syncCodeSizes": "true", "terminal.fontSize": "11", "typography.monoSize": "18" }),
      env,
    ).reply.result,
  ).toBe("invalid_setting");
  const split = evaluateSettings(
    linked.next!,
    query({ "editor.fontSize": "12", "typography.syncCodeSizes": "false" }),
    env,
  );
  expect(split.next?.terminal.fontSize).toBe(17);
  expect(split.next?.editor.fontSize).toBe(12);
  for (const key of ["general.haptics", "general.scrollDismissKb"])
    expect(evaluateSettings(prefs, query({ [key]: "true" }), { ...env, touch: false }).reply.result).toBe(
      "unsupported",
    );
  expect(
    evaluateSettings(
      prefs,
      { action: "get", target: "test", items: [{ key: "terminal.cursorStyle" }] },
      { ...env, sync: true },
    ).reply.sync,
  ).toBe("active");
});

it("reports elapsed DND deadlines without altering the stored deadline", () => {
  const p = defaultPrefs();
  p.notifications = { ...p.notifications, dndUntil: Date.now() - 5000 };
  const { reply } = evaluateSettings(
    p,
    { action: "get", target: "here", items: [{ key: "notifications.dndUntil" }] },
    env,
  );
  expect(reply.changes?.[0]).toMatchObject({ stored: p.notifications.dndUntil, effective: "off", reason: "expired" });
});

it("reads every registered scalar without exposing adjacent private data", () => {
  const fields = preferenceFields.filter((f) => !f.key.startsWith("desktop.") && !f.key.startsWith("browser."));
  const p = defaultPrefs();
  const { reply } = evaluateSettings(
    p,
    { target: "example", action: "get", items: fields.map(({ key }) => ({ key })) },
    env,
  );
  expect(reply.result).toBe("read");
  expect(reply.changes).toHaveLength(fields.length);
  expect(JSON.stringify(reply)).not.toContain("composer");
});
it("applies separate dark and light settings and explains accessibility overrides", () => {
  const p = defaultPrefs(),
    q = query({ "appearance.mode": "dark", "appearance.glass.dark": "65", "appearance.backdrop": "botanical" });
  const { next, reply, inverse } = evaluateSettings(p, q, { ...env, reduced: true });
  expect(reply.changes?.[1]).toMatchObject({ stored: 65, effective: 0, reason: "reduced_transparency" });
  expect(reply.changes?.[2]).toMatchObject({ effective: "none", reason: "reduced_transparency" });
  expect(next?.glass).toBe(p.glass);
  expect({ ...next, ...inverse }).toEqual(p);
  expect(p.appearance).toBe("light");
  expect(extractSyncedPrefs(next!).data).toEqual(extractSyncedPrefs(p).data);
});
it("preserves siblings, rejects unsupported values and requires sync consent", () => {
  const p = defaultPrefs();
  const q = query({ "editor.indent": "4", "notifications.quietHours.start": "23:15", "appearance.zoom": "125" });
  const { next, reply } = evaluateSettings(p, q, { ...env, sync: true });
  expect(next?.editor).toEqual({ ...p.editor, indent: 4 });
  expect(next?.notifications.quietHours).toEqual({ ...p.notifications.quietHours, start: "23:15" });
  expect(next?.zoom).toBe(1.25);
  expect(reply.sync).toBe("confirmation_required");
  expect(evaluateSettings(p, q, { ...env, agent: true }).reply.result).toBe("human_only");
  expect(evaluateSettings(p, query({ "appearance.stageScale": "75" }), { ...env, compact: true }).next).toBeUndefined();
  expect(evaluateSettings(p, query({ "appearance.backdrop": "custom" }), env).reply.result).toBe("unsupported");
  expect(evaluateSettings(p, query({ "appearance.backdrop": "mica" }), env).reply.result).toBe("unsupported");
});
it("rejects duplicate, unknown and invalid fields as a single request", () => {
  for (const [key, value] of Object.entries({
    "appearance.glass.dark": "-1",
    "appearance.backdropBlur": "41",
    "appearance.zoom": "251",
    permissions: "full",
    "appearance.accent": "abc",
    "notifications.quietHours.start": "25:00",
  }))
    expect(() => query({ [key]: value })).toThrow();
  const q = query({ "appearance.mode": "system" });
  expect(SettingsQuery.safeParse({ ...q, items: [...q.items, ...q.items] }).success).toBe(false);
});

it("round-trips every declared ordinary preference through the Workbench sanitizer", () => {
  for (const field of preferenceFields) {
    if (field.key.startsWith("desktop.") || field.key.startsWith("browser.")) continue;
    const prefs = defaultPrefs();
    if (field.key.startsWith("appearance.backdrop")) prefs.backdrop = "custom";
    const values = [...(field.values ?? []), field.min, field.max];
    if (field.unit === "HH:mm") values.push("00:30");
    if (field.key === "appearance.accent") values.push("#ab12cd", "default");
    for (const value of values) {
      if (value === undefined) continue;
      const result = evaluateSettings(prefs, query({ [field.key]: String(value) }), {
        ...env,
        photo: true,
        mica: true,
      });
      expect(result.reply.changes?.[0]?.stored, `${field.key} ${String(value)}`).toEqual(value);
      const reset = evaluateSettings(
        result.next!,
        { action: "reset", target: "example", items: [{ key: field.key }] },
        { ...env, photo: true, mica: true },
      );
      const change = reset.reply.changes?.[0];
      expect(change, field.key).toBeDefined();
      expect(change?.stored).toEqual(change?.default);
    }
  }
});
