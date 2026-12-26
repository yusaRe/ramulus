import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { ErrorBoundary } from "./errors.tsx";
import {
  attemptChunkRecovery,
  CHUNK_RELOAD_GUARD_KEY,
  deferredSurface,
  extractEntryModuleSrc,
  installWebChunkRecovery,
  isChunkLoadError,
  lazyModule,
  recoverableLazy,
  SurfacePending,
} from "./lazy-chunk.tsx";

function createMemoryStorage(): Pick<Storage, "getItem" | "setItem"> & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, val) => {
      map.set(key, val);
    },
  };
}

describe("lazy-chunk recovery & ErrorBoundary", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("keeps the launch mark out of first visits and skips feedback on a warm reopen", async () => {
    const Page = deferredSurface(async () => ({ default: () => <div>Ready</div> }));
    const view = render(
      <I18nProvider i18n={createI18n("en")}>
        <Page />
      </I18nProvider>,
    );
    expect(view.getByRole("progressbar", { name: "Loading…" })).toBeTruthy();
    expect(view.container.querySelectorAll('.surface-pending .loading-dots[aria-hidden="true"] > span')).toHaveLength(
      3,
    );
    expect(view.container.querySelector(".brand-emblem, .swr-bar")).toBeNull();
    await view.findByText("Ready");
    expect(view.container.querySelector(".surface-pending")).toBeNull();
    view.unmount();
    expect(render(<Page />).getByText("Ready")).toBeTruthy();
  });

  it("keeps an inline wait within the control and exposes the localized progress label", () => {
    const { container, getByRole } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <SurfacePending variant="inline" />
      </I18nProvider>,
    );
    expect(getByRole("progressbar", { name: "加载中…" })).toBeTruthy();
    expect(container.querySelector('[data-variant="inline"] > .loading-dots')).toBeTruthy();
    expect(container.querySelector(".stage-empty, .pending-rows, .brand-emblem")).toBeNull();
  });

  it.each(["pane", "lines", "list", "sidebar", "inline"] as const)(
    "keeps a specific read label accessible without printing it in a %s",
    (variant) => {
      const i18n = createI18n("en");
      const { container, getByRole } = render(
        <I18nProvider i18n={i18n}>
          <SurfacePending variant={variant} labelKey="file.loading" />
        </I18nProvider>,
      );
      expect(getByRole("progressbar", { name: i18n.t("file.loading") })).toBeTruthy();
      expect(container.textContent).toBe("");
      expect(container.querySelector('.surface-pending > [aria-hidden="true"]')).toBeTruthy();
    },
  );

  it("identifies dynamic-import / Vite preload chunk errors across browsers without matching regular errors", () => {
    expect(
      isChunkLoadError(
        new TypeError(
          "error loading dynamically imported module: http://100.102.128.85:4317/assets/DocumentPreview-DU-pBqmP.js",
        ),
      ),
    ).toBe(true);
    expect(
      isChunkLoadError(
        new TypeError("Failed to fetch dynamically imported module: https://host/assets/SourcePreview.js"),
      ),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError("Importing a module script failed."))).toBe(true);
    expect(isChunkLoadError(new Error("Unable to preload CSS for /assets/PdfPreview-abc.css"))).toBe(true);
    expect(
      isChunkLoadError(
        new Error(
          'Failed to load module script: Expected a JavaScript module script but the server responded with "text/html"',
        ),
      ),
    ).toBe(true);
    const named = new Error("missing");
    named.name = "ChunkLoadError";
    expect(isChunkLoadError(named)).toBe(true);

    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'foo')"))).toBe(false);
    expect(isChunkLoadError(new Error("Workspace not found"))).toBe(false);
  });

  it("extracts entry module script src regardless of attribute order", () => {
    expect(
      extractEntryModuleSrc(
        '<!doctype html><html><head><script type="module" crossorigin src="/assets/main-NEW123.js"></script></head></html>',
      ),
    ).toBe("/assets/main-NEW123.js");
    expect(extractEntryModuleSrc('<html><script src="/assets/index-ABC.js" type="module"></script></html>')).toBe(
      "/assets/index-ABC.js",
    );
    expect(extractEntryModuleSrc("<html><script src='/legacy.js'></script></html>")).toBeNull();
  });

  it("auto-reloads once on confirmed stale build, respects cooldown, offline, dirty edits, and background mode", async () => {
    const storage = createMemoryStorage();
    const reload = vi.fn();
    let clock = 100_000;
    let dirty = false;
    let online = true;
    let serverHtml = '<script type="module" src="/assets/main-NEW.js"></script>';

    const fakeDoc = {
      querySelectorAll: () => [{ getAttribute: () => "/assets/main-OLD.js" }],
    } as unknown as Document;

    const listeners = new Map<string, Set<EventListener>>();
    const fakeWin = {
      navigator: {
        get onLine() {
          return online;
        },
      },
      location: { reload },
      addEventListener: (type: string, fn: EventListener) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as Window;

    const fetchImpl = vi.fn(
      async () => new Response(serverHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    ) as unknown as typeof fetch;

    const dispose = installWebChunkRecovery({
      win: fakeWin,
      doc: fakeDoc,
      fetchImpl,
      storage,
      reload,
      hasDirtyUnsavedEdits: () => dirty,
      now: () => clock,
      cooldownMs: 30_000,
    });

    const chunkErr = new TypeError(
      "error loading dynamically imported module: http://host/assets/DocumentPreview-OLD.js",
    );

    try {
      // 1. Offline: never auto-reloads.
      online = false;
      expect(await attemptChunkRecovery(chunkErr, "blocking")).toBe("skipped");
      expect(reload).not.toHaveBeenCalled();
      online = true;

      // 2. Unsaved dirty file edits: never auto-reloads over user's edits.
      dirty = true;
      expect(await attemptChunkRecovery(chunkErr, "blocking")).toBe("skipped");
      expect(reload).not.toHaveBeenCalled();
      dirty = false;

      // 3. Background mode with unchanged entry script: skips reload.
      serverHtml = '<script type="module" src="/assets/main-OLD.js"></script>';
      expect(await attemptChunkRecovery(chunkErr, "background")).toBe("skipped");
      expect(reload).not.toHaveBeenCalled();

      // 4. Stale build confirmed via vite:preloadError -> reloads once and stamps cooldown.
      serverHtml = '<script type="module" src="/assets/main-NEW.js"></script>';
      const preloadEv = Object.assign(new Event("vite:preloadError"), { payload: chunkErr });
      for (const fn of listeners.get("vite:preloadError") ?? []) fn(preloadEv);
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(storage.getItem(CHUNK_RELOAD_GUARD_KEY)).toContain("100000");

      // 5. Immediate repeat failure within 30s cooldown -> skipped (no reload loop!).
      clock += 5_000;
      expect(await attemptChunkRecovery(chunkErr, "blocking")).toBe("skipped");
      expect(reload).toHaveBeenCalledTimes(1);

      // 6. After cooldown expires -> reloads cleanly again.
      clock += 31_000;
      expect(await attemptChunkRecovery(chunkErr, "blocking")).toBe("reloading");
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  });

  it("recoverableLazy clears poisoned lazy state so Retry succeeds after a transient failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let attempts = 0;
    const LazyWidget = recoverableLazy(async () => {
      attempts++;
      if (attempts === 1) {
        throw new TypeError("error loading dynamically imported module: http://host/assets/DocumentPreview-tmp.js");
      }
      return {
        default: function LoadedWidget() {
          return <div data-testid="loaded-widget">Recovered content</div>;
        },
      };
    });

    const onReload = vi.fn();
    const { findByRole, findByTestId, getByRole } = render(
      <I18nProvider i18n={createI18n("zh-CN")}>
        <ErrorBoundary label="这里出错了" retry="重试" onReload={onReload}>
          <Suspense fallback={<div>loading</div>}>
            <LazyWidget />
          </Suspense>
        </ErrorBoundary>
      </I18nProvider>,
    );

    const alert = await findByRole("alert");
    expect(alert.textContent).toContain("页面资源已更新");
    expect(alert.textContent).toContain("DocumentPreview-tmp.js");
    // Must not loop during React Suspense unwinding — only 1 attempt before user clicks Retry.
    expect(attempts).toBe(1);

    // Primary button invokes reload.
    fireEvent.click(getByRole("button", { name: "重新加载页面" }));
    expect(onReload).toHaveBeenCalledTimes(1);

    // Secondary Retry button actually re-invokes the lazy loader (not permanently poisoned!).
    fireEvent.click(getByRole("button", { name: "重试" }));
    const loaded = await findByTestId("loaded-widget");
    expect(loaded.textContent).toBe("Recovered content");
    expect(attempts).toBe(2);
  });

  it("renders English stale-chunk recovery copy and preserves normal error UI for regular errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom({ chunk }: { chunk: boolean }): never {
      if (chunk) {
        throw new TypeError("Failed to fetch dynamically imported module: https://host/assets/SourcePreview-old.js");
      }
      throw new Error("Ordinary render crash");
    }

    const { getByRole, queryByRole, rerender } = render(
      <I18nProvider i18n={createI18n("en")}>
        <ErrorBoundary label="Something went wrong" retry="Retry" resetKey="chunk">
          <Boom chunk />
        </ErrorBoundary>
      </I18nProvider>,
    );

    const chunkAlert = getByRole("alert");
    expect(chunkAlert.textContent).toContain("App assets updated");
    expect(getByRole("button", { name: "Reload page" })).toBeTruthy();
    expect(getByRole("button", { name: "Retry" })).toBeTruthy();

    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ErrorBoundary label="Something went wrong" retry="Retry" resetKey="normal">
          <Boom chunk={false} />
        </ErrorBoundary>
      </I18nProvider>,
    );

    const normalAlert = getByRole("alert");
    expect(normalAlert.textContent).toContain("Something went wrong");
    expect(normalAlert.textContent).toContain("Ordinary render crash");
    expect(queryByRole("button", { name: "Reload page" })).toBeNull();
    expect(getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("renders preloaded recoverableLazy and sibling lazyModule exports synchronously without fallback flash", async () => {
    const loads = vi.fn(async () => ({
      Alpha: () => <div data-testid="mod-alpha">Alpha</div>,
      Beta: () => <div data-testid="mod-beta">Beta</div>,
    }));
    const mod = lazyModule(loads);
    const Alpha = mod.pick("Alpha", <div data-testid="fb-alpha">pending</div>);
    const Beta = mod.pick("Beta", <div data-testid="fb-beta">pending</div>);

    await Alpha.preload();
    expect(loads).toHaveBeenCalledTimes(1);

    const { getByTestId, queryByTestId } = render(
      <>
        <Alpha />
        <Beta />
      </>,
    );
    expect(queryByTestId("fb-alpha")).toBeNull();
    expect(queryByTestId("fb-beta")).toBeNull();
    expect(getByTestId("mod-alpha").textContent).toBe("Alpha");
    expect(getByTestId("mod-beta").textContent).toBe("Beta");
    expect(loads).toHaveBeenCalledTimes(1);
  });

  it.each(["waiting", "installing", "timeout", "dirty", "offline"] as const)(
    "waits for worker activation before reloading stale chunks (%s)",
    async (scenario) => {
      vi.useFakeTimers();
      const storage = createMemoryStorage();
      const reload = vi.fn();
      const worker = Object.assign(new EventTarget(), { state: "installing", postMessage: vi.fn() });
      const registration = {
        waiting: scenario === "installing" ? null : worker,
        installing: null as typeof worker | null,
        update: vi.fn(async () => {
          registration.installing = worker;
        }),
      };
      const serviceWorker = Object.assign(new EventTarget(), {
        controller: {},
        getRegistration: async () => registration,
      });
      const navigator = { onLine: true, serviceWorker };
      let dirty = false;
      const dispose = installWebChunkRecovery({
        win: Object.assign(new EventTarget(), { navigator }) as unknown as Window,
        fetchImpl: async () => new Response("<html></html>", { headers: { "content-type": "text/html" } }),
        storage,
        reload,
        hasDirtyUnsavedEdits: () => dirty,
      });
      try {
        const pending = attemptChunkRecovery(new TypeError("Failed to fetch dynamically imported module: x.js"));
        await vi.advanceTimersByTimeAsync(0);
        if (scenario === "installing") {
          expect(registration.update).toHaveBeenCalledOnce();
          expect(worker.postMessage).not.toHaveBeenCalled();
          worker.state = "installed";
          registration.waiting = worker;
          registration.installing = null;
          worker.dispatchEvent(new Event("statechange"));
          await vi.advanceTimersByTimeAsync(0);
        } else {
          expect(registration.update).not.toHaveBeenCalled();
        }
        expect(worker.postMessage).toHaveBeenCalledWith({ type: "ramulus:activate-update" });
        expect(reload).not.toHaveBeenCalled();
        dirty = scenario === "dirty";
        navigator.onLine = scenario !== "offline";
        if (scenario === "timeout") await vi.advanceTimersByTimeAsync(4_000);
        else serviceWorker.dispatchEvent(new Event("controllerchange"));
        if (dirty || !navigator.onLine) {
          expect(await pending).toBe("skipped");
          expect(reload).not.toHaveBeenCalled();
          expect(storage.getItem(CHUNK_RELOAD_GUARD_KEY)).toBeNull();
        } else {
          expect(await pending).toBe("reloading");
          expect(reload).toHaveBeenCalledOnce();
        }
      } finally {
        dispose();
        vi.useRealTimers();
      }
    },
  );
});
