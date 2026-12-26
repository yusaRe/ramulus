// Resilient dynamic-import chunk recovery for Web/H5 stale-bundle transitions and transient blips.
import {
  type ComponentProps,
  type ComponentType,
  type FunctionComponent,
  type LazyExoticComponent,
  lazy,
  type ReactNode,
  Suspense,
  useRef,
} from "react";
import { hasAnyDirtyFileSession } from "../workbench/model/file-sessions.ts";
import { SurfacePending } from "./SurfacePending.tsx";

export { SurfacePending };

export const CHUNK_RELOAD_GUARD_KEY = "ramulus.chunk-reload.v1";
const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

export type ChunkRecoveryMode = "blocking" | "background";
export type ChunkRecoveryOutcome = "reloading" | "skipped";

type ChunkRecoveryHandler = (error: unknown, mode: ChunkRecoveryMode) => Promise<ChunkRecoveryOutcome>;

const CHUNK_ERROR_PATTERNS: readonly RegExp[] = [
  /error loading dynamically imported module/i,
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /unable to preload css/i,
  /failed to load module script/i,
  /loading (?:css )?chunk [\w-]+ failed/i,
  /dynamically imported module/i,
];

function extractErrorFields(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name || "", message: error.message || "" };
  }
  if (error && typeof error === "object") {
    const obj = error as { name?: unknown; message?: unknown; payload?: unknown; detail?: unknown };
    if (obj.payload !== undefined) return extractErrorFields(obj.payload);
    if (obj.detail !== undefined) return extractErrorFields(obj.detail);
    return {
      name: typeof obj.name === "string" ? obj.name : "",
      message: typeof obj.message === "string" ? obj.message : String(error),
    };
  }
  return { name: "", message: typeof error === "string" ? error : "" };
}

/** Detects dynamic ES module / Vite preload chunk load failures across Chromium, WebKit, and Gecko. */
export function isChunkLoadError(error: unknown): boolean {
  const { name, message } = extractErrorFields(error);
  if (name === "ChunkLoadError") return true;
  return CHUNK_ERROR_PATTERNS.some((re) => re.test(message));
}

/** Extracts the entry `<script type="module" src="...">` URL from an HTML document string. */
export function extractEntryModuleSrc(html: string): string | null {
  const scriptTagRe = /<script\b([^>]*)>/gi;
  let fallback: string | null = null;
  for (const match of html.matchAll(scriptTagRe)) {
    const attrs = match[1] ?? "";
    if (!/\btype\s*=\s*["']module["']/i.test(attrs)) continue;
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const src = srcMatch?.[1]?.trim();
    if (!src) continue;
    if (src.includes("/assets/")) return src;
    fallback ??= src;
  }
  return fallback;
}

/** Reads the currently loaded entry `<script type="module" src="...">` from the active document. */
function currentEntryModuleSrc(doc: Document | undefined = globalThis.document): string | null {
  if (!doc) return null;
  let fallback: string | null = null;
  for (const el of doc.querySelectorAll('script[type="module"][src]')) {
    const src = el.getAttribute("src")?.trim();
    if (!src) continue;
    if (src.includes("/assets/")) return src;
    fallback ??= src;
  }
  return fallback;
}

let activeRecoveryHandler: ChunkRecoveryHandler | null = null;
let inFlightRecovery: Promise<ChunkRecoveryOutcome> | null = null;
const failedLazyResetters = new Set<() => void>();

/** Clears any failed `recoverableLazy` wrappers so the next ErrorBoundary retry/navigation reloads cleanly. */
export function resetFailedLazyChunks(): void {
  for (const reset of failedLazyResetters) reset();
  failedLazyResetters.clear();
}

/** Runs the active Web chunk recovery handler (deduplicating concurrent failures). */
export function attemptChunkRecovery(
  error: unknown,
  mode: ChunkRecoveryMode = "blocking",
): Promise<ChunkRecoveryOutcome> {
  const handler = activeRecoveryHandler;
  if (!handler || !isChunkLoadError(error)) return Promise.resolve("skipped");
  if (!inFlightRecovery) {
    inFlightRecovery = handler(error, mode)
      .catch(() => "skipped" as const)
      .finally(() => {
        inFlightRecovery = null;
      });
  }
  return inFlightRecovery;
}

/** Lazy component wrapper returned by `recoverableLazy` / `deferredSurface` with eager `preload()`. */
// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy<T extends ComponentType<any>> constraint
export type PreloadableComponent<T extends ComponentType<any>> = FunctionComponent<ComponentProps<T>> & {
  preload: () => Promise<void>;
};

/**
 * Drop-in replacement for `React.lazy` that:
 * 1. Triggers guarded automatic page reload when a Host Web rebuild invalidated old chunk hashes;
 * 2. Registers a reset hook on failure so ErrorBoundary retries or tab switches reload cleanly
 *    without permanently poisoning the lazy component or looping during React Suspense unwinding;
 * 3. Caches the resolved component and exposes `.preload()` so preloaded or already-loaded chunks
 *    render synchronously on frame 0 without triggering React 19's 300ms Suspense fallback hold.
 */
// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy<T extends ComponentType<any>> constraint
export function recoverableLazy<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  fallback?: ReactNode,
): PreloadableComponent<T> {
  let Impl: LazyExoticComponent<T> | null = null;
  let Resolved: T | null = null;
  let inFlight: Promise<{ default: T }> | null = null;
  const reset = () => {
    Impl = null;
    Resolved = null;
    inFlight = null;
  };

  const load = (): Promise<{ default: T }> => {
    if (Resolved) return Promise.resolve({ default: Resolved });
    if (!inFlight) {
      inFlight = factory()
        .then((mod) => {
          Resolved = mod.default;
          return mod;
        })
        .catch(async (error) => {
          inFlight = null;
          if (isChunkLoadError(error)) {
            const outcome = await attemptChunkRecovery(error, "blocking");
            if (outcome === "reloading") {
              // Keep Suspense pending while the browser navigates to the fresh asset manifest.
              return new Promise<never>(() => {});
            }
          }
          failedLazyResetters.add(reset);
          throw error;
        });
    }
    return inFlight;
  };

  const getImpl = () => {
    if (!Impl) Impl = lazy(load);
    return Impl;
  };

  // biome-ignore lint/correctness/noComponentHookFactories: module-level lazy component wrapper factory
  const RecoverableLazy = function RecoverableLazy(props: ComponentProps<T>) {
    // Keep the element type stable across the lifetime of this mount so resolving
    // asynchronously mid-interaction never unmounts and remounts the loaded surface.
    const mountedSyncRef = useRef(Boolean(Resolved));
    if (mountedSyncRef.current && Resolved) {
      const SyncComponent = Resolved;
      // biome-ignore lint/suspicious/noExplicitAny: generic ComponentProps<T> forwarding to resolved component
      return <SyncComponent {...(props as any)} />;
    }
    const Component = getImpl();
    // biome-ignore lint/suspicious/noExplicitAny: generic ComponentProps<T> forwarding to LazyExoticComponent<T>
    const content = <Component {...(props as any)} />;
    return fallback === undefined ? content : <Suspense fallback={fallback}>{content}</Suspense>;
  } as PreloadableComponent<T>;

  RecoverableLazy.preload = (): Promise<void> =>
    load().then(
      () => undefined,
      () => undefined,
    );

  return RecoverableLazy;
}

/** A first visit only suspends this pane. Other panes, tab labels and navigation remain interactive. */
// biome-ignore lint/suspicious/noExplicitAny: preserve the concrete component and its props across the dynamic import
export function deferredSurface<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
  fallback: ReactNode = <SurfacePending />,
): PreloadableComponent<T> {
  return recoverableLazy(factory, fallback);
}

/**
 * Shares one cached dynamic-import promise across sibling exports of the same lazy module so
 * preloading or resolving any slot resolves every sibling export synchronously on frame 0.
 */
export function lazyModule<M extends object>(loader: () => Promise<M>) {
  let resolved: M | null = null;
  let inFlight: Promise<M> | null = null;

  const load = (): Promise<M> => {
    if (resolved) return Promise.resolve(resolved);
    if (!inFlight) {
      inFlight = loader().then(
        (mod) => {
          resolved = mod;
          return mod;
        },
        (error) => {
          inFlight = null;
          throw error;
        },
      );
    }
    return inFlight;
  };

  const preload = (): Promise<void> =>
    load().then(
      () => undefined,
      () => undefined,
    );

  // biome-ignore lint/suspicious/noExplicitAny: preserve concrete component props across shared lazy module
  const pick = <K extends keyof M, T extends ComponentType<any> = Extract<M[K], ComponentType<any>>>(
    key: K,
    fallback?: ReactNode,
  ): PreloadableComponent<T> => {
    const Lazy = recoverableLazy<T>(() => load().then((mod) => ({ default: mod[key] as unknown as T })), fallback);
    // biome-ignore lint/correctness/noComponentHookFactories: module-level lazy component wrapper factory
    const Picked = function PickedLazy(props: ComponentProps<T>) {
      const mountedSyncRef = useRef(Boolean(resolved));
      if (mountedSyncRef.current && resolved) {
        const SyncComponent = resolved[key] as unknown as T;
        // biome-ignore lint/suspicious/noExplicitAny: generic ComponentProps<T> forwarding to resolved component
        return <SyncComponent {...(props as any)} />;
      }
      return <Lazy {...props} />;
    } as PreloadableComponent<T>;
    Picked.preload = preload;
    return Picked;
  };

  return { load, preload, pick };
}

export interface WebChunkRecoveryOptions {
  win?: Pick<Window, "addEventListener" | "removeEventListener" | "location" | "navigator"> | undefined;
  doc?: Document | undefined;
  fetchImpl?: typeof fetch | undefined;
  storage?: Pick<Storage, "getItem" | "setItem"> | null | undefined;
  reload?: (() => void) | undefined;
  hasDirtyUnsavedEdits?: (() => boolean) | undefined;
  now?: (() => number) | undefined;
  cooldownMs?: number | undefined;
  probeUrl?: string | undefined;
}

// A normal navigation can still return the old cached document. Give the replacement
// worker a single bounded window to install and take control before falling back to reload.
async function activateServiceWorkerUpdate(win: WebChunkRecoveryOptions["win"]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribe: (() => void) | undefined;
  try {
    const sw = win?.navigator.serviceWorker;
    if (!sw?.controller) return;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Service worker update timed out")), 4_000);
    });
    const wait = <T,>(task: Promise<T>) => Promise.race([task, timeout]);
    const once = (target: EventTarget, event: string) =>
      new Promise<void>((resolve) => {
        const done = () => resolve();
        target.addEventListener(event, done, { once: true });
        unsubscribe = () => target.removeEventListener(event, done);
      });
    const registration = await wait(sw.getRegistration());
    if (!registration) return;
    if (!registration.waiting && !registration.installing) await wait(registration.update());
    const installing = registration.installing;
    if (!registration.waiting && installing?.state === "installing") {
      await wait(once(installing, "statechange"));
    }
    if (!registration.waiting) return;
    const changed = once(sw, "controllerchange");
    registration.waiting.postMessage({ type: "ramulus:activate-update" });
    await wait(changed);
  } catch {
    // Worker registration, activation or messaging may be unavailable.
  } finally {
    clearTimeout(timer);
    unsubscribe?.();
  }
}

function readLastReloadAt(storage: Pick<Storage, "getItem"> | null): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CHUNK_RELOAD_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: unknown };
    return typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : null;
  } catch {
    return null;
  }
}

function writeLastReloadAt(storage: Pick<Storage, "setItem"> | null, at: number): void {
  if (!storage) return;
  try {
    storage.setItem(CHUNK_RELOAD_GUARD_KEY, JSON.stringify({ at }));
  } catch {
    // Ignore private-mode / storage quota failures
  }
}

/**
 * Installs Web/H5 chunk-load recovery on `vite:preloadError` and `recoverableLazy` boundaries.
 * Reloads at most once per cooldown window after verifying Host reachability (and skips auto-reload
 * when offline or when unsaved in-memory file edits exist, letting ErrorBoundary show manual reload).
 */
export function installWebChunkRecovery(options: WebChunkRecoveryOptions = {}): () => void {
  const win = options.win ?? (typeof window !== "undefined" ? window : undefined);
  const doc = options.doc ?? (typeof document !== "undefined" ? document : undefined);
  const fetchImpl = options.fetchImpl ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);
  const storage =
    options.storage !== undefined ? options.storage : typeof sessionStorage !== "undefined" ? sessionStorage : null;
  const reload = options.reload ?? (() => win?.location?.reload());
  const hasDirtyUnsavedEdits = options.hasDirtyUnsavedEdits ?? hasAnyDirtyFileSession;
  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? CHUNK_RELOAD_COOLDOWN_MS;
  const probeUrl = options.probeUrl ?? "/";

  const isOnline = () => win?.navigator?.onLine !== false;
  const handler: ChunkRecoveryHandler = async (error, mode) => {
    if (!isChunkLoadError(error)) return "skipped";
    if (!isOnline()) return "skipped";
    if (hasDirtyUnsavedEdits()) return "skipped";

    const currentTime = now();
    const lastAt = readLastReloadAt(storage);
    if (lastAt !== null && currentTime - lastAt < cooldownMs) {
      return "skipped";
    }

    if (!fetchImpl) return "skipped";
    try {
      const response = await fetchImpl(probeUrl, {
        cache: "no-store",
        headers: { accept: "text/html" },
      });
      if (!response.ok) return "skipped";
      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      if (contentType && !contentType.includes("text/html")) return "skipped";

      const html = await response.text();
      const freshEntry = extractEntryModuleSrc(html);
      const currentEntry = currentEntryModuleSrc(doc);
      const buildChanged = Boolean(freshEntry && currentEntry && freshEntry !== currentEntry);

      if (mode === "background" && !buildChanged) {
        return "skipped";
      }
    } catch {
      return "skipped";
    }

    await activateServiceWorkerUpdate(win);
    if (activeRecoveryHandler !== handler || hasDirtyUnsavedEdits() || !isOnline()) return "skipped";
    writeLastReloadAt(storage, now());
    reload();
    return "reloading";
  };

  activeRecoveryHandler = handler;

  const onPreloadError = (event: Event) => {
    const payload = (event as { payload?: unknown }).payload ?? (event as CustomEvent).detail ?? event;
    if (!isChunkLoadError(payload)) return;
    void attemptChunkRecovery(payload, "blocking");
  };

  win?.addEventListener("vite:preloadError", onPreloadError);

  return () => {
    win?.removeEventListener("vite:preloadError", onPreloadError);
    if (activeRecoveryHandler === handler) {
      activeRecoveryHandler = null;
      inFlightRecovery = null;
    }
  };
}
