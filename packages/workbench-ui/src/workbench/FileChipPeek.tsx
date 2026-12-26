// Workspace `@file:line` inline chip HoverCard peek.
// Isolated from `HoverPeeks.tsx` so `markdown.tsx` can import it with zero circular dependencies.

import type { FileContent } from "@ramulus/core";
import { memo, useContext, useEffect, useMemo, useState } from "react";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { ShellContext } from "../shell/context.ts";
import { HoverCardCopyBtn, type HoverCardRenderContext, HoverCardShell } from "../ui/HoverCard.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { writeClipboardText } from "./actions.tsx";
import { FILE_RESOURCE_STALE_MS } from "./model/file-preload.ts";
import { FileActions, workspaceFileSource } from "./rich/FileActions.tsx";
import { formatImageBytes } from "./rich/image-format.ts";

const FILE_PEEK_RADIUS_LINES = 10;
const FILE_PEEK_DEFAULT_LINES = 26;

export const FileChipHoverPeek = memo(function FileChipHoverPeek({
  path,
  line,
  endLine,
  workspaceId,
  onOpenFile,
  ctx,
}: {
  path: string;
  line?: number | undefined;
  endLine?: number | undefined;
  workspaceId?: string | undefined;
  onOpenFile?: ((path: string, line?: number, opts?: { workspaceId?: string; endLine?: number }) => void) | undefined;
  ctx: HoverCardRenderContext;
}) {
  const host = useHostStore();
  const api = useContext(ShellContext);
  const t = useT();
  const baseName = path.split(/[\\/]/).at(-1) ?? path;
  const resource = useHostResource<FileContent>(
    host,
    workspaceId ? `file:${workspaceId}:${path}` : null,
    (signal) => host.client.readFile(workspaceId ?? "", path, signal),
    { staleTimeMs: FILE_RESOURCE_STALE_MS, enabled: Boolean(workspaceId) },
  );

  const slice = useMemo(() => {
    const text = resource.data?.text;
    if (!text) return null;
    const allLines = text.replace(/\r\n/g, "\n").split("\n");
    // A stale reference must not mark an unrelated line at the end of the file.
    const targetStart = line && line > 0 && line <= allLines.length ? line : null;
    const targetEnd =
      targetStart && endLine && endLine >= targetStart ? Math.min(endLine, allLines.length) : targetStart;
    const startIdx = targetStart ? Math.max(0, targetStart - 1 - FILE_PEEK_RADIUS_LINES) : 0;
    const endIdx = targetEnd
      ? Math.min(allLines.length, targetEnd + FILE_PEEK_RADIUS_LINES)
      : Math.min(allLines.length, FILE_PEEK_DEFAULT_LINES);
    return {
      totalLines: allLines.length,
      startLine: startIdx + 1,
      targetStart,
      targetEnd,
      lines: allLines.slice(startIdx, endIdx),
    };
  }, [endLine, line, resource.data?.text]);

  const [hlLines, setHlLines] = useState<{ key: string; html: string[] } | null>(null);
  const hlKey = slice ? `${path}:${slice.startLine}:${slice.lines.length}` : "";
  useEffect(() => {
    if (!slice || slice.lines.length === 0) return;
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) => (alive ? m.highlightLinesToHtml(slice.lines, path) : null))
      .then((html) => {
        if (alive && html) setHlLines({ key: hlKey, html });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [hlKey, path, slice]);

  const locLabel = line ? (endLine && endLine !== line ? `L${line}–${endLine}` : `L${line}`) : null;
  const fullRef = locLabel ? `${path}:${line}${endLine && endLine !== line ? `-${endLine}` : ""}` : path;

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<FileIcon name={baseName} />}
      title={baseName}
      subtitle={<span className="mono">{path}</span>}
      badge={locLabel && slice?.targetStart !== null ? <span className="hcard-badge num">{locLabel}</span> : undefined}
      actions={
        <>
          {api && workspaceId && resource.data ? (
            <FileActions source={workspaceFileSource(api, workspaceId, path)} />
          ) : null}
          <HoverCardCopyBtn text={fullRef} label={t("hover.copyPath")} onCopy={(txt) => void writeClipboardText(txt)} />
        </>
      }
      footer={
        <>
          <span className="num">
            {slice
              ? t("hover.fileLinesCount", { n: slice.totalLines })
              : resource.data?.size
                ? formatImageBytes(resource.data.size)
                : ""}
          </span>
          {onOpenFile ? (
            <span className="hcard-foot-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  ctx.close();
                  onOpenFile(path, line, {
                    ...(workspaceId ? { workspaceId } : {}),
                    ...(endLine ? { endLine } : {}),
                  });
                }}
              >
                <Icon name="externalLink" cls="xs" />
                <span>{t("changes.openFile")}</span>
              </button>
            </span>
          ) : null}
        </>
      }
    >
      {resource.loading && !resource.data ? (
        <div className="hcard-loading">
          <SurfacePending variant="lines" labelKey="hover.loadingPreview" />
        </div>
      ) : resource.error && !resource.data ? (
        <div className="hcard-empty">{resource.error}</div>
      ) : slice ? (
        <div className="hcard-sec">
          <div className="hcard-code-lines">
            {slice.lines.map((txt, idx) => {
              const ln = slice.startLine + idx;
              const isHl =
                slice.targetStart !== null &&
                slice.targetEnd !== null &&
                ln >= slice.targetStart &&
                ln <= slice.targetEnd;
              const html = hlLines?.key === hlKey ? hlLines.html[idx] : null;
              return (
                <div key={ln} className={`hcard-code-line${isHl ? " is-hl" : ""}`}>
                  <span className="hcard-code-ln">{ln}</span>
                  {html ? (
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightLinesToHtml escapes all HTML entities
                    <span className="hcard-code-txt" dangerouslySetInnerHTML={{ __html: html }} />
                  ) : (
                    <span className="hcard-code-txt">{txt || " "}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="hcard-empty">{t("hover.binaryOrEmpty")}</div>
      )}
    </HoverCardShell>
  );
});
