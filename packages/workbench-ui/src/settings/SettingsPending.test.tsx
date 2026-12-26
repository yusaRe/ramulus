import { createHostStore } from "@ramulus/client";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { Workbench } from "../Workbench.tsx";

// Hold only the first Settings import. The real shell and its Suspense boundary stay mounted.
let release: () => void;
const pending = new Promise<void>((resolve) => {
  release = resolve;
});
vi.mock("./Settings.tsx", async (importOriginal) => {
  await pending;
  return importOriginal();
});

it("reserves both Settings columns and keeps a pending first open dismissible", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client);
  const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
  const open = () => fireEvent.keyDown(window, { key: ",", code: "Comma", ...primaryModifier() });
  const nav = ".app[data-settings='on'] > .set-veil > .set-nav";
  try {
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    open();
    expect(view.container.querySelector(`${nav} > [data-variant="sidebar"] .pending-row`)).toBeTruthy();
    expect(view.container.querySelector('.set-main .set-page > [data-variant="list"] .pending-row')).toBeTruthy();
    expect(view.container.querySelector(".set-veil :is(.spin, .brand-emblem, .brand-mark)")).toBeNull();
    expect(screen.getAllByRole("progressbar", { name: "加载中…" })).toHaveLength(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.container.querySelector(".set-veil")).toBeNull();

    open();
    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(view.container.querySelector(".set-veil")).toBeNull();

    open();
    release();
    await waitFor(() => expect(view.container.querySelector(`${nav} .set-search`)).toBeTruthy(), { timeout: 5000 });
    expect(view.container.querySelector(`${nav} .surface-pending`)).toBeNull();
  } finally {
    release();
    view.unmount();
    store.stop();
    client.dispose();
  }
});
