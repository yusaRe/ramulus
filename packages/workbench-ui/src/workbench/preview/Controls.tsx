import { observeElementRect, type Virtualizer } from "@tanstack/react-virtual";
import { type CSSProperties, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { copyClientText, saveClientFile } from "../../platform-io.ts";
import { ShellContext, TabVisibilityContext, useTabHidden } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { beginShellResize } from "../../shell/resize-phase.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { useHoldRepeat } from "../../ui/use-hold-repeat.ts";
import { PreviewHeaderScope } from "./header-slot.tsx";

const DEFAULT_COPY_DONE_MS = 1500;

/** Tracks brief inline confirmation state (`data-copied="true"`) on icon copy buttons. */
export function useCopyFeedback(resetKey?: string, durationMs = DEFAULT_COPY_DONE_MS) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => () => clear(), [clear]);

  const prevResetKeyRef = useRef(resetKey);
  useEffect(() => {
    if (prevResetKeyRef.current === resetKey) return;
    prevResetKeyRef.current = resetKey;
    clear();
    setCopied(false);
  }, [resetKey, clear]);

  const markCopied = useCallback(() => {
    setCopied(true);
    clear();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, durationMs);
  }, [clear, durationMs]);

  return { copied, markCopied };
}

/** Icon button for copy actions that smoothly morphs into a spring checkmark on success. */
export function CopyActionButton({
  copied,
  disabled = false,
  label,
  copiedLabel,
  cls = "",
  iconCls = "sm",
  onClick,
}: {
  copied: boolean;
  disabled?: boolean;
  label: string;
  copiedLabel: string;
  cls?: string;
  iconCls?: string;
  onClick: () => void;
}) {
  const tip = copied ? copiedLabel : label;
  return (
    <button
      type="button"
      className={`ibtn copy-btn${cls ? ` ${cls}` : ""}`}
      data-copied={copied ? "true" : undefined}
      disabled={disabled}
      data-tip={tip}
      aria-label={tip}
      onClick={onClick}
    >
      <span className="copy-ic is-copy" aria-hidden="true">
        <Icon name="copy" cls={iconCls} />
      </span>
      <span className="copy-ic is-check" aria-hidden="true">
        <Icon name="check" cls={iconCls} />
      </span>
    </button>
  );
}

/** Click-to-copy file name button inside `.fv-head .fv-path` with inline checkmark confirmation. */
export function FileNameCopyButton({
  name,
  resetKey,
  copied: controlledCopied,
  onClick,
}: {
  name: string;
  resetKey?: string;
  copied?: boolean;
  onClick?: () => void;
}) {
  const t = useT();
  const api = useContext(ShellContext);
  const internalCopy = useCopyFeedback(resetKey ?? name);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const copied = controlledCopied ?? internalCopy.copied;
  const copyLabel = t("file.copyName");
  const copiedLabel = t("file.nameCopied");
  const tip = copied ? copiedLabel : copyLabel;

  const handleClick = () => {
    if (onClick) {
      onClick();
      return;
    }
    void copyClientText(name, api?.platform).then((ok) => {
      if (!mountedRef.current) return;
      if (ok) {
        if (api) triggerHaptic(api.platform, api.ui, "light");
        internalCopy.markCopied();
        api?.overlays.toast(copiedLabel, { kind: "ok" });
      } else {
        api?.overlays.toast(t("common.copyFailed"), { kind: "err" });
      }
    });
  };

  return (
    <button
      type="button"
      className="fv-name-btn"
      data-copied={copied ? "true" : undefined}
      title=""
      data-tip={tip}
      aria-label={copied ? copiedLabel : `${copyLabel}: ${name}`}
      onClick={handleClick}
    >
      <b className="fv-name-text">{name}</b>
      <span className="fv-name-ic" aria-hidden="true">
        <span className="copy-ic is-copy">
          <Icon name="copy" cls="xs" />
        </span>
        <span className="copy-ic is-check">
          <Icon name="check" cls="xs" />
        </span>
      </span>
    </button>
  );
}

export type PreviewSkeletonKind =
  "code" | "document" | "image" | "video" | "audio" | "pdf" | "table" | "json" | "slide" | "generic";

const TABLE_SKELETON_ROWS = [
  { id: "head", isHead: true },
  { id: "r1", isHead: false },
  { id: "r2", isHead: false },
  { id: "r3", isHead: false },
  { id: "r4", isHead: false },
  { id: "r5", isHead: false },
  { id: "r6", isHead: false },
  { id: "r7", isHead: false },
] as const;

const CODE_SKELETON_LINES = [
  { id: "l1", pct: 62 },
  { id: "l2", pct: 44 },
  { id: "l3", pct: 78 },
  { id: "l4", pct: 52 },
  { id: "l5", pct: 86 },
  { id: "l6", pct: 38 },
  { id: "l7", pct: 70 },
  { id: "l8", pct: 58 },
  { id: "l9", pct: 82 },
  { id: "l10", pct: 46 },
] as const;

/** Content-shaped Ramulus breathing skeleton for file previews, avoiding abrupt blank-to-content jumps. */
export function VideoLoadingStatus({ buffering = false }: { buffering?: boolean }) {
  const t = useT();
  return (
    <div
      className={`preview-video-status-pill is-loading${buffering ? " is-buffering" : ""}`}
      role="status"
      aria-label={t(buffering ? "preview.buffering" : "genui.kit.loadingMedia")}
    >
      <span className="spin" aria-hidden="true" />
    </div>
  );
}

export function PreviewSkeleton({ kind = "generic", label }: { kind?: PreviewSkeletonKind; label?: string }) {
  const t = useT();
  if (kind === "video") {
    // Reserve the actual picture and transport slots while the ticket,
    // decoder or lazy player chunk is still pending.
    return (
      <div className="preview-body" data-media-kind="video" aria-busy="true">
        <div className="preview-scroll preview-media preview-media-video">
          <div className="preview-video-shell" data-ready="false">
            <div className="preview-video-el" aria-hidden="true" />
            <VideoLoadingStatus />
            <div className="preview-video-hud" aria-hidden="true">
              <div className="preview-scrub">
                <div className="preview-scrub-rail" />
              </div>
              <div className="preview-video-controls" />
            </div>
          </div>
        </div>
      </div>
    );
  }
  if (kind === "generic") {
    return (
      <div className="empty-note preview-status" role="status" aria-label={label ?? t("file.loading")}>
        <span className="spin" aria-hidden="true" />
      </div>
    );
  }
  return (
    <div className="preview-skel" data-kind={kind} role="status" aria-label={label ?? t("file.loading")}>
      <div className="preview-skel-bar" aria-hidden="true">
        <span className="preview-skel-pill is-w-md" />
        <span className="preview-skel-pill is-w-sm" />
        <span className="preview-skel-spacer" />
        <span className="preview-skel-pill is-w-xs" />
      </div>
      {kind === "image" ? (
        <div className="preview-skel-stage" aria-hidden="true">
          <div className="preview-skel-media">
            <span className="preview-skel-glyph">
              <Icon name="poster" />
            </span>
          </div>
        </div>
      ) : kind === "audio" ? (
        <div className="preview-skel-stage" aria-hidden="true">
          <div className="preview-skel-audio">
            <span className="preview-skel-circle" />
            <span className="preview-skel-line is-w-md" />
            <span className="preview-skel-line is-w-full" />
          </div>
        </div>
      ) : kind === "pdf" || kind === "slide" ? (
        <div className="preview-skel-stage" aria-hidden="true">
          <div className={`preview-skel-page${kind === "slide" ? " is-slide" : ""}`}>
            <span className="preview-skel-line is-h is-w-md" />
            <span className="preview-skel-line is-w-full" />
            <span className="preview-skel-line is-w-lg" />
            <span className="preview-skel-line is-w-full" />
            <span className="preview-skel-line is-w-sm" />
          </div>
        </div>
      ) : kind === "table" ? (
        <div className="preview-skel-grid" aria-hidden="true">
          {TABLE_SKELETON_ROWS.map((row) => (
            <div key={row.id} className={`preview-skel-row${row.isHead ? " is-head" : ""}`}>
              <span className="preview-skel-cell is-w-xs" />
              <span className="preview-skel-cell is-w-md" />
              <span className="preview-skel-cell is-w-lg" />
              <span className="preview-skel-cell is-w-md" />
            </div>
          ))}
        </div>
      ) : kind === "document" ? (
        <div className="preview-skel-doc" aria-hidden="true">
          <span className="preview-skel-line is-h is-w-md" />
          <span className="preview-skel-line is-w-full" />
          <span className="preview-skel-line is-w-full" />
          <span className="preview-skel-line is-w-lg" />
          <div className="preview-skel-block" />
          <span className="preview-skel-line is-w-full" />
          <span className="preview-skel-line is-w-md" />
        </div>
      ) : (
        <div className="preview-skel-code" aria-hidden="true">
          {CODE_SKELETON_LINES.map((line) => (
            <div key={line.id} className="preview-skel-code-row">
              <span className="preview-skel-ln" />
              <span className="preview-skel-line" style={{ width: `${line.pct}%` }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function PreviewStatus({
  title,
  error,
  tone = "error",
  retry,
  extraActions,
  skeletonKind,
}: {
  title?: string | undefined;
  error?: string;
  tone?: "error" | "info";
  retry?: (() => void) | undefined;
  extraActions?: ReactNode;
  skeletonKind?: PreviewSkeletonKind | undefined;
}) {
  const t = useT();
  return error === undefined ? (
    <PreviewSkeleton kind={skeletonKind ?? "generic"} />
  ) : (
    <EmptyState
      surface="stage"
      scene={tone === "info" ? "files" : "error"}
      tone={tone === "info" ? "attention" : "error"}
      role="status"
      className="preview-status"
      title={title ?? t("file.unreadable")}
      body={error}
      actions={
        retry || extraActions ? (
          <>
            {extraActions}
            {retry ? (
              <button type="button" className="btn sm" onClick={retry}>
                {t("common.retry")}
              </button>
            ) : null}
          </>
        ) : undefined
      }
    />
  );
}

export function PreviewPager({ page, pages, onChange }: { page: number; pages: number; onChange(n: number): void }) {
  const t = useT();
  const shell = useContext(ShellContext);
  const prevHold = useHoldRepeat({
    disabled: page <= 1,
    onStep: () => onChange(Math.max(1, page - 1)),
    haptic: () => triggerHaptic(shell?.platform, shell?.ui, "selection"),
  });
  const nextHold = useHoldRepeat({
    disabled: page >= pages,
    onStep: () => onChange(Math.min(pages, page + 1)),
    haptic: () => triggerHaptic(shell?.platform, shell?.ui, "selection"),
  });
  const [draft, setDraft] = useState(() => String(page));
  useEffect(() => {
    setDraft(String(page));
  }, [page]);
  return (
    <fieldset className="preview-control" aria-label={t("preview.pagination")}>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("preview.previous")}
        aria-keyshortcuts="ArrowLeft"
        data-tip={`${t("preview.previous")} (←)`}
        disabled={page <= 1}
        {...prevHold.bind}
      >
        <Icon name="chev" cls="sm preview-prev" />
      </button>
      {pages > 1 ? (
        <input
          className="input preview-page-number num"
          type="number"
          inputMode="numeric"
          min={1}
          max={pages}
          value={draft}
          aria-label={t("preview.page")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          onBlur={(e) => {
            const value = e.currentTarget.valueAsNumber;
            if (Number.isInteger(value) && value >= 1 && value <= pages) onChange(value);
            else setDraft(String(page));
          }}
        />
      ) : (
        <span className="num">{page}</span>
      )}
      <span className="preview-meta num">/ {pages}</span>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("preview.next")}
        aria-keyshortcuts="ArrowRight"
        data-tip={`${t("preview.next")} (→)`}
        disabled={page >= pages}
        {...nextHold.bind}
      >
        <Icon name="chev" cls="sm" />
      </button>
    </fieldset>
  );
}

const zoomValues = ["fit", "fit-width", "50", "75", "100", "125", "150", "200", "300"] as const;
export type PreviewZoom = (typeof zoomValues)[number];
const numericZoomSteps = ["50", "75", "100", "125", "150", "200", "300"] as const;

export function stepZoom(current: PreviewZoom, dir: -1 | 1, currentPercent?: number): PreviewZoom {
  const pct = current === "fit" || current === "fit-width" ? (currentPercent ?? 100) : Number(current);
  if (dir > 0) {
    const next = numericZoomSteps.find((v) => Number(v) > pct + 1);
    return next ?? "300";
  }
  const prev = [...numericZoomSteps].reverse().find((v) => Number(v) < pct - 1);
  return prev ?? "50";
}

export function PreviewZoomSelect({
  zoom,
  onChange,
  includeFitWidth = false,
  currentPercent,
  compact = false,
}: {
  zoom: PreviewZoom;
  onChange(zoom: PreviewZoom): void;
  includeFitWidth?: boolean;
  currentPercent?: number | undefined;
  compact?: boolean;
}) {
  const t = useT();
  const shell = useContext(ShellContext);
  const options = includeFitWidth ? zoomValues : zoomValues.filter((v) => v !== "fit-width");
  const labelFor = (value: PreviewZoom) =>
    value === "fit" ? t("preview.fit") : value === "fit-width" ? t("preview.fitWidth") : `${value}%`;
  const activeLabel =
    (zoom === "fit" || zoom === "fit-width") && currentPercent !== undefined ? `${currentPercent}%` : labelFor(zoom);
  const zoomOutHold = useHoldRepeat({
    disabled: compact || zoom === "50",
    onStep: () => onChange(stepZoom(zoom, -1, currentPercent)),
    haptic: () => triggerHaptic(shell?.platform, shell?.ui, "selection"),
  });
  const zoomInHold = useHoldRepeat({
    disabled: compact || zoom === "300",
    onStep: () => onChange(stepZoom(zoom, 1, currentPercent)),
    haptic: () => triggerHaptic(shell?.platform, shell?.ui, "selection"),
  });

  if (compact && shell) {
    return (
      <button
        type="button"
        className="btn xs ghost preview-zoom-pill is-compact num"
        aria-label={t("preview.zoom")}
        aria-haspopup="menu"
        data-tip={labelFor(zoom)}
        onClick={(e) => {
          shell.overlays.menu(
            e.currentTarget,
            options.map((value) => ({
              label: labelFor(value),
              checked: value === zoom,
              run: () => onChange(value),
            })),
          );
        }}
      >
        <span>{activeLabel}</span>
        <Icon name="down" cls="xs" />
      </button>
    );
  }

  return (
    <fieldset className="preview-tool-group preview-zoom-group" aria-label={t("preview.zoom")}>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("preview.zoomOut")}
        data-tip={t("preview.zoomOut")}
        disabled={zoom === "50"}
        {...zoomOutHold.bind}
      >
        <Icon name="minus" cls="sm" />
      </button>
      {shell ? (
        <button
          type="button"
          className="btn xs ghost preview-zoom-pill num"
          aria-label={t("preview.zoom")}
          aria-haspopup="menu"
          data-tip={labelFor(zoom)}
          onClick={(e) => {
            shell.overlays.menu(
              e.currentTarget,
              options.map((value) => ({
                label: labelFor(value),
                checked: value === zoom,
                run: () => onChange(value),
              })),
            );
          }}
        >
          <span>{activeLabel}</span>
          <Icon name="down" cls="xs" />
        </button>
      ) : (
        <select
          className="input preview-select"
          aria-label={t("preview.zoom")}
          value={zoom}
          onChange={(e) => {
            const match = options.find((value) => value === e.target.value);
            if (match) onChange(match);
          }}
        >
          {options.map((value) => (
            <option key={value} value={value}>
              {labelFor(value)}
            </option>
          ))}
        </select>
      )}
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("preview.zoomIn")}
        data-tip={t("preview.zoomIn")}
        disabled={zoom === "300"}
        {...zoomInHold.bind}
      >
        <Icon name="plus" cls="sm" />
      </button>
    </fieldset>
  );
}

/**
 * DOM-driven draggable split container for live Source + Preview surfaces (Markdown / HTML / SVG).
 * Mutates only CSS custom properties during pointer drag for zero React re-renders; double-click resets 50/50.
 */
export function PreviewSplit({
  primary,
  secondary,
  initialRatio = 0.5,
  layout = "split",
  className = "",
}: {
  primary: ReactNode;
  secondary: ReactNode;
  initialRatio?: number;
  layout?: "split" | "primary" | "secondary";
  className?: string;
}) {
  const t = useT();
  const tabHidden = useTabHidden();
  const rootRef = useRef<HTMLDivElement>(null);
  const ratioRef = useRef(initialRatio);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const [ratio, setRatio] = useState(initialRatio);
  const [dragging, setDragging] = useState(false);

  useEffect(() => () => dragCleanupRef.current?.(), []);

  const applyRatio = (next: number) => {
    const clamped = Math.max(0.24, Math.min(0.76, next));
    ratioRef.current = clamped;
    const el = rootRef.current;
    if (el) {
      el.style.setProperty("--split-a", `${clamped}fr`);
      el.style.setProperty("--split-b", `${1 - clamped}fr`);
    }
    return clamped;
  };

  const currentRatio = dragging ? ratioRef.current : ratio;

  return (
    <div
      ref={rootRef}
      className={`preview-split${dragging ? " is-resizing" : ""}${className ? ` ${className}` : ""}`}
      data-layout={layout}
      style={
        {
          "--split-a": `${currentRatio}fr`,
          "--split-b": `${1 - currentRatio}fr`,
        } as CSSProperties
      }
    >
      <div
        className="preview-split-pane preview-split-primary"
        data-motion-hidden={layout === "secondary" || undefined}
        aria-hidden={layout === "secondary" ? true : undefined}
        inert={layout === "secondary" || undefined}
      >
        <PreviewHeaderScope active={layout !== "secondary"} inSplit={layout === "split"}>
          <TabVisibilityContext.Provider value={tabHidden || layout === "secondary"}>
            {primary}
          </TabVisibilityContext.Provider>
        </PreviewHeaderScope>
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: focusable split resize separator */}
      <div
        className="preview-split-handle"
        role="separator"
        draggable={false}
        tabIndex={layout === "split" ? 0 : -1}
        hidden={layout !== "split"}
        aria-orientation="vertical"
        aria-label={t("preview.splitResize")}
        aria-valuemin={24}
        aria-valuemax={76}
        aria-valuenow={Math.round(currentRatio * 100)}
        onDragStart={(e) => e.preventDefault()}
        onTouchStart={(e) => e.stopPropagation()}
        onDoubleClick={() => {
          const reset = applyRatio(0.5);
          setRatio(reset);
        }}
        onPointerDown={(e) => {
          if ((e.pointerType === "mouse" && e.button !== 0) || layout !== "split" || dragCleanupRef.current !== null) {
            return;
          }
          const container = rootRef.current;
          if (!container) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = container.getBoundingClientRect();
          if (rect.width <= 0) return;
          const handle = e.currentTarget;
          const activePointerId = e.pointerId;
          const startRatio = ratioRef.current;
          try {
            handle.setPointerCapture(activePointerId);
          } catch {}
          const endShellResize = beginShellResize();
          setDragging(true);
          let ended = false;
          const teardown = () => {
            if (ended) return;
            ended = true;
            window.removeEventListener("pointermove", onMove, true);
            window.removeEventListener("pointerup", onEnd, true);
            window.removeEventListener("pointercancel", onEnd, true);
            window.removeEventListener("keydown", onKeyCancel, true);
            window.removeEventListener("blur", onBlur);
            document.removeEventListener("visibilitychange", onVisibilityChange);
            try {
              if (handle.hasPointerCapture?.(activePointerId)) handle.releasePointerCapture(activePointerId);
            } catch {}
            setDragging(false);
            endShellResize();
            if (dragCleanupRef.current === teardown) dragCleanupRef.current = null;
          };
          const commitAndTeardown = () => {
            if (ended) return;
            teardown();
            setRatio(ratioRef.current);
          };
          const onMove = (ev: PointerEvent) => {
            if (ev.pointerId !== activePointerId) return;
            if (ev.isTrusted && ev.pointerType === "mouse" && ev.buttons === 0) {
              commitAndTeardown();
              return;
            }
            applyRatio((ev.clientX - rect.left) / rect.width);
          };
          const onEnd = (ev: PointerEvent) => {
            if (ev.pointerId !== activePointerId) return;
            commitAndTeardown();
          };
          const onKeyCancel = (ev: KeyboardEvent) => {
            if (ev.key !== "Escape") return;
            ev.preventDefault();
            ev.stopPropagation();
            const restored = applyRatio(startRatio);
            teardown();
            setRatio(restored);
          };
          const onBlur = () => commitAndTeardown();
          const onVisibilityChange = () => {
            if (document.hidden) commitAndTeardown();
          };
          dragCleanupRef.current = teardown;
          window.addEventListener("pointermove", onMove, true);
          window.addEventListener("pointerup", onEnd, true);
          window.addEventListener("pointercancel", onEnd, true);
          window.addEventListener("keydown", onKeyCancel, true);
          window.addEventListener("blur", onBlur);
          document.addEventListener("visibilitychange", onVisibilityChange);
        }}
        onKeyDown={(e) => {
          if (layout !== "split") return;
          if (e.key === "ArrowLeft") {
            e.preventDefault();
            setRatio(applyRatio(ratioRef.current - 0.04));
          } else if (e.key === "ArrowRight") {
            e.preventDefault();
            setRatio(applyRatio(ratioRef.current + 0.04));
          } else if (e.key === "Home" || e.key === "Enter") {
            e.preventDefault();
            setRatio(applyRatio(0.5));
          }
        }}
      >
        <span className="preview-split-grip" aria-hidden="true" />
      </div>
      <div
        className="preview-split-pane preview-split-live"
        data-motion-hidden={layout === "primary" || undefined}
        aria-hidden={layout === "primary" ? true : undefined}
        inert={layout === "primary" || undefined}
      >
        <PreviewHeaderScope active={layout !== "primary"} inSplit={layout === "split"}>
          <TabVisibilityContext.Provider value={tabHidden || layout === "primary"}>
            {secondary}
          </TabVisibilityContext.Provider>
        </PreviewHeaderScope>
      </div>
    </div>
  );
}

export function triggerBlobDownload(blob: Blob, filename: string) {
  void saveClientFile({ filename, blob, ...(blob.type ? { mimeType: blob.type } : {}) });
}

/**
 * Wraps `@tanstack/react-virtual`'s `observeElementRect` to ignore transient `0×0`
 * measurements (e.g. keep-alive hidden tabs in Stage or non-layout test DOMs) so
 * virtualized file renderers preserve their viewport window without blank-flashing on return.
 */
export function observeNonZeroElementRect<T extends Element>(
  instance: Virtualizer<T, Element>,
  cb: (rect: { width: number; height: number }) => void,
) {
  return observeElementRect(instance, (rect) => {
    if (rect.width > 0 || rect.height > 0) cb(rect);
  });
}
