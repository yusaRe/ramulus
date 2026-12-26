import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { describe, expect, it } from "vitest";
import type { T } from "../i18n.tsx";
import { deviceNames, workspaceLabel } from "./display-names.ts";

describe("Host display names", () => {
  const i18n = createI18n("en");
  const t: T = (key, values) => translate(i18n, key, values);
  it("only replaces built-in names, respecting aliases, custom names and the reported OS", () => {
    const names = deviceNames(
      [
        { key: "one", name: "Ramulus Nightly · This Computer", platform: "linux" },
        { key: "two", name: "Ramulus Nightly · 此 Mac" },
        { key: "three", name: "此电脑", platform: "win32" },
        { key: "four", name: "Ramulus Nightly · This Computer", alias: "  This Mac  " },
        { key: "five", name: "Ramulus Nightly · Studio" },
        { key: "six", name: "This Computer", platform: null },
      ],
      t,
    );
    expect([...names.values()]).toEqual([
      "Linux",
      "Mac",
      "Windows",
      "This Mac",
      "Ramulus Nightly · Studio",
      "Remote Host",
    ]);
  });

  it("only translates the built-in home and keeps custom names untouched", () => {
    const zh = createI18n("zh-CN");
    const text: T = (key, values) => translate(zh, key, values);
    expect(workspaceLabel({ role: "home", name: "Personal Space" }, text)).toBe("个人空间");
    expect(workspaceLabel({ role: "home", name: "My notes" }, text)).toBe("My notes");
    expect(workspaceLabel({ role: null, name: "Personal Space" }, text)).toBe("Personal Space");
  });

  it("keeps duplicate labels distinct through reordering and avoids clashing with a real alias", () => {
    const rows = [
      { key: "z", name: "This Computer", platform: "linux" },
      { key: "a", name: "Ramulus Nightly · 此电脑", platform: "linux" },
      { key: "b", name: "Desk", alias: "Linux 1" },
    ];
    const names = deviceNames(rows, t);
    expect(names.get("a")).toBe("Linux 2");
    expect(names.get("z")).toBe("Linux 3");
    expect(names.get("b")).toBe("Linux 1");
    expect(deviceNames(rows.reverse(), t)).toEqual(names);
  });
});
