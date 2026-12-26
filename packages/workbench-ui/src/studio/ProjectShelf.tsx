import { type FileEntry, type StudioAsset, type StudioProject, studioBackdrop, studioDuration } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { useStudioMedia } from "./studio-media.tsx";
import { timecode } from "./timeline.ts";

function ProjectCard({
  project: p,
  busy,
  open,
  workspace,
}: {
  project: StudioProject;
  busy: boolean;
  open: () => void;
  workspace: string;
}) {
  const t = useT(),
    locale = useLocale();
  const ref = useRef<HTMLButtonElement>(null);
  const [seen, setSeen] = useState(false);
  const poster = p.outputs?.cover ?? p.timeline.wallpaper;
  useEffect(() => {
    const node = ref.current;
    if (!node || !poster || seen) return;
    if (!globalThis.IntersectionObserver) {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [poster, seen]);
  const cover = useStudioMedia(workspace, seen ? poster : undefined, p.outputs?.cover ? "stream" : "thumbnail");
  return (
    <button ref={ref} type="button" className="vs-card" data-status={p.status} disabled={busy} onClick={open}>
      <span className="vs-poster" style={{ background: studioBackdrop(p.timeline) }}>
        {cover?.url ? <img src={cover.url} alt="" onError={cover.fail} /> : <Icon name="film" />}
        <time>{timecode(studioDuration(p.timeline), locale, false)}</time>
      </span>
      <b className="ell">{p.title}</b>
      <small>
        <span>
          {p.status === "processing" && p.progress === "render" ? t("studio.shelf.rendering") : t(`studio.${p.status}`)}
        </span>
        {new Date(p.updatedAt).toLocaleDateString(locale, { month: "short", day: "numeric" })}
      </small>
    </button>
  );
}
export function ProjectShelf({
  projects,
  workspace,
  busy,
  open,
}: {
  projects: StudioProject[];
  workspace: string;
  busy: boolean;
  open: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const t = useT();
  const filtered = projects.filter((p) => p.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return (
    <>
      {projects.length > 6 ? (
        <input
          className="input"
          type="search"
          aria-label={t("studio.shelf.filter")}
          placeholder={t("studio.shelf.filter")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      ) : null}
      {filtered.length ? (
        <div className="vs-shelf" data-single={projects.length === 1}>
          {filtered.map((p) => (
            <ProjectCard key={p.id} project={p} workspace={workspace} busy={busy} open={() => open(p.id)} />
          ))}
        </div>
      ) : (
        <div className="vs-empty" role="status">
          {query.trim() ? (
            <Icon name="search" />
          ) : (
            <span className="vs-reel" aria-hidden="true">
              <span style={{ background: studioBackdrop({ backdrop: "lagoon" }) }}>
                <Icon name="play" />
              </span>
            </span>
          )}
          <span>{query.trim() ? t("sidebar.noMatch", { q: query.trim() }) : t("studio.empty")}</span>
        </div>
      )}
    </>
  );
}

type Kind = "screen" | "camera" | "mic" | "system" | "subtitles";
export function SourceInput({
  workspace,
  kind,
  value,
  change,
}: {
  workspace: string;
  kind: Kind;
  value: string;
  change: (value: string) => void;
}) {
  const [dir, setDir] = useState<string | null>(null),
    [files, setFiles] = useState<FileEntry[]>(),
    [failed, setFailed] = useState(false);
  const { host } = useShell(),
    t = useT();
  useEffect(() => {
    if (dir === null) return;
    const ac = new AbortController();
    setFiles(undefined);
    setFailed(false);
    void host.client
      .listFiles(workspace, dir, ac.signal)
      .then((rows) => {
        if (ac.signal.aborted) return;
        const match =
          kind === "subtitles"
            ? /\.(srt|vtt)$/i
            : kind === "camera" || kind === "screen"
              ? /\.(mp4|mov|m4v|webm|mkv|avi)$/i
              : /\.(wav|m4a|mp3|webm|aac|flac|ogg|mp4)$/i;
        setFiles(rows.filter((r) => r.kind === "dir" || match.test(r.name)));
      })
      .catch(() => {
        if (!ac.signal.aborted) setFailed(true);
      });
    return () => ac.abort();
  }, [dir, host, workspace, kind]);
  const label = t(`studio.${kind}`);
  return (
    <div className="vs-source">
      <div className="vs-inline">
        <label className="vs-inline">
          <Icon
            name={
              kind === "screen"
                ? "film"
                : kind === "mic"
                  ? "mic"
                  : kind === "camera"
                    ? "camera"
                    : kind === "system"
                      ? "volume"
                      : "type"
            }
            cls="sm"
          />
          <span>{label}</span>
          <input
            className="input"
            aria-label={label}
            placeholder={kind === "screen" ? t("studio.shelf.video") : t("common.optional")}
            value={value}
            onChange={(e) => change(e.target.value)}
          />
        </label>
        <button
          type="button"
          className="btn ghost sm"
          aria-expanded={dir !== null}
          aria-label={t("studio.shelf.browse", { name: label })}
          onClick={() => setDir(dir === null ? "" : null)}
        >
          <Icon name={dir === null ? "folder" : "x"} cls="sm" />
          {dir === null ? t("studio.shelf.select") : t("common.close")}
        </button>
      </div>
      {dir !== null ? (
        <div className="vs-files">
          {dir ? (
            <button type="button" onClick={() => setDir(dir.split("/").slice(0, -1).join("/"))}>
              <Icon name="left" cls="sm" />
              <span className="ell">{dir}</span>
            </button>
          ) : null}
          {failed ? (
            <small role="alert">{t("studio.shelf.error")}</small>
          ) : !files ? (
            <SurfacePending variant="inline" />
          ) : !files.length ? (
            <small>{t("studio.shelf.empty")}</small>
          ) : (
            files.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => {
                  if (f.kind === "dir") setDir(f.path);
                  else {
                    change(f.path);
                    setDir(null);
                  }
                }}
              >
                <Icon name={f.kind === "dir" ? "folder" : "file"} cls="sm" />
                <span className="ell">{f.name}</span>
              </button>
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

function StudioAssetCard({
  workspace,
  asset,
  busy,
  onSelect,
  onDelete,
}: {
  workspace: string;
  asset: StudioAsset;
  busy: boolean;
  onSelect: (asset: StudioAsset) => void;
  onDelete: (asset: StudioAsset) => void;
}) {
  const t = useT();
  const ref = useRef<HTMLElement>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || !globalThis.IntersectionObserver) {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        setSeen(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const media = useStudioMedia(workspace, seen ? asset.path : undefined);
  return (
    <article ref={ref} className="vs-asset-card">
      <button type="button" className="vs-asset-preview" disabled={busy} onClick={() => onSelect(asset)}>
        {media?.url && asset.kind === "image" ? <img src={media.url} alt="" /> : null}
        {media?.url && asset.kind === "video" ? <video src={media.url} muted preload="metadata" /> : null}
        {!media?.url ? <Icon name={asset.kind === "audio" ? "mic" : "film"} /> : null}
      </button>
      <div className="vs-asset-meta">
        <b className="ell" title={asset.name}>
          {asset.name}
        </b>
        <small>
          {asset.kind} · {Math.max(1, Math.round(asset.size / 1024))} KB
          {asset.referencedBy ? ` · ${t("studio.assets.used", { count: asset.referencedBy })}` : ""}
        </small>
      </div>
      <button
        type="button"
        className="btn sm ghost"
        disabled={busy || asset.referencedBy > 0}
        title={asset.referencedBy > 0 ? t("studio.assets.inUse") : t("studio.assets.delete")}
        onClick={() => onDelete(asset)}
      >
        <Icon name="trash" cls="sm" />
      </button>
    </article>
  );
}

export function StudioAssetShelf({
  workspace,
  assets,
  busy,
  target,
  state,
  onTargetChange,
  onImport,
  onSelect,
  onDelete,
}: {
  workspace: string;
  assets: StudioAsset[];
  state: "loading" | "ready" | "error";
  busy: boolean;
  target: "screen" | "camera" | "mic" | "system" | "subtitles";
  onTargetChange: (target: "screen" | "camera" | "mic" | "system" | "subtitles") => void;
  onImport: (files: FileList) => void;
  onSelect: (asset: StudioAsset) => void;
  onDelete: (asset: StudioAsset) => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <section className="vs-assets" aria-label={t("studio.assets.title")}>
      <div className="vs-row vs-assets-head">
        <div>
          <strong>{t("studio.assets.title")}</strong>
          <small>{t("studio.assets.desc")}</small>
        </div>
        <input
          ref={input}
          hidden
          type="file"
          multiple
          accept="video/*,audio/*,image/*,.srt,.vtt,text/vtt"
          onChange={(event) => {
            if (event.target.files?.length) onImport(event.target.files);
            event.target.value = "";
          }}
        />
        <button type="button" className="btn primary" disabled={busy} onClick={() => input.current?.click()}>
          <Icon name="importData" cls="sm" />
          {t("studio.assets.import")}
        </button>
      </div>
      {assets.length ? (
        <fieldset className="vs-inline vs-asset-targets">
          <legend className="sr-only">{t("studio.assets.useAs")}</legend>
          {(["screen", "camera", "mic", "system", "subtitles"] as const).map((kind) => (
            <button
              key={kind}
              type="button"
              className={`btn sm${target === kind ? " primary" : ""}`}
              aria-pressed={target === kind}
              onClick={() => onTargetChange(kind)}
            >
              {t(`studio.${kind}`)}
            </button>
          ))}
        </fieldset>
      ) : null}
      {assets.length ? (
        <div className="vs-asset-grid">
          {assets.map((asset) => (
            <StudioAssetCard
              key={asset.id}
              workspace={workspace}
              asset={asset}
              busy={busy}
              onSelect={onSelect}
              onDelete={onDelete}
            />
          ))}
        </div>
      ) : (
        <p className="vs-assets-empty" role="status">
          {state === "loading" ? (
            <SurfacePending variant="inline" />
          ) : (
            t(state === "error" ? "studio.shelf.error" : "studio.assets.empty")
          )}
        </p>
      )}
    </section>
  );
}
