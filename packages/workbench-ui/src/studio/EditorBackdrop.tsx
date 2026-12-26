import {
  isStudioArt,
  type StudioProject,
  type StudioTimeline,
  studioBackdrop,
  studioBackdropPreset,
  studioPalettes,
} from "@ramulus/core";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Seg } from "../settings/controls.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { Slider } from "./EditorTools.tsx";
import { type DesktopWallpaper, recorder } from "./float.ts";
import "./gallery.css";

export type BackdropProps = {
  project: StudioProject;
  timeline: StudioTimeline;
  change: (p: Partial<StudioTimeline>) => void;
  localWalls: File[];
  setLocalWalls: (files: File[]) => void;
  wallInput: string;
  setWallInput: (v: string) => void;
};

type Preset = keyof typeof studioPalettes;
const collections = {
  flow: ["lagoon", "indigo", "nectar", "citron", "cascade", "waves"],
  spring: ["sorbet", "azalea", "lime", "peony", "blossom", "iris"],
  sunset: ["ember", "persimmon", "tangerine", "crimson", "peach", "marigold"],
  peaks: ["alpenglow", "solstice", "sierra", "fjord", "summit", "dawn"],
  glass: ["satin", "aurora", "pulse", "river", "prism", "ribbons"],
  soft: ["mint", "dusk", "apricot", "ocean", "glow", "graphite"],
} as const satisfies Record<string, readonly Preset[]>;
const categories = ["all", "flow", "spring", "sunset", "peaks", "glass", "soft"] as const;
const allWallpapers = Object.values(collections).flat();
const favoritesKey = "ramulus.studio.favoriteWallpapers.v1";
function readFavorites(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(favoritesKey) ?? "[]");
    if (Array.isArray(saved))
      return saved.filter(
        (v): v is string => typeof v === "string" && (allWallpapers.some((p) => p === v) || /^[a-f0-9]{64}$/.test(v)),
      );
  } catch {
    // Preferences may be unavailable in private browsing.
  }
  return [];
}

function Star({ filled }: { filled: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      fill={filled ? "currentColor" : "none"}
    >
      <path d="M12 2.7l2.9 6.1 6.7.8-4.9 4.7 1.2 6.7-5.9-3.2L6.1 21l1.2-6.7-4.9-4.7 6.7-.8Z" />
    </svg>
  );
}

type Category = (typeof categories)[number] | `album:${string}` | "favorites";
type Source = "wallpapers" | "builtin" | "color" | "image";
const solids = ["graphite", "ocean", "mint", "apricot", "glow", "dusk"] as const;
function presetName(t: ReturnType<typeof useT>, preset: Preset) {
  return isStudioArt(preset) ? t(`studio.gallery.${preset}`) : t(`studio.edit.${preset}`);
}
const albumKey = (name: string): Category => `album:${name}`;
function isAlbum(key: Category): key is `album:${string}` {
  return key.startsWith("album:");
}

// Load only the visible collection. A switch drops the remaining work for the previous one.
function useThumbnails(items: DesktopWallpaper[]) {
  const load = recorder()?.wallpaperPreviews;
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!load) return;
    const batch = items
      .filter((i) => thumbs[i.id] === undefined)
      .slice(0, 12)
      .map((i) => i.id);
    if (!batch.length) return;
    let disposed = false;
    void load(batch)
      .catch((): Record<string, string> => ({}))
      .then((results) => {
        if (disposed) return;
        setThumbs((prev) => ({ ...prev, ...Object.fromEntries(batch.map((id) => [id, results[id] ?? ""])) }));
      });
    return () => {
      disposed = true;
    };
  }, [items, load, thumbs]);
  return {
    thumbs,
    reload: () => setThumbs((prev) => Object.fromEntries(Object.entries(prev).filter(([, value]) => value))),
  };
}
function Gallery({
  active,
  choose,
  source,
  setSource,
  children,
  pick,
  enabled,
  pending,
}: {
  active: string | undefined;
  choose: (preset: Preset) => void;
  source: Source | undefined;
  setSource: (source: Source) => void;
  children: ReactNode;
  pick: (item: DesktopWallpaper) => void;
  enabled: boolean;
  pending: string | undefined;
}) {
  const t = useT();
  const bridge = recorder();
  const list = enabled && bridge?.wallpaper && bridge.wallpaperPreviews ? bridge.wallpapers : undefined;
  const [images, setImages] = useState<DesktopWallpaper[]>();
  useEffect(() => {
    if (!list) return;
    let disposed = false;
    void list()
      .catch(() => [])
      .then((items) => {
        if (!disposed) setImages(items);
      });
    return () => {
      disposed = true;
    };
  }, [list]);
  const [album, setAlbum] = useState<Category>();
  const [group, setGroup] = useState<Category>("all");
  const strip = useRef<HTMLDivElement>(null);
  const [favorites, setFavorites] = useState(readFavorites);
  const available = useMemo(() => [...new Set(images?.map((i) => albumKey(i.source)))], [images]);
  const current = images?.find((item) => item.id === active);
  const loading = !!list && !images;
  const installed = !!available.length || loading;
  const mode =
    source === "wallpapers" && !installed
      ? active && !allWallpapers.some((p) => p === active)
        ? "image"
        : "builtin"
      : (source ?? (installed ? "wallpapers" : "builtin"));
  const browsing = mode === "builtin" || mode === "wallpapers";
  const category =
    mode === "wallpapers" ? (album ?? (current ? albumKey(current.source) : (available[0] ?? "all"))) : group;
  const options: Category[] = ["favorites", ...(mode === "wallpapers" ? available : categories)];
  const categoryName = (key: Category) => (isAlbum(key) ? key.slice(6) : t(`studio.gallery.${key}`));
  const setCategory = mode === "wallpapers" ? setAlbum : setGroup;
  // A menu change can select an album outside the visible strip. Scroll only the strip, never the inspector.
  useEffect(() => {
    if (!browsing || (loading && (category === "favorites" || mode === "wallpapers"))) return;
    const row = strip.current;
    const button = row?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    if (!row || !button) return;
    const reveal = () => {
      if (
        button.offsetLeft < row.scrollLeft ||
        button.offsetLeft + button.offsetWidth > row.scrollLeft + row.clientWidth - 12
      )
        row.scrollLeft = button.offsetLeft - (row.clientWidth - button.offsetWidth) / 2;
    };
    reveal();
    if (!globalThis.ResizeObserver) return;
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    return () => observer.disconnect();
  }, [category, browsing, loading, mode]);
  const photos = useMemo(
    () =>
      browsing
        ? (images?.filter((i) =>
            category === "favorites" ? favorites.includes(i.id) : albumKey(i.source) === category,
          ) ?? [])
        : [],
    [category, images, favorites, browsing],
  );
  const { thumbs, reload } = useThumbnails(photos);
  const failed = photos.some((i) => thumbs[i.id] === "");
  const selected = !!active && favorites.includes(active);
  const favoriteAction = t(selected ? "studio.gallery.remove" : "studio.gallery.add");
  const toggleFavorite = () => {
    if (!active) return;
    const next = selected ? favorites.filter((p) => p !== active) : [...favorites, active];
    setFavorites(next);
    try {
      localStorage.setItem(favoritesKey, JSON.stringify(next));
    } catch {
      // Keep the gallery usable for the session when storage is unavailable.
    }
  };
  const presets: readonly (Preset | DesktopWallpaper)[] =
    category === "all"
      ? allWallpapers
      : category === "favorites"
        ? [...photos, ...allWallpapers.filter((p) => favorites.includes(p))]
        : isAlbum(category)
          ? photos
          : collections[category];
  const others = presets.filter((p) => (typeof p === "string" ? p : p.id) !== active);
  const select = (item: Preset | DesktopWallpaper) => (typeof item === "string" ? choose(item) : pick(item));

  const modes: Source[] = installed ? ["wallpapers", "builtin", "color", "image"] : ["builtin", "color", "image"];
  const selectedPreset = allWallpapers.find((p) => p === active);
  const caption = current?.name ?? (selectedPreset ? presetName(t, selectedPreset) : categoryName(category));
  return (
    <div className="vse-gallery vse-library">
      <Seg<Source>
        className="vse-sources"
        label={t("studio.background")}
        value={mode}
        options={modes.map((key) => [key, t(`studio.gallery.${key}`)] as const)}
        onChange={setSource}
      />
      {!browsing ? (
        children
      ) : loading && (mode === "wallpapers" || category === "favorites") ? (
        <SurfacePending variant="inline" />
      ) : (
        <>
          <div className="vse-albums">
            <div className="vse-collections" ref={strip}>
              {options.map((key) => {
                const name = categoryName(key);
                return (
                  <button
                    type="button"
                    key={key}
                    title={name}
                    aria-label={name}
                    aria-pressed={category === key}
                    onClick={() => setCategory(key)}
                  >
                    {key === "favorites" ? <Star filled={category === key} /> : <span className="ell">{name}</span>}
                  </button>
                );
              })}
            </div>
            <select
              className="input sm"
              aria-label={t(mode === "wallpapers" ? "studio.gallery.local" : "studio.gallery.builtin")}
              value={category}
              onChange={(event) => setCategory(event.target.value as Category)}
            >
              {options.map((key) => (
                <option key={key} value={key}>
                  {categoryName(key)}
                </option>
              ))}
            </select>
          </div>
          {failed ? (
            <button type="button" className="btn sm" onClick={reload}>
              {t("common.retry")}
            </button>
          ) : null}
          {presets.length ? (
            <div className="vse-swatches">
              {presets.map((preset) => {
                if (typeof preset !== "string")
                  return (
                    <button
                      type="button"
                      key={preset.id}
                      className="vse-photo"
                      style={thumbs[preset.id] ? { backgroundImage: `url("${thumbs[preset.id]}")` } : undefined}
                      aria-label={preset.name}
                      title={preset.name}
                      aria-pressed={active === preset.id}
                      aria-busy={pending === preset.id || thumbs[preset.id] === undefined}
                      onClick={() => pick(preset)}
                    >
                      {thumbs[preset.id] === "" ? (
                        <Icon name="image" cls="sm" />
                      ) : pending === preset.id ? (
                        <Icon name="clock" cls="sm" />
                      ) : active === preset.id ? (
                        <Icon name="check" cls="sm" />
                      ) : null}
                    </button>
                  );
                const name = presetName(t, preset);
                return (
                  <button
                    type="button"
                    key={preset}
                    style={{ background: studioBackdrop({ backdrop: preset }) }}
                    title={name}
                    aria-label={name}
                    aria-pressed={active === preset}
                    onClick={() => choose(preset)}
                  >
                    {active === preset ? <Icon name="check" cls="sm" /> : null}
                  </button>
                );
              })}
            </div>
          ) : (
            <small className="vse-no-favorites">{t("studio.gallery.empty")}</small>
          )}
          <div className="vse-gallery-actions">
            <span className="ell" title={caption}>
              {pending ? <SurfacePending variant="inline" /> : caption}
            </span>
            <button
              type="button"
              className="ibtn"
              aria-label={t("studio.gallery.random")}
              title={t("studio.gallery.random")}
              disabled={!others.length}
              onClick={() => {
                const pick = others[Math.floor(Math.random() * others.length)];
                if (pick) select(pick);
              }}
            >
              <svg className="i" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M3 6h2.5c5 0 8 12 13 12H21m-3-3 3 3-3 3M3 18h2.5c1.9 0 3.4-1.6 4.7-3.5M14 9.5C15.4 7.5 16.6 6 18.5 6H21m-3-3 3 3-3 3" />
              </svg>
            </button>
            <button
              type="button"
              className="ibtn"
              disabled={!active}
              title={favoriteAction}
              aria-label={favoriteAction}
              aria-pressed={selected}
              onClick={toggleFavorite}
            >
              <Star filled={selected} />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

// Remember only opaque IDs, never file names or paths. A match is a selection
// hint for a wallpaper already referenced by the project, not a source of paths.
const selectionsKey = "ramulus.studio.wallpaperSelections.v1";
function wallpaperSelection(path: string, selected?: string) {
  const asset = /(?:^|\/)background-([a-f0-9-]{36})\/wallpaper\.jpeg$/.exec(path)?.[1];
  if (!asset) return;
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(selectionsKey) ?? "[]");
    const entries = Array.isArray(saved)
      ? saved.filter(
          (pair): pair is [string, string] =>
            Array.isArray(pair) &&
            pair.length === 2 &&
            /^[a-f0-9-]{36}$/.test(pair[0]) &&
            /^[0-9a-f]{64}$/.test(pair[1]),
        )
      : [];
    if (!selected) return entries.find(([key]) => key === asset)?.[1];
    localStorage.setItem(
      selectionsKey,
      JSON.stringify([[asset, selected], ...entries.filter(([key]) => key !== asset)].slice(0, 128)),
    );
  } catch {
    // Project media is still available with storage disabled.
  }
}

// Reuse only paths returned by this Host for this project, across panel and revision changes.
const projectImages = new WeakMap<object, Map<string, Map<string, string>>>();
function pathsFor(host: object, project: StudioProject) {
  const cache = projectImages.get(host) ?? new Map<string, Map<string, string>>();
  const key = JSON.stringify([project.workspaceId, project.id]);
  const paths = cache.get(key) ?? new Map<string, string>();
  cache.delete(key);
  cache.set(key, paths);
  if (cache.size > 8) cache.delete(cache.keys().next().value ?? "");
  projectImages.set(host, cache);
  return paths;
}
const appliedImages = new WeakMap<File, string>();
const previews = new WeakMap<File, string>();
function validImage(file: File) {
  return (
    /\.(png|jpe?g|webp)$/i.test(file.name) &&
    (!file.type || ["image/png", "image/jpeg", "image/webp"].includes(file.type)) &&
    file.size > 0 &&
    file.size <= 32 * 1024 * 1024
  );
}

// Decode one original at a time and keep only small previews in this editor.
function LocalWallpapers({
  files,
  pick,
  clear,
  active,
  pending,
}: {
  files: File[];
  pick: (file: File) => void;
  clear: () => void;
  active: string | undefined;
  pending: boolean;
}) {
  const t = useT();
  const [, refresh] = useState(0);
  useEffect(() => {
    let cancelled = false;
    async function render() {
      if (typeof createImageBitmap !== "function") return;
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 144;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      for (const f of files) {
        if (cancelled) return;
        if (previews.has(f)) continue;
        try {
          const bitmap = await createImageBitmap(f, { resizeWidth: 192, resizeQuality: "medium" });
          try {
            if (cancelled) return;
            const edge = Math.min(bitmap.width, bitmap.height);
            ctx.clearRect(0, 0, 144, 144);
            ctx.drawImage(bitmap, (bitmap.width - edge) / 2, (bitmap.height - edge) / 2, edge, edge, 0, 0, 144, 144);
            previews.set(f, canvas.toDataURL("image/jpeg", 0.88));
            refresh((v) => v + 1);
          } finally {
            bitmap.close();
          }
        } catch {
          /* The file name and the normal Host validation remain available. */
        }
      }
    }
    void render();
    return () => {
      cancelled = true;
    };
  }, [files]);
  return (
    <div className="vse-gallery">
      <div className="vs-row">
        <strong>{t("studio.gallery.local")}</strong>
        <button
          type="button"
          className="ibtn"
          aria-label={t("studio.gallery.clear")}
          title={t("studio.gallery.clear")}
          onClick={clear}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="vse-swatches">
        {files.map((file) => {
          const src = previews.get(file);
          const current = !!active && appliedImages.get(file) === active;
          return (
            <button
              type="button"
              key={`${file.name}:${file.lastModified}:${file.size}`}
              aria-label={file.name}
              title={file.name}
              aria-pressed={current}
              disabled={pending}
              style={src ? { backgroundImage: `url("${src}")`, backgroundSize: "cover" } : undefined}
              onClick={() => pick(file)}
            >
              {current ? <Icon name="check" cls="sm" /> : !src ? <Icon name="image" cls="sm" /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function Backdrop({
  timeline,
  change,
  wallInput,
  setWallInput,
  project,
  localWalls,
  setLocalWalls,
}: BackdropProps) {
  const t = useT();
  const { host } = useShell();
  const upload = host.client.studioWallpaper;
  const chooser = useRef<HTMLInputElement>(null);
  const uploading = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [pendingId, setPendingId] = useState<string>();
  const [images] = useState(() => pathsFor(host, project));
  const selectedId = useMemo(() => {
    if (!timeline.wallpaper) return;
    return [...images].find(([, path]) => path === timeline.wallpaper)?.[0] ?? wallpaperSelection(timeline.wallpaper);
  }, [timeline.wallpaper, images]);
  const [source, setSource] = useState<Source | undefined>(() => {
    if (timeline.wallpaper) return selectedId ? "wallpapers" : "image";
    if (studioBackdropPreset(timeline) === "solid") return "color";
    return timeline.backdrop ? "builtin" : undefined;
  });
  const [error, setError] = useState("");
  const apply = useRef(change);
  apply.current = change;
  useEffect(() => () => uploading.current?.abort(), []);
  const importWallpaper = async (item: File | DesktopWallpaper) => {
    if (!upload) return;
    const photo = "id" in item ? item : undefined;
    uploading.current?.abort();
    const ac = new AbortController();
    uploading.current = ac;
    setPending(true);
    setPendingId(photo?.id);
    setInvalid(false);
    setError("");
    try {
      let path =
        "id" in item ? (selectedId === item.id ? timeline.wallpaper : images.get(item.id)) : appliedImages.get(item);
      if (!path) {
        let file: File;
        if ("id" in item) {
          const bytes = await recorder()?.wallpaper?.(item.id);
          if (ac.signal.aborted) return;
          if (!bytes) throw Error("studio_invalid_wallpaper");
          file = new File([bytes], `${item.name}.jpg`, { type: "image/jpeg" });
        } else file = item;
        if (!validImage(file)) {
          setError(t("studio.edit.uploadType"));
          return;
        }
        path = (await upload(project.workspaceId, project.id, file, ac.signal)).path;
        if (ac.signal.aborted) return;
        if (photo) {
          images.set(photo.id, path);
          wallpaperSelection(path, photo.id);
          if (images.size > 128) images.delete(images.keys().next().value ?? "");
        } else appliedImages.set(file, path);
      }
      setWallInput(path);
      apply.current({ wallpaper: path });
    } catch {
      if (!ac.signal.aborted) setError(t("studio.edit.uploadError"));
    } finally {
      if (!ac.signal.aborted) {
        setPending(false);
        setPendingId(undefined);
        uploading.current = null;
      }
    }
  };
  const [invalid, setInvalid] = useState(false);
  const preset = studioBackdropPreset(timeline);
  const solid = timeline.background ?? "#557e79";
  const choose = (backdrop: NonNullable<StudioTimeline["backdrop"]>, background = solid) => {
    uploading.current?.abort();
    setPending(false);
    setPendingId(undefined);
    setError("");
    change({ backdrop, background, wallpaper: undefined, wallpaperBlur: undefined });
    setInvalid(false);
  };
  return (
    <>
      <input
        type="file"
        multiple
        ref={chooser}
        hidden
        accept="image/png,image/jpeg,image/webp"
        onChange={(e) => {
          const files = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (files.length) setSource("image");
          if (files.length === 1 && files[0]) void importWallpaper(files[0]);
          else if (files.length > 1) {
            const valid = files.filter(validImage);
            setError(valid.length === files.length ? "" : t("studio.edit.uploadType"));
            if (valid.length) setLocalWalls(valid);
          }
        }}
      />
      <Gallery
        active={timeline.wallpaper ? selectedId : preset === "solid" ? undefined : preset}
        choose={choose}
        enabled={!!upload}
        pick={importWallpaper}
        pending={pendingId}
        source={source}
        setSource={setSource}
      >
        {source === "color" ? (
          <>
            <div className="vse-swatches vse-solids">
              {([0, 1, 2] as const).flatMap((i) =>
                solids.map((key) => {
                  const color = studioPalettes[key][i];
                  const selected = !timeline.wallpaper && preset === "solid" && color === solid;
                  return (
                    <button
                      type="button"
                      key={color}
                      style={{ background: color }}
                      aria-label={color}
                      title={color}
                      aria-pressed={selected}
                      onClick={() => choose("solid", color)}
                    >
                      {selected ? <Icon name="check" cls="sm" /> : null}
                    </button>
                  );
                }),
              )}
            </div>
            <div className="vse-color">
              <label>
                <input
                  type="color"
                  value={solid}
                  aria-label={t("studio.edit.color")}
                  onChange={(e) => choose("solid", e.currentTarget.value)}
                />
              </label>
              <button
                type="button"
                aria-pressed={!timeline.wallpaper && studioBackdropPreset(timeline) === "solid"}
                onClick={() => choose("solid")}
              >
                {t("studio.edit.color")}
              </button>
              <code>{solid}</code>
            </div>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn vse-import-wallpaper"
              aria-label={t("studio.edit.upload")}
              disabled={!upload || pending}
              title={!upload ? t("studio.edit.unsupported") : t("studio.edit.uploadType")}
              onClick={() => chooser.current?.click()}
            >
              {pending ? (
                <span className="spin" role="status" aria-label={t("common.loading")} />
              ) : (
                <Icon name="image" cls="sm" />
              )}
              <span>{t("studio.edit.upload")}</span>
            </button>
            {localWalls.length ? (
              <LocalWallpapers
                files={localWalls}
                pick={importWallpaper}
                clear={() => setLocalWalls([])}
                active={timeline.wallpaper}
                pending={pending}
              />
            ) : null}
            <Disclosure summary={t("studio.edit.image")} bodyClassName="vs-stack">
              <div className="vse-wall">
                <label>
                  {t("studio.edit.image")}
                  <input
                    className="input"
                    value={wallInput}
                    placeholder={t("studio.edit.relative")}
                    onChange={(e) => {
                      setInvalid(false);
                      setWallInput(e.target.value);
                    }}
                  />
                </label>
                <button
                  type="button"
                  className="btn sm"
                  disabled={pending || !wallInput.trim()}
                  onClick={() => {
                    const path = wallInput.trim();
                    if (
                      !/\.(?:png|jpe?g|webp)$/i.test(path) ||
                      path.startsWith("/") ||
                      path.includes("\\") ||
                      path.split("/").some((p) => !p || p === ".." || p === ".git")
                    ) {
                      setInvalid(true);
                      return;
                    }
                    change({ wallpaper: path });
                  }}
                >
                  {t("studio.edit.apply")}
                </button>
              </div>
              {invalid ? <small role="alert">{t("studio.edit.relative")}</small> : null}
            </Disclosure>
          </>
        )}
      </Gallery>
      {error ? <small role="alert">{error}</small> : null}
      <div className="vse-adjustments">
        {timeline.wallpaper ? (
          <Slider
            title={t("studio.edit.blur")}
            min={0}
            max={48}
            step={1}
            value={timeline.wallpaperBlur ?? 0}
            change={(wallpaperBlur) => change({ wallpaperBlur })}
          />
        ) : null}
        <Slider
          title={t("studio.padding")}
          max={0.2}
          step={0.005}
          value={timeline.padding ?? 0.05}
          change={(padding) => change({ padding })}
          unit="percent"
        />
        <Slider
          title={t("studio.radius")}
          max={120}
          step={1}
          value={timeline.radius ?? 22}
          change={(radius) => change({ radius })}
        />
        <Slider
          title={t("studio.edit.shadow")}
          value={timeline.shadow ?? 0.48}
          change={(shadow) => change({ shadow })}
          unit="percent"
        />
      </div>
    </>
  );
}
