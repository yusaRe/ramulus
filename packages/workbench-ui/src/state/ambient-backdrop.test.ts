import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mobileTopBarFloats } from "../shell/MobileShell.tsx";
import { preloadWindowBackdrop } from "../windows.ts";
import {
  clearWorkbenchCustomBackdrop,
  isAmbientBackdropPreset,
  loadWorkbenchCustomBackdrop,
  MAX_WORKBENCH_BACKDROP_BYTES,
  resetWorkbenchBackdropMemoryForTest,
  saveWorkbenchCustomBackdrop,
  useWorkbenchCustomBackdropUrl,
} from "./ambient-backdrop.ts";

describe("ambient backdrop storage & mobile floating header routing", () => {
  const revisionKey = "ramulus.workbench.backdrop.revision";

  afterEach(async () => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.removeItem(revisionKey);
    await clearWorkbenchCustomBackdrop();
    resetWorkbenchBackdropMemoryForTest();
  });

  it("validates preset names and persists/clears custom wallpaper blobs safely", async () => {
    expect(isAmbientBackdropPreset("palette")).toBe(true);
    expect(isAmbientBackdropPreset("aurora")).toBe(true);
    expect(isAmbientBackdropPreset("custom")).toBe(true);
    expect(isAmbientBackdropPreset("none")).toBe(true);
    expect(isAmbientBackdropPreset("neon")).toBe(false);
    expect(isAmbientBackdropPreset(null)).toBe(false);

    const blob = new Blob(["fake-image"], { type: "image/png" });
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    try {
      await saveWorkbenchCustomBackdrop(blob);
      decode.mockRejectedValueOnce(new Error("Corrupt image"));
      await expect(saveWorkbenchCustomBackdrop(new Blob(["broken"], { type: "image/jpeg" }))).rejects.toThrow(
        "Corrupt image",
      );
      await expect(saveWorkbenchCustomBackdrop(new Blob(["text"], { type: "text/plain" }))).rejects.toThrow();
    } finally {
      decode.mockRestore();
    }
    const loaded = await loadWorkbenchCustomBackdrop();
    expect(loaded).not.toBeNull();
    expect(loaded?.size).toBe(blob.size);

    await clearWorkbenchCustomBackdrop();
    expect(await loadWorkbenchCustomBackdrop()).toBeNull();

    const oversized = new Blob([new Uint8Array(MAX_WORKBENCH_BACKDROP_BYTES + 1)], { type: "image/png" });
    await expect(saveWorkbenchCustomBackdrop(oversized)).rejects.toThrow(/12 MiB/i);
  });

  it("does not publish temporary or stale CLI images over a session-only photo", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const decode = vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const original = new Blob(["original"], { type: "image/png" });
    const replacement = new Blob(["next"], { type: "image/png" });
    await saveWorkbenchCustomBackdrop(original);
    expect(await saveWorkbenchCustomBackdrop(replacement, { durable: true, current: () => true })).toBe(false);
    expect(await clearWorkbenchCustomBackdrop(true)).toBe(false);
    await expect(
      saveWorkbenchCustomBackdrop(replacement, { durable: true, current: () => false }),
    ).rejects.toMatchObject({ name: "AbortError" });
    decode.mockRejectedValueOnce(new Error("bad image"));
    await expect(saveWorkbenchCustomBackdrop(replacement, { durable: true, current: () => true })).rejects.toThrow(
      "bad image",
    );
    expect(await loadWorkbenchCustomBackdrop()).toBe(original);
  });

  it("hands the same wallpaper URL to the first Workbench render and releases it on unmount", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const shell = document.body.appendChild(document.createElement("main"));
    try {
      await preloadWindowBackdrop(shell, { native: true, opacity: null, blur: 100 });
      await saveWorkbenchCustomBackdrop(new Blob(["photo"], { type: "image/png" }));
      const active = renderHook(useWorkbenchCustomBackdropUrl);
      const url = active.result.current;
      expect(url).toBeTruthy();
      expect(shell.style.getPropertyValue("--boot-photo")).toBe(`url(${url})`);
      expect(shell.style.getPropertyValue("--photo-blur")).toBe("40px");
      expect(shell.style.getPropertyValue("--boot-photo-opacity")).toBe("0.7");
      shell.remove();
      active.unmount();
      await waitFor(() => expect(revoke).toHaveBeenCalledWith(url));
    } finally {
      shell.remove();
    }
  });

  it("keeps the palette when storage is empty and releases the boot subscription on startup failure", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const shell = document.body.appendChild(document.createElement("main"));
    const remove = vi.spyOn(window, "removeEventListener");
    try {
      await preloadWindowBackdrop(shell, { native: false, opacity: 90, blur: null });
      expect(shell.style.getPropertyValue("--boot-photo")).toBe("none");
      expect(shell.style.getPropertyValue("--boot-photo-opacity")).toBe("0");
      shell.dataset.bootState = "error";
      await waitFor(() => expect(remove).toHaveBeenCalledWith("storage", expect.any(Function)));
    } finally {
      shell.remove();
    }
  });

  it("discards stale photo URLs on remote changes, including changes while unsubscribed", async () => {
    // Simulate an empty backing store after another document removed the saved photo.
    vi.stubGlobal("indexedDB", undefined);
    vi.spyOn(HTMLImageElement.prototype, "decode").mockResolvedValue(undefined);
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const photo = new Blob(["image"], { type: "image/png" });
    const active = renderHook(useWorkbenchCustomBackdropUrl);
    await act(async () => {
      await saveWorkbenchCustomBackdrop(photo);
    });
    const url = active.result.current;
    expect(url).toBeTruthy();
    act(() => {
      localStorage.setItem(revisionKey, "remote-1");
      window.dispatchEvent(new StorageEvent("storage", { key: revisionKey, newValue: "remote-1" }));
    });
    await waitFor(() => expect(active.result.current).toBeNull());
    expect(revoke).toHaveBeenCalledWith(url);
    active.unmount();

    await saveWorkbenchCustomBackdrop(photo);
    localStorage.setItem(revisionKey, "remote-2");
    const resumed = renderHook(useWorkbenchCustomBackdropUrl);
    await waitFor(() => expect(resumed.result.current).toBeNull());
    expect(await loadWorkbenchCustomBackdrop()).toBeNull();
  });

  it("floats mobile Liquid Glass topbar over scrollable Hub, Conversation, New Agent & Companion views but stays in flow for toolbars/splits", () => {
    expect(mobileTopBarFloats("hub", "workbench", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "create", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "more", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "companion", null, false)).toBe(true);
    expect(mobileTopBarFloats("hub", "companion", "companion-talk:p1", true)).toBe(false);
    expect(mobileTopBarFloats("hub", "computer", null, false)).toBe(true);

    expect(mobileTopBarFloats("detail", "workbench", "agent:a1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "workbench", "new:1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "companion", "companion-talk:p1", false)).toBe(true);
    expect(mobileTopBarFloats("detail", "companion", "companion-empty:p1", false)).toBe(true);

    expect(mobileTopBarFloats("detail", "workbench", "agent:a1", true)).toBe(false);
    expect(mobileTopBarFloats("detail", "workbench", "file:ws1:src/a.ts", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "workbench", "term:t1", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "computer", "computer:c1", false)).toBe(false);
    expect(mobileTopBarFloats("detail", "more", "plans:overview", false)).toBe(false);
  });
});
