// Reusable interactive HoverCard preview bodies across the Workbench:
// - Tool calls (execute multiline commands + cwd, JSON params, full ANSI/spilled output, historical diffs, codemode)
// - Live streaming activity strip
// - Think (reasoning) collapsed previews
// - Workspace @file:line inline code peeks
// - Composer collapsed paste & file selection snippet peeks
// - Right Sidebar Changes mini-diff & Commits detail peeks

import type { ChangeArea, FileDiff, ItemOf, WorkspaceCommit, WorkspaceCommitDetail } from "@ramulus/core";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree, useStreamingItem } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { FileIcon, Icon } from "../icons.tsx";
import { Markdown } from "../markdown.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { HoverCardCopyBtn, type HoverCardRenderContext, HoverCardSection, HoverCardShell } from "../ui/HoverCard.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { writeClipboardText } from "./actions.tsx";
import { InlineDiff } from "./InlineDiff.tsx";
import { formatCompactDuration, formatHumanDuration, verbKey } from "./labels.ts";
import {
  compactNestedToolName,
  extractCodemodeInput,
  formatNestedCost,
  formatNestedDuration,
  formatWallTimeSec,
  isCodemodeToolCall,
  parseCodemodeOutput,
} from "./model/codemode.ts";
import { type Entry, formatToolInput, type ToolCallItem } from "./model/entries.ts";
import { resolveToolPathTarget } from "./model/file-navigation.ts";
import { DIFF_RESOURCE_STALE_MS } from "./model/file-preload.ts";
import { hasAnsiCodes, parseAnsiSegments } from "./rich/ansi.ts";
import { formatImageBytes } from "./rich/image-format.ts";
import type { SnippetDraftMaterial } from "./SnippetPopover.tsx";
import type { ThreadActions } from "./Thread.tsx";
import { ThreadIcon } from "./ThreadIcons.tsx";
import { ToolOutputButton } from "./ToolOutputButton.tsx";
import { useItemDetailHydration } from "./use-item-detail-hydration.ts";

const SPILL_CHUNK_BYTES = 65_536;
const SPILL_LOAD_ALL_CAP_BYTES = 1024 * 1024;

export interface ParsedExecuteInput {
  command: string;
  cwd: string | null;
  extraJson: string | null;
}

/** Extracts the complete untruncated shell command, cwd, and extra options from an `execute` tool_call. */
export function extractExecuteInput(item: Pick<ToolCallItem, "input" | "title">): ParsedExecuteInput {
  const raw = item.input;
  if (typeof raw === "string" && raw.trim()) {
    return { command: raw.trim(), cwd: null, extraJson: null };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const cmdCandidate =
      typeof rec.command === "string"
        ? rec.command
        : typeof rec.cmd === "string"
          ? rec.cmd
          : typeof rec.script === "string"
            ? rec.script
            : null;
    const cwd =
      typeof rec.cwd === "string" && rec.cwd.trim()
        ? rec.cwd.trim()
        : typeof rec.workdir === "string" && rec.workdir.trim()
          ? rec.workdir.trim()
          : null;
    const extras: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (k === "command" || k === "cmd" || k === "script" || k === "cwd" || k === "workdir") continue;
      if (v !== undefined && v !== null && v !== "") extras[k] = v;
    }
    let extraJson: string | null = null;
    if (Object.keys(extras).length > 0) {
      try {
        extraJson = JSON.stringify(extras, null, 2);
      } catch {
        extraJson = null;
      }
    }
    return {
      command: (cmdCandidate ?? item.title).trim(),
      cwd,
      extraJson,
    };
  }
  return { command: item.title.trim(), cwd: null, extraJson: null };
}

function AnsiPre({
  text,
  cls,
  preRef,
  onOverflow,
}: {
  text: string;
  cls: string;
  preRef?: React.RefObject<HTMLPreElement | null> | undefined;
  onOverflow?: (overflow: boolean) => void;
}) {
  const content = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = preRef?.current;
    if (!el || !content.current || !onOverflow || typeof ResizeObserver === "undefined") return;
    // The text can grow without changing the height of the scroll viewport.
    const observer = new ResizeObserver(() => onOverflow(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [preRef, onOverflow]);

  const segments = useMemo(() => {
    if (!hasAnsiCodes(text)) return null;
    const seen = new Map<string, number>();
    return parseAnsiSegments(text).map((seg) => {
      const base = `${seg.cls}\0${seg.text}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      return { key: count === 1 ? base : `${base}#${count}`, cls: seg.cls, text: seg.text };
    });
  }, [text]);

  return (
    <pre ref={preRef} className={cls}>
      <span ref={content} className="hcard-pre-content">
        {segments
          ? segments.map((seg) =>
              seg.cls ? (
                <span key={seg.key} className={seg.cls}>
                  {seg.text}
                </span>
              ) : (
                <Fragment key={seg.key}>{seg.text}</Fragment>
              ),
            )
          : text}
      </span>
    </pre>
  );
}

function HighlightedPre({ code, lang, cls }: { code: string; lang: string; cls: string }) {
  const [hl, setHl] = useState<{ code: string; lang: string; html: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) => (alive ? m.highlightCodeToHtml(code, lang) : null))
      .then((html) => {
        if (alive && html) setHl({ code, lang, html });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [code, lang]);
  if (hl?.code === code && hl.lang === lang) {
    // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightCodeToHtml escapes all HTML entities
    return <pre className={cls} dangerouslySetInnerHTML={{ __html: hl.html }} />;
  }
  return <pre className={cls}>{code}</pre>;
}

function lineCountOf(text: string): number {
  if (!text) return 0;
  let count = text.endsWith("\n") ? 0 : 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function statusMeta(item: ToolCallItem, t: ReturnType<typeof useT>): { label: string; tone?: "ok" | "err" | "run" } {
  if (item.status === "running") return { label: t("hover.running"), tone: "run" };
  const dur =
    item.completedAt && item.completedAt > item.createdAt
      ? Math.max(0, Math.round((item.completedAt - item.createdAt) / 1000))
      : null;
  const durText = dur !== null && dur >= 1 ? formatCompactDuration(dur) : "";
  if (item.status === "failed") {
    const code = item.exitCode !== null ? t("tool.exitCompact", { code: item.exitCode }) : t("tool.failed");
    return { label: durText ? `${code} · ${durText}` : code, tone: "err" };
  }
  if (item.exitCode !== null && item.toolKind === "execute") {
    const code = t("tool.exitCompact", { code: item.exitCode });
    return { label: durText ? `${code} · ${durText}` : code, tone: "ok" };
  }
  return { label: durText || t("hover.completed"), tone: "ok" };
}

/* ── 1. ToolCall / DiffRow / CodemodeRow Hover Peek ── */

interface ToolPeekProps {
  item: ToolCallItem;
  actions: ThreadActions;
  onExpandInline?: (() => void) | undefined;
  ctx: HoverCardRenderContext;
}

export const ToolCallHoverPeek = memo(function ToolCallHoverPeek(props: ToolPeekProps) {
  // Never carry output, copy feedback or scroll offsets across sibling calls.
  return <ToolPeekBody key={props.item.id} {...props} />;
});

function ToolPeekBody({ item: initialItem, actions, onExpandInline, ctx }: ToolPeekProps) {
  const t = useT();
  const item = useStreamingItem(initialItem, true);
  const [wrap, setWrap] = useState(true);
  const [outputOverflows, setOutputOverflows] = useState(false);
  const [fullOut, setFullOut] = useState<{ text: string; offset: number; hasMore: boolean; loading: boolean } | null>(
    null,
  );
  const [outError, setOutError] = useState<string | null>(null);
  const outRef = useRef<HTMLPreElement | null>(null);

  const running = item.status === "running";
  const failed = item.status === "failed";
  const isExec = item.toolKind === "execute";
  const isCodemode = isCodemodeToolCall(item);

  const detail = useItemDetailHydration(item.id, Boolean(item.detailOmitted && !running), actions.loadItemDetail);

  const loadFullOutput = useCallback(async () => {
    if (!actions.readToolOutput || fullOut?.loading) return;
    setOutError(null);
    let text = fullOut?.text ?? "";
    let offset = fullOut?.offset ?? 0;
    let hasMore = true;
    setFullOut({ text, offset, hasMore: true, loading: true });
    try {
      const encoder = new TextEncoder();
      const budgetEnd = offset + SPILL_LOAD_ALL_CAP_BYTES;
      while (hasMore && offset < budgetEnd) {
        const chunk = await actions.readToolOutput(item.id, offset, SPILL_CHUNK_BYTES);
        text += chunk.text;
        const step = encoder.encode(chunk.text).length;
        offset += step;
        hasMore = chunk.hasMore && step > 0;
      }
      setFullOut({ text, offset, hasMore, loading: false });
    } catch (err) {
      setOutError(formatUserError(err, t) || t("error.surface"));
      setFullOut((prev) => (prev ? { ...prev, loading: false } : null));
    }
  }, [actions, fullOut, item.id, t]);

  const execInput = useMemo(() => (isExec ? extractExecuteInput(item) : null), [isExec, item]);
  const formattedJsonInput = useMemo(
    () => (!isExec && !isCodemode ? formatToolInput(item.input) : null),
    [isCodemode, isExec, item.input],
  );
  const codemodeInput = useMemo(() => (isCodemode ? extractCodemodeInput(item.input) : null), [isCodemode, item.input]);
  const renderedOutput = fullOut?.text ? fullOut.text : item.output;
  const codemodeOut = useMemo(
    () => (isCodemode ? parseCodemodeOutput(renderedOutput) : null),
    [isCodemode, renderedOutput],
  );

  const badgeInfo = statusMeta(item, t);
  const showLoadMore = Boolean(
    !running &&
      !detail.pending &&
      item.outputTruncated &&
      actions.readToolOutput &&
      (fullOut === null || fullOut.hasMore),
  );

  const visibleOutput = codemodeOut?.mainOutput || renderedOutput;
  const outputLines = useMemo(() => lineCountOf(visibleOutput), [visibleOutput]);
  const outputSize = useMemo(
    () => formatImageBytes(item.outputTotalBytes ?? new TextEncoder().encode(renderedOutput).byteLength),
    [item.outputTotalBytes, renderedOutput],
  );

  const copyPayload = useMemo(() => {
    const parts: string[] = [];
    if (execInput?.command) parts.push(execInput.command);
    else if (codemodeInput?.code) parts.push(codemodeInput.code);
    else if (formattedJsonInput) parts.push(formattedJsonInput);
    if (renderedOutput) parts.push(renderedOutput);
    return parts.join("\n\n") || item.title;
  }, [codemodeInput?.code, execInput?.command, formattedJsonInput, item.title, renderedOutput]);

  const primaryDiffPath = item.diffs[0]?.path;
  const primaryDiffTarget = useMemo(
    () =>
      primaryDiffPath
        ? resolveToolPathTarget(primaryDiffPath, item.diffs[0]?.external, actions.agent.workspaceId, actions.workspaces)
        : null,
    [actions.agent.workspaceId, actions.workspaces, item.diffs, primaryDiffPath],
  );

  const jumpToBottom = () => {
    const el = outRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const titleText = isCodemode
    ? t("tool.codemode.label")
    : isExec
      ? t("hover.commandTitle")
      : item.title || t(verbKey(item.toolKind));

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<ThreadIcon kind={isCodemode ? "code" : item.toolKind} live={running} failed={failed} />}
      iconTone={failed ? "err" : running ? "run" : undefined}
      title={titleText}
      subtitle={
        execInput?.cwd ? (
          <span className="mono hcard-cwd" title={execInput.cwd}>
            {execInput.cwd}
          </span>
        ) : codemodeOut?.wallTimeSec != null ? (
          <span className="num">{formatWallTimeSec(codemodeOut.wallTimeSec)}</span>
        ) : null
      }
      badge={
        <span title={item.callId} className={`hcard-badge num${badgeInfo.tone ? ` is-${badgeInfo.tone}` : ""}`}>
          {badgeInfo.label}
        </span>
      }
      actions={<HoverCardCopyBtn text={copyPayload} label={t("hover.copyAll")} onCopy={actions.copy} />}
      footer={
        (item.outputTruncated || onExpandInline || (primaryDiffTarget && !primaryDiffTarget.hostFs)) && (
          <>
            {item.outputTruncated ? <span className="num">{t("hover.spilledSize", { bytes: outputSize })}</span> : null}
            <span className="hcard-foot-acts">
              {primaryDiffTarget && !primaryDiffTarget.hostFs ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => {
                    ctx.close();
                    if (primaryDiffTarget.crossWorkspace) {
                      actions.openDiff(primaryDiffTarget.path, primaryDiffTarget.workspaceId);
                    } else {
                      actions.openDiff(primaryDiffTarget.path);
                    }
                  }}
                >
                  <Icon name="splitR" cls="xs" />
                  <span>{t("tool.openDiff")}</span>
                </button>
              ) : null}
              {onExpandInline ? (
                <button
                  type="button"
                  className="btn xs ghost"
                  onClick={() => {
                    ctx.close();
                    onExpandInline();
                  }}
                >
                  <Icon name="down" cls="xs" />
                  <span>{t("hover.expandInline")}</span>
                </button>
              ) : null}
            </span>
          </>
        )
      }
    >
      {item.locations.length > 0 ? (
        <div className="hcard-chips">
          {(() => {
            const seenLocs = new Map<string, number>();
            return item.locations.slice(0, 6).map((loc) => {
              const target = resolveToolPathTarget(
                loc.path,
                loc.external,
                actions.agent.workspaceId,
                actions.workspaces,
              );
              const display = target ? target.displayPath : loc.path;
              const baseKey = `${loc.path}:${loc.line ?? ""}:${loc.external ? "ext" : "ws"}`;
              const occ = (seenLocs.get(baseKey) ?? 0) + 1;
              seenLocs.set(baseKey, occ);
              const locKey = occ === 1 ? baseKey : `${baseKey}#${occ}`;
              return (
                <button
                  key={locKey}
                  type="button"
                  className="inline-material is-file"
                  disabled={!target}
                  onClick={() => {
                    if (!target) return;
                    ctx.close();
                    if (target.crossWorkspace) {
                      actions.openFile(target.path, loc.line ?? undefined, { workspaceId: target.workspaceId });
                    } else {
                      actions.openFile(target.path, loc.line ?? undefined);
                    }
                  }}
                >
                  <Icon name={target?.crossWorkspace && target.isSiblingWorktree ? "branch" : "file"} />
                  <span className="mono">
                    {display}
                    {loc.line != null ? `:${loc.line}` : ""}
                  </span>
                </button>
              );
            });
          })()}
        </div>
      ) : null}

      {execInput?.command ? (
        <div className="hcard-sec hcard-command">
          <HighlightedPre code={execInput.command} lang="shell" cls="hcard-pre is-cmd" />
          <HoverCardCopyBtn text={execInput.command} label={t("hover.copyInput")} onCopy={actions.copy} />
        </div>
      ) : null}
      {execInput?.extraJson ? (
        <HoverCardSection
          title={t("hover.sectionOptions")}
          actions={<HoverCardCopyBtn text={execInput.extraJson} label={t("hover.copyInput")} onCopy={actions.copy} />}
        >
          <HighlightedPre code={execInput.extraJson} lang="json" cls="hcard-pre is-cmd" />
        </HoverCardSection>
      ) : null}

      {/* Codemode: nested subcalls + script */}
      {isCodemode && (item.nestedCalls?.length ?? 0) > 0 ? (
        <HoverCardSection
          title={t("hover.sectionSubcalls")}
          meta={t("tool.codemode.calls", { n: item.nestedCalls?.length ?? 0 })}
        >
          <div className="hcard-steps">
            {(item.nestedCalls ?? []).map((call) => {
              const dur = formatNestedDuration(call.durationMs);
              const cost = typeof call.costUsd === "number" && call.costUsd > 0 ? formatNestedCost(call.costUsd) : null;
              return (
                <div key={call.id} className="hcard-step">
                  <span
                    className={`hcard-step-dot${call.status === "failed" ? " is-err" : call.status === "running" ? " is-run" : ""}`}
                  />
                  <ThreadIcon
                    kind={call.toolKind ?? "other"}
                    live={call.status === "running"}
                    failed={call.status === "failed"}
                  />
                  <span className="hcard-step-title mono">
                    {compactNestedToolName(call.name)}
                    {call.summary ? ` · ${call.summary}` : ""}
                  </span>
                  <span className="hcard-step-meta">
                    {dur ? <span>{dur}</span> : null}
                    {cost ? <span>{cost}</span> : null}
                  </span>
                </div>
              );
            })}
          </div>
        </HoverCardSection>
      ) : null}

      {isCodemode && codemodeInput?.code ? (
        <HoverCardSection
          title={t("tool.codemode.script")}
          meta={t("tool.codemode.lines", { n: lineCountOf(codemodeInput.code) })}
          actions={
            <HoverCardCopyBtn text={codemodeInput.code} label={t("tool.codemode.copyScript")} onCopy={actions.copy} />
          }
        >
          <HighlightedPre code={codemodeInput.code} lang="javascript" cls="hcard-pre is-cmd" />
        </HoverCardSection>
      ) : null}

      {/* Structured JSON / text input for non-execute tools */}
      {formattedJsonInput ? (
        <HoverCardSection
          title={t("recovery.toolInput")}
          actions={<HoverCardCopyBtn text={formattedJsonInput} label={t("hover.copyInput")} onCopy={actions.copy} />}
        >
          <HighlightedPre code={formattedJsonInput} lang="json" cls="hcard-pre is-cmd" />
        </HoverCardSection>
      ) : null}

      {/* Historical snapshot diffs of this specific tool call */}
      {item.diffs.length > 0 && !detail.pending ? (
        <HoverCardSection title={t("hover.sectionDiff")} meta={item.diffs.map((d) => d.path).join(", ")}>
          <div className="hcard-diff">
            <InlineDiff
              diff={item.diffs[0]}
              diffs={item.diffs}
              onOpenAtLine={
                primaryDiffTarget
                  ? (line) => {
                      ctx.close();
                      if (primaryDiffTarget.crossWorkspace) {
                        actions.openFile(primaryDiffTarget.path, line, { workspaceId: primaryDiffTarget.workspaceId });
                      } else {
                        actions.openFile(primaryDiffTarget.path, line);
                      }
                    }
                  : undefined
              }
            />
          </div>
        </HoverCardSection>
      ) : null}

      {/* Codemode error */}
      {isCodemode && codemodeOut?.scriptError ? (
        <HoverCardSection title={t("tool.codemode.error")}>
          <AnsiPre text={codemodeOut.scriptError} cls="hcard-pre is-err" />
        </HoverCardSection>
      ) : null}

      {detail.error ? (
        <div className="hcard-loading" role="alert">
          <Icon name="info" cls="xs" />
          <span>{detail.error}</span>
          <button type="button" className="btn xs ghost" onClick={detail.retry}>
            {t("common.retry")}
          </button>
        </div>
      ) : null}

      {/* Full Output section */}
      {renderedOutput ? (
        <HoverCardSection
          title={t("recovery.toolOutput")}
          meta={`${t("tool.codemode.lines", { n: outputLines })} · ${outputSize}`}
          actions={
            <>
              <button
                type="button"
                className={`hcard-sec-btn${wrap ? " is-active" : ""}`}
                aria-pressed={wrap}
                onClick={() => setWrap((v) => !v)}
              >
                {t("hover.wrap")}
              </button>
              {outputOverflows ? (
                <button type="button" className="hcard-sec-btn" onClick={jumpToBottom}>
                  {t("hover.jumpTail")}
                </button>
              ) : null}
              <HoverCardCopyBtn text={renderedOutput} label={t("hover.copyOutput")} onCopy={actions.copy} />
            </>
          }
        >
          <AnsiPre
            preRef={outRef}
            onOverflow={setOutputOverflows}
            text={visibleOutput}
            cls={`hcard-pre hcard-output${!execInput && !formattedJsonInput && item.diffs.length === 0 ? " is-tall" : ""}${wrap ? "" : " is-nowrap"}`}
          />
          {showLoadMore ? (
            <div className="tool-out-more" style={{ padding: "6px 8px" }}>
              {outError ? <span className="inline-err">{outError}</span> : null}
              <ToolOutputButton pending={fullOut?.loading} onClick={() => void loadFullOutput()}>
                {t("thread.loadMoreOutput", { bytes: outputSize })}
              </ToolOutputButton>
            </div>
          ) : null}
        </HoverCardSection>
      ) : !detail.pending && !detail.error && !execInput && !formattedJsonInput && item.diffs.length === 0 ? (
        <div className="hcard-empty">{t("recovery.noOutput")}</div>
      ) : null}
    </HoverCardShell>
  );
}

/* ── 2. Live Running Strip Hover Peek ── */

export const LiveActivityHoverPeek = memo(function LiveActivityHoverPeek({
  entry,
  actions,
  ctx,
}: {
  entry: Extract<Entry, { k: "live" }>;
  actions: ThreadActions;
  ctx: HoverCardRenderContext;
}) {
  const t = useT();
  const runningTool = useHostTree((s) => {
    const conv = s.conversations[actions.agent.id];
    if (!conv) return null;
    for (let i = conv.items.length - 1; i >= 0; i--) {
      const it = conv.items[i];
      if (it?.turnId === entry.turn.id && it.kind === "tool_call" && it.status === "running") return it;
    }
    return null;
  });
  const streamedReasoning = useStreamingItem(entry.reasoning, entry.activity.kind === "thinking");

  if (runningTool) {
    return <ToolCallHoverPeek item={runningTool} actions={actions} ctx={ctx} />;
  }

  if (streamedReasoning && streamedReasoning.text.trim()) {
    return (
      <HoverCardShell
        ctx={ctx}
        icon={<ThreadIcon kind="think" live />}
        iconTone="run"
        title={t("think.live")}
        badge={<span className="hcard-badge is-run">{t("hover.running")}</span>}
        actions={<HoverCardCopyBtn text={streamedReasoning.text} label={t("common.copy")} onCopy={actions.copy} />}
      >
        <div className="hcard-sec">
          <div className="hcard-prose">
            <Markdown
              text={streamedReasoning.text}
              cls="prose-think"
              streaming
              onLink={actions.onLink}
              onCopy={actions.copy}
            />
          </div>
        </div>
      </HoverCardShell>
    );
  }

  const thinking = entry.activity.kind === "working" || entry.activity.kind === "thinking";
  return (
    <HoverCardShell
      ctx={ctx}
      icon={<ThreadIcon kind={thinking ? "think" : "work"} live />}
      iconTone="run"
      title={t(thinking ? "live.thinking" : "live.working")}
      subtitle={t("live.stepsDone", { n: entry.stats.stepCount })}
      badge={<span className="hcard-badge is-run">{t("hover.running")}</span>}
    >
      <div className="hcard-empty">
        {entry.activity.kind === "retrying"
          ? entry.activity.message
          : entry.activity.kind === "approval"
            ? (entry.activity.title ?? t("live.approval"))
            : entry.activity.kind === "question"
              ? (entry.activity.prompt ?? t("live.question"))
              : t("hover.liveRunningDetail")}
      </div>
    </HoverCardShell>
  );
});

/* ── 4. Think (Reasoning) Hover Peek ── */

export const ThinkHoverPeek = memo(function ThinkHoverPeek({
  item: initialItem,
  seconds,
  actions,
  onExpandInline,
  ctx,
}: {
  item: ItemOf<"reasoning">;
  seconds: number | null;
  actions: ThreadActions;
  onExpandInline?: (() => void) | undefined;
  ctx: HoverCardRenderContext;
}) {
  const t = useT();
  const item = useStreamingItem(initialItem, initialItem.streaming);
  const heading = item.streaming
    ? t("think.live")
    : seconds !== null
      ? t("think.doneDur", { dur: formatHumanDuration(t, seconds) })
      : t("think.doneShort");

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<ThreadIcon kind="think" live={item.streaming} />}
      iconTone={item.streaming ? "run" : undefined}
      title={heading}
      actions={<HoverCardCopyBtn text={item.text} label={t("common.copy")} onCopy={actions.copy} />}
      footer={
        onExpandInline ? (
          <>
            <span>{t("hover.scrollHint")}</span>
            <span className="hcard-foot-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  ctx.close();
                  onExpandInline();
                }}
              >
                <Icon name="down" cls="xs" />
                <span>{t("hover.expandInline")}</span>
              </button>
            </span>
          </>
        ) : undefined
      }
    >
      <div className="hcard-sec">
        <div className="hcard-prose">
          <Markdown
            text={item.text}
            cls="prose-think"
            streaming={item.streaming}
            workspaceId={actions.agent.workspaceId}
            workspacePath={actions.agent.workspacePath}
            workspaces={actions.workspaces}
            knownFiles={actions.knownFiles}
            onLink={actions.onLink}
            onOpenFile={actions.openFile}
            onCopy={actions.copy}
          />
        </div>
      </div>
    </HoverCardShell>
  );
});

/* ── 6. Composer Paste / File Snippet Hover Peek ── */

export const SnippetHoverPeek = memo(function SnippetHoverPeek({
  snippet,
  onOpenEditor,
  ctx,
}: {
  snippet: SnippetDraftMaterial;
  onOpenEditor?: (() => void) | undefined;
  ctx: HoverCardRenderContext;
}) {
  const t = useT();
  const isFile = Boolean(snippet.sourcePath);
  const baseName = isFile ? (snippet.sourcePath?.split(/[\\/]/).at(-1) ?? snippet.name) : snippet.name;
  const lang =
    snippet.lang ??
    (snippet.sourcePath?.includes(".") ? (snippet.sourcePath.split(".").pop()?.toLowerCase() ?? "") : "");
  const loc =
    snippet.lineStart != null
      ? snippet.lineEnd != null && snippet.lineEnd !== snippet.lineStart
        ? `L${snippet.lineStart}–${snippet.lineEnd}`
        : `L${snippet.lineStart}`
      : (snippet.locationLabel ?? "");

  return (
    <HoverCardShell
      ctx={ctx}
      icon={
        isFile ? <FileIcon name={baseName} /> : <Icon name={snippet.pasteMode === "code" ? "code" : "file"} cls="xs" />
      }
      title={baseName}
      subtitle={
        <>
          {snippet.sourcePath ? <span className="mono">{snippet.sourcePath}</span> : null}
          {loc ? <span className="num">{loc}</span> : null}
          <span className="num">
            {t("composer.pasteLinesChars", { lines: snippet.lineCount, chars: snippet.content.length })}
          </span>
        </>
      }
      actions={
        <HoverCardCopyBtn
          text={snippet.content}
          label={t("common.copy")}
          onCopy={(txt) => void writeClipboardText(txt)}
        />
      }
      footer={
        onOpenEditor ? (
          <>
            <span>{snippet.referenceOnly ? t("sel.snippet.refOnly") : t("hover.scrollHint")}</span>
            <span className="hcard-foot-acts">
              <button
                type="button"
                className="btn xs ghost"
                onClick={() => {
                  ctx.close();
                  onOpenEditor();
                }}
              >
                <Icon name="edit" cls="xs" />
                <span>{t("composer.pasteEdit")}</span>
              </button>
            </span>
          </>
        ) : undefined
      }
    >
      <div className="hcard-sec">
        {lang || snippet.pasteMode === "code" || isFile ? (
          <HighlightedPre code={snippet.content} lang={lang || "text"} cls="hcard-pre is-tall" />
        ) : (
          <pre className="hcard-pre is-tall">{snippet.content}</pre>
        )}
      </div>
    </HoverCardShell>
  );
});

/* ── 8. Right Sidebar Changes File Mini-Diff Hover Peek ── */

export const ChangeFileHoverPeek = memo(function ChangeFileHoverPeek({
  wsId,
  path,
  area,
  statusLabel,
  additions,
  deletions,
  onOpenDiff,
  ctx,
}: {
  wsId: string;
  path: string;
  area: ChangeArea;
  statusLabel: string;
  additions: number | null;
  deletions: number | null;
  onOpenDiff: () => void;
  ctx: HoverCardRenderContext;
}) {
  const host = useHostStore();
  const t = useT();
  const baseName = path.split(/[\\/]/).at(-1) ?? path;
  const resource = useHostResource<{ patch: string | null }>(
    host,
    `diff:${wsId}:${area}:${path}`,
    (signal) => host.client.workspaceDiff(wsId, path, area, signal),
    { staleTimeMs: DIFF_RESOURCE_STALE_MS, enabled: Boolean(wsId) },
  );

  const fileDiff = useMemo<FileDiff | null>(() => {
    const patch = resource.data?.patch;
    if (!patch || !patch.trim()) return null;
    return {
      path,
      oldText: null,
      newText: "",
      patch,
      ...(additions !== null ? { addedLines: additions } : {}),
      ...(deletions !== null ? { removedLines: deletions } : {}),
    };
  }, [additions, deletions, path, resource.data?.patch]);

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<FileIcon name={baseName} />}
      title={baseName}
      subtitle={
        <>
          <span className="mono">{path}</span>
          <span>·</span>
          <span>{statusLabel}</span>
        </>
      }
      badge={
        additions !== null && deletions !== null ? (
          <span className="hcard-badge num">
            {additions > 0 ? <span className="hcard-diff-add">+{additions}</span> : null}
            {deletions > 0 ? <span className="hcard-diff-del">−{deletions}</span> : null}
          </span>
        ) : undefined
      }
      footer={
        <>
          <span>{t("hover.scrollHint")}</span>
          <span className="hcard-foot-acts">
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                ctx.close();
                onOpenDiff();
              }}
            >
              <Icon name="splitR" cls="xs" />
              <span>{t("tool.openDiff")}</span>
            </button>
          </span>
        </>
      }
    >
      {resource.loading && !resource.data ? (
        <div className="hcard-loading">
          <SurfacePending variant="lines" labelKey="changes.loading" />
        </div>
      ) : fileDiff ? (
        <div className="hcard-sec">
          <div className="hcard-diff">
            <InlineDiff diff={fileDiff} />
          </div>
        </div>
      ) : (
        <div className="hcard-empty">{t("hover.noDiffPreview")}</div>
      )}
    </HoverCardShell>
  );
});

/* ── 9. Right Sidebar Commit Row Hover Peek ── */

export const CommitHoverPeek = memo(function CommitHoverPeek({
  wsId,
  commit,
  onOpenFileDiff,
  onCopyHash,
  ctx,
}: {
  wsId: string;
  commit: WorkspaceCommit;
  onOpenFileDiff: (path: string) => void;
  onCopyHash: () => void;
  ctx: HoverCardRenderContext;
}) {
  const host = useHostStore();
  const t = useT();
  const locale = useLocale();
  const exactTime = commit.authoredAt > 0 ? new Date(commit.authoredAt).toLocaleString(locale) : "";
  const detail = useHostResource<WorkspaceCommitDetail>(
    host,
    host.client.workspaceCommitDetail ? `commit:${wsId}:${commit.hash}` : null,
    (signal) =>
      host.client.workspaceCommitDetail
        ? host.client.workspaceCommitDetail(wsId, commit.hash, signal)
        : Promise.resolve({ ...commit, body: "", files: [] }),
    { staleTimeMs: 300_000, enabled: Boolean(wsId && host.client.workspaceCommitDetail) },
  );

  return (
    <HoverCardShell
      ctx={ctx}
      icon={<Icon name="commit" cls="xs" />}
      title={commit.subject}
      subtitle={
        <>
          <span className="mono">{commit.shortHash}</span>
          {commit.authorName ? (
            <>
              <span>·</span>
              <span>{commit.authorName}</span>
            </>
          ) : null}
          {exactTime ? (
            <>
              <span>·</span>
              <span className="num">{exactTime}</span>
            </>
          ) : null}
        </>
      }
      actions={<HoverCardCopyBtn text={commit.hash} label={t("changes.commitCopyHash")} onCopy={() => onCopyHash()} />}
    >
      {detail.data?.body ? (
        <div className="hcard-sec">
          <pre className="hcard-pre">{detail.data.body}</pre>
        </div>
      ) : null}
      {detail.loading && !detail.data ? (
        <div className="hcard-loading">
          <SurfacePending variant="lines" labelKey="changes.loading" />
        </div>
      ) : detail.data?.files.length ? (
        <HoverCardSection
          title={t("changes.tabChanges")}
          meta={
            detail.data.files.length === 1
              ? t("changes.fileCountOne")
              : t("changes.fileCount", { n: detail.data.files.length })
          }
        >
          <div className="hcard-steps">
            {detail.data.files.slice(0, 14).map((f) => (
              <button
                key={f.path}
                type="button"
                className="hcard-step"
                onClick={() => {
                  ctx.close();
                  onOpenFileDiff(f.path);
                }}
              >
                <FileIcon name={f.path.split(/[\\/]/).at(-1) ?? f.path} />
                <span className="hcard-step-title mono">{f.path}</span>
                <span className="hcard-step-meta">
                  {f.additions != null && f.additions > 0 ? (
                    <span className="hcard-diff-add">+{f.additions}</span>
                  ) : null}
                  {f.deletions != null && f.deletions > 0 ? (
                    <span className="hcard-diff-del">−{f.deletions}</span>
                  ) : null}
                </span>
              </button>
            ))}
          </div>
        </HoverCardSection>
      ) : null}
    </HoverCardShell>
  );
});
