// Device-local Ambient Backdrop presets & custom wallpaper storage (IndexedDB + memory fallback)
// macOS blends the tint or photo over the live desktop without the opaque canvas.
import { useSyncExternalStore } from "react";
import { normalizeBackdropImage } from "./backdrop-image.ts";

export const AMBIENT_BACKDROP_PRESETS = ["palette", "aurora", "dusk", "botanical", "linen", "custom", "none"] as const;

export type AmbientBackdropPreset = (typeof AMBIENT_BACKDROP_PRESETS)[number] | "mica";

export const DEFAULT_AMBIENT_BACKDROP: AmbientBackdropPreset = "none";

export interface AmbientBackdropMeta {
  id: AmbientBackdropPreset;
  labelKey:
    | "appearance.backdrop.desktop"
    | "appearance.backdrop.mica"
    | "appearance.backdrop.palette"
    | "appearance.backdrop.aurora"
    | "appearance.backdrop.dusk"
    | "appearance.backdrop.botanical"
    | "appearance.backdrop.linen"
    | "appearance.backdrop.custom"
    | "appearance.backdrop.none";
}

export const AMBIENT_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  { id: "none", labelKey: "appearance.backdrop.none" },
  { id: "palette", labelKey: "appearance.backdrop.palette" },
  { id: "aurora", labelKey: "appearance.backdrop.aurora" },
  { id: "dusk", labelKey: "appearance.backdrop.dusk" },
  { id: "botanical", labelKey: "appearance.backdrop.botanical" },
  { id: "linen", labelKey: "appearance.backdrop.linen" },
  { id: "custom", labelKey: "appearance.backdrop.custom" },
] as const;

export const MICA_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  ...AMBIENT_BACKDROP_META.slice(0, 1),
  { id: "mica", labelKey: "appearance.backdrop.mica" },
  ...AMBIENT_BACKDROP_META.slice(1),
];

// Without a tint or photo, macOS shows the native desktop through the window material.
export const NATIVE_BACKDROP_META: readonly AmbientBackdropMeta[] = [
  { id: "none", labelKey: "appearance.backdrop.desktop" },
  ...AMBIENT_BACKDROP_META.filter(({ id }) => id !== "palette" && id !== "none"),
];

export const MAX_WORKBENCH_BACKDROP_BYTES = 12 * 1024 * 1024;
export const MAX_WORKBENCH_BACKDROP_EDGE = 4096;
export const MAX_WORKBENCH_BACKDROP_PIXELS = 12_000_000;

const WORKBENCH_BACKDROP_BUDGET = {
  maxBytes: MAX_WORKBENCH_BACKDROP_BYTES,
  maxEdge: MAX_WORKBENCH_BACKDROP_EDGE,
  maxPixels: MAX_WORKBENCH_BACKDROP_PIXELS,
} as const;

export function isAmbientBackdropPreset(value: unknown): value is AmbientBackdropPreset {
  return (
    value === "mica" || (typeof value === "string" && (AMBIENT_BACKDROP_PRESETS as readonly string[]).includes(value))
  );
}

export const DEFAULT_BACKDROP_BLUR = 20;
export const MAX_BACKDROP_BLUR = 40;

export function defaultBackdropOpacity(native: boolean): number {
  return native ? 70 : 90;
}

const DB_NAME = "ramulus-workbench-backdrop-v1";
const STORE_NAME = "wallpaper";
const RECORD_KEY = "main";
// Only an invalidation token crosses documents. The image stays in IndexedDB.
const REVISION_KEY = "ramulus.workbench.backdrop.revision";
let photoRevision: string | null = null;
let readGeneration = 0;

// Undefined until the first local read, null when no photo is stored.
let memWallpaper: Blob | null | undefined;
let photoUrl: string | null | undefined;
let wallpaperDbPromise: Promise<IDBDatabase | null> | null = null;
const listeners = new Set<() => void>();

function publishPhoto(blob: Blob | null, decodedUrl?: string): void {
  memWallpaper = blob;
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  if (listeners.size === 0) {
    if (decodedUrl) URL.revokeObjectURL(decodedUrl);
    photoUrl = undefined;
    return;
  }
  photoUrl = blob ? (decodedUrl ?? URL.createObjectURL(blob)) : null;
  for (const listener of listeners) listener();
}

function announcePhotoChange(): void {
  try {
    const revision = crypto.getRandomValues(new Uint32Array(2)).join("-");
    localStorage.setItem(REVISION_KEY, revision);
    photoRevision = revision;
  } catch {
    // Storage can be unavailable even when IndexedDB works.
  }
}

function refreshPhoto(): void {
  try {
    const revision = localStorage.getItem(REVISION_KEY);
    if (revision !== photoRevision) {
      photoRevision = revision;
      readGeneration++;
      memWallpaper = undefined;
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = undefined;
      for (const listener of listeners) listener();
    }
  } catch {
    // A session-only image is still usable without local storage.
  }
  if (photoUrl === undefined) {
    void loadWorkbenchCustomBackdrop().then((blob) => {
      if (photoUrl === undefined && listeners.size && blob === memWallpaper) publishPhoto(blob);
    });
  }
}

function onPhotoStorage(event: StorageEvent): void {
  if (event.key === REVISION_KEY || event.key === null) refreshPhoto();
}

// The canvas, settings thumbnail and live preview share one read and one decoded image.
function subscribePhoto(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    window.addEventListener("storage", onPhotoStorage);
    window.addEventListener("pageshow", refreshPhoto);
    refreshPhoto();
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      window.removeEventListener("storage", onPhotoStorage);
      window.removeEventListener("pageshow", refreshPhoto);
      if (photoUrl) URL.revokeObjectURL(photoUrl);
      photoUrl = undefined;
    }
  };
}

/** Share the first store read and URL with React, including when it mounts mid-decode. */
export function watchWorkbenchBackdrop(listener: (url: string | null | undefined) => void): () => void {
  const release = subscribePhoto(() => listener(photoUrl));
  listener(photoUrl);
  return release;
}

function openBackdropDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  if (wallpaperDbPromise) return wallpaperDbPromise;
  let failedSync = false;
  const promise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        db.onclose = () => {
          if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
      req.onblocked = () => {
        if (wallpaperDbPromise === promise) wallpaperDbPromise = null;
        resolve(null);
      };
    } catch {
      failedSync = true;
      resolve(null);
    }
  });
  if (!failedSync) wallpaperDbPromise = promise;
  return promise;
}

async function writePhoto(blob: Blob | null, verify = false): Promise<boolean> {
  const db = await openBackdropDb();
  if (!db) return false;
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    if (blob) store.put(blob, RECORD_KEY);
    else store.delete(RECORD_KEY);
    if (verify) {
      // Check the resulting record in the same transaction so a failure restores the previous photo.
      const read = store.get(RECORD_KEY);
      read.onsuccess = () => {
        const record = read.result;
        if (
          blob
            ? !(record instanceof Blob) || record.size !== blob.size || record.type !== blob.type
            : record !== undefined
        )
          tx.abort();
      };
    }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  return true;
}

/** Decode before asking for consent, then persist the same normalized content the user reviewed. */
export function prepareBackdropForReview(blob: Blob) {
  if (!/^image\/(?:png|jpeg|webp|gif|avif)$/i.test(blob.type) || !blob.size) throw new TypeError("Invalid image");
  return normalizeBackdropImage(blob, WORKBENCH_BACKDROP_BUDGET);
}

/** Validate before replacing the current image. False means session-only storage. */
export async function saveWorkbenchCustomBackdrop(
  blob: Blob,
  options?: { durable: boolean; current: () => boolean; reviewed?: boolean },
): Promise<boolean> {
  if (blob.size > MAX_WORKBENCH_BACKDROP_BYTES) {
    throw new Error("Backdrop image exceeds 12 MiB limit");
  }
  const sourceUrl = URL.createObjectURL(blob);
  let publishedUrl: string | null = null;
  try {
    const normalized = options?.reviewed
      ? blob
      : await normalizeBackdropImage(blob, WORKBENCH_BACKDROP_BUDGET, sourceUrl);
    const url = normalized === blob ? sourceUrl : URL.createObjectURL(normalized);
    publishedUrl = url;
    if (normalized !== blob) URL.revokeObjectURL(sourceUrl);
    if (options && !options.current()) throw new DOMException("Backdrop changed", "AbortError");
    const persisted = await writePhoto(normalized, options?.durable);
    if (!persisted && options?.durable) {
      URL.revokeObjectURL(url);
      return false;
    }
    if (persisted) announcePhotoChange();
    publishPhoto(normalized, url);
    return persisted;
  } catch (error) {
    if (publishedUrl && publishedUrl !== sourceUrl) URL.revokeObjectURL(publishedUrl);
    URL.revokeObjectURL(sourceUrl);
    throw error;
  }
}

/** Inspect the actual stored photo without decoding, publishing, or replacing a legacy image. */
export async function readStoredBackdrop(): Promise<Blob | null> {
  const db = await openBackdropDb();
  return db
    ? await new Promise<Blob | null>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(RECORD_KEY);
          req.onsuccess = () => resolve(req.result instanceof Blob ? req.result : null);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      })
    : null;
}
export async function loadWorkbenchCustomBackdrop(): Promise<Blob | null> {
  if (memWallpaper !== undefined) return memWallpaper;
  const generation = readGeneration;
  const loaded = await readStoredBackdrop();
  // A completed save or removal takes precedence over an earlier read. Normalize
  // legacy blobs too, so old profiles do not bypass the current pixel budget.
  if (generation === readGeneration && memWallpaper === undefined) {
    if (!loaded) {
      memWallpaper = null;
    } else {
      try {
        const normalized = await normalizeBackdropImage(loaded, WORKBENCH_BACKDROP_BUDGET);
        memWallpaper = normalized;
        if (normalized !== loaded) void writePhoto(normalized).catch(() => {});
      } catch {
        memWallpaper = null;
      }
    }
  }
  return memWallpaper ?? null;
}

export async function clearWorkbenchCustomBackdrop(durable = false): Promise<boolean> {
  const stored = await writePhoto(null, durable);
  if (!stored && durable) return false;
  if (stored) announcePhotoChange();
  publishPhoto(null);
  return stored;
}
export function backdropRevision() {
  return photoRevision;
}

const snapshot = () => photoUrl;
const empty = () => null;

export function useWorkbenchCustomBackdropUrl(): string | null | undefined {
  return useSyncExternalStore(subscribePhoto, snapshot, empty);
}

export function resetWorkbenchBackdropMemoryForTest(): void {
  memWallpaper = undefined;
}
